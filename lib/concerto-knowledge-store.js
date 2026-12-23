/**
 * concerto / concerto-knowledge-store
 *
 * `knowledge.json` 的读写基元（#116 从 concerto-knowledge.js 原样搬出，纯搬家）：
 * 读（缺文件/坏 JSON 降级）、跨进程文件锁 + 原子写，以及条目归一
 * （tags/repos/source/归因/信号白名单）与 `addKnowledge` / `bumpUsed`。
 * 查询与审计在 concerto-knowledge-audit.js。
 */
import {
  copyFileSync, mkdirSync, readFileSync, readdirSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { mkdir as mkdirAsync } from 'node:fs/promises';
import { withFileLock, writeFileAtomicAsync } from './fs-lock.js';
import { KNOWLEDGE_FILE, KNOWLEDGE_SCHEMA, TEXT_JACCARD, TAG_JACCARD, knowledgeFilePath } from './concerto-knowledge-base.js';
import {
  BLAME_ROLES, BLAME_STAGES, BLAME_SOURCES, BLAME_IMPLIED_BY_ROLE, CODE_KIND, blameFromSignal,
} from './concerto-knowledge-blame.js';
import { privateRootOf } from './concerto-private-root.js';
import { validateVerifyRefs, filterSuccessfulVerifyRefs, verifyTargetHash } from './concerto-verify-records.js';
import {
  isKnowledgeMigrationPending, isKnowledgeV2Active,
} from './concerto-knowledge-v2-state.js';

/** 被自动规则预算拒写的教训：知识条目候选队列的阻断原因（#322）。 */
export const AUTO_BUDGET_REASON = 'auto-budget';
/** 候选队列停留时长：14 天没等到规则位就自动出队（教训本体仍留在知识库）。 */
export const AUTO_BUDGET_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** 候选队列条数上限：有界，超了先清掉最老的阻断标记（不删知识条目）。 */
export const AUTO_BUDGET_MAX = 20;
/** source[] 只存最近 N 条展示用；复发计数用完整持久化的 sourceKeys（#323）。 */
export const SOURCE_DISPLAY_MAX = 20;
/** 知识条目状态闭集（#323）：升格候选只认真实验证过的 active/verified。 */
export const KNOWLEDGE_STATUSES = ['draft', 'active', 'verified', 'stale', 'retired', 'promoted'];
/** 未关闭/已验证的升格关系：有这些状态时 promote 幂等拒绝（除非 force）。 */
export const PROMOTION_ACTIVE_STATES = ['opened', 'in_progress', 'verified', 'promoted'];
/** 知识种类闭集（#325，§3.1）。 */
export const KNOWLEDGE_KINDS = ['fact', 'preference', 'invariant', 'problem', 'decision'];
/** 知识层级闭集：仅 repo 可进入仓库公开 KB；workspace/session 私有记忆与 factory 出厂知识不自动公开。 */
export const KNOWLEDGE_LEVELS = ['factory', 'repo', 'workspace', 'session'];
/** 信任来源：observed（执行器记录）/ derived / unverified（外部搜索等）。 */
export const KNOWLEDGE_TRUST = ['observed', 'derived', 'unverified'];

function nowIso() {
  return new Date().toISOString();
}

function normalizeTags(tags) {
  return [...new Set((Array.isArray(tags) ? tags : [])
    .map((t) => String(t ?? '').trim().replace(/^#/, '')).filter(Boolean))];
}

function normalizeRepo(p) {
  return String(p ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function normalizeSource(source, repos = []) {
  const list = Array.isArray(source) ? source : (source ? [source] : []);
  return list
    .filter((s) => s && typeof s === 'object')
    .map((s) => {
      const repo = normalizeRepo(s.repo ?? '') || (repos.length === 1 ? normalizeRepo(repos[0]) : '');
      const key = String(s.key ?? '').trim();
      return {
        ...(repo ? { repo } : {}),
        issue: String(s.issue ?? '').trim(),
        role: String(s.role ?? '').trim(),
        at: String(s.at ?? nowIso()),
        ...(key ? { key } : {}),
      };
    });
}

/** 来源去重键：显式 key 优先（手记可标 hand:<hash>），否则 (repoKey, issueId)；空 issue 不计。 */
function sourceKeyOf(s) {
  const explicit = String(s?.key ?? '').trim();
  if (explicit) return explicit;
  const issue = String(s?.issue ?? '').trim();
  if (!issue) return '';
  return `${normalizeRepo(s?.repo ?? '')}#${issue}`;
}

function normalizeSourceKeys(keys) {
  return [...new Set((Array.isArray(keys) ? keys : []).map((k) => String(k ?? '').trim()).filter(Boolean))];
}

function normalizeFingerprint(fp) {
  if (typeof fp === 'string') return fp.trim() || undefined;
  if (!fp || typeof fp !== 'object') return undefined;
  const out = {};
  for (const k of ['gateId', 'errorCode', 'pathClass', 'commandClass', 'errorSignature']) {
    const v = String(fp[k] ?? '').trim();
    if (v) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizePromotion(promo) {
  if (!promo || typeof promo !== 'object') return undefined;
  const state = String(promo.state ?? '').trim();
  if (!state) return undefined;
  const reason = String(promo.reason ?? '').trim();
  // #327 重试簿记（暂时无法验证的次数/上次尝试时间）：白名单不加就会被静默丢掉。
  const attempts = Number.isFinite(Number(promo.attempts)) && Number(promo.attempts) > 0
    ? Math.floor(Number(promo.attempts))
    : 0;
  const lastAttemptAt = String(promo.lastAttemptAt ?? '').trim();
  // 同因判定用的稳定原因码（#340）：白名单不加会被静默丢掉。
  const pendingCause = String(promo.pendingCause ?? '').trim();
  return {
    state,
    issueId: String(promo.issueId ?? '').trim(),
    at: String(promo.at ?? '').trim(),
    gateIds: normalizeTags(promo.gateIds),
    contentHash: String(promo.contentHash ?? '').trim(),
    ...(reason ? { reason } : {}),
    ...(attempts ? { attempts } : {}),
    ...(lastAttemptAt ? { lastAttemptAt } : {}),
    ...(pendingCause ? { pendingCause } : {}),
  };
}

/**
 * 归因归一（#92）：白名单不加就是静默丢字段（#42/#43 踩过两次）。
 * 已有 blame（采集路径算好的）→ 校验闭集，asserted 必须带证据；没有 → 按 source[].role
 * 派生 implied（存量回填，只够粗筛）；连派生都不中 → unknown/unknown（不许猜）。
 */
function resolveBlame(item) {
  // 无效声明不洗成别的归因（#92 返工三）：invalidBlame 存在（写入被闭集校验拒过）
  // 时读回必须仍是「无归因 + invalidBlame」，不能再按 source[].role 派生 implied。
  if (String(item?.invalidBlame ?? '').trim() && !item?.blame) {
    return { blame: undefined, invalidBlame: String(item.invalidBlame).trim() };
  }
  const raw = item?.blame;
  if (raw && typeof raw === 'object') {
    const role = String(raw.role ?? '').trim();
    const stage = String(raw.stage ?? '').trim();
    const evidence = String(raw.evidence ?? '').trim();
    const source = BLAME_SOURCES.includes(raw.source) ? raw.source : 'asserted';
    if (BLAME_ROLES.includes(role) && BLAME_STAGES.includes(stage)
      && (source !== 'asserted' || evidence)) {
      return { blame: { role, stage, evidence, source }, invalidBlame: '' };
    }
    const why = [BLAME_ROLES.includes(role) ? '' : `角色 ${role} 不在闭集`,
      BLAME_STAGES.includes(stage) ? '' : `阶段 ${stage} 不在闭集`,
      source === 'asserted' && !evidence ? '缺证据' : ''].filter(Boolean).join('；');
    return { blame: undefined, invalidBlame: `@blame:${role}/${stage}（${why || '格式无效'}）` };
  }
  // 信号查表（#92 返工一）：调用方带 signal（通常来自 signalFromIssue）时按码归因，优先于角色缺省。
  const sigBlame = blameFromSignal(item?.signal);
  if (sigBlame) return { blame: sigBlame, invalidBlame: '' };
  // 存量回填（#92 §五）：按 source[].role 派生，标 implied（没有 signal，不是 signal）。
  // source 可能是单对象（normalizeSource 之前的原始入参），先归一成数组。
  const rawSource = item?.source;
  const srcList = Array.isArray(rawSource) ? rawSource : (rawSource && typeof rawSource === 'object' ? [rawSource] : []);
  const roles = srcList.map((s) => String(s?.role ?? '').trim());
  for (const r of roles) {
    const hit = BLAME_IMPLIED_BY_ROLE[r];
    if (hit) return { blame: { role: hit[0], stage: hit[1], evidence: '', source: 'implied' }, invalidBlame: '' };
  }
  return { blame: { role: 'unknown', stage: 'unknown', evidence: '', source: 'unknown' }, invalidBlame: '' };
}

function normalizeSignal(signal) {
  if (!signal || typeof signal !== 'object') return undefined;
  const code = String(signal.code ?? '').trim();
  if (!code) return undefined;
  const kind = String(signal.kind ?? '').trim();
  return { kind: CODE_KIND[code] ?? (kind || 'unknown'), code };
}

function normalizeHardening(h) {
  if (!h || typeof h !== 'object') return undefined;
  const gate = String(h.gate ?? '').trim();
  if (!gate) return undefined;
  return {
    gate,
    state: String(h.state ?? '').trim() || 'candidate',
    reason: String(h.reason ?? '').trim(),
    evidenceId: String(h.evidenceId ?? '').trim(),
    at: String(h.at ?? '').trim(),
  };
}

function normalizeEnv(env) {
  if (!env || typeof env !== 'object') return undefined;
  const out = {};
  for (const k of ['os', 'runtime', 'sandbox', 'network']) {
    const v = String(env[k] ?? '').trim();
    if (v) out[k] = v;
  }
  if (env.versions && typeof env.versions === 'object') {
    const versions = {};
    for (const [k, v] of Object.entries(env.versions)) {
      const text = String(v ?? '').trim();
      if (text) versions[k] = text;
    }
    if (Object.keys(versions).length) out.versions = versions;
  }
  return Object.keys(out).length ? out : undefined;
}

/** 作用域归一（#325 §3.1）：{repos[], folders[], roles[], env}；全空返回 undefined。 */
function normalizeScope(scope) {
  if (!scope || typeof scope !== 'object') return undefined;
  const out = {
    repos: [...new Set((Array.isArray(scope.repos) ? scope.repos : []).map(normalizeRepo).filter(Boolean))],
    folders: normalizeTags(scope.folders),
    roles: normalizeTags(scope.roles),
  };
  const env = normalizeEnv(scope.env);
  if (env) out.env = env;
  return (out.repos.length || out.folders.length || out.roles.length || out.env) ? out : undefined;
}

function normalizeProblem(p) {
  if (!p || typeof p !== 'object') return undefined;
  const out = {};
  for (const k of ['symptom', 'errorSignature', 'rootCause']) {
    const v = String(p[k] ?? '').trim();
    if (v) out[k] = v;
  }
  // solution 区分「缺失」与「空串」：空串是显式值（不回退 detail），缺失键才不回填。
  if (Object.prototype.hasOwnProperty.call(p, 'solution') && p.solution !== undefined && p.solution !== null) {
    out.solution = String(p.solution).trim();
  }
  const env = normalizeEnv(p.env);
  if (env) out.env = env;
  return Object.keys(out).length ? out : undefined;
}

function normalizeFeedback(f) {
  if (!f || typeof f !== 'object') return undefined;
  const out = {};
  for (const k of ['hits', 'failures']) {
    if (Number.isFinite(Number(f[k]))) out[k] = Number(f[k]);
  }
  for (const k of ['lastHitAt', 'lastFailedAt']) {
    const v = String(f[k] ?? '').trim();
    if (v) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeRefs(v) {
  return [...new Set((Array.isArray(v) ? v : []).map((x) => String(x ?? '').trim()).filter(Boolean))];
}

function normalizeNegative(n) {
  if (!n || typeof n !== 'object') return undefined;
  const query = String(n.query ?? '').trim();
  if (!query) return undefined;
  const scope = n.scope && typeof n.scope === 'object' ? n.scope : {};
  const out = {
    query,
    expiresAt: String(n.expiresAt ?? '').trim(),
    evidence: String(n.evidence ?? '').trim(),
    indexVersion: String(n.indexVersion ?? '').trim(),
    scope: {
      repos: [...new Set((Array.isArray(scope.repos) ? scope.repos : []).map(normalizeRepo).filter(Boolean))],
      folders: normalizeTags(scope.folders),
      tags: normalizeTags(scope.tags),
    },
  };
  return out;
}

function normalizeAdrRefs(v) {
  return (Array.isArray(v) ? v : []).filter((r) => r && typeof r === 'object' && String(r.id ?? '').trim())
    .map((r) => ({ id: String(r.id).trim(), hash: String(r.hash ?? '').trim() }));
}

function normalizeItem(item, { fromStore = false } = {}) {
  const at = String(item?.createdAt ?? nowIso());
  const gate = String(item?.gate ?? '').trim();
  const nongate = gate ? '' : String(item?.nongate ?? '').trim();
  const { blame, invalidBlame } = resolveBlame(item);
  // invalidBlame 是审计信号，读回时不能因为重归一化（unknown 兜底）而被洗掉。
  const storedInvalid = invalidBlame || String(item?.invalidBlame ?? '').trim();
  const repos = [...new Set((Array.isArray(item?.repos) ? item.repos : []).map(normalizeRepo).filter(Boolean))];
  const source = normalizeSource(item?.source, repos);
  const explicitKeys = Array.isArray(item?.sourceKeys) ? normalizeSourceKeys(item.sourceKeys) : null;
  const sourceKeys = explicitKeys ?? normalizeSourceKeys(source.map(sourceKeyOf));
  // 旧条目没有持久化 sourceKeys：source[] 可能已被裁剪过，计数只能当下界，不伪造完整计数。
  // 只有从盘上读回的旧条目才可能是下界；新写入的入参没带显式 keys 就是一条完整记录。
  const recurrenceLowerBound = fromStore && ((!explicitKeys && source.length > 0) || item?.recurrenceLowerBound === true);
  const fingerprint = normalizeFingerprint(item?.fingerprint);
  const promotion = normalizePromotion(item?.promotion);
  const hardening = normalizeHardening(item?.hardening);
  const sameCause = String(item?.sameCause ?? '').trim();
  const lastVerifiedAt = String(item?.lastVerifiedAt ?? '').trim();
  const kind = KNOWLEDGE_KINDS.includes(item?.kind) ? item.kind : '';
  const level = KNOWLEDGE_LEVELS.includes(item?.level) ? item.level : '';
  const problem = normalizeProblem(item?.problem);
  const verifyRefs = normalizeRefs(item?.verifyRefs);
  const env = normalizeEnv(item?.env);
  const scope = normalizeScope(item?.scope);
  const feedback = normalizeFeedback(item?.feedback);
  const owner = String(item?.owner ?? '').trim();
  const reviewAfter = String(item?.reviewAfter ?? '').trim();
  const trust = KNOWLEDGE_TRUST.includes(item?.trust) ? item.trust : '';
  const supersedes = normalizeRefs(item?.supersedes);
  const supersededBy = normalizeRefs(item?.supersededBy);
  const negative = normalizeNegative(item?.negative);
  const adrRefs = normalizeAdrRefs(item?.adrRefs);
  const conflict = String(item?.conflict ?? '').trim();
  return {
    id: String(item?.id ?? ''),
    rule: String(item?.rule ?? '').trim(),
    detail: String(item?.detail ?? ''),
    tags: normalizeTags(item?.tags),
    repos,
    source: source.slice(-SOURCE_DISPLAY_MAX),
    sourceKeys,
    ...(recurrenceLowerBound ? { recurrenceLowerBound: true } : {}),
    hits: Number.isFinite(Number(item?.hits)) ? Number(item.hits) : 0,
    status: KNOWLEDGE_STATUSES.includes(item?.status) ? item.status : 'active',
    createdAt: at,
    lastUsedAt: String(item?.lastUsedAt ?? at),
    ...(lastVerifiedAt ? { lastVerifiedAt } : {}),
    ...(fingerprint ? { fingerprint } : {}),
    ...(sameCause ? { sameCause } : {}),
    ...(promotion ? { promotion } : {}),
    ...(hardening ? { hardening } : {}),
    // 归宿（#72）：白名单不加这两行，写回时会被静默丢掉（#42/#43 踩过）。
    ...(gate ? { gate } : {}),
    ...(nongate ? { nongate } : {}),
    // 归因（#92）：blame = 谁在哪个阶段犯错；signal = 归因依据的确定性信号。
    ...(blame ? { blame } : {}),
    ...(storedInvalid ? { invalidBlame: storedInvalid } : {}),
    ...(normalizeSignal(item?.signal) ? { signal: normalizeSignal(item.signal) } : {}),
    // 自动规则预算候选队列（#322）：白名单不加也会被静默丢掉。
    ...(String(item?.blockedReason ?? '').trim() ? { blockedReason: String(item.blockedReason).trim() } : {}),
    ...(String(item?.blockedAt ?? '').trim() ? { blockedAt: String(item.blockedAt).trim() } : {}),
    ...(String(item?.expiresAt ?? '').trim() ? { expiresAt: String(item.expiresAt).trim() } : {}),
    // 问题解决闭环（#325）：这些字段全部走白名单，漏一条写回就丢。
    ...(kind ? { kind } : {}),
    ...(level ? { level } : {}),
    ...(problem ? { problem } : {}),
    ...(verifyRefs.length ? { verifyRefs } : {}),
    ...(env ? { env } : {}),
    ...(scope ? { scope } : {}),
    ...(feedback ? { feedback } : {}),
    ...(owner ? { owner } : {}),
    ...(reviewAfter ? { reviewAfter } : {}),
    ...(trust ? { trust } : {}),
    ...(supersedes.length ? { supersedes } : {}),
    ...(supersededBy.length ? { supersededBy } : {}),
    ...(item?.shareable === true ? { shareable: true } : {}),
    ...(negative ? { negative } : {}),
    ...(adrRefs.length ? { adrRefs } : {}),
    ...(conflict ? { conflict } : {}),
  };
}

function emptyStore(corrupt = false) {
  return { version: KNOWLEDGE_SCHEMA, items: [], ...(corrupt ? { corrupt: true } : {}) };
}

/** 复核时间是否到期：只有可解析且 <= now 的 reviewAfter 才算过期（空/非法不当作过期）。 */
export function isReviewOverdue(item, now = Date.now()) {
  const t = Date.parse(String(item?.reviewAfter ?? '').trim());
  return Number.isFinite(t) && t <= now;
}

/**
 * 读 knowledge.json。缺文件 → 空壳；坏 JSON → 先留 `.bad.<ts>` 备份再返回空壳（corrupt:true），
 * 绝不抛错，也不悄悄覆盖坏文件。
 */
export async function readKnowledge(root) {
  const base = privateRootOf(root);
  if (isKnowledgeV2Active(base)) {
    const { scanV2PrivateEntries, v2ToItem } = await import('./concerto-knowledge-v2.js');
    const scan = scanV2PrivateEntries(base);
    const entries = scan.entries;
    const items = entries
      .map((x) => normalizeItem(v2ToItem(x.entry, x.sidecar, x.body), { fromStore: true }))
      .filter((i) => i.id && i.rule);
    // 坏条目/文件名 id 不符不再静默丢弃：读侧暴露 diagnostics，写路径据此 fail-closed 拒写。
    const store = { version: KNOWLEDGE_SCHEMA, items, ...(scan.errors.length ? { diagnostics: scan.errors } : {}) };
    // 读时 hash 快照（不枚举，避免污染返回值形状）：写回时做乐观并发校验，防止覆盖快照后的外部编辑。
    Object.defineProperty(store, 'entryHashes', {
      value: new Map(entries.map((x) => [x.id, x.entryHash])),
      enumerable: false,
    });
    return store;
  }
  const file = knowledgeFilePath(root);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return emptyStore();
  }
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    const items = Array.isArray(data?.items) ? data.items.map((item) => normalizeItem(item, { fromStore: true })).filter((i) => i.id && i.rule) : [];
    return { version: Number(data?.version) || KNOWLEDGE_SCHEMA, items };
  } catch {
    try {
      // 同一份坏内容反复读会堆一墙备份 —— 已有一份内容相同的就不再建（按内容比，不按时间）。
      const dir = dirname(file);
      const base = `${basename(file)}.bad.`;
      const same = readdirSync(dir).filter((f) => f.startsWith(base)).slice(0, 20)
        .some((f) => {
          try { return readFileSync(join(dir, f), 'utf8') === text; } catch { return false; }
        });
      if (!same) copyFileSync(file, `${file}.bad.${Date.now()}`);
    } catch { /* 备份失败也不能挡住调用方 */ }
    return emptyStore(true);
  }
}

function migrationPendingError() {
  const err = new Error('MIGRATION_PENDING: 知识迁移已进入 pending（待 finalize），旧 knowledge.json 写路径已冻结；请提交公开层后 finalize 或 rollback');
  err.code = 'MIGRATION_PENDING';
  return err;
}

function assertLegacyWritable(base) {
  if (!isKnowledgeV2Active(base) && isKnowledgeMigrationPending(base)) throw migrationPendingError();
}

/** 唯一 tmp（pid + 毫秒 + uuid）+ rename：并发写不会互相截断。 */
async function writeStore(root, store) {
  const base = privateRootOf(root);
  if (isKnowledgeV2Active(base)) {
    const { writeV2PrivateStore } = await import('./concerto-knowledge-v2.js');
    await writeV2PrivateStore(base, store.items, { snapshot: store.entryHashes });
    return;
  }
  assertLegacyWritable(base);
  const file = knowledgeFilePath(root);
  await mkdirAsync(dirname(file), { recursive: true });
  await writeFileAtomicAsync(file, JSON.stringify({ version: KNOWLEDGE_SCHEMA, items: store.items }, null, 2), 'utf8');
}

/** 知识库旧写锁路径（维护窗口扫描从持锁模块列举，不另抄一份）。 */
export function knowledgeStoreLockPath(root) {
  return `${knowledgeFilePath(root)}.lock`;
}

// 跨进程互斥（#323）：并发 add 的读-改-写会互相覆盖，锁目录 + 原子替换兜底。
function withWriteLock(root, fn) {
  try { assertLegacyWritable(privateRootOf(root)); } catch (err) { return Promise.reject(err); }
  const byEnv = Number(process.env.DSH_KNOWLEDGE_LOCK_BUDGET_MS);
  return withFileLock(knowledgeStoreLockPath(root), fn, {
    code: 'KNOWLEDGE_LOCK_TIMEOUT',
    budgetMs: Number.isFinite(byEnv) && byEnv > 0 ? byEnv : 15000,
  });
}

/** 升格幂等键的摘要部分：条目内容指纹（id + 此摘要 = 幂等键）。 */
export function knowledgeContentHash(item) {
  const canonical = JSON.stringify([
    String(item?.rule ?? ''),
    String(item?.detail ?? ''),
    String(item?.nongate ?? ''),
    [...(Array.isArray(item?.tags) ? item.tags : [])].map(String).sort(),
    item?.fingerprint ?? null,
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** 词集：ASCII 词 + CJK 单字与二元组（中文没有空格，只能按字符切）。 */
export function tokenSet(text) {
  const s = String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const out = new Set();
  for (const w of s.split(/\s+/)) {
    if (!w) continue;
    if (/[\u3400-\u9fff]/.test(w)) {
      const chars = [...w];
      for (const c of chars) out.add(c);
      for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1]);
    } else {
      out.add(w);
    }
  }
  return out;
}

export function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function intersects(a, b) {
  const set = new Set(b);
  return a.some((x) => set.has(x));
}

/**
 * 新增或合并一条经验。
 *
 * 去重判据：tags Jaccard ≥0.8 且规则正文词集 Jaccard ≥0.8，再加 repos 判据 ——
 * 但 repos **两边都为空时跳过** repos 判据（`intersects([], [])` 恒 false，
 * 否则手写口述、无 folders 的经验永远合并不上）。一边空一边有仍按「无交集」处理。
 * 命中 → hits+1、lastUsedAt=now、source 追加，不新增。
 *
 * @param {string} root
 * @param {{rule:string, detail?:string, tags?:string[], repos?:string[], source?:object|object[]}} item
 * @returns {Promise<{merged:boolean, item:object}>}
 */
export function addKnowledge(root, item) {
  // 切换后不拒绝高层写：readKnowledge/writeStore 已路由到 v2 私有库，旧 knowledge.json 文件不再被写入。
  if (item && typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, 'verify')) {
    const err = new Error('UNTRUSTED_VERIFY: 调用方不能自带 verify 字段；条目只存 verifyRefs，由唯一验证执行器生成记录');
    err.code = 'UNTRUSTED_VERIFY';
    return Promise.reject(err);
  }
  const input = normalizeItem(item);
  if (!input.rule) return Promise.reject(new Error('knowledge.rule 不能为空'));
  root = privateRootOf(root);
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    const tagsA = new Set(input.tags);
    const textA = tokenSet(input.rule);
    const fpKey = (it) => (it?.fingerprint ? JSON.stringify(it.fingerprint) : '');
    const hit = store.items.find((old) => {
      const repoCompat = (!old.repos.length && !input.repos.length) || intersects(old.repos, input.repos);
      const sameCause = !!input.sameCause && old.sameCause === input.sameCause;
      // 跨仓库同因要显式标记 sameCause 才合并计数（#323）。
      if (!repoCompat && !sameCause) return false;
      // 显式同因优先于指纹差异：同因跨仓复发时两方指纹可能不同，仍合并计数（H2）。
      if (sameCause) return true;
      // 同指纹自动计复发；同义不同指纹不自动合并（H8）。一侧有指纹一侧没有也拒绝：
      // 否则「有指纹的新条」会被文本 Jaccard 合并进手记，伪造复发计数。
      const fpOld = fpKey(old);
      const fpNew = fpKey(input);
      if (fpOld || fpNew) return !!fpOld && !!fpNew && fpOld === fpNew;
      return jaccard(new Set(old.tags), tagsA) >= TAG_JACCARD
        && jaccard(tokenSet(old.rule), textA) >= TEXT_JACCARD;
    });
    // 校验必须绑定最终落盘的 id：新条目用生成 id，合并条目用已存在条目的 id。
    const freshId = `k-${randomUUID().replace(/-/g, '').slice(0, 6)}`;
    const targetId = hit ? hit.id : freshId;
    if (!hit && input.status === 'verified') {
      const v = validateVerifyRefs(root, input.verifyRefs, { id: targetId, hash: verifyTargetHash(input) });
      if (!v.ok) {
        const err = new Error(`VERIFY_REQUIRED: status=verified 需要执行器记录支撑（${v.reason}）`);
        err.code = 'VERIFY_REQUIRED';
        throw err;
      }
    }
    const at = nowIso();
    if (hit) {
      const wasVerified = hit.status === 'verified';
      hit.hits += 1;
      hit.lastUsedAt = at;
      hit.source = [...hit.source, ...input.source].slice(-SOURCE_DISPLAY_MAX);
      hit.sourceKeys = normalizeSourceKeys([...(hit.sourceKeys ?? []), ...(input.sourceKeys ?? [])]);
      if (input.recurrenceLowerBound) hit.recurrenceLowerBound = true;
      hit.tags = [...new Set([...hit.tags, ...input.tags])];
      hit.repos = [...new Set([...hit.repos, ...input.repos])];
      if (!hit.fingerprint && input.fingerprint) hit.fingerprint = input.fingerprint;
      if (!hit.sameCause && input.sameCause) hit.sameCause = input.sameCause;
      if (!hit.lastVerifiedAt && input.lastVerifiedAt) hit.lastVerifiedAt = input.lastVerifiedAt;
      if (input.detail && !hit.detail) hit.detail = input.detail;
      // 归宿不丢：老条目没写、这次写了就补上（互斥，gate 优先）。
      if (!hit.gate && !hit.nongate) {
        if (input.gate) hit.gate = input.gate;
        else if (input.nongate) hit.nongate = input.nongate;
      }
      // 归因升级（#92）：更强来源（asserted > signal > implied > unknown）覆盖弱来源——
      // 老条目按 source 派生的 implied 可以被采集时算出的 signal/asserted 顶掉。
      // 注意 BLAME_SOURCES 数组顺序与强弱相反，rank 用反向序号。
      const rank = (b) => (BLAME_SOURCES.length - 1) - BLAME_SOURCES.indexOf(b?.source ?? 'unknown');
      if (rank(input.blame) > rank(hit.blame)) hit.blame = input.blame;
      if (input.signal && !hit.signal) hit.signal = input.signal;
      if (input.invalidBlame && !hit.blame) hit.invalidBlame = input.invalidBlame;
      if (!hit.kind && input.kind) hit.kind = input.kind;
      if (!hit.level && input.level) hit.level = input.level;
      if (input.problem) {
        hit.problem = { ...(hit.problem ?? {}) };
        for (const [k, v] of Object.entries(input.problem)) {
          if (v && (!Array.isArray(v) || v.length)) hit.problem[k] = v;
        }
      }
      if (!hit.env && input.env) hit.env = input.env;
      if (input.scope) {
        const merged = normalizeScope({
          repos: [...(hit.scope?.repos ?? []), ...input.scope.repos],
          folders: [...(hit.scope?.folders ?? []), ...input.scope.folders],
          roles: [...(hit.scope?.roles ?? []), ...input.scope.roles],
          env: hit.scope?.env ?? input.scope.env,
        });
        if (merged) hit.scope = merged;
      }
      // 问题解决闭环（#325）字段合并：verifyRefs 并集；只保留绑定合并后最终内容与 id 的成功执行器记录。
      const finalTarget = { id: hit.id, hash: verifyTargetHash(hit) };
      const mergedRefs = filterSuccessfulVerifyRefs(
        root, [...(hit.verifyRefs ?? []), ...(input.verifyRefs ?? [])], finalTarget,
      );
      if (mergedRefs.length) hit.verifyRefs = mergedRefs;
      else delete hit.verifyRefs;
      if (input.feedback) {
        const fb = { ...(hit.feedback ?? {}) };
        for (const k of ['hits', 'failures']) {
          if (Number.isFinite(input.feedback[k])) fb[k] = (Number.isFinite(fb[k]) ? fb[k] : 0) + input.feedback[k];
        }
        for (const k of ['lastHitAt', 'lastFailedAt']) if (input.feedback[k]) fb[k] = input.feedback[k];
        hit.feedback = fb;
      }
      if (!hit.owner && input.owner) hit.owner = input.owner;
      if (!hit.reviewAfter && input.reviewAfter) hit.reviewAfter = input.reviewAfter;
      if (!hit.trust && input.trust) hit.trust = input.trust;
      if (input.shareable) hit.shareable = true;
      if (input.negative) hit.negative = input.negative;
      if (input.adrRefs?.length) hit.adrRefs = normalizeAdrRefs([...(hit.adrRefs ?? []), ...input.adrRefs]);
      if (input.supersedes?.length) hit.supersedes = normalizeRefs([...(hit.supersedes ?? []), ...input.supersedes]);
      if (input.supersededBy?.length) hit.supersededBy = normalizeRefs([...(hit.supersededBy ?? []), ...input.supersededBy]);
      if (input.status === 'verified') {
        // #331 契约：status=verified 只要求「合并后的最终内容」被有效 VerifyRecord 支撑。
        // 合并保留条目既有 verifyRefs，调用方重提交未改内容时不必回传旧 refs；
        // 内容有改动则旧 refs 被过滤掉，必须由入参带来绑定最终内容的新 ref。
        const vFinal = validateVerifyRefs(root, mergedRefs, finalTarget);
        if (!mergedRefs.length || !vFinal.ok) {
          const err = new Error(
            `VERIFY_REQUIRED: status=verified 的记录必须绑定合并后的最终内容（${mergedRefs.length ? vFinal.reason : 'NO_VERIFY_REFS'}）`,
          );
          err.code = 'VERIFY_REQUIRED';
          throw err;
        }
        hit.status = 'verified';
      } else if (wasVerified && !mergedRefs.length) {
        // 内容改动使旧 VerifyRecord 失效：清掉引用并同步降级，不留「verified + 旧引用」。
        hit.status = 'stale';
      }
      if (input.conflict) hit.conflict = input.conflict;
      await writeStore(root, store);
      return { merged: true, item: hit };
    }
    const fresh = {
      ...input,
      id: freshId,
      hits: 0,
      status: input.status,
      createdAt: at,
      lastUsedAt: at,
    };
    store.items.push(fresh);
    await writeStore(root, store);
    return { merged: false, item: fresh };
  });
}

/** 注入后回写命中：ids 里存在的条目 hits+1、lastUsedAt=now。 */
export function bumpUsed(root, ids) {
  const want = new Set((Array.isArray(ids) ? ids : []).map(String));
  if (!want.size) return Promise.resolve(0);
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    const at = nowIso();
    let n = 0;
    for (const item of store.items) {
      if (!want.has(item.id)) continue;
      item.hits += 1;
      item.lastUsedAt = at;
      n += 1;
    }
    if (n) await writeStore(root, store);
    return n;
  });
}

function unblock(item) {
  delete item.blockedReason;
  delete item.blockedAt;
  delete item.expiresAt;
}

/**
 * 阻断态是否仍生效（#323 审校）：候选队列与升格候选共用这一口径 ——
 * auto-budget 只在 expiresAt 之前算阻断，其它阻断原因不自动过期。
 */
export function isActiveBlocked(item, now = Date.now()) {
  const reason = String(item?.blockedReason ?? '').trim();
  if (!reason) return false;
  if (reason !== AUTO_BUDGET_REASON) return true;
  const expires = Date.parse(item?.expiresAt ?? '');
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return Number.isFinite(expires) && expires > nowMs;
}

/**
 * 预算拒写候选队列的写入点（#322）：把一条没能落成规则的教训标成 blockedReason:'auto-budget'。
 *
 * 按 id（harvest 路径，addKnowledge 刚写入的条目）或规则文本找到知识条目；找不到就补建一条。
 * 队列有界（AUTO_BUDGET_MAX）且每条带 expiresAt；被挤掉或过期的只是**清除阻断标记**，
 * 知识条目本身不删 —— 教训不该因为规则没位置就丢。
 *
 * @param {string} root
 * @param {{id?:string, rule?:string, issue?:string, tags?:string[], now?:number, ttlMs?:number, max?:number}} opts
 * @returns {Promise<{ok:boolean, id:string, rule:string, blockedReason:string, blockedAt:string, expiresAt:string, evicted?:number}>}
 */
export function markAutoBudgetCandidate(root, {
  id = '', rule = '', issue = '', tags = [], now = Date.now(), ttlMs = AUTO_BUDGET_TTL_MS, max = AUTO_BUDGET_MAX,
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : AUTO_BUDGET_TTL_MS;
  const cap = Number.isFinite(Number(max)) && Number(max) > 0 ? Math.floor(Number(max)) : AUTO_BUDGET_MAX;
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    const at = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttl).toISOString();
    const wantedId = String(id ?? '').trim();
    const wantedRule = String(rule ?? '').trim();
    let hit = null;
    for (const item of store.items) {
      if (item.blockedReason === AUTO_BUDGET_REASON && (!item.expiresAt || (Date.parse(item.expiresAt) || 0) <= nowMs)) {
        unblock(item);
      }
      if (wantedId && item.id === wantedId) hit = item;
    }
    if (!hit && wantedRule) {
      hit = store.items.find((item) => item.rule === wantedRule) ?? null;
    }
    if (!wantedRule && !hit) {
      return { ok: false, error: 'EMPTY_RULE', id: '', rule: '', blockedReason: '', blockedAt: '', expiresAt: '' };
    }
    if (hit) {
      hit.blockedReason = AUTO_BUDGET_REASON;
      hit.blockedAt = String(hit.blockedAt || at);
      hit.expiresAt = expiresAt;
    } else {
      const input = normalizeItem({
        rule: wantedRule,
        tags: normalizeTags(tags),
        source: { issue: String(issue ?? ''), role: 'harvest', at },
        blockedReason: AUTO_BUDGET_REASON,
        blockedAt: at,
        expiresAt,
      });
      hit = {
        ...input,
        id: `k-${randomUUID().replace(/-/g, '').slice(0, 6)}`,
        hits: 0,
        status: 'active',
        createdAt: at,
        lastUsedAt: at,
      };
      store.items.push(hit);
    }
    const blocked = store.items
      .filter((item) => item.blockedReason === AUTO_BUDGET_REASON)
      .sort((a, b) => String(a.blockedAt ?? a.createdAt ?? '').localeCompare(String(b.blockedAt ?? b.createdAt ?? ''))
        || String(a.id).localeCompare(String(b.id)));
    let evicted = 0;
    const excess = blocked.length - cap;
    if (excess > 0) {
      for (const old of blocked) {
        if (evicted >= excess) break;
        if (old.id === hit.id) continue;
        unblock(old);
        evicted += 1;
      }
    }
    await writeStore(root, store);
    return {
      ok: true, id: hit.id, rule: hit.rule,
      blockedReason: hit.blockedReason, blockedAt: hit.blockedAt, expiresAt: hit.expiresAt,
      evicted,
    };
  });
}

/** 规则重新落成后把候选移出队列（只清阻断标记）。 */
export function clearAutoBudgetCandidate(root, id) {
  const want = String(id ?? '').trim();
  if (!want) return Promise.resolve(0);
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    let n = 0;
    for (const item of store.items) {
      if (item.id !== want || item.blockedReason !== AUTO_BUDGET_REASON) continue;
      unblock(item);
      n += 1;
    }
    if (n) await writeStore(root, store);
    return n;
  });
}

/** 关单时回退该单的升格状态：待验证升格态 → retired，让候选重新可升格（#323）。 */
export function retirePromotionForIssue(root, issueId, reason = '') {
  const want = String(issueId ?? '').trim();
  if (!want) return Promise.resolve(0);
  const why = String(reason ?? '').trim();
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    let n = 0;
    for (const item of store.items) {
      if (String(item.promotion?.issueId ?? '') !== want) continue;
      if (!PROMOTION_ACTIVE_STATES.includes(item.promotion?.state)) continue;
      // 已 promoted 是已验证产出：迟到的失败结算不得把它降级（#323 第三轮审校）。
      if (item.promotion?.state === 'promoted') continue;
      item.promotion = { ...item.promotion, state: 'retired', ...(why ? { reason: why } : {}) };
      delete item.promotion.pendingCause;
      delete item.promotion.attempts;
      delete item.promotion.lastAttemptAt;
      n += 1;
    }
    if (n) await writeStore(root, store);
    return n;
  });
}

