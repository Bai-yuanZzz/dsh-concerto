/**
 * #264：状态机第一步 —— 状态表 + deriveState 纯函数。
 *
 * 目的只有一个：把「此刻这单算什么状态、为什么、合并闸会拿哪个码拒」收成**一张能查的表**，
 * 而不是散在 dispatch / gates-merge / gate-policy / store 里的十几条 if。
 *
 * 纪律（对应 docs/state-machine.md）：
 *   1. state 只允许台账那八个有写点的值（`lib/concerto-store.js:59` 的 STATUSES 去掉两个零写点的
 *      PLANNING/AUDITING）。别的码一律降为 `code`，不许发明第七个状态。
 *      `CHILD_LIVENESS_UNKNOWN` 是 RUNNING 的 code，不是状态。
 *   2. 纯函数：不读盘、不读 env、不改入参。事实由调用方查好传进来（child 四态、hasMark、
 *      tombstoned、review/audit/constraints、worktree…）。唯一例外：写守卫的冻结态出边身份
 *      经 `reviewIdentityOf(opts.agent)` 判（与会话标记一致，不信调用方自报身份）。
 *   3. 本单**不接线**：没有任何闸调用它，行为零变更。行序对齐真实闸序，所以将来接线时
 *      表的顺序就是闸的顺序。
 *   4. **镜像现状，不写理想策略**：行的判据逐条抄自被镜像的函数（每行注释标回 `path:line`），
 *      不按「状态机应该怎样」写。写守卫（`transitionTo`）同理 —— 它抄的是
 *      `lib/concerto-store.js:583` / `:591` 两处 return 的 if 顺序，不是一张发明出来的迁移表。
 *
 * 行怎么读：`STATE_ROWS` 每行 = 一组事实谓词（`when`）→ (state, code, blocker)。
 *   - `when` 的键全部命中才算命中，数组表示「取值属于其中之一」，函数是谓词（对归一化后的
 *     值调用，`hit` 里逐键判），缺省键 = 不关心。
 *     「事实没传」和「事实为 false」必须能被区分开 —— 否则忘了传一个字段就会静默命中错的行。
 *     缺省值的方向一律照抄被镜像的真函数：`hasMark` 的真缺省是 **true**（保守拒，
 *     `lib/concerto-dispatch-decide.js:186`），所以 `factsOf` 只把显式 `false` 当无登记；
 *     行里每个 `=== true` 都等于把缺省写成 false，加字段前先回真函数确认缺省方向。
 *   - `state: null` = 保留台账里的状态（deriveState 不发明状态）。
 *   - `blocker` 只回答「按当前事实合并会不会拒、以哪个码拒」；不涉及合并的行是 null。
 *
 * 自检：node lib/concerto-state.js
 */

import { reviewIdentityOf } from './concerto-review-identity.js';

/** 台账状态全集（八个有写点的值）。PLANNING/AUDITING 零写点，这里不列 —— 见文档 §1。 */
export const STATES = ['READY', 'RUNNING', 'REVIEW', 'APPROVING', 'DONE', 'FAILED', 'TRIAGING', 'PARKED'];

/** 写被拒的三个码（lib/concerto-store.js:617 / :639 / :649）。终态写不进去、也不许回退、冻结态出边只认主 Agent。 */
export const WRITE_REFUSALS = {
  CLOSED: 'ISSUE_ALREADY_CLOSED',
  REGRESSION: 'ISSUE_STATUS_REGRESSION',
  FROZEN: 'REOPEN_APPROVAL_REQUIRED',
};

/**
 * #400：冻结态清单 —— 全仓唯一一份。真实闸（`lib/concerto-store.js` 的 governanceExit）、
 * 镜像（本文件 transitionTo）、cancel 预检（runtime / watcher-command）、写权字段预检
 * （`lib/concerto-dispatch-bind.js` 的 bindExisting）都读这里；别再抄第二份字面量。
 */
export const FROZEN_STATUSES = ['PARKED', 'TRIAGING'];

/** status 是否冻结态（空白/大小写不敏感）。 */
export function isFrozenStatus(status) {
  return FROZEN_STATUSES.includes(String(status ?? '').trim().toUpperCase());
}

/** 合并闸只对这两个状态有意义：到了合并阶段才轮到 gates-merge 说话。 */
const AT_MERGE = ['REVIEW', 'APPROVING'];

/**
 * 事实 → (state, code, blocker) 的行表。行序 = 真实判定顺序
 * （`lib/concerto-gates-merge.js` 的 `mergeWorkspace`：入场 → 审校/审计/判据/放行 → 现场）。
 *
 * 每行尾注是**符号锚** `path#函数名[/内层地标]`，不是行号（#370）：行号随主干往前挪一次就全废，
 * 符号名不会。`scripts/audit-state-table.mjs` 的锚体检把符号解析成「定义 → 该块结束」的区间再判码，
 * 符号改名/删除 = 锚失效 = FAIL。`/` 分段给同名内层函数/地标用（`mergeWorkspace/gateReview`）。
 */
