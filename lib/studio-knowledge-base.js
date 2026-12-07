/**
 * dsh-agent-team-autonomy / studio-knowledge-base
 *
 * 知识库的落盘位置与阈值常量（#116 从 studio-knowledge.js 原样搬出），以及旧的
 * 知识物化（materializeKnowledge）：把工作区记忆 + 规则写进副本，任务书只留路径。
 * S1 记忆层落地后由注入取代，本单先保留（dispatch 仍在用，删它要连注入一起改）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { memorySectionText, readLayer, workspaceMemoryFilePath, MAX_LINES } from './studio-memory.js';
import { rulesSectionText } from './studio-rules.js';
import { resolveMemoryRootDir } from './studio-memory-events.js';

/** 副本内的知识目录（相对副本根）。 */
export const KNOWLEDGE_DIR = join('.coordinate', 'knowledge');

/** 知识库落盘路径（相对仓库根）。 */
export const KNOWLEDGE_FILE = join('.coordinate', 'memory', 'knowledge.json');

/**
 * 把「工作区记忆 + 本仓规则」写成文件放进副本，返回可直接拼进任务书的指针段。
 *
 * 任何一步失败都不该挡住派单 —— 记忆是加速器，不是前置条件。
 *
 * @param {object} opts
 * @param {string} opts.worktree  副本根（子会话 cwd）
 * @param {string} opts.repoRoot  主仓根（记忆与规则的来源）
 * @param {string} [opts.role]    子会话角色，决定哪些规则适用
 * @param {number} [opts.maxLines]
 * @returns {{ok:boolean, dir:string, files:string[], pointer:string}}
 */
export function materializeKnowledge({ worktree, repoRoot, role = 'worker', maxLines = MAX_LINES } = {}) {
  const empty = { ok: false, dir: '', files: [], pointer: '' };
  if (!worktree || !repoRoot) return empty;

  const dir = join(worktree, KNOWLEDGE_DIR);
  const files = [];

  const ws = readLayer(workspaceMemoryFilePath(repoRoot), maxLines).text;
  const legacy = memorySectionText(repoRoot, { maxLines });
  const memory = [ws ? `### 工作区记忆\n${ws}` : '', legacy].filter(Boolean).join('\n\n');
  const rules = rulesSectionText(repoRoot, { role });

  if (!memory && !rules) return empty;
  // 落盘失败不该让派单挂掉：知识包是增强项，失败就当没写。
  try {
    mkdirSync(dir, { recursive: true });
    if (memory) {
      writeFileSync(join(dir, 'memory.md'), `${memory}\n`, 'utf8');
      files.push(join(dir, 'memory.md'));
    }
    if (rules) {
      writeFileSync(join(dir, 'rules.md'), `${rules}\n`, 'utf8');
      files.push(join(dir, 'rules.md'));
    }
  } catch (error) {
    console.error('[code-studio] knowledge 落盘失败（跳过）：', error instanceof Error ? error.message : error);
    return empty;
  }

  const pointer = [
    '## 本项目已有结论（已写进副本，按需读，别凭猜）',
    ...files.map((f) => `- ${f}`),
    '上面是本仓此前的结论与规则；动工前先看相关那份，与当前代码冲突时以代码为准。',
  ].join('\n');
  return { ok: true, dir, files, pointer };
}

export const KNOWLEDGE_SCHEMA = 1;
export const STALE_DAYS = 90;
/** tags 相似度阈值（Jaccard）。 */
export const TAG_JACCARD = 0.8;
/** 规则正文词集相似度阈值（Jaccard）：光 tags 粗，同文件夹的不同坑不该合并。 */
export const TEXT_JACCARD = 0.8;

export function knowledgeFilePath(root) {
  // 多仓工作区共用一个 .coordinate：从传入目录向上找，否则写侧(memRoot)与读侧(dir)会各算一份路径。
  // resolveMemoryRootDir 找不到只返回入参，不会返回 undefined；`?? root` 是死分支（#34），删。
  return join(String(resolveMemoryRootDir(root) ?? ''), KNOWLEDGE_FILE);
}
