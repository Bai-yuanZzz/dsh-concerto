/**
 * concerto-knowledge-migration —— S4 一次性迁移与切换（设计稿 §4.2.1 / §4.3.3 / §7 / §8 S4）。
 *
 * 输入只读：`.Concerto/memory/knowledge.json`（readKnowledge 语义）与 `docs/knowledge/*.md`
 * 旧 JSON frontmatter（readPublicKB 语义）。dry-run 零写；apply 先快照旧文件再写 v2 产物，
 * 最后原子写切换标记（`.Concerto/memory/knowledge-v2.json`）——标记不存在前运行时仍走 v1。
 * rollback 恢复快照并清理 v2 产物。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, cpSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  ENTRY_FORMAT_VERSION, entryHashV2, parseEntry, stringifyEntry, validateEntry,
} from './concerto-entry-codec.js';
import { normalizeKnowledgeItem, normalizeEnv, KNOWLEDGE_LEVELS } from './concerto-knowledge-store.js';
import {
  readVerifyRecords, validateVerifyRefsInRecords, verifyTargetHash,
} from './concerto-verify-records.js';
import {
  canonicalPublicEntry, hashPublicEntry, projectionFile, PUBLIC_KB_DIR, PublicWriteGate,
  publicEntryViewFromV2, publicEntryViewToV2, readPublicKB,
} from './concerto-public-kb.js';
import { privateRootOf } from './concerto-private-root.js';
import { mainWorktreeOf } from './concerto-ledger-root.js';
import { updateEntrySidecar, writeEntrySidecar } from './concerto-knowledge-sidecar.js';
import { readPrivateEntry, writePrivateEntry } from './concerto-md-store-port.js';
import {
  isKnowledgeV2Active, itemToV2, LEGACY_ITEM_KEYS, syncMachineSidecar, v2SwitchPath,
  v2ToItem,
} from './concerto-knowledge-v2.js';
import { writeFileAtomicAsync, withFileLock } from './fs-lock.js';

export const MIGRATION_REL = join('.Concerto', 'memory', 'knowledge-migration');
export const SNAPSHOT_REL = join(MIGRATION_REL, 'snapshot');
export const LEGACY_STORE_REL = join('.Concerto', 'memory', 'knowledge.json');
export const PRIVATE_DIR = 'knowledge-private';

/** normalizeItem 每个字段（含嵌套子键）的落点：human / 正文 / 侧车。 */
export const FIELD_LANDING = {
  id: 'human:id',
  rule: 'human:title',
  detail: '正文 + human:solution 回退（problem.solution ?? detail）',
  tags: 'human:tags',
  repos: 'human:scopeRepos',
  'scope.repos': 'human:scopeRepos',
  'scope.folders': 'human:scopeFolders',
  'scope.roles': 'human:scopeRoles',
  'scope.env': 'human:scopeEnv（优先级 scope.env → env → problem.env）',
  'problem.symptom': 'human:symptoms',
  'problem.errorSignature': 'human:symptoms',
  'problem.rootCause': 'human:cause',
  'problem.solution': 'human:solution',
  'problem.env': 'human:scopeEnv（低优先级来源）',
  env: 'human:scopeEnv（中间优先级来源）',
  fingerprint: 'human:fingerprint*（对象五键 / 字符串 fingerprintText）',
  adrRefs: 'human:adrRefs（[{id,hash}] → "<id>@<hash>"）',
  source: 'sidecar:source（source[].issue → human:sourceIssues）',
  sourceKeys: 'sidecar:sourceKeys',
  recurrenceLowerBound: 'sidecar:recurrenceLowerBound',
  hits: 'sidecar:hits',
  status: 'human:status（读取时由 VerifyRecord 派生）',
  createdAt: 'human:createdAt',
  lastUsedAt: 'sidecar:lastUsedAt',
  lastVerifiedAt: 'sidecar:lastVerifiedAt',
  sameCause: 'sidecar:sameCause',
  promotion: 'sidecar:promotion',
  hardening: 'sidecar:hardening',
  gate: 'human:gate',
  nongate: 'human:nongate（gate 非空时清空）',
  blame: 'sidecar:blame',
  invalidBlame: 'sidecar:invalidBlame',
  signal: 'sidecar:signal',
  blockedReason: 'sidecar:blockedReason',
  blockedAt: 'sidecar:blockedAt',
  expiresAt: 'sidecar:expiresAt',
  kind: 'human:type（缺省 fact）',
  level: 'human:level（私有层缺省 workspace；公开层只允许 repo）',
  verifyRefs: 'human:verifyRefs',
  feedback: 'sidecar:feedback（hits/failures/lastHitAt/lastFailedAt）',
  owner: 'human:owner',
  reviewAfter: 'human:reviewAfter',
  trust: 'human:trust',
  supersedes: 'human:supersedes',
  supersededBy: 'human:supersededBy',
  shareable: 'human:shareable',
  negative: 'sidecar:negative',
  conflict: 'sidecar:conflict',
  PR: 'human:PR',
  commits: 'human:commits',
  updatedAt: 'human:updatedAt',
};

