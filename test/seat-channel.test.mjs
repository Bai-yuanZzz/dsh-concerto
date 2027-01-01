import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHub } from '../lib/concerto-hub.js';
import { createHeadlessRun, createMcpServer, headlessRunContext, opsToolSpecs, seatExecutors } from '../lib/mcp.js';
import { readSeat, reassignIncumbent, rotateIncumbent, writeSeat } from '../lib/concerto-seats.js';
import { createOpRegistry } from '../lib/ops.js';
import { seatOp, seatsView } from '../lib/tools-op.js';

const execFileAsync = promisify(execFile);
const HOST = 'win-A';
const executorsOf = (register) => ({
  dispatch: async ({ op, args, ticket, toSeat }) => {
    register.push({ op, args, ticket, toSeat });
    return { ok: true, phase: 'executed', data: { ok: true } };
  },
});

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-seat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function probeAdapter({ probe = 'idle' } = {}) {
  const calls = { send: [] };
  return {
    calls,
    async probe() { return probe; },
    async send({ session, message, wakeText }) {
      calls.send.push({ sessionId: session.id, message, wakeText });
      return { ok: true, delivered: 'started' };
    },
  };
}

/**
 * 席位台架：hubDir 里建好 seats，按需 spawn 会话并 reassign 占位（principal = incumbent.sessionId）。
 * 默认台架：director（dispatch/reply）→ lead:repo-a（dispatch）/ lead:b（dispatch）。
 */
async function seatRig(t, { seats, adapter = probeAdapter(), executors = {}, host = HOST, nestedHub = false } = {}) {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const hubDir = nestedHub ? join(ws, '.Concerto', 'hub') : join(dir, 'hub');
  const hub = createHub({ dir: hubDir, workspaces: [ws], adapters: { fake: adapter }, host, seatExecutors: typeof executors === 'function' ? executors(ws) : executors });
  for (const s of seats) {
    await writeSeat(hubDir, s.seat, {
      parentSeat: s.parentSeat ?? null,
      host,
      workspace: ws,
      incumbent: null,
      epoch: 1,
      state: 'vacant',
      acceptedOps: s.acceptedOps ?? ['dispatch'],
    });
  }
  const sessions = {};
  const hold = async (seat) => {
    const spawned = await hub.tools.session_spawn({ kind: 'fake', workspace: ws, name: seat }, 'alice');
    assert.equal(spawned.ok, true, JSON.stringify(spawned));
    const sid = spawned.session.id;
    const res = await reassignIncumbent(hubDir, seat, { host, sessionId: sid });
    assert.equal(res.ok, true, JSON.stringify(res));
    sessions[seat] = sid;
    return sid;
  };
  const mailboxOf = (seat) => JSON.parse(readFileSync(join(hubDir, 'mailboxes', `${encodeURIComponent(seat)}.json`), 'utf8'));
  return { dir, ws, hubDir, hub, sessions, hold, adapter, mailboxOf };
}

const seat = (rig, name) => readSeat(rig.hubDir, name);

const EXECUTED_KEYS = ['executedBySeat', 'executedByEpoch', 'executedBy', 'data'];

function putTicket(hubDir, seatName, ticket) {
  const file = join(hubDir, 'mailboxes', `${encodeURIComponent(seatName)}.json`);
  mkdirSync(dirname(file), { recursive: true });
  const mb = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { principal: seatName, messages: [], idempotency: {}, pokes: {}, tickets: {} };
  mb.tickets = { ...(mb.tickets ?? {}), [ticket.requestId]: ticket };
  writeFileSync(file, `${JSON.stringify(mb, null, 2)}\n`);
}

test('#478 判据1 双席树派活：宿主盖章 from + executed 回执（executedBySeat/Epoch/By + 同 requestId）', async (t) => {
  const runs = [];
  const rig = await seatRig(t, {
    seats: [
      { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'lead:repo-a', parentSeat: 'director', acceptedOps: ['dispatch'] },
    ],
    executors: executorsOf(runs),
  });
  const sidDirector = await rig.hold('director');
  const sidLead = await rig.hold('lead:repo-a');

  const sent = await rig.hub.seat.deliver(
    { toSeat: 'lead:repo-a', op: 'dispatch', traceId: 'trace-1', requestId: 'req-1', args: { add: 1 } },
    sidDirector,
  );
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.phase, 'queued');
  assert.equal(sent.why, 'poked');
  assert.equal(sent.traceId, 'trace-1');
  assert.equal(sent.toSeat, 'lead:repo-a');
  for (const k of EXECUTED_KEYS) assert.equal(k in sent, false, `queued 回执不该带 ${k}`);

  // 信封由宿主盖章落进收方信箱：调用方无从指定
  const ticket = rig.mailboxOf('lead:repo-a').tickets['req-1'];
  assert.deepEqual(ticket.from, { seat: 'director', session: sidDirector, host: HOST, epoch: seat(rig, 'director').epoch });
  assert.equal(ticket.ledgerTxnKey, 'req-1:lead:repo-a');
  assert.equal(ticket.status, 'pending');

  const done = await rig.hub.seat.accept({ requestId: 'req-1' }, sidLead);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.phase, 'executed');
  assert.equal(done.traceId, 'trace-1');
  assert.equal(done.requestId, 'req-1');
  assert.equal(done.executedBySeat, 'lead:repo-a');
  assert.equal(done.executedByEpoch, seat(rig, 'lead:repo-a').epoch);
  assert.deepEqual(done.executedBy, { pid: process.pid, host: HOST });
  assert.deepEqual(done.data, { ok: true });
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].args, { add: 1 }, '执行体拿到的就是投递时的 args');

  // 同 requestId 重投/重取都拿同一份回执，不新开执行
  const again = await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'dispatch', traceId: 'trace-1', requestId: 'req-1' }, sidDirector);
  assert.deepEqual(again, done);
  assert.deepEqual(await rig.hub.seat.accept({ requestId: 'req-1' }, sidLead), done);
  assert.equal(runs.length, 1, '同 requestId 只跑一次执行体');
});

