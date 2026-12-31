/**
 * #472 A2a：台账单写者（写者身份 + 请求级幂等键 + 锁内 redo 日志）。
 * 覆盖 docs/design/a2-writer.md §五 的 1、3、4、6、7、8、9、11、16 九条 + §三.6 静态判据。
 * 并发必须 child_process 起真 node 进程（工作区规则：改动闸/校验走真实执行边界）。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CONCERTO_DIR, LEDGER_LOCK_FILE, mutateLedger } from '../lib/concerto-store.js';
import { COORDINATE_DIR, childEnv } from './helpers/coordinate-home.mjs';
import {
  appliedDir, appliedFiles, digestText, readApplied, readEntity, readMeta, seedRepo, writeEntity, writePending,
} from './fixtures/ledger-writer/pending.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKER = join(ROOT, 'test', 'fixtures', 'ledger-writer', 'worker.mjs');

function makeRepo(tag = 'a2') {
  return mkdtempSync(join(tmpdir(), `cs-a2-${tag}-`));
}

function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows 偶发占用 */ }
}

function runWorker(cfg) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv({ LEDGER_WRITER_CFG: JSON.stringify(cfg) }),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`子进程 exit ${code}：${stderr || stdout}`));
      return resolve(JSON.parse(stdout));
    });
  });
}

const baseIssue = (id, extra = {}) => ({ id: String(id), title: `t${id}`, status: 'READY', progress: [], ...extra });

// ① 并发：两个真 node 进程各写 50 次（带 key）→ 100 次全部生效、revision +100、无丢更新、无重复追加。
test('① 并发双进程 keyed 各 50 次：100 次全生效，revision 严格 +100，无丢无重', async () => {
  const repo = makeRepo('c');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { hits: 0, log: [] })], revision: 1 });
    await Promise.all([
      runWorker({ repo, mode: 'keyed', count: 50, id: '1', tag: 'a', keyPrefix: 'c1' }),
      runWorker({ repo, mode: 'keyed', count: 50, id: '1', tag: 'b', keyPrefix: 'c2' }),
    ]);
    const meta = readMeta(repo);
    assert.equal(meta.revision, 101, 'revision 必须严格 +100');
    const issue = JSON.parse(readEntity(repo, '1'));
    assert.equal(issue.hits, 100, '两次进程的写入一次都不许丢');
    assert.equal(issue.log.length, 100);
    assert.equal(new Set(issue.log).size, 100, '不许有重复 log（fn 只跑一次）');
    const files = readdirSync(appliedDir(repo));
    assert.equal(files.length, 100, '每次 keyed 写留一条 applied 记录');
    for (const name of files) {
      const rec = JSON.parse(readFileSync(join(appliedDir(repo), name), 'utf8'));
      assert.equal(rec.status, 'applied', `${name} 必须已翻 applied`);
    }
  } finally { cleanup(repo); }
});

// ③ 合法重复不被吞：三次独立调用（不同 key）：blocked → in_progress → blocked → 三次都生效，revision +3。
test('③ 合法重复不被吞：三次不同 key 都生效，revision +3，第三次不得 replayed', async () => {
  const repo = makeRepo('d');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { status: 'READY' })], revision: 1 });
    const statuses = ['blocked', 'in_progress', 'blocked'];
    const receipts = [];
    for (let i = 0; i < statuses.length; i += 1) {
      receipts.push(await mutateLedger(repo, (data) => {
        data.issues[0].status = statuses[i];
        return { ok: true, status: statuses[i] };
      }, { ids: ['1'], op: 'set', idempotencyKey: `k3-${i}`, args: { id: '1', status: statuses[i] } }));
    }
    assert.equal(readMeta(repo).revision, 4, '初始 1 + 三次写 = 4');
    assert.equal(JSON.parse(readEntity(repo, '1')).status, 'blocked');
    for (const receipt of receipts) assert.notEqual(receipt.replayed, true, '不同 key 不得算重放');
    assert.equal(receipts[2].replayed, undefined);
  } finally { cleanup(repo); }
});

