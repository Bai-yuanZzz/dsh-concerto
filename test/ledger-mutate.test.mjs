import './helpers/coordinate-home.mjs';
// #152：台账写链的收口用例。四条各自钉一个机制，不再靠「读代码觉得对」：
// ① 两个真进程并发自增，一次都别丢（旧实现 load→改→整表回写会丢）；
// ② fn 声明之外有人改了台账 → LEDGER_WRITE_CONFLICT，且本次一个字都不落盘；
// ③ fn 没改动 → 不落盘、revision 不动（拒绝的写不假装成功）；
// ④ 「已落地」谓词只有 concerto-store 一份，三种形态（DONE / 有 mergeCommit / 副本已拆）都认；
// ⑤ 结算第二次写失败要在回执里说清；
// ⑥ 锁建不出来（只读盘 / 满盘 / ACL）→ mkdir 报非 EEXIST → 毫秒级 LEDGER_WRITE_FAILED（不重试成超时）；
// ⑦ mkdir 报非 EEXIST（ENOSPC/EROFS/EACCES）= 真写故障 → 毫秒级 LEDGER_WRITE_FAILED，不进重试循环；
// ⑦b 撞 EEXIST 后对方立刻释放（stat 空窗）→ 立刻重抢成功，不睡一轮、不误报写故障（#245：按「退避被请求几次」判，不按耗时判）；
// ⑧ 锁目录在盘上（别的进程持锁）→ 照旧重试到 LEDGER_LOCK_TIMEOUT，别人的锁不删；
// ⑨ 旧版锁文件（未超龄）→ 同样按占用等待到超时（升级兼容：老 `.lock` 文件不许把路死锁）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  LEDGER_LOCK_FILE, CONCERTO_DIR, appendProgress, getIssue, isLanded, loadIssues,
  mutateLedger, upsertIssue,
} from '../lib/concerto-store.js';
import { settleIssue } from '../lib/concerto-dispatch-land.js';
import { mergeWorkspace } from '../lib/concerto-gates-merge.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STORE_URL = pathToFileURL(join(ROOT, 'lib', 'concerto-store.js')).href;
const FSLOCK_URL = pathToFileURL(join(ROOT, 'lib', 'fs-lock.js')).href;

function makeRepo(prefix = 'cs-lock152-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows 偶发占用，临时目录无所谓 */ }
}

/**
 * 异步起一个子进程（`node --input-type=module -e <script>`）并等它退出。
 *
 * 为什么不能用 spawnSync：它同步阻塞事件循环，两次调用实际串行，两个进程的读-改-写窗口
 * 永远不重叠 —— 并发用例会「无论实现有没有锁都通过」（审校 #152 抓的死测试）。
 */
function runChild(script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`子进程 exit ${code}：${stderr}`))));
  });
}

test('① 两个真进程各写 50 次：一次都不丢，revision 单调递增', async () => {
  const repo = makeRepo();
  try {
    await upsertIssue(repo, { id: 'c1', status: 'RUNNING', hits: 0 });
    const script = `
      import { mutateLedger } from ${JSON.stringify(STORE_URL)};
      for (let i = 0; i < 50; i += 1) {
        await mutateLedger(${JSON.stringify(repo)}, (data) => {
          const row = data.issues.find((item) => String(item.id) === 'c1');
          row.hits = (row.hits || 0) + 1;
        }, { ids: ['c1'] });
        // 随机让出事件循环，逼两个进程的读-改-写窗口真的重叠（串行跑出来的 100 不算证据）。
        await new Promise((r) => setTimeout(r, Math.random() * 3));
      }
    `;
    await Promise.all([runChild(script), runChild(script)]);

    const row = await getIssue(repo, 'c1');
    assert.equal(row.hits, 100, `并发自增不许丢：期望 100，实际 ${row.hits}`);
    const { revision } = await loadIssues(repo);
    assert.ok(revision >= 100, `每次落盘都该 bump revision：${revision}`);
    assert.ok(!readdirSync(join(repo, CONCERTO_DIR)).includes(LEDGER_LOCK_FILE), '锁文件用完要删掉');
  } finally { cleanup(repo); }
});

