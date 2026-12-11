// #179（二审后口径）：读回「没确认」是两件不同的事，不许压成一个判据。
//
//   读回字节不等（盘上是别人的字节）  → MARKS_WRITE_CONFLICT：真并发写，重放会再撞；
//   读回自己抛错（rename 已成功）      → 软成功 `{persisted:true, verified:false}`：盘上大概率就是本次字节，
//                                       **别重放写口**，上游用 `registrationCaveat` 折成 `unverified` 回执。
//                                       Win32 上 EPERM/EBUSY 是常态，压进冲突码等于把常态误报成「改动被人覆盖了」。
//   未提交的写失败（write/rename）      → 重试一次，仍败才是 MARKS_PERSIST_FAILED。
//
// 用替身注入 `fs.readFileSync`/`fs.writeFileSync`，不依赖真实 Win32 抢占；
// 判据是结构化标记（readbackMismatch / committed），不是 errno 文本。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 落盘目录指向本进程独占的临时目录
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';

import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';

const { clearMarks, incompleteRegistrationNote, markChild, markOf, registrationCaveat, updateMarksFile } =
  await import('../lib/session-roles.js');
const { writeFileAtomic } = await import('../lib/fs-lock.js');

const MARKS_FILE = join(COORDINATE_DIR, 'marks.json');
const real = { renameSync: fs.renameSync, readFileSync: fs.readFileSync, writeFileSync: fs.writeFileSync };

beforeEach(() => { clearMarks(); });
afterEach(() => { Object.assign(fs, real); });

/** 「提交点之后读回会出事」的替身：`mode='mismatch'` 返回别人的字节，`'throw'` 抛 EPERM。 */
function fakeReadback(mode, target = MARKS_FILE) {
  let committed = false;
  fs.renameSync = (from, to) => {
    real.renameSync(from, to);
    if (to === target) committed = true;
  };
  fs.readFileSync = (path, ...rest) => {
    if (committed && path === target) {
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

test('#179 读回自己抛错（已提交）→ 软成功 verified:false，既不抛也不许说成冲突', () => {
  fakeReadback('throw');
  const write = updateMarksFile(writeMine);
  assert.equal(write.persisted, true);
  assert.equal(write.verified, false);
  // 只有一套「已提交未复核」语义：不新造错误码，走 main 已有的 {persisted, verified}。
  assert.equal(write.code, undefined);
});

test('#179 writeFileAtomic 读回抛错 → error.committed=true（删 failed.committed = true 这行会红）', () => {
  // 直调契约：marks 侧分诊读的是 verifyFailed，committed 没有任何生产消费者，只靠这条断言钉住。
  const target = join(COORDINATE_DIR, 'atomic-probe.json');
  fakeReadback('throw', target);
  assert.throws(() => writeFileAtomic(target, '{"mine":true}'), (error) => {
    assert.equal(error.verifyFailed, true);       // 已提交但没复核
    assert.equal(error.committed, true);          // 提交点（rename）确实过了
    assert.equal(error.readbackMismatch, undefined); // 不是「盘上是别人的字节」
    return true;
  });
});

test('#179 markChild：已提交未复核 → registrationCaveat 折成 unverified，进程内完整登记不动', () => {
  fakeReadback('throw');
  const receipt = markChild('child-179-unverified', { role: 'worker', issue: '179' });
  assert.equal(receipt.verified, false);
  const caveat = registrationCaveat(receipt);
  assert.equal(caveat.registration, 'unverified');
  // 两个文案必须互斥：说成「未落盘」会让人换新 childId 重登记，等于把这次好登记作废。
  assert.match(caveat.note, /别重放/);
  assert.doesNotMatch(caveat.note, /换新 childId 重登记/);
  assert.equal(incompleteRegistrationNote(receipt), '');
  assert.notEqual(markOf('child-179-unverified')?.registration, 'incomplete');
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
