// lib/memory-blocks-vector.js — 记忆块向量 sidecar（#341）：archive/vectors/index.jsonl
// - 只存来源身份 key + 内容 hash + provider/model/dim + 向量；不存正文、不存 API key。
// - 向量化文本从已登记源日志（row.refs.logPath）按既有读取路径 readSessionLogLines 现取，
//   不把正文复制进 blocks/index（I1 不变）。
// - 增量补齐：已存在且内容 hash/provider/model/dim 全对得上的记录复用，其余重算；
//   坏行/旧缓存/模型切换一律忽略并重建，缓存写失败不阻断召回（调用方用内存向量继续）。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveArchiveRoot, eventPartText, rowVectorIdentity, vectorCacheKey } from './memory-blocks.js';
import { readSessionLogLines, readLogWatermarks, absoluteLogKey } from './memory-blocks-store.js';
import { resolveEmbedderConfig, embedBatch } from './embedder.js';
import { writeFileAtomic } from './fs-lock.js';

const ARCHIVE_SUFFIX = /\/\.Concerto\/memory\/archive$/i;
const VECTORS_DIR = 'vectors';
const VECTORS_FILE = 'index.jsonl';
const MAX_EMBED_CHARS = 8000; // ponytail: 单块文本截断 8000 字符，模型上下文更紧时调这里

/** archiveRoot 归一：容忍调用方传已解析的 archive 路径或 cwd/root。 */
function archiveRootOf(input) {
  if (typeof input === 'string' && input.trim()) {
    const norm = input.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (ARCHIVE_SUFFIX.test(norm)) return resolveArchiveRoot({ cwd: norm.replace(ARCHIVE_SUFFIX, '') || '/' });
  }
  return resolveArchiveRoot(input ?? '.');
}

export function vectorsDirOf(archiveRoot) {
  return path.join(archiveRootOf(archiveRoot), VECTORS_DIR);
}

export function vectorsIndexPathOf(archiveRoot) {
  return path.join(vectorsDirOf(archiveRoot), VECTORS_FILE);
}

export function hashVectorText(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function isFiniteVector(vec) {
  return Array.isArray(vec) && vec.length > 0 && vec.every((x) => typeof x === 'number' && Number.isFinite(x));
}

function recordValid(rec, config, contentHash) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  if (typeof rec.key !== 'string' || !rec.key) return false;
  if (typeof rec.contentHash !== 'string' || rec.contentHash !== contentHash) return false;
  if (config && rec.provider !== config.provider) return false;
  if (config && rec.model !== config.model) return false;
  if (!Number.isInteger(rec.dim) || rec.dim <= 0) return false;
  // 期望维度（查询向量长度 / CONCERTO_EMBED_DIM）进记录校验：维度不符的旧缓存判无效、走重算覆盖。
  const expectedDim = config && Number.isInteger(config.dim) && config.dim > 0 ? config.dim : null;
  if (expectedDim !== null && rec.dim !== expectedDim) return false;
  if (!isFiniteVector(rec.vec) || rec.vec.length !== rec.dim) return false;
  return true;
}

/**
 * 读 vectors/index.jsonl（坏行/坏记录忽略并标记 corrupt，交由重建覆盖）。
 * 返回 { records: Map<key, rec>, corrupt: boolean, missing: boolean }。
 */
export function loadVectorCache(archiveRoot, config = null) {
  const file = vectorsIndexPathOf(archiveRoot);
  const records = new Map();
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { records, corrupt: false, missing: true };
    return { records, corrupt: true, missing: false };
  }
  let corrupt = false;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(raw);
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
  return { records, corrupt, missing: false };
}

/** 按 logPath 读源日志并建 seq → event（原始事件形状，不归一化）。 */
function loadEventsBySeq(logPath) {
  const map = new Map();
  const lines = readSessionLogLines(logPath);
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
    const seq = Number(ev.seq);
    if (Number.isFinite(seq) && !map.has(seq)) map.set(seq, ev);
  }
  return map;
}

/**
 * 已登记源日志键集合（#341）：archive/index.jsonl 的条目 logPath ∪ 水位条目路径，
 * 与读侧 readEventBySeq 同口径。块行里的 logPath 必须命中这里，否则拒绝读盘与嵌入。
 */
function registeredLogKeys(archiveRoot) {
  const keys = new Set();
  try {
    const text = fs.readFileSync(path.join(archiveRoot, 'index.jsonl'), 'utf8');
    for (const raw of text.split(/\r?\n/)) {
      if (!raw.trim()) continue;
      try {
        const k = absoluteLogKey(JSON.parse(raw)?.logPath);
        if (k) keys.add(k);
      } catch { /* 坏行忽略，读侧会报 INDEX_CORRUPT */ }
    }
  } catch { /* 无 index：只认水位 */ }
  for (const wm of readLogWatermarks(archiveRoot)) {
    const k = absoluteLogKey(wm.path);
    if (k) keys.add(k);
  }
  return keys;
}

/**
 * 同步块行向量到 archive/vectors/index.jsonl。
 * opts: { config?, embedOpts?, embedBatch?, env?, embedBatchFn? }
 * 返回 { archiveRoot, indexPath, vectors: Map<key, vec>, records, embedded, cached, skipped, failed, warnings, corruptBefore }
 */
