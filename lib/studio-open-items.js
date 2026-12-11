/**
 * dsh-agent-team-autonomy / studio-open-items —— 「还剩什么」的可核验落盘（issue #42 A：后端）。
 *
 * 落盘与条目模型在 `./open-items-store.js`；机器比对（probe/判定/台账关联/视图行）在
 * `./open-items-probe.js`；自检 demo 在 `./open-items-demo.js`。本文件是 barrel + 编排与
 * 出口（checkOpenItems / verify / clear / 心跳行 / 面板文本），对外导出名与拆分前一致，
 * 调用方 import 不用改。
 *
 * 因为待办和单是挂在一起的，机器报 `changed` 之后**必须读一次单台账**：
 *   issue.openRef = { seq, key, part } —— 这一单做完待办里的哪一部分。
 *   - 相关单全都 DONE → `readyToClear`（提醒用户去面板点清理，机器不自动清）；
 *   - 还有单在飞      → `inProgress`；
 *   - 一条单都没有    → `noIssue`（提醒该开单）。
 * 只在已经发生的 code_op heartbeat / messenger 调用里搭车，绝不自己起轮次或定时器。
 * 手动重跑：删掉 open.json 里的 `checkedAt`（或调用方传 force:true）。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */
import { existsSync } from 'node:fs';
import {
  openPath, archivePath, readOpen, writeOpen, updateOpenItem, readArchive, readOpenConfig, writeAtomic, SCHEMA,
} from './open-items-store.js';
import {
  runProbe, evaluateProbes, linkOf, decorateRows, summarizeOpen,
} from './open-items-probe.js';
// 自检 demo 在 ./open-items-demo.js（node lib/studio-open-items.js 照旧可跑：demo 模块按
// argv[1] 自触发）。
import './open-items-demo.js';

// barrel：既有导出名全部照旧重导出（纯搬家，调用方 import 不改）。
export {
  OPEN_FILE, ARCHIVE_FILE, CONFIG_FILE, DEFAULT_INTERVAL_HOURS, CHECK_INTERVAL_MS, SCHEMA, MAX_VIEW_ITEMS,
  openRoot, openPath, archivePath, openConfigPath, readOpenConfig, normalizeItem,
  readOpen, writeOpen, updateOpenItem, readArchive,
} from './open-items-store.js';
export {
  STALE_MS, runProbe, evaluateProbes, linkOf, decorateRows, summarizeOpen,
} from './open-items-probe.js';

async function loadLedger(root) {
  try {
    const { loadIssues } = await import('./studio-store.js');
    return await loadIssues(openRoot(root));
  } catch { return null; }
}

/**
 * 机器那趟（便宜的一趟）。两条跳过规则：
 *   - open.json 不存在 → 什么都不做（不在每个仓里凭空建文件）。
 *   - open-config 的 enabled=false，或上一个间隔内跑过且已有结果 → 直接用上次结果。
 * 跑了之后：变了且台账里有单的，逐个判 readyToClear / inProgress / noIssue，写进 lastCheck。
 * **不自动清、不自动标完成** —— 清不清由用户验完自己决定。
 *
 * @returns {Promise<{ran:boolean, enabled:boolean, checkedAt:string, rows:Array}>}
 * 非幂等上下文：先读到写入之间若有别的写者，会丢它那次更新（文件本身 tmp+rename 不坏）。
 */
