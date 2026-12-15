// #256：只读读模型的四条 GAP 各钉一次，外加一个「自洽就闭嘴」的正例。
// 判据全部写在台账行 + 调用方给的 evidence 上（模块自己不跑 git、不读盘）。
import './helpers/coordinate-home.mjs'; // 必须先 import：把 marks 落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';

import { outcomeOf, gapsOf, CLOSED_REASONS } from '../lib/concerto-outcome.js';

const SHA = 'f'.repeat(40);

test('GAP: DONE 既没 mergeCommit 也没理由 = 说不出凭什么结束', () => {
  assert.deepEqual(gapsOf({ id: '1', status: 'DONE' }), ['DONE_UNEXPLAINED']);
  // 有合并提交的 DONE 自洽（存量 11 单里 7 条就是这种）。
  assert.deepEqual(gapsOf({ id: '2', status: 'DONE', mergeCommit: SHA }, { reachable: true }), []);
});

test('GAP: FAILED 的 error 写的是「人工中止」= 借 FAILED 当中止用', () => {
  assert.deepEqual(gapsOf({ id: '3', status: 'FAILED', error: '人工中止' }), ['FAILED_BORROWED']);
  // 普通失败不报 —— 不是所有 FAILED 都有问题。
  assert.deepEqual(gapsOf({ id: '4', status: 'FAILED', error: '测试没跑过' }), []);
});

test('GAP: FAILED 且 error 为空 = 写点未定位，与「借义」互斥且不许合并成一条', () => {
  assert.deepEqual(gapsOf({ id: '13', status: 'FAILED' }), ['FAILED_UNWRITTEN']);
  // 全是空白也算没写（trim 后判）。
  assert.deepEqual(gapsOf({ id: '13', status: 'FAILED', error: '   ' }), ['FAILED_UNWRITTEN']);
  // 两条互斥：一个行不能同时既是「未定位」又是「借义」。
  assert.ok(!gapsOf({ id: '13', status: 'FAILED' }).includes('FAILED_BORROWED'));
  assert.ok(!gapsOf({ id: '13', status: 'FAILED', error: '人工中止' }).includes('FAILED_UNWRITTEN'));
  // 存量 #50/#52/#53 的真实形状：status=FAILED、error 空、mergeCommit 在册但主干找不到 → 两码同时挂。
  assert.deepEqual(
    gapsOf({ id: '50', status: 'FAILED', mergeCommit: SHA }, { reachable: false }),
    ['FAILED_UNWRITTEN', 'ORPHAN_MERGE'],
  );
});

test('GAP: 登记了 mergeCommit 但主干上找不到（孤儿），判不了时不报', () => {
  assert.deepEqual(gapsOf({ id: '5', status: 'FAILED', error: '测试没跑过', mergeCommit: SHA }, { reachable: false }), ['ORPHAN_MERGE']);
  // reachable=null（git 跑不动）与压根没查都不是证据：判不了就不许报。
  assert.deepEqual(gapsOf({ id: '5', status: 'FAILED', error: '测试没跑过', mergeCommit: SHA }, { reachable: null }), []);
  assert.deepEqual(gapsOf({ id: '5', status: 'FAILED', error: '测试没跑过', mergeCommit: SHA }), []);
});

test('GAP: 理由写 merged 却没有 mergeCommit = 理由与证据对不上', () => {
  assert.deepEqual(gapsOf({ id: '6', status: 'DONE', closedReason: 'merged' }), ['MERGED_NO_EVIDENCE']);
});

test('正例：DONE + 可达 sha + 理由 merged → 一个 GAP 都没有', () => {
  const out = outcomeOf({ id: '7', status: 'DONE', mergeCommit: SHA, closedReason: 'merged' }, { reachable: true });
  assert.deepEqual(out.gaps, []);
  assert.equal(out.kind, 'merged');
});

test('kind 映射与枚举：open / merged / abandoned / failed，枚举五个且冻结', () => {
  assert.deepEqual([...CLOSED_REASONS], ['merged', 'abandoned', 'superseded', 'blocked', 'failed']);
  assert.ok(Object.isFrozen(CLOSED_REASONS), '枚举要冻结，加值必须改代码');
  assert.equal(outcomeOf({ id: '8', status: 'READY' }).kind, 'open');
  assert.equal(outcomeOf({ id: '9', status: 'DONE', mergeCommit: SHA }).kind, 'merged', '有 sha 的 DONE 隐含 merged');
  assert.equal(outcomeOf({ id: '10', status: 'DONE', closedReason: 'abandoned' }).kind, 'abandoned');
  assert.equal(outcomeOf({ id: '11', status: 'FAILED' }).kind, 'failed');
  assert.equal(outcomeOf({ id: '12', status: 'DONE' }).closedReason, '', '没有理由时是空串，不是 undefined');
});
