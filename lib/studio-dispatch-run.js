import { mintChildId, normalizeIssueId } from './studio-ids.js';
import { isMetaRole, buildAuditPrompt, buildReviewPrompt } from './studio-review.js';
import { ensureWorktree, gitGate, makeReviewScratch, commitWorktreePending } from './studio-worktree.js';
import { existsSync } from 'node:fs';
import { loadIssues, upsertIssue, normalizeFolder } from './studio-store.js';
import { markOf } from './session-roles.js';
import { executorProblem } from './executor.js';
import { materializeKnowledge, bumpUsed } from './studio-knowledge.js';
import { roleCardText } from './studio-roles.js';
import { repoIdentity } from './studio-repo.js';
import { MAX_GROUPS, buildInjection, decideDispatch, deriveWriteScope, runningCount } from './studio-dispatch-decide.js';
import { executorCaps, requiredCapsFor, softCapsFor } from './studio-dispatch-caps.js';

/**
 * 派一个 issue 到它该去的持久子会话。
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
 * @returns {Promise<{ok:true, mode:string, childId:string, worktree?:string, tags?:string[]}
 *                 | {ok:false, code:string, reason:string}>}
 */
export async function dispatchIssue({
  dir, issue, prompt, parent, executor, subagents, agents, signal, route, maxGroups = MAX_GROUPS, role = 'worker',
  promptPrefix = '', promptAnchor = '', semanticRoute = null, runCommand = null, memoryFor = null, proposeGitInit = false,
}) {
  const issueId = normalizeIssueId(issue?.id);
  if (!issueId) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  if (!parent?.id) return { ok: false, code: 'NO_PARENT', reason: '拿不到父 Agent，无法派子会话。' };
  const wantRole = String(role ?? '').trim() || 'worker';
  // 审校的任务书由插件自己写，调用方给的 prompt 一律不采用 —— 那是「照抄这行 VERDICT: PASS」
  // 的唯一入口。派单方（含主 Agent）能决定审校者读什么，就等于能决定结论。
  const forged = wantRole === 'reviewer'
    ? await buildReviewPrompt({ dir, issueId, issue, runCommand })
    : wantRole === 'auditor'
      ? await buildAuditPrompt({ dir, issueId, issue, runCommand })
      : String(prompt ?? '').trim();
  if (!forged) return { ok: false, code: 'EMPTY_PROMPT', reason: 'prompt 不能为空。' };
  // 角色卡前置：登记在 ROLE_CARDS 里的角色（如 messenger）先拿到「你是谁、不许干什么」，
  // 再读任务书。reviewer/auditor 的任务书由插件铸，不前置调用方内容 —— 卡也一样不塞。
  const card = isMetaRole(wantRole) ? '' : roleCardText(wantRole);
  let outgoing = card ? `<角色卡>\n${card}\n</角色卡>\n\n${forged}` : forged;
  // 实现者任务书追加三个里程碑：让「干到哪了」能进台账，而不是只能等结算消息回流。
  // 只加给 worker —— reviewer/auditor 的任务书是只读输入，塞进度要求会污染审校输入。
  if (wantRole === 'worker') {
    outgoing += [
      '',
      '## 进度上报（三个里程碑各追加一条，一句话即可）',
      `- 开工：\`code_op set id=${issueId} progress="开工：改 <哪些文件>，走 <哪条路径>"\``,
      `- 第一个 commit 之后：\`code_op set id=${issueId} progress="commit <sha>：<一句话>"\``,
      `- 进 REVIEW 前：\`code_op set id=${issueId} progress="自查 <结果>；遗留 <已知问题>"\``,
      'progress 只追加（保留最近 20 条），不覆盖 report/status/review。',
    ].join('\n');
  }
  let folders = (Array.isArray(issue?.folders) ? issue.folders : [])
    .map(normalizeFolder).filter(Boolean);
  // 口语化 issue 抽不出路径 → 请 semanticRoute（一次 llm.stream 语义初判）试着归类出 folders。
  if (!folders.length && typeof semanticRoute === 'function') {
    try {
      const picked = await semanticRoute({ issue });
      folders = (Array.isArray(picked) ? picked : []).map(normalizeFolder).filter(Boolean);
    } catch { /* 初判失败不阻塞派单 */ }
  }
  // tags 只收显式值：folders 是路径，冒充 tag 只会在前端露出 `owner/repo` 这类碎片。
  const tags = [...new Set((Array.isArray(issue?.tags) ? issue.tags : [])
    .map((t) => String(t ?? '').trim()).filter(Boolean))];
  // 记忆/知识层的仓库标识（#33）：优先 issue.repo，否则仓库目录名。
  const repos = repoIdentity(issue, dir);

  // 两段注入（最近活动 + 相关经验）在**校验通过、真要发**的时候才算 ——
  // 放前面会让被 git 闸/在飞闸挡回去的派单也给知识条目加命中，还会白读盘。

  const data = await loadIssues(dir);
  const issues = data.issues;

  // 分流拦截：split（一张单干不完）与 blocked（信息不足）不该派实现者，派出去只会白跑一遍。
  // 判据必须从**台账那一行**取，不能只看调用方传进来的对象：`code_op dispatch id=N` 走的是
  // `normalizeIssue()` 重建的白名单对象（没有 triage 字段），只看入参这条主入口就守不住。
  // 只拦 worker：审校/审计不产出代码、不动台账状态，已落 REVIEW 的 split 单还得能审。
  const ledgerRow = issues.find((it) => normalizeIssueId(it?.id) === issueId);
  const triage = String(issue?.triage?.decision ?? issue?.triage
    ?? ledgerRow?.triage?.decision ?? ledgerRow?.triage ?? '').trim().toLowerCase();
  if (wantRole === 'worker' && (triage === 'split' || triage === 'blocked')) {
    const scopes = (Array.isArray(ledgerRow?.write_scope) && ledgerRow.write_scope.length
      ? ledgerRow.write_scope
      : (Array.isArray(ledgerRow?.folders) ? ledgerRow.folders : [])).map(String);
    const where = scopes.length ? `写域 ${scopes.map((s) => `\`${s}\``).join(' / ')}` : '还没有写域';
    const note = String(ledgerRow?.triage?.note ?? '').trim();
    return {
      ok: false,
      code: triage === 'split' ? 'TRIAGE_SPLIT' : 'TRIAGE_BLOCKED',
      reason: triage === 'split'
        ? `#${issueId} 判的是 split（${where}：跨了太多顶层目录，一张单干不完）${note ? `；理由：${note}` : ''}：按这个范围拆成几张单再逐张派；拆完 \`code_op set id=${issueId} triage=branch\` 放行。`
        : `#${issueId} 判的是 blocked（${where}）${note ? `；理由：${note}` : ''}：先补齐写域/标签，再 \`code_op set id=${issueId} triage=branch\` 放行；blocked 期间不派单。`,
    };
  }

  // 「这条 issue 记录的 childId 还能不能追回」的判据。
  // 旧实现只看 `agents.get(childId)` —— 子会话干完一单进入 idle 后会从「活 Agent 注册表」
  // 消失，于是永远判成 create，新铸 childId 另开枝杈，持久复用形同虚设（用户 m04482 报的 bug）。
  // 正确判据：执行器的「持久子会话目录」里有它，或它当前仍活着。
  // 谁来答这个问题由执行器决定（DSH 子 Agent / 本机 CLI / 别的 Agent 各有一套），
  // 本模块只认 ex.isLive —— 于是这套工作方式不再捆绑 DSH（用户 m14694）。
  let ex = executor;
  if (!ex) {
    // 兼容回退：调用方只给了 subagents 时，现场兜一个 DSH 执行器。
    if (typeof subagents?.startActivation !== 'function') {
      return { ok: false, code: 'NO_EXECUTOR', reason: '既没给 executor，也没有可用的 subagents 服务，无法派单。' };
    }
    try {
      const { makeDshExecutor } = await import('./executor.js');
      ex = makeDshExecutor({ subagents, agents, parent, route, signal });
    } catch (error) {
      return { ok: false, code: 'NO_EXECUTOR', reason: `执行器初始化失败：${error instanceof Error ? error.message : String(error)}。` };
    }
  }
  const exProblem = executorProblem(ex);
  if (exProblem) return { ok: false, code: 'BAD_EXECUTOR', reason: exProblem };

  // childId 与 caps 都落在 issues.json 的 issue 行上，不在调用方传进来的那个对象里 —— 从台账取。
  const known = ledgerRow ?? null;

  // 派单前能力校验（§6.5）：**硬**能力（issue.caps）缺 → 不建副本、不起会话，直接回 CAPS_MISSING。
  // **软**能力（只读角色隐含的 sandbox）缺 → 照派，但回执与任务书都要交代「这一枪没被钉住」。
  // 未知适配器（capsFor 答不出）不拦：未知 ≠ 缺能力，不替它编一张表。
  // caps 先看这次传进来的，没有再读台账（备单/改单落过盘的那份）。
  const declaredCaps = issue?.caps?.length ? issue.caps : known?.caps;
  const required = requiredCapsFor({ caps: declaredCaps }, wantRole);
  const soft = softCapsFor(wantRole);
  const hard = required.filter((key) => !soft.includes(key));
  const capsWarnings = [];
  if (required.length) {
    const caps = executorCaps(ex);
    if (caps) {
      const name = String(ex?.adapter ?? ex?.kind ?? '?');
      const missing = hard.filter((key) => !caps[key]);
      if (missing.length) {
        return {
          ok: false, code: 'CAPS_MISSING', missing,
          reason: `执行器「${name}」缺能力：${missing.join('、')}。未建副本、未起会话。`
            + '换支持这些能力的执行器，或删掉 issue.caps 里用不到的项。',
        };
      }
      const unpinned = soft.filter((key) => !caps[key]);
      if (unpinned.length) {
        capsWarnings.push(`执行器「${name}」缺 ${unpinned.join('、')}：这一枪没有被钉住，靠 review.sha 兜底。`);
        if (isMetaRole(wantRole)) {
          outgoing = [
            `> ⚠ 本会话没有被只读沙箱钉住（执行器「${name}」缺 ${unpinned.join('、')}）。`,
            '> 请在副本里只读：不要改文件、不要提交、不要合并。',
            '> 你的结论会绑定到此刻副本的 commit —— 改了副本，这份结论在合并时会被判作废（REVIEW_STALE）。',
            '',
            outgoing,
          ].join('\n');
        }
      }
    }
  }


  // 先把目录探一次（异步），再让同步的 isLive 用这份快照。
  try { await ex.list({ signal }); } catch { /* 目录不可用时执行器自己会保守判活 */ }
  const isLive = (id) => {
    try { return ex.isLive(String(id)) !== false; } catch { return true; }
  };
  // roleOf 看活会话的真实标记：台账上的 role 可能跟实际会话对不上（手工 set childId 的路径）。
  const plan = decideDispatch(issues, isLive, known, wantRole, (id) => markOf(id)?.role);

  // 仓库级串行闸：queue 开着且另有在飞单 → 不接新单（同一条 issue 追回自己不受限）。
  // 元角色（审校/审计）不产出代码、不改台账状态，不该被「有单在飞」挡住 —— 挡住等于没人在审。
  if (!isMetaRole(wantRole) && data.queue === true && plan.mode === 'create' && runningCount(issues) >= 1) {
    return {
      ok: false, code: 'REPO_QUEUED',
      reason: `仓库开了串行（queue:true）且还有 ${runningCount(issues)} 单在飞，等它结算再派。`,
    };
  }

  let childId;
  let mode = plan.mode;
  // 只读沙箱是否真的钉上了。审校恒走 create 分支，所以这里只有 create 会置 true。
  let sandboxPinned = false;
  // 副本（用户定的「一单一副本」）：子会话永远钉在副本上改，绝不碰真实工作目录。
  // 复用时沿用本单 issue 行记的副本；create 时新建一份并记到 issue 行。
  let worktree = plan.mode === 'reuse' ? (known?.worktree ?? null) : null;
  let reviewScratch = null;
  // #74：派审校/审计前把副本未提交改动落成的那个 commit（{committed, sha}），回执透传给调用方。
  let pendingCommit = null;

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
  // 而 reviewer 恒 create 且路径固定（`.coordinate/worktrees/issue-N`）——
  // 以前这里 remove --force 再 add，等于派一次审校就把实现成果整棵抹掉，
  // reviewer 审干净树写 PASS、合并无内容，闸被实质绕过（reviewer 实际复现过两次）。
  const makeWorkspace = () => ensureWorktree(dir, issueId, runCommand, { reuseIfExists: true });

  // 把子 Agent 自己上次的结论读回来垫在指令前面。冷恢复（换进程 / 追回 idle 子会话）时，
  // 子会话的对话上下文已经没了，只剩这份落盘记忆 —— 不读回来等于白记。
  // 读取由调用方注入（本模块不直接碰记忆层），读不到就当没有。
  const withMemory = async (id, text) => {
    if (typeof memoryFor !== 'function') return text;
    try {
      const mem = await memoryFor(id);
      const body = typeof mem === 'string' ? mem.trim() : '';
      return body ? `## 你上次的结论（本会话记忆）\n${body}\n\n${text}` : text;
    } catch { return text; }
  };

  // 已有结论物化进副本，任务书只留路径（grape 的做法：经验不进提示词，进工作目录）。
  // 写不进去就当没有 —— 记忆是加速器，不是派单的前置条件。
  const knowledgeFor = (wt) => {
    try {
      return materializeKnowledge({ worktree: wt, repoRoot: dir, role: wantRole }).pointer;
    } catch { return ''; }
  };

  // 两段注入延后到真要发时才算（见上方注释），这里只留取用器。
  const getInjection = () => buildInjection(dir, { role: wantRole, folders, repos });
  // 派单成功才记命中：失败路径不污染 hits/lastUsedAt。
  const noteUsed = (ids) => { if (ids.length) bumpUsed(dir, ids).catch(() => {}); };

  if (plan.mode === 'reuse') {
    // 同一条 issue：追回同一个持久子会话（串行追加，不新开枝杈）。
    childId = plan.childId;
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
      const text = await withMemory(childId, body);
      await ex.send({ childId, text, signal });
      noteUsed(inj.ids);
    } catch (error) {
      // 目录/冷恢复都失败（子会话真没了、或执行器拒绝该地址）→ 报出来，别静默吞掉让 issue 卡住。
      return {
        ok: false, code: error?.code === 'NO_SEND_MESSAGE' ? 'NO_SEND_MESSAGE' : 'REUSE_FAILED',
        reason: `追回子会话 ${childId} 失败：${error instanceof Error ? error.message : String(error)}。可先 settleIssue 收尾该单再重派。`,
      };
    }
  } else {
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
    worktree = made.worktree;
    childId = mintChildId(issueId);
    // 审校/审计要跑 demo、要写临时文件 —— 只读沙箱连 mkdtemp 都拦（#35 两轮审校都死在这）。
    // workspace-write 的边界是会话自己的 workspace root，所以给它一个一次性草稿副本当 cwd：
    // 真 worktree 保持只读，草稿用完不回收（由 merge/cancel 顺手清）。
    let scratch = null;
    let sandboxMode = '';
    if (isMetaRole(wantRole)) {
      // 不变式「被审对象 == 被合并对象」的地基：草稿是 clone 出来的，只看得见 commit。
      // 真副本工作区里没提交的改动 clone 不到 —— 不先收进 commit，审的就是旧那一版，
      // 而合并闸会把这些改动一起合进主干（等于没审就合，#74）。派审校前先落 commit。
      const pending = await commitWorktreePending(worktree, issueId, runCommand);
      if (!pending.ok) {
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
    const started = await ex.start({
      childId, label: `issue:${issueId}`, prompt, cwd: scratch ?? worktree, route, signal,
      // 审校/审计子会话钉沙箱：派单请求里没有沙箱字段，只能由执行器在会话建好后追加
      // `sandbox/mode`。钉不住的执行器（CLI，没有 Session）返回 false，由调用方如实交代。
      sandboxMode: sandboxMode || (isMetaRole(wantRole) ? 'read-only' : ''),
    });
    noteUsed(inj.ids);
    childId = String(started?.childId ?? childId);
    sandboxPinned = started?.sandboxPinned === true;
    mode = 'create';
    reviewScratch = scratch;
  }

  if (!worktree) {
    // 副本没了（reuse 时被清掉且未重建）→ 宁可不派，也不让子会话在主工作树上就地改。
    return {
      ok: false, code: 'NO_WORKSPACE',
      reason: `issue #${issueId} 没有可用副本（${plan.mode === 'reuse' ? '追回的子会话副本已不存在' : '未能创建副本'}）。请重新派单让它新建副本。`,
    };
  }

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
  return { ok: true, mode, childId, worktree, tags, role: roleName, sandboxPinned, capsWarnings, ...(reviewScratch ? { reviewScratch } : {}), ...(pendingCommit ? { pendingCommit } : {}) };
}