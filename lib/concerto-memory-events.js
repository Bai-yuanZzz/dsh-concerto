/**
 * concerto / concerto-memory-events —— 记忆事件流（JSONL，一行一条）。
 *
 * 落盘（见 docs/memory-architecture.md §5/§7）：
 *   <repo>/.Concerto/memory/events/workspace.jsonl          热层：跨会话事件
 *   <repo>/.Concerto/memory/events/sessions/<sid>.jsonl     热层：单会话事件
 *   <repo>/.Concerto/memory/archive/*.jsonl                 冷层：按月归档，只查不删
 *
 * 写入只追加（appendFileSync，单行远小于 PIPE_BUF），读侧容忍坏行（截断/半行直接跳过）。
 * 下沉一律「写归档 → 读回校验行数 → 再重写热层」，绝不就地改归档文件。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { CONCERTO_DIR, MEMORY_DIR, sanitizeId } from './concerto-workspace.js';
import { writeFileAtomicAsync } from './fs-lock.js';
import { canonicalKey, underCanonical } from './path-canonical.js';

export const SUMMARY_MAX = 120;
const HOT_MAX = 200;
const QUERY_LIMIT = 50;

export function eventsDir(root) { return join(root, CONCERTO_DIR, MEMORY_DIR, 'events'); }
export function workspaceEventsFile(root) { return join(eventsDir(root), 'workspace.jsonl'); }
export function sessionsEventsDir(root) { return join(eventsDir(root), 'sessions'); }
export function sessionEventsFile(root, sid) { return join(sessionsEventsDir(root), `${sanitizeId(sid)}.jsonl`); }
export function archiveDir(root) { return join(root, CONCERTO_DIR, MEMORY_DIR, 'archive'); }

/**
 * 记忆根归一：向上找带 `.Concerto` 的目录（多仓工作区里 issue 的 dir 可能是仓库子目录，
 * 写入/读取两侧都过这里，事件才能落在同一个 workspace.jsonl）。找不到返回入参。
 * 不以 `.git` 截断：副本（`.Concerto/worktrees/<id>`，带 `.git` 文件）与多仓子仓（带 `.git` 目录）
 * 都必须归一到主工作区共享的 `.Concerto`；只有盘根（含测试注入的 `rootDir`）下的 `.Concerto`
 * 不算根（裸 `C:\.Concerto` 不吞临时子树）。
 * 命名不叫 resolveMemoryRoot：concerto-workspace.js 已有同名函数（解会话继承链），语义不同。
 *
 * #388：临时沙箱（`tempRoot`，缺省 `os.tmpdir()`）也是边界 —— 输入落在沙箱内时，上溯不得越过沙箱。
 * 理由不是「让 demo 变绿」，而是同一类吞并的第二次显形：Windows 的 TEMP 在用户目录里
 * （`C:\Users\<u>\AppData\Local\Temp`），于是任意 `mkdtemp` 的祖先链上都挂着真实用户库
 * `C:\Users\<u>\.Concerto`，一次 `mkdtemp` + 一次写库就往真实用户库落条目（首次采集被判 merged、
 * 事件写进用户库而读侧读临时目录）。Linux/mac 的 `/tmp` 不在 HOME 下，同一段代码看不到 HOME 的
 * `.Concerto`，所以缺陷只在 win32 显形。比较键一律走 path-canonical（短路径 `WHITE~1`、
 * `C:`/`D:` symlink 两种写法归到同一个键）。
 */
export function resolveMemoryRootDir(p, { rootDir: fakeDiskRoot, tempRoot: fakeTempRoot } = {}) {
  const stop = fakeDiskRoot ? canonicalKey(fakeDiskRoot) : null;
  let cur;
  try { cur = resolve(p); } catch { return p; }
  const sandbox = canonicalKey(fakeTempRoot ?? tmpdir());
  const inSandbox = Boolean(sandbox) && underCanonical(p, sandbox);
  for (;;) {
    const atBoundary = dirname(cur) === cur
      || (stop !== null && canonicalKey(cur) === stop)
      || (inSandbox && canonicalKey(cur) === sandbox);
    if (atBoundary) return p;
    if (existsSync(join(cur, CONCERTO_DIR))) return cur;
    cur = dirname(cur);
  }
}

