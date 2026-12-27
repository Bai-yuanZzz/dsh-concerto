// #260：中止单（DONE + closedReason='abandoned'，由 cancel 的真实路径 settleIssue 落）能被 code_merge
// 真合进主干 —— isLanded 收窄后它既不算已落地、也没有 mergeCommit，闸序一道道走完就落地了。
// 这里钉三条：中止单拒合（ISSUE_ABANDONED，副本与台账都不动）、重开后能正常合、真合过的照旧 ALREADY_MERGED。
// 真建仓、真合并、真拆副本，不 mock git。
import './helpers/coordinate-home.mjs'; // 必须最先 import：把 marks 落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue, commitWorktreePending, mergeWorkspace, landMerge } from '../lib/concerto-dispatch.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { settleIssue } from '../lib/concerto-dispatch-land.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { setAction } from '../lib/tools-concerto-set.js';

const ID = '9101';
const MERGED_ID = '9102';

const setDeps = {
  runCommand,
  resolveIssueDir: (d) => d,
  trackConcertoChild: () => {},
  executorFor: () => null,
};
const set = (dir, id, extra = {}) => setAction({ deps: setDeps, args: { id, ...extra }, exec: { agent: { id: 'lead' } }, dir });

async function makeRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-merge-abandoned-${tag}-`));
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

// 一份「已写完待合并」的单：副本里有提交、审校 PASS。中止时副本原样留着（cancel 不拆副本）。
async function stageReview(id, dir) {
  const prepared = await prepareIssue({ dir, issue: { id, title: 'abandoned-merge', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  mkdirSync(join(prepared.worktree, 'src'), { recursive: true });
  writeFileSync(join(prepared.worktree, 'src', 'a.txt'), 'CHANGED\n');
  assert.equal((await commitWorktreePending(prepared.worktree, id, runCommand)).ok, true);
  await stampReviewStart(dir, id);
  assert.equal((await recordReview(dir, id, { verdict: 'PASS', by: 'rv-260', byRole: 'reviewer' })).ok, true);
  return prepared;
}

test('中止单拒合：ISSUE_ABANDONED，不落地、不拆副本、台账不动', async () => {
  const { dir, count } = await makeRepo('refuse');
  try {
    const prepared = await stageReview(ID, dir);
    // 与 lib/runtime.js 的 cancel 同一口径
    await settleIssue(dir, ID, { ok: true, closedReason: 'abandoned', closedBy: 'cs-x', reason: '人工中止' });
    const row = await getIssue(dir, ID);
    assert.equal(row.status, 'DONE');
    assert.equal(row.closedReason, 'abandoned');

    const before = await count();
    const res = await mergeWorkspace({ issue: row, dir, runCommand });
    assert.equal(res.code, 'ISSUE_ABANDONED', JSON.stringify(res));
    assert.ok(String(res.reason ?? '').includes(`code_op set id=${ID} status=READY`), '回执要给重开口');
    assert.equal(await count(), before, '没有产生合并提交');
    assert.equal((await getIssue(dir, ID)).closedReason, 'abandoned', '台账理由不许被合并路径改写成 merged');
    assert.ok(prepared.worktree, '副本留着当现场');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('中止单重开（set status=READY）后能正常合并', async () => {
  const { dir } = await makeRepo('reopen');
  try {
    await stageReview(ID, dir);
    await settleIssue(dir, ID, { ok: true, closedReason: 'abandoned', closedBy: 'cs-x', reason: '人工中止' });

    const out = await set(dir, ID, { status: 'READY' });
    assert.match(String(out.report ?? ''), /已重开/, JSON.stringify(out));
    const row = await getIssue(dir, ID);
    assert.equal(row.status, 'READY');
    assert.equal(String(row.closedReason ?? ''), '', '重开要清理由，否则 READY + abandoned 自相矛盾');

    const res = await mergeWorkspace({ issue: row, dir, runCommand });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.mergeCommit), /^[0-9a-f]{7,40}$/);
    await landMerge({ dir, issue: await getIssue(dir, ID), id: ID, runCommand });
    const landed = await getIssue(dir, ID);
    assert.equal(landed.status, 'DONE');
    assert.equal(landed.closedReason, 'merged');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真合过的单（DONE + mergeCommit）照旧短路 ALREADY_MERGED，不看理由', async () => {
  const { dir } = await makeRepo('merged');
  try {
    await upsertIssue(dir, {
      id: MERGED_ID, status: 'DONE', mergeCommit: 'd'.repeat(40), closedReason: 'merged', title: '合了',
    });
    const res = await mergeWorkspace({ issue: await getIssue(dir, MERGED_ID), dir, runCommand });
    assert.equal(res.code, 'ALREADY_MERGED', JSON.stringify(res));
    assert.equal(res.mergeCommit, 'd'.repeat(40));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