test('② 声明之外被别路改过 → LEDGER_WRITE_CONFLICT，本次不落盘', async () => {
  const repo = makeRepo();
  try {
    await upsertIssue(repo, { id: 'c1', status: 'RUNNING', report: 'orig' });
    await upsertIssue(repo, { id: 'c2', status: 'RUNNING' });
    const revBefore = (await loadIssues(repo)).revision;
    await assert.rejects(
      () => mutateLedger(repo, async (data) => {
        data.issues.find((i) => String(i.id) === 'c1').report = 'mine';
        // 旁路写（#163 一实体一文件后没有整表可覆盖了）：绕过本锁直接改 c2 的实体文件，
        // 正是要防的那种插队 —— drift 靠 stat + 定向重读抓住它。
        const file = join(repo, CONCERTO_DIR, 'issues', 'c2.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.status = 'DONE';
        raw.sneaked = true;
        fs.writeFileSync(file, JSON.stringify(raw, null, 2));
      }, { ids: ['c1'] }),
      (error) => {
        assert.equal(error.code, 'LEDGER_WRITE_CONFLICT');
        assert.deepEqual(error.ids, ['c2'], `冲突条目应是声明之外的 c2：${JSON.stringify(error.ids)}`);
        return true;
      },
    );
    const after = await getIssue(repo, 'c1');
    assert.equal(after.report, 'orig', '冲突时本次改动不许落盘');
    // #163：mutate 自己一个字节都没落盘 —— c2 的 sneaked 是旁路写自己留在盘上的（外部写的物理事实），
    // mutate 要证明的是它没把任何 fn 改动写出去：revision 不动即可。
    const meta = JSON.parse(fs.readFileSync(join(repo, CONCERTO_DIR, 'issues', '_meta.json'), 'utf8'));
    assert.equal(meta.revision, revBefore, '冲突时 revision 不许 bump');
    assert.equal(JSON.parse(fs.readFileSync(join(repo, CONCERTO_DIR, 'issues', 'c1.json'), 'utf8')).report, 'orig');
  } finally { cleanup(repo); }
});

test('③ fn 没改动 → 不落盘、revision 不动', async () => {
  const repo = makeRepo();
  try {
    await upsertIssue(repo, { id: 'c1', status: 'RUNNING' });
    const before = (await loadIssues(repo)).revision;
    const value = await mutateLedger(repo, (data) => {
      assert.ok(data.issues.some((i) => i.id === 'c1'), 'fn 拿到的是最新快照');
      return 'noop';
    }, { ids: ['c1'] });
    assert.equal(value, 'noop');
    assert.equal((await loadIssues(repo)).revision, before, '空改动不该 bump revision');
  } finally { cleanup(repo); }
});

test('④ 「已落地」谓词只剩一份：DONE / mergeCommit / 副本已拆都认', async () => {
  assert.equal(isLanded({ status: 'DONE' }), true);
  assert.equal(isLanded({ status: 'REVIEW', mergeCommit: 'abc1234' }), true, 'mergeCommit 在册 = 已落地（settle 还没写 DONE 的窗口）');
  assert.equal(isLanded({ status: 'REVIEW' }), false);
  assert.equal(isLanded(null), false);

  const defining = readdirSync(join(ROOT, 'lib'))
    .filter((name) => name.endsWith('.js'))
    .filter((name) => /function\s+isLanded\s*\(/.test(readFileSync(join(ROOT, 'lib', name), 'utf8')));
  assert.deepEqual(defining, ['concerto-store.js'], `isLanded 只许定义一次，实际：${defining.join(',')}`);

  // 副本已拆（空壳）+ 中断窗口（mergeCommit 在册、status 仍 REVIEW）：文案必须说清中断窗口。
  // #210 审校②：这条回执由工具层接手自动收尾（settleAlreadyMerged），闸内部不许再塞人工命令 ——
  // 塞了就和下一行「台账已按此收尾为 DONE」自相矛盾。
  const repo = makeRepo('cs-shell152-');
  try {
    const shell = join(repo, '..', `${repo.split(/[\\/]/).pop()}-shell`);
    fs.mkdirSync(shell, { recursive: true });
    await upsertIssue(repo, { id: '9', status: 'REVIEW', worktree: shell, mergeCommit: 'deadbeefcafe' });
    // #214：空壳判定（lib/concerto-gates-merge.js:167）排在漂移/判据/测试**任何**闸之前，这条路径
    // 一条 git 都不该发 —— 替身按「收到命令就算用例失败」作答。老写法 `async () => ({ code: 0 })`
    // 不问命令就回成功，等于给「闸门口就收手」这件事配了个永远不被调用的证词（实测它一次都没被调）。
    const seen = [];
    const res = await mergeWorkspace({
      issue: await getIssue(repo, '9'),
      dir: repo,
      runCommand: async (command) => {
        seen.push(Array.isArray(command) ? command.join(' ') : String(command));
        assert.fail(`空壳副本在闸门口就该收手，不该发命令：${seen.join(' | ')}`);
      },
    });
    assert.equal(seen.length, 0, `空壳路径不发命令，实际：${seen.join(' | ')}`);
    assert.equal(res.code, 'ALREADY_MERGED');
    assert.match(res.reason, /空壳/);
    assert.match(res.reason, /已落地但未结案/);
    assert.doesNotMatch(res.reason, /code_op set id=9 status=DONE/);
    cleanup(shell);
  } finally { cleanup(repo); }
});

test('⑤ settleIssue 第二次写失败：回执说清「已结案、标记没写入」而不是谎报未落地', async () => {
  const repo = makeRepo('cs-settle152-');
  const realRename = fs.renameSync;
  try {
    const git = spawnSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { encoding: 'utf8' });
    assert.equal(git.status, 0, `git init 失败：${git.stderr}`);
    // #227：结算现在硬验报告里的提交号 —— 这个夹具必须给一个**真能解析**的 sha，
    // 否则它会先被 REPORT_SHA_UNVERIFIED 拒掉，压根走不到「第二次写失败」这一段。
    const seed = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { encoding: 'utf8' });
    assert.equal(seed.status, 0, `git commit 失败：${seed.stderr}`);
    const sha = spawnSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    assert.match(sha, /^[0-9a-f]{7,40}$/);
    await upsertIssue(repo, { id: '7', status: 'RUNNING' });
    await appendProgress(repo, '7', 'before');
    // 按**内容**判定是哪一段写，不数 rename 次数（#163 一审：计数会随落盘次数变化静默漂移）；
    // 第二次写（写 reportUnverified 那一笔）的实体内容里必然带这个字段名。
    const blocked = [];
    fs.renameSync = (from, to, ...rest) => {
      let text = '';
      try { text = fs.readFileSync(from, 'utf8'); } catch { /* rename 源读不了就照常放行 */ }
      if (String(text).includes('reportUnverified')) {
        blocked.push(String(to));
        const error = new Error('EPERM: injected');
        error.code = 'EPERM';
        throw error;
      }
      return realRename(from, to, ...rest);
    };
    const res = await settleIssue(repo, '7', { ok: true, merged: true, report: `改完，提交 ${sha}（测试全绿）` });
    fs.renameSync = realRename;
    // 拦住的只可能是那一个实体文件（writeAtomic 会重试一次，所以是 1~2 次），且都指向 7.json。
    assert.ok(blocked.length >= 1, '必须真的拦住第二次写');
    assert.ok(blocked.every((p) => p.endsWith(join('issues', '7.json'))), `只许拦 reportUnverified 那笔写：${JSON.stringify(blocked)}`);
    assert.equal(res.ok, true, `结算本身应成功：${JSON.stringify(res)}`);
    assert.equal(res.status, 'DONE');
    assert.match(String(res.note ?? ''), /已结算为 DONE/, `回执必须说清已结案：${res.note}`);
    assert.match(String(res.note ?? ''), /reportUnverified/, `回执必须点名没写入的字段：${res.note}`);
    const row = await getIssue(repo, '7');
    assert.equal(row.status, 'DONE', '第一次写已经落盘，状态不许回退');
    assert.equal(row.reportUnverified, undefined, '第二次写确实没落盘');
  } finally {
    fs.renameSync = realRename;
    cleanup(repo);
  }
});