const NESTED_ALLOWED = {
  feedback: ['hits', 'failures', 'lastHitAt', 'lastFailedAt'],
  blame: ['role', 'stage', 'evidence', 'source'],
  signal: ['kind', 'code'],
  promotion: ['state', 'issueId', 'at', 'gateIds', 'contentHash', 'reason', 'attempts', 'lastAttemptAt'],
  hardening: ['gate', 'state', 'reason', 'evidenceId', 'at'],
  negative: ['query', 'expiresAt', 'evidence', 'indexVersion', 'scope'],
  scope: ['repos', 'folders', 'roles', 'env'],
  problem: ['symptom', 'errorSignature', 'rootCause', 'solution', 'env'],
  fingerprint: ['gateId', 'errorCode', 'pathClass', 'commandClass', 'errorSignature'],
};

function nowOf(opts) {
  return opts?.now ?? new Date().toISOString();
}

function legacyStorePath(base) {
  return join(base, LEGACY_STORE_REL);
}

function snapshotDir(base) {
  return join(base, SNAPSHOT_REL);
}

function sidecarDir(base) {
  return join(base, '.Concerto', 'memory', 'knowledge-sidecar');
}

function publicDir(base) {
  return join(base, PUBLIC_KB_DIR);
}

function canonicalPath(p) {
  let abs;
  try { abs = realpathSync.native(resolve(String(p ?? ''))); } catch { abs = resolve(String(p ?? '')); }
  const flat = abs.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? flat.toLowerCase() : flat;
}

/** 必须在调用方传入的原始 root 上判定（privateRootOf 会先把副本解析成主工作树，再判就恒 false）。 */
function isLinkedWorktree(root) {
  try {
    const main = mainWorktreeOf(root);
    if (!main) return false;
    return canonicalPath(root) !== canonicalPath(main);
  } catch { return false; }
}

function readLegacyStore(base) {
  const file = legacyStorePath(base);
  if (!existsSync(file)) return { exists: false, items: [], error: null };
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (err) {
    return { exists: true, items: [], error: { code: 'LEGACY_STORE_UNREADABLE', msg: String(err?.message ?? err) } };
  }
  try {
    const data = JSON.parse(text);
    if (!Array.isArray(data?.items)) {
      return { exists: true, items: [], error: { code: 'LEGACY_STORE_INVALID', msg: 'knowledge.json 缺少 items 数组' } };
    }
    return { exists: true, items: data.items, error: null };
  } catch (err) {
    return { exists: true, items: [], error: { code: 'LEGACY_STORE_INVALID', msg: `knowledge.json 解析失败: ${err?.message ?? err}` } };
  }
}

function unknownKeysOf(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const out = [];
  for (const key of Object.keys(raw)) {
    if (!LEGACY_ITEM_KEYS.has(key)) { out.push(key); continue; }
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (key === 'source') {
      const list = Array.isArray(value) ? value : [value];
      for (const s of list) {
        if (!s || typeof s !== 'object') continue;
        for (const k of Object.keys(s)) if (!['repo', 'issue', 'role', 'at', 'key'].includes(k)) out.push(`source[].${k}`);
      }
      continue;
    }
    if (key === 'scope' || key === 'problem' || key === 'fingerprint' || key === 'feedback'
      || key === 'blame' || key === 'signal' || key === 'promotion' || key === 'hardening') {
      if (typeof value === 'object' && !Array.isArray(value)) {
        for (const k of Object.keys(value)) {
          if (!NESTED_ALLOWED[key]?.includes(k)) out.push(`${key}.${k}`);
        }
      }
      continue;
    }
    if (key === 'negative' && typeof value === 'object' && !Array.isArray(value)) {
      for (const k of Object.keys(value)) if (!NESTED_ALLOWED.negative.includes(k)) out.push(`negative.${k}`);
      if (value.scope && typeof value.scope === 'object') {
        for (const k of Object.keys(value.scope)) if (!['repos', 'folders', 'tags'].includes(k)) out.push(`negative.scope.${k}`);
      }
    }
    if (key === 'adrRefs' && Array.isArray(value)) {
      for (const r of value) {
        if (r && typeof r === 'object') {
          for (const k of Object.keys(r)) if (!['id', 'hash'].includes(k)) out.push(`adrRefs[].${k}`);
        }
      }
    }
  }
  return [...new Set(out)];
}

