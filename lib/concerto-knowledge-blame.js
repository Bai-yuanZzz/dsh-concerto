/**
 * concerto / concerto-knowledge-blame
 *
 * 归因闭集与信号查表（#116 从 concerto-knowledge.js 原样搬出，纯搬家）。
 */

/**
 * 归因闭集（#92）：`blame` 记「谁在哪个阶段犯的错」，与 `source[].role`（谁说的）语义不同。
 * 角色闭集含 `unknown`（不许猜：信号与声明都定不下来就是 unknown）；`gate` 给环境/闸自身。
 */
export const BLAME_ROLES = ['planner', 'implementer', 'reviewer', 'auditor', 'lead', 'gate', 'unknown'];
export const BLAME_STAGES = ['plan', 'implement', 'review', 'merge', 'dispatch', 'test', 'unknown'];
/** blameSource 四值闭集（#92 变更）：asserted（显式声明）> signal（确定性信号查表）> implied（写入者角色缺省）> unknown（不许猜）。 */
export const BLAME_SOURCES = ['asserted', 'signal', 'implied', 'unknown'];

/** 写入者角色 → 缺省归因（implied 兜底，#92 §五：存量回填同用这张表）。 */
export const BLAME_IMPLIED_BY_ROLE = {
  worker: ['implementer', 'implement'],
  reviewer: ['reviewer', 'review'],
  auditor: ['auditor', 'audit'],
  main: ['lead', 'dispatch'],
};

/**
 * 码 → kind（#92 返工一）：机器码会出现在台账的两个位置 —— 合并闸写的 `issue.gate.code`
 * （lib/concerto-gates-merge.js:323 的 `recordGate`）与结算写的 `issue.error`（多为整句，只有裸码才算）。
 * kind 闭集 test|constraint|state|git|env，判不出的记 'unknown'。
 */
export const CODE_KIND = {
  TEST_FAILED: 'test',
  TEST_UNVERIFIED: 'test',
  REVIEW_REQUIRED: 'constraint',
  REVIEW_STALE: 'constraint',
  AUDIT_FAILED: 'constraint',
  APPROVAL_REQUIRED: 'state',
  CONSTRAINT_FAILED: 'constraint',
  CONSTRAINT_UNVERIFIED: 'constraint',
  MERGE_CONFLICT: 'git',
  USER_DRIFT: 'git',
  COMMIT_FAILED: 'git',
  STASH_FAILED: 'git',
  // #142：新闸码漏归因 = 静默 unknown（表是闭集，查不到就回 unknown/unknown）。
  DIRTY_COPY: 'state',
  COMMIT_OUT_OF_SCOPE: 'constraint',
  // #189：拒因也要落账 —— 这两条以前只写在 return 里，进不了台账，归因查表永远看不到。
  REVIEW_UNVERIFIED: 'constraint',
  REVIEW_PARTIAL: 'constraint',
  // #187：结论解析出来了、却没有 `TEST-COVERAGE` 行（且晚于该行成为硬要求的时刻）—— 与部分覆盖同一类缺口。
  REVIEW_NO_COVERAGE: 'constraint',
  MERGE_IN_PROGRESS: 'state',
  // #209：表源改成扫描树的 HEAD 之后，「删登记换放行」是新增的口子 —— 防倒退闸的码。
  // 登记进本表不会让本单自己判红：表源是副本 HEAD（本次提交里就有它），
  // 防倒退基线是分支起点（那是「少码」的反方向：多出来的码不算倒退）。
  BLAME_TABLE_REGRESSED: 'constraint',
  // #210：合并前的祖先预判（`merge-base --is-ancestor`）两种新结局 —— 都不该伪装成 COMMIT_FAILED。
  ALREADY_MERGED: 'state',
  MERGE_BASE_UNKNOWN: 'git',
  MERGE_TREE_NOT_STAGED: 'git',
  // #326：受保护核心两项判定（改核心是状态闸，删弱判据是约束闸）。
  PROTECTED_CORE_UNVERIFIED: 'constraint',
  PROTECTED_CORE_WEAKENED: 'constraint',
  // #369：prMode + CI 工作流 → 本地不跑全量，闸交给 PR 的 CI 检查与分支保护（不是「没跑」也不是「跑过」）。
  TEST_DELEGATED_TO_CI: 'test',
};

/**
 * 码 → 归因（#92 返工一：按码索引，kind 由 CODE_KIND 派生，只这一份）。
 * 键 = 生产者（合并闸/派单闸）真正写进台账的码；表里没有的码 → unknown + unknownShare 计数。
 */
