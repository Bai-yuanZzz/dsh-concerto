/**
 * dsh-agent-team-autonomy / studio-letters —— 信件层（S6）。
 *
 * 落盘：`<工作区根>/.coordinate/letters/letters.jsonl`，一行一封信（append-only，从不重写）；
 * 读即归档后另有 `archive.md`（完整正文聚合）与 `.moved.jsonl`（已读 id 台账），两者都只追加。
 *
 * 纪律与 studio-roles 同一条：IO 失败不抛，一律返回 `{ok:false, code, reason}`；
 * 成功返回 `{ok:true, ...}`（信的字段平铺在顶层，方便调用方直接取 id）。
 * 单行解析失败只跳过该行并把 `bad` 计数带出去，不整个炸 —— 一封信写坏了不该让整个信箱读不出来。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { withFileLock } from './fs-lock.js';

const STUDIO_DIR = '.coordinate';
const LETTERS_DIR = 'letters';
const LETTERS_FILE = 'letters.jsonl';
const MOVED_FILE = '.moved.jsonl';
const ARCHIVE_FILE = 'archive.md';
const ARCHIVE_LOCK = '.archive.lock';

/** body 上限；超了截断并留 `…(truncated)` 标记。 */
export const BODY_MAX = 4000;
const TRUNC_MARK = '…(truncated)';

/** 收件人缺省：主管。 */
const DEFAULT_TO = 'director';

export function lettersPath(root) {
  return join(root, STUDIO_DIR, LETTERS_DIR, LETTERS_FILE);
}

/** 归档台账与聚合文件都在主工作区的信件目录下（与 letters.jsonl 同根）。 */
export function movedPath(root) {
  return join(lettersRoot(root), STUDIO_DIR, LETTERS_DIR, MOVED_FILE);
}

export function archivePath(root) {
  return join(lettersRoot(root), STUDIO_DIR, LETTERS_DIR, ARCHIVE_FILE);
}

/**
 * 信件根归一：信件**永远落到主工作区的信箱**，绝不落到副本里。
 *
 * 子会话的 cwd 是 `.coordinate/worktrees/issue-N`，副本一清信件就没了 —— 而信是给
 * 主管/信使看的，跟具体那一单的副本无关。所以：
 *   - 路径里带 `.coordinate/worktrees/<x>` → 剪到那一层之前（主仓根）；
 *   - 否则向上找带 `.coordinate` 的目录（与 resolveMemoryRootDir 同口径）；
 *   - 都找不到 → 用入参。
 *
 * @param {string} p
 * @returns {string}
 */
export function lettersRoot(p) {
  const raw = String(p ?? '').trim();
  if (!raw) return raw;
  let abs;
  try { abs = resolve(raw); } catch { return raw; }
  const cut = abs.replace(/\\/g, '/').match(/^(.*)\/\.coordinate\/worktrees\/[^/]+/);
  if (cut?.[1]) return cut[1];
  for (let cur = abs; ; cur = dirname(cur)) {
    if (existsSync(join(cur, STUDIO_DIR))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return abs;
  }
}

// 信箱只追加、从不重写：并发来信不会被「读-改-写」吞掉，坏行也永远原样留在文件里。
// 原信的 `replied` 状态由 readLetters 在读路径上派生（见下），不需要回头改老行。

function rand6() {
  return Math.random().toString(36).slice(2, 8).padEnd(6, '0');
}

function newId() {
  return `${Date.now()}-${rand6()}`;
}

function normalizeBody(body) {
  const text = String(body ?? '').replace(/^\s+|\s+$/gu, '');
  // 按码点截断，不把 emoji/汉字切成半个代理对。
  const chars = Array.from(text);
  return chars.length > BODY_MAX ? chars.slice(0, BODY_MAX - TRUNC_MARK.length).join('') + TRUNC_MARK : text;
}

/** 读全量：坏行跳过并计数，文件不存在当空信箱。 */
function readAll(root) {
  const file = lettersPath(root);
  if (!existsSync(file)) return { rows: [], bad: 0, entries: [] };
  let raw = '';
  try { raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return { rows: [], bad: 0, entries: [] }; }
  const rows = [];
  // entries 保留原始行文本（坏行也要带着原样重写回去，不能因为解析不了就悄悄删掉）。
  const entries = [];
  let bad = 0;
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const row = JSON.parse(text);
      if (row && typeof row === 'object' && !Array.isArray(row)) {
        rows.push(row);
        entries.push({ text, row });
      } else {
        bad += 1;
        entries.push({ text, row: null });
      }
    } catch {
      bad += 1;
      entries.push({ text, row: null });
    }
  }
  return { rows, bad, entries };
}


