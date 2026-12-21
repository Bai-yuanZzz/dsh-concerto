/** 同时在飞（RUNNING）的单数上限。 */

import { isMetaRole } from './concerto-review.js';
import { listKnowledge, validateVerifyRefs, verifyTargetHash, isReviewOverdue } from './concerto-knowledge.js';
import { normalizeFolder } from './concerto-store.js';
// #221：名额按活写者数 —— 判活只问唯一入口 classify()，不在本模块另拼心跳/运行集判据。
import { classify, logClassify } from './session-classify.js';
import { markOf } from './session-roles.js';

export const MAX_GROUPS = 2;
/** 知识注入条数上限（#325：条数/字节预算生效）。 */
export const KNOWLEDGE_INJECT_MAX_ITEMS = 5;
/** 知识注入字节上限（UTF-8，按渲染后的行计）。 */
export const KNOWLEDGE_INJECT_MAX_BYTES = 2048;
/** 注入候选加载上限：只取排序后的前 N 条，逐条校验执行器记录也不至于无界。 */
export const KNOWLEDGE_INJECT_MAX_CANDIDATES = 50;

function knowledgeLine(k) {
  const tag = Array.isArray(k?.tags) && k.tags.length ? k.tags[0] : '经验';
  const from = Array.isArray(k?.source) ? k.source.find((s) => s?.issue) : null;
  return `- [${tag}] ${String(k?.rule ?? '').slice(0, 200)}${from ? `（issue#${from.issue} 发现）` : ''}`;
}

/** 按条数 + UTF-8 字节预算裁剪知识注入行（超预算的条目整条不进，不截半行）。 */
export function fitKnowledge(knowledge, { maxItems = KNOWLEDGE_INJECT_MAX_ITEMS, maxBytes = KNOWLEDGE_INJECT_MAX_BYTES } = {}) {
  let used = 0;
  const out = [];
  for (const k of (Array.isArray(knowledge) ? knowledge : []).slice(0, maxItems)) {
    const bytes = Buffer.byteLength(knowledgeLine(k), 'utf8') + 1;
    if (used + bytes > maxBytes) break;
    used += bytes;
    out.push(k);
  }
  return out;
}

/**
 * 并发上限归一化（#328）：插件配置 / 显式 opts 只接受正整数（number 类型的安全整数），
 * 0 / 负数 / 小数 / 字符串垃圾一律回退默认 {@link MAX_GROUPS}，免得静默把并发闸关掉。
 */
export function normalizeMaxGroups(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : MAX_GROUPS;
}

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
    const fitted = fitKnowledge(knowledge);
    if (fitted.length) {
    parts.push([
      '## 相关经验（未必适用，判断后再用）',
      ...fitted.map(knowledgeLine),
    ].join('\n'));
    }
  }
  return parts.join('\n\n');
}

/** 读最近活动（#21 提供，#33 起按仓库收窄）。不存在就跳过，等 S1 落地后自动接上。 */
async function readRecentSafe(root, n = 3, { repos } = {}) {
  try {
    // TODO(#21): readRecentEvents 由记忆层提供；事件实现在 concerto-memory-events.js
    // （concerto-memory.js 只 import 未 export，此前 mod.readRecentEvents 恒 undefined → 注入段恒空，#33 顺手修掉）。
    const mod = await import('./concerto-memory-events.js');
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
    // #325 双口径注入：
    //   - verified：必须有执行器 VerifyRecord 支撑；
    //   - active：存量采集入口写的旧状态（本机 knowledge.json 存量全是 active），
    //     保持旧注入行为，直到条目经唯一验证执行器升格为 verified。
    // draft / stale / retired / promoted 不进注入。先过滤再做条数/字节预算。
    const res = await listKnowledge(root, {
      tags: folderTags(folders), roles: [roleName], repos, limit: KNOWLEDGE_INJECT_MAX_CANDIDATES,
    });
    knowledge = res.items.filter((k) => (
      (k.status === 'verified' ? validateVerifyRefs(root, k.verifyRefs, { id: k.id, hash: verifyTargetHash(k) }).ok : k.status === 'active')
      && !isReviewOverdue(k)
    ));
  } catch { /* 知识库坏掉不影响派单 */ }
  const fitted = fitKnowledge(knowledge);
  return { text: renderInjection({ events, knowledge: fitted }), ids: fitted.map((k) => k.id) };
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

/**
 * 复用判定名（#174 三态 + #224 第四态）：对外判定名固定，不另起别名。
 *
 * RESUMABLE（#224）= 没在跑、但没结算（宿主重启 / 429 / 停摆打断）：会话日志里最后一轮没有正常
 * 收尾。它能被唤醒续跑，所以绝不当尸体换绑 —— 换绑会扔掉一个还在的会话（#187 现场）。
 */
export const REUSE_STATES = Object.freeze({ LIVE: 'LIVE', DEAD: 'DEAD', RESUMABLE: 'RESUMABLE', UNKNOWN: 'UNKNOWN' });

/** classify() 的 `alive|dead|resumable|unknown` → 判定名。任何别的值都按 UNKNOWN（判不了不放行）。 */
export function reuseStateOf(verdict) {
  const v = String(verdict ?? '').trim();
  if (v === 'alive') return REUSE_STATES.LIVE;
  if (v === 'dead') return REUSE_STATES.DEAD;
  if (v === 'resumable') return REUSE_STATES.RESUMABLE;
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
  } else if (inputs?.end?.kind === 'unknown') {
    // #224：执行器说 dead 但会话日志读不出 —— 缺的是「结束记录本身」，不能再报成「父目录里找不到它」。
    missing.push('E2');
    text.push(`缺 E2（${String(inputs.end.why ?? '').trim() || '找不到会话日志'}，判不出是结算式还是中断式结束）`);
  } else if (gone?.inGone !== true) {
    missing.push('E2');
    text.push('缺 E2（父会话目录里找不到它，gone 区也没有它的结束记录）');
  }
  return { missing, text };
}

