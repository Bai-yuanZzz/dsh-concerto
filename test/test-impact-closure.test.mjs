// #455：选测按**反向闭包** —— 改 `lib/a.js`，真正踩到改动的是 import 它的 `lib/b.js`，
// 所以只覆盖上游的 `test/b.test.mjs` 也必须选中。闭包自己也会漏算，故盲点分两级：
// 改动文件**自己**解析不了依赖 → 判不了（拒）；只有闭包成员脏 → 照跑并在回执标 `impactBlind`。
// 夹具图直喂、不造盘：图的口径由 lib/module-graph.js 自己的测试钉住，这里只钉选测口径。
import test from 'node:test';
import assert from 'node:assert/strict';

import { impactedTests } from '../lib/test-impact.js';

const graph = ({ files = [], edges = [], unresolved = [], opaque = [] }) => ({
  schema: 'import-graph@1', files, edges, unresolved, opaque, available: files.length > 0,
});

test('闭包①：改 lib/a.js 也选中只覆盖上游 lib/b.js 的测试；不传 graph 时保持 #361 老口径', () => {
  // 夹具：lib/b.js 才是 `import './a.js'` 的那个，test/b.test.mjs 正文只提到 b.js。
  const g = graph({ files: ['lib/a.js', 'lib/b.js'], edges: [{ from: 'lib/b.js', to: 'lib/a.js' }] });
  const allTests = ['test/b.test.mjs'];

  const withGraph = impactedTests({ changed: ['lib/a.js'], allTests, graph: g });
  assert.equal(withGraph.reason, 'selected', `闭包要把它带进来：${JSON.stringify(withGraph)}`);
  assert.deepEqual(withGraph.files, ['test/b.test.mjs'], '覆盖上游 b.js 的测试必须入选');

  const without = impactedTests({ changed: ['lib/a.js'], allTests });
  assert.equal(without.reason, 'no-match', '不传 graph 不许凭空多出闭包匹配');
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

test('闭包③（二级，只 WARN）：盲点只在闭包成员身上 → 照跑，impactBlind 如实带出', () => {
  const g = graph({
    files: ['lib/a.js', 'lib/b.js'],
    edges: [{ from: 'lib/b.js', to: 'lib/a.js' }],
    unresolved: [{ path: 'lib/b.js', spec: '../scripts/x.mjs', kind: 'outside-lib' }],
  });
  const r = impactedTests({ changed: ['lib/a.js'], allTests: ['test/b.test.mjs'], graph: g });
  assert.equal(r.reason, 'selected', '自己干净就照跑，别升级成拒（否则核心模块一动全仓过不去）');
  assert.deepEqual(r.files, ['test/b.test.mjs']);
  assert.deepEqual(r.impactBlind, ['lib/b.js'], '闭包成员脏要如实标出来，可能少选');
});

test('闭包④：闭包覆盖整仓（70 个互相 import）→ too-broad，不硬跑', () => {
  const files = Array.from({ length: 70 }, (_, i) => `lib/m${i}.js`);
  const edges = files.slice(1).map((from, i) => ({ from, to: `lib/m${i}.js` }));
  const r = impactedTests({ changed: ['lib/m0.js'], allTests: ['test/m0.test.mjs'], graph: graph({ files, edges }) });
  assert.equal(r.reason, 'too-broad', `闭包 69 > 60 就该判太宽：${JSON.stringify(r)}`);
  assert.equal(r.closure, 69, '回执要能说清闭包多大');
  assert.equal(r.candidates, 1, '仍如实给出会带出几个测试');
  assert.deepEqual(r.files, []);
});

test('闭包⑤：本次删掉的 lib 模块不在图里 → 不算「没人引用」，列进 impactBlind（#454）', () => {
  const r = impactedTests({
    changed: ['lib/gone.js'], allTests: ['test/b.test.mjs'], graph: graph({ files: ['lib/b.js'] }),
  });
  assert.equal(r.reason, 'no-match');
  assert.deepEqual(r.impactBlind, ['lib/gone.js'], '「不在图里」必须与「没有上游」区分开');
});
