/**
 * concerto / concerto-private-root —— 私有层写根（X2）。
 *
 * 私有知识/验证记录/负结果/反馈的写操作一律解析主工作区根：
 * 副本（git linked worktree）里写 `.Concerto/memory` 不会回流，多副本各写一份没人认。
 * 非 git 目录（临时工作区、单测）退回 resolveMemoryRootDir 向上找 `.Concerto`。
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { resolveMemoryRootDir } from './concerto-memory-events.js';
import { mainWorktreeOf } from './concerto-ledger-root.js';

/** 祖先链无 `.git`（且非 GIT_DIR/GIT_WORK_TREE 场景）时无需 spawn git；预检异常保守按有 `.git` 处理。 */
function hasGitAncestor(root) {
  try {
    for (let cur = resolve(String(root || '.'));; cur = dirname(cur)) {
      if (existsSync(join(cur, '.git'))) return true;
      if (dirname(cur) === cur) return false;
    }
  } catch { return true; }
}

export function privateRootOf(root, opts = {}) {
  const raw = String(root ?? '').trim() || '.';
  if (!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !hasGitAncestor(raw)) {
    return resolveMemoryRootDir(raw);
  }
  try {
    const main = mainWorktreeOf(raw, opts);
    if (typeof main === 'string' && main.trim()) return resolveMemoryRootDir(main);
  } catch { /* 非 git / 主工作树解析失败：按入参向上找 .Concerto */ }
  return resolveMemoryRootDir(raw);
}
