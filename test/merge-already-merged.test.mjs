/**
 * #129：已合并单（或其残留空壳副本）再走 code_merge 必须回 ALREADY_MERGED，不许在空壳里
 * 跑出假的 TEST_FAILED。真建仓、真合并、真拆副本，不 mock git。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue, commitWorktreePending, mergeWorkspace, landMerge } from '../lib/concerto-dispatch.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';

const ID = '9001';
const SHELL_ID = '9002';

async function makeRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-already-merged-${tag}-`));
  const git = async (args) => {
    // gate: safe dir 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码的固定串
    // #358：夹具里的 git 一律 argv（shell:false，省一次 cmd.exe）；字符串形态已被下面的 assert 挡死。
    assert(Array.isArray(args), 'git 只接 argv 数组：字符串形状要过 shell，正是本单要拆掉的东西');
    const r = await runCommand(['git', '-C', dir, ...args], { cwd: dir, timeoutMs: 60000 });
    assert.equal(r.code, 0, `git ${args.join(' ')} 失败（exit ${r.code}）：${r.stderr || r.stdout}`);
    return r;
  };
  // gate: safe dir 是 mkdtempSync 现建的临时目录
  const init = await runCommand(['git', 'init', '-q', '-b', 'main', dir], { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(['add', '-A']);
  await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  const count = async () => String((await git(['rev-list', '--count', 'HEAD'])).stdout).trim();
  return { dir, git, count };
}

test('已 DONE 的单再合：ALREADY_MERGED、mergeCommit 不变、不产生第二次合并提交', async () => {
  const { dir, git, count } = await makeRepo('done');
  try {
    const prepared = await prepareIssue({ dir, issue: { id: ID, title: 'x', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    mkdirSync(join(prepared.worktree, 'src'), { recursive: true });
    writeFileSync(join(prepared.worktree, 'src', 'a.txt'), 'CHANGED\n');
    assert.equal((await commitWorktreePending(prepared.worktree, ID, runCommand)).ok, true);
    await stampReviewStart(dir, ID); // 夹具没有真派单，起点按副本现 HEAD 手记
    assert.equal((await recordReview(dir, ID, { verdict: 'PASS', by: 'rv-129', byRole: 'reviewer' })).ok, true);

    const first = await mergeWorkspace({ issue: await getIssue(dir, ID), dir, runCommand });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.match(String(first.mergeCommit), /^[0-9a-f]{7,40}$/);
    await landMerge({ dir, issue: await getIssue(dir, ID), id: ID, runCommand });
    assert.equal((await getIssue(dir, ID)).status, 'DONE');

    // 复现 #126 现场：拆副本成功但目录/指针残留（cleanup 后目录为空壳，台账仍指它）。
    await upsertIssue(dir, { id: ID, worktree: prepared.worktree, status: 'DONE' });
    mkdirSync(prepared.worktree, { recursive: true });

    const before = await count();
    const row = await getIssue(dir, ID);
    const again = await mergeWorkspace({ issue: row, dir, runCommand });
    assert.equal(again.code, 'ALREADY_MERGED', JSON.stringify(again));
    assert.equal(again.mergeCommit, first.mergeCommit);
    assert.equal(await count(), before, '没有产生第二次合并提交');
    const after = await getIssue(dir, ID);
    assert.equal(after.status, 'DONE');
    assert.equal(after.mergeCommit, first.mergeCommit, '台账 mergeCommit 没被覆盖');
    assert.match(again.reason, new RegExp(String(first.mergeCommit).slice(0, 8)));
    assert.equal(String((await git(['worktree', 'list', '--porcelain'])).stdout).includes(prepared.worktree), false, '副本确实已从 git 摘掉');

    // 台账证据排在 NO_WORKSPACE 之前：目录彻底没了也仍要说「已经合过了」，别让调用方以为副本丢了。
    rmSync(prepared.worktree, { recursive: true, force: true });
    const noDir = await mergeWorkspace({ issue: await getIssue(dir, ID), dir, runCommand });
    assert.equal(noDir.code, 'ALREADY_MERGED', JSON.stringify(noDir));
    assert.equal(noDir.mergeCommit, first.mergeCommit);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('空壳副本（台账无 mergeCommit）也回 ALREADY_MERGED；目录真没了仍是 NO_WORKSPACE', async () => {
  const { dir, git } = await makeRepo('shell');
  try {
    const prepared = await prepareIssue({ dir, issue: { id: SHELL_ID, title: 'y', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    // 真拆一次：git worktree remove 之后目录没了，再按 #126 现场留一个空目录。
    await git(['worktree', 'remove', '--force', prepared.worktree]);
    mkdirSync(prepared.worktree, { recursive: true });
    const row = await getIssue(dir, SHELL_ID);
    assert.equal(String(row.mergeCommit ?? ''), '', '台账没有合并证据，走的是空壳分支');

    const res = await mergeWorkspace({ issue: row, dir, runCommand });
    assert.equal(res.code, 'ALREADY_MERGED', JSON.stringify(res));
    assert.match(res.reason, /空壳/);

    // 既有语义不许改坏：目录不存在 = NO_WORKSPACE（现有测试依赖它）。
    rmSync(prepared.worktree, { recursive: true, force: true });
    const gone = await mergeWorkspace({ issue: await getIssue(dir, SHELL_ID), dir, runCommand });
    assert.equal(gone.code, 'NO_WORKSPACE', JSON.stringify(gone));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
