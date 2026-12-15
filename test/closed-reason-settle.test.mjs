// #256：结算是「关单理由」的唯一写入方。这里钉三条出口（merged / failed / abandoned）与两条不许发生的事：
// 1. 人工中止不再借 FAILED（落 DONE + abandoned，并交代谁在什么时候关的）；
// 2. 已落地的单（有 mergeCommit）不被迟到结算改写成非 merged 的理由。
// 读侧用 `code_state` 真渲染一次：写侧（settleIssue）与读侧（tools 的 workDir）各自从真实布局取根，
// 断言两侧落点一致 —— 只断言台账字段而不看读侧渲染，等于没验「用户能不能看见」。
import './helpers/coordinate-home.mjs'; // 必须先 import：把 marks 落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { settleIssue } from '../lib/concerto-dispatch-land.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { createTools } from '../lib/tools.js';

const SHA = 'b'.repeat(40);

async function withLedger(fn) {
  const root = mkdtempSync(join(tmpdir(), 'cs-closed256-'));
  try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('结算：合并落地写 merged，跑挂写 failed + 原因，人工关单写 abandoned + 谁/何时/为什么', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '1', status: 'REVIEW', title: '已合' });
    await upsertIssue(dir, { id: '2', status: 'RUNNING', title: '跑挂' });
    await upsertIssue(dir, { id: '3', status: 'RUNNING', title: '叫停' });

    await settleIssue(dir, '1', { ok: true, merged: true });
    const merged = await getIssue(dir, '1');
    assert.equal(merged.status, 'DONE');
    assert.equal(merged.closedReason, 'merged');
    assert.equal(merged.closedReasonBy, undefined, 'merged 不需要交代谁关的（合并提交就是证据）');

    await settleIssue(dir, '2', { ok: false, error: '测试没跑过' });
    const failed = await getIssue(dir, '2');
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.closedReason, 'failed');
    assert.equal(failed.reason, '测试没跑过');

    // cancel 与 watcher 的中止都走这一口径。
    await settleIssue(dir, '3', { ok: true, closedReason: 'abandoned', closedBy: 'session-xyz', reason: '人工中止' });
    const abandoned = await getIssue(dir, '3');
    assert.equal(abandoned.status, 'DONE', '中止是关单，不是跑挂');
    assert.equal(abandoned.closedReason, 'abandoned');
    assert.equal(abandoned.closedReasonBy, 'session-xyz');
    assert.equal(abandoned.reason, '人工中止');
    assert.ok(abandoned.closedReasonAt, '要记关单时间');
    assert.equal(abandoned.error, undefined, '不许再往 FAILED 的 error 里塞「人工中止」');
  });
});

test('迟到结算不许改写已落地单的理由', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '4', status: 'DONE', title: '早合了', mergeCommit: SHA, closedReason: 'merged' });
    await settleIssue(dir, '4', { ok: true, closedReason: 'abandoned', closedBy: 'late', reason: '迟到的中止' });
    const row = await getIssue(dir, '4');
    assert.equal(row.status, 'DONE');
    assert.equal(row.closedReason, 'merged', '落地证据在，理由不能被后来的中止覆盖');
  });
});

test('关单理由是枚举：拼错的值在入口就被拒，台账不动', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '8', status: 'RUNNING', title: '拼错理由' });
    const res = await settleIssue(dir, '8', { ok: true, closedReason: 'abandond', reason: '手滑' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'BAD_CLOSED_REASON');
    const row = await getIssue(dir, '8');
    assert.equal(row.status, 'RUNNING', '被拒的结算不许改状态');
    assert.equal(row.closedReason, undefined, '未知理由不许落盘（否则 gapsOf 认不出它）');
  });
});

test('读侧：code_state 渲染出关单理由与 GAP', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '5', title: '合进主干', status: 'DONE', mergeCommit: SHA, closedReason: 'merged' });
    await upsertIssue(dir, { id: '6', title: '叫停', status: 'DONE', closedReason: 'abandoned' });
    await upsertIssue(dir, { id: '7', title: '说不清', status: 'DONE' });
    const report = String((await createTools({ workDir: () => dir }).buildStateTool().execute({}, {}))?.report ?? '');
    assert.match(report, /#6 叫停[^\n]*关单 abandoned/, '有理由就照实写');
    assert.match(report, /#5 合进主干[^\n]*关单 merged/, 'merged 也要标出来，别让 DONE 全是同一种');
    assert.match(report, /#7 说不清[^\n]*GAP DONE_UNEXPLAINED/, 'DONE 说不出理由要在视图里挂出来');
    assert.doesNotMatch(report, /#5 [^\n]*GAP/, '自洽的单不许挂 GAP');
  });
});
