/**
 * concerto-knowledge-migration —— S4 一次性迁移与切换（设计稿 §4.2.1 / §4.3.3 / §7 / §8 S4）。
 *
 * 输入只读：`.Concerto/memory/knowledge.json`（readKnowledge 语义）与 `docs/knowledge/*.md`
 * 旧 JSON frontmatter（readPublicKB 语义）。dry-run 零写；apply 先快照旧文件再写 v2 产物，
 * 最后原子写切换标记（`.Concerto/memory/knowledge-v2.json`）——标记不存在前运行时仍走 v1。
 * rollback 恢复快照并清理 v2 产物。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, cpSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  canonicalJson, ENTRY_FORMAT_VERSION, entryHashV2, parseEntry, stringifyEntry, validateEntry,
} from './concerto-entry-codec.js';
import {
  knowledgeStoreLockPath, normalizeKnowledgeItem, normalizeEnv, KNOWLEDGE_LEVELS,
} from './concerto-knowledge-store.js';
import { loadIssues } from './concerto-store.js';
import {
  readVerifyRecords, validateVerifyRefsInRecords, verifyTargetHash,
} from './concerto-verify-records.js';
import {
  canonicalPublicEntry, hashPublicEntry, projectionFile, PUBLIC_KB_DIR, PublicWriteGate,
  publicEntryViewFromV2, publicEntryViewToV2, readPublicKB,
} from './concerto-public-kb.js';
import { privateRootOf } from './concerto-private-root.js';
import { mainWorktreeOf, isLinkedWorktreeDir } from './concerto-ledger-root.js';
import {
  sidecarLocksRoot, updateEntrySidecar, writeEntrySidecar,
} from './concerto-knowledge-sidecar.js';
import {
  privateStoreLockPath, readPrivateEntry, writePrivateEntry,
} from './concerto-md-store-port.js';
import {
  isKnowledgeV2Active, itemToV2, LEGACY_ITEM_KEYS, syncMachineSidecar, v2SwitchPath,
  v2ToItem,
} from './concerto-knowledge-v2.js';
import { MIGRATION_PENDING_REL, pendingMigrationPath } from './concerto-knowledge-v2-state.js';
import { writeFileAtomicAsync, withFileLock } from './fs-lock.js';

export const MIGRATION_REL = join('.Concerto', 'memory', 'knowledge-migration');
export const SNAPSHOT_REL = join(MIGRATION_REL, 'snapshot');
export const PENDING_REL = MIGRATION_PENDING_REL;
export const LEGACY_STORE_REL = join('.Concerto', 'memory', 'knowledge.json');
export const PRIVATE_DIR = 'knowledge-private';
export const MIGRATION_LOCK_FILE = 'knowledge-migration.lock';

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
  promotion: ['state', 'issueId', 'at', 'gateIds', 'contentHash', 'reason', 'attempts', 'lastAttemptAt', 'pendingCause'],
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

function pendingMarkerPath(base) {
  return pendingMigrationPath(base);
}

function sidecarDir(base) {
  return join(base, '.Concerto', 'memory', 'knowledge-sidecar');
}

function publicDir(base) {
  return join(base, PUBLIC_KB_DIR);
}

/**
 * 必须在调用方传入的原始 root 上判定（privateRootOf 会先把副本解析成主工作树，再判就恒 false）。
 * 用 git 的 git-dir/common-dir（共享 helper）：主工作树的子目录两者相同，不算副本。
 * git 检测失败时保守拒绝 —— 不允许把「git 检测失败」当「非 git 工作区」放行。
 */
