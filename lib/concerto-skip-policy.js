/**
 * 跳过闸门的留痕期限（自维护设计 #326）：skipReview / skipTest / skipAudit 留痕带 expiresAt 与 binding。
 * - 未过期且 binding 一致（审校 verdict + 副本 HEAD）：后续重试合并沿用这条留痕（不要求每次重传 skip* 参数）。
 * - binding 不一致（新提交 / 新 FAIL）、没有 binding（旧留痕）或已过期：不继承，不再放行。
 *   一次 skipReview 只对它批准时看到的那份结论与那棵树有效，新 HEAD/新 FAIL 必须重新批准。
 * - 过期：不再放行；记一条 skip_expire 事件（每张单每种 skip 一次）。
 * - 首次跳过：记一条 skip_grant 事件。
 *
 * 纯函数只做判定；事件写入由 gate 调 recordSkipEvent（见下）。
 */
import { createHash } from 'node:crypto';
import { appendEvent } from './concerto-memory-events.js';
import { parseTestCoverage } from './concerto-review-parse.js';

export const SKIP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SKIP_KINDS = ['review', 'audit', 'test'];

export function skipExpiresAt(nowMs = Date.now(), ttlMs = SKIP_TTL_MS) {
  return new Date(nowMs + ttlMs).toISOString();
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

/** 审校结论身份：时间 + 报告正文摘要 + 覆盖率；任何一项变了都是新结论。 */
export function reviewSkipIdentity(review) {
  const report = String(review?.report ?? '');
  const digest = report ? createHash('sha256').update(report).digest('hex') : '';
  const cov = parseTestCoverage(report);
  return {
    reviewAt: String(review?.at ?? '').trim(),
    reportDigest: digest,
    coverage: cov ? `${cov.executed}/${cov.total}` : '',
  };
}

/** 留痕绑定的现场：审校 verdict（仅 review 闸）+ 副本 HEAD + diff patch-id（含可验证性）+ 审校结论身份。 */
export function skipBindingOf({ verdict, headSha, patchId, patchOk, reviewAt, reportDigest, coverage } = {}) {
  const hasReviewIdentity = reviewAt !== undefined || reportDigest !== undefined || coverage !== undefined;
  return {
    ...(verdict !== undefined ? { verdict: String(verdict ?? '').trim() || 'missing' } : {}),
    headSha: String(headSha ?? '').trim(),
    patchId: String(patchId ?? '').trim(),
    ...(patchOk !== undefined ? { patchOk: patchOk === true } : {}),
    ...(hasReviewIdentity ? {
      reviewAt: String(reviewAt ?? '').trim(),
      reportDigest: String(reportDigest ?? '').trim(),
      coverage: String(coverage ?? '').trim(),
    } : {}),
  };
}

/**
 * 留痕 binding 是否仍对应当前现场（都必须绑定到非空 HEAD；verdict 一致；diff patch-id 一致）。
 * 兼容旧留痕：binding 里**完全没有 patchId 字段**（#326 写入前形状）时只能按 verdict+HEAD 判，
 * 这是显式的 legacy 分支；新写入的 binding 始终带 patchId（空串也算字段），同 HEAD 下 diff 变了会拒。
 */
export function sameSkipBinding(traceBinding, currentBinding) {
  if (!traceBinding || typeof traceBinding !== 'object') return false;
  if (!currentBinding || typeof currentBinding !== 'object') return false;
  const head = String(traceBinding.headSha ?? '').trim();
  if (!head || head !== String(currentBinding.headSha ?? '').trim()) return false;
  if (String(traceBinding.verdict ?? '').trim() !== String(currentBinding.verdict ?? '').trim()) return false;
  // #330：patch-id 判不出来（git/diff 不可验证）不能沿用；false 显式标出，不冒充空 diff。
  if (traceBinding.patchOk === false || currentBinding.patchOk === false) return false;
  // 审校结论身份必须三方一致；旧留痕没带这三项，对着新审校结论一律按失效（fail closed）。
  const reviewKeys = ['reviewAt', 'reportDigest', 'coverage'];
  const hasReviewIdentity = reviewKeys.some((key) => Object.prototype.hasOwnProperty.call(traceBinding, key)
    || Object.prototype.hasOwnProperty.call(currentBinding, key));
  if (hasReviewIdentity) {
    for (const key of reviewKeys) {
      if (String(traceBinding[key] ?? '').trim() !== String(currentBinding[key] ?? '').trim()) return false;
    }
  }
  if (!Object.prototype.hasOwnProperty.call(traceBinding, 'patchId')) return true;
  return String(traceBinding.patchId ?? '').trim() === String(currentBinding.patchId ?? '').trim();
}

/**
 * 合并闸入口对某一道闸的 skip 决策：
 * explicit=true → 本次显式跳过（要写新留痕 + skip_grant）
 * 否则看台账留痕：active 且 binding 一致 → inherited（沿用）；
 * binding 不一致/缺失 → stale（不放行）；expired → expired（不放行）；其余 → none。
 */
export function resolveSkip({ trace, explicit = false, nowMs = Date.now(), binding = null } = {}) {
  if (explicit === true) return { skip: true, by: 'explicit' };
  const state = skipState(trace, nowMs);
  if (state === 'active') {
    if (!sameSkipBinding(trace.binding, binding)) {
      return {
        skip: false, by: 'stale', expiresAt: trace.expiresAt,
        reason: (trace.binding?.patchOk === false || binding?.patchOk === false)
          ? 'skip 留痕的 diff patch-id 判不出（副本 git/diff 不可验证），不可沿用'
          : trace.binding
          ? 'skip 留痕绑定的审校结论/副本 HEAD/diff 与当前不一致（新提交、diff 变化或新审校结论）'
          : 'skip 留痕没有绑定审校结论/副本 HEAD/diff（旧留痕）',
      };
    }
    return { skip: true, by: 'inherited', expiresAt: trace.expiresAt };
  }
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
  const binding = skipBindingOf({ verdict: 'PASS', headSha: 'abc123', patchId: 'pid1' });
  const trace = { expiresAt: fresh, binding };
  if (skipState({ expiresAt: fresh }, now + 1000) !== 'active') throw new Error('fresh should be active');
  if (skipState({ expiresAt: fresh }, now + SKIP_TTL_MS + 1) !== 'expired') throw new Error('past ttl should expire');
  if (skipState({}, now) !== 'legacy') throw new Error('missing expiresAt should be legacy');
  if (resolveSkip({ trace, explicit: false, nowMs: now + SKIP_TTL_MS + 1, binding }).skip !== false) throw new Error('expired must not pass');
  if (resolveSkip({ trace, explicit: false, nowMs: now + 1, binding }).skip !== true) throw new Error('active matching binding inherits');
  if (resolveSkip({ trace, explicit: false, nowMs: now + 1, binding: { ...binding, headSha: 'def456' } }).skip !== false) throw new Error('new HEAD must not inherit');
  if (resolveSkip({ trace, explicit: false, nowMs: now + 1, binding: { ...binding, verdict: 'FAIL' } }).skip !== false) throw new Error('new FAIL must not inherit');
  if (resolveSkip({ trace, explicit: false, nowMs: now + 1, binding: { ...binding, patchId: 'pid2' } }).skip !== false) throw new Error('same HEAD but different diff must not inherit');
  if (resolveSkip({ trace: { expiresAt: fresh, binding: { verdict: 'PASS', headSha: 'abc123' } }, explicit: false, nowMs: now + 1, binding }).skip !== true) throw new Error('legacy binding without patchId stays compatible');
  if (resolveSkip({ trace: { expiresAt: fresh }, explicit: false, nowMs: now + 1, binding }).skip !== false) throw new Error('unbound legacy trace must not inherit');
  if (resolveSkip({ explicit: true, nowMs: now }).skip !== true) throw new Error('explicit passes');
  console.log('concerto-skip-policy: demo OK');
}

if (process.argv[1] && process.argv[1].endsWith('concerto-skip-policy.js')) demo();
