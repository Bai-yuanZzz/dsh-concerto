/**
 * #289 动态段走 agent/pre-step 的 user 头注入（每 turn 首个 step 一次），不再进 system prompt。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { sendLetter } from '../lib/concerto-letters.js';
import { writeProjection } from '../lib/memory-blocks-store.js';
import { resolveArchiveRoot } from '../lib/memory-blocks.js';
import { createTools } from '../lib/tools.js';
import { makePresetHarness } from './helpers/preset-harness.mjs';
import { addRule } from '../lib/concerto-rules.js';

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

const argsWithOrigin = (cwd, turn, origin, step = 1, id = 'session-1') => ({
  agent: { session: { header: { id, cwd, origin } } },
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
    assert.deepEqual(injected.source, {
      kind: 'concerto-context',
      form: 'snapshot',
      sections: [{ name: 'concerto-context', text: injected.content[0].text }],
    });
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

test('#289 动态段不再注册为 prompt.section；静态 copy discipline 仍在且 text 是多行字符串', () => {
  const h = makePresetHarness();
  assert.equal(h.sections.has('concerto: workspace memory'), false);
  assert.equal(h.sections.has('concerto: letters pending'), false);
  assert.equal(h.sections.has('concerto: director anchor'), false);
  const statik = h.sections.get('concerto: copy discipline');
  assert.ok(statik, '静态段仍注册');
  assert.equal(typeof statik.text, 'string', '宿主只按字符串渲染，text 必须是多行字符串');
  assert.ok(!statik.text.includes('（concerto）,- '), '不能退化成数组 toString 的逗号拼接');
  const lines = statik.text.split('\n');
  assert.equal(lines[0], '## 副本纪律（concerto）');
  assert.ok(lines.length > 20, `应保留多行 markdown 结构，实际 ${lines.length} 行`);
  assert.ok(lines[1].startsWith('- 一单一副本'), '列表项保持各自一行');
});

test('#289 decision.messages 为空时不注入（保留宿主空 turn 直接收尾语义）', async () => {
  const root = tempRoot();
  try {
    sendLetter(root, { from: 'u1', body: '空 turn 不该被点名' });
    const h = makePresetHarness();
    const decision = { kind: 'ok', messages: [] };
    const out = await h.preStep(argsOf(root, 1), decision);
    assert.equal(out, decision, '空 messages 决策原样返回');
    assert.equal(out.messages.length, 0);
    // 空 turn 没有消费 turn 记录：同 turn 后续真正带消息的 step 仍可正常注入
    const real = await h.preStep(argsOf(root, 1), { kind: 'ok', messages: [realUser] });
    assert.equal(real.messages.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function seedArchive(root, logName = 'a') {
  const log = join(root, '.dsh', 'sessions', `${logName}.jsonl`);
  writeProjection(root, [
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '294', sid: 's-1', data: { message: { content: [{ type: 'text', text: '记忆块测试' }] } } },
    { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'assistant/message', issue: '294', sid: 's-1', data: { message: { content: [{ type: 'text', text: '回答' }] } } },
  ], { logPath: log });
  return resolveArchiveRoot(root);
}

const reminderLines = (text) => text.split('\n').filter((l) => /^\[R[012]\]/.test(l));

test('#294 R0 常驻：有块注入 ≤3 行；改块数后 R0 数字随变', async () => {
  const root = tempRoot();
  const root2 = tempRoot();
  try {
    seedArchive(root, 'a');
    const h = makePresetHarness();
    const text = await h.injectText({ id: 'sess-r0', cwd: root });
    const r0 = reminderLines(text).filter((l) => l.startsWith('[R0]'));
    assert.ok(r0.length > 0 && r0.length <= 3, `R0 应常驻且 ≤3 行：${r0.join('|')}`);
    assert.match(r0[0], /记忆块：1 块/);
    assert.equal(reminderLines(text).some((l) => l.startsWith('[R1]')), false, '未召回不注入 R1');

    seedArchive(root2, 'a');
    seedArchive(root2, 'b');
    const h2 = makePresetHarness();
    const text2 = await h2.injectText({ id: 'sess-r0b', cwd: root2 });
    const r02 = reminderLines(text2).filter((l) => l.startsWith('[R0]'));
    assert.match(r02[0], /记忆块：2 块/, '块数变化 R0 数字随之变');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  }
});

test('#294 无索引 / 坏索引：不注入提醒、不抛', async () => {
  const root = tempRoot();
  const bad = tempRoot();
  try {
    const h = makePresetHarness();
    const none = await h.injectText({ id: 'sess-none', cwd: root });
    assert.equal(/\[R[01]\]/.test(none), false, '无索引 0 行');

    const archiveRoot = resolveArchiveRoot(bad);
    mkdirSync(archiveRoot, { recursive: true });
    writeFileSync(join(archiveRoot, 'index.jsonl'), '{bad json\n', 'utf8');
    const h2 = makePresetHarness();
    const text = await h2.injectText({ id: 'sess-bad', cwd: bad });
    assert.equal(/\[R[01]\]/.test(text), false, '坏索引不注入 [R0]/[R1]');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(bad, { recursive: true, force: true });
  }
});

test('#294 R1 触发展开：本会话首次召回后出现 ≤3 行，总 R0+R1 ≤6；别的会话不触发', async () => {
  const root = tempRoot();
  try {
    seedArchive(root, 'a');
    const sessionId = 'sess-r1';
    const h = makePresetHarness();
    const before = await h.injectText({ id: sessionId, cwd: root });
    assert.equal(/\[R1\]/.test(before), false, '召回前无 R1');

    const tools = createTools({ workDir: () => root, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    await mem.execute({ action: 'query', q: '记忆块测试' }, { agent: { session: { header: { id: sessionId, cwd: root } } } });

    const after = await h.injectText({ id: sessionId, cwd: root });
    const r01 = reminderLines(after);
    const r0 = r01.filter((l) => l.startsWith('[R0]'));
    const r1 = r01.filter((l) => l.startsWith('[R1]'));
    assert.ok(r0.length > 0 && r0.length <= 3, 'R0 ≤3');
    assert.ok(r1.length > 0 && r1.length <= 3, 'R1 触发后有 ≤3 行');
    assert.ok(r0.length + r1.length <= 6, 'R0+R1 ≤6');
    assert.equal(/\[R2\]/.test(after), false, 'R2 不进注入');

    const other = await h.injectText({ id: 'sess-other', cwd: root });
    assert.equal(/\[R1\]/.test(other), false, '别的会话未召回不注入 R1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#294 preset 注入段不含硬编码 [R0]/[R1] 提醒字面量，文本来自 renderReminder', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(resolve(dir, '../lib/preset.js'), 'utf8');
  assert.match(src, /renderReminder\(/);
  assert.equal(/\[R0\]|\[R1\]|\[R2\]/.test(src), false);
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

test('#324 X1 规则渲染按会话冻结快照：同会话不随盘上新增抖动，新会话取新内容', async () => {
  const root = tempRoot();
  try {
    const answers = { blocks: '测试', without: '测试', machine: '测试' };
    await addRule(root, { text: 'SNAP_RULE_ONE', answers });
    const h = makePresetHarness();
    const first = await h.preStep(argsOf(root, 1, 1, 'snap-session'), { kind: 'ok', messages: [realUser] });
    const firstText = first.messages[0].content[0].text;
    assert.ok(firstText.includes('SNAP_RULE_ONE'), '首轮取到快照');
    await addRule(root, { text: 'SNAP_RULE_TWO', answers });
    const second = await h.preStep(argsOf(root, 2, 1, 'snap-session'), { kind: 'ok', messages: [realUser] });
    const secondText = second.messages[0].content[0].text;
    const ruleBlock = (t) => t.split('\n\n').find((p) => p.startsWith('## 工作区规则（')) ?? '';
    assert.equal(ruleBlock(secondText), ruleBlock(firstText), '同会话规则块文本冻结，hash 不变');
    assert.ok(!ruleBlock(secondText).includes('SNAP_RULE_TWO'), '新规则不进冻结块');
    assert.match(secondText, /工作区规则尾部提醒/, '会话内新增走尾部提醒');
    assert.match(secondText, /SNAP_RULE_TWO/, '尾部提醒列出新增规则');
    assert.match(secondText, /本会话不会生效，下个会话才进入快照/, '提醒里写清楚本会话不生效');
    assert.ok(secondText.lastIndexOf('## 工作区规则尾部提醒') > secondText.indexOf('## 工作区规则（'), '提醒在注入块尾部');
    const fresh = await h.preStep(argsOf(root, 1, 1, 'snap-session-new'), { kind: 'ok', messages: [realUser] });
    const freshText = fresh.messages[0].content[0].text;
    assert.ok(freshText.includes('SNAP_RULE_TWO'), '新会话重新取快照');
    assert.ok(!freshText.includes('工作区规则尾部提醒'), '新会话规则已进快照，不再提醒');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#324 X1 空规则也冻结：会话中新增走尾部提醒，冻结块保持为空', async () => {
  const root = tempRoot();
  try {
    const answers = { blocks: '测试', without: '测试', machine: '测试' };
    const h = makePresetHarness();
    const first = await h.injectText({ id: 'snap-empty', cwd: root });
    assert.equal(first, '', '无规则无其他内容时不注入');
    await addRule(root, { text: 'SNAP_RULE_LATE', answers });
    const second = await h.injectText({ id: 'snap-empty', cwd: root });
    assert.ok(!second.includes('## 工作区规则（'), '空快照保持冻结，不补出规则块');
    assert.match(second, /工作区规则尾部提醒/);
    assert.match(second, /SNAP_RULE_LATE/);
    assert.match(second, /本会话不会生效，下个会话才进入快照/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#368 子会话（origin=subagent）不注入动态上下文：decision 与真实 user 原样返回', async () => {
  const root = tempRoot();
  try {
    sendLetter(root, { from: 'u1', body: '子会话不该看到这封信' });
    const h = makePresetHarness();
    const decision = { kind: 'ok', messages: [realUser] };
    const out = await h.preStep(argsWithOrigin(root, 1, 'subagent'), decision);
    assert.equal(out, decision, '原样返回同一个 decision 对象');
    assert.equal(out.messages.length, 1, '不追加注入消息');
    assert.equal(out.messages[0], realUser, '真实 user 消息 identity 不变');
    assert.equal(/信箱：|主管锚点|\[R0\]/.test(JSON.stringify(out)), false, '动态段一个字都没进 messages');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#368 只有 subagent 跳过：side / rewind / origin 缺失照旧注入', async () => {
  const root = tempRoot();
  try {
    sendLetter(root, { from: 'u1', body: '仍要注入' });
    for (const [i, origin] of ['side', 'rewind', undefined].entries()) {
      const h = makePresetHarness();
      const out = await h.preStep(argsWithOrigin(root, 1, origin, 1, `s-${i}`), { kind: 'ok', messages: [realUser] });
      assert.equal(out.messages.length, 2, `origin=${origin} 仍注入`);
      assert.match(out.messages[0].content[0].text, /信箱：1 封未读/);
      assert.equal(out.messages[1], realUser);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#368 没有 agent.session.header 时判断安全（header?.origin），不抛不注入', async () => {
  const h = makePresetHarness();
  const decision = { kind: 'ok', messages: [realUser] };
  const out = await h.preStep({ turn: 1, step: 1, signal: { aborted: false } }, decision);
  assert.equal(out, decision);
  assert.equal(out.messages.length, 1);
});
