// #299 PR 审校回写：PASS→approve、FAIL→request-changes、幂等重放不重发、
// 失败不回滚本地 verdict、无 PR 零 gh 调用、报告截断显式注明、分页拉全量 marker、
// PR 模式首次审校（PASS 时无 PR）在建 PR 落账后补触发回写一次。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand as rc } from '../lib/runner.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { buildPrReviewBodies, syncPrReview, reviewMarker } from '../lib/concerto-pr-review.js';
import { REPORT_MAX } from '../lib/concerto-review-parse.js';
import { submitPrForIssue } from '../lib/concerto-pr-create.js';

async function git(cwd, args) {
  const r = await rc(`git -C "${cwd}" ${args}`, { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error(`git ${args} => ${r.code} ${r.stderr}`);
  return r;
}

async function makeFixture({ withPr = true, report, withRemote = false } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'cs-prrev-'));
  await git(repo, 'init -q -b main');
  writeFileSync(join(repo, '.gitignore'), '.Concerto/\n');
  await git(repo, 'add -A');
  await git(repo, '-c user.name=t -c user.email=t@t commit -q -m init');
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await git(repo, `worktree add -q -b issue-299 "${wt}"`);
  writeFileSync(join(wt, 'src.txt'), 'changed\n');
  await git(wt, 'add -A');
  await git(wt, '-c user.name=t -c user.email=t@t commit -q -m work');
  let remote = '';
  if (withRemote) {
    remote = `${repo}-remote.git`;
    await git(repo, `init --bare -q "${remote}"`);
    await git(wt, `remote add origin "${remote}"`);
  }
  const sha = String((await git(wt, 'rev-parse HEAD')).stdout).trim();
  await upsertIssue(repo, {
    id: '299', title: 'PR 审校回写', status: 'REVIEW', worktree: wt,
    folders: ['src'], ...(withPr ? { prUrl: 'https://github.com/acme/app/pull/42' } : {}),
    ...(report ? { report } : {}),
  });
  await stampReviewStart(repo, '299', { sha });
  return { repo, wt, sha, remote };
}

function cleanup(fx) {
  rmSync(fx.repo, { recursive: true, force: true });
  rmSync(fx.wt, { recursive: true, force: true });
  if (fx.remote) rmSync(fx.remote, { recursive: true, force: true });
}

