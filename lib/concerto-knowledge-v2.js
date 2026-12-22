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
  canonicalBody, canonicalJson, entryHashV2, ENTRY_FORMAT_VERSION, MACHINE_FIELDS, parseEntry, validateEntry,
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

function sortedUnique(v) {
  return [...new Set((Array.isArray(v) ? v : []).map((x) => String(x ?? '')).filter(Boolean))].sort();
}

/**
 * v1 字段形状标记：v2 映射把 symptom/errorSignature 合并进 symptoms、把三处 env 并成一个 scopeEnv、
 * 把 repos 与 scope.repos 并成 scopeRepos、把缺失的 kind/level/solution 补成默认值，这些不可逆。
 * 这里只记「原始落在哪、是否缺省」，值在 v2ToItem 时随 v2 当前内容动态取（不冻结旧值），
 * 这样迁移后旧 VerifyRecord 的 verifyTargetHash 仍成立，内容真改时 hash 仍会变。
 */
function v1ShapeOf(it) {
  const scope = it.scope && typeof it.scope === 'object' ? it.scope : {};
  const problem = it.problem && typeof it.problem === 'object' ? it.problem : {};
  const shape = {};
  const env = normalizeEnv(scope.env) ?? normalizeEnv(it.env) ?? normalizeEnv(problem.env);
  if (env) {
    const want = canonicalJson(env);
    const locs = [
      ['scope.env', scope.env], ['env', it.env], ['problem.env', problem.env],
    ].filter(([, v]) => {
      const normalized = normalizeEnv(v);
      return normalized && canonicalJson(normalized) === want;
    }).map(([name]) => name);
    if (locs.length) shape.env = locs;
  }
  const union = sortedUnique([...(Array.isArray(it.repos) ? it.repos : []), ...(Array.isArray(scope.repos) ? scope.repos : [])]);
  if (union.length) {
    const top = sortedUnique(it.repos);
    const scopeOnly = sortedUnique(scope.repos);
    const slots = [];
    if (JSON.stringify(top) === JSON.stringify(union)) slots.push('repos');
    if (JSON.stringify(scopeOnly) === JSON.stringify(union)) slots.push('scope.repos');
    shape.repos = slots.length ? slots : ['repos', 'scope.repos'];
    if (!slots.length) {
      // 两槽不同且都不等于并集：只记录「仅属于某一槽」的值，交集与新增值两边都留。
      shape.repoOnly = {
        repos: top.filter((v) => !scopeOnly.includes(v)),
        scope: scopeOnly.filter((v) => !top.includes(v)),
      };
    }
  }
  const symptom = String(problem.symptom ?? '').trim();
  const errorSignature = String(problem.errorSignature ?? '').trim();
  if (symptom && errorSignature && symptom === errorSignature) {
    shape.symptoms = [['symptom', 'errorSignature']];
  } else if (symptom || errorSignature) {
    shape.symptoms = [];
    if (symptom) shape.symptoms.push(['symptom']);
    if (errorSignature) shape.symptoms.push(['errorSignature']);
  }
  shape.solution = Object.prototype.hasOwnProperty.call(problem, 'solution');
  if (!it.kind) shape.kindAbsent = true;
  if (!it.level) shape.levelAbsent = true;
  const detail = String(it.detail ?? '');
  if (canonicalBody(detail) !== detail) shape.detail = detail;
  return shape;
}

/**
 * v1 知识条目 → v2 条目 + 正文 + 侧车机器字段（不含版本链）。
 * 映射规则见设计 §4.2.1；缺失 level 取 workspace，缺省 type 为 fact。
 */
