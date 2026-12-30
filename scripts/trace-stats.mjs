#!/usr/bin/env node
/**
 * G1 一次性只读统计：在真仓跑反向导入图，打三个计数 + 闭包高频成员 top5。
 *
 * 用途：给 G3「二级盲点要不要升一刀切」定档 —— 数字是口径裁定的依据，所以这里只读不写，
 * 不改任何 `lib/` 代码，也不落盘任何缓存（图每次现算）。
 *
 * 跑法：`node scripts/trace-stats.mjs`（退出码恒 0；仓库没有 `lib/` 时打 available:false）。
 */
import { fileURLToPath } from 'node:url';
import { buildImportGraph, importersOf } from '../lib/module-graph.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
// gate: safe root 是本脚本自身所在仓库（fileURLToPath(new URL('../', import.meta.url))），不接用户输入
const graph = buildImportGraph(ROOT);

const countKind = (kind) => graph.unresolved.filter((u) => u.kind === kind).length;
const outside = countKind('outside-lib');
const missing = countKind('missing');

// 「闭包高频成员」= 有多少个文件的反向闭包（传递）里包含它 —— 改它等于改一片下游。
const membership = new Map();
for (const f of graph.files) {
  for (const m of importersOf(graph, f).closure) membership.set(m, (membership.get(m) ?? 0) + 1);
}
const top5 = [...membership]
  .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  .slice(0, 5);

console.log(`module-graph: root=${ROOT}`);
console.log(`  available=${graph.available} files=${graph.files.length} edges=${graph.edges.length}`);
console.log(`  unresolved=${graph.unresolved.length}（outside-lib=${outside} / missing=${missing}）`);
console.log(`  opaque=${graph.opaque.length}`);
for (const u of graph.unresolved) console.log(`    unresolved[${u.kind}] ${u.path} -> ${u.spec}`);
for (const o of graph.opaque) console.log(`    opaque ${o.path} :: ${o.arg}`);
console.log('  closure 高频成员 top5（被多少个文件的反向闭包包含）：');
for (const [f, n] of top5) console.log(`    ${n}\t${f}`);
