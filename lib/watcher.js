// lib/watcher.js — 收件目录轮询 / GitHub 同步 / 会话绑定 / /concerto-watch 命令的 barrel。
// 自 index.js 原样搬出（重构第②步），第③步按职责拆到 watcher-*.js：本文件只做组装与重导出，
// 对外导出面与拆分前完全一致（index.js / web-server.js / tools.js / 测试的 import 一行不用改）。
// 分层纪律：可碰 ctx（注册命令），但不注册工具；宿主服务与 index 内部助手一律经 createWatcher(env) 注入，
// 模块自身不感知 DSH。
import { loadIssues, upsertIssue, getIssue } from './concerto-store.js';
import { runCommand } from './runner.js';
import { sessionConcertoDir, loadSessionGithub, saveSessionGithub, loadSessionToken } from './watcher-session.js';
import { remoteWriteback, logRemoteWarning } from './watcher-remote.js';
import { runGithubSync } from './watcher-sync.js';
import { ensureForgeWatches } from './concerto-forge-watch.js';
import { buildIssuePrompt, rulesForRole, resolveIssueDir, listRepos, summarizeScan, formatGithubResults } from './watcher-prompt.js';
import { ensureConcerto, recordSessionBinding } from './watcher-concerto.js';
import { createPoller } from './watcher-poll.js';
import { registerWatchCommand, registerModeCommand } from './watcher-command.js';

export { sessionConcertoDir, loadSessionGithub, saveSessionGithub, loadSessionToken } from './watcher-session.js';
export { remoteWriteback } from './watcher-remote.js';

export function createWatcher(env) {
  const { ctx, config, executorFor, makeMemoryFor, trackConcertoChild, makeSemanticRoute, sessionCwd, CONCERTO_CHILDREN, githubRunCommand = runCommand, issueStore = { loadIssues, getIssue, upsertIssue } } = env;

  // GH_CACHE：dirKey -> Map<full URL, cached response>，createWatcher 级共享，跨轮询复用。
  const GH_CACHE = new Map();
  const concertoEnsure = (dir, parent, patch) => ensureConcerto({ ctx, config }, dir, parent, patch);
  const ensureForgeTail = async (dir) => {
    try { await ensureForgeWatches(dir); } catch (error) {
      try { logRemoteWarning({ type: 'forge-watch', dir, id: '', code: String(error?.code ?? 'ENSURE_THROW'), at: new Date().toISOString() }); } catch { /* 留痕失败不挡轮询 */ }
    }
  };
  const ghSync = async (dir, parent, gh) => {
    const result = await runGithubSync(dir, parent, gh, {
      ghCache: GH_CACHE, issueStore, githubRunCommand, ensureConcerto: concertoEnsure,
    });
    await ensureForgeTail(dir);
    return result;
  };
  const poll = createPoller({
    env: { ctx, executorFor, makeMemoryFor, trackConcertoChild, makeSemanticRoute, config: env.config, promptText: env.promptText, sessionQueue: env.sessionQueue, resolveRecipient: env.resolveRecipient },
    ensureConcerto: concertoEnsure,
    runGithubSync: ghSync,
  });
  const { WATCHERS, runScan, ensureWatcher: rawEnsureWatcher, wakeOnNewIssues } = poll;
  const ensureWatcher = async (dir, ...rest) => {
    const result = await rawEnsureWatcher(dir, ...rest);
    await ensureForgeTail(dir);
    return result;
  };

  if (typeof ctx.commands?.register === 'function') {
    const disposeWatchCommand = registerWatchCommand(
      { ctx, config, sessionCwd, executorFor, CONCERTO_CHILDREN },
      {
        config,
        ensureConcerto: concertoEnsure,
        ensureWatcher,
        recordSessionBinding: (dir, agent, gh) => recordSessionBinding({ ctx, config }, dir, agent, gh),
        runScan,
        runGithubSync: ghSync,
      },
    );
    const disposeModeCommand = registerModeCommand({ ctx, sessionCwd });
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        if (typeof disposeWatchCommand === 'function') disposeWatchCommand();
        if (typeof disposeModeCommand === 'function') disposeModeCommand();
        for (const entry of WATCHERS.values()) if (entry.timer !== undefined) clearInterval(entry.timer);
        WATCHERS.clear();
      }, 'concerto: watchers');
    }
  }

  return {
    buildIssuePrompt,
    rulesForRole,
    resolveIssueDir,
    listRepos,
    runScan,
    ensureConcerto: concertoEnsure,
    recordSessionBinding: (dir, agent, gh) => recordSessionBinding({ ctx, config }, dir, agent, gh),
    sessionConcertoDir,
    loadSessionGithub,
    saveSessionGithub,
    loadSessionToken,
    runGithubSync: ghSync,
    ensureWatcher,
    wakeOnNewIssues,
    summarizeScan,
    formatGithubResults,
  };
}
