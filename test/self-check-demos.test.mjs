// #125 自检 demo 闸：每个带 `process.argv[1]` 自检块的 lib 模块必须能独立跑通。
// 清单动态发现（git grep -F），allow-fail 显式登记在 test/self-check-allow-fail.json（{_note, entries}），不许静默吞掉。
// 条目修好变绿即失败；带 platform 的条目在其它平台跳过。
// 注意：test/self-check.test.mjs 已被 #83 占用（测 scripts/self-check-constraints.mjs），故本文件另名。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// #147：self-check demo 里有会 `clearMarks()` 的模块（lib/session-roles.js），
// 子进程必须把落盘目录指向临时目录，否则跑一次自检就抹掉生产 marks.json。
const demoCoordinateDir = fs.mkdtempSync(join(tmpdir(), 'cs-selfcheck-coord-'));
process.on('exit', () => {
  try { fs.rmSync(demoCoordinateDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

const allowFailConfig = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'test', 'self-check-allow-fail.json'), 'utf8'),
);
const allowFailMap = new Map(allowFailConfig.entries.map((e) => [e.file, e]));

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
    // 平台条件豁免：登记平台与当前平台不符 → 先跳过再 spawn，不在无关平台上白跑子进程，也避免把沙箱建立子进程的 EPERM 混进判定。
    if (allowed?.platform && allowed.platform !== process.platform) {
      t.skip(`${file} allow-fail registered for ${allowed.platform}, current platform is ${process.platform}`);
      return;
    }
    // 走默认管道（spawnSync stdio='pipe'）；受限沙箱里子进程 spawn 本身 EPERM 会让本测试失败，属环境前提，不在豁免表覆盖范围内。
    const r = spawnSync(process.execPath, [file], {
      cwd: repoRoot,
      timeout: 120_000,
      encoding: 'utf8',
      env: { ...process.env, DSH_COORDINATE_DIR: demoCoordinateDir, DSH_TEST_GUARD: '1' },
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
