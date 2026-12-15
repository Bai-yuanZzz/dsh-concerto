// #151：抹除必须带归属。
//
// 过去 `unmarkChild(sessionId)` 只按会话键无条件删 —— 会话名是全局键，先结算者会把同名但
// 属于另一张单的登记一起抹掉。现在抹除要么由调用方声明 `{ issue, repo }` 并校验，要么要求
// 登记**自身**带得出 `(repo, issue)`；判不出就拒（`MARK_OWNERSHIP_UNKNOWN`），不再靠猜。
// 同时钉住机器入口：`code_op op=unmark`（人不必再手改 `marks.json`）。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 落盘目录指向本进程独占的临时目录
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';

const { clearMarks, markChild, markOf, unmarkChild, updateMarksFile } = await import('../lib/session-roles.js');
const { upsertIssue } = await import('../lib/concerto-store.js');
const { buildOpRegistry } = await import('../lib/tools-op.js');
const { createChildEnd } = await import('../lib/index-child-end.js');

beforeEach(() => { clearMarks(); });

function tempRepo(t, name) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function opRegistry() {
  // #214：unmark 这条链不该发任何 shell 命令 —— 替身按「收到命令就算用例失败」作答。
  // 老写法 `async () => ({})` 不问命令一律回成功，多跑一条 git 也会静默绿着（#211 审校实测）。
  const runCommand = async (command) => {
    assert.fail(`unmark op 不该发命令：${Array.isArray(command) ? command.join(' ') : command}`);
  };
  return buildOpRegistry({
    concertoTool: {}, mergeTool: {}, cancelIssue: async () => ({}), runCommand,
  });
}

test('登记里判不出 issue → MARK_OWNERSHIP_UNKNOWN，登记原样留着（不靠猜删）', () => {
  markChild('mystery', { role: 'worker' });   // 没有 issue 字段 / label / issue-N 副本路径
  let error;
  // 传了 expect 才不会命中「调用方没声明归属」那条分支 —— 这里要钉的是登记自身判不出。
  try { unmarkChild('mystery', { issue: '151' }); } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_OWNERSHIP_UNKNOWN');
  assert.match(error.message, /判不出 issue/);
  assert.equal(markOf('mystery')?.role, 'worker', '拒删时登记必须还在');
  assert.ok(JSON.parse(readFileSync(join(COORDINATE_DIR, 'marks.json'), 'utf8')).mystery, '盘上也还在');
});

test('快照过期：盘上同名键已被另一进程登记给别单 → 拒删（锁内按盘上现值判，不信快表）', () => {
  markChild('reuse', { role: 'worker', label: 'issue:11' });
  // 模拟另一进程结算后把同名键登记给 #22：本进程快表仍停留在 #11。
  const file = join(COORDINATE_DIR, 'marks.json');
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  onDisk.reuse = { ...onDisk.reuse, issue: '22', label: 'issue:22' };
  writeFileSync(file, JSON.stringify(onDisk), 'utf8');

  let error;
  try { unmarkChild('reuse', { issue: '11' }); } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_OWNERSHIP_MISMATCH', '按快表删会抹掉别单的登记');
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).reuse, '别单的登记必须还在');
});

test('归属能判出、但调用方不给 expect → 仍拒（不允许按会话键裸删）', () => {
  markChild('w', { role: 'worker', label: 'issue:151' });
  let error;
  try { unmarkChild('w'); } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_OWNERSHIP_UNKNOWN', '不传 expect 一律拒，哪怕登记自己是 #151 的');
  assert.match(error.message, /没声明/);
  assert.ok(markOf('w'), '拒删时登记必须还在');
});

