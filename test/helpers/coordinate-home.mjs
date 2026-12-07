/**
 * #147 测试隔离：把 `lib/session-roles.js` 的落盘目录从生产 `~/.dsh/coordinate`
 * 挪到本次进程的临时目录。
 *
 * 用法（**必须是第一个 import**，ESM 按出现顺序求值，库模块在这之后才读到 env）：
 *
 *   import './helpers/coordinate-home.mjs';
 *   import { markChild } from '../lib/session-roles.js';
 *
 * 覆盖两条跑法，缺一条就会漏：
 *
 * 1. `npm test` —— `package.json` 用 `--import ./test/helpers/coordinate-home.mjs` 预加载
 *    （Node 24 的内嵌 runner 会把 `execArgv` 塞进测试子进程的 runArgs，所以 `--import`
 *    确实生效，`--test` 之前带它即可）。
 * 2. 合并闸 / 人工直跑 `node --test test/*.test.mjs` —— 不走 `package.json`，`--import`
 *    不存在。所以**凡是在本进程里经 `dispatchSubmitAction` → `markChild` 落盘的测试文件，
 *    都必须自己把本模块放在第一个 import**（实测只有 `test/plan-section.test.mjs` 与
 *    `test/receipt-scope-notes.test.mjs` 两条路径这样做；漏了会被闸拦成 4 条红）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const COORDINATE_DIR = mkdtempSync(join(tmpdir(), 'cs-coord-test-'));

process.env.DSH_COORDINATE_DIR = COORDINATE_DIR;
process.env.DSH_TEST_GUARD = '1';

process.on('exit', () => {
  try { rmSync(COORDINATE_DIR, { recursive: true, force: true }); } catch { /* 清不掉不影响测试 */ }
});