// ④ 键冲突：同 key + 不同 args → IDEMPOTENCY_KEY_CONFLICT，台账未变，fn 不重跑。
test('④ 同 key 不同 args → IDEMPOTENCY_KEY_CONFLICT，台账一字未变', async () => {
  const repo = makeRepo('k');
  try {
    seedRepo(repo, { issues: [baseIssue('1')], revision: 1 });
    await mutateLedger(repo, (data) => { data.issues[0].report = '第一次'; return { ok: true }; }, {
      ids: ['1'], op: 'set', idempotencyKey: 'k4', args: { id: '1', report: '第一次' },
    });
    const metaBefore = readFileSync(join(repo, CONCERTO_DIR, 'issues', '_meta.json'), 'utf8');
    const entityBefore = readEntity(repo, '1');
    let fnRan = false;
    await assert.rejects(
      mutateLedger(repo, (data) => { fnRan = true; data.issues[0].report = '第二次'; return { ok: true }; }, {
        ids: ['1'], op: 'set', idempotencyKey: 'k4', args: { id: '1', report: '第二次' },
      }),
      (error) => error.code === 'IDEMPOTENCY_KEY_CONFLICT',
    );
    assert.equal(fnRan, false, '同 key 命中冲突时绝不重跑 fn');
    assert.equal(readFileSync(join(repo, CONCERTO_DIR, 'issues', '_meta.json'), 'utf8'), metaBefore);
    assert.equal(readEntity(repo, '1'), entityBefore);
  } finally { cleanup(repo); }
});

// ⑥ 崩溃恢复（同 key）：pending + 行已写 → pending-complete，revision = revIntent，progress 只追加一次。
test('⑥ 同 key pending → pending-complete：revision=revIntent，progress 一次，回执 completed:true 不含 replayed', async () => {
  const repo = makeRepo('p');
  try {
    const original = baseIssue('1', { progress: [] });
    seedRepo(repo, { issues: [original], revision: 1 });
    const finalRow = baseIssue('1', { progress: [{ at: 't1', text: '只追加一次' }] });
    const bytes = JSON.stringify(finalRow, null, 2);
    writePending(repo, {
      key: 'k6', baseRevision: 1, revIntent: 2,
      rows: [{ id: '1', bytes, prevDigest: digestText(readEntity(repo, '1')) }],
      writeRows: true,
    });
    let fnRan = false;
    const receipt = await mutateLedger(repo, () => { fnRan = true; throw new Error('fn 不该被调用'); }, {
      ids: ['1'], op: 'set', idempotencyKey: 'k6',
    });
    assert.equal(fnRan, false, 'pending-complete 只按记录 redo，不跑 fn');
    assert.equal(receipt.completed, true, 'pending 现场回执必须含 completed:true');
    assert.equal('replayed' in receipt, false, 'pending 现场回执不得含 replayed');
    assert.equal(receipt.revision, 2);
    assert.equal(readMeta(repo).revision, 2);
    const issue = JSON.parse(readEntity(repo, '1'));
    assert.equal(issue.progress.length, 1, 'progress 只追加一次');
    assert.equal(readApplied(repo, 'k6').status, 'applied');
  } finally { cleanup(repo); }
});

