/**
 * concerto / concerto-attention —— 注意力通道（#436）。
 *
 * 解决的问题：台账里发生了该让人知道的事（单子跑挂、审校 FAIL、待合并区积起来了），
 * 但这套工具**从不主动开口** —— 得有人先说话，主管才动。这一层就是那声「不靠人开口」。
 *
 * 落盘：`<工作区根>/.Concerto/attention/events.jsonl`（谁喊了什么）+ `acks.jsonl`（喊过/静默了）
 * + `deliver-failures.jsonl`（投递失败的原因，#469）。events/acks 只追加；投递成功会回填 events 行的
 * `deliveredAt`（#469 验收要一眼看得出投递到底成没成）；坏行跳过不删文件。文件都在**主工作区**（`lettersRoot` 归一，副本里的事件
 * 也落到主仓），副本清了事件还在 —— 与信箱同一口径。
 *
 * 去重靠 id：`<kind>:<subject>:<10 分钟窗口>:<reason 摘要>`。
 *   - 同一 subject 同一状态在窗口内重复喊 → id 相同 → 只留一行，也只喊一次；
 *   - 状态变了（reason 变了）→ id 变了 → 这是新事实，该再喊一声（文案「状态没变就不喊第二次」的另一半）。
 *
 * 六类固定枚举，不做通用事件总线：`ci-failed`、`review-failed`、`merge-queue-nonempty`、
 * `issue-failed`、`gate-unverified`、`pr-merged`（PR 状态收敛：merged / closed，仍走这条通道）。
 *
 * 本文件只负责「记下来 / 读出来 / 标记已喊」；喊的动作在 `lib/watcher-poll.js` 的 tick 尾部，
 * 兜底注入在 `lib/preset.js`。三者共用这一份账，谁都不另开一套。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { lettersRoot } from './letter-mailbox.js';

const CONCERTO_DIR = '.Concerto';
const ATTENTION_SUB = 'attention';
const EVENTS_FILE = 'events.jsonl';
const ACKS_FILE = 'acks.jsonl';
const FAILURES_FILE = 'deliver-failures.jsonl';
const SEEN_FILE = 'seen.jsonl';
const REASON_MAX = 200;

/** 静默窗口：同一 subject 同一状态在窗口内只喊一次；低频摘要也按它节流（一个值，两处用）。 */
export const ATTENTION_WINDOW_MS = 10 * 60 * 1000;
/**
 * ponytail: 读侧只认 24 小时内的事件（append-only 不轮转）。喊不出去的事件靠注入层兜底，
 * 一天足够任何一个会话周期照面；要更长就把这个数调大，别改成扫全文件。
 */
const ATTENTION_RETENTION_MS = 24 * 60 * 60 * 1000;

export const ATTENTION_KINDS = Object.freeze([
  'ci-failed',
  'review-failed',
  'merge-queue-nonempty',
  'issue-failed',
  'gate-unverified',
  'pr-merged',
]);

/** 唤醒文本固定一句（与信件 LETTER_WAKE_TEXT 同口径）：只报「有提醒」，明细留给 events.jsonl / preset 注入兜底。
 * 投递前队列去重也按这句比对（#492）。 */
export const ATTENTION_WAKE_TEXT = '[Concerto] 注意力唤醒';

// 没显式给 severity 时按类型给：失败类要立刻喊，队列类攒摘要就够。
const DEFAULT_SEVERITY = Object.freeze({
  'ci-failed': 'high',
  'review-failed': 'high',
  'merge-queue-nonempty': 'low',
  'issue-failed': 'high',
  'gate-unverified': 'low',
  'pr-merged': 'low',
});

export function attentionDir(root) {
  return join(lettersRoot(root), CONCERTO_DIR, ATTENTION_SUB);
}
export function attentionEventsPath(root) {
  return join(attentionDir(root), EVENTS_FILE);
}
export function attentionAcksPath(root) {
  return join(attentionDir(root), ACKS_FILE);
}
export function attentionDeliverFailuresPath(root) {
  return join(attentionDir(root), FAILURES_FILE);
}
export function attentionSeenPath(root) {
  return join(attentionDir(root), SEEN_FILE);
}

