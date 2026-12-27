// #364 strict 分支保护：必需检查开了 strict 后，每个 PR 合进 main 都让在飞的 PR 变 BEHIND，
// `gh pr merge --auto` 设上了也永远排不上队。requestAutoMerge 必须先 update-branch 一次、
// 重读新 head、再用新 sha 重排。updateBranch 注入替身，全程不碰 GitHub。
import test from 'node:test';
import assert from 'node:assert/strict';

import { requestAutoMerge } from '../lib/auto-merge.js';
import { fetchPrByNumber } from '../lib/concerto-github-read.js';

const ISSUE = { id: '4', attempt: 2, prAttempt: 2, prNumber: 7, prId: 'PR_7', headSha: 'abc', baseBranch: 'main', status: 'REVIEW' };
const PR = {
  id: 'PR_7', number: 7, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefOid: 'abc', baseRepo: 'acme/app',
  author: { login: 'alice' }, labels: [{ name: 'automerge' }], mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  reviews: [{ author: { login: 'bob' }, state: 'APPROVED', submittedAt: '2026-01-02T00:00:00Z' }],
  statusCheckRollup: [{ conclusion: 'SUCCESS' }], autoMergeRequest: null,
};
const OPTIONS = { enabled: true, repo: 'acme/app' };

function recorder() {
  const argv = [];
  const patches = [];
  return {
    argv,
    patches,
    runCommand: async (args) => { argv.push(args.join(' ')); return { code: 0, stdout: '' }; },
    store: async (_dir, patch) => { patches.push(patch); return { ...ISSUE, ...patch }; },
  };
}

test('BEHIND：update-branch 只调一次，且用重读的新 sha 重排（不是旧 sha）', async () => {
  const rec = recorder();
  let updates = 0;
  const updateBranch = async () => { updates += 1; return { ok: true, headRefOid: 'def' }; };
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: rec.runCommand, store: rec.store, updateBranch });

  assert.equal(result.ok, true);
  assert.equal(updates, 1, 'update-branch 只该调一次');
  assert.deepEqual(rec.argv, ['gh pr merge 7 --auto --squash --repo acme/app --match-head-commit def'], '排队必须用新 sha');
  assert.equal(result.alreadyQueued, false);
  assert.equal(rec.patches.at(-1).autoMergeHeadSha, 'def', '台账也记新 sha');
});

test('BEHIND + 已有 autoMergeRequest：不短路，仍先 update 一次再重排', async () => {
  const rec = recorder();
  let updates = 0;
  const result = await requestAutoMerge('/repo', ISSUE,
    { ...PR, mergeStateStatus: 'BEHIND', autoMergeRequest: { enabledAt: '2026-01-05T00:00:00Z' } },
    { ...OPTIONS, runCommand: rec.runCommand, store: rec.store, updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'def' }; } });

  assert.equal(result.ok, true);
  assert.equal(result.alreadyQueued, false, 'head 变了就不是幂等');
  assert.equal(updates, 1);
  assert.deepEqual(rec.argv, ['gh pr merge 7 --auto --squash --repo acme/app --match-head-commit def']);
});

test('update-branch 失败：update-branch-failed，不排队也不写台账', async () => {
  const rec = recorder();
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: rec.runCommand, store: rec.store, updateBranch: async () => ({ ok: false }) });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'update-branch-failed');
  assert.deepEqual(rec.argv, [], 'update 失败就不该再跑 merge');
  assert.deepEqual(rec.patches, [], '失败不写 queued');
});

test('默认 updateBranch：update-branch 一次 → 重读 headRefOid → 用新 sha 合并', async () => {
  const argv = [];
  const runCommand = async (args) => {
    argv.push(args.join(' '));
    return args.includes('view') ? { code: 0, stdout: JSON.stringify({ headRefOid: 'def' }) } : { code: 0, stdout: '' };
  };
  const patches = [];
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand, store: async (_dir, patch) => { patches.push(patch); return { ...ISSUE, ...patch }; } });

  assert.equal(result.ok, true);
  assert.deepEqual(argv, [
    'gh pr update-branch 7 --repo acme/app',
    'gh pr view 7 --repo acme/app --json headRefOid',
    'gh pr merge 7 --auto --squash --repo acme/app --match-head-commit def',
  ]);
  assert.equal(patches.at(-1).autoMergeHeadSha, 'def');
});

test('DIRTY：判 conflicts，连 update-branch 都不跑', async () => {
  const rec = recorder();
  let updates = 0;
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'DIRTY' },
    { ...OPTIONS, runCommand: rec.runCommand, store: rec.store, updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'def' }; } });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'conflicts');
  assert.equal(updates, 0);
  assert.deepEqual(rec.argv, []);
});

test('读 PR 必带 mergeStateStatus：少了它 BEHIND 分支永远走不到', async () => {
  const argv = [];
  const read = await fetchPrByNumber('acme/app', 7, async (args) => {
    argv.push(args.join(' '));
    return { code: 0, stdout: JSON.stringify({ number: 7, headRefOid: 'abc', mergeStateStatus: 'BEHIND' }) };
  });

  assert.equal(read.ok, true);
  assert.match(argv[0], / --json \S*mergeStateStatus/);
  assert.equal(read.pr.mergeStateStatus, 'BEHIND');
});