export const STATE_ROWS = [
  // ---- 入场 ----
  { when: { hasId: false }, state: null, code: 'NO_ISSUE_ID', blocker: 'NO_ISSUE_ID' }, // #mergeWorkspace
  // #mergeWorkspace/mergedAt：**只有**「mergeCommit 在册 **且** status 就是 DONE」才是 ALREADY_MERGED。
  // 旧表用「任意状态带 sha」算落地，把 #50（FAILED + 悬挂 sha + 空 worktree）判成 DONE ——
  // 闸根本不会这么说：它对 #50 会在 #mergeWorkspace/mergedHint 回 NO_WORKSPACE。
  { when: { status: 'DONE', mergeCommit: true }, state: 'DONE', code: 'ALREADY_MERGED', blocker: 'ALREADY_MERGED' },
  // 中止单是**拒**不是写：闸只 `return ISSUE_ABANDONED`（`mergeWorkspace` 入场），台账状态不动，所以 `state: null`
  // 保留原值（DONE 的中止单仍回 DONE）。`abandoned` 只看 `closedReason` —— 与 `mergeWorkspace` 的入场判断逐字相同，
  // 台账脏（非 DONE + abandoned）时表也必须跟着拒，别再自己加一个 `status === 'DONE'`。
  { when: { abandoned: true }, state: null, code: 'ISSUE_ABANDONED', blocker: 'ISSUE_ABANDONED' }, // #mergeWorkspace/mergedAt
  // DONE 但台账没有 mergeCommit（旧台账遗留）：闸不会答 ALREADY_MERGED，`#mergeWorkspace/mergedHint` 的 `!issue.worktree`
  // 先答 NO_WORKSPACE。有副本的同类脏台账不建模（§6）—— 只有「没副本」这一步是确定结论。
  { when: { status: 'DONE', mergeCommit: false, worktree: 'missing' }, state: null, code: 'NO_WORKSPACE', blocker: 'NO_WORKSPACE' }, // #mergeWorkspace/mergedHint
  { when: { status: 'FAILED' }, state: null, code: null, blocker: null }, // 终态，等 reopen（isRedoable 只认 FAILED）

  // ---- 判活（dispatch 层，lib/concerto-dispatch-decide.js#decideReuse） ----
  // 判活只在这单「还在跑」时才问：REVIEW/APPROVING 的权威是合并闸，不是会话死活。
  // 墓碑优先于登记：有墓碑且不是 DEAD → 拒绝（#decideReuse）。DEAD 放行去换绑。
  {
    when: { status: 'RUNNING', tombstoned: true, child: ['', 'LIVE', 'RESUMABLE', 'UNKNOWN'] },
    state: 'RUNNING', code: 'CHILD_TOMBSTONED', blocker: null, // #decideReuse
  },
  { when: { status: 'RUNNING', child: 'LIVE' }, state: 'RUNNING', code: null, blocker: null }, // #decideReuse 复用
  // RESUMABLE 不拦派单（decide 返回 action:'reuse'，`#decideReuse`）；有码是因为 `set` 换绑要拒 CHILD_RESUMABLE（lib/concerto-writer.js#resumable）。
  { when: { status: 'RUNNING', child: 'RESUMABLE' }, state: 'RUNNING', code: 'CHILD_RESUMABLE', blocker: null },
  // #244：无登记 + 无墓碑 + 判不出死活 → 孤儿换绑（rebind.orphan，无拒码）。
  {
    when: { status: 'RUNNING', child: 'UNKNOWN', hasMark: false, tombstoned: false },
    state: 'RUNNING', code: null, blocker: null,
  }, // #decideReuse
  { when: { status: 'RUNNING', child: 'UNKNOWN' }, state: 'RUNNING', code: 'CHILD_LIVENESS_UNKNOWN', blocker: null }, // #decideReuse
  { when: { status: 'RUNNING', child: 'DEAD' }, state: 'RUNNING', code: null, blocker: null }, // #decideReuse 换绑
  { when: { status: 'RUNNING' }, state: 'RUNNING', code: null, blocker: null }, // 没探过活：不猜

  // ---- 还没开工 ----
  { when: { status: 'READY' }, state: null, code: null, blocker: null },

  // ---- 合并闸·入场：副本存在性在最前（#mergeWorkspace/mergedHint），早于审校/审计/判据 ----
  // 空 worktree 或目录不在 → NO_WORKSPACE（#mergeWorkspace/mergedHint）；#50 那种「FAILED + 空副本」真要合，
  // 闸回的就是这个码。表里仍只在合并阶段问它：FAILED 是终态（上一行），不冒充合并现场。
  { when: { status: AT_MERGE, worktree: 'missing' }, state: null, code: 'NO_WORKSPACE', blocker: 'NO_WORKSPACE' },
  // 空壳副本 → ALREADY_MERGED（#mergeWorkspace/mergedHint）：副本已拆，拿不出改动；状态不动，出路是重建副本或开回归单。
  { when: { status: AT_MERGE, worktree: 'shell' }, state: null, code: 'ALREADY_MERGED', blocker: 'ALREADY_MERGED' },

  // ---- 合并闸：审校 → 审计 → 判据 → 放行判定 ----
  // 审校只认 `verdict === 'PASS'`（`#mergeWorkspace/gateReview`，同口径 `lib/concerto-gate-policy.js#decideRelease`）：不是枚举豁免 ——
  // `WARN` / 非法值（`PENDING`）/ 空（没派过审校）一律拒，别让非法值从枚举缝里漏到下一道闸。
  { when: { status: AT_MERGE, review: (verdict) => verdict !== 'PASS' }, state: null, code: 'REVIEW_REQUIRED', blocker: 'REVIEW_REQUIRED' }, // #mergeWorkspace/gateReview
  { when: { status: AT_MERGE, reviewDirty: true }, state: null, code: 'REVIEW_STALE', blocker: 'REVIEW_STALE' }, // #mergeWorkspace/reviewDirty
  // 读不出副本 HEAD 只在**审校结论绑了 sha** 时才拒：真闸先取 `review.headSha ?? review.sha`（#mergeWorkspace/reviewedSha），
  // 为空就走 legacy 放行（#mergeWorkspace/reviewedSha），读不读得出 HEAD 根本不问。少这一维会把老台账/PASS 误报成拒。
  { when: { status: AT_MERGE, reviewShaBound: true, headUnreadable: true }, state: null, code: 'REVIEW_UNVERIFIED', blocker: 'REVIEW_UNVERIFIED' }, // #mergeWorkspace/reviewedSha
  { when: { status: AT_MERGE, reviewShaStale: true }, state: null, code: 'REVIEW_STALE', blocker: 'REVIEW_STALE' }, // #mergeWorkspace/reviewedSha
  { when: { status: AT_MERGE, audit: 'FAIL' }, state: null, code: 'AUDIT_FAILED', blocker: 'AUDIT_FAILED' }, // #mergeWorkspace/auditFailed
  { when: { status: AT_MERGE, constraints: ['', 'UNKNOWN'] }, state: null, code: 'CONSTRAINT_UNVERIFIED', blocker: 'CONSTRAINT_UNVERIFIED' }, // gate-policy#decideRelease
  { when: { status: AT_MERGE, constraints: 'FAIL' }, state: null, code: 'CONSTRAINT_FAILED', blocker: 'CONSTRAINT_FAILED' }, // gate-policy#decideRelease
  // 放行判定（`#mergeWorkspace/decision`）：`needsApproval`（`#mergeWorkspace/needsApproval` = `decision.action==='approve'` 或账本已停在
  // APPROVING）为真且 `approve !== true` 就拒，并写回 APPROVING（`#mergeWorkspace/approver`）。
  // **`approve` 不是终态**：它只让 `#mergeWorkspace/needsApproval` 那道拒绝不再命中，之后的现场闸（`#mergeWorkspace/inFlightSha` 起：
  // MERGE_IN_PROGRESS / DIRTY_COPY / USER_DRIFT / MERGE_CONFLICT / TEST_FAILED…）照样**无条件**继续跑。
  // 所以开关行的正确形态是「给被解除的那几行加 `approve: false`」，终态由末尾的
  // `status: AT_MERGE → DONE` 兜底。写成 `approve:true → DONE` 会把整段现场闸吞掉 ——
  // 审校实测：`{approve:true, conflict:true}` 被判 DONE，真闸答 MERGE_CONFLICT。
  // 与被解除的高危/敏感两行同形：账本停在 APPROVING 时 `alreadyApproving`（#mergeWorkspace/alreadyApproving）→ needsApproval（#mergeWorkspace/needsApproval），
  // 没 approve=true 才命中（approve=true 落到现场段，由末尾兜底成 DONE）。
  { when: { status: 'APPROVING', approve: false }, state: 'APPROVING', code: 'APPROVAL_REQUIRED', blocker: 'APPROVAL_REQUIRED' }, // #mergeWorkspace/approver
  { when: { status: AT_MERGE, high: true, approve: false }, state: 'APPROVING', code: 'APPROVAL_REQUIRED', blocker: 'APPROVAL_REQUIRED' }, // #mergeWorkspace/approver
  { when: { status: AT_MERGE, sensitive: true, approve: false }, state: 'APPROVING', code: 'APPROVAL_REQUIRED', blocker: 'APPROVAL_REQUIRED' }, // #mergeWorkspace/approver / gate-policy#decideRelease

  // ---- 合并闸：现场（提交 → 祖先 → 测试计划 → 覆盖率 → 漂移 → 冲突） ----
  { when: { status: AT_MERGE, mergeInProgress: true }, state: null, code: 'MERGE_IN_PROGRESS', blocker: 'MERGE_IN_PROGRESS' }, // #mergeWorkspace/inFlightSha
  { when: { status: AT_MERGE, copyUnreadable: true }, state: null, code: 'COMMIT_FAILED', blocker: 'COMMIT_FAILED' }, // #mergeWorkspace/pendingScan
  { when: { status: AT_MERGE, copyDirty: true }, state: null, code: 'DIRTY_COPY', blocker: 'DIRTY_COPY' }, // #mergeWorkspace/pendingScan
  // #mergeWorkspace/rereadMerged → rereadMerged：闸跑到这里会现读台账，`isLanded`（DONE 非 abandoned **或** 有 sha）
  // 就说「已合并，别的闸结论作废」。这条排在脏副本之后、祖先预判之前，与真实调用点同序。
  { when: { status: AT_MERGE, mergeCommit: true }, state: 'DONE', code: 'ALREADY_MERGED', blocker: 'ALREADY_MERGED' }, // #mergeWorkspace/rereadMerged
  { when: { status: AT_MERGE, mergeBaseUnknown: true }, state: null, code: 'MERGE_BASE_UNKNOWN', blocker: 'MERGE_BASE_UNKNOWN' }, // #mergeWorkspace/ancestry
  { when: { status: AT_MERGE, testsUnverified: true }, state: null, code: 'TEST_UNVERIFIED', blocker: 'TEST_UNVERIFIED' }, // #mergeWorkspace/testPlan
  // 部分覆盖只在**沙箱没被钉住**时拒（`#mergeWorkspace/spawnBlocked`）。`spawnBlocked === true`（`#mergeWorkspace/spawnBlocked`，插件落的沙箱事实）
  // 时不在这里拒，交给测试闸补验（`#mergeWorkspace/testPlan`）—— 审校钉受限沙箱是默认形态，漏这一维
  // 会把几乎每张单都判成「必须重审」。
  // 上限：`#mergeWorkspace/spawnBlocked` 里「一条都没执行」是无条件拒，表里没单列该维（见 docs/state-machine.md §6）。
  { when: { status: AT_MERGE, reviewPartial: true, spawnBlocked: false }, state: null, code: 'REVIEW_PARTIAL', blocker: 'REVIEW_PARTIAL' }, // #mergeWorkspace/testPlan
  { when: { status: AT_MERGE, reviewNoCoverage: true }, state: null, code: 'REVIEW_NO_COVERAGE', blocker: 'REVIEW_NO_COVERAGE' }, // #mergeWorkspace/hasBody
  { when: { status: AT_MERGE, drift: true }, state: null, code: 'USER_DRIFT', blocker: 'USER_DRIFT' }, // #mergeWorkspace/dirtyLines
  { when: { status: AT_MERGE, stashFailed: true }, state: null, code: 'STASH_FAILED', blocker: 'STASH_FAILED' }, // #mergeWorkspace/stash
  { when: { status: AT_MERGE, conflict: true }, state: null, code: 'MERGE_CONFLICT', blocker: 'MERGE_CONFLICT' }, // #mergeWorkspace/conflicts
  { when: { status: AT_MERGE, testsFailed: true }, state: null, code: 'TEST_FAILED', blocker: 'TEST_FAILED' }, // #mergeWorkspace/changedCount
  { when: { status: AT_MERGE, mergeTreeNotStaged: true }, state: null, code: 'MERGE_TREE_NOT_STAGED', blocker: 'MERGE_TREE_NOT_STAGED' }, // #mergeWorkspace/stillMerging
  { when: { status: AT_MERGE, commitFailed: true }, state: null, code: 'COMMIT_FAILED', blocker: 'COMMIT_FAILED' }, // #mergeWorkspace/committed
  // 上面全部落空 = 合并闸不会拒 → 落地。
  { when: { status: AT_MERGE }, state: 'DONE', code: null, blocker: null },

  // ---- 兜底：状态不认识（或已知但没给事实）→ 照实保留，不猜 ----
  { when: {}, state: null, code: null, blocker: null },
];

