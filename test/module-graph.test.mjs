/**
 * G1 反向导入图（`lib/module-graph.js`）：夹具全在临时目录里造，不碰本仓 `lib/`。
 *
 * 覆盖设计 §5 的可断言部分：
 * - 链式 import（A 被 B 引用、B 被 C 引用）→ 对 A 求反向图，`direct` 只含 B，`closure` 含 B 与 C；
 * - 指向 `lib/` 之外的相对 import → `unresolved.kind === 'outside-lib'`（**不许静默丢弃**）；
 * - 非字面量动态 import → `opaque` 记该文件，且下游查询 `hitUnresolved === true`；
 * - 与正向口径对拍：同一份夹具上，正向闭包（`deriveProtectedCore`）走过的边与漏到的
 *   解析目标，和反向图记的完全一致；
 * - `.size` 反证：`direct` / `closure` 必须是数组（写成 Set 会让规模闸拿 `undefined` 静默失效）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildImportGraph, importersOf, fingerprintOf } from '../lib/module-graph.js';
import { deriveProtectedCore, readLibSources } from '../lib/concerto-core-guard.js';

/** 造夹具：`{ 'a.js': 源码, 'adapters/x.js': 源码 }` → 临时仓库根（含 `lib/`，子目录自动建）。 */
function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'module-graph-'));
  mkdirSync(join(dir, 'lib'), { recursive: true });
  for (const [name, src] of Object.entries(files)) {
    mkdirSync(join(dir, 'lib', dirname(name)), { recursive: true });
    writeFileSync(join(dir, 'lib', name), src);
  }
  return dir;
}

const edgesOf = (graph, from) => graph.edges.filter((e) => e.from === from).map((e) => e.to).sort();

test('链式 import：A 被 B 引用、B 被 C 引用 → direct 只含 B，closure 含 B 与 C', () => {
  // b 引用 a，c 引用 b（所以 importersOf(a) = [b]，传递到 c）
  const dir = fixture({
    'a.js': 'export const a = 1;\n',
    'b.js': "import { a } from './a.js';\nexport const b = a;\n",
    'c.js': "import { b } from './b.js';\nexport const c = b;\n",
  });
  const g = buildImportGraph(dir);
  assert.equal(g.schema, 'import-graph@1');
  assert.equal(g.available, true);
  assert.deepEqual(g.files, ['lib/a.js', 'lib/b.js', 'lib/c.js']);
  assert.deepEqual(g.edges, [
    { from: 'lib/b.js', to: 'lib/a.js' },
    { from: 'lib/c.js', to: 'lib/b.js' },
  ]);
  const inv = importersOf(g, 'lib/a.js');
  assert.deepEqual(inv.direct, ['lib/b.js']);
  assert.deepEqual(inv.closure, ['lib/b.js', 'lib/c.js']);
  assert.equal(inv.hitUnresolved, false);
  // 顶层文件没人引用它：direct / closure 都空，且仍是数组
  assert.deepEqual(importersOf(g, 'lib/c.js'), { direct: [], closure: [], hitUnresolved: false, known: true });
});

test('入参数组：单个与数组同结果，数组内部去重', () => {
  const dir = fixture({
    'a.js': 'export const a = 1;\n',
    'b.js': "import './a.js';\n",
    'x.js': "import './a.js';\n",
  });
  const g = buildImportGraph(dir);
  const one = importersOf(g, 'lib/a.js');
  assert.deepEqual(one.direct, ['lib/b.js', 'lib/x.js']);
  assert.deepEqual(importersOf(g, ['./lib/a.js', 'lib/a.js']), one);
  // 多个种子：并集去重
  assert.deepEqual(importersOf(g, ['lib/a.js', 'lib/b.js']).direct, ['lib/b.js', 'lib/x.js']);
});

test('出了 lib/ 的相对 import 记 outside-lib，不静默丢弃', () => {
  const dir = fixture({
    'a.js': "import './b.js';\nimport '../scripts/x.mjs';\n",
    'b.js': 'export const b = 1;\n',
  });
  const g = buildImportGraph(dir);
  assert.deepEqual(g.unresolved, [{ path: 'lib/a.js', spec: '../scripts/x.mjs', kind: 'outside-lib' }]);
  // 同文件里的 lib 内 import 照常出边（outside-lib 不吞掉别的边）
  assert.deepEqual(edgesOf(g, 'lib/a.js'), ['lib/b.js']);
  // 解析不到的目标不进 edges
  assert.equal(g.edges.some((e) => e.to.includes('scripts')), false);
});

