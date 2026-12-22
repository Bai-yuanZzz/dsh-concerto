/**
 * concerto / concerto-public-kb —— 仓库级公开知识库（docs/knowledge，§8.2 / §8.3 / §8.5）。
 *
 * 一条目一文件：`docs/knowledge/<id>.md`。v2 走 EntryCodec（YAML frontmatter + Markdown 正文）；
 * v1 JSON frontmatter 只作只读基线保留。canonical 读取合并提交快照（git 对象），不是主工作树脏文件；
 * 本地私有库只存 id+hash 只读投影；同 id 冲突 repo 优先、本地标 stale/conflict='repo-canonical'。
 */
import {
  existsSync, mkdirSync, readFileSync, readdirSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { withFileLock, writeFileAtomicAsync } from './fs-lock.js';
import {
  readKnowledge, writeStore, withWriteLock, normalizeRepo, intersects, normalizeFingerprint,
} from './concerto-knowledge-store.js';
import { validateVerifyRefs, verifyTargetHash } from './concerto-verify-records.js';
import { privateRootOf } from './concerto-private-root.js';
import { mainWorktreeOf, isLinkedWorktreeDir } from './concerto-ledger-root.js';
import { isKnowledgeV2Active, isKnowledgeMigrationPending } from './concerto-knowledge-v2-state.js';
import { git } from './constraint-util.js';
import {
  ENTRY_FORMAT_VERSION, MACHINE_FIELDS, canonicalJson, entryHashV2, parseEntry, stringifyEntry, validateEntry,
} from './concerto-entry-codec.js';

export const PUBLIC_KB_DIR = join('docs', 'knowledge');
export const ADR_DIR = join('docs', 'ADR');
export const KB_PROJECTION_REL = join('.Concerto', 'memory', 'kb-projection.json');
export const PUBLIC_TYPES = ['problem', 'fact', 'preference', 'decision'];
export const PUBLIC_STATUSES = ['draft', 'verified', 'stale'];
/** 公开条目 id：稳定、可作文件名、小写字母数字与 . _ - */
export const PUBLIC_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
export const PREVIEW_MAX = 200;

const SENSITIVE_PATTERNS = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g],
  ['api-key', /\bsk-[A-Za-z0-9_-]{20,}\b/g],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['credential', /\b(?:api[_-]?key|access[_-]?token|secret|password|passwd)\b\s*[:=]\s*["']?[A-Za-z0-9_\-]{12,}/gi],
  ['user-path', /(?:[A-Za-z]:\\Users\\[^\\\s]+|\/(?:home|Users)\/[^/\s]+)/g],
  ['private-ip', /(?<!\d)(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?!\d)/g],
];

/** 扫描敏感样本：返回命中的类别与样本（不修改输入）。 */
export function scanSensitive(text) {
  const src = String(text ?? '');
  const hits = [];
  for (const [kind, re] of SENSITIVE_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      hits.push({ kind, sample: m[0].slice(0, 80) });
      if (!re.global) break;
    }
  }
  return hits;
}

export function redactSensitive(text) {
  let out = String(text ?? '');
  for (const [kind, re] of SENSITIVE_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, `[REDACTED:${kind}]`);
  }
  return out;
}

/** 检索/审计预览统一出口：先脱敏再截断。 */
export function previewSensitive(text, max = PREVIEW_MAX) {
  const red = redactSensitive(String(text ?? '').replace(/\s+/g, ' ').trim());
  return red.length > max ? `${red.slice(0, max)}…` : red;
}

export function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export function hashText(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16);
}

/** v1 遗留 hash（无前缀，只读迁移基线）：覆盖 lastVerifiedAt/updatedAt/PR/commits，不覆盖正文。 */
export function hashPublicEntry(entry) {
  return hashText(stableStringify(canonicalPublicEntry(entry)));
}

/** 从 hash 字符串读版本标记：v2:16hex → v2，无前缀 16hex → v1，其它 → null。 */
export function hashVersionOf(hash) {
  const s = String(hash ?? '');
  if (/^v2:[0-9a-f]{16}$/.test(s)) return 'v2';
  if (/^[0-9a-f]{16}$/.test(s)) return 'v1';
  return null;
}

function stringList(v) {
  return [...new Set((Array.isArray(v) ? v : []).map((x) => String(x ?? '').trim()).filter(Boolean))];
}

function normalizeScope(scope) {
  const s = scope && typeof scope === 'object' ? scope : {};
  return {
    repos: [...new Set((Array.isArray(s.repos) ? s.repos : []).map(normalizeRepo).filter(Boolean))],
    folders: stringList(s.folders),
    roles: stringList(s.roles),
    env: s.env && typeof s.env === 'object' ? s.env : null,
  };
}

function normalizeAdrRefs(refs) {
  return (Array.isArray(refs) ? refs : []).filter((r) => r && typeof r === 'object' && String(r.id ?? '').trim())
    .map((r) => ({ id: String(r.id).trim(), hash: String(r.hash ?? '').trim() }));
}

function v2AdrRefs(refs) {
  return (Array.isArray(refs) ? refs : []).map((ref) => {
    const s = String(ref ?? '');
    const at = s.lastIndexOf('@');
    if (at <= 0) return { id: s.trim(), hash: '' };
    return { id: s.slice(0, at).trim(), hash: s.slice(at + 1).trim() };
  }).filter((r) => r.id);
}

function viewExtras(entry, target) {
  const e = entry && typeof entry === 'object' ? entry : {};
  target.level = String(e.level ?? '').trim() || 'repo';
  target.gate = String(e.gate ?? '').trim();
  target.nongate = String(e.nongate ?? '').trim();
  target.trust = String(e.trust ?? '').trim();
  target.supersedes = stringList(e.supersedes);
  target.supersededBy = stringList(e.supersededBy);
  return target;
}

