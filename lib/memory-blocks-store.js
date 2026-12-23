/**
 * concerto / memory-blocks-store —— 记忆块写侧持久化（#292，I1/I2/I6）。
 *
 * 把宿主会话事件（seq/ts/type... 的 jsonl）经 memory-blocks 的 project() 投影后落盘：
 *   <archive>/blocks/<scope>/<period>[-n].jsonl      块行：project().blocks[].rows，每行一个 JSON，尾换行收尾
 *   <archive>/blocks/<scope>/<period>[-n].meta.json  旁注：块行里没有的索引字段（unknownTypeCount/hintSkipped/carryIn/carryOut）
 *   <archive>/index.jsonl                            索引行：project().index 各项，每行一个 JSON
 *   <archive>/terms/index.json                       terms 倒排派生文件（可删可重建）
 * <archive> 一律来自 resolveArchiveRoot()（I6，写侧在副本、读侧 root 在主仓同根）。
 *
 * 写侧不读宿主日志的解析细节之外的任何正文；块/索引/terms 只含结构化列与指针（I1）。
 * 所有覆盖写走全仓唯一原子原语 writeFileAtomic（tmp → rename → 读回校验）。
 * 宿主日志事件在适配层归一化：time（毫秒）→ ts ISO，缺 issue/sid 时补会话 sid（取 session 头的 id，退回目录名）。
 * 多份日志同步共享同一 archive：索引按 logPath 分片合并，只清同一 logPath 下已消失的旧块，互不抹掉；
 * 读-改-写整段由 fs-lock 的跨进程锁（archive/.archive.lock）保护；坏 index.jsonl 行/读错上抛、拒绝覆盖。
 * 不同 logPath 投到同一 scope×period 时不再冲突：后到者的块路径/块 id 追加 logPath 归属短哈希
 * （`blocks/<scope>/<name>~<hash>.jsonl` / `<scope>:<name>~<hash>`），两份各自落盘、rebuild 一致。
 * 同步入口：
 *   node lib/memory-blocks-store.js --sync <logPath> [--root <root>]   宿主会话日志 → 投影落盘
 *   node lib/memory-blocks-store.js --rebuild [root]                   只凭块文件（及旁注）重建 index/terms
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
import { project, buildTerms, resolveArchiveRoot, isWithin } from './memory-blocks.js';
import { withFileLock, writeFileAtomic } from './fs-lock.js';
import { findDshSessionLog, isSafeSessionId } from './session-classify.js';

const ARCHIVE_SUFFIX = /\/\.Concerto\/memory\/archive$/i;
const BLOCK_REL_RE = /^blocks\/.+\/[^/]+\.jsonl$/;
const ARCHIVE_LOCK = '.archive.lock';
/** 按 logPath 记的投影水位（源日志 size+mtimeMs + 完整 seq 范围 + 该日志产出的索引条目数 entries，0 = 仅元数据日志）。 */
const STATE_FILE = '.projection-state.json';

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

/**
 * logPath 先按 cwd resolve 成真实绝对路径：project() 对相对路径只补前导 `/`（纯函数不碰 cwd）。
 * `~/` 留给 project 按 homedir 展开。
 */
function resolveLogPath(p) {
  const s = String(p ?? '');
  if (!s) return '';
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) return s;
  return path.resolve(s).replace(/\\/g, '/');
}

function logKey(p) {
  const s = resolveLogPath(p).replace(/\/+$/, '');
  if (!s) return '';
  return process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s;
}

/**
 * 绝对 logPath 的归一比较键（#341）：拒绝相对路径，先 resolve + normalize（去尾斜杠，大小写按平台）。
 * 非绝对路径返回 ''，调用方据此拒绝（相对路径会按进程 cwd 解析成别的文件）。
 */
