// #170 落盘失败不再「告警后当成功」：未提交类失败重试一次，仍失败抛 MARKS_PERSIST_FAILED；
// 「已提交但没确认」（rename 成功、读回抛错）按成功返回，但交底 `{ persisted: true, verified: false }`。
//
// 注入方式：临时目录里是真文件，只在 fs 层面让 tmp 写 / 读回按需失败（与 #158/#159 同一种替身），
// 盘上看到的永远是真实内容 —— 断言的「盘上有没有这条键」不是桩说了算。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 落盘目录指向本进程独占的临时目录
import fs, { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';
import { clearMarks, markChild, markOf, updateMarksFile } from '../lib/session-roles.js';

const MARKS_FILE = join(COORDINATE_DIR, 'marks.json');
const onDisk = () => JSON.parse(readFileSync(MARKS_FILE, 'utf8'));

function enospc() {
  const error = new Error('ENOSPC: no space left on device, write');
  error.code = 'ENOSPC';
  return error;
}

test('#170 ① 首次落盘瞬时失败 → 重试一次成功，键真的在盘上', () => {
  clearMarks();
  const realWrite = fs.writeFileSync;
  let writes = 0;
  try {
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).endsWith('.tmp')) {
        writes += 1;
        if (writes === 1) throw enospc();   // 只摔第一次：满载下的瞬时伪失败
      }
      return realWrite(p, ...rest);
    };
    assert.doesNotThrow(() => markChild('retry-ok', { role: 'worker', label: 'issue:170' }));
  } finally {
    fs.writeFileSync = realWrite;
  }
  assert.equal(writes, 2, `重试必须真的发生（2 次尝试），实际 ${writes} 次`);
  assert.ok(onDisk()['retry-ok'], '重试成功后键必须在盘上，不能只活在内存');
});

test('#170 ③ 已提交但读回没确认 → 返回 persisted:true,verified:false，盘上是新内容', () => {
  clearMarks();
  markChild('base', { role: 'worker', label: 'issue:170' });
  const realRead = fs.readFileSync;
  const realRename = fs.renameSync;
  let renamed = false;
  let meta;
  const warns = [];
  const realWarn = console.warn;
  try {
    fs.renameSync = (from, to, ...rest) => {
      realRename(from, to, ...rest);
      if (String(to) === MARKS_FILE) renamed = true;
    };
    // rename 之后读回自己抛错（Win32 上 EPERM/EBUSY 常态）：盘上已是本次字节，只是没法确认。
    fs.readFileSync = (p, ...rest) => {
      if (renamed && String(p) === MARKS_FILE) {
        const error = new Error('EPERM: operation not permitted, open');
        error.code = 'EPERM';
        throw error;
      }
      return realRead(p, ...rest);
    };
    console.warn = (msg) => warns.push(String(msg));
    meta = updateMarksFile((all) => ({ ...all, unverified: { role: 'worker', at: new Date().toISOString() } }));
    // #246：`warnDropped` 的去重表是模块级的，键 = `what|错误码`，这里是「写盘未校验|FS_WRITE_FAILED」
    // （包装后的码，各用例共用同一个键）。`--test-isolation=none` 下别的用例可能已把它推到第 2..10 条，
    // 那一条就被汇总掉、`warns` 抓不到。去重规则是「第 1 条 + 之后每 10 条」，所以再补 9 次同类失败：
    // 无论起点是几，这 10 次里必有一次落到 `(n-1)%10===0` 上。
    for (let i = 0; i < 9; i += 1) {
      renamed = false;   // 让每次重新走一遍「提交 → 读回抛错」
      updateMarksFile((all) => ({ ...all, [`unverified-${i}`]: { role: 'worker', at: new Date().toISOString() } }));
    }
  } finally {
    fs.readFileSync = realRead;
    fs.renameSync = realRename;
    console.warn = realWarn;
  }
  assert.equal(meta?.persisted, true, 'rename 已成功 = 盘上就是本次字节，调用方不能被误导成「没写」');
  assert.equal(meta?.verified, false, '读回没确认必须如实交底，不许冒充 verified');
  assert.ok(onDisk().unverified, '盘上确实是新内容');
  assert.ok(warns.some((line) => /写盘未校验失败/.test(line)), `未校验要留一条告警：${warns.join(' | ')}`);
});

test('#193 已提交未校验：markChild 回执带 persisted:true / verified:false（不在库边界蒸发，也不冒充 incomplete）', () => {
  clearMarks();
  const realRead = fs.readFileSync;
  const realRename = fs.renameSync;
  const realWarn = console.warn;
  let armed = false;
  let receipt;
  try {
    fs.renameSync = (from, to, ...rest) => {
      const done = realRename(from, to, ...rest);
      if (String(to) === MARKS_FILE) armed = true;   // 提交点已过：盘上就是本次字节
      return done;
    };
    // 只让 rename 之后的那一次读回失败（Win32 EPERM 常态）；其余读盘照常。
    fs.readFileSync = (p, ...rest) => {
      if (armed && String(p) === MARKS_FILE) {
        armed = false;
        const error = new Error('EPERM: operation not permitted, open');
        error.code = 'EPERM';
        throw error;
      }
      return realRead(p, ...rest);
    };
    console.warn = () => {};
    receipt = markChild('unverified-writer', { role: 'worker', label: 'issue:193' });
  } finally {
    fs.readFileSync = realRead;
    fs.renameSync = realRename;
    console.warn = realWarn;
  }
  assert.equal(receipt?.persisted, true, 'rename 已成功 = 盘上是本次字节，别报成没写');
  assert.equal(receipt?.verified, false, '读回没确认必须带出库边界（#193）');
  assert.equal(receipt?.registration, undefined, '已写入 ≠ 没落盘：不许报成 incomplete');
  assert.equal(receipt?.role, 'worker', '新增字段不许挤掉原有字段');
  assert.ok(onDisk()['unverified-writer'], '盘上确实是本次字节');
});

test('#170 未提交类失败两次 → 写层抛 MARKS_PERSIST_FAILED，markChild 回 incomplete 回执，盘上留的是上一次的内容', () => {
  clearMarks();
  markChild('keep', { role: 'worker', label: 'issue:170' });
  const before = readFileSync(MARKS_FILE, 'utf8');
  const realWrite = fs.writeFileSync;
  try {
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).endsWith('.tmp')) throw enospc();
      return realWrite(p, ...rest);
    };
    // 写层（唯一落盘出口）必须抛 —— 落盘失败不许被当成写成功（#170）。
    let error;
    try { updateMarksFile((all) => all); } catch (e) { error = e; }
    assert.equal(error?.code, 'MARKS_PERSIST_FAILED');
    assert.match(String(error?.message), /ENOSPC/, '原始 errno 要留在文案里（writeFileAtomic 收在 reason）');
    // 同一失败经 markChild 转结构化回执（#175）：不抛，但必须显式标明「登记未落」。
    let receipt;
    assert.doesNotThrow(() => { receipt = markChild('lost', { role: 'worker', label: 'issue:170' }); });
    assert.equal(receipt?.registration, 'incomplete');
    assert.equal(receipt?.registrationError, 'MARKS_PERSIST_FAILED');
  } finally {
    fs.writeFileSync = realWrite;
  }
  assert.equal(readFileSync(MARKS_FILE, 'utf8'), before, '两次都失败 → 盘上不许变，也不许出现半截');
  assert.ok(markOf('keep'), '旧键还在');
});
