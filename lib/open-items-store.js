/**
 * dsh-agent-team-autonomy / open-items-store —— open.json / open-archive.json / open-config.json
 * 的读写与条目模型（自 lib/studio-open-items.js 拆出，纯搬家，零行为变化）。
 *
 * 落盘：`<项目根>/.coordinate/open.json`
 *   { version, checkedAt, lastCheck: { at, results: { [key]: {state,value,reason,link} } },
 *     items: [{ seq, key, title, detail, probe, snapshot, verifiedAt, verifiedBy }] }
 * 清理留痕：`<项目根>/.coordinate/open-archive.json` —— 清掉的条目追加在这里，不真删。
 *
 * 固定间隔（用户 m39463）：间隔/开关读 `.coordinate/open-config.json`
 * （`{ intervalHours, enabled }`，缺省 6 小时、开），坏值回落常量。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */
import { readFileSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { lettersRoot } from './studio-letters.js';

export const OPEN_FILE = 'open.json';
export const ARCHIVE_FILE = 'open-archive.json';
export const CONFIG_FILE = 'open-config.json';
/** 机器比对间隔：缺省 6 小时（open-config.json 的 intervalHours 可改，坏值回落这里）。 */
export const DEFAULT_INTERVAL_HOURS = 6;
export const CHECK_INTERVAL_MS = DEFAULT_INTERVAL_HOURS * 60 * 60 * 1000;

const STUDIO_DIR = '.coordinate';
/** open.json 的 schema 版本（清档时一并写入）。 */
export const SCHEMA = 1;
/** 面板只显示短标签；条目多了自己去看 open.json。 */
export const MAX_VIEW_ITEMS = 8;

/** 条目永远落到主仓根（与信件/心跳同口径），不落进副本。 */
export function openRoot(p) {
  try { return lettersRoot(p); } catch { return String(p ?? ''); }
}

function studioFile(root, name) {
  return join(openRoot(root), STUDIO_DIR, name);
}
export function openPath(root) { return studioFile(root, OPEN_FILE); }
export function archivePath(root) { return studioFile(root, ARCHIVE_FILE); }
export function openConfigPath(root) { return studioFile(root, CONFIG_FILE); }

/**
 * 读 open-config.json（可选文件）：`{ intervalHours, enabled }`。
 * 坏值/坏文件一律回落常量，绝不抛 —— 面板改的就是这个文件，手改坏了不该炸心跳。
 * @returns {{intervalHours:number, intervalMs:number, enabled:boolean}}
 */
export function readOpenConfig(root) {
  const fallback = { intervalHours: DEFAULT_INTERVAL_HOURS, intervalMs: CHECK_INTERVAL_MS, enabled: true };
  let raw;
  try { raw = JSON.parse(readFileSync(openConfigPath(root), 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
  const hours = Number(raw.intervalHours);
  const intervalHours = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_INTERVAL_HOURS;
  return { intervalHours, intervalMs: intervalHours * 60 * 60 * 1000, enabled: raw.enabled !== false };
}

/**
 * 字段归一：坏值一律降级成空串/空对象，一个手改坏文件不该炸掉心跳。
 * **不裁剪**：未知字段（手写的 doneAt/doneBy/任意扩展）原样带过 —— 所有写回路径都是
 * 「读出来的内存对象整表回写」，白名单裁剪会让它们下一次心跳后静默消失（issue #43）。
 */
export function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const probe = raw.probe && typeof raw.probe === 'object' ? raw.probe : null;
  const snapshot = raw.snapshot && typeof raw.snapshot === 'object' ? raw.snapshot : null;
  const seq = Number(raw.seq);
  return {
    ...raw,
    /** 待办序号：面板与心跳文案都用它（`待办 #3`）。 */
    seq: Number.isSafeInteger(seq) && seq > 0 ? seq : 0,
    key: String(raw.key ?? '').trim(),
    title: String(raw.title ?? '').trim(),
    detail: String(raw.detail ?? ''),
    probe: probe ? { ...probe } : null,
    snapshot: snapshot ? { ...snapshot, value: String(snapshot.value ?? 'absent'), at: String(snapshot.at ?? '') } : null,
    verifiedAt: String(raw.verifiedAt ?? ''),
    verifiedBy: String(raw.verifiedBy ?? ''),
  };
}

/**
 * 重复 key：保留第一条、丢弃后面的并 warn（不抛）。
 * results 以 key 为唯一键，重复条目会让比对结果互相覆盖 —— 与其悄悄丢一半，不如第一条说了算。
 */
function dedupeByKey(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (seen.has(item.key)) {
      console.warn(`[code-studio] open.json 重复 key「${item.key}」：保留第一条（seq=${out.find((it) => it.key === item.key)?.seq ?? 0}），丢弃 seq=${item.seq}`);
      continue;
    }
    seen.add(item.key);
    out.push(item);
  }
  return out;
}

/**
 * 读 open.json。坏文件/不存在都返回空壳，绝不抛。
 * 容忍裸数组（手写格式）、容忍 lastCheck 缺失（→ 当作「该跑了」）。
 */
export function readOpen(root) {
  const empty = { version: SCHEMA, checkedAt: '', lastCheck: null, items: [] };
  let raw;
  try { raw = JSON.parse(readFileSync(openPath(root), 'utf8').replace(/^\uFEFF/, '')); } catch { return empty; }
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
  const items = dedupeByKey(list.map(normalizeItem).filter((item) => item && item.key));
  const check = raw?.lastCheck && typeof raw.lastCheck === 'object' ? raw.lastCheck : null;
  const results = check?.results && typeof check.results === 'object' ? check.results : null;
  const checkedAt = String(check?.at ?? raw?.checkedAt ?? '');
  return {
    version: SCHEMA,
    checkedAt: Number.isFinite(Date.parse(checkedAt)) ? checkedAt : '',
    lastCheck: results ? { at: checkedAt, results } : null,
    items,
  };
}

export function writeAtomic(file, body) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  try { renameSync(tmp, file); } catch (error) {
    try { unlinkSync(tmp); } catch { /* 临时文件清不掉不挡主流程 */ }
    throw error;
  }
}

/** 原子写整份 open.json。条目只由 Agent/用户写；这里不建 DSL、不校验语义。 */
export function writeOpen(root, data) {
  const items = dedupeByKey((Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []))
    .map(normalizeItem).filter(Boolean));
  const body = {
    version: SCHEMA,
    checkedAt: String(data?.checkedAt ?? ''),
    lastCheck: data?.lastCheck ?? null,
    items,
  };
  writeAtomic(openPath(root), body);
  return body;
}