function envSourceWarnings(item) {
  const scope = item?.scope && typeof item.scope === 'object' ? item.scope : {};
  const problem = item?.problem && typeof item.problem === 'object' ? item.problem : {};
  const sources = [
    ['scope.env', normalizeEnv(scope.env)],
    ['env', normalizeEnv(item?.env)],
    ['problem.env', normalizeEnv(problem.env)],
  ].filter(([, v]) => v !== undefined);
  if (sources.length < 2) return [];
  const keys = new Set(sources.map(([, v]) => JSON.stringify(v)));
  if (keys.size <= 1) return [];
  return [{
    code: 'ENV_SOURCE_CONFLICT',
    msg: `env 多个来源取值不一致（按 scope.env → env → problem.env 取首个非空）: ${sources.map(([n]) => n).join(', ')}`,
  }];
}

function isPublicViewRaw(entry) {
  return entry && typeof entry === 'object' && !Array.isArray(entry);
}

function publicViewForV2(legacyView, raw) {
  const view = { ...canonicalPublicEntry(legacyView) };
  for (const k of ['level', 'gate', 'nongate', 'trust', 'supersedes', 'supersededBy']) {
    if (raw && raw[k] !== undefined) view[k] = raw[k];
  }
  return view;
}

function fieldDiffOf(a, b) {
  const out = [];
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  for (const k of keys) {
    if (JSON.stringify(a?.[k]) !== JSON.stringify(b?.[k])) out.push(k);
  }
  return out.sort();
}

/**
 * 迁移后的 status 派生必须与运行时 validateVerifyRefs 同源：VerifyRecord.targetHash 是
 * v1 item 形（verifyTargetHash(item)），不是 v2 entry 的 entryVerifyTargetHash；因此先把
 * 迁移后的 entry/machine/body 还原成 item、走 store 的 normalizeItem，再校验记录。
 */
function deriveMigratedStatus(entry, machine, body, records) {
  const declared = typeof entry?.status === 'string' ? entry.status : '';
  if (declared !== 'verified') return declared;
  const refs = (Array.isArray(entry?.verifyRefs) ? entry.verifyRefs : [])
    .map((ref) => String(ref ?? '').trim()).filter(Boolean);
  if (!refs.length) return 'draft';
  const item = normalizeKnowledgeItem(v2ToItem(entry, machine, body), { fromStore: true });
  const target = { id: item.id, hash: verifyTargetHash(item) };
  return validateVerifyRefsInRecords(records, refs, target).ok ? 'verified' : 'stale';
}

function buildPublicPlan(base, publicIds) {
  const entries = [];
  const blocked = [];
  const conflicts = [];
  const warnings = [];
  let kb;
  try { kb = readPublicKB(base); } catch (err) {
    return {
      entries, blocked: [{ code: 'PUBLIC_READ_FAILED', msg: String(err?.message ?? err) }],
      conflicts, warnings, validEntries: [],
    };
  }
  for (const e of kb.errors ?? []) {
    warnings.push({ code: e.code ?? 'PUBLIC_KB_WARNING', msg: e.msg ?? '' });
  }
  for (const pub of kb.entries ?? []) {
    const id = pub.entry?.id ?? '';
    const file = pub.path;
    if (pub.hashVersion === 'v2') {
      // 已经迁成 v2（重跑/部分完成）：不改写，保留在投影里。
      entries.push({
        id, file, action: 'skip', hashVersion: 'v2', entry: pub.raw, body: pub.body,
        oldHash: pub.hash, v1RecomputedHash: null, match: null, fieldDiff: [], entryHash: pub.hash,
        warnings: [], errors: [],
      });
      continue;
    }
    if (!pub.valid) {
      blocked.push({ id, file, code: 'PUBLIC_ENTRY_INVALID', msg: (pub.errors ?? []).map((x) => x.msg || x.code).join('; ') });
      continue;
    }
    const raw = pub.raw;
    const legacyView = pub.entry;
    const view = publicViewForV2(legacyView, raw);
    const v2 = publicEntryViewToV2(view);
    v2.level = 'repo';
    const gate = PublicWriteGate(v2, {
      root: base, repo: '', body: pub.body, confirm: true, write: false,
      verifyMode: 'portable', checkAdr: false, skipRepoScope: true,
    });
    if (!gate.ok) {
      blocked.push({ id, file, code: 'PUBLIC_V2_INVALID', msg: (gate.errors ?? []).map((x) => x.msg || x.code).join('; ') });
      continue;
    }
    // 工作树文件必须与 canonical 内容一致，否则不拿 HEAD 的结果覆盖手改文件。
    let workingText = null;
    try { workingText = readFileSync(file, 'utf8'); } catch { workingText = null; }
    if (workingText === null) {
      blocked.push({ id, file, code: 'PUBLIC_FILE_MISSING', msg: `工作树缺少公开文件: ${file}` });
      continue;
    }
    const workingParsed = parseLegacyText(workingText);
    const workingHash = workingParsed ? hashPublicEntry(canonicalPublicEntry(workingParsed.meta)) : '';
    if (workingHash !== pub.hash) {
      blocked.push({
        id, file, code: 'PUBLIC_FILE_DIRTY',
        msg: `工作树公开文件与 canonical 快照不一致（${workingHash || '不可解析'} != ${pub.hash}），先提交或清理脏改`,
      });
      continue;
    }
    // dry-run：v2 产物先序列化再解析回来，按 v1 算法重建视图，与旧 hash 对账。
    const serialized = stringifyEntry(v2, pub.body);
    const reparsed = parseEntry(serialized, { filename: `${id}.md` });
    if (!reparsed.ok) {
      blocked.push({ id, file, code: 'V2_ROUNDTRIP_FAILED', msg: (reparsed.errors ?? []).map((x) => x.message || x.code).join('; ') });
      continue;
    }
    const rebuilt = publicEntryViewFromV2(reparsed.entry);
    rebuilt.lastVerifiedAt = String(raw?.lastVerifiedAt ?? '').trim();
    const v1RecomputedHash = hashPublicEntry(canonicalPublicEntry(rebuilt));
    const match = v1RecomputedHash === pub.hash;
    const fieldDiff = fieldDiffOf(canonicalPublicEntry(legacyView), canonicalPublicEntry(rebuilt));
    const warningsHere = [];
    for (const key of Object.keys(raw ?? {})) {
      if (!['id', 'type', 'status', 'title', 'symptoms', 'fingerprint', 'scope', 'cause', 'solution',
        'verifyRefs', 'sourceIssues', 'PR', 'commits', 'tags', 'owner', 'createdAt', 'updatedAt',
        'lastVerifiedAt', 'reviewAfter', 'shareable', 'adrRefs', 'level', 'gate', 'nongate', 'trust',
        'supersedes', 'supersededBy'].includes(key)) {
        warningsHere.push({ code: 'UNKNOWN_KEY', msg: `公开旧文件含未知键 ${key}（v2 不接受，迁移会丢弃）` });
      }
    }
    if (!match) {
      conflicts.push({
        id, file, oldHash: pub.hash, v1RecomputedHash, fieldDiff,
        msg: 'v1 视图重建后 hash 与旧公开文件不一致，未自动覆盖；请核对映射后重跑',
      });
    }
    entries.push({
      id, file, action: match ? 'convert' : 'blocked', hashVersion: 'v1',
      entry: v2, body: pub.body, sidecar: { lastVerifiedAt: String(raw?.lastVerifiedAt ?? '').trim() },
      oldHash: pub.hash, v1RecomputedHash, match, fieldDiff, entryHash: entryHashV2(v2, pub.body),
      warnings: warningsHere, errors: [],
    });
  }
  // 公开层已存在 v2 条目时按 v2 hash 参与投影。
  return { entries, blocked, conflicts, warnings, validEntries: kb.entries ?? [] };
}

