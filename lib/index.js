/**
 * concerto — Concerto
 *
 * 子 Agent 团队的协调工具：issue 台账、git worktree 副本、结算回写、合并闸门、
 * 规则/记忆层、web 面板。插件自己不派子 Agent——主 Agent 用 submit 备单后
 * 自己起子会话（来源不限），`concerto set childId` 登记后结算才会回写台账。
 *
 * 注册层 API 形状抄自 dsh-plugin-novel 的 apply()，不要凭猜测改：
 *   工具 → ctx.tools.register({ name, description, parameters, output, execute })
 * 用到的 ctx 服务必须进 inject，否则 `cannot get property "x" without inject` 会让整个 apply 失败。
 *
 * 本文件只装（#131 重构）：入口常量 + mergeLock + autoMerge + apply 装配。
 * 路径解析 → lib/index-paths.js；压缩守望 → lib/index-compaction.js；
 * 结算（bounceToImplementer / handleChildEnd）→ lib/index-child-end.js。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { listMarks, sweepSettledMarks } from './session-roles.js';
import { createToolGate } from './concerto-tool-gate.js';
import { concurrent } from './toolkit.js';
import { createWatcher } from './watcher.js';
import { createTools } from './tools.js';
import { createRuntime } from './runtime.js';
import { installPreset } from './preset.js';
import { installWebServer } from './web-server.js';
import { runCommand } from './runner.js';
import { getIssue, upsertIssue, loadIssues, appendProgress, loadPrMode } from './concerto-store.js';
import { dispatchIssue, bindExisting, mergeWorkspace, landMerge, settleAlreadyMerged, describeLedgerFailure, normalizeMaxGroups } from './concerto-dispatch.js';
import { submitPrForIssue, prGateReceipt } from './concerto-pr-create.js';
import { loadWorkspaces } from './concerto-workspaces.js';
import { startHeartbeatTimer, resolveHeartbeatMs } from './concerto-heartbeat.js';
import { resolveWatermarkConfig } from './concerto-watermark.js';
import { lettersRoot } from './concerto-letters.js';
import { reconcileOrphanRuns } from './concerto-reconcile.js';
import { sweepStaleLiveness } from './executor.js';
import { promptSession } from './concerto-sessions.js';
import { resolveRecipient } from './concerto-projects.js';
import { createScheduler } from './concerto-scheduler.js';
import { createScheduling, describeStartup } from './concerto-scheduling.js';
import { createPaths } from './index-paths.js';
import { installCompactionWatch } from './index-compaction.js';
import { createChildEnd, outgoingVerdictText } from './index-child-end.js';
import { initForgeWatch, ensureForgeWatchesForDirs } from './concerto-forge-watch.js';

export const name = 'concerto';

export const description = 'Concerto: multi-role orchestration over a repository with task ledger, write_scope and a machine gate.';

// webServer 必须声明为依赖：apply() 里一次性注册 HTTP 路由（Concerto 内置网页），
// 而这个服务在 apply 执行时可能还没挂上 —— 排在 inject 里，cordis 会等它就绪再跑 apply，
// 否则 ctx.get('webServer') 返回 undefined，路由整块被跳过 → 右栏 iframe 一片白（404）。
export const inject = ['tools', 'commands', 'webServer'];

// 合并锁独立成模块（#137）：手动 code_merge 也要拿同一把锁，而 tools-merge 反向 import
// 本文件会成环。这里 import 后再原样 re-export，保持 index.js 的对外形状不变。
import { withMergeLock } from './concerto-merge-lock.js';
import { createHub, PATH_ARGS, assertInWorkspace } from './concerto-hub.js';
import { readSeat } from './concerto-seats.js';
import { OPS } from './ops.js';

export { withMergeLock };

/**
 * 审校 PASS 之后的自动合并（#86）：失败/风险闸全在 mergeWorkspace 里，人只在它失败时介入。
 *
 * 抽成导出函数是为了能被真 git 用例覆盖 —— handleChildEnd 那条路要整个宿主 ctx 才能起。
 *
 * @param {{dir:string, issueId:string, runCommand:Function, enabled?:boolean, sessionId?:string}} opts
 * @returns {Promise<{ok?:boolean, skipped?:boolean, code?:string, mergeCommit?:string, note?:string}>}
 */
export async function autoMergeAfterPass(opts = {}) {
  const { dir, issueId, runCommand, enabled = true, sessionId } = opts;
  if (!enabled) return { skipped: true };
  if (!dir || !issueId) return { ok: false, code: 'NO_ISSUE' };
  return withMergeLock(dir, () => autoMergeAfterPassLocked({ dir, issueId, runCommand, sessionId }));
}

