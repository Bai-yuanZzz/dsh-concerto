/**
 * concerto / concerto-knowledge-audit
 *
 * 知识库的查询与审计（#116 从 concerto-knowledge.js 原样搬出，纯搬家）：
 * `listKnowledge`（相关性排序/过滤）、`archiveStale`（降级）、`auditKnowledge`（归宿校验）、
 * `promotionCandidates`（升格候选）。
 */
import { resolveMemoryRootDir } from './concerto-memory-events.js';
import { mainWorktreeOf } from './concerto-ledger-root.js';
import { STALE_DAYS } from './concerto-knowledge-base.js';
import {
  readKnowledge, writeStore, withWriteLock, normalizeTags, normalizeRepo, intersects,
  PROMOTION_ACTIVE_STATES, promotePromotionForIssue, retirePromotionForIssue, isActiveBlocked,
} from './concerto-knowledge-store.js';
import { gatesProducedByMerge, hasCommitObject, fetchCommitObject, materializeCommitTree } from './concerto-gate-provenance.js';
import { getIssue } from './concerto-store.js';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 升格门槛（#73）：@nongate 经验复发达到这个数才值得铸单升格成机器判据。 */
export const PROMOTE_MIN = 2;
/** 升格候选读模型上限（#323）：固定可见、有界、确定性排序。 */
export const PROMOTION_LIMIT = 20;
/** 可升格归因角色白名单（#323）：流程/环境/未归因不进代码判据。 */
const PROMOTABLE_ROLES = ['planner', 'implementer', 'reviewer', 'auditor'];
/** 可升格归因来源：只有确定的 asserted / signal 才算数；implied/unknown 待归因。 */
const PROMOTABLE_SOURCES = ['asserted', 'signal'];
const PROMOTABLE_STATUSES = ['active', 'verified'];
const CONSTRAINT_CLI = fileURLToPath(new URL('./constraint-cli.mjs', import.meta.url));
function replayCliFor(rulesRoot) {
  const root = String(rulesRoot ?? '').trim();
  if (root) {
    const trusted = join(root, 'lib', 'constraint-cli.mjs');
    if (existsSync(trusted)) return trusted;
  }
  return CONSTRAINT_CLI;
}

/**
 * 复发计数（#73）：source[] 里**不同**非空 issue 的数量。派生值，不落字段（不加 recurrence，
 * 不动 hits 语义 —— 加字段要走 normalizeItem 白名单，漏加就是 #42/#43 的静默丢字段重演）。
 */
export function recurrenceOf(item) {
  const keys = Array.isArray(item?.sourceKeys)
    ? item.sourceKeys.map((k) => String(k ?? '').trim()).filter(Boolean)
    : null;
  if (keys && keys.length) return new Set(keys).size;
  // 兼容旧对象（手工构造/存量未归一）：按 (repo, issue) 派生；空 issue 无显式 key 不计。
  const list = Array.isArray(item?.source) ? item.source : [];
  const repos = Array.isArray(item?.repos) ? item.repos : [];
  const fallbackRepo = repos.length === 1 ? normalizeRepo(repos[0]) : '';
  const out = new Set();
  for (const s of list) {
    const explicit = String(s?.key ?? '').trim();
    if (explicit) { out.add(explicit); continue; }
    const issue = String(s?.issue ?? '').trim();
    if (!issue) continue;
    out.add(`${normalizeRepo(s?.repo ?? '') || fallbackRepo}#${issue}`);
  }
  return out.size;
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
      if (!PROMOTABLE_STATUSES.includes(item.status)) continue;
      // #323：过期只看验证时间，复发不免死；lastUsedAt 是使用时间不是验证时间，不能拿它续命。
      const last = Date.parse(item.lastVerifiedAt || item.createdAt);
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
function hardeningList(items) {
  const out = [];
  for (const item of items) {
    const h = item?.hardening;
    if (!h || h.state !== 'candidate') continue;
    out.push({
      id: item.id, rule: item.rule, gate: h.gate, reason: h.reason, evidenceId: h.evidenceId || item.id, at: h.at,
    });
  }
  return out.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) || String(a.id).localeCompare(String(b.id)));
}

/** 弱闸退回后留下的「把闸变硬」候选（#323）：判据加固后可重新挂回 @gate。 */
export async function hardeningCandidates(root) {
  const store = await readKnowledge(root);
  return hardeningList(store.items);
}

/**
 * 负例/正例重放在独立进程里跑真实入口：读可信 rulesRoot 的判据，夹具仓当被测 diffRoot（#323）。
 * 合并钩子回填 promotion.gateIds 也走同一份验证口径（#323 第三轮审校）。
 */
