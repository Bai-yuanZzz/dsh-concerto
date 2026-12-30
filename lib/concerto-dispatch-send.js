import { mintChildId } from './concerto-ids.js';
import { isMetaRole } from './concerto-review.js';
import { existsSync } from 'node:fs';
import { upsertIssue, getIssue, deleteBareIssue, isRedoable } from './concerto-store.js';
import { markOf } from './session-roles.js';
import { claimWriter } from './concerto-writer.js';
// #190：落账路径写 status 一律经过同一份 REVIEW 守卫（排队中的单不因登记/换绑被降级）。
import { markRunning, isQueuedReview, ensureWriterMark } from './concerto-dispatch-bind.js';
import { classify, logClassify } from './session-classify.js';
import { commitWorktreePending, makeReviewScratch, cleanupWorkspace, reuseBaseCheck, catchUpBaseText } from './concerto-worktree.js';
// #399：派审校前断言被审对象真的存在（零改动 / 脏副本 / 无实现者 → 拒派，不空跑）。
import { assertReviewable, assertReviewerIdle, setReviewerSlot } from './review-preconditions.js';
import { buildReviewStart, MAX_REVIEW_HISTORY } from './concerto-review-record.js';
import { deriveWriteScope, probeWriterSlots, formatSlot, deadWriterNote } from './concerto-dispatch-decide.js';
// #176：审校沙箱「跑不跑得动子进程」是插件钉出来的事实，算在这里、落进台账，
// 合并闸只读台账的 review.sandbox，不去解析审校报告里的自述（那随便抄）。
import { SANDBOX_MODES, sandboxBlocksSpawn } from './executor.js';

// 约定：阶段子函数失败一律**原样**返回 `{ ok:false, code, reason }`（调用方透传），
// 成功返回值对象；错误文案/错误码逐字保留，不在外层重写。

/**
 * #438：副本基座被 `reuseBaseCheck` 真的 `reset --hard` 换过树时，必须在**投给写者的正文**里说出来 ——
 * 静默换树等于让它照着上一轮记忆里的行号去改一个已经变了的文件（错得比冲突难查：不冲突，只是改错地方）。
 * 措辞点明「不是新任务」，否则写者会把这条通告当成新指令去执行。`baseNote` 为空（基座没动过）才不拼；
 * 两种非空结局按 `baseShift` 分段：`'moved'` 讲「移动了」，`'kept'` 讲「没重建、主干走了」。
 */
function baseShiftNotice(note, shift, tip = '') {
  const text = String(note ?? '').trim();
  if (!text) return '';
  // #445：`reuseBaseCheck` 现在有两种结局都带 `baseNote`，但「没有重建基座」（副本有本单自己的提交、
  // 主干前进了却不许自动重置）通知的是**相反**的事：树没动、上游走了。照搬「基座移动了…你上一轮读到的
  // 文件可能已经变了」就是谎报（树一个字都没变），写者会白重读一遍，还以为自己错在旧行号上。
  // 判据走 `baseShift` 这个**结构**字段（`baseDriftCheck` 产出），不按 `baseNote` 的措辞前缀猜：
  // 改一个字的文案就会让这里静默谎报，而且把跨模块耦合焊死在文案上（#445 审校中危 1）。
  if (shift === 'kept') {
    return [
      '## 环境通告：副本基座没有重建（不是新任务，别当成新指令）',
      `${text}。`,
      '你的工作区仍是原样（没丢东西），但主干已经往前走了：动手前先看一眼主干那几个提交改了什么，'
        + '别把上游已经做过的事再做一遍。要跟上主干（重派**不会**自动把你的树重置到新基座）：',
      // `tip` 由 `baseDriftCheck` 沿 `baseShift` 一起透出来（判据算出的那一笔），这里不重算主干是哪条 ref。
      // #449：kept 的前提是工作区干净（先判 status），`stash -u` 那条出口在这里收不到任何东西 —— 只给 merge/rebase。
      catchUpBaseText('', tip, { ownCommits: true }),
    ].join('\n');
  }
  return [
    '## 环境通告：副本基座移动了（不是新任务，别当成新指令）',
    `${text}。`,
    '你上一轮读到的文件可能已经变了（内容、行号、甚至文件已不存在）：以当前工作区为准，需要的地方重新读一遍，'
      + '不要按记忆里的行号改。',
  ].join('\n');
}

/**
 * #440：通告只发给「有过上一轮」的会话。reviewer / auditor 是新开的只读会话：它没有「上一轮读过的文件」
 * 这回事（cwd 还是一份一次性草稿副本），「你上一轮读到的文件可能已经变了」对它只是噪音，
 * 还会让它以为自己错过了什么上下文。所以新会话这条路上按角色拦一次；续跑（`sendExisting`）不走这里 ——
 * 那条路上的会话确实有上一轮，角色是什么都该拼。
 */
export function baseShiftNoticeForNewSession(role, note, shift, tip = '') {
  return isMetaRole(String(role ?? '').trim()) ? '' : baseShiftNotice(note, shift, tip);
}

/**
 * 阶段七（reuse 分支）：复用同一条 issue 的持久子会话（串行追加，不新开枝杈）。
 * 副本不存在时重建；注入物化知识 + 两段注入 + 冷恢复记忆后 send。
 *
 * #174 双出口：投递**前**失败（造消息、读注入、冷恢复）⇒ REUSE_BEFORE_DELIVERY，重试安全；
 * 投递**后**失败 ⇒ REUSE_AFTER_DELIVERY，禁自动重试（重试 = 把同一条指令再投一遍）。
 * 投递后失败要回查一次：classify 说 LIVE，就说明那条消息其实进去了（假失败）。
 * #174 整改：执行器压根没有 send（NO_SEND_MESSAGE）时一个字都没出去 —— 归「投递前」，重试安全，
 * 不许套用「已投递，禁自动重试、先 settleIssue 收尾」那套话术（会把可重试的失败说成不可重试）。
 * #435：副本**在盘上**不等于基座是新的。会话续跑（`plan.mode==='reuse'`）走的正是这条，而基座闸此前只装在
 * `ensureWorktree` 里 —— 只剩「新建副本」那条路挡得住，续跑一次都不判，新指令照样投在缺前置的旧树上。
 * 判据因此收在这一层：它是唯一把 cwd 交给子会话的门口（重建分支由 `makeWorkspace` 自带同一份判据）。
 * @returns {Promise<{ok:false,code:string,reason:string} | {childId:string, worktree:string, worktreeBaseSha?:string, baseShift?:'kept'|'moved', baseTip?:string, baseNote?:string, fakeFailure?:boolean, note?:string}>}
 */