function migrationRootGate(root, opts = {}) {
  try {
    if (!isLinkedWorktreeDir(root, { exec: opts?.gitExec })) return null;
    return { code: 'MIGRATION_REQUIRES_MAIN_WORKTREE', msg: '迁移只能在主工作区执行，不在 issue worktree 里跑' };
  } catch (err) {
    return {
      code: 'MIGRATION_REQUIRES_MAIN_WORKTREE',
      msg: `无法判定工作区是否为 issue worktree，保守拒绝迁移: ${err?.message ?? err}`,
    };
  }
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

function envSourceConflict(item) {
  const scope = item?.scope && typeof item.scope === 'object' ? item.scope : {};
  const problem = item?.problem && typeof item.problem === 'object' ? item.problem : {};
  const sources = [
    ['scope.env', normalizeEnv(scope.env)],
    ['env', normalizeEnv(item?.env)],
    ['problem.env', normalizeEnv(problem.env)],
  ].filter(([, v]) => v !== undefined);
  if (sources.length < 2) return null;
  const keys = new Set(sources.map(([, v]) => canonicalJson(v)));
  if (keys.size <= 1) return null;
  return {
    code: 'ENV_SOURCE_CONFLICT',
    msg: `env 多个来源取值不一致（不可逆合并会丢来源与取值）: ${sources.map(([n]) => n).join(', ')}；请人工确认后统一 env 再迁`,
    resolution: 'requires-manual-confirmation',
  };
}

function repoSourceConflict(item) {
  const scope = item?.scope && typeof item.scope === 'object' ? item.scope : {};
  const sorted = (v) => [...new Set((Array.isArray(v) ? v : [])
    .map((r) => String(r ?? '').trim().toLowerCase()).filter(Boolean))].sort();
  const top = sorted(item?.repos);
  const scoped = sorted(scope.repos);
  if (!top.length || !scoped.length) return null;
  if (JSON.stringify(top) === JSON.stringify(scoped)) return null;
  return {
    code: 'REPOS_SOURCE_CONFLICT',
    msg: `repos 与 scope.repos 取值不一致（top=[${top.join(', ')}], scope=[${scoped.join(', ')}]）；v2 会合并成同一组 repos，请人工确认后再迁`,
    resolution: 'requires-manual-confirmation',
  };
}

/** 维护窗口必须显式声明（true 或返回真值的函数）；未声明一律拒绝。 */
function maintenanceWindowDeclaration(value) {
  if (value === true) return { declared: true, source: 'operator:true' };
  if (typeof value === 'function') {
    try {
      const r = value();
      if (r === true) return { declared: true, source: 'operator:function' };
      if (r && typeof r === 'object' && r.ok === true) {
        return { declared: true, source: 'operator:function', operator: String(r.operator ?? '') };
      }
    } catch { /* 声明函数抛错按未声明处理 */ }
  }
  return { declared: false, source: '' };
}

const IN_FLIGHT_ISSUE_STATUSES = new Set(['RUNNING', 'REVIEW', 'APPROVING']);
const FRESH_LOCK_MS = 60 * 1000;

/**
 * 知识写入可能持有的全部锁：路径由各持锁模块导出（knowledge-store / md-store-port / sidecar），
 * 外加 `.Concerto/memory/locks` 与侧车 locks 目录下的实际锁；不在这里硬编码子集。
 */
function collectKnowledgeLockPaths(base) {
  const locks = new Map();
  const add = (lockPath, name) => {
    const key = resolve(lockPath);
    if (!locks.has(key)) locks.set(key, { path: lockPath, name });
  };
  const walk = (dir, prefix) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const p = join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.name.endsWith('.lock')) add(p, rel);
      else if (ent.isDirectory()) walk(p, rel);
    }
  };
  const memoryDir = join(base, '.Concerto', 'memory');
  add(knowledgeStoreLockPath(base), 'knowledge.json.lock');
  add(privateStoreLockPath(base), 'knowledge-sidecar/locks/private-store.lock');
  walk(join(memoryDir, 'locks'), '');
  walk(sidecarLocksRoot(base), 'knowledge-sidecar/locks');
  return [...locks.values()];
}

/**
 * 能机器检查的在飞写入：台账里 RUNNING/REVIEW/APPROVING 的单 + memory/locks 下未超龄的锁。
 * 进程内尚未落盘的写、未走锁的写查不到 —— 那部分由操作者声明维护窗口兜底，回执如实写。
 */