/** 有状态的 gh 替身：记住已发的 review / comment，重放时读回来。 */
function makeGhStub({ sha, viewFail = false, viewState = 'OPEN', viewHead, ownPrOnFirst = false, list = [], commentPages = null, reviewPages = null } = {}) {
  const calls = [];
  const state = { reviews: [], comments: [] };
  const run = async (command, opts) => {
    calls.push({ command: [...command], opts });
    if (!(Array.isArray(command) && command[0] === 'gh')) {
      throw new Error(`unexpected non-gh command: ${JSON.stringify(command)}`);
    }
    if (command[1] === 'api') {
      const path = String(command[2] ?? '');
      if (path.includes('/issues/') && path.includes('/comments')) {
        return { code: 0, stderr: '', stdout: JSON.stringify(commentPages ?? [state.comments]) };
      }
      if (path.includes('/pulls/') && path.includes('/reviews')) {
        return { code: 0, stderr: '', stdout: JSON.stringify(reviewPages ?? [state.reviews]) };
      }
      return { code: 1, stdout: '', stderr: `unexpected gh api path: ${path}` };
    }
    const sub = command[2];
    const num = command[3];
    const flagValue = (name) => command[command.indexOf(name) + 1];
    if (sub === 'view') {
      if (viewFail) return { code: 1, stdout: '', stderr: 'network down' };
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({
          id: `PR_${num}`, number: Number(num), state: viewState, url: `https://github.com/acme/app/pull/${num}`,
          headRefOid: viewHead ?? sha, headRefName: 'issue-299', baseRefName: 'main',
          headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' },
          mergedAt: null, mergeCommit: null,
        }),
      };
    }
    if (sub === 'list') {
      return { code: 0, stderr: '', stdout: JSON.stringify(list) };
    }
    if (sub === 'create') {
      return { code: 0, stderr: '', stdout: 'https://github.com/acme/app/pull/42\n' };
    }
    if (sub === 'review') {
      const flag = command.find((c) => ['--approve', '--request-changes', '--comment'].includes(c));
      if (ownPrOnFirst && (flag === '--approve' || flag === '--request-changes')) {
        return { code: 1, stdout: '', stderr: 'GraphQL: Can not approve your own pull request (addPullRequestReview)' };
      }
      state.reviews.push({
        state: flag === '--approve' ? 'APPROVED' : flag === '--request-changes' ? 'CHANGES_REQUESTED' : 'COMMENTED',
        body: flagValue('--body') ?? '',
      });
      return { code: 0, stdout: `https://github.com/acme/app/pull/${num}#pullrequestreview-1\n`, stderr: '' };
    }
    if (sub === 'comment') {
      state.comments.push({ body: flagValue('--body') ?? '' });
      return { code: 0, stdout: `https://github.com/acme/app/pull/${num}#issuecomment-1\n`, stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls, state };
}

const writes = (gh) => gh.calls.filter((c) => ['review', 'comment'].includes(c.command[2]));

test('PASS：提交 approve review + 报告评论，marker 含 issue/sha/verdict，台账记 prReview 回执', async () => {
  const fx = await makeFixture();
  try {
    const gh = makeGhStub({ sha: fx.sha });
    const rec = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: '审校通过，无阻断。', runCommand: gh.run,
    });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    assert.equal(rec.review.verdict, 'PASS');
    assert.equal(rec.prReview.ok, true, JSON.stringify(rec.prReview));
    assert.equal(rec.prReview.event, 'APPROVE');
    assert.equal(rec.prReview.posted, true);

    const reviewCall = gh.calls.find((c) => c.command[2] === 'review');
    const reviewBody = reviewCall.command[reviewCall.command.indexOf('--body') + 1];
    const marker = `<!--concerto:review:299:${fx.sha}:PASS-->`;
    assert.ok(reviewCall.command.includes('--approve'));
    assert.equal(reviewCall.command[reviewCall.command.indexOf('--repo') + 1], 'acme/app');
    assert.ok(reviewBody.includes(marker), reviewBody);

    const commentCall = gh.calls.find((c) => c.command[2] === 'comment');
    const commentBody = commentCall.command[commentCall.command.indexOf('--body') + 1];
    assert.ok(commentBody.includes('审校通过，无阻断。'));
    assert.ok(commentBody.includes(marker));

    const row = await getIssue(fx.repo, '299');
    assert.equal(row.review.verdict, 'PASS');
    assert.equal(row.prReview.ok, true);
    assert.equal(row.prReview.event, 'APPROVE');
    assert.equal(row.prReview.prNumber, '42');
    assert.equal(row.prReview.code, undefined);
  } finally { cleanup(fx); }
});

test('FAIL：提交 request-changes review，本地 review.verdict 仍为 FAIL', async () => {
  const fx = await makeFixture();
  try {
    const gh = makeGhStub({ sha: fx.sha });
    const rec = await recordReview(fx.repo, '299', {
      verdict: 'FAIL', by: 'main', byRole: 'main', report: '发现 1 项阻断问题。', runCommand: gh.run,
    });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    assert.equal(rec.prReview.ok, true, JSON.stringify(rec.prReview));
    assert.equal(rec.prReview.event, 'REQUEST_CHANGES');
    const reviewCall = gh.calls.find((c) => c.command[2] === 'review');
    assert.ok(reviewCall.command.includes('--request-changes'));
    const row = await getIssue(fx.repo, '299');
    assert.equal(row.review.verdict, 'FAIL');
    assert.equal(row.prReview.event, 'REQUEST_CHANGES');
  } finally { cleanup(fx); }
});