export async function sendExisting({ plan, issueId = '', worktree, outgoing, promptAnchor, ex, signal, dir, wantRole, folders, repos, memoryFor, makeWorkspace, knowledgeFor, getInjection, noteUsed, parentId = '', runCommand }) {
  // 同一条 issue：复用同一个持久子会话（串行追加，不新开枝杈）。
  let childId = plan.childId;
  let worktreeBaseSha = '';
  let baseNote = '';
  let baseShift = '';
  let baseTip = '';
  // 副本被人删了 / 上一轮结算时清了 / 机器重启清空 → 子会话 cwd 指向不存在目录。
  // 重建一份（不是退回仓库根：那等于在真实工作树上就地改）。
  if (!worktree || !existsSync(worktree)) {
    const again = await makeWorkspace();
    if (!again.ok) {
      return {
        ok: false, code: again.code,
        reason: `要复用的子会话副本已不存在，重建失败（${again.code}）：${again.reason}`,
      };
    }
    worktree = again.worktree;
    worktreeBaseSha = again.worktreeBaseSha ?? '';
    baseNote = again.baseNote ?? '';
    baseShift = again.baseShift ?? '';
    baseTip = again.baseTip ?? '';
  }
  // 基座闸：不管副本是刚重建的还是一直在盘上的（续跑走的正是这条），投递前都过同一份判据 ——
  // 缺前置就拒，别让子会话把「前置已实现过的东西」再实现一遍。这是唯一把 cwd 交给会话的门口。
  // #445 回归：同一条口径 —— 基座新鲜度是写者的事，审校/审计的副本不受这条闸管。
  const base = await reuseBaseCheck({ dir, issueId, wtPath: worktree, runCommand, driftCheck: !isMetaRole(wantRole) });
  if (base.ok === false) {
    return {
      ok: false, code: base.code,
      reason: `issue #${issueId} 的副本基座不可用，这一单不投（一个字都没发出去）：${base.reason}`,
    };
  }
  worktreeBaseSha = base.worktreeBaseSha || worktreeBaseSha;
  baseNote = base.baseNote || baseNote;
  baseShift = base.baseShift || baseShift;
  baseTip = base.baseTip || baseTip;

  // ── 投递前：造消息。这一段失败时一个字都还没发出去，重试安全。
  let inj;
  let text;
  try {
    inj = await getInjection();
    const kp = await knowledgeFor(worktree);
    // #440：续跑是同一条会话的追加，它**确实**有上一轮 —— 基座被换过就必须说（以前只有 startNew 拼，
    // 现实里最常见的续跑路径反而一个字都不说）。顺序同 startNew：先说这单要干什么，再说环境变过，最后是锚点。
    // 通告为空时拼出来的正文字节与旧实现一致（不能因为加通告就把锚点的位置挪了）。
    const body = [kp, inj.text, [outgoing, baseShiftNotice(baseNote, baseShift, baseTip)].filter(Boolean).join('\n\n') + promptAnchor].filter(Boolean).join('\n\n');
    text = await withMemory(memoryFor, childId, body);
  } catch (error) {
    return {
      ok: false, code: 'REUSE_BEFORE_DELIVERY',
      reason: `复用会话 ${childId} 前准备失败（还没投递，可直接重试）：${error instanceof Error ? error.message : String(error)}。`,
    };
  }

  // ── 投递后：出错不许自动重试。先回查死活，活的就是「假失败但单据有效」。
  try {
    await ex.send({ childId, text, signal });
  } catch (error) {
    // 执行器根本没有 send（宿主没给 sendMessage）：一个字都没投出去 ⇒ 投递前失败，重试安全。
    if (error?.code === 'NO_SEND_MESSAGE') {
      return {
        ok: false, code: 'NO_SEND_MESSAGE',
        reason: `复用会话 ${childId} 投不了：执行器不支持 send，一个字都没发出去（可直接重试，或改派新会话）：${error instanceof Error ? error.message : String(error)}。`,
      };
    }
    const alive = await stillAlive({ ex, childId, dir, parentId });
    if (alive) {
      noteUsed(inj?.ids ?? []);
      return {
        childId, worktree, fakeFailure: true,
        note: `投递 ${childId} 时报错，但回查判它 LIVE —— 假失败但单据有效：消息已进去，不改状态、不重投、不拆副本`
          + `（原错误：${error instanceof Error ? error.message : String(error)}）。`,
      };
    }
    return {
      ok: false, code: 'REUSE_AFTER_DELIVERY',
      reason: `复用会话 ${childId} 投递失败（已投递，不许自动重试）：${error instanceof Error ? error.message : String(error)}。`
        + '可先 settleIssue 收尾该单再重派。',
    };
  }
  noteUsed(inj.ids);
  return {
    childId, worktree,
    ...(worktreeBaseSha ? { worktreeBaseSha } : {}),
    ...(baseShift ? { baseShift } : {}),
    ...(baseNote ? { baseNote } : {}),
  };
}

/** 投递失败后的回查：只认 classify()（#172 唯一入口）的 live 判决。判不了就当没活。 */
async function stillAlive({ ex, childId, dir, parentId = '' }) {
  try {
    const classified = await classify(ex, childId, {
      // #174 整改：归属优先取派单方自己的 id（不随被判会话结算消失），标记只兜底。
      parentId: String(parentId ?? '').trim() || String(markOf(childId)?.parentId ?? '').trim() || undefined,
      root: dir,
      layer: ex?.kind === 'cli' ? 'cli-live' : 'dsh-runset',
    });
    logClassify(dir, classified.evidence);
    return classified.verdict === 'alive';
  } catch {
    return false;
  }
}

// 把子 Agent 自己上次的结论读回来垫在指令前面。冷恢复（换进程 / 复用 idle 子会话）时，
// 子会话的对话上下文已经没了，只剩这份落盘记忆 —— 不读回来等于白记。
// 读取由调用方注入（本模块不直接碰记忆层），读不到就当没有。
async function withMemory(memoryFor, id, text) {
  if (typeof memoryFor !== 'function') return text;
  try {
    const mem = await memoryFor(id);
    const body = typeof mem === 'string' ? mem.trim() : '';
    return body ? `## 你上次的结论（本会话记忆）\n${body}\n\n${text}` : text;
  } catch { return text; }
}

