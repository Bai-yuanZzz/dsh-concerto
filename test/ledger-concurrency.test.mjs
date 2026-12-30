import './helpers/coordinate-home.mjs';
// #434：台账「跨进程写入」的真进程证据（两个 node 进程，不是 worker_threads、不是同进程 promise）。
// ① 不同实体：A 只写 e1、B 只写 e2，两条都得在，谁的内容都不许丢（#163 一实体一文件后本该如此，
//    但此前没有真进程用例证明过）；
// ② 同一实体：两进程同时往 e1 追加，一条都不许丢 —— 这条才是目录锁的真正判据。
//
// 丢失判据不用 progress：`normalizeProgress` 把它截到 MAX_PROGRESS=20 条，拿它数丢失永远「通过」。
// 所以子进程写一个不被截断的 `hits` 计数器 + 自定义无上限 `log` 数组，progress 只作形状断言。
// 同类用例不重复造：同一实体的计数器已由 test/ledger-mutate.test.mjs ① 覆盖；本文件补的是
// 不同实体、revision 的精确对账，以及 recovery / 坏文件 / 锁残留 / 告警这些形状断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CONCERTO_DIR, LEDGER_LOCK_FILE, MAX_PROGRESS, loadIssues, upsertIssue,
} from '../lib/concerto-store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const STORE_URL = pathToFileURL(join(ROOT, 'lib', 'concerto-store.js')).href;
const WRITES = 50;

function makeRepo() {
  return mkdtempSync(join(tmpdir(), 'cs-conc434-'));
}

function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows 偶发占用 */ }
}

/**
 * 起一个真 node 进程写台账，回它每次落盘前读到的 revision。
 * 必须 spawn 后并行等：spawnSync 会同步阻塞事件循环，两次调用实际串行，读-改-写窗口永不重叠，
 * 用例会「不管实现有没有锁都通过」（#152 抓过的死测试）。
 */
