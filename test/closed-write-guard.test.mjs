// #258：把「进没进主干」（isLanded）与「还能不能被改」（isClosed）拆成两个谓词。
// #257 收窄 isLanded 之后，中止单（DONE + abandoned）不再算落地 —— 但它同时也丢了写入保护：
// 迟到结算会把 REVIEW 写回去、把理由改写成 merged/failed。这里钉五件事：
// 1. 两个谓词的分歧只在「DONE + abandoned」这一格；
// 2. 中止单的迟到结算改不动状态、也改不动理由（真 settleIssue 路径）；
// 3. 中止单不许被 set 成 FAILED（重开只放非终态）；
// 4. FAILED 同样是结束：迟到结算翻不回 REVIEW，理由不被改；
// 5. 重做入口（markRunning / set status=READY）显式 reopen，旧理由在同一笔里清掉；
// 6. 合并窗口（REVIEW + mergeCommit）：迟到的失败结算不许占位理由，随后的 merged 照常落地。
import './helpers/coordinate-home.mjs'; // 必须先 import：把 marks 落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { settleIssue } from '../lib/studio-dispatch-land.js';
import { getIssue, isClosed, isLanded, isRedoable, upsertIssue } from '../lib/studio-store.js';
import { markRunning } from '../lib/studio-dispatch-bind.js';
import { setAction } from '../lib/tools-studio-set.js';
import { runCommand } from '../lib/runner.js';

const SHA = 'd'.repeat(40);
const deps = {
  runCommand,
  resolveIssueDir: (d) => d,
  trackStudioChild: () => {},
  executorFor: () => null,
};
const set = (dir, id, extra = {}) => setAction({ deps, args: { id, ...extra }, exec: { agent: { id: 'lead' } }, dir });

async function withLedger(fn) {
  const root = mkdtempSync(join(tmpdir(), 'cs-closed-guard-'));
  try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test('谓词表：isClosed 认「结束」，isLanded 认「落地」，分歧只在 DONE+abandoned', () => {
  const rows = [
    { issue: { status: 'DONE', closedReason: 'abandoned' }, closed: true, landed: false },
    { issue: { status: 'DONE', mergeCommit: SHA, closedReason: 'merged' }, closed: true, landed: true },
    { issue: { status: 'DONE' }, closed: true, landed: true },
    { issue: { status: 'FAILED', closedReason: 'failed' }, closed: true, landed: false },
    { issue: { status: 'REVIEW', mergeCommit: SHA }, closed: true, landed: true },
    { issue: { status: 'REVIEW' }, closed: false, landed: false },
    { issue: { status: 'RUNNING' }, closed: false, landed: false },
    { issue: null, closed: false, landed: false },
  ];
  for (const { issue, closed, landed } of rows) {
    assert.equal(isClosed(issue), closed, `isClosed(${JSON.stringify(issue)})`);
    assert.equal(isLanded(issue), landed, `isLanded(${JSON.stringify(issue)})`);
  }
  assert.equal(isRedoable({ status: 'FAILED' }), true);
  assert.equal(isRedoable({ status: 'DONE', closedReason: 'abandoned' }), false, '中止单要人显式重开，不是自动重做');
});

test('中止单的迟到结算：状态与理由都不动，报告正文照常落盘', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '1', status: 'RUNNING', title: '叫停' });
    await settleIssue(dir, '1', { ok: true, closedReason: 'abandoned', closedBy: 'cs-x', reason: '人工中止' });
    const late = await settleIssue(dir, '1', { ok: true, report: '迟到的实现者报告：改完 src.txt' });
    assert.equal(late.kept, true, `迟到结算应标明 status 被保留：${JSON.stringify(late)}`);
    const first = await getIssue(dir, '1');
    assert.equal(first.status, 'DONE', '中止单不许被打回 REVIEW');
    assert.equal(first.closedReason, 'abandoned', '中止理由不许被改写成 merged/failed');
    assert.equal(first.reason, '人工中止', '关单原因也不许被改写');
    assert.ok(String(first.report ?? '').includes('迟到的实现者报告'), '报告正文照常写入');
    // 迟到的那一侧按 merged 结算（status 同样是 DONE，走的是「已结束不改理由」那条分支，不是 keep）：
    // 中止理由还是不许被改写成 merged —— 单向门，特殊结论不会被后到的合并覆盖。
    await settleIssue(dir, '1', { ok: true, merged: true, report: '迟到的合并回执' });
    const row = await getIssue(dir, '1');
    assert.equal(row.status, 'DONE', 'merged 结算后仍是 DONE');
    assert.equal(row.closedReason, 'abandoned', 'merged 也不能改写中止理由');
    assert.equal(row.reason, '人工中止', '关单原因照旧');
  });
});