test('幂等：同一结论重复同步不再发 review / comment', async () => {
  const fx = await makeFixture();
  try {
    const gh = makeGhStub({ sha: fx.sha });
    const first = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: '报告正文', runCommand: gh.run,
    });
    assert.equal(first.prReview.posted, true);
    assert.equal(writes(gh).length, 2);
    const second = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: '报告正文', runCommand: gh.run,
    });
    assert.equal(second.ok, true);
    assert.equal(second.prReview.ok, true);
    assert.equal(second.prReview.already, true);
    assert.equal(second.prReview.posted, false);
    assert.equal(writes(gh).length, 2, 'replay must not post again');
    assert.equal(gh.state.reviews.length, 1);
    assert.equal(gh.state.comments.length, 1);
  } finally { cleanup(fx); }
});

test('失败不回滚本地结论：gh 读失败只记 warning 与台账 prReview，review.verdict 保留', async () => {
  const fx = await makeFixture();
  try {
    const gh = makeGhStub({ sha: fx.sha, viewFail: true });
    const rec = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: '报告正文', runCommand: gh.run,
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.review.verdict, 'PASS');
    assert.equal(rec.prReview.ok, false);
    assert.equal(rec.prReview.code, 'PR_READ_FAILED');
    assert.match(rec.prReview.warning, /PR 审校回写失败（PR_READ_FAILED）/);
    assert.equal(writes(gh).length, 0);
    const row = await getIssue(fx.repo, '299');
    assert.equal(row.review.verdict, 'PASS');
    assert.equal(row.prReview.ok, false);
    assert.equal(row.prReview.code, 'PR_READ_FAILED');
  } finally { cleanup(fx); }
});

test('无 PR：recordReview 零 gh 调用，不落 prReview 字段', async () => {
  const fx = await makeFixture({ withPr: false });
  try {
    const calls = [];
    const run = async (cmd) => { calls.push(cmd); throw new Error('no gh expected'); };
    const rec = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: '报告正文', runCommand: run,
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.prReview, undefined);
    assert.equal(calls.length, 0);
    const row = await getIssue(fx.repo, '299');
    assert.equal(row.review.verdict, 'PASS');
    assert.equal(row.prReview, undefined);
  } finally { cleanup(fx); }
});

test('报告超长：按 REPORT_MAX 截断并在评论里注明已截断；正文自带截断串不误判为截断', async () => {
  const longReport = `${'A'.repeat(4000)}MIDDLE_DROPPED${'B'.repeat(4500)}`;
  const bodies = buildPrReviewBodies({
    id: '299', sha: 'a'.repeat(40), review: { verdict: 'PASS', by: 'main', report: longReport },
  });
  assert.equal(bodies.truncated, true);
  assert.ok(bodies.commentBody.includes('…(truncated)…'));
  assert.ok(bodies.commentBody.includes(`按 ${REPORT_MAX} 字上限截断`));
  assert.ok(!bodies.commentBody.includes('.Concerto/issues/'), '不再指向台账里并不存在的完整版');
  assert.ok(bodies.commentBody.includes(reviewMarker('299', 'a'.repeat(40), 'PASS')));
  assert.ok(!bodies.commentBody.includes('MIDDLE_DROPPED'));

  // 正文自带截断串、长度未超上限：不算被截断，不加截断提示
  const withLiteral = '短报告里引用了一句 …(truncated)… 但不是被截断。';
  const plain = buildPrReviewBodies({
    id: '299', sha: 'a'.repeat(40), review: { verdict: 'PASS', by: 'main', report: withLiteral },
  });
  assert.equal(plain.truncated, false);
  assert.ok(plain.commentBody.includes('…(truncated)…'), '原文里的串保留');
  assert.ok(!plain.commentBody.includes(`按 ${REPORT_MAX} 字上限截断`), '不应误标为已截断');

  const fx = await makeFixture();
  try {
    const gh = makeGhStub({ sha: fx.sha });
    const rec = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: longReport, runCommand: gh.run,
    });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    const commentCall = gh.calls.find((c) => c.command[2] === 'comment');
    const commentBody = commentCall.command[commentCall.command.indexOf('--body') + 1];
    assert.ok(commentBody.includes('…(truncated)…'));
    assert.ok(commentBody.includes(`按 ${REPORT_MAX} 字上限截断`));
    assert.ok(!commentBody.includes('.Concerto/issues/'));
    const row = await getIssue(fx.repo, '299');
    assert.ok(row.review.report.length <= REPORT_MAX, `report length ${row.review.report.length}`);
    assert.equal(row.review.reportTruncated, true, '截断事实显式落字段');
  } finally { cleanup(fx); }
});