export function replayGate(rulesRoot, gateId) {
  try {
    const res = spawnSync(process.execPath, [replayCliFor(rulesRoot)], {
      input: JSON.stringify({ mode: 'replay', rulesRoot, gateId }),
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 8 * 1024 * 1024,
    });
    // 判不了 ≠ 弱闸：跑不起来/输出坏 → unverified，不改写持久状态（#323 审校）。
    if (res.status !== 0) return { status: 'unverified', red: false, reason: `REPLAY_EXIT_${res.status ?? 'ERR'}` };
    let out;
    try {
      out = JSON.parse(String(res.stdout ?? '').trim() || '{}');
    } catch {
      return { status: 'unverified', red: false, reason: 'REPLAY_BAD_JSON' };
    }
    const catalog = Array.isArray(out?.catalog) ? out.catalog : undefined;
    const snap = catalog ? { catalog } : {};
    if (out.status === 'unverified') {
      return { ...snap, status: 'unverified', red: false, reason: String(out.reason || 'UNVERIFIED') };
    }
    if (out.status === 'red' && out.red === true) return { ...snap, status: 'red', red: true, reason: '', positive: out.positive };
    if (out.status === 'not_red') return { ...snap, status: 'not_red', red: false, reason: String(out.reason || 'NEGATIVE_NOT_RED') };
    return { ...snap, status: 'unverified', red: false, reason: `REPLAY_BAD_STATUS_${out.status ?? 'NONE'}` };
  } catch (error) {
    return { status: 'unverified', red: false, reason: `REPLAY_ERROR_${error?.code ?? 'UNKNOWN'}` };
  }
}

// 重放结果缓存（#323 审计）：key = 可信根 + 判据/策略文件指纹 + 重放实现 + gateId。
// 只缓存带回 catalog 的确定结果；spawn 失败/坏输出不缓存，下次仍可恢复。
const REPLAY_CACHE_MAX = 256;
const replayCache = new Map();
const replayFnIds = new WeakMap();
let replayFnSeq = 0;
function replayFnId(fn) {
  if (fn === replayGate) return 'real';
  let id = replayFnIds.get(fn);
  if (!id) { id = `fn-${++replayFnSeq}`; replayFnIds.set(fn, id); }
  return id;
}
function hashDirTree(hash, dir, prefix = '') {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) hashDirTree(hash, abs, rel);
    else if (entry.isFile()) {
      try { hash.update(rel); hash.update(readFileSync(abs)); } catch { /* 读不到就跳过该文件 */ }
    }
  }
}
function gateFilesFingerprint(rulesRoot) {
  const root = String(rulesRoot ?? '');
  const hash = createHash('sha256');
  hash.update(root);
  // 指纹必须覆盖实际执行的 runner（可信根 CLI 或回退到本模块目录的 CLI），
  // 否则 fallback runner 变更后缓存会继续返回旧判定（#323 第 11 轮审计）。
  const cli = replayCliFor(root);
  hash.update('runner:');
  hash.update(cli);
  const runnerLib = dirname(cli);
  if (resolve(runnerLib) !== resolve(join(root, 'lib'))) {
    hash.update(runnerLib);
    hashDirTree(hash, runnerLib);
  }
  // 覆盖全部 lib 实现（constraint-engine/load/diff/util/shell-scan、rules、workspace 等）
  // 与动态规则源 rules.json：同进程升级判据或新增规则后缓存必须失效（#323 第 10 轮审校）。
  hashDirTree(hash, join(root, 'lib'));
  for (const rel of [
    'docs/constraints.md',
    'scripts/self-check-constraints.mjs',
    '.Concerto/memory/rules.json',
  ]) {
    try { hash.update(rel); hash.update(readFileSync(join(root, rel))); } catch { /* 不存在则跳过 */ }
  }
  return hash.digest('hex');
}
function cachedReplay(rulesRoot, gateId, run) {
  const key = `${String(rulesRoot)}\0${gateFilesFingerprint(rulesRoot)}\0${replayFnId(run)}\0${String(gateId)}`;
  if (replayCache.has(key)) return replayCache.get(key);
  const rep = run(rulesRoot, gateId);
  if (Array.isArray(rep?.catalog)) {
    if (replayCache.size >= REPLAY_CACHE_MAX) replayCache.delete(replayCache.keys().next().value);
    replayCache.set(key, rep);
  }
  return rep;
}

/**
 * 归宿校验（#72/#323）：@gate 必须指向存在的判据，并且该判据的负例重放要真变红（挡得住合并）。
 * 弱闸/无效闸自动降回 @nongate 候选（写回，不静默赖在 @gate 上）。
 */