test('中止单不许被 set 成 FAILED（重开只放非终态）', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '2', status: 'RUNNING', title: '叫停' });
    await settleIssue(dir, '2', { ok: true, closedReason: 'abandoned', closedBy: 'cs-x', reason: '人工中止' });
    const out = await set(dir, '2', { status: 'FAILED' });
    assert.match(String(out.report ?? ''), /status 未改/, JSON.stringify(out));
    const row = await getIssue(dir, '2');
    assert.equal(row.status, 'DONE', 'FAILED 是终态，不是重开目标');
    assert.equal(row.closedReason, 'abandoned', '被拒的那笔不许动理由');
  });
});

test('FAILED 单的迟到结算：翻不回 REVIEW，理由不被改写', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '3', status: 'RUNNING', title: '跑挂' });
    await settleIssue(dir, '3', { ok: false, error: '测试没跑过' });
    const late = await settleIssue(dir, '3', { ok: true, report: '迟到的报告' });
    assert.equal(late.kept, true, `FAILED 也要 keep：${JSON.stringify(late)}`);
    const row = await getIssue(dir, '3');
    assert.equal(row.status, 'FAILED', 'FAILED 不许被翻成 REVIEW');
    assert.equal(row.closedReason, 'failed', '失败理由照旧');
    assert.equal(row.reason, '测试没跑过');
    assert.ok(String(row.report ?? '').includes('迟到的报告'));
  });
});

// #86 自动合并在实现者还活着时就跑 landMerge（先写 mergeCommit），此后子会话迟到的那笔 {ok:false}
// 会把 closedReason 写成 failed；合并再写 merged 时被“已写过理由”挡住，已合的单就被读成跑挂的。
test('REVIEW+mergeCommit 的合并窗口：迟到的失败结算不写理由，随后的 merged 照常落地', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '7', status: 'RUNNING', title: '窗口里迟到' });
    // 合并落地第一步：mergeCommit 先写、status 仍是 REVIEW、closedReason 还空。
    await upsertIssue(dir, { id: '7', status: 'REVIEW', mergeCommit: SHA });
    const late = await settleIssue(dir, '7', { ok: false, error: '子会话非正常结束' });
    assert.equal(late.kept, true, `窗口里的迟到结算不许翻状态：${JSON.stringify(late)}`);
    let row = await getIssue(dir, '7');
    assert.equal(row.status, 'REVIEW', '状态照旧');
    assert.equal(String(row.closedReason ?? ''), '', '已落地但还没写理由的过渡态，迟到的 failed 不许占位');

    await settleIssue(dir, '7', { ok: true, merged: true });
    row = await getIssue(dir, '7');
    assert.equal(row.status, 'DONE');
    assert.equal(row.closedReason, 'merged', '合并写的 merged 必须落上，不能被迟到的 failed 挡住');
  });
});

test('重做入口：markRunning 与 set status=READY 都能把 FAILED 单放回开工，旧理由同笔清掉', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '4', status: 'RUNNING', title: '跑挂后重派' });
    await settleIssue(dir, '4', { ok: false, error: '测试没跑过' });
    const marked = await markRunning(dir, '4', {});
    assert.equal(marked.status, 'RUNNING', `重派要把失败单改成 RUNNING：${JSON.stringify(marked)}`);
    assert.equal((await getIssue(dir, '4')).closedReason, '', '重做时清掉 failed 理由（不许留 RUNNING+failed）');

    await upsertIssue(dir, { id: '5', status: 'FAILED', closedReason: 'failed', closedReasonBy: 'cs-y', closedReasonAt: 'T', reason: '挂了', title: '跑挂后重开' });
    const out = await set(dir, '5', { status: 'READY' });
    assert.match(String(out.report ?? ''), /已重开/, JSON.stringify(out));
    const row = await getIssue(dir, '5');
    assert.equal(row.status, 'READY');
    assert.equal(row.closedReason, '', 'closedReason 要清');
    assert.equal(row.closedReasonBy, '', '谁关的也要清');
    assert.equal(row.reason, '', '原因也要清');
  });
});

test('DONE 单不被重做入口放行：markRunning 保留原状态', async () => {
  await withLedger(async (dir) => {
    await upsertIssue(dir, { id: '6', status: 'DONE', closedReason: 'merged', mergeCommit: SHA, title: '合了' });
    const marked = await markRunning(dir, '6', {});
    assert.equal(marked.status, 'kept', `DONE 不许被重派翻回 RUNNING：${JSON.stringify(marked)}`);
    assert.equal((await getIssue(dir, '6')).status, 'DONE');
  });
});