/**
 * 纯决策：老会话还能不能复用（#174 三态 + #224 第四态的消费方）。
 *
 * - 墓碑命中（E3′）⇒ 那个键**永久拒复用**（已结算/被接管过的会话不复活）；墓碑不封锁这张单：
 *   判死（DEAD）时照样换绑到新会话 —— 否则一张单被换过一次就永久派不出去（#182 第 11 条收窄）。
 * - LIVE ⇒ reuse（发消息给活会话）。
 * - RESUMABLE（#224）⇒ 也是 reuse：没在跑但没结算，唤醒原会话续跑；换绑等于白白扔掉一个还在的会话。
 * - DEAD ⇒ rebind（新会话 + rebind:true，副本写权交接，台账留痕）。
 * - UNKNOWN ⇒ 拒，理由写明缺 E1 / 缺 E2（§14.1：缺失不能当死亡证据）。
 * - #244 例外：UNKNOWN 且**该键没有 marks 登记**（孤儿指针）⇒ rebind + `orphan:true`。
 *   写者 = 台账 childId 指向的键 ∧ 该键有 marks 登记；登记不在时 E2（parentId 只从登记取）
 *   永远补不上，这个「保守拒」就是死锁。台账只是「上次派给谁」的历史指针，按无写者重新领取，
 *   旧键照常走换绑下线（撤登记 + 落墓碑），并留 `rebind.orphan` 说明没有死亡证据。
 *
 * @param {{verdict?:string, tombstoned?:boolean, oldChildId?:string|null, inputs?:object|null, hasMark?:boolean, issueId?:string|number}} o
 * @returns {{action:'reuse'|'rebind'|'refuse', state:string, code?:string, missing?:string[], orphan?:boolean, reason:string}}
 */
