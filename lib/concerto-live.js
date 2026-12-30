/**
 * concerto / concerto-live —— 主管的「现场」快照。
 *
 * 落盘：<repo>/.Concerto/memory/live.json
 * 台账 issues.json 仍是权威；本文件只是它的一个物化视图，只回答三个问题：
 *   谁在飞（inFlight） / 等我拍什么（awaitingMe） / 谁挂了（stuck）
 *
 * 为什么要有这份东西：主管换会话时，锚点只能读小文件（同步、每轮都在），
 * 而「哪些单在飞」原本要现算全台账，且算完只有本仓视角。
 * 刷新点只有一个：concerto-store 的 saveIssues（台账唯一写口），
 * 所以不需要在派单/结算/失败三处各挂一次。
 *
 * 硬约束：本文件不要 import concerto-store（否则 saveIssues 反向 import 成环）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomicAsync } from './fs-lock.js';
// 待办是「现场」的一部分：只读上次机器比对结果，绝不在这里跑 probe。
import { MAX_VIEW_ITEMS, openItemsText, readOpenCheckSync } from './concerto-open-items.js';

export const LIVE_FILE = 'live.json';
/** live.json 是派生物化视图（#322）：带这个标记，提示调用方别把缓存当权威台账。 */
export const LIVE_CACHE_KIND = 'derived-cache';
const CONCERTO_DIR = '.Concerto';
const MEMORY_DIR = 'memory';
/** 每类最多列几条：锚点要短，多的自己去看 code_state。 */
export const MAX_ITEMS = 8;

export function livePath(repoRoot) {
  return join(repoRoot, CONCERTO_DIR, MEMORY_DIR, LIVE_FILE);
}

const statusOf = (issue) => String(issue?.status ?? '').toUpperCase();

/**
 * 待办视图：只从 open.json 的**缓存**里取（checkedAt 那趟的结果），不跑 probe。
 * 面板靠 `checkedAt` 显示「上次机器比对：X 小时前」，让数据过期这件事是可见的。
 */
export function openItemsView(repoRoot, now = Date.now()) {
  const v = readOpenCheckSync(repoRoot, now);
  // 排序优先级：变了 / 单已合可清 / 挂太久 排前面，其余按 seq；不靠文件顺序。
  const rank = (item) => {
    if (item.state === 'changed') return item.link === 'readyToClear' ? 1 : 0;
    if (item.stale) return 2;
    return 3;
  };
  return {
    total: v.total,
    changed: v.changed,
    unverified: v.unverified,
    stale: v.stale,
    readyToClear: v.readyToClear,
    checkedAt: v.checkedAt,
    items: v.items
      .slice()
      .sort((a, b) => rank(a) - rank(b) || Number(a.seq || 0) - Number(b.seq || 0))
      .slice(0, MAX_VIEW_ITEMS)
      .map((item) => ({
        seq: item.seq,
        key: item.key,
        title: item.title,
        state: item.state,
        link: item.link,
        stale: Boolean(item.stale),
        verifiedAt: item.verifiedAt,
      })),
  };
}

/**
 * 从台账数据推出现场。纯函数，不碰盘 —— 好测，也让 saveIssues 能直接喂内存里的 body。
 * @param {string} repoRoot
 * @param {{issues?:Array}} data 台账 body
 * @param {Date} [now]
 */