/** 公开 schema 白名单：与 repo 文件 frontmatter 一一对应（v1 嵌套视图，hash 兼容口径）。 */
export function canonicalPublicEntry(entry) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const fingerprint = normalizeFingerprint(e.fingerprint);
  return {
    id: String(e.id ?? '').trim(),
    type: String(e.type ?? '').trim(),
    status: String(e.status ?? '').trim(),
    title: String(e.title ?? '').trim(),
    symptoms: stringList(e.symptoms),
    ...(fingerprint ? { fingerprint } : {}),
    scope: normalizeScope(e.scope),
    cause: String(e.cause ?? ''),
    solution: String(e.solution ?? ''),
    verifyRefs: stringList(e.verifyRefs),
    sourceIssues: stringList(e.sourceIssues),
    PR: stringList(e.PR),
    commits: stringList(e.commits),
    tags: stringList(e.tags),
    owner: String(e.owner ?? '').trim(),
    createdAt: String(e.createdAt ?? '').trim(),
    updatedAt: String(e.updatedAt ?? '').trim(),
    lastVerifiedAt: String(e.lastVerifiedAt ?? '').trim(),
    reviewAfter: String(e.reviewAfter ?? '').trim(),
    shareable: e.shareable === true,
    adrRefs: normalizeAdrRefs(e.adrRefs),
  };
}

/**
 * 公开视图（v1 嵌套形状）允许的原始顶层键：视图自身字段 + 发布扩展字段。
 * lastVerifiedAt 是 v1 视图固定字段（旧 hash 兼容），转 v2 时丢弃，不属于可注入机器字段。
 */
function publicViewKeys() {
  return new Set([
    ...Object.keys(canonicalPublicEntry({})),
    'fingerprint', 'level', 'gate', 'nongate', 'trust', 'supersedes', 'supersededBy',
  ]);
}

function isMachineFieldKey(key) {
  return MACHINE_FIELDS.includes(key) || /^blocked(?:$|[A-Z])/.test(key);
}

/** 本地条目 → 公开视图（仅用于同 id 冲突比对 / 发布构造）。 */
export function publicEntryViewFromItem(item, repo) {
  const it = item && typeof item === 'object' ? item : {};
  const repos = Array.isArray(it.repos) && it.repos.length ? it.repos : [repo];
  const view = canonicalPublicEntry({
    id: it.id, type: it.kind ?? 'fact',
    status: it.status === 'verified' ? 'verified' : it.status,
    title: it.rule,
    symptoms: [it.problem?.symptom, it.problem?.errorSignature].filter(Boolean),
    fingerprint: it.fingerprint,
    scope: { repos, folders: it.scope?.folders ?? [], roles: it.scope?.roles ?? [], env: it.scope?.env ?? it.env ?? it.problem?.env ?? null },
    cause: it.problem?.rootCause ?? '',
    solution: it.problem?.solution ?? it.detail ?? '',
    verifyRefs: it.verifyRefs ?? [],
    sourceIssues: (Array.isArray(it.source) ? it.source : []).map((s) => s?.issue).filter(Boolean),
    PR: it.PR ?? [],
    commits: it.commits ?? [],
    tags: it.tags ?? [],
    owner: it.owner ?? '',
    createdAt: it.createdAt ?? '',
    updatedAt: it.updatedAt ?? '',
    lastVerifiedAt: it.lastVerifiedAt ?? '',
    reviewAfter: it.reviewAfter ?? '',
    shareable: it.shareable === true,
    adrRefs: it.adrRefs ?? [],
  });
  return viewExtras({
    level: it.level, gate: it.gate, nongate: it.nongate, trust: it.trust,
    supersedes: it.supersedes, supersededBy: it.supersededBy,
  }, view);
}

/** 发布/对账共用视图：本地条目 + 目标仓库 → 公开条目（scope.repos 并上目标仓库）。 */
export function publicEntryViewForPublish(item, repo) {
  const repoNorm = normalizeRepo(repo);
  const entry = publicEntryViewFromItem(item, repoNorm);
  if (repoNorm && !entry.scope.repos.includes(repoNorm)) {
    entry.scope.repos = [...entry.scope.repos, repoNorm];
  }
  return entry;
}

function isV2Input(entry) {
  return Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)
    && (Object.prototype.hasOwnProperty.call(entry, 'formatVersion')
      || Object.prototype.hasOwnProperty.call(entry, 'scopeRepos')));
}

/** v2 flat 条目 → 嵌套公开视图（供检索/对账消费，字段形状与 v1 视图一致）。 */
export function publicEntryViewFromV2(entry) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const fpFields = [
    ['gateId', 'fingerprintGateId'], ['errorCode', 'fingerprintErrorCode'],
    ['pathClass', 'fingerprintPathClass'], ['commandClass', 'fingerprintCommandClass'],
    ['errorSignature', 'fingerprintErrorSignature'],
  ];
  const fpObj = {};
  for (const [key, field] of fpFields) {
    const value = String(e[field] ?? '').trim();
    if (value) fpObj[key] = value;
  }
  const fpText = String(e.fingerprintText ?? '').trim();
  const fingerprint = fpText || (Object.keys(fpObj).length ? fpObj : undefined);
  let env = null;
  if (e.scopeEnv) {
    try {
      const parsed = JSON.parse(e.scopeEnv);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) env = parsed;
    } catch { env = null; }
  }
  const view = canonicalPublicEntry({
    id: e.id, type: e.type, status: e.status, title: e.title, symptoms: e.symptoms,
    fingerprint,
    scope: { repos: e.scopeRepos, folders: e.scopeFolders, roles: e.scopeRoles, env },
    cause: e.cause, solution: e.solution,
    verifyRefs: e.verifyRefs, sourceIssues: e.sourceIssues,
    PR: e.PR, commits: e.commits, tags: e.tags, owner: e.owner,
    createdAt: e.createdAt, updatedAt: e.updatedAt, reviewAfter: e.reviewAfter,
    shareable: e.shareable, adrRefs: v2AdrRefs(e.adrRefs),
  });
  return viewExtras({
    level: e.level, gate: e.gate, nongate: e.nongate, trust: e.trust,
    supersedes: e.supersedes, supersededBy: e.supersededBy,
  }, view);
}

