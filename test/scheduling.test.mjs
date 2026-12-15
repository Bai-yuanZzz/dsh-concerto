// #269：调度包装层把两种失败分开 —— 「能力不支持」（抛错）与「服务炸了」（服务报错）。
//
// 真洞在 lib/tools-concerto-bind.js 的 discover：以前 `catch { rows = [] }` 让服务报错和
// 「没有 assignment」同形，回执安静地报「发现 0 条」。这里钉住三件事：
//   1. 包装把抛错译成码，自己不抛；
//   2. 带码的结构化拒绝（CHILD_CONFLICT）原样透传，不被改写成 UNSUPPORTED；
//   3. 消费侧（bindAssignments）拿到 DISCOVER_FAILED 必须明说失败，不许回落成 0 条。
import test from 'node:test';
import assert from 'node:assert/strict';

import './helpers/coordinate-home.mjs';
import { createScheduling, describeStartup } from '../lib/concerto-scheduling.js';
import { createScheduler } from '../lib/concerto-scheduler.js';
import { createTools } from '../lib/tools.js';

const fakeCtx = (core) => ({ get: (name) => (name === 'botharness' ? core : undefined) });
const wrap = (core, dispatch = {}) => createScheduling({
  scheduler: createScheduler({ kind: 'botharness', ctx: fakeCtx(core), dispatch }),
});

test('#269 bot 模式 spawn → SPAWN_UNSUPPORTED，且不抛', async () => {
  const scheduling = wrap({ listAssignments: () => [] });
  const result = await scheduling.spawn();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SPAWN_UNSUPPORTED');
  assert.match(result.reason, /create_assignment/);
});

test('#269 discover 抛错 → DISCOVER_FAILED（不是空数组）', async () => {
  const scheduling = wrap({ listAssignments: () => { throw new Error('botharness 503'); } });
  const result = await scheduling.discover('b1');
  assert.deepEqual(result, { ok: false, code: 'DISCOVER_FAILED', reason: 'botharness 503' });
});

test('#269 discover 成功：value 恒为数组，空数组才是「没有作业」', async () => {
  const empty = await wrap({ listAssignments: () => [] }).discover('b1');
  assert.deepEqual(empty, { ok: true, value: [] });
  // 适配器给 null/undefined 也按空处理（那才是真没有活），不冒充失败。
  const nullish = await wrap({ listAssignments: () => null }).discover('b1');
  assert.deepEqual(nullish, { ok: true, value: [] });
});

test('#269 stop 的 { ok:false, reason } 是返回值不是异常 → STOP_UNSUPPORTED', async () => {
  const noRuntime = await wrap({ listAssignments: () => [], runtime: {} }).stop('s1');
  assert.equal(noRuntime.ok, false);
  assert.equal(noRuntime.code, 'STOP_UNSUPPORTED');
  const refused = await wrap({ listAssignments: () => [], runtime: { stopAssignment: () => ({ ok: false, reason: 'not mine' }) } }).stop('s1');
  assert.deepEqual(refused, { ok: false, code: 'STOP_UNSUPPORTED', reason: 'not mine' });
});

test('#269 bind：能力不支持与业务拒绝分开；成功时 value 带原返回', async () => {
  const unsupported = await wrap({ listAssignments: () => [] }).bind({ id: 1 }, 's1');
  assert.equal(unsupported.code, 'BIND_UNSUPPORTED');

  const conflict = await wrap({ listAssignments: () => [] }, {
    bindExisting: async () => ({ ok: false, code: 'CHILD_CONFLICT', reason: '已绑 s0' }),
  }).bind({ id: 1, repoDir: '/repo' }, 's1');
  assert.deepEqual(conflict, { ok: false, code: 'CHILD_CONFLICT', reason: '已绑 s0' });

  const bound = await wrap({ listAssignments: () => [] }, {
    bindExisting: async () => ({ ok: true, reused: true, worktree: '/repo/.Concerto/worktrees/issue-1' }),
  }).bind({ id: 1, repoDir: '/repo' }, 's1');
  assert.equal(bound.ok, true);
  assert.equal(bound.value.reused, true);
  assert.match(bound.value.worktree, /issue-1$/);
});

