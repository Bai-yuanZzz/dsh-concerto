/**
 * #465 A1a 能力适配层骨架：`needs(op) × provides(kind)` 求交。
 *
 * 本单零接线，所以这里只测纯函数本身。重点在 ③：判据必须是 `ok !== true`，
 * 写成「provides 里没有这个 kind」就把「设备自述能跑但实测挂」放过去了
 * （设计 `docs/design/a1-capability.md` §1.3 的 NO_DRAINER 事故）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { NEEDS, capabilityReasonText, resolveCapabilities } from '../lib/capabilities.js';

// 夹具：一张有需求的表。真实 NEEDS 本单必须为空（A1c 才填）。
const NEEDS_FIXTURE = Object.freeze({ submit: ['host.concerto', 'git.write'] });

test('① NEEDS 空表时任何 op 都放行，且不看 provides', () => {
  assert.deepEqual(Object.keys(NEEDS), [], 'A1a 的 NEEDS 必须为空表');
  const r = resolveCapabilities({
    op: 'submit',
    needs: NEEDS,
    provides: { 'git.write': { ok: false, detail: '盘是只读的' } },
  });
  assert.deepEqual(r, { ok: true, missing: [], reasons: [] });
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