test('⑥ 锁建不出来（ACL/只读盘报 EACCES）→ 小预算重试后仍 = 真写故障，有界地 LEDGER_WRITE_FAILED', async () => {
  const repo = makeRepo('cs-lockclass157-');
  const realMkdir = fs.mkdirSync;
  let mkdirCalls = 0;
  // #248：判「没等满预算」只看注入退避被请求了几次，不看墙钟耗时（#245 同口径）。
  const backoffs = [];
  const sleep = async (ms) => { backoffs.push(ms); };
  try {
    // 真写故障的形态：`mkdirSync` 在锁路径上报 EACCES。它**不是** EEXIST，所以既不是「被占」
    // （不许重试到锁超时），也不是「别人刚释放」（不许立刻重抢）。
    // #352：EACCES 同时也是 Windows 上 delete-pending/扫描器短暂占用的码，所以原语会先用**小预算**
    // 重试几轮再判真故障 —— 判据从「一次就定性」改成「有界重试后仍定性为写故障」。
    fs.mkdirSync = (p, ...rest) => {
      if (String(p).endsWith(LEDGER_LOCK_FILE)) {
        mkdirCalls += 1;
        const error = new Error(`EACCES: permission denied, mkdir '${p}'`);
        error.code = 'EACCES';
        throw error;
      }
      return realMkdir(p, ...rest);
    };
    await assert.rejects(
      () => mutateLedger(repo, () => {}, { ids: [], sleep }),
      (error) => {
        assert.equal(error.code, 'LEDGER_WRITE_FAILED', `盘写不了不许伪装成锁超时：${error.code}`);
        assert.match(String(error.reason ?? ''), /EACCES/, `原因里要保留原始 errno：${error.reason}`);
        assert.match(String(error.reason ?? ''), new RegExp(LEDGER_LOCK_FILE.replaceAll('.', '\\.')), `原因里要带锁路径：${error.reason}`);
        return true;
      },
    );
    assert.ok(mkdirCalls >= 5, `共享冲突要真试过几轮再判死：mkdirSync 至少 5 次，实际 ${mkdirCalls} 次`);
    assert.ok(mkdirCalls <= 12, `重试预算必须有界（400ms/封顶 200ms）：mkdirSync 实际 ${mkdirCalls} 次`);
    assert.equal(backoffs.length, 0, `建目录阶段还不该进等锁退避（那是另一条预算），实际请求了 [${backoffs.join('、')}]ms`);
  } finally {
    fs.mkdirSync = realMkdir;
    cleanup(repo);
  }
});

