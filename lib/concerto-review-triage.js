/**
 * 审校失败三态机（自维护设计 #326 步骤5）：
 *   rework（默认 2 轮返工）→ TRIAGING（自动唤醒主管，非阻塞）→ PARKED（2 次 triage 仍失败自动搁置）
 *
 * 字段：issue.reviewRounds（已派出的返工轮数）、issue.reviewTriage（{attempts, history, children, ...}）。
 * 与分流档位 issue.triage（branch/split/blocked）分开：两套 schema 不能共用一个字段，
 * 否则普通 `set triage=branch` 会把 attempts/history 覆盖清零（#326 审校）。
 * 纯函数：判定与补丁生成；IO 在 index-child-end（唤醒主管）与 tools-concerto-set（四动作入口）。
 */
import { appendEvent } from './concerto-memory-events.js';

export const REWORK_ROUNDS = 2;
export const TRIAGE_MAX = 2;
export const TRIAGE_ACTIONS = ['continue', 'split', 'scope', 'park'];
export const TRIAGE_STATUS = 'TRIAGING';
export const PARKED_STATUS = 'PARKED';
export const AUTO_PARK_RESUME = '人工复核后重开：修完审校 FAIL 的发现，并由主管调整政策/轮次后再改回 READY。';

const intAtLeast0 = (v) => Math.max(0, Math.trunc(Number(v) || 0));

/** 一次审校 FAIL 之后该做什么：再返工 / 进 triage / 自动搁置。 */
export function evaluateReviewFail({ reviewRounds = 0, reviewTriage = null } = {}) {
  const rounds = intAtLeast0(reviewRounds);
  const attempts = intAtLeast0(reviewTriage?.attempts);
  if (rounds < REWORK_ROUNDS) return { action: 'rework', reviewRounds: rounds + 1 };
  if (attempts >= TRIAGE_MAX) {
    return {
      action: 'park', reviewRounds: rounds,
      reason: `审校返工 ${rounds} 轮、triage ${attempts} 次后仍 FAIL，自动搁置`,
    };
  }
  return { action: 'triage', reviewRounds: rounds };
}

/**
 * 主管在 TRIAGING 里选一个动作，产出要写进台账的补丁（不含 id）。
 * 动作：continue（改写为修订计划，重置轮次）/ split（≤3 子单，父单挂起留链接）/
 *       scope（改任务书或写域后重派，重置轮次）/ park（写原因与恢复条件）。
 * 第 2 次 triage 之后只允许 park —— 其余动作回 TRIAGE_LIMIT。
 */
