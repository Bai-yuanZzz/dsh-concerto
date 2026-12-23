/**
 * concerto / memory-blocks —— 记忆块核心纯函数库（#291，I1–I6）。
 *
 * 设计来源：docs/memory-blocks-design.md（§一/§四）、docs/memory-blocks-architecture-task.md（§一/§三）。
 * 无 fs / 网络 / 子进程 / 模块级可变状态；输出只由入参决定
 * （与进程环境有关的只有两处：resolveArchiveRoot 未显式给 root/cwd 时的相对路径解析基准，
 * 以及 logPath 里 `~/` 按 homedir() 展开为绝对路径）。
 *
 * 块行形状（I1：块/索引不含正文，只有 seq 引用、结构化列、指针与统计）：
 *   { seq, ts, type, layer, kind, len, columns, refs }
 *   columns = { ts, surface, issue, sid, role, tool, turn, step, callId, tags, terms, path }
 *   refs    = { seq, logPath, surface, sourceEventSeqs, sub?, l2? }
 *
 * 模块职责：
 *   classify(event)          正向准入白名单 → { admitted, layer, kind, columns, ... }
 *   project(events)          纯函数投影：events → { blocks, index, terms, unknownTypeCount, hintSkipped }
 *   recall(query, ctx)       唯一召回出口：谓词归一化 → terms 倒排命中 → 一跳扩展 → 按 ts 归并 → 按层截断
 *   expand(hits, rows, budget)  一跳关系扩展（hops 能力上限 1）
 *   resolveArchiveRoot(...)  唯一根：一次 resolve+normalize，剪回主仓、前缀补分隔符
 *   renderReminder(phase, stats)  分层提醒 R0/R1/R2（唯一装配点，命令名取自 COMMANDS）
 *   Budget                   { bytes, rows, hops } 各自扣减；hints 与 hits 分账
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { normalize as pathNormalize, resolve as pathResolve, posix } from 'node:path';
import { cosine } from './embedder.js';

export const MAX_INLINE_BYTES = 4096;
export const MAX_RECALL_BYTES = 32768;
export const MAX_EVENTS = 5000;
export const MAX_BYTES = 2 * 1024 * 1024;
export const COMMANDS = Object.freeze({
  QUERY: 'code_memory query',
  RECENT: 'code_memory recent',
  Q: '--q',
  CATALOG: '--catalog',
  GUIDE: '--guide',
  FULL: '--full',
  EXPAND: '--expand',
  META: '--meta',
  NO_REMINDERS: '--no-reminders',
  L2: '--l2',
  LAYER: '--layer',
  CARRY: '--carry',
});
export const HINT_PHASES = Object.freeze(['R0', 'R1', 'R2']);
export const RELATIONS = Object.freeze(['ts', 'turn-step', 'callId', 'l2', 'issue-sid']);
export const MODES = Object.freeze(['lexical', 'semantic', 'hybrid']);

/** 检索模式归一化：缺省/空 → lexical；未知值显式报 INVALID_MODE，不静默当 lexical。 */
export function normalizeMode(raw) {
  if (raw === undefined || raw === null || raw === '') return 'lexical';
  if (typeof raw !== 'string') {
    const err = new Error(`未知检索模式：${String(raw)}（可选 lexical|semantic|hybrid）`);
    err.code = 'INVALID_MODE';
    throw err;
  }
  const mode = raw.trim().toLowerCase();
  if (!mode) return 'lexical';
  if (!MODES.includes(mode)) {
    const err = new Error(`未知检索模式：${raw}（可选 lexical|semantic|hybrid）`);
    err.code = 'INVALID_MODE';
    throw err;
  }
  return mode;
}

const HOUR_MS = 3_600_000;
const DEFAULT_ROWS = 20;
const CI = process.platform === 'win32' || process.platform === 'darwin';
const META_TYPES = new Set(['request/header', 'system/message']);
const DERIVED_SOURCES = new Set(['plugin', 'scenario-skills', 'time-context', 'reminder', 'derived']);
// 宿主 DSH 的 surface 节点类型（app.asar 的 SURFACE_EVENT_TYPES）：只有这些事件参与 surfaceOp 替换。
const SURFACE_EVENT_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);

// 正向准入白名单（I3）。未列出的类型一律 rejected，由 project 计入 unknownTypeCount。
const WHITELIST = Object.freeze({
  'user/message': { layer: 'L1', kind: 'user' },
  'assistant/message': { layer: 'L1', kind: 'assistant' },
  'tool/call': { layer: 'L2', kind: 'tool-call' },
  'tool/result': { layer: 'L2', kind: 'tool-result' },
  'agent/inbox/spliced': { layer: 'L1', kind: 'inbox' },
});

const asArray = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const str = (v) => (v === undefined || v === null ? '' : String(v));
const uniq = (list) => [...new Set(list.filter((x) => x !== '' && x !== undefined && x !== null))];
const byteLen = (v) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v ?? ''), 'utf8');

function normFlat(p) {
  return posix.normalize(String(p ?? '').replace(/\\/g, '/')).replace(/\/+$/, '') || '/';
}

/** 路径锚点判定：root 之后必须紧跟 `/`，且输入先 resolve+normalize，`a/../b` 不会把越界路径误判成命中。 */
export function isWithin(root, candidate) {
  const r = normFlat(root);
  const raw = String(candidate ?? '').replace(/\\/g, '/');
  const absolute = raw.startsWith('/') || /^[A-Za-z]:\//.test(raw);
  const c = normFlat(absolute ? raw : `${r}/${raw}`);
  const key = (s) => (CI ? s.toLowerCase() : s);
  return key(c) === key(r) || key(c).startsWith(`${key(r)}/`);
}

/**
 * 唯一根（I6）：一次 resolve + normalize 定根，写侧副本路径剪回主仓，读侧显式 root 为准。
 * - 入参可为字符串 cwd，或 { cwd, root, sub }；也接受第二参数 { root, sub }。
 * - 返回 `<main>/.Concerto/memory/archive`（正斜杠、无尾斜杠）。
 * - 给了 sub 时按主仓根校验越界（ARCHIVE_ROOT_ESCAPE），纯读不写。
 * - root 与 cwd 同时给且剪回后的主仓不一致 → ARCHIVE_ROOT_MISMATCH，不静默选一个。
 */
export function resolveArchiveRoot(input = '.', opts = {}) {
  let cwd = '.';
  let root;
  let sub;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    ({ cwd = '.', root, sub } = input);
  } else {
    cwd = input;
  }
  if (opts && typeof opts === 'object') {
    if (opts.root !== undefined) root = opts.root;
    if (opts.sub !== undefined) sub = opts.sub;
  }
  const absOf = (p) => pathNormalize(pathResolve(String(p ?? '.'))).replace(/\\/g, '/').replace(/\/+$/, '');
  const cutWorktree = (p) => {
    const m = /(^|\/)\.Concerto\/worktrees\/[^/]+/.exec(p);
    return m ? (p.slice(0, m.index) || '/') : p;
  };
  const fromCwd = cutWorktree(absOf(cwd));
  let main = fromCwd;
  if (root !== undefined && root !== null && root !== '') {
    const explicit = absOf(root);
    if (root !== undefined && cwd !== undefined && cwd !== '.' && (root || '').toString().length) {
      if (CI ? explicit.toLowerCase() !== fromCwd.toLowerCase() : explicit !== fromCwd) {
        const e = new Error(`archive root mismatch: root=${explicit} cwd=>main=${fromCwd}`);
        e.code = 'ARCHIVE_ROOT_MISMATCH';
        throw e;
      }
    }
    main = explicit;
  }
  if (sub !== undefined) {
    if (!isWithin(main, sub)) {
      const e = new Error(`archive path escapes root: ${sub} not within ${main}`);
      e.code = 'ARCHIVE_ROOT_ESCAPE';
      throw e;
    }
  }
  return normFlat(`${main.replace(/\/+$/, '')}/.Concerto/memory/archive`);
}

