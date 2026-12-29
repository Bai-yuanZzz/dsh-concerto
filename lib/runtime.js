// lib/runtime.js — 运行时层：子会话登记 / 执行器 / 记忆 / 中止。
// 插件定位是「子 Agent 团队的协调工具」，不携带子 Agent —— 编排器/任务注册表/角色路由已砍，
// 只留 watch 路径需要的执行器（收件箱/GitHub 轮询 = 预授权自动化）与登记/结算的簿记。
// 分层纪律：可碰 ctx 但不注册工具；工具与 watcher 经 createRuntime(env) 拿到这里的产物。
import { existsSync } from 'node:fs';
import { getIssue, isClosed, upsertIssue } from './concerto-store.js';
import { appendSettledTombstone } from './session-roles.js';
import { readAgentMemory, agentEventsText } from './concerto-memory.js';
import { settleIssue, cleanupReviewScratch, cleanupWorkspace } from './concerto-dispatch.js';
import { makeCliExecutor, makeDshExecutor } from './executor.js';
import { sessionIdOf, resolveMemoryRoot } from './concerto-workspace.js';
import { runCommand } from './runner.js';
import { retirePromotionForIssue } from './concerto-knowledge-store.js';
import { reviewIdentityOf } from './concerto-review-identity.js';
import { isFrozenStatus } from './concerto-state.js';

