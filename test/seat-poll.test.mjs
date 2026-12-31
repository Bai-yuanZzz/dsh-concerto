import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  SEAT_POLL_FAST_MS, SEAT_POLL_IDLE_MS, SEAT_POLL_FAST_CAP_MS,
  seatPollDelayMs, countPendingTickets, startSeatPoller, createSeatTicketConsumer,
} from '../lib/index.js';
import { writeSeat } from '../lib/concerto-seats.js';

const HOST = 'win-A';

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-seat-poll-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

function pendingTicket(requestId, { fromSeat = 'director', fromSession = 'sid-director', op = 'dispatch' } = {}) {
  return {
    requestId, traceId: `trace-${requestId}`, op, args: { id: '7' }, path: [fromSeat],
    from: { seat: fromSeat, session: fromSession, host: HOST, epoch: 1 },
    toSeat: 'lead:ws', ledgerTxnKey: `${requestId}:lead:ws`,
    status: 'pending', receipt: null, at: '2026-12-31T00:00:00.000Z',
  };
}

async function seatWorkspace(t) {
  const ws = makeTmp(t);
  const hubDir = join(ws, '.Concerto', 'hub');
  await writeSeat(hubDir, 'director', {
    parentSeat: null, host: HOST, workspace: ws, epoch: 1, state: 'active', acceptedOps: ['dispatch', 'reply'],
    incumbent: { sessionId: 'sid-director', host: HOST, since: '2026-12-31T00:00:00.000Z', prov: 'test' },
  });
  await writeSeat(hubDir, 'lead:ws', {
    parentSeat: 'director', host: HOST, workspace: ws, epoch: 1, state: 'active', acceptedOps: ['dispatch'],
    incumbent: { sessionId: 'sid-lead', host: HOST, since: '2026-12-31T00:00:00.000Z', prov: 'test' },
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

test('#484 countPendingTickets 只数 pending，坏信箱跳过', (t) => {
  const ws = makeTmp(t);
  const hubDir = join(ws, '.Concerto', 'hub');
  putTicket(hubDir, 'lead:ws', pendingTicket('req-1'));
  putTicket(hubDir, 'lead:ws', { ...pendingTicket('req-2'), status: 'executed' });
  putTicket(hubDir, 'other', pendingTicket('req-3'));
  writeFileSync(join(hubDir, 'mailboxes', 'broken.json'), '{ not json');
  assert.equal(countPendingTickets([ws]), 2);
  assert.equal(countPendingTickets([makeTmp(t)]), 0);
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

test('#484 拿不到会话对象不消费：票留 pending，不伪造身份判死', async (t) => {
  const { ws, hubDir } = await seatWorkspace(t);
  putTicket(hubDir, 'lead:ws', pendingTicket('req-2'));
  let calls = 0;
  const consume = createSeatTicketConsumer({
    dirs: [ws],
    opRegistry: { run: async () => { calls += 1; return { ok: true, text: '' }; } },
    resolveAgent: async () => null,
    host: HOST,
  });
  await consume();
  assert.equal(calls, 0);
  assert.equal(ticketOf(hubDir, 'lead:ws', 'req-2').status, 'pending');
});

test('#484 接线：apply 里 startSeatPoller 的 onPending 不是默认 noop', () => {
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.ok(/startSeatPoller\(\{[^}]*onPending:\s*consumeTickets/s.test(src), '调用处必须传 onPending');
  assert.equal(/startSeatPoller\(\{\s*dirs:\s*seatDirs\s*\}\)/.test(src), false, '不许留默认 noop');
});
