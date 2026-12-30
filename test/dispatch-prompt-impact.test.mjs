/**
 * #459 G2：任务书里的「影响面（提示，不是闸）」一节。
 *
 * 钉四件事：
 * - 写域里静态直写的 `lib/*.js` → 任务书点名真实存在的 importer；
 * - 图算不出来（抛异常）→ **没有**这一节，任务书照旧非空（降级不能成为派单的新失败点）；
 * - 写域里没有 `lib/*.js`（只有 `test/`）→ 没有这一节；
 * - 超出预算 → 带 `另有 N 个` 截断标记，且整节不超过 15 行。
 *
 * 夹具是真 git 仓（`git init`），lib 文件自己造：不碰本仓 `lib/`，也不依赖本仓当时的引用关系。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildIssuePrompt } from '../lib/watcher-prompt.js';

/** 造夹具：`{ 'seed.js': 源码 }` → 临时 git 仓根（含 `lib/`，子目录自动建）。 */
function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-impact-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  mkdirSync(join(dir, 'lib'), { recursive: true });
  for (const [name, src] of Object.entries(files)) {
    mkdirSync(join(dir, 'lib', dirname(name)), { recursive: true });
    writeFileSync(join(dir, 'lib', name), src);
  }
  return dir;
}

const IMPACT = '### 影响面（提示，不是闸）';

/** n 个模块都 import `./seed.js`。 */
function importersOfSeed(n) {
  const files = { 'seed.js': 'export const seed = 1;\n' };
  for (let i = 0; i < n; i += 1) files[`user${i}.js`] = "import { seed } from './seed.js';\nexport const u = seed;\n";
  return files;
}

test('写域里静态直写的 lib 文件 → 任务书点名真实 importer', () => {
  const dir = fixture(importersOfSeed(2));
  const prompt = buildIssuePrompt({ id: '1', title: 't', folders: ['lib'], write_scope: ['lib/seed.js'] }, dir);
  assert.match(prompt, new RegExp(IMPACT));
  assert.match(prompt, /lib\/seed\.js/);
  assert.match(prompt, /lib\/user0\.js/);
  // 措辞边界：明说是提示不是闸
  assert.match(prompt, /这是提示，不是闸/);
});

test('图算不出来（抛异常）→ 没有该节，任务书照旧非空，只警告一行', () => {
  const dir = fixture(importersOfSeed(1));
  const warned = [];
  const prompt = buildIssuePrompt(
    { id: '2', title: 't', write_scope: ['lib/seed.js'] },
    dir,
    { graph: () => { throw new Error('boom'); }, logger: { warn: (line) => warned.push(line) } },
  );
  assert.doesNotMatch(prompt, new RegExp(IMPACT), '降级时不许写这一节（不写「无影响面」）');
  assert.ok(prompt.trim().length > 0, '任务书不能为空：降级不是派单失败');
  assert.equal(warned.length, 1);
  assert.match(warned[0], /影响面算不出/);
});

test('写域只有 test/*.js → 没有该节', () => {
  const dir = fixture(importersOfSeed(1));
  const prompt = buildIssuePrompt({ id: '3', title: 't', write_scope: ['test/*.js'] }, dir);
  assert.doesNotMatch(prompt, new RegExp(IMPACT));
});

test('超预算 → 出现「另有 N 个」，整节不超过 15 行', () => {
  const files = importersOfSeed(8); // 单文件 8 个 importer → 每文件只列 5 个
  for (let i = 0; i < 20; i += 1) {
    files[`m${i}.js`] = 'export const m = 1;\n';
    files[`u${i}.js`] = `import { m } from './m${i}.js';\nexport const x = m;\n`;
  }
  const dir = fixture(files);
  const scope = ['lib/seed.js', ...Array.from({ length: 20 }, (_, i) => `lib/m${i}.js`)];
  const prompt = buildIssuePrompt({ id: '4', title: 't', write_scope: scope }, dir);
  assert.match(prompt, /另有 \d+ 个/);
  const block = prompt.split('\n');
  const start = block.findIndex((l) => l === IMPACT);
  assert.ok(start >= 0);
  const end = block.findIndex((l, i) => i > start && /^[^-#]/.test(l) && !l.startsWith('- '));
  const section = block.slice(start, end > start ? end : start + 15 + 1);
  assert.ok(section.length <= 15, `一节最多 15 行，实际 ${section.length}`);
});
