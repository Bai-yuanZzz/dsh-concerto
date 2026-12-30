// #157：`lib/fs-lock.js` 单一原语的直接用例（台账/标记那两层另有它们的用例）。
// 这里钉的是原语自己的契约：
// ① 真并发：两个进程各 N 次读-改-写，最终值必须正好 2N（互斥真的互斥）；
// ② 崩溃恢复：残留目录锁 mtime 超过 staleMs → 接管；没超龄 → 等，不抢；
// ②e 持有人已死（pid 可证明不存在）→ 不等超龄，立刻按无主锁接管（#443）；
// ②f 别机持有人的锁（owner.json 的 host 不是本机）→ 判不出死活，只按 mtime 超龄，不许立刻接管（#444）；
// ②g K 个等锁方同时接管「持有人被 SIGKILL」的锁 → 计数不丢、临界区不重叠（#444：接管本身曾是竞态的）；
// ②h 接管闸残留（接管方崩在闸内）→ 超龄自愈，死锁照样能被接管（#444：闸也要有 mtime 兜底）；
// ②i 闸被别人占着（另一个等锁方正在接管）→ 当轮不接管、不乱删，等一轮再看（#444：跟着删就是双写者）；
// ③ 升级兼容：旧版 `openSync('wx')` 留下的普通文件锁 → 超龄才清，未超龄只等；
// ④ 空锁（目录刚建、owner.json 还没写）按 mtime 判 ≠ stale（.Concerto/memory/rules.json 那条）；
// ⑤ writeFileAtomic 的读回校验真能发现「rename 回来了但盘上是空的」；
// ⑥ 同进程两个 async 持锁者串行不死锁（异步路径必须让出事件循环）；
// ⑨ rename 自身抛 EPERM = 没提交，不许带 verifyFailed（静默降级策略不变）；
// ⑩⑪ writeFileAtomicAsync 的共享冲突重试：撞两次能救回来；一直不散则预算用尽后照抛、带 cause（#199）。
// ⑫⑬⑭ 建锁目录的 mkdir 撞共享冲突（#352 CI：windows-latest 上第一次 mkdir 就 EPERM）：小预算重试能救回来、
//   耗尽后原样抛 EPERM（不翻译成 LOCK_TIMEOUT）且有界、EEXIST 仍立刻走竞争路径不被重试吞掉。
import test, { after } from 'node:test';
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

// #443：接管判据里多了一条「持有人 pid 可证明不存在」。写 `pid: 4242` 这类假 pid 的夹具，
// 以前只是在扮演「有人持锁」，现在会被判成「持有人已死」→ 走到接管那条路上。
// 要表达「有人还活着在持锁」，就得真的是个活进程。
const liveHolder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
after(() => liveHolder.kill('SIGKILL'));

function runChild(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : process.env,
    });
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
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: liveHolder.pid, at: new Date().toISOString() }));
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

// #443：崩在临界区里的持锁进程 —— 锁目录留着、mtime 还新，但 owner.json 里的 pid 已经不在了。
// 旧实现只按 mtime 判，下一个写者要白等满 staleMs（60s）；现在必须立刻接管。
test('②e 持有人已死（pid 不存在）→ 不等超龄，立刻接管并留日志', async () => {
  const dir = makeDir();
  const lock = join(dir, 'dead.lock');
  const warn = console.warn;
  const lines = [];
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = dead.pid;
  await new Promise((resolve) => dead.on('exit', resolve));
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: deadPid, at: new Date().toISOString(), token: 'crashed' }));
    console.warn = (...args) => { lines.push(args.join(' ')); };
    const started = Date.now();
    let ran = false;
    await withFileLock(lock, () => { ran = true; }, { budgetMs: 300 });
    assert.equal(ran, true, '持有人已死的锁必须能接管');
    assert.ok(Date.now() - started < 250, `不许等满超龄阈值（实际 ${Date.now() - started}ms）`);
    const logged = lines.join('\n');
    assert.ok(logged.includes(`pid=${deadPid}`) && logged.includes('已不存在'), `日志要说明是按「持有人已死」接管的：${logged}`);
    assert.equal(fs.existsSync(lock), false, '锁用完要删掉');
  } finally {
    console.warn = warn;
    cleanup(dir);
  }
});

