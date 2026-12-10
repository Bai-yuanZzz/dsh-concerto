/**
 * #236：裸 `node --test test/x.test.mjs`（不经过 `npm test` 的 `--import` 预加载、
 * 自己也没设 `DSH_COORDINATE_DIR`）不许把用户级台账写进真实落点。
 *
 * 做法：把 `HOME`/`USERPROFILE` 指到一个**不在 `os.tmpdir()` 下**的假 home（落点于是「像生产」
 * 又没碰真实 `~/.dsh`），spawn `node --test <probe>` 跑探针，断言：
 *   ① 写 marks / runtime / workspaces / projects 与直接调 `assertNotTestProductionWrite()`
 *      都 FAIL 且错误码 `PRODUCTION_WRITE_REFUSED`，假 home 里不多出文件；
 *   ② 同一个探针给 `DSH_COORDINATE_DIR`（tmp）→ PASS 且写进临时目录；
 *   ③ `HOME` 覆到 `mkdtemp`（`test/ws-auth-child.test.mjs` 的隔离形态）→ 守卫**不拦**，
 *      `authorizeWorkspace` 照常写（`lib/coordinate-home.js: isUnderTempDir`）；
 *   ④ 环境里**显式清掉** `DSH_COORDINATE_DIR`/`DSH_TEST_GUARD`：`npm test` 全局设了它们，
 *      不清掉这条用例在 npm 里就绿得没测到裸跑。
 *
 * 反证：把 `isBlockedProductionWrite` 的末行改成 `return false;`，①② 的 FAIL 断言立刻变红；
 * 把「不在 tmp 下」那条去掉，③ 立刻变红。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(here);
const libUrl = (name) => pathToFileURL(join(repoRoot, 'lib', name)).href;
const ROLES_URL = libUrl('session-roles.js');
const WORKSPACES_URL = libUrl('studio-workspaces.js');
const PROJECTS_URL = libUrl('studio-projects.js');
const HOME_URL = libUrl('coordinate-home.js');

const PROBE = `
import test from 'node:test';
const lib = await import(process.env.PROBE_MODULE);
test('probe writes a user-level ledger', async () => {
  try {
    const kind = process.env.PROBE_KIND;
    if (kind === 'marks') lib.markChild('probe-236', { role: 'worker' });
    else if (kind === 'runtime') lib.appendUnmarkAdoption({ key: 'probe-236' });
    else if (kind === 'workspaces') await lib.authorizeWorkspace(process.env.PROBE_WS_DIR);
    else if (kind === 'projects') await lib.upsertProject({ path: process.env.PROBE_WS_DIR });
    else lib.assertNotTestProductionWrite(lib.coordinateFile('marks.json'));
    console.log('PROBE_OK');
  } catch (e) {
    console.log('CAUGHT:' + (e && e.code));
    throw e;
  }
});
`;

const PROBES = [
  { kind: 'marks', module: ROLES_URL },
  { kind: 'runtime', module: ROLES_URL },
  { kind: 'workspaces', module: WORKSPACES_URL },
  { kind: 'projects', module: PROJECTS_URL },
  { kind: 'direct', module: HOME_URL },
];

/**
 * 假 home 必须**不在 `os.tmpdir()` 下**，否则命中守卫的「临时落点不算生产」豁免，① 测不到东西。
 * `dirname(tmpdir())` 在 Windows 上可写（`…\AppData\Local`），Linux 上 `/` 通常不可写 —— 退到仓库根。
 * 两条都只是临时目录，跑完删掉：真实 `~/.dsh` 一步都不碰。
 */
function makeFakeHome() {
  for (const base of [dirname(tmpdir()), repoRoot]) {
    try { return mkdtempSync(join(base, 'cs-236-prod-')); } catch { /* 换下一个 */ }
  }
  throw new Error('找不到可写的非 tmp 目录来放假 home');
}

