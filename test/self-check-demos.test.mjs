// #125 自检 demo 闸：每个带 `process.argv[1]` 自检块的 lib 模块必须能独立跑通。
// 清单动态发现（git grep -F），allow-fail 显式登记在 test/self-check-allow-fail.json，不许静默吞掉。
// 注意：test/self-check.test.mjs 已被 #83 占用（测 scripts/self-check-constraints.mjs），故本文件另名。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const allowFail = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'test', 'self-check-allow-fail.json'), 'utf8'),
);
const allowFailMap = new Map(allowFail.map((e) => [e.file, e]));

// 动态发现：lib 下带自检块的模块，排除 web-dist（浏览器 bundle）。
function discoverModules() {
  const out = execFileSync('git', ['grep', '-l', '-F', '--', 'process.argv[1]', 'lib'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return out
    .split(/\r?\n/)
    .filter((f) => f && f.startsWith('lib/') && !f.startsWith('lib/web-dist/'));
}

const modules = discoverModules();

test('self-check demo blocks: discovery finds modules', () => {
  assert.ok(modules.length > 0, 'git grep should find self-check modules under lib/');
});

for (const file of modules) {
  test(`self-check demo passes: ${file}`, (t) => {
    const allowed = allowFailMap.get(file);
    // 用文件收输出而非管道：管道在受限环境会 status=null/stdout=''（见 #85）。
    const r = spawnSync(process.execPath, [file], {
      cwd: repoRoot,
      timeout: 120_000,
      encoding: 'utf8',
    });
    const detail = `exit=${r.status} signal=${r.signal}\n--stdout--\n${r.stdout ?? ''}\n--stderr--\n${r.stderr ?? ''}`;
    if (r.status === 0) {
      if (allowed) {
        assert.fail(`${file} now passes; remove it from test/self-check-allow-fail.json (reason was: ${allowed.reason})`);
      }
      return;
    }
    if (allowed) {
      t.diagnostic(`${file} allow-failed as registered: ${allowed.reason}\n${detail}`);
      return;
    }
    assert.fail(`${file} self-check demo failed (not in allow-fail list):\n${detail}`);
  });
}