async function autoMergeAfterPassLocked({ dir, issueId, runCommand, sessionId }) {
  const row = await getIssue(dir, issueId);
  if (!row) return { ok: false, code: 'NO_ISSUE' };
  // 审计否决权让位（审校③）：单子要求审计（auditRequired）或有 auditor 会话还在飞时，
  // 不自动合并 —— 合并会把副本拆掉、DONE 单再收不了审计票，AUDIT_FAILED 否决权就永远触发不了。
  // 此时单子停在 REVIEW，审计票照常结算；之后由人 code_merge（或最后一张审计票收尾时它已 PASS 落闸）。
  // #402：审校/审计结算后登记改成留档（带 settledAt）不再抹除，所以这里必须显式跳过已结算的 ——
  // 否则一张结完账的审计票会永远「在飞」，把自动合并／审计派单永久拦住。
  const auditInFlight = listMarks().some(([, m]) => m?.role === 'auditor' && !m?.settledAt
    && String(m?.label ?? '') === `issue:${issueId}`);
  if (row.auditRequired === true || auditInFlight) {
    await appendProgress(dir, issueId, auditInFlight
      ? '审校 PASS，但有审计票在飞：不自动合并，等审计票落地后人工 code_merge（AUDIT_FAILED 否决权保留）。'
      : '审校 PASS，但该单标记 auditRequired：不自动合并，等审计票落地后人工 code_merge。');
    return { skipped: true, code: 'AUDIT_PENDING' };
  }
  // agent:null 是结构性的，不靠判断：approvalIdentityOf(null) 判 unknown，
  // 自动路径永远不可能给自己 approve 高危单（人工放行只能人点）。
  const prMode = await loadPrMode(dir);
  const res = await mergeWorkspace({ issue: row, dir, runCommand, agent: null, prMode });
  if (res.ok && res.pr) {
    const opened = await submitPrForIssue({ dir, issue: row, runCommand });
    if (!opened?.ok) {
      await appendProgress(dir, issueId, `PR 模式已过闸，但提交 PR 失败（${opened?.code ?? 'UNKNOWN'}）：${opened?.reason ?? ''}；状态保持 REVIEW，副本保留。`);
      return { ok: false, code: opened?.code ?? 'PR_FAILED', note: opened?.reason };
    }
    await appendProgress(dir, issueId, `审校 PASS，PR 模式已过闸：已推送分支并创建/复用 PR ${opened.url ?? ''}，状态保持 REVIEW。`
      + `${prGateReceipt(opened.prGate).trim()}`
      + `${opened.prGateWarning ? ` ${opened.prGateWarning}` : ''}${opened.prReviewWarning ? ` ${opened.prReviewWarning}` : ''}`);
    return { ok: true, code: 'PR_OPENED', prUrl: opened.url, prBranch: opened.branch };
  }
  if (res.ok) {
    // 落地序列与 code_merge 手动路径共用 landMerge 一份实现。
    // landMerge 的返回值必须进台账（审校③）：buildOnMain 跑完主干是脏的（web-dist 未 ignore），
    // 这条 note 不留痕，下一次合并的 USER_DRIFT 没人知道是怎么来的。
    const landed = await landMerge({ dir, issue: row, id: issueId, runCommand, mergeCommit: res.mergeCommit, mergedTree: res.mergedTree, branch: res.branch, sessionId });
    // #149：台账没落地时 appendProgress 也写不进去（同一个写口），只能靠日志 + 返回值留痕。
    if (landed.ledgerFailed) {
      // #352 审校②：与 code_merge 手动路径同一份分流 —— WRITE_BUSY 可重试、没有 recovery 文件。
      const fail = describeLedgerFailure(landed);
      console.error(`[concerto] #${issueId} 自动合并已在 git 落地，但台账未落地（${fail.code}）：${fail.text}`);
      return {
        ok: false,
        code: fail.code,
        ...(fail.retryable ? { retryable: true } : { recoveryPath: fail.recoveryPath }),
        note: landed.note,
      };
    }
    const builtNote = String(landed?.note ?? '').trim();
    // #143：mergeWorkspace 的 note 里有闸放行的理由（#141：「PASS 迁移，内容等价」）。
    // 自动路径丢掉它，事后就分不清「审校绑的就是当前 sha」与「是迁移放行的」—— 理由必须进台账。
    const gateNote = String(res.note ?? '').trim();
    const gateLine = gateNote ? gateNote.split('\n')[0] : '';
    await appendProgress(dir, issueId, `审校 PASS，已自动合并（主干提交 ${String(res.mergeCommit ?? '').slice(0, 8)}）${gateLine ? `。${gateLine}` : ''}${builtNote ? `。${builtNote.split('\n')[0]}` : ''}`);
    if (!landed.ok) {
      await appendProgress(dir, issueId, `⚠ 合并已落地但善后有问题：${builtNote || landed?.note || '未知'}`);
      console.error(`[concerto] #${issueId} 自动合并已落地，但主干构建失败：${builtNote}`);
    }
    return { ok: true, mergeCommit: res.mergeCommit, note: [gateNote, builtNote].filter(Boolean).join('\n') };
  }
  // #210（审校②）：自动路径以前没接 ALREADY_MERGED —— 它落进下面的失败分支，只往 reviewNote 追加
  // 一句就结束，单子仍停在 REVIEW（重试还是 ALREADY_MERGED，DONE 永远补不上），本单要解决的
  // 「PASS 后一直挂着」在自动路径上等于没修。收尾判定与手动 code_merge 共用 settleAlreadyMerged：
  // 没有合并证据（空壳副本）时两边都不许写 DONE。
  if (res.code === 'ALREADY_MERGED') {
    const settled = await settleAlreadyMerged({ dir, issue: row, id: issueId, runCommand, res, sessionId });
    // #213：台账读不出来 ≠ 早已收尾 ≠ 没证据 —— 它是第三种终点「判不了」。以前这里没这条分支，直接
    // 落到下面那句「台账按同一落地序列收尾为 DONE」：现读为空时只是假措辞（appendProgress 对不存在的
    // 行不写盘），现读抛错而台账仍可写时会真写进一条假进度，回执还带一个 undefined 的 mergeCommit。
    // #215：这条「判不了」的唯一生产调用方（index-child-end.js）只 `await`、不接返回值，所以返回值里
    // 说什么都不会有人看见 —— 单子停在 REVIEW，事后没人能解释。不写台账（往读不出的台账写东西自相
    // 矛盾），照 :129 的形态进 stderr，宿主日志才收得到。
    if (settled.unreadable) {
      console.error(`[concerto] #${issueId} 分支内容已在主干里，但台账读不出（${settled.code ?? 'LEDGER_UNREADABLE'}）：判不了这单收过尾没有 —— 未跑落地序列、未宣布 DONE；人工核对台账后重试 code_merge id=${issueId}。`);
      return { ok: false, code: 'LEDGER_UNREADABLE', note: settled.note };
    }
    if (settled.settled) {
      // 台账早已收尾，这是空操作：不写台账、不拆副本、不跑构建。
      return { ok: true, code: 'ALREADY_MERGED', ...(settled.sha ? { mergeCommit: settled.sha } : {}) };
    }
    if (settled.noEvidence) {
      const prev = String(row.reviewNote ?? '').trim();
      await upsertIssue(dir, { id: issueId, reviewNote: prev ? `${prev}\n${settled.note}` : settled.note });
      // #210 审校⑤：终态码独立于可重试的 ALREADY_MERGED。
      return { ok: false, code: 'ALREADY_MERGED_NO_EVIDENCE', note: settled.note };
    }
    if (settled.ledgerFailed) {
      const fail = describeLedgerFailure(settled);
      console.error(`[concerto] #${issueId} 分支内容已在主干里，但台账未收尾（${fail.code}）：${fail.text}`);
      return {
        ok: false,
        code: fail.code,
        ...(fail.retryable ? { retryable: true } : { recoveryPath: fail.recoveryPath }),
        note: settled.note,
      };
    }
    const builtNote = String(settled.note ?? '').trim();
    await appendProgress(dir, issueId, `审校 PASS，分支内容已在主干里（${String(settled.sha).slice(0, 8)}），台账按同一落地序列收尾为 DONE（没有落地新提交）${builtNote ? `。${builtNote.split('\n')[0]}` : ''}`);
    if (!settled.ok) {
      await appendProgress(dir, issueId, `⚠ 合并已落地但善后有问题：${builtNote || '未知'}`);
      console.error(`[concerto] #${issueId} 分支内容已在主干里，但主干构建失败：${builtNote}`);
    }
    return { ok: settled.ok, code: 'ALREADY_MERGED', mergeCommit: settled.sha, note: builtNote };
  }
  // #161：台账要全量证据 —— reviewNote 保留首行摘要 + 尾部输出（失败行在输出**末尾**，
  // 所以尾部用 tail 保尾，不许从头 slice 把它截掉），总长控制在 ~2500；回执 note 保持一行。
  const fullReason = String(res.reason ?? '').trim();
  const first = fullReason.split('\n')[0];
  const rest = fullReason.slice(first.length).trim();
  const evidence = rest ? `\n…（中间省略）\n${rest.slice(-2000)}` : '';
  // 失败原因拼进 reviewNote（审校④）：recordReview 写的绑定说明（本次 PASS 绑哪个 HEAD）必须保留，
  // 不能被自动合并的失败备注整个覆盖。APPROVAL_REQUIRED 同样只追加指引，不重试 approve。
  const why = res.code === 'APPROVAL_REQUIRED'
    ? `审校 PASS，改动落在 APPROVING 等人工放行（code_merge id=${issueId} approve=true）`
    : `审校 PASS，但自动合并未执行（${res.code}）：${first}${evidence}`;
  const prevNote = String(row.reviewNote ?? '').trim();
  await upsertIssue(dir, { id: issueId, reviewNote: prevNote ? `${prevNote}\n${why}` : why });
  return { ok: false, code: res.code, note: first };
}

