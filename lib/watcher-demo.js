// lib/watcher-demo.js — watcher 的 demo 自检（#97 远端回写 / 只读批处理 / 自动合并 / 缺单探测）。
// 拆分时从 watcher.js 原样搬出；直接执行本文件触发。
import { join, resolve as pathResolve } from 'node:path';
import { loadIssues, upsertIssue, getIssue } from './concerto-store.js';
import { importRemoteIssues } from './remote-store.js';
import { createWatcher } from './watcher.js';
// #374：GitHub 默认传输是 gh api，demo 的假 GitHub 要从传输层开关接进来（打桩 globalThis.fetch 已不生效）。
import { overrideGithubFetch } from './concerto-gh-http.js';

async function demo() {
  const assert = (condition, message) => { if (!condition) throw new Error(`FAIL: ${message}`); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'concerto-watcher-'));
  const missingRoot = await mkdtemp(join(tmpdir(), 'concerto-watcher-missing-'));
  const emptyRoot = await mkdtemp(join(tmpdir(), 'concerto-watcher-empty-'));
  let remote = {
    number: 12, node_id: 'I_12', state: 'open', state_reason: null,
    title: 'remote', body: 'body', labels: [{ name: 'bug' }], updated_at: '2026-01-01T00:00:00Z',
  };
  let remote2 = { ...remote, number: 13, node_id: 'I_13', title: 'remote 2' };
  let listed = true;
  let directStatus = 200;
  let directReads = 0;
  let saveCount = 0;
  overrideGithubFetch(async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/repos/acme/app') {
      return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => ({ id: 101, full_name: 'acme/app', default_branch: 'main' }) };
    }
    if (/\/issues\/\d+$/.test(parsed.pathname)) {
      directReads += 1;
      return { ok: directStatus < 400, status: directStatus, headers: { get: () => undefined }, json: async () => remote };
    }
    return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => listed ? [remote, remote2] : [] };
  });
  const env = {
    ctx: { get: () => ({}) },
    config: { autoCreate: false },
    executorFor: () => { throw new Error('read-only sync dispatched work'); },
    makeMemoryFor: () => { throw new Error('read-only sync accessed executor memory'); },
    trackConcertoChild: () => { throw new Error('read-only sync tracked a child'); },
    makeSemanticRoute: () => { throw new Error('read-only sync built a dispatch route'); },
    sessionCwd: () => root,
    CONCERTO_CHILDREN: new Map(),
    issueStore: {
      loadIssues,
      getIssue,
      upsertIssue: async (...args) => { saveCount += 1; return upsertIssue(...args); },
    },
  };
  try {
    const watcher = createWatcher(env);
    const parent = { id: 'root' };
    const first = await watcher.runGithubSync(root, parent, { repo: 'acme/app' });
    assert(first.ok && first.results.every((row) => row.status === 'imported'), 'initial import results');
    assert(first.created.length === 2 && first.created[0].githubNumber === '12' && first.created[0].title, 'imported issues are reported for waking the director');
    const wakes = [];
    const wakeWatcher = createWatcher({ ...env, promptText: async (sid, text) => { wakes.push({ sid, text }); return { ok: true }; } });
    await wakeWatcher.wakeOnNewIssues(parent, first);
    assert(wakes.length === 1 && wakes[0].sid === 'root' && wakes[0].text.includes('#12') && wakes[0].text.includes('dispatch'), 'new github issues wake the director with an actionable line');
    await wakeWatcher.wakeOnNewIssues(parent, { created: [] });
    assert(wakes.length === 1, 'no wake when a poll imports nothing');
    await createWatcher(env).wakeOnNewIssues(parent, first);
    assert(wakes.length === 1, 'a host without promptText never wakes anyone');
    let row = (await loadIssues(root)).issues[0];
    assert(row.id === '1' && row.status === 'READY' && row.repoId === 101, 'import creates ledger row only');
    await upsertIssue(root, { id: row.id, status: 'RUNNING', executionStatus: 'RUNNING', report: 'keep', worktree: 'keep' });
    remote = { ...remote, title: 'steady', updated_at: '2026-01-02T00:00:00Z' };
    remote2 = { ...remote2, title: 'steady 2', updated_at: '2026-01-02T00:00:00Z' };
    const changed = await watcher.runGithubSync(root, parent, { repo: 'acme/app' });
    assert(changed.results.every((row) => row.status === 'updated') && saveCount === 2, 'multiple issue actions each go through upsertIssue');
    row = await getIssue(root, '1');
    assert(row.status === 'RUNNING' && row.title === 'steady', 'open steady state preserves execution');
    const updatedAt = row.updatedAt;
    const repeated = await watcher.runGithubSync(root, parent, { repo: 'acme/app' });
    assert(repeated.results.every((row) => row.status === 'unchanged') && saveCount === 2, 'repeat poll has truthful unchanged results and no save');
    assert((await getIssue(root, '1')).updatedAt === updatedAt, 'repeat poll preserves local updatedAt');
    remote = { ...remote, state: 'closed', state_reason: 'completed', updated_at: '2026-01-03T00:00:00Z' };
    remote2 = { ...remote2, state: 'closed', state_reason: 'completed', updated_at: '2026-01-03T00:00:00Z' };
    await watcher.runGithubSync(root, parent, { repo: 'acme/app' });
    row = await getIssue(root, '1');
    assert(row.status === 'RUNNING' && row.closedByRemote === true && saveCount === 6, 'remote close marks closedByRemote without faking DONE');
    remote = { ...remote, state: 'open', state_reason: null, updated_at: '2026-01-04T00:00:00Z' };
    remote2 = { ...remote2, state: 'open', state_reason: null, updated_at: '2026-01-04T00:00:00Z' };
    await watcher.runGithubSync(root, parent, { repo: 'acme/app' });
    row = await getIssue(root, '1');
    assert(row.status === 'READY' && row.attempt === 2 && row.report === 'keep' && row.worktree === 'keep', 'reopen preserves history');

    const autoRoot = await mkdtemp(join(tmpdir(), 'concerto-watcher-automerge-'));
    try {
      const binding = { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' };
      await importRemoteIssues(autoRoot, binding, [remote]);
      await upsertIssue(autoRoot, { id: '1', status: 'REVIEW', prNumber: 7, prId: 'PR_7', prAttempt: 1, headSha: 'abc', baseBranch: 'main' });
      let prView = {
        id: 'PR_7', number: 7, state: 'OPEN', isDraft: false, mergedAt: null, baseRefName: 'main', headRefOid: 'abc',
        headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' }, author: { login: 'alice' },
        labels: [{ name: 'automerge' }], mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
        reviews: [{ author: { login: 'bob' }, state: 'APPROVED', submittedAt: '2026-01-01T00:00:00Z' }],
        statusCheckRollup: [{ conclusion: 'SUCCESS' }], autoMergeRequest: null,
      };
      let views = 0;
      let merges = 0;
      const autoWatcher = createWatcher({ ...env, githubRunCommand: async (argv) => {
        if (argv[2] === 'view') { views += 1; return { code: 0, stdout: JSON.stringify(prView), stderr: '' }; }
        assert(argv.join(' ') === 'gh pr merge 7 --auto --squash --repo acme/app --match-head-commit abc', 'watcher merge argv');
        merges += 1;
        return { code: 0, stdout: '', stderr: '' };
      } });
      listed = false;
      const off = await autoWatcher.runGithubSync(autoRoot, parent, { repo: 'acme/app', autoMerge: false });
      assert(off.ok && views === 1 && merges === 0 && !(await getIssue(autoRoot, '1')).autoMergeStatus, 'watcher autoMerge defaults off');
      const on = await autoWatcher.runGithubSync(autoRoot, parent, { repo: 'acme/app', autoMerge: true });
      row = await getIssue(autoRoot, '1');
      assert(on.ok && views === 2 && merges === 1 && row.autoMergeStatus === 'queued' && row.status === 'REVIEW', 'watcher queues only, without DONE');
      prView = { ...prView, autoMergeRequest: { enabledAt: '2026-01-02T00:00:00Z' } };
      await autoWatcher.runGithubSync(autoRoot, parent, { repo: 'acme/app', autoMerge: true });
      assert(views === 3 && merges === 1 && (await getIssue(autoRoot, '1')).autoMergeEnabledAt === '2026-01-02T00:00:00Z', 'one PR GET per poll and idempotent queued request');
      prView = { ...prView, state: 'MERGED', mergedAt: '2026-01-03T00:00:00Z', mergeCommit: { oid: 'merged-sha' } };
      await autoWatcher.runGithubSync(autoRoot, parent, { repo: 'acme/app', autoMerge: true });
      assert(merges === 1 && (await getIssue(autoRoot, '1')).status === 'DONE', 'real merged PR still reconciles to DONE without merge');
    } finally {
      await rm(autoRoot, { recursive: true, force: true });
    }

    const binding = { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' };
    await importRemoteIssues(emptyRoot, binding, [remote]);
    listed = false;
    directStatus = 200;
    const emptyReads = directReads;
    await createWatcher(env).runGithubSync(emptyRoot, parent, { repo: 'acme/app' });
    assert(directReads === emptyReads + 1, 'first empty full list checks absence once');
    await createWatcher(env).runGithubSync(emptyRoot, parent, { repo: 'acme/app' });
    assert(directReads === emptyReads + 1, 'persisted full-list state prevents repeat absence GET');

    await importRemoteIssues(missingRoot, binding, [remote]);
    directStatus = 404;
    const missingWatcher = createWatcher(env);
    await missingWatcher.runGithubSync(missingRoot, parent, { repo: 'acme/app' });
    assert((await getIssue(missingRoot, '1')).remoteMissingStrikes === 1, 'first direct 404 is tentative');
    await missingWatcher.runGithubSync(missingRoot, parent, { repo: 'acme/app' });
    assert((await getIssue(missingRoot, '1')).remoteStatus === 'remote-missing', 'second direct 404 marks missing');
    console.log('watcher: demo OK (read-only batch/no-op/empty-list)');
  } finally {
    overrideGithubFetch(null);
    await rm(root, { recursive: true, force: true });
    await rm(missingRoot, { recursive: true, force: true });
    await rm(emptyRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathResolve(process.argv[1]).endsWith('watcher-demo.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
