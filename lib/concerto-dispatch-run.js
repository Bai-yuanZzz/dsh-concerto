import { isMetaRole } from './concerto-review.js';
import { ensureWorktree, gitGate, probeCopy } from './concerto-worktree.js';
import { loadIssues, upsertIssue } from './concerto-store.js';
import { markOf, isTombstoned, sessionIdOf } from './session-roles.js';
import { classify, logClassify } from './session-classify.js';
import { materializeKnowledge, bumpUsed } from './concerto-knowledge.js';
import { MAX_GROUPS, normalizeMaxGroups, buildInjection, decideDispatch, decideReuse, probeWriterSlots, formatSlot, REUSE_STATES } from './concerto-dispatch-decide.js';
import { forgeOutgoing, resolveIssueFields, checkTriage, resolveExecutor, checkCaps } from './concerto-dispatch-prepare.js';
import { sendExisting, startNew, recordLedger } from './concerto-dispatch-send.js';
import { adoptConcertoChild } from './concerto-child-adopt.js';

/**
 * 派一个 issue 到它该去的持久子会话。
 *
 * 本文件只保留 `dispatchIssue` 的**阶段编排**（每个阶段一个子函数，失败对象原样透传）：
 *   ① forgeOutgoing（prepare）—— 入参解析 + 任务书锻造
 *   ② resolveIssueFields（prepare）—— folders/tags/repos
 *   ③ checkTriage（prepare）—— split/blocked 分流拦截（台账行取判据）
 *   ④ resolveExecutor（prepare）—— 执行器解析 + 能力表校验
 *   ⑤ checkCaps（prepare）—— §6.5 能力校验（硬缺拒派、软缺警告）
 *   ⑥ decidePlan（本文件）—— 目录快照 + 复用判定 + 仓库串行闸
 *   ⑦ sendExisting（send）—— reuse：复用持久子会话
 *   ⑧ startNew（send）—— create：在飞闸 + 新副本 + 起会话（元角色先落 pending commit + 草稿）
 *   ⑨ recordLedger（send）—— 副本/字段落台账（失败保底 + 原样抛出）
 * 子函数体是原 dispatchIssue 的线性段落原样搬移；本文件新增的行只有 glue
 * （阶段调用 + `if (r.ok === false) return r;` 透传）与阶段命名注释。
 *
 * @param {object} opts
 * @param {string} opts.dir            仓库目录（台账所在）
 * @param {{id:string,title?:string,folders?:string[],tags?:string[]}} opts.issue
 * @param {string} opts.prompt         本次投给子会话的任务正文
 * @param {object} opts.parent         父 Agent（前台工作区会话）
 * @param {object} [opts.executor]     执行器（lib/executor.js）：派单只认它的 start/send/list/isLive，
 *                                     于是 DSH 子 Agent、本机 CLI、别的 Agent 都能挂进同一套流程
 * @param {object} [opts.subagents]    host subagents 服务（没给 executor 时用它兜一个 DSH 执行器）
 * @param {object} [opts.agents]       host agents 服务（判 childId 是否还活）
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.maxGroups]
 * @param {(childId:string)=>Promise<string>|string} [opts.memoryFor] 读该子会话上次落盘的结论（冷恢复用）
 * @param {Function} [opts.trackConcertoChild] runtime 的在飞表登记闭包。失败回执带 childId 时用它把
 *        那条会话登记进在飞表（#154：不登记 = 结束事件被丢弃、报告不回写）；省略则回执自报「需人工认领」。
 * @returns {Promise<{ok:true, mode:string, childId:string, worktree?:string, tags?:string[]}
 *                 | {ok:false, code:string, reason:string, childId?:string, adopted?:string}>}
 *         失败也可能带 childId：会话已经建出来、后续步骤（落账）才失败时（#154），
 *         不抛裸异常，回执里交出那条会话的 id 并顺手登记（adopted 记录登记结果）。
 */
