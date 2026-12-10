// #97 行为验收：远端回写经 upsertIssue 的终态守卫，close 不伪造 DONE、reopen 清 merge 证据。
// 真 git 临时目录，真 upsertIssue 落盘。
import './helpers/coordinate-home.mjs';   // 必须是第一个 import：写 childId 要查登记，别查生产 ~/.dsh
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { upsertIssue, getIssue, deleteBareIssue } from '../lib/studio-store.js';
import { markChild } from '../lib/session-roles.js';
import { remoteWriteback } from '../lib/watcher.js';

async function gitRoot() {
  const dir = await mkdtemp(join(tmpdir(), 'issue97-writeback-'));
  await mkdir(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
  return dir;
}

const closeAction = (id) => ({ type: 'setStatus', id, repoId: 101, githubNumber: '12', status: 'DONE' });
const reopenAction = (id, attempt) => ({ type: 'newAttempt', id, attempt });

async function closedLocalIssue(dir, extra = {}) {
  await upsertIssue(dir, { id: '1', title: 'x', status: 'DONE', mergeCommit: 'abc123', ...extra });
}

test('远端 close（非 merged）：翻译成 closedByRemote，状态不被伪造', async () => {
  const dir = await gitRoot();
  try {
    await closedLocalIssue(dir);
    const write = remoteWriteback(closeAction('1'));
    assert.deepEqual(write.patch, { closedByRemote: true });
    const result = await upsertIssue(dir, { id: '1', ...write.patch });
    const row = await getIssue(dir, '1');
    assert.equal(row.status, 'DONE', 'close ≠ merged，仍是 DONE');
    assert.equal(row.closedByRemote, true);
    assert.equal(row.mergeCommit, 'abc123', 'merge 证据不被 close 抹掉');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('远端 reopen：READY + mergeCommit 清空 + remoteReopenAt 留痕', async () => {
  const dir = await gitRoot();
  try {
    await closedLocalIssue(dir);
    const write = remoteWriteback(reopenAction('1', 2));
    assert.equal(write.opts.reopen, true);
    assert.equal(write.opts.source, 'remote');
    const result = await upsertIssue(dir, { id: '1', ...write.patch }, write.opts);
    const row = await getIssue(dir, '1');
    assert.equal(row.status, 'READY');
    assert.equal(row.mergeCommit, undefined, '远端说回到 open，旧 merge 证据必须作废');
    assert.ok(row.remoteReopenAt, 'reopen 留痕 remoteReopenAt');
    assert.equal(row.attempt, 2);
    assert.equal(row.closedByRemote, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('远端 merged PR（remoteMerged:true）：真写 DONE，守卫放行', () => {
  const write = remoteWriteback({ type: 'setStatus', id: '1', status: 'DONE', remoteMerged: true, mergeCommit: 'sha' });
  assert.equal(write.patch.status, 'DONE');
  assert.equal(write.patch.remoteMerged, true);
  assert.equal(write.patch.closedByRemote, undefined);
});

test('本地 DONE 的单被远端回写改成非终态：守卫拒绝（ISSUE_ALREADY_CLOSED）', async () => {
  const dir = await gitRoot();
  try {
    await closedLocalIssue(dir);
    const result = await upsertIssue(dir, { id: '1', status: 'REVIEW' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ISSUE_ALREADY_CLOSED');
    assert.equal((await getIssue(dir, '1')).status, 'DONE');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('带空白的历史状态串不误判：\' done \' 与 DONE 同态放行', async () => {
  const dir = await gitRoot();
  try {
    await upsertIssue(dir, { id: '1', title: 'x', status: ' done ', mergeCommit: 'sha' });
    const result = await upsertIssue(dir, { id: '1', status: 'DONE' }); // 同态幂等写
    assert.equal(result.ok !== false, true);
    assert.equal((await getIssue(dir, '1')).status, 'DONE');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('非状态 action 透传：updateSnapshot / markMissing 走原 patch', () => {
  const snap = remoteWriteback({ type: 'updateSnapshot', repoId: 101, githubNumber: '12', remoteIssueId: 'N', remoteSnapshot: { title: 't', body: 'b', labels: ['a'] }, remoteState: { state: 'open' }, remoteStatus: 'open', remoteMissingStrikes: 0 });
  assert.equal(snap.patch.title, 't');
  assert.deepEqual(snap.patch.tags, ['a']);
  assert.deepEqual(snap.opts, {});
  const miss = remoteWriteback({ type: 'markMissing', remoteMissingStrikes: 3 }, { remoteState: { updatedAt: 'x' } });
  assert.equal(miss.patch.remoteMissingStrikes, 3);
  assert.equal(miss.patch.remoteState.availability, 'remote-missing');
  assert.equal(miss.patch.remoteState.updatedAt, 'x', '保留已有 remoteState');
});

// #228：未落地行的状态单调性。RUNNING 的语义是「有人正在写这个副本」，普通写不许把它打回 READY。
// 事故形态：并发首派里后到者那条 `upsertIssue({status:'READY'})` 覆盖掉先到者刚领到的 RUNNING
// （还返回 ok），台账就留下「READY + childId」—— reconcile 看到的是「没人在跑」，于是再派一个写者。
async function runningRow(dir, id = '5') {
  const childId = `cs-228-${id}`;
  markChild(childId, { role: 'worker', label: `issue:${id}`, issue: id, repo: dir });   // #191：写 childId 得有登记
  await upsertIssue(dir, { id, title: 'x', status: 'READY' });
  await upsertIssue(dir, { id, status: 'RUNNING', childId });
}

test('#228-1 RUNNING 被打回 READY：拒 ISSUE_STATUS_REGRESSION，台账一字不动', async () => {
  const dir = await gitRoot();
  try {
    await runningRow(dir);
    const res = await upsertIssue(dir, { id: '5', status: 'READY' });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'ISSUE_STATUS_REGRESSION');
    assert.equal(res.kept, 'RUNNING', '回执要说清拒绝时这单实际是什么状态');
    const row = await getIssue(dir, '5');
    assert.equal(row.status, 'RUNNING');
    assert.equal(row.childId, 'cs-228-5', '写者位不许被这条写顺手清掉');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('#228-2 三个出口照旧放行：reopen / force / origin:"rollback" / source:"remote"', async () => {
  const escapes = {
    reopen: { reopen: true },
    force: { force: true },
    rollback: { origin: 'rollback' },   // studio-writer.js 的领取失败回滚走这条
    remote: { source: 'remote' },       // 远端说 PR 关掉未合入 → 重新开跑，是远端权威结论
  };
  let n = 0;
  for (const [name, opts] of Object.entries(escapes)) {
    const id = `5${n++}`;   // 会话名全局唯一：每个出口给一个新单号
    const dir = await gitRoot();
    try {
      await runningRow(dir, id);
      const res = await upsertIssue(dir, { id, status: 'READY' }, opts);
      assert.equal(res.ok !== false, true, `${name} 出口被误拦：${JSON.stringify(res)}`);
      assert.equal((await getIssue(dir, id)).status, 'READY', name);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test('#228-3 deleteBareIssue 只删「本轮立起、还没人认领」的裸行', async () => {
  const dir = await gitRoot();
  try {
    await upsertIssue(dir, { id: '6', title: 'bare', status: 'READY' });
    await runningRow(dir, '7');
    markChild('cs-228-8', { role: 'worker', label: 'issue:8', issue: '8', repo: dir });
    await upsertIssue(dir, { id: '8', title: 'review', status: 'REVIEW', childId: 'cs-228-8' });
    assert.equal(await deleteBareIssue(dir, '6'), true, '裸行该删');
    assert.equal(await getIssue(dir, '6'), undefined, '删掉后就不在台账里了（不再占待开工区）');
    assert.equal(await deleteBareIssue(dir, '7'), false, '领成 RUNNING+childId 的行是别人的现场，不删');
    assert.equal((await getIssue(dir, '7'))?.childId, 'cs-228-7');
    assert.equal(await deleteBareIssue(dir, '8'), false, '非 READY 的行不删');
    assert.equal(await deleteBareIssue(dir, '404'), false, '本来就没有的行返回 false（不是错误）');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