const fakeHome = makeFakeHome();
const tmpHome = mkdtempSync(join(tmpdir(), 'cs-236-tmphome-'));
const workspaceDir = mkdtempSync(join(tmpdir(), 'cs-236-ws-'));
const probeFile = join(mkdtempSync(join(tmpdir(), 'cs-236-probe-')), 'probe.test.mjs');
const productionDir = join(fakeHome, '.dsh', 'coordinate');
const productionMarks = join(productionDir, 'marks.json');
const sentinel = '{"w236":{"role":"worker"}}\n';
mkdirSync(productionDir, { recursive: true });
writeFileSync(productionMarks, sentinel, 'utf8');
writeFileSync(probeFile, PROBE, 'utf8');

process.on('exit', () => {
  for (const dir of [fakeHome, tmpHome, workspaceDir, dirname(probeFile)]) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清不掉不影响结论 */ }
  }
});

const sha = () => createHash('sha256').update(readFileSync(productionMarks)).digest('hex');

/** 子进程 env：`home` 决定「生产」指向哪；四个注入变量默认清掉（`npm test` 会全局设前两个）。 */
function probeEnv(probe, home, extra = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PROBE_MODULE: probe.module,
    PROBE_KIND: probe.kind,
    PROBE_WS_DIR: workspaceDir,
    ...extra,
  };
  for (const key of ['DSH_COORDINATE_DIR', 'DSH_TEST_GUARD', 'NODE_TEST_CONTEXT', 'DSH_HOME']) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

function runProbe(probe, home, extra) {
  return spawnSync(process.execPath, ['--test', probeFile], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: probeEnv(probe, home, extra),
  });
}

const LANDED = {
  marks: ['marks.json'],
  runtime: ['runtime'],
  workspaces: ['workspaces.json'],
  projects: ['projects.json'],
  direct: [],
};

for (const probe of PROBES) {
  test(`#236 裸 node --test 写 ${probe.kind}（落点像生产、不在 tmp 下）被拒`, () => {
    const before = sha();
    const r = runProbe(probe, fakeHome);
    const out = `${r.stdout}\n${r.stderr}`;
    assert.notEqual(r.status, 0, `测试进程写「生产」必须失败：${out}`);
    assert.match(out, /CAUGHT:PRODUCTION_WRITE_REFUSED/, `错误码必须是既有语义：${out}`);
    assert.doesNotMatch(out, /PROBE_OK/, `写操作不该执行到落盘：${out}`);
    assert.equal(sha(), before, '生产 marks.json 必须逐字节不变');
    for (const name of ['workspaces.json', 'projects.json', 'runtime']) {
      assert.equal(existsSync(join(productionDir, name)), false, `生产目录不该多出 ${name}`);
    }
  });

  test(`#236 显式 DSH_COORDINATE_DIR：${probe.kind} 照常写进临时目录`, (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'cs-236-temp-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const before = sha();
    const r = runProbe(probe, fakeHome, { DSH_COORDINATE_DIR: temp });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 0, `给了临时落点就该照常写：${out}`);
    assert.match(out, /PROBE_OK/, `探针必须真跑到落盘：${out}`);
    assert.equal(sha(), before, '生产 marks.json 必须逐字节不变');
    for (const name of LANDED[probe.kind]) {
      assert.equal(existsSync(join(temp, name)), true, `落点必须在临时目录：${join(temp, name)}`);
    }
  });
}

test('#236 隔离形态：HOME 覆到 mkdtemp（tmp 下）不作为生产，authorizeWorkspace 照常写', () => {
  const probe = PROBES.find((p) => p.kind === 'workspaces');
  const r = runProbe(probe, tmpHome);
  const out = `${r.stdout}\n${r.stderr}`;
  assert.equal(r.status, 0, `ws-auth-child.test.mjs 那类用例不许被误伤：${out}`);
  assert.match(out, /PROBE_OK/, `覆写到 tmp 的 HOME 必须放行：${out}`);
  assert.equal(existsSync(join(tmpHome, '.dsh', 'coordinate', 'workspaces.json')), true, '写进临时 HOME 的落点');
});
