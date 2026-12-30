/**
 * 自 lib/index.js 原样搬出（重构 #131）：结算块（bounceToImplementer + handleChildEnd，原 247–510 行）。
 *
 * 结算：把「子会话结束一次 run」的结果落进 issues.json。
 * 入参是**中立**的结束信息（childId / lastAssistantMessage / stopReason）——
 * 谁来喂它由执行器决定：DSH 从 ctx 的 subagent/end 喂，
 * CLI 执行器从进程退出喂（makeCliExecutor 的 onEnd）。结算逻辑本身不认宿主（用户 m14694）。
 *
 * 依赖注入：除 ctx / config / runtime 产物（CONCERTO_CHILDREN 等）与 autoMergeAfterPass
 * （留在 index.js，经 deps 传入避免模块环）外，其余全是模块级静态 import。
 * 原 index.js 里 handleChildEnd 用的 loadSessionGithub / loadSessionToken 是
 * watcher-session.js 的模块级导出（createWatcher 只是转发），这里直接 import，无时序环。
 */

import { outputText, stopReasonText, DETACHED_SIGNAL } from './dispatch.js';
import { runCommand } from './runner.js';
import { getIssue, upsertIssue, autoParkTriageIssue, appendProgress, loadIssues } from './concerto-store.js';
import { appendEvent, rollEvents, resolveMemoryRootDir } from './concerto-memory-events.js';
import { settleIssue, cleanupWorkspace, recordReview, recordReviewGap, resolveReviewerOutcome, dispatchIssue, shouldBounceReview, recordAudit, buildBouncePrompt, parseVerdict } from './concerto-dispatch.js';
import { harvestAndStore } from './concerto-experience.js';
import { signalFromIssue } from './concerto-knowledge.js';
import { repoIdentity } from './concerto-repo.js';
import { unmarkChild, markOf, markChild, registrationCaveat, appendSettledTombstone, sweepSettledMarksIfDue } from './session-roles.js';
import { needsChildRegistration } from './concerto-dispatch-decide.js';
import { oneLine } from './toolkit.js';
import { trimReport, parseTestCoverage } from './concerto-review-parse.js';
import { reviewShaOf, reviewVoidsApproval, saveSettlementText } from './concerto-review-record.js';
import { forceHeartbeat } from './concerto-heartbeat.js';
import { resolveMemoryRoot } from './concerto-workspace.js';
import { loadWorkspaces } from './concerto-workspaces.js';
import { parsePorcelain } from './concerto-pr.js';
import { writeBackIssue } from './concerto-github.js';
import { loadSessionGithub, loadSessionToken } from './watcher-session.js';
import { projectHostSessionLog } from './memory-blocks-store.js';
import { evaluateReviewFail, autoParkPatch, triageWakeText, recordTriageAudit } from './concerto-review-triage.js';
import { messengerAction } from './tools-concerto-messenger.js';
import { settleJob } from './concerto-jobs.js';
// #428：豁免回显文案与结算/`set` 共用一份，别在日志里另写一套（旧「按 repo@sha 豁免」口径已废）。
import { exemptedReportNote } from './report-sha-check.js';

/** 结算后要留档登记（而不是抹掉）的角色：#402 —— 它们的结论归属要能事后查、二次结算要能重建。 */
const META_ROLES = new Set(['reviewer', 'auditor']);

/**
 * #429：结算端补 job 的后半段（`runtime/jobs/<jobId>.json`）。
 *
 * 补不到结论就写 `status:'unknown'`（与 `verdict:null` 是两件事：一个是执行事实、一个是审校结论）。
 * 任何失败都只留一行日志，绝不影响结算本身 —— 机读记录是台账的副本，不是它的前置条件。
 */
async function recordSettledJob(ctx, partial) {
  try {
    const res = await settleJob(partial);
    if (!res.ok) {
      ctx.logger?.info?.(`concerto: #${partial.issueId} 无派发记录（${res.code}），结算字段未落机器可读记录`);
      return null;
    }
    // 结算侧的人读回执就是这一行（派发侧的回执最后一行写着同一个 jobId）。
    ctx.logger?.info?.(`concerto: #${partial.issueId} 结算已补派发记录 jobId=${res.jobId}（${res.job?.status}${res.job?.verdict ? `/${res.job.verdict}` : ''}）`);
    return res.jobId;
  } catch (error) {
    ctx.logger?.info?.(`concerto: #${partial.issueId} 派发记录补写失败（不挡结算）：${error?.message ?? error}`);
    return null;
  }
}

/**
 * #437：审校跑过一轮却没解析到 VERDICT —— 在注意力通道上喊一声（#436 的 `raiseAttention`）。
 *
 * kind 取 `gate-unverified`（「闸判不了，要人看」），**不取** `review-failed`：后者表示真判负，
 * 而这里恰恰是「没人给出过结论」，记成 failed 就把 #200 好不容易分开的两件事又混回去。
 * 整段容错：喊人是为了让人看见，不是结算的前置条件 —— #436（`lib/concerto-attention.js`）尚未合入时
 * 模块不存在，这里就只剩一条日志；以后它上线，同一条路径自动开始生效。
 */
async function raiseVerdictGapAttention({ ctx, dir, issueId, reason, textPath, tail, note, raise }) {
  try {
    const raiseAttention = raise ?? (await import('./concerto-attention.js')).raiseAttention;
    const res = raiseAttention({
      kind: 'gate-unverified',
      subject: `review:#${issueId}`,
      // 尾部带上最后几行：那句「完整报告与 VERDICT 在我的最终答复里」正是要人一眼看到的证据。
      // #439：冲突（两份文本结论相反）时 note 里写着「哪边说了什么」，必须一起进注意力通道 ——
      // 否则人在通知里只看到「没解析到 VERDICT」，判不出这是真没写还是两份打架。
      reason: `审校跑过一轮但没解析到 VERDICT（${reason ?? 'unknown'}），不是判负；全文 ${textPath ?? '未落盘'}`
        + (tail ? `；尾部：${String(tail).replace(/\s*\r?\n\s*/gu, ' / ')}` : '')
        + (note ? `；${note}` : ''),
    }, dir);
    if (res?.ok === false) ctx.logger?.info?.(`concerto: #${issueId} 注意力未记（${res.code}）：${res.reason}`);
    return res;
  } catch (error) {
    ctx.logger?.info?.(`concerto: #${issueId} 注意力喊人失败（不挡结算）：${error?.message ?? error}`);
    return { ok: false, code: 'ATTENTION_UNAVAILABLE' };
  }
}

/**
 * #439：从一条会话事件里取出「该会话本轮往外发的消息正文」。
 *
 * 为什么要有它：#437 只覆盖了「结论写在收尾摘要里」那一种；实测第二轮审校把报告用 `send_message`
 * 发给主管，结算文本只剩一句「已发给你」—— 报告本体没进任何字段，合并闸只能拒。这里在**结算之前**
 * 就把它收着（宿主的内存事件流 `session/event`，不进任何日志文件），结算时当成第二解析来源。
 *
 * 只认 `tool/call` 参数里的长文本字段：工具名不写死（不同执行器/插件发消息的工具叫法不一样），
 * 认的是「里面有没有 `VERDICT:` 行」。没有这一行的消息（进度播报之类）一律不收。
 * @param {unknown} event 宿主事件流里的 SessionEvent
 * @returns {string} 命中的正文；不是往外的结论消息就返回空串
 */
export function outgoingVerdictText(event) {
  if (String(event?.type ?? '') !== 'tool/call') return '';
  const raw = event?.data?.arguments;
  if (typeof raw !== 'string' || raw === '') return '';
  let args = null;
  try { args = JSON.parse(raw); } catch { return ''; }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  if (typeof args.file_path === 'string' || typeof args.path === 'string') return '';
  // #439 反证（审校实测）：`write` 的 `content` 也长这样 —— 抄一段任务书模板（正文里带 `VERDICT: PASS`）
  // 就会被当成「往外发的结论」，凭空造一条 PASS，而冲突保护压根不触发。写文件不是发送：带文件路径就忽略。
  const text = ['message', 'text', 'body', 'content', 'report']
    .map((key) => args[key]).filter((value) => typeof value === 'string' && value.trim() !== '')
    .join('\n');
  if (!text) return '';
  return parseVerdict(text) ? text : '';
}

// #397：`TEST-COVERAGE: executed=<n>/<m>` 是合并闸的硬要求（concerto-gates-merge.js 的 REVIEW_NO_COVERAGE）。
// 审校做完了、结论也给了，只差这一行就被整条退回 —— #394 连派两轮 PASS 都缺这行，两轮都作废。
// 这里给一次回冲：这一轮不落 verdict，只把 `review.bounce` 落进台账，并向**同一审校会话**要那一行。
const COVERAGE_BOUNCE_TEXT = [
  '合并闸要求审校报告带一行 `TEST-COVERAGE: executed=<实跑命令数>/<总命令数>`，你这份报告没有它，整条结论会被拒（REVIEW_NO_COVERAGE）。',
  '请把**整份报告连同这一行重发**一次（数字按你实际跑过的命令数填），结论、`VERDICT:` 行与其余正文一律不要改。',
  '只回这一行也能被接住（会并进你原来那份报告），但重发整份最稳妥。',
].join('\n');