/** 嵌套公开视图 → v2 35 键 humans frontmatter（写盘/校验用）。 */
export function publicEntryViewToV2(entry) {
  const e = canonicalPublicEntry(entry);
  const raw = entry && typeof entry === 'object' ? entry : {};
  const fp = e.fingerprint;
  const v2 = {
    formatVersion: ENTRY_FORMAT_VERSION,
    id: e.id,
    type: e.type,
    level: String(raw.level ?? '').trim() || 'repo',
    status: e.status,
    title: e.title,
    symptoms: e.symptoms,
    gate: String(raw.gate ?? '').trim(),
    nongate: String(raw.nongate ?? '').trim(),
    trust: String(raw.trust ?? '').trim(),
    scopeRepos: e.scope.repos,
    scopeFolders: e.scope.folders,
    scopeRoles: e.scope.roles,
    scopeEnv: e.scope.env && typeof e.scope.env === 'object' ? canonicalJson(e.scope.env) : '',
    fingerprintGateId: '',
    fingerprintErrorCode: '',
    fingerprintPathClass: '',
    fingerprintCommandClass: '',
    fingerprintErrorSignature: '',
    fingerprintText: '',
    cause: e.cause,
    solution: e.solution,
    verifyRefs: e.verifyRefs,
    adrRefs: e.adrRefs.map((r) => `${r.id}@${r.hash}`),
    sourceIssues: e.sourceIssues,
    supersedes: stringList(raw.supersedes),
    supersededBy: stringList(raw.supersededBy),
    PR: e.PR,
    commits: e.commits,
    tags: e.tags,
    owner: e.owner,
    shareable: e.shareable,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    reviewAfter: e.reviewAfter,
  };
  if (typeof fp === 'string') {
    v2.fingerprintText = fp;
  } else if (fp && typeof fp === 'object') {
    v2.fingerprintGateId = String(fp.gateId ?? '').trim();
    v2.fingerprintErrorCode = String(fp.errorCode ?? '').trim();
    v2.fingerprintPathClass = String(fp.pathClass ?? '').trim();
    v2.fingerprintCommandClass = String(fp.commandClass ?? '').trim();
    v2.fingerprintErrorSignature = String(fp.errorSignature ?? '').trim();
  }
  return v2;
}

