/**
 * #393 现象②：审校 PASS 的内容绑定不该被「追了一次主干」判成过期。
 *
 * patch-id 的口径是 `diff $(merge-base base HEAD) HEAD` 的 +/− 行（base 自己前移不进哈希），所以：
 *   - 干净并一次主干 → patch-id 一样（#141 的老路，本来就放行）；
 *   - 副本里的 `origin/main` 比实际并进来的主干旧 → 主干自己的提交被算成「本分支带了什么」→
 *     patch-id 假变味，查清后要按新基线重算（`refreshReviewBase`）；
 *   - 主干也动了我们动过的那片内容（本分支的 +/− 行被 base 吸走）→ patch-id 真的不同，
 *     但「审校版 + 现基线」的机械合并结果 == 现在的 HEAD（`baseAdvanceOnly`），业务上没人新写代码。
 * 只有第三种才允许迁移，且回执必须写明是「基线前移」，不是「内容一致」。
 *
 * 真建仓（带 bare origin）、真提交、真合并，不 mock git。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue, commitWorktreePending, mergeWorkspace as rawMergeWorkspace } from '../lib/concerto-dispatch.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { patchIdOf } from '../lib/concerto-worktree.js';
import { getIssue } from '../lib/concerto-store.js';

const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });

const BASE = Array.from({ length: 10 }, (_, i) => String(i + 1)).join('\n') + '\n';

/** 主仓 + bare origin + 一个副本；副本里改 doc.txt 并提交（这就是被审的那一版）。 */
async function fixture(tag, branchEdit = (s) => s.replace('2\n', '')) {
  const dir = mkdtempSync(join(tmpdir(), `cs-base-adv-${tag}-`));
  const remote = mkdtempSync(join(tmpdir(), `cs-base-adv-${tag}-remote-`));
  const git = async (args, cwd = dir) => {
    const argv = Array.isArray(args) ? args : String(args).trim().split(/\s+/);
    const r = await runCommand(['git', '-C', cwd, ...argv], { cwd, timeoutMs: 60000 });
    assert.equal(r.code, 0, `git ${argv.join(' ')} 失败（exit ${r.code}）：${r.stderr || r.stdout}`);
    return String(r.stdout ?? '');
  };
  assert.equal((await runCommand(['git', 'init', '-q', '-b', 'main', dir], { cwd: tmpdir(), timeoutMs: 60000 })).code, 0);
  assert.equal((await runCommand(['git', 'init', '-q', '--bare', remote], { cwd: tmpdir(), timeoutMs: 60000 })).code, 0);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'doc.txt'), BASE);
  await git('add -A');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  await git(['remote', 'add', 'origin', remote]);
  await git('push -q -u origin main');

  const prepared = await prepareIssue({ dir, issue: { id: '9393', title: 'x', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  // 本分支的改动：改第 2 行（默认删掉）。
  writeFileSync(join(wt, 'doc.txt'), branchEdit(BASE));
  assert.equal((await commitWorktreePending(wt, '9393', runCommand)).ok, true);
  await stampReviewStart(dir, '9393');
  const rec = await recordReview(dir, '9393', { verdict: 'PASS', by: 'rv-393', byRole: 'reviewer' });
  assert.equal(rec.ok, true, JSON.stringify(rec));
  const row = await getIssue(dir, '9393');
  assert.equal(row.review.patchId, patchIdOf(wt, row.review.patchBase).patchId, '落账的指纹能自洽重算');
  return { dir, remote, wt, git, reviewed: row, cleanup: () => { rmSync(dir, { recursive: true, force: true }); rmSync(remote, { recursive: true, force: true }); } };
}

/** 主干前进一次（在主仓 commit + push），副本按调用方指定的方式跟上。 */
async function advanceMain({ dir, git }, mutate) {
  writeFileSync(join(dir, 'doc.txt'), mutate(BASE));
  await git('add -A');
  await git('-c user.name=t -c user.email=t@t commit -q -m main-advance');
  await git('push -q origin main');
  return (await git('rev-parse HEAD')).trim();
}

const preMerge = async (dir) => mergeWorkspace({ issue: await getIssue(dir, '9393'), dir, runCommand, skipAudit: true });

test('干净并一次主干（基线引用也是新的）→ patch-id 不变，「内容一致」照旧放行', async () => {
  const f = await fixture('clean');
  try {
    await advanceMain(f, (s) => s.replace('9\n', 'nine\n'));
    await f.git('fetch -q origin', f.wt);
    await f.git('-c user.name=t -c user.email=t@t merge -q --no-edit origin/main', f.wt);
    const pid = patchIdOf(f.wt, f.reviewed.review.patchBase);
    assert.equal(pid.patchId, f.reviewed.review.patchId, 'base 前移不进 patch-id：干净追主干不该换指纹');

    const res = await preMerge(f.dir);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.note ?? ''), /内容一致/);
  } finally { f.cleanup(); }
});