test('声明了别的 issue → MARK_OWNERSHIP_MISMATCH，登记不被抹掉', () => {
  markChild('w', { role: 'worker', label: 'issue:150' });
  let error;
  try { unmarkChild('w', { issue: '151' }); } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_OWNERSHIP_MISMATCH');
  assert.match(error.message, /#150/);
  assert.ok(markOf('w'), '先结算者不能抹掉后登记者');
});

test('跨仓同号不是同一张单：单号对上、仓库不同也拒', () => {
  markChild('w', { role: 'worker', label: 'issue:12', worktree: 'C:/repo-a/.Concerto/worktrees/issue-12' });
  let error;
  try {
    unmarkChild('w', { issue: '12', repo: 'C:/repo-b/.Concerto/worktrees/issue-12' });
  } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_OWNERSHIP_MISMATCH');
  assert.match(error.message, /repo-a/);
  assert.ok(markOf('w'));
});

test('归属对得上：内存与落盘副本一起删掉', () => {
  markChild('w', { role: 'worker', label: 'issue:151', worktree: 'C:/repo-a/.Concerto/worktrees/issue-151' });
  assert.equal(unmarkChild('w', { issue: '151', repo: 'C:/repo-a' }), true);
  assert.equal(markOf('w'), undefined);
  assert.equal(JSON.parse(readFileSync(join(COORDINATE_DIR, 'marks.json'), 'utf8')).w, undefined);
});

test('code_op op=unmark：显式会话名只抹点名键，同单 childId 不动（#175 I6）', async (t) => {
  const dir = tempRepo(t, 'unmark-op-repo');
  const worktree = join(dir, '.Concerto', 'worktrees', 'issue-151');
  markChild('cs-151-a', { role: 'worker', label: 'issue:151', worktree });
  markChild('named-later', { role: 'reviewer', label: 'issue:151', worktree });
  await upsertIssue(dir, { id: '151', title: 't', childId: 'cs-151-a' });

  const res = await opRegistry().run('unmark', { id: '151', name: 'named-later' }, { dir });
  assert.equal(res.ok, true, res.text);
  assert.ok(markOf('cs-151-a'), '点名之外的键（哪怕账本里记着）一个都不许动');
  assert.equal(markOf('named-later'), undefined, '显式会话键被抹掉');
  assert.match(res.text, /named-later/);

  // 不给 sessionId/name ⇒ 按单批量：账本上的三个键一起清（unmarkForIssue）
  const batch = await opRegistry().run('unmark', { id: '151' }, { dir });
  assert.equal(batch.ok, true, batch.text);
  assert.equal(markOf('cs-151-a'), undefined, '批量路由才清账本 childId');
});

test('code_op op=unmark：账本记的 childId 实际属于别的单 → 拒（不误删）', async (t) => {
  const dirB = tempRepo(t, 'unmark-op-b');
  // #197：这个现场写不进来了（入口闸 CHILD_ID_FOREIGN 拦住「别的单的会话 id 写进本单」），
  // 只能照它真实的来源造：先按 #151 登记并落账本，再模拟另一进程把同名键登记给 #152 ——
  // 账本里的值没变，盘上归属变了，正是这道闸要护的场景。
  markChild('cs-152', { role: 'worker', label: 'issue:151', worktree: join(dirB, '.Concerto', 'worktrees', 'issue-151') });
  await upsertIssue(dirB, { id: '151', title: 't', childId: 'cs-152' });
  updateMarksFile((all) => ({ ...all, 'cs-152': { ...all['cs-152'], issue: '152', label: 'issue:152' } }));
  // unmarkChild 的归属校验读的是锁内**盘上现值**（lib/session-roles.js:934-945），盘上改了这现场就成立。

  const res = await opRegistry().run('unmark', { id: '151' }, { dir: dirB });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'MARK_OWNERSHIP_MISMATCH');
  assert.ok(markOf('cs-152'), '属于别的单的登记必须活着');
});

