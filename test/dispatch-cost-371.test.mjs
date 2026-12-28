// #371 派单成本收口：三件事各一条用例。
// 1. 任务书注入三条纪律（脚本化批量改动 / 先 commit / 连续两次失败停手）—— 文字纪律是这里唯一来源；
// 2. 副本 worker 的裸全量测试被工具闸 deny；主 Agent 与 reviewer 同一命令放行，带用例筛选的也放行；
// 3. 结算把**机器记的**会话度量写进报告尾部：steps/durationMs 有真值，tokens 取不到写「未知」而不是 0。
// 第 2 条的判据按命令分段逐段 argv 判 —— `echo "npm test"` 不许误伤，`npm test -- --test-name-pattern=x` 也不许放行（那个参数传不到分片脚本）。
import './helpers/coordinate-home.mjs'; // 必须首 import：把 marks 落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildIssuePrompt } from '../lib/watcher-prompt.js';
import { createToolGate } from '../lib/concerto-tool-gate.js';
import { markChild, unmarkChild } from '../lib/session-roles.js';
import { fullTestSegment } from '../lib/concerto-gates-npm.js';
import { sessionMetrics } from '../lib/session-classify.js';
import { settleIssue } from '../lib/concerto-dispatch-land.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { createRuntime } from '../lib/runtime.js';
import { createChildEnd } from '../lib/index-child-end.js';

const SID = 'cs-371-worker';
const ISSUE = '371';
let seq = 0; // 每个夹具一个新 sid：同名会被 session-roles 的「会话名失窃」守卫拒掉

/** 一个最小仓库 + 副本：闸只认 .Concerto 与 worktree 的存在性，不跑 git。 */
function makeRepo({ role = 'worker' } = {}) {
  const childId = `${SID}-${(seq += 1)}`;
  const dir = mkdtempSync(join(tmpdir(), 'cs-371-gate-'));
  const worktree = join(dir, '.Concerto', 'worktrees', `issue-${ISSUE}`);
  mkdirSync(worktree, { recursive: true });
  mkdirSync(join(dir, '.Concerto'), { recursive: true });
  const issues = [{ id: ISSUE, title: '成本收口', status: 'RUNNING', childId, write_scope: ['lib/**'] }];
  let handler;
  createToolGate({
    ctx: { on: (name, fn) => { handler = fn; return () => {}; } },
    listRepos: () => [{ dir }],
    loadIssues: async () => ({ issues }),
    repoRoots: () => [tmpdir()],
  });
  const agent = { session: { header: { id: childId } } };
  if (role) markChild(childId, { role, issue: ISSUE, taskId: ISSUE, label: `issue:${ISSUE}`, worktree, repo: dir });
  const run = (args, who = agent) => handler({ name: 'bash', arguments: args, agent: who }, () => ({ kind: 'allow' }));
  const runTool = (tool, args, who = agent) => handler({ name: tool, arguments: args, agent: who }, () => ({ kind: 'allow' }));
  const cleanup = () => { try { unmarkChild(childId); } catch { /* 没登记也算干净 */ } rmSync(dir, { recursive: true, force: true }); };
  return { dir, worktree, childId, run, runTool, cleanup };
}

test('任务书注入三条成本纪律', () => {
  const prompt = buildIssuePrompt({ id: ISSUE, title: '成本收口' });
  for (const phrase of ['脚本化批量改动', '先 commit', '连续两次失败停手']) {
    assert.ok(prompt.includes(phrase), `任务书里要有「${phrase}」`);
  }
});

