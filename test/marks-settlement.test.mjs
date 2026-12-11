// #175：会话键的「已结算」墓碑、登记失败可见化、写口重试、批量抹除。
//
// 焦点是**进程外**的东西：墓碑落成 JSONL（kill 不带走、不同步进程也能读到）、
// 最小登记气泡（marks.json 写不动时仍能说出「这个键是孤儿」）、写盘重试。
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';

const {
  appendSettledTombstone, clearMarks, incompleteRegistrationPath, isTombstoned,
  markChild, markOf, readIncompleteRegistrations, readTombstones, settledTombstonePath,
  updateMarksFile,
} = await import('../lib/session-roles.js');

const MARKS_FILE = `${COORDINATE_DIR}/marks.json`;

beforeEach(() => {
  clearMarks();
  rmSync(settledTombstonePath(), { force: true });
  rmSync(incompleteRegistrationPath(), { force: true });
});

function writeTombstoneFile(lines) {
  fs.writeFileSync(settledTombstonePath(), lines.join('\n') + '\n', 'utf8');
}

test('墓碑落成文件：新进程（内存已清）读到它，markOf 没收、复用被拒 MARK_NAME_TAKEN', () => {
  appendSettledTombstone('agent-settled', { issue: '175' });
  assert.ok(existsSync(settledTombstonePath()), '墓碑必须落在进程外的 JSONL 上');

  clearMarks(); // 模拟一次 kill：内存没了，盘上的墓碑还在
  assert.equal(markOf('agent-settled'), undefined, '墓碑里的键在读取侧就是「没有」');

  let error;
  try { markChild('agent-settled', { role: 'worker', label: 'issue:176', worktree: '/w/176' }); } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_NAME_TAKEN');
  assert.match(error.message, /settled 墓碑/);
  assert.equal(isTombstoned('agent-settled'), true);
});

test('写墓碑不清内存：appendSettledTombstone 立刻影响 markOf（读的是盘，不是内存）', () => {
  markChild('agent-flip', { role: 'worker', label: 'issue:1' });
  assert.ok(markOf('agent-flip'));
  appendSettledTombstone('agent-flip', { issue: '1' });
  assert.equal(markOf('agent-flip'), undefined, '墓碑一落，读取侧就不能再给回登记');
});

test('坏行/半截行不抛，也不吞掉后面的好行', () => {
  writeTombstoneFile([
    '{"childId":"good-1","settled":true,"issue":"1"}',
    '{"childId":"trunc', // 半截行
    'not json at all',
    '{"childId":"good-2","settled":true,"issue":"2"}',
  ]);
  assert.equal(isTombstoned('good-1'), true);
  assert.equal(isTombstoned('good-2'), true, '后面的好行必须还能读到');
  assert.equal(isTombstoned('trunc'), false);
});

test('写盘第一次失败、第二次成功 → 重试兜住，登记真的落盘（不是只读回执说成功）', () => {
  const realWrite = fs.writeFileSync;
  let writes = 0;
  try {
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).endsWith('.tmp')) {
        writes += 1;
        if (writes === 1) {
          const error = new Error('EPERM: operation not permitted, rename');
          error.code = 'EPERM';
          throw error;
        }
      }
      return realWrite(p, ...rest);
    };
    const receipt = markChild('retry-ok', { role: 'worker', label: 'issue:1' });
    assert.equal(receipt?.registration, undefined, '重试成功就不该报 incomplete');
  } finally {
    fs.writeFileSync = realWrite;
  }
  assert.equal(writes, 2, '写盘应当重试一次');
  const onDisk = JSON.parse(readFileSync(MARKS_FILE, 'utf8'));
  assert.ok(onDisk['retry-ok'], '回执说成功，盘上就必须真有');
});

test('登记失败的回执带最小登记气泡：childId + 失败码，别只留一行日志', () => {
  const realWrite = fs.writeFileSync;
  try {
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).endsWith('.tmp')) {
        const error = new Error('ENOSPC: no space left on device, write');
        error.code = 'ENOSPC';
        throw error;
      }
      return realWrite(p, ...rest);
    };
    const receipt = markChild('orphan-1', { role: 'worker', label: 'issue:1', issue: '1' });
    assert.equal(receipt?.registration, 'incomplete');
    assert.equal(receipt?.registrationError, 'MARKS_PERSIST_FAILED');
    assert.equal(receipt?.registrationPersisted, true, '气泡的落盘结果要如实回报');
  } finally {
    fs.writeFileSync = realWrite;
  }
  const lines = readFileSync(incompleteRegistrationPath(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const bubble = lines.find((l) => l.childId === 'orphan-1');
  assert.ok(bubble, '气泡文件里要有这条孤儿');
  assert.equal(bubble.code, 'MARKS_PERSIST_FAILED');
  assert.equal(bubble.issue, '1');
});

