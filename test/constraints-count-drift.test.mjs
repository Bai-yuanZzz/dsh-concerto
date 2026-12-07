// #98：条数漂移扫描的历史快照口径 —— CHANGELOG / implementation-plan 记录「当时」的事实，
// 不随引擎条数漂移；README 等描述当前状态的文档仍要扫。钉的是扫描器自己，不是文档。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { HISTORICAL_COUNT_DOCS, countDriftIn } from '../scripts/self-check-constraints.mjs';
import { BUILTIN } from '../lib/constraint-defs.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

test('#98 历史快照：真实 CHANGELOG 里的「内置 13 条」不算漂移', () => {
  const text = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.ok(/内置\s*13\s*条/.test(text), '前提：CHANGELOG 里确实还留着 13 条的历史记录（若被改写，先修这个前提再谈豁免）');
  assert.equal(countDriftIn('CHANGELOG.md', text, 14).length, 0);
});

test('#98 历史快照：docs/implementation-plan.md 同样豁免', () => {
  const text = readFileSync(join(ROOT, 'docs', 'implementation-plan.md'), 'utf8');
  assert.ok(/内置\s*13\s*条/.test(text), '前提：implementation-plan 里仍是立项时的 13 条');
  assert.equal(countDriftIn('docs/implementation-plan.md', text, 14).length, 0);
});

test('#98 当前状态文档：README 里写错条数 → 仍算漂移', () => {
  const problems = countDriftIn('README.md', '本插件内置 13 条判据。', 14);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].got, 13);
  assert.equal(problems[0].want, 14);
});

test('#98 当前状态文档：README 条数正确 → 不报', () => {
  assert.equal(countDriftIn('README.md', '本插件内置 14 条判据。', 14).length, 0);
});

test('#98 真仓现状：README / 附录 A 等当前文档与 BUILTIN.length 一致，零漂移', () => {
  // #142：期望值取 BUILTIN.length，不再写死条数 —— 加一条判据不该让这条用例跟着改。
  const n = BUILTIN.length;
  for (const path of ['README.md', 'docs/constraints.template.md', 'docs/scheduling-architecture.md', 'ARCHITECTURE.md', 'lib/tools-introspect.js']) {
    const text = readFileSync(join(ROOT, ...path.split('/')), 'utf8');
    assert.deepEqual(countDriftIn(path, text, n), [], `${path} 应与 BUILTIN.length=${n} 一致`);
  }
});

test('#98 口径表：HISTORICAL_COUNT_DOCS 就这两个，白名单不许无声膨胀', () => {
  assert.deepEqual([...HISTORICAL_COUNT_DOCS].sort(), ['CHANGELOG.md', 'docs/implementation-plan.md']);
});
