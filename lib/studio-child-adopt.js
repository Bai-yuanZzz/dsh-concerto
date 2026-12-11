/**
 * #154：会话已经建出、派单却失败时的**唯一认领口**。
 *
 * 起子会话是不可回退的副作用：`ex.start` 或落账失败时，会话可能已经在跑。
 * 只把 childId 交回调用方是不够的 —— `handleChildEnd` 先查在飞表
 * （`STUDIO_CHILDREN.get(childId)`，缺 entry 直接 `return`），再查身份标记判断
 * reviewer/worker。没登记的会话结束时报告不回写、状态不结算，单子永久 RUNNING，
 * 而且没人知道它存在。所以「交回 id」与「登记它」必须成对交付，写在一个函数里，
 * 不许每个调用点各自记得一半。
 *
 * 调用点只有一个：`dispatchIssue` 的失败出口（lib/studio-dispatch-run.js 的 failReceipt）。
 * 在调用点之外再调一次会往在飞表里重复 push 同一个 issueId，取出队列时错位 —— 别加。
 *
 * @param {object} opts
 * @param {string} opts.childId     已建出（或可能已建出）的子会话 id
 * @param {string} opts.dir         台账目录（结算时按它回写 issue）
 * @param {string|number} opts.issueId 这条单
 * @param {string} [opts.parentId]  父会话 id（结算时用它找父 Agent）
 * @param {string} [opts.role]      worker / reviewer / auditor
 * @param {string} [opts.worktree]  副本路径（写域闸据此判「是否在自己的副本里」）
 * @param {string} [opts.label]     身份标记的 label，缺省 `issue:<id>`
 * @param {Function} opts.track     runtime 的 trackStudioChild（闭包，只能注入）
 * @returns {{ok:true, note:string, registration?:'incomplete'|'unconfirmed', registrationError?:string, registrationNote?:string}
 *          | {ok:false, code:'ADOPT_FAILED', reason:string}}
 *          两类失败都**不吞**：登记没成必须让人看见「会话已建出但需人工认领」。
 *          `registration:'incomplete'` 是**另一回事**：认领成了（会话建出、在飞表也有），
 *          但整表那一笔没落盘 —— `ok` 照旧 true（会话本身是好的），上层看独立字段判。
 *          `'unconfirmed'`（#179）：写口已提交、读回没确认，盘上大概率已落，别重放写口、读一次盘复核。
 */
import { confirmUnknownNote, incompleteRegistrationNote, markChild } from './session-roles.js';

export function adoptStudioChild({ childId, dir, issueId, parentId, role = 'worker', worktree = '', label = '', track = null }) {
  const id = String(childId ?? '').trim();
  if (!id) return { ok: false, code: 'ADOPT_FAILED', reason: '没有 childId，无从登记（这条路径不该走到认领）' };
  const problems = [];
  let receipt;
  try {
    receipt = markChild(id, { role, parentId, label: label || `issue:${issueId}`, worktree });
  } catch (error) {
    const code = error?.code ?? 'UNKNOWN';
    problems.push(`身份登记被拒（${code}）：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    if (typeof track !== 'function') throw new Error('调用方没把 trackStudioChild 传进来，进不了在飞表');
    track(id, dir, issueId, parentId === undefined || parentId === null ? '' : String(parentId));
  } catch (error) {
    problems.push(`在飞表登记失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (problems.length === 0) {
    const baseline = `子会话 ${id} 已登记（身份 + 在飞表），它结束时报告会回写 issue #${issueId}。`;
    // #175 整改 A / #179：登记异常时 `ok` 不翻成 false —— 会话是在飞表里、能跑能结算的，
    // 说「认领失败」会诱使调用方丢弃这个 id（那就真没人认领了）。改由独立字段透出。
    // `incomplete`（没落盘，要换新键）与 `unconfirmed`（已提交未确认，键照常可用）分开说。
    const note = incompleteRegistrationNote(receipt) || confirmUnknownNote(receipt);
    if (!note) return { ok: true, note: baseline };
    return {
      ok: true,
      registration: receipt.registration,
      registrationError: receipt.registrationError ?? (receipt.registration === 'unconfirmed' ? 'MARKS_CONFIRM_UNKNOWN' : 'MARKS_PERSIST_FAILED'),
      registrationNote: note,
      note: `子会话 ${id} 已建出并在在飞表里，它结束时报告会回写 issue #${issueId}。${note}。`,
    };
  }
  return {
    ok: false, code: 'ADOPT_FAILED',
    reason: `子会话 ${id} 已建出但未登记，需人工认领：${problems.join('；')}。`,
  };
}
