// lib/watcher-session.js — 会话级 GitHub 源 / PAT（纯逻辑，不碰 ctx）：GitHub 源与 PAT 跟人走（按会话），
// 存 <ws>/.Concerto/sessions/<rootSid>/ 下；rootSid 沿 inheritFrom 指针解析，
// 所以「换会话继承」不复制文件，直接指回旧会话那份。
// 拿不到会话概念时退回工作区根（老行为）。web-server 也用，故导出。
import { loadGithub, loadGithubFrom, saveGithubTo, loadTokenFrom } from './concerto-github.js';
import { ensureWorkspaceDir, resolveMemoryRoot, sessionDir, sessionIdOf } from './concerto-workspace.js';

export async function sessionConcertoDir(wsRoot, agentOrSid) {
  const sid = typeof agentOrSid === 'string' ? String(agentOrSid).trim() : sessionIdOf(agentOrSid);
  if (!sid) return wsRoot;
  try {
    await ensureWorkspaceDir(wsRoot);
    const r = await resolveMemoryRoot(wsRoot, sid);
    return sessionDir(wsRoot, r.rootSessionId);
  } catch { return sessionDir(wsRoot, sid); }
}

/** 读当前会话的 GitHub 源；会话无配置则回退旧 <ws>/.Concerto/github.json（老工作区免迁移）。 */
export async function loadSessionGithub(wsRoot, agentOrSid) {
  const sdir = await sessionConcertoDir(wsRoot, agentOrSid);
  const sessionCfg = await loadGithubFrom(sdir, wsRoot).catch(() => null);
  if (sessionCfg) return sessionCfg;
  return await loadGithub(wsRoot).catch(() => null);
}

/** 写当前会话的 GitHub 源；首次写且工作区级有旧配置时，把它搬进会话（一次性继承），避免切到会话级后丢源。 */
export async function saveSessionGithub(wsRoot, agent, patch) {
  const sdir = await sessionConcertoDir(wsRoot, agent);
  const existing = await loadGithubFrom(sdir, wsRoot).catch(() => null);
  if (!existing) {
    const legacy = await loadGithub(wsRoot).catch(() => null);
    if (legacy?.repo) {
      await saveGithubTo(sdir, { repo: legacy.repo, labels: legacy.labels, assignee: legacy.assignee, intervalMs: legacy.intervalMs, enabled: legacy.enabled, autoMerge: legacy.autoMerge }).catch(() => {});
    }
  }
  return saveGithubTo(sdir, patch);
}

export async function loadSessionToken(wsRoot, agent) {
  const sdir = await sessionConcertoDir(wsRoot, agent);
  return loadTokenFrom(sdir, wsRoot).catch(() => '');
}
