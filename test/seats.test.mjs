// #477 A3a 席位存储与树边判定：纯函数 + 存储层（不接线）机器判据。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SEAT_RE, seatPath, readSeat, writeSeat, listSeats,
  vacateSeat, reassignIncumbent, rotateIncumbent,
  seatEdgeAllows, isReentrant, pathPush, deriveLedgerTxnKey,
} from '../lib/concerto-seats.js';

function mkTmp() {
  return mkdtempSync(join(tmpdir(), 'seats-test-'));
}

const director = {
  seat: 'director', parentSeat: null, host: 'win-A', workspace: null,
  incumbent: null, epoch: 0, state: 'vacant', acceptedOps: ['dispatch', 'reply'],
};
const lead = {
  seat: 'lead:repo-a', parentSeat: 'director', host: 'win-A', workspace: ['D:/repo/a', 'D:/repo/b'],
  incumbent: null, epoch: 0, state: 'vacant', acceptedOps: ['dispatch'],
};
const worker = {
  seat: 'worker', parentSeat: 'lead:repo-a', host: 'win-A', workspace: 'D:/repo/a',
  incumbent: null, epoch: 0, state: 'vacant', acceptedOps: ['dispatch', 'set'],
};
const peer = {
  seat: 'peer', parentSeat: 'director', host: 'win-A', workspace: null,
  incumbent: null, epoch: 0, state: 'vacant', acceptedOps: ['dispatch'],
};
async function seed(dir) {
  for (const s of [director, lead, worker, peer]) await writeSeat(dir, s.seat, s);
}

