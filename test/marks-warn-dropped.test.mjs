// #162 落盘失败默认告警：warnDropped 翻转为默认响（CS_MARKS_QUIET=1 才静音）。
// 真实失败注入：在 DSH_COORDINATE_DIR 里建一个名叫 marks.json 的**目录** → 读写必然失败
// （Windows 上是 EISDIR / rename EPERM），不打桩、不 mock。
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

const writeFails = (lines) => lines.filter((l) => /写盘失败/.test(l));

test('#162 默认环境：落盘失败打一条含 marks.json 与登记文案的告警', () => {
  delete process.env.CS_MARKS_QUIET;
  delete process.env.CS_MARKS_DEBUG;
  const lines = captureWarn(() => markChild('w162-default', { role: 'worker', label: 'issue:162' }));
  const reg = lines.find((l) => /marks\.json.*失败/.test(l));
  assert.ok(reg, `默认环境必须告警，实际 ${lines.length} 条：${lines.join(' | ')}`);
  assert.match(reg, /(读取|写盘|登记)/, `告警须含 what 文案：${reg}`);
  console.log('[#162 实际告警行]', lines.join(' | '));
});

// 计数表是进程级、只增不删。要断言「第 11 次」必须自己从 0 数起，不能吃前一条用例留下的 1 次
// —— 否则单独跑这一条（--test-name-pattern）永远到不了 11。带查询串的第二个模块实例 = 自己的一份计数表（#165）。
test('#162 同类失败第 11 次打「已累计 11 条」，第 2~10 条不各刷一行（真实失败）', async () => {
  delete process.env.CS_MARKS_QUIET;
  const sole = await import(`../lib/session-roles.js?agg=${Date.now()}`);
  const perCall = [];
  for (let i = 0; i < 11; i += 1) {
    perCall.push(writeFails(captureWarn(
      () => sole.updateMarksFile((all) => ({ ...all, [`agg-${i}`]: { role: 'worker' } })),
    )));
  }
  assert.equal(perCall[0].length, 1, `第 1 次应照常打一条：${JSON.stringify(perCall[0])}`);
  for (let i = 1; i < 10; i += 1) {
    assert.deepEqual(perCall[i], [], `第 ${i + 1} 条同类失败不该再刷屏：${perCall[i].join(' | ')}`);
  }
  assert.equal(perCall[10].length, 1, `第 11 次应打一条汇总：${JSON.stringify(perCall[10])}`);
  assert.match(perCall[10][0], /已累计 11 条/, perCall[10][0]);
  console.log('[#162 汇总行]', perCall[10][0]);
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
