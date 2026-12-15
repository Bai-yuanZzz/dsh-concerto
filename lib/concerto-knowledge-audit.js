/**
 * concerto / concerto-knowledge-audit
 *
 * 知识库的查询与审计（#116 从 concerto-knowledge.js 原样搬出，纯搬家）：
 * `listKnowledge`（相关性排序/过滤）、`archiveStale`（降级）、`auditKnowledge`（归宿校验）、
 * `promotionCandidates`（升格候选）。
 */
import { loadConstraints } from './concerto-constraints.js';
import { INPUT_SENSITIVE } from './concerto-gate-policy.js';
import { resolveMemoryRootDir } from './concerto-memory-events.js';
import { STALE_DAYS } from './concerto-knowledge-base.js';
import {
  readKnowledge, writeStore, withWriteLock, normalizeTags, normalizeRepo, intersects,
} from './concerto-knowledge-store.js';

/** 升格门槛（#73）：@nongate 经验复发达到这个数才值得铸单升格成机器判据。 */
export const PROMOTE_MIN = 2;

/**
 * 复发计数（#73）：source[] 里**不同**非空 issue 的数量。派生值，不落字段（不加 recurrence，
 * 不动 hits 语义 —— 加字段要走 normalizeItem 白名单，漏加就是 #42/#43 的静默丢字段重演）。
 */
export function recurrenceOf(item) {
  const list = Array.isArray(item?.source) ? item.source : [];
  return new Set(list.map((s) => String(s?.issue ?? '').trim()).filter(Boolean)).size;
}

/**
 * 列知识条目。
 *
 * 排序：hits 降序 → lastUsedAt 降序 → createdAt 降序。`items` 是 push 序，
 * 直接 slice 等于「永远只注入最早那几条」，新经验永远进不了 prompt。
 *
 * @param {string} root 仓库根
 * @param {{tags?:string[], repos?:string[], roles?:string[], status?:string, limit?:number}} [opts]
 * @returns {Promise<{version:number, items:object[], corrupt?:boolean}>}
 */
export async function listKnowledge(root, { tags, repos, roles, blame, status, limit } = {}) {
  const store = await readKnowledge(root);
  const wantTags = normalizeTags(tags);
  const wantRepos = (Array.isArray(repos) ? repos : []).map(normalizeRepo).filter(Boolean);
  // 角色维度读 source[].role：harvest 产出的 tags 只有手写 #tag + folders 末段，
  // 永不含角色名 —— 拿 tags 当角色过滤是死条件（第二版审校 #1）。
  const wantRoles = (Array.isArray(roles) ? roles : []).map((r) => String(r ?? '').trim()).filter(Boolean);
  const wantStatus = String(status ?? '').trim();
  let items = store.items;
  if (wantStatus) items = items.filter((i) => i.status === wantStatus);
  // 仓库维度（#33）：条目 repos 为空 = 「通用」（旧条目、手写口述、无归属仓库的经验），
  // 任何 repo 查询都能注入；不是「没命中」。要清掉它们必须显式改数据，不能靠过滤静默丢。
  if (wantRepos.length) items = items.filter((i) => i.repos.length === 0 || intersects(i.repos, wantRepos));
  // tags 与 roles 各是一道独立的闸（跟 repos 同口径，都是「收窄」不是「放宽」）。
  if (wantTags.length) items = items.filter((i) => intersects(i.tags, wantTags));
  // 归因维度（#92）：`lead/dispatch` 或只写 `lead`。unknown 条目只能显式按 unknown 查。
  const wantBlame = String(blame ?? '').trim().toLowerCase();
  if (wantBlame) {
    const [bRole, bStage = ''] = wantBlame.split('/').map((s) => s.trim()).filter(Boolean);
    items = items.filter((i) => i.blame?.role === bRole && (!bStage || i.blame?.stage === bStage));
  }
  if (wantRoles.length) {
    items = items.filter((i) => intersects(
      (Array.isArray(i.source) ? i.source : []).map((s) => String(s?.role ?? '').trim()).filter(Boolean),
      wantRoles,
    ));
  }
  items = [...items].sort((a, b) => (
    (Number(b.hits) || 0) - (Number(a.hits) || 0)
    || recurrenceOf(b) - recurrenceOf(a) // hits 打平时反复翻车的排前面
    || (Date.parse(b.lastUsedAt) || 0) - (Date.parse(a.lastUsedAt) || 0)
    || (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
  ));
  const n = Number(limit);
  if (Number.isFinite(n) && n > 0) items = items.slice(0, n);
  return { ...store, items };
}

/** 超过 days 天未命中的条目降级为 stale（不删，仍可 list 到）。 */
export function archiveStale(root, days = STALE_DAYS) {
  const nDays = Number.isFinite(Number(days)) ? Math.max(0, Number(days)) : STALE_DAYS;
  const cutoff = Date.now() - nDays * 86400000;
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    let n = 0;
    for (const item of store.items) {
      if (item.status === 'stale') continue;
      // 复发 ≥ PROMOTE_MIN 的不降级：等着升格的经验不能被 90 天沉底静默埋掉。
      if (recurrenceOf(item) >= PROMOTE_MIN) continue;
      const last = Date.parse(item.lastUsedAt || item.createdAt);
      if (Number.isFinite(last) && last < cutoff) {
        item.status = 'stale';
        n += 1;
      }
    }
    if (n) await writeStore(root, store);
    return n;
  });
}