/**
 * 已归档 id 台账：`.moved.jsonl` 不存在 = 空集（老数据兼容，全部信算未读）。
 * 一行一个裸 id，或 `{"id":"..."}` 单字段 JSON；坏行跳过（与 readAll 同口径）。
 * @param {string} base 已归一的信件根
 * @returns {Set<string>}
 */
function readMoved(base) {
  const file = join(base, STUDIO_DIR, LETTERS_DIR, MOVED_FILE);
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

/**
 * archive.md 里已落过的 `## <id>` 标题：重试时不再重复 append 摘录。
 * 两步追加不是原子的 —— archive.md 写成功、.moved.jsonl 写失败时，读 moved 台账
 * 看不出这批已摘录过；只有归档文件自己的标题是现场证据。
 * @param {string} base 已归一的信件根
 * @returns {Set<string>}
 */
function readArchivedIds(base) {
  const file = join(base, STUDIO_DIR, LETTERS_DIR, ARCHIVE_FILE);
  if (!existsSync(file)) return new Set();
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return new Set(); }
  const ids = new Set();
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('## ')) ids.add(line.slice(3).trim());
  }
  return ids;
}

/** `replied` 只是「有没有被回过」的派生展示，不是「读没读」的判据。 */
function withDerivedState(rows) {
  const replied = new Set(rows.map((row) => String(row?.re ?? '').trim()).filter(Boolean));
  return rows.map((row) => (row?.state === 'open' && replied.has(String(row?.id ?? ''))
    ? { ...row, state: 'replied' }
    : row));
}

function newestFirst(letters) {
  return [...letters].sort((a, b) => String(b?.at ?? '').localeCompare(String(a?.at ?? ''))
    || String(b?.id ?? '').localeCompare(String(a?.id ?? '')));
}

/**
 * 纯读：未读集合 = letters.jsonl 全部行减去 .moved.jsonl 已归档 id，再按 to 过滤。
 * 不写盘、不设 limit（N 封未读要真实计数，注入段与 inbox 共用这一份 boolean 集合）。
 * @param {string} root
 * @param {{to?:string}} [opts]
 * @returns {{ok:true, letters:object[], bad:number}}
 */
