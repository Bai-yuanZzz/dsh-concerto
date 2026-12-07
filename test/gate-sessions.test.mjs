// 未登记会话（Bot 那种 botharness-<uuid>）的判定矩阵：它们既不是副本会话，也不是「主 Agent」，
// 但走的是同一条 R2 路径。这里钉住行为，免得将来加登记逻辑时把 Bot 从闸里漏掉。
// #147：会写 marks 的测试先把落盘目录挪到临时目录（必须在 session-roles 之前 import）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToolGate } from '../lib/studio-tool-gate.js';
import { markChild, normalizePath, unmarkChild } from '../lib/session-roles.js';

const BOT = { session: { header: { id: 'botharness-82d03e76-2cb5-453d-8b03-a436eaa9ed13' } } };

function makeGate(issues, agent = BOT) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-bot-'));
  mkdirSync(join(dir, '.coordinate'));
  // agent 可以是函数：需要拿 dir（例如把会话 cwd 设成仓库根）时用。
  const who = typeof agent === 'function' ? agent(dir) : agent;
  let handler;
  createToolGate({
    ctx: { on: (name, fn) => { handler = fn; return () => {}; } },
    listRepos: () => [{ dir }],
    loadIssues: async () => ({ issues }),
    repoRoots: () => [tmpdir()],
  });
  const run = (name, args) => handler({ name, arguments: args, agent: who }, () => ({ kind: 'allow' }));
  return { dir, run };
}

/** 日志行拆成字段；没生成文件就是空数组。 */
function logLines(dir) {
  const file = join(dir, '.coordinate', 'tool-gate.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t'));
}

test('仓库内代码且没有在飞单 → deny', async () => {
  const { dir, run } = makeGate([]);
  const out = await run('edit', { file_path: join(dir, 'lib/a.js') });
  assert.equal(out.kind, 'deny');
  assert.match(out.reason, /不直接改|没有在飞单认领/);
});