test('code_op op=unmark：多目标里有一条归属不符 → 整批不删（不留「删了一半」）', async (t) => {
  const dir = tempRepo(t, 'unmark-op-atomic');
  const worktree = join(dir, '.Concerto', 'worktrees', 'issue-151');
  markChild('cs-151-mine', { role: 'worker', label: 'issue:151', worktree });
  markChild('cs-152-other', { role: 'worker', label: 'issue:152', worktree });
  await upsertIssue(dir, { id: '151', title: 't', childId: 'cs-151-mine' });

  const res = await opRegistry().run('unmark', { id: '151', name: 'cs-152-other' }, { dir });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'MARK_OWNERSHIP_MISMATCH');
  assert.ok(markOf('cs-151-mine'), '兄弟目标不能先被删掉');
  assert.ok(markOf('cs-152-other'), '别单的登记必须活着');
});

// 生产结算路径（lib/index-child-end.js）过去只传一个 childId，「带归属扫除」在真实调用点上是关的。
// 这里直接喂 handleChildEnd：登记键同名但属于别的单时，结算不许把它抹掉；归属对上时结算必须抹掉。
function settlementFor(dir, logs) {
  const CONCERTO_CHILDREN = new Map();
  const { handleChildEnd } = createChildEnd({
    ctx: { logger: { info: (line) => logs.push(String(line)) }, get: () => null },
    config: { autoMerge: false },
    CONCERTO_CHILDREN,
    trackConcertoChild() {},
    executorFor: () => null,
    makeMemoryFor: () => null,
    autoMergeAfterPass: async () => {},
  });
  return { CONCERTO_CHILDREN, handleChildEnd };
}

// 旁路结算：等 handleChildEnd 交回的 promise，等于等链路真实落定（#198），
// 不再按墙钟轮询（全量并发下链路没失败，只是被调度拖过固定预算）。
test('结算抹除带上账本归属：同名键属于别的单 → 结算不误删（生产调用点闭口）', async (t) => {
  const dir = tempRepo(t, 'settle-mismatch');
  markChild('agent-1', { role: 'worker', label: 'issue:999', worktree: join(dir, '.Concerto', 'worktrees', 'issue-999') });
  const logs = [];
  const { CONCERTO_CHILDREN, handleChildEnd } = settlementFor(dir, logs);
  CONCERTO_CHILDREN.set('agent-1', { issueIds: ['151'], dir });
  await handleChildEnd({ childId: 'agent-1', lastAssistantMessage: 'done' });
  assert.ok(logs.some((line) => line.includes('抹除登记被拒')), '结算必须走到抹除那一步并留下日志');
  assert.match(logs.join('\n'), /MARK_OWNERSHIP_MISMATCH/);
  assert.ok(markOf('agent-1'), '属于 issue #999 的登记必须活着');
});

test('结算抹除带上账本归属：归属对上 → 登记被删', async (t) => {
  const dir = tempRepo(t, 'settle-match');
  markChild('agent-2', { role: 'worker', label: 'issue:151', worktree: join(dir, '.Concerto', 'worktrees', 'issue-151') });
  const logs = [];
  const { CONCERTO_CHILDREN, handleChildEnd } = settlementFor(dir, logs);
  CONCERTO_CHILDREN.set('agent-2', { issueIds: ['151'], dir });
  await handleChildEnd({ childId: 'agent-2', lastAssistantMessage: 'done' });
  assert.equal(markOf('agent-2'), undefined, '归属对上时结算必须把登记抹掉');
});

test('code_op op=unmark：只给 sessionId、不给 id → 拒绝（无从来校验归属）', async (t) => {
  const dir = tempRepo(t, 'unmark-op-keyonly');
  markChild('cs-151-x', { role: 'worker', label: 'issue:151', worktree: join(dir, '.Concerto', 'worktrees', 'issue-151') });
  const res = await opRegistry().run('unmark', { sessionId: 'cs-151-x' }, { dir });
  assert.equal(res.ok, false, '只有会话键不能删');
  assert.ok(markOf('cs-151-x'), '登记必须还在');
});

test('code_op op=unmark：既没 id 也没会话键 → 拒绝（抹除必须能说出抹的是谁）', async () => {
  const res = await opRegistry().run('unmark', {}, { dir: '' });
  assert.equal(res.ok, false);
  assert.match(res.text, /id（issue 号）|id（issue/);
});
