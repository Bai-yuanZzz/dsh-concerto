import { normalizeIssueId } from './concerto-ids.js';
import { existsSync } from 'node:fs';
import { loadIssues, upsertIssue, getIssue, normalizeFolder, isRedoable } from './concerto-store.js';
import { markOf, markChild, markNameTaken, registrationCaveat, unmarkChild } from './session-roles.js';
import { ensureWorktree, gitGate } from './concerto-worktree.js';
import { deadWriterNote, deriveWriteScope, formatSlot, probeWriterSlots } from './concerto-dispatch-decide.js';
import { loadSessionGithub, loadSessionToken } from './watcher-session.js';
// #400：冻结态清单单一来源（与 store 真闸、cancel 预检读同一份）。
import { WRITE_REFUSALS, isFrozenStatus } from './concerto-state.js';
import { syncIssueStatusLabel } from './concerto-github-writeback.js';
import { normalizeRepoPath } from './constraint-util.js';

/** #298：派单受理写 RUNNING 也是本地状态变化 —— 主动回写 status:running，不等 watcher 补写。 */
async function syncRunningStatusLabel(dir, issue, childId) {
  try {
    if (!issue || !(issue.githubNumber || issue.source === 'github')) return;
    const ghCfg = await loadSessionGithub(dir, childId);
    if (!ghCfg?.repo) return;
    const ghTok = await loadSessionToken(dir, childId);
    await syncIssueStatusLabel({ repoRoot: dir, cfg: ghCfg, issue, status: 'RUNNING', tokenOverride: ghTok });
  } catch { /* 标签写回失败只影响远端展示，本地状态保持；watcher 下轮收敛 */ }
}

/**
 * 把「已经起好的子会话」绑到一条 issue 上：建/复用副本 + 写 childId + 登记会话标记。
 *
 * 为什么需要它：BotHarness 的 assignment 会话由外部执行器自己起，插件没参与 `ex.start()`，
 * 于是没有 mark —— 工具闸（concerto-tool-gate 的 R1/R2）会把它当「未登记会话」，
 * 它在自己副本里写代码也会被拒成「主干不直接改」。dispatchIssue 那条路要求插件自己起会话，这条路径
 * 只补登记 —— 但**登记就把状态置 RUNNING**（#178）：登记意味着有人真在写这份副本，写而不置状态，
 * 并发闸（只数 RUNNING）就看不见这个写者，上限形同虚设。
 *
 * 幂等：同一 issueId + sessionId 再调一次返回 reused:true，不重开副本；状态仍补写 RUNNING。
 *
 * 换绑：账本已绑了别的会话时默认拒（CHILD_CONFLICT），`force:true` 才覆盖 ——
 * 实现者会话死了换新会话重绑是常态。调用方（`set childId`）先按老会话死活推导
 * force，并在 `rebind` 里给出留痕；两者一起进同一次台账写（#169：childId 与 rebind
 * 不再分两次落盘 —— 第二次撞 LEDGER_WRITE_CONFLICT 会留下「已换绑、无留痕」）。
 *
 * @param {{repoDir:string, repoIdentity?:string, issueId:string, sessionId:string, label?:string, parentId?:string,
 *   force?:boolean, rebind?:object, runCommand?:Function}} opts
 *   `rebind` = 换痕 `{from,to,at,forced?}`，与 childId 同一次 upsertIssue 落盘。
 *   `repoIdentity` = 会话登记用的仓库根（多仓工作区里是子仓目录）。台账仍读写 `repoDir`；
 *   两者只在这张单确实落在子仓时不同（#150 四审：两种身份各取各的会把同一张单判成两张）。
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, worktree?:string, reused?:boolean, issue?:object,
 *   status?:'RUNNING'|'review'|'kept'|'', statusKept?:string, registration?:'incomplete'|'unverified', registrationError?:string}>}
 *   `status:'review'` = 单在待合并区排队（REVIEW），绑定/换绑**不降级**它（#190）—— 调用方回执点明「仍是 REVIEW」。
 *   `status:'kept'` = 绑定落了，但 status 被单调性守卫挡住（单已落地），`statusKept` 是保住的原状态 ——
 *   调用方必须把这条说进回执（#178：不许静默保持原状态）。
 *   `registration:'incomplete'` = 会话键只留下最小登记（整表没写成）：本进程照旧能用，跨进程认不出，
 *   调用方必须把这条说进回执；`registration:'unverified'` = 已写入但读回没确认（#193），同一条规则。
 */
