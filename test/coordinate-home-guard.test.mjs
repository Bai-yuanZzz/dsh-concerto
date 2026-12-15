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
 *
 * #239 反证（本轮实测）：把 `isBlockedProductionWrite` 里的 `file` 判断去掉（退回只按
 * `coordinateHome()` 判）→ 「临时文件放行」那条红；把 `makeFakeHome` 改回 `dirname(tmpdir())` →
 * 「假 home 落在 tmpdir 内」那条红（且受限沙箱里整个文件以环境 Error 红）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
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
import { upsertProject } from '../lib/concerto-projects.js';
import { authorizeWorkspace } from '../lib/concerto-workspaces.js';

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

/**
 * 「像生产、其实不是」的假 home：`os.userInfo()` 的基准不跟 `HOME` 走（#236），所以
 * 建在 `os.tmpdir()` 之下判别力一样；早先那版故意放 `dirname(tmpdir())` 是怕被「tmp 特判」
 * 蒙对，那个特判已在 #236 删掉，构造留在 tmp 之外只会让受限沙箱（mkdtempSync EPERM）里
 * 整个文件以「环境 Error」红掉（#239）。
 */
function makeFakeHome() {
  return mkdtempSync(join(tmpdir(), 'cs-236-fakehome-'));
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

test('#236 生产口径不跟 HOME 走：假 HOME（判别力来自 os.userInfo，不靠非 tmp 目录）放行', async () => {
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

test('#239 显式目标文件按实际落点判：临时文件在测试进程 + 真实 HOME 下放行', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'cs-239-temp-'));
  const workspace = mkdtempSync(join(tmpdir(), 'cs-239-ws-'));
  const file = join(temp, 'projects.json');
  try {
    await withEnv({ ...ISOLATED_ENV, HOME: REAL_HOME, USERPROFILE: REAL_HOME }, async () => {
      assert.equal(isBlockedProductionWrite(), true, '不传目标文件时落盘根仍是生产（口径没被放宽）');
      await upsertProject({ path: workspace }, file);
      assert.equal(existsSync(file), true, '显式传入的临时文件必须能写（#236 曾按 coordinateHome 误拒）');
    });
  } finally {
    for (const dir of [temp, workspace]) rmSync(dir, { recursive: true, force: true });
  }
});

test('#239 同一函数写到生产根下仍拒，文案点名真被拒的文件', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'cs-239-ws-'));
  const file = join(realUserCoordinateDir(), 'projects.json');
  try {
    await withEnv({ ...ISOLATED_ENV, HOME: REAL_HOME, USERPROFILE: REAL_HOME }, async () => {
      await assert.rejects(upsertProject({ path: workspace }, file), (err) => {
        assert.equal(err.code, 'PRODUCTION_WRITE_REFUSED');
        assert.ok(err.message.includes(file), `文案必须点名被拒的那个文件：${err.message}`);
        return true;
      });
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('#239 makeFakeHome 建在 tmpdir 之下（受限沙箱也能起，判别力不靠非 tmp 目录）', () => {
  const dir = makeFakeHome();
  try {
    const rel = relative(resolve(tmpdir()), resolve(dir));
    assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel), `假 home 必须落在 tmpdir 内：${dir}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#239 没有「在 tmp 下就放行」的特判：落点在生产根之内照拦（生产根本身在 tmp 下也一样）', async () => {
  await withEnv({ ...ISOLATED_ENV, HOME: REAL_HOME, USERPROFILE: REAL_HOME }, () => {
    assert.equal(isBlockedProductionWrite({ file: join(tmpdir(), 'x.json') }), false, 'tmp 下的落点在生产根之外');
    assert.equal(isBlockedProductionWrite({ file: join(realUserCoordinateDir(), 'x.json') }), true);
    // 有人把真实家目录设在 tmp 下（注入 realHome 制造这种布局）：生产根本身就在 tmp 里，仍必须拦 ——
    // 判据按落点，不按「路径里有没有 tmp」。
    const tmpHome = mkdtempSync(join(tmpdir(), 'cs-239-tmphome-'));
    try {
      assert.equal(
        isBlockedProductionWrite({ file: join(tmpHome, '.dsh', 'coordinate', 'x.json'), realHome: tmpHome }),
        true,
        '生产根在 tmp 下也照拦：加回 tmp 特判这条必红',
      );
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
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
    'lib/concerto-workspaces.js', // saveWorkspaces
    'lib/concerto-projects.js', // writeProjectFile
    'lib/web-server-targeting.js', // resolveGithubAuthRoot / appendPanelLog
    'lib/watcher-remote.js', // logRejection
  ];
  for (const file of writers) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.match(source, /assertNotTestProductionWrite|isBlockedProductionWrite/, `${file} 必须接 #236 守卫`);
  }
});
