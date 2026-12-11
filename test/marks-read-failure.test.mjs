// #167：marks.json 读失败被当成空表 → 整表覆盖，静默毁掉别人的登记。
//
// 根源：`readMarksFile()` 把「读不到」与「确实是空表」都返回 `{}`，于是写路径的 CAS 复核的是
// 一张假基准，并且复核通过 → 落盘写的是 `{...本次改动}`，别人的键全没了（退出码 0，只有一条 warn）。
// 修法：写路径改走 `readMarksFileStrict()`（ENOENT → `{}`，其它失败抛 `MARKS_READ_FAILED`），
// 只读泥径保持宽松。
//
// #171：解析失败时**不再「留档后按空表继续写」** —— 复制一份 `.bad-<ts>` 当证据、原文件留在原位，
// 然后直接抛，本次写整笔中止。改名留档会把活表变成「不存在」，下一条写读到 ENOENT 就当合法空表。
//
// 用例全部用真实文件，不打桩 fs。
import './helpers/coordinate-home.mjs'; // 必须第一行：落盘目录指向本进程独占的临时目录
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';
import { clearMarks, markChild, markOf, unmarkChild, updateMarksFile } from '../lib/session-roles.js';

const MARKS_FILE = join(COORDINATE_DIR, 'marks.json');

const HALF = '{"w145":{"role":"worker","label":"issue:145"},"w146":{"role":"worker"';

function badFiles() {
  return readdirSync(COORDINATE_DIR).filter((name) => name.startsWith('marks.json.bad-'));
}

beforeEach(() => {
  // 先删文件再 clearMarks：clearMarks 自己会严格读一遍盘，上一个用例留下的坏文件
  // 会在这一步被留档，把「本次用例留档了几个」搅混。
  rmSync(MARKS_FILE, { force: true });
  clearMarks();   // 干净的 `{}`
  for (const name of badFiles()) rmSync(join(COORDINATE_DIR, name), { force: true });
});

test('ENOENT（真空表）→ 正常首写，不抛', () => {
  rmSync(MARKS_FILE, { force: true });   // beforeEach 的 clearMarks 会写一个 `{}`，这里要真空表
  assert.equal(existsSync(MARKS_FILE), false);
  markChild('fresh-enoent', { role: 'worker', label: 'issue:1' });
  const onDisk = JSON.parse(readFileSync(MARKS_FILE, 'utf8'));
  assert.deepEqual(Object.keys(onDisk), ['fresh-enoent']);
  assert.equal(badFiles().length, 0);
});

// 这条排在写路径用例前面：warnDropped 按 (what, code) 去重，宽松路径的第一次告警得由它打出来。
test('只读查询遇坏文件：不抛、返回 undefined、有 warn（宽松路径不变）', () => {
  writeFileSync(MARKS_FILE, HALF, 'utf8');
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(' ')); };
  let mark;
  try {
    mark = markOf('w145');   // 冷恢复 → loadMark → readMarksFile（宽松）
  } finally {
    console.warn = realWarn;
  }
  assert.equal(mark, undefined);
  assert.equal(warns.length, 1, `应有一条 warn，实际：${JSON.stringify(warns)}`);
  assert.match(warns[0], /marks\.json 读取失败/);
  // 宽松路径不许动盘：坏文件原样还在（改名是写路径的副作用）
  assert.equal(readFileSync(MARKS_FILE, 'utf8'), HALF);
  assert.equal(badFiles().length, 0);
});