export async function dispatchIssue({
  dir, issue, prompt, parent, executor, subagents, agents, signal, route, maxGroups = MAX_GROUPS, role = 'worker',
  promptPrefix = '', promptAnchor = '', semanticRoute = null, runCommand = null, memoryFor = null, proposeGitInit = false,
  trackConcertoChild = null,
}) {
  maxGroups = normalizeMaxGroups(maxGroups);
  // 阶段①：入参解析 + 任务书锻造。
  const staged = await forgeOutgoing({ dir, issue, prompt, parent, role, runCommand });
  if (staged.ok === false) return staged;
  const { issueId, wantRole, outgoing: forgedOutgoing } = staged;

  // 阶段②：folders / tags / repos（两段注入在**校验通过、真要发**的时候才算，见阶段⑦⑧）。
  const { folders, foldersHint, tags, repos } = await resolveIssueFields({ issue, dir, semanticRoute });

  // 阶段③：分流拦截（split/blocked 不派实现者）。
  const data = await loadIssues(dir);
  const issues = data.issues;
  const triaged = checkTriage({ issues, issue, issueId, wantRole });
  if (triaged.ok === false) return triaged;
  const known = triaged.ledgerRow ?? null;

  // 阶段④：执行器解析（显式给的优先，subagents 兜一个 DSH 执行器）。
  const execd = await resolveExecutor({ executor, subagents, agents, parent, route, signal });
  if (execd.ok === false) return execd;
  const ex = execd.ex;

  // 阶段⑤：能力校验（硬缺拒派；软缺警告 + 元角色任务书前插提醒）。
  const caps = checkCaps({ ex, issue, known, wantRole, outgoing: forgedOutgoing });
  if (caps.ok === false) return caps;
  const outgoing = caps.outgoing;
  const capsWarnings = caps.capsWarnings;
  const declaredCaps = caps.declaredCaps;

  // 阶段⑥：目录快照 + 复用判定（decideDispatch）+ 仓库级串行闸。
  // 两段注入（最近活动 + 相关经验）在**校验通过、真要发**的时候才算 ——
  // 放前面会让被 git 闸/在飞闸挡回去的派单也给知识条目加命中，还会白读盘。
  //
  // #174 整改：E2（父子归属）的探测范围取**派单方自己的 id**，不取被判会话的会话标记。
  // 标记是生命周期产物：结算时 unmarkSettled 会抹掉它（lib/index-child-end.js），而
  // 「实现者结算 → 审校 FAIL → 打回同一实现者」这条主线正是**结算之后**才要判活 ——
  // 只靠标记就必然拿不到 parentId，执行器只好回 unknown，打回恒被拒。派单方 id 本轮现成、
  // 也不随被判会话的生死消失，所以它优先，标记只当兜底（老执行器/老调用方）。
  const dispatcherId = String(parent?.id ?? '').trim() || sessionIdOf(parent);
  const planned = await decidePlan({ ex, signal, issues, known, wantRole, data, dir, dispatcherId });
  if (planned.ok === false) return planned;
  const plan = planned.plan;

  let childId;
  let mode = plan.mode;
  // 只读沙箱是否真的钉上了。审校恒走 create 分支，所以这里只有 create 会置 true。
  let sandboxPinned = false;
  // 副本（用户定的「一单一副本」）：子会话永远钉在副本上改，绝不碰真实工作目录。
  // 复用时沿用本单 issue 行记的副本；create 时新建一份并记到 issue 行。
  let worktree = plan.mode === 'reuse' ? (known?.worktree ?? null) : null;
  // #220：副本状态的原因码（COPY_REBUILT / COPY_MISSING / SPAWN_FAILED），进回执，别只留一句「子会话失败」。
  let copyCode = null;
  // #238：分支是本次新建的（无存在证据）→ 带 base 进回执，别让人猜分支从哪开的。
  let branchInfo = null;
  // #424：同一个基座 sha 要并进下面那一笔台账写（`worktreeBaseSha`）—— 建副本时新单的行还没立起来。
  let worktreeBaseSha = '';
  // #433：复用的副本基座落后前置、被重置到最新主干时，回执要说出来（否则「副本是哪一刻的树」只有 git 现场知道）。
  let baseNote = '';
  // #445：`baseNote` 有两种相反的意思（树真被重置过 / 树没动但主干走了），回执把 `baseShift` 一起交出去，
  // 下游按字段选通告，不按措辞猜。
  let baseShift = '';
  let reviewScratch = null;
  // #176：审校沙箱事实（{mode, spawnBlocked}），只由 startNew 在真的钉住时给出。
  let reviewSandbox = null;
  // #194：审校区间起点（{startedAtSha, startedAt}），同样只由 startNew 给出。
  let reviewStart = null;
  // 领取阶段的回执话（#182 低3）：撤销老会话登记 / 落墓碑这两条 note 以前在新建路径被丢了，
  // 操作者看不到「老会话已被换下」的痕。
  let claimNotes = null;
  // #74：派审校/审计前把副本未提交改动落成的那个 commit（{committed, sha}），回执透传给调用方。
  let pendingCommit = null;
  // #190：落账时若发现本单在待合并区排队（REVIEW），状态被守卫保住 —— 回执点名，别报成 RUNNING。
  let ledgerWrite = null;
  // #221：放行时台账里的死写者没占名额 —— 这句话来自 startNew，回执原样透出（不改台账状态）。
  let startedWriterNote = '';

  // #154：失败回执只要带着 childId，就说明会话已经建出来了 —— 「交回 id」与「登记它」必须成对。
  // 只交 id 不登记，那条会话结束时在 handleChildEnd 里被 `if (!entry) return;` 丢弃：报告不回写、
  // 状态不结算、单子永久 RUNNING，也没人知道它在跑。所有失败出口都过这里，不在每个调用点各写一半。
  const failReceipt = (receipt) => {
    if (!receipt.childId) return receipt;
    // #182：领取已整体回滚 = 会话确实没建出来。这时再登记就是给一个不存在的会话发写权（工具闸会把它
    // 当 intruder 把副本锁死），所以只交 id、不认领。
    if (receipt.rolledBack) {
      return { ...receipt, adopted: '会话没建出来，写者位已按领取前快照还原：这条单可以直接重派。' };
    }
    // 审校/审计的会话**不**收进在飞表：没有身份标记时 handleChildEnd 会把它当实现者去 settleIssue，
    // 把 REVIEW 的单子写坏。id 照样交回，由主 Agent 决定怎么收尾（与失败回执的既有口径一致）。
    if (isMetaRole(wantRole)) {
      return { ...receipt, adopted: `审校/审计会话没有身份标记，未收进在飞表：${receipt.childId} 只在本回执里，由主 Agent 决定怎么收尾。` };
    }
    const adopted = adoptConcertoChild({
      childId: receipt.childId, dir, issueId, parentId: parent?.id, role: wantRole,
      worktree: receipt.worktree ?? worktree ?? '', track: trackConcertoChild,
    });
    return adopted.ok
      ? { ...receipt, adopted: adopted.note }
      : { ...receipt, adopted: adopted.reason, adoptCode: adopted.code };
  };

  // 目标目录必须是 git 仓库：没 git 就没有分支与合并，派单无从谈起。
  const gate = await gitGate(dir, issueId, runCommand, proposeGitInit, Boolean(issue?.gitInitAsked));
  if (gate) {
    if (gate.code === 'GIT_INIT_PROPOSE') {
      try { await upsertIssue(dir, { id: issueId, gitInitAsked: true }); } catch { /* 记不上也问一次无妨 */ }
    }
    return { ok: false, code: gate.code, reason: gate.reason };
  }

  // 开一份新副本：`git worktree add`（同仓库分支，几乎零成本）。
  // create 分支用它；reuse 分支在「上一轮结算把副本清掉了」时也用它 ——
  // 一单一副本下，结算必然删副本（PR 建成 / FAILED 都走 cleanupWorkspace），
  // 而 issue 行的 childId 还留着，于是下一单会判成 reuse 却拿到一个已删除的路径。
  // 这里重建副本、仍把消息发给老子会话，上下文复用不受影响。
  // 派单路径永远**复用**已存在的副本，绝不删了重开：副本里常躺着实现者未提交的改动，
  // 而 reviewer 恒 create 且路径固定（`.Concerto/worktrees/issue-N`）——
  // 以前这里 remove --force 再 add，等于派一次审校就把实现成果整棵抹掉，
  // reviewer 审干净树写 PASS、合并无内容，闸被实质绕过（reviewer 实际复现过两次）。
  // #445 回归：基座新鲜度只对**写者**判 —— reviewer/auditor 复用同一份副本，审的就是实现者那棵树，
  // 重置它等于派一次审校就抹掉实现成果；那条闸的 fail-closed 也会抢在 commit 失败之前把拒因说错。
  const makeWorkspace = () => ensureWorktree(dir, issueId, runCommand, { reuseIfExists: true, driftCheck: !isMetaRole(wantRole) });

  // 已有结论物化进副本，任务书只留路径（grape 的做法：经验不进提示词，进工作目录）。
  // 写不进去就当没有 —— 记忆是加速器，不是派单的前置条件。
  const knowledgeFor = async (wt) => {
    try {
      return (await materializeKnowledge({ worktree: wt, repoRoot: dir, role: wantRole })).pointer;
    } catch { return ''; }
  };

  // 两段注入延后到真要发时才算（见上方注释），这里只留取用器。
  // 语义初判出来的 folders 只当路由提示（知识库匹配），不进写域：folders 只含显式声明值。
  const routeFolders = [...folders, ...foldersHint];
  const getInjection = () => buildInjection(dir, { role: wantRole, folders: routeFolders, repos });
  // 派单成功才记命中：失败路径不污染 hits/lastUsedAt。
  const noteUsed = (ids) => { if (ids.length) bumpUsed(dir, ids).catch(() => {}); };

  if (plan.mode === 'reuse') {
    // 阶段⑦：复用本单的持久子会话（串行追加，不新开枝杈）。
    // #220：复用前先问盘。台账 `worktree` 字段有值 ≠ 副本还在（失败清理会把目录拆掉），
    // 直接发下去就是一个 cwd 指向不存在目录的子 Agent —— 开工即死、report/progress 双空、再派再死。
    if (worktree) {
      const probe = await probeCopy({ worktree, issueId, dir, runCommand });
      if (!probe.ok) {
        copyCode = 'COPY_MISSING';
        const again = await makeWorkspace();
        if (again.ok === false) {
          return failReceipt({
            ok: false, code: again.code ?? 'COPY_MISSING', ...(copyCode ? { copyCode } : {}),
            reason: `issue #${issueId} 的副本已不可用（${probe.reason}），重建也失败（${again.code}）：${again.reason}`,
          });
        }
        worktree = again.worktree;
        copyCode = 'COPY_REBUILT';
        if (again.branchCreated) {
          branchInfo = { branchCreated: true, branchBase: again.branchBase, branchBasis: again.branchBasis };
        }
        if (again.baseNote) baseNote = again.baseNote;
        if (again.baseShift) baseShift = again.baseShift;
        worktreeBaseSha = again.worktreeBaseSha ?? '';
      }
    }
    const sent = await sendExisting({
      // #435：基座闸落在 sendExisting（唯一把 cwd 交给会话的门口），它要 issueId + runCommand 才判得了。
      plan, issueId, worktree, outgoing, promptAnchor, ex, signal, dir, wantRole, folders, repos,
      memoryFor, makeWorkspace, knowledgeFor, getInjection, noteUsed,
      // #174 整改：投递后回查的死活探测也走同一个归属来源，别在结算之后退化成「判不出」。
      parentId: dispatcherId, runCommand,
    });
    if (sent.ok === false) return failReceipt({ ...sent, ...(copyCode ? { copyCode } : {}) });
    childId = sent.childId;
    worktree = sent.worktree;
    // 续跑这条路以前只有「重建副本」时才带得回基座信息，现在闸在门口过，回执/落账随之拿到真基座。
    if (sent.worktreeBaseSha) worktreeBaseSha = sent.worktreeBaseSha;
    if (sent.baseNote) baseNote = sent.baseNote;
    if (sent.baseShift) baseShift = sent.baseShift;
    // #174 失败回查：投递抛错但回查判它是 LIVE ⇒ 假失败。消息已经进去了，重投=重放指令、
    // 写台账=把有效单据改成新状态 —— 两样都不做，只把结论交回调用方。
    if (sent.fakeFailure) {
      return {
        ok: true, mode: 'reuse', childId, worktree, tags, role: wantRole, fakeFailure: true,
        note: sent.note,
        ...(plan.resume ? { resume: plan.resume } : {}),
      };
    }
  } else {
    // 阶段⑧：新建（在飞闸 + 新副本 + 起会话；元角色先落 pending commit + 草稿副本）。
    const started = await startNew({
      issueId, wantRole, outgoing, promptPrefix, promptAnchor, ex, signal, route, dir, issues, ledgerRow: known,
      parentId: parent?.id,
      runCommand, maxGroups, capsWarnings, makeWorkspace, knowledgeFor, getInjection, noteUsed,
    });
    if (started.ok === false) return failReceipt(started);
    startedWriterNote = started.writerNote ?? '';
    childId = started.childId;
    worktree = started.worktree;
    copyCode = started.copyCode ?? copyCode;
    if (started.branchCreated) {
      branchInfo = { branchCreated: true, branchBase: started.branchBase, branchBasis: started.branchBasis };
    }
    if (started.baseNote) baseNote = started.baseNote;
    if (started.baseShift) baseShift = started.baseShift;
    worktreeBaseSha = started.worktreeBaseSha ?? '';
    mode = plan.rebind ? 'rebind' : started.mode;
    reviewScratch = started.reviewScratch;
    sandboxPinned = started.sandboxPinned;
    pendingCommit = started.pendingCommit;
    reviewSandbox = started.reviewSandbox ?? null;
    reviewStart = started.reviewStart ?? null;
    claimNotes = { unmarkNote: started.unmarkNote ?? '', tombstoneNote: started.tombstoneNote ?? '' };
  }

  if (!worktree) {
    // 副本没了（reuse 时被清掉且未重建）→ 宁可不派，也不让子会话在主工作树上就地改。
    // 但 create 分支走到这里时会话已经起出来了：childId 照样交回并登记（#154）。
    return failReceipt({
      ok: false, code: 'NO_WORKSPACE', childId: childId ?? null, worktree: null,
      reason: `issue #${issueId} 没有可用副本（${plan.mode === 'reuse' ? '复用的子会话副本已不存在' : '未能创建副本'}）。请重新派单让它新建副本。`,
    });
  }

  // 阶段⑨：副本/字段落台账（落账失败保底记 childId/RUNNING，再原样抛出）。
  // 换绑的墓碑不在这里落：claimWriter.finalize 已经落过一条（且只在会话真建出来之后落）。
  // 两处都落 = 一次换绑写两条 settled 记录，墓碑只增不减，重复条目会永久留在不可逆存储里（#182 第 11 条）。
  // #186 的「换绑撤老会话登记」同样并入 claimWriter.finalize（unmarkChild），回执经 claimNotes.unmarkNote 带出。
  try {
    ledgerWrite = await recordLedger({
      dir, issueId, issue, known, childId, mode, role, folders, tags, worktree, worktreeBaseSha, pendingCommit, declaredCaps,
      // #174：判死换绑的留痕（from/to/at/operator），新会话铸出来后才凑得齐 to。
      rebind: plan.rebind ? { ...plan.rebind, to: childId } : undefined,
      reviewSandbox,
      reviewStart,
      // #396：派单方身份 —— 台账层的写域闸按它判「谁能改判据范围」。
      agent: parent,
    });
  } catch (error) {
    // #154：到这里会话已经建出来了。recordLedger 的契约是「保底落账后原样抛出」，但裸异常
    // 一路逃到 bounceToImplementer 的 catch 就被压成一句「打回失败」——刚建出的 childId 也跟着栈帧没了。
    // 在 dispatchIssue 这个唯一出口兜成结构化失败，带上 childId，让调用方至少追得回那条会话。
    const why = error instanceof Error ? error.message : String(error);
    // #183：落账失败的那一轮，事实（审校沙箱档位等）是判不了的。回执必须自己说出来，
    // 不能让人以为「结算时还能查到」—— 判不了就是判不了，读侧按「无事实」处理。
    const fact = error?.factUnavailable?.reason ? `；${error.factUnavailable.reason}` : '';
    return failReceipt({ ok: false, code: 'LEDGER_FAILED', childId, worktree, reason: `子会话 ${childId} 已建出，但台账补记失败：${why}${fact}（childId 见本回执，重派会复用该会话）。` });
  }
  return {
    ok: true, mode, childId, worktree, tags, role: wantRole, sandboxPinned, capsWarnings,
    // #429：真发出去的那份任务书（含角色卡/前缀/能力提醒）—— 派发记录只存它的指纹，
    // 调用方给的 prompt 不是「派了什么」的真相（审校/审计的任务书本就由插件铸）。
    promptText: outgoing,
    // #221：放行时台账里那些死写者不占名额了，但状态没动 —— 回执要说出来，别让下一个人等尸体。
    ...(startedWriterNote ? { writerNote: startedWriterNote } : {}),
    // #220：副本被重建（原目录丢失/半截/挂着别人分支）时说清是哪一种。
    ...(copyCode ? { copyCode } : {}),
    ...(branchInfo ?? {}),
    // #445：复用分支的「站在哪一刻的树上」以前只写不读 —— 回执只剩一句「工作树 <路径>」，
    // 人看不出这一轮是重建到某笔、还是一动没动。`copyBaseText` 直接吃这个字段。
    ...(worktreeBaseSha ? { worktreeBaseSha } : {}),
    ...(baseNote ? { baseNote } : {}),
    ...(baseShift ? { baseShift } : {}),
    ...(ledgerWrite?.reviewKept ? { reviewKept: true } : {}),
    // #224：这是「续跑一个被中断的会话」，不是「复用活会话」—— 回执自报，操作者据此判要不要等。
    ...(plan.resume ? { resume: plan.resume } : {}),
    ...(reviewScratch ? { reviewScratch } : {}), ...(pendingCommit ? { pendingCommit } : {}),
    // #186：换绑时撤老会话登记的结果由 claimWriter.finalize 产、经 claimNotes 带出，回执点名。
    ...(claimNotes?.unmarkNote ? { unmarkNote: claimNotes.unmarkNote } : {}),
    ...(claimNotes?.tombstoneNote ? { tombstoneNote: claimNotes.tombstoneNote } : {}),
  };
}