test('#478 判据5 伪造 from → SEAT_EDGE_DENIED；旧 epoch → STALE_EPOCH；身份键禁止入参', async (t) => {
  const runs = [];
  const rig = await seatRig(t, {
    seats: [
      { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'lead:repo-a', parentSeat: 'director', acceptedOps: ['dispatch'] },
    ],
    executors: executorsOf(runs),
  });
  const sidDirector = await rig.hold('director');
  const sidLead = await rig.hold('lead:repo-a');
  const epochDirector = seat(rig, 'director').epoch;

  // 身份键不入参（FORBIDDEN_IDENTITY_KEYS 不动）
  const withFrom = await rig.hub.seat.deliver(
    { toSeat: 'lead:repo-a', op: 'dispatch', requestId: 'req-id', from: { seat: 'director', session: sidDirector, host: HOST, epoch: epochDirector } },
    sidDirector,
  );
  assert.equal(withFrom.code, 'IDENTITY_ARG_FORBIDDEN');

  // 伪造 from：绕开投递面直接把工单写进收方信箱
  putTicket(rig.hubDir, 'lead:repo-a', {
    requestId: 'forged-1',
    traceId: 'trace-5',
    op: 'dispatch',
    args: {},
    path: [],
    from: { seat: 'director', session: 'sid-forged', host: HOST, epoch: epochDirector },
    toSeat: 'lead:repo-a',
    ledgerTxnKey: 'forged-1:lead:repo-a',
    status: 'pending',
    receipt: null,
    at: new Date().toISOString(),
  });
  const forged = await rig.hub.seat.accept({ requestId: 'forged-1' }, sidLead);
  assert.equal(forged.ok, false, JSON.stringify(forged));
  assert.equal(forged.code, 'SEAT_EDGE_DENIED');

  // 旧 epoch：正常投递落票后让 director 轮换（同 session，epoch+1）
  const delivered = await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'dispatch', requestId: 'req-stale' }, sidDirector);
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  const rotated = await rotateIncumbent(rig.hubDir, 'director', { host: HOST, sessionId: sidDirector });
  assert.equal(rotated.ok, true, JSON.stringify(rotated));
  assert.equal(seat(rig, 'director').epoch, epochDirector + 1);
  const stale = await rig.hub.seat.accept({ requestId: 'req-stale' }, sidLead);
  assert.equal(stale.ok, false, JSON.stringify(stale));
  assert.equal(stale.code, 'STALE_EPOCH');
  assert.equal(runs.length, 0, '被拒的工单一次都不该执行');
});

test('#478 判据6 扇出 A/B：两个 requestId 同一 traceId；同 requestId 重投 3 次执行体只跑 1 次', async (t) => {
  const runs = [];
  const rig = await seatRig(t, {
    seats: [
      { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'lead:a', parentSeat: 'director', acceptedOps: ['dispatch'] },
      { seat: 'lead:b', parentSeat: 'director', acceptedOps: ['dispatch'] },
    ],
    executors: executorsOf(runs),
  });
  const sidDirector = await rig.hold('director');
  const sidA = await rig.hold('lead:a');
  const sidB = await rig.hold('lead:b');

  for (const [toSeat, requestId] of [['lead:a', 'fan-a'], ['lead:b', 'fan-b']]) {
    const sent = await rig.hub.seat.deliver({ toSeat, op: 'dispatch', traceId: 'trace-fan', requestId }, sidDirector);
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.equal(sent.phase, 'queued');
  }
  const a = await rig.hub.seat.accept({ requestId: 'fan-a' }, sidA);
  const b = await rig.hub.seat.accept({ requestId: 'fan-b' }, sidB);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.notEqual(a.requestId, b.requestId);
  assert.equal(a.traceId, 'trace-fan');
  assert.equal(b.traceId, 'trace-fan');

  // 同 requestId 并发投 3 次 + 再串行投 3 次：信箱仍一条工单，执行体只跑 1 次
  const dupDelivers = await Promise.all(
    [1, 2, 3].map(() => rig.hub.seat.deliver({ toSeat: 'lead:b', op: 'dispatch', traceId: 'trace-fan', requestId: 'retry-1' }, sidDirector)),
  );
  for (const r of dupDelivers) assert.equal(r.ok, true, JSON.stringify(r));
  for (let i = 0; i < 3; i += 1) {
    const sent = await rig.hub.seat.deliver({ toSeat: 'lead:b', op: 'dispatch', traceId: 'trace-fan', requestId: 'retry-1' }, sidDirector);
    assert.equal(sent.ok, true, JSON.stringify(sent));
  }
  const dupDone = await rig.hub.seat.accept({ requestId: 'retry-1' }, sidB);
  assert.equal(dupDone.phase, 'executed', JSON.stringify(dupDone));
  for (const r of await Promise.all(
    [1, 2, 3].map(() => rig.hub.seat.deliver({ toSeat: 'lead:b', op: 'dispatch', traceId: 'trace-fan', requestId: 'retry-1' }, sidDirector)),
  )) {
    assert.equal(r.phase, 'executed', JSON.stringify(r));
    assert.equal(r.requestId, 'retry-1');
  }
  const tickets = Object.keys(rig.mailboxOf('lead:b').tickets);
  assert.deepEqual(tickets.sort(), ['fan-b', 'retry-1']);
  assert.equal(runs.filter((r) => r.ticket.requestId === 'retry-1').length, 1, '同 requestId 重投 6 次执行体只跑 1 次');
  assert.equal(runs.length, 3);
});

test('#478 判据7 REENTRY：两跳环拒且带完整 path；直链多跳不误杀；同席不同 requestId 不误杀', async (t) => {
  const names = ['s0', 's1', 's2', 's3', 's4'];
  const rig = await seatRig(t, {
    seats: names.map((n, i) => ({ seat: n, parentSeat: i === 0 ? null : names[i - 1], acceptedOps: ['dispatch', 'reply'] })),
    executors: executorsOf([]),
  });
  const sid = {};
  for (const n of names) sid[n] = await rig.hold(n);

  // 直链 4 跳（s0→…→s4）：path 逐跳累积，全程不误判
  let path = [];
  for (let i = 0; i < 4; i += 1) {
    const sent = await rig.hub.seat.deliver(
      { toSeat: names[i + 1], op: 'dispatch', traceId: 'trace-hop', requestId: `hop-${i + 1}`, path },
      sid[names[i]],
    );
    assert.equal(sent.ok, true, JSON.stringify(sent));
    path = [...path, names[i]];
  }

  // 两跳环：s1 → s0 上行，path 里已有 s0 → REENTRY（带完整环路径）
  const loop = await rig.hub.seat.deliver(
    { toSeat: 's0', op: 'reply', traceId: 'trace-hop', requestId: 'hop-loop', path: ['s0', 's1'] },
    sid.s1,
  );
  assert.equal(loop.ok, false, JSON.stringify(loop));
  assert.equal(loop.code, 'REENTRY');
  assert.deepEqual(loop.path, ['s0', 's1', 's0']);
  assert.match(loop.reason, /s0/);

  // 同席不同 requestId（合法重复调同一 op）不误杀
  const one = await rig.hub.seat.deliver({ toSeat: 's2', op: 'dispatch', requestId: 'same-seat-1', path: ['s0'] }, sid.s1);
  const two = await rig.hub.seat.deliver({ toSeat: 's2', op: 'dispatch', requestId: 'same-seat-2', path: ['s0'] }, sid.s1);
  assert.equal(one.ok, true, JSON.stringify(one));
  assert.equal(two.ok, true, JSON.stringify(two));
});

