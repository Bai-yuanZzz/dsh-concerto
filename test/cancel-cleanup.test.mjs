/**
 * cancel 的 removeCopy 选项 + messenger 的 issue:<id> 投递。
 *
 * cancel：中止 ≠ 拆副本（默认留现场给人工决定）；removeCopy=true 是人工显式丢弃，
 * 必须先把 `git status --porcelain` 的改动摘要记进回执，再 force 拆副本。
 * messenger：sessionId=issue:<id> 时按台账把单翻成 childId 投 —— childId 为空或
 * 单不在飞（不在 RUNNING；旧账里残留的 PLANNING/AUDITING 也算）都要拒（NO_CHILD），不能静默丢消息。
 */
// #186 起 cancel 会落结算墓碑（写 runtime 目录），这行必须最先求值：否则测试写生产 ~/.dsh。
// marks.json 落盘目录挪到本进程独占的临时目录（#12 起一直如此）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTools } from '../lib/tools.js';
import { createRuntime } from '../lib/runtime.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { markChild } from '../lib/session-roles.js';

/**
 * #191：台账的 childId 只收能解析出登记的值 —— 夹具要造「台账里有写者」的状态，
 * 必须先登记再写（正是这道闸要求的顺序，不是绕过它）。
 */
const seedWriter = async (dir, row) => {
  if (row.childId) markChild(row.childId, { role: 'worker', issue: String(row.id), repo: dir, worktree: row.worktree });
  return upsertIssue(dir, row);
};

const git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const commit = (args, cwd) => git(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], cwd);

/** 建一个有提交的真 git 仓库；再手建一份 issue-77 worktree（不派子会话，直接测拆/留）。 */
function makeRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(['init', '-q'], dir);
  writeFileSync(join(dir, 'f.txt'), 'BASE\n');
  git(['add', '-A'], dir);
  commit(['commit', '-q', '-m', 'base'], dir);
  const wt = join(dir, '..', `${dir.split(/[\\/]/).pop()}-wt77`);
  git(['worktree', 'add', '-q', '-b', 'issue-77', wt], dir);
  writeFileSync(join(wt, 'b.txt'), 'UNCOMMITTED WORK\n');
  return { dir, wt };
}

/** createTools + createRuntime 的最小环境：workDir 固定、ctx 只有空的 get。 */
function makeHarness(dir) {
  const ctx = { get: () => null };
  const runtime = createRuntime({ ctx, config: {} });
  return createTools({
    ctx,
    config: {},
    cancelIssue: runtime.cancelIssue,
    workDir: () => dir,
  });
}

