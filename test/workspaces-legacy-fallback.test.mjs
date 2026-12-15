/**
 * #234：`DSH_HOME` 重定位后，旧位置 `~/.dsh/coordinate` 的四张台账成孤儿 —— 这里钉住
 * 「读侧一次性只读回退、写侧永远只写新位置」。
 *
 * 三条判据：
 *   ① `isRelocated()`：`DSH_HOME` 指到别处为 true；`DSH_HOME` 就是默认 `~/.dsh`（同一目录）
 *      或没设时为 false。把「同一目录」误判成「搬迁」会让读侧去读一个不存在的旧文件。
 *   ② 回退读：新位置没有 `workspaces.json`、旧位置有 → `loadWorkspacesWithSource()` 读旧的并报
 *      `source:'legacy'`；`authorizeWorkspace()` 只写新位置，旧文件逐字节不动，之后来源变 `current`。
 *   ③ 新位置文件存在（哪怕空表）就不回退：否则用户在新位置清空的授权列表会被旧数据「复活」。
 *
 * 全走子进程：本进程被 `test/helpers/coordinate-home.mjs` 的 preload 钉了 `DSH_COORDINATE_DIR`，
 * 而回退只在它缺席、改用 `DSH_HOME` 时才该发生 —— 那正是重定位宿主的样子。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(here);
const COORDINATE_HOME_URL = pathToFileURL(join(repoRoot, 'lib', 'coordinate-home.js')).href;
const WORKSPACES_URL = pathToFileURL(join(repoRoot, 'lib', 'concerto-workspaces.js')).href;

const home = mkdtempSync(join(tmpdir(), 'cs-legacy-home-'));
const relocated = mkdtempSync(join(tmpdir(), 'cs-legacy-new-'));
const legacyDir = join(home, '.dsh', 'coordinate');
const legacyFile = join(legacyDir, 'workspaces.json');
const relocatedFile = join(relocated, 'coordinate', 'workspaces.json');

// 旧位置里放一条授权（重定位前用户配过的仓库列表）
const legacyRepo = join(home, 'repo-a');
mkdirSync(legacyRepo, { recursive: true });
mkdirSync(legacyDir, { recursive: true });
const legacyBytes = JSON.stringify([legacyRepo], null, 2);
writeFileSync(legacyFile, legacyBytes, 'utf8');

const newRepo = join(home, 'repo-b');
mkdirSync(newRepo, { recursive: true });

process.on('exit', () => {
  for (const dir of [home, relocated]) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清不掉不影响结论 */ }
  }
});

/** 子进程 env：HOME 指临时目录，清掉 preload 的测试注入（回退只在 `DSH_HOME` 重定位时发生）。 */
function childEnv(extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of ['DSH_COORDINATE_DIR', 'DSH_TEST_GUARD', 'NODE_TEST_CONTEXT', 'DSH_HOME']) delete env[key];
  return { ...env, ...extra };
}

/** 跑一段 ESM 探针，返回它 stdout 的最后一行（探针自己 JSON.stringify 结果）。 */
function runProbe(body, env) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split('\n').pop();
}

test('#234 isRelocated：DSH_HOME 指到别处才是 true，默认 / 同一目录是 false', () => {
  const probe = `
    const m = await import(${JSON.stringify(COORDINATE_HOME_URL)});
    console.log(JSON.stringify({ rel: m.isRelocated(), home: m.coordinateHome(), legacy: m.legacyCoordinateDir() }));
  `;
  const legacyDirOfHome = join(home, '.dsh', 'coordinate');

  const noHome = JSON.parse(runProbe(probe, childEnv()));
  assert.equal(resolve(noHome.home), resolve(legacyDirOfHome));
  assert.equal(resolve(noHome.legacy), resolve(legacyDirOfHome));
  assert.equal(noHome.rel, false, '没设 DSH_HOME 时当前落点就是旧位置，不算搬迁');

  const sameAsDefault = JSON.parse(runProbe(probe, childEnv({ DSH_HOME: join(home, '.dsh') })));
  assert.equal(resolve(sameAsDefault.home), resolve(legacyDirOfHome));
  assert.equal(sameAsDefault.rel, false, 'DSH_HOME 等于默认值时不能判成搬迁');

  const moved = JSON.parse(runProbe(probe, childEnv({ DSH_HOME: relocated })));
  assert.equal(resolve(moved.home), resolve(relocated, 'coordinate'));
  assert.equal(moved.rel, true);
});

test('#234 回退读旧清单，写只落新位置', () => {
  const probe = `
    const ws = await import(${JSON.stringify(WORKSPACES_URL)});
    const before = ws.loadWorkspacesWithSource();
    const wrote = await ws.authorizeWorkspace(${JSON.stringify(newRepo)});
    const after = ws.loadWorkspacesWithSource();
    console.log(JSON.stringify({ file: ws.workspacesFile(), before, wrote, after }));
  `;
  const out = JSON.parse(runProbe(probe, childEnv({ DSH_HOME: relocated })));

  assert.equal(resolve(out.file), resolve(relocatedFile), '写点必须是新位置');
  assert.equal(out.before.source, 'legacy');
  assert.deepEqual(out.before.list, [legacyRepo], '新位置没有文件时读旧位置的授权列表');
  assert.equal(out.wrote.ok, true);
  assert.equal(out.after.source, 'current', '写过之后新位置有文件，来源回到 current');
  assert.deepEqual(out.after.list, [legacyRepo, newRepo], '旧条目被带进新位置，不是二选一');
  assert.equal(existsSync(relocatedFile), true);
  assert.equal(readFileSync(legacyFile, 'utf8'), legacyBytes, '旧文件不得被改写或搬走');
});

test('#234 新位置文件存在就不回退（空表不得被旧数据复活）', () => {
  mkdirSync(join(relocated, 'coordinate'), { recursive: true });
  writeFileSync(relocatedFile, '[]', 'utf8');
  try {
    const probe = `
      const ws = await import(${JSON.stringify(WORKSPACES_URL)});
      console.log(JSON.stringify(ws.loadWorkspacesWithSource()));
    `;
    const out = JSON.parse(runProbe(probe, childEnv({ DSH_HOME: relocated })));
    assert.equal(out.source, 'current');
    assert.deepEqual(out.list, [], '新位置显式空表优先于旧位置');
  } finally {
    rmSync(relocatedFile, { force: true });
  }
});