export const BLAME_TABLE = {
  TEST_FAILED: { role: 'implementer', stage: 'test' },
  TEST_UNVERIFIED: { role: 'lead', stage: 'merge' },
  REVIEW_REQUIRED: { role: 'lead', stage: 'merge' },
  REVIEW_STALE: { role: 'lead', stage: 'merge' },
  AUDIT_FAILED: { role: 'implementer', stage: 'implement' },
  APPROVAL_REQUIRED: { role: 'lead', stage: 'merge' },
  CONSTRAINT_FAILED: { role: 'implementer', stage: 'implement' },
  // 判不了（git 跑不动）：谁犯的判不出来 —— 故意留 unknown，进 unknownShare。
  CONSTRAINT_UNVERIFIED: { role: 'unknown', stage: 'unknown' },
  PROTECTED_CORE_UNVERIFIED: { role: 'unknown', stage: 'unknown' },
  PROTECTED_CORE_WEAKENED: { role: 'implementer', stage: 'implement' },
  MERGE_CONFLICT: { role: 'implementer', stage: 'merge' },
  USER_DRIFT: { role: 'lead', stage: 'merge' },
  COMMIT_FAILED: { role: 'lead', stage: 'dispatch' },
  STASH_FAILED: { role: 'lead', stage: 'merge' },
  // #142：副本有未提交改动 / 域外改动被拒 —— 都是实现者该自己收干净的活。
  DIRTY_COPY: { role: 'implementer', stage: 'implement' },
  COMMIT_OUT_OF_SCOPE: { role: 'implementer', stage: 'implement' },
  // #189：结论绑不上树（副本 HEAD 读不出）是合并流程的事；部分覆盖没被补验是实现者的验证没跑成。
  REVIEW_UNVERIFIED: { role: 'lead', stage: 'merge' },
  REVIEW_PARTIAL: { role: 'implementer', stage: 'test' },
  // #187：漏写覆盖率声明同样是「验证没跑成还交 PASS」，归同一栏。
  REVIEW_NO_COVERAGE: { role: 'implementer', stage: 'test' },
  // 同一工作树上的第二个合并：等前一个跑完再说，不是谁的错。
  MERGE_IN_PROGRESS: { role: 'lead', stage: 'merge' },
  // #209：扫描树的归因闭集比分支起点少了码（有人删登记换放行）。
  BLAME_TABLE_REGRESSED: { role: 'implementer', stage: 'implement' },
  // #210：合并前的祖先预判（`merge-base --is-ancestor`）。
  // 已经合过了：不是谁犯的错，是流程顺序（以前被错报成 COMMIT_FAILED「提交失败」）→ 归给闸自己。
  ALREADY_MERGED: { role: 'gate', stage: 'merge' },
  // 判不出祖先关系（分支没了 / git 跑不动）：谁犯的判不出来，与 CONSTRAINT_UNVERIFIED 同口径留 unknown。
  MERGE_BASE_UNKNOWN: { role: 'unknown', stage: 'unknown' },
  // merge --no-commit 没留下合并态却 commit 失败：现场说了才算，不猜 —— 留 unknown，进 unknownShare。
  MERGE_TREE_NOT_STAGED: { role: 'unknown', stage: 'unknown' },
  // #369：把测试闸交给 CI 是流程安排，不是谁犯的错 —— 归给闸自己（与 ALREADY_MERGED 同口径）。
  TEST_DELEGATED_TO_CI: { role: 'gate', stage: 'merge' },
};

/**
 * 本进程内这两张表的「出生时刻」（#217）：模块第一次 import 时算出来，约等于进程启动那一刻。
 * 判据表源退回宿主表时，回执要能说清它用的是哪一份 —— 同一个 sha 的代码在宿主进程里查表，
 * 查的是这份（可能是旧的），不是被扫那棵树的。
 */
export const HOST_TABLE_LOADED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString();

/**
 * 两份归因表的键集合差集（#217 对账自检）：表源不同源是设计，但差集不许静默 ——
 * 宿主表少一个码，在宿主进程内跑就会把「已登记」报成未登记（#209/#196 的 6 条假红）。
 * 入参可以是 `{}` 表也可以是 `Set`（判据读树时解析出来的是 Set）。
 * @returns {{missingInHost:string[], extraInHost:string[]}} 前者=树里有宿主没有，后者=宿主有树里没有
 */
export function tableKeyDiff(hostTable, otherKeys) {
  const keys = (t) => new Set(t instanceof Set ? t : Object.keys(t ?? {}));
  const host = keys(hostTable);
  const other = keys(otherKeys);
  return {
    missingInHost: [...other].filter((k) => !host.has(k)),
    extraInHost: [...host].filter((k) => !other.has(k)),
  };
}

/** 裸码形态：整句中文 error 不是码，不算信号（防止把句子误当归因依据）。 */
const BARE_CODE = /^[A-Z][A-Z0-9_]*$/;

/**
 * 从台账 issue 的结算信号取 `{kind, code}`。读取优先级（#92 返工一，对齐生产者）：
 * `issue.gate?.code`（合并闸写机器码的地方）→ `issue.error` 整体是裸码才算 → 否则 undefined。
 * 不新造采集通道。不在表里的码照返回（code 保留），kind 落 'unknown'。
 */
export function signalFromIssue(issue) {
  const gateCode = String(issue?.gate?.code ?? '').trim();
  if (gateCode) return { kind: CODE_KIND[gateCode] ?? 'unknown', code: gateCode };
  const code = String(issue?.error ?? '').trim();
  if (code && BARE_CODE.test(code)) return { kind: CODE_KIND[code] ?? 'unknown', code };
  return undefined;
}

/** 信号 → 归因（查表）。未映射码 → unknown/unknown + blameSource:'unknown'。 */
export function blameFromSignal(signal) {
  const code = String(signal?.code ?? '').trim();
  if (!code) return undefined;
  const hit = BLAME_TABLE[code];
  if (!hit) return { role: 'unknown', stage: 'unknown', evidence: '', source: 'unknown' };
  return { role: hit.role, stage: hit.stage, evidence: '', source: 'signal' };
}
