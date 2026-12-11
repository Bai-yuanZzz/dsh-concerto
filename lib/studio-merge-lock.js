// lib/studio-merge-lock.js — 同仓合并的进程内串行锁（自 index.js 原样搬出）。
//
// 为什么单独成文件（#137）：自动合并（index.js 的 autoMergeAfterPass）与手动 code_merge
// （tools-merge.js）必须共用同一把锁，而 tools-merge 由 tools.js 装配、tools.js 又被
// index.js 引入 —— 从 index.js 反向 import 会成环。锁独立成模块，两条路各自 import，
// 不存在第二份实现。
import { resolve } from 'node:path';
import { lettersRoot } from './studio-letters.js';

// 同仓自动合并的进程内串行锁（#86 审校②）：MAX_GROUPS=2 时两个 reviewer 可能同时收尾，
// 并发跑 mergeWorkspace（主工作树上的合并树 npm test、漂移检查、git merge）会撞 index.lock、被误判 MERGE_CONFLICT。
// #137：手动 code_merge 同样走这把锁 —— 一条在删副本、一条在跑 npm test 的竞态就是它放过去的。
// ponytail: 进程内锁，同一 .coordinate 根排队；多进程/多 DSH 实例不管 —— 真要跨进程得上文件锁，
// Windows 上删不掉会留死锁，不值得，等真出现多实例部署再说。
const mergeLocks = new Map();

/** 同一 dir 上串行执行 fn；前一个没跑完，后一个排队等。导出给串行化测试直接验证队列行为。 */
export function withMergeLock(dir, fn) {
  // 键必须先归一：lettersRoot 对「仓根」走 existsSync 循环、返回原生反斜杠路径，对
  // `.coordinate/worktrees/<id>` 走正则 cut、返回正斜杠 —— 同一个仓两种字符串会静默开出两把锁，
  // 而手动 code_merge 的 dir 正来自会话 cwd（在副本里发起就是副本路径）。resolve 抹平分隔符与尾斜杠。
  // #145 实测：生产布局（副本在 `<仓根>/.coordinate/worktrees/<id>`）两条路归一后**相等**，
  // 所以 #143 那次的并行不是键不等造成的（是进程内锁挡不住另一个进程/旧宿主，闸内快照过期）；
  // mergeWorkspace 已改成落闸前现读台账。唯一已知键不等的情形：副本建在仓根之外
  // （`git worktree add ../x`），此时 lettersRoot 认不出归属 —— 生产不走这条，真遇到再按 .git 文件归一。
  const key = resolve(lettersRoot(dir) ?? dir).toLowerCase();
  const prev = mergeLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn); // 前一个失败也放行下一个（它自己已经落过 reviewNote）
  mergeLocks.set(key, next.catch(() => {}));
  return next;
}
