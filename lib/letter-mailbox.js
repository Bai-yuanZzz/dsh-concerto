/**
 * concerto / letter-mailbox —— 一信一文件的信箱层（#281）。
 *
 * 落盘：`<工作区根>/.Concerto/letters/inbox/<safe-from>__<at-UTC紧凑>.json`，一份信封一个 JSON 文件，
 * 同目录 tmp 写全 + `linkSync` 排他落地（目标已存在即 `EEXIST`，绝不覆盖）；读即归档把信文件 `renameSync` 进 `.Concerto/letters/archive/`，
 * 归档聚合文件 `archive.md` 仍按 `## <id>` 幂等追加完整正文。`.moved.jsonl` 不再写：
 * 文件位置本身就是已读状态。老 `letters.jsonl` 与 `.moved.jsonl` 只读兼容，不重写不删除，不做存量迁移。
 *
 * 纪律：缺字段/坏 JSON 的文件跳过并计 `bad`，绝不删文件；IO 失败不抛，返回 `{ok:false, code, reason}`。
 * `to` 是不透明字符串，这里不做任何「这个会话还活着吗」的判断（#282 的解析钩子在轮询器里）。
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { withFileLock } from './fs-lock.js';
import { sanitizeId } from './concerto-workspace.js';

const CONCERTO_DIR = '.Concerto';
const LETTERS_DIR = 'letters';
const LETTERS_FILE = 'letters.jsonl';
const MOVED_FILE = '.moved.jsonl';
const ARCHIVE_FILE = 'archive.md';
const ARCHIVE_LOCK = '.archive.lock';
const INBOX_SUB = 'inbox';
const ARCHIVE_SUB = 'archive';

/** 信封规范 `{schema,id,at,from,to,body,state,re?,project?}`。 */
export const LETTER_SCHEMA = 'dsh-letter/v1';
export const BODY_MAX = 4000;
export const DEFAULT_TO = 'director';
const TRUNC_MARK = '…(truncated)';

export function lettersPath(root) {
  return join(root, CONCERTO_DIR, LETTERS_DIR, LETTERS_FILE);
}
export function movedPath(root) {
  return join(lettersRoot(root), CONCERTO_DIR, LETTERS_DIR, MOVED_FILE);
}
export function archivePath(root) {
  return join(lettersRoot(root), CONCERTO_DIR, LETTERS_DIR, ARCHIVE_FILE);
}
export function inboxDir(root) {
  return join(lettersRoot(root), CONCERTO_DIR, LETTERS_DIR, INBOX_SUB);
}
export function archiveDir(root) {
  return join(lettersRoot(root), CONCERTO_DIR, LETTERS_DIR, ARCHIVE_SUB);
}

/**
 * 信件根归一：信件**永远落到主工作区的信箱**，绝不落到副本里。
 * 与 concerto-letters 旧实现逐字一致（副本清了信还在）。
 *
 * 上溯边界：遇到 `.git`（文件或目录，worktree 形态是文件）即停在仓根并返回它，
 * 不再越过仓根去捡仓外的 `.Concerto`；遇到 `.Concerto` 视为工作区根；
 * 到盘根仍无边界则返回原路径 —— 裸盘根下的 `.Concerto`（如 `C:\.Concerto`）
 * 不得吞并任意临时目录，只有调用方传入的就是盘根自身时才返回盘根。
 * @param {string} p
 * @returns {string}
 */
export function lettersRoot(p) {
  const raw = String(p ?? '').trim();
  if (!raw) return raw;
  let abs;
  try { abs = resolve(raw); } catch { return raw; }
  const cut = abs.replace(/\\/g, '/').match(/^(.*)\/\.Concerto\/worktrees\/[^/]+/);
  if (cut?.[1]) return cut[1];
  for (let cur = abs; ; cur = dirname(cur)) {
    const parent = dirname(cur);
    // 盘根：不把裸盘根下的 .Concerto/.git 当任意路径的根；传盘根自身时返回它。
    if (parent === cur) return abs;
    if (existsSync(join(cur, '.git'))) return cur;
    if (existsSync(join(cur, CONCERTO_DIR))) return cur;
  }
}