/**
 * #469：已见基线（PR 状态翻转 / CI 红按 sha 去重）落盘，进程重启不重喊。
 * 一行一个 key，读侧取全部 key 的集合；读坏了当空（坏行跳过、不删文件）。
 * @returns {Set<string>}
 */
export function readAttentionSeen(root) {
  const set = new Set();
  for (const row of readJsonl(attentionSeenPath(root))) {
    const key = String(row?.key ?? '').trim();
    if (key) set.add(key);
  }
  return set;
}

/**
 * 认领一条「新事实」：同一个 key 只认一次，认过返回 false（不喊）。认领即落盘，所以
 * 进程重启后同一个 key（同一 PR 同一状态 / 同一 commit sha 的 CI 红）不会再喊。
 * 写不进去时返回 true —— 宁可多喊一声，也别把真事实吞掉。
 */
export function claimAttentionSeen(root, key) {
  const k = String(key ?? '').trim();
  if (!k) return false;
  try {
    if (readAttentionSeen(root).has(k)) return false;
    appendRow(root, attentionSeenPath(root), { key: k, at: new Date().toISOString() });
    return true;
  } catch { return true; }
}

/**
 * #469：投递失败留痕（events.jsonl 17 条全空 deliveredAt、无从查因的教训）。
 * 字段固定、压平成单个 JSON 行，调用方传的额外字段一律不认（不可覆盖 at）。
 * **永不抛**（失败留痕不能反过来挡住 tick 剩下的部分）。
 */
export function recordDeliverFailure(dir, { sid, to, requestId, reason } = {}) {
  if (!String(dir ?? '').trim()) return { ok: false, code: 'ATTENTION_NO_DIR', reason: '投递失败留痕必须给工作区路径。' };
  const row = {
    at: new Date().toISOString(),
    sid: String(sid ?? ''),
    to: String(to ?? ''),
    requestId: String(requestId ?? ''),
    reason: clip(reason) || 'unknown',
  };
  try {
    return appendRow(dir, attentionDeliverFailuresPath(dir), row);
  } catch (error) {
    return { ok: false, code: 'ATTENTION_WRITE_FAILED', reason: String(error?.message ?? error) };
  }
}

function readJsonl(file) {
  if (!existsSync(file)) return [];
  let raw = '';
  try { raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return []; }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const row = JSON.parse(text);
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
    } catch { /* 坏行不参与判定，也不删文件 */ }
  }
  return rows;
}

