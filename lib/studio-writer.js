// lib/studio-writer.js — 副本写者位（一单一副本）的**唯一领取点**。
//
// 为什么要有它（#182）：`set childId` 那条人工入口有「一个副本只有一个写者」的判定
// （#164/#169），而插件自己起会话的路径（`dispatch`、审校 FAIL 自动打回）不经过它 ——
// 先起会话、起完才写台账 `childId`。于是「写者唯一」只对人工入口成立：2026-12-09 实测
// 同一个副本上同时有两个写者（`w176fix` + 插件自动起的 `agent:93`），各自改同一批文件，
// 靠其中一个自觉停手才没交叉覆盖。判定散在入口里就一定会漏，所以收拢成这一个函数：
//
//   人工 dispatch / 自动重派 / 手工 subagent + set childId —— 三条入口都调它，
//   领不到就拒并回执（点名当前 owner），**不许先起会话再登记**。
//
// 它不做新的一致性表：owner 就是台账的 `childId` + 会话标记（`marks`），判活只走
// `classify()`（唯一入口，见 session-classify.js）。真正的落盘点仍然只有一处：
// `bindExisting`（建/复用副本 → 写 childId + rebind 同一笔 → 登记会话标记）。

import { normalizeIssueId } from './studio-ids.js';
import { getIssue } from './studio-store.js';
import { markOf, unmarkChild } from './session-roles.js';
import { bindExisting } from './studio-dispatch-bind.js';
import { classify, logClassify } from './session-classify.js';

/**
 * 领取某条 issue 的副本写者位。
 *
 * 原子流程：判并存（fresh 读台账，不复用调用方的旧快照 → 这正是竞态的入口）→
 * 写台账 `childId`（+ 换绑留痕 `rebind`，同一笔落盘）→ 登记会话标记 → 撤销老会话登记。
 *
 * @param {object} opts
 * @param {string} opts.repoDir       台账所在仓库目录
 * @param {string} [opts.repoIdentity] 会话登记用的仓库根（多仓工作区里是子仓目录，见 #150）
 * @param {string} opts.issueId
 * @param {string} opts.sessionId     要领位的会话（新会话 / 已起好的手工子会话）
 * @param {string} [opts.label]
 * @param {string} [opts.parentId]
 * @param {boolean} [opts.force]      true = 老会话还活着也强制换绑（台账记 rebind.forced）
 * @param {Function} [opts.runCommand]
 * @param {object} [opts.executor]    判活用（`classify` 的第一个参数）；没有就判成 unknown
 * @param {string} [opts.root]        判活证据落点（一般就是 repoDir）
 * @param {string} [opts.sid]         调用方会话（证据日志用）
 * @returns {Promise<{ok:true, owner:string, previous:string, worktree?:string, reused?:boolean,
 *   rebind?:object, unmarkNote?:string, registration?:string, registrationError?:string}
 *   | {ok:false, code:string, owner?:string, reason?:string}>}
 *   失败码：CHILD_CONFLICT（老写者还活着）/ CHILD_LIVENESS_UNKNOWN（判不出死活，保守拒）/
 *   NO_ISSUE / 以及 `bindExisting` 原样透传的码。
 */
export async function claimWriter({
  repoDir, repoIdentity = '', issueId, sessionId, label, parentId = '',
  force = false, runCommand = null, executor = null, root = '', sid = '',
} = {}) {
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  const childId = String(sessionId ?? '').trim();
  if (!childId) return { ok: false, code: 'NO_SESSION_ID', reason: 'sessionId 不能为空。' };
  const dir = String(repoDir ?? '').trim();
  if (!dir) return { ok: false, code: 'NO_REPO_DIR', reason: 'repoDir 不能为空。' };

  // fresh 读：调用方手里的 issue 行可能是几毫秒前的快照，而写者位是「此刻」的事实。
  // #182 的自动重派就是拿旧快照判成 create，然后起会话、再覆盖 childId。
  const issue = await getIssue(dir, id).catch(() => null);
  if (!issue) return { ok: false, code: 'NO_ISSUE', reason: `台账里没有 issue #${id}。` };

  const previous = String(issue.childId ?? '').trim();
  let rebind = null;
  let forceBind = force === true;
  if (previous && previous !== childId && !forceBind) {
    // 老会话的父会话从它自己的登记里取（#169）：拿调用方的父会话去翻目录，老会话在别处起时永远找不到。
    const liveParent = String(markOf(previous)?.parentId ?? '').trim() || undefined;
    const classified = await classify(executor, previous, {
      parentId: liveParent,
      root: String(root ?? '').trim() || dir,
      sid,
      layer: executor?.kind === 'cli' ? 'cli-live' : 'dsh-runset',
    });
    logClassify(String(root ?? '').trim() || dir, classified.evidence);
    if (classified.verdict === 'alive') {
      return { ok: false, code: 'CHILD_CONFLICT', owner: previous };
    }
    if (classified.verdict !== 'dead') {
      return { ok: false, code: 'CHILD_LIVENESS_UNKNOWN', owner: previous };
    }
    rebind = { from: previous, to: childId, at: new Date().toISOString() };
    forceBind = true;
  } else if (previous && previous !== childId && forceBind) {
    rebind = { from: previous, to: childId, at: new Date().toISOString(), forced: true };
  }

  let bound;
  try {
    bound = await bindExisting({
      repoDir: dir, repoIdentity: String(repoIdentity ?? '').trim() || dir, issueId: id, sessionId: childId,
      label: String(label ?? '').trim() || `issue:${id}`, parentId,
      force: forceBind, rebind: rebind ?? undefined, runCommand,
    });
  } catch (error) {
    // 台账写不动（锁超时 / 盘坏）= 领不到位，不是「领到了但没记上」：调用方据此**不起会话**，
    // 于是也就不存在「会话建出来了、台账里没有它」的孤儿（#154 的那条路在领取之前就断了）。
    return {
      ok: false, code: error?.code === 'LEDGER_LOCK_TIMEOUT' ? 'LEDGER_FAILED' : (error?.code || 'BIND_FAILED'),
      owner: previous,
      reason: `写者位没领到（${error?.code || error?.message || error}）：${error?.message ?? ''}`,
    };
  }
  if (!bound.ok) return { ok: false, code: bound.code ?? 'BIND_FAILED', owner: previous, reason: bound.reason };

  // 撤销老会话的登记：会话标记就是副本白名单，不撤 = 老会话被唤醒后还能写同一份副本。
  // 归属判不出（unmarkChild 抛）就如实带回，不静默吞 —— 由调用方写进回执。
  let unmarkNote = '';
  if (rebind) {
    try {
      const removed = unmarkChild(previous, { issue: id, repo: repoIdentity || dir, worktree: issue.worktree });
      unmarkNote = removed ? `已撤销老会话 ${previous} 的登记` : `老会话 ${previous} 没有可撤销的登记`;
    } catch (error) {
      unmarkNote = `老会话 ${previous} 的登记没撤销（${error?.code ?? error?.message ?? error}；需人工 \`code_op unmark id=${id}\`）`;
    }
  }
  return {
    ok: true, owner: childId, previous, worktree: bound.worktree, reused: bound.reused,
    ...(rebind ? { rebind } : {}),
    ...(unmarkNote ? { unmarkNote } : {}),
    ...(bound.registration ? { registration: bound.registration, registrationError: bound.registrationError } : {}),
  };
}