// ⑦ 崩溃恢复（跨 key 自愈）：A 留 pending → B（新 key）成功，revision = A.revIntent + 1，A 翻 applied，runtime/ops 有 healed:true。
test('⑦ 跨 key 自愈：B 成功且 revision=A.revIntent+1，A 翻 applied，runtime/ops 留 healed:true', async () => {
  const repo = makeRepo('h');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { progress: [] })], revision: 1 });
    const aRow = baseIssue('1', { progress: [{ at: 't1', text: 'A 的那一笔' }] });
    writePending(repo, {
      key: 'A-7', baseRevision: 1, revIntent: 2,
      rows: [{ id: '1', bytes: JSON.stringify(aRow, null, 2), prevDigest: digestText(readEntity(repo, '1')) }],
      writeRows: true,
    });
    const receipt = await mutateLedger(repo, (data) => {
      const row = data.issues.find((item) => String(item.id) === '1');
      row.progress = [...(row.progress ?? []), { at: 't2', text: 'B 的那一笔' }];
      return { ok: true, by: 'B' };
    }, { ids: ['1'], op: 'set', idempotencyKey: 'B-7', args: { id: '1' } });
    assert.notEqual(receipt.completed, true);
    assert.equal(receipt.replayed, undefined);
    assert.equal(readMeta(repo).revision, 3, 'A.revIntent(2) + 1');
    const issue = JSON.parse(readEntity(repo, '1'));
    assert.deepEqual(issue.progress.map((p) => p.text), ['A 的那一笔', 'B 的那一笔']);
    assert.equal(readApplied(repo, 'A-7').status, 'applied');
    assert.equal(readApplied(repo, 'A-7').revision, 2);
    const runtimeDir = join(COORDINATE_DIR, 'runtime');
    const opsFiles = readdirSync(runtimeDir).filter((name) => name.startsWith('ops-') && name.endsWith('.jsonl'));
    assert.ok(opsFiles.length > 0, 'runtime/ops 必须落一条自愈流水');
    const healed = opsFiles.flatMap((name) => readFileSync(join(runtimeDir, name), 'utf8').split('\n').filter(Boolean))
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.healed === true && entry.key === 'A-7');
    assert.equal(healed.length, 1, 'healed:true 必须归属原 key A-7');
    assert.equal(healed[0].op, 'ledger-heal');
  } finally { cleanup(repo); }
});

// ⑧ 改脏检测：pending + 行被改一个字 → 同 key 与跨 key 都抛 LEDGER_WRITE_CONFLICT（带问题 id）；无记录 + 实体变了 → 仍是 LEDGER_WRITE_CONFLICT。
test('⑧ 改脏检测：pending 行被改字 → 同 key 与跨 key 都 conflict 并带出 id；无记录改脏仍是 LEDGER_WRITE_CONFLICT', async () => {
  const repo = makeRepo('x');
  try {
    // 同 key
    const original = baseIssue('1', { progress: [] });
    seedRepo(repo, { issues: [original], revision: 1 });
    const finalBytes = JSON.stringify(baseIssue('1', { progress: [{ at: 't1', text: '正常' }] }), null, 2);
    writePending(repo, {
      key: 'A-8', baseRevision: 1, revIntent: 2,
      rows: [{ id: '1', bytes: finalBytes, prevDigest: digestText(readEntity(repo, '1')) }],
      writeRows: true,
    });
    writeEntity(repo, '1', JSON.stringify(baseIssue('1', { progress: [{ at: 't1', text: '被改了' }] }), null, 2));
    await assert.rejects(
      mutateLedger(repo, () => { throw new Error('fn 不该被调用'); }, { ids: ['1'], idempotencyKey: 'A-8' }),
      (error) => error.code === 'LEDGER_WRITE_CONFLICT' && error.ids.includes('1'),
    );

    // 跨 key
    seedRepo(repo, { issues: [original], revision: 1 });
    writePending(repo, {
      key: 'A-8x', baseRevision: 1, revIntent: 2,
      rows: [{ id: '1', bytes: finalBytes, prevDigest: digestText(readEntity(repo, '1')) }],
      writeRows: true,
    });
    writeEntity(repo, '1', JSON.stringify(baseIssue('1', { progress: [{ at: 't1', text: '被改了' }] }), null, 2));
    await assert.rejects(
      mutateLedger(repo, (data) => { data.issues[0].title = 'B 想写'; return { ok: true }; }, { ids: ['1'], idempotencyKey: 'B-8x' }),
      (error) => error.code === 'LEDGER_WRITE_CONFLICT' && error.ids.includes('1'),
    );
    assert.equal(readMeta(repo).revision, 1, '冲突时台账不变');

    // 无记录 + 实体变了（fn 里模拟旁路改写）
    seedRepo(repo, { issues: [baseIssue('1')], revision: 1 });
    await assert.rejects(
      mutateLedger(repo, (data) => {
        writeEntity(repo, '1', JSON.stringify(baseIssue('1', { title: '旁路改的' }), null, 2));
        data.issues[0].title = '本次想写';
        return { ok: true };
      }, { ids: ['1'], idempotencyKey: 'C-8' }),
      (error) => error.code === 'LEDGER_WRITE_CONFLICT',
    );
  } finally { cleanup(repo); }
});