const up = (v) => String(v ?? '').trim().toUpperCase();

/** 事实归一化：只认肯定式布尔，字符串一律大写，其余原样当字符串比。 */
function factsOf(record = {}, facts = {}) {
  const status = up(record?.status);
  const worktree = String(facts?.worktree ?? '').trim().toLowerCase();
  return {
    hasId: record?.id !== undefined && record?.id !== null && String(record.id) !== '',
    // :210 逐字镜像：只判 closedReason（trim 后精确等于小写 `abandoned`），**不看 status**。
    // 台账脏（非 DONE + abandoned）时闸照样答 ISSUE_ABANDONED，表不能当普通流程走。
    abandoned: String(record?.closedReason ?? '').trim() === 'abandoned',
    status,
    // 三个平级事实，不再合成一个 `landed`：合并闸在 :197 要的是「sha **且** DONE」，
    // 在 :392 的 rereadMerged 才认「DONE 非 abandoned **或** sha」，顺序不同、口径不同。
    mergeCommit: String(record?.mergeCommit ?? '').trim() !== '',
    child: up(facts?.child),
    // 缺省方向照抄真函数：`decideReuse` 的 `hasMark = true`（lib/concerto-dispatch-decide.js:186）是
    // 「保守拒」，**没传 ≠ 没有登记**。只有显式 false 才走 #244 的孤儿换绑那条路。
    hasMark: facts?.hasMark !== false,
    tombstoned: facts?.tombstoned === true,
    // 审校 verdict 是**逐字**比较，不做大写归一：真闸的 `normalizeReview` 只 trim、不 upper，
    // 小写 `pass` 会被它判成非法（lib/concerto-review-parse.js:77-80）→ `review` 为 null → :412 拒。
    // 这里 upper 一下就会比真闸松，非法值反而从表里漏过去。
    review: String(facts?.review?.verdict ?? facts?.review ?? '').trim(),
    // gates-merge:883 的沙箱事实：只认插件落的那一份（`review.sandbox.spawnBlocked === true`）。
    // 它是「审校能不能起带管道的子进程」，不是审校者自述 —— 决定部分覆盖是拒还是交测试闸补验。
    spawnBlocked: facts?.review?.sandbox?.spawnBlocked === true,
    reviewDirty: facts?.review?.dirty === true,
    reviewShaStale: facts?.reviewShaStale === true,
    headUnreadable: facts?.headUnreadable === true,
    // gates-merge:492 的取值口径：有 headSha 认 headSha，其次 sha（手写/老台账可能只有一个）。
    // 没有 sha 的 PASS 走 legacy 放行（:493-:494），不进 REVIEW_UNVERIFIED。
    reviewShaBound: String(facts?.review?.headSha ?? facts?.review?.sha ?? '').trim() !== '',
    audit: up(facts?.audit?.verdict ?? facts?.audit),
    constraints: up(facts?.constraints?.verdict ?? facts?.constraints),
    high: facts?.high === true,
    sensitive: facts?.sensitive === true,
    approve: facts?.approve === true,
    // missing（字段空或目录不在）/ shell（空壳副本，:238）/ present / ''（没查）
    worktree: ['missing', 'shell', 'present'].includes(worktree) ? worktree : '',
    mergeInProgress: facts?.mergeInProgress === true,
    copyUnreadable: facts?.copyUnreadable === true,
    copyDirty: facts?.copyDirty === true,
    mergeBaseUnknown: facts?.mergeBaseUnknown === true,
    testsUnverified: facts?.testsUnverified === true,
    testsFailed: facts?.testsFailed === true,
    reviewPartial: facts?.reviewPartial === true,
    reviewNoCoverage: facts?.reviewNoCoverage === true,
    drift: facts?.drift === true,
    stashFailed: facts?.stashFailed === true,
    conflict: facts?.conflict === true,
    mergeTreeNotStaged: facts?.mergeTreeNotStaged === true,
    commitFailed: facts?.commitFailed === true,
  };
}

