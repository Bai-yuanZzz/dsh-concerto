/**
 * dsh-agent-team-autonomy — 代码工作室
 *
 * 子 Agent 团队的协调工具：issue 台账、git worktree 副本、结算回写、合并闸门、
 * 规则/记忆层、web 面板。插件自己不派子 Agent——主 Agent 用 submit 备单后
 * 自己起子会话（来源不限），`code_studio set childId` 登记后结算才会回写台账。
 *
 * 注册层 API 形状抄自 dsh-plugin-novel 的 apply()，不要凭猜测改：
 *   工具 → ctx.tools.register({ name, description, parameters, output, execute })
 * 用到的 ctx 服务必须进 inject，否则 `cannot get property "x" without inject` 会让整个 apply 失败。
 */

import { homedir } from 'node:os';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, isAbsolute, resolve as resolvePath, basename } from 'node:path';
import { repoIdentity } from './studio-repo.js';

import { unmarkChild, listMarks, markOf, markChild } from './session-roles.js';
import { createToolGate } from './studio-tool-gate.js';
import { concurrent, oneLine } from './toolkit.js';
import { createWatcher } from './watcher.js';
import { createTools } from './tools.js';
import { createRuntime } from './runtime.js';
import { installPreset } from './preset.js';
import { installWebServer } from './web-server.js';
import { DETACHED_SIGNAL, outputText, stopReasonText } from './dispatch.js';
import { runCommand } from './runner.js';
import { getIssue, upsertIssue, loadIssues, appendProgress } from './studio-store.js';
import { appendEvent, rollEvents, resolveMemoryRootDir } from './studio-memory-events.js';
import { settleIssue, cleanupWorkspace, recordReview, resolveReviewerOutcome, dispatchIssue, shouldBounceReview, recordAudit, buildBouncePrompt, bindExisting, mergeWorkspace, landMerge } from './studio-dispatch.js';
import { harvestAndStore } from './studio-experience.js';
import { signalFromIssue } from './studio-knowledge.js';
import { loadWorkspaces } from './studio-workspaces.js';
import { startHeartbeatTimer, forceHeartbeat, resolveHeartbeatMs } from './studio-heartbeat.js';
import { lettersRoot } from './studio-letters.js';
import { reconcileOrphanRuns } from './studio-reconcile.js';
import { writeBackIssue } from './studio-github.js';
import { resolveMemoryRoot } from './studio-workspace.js';
import { parsePorcelain } from './studio-pr.js';
import { promptSession } from './studio-sessions.js';
import { createScheduler } from './studio-scheduler.js';

export const name = 'code-studio';

// 子会话疑似被上下文压缩后追发的提醒（纯通用文案，与任何提示词系统无关）。
const COMPACTION_NUDGE = '（系统提醒：你的上下文刚被压缩过。请重读工作区的规则文件与任务台账，确认当前任务的约束、进度与待办没有丢失，再继续工作。）';

export const description = 'Code studio: multi-role orchestration over a repository with task ledger, write_scope and a machine gate.';

// webServer 必须声明为依赖：apply() 里一次性注册 HTTP 路由（工作室内置网页），
// 而这个服务在 apply 执行时可能还没挂上 —— 排在 inject 里，cordis 会等它就绪再跑 apply，
// 否则 ctx.get('webServer') 返回 undefined，路由整块被跳过 → 右栏 iframe 一片白（404）。
export const inject = ['tools', 'commands', 'webServer'];

// 同仓自动合并的进程内串行锁（#86 审校②）：MAX_GROUPS=2 时两个 reviewer 可能同时收尾，
// 并发跑 mergeWorkspace（副本 npm test、漂移检查、git merge）会撞 index.lock、被误判 MERGE_CONFLICT。
// ponytail: 进程内锁，同一 .coordinate 根排队；多进程/多 DSH 实例不管 —— 真要跨进程得上文件锁，
// Windows 上删不掉会留死锁，不值得，等真出现多实例部署再说。
const mergeLocks = new Map();

