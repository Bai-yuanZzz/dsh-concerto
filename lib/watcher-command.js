// lib/watcher-command.js — /concerto-watch 命令：on/off/init/scan/interval/github/token/pr/cancel/inherit/unlink；/concerto-mode 协作模式开关。
import { join, resolve, isAbsolute } from 'node:path';
import { statSync } from 'node:fs';
import { saveWatch, loadWatch, inboxDir, normalizeWatch } from './concerto-watch.js';
import { parseRepoSlug, saveGithubTo, writeBackIssue } from './concerto-github.js';
import { loadIssues, getIssue, isClosed, loadPrMode, savePrMode } from './concerto-store.js';
import { settleIssue, cleanupWorkspace } from './concerto-dispatch.js';
import { ensureWorkspaceDir, linkInherit, unlinkInherit, sessionIdOf } from './concerto-workspace.js';
import { createPr, resolvePrDir, persistPrIdentity, clearCleanedWorkspace } from './concerto-pr.js';
import { runCommand } from './runner.js';
import { syncPrReviewAfterPr } from './concerto-pr-review.js';
import { ungatedPrNote } from './concerto-pr-create.js';
import { sessionConcertoDir, loadSessionGithub, saveSessionGithub, loadSessionToken } from './watcher-session.js';
import { summarizeScan, formatGithubResults } from './watcher-prompt.js';
import { isAuthorizedWorkspaceOrChild } from './concerto-workspaces.js';
import { reviewIdentityOf } from './concerto-review-identity.js';
import { isFrozenStatus } from './concerto-state.js';

/** deps = { config, ensureConcerto, ensureWatcher, recordSessionBinding, runScan, runGithubSync }。
 * env 提供 ctx / sessionCwd / executorFor / CONCERTO_CHILDREN。 */
