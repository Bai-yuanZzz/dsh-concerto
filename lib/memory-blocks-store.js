/**
 * concerto / memory-blocks-store —— 记忆块写侧持久化（#292，I1/I2/I6）。
 *
 * 把宿主会话事件（seq/ts/type... 的 jsonl）经 memory-blocks 的 project() 投影后落盘：
 *   <archive>/blocks/<scope>/<period>[-n].jsonl   块行：project().blocks[].rows，每行一个 JSON，尾换行收尾
 *   <archive>/index.jsonl                         索引行：project().index 各项，每行一个 JSON
 *   <archive>/terms/index.json                    terms 倒排派生文件（可删可重建）
 * <archive> 一律来自 resolveArchiveRoot()（I6，写侧在副本、读侧 root 在主仓同根）。
 *
 * 写侧不读宿主日志的解析细节之外的任何正文；块/索引/terms 只含结构化列与指针（I1）。
 * 所有覆盖写走全仓唯一原子原语 writeFileAtomic（tmp → rename → 读回校验）。
 * 同步入口：
 *   node lib/memory-blocks-store.js --sync <logPath> [--root <root>]   宿主会话日志 → 投影落盘
 *   node lib/memory-blocks-store.js --rebuild [root]                   只凭块文件重建 index/terms
 *   node lib/memory-blocks-store.js                                    demo() 自检
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { project, buildTerms, resolveArchiveRoot } from './memory-blocks.js';
import { writeFileAtomic } from './fs-lock.js';

const ARCHIVE_SUFFIX = /\/\.Concerto\/memory\/archive$/i;

/** 根一律交给 resolveArchiveRoot；也容忍调用方直接传已解析的 archive 路径。 */
function archiveRootOf(input) {
  if (typeof input === 'string' && input.trim()) {
    const norm = input.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (ARCHIVE_SUFFIX.test(norm)) {
      return resolveArchiveRoot({ cwd: norm.replace(ARCHIVE_SUFFIX, '') || '/' });
    }
  }
  return resolveArchiveRoot(input ?? '.');
}

function prepareEvents(events, logPath) {
  const list = Array.isArray(events) ? events : [];
  if (!logPath) return list;
  return list.map((ev) => {
    if (!ev || typeof ev !== 'object') return ev;
    if (ev.logPath || ev.refs?.logPath) return ev;
    return { ...ev, logPath: String(logPath) };
  });
}

function jsonlPayload(items) {
  const list = Array.isArray(items) ? items : [];
  return list.length ? `${list.map((x) => JSON.stringify(x)).join('\n')}\n` : '';
}

/** terms 是派生数据：键排序 + 条目排序，保证任意重建顺序下字节一致。 */
function canonicalTerms(terms) {
  const src = terms && typeof terms === 'object' ? terms : {};
  const out = {};
  for (const key of Object.keys(src).sort()) {
    const entries = Array.isArray(src[key]) ? src[key].slice() : [];
    entries.sort((a, b) => String(a?.block ?? '').localeCompare(String(b?.block ?? ''))
      || (Number(a?.line) || 0) - (Number(b?.line) || 0)
      || String(a?.seq ?? '').localeCompare(String(b?.seq ?? '')));
    out[key] = entries;
  }
  return `${JSON.stringify(out)}\n`;
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) walkFiles(file, out);
    else out.push(file);
  }
  return out;
}

function removeStaleBlocks(blocksDir, keep) {
  for (const file of walkFiles(blocksDir)) {
    if (!file.endsWith('.jsonl')) continue;
    if (!keep.has(path.resolve(file))) rmSync(file, { force: true });
  }
}

/**
 * 写侧投影入口：events → project() → 块文件 + index.jsonl + terms/index.json。
 * - 同输入重复运行逐字节相同（覆盖写，不追加重复行）；旧投影里已不存在的块文件会被清掉。
 * - opts.logPath 作为缺省日志路径注入（事件自带 logPath 时不覆盖），由 project() 统一绝对化。
 */
