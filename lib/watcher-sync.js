// lib/watcher-sync.js — GitHub 轮询同步：拉远端 issue/PR，经 reconcile 翻译成本地动作后回写台账。
import { fetchRepository, fetchIssueByNumber, fetchSince, fetchPrByNumber } from './concerto-github.js';
import { bindRepository, findRepositoryBinding, importRemoteIssues, loadSyncState, saveSyncState } from './remote-store.js';
import { reconcile } from './remote-sync.js';
import { requestAutoMerge } from './auto-merge.js';
import { upsertIssue, getIssue, loadIssues } from './concerto-store.js';
import { cleanupWorkspace } from './concerto-worktree.js';
import { parsePrUrl } from './concerto-pr-gh.js';
import { sessionIdOf } from './concerto-workspace.js';
import { canonicalWorkspace, applyRemoteActions, logRemoteWarning } from './watcher-remote.js';
import { loadSessionToken } from './watcher-session.js';
import { syncIssueStatusLabel } from './concerto-github-writeback.js';
import { statusLabelFor, statusLabelNames, DEFAULT_OPEN_STATUS } from './status-labels.js';
import { retryPendingPromotions } from './concerto-knowledge-audit.js';

export function cachedRemote(local) {
  return {
    number: Number(local.githubNumber),
    node_id: local.remoteIssueId,
    state: local.remoteState?.state ?? 'open',
    state_reason: local.remoteState?.stateReason ?? null,
    updated_at: local.remoteState?.updatedAt ?? null,
    title: local.remoteSnapshot?.title ?? local.title ?? '',
    body: local.remoteSnapshot?.body ?? local.body ?? '',
    labels: local.remoteSnapshot?.labels ?? [],
    assignees: Array.isArray(local.assignees) ? local.assignees : undefined,
    // #298 审校：缓存快照的 labels 可能是上一轮的旧值，不能当状态标签真源（reconcile 据此跳过 fromLabel）。
    fromCache: true,
  };
}

/**
 * 本地单 action 白名单（#317）：没有对应 GitHub issue 的本地单只接受状态动作
 * （PR 合并/关闭）；快照回写会把 tags 等清空。runGithubSync 与 Forge 分支共用这一条。
 */
export function prActionsForLocal(local, pr) {
  return reconcile(local, cachedRemote(local), pr)
    .filter((action) => local.githubNumber || action.type === 'setStatus');
}

async function readPrFor(dir, local, binding, githubRunCommand) {
  if (!local?.prNumber || local.remoteStatus === 'remote-missing') return null;
  const read = await fetchPrByNumber(binding.fullName, local.prNumber, githubRunCommand, { cwd: dir });
  return read.ok ? read.pr : null;
}

/**
 * PR 模式收尾：扫台账里「远端 PR 已合并（remoteMerged=true）」且已是 DONE 的单 ——
 * 拆掉副本并删掉本地 issue 分支（#311：PR 已合进远端主干，分支不再保留），清 worktree 指针；
 * 本地 main 不动、不 pull。deleteBranch=true 只在 worktree 确认移除后生效，删分支失败按
 * cleanup-failed 留待下轮重试；分支已不存在算成功。
 * 不看当轮 pending：上一轮清理失败的单下一轮照样重试，不必等状态再变一次。
 * 走 cleanupWorkspace 的脏副本保护：副本里还有未提交改动就拒拆，分支也不动，留作人工现场。
 */
export async function cleanupMergedPrCopies(dir, issueStore = {}, runCommand) {
  const ledger = await (issueStore.loadIssues ?? loadIssues)(dir).catch(() => ({ issues: [] }));
  const cleanedCopies = [];
  const failed = [];
  for (const current of ledger.issues ?? []) {
    const id = String(current.id);
    if (!current?.worktree || String(current.status ?? '').toUpperCase() !== 'DONE' || current.remoteMerged !== true) continue;
    const removed = await cleanupWorkspace({
      issue: current,
      dir,
      runCommand,
      deleteBranch: true,
      allowUnmerged: true,
    });
    if (removed?.ok) cleanedCopies.push(id);
    else {
      failed.push({ id, status: 'cleanup-failed', reason: removed?.reason ?? '副本清理失败' });
    }
  }
  return { cleanedCopies, failed };
}