/**
 * 登记回执里「没落盘 / 没校验」的部分摊到返回值上（#175 I3 / #193）：调用方（set childId /
 * botAdapter.bind / bindAssignments）都必须能看见「会话键只留在进程内」或「写了但没校验」，
 * 别把半套登记报成「已登记」。
 */
function incompleteOf(receipt) {
  const caveat = registrationCaveat(receipt);
  if (!caveat.registration) return {};
  return {
    registration: caveat.registration,
    ...(caveat.registration === 'incomplete' ? { registrationError: caveat.registrationError } : {}),
  };
}

/**
 * 登记 childId = 有人真在写这份副本 → 状态置 RUNNING（#178）。
 *
 * 并发闸曾只数 RUNNING（`lib/concerto-dispatch-decide.js:292` 的 `runningCount`；#221 起两道闸改数活写者
 * `probeWriterSlots`，台账仍要写 RUNNING 才看得见这单）。以前绑定只写 childId、
 * 不动状态，手动路径（`subagent` 起会话 + `set childId`）起出来的写者闸根本看不见 ——
 * 上限照放行，第三个、第四个写者同时进同一批文件。
 *
 * 边界（#190）：REVIEW 是**排队状态**（已写完、等合并）。绑定/换绑一个排队中的单不得把它
 * 降级成 RUNNING —— 否则它静默从待合并区消失，没人合并、也没人看见它不见了。已记 mergeCommit
 * 的 REVIEW 属于合并窗口（不算排队），仍走下面的单调性守卫 kept 路径，回执点名。
 *
 * 落地的单（DONE / 已有 mergeCommit）由 store 的单调性守卫（`lib/concerto-store.js:545`）拒改 status：
 * 那是**不静默**的拒绝，`status:'kept'` 交回调用方在回执里点名，不吞。
 */
/**
 * 排队中的 REVIEW（已写完、等合并、尚无 mergeCommit）—— 任何登记/落账都不许把它降级成 RUNNING。
 * 这是 #190 唯一一份判据：set 路径（bindExisting → markRunning）与 dispatch 落账路径
 * （concerto-dispatch-send.js 的 recordLedger / START_FAILED 收尾）都调它，不在各调用点重写 if。
 * 已记 mergeCommit 的 REVIEW 属于合并窗口（已落地），不算排队 —— 交给单调性守卫点名。
 */
export function isQueuedReview(current) {
  const status = String(current?.status ?? '').toUpperCase();
  if (status !== 'REVIEW') return false;
  return !String(current?.mergeCommit ?? '').trim();
}

/**
 * #191：写台账 childId 之前先确保「这个会话 id 有登记」。
 *
 * 权威口径是 concerto-store 的 `assertChildIdResolvable`（台账里的 childId 只收 markOf 解析得出的值）。
 * 这里补的是**制造** childId 的那些路径：派单落账（concerto-dispatch-send 的 recordLedger）、
 * 起会话失败收尾、set 之前由 bindExisting 已登记（那种情况 markOf 有值，这里原样不动，
 * 不覆盖 bindExisting 记的更全的一份：parentId / scratch / writeScope）。
 *
 * 不是给「人敲的名字」开后门：名字在 tools-concerto-set 入口就被形态闸挡掉，走不到这里；
 * 到这里的 id 都是插件铸的或执行器回传的。
 *
 * @returns {object|null} 已存在的登记；补登记后返回新登记；键被别的单占着返回 null（台账写会由闸拒，错误更明确）
 */
export function ensureWriterMark(childId, { dir, issueId, worktree = '', repo = '' } = {}) {
  const sid = String(childId ?? '').trim();
  if (!sid) return null;
  const existing = markOf(sid);
  if (existing) return existing;
  try {
    return markChild(sid, {
      role: 'worker',
      label: `issue:${issueId}`,
      issue: String(issueId ?? ''),
      worktree: String(worktree ?? ''),
      repo: String(repo ?? '').trim() || String(dir ?? ''),
    });
  } catch (error) {
    if (error?.code === 'MARK_NAME_TAKEN') return null;
    throw error;
  }
}

/**
 * @param {object} [current] 绑定前读到的台账行（判 REVIEW 与已落地用）；不给就地读一次
 * @returns {Promise<{issue:object|null, status:'RUNNING'|'review'|'kept'|'', kept?:string}>}
 */