export function writeProjection(root, events, opts = {}) {
  const archiveRoot = archiveRootOf(root);
  const p = project(prepareEvents(events, opts.logPath));
  const indexPath = path.join(archiveRoot, 'index.jsonl');
  const termsPath = path.join(archiveRoot, 'terms', 'index.json');
  const written = [];
  const keep = new Set();
  for (const b of p.blocks) {
    const file = path.join(archiveRoot, b.path);
    writeFileAtomic(file, jsonlPayload(b.rows));
    written.push({ block: b.block, path: b.path, bytes: b.bytes, sha256: b.sha256 });
    keep.add(path.resolve(file));
  }
  writeFileAtomic(indexPath, jsonlPayload(p.index));
  writeFileAtomic(termsPath, canonicalTerms(p.terms));
  removeStaleBlocks(path.join(archiveRoot, 'blocks'), keep);
  return {
    root: archiveRoot,
    blocks: p.blocks,
    index: p.index,
    terms: p.terms,
    files: { index: indexPath, terms: termsPath, blocks: written.map((x) => x.path) },
  };
}

function scopeKindOf(scope) {
  if (scope.startsWith('i-')) return 'issue';
  if (scope.startsWith('s-')) return 'session';
  return 'workspace';
}

const uniq = (list) => [...new Set(list.filter((x) => x !== '' && x !== undefined && x !== null))];

function blockIdOf(rel) {
  const m = /^blocks\/(.+)\/([^/]+)\.jsonl$/.exec(rel);
  return m ? `${m[1]}:${m[2]}` : rel;
}

/** 从块行重建一条 index 项；unknownTypeCount/hintSkipped/carry* 保留旧索引值（块行里没有）。 */
function entryFromRows(rel, rows, prev) {
  const m = /^blocks\/(.+)\/([^/]+)\.jsonl$/.exec(rel);
  if (!m) return null;
  const scope = m[1];
  const name = m[2];
  const block = `${scope}:${name}`;
  let from = '';
  let to = '';
  let seqFrom = null;
  let seqTo = null;
  let l1Count = 0;
  let l2Count = 0;
  let l2Bytes = 0;
  let logPath = '';
  const types = {};
  const issues = [];
  const sids = [];
  const lines = [];
  for (const r of rows) {
    const cols = r.columns ?? {};
    if (!from || (r.ts && r.ts < from)) from = r.ts || from;
    if (!to || (r.ts && r.ts > to)) to = r.ts || to;
    const seqNum = r.seq === null || r.seq === undefined || r.seq === '' ? NaN : Number(r.seq);
    if (Number.isFinite(seqNum)) {
      seqFrom = seqFrom === null ? seqNum : Math.min(seqFrom, seqNum);
      seqTo = seqTo === null ? seqNum : Math.max(seqTo, seqNum);
    }
    if (r.layer === 'L1') l1Count += 1;
    else { l2Count += 1; l2Bytes += Number(r.len) || 0; }
    const t = String(r.type ?? '').split('/')[0] || String(r.type ?? '');
    types[t] = (types[t] || 0) + 1;
    if (cols.issue) issues.push(cols.issue);
    if (cols.sid) sids.push(cols.sid);
    if (!logPath && r.refs?.logPath) logPath = r.refs.logPath;
    lines.push(JSON.stringify(r));
  }
  const payload = lines.length ? `${lines.join('\n')}\n` : '';
  const entry = {
    v: 1,
    block,
    scope: scopeKindOf(scope),
    key: scope === 'ws' ? '' : scope.slice(2),
    from,
    to,
    issues: uniq(issues).sort(),
    sids: uniq(sids).sort(),
    types: Object.fromEntries(Object.entries(types).sort(([a], [c]) => a.localeCompare(c))),
    count: rows.length,
    bytes: Buffer.byteLength(payload, 'utf8'),
    l1Count,
    l2Count,
    l2Bytes,
    unknownTypeCount: Number(prev?.unknownTypeCount) || 0,
    hintSkipped: Number(prev?.hintSkipped) || 0,
    sha256: createHash('sha256').update(payload, 'utf8').digest('hex'),
    logPath,
    path: rel,
  };
  if (seqFrom !== null) entry.seqFrom = seqFrom;
  if (seqTo !== null) entry.seqTo = seqTo;
  entry.carryIn = Array.isArray(prev?.carryIn) ? prev.carryIn : [];
  entry.carryOut = Array.isArray(prev?.carryOut) ? prev.carryOut : [];
  return entry;
}

