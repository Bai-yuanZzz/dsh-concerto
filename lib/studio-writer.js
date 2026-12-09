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
import { isTombstoned, appendSettledTombstone, markOf, unmarkChild } from './session-roles.js';
import { bindExisting } from './studio-dispatch-bind.js';
import { decideReuse } from './studio-dispatch-decide.js';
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
 * @param {string} [opts.operator]    强制接管的人（#174 问责三要素之一）：进台账 rebind.operator
 * @param {Function} [opts.runCommand]
 * @param {object} [opts.executor]    判活用（`classify` 的第一个参数）；没有就判成 unknown
 * @param {string} [opts.root]        判活证据落点（一般就是 repoDir）
 * @param {string} [opts.sid]         调用方会话（证据日志用）
 * @returns {Promise<{ok:true, owner:string, previous:string, worktree?:string, reused?:boolean,
 *   issue?:object, status?:string, statusKept?:string,
 *   rebind?:object, unmarkNote?:string, tombstoneNote?:string, registration?:string, registrationError?:string}
 *   | {ok:false, code:string, owner?:string, reason?:string}>}
 *   失败码：CHILD_CONFLICT（老写者还活着）/ CHILD_LIVENESS_UNKNOWN（判不出死活，保守拒）/
 *   CHILD_TOMBSTONED（老会话有结算墓碑）/ NO_ISSUE / 以及 `bindExisting` 原样透传的码。
 *   判词由 `decideReuse`（#174 唯一判据）给，这里只负责照它做，不另写一套措辞。
 */
export async function claimWriter({
  repoDir, repoIdentity = '', issueId, sessionId, label, parentId = '',
  force = false, operator = '', runCommand = null, executor = null, root = '', sid = '',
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
    // #174：三态判词只由 decideReuse 给（LIVE 复用 / DEAD 换绑 / UNKNOWN 与墓碑拒），
    // 拒绝理由里带「缺 E1 / 缺 E2」这类可操作的证据缺口，入口不另写措辞（#186 的洞口就在这）。
    let inputs = null;
    try { inputs = JSON.parse(classified.evidence?.inputs ?? '{}'); } catch { inputs = null; }
    const reuse = decideReuse({
      verdict: classified.verdict, tombstoned: isTombstoned(previous), oldChildId: previous, inputs,
    });
    if (reuse.action === 'reuse') return { ok: false, code: 'CHILD_CONFLICT', owner: previous, reason: reuse.reason };
    if (reuse.action !== 'rebind') {
      return { ok: false, code: reuse.code ?? 'CHILD_LIVENESS_UNKNOWN', owner: previous, reason: reuse.reason };
    }
    rebind = { from: previous, to: childId, at: new Date().toISOString(), operator: 'auto:dead', reason: reuse.reason };
    forceBind = true;
  } else if (previous && previous !== childId && forceBind) {
    rebind = { from: previous, to: childId, at: new Date().toISOString(), forced: true, ...(operator ? { operator } : {}) };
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
  // 问责三要素之一（#169）：换过人的老 childId 必须留墓碑 —— 注销失败、或它后来又冒出来，
  // 都靠这条墓碑挡住复用（墓碑命中一律拒，不看三态）。写不进去不许静默：带回给回执点名。
  let tombstoneNote = '';
  if (rebind) {
    try {
      const removed = unmarkChild(previous, { issue: id, repo: repoIdentity || dir, worktree: issue.worktree });
      unmarkNote = removed ? `已撤销老会话 ${previous} 的登记` : `老会话 ${previous} 没有可撤销的登记`;
    } catch (error) {
      unmarkNote = `老会话 ${previous} 的登记没撤销（${error?.code ?? error?.message ?? error}；需人工 \`code_op unmark id=${id}\`）`;
    }
    try {
      appendSettledTombstone(rebind.from, { issue: id, forced: !!rebind.forced });
      tombstoneNote = `；旧会话 ${rebind.from} 已落墓碑${rebind.forced ? '（forced）' : ''}`;
    } catch (error) {
      tombstoneNote = `；**旧会话 ${rebind.from} 的墓碑没写成**（${error?.code ?? error}）：它若再冒出来仍可能被复用，`
        + '请人工补一条 settled 记录';
    }
  }
  return {
    ok: true, owner: childId, previous, worktree: bound.worktree, reused: bound.reused,
    ...(bound.issue ? { issue: bound.issue } : {}),
    // #178：登记即置 RUNNING（bindExisting 里落的），状态如实透传，回执才能报「RUNNING / 被守卫保住」。
    ...(bound.status ? { status: bound.status } : {}),
    ...(bound.statusKept ? { statusKept: bound.statusKept } : {}),
    ...(rebind ? { rebind } : {}),
    ...(unmarkNote ? { unmarkNote } : {}),
    ...(tombstoneNote ? { tombstoneNote } : {}),
    ...(bound.registration ? { registration: bound.registration, registrationError: bound.registrationError } : {}),
  };
}