/** 按字符（码点）截断，中文/emoji 不会被切半个。 */
export function truncate(text, max = SUMMARY_MAX) {
  const chars = Array.from(String(text ?? ''));
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
}

function monthOf(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 7);
}

function readLines(file) {
  try { return readFileSync(file, 'utf8').split(/\r?\n/); } catch { return []; }
}

/** 读一个 JSONL 文件的全部可解析事件；坏行与空行跳过，绝不抛错。 */
function readEvents(file) {
  const out = [];
  for (const line of readLines(file)) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev === 'object') out.push(ev);
    } catch { /* 半行/截断行：跳过 */ }
  }
  return out;
}

async function rewriteLines(file, lines) {
  const text = lines.length ? `${lines.join('\n')}\n` : '';
  // #204：删掉「rename 失败就非原子 writeFile」的降级（那把一次失败换成半截热层）；
  // 共享冲突由原语在预算内重试，超预算整次抛给 rollEvents 的调用方。
  await writeFileAtomicAsync(file, text);
}

/**
 * 追加一条事件。scope='workspace' 落 workspace.jsonl；scope='session' 落 sessions/<sid>.jsonl。
 * `summary` 按字符硬截 120；不传 ts 时用当前时间。返回最终写入的事件对象。
 */
export function appendEvent(root, { scope = 'workspace', sid, ev } = {}) {
  const src = ev && typeof ev === 'object' ? ev : {};
  root = resolveMemoryRootDir(root);
  const target = scope === 'session' ? sessionEventsFile(root, sid) : workspaceEventsFile(root);
  // 非法 ts（Date.parse 得 NaN）不能抛 RangeError：落成当前时间，事件本身比精确时间重要。
  const parsed = src.ts ? new Date(src.ts) : null;
  const ts = parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
  const record = {
    ...src,
    ts,
    summary: truncate(src.summary ?? src.text ?? ''),
  };
  mkdirSync(dirname(target), { recursive: true });
  appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

function pick(ev, sid) {
  return {
    ts: ev.ts,
    role: ev.role,
    issue: ev.issue,
    text: ev.text,
    summary: ev.summary,
    ...(ev.actor !== undefined ? { actor: ev.actor } : {}),
    ...(ev.status !== undefined ? { status: ev.status } : {}),
    ...(Array.isArray(ev.files) && ev.files.length ? { files: ev.files } : {}),
    ...(Array.isArray(ev.repos) && ev.repos.length ? { repos: ev.repos } : {}),
    ...(sid ? { sid } : {}),
  };
}

function normRepo(value) {
  return String(value ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * 仓库维度（#33）：要过滤时，事件自带的 repos 为空 = 「通用」，仍算命中；
 * 有值则按交集。`want` 为空 = 不过滤（保持 #21/#22 的全部行为）。
 */
function matchRepos(ev, want) {
  if (!want.length) return true;
  const own = (Array.isArray(ev?.repos) ? ev.repos : []).map(normRepo).filter(Boolean);
  return own.length === 0 || own.some((r) => want.includes(r));
}

/** 热层尾部 n 条，最新在前。传 `repos` 时按仓库收窄（空 repos 的事件按通用保留）。 */
export function readRecentEvents(root, n = 3, { scope = 'workspace', sid, repos } = {}) {
  root = resolveMemoryRootDir(root);
  const file = scope === 'session' ? sessionEventsFile(root, sid) : workspaceEventsFile(root);
  const want = (Array.isArray(repos) ? repos : []).map(normRepo).filter(Boolean);
  const events = readEvents(file).filter((ev) => matchRepos(ev, want));
  const count = Number(n) > 0 ? Number(n) : 3;
  return events.slice(-count).reverse().map((ev) => pick(ev, scope === 'session' ? sid : undefined));
}

/**
 * 全部原始事件（不裁剪、不去重）：热层 + 同 scope 的冷层归档文件。
 * 只读热层会让 rollEvents 下沉后的事件凭空消失（指标变小甚至 unknown），所以冷层必须一起读。
 */
export function readAllEvents(root, { scope = 'workspace', sid } = {}) {
  root = resolveMemoryRootDir(root);
  const files = [scope === 'session' ? sessionEventsFile(root, sid) : workspaceEventsFile(root)];
  try {
    const prefix = scope === 'session' ? `session-${sanitizeId(sid)}-` : 'workspace-';
    for (const name of readdirSync(archiveDir(root)).sort()) {
      if (name.endsWith('.jsonl') && name.startsWith(prefix)) files.push(join(archiveDir(root), name));
    }
  } catch { /* 无冷层目录 */ }
  return files.flatMap((file) => readEvents(file));
}

/**
 * 穿透查询：热层（workspace + 全部 sessions）+ 冷层 archive/*.jsonl。
 * since/until 为时间边界（含），非法时间串忽略该边界（并挂 `warn` 到返回数组上）；
 * issue 精确匹配；text 对 text+summary 做大小写不敏感子串匹配。
 * 结单会同时写 workspace 与 session 两份，这里按 issue|text 去重（workspace 优先），
 * 否则一次结单会占掉两条 limit。结果按 ts 倒序合并，默认上限 50。
 */
export function queryEvents(root, { since, until, issue, text, limit, repos, sid } = {}) {
  root = resolveMemoryRootDir(root);
  const files = [workspaceEventsFile(root)];
  try {
    for (const name of readdirSync(sessionsEventsDir(root))) {
      if (name.endsWith('.jsonl')) files.push(join(sessionsEventsDir(root), name));
    }
  } catch { /* 无 sessions 热层 */ }
  try {
    for (const name of readdirSync(archiveDir(root))) {
      if (name.endsWith('.jsonl')) files.push(join(archiveDir(root), name));
    }
  } catch { /* 无冷层 */ }

  const warn = [];
  const parseBound = (value, label) => {
    if (value === undefined || value === null || value === '') return null;
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) { warn.push(`${label} 不是合法时间，已忽略：${value}`); return null; }
    return ms;
  };
  const sinceMs = parseBound(since, 'since');
  const untilMs = parseBound(until, 'until');
  const needle = text ? String(text).toLowerCase() : null;
  const wantedIssue = issue === undefined || issue === null || issue === '' ? null : String(issue);
  const wantRepos = (Array.isArray(repos) ? repos : []).map(normRepo).filter(Boolean);
  const wantedSid = sid === undefined || sid === null || String(sid).trim() === '' ? null : String(sid).trim();
  const sessionsDir = sessionsEventsDir(root);
  const archivedDir = archiveDir(root);

  const all = [];
  const seen = new Set();
  for (const file of files) {
    const dir = dirname(file);
    let fileSid;
    if (dir === sessionsDir) fileSid = basename(file, '.jsonl');
    else if (dir === archivedDir) {
      const m = /^session-(.+)-(\d{4}-\d{2})\.jsonl$/.exec(basename(file));
      if (m) fileSid = m[1];
    }
    for (const ev of readEvents(file)) {
      const ms = Date.parse(ev.ts);
      if (sinceMs !== null && !(ms >= sinceMs)) continue;
      if (untilMs !== null && !(ms <= untilMs)) continue;
      if (wantedIssue !== null && String(ev.issue ?? '') !== wantedIssue) continue;
      if (needle !== null && !(`${ev.text ?? ''}\n${ev.summary ?? ''}`.toLowerCase().includes(needle))) continue;
      if (!matchRepos(ev, wantRepos)) continue;
      if (wantedSid !== null) {
        const ownSid = ev.sid === undefined || ev.sid === null || String(ev.sid) === '' ? undefined : String(ev.sid);
        if ((fileSid ?? ownSid) !== wantedSid) continue;
      }
      // 去重键 = ts|issue|text：结单把同一条事件写进 workspace 与 session 两份时 ts 完全相同 → 折叠成一条
      // （workspace 排在 files[0] 先到先留）。两次独立结算 ts 必不同 → 不会被误折；text 全空时 ts 仍能区分。
      // 不加 sid：加了就折不掉双写（那正是要去重的那对）。跨文件 ts 不同的历史重复由迁移脚本自己按行去重。
      const key = `${ev.ts ?? ''}|${ev.issue ?? ''}|${ev.text ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(pick(ev, fileSid));
    }
  }
  all.sort((a, b) => String(b.ts ?? '').localeCompare(String(a.ts ?? '')));
  const cap = Number(limit) > 0 ? Number(limit) : QUERY_LIMIT;
  const out = all.slice(0, cap);
  if (warn.length) out.warn = warn;
  return out;
}

/** 会话结束（会话被删/轮换）时把它的热层事件整份下沉到冷层。幂等：文件不存在返回 false。 */
export function sinkSession(root, sid) {
  root = resolveMemoryRootDir(root);
  const file = sessionEventsFile(root, sid);
  if (!existsSync(file)) return false;
  const raw = readLines(file).filter((l) => l.trim());
  const events = readEvents(file);
  const month = events.map((ev) => monthOf(ev.ts)).filter(Boolean).sort().pop() || new Date().toISOString().slice(0, 7);
  const target = join(archiveDir(root), `session-${sanitizeId(sid)}-${month}.jsonl`);
  mkdirSync(dirname(target), { recursive: true });
  if (raw.length) {
    const before = readLines(target).filter((l) => l.trim()).length;
    appendFileSync(target, `${raw.join('\n')}\n`, 'utf8');
    const after = readLines(target).filter((l) => l.trim()).length;
    if (after !== before + raw.length) throw new Error(`sinkSession verify failed: ${target}`);
  }
  unlinkSync(file);
  return true;
}

/** 归档落盘并校验行数：写不成功/行数对不上就抛错，热层原样保留。 */
function appendToArchive(archiveFile, lines) {
  mkdirSync(dirname(archiveFile), { recursive: true });
  const before = readLines(archiveFile).filter((l) => l.trim()).length;
  appendFileSync(archiveFile, `${lines.join('\n')}\n`, 'utf8');
  const after = readLines(archiveFile).filter((l) => l.trim()).length;
  if (after !== before + lines.length) {
    throw new Error(`archive verify failed: ${archiveFile} ${before}+${lines.length} != ${after}`);
  }
}

/**
 * 热 → 冷下沉。三条规则（docs §7）：
 *   1. 月份边界：ts 属旧月份的工作区条目挪 archive/workspace-<yyyy-mm>.jsonl；
 *   2. 会话边界：会话文件最末事件已属旧月份（会话不再活跃）时整份挪 archive/session-<sid>-<yyyy-mm>.jsonl；
 *   3. 条数兜底：热层 >200 条时最老的先挪当月归档。
 * 每条路径都是「写归档 → 读回校验 → 重写/删除热层」。失败抛错，不静默丢数据。
 */
export async function rollEvents(root, now = new Date()) {
  root = resolveMemoryRootDir(root);
  const currentMonth = new Date(now).toISOString().slice(0, 7);
  const out = { archived: 0, overflow: 0, sessionsArchived: 0 };

  // 1 + 3：工作区热层
  const hotFile = workspaceEventsFile(root);
  const raw = readLines(hotFile).filter((l) => l.trim());
  if (raw.length) {
    const keep = [];
    const stale = [];
    for (const line of raw) {
      let ev = null;
      try { ev = JSON.parse(line); } catch { /* 坏行留在热层，读侧会跳过，不在这里删 */ }
      const month = ev ? monthOf(ev.ts) : null;
      if (month && month < currentMonth) stale.push({ line, month });
      else keep.push(line);
    }
    for (const [month, group] of groupBy(stale)) {
      appendToArchive(join(archiveDir(root), `workspace-${month}.jsonl`), group);
      out.archived += group.length;
    }
    let rest = keep;
    if (rest.length > HOT_MAX) {
      // 按 ts 从旧到新排，挪走最老的；坏行（无 ts）排最前，一并下沉兜底。
      const ordered = rest.map((line) => {
        let ts = '';
        try { ts = String(JSON.parse(line).ts ?? ''); } catch { ts = ''; }
        return { line, ts };
      }).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
      const cut = ordered.length - HOT_MAX;
      // 归档文件按事件自己的月份分（不是当月）：兜底下沉的常是更早的事件，
      // 全塞进当月归档会让 `workspace-<yyyy-mm>` 名不副实，按月份查冷层也会错。
      const byMonth = new Map();
      for (const x of ordered.slice(0, cut)) {
        const month = monthOf(x.ts) || currentMonth;
        if (!byMonth.has(month)) byMonth.set(month, []);
        byMonth.get(month).push(x.line);
      }
      for (const [month, group] of byMonth) {
        appendToArchive(join(archiveDir(root), `workspace-${month}.jsonl`), group);
      }
      out.overflow += cut;
      rest = ordered.slice(cut).map((x) => x.line);
    }
    if (stale.length || out.overflow) await rewriteLines(hotFile, rest);
  }

  // 2：已不活跃的会话整份下沉（复用 sinkSession，写归档 → 校验 → 删热层）
  let sessionFiles = [];
  try { sessionFiles = readdirSync(sessionsEventsDir(root)).filter((n) => n.endsWith('.jsonl')); } catch { sessionFiles = []; }
  for (const name of sessionFiles) {
    const sid = basename(name, '.jsonl');
    const events = readEvents(join(sessionsEventsDir(root), name));
    if (!events.length) continue;
    const lastMonth = events.map((ev) => monthOf(ev.ts)).filter(Boolean).sort().pop();
    if (!lastMonth || lastMonth >= currentMonth) continue;
    if (sinkSession(root, sid)) out.sessionsArchived += 1;
  }
  return out;
}

function groupBy(items) {
  const map = new Map();
  for (const item of items) {
    if (!map.has(item.month)) map.set(item.month, []);
    map.get(item.month).push(item.line);
  }
  return map;
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-memory-events.js
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (c, m) => { if (!c) throw new Error(`demo failed: ${m}`); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'concerto-mem-events-'));
  try {
    // 1) 追加一行且可 parse
    appendEvent(root, { ev: { issue: '1', role: 'worker', text: 'merge 热层', summary: '第一条' } });
    const lines = readLines(workspaceEventsFile(root)).filter(Boolean);
    assert(lines.length === 1, 'append adds one line');
    assert(JSON.parse(lines[0]).issue === '1', 'line parses');

    // 2) summary 超长中文截 120 字符
    appendEvent(root, { ev: { issue: '2', role: 'worker', summary: '中'.repeat(200) } });
    const recent = readRecentEvents(root, 3);
    assert(recent.length === 2, 'recent returns appended');
    assert(Array.from(recent[0].summary).length === SUMMARY_MAX, 'summary truncated to 120 chars');
    assert(recent[0].ts && recent[0].role, 'recent has ts/role');

    // 3) 上月事件 → rollEvents 下沉到 archive，热层不再有
    appendEvent(root, { ev: { ts: '2020-01-05T00:00:00.000Z', issue: '3', role: 'worker', text: 'merge 冷层', summary: '旧事件' } });
    const rolled = await rollEvents(root, new Date('2026-11-30T00:00:00.000Z'));
    assert(rolled.archived === 1, `archived 1, got ${rolled.archived}`);
    assert(existsSync(join(archiveDir(root), 'workspace-2020-01.jsonl')), 'archive month file');
    assert(readEvents(workspaceEventsFile(root)).every((ev) => ev.issue !== '3'), 'stale gone from hot');

    // 4) query 同时命中热冷各一条
    const hits = queryEvents(root, { text: 'MERGE' });
    assert(hits.length === 2, `query hits hot+cold, got ${hits.length}`);
    // 5) 坏行跳过
    appendFileSync(workspaceEventsFile(root), '{"ts":"2026-11-30T00:00:00.000Z","issue":"9"\n');
    assert(queryEvents(root, { text: 'merge' }).length === 2, 'bad line skipped, no throw');
    // 6) 会话文件整份下沉
    appendEvent(root, { scope: 'session', sid: 's-old', ev: { ts: '2020-02-01T00:00:00.000Z', issue: '4', summary: '旧会话' } });
    const r2 = await rollEvents(root, new Date('2026-11-30T00:00:00.000Z'));
    assert(r2.sessionsArchived === 1, `session archived, got ${r2.sessionsArchived}`);
    assert(!existsSync(sessionEventsFile(root, 's-old')), 'session hot file removed');
    assert(queryEvents(root, { issue: '4' }).length === 1, 'cold session queryable');

    // 7) 双写去重：workspace 与 session 各一份 → query 只算一条（workspace 优先）
    appendEvent(root, { ev: { ts: '2026-11-30T10:00:00.000Z', issue: '7', text: '结单双写' } });
    appendEvent(root, { scope: 'session', sid: 's-now', ev: { ts: '2026-11-30T10:00:00.000Z', issue: '7', text: '结单双写' } });
    assert(queryEvents(root, { issue: '7' }).length === 1, 'duplicate settle deduped to 1');

    // 8) 非法 ts 不抛错，落成当前时间；非法 since/until 忽略并挂 warn
    const badTs = appendEvent(root, { ev: { ts: 'not-a-date', issue: '8', text: '坏时间' } });
    assert(!Number.isNaN(Date.parse(badTs.ts)), 'invalid ts falls back to now');
    const warned = queryEvents(root, { since: '昨天下午', limit: 1 });
    assert(Array.isArray(warned) && warned.warn?.length === 1, `warn attached: ${JSON.stringify(warned.warn)}`);

    // 9) sinkSession：会话删除前整份下沉，幂等
    appendEvent(root, { scope: 'session', sid: 's-now', ev: { issue: '9', text: '收尾' } });
    assert(sinkSession(root, 's-now') === true, 'sinkSession sinks');
    assert(sinkSession(root, 's-now') === false, 'sinkSession idempotent');
    assert(queryEvents(root, { issue: '9' }).length === 1, 'sunk session still queryable');

    // 10) 仓库维度（#33）：带 repos 收窄；repos:[] 的旧事件按「通用」仍命中；不传 repos = 不过滤
    appendEvent(root, { ev: { ts: '2026-11-30T11:00:00.000Z', issue: '10', text: 'A 仓活动', repos: ['repo-a'] } });
    appendEvent(root, { ev: { ts: '2026-11-30T11:00:01.000Z', issue: '11', text: 'B 仓活动', repos: ['Repo-B'] } });
    appendEvent(root, { ev: { ts: '2026-11-30T11:00:02.000Z', issue: '12', text: '通用活动' } });
    assert(queryEvents(root, { issue: '10' }).length === 1, 'no repos → full scan');
    assert(queryEvents(root, { issue: '10', repos: ['nope'] }).length === 0, 'other repo filtered out');
    assert(queryEvents(root, { issue: '11', repos: ['repo-b'] }).length === 1, 'repo match is case-insensitive');
    assert(queryEvents(root, { issue: '12', repos: ['repo-a'] }).length === 1, 'empty repos = 通用, still hit');
    // 11) sid 过滤：只留该会话的热层与冷层事件，别的会话不混入
    appendEvent(root, { scope: 'session', sid: 's-a', ev: { ts: '2026-11-30T12:00:00.000Z', issue: '20', text: 'sid 过滤A' } });
    appendEvent(root, { scope: 'session', sid: 's-b', ev: { ts: '2026-11-30T12:00:01.000Z', issue: '21', text: 'sid 过滤B' } });
    const onlyA = queryEvents(root, { text: 'sid 过滤', sid: 's-a' });
    assert(onlyA.length === 1 && onlyA[0].issue === '20', 'sid filters hot session events');
    assert(queryEvents(root, { text: 'sid 过滤', sid: 'nope' }).length === 0, 'unknown sid hits nothing');
    appendEvent(root, { scope: 'session', sid: 's-cold', ev: { ts: '2020-03-01T00:00:00.000Z', issue: '22', text: 'sid 过滤冷层' } });
    await rollEvents(root, new Date('2026-11-30T00:00:00.000Z'));
    const cold = queryEvents(root, { text: 'sid 过滤冷层', sid: 's-cold' });
    assert(cold.length === 1 && cold[0].issue === '22', 'sid filters archived session events');
    assert(queryEvents(root, { text: 'sid 过滤冷层', sid: 's-a' }).length === 0, 'archived sid excluded from other sid');
    const repoRecent = readRecentEvents(root, 10, { repos: ['repo-a'] });
    assert(repoRecent.some((e) => e.issue === '10') && !repoRecent.some((e) => e.issue === '11'), 'recent filters by repo');
    assert(readRecentEvents(root, 10).length > repoRecent.length, 'no repos → unfiltered');

    console.log('concerto-memory-events: demo OK');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && process.argv[1].endsWith('concerto-memory-events.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
