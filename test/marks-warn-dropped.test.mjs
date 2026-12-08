// #162 落盘失败默认告警：warnDropped 翻转为默认响（CS_MARKS_QUIET=1 才静音）。
// 真实失败注入：在 DSH_COORDINATE_DIR 里建一个名叫 marks.json 的**目录** → 读写必然失败
// （Windows 上是 EPERM/EISDIR），不打桩、不 mock。
import './helpers/coordinate-home.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';
import { markChild } from '../lib/session-roles.js';

const MARKS_PATH = join(COORDINATE_DIR, 'marks.json');
mkdirSync(MARKS_PATH, { recursive: true }); // 目录占位：一切读写 marks.json 必然失败

function captureWarn(fn) {
  const lines = [];
  const real = console.warn;
  console.warn = (msg) => lines.push(String(msg));
  try { fn(); } finally { console.warn = real; }
  return lines;
}

test('#162 默认环境：落盘失败打一条含 marks.json 与登记文案的告警', () => {
  delete process.env.CS_MARKS_QUIET;
  delete process.env.CS_MARKS_DEBUG;
  const lines = captureWarn(() => markChild('w162-default', { role: 'worker', label: 'issue:162' }));
  assert.ok(lines.length >= 1, `默认环境必须告警，实际 0 条`);
  const reg = lines.find((l) => /marks\.json.*失败/.test(l));
  assert.ok(reg, `默认环境必须告警，实际 ${lines.length} 条：${lines.join(' | ')}`);
  assert.match(reg, /(读取|写盘|登记)/, `告警须含 what 文案：${reg}`);
  console.log('[#162 实际告警行]', lines.join(' | '));
});

test('#162 CS_MARKS_QUIET=1：一条都不打', () => {
  process.env.CS_MARKS_QUIET = '1';
  try {
    const lines = captureWarn(() => markChild('w162-quiet', { role: 'worker', label: 'issue:162' }));
    assert.deepEqual(lines, [], `QUIET=1 必须静音，实际：${lines.join(' | ')}`);
  } finally {
    delete process.env.CS_MARKS_QUIET;
  }
});
