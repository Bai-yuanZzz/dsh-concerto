// #179：读回「没确认」是两件不同的事，不许压成一个码。
//
//   字节不等（盘上是别人的字节）  → MARKS_WRITE_CONFLICT：并发写，重放会再撞；
//   读回自己抛错（rename 已成功）  → MARKS_CONFIRM_UNKNOWN：盘上大概率就是本次字节，
//                                  **别重放写口**，读一次盘复核。Win32 上 EPERM/EBUSY 是常态，
//                                   压进冲突码等于把常态误报成「改动被人覆盖了」。
//   未提交的写失败（write/rename）  → 重试一次，仍败才是 MARKS_PERSIST_FAILED。
//
// 用替身注入 `fs.readFileSync`/`fs.writeFileSync`，不依赖真实 Win32 抢占；
// 判据是结构化标记（readbackMismatch / committed），不是 errno 文本。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 落盘目录指向本进程独占的临时目录
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';

import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';

const { clearMarks, confirmUnknownNote, incompleteRegistrationNote, markChild, markOf } = await import('../lib/session-roles.js');
const { updateMarksFile } = await import('../lib/session-roles.js');

const MARKS_FILE = join(COORDINATE_DIR, 'marks.json');
const real = { renameSync: fs.renameSync, readFileSync: fs.readFileSync, writeFileSync: fs.writeFileSync };

beforeEach(() => { clearMarks(); });
afterEach(() => { Object.assign(fs, real); });

/** 「提交点之后读回会出事」的替身：`mode='mismatch'` 返回别人的字节，`'throw'` 抛 EPERM。 */
function fakeReadback(mode) {
  let committed = false;
  fs.renameSync = (from, to) => {
    real.renameSync(from, to);
    if (to === MARKS_FILE) committed = true;
  };
  fs.readFileSync = (path, ...rest) => {
    if (committed && path === MARKS_FILE) {
      if (mode === 'mismatch') return '{"someone-else":{"role":"worker"}}';
      const error = new Error('EPERM: operation not permitted, open marks.json');
      error.code = 'EPERM';
      throw error;
    }
    return real.readFileSync(path, ...rest);
  };
  return () => { committed = false; };   // 一次写完之后复位：同一用例里要再写一次时用
}

const writeMine = (all) => ({ ...all, mine: { role: 'worker', at: new Date().toISOString() } });

test('#179 读回字节不等 → MARKS_WRITE_CONFLICT（真并发写；删掉 readbackMismatch 这条会红）', () => {
  fakeReadback('mismatch');
  assert.throws(() => updateMarksFile(writeMine), (error) => {
    assert.equal(error.code, 'MARKS_WRITE_CONFLICT');
    assert.equal(error.readbackMismatch, true);
    return true;
  });
});

test('#179 读回自己抛错（已提交）→ MARKS_CONFIRM_UNKNOWN，且不许说成「重放可纠正」', () => {
  fakeReadback('throw');
  assert.throws(() => updateMarksFile(writeMine), (error) => {
    assert.equal(error.code, 'MARKS_CONFIRM_UNKNOWN');
    assert.notEqual(error.code, 'MARKS_WRITE_CONFLICT');   // 这就是本单的核心：不许再误报成冲突
    assert.equal(error.committed, true);
    assert.match(error.message, /不要重放/);
    assert.doesNotMatch(error.message, /重跑写口可纠正/);
    return true;
  });
});

test('#179 markChild：提交未确认 → registration:"unconfirmed"，进程内完整登记不动', () => {
  fakeReadback('throw');
  const receipt = markChild('child-179-unconfirmed', { role: 'worker', issue: '179' });
  assert.equal(receipt.registration, 'unconfirmed');
  assert.equal(receipt.registrationError, 'MARKS_CONFIRM_UNKNOWN');
  // 两个文案必须互斥：说成「未落盘」会让人换新 childId 重登记，等于把这次好登记作废。
  assert.match(confirmUnknownNote(receipt), /复核/);
  assert.equal(incompleteRegistrationNote(receipt), '');
  assert.notEqual(markOf('child-179-unconfirmed')?.registration, 'incomplete');
});

test('#179 未提交的写失败 → 重试一次 → 仍败才 MARKS_PERSIST_FAILED', () => {
  let writes = 0;
  fs.writeFileSync = (path, ...rest) => {
    if (String(path).endsWith('.tmp')) {
      writes += 1;
      const error = new Error('ENOSPC: no space left on device');
      error.code = 'ENOSPC';
      throw error;
    }
    return real.writeFileSync(path, ...rest);
  };
  assert.throws(() => updateMarksFile(writeMine), (error) => {
    assert.equal(error.code, 'MARKS_PERSIST_FAILED');
    assert.equal(error.committed, undefined);   // 未提交 = 不沾「已提交」标记
    return true;
  });
  assert.equal(writes, 2);   // 设计 §5：重试一次
});
