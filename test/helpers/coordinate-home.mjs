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
 * 合并闸 `lib/concerto-gates-merge.js:419` 是 `const source = targetStages.length > 0 ? targetStages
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
 * 凡 import 到 `lib/session-roles.js` 的测试文件都该带这行首 import；清单会漂，别在这里数。
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * #246 共享进程的落点自检：`--test-isolation=none` 下全仓共用一个进程、一份 `COORDINATE_DIR`，
 * 任何夹具在共享根上 `mkdirSync(<根>/marks.json)`，后面每条读 marks 的用例都变成
 * `EISDIR`（主干 812/812 全红，首条 `<根>/marks.json` 是个目录）。两层拦，都在这里：
 *
 *   1. **名额预留**：启动时把 `<根>/marks.json` 占成一个空表文件。再有人对同一路径
 *      `mkdirSync(…, {recursive:true})` 会当场 `EEXIST` —— 红的是那个夹具自己，不是后面 800 条。
 *      要造「marks.json 是目录」的夹具请自带 `mkdtempSync` 目录并把 `DSH_COORDINATE_DIR`
 *      临时指过去（范例：`test/marks-warn-dropped.test.mjs`）。
 *   2. **继承自检**：导入前若 `DSH_COORDINATE_DIR/marks.json` 已是目录（上一轮跑残留、或上游
 *      进程传进来的共享根被污染），直接报 `TEST_COORDINATE_POLLUTED`，不再让每条用例各报一次
 *      EISDIR。ESM 模块求值失败会被缓存，所以每个进程只报一次。
 *
 * 只有文件名恰好是 `marks.json` 的位置被预留；其余落点仍按各文件自己的隔离来。
 */
assertMarksSlotNotDirectory(process.env.DSH_COORDINATE_DIR, '导入前继承的 DSH_COORDINATE_DIR');

export const COORDINATE_DIR = mkdtempSync(join(tmpdir(), 'cs-coord-test-'));

process.env.DSH_COORDINATE_DIR = COORDINATE_DIR;
process.env.DSH_TEST_GUARD = '1';
reserveMarksSlot(COORDINATE_DIR);

function assertMarksSlotNotDirectory(dir, source) {
  const base = String(dir ?? '').trim();
  if (!base) return;
  const marks = join(base, 'marks.json');
  let stat;
  try {
    stat = statSync(marks);
  } catch {
    return;   // 不存在 = 干净
  }
  if (!stat.isDirectory()) return;
  const error = new Error(
    `测试污染：${marks} 是一个目录（来源：${source}）。`
    + '共享落盘根上的 marks.json 被某个用例/上一次跑建成了目录，之后每条读它的用例都会 EISDIR。'
    + `先删掉这个目录（rmdir "${marks}"）再跑；夹具要「marks.json 是目录」请用自己的 mkdtempSync 目录（#246）。`,
  );
  error.code = 'TEST_COORDINATE_POLLUTED';
  throw error;
}

function reserveMarksSlot(dir) {
  try {
    writeFileSync(join(dir, 'marks.json'), '{}', { flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;   // 已被别人建了（正常不会）；目录形态由后面读盘自己报
  }
}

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
