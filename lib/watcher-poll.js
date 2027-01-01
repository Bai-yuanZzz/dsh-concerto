// lib/watcher-poll.js — 监听轮询器：每工作区（按 cwd 目录键）一条。按 <repo>/.Concerto/watch.json 的
// intervalMs 扫收件目录，逐条派单；派成功/重复即归档，被拒留到下一轮重试。
// 开关与间隔都存 watch.json，天然按工作区隔离，不搞全局仓库清单。
// ponytail: 轮询而非 fs.watch（跨平台稳、可单测）；watching 频率高或想秒级响应时再换 fs.watch。
import { scanInbox, loadWatch } from './concerto-watch.js';
import { loadIssues } from './concerto-store.js';
import { dispatchIssue } from './concerto-dispatch.js';
import { runCommand } from './runner.js';
import { sessionIdOf } from './concerto-workspace.js';
import { runDependsWake } from './concerto-depends-wake.js';
import { canonicalWorkspace } from './watcher-remote.js';
import { loadSessionGithub } from './watcher-session.js';
import { buildIssuePrompt, rulesForRole, resolveIssueDir } from './watcher-prompt.js';
import { LETTER_WAKE_TEXT, groupByTo, scanMailbox } from './letter-mailbox.js';
import { ATTENTION_WINDOW_MS, attentionDir, attentionWakeText, markDelivered, pendingAttention, recordDeliverFailure } from './concerto-attention.js';

// #492：两个 watcher entry（同一 director）的 tick 并发读到同一批 pending 时，后到的那轮让位，
// 避免两边都还没入队时各投一次。跨进程/已入队由 deliver 的队列检测挡住。
// ponytail: 仅进程内互斥；多进程仍需依赖 sessionQueue 钩子。
const INFLIGHT_ATTENTION = new Set();

/** 从 message content（JsonValue[] 或字符串）抽文本，供队列去重比对。 */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') parts.push(part);
    else if (part && typeof part === 'object' && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('\n');
}

/** 目标会话 queue 里是否已有一条 queued 项与本次待投文本相同（#492）。 */
function queueHasText(queue, text) {
  const want = String(text ?? '').trim();
  if (!Array.isArray(queue) || !want) return false;
  return queue.some((item) => {
    if (!item || typeof item !== 'object') return false;
    if (item.placement !== undefined && item.placement !== 'queued') return false;
    return (contentText(item.content) || String(item.text ?? '')).trim() === want;
  });
}

/**
 * #469：监听「在这个工作区 + 这个会话」上转不转 —— ensureWatcher 照它起 tick，forge-watch 的注意力闸照它判
 * 同一个问题（同一函数、同一组参数）。GitHub 源按会话存（<ws>/.Concerto/sessions/<sid>/github.json）：
 * sid 必须传下去，漏传只读得到工作区级 github.json，会话绑的源会被当成「没人在听」（审校中危）。
 * @param {string} dir
 * @param {{id?:string}} parent 会话
 * @param {{loadWatch?:Function, loadSessionGithub?:Function}} [deps] 注入（单测用；不传用真实现）
 * @returns {Promise<boolean>}
 */
export async function watcherListens(dir, parent, deps) {
  if (!parent?.id) return false;
  if ((await (deps?.loadWatch ?? loadWatch)(dir))?.enabled) return true;
  const gh = await (deps?.loadSessionGithub ?? loadSessionGithub)(dir, parent);
  return Boolean(gh?.enabled);
}

