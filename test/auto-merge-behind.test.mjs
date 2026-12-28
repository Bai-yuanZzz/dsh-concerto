// #364 strict 分支保护：必需检查开了 strict 后，每个 PR 合进 main 都让在飞的 PR 变 BEHIND，
// `gh pr merge --auto` 设上了也永远排不上队。requestAutoMerge 必须先 update-branch 一次、
// 重读新 head、再用新 sha 重排；身份只认「审校绑定的 headSha」或「上一轮我们排过的 autoMergeHeadSha」，
// 否则新提交没审过就自动合并。updateBranch / runCommand 注入替身，全程不碰 GitHub。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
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
// rereadDelayMs: 0 —— 真实默认 1000ms（等 GitHub 换 head），测试里不能每例等 3 秒。
// restampGate: null 替身 —— #375 换 head 后补盖 gate/concerto 是另一件事（#393 起它要先跑 `git ls-tree
// origin/<base>` 探目标分支上有没有同名 workflow job，见 lib/concerto-pr-create.js#gateWorkflowOnRef）。
// 这里验的是 update/merge 的命令序列，所以把补盖摘掉：否则那条探测会被算进 calls，还会因替身只认 merge
// 命令而抛错被吞成 prGateWarning —— 断言看起来是「多跑了一次 merge」，其实是被测对象之外的东西在跑。
const OPTIONS = { enabled: true, repo: 'acme/app', rereadDelayMs: 0, restampGate: async () => ({ ok: true, covered: 'workflow' }) };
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

/**
 * 换 head 成功后的整份 PR 重取（真实现里是 fetchPrByNumber）。默认给出与新 head 一致、仍然合格的 PR。
 * 换 head 后必须重评：新 head 上的批准/检查可能已经失效。
 */
const freshPr = (patch = {}) => async () => ({
  ok: true,
  pr: { ...PR, headRefOid: 'def', mergeStateStatus: 'CLEAN', ...patch },
});

test('BEHIND：update-branch 只调一次，且用重读的新 sha 重排（不是旧 sha）', async () => {
  const merge = mergeOnlyDouble('def');
  const spy = storeSpy();
  let updates = 0;
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: merge.run, store: spy.store, readPr: freshPr(),
      updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'def' }; } });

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
      readPr: freshPr(),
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
      readPr: freshPr({ headRefOid: 'ghi' }),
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
      readPr: freshPr(),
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
    { ...OPTIONS, runCommand: gh.run, store: spy.store, readPr: freshPr() });

  assert.equal(round1.ok, false);
  assert.equal(round1.reason, 'merge-command-failed');
  const persisted = spy.patches.find((patch) => patch.autoMergeHeadSha === 'def');
  assert.ok(persisted, `新 head 必须在 merge 之前落盘，实际 patches=${JSON.stringify(spy.patches)}`);
  assert.equal(persisted.autoMergeUpdates, 1, '成功发出过 update 就计费一次（这一次确实重跑了 CI）');

  // 第二轮：PR head 已经是 def（我们造的），台账里有它 → 不再 identity-mismatch
  const issue = { ...ISSUE, ...persisted };
  let updates = 0;
  const round2 = await requestAutoMerge('/repo', issue, { ...PR, headRefOid: 'def', mergeStateStatus: 'CLEAN' },
    { ...OPTIONS, runCommand: mergeOnlyDouble('def').run, store: storeSpy(issue).store,
      updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'x' }; } });
  assert.equal(round2.ok, true, 'head 落盘后下一轮必须还能排队');
  assert.equal(updates, 0);
});

test('update 后重读发现真冲突：回 MERGE_CONFLICT（不是 update-branch-failed），不发 merge', async () => {
  const gh = ghDouble({ view: { code: 0, stdout: JSON.stringify({ headRefOid: 'def', mergeStateStatus: 'DIRTY', mergeable: 'CONFLICTING' }) } });
  const spy = storeSpy();
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'MERGE_CONFLICT');
  assert.equal(gh.calls.length, 2, 'update + 一次重读即停，不发 merge');
  assert.ok(!spy.patches.some((patch) => patch.autoMergeUnverifiedAt), '读到了 head（哪怕是冲突）就不算未核实');
});