// 活证：把 lib/concerto-scheduling.js 的 available() 改回直调适配器、不归一，这条必红。
test('#272 ctx.get 抛错时 available() 不抛 → AVAILABLE_FAILED，启动日志不报「初始化失败」', () => {
  const exploding = { get: () => { throw new Error('ctx.get 炸了'); } };
  const scheduling = createScheduling({
    scheduler: createScheduler({ kind: 'botharness', ctx: exploding, dispatch: {} }),
  });
  let probe;
  assert.doesNotThrow(() => { probe = scheduling.available(); });
  assert.deepEqual(probe, { ok: false, code: 'AVAILABLE_FAILED', reason: 'ctx.get 炸了' });
  const line = describeStartup(scheduling);
  assert.match(line, /available=AVAILABLE_FAILED/);
  assert.doesNotMatch(line, /初始化失败/);
});

test('#272 没有 available() 的适配器 → AVAILABLE_UNSUPPORTED（缺方法不是探测故障）', () => {
  assert.deepEqual(
    createScheduling({ scheduler: { discover: () => [] } }).available(),
    { ok: false, code: 'AVAILABLE_UNSUPPORTED', reason: 'scheduler has no available()' },
  );
});

// 活证：把 lib/tools-concerto-bind.js 的 asScheduling 去掉（直接调 scheduler.capabilities()），
// 裸对象这条必红（TypeError 或误报 CAPABILITIES_FAILED）。
test('#272 传裸调度器进 createTools：按包装归位，不误报 CAPABILITIES_FAILED', async () => {
  // 裸适配器：capabilities() 返回裸 caps（不是 { ok, value }），也没有 available()。
  const bare = {
    kind: 'agent',
    capabilities: () => ({ spawn: true, discover: false, bind: false, stop: false }),
    spawn: () => {},
    discover: () => [],
  };
  const { opRegistry } = createTools({
    workDir: () => '/repo',
    getScheduler: () => bare,
    config: { botSlug: 'b1' },
    ctx: fakeCtx({}),
  });
  const res = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'UNAVAILABLE', res.text);
  assert.match(res.text, /kind=agent/);
  assert.doesNotMatch(res.text, /CAPABILITIES_FAILED/);
});

test('#272 裸对象连 capabilities() 都没有 → CAPABILITIES_UNSUPPORTED，不是 TypeError', async () => {
  const { opRegistry } = createTools({
    workDir: () => '/repo',
    getScheduler: () => ({ discover: () => [] }),
    config: { botSlug: 'b1' },
    ctx: fakeCtx({}),
  });
  const res = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'CAPABILITIES_UNSUPPORTED');
  assert.match(res.text, /no capabilities\(\)/);
});

// #272 的口径：不设 UNKNOWN_KIND。kind 读不到时是 null → 展示成「未知」，不是失败码。
test('#272 调度器没给 kind → 回执展示「未知」，不发明 UNKNOWN_KIND', async () => {
  const { opRegistry } = createTools({
    workDir: () => '/repo',
    getScheduler: () => ({ capabilities: () => ({ spawn: false, discover: false, bind: false, stop: false }) }),
    config: { botSlug: 'b1' },
    ctx: fakeCtx({}),
  });
  const res = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(res.data?.code, 'UNAVAILABLE');
  assert.match(res.text, /kind=未知/);
  assert.doesNotMatch(res.text, /UNKNOWN_KIND/);
});

// 活证：把 lib/tools-concerto-bind.js 的发现期改回 `catch { rows = [] }`，这条必红。
test('#269 活证：发现期服务报错时 bindAssignments 明说失败，不写成「发现 0 条」', async () => {
  const core = { listAssignments: () => { throw new Error('botharness 503'); }, runtime: {} };
  const scheduling = wrap(core);
  const { opRegistry } = createTools({
    workDir: () => '/repo',
    getScheduler: () => scheduling,
    config: { botSlug: 'b1' },
    ctx: fakeCtx(core),
  });
  const res = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'DISCOVER_FAILED');
  assert.match(res.text, /发现失败：botharness 503（DISCOVER_FAILED）/);
  assert.doesNotMatch(res.text, /发现 0 条/);
});

