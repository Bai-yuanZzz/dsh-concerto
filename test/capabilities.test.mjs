/**
 * #465 A1a 能力适配层骨架 + #470 A1c 填表与执行前闸：`needs(op) × provides(kind)` 求交。
 * 纯函数之外，⑦ 还测 `lib/ops.js` run() 入口真的把闸装上了（unprobed 一律拒）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { NEEDS, capabilityReasonText, resolveCapabilities } from '../lib/capabilities.js';
import { createOpRegistry } from '../lib/ops.js';
import { OPS_NO_HOST } from './fixtures/ops-no-host.mjs';

// 夹具：一张有需求的表（① 之外都用它，避免依赖 NEEDS 以后改表）。
const NEEDS_FIXTURE = Object.freeze({ submit: ['host.concerto', 'git.write'] });

test('① NEEDS 表：10 条带键（含 rule），其余 op 零需求（放行）', () => {
  assert.deepEqual(Object.keys(NEEDS).sort(), [
    'autoMerge', 'cancel', 'dispatch', 'linkRemote', 'merge', 'pr', 'publish', 'rule', 'submit', 'watch',
  ]);
  assert.deepEqual(NEEDS.rule, ['host.concerto']);
  // 表外 op（regress / rule / 只读类）不看 provides 直接放行
  for (const op of ['regress', 'issues']) {
    const r = resolveCapabilities({ op, needs: NEEDS, provides: {} });
    assert.deepEqual(r, { ok: true, missing: [], reasons: [] });
  }
});

test('② 有需求但 provides 全缺 → ok:false 且 missing 逐条点名', () => {
  const r = resolveCapabilities({ op: 'submit', needs: NEEDS_FIXTURE, provides: {} });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ['host.concerto', 'git.write']);
});

test('③ provides 有该 kind 但 ok !== true → 仍判不满足', () => {
  // 这条是本层的全部意义：自述「有」但判定不是 true，一律按缺处理。
  const r = resolveCapabilities({
    op: 'submit',
    needs: NEEDS_FIXTURE,
    provides: { 'host.concerto': { ok: true }, 'git.write': { ok: false, detail: 'git 不在 PATH' } },
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ['git.write']);

  // 非布尔真值也不算「有」（判据是 !== true，不是 truthy）。
  const loose = resolveCapabilities({
    op: 'submit',
    needs: NEEDS_FIXTURE,
    provides: { 'host.concerto': { ok: true }, 'git.write': { ok: 'yes' } },
  });
  assert.deepEqual(loose.missing, ['git.write']);
});

test('④ 带 detail 时文案里出现该 detail', () => {
  const r = resolveCapabilities({
    op: 'submit',
    needs: NEEDS_FIXTURE,
    provides: { 'host.concerto': { ok: true }, 'git.write': { ok: false, detail: 'git 不在 PATH' } },
  });
  const text = capabilityReasonText(r.missing, r.reasons);
  assert.match(text, /git\.write/);
  assert.match(text, /git 不在 PATH/);
  // 没有缺席时是空串，不产出「缺能力：」这种空话。
  assert.equal(capabilityReasonText([], []), '');
});

test('⑤ 超 deadline → CAPABILITIES_TIMEOUT', () => {
  const r = resolveCapabilities({
    op: 'submit',
    needs: NEEDS_FIXTURE,
    provides: { 'host.concerto': { ok: true }, 'git.write': { ok: true } },
    deadline: Date.now() - 1,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'CAPABILITIES_TIMEOUT');
  // 超时是「判不了」，不冒充缺席。
  assert.deepEqual(r.missing, []);
});

test('⑥ needs 未传 → 当空表放行', () => {
  assert.deepEqual(resolveCapabilities({ op: 'submit' }), { ok: true, missing: [], reasons: [] });
  assert.deepEqual(resolveCapabilities(), { ok: true, missing: [], reasons: [] });
});

test('⑦ 执行前能力闸装在 run() 入口：缺能力拒绝且 source=precheck，执行代码没跑', async () => {
  const reg = createOpRegistry();
  let ran = false;
  reg.register('merge', async () => { ran = true; return { ok: true, text: 'merged' }; });
  reg.register('cancel', async () => { ran = true; return { ok: true, text: 'cancelled' }; });
  reg.register('issues', async () => ({ ok: true, text: 'listed' }));

  // 缺 git.write → 前置拒，执行代码没跑，码是 CAPS_MISSING
  const denied = await reg.run('merge', { id: '1' }, { capabilities: { 'git.write': { ok: false, detail: '盘是只读的' } } });
  assert.equal(denied.ok, false);
  assert.equal(ran, false, '被闸拦下还执行了实现');
  assert.equal(denied.data?.source, 'precheck');
  assert.equal(denied.data?.code, 'CAPS_MISSING');
  assert.deepEqual(denied.data?.missing, ['git.write']);
  assert.match(denied.text, /缺能力：git\.write/);
  assert.match(denied.text, /盘是只读的/);

  // host.* 缺席 → HOST_DEPS_MISSING
  const noHost = await reg.run('cancel', { id: '1' }, { capabilities: { 'host.cancel': { ok: false } } });
  assert.equal(noHost.data?.code, 'HOST_DEPS_MISSING');
  assert.equal(noHost.data?.source, 'precheck');

  // provides 里根本没提到的键 = 判不了 = 拒（fail-closed）
  const unprobed = await reg.run('merge', { id: '1' }, { capabilities: {} });
  assert.equal(unprobed.ok, false);
  assert.equal(unprobed.data?.source, 'precheck');
  assert.equal(unprobed.data?.code, 'CAPS_UNPROBED');
  assert.deepEqual(unprobed.data?.unprobed, ['git.write']);
  assert.deepEqual(unprobed.data?.missing, [], '判不了不算缺席');

  // 能力齐 → 放行到实现
  const ok = await reg.run('merge', { id: '1' }, { capabilities: { 'git.write': { ok: true } } });
  assert.equal(ok.ok, true);
  assert.equal(ok.text, 'merged');
  assert.equal(ran, true);

  // 进程内默认（ctx 未给 capabilities）：按宿主声明放行
  const inProcess = await reg.run('merge', { id: '1' }, { dir: '/repo', exec: {} });
  assert.equal(inProcess.ok, true);

  // 零需求的 op 不看 provides
  const free = await reg.run('issues', {}, { capabilities: {} });
  assert.equal(free.ok, true);
});

test('⑧ M5 覆盖性：OPS_NO_HOST 里 code=HOST_DEPS_MISSING 的每条 op，NEEDS 都非空（夹具两边共用）', () => {
  const hostOps = Object.entries(OPS_NO_HOST).filter(([, v]) => v.code === 'HOST_DEPS_MISSING').map(([op]) => op);
  assert.ok(hostOps.length > 0, '无宿主表里至少要有一条 HOST_DEPS_MISSING');
  for (const op of hostOps) {
    assert.ok(Array.isArray(NEEDS[op]) && NEEDS[op].length > 0, `${op} 在无宿主表里是 HOST_DEPS_MISSING，NEEDS 却为空`);
  }
});