/**
 * #298 审校：watcher 驱动的本地状态变化（PR merged→DONE、关闭未合并 PR→READY、远端重开→READY）
 * 回写 status:* 标签；标签驱动的冲突收敛与守卫拒绝后的纠偏也在这里落。
 * 本轮没有 setStatus/newAttempt 动作、但本地状态与远端快照里的 status:* 不一致（如上一轮标签写失败）
 * 也在每轮重试收敛。按 id 去重，一轮最多写一次；成功收敛后远端快照与本地一致，下一轮自然不再写。
 * 失败只告警不阻断轮询。
 */
/** 台账里的一条 issue 是否归属当前绑定的仓库：有 repoId 比 repoId，本地自建单按 PR URL 归属。 */
function belongsToBinding(local, binding) {
  const repoId = Number(local?.repoId);
  if (Number.isSafeInteger(repoId) && repoId > 0) return repoId === binding.repoId;
  const parsed = parsePrUrl(local?.prUrl);
  return !!parsed && parsed.repo.toLowerCase() === String(binding.fullName ?? '').toLowerCase();
}

export async function syncWatcherStatusLabels({ dir, actions, rejected, gh, token, issueStore, binding }) {
  const read = issueStore.getIssue ?? getIssue;
  const loadAll = issueStore.loadIssues ?? loadIssues;
  const warnings = [];
  const attempted = new Set();
  const syncOne = async (id, checkStatus) => {
    if (attempted.has(id)) return;
    attempted.add(id);
    const current = await read(dir, id).catch(() => null);
    if (!current || !(current.githubNumber || current.source === 'github')) return;
    // githubNumber 只在仓库内唯一：不属于当前绑定仓库的单绝不能拿当前仓库的 URL 写标签。
    if (!belongsToBinding(current, binding)) return;
    const status = String(current.status ?? '').trim().toUpperCase();
    if (checkStatus !== undefined && status !== checkStatus) return;
    let sync;
    try {
      sync = await syncIssueStatusLabel({ repoRoot: dir, cfg: gh, issue: current, status: current.status, tokenOverride: token });
    } catch (error) {
      sync = { ok: false, code: 'THROW', reason: String(error?.message ?? error) };
    }
    if (sync && sync.ok === false) {
      warnings.push({ type: 'status-label-sync', id, status: current.status, code: String(sync.code ?? ''), reason: String(sync.reason ?? ''), at: new Date().toISOString() });
    }
  };
  for (const action of actions) {
    // newAttempt（远端重开）也是生命周期状态变化：本地落 READY 后要把远端旧 status:* 收敛回本地状态。
    if ((action?.type !== 'setStatus' && action?.type !== 'newAttempt') || !action.id) continue;
    const id = String(action.id);
    if (attempted.has(id)) continue;
    const labelDriven = action.fromLabel === true;
    const wasRejected = rejected.some((row) => String(row.id) === id && row.type === 'setStatus');
    // 标签驱动只做两件事：多枚 status:* 冲突收敛 / 被本地守卫拒绝后把标签纠回本地状态。
    if (labelDriven && !action.labelConflict && !wasRejected) continue;
    await syncOne(id, labelDriven ? undefined : String(action.status ?? '').trim().toUpperCase());
  }
  // 收敛轮次：不依赖本轮动作，按台账里最新的远端快照判断本地状态与远端 status:* 是否一致。
  const ledger = await loadAll(dir).catch(() => ({ issues: [] }));
  for (const issue of ledger.issues ?? []) {
    const id = String(issue.id);
    if (attempted.has(id) || String(issue.remoteStatus ?? '') === 'remote-missing') continue;
    if (!belongsToBinding(issue, binding)) continue;
    if (!(issue.githubNumber || issue.source === 'github')) continue;
    const wanted = statusLabelFor(issue.status);
    if (!wanted) continue;
    const remoteLabels = statusLabelNames(issue.remoteSnapshot?.labels ?? []).map((name) => name.toLowerCase());
    const consistent = remoteLabels.length
      ? remoteLabels.length === 1 && remoteLabels[0] === wanted.toLowerCase()
      : wanted === statusLabelFor(DEFAULT_OPEN_STATUS);
    if (!consistent) await syncOne(id);
    else if (String(issue.statusLabelPending ?? '').trim() !== '') {
      // 远端标签已与本地一致（可能被别人改回）：清掉待收敛标记，恢复标签真源。
      try { await upsertIssue(dir, { id, statusLabelPending: '' }); } catch { /* 清失败下轮再清 */ }
    }
  }
  return warnings;
}

/**
 * deps = { ghCache, issueStore, githubRunCommand, ensureConcerto }：ghCache 是 createWatcher
 * 级共享的响应缓存（dirKey -> Map<full URL, cached response>），跨轮询复用。
 */