export function pendingLetters(root, { to } = {}) {
  const base = lettersRoot(root);
  const { rows, bad } = readAll(base);
  const moved = readMoved(base);
  const toKey = String(to ?? '').trim() || DEFAULT_TO;
  const letters = newestFirst(withDerivedState(rows)
    .filter((row) => String(row?.to ?? '') === toKey && !moved.has(String(row?.id ?? ''))));
  return { ok: true, letters, bad };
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

/**
 * 读即归档：把本次真正返回的信追加进 archive.md，并把 id 追加进 .moved.jsonl。
 * 锁内重读台账，并发两次 inbox 不会把同一封归档两遍；锁只护「归档」这一步，
 * letters.jsonl 从头到尾只追加、绝不重写。
 * @param {string} root
 * @param {object[]} letters
 * @param {{by?:string}} [opts]
 * @returns {{ok:true, archived:number, ids:string[]}|{ok:false, code:string, reason:string}}
 */
export function archiveLetters(root, letters, { by } = {}) {
  const base = lettersRoot(root);
  const dir = join(base, STUDIO_DIR, LETTERS_DIR);
  try {
    return withFileLock(join(dir, ARCHIVE_LOCK), () => {
      const moved = readMoved(base);
      const batch = (Array.isArray(letters) ? letters : [])
        .filter((row) => String(row?.id ?? '').trim() && !moved.has(String(row.id)))
        .sort((a, b) => String(a?.at ?? '').localeCompare(String(b?.at ?? ''))
          || String(a?.id ?? '').localeCompare(String(b?.id ?? '')));
      if (!batch.length) return { ok: true, archived: 0, ids: [] };
      mkdirSync(dir, { recursive: true });
      const at = new Date().toISOString();
      const session = String(by ?? '').trim() || 'unknown';
      // 按时间顺序永远往后垒，不覆盖、不排序重写。
      // 只对还没落过 `## <id>` 的行补摘录：上一步 archive.md 成功、台账失败重试时，
      // 同一批仍会进 batch（台账里没有 id），不滤就会把摘录 append 第二遍。
      const excerpted = readArchivedIds(base);
      const fresh = batch.filter((row) => !excerpted.has(String(row.id)));
      if (fresh.length) {
        appendFileSync(join(dir, ARCHIVE_FILE), fresh.map((row) => archiveEntry(row, { at, by: session })).join('\n'), 'utf8');
      }
      appendFileSync(join(dir, MOVED_FILE), batch.map((row) => `${JSON.stringify({ id: String(row.id) })}\n`).join(''), 'utf8');
      return { ok: true, archived: batch.length, ids: batch.map((row) => String(row.id)) };
    }, { sync: true });
  } catch (error) {
    return { ok: false, code: 'LETTER_ARCHIVE_FAILED', reason: `归档失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * 发一封信。
 * @param {string} root 工作区根
 * @param {{from?:string, to?:string, body:string, project?:string, at?:string}} letter
 * @returns {{ok:true, id:string, at:string, from:string, to:string, project?:string, body:string, state:'open'}|{ok:false, code:string, reason:string}}
 */
export function sendLetter(root, { from, to, body, project, at } = {}) {
  const text = normalizeBody(body);
  if (!text) return { ok: false, code: 'EMPTY_BODY', reason: '信件正文不能为空。' };
  const row = {
    id: newId(),
    at: String(at ?? new Date().toISOString()),
    from: String(from ?? '').trim() || 'unknown',
    to: String(to ?? '').trim() || DEFAULT_TO,
    ...(project ? { project: String(project) } : {}),
    body: text,
    state: 'open',
  };
  try {
    const file = lettersPath(lettersRoot(root));
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    return { ok: true, ...row };
  } catch (error) {
    return { ok: false, code: 'LETTER_WRITE_FAILED', reason: `写信失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * 读信箱：倒序（新的在前）。原信的 `state` 在这里派生：只要有一封信的 `re` 指向它，
 * 它就是 `replied` —— 信箱只追加，老行不会被回头改写。
 * @param {string} root
 * @param {{to?:string, since?:string|number, limit?:number}} [opts] `to` 精确匹配，缺省全给；
 *   `since` 是 ISO 时间或 epoch 毫秒，只要 `at >= since`；`limit` 默认 20。
 * @returns {{ok:true, letters:object[], bad:number}}
 */
export function readLetters(root, { to, since, limit = 20 } = {}) {
  const { rows, bad } = readAll(lettersRoot(root));
  const all = withDerivedState(rows);
  const toKey = String(to ?? '').trim();
  const sinceTime = since === undefined || since === null || since === '' ? NaN : Date.parse(
    typeof since === 'number' ? new Date(since).toISOString() : String(since),
  );
  let letters = all;
  if (toKey) letters = letters.filter((row) => String(row?.to ?? '') === toKey);
  if (Number.isFinite(sinceTime)) letters = letters.filter((row) => Date.parse(String(row?.at ?? '')) >= sinceTime);
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 20;
  // 倒序：先按 at，同 at 再按 id（id 前缀是 Date.now()，同毫秒内也能排）。
  return { ok: true, letters: newestFirst(letters).slice(0, max), bad };
}

/**
 * 回一封信：**只追加**一封 `re:<原 id>` 的 closed 信，原信的 replied 由读取时派生。
 * 原信找不到 → `LETTER_NOT_FOUND`（不新建，免得回信挂空）。
 * @param {string} root
 * @param {{id:string, by?:string, body:string}} reply
 * @returns {{ok:true, id:string, re:string, at:string, from:string, to:string, body:string, state:'closed'}|{ok:false, code:string, reason:string}}
 */
export function replyLetter(root, { id, by, body } = {}) {
  const re = String(id ?? '').trim();
  if (!re) return { ok: false, code: 'NO_LETTER_ID', reason: '回信需要原信 id。' };
  const text = normalizeBody(body);
  if (!text) return { ok: false, code: 'EMPTY_BODY', reason: '信件正文不能为空。' };
  const base = lettersRoot(root);
  const { rows, bad } = readAll(base);
  const original = rows.find((row) => String(row?.id ?? '') === re);
  if (!original) return { ok: false, code: 'LETTER_NOT_FOUND', reason: `找不到信件 ${re}（可能已被裁掉或 id 写错）。` };
  const reply = {
    id: newId(),
    re,
    at: new Date().toISOString(),
    from: String(by ?? '').trim() || 'unknown',
    to: String(original?.from ?? '').trim() || 'unknown',
    body: text,
    state: 'closed',
  };
  try {
    const file = lettersPath(base);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(reply)}\n`, 'utf8');
    return { ok: true, ...reply, bad };
  } catch (error) {
    return { ok: false, code: 'LETTER_WRITE_FAILED', reason: `回信失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-letters.js
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'studio-letters-'));
  try {
    // 空信箱：三个函数都不抛。
    const empty = readLetters(root);
    assert(empty.ok && empty.letters.length === 0 && empty.bad === 0, 'missing file → empty inbox');
    assert(replyLetter(root, { id: 'nope', by: 'director', body: 'x' }).code === 'LETTER_NOT_FOUND', 'reply to unknown id');
    assert(sendLetter(root, { from: 'u1', body: '   ' }).code === 'EMPTY_BODY', 'blank body rejected');

    // 发送 2 封：to 缺省 director，body 去首尾空行，新信 state=open。
    const a = sendLetter(root, { from: 'u1', body: '\n\n第一封：把登录页改一下\n\n' });
    assert(a.ok && a.id && a.to === 'director' && a.state === 'open', 'send #1 shape: ' + JSON.stringify(a));
    assert(a.body === '第一封：把登录页改一下', 'body trimmed: ' + JSON.stringify(a.body));
    const b = sendLetter(root, { from: 'u1', to: 'director', body: 'x'.repeat(BODY_MAX + 10), project: 'demo' });
    assert(b.ok && b.project === 'demo', 'send #2 project');
    assert(b.body.length === BODY_MAX && b.body.endsWith(TRUNC_MARK), 'long body truncated');

    // 读回：倒序 2 封。
    const inbox = readLetters(root, { to: 'director' });
    assert(inbox.ok && inbox.letters.length === 2 && inbox.bad === 0, 'inbox has 2');
    assert(inbox.letters[0].id === b.id && inbox.letters[1].id === a.id, 'inbox newest first');
    assert(readLetters(root, { to: 'nobody' }).letters.length === 0, 'to filter exact');

    // 回复 1 封：原信 state 变 replied，回信 re/from/to 对齐。
    const r = replyLetter(root, { id: a.id, by: 'director', body: '收到，已拆单。' });
    assert(r.ok && r.re === a.id && r.from === 'director' && r.to === 'u1' && r.state === 'closed', 'reply shape: ' + JSON.stringify(r));
    const after = readLetters(root, {});
    const orig = after.letters.find((row) => row.id === a.id);
    assert(orig?.state === 'replied', 'original marked replied: ' + JSON.stringify(orig));

    // 坏行跳过但不删：回信只追加，不再整文件重写，坏行原样留在文件里。
    appendFileSync(lettersPath(root), '{not json}\n', 'utf8');
    const dirty = readLetters(root, {});
    assert(dirty.ok && dirty.bad === 1 && dirty.letters.length === 3, 'bad line skipped: ' + JSON.stringify({ bad: dirty.bad, n: dirty.letters.length }));
    const lines = () => readFileSync(lettersPath(root), 'utf8').split(/\r?\n/).filter((l) => l.trim());
    const dirtyLines = lines();
    assert(replyLetter(root, { id: b.id, by: 'director', body: '收到' }).ok, 'reply ok on dirty file');
    assert(lines().length === dirtyLines.length + 1 && lines().includes('{not json}'), 'bad line survives a reply');
    assert(readLetters(root, {}).bad === 1, 'bad still counted after reply');

    // 并发来信不丢：10 封 send + 1 封 reply 交叉投递，行数只加不减（信箱只追加）。
    const before = lines().length;
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => Promise.resolve().then(() => sendLetter(root, { from: `u${i}`, body: `并发 ${i}` }))),
      Promise.resolve().then(() => replyLetter(root, { id: b.id, by: 'director', body: '并发回信' })),
    ]);
    assert(lines().length === before + 11, `concurrent append lost lines: ${before} -> ${lines().length}`);
    assert(lines().filter((l) => l.includes('并发 ')).length === 10, 'all 10 concurrent sends landed');

    // 副本里投信 → 落主工作区的信箱（副本清了信还在）。
    const main = await mkdtemp(join(tmpdir(), 'letters-main-'));
    try {
      mkdirSync(join(main, '.coordinate'), { recursive: true });
      const fakeWorktree = join(main, '.coordinate', 'worktrees', 'issue-7');
      mkdirSync(fakeWorktree, { recursive: true });
      const fromWorktree = sendLetter(fakeWorktree, { from: 'sub', body: '从副本投的' });
      assert(fromWorktree.ok, 'send from worktree ok');
      assert(existsSync(join(main, '.coordinate', 'letters', 'letters.jsonl')), 'worktree send lands in the main inbox');
      assert(!existsSync(join(fakeWorktree, '.coordinate')), 'nothing written inside the worktree');
      assert(readLetters(fakeWorktree).letters.length === 1, 'reading from a worktree sees the main inbox');
    } finally {
      await rm(main, { recursive: true, force: true });
    }

    // since 过滤：用未来的时间点读，应该一封都不剩。
    assert(readLetters(root, { since: new Date(Date.now() + 60_000).toISOString() }).letters.length === 0, 'since filter');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('studio-letters.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