/**
 * 归宿校验（#72）：`@gate:<id>` 必须指向真实判据（BUILTIN + 项目层 + 规则层派生），
 * `@nongate:` 只要求写了为什么。两者都没写的只计数（存量 98 条全是这一类，不能算错）。
 * @param {string} root 仓库根
 * @returns {{invalidGate:{id,rule,gate}[], unclassified:number, total:number, gates:string[]}}
 */
export async function auditKnowledge(root) {
  const store = await readKnowledge(root);
  const { items: defs } = loadConstraints(String(resolveMemoryRootDir(root) ?? ''));
  const gates = defs.map((d) => String(d.id)).filter(Boolean);
  const ids = new Set(gates);
  // 假闸重放验证（#73）：判据 id 存在但挡不住合并 = 指着一道挡不住合并的闸说「这条我堵了」。
  // 挡不挡得住看合并闸的实际判定（lib/concerto-gate-policy.js），不是看 level：
  //   FAIL → 直接拒；WARN 且命中 INPUT_SENSITIVE → 转 APPROVING 也拒。只有其余 WARN 才真放行。
  // 与 invalidGate 互斥：不存在的仍进 invalidGate，存在但弱才进 weakGate。
  const levels = new Map(defs.map((d) => [String(d.id), String(d.level ?? 'WARN').toUpperCase()]));
  const blocksMerge = (id, level) => level === 'FAIL' || INPUT_SENSITIVE.includes(String(id));
  const invalidGate = [];
  const weakGate = [];
  let unclassified = 0;
  // 归因统计（#92）：byBlame 按 role/stage 计数；unknownShare = 归不出来的占比
  //（阈值 0.2 以下才允许后续上 LLM 精判——先用确定性信号把能归的归完）。
  const byBlame = {};
  let unknownCount = 0;
  const invalidBlame = [];
  for (const item of store.items) {
    const key = item.blame ? `${item.blame.role}/${item.blame.stage}` : 'unattributed';
    byBlame[key] = (byBlame[key] ?? 0) + 1;
    if (item.blame?.role === 'unknown') unknownCount += 1;
    if (item.invalidBlame) invalidBlame.push({ id: item.id, rule: item.rule, invalidBlame: item.invalidBlame });
    if (item.gate) {
      if (!ids.has(item.gate)) invalidGate.push({ id: item.id, rule: item.rule, gate: item.gate });
      else if (!blocksMerge(item.gate, levels.get(item.gate))) {
        weakGate.push({ id: item.id, rule: item.rule, gate: item.gate, level: levels.get(item.gate) });
      }
    } else if (!item.nongate) {
      unclassified += 1;
    }
  }
  const total = store.items.length;
  return {
    invalidGate, weakGate, unclassified, total, gates,
    byBlame, unknownShare: total ? unknownCount / total : 0, invalidBlame,
  };
}

/**
 * 升格候选（#73）：@nongate 且复发 ≥ min 的经验 —— 机器判不了但反复翻车，值得铸单写成判据。
 * @gate 条目永不入选：它已有机器闸，再来一遍是重复劳动。
 * #92：流程/环境归因（lead/gate）与归不出来的（unknown）也不入选——这类铸成代码判据
 * 只会造出永远不命中的闸；走流程闸或 rules.json。
 * @param {string} root 仓库根
 * @param {{min?:number}} [opts]
 * @returns {Promise<object[]>}
 */
export async function promotionCandidates(root, { min = PROMOTE_MIN } = {}) {
  const n = Number.isFinite(Number(min)) && Number(min) > 0 ? Number(min) : PROMOTE_MIN;
  const store = await readKnowledge(root);
  return store.items.filter((i) => i.nongate && recurrenceOf(i) >= n
    && !['lead', 'gate', 'unknown'].includes(i.blame?.role));
}
