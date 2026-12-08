/** 同时在飞（RUNNING）的单数上限。 */

import { isMetaRole } from './studio-review.js';
import { listKnowledge } from './studio-knowledge.js';
import { normalizeFolder } from './studio-store.js';

export const MAX_GROUPS = 2;

/** folders 的末段路径名，作为知识 tags 的匹配依据：`web/src/pixel` → `pixel`。 */
function folderTags(folders) {
  return [...new Set((Array.isArray(folders) ? folders : [])
    .map((f) => String(f ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).pop())
    .filter(Boolean))];
}

/**
 * 把两段注入渲染成文本。任一为空就不出标题 —— 空标题比没有更吵。
 * @param {{events?:object[], knowledge?:object[]}} data
 */
export function renderInjection({ events = [], knowledge = [] } = {}) {
  const parts = [];
  if (events.length) {
    parts.push([
      '## 最近活动（事实，仅供衔接）',
      ...events.map((e) => {
        const ts = String(e?.ts ?? '').slice(0, 16).replace('T', ' ');
        const no = e?.issue ? `#${e.issue}` : '';
        const text = String(e?.summary ?? e?.text ?? '').replace(/\s+/g, ' ').slice(0, 120);
        return `- ${[ts, no, text].filter(Boolean).join(' ')}`;
      }),
    ].join('\n'));
  }
  if (knowledge.length) {
    parts.push([
      '## 相关经验（未必适用，判断后再用）',
      ...knowledge.map((k) => {
        const tag = Array.isArray(k?.tags) && k.tags.length ? k.tags[0] : '经验';
        const from = Array.isArray(k?.source) ? k.source.find((s) => s?.issue) : null;
        return `- [${tag}] ${String(k?.rule ?? '').slice(0, 200)}${from ? `（issue#${from.issue} 发现）` : ''}`;
      }),
    ].join('\n'));
  }
  return parts.join('\n\n');
}

/** 读最近活动（#21 提供，#33 起按仓库收窄）。不存在就跳过，等 S1 落地后自动接上。 */
async function readRecentSafe(root, n = 3, { repos } = {}) {
  try {
    // TODO(#21): readRecentEvents 由记忆层提供；事件实现在 studio-memory-events.js
    // （studio-memory.js 只 import 未 export，此前 mod.readRecentEvents 恒 undefined → 注入段恒空，#33 顺手修掉）。
    const mod = await import('./studio-memory-events.js');
    if (typeof mod.readRecentEvents !== 'function') return [];
    const list = await mod.readRecentEvents(root, n, { repos });
    return Array.isArray(list) ? list.slice(-n) : [];
  } catch {
    return [];
  }
}

/** 绝不注入经验段的角色：任务书必须完全由插件铸（#11），否则实现者能用 `- [经验]` 往审校 prompt 里塞话。 */
const NO_EXPERIENCE_ROLES = new Set(['reviewer', 'auditor']);

/**
 * 派单注入：最近活动 + 相关经验 top-5。任何一步失败只丢对应的段。
 *
 * 不在这里写盘（不 bumpUsed）：本函数在派单校验之前就可能被调用，派单失败不该给条目加命中。
 * 调用方拿到 ids，等会话真的起来以后再 `bumpUsed`。
 *
 * @param {string} root
 * @param {{role?:string, folders?:string[], repos?:string[]}} opts
 * @returns {Promise<{text:string, ids:string[]}>}
 */
export async function buildInjection(root, { role, folders, repos } = {}) {
  const roleName = String(role ?? '').trim() || 'worker';
  // 审校任务书必须完全由插件铸（#11）：经验与最近活动都不注入。
  if (NO_EXPERIENCE_ROLES.has(roleName)) return { text: '', ids: [] };
  const events = await readRecentSafe(root, 3, { repos });
  let knowledge = [];
  try {
    // 相关性 = folders 末段名 ∪ 角色名 ∪ 仓库标识（#33，读 entry.repos）。
    const res = await listKnowledge(root, { tags: folderTags(folders), roles: [roleName], status: 'active', limit: 5, repos });
    knowledge = res.items;
  } catch { /* 知识库坏掉不影响派单 */ }
  return { text: renderInjection({ events, knowledge }), ids: knowledge.map((k) => k.id) };
}

