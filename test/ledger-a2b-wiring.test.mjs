/**
 * #473 A2b 接线补测：覆盖 docs/design/a2-writer.md §五 的 2、5、9、10、12、13、14、15 条目。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LEDGER_LAYOUT, currentLedgerAudit, getIssue, ledgerWriteOwner, mutateLedger, setLedgerEngine, upsertIssue, withLedgerTxn,
} from '../lib/concerto-store.js';
import { mergeWorkspace as rawMergeWorkspace } from '../lib/concerto-dispatch.js';
import { createOpRegistry } from '../lib/ops.js';
import { capabilitiesOp } from '../lib/tools-op.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { recordOpsCall } from '../lib/mcp.js';
import { reconcileOpsAudit } from '../lib/session-roles.js';
import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
import { appliedFiles, readEntity, readMeta, seedRepo } from './fixtures/ledger-writer/pending.mjs';
import { gitDouble } from './git-double.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });

function makeRepo(tag = 'a2b') {
  return mkdtempSync(join(tmpdir(), `cs-a2b-${tag}-`));
}

function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows 偶发占用 */ }
}

const baseIssue = (id, extra = {}) => ({ id: String(id), title: `t${id}`, status: 'READY', progress: [], ...extra });

const setDeps = (runCommand = async () => ({ code: 0, stdout: '', stderr: '' })) => ({
  runCommand,
  resolveIssueDir: (d) => d,
  trackConcertoChild: () => {},
  executorFor: () => null,
  loadSessionGithub: async () => null,
  loadSessionToken: async () => '',
});

function setRegistry(deps, dir) {
  const reg = createOpRegistry();
  reg.register('set', async (args, ctx) => {
    const out = await setAction({ deps, args, exec: ctx.exec, dir });
    return { ok: out?.ok !== false, text: String(out?.report ?? ''), ...(out?.audit ? { audit: out.audit } : {}) };
  });
  return reg;
}

// §五 2：同 idempotencyKey + 同 args 重放 5 次 → 只变一次，后 4 次 replayed:true 且 result 与首发一致。
test('2：同 key 同 args 重放 5 次只生效一次，后 4 次 replayed 且 result 一致', async () => {
  const repo = makeRepo('replay');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { title: '初始' })], revision: 1 });
    let fnCalls = 0;
    const apply = (data) => {
      fnCalls += 1;
      data.issues[0].title = `第 ${fnCalls} 次`;
      return { ok: true, marker: 'same' };
    };
    const opts = { ids: ['1'], op: 'set', idempotencyKey: 'req-2', args: { id: '1', marker: 'replay' } };
    const receipts = [];
    for (let i = 0; i < 5; i += 1) receipts.push(await mutateLedger(repo, apply, opts));
    assert.equal(fnCalls, 1, '重放不允许再执行 fn');
    assert.notEqual(receipts[0].replayed, true);
    assert.equal(receipts[0].ok, true);
    assert.equal(receipts[0].marker, 'same');
    for (const receipt of receipts.slice(1)) {
      assert.equal(receipt.replayed, true);
      assert.equal(receipt.ok, true);
      assert.equal(receipt.marker, 'same');
    }
    assert.equal(readMeta(repo).revision, 2);
    assert.equal(appliedFiles(repo).length, 1);
    assert.equal(JSON.parse(readEntity(repo, '1')).title, '第 1 次');
  } finally { cleanup(repo); }
});

// §五 5：连点两次 merge（不同 key）→ 第二次也被既有守卫拒（明确 code），不是 replayed:true。
test('5：二次 merge 意图两次不同 key 都走守卫，返回 ALREADY_MERGED 而不是 replayed', async () => {
  const repo = makeRepo('merge');
  try {
    seedRepo(repo, { issues: [baseIssue('5', { status: 'DONE', mergeCommit: 'a'.repeat(40) })], revision: 1 });
    const keys = [];
    const reg = createOpRegistry();
    reg.register('merge', async (args, ctx) => {
      keys.push(ctx.ledgerTxn.key);
      const issue = await getIssue(ctx.dir, args.id);
      const res = await mergeWorkspace({
        issue, dir: ctx.dir,
        // gate: safe 这一单是已落地的 DONE（ALREADY_MERGED 在跑任何 git 之前就返回），故意不跑命令
        runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
      });
      return { ok: res.ok !== false, text: res.reason ?? '', ...(res.code ? { data: { code: res.code } } : {}) };
    });
    const run = () => reg.run('merge', { id: '5' }, { dir: repo, exec: { agent: { id: 'lead' } } });
    const first = await run();
    const second = await run();
    for (const res of [first, second]) {
      assert.equal(res.ok, false);
      assert.equal(res.data?.code, 'ALREADY_MERGED');
      assert.notEqual(res.audit?.replayed, true);
    }
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1], '两次请求必须各自生成不同 key');
  } finally { cleanup(repo); }
});

