// lib/concerto-merge-lock.js — 同仓合并的进程内串行锁（自 index.js 原样搬出）。
//
// 为什么单独成文件（#137）：自动合并（index.js 的 autoMergeAfterPass）与手动 code_merge
// （tools-merge.js）必须共用同一把锁，而 tools-merge 由 tools.js 装配、tools.js 又被
// index.js 引入 —— 从 index.js 反向 import 会成环。锁独立成模块，两条路各自 import，
// 不存在第二份实现。
import { lettersRoot } from './concerto-letters.js';
import { canonicalKey } from './path-canonical.js';

// 同仓自动合并的进程内串行锁（#86 审校②）：MAX_GROUPS=2 时两个 reviewer 可能同时收尾，
// 并发跑 mergeWorkspace（主工作树上的合并树 npm test、漂移检查、git merge）会撞 index.lock、被误判 MERGE_CONFLICT。
// #137：手动 code_merge 同样走这把锁 —— 一条在删副本、一条在跑 npm test 的竞态就是它放过去的。
// ponytail: 进程内锁，同一 .Concerto 根排队；多进程/多 DSH 实例不管 —— 真要跨进程得上文件锁，
// Windows 上删不掉会留死锁，不值得，等真出现多实例部署再说。
const mergeLocks = new Map();

/** 同一 dir 上串行执行 fn；前一个没跑完，后一个排队等。导出给串行化测试直接验证队列行为。 */
export function withMergeLock(dir, fn) {
  // 键必须先归一：lettersRoot 对「仓根」走 existsSync 循环、返回原生反斜杠路径，对
  // `.Concerto/worktrees/<id>` 走正则 cut、返回正斜杠 —— 同一个仓两种字符串会静默开出两把锁，
  // 而手动 code_merge 的 dir 正来自会话 cwd（在副本里发起就是副本路径）。
  // 归一走 path-canonical（#360/#408）：`resolve` 只抹平分隔符与尾斜杠，抹不平
  // symlink/junction 两套写法（本机 `C:\Users\<u>\source\repos\x` 就是指到 `D:\` 的链接）、
  // 8.3 短名（`CSLOCK~1`）、扩展长度前缀 `\\?\` —— 同一份副本会因此落进两条队。
  // 前提是 lettersRoot 两条分支落在同一个根上：仓根分支走 `findWorkspaceRoot`（#408 起含 #388 的
  // 临时沙箱边界，不再是「任意祖先 .Concerto 都算根」），副本分支把 `.Concerto/worktrees/<id>`
  // 剪回前缀 —— 两条在前缀确是真实仓根时重合。仍未覆盖的是建在仓根之外的副本
  // （`git worktree add ../x`：前缀认不出归属），生产不走这条。
  const key = canonicalKey(lettersRoot(dir) ?? dir);
  const prev = mergeLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn); // 前一个失败也放行下一个（它自己已经落过 reviewNote）
  mergeLocks.set(key, next.catch(() => {}));
  return next;
}
