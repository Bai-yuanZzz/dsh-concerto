// #455：选测按**上游直接 importer** —— 改 `lib/a.js`，真正踩到改动的是 import 它的 `lib/b.js`，
// 所以只覆盖上游的 `test/b.test.mjs` 也必须选中；但**隔两跳**（c→b→a）的 `lib/c.js` 不在此列：
// 真仓实测（concerto-store 被 84/189 个测试 import、runner 65/189）按传递闭包选测会把 too-broad
// 从基线 5 推到 113/191，等于「改了基础库就跑半个仓」，门槛必然常态 TEST_UNVERIFIED。
// 闭包自己也会漏算，故盲点分两级：改动文件**自己**解析不了依赖 → 判不了（拒）；只有闭包成员脏
// → 照跑并在回执标 `impactBlind`（盲点标注仍按**完整闭包**算，别为了清单好看收窄）。
// 上游成员**只认测试文件的 import 说明符**（`imports`），正文提到模块名不算 —— 否则注释里一句
// 「见 lib/b.js」就把选测面放大一个量级（#455 审校实测 too-broad 5 → 116）。
// 夹具图直喂、不造盘：图的口径由 lib/module-graph.js 自己的测试钉住，这里只钉选测口径。
import test from 'node:test';
import assert from 'node:assert/strict';

import { impactedTests } from '../lib/test-impact.js';

const graph = ({ files = [], edges = [], unresolved = [], opaque = [] }) => ({
  schema: 'import-graph@1', files, edges, unresolved, opaque, available: files.length > 0,
});

test('闭包①：改 lib/a.js 也选中只覆盖上游 lib/b.js 的测试；不传 graph 时保持 #361 老口径', () => {
  // 夹具：lib/b.js 才是 `import './a.js'` 的那个，test/b.test.mjs `import '../lib/b.js'`。
  const g = graph({ files: ['lib/a.js', 'lib/b.js'], edges: [{ from: 'lib/b.js', to: 'lib/a.js' }] });
  const allTests = ['test/b.test.mjs'];
  const imports = { b: ['test/b.test.mjs'] };

  const withGraph = impactedTests({ changed: ['lib/a.js'], allTests, imports, graph: g });
  assert.equal(withGraph.reason, 'selected', `上游要把它带进来：${JSON.stringify(withGraph)}`);
  assert.deepEqual(withGraph.files, ['test/b.test.mjs'], '覆盖上游 b.js 的测试必须入选');

  const without = impactedTests({ changed: ['lib/a.js'], allTests });
  assert.equal(without.reason, 'no-match', '不传 graph 不许凭空多出上游匹配');
  assert.deepEqual(without.files, []);
  assert.equal('impactBlind' in without, false, '干净的回执不带新字段（老调用方零影响）');
});

test('闭包②（一级，fail-closed）：改动文件自己解析不了依赖 → blind-changed，不许给测试清单', () => {
  const g = graph({
    files: ['lib/a.js', 'lib/b.js'],
    edges: [{ from: 'lib/b.js', to: 'lib/a.js' }],
    opaque: [{ path: 'lib/a.js', arg: 'name' }],
  });
  const r = impactedTests({ changed: ['lib/a.js'], allTests: ['test/b.test.mjs'], graph: g });
  assert.equal(r.reason, 'blind-changed', `改动文件自己脏就判不了：${JSON.stringify(r)}`);
  assert.deepEqual(r.impactBlind, ['lib/a.js'], '回执要点名盲点文件');
  assert.deepEqual(r.files, [], '判不了不许掏出半份清单冒充受影响面');
});

test('闭包③（二级，只 WARN）：盲点只在上游成员身上 → 照跑，impactBlind 如实带出', () => {
  const g = graph({
    files: ['lib/a.js', 'lib/b.js'],
    edges: [{ from: 'lib/b.js', to: 'lib/a.js' }],
    unresolved: [{ path: 'lib/b.js', spec: '../scripts/x.mjs', kind: 'outside-lib' }],
  });
  const r = impactedTests({ changed: ['lib/a.js'], allTests: ['test/b.test.mjs'], imports: { b: ['test/b.test.mjs'] }, graph: g });
  assert.equal(r.reason, 'selected', '自己干净就照跑，别升级成拒（否则核心模块一动全仓过不去）');
  assert.deepEqual(r.files, ['test/b.test.mjs']);
  assert.deepEqual(r.impactBlind, ['lib/b.js'], '上游成员脏要如实标出来，可能少选');
});

