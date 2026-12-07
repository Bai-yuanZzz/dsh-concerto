import './helpers/coordinate-home.mjs';
// #152：台账写链的收口用例。四条各自钉一个机制，不再靠「读代码觉得对」：
// ① 两个真进程并发自增，一次都别丢（旧实现 load→改→整表回写会丢）；
// ② fn 声明之外有人改了台账 → LEDGER_WRITE_CONFLICT，且本次一个字都不落盘；
// ③ fn 没改动 → 不落盘、revision 不动（拒绝的写不假装成功）；
// ④ 「已落地」谓词只有 studio-store 一份，三种形态（DONE / 有 mergeCommit / 副本已拆）都认；
// ⑤ 结算第二次写失败要在回执里说清；
// ⑥ 建锁失败按「锁文件是否存在」分类：stat 报非 ENOENT（目录不可读/不可写）→ 原错误外抛；
// ⑦ 「盘上没锁 + 'wx' 建不出来」= 真写故障（只读盘/满盘）→ 一次立即确认后 LEDGER_WRITE_FAILED；
// ⑧ 别人刚好释放（EEXIST 后 stat 空窗）→ 立即确认拿到锁，不误报；
// ⑨ 锁文件在盘上 → 照旧重试到 LEDGER_LOCK_TIMEOUT（竞争分支不许被改坏）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  LEDGER_LOCK_FILE, STUDIO_DIR, appendProgress, getIssue, isLanded, loadIssues,
  mutateLedger, saveIssues, upsertIssue,
} from '../lib/studio-store.js';
import { settleIssue } from '../lib/studio-dispatch-land.js';
import { mergeWorkspace } from '../lib/studio-gates-merge.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STORE_URL = pathToFileURL(join(ROOT, 'lib', 'studio-store.js')).href;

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
    assert.ok(!readdirSync(join(repo, STUDIO_DIR)).includes(LEDGER_LOCK_FILE), '锁文件用完要删掉');
  } finally { cleanup(repo); }
});