test('副本 worker 的裸全量测试 → deny，回执给 node --test / selfcheck 替代', async () => {
  const repo = makeRepo();
  try {
    for (const cmd of ['npm test', 'npm run test', 'npm run test:single', 'node scripts/run-tests-sharded.mjs',
      'npm --silent test', 'npm run --silent test', 'node --test test/*.test.mjs', 'node --test test/']) {
      const out = await repo.run({ command: cmd });
      assert.equal(out.kind, 'deny', `${cmd} 应被拒`);
      assert.equal(out.info?.code, 'FULL_TEST_IN_COPY', JSON.stringify(out.info));
      assert.match(out.reason, /node --test/);
      assert.match(out.reason, /selfcheck/);
    }
  } finally { repo.cleanup(); }
});

test('主 Agent / reviewer / 只有 node 自己吃筛选参数 → 放行；npm 转发不豁免', async () => {
  const worker = makeRepo();
  try {
    // `npm test -- --test-name-pattern=x` 不是「只跑一部分」：本仓 npm test = run-tests-sharded.mjs，
    // 那个脚本只认 `--dry`，筛选参数传不下去，副本里照样跑满全量（~1000s）。闸不许给它开绿灯。
    const npmPattern = await worker.run({ command: 'npm test -- --test-name-pattern=结算' });
    assert.equal(npmPattern.kind, 'deny', 'npm 转发的筛选参数传不下去，必须仍拦');
    assert.equal(npmPattern.info?.code, 'FULL_TEST_IN_COPY');
    // node 自己认 `--test-name-pattern`：同一个开关钉对了执行者，就真·只跑一部分。
    const nodePattern = await worker.run({ command: 'node --test test/a.test.mjs --test-name-pattern=结算' });
    assert.notEqual(nodePattern.kind, 'deny');
    // 加个输出重定向不该变成全量 —— 这条正是 deny 回执自己推荐的命令（#371 审校：`2>&1` 的残留 `2>` 被当目标）。
    assert.notEqual((await worker.run({ command: 'node --test test/a.test.mjs 2>&1' })).kind, 'deny');
    assert.notEqual((await worker.run({ command: 'node --test test/a.test.mjs > .out.txt 2>&1' })).kind, 'deny');
    // `--dry` 只到装箱阶段、一条用例都不跑（实测 37s 只打印计划）→ 与 `…run-tests-sharded.mjs --dry`
    // 同等待遇；此前 `npm test -- --dry` 被当全量拒，同一件事两种写法一放一拒（#371 审校 LOW）。
    assert.notEqual((await worker.run({ command: 'npm test -- --dry' })).kind, 'deny');
    assert.notEqual((await worker.run({ command: 'npm run test:single -- --dry' })).kind, 'deny');
    // 引号里的 `npm test` 是字符串，不是命令。
    assert.notEqual((await worker.run({ command: 'echo "npm test"' })).kind, 'deny');
    // 主 Agent（没有副本登记）不拦。
    const main = await worker.run({ command: 'npm test' }, {});
    assert.notEqual(main.kind, 'deny');
  } finally { worker.cleanup(); }

  const reviewer = makeRepo({ role: 'reviewer' });
  try {
    assert.notEqual((await reviewer.run({ command: 'npm test' })).kind, 'deny');
  } finally { reviewer.cleanup(); }
});

test('code_check 也跑命令：commands 里有全量同样 deny，单文件放行（#371 审校 MEDIUM-2）', async () => {
  const repo = makeRepo();
  try {
    const deny = await repo.runTool('code_check', { commands: ['npm run lint', 'npm test'] });
    assert.equal(deny.kind, 'deny', 'code_check 跑 npm test 同样要拦，别从旁边绕过去');
    assert.equal(deny.info?.code, 'FULL_TEST_IN_COPY', JSON.stringify(deny.info));
    const ok = await repo.runTool('code_check', { commands: ['npm run lint', 'node --test test/a.test.mjs'] });
    assert.notEqual(ok.kind, 'deny', '只跑本单相关测试不拦');
    // 同一口径：只拦副本 worker，主 Agent 的 code_check 不判。
    const main = await repo.runTool('code_check', { commands: ['npm test'] }, {});
    assert.notEqual(main.kind, 'deny');
  } finally { repo.cleanup(); }

  const reviewer = makeRepo({ role: 'reviewer' });
  try {
    assert.notEqual((await reviewer.runTool('code_check', { commands: ['npm test'] })).kind, 'deny');
  } finally { reviewer.cleanup(); }
});

