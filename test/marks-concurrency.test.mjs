// #151：marks.json 的跨进程互斥与写前重读。
//
// 根源不是「各自先 clear 再写」，而是**写盘这一步没有互斥、也不核对盘上现状**：
// 主 Agent、各子会话、审校共用一份 `marks.json`，A 读到快照、B 在窗口里写进自己的键，
// A 再整表落盘就把 B 的键冲掉了 —— 双方都以为写成功。
//
// 并发用例必须真起两个 node 进程：单进程里 `await` 两次写是顺序的，测不出窗口。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 落盘目录指向本进程独占的临时目录
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { closeSync, existsSync, mkdirSync, readFileSync, writeFileSync, openSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const MODULE_URL = pathToFileURL(join(repoRoot, 'lib', 'session-roles.js')).href;
const MARKS_FILE = join(COORDINATE_DIR, 'marks.json');
const LOCK_FILE = `${MARKS_FILE}.lock`;

const { clearMarks, markChild, markOf } = await import('../lib/session-roles.js');
const { updateMarksFile, incompleteRegistrationPath } = await import('../lib/session-roles.js');

beforeEach(() => { clearMarks(); });

// 子进程：各自等同一个 barrier 文件，然后连写 N 个互不相同的键。
const CHILD = `
const { existsSync } = await import('node:fs');
const roles = await import(process.env.CS_MARKS_MODULE);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const barrier = process.env.CS_MARKS_BARRIER;
// 等 barrier 有**自己的**超时（慢机 / 全量并行负载下起进程要几秒）。超时算「环境没就绪」，
// 不能和「锁等待超时」「真丢键」混成同一条红灯 —— 三种失败要分开报。
const deadline = Date.now() + 30_000;
while (!existsSync(barrier)) {
  if (Date.now() > deadline) {
    console.error('BARRIER_TIMEOUT');
    process.exit(2);
  }
  sleep(5);
}
const count = Number(process.env.CS_MARKS_COUNT);
for (let i = 0; i < count; i += 1) {
  roles.markChild(\`\${process.env.CS_MARKS_PREFIX}-\${i}\`, { role: 'worker', label: \`issue:\${i}\` });
}
console.log('wrote', count);
`;

function runChild(prefix, count, barrier) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD], {
    cwd: repoRoot,
    env: {
      ...process.env,
      DSH_COORDINATE_DIR: COORDINATE_DIR,
      DSH_TEST_GUARD: '1',
      CS_MARKS_MODULE: MODULE_URL,
      CS_MARKS_PREFIX: prefix,
      CS_MARKS_COUNT: String(count),
      CS_MARKS_BARRIER: barrier,
    },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const closed = new Promise((resolve) => child.on('close', (code) => resolve({ code, out, err })));
  return { child, closed };
}

test('两个真实进程同时登记：两边的键一条都不丢，锁不残留', async (t) => {
  const barrier = join(COORDINATE_DIR, 'barrier');
  t.after(() => rmSync(barrier, { force: true }));

  const a = runChild('proc-a', 15, barrier);
  const b = runChild('proc-b', 15, barrier);
  writeFileSync(barrier, 'go', 'utf8');

  const [ra, rb] = await Promise.all([a.closed, b.closed]);
  for (const [label, r] of [['A', ra], ['B', rb]]) {
    assert.notEqual(r.code, 2, `进程 ${label} 等 barrier 超时（30s）—— 环境没就绪，不是丢键：${r.err}`);
    assert.doesNotMatch(r.err, /MARKS_LOCK_TIMEOUT/, `进程 ${label} 锁等待超时 —— 这是等锁窗口不够，不是丢键：${r.err}`);
    assert.equal(r.code, 0, `进程 ${label} 失败：${r.err}`);
    assert.match(r.out, /wrote 15/, `进程 ${label} 没写完：${r.out}${r.err}`);
  }

  const onDisk = JSON.parse(readFileSync(MARKS_FILE, 'utf8'));
  for (let i = 0; i < 15; i += 1) {
    assert.ok(onDisk[`proc-a-${i}`], `proc-a-${i} 真丢了（两进程都写成功但盘上没有；盘上：${Object.keys(onDisk).sort().join(',')}）`);
    assert.ok(onDisk[`proc-b-${i}`], `proc-b-${i} 真丢了（两进程都写成功但盘上没有；盘上：${Object.keys(onDisk).sort().join(',')}）`);
  }
  assert.equal(Object.keys(onDisk).length, 30, '只该有这 30 个键（TTL 清理不误删新键）');
  assert.equal(existsSync(LOCK_FILE), false, '锁必须在 finally 里删掉');
});

