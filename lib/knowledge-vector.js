// lib/knowledge-vector.js — 知识层向量 sidecar（#342）：<主仓>/.Concerto/memory/knowledge-vectors.jsonl
// - 只存 key + contentHash + provider/model/dim + 向量；不存正文、不存 API key。
// - 增量复用：key 相同且 contentHash/provider/model/dim 全对得上才复用，其余重算；
//   坏行/换模型/维度不符自愈重建；纯命中（文件内容与当前有效记录一致）不重写；
//   写盘失败只记 warning，调用方用内存向量继续，不阻断检索。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveEmbedderConfig, embedBatch } from './embedder.js';
import { writeFileAtomic } from './fs-lock.js';

const FILE_NAME = 'knowledge-vectors.jsonl';
const MAX_EMBED_CHARS = 8000; // ponytail: 单条文本截断 8000 字符，模型上下文更紧时调这里
const ALLOWED_KEYS = new Set(['v', 'key', 'contentHash', 'provider', 'model', 'dim', 'vec']);

export function knowledgeVectorsPathOf(base) {
  return path.join(path.resolve(base), '.Concerto', 'memory', FILE_NAME);
}

export function hashKnowledgeText(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function isFiniteVector(vec) {
  return Array.isArray(vec) && vec.length > 0 && vec.every((x) => typeof x === 'number' && Number.isFinite(x));
}

function recordValid(rec, config, contentHash) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  for (const k of Object.keys(rec)) if (!ALLOWED_KEYS.has(k)) return false;
  if (typeof rec.key !== 'string' || !rec.key) return false;
  if (typeof rec.contentHash !== 'string' || rec.contentHash !== contentHash) return false;
  if (config && rec.provider !== config.provider) return false;
  if (config && rec.model !== config.model) return false;
  if (!Number.isInteger(rec.dim) || rec.dim <= 0) return false;
  const expectedDim = config && Number.isInteger(config.dim) && config.dim > 0 ? config.dim : null;
  if (expectedDim !== null && rec.dim !== expectedDim) return false;
  if (!isFiniteVector(rec.vec) || rec.vec.length !== rec.dim) return false;
  return true;
}

/**
 * 读 knowledge-vectors.jsonl（坏行/坏记录忽略并标记 corrupt，由调用方重建覆盖）。
 * 返回 { records: Map<key, rec>, corrupt: boolean, missing: boolean, raw: string }。
 */
export function loadKnowledgeVectors(base, config = null) {
  const file = knowledgeVectorsPathOf(base);
  const records = new Map();
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { records, corrupt: false, missing: true, raw: '' };
    // 非 ENOENT 读错误（权限/路径被占等）：不算坏缓存，也不能拿空结果覆盖盘上旧缓存。
    return {
      records, corrupt: false, missing: false, raw: '',
      readError: String(err?.message ?? err),
    };
  }
  let corrupt = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      corrupt = true;
      continue;
    }
    if (!recordValid(rec, config, rec?.contentHash)) {
      corrupt = true;
      continue;
    }
    records.set(rec.key, rec);
  }
  return { records, corrupt, missing: false, raw };
}

