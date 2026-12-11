/**
 * dsh-agent-team-autonomy / studio-knowledge-base
 *
 * 知识库的落盘位置与阈值常量（#116 从 studio-knowledge.js 原样搬出），以及旧的
 * 知识物化（materializeKnowledge）：把工作区记忆 + 规则写进副本，任务书只留路径。
 * S1 记忆层落地后由注入取代，本单先保留（dispatch 仍在用，删它要连注入一起改）。
 */
import { join } from 'node:path';
import { writeFileAtomicAsync } from './fs-lock.js';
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
 * 任何一步失败都不该挡住派单 —— 记忆是加速器，不是前置条件。但失败**不许装成空包**：
 * 写失败时 `ok:false` + `error`（带落点），已经写成的那半份照旧给指针（#207）。
 *
 * 两处覆盖写走 `writeFileAtomicAsync`（活文件原地改写，见 docs/atomic-write-inventory.md）；
 * 故意不抛：调用方（`lib/studio-dispatch-run.js` 的 knowledgeFor）在派单路径上，抛出去等于
 * 用「增强项」把派单打挂。错误由 `error` 字段与 `console.error` 两处落地，谁调都看得见。
 *
 * @param {object} opts
 * @param {string} opts.worktree  副本根（子会话 cwd）
 * @param {string} opts.repoRoot  主仓根（记忆与规则的来源）
 * @param {string} [opts.role]    子会话角色，决定哪些规则适用
 * @param {number} [opts.maxLines]
 * @returns {Promise<{ok:boolean, dir:string, files:string[], pointer:string, error:string}>}
 */
export async function materializeKnowledge({ worktree, repoRoot, role = 'worker', maxLines = MAX_LINES } = {}) {
  const empty = { ok: false, dir: '', files: [], pointer: '', error: '' };
  if (!worktree || !repoRoot) return empty;

  const dir = join(worktree, KNOWLEDGE_DIR);
  const files = [];
  const pointerFor = () => [
    '## 本项目已有结论（已写进副本，按需读，别凭猜）',
    ...files.map((f) => `- ${f}`),
    '上面是本仓此前的结论与规则；动工前先看相关那份，与当前代码冲突时以代码为准。',
  ].join('\n');

  const ws = readLayer(workspaceMemoryFilePath(repoRoot), maxLines).text;
  const legacy = memorySectionText(repoRoot, { maxLines });
  const memory = [ws ? `### 工作区记忆\n${ws}` : '', legacy].filter(Boolean).join('\n\n');
  const rules = rulesSectionText(repoRoot, { role });

  if (!memory && !rules) return empty;
  try {
    // 目录由原语自己 mkdir（同目录 tmp → rename），这里不再单独建。
    if (memory) {
      await writeFileAtomicAsync(join(dir, 'memory.md'), `${memory}\n`);
      files.push(join(dir, 'memory.md'));
    }
    if (rules) {
      await writeFileAtomicAsync(join(dir, 'rules.md'), `${rules}\n`);
      files.push(join(dir, 'rules.md'));
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // 原语自己的错误串一般已带文件路径；没带就补上落点，日志里必须能定位到哪份包。
    const message = reason.includes(dir) ? reason : `${reason}（落点 ${dir}）`;
    console.error('[code-studio] knowledge 落盘失败：', message);
    return { ok: false, dir, files, pointer: files.length ? pointerFor() : '', error: message };
  }

  return { ok: true, dir, files, pointer: pointerFor(), error: '' };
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
