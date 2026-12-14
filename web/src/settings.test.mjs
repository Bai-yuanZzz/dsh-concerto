import assert from 'node:assert/strict';
import { DEFAULTS, loadSettings, onSettingsChange, saveSettings } from './settings.js';

const KEY = 'concerto.settings';
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

// 默认值：空存储、坏 JSON、非对象 JSON 都回同一份
assert.deepEqual(loadSettings(), DEFAULTS);
mem.set(KEY, '{oops');
assert.deepEqual(loadSettings(), DEFAULTS);
mem.set(KEY, 'null');
assert.deepEqual(loadSettings(), DEFAULTS);
mem.set(KEY, '42');
assert.deepEqual(loadSettings(), DEFAULTS);

// patch 只合并给定分组，其余保持
let next = saveSettings({ openItems: { intervalHours: 12 } });
assert.equal(next.openItems.intervalHours, 12);
assert.equal(next.openItems.sortMode, 'auto');
assert.equal(next.todoFloat.enabled, false);
assert.equal(JSON.parse(mem.get(KEY)).openItems.intervalHours, 12);
assert.equal(loadSettings().openItems.sortMode, 'auto');

// 脏值归一：越界/类型不对/枚举不认识都回默认
mem.set(KEY, JSON.stringify({
  todoFloat: { enabled: 'yes', autostart: true },
  openItems: { intervalHours: 999, sortMode: 'random', badgeRule: 'all' },
  ui: { showIssueLinks: 0 },
}));
const dirty = loadSettings();
assert.equal(dirty.todoFloat.enabled, false);
assert.equal(dirty.todoFloat.autostart, true);
assert.equal(dirty.openItems.intervalHours, 6);
assert.equal(dirty.openItems.sortMode, 'auto');
assert.equal(dirty.openItems.badgeRule, 'all');
assert.equal(dirty.ui.showIssueLinks, true);

// 浮层「角标规则」读写的是 openItems.badgeRule（todoFloat 下同名键会被 normalize 丢掉）
next = saveSettings({ openItems: { badgeRule: 'all' } });
assert.equal(next.openItems.badgeRule, 'all');
assert.equal(JSON.parse(mem.get(KEY)).openItems.badgeRule, 'all');
assert.equal(loadSettings().openItems.badgeRule, 'all');

// 回归锁：badgeRule 只在 openItems 下；写进 todoFloat 的会被丢掉，不会被静默读成默认
next = saveSettings({ todoFloat: { badgeRule: 'all' } });
assert.equal('badgeRule' in next.todoFloat, false);
assert.equal('badgeRule' in JSON.parse(mem.get(KEY)).todoFloat, false);
assert.equal(next.openItems.badgeRule, 'all');

// 订阅：保存即通知，退订后不再通知
let seen = 0;
let latest = null;
const off = onSettingsChange((s) => { seen += 1; latest = s; });
saveSettings({ ui: { showIssueLinks: false } });
assert.equal(seen, 1);
assert.equal(latest.ui.showIssueLinks, false);
off();
saveSettings({ ui: { showIssueLinks: true } });
assert.equal(seen, 1);

// 存储不可用（无痕/受限）时读写也不抛
globalThis.localStorage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
assert.deepEqual(loadSettings(), DEFAULTS);
assert.equal(saveSettings({ ui: { showIssueLinks: false } }).ui.showIssueLinks, false);
delete globalThis.localStorage;

console.log('settings: defaults / patch merge / dirty JSON / subscribe / storage-denied OK');
