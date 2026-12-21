/**
 * Pure remote issue reconciliation. No IO and no outbound actions.
 * Local execution status is independent from the GitHub remote snapshot.
 */

import { isDeepStrictEqual } from 'node:util';
import { labelStatusOf, assigneesOfGithub, pickAssignee, DEFAULT_OPEN_STATUS } from './status-labels.js';

export const MISSING_AFTER = 2;

function issueId(local) {
  return String(local?.id ?? '');
}

function repoId(local) {
  const value = Number(local?.repoId);
  return Number.isSafeInteger(value) ? value : undefined;
}

function githubNumber(local) {
  const value = String(local?.githubNumber ?? '').trim();
  return value || undefined;
}

function executionStatus(local) {
  return String(local?.executionStatus ?? local?.status ?? 'READY').toUpperCase();
}

function attemptOf(local) {
  const value = Number(local?.attempt);
  return Number.isSafeInteger(value) && value > 0 ? value : 1;
}

function labelsOf(remote) {
  if (!Array.isArray(remote?.labels)) return [];
  return remote.labels
    .map((label) => String(typeof label === 'string' ? label : label?.name ?? '').trim())
    .filter(Boolean);
}

function snapshotOf(remote) {
  return {
    title: String(remote?.title ?? ''),
    body: String(remote?.body ?? ''),
    labels: labelsOf(remote),
  };
}

function stateOf(remote) {
  return {
    state: String(remote?.state ?? '').toLowerCase(),
    stateReason: remote?.state_reason == null ? null : String(remote.state_reason),
    updatedAt: remote?.updated_at == null ? null : String(remote.updated_at),
  };
}

/**
 * 观察时的 issue 身份（#317 审校）：远端动作从读到写跨 await，仅靠入口比较会留下 TOCTOU。
 * 身份随 action 一路带到锁内（applyIssuePatch 的 opts.expected），attempt/pr 变了就拒写。
 */
function actionIdentity(local) {
  const prAttempt = Number(local?.prAttempt);
  return {
    attempt: attemptOf(local),
    ...(Number.isSafeInteger(prAttempt) && prAttempt > 0 ? { prAttempt } : {}),
    ...(local?.prNumber != null ? { prNumber: String(local.prNumber) } : {}),
    ...(local?.prUrl ? { prUrl: String(local.prUrl) } : {}),
  };
}

function baseAction(local, type) {
  return {
    type,
    id: issueId(local),
    expected: actionIdentity(local),
    ...(repoId(local) === undefined ? {} : { repoId: repoId(local) }),
    ...(githubNumber(local) === undefined ? {} : { githubNumber: githubNumber(local) }),
  };
}

function updateSnapshot(local, remote) {
  const picked = pickAssignee(assigneesOfGithub(remote));
  const hasAssignees = Array.isArray(remote?.assignees);
  return {
    ...baseAction(local, 'updateSnapshot'),
    remoteSnapshot: snapshotOf(remote),
    remoteState: stateOf(remote),
    remoteIssueId: String(remote?.node_id ?? local?.remoteIssueId ?? ''),
    remoteStatus: 'remote-ok',
    remoteMissingStrikes: 0,
    ...(hasAssignees ? {
      assignees: picked.assignees,
      assignee: picked.assignee,
      assigneeWarning: picked.warning,
    } : {}),
  };
}

function snapshotChanged(local, action) {
  // GitHub is authoritative for linked issue title/body/tags/assignees.
  return !isDeepStrictEqual(local?.remoteSnapshot, action.remoteSnapshot)
    || !isDeepStrictEqual(local?.remoteState, action.remoteState)
    || String(local?.remoteIssueId ?? '') !== action.remoteIssueId
    || String(local?.remoteStatus ?? '') !== action.remoteStatus
    || (Number(local?.remoteMissingStrikes) || 0) !== action.remoteMissingStrikes
    || (action.assignees !== undefined && !isDeepStrictEqual(Array.isArray(local?.assignees) ? local.assignees : [], action.assignees))
    || (action.assignee !== undefined && String(local?.assignee ?? '') !== action.assignee)
    || (action.assigneeWarning !== undefined && String(local?.assigneeWarning ?? '') !== action.assigneeWarning);
}

function errorCode(remote) {
  if (!remote || typeof remote !== 'object') return '';
  const code = remote.error?.code ?? remote.code;
  if (code) return String(code).toUpperCase();
  if (remote.notModified === true || remote.status === 304) return 'NOT_MODIFIED';
  if (remote.ok === false && remote.status) return `HTTP_${remote.status}`;
  return '';
}

