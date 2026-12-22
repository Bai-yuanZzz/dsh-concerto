/**
 * concerto-knowledge-v2 —— 知识条目 v1（knowledge.json JSON 条目）与 v2（Markdown 条目 + 侧车）互转，
 * 以及 S4 切换后的 v2 私有读写适配（store 层 readKnowledge/writeStore 的运行时落点）。
 *
 * 切换标记：<privateRoot>/.Concerto/memory/knowledge-v2.json；存在即运行时走 v2，
 * 旧 knowledge.json / 旧公开 JSON 写路径冻结。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  canonicalJson, entryHashV2, ENTRY_FORMAT_VERSION, MACHINE_FIELDS, parseEntry, validateEntry,
} from './concerto-entry-codec.js';
import { readEntrySidecar, updateEntrySidecar } from './concerto-knowledge-sidecar.js';
import { normalizeEnv } from './concerto-knowledge-store.js';
import { privateRootOf } from './concerto-private-root.js';
import { writePrivateEntry, deletePrivateEntry, readPrivateEntry } from './concerto-md-store-port.js';
import {
  V2_SWITCH_REL, v2SwitchPath, isKnowledgeV2Active, readV2SwitchState,
} from './concerto-knowledge-v2-state.js';

export { V2_SWITCH_REL, v2SwitchPath, isKnowledgeV2Active, readV2SwitchState };
// §4.2.1：level 是公开/私有共用的枚举；公开层只允许 repo，私有层只接受 workspace/session/factory。
// 旧 knowledge.json 缺失 level 的存量条目默认 workspace（本地私有记忆）；repo 级只落公开层。
export const PRIVATE_LEVELS = ['workspace', 'session', 'factory'];
export const ITEM_LEVELS = ['fact', 'preference', 'invariant', 'problem', 'decision'];
export const STATUSES = ['draft', 'active', 'verified', 'stale', 'retired', 'promoted'];
export const TRUST = ['observed', 'derived', 'unverified'];

/** 旧知识库条目（knowledge.json item）允许的顶层键（normalizeItem 输出的全集 + verify 检测）。 */
export const LEGACY_ITEM_KEYS = new Set([
  'id', 'rule', 'detail', 'tags', 'repos', 'source', 'sourceKeys', 'recurrenceLowerBound',
  'hits', 'status', 'createdAt', 'lastUsedAt', 'lastVerifiedAt', 'fingerprint', 'sameCause',
  'promotion', 'hardening', 'gate', 'nongate', 'blame', 'invalidBlame', 'signal',
  'blockedReason', 'blockedAt', 'expiresAt', 'kind', 'level', 'problem', 'verifyRefs', 'env',
  'scope', 'feedback', 'owner', 'reviewAfter', 'trust', 'supersedes', 'supersededBy',
  'shareable', 'negative', 'adrRefs', 'conflict', 'PR', 'commits', 'updatedAt',
]);

/** 条目侧车里由 v1 item 机器字段灌入的键（版本链字段不在此列，合并时保留）。 */
const ITEM_MACHINE_KEYS = [
  'hits', 'lastUsedAt', 'feedback', 'negative', 'promotion', 'hardening', 'blame',
  'invalidBlame', 'signal', 'source', 'sourceKeys', 'recurrenceLowerBound', 'sameCause',
  'blockedReason', 'blockedAt', 'expiresAt', 'lastVerifiedAt', 'conflict',
];

const VERSION_CHAIN_KEYS = new Set(MACHINE_FIELDS.filter((k) => !ITEM_MACHINE_KEYS.includes(k)));

