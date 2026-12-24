// #345 子 Agent 跨会话闸：非主 Agent 调 messenger / code_letter send|reply 在 tools/pre-execute 被拒，
// 读信（inbox）与主 Agent（根会话）照常放行。身份只认登记角色 + 宿主会话头，不看 args 自称。
// #147：会写 marks 的测试先把落盘目录挪到临时目录（必须在 session-roles 之前 import）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToolGate } from '../lib/concerto-tool-gate.js';
import { markChild } from '../lib/session-roles.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';

function makeGate() {
  const dir = mkdtempSync(join(tmpdir(), 'gate-cross-'));
  mkdirSync(join(dir, '.Concerto'));
  let handler;
  createToolGate({
    ctx: { on: (name, fn) => { handler = fn; return () => {}; } },
    listRepos: () => [{ dir }],
    loadIssues: async () => ({ issues: [] }),
    repoRoots: () => [tmpdir()],
  });
  return (name, args, agent) => handler({ name, arguments: args, agent }, () => ({ kind: 'allow' }));
}

const WORKER = { session: { header: { id: 'w-345', parentSession: 'root-345', origin: 'subagent' } } };
const REVIEWER = { session: { header: { id: 'r-345', parentSession: 'root-345', origin: 'subagent' } } };
const AUDITOR = { session: { header: { id: 'a-345', parentSession: 'root-345', origin: 'subagent' } } };

test('worker / reviewer 调三个发信口子全被拒（SUBAGENT_CROSS_SESSION_DENIED），读信放行', async () => {
  const run = makeGate();
  markChild('w-345', { role: 'worker' });
  markChild('r-345', { role: 'reviewer' });
  markChild('a-345', { role: 'auditor' });
  const calls = [
    ['code_op', { op: 'messenger', text: 'hi', sessionId: 'x' }],
    ['concerto', { action: 'messenger', text: 'hi', sessionId: 'x' }],
    ['code_letter', { action: 'send', to: 'x', body: 'hi' }],
    ['code_letter', { action: 'reply', id: 'x', body: 'hi' }],
  ];
  for (const agent of [WORKER, REVIEWER, AUDITOR]) {
    for (const [name, args] of calls) {
      const out = await run(name, args, agent);
      assert.equal(out.kind, 'deny', `${name} ${JSON.stringify(args)} 应被拒`);
      assert.equal(out.info?.code, 'SUBAGENT_CROSS_SESSION_DENIED');
      assert.match(out.reason, /只通过宿主结算回执/);
    }
  }
  // 读信不受限（收件方读回自己的信是闭环前提）
  const inbox = await run('code_letter', { action: 'inbox' }, WORKER);
  assert.notEqual(inbox.kind, 'deny', JSON.stringify(inbox));
  // 非发信 op 照旧走原路径
  const issues = await run('code_op', { op: 'issues' }, WORKER);
  assert.notEqual(issues.kind, 'deny', JSON.stringify(issues));
});

test('主 Agent（根会话）调发信口子放行', async () => {
  const run = makeGate();
  for (const [name, args] of [
    ['code_op', { op: 'messenger', text: 'hi', sessionId: 'x' }],
    ['concerto', { action: 'messenger', text: 'hi', sessionId: 'x' }],
    ['code_letter', { action: 'send', to: 'x', body: 'hi' }],
    ['code_letter', { action: 'reply', id: 'x', body: 'hi' }],
  ]) {
    const out = await run(name, args, ROOT_AGENT);
    assert.notEqual(out.kind, 'deny', `${name} 主 Agent 应放行：${JSON.stringify(out)}`);
  }
});

test('未登记子会话（无 mark、有 parentSession）同样拒：身份判不出不是主 Agent 的理由', async () => {
  const run = makeGate();
  const stranger = { session: { header: { id: 'cs-345-unregistered', parentSession: 'root-345', origin: 'subagent' } } };
  const out = await run('code_op', { op: 'messenger', text: 'hi', sessionId: 'x' }, stranger);
  assert.equal(out.kind, 'deny');
  assert.equal(out.info?.code, 'SUBAGENT_CROSS_SESSION_DENIED');
});