// ponytail: 读-改-写整份 open.json，无文件锁/CAS —— 心跳那趟与 Agent 回写并发时，
// 后写者可能带走一次 verifiedAt/snapshot（文件本身 tmp+rename 不坏）。写回只改机器那两个字段、
// 条目更新按 key 定位后 merge（见 updateOpenItem），把窗口压到最小；真要挡并发就上文件锁/单写者队列。
export async function checkOpenItems(root, { now = Date.now(), intervalMs, force = false, probe = runProbe, write = true, issues, config } = {}) {
  const conf = config && typeof config === 'object' ? { ...readOpenConfig(root), ...config } : readOpenConfig(root);
  let exists = false;
  try { exists = existsSync(openPath(root)); } catch { exists = false; }
  if (!exists) return { ran: false, enabled: conf.enabled, checkedAt: '', rows: [] };
  const data = readOpen(root);
  const cachedRows = decorateRows(data.items, data.lastCheck?.results ?? null, now);
  if (!conf.enabled) return { ran: false, enabled: false, checkedAt: data.checkedAt, rows: cachedRows };
  const lastMs = Date.parse(data.checkedAt) || 0;
  const gap = Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0 ? Number(intervalMs) : conf.intervalMs;
  if (!force && lastMs && now - lastMs < gap && data.lastCheck) {
    return { ran: false, enabled: true, checkedAt: data.checkedAt, rows: cachedRows };
  }
  const results = {};
  for (const row of evaluateProbes(data.items, { root, probe })) {
    results[row.key] = { state: row.state, value: row.value, reason: row.reason };
  }
  // 变了 → 必须看单台账：单上带着「这一单做完待办的哪一部分」。
  const changedKeys = Object.keys(results).filter((key) => results[key].state === 'changed');
  if (changedKeys.length) {
    const ledger = Array.isArray(issues) ? { issues } : await loadLedger(root);
    if (ledger) {
      for (const key of changedKeys) results[key].link = linkOf(key, ledger.issues ?? []);
    }
  }
  const stamp = new Date(now).toISOString();
  // 只改自己那两个字段（checkedAt / lastCheck），按最新一次读盘合并，不整表覆盖条目字段。
  let rows = decorateRows(data.items, results, now);
  if (write) {
    try {
      // 写回前重读一次，只覆盖 checkedAt/lastCheck 两个机器字段（条目的 verifiedAt 等别丢）。
      const latest = readOpen(root);
      await writeOpen(root, { ...latest, checkedAt: stamp, lastCheck: { at: stamp, results } });
      rows = decorateRows(latest.items, results, now);
    } catch { /* 视图写不进去不挡心跳 */ }
  }
  return { ran: true, enabled: true, checkedAt: stamp, rows };
}

/** 只读最近一次机器比对结果（live.json 用：不跑 probe，不写盘）。 */
export function readOpenCheckSync(root, now = Date.now()) {
  let exists = false;
  try { exists = existsSync(openPath(root)); } catch { exists = false; }
  if (!exists) return { checkedAt: '', items: [], total: 0, changed: 0, unverified: 0, stale: 0, readyToClear: 0 };
  const data = readOpen(root);
  const rows = decorateRows(data.items, data.lastCheck?.results ?? null, now);
  return { checkedAt: data.checkedAt, items: rows, ...summarizeOpen(rows) };
}

/**
 * 用户验过了：只记 verifiedAt（条目留在 open.json 里，stale 计时归零）。
 * 面板的首选一键 = 先 verify 再 clear（下面那个函数）；Agent 也可以只做这一步。
 */
export async function verifyOpenItem(root, key, { by = 'user', now = Date.now() } = {}) {
  const stamp = new Date(now).toISOString();
  const item = await updateOpenItem(root, key, { verifiedAt: stamp, verifiedBy: String(by || 'user') });
  return item ? { ok: true, item } : { ok: false, code: 'NOT_FOUND' };
}

/**
 * 清除一条待办：从 open.json 移出，条目追加进 open-archive.json（留痕，不真删）。
 *
 * **只有用户验过才能清**：条目没有 verifiedAt 就拒（`NOT_VERIFIED`）。
 * 路径有两条：面板一次点击（verify + clear 连着做），或用户口头说清、Agent 来跑
 * —— 后者也要求先前已经记过 verifiedAt，机器/Agent 自己无权清。
 * @returns {{ok:boolean, code?:string, archived?:object, message?:string}}
 */
