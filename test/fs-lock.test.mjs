// #157：`lib/fs-lock.js` 单一原语的直接用例（台账/标记那两层另有它们的用例）。
// 这里钉的是原语自己的契约：
// ① 真并发：两个进程各 N 次读-改-写，最终值必须正好 2N（互斥真的互斥）；
// ② 崩溃恢复：残留目录锁 mtime 超过 staleMs → 接管；没超龄 → 等，不抢；
// ③ 升级兼容：旧版 `openSync('wx')` 留下的普通文件锁 → 超龄才清，未超龄只等；
// ④ 空锁（目录刚建、owner.json 还没写）按 mtime 判 ≠ stale（.Concerto/memory/rules.json 那条）；
// ⑤ writeFileAtomic 的读回校验真能发现「rename 回来了但盘上是空的」；
// ⑥ 同进程两个 async 持锁者串行不死锁（异步路径必须让出事件循环）；
// ⑨ rename 自身抛 EPERM = 没提交，不许带 verifyFailed（静默降级策略不变）；
// ⑩⑪ writeFileAtomicAsync 的共享冲突重试：撞两次能救回来；一直不散则预算用尽后照抛、带 cause（#199）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { withFileLock, writeFileAtomic, writeFileAtomicAsync } from '../lib/fs-lock.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_URL = pathToFileURL(join(ROOT, 'lib', 'fs-lock.js')).href;

const makeDir = (prefix = 'cs-fslock-') => mkdtempSync(join(tmpdir(), prefix));
const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows 偶发占用 */ } };
const backdate = (path, ms) => { const t = new Date(Date.now() - ms); utimesSync(path, t, t); };

function runChild(script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`子进程退出码 ${code}：${stderr}`))));
  });
}

test('① 两个真进程各 30 次读-改-写：最终值正好 60，锁不残留', async () => {
  const dir = makeDir();
  const lock = join(dir, 'counter.lock');
  const counter = join(dir, 'counter.txt');
  try {
    writeFileSync(counter, '0');
    const script = `
      import fs from 'node:fs';
      import { withFileLock } from ${JSON.stringify(LOCK_URL)};
      for (let i = 0; i < 30; i += 1) {
        await withFileLock(${JSON.stringify(lock)}, async () => {
          const value = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8'));
          await new Promise((r) => setTimeout(r, 1));
          fs.writeFileSync(${JSON.stringify(counter)}, String(value + 1));
        }, { budgetMs: 30000 });
      }
    `;
    await Promise.all([runChild(script), runChild(script)]);
    assert.equal(Number(readFileSync(counter, 'utf8')), 60, '互斥破了会丢更新，最终值 ≠ 60');
    assert.equal(fs.existsSync(lock), false, '锁用完要删掉');
  } finally { cleanup(dir); }
});

test('② 崩溃恢复：残留目录锁超龄 → 接管并留一行日志', async () => {
  const dir = makeDir();
  const lock = join(dir, 'x.lock');
  const warn = console.warn;
  const lines = [];
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
    backdate(lock, 61_000);
    console.warn = (...args) => { lines.push(args.join(' ')); };
    let ran = false;
    await withFileLock(lock, () => { ran = true; }, { budgetMs: 2000 });
    assert.equal(ran, true, '超龄锁必须能被接管，否则崩一次就永久卡死');
    assert.match(lines.join('\n'), /stale/u, '接管要留日志');
    assert.match(lines.join('\n'), /目录锁/u, '日志里要能看出是目录锁超龄');
  } finally {
    console.warn = warn;
    cleanup(dir);
  }
});

test('②b 残留目录锁没超龄 → 等到预算用尽报 LOCK_TIMEOUT，不抢别人的锁', async () => {
  const dir = makeDir();
  const lock = join(dir, 'x.lock');
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 4242, at: new Date().toISOString() }));
    const started = Date.now();
    await assert.rejects(
      () => withFileLock(lock, () => 'never', { budgetMs: 200 }),
      (error) => {
        assert.equal(error.code, 'LOCK_TIMEOUT');
        assert.equal(error.lockPath, lock);
        assert.match(String(error.message), /pid=4242/u, '超时回执要带持有者 pid');
        return true;
      },
    );
    assert.ok(Date.now() - started >= 180, '预算是下限，不许提前放弃');
    assert.equal(fs.existsSync(lock), true, '没超龄的锁不许删');
  } finally { cleanup(dir); }
});

