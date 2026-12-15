/**
 * #289 动态段走 agent/pre-step 的 user 头注入（每 turn 首个 step 一次），不再进 system prompt。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendLetter } from '../lib/studio-letters.js';
import { makePresetHarness } from './helpers/preset-harness.mjs';

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'cs-preset-inject-'));
  mkdirSync(join(root, '.Concerto'), { recursive: true });
  return root;
}

const realUser = { id: 'real-user', role: 'user', content: [{ type: 'text', text: '用户原话' }] };
const argsOf = (cwd, turn, step = 1, id = 'session-1') => ({
  agent: { session: { header: { id, cwd } } },
  turn,
  step,
  signal: { aborted: false },
});

test('#289 动态块是独立 user 消息，排在 decision.messages 头部、真实 user 在其后', async () => {
  const root = tempRoot();
  try {
    sendLetter(root, { from: 'u1', body: '头部注入测试' });
    const h = makePresetHarness();
    const decision = { kind: 'ok', messages: [realUser] };
    const out = await h.preStep(argsOf(root, 1), decision);
    assert.equal(out.messages.length, 2);
    const [injected, after] = out.messages;
    assert.equal(injected.role, 'user');
    assert.deepEqual(injected.source, { kind: 'plugin', plugin: 'concerto' });
    assert.match(injected.content[0].text, /信箱：1 封未读/);
    assert.equal(after, realUser, '真实 user 消息必须排在注入之后');
    assert.ok(Object.isFrozen(injected) && Object.isFrozen(injected.content) && Object.isFrozen(injected.content[0]), '注入消息深度冻结');
    assert.ok(!out.messages.some((m) => m.id === realUser.id && m !== realUser), '未改写真实 user');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#289 空内容不注入', async () => {
  const root = tempRoot();
  try {
    const h = makePresetHarness();
    const decision = { kind: 'ok', messages: [realUser] };
    const out = await h.preStep(argsOf(root, 1), decision);
    assert.equal(out.messages.length, 1);
    assert.equal(out.messages[0], realUser);
    assert.equal(out, decision, '无内容时原样返回');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#289 同一 turn 重复 step 只注入一次；下一 turn 可再注', async () => {
  const root = tempRoot();
  try {
    sendLetter(root, { from: 'u1', body: '去重测试' });
    const h = makePresetHarness();
    const first = await h.preStep(argsOf(root, 5, 1), { kind: 'ok', messages: [realUser] });
    assert.equal(first.messages.length, 2);
    const again = await h.preStep(argsOf(root, 5, 1), { kind: 'ok', messages: [realUser] });
    assert.equal(again.messages.length, 1, '同一 turn 第二次 step 不再注入');
    const step2 = await h.preStep(argsOf(root, 6, 2), { kind: 'ok', messages: [realUser] });
    assert.equal(step2.messages.length, 1, '非首个 step 不注入');
    const nextTurn = await h.preStep(argsOf(root, 6, 1), { kind: 'ok', messages: [realUser] });
    assert.equal(nextTurn.messages.length, 2, '下一 turn 首个 step 重新注入');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#289 动态段不再注册为 prompt.section；静态 copy discipline 仍在且 text 是数组', () => {
  const h = makePresetHarness();
  assert.equal(h.sections.has('concerto: workspace memory'), false);
  assert.equal(h.sections.has('concerto: letters pending'), false);
  assert.equal(h.sections.has('concerto: director anchor'), false);
  const statik = h.sections.get('concerto: copy discipline');
  assert.ok(statik, '静态段仍注册');
  assert.ok(Array.isArray(statik.text), '静态段 text 为字符串数组');
  assert.ok(statik.text.every((line) => typeof line === 'string'));
});

test('#289 动态块顺序固定：workspace memory → director anchor → letters pending', async () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, '.Concerto', 'editor'), { recursive: true });
    writeFileSync(join(root, '.Concerto', 'editor', 'MEMORY.md'), 'ORDER_MEMORY_MARK\n', 'utf8');
    sendLetter(root, { from: 'u1', body: 'ORDER_LETTER_MARK' });
    const h = makePresetHarness();
    const out = await h.preStep(argsOf(root, 1), { kind: 'ok', messages: [realUser] });
    const text = out.messages[0].content[0].text;
    const iMemory = text.indexOf('ORDER_MEMORY_MARK');
    const iLetter = text.indexOf('ORDER_LETTER_MARK');
    assert.ok(iMemory >= 0 && iLetter > iMemory, `记忆应在信件之前：${text}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
