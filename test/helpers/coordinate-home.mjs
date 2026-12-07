/**
 * #147 测试隔离：把 `lib/session-roles.js` 的落盘目录从生产 `~/.dsh/coordinate`
 * 挪到本次进程的临时目录。
 *
 * 用法（**必须是第一个 import**，ESM 按出现顺序求值，库模块在这之后才读到 env）：
 *
 *   import './helpers/coordinate-home.mjs';
 *   import { markChild } from '../lib/session-roles.js';
 *
 * 不能靠 `--import`：测试由 `node --test test/*.test.mjs` 逐文件起进程，没有加载钩子。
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