// §五 9：一请求内两次 mutateLedger → revision +2 无键冲突；整请求重试→两笔 replayed:true、revision 不变。
test('9：两段式请求内两次写 revision +2，整请求重试两笔均 replayed 且 revision 不变', async () => {
  const repo = makeRepo('twophase');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { title: '初始' })], revision: 1 });
    const txn = (key) => ({
      key, n: 0, op: 'set', args: { id: '1', marker: 'two-phase' },
      revisionBefore: null, revisionAfter: null, writer: null, idempotencyKey: null, replayed: false,
    });
    let fnCalls = 0;
    const request = () => withLedgerTxn(txn('req-9'), async () => {
      const a = await mutateLedger(repo, (data) => {
        fnCalls += 1;
        data.issues[0].title = `${data.issues[0].title}+1`;
        return { ok: true, step: 1 };
      }, { ids: ['1'], op: 'set', args: { id: '1', marker: 'two-phase' } });
      const b = await mutateLedger(repo, (data) => {
        fnCalls += 1;
        data.issues[0].title = `${data.issues[0].title}+2`;
        return { ok: true, step: 2 };
      }, { ids: ['1'], op: 'set', args: { id: '1', marker: 'two-phase' } });
      return { a, b, audit: currentLedgerAudit() };
    });
    const first = await request();
    assert.equal(first.a.replayed, undefined);
    assert.equal(first.b.replayed, undefined);
    assert.equal(readMeta(repo).revision, 3, '两次写 revision 初始 1 → 3');
    const files = appliedFiles(repo);
    assert.ok(files.includes('req-9#1.json'), `应有 req-9#1.json，实际：${files.join(',')}`);
    assert.ok(files.includes('req-9#2.json'), `应有 req-9#2.json，实际：${files.join(',')}`);
    assert.equal(first.audit.writer, 'local');
    assert.equal(first.audit.revisionBefore, 1);
    assert.equal(first.audit.revisionAfter, 3);
    const second = await request();
    assert.equal(second.a.replayed, true);
    assert.equal(second.b.replayed, true);
    assert.equal(second.a.step, 1);
    assert.equal(second.b.step, 2);
    assert.equal(fnCalls, 2, '整请求重试不允许再跑 fn');
    assert.equal(readMeta(repo).revision, 3, '重放不改变 revision');
    assert.equal(JSON.parse(readEntity(repo, '1')).title, '初始+1+2');
  } finally { cleanup(repo); }
});

// §五 10：降级：mock 引擎不在 → set 成功且 audit.writer==='local-fallback'，capabilities.ledgerOwner 说明原因。
test('10：引擎转发失败降级本地写，audit.writer=local-fallback 且 ledgerOwner 说明原因', async () => {
  const repo = makeRepo('fallback');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { title: '初始' })], revision: 1 });
    let attempts = 0;
    setLedgerEngine({
      layout: LEDGER_LAYOUT,
      forward: async () => { attempts += 1; throw new Error('engine down'); },
    });
    try {
      const reg = setRegistry(setDeps(), repo);
      const res = await reg.run('set', { id: '1', title: '降级写' }, { dir: repo, exec: { agent: { id: 'lead' } } });
      assert.equal(res.ok, true, res.text);
      assert.equal(res.audit?.writer, 'local-fallback');
      assert.ok(res.audit?.idempotencyKey, 'audit 必须带请求级幂等键');
      assert.equal(attempts, 3, '引擎转发有界重试 3 次后降级');
      assert.equal(readMeta(repo).revision, 2);
      assert.equal(JSON.parse(readEntity(repo, '1')).title, '降级写');
      const caps = await capabilitiesOp({}, { dir: repo }, null);
      assert.equal(caps.ok, true);
      assert.equal(caps.data?.ledgerOwner?.owner, 'engine');
      assert.ok(String(caps.data?.ledgerOwner?.reason ?? '').includes('local-fallback'));
    } finally { setLedgerEngine(null); }
  } finally { cleanup(repo); }
});