function hit(when, f) {
  for (const [key, want] of Object.entries(when)) {
    const got = f[key];
    if (Array.isArray(want)) {
      if (!want.map((w) => up(w)).includes(up(got))) return false;
    } else if (typeof want === 'function') {
      // 谓词：接的是 factsOf 归一化后的值（字符串已 trim+大写），行里直接写「不许是 PASS」这种判定。
      if (!want(got)) return false;
    } else if (typeof want === 'boolean') {
      if (got !== want) return false;
    } else if (up(got) !== up(want)) {
      return false;
    }
  }
  return true;
}

/**
 * 事实 → {state, code, blocker}。纯函数：同样入参连调两次深相等，入参不被修改。
 * @param {object} record 台账行（只用 status / id / closedReason / mergeCommit）
 * @param {object} facts  调用方查好的事实（见 factsOf）
 */
export function deriveState(record = {}, facts = {}) {
  const f = factsOf(record, facts);
  const row = STATE_ROWS.find((r) => hit(r.when, f)) ?? { state: null, code: null, blocker: null };
  return { state: row.state ?? (f.status || null), code: row.code, blocker: row.blocker };
}

/**
 * 台账写守卫的镜像。**逐支照抄** `lib/concerto-store.js` 的 applyIssuePatch（:583 → :591），
 * 不写「迁移表」：真实守卫两条 return 里含着 `want !== prevStatus`、`mayReopen` 这类比较谓词，
 * 数据行表表达不了它们，硬做只会再造一张幻想表（本单第一版就是这么错的）。
 *
 * 顺序即判据：先「已结束单不许被普通写翻回去」，再「RUNNING 不许被普通写打回 READY」，
 * 两条都按同样的放行开关（reopen / force / origin:'rollback' / source:'remote'）判定。
 *
 * @param {object} record 台账行（status / closedReason / mergeCommit）
 * @param {string} next 想写的状态；undefined = 不带 status 的写（守卫不过问）
 * @param {object} opts { reopen, force, origin, source } —— 与 applyIssuePatch 的 opts 同名同义
 * @returns {{ok:boolean, code:string|null, state:string}} 被拒时 state 是「保持原值」
 */