test('fullTestSegment 分段判 argv：不误伤引号，筛选参数只认 node 那一层', () => {
  assert.equal(fullTestSegment('cd lib && npm test'), 'npm test');
  // npm 转发不下去（run-tests-sharded.mjs 只认 --dry）→ 带筛选参数也算命中。
  assert.equal(fullTestSegment('npm test -- --test-name-pattern=abc'), 'npm test -- --test-name-pattern=abc');
  assert.equal(fullTestSegment('echo "npm test"'), '');
  assert.equal(fullTestSegment('npm run selfcheck'), '');
  assert.equal(fullTestSegment('node --test test/a.test.mjs'), '');
  // 换个写法不许绕开：同仓另一处（merge-test-gate 测试闸⓪）就把 `npm --silent test` 当 npm test。
  assert.equal(fullTestSegment('npm --silent test'), 'npm --silent test');
  assert.equal(fullTestSegment('npm run --silent test'), 'npm run --silent test');
  // `node --test` 跟通配/目录 = 全量（正是 `test:single` 去掉 selfcheck 后的原文）；跟明确文件是部分跑。
  assert.equal(fullTestSegment('node --test test/*.test.mjs'), 'node --test test/*.test.mjs');
  assert.equal(fullTestSegment('node --test test/'), 'node --test test/');
  assert.equal(fullTestSegment('node --test test/a.test.mjs test/b.test.mjs'), '');
  assert.equal(fullTestSegment('node --test --test-name-pattern=x test/*.test.mjs'), '');
  // 豁免钉在执行者而不是开关：同一个参数换个位置也还豁免，前提是 node 自己在跑 --test。
  assert.equal(fullTestSegment('node --test test/a.test.mjs --test-name-pattern=y'), '');
  assert.equal(fullTestSegment('node scripts/run-tests-sharded.mjs --test-name-pattern=y'),
    'node scripts/run-tests-sharded.mjs --test-name-pattern=y');
  // 重定向残留不是测试目标（#371 审校：`2>&1` 留 `2>`、`> .out.txt` 留文件名，都会被当目录判成全量）。
  assert.equal(fullTestSegment('node --test test/a.test.mjs 2>&1'), '');
  assert.equal(fullTestSegment('node --test test/a.test.mjs > .out.txt 2>&1'), '');
  assert.equal(fullTestSegment('node --test test/a.test.mjs 2>/dev/null'), '');
  // 重定向不改变「这是全量」那一半判定。
  assert.ok(fullTestSegment('node --test test/ 2>&1'));
  // `--dry` 只跑到装箱阶段打印计划（scripts/run-tests-sharded.mjs 的 DRY），一条测试都不跑。
  assert.equal(fullTestSegment('node scripts/run-tests-sharded.mjs --dry'), '');
  assert.equal(fullTestSegment('node scripts/run-tests-sharded.mjs'), 'node scripts/run-tests-sharded.mjs');
  // npm 形态的 `--dry` 转发给同一个脚本，效果相同 ⇒ 同等放行（判据排在「按脚本名认全量」之后）。
  assert.equal(fullTestSegment('npm test -- --dry'), '');
  assert.equal(fullTestSegment('npm run test -- --dry'), '');
  assert.equal(fullTestSegment('npm run test:single -- --dry'), '');
  // 只放行 --dry：别的转发参数照旧按全量拦 —— 别写成「有 -- 就放」。
  assert.equal(fullTestSegment('npm test -- --test-name-pattern=x'), 'npm test -- --test-name-pattern=x');
  assert.equal(fullTestSegment('npm test'), 'npm test');
});

