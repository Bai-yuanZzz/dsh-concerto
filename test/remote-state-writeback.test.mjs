// #97 行为验收：远端回写经 upsertIssue 的终态守卫，close 不伪造 DONE、reopen 清 merge 证据。
// 真 git 临时目录，真 upsertIssue 落盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { upsertIssue, getIssue } from '../lib/studio-store.js';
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