export function registerWatchCommand(env, deps) {
  const { ctx, config, sessionCwd, executorFor, CONCERTO_CHILDREN } = env;
  const { ensureConcerto, ensureWatcher, recordSessionBinding, runScan, runGithubSync } = deps;
  if (typeof ctx.commands?.register !== 'function') return undefined;
  const disposeCommand = ctx.commands.register({
    definitionId: 'concerto-watch',
    name: 'concerto-watch',
    description: 'Concerto 监听：on 全开 / off 全关 / init 建 .Concerto 骨架 / scan 立即扫（本地收件+GitHub）/ interval <ms> 本地间隔 / '
      + 'github <owner/repo> 绑 GitHub 源（仅本会话）/ github off / token <token>（仅本会话）/ pr <issueId> 用 gh 建 PR / cancel <issueId> 中止正在跑的子会话 / '
      + 'inherit <newSid> [fromSid] 让新会话继承旧会话记忆与绑定（不复制文件）/ 无参看状态。',
    input: { hint: 'on | off | init | scan | interval <ms> | github <owner/repo> | github off | token <t> | pr <issueId> | cancel <issueId> | inherit <newSid> [fromSid]' },
    recordInput: false,
    handler: async ({ agent, rawInput }) => {
      const dir = sessionCwd({ agent });
      if (!dir) return { kind: 'error', text: '拿不到当前工作区目录。' };
      const args = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean);
      const sub = (args[0] ?? '').toLowerCase();
      if (sub === 'on') {
        const cfg = await saveWatch(dir, { enabled: true });
        await ensureConcerto(dir, agent);
        await ensureWatcher(dir, agent);
        return { kind: 'success', text: `本地监听已开：每 ${Math.round(cfg.intervalMs / 1000)}s 扫 ${inboxDir(dir, cfg)}。` };
      }
      if (sub === 'init') {
        // 打开 Concerto页时调：只建 .Concerto 骨架 + 登记会话，不改变监听状态。
        if (!config.autoCreate) return { kind: 'success', text: '自动建 .Concerto 已关闭（autoCreate=false）。' };
        await ensureConcerto(dir, agent);
        return { kind: 'success', text: `.Concerto 已就绪（${join(dir, '.Concerto')}）。` };
      }
      if (sub === 'off') {
        await saveWatch(dir, { enabled: false });
        await saveSessionGithub(dir, agent, { enabled: false });
        await recordSessionBinding(dir, agent, { enabled: false });
        await ensureWatcher(dir, agent);
        return { kind: 'success', text: '监听已全关（本地收件 + GitHub）。' };
      }
      if (sub === 'interval') {
        const cfg = await saveWatch(dir, { intervalMs: Number(args[1]) });
        await ensureWatcher(dir, agent);
        return { kind: 'success', text: `本地轮询间隔已设为 ${Math.round(cfg.intervalMs / 1000)}s${cfg.enabled ? '' : '（本地监听当前关着）'}。` };
      }
      if (sub === 'github') {
        const target = (args[1] ?? '').toLowerCase();
        if (target === 'off') {
          await saveSessionGithub(dir, agent, { enabled: false });
          await recordSessionBinding(dir, agent, { enabled: false });
          await ensureWatcher(dir, agent);
          return { kind: 'success', text: 'GitHub 源已关。' };
        }
        const slug = parseRepoSlug(args[1] ?? '');
        if (!slug) return { kind: 'error', text: '用法：/concerto-watch github owner/repo（或完整 GitHub URL）。' };
        const cfg = await saveSessionGithub(dir, agent, { repo: slug.slug, enabled: true });
        await recordSessionBinding(dir, agent, cfg);
        await ensureWatcher(dir, agent);
        return { kind: 'success', text: `GitHub 源已开（仅本会话）：${cfg.repo}，每 ${Math.round(cfg.intervalMs / 1000)}s 拉 open issues${cfg.hasToken ? '' : '（未存 PAT，私有仓库或高额度请 /concerto-watch token <pat>）'}。` };
      }
      if (sub === 'token') {
        const raw = String(args.slice(1).join(' ') ?? '').trim();
        if (raw.toLowerCase() === 'off' || raw.toLowerCase() === 'clear') {
          const sdir = await sessionConcertoDir(dir, agent);
          const cfg = await saveGithubTo(sdir, { token: '' });
          return { kind: 'success', text: `已清除本会话 GitHub PAT（${cfg.repo || '尚未绑定仓库'}）。` };
        }
        if (!raw) return { kind: 'error', text: '用法：/concerto-watch token <pat>，或 token off 清除。' };
        const sdir = await sessionConcertoDir(dir, agent);
        const cfg = await saveGithubTo(sdir, { token: raw });
        return { kind: 'success', text: `已存本会话 GitHub PAT（${cfg.repo || '尚未绑定仓库'}）。它单独存 .Concerto/sessions/<sid>/github-token，不进版本库。` };
      }
      if (sub === 'cancel' || sub === 'stop') {
        const id = String(args[1] ?? '').trim();
        if (!id) return { kind: 'error', text: '用法：/concerto-watch cancel <issueId>（中止该 issue 正在跑的子会话）。' };
        // 找到这条 issue 挂的持久子会话 childId（从 issues.json 读，比 CONCERTO_CHILDREN 更稳）
        const cur = await getIssue(dir, id);
        // #258 审校：已结束的单（DONE/FAILED/mergeCommit 在册）不再走结算 —— 那里理由被 reasonLocked 保住、
        // 状态不动，回执却会说「已中止」，与现实相反。与 code_op cancel 同口径直接拒（设计 §2），不改状态。
        if (isClosed(cur)) {
          const why = String(cur.closedReason ?? '').trim() || String(cur.status ?? '').trim().toLowerCase();
          return {
            kind: 'error',
            text: `issue #${id} 已结束（${String(cur.status ?? '').trim()}${why ? ` / ${why}` : ''}），中止不改终态。`
              + `要重新开工先 \`code_op set id=${id} status=READY\`。`,
          };
        }
        // #326：PARKED/TRIAGING 是冻结态，状态出边只认主 Agent（与 set/code_op cancel 同一条闸）。
        const frozen = isFrozenStatus(cur?.status);
        if (frozen && reviewIdentityOf(agent).role !== 'main') {
          return {
            kind: 'error',
            text: `issue #${id} 处于 ${String(cur.status).trim()}（冻结态），状态出边只认主 Agent（根会话），本次没有中止；`
              + `改由主 Agent 执行 \`code_op cancel id=${id}\`。`,
          };
        }
        const childId = cur?.childId;
        if (!childId) return { kind: 'error', text: `issue #${id} 没有关联的子会话（可能还没派单或已结算）。` };
        let interrupted = false;
        try {
          const ex = executorFor(agent);
          if (typeof ex?.stop === 'function') {
            ex.stop(childId);
            interrupted = true;
          }
        } catch { /* 中断失败也按关单落 DONE + abandoned（#256），别让状态卡在 RUNNING */ }
        // #256：中止 = 关单（DONE + closedReason:'abandoned'），与 code_op cancel 同口径；
        // 不再把「人工中止」写进 FAILED 的 error。
        const settled = await settleIssue(dir, id, {
          ok: true,
          closedReason: 'abandoned',
          closedBy: sessionIdOf(agent) || String(agent?.name ?? '').trim() || 'unknown',
          reason: '人工中止',
          sessionId: sessionIdOf(agent),
          agent,
        }).catch((error) => ({ ok: false, code: String(error?.code ?? 'SETTLE_FAILED'), note: String(error?.message ?? error) }));
        // #326 审校：结算没落账时不许照写「已中止」，也不动 FIFO（真正结束时还能再结算一次）。
        if (settled?.ok === false) {
          return {
            kind: 'error',
            text: `issue #${id} 没有中止：结算未落账（${settled.code ?? 'SETTLE_FAILED'}）。`
              + `${settled.note ? `${settled.note}；` : ''}台账状态未改。`,
          };
        }
        // 从 FIFO 队列里摘掉这条，避免真正结束时再重复结算
        const q = CONCERTO_CHILDREN.get(childId);
        if (q) {
          const idx = q.issueIds.indexOf(String(id));
          if (idx >= 0) q.issueIds.splice(idx, 1);
          if (q.issueIds.length === 0) CONCERTO_CHILDREN.delete(childId);
        }
        return { kind: 'success', text: `已中止 issue #${id}${interrupted ? '' : '（子会话中断服务不可用，已关单）'}。` };
      }
      if (sub === 'pr') {
        const id = String(args[1] ?? '').trim();
        if (!id) return { kind: 'error', text: '用法：/concerto-watch pr <issueId>（用本机 gh 建 PR，需先 gh auth login）。' };
        const { issues } = await loadIssues(dir);
        const issue = (Array.isArray(issues) ? issues : []).find((it) => String(it.id) === id) ?? { id };
        const prDir = resolvePrDir({ dir, issue });
        const res = await createPr({ dir: prDir, issue, base: issue.base, prRepo: issue.prRepo, prHeadOwner: issue.prHeadOwner });
        if (!res.ok) {
          const hint = res.code === 'GH_NOT_AUTHED' ? ' 先在终端跑 `gh auth login`（选 github.com，勾 git 凭据），再重试。' : '';
          return { kind: 'error', text: `建 PR 被拒（${res.code}）：${res.reason ?? ''}${hint}` };
        }
        // 与 concerto pr 共用完整身份及 REVIEW 持久化。PR 建成功但台账没推进（终态守卫拒了已结束的单）时回执要如实说。
        const persisted = await persistPrIdentity(dir, issue, res);
        // #299：PR 身份落账后补触发审校回写；失败只记 warning。
        let prReviewNote = '';
        if (persisted && persisted.ok !== false && !persisted.ledgerFailed) {
          try {
            const synced = await syncPrReviewAfterPr({ dir, id, runCommand });
            if (synced?.warning) prReviewNote = `\n${synced.warning}`;
          } catch { /* 补触发失败不影响 PR 结果 */ }
        }
        // GitHub 双向同步:来源是 GitHub 的 issue 建完 PR 后回写评论（带 PR 链接）,不自动关单（等 PR 合并）。
        try {
          const ghCur = await getIssue(dir, id);
          if (ghCur?.source === 'github' || ghCur?.githubNumber) {
            const ghCfg = await loadSessionGithub(dir, agent);
            const ghTok = await loadSessionToken(dir, agent);
            if (ghCfg?.repo) await writeBackIssue({ repoRoot: dir, cfg: ghCfg, issue: ghCur, close: false, token: ghTok });
          }
        } catch { /* 回写 GitHub 失败不影响 PR 结果 */ }
        // PR 建完 → 拆掉 worktree（该单的副本使命完成，改动已推上远端）。
        try {
          const cur2 = await getIssue(dir, id);
          if (cur2?.worktree) {
            const cleaned = await cleanupWorkspace({ issue: cur2, dir, runCommand });
            await clearCleanedWorkspace(dir, cur2, cleaned);
          }
        } catch { /* 清理失败不影响 PR 结果 */ }
        return { kind: 'success', text: `已建 PR：${res.url}（分支 ${res.branch}）。${persisted?.ok === false ? `\n台账没推进成 REVIEW（${persisted.code ?? 'UNKNOWN'}，保留 ${persisted.kept ?? '?'}）：该单状态未改。` : ''}${prReviewNote}${ungatedPrNote(id)}` };
      }
      if (sub === 'scan') {
        const cfg = normalizeWatch((await loadWatch(dir)) ?? {});
        const results = await runScan(dir, agent, cfg);
        const gh = await loadSessionGithub(dir, agent);
        let ghText = '';
        if (gh?.enabled) {
          const res = await runGithubSync(dir, agent, gh);
          ghText = res?.ok ? `\nGitHub：${formatGithubResults(res)}` : `\nGitHub：失败（${res?.code}）${res?.reason ?? ''}`;
        }
        return { kind: 'success', text: summarizeScan(results) + ghText };
      }
      if (sub === 'inherit') {
        // 快速换会话：把当前会话的记忆/绑定「定向」给目标新会话，不复制文件。
        // 用法：inherit <newSid>  或  inherit <fromSid> <newSid>
        const hasSid = String(sessionIdOf(agent) ?? '').trim() !== '';
        const a1 = String(args[1] ?? '').trim();
        const a2 = String(args[2] ?? '').trim();
        const fromSid = a2 ? a1 : sessionIdOf(agent);
        const newSid = a2 ? a2 : a1;
        if (!newSid) return { kind: 'error', text: '用法：/concerto-watch inherit <newSid>（从当前会话继承）或 inherit <fromSid> <newSid>。' };
        if (!fromSid || !hasSid && !a2) return { kind: 'error', text: '拿不到当前会话 id，请用 inherit <fromSid> <newSid> 显式指定。' };
        await ensureWorkspaceDir(dir);
        const res = await linkInherit(dir, newSid, fromSid, { stateDir: join(dir, '.Concerto') });
        if (!res?.ok) return { kind: 'error', text: `继承失败：${res?.error ?? '未知原因'}` };
        // 接管在跑的子 Agent：把「结算归属会话」从旧会话改挂到新会话。
        // 台账（issues.json）本来就是按仓库共享的，但 CONCERTO_CHILDREN 的 entry.sessionId 决定
        // 结算时的记忆写回落到哪个会话目录；旧会话已转只读，不重挂的话这些在跑任务的记忆会被丢弃。
        let adopted = 0;
        try {
          for (const [, entry] of CONCERTO_CHILDREN) {
            if (entry && entry.sessionId && String(entry.sessionId) === String(fromSid)) {
              entry.sessionId = newSid; adopted += 1;
            }
          }
        } catch { /* 重挂失败不影响继承关系本身 */ }
        const adoptText = adopted > 0
          ? ` 已接管 ${adopted} 个子会话（在跑的任务结算后会写进新会话记忆）。`
          : '';
        return { kind: 'success', text: `已让会话 ${newSid} 继承 ${fromSid} 的记忆与Concerto 绑定（不复制文件，指向同一份）。旧会话 ${fromSid} 转只读，新会话 ${newSid} 可读写。${adoptText}` };
      }
      if (sub === 'unlink') {
        // 取消继承：删掉本会话的 inheritFrom 指针，并把源会话恢复为可写。
        const self = String(sessionIdOf(agent) ?? '').trim();
        const target = String(args[1] ?? '').trim() || self;
        if (!target) return { kind: 'error', text: '用法：/concerto-watch unlink [sid]（默认本会话）。' };
        const res = await unlinkInherit(dir, target);
        if (!res?.ok) return { kind: 'error', text: `取消继承失败：${res?.error ?? '未知原因'}` };
        return { kind: 'success', text: `已取消会话 ${target} 的继承关系，源会话恢复可写。` };
      }
      const cfg = await loadWatch(dir);
      const gh = await loadSessionGithub(dir, agent);
      const watchText = cfg ? `本地：${cfg.enabled ? '开' : '关'}；间隔 ${Math.round(cfg.intervalMs / 1000)}s；收件 ${inboxDir(dir, cfg)}` : '本地：未配置';
      const ghText = gh ? `GitHub：${gh.enabled ? '开' : '关'}；仓库 ${gh.repo || '（无）'}；每 ${Math.round(gh.intervalMs / 1000)}s；PAT ${gh.hasToken ? '已存' : '未存'}` : 'GitHub：未配置';
      return { kind: 'success', text: `${watchText}\n${ghText}` };
    },
  });
  return disposeCommand;
}