function isNotFound(remote, code) {
  return code === 'NOT_FOUND' || code === 'HTTP_404' || Number(remote?.status) === 404;
}

function prForAttempt(local, pr) {
  if (!pr || typeof pr !== 'object') return null;
  const expected = local?.prNumber == null ? null : String(local.prNumber);
  if (expected && pr.number != null && String(pr.number) !== expected) return null;
  const prAttempt = Number(local?.prAttempt);
  if (Number.isSafeInteger(prAttempt) && prAttempt > 0 && prAttempt !== attemptOf(local)) return null;
  return pr;
}

function mergedPr(local, pr) {
  const candidate = prForAttempt(local, pr);
  if (!candidate || String(candidate.state ?? '').toUpperCase() !== 'MERGED' || !candidate.mergedAt) return null;
  return candidate;
}

function closedUnmergedPr(local, pr) {
  const candidate = prForAttempt(local, pr);
  if (!candidate || String(candidate.state ?? '').toUpperCase() !== 'CLOSED' || candidate.mergedAt) return null;
  return candidate;
}

function setStatus(local, status, extra = {}) {
  if (executionStatus(local) === status && Object.entries(extra).every(([key, value]) => local?.[key] === value)) return null;
  return { ...baseAction(local, 'setStatus'), status, ...extra };
}

/**
 * #298 status:* 标签是状态真源：
 *   - 远端带已知 status:* 标签且与本地 status 不一致 → 取标签状态；
 *   - 远端已删掉 status:* 标签（本地快照里曾有）→ 视为 READY（open issue 无标签 = 待认领）；
 *   - 远端从未带过 status:* 标签 → 不改本地状态（老行为：纯快照同步，不碰执行状态）。
 * 未知的 status:* 标签不覆盖本地，只进快照。
 */
function labelTargetStatus(local, info) {
  const current = String(local?.status ?? DEFAULT_OPEN_STATUS).trim().toUpperCase();
  if (info.hasLabel) return info.known && info.status !== current ? info.status : null;
  const hadStatusLabel = labelStatusOf(local?.remoteSnapshot?.labels ?? []).hasLabel;
  return hadStatusLabel && current !== DEFAULT_OPEN_STATUS ? DEFAULT_OPEN_STATUS : null;
}

function labelConflictWarning(info, target) {
  return `状态标签冲突（${info.labels.join(', ')}）：按第一个已知标签 ${info.label} 收敛为 ${target}，回写单标签 status:*`;
}

/**
 * Reconcile one mapped issue.
 * remote: GitHub issue, null when absent from an authoritative list, or an error result.
 * pr: matching pull request returned by number, or null when unavailable.
 */