function parseLegacyText(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''));
  if (!m) return null;
  try {
    const meta = JSON.parse(m[1]);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
    if (meta.formatVersion !== undefined) return null;
    return { meta, body: m[2] };
  } catch { return null; }
}

/**
 * dry-run 计划（只读，零写）。返回逐条计数、字段落点、冲突/丢弃原因与 v1 hash 对账。
 */
export function planKnowledgeMigration(root, opts = {}) {
  const rawRoot = resolve(String(root ?? '').trim() || '.');
  if (isLinkedWorktree(rawRoot)) {
    return {
      ok: false, mode: 'dry-run', code: 'MIGRATION_REQUIRES_MAIN_WORKTREE',
      errors: [{ code: 'MIGRATION_REQUIRES_MAIN_WORKTREE', msg: '迁移只能在主工作区执行，不在 issue worktree 里跑' }],
      root: rawRoot,
    };
  }
  const base = privateRootOf(rawRoot);
  const generatedAt = nowOf(opts);
  const switched = isKnowledgeV2Active(base);
  const records = (() => { try { return readVerifyRecords(base); } catch { return []; } })();
  const legacy = readLegacyStore(base);
  const publicPlan = buildPublicPlan(base, new Set());
  const publicValid = new Set((publicPlan.validEntries ?? []).filter((x) => x.entry?.id).map((x) => x.entry.id));

  const privateBlocked = [];
  const privateConflicts = [];
  const privateWarnings = [];
  const privateEntries = [];
  if (legacy.error) privateBlocked.push({ code: legacy.error.code, msg: legacy.error.msg });

  const seenIds = new Set();
  for (let index = 0; index < legacy.items.length; index += 1) {
    const raw = legacy.items[index];
    const id = String(raw?.id ?? '').trim();
    if (!id) { privateBlocked.push({ index, code: 'MISSING_ID', msg: '旧条目缺少 id' }); continue; }
    if (seenIds.has(id)) { privateBlocked.push({ index, id, code: 'DUPLICATE_ID', msg: `旧私有库重复 id: ${id}` }); continue; }
    seenIds.add(id);
    if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(id)) {
      privateBlocked.push({ index, id, code: 'INVALID_ID', msg: `id 不能作文件名: ${id}` });
      continue;
    }
    const normalized = normalizeKnowledgeItem(raw, { fromStore: true });
    const rawLevel = raw?.level;
    const explicitLevel = rawLevel === undefined || rawLevel === null ? '' : String(rawLevel).trim();
    if (explicitLevel !== '' && !KNOWLEDGE_LEVELS.includes(explicitLevel)) {
      privateBlocked.push({
        id, code: 'INVALID_LEVEL',
        msg: `旧私有条目 level 非法（${explicitLevel}）：只接受 ${KNOWLEDGE_LEVELS.join('/')}，不静默降级`,
      });
      continue;
    }
    if (explicitLevel === 'repo' && !publicValid.has(id)) {
      privateConflicts.push({
        id, code: 'PRIVATE_REPO_LEVEL_WITHOUT_PUBLIC_CANONICAL',
        msg: `旧私有条目显式 level=repo 但没有公开 canonical：repo 级只落公开层，不静默降级；请人工确认改 level=workspace 或先在公开层发布`,
        resolution: 'requires-manual-confirmation',
      });
      continue;
    }
    const rawSolution = raw?.problem && typeof raw.problem === 'object' && Object.prototype.hasOwnProperty.call(raw.problem, 'solution')
      ? raw.problem.solution : undefined;
    const converted = itemToV2({
      ...normalized,
      ...(rawSolution === ''
        ? { problem: { ...(normalized.problem ?? {}), solution: '' } }
        : {}),
      PR: Array.isArray(raw?.PR) ? raw.PR : normalized.PR,
      commits: Array.isArray(raw?.commits) ? raw.commits : normalized.commits,
      updatedAt: raw?.updatedAt ?? normalized.updatedAt,
    });
    const warningsHere = [];
    if (converted.levelDowngraded) {
      warningsHere.push({
        code: 'LEVEL_DOWNGRADED',
        msg: `旧私有条目 level=${explicitLevel}，迁移到私有层 workspace（公开 canonical 存在，本地条目转 stale）`,
      });
    }
    const declaredStatus = converted.entry.status;
    converted.entry.status = deriveMigratedStatus(converted.entry, converted.machine, converted.body, records);
    if (declaredStatus === 'verified' && converted.entry.status !== 'verified') {
      warningsHere.push({
        code: 'STATUS_DERIVED',
        msg: `status verified 缺少有效 VerifyRecord，按 verifyRefs 派生为 ${converted.entry.status}`,
      });
    }
    warningsHere.push(...envSourceWarnings(raw));
    const unknownKeys = unknownKeysOf(raw);
    if (unknownKeys.length) {
      warningsHere.push({ code: 'UNKNOWN_KEY', msg: `旧私有条目含未知键（v2 白名单外）: ${unknownKeys.join(', ')}` });
    }
    if (publicValid.has(id)) {
      privateConflicts.push({
        id, code: 'PRIVATE_PUBLIC_ID_CONFLICT',
        msg: `私有与公开同 id：按 §6.2 repo（公开层）优先，本地条目迁移为 stale / conflict=repo-canonical`,
        resolution: 'repo-canonical',
      });
      converted.entry.status = 'stale';
      converted.machine.conflict = 'repo-canonical';
    }
    const schema = validateEntry(converted.entry);
    if (!schema.ok) {
      privateBlocked.push({
        id, code: 'V2_ENTRY_INVALID',
        msg: (schema.errors ?? []).map((x) => `${x.code}:${x.message}`).join('; '),
      });
      continue;
    }
    const body = converted.body;
    const entryHash = entryHashV2(converted.entry, body);
    const cur = readPrivateEntry(base, id, { mainRoot: base });
    let action;
    if (cur === null) action = 'create';
    else if (!cur.ok) {
      privateBlocked.push({ id, code: 'CURRENT_ENTRY_UNREADABLE', msg: `已有 v2 私有条目不可解析: ${id}` });
      continue;
    } else if (cur.entryHash === entryHash) action = 'skip';
    else action = 'update';
    privateEntries.push({
      id, index, action, entry: converted.entry, body, machine: converted.machine,
      entryHash, currentHash: cur?.ok ? cur.entryHash : null,
      declaredStatus, derivedStatus: converted.entry.status,
      unknownKeys, warnings: warningsHere,
      fields: Object.keys(normalized),
    });
    for (const w of warningsHere) privateWarnings.push({ id, ...w });
  }
  delete publicPlan.validEntries;
  const publicEntries = publicPlan.entries;
  const counts = {
    private: {
      total: legacy.items.length,
      create: privateEntries.filter((e) => e.action === 'create').length,
      update: privateEntries.filter((e) => e.action === 'update').length,
      skip: privateEntries.filter((e) => e.action === 'skip').length,
      blocked: privateBlocked.length,
    },
    public: {
      total: publicEntries.length,
      create: publicEntries.filter((e) => e.action !== 'skip').length,
      skip: publicEntries.filter((e) => e.action === 'skip').length,
      blocked: publicPlan.blocked.length + publicEntries.filter((e) => e.action === 'blocked').length,
    },
  };
  const blocked = [...privateBlocked, ...publicPlan.blocked, ...publicEntries
    .filter((e) => e.action === 'blocked')
    .map((e) => ({ id: e.id, file: e.file, code: 'PUBLIC_HASH_MISMATCH', msg: 'v1 视图重建 hash 不一致' }))];
  const conflicts = [...privateConflicts, ...publicPlan.conflicts];
  const warnings = [...privateWarnings, ...publicPlan.warnings];
  const blockingConflicts = conflicts.filter((c) => c.code !== 'PRIVATE_PUBLIC_ID_CONFLICT');
  return {
    ok: blocked.length === 0 && blockingConflicts.length === 0,
    mode: 'dry-run',
    root: base,
    generatedAt,
    switched,
    fieldLanding: FIELD_LANDING,
    counts,
    totals: {
      legacyPrivate: legacy.items.length,
      legacyPublic: publicEntries.length,
      create: counts.private.create + counts.private.update + counts.public.create,
      skip: counts.private.skip + counts.public.skip,
      blocked: blocked.length,
      conflicts: conflicts.length,
    },
    private: { source: LEGACY_STORE_REL, counts: counts.private, entries: privateEntries, blocked: privateBlocked, conflicts: privateConflicts, warnings: privateWarnings },
    public: { source: 'docs/knowledge/*.md', counts: counts.public, entries: publicEntries, blocked: publicPlan.blocked, conflicts: publicPlan.conflicts, warnings: publicPlan.warnings },
    blocked,
    conflicts,
    warnings,
  };
}

