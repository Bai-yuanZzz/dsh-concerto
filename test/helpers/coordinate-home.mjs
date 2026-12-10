/**
 * #147 测试隔离：把 `lib/session-roles.js` 的落盘目录从生产 `~/.dsh/coordinate`
 * 挪到本次进程的临时目录。
 *
 * 用法（**必须是第一个 import**，ESM 按出现顺序求值，库模块在这之后才读到 env）：
 *
 *   import './helpers/coordinate-home.mjs';
 *   import { markChild } from '../lib/session-roles.js';
 *
 * 为什么这份 import 必须写在每个文件里，而不是指望跑法代劳：
 *
 * 合并闸 `lib/studio-gates-merge.js:419` 是 `const source = targetStages.length > 0 ? targetStages
 * : wtStages;` —— 取的**优先是合并目标（主干）的 scripts.test 原文**，不是副本的。所以分支在
 * 副本 `package.json` 里加 `--import` 对闸无效；副本靠 `--import` 拿隔离就会在闸里裸跑（#147
 * 第二轮就是这么红的：当时主干脚本还没带 `--import`）。闸后来顺带有了预加载，只是因为合并后
 * 主干脚本自己带了它 —— 那是运气，不是契约。
 *
 * 三条跑法共用一条兜底：**文件第一行自己 import 本模块**。
 *
 * 1. 合并闸：`npm test`（`:449`）或改写时跑主干脚本三段原文 —— 读的是主干，与分支怎么写无关。
 * 2. 人工直跑 `node --test test/*.test.mjs` —— 不经过 `package.json`。
 * 3. 任何跑法里子进程继承不到 env 的场合。
 *
 * 本模块自己会设 `DSH_COORDINATE_DIR` + `DSH_TEST_GUARD=1`，所以只要 import 到了，写生产路径
 * 就会被改成写本次进程独占的临时目录；漏了这行也不会静默放过 —— 硬闸把它拦成
 * `PRODUCTION_WRITE_REFUSED` 红（`test/marks-path-guard.test.mjs` 守这条）。
 * 当前带这行首 import 的文件：plan-section / receipt-scope-notes / auto-merge / bind-existing /
 * gate-sessions / gate-mark-keys / mark-name-taken / marks-ownership / marks-concurrency / marks-read-failure。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const COORDINATE_DIR = mkdtempSync(join(tmpdir(), 'cs-coord-test-'));

process.env.DSH_COORDINATE_DIR = COORDINATE_DIR;
process.env.DSH_TEST_GUARD = '1';

/**
 * 子进程 env（#233）：spawn / execFile 起 node 时用它，别手抄那几个变量 ——
 * 抄漏 `DSH_COORDINATE_DIR` 子进程就写真实 `~/.dsh`，而 preload 只覆盖本进程。
 * 需要给子进程额外变量时传进来，后者覆盖前者。
 */
export function childEnv(extra = {}) {
  return { ...process.env, DSH_COORDINATE_DIR: COORDINATE_DIR, DSH_TEST_GUARD: '1', ...extra };
}

process.on('exit', () => {
  try { rmSync(COORDINATE_DIR, { recursive: true, force: true }); } catch { /* 清不掉不影响测试 */ }
});
