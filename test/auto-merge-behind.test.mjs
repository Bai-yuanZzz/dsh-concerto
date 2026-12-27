// #364 strict 分支保护：必需检查开了 strict 后，每个 PR 合进 main 都让在飞的 PR 变 BEHIND，
// `gh pr merge --auto` 设上了也永远排不上队。requestAutoMerge 必须先 update-branch 一次、
// 重读新 head、再用新 sha 重排；身份只认「审校绑定的 headSha」或「上一轮我们排过的 autoMergeHeadSha」，
// 否则新提交没审过就自动合并。updateBranch / runCommand 注入替身，全程不碰 GitHub。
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
const VIEW_CMD = 'gh pr view 7 --repo acme/app --json headRefOid,mergeStateStatus,mergeable';

/** 台账写入侧：把 patch 记下来，返回落盘后的 issue（模拟 upsertIssue 的读回语义）。 */
function storeSpy(seed = ISSUE) {
  const patches = [];
  return {
    patches,
    store: async (_dir, patch) => { patches.push(patch); return { ...seed, ...patch }; },
  };
}

/** 只应出现 merge 命令的替身：命令串逐段断言，不走通用 {code:0}。 */
function mergeOnlyDouble(expectedSha) {
  const calls = [];
  const run = async (argv) => {
    const cmd = argv.join(' ');
    calls.push(cmd);
    assert.deepEqual(argv.slice(0, 10),
      ['gh', 'pr', 'merge', '7', '--auto', '--squash', '--repo', 'acme/app', '--match-head-commit', expectedSha],
      `只该跑一次 merge，且锁的是 ${expectedSha}；实际：${cmd}`);
    return { code: 0, stdout: '' };
  };
  return { calls, run };
}

/** 按 argv 分流的完整 gh 替身：update-branch / view / merge 各给各的结果。 */
function ghDouble({ update = { code: 0, stdout: '' }, view = { code: 0, stdout: JSON.stringify({ headRefOid: 'def' }) }, merge = { code: 0, stdout: '' } } = {}) {
  const calls = [];
  const run = async (argv) => {
    const cmd = argv.join(' ');
    calls.push(cmd);
    if (cmd === 'gh pr update-branch 7 --repo acme/app') return update;
    if (cmd === VIEW_CMD) return view;
    if (cmd.startsWith('gh pr merge 7 --auto --squash --repo acme/app --match-head-commit ')) return merge;
    throw new Error(`意外命令：${cmd}`);
  };
  return { calls, run };
}

test('BEHIND：update-branch 只调一次，且用重读的新 sha 重排（不是旧 sha）', async () => {
  const merge = mergeOnlyDouble('def');
  const spy = storeSpy();
  let updates = 0;
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: merge.run, store: spy.store, updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'def' }; } });

  assert.equal(result.ok, true);
  assert.equal(updates, 1, 'update-branch 只该调一次');
  assert.equal(merge.calls.length, 1);
  assert.equal(result.alreadyQueued, false);
  assert.equal(spy.patches.at(-1).autoMergeHeadSha, 'def', '新 sha 必须真的进 patch（不只活在返回值里）');
});

test('连跑两轮：第一轮 update 到 def，第二轮 head 已是 autoMergeHeadSha → 不再 update，仍能排队', async () => {
  // 第一轮：head=abc（审校绑定），BEHIND → update 到 def
  let updates = 0;
  const round1Store = storeSpy();
  const round1 = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: mergeOnlyDouble('def').run, store: round1Store.store,
      updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'def' }; } });
  assert.equal(round1.ok, true);
  assert.equal(updates, 1);

  // 第二轮：同一 PR 新 head=def 已落进台账 autoMergeHeadSha，这次只是 CLEAN → 零 update
  const persisted = { ...ISSUE, ...round1Store.patches.at(-1) };
  assert.equal(persisted.autoMergeHeadSha, 'def', '台账读回的值来自 patch');
  const round2Store = storeSpy(persisted);
  const round2 = await requestAutoMerge('/repo', persisted, { ...PR, headRefOid: 'def', mergeStateStatus: 'CLEAN' },
    { ...OPTIONS, runCommand: mergeOnlyDouble('def').run, store: round2Store.store,
      updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'nope' }; } });

  assert.equal(round2.ok, true, '第二轮必须还被认可（不再恒 identity-mismatch）');
  assert.equal(updates, 1, '第二轮不该再 update-branch');
  assert.equal(round2Store.patches.at(-1).autoMergeHeadSha, 'def');
});

test('第二轮又 BEHIND：以「上一轮排过的 head」为起点再 update 一次，链条不断', async () => {
  const persisted = { ...ISSUE, autoMergeHeadSha: 'def', autoMergeUpdates: 1 };
  let updates = 0;
  const spy = storeSpy(persisted);
  const result = await requestAutoMerge('/repo', persisted, { ...PR, headRefOid: 'def', mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: mergeOnlyDouble('ghi').run, store: spy.store,
      updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'ghi' }; } });

  assert.equal(result.ok, true);
  assert.equal(updates, 1);
  assert.equal(spy.patches.at(-1).autoMergeHeadSha, 'ghi');
});

