// #161 闸失败证据落账：TEST_FAILED / TEST_UNVERIFIED 必须把 exitCode + 输出尾部写进台账；
// 自动合并失败时 reviewNote 必须保留整段 reason（不许 split('\n')[0] 把证据截掉）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mergeWorkspace } from '../lib/studio-dispatch.js';
import { autoMergeAfterPass } from '../lib/index.js';
import { upsertIssue, getIssue } from '../lib/studio-store.js';

const BOOM = 'boom: 1 failing';

function setupRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-gate-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, 'wt');
  mkdirSync(wt, { recursive: true });
  // 合并目标有 test 脚本 → 测试闸会跑；副本脚本为空不改写 → stages=目标原文。
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }));
  writeFileSync(join(wt, 'package.json'), JSON.stringify({ scripts: {} }));
  return { dir, wt };
}

// git 命令（漂移闸/副本状态）放行；判据子进程（数组参数）回 PASS；测试命令一律假红。
const fakeRun = async (cmd) => {
  if (Array.isArray(cmd)) return { code: 0, stdout: JSON.stringify({ verdict: 'PASS', hits: [], warnings: [] }), stderr: '' };
  if (String(cmd).startsWith('git ')) return { code: 0, stdout: '', stderr: '' };
  return { code: 1, stdout: BOOM, stderr: '' };
};

const PASS_REVIEW = { verdict: 'PASS', by: 'r1', at: new Date().toISOString() };

test('TEST_FAILED 落账带 exitCode 与输出尾部（证据通道：recordGate extra）', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = { id: '161a', worktree: wt, write_scope: ['**'], review: PASS_REVIEW, status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'TEST_FAILED');
  const stored = await getIssue(dir, '161a');
  assert.equal(stored?.gate?.code, 'TEST_FAILED');
  assert.equal(stored?.gate?.exitCode, 1, 'exitCode 必须落账');
  assert.ok(String(stored?.gate?.outputTail ?? '').includes(BOOM), '输出尾部必须落账');
});

test('自动合并失败时 reviewNote 保留整段 reason（不许 split 首行丢证据）', async (t) => {
  const { dir, wt } = setupRepo(t);
  await upsertIssue(dir, { id: '161b', worktree: wt, write_scope: ['**'], review: PASS_REVIEW, status: 'REVIEW' });
  const res = await autoMergeAfterPass({ dir, issueId: '161b', runCommand: fakeRun });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'TEST_FAILED');
  const stored = await getIssue(dir, '161b');
  assert.ok(String(stored?.reviewNote ?? '').includes(BOOM), 'reviewNote 必须含输出尾部');
});