export function absoluteLogKey(p) {
  const s = String(p ?? '').replace(/\\/g, '/');
  if (!(s.startsWith('/') || /^[A-Za-z]:\//.test(s))) return '';
  const resolved = path.resolve(s).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

function readProjectionState(archiveRoot) {
  try {
    const raw = JSON.parse(readFileSync(path.join(archiveRoot, STATE_FILE), 'utf8'));
    if (raw && typeof raw === 'object' && raw.logs && typeof raw.logs === 'object' && !Array.isArray(raw.logs)) {
      return { v: 1, logs: { ...raw.logs } };
    }
  } catch { /* 缺失/坏 → 视为无水位：下次投影重写（纯派生状态，不碰块与 index） */ }
  return { v: 1, logs: {} };
}

/** 源日志此刻的 size+mtimeMs（取不到返回 null）。 */
function statWatermark(logPath) {
  try {
    const st = statSync(logPath);
    return Number.isFinite(st.size) && Number.isFinite(st.mtimeMs) ? { size: st.size, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** 每份日志事件集的完整 seq 范围与 sid 集（含被块行白名单排除的元数据事件，如 system/message）。 */
function seqRangesByLog(events) {
  const out = new Map();
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== 'object') continue;
    const seqNum = Number(ev.seq);
    if (!Number.isFinite(seqNum)) continue;
    const key = logKey(ev.logPath ?? ev.refs?.logPath ?? '');
    if (!key) continue;
    const r = out.get(key);
    if (!r) out.set(key, { seqMin: seqNum, seqMax: seqNum, sids: new Set() });
    else {
      if (seqNum < r.seqMin) r.seqMin = seqNum;
      if (seqNum > r.seqMax) r.seqMax = seqNum;
    }
    const sidVal = ev.sid ?? ev.columns?.sid ?? '';
    if (sidVal !== '' && sidVal !== undefined && sidVal !== null) out.get(key).sids.add(String(sidVal));
  }
  return out;
}

/**
 * 读某份已登记日志的投影水位（size/mtimeMs/seqMin/seqMax）；无记录返回 null。
 * rootOrArchive 接受 root(cwd) 或已解析的 archive 路径。
 */
export function readLogWatermark(rootOrArchive, logPath) {
  const archiveRoot = archiveRootOf(rootOrArchive);
  const key = logKey(logPath);
  if (!key) return null;
  const wm = readProjectionState(archiveRoot).logs[key];
  return wm && typeof wm === 'object' ? wm : null;
}

/** 列出全部带 path 的日志水位（含无块行、仅含元数据的已登记日志）。 */
export function readLogWatermarks(rootOrArchive) {
  const archiveRoot = archiveRootOf(rootOrArchive);
  const state = readProjectionState(archiveRoot);
  return Object.values(state.logs).filter((wm) => wm && typeof wm === 'object'
    && typeof wm.path === 'string' && wm.path);
}

/** 写回本批 ownLogs 的水位：其他日志条目保留，本批日志不存在则清掉其水位（不继承旧版本）。 */
function updateProjectionState(archiveRoot, ownLogs, prepared, opts, ownLog, entryCounts) {
  const state = readProjectionState(archiveRoot);
  const ranges = seqRangesByLog(prepared);
  const provided = opts.watermark && typeof opts.watermark === 'object' ? opts.watermark : null;
  for (const raw of ownLogs) {
    const lp = resolveLogPath(raw);
    const key = logKey(lp);
    if (!key) continue;
    const range = ranges.get(key);
    const wm = provided && ownLog && logKey(ownLog) === key
      ? { size: Number(provided.size), mtimeMs: Number(provided.mtimeMs) }
      : statWatermark(lp);
    // 没有源文件 stat（文件不存在/读不到）就无从对照版本：不记半截水位，直接清掉该 key。
    if (!wm || !Number.isFinite(wm.size) || !Number.isFinite(wm.mtimeMs)) { delete state.logs[key]; continue; }
    // entries = 本日志本次投影产出的索引条目数：0 表示仅元数据日志（index 可以为空），>0 表示有块内容，
    // 懒迁移据此区分「索引条目丢失/被清空」与「本来就没有块」。
    const next = { path: lp, size: wm.size, mtimeMs: wm.mtimeMs, entries: Math.max(0, Number(entryCounts?.get(key) ?? 0)) || 0 };
    if (range) {
      next.seqMin = range.seqMin;
      next.seqMax = range.seqMax;
      if (range.sids && range.sids.size) next.sids = [...range.sids].sort();
    }
    state.logs[key] = next;
  }
  writeFileAtomic(path.join(archiveRoot, STATE_FILE), `${JSON.stringify(state)}\n`);
}

/** 宿主 time 字段（毫秒/秒数字或可解析字符串）→ ISO 字符串；不可解析返回 ''。 */
function tsFromTime(t) {
  if (t === undefined || t === null || t === '') return '';
  let ms;
  if (typeof t === 'number') {
    if (!Number.isFinite(t)) return '';
    ms = t < 1e11 ? t * 1000 : t;
  } else {
    const s = String(t);
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      if (!Number.isFinite(n)) return '';
      ms = n < 1e11 ? n * 1000 : n;
    } else {
      ms = Date.parse(s);
    }
  }
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

/** 会话 id：优先 session 头的 id，退回日志所在目录名（<...>/<sid>/session.v4.jsonl*）。 */
function deriveSid(events, logPath) {
  for (const ev of Array.isArray(events) ? events : []) {
    if (ev && ev.type === 'session' && typeof ev.id === 'string' && ev.id) return ev.id;
  }
  const dir = path.basename(path.dirname(String(logPath ?? '')));
  return dir && dir !== 'sessions' && dir !== '.dsh' && dir !== '.' ? dir : '';
}

/** 宿主日志事件 → project() 入参约定：time→ts，缺 issue/sid/scope 时补会话 sid。 */
function normalizeHostEvent(ev, sid) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return ev;
  const patch = {};
  if (!ev.ts) {
    const ts = tsFromTime(ev.time);
    if (ts) patch.ts = ts;
  }
  if (sid && !ev.scope && !ev.issue && !ev.sid) patch.sid = sid;
  return Object.keys(patch).length ? { ...ev, ...patch } : ev;
}

function prepareEvents(events, logPath, explicitSid = '') {
  const list = Array.isArray(events) ? events : [];
  const absLog = resolveLogPath(logPath);
  // 宿主定位 sid 是权威身份（目录 session-<sid> 兜底会把标签记成目录名，显式 sid 优先对齐）。
  const sid = explicitSid && isSafeSessionId(explicitSid) ? explicitSid : deriveSid(list, absLog);
  return list.map((ev) => {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return ev;
    const normalized = normalizeHostEvent(ev, sid);
    const own = normalized.logPath ?? normalized.refs?.logPath;
    if (!own) return absLog ? { ...normalized, logPath: absLog } : normalized;
    const abs = resolveLogPath(own);
    if (abs === own) return normalized;
    if (normalized.logPath) return { ...normalized, logPath: abs };
    return { ...normalized, refs: { ...normalized.refs, logPath: abs } };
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

function escapeError(rel) {
  const e = new Error(`block path escapes archive blocks: ${rel}`);
  e.code = 'BLOCK_PATH_ESCAPE';
  return e;
}

/**
 * 块相对路径（来自事件 issue/sid 拼出的 scope）必须落在 <archive>/blocks 之下：
 * 先 resolve+normalize 再按带分隔符的锚点比较，`..` 与绝对路径都拒（不静默写根外）。
 */
function blockFileInside(archiveRoot, rel) {
  const norm = String(rel ?? '').replace(/\\/g, '/');
  const base = path.resolve(archiveRoot, 'blocks').replace(/\\/g, '/');
  const file = path.resolve(archiveRoot, norm);
  if (!BLOCK_REL_RE.test(norm) || norm.split('/').includes('..') || !isWithin(base, file.replace(/\\/g, '/'))) {
    throw escapeError(rel);
  }
  return file;
}

function metaFileOf(blockFile) {
  return blockFile.replace(/\.jsonl$/, '.meta.json');
}

function normRel(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

function ownerKeyOf(logPath) {
  return createHash('sha256').update(String(logPath ?? ''), 'utf8').digest('hex').slice(0, 10);
}

/** 归属短哈希只在路径/块 id 上，`<scope>:<name>~<hash>` 经 blockIdOf 从路径反推一致。 */
function relocateEntry(entry, owner, takenRels) {
  const rel = normRel(entry.path);
  const m = /^(blocks\/.+)\/([^/]+)\.jsonl$/.exec(rel);
  if (!m) throw escapeError(rel);
  const scopeDir = m[1];
  let suffix = owner;
  for (let n = 1; takenRels.has(`${scopeDir}/${m[2]}~${suffix}.jsonl`); n += 1) suffix = `${owner}-${n}`;
  const name = `${m[2]}~${suffix}`;
  return {
    ...entry,
    block: `${scopeDir.slice('blocks/'.length)}:${name}`,
    path: `${scopeDir}/${name}.jsonl`,
  };
}

function withArchiveLock(archiveRoot, fn, opts = {}) {
  return withFileLock(path.join(archiveRoot, ARCHIVE_LOCK), fn, {
    sync: true,
    budgetMs: Number(opts.lockBudgetMs) > 0 ? Number(opts.lockBudgetMs) : 30000,
    staleMs: Number(opts.staleMs) > 0 ? Number(opts.staleMs) : 15000,
    code: 'ARCHIVE_LOCK_TIMEOUT',
  });
}

function metaPayload(entry) {
  return `${JSON.stringify({
    v: 1,
    block: entry.block,
    unknownTypeCount: Number(entry.unknownTypeCount) || 0,
    hintSkipped: Number(entry.hintSkipped) || 0,
    carryIn: Array.isArray(entry.carryIn) ? entry.carryIn : [],
    carryOut: Array.isArray(entry.carryOut) ? entry.carryOut : [],
  })}\n`;
}

function readMeta(blockFile) {
  try {
    const m = JSON.parse(readFileSync(metaFileOf(blockFile), 'utf8'));
    return m && typeof m === 'object' ? m : null;
  } catch {
    return null;
  }
}

function canonicalOrder(a, b) {
  return ((a.seqFrom ?? Number.MAX_SAFE_INTEGER) - (b.seqFrom ?? Number.MAX_SAFE_INTEGER))
    || ((a.seqTo ?? Number.MAX_SAFE_INTEGER) - (b.seqTo ?? Number.MAX_SAFE_INTEGER))
    || String(a.block).localeCompare(String(b.block));
}

/**
 * 写侧投影入口：events → project() → 块文件 + 旁注 meta + index.jsonl + terms/index.json。
 * - 同输入重复运行逐字节相同（覆盖写，不追加重复行）；同一 logPath 下已不存在的旧块文件与旁注会被清掉。
 * - 别的 logPath 的块、索引项与旁注原样保留；索引按合并结果规范化排序。
 * - opts.logPath 作为缺省日志路径注入（事件自带 logPath 时不覆盖），先 resolve 成真实绝对路径；
 *   opts.sid 显式指定会话 id（优先于目录兜底，仅接受合法 sid）。
 */
export function writeProjection(root, events, opts = {}) {
  const archiveRoot = archiveRootOf(root);
  return withArchiveLock(archiveRoot, () => writeProjectionLocked(archiveRoot, events, opts), opts);
}

/**
 * #318 写侧自动投影：按会话 id 用宿主约定定位日志（DSH_HOME/sessionRoot），readSessionLog → writeProjection。
 * 不接受调用方任意路径；找不到日志返回 { ok:true, skipped:'NO_LOG' }（缺日志不是错误）；
 * 读取/投影失败抛错，由调用方告警并降级（不阻断结算）。
 */
export function projectHostSessionLog(root, sid, opts = {}) {
  if (!isSafeSessionId(sid)) {
    const err = new Error(`会话 sid 非法（仅允许单一路径段，拒绝分隔符/.. /绝对路径）：${String(sid ?? '')}`);
    err.code = 'INVALID_SID';
    throw err;
  }
  const logPath = findDshSessionLog(sid, { sessionRoot: opts.sessionRoot });
  if (!logPath) return { ok: true, skipped: 'NO_LOG', logPath: '', events: 0, index: 0 };
  const abs = path.resolve(logPath).replace(/\\/g, '/');
  // 读前取水位：若读取后日志又被追加，不能把新 mtime 记成已投影（会把未投影内容误判为最新）。
  const before = statWatermark(abs);
  const events = readSessionLog(abs, { sid });
  // logPath/sid 必须是定位到的真实日志与会话：展开在 opts 之后，调用方传 opts.logPath 也不能覆盖。
  const res = writeProjection(root, events, { ...opts, logPath: abs, sid, ...(before ? { watermark: before } : {}) });
  return { ok: true, logPath: abs, events: events.length, index: res.index.length, root: res.root };
}

/**
 * #318 懒迁移判定：index 不存在、无水位/无源日志 stat、老水位没有 path 且不在 index 登记，
 * 或源日志 size/mtimeMs 与投影时水位不同（过期）→ true。
 * 仅含元数据（无 admitted 块行）的日志也在水位里带 path 登记，投影后据水位给出 false（不每次 query 重复投影）。
 * 每份日志各记各的水位：共享 index.jsonl 的 mtime 会被其他会话的投影刷新，不能当单份日志的版本。
 * 坏索引由 readIndexEntries 抛 INDEX_CORRUPT，调用方负责告警降级。
 */
export function sessionProjectionNeeded(root, logPath) {
  const archiveRoot = archiveRootOf(root);
  const abs = resolveLogPath(logPath);
  const indexPath = path.join(archiveRoot, 'index.jsonl');
  const entries = readIndexEntries(indexPath);
  const key = logKey(abs);
  if (!key) return true;
  // index 被删/从未建：即使水位在也要重投影恢复 index.jsonl（仅元数据日志的 index 可以是空文件）。
  if (!existsSync(indexPath)) return true;
  const wm = readProjectionState(archiveRoot).logs[key];
  const st = statWatermark(abs);
  if (!wm || !st || !Number.isFinite(Number(wm.size)) || !Number.isFinite(Number(wm.mtimeMs))) return true;
  // 老水位没有 entries：分不清「仅元数据」与「有块但索引丢了」，补投影一次写入 entries。
  if (typeof wm.entries !== 'number' || !Number.isInteger(wm.entries) || wm.entries < 0) return true;
  // 水位登记的是「本日志应有多少条索引项」而不是「水位带 path 就算登记过」：
  // index.jsonl 被清空、条目丢失、rebuild 后条目少于应有时，索引条目数对不上 → 必须重投影自愈。
  // 仅元数据日志 entries===0，条目数天然为 0，照常按 size/mtimeMs 判最新（不会每次 query 重复投影）。
  const indexed = entries.filter((e) => logKey(e?.logPath) === key).length;
  if (indexed !== wm.entries) return true;
  return Number(wm.size) !== st.size || Number(wm.mtimeMs) !== st.mtimeMs;
}

function writeProjectionLocked(archiveRoot, events, opts) {
  const ownLog = resolveLogPath(opts.logPath);
  const explicitSid = typeof opts.sid === 'string' ? opts.sid.trim() : '';
  const prepared = prepareEvents(events, opts.logPath, explicitSid);
  const p = project(prepared);
  const indexPath = path.join(archiveRoot, 'index.jsonl');
  const termsPath = path.join(archiveRoot, 'terms', 'index.json');
  const oldEntries = readIndexEntries(indexPath);

  // 归属显式：opts.logPath 不管本次产出多少块（含 0 块）都算本批 owner；
  // 事件自带 logPath 的块也归本批（同一次投影覆盖）。
  const ownLogs = new Set();
  if (ownLog) ownLogs.add(ownLog);
  for (const e of p.index) ownLogs.add(String(e.logPath ?? ''));

  // 1) 其他日志的索引项原样保留；同 scope×period 路径被占时本批块改名带归属短哈希。
  const kept = [];
  for (const old of oldEntries) {
    if (!old || typeof old !== 'object' || !old.path) continue;
    if (ownLogs.has(String(old.logPath ?? ''))) continue;
    kept.push(old);
  }
  const keptRels = new Set(kept.map((e) => normRel(e.path)));
  const finalEntries = p.index.map((entry) => {
    const rel = normRel(entry.path);
    return keptRels.has(rel) ? relocateEntry(entry, ownerKeyOf(entry.logPath || ownLog), keptRels) : { ...entry, path: rel };
  });
  const idMap = new Map();
  p.index.forEach((entry, i) => {
    if (finalEntries[i].block !== entry.block) idMap.set(entry.block, finalEntries[i].block);
  });
  const remapCarry = (list) => (Array.isArray(list)
    ? list.map((c) => (c && idMap.has(c.block) ? { ...c, block: idMap.get(c.block) } : c))
    : []);
  for (const entry of finalEntries) {
    entry.carryIn = remapCarry(entry.carryIn);
    entry.carryOut = remapCarry(entry.carryOut);
  }

  // 2) 先校验全部待写/待删路径，校验全过才动盘（越界不留半成品）。
  const rowsByOrigBlock = new Map(p.blocks.map((b) => [b.block, b.rows]));
  const writes = finalEntries.map((entry, i) => ({
    entry,
    rows: rowsByOrigBlock.get(p.index[i].block) ?? [],
    file: blockFileInside(archiveRoot, entry.path),
  }));
  const targetRels = new Set(finalEntries.map((e) => normRel(e.path)));
  const staleFiles = [];
  for (const old of oldEntries) {
    if (!old || typeof old !== 'object' || !old.path) continue;
    if (!ownLogs.has(String(old.logPath ?? ''))) continue;
    if (targetRels.has(normRel(old.path))) continue;
    staleFiles.push(blockFileInside(archiveRoot, old.path));
  }

  // 3) 写本批块与旁注（同 logPath 旧块文件随后清掉，其他日志不动）。
  const written = [];
  for (const { entry, rows, file } of writes) {
    writeFileAtomic(file, jsonlPayload(rows));
    writeFileAtomic(metaFileOf(file), metaPayload(entry));
    written.push({ block: entry.block, path: entry.path, bytes: entry.bytes, sha256: entry.sha256 });
  }
  for (const file of staleFiles) {
    rmSync(file, { force: true });
    rmSync(metaFileOf(file), { force: true });
  }

  // 4) 合并索引：其他日志 + 本批（0 块时只剩其他日志，本 logPath 旧项已清）。
  const merged = [...kept, ...finalEntries].sort(canonicalOrder);
  writeFileAtomic(indexPath, jsonlPayload(merged));

  // 5) terms 从合并后的全部块重算（派生文件，删了也能由 rebuild 重算）。
  const rowsByBlock = new Map(finalEntries.map((entry, i) => [entry.block, writes[i].rows]));
  const termsBlocks = merged.map((entry) => {
    let rows = rowsByBlock.get(entry.block);
    if (!rows) {
      const file = blockFileInside(archiveRoot, entry.path);
      rows = existsSync(file) ? readBlockRows(file) : [];
    }
    return { block: entry.block, rows };
  });
  const terms = buildTerms(termsBlocks);
  writeFileAtomic(termsPath, canonicalTerms(terms));

  // 6) 更新本批日志的投影水位（源日志 size/mtimeMs + 完整 seq 范围 + 本日志产出的索引条目数）。
  const entryCounts = new Map();
  for (const entry of finalEntries) {
    const k = logKey(entry.logPath || ownLog);
    if (k) entryCounts.set(k, (entryCounts.get(k) || 0) + 1);
  }
  updateProjectionState(archiveRoot, ownLogs, prepared, opts, ownLog, entryCounts);

  const blocks = p.blocks.map((b, i) => {
    const t = finalEntries[i];
    const renamed = t && (t.block !== b.block || normRel(t.path) !== normRel(b.path));
    // 改名映射作用于整批所有块：同批另一块被改名时，未改名块的 carry 指针也得指向新 id。
    return {
      ...b,
      ...(renamed ? { block: t.block, path: t.path } : {}),
      carryIn: remapCarry(b.carryIn),
      carryOut: remapCarry(b.carryOut),
    };
  });
  return {
    root: archiveRoot,
    blocks,
    index: merged,
    terms,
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

/** 从块行重建一条 index 项；unknownTypeCount/hintSkipped/carry* 优先读旁注 meta，退回旧索引。 */
function entryFromRows(rel, rows, prev, meta) {
  const m = /^blocks\/(.+)\/([^/]+)\.jsonl$/.exec(rel);
  if (!m) return null;
  const scope = m[1];
  const name = m[2];
  const block = `${scope}:${name}`;
  const extra = meta && typeof meta === 'object' ? meta : {};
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
    unknownTypeCount: Number(extra.unknownTypeCount ?? prev?.unknownTypeCount) || 0,
    hintSkipped: Number(extra.hintSkipped ?? prev?.hintSkipped) || 0,
    sha256: createHash('sha256').update(payload, 'utf8').digest('hex'),
    logPath,
    path: rel,
  };
  if (seqFrom !== null) entry.seqFrom = seqFrom;
  if (seqTo !== null) entry.seqTo = seqTo;
  entry.carryIn = Array.isArray(extra.carryIn) ? extra.carryIn : Array.isArray(prev?.carryIn) ? prev.carryIn : [];
  entry.carryOut = Array.isArray(extra.carryOut) ? extra.carryOut : Array.isArray(prev?.carryOut) ? prev.carryOut : [];
  return entry;
}

function readIndexEntries(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;   // EPERM/EBUSY/EISDIR…不是「空索引」，上抛且不覆盖写
  }
  const entries = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch (error) {
      const e = new Error(`index.jsonl 第 ${i + 1} 行不是合法 JSON（拒绝覆盖，原索引保留）：${file}`);
      e.code = 'INDEX_CORRUPT';
      e.cause = error;
      throw e;
    }
  }
  return entries;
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
 * 重建入口（I2）：只凭 archive/blocks/** 下的块文件与旁注 meta 重算 index.jsonl 与 terms/index.json。
 * - unknownTypeCount/hintSkipped/carryIn/carryOut 从旁注 meta 读；无旁注（旧归档）退回现有 index.jsonl，再回落 0/空。
 * - index 项顺序优先沿用旧索引，缺索引时按 (seqFrom, seqTo, block) 排序（与 writeProjection 合并排序一致）。
 * - 产物与 writeProjection 同输入写出的字节一致（terms 已做键/条目规范化）。
 */
export function rebuild(root) {
  const archiveRoot = archiveRootOf(root);
  return withArchiveLock(archiveRoot, () => rebuildLocked(archiveRoot));
}

function rebuildLocked(archiveRoot) {
  const blocksDir = path.join(archiveRoot, 'blocks');
  const oldEntries = readIndexEntries(path.join(archiveRoot, 'index.jsonl'));
  const oldById = new Map(oldEntries.map((x) => [x.block, x]));
  const oldRank = new Map(oldEntries.map((x, i) => [x.block, i]));
  const items = walkFiles(blocksDir).filter((f) => f.endsWith('.jsonl')).map((file) => {
    const rel = path.relative(archiveRoot, file).replace(/\\/g, '/');
    return { rel, rows: readBlockRows(file), meta: readMeta(file) };
  });
  const entries = items
    .map((item) => entryFromRows(item.rel, item.rows, oldById.get(blockIdOf(item.rel)), item.meta))
    .filter(Boolean);
  entries.sort((a, b) => {
    const ra = oldRank.has(a.block) ? oldRank.get(a.block) : Number.MAX_SAFE_INTEGER;
    const rb = oldRank.has(b.block) ? oldRank.get(b.block) : Number.MAX_SAFE_INTEGER;
    return ra !== rb ? ra - rb : canonicalOrder(a, b);
  });
  writeFileAtomic(path.join(archiveRoot, 'index.jsonl'), jsonlPayload(entries));
  const blocks = items.map((item) => ({ block: blockIdOf(item.rel), rows: item.rows }));
  writeFileAtomic(path.join(archiveRoot, 'terms', 'index.json'), canonicalTerms(buildTerms(blocks)));
  // 水位随重建同步：在册日志保留水位并把 entries 同步成重建后的真实条目数；
  // 不在册（块已删/索引已丢）的日志只有确认是「仅元数据日志」（entries===0 且源日志仍在）才保留水位。
  // 有块内容（entries>0）或老水位无 entries 的日志不得留下无索引水位，否则懒迁移永远判最新、索引无法自愈。
  // 原本没有水位文件就不凭空创建。
  const stateFile = path.join(archiveRoot, STATE_FILE);
  if (existsSync(stateFile)) {
    const state = readProjectionState(archiveRoot);
    const registeredCounts = new Map();
    for (const e of entries) {
      const k = logKey(e.logPath);
      if (k) registeredCounts.set(k, (registeredCounts.get(k) || 0) + 1);
    }
    const logs = {};
    for (const [k, v] of Object.entries(state.logs)) {
      if (!v || typeof v !== 'object') continue;
      if (registeredCounts.has(k)) {
        logs[k] = { ...v, entries: registeredCounts.get(k) };
        continue;
      }
      if (v.entries === 0 && typeof v.path === 'string' && v.path && existsSync(v.path)) logs[k] = v;
    }
    writeFileAtomic(stateFile, `${JSON.stringify({ v: 1, logs })}\n`);
  }
  return { root: archiveRoot, index: entries };
}

/** zstd 帧头魔数（小端序列 `28 B5 2F FD`）。 */
const ZSTD_MAGIC = 0xfd2fb528;

/**
 * 宿主日志按帧追加，最后一帧可能半写（崩溃/断电/被杀，口径同 lib/session-classify.js:245-279）。
 * 整份解不开时按帧头魔数切分逐帧解，坏帧/半写尾帧丢掉，前面完整帧照常返回；
 * 一帧都解不出且缓冲非空 → 抛错（不静默当空日志，否则 0 事件同步会清掉该 logPath 旧块）。
 * ponytail: 帧头魔数若凑巧出现在压缩数据里会切错丢一帧（1/2^32 量级），与 session-classify 同取舍。
 */
function decompressZstd(buf, file) {
  if (typeof zlib.zstdDecompressSync === 'function') {
    try { return zlib.zstdDecompressSync(buf); } catch (whole) {
      const starts = [];
      for (let i = 0; i + 4 <= buf.length; i += 1) {
        if (buf.readUInt32LE(i) === ZSTD_MAGIC) starts.push(i);
      }
      if (starts[0] !== 0) starts.unshift(0);
      const parts = [];
      for (let i = 0; i < starts.length; i += 1) {
        const end = i + 1 < starts.length ? starts[i + 1] : buf.length;
        try { parts.push(zlib.zstdDecompressSync(buf.subarray(starts[i], end))); } catch { /* 半写尾帧/坏帧：跳过 */ }
      }
      if (parts.length) return Buffer.concat(parts);
      if (buf.length === 0) return Buffer.alloc(0);
      const e = new Error(`zstd decompress failed: no complete frame in ${file}`);
      e.cause = whole;
      throw e;
    }
  }
  const res = spawnSync('zstd', ['-d', '-c', file], { maxBuffer: 256 * 1024 * 1024 });
  if (res.error) {
    const e = new Error(`zstd decompress failed: ${res.error.message}`);
    e.cause = res.error;
    throw e;
  }
  // CLI 遇半写尾帧会输出完整帧后以非 0 退出：stdout 有内容就算部分成功，只有一帧都没解出才失败。
  if (res.status !== 0 && !(res.stdout && res.stdout.length)) {
    throw new Error(`zstd decompress failed (${res.status}): ${String(res.stderr ?? '').trim()}`);
  }
  return res.stdout ?? Buffer.alloc(0);
}

/**
 * 读宿主会话日志的原始行（明文 .jsonl 或 .zstd/.zst 解压），不做事件归一化。
 * #318：按 seq 回取要返回与源 JSONL 行逐字一致的原文，不能被 time→ts / 补 sid 改写。
 */
export function readSessionLogLines(logPath) {
  const abs = path.resolve(String(logPath));
  let buf = readFileSync(abs);
  if (/\.(zstd|zst)$/i.test(abs)) buf = decompressZstd(buf, abs);
  return buf.toString('utf8').split(/\r?\n/).filter((line) => line.trim());
}

/** 读宿主会话日志（明文 .jsonl 或 .zstd/.zst 解压），坏行/半行跳过；返回已归一化事件。 */
export function readSessionLog(logPath, opts = {}) {
  const abs = path.resolve(String(logPath));
  const events = [];
  for (const line of readSessionLogLines(abs)) {
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev === 'object' && !Array.isArray(ev)) events.push(ev);
    } catch { /* 半行/截断行：跳过 */ }
  }
  // 宿主定位 sid 显式给出时优先于目录兜底（session-<sid> 目录的 headerless 日志）。
  const explicit = typeof opts?.sid === 'string' ? opts.sid.trim() : '';
  const sid = explicit && isSafeSessionId(explicit) ? explicit : deriveSid(events, abs);
  return events.map((ev) => normalizeHostEvent(ev, sid));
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
      { seq: 4, ts: '2026-12-15T10:00:03.000Z', type: 'user/message', issue: '292', sid: 's-1', derived: true },
      { seq: 5, ts: '2026-12-15T10:00:04.000Z', type: 'mystery/event', issue: '292', sid: 's-1' },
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
      assert(entry.unknownTypeCount === 1 && entry.hintSkipped === 1, 'reject counters persisted');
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
    console.log(`memory-blocks-store: sync ${events.length} events -> ${res.root} (${res.blocks.length} blocks, ${res.index.length} indexed)`);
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