test('#269 服务正常且确实没有 assignment → 照旧「发现 0 条」', async () => {
  const core = { listAssignments: () => [], runtime: {} };
  const scheduling = wrap(core);
  const { opRegistry } = createTools({
    workDir: () => '/repo',
    getScheduler: () => scheduling,
    config: { botSlug: 'b1' },
    ctx: fakeCtx(core),
  });
  const res = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(res.ok, true);
  assert.match(res.text, /发现 0 条/);
  assert.match(res.text, /汇总：发现 0 \/ 已绑 0 \/ 跳过 0/);
});

test('#269 能力探测抛错 → CAPABILITIES_FAILED，不与「没有服务」并成一句', async () => {
  const scheduling = createScheduling({ scheduler: { capabilities() { throw new Error('ctx.get 炸了'); } } });
  assert.deepEqual(scheduling.capabilities(), { ok: false, code: 'CAPABILITIES_FAILED', reason: 'ctx.get 炸了' });
  const { opRegistry } = createTools({
    workDir: () => '/repo',
    getScheduler: () => scheduling,
    config: { botSlug: 'b1' },
    ctx: fakeCtx({}),
  });
  const res = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'CAPABILITIES_FAILED');
  assert.match(res.text, /能力探测失败/);
  assert.doesNotMatch(res.text, /没有 botharness 服务/);
});

test('#269 该档没有 discover 能力 → UNAVAILABLE，回执写明 kind', async () => {
  const scheduling = createScheduling({ scheduler: createScheduler({ kind: 'agent', ctx: fakeCtx({}), dispatch: () => {} }) });
  const { opRegistry } = createTools({
    workDir: () => '/repo',
    getScheduler: () => scheduling,
    config: { botSlug: 'b1' },
    ctx: fakeCtx({}),
  });
  const res = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'UNAVAILABLE');
  assert.match(res.text, /kind=agent/);
});

// 活证：把 lib/concerto-scheduling.js 的 `await result.value` 挪回 try 之外，这四条全红（Promise 被拒冒给调用方）。
// 消费侧 lib/tools-concerto-bind.js 的 `await scheduler.discover(slug)` 没有 try/catch ——
// 异步适配器被拒必须在这里变成码，否则整个 code_op 抛异常而不是回执 DISCOVER_FAILED。
test('#272 异步适配器被拒 → 四个方法都归一成码，不 reject', async () => {
  const rejecting = async () => { throw new Error('adaptor rejected'); };
  const scheduling = createScheduling({
    scheduler: {
      kind: 'botharness',
      available: () => true,
      capabilities: () => ({ spawn: true, discover: true, bind: true, stop: true }),
      spawn: rejecting, discover: rejecting, bind: rejecting, stop: rejecting,
    },
  });
  const cases = [
    ['spawn', () => scheduling.spawn({}), 'SPAWN_UNSUPPORTED'],
    ['discover', () => scheduling.discover('b1'), 'DISCOVER_FAILED'],
    ['bind', () => scheduling.bind({ id: 1 }, 's1'), 'BIND_UNSUPPORTED'],
    ['stop', () => scheduling.stop('s1'), 'STOP_UNSUPPORTED'],
  ];
  for (const [name, run, code] of cases) {
    let result;
    await assert.doesNotReject(async () => { result = await run(); }, `${name} 不许把拒绝冒给调用方`);
    assert.equal(result.ok, false, `${name} 应 ok:false`);
    assert.equal(result.code, code, `${name} 应 ${code}`);
    assert.equal(result.reason, 'adaptor rejected', `${name} 的 reason 是原 message`);
  }
});

test('#269 一个 bot 失败时 data.found 报已发现条数，不硬写 0', async () => {
  const core = {
    registry: { list: () => [{ slug: 'ok' }, { slug: 'bad' }] },
    listAssignments: (slug) => {
      if (slug === 'bad') throw new Error('botharness 503');
      return [{ sessionId: 's1', title: 'issue #7 登录' }];
    },
    runtime: {},
  };
  const { opRegistry } = createTools({
    workDir: () => '/repo',
    getScheduler: () => wrap(core),
    config: {},
    ctx: fakeCtx(core),
  });
  const res = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'DISCOVER_FAILED');
  assert.equal(res.data?.found, 1);
  assert.match(res.text, /另有 1 条来自健康 bot/);
});