/** 写一份会话日志夹具（明文 jsonl 与宿主同目录同格式）。 */
function writeSessionLog(root, sid, events) {
  const file = join(root, 'sessions', 'ws', sid, 'session.v4.jsonl');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${events.map((ev) => JSON.stringify(ev)).join('\n')}\n`);
  return file;
}

test('sessionMetrics 读真字段：steps=tool/call 数、durationMs=整段会话（首个 turn/start 起）、tokens=usage 求和', () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-371-metrics-'));
  try {
    writeSessionLog(root, 'cs-371-a', [
      { seq: 1, type: 'turn/start', time: 1000 },
      { seq: 2, type: 'tool/call', time: 1100, data: { turn: 1, step: 1 } },
      { seq: 3, type: 'turn/end', time: 2000, data: { reason: { kind: 'stop' } } },
      { seq: 4, type: 'turn/start', time: 3000 },
      { seq: 5, type: 'tool/call', time: 3200, data: { turn: 2, step: 1 } },
      { seq: 6, type: 'assistant/message', time: 4000, data: { usage: { inputTokens: 100, outputTokens: 20, totalTokens: 500 } } },
      { seq: 7, type: 'turn/end', time: 6000, data: { reason: { kind: 'stop' } } },
    ]);
    const got = sessionMetrics('cs-371-a', { sessionRoot: join(root, 'sessions') });
    assert.equal(got.steps, 2);
    // 两轮：整段会话 = 首个 turn/start(1000) → 末事件(6000)。只量最后一轮会得 3000 —— 与 steps/tokens 口径不一致。
    assert.equal(got.durationMs, 5000);
    assert.equal(got.tokens, 500);

    // 没有 usage 记录（旧日志 / 别的执行器）：写「未知」，不许写 0 —— 0 token 的会话是假事实。
    writeSessionLog(root, 'cs-371-b', [{ seq: 1, type: 'turn/start', time: 1000 }, { seq: 2, type: 'tool/call', time: 1100 }]);
    const bare = sessionMetrics('cs-371-b', { sessionRoot: join(root, 'sessions') });
    assert.equal(bare.steps, 1);
    assert.equal(bare.tokens, '未知');

    // 找不到日志（会话已被清理 / 别的机器跑的）：三个字段全「未知」，不是 0。
    const none = sessionMetrics('cs-371-missing', { sessionRoot: join(root, 'sessions') });
    assert.deepEqual([none.steps, none.durationMs, none.tokens], ['未知', '未知', '未知']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('结算把会话度量写进报告尾部（取不到时三个字段都写「未知」）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-371-settle-'));
  const savedHome = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = dir;
    writeSessionLog(dir, SID, [
      { seq: 1, type: 'turn/start', time: 1000 },
      { seq: 2, type: 'tool/call', time: 1200 },
      { seq: 3, type: 'assistant/message', time: 3000, data: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 900 } } },
    ]);
    await upsertIssue(dir, { id: ISSUE, status: 'RUNNING', title: '成本收口' });
    await settleIssue(dir, ISSUE, { ok: true, sessionId: SID, report: '#371 成本收口\n\n做法：改了三个文件。' });
    const row = await getIssue(dir, ISSUE);
    assert.equal(row.status, 'REVIEW');
    assert.match(row.report, /- 会话度量：steps=1｜durationMs=2000｜tokens=900/);
    // 口径写进行内（#371 审校）：tokens 含缓存读与输出，durationMs 是含等待的墙钟跨度。
    assert.match(row.report, /tokens=Σ usage\.totalTokens，含缓存读与输出/);

    // 没有会话日志（sessionId 编的 / 日志已清理）：仍写这一行，但三个字段都是「未知」。
    await upsertIssue(dir, { id: '372', status: 'RUNNING', title: '无日志' });
    await settleIssue(dir, '372', { ok: true, sessionId: 'cs-371-ghost', report: '#372 无日志\n\n做法：无。' });
    const ghost = await getIssue(dir, '372');
    assert.match(ghost.report, /steps=未知｜durationMs=未知｜tokens=未知/);
    assert.doesNotMatch(ghost.report, /tokens=0\b/);
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('没给 sessionId / 没有报告正文时不追加度量行（不凭空造报告）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-371-settle2-'));
  try {
    await upsertIssue(dir, { id: '373', status: 'RUNNING', title: 'x' });
    await settleIssue(dir, '373', { ok: true });
    const row = await getIssue(dir, '373');
    assert.equal(row.status, 'REVIEW');
    assert.equal(String(row.report ?? '').includes('会话度量'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#371 审校整改：handleChildEnd 真链路结算，度量取 worker 会话（childId）不是派单方（parentId）', async () => {
  // 审校指出上面那条用例直接把 sid 喂 settleIssue，跳过了「谁把这个 id 交进去」那一段，
  // 于是 8 条全绿仍漏掉「度量读成主管会话」。这条按生产形状走：
  // 真 runtime 的 trackConcertoChild（第 4 参=派单方，生产就是这么传的）→ 真 handleChildEnd → settleIssue。
  const root = mkdtempSync(join(tmpdir(), 'cs-371-wire-home-'));
  const savedHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  const dir = mkdtempSync(join(tmpdir(), 'cs-371-wire-'));
  const childId = 'cs-371-wire-child';
  const parentId = 'cs-371-wire-parent';
  try {
    // 两份日志的数值刻意不同：度量读错会话立刻在断言里露出来。
    writeSessionLog(root, childId, [
      { seq: 1, type: 'turn/start', time: 1000 },
      { seq: 2, type: 'tool/call', time: 1100 },
      { seq: 3, type: 'assistant/message', time: 2000, data: { usage: { totalTokens: 900 } } },
    ]);
    writeSessionLog(root, parentId, [
      { seq: 1, type: 'turn/start', time: 1000 },
      { seq: 2, type: 'tool/call', time: 1100 },
      { seq: 3, type: 'tool/call', time: 1200 },
      { seq: 4, type: 'tool/call', time: 1300 },
      { seq: 5, type: 'assistant/message', time: 1400, data: { usage: { totalTokens: 9999 } } },
    ]);
    await upsertIssue(dir, { id: '374', status: 'RUNNING', title: '真实接线' });

    const runtime = createRuntime({ ctx: { get: () => null }, config: {} });
    // 生产派单点（lib/index-child-end.js bounce / lib/tools-concerto-dispatch.js）传的第 4 参是派单方 id。
    runtime.trackConcertoChild(childId, dir, '374', parentId);
    const queued = runtime.CONCERTO_CHILDREN.get(childId);
    assert.equal(queued?.sessionId, parentId, '前提：在飞表里存的是派单方 id（旧代码正是拿它当度量对象）');

    const { handleChildEnd } = createChildEnd({
      ctx: { get: () => null, logger: { info() {}, debug() {}, warn() {} } },
      config: { autoMerge: false },
      CONCERTO_CHILDREN: runtime.CONCERTO_CHILDREN,
      trackConcertoChild: runtime.trackConcertoChild,
      executorFor: () => null,
      makeMemoryFor: () => (async () => ''),
      autoMergeAfterPass: async () => {},
    });
    await handleChildEnd({ childId, lastAssistantMessage: '做完了。', stopReason: 'end_turn' });

    const row = await getIssue(dir, '374');
    assert.equal(row.status, 'REVIEW');
    // steps=1 / tokens=900 / 跨度 1000ms 是 worker 那份；主管那份是 steps=3 / tokens=9999。
    assert.match(row.report, /- 会话度量：steps=1｜durationMs=1000｜tokens=900/,
      `度量必须是 worker 自己的会话，实际：${row.report}`);
    assert.doesNotMatch(row.report, /tokens=9999/, '不许把派单方（主管）的全程数盖到这条报告上');
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
