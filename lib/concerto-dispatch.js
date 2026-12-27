/**
 * 后台派单（纯函数 + 可注入服务，模块内不直接碰宿主）。
 *
 * 设计（用户 m18382 拍板 region 退役）：**一条 issue 一根分支一个副本**，默认并行分叉、
 * 派单时不预判冲突（照 GitHub 的做法，撞车留到合并时暴露）。
 *   - 同一条 issue 再派 → 复用它自己的持久子会话（= 往同一个 PR 推新提交）。
 *   - 另一条 issue → 新开子会话 + 新副本，互不等待。
 *   - 在飞的（RUNNING）单数 ≤ MAX_GROUPS。
 *   - 仓库级 `queue: true`（issues.json wrapper）= 整仓串行：有在飞单就不接新单。
 *
 * 归属轴是「仓库」（多仓工作区由调用方解析出 dir），不再有 region。
 *
 * 「谁是父 Agent」：子会话必须有 parent（SubagentStartRequest.parent: Agent）。
 * 本模块不自己造父 —— parent 由调用方传入（前台工作区 Agent）。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */

// 拆分结构（#115 / #121）：decide（复用判定+注入）、caps（能力校验）、bind（登记绑定）、
// prepare/send（#121 从 run 拆出的阶段子函数：锻造/分流/执行器/能力 与 起会话/落台账）、
// run（dispatchIssue 编排）、land（合并/结算）。本文件是 barrel，只做重导出。
//
// 循环依赖是既有的（concerto-heartbeat 反过来 import 本模块的 worktreeState）；
// landMerge 只在函数体内调用 forceHeartbeat，模块求值期不碰，安全。


export { MAX_GROUPS, normalizeMaxGroups, renderInjection, buildInjection, decideDispatch, deriveWriteScope, runningCount } from './concerto-dispatch-decide.js';
export { executorCaps, requiredCapsFor, softCapsFor } from './concerto-dispatch-caps.js';
export { dispatchIssue } from './concerto-dispatch-run.js';
export { bindExisting, prepareIssue } from './concerto-dispatch-bind.js';
export { buildOnMain, landMerge, settleAlreadyMerged, describeLedgerFailure, cleanupAfterPr, settleIssue, pendingMerges } from './concerto-dispatch-land.js';

/* ────────────────────────────── 自检 demo ────────────────────────────── */


export { REVIEW_VERDICTS, REVIEWER_ROLES, META_ROLES, isMetaRole, reviewIdentityOf, AUDIT_VERDICTS, AUDITOR_ROLES, auditIdentityOf, approvalIdentityOf, normalizeAudit, recordAudit, auditCriteria, buildBouncePrompt, buildAuditPrompt, buildReviewPrompt, parseVerdict, REPORT_MAX, normalizeReview, resolveReviewerOutcome, MAX_REVIEW_BOUNCES, shouldBounceReview, recordReview, recordReviewGap, reportShas, unverifiedShas } from './concerto-review.js';
export { isGitWorkTree, worktreeState, unmergedCount, unmergedCommits, ensureWorktree, gitGate, makeReviewScratch, commitWorktreePending, cleanupReviewScratch, cleanupWorkspace, removeWorktree } from './concerto-worktree.js';
export { delegatesToNpm } from './concerto-gates-npm.js';
export { mergeWorkspace } from './concerto-gates-merge.js';
export { normalizeIssueId } from './concerto-ids.js';