function snapshotManifestPath(base) {
  return join(snapshotDir(base), 'manifest.json');
}

function createSnapshot(base, now) {
  const snap = snapshotDir(base);
  const manifestPath = snapshotManifestPath(base);
  if (existsSync(manifestPath)) return { reused: true, dir: snap };
  rmSync(snap, { recursive: true, force: true });
  mkdirSync(snap, { recursive: true });
  const manifest = {
    version: 1,
    createdAt: now,
    sourceRoot: base,
    hasKnowledgeJson: existsSync(legacyStorePath(base)),
    hasPublicDir: existsSync(publicDir(base)),
    hasSidecarDir: existsSync(sidecarDir(base)),
    hasProjection: existsSync(projectionFile(base)),
    hasSwitch: existsSync(v2SwitchPath(base)),
    hasPrivateDir: existsSync(join(base, PRIVATE_DIR)),
  };
  if (manifest.hasKnowledgeJson) cpSync(legacyStorePath(base), join(snap, 'knowledge.json'));
  if (manifest.hasPublicDir) cpSync(publicDir(base), join(snap, 'public'), { recursive: true });
  if (manifest.hasSidecarDir) cpSync(sidecarDir(base), join(snap, 'sidecar'), { recursive: true });
  if (manifest.hasProjection) cpSync(projectionFile(base), join(snap, 'kb-projection.json'));
  if (manifest.hasSwitch) cpSync(v2SwitchPath(base), join(snap, 'switch.json'));
  if (manifest.hasPrivateDir) cpSync(join(base, PRIVATE_DIR), join(snap, 'private'), { recursive: true });
  return { reused: false, dir: snap, manifest };
}