// §五 12：锁内无副作用：3 秒假测试期间另一条写请求不被阻塞，写请求期间命令调用计数为 0。
test('12：3 秒假测试期间另一条写请求不被阻塞，且 set 不调用任何命令', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-a2b-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const wt = join(dir, 'wt');
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }));
  writeFileSync(join(wt, 'package.json'), JSON.stringify({ scripts: {} }));
  const review = { verdict: 'PASS', by: 'r1', at: new Date().toISOString() };
  await upsertIssue(dir, {
    id: '473a', worktree: wt, write_scope: ['**'], review, status: 'REVIEW', title: '并发写前',
  });
  const issue = await getIssue(dir, '473a');
  let testStartedResolve;
  const testStarted = new Promise((resolve) => { testStartedResolve = resolve; });
  const baseRun = gitDouble({ dir, issueId: '473a' });
  const slowRun = async (cmd) => {
    const line = Array.isArray(cmd) ? cmd.join(' ') : String(cmd);
    if (line === 'npm test') {
      testStartedResolve();
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return { code: 0, stdout: 'ok\n', stderr: '' };
    }
    return baseRun(cmd);
  };
  const merging = mergeWorkspace({
    issue, dir, runCommand: slowRun,
  });
  await testStarted;
  let commandCalls = 0;
  const startedAt = Date.now();
  const set = await setAction({
    deps: setDeps(async () => { commandCalls += 1; return { code: 0, stdout: '', stderr: '' }; }),
    args: { id: '473a', title: '并发写' },
    exec: { agent: { id: 'lead' } },
    dir,
  });
  const elapsed = Date.now() - startedAt;
  assert.ok(String(set.report ?? '').includes('已更新 issue #473a'), set.report);
  assert.ok(elapsed < 1500, `写请求被 3 秒测试阻塞了：${elapsed}ms`);
  assert.equal(commandCalls, 0, 'set 写路径不允许调用命令');
  const merged = await merging;
  assert.equal(merged.ok, true, merged.reason);
});

// §五 13：idempotencyKey 只在 ops.js 生成、无按 args 派生（§三.6 的写盘静态判据见 ledger-single-writer.test.mjs）。
test('13：idempotencyKey 只在 lib/ops.js 以 randomUUID 生成，不按 args 派生', () => {
  const libDir = join(ROOT, 'lib');
  const randomKeyUsers = [];
  const derived = [];
  const derivePattern = /idempotencyKey\s*[:=]\s*(?:createHash|digestText|sha256|digest)\b/;
  for (const name of readdirSync(libDir)) {
    if (!name.endsWith('.js')) continue;
    const lines = readFileSync(join(libDir, name), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (/key:\s*randomUUID\(\)/.test(line)) randomKeyUsers.push(`lib/${name}:${index + 1}`);
      if (derivePattern.test(line)) derived.push(`lib/${name}:${index + 1}: ${line.trim()}`);
    });
  }
  // #482：ledgerTxn.key 在有 requestId + seatId 时确定性派生（§2.5），生成点仍在 ops.js。
  // 行号会随 run() 挪动（#487 插入 capabilityGate 回执字段），断言只锚「唯一一处、在 ops.js」，不锚行号。
  assert.equal(randomKeyUsers.length, 1, `请求级幂等键只允许一处生成：${randomKeyUsers.join(', ')}`);
  assert.ok(
    randomKeyUsers[0].startsWith('lib/ops.js:'),
    `请求级幂等键只允许在 ops.js 生成：${randomKeyUsers.join(', ')}`,
  );
  assert.deepEqual(derived, [], `idempotencyKey 不允许按 args 派生：\n${derived.join('\n')}`);
  const ops = readFileSync(join(libDir, 'ops.js'), 'utf8');
  assert.match(ops, /key:\s*randomUUID\(\), n: 0,/);
});