test('非字面量动态 import 记 opaque，下游查询 hitUnresolved === true', () => {
  const dir = fixture({
    'a.js': 'export const a = 1;\n',
    'b.js': "import './a.js';\n",
    'c.js': "import './b.js';\nconst m = await import(name);\n",
  });
  const g = buildImportGraph(dir);
  assert.deepEqual(g.opaque, [{ path: 'lib/c.js', arg: 'name' }]);
  // c 自己是盲点（种子带 opaque）
  assert.equal(importersOf(g, 'lib/c.js').hitUnresolved, true);
  // a 的传递闭包里有 c（盲点落在闭包内也要报）
  assert.equal(importersOf(g, 'lib/a.js').hitUnresolved, true);
  // b 的直接下游 c 就是盲点
  assert.equal(importersOf(g, 'lib/b.js').hitUnresolved, true);
  // 闭包里没有盲点时不得报警
  const clean = fixture({ 'p.js': 'export const p = 1;\n', 'q.js': "import './p.js';\n" });
  assert.equal(importersOf(buildImportGraph(clean), 'lib/p.js').hitUnresolved, false);
  // 字面量动态 import 不算盲点
  const lit = fixture({ 'l.js': "const m = await import('./p.js');\n", 'p.js': 'export {};\n' });
  assert.deepEqual(buildImportGraph(lit).opaque, []);
});

test('与正向闭包对拍：同一份夹具上两边走出同样的边、漏掉同样的目标', () => {
  // 种子里没被正盘点名的夹具文件（lib/my-helper.js）只能由正向闭包沿边走进来 —— 这是对拍的锚
  const dir = fixture({
    'concerto-core-guard.js': "import './fs-lock.js';\n",
    'fs-lock.js': "import './my-helper.js';\nimport './nope.js';\n",
    'my-helper.js': 'export const helper = 1;\n',
  });
  const forward = deriveProtectedCore(dir);
  const g = buildImportGraph(dir);
  // 正向：从种子出发确实走到了夹具里的非种子文件
  assert.equal(forward.files.includes('lib/my-helper.js'), true);
  // 反向：同一条边也在图里，且方向正确
  assert.deepEqual(edgesOf(g, 'lib/fs-lock.js'), ['lib/my-helper.js']);
  assert.deepEqual(importersOf(g, 'lib/my-helper.js').direct, ['lib/fs-lock.js']);
  assert.deepEqual(importersOf(g, 'lib/my-helper.js').closure, ['lib/concerto-core-guard.js', 'lib/fs-lock.js']);
  // 解析不到的相对 import：正向 unresolved 与反向 kind:'missing' 是同一份清单（解析器唯一）
  assert.deepEqual(forward.unresolved, [{ path: 'lib/fs-lock.js', spec: './nope.js' }]);
  assert.deepEqual(
    g.unresolved.filter((u) => u.kind === 'missing').map((u) => ({ path: u.path, spec: u.spec })),
    forward.unresolved,
  );
});

test('.size 反证：direct / closure 是数组，length 有效', () => {
  const dir = fixture({ 'a.js': "import './b.js';\n", 'b.js': 'export const b = 1;\n' });
  const g = buildImportGraph(dir);
  const inv = importersOf(g, 'lib/b.js');
  assert.equal(Array.isArray(inv.direct), true);
  assert.equal(Array.isArray(inv.closure), true);
  assert.equal(inv.direct.length, 1);
  assert.equal(inv.closure.length, 1);
  // 写成 Set 的话这两个是 undefined，规模闸会静默拿 undefined 当 0
  assert.equal(inv.direct.size, undefined);
  assert.equal(inv.closure.size, undefined);
});

test('没有 lib/ 时返空集 + available:false，不抛', () => {
  const dir = mkdtempSync(join(tmpdir(), 'module-graph-empty-'));
  const g = buildImportGraph(dir);
  assert.deepEqual(
    { schema: g.schema, files: g.files, edges: g.edges, unresolved: g.unresolved, opaque: g.opaque, available: g.available },
    { schema: 'import-graph@1', files: [], edges: [], unresolved: [], opaque: [], available: false },
  );
  assert.deepEqual(importersOf(g, 'lib/a.js'), { direct: [], closure: [], hitUnresolved: false, known: false });
  assert.equal(fingerprintOf(g).edges, 0);
});

test('子目录模块进 files[]：指向它的相对 import 是边，不是 missing', () => {
  const dir = fixture({
    'a.js': "import './adapters/index.js';\n",
    'adapters/index.js': "import './x.js';\n",
    'adapters/x.js': 'export const x = 1;\n',
    // 构建产物不是模块：`from"./gone"` 这种打包残留不许变成幻影边/假 missing
    'web-dist/bundle.js': 'var a=from"./gone.js";\n',
  });
  const g = buildImportGraph(dir);
  assert.deepEqual(g.files, ['lib/a.js', 'lib/adapters/index.js', 'lib/adapters/x.js']);
  assert.deepEqual(g.edges, [
    { from: 'lib/a.js', to: 'lib/adapters/index.js' },
    { from: 'lib/adapters/index.js', to: 'lib/adapters/x.js' },
  ]);
  // 子目录里 4 条 adapters 边在 #453 全被记成 missing，这里不许再有
  assert.deepEqual(g.unresolved, []);
  // 子目录相对 import 以源文件目录为基址：`../a.js` 解析到顶层 a.js，不是 lib/a.js 被重复算
  const back = fixture({ 'a.js': 'export {};\n', 'adapters/y.js': "import '../a.js';\n" });
  assert.deepEqual(edgesOf(buildImportGraph(back), 'lib/adapters/y.js'), ['lib/a.js']);
});