test('#478 判据8 queued 四因各一条，均不带 executed', async (t) => {
  const seats = [
    { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
    { seat: 'lead:x', parentSeat: 'director', acceptedOps: ['dispatch'] },
  ];
  const queued = [];

  // ① vacant：席位没 incumbent
  {
    const rig = await seatRig(t, { seats });
    const sidDirector = await rig.hold('director');
    queued.push(await rig.hub.seat.deliver({ toSeat: 'lead:x', op: 'dispatch', requestId: 'q-vacant' }, sidDirector));
  }
  // ② busy：incumbent 会话 probe 回 busy（忙时不敲铃）
  {
    const adapter = probeAdapter({ probe: 'busy' });
    const rig = await seatRig(t, { seats, adapter });
    const sidDirector = await rig.hold('director');
    await rig.hold('lead:x');
    queued.push(await rig.hub.seat.deliver({ toSeat: 'lead:x', op: 'dispatch', requestId: 'q-busy' }, sidDirector));
    assert.equal(adapter.calls.send.length, 0, 'busy 不敲铃');
  }
  // ③ poked：空闲 → 敲铃成功；口令只带 requestId，不搬 payload
  {
    const adapter = probeAdapter({ probe: 'idle' });
    const rig = await seatRig(t, { seats, adapter });
    const sidDirector = await rig.hold('director');
    await rig.hold('lead:x');
    queued.push(await rig.hub.seat.deliver(
      { toSeat: 'lead:x', op: 'dispatch', requestId: 'q-poked', args: { secret: '不该进门铃' } },
      sidDirector,
    ));
    assert.equal(adapter.calls.send.length, 1);
    assert.ok(adapter.calls.send[0].wakeText.includes('q-poked'), adapter.calls.send[0].wakeText);
    assert.equal(adapter.calls.send[0].wakeText.includes('不该进门铃'), false, '门铃不搬 args 正文');
  }
  // ④ rotating：席位轮换中只落 pending（不敲铃）
  {
    const adapter = probeAdapter({ probe: 'idle' });
    const rig = await seatRig(t, { seats, adapter });
    const sidDirector = await rig.hold('director');
    await rig.hold('lead:x');
    const cur = seat(rig, 'lead:x');
    await writeSeat(rig.hubDir, 'lead:x', { ...cur, state: 'rotating' });
    queued.push(await rig.hub.seat.deliver({ toSeat: 'lead:x', op: 'dispatch', requestId: 'q-rotating' }, sidDirector));
    assert.equal(adapter.calls.send.length, 0, 'rotating 不敲铃');
  }

  assert.deepEqual(queued.map((r) => r.why), ['vacant', 'busy', 'poked', 'rotating']);
  for (const r of queued) {
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.phase, 'queued');
    for (const k of EXECUTED_KEYS) assert.equal(k in r, false, `queued 回执不该带 ${k}`);
  }
});

test('#478 判据9 弱成功：执行体只回 {ok:true} → REPLY_MALFORMED，不替它补 executed', async (t) => {
  const rig = await seatRig(t, {
    seats: [
      { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'lead:repo-a', parentSeat: 'director', acceptedOps: ['dispatch'] },
    ],
    executors: { dispatch: async () => ({ ok: true }) },
  });
  const sidDirector = await rig.hold('director');
  const sidLead = await rig.hold('lead:repo-a');
  await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'dispatch', requestId: 'req-weak' }, sidDirector);

  const out = await rig.hub.seat.accept({ requestId: 'req-weak' }, sidLead);
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(out.code, 'REPLY_MALFORMED');
  assert.equal(out.requestId, 'req-weak');
  for (const k of EXECUTED_KEYS) assert.equal(k in out, false, `弱成功不该补出 ${k}`);

  // 终态是 failed：重投拿同一份 MALFORMED 回执，不会变成 executed
  const again = await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'dispatch', requestId: 'req-weak' }, sidDirector);
  assert.equal(again.code, 'REPLY_MALFORMED');
});

test('#478 判据12 两进程并发投同一键 200 次 → 信箱 1 条、JSON 无损坏', async (t) => {
  const rig = await seatRig(t, {
    seats: [
      { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'lead:c', parentSeat: 'director', acceptedOps: ['dispatch'] },
    ],
  });
  const sidDirector = await rig.hold('director');
  const fixture = fileURLToPath(new URL('./fixtures/seat-deliver-child.mjs', import.meta.url));
  const env = {
    ...process.env,
    SEAT_FIX_HUB_DIR: rig.hubDir,
    SEAT_FIX_TO_SEAT: 'lead:c',
    SEAT_FIX_REQUEST_ID: 'req-race',
    SEAT_FIX_PRINCIPAL: sidDirector,
    SEAT_FIX_HOST: HOST,
    SEAT_FIX_COUNT: '100',
  };
  const [a, b] = await Promise.all([
    execFileAsync(process.execPath, [fixture], { env }),
    execFileAsync(process.execPath, [fixture], { env }),
  ]);
  assert.match(a.stdout, /req-race/);
  assert.match(b.stdout, /req-race/);

  const raw = readFileSync(join(rig.hubDir, 'mailboxes', `${encodeURIComponent('lead:c')}.json`), 'utf8');
  const mailbox = JSON.parse(raw);
  assert.deepEqual(Object.keys(mailbox.tickets), ['req-race'], '200 次并发投同一 requestId 只留 1 条工单');
  const ticket = mailbox.tickets['req-race'];
  assert.equal(ticket.requestId, 'req-race');
  assert.equal(ticket.from.seat, 'director');
  assert.equal(ticket.status, 'pending');
  assert.equal(ticket.receipt.phase, 'queued');
  assert.equal(ticket.receipt.why, 'vacant', 'lead:c 没 incumbent → 落 pending 等轮换（§三-1）');
});

