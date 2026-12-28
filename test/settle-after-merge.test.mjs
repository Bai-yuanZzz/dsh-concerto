// #94：自动合并后子会话的收尾写入把 status 打回 REVIEW。
// 钉住：真 git 时序（建仓→副本提交→审校 PASS→合并→合并之后再写）里，
// 终态单的 status 不会被迟到写入打回非终态，而报告正文等字段照常落盘。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mergeWorkspace, settleIssue } from '../lib/concerto-dispatch.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { runCommand as rc } from '../lib/runner.js';

async function makeRepo(label) {
  const repo = mkdtempSync(join(tmpdir(), `cs-settle94-${label}-`));
  const g = async (cmd) => {
    const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${cmd} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
  await g('init -q -b main');
  await g('-c user.name=t -c user.email=t@t commit --allow-empty -q -m init');
  // 副本放仓库外：放里面会被主树当成未跟踪文件，漂移闸会拦。
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await g(`worktree add -q -b issue-94 "${wt}"`);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  const c = await rc(`git -C "${wt}" add -A && git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m work`, { timeoutMs: 60000 });
  if (c.code !== 0) throw new Error(`worktree commit => ${c.code} ${c.stderr}`);
  await upsertIssue(repo, { id: '94', status: 'REVIEW', worktree: wt, write_scope: ['**'], title: '自动合并后被收尾写入打回' });
  await stampReviewStart(repo, '94'); // 夹具没有真派单，起点按副本现 HEAD 手记
  await recordReview(repo, '94', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
  return { repo, wt };
}

function cleanup(repo) {
  rmSync(repo, { recursive: true, force: true });
  rmSync(join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`), { recursive: true, force: true });
}

test('合并落地后迟到的结算 / 内容写入不打回 status，也不清 mergeCommit', async () => {
  const { repo } = await makeRepo('late');
  try {
    const merged = await mergeWorkspace({ issue: await getIssue(repo, '94'), dir: repo, runCommand: (command, opts) => rc(command, opts) });
    assert.equal(merged.ok, true, `应先合并成功：${JSON.stringify(merged)}`);
    const mergeCommit = merged.mergeCommit;
    assert.ok(mergeCommit, '合并回执应带 mergeCommit');

    // landMerge 的收尾：写 DONE。
    await settleIssue(repo, '94', { ok: true, merged: true });
    assert.equal((await getIssue(repo, '94')).status, 'DONE', '落地后应是 DONE');

    // 合并之后子会话迟到的结算：只更新报告，status 不动（回执如实说 kept）。
    const late = await settleIssue(repo, '94', { ok: true, report: '迟到的实现者报告：改完 src.txt' });
    assert.equal(late.kept, true, '结算回执应标明 status 被保留');
    const row = await getIssue(repo, '94');
    assert.equal(row.status, 'DONE', '迟到结算不许把 DONE 打回 REVIEW');
    assert.equal(row.mergeCommit, mergeCommit, 'mergeCommit 不许被清');
    assert.ok(String(row.report ?? '').includes('迟到的实现者报告'), '报告正文照常落盘');

    // code_op set report= + status=REVIEW（同一 bug 的另一条写入路径）：status 拒不落，正文照写。
    const refused = await upsertIssue(repo, { id: '94', status: 'REVIEW', report: '合并后补的报告' });
    assert.equal(refused.ok, false, 'status 回退应被守卫拒绝');
    assert.equal(refused.code, 'ISSUE_ALREADY_CLOSED');
    assert.equal((await getIssue(repo, '94')).status, 'DONE', '拒绝的 status 没落盘');
    await upsertIssue(repo, { id: '94', report: '合并后补的报告' });
    assert.ok(String((await getIssue(repo, '94')).report ?? '').includes('合并后补的报告'), '不带 status 的内容写照常落盘');

    // 真改动已进主干，不是「台账说合了」。
    assert.ok(readFileSync(join(repo, 'src.txt'), 'utf8').includes('CHANGED'), '副本改动已落地');
  } finally {
    cleanup(repo);
  }
});

test('反向：RUNNING→REVIEW 的普通结算照常工作（守卫不能把正常路径拦死）', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'cs-settle94-normal-'));
  try {
    await upsertIssue(repo, { id: '95', status: 'RUNNING' });
    const settled = await settleIssue(repo, '95', { ok: true, report: '写完，待合并' });
    assert.equal(settled.status, 'REVIEW');
    assert.equal((await getIssue(repo, '95')).status, 'REVIEW', 'RUNNING→REVIEW 必须照常');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