/** A3c §2.7 退避轮询档位：有 pending 工单 500ms，空队列 3s，快档满 5min 回落 3s。 */
export const SEAT_POLL_FAST_MS = 500;
export const SEAT_POLL_IDLE_MS = 3000;
export const SEAT_POLL_FAST_CAP_MS = 300000;

export function seatPollDelayMs({ pending = 0, fastSinceMs = null, nowMs = Date.now() } = {}) {
  if (!pending) return SEAT_POLL_IDLE_MS;
  if (fastSinceMs != null && nowMs - fastSinceMs >= SEAT_POLL_FAST_CAP_MS) return SEAT_POLL_IDLE_MS;
  return SEAT_POLL_FAST_MS;
}

/**
 * 扫各工作区 hub 信箱，挑出 pending / running（在飞）工单的信箱（只读，不改盘）：[{ root, hubDir, seat, tickets }]。
 * running 也要扫（§2.7「有 pending/在飞工单」）：进程崩掉留下的 running 票要靠下一轮 accept 走 hub 的
 * TTL 回收分支（lib/concerto-hub.js:994），只认 pending 的话它永远死在那。
 */
function scanPendingTicketMailboxes(dirs) {
  const out = [];
  for (const dir of dirs ?? []) {
    const root = String(dir);
    const hubDir = join(root, '.Concerto', 'hub');
    const mbDir = join(hubDir, 'mailboxes');
    if (!existsSync(mbDir)) continue;
    let files = [];
    try { files = readdirSync(mbDir); } catch { continue; }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const mb = JSON.parse(readFileSync(join(mbDir, file), 'utf8'));
        const tickets = Object.values(mb?.tickets ?? {})
          .filter((t) => (t?.status === 'pending' || t?.status === 'running') && typeof t?.requestId === 'string' && t.requestId);
        if (!tickets.length) continue;
        let seat = '';
        try { seat = decodeURIComponent(file.slice(0, -'.json'.length)); } catch { seat = ''; }
        out.push({ root, hubDir, seat, tickets });
      } catch { /* 坏信箱跳过，不让一封坏信拖垮整轮 */ }
    }
  }
  return out;
}

