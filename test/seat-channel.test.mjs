import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHub } from '../lib/concerto-hub.js';
import { readSeat, reassignIncumbent, rotateIncumbent, writeSeat } from '../lib/concerto-seats.js';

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
async function seatRig(t, { seats, adapter = probeAdapter(), executors = {} } = {}) {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const hubDir = join(dir, 'hub');
  const hub = createHub({ dir: hubDir, workspaces: [ws], adapters: { fake: adapter }, host: HOST, seatExecutors: executors });
  for (const s of seats) {
    await writeSeat(hubDir, s.seat, {
      parentSeat: s.parentSeat ?? null,
      host: HOST,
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
    const res = await reassignIncumbent(hubDir, seat, { host: HOST, sessionId: sid });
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
