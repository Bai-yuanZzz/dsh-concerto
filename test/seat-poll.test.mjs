import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SEAT_POLL_FAST_MS, SEAT_POLL_IDLE_MS, SEAT_POLL_FAST_CAP_MS,
  seatPollDelayMs, countPendingTickets, startSeatPoller, createSeatTicketConsumer,
} from '../lib/index.js';
import { writeSeat } from '../lib/concerto-seats.js';
import { childEnv } from './helpers/coordinate-home.mjs';

const HOST = 'win-A';
const FIXTURE = fileURLToPath(new URL('./fixtures/seat-poll-apply.mjs', import.meta.url));

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-seat-poll-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 真跑 apply 的夹具（子进程，cwd/COORDINATE_DIR 都隔离在临时目录里），返回它打印的事实。 */
function applyProbe(mode, { cwd, ws = null, coord = null } = {}) {
  const env = childEnv({
    ...(ws ? { SEAT_POLL_APPLY_WS: ws } : {}),
    ...(coord ? { DSH_COORDINATE_DIR: coord } : {}),
  });
  const res = spawnSync(process.execPath, [FIXTURE, mode], { cwd, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(res.status, 0, `apply 夹具应正常结束：${res.stderr || res.stdout}`);
  return JSON.parse(res.stdout.trim().split('\n').pop());
}

function putTicket(hubDir, seatName, ticket) {
  const file = join(hubDir, 'mailboxes', `${encodeURIComponent(seatName)}.json`);
  mkdirSync(dirname(file), { recursive: true });
  const mb = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { principal: seatName, messages: [], idempotency: {}, pokes: {}, tickets: {} };
  mb.tickets = { ...(mb.tickets ?? {}), [ticket.requestId]: ticket };
  writeFileSync(file, `${JSON.stringify(mb, null, 2)}\n`);
}

const ticketOf = (hubDir, seatName, requestId) => JSON.parse(
  readFileSync(join(hubDir, 'mailboxes', `${encodeURIComponent(seatName)}.json`), 'utf8'),
).tickets[requestId];

function pendingTicket(requestId, { fromSeat = 'director', fromSession = 'sid-director', op = 'dispatch', host = HOST } = {}) {
  return {
    requestId, traceId: `trace-${requestId}`, op, args: { id: '7' }, path: [fromSeat],
    from: { seat: fromSeat, session: fromSession, host, epoch: 1 },
    toSeat: 'lead:ws', ledgerTxnKey: `${requestId}:lead:ws`,
    status: 'pending', receipt: null, at: '2026-12-31T00:00:00.000Z',
  };
}

async function seatWorkspace(t, host = HOST) {
  const ws = makeTmp(t);
  const hubDir = join(ws, '.Concerto', 'hub');
  await writeSeat(hubDir, 'director', {
    parentSeat: null, host, workspace: ws, epoch: 1, state: 'active', acceptedOps: ['dispatch', 'reply'],
    incumbent: { sessionId: 'sid-director', host, since: '2026-12-31T00:00:00.000Z', prov: 'test' },
  });
  await writeSeat(hubDir, 'lead:ws', {
    parentSeat: 'director', host, workspace: ws, epoch: 1, state: 'active', acceptedOps: ['dispatch', 'messenger'],
    incumbent: { sessionId: 'sid-lead', host, since: '2026-12-31T00:00:00.000Z', prov: 'test' },
  });
  return { ws, hubDir };
}

test('#484 档位纯函数：空队列 3s、有 pending 500ms、快档满 5min 回落 3s', () => {
  assert.equal(SEAT_POLL_FAST_MS, 500);
  assert.equal(SEAT_POLL_IDLE_MS, 3000);
  assert.equal(SEAT_POLL_FAST_CAP_MS, 300000);
  assert.equal(seatPollDelayMs({ pending: 0 }), SEAT_POLL_IDLE_MS);
  assert.equal(seatPollDelayMs({ pending: 3, fastSinceMs: null, nowMs: 1000 }), SEAT_POLL_FAST_MS);
  assert.equal(seatPollDelayMs({ pending: 3, fastSinceMs: 1000, nowMs: 1000 + SEAT_POLL_FAST_CAP_MS - 1 }), SEAT_POLL_FAST_MS);
  assert.equal(seatPollDelayMs({ pending: 3, fastSinceMs: 1000, nowMs: 1000 + SEAT_POLL_FAST_CAP_MS }), SEAT_POLL_IDLE_MS);
});

test('#484 countPendingTickets 数 pending 与在飞 running，坏信箱跳过', (t) => {
  const ws = makeTmp(t);
  const hubDir = join(ws, '.Concerto', 'hub');
  putTicket(hubDir, 'lead:ws', pendingTicket('req-1'));
  putTicket(hubDir, 'lead:ws', { ...pendingTicket('req-2'), status: 'executed' });
  putTicket(hubDir, 'other', pendingTicket('req-3'));
  putTicket(hubDir, 'other', { ...pendingTicket('req-4'), status: 'running', claimedAt: '2026-12-31T00:00:00.000Z' });
  writeFileSync(join(hubDir, 'mailboxes', 'broken.json'), '{ not json');
  assert.equal(countPendingTickets([ws]), 3);
  assert.equal(countPendingTickets([makeTmp(t)]), 0);
});

test('#484 在飞 running 票：TTL 过期后被下一轮 accept 重跑（不再死在那）', async (t) => {
  const { ws, hubDir } = await seatWorkspace(t);
  putTicket(hubDir, 'lead:ws', {
    ...pendingTicket('req-run'), status: 'running', claimedAt: '2020-01-01T00:00:00.000Z',
  });
  assert.equal(countPendingTickets([ws]), 1, '在飞票计入 pending 数，§2.7 才进快档');
  const ran = [];
  const consume = createSeatTicketConsumer({
    dirs: [ws],
    opRegistry: { run: async (name) => { ran.push(name); return { ok: true, text: '重跑' }; } },
    resolveAgent: async (sid) => ({ id: sid }),
    host: HOST,
  });
  await consume();
  assert.deepEqual(ran, ['dispatch'], '过期 running 票被重新执行');
  assert.equal(ticketOf(hubDir, 'lead:ws', 'req-run').status, 'executed');
});

test('#484 路径白名单：越界路径参被拒，不交给宿主 opRegistry', async (t) => {
  const { ws, hubDir } = await seatWorkspace(t);
  const outside = join(ws, '..', 'outside-484');
  putTicket(hubDir, 'lead:ws', { ...pendingTicket('req-dir'), op: 'messenger', args: { dir: outside } });
  putTicket(hubDir, 'lead:ws', { ...pendingTicket('req-work'), op: 'dispatch', args: { id: '7', work: outside } });
  // 桩直接炸：越界工单只要进了宿主执行体就会把回执变成 OP_FAILED，下面的 WORKSPACE_NOT_ALLOWED 断言立刻失守
  const opRegistry = { run: async () => { throw new Error('不该执行：越界路径参被放进了宿主执行体'); } };
  const consume = createSeatTicketConsumer({
    dirs: [ws],
    opRegistry,
    resolveAgent: async (sid) => ({ id: sid, name: 'lead:ws' }),
    host: HOST,
  });
  await consume();
  for (const id of ['req-dir', 'req-work']) {
    const done = ticketOf(hubDir, 'lead:ws', id);
    assert.equal(done.status, 'failed');
    assert.equal(done.receipt.code, 'WORKSPACE_NOT_ALLOWED');
  }
});

test('#484 startSeatPoller：tick 到 pending 真调 onPending；延迟随档位走；disposer 停表', (t) => {
  const ws = makeTmp(t);
  const hubDir = join(ws, '.Concerto', 'hub');
  const timers = [];
  const calls = [];
  let clock = 1000;
  const stop = startSeatPoller({
    dirs: () => [ws],
    onPending: (n) => calls.push(n),
    timer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
    clearTimer: () => {},
    now: () => clock,
  });
  // 第一 tick 是立即跑的：空队列 → 3s
  assert.deepEqual(calls, []);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, SEAT_POLL_IDLE_MS);

  putTicket(hubDir, 'lead:ws', pendingTicket('req-1'));
  timers[0].fn();
  assert.deepEqual(calls, [1], 'onPending 真被调用，参数是 pending 数');
  assert.equal(timers[1].ms, SEAT_POLL_FAST_MS);

  // 持续 pending：快档满 5min 回落 3s
  clock += SEAT_POLL_FAST_CAP_MS;
  timers[1].fn();
  assert.deepEqual(calls, [1, 1]);
  assert.equal(timers[2].ms, SEAT_POLL_IDLE_MS);

  // 队列清空 → 空队列档
  rmSync(join(hubDir, 'mailboxes', 'lead%3Aws.json'), { force: true });
  timers[2].fn();
  assert.deepEqual(calls, [1, 1], '空队列不调 onPending');
  assert.equal(timers[3].ms, SEAT_POLL_IDLE_MS);

  // disposer 之后不再 tick
  stop();
  const before = timers.length;
  timers[3].fn();
  assert.equal(timers.length, before, 'stop 后 tick 不再排下一轮');
});

test('#484 onPending 真消费：pending 工单经 hub.seat.accept 由在位会话身份执行', async (t) => {
  const { ws, hubDir } = await seatWorkspace(t);
  putTicket(hubDir, 'lead:ws', pendingTicket('req-1'));
  const ran = [];
  const opRegistry = {
    run: async (name, args, ctx) => {
      ran.push({ name, args, ctx });
      return { ok: true, text: `已执行 ${name}`, data: { id: args.id ?? null } };
    },
  };
  const consume = createSeatTicketConsumer({
    dirs: [ws],
    opRegistry,
    resolveAgent: async (sid) => (sid === 'sid-lead' ? { id: sid, name: 'lead:ws' } : null),
    host: HOST,
  });
  await consume();

  assert.equal(ran.length, 1, '工单被执行体真跑了一次');
  assert.equal(ran[0].name, 'dispatch');
  assert.equal(ran[0].args.id, '7');
  assert.equal(ran[0].args.work, ws);
  assert.equal(ran[0].ctx.exec.agent.id, 'sid-lead', '执行身份 = 该席位在位会话');

  const done = ticketOf(hubDir, 'lead:ws', 'req-1');
  assert.equal(done.status, 'executed');
  assert.equal(done.receipt.ok, true);
  assert.equal(done.receipt.phase, 'executed');
  assert.equal(done.receipt.executedBySeat, 'lead:ws');
  assert.equal(done.receipt.data.text, '已执行 dispatch');
  assert.deepEqual(done.receipt.data.data, { id: '7' });
});

test('#484 工单号透传进 run 的 ctx：同一张票重跑两次，requestId/seatId/traceId 一致', async (t) => {
  const { ws, hubDir } = await seatWorkspace(t);
  const ticket = pendingTicket('req-x');
  putTicket(hubDir, 'lead:ws', ticket);
  const seen = [];
  const opRegistry = {
    run: async (name, args, ctx) => {
      seen.push({ requestId: ctx.requestId, seatId: ctx.seatId, traceId: ctx.traceId });
      return { ok: true, text: '' };
    },
  };
  const consume = () => createSeatTicketConsumer({
    dirs: [ws], opRegistry,
    resolveAgent: async (sid) => ({ id: sid, name: 'lead:ws' }), host: HOST,
  });
  await consume()();
  putTicket(hubDir, 'lead:ws', ticket); // 模拟 TTL 重投：同一张票回到 pending 再跑一遍
  await consume()();
  assert.equal(seen.length, 2, '两张票各跑一次，重投的也真执行了');
  assert.deepEqual(seen[0], { requestId: 'req-x', seatId: 'lead:ws', traceId: 'trace-req-x' });
  assert.deepEqual(seen[1], seen[0], '重跑同一张票拿到同一组号（ctx 派生态，不是 randomUUID）');
});

test('#484 拿不到会话对象不消费：票留 pending，不伪造身份判死', async (t) => {
  const { ws, hubDir } = await seatWorkspace(t);
  putTicket(hubDir, 'lead:ws', pendingTicket('req-2'));
  const consume = createSeatTicketConsumer({
    dirs: [ws],
    // 被调到就直接炸：拿不到会话对象时执行体根本不该进来
    opRegistry: { run: async () => { throw new Error('不该执行：拿不到会话对象还跑了工单'); } },
    resolveAgent: async () => null,
    host: HOST,
  });
  await consume();
  assert.equal(ticketOf(hubDir, 'lead:ws', 'req-2').status, 'pending');
});

test('#484 接线：真跑 apply —— seatPoll 默认起 poller（有工单排 500ms），seatPoll:false 一个定时器都不排', (t) => {
  const ws = makeTmp(t);
  putTicket(join(ws, '.Concerto', 'hub'), 'lead:ws', pendingTicket('req-1'));
  const coord = makeTmp(t);
  writeFileSync(join(coord, 'workspaces.json'), JSON.stringify([ws]));

  const on = applyProbe('on', { cwd: makeTmp(t), ws, coord });
  assert.ok(on.tools > 0, 'apply 真把工具注册上了');
  assert.deepEqual(on.seatDelays, [SEAT_POLL_FAST_MS], '有在飞工单 → poller 排 500ms 快档（seatDirs 接对了工作区）');

  const off = applyProbe('off', { cwd: makeTmp(t), ws, coord });
  assert.deepEqual(off.timeouts, [], 'seatPoll:false 一个定时器都不排');
  assert.ok(off.tools > 0, 'tools 照常注册，关的只是 poller');
});

test('#484 接线：apply 起的 poller 真消费掉工单（tick → onPending → hub.seat.accept 走到底）', async (t) => {
  const host = hostname();
  const { ws, hubDir } = await seatWorkspace(t, host);
  putTicket(hubDir, 'lead:ws', pendingTicket('req-1', { host }));
  const coord = makeTmp(t);
  writeFileSync(join(coord, 'workspaces.json'), JSON.stringify([ws]));

  const out = applyProbe('drive', { cwd: makeTmp(t), ws, coord });
  assert.deepEqual(out.seatDelays, [SEAT_POLL_FAST_MS]);
  const done = ticketOf(hubDir, 'lead:ws', 'req-1');
  assert.equal(['pending', 'running'].includes(done.status), false, `票应被消费掉，实际 ${done.status}`);
  assert.ok(done.receipt && typeof done.receipt.code === 'string' && done.receipt.code, `回执来自真 opRegistry：${JSON.stringify(done.receipt)}`);
  assert.ok(done.doneAt, 'hub 把票结算了（doneAt 落盘）');
});