/** 扫各工作区 hub 信箱里 pending / running（在飞）的工单数（只读，不改盘）。 */
export function countPendingTickets(dirs) {
  return scanPendingTicketMailboxes(dirs).reduce((n, mb) => n + mb.tickets.length, 0);
}

/**
 * A3c-3 工单执行体：票上的 op 交给宿主自己的 opRegistry 真执行（只有宿主进程拿得到会话对象
 * 与宿主依赖）。覆盖 OPS 全表不是放宽 —— 能不能进由 hub 的树边闸 seatEdgeAllows 判。
 * 路径类入参在这里过 #421 白名单：hub 的 assertInWorkspace 只在 hub 自己的 op 工具面执行，
 * seat.accept 的执行体路径不经它；用同一张 PATH_ARGS 表、hub 导出的同一把尺补上（越界即拒）。
 */
export function seatExecutorsFor({ opRegistry, agent, root }) {
  const executors = Object.create(null);
  for (const op of OPS) {
    executors[op.name] = async ({ op: name, args, ticket }) => {
      const argv = { ...(args ?? {}) };
      for (const key of PATH_ARGS[name] ?? []) {
        const raw = typeof argv[key] === 'string' ? argv[key].trim() : '';
        if (!raw) continue;
        const abs = resolvePath(root, raw);
        const denied = assertInWorkspace(abs, `席位工单 ${name} 的 ${key}`, { allowed: [root], raw });
        if (denied) {
          return { ok: false, code: denied.code, reason: denied.reason, traceId: ticket?.traceId, requestId: ticket?.requestId };
        }
        argv[key] = abs;
      }
      // work 一律落回本工作区：票上的 work 不可信（越界的已在上面的白名单被拒）
      argv.work = root;
      // 设计 §2.5：目标席位执行带 requestId 的工单时不许再 randomUUID()，否则 TTL 重跑绕过 A2 台账幂等。
      const out = await opRegistry.run(name, argv, {
        dir: root, exec: { agent }, agent,
        requestId: ticket?.requestId, seatId: ticket?.toSeat, traceId: ticket?.traceId,
      });
      if (out?.ok === false) {
        return { ok: false, code: out?.data?.code ?? 'OP_FAILED', reason: String(out?.text ?? ''), traceId: ticket?.traceId, requestId: ticket?.requestId };
      }
      return {
        ok: true, phase: 'executed', traceId: ticket?.traceId, requestId: ticket?.requestId,
        data: { ok: true, text: String(out?.text ?? ''), data: out?.data ?? null },
      };
    };
  }
  return executors;
}

/**
 * A3c-3 工单消费者（§2.7 poller 的 onPending）：扫到 pending 就按「该席位在位会话」的宿主身份
 * 走 hub.seat.accept 真执行。resolveAgent 给不出会话对象时**不消费**（留 pending 下轮再试），
 * 别用伪造身份把工单判死。
 */