test('⑦ 盘写不了（mkdir 报 ENOSPC，非 EEXIST）= 真写故障 → 毫秒级 LEDGER_WRITE_FAILED，不进重试循环', async () => {
  const repo = makeRepo('cs-lockwrite157-');
  const realMkdir = fs.mkdirSync;
  let mkdirCalls = 0;
  // #248：与 ⑥ 同口径，注入退避计数代替挂钟耗时断言。
  const backoffs = [];
  const sleep = async (ms) => { backoffs.push(ms); };
  try {
    // EROFS / ENOSPC 的真实形态：mkdirSync 因盘写不了而失败。它不是 EEXIST —— 竞争判据只认 EEXIST，
    // 所以既不该当「锁被占」重试到超时，也不该当「别人刚释放」立刻重抢，只能立即定性为写故障。
    fs.mkdirSync = (p, ...rest) => {
      if (String(p).endsWith(LEDGER_LOCK_FILE)) {
        mkdirCalls += 1;
        const error = new Error(`ENOSPC: no space left on device, mkdir '${p}'`);
        error.code = 'ENOSPC';
        throw error;
      }
      return realMkdir(p, ...rest);
    };
    await assert.rejects(
      () => mutateLedger(repo, () => {}, { ids: [], sleep }),
      (error) => {
        assert.equal(error.code, 'LEDGER_WRITE_FAILED', `盘写不了不许伪装成锁超时：${error.code}`);
        assert.match(String(error.reason ?? ''), /ENOSPC/, `原因里要保留原始 errno：${error.reason}`);
        assert.match(String(error.reason ?? ''), new RegExp(LEDGER_LOCK_FILE.replaceAll('.', '\\.')), `原因里要带路径：${error.reason}`);
        return true;
      },
    );
    assert.equal(backoffs.length, 0, `真写故障毫秒级定性，退避一次都不该被请求，实际请求了 [${backoffs.join('、')}]ms`);
    assert.equal(mkdirCalls, 1, `非 EEXIST 不进重试循环：mkdirSync 该只调 1 次，实际 ${mkdirCalls} 次`);
  } finally {
    fs.mkdirSync = realMkdir;
    cleanup(repo);
  }
});

