// lib/memory-blocks-read.js — 记忆块读侧（#293）：archive/index.jsonl + blocks/** 的装载与召回接线。
// 只做 IO 与参数归一；分块/召回/预算的规则全在 memory-blocks.js，不在这儿复制。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { recall, Budget, resolveArchiveRoot, isWithin, eventSurfaces, MAX_RECALL_BYTES, MAX_INLINE_BYTES } from './memory-blocks.js';
import { readSessionLogLines, writeProjection, readLogWatermark, readLogWatermarks } from './memory-blocks-store.js';
import { isSafeSessionId } from './session-classify.js';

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

// 正向准入：只有这些业务事件默认回取原文；其余（request/header、system/message、plugin:*、session 等
// 宿主骨架/未知类型）一律按元数据 withheld，显式 meta:true 才回取（对齐设计稿风险 #2 的正向准入）。
const CONTENT_EVENT_TYPES = new Set([
  'user/message', 'assistant/message', 'tool/call', 'tool/result', 'agent/inbox/spliced',
]);

function byteKey(p) {
  const s = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s;
}

function isAbsoluteLog(p) {
  const s = String(p ?? '').replace(/\\/g, '/');
  return s.startsWith('/') || /^[A-Za-z]:\//.test(s);
}

/** 按 UTF-8 字节切一段，起点/终点不落在多字节码点中间。 */
function sliceUtf8(buf, start, maxBytes) {
  let s = Math.min(Math.max(0, Number(start) || 0), buf.length);
  while (s < buf.length && (buf[s] & 0xc0) === 0x80) s += 1;
  let e = Math.min(buf.length, s + Math.max(0, Number(maxBytes) || 0));
  while (e > s && e < buf.length && (buf[e] & 0xc0) === 0x80) e -= 1;
  return { text: buf.subarray(s, e).toString('utf8'), nextOffset: e, start: s };
}

/**
 * #318 按 seq 回取宿主原文：只走 archive 索引里已登记的绝对 logPath，不接受调用方传路径。
 * - 块行给出 seq 的 layer/surface/sourceEventSeqs/logPath；默认 surface=current。
 * - 多份登记日志同 seq 命中（宿主的 seq 是会话内编号，各会话都从 1 起）→ SEQ_AMBIGUOUS，不静默取第一条。
 * - 原文返回宿主日志原始 JSONL 行（readSessionLogLines），不返回归一化后的改写事件。
 * - 可传 q.logPath / opts.logPath 收窄到一份登记日志（必须是索引里已登记的绝对路径，否则 LOG_PATH_UNREGISTERED）：
 *   块行与索引条目两处都按它精确筛选，避免多会话同 seq 误取别的会话。
 * - 面位：显式 surface 字段优先；真实日志按 surfaceOp:{op:'replace',startSeq,endSeq} 推导（替换目标 shadowed，
 *   保留可取原文；current 请求命中被替换 seq → SEQ_REPLACED，shadowed 请求 → 返回原文）。
 * - 正向准入：user/message、assistant/message、tool/call、tool/result、agent/inbox/spliced 默认回原文；
 *   其余类型（request/header、system/message、plugin:*、session 等宿主骨架/未知类型）默认只给指针，显式 {meta:true} 才回取。
 * - 预算穿过同一个 Budget：单次总字节 ≤ MAX_RECALL_BYTES=32768；非 full 默认只取 ≤ MAX_INLINE_BYTES=4096；
 *   超限 truncated:'TRUNCATED' + nextOffset + remainingSeq（按 offset 续取）。
 * - 失败分别给：SEQ_INVALID / INDEX_MISSING / ARCHIVE_UNREADABLE / SEQ_NOT_FOUND / SEQ_REPLACED /
 *   SEQ_AMBIGUOUS / LOG_PATH_UNREGISTERED / LOG_UNREADABLE / EVENT_NOT_IN_LOG，不伪造内容。
 */