export async function auditKnowledge(root, { resolveMainWorktree = mainWorktreeOf, replay = replayGate } = {}) {
  const store = await readKnowledge(root);
  const total = store.items.length;
  // 归因统计（#92）：byBlame 按 role/stage 计数；unknownShare = 归不出来的占比
  //（阈值 0.2 以下才允许后续上 LLM 精判——先用确定性信号把能归的归完）。
  const byBlame = {};
  let unknownCount = 0;
  const invalidBlame = [];
  const gatedItems = [];
  let unclassified = 0;
  for (const item of store.items) {
    const key = item.blame ? `${item.blame.role}/${item.blame.stage}` : 'unattributed';
    byBlame[key] = (byBlame[key] ?? 0) + 1;
    if (item.blame?.role === 'unknown') unknownCount += 1;
    if (item.invalidBlame) invalidBlame.push({ id: item.id, rule: item.rule, invalidBlame: item.invalidBlame });
    if (item.gate) gatedItems.push(item);
    else if (!item.nongate) unclassified += 1;
  }
  const base = {
    unclassified, total, byBlame, unknownShare: total ? unknownCount / total : 0, invalidBlame,
  };
  // 可信 rulesRoot：主工作树（合并目标）或确认的非 git 目录根。解析失败不能退回 root ——
  // 那会加载被测副本自己的判据，弱闸判定被自证循环绕过（#323 复审）。
  const catalogOf = (rep, out = new Set()) => {
    for (const d of Array.isArray(rep?.catalog) ? rep.catalog : []) {
      const id = String(d?.id ?? '').trim();
      if (id) out.add(id);
    }
    return out;
  };
  const unresolved = (reason, rulesRoot = '') => {
    // gates 是判据清单展示口径（#323 审校：仍要返回全部判据 id）；只读清单仍走盘上现读。
    // 可信根解析失败只影响「弱/无效闸判定」——那些条目已全部进 unverifiedGate。
    const listRoot = String(resolveMemoryRootDir(root) ?? root);
    let gates = [];
    try { gates = [...catalogOf(cachedReplay(listRoot, '__catalog__', replay))]; } catch { /* 清单拿不到就空 */ }
    return {
      ...base,
      invalidGate: [],
      weakGate: [],
      unverifiedGate: gatedItems.map((item) => ({
        id: item.id, rule: item.rule, gate: item.gate, level: null, reason,
      })),
      gates,
      rulesRoot,
      rootError: reason,
      hardeningCandidates: hardeningList(store.items),
    };
  };
  let main;
  try {
    main = resolveMainWorktree(root);
    if (typeof main !== 'string') throw new Error('主工作树解析未返回路径');
  } catch (error) {
    return unresolved(`TRUSTED_ROOT_UNRESOLVED:${error?.message ?? error}`);
  }
  const trustedRulesRoot = String(main || resolveMemoryRootDir(root) || root);
  const replays = new Map();
  const verifyGate = (gateId) => {
    if (!replays.has(gateId)) replays.set(gateId, cachedReplay(trustedRulesRoot, gateId, replay));
    return replays.get(gateId);
  };
  // 父进程的 id/level 只能来自子进程同一次重放带回来的 catalog 快照（#323）：
  // 不允许父进程用模块缓存里的 loadConstraints 统计，否则盘上新判据与统计会各说各话。
  for (const gateId of new Set(gatedItems.map((item) => item.gate))) verifyGate(gateId);
  // 无 gate 条目时也探一次 catalog，恢复「总是返回全部判据 id」的读面口径。
  if (!gatedItems.length) verifyGate('__catalog__');
  const catalog = new Map();
  for (const rep of replays.values()) {
    for (const d of Array.isArray(rep.catalog) ? rep.catalog : []) {
      const id = String(d?.id ?? '').trim();
      if (id) catalog.set(id, String(d?.level ?? 'WARN').toUpperCase());
    }
  }
  const levelOf = (rep, gateId) => {
    const hit = (Array.isArray(rep.catalog) ? rep.catalog : []).find((d) => String(d?.id) === String(gateId));
    return String(hit?.level ?? catalog.get(gateId) ?? 'WARN').toUpperCase();
  };
  const gates = [...catalog.keys()];
  const invalidGate = [];
  const weakGate = [];
  const unverifiedGate = [];
  const demote = new Map();
  for (const item of gatedItems) {
    const rep = verifyGate(item.gate);
    if (!Array.isArray(rep.catalog)) {
      unverifiedGate.push({ id: item.id, rule: item.rule, gate: item.gate, level: null, reason: rep.reason || 'NO_CATALOG' });
      continue;
    }
    const exists = rep.catalog.some((d) => String(d?.id) === String(item.gate));
    if (!exists) {
      invalidGate.push({ id: item.id, rule: item.rule, gate: item.gate });
      demote.set(item.id, { gate: item.gate, note: `原 @gate:${item.gate} 不存在（无效闸），已退回 nongate 候选` });
      continue;
    }
    const level = levelOf(rep, item.gate);
    if (rep.status === 'not_red') {
      const why = rep.reason || 'NEGATIVE_NOT_RED';
      weakGate.push({ id: item.id, rule: item.rule, gate: item.gate, level, reason: why });
      demote.set(item.id, {
        gate: item.gate,
        note: `原 @gate:${item.gate} 是弱闸（${why}），已退回 nongate 候选，待把闸变硬`,
        hardening: { gate: item.gate, reason: why },
      });
    } else if (rep.status === 'unverified') {
      unverifiedGate.push({ id: item.id, rule: item.rule, gate: item.gate, level, reason: rep.reason });
    } else if (!rep.positive?.checked) {
      unverifiedGate.push({ id: item.id, rule: item.rule, gate: item.gate, level, reason: 'NO_POSITIVE_FIXTURE' });
    } else if (!rep.positive.pass) {
      unverifiedGate.push({ id: item.id, rule: item.rule, gate: item.gate, level, reason: rep.positive.reason || 'POSITIVE_FIXTURE_FAILED' });
    }
  }
  const skippedDemote = new Map();
  if (demote.size) {
    try {
      await withWriteLock(root, async () => {
        const fresh = await readKnowledge(root);
        let changed = false;
        for (const it of fresh.items) {
          const d = demote.get(it.id);
          if (!d) continue;
          // 锁内比对原 gate（#323 审计）：审计重放期间条目可能被 promote 换上新闸，
          // 不一致就跳过，绝不能把并发换上的新闸删掉。
          if (!it.gate || it.gate !== d.gate) { skippedDemote.set(it.id, it.gate ?? null); continue; }
          if (d.hardening) {
            it.hardening = {
              gate: d.gate, state: 'candidate', reason: d.hardening.reason, evidenceId: it.id, at: new Date().toISOString(),
            };
          }
          // 降级后原 promoted 条目必须能重新进候选（#323 审计）：退回 active + promotion retired。
          if (it.status === 'promoted') it.status = 'active';
          if (it.promotion && it.promotion.state === 'promoted') {
            it.promotion = { ...it.promotion, state: 'retired', reason: `归宿审计降级：原 @gate:${d.gate} 未通过重放或不存在` };
          }
          delete it.gate;
          if (!it.nongate) it.nongate = d.note;
          changed = true;
        }
        if (changed) await writeStore(root, fresh);
      });
    } catch (error) {
      // 读面不能被写失败带崩（#323 审校）：降级没落盘就不声称已退回，移出弱/无效闸、转 unverified 留痕。
      const why = `DEMOTE_WRITE_FAILED:${String(error?.message ?? error).slice(0, 120)}`;
      for (const it of gatedItems) {
        if (!demote.has(it.id) || skippedDemote.has(it.id)) continue;
        const wi = weakGate.findIndex((x) => x.id === it.id);
        if (wi >= 0) weakGate.splice(wi, 1);
        const ii = invalidGate.findIndex((x) => x.id === it.id);
        if (ii >= 0) invalidGate.splice(ii, 1);
        unverifiedGate.push({ id: it.id, rule: it.rule, gate: it.gate, level: null, reason: why });
      }
    }
  }
  // 并发改闸/摘闸的条目不再声称为弱/无效闸：移出本次审计结果并如实记 unverified。
  for (const [id, newGate] of skippedDemote) {
    const it = gatedItems.find((x) => x.id === id);
    if (!it) continue;
    const wi = weakGate.findIndex((x) => x.id === id);
    if (wi >= 0) weakGate.splice(wi, 1);
    const ii = invalidGate.findIndex((x) => x.id === id);
    if (ii >= 0) invalidGate.splice(ii, 1);
    if (newGate) unverifiedGate.push({ id: it.id, rule: it.rule, gate: newGate, level: null, reason: 'GATE_CHANGED_DURING_AUDIT' });
  }
  return {
    ...base, invalidGate, weakGate, unverifiedGate, gates, rulesRoot: trustedRulesRoot,
    hardeningCandidates: await hardeningCandidates(root),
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
export function promotionExclusion(item, { min = PROMOTE_MIN } = {}) {
  const n = Number.isFinite(Number(min)) && Number(min) > 0 ? Number(min) : PROMOTE_MIN;
  if (!item) return '没有这条知识';
  if (!item.nongate) return '没有 @nongate: 归宿（已有机器闸或无归宿，不该重复升格）';
  if (isActiveBlocked(item)) {
    return `条目处于阻断态（${String(item.blockedReason ?? '').trim()}），不进升格候选`;
  }
  const state = String(item.promotion?.state ?? '').trim();
  if (state && PROMOTION_ACTIVE_STATES.includes(state)) {
    return `已关联升格单 #${item.promotion.issueId || '?'}（${state}），不重复升格`;
  }
  if (!PROMOTABLE_STATUSES.includes(item.status)) return `状态 ${item.status} 不进升格候选`;
  if (recurrenceOf(item) < n) return `复发 ${recurrenceOf(item)} < ${n}`;
  if (!item.blame) return `归因待定（${item.invalidBlame || '没有归因'}）——先归因再升格`;
  if (item.invalidBlame) return `归因无效（${item.invalidBlame}）——待归因`;
  if (!PROMOTABLE_ROLES.includes(item.blame.role)) {
    return `归因是 ${item.blame.role}/${item.blame.stage}（流程/环境或没归出来）——铸成代码判据只会造出永不命中的闸，走流程闸或 rules.json`;
  }
  if (!PROMOTABLE_SOURCES.includes(item.blame.source)) {
    return `归因来源是 ${item.blame.source}（未确认）——补成 asserted/signal 后再升格`;
  }
  return '';
}

export async function promotionCandidates(root, { min = PROMOTE_MIN, limit = PROMOTION_LIMIT } = {}) {
  const n = Number.isFinite(Number(min)) && Number(min) > 0 ? Number(min) : PROMOTE_MIN;
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : PROMOTION_LIMIT;
  const store = await readKnowledge(root);
  return store.items
    .filter((i) => !promotionExclusion(i, { min: n }))
    .sort((a, b) => (
      recurrenceOf(b) - recurrenceOf(a)
      || (Date.parse(b.lastUsedAt) || 0) - (Date.parse(a.lastUsedAt) || 0)
      || (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
      || String(a.id).localeCompare(String(b.id))
    ))
    .slice(0, cap);
}

export const PROMOTION_PENDING_PREFIX = '待验证';
export const PROMOTION_FAILED_PREFIX = '验证未通过';
export const PROMOTION_EXHAUSTED_PREFIX = '验证未完成';
/** 暂时无法验证时的重试节奏与次数上限（#327）：超限落明确原因并退休，条目可再升格。 */
export const PROMOTION_RETRY_INTERVAL_MS = 60_000;
export const PROMOTION_MAX_ATTEMPTS = 5;
// 单飞：同一 root 并发触发（轮询与手动同步撞车）复用同一次重试扫描。
const promotionRetryInFlight = new Map();

/**
 * 重放结果是否算**明确的判据验证失败**（永久）：负例不红/不命中，或正例夹具不通过。
 * unverified（spawn 失败、NO_DEF、缺夹具等）是暂时无法验证，不算永久失败。
 */
function replayDefinitiveFailure(rep) {
  if (!rep) return false;
  if (rep.status === 'not_red') return true;
  return rep.status === 'red' && rep.positive?.checked === true && rep.positive?.pass === false;
}

/**
 * 升格单生命周期唯一入口（#323/#327）：按**落账后**的实际状态推进/退役升格条目。
 * 本地合并结算、远端 PR 合并、标签/取消/失败等所有终态落账入口都调这里。
 *
 * PR 模式远端合并（#327）：本地 main 不 pull，必须取回 mergeCommit 对象并把它的 post-merge 树
 * 落盘当重放规则根（不信任被测分支、也不信任滞后的本地 main）。取回/spawn/NO_DEF/归属不明等
 * 一律算暂时无法验证，保留活跃态 + 重试簿记；只有明确的判据验证失败才退役。
 */
export async function syncPromotionForIssue(root, issueId, row = null, opts = {}) {
  const id = String(issueId ?? '').trim();
  if (!id) return 0;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => opts.now ?? Date.now();
  const maxAttempts = Number.isFinite(Number(opts.maxAttempts)) ? Math.floor(Number(opts.maxAttempts)) : PROMOTION_MAX_ATTEMPTS;
  const retryIntervalMs = Number.isFinite(Number(opts.retryIntervalMs))
    ? Math.max(0, Number(opts.retryIntervalMs))
    : PROMOTION_RETRY_INTERVAL_MS;
  const replay = opts.replay ?? replayGate;
  // 同因判定用稳定原因码（不含外部工具 stderr 文本）：git 报错行序/临时路径会漂移，
  // 拿人读文本做同因相等判断会把同一次失败反复当「新改动」计次（#340）。
  const notePending = (why, cause) => notePromotionPending(root, id, why, {
    now: nowFn, maxAttempts, retryIntervalMs, cause,
  });
  try {
    const current = row ?? await getIssue(root, id);
    if (!current) return 0;
    const status = String(current.status ?? '').trim().toUpperCase();
    const closedReason = String(current.closedReason ?? '').trim();
    if (status !== 'DONE' && status !== 'FAILED') return 0;
    const merged = status === 'DONE' && (closedReason === 'merged' || (current.remoteMerged === true && !!current.mergeCommit));
    if (merged) {
      // 只看仍在升格生命周期里的条目（retired 已退回候选，不参与校验也不该反复 spawn）。
      const linked = (await readKnowledge(root)).items
        .filter((it) => String(it.promotion?.issueId ?? '') === id && PROMOTION_ACTIVE_STATES.includes(it.promotion?.state));
      // 没有关联升格条目就直接早退：普通终态单即使报告带 @gate: 也不该 spawn 重放（#323 审校）。
      if (!linked.length) return 0;
      const clues = [...new Set([...String(current.report ?? '').matchAll(/@gate:([a-z0-9][a-z0-9_-]*)/gi)].map((m) => m[1]))];
      const allCluesIncorporated = (it) => {
        const known = new Set(Array.isArray(it.promotion?.gateIds) ? it.promotion.gateIds.map(String) : []);
        return clues.every((g) => known.has(g));
      };
      // 已 promoted 但报告里还有未纳入 gateIds 的 @gate 线索时不得早退：必须补验并把通过的追加进去（#323 第 11 轮审计）。
      if (linked.every((it) => it.promotion?.state === 'promoted' && !it.hardening && allCluesIncorporated(it))) {
        // #327：清掉残留的待验证 reason/重试簿记，避免 retryPendingPromotions 每轮空扫同一条。
        await clearPromotionPending(root, id);
        return 0;
      }
      const gateIds = [];
      const failed = [];
      const pending = [];
      if (!clues.length) {
        failed.push('报告里没有 @gate 线索');
      } else if (current.remoteMerged === true) {
        const mc = String(current.mergeCommit ?? '').trim();
        // 1) 取回远端合并提交对象（只下对象，不动分支/工作树/main）。
        if (!hasCommitObject(root, mc)) {
          const fetched = fetchCommitObject(root, mc, opts.fetchOptions ?? {});
          if (!fetched.ok) {
            return await notePending(`待验证：远端合并提交取回失败（${fetched.reason || '未知原因'}）`, `fetch-merge-commit:${mc}`);
          }
        }
        // 2) Rebase-and-merge 多提交 PR 还要有原 PR 头提交，才能回溯到 PR 实际基线（见 gatesProducedByMerge）。
        const headSha = String(current.headSha ?? '').trim();
        let headFetchError = '';
        if (headSha && !hasCommitObject(root, headSha)) {
          const fetched = fetchCommitObject(root, headSha, {
            ...(opts.fetchOptions ?? {}),
            pullRequestNumber: current.prNumber ?? '',
          });
          if (!fetched.ok) {
            headFetchError = fetched.reason || '未知原因';
          }
        }
        // 3) 归属核对：只认本合并提交新增/修改过定义的判据。
        const prov = gatesProducedByMerge(root, mc, clues, {
          headSha, baseBranch: current.baseBranch, baseSha: current.baseSha,
        });
        if (!prov.ok) {
          return await notePending(
            headFetchError
              ? `待验证：PR 头提交取回失败（${headFetchError}）`
              : `待验证：判据归属暂时无法核对（${prov.reason || '未知原因'}）`,
            headFetchError ? `fetch-pr-head:${headSha}` : `provenance-unavailable:${mc}`,
          );
        }
        // 4) 用 post-merge 树当可信规则根重放（合并树里的判据/引擎/策略，隔离被测副本与旧 main）。
        let tree = null;
        try {
          tree = materializeCommitTree(root, mc, opts.materializeOptions ?? {});
          if (!tree.ok) {
            return await notePending(`待验证：合并提交树无法落盘（${tree.reason || '未知原因'}）`, `materialize-merge-tree:${mc}`);
          }
          for (const gateId of clues) {
            if (!prov.produced.includes(gateId)) {
              failed.push(`@gate:${gateId} 非本单新增或修改的判据`);
              continue;
            }
            let rep;
            try {
              rep = cachedReplay(tree.dir, gateId, replay);
            } catch (error) {
              pending.push(`@gate:${gateId} 重放异常（${String(error?.message ?? error).slice(0, 120)}）`);
              continue;
            }
            if (rep.status === 'red' && rep.red === true && rep.positive?.checked === true && rep.positive?.pass === true) {
              gateIds.push(gateId);
            } else if (replayDefinitiveFailure(rep)) {
              failed.push(`@gate:${gateId} 未通过可信根重放（${rep.status}${rep.reason ? `：${rep.reason}` : ''}）`);
            } else {
              pending.push(`@gate:${gateId} 暂时无法验证（${rep.status}${rep.reason ? `：${rep.reason}` : ''}）`);
            }
          }
        } finally {
          if (tree?.cleanup) { try { tree.cleanup(); } catch { /* 清理失败不影响结果 */ } }
        }
      } else {
        let trustRoot = null;
        try { trustRoot = mainWorktreeOf(root) || resolveMemoryRootDir(root) || root; } catch { /* 解析不出可信规则根 → 不认任何判据 */ }
        if (!trustRoot) {
          return await notePending('待验证：可信规则根暂时解析失败', 'trust-root-unavailable');
        }
        const prov = gatesProducedByMerge(root, current.mergeCommit, clues, {
          headSha: current.headSha,
          baseBranch: current.baseBranch,
          baseSha: current.baseSha,
        });
        if (!prov.ok) {
          return await notePending(
            `待验证：判据归属暂时无法核对（${prov.reason || '未知原因'}）`,
            `provenance-unavailable:${String(current.mergeCommit ?? '').trim()}`,
          );
        } else {
          for (const gateId of clues) {
            if (!prov.produced.includes(gateId)) {
              failed.push(`@gate:${gateId} 非本单新增或修改的判据`);
              continue;
            }
            try {
              const rep = cachedReplay(trustRoot, gateId, replay);
              if (rep.status === 'red' && rep.red === true && rep.positive?.checked === true && rep.positive?.pass === true) gateIds.push(gateId);
              else if (replayDefinitiveFailure(rep)) failed.push(`@gate:${gateId} 未通过可信根重放（${rep.status}${rep.reason ? `：${rep.reason}` : ''}）`);
              else pending.push(`@gate:${gateId} 暂时无法验证（${rep.status}${rep.reason ? `：${rep.reason}` : ''}）`);
            } catch (error) {
              pending.push(`@gate:${gateId} 重放异常（${String(error?.message ?? error).slice(0, 120)}）`);
            }
          }
        }
      }
      let changed = 0;
      if (gateIds.length) changed += await promotePromotionForIssue(root, id, gateIds);
      const whyFailed = failed.join('；').slice(0, 500);
      const whyPending = pending.join('；').slice(0, 500);
      if (gateIds.length) {
        // #327 审校：部分线索通过不得丢弃其余线索的失败/待验证结果。
        // 失败入 reason（已 promoted 不降级）；待验证入重试簿记（合写时保留失败文本，避免被覆盖）。
        if (whyPending) {
          changed += await notePromotionPending(root, id, whyFailed ? `${whyFailed}；${whyPending}` : whyPending, {
            now: nowFn, maxAttempts, retryIntervalMs, cause: 'replay-pending',
          });
        }
        else if (whyFailed) changed += await notePromotionFailed(root, id, whyFailed);
        return changed;
      }
      if (whyFailed) {
        // 明确的判据验证失败才是永久失败：活跃态退回候选；已 promoted 的补验失败只记原因不降级。
        const retired = await retirePromotionForIssue(root, id, whyFailed);
        const failedPromoted = await notePromotionFailed(root, id, whyFailed);
        return retired + failedPromoted;
      }
      return await notePending(
        `待验证：${whyPending || '没有可验证的判据产出'}`,
        whyPending ? 'replay-pending' : 'no-verifiable-gate',
      );
    }
    return await retirePromotionForIssue(root, id);
  } catch (error) {
    // #327：吞成「无事可做」会让升格关系静默卡在活跃态。先落待验证原因/重试簿记；
    // 连原因都落不下（锁被占或台账 I/O 坏）时把原始错误抛给调用方，不伪装成功。
    try {
      return await notePending(`待验证：升格同步异常（${String(error?.message ?? error).slice(0, 200)}）`, 'sync-exception');
    } catch {
      throw error;
    }
  }
}

/**
 * 暂时无法验证时记原因 + 重试簿记（attempts/lastAttemptAt），保留升格活跃态；不静默吞掉。
 * 超过次数上限：非 promoted 的活跃升格态退回 retired 并落「验证未完成」原因（可再升格）；
 * 已 promoted 的补验只落「验证未通过」原因，保持 promoted 不降级。
 */
async function notePromotionPending(root, issueId, reason, {
  now = Date.now, maxAttempts = PROMOTION_MAX_ATTEMPTS, retryIntervalMs = PROMOTION_RETRY_INTERVAL_MS, cause = '',
} = {}) {
  const raw = String(reason ?? '').trim().slice(0, 460);
  if (!raw) return 0;
  const why = raw.startsWith(PROMOTION_PENDING_PREFIX) ? raw : `${PROMOTION_PENDING_PREFIX}：${raw}`;
  const causeKey = String(cause ?? '').trim().slice(0, 160);
  const nowMs = typeof now === 'function' ? Number(now()) : Number(now);
  const at = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
  const cap = Number.isFinite(Number(maxAttempts)) && Number(maxAttempts) > 0 ? Math.floor(Number(maxAttempts)) : PROMOTION_MAX_ATTEMPTS;
  const interval = Number.isFinite(Number(retryIntervalMs)) ? Math.max(0, Number(retryIntervalMs)) : PROMOTION_RETRY_INTERVAL_MS;
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    let n = 0;
    for (const it of store.items) {
      if (String(it.promotion?.issueId ?? '') !== issueId) continue;
      if (!PROMOTION_ACTIVE_STATES.includes(it.promotion?.state)) continue;
      // 限频（#327 审校）：快照/标题/标签等后续写入也会触发同步，同一间隔内不重复计次，
      // 只在原因确实变了时刷新原因文本；同因（causeKey 相同）时文本漂移不算改动，
      // 否则 5 次快照更新/同一次 git 报错行序漂移就能把待验证条目提前退休（#340）。
      const lastMs = Date.parse(it.promotion.lastAttemptAt ?? '') || 0;
      const due = !lastMs || nowMs - lastMs >= interval;
      if (!due) {
        const sameCause = causeKey
          ? String(it.promotion.pendingCause ?? '') === causeKey
          : it.promotion.reason === why;
        if (!sameCause) {
          const next = { ...it.promotion, reason: why };
          if (causeKey) next.pendingCause = causeKey; else delete next.pendingCause;
          it.promotion = next;
          n += 1;
        }
        continue;
      }
      const attempts = (Number(it.promotion.attempts) || 0) + 1;
      if (attempts > cap) {
        const prefix = it.promotion.state === 'promoted' ? PROMOTION_FAILED_PREFIX : PROMOTION_EXHAUSTED_PREFIX;
        const over = `${prefix}：重试 ${attempts} 次仍无法验证（${why.slice(0, 400)}）`.slice(0, 500);
        const next = { ...it.promotion, reason: over };
        delete next.pendingCause;
        if (it.promotion.state !== 'promoted') next.state = 'retired';
        delete next.attempts;
        delete next.lastAttemptAt;
        it.promotion = next;
        n += 1;
        continue;
      }
      const next = { ...it.promotion, reason: why, attempts, lastAttemptAt: at };
      if (causeKey) next.pendingCause = causeKey; else delete next.pendingCause;
      it.promotion = next;
      n += 1;
    }
    if (n) await writeStore(root, store);
    return n;
  });
}

/** 终态已完全纳入的条目：清掉残留的待验证 reason 与重试簿记（promoted 无变化时不算失败）。 */
async function clearPromotionPending(root, issueId) {
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    let n = 0;
    for (const it of store.items) {
      if (String(it.promotion?.issueId ?? '') !== issueId) continue;
      const reason = String(it.promotion?.reason ?? '');
      const hasRetry = it.promotion?.attempts !== undefined || it.promotion?.lastAttemptAt !== undefined;
      if (!reason.startsWith(PROMOTION_PENDING_PREFIX) && !hasRetry) continue;
      if (reason && !reason.startsWith(PROMOTION_PENDING_PREFIX)) continue; // 永久失败原因不清
      const next = { ...it.promotion };
      delete next.reason;
      delete next.pendingCause;
      delete next.attempts;
      delete next.lastAttemptAt;
      it.promotion = next;
      n += 1;
    }
    if (n) await writeStore(root, store);
    return n;
  });
}

