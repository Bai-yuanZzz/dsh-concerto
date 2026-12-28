// #405：写保护必须按**跑法**生效，不能按文件挂。
//
// 背景：`test/dispatch-ledger-body.test.mjs` 忘了首行 import 隔离 helper，`node --test` 单跑就
// `PRODUCTION_WRITE_REFUSED`（试着写真实 `~/.dsh/coordinate/marks.json`）。守卫本身是对的，
// 错的是「保护要靠每个文件记得手写 import」这个契约 —— 新测试一律会忘。现在跑测试的每个启动点
// 都带 `--import ./test/helpers/coordinate-home.mjs`，本文件钉住这条：故意不 import helper 的
// 测试文件，只要**跑法**带了预加载就能写成，去掉预加载就必须红。
//
// 两个子进程都剥掉 `DSH_COORDINATE_DIR`/`DSH_TEST_GUARD`/`NODE_TEST_CONTEXT`：让「忘 import」是
// 真忘，而不是被父进程的 env 顺手兜住。负例只会被守卫拒（拒在落盘之前），不碰真实台账。
import './helpers/coordinate-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const REPO = resolve(import.meta.dirname, '..');
const PRELOAD = './test/helpers/coordinate-home.mjs';

/** 故意不 import helper 的探针：动态 import 写 marks 的模块后写一条。 */
function writeProbeFile(dir) {
  const file = join(dir, 'forgot-import.test.mjs');
  const target = pathToFileURL(join(REPO, 'lib', 'session-roles.js')).href;
  writeFileSync(file, [
    "import test from 'node:test';",
    `const { markChild } = await import(${JSON.stringify(target)});`,
    "test('#405 忘了 import helper', () => { markChild('forgot-import-probe', { repo: 'probe', issue: '405' }); });",
    '',
  ].join('\n'));
  return file;
}

/** 子进程 env：剥掉一切会把「忘 import」兜住的隔离开关。 */
function bareEnv() {
  const env = { ...process.env };
  for (const key of ['DSH_COORDINATE_DIR', 'DSH_TEST_GUARD', 'NODE_TEST_CONTEXT']) delete env[key];
  return env;
}

function runProbe(file, preload) {
  const args = [...(preload ? ['--import', PRELOAD] : []), '--test', file];
  return spawnSync(process.execPath, args, { cwd: REPO, env: bareEnv(), encoding: 'utf8', timeout: 120000 });
}

test('跑法带 --import 时，忘了 import helper 的测试文件也能写（守卫由跑法兜住）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-guard-auto-'));
  try {
    const res = runProbe(writeProbeFile(dir), true);
    assert.equal(res.status, 0, `预加载形态必须绿：stdout=${res.stdout}\nstderr=${res.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('去掉 --import 时同一个文件必须红在 PRODUCTION_WRITE_REFUSED（守卫没被关掉）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-guard-auto-'));
  try {
    const res = runProbe(writeProbeFile(dir), false);
    assert.notEqual(res.status, 0, `裸跑必须红，实际 exit ${res.status}：${res.stdout}`);
    assert.match(`${res.stdout}${res.stderr}`, /PRODUCTION_WRITE_REFUSED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('每个跑 node --test 的启动点都带隔离预加载（漏一处就是新文件的坑）', () => {
  const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  for (const name of ['test', 'test:single']) {
    assert.match(pkg.scripts[name], /--import \.\/test\/helpers\/coordinate-home\.mjs/, `package.json scripts.${name} 少了预加载`);
  }
  assert.match(readFileSync(join(REPO, 'scripts', 'run-tests-sharded.mjs'), 'utf8'), /PRELOAD\s*=\s*'\.\/test\/helpers\/coordinate-home\.mjs'/);
  // code_check / code_memory verify 与合并闸选测共用同一个取参函数，别再各抄一份 argv。
  assert.match(readFileSync(join(REPO, 'lib', 'concerto-verify-runner.js'), 'utf8'), /testPreloadArgs\(workdir\)/);
  assert.match(readFileSync(join(REPO, 'lib', 'test-impact.js'), 'utf8'), /export function testPreloadArgs/);
});