function absoluteLogPath(p) {
  let s = String(p ?? '').replace(/\\/g, '/');
  if (!s) return '';
  if (s === '~' || s.startsWith('~/')) {
    const home = homedir().replace(/\\/g, '/').replace(/\/+$/, '');
    s = s === '~' ? home : `${home}/${s.slice(2)}`;
  }
  if (s.startsWith('/') || /^[A-Za-z]:\//.test(s)) return normFlat(s);
  return `/${posix.normalize(s)}`;
}

function columnsOf(ev) {
  const c = ev.columns && typeof ev.columns === 'object' ? ev.columns : {};
  const data = ev.data ?? {};
  const msg = ev.message ?? data.message ?? {};
  return {
    ts: str(ev.ts ?? c.ts),
    surface: str(ev.surface ?? c.surface) || 'current',
    issue: str(ev.issue ?? c.issue),
    sid: str(ev.sid ?? c.sid),
    role: str(ev.role ?? c.role),
    tool: str(ev.tool ?? c.tool ?? data.name),
    turn: ev.turn ?? c.turn ?? data.turn ?? null,
    step: ev.step ?? c.step ?? data.step ?? null,
    callId: str(ev.callId ?? c.callId ?? data.callId ?? msg.toolCallId),
    tags: uniq(asArray(ev.tags ?? c.tags).map(str)),
    terms: uniq(asArray(ev.terms ?? c.terms).map(str)),
    path: str(c.path ?? ev.path),
  };
}

function refsOf(ev, columns) {
  return {
    seq: ev.seq ?? null,
    logPath: absoluteLogPath(ev.logPath ?? ev.refs?.logPath),
    surface: columns.surface,
    sourceEventSeqs: uniq(asArray(ev.sourceEventSeqs ?? ev.refs?.sourceEventSeqs).map((x) => Number(x))).filter((x) => Number.isFinite(x)),
    l2: [],
  };
}

/**
 * 正文提取唯一入口（#319）：按宿主 DSH 真实事件形状取内容。宿主 validateSessionEventData 约定
 * user/message 的 data 本身就是 message（data.content）；assistant/message、tool/result 是 data.message.content；
 * tool/call 的正文是 data.arguments；agent/inbox/spliced 在 data.inserted[].content。
 * 旧夹具形状（data.message.content / data.content / message.content / ev.content / columns.content）保留为回退。
 */
function contentOf(ev) {
  const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
  const msg = ev.message && typeof ev.message === 'object' ? ev.message : null;
  const type = str(ev.type);
  const candidates = [];
  if (type === 'user/message') candidates.push(data.content);
  if (data.message && typeof data.message === 'object') candidates.push(data.message.content);
  if (type === 'tool/call') candidates.push(data.arguments);
  if (type === 'agent/inbox/spliced') {
    const inserted = asArray(data.inserted)
      .map((m) => (m && typeof m === 'object' ? m.content : m))
      .filter((x) => x !== undefined && x !== null);
    if (inserted.length) candidates.push(inserted);
  }
  candidates.push(data.content, msg?.content, ev.content, ev.columns?.content);
  for (const c of candidates) if (c !== undefined && c !== null) return c;
  return '';
}

/**
 * 行级正文提取（向量化用）：与 project() 的行拆分同一套形状（assistant/message 按 content[sub] 拆分），
 * 但只给调用方临时算向量，不落 blocks/index。sub 缺省时拼接整条内容中可读文本。
 */
export function eventPartText(ev, sub) {
  const content = contentOf(ev);
  if (content === undefined || content === null || content === '') return '';
  // ponytail: 递归拍平嵌套 content 数组（inbox/spliced 的 data.inserted[].content 是数组的数组）；
  // 对象型 arguments 用 JSON.stringify 兜底，避免 [object Object] 或空串静默丢行。
  const rawOf = (item) => {
    if (typeof item !== 'object') return item;
    const raw = item.type === 'tool-call'
      ? item.arguments
      : item.text ?? item.arguments ?? item.content ?? item;
    return raw;
  };
  const itemText = (item) => {
    if (item === undefined || item === null) return '';
    if (Array.isArray(item)) return item.map(itemText).filter(Boolean).join('\n');
    const raw = rawOf(item);
    if (raw === undefined || raw === null) return '';
    if (typeof raw === 'object') return Array.isArray(raw) ? itemText(raw) : JSON.stringify(raw);
    return str(raw);
  };
  if (sub !== undefined && sub !== null && Array.isArray(content)) {
    return itemText(content[Number(sub)]);
  }
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(itemText).filter(Boolean).join('\n');
  if (typeof content === 'object') return itemText(content);
  return String(content);
}

/** 向量缓存稳定身份（不含块号/行号）：来源日志 + seq + 子项 + 类型/层。 */
export function rowVectorIdentity(row) {
  const r = row && typeof row === 'object' ? row : {};
  return JSON.stringify([
    str(r.refs?.logPath),
    r.seq === undefined ? null : r.seq,
    r.refs?.sub === undefined ? null : r.refs.sub,
    str(r.type),
    str(r.kind),
  ]);
}

/** 向量缓存 key：稳定身份 + 内容 hash + provider/model/dim 由记录字段校验（见 memory-blocks-vector.js）。 */
export function vectorCacheKey(row) {
  return createHash('sha256').update(rowVectorIdentity(row), 'utf8').digest('hex');
}

function lenOf(ev) {
  // 显式合法 ev.len 优先（流式/预计算场景）；缺省/空值不能走 Number(null)=0 把真实内容吞成 0。
  const raw = ev.len;
  if (raw !== undefined && raw !== null && raw !== '' && typeof raw !== 'boolean') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return byteLen(contentOf(ev));
}

function assistantParts(ev, columns, refs, len) {
  const content = contentOf(ev);
  if (!Array.isArray(content)) return null;
  const parts = [];
  content.forEach((item, sub) => {
    if (!item || typeof item !== 'object') return;
    if (item.type === 'reasoning' || item.type === 'text') {
      parts.push({
        admitted: true,
        layer: 'L1',
        kind: item.type,
        type: 'assistant/message',
        len: byteLen(item.text ?? ''),
        columns: { ...columns },
        refs: { ...refs, sub },
      });
    } else if (item.type === 'tool-call') {
      parts.push({
        admitted: true,
        layer: 'L2',
        kind: 'tool-call',
        type: 'assistant/message',
        len: byteLen(item.arguments ?? ''),
        columns: { ...columns, tool: str(item.name ?? columns.tool), callId: str(item.id ?? item.callId ?? columns.callId) },
        refs: { ...refs, sub },
      });
    }
  });
  if (!parts.length) return null;
  void len;
  return parts;
}

/**
 * 单一分类入口（I3）：正向准入白名单。
 * 返回 admitted:true 时带 layer/kind/columns；assistant/message 另带 parts（reasoning/text 归 L1，tool-call 归 L2 指针行）。
 * 返回 admitted:false 时 reason ∈ {'derived','meta','unknown'}：
 *   derived → 调用方计 hintSkipped；meta/unknown → 调用方计 unknownTypeCount。
 */
export function classify(event) {
  const ev = event && typeof event === 'object' ? event : {};
  const hintLayer = HINT_PHASES.includes(ev.hintLayer);
  const sourceKind = str(ev.source && typeof ev.source === 'object' ? ev.source.kind : ev.source);
  if (ev.derived === true || hintLayer || DERIVED_SOURCES.has(sourceKind)) {
    return { admitted: false, reason: 'derived', layer: null, kind: 'derived', columns: {} };
  }
  const type = str(ev.type);
  const hit = WHITELIST[type];
  if (!hit) {
    return { admitted: false, reason: META_TYPES.has(type) || type.startsWith('plugin:') ? 'meta' : 'unknown', layer: null, kind: type, columns: {} };
  }
  const columns = columnsOf(ev);
  if (type === 'user/message' && !columns.role) columns.role = 'user';
  if (type === 'assistant/message' && !columns.role) columns.role = 'assistant';
  if (type === 'agent/inbox/spliced' && !columns.role) columns.role = 'inbox';
  const refs = refsOf(ev, columns);
  const len = lenOf(ev);
  const result = { admitted: true, layer: hit.layer, kind: hit.kind, type, len, columns, refs };
  if (type === 'assistant/message') result.parts = assistantParts(ev, columns, refs, len);
  return result;
}

function scopeOf(ev) {
  const raw = str(ev.scope);
  if (raw) {
    if (raw === 'workspace' || raw === 'ws') return 'ws';
    if (raw === 'issue') return `i-${str(ev.issue ?? ev.key).replace(/^#/, '')}`;
    if (raw === 'session') return `s-${str(ev.sid ?? ev.key)}`;
    if (/^[si]-/.test(raw)) return raw;
  }
  const issue = str(ev.issue).replace(/^#/, '');
  if (issue) return `i-${issue}`;
  const sid = str(ev.sid);
  if (sid) return `s-${sid}`;
  return 'ws';
}

function periodOf(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '197001';
  return d.toISOString().slice(0, 7).replace('-', '');
}

function scopeKind(scope) {
  if (scope.startsWith('i-')) return 'issue';
  if (scope.startsWith('s-')) return 'session';
  return 'workspace';
}

function blockPath(scope, period, part) {
  return `blocks/${scope}/${period}${part > 1 ? `-${part}` : ''}.jsonl`;
}

function makeBlock(scope, period, part) {
  return {
    block: `${scope}:${period}${part > 1 ? `-${part}` : ''}`,
    scope,
    key: scope === 'ws' ? '' : scope.slice(2),
    period,
    part,
    rows: [],
    from: '',
    to: '',
    seqFrom: null,
    seqTo: null,
    count: 0,
    bytes: 0,
    l1Count: 0,
    l2Count: 0,
    l2Bytes: 0,
    types: {},
    issues: [],
    sids: [],
    logPath: '',
    path: blockPath(scope, period, part),
    carryIn: [],
    carryOut: [],
    overLimit: false,
  };
}

function carryId(ev) {
  const issue = str(ev.issue).replace(/^#/, '');
  if (issue) return { issue };
  const sid = str(ev.sid);
  if (sid) return { sid };
  return {};
}

function writeCarry({ prev, next, id }) {
  // 指针在块统计补齐后统一落笔：from/to 与 count 都已定稿，不写空 ts / 缺 lastLine。
  prev.carryOut.push({ ...id, block: next.block, lastLine: 1, ts: next.from });
  next.carryIn.push({ ...id, block: prev.block, lastLine: prev.count, ts: prev.to });
}

/**
 * #318 宿主 surfaceOp 语义（按真实 DSH 日志形状）：surface 事件（system/developer/user/assistant/tool-result
 * 消息）的 surfaceOp 为 'append' 或缺省 → current；{op:'replace',startSeq,endSeq} → 把 surface 顺序上
 * startSeq..endSeq 的现有节点标 shadowed，并用本事件占住 startSeq 的原位置（后续 replace 指向本事件 seq
 * 时仍落在同一位置）。被替换节点只标面位、不删内容（原文仍可从源日志回取）。
 * 返回与 events 等长的面位数组（显式 ev.surface / columns.surface 优先，兼容旧夹具）。缺省按宿主
 * analyzeEventLog 语义：只有 surface 事件类型可加入 current 面，非 surface 事件（request/header、
 * tool/call、compaction/summary、agent/inbox/spliced 等）一律 log-only。
 */
export function eventSurfaces(events) {
  const list = Array.isArray(events) ? events : [];
  const out = new Array(list.length).fill('');
  const order = [];
  for (let i = 0; i < list.length; i += 1) {
    const ev = list[i];
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
    const seq = Number(ev.seq);
    if (ev.seq === undefined || ev.seq === null || ev.seq === '' || !Number.isFinite(seq)) continue;
    order.push({ ev, i, seq });
  }
  order.sort((a, b) => a.seq - b.seq || a.i - b.i);
  let nodes = []; // current 面上的节点：{ seq, pos, i }，pos = surface 顺序里的位置（替换不挪位）
  const posOf = new Map(); // seq → pos（仅 current 节点）
  const explicitOf = (ev) => str(ev.surface ?? ev.columns?.surface);
  for (const { ev, i, seq } of order) {
    const explicit = explicitOf(ev);
    const eligible = SURFACE_EVENT_TYPES.has(str(ev.type));
    const op = ev.surfaceOp;
    let pos = seq;
    let insertAt = -1; // -1 = 追加到尾部（append 的 pos=seq 恒大于已有序位置）；replace 时是原位插入点
    if (eligible && op && typeof op === 'object' && op.op === 'replace') {
      const a = Number(op.startSeq);
      const b = Number(op.endSeq);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        const startPos = posOf.has(a) ? posOf.get(a) : a;
        const endPos = posOf.has(b) ? posOf.get(b) : b;
        const lo = Math.min(startPos, endPos);
        const hi = Math.max(startPos, endPos);
        const kept = [];
        let at = -1;
        for (const node of nodes) {
          if (node.pos >= lo && node.pos <= hi) {
            out[node.i] = 'shadowed';
            posOf.delete(node.seq);
          } else {
            if (at < 0 && node.pos > lo) at = kept.length;
            kept.push(node);
          }
        }
        nodes = kept;
        pos = lo;
        insertAt = at < 0 ? kept.length : at;
      }
    }
    const surface = explicit || (eligible ? 'current' : 'log-only');
    out[i] = surface;
    if (eligible && surface === 'current') {
      const node = { seq, pos, i };
      if (insertAt < 0) nodes.push(node);
      else nodes.splice(insertAt, 0, node);
      posOf.set(seq, pos);
    }
  }
  for (let i = 0; i < list.length; i += 1) {
    if (!out[i]) {
      const ev = list[i] && typeof list[i] === 'object' && !Array.isArray(list[i]) ? list[i] : {};
      out[i] = explicitOf(ev) || (SURFACE_EVENT_TYPES.has(str(ev.type)) ? 'current' : 'log-only');
    }
  }
  return out;
}

/** 投影视图：无显式 surface 的事件用推导出的面位（current/shadowed/log-only），显式 surface 原样保留。 */
function withDerivedSurface(ev, surface) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev) || !surface) return ev;
  if (str(ev.surface ?? ev.columns?.surface)) return ev;
  return { ...ev, surface };
}