test('孤立气泡写不动也不炸：登记回执照样返回「未落盘」（不影响会话已建的事实）', () => {
  const realWrite = fs.writeFileSync;
  const realAppend = fs.appendFileSync;
  try {
    const deny = (p) => {
      const error = new Error(`EACCES: no write ${p}`);
      error.code = 'EACCES';
      return error;
    };
    fs.writeFileSync = (p) => { throw deny(p); };
    fs.appendFileSync = (p) => { throw deny(p); };
    const receipt = markChild('orphan-2', { role: 'worker', label: 'issue:1' });
    assert.equal(receipt?.registration, 'incomplete');
    assert.equal(receipt?.registrationPersisted, false);
  } finally {
    fs.writeFileSync = realWrite;
    fs.appendFileSync = realAppend;
  }
  assert.ok(markOf('orphan-2'), '进程内登记照旧生效，派单不被挡');
});

test('孤儿气泡挡住同键复用（跨进程：marks 内存丢了，气泡还在）', () => {
  const realWrite = fs.writeFileSync;
  try {
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).endsWith('.tmp')) {
        const error = new Error('ENOSPC: no space left on device, write');
        error.code = 'ENOSPC';
        throw error;
      }
      return realWrite(p, ...rest);
    };
    markChild('orphan-reuse', { role: 'worker', label: 'issue:1', issue: '1' });
  } finally {
    fs.writeFileSync = realWrite;
  }
  assert.ok(readIncompleteRegistrations().has('orphan-reuse'));
  clearMarks(); // 模拟新进程：内存里已经没有那条最小登记
  let error;
  try { markChild('orphan-reuse', { role: 'worker', label: 'issue:1', issue: '1' }); } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_NAME_TAKEN');
  assert.match(error.message, /孤儿/);
});

test('墓碑重复追加幂等：两行同名不产生语义变化，复用照样被拒', () => {
  appendSettledTombstone('dup-key', { issue: '1' });
  appendSettledTombstone('dup-key', { issue: '1' });
  assert.equal(readFileSync(settledTombstonePath(), 'utf8').trim().split('\n').length, 2);
  assert.equal([...readTombstones()].filter((id) => id === 'dup-key').length, 1);
  let error;
  try { markChild('dup-key', { role: 'worker', label: 'issue:2' }); } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_NAME_TAKEN');
});

test('MARKS_PERSIST_FAILED 文案是「大概率未落盘」（EPERM 下不能断言没落盘）+ 含重试后的原因', () => {
  let error;
  try { updateMarksFile((all) => ({ ...all, x: { role: 'worker' } })); } catch (e) { error = e; }
  assert.equal(error, undefined, '无故障时不该抛');
  const realWrite = fs.writeFileSync;
  try {
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).endsWith('.tmp')) {
        const e = new Error('EPERM: operation not permitted, open');
        e.code = 'EPERM';
        throw e;
      }
      return realWrite(p, ...rest);
    };
    try { updateMarksFile((all) => ({ ...all, y: { role: 'worker' } })); } catch (e) { error = e; }
  } finally {
    fs.writeFileSync = realWrite;
  }
  assert.equal(error?.code, 'MARKS_PERSIST_FAILED');
  assert.match(error.message, /大概率未落盘/);
  assert.match(error.message, /重试后 FS_WRITE_FAILED.*EPERM/);
});

// 判据第 3 条的反证：仓库里不许存在**自动**调用压缩器的路径（本单不写压缩器）。
test('仓库里没有自动压缩器的调用路径（settled-compact 只许出现在文档里）', () => {
  const root = join(fileURLToPath(new URL('..', import.meta.url)));
  const offenders = [];
  const walk = (rel) => {
    const dir = join(root, rel);
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'worktrees') continue;
      const child = join(rel, entry.name);
      if (entry.isDirectory()) { walk(child); continue; }
      if (!/\.(mjs|cjs|js|json|yml|yaml)$/.test(entry.name)) continue;
      const text = readFileSync(join(root, child), 'utf8');
      // 注释里写「将来只许手动脚本」不算调用；真调用才会同时出现执行器/加载器。
      for (const line of text.split('\n')) {
        if (!line.includes('settled-compact')) continue;
        if (/\b(spawn|exec|execFile|fork|import|require|runCommand)\b|\bnode\s+/.test(line)) offenders.push(`${child}: ${line.trim()}`);
      }
    }
  };
  for (const rel of ['lib', 'scripts', '.github']) walk(rel);
  assert.deepEqual(offenders, [], `不许出现自动压缩器调用：${offenders.join(', ')}`);
});

test('settled 文件齐全时 readTombstones 只收 settled:true', () => {
  writeTombstoneFile([
    '{"childId":"a","settled":true}',
    '{"childId":"b","settled":false}',
  ]);
  const ids = readTombstones();
  assert.ok(ids.has('a'));
  assert.equal(ids.has('b'), false);
});