export function applyTriageAction({ action, note, resumeWhen, children, issueId, reviewTriage, knownIssues, now = new Date().toISOString(), by } = {}) {
  const act = String(action ?? '').trim().toLowerCase();
  if (!TRIAGE_ACTIONS.includes(act)) {
    return { ok: false, code: 'BAD_TRIAGE_ACTION', reason: `triage 动作只接受 ${TRIAGE_ACTIONS.join(' / ')}，收到 ${JSON.stringify(action)}` };
  }
  const prev = reviewTriage && typeof reviewTriage === 'object' ? reviewTriage : {};
  const attempts = intAtLeast0(prev.attempts);
  const text = String(note ?? '').trim();
  if (act !== 'park' && attempts >= TRIAGE_MAX) {
    return { ok: false, code: 'TRIAGE_LIMIT', reason: `本单已有 ${attempts} 次 triage 决定，只能 park（等人工改政策再重开）` };
  }
  if ((act === 'continue' || act === 'scope') && !text) {
    return { ok: false, code: 'TRIAGE_NOTE_REQUIRED', reason: `${act} 需要 note：${act === 'continue' ? '逐条改写成具体修订计划' : '写明任务书或写域怎么改'}` };
  }
  if (act === 'park' && (!text || !String(resumeWhen ?? '').trim())) {
    return { ok: false, code: 'TRIAGE_NOTE_REQUIRED', reason: 'park 需要 note（原因）与 resumeWhen（恢复条件）' };
  }
  const ids = Array.isArray(children) ? children.map((x) => String(x ?? '').trim().replace(/^#/, '')).filter(Boolean) : [];
  if (act === 'split') {
    if (!ids.length || ids.length > 3) return { ok: false, code: 'TRIAGE_SPLIT_LIMIT', reason: 'split 需要 1–3 个子单号（children）' };
    if (issueId !== undefined && ids.includes(String(issueId))) return { ok: false, code: 'TRIAGE_SPLIT_SELF', reason: 'split 的子单不能是父单自己' };
    if (new Set(ids).size !== ids.length) return { ok: false, code: 'TRIAGE_SPLIT_DUP', reason: 'split 的子单号重复' };
    // #326 审校：子单必须是台账里已存在的 issue 编号（ops 文档的口径），凭空单号不能写进 children。
    if (!Array.isArray(knownIssues)) {
      return { ok: false, code: 'TRIAGE_CHILDREN_UNVERIFIED', reason: 'split 需要传入台账现有单号（knownIssues）以核对子单存在' };
    }
    const known = new Set(knownIssues.map((x) => String(x ?? '').trim().replace(/^#/, '')));
    const missing = ids.filter((x) => !known.has(x));
    if (missing.length) {
      return { ok: false, code: 'TRIAGE_CHILD_UNKNOWN', reason: `split 的子单不存在于台账：${missing.join('、')}` };
    }
  }
  const entry = { at: now, action: act, ...(by ? { by: String(by) } : {}), ...(text ? { note: text } : {}), ...(String(resumeWhen ?? '').trim() ? { resumeWhen: String(resumeWhen).trim() } : {}), ...(ids.length ? { children: ids } : {}) };
  const history = [...(Array.isArray(prev.history) ? prev.history : []), entry].slice(-20);
  const next = { ...prev, attempts: attempts + 1, lastAction: act, history };
  if (act === 'split') next.children = ids;
  if (act === 'split') {
    // #326 审校：split 把父单转 PARKED，同样要写清原因与恢复条件（原来只写 park 分支，split 反而 delete）。
    next.parkedReason = text || `拆分为子单：${ids.map((x) => `#${x}`).join('、')}`;
    next.resumeWhen = String(resumeWhen ?? '').trim() || `子单 ${ids.map((x) => `#${x}`).join('、')} 全部完成后，复核父单是否还需要重开。`;
  } else if (act === 'park') {
    next.parkedReason = text;
    next.resumeWhen = String(resumeWhen).trim();
  } else {
    delete next.parkedReason;
    delete next.resumeWhen;
  }

  const patch = { reviewTriage: next };
  if (act === 'continue' || act === 'scope') {
    patch.status = 'READY';
    patch.reviewRounds = 0;
  } else {
    patch.status = PARKED_STATUS;
  }
  return { ok: true, patch };
}

/** 自动搁置补丁（第 2 次 triage 后仍失败）。 */
export function autoParkPatch({ reviewRounds = 0, reviewTriage = null, reason, resumeWhen, now = new Date().toISOString() } = {}) {
  const prev = reviewTriage && typeof reviewTriage === 'object' ? reviewTriage : {};
  const why = String(reason ?? '');
  const resume = String(resumeWhen ?? '').trim() || AUTO_PARK_RESUME;
  const entry = { at: now, action: 'park', note: why, resumeWhen: resume, auto: true };
  return {
    status: PARKED_STATUS,
    reviewRounds: intAtLeast0(reviewRounds),
    reviewTriage: {
      ...prev,
      // 自动搁置不是一次 triage 决定：attempts 只数做过的 triage 决定（上限 TRIAGE_MAX），
      // 否则 reason 会把「2 次 triage 后自动搁置」误写成 3 次。
      attempts: intAtLeast0(prev.attempts),
      lastAction: 'park',
      parkedReason: why,
      resumeWhen: resume,
      history: [...(Array.isArray(prev.history) ? prev.history : []), entry].slice(-20),
    },
  };
}

/** 分诊决定的审计事件（设计 §5.1：每次决定写 progress/audit）。 */
export function recordTriageAudit(dir, { issue, action, by, note, resumeWhen, children, auto = false, at = new Date().toISOString() } = {}) {
  const ev = {
    type: 'triage_decision',
    kind: 'triage_decision',
    issue: String(issue ?? ''),
    action: String(action ?? ''),
    at: String(at),
    ...(by ? { by: String(by) } : {}),
    ...(note ? { text: String(note) } : {}),
    ...(String(resumeWhen ?? '').trim() ? { resumeWhen: String(resumeWhen).trim() } : {}),
    ...(Array.isArray(children) && children.length ? { children: children.map(String) } : {}),
    ...(auto ? { auto: true } : {}),
  };
  return appendEvent(dir, { ev });
}

/** 进 TRIAGING 时给主管的唤醒正文（非阻塞：主管自己决定下一步）。 */
export function triageWakeText({ issueId, reviewRounds = 0, attempts = 0, report } = {}) {
  const excerpt = String(report ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const remaining = Math.max(0, TRIAGE_MAX - Math.max(0, Math.trunc(Number(attempts) || 0)));
  return [
    `issue #${issueId} 审校已返工 ${reviewRounds} 轮、仍 FAIL，已进入 TRIAGING，等你决定。`,
    `已用 triage 决定 ${attempts}/${TRIAGE_MAX} 次；还可用 ${remaining} 次，用完后再 FAIL 会自动 PARKED。`,
    '四选一（code_op set id=' + issueId + ' triageAction=<动作>）：',
    '  continue  给 note（逐条改写成具体修订计划）—— 重置轮次并放回 READY',
    '  split     给 children=[子单号×1–3] —— 标清拆分计划；父单挂起留链接',
    '  scope     给 note（任务书/写域怎么改）并同批 set body/write_scope —— 重置轮次并放回 READY',
    '  park      给 note（原因）+ resumeWhen（恢复条件）—— 写清后搁置',
    ...(excerpt ? [`最近审校 FAIL 摘要：${excerpt}`] : []),
  ].join('\n');
}

export function demo() {
  const a = evaluateReviewFail({ reviewRounds: 0 });
  if (a.action !== 'rework' || a.reviewRounds !== 1) throw new Error('first fail should rework');
  if (evaluateReviewFail({ reviewRounds: 2, reviewTriage: { attempts: 0 } }).action !== 'triage') throw new Error('third fail should triage');
  if (evaluateReviewFail({ reviewRounds: 2, reviewTriage: { attempts: 2 } }).action !== 'park') throw new Error('after 2 triages should auto park');
  const c = applyTriageAction({ action: 'continue', note: '第1条修 X；第2条补测试', reviewTriage: { attempts: 0, history: [] } });
  if (!c.ok || c.patch.status !== 'READY' || c.patch.reviewRounds !== 0) throw new Error('continue resets rounds');
  if (applyTriageAction({ action: 'split', children: ['1', '2', '3', '4'], reviewTriage: { attempts: 0 } }).code !== 'TRIAGE_SPLIT_LIMIT') throw new Error('split >3 rejected');
  if (applyTriageAction({ action: 'park', note: 'x', resumeWhen: 'y', reviewTriage: { attempts: 2 } }).ok !== true) throw new Error('park allowed at limit');
  if (applyTriageAction({ action: 'continue', note: 'x', reviewTriage: { attempts: 2 } }).code !== 'TRIAGE_LIMIT') throw new Error('limit blocks continue');
  const sp = applyTriageAction({ action: 'split', children: ['31', '32'], issueId: '30', knownIssues: ['30', '31', '32'], reviewTriage: { attempts: 0 } });
  if (!sp.ok || sp.patch.status !== PARKED_STATUS) throw new Error('split parks parent');
  if (!sp.patch.reviewTriage.parkedReason || !sp.patch.reviewTriage.resumeWhen) throw new Error('split writes parkedReason/resumeWhen');
  if (applyTriageAction({ action: 'split', children: ['99'], issueId: '30', knownIssues: ['30'], reviewTriage: { attempts: 0 } }).code !== 'TRIAGE_CHILD_UNKNOWN') throw new Error('split rejects unknown child');
  if (applyTriageAction({ action: 'split', children: ['31'], issueId: '30', reviewTriage: { attempts: 0 } }).code !== 'TRIAGE_CHILDREN_UNVERIFIED') throw new Error('split requires knownIssues');
  const ap = autoParkPatch({ reviewRounds: 2, reviewTriage: { attempts: 2 }, reason: '仍 FAIL' });
  if (ap.status !== PARKED_STATUS || !ap.reviewTriage.resumeWhen) throw new Error('auto park needs resumeWhen');
  console.log('concerto-review-triage: demo OK');
}

if (process.argv[1] && process.argv[1].endsWith('concerto-review-triage.js')) demo();