async function inspectInFlightWrites(base, excludeLock = '') {
  const issues = [];
  let ledger;
  try {
    ledger = await loadIssues(base);
  } catch (err) {
    return { ok: false, code: 'MAINTENANCE_CHECK_FAILED', msg: `读台账失败，无法确认无在飞写入: ${err?.message ?? err}` };
  }
  for (const issue of Array.isArray(ledger?.issues) ? ledger.issues : []) {
    const status = String(issue?.status ?? '').trim().toUpperCase();
    if (IN_FLIGHT_ISSUE_STATUSES.has(status)) {
      issues.push({ id: String(issue?.id ?? ''), status });
    }
  }
  const freshLocks = [];
  const excludeList = (Array.isArray(excludeLock) ? excludeLock : [excludeLock])
    .filter(Boolean)
    .map((x) => resolve(/[\\/]/.test(x) ? x : join(base, '.Concerto', 'memory', 'locks', x)));
  for (const lock of collectKnowledgeLockPaths(base)) {
    if (excludeList.includes(resolve(lock.path))) continue;
    let mtimeMs = 0;
    try { mtimeMs = statSync(lock.path).mtimeMs; } catch { continue; }
    if (Date.now() - mtimeMs < FRESH_LOCK_MS) {
      freshLocks.push({ name: lock.name, ageMs: Date.now() - mtimeMs });
    }
  }
  if (issues.length || freshLocks.length) {
    return { ok: false, code: 'MAINTENANCE_WINDOW_IN_FLIGHT', issues, locks: freshLocks };
  }
  return { ok: true, checks: { ledger: 'checked', locks: 'checked' } };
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
  const seenBlocked = new Set();
  const conflicts = [];
  const warnings = [];
  // 同一非法公开条目只计一次：kb.errors（按 path）与 !pub.valid（按 id/file）合并去重。
  const addBlocked = (b) => {
    const fileKey = b.file ?? b.path ?? '';
    const key = `${fileKey ? resolve(fileKey) : ''}|${b.id ?? ''}`;
    if (seenBlocked.has(key)) return;
    seenBlocked.add(key);
    blocked.push(b);
  };
  let kb;
  try { kb = readPublicKB(base); } catch (err) {
    return {
      entries, blocked: [{ code: 'PUBLIC_READ_FAILED', msg: String(err?.message ?? err) }],
      conflicts, warnings, validEntries: [],
    };
  }
  const idByPath = new Map((kb.entries ?? []).map((e) => [resolve(e.path), e.entry?.id ?? '']));
  // 公开层读取/快照/解析错误是 fail-closed：进 blocked（带路径与原因），plan.ok 不得为 true。
  for (const e of kb.errors ?? []) {
    const p = e.path ?? '';
    const id = p ? (idByPath.get(resolve(p)) ?? '') : '';
    addBlocked({
      ...(id ? { id } : {}),
      code: e.code ?? 'PUBLIC_KB_ERROR',
      msg: e.msg ?? '',
      ...(p ? { path: p, file: p } : {}),
    });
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
      addBlocked({ id, file, code: 'PUBLIC_ENTRY_INVALID', msg: (pub.errors ?? []).map((x) => x.msg || x.code).join('; ') });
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
      addBlocked({ id, file, code: 'PUBLIC_V2_INVALID', msg: (gate.errors ?? []).map((x) => x.msg || x.code).join('; ') });
      continue;
    }
    // 工作树文件必须与 canonical 内容一致，否则不拿 HEAD 的结果覆盖手改文件。
    let workingText = null;
    try { workingText = readFileSync(file, 'utf8'); } catch { workingText = null; }
    if (workingText === null) {
      addBlocked({ id, file, code: 'PUBLIC_FILE_MISSING', msg: `工作树缺少公开文件: ${file}` });
      continue;
    }
    const workingParsed = parseLegacyText(workingText);
    const workingHash = workingParsed ? hashPublicEntry(canonicalPublicEntry(workingParsed.meta)) : '';
    const plannedEntryHash = entryHashV2(v2, pub.body);
    let resumed = false;
    if (workingHash !== pub.hash) {
      // 重跑续做：工作树文件已是本次迁移的 v2 产物（hash 等于计划 entryHash），允许 resume。
      const asV2 = parseEntry(workingText, { filename: `${id}.md` });
      if (asV2.ok && asV2.entry.id === id && entryHashV2(asV2.entry, asV2.body) === plannedEntryHash) {
        resumed = true;
      } else {
        addBlocked({
          id, file, code: 'PUBLIC_FILE_DIRTY',
          msg: `工作树公开文件与 canonical 快照不一致（${workingHash || '不可解析'} != ${pub.hash}），先提交或清理脏改`,
        });
        continue;
      }
    }
    // dry-run：v2 产物先序列化再解析回来，按 v1 算法重建视图，与旧 hash 对账。
    const serialized = stringifyEntry(v2, pub.body);
    const reparsed = parseEntry(serialized, { filename: `${id}.md` });
    if (!reparsed.ok) {
      addBlocked({ id, file, code: 'V2_ROUNDTRIP_FAILED', msg: (reparsed.errors ?? []).map((x) => x.message || x.code).join('; ') });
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
    for (const w of warningsHere) warnings.push({ id, ...w });
    entries.push({
      id, file, action: match ? 'convert' : 'blocked', hashVersion: 'v1',
      entry: v2, body: pub.body, sidecar: { lastVerifiedAt: String(raw?.lastVerifiedAt ?? '').trim() },
      oldHash: pub.hash, v1RecomputedHash, match, fieldDiff, entryHash: plannedEntryHash,
      ...(resumed ? { resumed: true } : {}),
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
  const gate = migrationRootGate(rawRoot, opts);
  if (gate) {
    return {
      ok: false, mode: 'dry-run', code: gate.code,
      errors: [{ code: gate.code, msg: gate.msg }],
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
    const envConflict = envSourceConflict(raw);
    if (envConflict) {
      privateConflicts.push({ id, ...envConflict });
      continue;
    }
    const repoConflict = repoSourceConflict(normalized);
    if (repoConflict) {
      privateConflicts.push({ id, ...repoConflict });
      continue;
    }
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
      create: publicEntries.filter((e) => e.action !== 'skip' && e.action !== 'blocked').length,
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

function legacyStoreDigest(base) {
  const file = legacyStorePath(base);
  try {
    const text = readFileSync(file);
    return { exists: true, sha256: createHash('sha256').update(text).digest('hex') };
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, sha256: '' };
    throw err;
  }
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

function fileSha256(file) {
  try { return createHash('sha256').update(readFileSync(file)).digest('hex'); } catch { return null; }
}

/** 递归列出文件 → [{ key: 相对路径(/) , hash }]，用于 rollback 前的状态清单与差异报告。 */
function listFilesWithHash(dir, skip = null) {
  const out = [];
  const walk = (d, rel) => {
    let ents;
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) { walk(p, r); continue; }
      if (skip && skip(r)) continue;
      out.push({ key: r, hash: fileSha256(p) ?? '' });
    }
  };
  walk(dir, '');
  return out;
}

const privateKeys = (list) => list.map((x) => ({ key: x.key.replace(/\.md$/i, ''), hash: x.hash }));
const publicSkipReadme = (r) => r.toLowerCase() === 'readme.md';

/** 当前（或快照内）v2 状态清单：私有条目 / 公开条目 / 侧车文件。 */
function inventoryV2State(base) {
  return {
    private: privateKeys(listFilesWithHash(join(base, PRIVATE_DIR))),
    public: listFilesWithHash(publicDir(base), publicSkipReadme),
    sidecar: listFilesWithHash(sidecarDir(base)),
  };
}

function snapshotInventory(snap) {
  return {
    private: privateKeys(listFilesWithHash(join(snap, 'private'))),
    public: listFilesWithHash(join(snap, 'public'), publicSkipReadme),
    sidecar: listFilesWithHash(join(snap, 'sidecar')),
  };
}

function diffInventory(baseList, currentList) {
  const b = new Map((baseList ?? []).map((x) => [x.key, x.hash]));
  const c = new Map((currentList ?? []).map((x) => [x.key, x.hash]));
  return {
    added: [...c.keys()].filter((k) => !b.has(k)).sort(),
    modified: [...c.keys()].filter((k) => b.has(k) && b.get(k) !== c.get(k)).sort(),
    deleted: [...b.keys()].filter((k) => !c.has(k)).sort(),
  };
}

function publicLockPathsForRollback(base) {
  const ids = new Set();
  const addFrom = (dir) => {
    try {
      for (const n of readdirSync(dir)) {
        if (n.toLowerCase().endsWith('.md') && n.toLowerCase() !== 'readme.md') ids.add(n.replace(/\.md$/i, ''));
      }
    } catch { /* 目录不存在 */ }
  };
  addFrom(join(snapshotDir(base), 'public'));
  addFrom(publicDir(base));
  return [...ids].sort().map((id) => join(base, '.Concerto', 'memory', 'locks', `public-kb-${id}.lock`));
}

async function withRuntimeWriteLocks(paths, fn) {
  const uniq = [...new Set(paths.map((p) => resolve(p)))];
  const step = (i) => {
    if (i >= uniq.length) return fn();
    return withFileLock(uniq[i], () => step(i + 1), { code: 'ROLLBACK_LOCK_TIMEOUT', budgetMs: 15000 });
  };
  return step(0);
}

/** rollback 前另存当前 v2 状态，避免恢复旧快照时静默丢弃迁移后新增/修改的数据。 */
function createPreRollbackBackup(base, now, discarded) {
  const root = join(base, MIGRATION_REL, 'pre-rollback');
  const safe = String(now).replace(/[^0-9A-Za-z._-]/g, '-');
  let dir = join(root, safe);
  for (let i = 2; existsSync(dir); i += 1) dir = join(root, `${safe}-${i}`);
  mkdirSync(dir, { recursive: true });
  if (existsSync(join(base, PRIVATE_DIR))) cpSync(join(base, PRIVATE_DIR), join(dir, 'private'), { recursive: true });
  if (existsSync(publicDir(base))) cpSync(publicDir(base), join(dir, 'public'), { recursive: true });
  if (existsSync(sidecarDir(base))) cpSync(sidecarDir(base), join(dir, 'sidecar'), { recursive: true });
  if (existsSync(projectionFile(base))) cpSync(projectionFile(base), join(dir, 'kb-projection.json'));
  if (existsSync(v2SwitchPath(base))) cpSync(v2SwitchPath(base), join(dir, 'switch.json'));
  if (existsSync(pendingMarkerPath(base))) cpSync(pendingMarkerPath(base), join(dir, 'pending.json'));
  const manifest = {
    version: 1, createdAt: now, sourceRoot: base, discarded,
    hasPrivateDir: existsSync(join(base, PRIVATE_DIR)),
    hasPublicDir: existsSync(publicDir(base)),
    hasSidecarDir: existsSync(sidecarDir(base)),
  };
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { dir, manifest };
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
  // 侧车目录下 `locks/` 是运行时写锁（含 rollback 期间自己持有的 private-store.lock），
  // 恢复时保留它，不 rmSync 整个侧车目录，否则互斥锁会在恢复中途被删掉。
  const sidecar = sidecarDir(base);
  if (existsSync(sidecar)) {
    for (const ent of readdirSync(sidecar)) {
      if (ent === 'locks') continue;
      rmSync(join(sidecar, ent), { recursive: true, force: true });
    }
  }
  if (manifest.hasSidecarDir) {
    mkdirSync(sidecar, { recursive: true });
    for (const ent of readdirSync(join(snap, 'sidecar'))) {
      if (ent === 'locks') continue;
      cpSync(join(snap, 'sidecar', ent), join(sidecar, ent), { recursive: true });
    }
  }
  if (existsSync(projectionFile(base))) rmSync(projectionFile(base), { force: true });
  if (manifest.hasProjection) {
    mkdirSync(dirname(projectionFile(base)), { recursive: true });
    cpSync(join(snap, 'kb-projection.json'), projectionFile(base));
  }
  if (manifest.hasSwitch) cpSync(join(snap, 'switch.json'), v2SwitchPath(base));
  if (existsSync(pendingMarkerPath(base))) rmSync(pendingMarkerPath(base), { force: true });
  rmSync(snap, { recursive: true, force: true });
  return { ok: true, restored: true, createdAt: manifest.createdAt };
}

function windowFailure(res, extra = {}) {
  const parts = [];
  if (res.issues?.length) parts.push(`在飞单 ${res.issues.map((x) => `#${x.id}(${x.status})`).join(', ')}`);
  if (res.locks?.length) parts.push(`未超龄锁 ${res.locks.map((x) => x.name).join(', ')}`);
  const detail = parts.length ? parts.join('；') : res.msg ?? '';
  return {
    ok: false, ...extra, code: res.code,
    errors: [`${res.code}: ${detail}`],
    ...(res.issues?.length ? { inFlightIssues: res.issues } : {}),
    ...(res.locks?.length ? { inFlightLocks: res.locks } : {}),
  };
}

function summarizePlan(fresh) {
  return {
    counts: fresh.totals,
    private: fresh.private.entries.map((x) => ({ id: x.id, action: x.action, entryHash: x.entryHash, warnings: x.warnings })),
    public: fresh.public.entries.map((x) => ({ id: x.id, action: x.action, oldHash: x.oldHash, v1RecomputedHash: x.v1RecomputedHash, match: x.match, fieldDiff: x.fieldDiff, entryHash: x.entryHash })),
  };
}

function windowReceiptOf(decl, inFlight) {
  return {
    declared: true,
    source: decl.source,
    ...(decl.operator ? { operator: decl.operator } : {}),
    checks: inFlight.checks,
    unverified: '在飞会话的进程内/未落锁瞬时写无法跨进程完全枚举，由操作者声明维护窗口兜底',
  };
}

/**
 * apply：显式维护窗口 → dry-run 计划 → 快照 → 写 v2（私有+公开+投影）。
 * git 仓内写过公开层时不写切换标记（pending/finalize 协议：运行时仍完整走 v1，提交公开 v2 后
 * 调 finalize 才原子写切换标记）；无公开写入（非 git 仓/公开全 skip）直接原子写切换标记。
 * 重复 apply（已切换/pending）为 no-op，不再新增/改写。失败时保留快照，可 rollback。
 */
export async function applyKnowledgeMigration(root, opts = {}) {
  const rawRoot = resolve(String(root ?? '').trim() || '.');
  const gate = migrationRootGate(rawRoot, opts);
  if (gate) {
    return { ok: false, applied: false, code: gate.code, errors: [{ code: gate.code, msg: gate.msg }] };
  }
  const base = privateRootOf(rawRoot);
  const now = nowOf(opts);
  // 已切换 / 已 pending 的重复 apply 是纯 no-op：先于维护窗口声明检查早退（不写、不报错）。
  if (isKnowledgeV2Active(base)) {
    return { ok: true, applied: false, alreadySwitched: true, root: base, at: now };
  }
  if (existsSync(pendingMarkerPath(base))) {
    return {
      ok: true, applied: false, pending: true, alreadyPending: true, publicCommitRequired: true,
      pendingMarker: pendingMarkerPath(base), root: base, at: now,
      maintenanceWindow: { declared: false, source: '', checks: 'pending no-op' },
    };
  }
  const windowDecl = maintenanceWindowDeclaration(opts.maintenanceWindow);
  if (!windowDecl.declared) {
    return {
      ok: false, applied: false, code: 'MAINTENANCE_WINDOW_REQUIRED',
      errors: ['MAINTENANCE_WINDOW_REQUIRED: 需要显式声明维护窗口（opts.maintenanceWindow=true 或返回真值的函数），并确认无在飞写入'],
      maintenanceWindow: { declared: false },
    };
  }
  const preflight = await inspectInFlightWrites(base);
  if (!preflight.ok) return windowFailure(preflight, { applied: false, root: base, at: now });
  const plan = planKnowledgeMigration(base, { now, gitExec: opts.gitExec });
  if (!plan.ok) {
    return {
      ok: false, applied: false, code: 'MIGRATION_BLOCKED', plan,
      errors: [...plan.blocked, ...plan.conflicts.filter((c) => c.code !== 'PRIVATE_PUBLIC_ID_CONFLICT')]
        .map((b) => `${b.code}:${b.id ?? ''} ${b.msg ?? ''}`.trim()),
    };
  }
  return withFileLock(join(base, '.Concerto', 'memory', 'locks', MIGRATION_LOCK_FILE), async () => {
    if (isKnowledgeV2Active(base)) return { ok: true, applied: false, alreadySwitched: true, root: base, at: now };
    if (existsSync(pendingMarkerPath(base))) {
      return {
        ok: true, applied: false, pending: true, alreadyPending: true, publicCommitRequired: true,
        pendingMarker: pendingMarkerPath(base), root: base, at: now,
        maintenanceWindow: windowReceiptOf(windowDecl, { checks: { ledger: 'checked', locks: 'checked' } }),
      };
    }
    const inFlight = await inspectInFlightWrites(base, MIGRATION_LOCK_FILE);
    if (!inFlight.ok) return windowFailure(inFlight, { applied: false, root: base, at: now });
    const windowReceipt = windowReceiptOf(windowDecl, inFlight);
    // 重新计算，避免锁外计划与磁盘状态分叉。
    const fresh = planKnowledgeMigration(base, { now, gitExec: opts.gitExec });
    if (!fresh.ok) {
      return {
        ok: false, applied: false, code: 'MIGRATION_BLOCKED', plan: fresh,
        errors: [...fresh.blocked, ...fresh.conflicts.filter((c) => c.code !== 'PRIVATE_PUBLIC_ID_CONFLICT')]
          .map((b) => `${b.code}:${b.id ?? ''} ${b.msg ?? ''}`.trim()),
      };
    }
    const snap = createSnapshot(base, now);
    const snapshotManifest = snap.manifest ?? JSON.parse(readFileSync(snapshotManifestPath(base), 'utf8'));
    await writeSnapshotManifest(base, snapshotManifest);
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
        if (e.resumed) {
          // 上次 apply 已写成本次计划的 v2 产物：核对仍是同一份产物后继续（补侧车/投影/pending）。
          const parsedNow = parseEntry(current, { filename: `${e.id}.md` });
          if (!parsedNow.ok || entryHashV2(parsedNow.entry, parsedNow.body) !== e.entryHash) {
            return { ok: false, code: 'RESUME_HASH_MISMATCH' };
          }
        } else {
          const parsed = parseLegacyText(current);
          const currentHash = parsed ? hashPublicEntry(canonicalPublicEntry(parsed.meta)) : '';
          if (currentHash !== e.oldHash) return { ok: false, code: 'BASE_HASH_MISMATCH', currentHash };
          mkdirSync(dirname(e.file), { recursive: true });
          await writeFileAtomicAsync(e.file, stringifyEntry(e.entry, e.body), 'utf8');
        }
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
    // 只有真正非 git 工作区（mainWorktreeOf 明确返回 ''）才允许无 pending 直写 switch；
    // git 检测失败一律阻塞，不得当作非 git 兜底。
    let gitRoot;
    try { gitRoot = mainWorktreeOf(base) ?? ''; } catch (err) {
      return {
        ok: false, applied: true, partial: true, code: 'MIGRATION_BLOCKED',
        errors: [`MIGRATION_BLOCKED: 无法判定仓库形态（${err?.code ?? err?.message ?? err}），拒绝写切换标记；可用 rollback 恢复快照`],
        written, snapshot: snap.dir,
      };
    }
    const needsFinalize = Boolean(gitRoot && written.public.length > 0);
    if (needsFinalize) {
      const pendingPayload = {
        version: 1,
        createdAt: now,
        root: base,
        legacyStore: legacyStoreDigest(base),
        public: written.public.map((x) => ({
          id: x.id,
          entryHash: x.entryHash,
          path: relative(base, x.path).split(sep).join('/'),
        })),
        switch: switchPayload,
      };
      await writeSnapshotManifest(base, { ...snapshotManifest, postApply: inventoryV2State(base) });
      await writeFileAtomicAsync(pendingMarkerPath(base), `${JSON.stringify(pendingPayload, null, 2)}\n`, 'utf8');
      return {
        ok: true, applied: true, pending: true, publicCommitRequired: true,
        pendingMarker: pendingMarkerPath(base),
        root: base, at: now,
        counts: fresh.totals, written, snapshot: snap.dir,
        maintenanceWindow: windowReceipt,
        warnings: [{
          code: 'PENDING_FINALIZE',
          msg: '公开层 v2 文件已写入工作树但尚未提交：运行时仍完整走 v1（未写切换标记）；'
            + '请提交公开层迁移产物后运行 finalize（CLI: finalize --maintenance-window）激活 v2',
          files: written.public.map((x) => x.path),
        }],
        plan: summarizePlan(fresh),
      };
    }
    await writeSnapshotManifest(base, { ...snapshotManifest, postApply: inventoryV2State(base) });
    await writeFileAtomicAsync(v2SwitchPath(base), `${JSON.stringify(switchPayload, null, 2)}\n`, 'utf8');
    return {
      ok: true, applied: true, root: base, at: now,
      counts: fresh.totals, written, snapshot: snap.dir,
      publicCommitRequired: false, warnings: [],
      maintenanceWindow: windowReceipt,
      plan: summarizePlan(fresh),
    };
  });
}

/**
 * finalize：git 仓 apply 写完公开层并提交后，显式原子切到 v2（写切换标记）。
 * 校验 pending.public 每条在 HEAD 快照（readPublicKB canonical）里都是 v2 且 hash 与迁移产物一致。
 */
export async function finalizeKnowledgeMigration(root, opts = {}) {
  const rawRoot = resolve(String(root ?? '').trim() || '.');
  const gate = migrationRootGate(rawRoot, opts);
  if (gate) {
    return { ok: false, finalized: false, code: gate.code, errors: [`${gate.code}: ${gate.msg}`] };
  }
  const base = privateRootOf(rawRoot);
  const windowDecl = maintenanceWindowDeclaration(opts.maintenanceWindow);
  if (!windowDecl.declared) {
    return {
      ok: false, finalized: false, code: 'MAINTENANCE_WINDOW_REQUIRED',
      errors: ['MAINTENANCE_WINDOW_REQUIRED: 需要显式声明维护窗口（opts.maintenanceWindow=true 或返回真值的函数）'],
      maintenanceWindow: { declared: false },
    };
  }
  const now = nowOf(opts);
  return withFileLock(join(base, '.Concerto', 'memory', 'locks', MIGRATION_LOCK_FILE), async () => {
    if (isKnowledgeV2Active(base)) {
      // 崩溃恢复：switch 已写但 pending 未删时重跑不二次切换，只清掉残留 pending。
      const marker = pendingMarkerPath(base);
      const recoveredPending = existsSync(marker);
      if (recoveredPending) rmSync(marker, { force: true });
      return { ok: true, finalized: false, alreadySwitched: true, recoveredPending, root: base, at: now };
    }
    const marker = pendingMarkerPath(base);
    if (!existsSync(marker)) {
      return {
        ok: false, finalized: false, code: 'NO_PENDING_MIGRATION',
        errors: ['NO_PENDING_MIGRATION: 没有待 finalize 的迁移（缺 pending.json）'],
      };
    }
    let pending;
    try { pending = JSON.parse(readFileSync(marker, 'utf8')); } catch (err) {
      return { ok: false, finalized: false, code: 'PENDING_MARKER_CORRUPT', errors: [`PENDING_MARKER_CORRUPT: ${err?.message ?? err}`] };
    }
    const legacyNow = legacyStoreDigest(base);
    const legacyAtApply = pending.legacyStore;
    if (!legacyAtApply || legacyAtApply.exists !== legacyNow.exists || legacyAtApply.sha256 !== legacyNow.sha256) {
      return {
        ok: false, finalized: false, code: 'LEGACY_STORE_CHANGED',
        errors: [`LEGACY_STORE_CHANGED: 旧 knowledge.json 在 apply 之后发生变化（apply=${legacyAtApply?.exists ? legacyAtApply.sha256.slice(0, 12) : 'missing'}，now=${legacyNow.exists ? legacyNow.sha256.slice(0, 12) : 'missing'}）；pending 期间旧写路径已冻结，请 rollback 后重跑迁移`],
        pending: marker,
      };
    }
    const inFlight = await inspectInFlightWrites(base, MIGRATION_LOCK_FILE);
    if (!inFlight.ok) return windowFailure(inFlight, { finalized: false, root: base, at: now });
    const kb = readPublicKB(base);
    if ((kb.errors ?? []).length) {
      return {
        ok: false, finalized: false, code: 'PUBLIC_KB_READ_FAILED',
        errors: [`PUBLIC_KB_READ_FAILED: 公开层读取失败，无法确认迁移产物已提交: ${kb.errors.map((e) => `${e.code}${e.path ? `@${e.path}` : ''}`).join(', ')}`],
        pending: marker,
      };
    }
    const byId = new Map((kb.entries ?? []).map((e) => [String(e.entry?.id ?? ''), e]));
    for (const p of Array.isArray(pending.public) ? pending.public : []) {
      const id = String(p?.id ?? '');
      const found = byId.get(id);
      if (!found || found.hashVersion !== 'v2') {
        return {
          ok: false, finalized: false, code: 'PUBLIC_MIGRATION_NOT_COMMITTED',
          errors: [`PUBLIC_MIGRATION_NOT_COMMITTED: 公开条目 ${id} 在 HEAD 快照里还不是 v2，先把公开层 v2 文件 git commit 再 finalize`],
          pending: marker,
        };
      }
      if (p?.entryHash && found.hash !== p.entryHash) {
        return {
          ok: false, finalized: false, code: 'PUBLIC_MIGRATION_CONTENT_CHANGED',
          errors: [`PUBLIC_MIGRATION_CONTENT_CHANGED: 公开条目 ${id} 的 HEAD 内容 hash ${found.hash} 与迁移产物 ${p.entryHash} 不一致`],
          pending: marker,
        };
      }
    }
    const payload = pending.switch && typeof pending.switch === 'object'
      ? pending.switch
      : {
        version: 1, switchedAt: now, legacyKnowledgeJson: legacyStorePath(base),
        entries: { private: 0, public: Array.isArray(pending.public) ? pending.public.length : 0 },
      };
    await writeFileAtomicAsync(v2SwitchPath(base), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    rmSync(marker, { force: true });
    return {
      ok: true, finalized: true, root: base, at: now,
      public: (Array.isArray(pending.public) ? pending.public : []).map((p) => ({ id: p.id, entryHash: p.entryHash, path: p.path })),
      maintenanceWindow: windowReceiptOf(windowDecl, inFlight),
    };
  });
}

/**
 * rollback：与 apply/finalize 同门槛（维护窗口声明 + 在飞单/新鲜锁检查），
 * 在运行时写锁（knowledge.json.lock / private-store.lock / 公开条目锁）互斥下恢复快照；
 * 恢复前先把当前 v2 状态另存 pre-rollback 备份并在回执列出新增/修改/删除差异，不静默丢数据。
 */
export async function rollbackKnowledgeMigration(root, opts = {}) {
  const rawRoot = resolve(String(root ?? '').trim() || '.');
  const gate = migrationRootGate(rawRoot, opts);
  if (gate) {
    return { ok: false, code: gate.code, errors: [{ code: gate.code, msg: `回滚只能在主工作区执行: ${gate.msg}` }] };
  }
  const base = privateRootOf(rawRoot);
  const now = nowOf(opts);
  const windowDecl = maintenanceWindowDeclaration(opts.maintenanceWindow);
  if (!windowDecl.declared) {
    return {
      ok: false, code: 'MAINTENANCE_WINDOW_REQUIRED',
      errors: ['MAINTENANCE_WINDOW_REQUIRED: rollback 需要显式声明维护窗口（opts.maintenanceWindow=true 或返回真值的函数）'],
      maintenanceWindow: { declared: false },
    };
  }
  return withFileLock(join(base, '.Concerto', 'memory', 'locks', MIGRATION_LOCK_FILE), async () => {
    const manifestPath = snapshotManifestPath(base);
    if (!existsSync(manifestPath)) {
      return {
        ok: false, code: 'SNAPSHOT_NOT_FOUND',
        errors: [{ code: 'SNAPSHOT_NOT_FOUND', msg: '没有可回滚的快照' }],
        at: now, root: base,
      };
    }
    const inFlight = await inspectInFlightWrites(base, MIGRATION_LOCK_FILE);
    if (!inFlight.ok) return windowFailure(inFlight, { root: base, at: now });
    const windowReceipt = windowReceiptOf(windowDecl, inFlight);
    const runtimeLocks = [
      knowledgeStoreLockPath(base),
      privateStoreLockPath(base),
      ...publicLockPathsForRollback(base),
    ];
    return withRuntimeWriteLocks(runtimeLocks, async () => {
      // 拿锁后再检查一次（排除自己持有的运行时锁），避免拿锁前刚起的写入被覆盖。
      const recheck = await inspectInFlightWrites(base, [MIGRATION_LOCK_FILE, ...runtimeLocks]);
      if (!recheck.ok) return windowFailure(recheck, { root: base, at: now });
      let manifest;
      try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch (err) {
        return { ok: false, code: 'SNAPSHOT_CORRUPT', errors: [{ code: 'SNAPSHOT_CORRUPT', msg: String(err?.message ?? err) }], at: now, root: base };
      }
      const baseline = manifest.postApply && typeof manifest.postApply === 'object'
        ? manifest.postApply : snapshotInventory(snapshotDir(base));
      const current = inventoryV2State(base);
      const discarded = {
        private: diffInventory(baseline.private, current.private),
        public: diffInventory(baseline.public, current.public),
        sidecar: diffInventory(baseline.sidecar, current.sidecar),
      };
      const backup = createPreRollbackBackup(base, now, discarded);
      const res = await restoreSnapshot(base);
      return {
        ...res, at: now, root: base,
        maintenanceWindow: windowReceipt,
        preRollbackBackup: backup.dir,
        discarded,
      };
    });
  });
}