test('分页：comments/reviews 走 gh api --paginate --slurp，marker 在后续页也不重发', async () => {
  const sha = 'a'.repeat(40);
  const marker = reviewMarker('299', sha, 'PASS');
  const gh = makeGhStub({
    sha,
    reviewPages: [[], [], [{ state: 'APPROVED', body: marker }]],
    commentPages: [[], [{ body: marker }]],
  });
  const res = await syncPrReview({
    dir: tmpdir(),
    issue: { id: '299', prUrl: 'https://github.com/acme/app/pull/42' },
    review: { verdict: 'PASS', by: 'main', report: '报告', headSha: sha },
    runCommand: gh.run,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.already, true);
  assert.equal(writes(gh).length, 0, '后续页已含 marker 时不重发');
  const apiCalls = gh.calls.filter((c) => c.command[1] === 'api');
  assert.equal(apiCalls.length, 2);
  for (const c of apiCalls) {
    assert.ok(c.command.includes('--paginate'));
    assert.ok(c.command.includes('--slurp'));
  }
});

test('PR 模式首次审校：PASS 时无 PR → 建 PR 落账后自动回写一次 → 重放不重发', async () => {
  const fx = await makeFixture({ withPr: false, withRemote: true });
  try {
    const noGh = async (cmd) => { throw new Error(`审校时还没有 PR，不应调用 gh：${JSON.stringify(cmd)}`); };
    const rec = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: '首次审校通过', runCommand: noGh,
    });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    assert.equal(rec.prReview, undefined, 'PR 还没建：走 NO_PR，不落 prReview');
    const before = await getIssue(fx.repo, '299');
    assert.equal(before.review.verdict, 'PASS');
    assert.equal(before.prReview, undefined);

    const gh = makeGhStub({ sha: fx.sha });
    const runCommand = (command, opts) => (Array.isArray(command) && command[0] === 'gh'
      ? gh.run(command, opts)
      : rc(command, opts));
    const opened = await submitPrForIssue({ dir: fx.repo, issue: before, runCommand });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.equal(opened.prReviewWarning, undefined, JSON.stringify(opened.prReview));
    const row = await getIssue(fx.repo, '299');
    assert.equal(row.prUrl, 'https://github.com/acme/app/pull/42');
    assert.equal(row.review.verdict, 'PASS', '本地审校结论保留');
    assert.equal(row.prReview.ok, true, JSON.stringify(row.prReview));
    assert.equal(row.prReview.event, 'APPROVE');
    assert.equal(row.prReview.verdict, 'PASS');
    assert.equal(writes(gh).length, 2, 'PR 建好后自动补发 review + 评论');
    assert.deepEqual(writes(gh).map((c) => c.command[2]).sort(), ['comment', 'review']);

    // 重放同一审校结论：marker 命中，不再重发
    const replay = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: '首次审校通过', runCommand,
    });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.prReview.already, true, JSON.stringify(replay.prReview));
    assert.equal(writes(gh).length, 2, '重放不得重复发');
  } finally { cleanup(fx); }
});