function readIndexEntries(file) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function readBlockRows(file) {
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    rows.push(JSON.parse(line));
  }
  return rows;
}

/**
 * 重建入口（I2）：只凭 archive/blocks/** 下的块文件重算 index.jsonl 与 terms/index.json。
 * - 块行里没有的信息（unknownTypeCount/hintSkipped/carryIn/carryOut）从现有 index.jsonl 保留，
 *   索引已被删时回落 0/空；index 项顺序优先沿用旧索引，缺索引时按 (seqFrom, seqTo, block) 排序。
 * - 产物与 writeProjection 同输入写出的字节一致（terms 已做键/条目规范化）。
 */
export function rebuild(root) {
  const archiveRoot = archiveRootOf(root);
  const blocksDir = path.join(archiveRoot, 'blocks');
  const oldEntries = readIndexEntries(path.join(archiveRoot, 'index.jsonl'));
  const oldById = new Map(oldEntries.map((x) => [x.block, x]));
  const oldRank = new Map(oldEntries.map((x, i) => [x.block, i]));
  const items = walkFiles(blocksDir).filter((f) => f.endsWith('.jsonl')).map((file) => {
    const rel = path.relative(archiveRoot, file).replace(/\\/g, '/');
    return { rel, rows: readBlockRows(file) };
  });
  const entries = items.map((item) => entryFromRows(item.rel, item.rows, oldById.get(blockIdOf(item.rel)))).filter(Boolean);
  const canonical = (a, b) => ((a.seqFrom ?? Number.MAX_SAFE_INTEGER) - (b.seqFrom ?? Number.MAX_SAFE_INTEGER))
    || ((a.seqTo ?? Number.MAX_SAFE_INTEGER) - (b.seqTo ?? Number.MAX_SAFE_INTEGER))
    || String(a.block).localeCompare(String(b.block));
  entries.sort((a, b) => {
    const ra = oldRank.has(a.block) ? oldRank.get(a.block) : Number.MAX_SAFE_INTEGER;
    const rb = oldRank.has(b.block) ? oldRank.get(b.block) : Number.MAX_SAFE_INTEGER;
    return ra !== rb ? ra - rb : canonical(a, b);
  });
  writeFileAtomic(path.join(archiveRoot, 'index.jsonl'), jsonlPayload(entries));
  const blocks = items.map((item) => ({ block: blockIdOf(item.rel), rows: item.rows }));
  writeFileAtomic(path.join(archiveRoot, 'terms', 'index.json'), canonicalTerms(buildTerms(blocks)));
  return { root: archiveRoot, index: entries };
}

function decompressZstd(buf, file) {
  if (typeof zlib.zstdDecompressSync === 'function') {
    try { return zlib.zstdDecompressSync(buf); } catch { /* 多帧或旧版走 CLI 兜底 */ }
  }
  const res = spawnSync('zstd', ['-d', '-c', file], { maxBuffer: 256 * 1024 * 1024 });
  if (res.error) {
    const e = new Error(`zstd decompress failed: ${res.error.message}`);
    e.cause = res.error;
    throw e;
  }
  if (res.status !== 0) throw new Error(`zstd decompress failed (${res.status}): ${String(res.stderr ?? '').trim()}`);
  return res.stdout;
}

/** 读宿主会话日志（明文 .jsonl 或 .zstd/.zst 解压），坏行/半行跳过。 */
export function readSessionLog(logPath) {
  const abs = path.resolve(String(logPath));
  let buf = readFileSync(abs);
  if (/\.(zstd|zst)$/i.test(abs)) buf = decompressZstd(buf, abs);
  const events = [];
  for (const line of buf.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev === 'object' && !Array.isArray(ev)) events.push(ev);
    } catch { /* 半行/截断行：跳过 */ }
  }
  return events;
}