export function reconcile(local, remote, pr = null) {
  if (!local || typeof local !== 'object' || !issueId(local)) return [];
  const code = errorCode(remote);
  if (code) {
    if (!isNotFound(remote, code)) return [];
    const strikes = Math.max(0, Number(local?.remoteMissingStrikes) || 0) + 1;
    if (strikes < MISSING_AFTER) return [{ ...baseAction(local, 'recordMissingMiss'), remoteMissingStrikes: strikes }];
    return [{ ...baseAction(local, 'markMissing'), remoteStatus: 'remote-missing', remoteMissingStrikes: strikes }];
  }
  if (remote == null) {
    if (local?.remoteStatus === 'remote-missing') return [];
    return [{ ...baseAction(local, 'fetchIssue'), repoId: repoId(local), githubNumber: githubNumber(local) }];
  }
  if (typeof remote !== 'object') return [];

  const snapshot = updateSnapshot(local, remote);
  const actions = snapshotChanged(local, snapshot) ? [snapshot] : [];
  const remoteState = snapshot.remoteState;
  const previousState = String(local?.remoteState?.state ?? '').toLowerCase();
  const currentAttempt = attemptOf(local);
  const currentStatus = String(local?.status ?? DEFAULT_OPEN_STATUS).trim().toUpperCase();
  // #298 审校：本地状态已推进、但上一次 status:* 写回失败（statusLabelPending 记着当前状态）时，
  // 远端标签仍是旧值 —— 那是写回没成功的残留，不是人类新结论。忽略标签真源，等写回成功清掉标记。
  const labelPending = String(local?.statusLabelPending ?? '').trim().toUpperCase() === currentStatus;
  // #298 审校：只有本轮真实抓取的远端 labels 才能当状态真源；watcher 用缓存快照回喂
  // （fromCache:true）时不得产生 fromLabel 动作，否则会把本地刚推进的新状态驳回旧标签。
  const labelInfo = Array.isArray(remote.labels) && remote.fromCache !== true && !labelPending ? labelStatusOf(labelsOf(remote)) : null;
  const labelTarget = labelInfo ? labelTargetStatus(local, labelInfo) : null;
  const labelConflict = !!labelInfo?.conflict;
  const pushLabelStatus = (targetActions) => {
    if (!labelInfo) return;
    const status = labelTarget ?? (labelConflict ? labelInfo.status : null);
    if (!status) return;
    targetActions.push({
      ...baseAction(local, 'setStatus'),
      status,
      fromLabel: true,
      ...(labelConflict ? { labelConflict: true, labelWarning: labelConflictWarning(labelInfo, status) } : {}),
    });
  };

  // A reopen starts a new attempt before considering the previous attempt's PR.
  // #298 审校：重开是生命周期事件，优先于标签真源 —— 本轮不得再按旧 status:*（如 status:done）覆盖回旧状态；
  // 新状态 READY 由 watcher 回写成 status:ready 收敛远端标签（见 lib/watcher-sync.js）。
  if (remoteState.state === 'open' && previousState === 'closed') {
    actions.push({
      ...baseAction(local, 'newAttempt'),
      attempt: currentAttempt + 1,
      status: 'READY',
      ...(local?.prNumber && local?.prAttempt == null ? { prAttempt: currentAttempt } : {}),
    });
    return actions;
  }

  const merged = mergedPr(local, pr);
  if (merged) {
    const mergeCommit = String(merged.mergeCommit?.oid ?? merged.mergeCommit ?? '');
    const mergedAt = String(merged.mergedAt);
    // 合并当时的 PR 身份（头/base sha、基线分支）随落账写入：归属基线不依赖不 pull 的本地 main，
    // 也不依赖 PR 创建时可能过期的 headSha（#327 审校）。
    const identity = {};
    if (merged.headRefOid) identity.headSha = String(merged.headRefOid);
    if (merged.baseRefOid) identity.baseSha = String(merged.baseRefOid);
    if (merged.baseRefName) identity.baseBranch = String(merged.baseRefName);
    const done = setStatus(local, 'DONE', { mergeCommit, mergedAt, remoteMerged: true, ...identity });
    if (done) actions.push(done);
    return actions;
  }

  if (remoteState.state === 'closed') {
    const reason = remoteState.stateReason;
    // #256（方案 §8 A）：远端「不做」= 关单，落 DONE + closedReason:'abandoned'。
    // 本地不再自造 CANCELLED 这个第九状态 —— 远端关单的两种结局都收在 DONE 上，靠理由区分。
    const closedReason = reason === 'not_planned' ? 'abandoned' : undefined;
    const done = setStatus(local, 'DONE', closedReason ? { closedReason } : {});
    if (done) actions.push(done);
    return actions;
  }

  if (remoteState.state === 'open' && closedUnmergedPr(local, pr)) {
    // 标签真源优先：标签给出了别的状态就不再用 PR 关闭事件覆盖它。
    if (!labelTarget) {
      const ready = setStatus(local, 'READY');
      if (ready) actions.push(ready);
    }
  }
  pushLabelStatus(actions);
  return actions;
}