test('⑦b 撞 EEXIST 后对方立刻释放（stat 空窗）→ 立刻重抢成功，不睡一轮也不误报写故障', async () => {
  const repo = makeRepo('cs-lockrace157-');
  const realMkdir = fs.mkdirSync;
  const realStat = fs.statSync;
  let mkdirCalls = 0;
  const backoffs = [];
  try {
    // 真并发现场：mkdir 撞到对方持锁报 EEXIST，对方几微秒内删锁，紧接着 stat 空窗报 ENOENT。
    // 这不是写故障 —— 立即再抢一把必须成功，而不是抛 LEDGER_WRITE_FAILED。
    fs.mkdirSync = (p, ...rest) => {
      if (String(p).endsWith(LEDGER_LOCK_FILE)) {
        mkdirCalls += 1;
        if (mkdirCalls === 1) {
          const error = new Error(`EEXIST: file already exists, mkdir '${p}'`);
          error.code = 'EEXIST';
          throw error;
        }
      }
      return realMkdir(p, ...rest);
    };
    fs.statSync = (p, ...rest) => {
      if (String(p).endsWith(LEDGER_LOCK_FILE)) {
        const error = new Error(`ENOENT: no such file or directory, stat '${p}'`);
        error.code = 'ENOENT';
        throw error;
      }
      return realStat(p, ...rest);
    };
    // #245：退避注入计数。判「没睡一轮」只看它被请求了几次 —— 用「总耗时 < N ms」判在全量并发
    // （进程被调度饿住）时会假红，合并闸随即白跑一整轮测试。
    const row = await mutateLedger(repo, (data) => {
      const item = { id: 'c1', status: 'RUNNING' };
      data.issues = [...(data.issues ?? []), item];
      return item;
    }, { ids: ['c1'], sleep: async (ms) => { backoffs.push(ms); } });
    assert.equal(backoffs.length, 0, `刚被释放时立刻重抢，退避一次都不该被请求，实际请求了 [${backoffs.join('、')}]ms`);
    assert.equal(row.status, 'RUNNING', '释放窗口里拿不到锁就误报写故障会把正常写入打回');
    assert.equal(mkdirCalls, 2, `该在第一次 EEXIST 后立刻再抢一把，实际 ${mkdirCalls} 次`);
    const data = await loadIssues(repo);
    assert.equal(data.revision, 1, `写入应正常落盘并 bump revision，实际 revision=${data.revision}`);
    assert.ok(!readdirSync(join(repo, CONCERTO_DIR)).includes(LEDGER_LOCK_FILE), '锁用完要删掉');
  } finally {
    fs.mkdirSync = realMkdir;
    fs.statSync = realStat;
    cleanup(repo);
  }
});