export async function markRunning(dir, id, extra, current = null) {
  // #191：本条会写 childId —— 先让身份可解析，否则台账闸当场拒掉（START_FAILED 收尾也走这里）。
  if (extra?.childId) ensureWriterMark(extra.childId, { dir, issueId: id, worktree: extra.worktree });
  // 调用点没递当前行就地读一次：不许拿「没传」当「不是 REVIEW」（#190 三个落账点共用这一份守卫）。
  const row = current ?? await getIssue(dir, id).catch(() => null);
  if (isQueuedReview(row)) {
    // 队列里的单：状态不由调用方决定 —— extra 里带的 status 一律剥掉，
    // 否则 `markRunning(dir, id, { status: 'RUNNING' })` 能当场绕过整道守卫（#190 审校 1）。
    const { status: _droppedStatus, ...rest } = extra;
    if (!Object.keys(rest).length) return { issue: row, status: 'review' };
    return { issue: await upsertIssue(dir, { ...rest, id }), status: 'review' };
  }
  const wanted = { ...extra, id, status: 'RUNNING' };
  // #258：写守卫现在也认 FAILED（跑挂 = 结束）。重派/重绑失败单是正常流程（#257 只拒 DONE），
  // 所以「我这就要接一个新写者」的入口显式 reopen —— DONE 不在内，那要人走 set 重开。
  const first = await upsertIssue(dir, wanted, { reopen: isRedoable(row) });
  if (first?.ok !== false) {
    if (String(row?.status ?? '').trim().toUpperCase() !== 'RUNNING') {
      await syncRunningStatusLabel(dir, first, extra?.childId ?? row?.childId ?? '');
    }
    return { issue: first, status: 'RUNNING' };
  }
  // #400：其它守卫拒绝 = 这一笔**什么都没落**（childId/rebind/status 本来就在同一笔里）。
  // 以前这里把守卫结果对象原样当 `issue` 交出去（`{issue: first}`），上层于是把
  // `{ok:false,code:'REOPEN_APPROVAL_REQUIRED',…}` 当成台账行，回执照写「已更新、已登记」，
  // 而台账一个字段都没变（冻结态换绑实测）。拒因原样带回，由调用方改回执或明确拒。
  if (first.code !== 'ISSUE_ALREADY_CLOSED') {
    return { issue: first.issue ?? row, status: '', refused: String(first.code ?? 'WRITE_REFUSED') };
  }
  const { status: _dropped, ...rest } = wanted;
  const second = Object.keys(rest).length > 1 ? await upsertIssue(dir, rest) : first.issue;
  return { issue: second, status: 'kept', kept: String(first.kept ?? '') };
}