/**
 * 阶段八（create 分支）：在飞闸 → 新副本 →（元角色）落 pending commit + 草稿副本 →
 * 起子会话。@returns 成功 { childId, worktree, mode, reviewScratch, sandboxPinned,
 * pendingCommit, capsWarnings }；失败 { ok:false, code, reason } —— 起会话失败时另带
 * childId / worktree：会话可能已建出，调用方据此认领它（#154）。
 */
export async function startNew({ issueId, wantRole, outgoing, promptPrefix, promptAnchor, ex, signal, route, dir, issues, ledgerRow = null, parentId = '', runCommand, maxGroups, capsWarnings, makeWorkspace, knowledgeFor, getInjection, noteUsed }) {
  // 新建受「在飞 ≤ maxGroups」约束；复用自己不受限（那是串行续做）。
  // reviewer / auditor 同样不吃这道闸：并行分叉是默认模式，两单在飞就派不出审校，
  // 那审校闸在最常见的形态下等同不存在（跟队列闸同口径：审校不算产出）。
  //
  // #221：名额按**活写者**数（classify 判活，四态里只有 DEAD 释放），不按台账 status —— 上游 429 秒死的会话没有
  // 结算路径，status 永远停在 RUNNING，按 status 数等于让两句尸体永久占住名额：重派被
  // TOO_MANY_GROUPS 拒，只能人工 rebind 腾位（#219/#220）。DEAD 只在计数里释放名额，
  // 不改 status、不自动 rebind / 开新会话（那是结算与人工的事）。
  let writerNote = '';
  if (!isMetaRole(wantRole)) {
    const slots = await probeWriterSlots({ ex, dir, issues, parentId });
    if (slots.occupied >= maxGroups) {
      return {
        ok: false, code: 'TOO_MANY_GROUPS',
        reason: `在飞的单已占满 ${slots.occupied} 个名额（上限 ${maxGroups}）：${slots.rows.map((row) => formatSlot(row)).join('、')}。`
          + 'LIVE / UNKNOWN 都算占用（判不出死活，按占用处理：缺失不能当死亡证据）；DEAD 不占名额。'
          + `等活着的写者结算；确实没人处理就 \`code_op cancel\`（关单，要接着派先 \`code_op set id=${issueId} status=READY\` 重开），`
          + '或人工 rebind 收尾后再派。',
      };
    }
    // 放行时也要说：那两句尸体不占名额了，但台账仍是 RUNNING —— 下一个人别再去等它结算。
    writerNote = deadWriterNote(slots.dead);
  }
  // #419：元角色的「判活 → 写工位指针」整体放在**建副本之前**，而且写指针走锁内 CAS（setReviewerSlot）。
  // 原来两段是分开的：判活在这里、指针要等 dispatchIssue 返回后才由工具层写，中间没有互斥 ——
  // 两个近同时的派单都判成「没人审」，然后两条会话都起来了，正是双审校事故的形态。
  // 顺带一个副作用（changelog 里已如实写）：被拒的元角色派单不再建/复用副本。
  let childId = mintChildId(issueId);
  const metaField = isMetaRole(wantRole) ? (wantRole === 'auditor' ? 'auditorChildId' : 'reviewerChildId') : '';
  const roleLabel = wantRole === 'auditor' ? '审计' : '审校';
  // 占住的工位：任何出口都要放回去（CAS 只放自己占的那一个，不会误删别人的）。
  let slotHeld = '';
  const dropSlot = async (note) => {
    if (!slotHeld) return note;
    const released = await setReviewerSlot({ dir, issueId, field: metaField, expected: slotHeld, value: '' });
    slotHeld = '';
    return released.ok
      ? note
      : `${note}；工位指针没清干净（${released.code}：${released.reason}），重派会报 REVIEWER_IN_FLIGHT，先 \`code_op cancel id=${issueId}\``;
  };
  if (metaField) {
    // #419：同一单同时只许一个审校在飞 —— 两个审校并行会互相覆盖 review 结论（后结算的赢，
    // 先结算那份的 PASS/FAIL 静默消失）。判活复用既有四态，判不了（UNKNOWN）也不放行。
    // 判活吃**现读**的台账，不用 prepare 阶段摘的 `ledgerRow` 快照（与下面写者路径同纪律）。
    const freshRow = await getIssue(dir, issueId).catch(() => null);
    const seen = freshRow ?? ledgerRow;
    const busy = await assertReviewerIdle(ex, seen, {
      field: metaField,
      root: dir,
      parentId,
      sid: parentId,
      signal,
    });
    if (!busy.ok) {
      return {
        ok: false, code: busy.code,
        reason: `issue #${issueId} 已经有一个在飞的${roleLabel}，拒绝再起一个：${busy.reason}。${busy.next}。`,
      };
    }
    // 判活放行了才轮到占位：锁内比较「还是判活看到的值」才写 —— 判活之后被别的派单抢先占住，
    // 这里就拿到 SLOT_TAKEN，按在飞拒，两个派单不再可能双双起会话。
    const held = await setReviewerSlot({
      dir, issueId, field: metaField, expected: String(seen?.[metaField] ?? '').trim(), value: childId,
    });
    if (!held.ok) {
      if (held.code === 'SLOT_TAKEN') {
        return {
          ok: false, code: 'REVIEWER_IN_FLIGHT',
          reason: `issue #${issueId} 已经有一个在飞的${roleLabel}（判活之后被另一个派单抢先占住了工位：${held.reason}），拒绝再起一个。`
            + `等它结算（结论会自动写进台账），确实要丢掉它改派：\`code_op cancel id=${issueId}\`（打断审校/审计会话并清指针）后 \`code_op set id=${issueId} status=READY\` 重开再派。`,
        };
      }
      // 指针落不了盘就不许起会话：一个没登记的审校在跑，下次判活看到空指针，双审校照旧能起来。
      return {
        ok: false, code: held.code,
        reason: `issue #${issueId} 的${roleLabel}工位指针没写成（${held.reason}），已拒派：不起会话、不建副本。台账修好后再派。`,
      };
    }
    slotHeld = childId;
  }
  const made = await makeWorkspace();
  if (!made.ok) return { ok: false, code: made.code, reason: await dropSlot(made.reason) };
  let worktree = made.worktree;
  // #238：分支是本次新建的就得说出来（base sha + 判定依据），否则人只能从「什么都没说」猜分支是新是旧。
  const branchInfo = made.branchCreated
    ? { branchCreated: true, branchBase: made.branchBase, worktreeBaseSha: made.worktreeBaseSha, branchBasis: made.branchBasis }
    // #433：复用的副本同样要交出基座（含「基座落后前置、已重置」这件事）。
    : {
      ...(made.worktreeBaseSha ? { worktreeBaseSha: made.worktreeBaseSha } : {}),
      ...(made.baseShift ? { baseShift: made.baseShift } : {}),
      ...(made.baseNote ? { baseNote: made.baseNote } : {}),
    };
  // 审校/审计要跑 demo、要写临时文件 —— 只读沙箱连 mkdtemp 都拦（#35 两轮审校都死在这）。
  // workspace-write 的边界是会话自己的 workspace root，所以给它一个一次性草稿副本当 cwd：
  // 真 worktree 保持只读，草稿用完不回收（由 merge/cancel 顺手清）。
  let scratch = null;
  let sandboxMode = '';
  let pendingCommit = null;
  if (isMetaRole(wantRole)) {
    // 工位已在建副本之前用 CAS 占住（见上），这里只做「被审对象真的存在」的检查。
    // #194：起点 = 派单那一刻的 HEAD，提交之后取 —— 下面的 commitWorktreePending 会先把
    // 副本里未提交的改动收进 commit，草稿再从那个 commit 起，所以审校者读到的正是它。
    // 结论时要拿它和自己的 HEAD 比（区间里有人补 commit → 结论作废）。
    // 不变式「被审对象 == 被合并对象」的地基：草稿是 clone 出来的，只看得见 commit。
    // 真副本工作区里没提交的改动 clone 不到 —— 不先收进 commit，审的就是旧那一版。
    // #138：收窄到写域内才提交；域外改动拒提交（COMMIT_OUT_OF_SCOPE），不替实现者把越界改动落成 commit。
    const pending = await commitWorktreePending(worktree, issueId, runCommand, ledgerRow);
    if (!pending.ok) {
      if (pending.code === 'COMMIT_OUT_OF_SCOPE') {
        return { ok: false, code: 'COMMIT_OUT_OF_SCOPE', reason: await dropSlot(`issue #${issueId} 的副本有写域外改动，拒绝派${roleLabel}（不替实现者提交越界改动）：${pending.reason}`) };
      }
      return { ok: false, code: 'WORKTREE_COMMIT_FAILED', reason: await dropSlot(`issue #${issueId} 的副本有未提交改动，但提交失败，拒绝派${roleLabel}（带着看不见的改动去审等于没审）：${pending.reason}`) };
    }
    pendingCommit = pending;
    // #399：起会话之前先断言「被审对象真的存在」—— 副本真带提交、工作区干净、台账确有实现者。
    // #398 空跑那一轮就是这三条全不成立（HEAD 与 main 同一个提交、progress=[]、没有 childId），
    // 派单照样起了只读会话：没有东西可审，也就没有东西被验证，而它的 FAIL 会被合并闸当成一次审校读。
    // 拒在派单前（不进台账、不起会话、不建草稿），不是事后删 review 记录。
    const reviewable = assertReviewable(worktree, String(ledgerRow?.review?.patchBase ?? ''), ledgerRow);
    if (!reviewable.ok) {
      return {
        ok: false, code: reviewable.code,
        reason: await dropSlot(`issue #${issueId} 的副本 ${worktree} 没有可审的东西：${reviewable.reason}。${reviewable.next}。`),
      };
    }
    const draft = await makeReviewScratch({ dir, issueId, runCommand });
    if (draft.ok) {
      scratch = draft.path;
      sandboxMode = 'workspace-write';
      outgoing = [
        '## 草稿副本（只属于你）',
        `真副本 ${worktree} 对你只读：不要改它、不要在里面提交。`,
        `要跑命令 / 写临时文件，一律在草稿 ${scratch} 里（可写，已 checkout issue-${issueId} 的 HEAD，所以里面的代码与被审的那版一致）。`,
        '**草稿里改的东西不会被合并**：合并取的是真副本的分支，草稿随清理一起删。发现要改，写进报告让实现者改，别在草稿里顺手修——那样改动会静默消失。',
        '验证改动：在草稿里跑 `node lib/<目标>.js` 等 demo。',
        '',
        outgoing,
      ].join('\n');
    } else {
      capsWarnings.push(`草稿副本没建成（${draft.reason}），退化为只读真副本：这个会话跑不了 demo，只能 node --check / 读代码。`);
    }
  }
  const kp = await knowledgeFor(worktree);
  const inj = await getInjection();
  // #438：基座移动通告排在 outgoing 之后、promptAnchor 之前 —— 先说完这单要干什么，再说「环境变过」，
  // 最后才是回执锚点，写者的读序不会把通告误解成任务本身。
  // #440：审校/审计是新开的只读会话，没有「上一轮读过的文件」这回事 → 不给它拼通告。
  const prompt = [kp, inj.text, promptPrefix + outgoing, baseShiftNoticeForNewSession(wantRole, made.baseNote, made.baseShift, made.baseTip), promptAnchor].filter(Boolean).join('\n\n');
  // #182：写者位在**起会话之前**领，领不到就不许起。
  // 事故形态正是「先起会话、起完才覆盖台账 childId」—— 判活用的是调用方手里的旧快照，
  // 于是插件在别人正写着副本的时候又起了一个写者。这里 fresh 读台账再判（claimWriter）。
  let claim = null;
  // #228：本轮立起的那行是幻影 —— 会话没起来就不是真单。失败出口（领不到位 / 起会话失败）连行一起清；
  // 没立过行时 dropPhantomRow 原样返回，别人的行一律不碰（真正的守卫在 deleteBareIssue 里）。
  let rowCreated = false;
  let dropPhantomRow = async (note) => note;
  if (!isMetaRole(wantRole)) {
    // #188：没台账行也要领位 —— 从未 submit 的新单本来没有写者可争，但「领位在起会话之前」这条
    // 不能因为还没记账就跳过，否则唯一领取点变成有条件的，起会话前的登记又漏一次。
    // 先立行（READY，不覆盖已有字段）再走同一个 claimWriter，闸与留痕一字不改。
    // #228：立行前必须先读 —— 不读就 upsert，并发首派里后到者会把先到者刚领到的 RUNNING
    // 覆盖回 READY（还返回 ok），留下「READY + childId」的错位。只有确实没这行时才立。
    if (!ledgerRow) {
      const existing = await getIssue(dir, issueId).catch(() => null);
      if (!existing) {
        const made = await upsertIssue(dir, { id: String(issueId), status: 'READY' }).catch(() => null);
        rowCreated = !!made && made.ok !== false;
      }
    }
    dropPhantomRow = async (note) => {
      if (!rowCreated) return note;
      const removed = await deleteBareIssue(dir, issueId).catch(() => ({ deleted: false, reason: 'error' }));
      const why = {
        'not-bare': '这行已被别人写进内容或领走',
        missing: '这行已不存在',
        error: '台账写不动',
      }[removed.reason] ?? '原因不明';
      return removed.deleted
        ? `${note}；本轮立起的 READY 行已删除（会话没起来就不是真单，不该留在待开工区）`
        : `${note}；本轮立起的 READY 行没删（${why}），请人工核对`;
    };
    const claimArgs = {
      repoDir: dir, repoIdentity: dir, issueId, sessionId: childId, label: `issue:${issueId}`,
      parentId: String(parentId ?? ''), runCommand, executor: ex, root: dir,
      // 老会话的登记与墓碑推迟到会话真建出来之后再动（claim.finalize）：起会话失败时它们从没被碰过，
      // 回滚才可能真回到领取前 —— 墓碑只增不减，先落了就再也还原不了（#182 审校高危）。
      deferFinalize: true,
    };
    claim = await claimWriter(claimArgs);
    // 判不出老写者死活时照样放行：新建会话这条路本来就只有「判出还活着」才该拒（那是事故形态）。
    // 判不出就按老规矩换绑，但留痕 rebind.forced + 固定 operator（#169 问责三要素），
    // 别让一个再也叫不醒的会话把单永久锁死。
    if (!claim.ok && claim.code === 'CHILD_LIVENESS_UNKNOWN') {
      // 理由带原话：判不出死活的证据缺口（缺 E1 / 缺 E2）是这次强换绑唯一的问责依据。
      claim = await claimWriter({ ...claimArgs, force: true, operator: 'auto:unknown', reason: claim.reason });
    }
    if (!claim.ok) {
      const resumable = claim.code === 'CHILD_RESUMABLE';
      const who = claim.owner ? `会话 ${claim.owner} 正在写这个副本` : '判不出当前写者是否还活着';
      return {
        ok: false, code: claim.code,
        reason: await dropPhantomRow(`issue #${issueId} 没有起会话（${claim.code}）：${claim.code === 'CHILD_CONFLICT' ? who : (claim.reason || who)} —— `
          + (resumable
            // #224：老会话没结算也能续跑，这条路本来该走 reuse，不该另起一个把它的进度扔掉。
            ? `老会话没结算、还能续跑：直接 \`code_op dispatch id=${issueId}\` 唤醒它；`
              + `确实要丢掉它改派新会话：\`code_op set id=${issueId} childId=<新会话> rebind=true operator=<你>\`（台账留痕）。`
            // #251：墓碑键永久不复用，但**这张单没被封锁** —— 清指针后重派，或直接换新写者。
            // 回执里的命令必须是**插值后的真值**：写成 `id=N` 照抄就落到「找不到 #N」（#251 审校中危）。
            : claim.code === 'CHILD_TOMBSTONED'
              ? `老键有结算墓碑（那个会话永久不复用）：\`code_op set id=${issueId} childId=''\` 清掉台账指针后再派，`
                + `或直接 \`code_op set id=${issueId} childId=<新会话> rebind=true operator=<你>\` 换一个新写者`
                + '（那个会话不是派单起的就再加 `adopt=true`，否则先撞 `CHILD_ID_UNREGISTERED`）。'
              // #244/#251：`rebind`/`operator` 是 `code_op set` 的入参，dispatch 没有这两个参数。
              // #186+#256：cancel 现在会**解除写权**（清 childId、给老会话落墓碑，单子转 DONE+abandoned），
              // 所以要接着派单是「cancel → `set status=READY` 重开 → dispatch」，不是「cancel 后直接换绑」。
              : `一个副本只有一个写者。等它结算，或在 \`code_op set id=${issueId} childId=<新会话> rebind=true operator=<你>\` 里强制接管；`
                + '`code_op cancel` 会解除写权（单子转 DONE+abandoned），要接着派先 `code_op set id=<单号> status=READY` 重开。不许先起会话后登记。')),
      };
    }
    if (claim.worktree) worktree = claim.worktree;
  }
  let started;
  try {
    started = await ex.start({
      childId, label: `issue:${issueId}`, prompt, cwd: scratch ?? worktree, route, signal,
      // 审校/审计子会话钉沙箱：派单请求里没有沙箱字段，只能由执行器在会话建好后追加
      // `sandbox/mode`。钉不住的执行器（CLI，没有 Session）返回 false，由调用方如实交代。
      sandboxMode: sandboxMode || (isMetaRole(wantRole) ? 'read-only' : ''),
    });
  } catch (error) {
    // #154：起会话是不可回退的副作用 —— 执行器可能**已经把会话建出来**才抛（建好后钉沙箱、
    // 首轮投递失败等）。裸异常逃出本模块，刚铸的 childId 就随栈帧一起没了：台账上没有它，
    // 重派会铸新 id 另开枝杈，而 bounce 那边只看到一句「打回失败」，也没人知道有会话在跑。
    // 先把 childId 落账（会话真没建出来时靠 settleIssue 收尾），再如实返回结构化失败。
    const why = error instanceof Error ? error.message : String(error);
    // 执行器若在异常上带回了真实 id（会话已建出、后续步骤才失败），以它为准。
    const createdReal = String(error?.childId ?? '').trim();
    const createdId = createdReal || childId;
    let ledgerNote;
    // 回滚干净 = 会话确实没建出来：失败出口不许再认领它（#182：认领会立刻给一个不存在的会话重新登记，
    // 工具闸随后把这条幽灵登记当 intruder，把整份副本锁死）。
    let rolledBack = false;
    if (isMetaRole(wantRole)) {
      // #419：工位是这次派单占的，会话没起来就得放回去 —— 否则这张单从此报 REVIEWER_IN_FLIGHT，
      // 只能人工 cancel 才解得开。执行器若在异常上带回了真 id（会话可能已经建出来），
      // 就把工位改成那个 id，别让一个真在跑的审校在台账上「没人登记」。
      if (createdReal && createdReal !== slotHeld) {
        const repoint = await setReviewerSlot({ dir, issueId, field: metaField, expected: slotHeld, value: createdReal });
        ledgerNote = repoint.ok
          ? `工位指针已改为执行器建出来的会话 ${createdReal}（它可能还在跑，重派会按在飞拦）`
          : `工位指针没改成 ${createdReal}（${repoint.code}：${repoint.reason}），台账仍记 ${slotHeld}：先人工核对再重派`;
        slotHeld = repoint.ok ? createdReal : slotHeld;
      } else {
        ledgerNote = await dropSlot('工位指针已释放（会话确实没起来，可直接重派）');
      }
    } else if (claim && !createdReal) {
      // 会话确实没建出来（执行器异常上没带 id）→ 把这次领取按快照整体退回：台账 childId/status/
      // 换绑留痕回到领取前，新会话的登记撤销。老会话的登记与墓碑这一轮从没被动过（deferFinalize），
      // 所以重派时不会撞上墓碑 —— 只把 childId 写回原值会让这张单再也派不出去（#182 审校高危）。
      const problems = typeof claim.rollback === 'function' ? await claim.rollback() : ['这次领取没带回回滚入口'];
      ledgerNote = problems.length
        ? `写者位没回滚干净（${problems.join('；')}）：先把台账 childId 改回原值再重派`
        : '写者位已按领取前快照整体还原（台账 childId/status、新会话登记都没留痕），可直接重派';
      rolledBack = problems.length === 0;
      // #220：会话确实没建出来 → 副本按「只拆目录、分支必留」清理，并把台账副本指针置空。
      // 以前这一轮什么都不清：目录与分支都还在（下次能重建），但台账随后被别的路径改成已失效
      // 指针时下一次 dispatch 就拿着不存在的路径起死会话；而清理若连分支一起删，连重建依据都没了。
      // 脏副本 / 分支上有未合并提交时 cleanupWorkspace 自己会拒（留现场），这里不 force。
      if (rolledBack && worktree && runCommand) {
        const cleaned = await cleanupWorkspace({
          issue: { id: issueId, worktree }, dir, runCommand, keepBranch: true,
        }).catch(() => null);
        if (cleaned?.ok) {
          ledgerNote += `；副本目录已移除、分支 issue-${issueId} 保留、台账副本指针已置空（${cleaned.branchKept ? '分支在' : '无分支记录'}，可直接重派）`;
        } else if (cleaned?.code) {
          ledgerNote += `；副本未拆（${cleaned.code}），现场保留：${worktree}`;
        }
      }
      // #228：回滚只把台账退回领取前，本轮立起的那行还在（一条空 READY，看起来像待开工真单）。
      // 会话确实没建出来时连行一起删 —— 但只删「裸行」，被别的派单领走过的不动。
      ledgerNote = await dropPhantomRow(ledgerNote);
    } else {
      // 会话可能真建出来了（执行器带了 id），或者本轮压根没有领取：不能把写者位退回给一个
      // 可能正在跑的会话，所以把推迟的那半段收尾（撤老会话登记 + 落墓碑）并记下新 childId。
      const finished = claim && typeof claim.finalize === 'function' ? await claim.finalize() : {};
      // #190：childId 要落，但排队中的 REVIEW 不许被这条失败收尾降级成 RUNNING（走同一份守卫）。
      let keptReview = false;
      // #400：守卫拒了这一笔时（PARKED/TRIAGING 冻结态）childId 根本没落盘 —— 回执不许说「已记入台账」。
      let keptNote = 'childId 已记入台账：会话若已建出，重派会复用它';
      try {
        const recorded = await markRunning(dir, issueId, { childId: createdId, worktree });
        keptReview = recorded.status === 'review';
        if (recorded.refused) {
          keptNote = `childId 未记入台账（${recorded.refused}：该单在冻结态，先 \`code_op set id=${issueId} triageAction=continue\` `
            + `或 \`code_op set id=${issueId} status=READY\` 再重派）`;
        }
      } catch { /* 盘坏就真没辙，回执里仍带 id */ }
      ledgerNote = keptNote
        + `${finished.unmarkNote ? `（${finished.unmarkNote}）` : ''}${finished.tombstoneNote || ''}`
        + (keptReview ? '；台账保持 REVIEW（排队中的单不因登记/换绑被降级，仍在待合并区）' : '');
    }
    return {
      ok: false, code: 'START_FAILED', childId: createdId, worktree,
      // #220：结构化原因码 —— 现场只剩空 report 时人要能一眼分出「副本缺」还是「spawn 死」。
      copyCode: 'SPAWN_FAILED',
      reason: `起子会话 ${createdId} 失败：${why}。${ledgerNote}。`,
      ...(rolledBack ? { rolledBack: true } : {}),
    };
  }
  noteUsed(inj.ids);
  // 会话真建出来了：这时才动领取里那半段不可逆的（撤销老会话登记 + 落墓碑），note 透进回执。
  const claimFinished = claim && typeof claim.finalize === 'function' ? await claim.finalize() : null;
  childId = String(started?.childId ?? childId);
  // #419：执行器可能返回它自己铸的 id（钉沙箱失败后重开等）。工位必须指向真在跑的那个会话，
  // 否则下一次判活看到的是个已失效的指针，双审校照旧能起来。
  if (slotHeld && childId !== slotHeld) {
    const repoint = await setReviewerSlot({ dir, issueId, field: metaField, expected: slotHeld, value: childId });
    if (!repoint.ok) {
      capsWarnings.push(`工位指针没改成 ${childId}（${repoint.code}：${repoint.reason}），台账仍记 ${slotHeld}：再派审校前先人工核对，否则会起第二个`);
    }
    slotHeld = repoint.ok ? childId : slotHeld;
  }
  const sandboxPinned = started?.sandboxPinned === true;
  const mode = 'create';
  const reviewScratch = scratch;
  // #176：只记**钉住了**的审校会话。钉不住的执行器（CLI，没有 Session）没有事实可记，
  // 由 recordLedger 显式写 null 覆盖上一轮证词（不许靠「不写」表达没钉住 —— 那是继承旧证词的入口）。
  // 也不许拿默认值替没钉住的执行器冒充一个档位。
  const pinnedSandbox = sandboxMode || (isMetaRole(wantRole) ? 'read-only' : '');
  const reviewSandbox = wantRole === 'reviewer' && sandboxPinned && SANDBOX_MODES.includes(pinnedSandbox)
    ? { mode: pinnedSandbox, spawnBlocked: sandboxBlocksSpawn(pinnedSandbox) }
    : null;
  // #194：审校区间的起点随派单返回（派单是唯一写入口 → 起点与「审校者读到的树」同源）。
  // 拿不到起点 sha 就是 null：结论层会把它判成 REVIEW_UNBOUND，绝不替它编一个。
  const reviewStart = wantRole === 'reviewer' ? buildReviewStart({ sha: pendingCommit?.sha }) : null;
  return {
    childId, worktree, mode, reviewScratch, sandboxPinned, reviewSandbox, pendingCommit, capsWarnings, reviewStart,
    ...branchInfo,
    ...(writerNote ? { writerNote } : {}),
    ...(claimFinished?.unmarkNote ? { unmarkNote: claimFinished.unmarkNote } : {}),
    ...(claimFinished?.tombstoneNote ? { tombstoneNote: claimFinished.tombstoneNote } : {}),
  };
}

