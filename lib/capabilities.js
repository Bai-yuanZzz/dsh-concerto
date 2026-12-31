/**
 * 能力适配层（A1a 骨架 #465 / A1c 填表接线 #470）。
 *
 * 契约：`needs(op) × provides(kind)` 求交。设计见 `docs/design/a1-capability.md` §2。
 * 执行前的唯一闸在 `lib/ops.js` 的 `run()`（`capabilityGate`）：`NEEDS` 有键的 op 在执行
 * 前求交，缺席 / 判不了一律 ok:false（fail-closed），回执带 `data.source:'precheck'`。
 *
 * 与 `lib/adapters/index.js` 的 `checkCaps()` 方向相反，这不是 bug：
 * 派单侧是软能力（未知即放行，用户拍板方案 B），执行侧必须 fail closed。
 * 名字分开是为了让 grep 的人先读到这段说明（设计 §4.4 H4）。
 */

/**
 * op 名 → 它执行时真正依赖的能力键。空需求 = 不在表里。
 *
 * A1c 落地（#470，设计 §2.7 的表）：10 条带键，其余 op 零需求（放行，行为不变）。
 * 键的取值域见 `CAP_KEYS`（lib/capability-probe.js）。
 * regress / rule 两处已决结论见设计 §2.7 纪律 5/6：regress 不补表；rule 补 `host.concerto`
 * （它的 add 分支调 `deps.ensureConcerto`，见 lib/tools-concerto.js:109）。
 */
export const NEEDS = Object.freeze({
  submit: ['host.concerto', 'git.write'],
  dispatch: ['host.concerto', 'host.subagents', 'git.write'],
  cancel: ['host.cancel'],
  merge: ['git.write'],
  pr: ['gh.cli', 'host.github', 'git.write'],
  autoMerge: ['gh.cli', 'host.github'],
  publish: ['gh.cli', 'host.github'],
  linkRemote: ['host.github'],
  watch: ['host.watcher', 'host.github'],
  rule: ['host.concerto'],
});

/**
 * 求交。纯函数：不碰 fs / git / 网络，时间只从 `deadline` 入参取。
 *
 * @param {object} [spec]
 * @param {string} [spec.op]                当前 op 名，只用来查 `needs`
 * @param {Record<string, string[]>} [spec.needs] 需求表（缺省 = 零需求）
 * @param {Record<string, { ok?: boolean, detail?: string, measuredAt?: number }>} [spec.provides]
 *        供给侧：kind → 这一个 kind 此刻的判定。缺该 kind 与 `ok !== true` 同等处理。
 * @param {number} [spec.deadline]          Date.now() 口径的截止时刻；超了判超时
 * @returns {{ ok: boolean, missing: string[], reasons: string[], code?: string }}
 *          `missing` 是缺席的能力键（点名缺什么，不是一句 MISSING）；
 *          `reasons` 是带 `detail` 的那几条的人读原因。
 */
export function resolveCapabilities({ op, needs, provides, deadline } = {}) {
  const need = needs?.[op] ?? [];
  if (need.length === 0) return { ok: true, missing: [], reasons: [] };

  // 超时 = 判不了，不冒充缺席，所以 missing 留空、只给码。
  if (typeof deadline === 'number' && Date.now() > deadline) {
    return { ok: false, code: 'CAPABILITIES_TIMEOUT', missing: [], reasons: ['能力判定超过 deadline'] };
  }

  const missing = [];
  const reasons = [];
  for (const kind of need) {
    const p = provides?.[kind];
    // 判据必须是 `ok !== true`：写成「provides 里没有这个 kind」就会把「自述能跑、实测挂」
    // 整类放过去，而本层的全部意义就在这一条（设计 §1.3 的 NO_DRAINER 事故）。
    if (p?.ok !== true) {
      missing.push(kind);
      if (p?.detail) reasons.push(`${kind}：${p.detail}`);
    }
  }
  return { ok: missing.length === 0, missing, reasons };
}

/**
 * 把缺席清单拼成一句人读文案。
 *
 * @param {string[]} [missing]  `resolveCapabilities(...).missing`
 * @param {string[]} [reasons]  同一次结果的 `reasons`（有才带上，便于人看出为什么缺）
 * @returns {string} 无缺席时返回空串
 */
export function capabilityReasonText(missing = [], reasons = []) {
  if (!missing?.length) return '';
  const head = `缺能力：${missing.join('、')}`;
  return reasons?.length ? `${head}（${reasons.join('；')}）` : head;
}

/** `NEEDS` 里出现过的全部能力键（去重，稳定序）。 */
export const NEED_KINDS = Object.freeze([...new Set(Object.values(NEEDS).flat())]);

/**
 * 进程内宿主（DSH 插件）的供给声明：宿主依赖由 `createTools(env)` 注入，闸走到 `run()`
 * 时拿不到注入件，按「声明可用」处理。没声明的键仍按 `ok !== true` 判缺席（fail-closed）。
 */
const IN_PROCESS_PROVIDES = Object.freeze(
  Object.fromEntries(NEED_KINDS.map((kind) => [kind, Object.freeze({ ok: true })])),
);

/**
 * 无宿主（hub / stdio 的 `createHeadlessRun`）供给：每条能力键显式判 false。
 * 显式而不是留空 —— 留空同样判缺席，但回执里带不出 `detail`。
 */
export function headlessProvides(detail = '无宿主：宿主依赖未注入') {
  return Object.fromEntries(NEED_KINDS.map((kind) => [kind, { ok: false, detail }]));
}

/**
 * 本次执行的能力供给：调用方显式给的 `ctx.capabilities` 优先，否则按进程内宿主声明。
 */
export function capabilitiesOf(ctx) {
  const explicit = ctx?.capabilities;
  if (explicit && typeof explicit === 'object') return explicit;
  return IN_PROCESS_PROVIDES;
}