// ⑧b 过期脏 pending 的 GC 兜底（回归）：新 key 写必须成功（不被脏 pending 锁死），记录被删、runtime/ops 有 healed:false。
test('过期脏 pending + 新 key 写 → 成功，脏记录被删，runtime/ops 记 healed:false', async () => {
  const repo = makeRepo('g');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { progress: [] })], revision: 1 });
    const finalBytes = JSON.stringify(baseIssue('1', { progress: [{ at: 't1', text: '正常' }] }), null, 2);
    writePending(repo, {
      key: 'stale-8b', baseRevision: 1, revIntent: 2, at: '2020-01-01T00:00:00.000Z',
      rows: [{ id: '1', bytes: finalBytes, prevDigest: digestText(readEntity(repo, '1')) }],
      writeRows: true,
    });
    writeEntity(repo, '1', JSON.stringify(baseIssue('1', { progress: [{ at: 't1', text: '被改了' }] }), null, 2));
    const receipt = await mutateLedger(repo, (data) => {
      const row = data.issues.find((item) => String(item.id) === '1');
      row.progress = [...(row.progress ?? []), { at: 't2', text: '新 key 的一笔' }];
      return { ok: true, by: 'fresh-8b' };
    }, { ids: ['1'], op: 'set', idempotencyKey: 'fresh-8b', args: { id: '1' } });
    assert.equal(receipt.by, 'fresh-8b');
    assert.equal(readMeta(repo).revision, 2, '新 key 写照常生效（1 → 2）');
    assert.deepEqual(appliedFiles(repo).filter((name) => name.includes('stale-8b')), [], '脏 pending 记录已被 GC 删掉');
    const runtimeDir = join(COORDINATE_DIR, 'runtime');
    const entries = readdirSync(runtimeDir)
      .filter((name) => name.startsWith('ops-') && name.endsWith('.jsonl'))
      .flatMap((name) => readFileSync(join(runtimeDir, name), 'utf8').split('\n').filter(Boolean))
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.healed === false && entry.key === 'stale-8b');
    assert.equal(entries.length, 1, 'runtime/ops 必须留一条 healed:false 归属 stale-8b');
    assert.equal(entries[0].op, 'ledger-heal');
  } finally { cleanup(repo); }
});

// 低危①：argsDigest 走规范化 JSON —— 同语义不同键序重试算重放，不误抛 IDEMPOTENCY_KEY_CONFLICT。
test('argsDigest 规范化：同语义不同键序重试 → replayed:true，不抛 IDEMPOTENCY_KEY_CONFLICT', async () => {
  const repo = makeRepo('j');
  try {
    seedRepo(repo, { issues: [baseIssue('1')], revision: 1 });
    await mutateLedger(repo, (data) => { data.issues[0].title = 'canon'; return { ok: true }; }, {
      ids: ['1'], op: 'set', idempotencyKey: 'k-j', args: { a: 1, b: { x: 1, y: 2 } },
    });
    const replay = await mutateLedger(repo, () => { throw new Error('重放不应跑 fn'); }, {
      op: 'set', idempotencyKey: 'k-j', args: { b: { y: 2, x: 1 }, a: 1 },
    });
    assert.equal(replay.replayed, true);
    assert.equal(readMeta(repo).revision, 2, '重放不涨 revision');
  } finally { cleanup(repo); }
});

