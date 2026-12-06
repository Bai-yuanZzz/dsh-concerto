// lib/watcher-remote.js — 远端回写的纯逻辑层：轮询器 key 的目录规范化 + 「状态翻译层」。
import { existsSync, realpathSync } from 'node:fs';
import { resolve as pathResolve } from 'node:path';
import { upsertIssue, getIssue } from './studio-store.js';

/** 轮询器 key 的目录规范化（原 task-registry.canonicalWorkspace，就地内联免依赖）。 */
export function canonicalWorkspace(workDir) {
  const abs = pathResolve(String(workDir ?? ''));
  try {
    if (existsSync(abs)) return realpathSync.native(abs);
  } catch {
    // realpath 在某些 Windows 路径上会抛（长路径/权限）；规范化的收益不值得让它失败
  }
  return abs;
}

// 远端回写「状态翻译层」：close ≠ 代码合了。GitHub 关 issue 不再把本地伪造成 DONE
// （那是绕过 upsertIssue 终态守卫的旧路径，#94 修的就是它），只记 closedByRemote。
// merged PR（remoteMerged:true）才真写 DONE。导出纯函数以便测试。
const REMOTE_CLOSE_STATUSES = new Set(['DONE', 'CANCELLED']);

export function remoteWriteback(action, current = {}) {
  switch (action?.type) {
    case 'updateSnapshot':
      return { patch: {
        repoId: action.repoId ?? current.repoId,
        githubNumber: action.githubNumber ?? current.githubNumber,
        remoteIssueId: action.remoteIssueId,
        remoteSnapshot: action.remoteSnapshot,
        remoteState: action.remoteState,
        remoteStatus: action.remoteStatus,
        remoteMissingStrikes: action.remoteMissingStrikes,
        title: action.remoteSnapshot.title,
        body: action.remoteSnapshot.body,
        tags: [...action.remoteSnapshot.labels],
      }, opts: {} };
    case 'setStatus': {
      const { type, id, repoId, githubNumber, status, ...extra } = action;
      if (REMOTE_CLOSE_STATUSES.has(String(status).toUpperCase()) && extra.remoteMerged !== true) {
        return { patch: { closedByRemote: true }, opts: {} };
      }
      return { patch: { status, executionStatus: status, ...extra }, opts: {} };
    }
    case 'newAttempt':
      return { patch: {
        attempt: action.attempt,
        status: 'READY',
        executionStatus: 'READY',
        remoteStatus: 'reopen',
        remoteReopenAt: new Date().toISOString(),
        closedByRemote: false,
        ...(action.prAttempt ? { prAttempt: action.prAttempt } : {}),
      }, opts: { reopen: true, source: 'remote' } };
    case 'recordMissingMiss':
      return { patch: { remoteMissingStrikes: action.remoteMissingStrikes }, opts: {} };
    case 'markMissing':
      return { patch: {
        remoteStatus: 'remote-missing',
        remoteMissingStrikes: action.remoteMissingStrikes,
        remoteState: { ...(current.remoteState ?? {}), availability: 'remote-missing' },
      }, opts: {} };
    default:
      return null;
  }
}

export async function applyRemoteActions(dir, actions, issueStore = {}) {
  // 状态写入收口（#97）：逐条走 upsertIssue，让 #94 的终态守卫真正拦住远端回写；
  // saveIssues 直写整表会把本地 DONE 改成 READY 且绕过守卫 —— 不再从这里走。
  const upsert = issueStore.upsertIssue ?? upsertIssue;
  const read = issueStore.getIssue ?? getIssue;
  const applied = [];
  const issues = [];
  for (const action of actions) {
    if (!action || action.type === 'fetchIssue') continue;
    const current = await read(dir, action.id);
    if (!current) continue;
    const write = remoteWriteback(action, current);
    if (!write) continue;
    const result = await upsert(dir, { id: String(action.id), ...write.patch }, write.opts);
    if (result?.ok === false) continue; // ISSUE_ALREADY_CLOSED 等：守卫拒绝，不落写
    applied.push(action.type);
    issues.push(result);
  }
  return { issues, applied };
}