export async function bindExisting({ repoDir, repoIdentity = '', issueId, sessionId, label, parentId, force = false, rebind = null, runCommand = null, provenance = '' } = {}) {
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  const childId = String(sessionId ?? '').trim();
  if (!childId) return { ok: false, code: 'NO_SESSION_ID', reason: 'sessionId 不能为空。' };
  const dir = String(repoDir ?? '').trim();
  if (!dir) return { ok: false, code: 'NO_REPO_DIR', reason: 'repoDir 不能为空。' };
  let rc = typeof runCommand === 'function' ? runCommand : null;
  if (!rc) {
    try {
      const mod = await import('./runner.js');
      if (typeof mod.runCommand === 'function') rc = mod.runCommand;
    } catch { /* 下面统一报 NO_RUN_COMMAND */ }
  }
  if (!rc) return { ok: false, code: 'NO_RUN_COMMAND', reason: '绑定会话要建/复用副本，需要 runCommand。' };
  const issue = await getIssue(dir, id);
  if (!issue) return { ok: false, code: 'NO_ISSUE', reason: `台账里没有 issue #${id}。` };
  const status = String(issue.status ?? '').toUpperCase();
  // 只拒 DONE：FAILED 的单要能重派/重绑（dispatch 也允许重派失败单）。
  if (status === 'DONE') {
    // #257：中止单（DONE + abandoned）不是「做完了」，是「判了不做」—— 派单回执要给出重开出口，
    // 不然人拿着 ISSUE_CLOSED 只能去猜（#256 之后这条路径以前唯一的出口是运维函数）。
    const abandoned = String(issue.closedReason ?? '').trim() === 'abandoned';
    return {
      ok: false, code: 'ISSUE_CLOSED',
      reason: `issue #${id} 已是 ${status}，不再接新会话。`
        + (abandoned ? `这是中止单（closedReason=abandoned）：要重新开工先 \`code_op set id=${id} status=READY\` 重开。` : ''),
    };
  }
  const bound = String(issue.childId ?? '').trim();
  if (bound && bound !== childId && !force) {
    return { ok: false, code: 'CHILD_CONFLICT', reason: `issue #${id} 已绑定会话 ${bound}，不能再绑 ${childId}（要换绑传 force）。` };
  }
  // 一个会话只有一个角色（会话标记全局）：已登记成 reviewer/auditor 的会话不能被绑成实现者。
  const liveRole = String(markOf(childId)?.role ?? '').trim();
  if (liveRole && liveRole !== 'worker') {
    return { ok: false, code: 'SESSION_ROLE_CONFLICT', reason: `会话 ${childId} 已经以 role=${liveRole} 登记过（一个会话只有一个角色）。` };
  }
  // 会话键被别的 issue 占着就别往下走（#150）：再往后会建副本、写 childId，值是半套的。
  // 归属取「副本路径回推的仓根」优先：issue.worktree 是比调用方给的 repo 更可信的来源，
  // 显式 repo 只在还没有副本时兜底（repoIdentity，由调用方按 issue 所属仓库解析）。
  const repoKey = String(repoIdentity ?? '').trim() || dir;
  const taken = markNameTaken(childId, { issue: id, repo: repoKey, worktree: issue.worktree });
  if (taken) return { ok: false, code: taken.code, reason: taken.message };
  const labelText = String(label ?? '').trim() || `issue:${id}`;
  // parentId 要跟着走：结算侧（记忆回写、压缩提醒）靠它找父会话，漏了会静默降级成 issue 目录。
  const parentText = String(parentId ?? '').trim() || String(markOf(childId)?.parentId ?? '').trim();
  // 幂等：账本已记着这个会话、副本也还在 → 只补标记（DSH 重启会丢进程内快表）。
  if (bound === childId && issue.worktree && existsSync(issue.worktree)) {
    let receipt;
    try {
      // issue 必须显式带上：登记身份是 (repo, issue)，缺了它只能从副本路径 `issue-<数字>` 反推，
      // 子单号（`400f3`）会被截成 `400`，同一张单的登记被判成两张、换绑当场 MARK_NAME_TAKEN。
      receipt = markChild(childId, {
        ...(markOf(childId) ?? {}), role: 'worker', issue: id, label: labelText,
        parentId: parentText, worktree: issue.worktree, repo: repoKey, provenance,
      });
    } catch (error) {
      // 预检与登记之间的窄窗撞键（#150 三审）：回结构化错误，别抛成工具异常。
      if (error?.code === 'MARK_NAME_TAKEN') return { ok: false, code: error.code, reason: error.message };
      throw error;
    }
    // 幂等重绑也要补状态：台账可能停在 READY（老代码只写了 childId），闸同样看不见这个写者。
    const again = await markRunning(dir, id, {}, issue);
    return {
      ok: true, reused: true, worktree: issue.worktree, issue: again.issue ?? issue,
      status: again.status, ...(again.kept !== undefined ? { statusKept: again.kept } : {}),
      ...incompleteOf(receipt),
    };
  }
  // #400：写权字段（childId/rebind）在冻结态（PARKED/TRIAGING）下不写 —— 这一笔必然要把
  // status 抬成 RUNNING，而冻结态出边只认主 Agent 的**显式** status 决定（concerto-store 的
  // governanceExit）。宁可在建副本之前明确拒，也不许「回执照说有、台账没写」：
  // 以前照样往下走，写盘被守卫拒掉后把守卫对象当台账行返回，实现者拿着「已换绑」去写副本、
  // 写者闸反复 deny（.Concerto/tool-gate.log），双方各信一半。
  if (isFrozenStatus(issue.status)) {
    return {
      ok: false, code: 'SET_FIELD_REJECTED',
      reason: `issue #${id} 处于 ${status}（冻结态）：这一笔没有落盘（台账仍是 `
        + `${bound ? `childId=${bound}` : '没有写者'}、status=${status}），也没有建/改副本。`
        + `下一步：先 \`code_op set id=${id} triageAction=continue\`（或 \`code_op set id=${id} status=READY\`）`
        + '出冻结态，再重发本次 childId。',
    };
  }
  const made = await ensureWorktree(dir, id, rc, { reuseIfExists: true });
  if (!made.ok) return { ok: false, code: made.code, reason: made.reason };
  // #191：**先登记身份，再写台账** —— 台账的 childId 只收解析得出登记的值（concerto-store 的边界闸）。
  // 以前的顺序反过来（先 markRunning 写 childId、再 markChild 登记），那就是 #182 幽灵身份的来源：
  // 台账先认了一个还没有登记的名字。登记失败时台账一个字都没动；台账写失败时把刚建的登记撤掉，
  // 不留一条「有登记、没人认」的空身份。
  let receipt;
  try {
    receipt = markChild(childId, {
      role: 'worker', issue: id, label: labelText, parentId: parentText,
      worktree: made.worktree, repo: repoKey, provenance,
    });
  } catch (error) {
    if (error?.code === 'MARK_NAME_TAKEN') return { ok: false, code: error.code, reason: error.message };
    throw error;
  }
  let wrote;
  try {
    // #424：基座 sha 并进这一笔台账写 —— 建副本时新单的行还没立起来，由建副本那边自己写只能静默丢。
    wrote = await markRunning(dir, id, {
      childId, worktree: made.worktree,
      ...(made.worktreeBaseSha ? { worktreeBaseSha: made.worktreeBaseSha } : {}),
      ...(rebind ? { rebind } : {}),
    }, issue);
  } catch (error) {
    try { unmarkChild(childId, { issue: id, worktree: made.worktree }); } catch { /* 撤不掉也不能吞掉原错误 */ }
    throw error;
  }
  // #400：守卫在这一笔拒掉时（快照与被判之间单子被冻结）同样不许报成功：撤掉刚登记的身份
  // （台账里没有这个写者），把拒因与下一步交给调用方。
  if (wrote.refused) {
    try { unmarkChild(childId, { issue: id, worktree: made.worktree }); } catch { /* 撤不掉也不改拒因 */ }
    return {
      ok: false, code: wrote.refused === WRITE_REFUSALS.FROZEN ? 'SET_FIELD_REJECTED' : wrote.refused,
      reason: `issue #${id} 的 childId 没有落盘（台账仍是 ${bound ? `childId=${bound}` : '没有写者'}）：`
        + `写入被守卫拒绝（${wrote.refused}）。`
        + (wrote.refused === WRITE_REFUSALS.FROZEN
          ? `该单在冻结态，先 \`code_op set id=${id} triageAction=continue\`（或 \`status=READY\`）再重发。`
          : ''),
    };
  }
  const saved = wrote.issue;
  return {
    ok: true, reused: made.reused === true, worktree: made.worktree, issue: saved,
    status: wrote.status, ...(wrote.kept !== undefined ? { statusKept: wrote.kept } : {}),
    // #238：分支按新单建出来时把 base 与依据带回去（收口人不写，回执就只能说「已绑定」）。
    ...(made.branchCreated ? { branchCreated: true, branchBase: made.branchBase, branchBasis: made.branchBasis } : {}),
    // #440/#441：这里同样会走 `ensureWorktree` 并可能真 `reset --hard`（换树），而这条路**没有投递通道**
    // （bind 只登记身份 + 写台账，一个字都不往会话里发）—— 必须把「基座动过、从哪到哪」带出回执，
    // 否则上层的 claimWriter / `set` 永远读不到，「静默换树」只对派单那条路关掉了（`set` 这条路还开着）。
    // 字段名与 dispatch / prepare 那两条路一致（`baseNote`）。
    ...(made.baseNote ? { baseNote: made.baseNote } : {}),
    ...incompleteOf(receipt),
  };
}