test('连续两次成功 update 后仍 BEHIND：回 update-limit，零命令（判定只在真要发 update 那一刻）', async () => {
  const issue = { ...ISSUE, autoMergeHeadSha: 'def', autoMergeUpdates: 2 };
  const spy = storeSpy(issue);
  const run = async (argv) => { throw new Error(`不该跑命令：${argv.join(' ')}`); };
  const result = await requestAutoMerge('/repo', issue, { ...PR, headRefOid: 'def', mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: run, store: spy.store, updateBranch: async () => { throw new Error('不该 update'); } });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'update-limit');
  assert.deepEqual(spy.patches, [], '被预算挡住时不写台账');
});

test('预算只按成功的 update 计费：两次 update-branch 失败不吃预算，第三次健康 update 照样跑并排队', async () => {
  // 这一格是第 6 轮审校的中危：计费点在 update 之前，两次「发不出去」的失败就能把预算吃光，
  // 之后 GitHub 恢复健康也永久 update-limit。失败的 update 不重跑 CI，本来就不该计费。
  const failing = ghDouble({ update: { code: 1, stderr: 'HTTP 502: Bad Gateway' } });
  // 台账必须跨轮带着走：旧实现每轮都扣 1，两轮失败就把预算吃满，第三轮永久 update-limit。
  let ledger = { ...ISSUE };
  for (const round of [1, 2]) {
    const spy = storeSpy(ledger);
    const failed = await requestAutoMerge('/repo', ledger, { ...PR, mergeStateStatus: 'BEHIND' },
      { ...OPTIONS, runCommand: failing.run, store: spy.store });
    assert.equal(failed.reason, 'update-branch-failed', `第 ${round} 次失败要如实上报`);
    assert.deepEqual(spy.patches, [], '失败的 update 不写台账、不吃预算');
    ledger = { ...ledger, ...(spy.patches.at(-1) ?? {}) };
  }

  const merge = mergeOnlyDouble('def');
  const healthy = storeSpy();
  let updates = 0;
  const recovered = await requestAutoMerge('/repo', ledger, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: merge.run, store: healthy.store, readPr: freshPr(),
      updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'def' }; } });
  assert.equal(updates, 1, '前两次失败不该吃掉预算');
  assert.equal(recovered.ok, true, `恢复后必须能排队，实际 ${recovered.reason ?? JSON.stringify(recovered)}`);
  assert.ok(healthy.patches.some((patch) => patch.autoMergeUpdates === 1),
    `成功 update 必须计费一次，实际 ${JSON.stringify(healthy.patches)}`);
  assert.equal(merge.calls.length, 1, '恢复后必须真的发出 merge');
});

test('预算归零：这次不需要 update（CLEAN）就清零，耗尽也不挡排队', async () => {
  const issue = { ...ISSUE, autoMergeHeadSha: 'def', autoMergeUpdates: 2 };
  const spy = storeSpy(issue);
  const result = await requestAutoMerge('/repo', issue, { ...PR, headRefOid: 'def', mergeStateStatus: 'CLEAN' },
    { ...OPTIONS, runCommand: mergeOnlyDouble('def').run, store: spy.store,
      updateBranch: async () => { throw new Error('不该 update'); } });

  assert.equal(result.ok, true, `CLEAN 且预算耗尽也要排队，实际 ${result.reason ?? JSON.stringify(result)}`);
  assert.ok(spy.patches.some((patch) => patch.autoMergeUpdates === 0), '观察到不需要 update → 预算归零');
});

test('update-branch 失败：update-branch-failed + stderr 尾巴，不排队、不标未核实（head 没变）', async () => {
  const spy = storeSpy();
  const gh = ghDouble({ update: { code: 128, stderr: 'remote: Permission to acme/app denied to token' } });
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'update-branch-failed');
  assert.match(result.stderrTail, /Permission to acme\/app denied/);
  assert.deepEqual(gh.calls, ['gh pr update-branch 7 --repo acme/app'], '失败后不该再跑 merge');
  assert.deepEqual(spy.patches, [], '失败的 update 不计费，也不写 queued、不标未核实');
});