async function demo() {
  const assert = (condition, message) => { if (!condition) throw new Error(`FAIL: ${message}`); };
  const local = (extra = {}) => ({
    id: '1', repoId: 101, githubNumber: '12', remoteIssueId: 'I_12',
    status: 'RUNNING', executionStatus: 'RUNNING', attempt: 1,
    remoteState: { state: 'open', stateReason: null, updatedAt: '2026-01-01T00:00:00Z' },
    remoteSnapshot: { title: 'old', body: 'old', labels: [] },
    prNumber: '7', prAttempt: 1, report: 'keep', worktree: 'keep', ...extra,
  });
  const open = (extra = {}) => ({
    number: 12, node_id: 'I_12', state: 'open', state_reason: null,
    title: 'new', body: 'body', labels: [{ name: 'bug' }], updated_at: '2026-01-02T00:00:00Z', ...extra,
  });
  const merged = { number: 7, state: 'MERGED', mergedAt: '2026-01-02T01:00:00Z', mergeCommit: { oid: 'abc123' } };

  // 1. Open steady state changes only remote data.
  const steady = reconcile(local(), open());
  assert(steady.length === 1 && steady[0].type === 'updateSnapshot', 'open steady state');
  assert(steady[0].remoteSnapshot.labels[0] === 'bug', 'snapshot labels');
  const identical = local({
    remoteSnapshot: { title: 'new', body: 'body', labels: ['bug'] },
    remoteState: { state: 'open', stateReason: null, updatedAt: '2026-01-02T00:00:00Z' },
    remoteStatus: 'remote-ok', remoteMissingStrikes: 0,
  });
  assert(reconcile(identical, open()).length === 0, 'identical remote produces no action');

  // 2. A merged PR wins over automatic issue closure and stores merge evidence.
  const both = reconcile(local(), open({ state: 'closed', state_reason: 'completed' }), merged);
  assert(both.filter((a) => a.type === 'setStatus').length === 1, 'merged plus close is idempotent');
  assert(both[1].status === 'DONE' && both[1].mergeCommit === 'abc123' && both[1].mergedAt, 'merged evidence');
  const repeated = reconcile(local({ status: 'DONE', executionStatus: 'DONE', mergeCommit: 'abc123', mergedAt: '2026-01-02T01:00:00Z', remoteMerged: true }), open({ state: 'closed' }), merged);
  assert(!repeated.some((a) => a.type === 'setStatus'), 'repeated merged event does not repeat DONE');

  // 3-5. Remote close reasons. #256：远端「不做」也是 DONE，只靠 closedReason 区分。
  assert(reconcile(local(), open({ state: 'closed', state_reason: 'completed' })).at(-1).status === 'DONE', 'closed completed');
  const notPlanned = reconcile(local(), open({ state: 'closed', state_reason: 'not_planned' })).at(-1);
  assert(notPlanned.status === 'DONE' && notPlanned.closedReason === 'abandoned', 'closed not planned = DONE + abandoned');
  assert(reconcile(local(), open({ state: 'closed', state_reason: null })).at(-1).status === 'DONE', 'closed null reason');

  // 6. Closed -> open creates an attempt without deleting old execution history.
  const reopened = reconcile(local({ status: 'DONE', executionStatus: 'DONE', remoteState: { state: 'closed' }, prAttempt: 1 }), open(), merged);
  const newAttempt = reopened.find((a) => a.type === 'newAttempt');
  assert(newAttempt?.attempt === 2 && newAttempt.status === 'READY', 'reopen new attempt');
  assert(!reopened.some((a) => a.type === 'setStatus'), 'stale merged PR ignored on reopen');
  assert(!('report' in newAttempt) && !('worktree' in newAttempt), 'reopen does not clear history');

  // 7. Closed unmerged PR with open issue returns the same attempt to READY.
  const prClosed = reconcile(local(), open(), { number: 7, state: 'CLOSED', mergedAt: null });
  assert(prClosed.at(-1).type === 'setStatus' && prClosed.at(-1).status === 'READY', 'closed unmerged PR');

  // 8. List absence requires direct GET; only repeated explicit 404 marks missing.
  assert(reconcile(local(), null)[0].type === 'fetchIssue', 'absent issue triggers numbered GET');
  const first404 = reconcile(local(), { ok: false, status: 404, code: 'NOT_FOUND' });
  assert(first404[0].type === 'recordMissingMiss', 'first 404 only records strike');
  const second404 = reconcile(local({ remoteMissingStrikes: 1 }), { ok: false, status: 404, code: 'NOT_FOUND' });
  assert(second404[0].type === 'markMissing' && second404[0].remoteStatus === 'remote-missing', 'repeated 404 marks missing');

  // 9. Cache and transient failures never mutate local or remote state.
  for (const failure of [
    { notModified: true }, { ok: false, status: 403 }, { ok: false, status: 429 },
    { ok: false, status: 500 }, { ok: false, code: 'NETWORK' },
  ]) assert(reconcile(local(), failure, merged).length === 0, `transient failure ${JSON.stringify(failure)}`);

  const before = JSON.stringify(local());
  const output = reconcile(local(), open(), merged);
  assert(JSON.stringify(local()) === before && JSON.parse(JSON.stringify(output)), 'pure JSON serializable reconciliation');
  console.log('remote-sync: demo OK (9 event groups + idempotency)');
}

if (process.argv[1] && process.argv[1].endsWith('remote-sync.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
