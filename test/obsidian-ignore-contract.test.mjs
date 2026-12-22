/**
 * #334 S0 依赖与忽略契约：yaml 直接依赖版本固定，Obsidian 私有目录与元数据不进版本库。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('yaml 是精确版本的直接依赖（package.json 与 lock 一致）', () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.yaml, '2.9.1');

  const lock = JSON.parse(readFileSync(resolve(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages?.['']?.dependencies?.yaml, '2.9.1');
  const yaml = lock.packages?.['node_modules/yaml'];
  assert.ok(yaml, 'lock 缺少 node_modules/yaml 条目');
  assert.equal(yaml.version, '2.9.1');
  assert.equal(yaml.license, 'ISC');
  assert.ok(typeof yaml.integrity === 'string' && yaml.integrity.length > 0, 'integrity 不能为空');
});

test('knowledge-private/ 与 .obsidian/ 被 .gitignore 忽略', () => {
  const gitignore = readFileSync(resolve(ROOT, '.gitignore'), 'utf8').split(/\r?\n/);
  assert.ok(gitignore.includes('knowledge-private/'));
  assert.ok(gitignore.includes('.obsidian/'));

  for (const probe of ['knowledge-private/probe.md', '.obsidian/app.json']) {
    const out = execFileSync('git', ['check-ignore', '-v', '--', probe], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.match(out, /\.gitignore/, `${probe} 应由 .gitignore 忽略，实际输出：${out}`);
  }
});