// #444：`owner.json` 补了 host 维度。台账/锁若落在跨机共享盘，别机活人的 pid 在本机必然 ESRCH ——
// 只按 pid 判就会把别机的**活锁**判死接管。host 对不上时本机拿不到判据，退回 mtime（与没有这条判据前同口径）。
test('②f 别机持有人的锁（host 不是本机）→ 不按「持有人已死」接管，只等 mtime 超龄', async () => {
  const dir = makeDir();
  const lock = join(dir, 'remote.lock');
  const warn = console.warn;
  const lines = [];
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = dead.pid;
  await new Promise((resolve) => dead.on('exit', resolve));
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: deadPid, at: new Date().toISOString(), token: 'remote', host: 'not-this-host' }));
    console.warn = (...args) => { lines.push(args.join(' ')); };
    await assert.rejects(
      () => withFileLock(lock, () => 'never', { budgetMs: 300 }),
      (error) => {
        assert.equal(error.code, 'LOCK_TIMEOUT', `别机的锁不许被抢：${error.code}`);
        return true;
      },
    );
    assert.equal(fs.existsSync(lock), true, '别机持有的锁仍在盘上');
    assert.equal(lines.filter((line) => line.includes('已不存在')).length, 0, 'host 不同就不许说「持有人已死」');
  } finally {
    console.warn = warn;
    cleanup(dir);
  }
});

// #444（#443 审校遗留 1）：接管本身是竞态的。旧实现的 `stat → 判死 → rmSync` 之间没有「拿到锁的一方再复核」，
// 两个等锁方同时判死就各删一次 —— 后删者删掉的是前者**刚建好的新锁**，于是两个写者同时进临界区。
// 现场：持锁子进程在临界区里被 SIGKILL（锁留在盘上、mtime 还新、pid 已不存在），K 个等锁方被屏障同时放行，
// 各自进临界区把同一个计数 +1，并在临界区里留 `in=<pid>` 旁路标记：谁看到别人的标记就记一行。
// 这条交错有多容易撞上取决于调度：8 个进程同一微秒起来、又都跑在空核上时，「判死」到「动手」之间没有人被打断，
// 于是撞不上（实测 20 核机器上空跑 3 次全绿）。操作系统本来就会按时间片（Windows 默认 15.6ms）在这段窗口里
// 打断进程，夹具不赌它什么时候排 —— 指定一个等锁方在**它自己动手的那一步**按住 30ms，把「读到 pid 已死 → 动手」
// 这一步的错位固定下来：它动手时，那把锁已经是别人刚建好的新锁。两条动手路径都拦：`rmSync(锁目录)`
// （直接删，也是接管闸内那一次）与 `renameSync(锁目录, …)`（曾试过的「先搬走再删」方案）。
const TAKEOVER_WAITERS = 8;
const TAKEOVER_DELAY_MS = 30;

