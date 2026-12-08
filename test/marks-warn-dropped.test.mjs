// #162 落盘/读取失败默认告警：warnDropped 翻转为默认响（CS_MARKS_QUIET=1 才静音），同类每 10 条汇总一次。
//
// #167 之后，**写路径**的读失败不再降级成空表（会抛 `MARKS_READ_FAILED` 并中止写入，见
// test/marks-read-failure.test.mjs），所以本文件的真实失败注入改打**只读查询路径**
// （`markOf` → `loadMark` → 宽松 `readMarksFile`，读失败 → 空表 + 告警）：
// #162 的契约（默认响 / QUIET 静音 / 第 11 条汇总）在这里一如既往地可测。
//
// 真实失败注入：在 DSH_COORDINATE_DIR 里建一个名叫 marks.json 的**目录** → 读必然失败（EISDIR），
// 不打桩、不 mock。
import './helpers/coordinate-home.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';
import { markOf } from '../lib/session-roles.js';

const MARKS_PATH = join(COORDINATE_DIR, 'marks.json');
mkdirSync(MARKS_PATH, { recursive: true }); // 目录占位：一切读 marks.json 必然失败

function captureWarn(fn) {
  const lines = [];
  const real = console.warn;
  console.warn = (msg) => lines.push(String(msg));
  try { fn(); } finally { console.warn = real; }
  return lines;
}

const readFails = (lines) => lines.filter((l) => /读取失败/.test(l));

test('#162 默认环境：宽松读失败打一条含 marks.json 与「读取」文案的告警', () => {
  delete process.env.CS_MARKS_QUIET;
  delete process.env.CS_MARKS_DEBUG;
  const lines = captureWarn(() => markOf('w162-default'));
  const reg = lines.find((l) => /marks\.json.*失败/.test(l));
  assert.ok(reg, `默认环境必须告警，实际 ${lines.length} 条：${lines.join(' | ')}`);
  assert.match(reg, /读取失败/, `告警须含 what 文案：${reg}`);
  console.log('[#162 实际告警行]', lines.join(' | '));
});

// 计数表是进程级、只增不删：上面这条已产生 1 条「读取」失败，这里再攒 10 条到 11。
test('#162 同类失败第 11 次打「已累计 11 条」，第 2~10 条不各刷一行（真实失败）', () => {
  delete process.env.CS_MARKS_QUIET;
  const perCall = [];
  for (let i = 0; i < 10; i += 1) {
    perCall.push(readFails(captureWarn(() => markOf(`agg-${i}`))));
  }
  for (let i = 0; i < 9; i += 1) {
    assert.deepEqual(perCall[i], [], `第 ${i + 2} 条同类失败不该再刷屏：${perCall[i].join(' | ')}`);
  }
  assert.equal(perCall[9].length, 1, `第 11 次应打一条汇总：${JSON.stringify(perCall[9])}`);
  assert.match(perCall[9][0], /已累计 11 条/, perCall[9][0]);
  console.log('[#162 汇总行]', perCall[9][0]);
});

test('#162 CS_MARKS_QUIET=1：一条都不打', () => {
  process.env.CS_MARKS_QUIET = '1';
  try {
    const lines = captureWarn(() => markOf('w162-quiet'));
    assert.deepEqual(lines, [], `QUIET=1 必须静音，实际：${lines.join(' | ')}`);
  } finally {
    delete process.env.CS_MARKS_QUIET;
  }
});
