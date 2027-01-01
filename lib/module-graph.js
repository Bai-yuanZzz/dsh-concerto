/**
 * 反向导入图（「谁 import 了我」）。
 *
 * 正向闭包在 `lib/concerto-core-guard.js`（`closureFromSeeds`），本模块只是把它**转置**：
 * 解析口径（`readLibSources` / `REL_SPEC` / `DYNAMIC_IMPORT`）从那边 import，这里不写第二份
 * 正则、也不自己读盘 —— 两个方向不可能漂移。
 *
 * 与正向版必须不同的三点（都是故意的）：
 * - 出了 `lib/` 的相对 import 记 `unresolved.kind === 'outside-lib'`：core-guard 丢掉是对的
 *   （它只保护核心模块），模块图丢掉就是隐藏依赖。
 * - `unresolved`（解析不到）与 `opaque`（解析不了的动态 import）分两类：调用方要能区分
 *   「确实没有依赖」与「解析不了」。
 * - `importersOf` 的 `direct` / `closure` 是**排序去重的数组**（不是 Set）：调用方算规模直接
 *   用 `.length`。
 *
 * 不落盘：没有缓存文件、没有写路径、没有增量。174 个文件现算读盘毫秒级，落盘只会把
 * 「登记了但已过期」这类病请进门（#318）。将来真出现跨进程读者时才有落盘的必要。
 *
 * 范围：解析 `lib/` 下全部 `*.js|mjs`，**含子目录**（`lib/adapters/**` 是宿主后端，反向图必须
 * 看 —— 否则对子目录模块求反向图返回干净的空，#454；#494 起正向闭包也读子目录，两边口径一致）。
 * `scripts/`、`test/`、`docs/` 不进图（`test/` 的引用关系由 `lib/test-impact.js` 管，是另一回事）。
 * 不解析裸包说明符（`node:fs`、`@scope/pkg`）。递归是 `readLibSources(dir, {recurse:true})`
 * 显式开启的（受保护核心推导与反向图都开）。
 */
import { createHash } from 'node:crypto';
import { join, posix, resolve } from 'node:path';
import { readLibSources, REL_SPEC, DYNAMIC_IMPORT } from './concerto-core-guard.js';

export const IMPORT_GRAPH_SCHEMA = 'import-graph@1';

/** 路径归一：`lib/x.js` 形状（反斜杠、前导 `./`）。 */
const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * 建反向导入图（内存快照，不写文件）。
 * @param {string} rootDir 仓库根（含 `lib/`）。
 * @returns {{schema: string, files: string[], edges: {from: string, to: string}[],
 *   unresolved: {path: string, spec: string, kind: 'missing'|'outside-lib'}[],
 *   opaque: {path: string, arg: string}[], available: boolean}}
 *   没有 `lib/` 时四段全空且 `available:false`，不抛。
 */
export function buildImportGraph(rootDir) {
  const lib = readLibSources(join(resolve(String(rootDir ?? '.')), 'lib'), { recurse: true });
  const files = [...lib.keys()].sort();
  const edges = [];
  const unresolved = [];
  const opaque = [];
  const seenEdge = new Set();
  const seenUnresolved = new Set();
  const seenOpaque = new Set();
  const push = (list, seen, key, item) => {
    if (seen.has(key)) return;
    seen.add(key);
    list.push(item);
  };
  for (const p of files) {
    const src = lib.get(p);
    for (const m of src.matchAll(REL_SPEC)) {
      // 基址是**源文件所在目录**而不是固定的 `lib`：子目录里的 `./x.js` 与顶层同名文件不是同一个目标。
      const target = posix.normalize(posix.join(posix.dirname(p), m[1]));
      if (!target.startsWith('lib/')) {
        push(unresolved, seenUnresolved, `${p}\u0000${m[1]}`, { path: p, spec: m[1], kind: 'outside-lib' });
      } else if (!lib.has(target)) {
        push(unresolved, seenUnresolved, `${p}\u0000${m[1]}`, { path: p, spec: m[1], kind: 'missing' });
      } else {
        push(edges, seenEdge, `${p}\u0000${target}`, { from: p, to: target });
      }
    }
    for (const m of src.matchAll(DYNAMIC_IMPORT)) {
      const arg = m[1].trim();
      if (/^['"]/.test(arg)) continue; // 字面量已进依赖边
      if (/['"][^'"]+\.m?js['"]/.test(arg)) continue; // new URL('./x.js', import.meta.url) 解析得到
      push(opaque, seenOpaque, `${p}\u0000${arg}`, { path: p, arg: arg.slice(0, 80) });
    }
  }
  const byFromThenTo = (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to);
  return {
    schema: IMPORT_GRAPH_SCHEMA,
    files,
    edges: edges.sort(byFromThenTo),
    unresolved,
    opaque,
    available: files.length > 0,
  };
}

/**
 * 谁 import 了这些文件（直接 + 逐层传递）。
 * @param {object} graph `buildImportGraph` 的返回值。
 * @param {string|string[]} fileOrFiles 单个文件或文件数组（内部去重归一）。
 * @returns {{direct: string[], closure: string[], hitUnresolved: boolean, known: boolean}}
 *   `closure` 用 seen-set 逐层展开（环自收敛，没有深度参数）；`hitUnresolved` = 种子或闭包里
 *   任一成员自己带 `unresolved` / `opaque` —— 下游会漏算，必须让调用方知道。
 *   `known` = 每个种子都在图里（`files` ∪ `unresolved`/`opaque` 的路径）。`known:false` 时
 *   `direct:[]` 意思是「不知道」而不是「没人引用」—— 空入参同样返回 `false`（没问就等于不知道）。
 */
export function importersOf(graph, fileOrFiles) {
  const reverse = new Map();
  for (const e of graph?.edges ?? []) {
    const from = norm(e.from);
    const to = norm(e.to);
    if (!reverse.has(to)) reverse.set(to, []);
    reverse.get(to).push(from);
  }
  const seeds = [...new Set((Array.isArray(fileOrFiles) ? fileOrFiles : [fileOrFiles]).filter(Boolean).map(norm))].sort();
  const direct = new Set();
  for (const s of seeds) for (const f of reverse.get(s) ?? []) direct.add(f);
  const closure = new Set();
  const stack = [...direct];
  while (stack.length) {
    const p = stack.pop();
    if (closure.has(p)) continue;
    closure.add(p);
    for (const f of reverse.get(p) ?? []) if (!closure.has(f)) stack.push(f);
  }
  const blind = new Set([
    ...(graph?.unresolved ?? []).map((u) => norm(u.path)),
    ...(graph?.opaque ?? []).map((o) => norm(o.path)),
  ]);
  const hitUnresolved = [...seeds, ...closure].some((p) => blind.has(p));
  const knownSet = new Set([...(graph?.files ?? []).map(norm), ...blind]);
  return {
    direct: [...direct].sort(),
    closure: [...closure].sort(),
    hitUnresolved,
    known: seeds.length > 0 && seeds.every((s) => knownSet.has(s)),
  };
}

/**
 * 图指纹（备将来真有落盘读者时用；本单只导出不写文件）。
 * `files` / `edges` 是计数，`edgeHash` 是「from\0to 排序拼接」的 sha256 —— 同数量不同连边也能区分。
 */
export function fingerprintOf(graph) {
  const edgeKeys = (graph?.edges ?? []).map((e) => `${norm(e.from)}\u0000${norm(e.to)}`).sort();
  return {
    files: (graph?.files ?? []).length,
    edges: edgeKeys.length,
    edgeHash: createHash('sha256').update(edgeKeys.join('\n')).digest('hex'),
  };
}