/** 同一 dir 上串行执行 fn；前一个没跑完，后一个排队等。导出给串行化测试直接验证队列行为。 */
export function withMergeLock(dir, fn) {
  const key = String(lettersRoot(dir) ?? dir).toLowerCase();
  const prev = mergeLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn); // 前一个失败也放行下一个（它自己已经落过 reviewNote）
  mergeLocks.set(key, next.catch(() => {}));
  return next;
}

/**
 * 审校 PASS 之后的自动合并（#86）：失败/风险闸全在 mergeWorkspace 里，人只在它失败时介入。
 *
 * 抽成导出函数是为了能被真 git 用例覆盖 —— handleChildEnd 那条路要整个宿主 ctx 才能起。
 *
 * @param {{dir:string, issueId:string, runCommand:Function, enabled?:boolean}} opts
 * @returns {Promise<{ok?:boolean, skipped?:boolean, code?:string, mergeCommit?:string, note?:string}>}
 */
export async function autoMergeAfterPass(opts = {}) {
  const { dir, issueId, runCommand, enabled = true } = opts;
  if (!enabled) return { skipped: true };
  if (!dir || !issueId) return { ok: false, code: 'NO_ISSUE' };
  return withMergeLock(dir, () => autoMergeAfterPassLocked({ dir, issueId, runCommand }));
}

async function autoMergeAfterPassLocked({ dir, issueId, runCommand }) {
  const row = await getIssue(dir, issueId);
  if (!row) return { ok: false, code: 'NO_ISSUE' };
  // 审计否决权让位（审校③）：单子要求审计（auditRequired）或有 auditor 会话还在飞时，
  // 不自动合并 —— 合并会把副本拆掉、DONE 单再收不了审计票，AUDIT_FAILED 否决权就永远触发不了。
  // 此时单子停在 REVIEW，审计票照常结算；之后由人 code_merge（或最后一张审计票收尾时它已 PASS 落闸）。
  const auditInFlight = listMarks().some(([, m]) => m?.role === 'auditor' && String(m?.label ?? '') === `issue:${issueId}`);
  if (row.auditRequired === true || auditInFlight) {
    await appendProgress(dir, issueId, auditInFlight
      ? '审校 PASS，但有审计票在飞：不自动合并，等审计票落地后人工 code_merge（AUDIT_FAILED 否决权保留）。'
      : '审校 PASS，但该单标记 auditRequired：不自动合并，等审计票落地后人工 code_merge。');
    return { skipped: true, code: 'AUDIT_PENDING' };
  }
  // agent:null 是结构性的，不靠判断：approvalIdentityOf(null) 判 unknown，
  // 自动路径永远不可能给自己 approve 高危单（人工放行只能人点）。
  const res = await mergeWorkspace({ issue: row, dir, runCommand, agent: null });
  if (res.ok) {
    // 落地序列与 code_merge 手动路径共用 landMerge 一份实现。
    // landMerge 的返回值必须进台账（审校③）：buildOnMain 跑完主干是脏的（web-dist 未 ignore），
    // 这条 note 不留痕，下一次合并的 USER_DRIFT 没人知道是怎么来的。
    const landed = await landMerge({ dir, issue: row, id: issueId, runCommand, mergeCommit: res.mergeCommit, mergedTree: res.mergedTree, branch: res.branch });
    const builtNote = String(landed?.note ?? '').trim();
    await appendProgress(dir, issueId, `审校 PASS，已自动合并（主干提交 ${String(res.mergeCommit ?? '').slice(0, 8)}）${builtNote ? `。${builtNote.split('\n')[0]}` : ''}`);
    if (!landed.ok) {
      await appendProgress(dir, issueId, `⚠ 合并已落地但善后有问题：${builtNote || landed?.note || '未知'}`);
      console.error(`[code-studio] #${issueId} 自动合并已落地，但主干构建失败：${builtNote}`);
    }
    return { ok: true, mergeCommit: res.mergeCommit, note: builtNote };
  }
  const first = String(res.reason ?? '').split('\n')[0].trim();
  // 失败原因拼进 reviewNote（审校④）：recordReview 写的绑定说明（本次 PASS 绑哪个 HEAD）必须保留，
  // 不能被自动合并的失败备注整个覆盖。APPROVAL_REQUIRED 同样只追加指引，不重试 approve。
  const why = res.code === 'APPROVAL_REQUIRED'
    ? `审校 PASS，改动落在 APPROVING 等人工放行（code_merge id=${issueId} approve=true）`
    : `审校 PASS，但自动合并未执行（${res.code}）：${first}`;
  const prevNote = String(row.reviewNote ?? '').trim();
  await upsertIssue(dir, { id: issueId, reviewNote: prevNote ? `${prevNote}\n${why}` : why });
  return { ok: false, code: res.code, note: first };
}