export async function clearOpenItem(root, key, { by = 'user', now = Date.now() } = {}) {
  const latest = readOpen(root);
  const target = String(key ?? '').trim();
  const item = latest.items.find((it) => it.key === target);
  if (!item) return { ok: false, code: 'NOT_FOUND', message: `open.json 里没有 ${target || '(空 key)'}` };
  if (!item.verifiedAt) {
    return {
      ok: false,
      code: 'NOT_VERIFIED',
      message: `待办 ${item.seq ? `#${item.seq} ` : ''}${item.key} 还没被用户验过 —— 先让用户看（面板点一下最快），验过才允许清。`,
    };
  }
  const stamp = new Date(now).toISOString();
  const archived = { ...item, clearedAt: stamp, clearedBy: String(by || 'user') };
  // 先落档再移除：两次写之间有窗口，宁可重复留痕也不丢记录。
  await writeAtomic(archivePath(root), { version: SCHEMA, items: [...readArchive(root), archived] });
  await writeOpen(root, { ...latest, items: latest.items.filter((it) => it.key !== target) });
  return { ok: true, archived };
}

/** 面板一键（用户点击）：先记「验过了」，再清掉。 */
export async function verifyAndClearOpenItem(root, key, { by = 'user', now = Date.now() } = {}) {
  const v = await verifyOpenItem(root, key, { by, now });
  if (!v.ok) return v;
  return clearOpenItem(root, key, { by, now });
}

/**
 * 心跳要的行（没有该报的就返回空数组）：
 *   - 计数一行（变了 / 单在飞 / 该开单 / 挂太久 / 核不了）；
 *   - 该看哪几条（先去重再截断，别让重叠条目把后面的挤掉）；
 *   - 单已全合、只等用户点头清理的那几条 —— 文案里明确让用户去面板点，比让它跑命令快。
 */
export function openHeartbeatLines(rows) {
  const live = Array.isArray(rows) ? rows : [];
  const changed = live.filter((row) => row.state === 'changed');
  const stale = live.filter((row) => row.stale);
  const unverified = live.filter((row) => row.state === 'unverifiable');
  const inProgress = changed.filter((row) => row.link === 'inProgress');
  const noIssue = changed.filter((row) => row.link === 'noIssue');
  const ready = changed.filter((row) => row.link === 'readyToClear');
  const counts = [];
  if (changed.length) counts.push(`变了 ${changed.length}`);
  if (inProgress.length) counts.push(`单在飞 ${inProgress.length}`);
  if (noIssue.length) counts.push(`该开单 ${noIssue.length}`);
  if (stale.length) counts.push(`挂太久 ${stale.length}`);
  if (unverified.length) counts.push(`核不了 ${unverified.length}`);
  if (!counts.length) return [];
  const lines = [`待办 ${live.length}：${counts.join(' · ')}`];
  const keys = [...new Set([...changed, ...stale].map((row) => row.key))].slice(0, 4);
  if (keys.length) lines.push(`待办待核（detail 见 .coordinate/open.json）：${keys.join(' ')}`);
  if (ready.length) {
    const names = ready.slice(0, 3).map((row) => `${row.seq ? `#${row.seq} ` : ''}\`${row.key}\``).join('、');
    lines.push(`待办 ${names} 的单已经合了，去面板点一下清理（比你让我跑命令快）`);
  }
  return lines;
}

/** 面板一行摘要（live.json 的 openItems 之外的文本版）。 */
export function openItemsText(view) {
  if (!view || !view.total) return '';
  const bits = [`共 ${view.total}`];
  if (view.changed) bits.push(`变了 ${view.changed}`);
  if (view.readyToClear) bits.push(`可清 ${view.readyToClear}`);
  if (view.unverified) bits.push(`核不了 ${view.unverified}`);
  if (view.neverVerified) bits.push(`未核 ${view.neverVerified}`);
  if (view.stale) bits.push(`挂太久 ${view.stale}`);
  return `待办 ${bits.join(' · ')}`;
}