// 低危②：replayReceipt 保留记录里 result.ok 的原值（不被 replayed 标记覆盖）。
test('replayReceipt 保留记录里的 result.ok（ok:false 不被覆盖成 true）', async () => {
  const repo = makeRepo('o');
  try {
    seedRepo(repo, { issues: [baseIssue('1')], revision: 1 });
    await mutateLedger(repo, (data) => { data.issues[0].title = 'x'; return { ok: false, code: 'NOPE' }; }, {
      ids: ['1'], op: 'set', idempotencyKey: 'k-o', args: { id: '1' },
    });
    const replay = await mutateLedger(repo, () => { throw new Error('重放不应跑 fn'); }, {
      op: 'set', idempotencyKey: 'k-o', args: { id: '1' },
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.ok, false, '记录里的 result.ok 必须原样保留');
    assert.equal(replay.code, 'NOPE');
  } finally { cleanup(repo); }
});

// 低危③：非法字符键不撞文件 —— `a/b` 与 `a_b` 各留一份记录，互不覆盖。
test('appliedPath 对非法字符键加哈希后缀：a/b 与 a_b 两份记录互不覆盖', async () => {
  const repo = makeRepo('n');
  try {
    seedRepo(repo, { issues: [baseIssue('1')], revision: 1 });
    for (const key of ['a/b', 'a_b']) {
      await mutateLedger(repo, (data) => { data.issues[0].report = key; return { ok: true }; }, {
        ids: ['1'], op: 'set', idempotencyKey: key, args: { key },
      });
    }
    const files = appliedFiles(repo).filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 2, 'a/b 与 a_b 必须是两份不同文件');
    assert.equal(readMeta(repo).revision, 3, '两次写都生效');
    assert.equal(JSON.parse(readEntity(repo, '1')).report, 'a_b');
  } finally { cleanup(repo); }
});

// ⑨ 两段式：一个请求内两次 mutateLedger → revision +2 无键冲突；整请求重试 → 两笔均 replayed:true、revision 不变。
test('⑨ 两段式 #1/#2：两笔都生效 revision +2；整请求重试两笔都 replayed:true 且 revision 不变', async () => {
  const repo = makeRepo('t');
  try {
    seedRepo(repo, { issues: [], revision: 1 });
    const phase1 = (data) => { data.issues.push(baseIssue('p1')); return { ok: true, phase: 1 }; };
    const phase2 = (data) => { data.issues.push(baseIssue('p2')); return { ok: true, phase: 2 }; };
    await mutateLedger(repo, phase1, { op: 'two-phase', idempotencyKey: 'tx-9#1', args: { phase: 1 }, ids: ['p1'] });
    await mutateLedger(repo, phase2, { op: 'two-phase', idempotencyKey: 'tx-9#2', args: { phase: 2 }, ids: ['p2'] });
    assert.equal(readMeta(repo).revision, 3, '初始 1 + 两相 = 3');
    assert.ok(readEntity(repo, 'p1') && readEntity(repo, 'p2'));

    const r1 = await mutateLedger(repo, () => { throw new Error('重放不应跑 fn'); }, {
      op: 'two-phase', idempotencyKey: 'tx-9#1', args: { phase: 1 },
    });
    const r2 = await mutateLedger(repo, () => { throw new Error('重放不应跑 fn'); }, {
      op: 'two-phase', idempotencyKey: 'tx-9#2', args: { phase: 2 },
    });
    assert.equal(r1.replayed, true);
    assert.equal(r2.replayed, true);
    assert.equal(r1.revision, 2);
    assert.equal(r2.revision, 3);
    assert.equal(readMeta(repo).revision, 3, '重放后 revision 不变');
    assert.equal('completed' in r1, false);
  } finally { cleanup(repo); }
});

// ⑪ 锁争用：占住锁至超时 → LEDGER_LOCK_TIMEOUT，台账一个字未变。
test('⑪ 锁被占至超时 → LEDGER_LOCK_TIMEOUT，台账一字未变', async () => {
  const repo = makeRepo('l');
  const lockDir = join(repo, CONCERTO_DIR, LEDGER_LOCK_FILE);
  const previousBudget = process.env.DSH_LOCK_BUDGET_MS;
  try {
    seedRepo(repo, { issues: [baseIssue('1')], revision: 1 });
    const metaBefore = readFileSync(join(repo, CONCERTO_DIR, 'issues', '_meta.json'), 'utf8');
    const entityBefore = readEntity(repo, '1');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({
      pid: process.pid, at: new Date().toISOString(), token: 'held-by-test', host: hostname(),
    }), 'utf8');
    process.env.DSH_LOCK_BUDGET_MS = '150';
    await assert.rejects(
      mutateLedger(repo, (data) => { data.issues[0].title = '不该落'; return { ok: true }; }, {
        ids: ['1'], op: 'set', idempotencyKey: 'k11', args: { id: '1' },
      }),
      (error) => error.code === 'LEDGER_LOCK_TIMEOUT',
    );
    assert.equal(process.env.DSH_LOCK_BUDGET_MS, '150');
    assert.equal(readFileSync(join(repo, CONCERTO_DIR, 'issues', '_meta.json'), 'utf8'), metaBefore, 'meta 一字未变');
    assert.equal(readEntity(repo, '1'), entityBefore, '实体一字未变');
    assert.deepEqual(appliedFiles(repo), [], '锁超时不得留 redo 记录');
  } finally {
    if (previousBudget === undefined) delete process.env.DSH_LOCK_BUDGET_MS;
    else process.env.DSH_LOCK_BUDGET_MS = previousBudget;
    rmSync(lockDir, { recursive: true, force: true });
    cleanup(repo);
  }
});