/**
 * 阶段九：副本/字段落台账（upsertIssue）。落账失败不能吞掉子会话：至少把
 * childId/RUNNING 记进台账再原样抛出（与原实现同构，本函数不吞异常）。
 * `write` 只是给测试留的注入点（同 `runCommand` 的用法），默认就是 upsertIssue。
 */
export async function recordLedger({ dir, issueId, issue, known, childId, mode, role, folders, tags, worktree, worktreeBaseSha = '', pendingCommit, declaredCaps, rebind = null, reviewSandbox = null, reviewStart = null, agent = null, write = upsertIssue }) {
  // 副本记到 issue 行（一条 issue 一根分支一个副本）。
  // 元角色（reviewer / auditor）不改 childId/role/status：那是实现者的工位记录，
  // 改了会让「再派实现者」判成新会话，也会把已过审（REVIEW）的单从待合并区里挤出去。
  // 它们的归属只记在会话标记里（审计另记一份 auditorChildId 便于查是谁审的）。
  const roleName = String(role ?? '').trim() || 'worker';
  const at = new Date().toISOString();
  // #190：这条落账也会写 status:'RUNNING'，排队中的 REVIEW 不许被它降级 —— 判据只有一份
  // （concerto-dispatch-bind.js 的 isQueuedReview），不在调用点各写一遍 if。
  const current = isMetaRole(roleName) ? null : await getIssue(dir, issueId).catch(() => null);
  const keepReview = isQueuedReview(current);
  // #258：写守卫也认 FAILED（跑挂 = 结束），重派失败单是正常流程 —— 这一笔就是「重新开工」，
  // 显式 reopen（顺带清掉 failed 关单理由）。DONE 不在内：那要人先 set 重开。
  const reopen = isRedoable(current);
  // 会话流水：一单可能同时有实现者/审校/审计三拨会话，「谁在什么时候被起/被复用」只靠 childId
  // 一个槽位看不出来。这里留最近 10 条，排查「同副本两个会话」时是第一现场证据。
  // #183：带 sessionId —— 结算时按它精确取「本轮」事实；时间戳只能表明先后，不能表明是哪一轮
  // （落账失败的那一轮没有痕迹，按最近一条挑就会拿到上一轮的证词）。
  const sessionLog = [
    ...(Array.isArray(known?.sessionLog) ? known.sessionLog : []),
    { id: childId, sessionId: childId, role: roleName, mode, at },
  ].slice(-10);
  const ledger = {
    id: issueId,
    sessionLog,
    ...(folders.length ? { folders } : {}),
    ...(tags.length ? { tags } : {}),
    ...(isMetaRole(roleName) ? {} : { childId, ...(keepReview ? {} : { status: 'RUNNING' }), role: roleName }),
    ...(roleName === 'auditor' ? { auditorChildId: childId } : {}),
    // #176：审校被钉到哪个沙箱、那档能不能起子进程 —— 只由这里写（派单是唯一知道事实的地方），
    // 结算时 recordReview 原样搬进 review.sandbox。审计虽然也是元角色，但合并闸的覆盖率裁决只认审校。
    // reviewer 一律写：钉住了落事实，钉不住（CLI 执行器 / 追回旧会话）显式写 null 清掉上一轮的。
    // 只写不清会让这一轮继承上一轮的 spawnBlocked=true —— A′ 的卖点是「只有本轮的证词才算数」。
    // #183：事实也带 sessionId，读侧只认本轮的（同轮多条取最后一条）。
    ...(roleName === 'reviewer'
      ? { reviewSandbox: reviewSandbox?.mode ? { ...reviewSandbox, sessionId: childId, at } : null }
      : {}),
    // #194：审校区间起点（起点 sha + 起点时间）。同样只由 reviewer 写，理由与上一条一致：
    // 派单是唯一知道「审校者读到哪棵树」的地方 —— #76 的 `reviewBindSha` 就并入这里的
    // `startedAtSha`（同一次写入、同一个 sha），不再另存一份同值字段（#194 审校：两条并行方案）。
    // auditor 是元角色但不写它：一个字段承载两种语义，派审计就会盖掉审校起点，
    // 之后补记的 PASS 绑到没人审过的 commit 上。
    // 新派一轮 = 新对象整体覆盖上一轮的 verdict —— 语义正好是「这一轮还没有结论」，
    // 合并闸随即按 REVIEW_REQUIRED 拒。
    // #412：覆盖的只是「本轮结论」，不是上一轮的证据 —— 上一轮那份结论先并进 review.history
    // 再写新起点。少了这一步，recordReview 的累加永远拿不到 prevReview.verdict，
    // 生产序列上 history 恒为空（#402 的返工留痕只在手工 stamp 的路径上成立）。
    ...(roleName === 'reviewer' && reviewStart ? { review: carryReviewHistory(reviewStart, known?.review) } : {}),
    ...(deriveWriteScope(issue, folders).length ? { write_scope: deriveWriteScope(issue, folders) } : {}),
    ...(declaredCaps?.length ? { caps: declaredCaps } : {}),
    // #174：判死换绑留痕（from/to/at/operator），待合并区据此显示「已换绑」。
    ...(rebind ? { rebind } : {}),
    worktree,
    // #424：分支是本次新建的就把实际基座 sha 记进 `worktreeBaseSha`（`baseSha` 是 PR 的 baseRefOid，别混用同一个键）。
    ...(worktreeBaseSha ? { worktreeBaseSha } : {}),
    // #104：审校/审计不改单子本身（它们的「任务」是审这堆 commit），调用方随手传的
    // title/body 只是本次提示，不该落账 —— 落了就整条覆盖台账里的计划原文，
    // #100 的「台账兜底读计划」随即只读到一句提示，偏离判定再次空转。
    // worker 仍按「非空才写」维护台账（直派路径要能在面板显示标题 + 正文）。
    ...(isMetaRole(roleName) ? {} : {
      ...(issue?.title ? { title: issue.title } : {}),
      ...(issue?.body ? { body: issue.body } : {}),
    }),
  };
  // #191：落账会写 childId —— 先让身份可解析（元角色不写 childId，不动登记）。
  if (!isMetaRole(roleName)) ensureWriterMark(childId, { dir, issueId, worktree });
  let written;
  try {
    written = await write(dir, ledger, { ...(reopen ? { reopen: true } : {}), agent });
  } catch (error) {
    // #183：落账失败的那一轮也必须留痕。以前这一轮什么都不写，结算时按「最近一条审校流水」
    // 取事实就会拿到上一轮的 reviewSandbox —— 钉不住的轮次继承 spawnBlocked=true，覆盖率闸
    // 把一条验证没跑的 PASS 放行。占位带本轮 sessionId + noLedger 标记：读侧见到它判
    // 「本轮事实不可判」，而不是回落到更早一轮。仍走同一条原子写（upsertIssue），不另开写口。
    // #190：兜底这条同样不许把排队中的 REVIEW 悄悄改成 RUNNING —— 失败路径不是例外，
    // 判据仍是上面那一份 keepReview（isQueuedReview），不在这里重写 if。
    const why = error instanceof Error ? error.message : String(error);
    const placeholder = {
      id: issueId,
      sessionLog: [...(Array.isArray(known?.sessionLog) ? known.sessionLog : []), {
        id: childId, sessionId: childId, role: roleName, mode, at,
        noLedger: `NO_LEDGER:${childId}`, error: why,
      }].slice(-10),
      // 落账失败也要能把在飞的子会话找回来（同原保底写法）。
      ...(isMetaRole(roleName) ? {} : { childId, ...(keepReview ? {} : { status: 'RUNNING' }) }),
      // reviewer 显式写 null：这一轮没有可采信的事实，别让读侧去接手更早那份。
      ...(roleName === 'reviewer' ? { reviewSandbox: null } : {}),
    };
    // 回执要说清「本轮事实不可判」以及为什么 —— 出问题的人是看回执的人，不是读代码的人。
    // 先归一成 Error 再挂字段：非对象抛出（`throw 'boom'`）上直接加属性会抛
    // `Cannot create property … on string`，把原始失败原因整个顶掉。
    const failed = error instanceof Error
      ? error
      : Object.assign(new Error(why, { cause: error }), error && typeof error === 'object' ? error : {});
    failed.factUnavailable = { sessionId: childId, noLedger: `NO_LEDGER:${childId}`, reason: '' };
    try {
      const res = await write(dir, placeholder, { ...(reopen ? { reopen: true } : {}), agent });
      // 台账守卫（已落地 / 状态回退）不抛异常，回 ok:false —— 那也等于占位没进盘，不许当写成了。
      if (res?.ok === false) throw new Error(`台账守卫拒绝（${res.code ?? 'UNKNOWN'}，保留 ${res.kept ?? '?'}）`);
      failed.factUnavailable.reason = `本轮派单事实不可判：占位已写入（${failed.factUnavailable.noLedger}），结算时按「无事实」处理。`;
    } catch (placeholderError) {
      const why2 = placeholderError instanceof Error ? placeholderError.message : String(placeholderError);
      failed.factUnavailable.reason = `本轮派单事实不可判：占位也写不进台账（${why2}），结算时按「无事实」处理。`;
    }
    throw failed;
  }
  // #396：写域闸拒绝 = 身份问题，不是「守卫顺手拒了某个字段」。别的守卫在这里静默（派单要继续），
  // 写域被拒必须炸出来：静默就等于回执说「已落账」，而台账里判据范围一个字都没动。
  if (written?.ok === false && written.code === 'WRITE_SCOPE_IDENTITY_UNKNOWN') {
    throw Object.assign(
      new Error(`写域没落账（WRITE_SCOPE_IDENTITY_UNKNOWN）：${written.refused?.reason ?? '写域只能由主 Agent（根会话）改'}`),
      { code: written.code },
    );
  }
  return keepReview ? { reviewKept: true } : {};
}

/**
 * #412：派审校写新起点时，把上一轮那份结论并进 `review.history`。
 *
 * 条目形状与 recordReview 的累加逐字段一致（谁、什么时候、判了什么、绑哪棵树、原文），
 * 上限也共用同一个 MAX_REVIEW_HISTORY —— 两条写路径各写一个数，迟早会出现「派单记得住
 * 6 条、结算只留 5 条」这种没人能解释的台账。
 * `prev` 是调用方手上的台账行（`known`）：reviewer 是元角色，recordLedger 本来就不为它读盘。
 */
function carryReviewHistory(reviewStart, prev) {
  const carried = [
    ...(Array.isArray(prev?.history) ? prev.history : []),
    ...(prev?.verdict
      ? [{
        verdict: prev.verdict,
        by: prev.by ?? '',
        at: prev.at ?? '',
        sha: prev.startedAtSha ?? prev.headSha ?? '',
        report: prev.report ?? '',
      }]
      : []),
  ].filter((entry) => entry?.verdict).slice(-MAX_REVIEW_HISTORY);
  return carried.length ? { ...reviewStart, history: carried } : reviewStart;
}
