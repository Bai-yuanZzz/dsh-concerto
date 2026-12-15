// lib/web-server-targeting.js — web 层的仓库归属/授权路径、GitHub 会话凭据与面板诊断日志助手。
// 自 lib/web-server.js 原样搬出（纯搬家，函数体不变）。repoPathKey/authorizedRepos/repoDesc/appendPanelLog
// 供同组模块使用，不进 lib/web-server.js 的对外导出面。
import { mkdirSync, appendFileSync, readFileSync, renameSync, unlinkSync, statSync } from 'node:fs';
import { join, dirname, basename, win32, posix } from 'node:path';
import { parseRepoSlug, saveGithubTo } from './concerto-github.js';
import { sessionConcertoDir } from './watcher.js';
import { loadWorkspaces, workspacesFile, normalizeWorkspace } from './concerto-workspaces.js';
import { sanitizeId } from './concerto-workspace.js';
import { assertNotTestProductionWrite, isBlockedProductionWrite } from './coordinate-home.js';
import { writeFileAtomicAsync } from './fs-lock.js';

export function repoPathKey(dir, platform = process.platform) {
  const absolute = (platform === 'win32' ? win32 : posix).resolve(dir);
  return platform === 'win32' || platform === 'darwin' ? absolute.toLowerCase() : absolute;
}

/** 仓库归属到路径最长的授权工作区；分隔符边界避免 C:\Work 吞 C:\Workshop。 */
export function repoWorkspaceDir(repoDir, workspaces, platform = process.platform) {
  const repoKey = repoPathKey(repoDir, platform);
  const separator = platform === 'win32' ? '\\' : '/';
  let match = '';
  let matchKeyLength = -1;
  for (const workspaceDir of workspaces) {
    const workspaceKey = repoPathKey(workspaceDir, platform);
    const prefix = workspaceKey.endsWith(separator) ? workspaceKey : workspaceKey + separator;
    if ((repoKey === workspaceKey || repoKey.startsWith(prefix)) && workspaceKey.length > matchKeyLength) {
      match = workspaceDir;
      matchKeyLength = workspaceKey.length;
    }
  }
  return match;
}

export function resolveAuthorizedRepoDir(repoDirs, repoDir) {
  const raw = typeof repoDir === 'string' ? repoDir.trim() : '';
  if (!raw) return null;
  const key = repoPathKey(raw);
  return repoDirs.find((d) => repoPathKey(d) === key) ?? null;
}

export function githubConfigPatch(body) {
  const patch = {};
  if (body.repo !== undefined) {
    const parsed = parseRepoSlug(String(body.repo ?? '').trim());
    if (!parsed) return { error: '仓库格式应为 owner/repo。' };
    patch.repo = parsed.slug;
    if (body.enabled === undefined) patch.enabled = true;
  }
  if (body.enabled !== undefined) patch.enabled = body.enabled === true;
  if (body.autoMerge !== undefined) patch.autoMerge = body.autoMerge === true;
  return Object.keys(patch).length ? { patch } : { error: '没有要保存的 GitHub 配置。' };
}

export function collectRepos(root, listRepos, workspaces = []) {
  const seen = new Set();
  const repoDirs = [];
  const repoNames = new Map();
  const addRepo = (d, name) => {
    if (typeof d !== 'string' || !d) return;
    const key = repoPathKey(d);
    if (seen.has(key)) return;
    seen.add(key);
    repoDirs.push(d);
    repoNames.set(key, name || basename(d));
  };
  const addChildren = (parent) => {
    if (typeof listRepos !== 'function') return;
    for (const repo of listRepos(parent)) {
      const d = typeof repo === 'string' ? repo : repo?.dir;
      addRepo(d, (typeof repo === 'object' && repo?.name) || undefined);
    }
  };
  if (root) {
    addRepo(root, basename(root));
    addChildren(root);
  }
  for (const wsRoot of workspaces) {
    addRepo(wsRoot, basename(wsRoot));
    addChildren(wsRoot);
  }
  return { repoDirs, repoNames };
}

export function authorizedRepos(dir, listRepos) {
  return collectRepos(dir, listRepos, loadWorkspaces());
}

export function sessionCwdsFile() {
  return join(dirname(workspacesFile()), 'session-cwds.json');
}

function safeSessionKey(sid) {
  const raw = String(sid ?? '').trim();
  return raw && sanitizeId(raw) === raw ? raw : '';
}

function readSessionCwds(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export async function resolveGithubAuthRoot({ sid, agent, sessionCwd, storeFile = sessionCwdsFile() }) {
  const key = safeSessionKey(sid);
  const liveCwd = agent ? normalizeWorkspace(sessionCwd({ agent })) : '';
  if (key && liveCwd) {
    const all = readSessionCwds(storeFile);
    all[key] = liveCwd;
    // #204：tmp + 裸 rename 收尾换成全仓唯一原语（共享冲突在预算内重试）。
    assertNotTestProductionWrite(storeFile); // #236：同目录下的面板状态也不许落生产
    await writeFileAtomicAsync(storeFile, JSON.stringify(all, null, 2));
    return liveCwd;
  }
  const saved = key ? normalizeWorkspace(readSessionCwds(storeFile)[key]) : '';
  return saved || process.cwd();
}

export async function clearSessionAndLegacyToken(repoDir, agentOrSid) {
  const sdir = await sessionConcertoDir(repoDir, agentOrSid);
  await saveGithubTo(sdir, { token: '' });
  await saveGithubTo(join(repoDir, '.Concerto'), { token: '' });
}

/** 仓库一句话简介：package.json 的 description（没有就空）。 */
export function repoDesc(dir) {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return String(pkg.description || '').slice(0, 80);
  } catch {
    return '';
  }
}

// 面板诊断日志：单行化 + 大小滚动（超过 1MB 转成 .old，只留一代）。
export function appendPanelLog(line) {
  const logPath = join(dirname(workspacesFile()), 'panel-debug.log');
  // #236：纯日志也不许落生产（测试进程未声明落点就跳过，别用抛的 —— 调用方不会接）。
  if (isBlockedProductionWrite()) {
    process.stderr.write(`[#236] 跳过写生产台账：${logPath}（测试进程未设 DSH_COORDINATE_DIR）\n`);
    return;
  }
  mkdirSync(dirname(logPath), { recursive: true });
  try {
    if (statSync(logPath).size > 1024 * 1024) {
      try { unlinkSync(`${logPath}.old`); } catch { /* 首代不存在 */ }
      renameSync(logPath, `${logPath}.old`);
    }
  } catch { /* 还没写过 */ }
  appendFileSync(logPath, `${line.replace(/\r?\n/g, ' ').slice(0, 500)}\n`);
}
