// lib/concerto-forge-watch.js — 可选 DSH Forge PR 观测 → Concerto 台账收敛（#317，设计 docs/forge-wiring-design.md）。
// Forge 只当事件源：PR merged / closed-unmerged / reopen 仍走 reconcile → prActionsForLocal → applyRemoteActions，
// 证据（mergeCommit/mergedAt）、副本清理、标签回写全部复用既有路径。
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { getIssue, loadIssues, upsertIssue } from './concerto-store.js';
import { parsePrUrl } from './concerto-pr-gh.js';
import { fetchPrByNumber } from './concerto-github.js';
import { runCommand } from './runner.js';
import { loadSessionToken } from './watcher-session.js';
import { canonicalWorkspace, applyRemoteActions, logRemoteWarning } from './watcher-remote.js';
import { cleanupMergedPrCopies, prActionsForLocal, syncWatcherStatusLabels } from './watcher-sync.js';
import { claimAttentionSeen, raiseAttention, readAttentionSeen } from './concerto-attention.js';
import { loadWatch } from './concerto-watch.js';
import { loadSessionGithub } from './watcher-session.js';

const RETRY_BASE_MS = 2000;
const RETRY_CAP_MS = 60000;
const RETRY_MAX = 6;
const TERMINAL = new Set(['DONE', 'FAILED', 'CANCELLED']);

const DEFAULT_DEPS = {
  getIssue, loadIssues, upsertIssue, fetchPrByNumber, runCommand,
  cleanupMergedPrCopies, loadSessionToken, syncWatcherStatusLabels, logRemoteWarning, applyRemoteActions,
  raiseAttention, readAttentionSeen, claimAttentionSeen, loadWatch, loadSessionGithub,
};

/** 当前 Forge 代：{ gen, forge, entries: Map<dirKey, Entry>, pending: Map<dirKey, Promise>, deps }。 */
let active = null;
const liveTimers = new Set();
let scanDepth = 0;

function dirKeyOf(dir, issueId) {
  return `${canonicalWorkspace(dir)}::${String(issueId)}`;
}

function refIdentity(ref) {
  try {
    if (ref == null) return '';
    if (typeof ref === 'string') return ref;
    if (typeof ref.key === 'string') return ref.key;
    if (typeof ref.id === 'string') return ref.id;
    if (typeof ref.url === 'string') return ref.url;
    return JSON.stringify(ref);
  } catch { return ''; }
}