test('② 声明之外被别路改过 → LEDGER_WRITE_CONFLICT，本次不落盘', async () => {
  const repo = makeRepo();
  try {
    await upsertIssue(repo, { id: 'c1', status: 'RUNNING', report: 'orig' });
    await upsertIssue(repo, { id: 'c2', status: 'RUNNING' });
    await assert.rejects(
      () => mutateLedger(repo, async (data) => {
        data.issues.find((i) => String(i.id) === 'c1').report = 'mine';
        // 旁路写：绕过本锁直接整表落盘，正是要防的那种插队。
        const { issues } = await loadIssues(repo);
        await saveIssues(repo, { ...data, issues: [...issues, { id: 'c2', status: 'DONE', sneaked: true }] });
      }, { ids: ['c1'] }),
      (error) => {
        assert.equal(error.code, 'LEDGER_WRITE_CONFLICT');
        assert.deepEqual(error.ids, ['c2'], `冲突条目应是声明之外的 c2：${JSON.stringify(error.ids)}`);
        return true;
      },
    );
    const after = await getIssue(repo, 'c1');
    assert.equal(after.report, 'orig', '冲突时本次改动不许落盘');
    assert.equal((await getIssue(repo, 'c2')).sneaked, undefined, '冲突时也不许把 fn 里的旁路内容写进去');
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
  assert.deepEqual(defining, ['studio-store.js'], `isLanded 只许定义一次，实际：${defining.join(',')}`);

  // 副本已拆（空壳）+ 中断窗口（mergeCommit 在册、status 仍 REVIEW）：文案必须给出人工收尾命令。
  const repo = makeRepo('cs-shell152-');
  try {
    const shell = join(repo, '..', `${repo.split(/[\\/]/).pop()}-shell`);
    fs.mkdirSync(shell, { recursive: true });
    await upsertIssue(repo, { id: '9', status: 'REVIEW', worktree: shell, mergeCommit: 'deadbeefcafe' });
    const res = await mergeWorkspace({ issue: await getIssue(repo, '9'), dir: repo, runCommand: async () => ({ code: 0, stdout: '', stderr: '' }) });
    assert.equal(res.code, 'ALREADY_MERGED');
    assert.match(res.reason, /空壳/);
    assert.match(res.reason, /已落地但未结案/);
    assert.match(res.reason, /code_op set id=9 status=DONE/);
    cleanup(shell);
  } finally { cleanup(repo); }
});

test('⑤ settleIssue 第二次写失败：回执说清「已结案、标记没写入」而不是谎报未落地', async () => {
  const repo = makeRepo('cs-settle152-');
  const realRename = fs.renameSync;
  try {
    const git = spawnSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { encoding: 'utf8' });
    assert.equal(git.status, 0, `git init 失败：${git.stderr}`);
    await upsertIssue(repo, { id: '7', status: 'RUNNING' });
    await appendProgress(repo, '7', 'before');
    // 第一次落盘成功（rename #1），之后的每次 rename 都失败 → 只有第二次写（reportUnverified）挂。
    let calls = 0;
    fs.renameSync = (...args) => {
      calls += 1;
      if (calls > 1) {
        const error = new Error('EPERM: injected');
        error.code = 'EPERM';
        throw error;
      }
      return realRename(...args);
    };
    const res = await settleIssue(repo, '7', { ok: true, merged: true, report: '改了一个不存在的提交 abcdef0' });
    fs.renameSync = realRename;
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

test('⑥ 建锁失败按「锁文件是否存在」分类：不在盘上 → 原错误外抛，不谎报锁被占', async () => {
  const repo = makeRepo('cs-lockclass155-');
  const realOpen = fs.openSync;
  const realStat = fs.statSync;
  try {
    // 模拟 .coordinate 不可写（ACL/只读盘）：openSync 报 EACCES，且锁文件根本不存在。
    // 旧实现按错误码集合把 EACCES 当「锁被占」，重试 50 次后谎报 LEDGER_LOCK_TIMEOUT。
    const denied = () => { const e = new Error('EACCES: injected'); e.code = 'EACCES'; throw e; };
    fs.openSync = denied;
    fs.statSync = (p, ...rest) => (String(p).endsWith(LEDGER_LOCK_FILE) ? denied() : realStat(p, ...rest));
    const started = Date.now();
    await assert.rejects(
      () => mutateLedger(repo, () => {}, { ids: [] }),
      (error) => {
        assert.equal(error.code, 'LEDGER_WRITE_FAILED', `建锁失败不许伪装成锁被占：${error.code}`);
        assert.match(String(error.reason ?? ''), /EACCES/, `原因里要保留原始 errno：${error.reason}`);
        return true;
      },
    );
    assert.ok(Date.now() - started < 1000, '不该为一把不存在的锁重试 1s');
  } finally {
    fs.openSync = realOpen;
    fs.statSync = realStat;
    cleanup(repo);
  }
});

test('⑦ 只读盘/满盘：锁文件不存在却建不出来 → 一次立即确认后 LEDGER_WRITE_FAILED', async () => {
  const repo = makeRepo('cs-lockwrite156-');
  const realOpen = fs.openSync;
  const realStat = fs.statSync;
  let statCalls = 0;
  let openCalls = 0;
  try {
    // EROFS / ENOSPC 的真实形态：openSync(file,'wx') 因盘写不了而失败，压根没建出文件；
    // 紧接着 statSync（纯读）对该路径只能报 ENOENT。旧实现把它当「锁刚被释放」，白等 1s 后谎报超时。
    // 真写故障是持久的：一次立即确认（第二把 'wx'）必然同样失败 → 仍毫秒级定性。
    fs.openSync = (p, ...rest) => {
      if (String(p).endsWith(LEDGER_LOCK_FILE)) {
        openCalls += 1;
        const error = new Error(`ENOSPC: no space left on device, open '${p}'`);
        error.code = 'ENOSPC';
        throw error;
      }
      return realOpen(p, ...rest);
    };
    fs.statSync = (p, ...rest) => {
      if (String(p).endsWith(LEDGER_LOCK_FILE)) statCalls += 1;
      return realStat(p, ...rest);
    };
    const started = Date.now();
    await assert.rejects(
      () => mutateLedger(repo, () => {}, { ids: [] }),
      (error) => {
        assert.equal(error.code, 'LEDGER_WRITE_FAILED', `盘写不了不许伪装成锁超时：${error.code}`);
        assert.match(String(error.reason ?? ''), /ENOSPC/, `原因里要保留原始 errno：${error.reason}`);
        assert.match(String(error.reason ?? ''), /issues\.json\.lock/, `原因里要带路径：${error.reason}`);
        return true;
      },
    );
    assert.ok(Date.now() - started < 1000, '不该为一把不存在的锁重试 1s');
    assert.equal(openCalls, 2, `一次立即确认：openSync 该调 2 次，实际 ${openCalls} 次`);
    assert.ok(statCalls <= 2, `statSync 最多 2 次（不进普通重试循环），实际 ${statCalls} 次`);
  } finally {
    fs.openSync = realOpen;
    fs.statSync = realStat;
    cleanup(repo);
  }
});

test('⑧ 别人刚好释放（EEXIST + stat 空窗）→ 立即确认拿到锁，写入成功', async () => {
  const repo = makeRepo('cs-lockrace156-');
  const realOpen = fs.openSync;
  const realStat = fs.statSync;
  let openCalls = 0;
  try {
    // 真并发现场：'wx' 撞到对方持锁报 EEXIST，对方在几微秒内 unlink，于是 statSync 报 ENOENT。
    // 这不是写故障 —— 立即再试一把必须成功，而不是抛 LEDGER_WRITE_FAILED。
    fs.openSync = (p, ...rest) => {
      if (String(p).endsWith(LEDGER_LOCK_FILE)) {
        openCalls += 1;
        if (openCalls === 1) {
          const error = new Error(`EEXIST: file already exists, open '${p}'`);
          error.code = 'EEXIST';
          throw error;
        }
      }
      return realOpen(p, ...rest);
    };
    fs.statSync = (p, ...rest) => {
      if (String(p).endsWith(LEDGER_LOCK_FILE)) {
        const error = new Error(`ENOENT: no such file or directory, stat '${p}'`);
        error.code = 'ENOENT';
        throw error;
      }
      return realStat(p, ...rest);
    };
    const row = await upsertIssue(repo, { id: 'c1', status: 'RUNNING' });
    assert.equal(row.status, 'RUNNING', '释放窗口里拿不到锁就误报写故障会把正常写入打回');
    assert.equal(openCalls, 2, `该在第一次失败后立即再试一把，实际 ${openCalls} 次`);
    const data = await loadIssues(repo);
    assert.equal(data.revision, 1, `写入应正常落盘并 bump revision，实际 revision=${data.revision}`);
    assert.ok(!readdirSync(join(repo, STUDIO_DIR)).includes(LEDGER_LOCK_FILE), '锁用完要删掉');
  } finally {
    fs.openSync = realOpen;
    fs.statSync = realStat;
    cleanup(repo);
  }
});

test('⑨ 锁文件在盘上（对方持锁）→ 照旧重试到 LEDGER_LOCK_TIMEOUT，不误判写故障', async () => {
  const repo = makeRepo('cs-lockheld156-');
  const lock = join(repo, STUDIO_DIR, LEDGER_LOCK_FILE);
  try {
    fs.mkdirSync(dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: 1, at: new Date().toISOString(), token: 'other' }));
    await assert.rejects(
      () => upsertIssue(repo, { id: 'c1', status: 'RUNNING' }),
      (error) => {
        assert.equal(error.code, 'LEDGER_LOCK_TIMEOUT', `竞争分支不该被改成写故障：${error.code}`);
        assert.equal(error.lockPath, lock, '超时错误仍要带 lockPath');
        return true;
      },
    );
    assert.ok(fs.existsSync(lock), '别人的锁不许被删');
  } finally { cleanup(repo); }
});
