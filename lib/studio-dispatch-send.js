import { mintChildId } from './studio-ids.js';
import { isMetaRole } from './studio-review.js';
import { existsSync } from 'node:fs';
import { upsertIssue } from './studio-store.js';
import { unmarkChild } from './session-roles.js';
import { claimWriter } from './studio-writer.js';
import { commitWorktreePending, makeReviewScratch } from './studio-worktree.js';
import { runningCount, deriveWriteScope } from './studio-dispatch-decide.js';

// 约定：阶段子函数失败一律**原样**返回 `{ ok:false, code, reason }`（调用方透传），
// 成功返回值对象；错误文案/错误码逐字保留，不在外层重写。

/**
 * 阶段七（reuse 分支）：追回同一条 issue 的持久子会话（串行追加，不新开枝杈）。
 * 副本不存在时重建；注入物化知识 + 两段注入 + 冷恢复记忆后 send。
 * @returns {Promise<{ok:false,code:string,reason:string} | {childId:string, worktree:string}>}
 */
export async function sendExisting({ plan, worktree, outgoing, promptAnchor, ex, signal, dir, wantRole, folders, repos, memoryFor, makeWorkspace, knowledgeFor, getInjection, noteUsed }) {
  // 同一条 issue：追回同一个持久子会话（串行追加，不新开枝杈）。
  let childId = plan.childId;
  // 副本被人删了 / 上一轮结算时清了 / 机器重启清空 → 子会话 cwd 指向不存在目录。
  // 重建一份（不是退回仓库根：那等于在真实工作树上就地改）。
  if (!worktree || !existsSync(worktree)) {
    const again = await makeWorkspace();
    if (!again.ok) {
      return {
        ok: false, code: again.code,
        reason: `追回的子会话副本已不存在，重建失败（${again.code}）：${again.reason}`,
      };
    }
    worktree = again.worktree;
  }
  try {
    const inj = await getInjection();
    const kp = knowledgeFor(worktree);
    const body = [kp, inj.text, outgoing + promptAnchor].filter(Boolean).join('\n\n');
    const text = await withMemory(memoryFor, childId, body);
    await ex.send({ childId, text, signal });
    noteUsed(inj.ids);
  } catch (error) {
    // 目录/冷恢复都失败（子会话真没了、或执行器拒绝该地址）→ 报出来，别静默吞掉让 issue 卡住。
    return {
      ok: false, code: error?.code === 'NO_SEND_MESSAGE' ? 'NO_SEND_MESSAGE' : 'REUSE_FAILED',
      reason: `追回子会话 ${childId} 失败：${error instanceof Error ? error.message : String(error)}。可先 settleIssue 收尾该单再重派。`,
    };
  }
  return { childId, worktree };
}

