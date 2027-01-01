/**
 * #465 A1a 能力适配层骨架 + #470 A1c 填表与执行前闸：`needs(op) × provides(kind)` 求交。
 * 纯函数之外，⑦ 还测 `lib/ops.js` run() 入口真的把闸装上了（unprobed 一律拒）。
 * #486 A4-1：NEEDS 补表、CAP_CATEGORY/routeOf、capabilitiesOf 派生 host.identity。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CAP_CATEGORY, NEEDS, capabilitiesOf, capabilityReasonText, resolveCapabilities, routeOf,
} from '../lib/capabilities.js';
import { CAP_KEYS } from '../lib/capability-probe.js';
import { OPS, createOpRegistry } from '../lib/ops.js';
import { writeSeat } from '../lib/concerto-seats.js';
import { OPS_NO_HOST } from './fixtures/ops-no-host.mjs';

// 夹具：一张有需求的表（① 之外都用它，避免依赖 NEEDS 以后改表）。
const NEEDS_FIXTURE = Object.freeze({ submit: ['host.concerto', 'git.write'] });

test('① NEEDS 表：12 条带键（A4-1 补 messenger 与 host.identity；#490 补 rotate），逐条等于设计 §2.5', () => {
  assert.deepEqual(Object.keys(NEEDS).sort(), [
    'autoMerge', 'cancel', 'dispatch', 'linkRemote', 'merge', 'messenger', 'pr', 'publish', 'rotate', 'rule', 'submit', 'watch',
  ]);
  assert.deepEqual(NEEDS.submit, ['host.concerto', 'git.write']);
  assert.deepEqual(NEEDS.dispatch, ['host.concerto', 'host.subagents', 'git.write']);
  assert.deepEqual(NEEDS.cancel, ['host.cancel']);
  assert.deepEqual(NEEDS.merge, ['git.write']);
  assert.deepEqual(NEEDS.messenger, ['host.sessions']);
  assert.deepEqual(NEEDS.pr, ['gh.cli', 'host.github', 'git.write', 'host.identity']);
  assert.deepEqual(NEEDS.autoMerge, ['gh.cli', 'host.github', 'host.identity']);
  assert.deepEqual(NEEDS.publish, ['gh.cli', 'host.github', 'host.identity']);
  assert.deepEqual(NEEDS.linkRemote, ['host.github', 'host.identity']);
  assert.deepEqual(NEEDS.watch, ['host.watcher', 'host.github', 'host.identity']);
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

test('⑨ OPS 里 hostOnly === true 的 op，NEEDS 都非空（A4 §2.5 覆盖性）', () => {
  const hostOnly = OPS.filter((op) => op.hostOnly === true).map((op) => op.name);
  assert.ok(hostOnly.length > 0, 'OPS 里至少要有一条 hostOnly');
  for (const op of hostOnly) {
    assert.ok(Array.isArray(NEEDS[op]) && NEEDS[op].length > 0, `${op} 打了 hostOnly 却没有 NEEDS`);
  }
});

test('⑩ routeOf 表驱动六例 + CAP_CATEGORY 十二键全覆盖', () => {
  assert.equal(routeOf([]), 'none');
  assert.equal(routeOf(['host.identity'], { hostOnly: true }), 'seat');
  assert.equal(routeOf(['host.github']), 'identity');
  assert.equal(routeOf(['host.concerto']), 'seat');
  assert.equal(routeOf(['git.write']), 'env');
  assert.equal(routeOf(['host.watcher', 'host.identity']), 'identity');
  // hostOnly 优先于 identity 类（watch 投给席位后由席位自己带身份）
  assert.equal(routeOf(['host.watcher', 'host.identity'], { hostOnly: true }), 'seat');
  // 分类表覆盖 CAP_KEYS 全键，且不认识的键按 env 兜底
  for (const key of CAP_KEYS) {
    assert.ok(['seat', 'identity', 'env'].includes(CAP_CATEGORY[key]), `${key} 缺路由分类`);
  }
  assert.equal(Object.keys(CAP_CATEGORY).length, CAP_KEYS.length);
  assert.equal(routeOf(['unknown.key']), 'env');
});

test('⑪ capabilitiesOf 派生 host.identity 双向：explicit 优先但这一键按调用方派生', async () => {
  const withId = capabilitiesOf({ exec: { agent: { id: 'lead' } } });
  assert.equal(withId['host.identity'].ok, true);
  const nameOnly = capabilitiesOf({ exec: { agent: { name: 'alice' } } });
  assert.equal(nameOnly['host.identity'].ok, false);
  assert.equal(nameOnly['git.write'].ok, true, '其余键照进程内面基线全真');
  // explicit 覆盖其余键，但不改变 host.identity 的派生
  const explicit = capabilitiesOf({
    capabilities: { 'git.write': { ok: false } },
    exec: { agent: { id: 'lead' } },
  });
  assert.equal(explicit['git.write'].ok, false);
  assert.equal(explicit['host.identity'].ok, true);
  // 无 exec / 无 agent → 缺身份
  assert.equal(capabilitiesOf({})['host.identity'].ok, false);

  // 闸上双向（H1 验收）：linkRemote 只差 host.identity 时，有 id 放行、只有 name 被拒
  const reg = createOpRegistry();
  reg.register('linkRemote', async () => ({ ok: true, text: 'linked' }));
  const ok = await reg.run('linkRemote', { id: '1', githubNumber: '1' }, { dir: '/repo', exec: { agent: { id: 'lead' } } });
  assert.equal(ok.ok, true, 'exec.agent 有 id 时不该因 host.identity 被拒');
  const denied = await reg.run('linkRemote', { id: '1', githubNumber: '1' }, { dir: '/repo', exec: { agent: { name: 'alice' } } });
  assert.equal(denied.ok, false);
  assert.equal(denied.data?.code, 'HOST_DEPS_MISSING');
  assert.deepEqual(denied.data?.missing, ['host.identity']);
});

test('⑫ 闸拒回执带 route / seatHint / hint（A4-2，设计 §2.3）', async (t) => {
  const reg = createOpRegistry();
  reg.register('merge', async () => ({ ok: true, text: 'merged' }));
  reg.register('cancel', async () => ({ ok: true, text: 'cancelled' }));

  // env：git.write 给了但 false → route env，文案必须含「未实测」（H2）
  const env = await reg.run('merge', { id: '1' }, { capabilities: { 'git.write': { ok: false } } });
  assert.equal(env.ok, false);
  assert.equal(env.data?.route, 'env');
  assert.equal(env.data?.seatHint, null, '非 seat 路由不读盘');
  assert.match(env.data?.hint ?? '', /未实测/);
  assert.match(env.text, /未实测/, 'text 末尾要带上 hint');

  // none：provides 里没提到键 = 全 unprobed → route none，hint 带 unprobed 清单（H8）
  const none = await reg.run('merge', { id: '1' }, { capabilities: {} });
  assert.equal(none.ok, false);
  assert.equal(none.data?.route, 'none');
  assert.equal(none.data?.seatHint, null);
  assert.match(none.data?.hint ?? '', /unprobed/);
  assert.match(none.data?.hint ?? '', /git\.write/);

  // seat：临时 dir 下写一条 active + incumbent 的席位 → seatHint 就是席位名
  const dir = mkdtempSync(join(tmpdir(), 'caps-seat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const noSeat = await reg.run('cancel', { id: '1' }, { dir, capabilities: { 'host.cancel': { ok: false } } });
  assert.equal(noSeat.data?.route, 'seat');
  assert.equal(noSeat.data?.seatHint, null, '无席位 dir 时 seatHint 为 null');
  assert.match(noSeat.data?.hint ?? '', /本机暂无 active 席位/);

  await writeSeat(dir, 'lead:repo-a', {
    state: 'active',
    incumbent: { host: 'h', sessionId: 's1' },
    acceptedOps: ['merge'],
  });
  const withSeat = await reg.run('cancel', { id: '1' }, { dir, capabilities: { 'host.cancel': { ok: false } } });
  assert.equal(withSeat.data?.route, 'seat');
  assert.equal(withSeat.data?.seatHint, 'lead:repo-a', '不因 acceptedOps 被过滤');
  assert.match(withSeat.data?.hint ?? '', /toSeat=lead:repo-a/);
  assert.match(withSeat.text, /toSeat=lead:repo-a/);

  // 回落根同名 seats/ 里只有非法席位文件名 → 不当席位目录，seatHint 仍 null
  const stray = mkdtempSync(join(tmpdir(), 'caps-stray-'));
  t.after(() => rmSync(stray, { recursive: true, force: true }));
  mkdirSync(join(stray, 'seats'), { recursive: true });
  writeFileSync(
    join(stray, 'seats', 'not a seat.json'),
    JSON.stringify({ state: 'active', incumbent: { host: 'h', sessionId: 's1' } }),
  );
  const straySeat = await reg.run('cancel', { id: '1' }, { dir: stray, capabilities: { 'host.cancel': { ok: false } } });
  assert.equal(straySeat.data?.route, 'seat');
  assert.equal(straySeat.data?.seatHint, null, '没有合法席位文件的 seats/ 不当席位目录');

  // timeout：deadline 已过、missing 为空 → 专属文案，不得落成「无缺项」
  const timedOut = await reg.run('merge', { id: '1' }, {
    capabilities: { 'git.write': { ok: true } },
    deadline: Date.now() - 1,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.data?.code, 'CAPABILITIES_TIMEOUT');
  assert.deepEqual(timedOut.data?.missing, []);
  assert.match(timedOut.data?.hint ?? '', /超时/);
  assert.doesNotMatch(timedOut.data?.hint ?? '', /无缺项/);
  assert.match(timedOut.text, /CAPABILITIES_TIMEOUT/);
});