test('对子目录模块求反向图 → direct 非空、known:true', () => {
  const dir = fixture({
    'a.js': "import './adapters/index.js';\n",
    'adapters/index.js': "import './x.js';\n",
    'adapters/x.js': 'export const x = 1;\n',
  });
  const inv = importersOf(buildImportGraph(dir), 'lib/adapters/x.js');
  assert.deepEqual(inv.direct, ['lib/adapters/index.js']);
  assert.deepEqual(inv.closure, ['lib/a.js', 'lib/adapters/index.js']);
  assert.equal(inv.known, true);
});

test('known：「不在图里」与「在图里但没人引用」可区分', () => {
  const g = buildImportGraph(fixture({ 'a.js': "import './b.js';\n", 'b.js': 'export {};\n' }));
  // 存在但没人引用 → known:true + 空数组（真的是「没人引用」）
  assert.deepEqual(importersOf(g, 'lib/a.js'), { direct: [], closure: [], hitUnresolved: false, known: true });
  // 盘上不存在 → known:false，调用方不能把空数组当绿灯
  assert.deepEqual(importersOf(g, 'lib/nope.js'), { direct: [], closure: [], hitUnresolved: false, known: false });
  // 数组入参：任一种子不在图里就整体 known:false；空入参 = 没问，也是 false
  assert.equal(importersOf(g, ['lib/b.js', 'lib/nope.js']).known, false);
  assert.equal(importersOf(g, []).known, false);
  assert.equal(importersOf(g, './lib/b.js').known, true);
});

test('readLibSources 默认（不递归）与旧口径逐字节一致，递归要显式开', () => {
  const src = "import './adapters/x.js';\n";
  const dir = fixture({ 'a.js': src, 'adapters/x.js': 'export const x = 1;\n' });
  const flat = readLibSources(join(dir, 'lib'));
  // 旧口径重写一遍（readdirSync 顶层 + /\\.js|mjs$/）：键集合必须完全相同
  const legacy = readdirSync(join(dir, 'lib')).filter((n) => /\.(?:js|mjs)$/.test(n)).map((n) => `lib/${n}`).sort();
  assert.deepEqual([...flat.keys()].sort(), legacy);
  assert.deepEqual([...flat.keys()], ['lib/a.js']);
  assert.equal(flat.get('lib/a.js'), src); // 内容也一字不差
  // 递归显式开启才有子目录
  const deep = readLibSources(join(dir, 'lib'), { recurse: true });
  assert.deepEqual([...deep.keys()].sort(), ['lib/a.js', 'lib/adapters/x.js']);
  assert.equal(deep.get('lib/adapters/x.js'), 'export const x = 1;\n');
  // 同一夹具上：正向推导（#494 起读子目录）沿种子闭包走，看不见没人依赖的子目录模块；
  // 但身份转发启发式扫整个 lib（含子目录）——没人依赖且不命中启发式的子目录模块才不进受保护集合
  assert.equal(deriveProtectedCore(dir).files.some((f) => f.startsWith('lib/adapters/')), false,
    '没人依赖且不命中身份转发启发式的子目录模块不该进受保护集合');
});

test('正控：命中身份转发启发式子目录模块进受保护集合（即使没人依赖）', () => {
  const dir = fixture({
    'a.js': "import './adapters/x.js';\n",
    'adapters/x.js': 'export const x = 1;\n',
    'adapters/agent-literal.js': "export const fwd = { agent: 'lead' };\n",
  });
  const files = deriveProtectedCore(dir).files;
  assert.ok(files.includes('lib/adapters/agent-literal.js'),
    '命中 AGENT_LITERAL 的子目录模块必须进受保护集合（证明启发式确实扫子目录）');
  assert.equal(files.includes('lib/adapters/x.js'), false, '不命中启发式、没人依赖的模块不进');
});

test('正控：种子 import 的子目录模块进受保护集合', () => {
  const dir = fixture({
    'concerto-review-identity.js': "import { x } from './adapters/x.js';\nexport const identity = x;\n",
    'adapters/x.js': 'export const x = 1;\n',
  });
  assert.ok(deriveProtectedCore(dir).files.includes('lib/adapters/x.js'),
    '被种子相对 import 到的子目录模块必须进受保护集合');
});

test('指纹：同图同 hash，加一条边就变', () => {
  const base = fixture({ 'a.js': "import './b.js';\n", 'b.js': 'export const b = 1;\n' });
  const g1 = buildImportGraph(base);
  const fp1 = fingerprintOf(g1);
  assert.deepEqual(fingerprintOf(buildImportGraph(base)), fp1);
  assert.equal(fp1.files, 2);
  assert.equal(fp1.edges, 1);
  assert.match(fp1.edgeHash, /^[0-9a-f]{64}$/);
  // 同数量不同连边：b 也 import a（多一条边）→ 计数变；把边换成 a→b 反向（同数量）→ hash 变
  const swapped = fixture({ 'a.js': 'export const a = 1;\n', 'b.js': "import './a.js';\n" });
  const fp2 = fingerprintOf(buildImportGraph(swapped));
  assert.equal(fp2.edges, fp1.edges);
  assert.notEqual(fp2.edgeHash, fp1.edgeHash);
});