/** /concerto-mode：按工作区开关协作模式（仓库级 prMode）。env 只需 ctx / sessionCwd。 */
export function registerModeCommand(env) {
  const { ctx, sessionCwd } = env ?? {};
  if (typeof ctx?.commands?.register !== 'function') return undefined;
  const usage = '用法：/concerto-mode on [工作区] | off [工作区] | status [工作区]';
  return ctx.commands.register({
    definitionId: 'concerto-mode',
    name: 'concerto-mode',
    description: 'Concerto 协作模式（PR 模式）开关。',
    input: { hint: 'on [工作区] | off [工作区] | status [工作区]' },
    recordInput: false,
    handler: async ({ agent, rawInput } = {}) => {
      const tokens = [];
      const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
      for (let m; (m = re.exec(String(rawInput ?? ''))) !== null;) tokens.push(m[1] ?? m[2] ?? m[3]);
      const action = tokens.length ? tokens[0].toLowerCase() : 'status';
      if (!['on', 'off', 'status'].includes(action)) {
        return { kind: 'error', text: `未知子命令：${tokens[0]}。${usage}` };
      }
      const argPath = tokens.slice(1).join(' ').trim();
      const base = typeof sessionCwd === 'function' ? sessionCwd({ agent }) : '';
      let dir;
      if (argPath) {
        if (isAbsolute(argPath)) dir = resolve(argPath);
        else if (base) dir = resolve(base, argPath);
        else return { kind: 'error', text: `拿不到当前工作区目录，无法解析相对路径。${usage}` };
      } else {
        if (!base) return { kind: 'error', text: '拿不到当前工作区目录。' };
        dir = resolve(base);
      }
      let stat;
      try { stat = statSync(dir); } catch { return { kind: 'error', text: `工作区不存在：${dir}。${usage}` }; }
      if (!stat.isDirectory()) return { kind: 'error', text: `不是目录：${dir}。${usage}` };
      if (!isAuthorizedWorkspaceOrChild(dir)) {
        return { kind: 'error', text: `不在授权工作区清单内：${dir}。先用面板或 concerto authorize 授权。${usage}` };
      }
      try {
        if (action === 'status') {
          const enabled = await loadPrMode(dir);
          return {
            kind: 'success',
            text: `协作模式（${dir}）：${enabled ? '已开启 —— code_merge 过闸后 push 分支并建 PR' : '已关闭 —— code_merge 过闸后在本地合并'}。`,
          };
        }
        const enabled = action === 'on';
        await savePrMode(dir, enabled);
        return {
          kind: 'success',
          text: enabled
            ? `协作模式已开启（${dir}）：code_merge 过闸后 push 分支并建 PR，不再本地合并。`
            : `协作模式已关闭（${dir}）：code_merge 过闸后在本地合并。`,
        };
      } catch (error) {
        return { kind: 'error', text: `读写协作模式失败（${dir}）：${error?.message ?? error}` };
      }
    },
  });
}
