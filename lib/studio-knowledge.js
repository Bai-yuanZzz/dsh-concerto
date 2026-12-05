/**
 * dsh-agent-team-autonomy / studio-knowledge
 *
 * 两件事，别混：
 *   1. 知识层（issue #22）：`<repo>/.coordinate/memory/knowledge.json` 的唯一读写口。
 *      经验条目化、可去重、可计数、可降级；派单时按相关性注入 top-5。
 *   2. 旧的知识物化（materializeKnowledge）：把工作区记忆 + 规则写进副本，任务书只留路径。
 *      S1 记忆层落地后由注入取代，本单先保留（dispatch 仍在用，删它要连注入一起改）。
 */
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { mkdir as mkdirAsync, rename as renameAsync, unlink as unlinkAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { memorySectionText, readLayer, workspaceMemoryFilePath, MAX_LINES } from './studio-memory.js';
import { rulesSectionText } from './studio-rules.js';
import { loadConstraints } from './studio-constraints.js';
import { INPUT_SENSITIVE } from './studio-gate-policy.js';
import { resolveMemoryRootDir } from './studio-memory-events.js';

/** 副本内的知识目录（相对副本根）。 */
export const KNOWLEDGE_DIR = join('.coordinate', 'knowledge');

/** 知识库落盘路径（相对仓库根）。 */
export const KNOWLEDGE_FILE = join('.coordinate', 'memory', 'knowledge.json');

/**
 * 把「工作区记忆 + 本仓规则」写成文件放进副本，返回可直接拼进任务书的指针段。
 *
 * 任何一步失败都不该挡住派单 —— 记忆是加速器，不是前置条件。
 *
 * @param {object} opts
 * @param {string} opts.worktree  副本根（子会话 cwd）
 * @param {string} opts.repoRoot  主仓根（记忆与规则的来源）
 * @param {string} [opts.role]    子会话角色，决定哪些规则适用
 * @param {number} [opts.maxLines]
 * @returns {{ok:boolean, dir:string, files:string[], pointer:string}}
 */
export function materializeKnowledge({ worktree, repoRoot, role = 'worker', maxLines = MAX_LINES } = {}) {
  const empty = { ok: false, dir: '', files: [], pointer: '' };
  if (!worktree || !repoRoot) return empty;

  const dir = join(worktree, KNOWLEDGE_DIR);
  const files = [];

  const ws = readLayer(workspaceMemoryFilePath(repoRoot), maxLines).text;
  const legacy = memorySectionText(repoRoot, { maxLines });
  const memory = [ws ? `### 工作区记忆\n${ws}` : '', legacy].filter(Boolean).join('\n\n');
  const rules = rulesSectionText(repoRoot, { role });

  if (!memory && !rules) return empty;
  // 落盘失败不该让派单挂掉：知识包是增强项，失败就当没写。
  try {
    mkdirSync(dir, { recursive: true });
    if (memory) {
      writeFileSync(join(dir, 'memory.md'), `${memory}\n`, 'utf8');
      files.push(join(dir, 'memory.md'));
    }
    if (rules) {
      writeFileSync(join(dir, 'rules.md'), `${rules}\n`, 'utf8');
      files.push(join(dir, 'rules.md'));
    }
  } catch (error) {
    console.error('[code-studio] knowledge 落盘失败（跳过）：', error instanceof Error ? error.message : error);
    return empty;
  }

  const pointer = [
    '## 本项目已有结论（已写进副本，按需读，别凭猜）',
    ...files.map((f) => `- ${f}`),
    '上面是本仓此前的结论与规则；动工前先看相关那份，与当前代码冲突时以代码为准。',
  ].join('\n');
  return { ok: true, dir, files, pointer };
}

// ---------------------------------------------------------------------------
// 知识库：knowledge.json
// ---------------------------------------------------------------------------

export const KNOWLEDGE_SCHEMA = 1;
export const STALE_DAYS = 90;
/** tags 相似度阈值（Jaccard）。 */
export const TAG_JACCARD = 0.8;
/** 规则正文词集相似度阈值（Jaccard）：光 tags 粗，同文件夹的不同坑不该合并。 */
export const TEXT_JACCARD = 0.8;

export function knowledgeFilePath(root) {
  // 多仓工作区共用一个 .coordinate：从传入目录向上找，否则写侧(memRoot)与读侧(dir)会各算一份路径。
  // resolveMemoryRootDir 找不到只返回入参，不会返回 undefined；`?? root` 是死分支（#34），删。
  return join(String(resolveMemoryRootDir(root) ?? ''), KNOWLEDGE_FILE);
}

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

function normalizeSource(source) {
  const list = Array.isArray(source) ? source : (source ? [source] : []);
  return list
    .filter((s) => s && typeof s === 'object')
    .map((s) => ({
      issue: String(s.issue ?? ''),
      role: String(s.role ?? ''),
      at: String(s.at ?? nowIso()),
    }));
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

function normalizeItem(item) {
  const at = String(item?.createdAt ?? nowIso());
  const gate = String(item?.gate ?? '').trim();
  const nongate = gate ? '' : String(item?.nongate ?? '').trim();
  const { blame, invalidBlame } = resolveBlame(item);
  // invalidBlame 是审计信号，读回时不能因为重归一化（unknown 兜底）而被洗掉。
  const storedInvalid = invalidBlame || String(item?.invalidBlame ?? '').trim();
  return {
    id: String(item?.id ?? ''),
    rule: String(item?.rule ?? '').trim(),
    detail: String(item?.detail ?? ''),
    tags: normalizeTags(item?.tags),
    repos: [...new Set((Array.isArray(item?.repos) ? item.repos : []).map(normalizeRepo).filter(Boolean))],
    source: normalizeSource(item?.source),
    hits: Number.isFinite(Number(item?.hits)) ? Number(item.hits) : 0,
    status: item?.status === 'stale' ? 'stale' : 'active',
    createdAt: at,
    lastUsedAt: String(item?.lastUsedAt ?? at),
    // 归宿（#72）：白名单不加这两行，写回时会被静默丢掉（#42/#43 踩过）。
    ...(gate ? { gate } : {}),
    ...(nongate ? { nongate } : {}),
    // 归因（#92）：blame = 谁在哪个阶段犯错；signal = 归因依据的确定性信号。
    ...(blame ? { blame } : {}),
    ...(storedInvalid ? { invalidBlame: storedInvalid } : {}),
    ...(normalizeSignal(item?.signal) ? { signal: normalizeSignal(item.signal) } : {}),
  };
}

/**
 * 归因闭集（#92）：`blame` 记「谁在哪个阶段犯的错」，与 `source[].role`（谁说的）语义不同。
 * 角色闭集含 `unknown`（不许猜：信号与声明都定不下来就是 unknown）；`gate` 给环境/闸自身。
 */
export const BLAME_ROLES = ['planner', 'implementer', 'reviewer', 'auditor', 'lead', 'gate', 'unknown'];
export const BLAME_STAGES = ['plan', 'implement', 'review', 'merge', 'dispatch', 'test', 'unknown'];
/** blameSource 四值闭集（#92 变更）：asserted（显式声明）> signal（确定性信号查表）> implied（写入者角色缺省）> unknown（不许猜）。 */
export const BLAME_SOURCES = ['asserted', 'signal', 'implied', 'unknown'];

/** 写入者角色 → 缺省归因（implied 兜底，#92 §五：存量回填同用这张表）。 */
export const BLAME_IMPLIED_BY_ROLE = {
  worker: ['implementer', 'implement'],
  reviewer: ['reviewer', 'review'],
  auditor: ['auditor', 'audit'],
  main: ['lead', 'dispatch'],
};

/**
 * 码 → kind（#92 返工一）：机器码会出现在台账的两个位置 —— 合并闸写的 `issue.gate.code`
 * （lib/studio-dispatch.js:1701-1713）与结算写的 `issue.error`（多为整句，只有裸码才算）。
 * kind 闭集 test|constraint|state|git|env，判不出的记 'unknown'。
 */
export const CODE_KIND = {
  TEST_FAILED: 'test',
  TEST_UNVERIFIED: 'test',
  REVIEW_REQUIRED: 'constraint',
  REVIEW_STALE: 'constraint',
  AUDIT_FAILED: 'constraint',
  APPROVAL_REQUIRED: 'state',
  CONSTRAINT_FAILED: 'constraint',
  CONSTRAINT_UNVERIFIED: 'constraint',
  MERGE_CONFLICT: 'git',
  USER_DRIFT: 'git',
  WORKTREE_DIRTY: 'git',
  WORKTREE_UNMERGED: 'git',
  WORKTREE_BRANCH_GONE: 'git',
  WORKTREE_COMMIT_FAILED: 'git',
  WORKTREE_RESIDUE: 'git',
  WORKTREE_FAILED: 'git',
  CHILD_CONFLICT: 'state',
  ISSUE_CLOSED: 'state',
  TOO_MANY_GROUPS: 'state',
  NOT_GIT_REPO: 'state',
  CAPS_MISSING: 'state',
  EPERM_SPAWN: 'env',
  GIT_INIT_PROPOSE: 'env',
  NO_EXECUTOR: 'env',
  BAD_EXECUTOR: 'env',
};

/**
 * 码 → 归因（#92 返工一：按码索引，kind 由 CODE_KIND 派生，只这一份）。
 * 键 = 生产者（合并闸/派单闸）真正写进台账的码；表里没有的码 → unknown + unknownShare 计数。
 */
export const BLAME_TABLE = {
  TEST_FAILED: { role: 'implementer', stage: 'test' },
  TEST_UNVERIFIED: { role: 'lead', stage: 'merge' },
  REVIEW_REQUIRED: { role: 'lead', stage: 'merge' },
  REVIEW_STALE: { role: 'lead', stage: 'merge' },
  AUDIT_FAILED: { role: 'implementer', stage: 'implement' },
  APPROVAL_REQUIRED: { role: 'lead', stage: 'merge' },
  CONSTRAINT_FAILED: { role: 'implementer', stage: 'implement' },
  // 判不了（git 跑不动）：谁犯的判不出来 —— 故意留 unknown，进 unknownShare。
  CONSTRAINT_UNVERIFIED: { role: 'unknown', stage: 'unknown' },
  MERGE_CONFLICT: { role: 'implementer', stage: 'merge' },
  USER_DRIFT: { role: 'lead', stage: 'merge' },
  WORKTREE_DIRTY: { role: 'lead', stage: 'dispatch' },
  WORKTREE_UNMERGED: { role: 'lead', stage: 'dispatch' },
  WORKTREE_BRANCH_GONE: { role: 'lead', stage: 'dispatch' },
  WORKTREE_COMMIT_FAILED: { role: 'lead', stage: 'dispatch' },
  WORKTREE_RESIDUE: { role: 'lead', stage: 'dispatch' },
  WORKTREE_FAILED: { role: 'lead', stage: 'dispatch' },
  CHILD_CONFLICT: { role: 'lead', stage: 'dispatch' },
  ISSUE_CLOSED: { role: 'lead', stage: 'dispatch' },
  TOO_MANY_GROUPS: { role: 'lead', stage: 'dispatch' },
  NOT_GIT_REPO: { role: 'lead', stage: 'dispatch' },
  CAPS_MISSING: { role: 'lead', stage: 'dispatch' },
  EPERM_SPAWN: { role: 'gate', stage: 'test' },
  GIT_INIT_PROPOSE: { role: 'gate', stage: 'test' },
  NO_EXECUTOR: { role: 'gate', stage: 'test' },
  BAD_EXECUTOR: { role: 'gate', stage: 'test' },
};

/** 裸码形态：整句中文 error 不是码，不算信号（防止把句子误当归因依据）。 */
const BARE_CODE = /^[A-Z][A-Z0-9_]*$/;

/**
 * 从台账 issue 的结算信号取 `{kind, code}`。读取优先级（#92 返工一，对齐生产者）：
 * `issue.gate?.code`（合并闸写机器码的地方）→ `issue.error` 整体是裸码才算 → 否则 undefined。
 * 不新造采集通道。不在表里的码照返回（code 保留），kind 落 'unknown'。
 */
export function signalFromIssue(issue) {
  const gateCode = String(issue?.gate?.code ?? '').trim();
  if (gateCode) return { kind: CODE_KIND[gateCode] ?? 'unknown', code: gateCode };
  const code = String(issue?.error ?? '').trim();
  if (code && BARE_CODE.test(code)) return { kind: CODE_KIND[code] ?? 'unknown', code };
  return undefined;
}

/** 信号 → 归因（查表）。未映射码 → unknown/unknown + blameSource:'unknown'。 */
export function blameFromSignal(signal) {
  const code = String(signal?.code ?? '').trim();
  if (!code) return undefined;
  const hit = BLAME_TABLE[code];
  if (!hit) return { role: 'unknown', stage: 'unknown', evidence: '', source: 'unknown' };
  return { role: hit.role, stage: hit.stage, evidence: '', source: 'signal' };
}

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

function emptyStore(corrupt = false) {
  return { version: KNOWLEDGE_SCHEMA, items: [], ...(corrupt ? { corrupt: true } : {}) };
}

/**
 * 读 knowledge.json。缺文件 → 空壳；坏 JSON → 先留 `.bad.<ts>` 备份再返回空壳（corrupt:true），
 * 绝不抛错，也不悄悄覆盖坏文件。
 */
export async function readKnowledge(root) {
  const file = knowledgeFilePath(root);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return emptyStore();
  }
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, ''));
    const items = Array.isArray(data?.items) ? data.items.map(normalizeItem).filter((i) => i.id && i.rule) : [];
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