function rand6() {
  return Math.random().toString(36).slice(2, 8).padEnd(6, '0');
}
function newId() {
  return `${Date.now()}-${rand6()}`;
}

export function normalizeBody(body) {
  const text = String(body ?? '').replace(/^\s+|\s+$/gu, '');
  // 按码点截断，不把 emoji/汉字切成半个代理对。
  const chars = Array.from(text);
  return chars.length > BODY_MAX ? chars.slice(0, BODY_MAX - TRUNC_MARK.length).join('') + TRUNC_MARK : text;
}

/** at 的 UTC 紧凑形态：`20261213T073709Z`。坏的 at 退到当前时间，不抛。 */
export function compactAt(at) {
  const time = new Date(String(at ?? '').trim() || Date.now());
  const iso = Number.isFinite(time.getTime()) ? time.toISOString() : new Date().toISOString();
  return `${iso.slice(0, 19).replace(/[-:]/g, '')}Z`;
}

/** 文件名形态 `<safe-from>__<at-UTC紧凑>.json`；from 只留 `[A-Za-z0-9._-]`。 */
export function letterFileName(from, at) {
  return `${sanitizeId(from)}__${compactAt(at)}.json`;
}

/** 缺字段/坏信封都算 bad：扫描跳过，绝不删文件。 */
export function isEnvelope(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  if (row.schema !== LETTER_SCHEMA) return false;
  if (typeof row.id !== 'string' || !row.id.trim()) return false;
  return ['at', 'from', 'to', 'body', 'state'].every((key) => typeof row[key] === 'string');
}

export function newestFirst(letters) {
  return [...letters].sort((a, b) => String(b?.at ?? '').localeCompare(String(a?.at ?? ''))
    || String(b?.id ?? '').localeCompare(String(a?.id ?? '')));
}

/** `replied` 只是「有没有被回过」的派生展示，不是「读没读」的判据。 */
export function withDerivedState(rows) {
  const replied = new Set(rows.map((row) => String(row?.re ?? '').trim()).filter(Boolean));
  return rows.map((row) => (row?.state === 'open' && replied.has(String(row?.id ?? ''))
    ? { ...row, state: 'replied' }
    : row));
}

/** 按收件人 `to` 分组；返回 Map 保序，供轮询器分别唤醒。 */
export function groupByTo(letters) {
  const groups = new Map();
  for (const row of Array.isArray(letters) ? letters : []) {
    const to = String(row?.to ?? '').trim() || DEFAULT_TO;
    if (!groups.has(to)) groups.set(to, []);
    groups.get(to).push(row);
  }
  return groups;
}

/** 读一个信箱目录：只看 `.json`，坏文件计 bad 不删；`files` 是 id → 绝对路径。 */
function readEnvelopes(dir) {
  const rows = [];
  const files = new Map();
  let bad = 0;
  if (!existsSync(dir)) return { rows, files, bad };
  let names;
  try { names = readdirSync(dir); } catch { return { rows, files, bad }; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    try {
      const row = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (!isEnvelope(row)) { bad += 1; continue; }
      rows.push(row);
      files.set(String(row.id), file);
    } catch { bad += 1; }
  }
  return { rows, files, bad };
}

/** 老 `.moved.jsonl`：只读，裸 id 或 `{"id":...}` 两种形态都认。 */
function readMoved(base) {
  const file = join(base, CONCERTO_DIR, LETTERS_DIR, MOVED_FILE);
  if (!existsSync(file)) return new Set();
  let raw;
  try { raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return new Set(); }
  const ids = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const id = text.startsWith('{') ? JSON.parse(text)?.id : text;
      if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    } catch { /* 坏行不参与判据 */ }
  }
  return ids;
}

/** archive.md 里已落过的 `## <id>` 标题：重试时不再重复 append 摘录。 */
function readArchivedHeadings(base) {
  const file = join(base, CONCERTO_DIR, LETTERS_DIR, ARCHIVE_FILE);
  if (!existsSync(file)) return new Set();
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return new Set(); }
  const ids = new Set();
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('## ')) ids.add(line.slice(3).trim());
  }
  return ids;
}