/**
 * 纯确定性投影（I1/I2）：events → blocks + index。
 * - scope×period 块 id `<scope>:<period>[-<n>]`；单 scope 单月超 MAX_EVENTS/MAX_BYTES 后
 *   等到软边界（同 scope 空档 ≥1h 或 scope 切换）才切下一片。
 * - 软边界/跨月连续时写 carryOut/carryIn 指针（只读指针，不复制内容）。
 * - 同批 events 重复调用逐字节相同；不改入参、不读时钟、不用随机数。
 */
export function project(events) {
  const list = Array.isArray(events) ? events : [];
  const blocks = [];
  const current = new Map(); // scope:period → last block
  const parts = new Map(); // scope:period → part count
  const rejects = new Map(); // scope:period → { unknownTypeCount, hintSkipped }
  let unknownTypeCount = 0;
  let hintSkipped = 0;
  let prev = null; // { scope, tsMs, ev, block }
  const moves = [];

  const bumpReject = (ev, reason) => {
    const scope = scopeOf(ev);
    const period = periodOf(ev.ts);
    const key = `${scope}:${period}`;
    const rec = rejects.get(key) ?? { unknownTypeCount: 0, hintSkipped: 0 };
    if (reason === 'derived') { rec.hintSkipped += 1; hintSkipped += 1; } else { rec.unknownTypeCount += 1; unknownTypeCount += 1; }
    rejects.set(key, rec);
  };

  const startBlock = (scope, period, ev, prevBlock) => {
    const key = `${scope}:${period}`;
    const part = (parts.get(key) ?? 0) + 1;
    parts.set(key, part);
    const b = makeBlock(scope, period, part);
    blocks.push(b);
    current.set(key, b);
    if (prevBlock) {
      const id = carryId(ev);
      if (Object.keys(id).length) moves.push({ prev: prevBlock, next: b, id });
    }
    return b;
  };

  const surfaces = eventSurfaces(list);
  for (let i = 0; i < list.length; i += 1) {
    const rawEv = list[i];
    const ev = withDerivedSurface(rawEv, surfaces[i]);
    const c = classify(ev);
    if (!c.admitted) { bumpReject(rawEv, c.reason); continue; }
    const scope = scopeOf(ev);
    const period = periodOf(ev.ts);
    const key = `${scope}:${period}`;
    const tsMs = Date.parse(ev.ts);
    const gap = prev && Number.isFinite(tsMs) && Number.isFinite(prev.tsMs) ? tsMs - prev.tsMs : Infinity;
    const contiguous = prev && prev.scope === scope && gap >= 0 && gap < HOUR_MS;
    const softBoundary = !prev || prev.scope !== scope || !(gap >= 0 && gap < HOUR_MS);
    let b = current.get(key);
    if (!b) {
      b = startBlock(scope, period, ev, contiguous ? prev.block : null);
    } else if (b.overLimit && softBoundary) {
      const nb = startBlock(scope, period, ev, contiguous ? prev.block : null);
      b = nb;
    }
    const rows = c.parts && c.parts.length ? c.parts : [c];
    for (const part of rows) {
      const row = {
        seq: part.refs.seq ?? ev.seq ?? null,
        ts: part.columns.ts,
        type: part.type ?? c.type,
        layer: part.layer,
        kind: part.kind,
        len: part.len,
        columns: part.columns,
        refs: part.refs,
      };
      b.rows.push(row);
      b.bytes += Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
      if (b.rows.length >= MAX_EVENTS || b.bytes >= MAX_BYTES) b.overLimit = true;
    }
    prev = { scope, tsMs, ev, block: b };
  }

  // 终局：补齐 L1→L2 指针、统计、索引行（确定性顺序）。
  const l2Rows = [];
  for (const b of blocks) for (const r of b.rows) if (r.layer === 'L2') l2Rows.push({ r, scope: b.scope });
  const index = [];
  for (const b of blocks) {
    for (const r of b.rows) {
      if (r.layer !== 'L1') continue;
      const ptrs = [];
      for (const { r: x, scope: xScope } of l2Rows) {
        if (x === r || xScope !== b.scope) continue;
        const sameCall = r.columns.callId && x.columns.callId && r.columns.callId === x.columns.callId;
        const sameTurn = r.columns.turn !== null && r.columns.turn !== undefined
          && r.columns.turn === x.columns.turn && r.columns.step === x.columns.step;
        const sameOwnL2 = x.refs.sub !== undefined && r.refs.sub !== undefined && x.seq === r.seq;
        if (!sameCall && !sameTurn && !sameOwnL2) continue;
        ptrs.push({ callId: x.columns.callId || '', seq: x.seq, kind: x.kind, len: x.len });
      }
      if (ptrs.length) r.refs.l2 = ptrs;
    }
    let from = '';
    let to = '';
    let seqFrom = null;
    let seqTo = null;
    let l1Count = 0;
    let l2Count = 0;
    let l2Bytes = 0;
    const types = {};
    const issues = [];
    const sids = [];
    const lines = [];
    for (const r of b.rows) {
      const cols = r.columns;
      if (!from || (r.ts && r.ts < from)) from = r.ts || from;
      if (!to || (r.ts && r.ts > to)) to = r.ts || to;
      const seqNum = r.seq === null || r.seq === undefined || r.seq === '' ? NaN : Number(r.seq);
      if (Number.isFinite(seqNum)) {
        const n = seqNum;
        seqFrom = seqFrom === null ? n : Math.min(seqFrom, n);
        seqTo = seqTo === null ? n : Math.max(seqTo, n);
      }
      if (r.layer === 'L1') l1Count += 1; else { l2Count += 1; l2Bytes += Number(r.len) || 0; }
      const t = r.type.split('/')[0] || r.type;
      types[t] = (types[t] || 0) + 1;
      if (cols.issue) issues.push(cols.issue);
      if (cols.sid) sids.push(cols.sid);
      if (!b.logPath && r.refs.logPath) b.logPath = r.refs.logPath;
      lines.push(JSON.stringify(r));
    }
    b.from = from;
    b.to = to;
    b.seqFrom = seqFrom;
    b.seqTo = seqTo;
    b.count = b.rows.length;
    b.l1Count = l1Count;
    b.l2Count = l2Count;
    b.l2Bytes = l2Bytes;
    b.types = Object.fromEntries(Object.entries(types).sort(([a], [c]) => a.localeCompare(c)));
    b.issues = uniq(issues).sort();
    b.sids = uniq(sids).sort();
    // bytes 与 sha256 必须由同一份终局 JSONL 字节派生（每行以 \n 收尾 = 落盘文件的完整字节）：
    // refs.l2 已在上面回填，不能沿用插入期累加的旧值。
    const payload = lines.length ? `${lines.join('\n')}\n` : '';
    b.bytes = Buffer.byteLength(payload, 'utf8');
    b.sha256 = createHash('sha256').update(payload, 'utf8').digest('hex');
    const rej = rejects.get(`${b.scope}:${b.period}`) ?? { unknownTypeCount: 0, hintSkipped: 0 };
    // 每个 scope×period 只在最后一片上记一次拒收计数，避免重复累加。
    const isLastPart = current.get(`${b.scope}:${b.period}`) === b;
    b.unknownTypeCount = isLastPart ? rej.unknownTypeCount : 0;
    b.hintSkipped = isLastPart ? rej.hintSkipped : 0;
    delete b.overLimit;
    index.push({
      v: 1,
      block: b.block,
      scope: scopeKind(b.scope),
      key: b.key,
      from: b.from,
      to: b.to,
      issues: b.issues,
      sids: b.sids,
      types: b.types,
      count: b.count,
      bytes: b.bytes,
      l1Count: b.l1Count,
      l2Count: b.l2Count,
      l2Bytes: b.l2Bytes,
      unknownTypeCount: b.unknownTypeCount,
      hintSkipped: b.hintSkipped,
      sha256: b.sha256,
      logPath: b.logPath,
      path: b.path,
      seqFrom: b.seqFrom ?? undefined,
      seqTo: b.seqTo ?? undefined,
      carryIn: b.carryIn,
      carryOut: b.carryOut,
    });
  }
  for (const move of moves) writeCarry(move);
  // terms 倒排（I2 派生）：token → [{block, line, seq}]，只来自结构化列/指针，不含正文；随时可按块重建。
  const terms = buildTerms(blocks);
  return { blocks, index, terms, unknownTypeCount, hintSkipped };
}