function attemptOf(issue) {
  const n = Number(issue?.attempt);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

function snapshotFingerprint(s) {
  // #469：checksRollup 也要进指纹，否则「只有 CI 结论变了」的快照会被当重复丢掉、叫不醒人。
  return [s?.state, s?.ref?.number ?? s?.number ?? s?.prNumber ?? '', s?.headSha ?? '', s?.updatedAt ?? '', s?.closedAt ?? '', s?.mergedAt ?? '', s?.checksRollup ?? ''].join('|');
}

function unwrapSeed(seed) {
  if (!seed || typeof seed !== 'object') return undefined;
  if (!('state' in seed) && seed.snapshot && typeof seed.snapshot === 'object') return seed.snapshot;
  return seed;
}

function warnWith(deps, record) {
  try { deps?.logRemoteWarning?.({ at: new Date().toISOString(), ...record }); } catch { /* 留痕失败不挡主流程 */ }
}

/** #469：失败只留 warning，绝不挡收敛（注意力是旁路，不能反过来吃掉 PR 状态落地）。
 * @returns {boolean} 事件真喊出去了 —— 只有这时才允许认领基线 */
function raiseFor(entry, deps, payload) {
  const fn = deps?.raiseAttention ?? raiseAttention;
  try {
    const res = fn({ ...payload, at: new Date().toISOString() }, entry.dir);
    if (res?.ok === false) {
      warnWith(deps, { type: 'forge-watch-attention', dir: entry.dir, id: entry.id, code: String(res.code ?? 'RAISE_FAILED'), reason: String(res.reason ?? '') });
      return false;
    }
    return true;
  } catch (error) {
    warnWith(deps, { type: 'forge-watch-attention', dir: entry.dir, id: entry.id, code: String(error?.code ?? 'THROW'), reason: String(error?.message ?? error) });
    return false;
  }
}

/** #469：快照的仓库全名（owner/name）；快照没带仓信息时返回 ''。 */
function snapshotRepo(snapshot) {
  const repo = snapshot?.ref?.repository ?? snapshot?.repository;
  if (!repo) return '';
  const full = String(repo.fullName ?? repo.full_name ?? '').trim();
  if (full) return full;
  const owner = String(repo.owner ?? '').trim();
  const name = String(repo.name ?? '').trim();
  return owner && name ? `${owner}/${name}` : '';
}

/** #469：这条单在本地台账绑定的 PR 身份（issue.prUrl 为准，编号兜底 entry）；解析不出返回 null。 */
function boundPrOf(entry, issue) {
  const parsed = parsePrUrl(issue?.prUrl);
  if (!parsed?.repo || !parsed.prNumber) return null;
  const number = String(issue?.prNumber || entry?.prNumber || parsed.prNumber || '');
  return number ? { repo: parsed.repo, number, key: `${parsed.repo}#${number}` } : null;
}

/** #469：快照与本地绑定都对得上才认（仓库 slug + PR 号）；对不上 = 别人/别仓的 PR，不喊。 */
function snapshotBoundPr(entry, issue, snapshot) {
  const bound = boundPrOf(entry, issue);
  if (!bound) return null;
  const snapRepo = snapshotRepo(snapshot);
  if (!snapRepo || snapRepo.toLowerCase() !== bound.repo.toLowerCase()) return null;
  const snapNumber = snapshot?.ref?.number ?? snapshot?.number ?? snapshot?.prNumber;
  if (snapNumber != null && String(snapNumber) !== bound.number) return null;
  return bound;
}

/** #469：这个工作区里存在过的会话（GitHub 源按会话存 <ws>/.Concerto/sessions/<sid>/）。 */
async function sessionIdsOf(dir) {
  try {
    const rows = await readdir(join(dir, '.Concerto', 'sessions'), { withFileTypes: true });
    return rows.filter((row) => row.isDirectory()).map((row) => row.name);
  } catch { return []; }
}

/** #469：有人在听才写事件 —— 判定与轮询器同源（watcherListens：同一函数、同一组参数，sid 逐个带下去；
 * 漏传 sid 只读得到工作区级 github.json，按会话绑的 GitHub 源会被当没人听、事件被静默吞）。
 * 本地 watch.json 不分会话，开着就算听得到。 */
async function attentionListening(dir, deps) {
  try {
    // #469: dynamic import breaks static cycle concerto-forge-watch -> watcher-poll -> concerto-dispatch -> concerto-pr (TLA deadlock).
    const { watcherListens } = await import('./watcher-poll.js');
    for (const sid of await sessionIdsOf(dir)) {
      if (await watcherListens(dir, { id: sid }, deps)) return true;
    }
    // 还没有会话目录（老工作区）：工作区级 watch.json 开着也算有人在听。
    return Boolean((await deps?.loadWatch?.(dir))?.enabled);
  } catch { return false; }
}

/** #469：同一事实只喊一次（基线落盘，重启不重喊）。顺序是「查基线 → 喊 → 喊成功才认领」：
 * 认领在前的话，raise 回 ok:false 时 key 已被占，下一轮再也不会喊（审校低危）。 */
function announceOnce(entry, deps, key, payload) {
  const seen = deps?.readAttentionSeen ?? readAttentionSeen;
  try { if (seen(entry.dir).has(key)) return false; } catch { /* 读不到基线按没见过：宁可多喊一声 */ }
  if (!raiseFor(entry, deps, payload)) return false;
  const claim = deps?.claimAttentionSeen ?? claimAttentionSeen;
  try { claim(entry.dir, key); } catch { /* 基线写不进去只是下次可能重喊 */ }
  return true;
}

function isCurrentEntry(entry) {
  if (!active || !entry) return false;
  return active.entries.get(entry.key) === entry && entry.gen === active.gen && entry.forge === active.forge;
}

function clearRetryTimer(entry) {
  if (entry.retryTimer) {
    clearTimeout(entry.retryTimer);
    liveTimers.delete(entry.retryTimer);
    entry.retryTimer = null;
  }
}

function releaseEntry(entry) {
  if (!entry) return;
  clearRetryTimer(entry);
  try { if (typeof entry.dispose === 'function') entry.dispose(); } catch { /* watcher 释放失败不抛 */ }
  entry.dispose = null;
  entry.failed = false;
  entry.dirty = false;
  const map = entry.entriesRef;
  if (map && map.get(entry.key) === entry) map.delete(entry.key);
}

function disposeEntry(entry) {
  releaseEntry(entry);
}

function cleanupActive() {
  const a = active;
  if (!a) return;
  for (const entry of [...a.entries.values()]) releaseEntry(entry);
  a.entries.clear();
  a.pending.clear();
  active = null;
}

function cleanupGeneration(gen) {
  const a = active;
  if (!a || a.gen !== gen) return;
  for (const entry of [...a.entries.values()]) releaseEntry(entry);
  a.entries.clear();
  a.pending.clear();
  active = null;
}

function markSuccess(entry, fingerprint) {
  entry.failed = false;
  entry.retries = 0;
  entry.lastFailureCode = '';
  clearRetryTimer(entry);
  if (fingerprint !== undefined) entry.appliedFingerprint = fingerprint;
}

function scheduleRetry(entry) {
  if (!isCurrentEntry(entry) || entry.retryTimer) return;
  const retries = Number(entry.retries) || 0;
  if (retries >= RETRY_MAX) return; // 退避上限后停定时器；保留 failed=true 与 Entry，下一次 ensure 仍重放
  const delay = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * (2 ** Math.min(retries, 5)));
  entry.retries = retries + 1;
  const timer = setTimeout(() => {
    liveTimers.delete(timer);
    entry.retryTimer = null;
    if (!isCurrentEntry(entry)) return;
    if (entry.failed || entry.dirty) retryEntry(entry);
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
  entry.retryTimer = timer;
  liveTimers.add(timer);
}

function failEntry(entry, code) {
  if (!isCurrentEntry(entry)) return;
  entry.failed = true;
  const c = String(code || 'FAILED');
  if (entry.lastFailureCode !== c) {
    entry.lastFailureCode = c;
    warnWith(active?.deps, { type: 'forge-watch', dir: entry.dir, id: entry.id, code: c });
  }
  scheduleRetry(entry);
}

function retryEntry(entry) {
  if (!isCurrentEntry(entry)) return;
  if (!entry.dispose) {
    try {
      const stop = entry.forge.watch(entry.ref, (update) => onUpdate(entry, update));
      entry.dispose = typeof stop === 'function' ? stop : null;
    } catch (error) {
      failEntry(entry, String(error?.code ?? 'WATCH_THROW'));
      return;
    }
  }
  // 不传 options 的 refresh：Forge 在 merged 后已停自动轮询，终态也能强制再 poll 一次。
  try {
    if (entry.ref != null && typeof entry.forge?.refresh === 'function') entry.forge.refresh(entry.ref);
  } catch (error) {
    warnWith(active?.deps, { type: 'forge-watch', dir: entry.dir, id: entry.id, code: String(error?.code ?? 'REFRESH_THROW') });
  }
  if (entry.latestSnapshot) enqueueSnapshot(entry, entry.latestSnapshot);
}

function entryMatchesIssue(entry, issue) {
  const attempt = attemptOf(issue);
  if (entry.attempt !== attempt) return false;
  const prAttempt = Number(issue?.prAttempt);
  if (Number.isSafeInteger(prAttempt) && prAttempt > 0 && prAttempt !== attempt) return false;
  if (entry.prNumber && issue?.prNumber != null && String(issue.prNumber) !== entry.prNumber) return false;
  return true;
}

async function cleanupForEntry(entry) {
  const deps = active?.deps;
  if (!deps) return;
  try {
    const result = await deps.cleanupMergedPrCopies(entry.dir, { loadIssues: deps.loadIssues }, deps.runCommand);
    for (const row of result?.failed ?? []) {
      warnWith(deps, { type: 'forge-watch-cleanup', dir: entry.dir, ...row });
    }
  } catch (error) {
    warnWith(deps, { type: 'forge-watch-cleanup', dir: entry.dir, id: entry.id, code: String(error?.code ?? 'THROW') });
  }
}

async function processSnapshot(entry, snapshot) {
  if (!isCurrentEntry(entry)) return;
  const deps = active.deps;
  const fp = snapshotFingerprint(snapshot);
  if (!entry.failed && entry.appliedFingerprint === fp) return;

  let issue;
  try {
    issue = await deps.getIssue(entry.dir, entry.id);
  } catch (error) {
    if (isCurrentEntry(entry)) failEntry(entry, String(error?.code ?? 'GET_ISSUE_THROW'));
    return;
  }
  if (!isCurrentEntry(entry)) return;
  if (!issue) { disposeEntry(entry); return; }
  if (!entryMatchesIssue(entry, issue)) { disposeEntry(entry); return; }

  const status = String(issue.status ?? '').trim().toUpperCase();
  const terminal = TERMINAL.has(status);
  const state = String(snapshot?.state ?? '').toLowerCase();
  const snapNumber = snapshot?.ref?.number ?? snapshot?.number ?? snapshot?.prNumber;
  if (snapNumber != null && entry.prNumber && String(snapNumber) !== entry.prNumber) return;

  // #469：别的仓（repo slug 不匹配）的 PR 快照不是我们这条单的 —— 整条忽略，不收敛、不喊。
  const snapRepo = snapshotRepo(snapshot);
  const boundRepo = boundPrOf(entry, issue)?.repo ?? '';
  if (snapRepo && boundRepo && snapRepo.toLowerCase() !== boundRepo.toLowerCase()) return;

  // #469：CI 变红也叫（之前没有任何路径会叫）：只认绑定的 PR（仓 + 号对上）+ 有人在听，
  // 且按 commit sha 去重（同一 sha 只喊一次，新 sha 再红才再喊；基线落盘，重启不重喊）。
  if (String(snapshot?.checksRollup ?? '').toLowerCase() === 'failure') {
    const bound = snapshotBoundPr(entry, issue, snapshot);
    if (bound && await attentionListening(entry.dir, deps)) {
      if (!isCurrentEntry(entry)) return;
      const sha = String(snapshot?.headSha ?? '');
      const failed = (Array.isArray(snapshot?.checks) ? snapshot.checks : [])
        .filter((check) => String(check?.conclusion ?? check?.state ?? check?.status ?? '').toLowerCase() === 'failure')
        .map((check) => String(check?.name ?? check?.context ?? 'check'))
        .sort();
      announceOnce(entry, deps, `pr-ci:${bound.key}:${sha}`, {
        kind: 'ci-failed',
        subject: `#${entry.id}`,
        // #469：reason 带 sha —— 事件 id 含 reason 的哈希，新 sha 再红才能是「新事实」。
        reason: (failed.length
          ? `PR #${snapNumber ?? entry.prNumber} CI 变红 @${sha.slice(0, 7)}：${failed.join(', ')}`
          : `PR #${snapNumber ?? entry.prNumber} CI 变红 @${sha.slice(0, 7)}`),
      });
    }
  }

  // 已落地的 merged：跳过详情读，直接清理并释放 watcher。
  if (state === 'merged' && status === 'DONE' && issue.mergeCommit && issue.remoteMerged === true) {
    await cleanupForEntry(entry);
    if (isCurrentEntry(entry)) { markSuccess(entry, fp); disposeEntry(entry); }
    return;
  }
  if (state === 'open') {
    // PR 重开不自动回翻本地状态（READY 保持，避免覆盖返工/标签结论）；终态单顺手释放 watcher。
    markSuccess(entry, fp);
    if (terminal || issue.mergeCommit) disposeEntry(entry);
    return;
  }

  let actions = [];
  let merged = false;
  if (state === 'merged' || (state === 'closed' && snapshot?.mergedAt)) {
    const parsed = parsePrUrl(issue.prUrl);
    const repo = issue.repo || parsed?.repo || '';
    const number = String(issue.prNumber || entry.prNumber || parsed?.prNumber || snapNumber || '');
    if (!repo || !number) { failEntry(entry, 'NO_PR_IDENTITY'); return; }
    let read;
    try {
      read = await deps.fetchPrByNumber(repo, number, deps.runCommand, { cwd: entry.dir });
    } catch (error) {
      if (isCurrentEntry(entry)) failEntry(entry, String(error?.code ?? 'DETAIL_THROW'));
      return;
    }
    if (!isCurrentEntry(entry)) return;
    const prState = read?.ok ? String(read.pr?.state ?? '').trim().toUpperCase() : '';
    const oid = read?.ok ? String(read.pr?.mergeCommit?.oid ?? '') : '';
    const mergedAt = read?.ok ? String(read.pr?.mergedAt ?? '') : '';
    if (!read?.ok || (prState && prState !== 'MERGED') || !oid || !mergedAt) {
      failEntry(entry, read?.code || 'NO_MERGE_COMMIT');
      return;
    }
    const pr = { number: Number(read.pr.number ?? number), state: 'MERGED', mergedAt, mergeCommit: { oid } };
    actions = prActionsForLocal(issue, pr);
    merged = true;
  } else if (state === 'closed') {
    const number = Number(issue.prNumber || entry.prNumber || parsePrUrl(issue.prUrl)?.prNumber || snapNumber || 0);
    const pr = { number, state: 'CLOSED', mergedAt: null };
    actions = prActionsForLocal(issue, pr);
  } else {
    return;
  }

  let applied;
  try {
    applied = await deps.applyRemoteActions(entry.dir, actions, { upsertIssue: deps.upsertIssue, getIssue: deps.getIssue });
  } catch (error) {
    if (isCurrentEntry(entry)) failEntry(entry, String(error?.code ?? 'APPLY_THROW'));
    return;
  }
  if (!isCurrentEntry(entry)) return;
  const actionTypes = new Set(actions.map((action) => action.type));
  const rejectedRow = (applied?.rejected ?? []).find((row) => String(row.id) === String(entry.id) && actionTypes.has(row.type));
  if (rejectedRow) { failEntry(entry, rejectedRow.code || 'REJECTED'); return; }

  const after = await deps.getIssue(entry.dir, entry.id).catch(() => null);
  if (!isCurrentEntry(entry)) return;
  const targetOk = merged
    ? !!after && String(after.status ?? '').toUpperCase() === 'DONE' && Boolean(after.mergeCommit) && after.remoteMerged === true
    : !!after && String(after.status ?? '').toUpperCase() === 'READY';
  if (!targetOk) { failEntry(entry, 'NOT_LANDED'); return; }

  // #469：PR 状态收敛（merged / closed）后叫醒主控 —— 之前只有 GitHub 新 issue 导入会叫。
  // 只认绑定的 PR（仓 + 号对上）；同一 PR 同一状态只喊一次（基线落盘，重启不重喊）。
  const bound = snapshotBoundPr(entry, issue, snapshot);
  if (bound && await attentionListening(entry.dir, deps)) {
    if (!isCurrentEntry(entry)) return;
    const prNumber = String(issue.prNumber || entry.prNumber || parsePrUrl(issue.prUrl)?.prNumber || snapNumber || '');
    announceOnce(entry, deps, `pr-state:${bound.key}:${merged ? 'merged' : 'closed'}`, {
      kind: 'pr-merged',
      subject: `#${entry.id}`,
      reason: merged
        ? `PR #${prNumber} 已合并，台账转 DONE（mergeCommit ${after?.mergeCommit ?? ''}）`
        : `PR #${prNumber} 已关闭未合入，台账退回 READY`,
    });
  }

  // 状态标签回写：与 runGithubSync 同路径；无 token 走 pending + warning，下一轮会话同步收敛。
  const gh = { repo: issue.repo || parsePrUrl(issue.prUrl)?.repo };
  let token = '';
  try { token = await deps.loadSessionToken(entry.dir); } catch { token = ''; }
  if (!isCurrentEntry(entry)) return;
  try {
    const labelWarnings = await deps.syncWatcherStatusLabels({
      dir: entry.dir, actions, rejected: applied?.rejected ?? [], gh, token, issueStore: { getIssue: deps.getIssue, loadIssues: deps.loadIssues },
      binding: { repoId: issue.repoId, fullName: gh.repo },
    });
    for (const warning of labelWarnings ?? []) warnWith(deps, warning);
  } catch (error) {
    warnWith(deps, { type: 'status-label-sync', dir: entry.dir, id: entry.id, code: String(error?.code ?? 'THROW'), reason: String(error?.message ?? error) });
  }
  if (!isCurrentEntry(entry)) return;

  if (merged) {
    await cleanupForEntry(entry);
    if (isCurrentEntry(entry)) { markSuccess(entry, fp); disposeEntry(entry); }
    return;
  }
  markSuccess(entry, fp);
}

function kick(entry) {
  if (!isCurrentEntry(entry)) return;
  if (entry.running) return;
  entry.running = true;
  entry.chain = entry.chain.then(async () => {
    try {
      while (entry.dirty) {
        entry.dirty = false;
        if (!isCurrentEntry(entry)) break;
        const snap = entry.latestSnapshot;
        if (!snap) continue;
        try {
          await processSnapshot(entry, snap);
        } catch (error) {
          if (isCurrentEntry(entry)) failEntry(entry, String(error?.code ?? error?.message ?? 'THROW'));
        }
      }
    } finally {
      entry.running = false;
      if (isCurrentEntry(entry) && entry.dirty) kick(entry);
    }
  }).catch(() => {});
}

function enqueueSnapshot(entry, snapshot) {
  if (!isCurrentEntry(entry) || !snapshot) return;
  entry.latestSnapshot = snapshot;
  entry.dirty = true;
  kick(entry);
}

function onUpdate(entry, update) {
  try {
    if (!isCurrentEntry(entry)) return;
    const failure = update?.failure;
    if (failure) {
      const code = String(failure.code ?? 'unknown');
      if (entry.lastFailureCode !== code) {
        entry.lastFailureCode = code;
        warnWith(active?.deps, { type: 'forge-watch', dir: entry.dir, id: entry.id, code });
      }
      return; // failure 不是状态变化，台账不动
    }
    const snapshot = update?.snapshot;
    if (!snapshot) return;
    if (entry.lastFailureCode) entry.lastFailureCode = '';
    enqueueSnapshot(entry, snapshot);
  } catch (error) {
    warnWith(active?.deps, { type: 'forge-watch', dir: entry?.dir ?? '', id: entry?.id ?? '', code: String(error?.code ?? error?.message ?? 'CALLBACK_THROW') });
  }
}

async function runEnsure(a, dir, id, key) {
  const deps = a.deps;
  const forge = a.forge;
  let issue;
  try {
    issue = await deps.getIssue(dir, id);
  } catch (error) {
    if (active === a) {
      const current = a.entries.get(key);
      if (current) failEntry(current, String(error?.code ?? 'GET_ISSUE_THROW'));
    }
    return;
  }
  if (active !== a) return;
  const old = a.entries.get(key) || null;
  if (!issue) { if (old) disposeEntry(old); return; }

  const status = String(issue.status ?? '').trim().toUpperCase();
  if (terminalOf(status) || issue.mergeCommit) { if (old) disposeEntry(old); return; }
  if (!issue.prUrl) { if (old) disposeEntry(old); return; }
  const parsed = parsePrUrl(issue.prUrl);
  if (!parsed) { if (old) disposeEntry(old); return; }

  const attempt = attemptOf(issue);
  const prAttempt = Number(issue.prAttempt);
  if (issue.prNumber && Number.isSafeInteger(prAttempt) && prAttempt > 0 && prAttempt !== attempt) {
    if (old) disposeEntry(old);
    return; // PR 不再属于当前 attempt
  }
  if (status !== 'REVIEW' && status !== 'READY') { if (old) disposeEntry(old); return; }

  let ref = null;
  try { ref = typeof forge.changeRequestFromUrl === 'function' ? forge.changeRequestFromUrl(issue.prUrl) : null; } catch { ref = null; }
  if (ref == null) return; // Forge 不可用：跳过，保留现状
  if (status === 'READY' && !old) return; // 启动/扫描只补 REVIEW；READY 由进程内已有 Entry 观察

  const refKey = refIdentity(ref);
  const prNumber = String(issue.prNumber || parsed.prNumber || '');
  if (old && old.dispose && old.gen === a.gen && old.forge === forge && old.refKey === refKey && old.attempt === attempt && old.prNumber === prNumber) {
    if (old.failed || old.dirty) retryEntry(old);
    return;
  }
  const oldHadWatch = Boolean(old?.dispose);
  if (old) disposeEntry(old);
  if (status === 'READY' && oldHadWatch) return;

  // 下面整段无 await：Entry 落 Map 与 watch 注册在同一同步段完成，并发 ensure 不会重复注册。
  const entry = {
    key, gen: a.gen, forge, entriesRef: a.entries, refKey, ref, prNumber, attempt,
    dir, id, dispose: null, chain: Promise.resolve(), latestSnapshot: undefined,
    dirty: false, failed: false, retryTimer: null, retries: 0, running: false,
    appliedFingerprint: '', lastFailureCode: '', lastEnqueuedFingerprint: '',
  };
  a.entries.set(key, entry);
  try {
    const stop = forge.watch(ref, (update) => onUpdate(entry, update));
    entry.dispose = typeof stop === 'function' ? stop : null;
  } catch (error) {
    entry.dispose = null;
    failEntry(entry, String(error?.code ?? 'WATCH_THROW'));
  }

  try {
    const seed = unwrapSeed(typeof forge.latest === 'function' ? forge.latest(ref) : undefined);
    if (seed) {
      onUpdate(entry, { snapshot: seed });
      if (String(seed.state ?? '').toLowerCase() !== 'merged' && typeof forge.refresh === 'function') {
        try { forge.refresh(ref); } catch (error) {
          warnWith(deps, { type: 'forge-watch', dir, id, code: String(error?.code ?? 'REFRESH_THROW') });
        }
      }
    }
  } catch (error) {
    warnWith(deps, { type: 'forge-watch', dir, id, code: String(error?.code ?? 'LATEST_THROW') });
  }
}

function terminalOf(status) {
  return TERMINAL.has(String(status ?? '').trim().toUpperCase());
}

/**
 * 接入动态可选的 `forge` 服务：每次回调执行即新 generation（先清旧 Entry 再重扫 listDirs）。
 * 返回 { dispose } 供手动/测试释放（宿主侧由 ctx.effect 兜底）。
 */
export function initForgeWatch(ctx, options = {}) {
  const listDirs = typeof options?.listDirs === 'function' ? options.listDirs : () => [];
  const depsBase = { ...DEFAULT_DEPS, ...(options?.deps ?? {}) };
  let disposed = false;
  const stopOuter = () => {
    disposed = true;
    cleanupActive();
  };
  if (typeof ctx?.effect === 'function') {
    try { ctx.effect(() => stopOuter); } catch { /* 宿主 effect 注册失败不挡加载 */ }
  }
  try {
    ctx.inject(['forge'], (forgeCtx) => {
      if (disposed) return;
      const forge = forgeCtx?.forge ?? (typeof forgeCtx?.get === 'function' ? forgeCtx.get('forge') : null);
      if (!forge) return;
      cleanupActive();
      const gen = Symbol('forge-watch-gen');
      const next = { gen, forge, entries: new Map(), pending: new Map(), deps: depsBase };
      active = next;
      if (typeof forgeCtx?.effect === 'function') {
        try { forgeCtx.effect(() => () => cleanupGeneration(gen)); } catch { /* 同上 */ }
      }
      Promise.resolve().then(async () => {
        if (active !== next) return;
        scanDepth += 1;
        try {
          let dirs = [];
          try { dirs = listDirs() ?? []; } catch { dirs = []; }
          for (const dir of dirs) {
            if (active !== next) return;
            try { await ensureForgeWatches(dir); } catch { /* 单目录失败不挡其它目录 */ }
          }
        } finally { scanDepth = Math.max(0, scanDepth - 1); }
      }).catch(() => {});
    });
  } catch (error) {
    warnWith(depsBase, { type: 'forge-watch', dir: '', id: '', code: String(error?.code ?? 'INJECT_THROW') });
  }
  return { dispose: stopOuter };
}

export async function ensureForgeWatchesForDirs(dirs) {
  const a = active;
  if (!a) return;
  scanDepth += 1;
  try {
    for (const dir of Array.isArray(dirs) ? dirs : []) {
      if (active !== a) return;
      try { await ensureForgeWatches(dir); } catch { /* 单目录失败不挡其它目录 */ }
    }
  } finally { scanDepth = Math.max(0, scanDepth - 1); }
}

export async function ensureForgeWatches(dir) {
  const a = active;
  if (!a) return;
  scanDepth += 1;
  try {
    const deps = a.deps;
    let ledger;
    try { ledger = await deps.loadIssues(dir); } catch { ledger = { issues: [] }; }
    if (active !== a) return;
    const scanned = new Set();
    for (const issue of ledger?.issues ?? []) {
      if (String(issue?.status ?? '').trim().toUpperCase() !== 'REVIEW') continue;
      if (!issue.prUrl || issue.mergeCommit) continue;
      const key = dirKeyOf(dir, issue.id);
      scanned.add(key);
      try { await ensureForgeWatchForIssue(dir, String(issue.id)); } catch { /* 单条失败留待下次 */ }
      if (active !== a) return;
    }
    // 已有 Entry 的失败/脏重试（例如已转 READY 但仍保持观察 reopen 的条目）
    for (const entry of [...a.entries.values()]) {
      if (scanned.has(entry.key)) continue;
      if (!entry.key.startsWith(`${canonicalWorkspace(dir)}::`)) continue;
      if (entry.failed || entry.dirty) retryEntry(entry);
    }
    try { await deps.cleanupMergedPrCopies(dir, { loadIssues: deps.loadIssues }, deps.runCommand); } catch { /* 清理失败下一轮再试 */ }
  } finally { scanDepth = Math.max(0, scanDepth - 1); }
}

export function ensureForgeWatchForIssue(dir, issueId) {
  const a = active;
  if (!a || !a.forge) return Promise.resolve();
  const key = dirKeyOf(dir, issueId);
  const inFlight = a.pending.get(key);
  if (inFlight) return inFlight;
  const task = runEnsure(a, dir, String(issueId), key)
    .catch((error) => {
      warnWith(a.deps, { type: 'forge-watch', dir, id: String(issueId), code: String(error?.code ?? 'ENSURE_THROW') });
    })
    .finally(() => {
      if (a.pending.get(key) === task) a.pending.delete(key);
    });
  a.pending.set(key, task);
  return task;
}

/** 测试/诊断只读视图（非业务 API）：暴露当前 generation 的 Entry 摘要。 */
export function inspectForgeWatch() {
  if (!active) return { active: false, generation: null, entries: [], timers: liveTimers.size, pending: 0, busy: scanDepth };
  return {
    active: true,
    generation: active.gen,
    timers: liveTimers.size,
    pending: active.pending.size,
    busy: scanDepth,
    entries: [...active.entries.values()].map((entry) => ({
      key: entry.key, gen: entry.gen, id: entry.id, dir: entry.dir,
      failed: entry.failed, dirty: entry.dirty, running: entry.running, retries: entry.retries,
      hasTimer: !!entry.retryTimer, hasWatch: typeof entry.dispose === 'function',
      latestSnapshot: entry.latestSnapshot,
    })),
  };
}
