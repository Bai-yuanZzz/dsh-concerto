// lib/studio-merge-lock.js — 同仓合并的进程内串行锁（自 index.js 原样搬出）。
//
// 为什么单独成文件（#137）：自动合并（index.js 的 autoMergeAfterPass）与手动 code_merge
// （tools-merge.js）必须共用同一把锁，而 tools-merge 由 tools.js 装配、tools.js 又被
// index.js 引入 —— 从 index.js 反向 import 会成环。锁独立成模块，两条路各自 import，
// 不存在第二份实现。
import { lettersRoot } from './studio-letters.js';

// 同仓自动合并的进程内串行锁（#86 审校②）：MAX_GROUPS=2 时两个 reviewer 可能同时收尾，
// 并发跑 mergeWorkspace（副本 npm test、漂移检查、git merge）会撞 index.lock、被误判 MERGE_CONFLICT。
// #137：手动 code_merge 同样走这把锁 —— 一条在删副本、一条在跑 npm test 的竞态就是它放过去的。
// ponytail: 进程内锁，同一 .coordinate 根排队；多进程/多 DSH 实例不管 —— 真要跨进程得上文件锁，
// Windows 上删不掉会留死锁，不值得，等真出现多实例部署再说。
const mergeLocks = new Map();

/** 同一 dir 上串行执行 fn；前一个没跑完，后一个排队等。导出给串行化测试直接验证队列行为。 */
export function withMergeLock(dir, fn) {
  const key = String(lettersRoot(dir) ?? dir).toLowerCase();
  const prev = mergeLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn); // 前一个失败也放行下一个（它自己已经落过 reviewNote）
  mergeLocks.set(key, next.catch(() => {}));
  return next;
}