export function decideReuse({ verdict, tombstoned = false, oldChildId = null, inputs = null, hasMark = true, issueId = 'N' } = {}) {
  const state = reuseStateOf(verdict);
  const old = String(oldChildId ?? '').trim() || '（空）';
  // 墓碑只禁「复用这个键」，不封锁这张单：DEAD 还是要能换绑走，否则单子死锁。
  if (tombstoned && state !== REUSE_STATES.DEAD) {
    return {
      action: 'refuse', state, code: 'CHILD_TOMBSTONED',
      reason: `会话 ${old} 有结算墓碑（已结算或被强制接管过），墓碑命中一律不复用 —— 即使判活判成 ${state}。`,
    };
  }
  if (state === REUSE_STATES.LIVE) {
    return { action: 'reuse', state, reason: `会话 ${old} 仍活着（E1 命中）。` };
  }
  // #224：没在跑、也没结算 ⇒ 能唤醒续跑。动作仍是 reuse（不换绑、不落墓碑），但话要说清是「续跑」
  // 而不是「还活着」—— 回执据此写明「上次被中断，未结算」。
  if (state === REUSE_STATES.RESUMABLE) {
    return {
      action: 'reuse', state,
      reason: `会话 ${old} 没在跑、也没结算（上次被中断）：直接续跑它，不换绑；`
        + '要丢掉它改派新会话，必须人工 rebind=true + operator。',
    };
  }
  if (state === REUSE_STATES.DEAD) {
    return {
      action: 'rebind', state,
      reason: `会话 ${old} 已判死（会话日志里最后一轮正常收尾，是结算式结束），复用会永久卡住副本：改开新会话并把写权换绑过来。`,
    };
  }
  // #244：登记不在 ⇒ UNKNOWN 是永久结论（E2 只从登记取），不是「等证据」。此时台账指针
  // 不指向任何写者，按无写者重新领取；墓碑命中的键上面已拒，E1 命中（`state === LIVE`）
  // 也已在上面走 reuse，两条红线都不经过这里。
  if (!hasMark && !tombstoned && state === REUSE_STATES.UNKNOWN) {
    return {
      action: 'rebind', state: REUSE_STATES.DEAD, orphan: true,
      reason: `老会话 ${old} 没有会话登记（结算/换绑时已撤销，或从未登记）：判活缺的是 E2`
        + '（parentId 只从登记里取），这条证据不会再有；台账 childId 只是「上次派给谁」的历史指针，'
        + '登记不在就不指向任何写者，按无写者重新领取（旧会话若真在跑，换绑落下的墓碑会挡住它继续写）。',
    };
  }
  const { missing, text } = missingEvidence(inputs ?? {});
  return {
    action: 'refuse', state, code: 'CHILD_LIVENESS_UNKNOWN', missing,
    reason: `老会话 ${old} 判不出死活：${text.join('；')}。缺失不能当死亡证据，所以既不复用也不释放副本写权`
      // #186：出口必须点名真能跑的那条 —— dispatch 没有 rebind 参数，人工出口是 set。
      + '（`rebind=true + operator` 是 `code_op set` 的强制接管参数，dispatch 侧没有这个参数；'
      + `人工出口：\`code_op set id=${issueId} childId=<新会话> rebind=true operator=<谁>\`，台账留痕）。`,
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

/**
 * 在飞单数 = RUNNING 状态的 issue 数。
 *
 * 这是**台账视图**（面板/回执里「几单挂着 RUNNING」），不是「几个活写者」——
 * 并发闸不许用它，见 {@link probeWriterSlots}（#221）。
 */
export function runningCount(issues) {
  return (Array.isArray(issues) ? issues : [])
    .filter((item) => String(item?.status ?? '').toUpperCase() === 'RUNNING').length;
}

/** 名额占用（#221）：只有 DEAD 释放名额；LIVE / RESUMABLE / UNKNOWN 都占 —— 缺失不能当死亡证据（#174）。 */
export function occupiesSlot(state) {
  return String(state ?? '').trim() !== REUSE_STATES.DEAD;
}

/**
 * 写者时刻（#221 回执里的年龄）：这单最近一次被起/复用 worker 会话的时刻，即 sessionLog
 * 最后一条非元角色记录；老台账没有 sessionLog 时退化到 `rebind.at` → `updatedAt` → `createdAt`。
 *
 * 不用 `updatedAt` 打头：progress 追加也会 bump 它（#220 现场 updatedAt 08:09、派单 07:27），
 * 拿它算年龄会把一句尸体的年龄算小 40 分钟。判不出返回 null —— 回执写「年龄未知」，不编 0。
 * @param {object} issue
 * @returns {number|null} 毫秒时间戳
 */
export function writerStampAt(issue) {
  const log = Array.isArray(issue?.sessionLog) ? issue.sessionLog : [];
  for (let i = log.length - 1; i >= 0; i -= 1) {
    if (isMetaRole(String(log[i]?.role ?? '').trim() || 'worker')) continue;
    const ms = Date.parse(String(log[i]?.at ?? ''));
    if (Number.isFinite(ms)) return ms;
  }
  for (const raw of [issue?.rebind?.at, issue?.updatedAt, issue?.createdAt]) {
    const ms = Date.parse(String(raw ?? ''));
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/** 年龄文案：`21m` / `2h` / `3d`；不足一分钟写 `<1m`，判不出写空串（不编 0）。 */
export function ageText(ms) {
  if (!Number.isFinite(ms)) return '';
  const min = Math.floor(Math.max(0, ms) / 60000);
  if (min < 1) return '<1m';
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/**
 * 一行名额回执：`#219 LIVE(2m)` / `#220 DEAD(21m, E2 有结算式结束记录)` /
 * `#221 UNKNOWN(3m, 缺 E2（父会话目录里找不到它，gone 区也没有它的结束记录）)`。
 * @param {{id?:string, state?:string, at?:number|null, why?:string}} row
 * @param {number} [now]
 * @returns {string}
 */
export function formatSlot(row, now = Date.now()) {
  const age = ageText(Number.isFinite(row?.at) ? now - row.at : NaN);
  const tail = [age, String(row?.why ?? '').trim()].filter(Boolean).join(', ');
  const state = String(row?.state ?? '').trim() || REUSE_STATES.UNKNOWN;
  return `#${String(row?.id ?? '?').trim() || '?'} ${state}${tail ? `(${tail})` : ''}`;
}

/**
 * 放行路径的回执话（#221）：死写者不占名额，但它还挂在台账 RUNNING 上 —— 明说出来，
 * 否则下一个人还会「等它结算」。只描述事实，不改 status、不自动 rebind。
 * @param {object[]} dead {@link probeWriterSlots} 的 `dead`
 * @param {number} [now]
 * @returns {string} 没有死写者返回空串
 */
export function deadWriterNote(dead, now = Date.now()) {
  const rows = Array.isArray(dead) ? dead : [];
  if (!rows.length) return '';
  return `写者已死、未计入在飞：${rows.map((row) => formatSlot(row, now)).join('、')}`
    + '（台账状态没改：由结算或人工收尾）';
}

/**
 * 在飞名额的**活写者**视图（#221）。
 *
 * 数的是「此刻真有人占着这个 worker 名额」，不是台账 status 字符串：上游 429 秒死的会话
 * 没有结算路径，台账会一直停在 RUNNING —— 按 status 数等于让两句尸体永久占住 maxGroups /
 * queue 闸，重派被 TOO_MANY_GROUPS 拒，只能人工 rebind 腾位（#219/#220 实证）。
 *
 * 判活只问 classify()（唯一入口，不在这里另拼心跳/运行集判据）；四态 → 名额：
 * LIVE 计 1、DEAD 计 0、UNKNOWN 计 1（缺失不能当死亡证据，#174）。DEAD 只在计数里释放名额，
 * 不动台账 status、不自动 rebind / 开新会话 —— 那是结算与人工的事。
 *
 * 审校/审计不占 worker 名额：它们不产出代码，挡掉审校等于「有单在飞就没人审」。
 *
 * @param {object} o
 * @param {object|null} o.ex 执行器（判活走它；缺 liveness 时 classify 只会给 UNKNOWN → 按占用）
 * @param {string} o.dir 台账根（判活的心跳根由 classify 归一）
 * @param {object[]} o.issues issues.json 全部行（调用方手里的快照）
 * @param {string} [o.parentId] 派单方自己的会话 id（E2 探测范围，会话标记只兜底）
 * @returns {Promise<{rows:{id:string,childId:string,state:string,at:number|null,why:string}[],
 *   occupied:number, dead:object[]}>} `occupied` 才是闸要的「已占名额数」
 */
export async function probeWriterSlots({ ex, dir, issues, parentId = '' } = {}) {
  const rows = [];
  for (const item of Array.isArray(issues) ? issues : []) {
    if (String(item?.status ?? '').trim().toUpperCase() !== 'RUNNING') continue;
    if (isMetaRole(String(item?.role ?? '').trim() || 'worker')) continue;
    const childId = String(item?.childId ?? '').trim();
    const at = writerStampAt(item);
    let state = REUSE_STATES.UNKNOWN;
    let why = '台账没记 childId（无从判活）';
    if (childId) {
      const mark = markOf(childId);
      const classified = await classify(ex, childId, {
        // 归属优先取派单方自己（不随被判会话结算消失），标记兜底 —— 与 sendExisting 同口径。
        parentId: String(parentId ?? '').trim() || String(mark?.parentId ?? '').trim() || undefined,
        root: dir,
        layer: ex?.kind === 'cli' ? 'cli-live' : 'dsh-runset',
        // #191：typed 只是名字不是身份，classify 会强制 UNKNOWN（→ 按占用算，换绑要人工）。
        typed: String(mark?.provenance ?? '').trim() === 'typed',
      });
      logClassify(dir, classified.evidence);
      state = reuseStateOf(classified.verdict);
      let inputs = null;
      try { inputs = JSON.parse(classified.evidence?.inputs ?? '{}'); } catch { inputs = null; }
      if (state === REUSE_STATES.DEAD) why = 'E2 有结算式结束记录';
      else if (state === REUSE_STATES.UNKNOWN) why = missingEvidence(inputs ?? {}).text.join('；');
      else why = '';
    }
    rows.push({ id: String(item?.id ?? ''), childId, state, at, why });
  }
  return {
    rows,
    occupied: rows.filter((row) => occupiesSlot(row.state)).length,
    dead: rows.filter((row) => row.state === REUSE_STATES.DEAD),
  };
}
