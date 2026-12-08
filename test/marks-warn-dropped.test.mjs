// #162 落盘失败默认告警：`warnDropped` 默认响（CS_MARKS_QUIET=1 才静音）、每 10 条汇总一次。
// #170 起这条契约只覆盖**可恢复**的路径：读失败（本文件用「marks.json 是目录」制造）、
// 「已提交但未校验」。持久写失败不再走 warnDropped，而是抛 `MARKS_PERSIST_FAILED`（见这里第 2 条）。
// 真实失败注入：在 DSH_COORDINATE_DIR 里建一个名叫 marks.json 的**目录** → 读写必然失败，
// 不打桩、不 mock。
import './helpers/coordinate-home.mjs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';
import { markChild, markOf } from '../lib/session-roles.js';

const MARKS_PATH = join(COORDINATE_DIR, 'marks.json');
mkdirSync(MARKS_PATH, { recursive: true }); // 目录占位：一切读写 marks.json 必然失败

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const MODULE_URL = pathToFileURL(join(repoRoot, 'lib', 'session-roles.js')).href;

function captureWarn(fn) {
  const lines = [];
  const real = console.warn;
  console.warn = (msg) => lines.push(String(msg));
  try { fn(); } finally { console.warn = real; }
  return lines;
}

test('#162 默认环境：读失败打一条含 marks.json 的告警（可恢复路径仍走 warnDropped）', () => {
  delete process.env.CS_MARKS_QUIET;
  delete process.env.CS_MARKS_DEBUG;
  const lines = captureWarn(() => markOf('w162-default'));
  const reg = lines.find((l) => /marks\.json.*失败/.test(l));
  assert.ok(reg, `默认环境必须告警，实际 ${lines.length} 条：${lines.join(' | ')}`);
  assert.match(reg, /读取/, `告警须含 what 文案：${reg}`);
  console.log('[#162 实际告警行]', lines.join(' | '));
});

// #170：持久写失败的旧行为是「打一条告警、返回成功」—— 键只活在内存，下次整表写把它覆盖掉。
// 现在必须抛到工具层，让 `code_op set childId` 这类回执明说「登记没落盘」。
test('#170 持久写失败不再只告警：markChild 抛 MARKS_PERSIST_FAILED', () => {
  delete process.env.CS_MARKS_QUIET;
  assert.throws(
    () => markChild('w162-write', { role: 'worker', label: 'issue:162' }),
    (error) => {
      assert.equal(error?.code, 'MARKS_PERSIST_FAILED', `必须抛持久失败，拿到「${error?.code ?? error?.message}」`);
      return true;
    },
  );
});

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
      env: { ...process.env, DSH_COORDINATE_DIR: dir, CS_AGG_DIR: dir, CS_ROLES_MODULE: MODULE_URL, CS_MARKS_QUIET: '' },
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

test('#162 CS_MARKS_QUIET=1：一条都不打', () => {
  process.env.CS_MARKS_QUIET = '1';
  try {
    const lines = captureWarn(() => markOf('w162-quiet'));
    assert.deepEqual(lines, [], `QUIET=1 必须静音，实际：${lines.join(' | ')}`);
  } finally {
    delete process.env.CS_MARKS_QUIET;
  }
});
