/**
 * #233 哈希闸：证明「测试写不到生产台账」是机制，而不是跑完再人工备份恢复。
 *
 * 本用例不读也不写真实 `~/.dsh`：把 `HOME`/`USERPROFILE` 指到临时目录，
 * 「生产路径」就变成 `<tmpHome>/.dsh/coordinate/marks.json`。
 *
 * 两条判据：
 *   ① 反证（门是活的）：没有 helper 注入时，普通 `markChild` 真的会落进「生产」文件
 *      → 哈希比对看得见变化。判据要是永远绿，它就没在守任何东西。
 *   ② 隔离（门守住了）：一个真会写 marks 的测试文件照常跑完（**不带** npm 脚本里的
 *      `--import` preload），「生产」文件逐字节不变 —— 隔离来自每个测试文件自己首行
 *      import helper，而不是跑法运气。
 *   ③ 重定位宿主（`DSH_HOME`）也是生产：解析跟着 `DSH_HOME` 走之后，硬闸必须把
 *      `<DSH_HOME>/coordinate` 一并当真实台账，否则 `clearMarks()` 在重定位宿主上能真抹表。
 *      只认 `~/.dsh/coordinate` 的旧判据在这条上会绿着放行。
 *
 * 注意诚实边界：真实 `~/.dsh/coordinate/marks.json` 不在这里比对 —— DSH 宿主派单/结算
 * 也会写它（#233 排查时观察到的哈希变化就是宿主登记，不是 npm test），拿它当闸会随机变红。
 * 这里测的是「同一套解析在测试上下文里指向哪」，那才是能被测试守住的机制。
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
const MODULE_URL = pathToFileURL(join(repoRoot, 'lib', 'session-roles.js')).href;

const home = mkdtempSync(join(tmpdir(), 'cs-prod-gate-'));
const productionDir = join(home, '.dsh', 'coordinate');
const productionFile = join(productionDir, 'marks.json');
mkdirSync(productionDir, { recursive: true });
writeFileSync(productionFile, '{"w233":{"role":"worker"}}\n', 'utf8');

process.on('exit', () => {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* 清不掉不影响结论 */ }
});

const sha = () => createHash('sha256').update(readFileSync(productionFile)).digest('hex');

/** 子进程 env：HOME 指临时目录，四个测试注入变量默认清掉（调用方要就给）。 */
function childEnv(extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, CS_MARKS_MODULE: MODULE_URL, ...extra };
  for (const key of ['DSH_COORDINATE_DIR', 'DSH_TEST_GUARD', 'NODE_TEST_CONTEXT', 'DSH_HOME']) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

test('#233 反证：没有 helper 注入时，登记真的写进「生产」文件（哈希闸看得见）', () => {
  const before = sha();
  const probe = `
    const roles = await import(process.env.CS_MARKS_MODULE);
    roles.markChild('gate-probe', { role: 'worker', label: 'issue:233' });
    console.log(roles.coordinateHome());
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: childEnv(),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(resolve(r.stdout.trim()), resolve(productionDir), '未注入时解析到的就是「生产」目录');
  assert.notEqual(sha(), before, '没有注入就必然写生产：哈希必须变（不变说明闸量错了东西）');
});

test('#233 隔离：带 helper 的测试文件照常跑完，「生产」文件逐字节不变', () => {
  const before = sha();
  const r = spawnSync(process.execPath, ['--test', 'test/marks-settlement.test.mjs'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: childEnv(),
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(sha(), before, '测试进程不得改「生产」marks.json（helper 首行 import 就是那道隔离）');
});

test('#233 重定位宿主：`DSH_HOME` 下的 coordinate 也是生产，两个硬闸都得拒', () => {
  const relocated = mkdtempSync(join(tmpdir(), 'cs-prod-reloc-'));
  const relocatedMarks = join(relocated, 'coordinate', 'marks.json');
  try {
    const probe = (body) => `
      const roles = await import(process.env.CS_MARKS_MODULE);
      try { ${body} console.log('ALLOWED'); }
      catch (e) { console.log(e.code ?? e.message); }
    `;
    const run = (body, extra) => spawnSync(process.execPath, ['--input-type=module', '-e', probe(body)], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: childEnv({ DSH_HOME: relocated, ...extra }),
    });

    const clear = run('roles.clearMarks();');
    assert.equal(clear.status, 0, clear.stderr);
    assert.equal(clear.stdout.trim(), 'PRODUCTION_WRITE_REFUSED', `clearMarks 必须拒抹重定位后的真实台账：${clear.stdout}`);

    const write = run('roles.markChild(\'reloc-probe\', { role: \'worker\' });', { DSH_TEST_GUARD: '1' });
    assert.equal(write.status, 0, write.stderr);
    assert.equal(write.stdout.trim(), 'PRODUCTION_WRITE_REFUSED', `测试上下文必须拒写重定位后的真实台账：${write.stdout}`);

    assert.equal(existsSync(relocatedMarks), false, '两次都该在落盘前就拒掉，盘上不该出现文件');
  } finally {
    rmSync(relocated, { recursive: true, force: true });
  }
});