// 阶段⑥的实现：先把执行器目录探一次（异步），再让 classify()（#172 唯一入口）判本单老会话的
// 四态（#224：含 RESUMABLE），交给 decideReuse 决定「复用/续跑 / 换绑 / 拒」；队列闸只在「新开」且非元角色时拦。
async function decidePlan({ ex, signal, issues, known, wantRole, data, dir, dispatcherId = '' }) {
  // 执行器目录快照：CLI 执行器的 isLive 依赖它（DSH 的 classify 自己问 agents/目录）。
  try { await ex.list({ signal }); } catch { /* 目录不可用时执行器自己会保守判活 */ }
  const want = String(wantRole ?? '').trim() || 'worker';
  const own = known?.childId ? String(known.childId) : null;
  // 只有「本轮真想复用这条 issue 自己的会话」时才值得花钱去判死活：元角色恒新建
  // （自审无效），角色对不上也恒新建 —— 那些路径压根不碰老会话，判了也不参与决策。
  const ownRole = String(known?.role ?? '').trim() || 'worker';
  const liveRole = own ? String(markOf(own)?.role ?? '').trim() : '';
  const reusable = Boolean(own) && !isMetaRole(want) && want === ownRole && !isMetaRole(liveRole);

  let reuse = null;
  if (reusable) {
    // #174：复用判据只消费 classify() 的返回值，不在这里另判活（更不看 marks 凑证据）。
    // 探测地址是本单老会话自己的父会话（#169）—— 拿调用方的父会话去翻目录永远找不到它。
    // 来源优先级见 dispatchIssue 里 dispatcherId 的注释：派单方 id（不随生命周期消失）优先，
    // 会话标记只兜底 —— 结算会抹标记，只靠它会让「结算后打回」恒 UNKNOWN。
    const probeParent = String(dispatcherId ?? '').trim() || String(markOf(own)?.parentId ?? '').trim();
    const classified = await classify(ex, own, {
      parentId: probeParent || undefined,
      root: dir,
      layer: ex?.kind === 'cli' ? 'cli-live' : 'dsh-runset',
    });
    logClassify(dir, classified.evidence);
    let inputs = null;
    try { inputs = JSON.parse(classified.evidence?.inputs ?? '{}'); } catch { inputs = null; }
    reuse = decideReuse({
      verdict: classified.verdict,
      tombstoned: isTombstoned(own),
      oldChildId: own,
      inputs,
      // #244：登记不在时 UNKNOWN 是永久结论（E2 只从登记取），不是「等证据」；
      // 交给 decideReuse 判成 orphan 换绑，别在这里把主路堵死后再指望 startNew 里的 claimWriter。
      hasMark: Boolean(markOf(own)),
      // #186：UNKNOWN 的出口文案要带真单号（dispatch 没有 rebind 参数，人工出口是 code_op set）。
      issueId: known?.id,
    });
    // UNKNOWN / 墓碑命中 ⇒ 三拒：不复用、不换绑、不释放副本写权。
    if (reuse.action === 'refuse') return { ok: false, code: reuse.code, reason: reuse.reason };
  }

  // 到这一步 reuse 只剩两种：LIVE 与 RESUMABLE（#224）—— 两者都「把任务投给原会话」，名字沿用 isLive；
  // DEAD / #244 orphan 已改道换绑，UNKNOWN 与墓碑已被上面拒掉。
  const isLive = (id) => reuse?.action === 'reuse' && String(id) === own;
  // roleOf 看活会话的真实标记：台账上的 role 可能跟实际会话对不上（手工 set childId 的路径）。
  const plan = decideDispatch(issues, isLive, known, wantRole, (id) => markOf(id)?.role);
  if (reuse?.action === 'reuse' && reuse.state === REUSE_STATES.RESUMABLE) {
    // #224：动作仍是重复用（把任务投给原会话），但**不是**「还活着」—— 它上次被中断、没结算。
    // 回执与投递话术据此自称「续跑」，别让操作者以为有个活的写者正在干活。
    plan.resume = { state: reuse.state, from: own, reason: reuse.reason };
  }
  if (reuse?.action === 'rebind') {
    // DEAD ⇒ 新会话 + rebind:true（副本写权交接，台账留痕）：老会话的副本写权永久无人可接，
    // 复用它会一路卡死，所以这里必须新建并换绑。
    // #244 orphan：判不出死活但登记不在，台账指针不指向任何写者 —— 同样换绑，台账用 operator 与
    // orphan 标记明说「这次没有死亡证据」，别混进正常的 auto:dead 换绑里。
    Object.assign(plan, {
      mode: 'create', childId: null, sameIssue: false,
      rebind: {
        from: own, at: new Date().toISOString(),
        operator: reuse.orphan ? 'auto:orphan' : 'auto:dead',
        ...(reuse.orphan ? { orphan: true } : {}),
        reason: reuse.reason,
      },
    });
  }

  // 仓库级串行闸：queue 开着且另有**活写者** → 不接新单（同一条 issue 换绑自己不受限 —— 它本来就在飞）。
  // 元角色（审校/审计）不产出代码、不改台账状态，不该被「有单在飞」挡住 —— 挡住等于没人在审。
  // #221：与 maxGroups 同口径按活写者数，不按 status —— 尸体（上游 429 秒死、没结算）不该把仓库串行卡死。
  if (!isMetaRole(wantRole) && data.queue === true && plan.mode === 'create' && !plan.rebind) {
    const slots = await probeWriterSlots({ ex, dir, issues, parentId: dispatcherId });
    if (slots.occupied >= 1) {
      return {
        ok: false, code: 'REPO_QUEUED',
        reason: `仓库开了串行（queue:true）且还有 ${slots.occupied} 个活写者占着：${slots.rows.map((row) => formatSlot(row)).join('、')}。`
          + '等它结算再派（DEAD 不占名额；判不出死活的按占用处理）。',
      };
    }
  }
  return { plan };
}
