/**
 * #302 DSH v4 持久化闸拒绝 `source.kind:'plugin'`（`format v4 message requires a producer-owned source kind`）。
 * 插件两处注入消息（preset pre-step / deliverMessage）改 producer-owned source，这里在真实入口抓消息做机器闸。
 *
 * 放宽规则硬编码自 DSH 宿主 lib/types/message-sources.js：
 *   source 必须是对象、kind 是非空字符串、且 kind !== 'plugin'。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendLetter } from '../lib/concerto-letters.js';
import { promptSession } from '../lib/concerto-sessions.js';
import { makePresetHarness } from './helpers/preset-harness.mjs';

/** DSH v4 准入等价判定（见 hosting lib/types/message-sources.js 的 source()）。 */
const v4AcceptsSource = (source) => source !== null
  && typeof source === 'object'
  && !Array.isArray(source)
  && typeof source.kind === 'string'
  && source.kind.length > 0
  && source.kind !== 'plugin';

test('#302 preset pre-step 注入消息 source 是 producer-owned snapshot 形状', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-msg-source-'));
  try {
    mkdirSync(join(root, '.Concerto'), { recursive: true });
    sendLetter(root, { from: 'u1', body: 'source 形状测试' });
    const realUser = { id: 'real-user', role: 'user', content: [{ type: 'text', text: '用户原话' }] };
    const h = makePresetHarness();
    const out = await h.preStep(
      { agent: { session: { header: { id: 'session-302', cwd: root } } }, turn: 1, step: 1, signal: { aborted: false } },
      { kind: 'ok', messages: [realUser] },
    );
    assert.equal(out.messages.length, 2);
    const injected = out.messages[0];
    const { source } = injected;
    assert.ok(v4AcceptsSource(source), `DSH v4 会拒这条 source：${JSON.stringify(source)}`);
    assert.equal('plugin' in source, false, '不得再带 plugin 字段');
    assert.deepEqual(Object.keys(source).sort(), ['form', 'kind', 'sections']);
    assert.equal(source.kind, 'concerto-context');
    assert.equal(source.form, 'snapshot');
    assert.ok(Array.isArray(source.sections) && source.sections.length === 1, 'sections 一段');
    assert.deepEqual(Object.keys(source.sections[0]).sort(), ['name', 'text']);
    assert.equal(source.sections[0].name, 'concerto-context');
    assert.equal(typeof source.sections[0].text, 'string');
    assert.ok(source.sections[0].text.length > 0);
    // 正文 / id / 角色照旧；sections 文本与消息正文同源
    assert.equal(injected.role, 'user');
    assert.equal(injected.content[0].text, source.sections[0].text);
    assert.equal(injected.id, 'concerto:inject:1:1');
    assert.ok(Object.isFrozen(source) && Object.isFrozen(source.sections) && Object.isFrozen(source.sections[0]), 'source 一并深度冻结');
    assert.equal(out.messages[1], realUser, '真实 user 仍在注入之后');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#302 deliverMessage（followup/steer/inject）source 精确为 { kind: "concerto" }', async () => {
  const calls = [];
  const agent = {
    followup: async (m) => { calls.push(['followup', m]); },
    steer: async (m) => { calls.push(['steer', m]); },
    inject: async (m) => { calls.push(['inject', m]); },
  };
  const ctx = {
    get: (name) => (name === 'sessionController'
      ? { resolveAgent: async () => ({ agent }) }
      : null),
  };
  for (const [mode, via] of [[undefined, 'followup'], ['steer', 'steer'], ['inject', 'inject']]) {
    const body = `正文-${via}`;
    const res = await promptSession(ctx, 'S-302', body, mode ? { mode } : {});
    assert.ok(res.ok, `${via} 投递成功`);
    const [gotVia, msg] = calls.at(-1);
    assert.equal(gotVia, via);
    assert.ok(v4AcceptsSource(msg.source), `${via}: DSH v4 会拒这条 source：${JSON.stringify(msg.source)}`);
    assert.deepEqual(Object.keys(msg.source), ['kind'], `${via}: source 键集合精确为 [kind]（无 plugin / sessionId）`);
    assert.equal(msg.source.kind, 'concerto');
    assert.equal(msg.role, 'user');
    assert.equal(msg.content[0].type, 'text');
    assert.equal(msg.content[0].text, body);
    assert.equal(msg.id, `concerto:${res.requestId}`);
    assert.ok(Object.isFrozen(msg) && Object.isFrozen(msg.source), `${via}: 消息与 source 深度冻结`);
  }
});

test('#302 lib/*.js 里不存在 source.kind:"plugin" 的写入点（两处注入是唯二消息 source 写入）', () => {
  const libDir = resolve(dirname(fileURLToPath(import.meta.url)), '../lib');
  const stripComments = (s) => s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const bad = [];
  for (const name of readdirSync(libDir).filter((n) => /\.(?:m?js|cjs)$/.test(n))) {
    const code = stripComments(readFileSync(join(libDir, name), 'utf8'));
    for (const m of code.matchAll(/source\s*:\s*\{[^{}]*\bkind\s*:\s*(['"`])plugin\1/g)) {
      bad.push(`${name}: ${m[0].replace(/\s+/g, ' ')}`);
    }
  }
  assert.deepEqual(bad, [], `发现仍写 source.kind:'plugin' 的位置：${bad.join('; ')}`);
});
