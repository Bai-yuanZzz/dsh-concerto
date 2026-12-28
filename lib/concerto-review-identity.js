/**
 * 审校与审计的身份判定：谁能写 review、谁能写 audit、谁能 approve。
 *
 * 从 lib/concerto-review.js 拆分而来（#117），纯搬家，未改逻辑。
 */

import { markOf, sessionIdOf } from './session-roles.js';

export const REVIEW_VERDICTS = ['PASS', 'FAIL'];

/**
 * 谁有权写审校结论（白名单）。实现者的真实标记是 worker，不在名单里。
 * 这两个身份都不能由调用方自称：`reviewer` 只能由 dispatch 现场铸出（它自己起会话、
 * 自己写标记），`main` 只能由 reviewIdentityOf 从宿主给的会话头判出来（根会话）。
 */
export const REVIEWER_ROLES = ['reviewer', 'main'];

/**
 * 「元角色」= 不产出代码、只对别人的改动下结论的角色（审校 + 审计）。
 * 它们共享三条待遇：任务书由插件铸、只读沙箱、不受在飞单数/分组闸阻挡。
 */
export const META_ROLES = ['reviewer', 'auditor'];

/** @param {string} role @returns {boolean} */
export function isMetaRole(role) {
  return META_ROLES.includes(String(role ?? '').trim());
}

/**
 * 判定「这次调用是哪个身份在写 review」—— **只认插件自己知道的事实**，不认调用方传参。
 *   - 会话标记里是 reviewer：插件 dispatch 时自己铸的会话，唯一可信的审校身份；
 *   - 会话标记里是 worker：dispatch / set 登记的实现者；
 *   - 没有标记，但会话头是**根会话**（`parentSession` 为空且 `origin !== 'subagent'`）→ main；
 *   - 其余 → unknown（没登记过的会话没有审校权）。
 *
 * 为什么不让调用方填 byRole：填得出来就等于撒谎路径畅通 —— 之前 `set childId=w1 role=main`
 * 能把一个 worker 会话抬成审校者，再自己写 PASS，自审自过。根会话这件事宿主在会话头里
 * 已经告诉我们了（见 SessionHeader），没必要也不该问调用方。
 *
 * @param {object} agent `exec.agent`
 * @returns {{id:string, role:'reviewer'|'worker'|'main'|'unknown'}}
 */
export function reviewIdentityOf(agent) {
  const id = sessionIdOf(agent);
  const marked = String(markOf(id)?.role ?? '').trim();
  if (marked === 'reviewer' || marked === 'worker') return { id, role: marked };
  const header = agent?.session?.header;
  // parentSession 为空 + 不是 subagent 派生 = 根会话（用户开的那个）。子会话这两条都过不去。
  if (header && header.parentSession == null && header.origin !== 'subagent') return { id, role: 'main' };
  return { id, role: 'unknown' };
}

/** audit.verdict 的合法值。审计票可选；但 FAIL 是人工否决，合并闸会拒（AUDIT_FAILED）。 */
export const AUDIT_VERDICTS = ['PASS', 'FAIL'];

/**
 * 谁有权写审计结论（白名单）：插件自己铸的 auditor 子会话，或根会话（主 Agent）。
 *
 * reviewer 不在名单里，worker 也不在 —— 审校审的是「改动对不对」，审计审的是
 * 「改动符不符合判据」；同一个会话既做题又判卷，这条闸就只是个仪式。
 */
export const AUDITOR_ROLES = ['auditor', 'main'];

/**
 * 判定「这次调用是哪个身份在写 audit」—— 与 reviewIdentityOf 同一条纪律：
 * 只认插件自己知道的事实（会话标记 + 宿主会话头），完全不看调用方传参。
 * @param {object} agent `exec.agent`
 * @returns {{id:string, role:'auditor'|'reviewer'|'worker'|'main'|'unknown'}}
 */
export function auditIdentityOf(agent) {
  const id = sessionIdOf(agent);
  const marked = String(markOf(id)?.role ?? '').trim();
  if (marked) return { id, role: marked };
  const header = agent?.session?.header;
  if (header && header.parentSession == null && header.origin !== 'subagent') return { id, role: 'main' };
  return { id, role: 'unknown' };
}