/**
 * 纯决策：这条 issue 该「追回」还是「新建」。
 *
 * 追回的判据是「同一条 issue 自己的子会话」（issue 行的 childId 还活着）**且**登记的
 * 套接字角色与本轮要派的一致。跨单不复用 —— 默认并行分叉；仓库级串行由 dispatchIssue
 * 的 queue 闸负责，不在这层。
 *
 * `roleOf` 看的是**活会话的真实标记角色**，不是台账上的 role 字段：标记才是唯一权威
 * （reviewer 由 dispatch 铸、实现者是 worker），光比台账就会把写代码的指令投给 reviewer
 * 会话（自审）。
 *
 * @param {object[]} issues  issues.json 全部 issue（用来判在飞）
 * @param {(childId:string)=>boolean} [isLive] 判断某个 childId 当前是否仍有活会话
 * @param {object} [issue] 本单（有 childId 就说明这单派过）
 * @param {string} [role] 这一轮要派什么角色（默认 worker）
 * @param {(childId:string)=>string|undefined} [roleOf] 查某个 childId 的活会话角色
 * @returns {{mode:'reuse'|'create', childId:string|null, sameIssue:boolean}}
 */
export function decideDispatch(issues, isLive, issue, role, roleOf) {
  const live = (id) => id !== null && (typeof isLive !== 'function' || isLive(id));
  const want = String(role ?? '').trim() || 'worker';
  const own = issue?.childId ? String(issue.childId) : null;
  // 审校/审计必须独立：这类角色绝不追回实现者自己的会话（那叫自审），一律新建。
  // 其余角色只在「role 与本单上次登记的 role 一致」时追回，避免把审校指令投给实现者。
  const ownRole = String(issue?.role ?? '').trim() || 'worker';
  const liveRole = own && typeof roleOf === 'function' ? String(roleOf(own) ?? '').trim() : '';
  // 活会话本身就是 reviewer/auditor → 永不追回（拿它写代码等于让审校自己实现自己出结论）。
  if (isMetaRole(liveRole)) return { mode: 'create', childId: null, sameIssue: false };
  if (!isMetaRole(want) && want === ownRole && live(own)) return { mode: 'reuse', childId: own, sameIssue: true };
  return { mode: 'create', childId: null, sameIssue: false };
}

/**
 * 根级/顶层文件：其中几个被别的闸强制随 `lib/` 同步（判据条数、能力清单），
 * `folders` 派生覆盖不到 —— 改 `lib/` 的单不改它们必被判据闸 FAIL（#135/#162/#163 三次复现）。
 * 只收「确有闸或惯例强制同步」的路径，别把 `*.md` / `**` 整个并进来（写域一放大，越界判定形同虚设）。
 * `CHANGELOG.md` 故意不在内：`changelog-fragment-only` 判据禁止直改它（只许写 `changelog.d/<单号>.md`）。
 */
export const ROOT_SYNCED_WITH_LIB = Object.freeze(['README.md', 'ARCHITECTURE.md', 'skills/**']);

/**
 * 从 folders 派生 `write_scope`（显式声明的优先，不被派生值覆盖）。
 *
 * 未显式声明 `write_scope` 时由显式 `folders:` 派生；正文里抽出的路径、semanticRoute 猜的
 * 目录（foldersHint）都不进写域 —— 转录/猜测不是证据，#124。
 *
 * 派生规则：`<folder>/**`；folders 含 `lib` 时并入 {@link ROOT_SYNCED_WITH_LIB}
 * （#168：判据闸要求条数文档随 `lib/` 同步，派生写域却禁改那几个文件 —— 两条闸打架）。
 * 这是**记账**不是执法 —— 合并闸只按台账上已声明的 scope
 * 判越界；存量单没有 write_scope 时判据自己会跳过并记 warning（不误判 FAIL）。派生结果为空
 * 就留空，不编兜底写域。
 *
 * @param {object} issue
 * @param {string[]} folders 已归一化的 folders
 * @returns {string[]}
 */
export function deriveWriteScope(issue, folders) {
  const norm = (s) => String(s ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const explicit = (Array.isArray(issue?.write_scope) ? issue.write_scope : []).map(norm).filter(Boolean);
  if (explicit.length) return [...new Set(explicit)];
  const list = (Array.isArray(folders) ? folders : []).map(normalizeFolder).filter(Boolean);
  const derived = list.map((f) => `${f}/**`);
  // 大小写不敏感（与 scopeCovers 的全小写比对口径一致）：`Lib/` 也要并入，别让写域判定与派生判定用两套口径。
  if (list.some((f) => f.toLowerCase() === 'lib')) derived.push(...ROOT_SYNCED_WITH_LIB);
  return [...new Set(derived)];
}

/** 在飞单数 = RUNNING 状态的 issue 数。 */
export function runningCount(issues) {
  return (Array.isArray(issues) ? issues : [])
    .filter((item) => String(item?.status ?? '').toUpperCase() === 'RUNNING').length;
}