/**
 * 读-改-写里**只动自己那一行**：按 key 定位后 merge，不整表覆盖。
 * 这是并发写盘的收敛手段（两个 Agent 同时回写不会互相抹掉对方的条目字段），
 * 但不是互斥：同一毫秒级窗口里仍可能丢一次更新（见 checkOpenItems 上的 ponytail 注释）。
 * @returns {object|null} 更新后的条目；找不到 key 返回 null
 */
export function updateOpenItem(root, key, patch) {
  const latest = readOpen(root);
  const target = String(key ?? '').trim();
  let hit = null;
  const items = latest.items.map((item) => {
    if (item.key !== target) return item;
    hit = normalizeItem({ ...item, ...(patch ?? {}), key: item.key });
    return hit;
  });
  if (!hit) return null;
  writeOpen(root, { ...latest, items });
  return hit;
}

/**
 * 新增一条待办（#180：机器自己发现「有东西没能落地」时要能开单，不必等人手写 open.json）。
 * 按 key 去重：已存在就只刷新标题/详情（保留 verifiedAt 等人手写的字段），不重复开。
 * seq 取现有最大值 +1 —— 面板与心跳按 seq 显示「待办 #N」。
 * @returns {object} 落盘后的条目
 */
export function appendOpenItem(root, { key, title, detail = '', probe = null } = {}) {
  const target = String(key ?? '').trim();
  if (!target) throw new Error('appendOpenItem 需要非空 key');
  const latest = readOpen(root);
  const existed = latest.items.find((item) => item.key === target);
  const now = new Date().toISOString();
  let hit;
  let items;
  if (existed) {
    hit = normalizeItem({ ...existed, title: title ?? existed.title, detail, updatedAt: now });
    items = latest.items.map((item) => (item.key === target ? hit : item));
  } else {
    const seq = latest.items.reduce((max, item) => Math.max(max, Number(item.seq) || 0), 0) + 1;
    hit = normalizeItem({ seq, key: target, title, detail, probe, updatedAt: now });
    items = [...latest.items, hit];
  }
  writeOpen(root, { ...latest, items });
  return hit;
}

/** 只读 archive 条目（容错裸数组）。 */export function readArchive(root) {
  let raw;
  try { raw = JSON.parse(readFileSync(archivePath(root), 'utf8').replace(/^\uFEFF/, '')); } catch { return []; }
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
  return list.filter((item) => item && typeof item === 'object');
}