export function createPoller(deps) {
  // deps = { env, ensureConcerto, runGithubSync }
  const { env } = deps;
  const { ctx, executorFor, makeMemoryFor, trackConcertoChild, makeSemanticRoute } = env;
  const { ensureConcerto } = deps;
  // #281：to 在本层是不透明字符串，「它对应哪个会话」由可替换钩子决定（#282 接 projects.json）。
  // 缺省恒等：to 原样当 session id；解析不出的情形退回 parent，行为与 #281 一致。
  const resolveTarget = env.resolveRecipient ?? ((to) => to);

  const WATCHERS = new Map(); // dirKey -> { dir, parent, timer, busy, intervalMs }

  async function runScan(dir, parent, cfg) {
    const subagents = ctx.get?.('subagents');
    if (typeof subagents?.startActivation !== 'function') return [];
    await ensureConcerto(dir, parent);
    const role = 'implementer';
    const semanticRoute = await makeSemanticRoute(dir);
    return scanInbox({
      repoRoot: dir,
      cfg,
      listIssues: async () => (await loadIssues(dir)).issues,
      dispatchIssueFn: (issue) => {
        const targetDir = resolveIssueDir(dir, issue);
        const role2 = role;
        return dispatchIssue({
          dir: targetDir, issue, prompt: buildIssuePrompt(issue, targetDir, { logger: ctx.logger }),
          parent, executor: executorFor(parent),
          runCommand,
          maxGroups: env.config?.maxGroups,
          promptPrefix: rulesForRole(targetDir, role2, issue), semanticRoute,
          memoryFor: makeMemoryFor(targetDir, parent),
          // #154：失败回执带 childId 时由 dispatchIssue 的失败出口登记（收件派单失败也别留无人认领会话）。
          trackConcertoChild,
        });
      },
      onDispatched: (issue, outcome) => { trackConcertoChild(outcome?.childId, resolveIssueDir(dir, issue), issue.id, sessionIdOf(parent)); },
    });
  }

  /** 依配置重装轮询表。只要「本地收件」或「GitHub」任一开着就转；都不开或拿不到父 → 停机。
   * GitHub 源按会话隔离，所以轮询器 key 是 dir::sid，每个会话各转各的。 */
  async function ensureWatcher(dir, parent, _cfg) {
    const key = canonicalWorkspace(dir) + '::' + (sessionIdOf(parent) || 'nosid');
    const existing = WATCHERS.get(key);
    if (existing?.timer !== undefined) clearInterval(existing.timer);
    const watch = await loadWatch(dir);
    const gh = await loadSessionGithub(dir, parent);
    // 判定只有一处：与 forge-watch 的注意力闸共用 watcherListens（#469 审校）。
    if (!(await watcherListens(dir, parent))) { WATCHERS.delete(key); return; }
    // 轮询节拍取两者里较快的那档（各自另有 intervalMs 决定实际频率）。
    const intervals = [watch?.enabled ? watch.intervalMs : Infinity, gh?.enabled ? gh.intervalMs : Infinity].filter(Number.isFinite);
    const tickMs = Math.max(10000, Math.min(...intervals));
    const entry = { dir, parent, timer: undefined, busy: false, intervalMs: tickMs, ghLast: 0, ghBackoffUntil: 0, letterBackoffUntil: 0, letterWakeSent: new Set(), attentionLowAt: 0, attentionBackoffUntil: 0 };
    const tick = async () => {
      if (entry.busy) return;
      entry.busy = true;
      try {
        const liveWatch = await loadWatch(dir);
        if (liveWatch?.enabled) await runScan(dir, entry.parent, liveWatch);
        const liveGh = await loadSessionGithub(dir, entry.parent);
        if (liveGh?.enabled && Date.now() - entry.ghLast >= liveGh.intervalMs && Date.now() >= entry.ghBackoffUntil) {
          entry.ghLast = Date.now();
          const result = await deps.runGithubSync(dir, entry.parent, liveGh);
          entry.ghBackoffUntil = Date.now() + Math.max(0, Number(result?.retryAfterMs) || 0);
          // GitHub 提了 issue 却没人看，等于白提：新导入的单直接叫醒主管（不打断在跑的轮次）。
          await wakeOnNewIssues(entry.parent, result, dir);
        }
        // #285：唤醒只认「未读周期的开始」——按 to 分组，未提醒过的组才投；成功的组记进
        // letterWakeSent，该组 pending 清空时复位（读完信），同一周期 N 轮 tick 只叫一次。
        const groups = groupByTo(scanMailbox(dir).letters);
        for (const to of entry.letterWakeSent) {
          if (!groups.get(to)?.length) entry.letterWakeSent.delete(to);
        }
        // #282：投递失败时信必须留在 inbox 等下一轮补投，故不归档、只按 ghBackoffUntil 同形状退避。
        if (Date.now() >= entry.letterBackoffUntil) {
          const pending = new Map([...groups].filter(([to, rows]) => rows?.length && !entry.letterWakeSent.has(to)));
          const results = await wakeOnLetters(entry.parent, pending, dir);
          const failed = [...results.values()].some((r) => r?.ok === false || r?.error);
          for (const [to, r] of results) {
            if (r && r.ok !== false && !r.error) entry.letterWakeSent.add(to);
          }
          entry.letterBackoffUntil = failed ? Date.now() + Math.max(tickMs, 30000) : 0;
        }
        // #431：依赖唤醒也归 tick 管 —— 前置可能由远端 PR 合入（本地没人调结算），tick 是唯一会照面的地方。
        // 自己包一层 try：唤醒失败不该把这一轮的轮询整体打断。
        try { await runDependsWake(dir); } catch { /* 唤醒失败下一轮重算 */ }
        // #436：注意力通道。这一层是「没人开口也照样动」的那声 —— 事件没喊出去就留 pending，
        // 下次任意会话起来时由 lib/preset.js 的注入兜底，所以这里喊不动也不重试风暴。
        try { await dispatchAttention(dir, entry.parent, entry); } catch { /* 事件留 pending */ }
      } catch { /* 单次失败不打断轮询 */ }
      entry.busy = false;
    };
    entry.timer = setInterval(tick, tickMs);
    entry.timer.unref?.();
    WATCHERS.set(key, entry);
  }

  /** 叫醒主管的那一句话：新导入的 GitHub 单还停在 READY，需要人决定开不开工。 */
  function ghWakeText(created) {
    const lines = created.map((it) => `- #${it.githubNumber} ${it.title || '(无标题)'} → 本地单 #${it.id}`);
    return [
      'GitHub 有新 issue 同步进来（台账里是 READY，还没有人动手）：',
      ...lines,
      '要开工：code_op {op:"dispatch", id:"<单号>"}。不打算处理就忽略本条。',
    ].join('\n');
  }

  /** 与 GitHub 唤醒共用一条投递路径：sid 优先由 to 经 resolveTarget 解析。
   * #469：三种失败出口（无 promptText / 解析不出 sid / promptText 抛错或返回失败）不再吞成 null ——
   * 落一条 deliver-failures.jsonl 留痕并返回 { ok:false, error }，调用方必须处理。
   * @param {object} parent
   * @param {string} text
   * @param {string} [to] 收件人；缺省/未解析出会话时退回 sessionIdOf(parent)。
   * @param {string} [requestId]
   * @param {string} [dir] 失败留痕落盘的工作区（缺省不落盘，只返回失败）
   */
  async function deliver(parent, text, to, requestId, dir) {
    const key = String(to ?? '').trim() || 'director';
    const fail = (reason, sid = '') => {
      recordDeliverFailure(dir, { sid, to: key, requestId, reason });
      return { ok: false, error: reason };
    };
    if (typeof env.promptText !== 'function') return fail('宿主不支持 promptText：没有会话投递能力');
    let sid = '';
    try {
      sid = await resolveTarget(key, env.resolveRecipientOpts);
    } catch (error) {
      return fail(`解析接收会话失败：${error instanceof Error ? error.message : String(error)}`);
    }
    // 恒等钩子把 'director' 原样吐回，或钩子拿不到登记值（''）：退回 parent，行为与 #281 一致。
    if (!sid || String(sid).trim() === 'director') sid = sessionIdOf(parent);
    if (!sid) return fail('解析不出接收会话 sid（to 未登记且 parent 无会话 id）');
    // #492：目标会话队列里已有同文本提醒 → 跳过本次投递（不调 promptText、不 markDelivered）。
    // 钩子缺失 / queue 为 null / 读失败都保持旧行为（不因检测失败吞提醒）。
    if (typeof env.sessionQueue === 'function') {
      let queue = null;
      try { queue = await env.sessionQueue(String(sid).trim()); } catch { queue = null; }
      if (queueHasText(queue, text)) return { ok: true, skipped: true, reason: 'queue-duplicate' };
    }
    // 固定唤醒文本若不带唯一 requestId，宿主按 requestId 去重会吞掉后续批次的唤醒（#345 审校）。
    const opts = requestId ? { requestId } : undefined;
    let res;
    try {
      res = await env.promptText(String(sid).trim(), text, opts);
    } catch (error) {
      return fail(`promptText 抛错：${error instanceof Error ? error.message : String(error)}`, String(sid).trim());
    }
    if (res && typeof res === 'object' && (res.ok === false || res.error)) {
      // 三个失败出口同一个形状 { ok:false, error }（#469 审校）；error 沿用宿主的原文，别包壳。
      const why = String(res.error ?? 'unknown');
      recordDeliverFailure(dir, { sid: String(sid).trim(), to: key, requestId, reason: `投递返回失败：${why}` });
      return { ok: false, error: why };
    }
    return res;
  }

  /** 轮询发现新单时通知主管本人（不是派单）：投递失败只留痕+回 { ok:false }，不打断轮询。 */
  async function wakeOnNewIssues(parent, result, dir) {
    if (!result?.created?.length) return null;
    return deliver(parent, ghWakeText(result.created), undefined, undefined, dir);
  }

  /** #285/#286 唤醒文本固定一句：只报「来信」+ 方括号来源前缀（面板名），不带封数/逐封明细，不含回应要求或指令。
   * 收件人读得回自己的信靠 `code_letter inbox` 的读侧缺省（自己的会话 id），不靠这段文案。 */
  function letterWakeText(letters) {
    return LETTER_WAKE_TEXT;
  }

  /** 按 to 分组叫醒未提醒的组；分组投递保证别组正文不外泄。
   * @returns {Promise<Map<string, object|null>>} to -> deliver 原样回传的投递结果（含 ok / error）。 */
  async function wakeOnLetters(parent, letters, dir) {
    const groups = letters instanceof Map ? letters : groupByTo(letters);
    const sent = new Map();
    for (const [to, rows] of groups) {
      if (!rows?.length) continue;
      sent.set(to, await deliver(parent, letterWakeText(rows), to, `letter:${rows.map((row) => row.id).sort().join(',')}`, dir));
    }
    return sent;
  }

  /** #436：把 pending 的注意力事件喊出去 —— **一个 tick 最多喊一次**：high 优先，没 high 才轮到低频摘要。
   * 投递失败只留 pending（不 markDelivered），并按 tickMs 退避；兜底交给注入层，不在这里硬试。
   * @returns {Promise<object[]|null>} 这一轮真喊出去的事件（没喊就 null）
   */
  async function dispatchAttention(dir, parent, entry) {
    const pending = pendingAttention(dir);
    if (!pending.length) return null;
    if (Date.now() < entry.attentionBackoffUntil) return null;
    const high = pending.filter((row) => row.severity === 'high');
    // 低频摘要用同一个静默窗口节流：10 分钟内只攒一次（窗口值只有一处，见 ATTENTION_WINDOW_MS）。
    const due = high.length ? high : (Date.now() - entry.attentionLowAt >= ATTENTION_WINDOW_MS ? pending : []);
    if (!due.length) return null;
    const batchKey = due.map((row) => row.id).sort().join(',');
    const inflightKey = `${attentionDir(dir)}|${batchKey}`;
    if (INFLIGHT_ATTENTION.has(inflightKey)) return null;
    INFLIGHT_ATTENTION.add(inflightKey);
    try {
      const sent = await deliver(parent, attentionWakeText(due), 'director', `attention:${batchKey}`, dir);
      if (sent?.skipped) return null; // 队列里已有同口令：不重复投，事件留 pending
      if (!sent || sent.ok === false || sent.error) {
        entry.attentionBackoffUntil = Date.now() + Math.max(entry.intervalMs, 30000);
        return null;
      }
      entry.attentionBackoffUntil = 0;
      if (!high.length) entry.attentionLowAt = Date.now();
      markDelivered(due.map((row) => row.id), dir);
      return due;
    } finally {
      INFLIGHT_ATTENTION.delete(inflightKey);
    }
  }

  return { WATCHERS, runScan, ensureWatcher, ghWakeText, letterWakeText, wakeOnNewIssues, wakeOnLetters };
}