test('⑧ 锁目录在盘上（别的进程持锁）→ 重试到 LEDGER_LOCK_TIMEOUT，别人的锁不删', async () => {
  const repo = makeRepo('cs-lockheld157-');
  const lock = join(repo, CONCERTO_DIR, LEDGER_LOCK_FILE);
  // #443：持有人必须是**真活着**的进程。以前这里写 `pid: 1` 只是占位（原语不判活），
  // 现在「持有人已死」是接管判据，占位 pid 会让这条用例改成在测「接管」而不是「等」。
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: holder.pid, at: new Date().toISOString(), token: 'other' }));
    await assert.rejects(
      () => upsertIssue(repo, { id: 'c1', status: 'RUNNING' }),
      (error) => {
        assert.equal(error.code, 'LEDGER_LOCK_TIMEOUT', `竞争分支不该被改成写故障：${error.code}`);
        assert.equal(error.lockPath, lock, '超时错误仍要带 lockPath');
        return true;
      },
    );
    assert.ok(fs.existsSync(lock), '别人的锁不许被删');
  } finally {
    holder.kill('SIGKILL');
    cleanup(repo);
  }
});

test('⑨ 旧版锁文件（未超龄）→ 同样按占用等待到 LEDGER_LOCK_TIMEOUT（升级兼容：老 `.lock` 不许把路死锁、也不许立刻抢）', async () => {
  const repo = makeRepo('cs-locklegacy157-');
  const lock = join(repo, CONCERTO_DIR, LEDGER_LOCK_FILE);
  try {
    fs.mkdirSync(dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: 1, at: new Date().toISOString(), token: 'other' }));
    await assert.rejects(
      () => upsertIssue(repo, { id: 'c1', status: 'RUNNING' }),
      (error) => error.code === 'LEDGER_LOCK_TIMEOUT',
    );
    assert.ok(fs.existsSync(lock), '未超龄的旧版锁文件不许被删');
  } finally { cleanup(repo); }
});

// ── #443：上面 ①…⑨ 钉的是「锁的机制」，这三条钉的是「别的写者真的没被吞」与「持锁进程崩了台账不会死」。
// 三条都必须真子进程：同进程 Promise.all 共用一把内存锁，证明不了跨进程互斥。

test('⑩ 两个真进程并发写**不同 id**：两条都在，谁也别吞谁', async () => {
  const repo = makeRepo('cs-443-diffid-');
  try {
    await upsertIssue(repo, { id: 'a', status: 'RUNNING', hits: 0 });
    await upsertIssue(repo, { id: 'b', status: 'RUNNING', hits: 0 });
    const worker = (id) => `
      import { mutateLedger } from ${JSON.stringify(STORE_URL)};
      for (let i = 0; i < 25; i += 1) {
        await mutateLedger(${JSON.stringify(repo)}, (data) => {
          data.issues.find((item) => String(item.id) === ${JSON.stringify(id)}).hits += 1;
        }, { ids: [${JSON.stringify(id)}] });
        await new Promise((r) => setTimeout(r, Math.random() * 3));
      }
    `;
    await Promise.all([runChild(worker('a')), runChild(worker('b'))]);
    const a = await getIssue(repo, 'a');
    const b = await getIssue(repo, 'b');
    assert.equal(a.hits, 25, `a 的 25 次写入不许丢：实际 ${a.hits}`);
    assert.equal(b.hits, 25, `b 的 25 次写入不许丢：实际 ${b.hits}`);
    assert.equal(a.status, 'RUNNING', 'a 的其它字段不许被 b 的写吞掉');
    assert.equal(b.status, 'RUNNING', 'b 的其它字段不许被 a 的写吞掉');
  } finally { cleanup(repo); }
});

