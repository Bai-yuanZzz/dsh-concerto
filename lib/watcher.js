// lib/watcher.js — 收件目录轮询 / GitHub 同步 / 会话绑定 / /code-studio-watch 命令的 barrel。
// 自 index.js 原样搬出（重构第②步），第③步按职责拆到 watcher-*.js：本文件只做组装与重导出，
// 对外导出面与拆分前完全一致（index.js / web-server.js / tools.js / 测试的 import 一行不用改）。
// 分层纪律：可碰 ctx（注册命令），但不注册工具；宿主服务与 index 内部助手一律经 createWatcher(env) 注入，
// 模块自身不感知 DSH。
import { loadIssues, upsertIssue, getIssue } from './studio-store.js';
import { runCommand } from './runner.js';
import { sessionStudioDir, loadSessionGithub, saveSessionGithub, loadSessionToken } from './watcher-session.js';
import { remoteWriteback } from './watcher-remote.js';
import { runGithubSync } from './watcher-sync.js';
import { buildIssuePrompt, rulesForRole, resolveIssueDir, listRepos, summarizeScan, formatGithubResults } from './watcher-prompt.js';
import { ensureStudio, recordSessionBinding } from './watcher-studio.js';
import { createPoller } from './watcher-poll.js';
import { registerWatchCommand } from './watcher-command.js';

export { sessionStudioDir, loadSessionGithub, saveSessionGithub, loadSessionToken } from './watcher-session.js';
export { remoteWriteback } from './watcher-remote.js';

export function createWatcher(env) {
  const { ctx, config, executorFor, makeMemoryFor, trackStudioChild, makeSemanticRoute, sessionCwd, STUDIO_CHILDREN, githubRunCommand = runCommand, issueStore = { loadIssues, getIssue, upsertIssue } } = env;

  // GH_CACHE：dirKey -> Map<full URL, cached response>，createWatcher 级共享，跨轮询复用。
  const GH_CACHE = new Map();
  const studioEnsure = (dir, parent, patch) => ensureStudio({ ctx, config }, dir, parent, patch);
  const ghSync = (dir, parent, gh) => runGithubSync(dir, parent, gh, {
    ghCache: GH_CACHE, issueStore, githubRunCommand, ensureStudio: studioEnsure,
  });
  const poll = createPoller({
    env: { ctx, executorFor, makeMemoryFor, trackStudioChild, makeSemanticRoute, promptText: env.promptText, resolveRecipient: env.resolveRecipient },
    ensureStudio: studioEnsure,
    runGithubSync: ghSync,
  });
  const { WATCHERS, runScan, ensureWatcher, wakeOnNewIssues } = poll;

  if (typeof ctx.commands?.register === 'function') {
    const disposeCommand = registerWatchCommand(
      { ctx, config, sessionCwd, executorFor, STUDIO_CHILDREN },
      {
        config,
        ensureStudio: studioEnsure,
        ensureWatcher,
        recordSessionBinding: (dir, agent, gh) => recordSessionBinding({ ctx, config }, dir, agent, gh),
        runScan,
        runGithubSync: ghSync,
      },
    );
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        if (typeof disposeCommand === 'function') disposeCommand();
        for (const entry of WATCHERS.values()) if (entry.timer !== undefined) clearInterval(entry.timer);
        WATCHERS.clear();
      }, 'code-studio: watchers');
    }
  }

  return {
    buildIssuePrompt,
    rulesForRole,
    resolveIssueDir,
    listRepos,
    runScan,
    ensureStudio: studioEnsure,
    recordSessionBinding: (dir, agent, gh) => recordSessionBinding({ ctx, config }, dir, agent, gh),
    sessionStudioDir,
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