test('#481 ① 轮换后旧 session + 旧 epoch 的票 → STALE_EPOCH（先判 epoch，不报身份不符）', async (t) => {
  const runs = [];
  const rig = await seatRig(t, {
    seats: [
      { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'lead:repo-a', parentSeat: 'director', acceptedOps: ['dispatch'] },
    ],
    executors: executorsOf(runs),
  });
  const sidDirector = await rig.hold('director');
  const sidLead = await rig.hold('lead:repo-a');
  const oldEpoch = seat(rig, 'director').epoch;

  const delivered = await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'dispatch', requestId: 'req-old-both' }, sidDirector);
  assert.equal(delivered.ok, true, JSON.stringify(delivered));

  // 轮换：换成新 session（epoch+1）—— 票的 session 与 epoch 同时过期
  const rotated = await rotateIncumbent(rig.hubDir, 'director', { host: HOST, sessionId: 'sid-director-new' });
  assert.equal(rotated.ok, true, JSON.stringify(rotated));
  assert.equal(seat(rig, 'director').epoch, oldEpoch + 1);

  const stale = await rig.hub.seat.accept({ requestId: 'req-old-both' }, sidLead);
  assert.equal(stale.ok, false, JSON.stringify(stale));
  assert.equal(stale.code, 'STALE_EPOCH');
  assert.equal(runs.length, 0, '被拒的工单一次都不该执行');
});

test('#481 ② 同 requestId 从另一席位投递被拒，不返回旧票回执', async (t) => {
  const runs = [];
  const rig = await seatRig(t, {
    seats: [
      { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'lead:repo-a', parentSeat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'worker', parentSeat: 'lead:repo-a', acceptedOps: ['dispatch'] },
    ],
    executors: executorsOf(runs),
  });
  const sidDirector = await rig.hold('director');
  const sidLead = await rig.hold('lead:repo-a');
  const sidWorker = await rig.hold('worker');

  // director 投一单并执行完（信箱里已有 executed 回执）
  await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'dispatch', traceId: 't', requestId: 'req-shared' }, sidDirector);
  const done = await rig.hub.seat.accept({ requestId: 'req-shared' }, sidLead);
  assert.equal(done.phase, 'executed', JSON.stringify(done));

  // worker 用同一 requestId 投给 lead:repo-a（上行 reply）：必须拒，拿不到别人那单的回执
  const hijack = await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'reply', requestId: 'req-shared' }, sidWorker);
  assert.equal(hijack.ok, false, JSON.stringify(hijack));
  assert.equal(hijack.code, 'SEAT_EDGE_DENIED');
  assert.equal(hijack.phase, undefined, '不返回旧票回执');

  // pending 态同样拒，且原票不受影响
  await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'dispatch', traceId: 't', requestId: 'req-pending' }, sidDirector);
  const hijack2 = await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'reply', requestId: 'req-pending' }, sidWorker);
  assert.equal(hijack2.code, 'SEAT_EDGE_DENIED');
  const leadDone = await rig.hub.seat.accept({ requestId: 'req-pending' }, sidLead);
  assert.equal(leadDone.phase, 'executed', JSON.stringify(leadDone));
  assert.equal(runs.length, 2);
});

test('#481 ③ running 票超 TTL 可重跑；TTL 内仍 busy', async (t) => {
  const runs = [];
  const rig = await seatRig(t, {
    seats: [
      { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'lead:repo-a', parentSeat: 'director', acceptedOps: ['dispatch'] },
    ],
    executors: executorsOf(runs),
  });
  const sidDirector = await rig.hold('director');
  const sidLead = await rig.hold('lead:repo-a');
  await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'dispatch', requestId: 'req-ttl' }, sidDirector);
  const base = rig.mailboxOf('lead:repo-a').tickets['req-ttl'];

  // TTL 内：仍回 queued busy，不重跑
  putTicket(rig.hubDir, 'lead:repo-a', { ...base, status: 'running', claimedAt: new Date(Date.now() - 60_000).toISOString() });
  const busy = await rig.hub.seat.accept({ requestId: 'req-ttl' }, sidLead);
  assert.equal(busy.ok, true, JSON.stringify(busy));
  assert.equal(busy.phase, 'queued');
  assert.equal(busy.why, 'busy');
  assert.equal(runs.length, 0);

  // 超 TTL：按过期回收，重新验信并执行
  putTicket(rig.hubDir, 'lead:repo-a', { ...base, status: 'running', claimedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
  const rerun = await rig.hub.seat.accept({ requestId: 'req-ttl' }, sidLead);
  assert.equal(rerun.ok, true, JSON.stringify(rerun));
  assert.equal(rerun.phase, 'executed');
  assert.equal(runs.length, 1);
  const settled = rig.mailboxOf('lead:repo-a').tickets['req-ttl'];
  assert.equal(settled.status, 'executed');
  assert.ok(Number.isFinite(Date.parse(settled.claimedAt)), `accept 置 running 时要记 claimedAt：${settled.claimedAt}`);
});

