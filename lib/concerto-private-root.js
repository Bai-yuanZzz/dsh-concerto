/**
 * concerto / concerto-private-root —— 私有层写根（X2）。
 *
 * 私有知识/验证记录/负结果/反馈的写操作一律解析主工作区根：
 * 副本（git linked worktree）里写 `.Concerto/memory` 不会回流，多副本各写一份没人认。
 * 非 git 目录（临时工作区、单测）退回 resolveMemoryRootDir 向上找 `.Concerto`。
 */
import { resolveMemoryRootDir } from './concerto-memory-events.js';
import { mainWorktreeOf } from './concerto-ledger-root.js';

export function privateRootOf(root) {
  const raw = String(root ?? '').trim() || '.';
  try {
    const main = mainWorktreeOf(raw);
    if (typeof main === 'string' && main.trim()) return resolveMemoryRootDir(main);
  } catch { /* 非 git / 主工作树解析失败：按入参向上找 .Concerto */ }
  return resolveMemoryRootDir(raw);
}