export function transitionTo(record = {}, next, opts = {}) {
  const prev = up(record?.status);
  const want = next === undefined ? undefined : up(next);
  const reopen = opts?.reopen === true;
  // #326/#330：PARKED/TRIAGING 冻结态，普通状态出边只认主 Agent（applyIssuePatch 的 governanceExit）；
  // 插件内部自动搁置走 store 私有通道，普通 opts（含 system）无法绕过。身份判定复用真闸同一个
  // reviewIdentityOf（标记优先于会话头，worker 伪造根会话头也过不去）。
  const frozenExit = isFrozenStatus(prev) && want !== undefined && want !== prev;
  if (frozenExit && reviewIdentityOf(opts?.agent).role !== 'main') {
    return { ok: false, code: WRITE_REFUSALS.FROZEN, state: prev };
  }
  // :580-583 mayReopen：reopen 只是请求，能不能重开看 prev —— 可重做只有 FAILED / 中止单 /
  // 远端权威 / 领取回滚四种。DONE（非中止）即使传 reopen:true 也不算（:930-932 已钉死）。
  const mayReopen = reopen && (
    prev === 'FAILED'
    || String(record?.closedReason ?? '').trim() === 'abandoned'
    || opts?.source === 'remote'
    || opts?.origin === 'rollback'
  );
  // :583 isClosed = DONE / FAILED / mergeCommit 在册；同态写（want === prev）与写 DONE 放行。
  const closed = prev === 'DONE' || prev === 'FAILED' || String(record?.mergeCommit ?? '').trim() !== '';
  if (closed && !mayReopen && want !== undefined && want !== 'DONE' && want !== prev) {
    return { ok: false, code: WRITE_REFUSALS.CLOSED, state: prev };
  }
  // :591-594 未落地行的单调性：RUNNING → READY 只有显式放行开关才许走。
  if (prev === 'RUNNING' && want === 'READY'
    && !reopen && opts?.force !== true
    && String(opts?.origin ?? '') !== 'rollback' && String(opts?.source ?? '') !== 'remote') {
    return { ok: false, code: WRITE_REFUSALS.REGRESSION, state: prev };
  }
  return { ok: true, code: null, state: want === undefined ? prev : want };
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-state.js
// ---------------------------------------------------------------------------
function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

export function demo() {
  // 1 #182：墓碑优先于登记 —— 有墓碑、孩子判不活 → 拒，不许拿墓碑当活人用
  const tomb = deriveState({ id: '182', status: 'RUNNING' }, { child: 'LIVE', tombstoned: true });
  assert(tomb.code === 'CHILD_TOMBSTONED' && tomb.state === 'RUNNING', '#182 墓碑 → CHILD_TOMBSTONED');

  // 2 #224：登记还在、会话没在跑但没结算 → 能续跑，不换绑
  assert(deriveState({ id: '224', status: 'RUNNING' }, { child: 'RESUMABLE' }).code === 'CHILD_RESUMABLE', '#224 RESUMABLE');

  // 3 #244：有登记但判不出死活 → CHILD_LIVENESS_UNKNOWN；无登记无墓碑才是孤儿换绑（无拒码）
  const unknownMarked = deriveState({ id: '244', status: 'RUNNING' }, { child: 'UNKNOWN', hasMark: true });
  assert(unknownMarked.code === 'CHILD_LIVENESS_UNKNOWN', '#244 有登记 UNKNOWN 三拒');
  const orphan = deriveState({ id: '244', status: 'RUNNING' }, { child: 'UNKNOWN', hasMark: false, tombstoned: false });
  assert(orphan.code === null && orphan.state === 'RUNNING', '#244 孤儿换绑没有拒码');
  // 缺省方向照抄 decideReuse 的 `hasMark = true`：忘了传不是「没有登记」
  assert(deriveState({ id: '244', status: 'RUNNING' }, { child: 'UNKNOWN' }).code === 'CHILD_LIVENESS_UNKNOWN',
    'hasMark 未传 → 真函数缺省 true，回 CHILD_LIVENESS_UNKNOWN（不是孤儿放行）');

  // 4 ALREADY_MERGED 的两条真实口径（:197 与 :392 各一条，别混）：
  //    ① DONE + sha → 入场就 ALREADY_MERGED；
  //    ② REVIEW + 悬挂 sha + 空副本 → NO_WORKSPACE（不是 ALREADY_MERGED，闸在 :228 先说话）。
  const landedDone = deriveState({ id: '86', status: 'DONE', mergeCommit: 'abc1234' }, { worktree: 'missing' });
  assert(landedDone.state === 'DONE' && landedDone.blocker === 'ALREADY_MERGED', 'DONE + sha → ALREADY_MERGED');
  const dangling = deriveState({ id: '50', status: 'FAILED', mergeCommit: 'c5f0761' }, { worktree: 'missing' });
  assert(dangling.state === 'FAILED' && dangling.code === null, '#50 FAILED + 悬挂 sha + 空副本 不算落地');
  const reviewNoCopy = deriveState({ id: '50', status: 'REVIEW', mergeCommit: 'c5f0761' }, { worktree: 'missing' });
  assert(reviewNoCopy.code === 'NO_WORKSPACE', '合并阶段的空副本 → NO_WORKSPACE（空 worktree 在审校之前）');
  // DONE 但台账没有 sha（旧台账遗留）+ 无副本 → :228 先答 NO_WORKSPACE，不是 ALREADY_MERGED
  const legacyDone = deriveState({ id: '114', status: 'DONE' }, { worktree: 'missing' });
  assert(legacyDone.state === 'DONE' && legacyDone.code === 'NO_WORKSPACE', 'DONE 无 sha 无副本 → NO_WORKSPACE');

  // 5 APPROVING：人工级高危不许合并，转 APPROVING，不是新状态
  const pass = { verdict: 'PASS' };
  const gate = { review: pass, audit: pass, constraints: { verdict: 'PASS' }, worktree: 'present', high: true };
  const approving = deriveState({ id: '261', status: 'REVIEW' }, gate);
  assert(approving.state === 'APPROVING' && approving.code === 'APPROVAL_REQUIRED', '高危 → APPROVING/APPROVAL_REQUIRED');
  assert(STATES.includes(approving.state), 'APPROVING 是六个台账状态之一');

  // 5b 账本已停在 APPROVING（全通、没传 approve）→ 再拒一次（:643-657）；approve:true 才走到 DONE
  const sticky = deriveState({ id: '261', status: 'APPROVING' }, { ...gate, high: false });
  assert(sticky.state === 'APPROVING' && sticky.code === 'APPROVAL_REQUIRED', 'APPROVING + 无 approve → 再拒');
  const approved = deriveState({ id: '261', status: 'APPROVING' }, { ...gate, high: false, approve: true });
  assert(approved.state === 'DONE' && approved.code === null, 'APPROVING + approve:true → DONE');

  // 5c 人工放行只解除放行拒绝：approve:true 时高危/敏感两行不命中，合并继续往下走
  assert(deriveState({ id: '261', status: 'REVIEW' }, { ...gate, approve: true }).state === 'DONE',
    'high + approve:true → 放行（approve 行必须排在高危/敏感之前）');

  // 5d approve 不是终态：现场闸在放行判定之后，照跑。审校实测的阻断项（approve 行曾直接给 DONE，
  //    把 MERGE_CONFLICT/DIRTY_COPY/TEST_FAILED 整段吞掉）。
  const released = { ...gate, high: false, approve: true };
  assert(deriveState({ id: '261', status: 'REVIEW' }, { ...released, conflict: true }).code === 'MERGE_CONFLICT',
    'approve:true + conflict → MERGE_CONFLICT（不被 DONE 吞掉）');
  assert(deriveState({ id: '261', status: 'REVIEW' }, { ...released, copyDirty: true }).code === 'DIRTY_COPY',
    'approve:true + copyDirty → DIRTY_COPY');
  assert(deriveState({ id: '261', status: 'REVIEW' }, { ...released, testsFailed: true }).code === 'TEST_FAILED',
    'approve:true + testsFailed → TEST_FAILED');

  // 5e 读不出副本 HEAD 只在审校结论绑了 sha 时才拒（:492-:496）；没有 sha 的老 PASS 走 legacy 放行
  const passBound = { verdict: 'PASS', sha: 'abc1234' };
  assert(deriveState({ id: '261', status: 'REVIEW' },
    { ...gate, high: false, review: passBound, headUnreadable: true }).code === 'REVIEW_UNVERIFIED',
  '有 sha + HEAD 读不出 → REVIEW_UNVERIFIED');
  assert(deriveState({ id: '261', status: 'REVIEW' },
    { ...gate, high: false, headUnreadable: true }).state === 'DONE',
  '没有 sha 的老 PASS + HEAD 读不出 → legacy 放行（不误报 REVIEW_UNVERIFIED）');

  // 6 闸序：缺审校 + 判据 FAIL → REVIEW_REQUIRED（不是 CONSTRAINT_FAILED）
  const noReview = deriveState({ id: '11', status: 'REVIEW' }, { constraints: { verdict: 'FAIL' }, worktree: 'present' });
  assert(noReview.blocker === 'REVIEW_REQUIRED', '闸序：审校非 PASS 排最前');

  // 7 全通 → DONE
  const clean = deriveState({ id: '1', status: 'REVIEW' }, { ...gate, high: false });
  assert(clean.state === 'DONE' && clean.code === null && clean.blocker === null, '全通 → DONE');

  // 8 FAILED 是终态：不发明码、不自己爬回 RUNNING
  assert(deriveState({ id: '19', status: 'FAILED' }, {}).state === 'FAILED', 'FAILED 保持 FAILED');

  // 9 纯函数：同参两次深相等、不改入参
  const rec = { id: '7', status: 'REVIEW' };
  const f = { review: pass, audit: pass, constraints: { verdict: 'PASS' }, worktree: 'present' };
  assert(JSON.stringify(deriveState(rec, f)) === JSON.stringify(deriveState(rec, f)), '纯函数：两次深相等');
  assert(rec.status === 'REVIEW' && f.review === pass, '不修改入参');

  // 10 表完整性：每行 state 要么保留台账、要么是六个值之一
  for (const row of STATE_ROWS) assert(row.state === null || STATES.includes(row.state), `行 state 非法：${row.code}`);

  // 11 写守卫镜像（逐条对 lib/concerto-store.js 的真实现场，见文件末尾的矩阵测试）：
  assert(transitionTo({ status: 'DONE' }, 'REVIEW').code === 'ISSUE_ALREADY_CLOSED', 'DONE 不许被打回 REVIEW');
  assert(transitionTo({ status: 'DONE' }, 'DONE').ok === true, 'DONE→DONE 幂等重写放行（:583 判 want!==prev）');
  assert(transitionTo({ status: 'DONE' }, 'READY', { reopen: true }).code === 'ISSUE_ALREADY_CLOSED',
    'DONE + reopen:true 仍是拒（isRedoable 只认 FAILED，:580-583）');
  assert(transitionTo({ status: 'DONE', closedReason: 'abandoned' }, 'READY', { reopen: true }).ok === true,
    '中止单 reopen 可重开（:581）');
  assert(transitionTo({ status: 'FAILED' }, 'RUNNING', { reopen: true }).ok === true, 'FAILED reopen 可重做（:580 isRedoable）');
  assert(transitionTo({ status: 'FAILED' }, 'DONE').ok === true, 'FAILED→DONE 放行（:583 只拦改别的态）');
  assert(transitionTo({ status: 'REVIEW', mergeCommit: 'abc123' }, 'DONE').ok === true, '合并窗口里写 DONE 放行（:583）');
  assert(transitionTo({ status: 'REVIEW' }, 'READY').ok === true, 'REVIEW→READY 放行（真实只拦 RUNNING→READY）');
  assert(transitionTo({ status: 'RUNNING' }, 'READY').code === 'ISSUE_STATUS_REGRESSION', 'RUNNING 不许回 READY（:591）');
  assert(transitionTo({ status: 'RUNNING' }, 'READY', { reopen: true }).ok === true, 'reopen 是 RUNNING→READY 的放行开关（:592）');
  assert(transitionTo({ status: 'RUNNING' }, undefined).ok === true, '不带 status 的写守卫不过问');

  // 12 #265：三条「表抄得不像真闸」的修正，逐条按被镜像的行取现场
  // 12a 中止单只认 closedReason（:210）：台账脏（非 DONE + abandoned）也答 ISSUE_ABANDONED，且不改状态
  const dirtyAbandoned = deriveState({ id: '257', status: 'REVIEW', closedReason: 'abandoned' }, { worktree: 'present' });
  assert(dirtyAbandoned.code === 'ISSUE_ABANDONED' && dirtyAbandoned.state === 'REVIEW',
    '非 DONE + abandoned → ISSUE_ABANDONED（状态保留台账值）');
  // 12b 审校只认 PASS（:412）：非法 verdict 不许从枚举缝里漏到下一道闸
  assert(deriveState({ id: '265', status: 'REVIEW' },
    { worktree: 'present', review: { verdict: 'PENDING' } }).code === 'REVIEW_REQUIRED',
  '非法 verdict（PENDING）→ REVIEW_REQUIRED，不是 CONSTRAINT_UNVERIFIED');
  // 12c 沙箱被钉住（spawnBlocked，:883 / :919）时部分覆盖不拒，交测试闸补验
  assert(deriveState({ id: '176', status: 'REVIEW' },
    { ...gate, high: false, review: { ...pass, sandbox: { spawnBlocked: true } }, reviewPartial: true }).state === 'DONE',
  'spawnBlocked + 部分覆盖 → 交测试闸补验（不在 :919 拒）');
  assert(deriveState({ id: '176', status: 'REVIEW' },
    { ...gate, high: false, reviewPartial: true }).code === 'REVIEW_PARTIAL',
  '没有沙箱事实（spawnBlocked 不是 true）→ 照旧 REVIEW_PARTIAL');

  console.log('concerto-state: demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('concerto-state.js')) {
  demo();
}