test('反证：head 既不是 headSha 也不是 autoMergeHeadSha → identity-mismatch，零命令零写入', async () => {
  const spy = storeSpy();
  let updates = 0;
  const run = async (argv) => { throw new Error(`不该跑命令：${argv.join(' ')}`); };
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, headRefOid: 'unreviewed', mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: run, store: spy.store, updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'def' }; } });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'identity-mismatch');
  assert.equal(updates, 0, '没审过的 head 不许 update-branch');
  assert.deepEqual(spy.patches, []);
});

test('BEHIND + 已有 autoMergeRequest：不短路，仍先 update 一次再重排', async () => {
  const merge = mergeOnlyDouble('def');
  let updates = 0;
  const result = await requestAutoMerge('/repo', ISSUE,
    { ...PR, mergeStateStatus: 'BEHIND', autoMergeRequest: { enabledAt: '2026-01-05T00:00:00Z' } },
    { ...OPTIONS, runCommand: merge.run, store: storeSpy().store,
      updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'def' }; } });

  assert.equal(result.ok, true);
  assert.equal(result.alreadyQueued, false, 'head 变了就不是幂等');
  assert.equal(updates, 1);
  assert.equal(merge.calls.length, 1);
});

test('merge 失败但 head 已落盘：下一轮仍认得这个 head（不漏成 identity-mismatch）', async () => {
  // 这一格是上一轮审校的中危：update 换了 head，merge 命令却失败 → 若 head 没落盘就永久卡死。
  const gh = ghDouble({ merge: { code: 1, stderr: 'GraphQL: Pull request is not mergeable' } });
  const spy = storeSpy();
  const round1 = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store });

  assert.equal(round1.ok, false);
  assert.equal(round1.reason, 'merge-command-failed');
  const persisted = spy.patches.find((patch) => patch.autoMergeHeadSha === 'def');
  assert.ok(persisted, `新 head 必须在 merge 之前落盘，实际 patches=${JSON.stringify(spy.patches)}`);
  assert.equal(persisted.autoMergeUpdates, 0, '看见新 head 就算这次 attempt 的盲区结束，预算归零');

  // 第二轮：PR head 已经是 def（我们造的），台账里有它 → 不再 identity-mismatch
  const issue = { ...ISSUE, ...persisted };
  let updates = 0;
  const round2 = await requestAutoMerge('/repo', issue, { ...PR, headRefOid: 'def', mergeStateStatus: 'CLEAN' },
    { ...OPTIONS, runCommand: mergeOnlyDouble('def').run, store: storeSpy(issue).store,
      updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'x' }; } });
  assert.equal(round2.ok, true, 'head 落盘后下一轮必须还能排队');
  assert.equal(updates, 0);
});

test('update 后重读发现真冲突：回 MERGE_CONFLICT（不是 update-branch-failed），pending 留着等下一轮再读', async () => {
  const gh = ghDouble({ view: { code: 0, stdout: JSON.stringify({ headRefOid: 'def', mergeStateStatus: 'DIRTY', mergeable: 'CONFLICTING' }) } });
  const spy = storeSpy();
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'MERGE_CONFLICT');
  assert.equal(spy.patches[0].autoMergePendingHead, true, '命令之前就把「我们有一棵看不见的 head」写盘');
  assert.equal(gh.calls.length, 2, 'update + 一次重读即停，不发 merge');
});

test('per-attempt update 上限：已用满 2 次就回 update-limit，零命令', async () => {
  const issue = { ...ISSUE, autoMergeHeadSha: 'def', autoMergeUpdates: 2 };
  const spy = storeSpy(issue);
  const run = async (argv) => { throw new Error(`不该跑命令：${argv.join(' ')}`); };
  const result = await requestAutoMerge('/repo', issue, { ...PR, headRefOid: 'def', mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: run, store: spy.store, updateBranch: async () => { throw new Error('不该 update'); } });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'update-limit');
  assert.deepEqual(spy.patches, [], '被预算挡住时不写台账');
});