/**
 * 谁有权 approve（人工放行）—— 同 review/audit 的纪律：只认插件自己知道的事实。
 * 放行是否决权的反面，不能由调用方传个布尔就自称「我批了」：实现者传 approve=true 同样被拦。
 * @param {object} agent `exec.agent`
 * @returns {{ok:boolean, code?:string, id?:string, role?:string}}
 */
export function approvalIdentityOf(agent) {
  const { id, role } = auditIdentityOf(agent);
  // 只认根会话：放行是否决权的反面，实现者（worker）给自己放行等于没有闸。
  if (role !== 'main') {
    return {
      ok: false, code: 'APPROVAL_IDENTITY_UNKNOWN',
      reason: 'approve 只认主 Agent（根会话）。实现者/子会话不能给自己放行——要放行请让主 Agent 调 code_merge approve=true。',
    };
  }
  return { ok: true, id: id || role, role };
}

/**
 * 谁有权传 skipReview/skipAudit/skipTest（跳过一道闸的逃生口）—— 与 approve 同一条纪律。
 * 实现者子会话传 skip* 给自己开闸等于闸不存在，只认根会话（主 Agent）。
 * @param {object} agent `exec.agent`
 * @returns {{ok:boolean, code?:string, id?:string, role?:string}}
 */
export function skipIdentityOf(agent) {
  const { id, role } = auditIdentityOf(agent);
  if (role !== 'main') {
    return {
      ok: false, code: 'SKIP_APPROVAL_REQUIRED',
      reason: 'skipReview/skipAudit/skipTest 只认主 Agent（根会话）批准：实现者/子会话/未知身份传 skip* 无效，'
        + '请让主 Agent 调 code_merge 传 skip*=true（账本会留痕）。',
    };
  }
  return { ok: true, id: id || role, role };
}

/**
 * 谁有权改一条 issue 的**判据输入**（`write_scope` / `folders` / `declaredDeletes`）—— 与 approve / skip* 同一条纪律。
 *
 * 为什么必须收口（#396 / #393 实测）：写域是越界判据的**判据范围**。实现者被
 * `outside-write-scope` 拦住之后，只要自己能 `code_op set write_scope=[...,那个文件]`，
 * 再合并就绿了 —— 台账里连一行「谁改的」都没有。所以写域只能由主管改，且每次改动留痕
 * （`issue.writeScopeAudit`，见 `lib/tools-concerto-set.js`）。
 *
 * #398：`declaredDeletes` 并进同一张表（`JUDGE_INPUT_FIELDS`，见 `lib/concerto-store.js`）——
 * 它是「删了没声明」那条 FAIL 的放行开关，同样能自己给自己开闸；同一张表、同一道闸、同一条留痕。
 *
 * 身份只认插件自己知道的事实（会话标记 + 宿主会话头），不看调用方传参：
 * 传得出来就等于「自称主管」这条路永远畅通。
 * @param {object} agent `exec.agent`
 * @returns {{ok:boolean, code?:string, id?:string, role?:string, reason?:string}}
 */
export function writeScopeIdentityOf(agent) {
  const { id, role } = reviewIdentityOf(agent);
  if (role !== 'main') {
    return {
      // `role` 一并带出去：调用方（写域闸）要区分「判不出身份的直连入口（unknown）」与
      // 「判出来了但不是主管（worker/reviewer）」，别靠 `who.role === undefined` 去猜。
      ok: false, code: 'WRITE_SCOPE_IDENTITY_UNKNOWN', id, role,
      reason: 'write_scope / folders / declaredDeletes 只认主 Agent（根会话）改：它们是判据引擎的入参'
        + '（越界与「删了没声明」两条判据的判据范围），实现者自己改等于自己开闸。'
        + '要扩域或加删除声明请在报告里写明理由并停等主管，由主管调 '
        + 'code_op set write_scope=… / declaredDeletes=…（台账 writeScopeAudit 留痕）。',
    };
  }
  return { ok: true, id: id || role, role };
}