test('#482 seatOp register：parentSeat 必须存在且不成环（writeSeat 原语不做这层）', async (t) => {
  const dir = makeTmp(t);
  const ctx = { dir };
  const root = join(dir, '.Concerto', 'hub');

  const orphan = await seatOp({ seatOp: 'register', seat: 'lead:repo-a', parentSeat: 'nope' }, ctx);
  assert.equal(orphan.ok, false, JSON.stringify(orphan));
  assert.equal(orphan.data.code, 'SEAT_NOT_FOUND', JSON.stringify(orphan));
  assert.equal(readSeat(root, 'lead:repo-a'), null, '被拒的 register 不该落盘');

  const self = await seatOp({ seatOp: 'register', seat: 'director', parentSeat: 'director' }, ctx);
  assert.equal(self.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(self));
  assert.equal(readSeat(root, 'director'), null);

  const rootSeat = await seatOp({ seatOp: 'register', seat: 'director' }, ctx);
  assert.equal(rootSeat.ok, true, JSON.stringify(rootSeat));
  assert.equal(rootSeat.data.seat.parentSeat, null);
  assert.equal(rootSeat.data.seat.state, 'vacant');
  assert.equal(rootSeat.data.seat.epoch, 0);

  const child = await seatOp({ seatOp: 'register', seat: 'lead:repo-a', parentSeat: 'director', acceptedOps: ['dispatch'] }, ctx);
  assert.equal(child.ok, true, JSON.stringify(child));
  assert.equal(child.data.seat.parentSeat, 'director');
  assert.deepEqual(child.data.seat.acceptedOps, ['dispatch']);

  const dup = await seatOp({ seatOp: 'register', seat: 'lead:repo-a' }, ctx);
  assert.equal(dup.data.code, 'SEAT_EXISTS', JSON.stringify(dup));
  assert.equal(readSeat(root, 'lead:repo-a').parentSeat, 'director', 'SEAT_EXISTS 不该改写既有记录');

  const bad = await seatOp({ seatOp: 'register', seat: '../x' }, ctx);
  assert.equal(bad.data.code, 'SEAT_INVALID_NAME', JSON.stringify(bad));

  // 既有孤儿 x 指着 a，再 register a 时 parentSeat=x → 回边成环，拒
  await writeSeat(root, 'x', { parentSeat: 'a', host: HOST, workspace: null, incumbent: null, epoch: 0, state: 'vacant', acceptedOps: [] });
  const cycle = await seatOp({ seatOp: 'register', seat: 'a', parentSeat: 'x' }, ctx);
  assert.equal(cycle.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(cycle));
  assert.equal(readSeat(root, 'a'), null, '成环的 register 不该落盘');

  const listed = await seatOp({ seatOp: 'list' }, ctx);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.data.bySeat.map((s) => s.seat), ['director', 'lead:repo-a', 'x']);
  assert.equal(listed.data.total, 3);
  assert.equal(listed.data.orphan, 1, 'x 的父席位 a 不存在应标孤儿');
  assert.match(listed.text, /x · vacant/);
});

test('#482 seatOp reassign/rotate：actor 透传（省了 actor = 任何会话都能篡位）', async (t) => {
  const dir = makeTmp(t);
  const ctx = { dir };
  const root = join(dir, '.Concerto', 'hub');
  for (const s of [
    { seat: 'director' },
    { seat: 'lead:repo-a', parentSeat: 'director' },
    { seat: 'lead:repo-b', parentSeat: 'director' },
  ]) assert.equal((await seatOp({ seatOp: 'register', ...s }, ctx)).ok, true, JSON.stringify(s));
  // 本地直调（无 actor）占位：等价人类 CLI 路径
  assert.equal((await seatOp({ seatOp: 'reassign', seat: 'director', host: HOST, sessionId: 'sid-director' }, ctx)).ok, true);
  assert.equal((await seatOp({ seatOp: 'reassign', seat: 'lead:repo-a', host: HOST, sessionId: 'sid-lead' }, ctx)).ok, true);

  // ① 有会话、没带席位 → 拒（fail-closed，不会因为「没席位」变成人人可篡位）
  const usurp = await seatOp({ seatOp: 'reassign', seat: 'lead:repo-b', host: HOST, sessionId: 'sid-evil' },
    { dir, host: HOST, agent: { id: 'sid-director' } });
  assert.equal(usurp.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(usurp));
  assert.equal(readSeat(root, 'lead:repo-b').incumbent, null, '被拒的 reassign 不该改 incumbent');

  // ② 席位自称 director，但会话不是 director 的 incumbent → 拒
  const wrongSession = await seatOp({ seatOp: 'reassign', seat: 'lead:repo-b', host: HOST, sessionId: 'sid-evil' },
    { dir, host: HOST, seatId: 'director', agent: { id: 'sid-lead' } });
  assert.equal(wrongSession.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(wrongSession));

  // ③ 席位与会话都真，但不是目标席位的父席位（兄弟席位）→ 拒
  const wrongSeat = await seatOp({ seatOp: 'reassign', seat: 'lead:repo-b', host: HOST, sessionId: 'sid-evil' },
    { dir, host: HOST, seatId: 'lead:repo-a', agent: { id: 'sid-lead' } });
  assert.equal(wrongSeat.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(wrongSeat));

  // ④ 父席位当前 incumbent → 放行
  const ok = await seatOp({ seatOp: 'reassign', seat: 'lead:repo-b', host: HOST, sessionId: 'sid-b' },
    { dir, host: HOST, seatId: 'director', agent: { id: 'sid-director' } });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(readSeat(root, 'lead:repo-b').incumbent.sessionId, 'sid-b');

  // ⑤ rotate 同样收口：任意会话（没带席位）→ 拒
  const rotDenied = await seatOp({ seatOp: 'rotate', seat: 'director', host: HOST, sessionId: 'sid-evil' },
    { dir, host: HOST, agent: { id: 'sid-lead' } });
  assert.equal(rotDenied.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(rotDenied));
  assert.equal(readSeat(root, 'director').incumbent.sessionId, 'sid-director');

  // ⑥ 该席位自己的 incumbent 可自轮换（只换 incumbent，state 不变）
  const selfRot = await seatOp({ seatOp: 'rotate', seat: 'director', host: HOST, sessionId: 'sid-director-2' },
    { dir, host: HOST, seatId: 'director', agent: { id: 'sid-director' } });
  assert.equal(selfRot.ok, true, JSON.stringify(selfRot));
  assert.equal(readSeat(root, 'director').incumbent.sessionId, 'sid-director-2');
  assert.equal(readSeat(root, 'director').state, 'active');

  // ⑦ 本地直调（无 actor）可 rotate
  const cliRot = await seatOp({ seatOp: 'rotate', seat: 'director', host: HOST, sessionId: 'sid-director-3' }, { dir, host: HOST });
  assert.equal(cliRot.ok, true, JSON.stringify(cliRot));
  assert.equal(readSeat(root, 'director').incumbent.sessionId, 'sid-director-3');

  // ⑧ 带 actor 但席位不存在 → SEAT_NOT_FOUND
  const missing = await seatOp({ seatOp: 'rotate', seat: 'nope', host: HOST, sessionId: 'sid-x' },
    { dir, host: HOST, seatId: 'director', agent: { id: 'sid-director-3' } });
  assert.equal(missing.data.code, 'SEAT_NOT_FOUND', JSON.stringify(missing));
});