test('update 成功但三次重读都回旧 head（缓存）：不算成功 —— 不落 autoMergeHeadSha、不排队、不发 merge', async () => {
  // 这一格是第 7 轮审校的高危：把「读到非空 head」当「读到了新 head」。gh 紧跟 update 之后可能回放
  // 缓存里的旧 sha，旧实现会把它落盘、计费、用旧 sha 排队并回 ok:true——分支其实还 BEHIND，假成功。
  const gh = ghDouble({ view: { code: 0, stdout: JSON.stringify({ headRefOid: 'abc', mergeStateStatus: 'BEHIND', mergeable: 'MERGEABLE' }) } });
  const spy = storeSpy();
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store });

  assert.equal(result.ok, false, '读到的还是旧 head 就不能当成功');
  assert.equal(result.reason, 'head-change-unverified');
  assert.equal(gh.calls.filter((cmd) => cmd === VIEW_CMD).length, 3, '三次重读都不变才放弃');
  assert.ok(!gh.calls.some((cmd) => cmd.startsWith('gh pr merge ')), '旧 head 绝不能发 merge');
  assert.ok(!spy.patches.some((patch) => 'autoMergeHeadSha' in patch),
    `旧 sha 不许冒充新 head 落盘，实际 ${JSON.stringify(spy.patches)}`);
  assert.ok(!spy.patches.some((patch) => 'autoMergeUpdates' in patch), '没换成就不计费');
  assert.match(String(spy.patches.at(-1).autoMergeUnverifiedAt), /^\d{4}-/, '留痕给人看');
});

test('第一次重读还是旧 head、第二次换成新 head：等待后重试，按新 sha 排队', async () => {
  const calls = [];
  const run = async (argv) => {
    const cmd = argv.join(' ');
    calls.push(cmd);
    if (cmd === 'gh pr update-branch 7 --repo acme/app') return { code: 0, stdout: '' };
    if (cmd === VIEW_CMD) {
      // 前两次回放缓存旧值，第三次才读到 GitHub 换好的新 head。
      const views = calls.filter((c) => c === VIEW_CMD).length;
      return { code: 0, stdout: JSON.stringify(views < 3 ? { headRefOid: 'abc' } : { headRefOid: 'def', mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' }) };
    }
    if (cmd.startsWith('gh pr merge 7 --auto --squash --repo acme/app --match-head-commit ')) return { code: 0, stdout: '' };
    throw new Error(`意外命令：${cmd}`);
  };
  const spy = storeSpy();
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: run, store: spy.store, readPr: freshPr() });

  assert.equal(result.ok, true, `重试后必须成功，实际 ${result.reason ?? JSON.stringify(result)}`);
  assert.equal(calls.filter((cmd) => cmd === VIEW_CMD).length, 3, '旧值要重读，不能一次就认');
  assert.equal(calls.filter((cmd) => cmd.startsWith('gh pr merge '))[0],
    'gh pr merge 7 --auto --squash --repo acme/app --match-head-commit def', '排的是新 sha，不是旧 sha');
});

test('回读失败：head-change-unverified + stderr 尾巴，重读有上限、不发 merge', async () => {
  const spy = storeSpy();
  const gh = ghDouble({ view: { code: 1, stderr: 'HTTP 502: Bad Gateway' } });
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'head-change-unverified');
  assert.match(result.stderrTail, /502/);
  assert.equal(gh.calls.length, 4, '1 次 update + 3 次重读（REREAD_ATTEMPTS），然后停');
  assert.equal(gh.calls.filter((cmd) => cmd === VIEW_CMD).length, 3);
  assert.ok(!spy.patches.some((patch) => 'autoMergeUpdates' in patch),
    'update 发出但没读回 head → 不算成功，本端不计费');
  assert.match(String(spy.patches.at(-1).autoMergeUnverifiedAt), /^\d{4}-/, 'head 变了但没读到 → 留痕给人看');
});