/**
 * 升格单合并落地时推进该单的升格状态：活跃升格态 → promoted，条目状态 → promoted 并记 lastVerifiedAt（#323）。
 * gateIds 由合并钩子从升格单完成报告回填（§3.1/§3.5 写回要求），与已有值合并去重。
 */
export function promotePromotionForIssue(root, issueId, gateIds = []) {
  const want = String(issueId ?? '').trim();
  // 多个 @gate 线索时按字典序固定选第一个，避免 gate 随报告文本顺序漂移（#323 第 10 轮审校）。
  const addGates = [...new Set((Array.isArray(gateIds) ? gateIds : []).map((g) => String(g ?? '').trim()).filter(Boolean))].sort();
  // 没有经核验的判据产出就不算 promoted（#323 第三轮审校）：守卫放在存储边界，任何调用方都绕不过。
  if (!want || !addGates.length) return Promise.resolve(0);
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    let n = 0;
    const now = new Date().toISOString();
    for (const item of store.items) {
      if (String(item.promotion?.issueId ?? '') !== want) continue;
      if (!PROMOTION_ACTIVE_STATES.includes(item.promotion?.state)) continue;
      const prev = [...new Set((Array.isArray(item.promotion?.gateIds) ? item.promotion.gateIds : []).map(String).filter(Boolean))].sort();
      const merged = [...new Set([...prev, ...addGates].map(String).filter(Boolean))].sort();
      const next = { ...(item.promotion ?? {}), state: 'promoted', gateIds: merged };
      delete next.reason;
      delete next.pendingCause;
      delete next.attempts;
      delete next.lastAttemptAt;
      // 已 promoted 且无新增判据时不再写盘、不刷新 lastVerifiedAt（#323 审校：重复终态写不得无限续命）。
      if (item.promotion?.state === 'promoted'
        && item.status === 'promoted'
        && item.gate === merged[0]
        && item.nongate === undefined
        && item.hardening === undefined
        && item.promotion?.reason === undefined
        && item.promotion?.pendingCause === undefined
        && item.promotion?.attempts === undefined
        && item.promotion?.lastAttemptAt === undefined
        && prev.length === merged.length && prev.every((g, i) => g === merged[i])) continue;
      item.status = 'promoted';
      // 归宿随晋升落地（#323）：显示口径由 @nongate 改成 @gate，与 audit 重放口径一致。
      item.gate = merged[0];
      delete item.nongate;
      delete item.hardening;
      // 晋升写回会删 nongate（knowledgeContentHash 的入参之一），刷新摘要，保持幂等键与当前条目一致。
      next.contentHash = knowledgeContentHash(item);
      item.promotion = next;
      item.lastVerifiedAt = now;
      n += 1;
    }
    if (n) await writeStore(root, store);
    return n;
  });
}

/** 当前候选队列（未过期）。读到过期标记不算数，与写侧口径一致。 */
export async function blockedCandidates(root, { now = Date.now() } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const store = await readKnowledge(root);
  return store.items
    .filter((item) => item.blockedReason === AUTO_BUDGET_REASON && isActiveBlocked(item, nowMs))
    .sort((a, b) => String(a.expiresAt ?? '').localeCompare(String(b.expiresAt ?? '')) || String(a.id).localeCompare(String(b.id)));
}

// 内部导出（仅供 concerto-knowledge-audit.js 的 listKnowledge / archiveStale 使用，不进 barrel 公共面）。
export { normalizeTags, normalizeRepo, intersects, writeStore, withWriteLock, sourceKeyOf, normalizeEnv, normalizeFingerprint };
export { normalizeItem as normalizeKnowledgeItem };