/**
 * 备单（手动路径：不派子会话，只把工位准备好）。
 *
 * 插件定位是「子 Agent 团队的协调工具」，不携带、不指定子 Agent 来源——
 * 主 Agent 自己起会话（DSH subagent / 外部 Bot / CLI 都行），插件只负责：
 *   git 硬闸 → 仓库串行闸 → 开 worktree 副本 → 台账落 READY（带 `dependsOn` 时落 PARKED 等前置）。
 * 子会话起好后由主 Agent 用 `concerto set childId=...` 登记，结算才对得上号。
 *
 * @param {object} opts
 * @param {string} opts.dir
 * @param {object} opts.issue            至少 {id, folders?}
 * @param {Function} [opts.runCommand]
 * @param {boolean} [opts.proposeGitInit] 交互式入口问一次 git-init
 * @param {object} [opts.ex]              判活执行器（跟派单同一个），缺省时串行闸按 UNKNOWN 算
 * @param {string} [opts.parentId]        调用方会话 id（登记/归属用，判活要看它）
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, folders?:string[], tags?:string[], worktree?:string, writerNote?:string}>}
 */
export async function prepareIssue({ dir, issue, runCommand, proposeGitInit = false, ex = null, parentId = '', agent = null } = {}) {
  const id = normalizeIssueId(issue?.id);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  // 只有显式 folders 是写域证据；语义初判猜出来的目录只在 dispatch 路径里当路由提示，备单不参与。
  const folders = (Array.isArray(issue?.folders) ? issue.folders : []).map(normalizeFolder).filter(Boolean);
  const tags = [...new Set((Array.isArray(issue?.tags) ? issue.tags : [])
    .map((t) => String(t ?? '').trim()).filter(Boolean))];

  const data = await loadIssues(dir);
  const issues = data.issues;
  const current = issues.find((item) => normalizeIssueId(item?.id) === id);

  // #414 三审：DONE 是终态，这道闸必须长在 `gitGate`/`ensureWorktree` **之前**。
  // 以前只有工具入口（`lib/tools-concerto-dispatch.js` 的 DONE 闸）有它，直调本函数的路径
  // 会先把空分支建出来、再被副本层的 `BRANCH_PUSHED_ALREADY` 拦下 —— 同一个台账状态，
  // 两条路径给出两个不同拒绝码。现在两条路径都先在这里拿到 `ISSUE_ALREADY_CLOSED`；
  // `BRANCH_PUSHED_ALREADY` 只剩「非 DONE 且成果已出过本机」（REVIEW 等）那一条。
  // 判据看台账行（重开走 `set status=READY`），不看本次入参。
  if (String(current?.status ?? '').trim().toUpperCase() === 'DONE') {
    const abandoned = String(current?.closedReason ?? '').trim() === 'abandoned';
    return {
      ok: false, code: 'ISSUE_ALREADY_CLOSED',
      reason: `issue #${id} 已是 DONE（终态）：不备单、不建副本、不接新会话。`
        + (abandoned
          ? `这是中止单（closedReason=abandoned）：要重新开工先 \`code_op set id=${id} status=READY\` 重开，再派单。`
          : `这单不重开：合并/失败的后续要另开单（回归用 \`code_op regress from=${id}\`）。`),
    };
  }

  // #431：冻结态（PARKED / TRIAGING）不许走备单。以前这里把状态一律强置成 READY，等于用「备单」
  // 这条侧门绕开 governanceExit（还按人工重开口径清零返工历史），并在过时基座上先把副本建出来。
  // 依赖搁置的单由唤醒闸放开（`lib/concerto-depends-wake.js` 的 `applyDependsWake` —— 它放行时把
  // `dependsOn` 清空，所以「有边」= 还没被唤醒，这条判据不用改），分诊搁置的单由恢复条件人工放开。
  const frozenStatus = String(current?.status ?? '').trim().toUpperCase();
  if (isFrozenStatus(frozenStatus)) {
    const deps = (Array.isArray(current?.dependsOn) ? current.dependsOn : []).filter(Boolean);
    // 两种 PARKED 共用一个状态、出口完全不同，回执不能只说一句「那时再派单」：
    // 等前置的单**不用人管**（唤醒闸会放行），分诊搁置的单**必须人管**（写恢复条件后 set status=READY）。
    const exitNote = deps.length
      ? `它在等前置 ${deps.map((dep) => `#${dep}`).join(' ')}：前置全部合进主干后依赖唤醒闸会自动把它放回 READY`
        + '（那时 dependsOn 已被清空），再派单即可 —— 现在不用做任何事。'
      : String(current?.reviewTriage?.parkedReason ?? '').trim()
        ? `这是审校分诊搁置（${String(current.reviewTriage.parkedReason).trim()}）：依赖闸不碰它，`
          + `需人工确认恢复条件后 \`code_op set id=${id} status=READY\` 重开。`
        : `要重新开工由主 Agent 显式 \`code_op set id=${id} status=READY\`（审校分诊搁置还要写恢复条件）。`;
    return {
      ok: false,
      code: 'REOPEN_APPROVAL_REQUIRED',
      reason: `issue #${id} 现在是 ${frozenStatus}（冻结态）：不备单、不建副本。${exitNote}`,
    };
  }

  // 仓库串行闸：queue 开着且已有活写者 → 先等（GitHub 的 Require-branches-to-be-up-to-date）。
  // #222：名额按**活写者**数（classify 判活，四态里只有 DEAD 释放名额），不按台账 status —— #221 把这条口径落在派单闸，
  // 备单闸漏在外面时，一句 429 秒死的尸体（status 永远停在 RUNNING，没有结算路径）就能把
  // 仓库永久卡成 REPO_QUEUED：重派被拒、备单也被拒，只能人工 rebind 腾位。
  //
  // 判活装置由调用方传进来（跟派单同一个 executorFor）。没传就全 UNKNOWN，按占用算 ——
  // 那是「判不出」，不是「活着」，也不许借机退化成「数 status 一律占用」或「一律放行」。
  let writerNote = '';
  if (data.queue === true) {
    const slots = await probeWriterSlots({ ex, dir, issues, parentId });
    if (slots.occupied >= 1) {
      return {
        ok: false, code: 'REPO_QUEUED',
        reason: `仓库开了串行（queue:true）且还有在飞的单：${slots.rows.map((row) => formatSlot(row)).join('、')}。`
          + 'LIVE / UNKNOWN 都算占用（判不出死活，按占用处理：缺失不能当死亡证据）；DEAD 不占名额。'
          + (ex ? '' : '（本次调用没拿到执行器，判不出一律按占用 —— 这是 UNKNOWN，不是「活着」。）')
          + '等它结算再备下一单；确实没人处理就 `code_op cancel`，或人工 rebind 收尾后再备。',
      };
    }
    // 放行时也说清：那句尸体不占名额了，但台账仍是 RUNNING —— 下一个人别再去等它结算。
    writerNote = deadWriterNote(slots.dead);
  }

  const gate = await gitGate(dir, id, runCommand, proposeGitInit, Boolean(issue?.gitInitAsked));
  if (gate) {
    if (gate.code === 'GIT_INIT_PROPOSE') {
      try { await upsertIssue(dir, { id, gitInitAsked: true }); } catch { /* 同上 */ }
    }
    return { ok: false, code: gate.code, reason: gate.reason };
  }

  // reuseIfExists：备单只「确保工位存在」，绝不重建 —— 副本里可能躺着实现者的活，
  // 以前这里不带 reuse 会走 force 重建路径，把未提交改动抹掉（等于替人回滚）。
  const made = await ensureWorktree(dir, id, runCommand, { reuseIfExists: true });
  if (!made.ok) return { ok: false, code: made.code, reason: made.reason };

  // 副本记到 issue 行；READY 表示「工位已备好，等子会话开工」。
  // 不写 childId（那是主 Agent 登记的）；已 RUNNING 的单重复备单也不改状态。
  // #431 复审：依赖边非空 = 这单在等前置，落 `PARKED` 而不是 `READY`。
  // 以前这里一律写 READY，而唤醒闸只处理 PARKED（`lib/concerto-depends-wake.js:72`）——
  // 备单带 `dependsOn` 的单照旧能立刻派、并行跑在未合的前置之上，依赖边形同虚设
  // （审校实测：`READY` + 已合前置 → `woken:[]`；同一条改 `PARKED` → 立刻 `woken:["2"]`）。
  // 唤醒交给下一 tick 的 `runDependsWake`，不在这里同步跑 git 判祖先。
  // 形状归一口径在 store 的 `normalizeDependsOn`。
  const dependsOn = Array.isArray(issue?.dependsOn) ? issue.dependsOn : [];
  // #190/#191：排队中的 REVIEW 同样不许重开成 READY —— 备单不是取消，重开会把它踢出待合并区
  // （以前这里只认 RUNNING，任何 REVIEW 单重过一次备单就变 READY、还得重新写完再审一遍）。
  const currentStatus = String(current?.status ?? '').trim().toUpperCase();
  const nextStatus = currentStatus === 'RUNNING' || currentStatus === 'REVIEW'
    ? currentStatus
    : (dependsOn.length ? 'PARKED' : 'READY');
  const writeScope = deriveWriteScope(issue, folders);
  // declaredDeletes 由备单/改单传进来，合并闸要用它区分「声明过的删除」和「越权删」。
  const declaredDeletes = Array.isArray(issue?.declaredDeletes)
    ? [...new Set(issue.declaredDeletes.map(normalizeRepoPath).filter(Boolean))]
    : [];
  // caps 也落台账：复用/改单时从台账读，别只活在这一次调用的参数里。
  const caps = Array.isArray(issue?.caps)
    ? [...new Set(issue.caps.map((s) => String(s ?? '').trim()).filter(Boolean))]
    : [];
  // #258 五审：备单也写 status=READY —— 对跑挂单（FAILED）那是「重做」，必须显式 reopen，
  // 否则 isClosed 守卫整笔拒掉（worktree/write_scope/caps 全不落盘），而调用方回执照旧报「台账 READY」。
  // DONE 不在此列：备单不是取消也不是重开，撞守卫时把拒绝原样报上去，别把没写成的说成写成了。
  const written = await upsertIssue(dir, {
    id, folders, tags, worktree: made.worktree, status: nextStatus,
    // 依赖搁置：`waitingOn.state='waiting'` 让 live 显示「等前置 #x」，也让唤醒闸 block 时
    // 只在原因真的变了才重写（`selectWakeBatch` 比对 `waitingOn.why`）。
    ...(nextStatus === 'PARKED' ? { waitingOn: { state: 'waiting', why: '', at: new Date().toISOString() } } : {}),
    // #424：分支是本次新建的就把实际基座 sha 记进 `worktreeBaseSha`（不是 `baseSha` —— 那是 PR 的 baseRefOid）。
    ...(made.worktreeBaseSha ? { worktreeBaseSha: made.worktreeBaseSha } : {}),
    ...(writeScope.length ? { write_scope: writeScope } : {}),
    ...(declaredDeletes.length ? { declaredDeletes } : {}),
    ...(caps.length ? { caps } : {}),
    ...(dependsOn.length ? { dependsOn } : {}),
    ...(issue?.title ? { title: issue.title } : {}),
    // 原文落台账：面板要在开单阶段就能显示「标题 + 正文」，跑完才补报告。
    ...(issue?.body ? { body: issue.body } : {}),
    // #396：身份要透到台账层 —— 写域闸（applyIssuePatch 的 writeScopeGate）按它判「谁能改判据范围」。
  }, { reopen: isRedoable(current), agent });
  if (written?.ok === false) {
    // #396：写域闸拒绝时不许借用「已结束单」的说法 —— 拒的是身份，不是状态。
    if (written.code === 'WRITE_SCOPE_IDENTITY_UNKNOWN') {
      return {
        ok: false, code: written.code,
        reason: `issue #${id} 没备单（${written.code}）：${written.refused?.reason ?? '写域只能由主 Agent（根会话）改'}`
          + `本次要写 ${JSON.stringify(writeScope)}，盘上是 ${JSON.stringify(current?.write_scope ?? [])}。`
          + '整笔没落盘（folders / worktree / caps 都没写）。要扩域请在报告里写明理由，由主管补 `write_scope`。',
      };
    }
    return {
      ok: false,
      code: written.code ?? 'LEDGER_REFUSED',
      reason: `台账拒绝写入（${written.code ?? 'UNKNOWN'}，保留 ${written.kept ?? '?'}）：该单已结束，备单不会把它重开。`
        + `中止单（closedReason=abandoned）与跑挂单（FAILED）走 \`code_op set id=${id} status=READY\` 重开；`
        + '合并/失败结论要另开单。副本仍可复用，台账未改。',
    };
  }
  return {
    ok: true, mode: 'prepare', folders, tags, worktree: made.worktree, write_scope: writeScope, caps,
    status: nextStatus, dependsOn,
    ...(made.branchCreated ? { branchCreated: true, branchBase: made.branchBase, branchBasis: made.branchBasis } : {}),
    // #433：复用的副本也要说出基座是哪一刻的树（重置过就说重置到哪）—— 只写不读等于没记。
    ...(made.worktreeBaseSha ? { worktreeBaseSha: made.worktreeBaseSha } : {}),
    ...(made.baseNote ? { baseNote: made.baseNote } : {}),
    ...(writerNote ? { writerNote } : {}),
  };
}