/** 老 `letters.jsonl`：一行一封，只读不重写；坏行跳过并计 bad。 */
function readLegacy(base) {
  const file = join(base, CONCERTO_DIR, LETTERS_DIR, LETTERS_FILE);
  if (!existsSync(file)) return { rows: [], bad: 0 };
  let raw;
  try { raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return { rows: [], bad: 0 }; }
  const rows = [];
  let bad = 0;
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const row = JSON.parse(text);
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
      else bad += 1;
    } catch { bad += 1; }
  }
  return { rows, bad };
}

/**
 * 扫描信箱：`inbox/*.json` +（只读兼容）老 `letters.jsonl`。
 * `includeArchived` 再并进 `archive/*.json`，供 `all` / `since` 只读回看。
 * @param {string} root
 * @param {{includeArchived?:boolean}} [opts]
 * @returns {{letters:object[], bad:number}}
 */
export function scanMailbox(root, { includeArchived = false } = {}) {
  const base = lettersRoot(root);
  const dir = join(base, CONCERTO_DIR, LETTERS_DIR);
  const inbox = readEnvelopes(join(dir, INBOX_SUB));
  const archived = readEnvelopes(join(dir, ARCHIVE_SUB));
  const legacy = readLegacy(base);
  const archivedIds = new Set(archived.rows.map((row) => String(row.id)));
  const moved = readMoved(base);
  // 新机制归档老信时会为它落一份 archive/ 信封；那份信封取代 jsonl 里的同一封，避免回看重复。
  const oldRows = legacy.rows.filter((row) => {
    const id = String(row?.id ?? '');
    if (archivedIds.has(id)) return false;
    return includeArchived || !moved.has(id);
  });
  return {
    letters: newestFirst([...inbox.rows, ...(includeArchived ? archived.rows : []), ...oldRows]),
    bad: inbox.bad + legacy.bad + (includeArchived ? archived.bad : 0),
  };
}

/**
 * 同目录 tmp 写全 → `linkSync` 原子占名：轮询器要么读到完整信、要么读不到。
 * 撞名（EEXIST）才试 `-1` 后缀。不能改回 `renameSync`：它会**静默覆盖**同名目标，
 * 跨进程同 from 同秒写会丢一封；`existsSync` + rename 的预检窗口同理会漏（#281 审校发现）。
 */