test('仓库内在飞单写域内 → deny，理由点名单号', async () => {
  const { dir, run } = makeGate([{ id: '42', title: '改闸', status: 'RUNNING', write_scope: ['lib/**'] }]);
  const out = await run('write', { file_path: join(dir, 'lib/deep/a.js'), content: '' });
  assert.equal(out.kind, 'deny');
  assert.match(out.reason, /#42/);
});

test('文档 → allow', async () => {
  const { dir, run } = makeGate([]);
  const out = await run('edit', { file_path: join(dir, 'docs/x.md') });
  assert.notEqual(out.kind, 'deny');
});

test('台账目录 → allow', async () => {
  const { dir, run } = makeGate([]);
  const out = await run('write', { file_path: join(dir, '.coordinate/live.json'), content: '{}' });
  assert.notEqual(out.kind, 'deny');
});

test('仓库外路径 → allow', async () => {
  const { run } = makeGate([]);
  const out = await run('edit', { file_path: 'C:/elsewhere/x.txt' });
  assert.notEqual(out.kind, 'deny');
});

// ---- 观测日志：闸拒了谁、放了谁必须落盘（#60 主交付） ----

test('deny 记一行：8 段、verdict=deny、目标是绝对路径、理由里没有裸换行', async () => {
  const { dir, run } = makeGate([{ id: '42', title: '改闸', status: 'RUNNING', write_scope: ['lib/**'] }]);
  const target = join(dir, 'lib/a.js');
  const out = await run('edit', { file_path: target });
  assert.equal(out.kind, 'deny');
  const lines = logLines(dir);
  assert.equal(lines.length, 1);
  const [at, verdict, session, tool, logged, reason, via, nameOnly] = lines[0];
  assert.ok(!Number.isNaN(Date.parse(at)), '第一段是 ISO 时间');
  assert.equal(verdict, 'deny');
  assert.equal(session, BOT.session.header.id);
  assert.equal(tool, 'edit');
  assert.equal(logged, normalizePath(target));
  assert.match(reason, /#42/);
  assert.equal(via, '', '没有登记 → via 为空（stub 里没有 subagents 服务）');
  assert.equal(nameOnly, '', '#150 第 8 列：没靠名字命中就为空');
  assert.equal(lines[0].length, 8, '理由里的换行/制表符已压平，不会多出字段');
});

test('allow 也记一行（否则「闸放过了什么」依旧不可见）', async () => {
  const { dir, run } = makeGate([]);
  const target = join(dir, 'docs/x.md');
  const out = await run('edit', { file_path: target });
  assert.notEqual(out.kind, 'deny');
  const lines = logLines(dir);
  assert.equal(lines.length, 1);
  assert.equal(lines[0][1], 'allow');
  assert.equal(lines[0][4], normalizePath(target));
});

test('非写工具不记日志（本闸没判定它）', async () => {
  const { dir, run } = makeGate([]);
  await run('pwsh', { command: 'echo hi' });
  assert.equal(logLines(dir).length, 0);
});

test('副本会话的相对路径：放行/拒绝都记一行，目标是按副本解析后的绝对路径', async () => {
  const { dir, run } = makeGate(
    [{ id: '7', title: '改闸', status: 'RUNNING', write_scope: ['lib/**'] }],
    { session: { header: { id: 'botharness-child-60' } } },
  );
  markChild('botharness-child-60', { role: 'worker', label: 'issue:7', worktree: dir });
  try {
    // 副本会话的常态写法：相对路径。工具按会话 cwd（= 副本）解析，日志必须记同一个值。
    let out = await run('write', { file_path: 'report.md', content: '' });
    assert.notEqual(out.kind, 'deny');
    out = await run('write', { file_path: '../../evil.js', content: '' });
    assert.equal(out.kind, 'deny');

    const lines = logLines(dir);
    assert.equal(lines.length, 2);
    assert.deepEqual(lines.map((line) => line[1]), ['allow', 'deny']);
    assert.equal(lines[0][4], normalizePath(join(dir, 'report.md')));
    assert.ok(lines[1][4].endsWith('evil.js'), '拒绝行记的是解析后的绝对路径');
    assert.ok(!lines[1][4].includes('..'), '拒绝行不是原样的相对路径');
  } finally {
    unmarkChild('botharness-child-60', { issue: '7' });
  }
});

// ---- #60 复审三条 ----

const CHILD = { session: { header: { id: 'botharness-child-60' } } };

test('副本会话用绝对路径 + `..` 越界 → deny（不能靠前缀比较蒙过去）', async () => {
  const { dir, run } = makeGate([], CHILD);
  markChild('botharness-child-60', { role: 'worker', label: 'issue:7', worktree: dir });
  try {
    const out = await run('write', { file_path: `${dir}/../../../lib/evil.js`, content: '' });
    assert.equal(out.kind, 'deny', '绝对路径未归一 = 越界放行');
    assert.match(out.reason, /越界/);
    assert.equal(logLines(dir).length, 1);
  } finally {
    unmarkChild('botharness-child-60', { issue: '7' });
  }
});

test('未登记会话的相对路径按会话 cwd 解析：在飞单写域内 → deny', async () => {
  const { dir, run } = makeGate(
    [{ id: '42', title: '改闸', status: 'RUNNING', write_scope: ['lib/**'] }],
    (d) => ({ session: { header: { id: 'botharness-bot-cwd', cwd: d } } }),
  );
  const out = await run('write', { file_path: 'lib/a.js', content: '' });
  assert.equal(out.kind, 'deny', '相对路径漏判 = 写域形同虚设');
  assert.match(out.reason, /#42/);
  // 同一文件用绝对路径写，结论必须一致。
  const abs = await run('write', { file_path: join(dir, 'lib/a.js'), content: '' });
  assert.equal(abs.kind, 'deny');
});

test('target 里的换行/制表符被压平：日志仍是 8 段，伪造不出 allow 行', async () => {
  const { dir, run } = makeGate([]);
  await run('write', { file_path: `${dir}/docs/a\nb\tc.md`, content: '' });
  const lines = logLines(dir);
  assert.equal(lines.length, 1, '一个换行不能变成两行');
  assert.equal(lines[0].length, 8, '制表符不能多出字段');
  assert.equal(lines[0][1], 'allow');
});