function serializeRecords(records) {
  const sorted = [...records].sort((a, b) => String(a.key).localeCompare(String(b.key)));
  return sorted.length ? `${sorted.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
}

/**
 * 同步知识层候选向量到 sidecar。
 * candidates: [{ key, text, contentHash? }]（key 稳定标识候选来源）。
 * opts: { config?, embedOpts?, embedBatchFn?, embedBatch?, env?, prunePrefixes? }（prunePrefixes：完整枚举的内容寻址前缀，仅这些前缀下不在本次候选集的旧键会被裁掉）
 * 返回 { indexPath, vectors: Map<key, vec>, records, embedded, cached, failed, changed, written, warnings, corruptBefore }
 */
export async function syncKnowledgeVectors(base, candidates, opts = {}) {
  const env = opts.env === undefined ? process.env : opts.env;
  const config = opts.config || resolveEmbedderConfig(opts.embedOpts || {}, env);
  const embedBatchFn = opts.embedBatchFn || opts.embedBatch || embedBatch;
  const embedOpts = opts.embedOpts && typeof opts.embedOpts === 'object' ? { ...opts.embedOpts, env } : { env };
  const indexPath = knowledgeVectorsPathOf(base);
  const warnings = [];
  if (config.provider === 'none' || config.enabled === false) {
    return {
      indexPath, vectors: new Map(), records: [], embedded: 0, cached: 0, failed: 0,
      changed: false, written: false, warnings: ['embedding provider=none，跳过知识向量同步'], corruptBefore: false,
    };
  }

  const cache = loadKnowledgeVectors(base, config);
  const merged = new Map(cache.records);

  const need = [];
  const needKeys = new Set();
  const currentKeys = new Set();
  let cached = 0;
  for (const c of Array.isArray(candidates) ? candidates : []) {
    const key = String(c?.key ?? '');
    if (!key) continue;
    const text = String(c?.text ?? '').slice(0, MAX_EMBED_CHARS);
    if (!text) continue;
    currentKeys.add(key);
    const contentHash = c?.contentHash || hashKnowledgeText(text);
    const prev = merged.get(key);
    if (recordValid(prev, config, contentHash)) { cached += 1; continue; }
    // 旧记录与新内容/模型不再匹配：先从合并表摘掉，重嵌入失败也不得把旧向量当新内容用。
    merged.delete(key);
    if (needKeys.has(key)) continue;
    need.push({ key, contentHash, text });
    needKeys.add(key);
  }

  let embedded = 0;
  let failed = 0;
  if (need.length) {
    let vectors = [];
    let batchError = '';
    try {
      vectors = await embedBatchFn(need.map((x) => x.text), embedOpts);
    } catch (err) {
      batchError = String(err?.message ?? err);
      vectors = [];
    }
    const list = Array.isArray(vectors) ? vectors : [];
    if (batchError) {
      failed = need.length;
      warnings.push(`批量嵌入失败（${failed} 条）：${batchError}`);
    } else {
      need.forEach((item, idx) => {
        const vec = list[idx];
        const dimOk = !(Number.isInteger(config.dim) && config.dim > 0) || (Array.isArray(vec) && vec.length === config.dim);
        if (!isFiniteVector(vec) || !dimOk) { failed += 1; return; }
        merged.set(item.key, {
          v: 1, key: item.key, contentHash: item.contentHash,
          provider: config.provider, model: config.model, dim: vec.length, vec,
        });
        embedded += 1;
      });
      if (failed > 0) warnings.push(`部分候选嵌入失败（${failed} 条），语义结果可能不完整`);
    }
  }
  // 只裁剪「完整枚举的内容寻址命名空间」：调用方对 prunePrefixes 声明的前缀做了全量枚举
  // （如 rules/constraints/adr），本次候选集里已不存在的旧 hash 键才可判失效；
  // 其余稳定键（条目 id、seq 等）保留——候选集随 query/repos/作用域变化，按本次候选集裁剪会丢掉跨查询复用。
  const prunePrefixes = (Array.isArray(opts.prunePrefixes) ? opts.prunePrefixes : [])
    .map((p) => String(p ?? '')).filter(Boolean);
  for (const key of [...merged.keys()]) {
    if (currentKeys.has(key)) continue;
    if (prunePrefixes.some((p) => key.startsWith(p))) merged.delete(key);
  }

  const records = [...merged.values()];
  const serialized = serializeRecords(records);
  if (cache.readError) {
    warnings.push(`知识向量缓存读取失败（本次用内存向量，不覆盖盘上旧缓存）：${cache.readError}`);
  }
  const changed = cache.readError ? false : (cache.missing || cache.corrupt || serialized !== cache.raw);
  let written = false;
  if (changed) {
    try {
      fs.mkdirSync(path.dirname(indexPath), { recursive: true });
      writeFileAtomic(indexPath, serialized);
      written = true;
    } catch (err) {
      warnings.push(`知识向量缓存写入失败（本次仍用内存向量）：${String(err?.message ?? err)}`);
    }
  }
  const vectors = new Map();
  for (const rec of records) vectors.set(rec.key, rec.vec);
  return {
    indexPath, vectors, records, embedded, cached, failed, changed, written, warnings,
    corruptBefore: cache.corrupt,
  };
}