test('预算归零：pending 恢复时读到了新 head，旧计数不生效（不会变成终生 2 次）', async () => {
  const issue = { ...ISSUE, autoMergeUpdates: 2, autoMergePendingHead: true };
  const spy = storeSpy(issue);
  const gh = ghDouble({ view: { code: 0, stdout: JSON.stringify({ headRefOid: 'def', mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' }) } });
  const result = await requestAutoMerge('/repo', issue, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store,
      updateBranch: async () => { throw new Error('认领 head 后已是 CLEAN，不该再 update'); } });

  assert.equal(result.ok, true, '用过 2 次也不该永远挡住：看见新 head 就是新链条');
  assert.equal(spy.patches[0].autoMergeUpdates, 0, '看见新 head 时预算归零');
  assert.equal(spy.patches.at(-1).autoMergeUpdates, 0);
});

test('update-branch 失败：update-branch-failed + stderr 尾巴，不排队；pending 留在台账上', async () => {
  const spy = storeSpy();
  const gh = ghDouble({ update: { code: 128, stderr: 'remote: Permission to acme/app denied to token' } });
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'update-branch-failed');
  assert.match(result.stderrTail, /Permission to acme\/app denied/);
  assert.deepEqual(gh.calls, ['gh pr update-branch 7 --repo acme/app'], '失败后不该再跑 merge');
  assert.deepEqual(spy.patches, [{ id: '4', autoMergeUpdates: 1, autoMergePendingHead: true }], '只在命令之前写 pending，不写 queued');
});

test('回读失败：reread-failed（与 update-branch-failed 区分）+ stderr 尾巴，重读有上限', async () => {
  const spy = storeSpy();
  const gh = ghDouble({ view: { code: 1, stderr: 'HTTP 502: Bad Gateway' } });
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'reread-failed');
  assert.match(result.stderrTail, /502/);
  assert.equal(gh.calls.length, 4, '1 次 update + 3 次重读（REREAD_ATTEMPTS），然后停');
  assert.equal(gh.calls.filter((cmd) => cmd === VIEW_CMD).length, 3);
  assert.equal(spy.patches[0].autoMergePendingHead, true, '半步也必须留痕（上一轮审校的中危就是这里漏的）');
});

test('半步：update 成功但重读连续失败 → 下一轮认领 head 再排队，不 fallback 成 identity-mismatch', async () => {
  // 第一轮：update-branch 成功（GitHub 侧 head 已变 def），但重读三次全失败 —— 这是「我们改了但还看不见」。
  const round1 = ghDouble({ view: { code: 1, stderr: 'HTTP 502' } });
  const spy1 = storeSpy();
  const r1 = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: round1.run, store: spy1.store });
  assert.equal(r1.reason, 'reread-failed');
  const pendingPatch = spy1.patches.find((patch) => patch.autoMergePendingHead === true);
  assert.ok(pendingPatch, `命令之前必须落盘 pending，实际 ${JSON.stringify(spy1.patches)}`);
  assert.equal(pendingPatch.autoMergeUpdates, 1);

  // 台账读回：head 仍是快照里的 abc（我们看不见 def），pending 挂着。
  const persisted = { ...ISSUE, ...pendingPatch };
  assert.equal(persisted.autoMergeHeadSha, undefined);

  // 第二轮：pr 快照仍说 head=abc/BEHIND，但 GitHub 上已经是 def —— pending 要能继续走这条路。
  const gh2 = ghDouble({ view: { code: 0, stdout: JSON.stringify({ headRefOid: 'def', mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' }) } });
  const spy2 = storeSpy(persisted);
  const r2 = await requestAutoMerge('/repo', persisted, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh2.run, store: spy2.store });

  assert.equal(r2.ok, true, 'pending 放行到「重读 + 认领」，所以这一轮不是 identity-mismatch');
  assert.deepEqual(gh2.calls, [VIEW_CMD, 'gh pr merge 7 --auto --squash --repo acme/app --match-head-commit def'],
    'pending 只放行重读，绝不拿快照里的旧 sha 直接 merge');
  assert.equal(spy2.patches[0].autoMergeHeadSha, 'def');
  assert.equal(spy2.patches[0].autoMergePendingHead, false, '读回 head 才结束 pending');
  assert.equal(spy2.patches.at(-1).autoMergeHeadSha, 'def');
});

test('默认 updateBranch：update-branch 一次 → 重读 headRefOid/mergeable → 用新 sha 合并', async () => {
  const gh = ghDouble({ view: { code: 0, stdout: JSON.stringify({ headRefOid: 'def', mergeStateStatus: 'BEHIND', mergeable: 'MERGEABLE' }) } });
  const spy = storeSpy();
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store });

  assert.equal(result.ok, true);
  assert.deepEqual(gh.calls, [
    'gh pr update-branch 7 --repo acme/app',
    VIEW_CMD,
    'gh pr merge 7 --auto --squash --repo acme/app --match-head-commit def',
  ]);
  assert.equal(spy.patches.at(-1).autoMergeHeadSha, 'def');
});

test('DIRTY：判 conflicts，连 update-branch 都不跑', async () => {
  const spy = storeSpy();
  let updates = 0;
  const run = async (argv) => { throw new Error(`不该跑命令：${argv.join(' ')}`); };
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'DIRTY' },
    { ...OPTIONS, runCommand: run, store: spy.store, updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'def' }; } });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'conflicts');
  assert.equal(updates, 0);
  assert.deepEqual(spy.patches, []);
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