test('#482 capabilities.seats 视图：total/vacant/rotating/orphan/bySeat 现算', async (t) => {
  const dir = makeTmp(t);
  const empty = { total: 0, vacant: 0, rotating: 0, orphan: 0, bySeat: [] };
  assert.deepEqual(seatsView(dir), empty);
  assert.deepEqual(seatsView(''), empty);
  await seatOp({ seatOp: 'register', seat: 'director' }, { dir });
  await seatOp({ seatOp: 'register', seat: 'lead', parentSeat: 'director', acceptedOps: ['dispatch'] }, { dir });
  const view = seatsView(dir);
  assert.equal(view.total, 2);
  assert.equal(view.vacant, 2);
  assert.equal(view.rotating, 0);
  assert.equal(view.orphan, 0);
  assert.deepEqual(view.bySeat.map((s) => [s.seat, s.parentSeat, s.state]),
    [['director', null, 'vacant'], ['lead', 'director', 'vacant']]);
  assert.equal(view.bySeat[0].incumbent, null);
});

test('#482 相关号：带 requestId + seatId 时 ledgerTxn.key = `${requestId}:${seatId}`，否则随机', async () => {
  const seen = [];
  const reg = createOpRegistry();
  reg.register('issues', async (_args, ctx) => {
    seen.push({ key: ctx.ledgerTxn.key, requestId: ctx.requestId, traceId: ctx.traceId });
    return { ok: true, text: 'ok' };
  });
  const first = await reg.run('issues', {}, { requestId: 'req-9', seatId: 'lead:repo-a', traceId: 'trace-9' });
  assert.equal(first.ok, true, JSON.stringify(first));
  await reg.run('issues', {}, { requestId: 'req-9', seatId: 'lead:b' });
  await reg.run('issues', {}, {});
  await reg.run('issues', {}, {});
  assert.equal(seen[0].key, 'req-9:lead:repo-a');
  assert.equal(seen[0].requestId, 'req-9');
  assert.equal(seen[0].traceId, 'trace-9');
  assert.equal(seen[1].key, 'req-9:lead:b', '同 requestId 扇出到不同席位 → key 不同');
  assert.equal(seen[1].requestId, 'req-9', '入站 requestId 原样复用（不 randomUUID）');
  assert.ok(String(seen[1].traceId).length > 0);
  assert.notEqual(seen[2].key, seen[3].key, '无 requestId 的本地直调不共用确定性 key');
  assert.ok(!seen[2].key.includes(seen[2].requestId), '无 requestId 时 key 不从 requestId 派生');
});

test('#482 认不出身份的调用方一律拒（缺身份 ≠ 本地直调）', async (t) => {
  const dir = makeTmp(t);
  const root = join(dir, '.Concerto', 'hub');
  assert.equal((await seatOp({ seatOp: 'register', seat: 'director' }, { dir })).ok, true);
  assert.equal((await seatOp({ seatOp: 'register', seat: 'lead', parentSeat: 'director' }, { dir })).ok, true);
  assert.equal((await seatOp({ seatOp: 'reassign', seat: 'director', host: HOST, sessionId: 'sid-director' }, { dir })).ok, true);
  assert.equal((await seatOp({ seatOp: 'reassign', seat: 'lead', host: HOST, sessionId: 'sid-lead' }, { dir })).ok, true);

  // 外部 principal：认得出是谁（principal），但没带席位 → 照样按父席位闸拒（不再落进「本地直调」免 actor）
  const external = { dir, host: HOST, exec: { agent: { name: 'external-claude' } } };
  const extReassign = await seatOp({ seatOp: 'reassign', seat: 'lead', host: HOST, sessionId: 'sid-evil' }, external);
  assert.equal(extReassign.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(extReassign));
  const extRotate = await seatOp({ seatOp: 'rotate', seat: 'director', host: HOST, sessionId: 'sid-evil' }, external);
  assert.equal(extRotate.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(extRotate));

  // 无 principal 的 headless（exec:{}）与 agent 无 id 无 name：有调用方痕迹却认不出身份 → SEAT_IDENTITY_UNKNOWN
  const unknown = [
    { dir, host: HOST, exec: {} },
    { dir, host: HOST, agent: {} },
  ];
  for (const ctx of unknown) {
    const reassign = await seatOp({ seatOp: 'reassign', seat: 'lead', host: HOST, sessionId: 'sid-evil' }, ctx);
    assert.equal(reassign.ok, false, JSON.stringify(reassign));
    assert.equal(reassign.data.code, 'SEAT_IDENTITY_UNKNOWN', JSON.stringify(reassign));
    const rotate = await seatOp({ seatOp: 'rotate', seat: 'director', host: HOST, sessionId: 'sid-evil' }, ctx);
    assert.equal(rotate.data.code, 'SEAT_IDENTITY_UNKNOWN', JSON.stringify(rotate));
    const register = await seatOp({ seatOp: 'register', seat: 'new-seat' }, ctx);
    assert.equal(register.data.code, 'SEAT_IDENTITY_UNKNOWN', JSON.stringify(register));
    const vacate = await seatOp({ seatOp: 'vacate', seat: 'lead' }, ctx);
    assert.equal(vacate.data.code, 'SEAT_IDENTITY_UNKNOWN', JSON.stringify(vacate));
  }
  assert.equal(readSeat(root, 'lead').incumbent.sessionId, 'sid-lead', '被拒的调用不该改 incumbent');
  assert.equal(readSeat(root, 'director').incumbent.sessionId, 'sid-director');
  assert.equal(readSeat(root, 'new-seat'), null, '被拒的 register 不该落盘');

  // 认得身份（有 sessionId）就带 actor 走父席位校验，而不是回落成免 actor
  const known = { dir, host: HOST, agent: { id: 'sid-lead' } };
  const denied = await seatOp({ seatOp: 'reassign', seat: 'lead', host: HOST, sessionId: 'sid-evil' }, known);
  assert.equal(denied.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(denied));
});

