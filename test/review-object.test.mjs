// #74：审校/审计的「被审对象 == 被合并对象」不变式。
// 钉住：派审校/审计前副本未提交改动先落成 commitWorktreePending 的 commit（工作区收干净）；
// 审校草稿（clone 出来的）能看到这些改动；review.sha 绑到该 commit；合并不再产生第二个
// "issue-N work" 提交（合并前副本已是干净的）。反向证明见「①b 反证」。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

import {
  dispatchIssue, mergeWorkspace as rawMergeWorkspace, commitWorktreePending } from '../lib/concerto-dispatch.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });
import { recordReview } from '../lib/concerto-review-record.js';
import { getIssue } from '../lib/concerto-store.js';
import { runCommand as rc } from '../lib/runner.js';

async function makeRepo(label) {
  const repo = mkdtempSync(join(tmpdir(), `cs-rvobj-${label}-`));
  const g = async (cmd) => {
    const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${cmd} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
  await g('init -q -b main');
  await writeFileSync(join(repo, 'f.txt'), 'BASE\n');
  await g('add -A');
  await g('-c user.name=t -c user.email=t@t commit -q -m base');
  let seq = 0;
  const subs = () => ({
    listDescendants: async () => [],
    startActivation: async (spec) => { seq += 1; return { childId: spec?.childId ?? `cs-rvobj-${seq}` }; },
    sendMessage: async () => ({ ok: true }),
  });
  const dispatch = (opts) => dispatchIssue({
    dir: repo, parent: { id: 'rvobj-parent' }, subagents: subs(), agents: {}, runCommand: rc, ...opts,
  });
  const cleanup = () => rmSync(repo, { recursive: true, force: true });
  return { repo, g, dispatch, cleanup };
}

test('① commitWorktreePending：脏副本提交成 issue-N work 并带回 sha；干净副本 committed:false', async () => {
  const { repo, g, cleanup } = await makeRepo('unit');
  try {
    const missing = await commitWorktreePending(repo, '1001', undefined);
    assert.equal(missing.ok, false, 'runCommand 缺席要拒');
    const clean = await commitWorktreePending(repo, '1001', rc);
    assert.deepEqual({ ok: clean.ok, committed: clean.committed }, { ok: true, committed: false }, '干净副本不提交');
    // #76：干净副本也要带回 sha —— 当前 HEAD 就是被审对象，否则绑定机制在主路径上失效。
    const cleanHead = (await g('rev-parse HEAD')).stdout.trim();
    assert.equal(clean.sha, cleanHead, '干净副本带回当前 HEAD 的 sha');
    writeFileSync(join(repo, 'a.txt'), 'DIRTY\n');
    const dirty = await commitWorktreePending(repo, '#1001', rc);
    assert.equal(dirty.ok, true, `脏副本提交成功：${JSON.stringify(dirty)}`);
    assert.equal(dirty.committed, true, 'committed:true');
    assert.match(dirty.sha ?? '', /^[0-9a-f]{40}$/, '带回 40 位 sha');
    const head = await g('rev-parse HEAD');
    assert.equal(dirty.sha, head.stdout.trim(), 'sha 就是新 commit');
    const subjects = await g('log --format=%s -n 1');
    assert.match(subjects.stdout, /issue-1001 work/, '提交说明是 issue-N work');
    const st = await g('status --porcelain');
    assert.equal(st.stdout.trim(), '', '提交后工作区干净');
  } finally {
    cleanup();
  }
});

test('② 派审校前未提交改动落成 commit：草稿看得到、review.sha 绑到它、合并不再产生第二个 work 提交', async () => {
  const { repo, g, dispatch, cleanup } = await makeRepo('main');
  try {
    const w = await dispatch({ dir: repo, issue: { id: '801', title: 't' }, prompt: '实现' });
    assert.equal(w.ok, true, `worker 派单成功：${JSON.stringify(w)}`);
    // 实现者改一文件 + 新增一文件，都不提交
    writeFileSync(join(w.worktree, 'f.txt'), 'WORK\n');
    writeFileSync(join(w.worktree, 'newfile.txt'), 'NEW\n');
    const st1 = await rc(`git -C "${w.worktree}" status --porcelain -uall`, { timeoutMs: 30000 });
    assert.ok(/f\.txt|newfile\.txt/.test(String(st1.stdout ?? '')), '实现者有未提交改动');

    const rv = await dispatch({ dir: repo, issue: { id: '801', title: 't' }, prompt: '审校', role: 'reviewer' });
    assert.equal(rv.ok, true, `reviewer 派单成功：${JSON.stringify(rv)}`);
    assert.equal(rv.pendingCommit?.committed, true, '派审校时未提交改动已提交');
    assert.match(rv.pendingCommit.sha ?? '', /^[0-9a-f]{40}$/, '带回该 commit 的 sha');
    const st2 = await rc(`git -C "${w.worktree}" status --porcelain -uall`, { timeoutMs: 30000 });
    assert.equal(String(st2.stdout ?? '').trim(), '', '派审校后副本工作区干净');
    const head = await g(`-C "${w.worktree}" rev-parse HEAD`);
    assert.equal(head.stdout.trim(), rv.pendingCommit.sha, '副本 HEAD 就是那个 commit');
    // 草稿（clone 自主仓）能看到被审改动 —— 这就是旧流程审不到的东西
    const scratch = rv.reviewScratch;
    assert.ok(scratch && existsSync(scratch), '审校草稿已建');
    assert.equal(readFileSync(join(scratch, 'f.txt'), 'utf8').replace(/\r\n/g, '\n'), 'WORK\n', '草稿里有改过的 f.txt');
    assert.equal(readFileSync(join(scratch, 'newfile.txt'), 'utf8').replace(/\r\n/g, '\n'), 'NEW\n', '草稿里有新增的 newfile.txt');

    await recordReview(repo, '801', { verdict: 'PASS', by: 'rv-801', byRole: 'reviewer' });
    const row = await getIssue(repo, '801');
    assert.equal(row.review.sha, rv.pendingCommit.sha, 'review.sha 绑到被审的那个 commit');
    await rc(`git -C "${repo}" -c user.name=t -c user.email=t@t commit -q --allow-empty -m ledger`, { timeoutMs: 30000 }); // 台账落盘不漂移

    const countBefore = await g(`-C "${w.worktree}" rev-list --count HEAD`);
    const merged = await mergeWorkspace({ issue: await getIssue(repo, '801'), dir: repo, runCommand: rc, skipAudit: true });
    assert.equal(merged.ok, true, `合并成功：${JSON.stringify(merged)}`);
    const countAfter = await g(`-C "${w.worktree}" rev-list --count HEAD`);
    assert.equal(countAfter.stdout.trim(), countBefore.stdout.trim(), '合并没在副本分支上追加第二个 "issue-801 work" 提交');
    assert.equal(readFileSync(join(repo, 'f.txt'), 'utf8').replace(/\r\n/g, '\n'), 'WORK\n', '合并落地了被审的 f.txt');
    assert.equal(readFileSync(join(repo, 'newfile.txt'), 'utf8').replace(/\r\n/g, '\n'), 'NEW\n', '合并落地了被审的 newfile.txt');
  } finally {
    cleanup();
  }
});

test('②b 反证：不调 commitWorktreePending（直接走旧合并路径）时，草稿看不到未提交改动 —— 这正是 #74 要堵的洞', async () => {
  // 旧流程：工作区脏 → clone 草稿 → 草稿里只有 HEAD（base），看不到工作区改动。
  // 这里不派审校，直接手工模拟 clone 的语义，证明草稿机制天然看不到未提交内容。
  const { repo, g, dispatch, cleanup } = await makeRepo('proof');
  try {
    const w = await dispatch({ dir: repo, issue: { id: '802', title: 't' }, prompt: '实现' });
    assert.equal(w.ok, true, `worker 派单成功：${JSON.stringify(w)}`);
    writeFileSync(join(w.worktree, 'f.txt'), 'UNREVIEWED\n');
    const scratch = join(repo, '..', `${repo.split(/[\\/]/).pop()}-proof`);
    await g(`clone --no-hardlinks --quiet "${repo}" "${scratch}"`);
    await g(`-C "${scratch}" checkout --quiet "issue-802"`);
    assert.equal(readFileSync(join(scratch, 'f.txt'), 'utf8').replace(/\r\n/g, '\n'), 'BASE\n',
      '草稿里 f.txt 还是 HEAD 的 BASE —— 未提交的 UNREVIEWED 改动 clone 不到，旧流程审的就是它');
    rmSync(scratch, { recursive: true, force: true });
  } finally {
    cleanup();
  }
});

test('③ commit 失败 → 派审校被拒（WORKTREE_COMMIT_FAILED），不带着看不见的改动去审', async () => {
  const { repo, dispatch, cleanup } = await makeRepo('fail');
  try {
    const w = await dispatch({ dir: repo, issue: { id: '803', title: 't' }, prompt: '实现' });
    assert.equal(w.ok, true, `worker 派单成功：${JSON.stringify(w)}`);
    writeFileSync(join(w.worktree, 'f.txt'), 'WORK\n');
    const badRc = async (command) => (/commit/.test(String(command))
      ? { code: 1, stdout: '', stderr: 'fatal: simulated commit failure' }
      : rc(command, { timeoutMs: 30000 }));
    const rv = await dispatchIssue({
      dir: repo, issue: { id: '803', title: 't' }, prompt: '审校', role: 'reviewer',
      parent: { id: 'rvobj-parent' },
      subagents: { listDescendants: async () => [], startActivation: async (s) => ({ childId: s.childId }), sendMessage: async () => ({ ok: true }) },
      agents: {}, runCommand: badRc,
    });
    assert.equal(rv.ok, false, '审校派单被拒');
    assert.equal(rv.code, 'WORKTREE_COMMIT_FAILED', `拒因：${JSON.stringify(rv)}`);
    assert.match(rv.reason ?? '', /simulated commit failure/, '拒因带上 git 报错');
  } finally {
    cleanup();
  }
});

// #76/#194：审校结论只能盖在派单那一刻的那棵树上。审校期间实现者又提交 → 起点与现 HEAD 不同，
// 结论直接不写（REVIEW_STALE_SHA），回执给两端 sha —— 不再「照旧绑新 HEAD 并附一句说明」。
test('④a recordReview：审校期间实现者又提交 → REVIEW_STALE_SHA，不写 PASS', async () => {
  const { repo, g, dispatch, cleanup } = await makeRepo('bind-stale');
  try {
    const w = await dispatch({ dir: repo, issue: { id: '804', title: 't' }, prompt: '实现' });
    assert.equal(w.ok, true, `worker 派单成功：${JSON.stringify(w)}`);
    writeFileSync(join(w.worktree, 'f.txt'), 'REVIEWED\n');
    const rv = await dispatch({ dir: repo, issue: { id: '804', title: 't' }, prompt: '审校', role: 'reviewer' });
    assert.equal(rv.ok, true, `reviewer 派单成功：${JSON.stringify(rv)}`);
    assert.ok(rv.pendingCommit?.sha, '派审校带回 pendingCommit.sha');
    const reviewedSha = rv.pendingCommit.sha;
    // 审校期间实现者又提交了一份没人审的东西
    writeFileSync(join(w.worktree, 'f.txt'), 'UNREVIEWED\n');
    await g(`-C "${w.worktree}" -c user.name=t -c user.email=t@t commit -aqm work2`);
    const headNow = (await g(`-C "${w.worktree}" rev-parse HEAD`)).stdout.trim();
    assert.notEqual(headNow, reviewedSha, '前提：审校期间 HEAD 已前移');

    const rec = await recordReview(repo, '804', { verdict: 'PASS', by: 'rv-804', byRole: 'reviewer' });
    assert.equal(rec.ok, false, '区间内漂了就不出结论');
    assert.equal(rec.code, 'REVIEW_STALE_SHA', `拒因：${JSON.stringify(rec)}`);
    assert.equal(rec.startedAtSha, reviewedSha, '回执带回起点（派审时那个 commit）');
    assert.equal(rec.headSha, headNow, '回执带回结论时的 HEAD');
    const row = await getIssue(repo, '804');
    assert.equal(row.review.verdict, undefined, '台账里没有 PASS（不是「绑定新 HEAD 再说明」）');
    assert.equal(row.review.startedAtSha, reviewedSha, '台账留着起点，重派才能对齐');
  } finally {
    cleanup();
  }
});

test('④b recordReview：派审出场记了起点，结算绑的就是它（区间没漂）', async () => {
  const { repo, dispatch, cleanup } = await makeRepo('bind-clean');
  try {
    const w = await dispatch({ dir: repo, issue: { id: '805', title: 't' }, prompt: '实现' });
    assert.equal(w.ok, true, `worker 派单成功：${JSON.stringify(w)}`);
    writeFileSync(join(w.worktree, 'f.txt'), 'REVIEWED\n');
    const rv = await dispatch({ dir: repo, issue: { id: '805', title: 't' }, prompt: '审校', role: 'reviewer' });
    assert.equal(rv.ok, true, `reviewer 派单成功：${JSON.stringify(rv)}`);
    const reviewedSha = rv.pendingCommit.sha;

    const rec = await recordReview(repo, '805', { verdict: 'PASS', by: 'rv-805', byRole: 'reviewer' });
    const row = await getIssue(repo, '805');
    assert.equal(rec.ok, true, JSON.stringify(rec));
    assert.equal(row.review.startedAtSha, reviewedSha, '起点 = 派审时落的那个 commit');
    assert.equal(row.review.sha, reviewedSha, '绑的就是被审 commit');
  } finally {
    cleanup();
  }
});

// #76 审校遗留：审校起点必须是「审校者实际看到的那一版」，且只能由 reviewer 写。
// #79：auditor 也是元角色，但派审计会先 commitWorktreePending —— 若共用同一处写入，审计那一刻的
// HEAD 会覆盖审校起点，之后补记的 PASS 就绑到没人审过的 commit 上。
test('⑤ auditor 派单不覆盖审校起点：起点只由 reviewer 写', async () => {
  const { repo, dispatch, cleanup } = await makeRepo('bind-audit');
  try {
    const w = await dispatch({ dir: repo, issue: { id: '807', title: 't' }, prompt: '实现' });
    assert.equal(w.ok, true, `worker 派单成功：${JSON.stringify(w)}`);
    writeFileSync(join(w.worktree, 'f.txt'), 'REVIEWED\n');
    const rv = await dispatch({ dir: repo, issue: { id: '807', title: 't' }, prompt: '审校', role: 'reviewer' });
    assert.equal(rv.ok, true, `reviewer 派单成功：${JSON.stringify(rv)}`);
    const reviewedSha = rv.pendingCommit.sha;
    assert.equal((await getIssue(repo, '807')).review.startedAtSha, reviewedSha, '审校起点落台账');

    // 审计前副本又前进了一版（实现者提交 / 审计派单自己收工作区都会这样）
    writeFileSync(join(w.worktree, 'f.txt'), 'AFTER-REVIEW\n');
    const aud = await dispatch({ dir: repo, issue: { id: '807', title: 't' }, prompt: '审计', role: 'auditor' });
    assert.equal(aud.ok, true, `auditor 派单成功：${JSON.stringify(aud)}`);
    assert.notEqual(aud.pendingCommit?.sha, reviewedSha, '前提：审计派单落的 commit 与审校起点不同');

    const row = await getIssue(repo, '807');
    assert.equal(row.review.startedAtSha, reviewedSha, '审校起点没被审计覆盖');
    assert.equal(row.auditorChildId, aud.childId, '审计另有自己的登记位');
  } finally {
    cleanup();
  }
});

test('⑤b 只派 auditor 的单不写审校起点（该字段不承载审计语义）', async () => {
  const { repo, dispatch, cleanup } = await makeRepo('audit-only');
  try {
    const w = await dispatch({ dir: repo, issue: { id: '808', title: 't' }, prompt: '实现' });
    assert.equal(w.ok, true, `worker 派单成功：${JSON.stringify(w)}`);
    writeFileSync(join(w.worktree, 'f.txt'), 'DIRTY\n');
    const aud = await dispatch({ dir: repo, issue: { id: '808', title: 't' }, prompt: '审计', role: 'auditor' });
    assert.equal(aud.ok, true, `auditor 派单成功：${JSON.stringify(aud)}`);
    assert.ok(aud.pendingCommit?.sha, '前提：审计前确实落了一个 commit');
    assert.equal((await getIssue(repo, '808')).review, undefined, '没有审校就谈不上审校起点');
  } finally {
    cleanup();
  }
});

test('④c 干净副本派审校 → 起点记当前 HEAD，结算绑的就是它（真实主路径）', async () => {
  const { repo, g, dispatch, cleanup } = await makeRepo('bind-pristine');
  try {
    const w = await dispatch({ dir: repo, issue: { id: '806', title: 't' }, prompt: '实现' });
    assert.equal(w.ok, true, `worker 派单成功：${JSON.stringify(w)}`);
    writeFileSync(join(w.worktree, 'f.txt'), 'REVIEWED\n');
    // 实现者按标准流程自己提交，副本干净
    await g(`-C "${w.worktree}" -c user.name=t -c user.email=t@t commit -aqm work`);
    const st = await rc(`git -C "${w.worktree}" status --porcelain -uall`, { timeoutMs: 30000 });
    assert.equal(String(st.stdout ?? '').trim(), '', '前提：副本干净');
    const head = (await g(`-C "${w.worktree}" rev-parse HEAD`)).stdout.trim();

    const rv = await dispatch({ dir: repo, issue: { id: '806', title: 't' }, prompt: '审校', role: 'reviewer' });
    assert.equal(rv.ok, true, `reviewer 派单成功：${JSON.stringify(rv)}`);
    assert.equal(rv.pendingCommit?.committed, false, '没东西可提交');
    assert.equal(rv.pendingCommit?.sha, head, '快照就是当前 HEAD');

    const rowBefore = await getIssue(repo, '806');
    assert.equal(rowBefore.review.startedAtSha, head, '台账已记起点（干净副本不再漏记）');

    const rec = await recordReview(repo, '806', { verdict: 'PASS', by: 'rv-806', byRole: 'reviewer' });
    const row = await getIssue(repo, '806');
    assert.equal(rec.ok, true, JSON.stringify(rec));
    assert.equal(row.review.sha, head, '结算绑的就是派审时那个 HEAD');
  } finally {
    cleanup();
  }
});