test('⑪ 两个真进程并发写**同一 id 的不同字段**：两个字段都在（丢一个 = 读-改-写覆盖）', async () => {
  const repo = makeRepo('cs-443-sameid-');
  try {
    await upsertIssue(repo, { id: 'c1', status: 'RUNNING', body: '施工单原文' });
    const worker = (field) => `
      import { mutateLedger } from ${JSON.stringify(STORE_URL)};
      for (let i = 0; i < 25; i += 1) {
        await mutateLedger(${JSON.stringify(repo)}, (data) => {
          data.issues.find((item) => String(item.id) === 'c1')[${JSON.stringify(field)}] = i;
          // 在临界区里停 5ms：把读-改-写窗口撑到「两个进程必然撞上」——
          // 没有锁时后写的会把先写的那个字段一起丢掉，这条夹具才真的能红（#152 的死测试教训）。
          return new Promise((r) => setTimeout(r, 5));
        }, { ids: ['c1'] });
        await new Promise((r) => setTimeout(r, Math.random() * 3));
      }
    `;
    await Promise.all([runChild(worker('alpha')), runChild(worker('beta'))]);
    const row = await getIssue(repo, 'c1');
    assert.equal(row.alpha, 24, `A 写的字段不许丢：实际 ${row.alpha}`);
    assert.equal(row.beta, 24, `B 写的字段不许丢：实际 ${row.beta}`);
    assert.equal(row.body, '施工单原文', '谁都不许顺手改 body');
  } finally { cleanup(repo); }
});

test('⑫ 持锁子进程被真 SIGKILL：别的写者在等锁预算内拿到锁并写成功', async () => {
  const repo = makeRepo('cs-443-kill-');
  const lock = join(repo, CONCERTO_DIR, LEDGER_LOCK_FILE);
  try {
    await upsertIssue(repo, { id: 'c1', status: 'RUNNING' });
    // 持锁的必须是一个**真子进程**：它拿到锁后就不再让出（永不落定的 Promise），
    // 然后被 SIGKILL —— 这正是「写者崩在临界区里」的现场，锁目录会留在盘上。
    const holder = `
      import { withFileLock } from ${JSON.stringify(FSLOCK_URL)};
      await withFileLock(${JSON.stringify(lock)}, async () => {
        process.stdout.write('held\\n');
        await new Promise(() => {});
      }, { code: 'LEDGER_LOCK_TIMEOUT' });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', holder], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`持锁子进程 5s 内没拿到锁：${out}`)), 5000);
      child.stdout.on('data', (chunk) => {
        out += chunk;
        if (out.includes('held')) { clearTimeout(timer); resolve(); }
      });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('exit', () => { clearTimeout(timer); reject(new Error(`持锁子进程提前退出：${out}`)); });
    });
    const owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));
    assert.equal(owner.pid, child.pid, '锁里记的持有人就是这个子进程');

    const exited = new Promise((resolve) => child.on('exit', resolve));
    child.kill('SIGKILL');
    await exited;
    assert.ok(fs.existsSync(lock), '崩掉的持锁进程把锁留在盘上（要接管的就是这一把）');

    const started = Date.now();
    await upsertIssue(repo, { id: 'c2', status: 'RUNNING' });
    const spent = Date.now() - started;
    assert.ok(spent < 3000, `接管要在一个等锁预算（默认 2000ms）内完成，实际花了 ${spent}ms`);
    assert.equal((await getIssue(repo, 'c2')).status, 'RUNNING');
    assert.ok(!readdirSync(join(repo, CONCERTO_DIR)).includes(LEDGER_LOCK_FILE), '接管完锁要清掉');
  } finally { cleanup(repo); }
});
