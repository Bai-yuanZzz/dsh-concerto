/**
 * dsh-agent-team-autonomy / studio-outcome —— 关单理由（closedReason）+ 只读读模型。
 *
 * 状态说「到哪一步」，关单理由说「为什么结束」。`DONE` 既可能是合进主干，也可能是判了不做、
 * 被别人取代、整块拆单；`FAILED` 既可能是跑错，也可能是人工叫停。把这两件事挤进 status 是
 * 对账报告 #255 里 11 条「status 与事实对不上」的根因，方案见 docs/state-machine-redesign.md。
 *
 * 纪律（#256 红线）：
 * - 纯数据模块：不 import、不读盘、不跑 git。`mergeCommit` 是否还在主干上由**调用方**给
 *   evidence.reachable（true / false / null），null = 判不了 —— 判不了就不报 GAP，别拿猜的当真。
 * - 不进任何闸：合并 / 放行 / 复用 / 落地判定的代码一律不看 closedReason 与 gaps（本模块只喂报告）。
 * - 只读：不写台账；写 closedReason 的是结算（lib/studio-dispatch-land.js 的 settleIssue）。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */

/** 五个关单理由。冻结 + 严格白名单：加值要改这一行、方案表与文档三处，不留自由文本。 */
export const CLOSED_REASONS = Object.freeze(['merged', 'abandoned', 'superseded', 'blocked', 'failed']);

// 从「中止」借来的 FAILED：status 落 FAILED、error 却写着人工叫停，看不出是没跑完还是不要了。
// 词表只收台账里真实出现过的写法（#255 报告实测），不臆造同义词。
const BORROWED_ABORT = /人工中止|用户中止|主管中止|手动中止|人工叫停|放弃/;

function fieldsOf(issue) {
  return {
    status: String(issue?.status ?? '').trim().toUpperCase(),
    mergeCommit: String(issue?.mergeCommit ?? '').trim(),
    closedReason: String(issue?.closedReason ?? '').trim(),
  };
}

/**
 * 台账行的「说不通」之处。空数组 = 这行自洽。
 *
 * - DONE_UNEXPLAINED：DONE 却既没 mergeCommit 也没关单理由 —— 凭什么结束说不出来。
 * - FAILED_BORROWED：FAILED 但 error 写的是人工叫停 —— 借了 FAILED 当中止用。
 * - FAILED_UNWRITTEN：FAILED 且 error 为空 —— 写点未定位（现役代码写不出这种行），比借义严重一层，
 *   **不许与 FAILED_BORROWED 合并成一条**：前者问「谁写的不知道」，后者问「写了但借了 FAILED 的义」。
 * - ORPHAN_MERGE：登记了 mergeCommit，但主干上再也找不到它（历史被重写 / 分支被删）。
 * - MERGED_NO_EVIDENCE：理由写着 merged，却没有 mergeCommit —— 理由与证据对不上。
 *
 * @param {object} issue 台账行
 * @param {{reachable?: boolean|null}} [evidence] mergeCommit 是否仍在主干（null / 省略 = 判不了）
 * @returns {string[]} GAP 码列表
 */
export function gapsOf(issue, evidence = {}) {
  const { status, mergeCommit, closedReason } = fieldsOf(issue);
  const reachable = evidence?.reachable;
  const err = String(issue?.error ?? '').trim();
  const gaps = [];
  if (status === 'DONE' && !mergeCommit && !closedReason) gaps.push('DONE_UNEXPLAINED');
  // FAILED 的两条互斥且严重度不同：先问「error 有没有写」（写点未定位），再问「写的是不是借来的义」。
  // 一支一行、一支一码，不做成一条正则 —— 合并了就看不出「现役代码根本写不出来」这层。
  if (status === 'FAILED') {
    if (!err) gaps.push('FAILED_UNWRITTEN');
    else if (BORROWED_ABORT.test(err)) gaps.push('FAILED_BORROWED');
  }
  // 只有「明确判出不可达」才算孤儿：null（git 跑不动 / 调用方没查）不是证据。
  if (mergeCommit && reachable === false) gaps.push('ORPHAN_MERGE');
  if (closedReason === 'merged' && !mergeCommit) gaps.push('MERGED_NO_EVIDENCE');
  return gaps;
}

/**
 * 一行的读模型。kind 只有五种：open（还在流水线上）、merged / abandoned / superseded /
 * blocked / failed（关单理由）；台账里手写的未知理由原样透出（只读侧不拦，写入侧才有白名单）。
 *
 * @param {object} issue 台账行
 * @param {{reachable?: boolean|null}} [evidence] 同 gapsOf
 * @returns {{id:string, status:string, closedReason:string, kind:string, gaps:string[]}}
 */