test('只有 prBranch：按分支解析 PR 再回写', async () => {
  const fx = await makeFixture({ withPr: false });
  try {
    const list = [{ number: 43, state: 'OPEN', url: 'https://github.com/acme/app/pull/43', headRefOid: fx.sha, headRefName: 'issue-299' }];
    const gh = makeGhStub({ sha: fx.sha, list });
    await upsertIssue(fx.repo, { id: '299', prBranch: 'issue-299' });
    const rec = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: '分支解析回写', runCommand: gh.run,
    });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    assert.equal(rec.prReview.ok, true, JSON.stringify(rec.prReview));
    assert.equal(rec.prReview.prNumber, '43');
    const listCall = gh.calls.find((c) => c.command[2] === 'list');
    assert.ok(listCall, 'should resolve via gh pr list');
    assert.equal(listCall.command[listCall.command.indexOf('--head') + 1], 'issue-299');
    const reviewCall = gh.calls.find((c) => c.command[2] === 'review');
    assert.equal(reviewCall.command[3], '43');
    assert.ok(!reviewCall.command.includes('--repo'), 'no repo binding → let gh resolve from origin');
  } finally { cleanup(fx); }
});

test('STALE_HEAD：PR head 已不是审校绑定的提交 → 跳过回写，结论保留', async () => {
  const fx = await makeFixture();
  try {
    const gh = makeGhStub({ sha: fx.sha, viewHead: 'deadbeef'.repeat(5) });
    const rec = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: '针对旧提交的报告', runCommand: gh.run,
    });
    assert.equal(rec.ok, true);
    assert.equal(rec.review.verdict, 'PASS');
    assert.equal(rec.prReview.ok, false);
    assert.equal(rec.prReview.skipped, true);
    assert.equal(rec.prReview.code, 'STALE_HEAD');
    assert.match(rec.prReview.warning, /跳过/);
    assert.equal(writes(gh).length, 0);
    const row = await getIssue(fx.repo, '299');
    assert.equal(row.review.verdict, 'PASS');
    assert.equal(row.prReview.code, 'STALE_HEAD');
  } finally { cleanup(fx); }
});

test('自审 PR：approve 被 gh 拒（own pull request）时退回 COMMENT review，仍带 marker', async () => {
  const fx = await makeFixture();
  try {
    const gh = makeGhStub({ sha: fx.sha, ownPrOnFirst: true });
    const rec = await recordReview(fx.repo, '299', {
      verdict: 'PASS', by: 'main', byRole: 'main', report: '自审回退', runCommand: gh.run,
    });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    assert.equal(rec.prReview.ok, true, JSON.stringify(rec.prReview));
    assert.equal(rec.prReview.event, 'COMMENT');
    assert.equal(rec.prReview.fallback, 'own-pr');
    const reviewCalls = gh.calls.filter((c) => c.command[2] === 'review');
    assert.equal(reviewCalls.length, 2);
    assert.ok(reviewCalls[0].command.includes('--approve'));
    assert.ok(reviewCalls[1].command.includes('--comment'));
    assert.equal(gh.state.reviews.length, 1);
    assert.equal(gh.state.reviews[0].state, 'COMMENTED');
  } finally { cleanup(fx); }
});

test('syncPrReview 直接调用：非 PR 返回 NO_PR 且不调用 gh', async () => {
  const calls = [];
  const run = async (cmd) => { calls.push(cmd); throw new Error('no gh expected'); };
  const res = await syncPrReview({ dir: tmpdir(), issue: { id: '1' }, review: { verdict: 'PASS', sha: 'a'.repeat(40) }, runCommand: run });
  assert.deepEqual(res, { ok: true, skipped: true, reason: 'NO_PR' });
  assert.equal(calls.length, 0);
});