test('持锁进程卡住：等锁约 2000ms 后抛 MARKS_LOCK_TIMEOUT，不静默丢写', () => {
  mkdirSync(COORDINATE_DIR, { recursive: true });
  const fd = openSync(LOCK_FILE, 'wx');
  writeFileSync(fd, JSON.stringify({ pid: process.pid === 0 ? -1 : 999999, at: new Date().toISOString() }));
  closeSync(fd);
  try {
    let error;
    try { updateMarksFile((all) => all); } catch (e) { error = e; }
    assert.equal(error?.code, 'MARKS_LOCK_TIMEOUT');
    assert.match(error.message, /锁抢占超时/);
    // #175：markChild 不再把 MARKS_* 原样抛给「会话已建」的调用方，而是回执 + 最小登记（见文件尾部用例）。
    const receipt = markChild('blocked', { role: 'worker', label: 'issue:1' });
    assert.equal(receipt?.registration, 'incomplete');
    assert.equal(receipt?.registrationError, 'MARKS_LOCK_TIMEOUT');
  } finally {
    rmSync(LOCK_FILE, { force: true });
  }
});

test('空锁文件（对方刚 open 还没写内容）不算 stale：重试到超时，绝不接管', () => {
  mkdirSync(COORDINATE_DIR, { recursive: true });
  closeSync(openSync(LOCK_FILE, 'wx'));   // 只建文件、不写 {pid, at}
  try {
    let error;
    try { updateMarksFile((all) => all); } catch (e) { error = e; }
    assert.equal(error?.code, 'MARKS_LOCK_TIMEOUT', '空锁被当成 stale 会让两个进程同时写整表（键互相覆盖）');
    assert.equal(existsSync(LOCK_FILE), true, '不是我们的锁，不许删');
  } finally {
    rmSync(LOCK_FILE, { force: true });
  }
});

test('旧版锁文件（#157 前的 `wx` 残留）+ mtime 超龄 → 按超龄清掉，写入照常成功并留日志', () => {
  mkdirSync(COORDINATE_DIR, { recursive: true });
  const fd = openSync(LOCK_FILE, 'wx');
  writeFileSync(fd, JSON.stringify({ pid: 1, at: new Date(Date.now() - 61_000).toISOString() }));
  closeSync(fd);
  // #157 起 stale 只按锁自身 mtime 判（内容里的 at 不再参与），所以要把 mtime 也拨回去。
  const old = new Date(Date.now() - 61_000);
  utimesSync(LOCK_FILE, old, old);

  const warn = console.warn;
  const lines = [];
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try {
    markChild('after-stale', { role: 'worker', label: 'issue:1' });
  } finally {
    console.warn = warn;
    rmSync(LOCK_FILE, { recursive: true, force: true });
  }
  assert.ok(markOf('after-stale'), '接管后写入生效');
  assert.equal(existsSync(LOCK_FILE), false, '接管后锁由写入方 finally 删掉');
  assert.match(lines.join('\n'), /stale/, '接管要留一行日志，别让静默接管变成惯例');
});

test('写前重读：锁内被绕过写入的键 → MARKS_WRITE_CONFLICT，本次改动不落地（lost 收紧）', () => {
  markChild('before', { role: 'worker', label: 'issue:1' });
  let error;
  try {
    updateMarksFile((base) => {
      // 模拟「绕过锁的第三方写入」：写进一个本次 mutator 并不知道的键。
      writeFileSync(MARKS_FILE, JSON.stringify({ ...base, intruder: { role: 'worker', at: new Date().toISOString() } }), 'utf8');
      return { ...base, mine: { role: 'worker', label: 'issue:2', at: new Date().toISOString() } };
    });
  } catch (e) { error = e; }
  assert.equal(error?.code, 'MARKS_WRITE_CONFLICT');
  assert.match(error.message, /intruder/);
  // 冲突后不落地：本次的键不在盘上（没有拿旧快照把别人的键冲掉）。
  const onDisk = JSON.parse(readFileSync(MARKS_FILE, 'utf8'));
  assert.ok(onDisk.intruder, '第三方写入保留');
  assert.equal(onDisk.mine, undefined, '冲突时本次改动不写盘');
});

test('mutator 只跑一次：冲突后不重放（副作用不会执行两遍）', () => {
  markChild('before', { role: 'worker', label: 'issue:1' });
  let runs = 0;
  try {
    updateMarksFile((base) => {
      runs += 1;
      writeFileSync(MARKS_FILE, JSON.stringify({ ...base, intruder: { role: 'worker', at: new Date().toISOString() } }), 'utf8');
      return base;
    });
  } catch { /* 预期冲突 */ }
  assert.equal(runs, 1, '冲突后面不重试 mutator');
});

