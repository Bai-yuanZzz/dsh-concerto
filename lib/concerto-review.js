/**
 * 审校与审计：角色身份、结论归一、任务书、回写与报告 sha 核验。
 *
 * 从 lib/concerto-dispatch.js 拆分而来（#89）；再按职责拆成四个模块（#117），
 * 本文件只剩导出簿记，对外导出面未变。
 */

export {
  REVIEW_VERDICTS, REVIEWER_ROLES, META_ROLES, isMetaRole, reviewIdentityOf,
  AUDIT_VERDICTS, AUDITOR_ROLES, auditIdentityOf, approvalIdentityOf, skipIdentityOf,
} from './concerto-review-identity.js';

export {
  parseVerdict, parseProbeAudit, normalizeReview, normalizeAudit, REPORT_MAX,
} from './concerto-review-parse.js';

export {
  resolveReviewerOutcome, MAX_REVIEW_BOUNCES, shouldBounceReview,
  buildReviewPrompt, buildAuditPrompt, buildBouncePrompt, auditCriteria,
} from './concerto-review-bounce.js';

export {
  recordReview, recordAudit, recordReviewGap, reportShas, unverifiedShas,
} from './concerto-review-record.js';