export function deriveLive(repoRoot, data, now = new Date()) {
  const issues = Array.isArray(data?.issues) ? data.issues : [];
  const pick = (...states) => issues.filter((i) => states.includes(statusOf(i)));
  const inFlight = pick('RUNNING', 'PLANNING', 'AUDITING').slice(0, MAX_ITEMS).map((i) => ({
    id: String(i.id ?? ''),
    role: String(i.role ?? 'worker'),
    since: String(i.updatedAt ?? ''),
  }));
  // #431：依赖边把 PARKED 拆成两种语义，看板必须分开说 —— 否则「等前置」和「审校重试耗尽」显示成同一句话，
  // 主管既不知道该等还是该处理。另外「前置刚合、唤醒闸把它放回 READY 但还没派单」的单要进等你区，
  // 不能混在「待开工」里（那种单很容易被当成普通新单漏掉，正是 #427→#430 那次漏掉唤醒的形态）。
  const depsOfRow = (row) => (Array.isArray(row?.dependsOn) ? row.dependsOn : [])
    .map((dep) => String(dep ?? '').trim().replace(/^#/, '')).filter(Boolean);
  const wokeReady = (row) => statusOf(row) === 'READY' && Boolean(String(row?.wokeAt ?? '').trim());
  const whyOfRow = (row) => {
    const state = statusOf(row);
    if (state === 'TRIAGING') return '待分诊';
    if (state === 'PARKED') {
      const deps = depsOfRow(row);
      if (String(row?.waitingOn?.state ?? '').trim() === 'blocked') {
        const why = String(row?.waitingOn?.why ?? '').trim() || deps.map((dep) => `#${dep}`).join(' ');
        // 「前置失败」是死路（等人处理），「前置数据不全」是台账脏了（前置不在册 / DONE 没 mergeCommit）——
        // 一律说成「前置失败」会把人指到一个不存在的失败单上。
        return `${String(row?.waitingOn?.blockedKind ?? '').trim() === 'incomplete' ? '前置数据不全' : '前置失败'}：${why}`;
      }
      if (deps.length) return `等前置 ${deps.map((dep) => `#${dep}`).join(' ')}`;
      return '已搁置（等恢复条件）';
    }
    if (state === 'APPROVING') return '等你放行';
    if (state === 'READY') return '前置已合，等你派单';
    return row.review?.verdict === 'PASS' ? '等合并' : '等审校';
  };
  const awaitingMe = issues
    .filter((row) => ['REVIEW', 'APPROVING', 'TRIAGING', 'PARKED'].includes(statusOf(row)) || wokeReady(row))
    .slice(0, MAX_ITEMS)
    .map((row) => ({ id: String(row.id ?? ''), why: whyOfRow(row) }));
  const stuck = pick('FAILED').slice(0, MAX_ITEMS).map((i) => ({
    id: String(i.id ?? ''),
    why: '失败',
  }));
  // 板子：还没开工的单。主管每次开工第一眼就该看见，别等人来提醒 —— 但认领动作不需要：
  // 一个主管管一个仓，谁接本来就没有歧义。
  const open = issues
    .filter((row) => statusOf(row) === 'READY' && !wokeReady(row))
    .slice(0, MAX_ITEMS)
    .map((i) => ({
      id: String(i.id ?? ''),
      title: String(i.title ?? '').slice(0, 40),
    }));
  return {
    updatedAt: now.toISOString(),
    repo: String(repoRoot ?? ''),
    cacheKind: LIVE_CACHE_KIND,
    inFlight,
    awaitingMe,
    stuck,
    open,
    openItems: openItemsView(repoRoot, now.getTime()),
  };
}

/** 写 live.json（原子写；失败不抛，它只是视图不是账）。 */
export async function writeLive(repoRoot, data, now) {
  const view = deriveLive(repoRoot, data, now);
  // #203：降级成非原子 writeFile 的兜底删了 —— 那把偶发失败换成偶发半个 JSON。
  // 冲突由原语在预算内重试；真写不进去就整次放弃（视图不是账，下一次 mutateLedger 会再刷）。
  try { await writeFileAtomicAsync(livePath(repoRoot), `${JSON.stringify(view, null, 2)}\n`); }
  catch { /* 视图写不进去不影响台账 */ }
  return view;
}

/**
 * 同步读现场（给 systemPrompt.section 这类同步回调用）。
 * 文件缺/坏 → 返回空现场，不抛：锚点宁可少一行也不该炸掉整个提示词。
 */
export function readLiveSync(repoRoot) {
  const empty = {
    updatedAt: '', repo: String(repoRoot ?? ''), cacheKind: LIVE_CACHE_KIND, inFlight: [], awaitingMe: [], stuck: [], open: [],
    openItems: { total: 0, changed: 0, unverified: 0, stale: 0, neverVerified: 0, readyToClear: 0, checkedAt: '', items: [] },
  };
  try {
    const file = livePath(repoRoot);
    if (!existsSync(file)) return empty;
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!v || typeof v !== 'object') return empty;
    const arr = (x) => (Array.isArray(x) ? x : []);
    const oi = v.openItems && typeof v.openItems === 'object' ? v.openItems : {};
    return {
      ...empty,
      ...v,
      inFlight: arr(v.inFlight),
      awaitingMe: arr(v.awaitingMe),
      stuck: arr(v.stuck),
      open: arr(v.open),
      openItems: { ...empty.openItems, ...oi, items: arr(oi.items) },
    };
  } catch {
    return empty;
  }
}

/** 异步版读现场；文件不存在时现算一份（首次运行/老仓库没有 live.json）。 */
export async function readLive(repoRoot, loadIssues) {
  const file = livePath(repoRoot);
  if (existsSync(file)) return readLiveSync(repoRoot);
  if (typeof loadIssues !== 'function') return readLiveSync(repoRoot);
  try {
    return deriveLive(repoRoot, await loadIssues(repoRoot));
  } catch {
    return readLiveSync(repoRoot);
  }
}

const ids = (list) => list.map((x) => `#${x.id}`).join(' ');

/**
 * 现场摘要（≤6 行）。空现场返回 ''，让锚点整段消失而不是显示一排「无」。
 */
export function liveSummaryText(view) {
  if (!view) return '';
  const lines = [];
  if (view.inFlight?.length) {
    lines.push(`- 在飞：${view.inFlight.map((x) => `#${x.id}(${x.role})`).join(' ')}`);
  }
  if (view.awaitingMe?.length) {
    lines.push(`- 等你：${view.awaitingMe.map((x) => `#${x.id} ${x.why}`).join('；')}`);
  }
  if (view.stuck?.length) {
    lines.push(`- 挂了：${ids(view.stuck)}`);
  }
  if (view.open?.length) {
    lines.push(`- 待开工：${view.open.map((x) => `#${x.id}${x.title ? ` ${x.title}` : ''}`).join('；')}`);
  }
  // 待办只在「机器说变了 / 可清 / 挂了太久 / 核不了」时占一行；全安静就不提。
  const openLine = openItemsText(view.openItems);
  if (openLine && (view.openItems.changed || view.openItems.readyToClear
    || view.openItems.stale || view.openItems.unverified)) {
    lines.push(`- ${openLine}`);
  }
  if (!lines.length) return '';
  return ['## 现场（live.json）', ...lines].join('\n');
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-live.js
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('concerto-live.js')) {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-live demo FAIL: ${msg}`); };

  const ledger = {
    issues: [
      { id: '1', status: 'RUNNING', role: 'worker', updatedAt: 'T1' },
      { id: '2', status: 'REVIEW', review: { verdict: 'PASS' } },
      { id: '3', status: 'REVIEW' },
      { id: '4', status: 'APPROVING' },
      { id: '5', status: 'FAILED' },
      { id: '6', status: 'DONE' },
      { id: '7', status: 'READY', title: '待开工的单' },
    ],
  };
  const view = deriveLive('/x', ledger, new Date('2026-01-01T00:00:00Z'));
  assert(view.inFlight.length === 1 && view.inFlight[0].id === '1', 'inFlight');
  assert(view.awaitingMe.find((x) => x.id === '2').why === '等合并', 'PASS → 等合并');
  assert(view.awaitingMe.find((x) => x.id === '3').why === '等审校', 'no review → 等审校');
  assert(view.awaitingMe.find((x) => x.id === '4').why === '等你放行', 'APPROVING');
  assert(view.stuck.length === 1 && view.stuck[0].id === '5', 'stuck');
  assert(!view.awaitingMe.some((x) => x.id === '6'), 'DONE 不入现场');
  assert(view.open.length === 1 && view.open[0].id === '7', 'open 收 READY');

  // #431：依赖边把 PARKED 拆成两种语义；唤醒后的 READY 进等你区、不混在待开工里。
  const depLedger = {
    issues: [
      { id: '11', status: 'PARKED', dependsOn: ['1', '2'] },
      { id: '12', status: 'PARKED', dependsOn: ['1'], waitingOn: { state: 'blocked', why: '#1 已中止' } },
      { id: '13', status: 'PARKED', reviewTriage: { parkedReason: '审校重试耗尽' } },
      { id: '14', status: 'READY', wokeAt: 'T2', wokeFor: 'abc' },
    ],
  };
  const depView = deriveLive('/x', depLedger, new Date('2026-01-01T00:00:00Z'));
  const why = (id) => depView.awaitingMe.find((x) => x.id === id)?.why;
  assert(why('11') === '等前置 #1 #2', `PARKED 有依赖 → 等前置: ${why('11')}`);
  assert(why('12') === '前置失败：#1 已中止', `PARKED 前置失败: ${why('12')}`);
  assert(why('13') === '已搁置（等恢复条件）', `triage 搁置: ${why('13')}`);
  assert(why('14') === '前置已合，等你派单', `woke READY 进等你区: ${why('14')}`);
  assert(depView.open.length === 0, '唤醒后的 READY 不混进待开工');

  const ws = await mkdtemp(join(tmpdir(), 'cs-live-'));
  await writeLive(ws, ledger);
  const back = readLiveSync(ws);
  assert(back.inFlight.length === 1 && back.awaitingMe.length === 3, 'roundtrip');

  const text = liveSummaryText(back);
  assert(text.includes('在飞： #1(worker)'.replace('： ', '：')), 'summary in-flight');
  assert(text.includes('#2 等合并'), 'summary awaiting');
  assert(text.includes('待开工：#7 待开工的单'), 'summary open');
  assert(liveSummaryText({ inFlight: [], awaitingMe: [], stuck: [], open: [] }) === '', 'empty → 空串');
  assert(liveSummaryText(readLiveSync(join(ws, 'nope'))) === '', 'missing file → 空串');

  // 面板列表把「变了」排前面（文件顺序不许决定先看谁）。
  const { writeOpen } = await import('./concerto-open-items.js');
  const item = (key) => ({ key, title: key, probe: { kind: 'path', path: 'x' }, snapshot: { value: 'absent' } });
  await writeOpen(ws, {
    checkedAt: 'T1',
    lastCheck: { at: 'T1', results: { quiet: { state: 'unchanged' }, loud: { state: 'changed' } } },
    items: [item('quiet'), item('loud')],
  });
  const oi = openItemsView(ws, Date.parse('T1'));
  assert(oi.items[0].key === 'loud' && oi.items[1].key === 'quiet', '面板把变了/挂太久的排前面: ' + oi.items.map((x) => x.key).join(','));

  console.log('concerto-live: demo OK');
}