export function itemToV2(item) {
  const it = item && typeof item === 'object' ? item : {};
  const scope = it.scope && typeof it.scope === 'object' ? it.scope : {};
  const problem = it.problem && typeof it.problem === 'object' ? it.problem : {};
  const env = normalizeEnv(scope.env) ?? normalizeEnv(it.env) ?? normalizeEnv(problem.env);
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
  machine.v1Shape = v1ShapeOf(it);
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
  const shape = sc.v1Shape && typeof sc.v1Shape === 'object' ? sc.v1Shape : null;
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
  const symptomMap = shape && Array.isArray(shape.symptoms) ? shape.symptoms : null;
  for (let i = 0; i < symptoms.length && i < 2; i += 1) {
    const keys = symptomMap && Array.isArray(symptomMap[i])
      ? symptomMap[i] : [i === 0 ? 'symptom' : 'errorSignature'];
    const value = String(symptoms[i] ?? '').trim();
    if (!value) continue;
    for (const key of keys) problem[key] = value;
  }
  if (e.cause) problem.rootCause = e.cause;
  const rawBody = body ?? '';
  const detail = shape && typeof shape.detail === 'string'
    && canonicalBody(shape.detail) === canonicalBody(rawBody)
    ? shape.detail : rawBody;
  // shape.solution===false 仅说明旧 problem 没有自己的 solution（v2 当时回退成 detail）。
  // 只有当前 solution 仍等于这个默认回退值才继续按缺省抑制；人工改离 detail 就是显式字段，
  // 读回/采纳/反馈回写都不得丢掉或覆盖回 detail。
  const solutionStillDefault = shape?.solution === false && String(e.solution ?? '') === detail;
  if (!solutionStillDefault && e.solution !== undefined && e.solution !== null) {
    problem.solution = e.solution;
  }
  const scopeRepos = Array.isArray(e.scopeRepos) ? e.scopeRepos : [];
  const repoSlots = shape && Array.isArray(shape.repos) ? shape.repos : ['repos', 'scope.repos'];
  const repoSplit = shape?.repoOnly && typeof shape.repoOnly === 'object' ? shape.repoOnly : null;
  const topOnly = new Set(Array.isArray(repoSplit?.repos) ? repoSplit.repos : []);
  const scopeOnly = new Set(Array.isArray(repoSplit?.scope) ? repoSplit.scope : []);
  const topRepos = repoSlots.includes('repos')
    ? scopeRepos.filter((v) => !scopeOnly.has(v)) : [];
  const scopeRepoValues = repoSlots.includes('scope.repos')
    ? scopeRepos.filter((v) => !topOnly.has(v)) : [];
  const envSlots = shape && Array.isArray(shape.env) ? shape.env : ['env', 'scope.env', 'problem.env'];
  if (env && envSlots.includes('problem.env')) problem.env = env;
  const scopeObj = {
    repos: scopeRepoValues,
    folders: Array.isArray(e.scopeFolders) ? e.scopeFolders : [],
    roles: Array.isArray(e.scopeRoles) ? e.scopeRoles : [],
    ...(env && envSlots.includes('scope.env') ? { env } : {}),
  };
  const item = {
    id: e.id,
    rule: e.title,
    detail,
    tags: Array.isArray(e.tags) ? e.tags : [],
    repos: topRepos,
    source: Array.isArray(sc.source) ? sc.source : [],
    status: e.status,
    createdAt: e.createdAt,
    lastUsedAt: sc.lastUsedAt ?? e.updatedAt ?? e.createdAt,
    hits: Number.isFinite(Number(sc.hits)) ? Number(sc.hits) : 0,
    kind: shape?.kindAbsent && e.type === 'fact' ? '' : e.type,
    level: shape?.levelAbsent && e.level === 'workspace' ? '' : e.level,
    verifyRefs: Array.isArray(e.verifyRefs) ? e.verifyRefs : [],
    scope: scopeObj,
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
  if (env && envSlots.includes('env')) item.env = env;
  for (const key of ITEM_MACHINE_KEYS) {
    if (sc[key] !== undefined) item[key] = sc[key];
  }
  return item;
}

function readTextIfExists(file) {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}

/**
 * 扫描 v2 私有可见层：可解析且文件名与 id 一致的条目进 entries，
 * 其余文件（读失败/解析失败/文件名 id 不符）进 errors 诊断，不静默丢弃。
 */
export function scanV2PrivateEntries(mainRoot) {
  const dir = join(mainRoot, 'knowledge-private');
  let names = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
  } catch { return { entries: [], errors: [] }; }
  const errors = [];
  const out = [];
  for (const name of names) {
    const file = join(dir, name);
    const text = readTextIfExists(file);
    if (text === null) {
      errors.push({ file: name, path: file, code: 'V2_ENTRY_READ_FAILED', msg: `私有条目读取失败: ${name}` });
      continue;
    }
    const parsed = parseEntry(text, { filename: name });
    if (!parsed.ok) {
      errors.push({
        file: name, path: file,
        code: parsed.errors?.[0]?.code ?? 'V2_ENTRY_INVALID',
        msg: (parsed.errors ?? []).map((x) => x.message || x.code).join('; ') || `私有条目解析失败: ${name}`,
      });
      continue;
    }
    const id = parsed.entry.id;
    if (id !== name.replace(/\.md$/i, '')) {
      errors.push({
        file: name, path: file, code: 'ID_FILENAME_MISMATCH',
        msg: `私有条目 frontmatter id (${id}) 与文件名 (${name}) 不一致`,
      });
      continue;
    }
    let sidecar = null;
    try { sidecar = readEntrySidecar(mainRoot, id); } catch { sidecar = null; }
    out.push({
      id, entry: parsed.entry, body: parsed.body, sidecar,
      entryHash: entryHashV2(parsed.entry, parsed.body),
    });
  }
  return { entries: out, errors };
}

