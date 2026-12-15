// lib/watcher-sync.js — GitHub 轮询同步：拉远端 issue/PR，经 reconcile 翻译成本地动作后回写台账。
import { fetchRepository, fetchIssueByNumber, fetchSince, fetchPrByNumber } from './studio-github.js';
import { bindRepository, findRepositoryBinding, importRemoteIssues, loadSyncState, saveSyncState } from './remote-store.js';
import { reconcile } from './remote-sync.js';
import { requestAutoMerge } from './auto-merge.js';
import { upsertIssue, getIssue } from './studio-store.js';
import { removeWorktree } from './studio-worktree.js';
import { sessionIdOf } from './studio-workspace.js';
import { canonicalWorkspace, applyRemoteActions } from './watcher-remote.js';
import { loadSessionToken } from './watcher-session.js';

function cachedRemote(local) {
  return {
    number: Number(local.githubNumber),
    node_id: local.remoteIssueId,
    state: local.remoteState?.state ?? 'open',
    state_reason: local.remoteState?.stateReason ?? null,
    updated_at: local.remoteState?.updatedAt ?? null,
    title: local.remoteSnapshot?.title ?? local.title ?? '',
    body: local.remoteSnapshot?.body ?? local.body ?? '',
    labels: local.remoteSnapshot?.labels ?? [],
  };
}

async function readPrFor(dir, local, binding, githubRunCommand) {
  if (!local?.prNumber || local.remoteStatus === 'remote-missing') return null;
  const read = await fetchPrByNumber(binding.fullName, local.prNumber, githubRunCommand, { cwd: dir });
  return read.ok ? read.pr : null;
}

/**
 * PR 模式收尾：pending 里「远端 PR 已合并」的 setStatus 动作（reconcile 打的 remoteMerged 标记）
 * 落地后，对应单已是 DONE —— 拆掉副本（保留分支与全部证据），清 worktree 指针；本地 main 不动、不 pull。
 */
export async function cleanupMergedPrCopies(dir, pending, issueStore = {}, runCommand) {
  const mergedIds = [...new Set((pending ?? [])
    .filter((action) => action?.type === 'setStatus' && action.remoteMerged === true)
    .map((action) => String(action.id)))];
  const cleanedCopies = [];
  const failed = [];
  for (const id of mergedIds) {
    const current = await (issueStore.getIssue ?? getIssue)(dir, id);
    if (!current?.worktree || String(current.status ?? '').toUpperCase() !== 'DONE') continue;
    const removed = await removeWorktree({
      worktree: String(current.worktree),
      branch: `issue-${id}`,
      repoRoot: dir,
      runCommand,
      keepBranch: true,
    });
    if (removed?.ok) {
      const stored = await (issueStore.upsertIssue ?? upsertIssue)(dir, { id, worktree: '' });
      if (stored?.ok !== false) cleanedCopies.push(id);
      else failed.push({ id, status: 'cleanup-failed', reason: stored?.note ?? stored?.reason ?? '副本指针清除失败' });
    } else {
      failed.push({ id, status: 'cleanup-failed', reason: removed?.reason ?? '副本清理失败' });
    }
  }
  return { cleanedCopies, failed };
}

/**
 * deps = { ghCache, issueStore, githubRunCommand, ensureStudio }：ghCache 是 createWatcher
 * 级共享的响应缓存（dirKey -> Map<full URL, cached response>），跨轮询复用。
 */
export async function runGithubSync(dir, parent, gh, deps) {
  const { ghCache, issueStore = {}, githubRunCommand, ensureStudio } = deps;
  const { loadIssues } = issueStore;
  await ensureStudio(dir, parent, { boundRepo: gh?.repo ?? '' });
  const key = canonicalWorkspace(dir) + '::' + (sessionIdOf(parent) || 'nosid') + '::' + String(gh?.repo ?? '') + '::' + String(gh?.labels ?? '') + '::' + String(gh?.assignee ?? '');
  const token = await loadSessionToken(dir, parent).catch(() => '');
  if (!gh?.repo) return { ok: false, code: 'NO_REPO', reason: 'GitHub repository is not configured.' };
  let binding = await findRepositoryBinding(dir, gh.repo);
  if (!binding) {
    const repository = await fetchRepository(gh.repo, undefined, { token });
    if (!repository.ok) return repository;
    binding = await bindRepository(dir, repository.repository);
  }
  let cache = ghCache.get(key);
  if (!cache) { cache = new Map(); ghCache.set(key, cache); }
  const syncState = await loadSyncState(dir, key);
  const since = syncState.since;
  const fullList = !syncState.didFullList;
  const read = await fetchSince(binding.fullName, since, undefined, { token, cache, discovery: fullList, labels: gh.labels, assignee: gh.assignee });
  if (!read.ok) return { ...read, results: [] };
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
    if (Number(local.repoId) !== binding.repoId || seen.has(String(local.id)) || !local.prNumber) continue;
    const pr = await readPrFor(dir, local, binding, githubRunCommand);
    if (!pr) continue;
    prCandidates.push({ id: local.id, pr });
    const actions = reconcile(local, cachedRemote(local), pr);
    pending.push(...actions);
    results.push({ id: String(local.id), githubNumber: String(local.githubNumber), status: actions.length ? 'updated' : 'unchanged', actions: actions.map((action) => action.type) });
  }

  await applyRemoteActions(dir, pending, issueStore);
  // PR 模式：远端 PR 已合并 → 上面的 reconcile 已把台账转 DONE；这里只拆副本，不动本地 main（不 pull）。
  const cleanup = await cleanupMergedPrCopies(dir, pending, issueStore, githubRunCommand);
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
  return { ok: true, results, created, autoMerge, cleanedCopies, notModified: read.notModified, retryAfterMs: read.retryAfterMs };
}