export function createRuntime(env) {
  const { ctx, config } = env;

  // Concerto 派出的持久子会话 → { dir, issueIds }。一个持久子会话可串行服务多个 issue，
  // 每次 dispatch/登记入队一个 issueId，每次 subagent/end（一次 run 结束）出队一个，
  // 据此把报告写回那棵树 issues.json 里**对应的那一条**。
  const CONCERTO_CHILDREN = new Map();

  function trackConcertoChild(childId, dir, issueId, sessionId) {
    if (!childId) return;
    const entry = CONCERTO_CHILDREN.get(childId) ?? { dir, issueIds: [] };
    entry.dir = dir;
    if (sessionId) entry.sessionId = sessionId;
    if (issueId) entry.issueIds.push(String(issueId));
    CONCERTO_CHILDREN.set(childId, entry);
  }

  // 语义初判（只在 folders 抽不出来时跑一次）：向模型问一次归属。插件不再携带角色
  // 模型指派（concertoAgentModels 已砍）→ 没有可用的 route，直接跳过，
  // folders 兜底为空（用户在 issue 里自己写路径）。
  async function makeSemanticRoute() {
    return null;
  }

  /**
   * 给一个父 Agent 取 DSH 执行器（按 parent.id 缓存）。
   * 派单/复用/判活全走 lib/executor.js 的接口 —— DSH 只是其中一种实现，
   * 换成本机 CLI 执行器（makeCliExecutor）时这套 region/issue/副本/待合并流程一行都不用改。
   * 结束事件仍由 ctx 的 subagent/end 喂给 handleChildEnd（DSH 的 end 从 ctx 发，不从 subagents 发）。
   */
  const EXECUTORS = new Map();
  // config.executor = { command, args?, cwdOf? } 时改用本机 CLI 执行器（claude / codex / 自写脚本）。
  // 不给就走 DSH 子 Agent —— 两种执行器共用同一套 region/issue/副本/待合并流程。
  const CLI_EXECUTOR = config.executor?.command ? makeCliExecutor(config.executor) : null;
  function executorFor(parent) {
    if (CLI_EXECUTOR) return CLI_EXECUTOR;
    const subagents = ctx.get?.('subagents');
    if (typeof subagents?.startActivation !== 'function' || !parent?.id) return null;
    const key = String(parent.id);
    const cached = EXECUTORS.get(key);
    if (cached) return cached;
    try {
      const ex = makeDshExecutor({ subagents, agents: ctx.get?.('agents'), parent });
      EXECUTORS.set(key, ex);
      return ex;
    } catch { return null; }
  }
  // CLI 执行器的结束从子进程退出发，不是从 ctx —— 接同一个结算入口。
  if (CLI_EXECUTOR) CLI_EXECUTOR.onEnd((end) => env.onChildEnd?.(end));

  /**
   * 造一个「读某子会话上次落盘结论」的取值函数，交给 dispatchIssue 垫在指令前面。
   * 冷恢复（换进程 / 复用 idle 子会话）时子会话的对话上下文已经没了，只剩落盘的记忆 ——
   * 不读回来等于白记。主源是事件流（`actor === childId` 的结单事件），旧 agents/<childId>.md
   * 作为历史垫在尾部。读不到返回 ''。
   */
  function makeMemoryFor(dir, parent) {
    const sid = sessionIdOf(parent) || '';
    return async (childId) => {
      if (!sid || !childId) return '';
      try {
        const root = await resolveMemoryRoot(dir, sid).catch(() => ({ rootSessionId: sid }));
        const rootSid = root.rootSessionId || sid;
        const parts = [];
        const events = agentEventsText(dir, rootSid, childId);
        if (events) parts.push(events);
        const legacy = readAgentMemory(dir, rootSid, childId);
        if (legacy) parts.push(['（历史，已迁移到 events）', legacy].join('\n'));
        return parts.join('\n');
      } catch { return ''; }
    };
  }

  /** 中止一条 issue：打断子会话 → 账本落 DONE + closedReason=abandoned（早先的「人工中止」error 文案已取消）→ 按选项拆/留副本。工具层与 HTTP 层共用。 */
  async function cancelIssue(dir, id, agent, opts = {}) {
    const issue = await getIssue(dir, id).catch(() => null);
    if (!issue) return { ok: false, text: `没有 issue #${id}` };
    // #258：cancel 是「关单」，不是「改判」。已结束的单（DONE / FAILED / mergeCommit 在册）状态与理由都定型了，
    // 再走结算会落成「DONE + 旧理由」（FAILED 单实测 DONE+failed，合并闸据此判 ALREADY_MERGED）—— 直接拒。
    // 中止单与跑挂单都能 set status=READY 重开（#257/#258），改主意关单时再 cancel。
    if (isClosed(issue)) {
      const why = String(issue.closedReason ?? '').trim() || String(issue.status ?? '').trim().toLowerCase();
      return {
        ok: false,
        code: 'ISSUE_ALREADY_CLOSED',
        text: `issue #${id} 已结束（${String(issue.status ?? '').trim()}${why ? ` / ${why}` : ''}），cancel 不改终态。`
          + `要重新开工先 \`code_op set id=${id} status=READY\`。`,
      };
    }
    // #326：PARKED/TRIAGING 是冻结态，状态出边只认主 Agent（与 set 同一条闸）；
    // 非主 Agent 在打断子会话之前就拒，别留下「会话停了、台账没动」的半截现场。
    const frozen = isFrozenStatus(issue.status);
    if (frozen && reviewIdentityOf(agent).role !== 'main') {
      return {
        ok: false,
        code: 'REOPEN_APPROVAL_REQUIRED',
        text: `issue #${id} 处于 ${String(issue.status).trim()}（冻结态），状态出边只认主 Agent（根会话），本次没有中止；`
          + `改由主 Agent 执行 \`code_op cancel id=${id}\`。`,
      };
    }
    const childId = String(issue.childId ?? '').trim();
    // #419：审校/审计指针指向的会话也要一并打断 —— 只清指针不打断，等于让老审校继续跑、
    // 新的又能起来（正是本单要堵的双审校形态）；而指针一清就再没有拦的依据，
    // 迟到的旧结论还会盖到第二轮（落账链不看这张单是否已关）。
    const metaPointers = ['reviewerChildId', 'auditorChildId'].filter((field) => String(issue[field] ?? '').trim());
    const stopping = [childId, ...metaPointers.map((field) => String(issue[field]).trim())].filter(Boolean);
    if (stopping.length) {
      const executor = executorFor(agent);
      for (const sid of stopping) {
        try {
          if (executor?.stop) await executor.stop(sid);
          else await ctx.get('subagents')?.interrupt?.(sid, { kind: 'ancestor', agent });
        } catch { /* 已不在跑也不拦着落账 */ }
      }
    }
    // #256：中止 = 关单（判了不做），不是跑挂。落 DONE + closedReason:'abandoned' 并交代谁关的；
    // 不再把「人工中止」塞进 FAILED 的 error —— 那让 status 与原因互相打脸。
    const settled = await settleIssue(dir, id, {
      ok: true,
      closedReason: 'abandoned',
      closedBy: sessionIdOf(agent) || String(agent?.name ?? '').trim() || 'unknown',
      reason: '人工中止',
      sessionId: sessionIdOf(agent),
      agent,
    }).catch((error) => ({ ok: false, code: String(error?.code ?? 'SETTLE_FAILED'), note: String(error?.message ?? error) }));
    // #326 审校：结算被拒/抛错时台账没动，回执不能照写「已中止」、也不能继续清 childId 当成关单完成。
    if (settled?.ok === false) {
      return {
        ok: false,
        code: settled.code ?? 'SETTLE_FAILED',
        text: `issue #${id} 没有中止：结算未落账（${settled.code ?? 'SETTLE_FAILED'}）。`
          + `${settled.note ? `${settled.note}；` : ''}台账状态与 childId 未改。`,
      };
    }
    // 结算落账后再出队：没落账时留着 FIFO 登记，真正结束时还能再结算一次。
    if (childId) {
      const entry = CONCERTO_CHILDREN.get(childId);
      if (entry) {
        entry.issueIds = (entry.issueIds ?? []).filter((iid) => iid !== String(id));
        if (!entry.issueIds.length) CONCERTO_CHILDREN.delete(childId);
      }
    }
    // 升格条目退回候选：settleIssue 的 upsertIssue 钩子已在正常路径退过一次（#323）；
    // 这里保留显式调用作为钩子抛错被吞时的兜底 —— 正常路径它计数恒 0，不重复写盘。
    const retiredPromotions = await retirePromotionForIssue(dir, id).catch(() => 0);
    // 审校的草稿副本没有保留价值（没合进任何东西），中止时顺手清掉；真副本照旧留给人工决定。
    try { cleanupReviewScratch(dir, id); } catch { /* 删不掉下次再删 */ }
    // #186：中止必须同时解除写权 —— 清 childId + 给被中止的会话落结算墓碑。
    // 只打断不解除：台账还挂着老 childId，下次 dispatch 会拿它再判一次死活，
    // 判不出（缺 E1/E2）就 CHILD_LIVENESS_UNKNOWN，这单从此派不动也换不了人。
    // #419：审校/审计指针也要一起清 —— `REVIEWER_IN_FLIGHT` 判的就是它，而全仓只有派单成功时才写它。
    // 不清就等于「一次被中断的审校让这单永远派不出审校、也就永远合不了」：拒态的唯一出口是假的。
    // 不看 childId：只剩审校指针的台账行（实现者已结算）同样要解开。
    let released = '';
    if (childId || metaPointers.length) {
      try {
        await upsertIssue(dir, { id, childId: '', reviewerChildId: '', auditorChildId: '' });
        released = [
          childId ? '已解除写权（childId 已清）' : '',
          metaPointers.length ? `审校/审计指针已清（${metaPointers.join('、')}）：cancel 连带打断它们的会话，再派审校/审计不再被 REVIEWER_IN_FLIGHT 拦` : '',
        ].filter(Boolean).join('；');
      } catch (error) {
        released = `⚠ 指针没清掉（${error?.code ?? error?.message ?? error}）：再派单仍可能判 CHILD_LIVENESS_UNKNOWN / REVIEWER_IN_FLIGHT，`
          + `用 \`code_op set id=${id} childId=<新会话> rebind=true operator=<谁>\` 人工接管`;
      }
      if (childId) {
        try { appendSettledTombstone(childId, { issue: String(id) }); } catch (error) {
          released += `；墓碑没写成（${error?.code ?? error?.message ?? error}），人工核对前不要复用该会话`;
        }
      }
    }
    // 中止 ≠ 拆副本：没合进主干的改动可能还有用（接着修、或手工看）。
    // 所以这里只报告它在哪，删不删由人决定 —— 以前是留一堆没人知道路径的垃圾。
    const wt = issue.worktree;
    let kept = Boolean(wt && existsSync(wt));
    // removeCopy=true：人工显式说不要了，dirty 也拆 —— 先把 porcelain 摘要记进回执（丢改动前留档），
    // 再交给 cleanupWorkspace。**未提交改动**能被 force 丢弃，**已提交成果**不能（#241）：
    // 分支上还有未合进主干的提交、或判不出有没有时，cleanupWorkspace 直接拒（见它的删除点闸），
    // 以前这里 force 一路跳过，`worktree remove --force` + `branch -D` 把成果变成孤儿提交，
    // 盘上不留痕迹 —— #238 换证据模型后，这条就成了「派单静默建空副本、审校审空 diff」的入口。
    // 不看 existsSync：目录被人手删过、分支 issue-<id> 还挂着时也必须走到 cleanupWorkspace，
    // 它自己会删残留分支（removeWorktree 里 existsSync 为假就只删分支）。
    let dropped = '';
    let removedCopy = false;
    if (opts.removeCopy === true && wt) {
      const rc = opts.runCommand ?? runCommand;
      let summary = '';
      if (existsSync(wt)) {
        try {
          const st = await rc('git status --porcelain', { cwd: wt, timeoutMs: 30000 });
          const files = String(st?.stdout ?? '').split('\n').map((l) => l.slice(3).trim()).filter(Boolean);
          if (files.length) summary = `丢弃的改动摘要：${files.slice(0, 10).join('、')}${files.length > 10 ? ` …等 ${files.length} 处` : ''}`;
        } catch { /* 状态读不出来也照拆，force remove 不看工作区 */ }
      }
      const cleaned = await cleanupWorkspace({ issue, dir, runCommand: rc, force: true })
        .catch((error) => ({ ok: false, reason: String(error?.message ?? error) }));
      if (cleaned.ok) { kept = false; removedCopy = true; }
      else if (cleaned.code === 'WORKTREE_UNMERGED' || cleaned.code === 'WORKTREE_UNMERGED_UNKNOWN') {
        // 拒拆：回执点名「哪几笔提交会被丢」或「判不出」，机器码一路带回调用方。
        return {
          ok: true,
          data: { code: cleaned.code, ...(cleaned.unmerged ? { unmerged: cleaned.unmerged, commits: cleaned.commits } : {}) },
          text: `已中止 issue #${id}，但副本没拆：${cleaned.reason}`,
          worktree: wt,
        };
      }
      else return { ok: true, text: `已中止 issue #${id}。副本没拆成：${cleaned.reason ?? cleaned.error ?? 'CLEANUP_FAILED'}。现场仍在：${wt}`, worktree: wt, cleanup: cleaned };
      dropped = summary ? ` ${summary}` : '';
    }
    const hint = kept
      ? `副本还在：${wt}（没合进主干，改动都在里面）。要保留成果走 \`code_op merge id=${id}\`；确认不要了先人工 \`git branch -D issue-${id}\`（分支上还有未合并提交时 removeCopy=true 会拒），再带 removeCopy=true cancel。`
      : removedCopy
        ? `副本已拆（removeCopy=true），没合进主干的改动已丢弃。${dropped}`
        : wt
          // 目录没了不等于收干净：手删副本时 git 仍记着分支，下次 worktree add -b 会撞名。
          ? `副本目录已不存在（${wt}），但分支 issue-${id} 可能还在，用 \`git branch -D issue-${id}\` 清；分支上还有未合并提交时 removeCopy=true 会拒。`
          : '副本已不存在（从没建过）。';
    // #257：中止单现在有工具侧重开出口 —— 回执里得给出可直接照抄的那一条，否则人只知道「关掉了」。
    const reopenHint = kept ? ` 改变主意要重新开工：\`code_op set id=${id} status=READY\`（中止单可重开，closedReason 一并清掉）。` : '';
    const promoNote = retiredPromotions ? `升格状态已退回候选（${retiredPromotions} 条）。` : '';
    return { ok: true, text: `已中止 issue #${id}。${released ? `${released}。` : ''}${promoNote}${hint}${reopenHint}`, worktree: kept ? wt : null };
  }

  return {
    CONCERTO_CHILDREN,
    trackConcertoChild,
    makeSemanticRoute,
    executorFor,
    makeMemoryFor,
    cancelIssue,
  };
}
