// #98：条数漂移扫描的历史快照口径 —— CHANGELOG / implementation-plan 记录「当时」的事实，
// 不随引擎条数漂移；README 等描述当前状态的文档仍要扫。钉的是扫描器自己，不是文档。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { HISTORICAL_COUNT_DOCS, countDriftIn } from '../scripts/self-check-constraints.mjs';
import { BUILTIN } from '../lib/constraint-defs.js';
import { DEFS_CORE } from '../lib/constraint-defs-core.js';
import { INJECTION_DEFS } from '../lib/constraint-defs-injection.js';
import { CHANGELOG_DEFS } from '../lib/constraint-defs-changelog.js';
import { BLAME_DEFS } from '../lib/constraint-defs-blame.js';
import { DOCS_DEFS } from '../lib/constraint-defs-docs.js';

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

test('#98 真仓现状：README / 附录 A / lib 源码注释与 BUILTIN.length 一致，零漂移', () => {
  // #142：期望值取 BUILTIN.length，不再写死条数 —— 加一条判据不该让这条用例跟着改。
  // #165：lib/*.js 必须一起扫 —— 文件清单漏了源码，`内置 16 条` 才能在条数改成 17 后继续活在 lib 里。
  const n = BUILTIN.length;
  const lib = readdirSync(join(ROOT, 'lib'))
    .filter((name) => name.endsWith('.js'))
    .map((name) => `lib/${name}`);
  for (const path of ['README.md', 'docs/constraints.template.md', 'docs/scheduling-architecture.md', 'ARCHITECTURE.md', ...lib]) {
    const text = readFileSync(join(ROOT, ...path.split('/')), 'utf8');
    assert.deepEqual(countDriftIn(path, text, n), [], `${path} 应与 BUILTIN.length=${n} 一致`);
  }
});

test('#165 分类条数注释：模块头部与 lib/constraint-defs.js 汇总层都写对「本模块 N 条」', () => {
  // countDriftIn 只认「内置 N 条」，扫不到「载体类 2 条 / 汇总层分五份」这类分类口径；
  // 这里按各模块自己的实际条数钉住，加一条判据却没改头部/汇总注释就会红。
  const modules = [
    ['constraint-defs-core.js', DEFS_CORE],
    ['constraint-defs-injection.js', INJECTION_DEFS],
    ['constraint-defs-changelog.js', CHANGELOG_DEFS],
    ['constraint-defs-blame.js', BLAME_DEFS],
    ['constraint-defs-docs.js', DOCS_DEFS],
  ];
  // 头部自带条数的模块（docs 模块头只写来历，不写条数，只查汇总层）。
  for (const [file, defs] of modules.slice(0, 4)) {
    const text = readFileSync(join(ROOT, 'lib', file), 'utf8');
    assert.ok(
      text.includes(`${defs.length} 条`),
      `lib/${file} 头部应写「${defs.length} 条」（本模块实际 ${defs.length} 条判据）`,
    );
  }
  // 汇总层：每个模块一行「<文件>（… N 条…）」，数与模块实际条数同源。
  const summary = readFileSync(join(ROOT, 'lib', 'constraint-defs.js'), 'utf8');
  for (const [file, defs] of modules) {
    const line = summary.split('\n').find((l) => l.includes(`${file}（`));
    assert.ok(line, `lib/constraint-defs.js 汇总层缺「${file}（…）」这一行`);
    assert.ok(
      line.includes(`${defs.length} 条`),
      `lib/constraint-defs.js 汇总层应写「${file} … ${defs.length} 条」，实际：${line.trim()}`,
    );
  }
});

test('#98 口径表：HISTORICAL_COUNT_DOCS 就这两个，白名单不许无声膨胀', () => {
  assert.deepEqual([...HISTORICAL_COUNT_DOCS].sort(), ['CHANGELOG.md', 'docs/implementation-plan.md']);
});
