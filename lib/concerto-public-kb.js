/**
 * concerto / concerto-public-kb —— 仓库级公开知识库（docs/knowledge，§8.2 / §8.3 / §8.5）。
 *
 * 一条目一文件：`docs/knowledge/<id>.md`，frontmatter 是 JSON 元数据，正文是说明。
 * 仓库内是 canonical（经 worktree/PR 合并）；本地私有库只存 id+hash 只读投影；
 * 同 id 冲突 repo 优先、本地标 stale/conflict='repo-canonical'。
 */
import {
  existsSync, mkdirSync, readFileSync, readdirSync, realpathSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { writeFileAtomicAsync } from './fs-lock.js';
import {
  readKnowledge, writeStore, withWriteLock, normalizeRepo, intersects, normalizeFingerprint,
} from './concerto-knowledge-store.js';
import { validateVerifyRefs, verifyTargetHash } from './concerto-verify-records.js';
import { privateRootOf } from './concerto-private-root.js';
import { mainWorktreeOf } from './concerto-ledger-root.js';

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

export function hashPublicEntry(entry) {
  return hashText(stableStringify(canonicalPublicEntry(entry)));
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

/** 公开 schema 白名单：与 repo 文件 frontmatter 一一对应。 */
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

/** 本地条目 → 公开视图（仅用于同 id 冲突比对）。 */
export function publicEntryViewFromItem(item, repo) {
  const it = item && typeof item === 'object' ? item : {};
  const repos = Array.isArray(it.repos) && it.repos.length ? it.repos : [repo];
  return canonicalPublicEntry({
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
    source: undefined,
    tags: it.tags ?? [],
    owner: it.owner ?? '',
    createdAt: it.createdAt ?? '',
    updatedAt: it.updatedAt ?? '',
    lastVerifiedAt: it.lastVerifiedAt ?? '',
    reviewAfter: it.reviewAfter ?? '',
    shareable: it.shareable === true,
    adrRefs: it.adrRefs ?? [],
  });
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

/** ADR 校验：返回失效引用（hash 或文件缺失），供 stale 告警。 */
export function checkAdrRefs(root, entry) {
  const bad = [];
  for (const ref of normalizeAdrRefs(entry?.adrRefs)) {
    const current = adrHash(root, ref.id);
    if (!current) { bad.push({ id: ref.id, reason: 'ADR_MISSING' }); continue; }
    if (ref.hash && ref.hash !== current) bad.push({ id: ref.id, reason: 'ADR_HASH_MISMATCH' });
  }
  return bad;
}

/**
 * 公开条目校验：schema 闭集、无 verify 伪造字段、verified 必须有执行器记录、脱敏样本拦截。
 * 返回 {ok, errors:[{code,msg}]}。
 */
export function validatePublicEntry(entry, {
  root, repo, body = '', confirm, write = false, verifyMode = 'local', verifyTarget = null,
} = {}) {
  const errors = [];
  const push = (code, msg) => errors.push({ code, msg });
  let e;
  try { e = canonicalPublicEntry(entry); } catch { push('INVALID_ENTRY', '条目不是对象'); return { ok: false, errors }; }
  if (!PUBLIC_ID_RE.test(e.id)) push('INVALID_ID', `id 不合法（需可作文件名）: ${String(entry?.id ?? '')}`);
  if (Object.prototype.hasOwnProperty.call(entry ?? {}, 'verify')) push('UNTRUSTED_VERIFY', '调用方不能自带 verify 字段');
  // 公开层只收 repo 级：workspace/session 私有记忆与出厂知识不得直接成为仓库公开层 canonical。
  const rawLevel = String(entry?.level ?? '').trim();
  if (rawLevel && rawLevel !== 'repo') push('LEVEL_NOT_PUBLIC', `仅 repo 级知识可进入公开知识库（当前 level=${rawLevel}）`);
  if (!PUBLIC_TYPES.includes(e.type)) push('INVALID_TYPE', `type 必须是 ${PUBLIC_TYPES.join('/')}（invariant 不发布）: ${e.type}`);
  if (!PUBLIC_STATUSES.includes(e.status)) push('INVALID_STATUS', `status 必须是 ${PUBLIC_STATUSES.join('/')}: ${e.status}`);
  if (!e.title) push('MISSING_TITLE', 'title 不能为空');
  if (!Array.isArray(e.scope.repos) || !e.scope.repos.length) push('MISSING_SCOPE_REPOS', 'scope.repos 必须非空');
  else if (repo && !e.scope.repos.includes(normalizeRepo(repo))) push('SCOPE_REPO_MISMATCH', `scope.repos 必须包含本仓 ${normalizeRepo(repo)}`);
  if (e.scope.roles.length) push('SCOPE_ROLES_NOT_EMPTY', '公开条目不能按角色门控（roles 必须为空）');
  const cross = e.scope.repos.length > 1;
  if (cross && e.shareable !== true) push('SHAREABLE_REQUIRED', '跨项目发布需要 shareable:true');
  if (write && cross && confirm !== true) push('CONFIRM_REQUIRED', '跨项目发布需要用户显式确认（confirm:true）');
  if (verifyMode === 'portable') {
    // 仓库层是 canonical：VerifyRecord 只在作者本机审计里，跨 clone 读只能要求引用非空。
    if (e.status === 'verified' && !e.verifyRefs.length) push('VERIFY_RECORD_MISSING', 'verified 需要 verifyRefs 引用');
  } else {
    // 发布侧必须能核对目标条目的当前内容指纹；拿不到就拒，不能退化成只绑 id
    // （否则本地条目已被 reconcile 清掉后，旧 verifyRefs 仍能支撑改写过的公开条目）。
    const targetHash = verifyTarget && verifyTarget.hash ? String(verifyTarget.hash) : '';
    if (!targetHash) {
      if (e.status === 'verified') {
        push('TARGET_UNVERIFIABLE', 'verified 发布需要本地同 id 条目且能取得当前内容指纹；目标不可得时拒绝发布');
      }
    } else {
      if (verifyTarget.entryMatches === false) {
        push('TARGET_CHANGED', '待发布 entry 与本地同 id 条目视图不一致（仅允许 updatedAt/PR/commits 等发布层字段变化）');
      }
      if (e.status === 'verified') {
        const target = { id: e.id, hash: targetHash };
        const v = validateVerifyRefs(root, e.verifyRefs, target);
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

/** 是否处于 linked worktree（路径形状或真实 git worktree 任一命中）；判不出时按非副本处理。 */
function isLinkedWorktree(root) {
  if (isIssueWorktree(root)) return true;
  try {
    const main = mainWorktreeOf(root);
    if (!main) return false;
    const norm = (p) => {
      let s;
      try { s = realpathSync.native(resolve(p)); } catch { s = resolve(p); }
      return process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s;
    };
    return norm(root) !== norm(main);
  } catch { return false; }
}

/** 写一条公开知识到 <root>/docs/knowledge/<id>.md（走 worktree/PR 链；schema/脱敏不过直接拒）。 */
export async function writePublicEntry(root, entry, { repo, body, confirm } = {}) {
  if (!isIssueWorktree(root)) {
    return {
      ok: false,
      errors: [{
        code: 'PUBLISH_REQUIRES_WORKTREE',
        msg: '发布公开知识只能在 issue worktree（.Concerto/worktrees/issue-*）内执行；主工作区/普通目录请用 code_op dispatch 派单后在副本中发布',
      }],
    };
  }
  const text = String(body ?? entry?.body ?? '');
  // 发布前用本地条目的当前内容复核 VerifyRecord：条目内容改动后旧记录即失效（TARGET_CHANGED）。
  let verifyTarget = null;
  const id = String(entry?.id ?? '').trim();
  if (id) {
    try {
      const local = (await readKnowledge(privateRootOf(root))).items.find((it) => it.id === id);
      if (local) {
        // 发布内容必须就是本地条目的当前视图：只允许 updatedAt/PR/commits 等发布层字段变化。
        const localEntry = canonicalPublicEntry(entry);
        const view = publicEntryViewForPublish(local, repo || localEntry.scope.repos[0] || '');
        view.updatedAt = localEntry.updatedAt;
        view.PR = localEntry.PR;
        view.commits = localEntry.commits;
        const expectedBody = publicBody(view);
        const entryMatches = hashPublicEntry(view) === hashPublicEntry(localEntry)
          && (!text.trim() || text.trim() === expectedBody.trim());
        verifyTarget = { hash: verifyTargetHash(local), entryMatches };
      }
    } catch { /* 本地库读不到 → verifyTarget 为空 → validatePublicEntry 拒 TARGET_UNVERIFIABLE */ }
  }
  const check = validatePublicEntry(entry, { root, repo, body: text, confirm, write: true, verifyTarget });
  if (!check.ok) return { ok: false, errors: check.errors };
  const e = canonicalPublicEntry(entry);
  const file = join(resolve(root), PUBLIC_KB_DIR, `${e.id}.md`);
  mkdirSync(dirname(file), { recursive: true });
  await writeFileAtomicAsync(file, `---\n${JSON.stringify(e, null, 2)}\n---\n\n${text || publicBody(e)}`, 'utf8');
  return { ok: true, path: file, id: e.id, hash: hashPublicEntry(e), errors: [] };
}

function parsePublicFile(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(String(text ?? ''));
  if (!m) return null;
  try {
    const meta = JSON.parse(m[1]);
    if (!meta || typeof meta !== 'object') return null;
    return { meta, body: m[2] };
  } catch { return null; }
}

/** 读仓库公开知识库：返回 {entries:[{entry,hash,path,body,adrStale}], errors}；README/无 frontmatter 跳过。 */
export function readPublicKB(root) {
  const dir = join(resolve(root), PUBLIC_KB_DIR);
  const entries = [];
  const errors = [];
  if (!existsSync(dir)) return { entries, errors };
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')).sort(); } catch { return { entries, errors }; }
  for (const file of files) {
    if (file.toLowerCase() === 'readme.md') continue;
    const path = join(dir, file);
    let text;
    try { text = readFileSync(path, 'utf8'); } catch { continue; }
    const parsed = parsePublicFile(text);
    if (!parsed) {
      if (text.trim()) errors.push({ path, code: 'BAD_FRONTMATTER', msg: '缺少可解析的 frontmatter，已跳过' });
      continue;
    }
    const entry = canonicalPublicEntry(parsed.meta);
    const check = validatePublicEntry(entry, { root, repo: '', body: parsed.body, verifyMode: 'portable' });
    const errs = [...check.errors];
    // #331：frontmatter id 必须与文件名一致；重复 id 明确判无效（否则 skipIds/reconcile 按 id 去重会静默遮蔽）。
    const fileId = file.replace(/\.md$/i, '');
    if (entry.id !== fileId) {
      errs.push({ code: 'ID_FILENAME_MISMATCH', msg: `frontmatter id (${entry.id}) 与文件名 (${file}) 不一致` });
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
    entries.push({
      entry, hash: hashPublicEntry(entry), path, body: parsed.body,
      repo: entry.scope.repos[0] ?? '', adrStale: checkAdrRefs(root, entry),
      valid: check.ok && errs.length === 0, errors: errs,
    });
  }
  return { entries, errors };
}

/**
 * 把本地条目转成公开条目（跨项目需 shareable:true + 用户确认 + 显式发布；factory 级拒）。
 * 返回 {ok, entry?, errors}。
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
  entry.createdAt = String(it.createdAt ?? '').trim();
  entry.updatedAt = new Date().toISOString();
  entry.reviewAfter = String(it.reviewAfter ?? '').trim();
  entry.shareable = it.shareable === true;
  if (body) entry.body = body;
  return { ok: errors.length === 0, entry, errors, crossProject: isCross };
}

export function projectionFile(root) {
  return join(privateRootOf(root), KB_PROJECTION_REL);
}

/** 本地投影只存 id+hash（不存正文）。 */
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
 * 返回 {projection, conflicts, warnings}。
 */
export async function reconcilePublicKB(root) {
  if (isLinkedWorktree(root)) {
    return {
      projection: [],
      conflicts: [],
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
  await withWriteLock(base, async () => {
    // #331：公开库读取、本地库改写、投影写入都在同一把锁里，避免锁外投影覆盖并发写后的状态。
    const kb = readPublicKB(root);
    // 校验失败（schema/脱敏/id 不一致等）的公开文件不是 canonical：不得据此删除或降级本地有效条目。
    const canonical = kb.entries.filter((x) => x.valid === true);
    projection = canonical.map(({ entry, hash }) => ({ id: entry.id, hash }));
    warnings = kb.errors.map((e) => ({ code: e.code, msg: `公开知识文件无效: ${e.path}` }));
    for (const { entry, adrStale } of canonical) {
      for (const bad of adrStale) warnings.push({ code: bad.reason, msg: `ADR 引用失效: ${entry.id} -> ${bad.id}` });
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
      const currentHash = hashPublicEntry(view);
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
  return { projection, conflicts, warnings };
}

export { intersects };
