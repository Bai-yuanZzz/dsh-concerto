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
 * 纯决策：这条 issue 该「复用」还是「新建」。
 *
 * 复用的判据是「同一条 issue 自己的子会话」（issue 行的 childId 还活着）**且**登记的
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
  // 审校/审计必须独立：这类角色绝不复用实现者自己的会话（那叫自审），一律新建。
  // 其余角色只在「role 与本单上次登记的 role 一致」时复用，避免把审校指令投给实现者。
  const ownRole = String(issue?.role ?? '').trim() || 'worker';
  const liveRole = own && typeof roleOf === 'function' ? String(roleOf(own) ?? '').trim() : '';
  // 活会话本身就是 reviewer/auditor → 永不复用（拿它写代码等于让审校自己实现自己出结论）。
  if (isMetaRole(liveRole)) return { mode: 'create', childId: null, sameIssue: false };
  if (!isMetaRole(want) && want === ownRole && live(own)) return { mode: 'reuse', childId: own, sameIssue: true };
  return { mode: 'create', childId: null, sameIssue: false };
}

/** 复用三态（#174）：对外判定名固定这五个字母，不另起别名。 */
export const REUSE_STATES = Object.freeze({ LIVE: 'LIVE', DEAD: 'DEAD', UNKNOWN: 'UNKNOWN' });

/** classify() 的 `alive|dead|unknown` → 三态。任何别的值都按 UNKNOWN（判不了不放行）。 */
export function reuseStateOf(verdict) {
  const v = String(verdict ?? '').trim();
  if (v === 'alive') return REUSE_STATES.LIVE;
  if (v === 'dead') return REUSE_STATES.DEAD;
  return REUSE_STATES.UNKNOWN;
}

/**
 * UNKNOWN 的拒绝理由必须**点出缺哪条证据**（E1 = 实时运行集/新鲜心跳，E2 = 父子归属与结束记录），
 * 只说「判不出」等于让运维无从下手。读的是 classify().evidence.inputs（压平过的 JSON 快照）。
 * @param {object} inputs
 * @returns {{missing:string[], text:string}}
 */
export function missingEvidence(inputs = {}) {
  const e1 = inputs?.e1 ?? {};
  const gone = inputs?.gone ?? {};
  const hasParent = String(inputs?.parentId ?? '').trim() !== '';
  const missing = [];
  const text = [];
  if (inputs?.exec !== 'alive' && e1?.inLive !== true) {
    missing.push('E1');
    text.push(e1?.unreadable ? '缺 E1（live 快照读不了）' : '缺 E1（运行集与新鲜心跳里都没有它）');
  }
  if (!hasParent) {
    missing.push('E2');
    text.push('缺 E2（会话标记里没有 parentId，无从探测归属）');
  } else if (gone?.inGone !== true) {
    missing.push('E2');
    text.push('缺 E2（父会话目录里找不到它，gone 区也没有它的结束记录）');
  }
  return { missing, text };
}

/**
 * 纯决策：老会话还能不能复用（#174 三态消费方）。
 *
 * - 墓碑命中（E3′）⇒ **无论三态说什么都拒**（被强制接管/已结算的会话从此永久拒复用）。
 * - LIVE ⇒ reuse（发消息给活会话）。
 * - DEAD ⇒ rebind（新会话 + rebind:true，副本写权交接，台账留痕）。
 * - UNKNOWN ⇒ 拒，理由写明缺 E1 / 缺 E2（§14.1：缺失不能当死亡证据）。
 *
 * @param {{verdict?:string, tombstoned?:boolean, oldChildId?:string|null, inputs?:object|null, issueId?:string|number}} o
 * @returns {{action:'reuse'|'rebind'|'refuse', state:string, code?:string, missing?:string[], reason:string}}
 */
export function decideReuse({ verdict, tombstoned = false, oldChildId = null, inputs = null, issueId = 'N' } = {}) {
  const state = reuseStateOf(verdict);
  const old = String(oldChildId ?? '').trim() || '（空）';
  if (tombstoned) {
    return {
      action: 'refuse', state, code: 'CHILD_TOMBSTONED',
      reason: `会话 ${old} 有结算墓碑（已结算或被强制接管过），墓碑命中一律不复用 —— 即使三态判成 ${state}。`,
    };
  }
  if (state === REUSE_STATES.LIVE) {
    return { action: 'reuse', state, reason: `会话 ${old} 仍活着（E1 命中）。` };
  }
  if (state === REUSE_STATES.DEAD) {
    return {
      action: 'rebind', state,
      reason: `会话 ${old} 已判死（E2 有它的结束记录），复用会永久卡住副本：改开新会话并把写权换绑过来。`,
    };
  }
  const { missing, text } = missingEvidence(inputs ?? {});
  return {
    action: 'refuse', state, code: 'CHILD_LIVENESS_UNKNOWN', missing,
    reason: `老会话 ${old} 判不出死活：${text.join('；')}。缺失不能当死亡证据，所以既不复用也不释放副本写权`
      // #186：出口必须点名真能跑的那条 —— dispatch 没有 rebind 参数，人工出口是 set。
      + `（真要换人：\`code_op set id=${issueId} childId=<新会话> rebind=true operator=<谁>\` 人工强制接管，台账留痕）。`,
  };
}

/**
 * 这轮派单**建出了新会话**吗 —— 是就必须登记身份（marks）。
 *
 * 白名单反写：只把 `reuse` 排除在外，别写 `mode === 'create' || mode === 'rebind'`。
 * mode 是会长的（#174 就新加了 'rebind'），按「已知值列举」写等于给下一个新 mode 留同一个洞：
 * 建出的会话没有 parentId/role/worktree/repo ⇒ 下轮判活恒 UNKNOWN，写闸把它当未登记会话
 * 走主 Agent 分支，副本围栏与墓碑对它全失效。漏登记是静默的，所以判据要按「不是复用」发生。
 *
 * @param {string} mode 派单回执里的 mode（'create' / 'reuse' / 'rebind' / 将来新增的）
 * @returns {boolean} true = 新会话，必须 markChild
 */
export function needsChildRegistration(mode) {
  // 大小写不敏感：把 'REUSE' 误当新会话会去给一条活会话补登记（可能撞 MARK_NAME_TAKEN 把派单打死），
  // 这个方向的错比起「漏登记一条新会话」更难查，所以归一化后再比。
  return String(mode ?? '').trim().toLowerCase() !== 'reuse';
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