test('cancel 缺省保留副本现场，回执给手动拆除命令', async () => {
  const { dir, wt } = makeRepo('cs-cancel-keep-');
  try {
    await seedWriter(dir, { id: '77', title: 'x', childId: 'c-keep', status: 'RUNNING', worktree: wt });
    const { opRegistry } = makeHarness(dir);
    const res = await opRegistry.run('cancel', { work: dir, id: '77' }, { dir, agent: null });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(res.text ?? res.report, /副本还在/);
    assert.match(res.text ?? res.report, /removeCopy=true/);
    assert.ok(existsSync(wt), '缺省 cancel 不拆副本');
    assert.ok(git(['branch', '--list', 'issue-77'], dir).includes('issue-77'), '分支还在');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('cancel removeCopy=true 拆掉脏副本，回执带 porcelain 改动摘要', async () => {
  const { dir, wt } = makeRepo('cs-cancel-drop-');
  try {
    await seedWriter(dir, { id: '77', title: 'x', childId: 'c-drop', status: 'RUNNING', worktree: wt });
    const { opRegistry } = makeHarness(dir);
    const res = await opRegistry.run('cancel', { work: dir, id: '77', removeCopy: true }, { dir, agent: null });
    assert.equal(res.ok, true, JSON.stringify(res));
    const text = res.text ?? res.report;
    assert.match(text, /丢弃的改动摘要/);
    assert.match(text, /b\.txt/, '摘要里要点名被丢弃的文件');
    assert.ok(!existsSync(wt), '脏副本被拆掉');
    assert.equal(git(['branch', '--list', 'issue-77'], dir).trim(), '', 'issue-77 分支删除');
    const { getIssue } = await import('../lib/concerto-store.js');
    assert.ok(!(await getIssue(dir, '77'))?.worktree, '台账 worktree 指针清掉');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

/** 宿主 sessionController 的替身：记录 prompt 调用（sessionId + 正文）。 */
function fakeController() {
  const prompts = [];
  return {
    prompts,
    resolveAgent: async () => ({ agent: {} }),
    prompt: async (req) => {
      prompts.push({ sessionId: req.sessionId, text: req.content?.[0]?.text ?? '' });
      return { ok: true };
    },
  };
}

function messengerHarness(dir, controller, resolveWork = () => dir) {
  const ctx = { get: (name) => (name === 'sessionController' ? controller : null) };
  const runtime = createRuntime({ ctx, config: {} });
  return createTools({ ctx, config: {}, cancelIssue: runtime.cancelIssue, workDir: resolveWork });
}

const execAgent = { agent: { session: { header: { id: 'lead-1' } } } };

async function sendMessenger(h, work, sessionId) {
  const codeOp = h.tools.find((t) => t.name === 'code_op');
  return codeOp.execute({ op: 'messenger', ...(work === undefined ? {} : { work }), text: '把 #74 的结论发我', sessionId }, execAgent);
}

test('messenger issue:<id> 投给台账 childId；真实 sessionId 原样投', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-msg-'));
  try {
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    await seedWriter(dir, { id: '74', title: 'x', childId: 'child-9', status: 'RUNNING' });
    const controller = fakeController();
    const h = messengerHarness(dir, controller);

    const byIssue = await sendMessenger(h, dir, 'issue:74');
    assert.match(byIssue.report, /child-9/, '按台账 childId 投');
    assert.equal(controller.prompts.length, 1);
    assert.equal(controller.prompts[0].sessionId, 'child-9');

    const direct = await sendMessenger(h, dir, 'raw-session-1');
    assert.match(direct.report, /raw-session-1/);
    assert.equal(controller.prompts[1].sessionId, 'raw-session-1', '真实 sessionId 优先原样投');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('messenger issue:<id> 按项目名投：台账根走 workDir，不是 args.work 原文', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-msg-name-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'cs-msg-other-'));
  try {
    // 同名陷阱：别的仓库也有一份台账，且它的 #74 指向另一个 childId。
    await seedWriter(dir, { id: '74', title: 'x', childId: 'child-A', status: 'RUNNING' });
    await seedWriter(elsewhere, { id: '74', title: 'x', childId: 'child-B', status: 'RUNNING' });
    const controller = fakeController();
    const asked = [];
    // workDir 是唯一解析口径：项目名 → 仓库路径。若 issue: 分支退回用 args.work 原文，
    // 这里就不会被问到，getIssue('proj-A') 落到宿主 cwd → NO_CHILD，用例立刻红。
    const h = messengerHarness(dir, controller, (name) => {
      asked.push(name);
      return name === 'other' ? elsewhere : dir;
    });

    const byName = await sendMessenger(h, 'proj-A', 'issue:74');
    assert.ok(asked.length >= 1 && asked.every((n) => n === 'proj-A'), `issue: 分支必须经 workDir 解析台账根，实际 ${JSON.stringify(asked)}`);
    assert.match(byName.report, /child-A/, '投给项目对应仓库的 childId');
    assert.equal(controller.prompts[0].sessionId, 'child-A');

    const noWork = await sendMessenger(h, undefined, 'issue:74');
    assert.ok(!asked.at(-1), `work 省略时也走 workDir（会话 cwd 口径），实际最后一次 ${JSON.stringify(asked.at(-1))}`);
    assert.equal(controller.prompts[1].sessionId, 'child-A');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('cancel removeCopy=true 遇到未合并提交 → 拒拆，回执点名 sha，副本与分支都还在', async () => {
  const { dir, wt } = makeRepo('cs-cancel-unmerged-');
  try {
    // 副本里已提交的成果（不是未提交改动）：拆了就成孤儿提交，盘上不留痕迹（#241）。
    git(['add', '-A'], wt);
    commit(['commit', '-q', '-m', 'the work'], wt);
    const sha = git(['rev-parse', 'issue-77'], dir).trim();
    await seedWriter(dir, { id: '77', title: 'x', childId: 'c-unmerged', status: 'RUNNING', worktree: wt });
    const { opRegistry } = makeHarness(dir);
    const res = await opRegistry.run('cancel', { work: dir, id: '77', removeCopy: true }, { dir, agent: null });
    const text = res.text ?? res.report;
    assert.match(text, /副本没拆/, text);
    assert.ok(text.includes(sha), '回执点名将被丢弃的提交');
    assert.match(text, /1 个提交/);
    assert.equal(res.data?.code, 'WORKTREE_UNMERGED', '机器码带回调用方');
    assert.ok(existsSync(wt), '副本不动');
    assert.match(git(['branch', '--list', 'issue-77'], dir), /issue-77/, '分支不动');
    const { getIssue } = await import('../lib/concerto-store.js');
    assert.equal((await getIssue(dir, '77'))?.worktree, wt, '台账指针不清（现场还在）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('cancel removeCopy=true：副本目录被手删、分支还在，也要把分支清掉', async () => {
  const { dir, wt } = makeRepo('cs-cancel-gone-');
  try {
    await seedWriter(dir, { id: '77', title: 'x', childId: 'c-gone', status: 'RUNNING', worktree: wt });
    rmSync(wt, { recursive: true, force: true });
    const { opRegistry } = makeHarness(dir);
    const res = await opRegistry.run('cancel', { work: dir, id: '77', removeCopy: true }, { dir, agent: null });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(git(['branch', '--list', 'issue-77'], dir).trim(), '', '残留分支被删');
    assert.ok(!(await (await import('../lib/concerto-store.js')).getIssue(dir, '77'))?.worktree, '台账指针清掉');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('messenger issue:<id> 拒 NO_CHILD：无台账 / 无 childId / 不在飞', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-msg-no-'));
  try {
    await upsertIssue(dir, { id: '74', title: 'x', status: 'RUNNING' }); // 没有 childId
    await seedWriter(dir, { id: '75', title: 'x', childId: 'child-5', status: 'REVIEW' }); // 不在飞
    const controller = fakeController();
    const h = messengerHarness(dir, controller);

    const missing = await sendMessenger(h, dir, 'issue:99');
    assert.equal(missing.code, 'NO_CHILD');
    assert.match(missing.report, /NO_CHILD/);
    assert.equal(controller.prompts.length, 0, '拒掉就不许有投递');

    const noChild = await sendMessenger(h, dir, 'issue:74');
    assert.equal(noChild.code, 'NO_CHILD');
    assert.match(noChild.report, /childId/, '回执要说明缺的是 childId');

    const notFlying = await sendMessenger(h, dir, 'issue:75');
    assert.equal(notFlying.code, 'NO_CHILD');
    assert.match(notFlying.report, /REVIEW/, '回执要带当前状态');
    assert.equal(controller.prompts.length, 0);

    // #326：TRIAGING/PARKED 等主管处置，childId 是已结算的旧会话，仍然拒投但要说明在等什么
    await seedWriter(dir, { id: '76', title: 'x', childId: 'child-6', status: 'TRIAGING' });
    await seedWriter(dir, { id: '77', title: 'x', childId: 'child-7', status: 'PARKED' });
    const triaging = await sendMessenger(h, dir, 'issue:76');
    assert.equal(triaging.code, 'NO_CHILD');
    assert.match(triaging.report, /在等主管分诊/);
    const parked = await sendMessenger(h, dir, 'issue:77');
    assert.equal(parked.code, 'NO_CHILD');
    assert.match(parked.report, /已搁置/);
    assert.equal(controller.prompts.length, 0, '等主管的单不许投给旧子会话');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #258：cancel 是关单，不是改判。已结束的单（FAILED / DONE / mergeCommit 在册）再 cancel 会落成
// 「DONE + 旧理由」（实测 FAILED 单变 DONE+failed，合并闸据此判 ALREADY_MERGED）—— 入口直接拒。
test('cancel 打已结束的单：拒 ISSUE_ALREADY_CLOSED，状态与理由一字不动', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-cancel-closed-'));
  try {
    await upsertIssue(dir, { id: '78', title: '跑挂了', status: 'FAILED', closedReason: 'failed', reason: '测试没跑过' });
    const runtime = createRuntime({ ctx: { get: () => null }, config: {} });
    const res = await runtime.cancelIssue(dir, '78', null);
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'ISSUE_ALREADY_CLOSED');
    assert.match(String(res.text ?? ''), /status=READY/, '回执必须给重开出口');
    const row = await getIssue(dir, '78');
    assert.equal(row.status, 'FAILED', '状态不许被翻成 DONE');
    assert.equal(row.closedReason, 'failed', '旧理由不许被静默替换');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
