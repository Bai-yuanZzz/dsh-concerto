// #162 落盘失败默认告警：`warnDropped` 默认响（CS_MARKS_QUIET=1 才静音）、每 10 条汇总一次。
// #170 起这条契约只覆盖**可恢复**的路径：读失败（本文件用「marks.json 是目录」制造）、
// 「已提交但未校验」。持久写失败不再走 warnDropped，而是抛 `MARKS_PERSIST_FAILED`（见这里第 2 条）。
// 真实失败注入：在**本文件自己的**临时目录里建一个名叫 marks.json 的**目录** → 读写必然失败，
// 不打桩、不 mock。
//
// #246：这个夹具**不许**占用共享 `COORDINATE_DIR` 里的 `marks.json`。`--test-isolation=none`
// 下全仓共用一个进程、一份落盘根，在共享根上把 marks.json 建成目录，后面所有读它的用例都会
// `EISDIR`（主干 812/812 全红）。改成自己的目录，跑测试期间把落盘根挪过去，文件末尾还原。
import './helpers/coordinate-home.mjs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COORDINATE_DIR, childEnv } from './helpers/coordinate-home.mjs';
import { markChild, markOf, updateMarksFile } from '../lib/session-roles.js';

const SHARED_DIR = COORDINATE_DIR;
const POLLUTED_DIR = mkdtempSync(join(tmpdir(), 'cs-w162-polluted-'));
mkdirSync(join(POLLUTED_DIR, 'marks.json'), { recursive: true }); // 目录占位：一切读 marks.json 必然失败

/**
 * 本文件的用例都要求「落盘根上的 marks.json 是目录」。逐条进、逐条出地临时改 `DSH_COORDINATE_DIR`，
 * 不用 `beforeEach`/`after`：`--test-isolation=none` 下文件之间共享进程，hook 的边界并不是文件边界
 * （实测 `after` 晚于下一个文件的 `beforeEach` 才跑，污染会漏出去）。
 */
function withPollutedDir(fn) {
  process.env.DSH_COORDINATE_DIR = POLLUTED_DIR;
  try {
    return fn();
  } finally {
    if (SHARED_DIR) process.env.DSH_COORDINATE_DIR = SHARED_DIR;
    else delete process.env.DSH_COORDINATE_DIR;
  }
}

process.on('exit', () => {
  try { rmSync(POLLUTED_DIR, { recursive: true, force: true }); } catch { /* 清不掉不影响测试 */ }
});

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const MODULE_URL = pathToFileURL(join(repoRoot, 'lib', 'session-roles.js')).href;

function captureWarn(fn) {
  const lines = [];
  const real = console.warn;
  console.warn = (msg) => lines.push(String(msg));
  try { fn(); } finally { console.warn = real; }
  return lines;
}

test('#162 默认环境：读失败打一条含 marks.json 的告警（可恢复路径仍走 warnDropped）', () => withPollutedDir(() => {
  delete process.env.CS_MARKS_QUIET;
  delete process.env.CS_MARKS_DEBUG;
  const lines = captureWarn(() => markOf('w162-default'));
  const reg = lines.find((l) => /marks\.json.*失败/.test(l));
  assert.ok(reg, `默认环境必须告警，实际 ${lines.length} 条：${lines.join(' | ')}`);
  assert.match(reg, /读取/, `告警须含 what 文案：${reg}`);
  console.log('[#162 实际告警行]', lines.join(' | '));
}));

// #170：写失败不得吞成「告警后当成功」。本文件的夹具（marks.json 是目录）在 #167 的写路径
// `readMarksFileStrict()` 处就先抛 `MARKS_READ_FAILED` —— 到不了写阶段；`MARKS_PERSIST_FAILED`
// 契约由 test/marks-persist-failure.test.mjs（打桩 writeFileSync）覆盖。这里断言的是：
// ① 写层 `updateMarksFile` 必须**抛**（无论哪个码），绝不静默吞掉；
// ② #175 起 `markChild` 把同一失败收成结构化回执 —— 不抛，但码要原样交底，不许报成「已登记」。
test('#170 写路径读失败不吞错：写层抛 MARKS_READ_FAILED，markChild 回 incomplete 回执（MARKS_PERSIST_FAILED 见 persist-failure 用例）', () => withPollutedDir(() => {
  delete process.env.CS_MARKS_QUIET;
  assert.throws(
    () => updateMarksFile((all) => all),
    (error) => {
      assert.equal(error?.code, 'MARKS_READ_FAILED', `必须抛读失败，拿到「${error?.code ?? error?.message}」`);
      return true;
    },
  );
  let receipt;
  assert.doesNotThrow(() => { receipt = markChild('w162-write', { role: 'worker', label: 'issue:162' }); });
  assert.equal(receipt?.registration, 'incomplete');
  assert.equal(receipt?.registrationError, 'MARKS_READ_FAILED');
}));

// 计数表是进程级、只增不删：汇总计数会被本文件前面的用例推着走，所以这条放到**自己的子进程**里跑，
// 11 次真实读失败 → 第 1 次与第 11 次各打一行，中间 9 次静默。
test('#162 同类失败每 10 条汇总一次（真实读失败，独立进程）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-w162-agg-'));
  try {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { mkdirSync } from 'node:fs';
      import { join } from 'node:path';
      mkdirSync(join(process.env.CS_AGG_DIR, 'marks.json'), { recursive: true });
      const roles = await import(process.env.CS_ROLES_MODULE);
      const lines = [];
      const real = console.warn;
      console.warn = (m) => lines.push(String(m));
      for (let i = 0; i < 11; i += 1) roles.markOf('agg-' + i);
      console.warn = real;
      console.log(JSON.stringify(lines));
    `], {
      encoding: 'utf8',
      env: childEnv({ DSH_COORDINATE_DIR: dir, CS_AGG_DIR: dir, CS_ROLES_MODULE: MODULE_URL, CS_MARKS_QUIET: '' }),
    });
    assert.equal(child.status, 0, `子进程要跑成功：${child.stderr}`);
    const lines = JSON.parse(child.stdout.trim().split('\n').pop());
    assert.equal(lines.length, 2, `第 1 次与第 11 次各打一行，实际 ${lines.length}：${lines.join(' | ')}`);
    assert.doesNotMatch(lines[0], /已累计/, '第一次是原始告警');
    assert.match(lines[1], /已累计 11 条/, `第 11 次要汇总：${lines[1]}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#162 CS_MARKS_QUIET=1：一条都不打', () => withPollutedDir(() => {
  process.env.CS_MARKS_QUIET = '1';
  try {
    const lines = captureWarn(() => markOf('w162-quiet'));
    assert.deepEqual(lines, [], `QUIET=1 必须静音，实际：${lines.join(' | ')}`);
  } finally {
    delete process.env.CS_MARKS_QUIET;
  }
}));