// 把子 Agent 自己上次的结论读回来垫在指令前面。冷恢复（换进程 / 追回 idle 子会话）时，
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
  // 新建受「在飞 ≤ maxGroups」约束；追回自己不受限（那是串行续做）。
  // reviewer / auditor 同样不吃这道闸：并行分叉是默认模式，两单在飞就派不出审校，
  // 那审校闸在最常见的形态下等同不存在（跟队列闸同口径：审校不算产出）。
  if (!isMetaRole(wantRole) && runningCount(issues) >= maxGroups) {
    return {
      ok: false, code: 'TOO_MANY_GROUPS',
      reason: `在飞的单已有 ${runningCount(issues)} 个（${issues.filter((i) => String(i?.status ?? '').toUpperCase() === 'RUNNING').map((i) => '#' + i.id).join('、')}），上限 ${maxGroups}。等其中一单结算再派。`,
    };
  }
  const made = await makeWorkspace();
  if (!made.ok) return { ok: false, code: made.code, reason: made.reason };
  let worktree = made.worktree;
  let childId = mintChildId(issueId);
  // 审校/审计要跑 demo、要写临时文件 —— 只读沙箱连 mkdtemp 都拦（#35 两轮审校都死在这）。
  // workspace-write 的边界是会话自己的 workspace root，所以给它一个一次性草稿副本当 cwd：
  // 真 worktree 保持只读，草稿用完不回收（由 merge/cancel 顺手清）。
  let scratch = null;
  let sandboxMode = '';
  let pendingCommit = null;
  if (isMetaRole(wantRole)) {
    // 不变式「被审对象 == 被合并对象」的地基：草稿是 clone 出来的，只看得见 commit。
    // 真副本工作区里没提交的改动 clone 不到 —— 不先收进 commit，审的就是旧那一版。
    // #138：收窄到写域内才提交；域外改动拒提交（COMMIT_OUT_OF_SCOPE），不替实现者把越界改动落成 commit。
    const pending = await commitWorktreePending(worktree, issueId, runCommand, ledgerRow);
    if (!pending.ok) {
      if (pending.code === 'COMMIT_OUT_OF_SCOPE') {
        return { ok: false, code: 'COMMIT_OUT_OF_SCOPE', reason: `issue #${issueId} 的副本有写域外改动，拒绝派${wantRole === 'auditor' ? '审计' : '审校'}（不替实现者提交越界改动）：${pending.reason}` };
      }
      return { ok: false, code: 'WORKTREE_COMMIT_FAILED', reason: `issue #${issueId} 的副本有未提交改动，但提交失败，拒绝派${wantRole === 'auditor' ? '审计' : '审校'}（带着看不见的改动去审等于没审）：${pending.reason}` };
    }
    pendingCommit = pending;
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
  const kp = knowledgeFor(worktree);
  const inj = await getInjection();
  const prompt = [kp, inj.text, promptPrefix + outgoing + promptAnchor].filter(Boolean).join('\n\n');
  // #182：写者位在**起会话之前**领，领不到就不许起。
  // 事故形态正是「先起会话、起完才覆盖台账 childId」—— 判活用的是调用方手里的旧快照，
  // 于是插件在别人正写着副本的时候又起了一个写者。这里 fresh 读台账再判（claimWriter）。
  let claim = null;
  if (!isMetaRole(wantRole) && ledgerRow) {
    const claimArgs = {
      repoDir: dir, repoIdentity: dir, issueId, sessionId: childId, label: `issue:${issueId}`,
      parentId: String(parentId ?? ''), runCommand, executor: ex, root: dir,
    };
    claim = await claimWriter(claimArgs);
    // 判不出老写者死活时照样放行：新建会话这条路本来就只有「判出还活着」才该拒（那是事故形态）。
    // 判不出就按老规矩换绑，但留痕 rebind.forced —— 别让一个再也叫不醒的会话把单永久锁死。
    if (!claim.ok && claim.code === 'CHILD_LIVENESS_UNKNOWN') claim = await claimWriter({ ...claimArgs, force: true });
    if (!claim.ok) {
      const who = claim.owner ? `会话 ${claim.owner} 正在写这个副本` : '判不出当前写者是否还活着';
      return {
        ok: false, code: claim.code,
        reason: `issue #${issueId} 没有起会话（${claim.code}）：${claim.code === 'CHILD_CONFLICT' ? who : (claim.reason || who)} —— 一个副本只有一个写者。`
          + '等它结算，或先 `code_op cancel` 再派；不许先起会话后登记。',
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
    const ledgerNote = isMetaRole(wantRole)
      ? '审校/审计不改台账工位记录，childId 只在本回执里'
      : 'childId 已记入台账：会话若已建出，重派会追回它；若没建出，先 settleIssue 收尾再重派';
    if (!isMetaRole(wantRole)) {
      // 会话确实没建出来（执行器异常上没带 id）→ 把写者位还回去：否则这条 issue 会被一个
      // 不存在的 childId 永久占住，下一次派单判活 unknown、谁也领不到（#182 引进领取后新增的死角）。
      if (claim && !createdReal) {
        try { unmarkChild(childId, { issue: String(issueId), repo: dir }); } catch { /* 没登记上也等于还回去了 */ }
        try { await upsertIssue(dir, { id: issueId, childId: claim.previous || '', status: 'RUNNING', worktree }); } catch { /* 同上 */ }
      } else {
        try { await upsertIssue(dir, { id: issueId, childId: createdId, status: 'RUNNING', worktree }); } catch { /* 盘坏就真没辙，回执里仍带 id */ }
      }
    }
    return { ok: false, code: 'START_FAILED', childId: createdId, worktree, reason: `起子会话 ${createdId} 失败：${why}。${ledgerNote}。` };
  }
  noteUsed(inj.ids);
  childId = String(started?.childId ?? childId);
  const sandboxPinned = started?.sandboxPinned === true;
  const mode = 'create';
  const reviewScratch = scratch;
  return { childId, worktree, mode, reviewScratch, sandboxPinned, pendingCommit, capsWarnings };
}

/**
 * 阶段九：副本/字段落台账（upsertIssue）。落账失败不能吞掉子会话：至少把
 * childId/RUNNING 记进台账再原样抛出（与原实现同构，本函数不吞异常）。
 */
export async function recordLedger({ dir, issueId, issue, known, childId, mode, role, folders, tags, worktree, pendingCommit, declaredCaps }) {
  // 副本记到 issue 行（一条 issue 一根分支一个副本）。
  // 元角色（reviewer / auditor）不改 childId/role/status：那是实现者的工位记录，
  // 改了会让「再派实现者」判成新会话，也会把已过审（REVIEW）的单从待合并区里挤出去。
  // 它们的归属只记在会话标记里（审计另记一份 auditorChildId 便于查是谁审的）。
  const roleName = String(role ?? '').trim() || 'worker';
  // 会话流水：一单可能同时有实现者/审校/审计三拨会话，「谁在什么时候被起/被追回」只靠 childId
  // 一个槽位看不出来。这里留最近 10 条，排查「同副本两个会话」时是第一现场证据。
  const sessionLog = [
    ...(Array.isArray(known?.sessionLog) ? known.sessionLog : []),
    { id: childId, role: roleName, mode, at: new Date().toISOString() },
  ].slice(-10);
  const ledger = {
    id: issueId,
    sessionLog,
    ...(folders.length ? { folders } : {}),
    ...(tags.length ? { tags } : {}),
    ...(isMetaRole(roleName) ? {} : { childId, status: 'RUNNING', role: roleName }),
    ...(roleName === 'auditor' ? { auditorChildId: childId } : {}),
    // #76：派审校前落的那个 commit 就是「被审对象」。记下它的 sha，
    // 审校结算时优先绑它 —— 否则实现者审校期间再提交，PASS 会绑到审校者没看过的新 HEAD。
    // #79：**只由 reviewer 写**。auditor 也是元角色，但它的绑定是另一件事：一个字段承载两种语义，
    // 派审计就会覆盖审校快照，之后补记的 PASS 绑到审计那一刻的 HEAD（没人审过它），
    // 且 bindNote 会把「审计覆盖」错归因成「实现者又提交了」。审计暂不写任何绑定（无读方，YAGNI）。
    ...(roleName === 'reviewer' && pendingCommit?.sha ? { reviewBindSha: pendingCommit.sha } : {}),
    ...(deriveWriteScope(issue, folders).length ? { write_scope: deriveWriteScope(issue, folders) } : {}),
    ...(declaredCaps?.length ? { caps: declaredCaps } : {}),
    worktree,
    // #104：审校/审计不改单子本身（它们的「任务」是审这堆 commit），调用方随手传的
    // title/body 只是本次提示，不该落账 —— 落了就整条覆盖台账里的计划原文，
    // #100 的「台账兜底读计划」随即只读到一句提示，偏离判定再次空转。
    // worker 仍按「非空才写」维护台账（直派路径要能在面板显示标题 + 正文）。
    ...(isMetaRole(roleName) ? {} : {
      ...(issue?.title ? { title: issue.title } : {}),
      ...(issue?.body ? { body: issue.body } : {}),
    }),
  };
  try {
    await upsertIssue(dir, ledger);
  } catch (error) {
    // 落账失败不能吞掉子会话：至少把 childId/RUNNING 记进台账（谁在飞得查得到），再把原错误抛出。
    if (!isMetaRole(roleName)) {
      try { await upsertIssue(dir, { id: issueId, childId, status: 'RUNNING' }); } catch { /* 保底也失败就真没辙 */ }
    }
    throw error;
  }
}