function pickEnum(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function fingerprintOfItem(fp) {
  if (typeof fp === 'string') return { text: fp.trim() };
  if (!fp || typeof fp !== 'object') return null;
  const out = {};
  for (const k of ['gateId', 'errorCode', 'pathClass', 'commandClass', 'errorSignature']) {
    const v = String(fp[k] ?? '').trim();
    if (v) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * v1 知识条目 → v2 条目 + 正文 + 侧车机器字段（不含版本链）。
 * 映射规则见设计 §4.2.1；缺失 level 取 workspace，缺省 type 为 fact。
 */
export function itemToV2(item) {
  const it = item && typeof item === 'object' ? item : {};
  const scope = it.scope && typeof it.scope === 'object' ? it.scope : {};
  const problem = it.problem && typeof it.problem === 'object' ? it.problem : {};
  const envRaw = scope.env ?? it.env ?? problem.env;
  const env = normalizeEnv(envRaw);
  const fp = fingerprintOfItem(it.fingerprint);
  const symptoms = [...new Set([problem.symptom, problem.errorSignature]
    .map((v) => String(v ?? '').trim()).filter(Boolean))];
  const sourceIssues = [...new Set((Array.isArray(it.source) ? it.source : [])
    .map((s) => String(s?.issue ?? '').trim()).filter(Boolean))];
  const adrRefs = (Array.isArray(it.adrRefs) ? it.adrRefs : [])
    .filter((r) => r && typeof r === 'object' && String(r.id ?? '').trim())
    .map((r) => `${String(r.id).trim()}@${String(r.hash ?? '').trim()}`);
  const entry = {
    formatVersion: ENTRY_FORMAT_VERSION,
    id: String(it.id ?? ''),
    type: pickEnum(it.kind, ITEM_LEVELS, 'fact'),
    level: pickEnum(it.level, PRIVATE_LEVELS, 'workspace'),
    status: pickEnum(it.status, STATUSES, 'active'),
    title: String(it.rule ?? ''),
    symptoms,
    gate: String(it.gate ?? '').trim(),
    nongate: String(it.gate ?? '').trim() ? '' : String(it.nongate ?? '').trim(),
    trust: pickEnum(it.trust, TRUST, ''),
    scopeRepos: [...new Set([
      ...(Array.isArray(it.repos) ? it.repos : []),
      ...(Array.isArray(scope.repos) ? scope.repos : []),
    ].map((r) => String(r ?? '').trim().toLowerCase()).filter(Boolean))],
    scopeFolders: Array.isArray(scope.folders) ? scope.folders : [],
    scopeRoles: Array.isArray(scope.roles) ? scope.roles : [],
    scopeEnv: env ? canonicalJson(env) : '',
    fingerprintGateId: fp?.gateId ?? '',
    fingerprintErrorCode: fp?.errorCode ?? '',
    fingerprintPathClass: fp?.pathClass ?? '',
    fingerprintCommandClass: fp?.commandClass ?? '',
    fingerprintErrorSignature: fp?.errorSignature ?? '',
    fingerprintText: fp?.text ?? '',
    cause: String(problem.rootCause ?? ''),
    solution: problem.solution === undefined || problem.solution === null
      ? String(it.detail ?? '')
      : String(problem.solution),
    verifyRefs: Array.isArray(it.verifyRefs) ? it.verifyRefs : [],
    adrRefs,
    sourceIssues,
    supersedes: Array.isArray(it.supersedes) ? it.supersedes : [],
    supersededBy: Array.isArray(it.supersededBy) ? it.supersededBy : [],
    PR: Array.isArray(it.PR) ? it.PR : [],
    commits: Array.isArray(it.commits) ? it.commits : [],
    tags: Array.isArray(it.tags) ? it.tags : [],
    owner: String(it.owner ?? ''),
    shareable: it.shareable === true,
    createdAt: String(it.createdAt ?? ''),
    updatedAt: String(it.updatedAt || it.lastUsedAt || it.createdAt || ''),
    reviewAfter: String(it.reviewAfter ?? ''),
  };
  const body = String(it.detail ?? '');
  const machine = {};
  for (const key of ITEM_MACHINE_KEYS) {
    if (it[key] !== undefined) machine[key] = it[key];
  }
  if (it.hits === undefined) machine.hits = 0;
  if (it.lastUsedAt === undefined && it.createdAt) machine.lastUsedAt = String(it.createdAt);
  return { entry, body, machine, levelDowngraded: Boolean(it.level && !PRIVATE_LEVELS.includes(it.level)) };
}

function parseScopeEnv(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function v2AdrRefs(refs) {
  return (Array.isArray(refs) ? refs : []).map((ref) => {
    const s = String(ref ?? '');
    const at = s.lastIndexOf('@');
    if (at <= 0) return { id: s.trim(), hash: '' };
    return { id: s.slice(0, at).trim(), hash: s.slice(at + 1).trim() };
  }).filter((r) => r.id);
}

/** v2 条目 + 侧车 + 正文 → v1 item 形（归一由 store 的 normalizeItem 完成）。 */
export function v2ToItem(entry, sidecar, body) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const sc = sidecar && typeof sidecar === 'object' ? sidecar : {};
  const env = parseScopeEnv(e.scopeEnv);
  const fp = {};
  for (const [key, field] of [
    ['gateId', 'fingerprintGateId'], ['errorCode', 'fingerprintErrorCode'],
    ['pathClass', 'fingerprintPathClass'], ['commandClass', 'fingerprintCommandClass'],
    ['errorSignature', 'fingerprintErrorSignature'],
  ]) {
    const value = String(e[field] ?? '').trim();
    if (value) fp[key] = value;
  }
  let fingerprint;
  if (String(e.fingerprintText ?? '').trim()) fingerprint = String(e.fingerprintText).trim();
  else if (Object.keys(fp).length) fingerprint = fp;
  const symptoms = Array.isArray(e.symptoms) ? e.symptoms : [];
  const problem = {};
  if (symptoms.length) problem.symptom = symptoms[0];
  if (symptoms.length > 1) problem.errorSignature = symptoms[1];
  if (e.cause) problem.rootCause = e.cause;
  if (e.solution !== undefined && e.solution !== null) problem.solution = e.solution;
  if (env) problem.env = env;
  const item = {
    id: e.id,
    rule: e.title,
    detail: body ?? '',
    tags: Array.isArray(e.tags) ? e.tags : [],
    repos: Array.isArray(e.scopeRepos) ? e.scopeRepos : [],
    source: Array.isArray(sc.source) ? sc.source : [],
    status: e.status,
    createdAt: e.createdAt,
    lastUsedAt: sc.lastUsedAt ?? e.updatedAt ?? e.createdAt,
    hits: Number.isFinite(Number(sc.hits)) ? Number(sc.hits) : 0,
    kind: e.type,
    level: e.level,
    verifyRefs: Array.isArray(e.verifyRefs) ? e.verifyRefs : [],
    scope: {
      repos: Array.isArray(e.scopeRepos) ? e.scopeRepos : [],
      folders: Array.isArray(e.scopeFolders) ? e.scopeFolders : [],
      roles: Array.isArray(e.scopeRoles) ? e.scopeRoles : [],
      ...(env ? { env } : {}),
    },
    adrRefs: v2AdrRefs(e.adrRefs),
    owner: e.owner ?? '',
    reviewAfter: e.reviewAfter ?? '',
    trust: e.trust ?? '',
    gate: String(e.gate ?? '').trim(),
    nongate: String(e.nongate ?? '').trim(),
    supersedes: Array.isArray(e.supersedes) ? e.supersedes : [],
    supersededBy: Array.isArray(e.supersededBy) ? e.supersededBy : [],
    shareable: e.shareable === true,
    PR: Array.isArray(e.PR) ? e.PR : [],
    commits: Array.isArray(e.commits) ? e.commits : [],
    updatedAt: e.updatedAt ?? '',
  };
  if (Object.keys(problem).length) item.problem = problem;
  if (fingerprint !== undefined) item.fingerprint = fingerprint;
  if (env) item.env = env;
  for (const key of ITEM_MACHINE_KEYS) {
    if (sc[key] !== undefined) item[key] = sc[key];
  }
  return item;
}

function readTextIfExists(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

/** 读取 v2 私有可见层全部条目 → [{id, entry, body, sidecar, entryHash, fileDigest}]。 */
export function readV2PrivateEntries(mainRoot) {
  const dir = join(mainRoot, 'knowledge-private');
  let names = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
  } catch { return []; }
  const out = [];
  for (const name of names) {
    const text = readTextIfExists(join(dir, name));
    if (text === null) continue;
    const parsed = parseEntry(text, { filename: name });
    if (!parsed.ok) continue;
    const id = parsed.entry.id;
    if (id !== name.replace(/\.md$/i, '')) continue;
    let sidecar = null;
    try { sidecar = readEntrySidecar(mainRoot, id); } catch { sidecar = null; }
    out.push({
      id, entry: parsed.entry, body: parsed.body, sidecar,
      entryHash: entryHashV2(parsed.entry, parsed.body),
    });
  }
  return out;
}

/** 把 item 机器字段合并进侧车，保留版本链字段；清除已不存在的旧 item 机器键。 */
export async function syncMachineSidecar(mainRoot, id, machine) {
  await updateEntrySidecar(mainRoot, id, (current) => {
    const next = { ...(current ?? {}) };
    for (const key of ITEM_MACHINE_KEYS) delete next[key];
    for (const [k, v] of Object.entries(machine)) {
      if (v !== undefined) next[k] = v;
    }
    return next;
  });
}

/**
 * 同步写 v2 私有库：与磁盘现有条目做 hash 差分，只有变化的条目才写。
 * 调用方传入全量 items（已归一）。
 */
export async function writeV2PrivateStore(root, items) {
  const mainRoot = privateRootOf(root);
  const desired = new Map();
  const rawById = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.id) continue;
    const converted = itemToV2(item);
    desired.set(converted.entry.id, converted);
    rawById.set(converted.entry.id, item);
  }
  const existingIds = readV2PrivateEntries(mainRoot).map((x) => x.id);
  const writes = [];
  for (const [id, { entry, body, machine }] of desired) {
    const cur = readPrivateEntry(mainRoot, id, { mainRoot });
    if (cur && cur.ok) {
      // normalizeItem 不承载的 v2 人类字段：写回时沿用原条目，避免运行时写一次就把它们清空。
      const rawItem = rawById.get(id) ?? {};
      const ex = cur.entry;
      if (!Array.isArray(rawItem.PR)) entry.PR = Array.isArray(ex.PR) ? ex.PR : entry.PR;
      if (!Array.isArray(rawItem.commits)) entry.commits = Array.isArray(ex.commits) ? ex.commits : entry.commits;
      if (!rawItem.updatedAt) entry.updatedAt = String(ex.updatedAt ?? entry.updatedAt);
      const extraSymptoms = (Array.isArray(ex.symptoms) ? ex.symptoms : [])
        .filter((s) => !entry.symptoms.includes(s));
      if (extraSymptoms.length) entry.symptoms = [...entry.symptoms, ...extraSymptoms];
    }
    const valid = validateEntry(entry);
    if (!valid.ok) {
      const err = new Error(`v2 条目校验失败(${id}): ${valid.errors.map((e) => e.code).join(',')}`);
      err.code = 'V2_ENTRY_INVALID';
      err.errors = valid.errors;
      throw err;
    }
    const desiredHash = entryHashV2(entry, body);
    if (!cur || !cur.ok) {
      const created = await writePrivateEntry(mainRoot, entry, { body, writer: 'core', mainRoot });
      if (!created?.ok) {
        const err = new Error(`v2 条目写入失败(${id}): ${created?.code ?? created?.status ?? 'UNKNOWN'}`);
        err.code = created?.code ?? 'V2_WRITE_FAILED';
        err.result = created;
        throw err;
      }
      await syncMachineSidecar(mainRoot, id, machine);
      writes.push({ id, action: 'create', entryHash: desiredHash });
      continue;
    }
    if (cur.entryHash !== desiredHash) {
      const updated = await writePrivateEntry(mainRoot, entry, {
        body, baseHash: cur.entryHash, writer: 'core', mainRoot,
      });
      if (!updated?.ok) {
        const err = new Error(`v2 条目更新失败(${id}): ${updated?.code ?? updated?.status ?? 'UNKNOWN'}`);
        err.code = updated?.code ?? 'V2_WRITE_FAILED';
        err.result = updated;
        throw err;
      }
      await syncMachineSidecar(mainRoot, id, machine);
      writes.push({ id, action: 'update', entryHash: desiredHash });
      continue;
    }
    await syncMachineSidecar(mainRoot, id, machine);
  }
  for (const id of existingIds) {
    if (desired.has(id)) continue;
    await deletePrivateEntry(mainRoot, id, { mainRoot, reason: 'v2-sync-removed' });
    writes.push({ id, action: 'delete' });
  }
  return { ok: true, writes };
}

/** 读取 v2 私有库的 v1 item 形（未经 store normalizeItem）。 */
export function readV2PrivateItems(root) {
  const mainRoot = privateRootOf(root);
  return readV2PrivateEntries(mainRoot).map((x) => v2ToItem(x.entry, x.sidecar, x.body));
}