export function writeLetter(root, { from, to, body, project, at, re, state } = {}) {
  const text = normalizeBody(body);
  if (!text) return { ok: false, code: 'EMPTY_BODY', reason: '信件正文不能为空。' };
  const row = {
    schema: LETTER_SCHEMA,
    id: newId(),
    at: String(at ?? '').trim() || new Date().toISOString(),
    from: String(from ?? '').trim() || 'unknown',
    to: String(to ?? '').trim() || DEFAULT_TO,
    ...(project ? { project: String(project) } : {}),
    ...(re ? { re: String(re) } : {}),
    body: text,
    state: String(state ?? 'open'),
  };
  const dir = inboxDir(root);
  try {
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${row.id}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(row)}\n`, 'utf8');
    try {
      const base = letterFileName(row.from, row.at).slice(0, -5);
      for (let n = 0; n < 1000; n += 1) {
        const target = join(dir, `${base}${n ? `-${n}` : ''}.json`);
        try { linkSync(tmp, target); return { ok: true, ...row }; } catch (error) {
          if (error?.code === 'EEXIST') continue;
          throw error;
        }
      }
      throw new Error('信箱同名文件过多');
    } finally { if (existsSync(tmp)) rmSync(tmp, { force: true }); }
  } catch (error) {
    return { ok: false, code: 'LETTER_WRITE_FAILED', reason: `写信失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

function archiveEntry(row, { at, by }) {
  return [
    `## ${String(row?.id ?? '')}`,
    `- at: ${String(row?.at ?? '')}`,
    `- from: ${String(row?.from ?? '')}`,
    `- to: ${String(row?.to ?? '')}`,
    `- re: ${String(row?.re ?? '')}`,
    `- archivedAt: ${at}`,
    `- archivedBy: ${by}`,
    '',
    String(row?.body ?? ''),   // 完整 body，不截断
    '',
  ].join('\n');
}

function uniqueArchiveFile(dir, name) {
  const base = name.endsWith('.json') ? name.slice(0, -5) : name;
  for (let n = 0; n < 1000; n += 1) {
    const file = join(dir, `${base}${n ? `-${n}` : ''}.json`);
    if (!existsSync(file)) return file;
  }
  throw new Error('归档同名文件过多');
}

/** 老信没有独立文件：归档时补一份规范信封作为「已读」现场，不动 jsonl 一个字节。 */
function legacyEnvelope(row) {
  return {
    schema: LETTER_SCHEMA,
    id: String(row.id),
    at: String(row.at ?? ''),
    from: String(row.from ?? ''),
    to: String(row.to ?? ''),
    ...(row.re ? { re: String(row.re) } : {}),
    ...(row.project ? { project: String(row.project) } : {}),
    body: String(row.body ?? ''),
    state: String(row.state ?? 'open'),
  };
}

/**
 * 读即归档：聚合文件 `archive.md` 幂等追加，信文件从 `inbox/` 搬进 `archive/`。
 * 锁内重读现场，并发两次 inbox 不会把同一封归档两遍；`.moved.jsonl` 不再写。
 * @param {string} root
 * @param {object[]} letters
 * @param {{by?:string}} [opts]
 * @returns {{ok:true, archived:number, ids:string[]}|{ok:false, code:string, reason:string}}
 */
export function archiveLetters(root, letters, { by } = {}) {
  const base = lettersRoot(root);
  const dir = join(base, CONCERTO_DIR, LETTERS_DIR);
  try {
    return withFileLock(join(dir, ARCHIVE_LOCK), () => {
      const inbox = readEnvelopes(join(dir, INBOX_SUB));
      const archived = readEnvelopes(join(dir, ARCHIVE_SUB));
      const headings = readArchivedHeadings(base);
      const moved = readMoved(base);
      // 只有「archive/ 里已有信封」和老台账 id 算已读；archive.md 的 ## 标题只证明摘录写过，
      // 不证明信文件搬过 —— 摘录成功/搬文件失败后重试仍要补搬。
      const done = new Set([...archived.rows.map((row) => String(row.id)), ...moved]);
      const batch = (Array.isArray(letters) ? letters : [])
        .filter((row) => String(row?.id ?? '').trim() && !done.has(String(row.id)))
        .sort((a, b) => String(a?.at ?? '').localeCompare(String(b?.at ?? ''))
          || String(a?.id ?? '').localeCompare(String(b?.id ?? '')));
      if (!batch.length) return { ok: true, archived: 0, ids: [] };
      const dest = join(dir, ARCHIVE_SUB);
      mkdirSync(dest, { recursive: true });
      const at = new Date().toISOString();
      const session = String(by ?? '').trim() || 'unknown';
      // archive.md 成功、搬文件失败时，重试仍会进 batch；只有文件自己的标题能证明已摘录过。
      const fresh = batch.filter((row) => !headings.has(String(row.id)));
      if (fresh.length) {
        appendFileSync(join(dir, ARCHIVE_FILE), fresh.map((row) => archiveEntry(row, { at, by: session })).join('\n'), 'utf8');
      }
      for (const row of batch) {
        const id = String(row.id);
        const src = inbox.files.get(id);
        if (src) renameSync(src, uniqueArchiveFile(dest, basename(src)));
        else writeFileSync(uniqueArchiveFile(dest, letterFileName(row.from, row.at)), `${JSON.stringify(legacyEnvelope(row))}\n`, 'utf8');
      }
      return { ok: true, archived: batch.length, ids: batch.map((row) => String(row.id)) };
    }, { sync: true });
  } catch (error) {
    return { ok: false, code: 'LETTER_ARCHIVE_FAILED', reason: `归档失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

// ---------------------------------------------------------------------------
// 自检：node lib/letter-mailbox.js
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'letter-mailbox-'));
  try {
    mkdirSync(join(root, '.Concerto'), { recursive: true });
    assert(scanMailbox(root).letters.length === 0, 'missing inbox → empty');
    assert(writeLetter(root, { from: 'u1', body: '   ' }).code === 'EMPTY_BODY', 'blank body rejected');

    const a = writeLetter(root, { from: 'u1', body: '第一封', at: '2026-12-13T07:37:09.123Z', to: 'sid-x' });
    assert(a.ok && a.schema === LETTER_SCHEMA && a.state === 'open', 'envelope shape');
    const names = readdirSync(inboxDir(root));
    assert(names.length === 1 && names[0] === 'u1__20261213T073709Z.json', `filename shape: ${names}`);
    assert(names.every((n) => !n.endsWith('.tmp')), 'tmp never survives');
    assert(JSON.parse(readFileSync(join(inboxDir(root), names[0]), 'utf8')).id === a.id, 'file parses');
    const b = writeLetter(root, { from: 'u1', body: '第二封', at: '2026-12-13T07:37:09.999Z' });
    assert(b.ok && readdirSync(inboxDir(root)).includes('u1__20261213T073709Z-1.json'), 'collision suffix');
    assert(JSON.parse(readFileSync(join(inboxDir(root), names[0]), 'utf8')).id === a.id, 'second write must not clobber the first');
    assert(groupByTo(scanMailbox(root).letters).get('sid-x')[0].id === a.id, 'groupByTo routes by to');

    // 坏文件跳过计数、绝不删；老 jsonl 只读兼容。
    writeFileSync(join(inboxDir(root), 'broken.json'), '{not json}\n', 'utf8');
    appendFileSync(lettersPath(root), `${JSON.stringify({ id: 'legacy-1', at: '2026-01-01T00:00:00.000Z', from: 'old', to: 'director', body: '老信', state: 'open' })}\n`, 'utf8');
    const dirty = scanMailbox(root);
    assert(dirty.bad === 1 && dirty.letters.length === 3, `bad counted, old letter visible: ${JSON.stringify({ bad: dirty.bad, n: dirty.letters.length })}`);
    assert(existsSync(join(inboxDir(root), 'broken.json')), 'bad file kept on disk');

    const archived = archiveLetters(root, [a, b], { by: 'sid-director' });
    assert(archived.ok && archived.archived === 2, 'archive ok');
    assert(readdirSync(inboxDir(root)).includes('broken.json'), 'archive never deletes bad files');
    assert(readdirSync(archiveDir(root)).filter((n) => n.endsWith('.json')).length === 2, 'moved into archive/');
    assert((readFileSync(archivePath(root), 'utf8').match(/## /g) ?? []).length === 2, 'archive.md appended');
    assert(scanMailbox(root).letters.length === 1, 'pending excludes archived + legacy seen');
    assert(scanMailbox(root, { includeArchived: true }).letters.find((r) => r.id === a.id), 'all 回看含已归档');
    assert(archiveLetters(root, [a, b], { by: 'sid-director' }).archived === 0, 'archive idempotent');
    assert((readFileSync(archivePath(root), 'utf8').match(/## /g) ?? []).length === 2, 'no duplicate excerpt');

    // 已存在的同名文件绝不被覆盖（撞名只能另起 -1）；这条钉住「占名是原子的、不靠预检」。
    writeFileSync(join(inboxDir(root), 'u9__20261213T073709Z.json'), '{"keep":true}\n', 'utf8');
    const d = writeLetter(root, { from: 'u9', body: '撞名', at: '2026-12-13T07:37:09.500Z' });
    assert(JSON.parse(readFileSync(join(inboxDir(root), 'u9__20261213T073709Z.json'), 'utf8')).keep === true, 'existing file kept');
    assert(JSON.parse(readFileSync(join(inboxDir(root), 'u9__20261213T073709Z-1.json'), 'utf8')).id === d.id, 'collision lands on -1');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('letter-mailbox.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
