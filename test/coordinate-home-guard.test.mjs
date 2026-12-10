/**
 * #236：裸 `node --test test/x.test.mjs`（不经过 `npm test` 的 `--import` 预加载、
 * 自己也没设 `DSH_COORDINATE_DIR`）也不许把用户级台账写进真实落点。
 *
 * 做法：`HOME`/`USERPROFILE` 指到临时目录 → 「生产」变成 `<tmpHome>/.dsh/coordinate`；
 * spawn `node --test <probe>` 跑一个故意不设 `DSH_COORDINATE_DIR` 的探针，断言：
 *   ① 子进程 FAIL、打印 `PRODUCTION_WRITE_REFUSED`，生产目录里不多出文件（marks 逐字节不变）；
 *   ② 同一个探针给 `DSH_COORDINATE_DIR` → PASS 且写进临时目录；
 *   ③ 环境里**显式清掉** `DSH_COORDINATE_DIR`/`DSH_TEST_GUARD`：`npm test` 全局设了它们，
 *      不清掉这条用例在 npm 里就绿得没测到裸跑（本单要求「走 npm 脚本时也绿」）。
 *
 * 探针选三条**没有别的闸保护**的写点：workspaces.json、runtime 通道（marks.json 另有 #233 闸，
 * 一并覆盖，验收要它的哈希不变）。反证：把 `assertNotTestProductionWrite` 的 throw 去掉，
 * ①② 的 FAIL 断言立刻变红。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(here);
const ROLES_URL = pathToFileURL(join(repoRoot, 'lib', 'session-roles.js')).href;
const WORKSPACES_URL = pathToFileURL(join(repoRoot, 'lib', 'studio-workspaces.js')).href;

const PROBE = `
import test from 'node:test';
const lib = await import(process.env.PROBE_MODULE);
test('probe writes a user-level ledger without DSH_COORDINATE_DIR', async () => {
  try {
    const kind = process.env.PROBE_KIND;
    if (kind === 'marks') lib.markChild('probe-236', { role: 'worker' });
    else if (kind === 'runtime') lib.appendUnmarkAdoption({ key: 'probe-236' });
    else await lib.authorizeWorkspace(process.env.PROBE_WS_DIR);
    console.log('WROTE');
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
];

const home = mkdtempSync(join(tmpdir(), 'cs-236-home-'));
const workspaceDir = mkdtempSync(join(tmpdir(), 'cs-236-ws-'));
const probeFile = join(mkdtempSync(join(tmpdir(), 'cs-236-probe-')), 'probe.test.mjs');
const productionDir = join(home, '.dsh', 'coordinate');
const productionMarks = join(productionDir, 'marks.json');
const sentinel = '{"w236":{"role":"worker"}}\n';
mkdirSync(productionDir, { recursive: true });
writeFileSync(productionMarks, sentinel, 'utf8');
writeFileSync(probeFile, PROBE, 'utf8');

process.on('exit', () => {
  for (const dir of [home, workspaceDir, dirname(probeFile)]) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清不掉不影响结论 */ }
  }
});

const sha = () => createHash('sha256').update(readFileSync(productionMarks)).digest('hex');

/** 子进程 env：HOME 指临时目录；四个注入变量默认清掉（`npm test` 会全局设前两个）。 */
function probeEnv(probe, extra = {}) {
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

function runProbe(probe, extra) {
  return spawnSync(process.execPath, ['--test', probeFile], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: probeEnv(probe, extra),
  });
}

for (const probe of PROBES) {
  test(`#236 裸 node --test（不设 DSH_COORDINATE_DIR）写 ${probe.kind} 被拒`, () => {
    const before = sha();
    const r = runProbe(probe);
    const out = `${r.stdout}\n${r.stderr}`;
    assert.notEqual(r.status, 0, `测试进程写「生产」必须失败：${out}`);
    assert.match(out, /CAUGHT:PRODUCTION_WRITE_REFUSED/, `错误码必须是既有语义：${out}`);
    assert.doesNotMatch(out, /WROTE/, `写操作不该执行到落盘：${out}`);
    assert.equal(sha(), before, '生产 marks.json 必须逐字节不变');
    assert.equal(existsSync(join(productionDir, 'workspaces.json')), false, '生产目录不该多出 workspaces.json');
    assert.equal(existsSync(join(productionDir, 'runtime')), false, '生产目录不该多出 runtime/');
  });

  test(`#236 显式 DSH_COORDINATE_DIR：${probe.kind} 写进临时目录`, (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'cs-236-temp-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const before = sha();
    const r = runProbe(probe, { DSH_COORDINATE_DIR: temp });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 0, `给了临时落点就该照常写：${out}`);
    assert.match(out, /WROTE/, `探针必须真写到临时目录：${out}`);
    assert.equal(sha(), before, '生产 marks.json 必须逐字节不变');
    const landed = probe.kind === 'runtime' ? join(temp, 'runtime') : join(temp, probe.kind === 'marks' ? 'marks.json' : 'workspaces.json');
    assert.equal(existsSync(landed), true, `落点必须在临时目录：${landed}`);
  });
}