export async function runGithubSync(dir, parent, gh, deps) {
  const { ghCache, issueStore = {}, githubRunCommand, ensureConcerto } = deps;
  const { loadIssues } = issueStore;
  await ensureConcerto(dir, parent, { boundRepo: gh?.repo ?? '' });
  // #327 审校：暂时无法验证的升格关系必须每轮都能自愈 —— 拉取失败/未绑仓库也不能跳过重试。
  // 重试结果随早退回执一起返回，失败只记 warning 不挡轮询。
  const retryPromotions = async (warnings = []) => {
    try {
      return await retryPendingPromotions(dir, { issueStore });
    } catch (error) {
      const warning = { type: 'promotion-retry', id: '', code: 'THROW', reason: String(error?.message ?? error), at: new Date().toISOString() };
      try { logRemoteWarning(warning); } catch { /* 留痕失败不挡轮询 */ }
      warnings.push(warning);
      return { retried: 0, changed: 0, ids: [] };
    }
  };
  const key = canonicalWorkspace(dir) + '::' + (sessionIdOf(parent) || 'nosid') + '::' + String(gh?.repo ?? '') + '::' + String(gh?.labels ?? '') + '::' + String(gh?.assignee ?? '');
  const token = await loadSessionToken(dir, parent).catch(() => '');
  if (!gh?.repo) {
    const promotionRetries = await retryPromotions();
    return { ok: false, code: 'NO_REPO', reason: 'GitHub repository is not configured.', promotionRetries };
  }
  let binding = await findRepositoryBinding(dir, gh.repo);
  if (!binding) {
    const repository = await fetchRepository(gh.repo, undefined, { token });
    if (!repository.ok) {
      const promotionRetries = await retryPromotions();
      return { ...repository, promotionRetries };
    }
    binding = await bindRepository(dir, repository.repository);
  }
  let cache = ghCache.get(key);
  if (!cache) { cache = new Map(); ghCache.set(key, cache); }
  const syncState = await loadSyncState(dir, key);
  const since = syncState.since;
  const fullList = !syncState.didFullList;
  const read = await fetchSince(binding.fullName, since, undefined, { token, cache, discovery: fullList, labels: gh.labels, assignee: gh.assignee });
  if (!read.ok) {
    const promotionRetries = await retryPromotions();
    return { ...read, results: [], promotionRetries };
  }
  const ledger = await (issueStore.loadIssues ?? loadIssues)(dir);
  const results = [];
  // 本轮新从 GitHub 导入的单：台账只是 READY，没人会自己动手 → 轮询器据此叫醒主管。
  const created = [];
  const prCandidates = [];
  const pending = [];
  const seen = new Set();
  const seenRemoteIds = new Set();
  const seenNumbers = new Set();
  for (const remote of read.issues) {
    const number = String(remote.githubNumber ?? remote.number ?? '');
    const nodeId = String(remote.node_id ?? '');
    if (!number || seenNumbers.has(number) || (nodeId && seenRemoteIds.has(nodeId))) continue;
    seenNumbers.add(number);
    if (nodeId) seenRemoteIds.add(nodeId);
    let local = ledger.issues.find((issue) => Number(issue.repoId) === binding.repoId && String(issue.githubNumber ?? '') === number);
    let importStatus = '';
    if (!local) {
      const imported = await importRemoteIssues(dir, binding, [remote]);
      importStatus = imported.results.find((row) => row.githubNumber === number)?.status ?? '';
      local = imported.issues.find((issue) => Number(issue.repoId) === binding.repoId && String(issue.githubNumber ?? '') === number);
      if (!local) {
        results.push({ githubNumber: number, status: 'tombstoned' });
        continue;
      }
    }
    const pr = await readPrFor(dir, local, binding, githubRunCommand);
    if (pr) prCandidates.push({ id: local.id, pr });
    const actions = reconcile(local, remote, pr);
    pending.push(...actions);
    seen.add(String(local.id));
    const status = importStatus === 'imported' ? 'imported' : (actions.length || importStatus === 'updated' ? 'updated' : 'unchanged');
    if (importStatus === 'imported') created.push({ id: String(local.id), githubNumber: number, title: local.title ?? '' });
    results.push({ id: String(local.id), githubNumber: number, status, actions: actions.map((action) => action.type) });
  }

  // Only a successful full listing schedules absence checks; incremental pages never do.
  // Filtered/sharded rows still get a direct GET before any missing strike is recorded.
  // A prior explicit 404 is retried on later polls until the missing threshold is reached.
  for (const local of ledger.issues) {
    if (Number(local.repoId) !== binding.repoId || seen.has(String(local.id)) || local.remoteStatus === 'remote-missing') continue;
    if (!fullList && !(Number(local.remoteMissingStrikes) > 0)) continue;
    const absence = reconcile(local, null);
    if (!absence.some((action) => action.type === 'fetchIssue')) continue;
    const direct = await fetchIssueByNumber(binding.fullName, local.githubNumber, undefined, { token, cache });
    if (!direct.ok && direct.code !== 'NOT_FOUND') continue;
    const pr = direct.ok ? await readPrFor(dir, local, binding, githubRunCommand) : null;
    if (pr) prCandidates.push({ id: local.id, pr });
    const actions = reconcile(local, direct.ok ? direct.issue : direct, pr);
    pending.push(...actions);
    seen.add(String(local.id));
    results.push({ id: String(local.id), githubNumber: String(local.githubNumber), status: actions.length ? 'updated' : (direct.ok ? 'unchanged' : 'missing-check'), actions: actions.map((action) => action.type) });
  }

  // PRs can merge without updating the linked issue, so poll persisted prNumber separately.
  for (const local of ledger.issues) {
    if (!belongsToBinding(local, binding) || seen.has(String(local.id)) || !local.prNumber) continue;
    const pr = await readPrFor(dir, local, binding, githubRunCommand);
    if (!pr) continue;
    prCandidates.push({ id: local.id, pr });
    // 没有对应 GitHub issue 的本地单只接受状态动作（PR 合并/关闭）；快照回写会把 tags 等清空。
    const actions = prActionsForLocal(local, pr);
    pending.push(...actions);
    results.push({ id: String(local.id), githubNumber: String(local.githubNumber), status: actions.length ? 'updated' : 'unchanged', actions: actions.map((action) => action.type) });
  }

  const applied = await applyRemoteActions(dir, pending, issueStore);
  const labelSyncWarnings = await syncWatcherStatusLabels({
    dir, actions: pending, rejected: applied.rejected, gh, token, issueStore, binding,
  }).catch((error) => [{ type: 'status-label-sync', id: '', code: 'THROW', reason: String(error?.message ?? error), at: new Date().toISOString() }]);
  // 自动轮询不读返回值：标签回写失败必须落盘留痕，不能只在手动同步的回执里出现。
  for (const warning of labelSyncWarnings) {
    try { logRemoteWarning(warning); } catch { /* 留痕失败不挡轮询 */ }
  }
  // PR 模式：远端 PR 已合并 → 上面的 reconcile 已把台账转 DONE；这里只拆副本，不动本地 main（不 pull）。
  const cleanup = await cleanupMergedPrCopies(dir, issueStore, githubRunCommand);
  for (const row of cleanup.failed) results.push(row);
  const cleanedCopies = cleanup.cleanedCopies;
  const autoMerge = [];
  if (gh.autoMerge === true) {
    for (const { id, pr } of prCandidates) {
      const current = await (issueStore.getIssue ?? getIssue)(dir, id);
      if (!current) continue;
      const merged = await requestAutoMerge(dir, current, pr, {
        enabled: gh.autoMerge, repo: gh.repo, runCommand: githubRunCommand, store: issueStore.upsertIssue ?? upsertIssue,
      });
      autoMerge.push({ id: String(id), ...merged, issue: undefined });
    }
  }
  const timestamps = read.issues.map((issue) => Date.parse(issue.updated_at)).filter(Number.isFinite);
  // Remote time only, with a one-second overlap for same-timestamp updates.
  const nextSince = timestamps.length ? new Date(Math.max(...timestamps) - 1000).toISOString() : since;
  await saveSyncState(dir, key, { didFullList: true, since: nextSince });
  // #327：暂时无法验证的升格关系（远端合并对象取回/重放执行失败等）要能在后续轮询里自愈，
  // 不能只等下一次 upsertIssue（可能永远等不到）。失败只记 warning，不挡轮询。
  const promotionRetries = await retryPromotions(labelSyncWarnings);
  return {
    ok: true, results, created, autoMerge, cleanedCopies, labelSyncWarnings, promotionRetries,
    warnings: [...(applied.warnings ?? []), ...labelSyncWarnings],
    notModified: read.notModified, retryAfterMs: read.retryAfterMs,
  };
}