function runChild({ repo, id, tag }) {
  const script = `
    import { appendProgressOn, loadIssues, mutateLedger } from ${JSON.stringify(STORE_URL)};
    const seen = [];
    for (let i = 0; i < ${WRITES}; i += 1) {
      await mutateLedger(${JSON.stringify(repo)}, (data) => {
        const row = data.issues.find((item) => String(item.id) === ${JSON.stringify(id)});
        if (!row) throw new Error('台账里没有 ' + ${JSON.stringify(id)});
        row.hits = (row.hits || 0) + 1;
        row.log = [...(row.log || []), ${JSON.stringify(tag)} + ':' + i];
        appendProgressOn(data, ${JSON.stringify(id)}, ${JSON.stringify(tag)} + ':' + i);
        seen.push(data.revision);
      }, { ids: [${JSON.stringify(id)}] });
      // 随机让出事件循环，逼两个进程的读-改-写窗口真的重叠。
      await new Promise((r) => setTimeout(r, Math.random() * 3));
    }
    process.stdout.write(JSON.stringify({ seen, revision: (await loadIssues(${JSON.stringify(repo)})).revision }));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`子进程 exit ${code}：${stderr || stdout}`));
      // 子进程 stderr 非空 = 台账自己报了坏文件 / 解析失败之类的告警（drift 会直接抛，走上面那条）。
      assert.equal(stderr.trim(), '', `子进程不许有告警：${stderr}`);
      return resolve(JSON.parse(stdout));
    });
  });
}

/** 落盘形状：没有 recovery 兜底文件、没有留档的坏实体文件、锁用完删掉。 */
function assertCleanLedger(repo) {
  const entityDir = join(repo, CONCERTO_DIR, 'issues');
  const files = readdirSync(entityDir);
  assert.deepEqual(files.filter((f) => f.includes('recovery-')), [], '不该有 recovery 兜底文件');
  assert.deepEqual(files.filter((f) => f.includes('.bad-')), [], '不该有留档的坏实体文件');
  assert.ok(!readdirSync(join(repo, CONCERTO_DIR)).includes(LEDGER_LOCK_FILE), '锁用完要删掉');
}

/** revision 每写一次必须涨：子进程自己每次读到的 revision 严格递增，且终值 == 起点 + 写入次数。 */
function assertRevision(repo, results, rev0) {
  for (const { seen } of results) {
    for (let i = 1; i < seen.length; i += 1) {
      assert.ok(seen[i] > seen[i - 1], `revision 必须单调递增：${seen[i - 1]} → ${seen[i]}`);
    }
  }
  const expected = rev0 + WRITES * results.length;
  return loadIssues(repo).then(({ revision }) => {
    assert.equal(revision, expected, `revision 精确对账（起点 ${rev0} + ${WRITES * results.length} 次写）：实际 ${revision}`);
  });
}

function progressOf(row) {
  return (row.progress || []).map((p) => (typeof p === 'string' ? p : p?.text));
}

test('① 两个真进程写不同实体各 50 次：两条都在、一条不丢、revision 精确对账', async () => {
  const repo = makeRepo();
  try {
    await upsertIssue(repo, { id: 'e1', status: 'RUNNING', hits: 0 });
    await upsertIssue(repo, { id: 'e2', status: 'RUNNING', hits: 0 });
    const rev0 = (await loadIssues(repo)).revision;

    const results = await Promise.all([
      runChild({ repo, id: 'e1', tag: 'A' }),
      runChild({ repo, id: 'e2', tag: 'B' }),
    ]);

    const { issues } = await loadIssues(repo);
    const e1 = issues.find((i) => String(i.id) === 'e1');
    const e2 = issues.find((i) => String(i.id) === 'e2');
    assert.ok(e1 && e2, '两个实体都必须在台账里（不许丢整个实体）');
    assert.equal(e1.hits, WRITES, `e1 该收到 ${WRITES} 次写，实际 ${e1.hits}`);
    assert.equal(e2.hits, WRITES, `e2 该收到 ${WRITES} 次写，实际 ${e2.hits}`);
    // 逐条对账：内容一条不少、也没有被重复落盘。
    const expect = (tag) => Array.from({ length: WRITES }, (_, i) => `${tag}:${i}`).sort();
    assert.deepEqual([...e1.log].sort(), expect('A'), 'e1 的 50 条写入必须一条不少、不多');
    assert.deepEqual([...e2.log].sort(), expect('B'), 'e2 的 50 条写入必须一条不少、不多');

    await assertRevision(repo, results, rev0);
    assert.equal(progressOf(e1).length, MAX_PROGRESS, 'progress 按 MAX_PROGRESS 截断（正确性判据在 log 上）');
    assert.equal(new Set(progressOf(e1)).size, MAX_PROGRESS, 'progress 不许有重复条目');
    assertCleanLedger(repo);
  } finally { cleanup(repo); }
});

test('② 两个真进程同时写同一实体各 50 次：计数器恰好 100、revision 精确对账', async () => {
  const repo = makeRepo();
  try {
    await upsertIssue(repo, { id: 'e1', status: 'RUNNING', hits: 0 });
    const rev0 = (await loadIssues(repo)).revision;

    const results = await Promise.all([
      runChild({ repo, id: 'e1', tag: 'A' }),
      runChild({ repo, id: 'e1', tag: 'B' }),
    ]);

    const row = (await loadIssues(repo)).issues.find((i) => String(i.id) === 'e1');
    assert.equal(row.hits, WRITES * 2, `同一行并发自增不许丢：期望 ${WRITES * 2}，实际 ${row.hits}`);
    const expect = [...Array.from({ length: WRITES }, (_, i) => `A:${i}`), ...Array.from({ length: WRITES }, (_, i) => `B:${i}`)].sort();
    assert.deepEqual([...row.log].sort(), expect, '100 条写入一条不少、不多（丢更新会在这里缺条目）');

    await assertRevision(repo, results, rev0);
    assert.equal(progressOf(row).length, MAX_PROGRESS, 'progress 按 MAX_PROGRESS 截断');
    assert.equal(new Set(progressOf(row)).size, MAX_PROGRESS, 'progress 不许有重复条目');
    assertCleanLedger(repo);
  } finally { cleanup(repo); }
});
