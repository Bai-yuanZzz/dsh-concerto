/**
 * concerto / concerto-letters —— 信件层兼容门面（S6，#281 后只做转发）。
 *
 * 落盘机制已搬到 `lib/letter-mailbox.js`：一信一文件 + 信箱目录 + 来源时间文件名。
 * 这里保留老调用方的**导出名 / 入参 / 返回形状**：
 * `lib/tools-letter.js`、`lib/preset.js`、`lib/watcher-poll.js` 不用改签名，
 * `lib/session-classify.js`、`lib/concerto-merge-lock.js`、`lib/open-items-store.js`、
 * `lib/index.js`、`lib/concerto-heartbeat.js`、`lib/tools-concerto-set.js` 仍拿 `lettersRoot`。
 * 老 `letters.jsonl` / `.moved.jsonl` 的兼容与归档搬运全在 mailbox 层，本文件不碰磁盘。
 */
import {
  BODY_MAX,
  DEFAULT_TO,
  LETTER_WAKE_TEXT,
  archiveLetters as archiveEnvelopes,
  lettersPath,
  movedPath,
  archivePath,
  lettersRoot,
  normalizeBody,
  newestFirst,
  scanMailbox,
  withDerivedState,
  writeLetter,
} from './letter-mailbox.js';

export { BODY_MAX, DEFAULT_TO, LETTER_WAKE_TEXT, lettersPath, movedPath, archivePath, lettersRoot };

/** `to` 可以是单键或键数组：主管读自己的会话 id 时还要并上缺省收件键 `director`。 */
function recipientKeys(to) {
  return (Array.isArray(to) ? to : [to]).map((key) => String(key ?? '').trim()).filter(Boolean);
}

/**
 * 纯读：未读集合 = `inbox/*.json` + 老 `letters.jsonl` 里未归档的行，再按 to 过滤。
 * 不写盘、不设 limit（N 封未读要真实计数，注入段与 inbox 共用这一份 boolean 集合）。
 * `state:'replied'` 仍由全集派生，只是展示值。
 * @param {string} root
 * @param {{to?:string|string[]}} [opts] `to` 精确匹配，可给键数组；缺省 `director`
 * @returns {{ok:true, letters:object[], bad:number}}
 */
export function pendingLetters(root, { to } = {}) {
  const { letters: pending, bad } = scanMailbox(root);
  const derived = new Map(withDerivedState(scanMailbox(root, { includeArchived: true }).letters)
    .map((row) => [String(row?.id ?? ''), row]));
  const keys = recipientKeys(to);
  const toKeys = keys.length ? keys : [DEFAULT_TO];
  const letters = newestFirst(pending
    .filter((row) => toKeys.includes(String(row?.to ?? '')))
    .map((row) => derived.get(String(row?.id ?? '')) ?? row));
  return { ok: true, letters, bad };
}

/**
 * 读即归档：信文件从 `inbox/` 搬进 `archive/`，`archive.md` 按 `## <id>` 幂等追加完整正文。
 * 锁内重读现场，并发两次 inbox 不会把同一封归档两遍。
 * @param {string} root
 * @param {object[]} letters
 * @param {{by?:string}} [opts]
 * @returns {{ok:true, archived:number, ids:string[]}|{ok:false, code:string, reason:string}}
 */
export function archiveLetters(root, letters, { by } = {}) {
  return archiveEnvelopes(root, letters, { by });
}

/**
 * 发一封信（落一份规范信封文件）。
 * @param {string} root 工作区根
 * @param {{from?:string, to?:string, body:string, project?:string, at?:string}} letter
 * @returns {{ok:true, id:string, at:string, from:string, to:string, project?:string, body:string, state:'open'}|{ok:false, code:string, reason:string}}
 */
export function sendLetter(root, { from, to, body, project, at } = {}) {
  return writeLetter(root, { from, to, body, project, at });
}

/**
 * 读信箱：倒序（新的在前）。原信的 `state` 在这里派生：只要有一封信的 `re` 指向它，
 * 它就是 `replied` —— 信箱从不被回头改写。
 * `all` / `since` 只读回看含已归档的信，不归档。
 * @param {string} root
 * @param {{to?:string|string[], since?:string|number, limit?:number}} [opts] `to` 精确匹配，可给键数组，缺省全给；
 *   `since` 是 ISO 时间或 epoch 毫秒，只要 `at >= since`；`limit` 默认 20。
 * @returns {{ok:true, letters:object[], bad:number}}
 */
export function readLetters(root, { to, since, limit = 20 } = {}) {
  const { letters: rows, bad } = scanMailbox(root, { includeArchived: true });
  const all = withDerivedState(rows);
  const toKeys = recipientKeys(to);
  const sinceTime = since === undefined || since === null || since === '' ? NaN : Date.parse(
    typeof since === 'number' ? new Date(since).toISOString() : String(since),
  );
  let letters = all;
  if (toKeys.length) letters = letters.filter((row) => toKeys.includes(String(row?.to ?? '')));
  if (Number.isFinite(sinceTime)) letters = letters.filter((row) => Date.parse(String(row?.at ?? '')) >= sinceTime);
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Number(limit) : 20;
  return { ok: true, letters: newestFirst(letters).slice(0, max), bad };
}

/**
 * 回一封信：**只追加**一封 `re:<原 id>` 的 closed 信封，原信的 replied 由读取时派生。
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
  const { letters: rows, bad } = scanMailbox(root, { includeArchived: true });
  const original = rows.find((row) => String(row?.id ?? '') === re);
  if (!original) return { ok: false, code: 'LETTER_NOT_FOUND', reason: `找不到信件 ${re}（可能已被裁掉或 id 写错）。` };
  const sent = writeLetter(root, {
    from: String(by ?? '').trim() || 'unknown',
    to: String(original?.from ?? '').trim() || 'unknown',
    body: text,
    re,
    state: 'closed',
  });
  if (!sent.ok) {
    return { ok: false, code: sent.code, reason: String(sent.reason).replace(/^写信失败：/, '回信失败：') };
  }
  return { ok: true, ...sent, bad };
}