function adrFiles(root) {
  const dir = join(resolve(root), ADR_DIR);
  if (!existsSync(dir)) return [];
  try { return readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')).sort(); } catch { return []; }
}

/** 取一条 ADR 的当前内容摘要（按完整 id 精确匹配：ADR-1 不匹配 ADR-10）。 */
export function adrHash(root, id) {
  const want = String(id ?? '').trim().toLowerCase();
  if (!want) return null;
  const files = adrFiles(root);
  const hit = files.find((f) => f.toLowerCase() === `${want}.md`);
  if (!hit) return null;
  try { return hashText(readFileSync(join(resolve(root), ADR_DIR, hit), 'utf8')); } catch { return null; }
}

function adrBadRefs(getHash, entry) {
  const bad = [];
  for (const ref of normalizeAdrRefs(entry?.adrRefs)) {
    const current = getHash(ref.id);
    if (!current) { bad.push({ id: ref.id, reason: 'ADR_MISSING' }); continue; }
    if (ref.hash && ref.hash !== current) bad.push({ id: ref.id, reason: 'ADR_HASH_MISMATCH' });
  }
  return bad;
}

/** ADR 校验：返回失效引用（hash 或文件缺失），供 stale 告警。 */
export function checkAdrRefs(root, entry) {
  return adrBadRefs((id) => adrHash(root, id), entry);
}

function gitHeadMarkdown(gitRoot, relDir) {
  const rel = relDir.replace(/\\/g, '/');
  const names = git(gitRoot, ['ls-tree', '-r', '--name-only', 'HEAD', '--', rel]);
  const re = new RegExp(`^${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+\\.md)$`, 'i');
  const out = [];
  for (const rawLine of String(names ?? '').split(/\r?\n/)) {
    const norm = rawLine.trim().replace(/\\/g, '/');
    const m = re.exec(norm);
    if (m) out.push({ name: m[1], rel: norm });
  }
  return out;
}

/** canonical ADR 快照：从 git HEAD 读全部 ADR（不读调用方工作树脏文件）。 */
function gitAdrSnapshot(gitRoot) {
  const map = new Map();
  const docs = [];
  for (const item of gitHeadMarkdown(gitRoot, ADR_DIR)) {
    const text = git(gitRoot, ['show', `HEAD:${item.rel}`]);
    const hash = hashText(text);
    map.set(item.name.toLowerCase(), hash);
    docs.push({ name: item.name, text, hash });
  }
  return { map, docs };
}

/** v1 只读基线的校验（保留旧 JSON frontmatter 接受口径；level 可缺省）。 */
function validateLegacyV1(entry, {
  root, repo, body = '', confirm, write = false, verifyMode = 'local', verifyTarget = null,
  skipRepoScope = false,
} = {}) {
  const errors = [];
  const push = (code, msg) => errors.push({ code, msg });
  let e;
  try { e = canonicalPublicEntry(entry); } catch { push('INVALID_ENTRY', '条目不是对象'); return { ok: false, errors }; }
  if (!PUBLIC_ID_RE.test(e.id)) push('INVALID_ID', `id 不合法（需可作文件名）: ${String(entry?.id ?? '')}`);
  if (Object.prototype.hasOwnProperty.call(entry ?? {}, 'verify')) push('UNTRUSTED_VERIFY', '调用方不能自带 verify 字段');
  const rawLevel = String(entry?.level ?? '').trim();
  if (rawLevel && rawLevel !== 'repo') push('LEVEL_NOT_PUBLIC', `仅 repo 级知识可进入公开知识库（当前 level=${rawLevel}）`);
  if (!PUBLIC_TYPES.includes(e.type)) push('INVALID_TYPE', `type 必须是 ${PUBLIC_TYPES.join('/')}（invariant 不发布）: ${e.type}`);
  if (!PUBLIC_STATUSES.includes(e.status)) push('INVALID_STATUS', `status 必须是 ${PUBLIC_STATUSES.join('/')}: ${e.status}`);
  if (!e.title) push('MISSING_TITLE', 'title 不能为空');
  if (!Array.isArray(e.scope.repos) || !e.scope.repos.length) push('MISSING_SCOPE_REPOS', 'scope.repos 必须非空');
  else if (!skipRepoScope) {
    if (!normalizeRepo(repo)) push('MISSING_REPO', '必须指定目标仓库（repo）或提供可解析本仓名的 root');
    else if (!e.scope.repos.map(normalizeRepo).includes(normalizeRepo(repo))) push('SCOPE_REPO_MISMATCH', `scope.repos 必须包含本仓 ${normalizeRepo(repo)}`);
  }
  if (e.scope.roles.length) push('SCOPE_ROLES_NOT_EMPTY', '公开条目不能按角色门控（roles 必须为空）');
  const cross = e.scope.repos.length > 1;
  if (cross && e.shareable !== true) push('SHAREABLE_REQUIRED', '跨项目发布需要 shareable:true');
  if (write && cross && confirm !== true) push('CONFIRM_REQUIRED', '跨项目发布需要用户显式确认（confirm:true）');
  if (verifyMode === 'portable') {
    if (e.status === 'verified' && !e.verifyRefs.length) push('VERIFY_RECORD_MISSING', 'verified 需要 verifyRefs 引用');
  } else {
    const targetHash = verifyTarget && verifyTarget.hash ? String(verifyTarget.hash) : '';
    if (!targetHash) {
      if (e.status === 'verified') push('TARGET_UNVERIFIABLE', 'verified 发布需要本地同 id 条目且能取得当前内容指纹；目标不可得时拒绝发布');
    } else {
      if (verifyTarget.entryMatches === false) {
        push('TARGET_CHANGED', '待发布 entry 与本地同 id 条目视图不一致（仅允许 updatedAt/PR/commits 等发布层字段变化）');
      }
      if (e.status === 'verified') {
        const v = validateVerifyRefs(root, e.verifyRefs, { id: e.id, hash: targetHash });
        if (!v.ok) {
          const code = /^TARGET_CHANGED/.test(v.reason) ? 'TARGET_CHANGED' : 'VERIFY_RECORD_MISSING';
          push(code, `verified 需要有效执行器记录: ${v.reason}`);
        }
      }
    }
  }
  const sensitive = scanSensitive(`${JSON.stringify(e)}\n${String(body ?? '')}`);
  if (sensitive.length) {
    push('SENSITIVE_CONTENT', `含敏感样本，拒绝发布: ${[...new Set(sensitive.map((s) => s.kind))].join(', ')}`);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 公开写口唯一门禁（PublicWriteGate）：worktree 门禁在 writePublicEntry 外层，
 * 这里集中 repo level / 公开类型与状态 / scope / verifyRefs / adrRefs / 敏感扫描 /
 * 跨项目 shareable+confirm / v2 schema 闭集 / 机器字段拒绝。返回 {ok, errors, entry?}。
 */
export function PublicWriteGate(entry, {
  root, repo, body = '', confirm, write = false, verifyMode = 'local', verifyTarget = null,
  checkAdr = true, legacy = false, skipRepoScope = false,
} = {}) {
  const scopeRepo = skipRepoScope ? '' : (normalizeRepo(repo) || (root ? normalizeRepo(defaultRepoName(root)) : ''));
  if (legacy) {
    return validateLegacyV1(entry, {
      root, repo: scopeRepo, body, confirm, write, verifyMode, verifyTarget, skipRepoScope,
    });
  }
  if (isV2Input(entry) && entry.formatVersion !== ENTRY_FORMAT_VERSION) {
    const v = validateEntry(entry);
    const errors = v.errors.map((x) => ({ code: x.code, msg: x.message }));
    if (Object.prototype.hasOwnProperty.call(entry, 'verify') && !errors.some((e) => e.code === 'UNTRUSTED_VERIFY')) {
      errors.unshift({ code: 'UNTRUSTED_VERIFY', msg: '调用方不能自带 verify 字段' });
    }
    return { ok: false, errors };
  }
  const errors = [];
  const push = (code, msg) => errors.push({ code, msg });
  const raw = entry && typeof entry === 'object' ? entry : {};
  const v2 = isV2Input(entry) ? entry : publicEntryViewToV2(entry);
  // 所有入参都按原始对象校验键：v1 嵌套视图先转换会静默丢掉 verify/未知键/机器字段，必须在转换前拦住。
  if (!isV2Input(entry)) {
    const allowed = publicViewKeys();
    for (const key of Object.keys(raw)) {
      if (key === 'verify') continue;
      if (allowed.has(key)) continue;
      if (isMachineFieldKey(key)) push('MACHINE_FIELD_IN_HUMAN_DOC', `机器字段不得出现在人类 frontmatter：${key}`);
      else push('UNKNOWN_KEY', `未知字段：${key}`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'verify')) push('UNTRUSTED_VERIFY', '调用方不能自带 verify 字段');
  const schema = validateEntry(v2);
  for (const err of schema.errors) push(err.code, err.message);
  if (v2.level !== 'repo') push('LEVEL_NOT_PUBLIC', `仅 repo 级知识可进入公开知识库（当前 level=${v2.level || '(空)'}）`);
  if (!PUBLIC_TYPES.includes(v2.type)) push('INVALID_TYPE', `type 必须是 ${PUBLIC_TYPES.join('/')}（invariant 不发布）: ${v2.type}`);
  if (!PUBLIC_STATUSES.includes(v2.status)) push('INVALID_STATUS', `status 必须是 ${PUBLIC_STATUSES.join('/')}: ${v2.status}`);
  if (!String(v2.title ?? '').trim()) push('MISSING_TITLE', 'title 不能为空');
  const repos = Array.isArray(v2.scopeRepos) ? v2.scopeRepos : [];
  if (!repos.length) push('MISSING_SCOPE_REPOS', 'scope.repos 必须非空');
  else if (!skipRepoScope) {
    if (!scopeRepo) push('MISSING_REPO', '必须指定目标仓库（repo）或提供可解析本仓名的 root');
    else if (!repos.map(normalizeRepo).includes(scopeRepo)) push('SCOPE_REPO_MISMATCH', `scope.repos 必须包含本仓 ${scopeRepo}`);
  }
  if (Array.isArray(v2.scopeRoles) && v2.scopeRoles.length) push('SCOPE_ROLES_NOT_EMPTY', '公开条目不能按角色门控（roles 必须为空）');
  const cross = repos.length > 1;
  if (cross && v2.shareable !== true) push('SHAREABLE_REQUIRED', '跨项目发布需要 shareable:true');
  if (write && cross && confirm !== true) push('CONFIRM_REQUIRED', '跨项目发布需要用户显式确认（confirm:true）');
  const verifyRefs = Array.isArray(v2.verifyRefs) ? v2.verifyRefs : [];
  if (verifyMode === 'portable') {
    if (v2.status === 'verified' && !verifyRefs.length) push('VERIFY_RECORD_MISSING', 'verified 需要 verifyRefs 引用');
  } else {
    const targetHash = verifyTarget && verifyTarget.hash ? String(verifyTarget.hash) : '';
    if (!targetHash) {
      if (v2.status === 'verified') push('TARGET_UNVERIFIABLE', 'verified 发布需要本地同 id 条目且能取得当前内容指纹；目标不可得时拒绝发布');
    } else {
      if (verifyTarget.entryMatches === false) {
        push('TARGET_CHANGED', '待发布 entry 与本地同 id 条目视图不一致（仅允许 updatedAt/PR/commits 等发布层字段变化）');
      }
      if (v2.status === 'verified') {
        const v = validateVerifyRefs(root, verifyRefs, { id: v2.id, hash: targetHash });
        if (!v.ok) {
          const code = /^TARGET_CHANGED/.test(v.reason) ? 'TARGET_CHANGED' : 'VERIFY_RECORD_MISSING';
          push(code, `verified 需要有效执行器记录: ${v.reason}`);
        }
      }
    }
  }
  if (checkAdr && root && Array.isArray(v2.adrRefs) && v2.adrRefs.length) {
    for (const bad of checkAdrRefs(root, { adrRefs: v2AdrRefs(v2.adrRefs) })) {
      push(bad.reason, `ADR 引用失效: ${v2.id} -> ${bad.id}`);
    }
  }
  const sensitive = scanSensitive(`${JSON.stringify(v2)}\n${String(body ?? '')}`);
  if (sensitive.length) {
    push('SENSITIVE_CONTENT', `含敏感样本，拒绝发布: ${[...new Set(sensitive.map((s) => s.kind))].join(', ')}`);
  }
  return { ok: errors.length === 0, errors, entry: v2 };
}

/** 公开条目校验（v2 schema + PublicWriteGate；v1 旧文件读取走 legacy 分支）。 */
export function validatePublicEntry(entry, opts = {}) {
  const { ok, errors } = PublicWriteGate(entry, opts);
  return { ok, errors };
}

function publicBody(e) {
  const lines = [`# ${e.title}`, ''];
  if (e.symptoms.length) lines.push('## 症状', '', ...e.symptoms.map((s) => `- ${s}`), '');
  if (e.cause) lines.push('## 根因', '', e.cause, '');
  if (e.solution) lines.push('## 解法', '', e.solution, '');
  if (e.verifyRefs.length) lines.push('## 验证记录', '', ...e.verifyRefs.map((r) => `- ${r}`), '');
  return `${lines.join('\n').trim()}\n`;
}

/** #325 审校：公开知识只能从 issue worktree（.Concerto/worktrees/issue-*）发布，主工作区/普通目录拒绝。 */
export function isIssueWorktree(root) {
  const parts = resolve(String(root ?? '.')).split(/[\\/]+/).filter(Boolean);
  if (parts.length < 3) return false;
  const [a, b, c] = parts.slice(-3);
  return a.toLowerCase() === '.concerto'
    && b.toLowerCase() === 'worktrees'
    && /^issue-/i.test(c);
}

/** 默认仓库身份取 git 主工作树目录名（副本 cwd 也稳定落到主仓名），非 git 回退私有根目录名。 */
export function defaultRepoName(root) {
  const raw = String(root ?? '').trim() || '.';
  try {
    const main = mainWorktreeOf(raw);
    if (typeof main === 'string' && main.trim()) return basename(resolve(main));
  } catch { /* 非 git / 解析失败：回退目录名 */ }
  return basename(privateRootOf(raw));
}

/**
 * 是否处于 linked worktree（路径形状或真实 git worktree 任一命中）。
 * git 判不出时不当成副本早退：同一条件下 readPublicKB 必然报 MAIN_WORKTREE_UNRESOLVED 并失败关闭，
 * 既不覆盖投影，也不会误读工作树脏文件。
 */
function isLinkedWorktree(root) {
  if (isIssueWorktree(root)) return true;
  try {
    return isLinkedWorktreeDir(root);
  } catch {
    return false;
  }
}

function entryAsView(entry) {
  if (isV2Input(entry)) return publicEntryViewFromV2(entry);
  const view = canonicalPublicEntry(entry);
  return viewExtras(entry, view);
}

/** 当前公开文件的语义 hash（v2:... 或 v1 无前缀）；读不到/解析失败返回空。 */
function currentPublicHash(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return ''; }
  const legacy = parseLegacyPublicFile(text);
  if (legacy) return hashPublicEntry(canonicalPublicEntry(legacy.meta));
  const parsed = parseEntry(text, { filename: basename(file) });
  return parsed.ok ? entryHashV2(parsed.entry, parsed.body) : '';
}

/** 写一条公开知识到 <root>/docs/knowledge/<id>.md（v2 确定性序列化；worktree 门禁 + 锁 + baseHash）。 */
export async function writePublicEntry(root, entry, { repo, body, confirm, baseHash } = {}) {
  if (!isIssueWorktree(root)) {
    return {
      ok: false,
      errors: [{
        code: 'PUBLISH_REQUIRES_WORKTREE',
        msg: '发布公开知识只能在 issue worktree（.Concerto/worktrees/issue-*）内执行；主工作区/普通目录请用 code_op dispatch 派单后在副本中发布',
      }],
    };
  }
  if (!isV2Input(entry)) {
    if (isKnowledgeV2Active(root)) {
      return {
        ok: false,
        errors: [{
          code: 'LEGACY_PUBLIC_PATH_FROZEN',
          msg: 'v2 切换已完成：旧 v1 嵌套 JSON 形状的公开写路径已冻结，请传 v2 条目（formatVersion=2）',
        }],
      };
    }
    if (isKnowledgeMigrationPending(root)) {
      return {
        ok: false,
        errors: [{
          code: 'MIGRATION_PENDING',
          msg: '知识迁移处于 pending（待 finalize）：旧 v1 公开写路径已冻结；请提交公开层后 finalize 或 rollback',
        }],
      };
    }
  }
  const id = String(entry?.id ?? '').trim();
  if (!PUBLIC_ID_RE.test(id)) {
    return { ok: false, errors: [{ code: 'INVALID_ID', msg: `id 不合法（需可作文件名）: ${id}` }] };
  }
  const targetRepo = normalizeRepo(repo) || normalizeRepo(defaultRepoName(root));
  const lockPath = join(privateRootOf(root), '.Concerto', 'memory', 'locks', `public-kb-${id}.lock`);
  mkdirSync(dirname(lockPath), { recursive: true });
  return withFileLock(lockPath, async () => {
    const text = String(body ?? '');
    const view = entryAsView(entry);
    const finalBody = text || publicBody(view);
    // 发布前用本地条目的当前内容复核 VerifyRecord：条目内容改动后旧记录即失效（TARGET_CHANGED）。
    let verifyTarget = null;
    try {
      const local = (await readKnowledge(privateRootOf(root))).items.find((it) => it.id === id);
      if (local) {
        const localView = publicEntryViewForPublish(local, targetRepo || view.scope.repos[0] || '');
        localView.updatedAt = view.updatedAt;
        localView.PR = view.PR;
        localView.commits = view.commits;
        const localBody = publicBody(localView);
        const expectedBody = publicBody(view);
        const entryMatches = entryHashV2(publicEntryViewToV2(view), finalBody)
            === entryHashV2(publicEntryViewToV2(localView), localBody)
          && (!text.trim() || text.trim() === expectedBody.trim());
        verifyTarget = { hash: verifyTargetHash(local), entryMatches };
      }
    } catch { /* 本地库读不到 → verifyTarget 为空 → PublicWriteGate 拒 TARGET_UNVERIFIABLE */ }
    // 门禁直接看原始入参：entryAsView/view 已裁剪过未知键与机器字段，不能作为校验输入。
    const check = PublicWriteGate(entry, {
      root, repo: targetRepo, body: finalBody, confirm, write: true, verifyMode: 'local', verifyTarget, checkAdr: true,
    });
    const errors = [...check.errors];
    if (errors.length) return { ok: false, errors };
    const file = join(resolve(root), PUBLIC_KB_DIR, `${id}.md`);
    if (baseHash !== undefined && baseHash !== null && String(baseHash) !== '') {
      const current = currentPublicHash(file);
      if (current !== String(baseHash)) {
        return {
          ok: false,
          errors: [{
            code: 'BASE_HASH_MISMATCH',
            msg: `公开条目已变化（baseHash=${String(baseHash)}，当前=${current || '无法读取'}），拒绝覆盖并发修改`,
          }],
        };
      }
    }
    const v2 = check.entry ?? publicEntryViewToV2(view);
    const serialized = stringifyEntry(v2, finalBody);
    mkdirSync(dirname(file), { recursive: true });
    await writeFileAtomicAsync(file, serialized, 'utf8');
    return { ok: true, path: file, id, hash: entryHashV2(v2, finalBody), errors: [] };
  }, { code: 'PUBLIC_KB_LOCK_TIMEOUT', budgetMs: 15000 });
    }

function parseLegacyPublicFile(text) {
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
 * 公开 canonical 读取：优先 git 合并提交快照（main 最新 HEAD 的 docs/knowledge），
 * 主工作树脏改不污染 canonical；非 git 临时目录退回文件系统（测试/离线场景）。
 * 返回 {entries:[{entry,raw?,hash,hashVersion,path,body,repo,adrStale,valid,errors}], errors}。
 */
export function readPublicKB(root) {
  const entries = [];
  const errors = [];
  let gitRoot = '';
  try {
    const main = mainWorktreeOf(root);
    if (main) gitRoot = main;
  } catch (err) {
    // 只有 mainWorktreeOf 明确返回 ''（非 git）才回退文件系统；git/spawn/超时失败不得读工作树脏文件。
    errors.push({
      path: resolve(root),
      code: 'MAIN_WORKTREE_UNRESOLVED',
      msg: `无法解析主工作树（${err?.code || 'UNKNOWN'}），不读取工作树文件: ${err?.message || String(err)}`,
    });
    return { entries, errors, adrDocs: [] };
  }
  const files = [];
  let adrDocs = [];
  let adrMap = null;
  if (gitRoot) {
    let docs = [];
    try {
      docs = gitHeadMarkdown(gitRoot, PUBLIC_KB_DIR);
    } catch (err) {
      errors.push({
        path: resolve(root),
        code: 'PUBLIC_KB_SNAPSHOT_FAILED',
        msg: `无法读取公开知识 git 快照（${err?.code || 'GIT_ERROR'}）: ${err?.message || err}`,
      });
    }
    for (const item of docs) {
      const file = item.name;
      if (file.toLowerCase() === 'readme.md') continue;
      files.push({
        name: file,
        path: join(resolve(root), PUBLIC_KB_DIR, file),
        read: () => git(gitRoot, ['show', `HEAD:${item.rel}`]),
      });
    }
    try {
      const snap = gitAdrSnapshot(gitRoot);
      adrMap = snap.map;
      adrDocs = snap.docs;
    } catch (err) {
      errors.push({
        path: join(resolve(root), ADR_DIR),
        code: 'ADR_SNAPSHOT_FAILED',
        msg: `无法读取 ADR git 快照（${err?.code || 'GIT_ERROR'}）: ${err?.message || err}`,
      });
    }
  } else {
    const dir = join(resolve(root), PUBLIC_KB_DIR);
    if (existsSync(dir)) {
      let names = [];
      try { names = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')).sort(); } catch { names = []; }
      for (const file of names) {
        if (file.toLowerCase() === 'readme.md') continue;
        const path = join(dir, file);
        files.push({ name: file, path, read: () => readFileSync(path, 'utf8') });
      }
    }
    for (const name of adrFiles(root)) {
      try {
        const text = readFileSync(join(resolve(root), ADR_DIR, name), 'utf8');
        adrDocs.push({ name, text, hash: hashText(text) });
      } catch { /* 单文件读取失败跳过 */ }
    }
  }
  for (const item of files) {
    let text;
    try { text = item.read(); } catch (err) {
      errors.push({
        path: item.path,
        code: 'PUBLIC_KB_SNAPSHOT_FAILED',
        msg: `无法读取公开知识快照（${err?.code || 'GIT_ERROR'}）: ${err?.message || err}`,
      });
      continue;
    }
    const path = item.path;
    const legacy = parseLegacyPublicFile(text);
    let entry;
    let raw;
    let body;
    let hash;
    let hashVersion;
    let check;
    if (legacy) {
      entry = canonicalPublicEntry(legacy.meta);
      raw = legacy.meta;
      body = legacy.body;
      hash = hashPublicEntry(entry);
      hashVersion = 'v1';
      check = validateLegacyV1(entry, {
        root, repo: '', body, verifyMode: 'portable', skipRepoScope: true,
      });
    } else {
      const parsed = parseEntry(text, { filename: item.name });
      if (!parsed.ok) {
        const code = parsed.errors?.[0]?.code ?? 'BAD_FRONTMATTER';
        const msg = (parsed.errors ?? []).map((x) => x.message || x.code).join('; ') || '缺少可解析的 frontmatter，已跳过';
        errors.push({ path, code, msg });
        continue;
      }
      raw = parsed.entry;
      body = parsed.body;
      entry = publicEntryViewFromV2(raw);
      hash = entryHashV2(raw, body);
      hashVersion = 'v2';
      check = PublicWriteGate(raw, {
        root, repo: '', body, verifyMode: 'portable', checkAdr: false, skipRepoScope: true,
      });
    }
    const errs = [...check.errors];
    // #331：frontmatter id 必须与文件名一致；重复 id 明确判无效（否则 skipIds/reconcile 按 id 去重会静默遮蔽）。
    const fileId = item.name.replace(/\.md$/i, '');
    if (entry.id !== fileId) {
      errs.push({ code: 'ID_FILENAME_MISMATCH', msg: `frontmatter id (${entry.id}) 与文件名 (${item.name}) 不一致` });
    }
    if (entry.id && PUBLIC_ID_RE.test(entry.id)) {
      const prev = entries.find((x) => x.entry.id === entry.id);
      if (prev) {
        const dup = { code: 'DUPLICATE_ID', msg: `重复的公开条目 id: ${entry.id}` };
        errs.push(dup);
        prev.valid = false;
        prev.errors = [...prev.errors, dup];
      }
    }
    if (errs.length) errors.push({ path, code: errs[0].code, msg: errs.map((x) => x.msg).join('; ') });
    const adrStale = gitRoot
      ? (adrMap
        ? adrBadRefs((id) => adrMap.get(`${String(id ?? '').trim().toLowerCase()}.md`), entry)
        : normalizeAdrRefs(entry?.adrRefs).map((r) => ({ id: r.id, reason: 'ADR_UNVERIFIED' })))
      : checkAdrRefs(root, entry);
    entries.push({
      entry, raw, hash, hashVersion, path, body,
      repo: entry.scope.repos[0] ?? '', adrStale,
      valid: check.ok && errs.length === 0, errors: errs,
    });
  }
  return { entries, errors, adrDocs };
}

/**
 * 把本地条目转成公开条目（跨项目需 shareable:true + 用户确认 + 显式发布；factory 级拒）。
 * 只从白名单字段构造；返回 {ok, entry?, body?, errors, crossProject}。
 */
export function buildPublicEntry(item, { repo, confirm = false, crossProject = false, body = '', root = null } = {}) {
  const errors = [];
  const push = (code, msg) => errors.push({ code, msg });
  const it = item && typeof item === 'object' ? item : {};
  // 只有 repo 级（或未声明 level 的存量条目）可发布；workspace/session 私有记忆、出厂知识进仓库 KB 会绕过 canonical 归属。
  const level = String(it.level ?? '').trim();
  if (level && level !== 'repo') push('LEVEL_NOT_PUBLIC', `仅 repo 级知识可发布到公开知识库（当前 level=${level}）`);
  if (it.status !== 'verified') push('NOT_VERIFIED', `只有 verified 条目可发布（当前 ${it.status ?? 'unknown'}）`);
  if (it.status === 'verified' && root) {
    const v = validateVerifyRefs(root, it.verifyRefs, { id: it.id, hash: verifyTargetHash(it) });
    if (!v.ok) {
      const code = /^TARGET_CHANGED/.test(v.reason) ? 'TARGET_CHANGED' : 'VERIFY_RECORD_MISSING';
      push(code, `verified 需要有效执行器记录: ${v.reason}`);
    }
  }
  const kind = it.kind ?? '';
  if (!PUBLIC_TYPES.includes(kind)) push('INVALID_TYPE', `kind 不能发布到公开知识库: ${kind || '(空)'}`);
  const repoNorm = normalizeRepo(repo);
  if (!repoNorm) push('MISSING_REPO', '必须指定目标仓库');
  const itemRepos = (Array.isArray(it.repos) ? it.repos : []).map(normalizeRepo).filter(Boolean);
  const isCross = crossProject || (itemRepos.length > 0 && !itemRepos.includes(repoNorm));
  if (isCross) {
    if (it.shareable !== true) push('SHAREABLE_REQUIRED', '跨项目发布需要 shareable:true');
    if (confirm !== true) push('CONFIRM_REQUIRED', '跨项目发布需要用户显式确认（confirm:true）');
  }
  const entry = publicEntryViewForPublish(it, repoNorm);
  entry.level = 'repo';
  entry.createdAt = String(it.createdAt ?? '').trim();
  entry.updatedAt = new Date().toISOString();
  entry.reviewAfter = String(it.reviewAfter ?? '').trim();
  entry.shareable = it.shareable === true;
  if (repoNorm) {
    const gate = PublicWriteGate(entry, {
      root, repo: repoNorm, body, confirm, write: false, verifyMode: 'portable', checkAdr: Boolean(root),
    });
    for (const err of gate.errors) {
      if (!errors.some((x) => x.code === err.code && x.msg === err.msg)) errors.push(err);
    }
  }
  return { ok: errors.length === 0, entry, body, errors, crossProject: isCross };
}

export function projectionFile(root) {
  return join(privateRootOf(root), KB_PROJECTION_REL);
}

const RECONCILE_READ_FAILURE_CODES = new Set([
  'MAIN_WORKTREE_UNRESOLVED', 'PUBLIC_KB_SNAPSHOT_FAILED', 'ADR_SNAPSHOT_FAILED',
]);

/** 本地投影只存 id+hash（不存正文）；hash 带版本前缀，读取方按前缀分派，不混比。 */
export async function readKBProjection(root) {
  const file = projectionFile(root);
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(data?.entries) ? data.entries : [];
  } catch { return []; }
}

/**
 * 对账：repo KB 为 canonical；本地同 id 内容一致 → 本地不再保留第二份副本，只留 id+hash 投影
 * （投影写在 kb-projection.json）；本地同 id 内容不同 → repo 优先、本地标 stale/conflict='repo-canonical'。
 * hash 按版本分派：v2 用 entryHash，v1 只用旧口径基线，禁止跨版本比较。
 * 返回 {projection, conflicts, warnings}。
 */
export async function reconcilePublicKB(root) {
  if (isLinkedWorktree(root)) {
    return {
      ok: false,
      failed: true,
      projection: [],
      conflicts: [],
      errors: [{
        code: 'RECONCILE_REQUIRES_MAIN_WORKTREE',
        msg: '公开知识对账只能在主工作区（已合并后的 canonical）执行；副本 worktree 的 docs/knowledge 尚未合并，拒绝写投影或降级本地条目',
      }],
      warnings: [{
        code: 'RECONCILE_REQUIRES_MAIN_WORKTREE',
        msg: '公开知识对账只能在主工作区（已合并后的 canonical）执行；副本 worktree 的 docs/knowledge 尚未合并，拒绝写投影或降级本地条目',
      }],
    };
  }
  const base = privateRootOf(root);
  let projection = [];
  let conflicts = [];
  let warnings = [];
  let errors = [];
  await withWriteLock(base, async () => {
    // #331：公开库读取、本地库改写、投影写入都在同一把锁里，避免锁外投影覆盖并发写后的状态。
    const kb = readPublicKB(root);
    warnings = kb.errors.map((e) => ({
      code: e.code,
      msg: RECONCILE_READ_FAILURE_CODES.has(e.code) && e.msg ? e.msg : `公开知识文件无效: ${e.path}`,
    }));
    const readErrors = kb.errors.filter((e) => RECONCILE_READ_FAILURE_CODES.has(e.code));
    if (readErrors.length) {
      // 读取失败不是「仓库没有公开条目」：跳过投影写入与本地降级，保持上一次投影/私有库原样。
      errors = readErrors;
      projection = [];
      conflicts = [];
      return;
    }
    // 校验失败（schema/脱敏/id 不一致等）的公开文件不是 canonical：不得据此删除或降级本地有效条目。
    const canonical = kb.entries.filter((x) => x.valid === true);
    const prevProjection = await readKBProjection(root);
    const prevVersions = new Set(prevProjection.map((e) => hashVersionOf(e.hash)).filter(Boolean));
    projection = canonical.map(({ entry, hash }) => ({ id: entry.id, hash }));
    const projectionVersions = new Set(projection.map((e) => hashVersionOf(e.hash)).filter(Boolean));
    if (projectionVersions.size > 1) {
      warnings.push({
        code: 'HASH_VERSION_MISMATCH',
        msg: 'canonical 公开条目混有 v1 与 v2 条目 hash，已按各条目版本重建投影（禁止跨版本比较）',
      });
    }
    if (prevVersions.size > 1) {
      warnings.push({ code: 'HASH_VERSION_MISMATCH', msg: '投影中混有 v1 与 v2 条目 hash，已按 canonical 版本重建投影（禁止跨版本比较）' });
    }
    for (const pub of canonical) {
      const prev = prevProjection.find((e) => e.id === pub.entry.id);
      const pv = prev ? hashVersionOf(prev.hash) : null;
      const cv = hashVersionOf(pub.hash);
      if (pv && cv && pv !== cv) {
        warnings.push({ code: 'HASH_VERSION_MISMATCH', msg: `投影 hash 版本不一致（${pv}→${cv}），已重建: ${pub.entry.id}` });
      }
      for (const bad of pub.adrStale) warnings.push({ code: bad.reason, msg: `ADR 引用失效: ${pub.entry.id} -> ${bad.id}` });
    }
    conflicts = [];
    const store = await readKnowledge(base);
    let changed = false;
    const kept = [];
    for (const it of store.items) {
      const pub = canonical.find((x) => x.entry.id === it.id);
      if (!pub) { kept.push(it); continue; }
      // 每条按它自己的公开条目所属仓库计算视图，不能拿第一条的 repo 套全部条目。
      // 复用发布侧同一视图函数：跨项目发布时 scope.repos 会并上目标仓库，单取 scope.repos[0]
      // 会让 hash 永不相等（误报 stale/conflict）。
      const pubRepos = pub.entry.scope.repos;
      const itemRepos = (Array.isArray(it.repos) ? it.repos : []).map(normalizeRepo).filter(Boolean);
      const repoOf = pubRepos.find((r) => !itemRepos.includes(r)) ?? pubRepos[0] ?? '';
      const view = publicEntryViewForPublish(it, repoOf);
      // updatedAt 是发布动作的时间戳；PR/commits 是发布层 provenance（本地条目没有时沿用公开条目），
      // 都不属于内容差异。status 按本地实际值比对：draft↔draft、verified↔verified，不再强置 verified。
      view.updatedAt = pub.entry.updatedAt;
      if (!view.PR.length) view.PR = pub.entry.PR;
      if (!view.commits.length) view.commits = pub.entry.commits;
      const version = hashVersionOf(pub.hash);
      const currentHash = version === 'v2'
        ? entryHashV2(publicEntryViewToV2(view), publicBody(view))
        : hashPublicEntry(view);
      if (currentHash === pub.hash) {
        // 已合入 repo 层成为 canonical：本地条目不再是第二份 verified 真相，只留 id+hash 投影。
        changed = true;
        continue;
      }
      const already = it.status === 'stale' && it.conflict === 'repo-canonical';
      if (!already) {
        it.status = 'stale';
        it.conflict = 'repo-canonical';
        changed = true;
      }
      conflicts.push({ id: it.id, repoHash: pub.hash, localHash: currentHash });
      kept.push(it);
    }
    if (changed) {
      store.items = kept;
      await writeStore(base, store);
    }
    await writeFileAtomicAsync(projectionFile(root), `${JSON.stringify({ version: 1, entries: projection }, null, 2)}\n`, 'utf8');
  });
  if (errors.length) {
    const seen = new Set(warnings.map((w) => `${w.code}\0${w.msg ?? ''}`));
    for (const e of errors) {
      const w = { code: e.code, msg: e.msg ?? '' };
      if (!seen.has(`${w.code}\0${w.msg}`)) {
        seen.add(`${w.code}\0${w.msg}`);
        warnings.push(w);
      }
    }
    return { ok: false, failed: true, projection: [], conflicts: [], warnings, errors };
  }
  return { ok: true, failed: false, projection, conflicts, warnings, errors: [] };
}

export { intersects };