/**
 * 这轮该不该回冲（纯判据，便于单测）。
 * 与合并闸同口径：只有**写了报告正文**的结论才算「漏写声明」——手记结论（只有 verdict）没有正文可补。
 * 只回冲一次：台账上已经有 `review.bounce` 就不再要第二遍。
 * @returns {boolean}
 */
export function shouldBounceCoverage({ verdict, report, review } = {}) {
  if (verdict !== 'PASS') return false; // FAIL 本来就要返工，不吃这一轮
  if (!String(report ?? '').trim()) return false; // 没正文 = 手记结论，不是漏写
  if (parseTestCoverage(report)) return false; // 有行 = 正常路径，零变化
  return !review?.bounce;
}

/**
 * 向审校会话要那一行：走宿主的 `subagents.sendMessage`（父→子），与 lib/index-compaction.js 同一条通道。
 * 不走 promptSession —— 宿主不允许对子 Agent 会话 prompt() 投递（lib/concerto-sessions.js 的
 * SUBAGENT_ROUTING 出口）。拿不到通道就如实返回 false，不编造「已通知」。
 * @returns {Promise<boolean>} 请求是否真的发出去了
 */
async function requestCoverageLine({ ctx, parent, childId }) {
  const subagents = ctx.get?.('subagents');
  if (!parent || typeof subagents?.sendMessage !== 'function') {
    ctx.logger?.info?.(`concerto: 会话 ${childId} 缺 TEST-COVERAGE 行，但没有可用回冲通道（parent=${parent ? '有' : '缺失'}，sendMessage=${typeof subagents?.sendMessage === 'function' ? '有' : '缺失'}）`);
    return false;
  }
  try {
    await subagents.sendMessage(parent, String(childId), [{ type: 'text', text: COVERAGE_BOUNCE_TEXT }], { signal: DETACHED_SIGNAL });
    return true;
  } catch (error) {
    ctx.logger?.warn?.(`concerto: 回冲审校会话 ${childId} 失败：${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * @param {object} deps
 * @param {object} deps.ctx 宿主上下文（agents.get / logger）
 * @param {{autoMerge: boolean}} deps.config
 * @param {Map} deps.CONCERTO_CHILDREN runtime 的在飞子会话表（Map 实例，传引用）
 * @param {Function} deps.trackConcertoChild
 * @param {Function} deps.executorFor
 * @param {Function} deps.makeMemoryFor
 * @param {Function} deps.autoMergeAfterPass index.js 导出的自动合并（审校 PASS 后触发）
 * @param {Function} [deps.writeBackIssue] GitHub 评论回写（默认真实实现；测试注入探针）
 * @returns {{ handleChildEnd: Function }}
 */
export function createChildEnd({
  ctx, config, CONCERTO_CHILDREN, trackConcertoChild, executorFor, makeMemoryFor, autoMergeAfterPass,
  writeBackIssue: writeBackIssueImpl = writeBackIssue,
  // 测试注入探针（默认真实实现）：审校结算读台账失败时的出口要可验证，不许把抛错当成「不在 REVIEW」。
  getIssue: getIssueImpl = getIssue,
  // #437：注意力通道的注入探针（默认走 `concerto-attention.js` 的 raiseAttention）。
  raiseAttention: raiseAttentionImpl = null,
}) {
  /**
   * FAIL 之后把单子自动派回实现者。
   *
   * 只做一次尝试并如实返回结果；「要不要派」由纯函数 shouldBounceReview 判（demo 能覆盖），
   * 这里只负责派。副本不新开：dispatchIssue 走 reuseIfExists，实现者原地接着改。
   * @returns {Promise<{done:number, note:string}>} done = 打回次数（会话真建出来才 +1，含「建出后失败」）
   */
  async function bounceToImplementer({ dir, issue, issueId, bounces, parent, report, kind = 'review' }) {
    const decision = shouldBounceReview({ bounces });
    if (!decision.bounce) return { done: bounces, note: decision.reason };
    if (!parent?.id) {
      return { done: bounces, note: `${decision.reason}失败（NO_PARENT）：找不到父会话，需人工重派实现者。` };
    }
    const prompt = buildBouncePrompt({ kind, issueId, worktree: issue?.worktree, report, owner: issue?.childId });
    try {
      const res = await dispatchIssue({
        dir, issue: { ...issue, id: issueId }, prompt, parent, role: 'worker', runCommand,
        executor: executorFor(parent), memoryFor: makeMemoryFor(dir, parent),
        maxGroups: config?.maxGroups,
        // #154：失败出口要能登记那条「已建出却失败」的会话 —— 不交 track，它就只能回一句「需人工认领」。
        trackConcertoChild,
      });
      if (!res.ok) {
        // #154：失败回执带着 childId = 会话可能已经建出来了（START_FAILED 可能建出才抛，
        // LEDGER_FAILED 则确定建出）。登记在 dispatchIssue 的失败出口里做（res.adopted 记结果），
        // 这里只如实转述 —— 再登记一遍会把同一个 issueId 重复 push 进在飞表，结算时出队错位。
        const label = res.childId ? '未确认' : '失败';
        const adopted = res.adopted ? ` ${res.adopted}` : '';
        // #201：「是否已经打回」不能看 ok 布尔。START_FAILED/LEDGER_FAILED 都可能已经把会话建出来
        // （回执里带 childId，只有 rolledBack 才是「确认没建出」）—— 只要它建出来，实现者就真的被
        // 派了一轮，计数必须推进；否则 executor 复用同一个会话名时，每轮都「失败」、每轮都不 +1，
        // bounces 永远是 0，上限那道闸形同虚设。
        const created = Boolean(res.childId) && res.rolledBack !== true;
        const done = created ? bounces + 1 : bounces;
        return { done, note: `${decision.reason}${label}（${res.code}）：${res.reason}${adopted}` };
      }
      // 走到这里子会话**已经建出来**（dispatchIssue 的 startActivation 是不可回退的副作用）。
      // 从这一行起不能再把任何异常吞成「打回失败」：会话已经在跑，记账/追踪失败必须分类上报、
      // 并把已建出的 id 交回人工，否则这个子会话既不在在飞表、也没人知道它存在（#153）。
      let note = `已自动打回实现者（${decision.reason}）：子会话 ${res.childId}。`;
      // #174 整改：新会话就登记身份 —— 判据走 needsChildRegistration（非 reuse），不列 mode 值。
      // 判死换绑返回 mode='rebind'，它同样是**刚建出的**会话；漏登记会让它没有
      // parentId/role/worktree/repo，下轮判活恒 unknown、写闸认不出它是本单的写者。
      if (needsChildRegistration(res.mode)) {
        try {
          // #175：markChild 的存储失败（MARKS_*）不再抛，而是返回 `registration:"incomplete"` 回执；
          // 只有「会话键被别的单占着」还抛。两种情况都必须如实说，然后照旧 track —— 会话已经在跑了。
          const registration = markChild(res.childId, { role: 'worker', parentId: parent.id, label: `issue:${issueId}`, worktree: res.worktree });
          const caveat = registrationCaveat(registration);
          if (caveat.registration === 'incomplete') {
            note = `${decision.reason}：子会话 ${res.childId} 已建出、身份登记未落（${registration.registrationError}）：`
              + '只留了最小登记，复用判据须把它当孤儿处理。';
          } else if (caveat.registration === 'unverified') {
            // #193：已写进盘、只是读回没确认 —— 如实交底，别说成「没落盘」。
            note = `${decision.reason}：子会话 ${res.childId} 已建出；${caveat.note}。`;
          }
        } catch (error) {
          // 判「会话是否已建出」这条事实，不看错误码串：只要 childId 在，会话就活着。
          const why = error instanceof Error ? error.message : String(error);
          const code = error?.code ? `（${error.code}）` : '';
          note = `${decision.reason}：子会话 ${res.childId} 已建出，但身份登记失败${code}：${why}。`;
        }
      }
      try {
        trackConcertoChild(res.childId, dir, issueId, String(parent.id));
      } catch {
        // 登记没成功、在飞表也没进去 → 该会话无人认领，必须明说，不能静默。
        note = `${decision.reason}：会话 ${res.childId} 未登记，需人工认领（trackConcertoChild 失败）。`;
      }
      return { done: bounces + 1, note };
    } catch (error) {
      return { done: bounces, note: `${decision.reason}失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /**
   * 结算时抹登记：**必须带归属**（#151 审校）。
   *
   * 这条子会话刚为 `issueId` 结算过，所以归属就是账本上的 `(issue, entry.dir)`；
   * 不传 expect 只能按登记自身归属删 —— 会话名是全局键，同名但属于另一张单的登记会被误抹。
   * 判不出归属的老登记会抛 `MARK_OWNERSHIP_UNKNOWN`：删不掉不是结算失败，留痕等
   * `code_op op=unmark` 人工核对；绝不能让异常逃出 async IIFE 变成 unhandled rejection
   * （Node 24 默认致命）。
   *
   * #175 E3′：抹除失败 ⇒ **必留墓碑**（`runtime/settled-<executor>.jsonl`）。覆盖层命中即拒复用，
   * 所以「登记还在」不再等于「这个键还能用」。连 append 都失败 = 存储层全局失效：按
   * `MARKS_PERSIST_FAILED` 记进观测日志（这里没有回执通道），仍不许把异常抛出去。
   */
  function unmarkSettled(childId, issueId, dir) {
    // #402：**元角色（审校/审计）结算不抹登记，改盖 settledAt 留档**。
    // 抹掉之后同一会话再结算一次（主管回头补一句 `TEST-COVERAGE: executed=…` 让它重结算）
    // 就判不出归属：在飞表已删、登记也没了 → `entryFromMark` 返回 null → 整轮「结算跳过」，
    // 报告进了对话却永远进不了台账。
    // 留档不等于还能复用：markNameTaken 照旧挡同键重用；审计在飞判定、压缩提醒都显式跳过 settledAt；
    // 过期后由 sweepSettledMarks 按 settledAt 回收，不会无界堆着。
    const mark = markOf(childId);
    if (mark && META_ROLES.has(String(mark.role ?? '').trim())) {
      try {
        markChild(childId, { ...mark, settledAt: new Date().toISOString() });
        ctx.logger?.debug?.(`concerto: ${mark.role} 会话 ${childId} 已结算，登记留档（settledAt）`);
        return;
      } catch (error) {
        const why = error?.code ?? error?.message ?? error;
        ctx.logger?.info?.(`concerto: 结算留档失败（${why}），退回抹除登记：${error?.message ?? ''}`);
      }
    }
    try {
      unmarkChild(childId, { issue: String(issueId), repo: dir });
    } catch (error) {
      const why = error?.code ?? error?.message ?? error;
      // 两种拒绝都是**结论**、不是存储故障，也都**不许留墓碑**：
      //  · MISMATCH：那条登记明确属于别的单 —— 墓碑会把它遮成「已结算」；
      //  · UNKNOWN：恰恰是「证明不了这条登记属于本单」（老登记没有 issue 字段）——
      //    它可能正是别的单在飞的会话，照写墓碑等于用一次结算把别人的键永久烧掉（#175 审校整改）。
      // 两者都靠「登记还在」继续挡复用（markNameTaken 判不出 issue 也不放行）。**注意没有时间兜底**：
      // #196 之后过期不再删任何东西（判不出死活一律留），这条登记要人来核 —— 别在这里写「等 TTL 回收」。
      if (error?.code === 'MARK_OWNERSHIP_MISMATCH' || error?.code === 'MARK_OWNERSHIP_UNKNOWN') {
        ctx.logger?.info?.(`concerto: 抹除登记被拒（${why}），证明不了该会话键属于本单，不动它也不留墓碑`
          + `（登记本身仍挡复用；过期也不自动回收，需 code_op op=unmark 人工核）：${error?.message ?? ''}`);
        return;
      }
      try {
        appendSettledTombstone(childId, { issue: String(issueId) });
        ctx.logger?.info?.(`concerto: 抹除登记被拒（${why}），已留结算墓碑 ${childId}：该键不再复用`
          + `（${error?.message ?? ''}）`);
      } catch (tombError) {
        const line = `concerto: 抹除登记被拒（${why}），结算墓碑也写不了（${tombError?.code ?? 'MARKS_PERSIST_FAILED'}）：`
          + `${tombError?.message ?? tombError}。该会话键在人工核对前一律不许复用。`;
        if (ctx.logger?.warn) ctx.logger.warn(line);
        else if (ctx.logger?.info) ctx.logger.info(line);
        else console.warn(`[concerto] ${line}`);
      }
    }
  }

  /**
   * #397：把「已向审校会话回冲一次」记进台账，再把补行请求发出去。
   *
   * 归属必须落在台账里，不能靠会话登记：第一轮结算末尾 `unmarkSettled` 会抹掉 reviewer 登记（那是清工位），
   * 第二轮的 `entryFromMark` 于是判不出「这是谁、哪张单、哪个主管」—— 归属按 childId 回查 `review.bounce`。
   * 第一轮的结论与正文也一并存下（`verdict`/`report`），这样第二轮哪怕没带回 VERDICT 也能按它入账。
   *
   * @returns {Promise<boolean>} true = 请求已发出（这一轮不落 verdict，等第二轮）；false = 没发出去，照常入账
   */
  async function startCoverageBounce({ dir, issueId, childId, parentId, parent, before, verdict, report }) {
    const bounce = {
      at: new Date().toISOString(),
      reason: 'NO_COVERAGE_LINE',
      issue: String(issueId),
      dir: String(dir),
      reviewerChildId: String(childId),
      parentId: String(parentId ?? ''),
      verdict,
      // 第二轮可能连 VERDICT 行都没带回：第一轮的结论原文是唯一能救回这份 PASS 的东西。
      report: trimReport(report),
    };
    const saved = await upsertIssue(dir, { id: issueId, review: { ...before?.review, bounce } });
    if (saved?.ok === false) {
      // 痕迹没落账就不要发请求：否则下一轮看不出「已经要过一次」，会反复回冲。
      await appendProgress(dir, issueId,
        `审校 PASS 缺 TEST-COVERAGE 行：回冲痕迹未落账（${saved?.code ?? 'UPSERT_FAILED'}），未发补行请求`).catch(() => {});
      return false;
    }
    const sent = await requestCoverageLine({ ctx, parent, childId });
    await appendProgress(dir, issueId, sent
      ? '审校 PASS 缺 TEST-COVERAGE 行：已回冲审校会话补这一行，verdict 待第二轮结算入账'
      : '审校 PASS 缺 TEST-COVERAGE 行：回冲未发出（无可用通道），verdict 照常入账').catch(() => {});
    return sent;
  }

  /**
   * #397：结算找不到归属时，按 childId 回查台账里的回冲记录，拿回 `{ issue, dir, parentId }`。
   *
   * 台账按仓库根分片、childId 不带仓库信息，只能遍历授权工作区清单（workspaces.json）逐个读台账。
   * 只有「回冲过、且还没收敛」的记录接单：已 `resolvedAt`/`unresolved` 的说明那轮已经结算过了。
   * ponytail: O(授权工作区数) 次台账读取，且只在这条罕见路径上跑；哪天慢了就在回冲时同时写一个
   * childId → (repo, issue) 的小索引（coordinate 下），从这里改成查索引。
   * @returns {Promise<{dir:string, issueId:string, parentId:string}|null>}
   */
  async function findBouncingReviewer(childId) {
    const id = String(childId ?? '').trim();
    if (!id) return null;
    for (const dir of loadWorkspaces()) {
      let ledger = null;
      try { ledger = await loadIssues(dir); } catch { continue; }
      for (const row of ledger?.issues ?? []) {
        const bounce = row?.review?.bounce;
        if (!bounce || String(bounce.reviewerChildId ?? '') !== id) continue;
        if (bounce.resolvedAt || bounce.unresolved) continue;
        return { dir, issueId: String(row.id), parentId: String(bounce.parentId ?? '') };
      }
    }
    return null;
  }

  /**
   * #283：进程内在飞表（`CONCERTO_CHILDREN`，lib/runtime.js）丢了 entry 时，从持久登记重建一个
   * 单元素 entry，形状与 `trackConcertoChild` 一致（`{ dir, issueIds, sessionId }`）。
   *
   * 派单与结算之间只要插件进程重载/重启，或结束事件落到另一个插件实例，Map 里就没有这条 childId。
   * 登记（marks.json）是持久的：`issue`/`label` 给单号，`worktree`/`repo` 给台账目录，
   * `parentId` 给 sessionId。判不出 `(issueId, dir)` 就返回 null —— 调用方负责留日志，不许静默。
   */
  function entryFromMark(childId) {
    const mark = markOf(childId);
    if (!mark) return null;
    const issueId = String(mark.issue ?? '').trim()
      || (/\bissue[:\s#]*#?(\d+)/i.exec(String(mark.label ?? '')) ?? [])[1]
      || '';
    // 仓根口径同 lib/session-roles.js 的 repoFromWorktree：副本恒在 `<repo>/.Concerto/(worktrees|tmp)/`。
    const norm = String(mark.worktree ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    const dir = (/^(.*)\/\.Concerto\/(?:worktrees|tmp)\//i.exec(norm) ?? [])[1]
      || String(mark.repo ?? '').trim();
    if (!issueId || !dir) return null;
    return { dir, issueIds: [issueId], sessionId: String(mark.parentId ?? '').trim() };
  }

  function handleChildEnd(info) {
    const childId = String(info?.childId ?? info?.id ?? '');
    if (!childId) return undefined;
    // 一个持久子会话可串行服务多个 issue，按入队顺序 FIFO 出队。旁路：调用方（宿主事件回调）不 await。
    const task = (async () => {
      let entry = CONCERTO_CHILDREN.get(childId);
      // #397：回冲后的第二次结算。第一轮末尾 `unmarkSettled` 已把 reviewer 登记抹掉（清工位，不是删归属），
      // 于是这一轮既没有在飞 entry、`entryFromMark` 也判不出 —— 归属改从台账取：回冲记录的
      // `review.bounce.reviewerChildId` 记着这张单、这个会话与它的主管。
      let bounceOwner = null;
      if (!entry) {
        // #283：在飞表丢了 entry 不等于「这条会话没在飞」——持久登记还在。
        // 重建只用登记自身判得出的 (issueId, dir)；判不出才 return，且必须留一行说明。
        entry = entryFromMark(childId);
        if (entry) {
          ctx.logger?.info?.(`concerto: 无在飞 entry，按持久登记重建 #${entry.issueIds[0]}（会话 ${childId}，台账 ${entry.dir}）`);
        } else {
          bounceOwner = await findBouncingReviewer(childId);
          if (!bounceOwner) {
            ctx.logger?.info?.(`concerto: 无在飞 entry 且登记判不出归属（会话 ${childId}），本轮结算跳过`);
            return;
          }
          entry = { dir: bounceOwner.dir, issueIds: [bounceOwner.issueId], sessionId: bounceOwner.parentId };
          ctx.logger?.info?.(`concerto: 无在飞 entry 且登记已抹，按台账回冲记录接住 #${bounceOwner.issueId} 的第二轮审校结算（会话 ${childId}）`);
        }
      }
      const issueId = entry.issueIds.shift();
      if (entry.issueIds.length === 0) CONCERTO_CHILDREN.delete(childId);
      if (!issueId) return;
      try {
          const report = outputText(info?.lastAssistantMessage);
          const failure = stopReasonText(info?.stopReason);
          // reviewer 子会话结算：不落 report/状态（那是实现者的产物），只把审校结论回写
          // issue.review —— 合并硬闸认的就是这条。身份判断优先于 failure：即使 reviewer 自己挂了，
          // 也绝不能掉进实现者分支去 settleIssue（那会把单子置 FAILED）；但「挂了」不等于「判负」，
          // 没拿到结论就只落 reviewGaps，不写 review.verdict（#200）。
          // #397：第二轮结算时登记已被抹掉，身份与主管只能来自台账的回冲记录（bounceOwner）。
          if (markOf(childId)?.role === 'reviewer' || Boolean(bounceOwner)) {
            const mark = markOf(childId);
            const parentId = String(mark?.parentId ?? bounceOwner?.parentId ?? '').trim();
            const parent = parentId ? ctx.get?.('agents')?.get(parentId) : null;
            let outcome = resolveReviewerOutcome({ failure, stopReason: info?.stopReason, report, sessionId: childId });
            // #439：第二条解析来源 —— 该会话本轮自己发出的最后一条消息正文（宿主经 session/event 递进来，
            // 不是从会话历史/日志里翻的）。只补「结算文本没给结论」的场景，会话异常退出时不认（宁缺勿猜）；
            // 两边都有且相反时**不写任何 verdict** —— 二选一就是把 FAIL 洗成 PASS。
            const sessionText = typeof info?.sessionText === 'string' ? info.sessionText : '';
            // #447：先把「这次结算到底递了什么」原样落一份，再谈判定 —— 现场要能分清三件事：
            // 宿主没递文本 / 文本有但解析不到 / 消息通道没接住。复用 #437 的 runtime/reviews/ 落盘，不另开目录。
            const observation = {
              stopReason: info?.stopReason ?? null,
              keys: Object.keys(info ?? {}),
              sessionTextLen: sessionText.length,
              reportLen: report.length,
            };
            ctx.logger?.info?.(`concerto: 审校结算观测 #${issueId} ${childId} ${JSON.stringify(observation)}`);
            await saveSettlementText({
              issueId,
              sessionId: childId,
              suffix: 'observation',
              text: `\`\`\`json\n${JSON.stringify(observation, null, 2)}\n\`\`\`\n\n## 结算文本\n\n${report || '（空）'}\n\n## 消息正文\n\n${sessionText || '（空）'}`,
            });
            const messageVerdict = failure || !sessionText ? null : parseVerdict(sessionText);
            let sessionConflict = '';
            let verdictSource = outcome.verdict ? 'settlement-text' : '';
            if (outcome.verdict && messageVerdict && messageVerdict !== outcome.verdict) {
              sessionConflict = sessionText;
              outcome = {
                verdict: null,
                note: `审校结论冲突：结算文本 ${outcome.verdict}、消息正文 ${messageVerdict} —— 未写审校结论，这不是 FAIL。`,
                report: outcome.report,
                gap: { reason: 'verdict-conflict', stopReason: failure || 'unknown', sessionId: childId },
              };
              verdictSource = '';
            } else if (!outcome.verdict && messageVerdict) {
              outcome = { verdict: messageVerdict, note: '', report: trimReport(sessionText), gap: null };
              verdictSource = 'session-message';
            }
            // #187：结算失败的出口。结论解析出来了、写台账却失败时，这一轮结算必须**算失败**；
            // 但 unmarkSettled 还得照常做（否则会话标记留在盘上，下一轮换绑会判 LIVE 冲突），
            // 所以先记下来，等 unmark 之后再抛出去 —— 不在这里直接 throw 让清理被跳过。
            let settleError = null;
            try {
              // 读台账必须是第一步：#330 读失败 != 不在合并侧（抛错被 catch 成 null 会把合法结论当「被忽略」丢掉）；
              // #397 还要拿它判「这轮该不该回冲」以及「第二轮接的是哪条回冲记录」。
              let before = null;
              let readError = null;
              try { before = await getIssueImpl(entry.dir, issueId); } catch (error) { readError = error; }
              const pendingBounce = before?.review?.bounce;
              // #397：回冲后的第二轮没带回结论（会话被中断 / 报告没写 VERDICT）时，按回冲记录里第一轮的结论
              // 与正文入账 —— 只是少要一行，不该把一份有效 PASS 一起丢掉（改动前就是这个结果）。
              // #439：冲突的那一轮不许拿上一轮的旧结论顶上来（那正是「翻历史」）。
              if (!outcome.verdict && !sessionConflict && pendingBounce?.report && !pendingBounce.resolvedAt && !pendingBounce.unresolved) {
                // #397 三审：第二轮**只回了那一行**（没重发正文、因此没有 VERDICT）时，直接把第一轮正文当结果
                // 会把刚补回来的 `TEST-COVERAGE` 行一起丢掉 —— 结论救回来了、补件没生效，那一轮白烧。
                // 两段拼起来喂解析：`parseVerdict`/`parseTestCoverage` 都取**最后一次**出现，补的行与（若有）新结论都会生效。
                const back = resolveReviewerOutcome({ report: `${pendingBounce.report}\n${report}`, sessionId: childId });
                if (back.verdict) {
                  await appendProgress(entry.dir, issueId,
                    `回冲后的第二轮没带回结论（${outcome.gap?.reason ?? 'unknown'}），按回冲记录里第一轮的 ${back.verdict} 入账`
                    + '（第二轮正文已并进该报告，补的行一并生效）').catch(() => {});
                  outcome = { ...back, note: '', gap: null };
                }
              }
              // 走到这里还有结论，就一定是某份报告正文给的（本轮的，或 #397 回冲回来的第一轮）。
              if (outcome.verdict && !verdictSource) verdictSource = 'settlement-text';
              if (outcome.verdict) {
                // 打回次数必须在盖章前读：recordReview 会把 review 换成只有 verdict/by/at/note 的新对象。
                const bounces = Math.max(0, Math.trunc(Number(before?.review?.bounces) || 0));
                // #330：审校结算可能迟到/重复。已冻结/已结束的单（FAILED/TRIAGING/PARKED/DONE）只留一条
                // 幂等进度，既不重新打开返工或分诊，也不写审校结论。
                // #376：要落盘的活单不止待合并区 —— APPROVING（闸跑完、只等人工点头）以前漏在这类之外，
                // 于是越接近合并的结论越容易被整条丢掉，审校烧完了台账里还是没有 verdict
                // （#367 连烧两轮审校后合并仍报 REVIEW_REQUIRED）。门槛从「=== REVIEW」换成「在合并侧」；
                // 状态迁移另行判，见下面 approvalVoided。
                const statusBefore = readError ? '' : String(before?.status ?? '').trim().toUpperCase();
                const onMergeSide = ['REVIEW', 'APPROVING'].includes(statusBefore);
                // #397：回冲只在本轮「请求确实发出去了」时才占掉这一轮。发不出去（无 parent / 无通道 /
                // 痕迹没落账）时行为必须等同改动前：PASS 照常入账，缺行留给合并闸按 REVIEW_NO_COVERAGE 说
                // （那条可 skipReview 放行）；把一份 PASS 改成「没审过」（REVIEW_REQUIRED）是最坏的结果。
                const bounceDue = outcome.verdict === 'PASS' && !readError && onMergeSide
                  && shouldBounceCoverage({ verdict: outcome.verdict, report: outcome.report ?? report, review: before?.review });
                const bouncedOnly = bounceDue && await startCoverageBounce({
                  dir: entry.dir, issueId, childId, parentId, parent, before, verdict: outcome.verdict, report: outcome.report ?? report,
                });
                if (!readError && !onMergeSide) {
                  await appendProgress(entry.dir, issueId,
                    `审校结论（${outcome.verdict}）被忽略：单子当前状态 ${before?.status ?? '缺失'} 不在合并侧（REVIEW/APPROVING），不自动迁移`).catch(() => {});
                } else if (!bouncedOnly) {
                // #439：结论是从消息通道捡回来的 —— 顺手在 #437 的落盘目录留一份带出处的副本，
                // 事后看文件就知道这条 verdict 的正文不在结算文本里。
                if (verdictSource === 'session-message') {
                  await saveSettlementText({
                    issueId, sessionId: childId, suffix: 'message',
                    text: `（报告来自消息通道，会话 ${childId}）\n\n${outcome.report}`,
                  }).catch(() => null);
                }
                const rec = readError
                  ? {
                    ok: false, code: 'REVIEW_WRITE_FAILED',
                    reason: `读取台账失败：${readError instanceof Error ? readError.message : String(readError)}`,
                  }
                  : await recordReview(entry.dir, issueId, {
                    verdict: outcome.verdict, by: childId, byRole: 'reviewer', sessionId: childId, note: outcome.note, report: outcome.report, runCommand,
                    ...(verdictSource ? { verdictSource } : {}),
                  });
                // 结论没写进账本（脏副本 REVIEW_DIRTY_COPY / 身份不认 / verdict 非法）必须留可见的痕：
                // 静默吞掉的话，审校者的 PASS 凭空消失，单子停在原状态等人猜（#194）。
                if (!rec.ok) {
                  // #187：这里以前只留 progress + reviewNote —— 台账看起来「结算过了」，报告正文却没了，
                  // 事后连「它当时到底写了什么 PASS」都找不回来。原文必须留档。
                  // 另起 reviewWriteFailed，不塞进 reviewUnverified：后者是幽灵 sha 的**字符串数组**，
                  // 面板按数组展开（web/src/App.jsx:1002），塞对象会让报告视图 TypeError（docs/collaboration.md:271）。
                  const writeFailed = {
                    at: new Date().toISOString(),
                    reason: `${rec.code}：${rec.reason}`,
                    text: trimReport(outcome.report ?? report),
                  };
                  await appendProgress(entry.dir, issueId, `审校结论未落账（${rec.code}）：${rec.reason}`).catch(() => {});
                  if (outcome.verdict !== 'FAIL') {
                    await upsertIssue(entry.dir, {
                      id: issueId,
                      reviewNote: `审校结论未落账（${rec.code}）：${rec.reason}`,
                      reviewWriteFailed: writeFailed,
                    }).catch(() => {});
                  } else {
                    // FAIL 也有原文要留：它决定要不要派回实现者，丢了就只能看 reviewNote 的一句摘要。
                    await upsertIssue(entry.dir, { id: issueId, reviewWriteFailed: writeFailed }).catch(() => {});
                  }
                  settleError = Object.assign(
                    new Error(`issue #${issueId} 的 VERDICT 没写进台账（${rec.code}：${rec.reason}）`),
                    { code: 'REVIEW_WRITE_FAILED', issueId },
                  );
                }
                // #397：回冲后的第二次结算。补上了记 resolvedAt（留作审计痕迹），仍然缺就记 unresolved ——
                // 合并闸据此在 REVIEW_NO_COVERAGE 文案里点出「已试过一次」。recordReview 会把 review 换成
                // 白名单新对象（normalizeReview 没有 bounce 字段），痕迹只能在这里补回去。
                const prevBounce = before?.review?.bounce;
                if (rec.ok && prevBounce && !prevBounce.resolvedAt && !prevBounce.unresolved) {
                  const cov = parseTestCoverage(outcome.report ?? report);
                  await upsertIssue(entry.dir, {
                    id: issueId,
                    review: {
                      ...rec.review,
                      bounce: cov
                        ? { ...prevBounce, resolvedAt: new Date().toISOString(), secondPass: true }
                        : { ...prevBounce, unresolved: true },
                    },
                  }).catch(() => {});
                }
                // #299：PR 审校回写失败/跳过（过期 head 等）只记一条进度与台账 prReview，不吃掉本地结论。
                if (rec.prReview?.warning) {
                  await appendProgress(entry.dir, issueId, rec.prReview.warning).catch(() => {});
                }
                // #376：状态迁移与证据分开判。APPROVING 上的新结论要么是同一棵树的重复审校（放行仍成立），
                // 要么推翻了放行前提 —— FAIL 必然推翻（放行本来就因为看到 PASS 才存在），
                // 换了树也推翻（内容变了，人点头的是旧树）。推翻就退回待合并区，让闸按新结论重跑一遍。
                const approvalVoided = rec.ok && statusBefore === 'APPROVING'
                  && (outcome.verdict === 'FAIL' || reviewVoidsApproval(before?.review, rec.review));
                const inQueue = statusBefore === 'REVIEW';
                if (approvalVoided) {
                  // 放行记录一起作废（approving 留着的 risks 会被合并闸当成这一轮的告警兜底）。
                  await upsertIssue(entry.dir, { id: issueId, status: 'REVIEW', approving: undefined });
                  await appendProgress(entry.dir, issueId,
                    `审校结论（${outcome.verdict}）已落账；${outcome.verdict === 'FAIL'
                      ? '审校 FAIL 推翻此前的放行'
                      : `审的不是放行那一棵树（${reviewShaOf(before?.review) || '无'} → ${reviewShaOf(rec.review) || '无'}）`}，放行作废 → 退回 REVIEW`).catch(() => {});
                } else if (rec.ok && statusBefore === 'APPROVING') {
                  await appendProgress(entry.dir, issueId,
                    `审校结论（${outcome.verdict}）已落账；同一棵树，APPROVING 的放行仍有效`).catch(() => {});
                }
                // 审校 PASS → 自动合并（#86）。这一段单独 try/catch：自动合并失败必须落 reviewNote，
                // 不许掉进外层「审校回写失败不影响主流程」被静默吞掉 —— 静默失败正是这单要消灭的东西。
                // #376：只对结算时就在待合并区的单自动合并；APPROVING 上有人的放行流程，交给主管带 approve 重跑。
                if (rec.ok && outcome.verdict === 'PASS' && inQueue) {
                  try {
                    await autoMergeAfterPass({ dir: entry.dir, issueId, runCommand, enabled: config.autoMerge, sessionId: entry.sessionId });
                  } catch (error) {
                    const why = error instanceof Error ? error.message : String(error);
                    await appendProgress(entry.dir, issueId, `审校 PASS，但自动合并异常：${why}`).catch(() => {});
                  }
                }
                // 自动状态迁移一律以「结论真正落账」为门槛：rec.ok===false 时台账里 review 仍是上一轮，
                // 拿解析出的 outcome.verdict 直接返工/分诊会消耗轮次、写审计，却对不上账本。
                // #376：放行被推翻的单此刻已在待合并区（approvalVoided 已写 REVIEW），返工/分诊照常走。
                if (rec.ok && outcome.verdict === 'FAIL' && (inQueue || approvalVoided)) {
                  // #326 三态机：返工 2 轮 → TRIAGING（唤醒主管，非阻塞）→ PARKED（2 次 triage 仍 FAIL）。
                  // reviewRounds 是返工轮次真源（老单只有 review.bounces，读它兜底）。
                  const rounds = Math.max(0, Math.trunc(Number(before?.reviewRounds ?? bounces) || 0));
                  const triageState = before?.reviewTriage && typeof before.reviewTriage === 'object' ? before.reviewTriage : null;
                  const decision = evaluateReviewFail({ reviewRounds: rounds, reviewTriage: triageState });
                  // #201：保留上一轮的 startedAtSha/headSha 等字段，只更新 bounces。
                  const baseReview = rec.review ?? before?.review ?? { verdict: 'FAIL' };
                  if (decision.action === 'rework') {
                    // 打回实现的轮次上限与 reviewRounds 同源：triage 决定后 reviewRounds 清零，
                    // 打回计数也随轮次重置，否则老 bounces 会把重开后的第一次 FAIL 直接挡死。
                    const bounced = await bounceToImplementer({
                      dir: entry.dir, issue: before ?? { id: issueId }, issueId, bounces: rounds, parent, report,
                    });
                    // 只有会话真派出去（done 前进）才消耗返工轮次；NO_PARENT / rolledBack 仍是同一轮。
                    const advanced = bounced.done > rounds;
                    const savedBounce = await upsertIssue(entry.dir, {
                      id: issueId,
                      review: { ...baseReview, bounces: bounced.done },
                      reviewRounds: advanced ? decision.reviewRounds : rounds,
                      ...(bounced.note ? { reviewNote: bounced.note } : {}),
                    });
                    if (savedBounce?.ok === false) {
                      await appendProgress(entry.dir, issueId,
                        `审校 FAIL：返工状态未落账（${savedBounce.code}：${savedBounce.reason ?? ''}）`).catch(() => {});
                    } else {
                      await appendProgress(entry.dir, issueId, advanced
                        ? `审校 FAIL：第 ${decision.reviewRounds} 轮返工（上限 ${2} 轮）`
                        : `审校 FAIL：返工未派出，reviewRounds 保持 ${rounds}（${bounced.note ?? '未知原因'}）`).catch(() => {});
                    }
                  } else if (decision.action === 'triage') {
                    const attempts = Math.max(0, Math.trunc(Number(triageState?.attempts) || 0));
                    const savedTriage = await upsertIssue(entry.dir, {
                      id: issueId,
                      status: 'TRIAGING',
                      review: { ...baseReview, bounces },
                      reviewRounds: rounds,
                      reviewNote: `审校 FAIL：已返工 ${rounds} 轮，转 TRIAGING 等主管分诊（已用 ${attempts} 次）`,
                    });
                    if (savedTriage?.ok === false) {
                      await appendProgress(entry.dir, issueId,
                        `审校 FAIL：转 TRIAGING 未落账（${savedTriage.code}：${savedTriage.reason ?? ''}），未唤醒主管`).catch(() => {});
                    } else {
                    let wakeNote = '';
                    try {
                      const mark = markOf(childId);
                      if (mark?.parentId) {
                        // 走现有 messenger（与 code_op messenger 同一条投递路径与来源盖章）。
                        const woke = await messengerAction({
                          deps: { ctx, workDir: () => entry.dir },
                          args: {
                            sessionId: mark.parentId,
                            text: triageWakeText({ issueId, reviewRounds: rounds, attempts, report: outcome.report ?? report }),
                          },
                          exec: { agent: { id: childId } },
                        });
                        const wokeText = String(woke?.report ?? '');
                        wakeNote = wokeText.startsWith('已投给会话')
                          ? '已唤醒主管分诊（经 messenger）'
                          : `唤醒主管失败（${String(woke?.code ?? wokeText ?? 'unknown').slice(0, 200)}）`;
                      } else {
                        wakeNote = '找不到主管会话（mark.parentId 缺失），需人工通知主管';
                      }
                    } catch (error) {
                      wakeNote = `唤醒主管异常：${error?.message ?? error}`;
                    }
                    await appendProgress(entry.dir, issueId, `审校 FAIL：转 TRIAGING 等主管分诊；${wakeNote}`).catch(() => {});
                    }
                  } else {
                    // 2 次 triage 决定之后仍 FAIL：自动搁置，等人工改政策或写恢复条件后重开。
                    const park = autoParkPatch({ reviewRounds: rounds, reviewTriage: triageState, reason: decision.reason });
                    const savedPark = await autoParkTriageIssue(entry.dir, {
                      id: issueId, ...park,
                      review: { ...baseReview, bounces },
                      reviewNote: decision.reason,
                    });
                    if (savedPark?.ok === false || !savedPark) {
                      await appendProgress(entry.dir, issueId,
                        `审校 FAIL：自动搁置未落账（${savedPark?.code ?? 'AUTO_PARK_FAILED'}：${savedPark?.reason ?? savedPark?.kept ?? ''}）`).catch(() => {});
                    } else {
                    try {
                      recordTriageAudit(entry.dir, {
                        issue: issueId, action: 'park', note: decision.reason,
                        resumeWhen: park.reviewTriage.resumeWhen, auto: true,
                      });
                    } catch { /* 审计事件写失败不挡自动搁置 */ }
                    await appendProgress(entry.dir, issueId, `审校 FAIL：${decision.reason}；恢复条件：${park.reviewTriage.resumeWhen}`).catch(() => {});
                    }
                  }
                  void forceHeartbeat(entry.dir); // S7 事件心跳：审校 FAIL（计划列的五类事件之一）
                }
                }
              } else {
                // 没拿到结论：会话崩了 / 报告没写 VERDICT / 那行解析不出 PASS|FAIL。
                // 这不是 FAIL，所以不碰 review.verdict（#200）—— 只留结构化 gap + 备注 + 一条进度，
                // 合并闸据此说「审校未完成，重派审校」，而不是「审校未通过」。
                // #330：无结论的迟到/重复结算同样只在活单上落账，已冻结/已结束的单不写 gap/备注/进度。
                // #376：APPROVING 也是活单（等人点头），审校崩在它上面同样要留下「审过但没结论」的证据。
                // 台账已经在这一段开头读过了（读失败时是 null，行为同原来的 .catch(() => null)）。
                const beforeGap = before;
                if (['REVIEW', 'APPROVING'].includes(String(beforeGap?.status ?? '').toUpperCase())) {
                  // #437：解析不到 VERDICT 以前**什么都不发生** —— 台账没 verdict、报告随会话蒸发，
                  // 合并闸只会回一句 missing（#435 第 2、3 轮就这么白烧）。现在三件事一起做：
                  // ① 最终文本落盘（原件留档，人能回看它到底说了什么）；
                  // ② 把证据（起点 sha / 落盘路径 / 尾部）塞进 gap 条目，合并回执直接摆出来；
                  // ③ 走注意力通道喊一声。①②③ 都不许挡结算：落盘失败只把失败原因记进日志。
                  const captured = await saveSettlementText({ issueId, sessionId: childId, text: report })
                    .catch((error) => ({
                      ok: false, code: 'REVIEW_TEXT_WRITE_FAILED', reason: `审校最终文本落盘失败：${error?.message ?? error}`,
                    }));
                  if (captured && !captured.ok) ctx.logger?.info?.(`concerto: #${issueId} ${captured.reason ?? captured.code}`);
                  // #439：结论冲突时两份文本都要留档 —— 只留结算文本，人就看不到消息通道那一份，
                  // 判不出「谁说了 PASS、谁说了 FAIL」。文件名带 -message 后缀，不覆盖结算文本。
                  let gapNote = outcome.note;
                  if (sessionConflict) {
                    const msgFile = await saveSettlementText({
                      issueId, sessionId: childId, suffix: 'message',
                      text: `（报告来自消息通道，会话 ${childId}）\n\n${sessionConflict}`,
                    }).catch(() => null);
                    gapNote = `${gapNote}${msgFile?.ok ? ` 消息正文已留档：${msgFile.path}` : ''}`;
                  }
                  await recordReviewGap(entry.dir, issueId, {
                    kind: 'review', ...outcome.gap, note: gapNote,
                    sha: beforeGap?.review?.startedAtSha,
                    textPath: captured?.path,
                    tail: captured?.tail,
                  });
                  await upsertIssue(entry.dir, { id: issueId, reviewNote: gapNote });
                  await appendProgress(entry.dir, issueId,
                    `审校未完成（${outcome.gap?.reason ?? 'unknown'}）：${gapNote}`
                    + (captured?.path ? ` 最终文本已留档：${captured.path}` : '')).catch(() => {});
                  // #437 ③：喊人。整段容错（见 raiseVerdictGapAttention），失败不影响上面的落账。
                  await raiseVerdictGapAttention({
                    ctx, dir: entry.dir, issueId, reason: outcome.gap?.reason,
                    textPath: captured?.path, tail: captured?.tail, raise: raiseAttentionImpl,
                    note: sessionConflict ? gapNote : '',
                  });
                  // #397：回冲过却仍没拿到结论（会话被中断 / 报告没写 VERDICT）：把那条 bounce 标成未收敛，
                  // 否则它永远挂在「等第二次结算」上，事后看不出「已经试过一次」。合并闸只读不写。
                  if (pendingBounce && !pendingBounce.resolvedAt && !pendingBounce.unresolved) {
                    await upsertIssue(entry.dir, {
                      id: issueId,
                      review: { ...beforeGap.review, bounce: { ...pendingBounce, unresolved: true } },
                    }).catch(() => {});
                  }
                }
              }
              // 只有「本就在待合并区」的单回写 REVIEW：READY 还没实现、FAILED 已失败，
              // 把它们拉进待合并区都会凭空造出可合并的假象（空合并转 DONE）。
              // #429：机读契约 —— 结论与 `issue.review.verdict` 同源（`parseVerdict` 取最后一次出现）。
              // exitCode 只有 CLI 执行器的结束事件带（`lib/adapters/cli.js` 的 `end`）；in-process 会话就是 null。
              await recordSettledJob(ctx, { issueId, role: 'reviewer', report: outcome.report ?? report, failure, exitCode: info?.exitCode ?? null });
              const cur = await getIssue(entry.dir, issueId);
              // 审校时机：审出来的 `- [经验]` 行也进知识库（计划 §6.1 三时机之二）。
              // reviewer 不走 settleIssue，所以这条钩子单列在此；失败只吞不挡回写。
              if (report) {
                try {
                  await harvestAndStore(entry.dir, { text: report, issue: issueId, role: 'reviewer', folders: cur?.folders, repos: repoIdentity(cur, entry.dir), signal: signalFromIssue(cur) });
                } catch { /* 经验采集失败不影响审校回写 */ }
              }
              if (String(cur?.status ?? '').toUpperCase() === 'REVIEW') {
                await upsertIssue(entry.dir, { id: issueId, status: 'REVIEW' });
              }
            } catch { /* 审校回写失败不影响主流程，合并闸会把它挡下 */ }
            unmarkSettled(childId, issueId, entry.dir);
            // #187：清理做完再让这一轮结算**失败**。这里不能直接 throw —— 外层那只
            // `catch { /* 回写失败不打断结算链路 */ }` 是给实现者结算兜底的，会把 throw 吞掉；
            // return 一个已拒绝的 promise 绕开它，调用方接到的仍是「结算失败」。
            if (settleError) {
              // 生产调用方（宿主事件回调）不接返回值，只靠 task.catch 兜住不崩；日志是它唯一的可见出口。
              ctx.logger?.info?.(`concerto: 结算失败 —— ${settleError.message}`);
              return Promise.reject(settleError);
            }
            return;
          }
          // auditor 子会话结算：与 reviewer 同一条纪律 —— 不落 report/状态，只把审计结论
          // 回写 issue.audit（可选人工复核票；FAIL 会否掉合并，无票不影响）。审计挂了同样不落 FAIL（#200）。
          if (markOf(childId)?.role === 'auditor') {
            const outcome = resolveReviewerOutcome({ failure, stopReason: info?.stopReason, report, kind: 'audit', sessionId: childId });
            const mark = markOf(childId);
            const parent = mark?.parentId ? ctx.get?.('agents')?.get(mark.parentId) : null;
            try {
              if (outcome.verdict) {
                // 打回次数同 recordReview：盖章后 audit 只剩 verdict/by/at/note，必须提前读。
                const before = await getIssue(entry.dir, issueId).catch(() => null);
                const bounces = Math.max(0, Math.trunc(Number(before?.audit?.bounces) || 0));
                const rec = await recordAudit(entry.dir, issueId, {
                  verdict: outcome.verdict, by: childId, byRole: 'auditor', note: outcome.note, report: outcome.report,
                });
                if (rec.ok && outcome.verdict === 'FAIL') {
                  // 审计 FAIL 同样自动打回实现者（同 review 上限）：只写 auditNote 的单子
                  // 没人看，实现者拿不到「哪条判据没过」就只会再改错一遍。
                  const bounced = await bounceToImplementer({
                    dir: entry.dir, issue: before ?? { id: issueId }, issueId, bounces, parent, report, kind: 'audit',
                  });
                  // 同 review（#201）：保留上一轮的 sha 等字段，只更新 bounces。
                  const baseAudit = rec.audit ?? before?.audit ?? { verdict: 'FAIL' };
                  await upsertIssue(entry.dir, {
                    id: issueId,
                    audit: { ...baseAudit, bounces: bounced.done },
                    ...(bounced.note ? { auditNote: bounced.note } : {}),
                  });
                }
              } else {
                // 同 reviewer：没拿到结论 ≠ 否决，只留 auditGaps，不写 audit.verdict。
                await recordReviewGap(entry.dir, issueId, { kind: 'audit', ...outcome.gap, note: outcome.note });
                await upsertIssue(entry.dir, { id: issueId, auditNote: outcome.note });
                await appendProgress(entry.dir, issueId, `审计未完成（${outcome.gap?.reason ?? 'unknown'}）：${outcome.note}`).catch(() => {});
              }
              // #429：机读契约 —— 与 `issue.audit.verdict` 同源（`parseVerdict` 取最后一次出现）。
              await recordSettledJob(ctx, { issueId, role: 'auditor', report: outcome.report ?? report, failure, exitCode: info?.exitCode ?? null });
              const cur = await getIssue(entry.dir, issueId);
              if (report) {
                try {
                  await harvestAndStore(entry.dir, { text: report, issue: issueId, role: 'auditor', folders: cur?.folders, repos: repoIdentity(cur, entry.dir), signal: signalFromIssue(cur) });
                } catch { /* 经验采集失败不影响审计回写 */ }
              }
              // 同 reviewer：只把「本就在待合并区」的单保持 REVIEW。
              if (String(cur?.status ?? '').toUpperCase() === 'REVIEW') {
                await upsertIssue(entry.dir, { id: issueId, status: 'REVIEW' });
              }
            } catch { /* 审计回写失败不影响主流程，合并闸会把它挡下 */ }
            unmarkSettled(childId, issueId, entry.dir);
            return;
          }
          // 之前运行时永远没传过 changedFiles（只有 demo 传），Tab 的「改动文件」一直空。
          // 改动文件：成功时在 issue 所在 worktree 里跑 git status --porcelain 抽出来，
          let changedFiles;
          if (!failure) {
            try {
              const cur = await getIssue(entry.dir, issueId);
              const gitDir = cur?.worktree || entry.dir;
              const g = await runCommand('git status --porcelain', { cwd: gitDir, timeoutMs: 30000 });
              if (g.code === 0) changedFiles = parsePorcelain(g.stdout);
            } catch { /* 抓不到改动文件不影响结算 */ }
          }
          let settleNote = '';
          let settleRejected = false;
          let settledLabelSynced = false;
          try {
            // #371 审校整改：度量取**被结算的会话**（childId，就是本函数第一行的那个）。
            // `entry.sessionId` 是派单方（主管）的会话 id —— 登记时存进来是给会话级 GitHub 配置用的，
            // 拿它当度量对象会把主管的全程数盖到这条 worker 的报告上。两个值各归各位，别共用。
            const settledRes = await settleIssue(entry.dir, issueId, failure
              ? { ok: false, error: failure, sessionId: entry.sessionId, metricsSessionId: childId }
              : { ok: true, report, sessionId: entry.sessionId, metricsSessionId: childId, ...(Array.isArray(changedFiles) && changedFiles.length ? { changedFiles } : {}) });
            settledLabelSynced = settledRes?.statusLabelSynced === true;
            // #227：报告里的提交号两级都解析不出 ⇒ 结算被拒（status 不前移）。
            // #326 审校：写守卫拒绝（如 PARKED/TRIAGING 冻结态只认主 Agent）同样 ok:false，必须一起接住 ——
            // 生产调用方不接返回值，没人接就等于「静默拒绝」—— 日志 + 进度是它唯一的可见出口。
            if (settledRes?.ok === false) {
              settleRejected = true;
              settleNote = String(settledRes.note ?? settledRes.reason ?? `结算被拒（${settledRes.code ?? 'REFUSED'}）`);
              ctx.logger?.info?.(`concerto: #${issueId} 结算被拒 — ${settleNote}`);
              if (settleNote) await appendProgress(entry.dir, issueId, settleNote).catch(() => { /* 台账写不进去不挡链路 */ });
            } else if (settledRes?.exempted?.length) {
              // 施工单第 4 步：豁免了哪几个 token 必须回显（生产调用方不接返回值，只能落日志）。
              // #428：豁免有两种来源，与结算回执共用一份文案，别在这里另写一套说法。
              ctx.logger?.info?.(`concerto: #${issueId} 报告里${exemptedReportNote(report, settledRes.exempted)}`);
            }
          } catch (error) {
            // #149：回写失败 ≠ 结算成功。recovery 路径必须留痕，别让上游以为单子进了待合并区。
            settleNote = `⚠ 台账未落地，待写内容在 ${error?.recoveryPath || '（recovery 文件也没写出来）'}；原因：${error?.reason ?? error?.message ?? error}`;
            ctx.logger?.info?.(`concerto: #${issueId} 结算回写失败（${settleNote}）`);
            // 只在台账还能读出这一单时才补进度：盘上已被写成空壳时再写一次会把整表压成一行。
            const stillThere = await getIssue(entry.dir, issueId).catch(() => null);
            if (stillThere) await appendProgress(entry.dir, issueId, settleNote).catch(() => { /* 同一写口，补不上就算了 */ });
          }
          // GitHub 双向同步：来源是 GitHub 的 issue 结算后回写一条评论（DONE 只评论不关单，等 PR 合并再关）。
          // #429：机读契约 —— 这次派发的执行事实（结束时间、改动的文件、失败原因/结算被拒的说明）。
          // 结算被拒是**台账**的事，不改成执行失败：`status` 只认 failure。
          await recordSettledJob(ctx, {
            issueId, role: 'worker', report, failure,
            exitCode: info?.exitCode ?? null,
            artifacts: Array.isArray(changedFiles) ? changedFiles : [],
            stderrTail: settleNote,
          });
          // #227：结算被拒时报告里的幽灵 sha 还没核过，不许把它当「处理结果」发到 issue 评论（审校发现 3）。
          if (!failure && !settleRejected) {
            try {
              const settledGh = await getIssue(entry.dir, issueId);
              if (settledGh?.source === 'github' || settledGh?.githubNumber) {
                const ghCfg = await loadSessionGithub(entry.dir, entry.sessionId);
                const ghTok = await loadSessionToken(entry.dir, entry.sessionId);
                if (ghCfg?.repo) await writeBackIssueImpl({ repoRoot: entry.dir, cfg: ghCfg, issue: settledGh, close: false, token: ghTok, skipStatusLabelSync: settledLabelSynced });
              }
            } catch { /* 回写 GitHub 失败不挡结算 */ }
          }
          // 记忆写回（docs/memory-architecture.md §5/§7）：结算时只追加 JSONL 事件，不再写
          // memory.md / agents/*.md。workspace 一条 + 本会话一条；写完顺手做热冷下沉。
          // 任何一步失败只记一行日志，绝不阻断落账。
          if (!failure && report) {
            try {
              const settled = await getIssue(entry.dir, issueId);
              const sid = entry.sessionId;
              if (sid) {
                // 继承关系里旧会话已转只读：只读不写（写入会串到接手会话那份，语义上不允许）。
                const mem = await resolveMemoryRoot(entry.dir, sid).catch(() => ({ rootSessionId: sid, readonly: false }));
                if (!mem.readonly) {
                  const wsid = mem.rootSessionId || sid;
                  // 写读两侧必须同一个根：注入/查询都用主会话 cwd（工作区根），所以写入也用它。
                  // 多仓工作区里 entry.dir 可能是仓库子目录，事件落在那儿读侧就永远看不到。
                  const parentAgent = (() => {
                    const pid = markOf(childId)?.parentId;
                    return pid ? ctx.get?.('agents')?.get?.(pid) : null;
                  })();
                  const parentCwd = parentAgent?.session?.header?.cwd;
                  const memRoot = resolveMemoryRootDir(parentCwd || entry.dir);
                  if (!parentCwd) {
                    ctx.logger?.info?.('concerto: 拿不到主会话 cwd，记忆事件降级写到 issue 目录（多仓工作区可能查不到）');
                  }
                  const evRepos = repoIdentity(settled, entry.dir); // #33：优先 issue.repo，否则目录名
                  const ev = {
                    // ts 在写入前定死：workspace 与 session 两份必须同一 ts，否则 queryEvents 的
                    // 去重键（ts|issue|text）折不掉这对双写，一次结单会占掉两条 limit。
                    ts: new Date().toISOString(),
                    issue: String(issueId),
                    role: 'worker',
                    actor: childId,
                    status: String(settled?.status ?? 'REVIEW'),
                    text: oneLine(report, 220),
                    summary: oneLine(settled?.title ? `${settled.title}：${report}` : report),
                    ...(Array.isArray(changedFiles) && changedFiles.length ? { files: changedFiles } : {}),
                    ...(evRepos.length ? { repos: evRepos } : {}),
                  };
                  appendEvent(memRoot, { ev });
                  appendEvent(memRoot, { scope: 'session', sid: wsid, ev });
                  await rollEvents(memRoot);
                  // #318 写侧自动投影：结算会话的宿主日志 → 记忆块 archive（缺日志不算错；失败只告警，不阻断结算）。
                  try {
                    let proj = projectHostSessionLog(memRoot, sid);
                    if (proj?.skipped === 'NO_LOG' && wsid && wsid !== sid) proj = projectHostSessionLog(memRoot, wsid);
                  } catch (projErr) {
                    const line = `concerto: 记忆块自动投影失败（不挡结算）：${projErr?.message ?? projErr}`;
                    if (ctx.logger?.warn) ctx.logger.warn(line);
                    else ctx.logger?.info?.(line);
                  }
                  // 经验采集（#22）：模块在 #21 里还不存在，动态引入 + 静默失败。
                  // 合并顺序 #21 → #22，所以这里现在恒为死代码，等 #22 落地自动生效。
                  try {
                    const { harvestAndStore } = await import('./concerto-experience.js'); // TODO(#22): 合并后转静态 import
                    harvestAndStore(memRoot, {
                      text: report,
                      issue: String(issueId),
                      role: 'worker',
                      repos: evRepos.length ? evRepos : undefined,
                      folders: Array.isArray(settled?.folders) ? settled.folders : undefined,
                      signal: signalFromIssue(settled),
                    });
                  } catch { /* #22 未合并，跳过 */ }
                }
              }
            } catch (error) {
              ctx.logger?.info?.(`concerto: 记忆事件写入失败（不挡结算）：${error?.message ?? error}`);
            }
          }
          // 副本清理：只有失败才拆，而且脏副本不拆（cleanupWorkspace 自带这道闸）——
          // 失败恰恰是最需要留现场的场合，把实现者没提交的改动抹掉等于二次损失。
          // 成功落在 REVIEW（待合并区）——改动还在副本里、还没进主干，副本必须留着等 code_merge；
          // 真合并后由 code_merge 自己拆（转 DONE + cleanupWorkspace）。
          try {
            if (failure) {
              const settled = await getIssue(entry.dir, issueId);
              if (settled?.worktree) {
                // #220：失败结算是「最需要自愈」的场合 —— 副本目录拆掉，但分支必留（keepBranch）。
                // 以前这条路径会把 0 提交的分支一起 -D：下一次 dispatch 连「分支已存在、只是副本被拆」
                // 的依据都没了，该单再也派不出去（#219 现场：#219 的 issue-219 分支凭空消失）。
                const cleaned = await cleanupWorkspace({ issue: settled, dir: entry.dir, runCommand, keepBranch: true });
                if (cleaned?.ok === false && cleaned.code === 'WORKTREE_DIRTY') {
                  // 报告面板 FAILED 时展示 issue.error，所以把提示并进去而不是塞 note（UI 不渲染 note）
                  const prev = String(settled.error ?? '').trim();
                  await upsertIssue(entry.dir, {
                    id: String(issueId),
                    error: `${prev ? prev + '\n' : ''}副本里还有未提交改动，已保留现场：${settled.worktree}（确认不要了再手动 git worktree remove --force）`,
                  }).catch(() => {});
                }
                // 干净但分支上有未合并提交：成果在分支上，不能当"干净"拆掉（#88）。
                if (cleaned?.ok === false && cleaned.code === 'WORKTREE_UNMERGED') {
                  const prev = String(settled.error ?? '').trim();
                  await upsertIssue(entry.dir, {
                    id: String(issueId),
                    error: `${prev ? prev + '\n' : ''}副本干净但分支上还有未合并提交，已保留现场：${settled.worktree}（成果还在 issue-${issueId} 分支上；要保留走 code_op merge，确认不要了先 git branch -D issue-${issueId}——removeCopy=true 会因未合并提交拒拆）`,
                  }).catch(() => {});
                }
              }
            }
          } catch { /* 清理失败不挡结算 */ }
        } catch { /* 回写失败不打断结算链路 */ }
        unmarkSettled(childId, issueId, entry.dir);
        // #196：结算后对账一次过期登记（同进程 1 小时内不重复）。清理挂在「结算动作」上，不挂在
        // 任何一次无关写盘上 —— 过去写盘路径自己按 at 删，注册一个新会话就能删掉别人 25h 前的活写者。
        try {
          const swept = sweepSettledMarksIfDue();
          if (swept?.removed.length || swept?.kept.length) {
            ctx.logger?.info?.(`concerto: 清理过期登记：清 ${swept.removed.length} 条`
              + `${swept.removed.length ? `（${swept.removed.join('、')}）` : ''}，留 ${swept.kept.length} 条判不出死活`
              + `（依据 ${swept.basis}；留下的要人工 code_op op=unmark 才清）`);
          }
        } catch (error) {
          ctx.logger?.info?.(`concerto: 清理过期登记失败（不挡结算）：${error?.message ?? error}`);
        }
    })();
    // 旁路不等于不可观测：把 promise 交回调用方，测试等它就等于等真实落定（#198）。
    // 过去测试只能按墙钟轮询台账，全量并发时链路没失败、只是被 git 子进程与调度拖过预算 → 假红。
    // 派生一个已 catch 的副本：生产调用方不接也不会变成 unhandled rejection（Node 24 默认致命）。
    task.catch(() => { /* 结算链路自己的错误在内部已吞；这里只兜 promise 级异常 */ });
    return task;
  }

  return { handleChildEnd };
}
