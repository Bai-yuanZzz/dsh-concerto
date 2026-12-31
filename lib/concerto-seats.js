/**
 * concerto / concerto-seats —— 席位（树的节点）存储与树边判定（#477，A3a）。
 *
 * 设计准绳：`docs/design/a3-engine-reverse.md`（§2.3 席位字段 + 七条不变量、§2.4 三条硬锁、
 * §2.5 三层派生与环检测、§2.7 多进程写纪律）。本模块只交**存储层与纯函数**，不接线：
 * `concerto-hub.js` / `mcp.js` / `ops.js` / `index.js` / `tools-introspect.js` / `concerto-roles.js` 一行不动。
 *
 * 落盘：`<dir>/seats/<seat>.json` 单席一份（写走 `writeFileAtomic`），读改写套 `<dir>/seats.lock`
 * （`withFileLock`，复用 `lib/fs-lock.js`）。读侧遇到半截 JSON 按「未完成，下个 tick 再看」返回 null，
 * 不删、不判失败（§三-10）。
 *
 * 纯函数（无 IO）：`seatEdgeAllows(fromSeat, toSeat, op)`、`isReentrant(path, seat, requestId)`、
 * `pathPush(path, seat)`、`deriveLedgerTxnKey(requestId, seatId)`。
 *
 * 目录/树：树边只挂席位名，**永不写会话 id 当父**（§2.3 不变量 2）；`incumbent` 只是当前占位者。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { withFileLock, writeFileAtomic } from './fs-lock.js';

/** 席位名：防路径穿越（`/`、`\`、空格一律不合法）。 */
export const SEAT_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const LOCK_CODE = 'SEATS_LOCK_TIMEOUT';
const DIR_NAME = 'seats';
const LOCK_NAME = 'seats.lock';
const ACTIVE_STATES = ['active', 'rotating'];

function seatError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function seatsDir(dir) {
  return join(dir, DIR_NAME);
}

function lockPath(dir) {
  return join(dir, LOCK_NAME);
}

function withSeatsLock(dir, fn) {
  return withFileLock(lockPath(dir), fn, { code: LOCK_CODE });
}

function readJsonSync(file) {
  if (!existsSync(file)) return null;
  try {
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    return rec && typeof rec === 'object' && !Array.isArray(rec) ? rec : null;
  } catch {
    return null; // 半截 JSON：按「未完成，下个 tick 再看」，不删不判失败
  }
}