export function createSeatTicketConsumer({ dirs, opRegistry, resolveAgent, host = hostname(), logger } = {}) {
  let inFlight = false;
  return async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      for (const mb of scanPendingTicketMailboxes(typeof dirs === 'function' ? dirs() : dirs)) {
        const incumbent = readSeat(mb.hubDir, mb.seat)?.incumbent;
        if (!incumbent?.sessionId) continue;   // 虚位：没人接，留 pending
        if (incumbent.host !== host) continue; // 跨机不支持（§六），别在本机瞎认
        let agent = null;
        try { agent = await resolveAgent?.(incumbent.sessionId); } catch { agent = null; }
        if (!agent) continue;
        const hub = createHub({
          dir: mb.hubDir, workspaces: [mb.root], host,
          seatExecutors: seatExecutorsFor({ opRegistry, agent, root: mb.root }),
        });
        for (const ticket of mb.tickets) {
          try {
            const receipt = await hub.seat.accept({ requestId: ticket.requestId }, incumbent.sessionId);
            if (receipt?.ok === false) logger?.warn?.(`concerto: 席位工单 ${ticket.requestId} 未执行：${receipt.code ?? ''} ${receipt.reason ?? ''}`);
          } catch (error) {
            logger?.warn?.(`concerto: 席位工单 ${ticket.requestId} 执行抛出：${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    } catch (error) {
      logger?.warn?.(`concerto: 席位轮询消费出错：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      inFlight = false;
    }
  };
}

/**
 * A3c §2.7 退避轮询 poller：不做 fs.watch（跨进程/网络盘不可靠，§六），到点扫一次盘。
 * `dirs` 是工作区根列表（找 `<root>/.Concerto/hub/mailboxes`）；返回 disposer。
 */
export function startSeatPoller({ dirs, onPending = () => {}, timer = setTimeout, clearTimer = clearTimeout, now = () => Date.now() } = {}) {
  let stopped = false;
  let fastSince = null;
  let handle = null;
  const tick = () => {
    if (stopped) return;
    let pending = 0;
    try { pending = countPendingTickets(typeof dirs === 'function' ? dirs() : dirs); } catch { pending = 0; }
    const t = now();
    if (pending > 0) {
      if (fastSince == null) fastSince = t;
      try { Promise.resolve(onPending(pending)).catch(() => {}); } catch { /* 回调炸了不拖垮轮询 */ }
    } else {
      fastSince = null;
    }
    handle = timer(tick, seatPollDelayMs({ pending, fastSinceMs: fastSince, nowMs: t }));
    handle?.unref?.();
  };
  tick();
  return () => {
    stopped = true;
    if (handle) clearTimer(handle);
  };
}

export function apply(ctx, rawConfig = {}) {
  const config = {
    projectsRoot: rawConfig.projectsRoot ?? 'code',
    // 进入「Concerto 语境」时自动建 .Concerto（打开面板/派单/写规则/开监听）。默认开，可关。
    autoCreate: rawConfig.autoCreate !== false,
    // 派单执行器：不给 = DSH 子 Agent；给 {command, args?, cwdOf?} = 本机 CLI（claude / codex / 自写脚本）。
    // 两条路共用 region / issue / 副本 / 待合并区整套流程。
    executor: rawConfig.executor ?? null,
    // BotHarness 的 bot slug：bindAssignments 发现 assignment 时用；不给就问 botharness 要列表。
    botSlug: rawConfig.botSlug ?? '',
    // 审校 PASS 后自动走合并闸（#86）：失败/风险闸照旧，人只在闸失败时介入。默认开。
    autoMerge: rawConfig.autoMerge !== false,
    // 出厂纪律（assets/default-rules.json）首启迁移的总开关：true = 完全不碰用户的 rules.json。
    disableFactoryRules: rawConfig.disableFactoryRules === true,
    // #328：在飞新建实现者并发上限（活写者数）。只接受正整数，非法值回退默认 2。
    maxGroups: normalizeMaxGroups(rawConfig.maxGroups),
    // B1 会话水位（提示位，不是闸门）：warnBytes 阈值 + tokensPerMB 标定旋钮，非法值回落缺省。
    watermark: resolveWatermarkConfig(rawConfig.watermark),
    // A3c 席位轮询 poller：默认开，seatPoll=false 可关。
    seatPoll: rawConfig.seatPoll !== false,
  };

  // -------------------------------------------------------------------------
  // 压缩守望 —— 已搬 lib/index-compaction.js（重构 #131）。自带定时器与冷却表。
  // -------------------------------------------------------------------------
  // 定时器无条件建（与原实现一致），只在宿主支持 ctx.effect 时才登记清理。
  // ctx.effect 的回调立即执行、返回值才是 disposer —— 工厂必须用双箭头包一层。
  const stopCompactionWatch = installCompactionWatch({ ctx });
  if (typeof ctx.effect === 'function') ctx.effect(() => stopCompactionWatch);

  // -------------------------------------------------------------------------
  // 路径解析 —— 已搬 lib/index-paths.js（重构 #131）。config.projectsRoot 经工厂闭包。
  // -------------------------------------------------------------------------
  const { sessionCwd, projectsRootDir, isWorkDir, workDir } = createPaths(config);

  // -------------------------------------------------------------------------
  // 运行时层 —— 已搬 lib/runtime.js：子会话登记 / 执行器 / 记忆 / 中止。
  // 结算 handleChildEnd 在 lib/index-child-end.js：经 createChildEnd 注入 deps。
  // -------------------------------------------------------------------------
  const {
    CONCERTO_CHILDREN, trackConcertoChild, makeSemanticRoute, executorFor, makeMemoryFor, cancelIssue,
  } = createRuntime({ ctx, config, onChildEnd: (end) => childEnd.handleChildEnd(end) });

  // 结算层 —— lib/index-child-end.js：bounceToImplementer + handleChildEnd 原样搬出。
  const childEnd = createChildEnd({
    ctx, config, CONCERTO_CHILDREN, trackConcertoChild, executorFor, makeMemoryFor, autoMergeAfterPass,
  });

  if (typeof ctx.on === 'function') {
    // #439：审校把报告用 `send_message` 发给主管时，结算文本只剩一句「已发给你」，结论随会话蒸发
    // （#437 只覆盖了「收尾写摘要」那一种）。这里在**进程内存**里收着子会话本轮往外发过的、
    // 带 `VERDICT:` 的消息正文 —— 数据来自宿主的内存事件流 `session/event`，全程不读任何日志文件
    // （禁区：不许从会话历史 / runtime 日志 / jobs 记录里翻旧结论）。结算时取出即清空，一笔一轮。
    // ponytail: 只认 CONCERTO_CHILDREN 登记过的子会话；#397 回冲后登记已被抹掉的那类收不到，
    // 退回 #437 的老路径（落盘 + gap + 喊人），不猜。要覆盖它得先从台账回冲记录重建登记。
    const childReportText = new Map();
    ctx.on('session/event', (session, event) => {
      const sid = String(session?.id ?? '');
      if (!sid || !CONCERTO_CHILDREN.has(sid)) return;
      const text = outgoingVerdictText(event);
      if (!text) return;
      childReportText.delete(sid); // 删了再插：Map 的插入序就是时间序，末尾永远是最新一条
      childReportText.set(sid, text);
      if (childReportText.size > 64) childReportText.delete(childReportText.keys().next().value);
    });
    // DSH 只是执行器之一：它把 subagent/end 喂给同一个 handleChildEnd。
    ctx.on('subagent/end', (info) => {
      const sid = info?.id;
      const sessionText = childReportText.get(sid);
      childReportText.delete(sid);
      childEnd.handleChildEnd({ childId: sid, lastAssistantMessage: info?.lastAssistantMessage, stopReason: info?.stopReason, sessionText });
    });
  }

  // -------------------------------------------------------------------------
  // 监听轮询器 / GitHub 同步 / 会话绑定 —— 已搬 lib/watcher.js（重构第②步）。
  // -------------------------------------------------------------------------
  const {
    buildIssuePrompt, rulesForRole, resolveIssueDir, listRepos, runScan,
    ensureConcerto, recordSessionBinding, sessionConcertoDir, loadSessionGithub,
    saveSessionGithub, loadSessionToken, runGithubSync, ensureWatcher,
    summarizeScan, formatGithubResults,
  } = createWatcher({ ctx, config, executorFor, makeMemoryFor, trackConcertoChild,
    makeSemanticRoute, sessionCwd, CONCERTO_CHILDREN,
    // #282：to='director' 解析到 projects.json 登记的 directorSessionId；其它 to 原样当会话 id。
    resolveRecipient,
    // GitHub 轮询发现新单时叫醒主管：queue 模式，不打断正在跑的轮次。
    promptText: (sid, text, opts) => promptSession(ctx, sid, text, { mode: 'queue', ...opts }),
    // #492：读目标会话队列，供投递前去重（队列里已有同口令提醒就跳过）。
    // state(request, signal) 的第二个参数是宿主必填的 AbortSignal（与 promptSession 同法）。
    sessionQueue: async (sid) => {
      try {
        const controller = ctx.get?.('sessionController');
        if (typeof controller?.state !== 'function') return null;
        const state = await controller.state({ sessionId: String(sid ?? '').trim() }, new AbortController().signal);
        return Array.isArray(state?.queue) ? state.queue : null;
      } catch {
        return null;
      }
    } });

  // -------------------------------------------------------------------------
  // 工具层硬闸：`write_scope` / 一单一副本 / 主目录只读，此前只有提示词，实测挡不住。
  // 挂在 `tools/pre-execute` 上，命中就 `deny`（工具不会执行），理由回给模型。
  // -------------------------------------------------------------------------
  createToolGate({
    ctx,
    listRepos,
    loadIssues,
    repoRoots: () => {
      const roots = new Set(loadWorkspaces());
      roots.add(process.cwd());
      return [...roots];
    },
  });

  // -------------------------------------------------------------------------
  // 启动收敛：上一进程留下的 RUNNING 全是孤儿。
  // `subagent/end` 只在本进程内发得出来，进程一死那一行就永远挂 RUNNING ——
  // 在飞计数虚高，queue 串行闸与 TOO_MANY_GROUPS 从此永久拒新单，而实际没人在跑、
  // 也没人知道该派谁。本进程刚起来，子会话不可能已在跑，所以判据不靠探活；
  // 只扫「真有台账」的目录（授权工作区 + 宿主 cwd），坏台账/慢盘都只吞掉不挡启动。
  // -------------------------------------------------------------------------
  {
    const forgeWatchDirs = () => {
      const roots = new Set(loadWorkspaces());
      roots.add(process.cwd());
      const dirs = [];
      for (const root of roots) {
        dirs.push(root);
        try { for (const repo of listRepos(root)) dirs.push(repo.dir); } catch { /* 扫不动就跳过 */ }
      }
      return dirs;
    };
    // #317：可选 Forge 观测（动态 inject）；无 Forge 时回调不执行，启动不抛。
    initForgeWatch(ctx, { listDirs: forgeWatchDirs });
    const dirs = forgeWatchDirs();
    Promise.resolve().then(() => ensureForgeWatchesForDirs(dirs)).catch(() => {});
    Promise.resolve()
      .then(() => reconcileOrphanRuns({ dirs }))
      .then((stats) => {
        // #240：被台账根闸拒掉的目录要留一行 —— 吞掉就成了「从副本里跑收敛、谁也看不出它白跑了」。
        if (stats.refused?.length) {
          ctx.logger?.info?.(`concerto: 启动收敛被拒 ${stats.refused.length} 处（台账不在主工作树，未收回孤儿 RUNNING）：`
            + stats.refused.map((it) => it.dir).join('、')
            + ' —— 按回执里的 work=<主工作树> 重跑一次 code_op。');
        }
        if (!stats.revived) return;
        const who = stats.issues.map((it) => `#${it.id}`).join('、');
        ctx.logger?.info?.(`concerto: 启动收敛 ${stats.revived} 单孤儿 RUNNING → READY：${who}`);
      })
      .catch(() => {});
    // #252：心跳文件每进程一个、没人删就只增不减（本仓攒到 77 个自检留下的垃圾）。
    // 这里只清 >7 天没更新的 `live-*.json`；删错了最多让那头判活退回 UNKNOWN，不会假判活。
    try {
      const swept = sweepStaleLiveness({ dirs });
      if (swept.removed.length) {
        ctx.logger?.info?.(`concerto: 启动清理陈旧心跳 ${swept.removed.length} 个（>7 天未更新的 live-*.json）`);
      }
    } catch (error) {
      ctx.logger?.info?.(`concerto: 清理陈旧心跳失败（不挡加载）：${error?.message ?? error}`);
    }
  }

  // -------------------------------------------------------------------------
  // #196：过期登记的清理由这里显式触发 —— 写盘路径不再按 `at` 删任何东西。
  // 判死证据是结算墓碑：有墓碑 且 过了宽限期才清；判不出死活的一律留（长跑会话就是这种）。
  // 失败只记一行：清理是打扫卫生，不许挡住插件加载。
  // -------------------------------------------------------------------------
  try {
    const swept = sweepSettledMarks();
    if (swept.removed.length || swept.kept.length) {
      ctx.logger?.info?.(`concerto: 启动清理过期登记：清 ${swept.removed.length} 条`
        + `${swept.removed.length ? `（${swept.removed.join('、')}）` : ''}，留 ${swept.kept.length} 条判不出死活`
        + `（依据 ${swept.basis}；留下的要人工 code_op op=unmark 才清）`);
    }
  } catch (error) {
    ctx.logger?.info?.(`concerto: 启动清理过期登记失败（不挡加载）：${error?.message ?? error}`);
  }

  // -------------------------------------------------------------------------
  // S7 心跳（issue #30）：定时产报告，落 messenger/state.json 的 heartbeats（保 20 条）。
  // 事件侧的强制心跳只在五类点上做：tools.js 的 merge 五个返回点、
  // tools.js 的 capsWarnings 非空、index-child-end.js 的审校 FAIL（见 bounceToImplementer 结算链）。
  // 实现者/审计的普通结算不触发——20 条环会被流水挤满。
  // -------------------------------------------------------------------------
  {
    // 去重键是 lettersRoot 归一后的根（小写比较）：loadWorkspaces 保留盘上原样大小写、cwd 是另一种大小写，
    // 同一 .Concerto 根会被当成两个；listRepos 命中的子仓也归一到父根。
    // 只保留祖先里真有 .Concerto 的目录 —— 否则空闲分支的 writeHeartbeatState 会在 cwd 凭空建目录。
    const heartbeatDirs = () => {
      const roots = new Map();
      const add = (dir) => {
        let root;
        try { root = resolvePath(lettersRoot(dir)); } catch { return; }
        if (!root || !existsSync(join(root, '.Concerto'))) return;
        const key = root.toLowerCase();
        if (!roots.has(key)) roots.set(key, root);
      };
      for (const dir of loadWorkspaces()) add(dir);
      add(process.cwd());
      for (const root of [...roots.values()]) {
        try { for (const repo of listRepos(root)) add(repo.dir); } catch { /* 扫不动就跳过 */ }
      }
      return [...roots.values()];
    };
    const heartbeatMs = resolveHeartbeatMs(rawConfig.heartbeatMs);
    if (Number(rawConfig.heartbeatMs) < 0) {
      ctx.logger?.warn?.(`concerto: config.heartbeatMs=${rawConfig.heartbeatMs} 为负数，按 0 处理（定时心跳关闭）`);
    }
    const stop = startHeartbeatTimer({ dirs: heartbeatDirs, intervalMs: heartbeatMs });
    // ctx.effect 的回调立即执行、返回值是 disposer（与 lib/index.js:184 等既有用法同形）。
    if (typeof ctx.effect === 'function') ctx.effect(() => stop);
  }

  // -------------------------------------------------------------------------
  // 工具层 —— 已搬 lib/tools.js（重构第③步）。注入宿主依赖，取回工具实例与注册表。
  // -------------------------------------------------------------------------
  // scheduler 在工具层之后才建（它要 executorFor/makeMemoryFor），但 bindAssignments
  // 是延迟执行，用 getter 注入即可，不必把两段顺序倒过来。
  let scheduler;
  const {
    tools, concertoTool, mergeTool, opRegistry,
  } = createTools({
    ctx, config, getScheduler: () => scheduler,
    executorFor, makeMemoryFor, trackConcertoChild, makeSemanticRoute,
    CONCERTO_CHILDREN, cancelIssue, workDir,
    buildIssuePrompt, rulesForRole, resolveIssueDir, listRepos,
    ensureConcerto, sessionConcertoDir, loadSessionGithub, loadSessionToken, saveSessionGithub,
    runScan, runGithubSync, ensureWatcher, summarizeScan, formatGithubResults,
  });
  for (const tool of tools) ctx.tools.register(concurrent(tool));

  // -------------------------------------------------------------------------
  // A3c 席位工单 poller（§2.7）：有 pending 快档 500ms、空队列 3s、快档满 5min 回落。
  // 只读盘扫 `.Concerto/hub/mailboxes`，不做 fs.watch；onPending 真接消费体（hub.seat.accept）。
  // config.seatPoll=false 可关。
  // -------------------------------------------------------------------------
  if (config.seatPoll) {
    const seatDirs = () => {
      const roots = new Set();
      for (const dir of loadWorkspaces()) {
        try { roots.add(resolvePath(lettersRoot(dir))); } catch { /* 解析不动就跳过 */ }
      }
      roots.add(resolvePath(process.cwd()));
      return [...roots];
    };
    const consumeTickets = createSeatTicketConsumer({
      dirs: seatDirs,
      opRegistry,
      resolveAgent: async (sessionId) => {
        const controller = ctx.get?.('sessionController');
        if (typeof controller?.resolveAgent !== 'function' || !sessionId) return null;
        try {
          const res = await controller.resolveAgent(sessionId);
          return res?.agent ?? null;
        } catch { return null; }
      },
      logger: ctx.logger,
    });
    const stop = startSeatPoller({ dirs: seatDirs, onPending: consumeTickets });
    if (typeof ctx.effect === 'function') ctx.effect(() => stop);
  }

  // -------------------------------------------------------------------------
  // 调度适配器（#61）：宿主 provide 了 botharness 就走 bot 模式（assignment 出现后
  // 发现 + 绑定；spawn 由 orchestrator 的 create_assignment 负责，这里不造），
  // 否则 agent 模式 —— spawn 直接委托既有 dispatchIssue 流水线，不复制第二套。
  // 注意：botharness 不进 inject（它可能不存在，声明依赖会让插件挂起），
  // 所以探测包 try/catch。
  // -------------------------------------------------------------------------
  try {
    // kind 不在此刻定档：适配器每次调用现探 ctx.get('botharness')，服务后到也能切到 bot。
    const dispatch = ({ dir, issue, prompt, parent, role = 'worker' }) =>
      dispatchIssue({ dir, issue, prompt, parent, role, runCommand, executor: executorFor(parent), memoryFor: makeMemoryFor(dir, parent), maxGroups: config.maxGroups, trackConcertoChild });
    // #64 接线：botAdapter.bind → dispatch.bindExisting，缺它 capabilities().bind 恒 false。
    // repoDir 由 bindAssignments 带进来（多仓，不写死会话 cwd）；父会话沿用会话标记里的值。
    dispatch.bindExisting = ({ repoDir, issueId, sessionId, label, parentId, force } = {}) =>
      bindExisting({ repoDir, issueId, sessionId, label, parentId, force, runCommand });
    // #269：外面再包一层归一（lib/concerto-scheduling.js）——discover 抛错要能和「没有作业」
    // 分开报，否则服务炸了会被读成 0 条。「这单要动什么」的形状统一由包装决定。
    scheduler = createScheduling({ scheduler: createScheduler({ ctx, dispatch }) });
    // 启动日志的措辞归包装层（#272）：available() 现在不抛，探测故障以 AVAILABLE_FAILED /
    // CAPABILITIES_FAILED 出现在这一行，不再掉进下面 catch 被记成「初始化失败」。
    // 这一行由 describeStartup() 保证不抛（available/capabilities 都归一）；改动须同步
    // test/scheduling.test.mjs 的「#272 ctx.get 抛错时 available() 不抛」用例，否则闸失守而测试全绿。
    ctx.logger?.info?.(describeStartup(scheduler));
  } catch (error) {
    ctx.logger?.info?.(`concerto: 调度适配器初始化失败（不影响既有派单）：${error?.message ?? error}`);
  }

  // -------------------------------------------------------------------------
  // 注入层 —— lib/preset.js：工作区记忆读回 + 副本纪律两段系统提示（不注册主 Agent 预设）。
  // -------------------------------------------------------------------------
  installPreset({ ctx });

  // -------------------------------------------------------------------------
  // Web 层 —— 已搬 lib/web-server.js（重构第⑥步）：intake 收件 + 右栏三条路由。
  // -------------------------------------------------------------------------
  installWebServer({ ctx, projectsRootDir, isWorkDir, sessionCwd, opRegistry, config, listRepos,
    runScan, runGithubSync, ensureWatcher, summarizeScan, formatGithubResults,
    sessionConcertoDir, saveSessionGithub });
}

// 不要在这里加 `export default`：cordis 的 unwrapExports 用 `exports.default ?? exports`，
// 一旦有 default，顶层的 inject/name/description 全部作废，apply 静默失效。
