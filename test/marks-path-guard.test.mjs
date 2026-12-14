/**
 * #147 `npm test` 不得写生产 `~/.dsh/coordinate/marks.json`。
 * #151 起 `clearMarks()` 对生产路径**无条件**拒绝（不再依赖测试上下文标志）。
 * #233 起路径每次调用求值（`lib/coordinate-home.js`），下面的子进程仍然照旧跑：
 * 判据是「解析出的目录对不对」，与解析发生在哪一刻无关。
 *
 * 子进程用 `USERPROFILE`/`HOME` 指向临时目录模拟「生产路径」，
 * 于是本用例既不读也不写真实的 `~/.dsh`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_URL = pathToFileURL(path.join(repoRoot, 'lib', 'session-roles.js')).href;

// 模块 URL 走环境变量而不是 argv[1]：lib/session-roles.js 的尾部自检以
// `process.argv[1].endsWith('session-roles.js')` 判定「被直接运行」，用 argv 传 URL 会误触。
const CHILD = `
const roles = await import(process.env.CS_MARKS_MODULE);
const mode = process.env.CS_MARKS_MODE;
if (mode === 'temp') {
  roles.clearMarks();
  console.log(roles.coordinateHome());
} else {
  // #151：清空整表是破坏性操作，不在测试上下文时也必须拒写生产路径；
  // 普通登记不受影响（生产进程本来就要写这张表），测试上下文里它仍会被硬闸拒。
  console.log(roles.coordinateHome());
  try {
    roles.clearMarks();
    console.log('NO_THROW');
  } catch (error) {
    console.log(String(error && error.message));
  }
  try {
    roles.markChild('prod-1', { role: 'worker', label: 'issue:1' });
    console.log('MARK_OK');
  } catch (error) {
    console.log(String(error && error.message));
  }
}
`;

/**
 * 起一个子进程，home 指向 tempHome（于是「生产路径」= tempHome/.dsh/coordinate），
 * 并显式清掉三个环境变量，由调用方按用例注入。
 */
function runChild(tempHome, mode, extraEnv = {}) {
  const env = {
    ...process.env,
    USERPROFILE: tempHome,
    HOME: tempHome,
    CS_MARKS_MODULE: MODULE_URL,
    CS_MARKS_MODE: mode,
    ...extraEnv,
  };
  // #233：`DSH_HOME` 也参与解析（`$DSH_HOME/coordinate`），要一起让开，HOME 覆写才生效。
  for (const key of ['DSH_COORDINATE_DIR', 'DSH_TEST_GUARD', 'NODE_TEST_CONTEXT', 'DSH_HOME']) {
    if (!(key in extraEnv)) delete env[key];
  }
  return spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
  });
}

function makeHome(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'cs-marks-guard-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const productionDir = path.join(home, '.dsh', 'coordinate');
  mkdirSync(productionDir, { recursive: true });
  const productionFile = path.join(productionDir, 'marks.json');
  const sentinel = '{"w144":{"role":"worker"}}';
  writeFileSync(productionFile, sentinel, 'utf8');
  return { home, productionDir, productionFile, sentinel };
}

