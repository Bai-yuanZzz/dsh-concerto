/**
 * #236：裸 `node --test test/x.test.mjs`（不经 `npm test` 的 `--import` 预加载、自己也没设
 * `DSH_COORDINATE_DIR`）不许把用户级台账写进真实用户 `~/.dsh/coordinate`。
 *
 * 全部用例在**本进程**里跑，不起 `child_process`（二审实测：审校和受限沙箱里都起不了子进程）：
 *   · 判据入参可注入（`argv` / `execArgv` / `env` / `realHome`），`--test-isolation=none` 这种
 *     「两枚 env 都是 undefined」的形态直接喂伪 argv 断言；
 *   · 生产落点按 `os.userInfo().homedir` 认（不受 `HOME` 覆写影响），所以假 `HOME` 的隔离形态天然放行；
 *   · 只断言谓词与抛点，真实 `~/.dsh` 一步都不碰。
 *
 * 反证（本轮实测）：把 `isBlockedProductionWrite` 末行改成 `return false` → 「真实家目录判生产」
 * 与「直接调 assertNotTestProductionWrite」两条立刻红；把 ③ 的 `--test*` 信号删掉 →
 * `--test-isolation=none` 那条立刻红。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  assertNotTestProductionWrite,
  coordinateFile,
  coordinateHome,
  isBlockedProductionWrite,
  isTestProcess,
  realUserCoordinateDir,
} from '../lib/coordinate-home.js';
import { appendUnmarkAdoption } from '../lib/session-roles.js';
import { upsertProject } from '../lib/studio-projects.js';
import { authorizeWorkspace } from '../lib/studio-workspaces.js';

const REAL_HOME = userInfo().homedir;
const ENV_KEYS = ['HOME', 'USERPROFILE', 'DSH_COORDINATE_DIR', 'DSH_HOME', 'DSH_TEST_GUARD', 'NODE_TEST_CONTEXT'];

/** 在临时 env 变化下跑一段（同步/异步都行），无论成败都还原。 */
async function withEnv(patch, fn) {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** 「像生产、其实不是」的假 home：**不在 `os.tmpdir()` 下**（tmp 下的假 home 太容易被特判蒙对）。 */
function makeFakeHome() {
  for (const base of [dirname(tmpdir()), dirname(dirname(tmpdir()))]) {
    try {
      return mkdtempSync(join(base, 'cs-236-fakehome-'));
    } catch { /* 换下一个 */ }
  }
  throw new Error('找不到可写的非 tmp 目录来放假 home');
}

/** 隔离形态：本机真 home 之外的新落点，且在测试进程里。 */
const ISOLATED_ENV = {
  HOME: undefined,
  USERPROFILE: undefined,
  DSH_COORDINATE_DIR: undefined,
  DSH_HOME: undefined,
  DSH_TEST_GUARD: undefined,
  NODE_TEST_CONTEXT: 'child-v8',
};

test('#236 --test-isolation=none 也认（该模式下 NODE_TEST_CONTEXT / DSH_TEST_GUARD 都是 undefined）', () => {
  assert.equal(
    isTestProcess({ env: {}, argv: [process.execPath, 'x.test.mjs'], execArgv: [] }),
    false,
    '普通进程不许误判',
  );
  // 实测 Node v24.22.1：`node --test-isolation=none --test x.test.mjs` 的 argv 只有
  // [node.exe, x.test.mjs]，元选项留在 execArgv。
  assert.equal(
    isTestProcess({ env: {}, argv: [process.execPath, 'x.test.mjs'], execArgv: ['--test-isolation=none', '--test'] }),
    true,
  );
  assert.equal(isTestProcess({ env: {}, argv: [process.execPath, '--test', 'x.test.mjs'], execArgv: [] }), true);
  assert.equal(isTestProcess({ env: { NODE_TEST_CONTEXT: 'child-v8' }, argv: [], execArgv: [] }), true);
  assert.equal(isTestProcess({ env: { DSH_TEST_GUARD: '1' }, argv: [], execArgv: [] }), true);
  assert.equal(
    isTestProcess({ env: { DSH_TEST_GUARD: '0' }, argv: [process.execPath, 'x.mjs'], execArgv: [] }),
    false,
    'DSH_TEST_GUARD 只认 "1"',
  );
  assert.equal(
    isTestProcess({ env: {}, argv: [process.execPath, '--testify'], execArgv: ['--testing'] }),
    false,
    '前缀相同但不是测试元选项（--testify / --testing）不算',
  );
});

test('#236 真实用户家目录（无 env 覆写）判为生产：抛 PRODUCTION_WRITE_REFUSED', async () => {
  await withEnv({ ...ISOLATED_ENV, HOME: REAL_HOME, USERPROFILE: REAL_HOME }, () => {
    assert.equal(coordinateHome(), realUserCoordinateDir(), '裸跑落点就是真实用户台账根');
    assert.equal(isBlockedProductionWrite(), true);
    assert.throws(() => assertNotTestProductionWrite(coordinateFile('workspaces.json')), {
      code: 'PRODUCTION_WRITE_REFUSED',
    });
    assert.throws(() => assertNotTestProductionWrite(join(realUserCoordinateDir(), 'projects.json')), {
      code: 'PRODUCTION_WRITE_REFUSED',
    });
  });
});

test('#236 生产口径不跟 HOME 走：假非 tmp HOME（NODE_TEST_CONTEXT 在）放行', async () => {
  const fakeHome = makeFakeHome();
  try {
    await withEnv({ ...ISOLATED_ENV, HOME: fakeHome, USERPROFILE: fakeHome }, () => {
      assert.equal(coordinateHome(), join(fakeHome, '.dsh', 'coordinate'));
      assert.equal(
        realUserCoordinateDir(),
        join(REAL_HOME, '.dsh', 'coordinate'),
        '真实家目录口径不受 HOME 覆写影响（os.userInfo）',
      );
      assert.equal(isBlockedProductionWrite(), false, '假 HOME 不是生产根，不许误拦');
      assert.doesNotThrow(() => assertNotTestProductionWrite(coordinateFile('workspaces.json')));
    });
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('#236 DSH_HOME 指向真实 ~/.dsh 仍算生产（不许拿它当绕过口）', async () => {
  await withEnv({ ...ISOLATED_ENV, HOME: REAL_HOME, USERPROFILE: REAL_HOME, DSH_HOME: join(REAL_HOME, '.dsh') }, () => {
    assert.equal(coordinateHome(), realUserCoordinateDir());
    assert.equal(isBlockedProductionWrite(), true);
    assert.throws(() => assertNotTestProductionWrite(coordinateFile('marks.json')), { code: 'PRODUCTION_WRITE_REFUSED' });
  });
});

test('#236 显式 DSH_COORDINATE_DIR 是隔离开关：放行并落临时目录', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'cs-236-temp-'));
  const workspace = mkdtempSync(join(tmpdir(), 'cs-236-ws-'));
  try {
    await withEnv({ ...ISOLATED_ENV, HOME: REAL_HOME, USERPROFILE: REAL_HOME, DSH_COORDINATE_DIR: temp }, async () => {
      assert.equal(isBlockedProductionWrite(), false);
      assert.doesNotThrow(() => assertNotTestProductionWrite(join(temp, 'workspaces.json')));
      await upsertProject({ path: workspace });
      assert.equal(existsSync(join(temp, 'projects.json')), true, '写点必须落到 DSH_COORDINATE_DIR');
    });
  } finally {
    for (const dir of [temp, workspace]) rmSync(dir, { recursive: true, force: true });
  }
});

test('#236 非测试进程不拦（生产进程自己用台账是正常的）', () => {
  assert.equal(
    isBlockedProductionWrite({
      env: { HOME: REAL_HOME },
      realHome: REAL_HOME,
      argv: [process.execPath, 'lib/agent.js'],
      execArgv: [],
    }),
    false,
  );
});

test('#236 假 HOME 下三个写点照常落盘（守卫不误伤隔离用例）', async () => {
  const fakeHome = makeFakeHome();
  const workspace = mkdtempSync(join(tmpdir(), 'cs-236-ws-'));
  try {
    await withEnv({ ...ISOLATED_ENV, HOME: fakeHome, USERPROFILE: fakeHome }, async () => {
      await authorizeWorkspace(workspace);
      await upsertProject({ path: workspace });
      appendUnmarkAdoption({ key: 'issue-236-probe' });
      for (const name of ['workspaces.json', 'projects.json', 'runtime']) {
        assert.equal(existsSync(join(fakeHome, '.dsh', 'coordinate', name)), true, `必须有 ${name}`);
      }
    });
  } finally {
    for (const dir of [fakeHome, workspace]) rmSync(dir, { recursive: true, force: true });
  }
});

test('#236 五个写点都接了守卫（源码级接线检查：本进程测不到真写生产的那条路）', () => {
  const writers = [
    'lib/session-roles.js', // appendRuntimeLine
    'lib/studio-workspaces.js', // saveWorkspaces
    'lib/studio-projects.js', // writeProjectFile
    'lib/web-server-targeting.js', // resolveGithubAuthRoot / appendPanelLog
    'lib/watcher-remote.js', // logRejection
  ];
  for (const file of writers) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(source, /assertNotTestProductionWrite|isBlockedProductionWrite/, `${file} 必须接 #236 守卫`);
  }
});
