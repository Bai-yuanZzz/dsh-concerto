/**
 * 少量结果指标（自维护设计 #326）：只取 6 项。
 *   rulesNetAdded / injectedChars / gateHits / gateFalseKills / defectEscapes / reworkRounds
 *
 * 纪律：
 *   - 只从台账字段与事件算，绝不读 report 里的自报数字；
 *   - 纯函数，可重复重算（同一输入 → 同一输出）；
 *   - 缺字段/缺事件时显式返回 `unknown`，不拿 0 冒充「没有」。
 *
 * 事件来源（concerto-memory-events 的 workspace.jsonl）：
 *   - gate_refuse（合并闸拒绝时写，见 gates-merge 的 recordGate）
 *   - 其余类别的生产者不在本单范围（rule_added/reminder_injected/gate_false_kill/defect_escape），
 *     没有就是 unknown —— 等真实生产者接上再算。
 */

const KNOWN = (value, source) => ({ value, unknown: false, source });
const UNKNOWN = (why) => ({ value: null, unknown: true, source: why });

/**
 * #326：不是「闸拒绝」的结论码 —— 已合并（本来就不用合）、合并进行中（等一等再试）、
 * 落地操作失败（commit/stash 失败，不是闸判负）。gateHits 只数真正的拒绝。
 */
export const GATE_NON_REFUSAL_CODES = new Set([
  'ALREADY_MERGED', 'MERGE_IN_PROGRESS', 'COMMIT_FAILED', 'STASH_FAILED', 'MERGE_TREE_NOT_STAGED',
  // #369：prMode 下把测试闸交给 CI —— 是「闸交给别人跑」，不是闸判负，别进 gateHits。
  'TEST_DELEGATED_TO_CI',
]);

export function isGateRefusalCode(code) {
  const c = String(code ?? '').trim();
  return Boolean(c) && !GATE_NON_REFUSAL_CODES.has(c);
}

export function computeMetrics({ issues = [], events = [] } = {}) {
  const rows = Array.isArray(issues) ? issues : [];
  const evs = Array.isArray(events) ? events : [];

  // 返工轮次：台账字段（reviewRounds 优先，旧台账退回 review.bounces）
  let rework = 0;
  let reworkSeen = false;
  for (const it of rows) {
    const n = Number(it?.reviewRounds ?? it?.review?.bounces);
    if (Number.isFinite(n) && n > 0) { rework += n; reworkSeen = true; }
    else if (Number.isFinite(n)) reworkSeen = true;
  }
  const reworkRounds = reworkSeen ? KNOWN(rework, 'ledger:reviewRounds|review.bounces') : UNKNOWN('ledger: 没有 reviewRounds 也没有 review.bounces');

  // 闸命中：事件 gate_refuse 计数（每次拒绝一条）
  const gateRefuse = evs.filter((e) => e && (e.type === 'gate_refuse' || e.kind === 'gate_refuse')
    && (e.code == null || isGateRefusalCode(e.code)));
  const gateHits = gateRefuse.length
    ? KNOWN(gateRefuse.length, 'events:gate_refuse')
    : UNKNOWN('events: 没有 gate_refuse 事件（可能还没人写过拒绝）');

  // 规则净增：事件 rule_added / rule_removed
  const added = evs.filter((e) => e && (e.type === 'rule_added' || e.kind === 'rule_added')).length;
  const removed = evs.filter((e) => e && (e.type === 'rule_removed' || e.kind === 'rule_removed')).length;
  const rulesNetAdded = (added + removed) > 0 ? KNOWN(added - removed, 'events:rule_added-rule_removed') : UNKNOWN('events: 没有 rule_added/rule_removed');

  // 注入字符：事件 reminder_injected（带 chars）
  const inj = evs.filter((e) => e && (e.type === 'reminder_injected' || e.kind === 'reminder_injected'));
  let injChars = 0;
  let injOk = inj.length > 0;
  for (const e of inj) {
    const c = Number(e.chars ?? e.text?.length);
    if (Number.isFinite(c) && c >= 0) injChars += c; else injOk = false;
  }
  const injectedChars = injOk ? KNOWN(injChars, 'events:reminder_injected') : UNKNOWN('events: 没有带 chars 的 reminder_injected');

  // 闸误杀：事件 gate_false_kill
  const fk = evs.filter((e) => e && (e.type === 'gate_false_kill' || e.kind === 'gate_false_kill'));
  const gateFalseKills = fk.length ? KNOWN(fk.length, 'events:gate_false_kill') : UNKNOWN('events: 没有 gate_false_kill');

  // 缺陷逃逸：事件 defect_escape
  const de = evs.filter((e) => e && (e.type === 'defect_escape' || e.kind === 'defect_escape'));
  const defectEscapes = de.length ? KNOWN(de.length, 'events:defect_escape') : UNKNOWN('events: 没有 defect_escape');

  return { rulesNetAdded, injectedChars, gateHits, gateFalseKills, defectEscapes, reworkRounds };
}

export function demo() {
  const m = computeMetrics({
    issues: [{ id: '1', review: { bounces: 1 } }, { id: '2', reviewRounds: 2 }],
    events: [{ type: 'gate_refuse', code: 'REVIEW_REQUIRED' }, { kind: 'gate_refuse' }, { type: 'gate_refuse', code: 'ALREADY_MERGED' }],
  });
  if (m.reworkRounds.value !== 3 || m.reworkRounds.unknown) throw new Error('rework sum wrong');
  if (m.gateHits.value !== 2 || m.gateHits.unknown) throw new Error('gate hits wrong');
  if (m.rulesNetAdded.unknown !== true || m.rulesNetAdded.value !== null) throw new Error('missing should be unknown, not 0');
  const empty = computeMetrics({});
  if (!empty.reworkRounds.unknown) throw new Error('empty ledger should be unknown');
  console.log('concerto-metrics: demo OK');
}

if (process.argv[1] && process.argv[1].endsWith('concerto-metrics.js')) demo();
