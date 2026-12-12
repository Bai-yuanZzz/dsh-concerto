// #269：调度包装层把两种失败分开 —— 「能力不支持」（抛错）与「服务炸了」（服务报错）。
//
// 真洞在 lib/tools-studio-bind.js 的 discover：以前 `catch { rows = [] }` 让服务报错和
// 「没有 assignment」同形，回执安静地报「发现 0 条」。这里钉住三件事：
//   1. 包装把抛错译成码，自己不抛；
//   2. 带码的结构化拒绝（CHILD_CONFLICT）原样透传，不被改写成 UNSUPPORTED；
//   3. 消费侧（bindAssignments）拿到 DISCOVER_FAILED 必须明说失败，不许回落成 0 条。
import test from 'node:test';
import assert from 'node:assert/strict';

import './helpers/coordinate-home.mjs';
import { createScheduling } from '../lib/studio-scheduling.js';
import { createScheduler } from '../lib/studio-scheduler.js';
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
    bindExisting: async () => ({ ok: true, reused: true, worktree: '/repo/.coordinate/worktrees/issue-1' }),
  }).bind({ id: 1, repoDir: '/repo' }, 's1');
  assert.equal(bound.ok, true);
  assert.equal(bound.value.reused, true);
  assert.match(bound.value.worktree, /issue-1$/);
});

// 活证：把 lib/tools-studio-bind.js 的发现期改回 `catch { rows = [] }`，这条必红。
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