// ---------------------------------------------------------------------------
// Budget：{bytes, rows, hops} 各自扣减；hints 与 hits 分账（I4）。
// ---------------------------------------------------------------------------
export class Budget {
  constructor({ bytes = MAX_RECALL_BYTES, rows = DEFAULT_ROWS, hops = 1, hintBytes = MAX_RECALL_BYTES, hintRows = 6 } = {}) {
    const cap = (n, max) => Math.max(0, Math.min(Number.isFinite(Number(n)) ? Number(n) : max, max));
    this.hits = {
      bytes: cap(bytes, MAX_RECALL_BYTES),
      rows: Math.max(0, Number.isFinite(Number(rows)) ? Number(rows) : DEFAULT_ROWS),
      hops: cap(hops, 1),
    };
    this.hints = {
      bytes: Math.max(0, Number.isFinite(Number(hintBytes)) ? Number(hintBytes) : MAX_RECALL_BYTES),
      rows: Math.max(0, Number.isFinite(Number(hintRows)) ? Number(hintRows) : 6),
      hops: 0,
    };
  }

  get bytes() { return this.hits.bytes; }
  get rows() { return this.hits.rows; }
  get hops() { return this.hits.hops; }
  get hintBudget() { return this.hints; }

  /** 原子扣减：任一维度不够则一分不扣，返回 false。account: 'hits' | 'hints'。 */
  spend({ bytes = 0, rows = 0, hops = 0 } = {}, account = 'hits') {
    const a = account === 'hints' ? this.hints : this.hits;
    const b = Math.max(0, Number(bytes) || 0);
    const r = Math.max(0, Number(rows) || 0);
    const h = Math.max(0, Number(hops) || 0);
    if (b > a.bytes || r > a.rows || h > a.hops) return false;
    a.bytes -= b;
    a.rows -= r;
    a.hops -= h;
    return true;
  }
}

// ---------------------------------------------------------------------------
// 谓词归一化 + 术语倒排 + 召回（I4/I5）
// ---------------------------------------------------------------------------
const ROLE_NAMES = new Set(['worker', 'reviewer', 'auditor', 'director', 'lead', 'planner', 'implementer', 'tech-lead', 'test', 'maintenance', 'merger']);

function normalizePredicate(query) {
  const q = typeof query === 'string' ? { q: query } : query && typeof query === 'object' ? query : {};
  const raw = str(q.q ?? q.text ?? q.query).trim();
  const lower = raw.toLowerCase();
  if (raw === '') {
    if (q.since || q.until) return { kind: 'time', since: q.since, until: q.until };
    return null;
  }
  if (/^#?\d+$/.test(raw)) return { kind: 'issue', value: raw.replace(/^#/, '') };
  if (/^(s-|cs-|sid:)/.test(raw)) return { kind: 'sid', value: raw.replace(/^sid:/, '') };
  if (ROLE_NAMES.has(lower)) return { kind: 'role', value: lower };
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return { kind: 'time', since: `${raw}T00:00:00.000Z`, until: `${raw}T23:59:59.999Z` };
  }
  if (/^\d+\.\d+$/.test(raw)) return { kind: 'turnstep', value: raw };
  if (raw.includes('/') || raw.includes('\\') || /\.[A-Za-z0-9]{1,8}$/.test(raw)) {
    return { kind: 'path', value: raw.replace(/\\/g, '/').toLowerCase() };
  }
  return { kind: 'text', value: lower };
}

function rowTokens(row) {
  const c = row.columns ?? {};
  const out = new Set();
  const add = (v) => { const s = str(v).toLowerCase(); if (s) out.add(s); };
  add(c.issue); if (c.issue) add(`#${c.issue}`);
  add(c.sid); add(c.role); add(c.tool); add(c.path); add(c.callId);
  if (c.turn !== null && c.turn !== undefined && c.step !== null && c.step !== undefined) add(`${c.turn}.${c.step}`);
  for (const t of asArray(c.tags)) add(t);
  for (const t of asArray(c.terms)) add(t);
  for (const p of asArray(row.refs?.l2)) { add(p.callId); add(p.kind); }
  return [...out];
}

// terms 倒排（I2 派生）：token → [{block, line, seq}]。只由结构化列/指针生成，不含正文。
function buildTerms(blocks) {
  const terms = Object.create(null);
  for (const b of blocks) {
    const rows = Array.isArray(b?.rows) ? b.rows : [];
    for (let i = 0; i < rows.length; i += 1) {
      for (const tok of rowTokens(rows[i])) {
        if (!terms[tok]) terms[tok] = [];
        terms[tok].push({ block: b.block, line: i + 1, seq: rows[i].seq });
      }
    }
  }
  return terms;
}