test('副本 origin/main 引用比实际并入的主干旧 → 抓新基线后按「内容一致」放行，不再假过期', async () => {
  const f = await fixture('stale-ref');
  try {
    const fresh = await advanceMain(f, (s) => s.replace('9\n', 'nine\n'));
    await f.git('fetch -q origin', f.wt);
    await f.git('-c user.name=t -c user.email=t@t merge -q --no-edit origin/main', f.wt);
    // 只在副本里把远端跟踪分支回滚到主干前进之前：模拟「GitHub 那边 update-branch 并了主干，本地还没 fetch」。
    const before = (await f.git('rev-parse origin/main~1')).trim();
    assert.notEqual(before, fresh, '夹具前提：主干确实前进了一次');
    await f.git(['update-ref', 'refs/remotes/origin/main', before], f.wt);
    const stale = patchIdOf(f.wt, f.reviewed.review.patchBase);
    assert.notEqual(stale.patchId, f.reviewed.review.patchId, '引用旧了，patch-id 确实被别人的改动带偏');

    const res = await preMerge(f.dir);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.note ?? ''), /内容一致/, '抓新基线后应回到「内容一致」这条老路');
    assert.match(String(res.note ?? ''), /已刷新基线/, '抓过新基线必须留痕：否则看不出「内容一致」是在哪条基线上比出来的');
  } finally { f.cleanup(); }
});

test('主干已落了同一处改动（重复劳动）→ 合并干净、树等价，patch-id 变空也按「基线前移」迁移', async () => {
  const f = await fixture('duplicate', (s) => s.replace('2\n', 'two\n'));
  try {
    await advanceMain(f, (s) => s.replace('2\n', 'two\n'));      // 主干也把第 2 行改成 two
    await f.git('fetch -q origin', f.wt);
    await f.git('-c user.name=t -c user.email=t@t merge -q --no-edit origin/main', f.wt);
    const pid = patchIdOf(f.wt, f.reviewed.review.patchBase);
    assert.equal(pid.ok, true, JSON.stringify(pid));
    assert.equal(pid.patchId, '', '两边改了同一处同一结果 → base...HEAD 里本分支什么都不剩');
    assert.notEqual(pid.patchId, f.reviewed.review.patchId, 'patch-id 与审校时不同（空）');

    const res = await preMerge(f.dir);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.note ?? ''), /基线前移/);
    assert.doesNotMatch(String(res.note ?? ''), /内容一致/, '不许把基线前移说成「内容一致」');
    assert.match(String(res.note ?? ''), /没有人新写代码/);
  } finally { f.cleanup(); }
});

test('审校之后真改了内容 → 树不等价，仍然 REVIEW_STALE', async () => {
  const f = await fixture('real-change');
  try {
    await advanceMain(f, (s) => s.replace('9\n', ''));
    await f.git('fetch -q origin', f.wt);
    await f.git('-c user.name=t -c user.email=t@t merge -q --no-edit origin/main', f.wt);
    writeFileSync(join(f.wt, 'doc.txt'), BASE.replace('2\n', '') + 'NEW LINE\n');
    await f.git('add -A', f.wt);
    await f.git('-c user.name=t -c user.email=t@t commit -q -m real-change', f.wt);

    const res = await preMerge(f.dir);
    assert.equal(res.code, 'REVIEW_STALE', JSON.stringify(res));
    assert.match(res.reason, /内容与「审校版 \+ 基线」的合并结果不同/);
  } finally { f.cleanup(); }
});