/** 已 promoted 条目补验新线索失败：保留 promoted 状态/status，只把失败原因记进 promotion.reason。 */
async function notePromotionFailed(root, issueId, why0) {
  const why = `验证未通过：${String(why0 ?? '').trim().slice(0, 480)}`;
  if (why === '验证未通过：') return 0;
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    let n = 0;
    for (const it of store.items) {
      if (String(it.promotion?.issueId ?? '') !== issueId) continue;
      if (it.promotion?.state !== 'promoted') continue;
      if (it.promotion.reason === why) continue;
      it.promotion = { ...it.promotion, reason: why };
      delete it.promotion.pendingCause;
      delete it.promotion.attempts;
      delete it.promotion.lastAttemptAt;
      n += 1;
    }
    if (n) await writeStore(root, store);
    return n;
  });
}

/**
 * 周期重试扫描（#327）：暂时无法验证的升格关系在后续轮询里自愈（取回对象失败、重放 spawn 失败、
 * 规则根滞后等）。单飞 + 限频（PROMOTION_RETRY_INTERVAL_MS）+ 次数上限（attempts 超过
 * PROMOTION_MAX_ATTEMPTS 时由 notePromotionPending 落明确原因并退休）；永久失败原因不再重试。
 * 由 GitHub 轮询周期（runGithubSync 末尾）调用。
 */
