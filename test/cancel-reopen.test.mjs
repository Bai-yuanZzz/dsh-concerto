// #257：cancel 落 DONE + closedReason='abandoned'（#256）之后暴露的两个洞：
// 1. `isLanded` 只认 status === 'DONE'，中止单在合并闸眼里等于「已合进主干」；
// 2. 台账没有任何工具入口能把它放回待开工（只有运维入口 upsertIssue(..., { reopen: true })）。
// 这里钉四条：中止 ≠ 落地、中止能重开且理由被清、已合/历史 DONE 照旧算落地、其它理由不许借这条出口重开。
// 落点走 `test/helpers/coordinate-home.mjs`（marks 挪出生产目录），台账用真实的 upsertIssue/getIssue 布局。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { settleIssue } from '../lib/concerto-dispatch-land.js';
import { getIssue, isLanded, upsertIssue } from '../lib/concerto-store.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { runCommand } from '../lib/runner.js';
import { registerWatchCommand } from '../lib/watcher-command.js';

const SHA = 'c'.repeat(40);
const deps = {
  runCommand,
  resolveIssueDir: (d) => d,
  trackConcertoChild: () => {},
  executorFor: () => null,
};
const set = (dir, id, extra = {}) => setAction({ deps, args: { id, ...extra }, exec: { agent: { id: 'lead' } }, dir });

async function withLedger(fn) {
  const root = mkdtempSync(join(tmpdir(), 'cs-cancel-reopen-'));
  try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('中止（cancel 的真实路径：settleIssue + abandoned）不再被当成已落地', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '1', status: 'RUNNING', title: '叫停' });
    // 与 lib/runtime.js 的 cancel 同一口径
    await settleIssue(dir, '1', { ok: true, closedReason: 'abandoned', closedBy: 'cs-x', reason: '人工中止' });
    const row = await getIssue(dir, '1');
    assert.equal(row.status, 'DONE', '前提：中止仍落 DONE');
    assert.equal(row.closedReason, 'abandoned');
    assert.equal(isLanded(row), false, '中止没有合并提交可追溯，不许算已落地（#257 的洞）');
  });
});

test('中止单可以 set status=READY 重开，closedReason 同笔清掉', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '2', status: 'RUNNING', title: '叫停后重开' });
    await settleIssue(dir, '2', { ok: true, closedReason: 'abandoned', closedBy: 'cs-x', reason: '人工中止' });
    const out = await set(dir, '2', { status: 'READY' });
    assert.match(String(out.report ?? ''), /status=READY/, JSON.stringify(out));
    assert.match(String(out.report ?? ''), /已重开/, '回执要明说重开，不然理由被清这件事没人看得见');
    const row = await getIssue(dir, '2');
    assert.equal(row.status, 'READY');
    assert.equal(row.closedReason, '', '旧理由必须清：READY + abandoned 是自相矛盾态');
    assert.equal(row.closedReasonBy, '', '谁关的也要一起清');
    assert.equal(isLanded(row), false);
  });
});

test('已合（merged）与历史 DONE（无理由无 sha）照旧算已落地', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '3', status: 'DONE', mergeCommit: SHA, closedReason: 'merged', title: '合了' });
    await upsertIssue(dir, { id: '4', status: 'DONE', title: '存量无理由' });
    assert.equal(isLanded(await getIssue(dir, '3')), true);
    assert.equal(isLanded(await getIssue(dir, '4')), true, '只排除 abandoned：存量 DONE_UNEXPLAINED 不许被翻成未落地');
  });
});

test('其它关单理由不许借重开口子：merged / failed / superseded / blocked 的 status 照旧拒写', async () => {
  await withLedger(async (dir) => {
    let seq = 10;
    for (const reason of ['merged', 'failed', 'superseded', 'blocked']) {
      const id = String(seq++);
      await upsertIssue(dir, { id, status: 'DONE', closedReason: reason, ...(reason === 'merged' ? { mergeCommit: SHA } : {}), title: reason });
      const out = await set(dir, id, { status: 'READY' });
      assert.match(String(out.report ?? ''), /status 未改/, `${reason} 的单不许被 set 重开：${JSON.stringify(out)}`);
      const row = await getIssue(dir, id);
      assert.equal(row.status, 'DONE', `${reason} 的状态不许动`);
      assert.equal(row.closedReason, reason, `${reason} 的理由不许被清`);
    }
  });
});

// #258：watcher 的中止（/concerto-watch cancel）也走 settleIssue —— cancel 入口的直接拒只盖住 code_op cancel。
// 机制层兜底在这里：理由被锁（已终结且已写理由）时 status 也不许被改，否则同样落成 DONE + 旧理由 failed。
test('已结束且已写理由的单：迟到的 abandoned 结算不改状态也不改理由', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '6', status: 'FAILED', closedReason: 'failed', reason: '测试没跑过', title: '跑挂了' });
    await settleIssue(dir, '6', { ok: true, closedReason: 'abandoned', closedBy: 'cs-x', reason: '人工中止' });
    const row = await getIssue(dir, '6');
    assert.equal(row.status, 'FAILED', '不许被迟到中止翻成 DONE');
    assert.equal(row.closedReason, 'failed', '理由被锁，不许替换');
    assert.equal(row.reason, '测试没跑过', '理由锁也挡着那几个附带字段');
  });
});

test('#258 watcher 中止：单已结束就直接回「已结束」+ 重开口，不去结算也不去中断子会话', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, {
      id: '8', status: 'FAILED', closedReason: 'failed', reason: '测试没跑过',
      title: '跑挂了',
    });
    let handler = null;
    let stopped = 0;
    registerWatchCommand({
      ctx: { commands: { register: (def) => { handler = def.handler; return () => {}; } } },
      config: {},
      sessionCwd: () => dir,
      executorFor: () => ({ stop() { stopped += 1; } }),
      CONCERTO_CHILDREN: new Map(),
    }, {});
    const r = await handler({ agent: { name: 't' }, rawInput: 'cancel 8' });
    // 以前这里走 settleIssue：理由被 reasonLocked 保住、状态不动，回执却说「已中止」。
    assert.equal(r.kind, 'error', `回执必须如实说没中止：${JSON.stringify(r)}`);
    assert.match(r.text, /issue #8 已结束/);
    assert.match(r.text, /code_op set id=8 status=READY/, '要给出重开的出口');
    assert.equal(stopped, 0, '已结束的单没有在跑的子会话需要中断');
    const row = await getIssue(dir, '8');
    assert.equal(row.status, 'FAILED', '状态不动');
    assert.equal(row.closedReason, 'failed', '理由不动');
    assert.equal(row.reason, '测试没跑过', '理由不动');
  });
});