test('②c 锁超龄但删不掉（句柄占用 / ACL 只读）→ 预算内抛 LOCK_TIMEOUT，不许空转、不许刷日志', async () => {
  const dir = makeDir();
  const lock = join(dir, 'stuck.lock');
  const realRm = fs.rmSync;
  const warn = console.warn;
  const lines = [];
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 7777, at: new Date().toISOString() }));
    backdate(lock, 61_000);
    // Windows 上别人还持着锁目录里的句柄时 rmSync 报 EPERM/EBUSY；ACL 只读同理。
    fs.rmSync = (p, ...rest) => {
      if (String(p) === lock) { const e = new Error('EPERM: operation not permitted, rmdir'); e.code = 'EPERM'; throw e; }
      return realRm(p, ...rest);
    };
    console.warn = (...args) => { lines.push(args.join(' ')); };
    const started = Date.now();
    await assert.rejects(
      () => withFileLock(lock, () => 'never', { budgetMs: 300 }),
      (error) => {
        assert.equal(error.code, 'LOCK_TIMEOUT', `删不掉必须被截止兜住，不许无限 RETRY：${error.code}`);
        assert.equal(error.lockPath, lock);
        return true;
      },
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 280, `预算是下限（实际 ${elapsed}ms）`);
    assert.ok(elapsed < 2000, `必须在预算内放弃（实际 ${elapsed}ms）`);
    assert.equal(lines.filter((line) => line.includes('stale')).length, 0, '没清掉就不许打「已接管」');
    assert.equal(fs.existsSync(lock), true, '删不掉的锁仍在盘上');
  } finally {
    fs.rmSync = realRm;
    console.warn = warn;
    cleanup(dir);
  }
});

test('②d 释放窗口：撞过 EEXIST 后 mkdir 报 EPERM（Win32 delete-pending）→ 按竞争等待后成功', async () => {
  const dir = makeDir();
  const lock = join(dir, 'race.lock');
  const realMkdir = fs.mkdirSync;
  let calls = 0;
  try {
    fs.mkdirSync = (p, ...rest) => {
      if (String(p) === lock) {
        calls += 1;
        if (calls === 1) { const e = new Error('EEXIST: file already exists, mkdir'); e.code = 'EEXIST'; throw e; }
        if (calls === 2) { const e = new Error('EPERM: operation not permitted, mkdir'); e.code = 'EPERM'; throw e; }
      }
      return realMkdir(p, ...rest);
    };
    let ran = false;
    await withFileLock(lock, () => { ran = true; }, { budgetMs: 500, sleep: async () => {} });
    assert.equal(ran, true, '释放瞬间的 EPERM 应被视为竞争，下一轮抢到锁');
    assert.equal(calls, 3, '第一次 EEXIST、第二次 EPERM、第三次真 mkdir 成功');
  } finally {
    fs.mkdirSync = realMkdir;
    cleanup(dir);
  }
});

test('⑦ 释放只删能证明是自己的锁：token 不符 / owner.json 没了 → 都不删；正常 → 删', async () => {
  const dir = makeDir();

  // (a) 持锁期间 token 被换掉（等于已被接管）→ 释放不许删别人的锁。
  const locked = join(dir, 'taken.lock');
  try {
    await withFileLock(locked, async () => {
      writeFileSync(join(locked, 'owner.json'), JSON.stringify({ pid: 1, at: new Date().toISOString(), token: 'other' }));
    }, { budgetMs: 2000 });
    assert.equal(fs.existsSync(locked), true, 'token 不符时删锁 = 替接管者拆锁，互斥当场破');
  } finally { rmSync(locked, { recursive: true, force: true }); }

  // (b) owner.json 读不到（别人刚 mkdir、还没写持有人）→ 同样按「不是我的」处理。
  const empty = join(dir, 'empty.lock');
  try {
    await withFileLock(empty, async () => { rmSync(join(empty, 'owner.json'), { force: true }); }, { budgetMs: 2000 });
    assert.equal(fs.existsSync(empty), true, 'owner.json 缺失时删锁会把新持有者的锁删掉');
  } finally { rmSync(empty, { recursive: true, force: true }); }

  // (c) 正常路径：自己的锁自己收。
  const own = join(dir, 'own.lock');
  await withFileLock(own, () => 'ok', { budgetMs: 2000 });
  assert.equal(fs.existsSync(own), false, '正常释放必须删掉');
  cleanup(dir);
});