test('#147 设了 DSH_COORDINATE_DIR：clearMarks 只动临时目录，生产文件逐字节不变', (t) => {
  const { home, productionFile, sentinel } = makeHome(t);
  const tempDir = mkdtempSync(path.join(tmpdir(), 'cs-marks-temp-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));

  const r = runChild(home, 'temp', { DSH_COORDINATE_DIR: tempDir, DSH_TEST_GUARD: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), tempDir, 'COORDINATE_DIR 必须来自注入');
  assert.equal(readFileSync(productionFile, 'utf8'), sentinel, '生产文件不得被改动');
  assert.equal(readFileSync(path.join(tempDir, 'marks.json'), 'utf8'), '{}', '临时目录里写出空登记表');
});

test('#147 测试上下文 + 未注入目录：写生产路径被硬闸拒绝', (t) => {
  const { home, productionFile, sentinel } = makeHome(t);

  const r = runChild(home, 'guard', { DSH_TEST_GUARD: '1' });
  assert.match(r.stdout, /拒绝抹除生产登记表/, `clearMarks 硬闸未生效，输出：${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /拒绝写生产路径/, `markChild 硬闸未生效，输出：${r.stdout}${r.stderr}`);
  assert.equal(readFileSync(productionFile, 'utf8'), sentinel, '被拒绝时生产文件必须原样');
});

test('#151 非测试上下文（不设任何变量）：clearMarks 仍拒写生产，普通登记照旧', (t) => {
  const { home, productionDir, productionFile, sentinel } = makeHome(t);

  const r = runChild(home, 'default');
  assert.equal(r.status, 0, r.stderr);
  const [dir, verdict] = r.stdout.trim().split(/\r?\n/);
  assert.equal(dir, productionDir, '缺省行为不变：仍解析到 <home>/.dsh/coordinate');
  assert.match(verdict, /拒绝抹除生产登记表/, `clearMarks 必须无条件拒写生产路径，输出：${r.stdout}${r.stderr}`);

  const after = JSON.parse(readFileSync(productionFile, 'utf8'));
  assert.ok(after['prod-1'], '普通 markChild 仍写生产路径（只禁「清空整表」）');
  assert.ok(after.w144, '登记是读-合并-写：原有条目不被顺手删掉');
  assert.ok(!sentinel.includes('prod-1'), '探针键原本不在生产文件里');
});

/**
 * #243 的复现形状：整表写回（`updateMarksFile`，marks 唯一的落盘出口）在
 * `node --test-isolation=none --test x.mjs` 下跑 —— 这时 `NODE_TEST_CONTEXT` 与
 * `DSH_TEST_GUARD` 都是 undefined，只剩 `--test` 落在 `execArgv` 里。
 *
 * mutator 用恒等函数：守卫要是漏了，这次写出去的字节与盘上一样，不会毁掉任何登记，
 * 断言只认「有没有被拒」，不靠副作用。
 */
const PROBE = `
const roles = await import(process.env.CS_MARKS_MODULE);
try {
  console.log('WROTE ' + JSON.stringify(roles.updateMarksFile((all) => ({ ...all }))));
} catch (error) {
  console.log('REFUSED ' + error.code + ' ' + String(error.message).split('\\n')[0]);
}
`;

/** 起一个「测试运行器里的文件进程」：只有 `--test*` 信号，没有两条环境变量信号。 */
function runTestRunnerChild(t, tempHome) {
  const probeDir = mkdtempSync(path.join(tmpdir(), 'cs-243-probe-'));
  t.after(() => rmSync(probeDir, { recursive: true, force: true }));
  const probe = path.join(probeDir, 'probe.mjs');
  writeFileSync(probe, PROBE, 'utf8');
  const env = {
    ...process.env,
    USERPROFILE: tempHome,
    HOME: tempHome,
    CS_MARKS_MODULE: MODULE_URL,
  };
  for (const key of ['DSH_COORDINATE_DIR', 'DSH_TEST_GUARD', 'NODE_TEST_CONTEXT', 'DSH_HOME']) delete env[key];
  return spawnSync(process.execPath, ['--test-isolation=none', '--test', probe], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
  });
}

test('#243 只剩 --test 信号（--test-isolation=none）也认成测试进程：整表写回生产被拒', (t) => {
  const { home, productionFile, sentinel } = makeHome(t);

  const r = runTestRunnerChild(t, home);
  assert.match(
    r.stdout,
    /REFUSED PRODUCTION_WRITE_REFUSED/,
    `整表写回没被硬闸挡住（守卫又只看环境变量了？），输出：${r.stdout}${r.stderr}`,
  );
  assert.equal(readFileSync(productionFile, 'utf8'), sentinel, '被拒绝时生产文件必须逐字节不变');
});