/** 锁内同步写一份席位（调用方已持锁；不嵌套 withFileLock）。 */
function writeRecord(dir, seat, record) {
  mkdirSync(seatsDir(dir), { recursive: true });
  writeFileAtomic(seatPath(dir, seat), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

/** 去掉读侧派生字段（`orphan`）再落盘。 */
function stripDerived(rec) {
  const { orphan, ...rest } = rec ?? {};
  return rest;
}

/** 一个席位是否被 (host, sessionId) 占着（`active`/`rotating` 才算，`vacant` 不算）。 */
function holdsBy(rec, host, sessionId) {
  if (!rec || !rec.incumbent) return false;
  const state = rec.state ?? 'active';
  if (!ACTIVE_STATES.includes(state)) return false;
  const heldHost = rec.incumbent.host ?? rec.host;
  return rec.incumbent.sessionId === sessionId && heldHost === host;
}

function heldByOther(all, host, sessionId, selfSeat) {
  return all.find((s) => s.seat !== selfSeat && holdsBy(s, host, sessionId)) ?? null;
}

/** 新父席位链不能绕回自己（含自己指向自己）。 */
function parentCycle(all, seat, parentSeat) {
  const seen = new Set();
  let cur = parentSeat;
  while (cur) {
    if (cur === seat) return true;
    if (seen.has(cur)) return false; // 别处既有的坏环，不是本单造的
    seen.add(cur);
    cur = all.find((s) => s.seat === cur)?.parentSeat ?? null;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 存储层
// ---------------------------------------------------------------------------

/**
 * 席位文件路径；席位名不合 `SEAT_RE` 一律抛 `SEAT_INVALID_NAME`（拒且不落盘）。
 * Windows 文件名禁用 `:`，落盘时把 `:` 写成 `%3A`（`SEAT_RE` 不含 `%`，编码无歧义；`seat` 字段仍是原名）。
 * @param {string} dir 席位目录的根（<dir>/seats/<seat>.json）
 * @param {string} seat 席位名
 */
export function seatPath(dir, seat) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('seatPath: dir 必填');
  if (typeof seat !== 'string' || !SEAT_RE.test(seat)) {
    throw seatError('SEAT_INVALID_NAME', `席位名不合法：${JSON.stringify(seat)}（要 ^[A-Za-z0-9_.:-]{1,64}$）`);
  }
  return join(seatsDir(dir), `${seat.replaceAll(':', '%3A')}.json`);
}

/**
 * 读一个席位；文件不存在或半截 JSON → null（不抛、不删）。
 * `orphan` 由 `listSeats` 派生，这里只返回盘上记录。
 */
export function readSeat(dir, seat) {
  const rec = readJsonSync(seatPath(dir, seat));
  return rec ? { ...rec, seat } : null;
}

/**
 * 列全部席位（按席位名升序）；每条读侧标 `orphan`：`parentSeat` 不为 null 且父席位不存在（§三-8）。
 * 半截/坏文件跳过，不影响其它席位。
 */
export function listSeats(dir) {
  let names = [];
  try {
    names = readdirSync(seatsDir(dir));
  } catch {
    return [];
  }
  const seats = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const seat = name.slice(0, -'.json'.length).replaceAll('%3A', ':');
    if (!SEAT_RE.test(seat)) continue;
    const rec = readSeat(dir, seat);
    if (rec) seats.push({ ...rec, seat });
  }
  seats.sort((a, b) => (a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0));
  const known = new Set(seats.map((s) => s.seat));
  return seats.map((s) => ({ ...s, orphan: s.parentSeat != null && !known.has(s.parentSeat) }));
}

/**
 * 写一个席位（整份覆盖）：`writeFileAtomic`，持 `seats.lock`。`seat` 强制写成文件名同值。
 * 这是存储层原语，不做树边/单射校验（那是 vacate/reassign/rotate 的事）。
 */
export async function writeSeat(dir, seat, obj = {}) {
  const file = seatPath(dir, seat);
  const record = { ...(obj ?? {}), seat };
  await withSeatsLock(dir, () => {
    mkdirSync(seatsDir(dir), { recursive: true });
    writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
  });
  return record;
}

/**
 * 让出席位：`incumbent: null`、`state: 'vacant'`、`epoch + 1`。
 * 有子席位 → `SEAT_HAS_CHILDREN`（§三-8：vacate 前必检无子席位）。
 * @returns {Promise<{ok:true, seat:object}|{ok:false, code:string, reason:string}>}
 */
export async function vacateSeat(dir, seat) {
  seatPath(dir, seat);
  return withSeatsLock(dir, () => {
    const all = listSeats(dir);
    const cur = all.find((s) => s.seat === seat);
    if (!cur) return { ok: false, code: 'SEAT_NOT_FOUND', reason: `席位不存在：${seat}` };
    const children = all.filter((s) => s.parentSeat === seat).map((s) => s.seat);
    if (children.length) {
      return { ok: false, code: 'SEAT_HAS_CHILDREN', reason: `席位 ${seat} 下还有子席位：${children.join('、')}` };
    }
    const next = { ...stripDerived(cur), incumbent: null, state: 'vacant', epoch: (Number(cur.epoch) || 0) + 1 };
    return { ok: true, seat: writeRecord(dir, seat, next) };
  });
}

/**
 * 重新指派席位占位者（管理面）：换 `incumbent` 并 `epoch + 1`、`state: 'active'`。
 *
 * 硬锁二（§2.4）：`reassign`、改 `parentSeat`、改 `acceptedOps` 只有**该席位当前 `parentSeat` 的
 * 当前 incumbent** 或本地人类 CLI 能做。`opts.actor` 是调用方身份 `{ seat, host, sessionId }`；
 * **省略 `actor` = 本地 CLI 路径**（由接线层保证只有 CLI 走这条路）。
 * 硬锁一：`(host, sessionId)` 全树唯一（占着别的 `active`/`rotating` 席位）→ `SEAT_ALREADY_HELD`。
 *
 * @param {string} dir
 * @param {string} seat
 * @param {{host:string, sessionId:string, parentSeat?:string|null, acceptedOps?:string[], actor?:{seat:string, host:string, sessionId:string}}} opts
 * @returns {Promise<{ok:true, seat:object}|{ok:false, code:string, reason:string}>}
 */
export async function reassignIncumbent(dir, seat, opts = {}) {
  seatPath(dir, seat);
  const { host, sessionId, actor } = opts ?? {};
  if (typeof host !== 'string' || !host || typeof sessionId !== 'string' || !sessionId) {
    return { ok: false, code: 'SEAT_BAD_INCUMBENT', reason: 'reassign 需要 host 与 sessionId' };
  }
  if (opts.parentSeat !== undefined && opts.parentSeat !== null) {
    if (typeof opts.parentSeat !== 'string' || !SEAT_RE.test(opts.parentSeat)) {
      return { ok: false, code: 'SEAT_INVALID_NAME', reason: `parentSeat 不合法：${JSON.stringify(opts.parentSeat)}` };
    }
  }
  return withSeatsLock(dir, () => {
    const all = listSeats(dir);
    const cur = all.find((s) => s.seat === seat);
    if (!cur) return { ok: false, code: 'SEAT_NOT_FOUND', reason: `席位不存在：${seat}` };

    const currentParent = cur.parentSeat ?? null;
    if (actor) {
      const parent = currentParent ? all.find((s) => s.seat === currentParent) : null;
      const inc = parent?.incumbent;
      const allowed = Boolean(inc)
        && actor.seat === parent.seat
        && actor.host === inc.host
        && actor.sessionId === inc.sessionId;
      if (!allowed) {
        return {
          ok: false,
          code: 'SEAT_EDGE_DENIED',
          reason: `reassign/${seat} 只有父席位 ${currentParent ?? '(无)'} 的当前 incumbent 或本地 CLI 能做`,
        };
      }
    }

    const parentSeat = opts.parentSeat !== undefined ? opts.parentSeat : currentParent;
    if (parentSeat && parentCycle(all, seat, parentSeat)) {
      return { ok: false, code: 'SEAT_EDGE_DENIED', reason: `parentSeat 不能指向自己或自己的子孙：${seat} → ${parentSeat}` };
    }

    const clash = heldByOther(all, host, sessionId, seat);
    if (clash) {
      return { ok: false, code: 'SEAT_ALREADY_HELD', reason: `(host,sessionId)=(${host},${sessionId}) 已占席位 ${clash.seat}（单射）` };
    }

    const acceptedOps = opts.acceptedOps !== undefined
      ? [...(Array.isArray(opts.acceptedOps) ? opts.acceptedOps : [])]
      : [...(Array.isArray(cur.acceptedOps) ? cur.acceptedOps : [])];
    const next = {
      ...stripDerived(cur),
      seat,
      parentSeat: parentSeat ?? null,
      host,
      workspace: opts.workspace !== undefined ? opts.workspace : (cur.workspace ?? null),
      incumbent: { host, sessionId, since: new Date().toISOString(), prov: 'reassign' },
      epoch: (Number(cur.epoch) || 0) + 1,
      state: 'active',
      acceptedOps,
    };
    return { ok: true, seat: writeRecord(dir, seat, next) };
  });
}

/**
 * 轮换占位者：**只换 `incumbent`**、`epoch + 1`、`state: 'active'`；`parentSeat` / `acceptedOps`
 * 一个字都不动（传了就直接 `SEAT_EDGE_DENIED`，见 §2.4 硬锁二）。
 * 单射同 `reassignIncumbent`：`(host, sessionId)` 已占别的 `active`/`rotating` 席位 → `SEAT_ALREADY_HELD`。
 *
 * @param {string} dir
 * @param {string} seat
 * @param {{sessionId:string, host:string}} opts
 * @returns {Promise<{ok:true, seat:object}|{ok:false, code:string, reason:string}>}
 */
export async function rotateIncumbent(dir, seat, opts = {}) {
  seatPath(dir, seat);
  if (Object.prototype.hasOwnProperty.call(opts ?? {}, 'parentSeat')
    || Object.prototype.hasOwnProperty.call(opts ?? {}, 'acceptedOps')) {
    return { ok: false, code: 'SEAT_EDGE_DENIED', reason: 'rotate 只换 incumbent，禁改 parentSeat/acceptedOps' };
  }
  const { host, sessionId } = opts ?? {};
  if (typeof host !== 'string' || !host || typeof sessionId !== 'string' || !sessionId) {
    return { ok: false, code: 'SEAT_BAD_INCUMBENT', reason: 'rotate 需要 host 与 sessionId' };
  }
  return withSeatsLock(dir, () => {
    const all = listSeats(dir);
    const cur = all.find((s) => s.seat === seat);
    if (!cur) return { ok: false, code: 'SEAT_NOT_FOUND', reason: `席位不存在：${seat}` };
    const clash = heldByOther(all, host, sessionId, seat);
    if (clash) {
      return { ok: false, code: 'SEAT_ALREADY_HELD', reason: `(host,sessionId)=(${host},${sessionId}) 已占席位 ${clash.seat}（单射）` };
    }
    const next = {
      ...stripDerived(cur),
      seat,
      host,
      incumbent: { host, sessionId, since: new Date().toISOString(), prov: 'rotate' },
      epoch: (Number(cur.epoch) || 0) + 1,
      state: 'active',
    };
    return { ok: true, seat: writeRecord(dir, seat, next) };
  });
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

/**
 * 树边判定（§2.4）：下行 `toSeat.parentSeat === fromSeat` 或上行 `fromSeat.parentSeat === toSeat`，
 * **且** `op ∈ toSeat.acceptedOps`。`fromSeat` 可传席位名（此时只看下行），`toSeat` 必须是席位记录；
 * `toSeat` 不存在 → false（树边四拒之一）。
 * @param {object|string} fromSeat
 * @param {object} toSeat
 * @param {string} op
 * @returns {boolean}
 */
export function seatEdgeAllows(fromSeat, toSeat, op) {
  if (!fromSeat || !toSeat || typeof toSeat !== 'object' || typeof op !== 'string' || !op) return false;
  const fromName = typeof fromSeat === 'string' ? fromSeat : fromSeat.seat;
  if (typeof fromName !== 'string' || !fromName || typeof toSeat.seat !== 'string') return false;
  const downward = toSeat.parentSeat === fromName;
  const upward = typeof fromSeat === 'object' && fromSeat.parentSeat === toSeat.seat;
  if (!downward && !upward) return false;
  return Array.isArray(toSeat.acceptedOps) && toSeat.acceptedOps.includes(op);
}

/**
 * 路径推进一步（纯函数，不改入参）：返回新数组。`path` 是「根→当前席位」的席位序列（§2.5）。
 * @param {Array} path
 * @param {string|{seat:string, requestId?:string}} seat 席位名（或带 `requestId` 的在飞记录）
 */
export function pathPush(path, seat) {
  const name = typeof seat === 'string' ? seat : seat?.seat;
  if (typeof name !== 'string' || !name) throw new TypeError('pathPush: seat 必填');
  const cur = Array.isArray(path) ? path : [];
  return [...cur, seat];
}

/**
 * 环检测（§2.5）：进入执行前，若该席位已在 `path` 里出现（两跳环也拒），
 * 或同一 `requestId` 已在飞的路径记录里存在 → true（`REENTRY`）。
 * 合法重复调同一 op（不同 `requestId`）不误杀。拒时调用方用 `pathPush(path, seat)` 拿完整环路径。
 * @param {Array} path 根→当前席位的序列（元素是席位名，或带 `{seat, requestId}` 的在飞记录）
 * @param {string} seat 要进入的席位
 * @param {string} [requestId]
 * @returns {boolean}
 */
export function isReentrant(path, seat, requestId) {
  const name = typeof seat === 'string' ? seat : seat?.seat;
  const cur = Array.isArray(path) ? path : [];
  for (const hop of cur) {
    if (typeof hop === 'string') {
      if (name && hop === name) return true;
      continue;
    }
    if (!hop || typeof hop !== 'object') continue;
    if (name && hop.seat === name) return true;
    if (requestId && hop.requestId && hop.requestId === requestId) return true;
  }
  return false;
}

/**
 * 台账幂等键：目标席位**确定性派生** `${requestId}:${seatId}`（§2.5，禁止 randomUUID）。
 */
export function deriveLedgerTxnKey(requestId, seatId) {
  if (typeof requestId !== 'string' || !requestId) throw new TypeError('deriveLedgerTxnKey: requestId 必填');
  if (typeof seatId !== 'string' || !seatId) throw new TypeError('deriveLedgerTxnKey: seatId 必填');
  return `${requestId}:${seatId}`;
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-seats.js
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'concerto-seats-'));
  try {
    const director = { seat: 'director', parentSeat: null, host: 'win-A', workspace: null, incumbent: null, epoch: 0, state: 'vacant', acceptedOps: ['dispatch'] };
    const lead = { seat: 'lead:repo-a', parentSeat: 'director', host: 'win-A', workspace: ['D:/repo/a'], incumbent: null, epoch: 0, state: 'vacant', acceptedOps: ['dispatch'] };
    await writeSeat(root, director.seat, director);
    await writeSeat(root, lead.seat, lead);

    const worker = { seat: 'worker', parentSeat: lead.seat, host: 'win-A', workspace: null, incumbent: null, epoch: 0, state: 'vacant', acceptedOps: ['dispatch'] };

    // 树边四拒
    assert(seatEdgeAllows(lead, director, 'dispatch') === true, '上行 + op ∈ 收方 acceptedOps 放行');
    assert(seatEdgeAllows(worker, lead, 'dispatch') === true, '下行派活放行');
    assert(seatEdgeAllows(lead, director, 'set') === false, 'op ∉ acceptedOps 拒');
    assert(seatEdgeAllows(director, worker, 'dispatch') === false, '跨级派活拒');
    assert(seatEdgeAllows(director.seat, null, 'dispatch') === false, 'toSeat 不存在拒');
    assert(seatEdgeAllows(director, lead, 'dispatch') === true, '下行派活放行');
    assert(seatEdgeAllows(lead, worker, 'set') === false, 'op ∉ acceptedOps 拒（下行）');

    // 单射 + epoch 单调
    const r1 = await reassignIncumbent(root, director.seat, { host: 'win-A', sessionId: 'S1' });
    assert(r1.ok && r1.seat.epoch === 1 && r1.seat.incumbent.sessionId === 'S1', 'reassign 落 incumbent，epoch 0→1');
    const held = await reassignIncumbent(root, lead.seat, { host: 'win-A', sessionId: 'S1' });
    assert(!held.ok && held.code === 'SEAT_ALREADY_HELD', '同一 (host,session) 占第二个席位被拒');
    const rot = await rotateIncumbent(root, director.seat, { host: 'win-A', sessionId: 'S2' });
    assert(rot.ok && rot.seat.epoch === 2 && rot.seat.incumbent.sessionId === 'S2', 'rotate 换占位者，epoch 2');
    const reassignBack = await reassignIncumbent(root, director.seat, { host: 'win-A', sessionId: 'S1' });
    assert(reassignBack.ok && reassignBack.seat.epoch === 3, 'epoch 只增不减');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log('demo OK');
}

if (process.argv[1]?.endsWith('concerto-seats.js') && !process.execArgv.includes('--test')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