async function writeSnapshotManifest(base, manifest) {
  const file = snapshotManifestPath(base);
  mkdirSync(dirname(file), { recursive: true });
  await writeFileAtomicAsync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

async function restoreSnapshot(base) {
  const snap = snapshotDir(base);
  const manifestPath = snapshotManifestPath(base);
  if (!existsSync(manifestPath)) {
    return { ok: false, code: 'SNAPSHOT_NOT_FOUND', errors: [{ code: 'SNAPSHOT_NOT_FOUND', msg: '没有可回滚的快照' }] };
  }
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch (err) {
    return { ok: false, code: 'SNAPSHOT_CORRUPT', errors: [{ code: 'SNAPSHOT_CORRUPT', msg: String(err?.message ?? err) }] };
  }
  if (existsSync(v2SwitchPath(base))) rmSync(v2SwitchPath(base), { force: true });
  if (existsSync(join(base, PRIVATE_DIR))) rmSync(join(base, PRIVATE_DIR), { recursive: true, force: true });
  if (manifest.hasPrivateDir) {
    mkdirSync(join(base, PRIVATE_DIR), { recursive: true });
    cpSync(join(snap, 'private'), join(base, PRIVATE_DIR), { recursive: true });
  }
  if (manifest.hasKnowledgeJson) {
    mkdirSync(dirname(legacyStorePath(base)), { recursive: true });
    cpSync(join(snap, 'knowledge.json'), legacyStorePath(base));
  } else if (existsSync(legacyStorePath(base))) rmSync(legacyStorePath(base), { force: true });
  if (existsSync(publicDir(base))) rmSync(publicDir(base), { recursive: true, force: true });
  if (manifest.hasPublicDir) {
    mkdirSync(dirname(publicDir(base)), { recursive: true });
    cpSync(join(snap, 'public'), publicDir(base), { recursive: true });
  }
  if (existsSync(sidecarDir(base))) rmSync(sidecarDir(base), { recursive: true, force: true });
  if (manifest.hasSidecarDir) {
    mkdirSync(dirname(sidecarDir(base)), { recursive: true });
    cpSync(join(snap, 'sidecar'), sidecarDir(base), { recursive: true });
  }
  if (existsSync(projectionFile(base))) rmSync(projectionFile(base), { force: true });
  if (manifest.hasProjection) {
    mkdirSync(dirname(projectionFile(base)), { recursive: true });
    cpSync(join(snap, 'kb-projection.json'), projectionFile(base));
  }
  if (manifest.hasSwitch) cpSync(join(snap, 'switch.json'), v2SwitchPath(base));
  rmSync(snap, { recursive: true, force: true });
  return { ok: true, restored: true, createdAt: manifest.createdAt };
}

/**
 * apply：维护窗口前置 → dry-run 计划 → 快照 → 写 v2（私有+公开+投影）→ 原子写切换标记。
 * 重复 apply（已切换）为 no-op，不再新增/改写。失败时保留快照，可 rollback。
 */
export async function applyKnowledgeMigration(root, opts = {}) {
  const rawRoot = resolve(String(root ?? '').trim() || '.');
  if (isLinkedWorktree(rawRoot)) {
    return { ok: false, applied: false, code: 'MIGRATION_REQUIRES_MAIN_WORKTREE', errors: [{ code: 'MIGRATION_REQUIRES_MAIN_WORKTREE', msg: '迁移只能在主工作区执行' }] };
  }
  const base = privateRootOf(rawRoot);
  const windowCheck = typeof opts.maintenanceWindow === 'function'
    ? opts.maintenanceWindow()
    : opts.maintenanceWindow !== false;
  if (!windowCheck) {
    return { ok: false, applied: false, code: 'MAINTENANCE_WINDOW_REQUIRED', errors: [{ code: 'MAINTENANCE_WINDOW_REQUIRED', msg: '需要无在飞写入的维护窗口才能切换（opts.maintenanceWindow）' }] };
  }
  const now = nowOf(opts);
  if (isKnowledgeV2Active(base)) {
    return { ok: true, applied: false, alreadySwitched: true, root: base, at: now };
  }
  const plan = planKnowledgeMigration(base, { now });
  if (!plan.ok) {
    return {
      ok: false, applied: false, code: 'MIGRATION_BLOCKED', plan,
      errors: [...plan.blocked, ...plan.conflicts.filter((c) => c.code !== 'PRIVATE_PUBLIC_ID_CONFLICT')]
        .map((b) => `${b.code}:${b.id ?? ''} ${b.msg ?? ''}`.trim()),
    };
  }
  return withFileLock(join(base, '.Concerto', 'memory', 'locks', 'knowledge-migration.lock'), async () => {
    if (isKnowledgeV2Active(base)) return { ok: true, applied: false, alreadySwitched: true, root: base, at: now };
    // 重新计算，避免锁外计划与磁盘状态分叉。
    const fresh = planKnowledgeMigration(base, { now });
    if (!fresh.ok) {
      return {
        ok: false, applied: false, code: 'MIGRATION_BLOCKED', plan: fresh,
        errors: [...fresh.blocked, ...fresh.conflicts.filter((c) => c.code !== 'PRIVATE_PUBLIC_ID_CONFLICT')]
          .map((b) => `${b.code}:${b.id ?? ''} ${b.msg ?? ''}`.trim()),
      };
    }
    const snap = createSnapshot(base, now);
    await writeSnapshotManifest(base, snap.manifest ?? JSON.parse(readFileSync(snapshotManifestPath(base), 'utf8')));
    const written = { private: [], public: [], sidecars: [], projection: null };

    for (const e of fresh.private.entries) {
      if (e.action !== 'skip') {
        const kwargs = { body: e.body, writer: 'migration', now, mainRoot: base };
        if (e.action === 'update' && e.currentHash) kwargs.baseHash = e.currentHash;
        const res = await writePrivateEntry(base, e.entry, kwargs);
        if (!res?.ok) {
          return { ok: false, applied: true, partial: true, code: 'PRIVATE_WRITE_FAILED', failed: { id: e.id, result: res }, written, snapshot: snap.dir };
        }
        written.private.push({ id: e.id, action: e.action, entryHash: e.entryHash });
      }
      // 条目与侧车分两步写：崩溃后重跑 action=skip 也必须补齐侧车机器字段（按 id merge，保留版本链）。
      try {
        await syncMachineSidecar(base, e.id, e.machine);
        written.sidecars.push(e.id);
      } catch (err) {
        return {
          ok: false, applied: true, partial: true, code: 'SIDECAR_WRITE_FAILED',
          failed: { id: e.id, message: String(err?.message ?? err) }, written, snapshot: snap.dir,
        };
      }
    }

    for (const e of fresh.public.entries) {
      if (e.action === 'skip') continue;
      const lockPath = join(base, '.Concerto', 'memory', 'locks', `public-kb-${e.id}.lock`);
      const res = await withFileLock(lockPath, async () => {
        const current = existsSync(e.file) ? readFileSync(e.file, 'utf8') : null;
        if (current === null) return { ok: false, code: 'PUBLIC_FILE_MISSING' };
        const parsed = parseLegacyText(current);
        const currentHash = parsed ? hashPublicEntry(canonicalPublicEntry(parsed.meta)) : '';
        if (currentHash !== e.oldHash) return { ok: false, code: 'BASE_HASH_MISMATCH', currentHash };
        mkdirSync(dirname(e.file), { recursive: true });
        await writeFileAtomicAsync(e.file, stringifyEntry(e.entry, e.body), 'utf8');
        if (e.sidecar?.lastVerifiedAt) {
          await updateEntrySidecar(base, e.id, (current) => ({
            ...(current ?? {}),
            lastVerifiedAt: e.sidecar.lastVerifiedAt,
          }));
        }
        return { ok: true };
      }, { code: 'PUBLIC_KB_LOCK_TIMEOUT', budgetMs: 15000 });
      if (!res.ok) {
        return { ok: false, applied: true, partial: true, code: 'PUBLIC_WRITE_FAILED', failed: { id: e.id, result: res }, written, snapshot: snap.dir };
      }
      written.public.push({ id: e.id, entryHash: e.entryHash, path: e.file });
    }

    const projectionEntries = fresh.public.entries
      .filter((e) => e.action !== 'blocked')
      .map((e) => ({ id: e.id, hash: e.entryHash }))
      .sort((a, b) => a.id.localeCompare(b.id));
    await writeFileAtomicAsync(projectionFile(base), `${JSON.stringify({ version: 1, entries: projectionEntries }, null, 2)}\n`, 'utf8');
    written.projection = projectionEntries.length;

    const switchPayload = {
      version: 1,
      switchedAt: now,
      legacyKnowledgeJson: legacyStorePath(base),
      entries: {
        private: fresh.private.entries.length,
        public: fresh.public.entries.length,
      },
    };
    await writeFileAtomicAsync(v2SwitchPath(base), `${JSON.stringify(switchPayload, null, 2)}\n`, 'utf8');
    let gitRoot = '';
    try { gitRoot = mainWorktreeOf(base) ?? ''; } catch { gitRoot = ''; }
    const publicCommitRequired = Boolean(gitRoot && written.public.length > 0);
    const migrationWarnings = publicCommitRequired ? [{
      code: 'PUBLIC_MIGRATION_REQUIRES_COMMIT',
      msg: '公开层已写 v2 文件到工作树但尚未提交；readPublicKB 以 git HEAD 为 canonical，'
        + '请在同一维护窗口内提交迁移产物（git add docs/knowledge && git commit）后再恢复运行时，'
        + '否则切换标记已生效而公开层仍读到旧 v1 快照',
      files: written.public.map((x) => x.path),
    }] : [];
    return {
      ok: true, applied: true, root: base, at: now,
      counts: fresh.totals, written, snapshot: snap.dir,
      publicCommitRequired, warnings: migrationWarnings,
      plan: {
        counts: fresh.totals,
        private: fresh.private.entries.map((x) => ({ id: x.id, action: x.action, entryHash: x.entryHash, warnings: x.warnings })),
        public: fresh.public.entries.map((x) => ({ id: x.id, action: x.action, oldHash: x.oldHash, v1RecomputedHash: x.v1RecomputedHash, match: x.match, fieldDiff: x.fieldDiff, entryHash: x.entryHash })),
      },
    };
  });
}

/** rollback：原子恢复快照（旧 knowledge.json / 公开层 / 侧车 / 投影）并清理 v2 产物。 */
export async function rollbackKnowledgeMigration(root, opts = {}) {
  const rawRoot = resolve(String(root ?? '').trim() || '.');
  if (isLinkedWorktree(rawRoot)) {
    return { ok: false, code: 'MIGRATION_REQUIRES_MAIN_WORKTREE', errors: [{ code: 'MIGRATION_REQUIRES_MAIN_WORKTREE', msg: '回滚只能在主工作区执行' }] };
  }
  const base = privateRootOf(rawRoot);
  return withFileLock(join(base, '.Concerto', 'memory', 'locks', 'knowledge-migration.lock'), async () => {
    const res = await restoreSnapshot(base);
    return { ...res, at: nowOf(opts), root: base };
  });
}