test('#482 register/vacate 的 actor 闸：只有父席位当前 incumbent 或本地直调', async (t) => {
  const dir = makeTmp(t);
  const root = join(dir, '.Concerto', 'hub');
  const local = { dir, host: HOST };
  assert.equal((await seatOp({ seatOp: 'register', seat: 'director' }, local)).ok, true);
  const directorActor = { dir, host: HOST, seatId: 'director', agent: { id: 'sid-director' } };
  const stranger = { dir, host: HOST, seatId: 'lead', agent: { id: 'sid-stranger' } };

  // 根席位没有父 incumbent → 带 actor 的 register 一律拒
  const rootDenied = await seatOp({ seatOp: 'register', seat: 'other-root' }, directorActor);
  assert.equal(rootDenied.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(rootDenied));
  assert.equal(readSeat(root, 'other-root'), null);

  // 父席位 vacant（无 incumbent）→ 带 actor 的 register 也拒
  const vacantParent = await seatOp({ seatOp: 'register', seat: 'lead', parentSeat: 'director' }, directorActor);
  assert.equal(vacantParent.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(vacantParent));

  assert.equal((await seatOp({ seatOp: 'reassign', seat: 'director', host: HOST, sessionId: 'sid-director' }, local)).ok, true);
  // 父席位当前 incumbent → 可 register 子席位
  const allowed = await seatOp({ seatOp: 'register', seat: 'lead', parentSeat: 'director' }, directorActor);
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(readSeat(root, 'lead').parentSeat, 'director');
  // 别的席位 incumbent → 拒
  const strangerDenied = await seatOp({ seatOp: 'register', seat: 'lead2', parentSeat: 'director' }, stranger);
  assert.equal(strangerDenied.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(strangerDenied));
  assert.equal(readSeat(root, 'lead2'), null);

  // vacate：陌生会话被拒、父 incumbent 放行、本地直调放行
  const vacateDenied = await seatOp({ seatOp: 'vacate', seat: 'lead' }, stranger);
  assert.equal(vacateDenied.data.code, 'SEAT_EDGE_DENIED', JSON.stringify(vacateDenied));
  assert.equal(readSeat(root, 'lead').state, 'vacant');
  assert.equal(readSeat(root, 'lead').epoch, 0, '被拒的 vacate 不该 +epoch');
  const vacateOk = await seatOp({ seatOp: 'vacate', seat: 'lead' }, directorActor);
  assert.equal(vacateOk.ok, true, JSON.stringify(vacateOk));
  assert.equal(readSeat(root, 'lead').epoch, 1);
  const vacateLocal = await seatOp({ seatOp: 'vacate', seat: 'lead' }, local);
  assert.equal(vacateLocal.ok, true, JSON.stringify(vacateLocal));
  assert.equal(readSeat(root, 'lead').epoch, 2);
});

test('#482 并发 register 同席：读改写同一把锁，只有一个成功、另一个 SEAT_EXISTS', async (t) => {
  const dir = makeTmp(t);
  const root = join(dir, '.Concerto', 'hub');
  const ctx = { dir };
  const [a, b] = await Promise.all([
    seatOp({ seatOp: 'register', seat: 'director', acceptedOps: ['dispatch'] }, ctx),
    seatOp({ seatOp: 'register', seat: 'director', acceptedOps: ['set'] }, ctx),
  ]);
  assert.equal([a, b].filter((r) => r.ok).length, 1, JSON.stringify([a, b]));
  const loser = [a, b].find((r) => !r.ok);
  assert.equal(loser.data.code, 'SEAT_EXISTS', JSON.stringify(loser));
  assert.equal(readSeat(root, 'director').parentSeat, null);
});

test('#482 acceptedOps 传非数组：拒（不静默清空既有值）', async (t) => {
  const dir = makeTmp(t);
  const root = join(dir, '.Concerto', 'hub');
  const ctx = { dir, host: HOST };
  const regBad = await seatOp({ seatOp: 'register', seat: 'director', acceptedOps: 'dispatch' }, ctx);
  assert.equal(regBad.data.code, 'SEAT_BAD_ARGS', JSON.stringify(regBad));
  assert.equal(readSeat(root, 'director'), null);
  assert.equal((await seatOp({ seatOp: 'register', seat: 'director', acceptedOps: ['dispatch', 'reply'] }, ctx)).ok, true);
  assert.equal((await seatOp({ seatOp: 'reassign', seat: 'director', host: HOST, sessionId: 'sid-1' }, ctx)).ok, true);
  const bad = await seatOp({ seatOp: 'reassign', seat: 'director', host: HOST, sessionId: 'sid-2', acceptedOps: 'set' }, ctx);
  assert.equal(bad.data.code, 'SEAT_BAD_ARGS', JSON.stringify(bad));
  assert.deepEqual(readSeat(root, 'director').acceptedOps, ['dispatch', 'reply'], '既有的 acceptedOps 不该被清空');
  assert.equal(readSeat(root, 'director').incumbent.sessionId, 'sid-1', '被拒的 reassign 不该换 incumbent');
});

test('#483 经 seatExecutors 真链路：requestId+seatId 派生出 ledgerTxn.key `${requestId}:${seat}`', async (t) => {
  const seen = [];
  const reg = createOpRegistry();
  reg.register('issues', async (_args, ctx) => {
    seen.push({ key: ctx.ledgerTxn?.key, requestId: ctx.requestId, traceId: ctx.traceId, seatId: ctx.seatId });
    return { ok: true, text: 'ok' };
  });
  const rig = await seatRig(t, {
    seats: [
      { seat: 'director', acceptedOps: ['issues'] },
      { seat: 'lead:repo-a', parentSeat: 'director', acceptedOps: ['issues'] },
    ],
    executors: (ws) => seatExecutors(ws, { opRegistry: reg }),
  });
  const sidDirector = await rig.hold('director');
  const sidLead = await rig.hold('lead:repo-a');
  const sent = await rig.hub.seat.deliver({ toSeat: 'lead:repo-a', op: 'issues', requestId: 'req-483', traceId: 'trace-483' }, sidDirector);
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const rec = await rig.hub.seat.accept({ requestId: 'req-483' }, sidLead);
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(rec.phase, 'executed', JSON.stringify(rec));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].key, 'req-483:lead:repo-a');
  assert.equal(seen[0].requestId, 'req-483');
  assert.equal(seen[0].traceId, 'trace-483');
  assert.equal(seen[0].seatId, 'lead:repo-a');
});