export function readEventBySeq(root, query = {}, opts = {}) {
  const q = query && typeof query === 'object' ? query : {};
  const seqRaw = q.seq ?? opts.seq;
  const seq = Number(seqRaw);
  const surface = String(q.surface ?? opts.surface ?? 'current').trim() || 'current';
  const sid = String(q.sid ?? opts.sid ?? '').trim();
  const failOut = (code, message, extra = {}) => ({
    ok: false, code, message, seq: Number.isFinite(seq) ? seq : seqRaw, layer: 'L0', surface, ...extra,
  });
  if (seqRaw === undefined || seqRaw === null || seqRaw === '' || !Number.isFinite(seq)) {
    return failOut('SEQ_INVALID', `seq 必须是数字（收到 ${String(seqRaw)}）`);
  }
  if (sid && !isSafeSessionId(sid)) {
    return failOut('SID_INVALID', `sid 非法（仅接受单一路径段，拒绝分隔符/.. /绝对路径）：${sid}`);
  }
  let loaded;
  try {
    loaded = loadArchive(root);
  } catch (err) {
    return failOut('ARCHIVE_UNREADABLE', `档案索引读不出（${err?.code ?? err?.message}），无法回取原文；不伪造内容`, {
      degraded: 'L0 only', warning: `档案索引读不出：${err?.message ?? err}`,
    });
  }
  if (!loaded) return failOut('INDEX_MISSING', 'archive/index.jsonl 不存在（尚未投影），无法按 seq 回取原文', { degraded: 'L0 only' });

  const wantLogPath = String(q.logPath ?? opts.logPath ?? '').trim();
  const wantKey = wantLogPath ? byteKey(wantLogPath) : '';
  // 已登记日志 = index 里的块条目 ∪ 水位里带 path 的日志（含仅元数据、无块条目的日志）。
  const watermarks = readLogWatermarks(loaded.archiveRoot);
  const knownLogKeys = new Set([
    ...loaded.index.map((e) => byteKey(e.logPath)),
    ...watermarks.map((wm) => byteKey(wm.path)),
  ]);
  if (wantLogPath && (!isAbsoluteLog(wantLogPath) || !knownLogKeys.has(wantKey))) {
    return failOut('LOG_PATH_UNREGISTERED', `logPath 未在档案索引登记或不是绝对路径，拒绝回取：${wantLogPath}`);
  }
  const scopedIndex = wantKey ? loaded.index.filter((e) => byteKey(e.logPath) === wantKey) : loaded.index;
  // 目录兜底把 headerless 日志的 sid 记成目录名 session-<sid>；显式 sid 与按目录兜底的归档值按路径对齐（仅含 logPath 的日志）。
  const dirAliasOf = (p) => (sid && p && path.basename(path.dirname(String(p))) === `session-${sid}` ? `session-${sid}` : '');
  const sidMatches = (v, p) => !sid || String(v ?? '') === sid
    || (!!dirAliasOf(p) && String(v ?? '') === dirAliasOf(p));

  const rows = [];
  for (const b of loaded.blocks) {
    for (const row of b.rows) {
      if (Number(row.seq) !== seq) continue;
      if (wantKey && byteKey(row.refs?.logPath) !== wantKey) continue;
      if (!sidMatches(row.columns?.sid, row.refs?.logPath)) continue;
      rows.push(row);
    }
  }
  const rowSurface = (r) => String(r.columns?.surface ?? r.refs?.surface ?? 'current');
  const surfaceRows = rows.filter((r) => rowSurface(r) === surface);
  const distinctLogs = [...new Set(surfaceRows.map((r) => byteKey(r.refs?.logPath)))];
  if (surfaceRows.length > 1 && distinctLogs.length > 1) {
    const candidateSids = [...new Set(surfaceRows.map((r) => String(r.columns?.sid ?? '')).filter(Boolean))];
    return failOut('SEQ_AMBIGUOUS', `seq ${seq} 在 surface=${surface} 下命中 ${distinctLogs.length} 份登记日志（各会话 seq 各自编号），请带 sid 或 logPath 收窄（候选 sid：${candidateSids.join(', ') || '未知'}）`, {
      layer: surfaceRows[0].layer ?? 'L0',
      candidateSids,
    });
  }
  const hitRow = surfaceRows[0] ?? null;
  if (!hitRow && rows.length) {
    const surfaces = [...new Set(rows.map(rowSurface))];
    return failOut('SEQ_REPLACED', `seq ${seq} 在 surface=${surface} 下不可见：索引中该 seq 位于 ${surfaces.join('/')}（被替换/阴影面）`, {
      layer: rows[0].layer ?? 'L0',
      surfaces,
      sourceEventSeqs: [...new Set(rows.flatMap((r) => (Array.isArray(r.refs?.sourceEventSeqs) ? r.refs.sourceEventSeqs : [])))],
    });
  }

  let logPath = hitRow?.refs?.logPath ?? '';
  let sidOut = String(hitRow?.columns?.sid ?? '').trim();
  let candidateSids = [];
  if (!hitRow) {
    // 元数据/白名单外事件不在块行里：只借索引条目登记的 logPath，不认任意路径。
    // 每份日志的完整 seq 范围（含块行白名单排除的元数据事件）来自投影水位；无水位的老归档保守保留为候选，
    // 交给真实日志核验 —— 不能拿「块行 seq 上界」直接断言尾部元数据不存在（块行上界只覆盖块行）。
    const candidates = new Map();
    const addCandidate = (p, sids) => {
      if (!p) return;
      const key = byteKey(p);
      const cur = candidates.get(key) ?? { logPath: p, sids: new Set() };
      for (const s of (Array.isArray(sids) ? sids : [])) if (s) cur.sids.add(String(s));
      candidates.set(key, cur);
    };
    for (const e of scopedIndex) {
      addCandidate(String(e.logPath ?? ''), Array.isArray(e.sids) ? e.sids : []);
    }
    // 仅含元数据（无 admitted 块行）的日志不在 index 里：从水位登记补齐候选。
    for (const wm of watermarks) {
      if (wantKey && byteKey(wm.path) !== wantKey) continue;
      if (scopedIndex.some((e) => byteKey(e.logPath) === byteKey(wm.path))) continue;
      if (!Number.isFinite(Number(wm.seqMin)) || !Number.isFinite(Number(wm.seqMax))) continue;
      addCandidate(wm.path, Array.isArray(wm.sids) ? wm.sids : []);
    }
    const matching = [];
    for (const cand of candidates.values()) {
      const candAlias = dirAliasOf(cand.logPath);
      if (sid && !cand.sids.has(sid) && !(candAlias && cand.sids.has(candAlias))) continue;
      if (!sid) {
        const wm = readLogWatermark(loaded.archiveRoot, cand.logPath);
        if (wm && Number.isFinite(Number(wm.seqMin)) && Number.isFinite(Number(wm.seqMax))
          && (seq < Number(wm.seqMin) || seq > Number(wm.seqMax))) continue;
      }
      matching.push(cand);
    }
    if (!matching.length) {
      return failOut('SEQ_NOT_FOUND', `seq ${seq} 不在档案索引里（未命中任何块行/索引条目，或超出已登记日志的 seq 范围）`);
    }
    if (matching.length > 1) {
      const sids = [...new Set(matching.flatMap((c) => [...c.sids]))];
      return failOut('SEQ_AMBIGUOUS', `seq ${seq} 可对应 ${matching.length} 份登记日志，请带 sid 或 logPath 收窄（候选 sid：${sids.join(', ') || '未知'}；不接受任意路径回取）`, {
        candidateSids: sids,
      });
    }
    logPath = matching[0].logPath;
    candidateSids = [...matching[0].sids];
  }

  // 命中块行的日志必须由 index 条目登记（条目被篡改不因水位仍留旧路径而放行）；
  // 仅元数据回退分支（!hitRow）才认水位里登记的日志。
  const registered = hitRow
    ? scopedIndex.some((e) => byteKey(e.logPath) === byteKey(logPath))
    : knownLogKeys.has(byteKey(logPath));
  if (!logPath || !isAbsoluteLog(logPath) || !registered) {
    return failOut('LOG_PATH_UNREGISTERED', `logPath 未在档案索引登记或不是绝对路径，拒绝回取：${String(logPath || '（空）')}`);
  }
  if (!sidOut) {
    const sids = candidateSids.length
      ? candidateSids
      : [...new Set([
        ...loaded.index
          .filter((e) => byteKey(e.logPath) === byteKey(logPath))
          .flatMap((e) => (Array.isArray(e.sids) ? e.sids : [])),
        ...watermarks
          .filter((wm) => byteKey(wm.path) === byteKey(logPath))
          .flatMap((wm) => (Array.isArray(wm.sids) ? wm.sids : [])),
      ].map(String).filter(Boolean))];
    if (sids.length === 1) sidOut = sids[0];
  }

  const pinnedDirAlias = dirAliasOf(logPath);
  if (pinnedDirAlias && sidOut === pinnedDirAlias) sidOut = sid;

  let rawLines;
  try {
    rawLines = readSessionLogLines(logPath);
  } catch (err) {
    return failOut('LOG_UNREADABLE', `登记日志读不出（${err?.code ?? err?.message}）：${logPath}`, {
      layer: hitRow?.layer ?? 'L0', degraded: 'L0 only',
    });
  }
  const parsedLines = rawLines.map((line) => {
    try {
      const parsed = JSON.parse(line);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch { return null; /* 半行/截断行：跳过 */ }
  });
  // 真实 DSH 日志用 surfaceOp:{op:'replace',startSeq,endSeq} 表达替换（事件本身没有 surface 字段）：
  // 按整份日志的 surface 顺序推导面位，被替换事件属于 shadowed，当前面不得再返回其原文。
  const surfaces = eventSurfaces(parsedLines);
  let ev = null;
  let evIndex = -1;
  let rawLine = '';
  let sidMismatch = '';
  for (let i = 0; i < rawLines.length; i += 1) {
    const parsed = parsedLines[i];
    if (!parsed || Number(parsed.seq) !== seq) continue;
    // 宿主原始行可缺 sid（sid 归属由日志/索引确定）；带显式 sid 时必须与请求 sid 一致。
    const evSid = parsed.sid === undefined || parsed.sid === null ? '' : String(parsed.sid);
    if (sid && evSid && evSid !== sid && !(pinnedDirAlias && evSid === pinnedDirAlias)) { sidMismatch = evSid; continue; }
    ev = parsed;
    evIndex = i;
    rawLine = rawLines[i];
    break;
  }
  if (!ev) {
    const message = sidMismatch
      ? `seq ${seq} 在登记日志 ${logPath} 中属于 sid=${sidMismatch}，与请求 sid=${sid} 不一致；不伪造内容`
      : `seq ${seq} 不在登记日志 ${logPath} 中（日志可能已截断或替换）；不伪造内容`;
    return failOut('EVENT_NOT_IN_LOG', message, {
      layer: hitRow?.layer ?? 'L0', ...(sidOut ? { sid: sidOut } : {}),
    });
  }
  if (!sidOut && ev.sid) sidOut = String(ev.sid);
  // 面位：显式 surface 字段（旧夹具）优先，否则取 eventSurfaces 推导值（真实日志 surfaceOp replace → shadowed；
  // 非 surface 事件缺省 log-only，surface 事件缺省 current）。请求面与事件面不一致时不返回原文：
  // current 请求命中被替换或 log-only 的 seq 报 SEQ_REPLACED，显式 surface 才有机会取原文。
  const evSurface = (evIndex >= 0 && surfaces[evIndex]) || 'current';
  if (evSurface !== surface) {
    return failOut('SEQ_REPLACED', `seq ${seq} 在 surface=${surface} 下不可见：宿主事件位于 surface=${evSurface}`);
  }

  const type = String(ev.type ?? '');
  const meta = !CONTENT_EVENT_TYPES.has(type);
  // q 优先、opts 兜底：与 seq/sid/logPath/offset 一致，直接 API 传 opts.meta/opts.full 同样生效。
  const wantMeta = (q.meta ?? opts.meta) === true;
  const wantFull = (q.full ?? opts.full) === true;
  const textAll = rawLine;
  const buf = Buffer.from(textAll, 'utf8');
  const totalBytes = buf.length;
  const rowLayer = hitRow?.layer ?? 'L0';
  const srcSeqs = Array.isArray(hitRow?.refs?.sourceEventSeqs) && hitRow.refs.sourceEventSeqs.length
    ? hitRow.refs.sourceEventSeqs : undefined;

  if (meta && !wantMeta) {
    return {
      ok: true, seq, surface, sid: sidOut, layer: rowLayer, type, meta: true, withheld: 'meta',
      offset: 0, totalBytes,
      pointer: { seq, type, len: totalBytes },
      ...(srcSeqs ? { sourceEventSeqs: srcSeqs } : {}),
      note: '仅业务事件默认回原文；元数据/骨架/未知类型（request/header、system/message、plugin:*、session 等）默认只给指针；显式 meta:true 才回取原文',
    };
  }

  const budget = new Budget({ bytes: opts.bytes ?? q.bytes ?? MAX_RECALL_BYTES, rows: 1 });
  const cap = budget.bytes;
  const start = Math.min(Math.max(0, Number(q.offset ?? opts.offset ?? 0) || 0), totalBytes);
  const inlineCap = wantFull ? cap : Math.min(MAX_INLINE_BYTES, cap);
  const make = (limit) => {
    const sl = sliceUtf8(buf, start, limit);
    const truncated = sl.nextOffset < totalBytes;
    const out = {
      ok: true, seq, surface, sid: sidOut, layer: rowLayer, type, offset: sl.start, totalBytes, text: sl.text,
      ...(meta ? { meta: true } : {}),
      ...(srcSeqs ? { sourceEventSeqs: srcSeqs } : {}),
    };
    if (truncated) { out.truncated = 'TRUNCATED'; out.nextOffset = sl.nextOffset; out.remainingSeq = [seq]; }
    return out;
  };
  let limit = Math.max(0, Math.min(inlineCap, totalBytes - start));
  let out = make(limit);
  let size = Buffer.byteLength(JSON.stringify(out), 'utf8');
  while (size > cap && limit > 0) {
    limit = Math.max(0, limit - Math.max(1, size - cap));
    out = make(limit);
    size = Buffer.byteLength(JSON.stringify(out), 'utf8');
  }
  if (size > cap) {
    // 信封本身超预算：只回指针，不伪造内容。
    return {
      ok: true, seq, surface, sid: sidOut, layer: rowLayer, type, offset: start, totalBytes,
      truncated: 'TRUNCATED', nextOffset: start, remainingSeq: [seq], text: '', pointerOnly: true,
    };
  }
  budget.spend({ bytes: size, rows: 1 });
  return out;
}

/** 自检：node lib/memory-blocks-read.js（跑在真实临时目录，失败即 throw）。 */
export function demo() {
  const assert = (cond, label) => { if (!cond) throw new Error(`memory-blocks-read self-check failed: ${label}`); };
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-mem-read-'));
  try {
    const logDir = path.join(base, '.dsh', 'sessions', 'ws', 'session-s-demo');
    fs.mkdirSync(logDir, { recursive: true });
    const log = path.join(logDir, 'session.v4.jsonl');
    const events = [
      { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '318', sid: 's-demo', data: { message: { content: [{ type: 'text', text: '正文_demo' }] } } },
      { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'assistant/message', issue: '318', sid: 's-demo', data: { message: { content: [{ type: 'text', text: '答_demo' }] } } },
    ];
    fs.writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    writeProjection(base, events, { logPath: log });
    const r = readEventBySeq(base, { seq: 1 });
    assert(r.ok === true && r.text === JSON.stringify(events[0]), 'seq 回取原文逐字一致');
    assert(r.layer === 'L1' && r.surface === 'current', 'layer/surface 显式');
    const nf = readEventBySeq(base, { seq: 99, sid: 's-none' });
    assert(nf.ok === false && nf.code === 'SEQ_NOT_FOUND', '不存在的 seq 明确报错');
    return 'OK (seq read-back)';
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.normalize(process.argv[1]).endsWith('memory-blocks-read.js')) {
  try {
    console.log(`memory-blocks-read: ${demo()}`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