/** 唯一 tmp（pid + 毫秒 + uuid）+ rename：并发写不会互相截断。 */
async function writeStore(root, store) {
  const file = knowledgeFilePath(root);
  await mkdirAsync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  await writeFileAsync(tmp, JSON.stringify({ version: KNOWLEDGE_SCHEMA, items: store.items }, null, 2), 'utf8');
  try {
    await renameAsync(tmp, file);
  } catch (error) {
    await unlinkAsync(tmp).catch(() => {});
    throw error;
  }
}

// 进程内串行队列：并发 add 的读-改-写会互相覆盖，同 root 排队执行。
// ponytail: 只做进程内互斥；跨进程并发靠 tmp+rename 原子性兜底（最后写者赢）。
const WRITE_QUEUES = new Map();
function withWriteLock(root, fn) {
  const key = String(root);
  const prev = WRITE_QUEUES.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  WRITE_QUEUES.set(key, next.catch(() => {}));
  return next;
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

function jaccard(a, b) {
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
  const input = normalizeItem(item);
  if (!input.rule) return Promise.reject(new Error('knowledge.rule 不能为空'));
  return withWriteLock(root, async () => {
    const store = await readKnowledge(root);
    const tagsA = new Set(input.tags);
    const textA = tokenSet(input.rule);
    const hit = store.items.find((old) => (
      ((!old.repos.length && !input.repos.length) || intersects(old.repos, input.repos))
      && jaccard(new Set(old.tags), tagsA) >= TAG_JACCARD
      && jaccard(tokenSet(old.rule), textA) >= TEXT_JACCARD
    ));
    const at = nowIso();
    if (hit) {
      hit.hits += 1;
      hit.lastUsedAt = at;
      hit.source = [...hit.source, ...input.source];
      hit.tags = [...new Set([...hit.tags, ...input.tags])];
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
      await writeStore(root, store);
      return { merged: true, item: hit };
    }
    const fresh = {
      ...input,
      id: `k-${randomUUID().replace(/-/g, '').slice(0, 6)}`,
      hits: 0,
      status: 'active',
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
  // 挡不挡得住看合并闸的实际判定（lib/studio-gate-policy.js），不是看 level：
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

if (process.argv[1]?.endsWith('studio-knowledge.js')) {
  const { mkdtempSync, mkdirSync: mkd, writeFileSync: wf, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const assert = (await import('node:assert')).default;

  const root = mkdtempSync(join(tmpdir(), 'cs-kn-'));
  const wt = join(root, 'wt');
  mkd(wt, { recursive: true });

  // 什么都没有 → 不建目录、不给指针（别让任务书里挂个空指针）。
  const none = materializeKnowledge({ worktree: wt, repoRoot: root });
  assert.equal(none.ok, false);
  assert.equal(none.pointer, '');
  assert.equal(existsSync(none.dir), false);

  // 有记忆 + 有规则 → 两个文件都落盘，指针里给绝对路径。
  mkd(join(root, '.coordinate', 'memory'), { recursive: true });
  wf(join(root, '.coordinate', 'memory', 'workspace.md'), '构建：pnpm build\n', 'utf8');
  wf(join(root, '.coordinate', 'memory', 'rules.json'), JSON.stringify({
    version: 1,
    rules: [{ id: 'r1', text: '禁止 as any', scope: { kind: 'all' }, at: new Date().toISOString() }],
  }), 'utf8');

  const got = materializeKnowledge({ worktree: wt, repoRoot: root, role: 'worker' });
  assert.equal(got.ok, true);
  assert.equal(got.files.length, 2);
  assert.ok(got.pointer.includes('pnpm build') === false, '指针只给路径，不把正文顶进提示词');
  assert.ok(got.pointer.includes(join(wt, '.coordinate', 'knowledge', 'memory.md')));
  assert.ok(got.pointer.includes(join(wt, '.coordinate', 'knowledge', 'rules.md')));
  assert.equal(existsSync(join(wt, '.coordinate', 'knowledge', 'rules.md')), true);

  // 规则文件坏掉不该挡住派单：记忆那份照写。
  wf(join(root, '.coordinate', 'memory', 'rules.json'), '{ 坏 json', 'utf8');
  const partial = materializeKnowledge({ worktree: wt, repoRoot: root });
  assert.equal(partial.ok, true);
  assert.equal(partial.files.length, 1);

  // ---- 知识库自测 ----
  const kroot = mkdtempSync(join(tmpdir(), 'cs-kb-'));
  const arm = { rule: '合并前先看上游有没有同路径改动', tags: ['lib', 'merge'], repos: ['lib'] };
  const one = await addKnowledge(kroot, arm);
  assert.equal(one.merged, false);
  assert.match(one.item.id, /^k-[0-9a-f]{6}$/);

  // 同义（repos 同、tags 同、词集重合 ≥0.8）→ 不新增、hits=1。
  const two = await addKnowledge(kroot, { ...arm, source: { issue: '22', role: 'worker' } });
  assert.equal(two.merged, true);
  assert.equal(two.item.hits, 1);
  assert.equal((await listKnowledge(kroot)).items.length, 1);

  // 同义但不同 repo → 两条。
  await addKnowledge(kroot, { ...arm, repos: ['web'] });
  assert.equal((await listKnowledge(kroot)).items.length, 2);

  // 同 repo 同 tags 但不同规则 → 不合并（防止同文件夹的坑全揉成一条）。
  await addKnowledge(kroot, { rule: '前端构建产物要在主干跑 build:web', tags: ['lib', 'merge'], repos: ['lib'] });
  assert.equal((await listKnowledge(kroot)).items.length, 3);

  // 仓库维度（#33）：同文件夹名不同仓库的条目按 repo 分开；repos 为空的旧条目按「通用」保留。
  const k2 = mkdtempSync(join(tmpdir(), 'cs-kb-repo-'));
  await addKnowledge(k2, { rule: '无仓库经验（旧条目）', tags: ['lib'], repos: [] });
  await addKnowledge(k2, { rule: 'A 仓经验', tags: ['lib'], repos: ['repo-a'] });
  await addKnowledge(k2, { rule: 'B 仓经验', tags: ['lib'], repos: ['repo-b'] });
  const aOnly = (await listKnowledge(k2, { repos: ['repo-a'] })).items.map((i) => i.rule);
  assert.equal(aOnly.length, 2, `A 仓看到 通用+A，got ${JSON.stringify(aOnly)}`);
  assert.ok(!aOnly.includes('B 仓经验'), 'B 仓条目不注入 A 仓');
  assert.equal((await listKnowledge(k2, { repos: ['nope'] })).items.length, 1, '通用条目不会被 repo 过滤清空');
  assert.equal((await listKnowledge(k2, { repos: ['REPO-B'] })).items.length, 2, 'repo 匹配大小写不敏感');

  // 过滤与降级。
  assert.equal((await listKnowledge(kroot, { tags: ['merge'] })).items.length, 3);
  // 角色维度读 source[].role；tags 与 roles 各是一道独立的闸（AND，都是收窄）。
  assert.equal((await listKnowledge(kroot, { roles: ['worker'] })).items.length, 1);
  assert.equal((await listKnowledge(kroot, { tags: ['merge'], roles: ['worker'] })).items.length, 1);
  assert.equal((await listKnowledge(kroot, { tags: ['nope'], roles: ['worker'] })).items.length, 0);
  assert.equal((await listKnowledge(kroot, { tags: ['nope'], roles: ['reviewer'] })).items.length, 0);
  await bumpUsed(kroot, [one.item.id]);
  assert.equal((await listKnowledge(kroot, { status: 'active' })).items[0].hits >= 1, true);
  // 排序按 hits 降序，不是插入序。
  assert.equal((await listKnowledge(kroot, { limit: 1 })).items[0].id, one.item.id);
  assert.equal(await archiveStale(kroot, 0), 3);
  assert.equal((await listKnowledge(kroot, { status: 'active' })).items.length, 0);

  // 坏 JSON：备份 .bad.<ts>，不抛错。
  // 先验 top-5：插入序第 7 条 hits 最高，必须挤进前 5（老经验不能永久占位）。
  const troot = mkdtempSync(join(tmpdir(), 'cs-top-'));
  // 词集互不相交，免得被去重判据并成一条。
  const words = ['alpha bravo', 'charlie delta', 'echo foxtrot', 'golf hotel', 'india juliet', 'kilo lima', 'mike november'];
  for (const w of words) {
    await addKnowledge(troot, { rule: w, tags: ['lib'], repos: ['lib'] });
  }
  const all = (await listKnowledge(troot)).items;
  assert.equal(all.length, 7);
  // 插入序第 7 条被用了 5 次 —— 它必须挤进 top-5（老经验不能永久占位）。
  for (let i = 0; i < 5; i += 1) await bumpUsed(troot, [all[6].id]);
  const top5 = (await listKnowledge(troot, { status: 'active', limit: 5 })).items;
  assert.equal(top5.length, 5);
  assert.equal(top5[0].hits, 5);
  assert.equal(top5[0].id, all[6].id, 'hits 最高的第 7 条必须进前 5');
  const kfile = knowledgeFilePath(kroot);
  wf(kfile, '{"version":1,"items":[', 'utf8');
  const broken = await listKnowledge(kroot);
  assert.equal(broken.corrupt, true);
  assert.equal(broken.items.length, 0);
  const { readdirSync: rdd } = await import('node:fs');
  const bads = rdd(join(kroot, '.coordinate', 'memory')).filter((f) => f.includes('.bad.'));
  assert.ok(bads.length >= 1);
  // 同一份坏内容读三次只该留一份备份（原来每读一次堆一个）。
  await listKnowledge(kroot);
  await listKnowledge(kroot);
  assert.equal(rdd(join(kroot, '.coordinate', 'memory')).filter((f) => f.includes('.bad.')).length, bads.length);

  // 多仓工作区：从子目录传入也必须落在工作区那一份 knowledge.json 上，
  // 否则写侧（memRoot）与读侧（仓目录）各算一份，repos 闸永远读到空库。
  const sub = join(kroot, 'repos', 'app-a');
  mkdirSync(sub, { recursive: true });
  assert.equal(knowledgeFilePath(sub), knowledgeFilePath(kroot), '子目录必须向上解析到工作区 .coordinate');

  console.log('studio-knowledge: demo OK');
}
