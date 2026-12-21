/**
 * 跳过闸门的留痕期限（自维护设计 #326）：skipReview / skipTest / skipAudit 留痕带 expiresAt。
 * - 未过期：后续重试合并沿用这条留痕（不要求每次重传 skip* 参数）。
 * - 过期：不再放行；记一条 skip_expire 事件（每张单每种 skip 一次）。
 * - 首次跳过：记一条 skip_grant 事件。
 *
 * 纯函数只做判定；事件写入由 gate 调 recordSkipEvent（见下）。
 */
import { appendEvent } from './concerto-memory-events.js';

export const SKIP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SKIP_KINDS = ['review', 'audit', 'test'];

export function skipExpiresAt(nowMs = Date.now(), ttlMs = SKIP_TTL_MS) {
  return new Date(nowMs + ttlMs).toISOString();
}

/** 给一条 skip 留痕补上 expiresAt（已有则不覆盖）。 */
export function stampSkip(trace, nowMs = Date.now()) {
  return { ...(trace ?? {}), ...(trace?.expiresAt ? {} : { expiresAt: skipExpiresAt(nowMs) }) };
}

/**
 * 判定一条留痕的状态：none（无）/ legacy（旧台账，无 expiresAt）/ active（未过期）/
 * expired（已过期或 expiresAt 非法）。
 */
export function skipState(trace, nowMs = Date.now()) {
  if (!trace || typeof trace !== 'object') return 'none';
  if (!trace.expiresAt) return 'legacy';
  const t = Date.parse(trace.expiresAt);
  if (!Number.isFinite(t)) return 'expired';
  return nowMs < t ? 'active' : 'expired';
}

/**
 * 合并闸入口对某一道闸的 skip 决策：
 * explicit=true → 本次显式跳过（要写新留痕 + skip_grant）
 * 否则看台账留痕：active → inherited（沿用）；expired → expired（不放行 + 记 skip_expire）；其余 → none。
 */
export function resolveSkip({ trace, explicit = false, nowMs = Date.now() } = {}) {
  if (explicit === true) return { skip: true, by: 'explicit' };
  const state = skipState(trace, nowMs);
  if (state === 'active') return { skip: true, by: 'inherited', expiresAt: trace.expiresAt };
  if (state === 'expired') return { skip: false, by: 'expired', expiresAt: trace.expiresAt };
  return { skip: false, by: 'none' };
}

/** 事件落盘：kind = skip_grant | skip_expire。平铺入参，字段不被调用方覆盖（ts/summary 由 appendEvent 补）。 */
export function recordSkipEvent(dir, { kind, issue, gate, expiresAt, at, reason }) {
  if (!['skip_grant', 'skip_expire'].includes(kind)) throw new Error(`unknown skip event kind: ${kind}`);
  const ev = { type: kind, kind, issue: String(issue ?? ''), gate: String(gate ?? ''), ...(expiresAt ? { expiresAt: String(expiresAt) } : {}), ...(at ? { at: String(at) } : {}), ...(reason ? { text: String(reason) } : {}) };
  return appendEvent(dir, { ev });
}

export function demo() {
  const now = Date.parse('2026-12-21T00:00:00Z');
  const fresh = skipExpiresAt(now);
  if (skipState({ expiresAt: fresh }, now + 1000) !== 'active') throw new Error('fresh should be active');
  if (skipState({ expiresAt: fresh }, now + SKIP_TTL_MS + 1) !== 'expired') throw new Error('past ttl should expire');
  if (skipState({}, now) !== 'legacy') throw new Error('missing expiresAt should be legacy');
  if (resolveSkip({ trace: { expiresAt: fresh }, explicit: false, nowMs: now + SKIP_TTL_MS + 1 }).skip !== false) throw new Error('expired must not pass');
  if (resolveSkip({ trace: { expiresAt: fresh }, explicit: false, nowMs: now + 1 }).skip !== true) throw new Error('active inherits');
  if (resolveSkip({ explicit: true, nowMs: now }).skip !== true) throw new Error('explicit passes');
  console.log('concerto-skip-policy: demo OK');
}

if (process.argv[1] && process.argv[1].endsWith('concerto-skip-policy.js')) demo();