export function retryPendingPromotions(root, { issueStore = {}, now = Date.now, retryIntervalMs = PROMOTION_RETRY_INTERVAL_MS, maxAttempts = PROMOTION_MAX_ATTEMPTS } = {}) {
  const key = String(root ?? '');
  if (!key) return Promise.resolve({ retried: 0, changed: 0, ids: [] });
  if (promotionRetryInFlight.has(key)) return promotionRetryInFlight.get(key);
  const get = issueStore.getIssue ?? getIssue;
  const nowMs = () => { const v = typeof now === 'function' ? Number(now()) : Number(now); return Number.isFinite(v) ? v : Date.now(); };
  const interval = Number.isFinite(Number(retryIntervalMs)) ? Math.max(0, Number(retryIntervalMs)) : PROMOTION_RETRY_INTERVAL_MS;
  const run = (async () => {
    let store;
    try { store = await readKnowledge(root); } catch (error) { return { retried: 0, changed: 0, ids: [], error: String(error?.message ?? error) }; }
    const ids = new Set();
    for (const it of store.items) {
      const promo = it.promotion;
      if (!promo || !PROMOTION_ACTIVE_STATES.includes(promo.state)) continue;
      const id = String(promo.issueId ?? '').trim();
      if (!id) continue;
      const reason = String(promo.reason ?? '').trim();
      if (reason.startsWith(PROMOTION_FAILED_PREFIX) || reason.startsWith(PROMOTION_EXHAUSTED_PREFIX)) continue;
      const pendingReason = reason.startsWith(PROMOTION_PENDING_PREFIX);
      const due = () => {
        if (!pendingReason) return true;
        const last = Date.parse(promo.lastAttemptAt ?? '') || 0;
        return !last || nowMs() - last >= interval;
      };
      if (promo.state !== 'promoted') {
        if (pendingReason) {
          if (due()) ids.add(id);
          continue;
        }
        // #327 审校：终态单的活跃升格若无待验证原因（写口同步异常且原因也没落下），
        // 轮询按台账终态自愈；在途单不扫、不计数。
        let row = null;
        try { row = await get(root, id); } catch { row = null; }
        const st = String(row?.status ?? '').trim().toUpperCase();
        if (row && (st === 'DONE' || st === 'FAILED')) ids.add(id);
        continue;
      }
      if (pendingReason) { if (due()) ids.add(id); continue; }
      if (it.hardening) { ids.add(id); continue; }
      if (reason) continue;
      let row = null;
      try { row = await get(root, id); } catch { row = null; }
      if (!row) continue;
      const clues = [...new Set([...String(row.report ?? '').matchAll(/@gate:([a-z0-9][a-z0-9_-]*)/gi)].map((m) => m[1]))];
      const known = new Set((Array.isArray(promo.gateIds) ? promo.gateIds : []).map(String));
      if (clues.some((g) => !known.has(g))) ids.add(id);
    }
    let changed = 0;
    const changedIds = [];
    const failures = [];
    for (const id of ids) {
      let row = null;
      try { row = await get(root, id); } catch (error) { failures.push({ id, error: String(error?.message ?? error) }); continue; }
      if (!row) continue;
      const st = String(row.status ?? '').trim().toUpperCase();
      if (st !== 'DONE' && st !== 'FAILED') continue;
      try {
        const n = await syncPromotionForIssue(root, id, row, { now, maxAttempts, retryIntervalMs });
        if (n) { changed += n; changedIds.push(id); }
      } catch (error) {
        failures.push({ id, error: String(error?.message ?? error) });
      }
    }
    return { retried: ids.size, changed, ids: changedIds, ...(failures.length ? { failures } : {}) };
  })().finally(() => { promotionRetryInFlight.delete(key); });
  promotionRetryInFlight.set(key, run);
  return run;
}