test('§三-4：seat 名带 ../ 一律拒且不落盘', async () => {
  const dir = mkTmp();
  try {
    assert.equal(SEAT_RE.test('../x'), false);
    assert.throws(() => seatPath(dir, '../escape'), (e) => e.code === 'SEAT_INVALID_NAME');
    assert.throws(() => seatPath(dir, 'a/b'), (e) => e.code === 'SEAT_INVALID_NAME');
    await assert.rejects(writeSeat(dir, '../escape', director), (e) => e.code === 'SEAT_INVALID_NAME');
    assert.equal(existsSync(join(dir, 'seats')), false, '拒了就不许建 seats/ 落盘');
    assert.equal(existsSync(join(dir, 'escape.json')), false);
    assert.deepEqual(listSeats(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('§五-2：树边四拒（反向派活 / 跨级派活 / op ∉ acceptedOps / toSeat 不存在）', () => {
  // 反向派活：子→父方向，父席位只收回执类 op，派活 op 落不到 acceptedOps
  const parent = { ...director, acceptedOps: ['reply'] };
  assert.equal(seatEdgeAllows(lead, parent, 'dispatch'), false);
  // 跨级派活：director 直接派给孙席位 worker（worker.parentSeat 是 lead:repo-a）
  assert.equal(seatEdgeAllows(director, worker, 'dispatch'), false);
  // op ∉ acceptedOps：下行边成立但 op 不在收方清单
  assert.equal(seatEdgeAllows(director, lead, 'nope'), false);
  // toSeat 不存在
  assert.equal(seatEdgeAllows(director, null, 'dispatch'), false);
  assert.equal(seatEdgeAllows(director, undefined, 'dispatch'), false);

  // 正向：下行派活 + 上行回执都放行
  assert.equal(seatEdgeAllows(director, lead, 'dispatch'), true);
  assert.equal(seatEdgeAllows(lead, director, 'reply'), true);
  // 旁系（同父兄弟）之间无边
  assert.equal(seatEdgeAllows(lead, peer, 'dispatch'), false);
});

test('§五-3：单射——同一 (host,sessionId) 再占第二个席位 → SEAT_ALREADY_HELD；vacate 后可占', async () => {
  const dir = mkTmp();
  try {
    await seed(dir);
    const a = await reassignIncumbent(dir, 'worker', { host: 'win-A', sessionId: 'S1' });
    assert.equal(a.ok, true);
    const b = await reassignIncumbent(dir, 'peer', { host: 'win-A', sessionId: 'S1' });
    assert.equal(b.ok, false);
    assert.equal(b.code, 'SEAT_ALREADY_HELD');
    assert.equal(readSeat(dir, 'peer').incumbent, null, '拒了不改盘');

    const v = await vacateSeat(dir, 'worker');
    assert.equal(v.ok, true);
    assert.equal(readSeat(dir, 'worker').incumbent, null);
    assert.equal(readSeat(dir, 'worker').state, 'vacant');

    const c = await reassignIncumbent(dir, 'peer', { host: 'win-A', sessionId: 'S1' });
    assert.equal(c.ok, true, 'vacate 后可占');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('§五-4：管理面收口——子席位改自己 parentSeat/acceptedOps 拒；父席位 incumbent 改通过', async () => {
  const dir = mkTmp();
  try {
    await seed(dir);
    await reassignIncumbent(dir, 'director', { host: 'win-A', sessionId: 'S1' });
    await reassignIncumbent(dir, 'lead:repo-a', { host: 'win-A', sessionId: 'S2' });
    const w = await reassignIncumbent(dir, 'worker', { host: 'win-A', sessionId: 'S3' });
    assert.equal(w.ok, true);

    // 子席位（worker 自己的 incumbent）改自己 → 拒
    const self = { seat: 'worker', host: 'win-A', sessionId: 'S3' };
    const denied = await reassignIncumbent(dir, 'worker', {
      host: 'win-A', sessionId: 'S3', parentSeat: 'director', acceptedOps: ['set'], actor: self,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'SEAT_EDGE_DENIED');
    assert.equal(readSeat(dir, 'worker').parentSeat, 'lead:repo-a', '拒了不动 parentSeat');
    assert.deepEqual(readSeat(dir, 'worker').acceptedOps, ['dispatch', 'set']);

    // rotate 禁改 parentSeat/acceptedOps
    const rotDenied = await rotateIncumbent(dir, 'worker', {
      host: 'win-A', sessionId: 'S4', parentSeat: 'director',
    });
    assert.equal(rotDenied.ok, false);
    assert.equal(rotDenied.code, 'SEAT_EDGE_DENIED');

    // 父席位（lead）的 incumbent 改 → 通过
    const parentActor = { seat: 'lead:repo-a', host: 'win-A', sessionId: 'S2' };
    const ok = await reassignIncumbent(dir, 'worker', {
      host: 'win-A', sessionId: 'S3', parentSeat: 'director', acceptedOps: ['set'], actor: parentActor,
    });
    assert.equal(ok.ok, true);
    assert.equal(readSeat(dir, 'worker').parentSeat, 'director');
    assert.deepEqual(readSeat(dir, 'worker').acceptedOps, ['set']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('§五-5：incumbent 字段齐备 host/sessionId/since/prov，epoch 单调递增', async () => {
  const dir = mkTmp();
  try {
    await seed(dir);
    const r1 = await reassignIncumbent(dir, 'director', { host: 'win-A', sessionId: 'S1' });
    assert.equal(r1.ok, true);
    const seat1 = readSeat(dir, 'director');
    assert.equal(seat1.host, 'win-A');
    assert.equal(seat1.incumbent.host, 'win-A');
    assert.equal(seat1.incumbent.sessionId, 'S1');
    assert.ok(!Number.isNaN(Date.parse(seat1.incumbent.since)), 'since 是 ISO 时间');
    assert.equal(seat1.incumbent.prov, 'reassign');
    assert.equal(seat1.epoch, 1);

    const r2 = await rotateIncumbent(dir, 'director', { host: 'win-A', sessionId: 'S2' });
    assert.equal(r2.ok, true);
    const seat2 = readSeat(dir, 'director');
    assert.equal(seat2.incumbent.sessionId, 'S2');
    assert.equal(seat2.incumbent.prov, 'rotate');
    assert.equal(seat2.epoch, 2);
    assert.equal(seat2.parentSeat, null, 'rotate 不许碰 parentSeat');
    assert.deepEqual(seat2.acceptedOps, director.acceptedOps);

    const v = await vacateSeat(dir, 'worker');
    assert.equal(v.ok, true);
    assert.equal(readSeat(dir, 'worker').epoch, 1, 'vacate 也让 epoch +1');
    assert.equal(readSeat(dir, 'worker').incumbent, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('§五-6：deriveLedgerTxnKey 确定性、非随机（禁 randomUUID）', () => {
  const k1 = deriveLedgerTxnKey('req-1', 'lead:repo-a');
  const k2 = deriveLedgerTxnKey('req-1', 'lead:repo-a');
  assert.equal(k1, 'req-1:lead:repo-a');
  assert.equal(k1, k2);
  assert.ok(!/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(k1), '不是 UUID');
  assert.notEqual(deriveLedgerTxnKey('req-2', 'lead:repo-a'), k1);
  assert.throws(() => deriveLedgerTxnKey('', 'lead:repo-a'), TypeError);
  assert.throws(() => deriveLedgerTxnKey('req-1', ''), TypeError);
});

test('§五-7：REENTRY——两跳环拒且带完整 path；直线 5 跳全过；同席不同 requestId 不误杀', () => {
  // 两跳环：director → lead → director
  const chain = pathPush(pathPush([], 'director'), 'lead');
  assert.equal(isReentrant(chain, 'director', 'r-2'), true, '该席位已在 path 里出现 → REENTRY');
  assert.deepEqual(pathPush(chain, 'director'), ['director', 'lead', 'director'], '拒时带完整环路径');
  assert.deepEqual(chain, ['director', 'lead'], 'pathPush 不改入参');

  // 直线 5 跳全成功
  let path = [];
  for (let i = 1; i <= 5; i += 1) {
    const seat = `s${i}`;
    assert.equal(isReentrant(path, seat, `r${i}`), false);
    path = pathPush(path, seat);
  }
  assert.equal(path.length, 5);

  // 同席不同 requestId 不误杀（独立调用，不在环上）
  const base = pathPush([], 'director');
  assert.equal(isReentrant(base, 'lead:repo-a', 'r-a'), false);
  assert.equal(isReentrant(base, 'lead:repo-a', 'r-b'), false);
  // 同一 requestId 在飞登记已存在 → REENTRY
  assert.equal(isReentrant([{ seat: 'lead:repo-a', requestId: 'r-a' }], 'worker', 'r-a'), true);
  assert.equal(isReentrant([{ seat: 'lead:repo-a', requestId: 'r-a' }], 'worker', 'r-b'), false);
});

test('§五-11：workspace 数组/null 读侧字段不丢', async () => {
  const dir = mkTmp();
  try {
    await seed(dir);
    assert.deepEqual(readSeat(dir, 'lead:repo-a').workspace, ['D:/repo/a', 'D:/repo/b']);
    assert.equal(readSeat(dir, 'director').workspace, null);
    assert.equal(readSeat(dir, 'worker').workspace, 'D:/repo/a');
    const map = new Map(listSeats(dir).map((s) => [s.seat, s]));
    assert.deepEqual(map.get('lead:repo-a').workspace, ['D:/repo/a', 'D:/repo/b']);
    assert.equal(map.get('director').workspace, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('§三-8：orphan 读侧标出；vacate 有子席位 → SEAT_HAS_CHILDREN', async () => {
  const dir = mkTmp();
  try {
    await seed(dir);
    assert.equal(listSeats(dir).find((s) => s.seat === 'lead:repo-a').orphan, false);
    assert.equal(listSeats(dir).find((s) => s.seat === 'director').orphan, false);

    await writeSeat(dir, 'ghost-child', {
      seat: 'ghost-child', parentSeat: 'ghost', host: 'win-A', workspace: null,
      incumbent: null, epoch: 0, state: 'vacant', acceptedOps: ['dispatch'],
    });
    const ghosts = listSeats(dir).filter((s) => s.orphan);
    assert.deepEqual(ghosts.map((s) => s.seat), ['ghost-child']);
    assert.equal(readSeat(dir, 'ghost-child').orphan, undefined, 'orphan 是读侧派生，不落盘');

    const denied = await vacateSeat(dir, 'director');
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'SEAT_HAS_CHILDREN');

    const ok = await vacateSeat(dir, 'worker');
    assert.equal(ok.ok, true, '叶子席位可 vacate');
    assert.ok(readdirSync(join(dir, 'seats')).includes('worker.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
