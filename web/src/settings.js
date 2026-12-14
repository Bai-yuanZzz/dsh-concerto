/* 界面偏好：唯一存储点 localStorage `concerto.settings`。
   读写一律不抛（无痕模式 / 坏 JSON / 手改出脏值都回默认），跨面板用 storage 事件跟随。 */
const KEY = 'concerto.settings';

export const DEFAULTS = Object.freeze({
  todoFloat: Object.freeze({ enabled: false, autostart: false }),
  openItems: Object.freeze({ intervalHours: 6, sortMode: 'auto', badgeRule: 'attention' }),
  ui: Object.freeze({ showIssueLinks: true }),
});

const stringEnum = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
const hours = (value) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 1 && n <= 72 ? n : DEFAULTS.openItems.intervalHours;
};

export function normalize(raw) {
  const todoFloat = (raw && raw.todoFloat) || {};
  const openItems = (raw && raw.openItems) || {};
  const ui = (raw && raw.ui) || {};
  return {
    todoFloat: {
      enabled: bool(todoFloat.enabled, DEFAULTS.todoFloat.enabled),
      autostart: bool(todoFloat.autostart, DEFAULTS.todoFloat.autostart),
    },
    openItems: {
      intervalHours: hours(openItems.intervalHours),
      sortMode: stringEnum(openItems.sortMode, ['auto', 'manual'], DEFAULTS.openItems.sortMode),
      badgeRule: stringEnum(openItems.badgeRule, ['attention', 'all'], DEFAULTS.openItems.badgeRule),
    },
    ui: { showIssueLinks: bool(ui.showIssueLinks, DEFAULTS.ui.showIssueLinks) },
  };
}

function store() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

export function loadSettings() {
  let raw = null;
  try { raw = JSON.parse(store()?.getItem(KEY) || 'null'); } catch { raw = null; }
  return normalize(raw);
}

/* patch 只需给要改的分组：saveSettings({ openItems: { intervalHours: 12 } }) */
export function saveSettings(patch) {
  const current = loadSettings();
  const merged = { ...current };
  for (const group of Object.keys(DEFAULTS)) {
    if (patch && patch[group] && typeof patch[group] === 'object') merged[group] = { ...current[group], ...patch[group] };
  }
  const next = normalize(merged);
  try { store()?.setItem(KEY, JSON.stringify(next)); } catch { /* 写不进去就只在本页生效 */ }
  emit(next);
  return next;
}

const listeners = new Set();
let watching = false;

function emit(settings) {
  for (const fn of [...listeners]) { try { fn(settings); } catch { /* 单个订阅者出错不影响其它 */ } }
}

/* 订阅偏好变化；返回退订函数。另一个面板改了设置也会通知（storage 事件）。 */
export function onSettingsChange(fn) {
  listeners.add(fn);
  if (!watching && typeof window !== 'undefined' && window.addEventListener) {
    watching = true;
    window.addEventListener('storage', (e) => {
      if (e.key === KEY || e.key == null) emit(loadSettings());
    });
  }
  return () => listeners.delete(fn);
}