test('闭包④：上游很多但只映射到一个测试 → 照跑（MAX_CLOSURE 死规则已删，由 30% 阈值独判）', () => {
  const files = Array.from({ length: 70 }, (_, i) => `lib/m${i}.js`);
  const edges = files.slice(1).map((from, i) => ({ from, to: `lib/m${i}.js` }));
  const r = impactedTests({ changed: ['lib/m0.js'], allTests: ['test/m0.test.mjs'], graph: graph({ files, edges }) });
  assert.equal(r.reason, 'selected', `上游 69 个但只映射到 1 个测试 → 照跑：${JSON.stringify(r)}`);
  assert.deepEqual(r.files, ['test/m0.test.mjs']);
});

test('闭包⑤：本次删掉的 lib 模块不在图里 → 不算「没人引用」，列进 impactBlind（#454）', () => {
  const r = impactedTests({
    changed: ['lib/gone.js'], allTests: ['test/b.test.mjs'], graph: graph({ files: ['lib/b.js'] }),
  });
  assert.equal(r.reason, 'no-match');
  assert.deepEqual(r.impactBlind, ['lib/gone.js'], '「不在图里」必须与「没有上游」区分开');
});

test('闭包⑥：正文提到上游模块但 import 行里没有 → 不选中（子串匹配只许用在改动文件自己的名字上）', () => {
  const g = graph({ files: ['lib/a.js', 'lib/b.js'], edges: [{ from: 'lib/b.js', to: 'lib/a.js' }] });
  // test/b.test.mjs 只在注释里写了 b.js，没有 import 它 → 不许据此选中它。
  const r = impactedTests({
    changed: ['lib/a.js'], allTests: ['test/b.test.mjs'], references: { b: ['test/b.test.mjs'] }, imports: {}, graph: g,
  });
  assert.equal(r.reason, 'no-match', `正文提及不是依赖证据：${JSON.stringify(r)}`);
  assert.deepEqual(r.files, []);
});

test('闭包⑦：`unmatched` 按每个改动路径各自判定（不许被别的路径的上游命中充数）', () => {
  const g = graph({ files: ['lib/a.js', 'lib/b.js', 'lib/z.js'], edges: [{ from: 'lib/b.js', to: 'lib/a.js' }] });
  const r = impactedTests({
    changed: ['lib/a.js', 'lib/z.js'], allTests: ['test/b.test.mjs'], imports: { b: ['test/b.test.mjs'] }, graph: g,
  });
  assert.equal(r.reason, 'selected');
  assert.deepEqual(r.files, ['test/b.test.mjs']);
  assert.deepEqual(r.unmatched, ['lib/z.js'], 'z.js 自己一个测试都没映射上，不许被 a.js 的上游命中掩盖');
});

test('闭包⑧：只认**直接** importer —— 测试 import 的是隔两跳的 lib/c.js（c→b→a）→ 不选中', () => {
  const g = graph({
    files: ['lib/a.js', 'lib/b.js', 'lib/c.js'],
    edges: [{ from: 'lib/b.js', to: 'lib/a.js' }, { from: 'lib/c.js', to: 'lib/b.js' }],
  });
  const far = impactedTests({
    changed: ['lib/a.js'], allTests: ['test/c.test.mjs'], imports: { c: ['test/c.test.mjs'] }, graph: g,
  });
  assert.equal(far.reason, 'no-match', `两跳之外不算选测依据：${JSON.stringify(far)}`);
  assert.deepEqual(far.files, []);
  // 同一张图：b（直接 importer）被测试 import → 选中
  const near = impactedTests({
    changed: ['lib/a.js'], allTests: ['test/b.test.mjs'], imports: { b: ['test/b.test.mjs'] }, graph: g,
  });
  assert.deepEqual(near.files, ['test/b.test.mjs']);
});

test('闭包⑨：闭包成员有盲点 → 带 impactBlind，但不改变选测集合（盲点按完整闭包算，选测只认直接）', () => {
  const g = graph({
    files: ['lib/a.js', 'lib/b.js', 'lib/c.js'],
    edges: [{ from: 'lib/b.js', to: 'lib/a.js' }, { from: 'lib/c.js', to: 'lib/b.js' }],
    opaque: [{ path: 'lib/c.js', arg: 'name' }],
  });
  const r = impactedTests({
    changed: ['lib/a.js'],
    allTests: ['test/b.test.mjs'],
    imports: { b: ['test/b.test.mjs'], c: ['test/c.test.mjs'] },
    graph: g,
  });
  assert.equal(r.reason, 'selected');
  assert.deepEqual(r.files, ['test/b.test.mjs'], '盲点只标注，不许把两跳外的 test/c 也拉进来');
  assert.deepEqual(r.impactBlind, ['lib/c.js'], '闭包里的盲点必须如实标（别为了清单好看收窄）');
});