// §五 14：对账：ok&&!replayed 写 op 增量===1，replayed||!ok 增量===0；日志有、台账没有必须报出具体 op。
test('14：审计对账口径成立，日志有台账没有时报出具体 op', async () => {
  const repo = makeRepo('audit');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { title: '初始' })], revision: 1 });
    const reg = setRegistry(setDeps(), repo);
    const out = await reg.run('set', { id: '1', title: '对账写' }, { dir: repo, exec: { agent: { id: 'lead' } } });
    assert.equal(out.ok, true, out.text);
    const entry = recordOpsCall({ op: 'set', actor: 'tester', work: repo, args: { id: '1' }, out });
    assert.ok(entry, '审计条目必须生成');
    assert.equal(entry.revisionBefore, 1);
    assert.equal(entry.revisionAfter, 2);
    assert.equal(entry.writer, 'local');
    assert.equal(entry.replayed, false);
    assert.equal(entry.writes, 1);
    const report = reconcileOpsAudit([entry]);
    assert.equal(report.ok, true, JSON.stringify(report.problems));
    assert.equal(report.checked, 1);
    const runtimeDir = join(COORDINATE_DIR, 'runtime');
    const opsFile = join(runtimeDir, `ops-${entry.ts.slice(0, 10)}.jsonl`);
    assert.ok(existsSync(opsFile), `审计流水必须落盘：${opsFile}`);
    const persisted = readFileSync(opsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(persisted.some((row) => row.idempotencyKey === entry.idempotencyKey && row.revisionAfter === 2));
    const synthetic = [
      { op: 'set', actor: 't', work: repo, ok: true, replayed: false, writer: 'local', revisionBefore: 1, revisionAfter: 2, writes: 1 },
      { op: 'set', actor: 't', work: repo, ok: true, replayed: true, writer: 'local', revisionBefore: 2, revisionAfter: 2, writes: 0 },
      { op: 'cancel', actor: 't', work: repo, ok: false, replayed: false, writer: 'local', revisionBefore: 2, revisionAfter: 2, writes: 0 },
    ];
    assert.equal(reconcileOpsAudit(synthetic).ok, true);
    const bad = { op: 'claim', actor: 't', work: repo, ok: true, replayed: false, writer: 'local', revisionBefore: 2, revisionAfter: 2, writes: 1 };
    const badReport = reconcileOpsAudit([...synthetic, bad]);
    assert.equal(badReport.ok, false);
    assert.equal(badReport.problems.length, 1);
    assert.equal(badReport.problems[0].op, 'claim', '必须报出具体对不上的 op');
  } finally { cleanup(repo); }
});

// §五 14 补：一请求两段写（set 同时改 title+progress）→ delta 2、writes 2，对账不误报。
test('14b：set 同时改 title+progress 两段落盘，audit.writes=2 且对账成立', async () => {
  const repo = makeRepo('audit2');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { title: '初始' })], revision: 1 });
    const reg = setRegistry(setDeps(), repo);
    const out = await reg.run('set', { id: '1', title: '新标题', progress: '第一步' }, {
      dir: repo, exec: { agent: { id: 'lead' } },
    });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.audit?.revisionBefore, 1);
    assert.equal(out.audit?.revisionAfter, 3);
    assert.equal(out.audit?.writes, 2);
    assert.equal(readMeta(repo).revision, 3);
    const entry = recordOpsCall({ op: 'set', actor: 'tester', work: repo, args: { id: '1' }, out });
    assert.equal(entry.writes, 2);
    const report = reconcileOpsAudit([entry]);
    assert.equal(report.ok, true, JSON.stringify(report.problems));
    assert.equal(report.checked, 1);
  } finally { cleanup(repo); }
});

