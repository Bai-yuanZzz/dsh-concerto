// lib/memory-blocks-read.js — 记忆块读侧（#293）：archive/index.jsonl + blocks/** 的装载与召回接线。
// 只做 IO 与参数归一；分块/召回/预算的规则全在 memory-blocks.js，不在这儿复制。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { recall, Budget, resolveArchiveRoot, isWithin, MAX_RECALL_BYTES } from './memory-blocks.js';

const BLOCK_REL_RE = /^blocks\/.+\/[^/]+\.jsonl$/;

// #294 R1 触发表：只记「本会话是否已召回过记忆」的布尔，进程内不落盘、不读自由文本。
const recalledSessions = new Set();
export function markSessionRecalled(key) {
  if (key !== undefined && key !== null && String(key).trim()) recalledSessions.add(String(key));
}
export function sessionWasRecalled(key) {
  return key !== undefined && key !== null && recalledSessions.has(String(key));
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function corrupt(message) {
  return fail('INDEX_CORRUPT', message);
}

// 块文件路径钉死在 <archiveRoot>/blocks 内：index 行的 path 与 block id 都不可信。
function resolveBlockFile(archiveRoot, entry, idx) {
  const rel = typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : null;
  if (!rel) throw corrupt(`index.jsonl 第 ${idx} 行缺 path`);
  const norm = rel.replace(/\\/g, '/');
  if (!BLOCK_REL_RE.test(norm) || norm.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    throw fail('BLOCK_PATH_ESCAPE', `索引第 ${idx} 行的块路径越界：${rel}`);
  }
  const abs = path.resolve(archiveRoot, norm);
  const blocksRoot = path.resolve(archiveRoot, 'blocks') + path.sep;
  if (!isWithin(blocksRoot, abs)) throw fail('BLOCK_PATH_ESCAPE', `索引第 ${idx} 行的块路径越界：${rel}`);
  return { rel: norm, abs };
}

/**
 * 读 archive/index.jsonl 与其指向的块文件。
 * - index.jsonl 不存在 → null（调用方据此回落旧 L0 线性扫）。
 * - 坏 JSON 行 / 非对象行 / 缺 block 或 path → INDEX_CORRUPT。
 * - 块路径越界 → BLOCK_PATH_ESCAPE；块文件缺失/坏行 → INDEX_CORRUPT（不跳过、不静默少块）。
 * - index 声明了 count/bytes/sha256 时与刚读出的块内容比对，对不上 → INDEX_CORRUPT（索引过期或块被改写）。
 */
export function loadArchive(root = '.') {
  const archiveRoot = resolveArchiveRoot(root);
  const indexPath = path.join(archiveRoot, 'index.jsonl');
  let text;
  try {
    text = fs.readFileSync(indexPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  const index = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(raw);
    } catch {
      throw corrupt(`index.jsonl 第 ${i + 1} 行 JSON 解析失败`);
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.block !== 'string' || !entry.block) {
      throw corrupt(`index.jsonl 第 ${i + 1} 行缺 block 字段`);
    }
    index.push(entry);
  }
  const blocks = [];
  for (let i = 0; i < index.length; i += 1) {
    const entry = index[i];
    const { abs } = resolveBlockFile(archiveRoot, entry, i + 1);
    let body;
    try {
      body = fs.readFileSync(abs, 'utf8');
    } catch (err) {
      throw corrupt(`块 ${entry.block} 不可读：${err?.code ?? err?.message}`);
    }
    const rows = [];
    const blines = body.split(/\r?\n/);
    for (let j = 0; j < blines.length; j += 1) {
      const raw = blines[j];
      if (!raw.trim()) continue;
      let row;
      try {
        row = JSON.parse(raw);
      } catch {
        throw corrupt(`块 ${entry.block} 第 ${j + 1} 行 JSON 解析失败`);
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw corrupt(`块 ${entry.block} 第 ${j + 1} 行不是对象`);
      rows.push(row);
    }
    if (entry.count !== undefined && Number(entry.count) !== rows.length) {
      throw corrupt(`块 ${entry.block} 行数 ${rows.length} 与索引 count ${entry.count} 不一致`);
    }
    if (entry.bytes !== undefined && Number(entry.bytes) !== Buffer.byteLength(body, 'utf8')) {
      throw corrupt(`块 ${entry.block} 字节数 ${Buffer.byteLength(body, 'utf8')} 与索引 bytes ${entry.bytes} 不一致`);
    }
    if (typeof entry.sha256 === 'string' && entry.sha256) {
      const digest = createHash('sha256').update(body, 'utf8').digest('hex');
      if (digest !== entry.sha256) throw corrupt(`块 ${entry.block} sha256 与索引不一致（索引过期或块文件被改写）`);
    }
    blocks.push({ block: entry.block, path: abs, rows });
  }
  return { archiveRoot, indexPath, index, blocks };
}

/**
 * 块索引召回（I4/I5 出口仍是 memory-blocks.recall）。
 * 没有 archive/index.jsonl 时返回 null，由调用方显式回落旧 queryEvents（layer L0）。
 * query 认：q/text、issue、sid、since、until、layer、hops、expand、full、surface、limit。
 * 不认：repos（非空时降级为全仓库召回并在 warnings 里说明）；非法 since/until 丢弃并说明。
 */
export function queryMemoryBlocks(root, query = {}, opts = {}) {
  const loaded = loadArchive(root);
  if (!loaded) return null;
  const q = typeof query === 'string' ? { q: query } : { ...(query || {}) };
  const warnings = [];
  for (const k of ['since', 'until']) {
    if (q[k] === undefined || q[k] === null || q[k] === '') continue;
    if (Number.isNaN(Date.parse(String(q[k])))) {
      warnings.push(`参数 ${k} 不是合法时间（${q[k]}），已忽略，不按 ${k} 过滤`);
      delete q[k];
    }
  }
  const repos = Array.isArray(opts.repos) ? opts.repos.filter(Boolean) : [];
  if (repos.length) warnings.push(`块召回不支持 repos 过滤（给了 ${repos.join(',')}），已按全仓库召回`);
  const rows = opts.rows ?? q.limit;
  const budget = new Budget({
    rows: rows === undefined || rows === null ? undefined : rows,
    bytes: opts.bytes ?? MAX_RECALL_BYTES,
    hops: opts.hops ?? q.hops,
  });
  const out = recall(q, { index: loaded.index, blocks: loaded.blocks, budget });
  Object.defineProperty(out, 'warnings', { value: warnings, enumerable: false });
  return out;
}