export async function syncBlockVectors(archiveRootInput, blocks, opts = {}) {
  const archiveRoot = archiveRootOf(archiveRootInput);
  const env = opts.env === undefined ? process.env : opts.env;
  const config = opts.config || resolveEmbedderConfig(opts.embedOpts || {}, env);
  const embedBatchFn = opts.embedBatchFn || opts.embedBatch || embedBatch;
  const embedOpts = opts.embedOpts && typeof opts.embedOpts === 'object'
    ? { ...opts.embedOpts, env }
    : { env };
  const warnings = [];
  if (config.provider === 'none') {
    return {
      archiveRoot, indexPath: vectorsIndexPathOf(archiveRoot), vectors: new Map(), records: [],
      embedded: 0, cached: 0, skipped: 0, failed: 0, warnings: ['embedding provider=none，跳过向量同步'], corruptBefore: false,
    };
  }

  const cache = loadVectorCache(archiveRoot, config);
  const existing = cache.records;

  // 1) 从块行与源日志提取文本（只读源日志；块行本身不含正文）。
  const rows = [];
  const logCache = new Map();
  const knownLogKeys = registeredLogKeys(archiveRoot);
  const warnedLogs = new Set();
  for (const b of Array.isArray(blocks) ? blocks : []) {
    for (const row of Array.isArray(b?.rows) ? b.rows : []) {
      const rawLogPath = String(row?.refs?.logPath ?? '');
      if (!rawLogPath) continue;
      const logKey = absoluteLogKey(rawLogPath);
      if (!logKey || !knownLogKeys.has(logKey)) {
        if (!warnedLogs.has(rawLogPath)) {
          warnedLogs.add(rawLogPath);
          warnings.push(`块行 logPath 未在档案索引登记或不是绝对路径，跳过其向量：${rawLogPath}`);
        }
        continue;
      }
      const logPath = path.resolve(rawLogPath);
      if (!logCache.has(logPath)) {
        try {
          logCache.set(logPath, { events: loadEventsBySeq(logPath), error: '' });
        } catch (err) {
          logCache.set(logPath, { events: null, error: String(err?.message ?? err) });
          warnings.push(`源日志读不出，跳过其向量：${logPath}（${err?.message ?? err}）`);
        }
      }
      const entry = logCache.get(logPath);
      if (!entry.events) continue;
      const ev = entry.events.get(Number(row.seq));
      if (!ev) continue;
      const text = eventPartText(ev, row.refs?.sub).slice(0, MAX_EMBED_CHARS);
      if (!text) continue;
      rows.push({
        key: vectorCacheKey(row),
        identity: rowVectorIdentity(row),
        contentHash: hashVectorText(text),
        text,
      });
    }
  }

  // 2) 有效缓存复用；其余收集去重后批量嵌入。
  const outRecords = new Map();
  const need = [];
  const needKeys = new Set();
  let cached = 0;
  for (const item of rows) {
    if (outRecords.has(item.key)) continue;
    const prev = existing.get(item.key);
    if (recordValid(prev, config, item.contentHash)) {
      outRecords.set(item.key, prev);
      cached += 1;
    } else {
      if (needKeys.has(item.key)) continue;
      need.push(item);
      needKeys.add(item.key);
    }
  }
  let embedded = 0;
  let failed = 0;
  let skipped = 0;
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
      // 整批抛出：每一行都没拿到向量，显式计入 failed，降级原因里的条数与 warning 保持一致。
      failed = need.length;
      skipped = need.length;
      warnings.push(`批量嵌入失败（${failed} 条）：${batchError}`);
    } else {
      need.forEach((item, idx) => {
        const vec = list[idx];
        if (!isFiniteVector(vec) || (config.dim !== undefined && config.dim !== null && Number.isFinite(Number(config.dim)) && vec.length !== Number(config.dim))) {
          failed += 1;
          skipped += 1;
          return;
        }
        const rec = {
          v: 1,
          key: item.key,
          identity: item.identity,
          contentHash: item.contentHash,
          provider: config.provider,
          model: config.model,
          dim: vec.length,
          vec,
        };
        outRecords.set(item.key, rec);
        embedded += 1;
      });
      if (failed > 0) warnings.push(`部分行嵌入失败（${failed} 条），semantic 结果可能不完整`);
    }
  }

  // 3) 规范化写盘（key 排序，确定性）；只留当前行集的有效记录，旧/坏记录被覆盖清掉。
  const records = [...outRecords.values()].sort((a, b) => String(a.key).localeCompare(String(b.key)));
  const indexPath = vectorsIndexPathOf(archiveRoot);
  let writeWarning = '';
  try {
    fs.mkdirSync(path.dirname(indexPath), { recursive: true });
    writeFileAtomic(indexPath, records.length ? `${records.map((r) => JSON.stringify(r)).join('\n')}\n` : '');
  } catch (err) {
    writeWarning = `向量缓存写入失败（本次仍用内存向量）：${String(err?.message ?? err)}`;
    warnings.push(writeWarning);
  }
  const vectors = new Map();
  for (const rec of records) vectors.set(rec.key, rec.vec);
  return {
    archiveRoot,
    indexPath,
    vectors,
    records,
    embedded,
    cached,
    skipped,
    failed,
    warnings,
    corruptBefore: cache.corrupt,
  };
}
