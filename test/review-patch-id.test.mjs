/**
 * #141：审校 PASS 绑到 diff 内容（patch-id），不是只看 sha。
 *
 * 旧行为：副本换一次 sha（rebase / 补一条无关提交）就 REVIEW_STALE，审校空转重审。
 * 新行为：sha 相同照样放行；sha 不同但 merge-base..HEAD 的 patch-id 相同也放行（回执明写）；
 * 内容真变了、或 patch-id 判不了，仍然 REVIEW_STALE。
 *
 * 真建仓、真提交、真合并，不 mock git。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue, commitWorktreePending, mergeWorkspace as rawMergeWorkspace } from '../lib/concerto-dispatch.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { patchIdOf } from '../lib/concerto-worktree.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';

const ID = '9101';

async function makeRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-patch-id-${tag}-`));
  const git = async (args, cwd = dir) => {
    // gate: safe dir 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码的固定串
    const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
    assert.equal(r.code, 0, `git ${args} 失败（exit ${r.code}）：${r.stderr || r.stdout}`);
    return r;
  };
  // gate: safe dir 是 mkdtempSync 现建的临时目录
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git('add -A');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  return { dir, git };
}

/** 建副本、写一处改动、提交（这就是「被审的那一版」）。 */
async function prepareWithChange(dir, git) {
  const prepared = await prepareIssue({ dir, issue: { id: ID, title: 'x', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  mkdirSync(join(prepared.worktree, 'src'), { recursive: true });
  writeFileSync(join(prepared.worktree, 'src', 'a.txt'), 'CHANGED\n');
  const committed = await commitWorktreePending(prepared.worktree, ID, runCommand);
  assert.equal(committed.ok, true, JSON.stringify(committed));
  await stampReviewStart(dir, ID); // 夹具没有真派审校，起点按副本现 HEAD 手记
  return prepared;
}

const merge = async (dir) => mergeWorkspace({ issue: await getIssue(dir, ID), dir, runCommand, skipAudit: true });

test('sha 相同 → 放行，不依赖 patch-id（patchId 对不上也照放）', async () => {
  const { dir, git } = await makeRepo('same');
  try {
    const prepared = await prepareWithChange(dir, git);
    const rec = await recordReview(dir, ID, { verdict: 'PASS', by: 'rv-141', byRole: 'reviewer' });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    const row = await getIssue(dir, ID);
    assert.match(String(row.review.patchId), /^[0-9a-f]{40}$/, '审校时记下了 patchId');
    // #379：基线名必须跟着指纹一起落账 —— 闸侧只读这个字段决定拿哪个 ref 重算，
    // 不写就等于让闸自己再挑一次（PR base 不是 main 时两侧基不同 → 永久 REVIEW_STALE）。
    assert.match(String(row.review.patchBase ?? ''), /^(refs|origin)\//, '审校时记下了 patchBase（带来源的引用形态）');
    assert.equal(
      row.review.patchId, patchIdOf(prepared.worktree, row.review.patchBase).patchId,
      '落账的基线拿回去重算必须得到同一个指纹（否则「记的基线」和「用的基线」不是同一个）',
    );
    // 故意把 patchId 改成另一个值：sha 相同这条路径不该去看它。
    await upsertIssue(dir, { id: ID, review: { ...row.review, patchId: 'a'.repeat(40) } });

    const res = await merge(dir);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.doesNotMatch(String(res.note ?? ''), /PASS 迁移/, 'sha 相同不需要迁移说明');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sha 异 + patchId 同（审校后补空提交）→ 放行，回执含「内容一致」', async () => {
  const { dir, git } = await makeRepo('patch-same');
  try {
    const prepared = await prepareWithChange(dir, git);
    const rec = await recordReview(dir, ID, { verdict: 'PASS', by: 'rv-141', byRole: 'reviewer' });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    const reviewed = await getIssue(dir, ID);
    // 审校之后副本多了一条空提交：sha 变了，merge-base..HEAD 的 diff 一个字节都没变。
    await git('-c user.name=t -c user.email=t@t commit -q --allow-empty -m noise', prepared.worktree);
    const now = await git('rev-parse HEAD', prepared.worktree);
    assert.notEqual(String(now.stdout).trim(), reviewed.review.sha, 'sha 确实变了');

    const res = await merge(dir);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.note ?? ''), /内容一致/);
    assert.match(String(res.note ?? ''), /PASS 迁移/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sha 异 + patchId 异（审校后又改了内容）→ REVIEW_STALE 且说清「内容变了」', async () => {
  const { dir, git } = await makeRepo('patch-diff');
  try {
    const prepared = await prepareWithChange(dir, git);
    const rec = await recordReview(dir, ID, { verdict: 'PASS', by: 'rv-141', byRole: 'reviewer' });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    writeFileSync(join(prepared.worktree, 'src', 'a.txt'), 'CHANGED AGAIN\n');
    await git('add -A', prepared.worktree);
    await git('-c user.name=t -c user.email=t@t commit -q -m real-change', prepared.worktree);

    const res = await merge(dir);
    assert.equal(res.code, 'REVIEW_STALE', JSON.stringify(res));
    assert.match(res.reason, /diff 内容变了/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('patchId 算不出（基线没了）→ REVIEW_UNVERIFIED，不是 REVIEW_STALE，也不是放行', async () => {
  const { dir, git } = await makeRepo('uncomputable');
  try {
    const prepared = await prepareWithChange(dir, git);
    const rec = await recordReview(dir, ID, { verdict: 'PASS', by: 'rv-141', byRole: 'reviewer' });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    // 换 sha + 抹掉 main / master：patch-id 判不了（不等于内容没变）。
    await git('-c user.name=t -c user.email=t@t commit -q --allow-empty -m noise', prepared.worktree);
    await git('branch -m main trunk');
    const pid = patchIdOf(prepared.worktree);
    assert.equal(pid.ok, false, `基线没了应判不了：${JSON.stringify(pid)}`);

    const res = await merge(dir);
    // #383（#379 审校 LOW）：算不出来是「判不了」，与写侧落 UNKNOWN 的账同一个口径 → REVIEW_UNVERIFIED。
    // 以前这里报 REVIEW_STALE，同一种「判不了」按走哪条分支给出两个码，读码的人分不清「内容变了」和「算不出来」。
    assert.equal(res.code, 'REVIEW_UNVERIFIED', JSON.stringify(res));
    assert.match(res.reason, /算不出|判不了/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('老台账（既无 headSha 也无 sha）按 legacy 放行，但回执点明它证明不了树', async () => {
  const { dir, git } = await makeRepo('legacy');
  try {
    await prepareWithChange(dir, git);
    // #194：起点不是结论 —— 派审只记 startedAtSha，verdict 仍空。
    assert.equal((await getIssue(dir, ID)).review?.verdict, undefined, '这单还没审过，下面手写老台账 PASS');
    await upsertIssue(dir, { id: ID, review: { verdict: 'PASS', by: 'rv-141', at: new Date().toISOString() } });

    const res = await merge(dir);
    // #194 的机制在写入口（recordReview：无起点/读不出 HEAD/脏副本一律不收结论），
    // 所以「没有 sha 的 PASS」只可能来自本单之前的老台账或手改 upsertIssue —— 仍然放行，
    // 但回执必须写明它没有绑任何 commit，不许像正常结论那样静默通过。
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.note ?? ''), /没有绑定 commit.*legacy 放行/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('写侧算不出指纹（基线没了）→ 结论照落，但账上必须写明 UNKNOWN:<code>', async () => {
  const { dir, git } = await makeRepo('unknown-write');
  try {
    await prepareWithChange(dir, git);
    // 基线改名（main → trunk）：写侧从此解析不出该拿哪个 ref 算指纹 —— 判不了，不等于没问题。
    await git('branch -m main trunk');
    const rec = await recordReview(dir, ID, { verdict: 'PASS', by: 'rv-141', byRole: 'reviewer' });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    // 结论不因为算不出指纹而被丢掉（#376 的口径：结论可以落，但判不了要说出来）。
    assert.equal(rec.review?.verdict, 'PASS');
    assert.match(String(rec.patchBaseNote ?? ''), /^UNKNOWN:/, '回执里带出判不了这件事');
    const row = await getIssue(dir, ID);
    assert.equal(row.review.patchId, undefined, '算不出指纹就不许编一个值');
    assert.match(String(row.review.patchBaseNote ?? ''), /^UNKNOWN:/,
      '判不了必须落进台账 —— normalizeReview 的白名单漏了它就是静默');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('账上是 UNKNOWN 指纹 + sha 漂了 → REVIEW_UNVERIFIED，不冒充「内容变了」，也不 legacy 放行', async () => {
  const { dir, git } = await makeRepo('unknown-gate');
  try {
    const prepared = await prepareWithChange(dir, git);
    await recordReview(dir, ID, { verdict: 'PASS', by: 'rv-141', byRole: 'reviewer' });
    // 造出写侧「当时就判不了」的账形（等同基线解析不出来那一轮的落账），再让 sha 漂一下。
    const row = await getIssue(dir, ID);
    await upsertIssue(dir, { id: ID, review: { ...row.review, patchId: undefined, patchBaseNote: 'UNKNOWN:NO_ORIGIN' } });
    await git('-c user.name=t -c user.email=t@t commit -q --allow-empty -m noise', prepared.worktree);

    const res = await merge(dir);
    assert.equal(res.code, 'REVIEW_UNVERIFIED', JSON.stringify(res));
    assert.match(res.reason, /UNKNOWN:NO_ORIGIN|判不了/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