function snapshot(root) {
  const out = {};
  for (const file of walkFiles(root)) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
    out[rel] = readFileSync(file, 'utf8');
  }
  return out;
}

function sameSnapshot(a, b) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  return ka.every((k) => a[k] === b[k]);
}

/** 自检：node lib/memory-blocks-store.js（跑在真实临时目录，失败即 throw）。 */
export function demo() {
  const assert = (cond, label) => { if (!cond) throw new Error(`memory-blocks-store self-check failed: ${label}`); };
  const base = mkdtempSync(path.join(tmpdir(), 'cs-mem-store-'));
  try {
    const main = base;
    const wt = path.join(main, '.Concerto', 'worktrees', 'issue-292');
    const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
    const secret = '机密正文_不落盘_5b7c';
    const events = [
      { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '292', sid: 's-1', terms: ['alpha'], data: { message: { content: [{ type: 'text', text: secret }] } } },
      { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'assistant/message', issue: '292', sid: 's-1', data: { message: { content: [{ type: 'text', text: secret }, { type: 'tool-call', id: 'call_1', name: 'pwsh', arguments: '{}' }] } } },
      { seq: 3, ts: '2026-12-15T10:00:02.000Z', type: 'tool/result', issue: '292', sid: 's-1', turn: 1, step: 1, callId: 'call_1', tool: 'pwsh', len: 42, terms: ['alpha'] },
    ];
    const res = writeProjection({ cwd: wt, root: main }, events, { logPath: log });
    assert(res.root === resolveArchiveRoot({ cwd: wt }), 'I6 root via resolveArchiveRoot');
    const first = snapshot(res.root);
    writeProjection({ cwd: wt, root: main }, events, { logPath: log });
    assert(sameSnapshot(first, snapshot(res.root)), 'idempotent byte-identical write');
    assert(!Object.values(first).some((text) => text.includes(secret)), 'I1 block/index/terms contain no body');
    for (const entry of res.index) {
      assert(entry.logPath.startsWith('/') || /^[A-Za-z]:\//.test(entry.logPath), 'I6 logPath absolute');
      assert(entry.sha256.length === 64, 'sha256 present');
    }
    rmSync(path.join(res.root, 'index.jsonl'), { force: true });
    rmSync(path.join(res.root, 'terms', 'index.json'), { force: true });
    rebuild(res.root);
    assert(sameSnapshot(first, snapshot(res.root)), 'I2 rebuild byte-identical after index+terms removed');
    return 'OK (I1/I2/I6)';
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--rebuild') { flags.rebuild = true; continue; }
    if (a === '--sync') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags.sync = next; i += 1; }
      else flags.sync = true;
      continue;
    }
    if (a === '--root') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags.root = next; i += 1; }
      continue;
    }
    if (a.startsWith('--')) { flags[a.slice(2)] = true; continue; }
    rest.push(a);
  }
  return { flags, rest };
}

export function main(argv = process.argv.slice(2)) {
  const { flags, rest } = parseArgs(argv);
  if (flags.sync) {
    const logArg = typeof flags.sync === 'string' ? flags.sync : rest.shift();
    if (!logArg) throw new Error('usage: node lib/memory-blocks-store.js --sync <logPath> [--root <root>]');
    const absLog = path.resolve(logArg);
    const events = readSessionLog(absLog);
    const res = writeProjection(flags.root || rest[0] || '.', events, { logPath: absLog });
    console.log(`memory-blocks-store: sync ${events.length} events -> ${res.root} (${res.index.length} blocks)`);
    return res;
  }
  if (flags.rebuild) {
    const res = rebuild(flags.root || rest[0] || '.');
    console.log(`memory-blocks-store: rebuild -> ${res.root} (${res.index.length} blocks)`);
    return res;
  }
  const msg = demo();
  console.log(`memory-blocks-store: ${msg}`);
  return msg;
}

export { demo as selfCheck };

if (process.argv[1] && path.normalize(process.argv[1]).endsWith('memory-blocks-store.js')) {
  try {
    main();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