test('③ 升级兼容：旧版普通文件锁超龄 → 清掉再抢；未超龄 → 只等不抢', async () => {
  const dir = makeDir();
  const lock = join(dir, 'legacy.lock');
  try {
    writeFileSync(lock, JSON.stringify({ pid: 1, at: new Date().toISOString() }));
    backdate(lock, 61_000);
    let ran = false;
    await withFileLock(lock, () => { ran = true; }, { budgetMs: 2000 });
    assert.equal(ran, true, '升级后旧 `.lock` 残留必须能自愈');
    assert.equal(fs.existsSync(lock), false, '锁用完要删');
  } finally { cleanup(dir); }
});

test('④ 空锁（目录刚建、没有 owner.json）不算 stale：等到超时也不接管', async () => {
  const dir = makeDir();
  const lock = join(dir, 'empty.lock');
  try {
    mkdirSync(lock);   // 对方 mkdir 成功、还没写入 owner.json 的那个窗口
    await assert.rejects(
      () => withFileLock(lock, () => 'never', { budgetMs: 200 }),
      (error) => error.code === 'LOCK_TIMEOUT',
    );
    assert.equal(fs.existsSync(lock), true, '空锁不等于无主锁，抢了就是两进程各写一版');
  } finally { cleanup(dir); }
});

test('⑤ writeFileAtomic：成功不留 tmp；rename 回来但盘上是空的 → FS_WRITE_FAILED', async () => {
  const dir = makeDir();
  const file = join(dir, 'a.json');
  const realRename = fs.renameSync;
  try {
    writeFileAtomic(file, '{"a":1}');
    assert.equal(readFileSync(file, 'utf8'), '{"a":1}');
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'tmp 不该留');

    fs.renameSync = () => { writeFileSync(file, ''); };   // rename「成功」但目标是空的
    try {
      assert.throws(
        () => writeFileAtomic(file, '{"b":2}'.repeat(20)),
        (error) => {
          assert.equal(error.code, 'FS_WRITE_FAILED');
          assert.match(String(error.reason), /读回校验失败/u);
          assert.match(String(error.reason), /为空/u, '空文件要在原因里点明');
          return true;
        },
      );
    } finally {
      fs.renameSync = realRename;
    }
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], '失败路径也不留 tmp');
  } finally {
    fs.renameSync = realRename;
    cleanup(dir);
  }
});

test('⑧ 提交点分类：rename 成功后读回抛 EPERM → FS_WRITE_FAILED 带 verifyFailed（未知态，不许静默）', () => {
  const dir = makeDir();
  const file = join(dir, 'a.json');
  const realRename = fs.renameSync;
  const realRead = fs.readFileSync;
  try {
    let renamed = false;
    fs.renameSync = (from, to, ...rest) => {
      realRename(from, to, ...rest);
      if (String(to) === file) renamed = true;
    };
    fs.readFileSync = (p, ...rest) => {
      if (renamed && String(p) === file) {
        const error = new Error('EPERM: operation not permitted, open');
        error.code = 'EPERM';
        throw error;
      }
      return realRead(p, ...rest);
    };
    assert.throws(
      () => writeFileAtomic(file, '{"a":1}'),
      (error) => {
        assert.equal(error.code, 'FS_WRITE_FAILED');
        assert.equal(error.verifyFailed, true, 'rename 已成功 = 盘上就是本次字节，读不回来只是没确认，必须带标记');
        return true;
      },
    );
    assert.equal(realRead(file, 'utf8'), '{"a":1}', '声称已提交，盘上就得真是本次写的字节');
  } finally {
    fs.renameSync = realRename;
    fs.readFileSync = realRead;
    cleanup(dir);
  }
});

test('⑨ 提交点分类：rename 自身抛 EPERM → 没提交，不带 verifyFailed（静默降级策略不变）', () => {
  const dir = makeDir();
  const file = join(dir, 'a.json');
  const realRename = fs.renameSync;
  try {
    writeFileAtomic(file, '{"a":1}');
    fs.renameSync = () => {
      const error = new Error('EPERM: operation not permitted, rename');
      error.code = 'EPERM';
      throw error;
    };
    assert.throws(
      () => writeFileAtomic(file, '{"b":2}'),
      (error) => {
        assert.equal(error.code, 'FS_WRITE_FAILED');
        assert.equal(error.verifyFailed, undefined, '没到提交点 = 肯定没写成，不许冒充「未知态」让调用方报关不上');
        return true;
      },
    );
    assert.equal(readFileSync(file, 'utf8'), '{"a":1}', 'rename 失败，目标文件必须还是旧内容');
  } finally {
    fs.renameSync = realRename;
    cleanup(dir);
  }
});

