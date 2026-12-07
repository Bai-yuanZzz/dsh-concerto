/**
 * dsh-agent-team-autonomy / studio-knowledge-store
 *
 * `knowledge.json` 的读写基元（#116 从 studio-knowledge.js 原样搬出，纯搬家）：
 * 读（缺文件/坏 JSON 降级）、唯一 tmp + rename 写、进程内串行队列，以及条目归一
 * （tags/repos/source/归因/信号白名单）与 `addKnowledge` / `bumpUsed`。
 * 查询与审计在 studio-knowledge-audit.js。
 */
import {
  copyFileSync, mkdirSync, readFileSync, readdirSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { mkdir as mkdirAsync, rename as renameAsync, unlink as unlinkAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { KNOWLEDGE_FILE, KNOWLEDGE_SCHEMA, TEXT_JACCARD, TAG_JACCARD, knowledgeFilePath } from './studio-knowledge-base.js';
import {
  BLAME_ROLES, BLAME_STAGES, BLAME_SOURCES, BLAME_IMPLIED_BY_ROLE, CODE_KIND, blameFromSignal,
} from './studio-knowledge-blame.js';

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

// 内部导出（仅供 studio-knowledge-audit.js 的 listKnowledge / archiveStale 使用，不进 barrel 公共面）。
export { normalizeTags, normalizeRepo, intersects, writeStore, withWriteLock };