// #171：旧用例在这里断言「留档后只剩新键」—— 那正是把症状写成了预期。现在三件事一起判：
// ① 写路径抛 MARKS_READ_FAILED；② 活表逐字节未变（珍贵条目还在）；③ 归档存在且含原内容。
test('写路径遇半截 JSON：留档 + 抛 MARKS_READ_FAILED，活表原样不动', () => {
  writeFileSync(MARKS_FILE, HALF, 'utf8');
  assert.throws(
    () => updateMarksFile((all) => ({ ...all, 'fresh-1': { role: 'worker', at: new Date().toISOString() } })),
    (error) => {
      assert.equal(error?.code, 'MARKS_READ_FAILED', `必须抛读失败，拿到「${error?.code ?? error?.message}」`);
      return true;
    },
  );

  // ① 活表里的珍贵条目没被挪走、也没被覆盖成只含新键
  assert.equal(readFileSync(MARKS_FILE, 'utf8'), HALF, '原 marks.json 必须逐字节未变');
  // ② 归档文件存在且与坏文件逐字相等
  const archived = badFiles();
  assert.equal(archived.length, 1, `应留档一个 .bad-<ts>，实际：${JSON.stringify(readdirSync(COORDINATE_DIR))}`);
  assert.equal(readFileSync(join(COORDINATE_DIR, archived[0]), 'utf8'), HALF);
  assert.match(readFileSync(join(COORDINATE_DIR, archived[0]), 'utf8'), /w145/);
});

test('留档后下一次写也不许成功：坏文件没被修好，谁也不许当它不存在', () => {
  writeFileSync(MARKS_FILE, HALF, 'utf8');
  for (let i = 0; i < 2; i += 1) {
    assert.throws(
      () => updateMarksFile((all) => all),
      (error) => error.code === 'MARKS_READ_FAILED',
      `第 ${i + 1} 次写也必须失败`,
    );
  }
  assert.equal(readFileSync(MARKS_FILE, 'utf8'), HALF, '两次写都不许改活表');
  assert.equal(badFiles().length, 1, '同一份坏内容只留一份档，不每写一次复制一份');
});

test('markChild 遇坏表：不抛（会话已建），回 incomplete 回执且码是 MARKS_READ_FAILED', () => {
  writeFileSync(MARKS_FILE, HALF, 'utf8');
  let receipt;
  assert.doesNotThrow(() => { receipt = markChild('fresh-1', { role: 'worker', label: 'issue:999' }); });
  assert.equal(receipt?.registration, 'incomplete');
  assert.equal(receipt?.registrationError, 'MARKS_READ_FAILED');
  assert.equal(readFileSync(MARKS_FILE, 'utf8'), HALF, '登记没落盘，活表也不许被改写');
});

test('unmarkChild 遇坏表 + 快表为空：抛 MARKS_READ_FAILED，不谎报「无可抹」', () => {
  writeFileSync(MARKS_FILE, HALF, 'utf8');
  assert.throws(
    () => unmarkChild('not-in-memory', { issue: '145' }),
    (error) => error.code === 'MARKS_READ_FAILED',
  );
  assert.equal(readFileSync(MARKS_FILE, 'utf8'), HALF);
});

test('读失败且不是解析错误（marks.json 是目录）→ 抛 MARKS_READ_FAILED，不落盘', () => {
  // #246：目录夹具只在自己的临时落盘根里造，不许占共享 `COORDINATE_DIR` 的 `marks.json`
  // （`--test-isolation=none` 下全仓共用一个根，占了它后面所有用例都 EISDIR）。
  const sharedDir = process.env.DSH_COORDINATE_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'cs-w167-marks-dir-'));
  const marksAsDir = join(dir, 'marks.json');
  mkdirSync(marksAsDir);   // readFileSync → EISDIR，不是 SyntaxError，也不是 ENOENT
  process.env.DSH_COORDINATE_DIR = dir;
  try {
    assert.throws(
      () => updateMarksFile((all) => ({ ...all, 'x-1': { role: 'worker', at: new Date().toISOString() } })),
      (error) => error.code === 'MARKS_READ_FAILED',
    );
    // 没落盘：marks.json 仍是那个目录，没有被换成一个只含 x-1 的文件
    assert.equal(readdirSync(marksAsDir).length, 0);
    // 也没被改名留档（改名只对解析失败做）
    assert.equal(readdirSync(dir).filter((name) => name.startsWith('marks.json.bad-')).length, 0);
  } finally {
    process.env.DSH_COORDINATE_DIR = sharedDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