/** 读取 v2 私有可见层全部条目 → [{id, entry, body, sidecar, entryHash, fileDigest}]。 */
export function readV2PrivateEntries(mainRoot) {
  return scanV2PrivateEntries(mainRoot).entries;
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
 * opts.snapshot 是 readKnowledge 时读到的 id→entryHash 快照；给了它就在写前做乐观校验，
 * 两次读写之间被外部编辑/别的写者改过的条目拒绝覆盖（V2_CONCURRENT_EDIT）。
 */
function concurrentEditError(id, expected, current) {
  const err = new Error(
    `v2 条目在读取后被并发修改(${id})：快照 hash=${expected ?? 'missing'}，当前=${current ?? 'missing'}；拒绝覆盖`,
  );
  err.code = 'V2_CONCURRENT_EDIT';
  err.id = id;
  return err;
}

export async function writeV2PrivateStore(root, items, opts = {}) {
  const mainRoot = privateRootOf(root);
  const snapshot = opts.snapshot instanceof Map ? opts.snapshot : null;
  const desired = new Map();
  const rawById = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.id) continue;
    const converted = itemToV2(item);
    desired.set(converted.entry.id, converted);
    rawById.set(converted.entry.id, item);
  }
  const scan = scanV2PrivateEntries(mainRoot);
  if (scan.errors.length) {
    // 坏条目若静默跳过，写回会按 desired 重算并永久抹掉磁盘上的坏文件内容；先拒写。
    const err = new Error(`v2 私有库存在无法解析或文件名不符的条目，拒绝写入: ${scan.errors.map((e) => `${e.file ?? ''}:${e.code}`).join(', ')}`);
    err.code = 'V2_PRIVATE_ENTRY_INVALID';
    err.errors = scan.errors;
    throw err;
  }
  const existingIds = scan.entries.map((x) => x.id);
  // 先对全部条目做快照校验 / schema 校验，任何一条冲突都整批不落盘（校验与写入分成两段）。
  const plan = [];
  for (const [id, { entry, body, machine }] of desired) {
    const cur = readPrivateEntry(mainRoot, id, { mainRoot });
    // 乐观校验：不能用「此刻刚读到的 cur.entryHash」当 baseHash —— 那只能防读后写，
    // 防不住 readKnowledge 快照之后的并发修改（会被静默覆盖）。
    if (snapshot) {
      if (snapshot.has(id)) {
        const expected = snapshot.get(id);
        if (!cur || !cur.ok) throw concurrentEditError(id, expected, cur && !cur.ok ? 'corrupt' : null);
        if (cur.entryHash !== expected) throw concurrentEditError(id, expected, cur.entryHash);
      } else if (cur && cur.ok) {
        throw concurrentEditError(id, null, cur.entryHash);
      }
    }
    if (cur && cur.ok) {
      // normalizeItem 不承载的 v2 人类字段：写回时沿用原条目，避免运行时写一次就把它们清空。
      const rawItem = rawById.get(id) ?? {};
      const ex = cur.entry;
      if (!Array.isArray(rawItem.PR)) entry.PR = Array.isArray(ex.PR) ? ex.PR : entry.PR;
      if (!Array.isArray(rawItem.commits)) entry.commits = Array.isArray(ex.commits) ? ex.commits : entry.commits;
      if (!rawItem.updatedAt) entry.updatedAt = String(ex.updatedAt ?? entry.updatedAt);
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
      plan.push({ id, action: 'create', entry, body, machine, desiredHash });
      continue;
    }
    if (cur.entryHash !== desiredHash) {
      plan.push({
        id, action: 'update', entry, body, machine, desiredHash,
        baseHash: snapshot ? snapshot.get(id) : cur.entryHash,
      });
      continue;
    }
    plan.push({ id, action: 'sidecar', machine, desiredHash });
  }
  for (const id of existingIds) {
    if (desired.has(id)) continue;
    if (snapshot) {
      const cur = readPrivateEntry(mainRoot, id, { mainRoot });
      const expected = snapshot.has(id) ? snapshot.get(id) : null;
      if (!snapshot.has(id) || !cur || !cur.ok || cur.entryHash !== expected) {
        throw concurrentEditError(id, expected, cur && cur.ok ? cur.entryHash : null);
      }
    }
    plan.push({ id, action: 'delete' });
  }
  const writes = [];
  for (const step of plan) {
    const { id } = step;
    if (step.action === 'delete') {
      await deletePrivateEntry(mainRoot, id, { mainRoot, reason: 'v2-sync-removed' });
      writes.push({ id, action: 'delete' });
      continue;
    }
    if (step.action === 'create') {
      const created = await writePrivateEntry(mainRoot, step.entry, { body: step.body, writer: 'core', mainRoot });
      if (!created?.ok) {
        const err = new Error(`v2 条目写入失败(${id}): ${created?.code ?? created?.status ?? 'UNKNOWN'}`);
        err.code = created?.code ?? 'V2_WRITE_FAILED';
        err.result = created;
        throw err;
      }
      await syncMachineSidecar(mainRoot, id, step.machine);
      writes.push({ id, action: 'create', entryHash: step.desiredHash });
      continue;
    }
    if (step.action === 'update') {
      const updated = await writePrivateEntry(mainRoot, step.entry, {
        body: step.body, baseHash: step.baseHash, writer: 'core', mainRoot,
      });
      if (!updated?.ok) {
        const err = new Error(`v2 条目更新失败(${id}): ${updated?.code ?? updated?.status ?? 'UNKNOWN'}`);
        err.code = updated?.code ?? 'V2_WRITE_FAILED';
        err.result = updated;
        throw err;
      }
      await syncMachineSidecar(mainRoot, id, step.machine);
      writes.push({ id, action: 'update', entryHash: step.desiredHash });
      continue;
    }
    await syncMachineSidecar(mainRoot, id, step.machine);
  }
  return { ok: true, writes };
}

/** 读取 v2 私有库的 v1 item 形（未经 store normalizeItem）。 */
export function readV2PrivateItems(root) {
  const mainRoot = privateRootOf(root);
  return readV2PrivateEntries(mainRoot).map((x) => v2ToItem(x.entry, x.sidecar, x.body));
}