// ⑯ 记录体积：result 超 8KB → 落 resultDigest + resultOmitted:true，重放回执显式弱化。
test('⑯ result 超 8KB → applied 只存 resultDigest+resultOmitted，重放回执显式弱化', async () => {
  const repo = makeRepo('r');
  try {
    seedRepo(repo, { issues: [baseIssue('1')], revision: 1 });
    const bigResult = { ok: true, payload: 'x'.repeat(9 * 1024) };
    await mutateLedger(repo, (data) => { data.issues[0].title = 'big'; return bigResult; }, {
      ids: ['1'], op: 'report', idempotencyKey: 'big-16', args: { id: '1' },
    });
    const rec = readApplied(repo, 'big-16');
    assert.equal(rec.status, 'applied');
    assert.equal(rec.resultOmitted, true);
    assert.equal(rec.result, undefined, '超限时不得把大 result 落盘');
    assert.equal(rec.resultDigest, createHash('sha256').update(JSON.stringify(bigResult)).digest('hex'));
    const replay = await mutateLedger(repo, () => { throw new Error('重放不应跑 fn'); }, {
      op: 'report', idempotencyKey: 'big-16', args: { id: '1' },
    });
    assert.deepEqual(replay, {
      ok: true, replayed: true, revision: rec.revision, resultDigest: rec.resultDigest, resultOmitted: true,
    });
    assert.equal(replay.revision, rec.revIntent);
  } finally { cleanup(repo); }
});

// §三.6 静态判据：.Concerto/issues 下的写盘只允许出现在 lib/concerto-store.js。
test('静态：lib 下写 .Concerto/issues 的代码只允许出现在 lib/concerto-store.js', () => {
  const libDir = join(ROOT, 'lib');
  const writeApi = /\b(writeFile|writeFileSync|writeFileAtomic|writeFileAtomicAsync|appendFile|appendFileSync|rename|renameSync|copyFile|copyFileSync|rmSync|unlinkSync)\b/;
  const issuesTarget = /(^|[^\w-])issues([^\w-]|$)|ISSUES_DIR|\.Concerto\/issues/;
  const offenders = [];
  for (const name of readdirSync(libDir)) {
    if (!name.endsWith('.js') || name === 'concerto-store.js') continue;
    const lines = readFileSync(join(libDir, name), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (writeApi.test(line) && issuesTarget.test(line)) offenders.push(`lib/${name}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], `.Concerto/issues 的写盘只允许在 lib/concerto-store.js：\n${offenders.join('\n')}`);
});

// 额外：writer=engine 缺 key → IDEMPOTENCY_KEY_REQUIRED（A2 设计 §2.3 的 fail-closed 口）。
test('writer=engine 缺 idempotencyKey → IDEMPOTENCY_KEY_REQUIRED，台账未变', async () => {
  const repo = makeRepo('e');
  try {
    seedRepo(repo, { issues: [baseIssue('1')], revision: 1 });
    await assert.rejects(
      mutateLedger(repo, (data) => { data.issues[0].title = 'x'; return { ok: true }; }, { ids: ['1'], writer: 'engine' }),
      (error) => error.code === 'IDEMPOTENCY_KEY_REQUIRED',
    );
    assert.equal(readMeta(repo).revision, 1);
  } finally { cleanup(repo); }
});