function rowMatches(row, pred, q) {
  const c = row.columns ?? {};
  const tok = rowTokens(row);
  const has = (needle) => tok.some((t) => t.includes(needle));
  let hit = true;
  if (pred) {
    if (pred.kind === 'issue') hit = str(c.issue) === pred.value || tok.includes(`#${pred.value}`);
    else if (pred.kind === 'sid') hit = str(c.sid) === pred.value;
    else if (pred.kind === 'role') hit = str(c.role).toLowerCase() === pred.value;
    else if (pred.kind === 'path') hit = has(pred.value);
    else if (pred.kind === 'turnstep') {
      const [t, s] = pred.value.split('.');
      hit = str(c.turn) === t && str(c.step) === s;
    }
    else if (pred.kind === 'text') hit = has(pred.value);
    else if (pred.kind === 'time') {
      const t = Date.parse(row.ts);
      const sinceRaw = pred.since ?? q.since;
      const untilRaw = pred.until ?? q.until;
      const s = sinceRaw ? Date.parse(sinceRaw) : -Infinity;
      const u = untilRaw ? Date.parse(untilRaw) : Infinity;
      hit = Number.isFinite(t) && t >= s && t <= u;
    }
  }
  if (q.issue !== undefined && q.issue !== null && q.issue !== '' && str(c.issue) !== str(q.issue).replace(/^#/, '')) hit = false;
  if (q.sid && str(c.sid) !== str(q.sid)) hit = false;
  if (q.since && !(Date.parse(row.ts) >= Date.parse(q.since))) hit = false;
  if (q.until && !(Date.parse(row.ts) <= Date.parse(q.until))) hit = false;
  return hit;
}

function scopeKeyOf(row) {
  const block = str(row.__block);
  if (block) {
    const i = block.lastIndexOf(':');
    if (i > 0) return block.slice(0, i);
  }
  const c = row.columns ?? {};
  const issue = str(c.issue).replace(/^#/, '');
  if (issue) return `i-${issue}`;
  const sid = str(c.sid);
  if (sid) return `s-${sid}`;
  return 'ws';
}

function expandTargetMatches(row, target) {
  const c = row.columns ?? {};
  if (/^\d+$/.test(target)) return String(row.seq ?? '') === target;
  if (/^\d+\.\d+$/.test(target)) {
    const [t, s] = target.split('.');
    return str(c.turn) === t && str(c.step) === s;
  }
  const lower = target.toLowerCase();
  const ids = [c.callId, ...asArray(row.refs?.l2).map((p) => p?.callId)];
  return ids.some((v) => str(v).toLowerCase() === lower);
}

function edgeKeys(row) {
  const c = row.columns ?? {};
  const scope = scopeKeyOf(row);
  const keys = [];
  const add = (kind, value) => {
    if (value === '' || value === null || value === undefined) return;
    keys.push(`${scope}|${kind}:${value}`);
  };
  if (c.turn !== null && c.turn !== undefined && c.step !== null && c.step !== undefined) add('turn-step', `${c.turn}.${c.step}`);
  if (c.callId) add('callId', c.callId);
  if (c.issue) add('issue', c.issue);
  if (c.sid) add('sid', c.sid);
  if (c.ts) add('ts', c.ts);
  for (const p of asArray(row.refs?.l2)) if (p.callId) add('callId', p.callId);
  for (const s of asArray(row.refs?.sourceEventSeqs)) add('src', s);
  return keys;
}

/**
 * 一跳关系扩展（I4：hops 上限 1，预算不够时不扩展）。
 * 入参：hits（已命中行），rows（全部候选行），budget；可选 { hops = 1 }（>1 会被限成 1）。
 * 关系：ts 邻域（同 scope 内前后各 1 行）、turn-step、callId/l2、issue/sid、sourceEventSeqs；边键带 scope 前缀。
 * 返回合并去重后的行数组（不改原 hits 数组）。
 */
export function expand(hits, rows, budget, { hops = 1 } = {}) {
  const base = Array.isArray(hits) ? hits.slice() : [];
  const pool = Array.isArray(rows) ? rows : [];
  const b = budget instanceof Budget ? budget : new Budget();
  const hopRaw = hops === undefined || hops === null || hops === '' ? 1 : Number(hops);
  const want = Math.min(Math.max(0, Number.isFinite(hopRaw) ? hopRaw : 1), 1); // 硬上限 1 跳；0 表示关闭扩展
  if (want <= 0) return base;
  if (!b.spend({ hops: want }, 'hits')) return base;
  const seenRows = new Set(base.map((h) => h.__key ?? `${h.__block ?? ''}|${h.seq}|${h.refs?.sub ?? ''}|${h.line ?? ''}`));
  const keys = new Set();
  for (const h of base) for (const k of edgeKeys(h)) keys.add(k);
  // ts 前后邻域：按 ts 升序排序后取命中行前后各 1 行。
  const ordered = pool.slice().sort((a, c) => String(a.ts ?? '').localeCompare(String(c.ts ?? '')));
  const groups = new Map();
  for (const r of ordered) {
    const s = scopeKeyOf(r);
    let g = groups.get(s);
    if (!g) { g = { list: [], pos: new Map() }; groups.set(s, g); }
    g.pos.set(r, g.list.length);
    g.list.push(r);
  }
  const out = base.slice();
  // 每新增一行从同一预算扣 rows（原子扣减；扣不下就停）。
  const addRow = (r) => {
    const k = r.__key ?? `${r.__block ?? ''}|${r.seq}|${r.refs?.sub ?? ''}|${r.line ?? ''}`;
    if (seenRows.has(k)) return false;
    if (!b.spend({ rows: 1 }, 'hits')) return false;
    out.push(r);
    seenRows.add(k);
    return true;
  };
  for (const h of base) {
    if (b.hits.rows <= 0) break;
    const g = groups.get(scopeKeyOf(h));
    if (!g) continue;
    const i = g.pos.get(h);
    if (i === undefined) continue;
    for (const j of [i - 1, i + 1]) {
      if (b.hits.rows <= 0) break;
      const nb = g.list[j];
      if (!nb) continue;
      addRow(nb);
    }
  }
  if (b.hits.rows > 0) {
    for (const r of pool) {
      if (b.hits.rows <= 0) break;
      const k = r.__key ?? `${r.__block ?? ''}|${r.seq}|${r.refs?.sub ?? ''}|${r.line ?? ''}`;
      if (seenRows.has(k)) continue;
      if (!edgeKeys(r).some((x) => keys.has(x))) continue;
      addRow(r);
    }
  }
  return out;
}

function previewOf(row) {
  const c = row.columns ?? {};
  const bits = [`[${row.layer}]`, str(row.kind ?? row.type), c.ts ? str(c.ts) : '', c.issue ? `#${c.issue}` : '', c.sid ? str(c.sid) : '', c.tool ? `tool=${c.tool}` : ''];
  const textBits = uniq([...asArray(c.tags), ...asArray(c.terms)]).slice(0, 6);
  if (textBits.length) bits.push(textBits.join(','));
  const s = Array.from(bits.filter(Boolean).join(' '));
  return s.slice(0, 200).join('');
}

function hitOf(row) {
  const len = Number(row.len) || 0;
  const hit = {
    block: row.__block,
    line: row.line,
    seq: row.seq,
    ts: row.ts,
    layer: row.layer,
    kind: row.kind,
    type: row.type,
    len,
    surface: row.columns?.surface || 'current',
    columns: row.columns,
    refs: row.refs,
    preview: previewOf(row),
    derived: true,
    path: row.__path ? `${row.__path}:${row.line}` : undefined,
  };
  if (len > MAX_INLINE_BYTES) {
    hit.first200 = hit.preview;
    hit.segments = [{ offset: 0, len: Math.min(len, MAX_RECALL_BYTES) }];
  }
  if (Array.isArray(row.refs?.l2) && row.refs.l2.length) hit.l2 = row.refs.l2;
  if (hit.path === undefined) delete hit.path;
  return hit;
}

/**
 * 响应整体封顶：Budget 的「单 query 总字节」按 JSON.stringify(out) 的完整字节算
 * （命中数组的逗号/方括号、信封字段、l2Pointers、remainingSeq 全部计入）。
 * 命中优先：超限时先让 remainingSeq，再让 l2Pointers / catalog / hintBudget，最后才从尾部退命中；
 * 退掉的命中记 TRUNCATED，并在剩余空间内回填 seq 指针。
 */
function fitResponse(out, cap) {
  const size = () => byteLen(out);
  if (size() <= cap) return out;
  const removedSeqs = [];
  if (Array.isArray(out.remainingSeq)) {
    while (out.remainingSeq.length && size() > cap) removedSeqs.unshift(out.remainingSeq.pop());
    if (!out.remainingSeq.length) delete out.remainingSeq;
  }
  if (Array.isArray(out.l2Pointers)) {
    while (out.l2Pointers.length && size() > cap) out.l2Pointers.pop();
    if (!out.l2Pointers.length) delete out.l2Pointers;
  }
  if (Array.isArray(out.catalog)) {
    while (out.catalog.length && size() > cap) out.catalog.pop();
  }
  if (out.hintBudget && size() > cap) delete out.hintBudget;
  const droppedSeqs = [];
  while (Array.isArray(out.hits) && out.hits.length && size() > cap) {
    const h = out.hits.pop();
    if (h && h.seq !== undefined && h.seq !== null) droppedSeqs.unshift(h.seq);
    out.truncated = 'TRUNCATED';
  }
  const pointers = [...droppedSeqs, ...removedSeqs];
  if (pointers.length) {
    out.truncated = 'TRUNCATED';
    const seqs = Array.isArray(out.remainingSeq) ? out.remainingSeq : [];
    out.remainingSeq = seqs;
    for (const s of pointers) {
      out.remainingSeq.push(s);
      if (size() > cap) { out.remainingSeq.pop(); break; }
    }
    if (!out.remainingSeq.length) delete out.remainingSeq;
  }
  return out;
}

/**
 * 唯一召回出口（I4/I5）。
 * query: 字符串（一个词 → 一个谓词）或 {q|text, issue?, sid?, since?, until?, layer?, hops?, full?, surface?}
 * ctx: { index, blocks, budget, events?, hints? }
 * 返回 { hits, layer, surface, hops, l2Pointers?, degraded?, truncated?, remainingSeq?, hintBudget? }。
 * - 默认 layer='L1'；显式 layer=2|'2'|'L2'|'l2'|l2:true|expand 才返回 L2 行。
 * - l2Pointers 只由一跳扩展新增的 L2 行生成；hops:0 关闭扩展，不带 l2Pointers（L1 命中自带的 refs.l2 见 hit.l2）。
 * - 命中为空/无块 → 显式 L0 兜底（layer:'L0', degraded:'L0 only'），不混成 L1/L2。
 * - 单 query 总字节 ≤ Budget（预算上限 MAX_RECALL_BYTES）；超限 → truncated:'TRUNCATED' + remainingSeq。
 * - 不返回 R2 用法说明文本（R2 只由 renderReminder('R2', ...) 显式输出）。
 */
export function recall(query, ctx = {}) {
  const q = typeof query === 'string' ? { q: query } : query && typeof query === 'object' ? { ...query } : {};
  for (const k of ['layer', 'hops', 'surface', 'full', 'l2', 'expand']) {
    if (q[k] === undefined && ctx[k] !== undefined) q[k] = ctx[k];
  }
  const index = Array.isArray(ctx.index) ? ctx.index : [];
  const blocks = Array.isArray(ctx.blocks) ? ctx.blocks : [];
  const budget = ctx.budget instanceof Budget ? ctx.budget : new Budget(ctx.budget ?? {});
  const budgetCap = budget.hits.bytes;
  const surface = str(q.surface ?? 'current') || 'current';
  const expandRaw = q.expand;
  const expandTarget = expandRaw !== undefined && expandRaw !== null && expandRaw !== true && expandRaw !== false && expandRaw !== ''
    ? str(expandRaw).trim() : '';
  const layerRaw = typeof q.layer === 'string' ? q.layer.trim().toLowerCase() : q.layer;
  const wantLayer = layerRaw === 2 || layerRaw === '2' || layerRaw === 'l2' || q.l2 === true || q.expand === true || expandTarget ? 'L2' : 'L1';
  const pred = normalizePredicate(q);
  const mode = normalizeMode(q.mode ?? ctx.mode);
  const modeInfo = ctx.modeInfo && typeof ctx.modeInfo === 'object' ? ctx.modeInfo : null;
  const modeExtra = {};
  let modeDegrade = '';
  if (modeInfo) {
    if (modeInfo.modeRequested !== undefined) modeExtra.modeRequested = String(modeInfo.modeRequested);
    if (modeInfo.modeUsed !== undefined) modeExtra.modeUsed = String(modeInfo.modeUsed);
    if (modeInfo.degraded !== undefined && modeInfo.degraded !== null && modeInfo.degraded !== '') {
      modeDegrade = String(modeInfo.degraded);
    }
  }
  let sem = null;
  if (mode !== 'lexical') {
    sem = ctx.semantic && typeof ctx.semantic === 'object' ? ctx.semantic : null;
    if (!sem || !Array.isArray(sem.queryVector) || !sem.queryVector.length
      || !sem.vectors || typeof sem.vectors.get !== 'function') {
      const err = new Error(`模式 ${mode} 缺少预计算语义向量（应由 memory-blocks-read 的异步多模式入口取向量并同步 sidecar）`);
      err.code = 'SEMANTIC_UNAVAILABLE';
      throw err;
    }
  }

  const rows = [];
  const rowAt = new Map();
  for (const b of blocks) {
    for (let i = 0; i < (b.rows?.length ?? 0); i += 1) {
      const r = b.rows[i];
      const pos = rows.length;
      rows.push({ ...r, __block: b.block, __path: b.path, line: i + 1, __key: `${b.block}|${i + 1}|${r.seq}|${r.refs?.sub ?? ''}` });
      rowAt.set(`${b.block}|${i + 1}`, pos);
    }
  }
  const fallback = (extra = {}) => {
    const degParts = ['L0 only', modeDegrade].filter(Boolean);
    return fitResponse({
      hits: [],
      layer: 'L0',
      surface,
      degraded: degParts.join('; '),
      hops: 0,
      catalog: index.slice(-5).reverse().map((x) => x.block),
      ...modeExtra,
      ...extra,
    }, budgetCap);
  };
  if (!rows.length) return fallback();

  const rowKey = (r) => r.__key ?? `${r.__block ?? ''}|${r.seq}|${r.refs?.sub ?? ''}|${r.line ?? ''}`;
  const byRecency = (a, c) => String(a.ts ?? '').localeCompare(String(c.ts ?? ''))
    || Number(a.seq ?? 0) - Number(c.seq ?? 0) || Number(a.line ?? 0) - Number(c.line ?? 0);
  const lexSelected = new Set();
  // terms 倒排命中（I2）：结构化谓词先从 token → block:line 取候选行，再走同一 surface + 完整谓词过滤；
  // 时间/空谓词无倒排键，才退回全行扫描。ctx.terms 缺省时按块现建（同一纯派生规则）。
  const terms = ctx.terms && typeof ctx.terms === 'object' ? ctx.terms : buildTerms(blocks);
  let candidates = null;
  if (pred && pred.kind !== 'time') {
    const wanted = new Set();
    const take = (entries) => {
      for (const e of asArray(entries)) {
        const i = rowAt.get(`${e?.block}|${e?.line}`);
        if (i !== undefined) wanted.add(i);
      }
    };
    if (pred.kind === 'text' || pred.kind === 'path') {
      for (const tok of Object.keys(terms)) if (tok.includes(pred.value)) take(terms[tok]);
    } else if (pred.kind === 'issue') {
      for (const tok of Object.keys(terms)) {
        if (tok === pred.value || tok === `#${pred.value}` || tok.includes(`#${pred.value}`)) take(terms[tok]);
      }
    } else {
      take(terms[str(pred.value).toLowerCase()]);
    }
    candidates = [...wanted];
  }
  if (mode === 'lexical' || mode === 'hybrid') {
    const scan = candidates ?? rows.map((_, i) => i);
    for (const i of scan) {
      const row = rows[i];
      if (!row || row.columns?.surface !== surface) continue;
      // hybrid 的 seed 评分与 topK 一样只在目标层内进行（#341）；lexical 保持既有全层 seed（无 topK 截断）。
      if (mode === 'hybrid' && row.layer !== wantLayer) continue;
      if (expandTarget && !expandTargetMatches(row, expandTarget)) continue;
      if (!rowMatches(row, pred, q)) continue;
      lexSelected.add(i);
    }
  }
  // 非 lexical：语义只影响 seed 召回与排序，确定性过滤（surface/expand/q 结构化过滤）一律保留。
  // 自由文本谓词在 semantic/hybrid 下不再强制词面命中；issue/sid/since/until/path/role 等照常生效。
  const scoreByRow = new Map();
  let seedIdx = [...lexSelected];
  if (mode !== 'lexical') {
    const predStructural = pred && pred.kind === 'text' ? null : pred;
    const sims = new Map();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || row.columns?.surface !== surface) continue;
      // 层过滤必须在评分与 topK 截断之前（#341）：否则高相似度的他层行会占满 topK，目标层被挤空。
      if (row.layer !== wantLayer) continue;
      if (expandTarget && !expandTargetMatches(row, expandTarget)) continue;
      if (!rowMatches(row, predStructural, q)) continue;
      const vec = sem.vectors.get(vectorCacheKey(row));
      if (!Array.isArray(vec)) continue;
      const sim = cosine(sem.queryVector, vec);
      if (Number.isFinite(sim)) sims.set(i, sim);
    }
    const topK = Math.max(1, Math.trunc(Number(sem.topK) || 20));
    const minScore = Number.isFinite(Number(sem.minScore)) ? Number(sem.minScore) : 0;
    const wL = Number.isFinite(Number(sem.lexicalWeight)) ? Number(sem.lexicalWeight) : 0.5;
    const wS = Number.isFinite(Number(sem.semanticWeight)) ? Number(sem.semanticWeight) : 0.5;
    const semSorted = [...sims.entries()]
      .filter(([, s]) => s >= minScore)
      .sort((a, b) => b[1] - a[1] || byRecency(rows[a[0]], rows[b[0]]));
    const topSem = new Map(semSorted.slice(0, topK));
    if (mode === 'semantic') {
      for (const [i, s] of topSem) scoreByRow.set(rows[i], s);
      seedIdx = [...topSem.keys()];
    } else {
      const union = new Set([...lexSelected]);
      for (const i of topSem.keys()) union.add(i);
      for (const i of union) {
        const score = wL * (lexSelected.has(i) ? 1 : 0) + wS * (topSem.has(i) ? topSem.get(i) : 0);
        scoreByRow.set(rows[i], score);
      }
      seedIdx = [...union];
    }
  }
  const seedRows = seedIdx.map((i) => rows[i]).filter((r) => r && r.columns?.surface === surface);
  if (!seedRows.length) return fallback();

  // 一跳扩展（hops 请求 >1 仍限 1 跳；Budget.hops 扣完就不再扩展）。
  // 先为种子命中扣 bytes+rows，剩余预算再给扩展；expand 新增行已扣 rows，命中侧只补扣 bytes，
  // 同一行不重复扣 rows，且扩展不会把种子命中挤成 0 条。
  const seeds = [];
  const seedKeys = new Set();
  for (const r of seedRows) {
    const k = rowKey(r);
    if (seedKeys.has(k)) continue;
    seedKeys.add(k);
    seeds.push(r);
  }
  if (mode === 'lexical') seeds.sort(byRecency);
  else seeds.sort((a, c) => (scoreByRow.has(c) ? scoreByRow.get(c) : -Infinity) - (scoreByRow.has(a) ? scoreByRow.get(a) : -Infinity) || byRecency(a, c));

  const hitRows = [];
  const remainingSeq = [];
  let truncated = false;
  const chargeHit = (row, withRows) => {
    const hit = hitOf(row);
    // 双重上限取大：既按行长度估算封顶，又保证返回 hit 的序列化字节真 ≤ 扣账字节。
    const lenCost = Math.min(Math.max(1, Number(row.len) || 1), q.full === true ? MAX_RECALL_BYTES : MAX_INLINE_BYTES);
    const cost = Math.max(byteLen(hit), lenCost);
    if (!budget.spend(withRows ? { bytes: cost, rows: 1 } : { bytes: cost }, 'hits')) return false;
    hitRows.push({ row, hit });
    return true;
  };

  // 按层截断：默认 L1；L2 显式才把 L2 行作为 hits（种子仍取全层命中，一跳扩展到 L2）。
  const seedPriority = seeds.filter((r) => r.layer === wantLayer);
  for (let i = 0; i < seedPriority.length; i += 1) {
    if (!chargeHit(seedPriority[i], true)) {
      truncated = true;
      for (const rest of seedPriority.slice(i)) remainingSeq.push(rest.seq);
      break;
    }
  }

  const hopRaw = q.hops === undefined || q.hops === null || q.hops === '' ? (expandTarget ? 0 : 1) : Number(q.hops);
  const wantHops = Math.min(Math.max(0, Number.isFinite(hopRaw) ? hopRaw : 1), 1);
  let usedHops = 0;
  let expanded = seeds;
  if (wantHops === 1 && budget.hits.hops >= 1 && budget.hits.rows > 0 && budget.hits.bytes > 0) {
    expanded = expand(seeds, rows.filter((r) => r.columns?.surface === surface), budget, { hops: 1 });
    usedHops = 1;
  }
  const expandedNew = expanded.filter((r) => !seedKeys.has(rowKey(r))).sort(byRecency);
  // expand 新增的每一行已在 expand 内扣过 1 行 rows；后续命中 bytes 不得再扣 rows。
  for (let i = 0; i < expandedNew.length; i += 1) {
    const row = expandedNew[i];
    if (row.layer !== wantLayer) continue;
    if (!chargeHit(row, false)) {
      truncated = true;
      for (const rest of expandedNew.slice(i)) if (rest.layer === wantLayer) remainingSeq.push(rest.seq);
      break;
    }
  }

  // L2 指针也是响应体的一部分：与 hits 同扣一份预算（命中已先扣，指针不会挤掉命中），
  // 扣不下就标 TRUNCATED 并把对应 seq 记入 remainingSeq，避免无上限膨胀。
  // 指针只取一跳扩展新增的 L2 行：hops:0 关闭扩展即无指针；直接命中的 L2 种子行由 layer 契约决定（默认 L1 不返回）。
  const l2Pointers = [];
  let pointerCut = false;
  if (wantLayer === 'L1' && usedHops === 1) {
    for (const r of expandedNew) {
      if (r.layer !== 'L2') continue;
      const p = { block: r.__block, line: r.line, seq: r.seq, kind: r.kind, len: Number(r.len) || 0 };
      if (pointerCut || !budget.spend({ bytes: Math.max(1, byteLen(p) + 2) }, 'hits')) {
        pointerCut = true;
        truncated = true;
        remainingSeq.push(r.seq);
        continue;
      }
      l2Pointers.push(p);
    }
  }

  if (mode === 'lexical') hitRows.sort((a, c) => byRecency(a.row, c.row));
  else hitRows.sort((a, c) => (scoreByRow.has(c.row) ? scoreByRow.get(c.row) : -Infinity) - (scoreByRow.has(a.row) ? scoreByRow.get(a.row) : -Infinity) || byRecency(a.row, c.row));
  const hits = hitRows.map((x) => x.hit);
  if (!hits.length && !truncated) {
    // 空命中（含只有 L2、默认 L1 且一跳只带出 L2 指针的情况）→ 显式 L0 兜底，
    // 不返回「hits 空却标 L1」的半层响应；预算截断导致 hits 为空不算空命中（走 TRUNCATED）。
    return fallback();
  }

  const out = {
    hits,
    layer: wantLayer,
    surface,
    hops: usedHops,
    ...modeExtra,
  };
  if (modeDegrade) out.degraded = out.degraded ? `${out.degraded}; ${modeDegrade}` : modeDegrade;
  if (truncated) {
    out.truncated = 'TRUNCATED';
    out.remainingSeq = uniq(remainingSeq.map((x) => str(x))).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  }
  if (l2Pointers.length) out.l2Pointers = l2Pointers;
  if (Array.isArray(ctx.hints) && ctx.hints.length) {
    const hintBytes = ctx.hints.reduce((n, line) => n + byteLen(line), 0);
    const hintRows = ctx.hints.length;
    // hints 与 hits 分账（I4）：只从 hints 账本扣，扣不下也不影响 hits。
    budget.spend({ bytes: hintBytes, rows: hintRows }, 'hints');
  }
  if (budget.hints.bytes !== MAX_RECALL_BYTES || budget.hints.rows !== 6) {
    out.hintBudget = { ...budget.hints };
  }
  return fitResponse(out, budgetCap);
}

// ---------------------------------------------------------------------------
// renderReminder：分层提醒唯一装配点
// ---------------------------------------------------------------------------
function commandQuery(keyword) {
  return `${COMMANDS.QUERY} ${COMMANDS.Q} "${keyword}"`;
}

/**
 * renderReminder(phase, stats) → string[]（数组上附 hintLayer/shown/total/truncated/bytes）。
 * - phase 只读枚举 HINT_PHASES（'R0'|'R1'|'R2'）；非法值返回 []。
 * - R0 ≤3 行：规模（块数/时间跨度，按块粒度派生，行数变化不改变文本）+ 入口 + `--catalog`。
 * - R1 ≤3 行：最近 3 块目录（shown/total/truncated）+ 层义 + 可查列/一跳边。
 * - R2 仅在 stats.guide===true 或 stats.fullFirst===true（--guide/首次 --full）显式输出。
 * - 命令名全部从 COMMANDS 生成；stats.tags/自由文本只忽略，不参与准入。
 * - stats.hintBudget 若给了 Budget，提醒字节从 hints 分账扣，不动 hits。
 */
export function renderReminder(phase, stats = {}) {
  const out = [];
  const attach = (shown = 0, total = 0, truncated = false) => {
    // hintBudget 独立分账（R2 零 Budget）：按行前缀扣，扣不下就丢整行并标 truncated。
    const hb = phase !== 'R2' && stats && stats.hintBudget && typeof stats.hintBudget.spend === 'function'
      ? stats.hintBudget : null;
    let dropped = false;
    if (hb) {
      while (out.length) {
        const bytes = out.reduce((n, line) => n + byteLen(line), 0);
        if (hb.spend({ bytes, rows: out.length }, 'hints')) break;
        out.pop();
        dropped = true;
      }
    }
    // 元数据挂成不可枚举属性：数组仍按 string[] 参与 deepEqual/JSON，不污染行内容。
    Object.defineProperties(out, {
      hintLayer: { value: phase, enumerable: false },
      shown: { value: shown, enumerable: false },
      total: { value: total, enumerable: false },
      truncated: { value: truncated || dropped, enumerable: false },
      bytes: { value: out.reduce((n, line) => n + byteLen(line), 0), enumerable: false },
    });
    return out;
  };
  if (!HINT_PHASES.includes(phase)) return attach();
  const s = stats && typeof stats === 'object' ? stats : {};
  if (phase === 'R2') {
    if (!(s.guide === true || s.fullFirst === true)) return attach();
    out.push(`[R2] 预算：MAX_INLINE_BYTES=${MAX_INLINE_BYTES} / MAX_RECALL_BYTES=${MAX_RECALL_BYTES} / preview ≤200 字；超限报 TRUNCATED 并按段回取`);
    out.push(`[R2] 显式：${COMMANDS.EXPAND} <seq|turn.step|callId> 展开工具组；${COMMANDS.FULL} <seq> 整行；${COMMANDS.META} <seq> 请求头/prompt 快照；${COMMANDS.LAYER} 2 显式 L2`);
    out.push(`[R2] 过滤：${COMMANDS.NO_REMINDERS} 排除 <system-reminder>；${COMMANDS.CARRY} N 顺带读前块尾 N 行；兜底显式 degraded:"L0 only"`);
    return attach(out.length, out.length, false);
  }
  const idx = (Array.isArray(s.index) ? s.index : Array.isArray(s) ? s : []).slice();
  const total = idx.length;
  if (phase === 'R0') {
    // 规模只按块粒度派生：只取块号里的时间（period）与块数，不读行数/字节数 → 块号不变则 R0 逐字相同。
    const periods = idx.map((x) => {
      const b = str(x.block);
      const m = /:(\d{4})(\d{2})/.exec(b);
      return m ? `${m[1]}-${m[2]}` : '';
    }).filter(Boolean).sort();
    const span = periods.length ? `${periods[0]}–${periods[periods.length - 1]}` : '—';
    out.push(`[R0] 记忆块：${total} 块 / 时间跨度 ${span}（原文本落盘，不占上下文）`);
    out.push(`[R0] 入口：${commandQuery('<关键词>')}（默认前 20 条 + preview、按 seq 回取整行）`);
    out.push(`[R0] 展开：${COMMANDS.CATALOG}`);
    return attach(0, total, false);
  }
  // R1
  const recent = idx.slice(-3).reverse();
  const shown = recent.length;
  const truncated = total > shown;
  const rowCount = idx.reduce((n, x) => n + (Number(x.count) || 0), 0);
  const catalog = recent.map((x) => `${x.block} seq ${x.seqFrom ?? '?'}–${x.seqTo ?? '?'} ${x.from ?? ''}~${x.to ?? ''}`).join('；');
  out.push(`[R1] 目录 最近 ${shown} 块（shown=${shown}/total=${total}/truncated=${truncated}，M 行=${rowCount}）：${catalog || '（无）'}`);
  out.push('[R1] 层义：L0 精简历史 / L1 叙事(含 reasoning) / L2 工具调用(按 turn.step.callId)');
  out.push(`[R1] 可查列 layer/ts/surface/issue/sid/callId；一跳边 ${RELATIONS.join(',')}`);
  return attach(shown, total, truncated);
}

// ---------------------------------------------------------------------------
// 自检：node lib/memory-blocks.js（I1–I6，逐条 assert，失败即 throw）
// ---------------------------------------------------------------------------
function selfCheck() {
  const assert = (cond, label) => { if (!cond) throw new Error(`memory-blocks self-check failed: ${label}`); };
  const ev = (seq, type, extra = {}) => ({
    seq, ts: '2026-12-15T10:00:00.000Z', type, issue: '291', sid: 's-1',
    ...extra,
  });

  // I1 块/索引无正文（只有 seq 引用 + 统计），preview 现算。
  const secret = '机密正文_不落块索引_9f3a';
  const eventsI1 = [
    ev(1, 'user/message', { data: { role: 'user', content: [{ type: 'text', text: secret }] }, terms: ['合并失败'] }),
  ];
  const p1 = project(eventsI1);
  assert(!JSON.stringify(p1.blocks).includes(secret) && !JSON.stringify(p1.index).includes(secret), 'I1 block/index must not contain body');
  assert(p1.blocks[0].rows[0].len > 0, 'I1 user/message len from data.content (#319)');
  const r1 = recall('合并失败', { index: p1.index, blocks: p1.blocks });
  assert(r1.hits.length === 1 && r1.hits[0].derived === true && r1.hits[0].preview.includes('L1'), 'I1 preview must be derived on recall');

  // I2 project 纯确定性、重建幂等。
  const eventsI2 = [
    ev(1, 'user/message', { terms: ['alpha'] }),
    ev(2, 'assistant/message', { data: { message: { content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'ans' }] } } }),
    ev(3, 'tool/call', { turn: 1, step: 1, callId: 'call_a', tool: 'pwsh' }),
  ];
  const snapshot = JSON.stringify(eventsI2);
  const a = project(eventsI2);
  const b = project(eventsI2);
  assert(JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(eventsI2) === snapshot, 'I2 project deterministic/idempotent/pure');

  // I3 正向准入：request/header(162553B)、system/message(20492B) 被拒且 unknownTypeCount+1；derived 零索引 hintSkipped+1。
  const bigMeta = ev(10, 'request/header', { len: 162553, data: { header: 'x'.repeat(162553) } });
  const bigSys = ev(11, 'system/message', { len: 20492, data: { message: { content: [{ type: 'text', text: 'y'.repeat(20492) }] } } });
  const derivedHint = ev(12, 'user/message', { hintLayer: 'R0', terms: ['should-not-index'] });
  const p3 = project([ev(1, 'user/message', { terms: ['ok'] }), bigMeta, bigSys, derivedHint]);
  assert(p3.unknownTypeCount === 2 && p3.hintSkipped === 1, 'I3 metadata rejected counted, derived skipped');
  assert(!JSON.stringify(p3.blocks).includes('should-not-index'), 'I3 derived hint zero index');
  assert(classify(bigMeta).admitted === false && classify(bigSys).admitted === false, 'I3 metadata classify false');

  // I4 单 query 总字节 ≤ Budget，超限 TRUNCATED + remainingSeq，hops ≤1。
  const l2Events = [];
  for (let g = 1; g <= 10; g += 1) {
    l2Events.push(ev(100 + g, 'tool/call', { turn: g, step: 1, callId: `call_${g}`, tool: 'pwsh', len: 5000, terms: ['needle'] }));
    l2Events.push(ev(200 + g, 'tool/result', { turn: g, step: 1, callId: `call_${g}`, tool: 'pwsh', len: 5000, terms: ['needle'] }));
  }
  const p4 = project(l2Events);
  const budget = new Budget({ bytes: 20000, rows: 50, hops: 1 });
  const r4 = recall({ q: 'needle', layer: 2, hops: 5 }, { index: p4.index, blocks: p4.blocks, budget });
  const totalBytes = r4.hits.reduce((n, h) => n + Math.max(1, h.len), 0);
  assert(totalBytes <= 20000 && r4.truncated === 'TRUNCATED' && Array.isArray(r4.remainingSeq) && r4.remainingSeq.length > 0, 'I4 budget+TRUNCATED+remainingSeq');
  assert(r4.hops <= 1 && budget.hits.hops >= 0, 'I4 hops ≤1');

  // I5 L0 兜底显式 layer+degraded；L1/L2 带 layer+surface。
  const rL0 = recall('没有任何命中的词', { index: p1.index, blocks: p1.blocks });
  assert(rL0.layer === 'L0' && rL0.degraded === 'L0 only' && rL0.surface === 'current', 'I5 L0 fallback explicit');
  const rL1 = recall('合并失败', { index: p1.index, blocks: p1.blocks });
  assert(rL1.layer === 'L1' && rL1.surface === 'current' && !JSON.stringify(rL1).includes('--guide'), 'I5 L1 explicit layer/surface, no R2 text');
  const rL2 = recall({ q: 'needle', layer: 'L2' }, { index: p4.index, blocks: p4.blocks, budget: new Budget({ bytes: 32768, rows: 50 }) });
  assert(rL2.layer === 'L2' && rL2.surface === 'current', 'I5 L2 explicit layer/surface');

  // I6 根唯一：写侧 cwd 在副本、读侧 root 在主仓同根；a/../b 不越界。
  const main = 'C:/repo';
  const wt = 'C:/repo/.Concerto/worktrees/issue-291';
  const rootA = resolveArchiveRoot({ cwd: wt });
  const rootB = resolveArchiveRoot({ cwd: wt, root: main });
  const rootC = resolveArchiveRoot({ cwd: main, root: main });
  const rootD = resolveArchiveRoot({ cwd: `${wt}/a/../b/`, root: main });
  assert(rootA === `${main}/.Concerto/memory/archive` && rootB === rootA && rootC === rootA && rootD === rootA, 'I6 same archive root');
  assert(isWithin(main, 'a/../b') === true && isWithin(main, '../outside') === false, 'I6 a/../b containment');

  // 提醒层：R0/R1/R2 行数与 hintLayer。
  const r0 = renderReminder('R0', { index: p1.index });
  const r1hint = renderReminder('R1', { index: p1.index });
  const r2hidden = renderReminder('R2', { index: p1.index });
  const r2shown = renderReminder('R2', { index: p1.index, guide: true });
  assert(r0.length <= 3 && r1hint.length <= 3 && r0.length + r1hint.length <= 6, 'reminder R0/R1 line budget');
  assert(r0.hintLayer === 'R0' && r1hint.hintLayer === 'R1' && r2hidden.length === 0 && r2shown.length > 0, 'reminder hintLayer + R2 explicit');

  return 'I1–I6 OK';
}

if (process.argv[1] && pathNormalize(process.argv[1]).endsWith('memory-blocks.js')) {
  try {
    const msg = selfCheck();
    console.log(`memory-blocks: ${msg}`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

export { selfCheck, buildTerms };
