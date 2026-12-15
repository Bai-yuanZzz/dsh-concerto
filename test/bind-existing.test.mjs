// dispatch.bindExisting：外部执行器自己起的会话绑到单上。
// 钉住四条边界：换绑要 force、无 force 撞 CHILD_CONFLICT、FAILED 可绑 / DONE 拒、parentId 要落进会话标记
// （漏了 parentId，lib/index.js 的记忆回写与压缩提醒会静默降级成 issue 目录）。
// #147：会写 marks 的测试先把落盘目录挪到临时目录（必须在 session-roles 之前 import）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindExisting, prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { markOf, unmarkChild } from '../lib/session-roles.js';
import { runCommand } from '../lib/runner.js';

async function makeRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'bind-existing-'));
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await git('add .');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  await prepareIssue({ dir, issue: { id: '950', title: 't', body: '' }, runCommand });
  return dir;
}

test('绑定建副本 + 记 childId + parentId 落进标记，状态置 RUNNING', async () => {
  const dir = await makeRepo();
  try {
    const b1 = await bindExisting({ repoDir: dir, issueId: '950', sessionId: 'bot-1', parentId: 'lead', runCommand });
    assert.equal(b1.ok, true, JSON.stringify(b1));
    assert.equal(markOf('bot-1')?.worktree, b1.worktree);
    assert.equal(markOf('bot-1')?.parentId, 'lead');
    assert.equal((await getIssue(dir, '950'))?.childId, 'bot-1');
    // #178：登记 = 有人真在写，状态必须置 RUNNING（并发闸只数 RUNNING）。
    assert.equal((await getIssue(dir, '950'))?.status, 'RUNNING');
    assert.equal(b1.status, 'RUNNING');
    const b2 = await bindExisting({ repoDir: dir, issueId: '950', sessionId: 'bot-1', runCommand });
    assert.equal(b2.ok, true);
    assert.equal(b2.reused, true);
    assert.equal((await getIssue(dir, '950'))?.status, 'RUNNING', '幂等重绑也补状态');
  } finally {
    unmarkChild('bot-1', { issue: '950' });
  }
});

test('换绑：无 force 撞 CHILD_CONFLICT，force 放行', async () => {
  const dir = await makeRepo();
  try {
    await bindExisting({ repoDir: dir, issueId: '950', sessionId: 'bot-1', runCommand });
    const noForce = await bindExisting({ repoDir: dir, issueId: '950', sessionId: 'bot-2', runCommand });
    assert.equal(noForce.ok, false);
    assert.equal(noForce.code, 'CHILD_CONFLICT');
    const forced = await bindExisting({ repoDir: dir, issueId: '950', sessionId: 'bot-2', parentId: 'lead', force: true, runCommand });
    assert.equal(forced.ok, true, JSON.stringify(forced));
    assert.equal((await getIssue(dir, '950'))?.childId, 'bot-2');
    assert.equal(markOf('bot-2')?.parentId, 'lead');
  } finally {
    unmarkChild('bot-1', { issue: '950' });
    unmarkChild('bot-2', { issue: '950' });
  }
});

test('FAILED 可绑（重做正常流程），DONE 拒', async () => {
  const dir = await makeRepo();
  try {
    await upsertIssue(dir, { id: '951', status: 'FAILED' });
    const failed = await bindExisting({ repoDir: dir, issueId: '951', sessionId: 'bot-3', runCommand });
    assert.equal(failed.ok, true, JSON.stringify(failed));
    await upsertIssue(dir, { id: '952', status: 'DONE' });
    const done = await bindExisting({ repoDir: dir, issueId: '952', sessionId: 'bot-4', runCommand });
    assert.equal(done.ok, false);
    assert.equal(done.code, 'ISSUE_CLOSED');
  } finally {
    unmarkChild('bot-3', { issue: '951' });
  }
});