// §五 10 / 14 补：引擎转发成功 → before 取转发前本地 revision、after 取 forwarded.revision，writes=1 对账成立。
test('14c：引擎转发成功 audit.revisionBefore/After 取真值且对账成立；未知 revision 标 revisionUnknown 跳过', async () => {
  const repo = makeRepo('fwd-ok');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { title: '初始' })], revision: 1 });
    const reg = createOpRegistry();
    reg.register('set', async (args, ctx) => {
      await mutateLedger(ctx.dir, (data) => { data.issues[0].title = '引擎写'; return { ok: true }; }, {
        ids: ['1'], op: 'set',
      });
      return { ok: true, text: 'fwd' };
    });
    setLedgerEngine({
      layout: LEDGER_LAYOUT,
      forward: async () => ({ ok: true, revision: 2, result: { ok: true, text: 'engine-ok' } }),
    });
    try {
      const out = await reg.run('set', {}, { dir: repo, exec: { agent: { id: 'lead' } } });
      assert.equal(out.ok, true, out.text);
      assert.equal(out.audit?.writer, 'engine');
      assert.equal(out.audit?.revisionBefore, 1, 'before 必须是转发前本地台账 revision');
      assert.equal(out.audit?.revisionAfter, 2, 'after 必须是 forwarded.revision');
      assert.equal(out.audit?.writes, 1);
      assert.equal(out.audit?.revisionUnknown, false);
      const entry = recordOpsCall({ op: 'set', actor: 'tester', work: repo, args: {}, out });
      const report = reconcileOpsAudit([entry]);
      assert.equal(report.ok, true, JSON.stringify(report.problems));
      assert.equal(report.checked, 1);
      // 引擎不回报 revision → revisionUnknown，对账跳过而不是当 0 计。
      setLedgerEngine({ layout: LEDGER_LAYOUT, forward: async () => ({ ok: true, result: { ok: true, text: 'engine-ok' } }) });
      const unknown = await reg.run('set', {}, { dir: repo, exec: { agent: { id: 'lead' } } });
      assert.equal(unknown.ok, true, unknown.text);
      assert.equal(unknown.audit?.revisionUnknown, true);
      const unknownEntry = recordOpsCall({ op: 'set', actor: 'tester', work: repo, args: {}, out: unknown });
      assert.equal(unknownEntry.revisionUnknown, true);
      const skipped = reconcileOpsAudit([unknownEntry]);
      assert.equal(skipped.ok, true);
      assert.equal(skipped.checked, 0, '判不了 revision 的条目必须跳过');
    } finally { setLedgerEngine(null); }
  } finally { cleanup(repo); }
});

// §五 补：writer 由适配器在场推断成 engine 时，无 key 也 fail-closed。
test('14d：适配器在场推断 writer=engine 且无幂等键 → IDEMPOTENCY_KEY_REQUIRED 且台账未变', async () => {
  const repo = makeRepo('fwd-nokey');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { title: '未改前' })], revision: 1 });
    const beforeEntity = readEntity(repo, '1');
    let forwarded = 0;
    setLedgerEngine({
      layout: LEDGER_LAYOUT,
      forward: async () => { forwarded += 1; return { ok: true, revision: 9 }; },
    });
    try {
      await assert.rejects(
        () => mutateLedger(repo, (data) => { data.issues[0].title = '被改'; return { ok: true }; }, { ids: ['1'] }),
        (error) => error?.code === 'IDEMPOTENCY_KEY_REQUIRED',
      );
      assert.equal(forwarded, 0, '无 key 不允许转发引擎');
      assert.equal(readEntity(repo, '1'), beforeEntity, '台账实体必须原样未变');
      assert.equal(readMeta(repo).revision, 1);
    } finally { setLedgerEngine(null); }
  } finally { cleanup(repo); }
});

// §五 15：mock 引擎声明旧 layout → 写被拒且台账未变。
test('15：引擎 layout 不符 → LEDGER_LAYOUT_MISMATCH，台账未变且不转发', async () => {
  const repo = makeRepo('layout');
  try {
    seedRepo(repo, { issues: [baseIssue('1', { title: '未改前' })], revision: 1 });
    const beforeEntity = readEntity(repo, '1');
    const beforeMeta = readMeta(repo);
    let forwarded = 0;
    setLedgerEngine({ layout: 'issues-dir@0', forward: async () => { forwarded += 1; return { ok: true }; } });
    try {
      await assert.rejects(
        () => mutateLedger(repo, (data) => { data.issues[0].title = '被改'; return { ok: true }; }, {
          ids: ['1'], op: 'set', args: { id: '1', title: '被改' },
        }),
        (error) => error?.code === 'LEDGER_LAYOUT_MISMATCH',
      );
      assert.equal(forwarded, 0, 'layout 不符不允许转发引擎');
      assert.equal(readEntity(repo, '1'), beforeEntity, '台账实体字节必须原样未变');
      assert.deepEqual(readMeta(repo), beforeMeta, '台账 meta 必须原样未变');
      const owner = ledgerWriteOwner();
      assert.equal(owner.owner, 'engine');
      assert.ok(String(owner.reason).includes('LEDGER_LAYOUT_MISMATCH') || String(owner.reason).includes('不符'));
      const caps = await capabilitiesOp({}, { dir: repo }, null);
      assert.equal(caps.data?.ledgerOwner?.owner, 'engine');
    } finally { setLedgerEngine(null); }
  } finally { cleanup(repo); }
});