test('②g 持有人被 SIGKILL 后 8 个等锁方同时接管：计数不丢、临界区不重叠', async (t) => {
  const dir = makeDir('cs-444-takeover-');
  const lock = join(dir, 'ledger.lock');
  const counter = join(dir, 'counter.txt');
  const marker = join(dir, 'in-critical');
  const overlaps = join(dir, 'overlaps.txt');
  const go = join(dir, 'go');
  const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    writeFileSync(counter, '0');
    // 1) 持锁子进程：拿到锁就永不让出，等被 SIGKILL —— 这正是「写者崩在临界区里」的现场。
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import { withFileLock } from ${JSON.stringify(LOCK_URL)};
      await withFileLock(${JSON.stringify(lock)}, async () => {
        process.stdout.write('held\\n');
        await new Promise(() => {});
      }, { budgetMs: 20000 });
    `], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`持锁子进程 10s 内没拿到锁：${out}`)), 10_000);
      holder.stdout.on('data', (chunk) => {
        out += chunk;
        if (out.includes('held')) { clearTimeout(timer); resolve(); }
      });
      holder.on('error', (error) => { clearTimeout(timer); reject(error); });
      holder.on('exit', () => { clearTimeout(timer); reject(new Error(`持锁子进程提前退出：${out}`)); });
    });
    const gone = new Promise((resolve) => holder.on('exit', resolve));
    holder.kill('SIGKILL');
    await gone;
    assert.ok(fs.existsSync(lock), '崩掉的持锁进程把锁留在盘上（要接管的就是这一把）');

    // 2) K 个等锁方：先各自站到起跑线上，再由测试放行 —— 一起冲同一把「持有人已死」的锁。
    const script = `
      import fs from 'node:fs';
      import { withFileLock } from ${JSON.stringify(LOCK_URL)};
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      fs.writeFileSync(${JSON.stringify(dir)} + '/ready.' + process.pid, '');
      // 自旋等放行，不用 await sleep(1)：睡 1ms 会把 8 个进程的起跑点摊开成毫秒级，
      // 先跑的那个够把整个接管流程走完 —— 测出来就成了串行（竞态被起跑误差掩盖）。
      while (!fs.existsSync(${JSON.stringify(go)})) { /* spin */ }
      // 撑窗口要拦**两条动手路径**（旧实现的 rmSync、rename 方案的 renameSync）：只拦一条的话，
      // 换实现后延迟根本不生效，夹具就退化成「没测到那条交错」。两处都只拦「对锁目录本身动手」。
      const lockTarget = ${JSON.stringify(lock)};
      const holdMs = Number(process.env.DELAY_TAKEOVER_MS || 0);
      if (holdMs > 0) {
        const hold = () => { const until = Date.now() + holdMs; while (Date.now() < until) { /* 判完死、还没动手时被调度打断 */ } };
        const rm = fs.rmSync;
        fs.rmSync = (p, ...rest) => { if (String(p) === lockTarget) hold(); return rm(p, ...rest); };
        const rename = fs.renameSync;
        fs.renameSync = (from, to, ...rest) => { if (String(from) === lockTarget) hold(); return rename(from, to, ...rest); };
      }
      const mine = process.pid + ':' + Date.now();
      await withFileLock(${JSON.stringify(lock)}, async () => {
        // 旁路标记：进临界区先看有没有别人的标记 —— 看见了就是「两个写者同时在临界区」。
        if (fs.existsSync(${JSON.stringify(marker)})) {
          fs.appendFileSync(${JSON.stringify(overlaps)},
            'overlap ' + fs.readFileSync(${JSON.stringify(marker)}, 'utf8') + ' -> ' + mine + '\\n');
        }
        fs.writeFileSync(${JSON.stringify(marker)}, mine);
        const value = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8'));
        await sleep(60);        // 临界区留够宽度：重叠不靠「刚好撞上」，靠宽度
        fs.writeFileSync(${JSON.stringify(counter)}, String(value + 1));
        if (fs.readFileSync(${JSON.stringify(marker)}, 'utf8') === mine) fs.unlinkSync(${JSON.stringify(marker)});
        else fs.appendFileSync(${JSON.stringify(overlaps)}, 'stolen ' + mine + '\\n');
      }, { budgetMs: 30000 });
    `;
    const kids = [];
    for (let i = 0; i < TAKEOVER_WAITERS; i += 1) {
      kids.push(runChild(script, i === 0 ? { DELAY_TAKEOVER_MS: String(TAKEOVER_DELAY_MS) } : undefined));
    }
    // 站齐再放行：不等齐的话「同时」只是口号，测出来的是串行。
    for (let waited = 0; ; waited += 1) {
      const ready = readdirSync(dir).filter((name) => name.startsWith('ready.')).length;
      if (ready >= TAKEOVER_WAITERS) break;
      if (waited > 2000) throw new Error(`等锁方没站齐（${ready}/${TAKEOVER_WAITERS}）：${readdirSync(dir).join(',')}`);
      await tick(5);
    }
    writeFileSync(go, '1');
    await Promise.all(kids);

    const seen = fs.existsSync(overlaps) ? readFileSync(overlaps, 'utf8') : '';
    const total = Number(readFileSync(counter, 'utf8'));
    t.diagnostic(`接管后计数 ${total}/${TAKEOVER_WAITERS}，重叠标记 ${seen.split('\n').filter(Boolean).length} 条`);
    assert.equal(seen, '', `临界区重叠了（= 两个写者同时持锁）：\n${seen}`);
    assert.equal(total, TAKEOVER_WAITERS, '丢更新 = 互斥破了');
    assert.equal(fs.existsSync(lock), false, '用完要清掉');
  } finally { cleanup(dir); }
});

// #444：接管闸自己也可能被「崩在闸内」的接管方留在盘上（闸内只有一次 stat + 一次 rm，正常毫秒级）。
// 残留闸过了 `GATE_STALE_MS`(2000) 必须自愈 —— 否则「死锁 + 残留闸」= 谁都进不去，等于把锁永久焊死。
test('②h 接管闸残留（接管方崩在闸内）→ 超龄自愈，死锁照样能接管', async () => {
  const dir = makeDir();
  const lock = join(dir, 'orphan.lock');
  const gate = `${lock}.takeover`;
  const warn = console.warn;
  const lines = [];
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = dead.pid;
  await new Promise((resolve) => dead.on('exit', resolve));
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: deadPid, at: new Date().toISOString(), token: 'crashed' }));
    mkdirSync(gate);
    backdate(gate, 3_000);
    console.warn = (...args) => { lines.push(args.join(' ')); };
    let ran = false;
    // 第一轮清残留闸并放弃接管，第二轮才真进闸删锁 —— 预算要够这两轮。
    await withFileLock(lock, () => { ran = true; }, { budgetMs: 2000 });
    assert.equal(ran, true, '残留闸必须自愈，否则崩溃过的锁永远接管不了');
    assert.ok(lines.join('\n').includes(`pid=${deadPid}`), `接管日志要说明持有人已死：${lines.join('\n')}`);
    assert.equal(fs.existsSync(gate), false, '闸用完要收掉');
    assert.equal(fs.existsSync(lock), false, '锁用完要删掉');
  } finally {
    console.warn = warn;
    cleanup(dir);
  }
});

// #444：闸被占 → 这一轮就不许接管（更不能进临界区）。两个等锁方同时判死时，第二个必须当轮退出等 20ms，
// 而不是跟着删 —— 「跟着删」正是双写者的来源。
test('②i 接管闸被别人占着（另一个等锁方正在接管）→ 当轮不接管、不乱删，等一轮再看', async () => {
  const dir = makeDir();
  const lock = join(dir, 'busy.lock');
  const gate = `${lock}.takeover`;
  const warn = console.warn;
  const lines = [];
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = dead.pid;
  await new Promise((resolve) => dead.on('exit', resolve));
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: deadPid, at: new Date().toISOString(), token: 'crashed' }));
    mkdirSync(gate);   // 闸刚被另一个接管方拿到，mtime 还新 → 不是残留，谁也不许清
    console.warn = (...args) => { lines.push(args.join(' ')); };
    await assert.rejects(
      () => withFileLock(lock, () => 'never', { budgetMs: 300 }),
      (error) => {
        assert.equal(error.code, 'LOCK_TIMEOUT', `闸被占时不许接管：${error.code}`);
        return true;
      },
    );
    assert.equal(fs.existsSync(lock), true, '闸被别人占着时一把锁都不许删');
    assert.equal(lines.filter((line) => line.includes('已不存在')).length, 0, '没进闸就不许打「接管」');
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
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: liveHolder.pid, at: new Date().toISOString() }));
    const started = Date.now();
    await assert.rejects(
      () => withFileLock(lock, () => 'never', { budgetMs: 200 }),
      (error) => {
        assert.equal(error.code, 'LOCK_TIMEOUT');
        assert.equal(error.lockPath, lock);
        assert.ok(String(error.message).includes(`pid=${liveHolder.pid}`), `超时回执要带持有者 pid：${error.message}`);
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
  // #444：接管走「进闸 → 删锁目录」，卡住的正是那次 rmSync（接管闸只包住这一步）。
  const realRm = fs.rmSync;
  const warn = console.warn;
  const lines = [];
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: liveHolder.pid, at: new Date().toISOString() }));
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
    assert.equal(fs.existsSync(`${lock}.takeover`), false, '接管闸用完要收掉（否则后续接管永远进不去）');
  } finally {
    fs.rmSync = realRm;
    console.warn = warn;
    cleanup(dir);
  }
});

test('②d 释放窗口：撞过 EEXIST 后 mkdir 报 EPERM（Win32 delete-pending）→ 建目录小预算重试后成功', async () => {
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
    assert.equal(ran, true, '释放瞬间的 EPERM 是瞬时冲突（#352）：重试后必须拿到锁');
    // 第一次 EEXIST 走竞争判据（不重试），第二次 EPERM 由 `mkdirSharingRetry` 就地重试、第三次成功。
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

test('⑫ 建锁目录 mkdir 前两次 EPERM（真 delete-pending/扫描器形态）→ 小预算重试救回来，不判写故障', async () => {
  const dir = makeDir();
  const lock = join(dir, 'mkdir-retry.lock');
  const realMkdir = fs.mkdirSync;
  let hits = 0;
  try {
    // `import fs from 'node:fs'` 与库内是同一个模块对象，改属性即可（finally 还原）。
    fs.mkdirSync = (target, options) => {
      if (target === lock && hits < 2) {
        hits += 1;
        const error = new Error(`EPERM: operation not permitted, mkdir '${target}'`);
        error.code = 'EPERM';
        throw error;
      }
      return realMkdir(target, options);
    };
    const result = await withFileLock(lock, () => 'ok', { budgetMs: 2000 });
    assert.equal(result, 'ok', '共享冲突是瞬时的：重试之后必须拿到锁');
    assert.equal(hits, 2, '两次 EPERM 都该被重试吃掉');
    assert.equal(fs.existsSync(lock), false, '释放后锁不该还在');
  } finally {
    fs.mkdirSync = realMkdir;
    cleanup(dir);
  }
});

test('⑬ mkdir 一直 EPERM → 原样抛 EPERM（不是 LOCK_TIMEOUT）、带 fsLock，且墙钟有界', async () => {
  const dir = makeDir();
  const lock = join(dir, 'mkdir-dead.lock');
  const realMkdir = fs.mkdirSync;
  try {
    fs.mkdirSync = (target, options) => {
      if (target === lock) {
        const error = new Error(`EPERM: operation not permitted, mkdir '${target}'`);
        error.code = 'EPERM';
        throw error;
      }
      return realMkdir(target, options);
    };
    const started = Date.now();
    await assert.rejects(
      () => withFileLock(lock, () => 'never', { budgetMs: 5000 }),
      (error) => {
        // 真故障不能被翻译成锁超时：否则调用方会把「盘/ACL 坏了」当成「等一下再试」。
        assert.equal(error.code, 'EPERM', `code 必须保留原始 errno，实际 ${error.code}`);
        assert.equal(error.fsLock, true, '拿锁阶段的故障必须带 fsLock 标记');
        return true;
      },
    );
    assert.ok(Date.now() - started < 1000, `重试预算必须有界（实际 ${Date.now() - started}ms）`);
  } finally {
    fs.mkdirSync = realMkdir;
    cleanup(dir);
  }
});

test('⑮ 写 tmp 阶段 EACCES → 直接 FS_WRITE_FAILED（stage=write），不陪跑占用预算、不带 retryable（#352 审校①）', async () => {
  const dir = makeDir();
  const target = join(dir, 'stage-write.json');
  const realWrite = fs.writeFileSync;
  const sleeps = [];
  try {
    fs.writeFileSync = (file, ...rest) => {
      if (!String(file).endsWith('.tmp')) return realWrite(file, ...rest);
      const error = new Error('EACCES: permission denied, open');
      error.code = 'EACCES';
      throw error;
    };
    const started = Date.now();
    const error = await writeFileAtomicAsync(target, '{"a":1}', { sleep: (ms) => { sleeps.push(ms); } }).then(
      () => { throw new Error('应当失败，却当成成功返回了'); },
      (e) => e,
    );
    assert.equal(error.code, 'FS_WRITE_FAILED', `写阶段被拒是硬失败：${error.code}`);
    assert.equal(error.stage, 'write', '阶段标记必须说清是写 tmp 那一步');
    assert.notEqual(error.retryable, true, '硬失败不许带可重试信号');
    assert.equal(sleeps.length, 0, '写 tmp 阶段一次都不该退避（那是 rename 的预算）');
    assert.ok(Date.now() - started < 500, `不许陪跑 2000ms（实际 ${Date.now() - started}ms）`);
  } finally {
    fs.writeFileSync = realWrite;
    cleanup(dir);
  }
});

test('⑯ 同步 rename 退避加总不许超预算：下一步睡完就超时不睡（#352 审校②）', () => {
  const dir = makeDir();
  const target = join(dir, 'budget.json');
  const realRename = fs.renameSync;
  const sleeps = [];
  const budgetMs = 120;
  try {
    fs.renameSync = () => {
      const error = new Error('EPERM: operation not permitted, rename');
      error.code = 'EPERM';
      throw error;
    };
    // 退避必须真耗时间：预算是按墙钟判的，假睡会让日期永远不前进而死循环（这本身也说明墙钟是判据）。
    const realSleep = (ms) => { sleeps.push(ms); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
    assert.throws(
      () => writeFileAtomic(target, 'x', { renameBudgetMs: budgetMs, sleep: realSleep }),
      (error) => {
        // 同步路径照旧抛 FS_WRITE_FAILED（调用方持着锁，没有「稍后重试」的语义）。
        assert.equal(error.code, 'FS_WRITE_FAILED');
        assert.equal(error.stage, 'rename', '阶段标记要说是 rename 那一步');
        return true;
      },
    );
    const sum = sleeps.reduce((a, b) => a + b, 0);
    // 允许一次抖动余量：判据是「不会再多睡一整个周期」，不是拍死墙钟。
    assert.ok(sum <= budgetMs + 200, `退避加总 ${sum}ms 超了预算 ${budgetMs}ms（允许最后一次退避的余量）`);
    assert.ok(sleeps.length >= 3, `同步路径至少真退避 3 次（实际 ${sleeps.length}）`);
  } finally {
    fs.renameSync = realRename;
    cleanup(dir);
  }
});

test('⑭ EEXIST 仍是竞争判据：不耗建目录重试预算，每次抢锁只 mkdir 一次', async () => {
  const dir = makeDir();
  const lock = join(dir, 'eexist.lock');
  const realMkdir = fs.mkdirSync;
  let lockCalls = 0;
  const sleeps = [];
  try {
    // 前两次 EEXIST 之后放行：若 EEXIST 被 mkdir 重试吞掉，lockCalls 会比退避次数多出好几倍。
    // 第一次 EEXIST 时把锁目录真建出来（新鲜 mtime → 不超龄 → 等一轮），第三次交还真实 mkdir。
    fs.mkdirSync = (target, options) => {
      if (target === lock) {
        lockCalls += 1;
        if (lockCalls <= 2) {
          if (lockCalls === 1) realMkdir(target);
          const error = new Error(`EEXIST: file already exists, mkdir '${target}'`);
          error.code = 'EEXIST';
          throw error;
        }
        rmSync(target, { recursive: true, force: true });
      }
      return realMkdir(target, options);
    };
    const result = await withFileLock(lock, () => 'ok', { budgetMs: 2000, sleep: (ms) => { sleeps.push(ms); } });
    assert.equal(result, 'ok');
    assert.equal(lockCalls, 3, `EEXIST 每次都该只 mkdir 一次（实际 ${lockCalls} 次）`);
    assert.equal(sleeps.length, lockCalls - 1, '每个 EEXIST 只换一轮等锁退避，不在 mkdir 里自转');
  } finally {
    fs.mkdirSync = realMkdir;
    cleanup(dir);
  }
});

// 权限位（#386 审校④）：tmp 按 umask 建出来，rename 会把 0600 的配置放宽成 0644（#386 审校④）。只在 POSIX 上可观察，
// Windows 两端都是 0666（chmod 只翻只读位），等式照样成立、CI 不会因此红。
test('writeFileAtomic：重写保留原文件权限位（0600 不被放宽成 umask 默认）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-lock-mode-'));
  const file = join(dir, 'config.toml');
  try {
    writeFileSync(file, 'a = 1\n');
    fs.chmodSync(file, 0o600);
    const before = fs.statSync(file).mode & 0o777;
    writeFileAtomic(file, 'a = 2\n');
    assert.equal(readFileSync(file, 'utf8'), 'a = 2\n');
    assert.equal(fs.statSync(file).mode & 0o777, before, '重写后权限位被放宽');
  } finally { cleanup(dir); }
});