test('半步（判据）：update 成功但重读失败 → 下一轮报 head-change-unverified，零 merge 命令', async () => {
  // 第一轮：update-branch 成功（GitHub 侧 head 已变 def），但重读三次全失败。
  const round1 = ghDouble({ view: { code: 1, stderr: 'HTTP 502' } });
  const spy1 = storeSpy();
  const r1 = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: round1.run, store: spy1.store });
  assert.equal(r1.reason, 'head-change-unverified');
  assert.ok(!round1.calls.some((cmd) => cmd.startsWith('gh pr merge ')), '未核实就不许 merge');
  const marked = spy1.patches.at(-1);
  assert.ok(marked.autoMergeUnverifiedAt, `必须留痕，实际 ${JSON.stringify(spy1.patches)}`);
  assert.ok(!spy1.patches.some((patch) => 'autoMergeUpdates' in patch), '没读回 head 就不计费（这次失败不算一次成功 update）');

  // 第二轮：GitHub 上 head 已是 def，台账认不出它（没落过 autoMergeHeadSha）→ 不是「没人审过」，而是「需要人看」。
  const persisted = { ...ISSUE, ...marked };
  const run = async (argv) => { throw new Error(`不该跑命令：${argv.join(' ')}`); };
  const spy2 = storeSpy(persisted);
  const r2 = await requestAutoMerge('/repo', persisted, { ...PR, headRefOid: 'def', mergeStateStatus: 'CLEAN' },
    { ...OPTIONS, runCommand: run, store: spy2.store });

  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'head-change-unverified', '有 autoMergeUnverifiedAt 就不许再报 identity-mismatch');
  assert.match(String(r2.detail), /人工确认|重开单/);
  assert.deepEqual(spy2.patches, [], '第二轮的零命令零写入');
});

test('换 head 后必须重新取数再评：新 head 上检查/批准失效就不排队（本端发现，不指望分支保护）', async () => {
  // 按 head 分流的两套数据：旧快照（调用方传入，head=abc，全绿）与新 head（重取，head=def）。
  const routed = (freshPatch) => {
    const seen = [];
    return {
      seen,
      readPr: async (dir, number) => {
        seen.push({ dir, number });
        return { ok: true, pr: { ...PR, headRefOid: 'def', mergeStateStatus: 'CLEAN', ...freshPatch } };
      },
    };
  };

  // ① 新 head 上复查要求回来了、检查也没了 → 不许排队，用的必须是重取到的那套。
  const bad = routed({ reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [] });
  const merge1 = mergeOnlyDouble('def');
  const spy1 = storeSpy();
  const r1 = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: merge1.run, store: spy1.store, readPr: bad.readPr,
      updateBranch: async () => ({ ok: true, headRefOid: 'def' }) });

  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'review-required');
  assert.equal(merge1.calls.length, 0, '换 head 后拿旧结论配新 sha 就会在这里放行 —— 这条用例就是判据');
  assert.deepEqual(bad.seen, [{ dir: '/repo', number: 7 }], '必须真的重取整份 PR（一次），不是只重调纯函数');
  assert.equal(spy1.patches.at(-1).autoMergeHeadSha, 'def', 'head 仍要落盘（它确实是我们的 head）');

  // ② 新 head 上一切合格 → 用新 sha 排队。
  const good = routed({});
  const merge2 = mergeOnlyDouble('def');
  const r2 = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: merge2.run, store: storeSpy().store, readPr: good.readPr,
      updateBranch: async () => ({ ok: true, headRefOid: 'def' }) });

  assert.equal(r2.ok, true);
  assert.equal(merge2.calls.length, 1);
  assert.deepEqual(good.seen, [{ dir: '/repo', number: 7 }]);
});

test('默认 updateBranch：update-branch 一次 → 重读 headRefOid/mergeable → 用新 sha 合并', async () => {
  const gh = ghDouble({ view: { code: 0, stdout: JSON.stringify({ headRefOid: 'def', mergeStateStatus: 'BEHIND', mergeable: 'MERGEABLE' }) } });
  const spy = storeSpy();
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: gh.run, store: spy.store, readPr: freshPr() });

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

test('mergeable=UNKNOWN：判 mergeable-unknown（不是 conflicts），零命令零 update', async () => {
  const spy = storeSpy();
  let updates = 0;
  const run = async (argv) => { throw new Error(`不该跑命令：${argv.join(' ')}`); };
  const result = await requestAutoMerge('/repo', ISSUE, { ...PR, mergeable: 'UNKNOWN', mergeStateStatus: 'BEHIND' },
    { ...OPTIONS, runCommand: run, store: spy.store, updateBranch: async () => { updates += 1; return { ok: true, headRefOid: 'def' }; } });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'mergeable-unknown', 'GitHub 还在算的时候说「冲突」是假话');
  assert.equal(updates, 0);
  assert.deepEqual(spy.patches, [], 'UNKNOWN 不算我们的 head，也不写台账');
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