export function outcomeOf(issue, evidence = {}) {
  const { status, mergeCommit, closedReason } = fieldsOf(issue);
  const landed = status === 'DONE' || Boolean(mergeCommit);
  const kind = status === 'FAILED' ? 'failed' : !landed ? 'open' : (closedReason || 'merged');
  return { id: String(issue?.id ?? '').trim(), status, closedReason, kind, gaps: gapsOf(issue, evidence) };
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-outcome.js
// ---------------------------------------------------------------------------
export function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };
  const sha = 'a'.repeat(40);

  // ① 枚举是五个、且冻住（加值必须走改代码，不是手写台账）。
  assert(CLOSED_REASONS.length === 5, `枚举应是 5 个，实际 ${CLOSED_REASONS.length}`);
  assert(Object.isFrozen(CLOSED_REASONS), '枚举要冻结');

  // ② DONE 说不出理由。
  assert(gapsOf({ status: 'DONE' }).includes('DONE_UNEXPLAINED'), 'DONE 无证据要报 DONE_UNEXPLAINED');
  // 有 mergeCommit 的 DONE 是自洽的（存量 11 单里 7 条就是这种）。
  assert(!gapsOf({ status: 'DONE', mergeCommit: sha }, { reachable: true }).includes('DONE_UNEXPLAINED'), '带 sha 的 DONE 不报');

  // ③ FAILED 借了「人工中止」。
  assert(gapsOf({ status: 'FAILED', error: '人工中止' }).includes('FAILED_BORROWED'), '中止写进 FAILED 要报');
  assert(gapsOf({ status: 'FAILED', error: '币圈崩了' }).length === 0, '普通报错不报');

  // ③b FAILED 但 error 是空的 = 写点未定位，与「借义」两条独立分支、互斥（#256 §3.3 第 5 条）。
  assert(gapsOf({ status: 'FAILED' }).join() === 'FAILED_UNWRITTEN', '空 error 要报 FAILED_UNWRITTEN');
  assert(gapsOf({ status: 'FAILED', error: '   ' }).join() === 'FAILED_UNWRITTEN', '全是空白也算没写');
  assert(!gapsOf({ status: 'FAILED', error: '人工中止' }).includes('FAILED_UNWRITTEN'), '借义的那条不许同时报未定位');
  assert(!gapsOf({ status: 'FAILED' }).includes('FAILED_BORROWED'), '未定位的那条不许同时报借义');

  // ④ mergeCommit 在主干上找不到了。
  assert(gapsOf({ status: 'FAILED', mergeCommit: sha }, { reachable: false }).includes('ORPHAN_MERGE'), '不可达 sha 要报孤儿');
  // 判不了不报：null / 不传都不是证据。
  assert(!gapsOf({ status: 'DONE', mergeCommit: sha }, { reachable: null }).includes('ORPHAN_MERGE'), '判不了不许报孤儿');
  assert(!gapsOf({ status: 'DONE', mergeCommit: sha }).includes('ORPHAN_MERGE'), '没查过不许报孤儿');

  // ⑤ 理由写 merged 却没证据。
  assert(gapsOf({ status: 'DONE', closedReason: 'merged' }).includes('MERGED_NO_EVIDENCE'), 'merged 无 sha 要报');

  // ⑥ 正例：DONE + 可达 sha + 理由 merged → 一个 GAP 都没有。
  const clean = outcomeOf({ id: '12', status: 'DONE', mergeCommit: sha, closedReason: 'merged' }, { reachable: true });
  assert(clean.gaps.length === 0, `正例不该有 GAP：${clean.gaps.join(',')}`);
  assert(clean.kind === 'merged', '正例 kind 是 merged');

  // ⑦ kind 映射：READY=open，abandoned 的 DONE 不再算 merged。
  assert(outcomeOf({ id: '1', status: 'READY' }).kind === 'open', 'READY 是 open');
  assert(outcomeOf({ id: '2', status: 'DONE', closedReason: 'abandoned' }).kind === 'abandoned', 'abandoned 不再是 merged');
  assert(outcomeOf({ id: '3', status: 'FAILED', error: '人工中止' }).kind === 'failed', 'FAILED 是 failed');
  assert(outcomeOf({ id: '4', status: 'DONE' }).closedReason === '', '没有理由时是空串，不是 undefined');

  console.log('studio-outcome: demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('studio-outcome.js')) {
  try { demo(); } catch (error) { console.error(error); process.exitCode = 1; }
}