export function apply(ctx, rawConfig = {}) {
  const config = {
    projectsRoot: rawConfig.projectsRoot ?? 'code',
    // 进入「工作室语境」时自动建 .coordinate（打开面板/派单/写规则/开监听）。默认开，可关。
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
  };

  // -------------------------------------------------------------------------
  // 压缩守望
  // -------------------------------------------------------------------------

  // 压缩守望：dsh-compaction 摘要后子会话可能丢掉头部约定。
  // 只做低成本检测（会话日志缩水 >35%）+ 5 分钟冷却，命中就给该子会话追发一句锚点。
  const childSizes = new Map();
  const lastNudge = new Map();
  const findSessionLog = (childId) => {
    const root = join(homedir(), '.dsh', 'sessions');
    let dirs = [];
    try {
      dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return null;
    }
    for (const ws of dirs) {
      const log = join(root, ws, `session-${childId}`, 'session.v4.jsonl.zstd');
      if (existsSync(log)) return log;
    }
    return null;
  };
  const watchCompaction = () => {
    const subagents = ctx.get?.('subagents');
    const agents = ctx.get?.('agents');
    if (typeof subagents?.sendMessage !== 'function') return;
    for (const [childId, mark] of listMarks()) {
      const log = findSessionLog(childId);
      if (!log) continue;
      let size = 0;
      try {
        size = statSync(log).size;
      } catch {
        continue;
      }
      const prev = childSizes.get(childId);
      childSizes.set(childId, size);
      if (!prev || size >= prev * 0.65) continue;
      if (Date.now() - (lastNudge.get(childId) ?? 0) < 5 * 60_000) continue;
      const parent = mark?.parentId && typeof agents?.get === 'function' ? agents.get(mark.parentId) : undefined;
      if (!parent) continue;
      Promise.resolve(subagents.sendMessage(parent, childId, [{ type: 'text', text: COMPACTION_NUDGE }], { signal: DETACHED_SIGNAL }))
        .then(() => {
          lastNudge.set(childId, Date.now());
          ctx.logger?.info?.(`code-studio: 子会话 ${childId} 会话日志缩水，疑似被压缩，已追发提醒`);
        })
        .catch(() => {});
    }
  };
  const compactTimer = setInterval(watchCompaction, 20_000);
  compactTimer.unref?.();
  if (typeof ctx.effect === 'function') ctx.effect(() => () => clearInterval(compactTimer));

  // -------------------------------------------------------------------------
  // 路径解析
  // -------------------------------------------------------------------------

  function sessionCwd(exec) {
    return exec?.agent?.session?.header?.cwd;
  }

  function projectsRootDir(exec) {
    if (isAbsolute(config.projectsRoot)) return config.projectsRoot;
    const base = sessionCwd(exec) ?? process.cwd();
    return resolvePath(base, config.projectsRoot);
  }

  /** 判定一个目录是不是「代码工作区」：有 .git / .coordinate / .coordinate 就算。 */
  function isWorkDir(dir) {
    return existsSync(join(dir, '.git')) || existsSync(join(dir, '.coordinate'));
  }

  /**
   * 解析仓库目录。name 三种形态：
   * 1. 仓库名 → projectsRoot 下查找；
   * 2. 目录绝对/相对路径 → 直接用；
   * 3. 省略且会话 cwd 本身就是仓库 → 就地解析。
   */
  function workDir(nameArg, exec) {
    const root = projectsRootDir(exec);
    const cwd = sessionCwd(exec) ?? process.cwd();
    if (isWorkDir(cwd) && (!nameArg || !nameArg.trim() || nameArg.trim() === '.' || nameArg.trim() === basename(cwd))) {
      return cwd;
    }
    if (nameArg && nameArg.trim()) {
      const trimmed = nameArg.trim();
      if (isAbsolute(trimmed)) return trimmed;
      if (trimmed.includes('/') || trimmed.includes('\\')) return resolvePath(root, trimmed);
      const underRoot = join(root, trimmed);
      if (isWorkDir(underRoot)) return underRoot;
      const asCwdPath = resolvePath(cwd, trimmed);
      if (isWorkDir(asCwdPath)) return asCwdPath;
      return underRoot;
    }
    return root;
  }

  // -------------------------------------------------------------------------
  // 运行时层 —— 已搬 lib/runtime.js：子会话登记 / 执行器 / 记忆 / 中止。
  // 结算函数 handleChildEnd 留在本文件：它引用 watcher 的 GitHub 会话配置，watcher 又要本层产物。
  // -------------------------------------------------------------------------
  const {
    STUDIO_CHILDREN, trackStudioChild, makeSemanticRoute, executorFor, makeMemoryFor, cancelIssue,
  } = createRuntime({ ctx, config, onChildEnd: (end) => handleChildEnd(end) });


  // 结算：把「子会话结束一次 run」的结果落进 issues.json。
  // 入参是**中立**的结束信息（childId / lastAssistantMessage / stopReason）——
  // 谁来喂它由执行器决定：DSH 从 ctx 的 subagent/end 喂（见下），
  // CLI 执行器从进程退出喂（makeCliExecutor 的 onEnd）。结算逻辑本身不认宿主（用户 m14694）。
  /**
   * FAIL 之后把单子自动派回实现者。
   *
   * 只做一次尝试并如实返回结果；「要不要派」由纯函数 shouldBounceReview 判（demo 能覆盖），
   * 这里只负责派。副本不新开：dispatchIssue 走 reuseIfExists，实现者原地接着改。
   * @returns {Promise<{done:number, note:string}>} done = 打回次数（成功才 +1）
   */
  async function bounceToImplementer({ dir, issue, issueId, bounces, parent, report, kind = 'review' }) {
    const decision = shouldBounceReview({ bounces });
    if (!decision.bounce) return { done: bounces, note: decision.reason };
    if (!parent?.id) {
      return { done: bounces, note: `${decision.reason}失败（NO_PARENT）：找不到父会话，需人工重派实现者。` };
    }
    const prompt = buildBouncePrompt({ kind, issueId, worktree: issue?.worktree, report });
    try {
      const res = await dispatchIssue({
        dir, issue: { ...issue, id: issueId }, prompt, parent, role: 'worker', runCommand,
        executor: executorFor(parent), memoryFor: makeMemoryFor(dir, parent),
      });
      if (!res.ok) return { done: bounces, note: `${decision.reason}失败（${res.code}）：${res.reason}` };
      if (res.mode === 'create') markChild(res.childId, { role: 'worker', parentId: parent.id, label: `issue:${issueId}`, worktree: res.worktree });
      trackStudioChild(res.childId, dir, issueId, String(parent.id));
      return { done: bounces + 1, note: `已自动打回实现者（${decision.reason}）：子会话 ${res.childId}。` };
    } catch (error) {
      return { done: bounces, note: `${decision.reason}失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  function handleChildEnd(info) {
    const childId = String(info?.childId ?? info?.id ?? '');
    if (!childId) return;
    // 一个持久子会话可串行服务多个 issue，按入队顺序 FIFO 出队。旁路：不 await、失败静默。
    void (async () => {
      try {
        const entry = STUDIO_CHILDREN.get(childId);
        if (!entry) return;
        const issueId = entry.issueIds.shift();
        if (entry.issueIds.length === 0) STUDIO_CHILDREN.delete(childId);
        if (!issueId) return;
          const report = outputText(info?.lastAssistantMessage);
          const failure = stopReasonText(info?.stopReason);
          // reviewer 子会话结算：不落 report/状态（那是实现者的产物），只把审校结论回写
          // issue.review —— 合并硬闸认的就是这条。身份判断优先于 failure：reviewer 自己挂了
          // 也要落一条 FAIL，绝不能掉进实现者分支去 settleIssue（那会把单子置 FAILED）。
          if (markOf(childId)?.role === 'reviewer') {
            const outcome = resolveReviewerOutcome({ failure, report });
            const mark = markOf(childId);
            const parent = mark?.parentId ? ctx.get?.('agents')?.get(mark.parentId) : null;
            try {
              if (outcome.verdict) {
                // 打回次数必须在盖章前读：recordReview 会把 review 换成只有 verdict/by/at/note 的新对象。
                const before = await getIssue(entry.dir, issueId).catch(() => null);
                const bounces = Math.max(0, Math.trunc(Number(before?.review?.bounces) || 0));
                const rec = await recordReview(entry.dir, issueId, {
                  verdict: outcome.verdict, by: childId, byRole: 'reviewer', note: outcome.note, report: outcome.report, runCommand,
                });
                // 审校 PASS → 自动合并（#86）。这一段单独 try/catch：自动合并失败必须落 reviewNote，
                // 不许掉进外层「审校回写失败不影响主流程」被静默吞掉 —— 静默失败正是这单要消灭的东西。
                if (rec.ok && outcome.verdict === 'PASS') {
                  try {
                    await autoMergeAfterPass({ dir: entry.dir, issueId, runCommand, enabled: config.autoMerge });
                  } catch (error) {
                    const why = error instanceof Error ? error.message : String(error);
                    await appendProgress(entry.dir, issueId, `审校 PASS，但自动合并异常：${why}`).catch(() => {});
                  }
                }
                if (outcome.verdict === 'FAIL') {
                  // FAIL 不再挂在账本上等人看：自动派回实现者（上限 2 次，见 shouldBounceReview）。
                  // 失败只写 reviewNote，绝不吃掉结算流程。
                  const bounced = await bounceToImplementer({
                    dir: entry.dir, issue: before ?? { id: issueId }, issueId, bounces, parent, report,
                  });
                  await upsertIssue(entry.dir, {
                    id: issueId,
                    review: { ...(rec.review ?? { verdict: 'FAIL' }), bounces: bounced.done },
                    ...(bounced.note ? { reviewNote: bounced.note } : {}),
                  });
                  void forceHeartbeat(entry.dir); // S7 事件心跳：审校 FAIL（计划列的五类事件之一）
                }
              } else {
                // 没有 VERDICT 行：不猜结论，但也不静默 —— 台账留一条可见的备注。
                await upsertIssue(entry.dir, { id: issueId, reviewNote: outcome.note });
              }
              // 只有「本就在待合并区」的单回写 REVIEW：READY 还没实现、FAILED 已失败，
              // 把它们拉进待合并区都会凭空造出可合并的假象（空合并转 DONE）。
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
            unmarkChild(childId);
            return;
          }
          // auditor 子会话结算：与 reviewer 同一条纪律 —— 不落 report/状态，只把审计结论
          // 回写 issue.audit（可选人工复核票；FAIL 会否掉合并，无票不影响）。审计挂了同样先落 FAIL。
          if (markOf(childId)?.role === 'auditor') {
            const outcome = resolveReviewerOutcome({ failure, report, kind: 'audit' });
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
                if (outcome.verdict === 'FAIL') {
                  // 审计 FAIL 同样自动打回实现者（同 review 上限）：只写 auditNote 的单子
                  // 没人看，实现者拿不到「哪条判据没过」就只会再改错一遍。
                  const bounced = await bounceToImplementer({
                    dir: entry.dir, issue: before ?? { id: issueId }, issueId, bounces, parent, report, kind: 'audit',
                  });
                  await upsertIssue(entry.dir, {
                    id: issueId,
                    audit: { ...(rec.audit ?? { verdict: 'FAIL' }), bounces: bounced.done },
                    ...(bounced.note ? { auditNote: bounced.note } : {}),
                  });
                }
              } else {
                // 没有 VERDICT 行：不猜结论，但也不静默。
                await upsertIssue(entry.dir, { id: issueId, auditNote: outcome.note });
              }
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
            unmarkChild(childId);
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
          await settleIssue(entry.dir, issueId, failure
            ? { ok: false, error: failure }
            : { ok: true, report, ...(Array.isArray(changedFiles) && changedFiles.length ? { changedFiles } : {}) });
          // GitHub 双向同步：来源是 GitHub 的 issue 结算后回写一条评论（DONE 只评论不关单，等 PR 合并再关）。
          if (!failure) {
            try {
              const settledGh = await getIssue(entry.dir, issueId);
              if (settledGh?.source === 'github' || settledGh?.githubNumber) {
                const ghCfg = await loadSessionGithub(entry.dir, entry.sessionId);
                const ghTok = await loadSessionToken(entry.dir, entry.sessionId);
                if (ghCfg?.repo) await writeBackIssue({ repoRoot: entry.dir, cfg: ghCfg, issue: settledGh, close: false, token: ghTok });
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
                    ctx.logger?.info?.('code-studio: 拿不到主会话 cwd，记忆事件降级写到 issue 目录（多仓工作区可能查不到）');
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
                  rollEvents(memRoot);
                  // 经验采集（#22）：模块在 #21 里还不存在，动态引入 + 静默失败。
                  // 合并顺序 #21 → #22，所以这里现在恒为死代码，等 #22 落地自动生效。
                  try {
                    const { harvestAndStore } = await import('./studio-experience.js'); // TODO(#22): 合并后转静态 import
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
              ctx.logger?.info?.(`code-studio: 记忆事件写入失败（不挡结算）：${error?.message ?? error}`);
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
                const cleaned = await cleanupWorkspace({ issue: settled, dir: entry.dir, runCommand });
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
                    error: `${prev ? prev + '\n' : ''}副本干净但分支上还有未合并提交，已保留现场：${settled.worktree}（成果还在 issue-${issueId} 分支上；确认不要了再 cancel removeCopy=true）`,
                  }).catch(() => {});
                }
              }
            }
          } catch { /* 清理失败不挡结算 */ }
        } catch { /* 回写失败不打断结算链路 */ }
        unmarkChild(childId);
      })();
  }

  if (typeof ctx.on === 'function') {
    // DSH 只是执行器之一：它把 subagent/end 喂给同一个 handleChildEnd。
    ctx.on('subagent/end', (info) => handleChildEnd({ childId: info?.id, lastAssistantMessage: info?.lastAssistantMessage, stopReason: info?.stopReason }));
  }

  // -------------------------------------------------------------------------
  // 监听轮询器 / GitHub 同步 / 会话绑定 —— 已搬 lib/watcher.js（重构第②步）。
  // -------------------------------------------------------------------------
  const {
    buildIssuePrompt, rulesForRole, resolveIssueDir, listRepos, runScan,
    ensureStudio, recordSessionBinding, sessionStudioDir, loadSessionGithub,
    saveSessionGithub, loadSessionToken, runGithubSync, ensureWatcher,
    summarizeScan, formatGithubResults,
  } = createWatcher({ ctx, config, executorFor, makeMemoryFor, trackStudioChild,
    makeSemanticRoute, sessionCwd, STUDIO_CHILDREN,
    // GitHub 轮询发现新单时叫醒主管：queue 模式，不打断正在跑的轮次。
    promptText: (sid, text) => promptSession(ctx, sid, text, { mode: 'queue' }) });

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
    const roots = new Set(loadWorkspaces());
    roots.add(process.cwd());
    const dirs = [];
    for (const root of roots) {
      dirs.push(root);
      try { for (const repo of listRepos(root)) dirs.push(repo.dir); } catch { /* 扫不动就跳过 */ }
    }
    Promise.resolve()
      .then(() => reconcileOrphanRuns({ dirs }))
      .then((stats) => {
        if (!stats.revived) return;
        const who = stats.issues.map((it) => `#${it.id}`).join('、');
        ctx.logger?.info?.(`code-studio: 启动收敛 ${stats.revived} 单孤儿 RUNNING → READY：${who}`);
      })
      .catch(() => {});
  }

  // -------------------------------------------------------------------------
  // S7 心跳（issue #30）：定时产报告，落 messenger/state.json 的 heartbeats（保 20 条）。
  // 事件侧的强制心跳只在五类点上做：tools.js 的 merge 五个返回点、
  // tools.js 的 capsWarnings 非空、本文件的审校 FAIL（见 handleChildEnd）。
  // 实现者/审计的普通结算不触发——20 条环会被流水挤满。
  // -------------------------------------------------------------------------
  {
    // 去重键是 lettersRoot 归一后的根（小写比较）：loadWorkspaces 给小写路径、cwd 是原始大小写，
    // 同一 .coordinate 根会被当成两个；listRepos 命中的子仓也归一到父根。
    // 只保留祖先里真有 .coordinate 的目录 —— 否则空闲分支的 writeHeartbeatState 会在 cwd 凭空建目录。
    const heartbeatDirs = () => {
      const roots = new Map();
      const add = (dir) => {
        let root;
        try { root = resolvePath(lettersRoot(dir)); } catch { return; }
        if (!root || !existsSync(join(root, '.coordinate'))) return;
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
      ctx.logger?.warn?.(`code-studio: config.heartbeatMs=${rawConfig.heartbeatMs} 为负数，按 0 处理（定时心跳关闭）`);
    }
    const stop = startHeartbeatTimer({ dirs: heartbeatDirs, intervalMs: heartbeatMs });
    // ctx.effect 的回调立即执行、返回值是 disposer（与 lib/index.js:110 等既有用法同形）。
    if (typeof ctx.effect === 'function') ctx.effect(() => stop);
  }

  // -------------------------------------------------------------------------
  // 工具层 —— 已搬 lib/tools.js（重构第③步）。注入宿主依赖，取回工具实例与注册表。
  // -------------------------------------------------------------------------
  // scheduler 在工具层之后才建（它要 executorFor/makeMemoryFor），但 bindAssignments
  // 是延迟执行，用 getter 注入即可，不必把两段顺序倒过来。
  let scheduler;
  const {
    tools, studioTool, mergeTool, opRegistry,
  } = createTools({
    ctx, config, getScheduler: () => scheduler,
    executorFor, makeMemoryFor, trackStudioChild, makeSemanticRoute,
    STUDIO_CHILDREN, cancelIssue, workDir,
    buildIssuePrompt, rulesForRole, resolveIssueDir, listRepos,
    ensureStudio, sessionStudioDir, loadSessionGithub, loadSessionToken, saveSessionGithub,
    runScan, runGithubSync, ensureWatcher, summarizeScan, formatGithubResults,
  });
  for (const tool of tools) ctx.tools.register(concurrent(tool));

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
      dispatchIssue({ dir, issue, prompt, parent, role, runCommand, executor: executorFor(parent), memoryFor: makeMemoryFor(dir, parent) });
    // #64 接线：botAdapter.bind → dispatch.bindExisting，缺它 capabilities().bind 恒 false。
    // repoDir 由 bindAssignments 带进来（多仓，不写死会话 cwd）；父会话沿用会话标记里的值。
    dispatch.bindExisting = ({ repoDir, issueId, sessionId, label, parentId, force } = {}) =>
      bindExisting({ repoDir, issueId, sessionId, label, parentId, force, runCommand });
    scheduler = createScheduler({ ctx, dispatch });
    ctx.logger?.info?.(`code-studio: scheduler=${scheduler.kind} available=${scheduler.available()} bind=${scheduler.capabilities().bind}`);
  } catch (error) {
    ctx.logger?.info?.(`code-studio: 调度适配器初始化失败（不影响既有派单）：${error?.message ?? error}`);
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
    sessionStudioDir, saveSessionGithub });
}

// 不要在这里加 `export default`：cordis 的 unwrapExports 用 `exports.default ?? exports`，
// 一旦有 default，顶层的 inject/name/description 全部作废，apply 静默失效。