// #158 回归：同一物理条件（盘上不是本次写的字节）在 #157 前抛 MARKS_WRITE_CONFLICT，改后一度被
// 「普通 IO 失败静默」的通道吞掉 —— marks.json 是活数据，并发写丢了却没人知道。这条钉住：必须响。
test('#158 读回不符（盘上不是本次写的字节）→ 抛 MARKS_WRITE_CONFLICT，不许静默', () => {
  const realRead = fs.readFileSync;
  const realRename = fs.renameSync;
  let renamed = false;
  try {
    // 制造读回不符：rename 落地之后、读回校验之前，让盘上「变成别人的字节」。
    fs.renameSync = (from, to, ...rest) => {
      realRename(from, to, ...rest);
      if (String(to) === MARKS_FILE) renamed = true;
    };
    fs.readFileSync = (p, ...rest) => (renamed && String(p) === MARKS_FILE
      ? '{"someone-else":{"role":"worker"}}'
      : realRead(p, ...rest));

    let error;
    try { updateMarksFile((all) => all); } catch (e) { error = e; }
    assert.equal(error?.code, 'MARKS_WRITE_CONFLICT', `读回不符必须响，拿到的是「${error?.code ?? '没抛错'}」`);
    assert.match(String(error?.reason ?? ''), /读回校验失败/, `原因要保留原语给的差异文案：${error?.reason}`);
    // #175：同一物理条件经 markChild 只剩结构化回执（不抛），但必须显式标明「登记未落」。
    const receipt = markChild('verify-fail', { role: 'worker', label: 'issue:158' });
    assert.equal(receipt?.registration, 'incomplete');
    assert.equal(receipt?.registrationError, 'MARKS_WRITE_CONFLICT');
  } finally {
    fs.readFileSync = realRead;
    fs.renameSync = realRename;
  }
});

// #170：真写故障（ENOSPC）不再「告警后当成写成功」—— 未提交类失败退避重试一次（共 2 次尝试），
// 仍失败则**写层**（唯一落盘出口 updateMarksFile）抛 `MARKS_PERSIST_FAILED`，盘上一个字节都不动。
// 旧行为（本条用例在 #158/#162 时断言的不抛）正是丢键的形状：键只活在进程内存里，下次写的 base
// 从盘上读，它就永远消失了。
// #175：同一个失败经 `markChild` 不再原样抛给「会话已建」的调用方 —— 收成 registration='incomplete'
// 回执（码仍是 MARKS_PERSIST_FAILED），并把孤儿气泡写进 runtime/incomplete-*.jsonl；进程内登记照旧生效。
test('#170/#175 真写故障（ENOSPC）重试一次后仍失败 → 写层抛 MARKS_PERSIST_FAILED，markChild 回 incomplete 回执，盘上不动', () => {
  markChild('kept', { role: 'worker', label: 'issue:170' });
  const before = readFileSync(MARKS_FILE, 'utf8');
  const realWrite = fs.writeFileSync;
  let writes = 0;
  try {
    fs.writeFileSync = (p, ...rest) => {
      if (String(p).endsWith('.tmp')) {
        writes += 1;
        const error = new Error('ENOSPC: no space left on device, write');
        error.code = 'ENOSPC';
        throw error;
      }
      return realWrite(p, ...rest);
    };
    // ① 写层必须抛：落盘失败不许被吞成「写成功」。
    assert.throws(
      () => updateMarksFile((all) => all),
      (error) => {
        assert.equal(error?.code, 'MARKS_PERSIST_FAILED', `必须抛持久失败，拿到「${error?.code ?? error?.message}」`);
        assert.match(String(error.message), /ENOSPC/, '原始 errno 要留在文案里，便于归因');
        return true;
      },
    );
    // 重试有界：一次机会（共 2 次尝试），不是无上限循环。
    assert.equal(writes, 2, `未提交类失败要重试一次（共 2 次尝试），实际 ${writes} 次`);
    // ② markChild 把同一个失败收成结构化回执：不静默，也不误报「派单失败」。
    writes = 0;
    let receipt;
    assert.doesNotThrow(() => { receipt = markChild('disk-full', { role: 'worker', label: 'issue:158' }); });
    assert.equal(writes, 2, `markChild 走同一条链，重试同样只有一次机会，实际 ${writes} 次`);
    assert.equal(receipt?.registration, 'incomplete', `登记没落盘必须明说：${JSON.stringify(receipt)}`);
    assert.equal(receipt?.registrationError, 'MARKS_PERSIST_FAILED');
    assert.ok(markOf('disk-full'), '落盘失败不影响进程内登记（孤儿也要能读出来）');
    assert.equal(markOf('disk-full').registration, 'incomplete');
    assert.equal(readFileSync(MARKS_FILE, 'utf8'), before, '两次都失败 → 盘上内容不许变（不许出现半截）');
  } finally {
    fs.writeFileSync = realWrite;
  }
  const bubble = incompleteRegistrationPath();
  const lines = readFileSync(bubble, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.childId === 'disk-full' && l.code === 'MARKS_PERSIST_FAILED'),
    `孤儿气泡要记下 childId 与失败码，别只留一句日志：${JSON.stringify(lines)}`);
});
