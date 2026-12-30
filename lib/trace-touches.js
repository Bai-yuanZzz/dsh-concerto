// #456：合并留痕 —— 一次合并「碰了哪些模块、谁被牵连」落进 issue.touches，
// 必须与 mergeCommit **同一笔**写（分两笔会留下「已 DONE、无 touches」的单，没有任何闸能发现）。
// 机器边（modules / importers / core / tests）与人边（by / batch）分字段：
// 机器边**不进** dependsOn —— dependsOn 是人声明的顺序依赖，机器算出来的命中不是同一回事。
import { protectedCoreHits } from './concerto-core-guard.js';
import { buildImportGraph, fingerprintOf, importersOf } from './module-graph.js';
import { normPath } from './test-impact.js';

export const TOUCHES_SCHEMA = 'touches@1';

const str = (value) => String(value ?? '').trim();

/** 读 issue.touches：老单（没这个字段）返回 null —— 迁移兼容，无留痕不算错。 */
export function touchesOf(issue) {
  const touches = issue?.touches;
  return touches && typeof touches === 'object' && !Array.isArray(touches) ? touches : null;
}

/**
 * 由一次合并的 files 算出 touches（纯函数，唯一实现）。
 * files 为空（docs-only / 无改动）不是错误：modules/importers/core 给空数组，tests 由调用方按 G3 的 reason 决定。
 * @param {{dir?:string, files?:string[], sha?:string, by?:object, tests?:string[], filesTotal?:number}} opts
 *   tests 传 `null`/省略 = 不知道（闸没跑或 skipTest，证据里没有 files）；传数组（含空数组）= 已知。
 *   filesTotal 传闸证据里的 `gate.test.filesTotal`（真实条数）：闸只把前 50 条写进 `files`，
 *   没有总数就判不出「截断了没有」—— 猜出来的截断比不记更坏。
 */
export function touchesOfMerge({ dir, files = [], sha, by = {}, tests = null, filesTotal = null } = {}) {
  const modules = [...new Set((files ?? []).map((p) => normPath(str(p))).filter((p) => p.startsWith('lib/')))].sort();
  // 反向图必须在**合并目标主树**上建（dir），不吃副本自证：副本里的 import 关系可能和被合进来的不是一份。
  const graph = buildImportGraph(dir);
  const fp = fingerprintOf(graph) ?? {};
  // 没有 modules 时 importersOf 的闭包会退化成整张图，这里显式短路。
  const inv = modules.length ? importersOf(graph, modules) : null;
  return {
    schema: TOUCHES_SCHEMA,
    at: new Date().toISOString(),
    commit: str(sha),
    modules,
    core: protectedCoreHits({ files: modules.map((path) => ({ path })) }),
    importers: inv?.closure ?? [],
    // 「不知道」与「确实没人引用」必须在数据上分开：图不可用 / 种子不在图里时 importers:[] 是
    // 「不知道」，被读成「没人引用」就是又一次假绿（同 G3、同 #454 的口径）。
    importersKnown: inv?.known === true,
    tests: [...(tests ?? [])],
    // 同一条口径：skipTest 时闸证据没有 `files`，`tests:[]` 与「确实没有相关测试」同形。
    testsKnown: Array.isArray(tests),
    // #457：闸证据只留前 50 条（同笔写 `filesTotal` 记真实条数）。缺总数时 `Number(null)` 是 0、
    // `Number(undefined)` 是 NaN，比较都成立不了 —— 「不知道有没有截断」不许读成「截断了」。
    testsTruncated: Array.isArray(tests) && Number(filesTotal) > tests.length,
    graph: { files: fp.files ?? 0, edges: fp.edges ?? 0, edgeHash: str(fp.edgeHash).slice(0, 8) },
    by: { host: by.host ?? null, sessionId: by.sessionId ?? null, via: by.via ?? null },
    batch: null,
  };
}

/**
 * 幂等：同一 commit 重放 → 原样返回旧记录（逐字段相等，at 也不刷新）；
 * 换了 commit 才覆盖，旧的一笔压进 prev。不建 history 数组 —— 没有消费方。
 */
export function mergeTouches(prev, next) {
  if (!prev) return next;
  if (str(prev.commit) && str(prev.commit) === str(next.commit)) return prev;
  return { ...next, prev: { commit: str(prev.commit), at: prev.at ?? null } };
}

/**
 * 留痕缺失的告警码（只提醒，不拒合并）。
 * 只有「已 DONE + 有 mergeCommit + touches 缺 + 也没记下写失败」才算 —— 老单没这个字段，
 * 拿它去 FAIL 等于把整段历史判成违规。
 */
export function touchesWarning(issue) {
  if (str(issue?.status).toUpperCase() !== 'DONE') return null;
  if (!str(issue?.mergeCommit)) return null;
  if (touchesOf(issue)) return null;
  if (str(issue?.touchesWriteFailedAt)) return null;
  return 'TOUCHES_MISSING';
}

/**
 * `TOUCHES_MISSING` 的说明文案（告警/报告拼给人看的那一句）。
 * PR 模式直到 #457 才在远端回写那一笔里落 touches，之前落地的单全都没有留痕 ——
 * 那是历史数据，不是漏写；把 150 张老单一律说成故障，人就会把真漏写淹掉。
 */
export const TOUCHES_MISSING_HINT = 'PR 模式在 #457 之前落地的历史单没有留痕，属预期，不是故障；只有之后收尾的单才是漏写。';