test('#483 hostOnly 转投递走 hub.seat.deliver：toSeat 由调用方指定、信封 from 由 hub 盖章', async (t) => {
  const host = hostname();
  const rig = await seatRig(t, {
    host,
    nestedHub: true,
    seats: [
      { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'lead:repo-a', parentSeat: 'director', acceptedOps: ['dispatch'] },
      { seat: 'lead:b', parentSeat: 'director', acceptedOps: ['dispatch'] },
    ],
  });
  const sidDirector = await rig.hold('director');
  await rig.hold('lead:repo-a');
  const run = createHeadlessRun(rig.ws);
  const out = await run({
    name: 'dispatch',
    args: { toSeat: 'lead:b', id: '9', title: 't', body: '## 怎么做\n1. x' },
    work: rig.ws,
    principal: sidDirector,
    requestId: 'req-deliver-1',
    traceId: 'trace-deliver-1',
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.data.phase, 'queued', JSON.stringify(out.data));
  assert.equal(out.data.toSeat, 'lead:b', 'to 由调用方指定，不取第一个边允许的席位');
  const ticket = rig.mailboxOf('lead:b').tickets['req-deliver-1'];
  assert.equal(ticket.from.seat, 'director');
  assert.equal(ticket.from.session, sidDirector);
  assert.equal(ticket.ledgerTxnKey, 'req-deliver-1:lead:b');
  const other = join(rig.hubDir, 'mailboxes', `${encodeURIComponent('lead:repo-a')}.json`);
  assert.equal(existsSync(other) ? rig.mailboxOf('lead:repo-a').tickets?.['req-deliver-1'] : undefined, undefined, '别的席位信箱不该出现这张票');

  const noPrincipal = await run({ name: 'dispatch', args: { toSeat: 'lead:b' }, work: rig.ws, requestId: 'req-no-p' });
  assert.equal(noPrincipal.ok, false, JSON.stringify(noPrincipal));
  assert.equal(noPrincipal.data.code, 'SEAT_DELIVERY_UNAVAILABLE', JSON.stringify(noPrincipal));

  const noSeat = await run({ name: 'dispatch', args: { id: '9' }, work: rig.ws, principal: sidDirector, requestId: 'req-leave-local' });
  assert.equal(noSeat.ok, false, '没给 toSeat 的 hostOnly 直调不走投递');
  assert.equal(rig.mailboxOf('lead:b').tickets?.['req-leave-local'], undefined);
});

test('#483 审校修复：转投递的临时 hub 带 adapters（poke 真触发）；seatExecutors 过 PATH_ARGS 白名单', async (t) => {
  const host = hostname();
  const rig = await seatRig(t, {
    host,
    nestedHub: true,
    seats: [
      { seat: 'director', acceptedOps: ['dispatch', 'reply'] },
      { seat: 'lead:b', parentSeat: 'director', acceptedOps: ['dispatch'] },
    ],
  });
  const sidDirector = await rig.hold('director');
  await rig.hold('lead:b');
  const adapter = probeAdapter();
  const run = createHeadlessRun(rig.ws, { seatAdapters: { fake: adapter } });
  const out = await run({
    name: 'dispatch',
    args: { toSeat: 'lead:b', id: '9', title: 't', body: '## 怎么做\n1. x' },
    work: rig.ws,
    principal: sidDirector,
    requestId: 'req-poke-483',
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.data.why, 'poked', '临时 hub 必须带 adapters，否则 seatDeliveryWhy 恒 vacant、poke 不触发');
  assert.equal(adapter.calls.send.length, 1, 'poke 应经 adapter.send 真发一次');

  // tools/list：hostOnly op 的 schema 公开转投递入口
  const dispatchSpec = opsToolSpecs().find((s) => s.name === 'dispatch');
  for (const key of ['toSeat', 'requestId', 'traceId']) {
    assert.ok(dispatchSpec.inputSchema.properties[key], `dispatch schema 缺 ${key}`);
  }

  // seatExecutors 与 lib/index.js 的 seatExecutorsFor 同口径：路径类入参过白名单、越界不进 op
  const reg = createOpRegistry();
  let called = 0;
  reg.register('authorize', async () => { called += 1; return { ok: false, text: 'without code' }; });
  const ex = seatExecutors(rig.ws, { opRegistry: reg });
  const denied = await ex.authorize({ op: 'authorize', args: { dir: join(rig.dir, 'outside') }, ticket: { requestId: 'r1', traceId: 't1' } });
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.equal(denied.code, 'WORKSPACE_NOT_ALLOWED', JSON.stringify(denied));
  assert.equal(called, 0, '越界的路径不应进入 opRegistry');
  const inside = await ex.authorize({ op: 'authorize', args: { dir: join(rig.ws, 'sub') }, ticket: { requestId: 'r2', traceId: 't2' } });
  assert.equal(inside.ok, false, JSON.stringify(inside));
  assert.equal(inside.code, 'OP_FAILED', '无错误码的失败不该兜底成 HOST_DEPS_MISSING');
  assert.equal(called, 1);
});

test('#483 MCP stdio callTool 带 principal；headlessRunContext 增 origin/path/traceId', async () => {
  assert.deepEqual(headlessRunContext('/w', 'alice'), { dir: '/w', exec: { agent: { name: 'alice' } } });
  assert.deepEqual(headlessRunContext('/w'), { dir: '/w', exec: {} });
  const withExtra = headlessRunContext('/w', 'alice', { origin: 'director', path: ['director'], traceId: 'trace-1' });
  assert.equal(withExtra.traceId, 'trace-1');
  assert.equal(withExtra.origin, 'director');
  assert.deepEqual(withExtra.path, ['director']);
  assert.equal(withExtra.exec.agent.id, undefined, '仍然不给 exec.agent.id');

  const calls = [];
  const server = createMcpServer({
    run: async (call) => { calls.push(call); return { ok: true, text: 'ok' }; },
    root: '/w',
    principal: 'sid-director',
  });
  const res = await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'dispatch', arguments: { id: '9', toSeat: 'lead:repo-a' } },
  });
  assert.equal(res?.result?.isError, undefined, JSON.stringify(res));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].principal, 'sid-director');
  assert.equal(calls[0].work, '/w');
});