function appendRow(root, file, row) {
  try {
    mkdirSync(attentionDir(root), { recursive: true });
    appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    return { ok: true };
  } catch (error) {
    return { ok: false, code: 'ATTENTION_WRITE_FAILED', reason: `注意力落盘失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

function clip(text) {
  const flat = String(text ?? '').replace(/\s*\r?\n\s*/gu, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > REASON_MAX ? `${chars.slice(0, REASON_MAX).join('')}…` : flat;
}

function isoOf(at) {
  const time = new Date(String(at ?? '').trim() || Date.now());
  return Number.isFinite(time.getTime()) ? time.toISOString() : new Date().toISOString();
}

function severityOf(severity, kind) {
  const given = String(severity ?? '').trim().toLowerCase();
  if (given === 'high' || given === 'low') return given;
  return DEFAULT_SEVERITY[String(kind ?? '')] ?? 'low';
}

/**
 * 事件 id：`<kind>:<subject>:<10 分钟窗口>:<reason 摘要>`。
 * 窗口随 `at` 走，所以「同一状态窗口内反复 raise」落到同一个 id 上，天然只喊一次。
 * @param {{kind?:string, subject?:string, reason?:string, at?:string|number}} event
 */
export function attentionId({ kind, subject, reason, at } = {}) {
  const ms = Date.parse(isoOf(at));
  const window = Math.floor(ms / ATTENTION_WINDOW_MS);
  const digest = createHash('sha1').update(String(reason ?? '')).digest('hex').slice(0, 8);
  return `${String(kind ?? '')}:${String(subject ?? '')}:${window}:${digest}`;
}

/**
 * 记一条该喊的事。**永不抛**（调用点在结算/审校/合并的收尾里，不能反过来挡正事）。
 * @param {{kind:string, subject:string, severity?:'high'|'low', reason?:string, at?:string}} event
 * @param {string} dir 工作区或副本路径（自动归一到主工作区）
 * @returns {{ok:true, id:string, dup?:boolean}&object | {ok:false, code:string, reason:string}}
 */
export function raiseAttention({ kind, subject, severity, reason, at } = {}, dir) {
  try {
    const k = String(kind ?? '').trim();
    const s = String(subject ?? '').trim();
    if (!ATTENTION_KINDS.includes(k)) {
      return { ok: false, code: 'ATTENTION_BAD_KIND', reason: `注意力类型只有 ${ATTENTION_KINDS.join(' / ')}，收到「${k}」。` };
    }
    if (!s) return { ok: false, code: 'ATTENTION_NO_SUBJECT', reason: '注意力事件必须带 subject（哪一单、哪条队列）：去重与静默窗口全靠它。' };
    if (!String(dir ?? '').trim()) return { ok: false, code: 'ATTENTION_NO_DIR', reason: '注意力事件必须给工作区路径。' };
    // id 与落盘文本必须同源：用**截断后**的 reason 派生 id，否则两条只在第 200 字之后不同的
    // reason 会得到不同 id、却存成同一段文本 —— 同一句话被喊两次。
    const reasonText = clip(reason);
    const row = {
      id: attentionId({ kind: k, subject: s, reason: reasonText, at }),
      at: isoOf(at),
      kind: k,
      subject: s,
      severity: severityOf(severity, k),
      reason: reasonText,
      deliveredAt: null,
    };
    // ponytail: 每次 raise 读一遍全文件做去重（线性）。事件按「真出事」的频率产生，
    // 一两天内是几十行的量级；真到几千行再加按窗口分文件。
    if (readJsonl(attentionEventsPath(dir)).some((item) => String(item?.id ?? '') === row.id)) {
      return { ok: true, dup: true, ...row };
    }
    const wrote = appendRow(dir, attentionEventsPath(dir), row);
    return wrote.ok ? { ok: true, ...row } : wrote;
  } catch (error) {
    return { ok: false, code: 'ATTENTION_RAISE_FAILED', reason: String(error?.message ?? error) };
  }
}

/**
 * 还没喊出去（或还没被静默）的事件：high 在前，同 severity 按时间早的在前。
 * 已 markDelivered / markSilent 的 id 直接消失 —— 所以「喊过且状态没变」不会喊第二次。
 * @param {string} dir
 * @param {{now?:number|string}} [opts] `now` 只用于读侧保留窗口的判定（单测要确定性就传它）
 * @returns {Array<{id:string, at:string, kind:string, subject:string, severity:string, reason:string}>}
 */
export function pendingAttention(dir, { now } = {}) {
  if (!String(dir ?? '').trim()) return [];
  try {
    const events = readJsonl(attentionEventsPath(dir));
    if (!events.length) return [];
    const acked = new Set(readJsonl(attentionAcksPath(dir)).map((row) => String(row?.id ?? '')));
    const nowMs = Date.parse(isoOf(now ?? Date.now()));
    const latest = new Map();
    for (const row of events) {
      const id = String(row?.id ?? '');
      if (!id || acked.has(id) || row?.deliveredAt) continue;
      const at = String(row?.at ?? '');
      const age = nowMs - Date.parse(at);
      if (Number.isFinite(age) && age > ATTENTION_RETENTION_MS) continue;
      // 同一 id 可能有多行（窗口内状态变过会追加新 reason）：后写的覆盖先写的。
      latest.set(id, row);
    }
    const rank = (severity) => (severity === 'high' ? 0 : 1);
    return [...latest.values()]
      .map((row) => ({
        id: String(row.id),
        at: String(row.at ?? ''),
        kind: String(row.kind ?? ''),
        subject: String(row.subject ?? ''),
        severity: severityOf(row.severity, row.kind),
        reason: String(row.reason ?? ''),
      }))
      .sort((a, b) => rank(a.severity) - rank(b.severity) || a.at.localeCompare(b.at));
  } catch {
    return [];
  }
}

function markAck(ids, dir, state) {
  const list = (Array.isArray(ids) ? ids : [ids]).map((id) => String(id ?? '').trim()).filter(Boolean);
  if (!list.length || !String(dir ?? '').trim()) return { ok: true, acked: 0 };
  const at = new Date().toISOString();
  let acked = 0;
  for (const id of list) {
    const wrote = appendRow(dir, attentionAcksPath(dir), { id, state, at });
    if (!wrote.ok) return { ...wrote, acked };
    acked += 1;
  }
  return { ok: true, acked };
}

/** 这批事件喊出去了（hosted 投递成功才调；投递失败别调，留着下轮再喊 / 靠注入兜底）。 */
export function markDelivered(ids, dir) {
  const res = markAck(ids, dir, 'delivered');
  if (res.ok) stampDeliveredAt(ids, dir);
  return res;
}

/** #469：把 events.jsonl 里对应行的 deliveredAt 补上（验收要能从 events 一眼看出投递成没成）。
 * 逐行改、坏行原样保留、临时文件 + rename；失败静默（ack 已经落账，不能因为回填失败把投递判失败）。 */
function stampDeliveredAt(ids, dir) {
  const list = (Array.isArray(ids) ? ids : [ids]).map((id) => String(id ?? '').trim()).filter(Boolean);
  if (!list.length || !String(dir ?? '').trim()) return;
  const file = attentionEventsPath(dir);
  if (!existsSync(file)) return;
  try {
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const targets = new Set(list);
    const now = new Date().toISOString();
    let changed = false;
    const lines = raw.split(/\r?\n/).map((line) => {
      const text = line.trim();
      if (!text) return line;
      try {
        const row = JSON.parse(text);
        if (row && typeof row === 'object' && !Array.isArray(row) && targets.has(String(row.id ?? '')) && !row.deliveredAt) {
          changed = true;
          return JSON.stringify({ ...row, deliveredAt: now });
        }
      } catch { /* 坏行原样留着 */ }
      return line;
    });
    if (!changed) return;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, lines.join('\n'), 'utf8');
    renameSync(tmp, file);
  } catch { /* 回填失败不挡投递 */ }
}

/** 这批事件不喊了（人工看过 / 已失效）。语义上与 delivered 一样是从 pending 里退出去。 */
export function markSilent(ids, dir) {
  return markAck(ids, dir, 'silent');
}

/** 唤醒文本：固定短口令，不带 severity / kind / subject / reason 明细（#492，同信箱 #285 口径）。 */
export function attentionWakeText() {
  return ATTENTION_WAKE_TEXT;
}

/**
 * 注入兜底：pending 摘要打进 `lib/preset.js` 的动态段。没东西时返回 `''`（整段不出现）。
 * 这段话是「投递失败 / 没有宿主会话控制能力」时唯一的出口，所以带上 types 与 subject。
 * `now` 与 `pendingAttention` 同一个口子：读侧保留窗口按它判，夹具用死时间戳时也必须传它，
 * 否则断言结果随墙上时钟漂 —— 过了 24 小时「有事件」会变成「没事件」，自检过期自爆。
 * @param {string} dir
 * @param {{now?:number|string}} [opts]
 */
export function attentionSectionText(dir, { now } = {}) {
  const pending = pendingAttention(dir, { now });
  if (!pending.length) return '';
  const high = pending.filter((row) => row.severity === 'high').length;
  const lines = pending.slice(0, 6).map((row) => `- [${row.severity}] ${row.kind} ${row.subject}：${row.reason || '(无原因)'}`);
  if (pending.length > lines.length) lines.push(`- …还有 ${pending.length - lines.length} 条见 .Concerto/attention/events.jsonl`);
  return [
    `注意力：${pending.length} 条事件没喊出去${high ? `（其中 high ${high} 条）` : ''}`,
    ...lines,
    '（这些本该叫醒主管却没能送达：先按上面的单号/队列着手；处置完不想再被念，就在 .Concerto/attention/acks.jsonl 追加一行 {"id":"<上面那条 id>","state":"silent"}，'
      + '或等 24 小时后读侧自然过期。）',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-attention.js
// ---------------------------------------------------------------------------
async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`demo failed: ${msg}`); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'concerto-attention-'));
  const t0 = '2026-12-30T00:00:00.000Z';
  const t1 = '2026-12-30T00:05:00.000Z';   // 同一窗口
  const t2 = '2026-12-30T00:20:00.000Z';   // 换窗口
  try {
    assert(pendingAttention(root).length === 0, 'missing dir = 空');
    assert(raiseAttention({ kind: 'nope', subject: 'x' }, root).code === 'ATTENTION_BAD_KIND', '枚举外拒收');
    assert(raiseAttention({ kind: 'issue-failed', subject: '' }, root).code === 'ATTENTION_NO_SUBJECT', '无 subject 拒收');

    const a = raiseAttention({ kind: 'issue-failed', subject: '#7', reason: '子会话非正常结束', at: t0 }, root);
    assert(a.ok && a.severity === 'high' && !a.dup, 'issue-failed 默认 high');
    const b = raiseAttention({ kind: 'issue-failed', subject: '#7', reason: '子会话非正常结束', at: t1 }, root);
    assert(b.ok && b.dup && b.id === a.id, '同窗口同状态 → 同 id（天然去重）');
    assert(readJsonl(attentionEventsPath(root)).length === 1, '重复 raise 不追加第二行');
    const c = raiseAttention({ kind: 'issue-failed', subject: '#7', reason: '重跑又挂：超时', at: t1 }, root);
    assert(c.ok && c.id !== a.id, '状态变了 → 新 id（该再喊一声）');

    let pending = pendingAttention(root, { now: t1 });
    assert(pending.length === 2 && pending[0].severity === 'high', '两条 pending，high 在前');
    assert(attentionSectionText(root, { now: t1 }).includes('注意力：2 条'), '注入段带条数');
    assert(attentionWakeText(pending) === ATTENTION_WAKE_TEXT, '唤醒文本是固定口令');
    assert(!attentionWakeText(pending).includes('#7'), '唤醒文本不带 subject 明细');

    assert(markDelivered([a.id], root).acked === 1, '标记已送达');
    pending = pendingAttention(root, { now: t1 });
    assert(pending.length === 1 && pending[0].id === c.id, '已送达的退出 pending');
    assert(readJsonl(attentionEventsPath(root)).find((row) => row.id === a.id)?.deliveredAt, 'deliveredAt 回填到 events 行');
    recordDeliverFailure(root, { sid: 's1', to: 'director', requestId: 'r1', reason: 'promptText 抛错', at: 'x' });
    const failure = readJsonl(attentionDeliverFailuresPath(root))[0];
    assert(failure?.reason === 'promptText 抛错' && failure.at !== 'x', '失败留痕字段固定、at 不可被调用方覆盖');
    markSilent([c.id], root);
    assert(pendingAttention(root, { now: t1 }).length === 0, '静默后清空');
    assert(attentionSectionText(root, { now: t1 }) === '', '没 pending 时注入段是空串');

    // 读侧保留窗口：超过一天的老事件不再进 pending（不轮转文件，靠读侧过滤）。
    raiseAttention({ kind: 'gate-unverified', subject: 'merge-queue', reason: '判不了', at: t0 }, root);
    assert(pendingAttention(root, { now: '2026-12-31T12:00:00.000Z' }).length === 0, '超期事件不读');
    assert(pendingAttention(root, { now: t2 }).length === 1, '窗口内照读');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log('demo OK');
}

if (process.argv[1]?.endsWith('concerto-attention.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