test('⑩ writeFileAtomicAsync：rename 两次撞共享冲突（EPERM）后成功 → 让出事件循环重试，最终照常落地', async () => {
  const dir = makeDir();
  const file = join(dir, 'a.json');
  const realRename = fs.renameSync;
  let attempts = 0;
  try {
    fs.renameSync = (from, to, ...rest) => {
      attempts += 1;
      if (attempts <= 2) {
        const error = new Error('EPERM: operation not permitted, rename');
        error.code = 'EPERM';
        throw error;
      }
      return realRename(from, to, ...rest);
    };
    await writeFileAtomicAsync(file, '{"a":1}', { budgetMs: 2000, retryMs: 1 });
    assert.equal(attempts, 3, '共享冲突必须重试，而不是第一次就把「别人还开着句柄」当成写不了盘');
    assert.equal(readFileSync(file, 'utf8'), '{"a":1}', '重试之后盘上就是本次字节');
  } finally {
    fs.renameSync = realRename;
    cleanup(dir);
  }
});

test('⑪ writeFileAtomicAsync：共享冲突一直不散 → 预算用尽抛 WRITE_BUSY（可重试），带 cause 原始 errno，不冒充成功', async () => {
  const dir = makeDir();
  const file = join(dir, 'a.json');
  const realRename = fs.renameSync;
  try {
    writeFileAtomic(file, '{"a":1}');
    fs.renameSync = () => {
      const error = new Error('EPERM: operation not permitted, rename');
      error.code = 'EPERM';
      throw error;
    };
    await assert.rejects(
      () => writeFileAtomicAsync(file, '{"b":2}', { budgetMs: 60, retryMs: 1 }),
      (error) => {
        // #352：占用未解除是**可重试**，不是「写不了盘」。落 recovery / 报硬失败会把重试就成的事说成坏写。
        assert.equal(error.code, 'WRITE_BUSY');
        assert.equal(error.retryable, true, '结构字段是契约：调用方认它决定是否重试');
        assert.equal(error.path, file);
        assert.equal(error.budgetMs, 60);
        assert.equal(error.cause?.code, 'EPERM', '原始 errno 留在 cause 上，调用方不用匹配文案');
        assert.equal(error.verifyFailed, undefined, '没到提交点 = 肯定没写成');
        return true;
      },
    );
    assert.equal(readFileSync(file, 'utf8'), '{"a":1}', '放弃重试后目标文件必须还是旧内容');
  } finally {
    fs.renameSync = realRename;
    cleanup(dir);
  }
});

test('⑥ 同进程两个 async 持锁者：串行执行，不死锁不超时', async () => {
  const dir = makeDir();
  const lock = join(dir, 'seq.lock');
  const order = [];
  try {
    await Promise.all([
      withFileLock(lock, async () => { order.push('a1'); await new Promise((r) => setTimeout(r, 30)); order.push('a2'); }, { budgetMs: 2000 }),
      withFileLock(lock, async () => { order.push('b1'); order.push('b2'); }, { budgetMs: 2000 }),
    ]);
    assert.deepEqual(order, ['a1', 'a2', 'b1', 'b2'], `持锁者必须串行：${order.join(',')}`);
    assert.equal(fs.existsSync(lock), false, '两个都释放后锁不该还在');
  } finally { cleanup(dir); }
});

test('⑩ 预算双下限：等锁方被调度饿住 300ms（墙钟预算只有 100ms）不算「锁被占」（#198）', async () => {
  const dir = makeDir();
  const lock = join(dir, 'starve.lock');
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: 'held' }));
    // 第一次尝试撞上别人的锁之后，等锁方 300ms 里一次都没被调度（全量跑时 CPU 被 git 子进程吃掉），
    // 而墙钟预算只有 100ms。只看墙钟的实现会在恢复的第一刻抛 LOCK_TIMEOUT —— #198 全量跑就是这个形状。
    const waiter = withFileLock(lock, () => 'ok', { budgetMs: 100 });
    setTimeout(() => rmSync(lock, { recursive: true, force: true }), 330);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    assert.equal(await waiter, 'ok', '被饿住的等锁方必须继续等，不许把「我没被调度」判成「锁被占」');
  } finally { cleanup(dir); }
});
