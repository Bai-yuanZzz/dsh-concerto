// #151：抹除必须带归属。
//
// 过去 `unmarkChild(sessionId)` 只按会话键无条件删 —— 会话名是全局键，先结算者会把同名但
// 属于另一张单的登记一起抹掉。现在抹除要么由调用方声明 `{ issue, repo }` 并校验，要么要求
// 登记**自身**带得出 `(repo, issue)`；判不出就拒（`MARK_OWNERSHIP_UNKNOWN`），不再靠猜。
// 同时钉住机器入口：`code_op op=unmark`（人不必再手改 `marks.json`）。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 落盘目录指向本进程独占的临时目录
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';

const { clearMarks, markChild, markOf, unmarkChild } = await import('../lib/session-roles.js');
const { upsertIssue } = await import('../lib/studio-store.js');
const { buildOpRegistry } = await import('../lib/tools-op.js');

beforeEach(() => { clearMarks(); });

function tempRepo(t, name) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function opRegistry() {
  return buildOpRegistry({
    studioTool: {}, mergeTool: {}, cancelIssue: async () => ({}), runCommand: async () => ({}),
  });
}

test('登记里判不出 issue → MARK_OWNERSHIP_UNKNOWN，登记原样留着（不靠猜删）', () => {
  markChild('mystery', { role: 'worker' });
  let error;
  try { unmarkChild('mystery'); } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_OWNERSHIP_UNKNOWN');
  assert.equal(markOf('mystery')?.role, 'worker', '拒删时登记必须还在');
  assert.ok(JSON.parse(readFileSync(join(COORDINATE_DIR, 'marks.json'), 'utf8')).mystery, '盘上也还在');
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
  markChild('w', { role: 'worker', label: 'issue:12', worktree: 'C:/repo-a/.coordinate/worktrees/issue-12' });
  let error;
  try {
    unmarkChild('w', { issue: '12', repo: 'C:/repo-b/.coordinate/worktrees/issue-12' });
  } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_OWNERSHIP_MISMATCH');
  assert.match(error.message, /repo-a/);
  assert.ok(markOf('w'));
});

test('归属对得上：内存与落盘副本一起删掉', () => {
  markChild('w', { role: 'worker', label: 'issue:151', worktree: 'C:/repo-a/.coordinate/worktrees/issue-151' });
  assert.equal(unmarkChild('w', { issue: '151', repo: 'C:/repo-a' }), true);
  assert.equal(markOf('w'), undefined);
  assert.equal(JSON.parse(readFileSync(join(COORDINATE_DIR, 'marks.json'), 'utf8')).w, undefined);
});

test('code_op op=unmark：按账本 childId + 显式会话名抹除登记（机器入口）', async (t) => {
  const dir = tempRepo(t, 'unmark-op-repo');
  const worktree = join(dir, '.coordinate', 'worktrees', 'issue-151');
  markChild('cs-151-a', { role: 'worker', label: 'issue:151', worktree });
  markChild('named-later', { role: 'reviewer', label: 'issue:151', worktree });
  await upsertIssue(dir, { id: '151', title: 't', childId: 'cs-151-a' });

  const res = await opRegistry().run('unmark', { id: '151', name: 'named-later' }, { dir });
  assert.equal(res.ok, true, res.text);
  assert.equal(markOf('cs-151-a'), undefined, '账本 childId 被抹掉');
  assert.equal(markOf('named-later'), undefined, '显式会话键被抹掉');
  assert.match(res.text, /cs-151-a/);
});

test('code_op op=unmark：账本记的 childId 实际属于别的单 → 拒（不误删）', async (t) => {
  const dirA = tempRepo(t, 'unmark-op-a');
  const dirB = tempRepo(t, 'unmark-op-b');
  markChild('cs-152', { role: 'worker', label: 'issue:152', worktree: join(dirA, '.coordinate', 'worktrees', 'issue-152') });
  await upsertIssue(dirB, { id: '151', title: 't', childId: 'cs-152' });

  const res = await opRegistry().run('unmark', { id: '151' }, { dir: dirB });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'MARK_OWNERSHIP_MISMATCH');
  assert.ok(markOf('cs-152'), '属于别的单的登记必须活着');
});

test('code_op op=unmark：既没 id 也没会话键 → 拒绝（抹除必须能说出抹的是谁）', async () => {
  const res = await opRegistry().run('unmark', {}, { dir: '' });
  assert.equal(res.ok, false);
  assert.match(res.text, /id（issue 号）|id（issue/);
});
