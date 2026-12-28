/**
 * #383：审校指纹的基线必须跟着「这个仓真实的主干」走，而且只有写侧落账这一处说了算。
 *
 * 两条都在 #379 落地，但当时没有判别性用例 —— 把主路径退回旧行为，测试照样全绿：
 *   ① 写侧缺省基线写死 `main` / `master`（`reviewBaseRef` 只看本地那两个名字）：develop 系仓库里
 *      `origin/main` 要么不存在、要么是另一条分支，落的账与闸侧的 develop 基底永久错配；
 *   ② 合并闸把「算不出来」与「内容变了」报成同一个码（`REVIEW_STALE`），读码的人分不清是哪种坏。
 *
 * 这里用真 git（server + clone + worktree）造 develop 仓：`git clone` 会把远端的 HEAD 抄成
 * `refs/remotes/origin/HEAD`，那是「主干叫什么」的唯一权威来源，也正是缺省基线该读的东西。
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
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { patchIdOf, reviewBaseRef, dropGitCache } from '../lib/concerto-worktree.js';
import { getIssue } from '../lib/concerto-store.js';
import { resolveBase } from '../lib/constraint-diff.js';
import { checkDiff } from '../lib/constraint-engine.js';

const ID = '3830';

const merge = async (dir) => rawMergeWorkspace({
  agent: ROOT_AGENT, issue: await getIssue(dir, ID), dir, runCommand, skipAudit: true,
});

/**
 * 远端主干是 `develop` 的仓：server（远端）+ repo（clone 出来的主工作树）。
 *
 * `onlyDevelop: true` 时远端根本没有 main —— 写侧连「顺手落 origin/main」的机会都不该有
 * （旧代码在这条仓上解析不出基线，只能落 `UNKNOWN:`，闸随后判 `REVIEW_UNVERIFIED`）。
 */
async function makeDevelopRepo(tag, { onlyDevelop = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), `cs-base-default-${tag}-`));
  const server = join(root, 'server');
  const repo = join(root, 'repo');
  const g = async (args, cwd = server) => {
    // gate: safe cwd/args 都来自本文件：cwd 是 mkdtempSync 现建的临时目录，args 全是硬编码的固定串
    const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
    assert.equal(r.code, 0, `git ${args} 失败（exit ${r.code}）：${r.stderr || r.stdout}`);
    return String(r.stdout ?? '');
  };
  // gate: safe dir 是 mkdtempSync 现建的临时目录
  const init = await runCommand(`git init -q -b main "${server}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(server, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(server, 'base.txt'), 'BASE\n');
  await g('add -A');
  await g('-c user.name=t -c user.email=t@t commit -q -m base');
  await g('checkout -q -b develop');
  writeFileSync(join(server, 'dev.txt'), 'DEV\n');
  await g('add -A');
  await g('-c user.name=t -c user.email=t@t commit -q -m dev-only');
  // 远端主干 = develop：clone 时会据此建 origin/HEAD
  await g('symbolic-ref HEAD refs/heads/develop');
  if (onlyDevelop) await g('branch -D main');
  // gate: safe dir/root 都是 mkdtempSync 现建的临时目录
  const clone = await runCommand(`git clone -q "${server}" "${repo}"`, { cwd: root, timeoutMs: 60000 });
  assert.equal(clone.code, 0, `clone 失败：${clone.stderr}`);
  return { root, server, repo, g };
}

/** 建副本、写一处改动、提交 —— 这就是「被审的那一版」。 */
async function prepareWithChange(repo) {
  const prepared = await prepareIssue({ dir: repo, issue: { id: ID, title: '#383 基线', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  mkdirSync(join(prepared.worktree, 'src'), { recursive: true });
  writeFileSync(join(prepared.worktree, 'src', 'a.txt'), 'CHANGED\n');
  const committed = await commitWorktreePending(prepared.worktree, ID, runCommand);
  assert.equal(committed.ok, true, JSON.stringify(committed));
  await stampReviewStart(repo, ID); // 夹具没有真派审校，起点按副本现 HEAD 手记
  return prepared.worktree;
}

/** 上游 develop 再前进一个提交，副本并过它 —— 换掉 head 但内容不变（正是闸要求的必经动作）。 */
async function advanceAndMergeUpstream({ server, repo, g }, wt) {
  await g('checkout -q develop');
  writeFileSync(join(server, 'dev2.txt'), 'DEV2\n');
  await g('add -A');
  await g('-c user.name=t -c user.email=t@t commit -q -m dev2');
  // gate: safe repo/wt 都是 mkdtempSync 现建的临时目录
  const fetched = await runCommand(`git -C "${repo}" fetch -q origin`, { cwd: repo, timeoutMs: 60000 });
  assert.equal(fetched.code, 0, `fetch 失败：${fetched.stderr}`);
  await g('-c user.name=t -c user.email=t@t merge -q --no-edit origin/develop', wt);
  // gate: safe wt 是 prepareIssue 在 mkdtempSync 临时目录里建的副本
  const head = await runCommand(`git -C "${wt}" rev-parse HEAD`, { cwd: wt, timeoutMs: 60000 });
  assert.equal(head.code, 0, `rev-parse 失败：${head.stderr}`);
  return String(head.stdout ?? '').trim();
}

test('#383 (c)+(a) develop 仓：写侧缺省基线落 origin/develop，并过上游换 sha 后仍 PASS 迁移', async () => {
  const fx = await makeDevelopRepo('develop-only', { onlyDevelop: true });
  try {
    const wt = await prepareWithChange(fx.repo);
    // 前提：origin/HEAD 真的指向 develop，且远端只有这一条分支
    const sym = (await fx.g('symbolic-ref --short refs/remotes/origin/HEAD', fx.repo)).trim();
    assert.equal(sym, 'origin/develop', '夹具前提：origin/HEAD → origin/develop');
    const reviewedSha = (await fx.g('rev-parse HEAD', wt)).trim();
    const onDevelop = patchIdOf(wt, 'origin/develop');
    assert.ok(onDevelop.ok && onDevelop.patchId, JSON.stringify(onDevelop));
    // #383 HIGH 的判别点：缺省解析必须跟着远端默认分支走。
    // 旧代码（写死 main/master）在这条仓上解析不出任何基线 —— 这条断言直接红。
    const resolved = reviewBaseRef(wt, {});
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    assert.equal(resolved.ref, 'origin/develop', `缺省基线必须是远端默认分支：${JSON.stringify(resolved)}`);

    const rec = await recordReview(fx.repo, ID, { verdict: 'PASS', by: 'rv-383', byRole: 'reviewer' });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    const row = await getIssue(fx.repo, ID);
    assert.equal(row.review.patchBase, 'origin/develop', `写侧必须落真实主干：${JSON.stringify(row.review)}`);
    assert.equal(row.review.patchId, onDevelop.patchId, '指纹按 origin/develop 算');
    // #383 LOW：基线是「怎么定下来的」也要入账，否则落成一串 ref 看不出是 origin/HEAD 还是回落
    assert.match(String(row.review.baseNote ?? ''), /origin\/HEAD/, '为什么用这条基线要落进 review');
    assert.match(String(rec.baseNote ?? ''), /origin\/HEAD/, '回执也要带上');

    const merged = await advanceAndMergeUpstream(fx, wt);
    assert.notEqual(merged, reviewedSha, '前提：并过上游换掉了 head');
    const res = await merge(fx.repo);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.note ?? ''), /PASS 迁移/, '内容等价 → 迁移 PASS，不是要求重审');
    assert.match(String(res.note ?? ''), /内容一致/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('#383 (a) 合并闸读账：上游换掉默认分支后，闸仍按账里落下的基线算（不读账必红）', async () => {
  const fx = await makeDevelopRepo('ledger-wins');
  try {
    const wt = await prepareWithChange(fx.repo);
    const reviewedSha = (await fx.g('rev-parse HEAD', wt)).trim();
    const rec = await recordReview(fx.repo, ID, { verdict: 'PASS', by: 'rv-383', byRole: 'reviewer' });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    const row = await getIssue(fx.repo, ID);
    assert.equal(row.review.patchBase, 'origin/develop', `写侧落账：${JSON.stringify(row.review)}`);
    const reviewedPatch = String(row.review.patchId ?? '');
    assert.match(reviewedPatch, /^[0-9a-f]{40}$/, '前提：账里记下了内容指纹');

    const merged = await advanceAndMergeUpstream(fx, wt);
    assert.notEqual(merged, reviewedSha, '前提：并过上游换掉了 head');
    // 上游把默认分支换回 main：`origin/HEAD` 被改写（真 git 操作；账一个字没动）
    await fx.g('symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main', fx.repo);
    dropGitCache(wt);
    dropGitCache(fx.repo);

    // 这一格就是判别点：缺省解析现在给 origin/main，与账里的 origin/develop 不同值。
    // 闸若「不读账」（`patchIdOf(issue.worktree)`），就会拿这个值去比 → 必然判不等 → 用例红。
    const byDefault = patchIdOf(wt, undefined, merged);
    assert.ok(byDefault.ok && byDefault.patchId, JSON.stringify(byDefault));
    assert.notEqual(byDefault.patchId, reviewedPatch, '前提：不读账的缺省基线与账不同值（否则这格咬不住）');
    assert.equal(patchIdOf(wt, 'origin/develop', merged).patchId, reviewedPatch, '前提：按账里的基线重算等于审校值');

    const res = await merge(fx.repo);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.note ?? ''), /PASS 迁移/, '账里的基线说了算 → 内容等价 → 迁移 PASS');
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('#383 缺省基线：没有 origin/HEAD 才回落 main，回落要说清为什么', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-base-default-local-'));
  const dir = join(root, 'repo');
  // gate: safe dir 是 mkdtempSync 现建的临时目录
  const run = async (cmd) => runCommand(cmd, { cwd: root, timeoutMs: 60000 });
  try {
    const init = await run(`git init -q -b main "${dir}"`);
    assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
    // gate: safe
    const commit = await run(`git -C "${dir}" -c user.name=t -c user.email=t@t commit -q --allow-empty -m base`);
    assert.equal(commit.code, 0, `commit 失败：${commit.stderr}`);
    const resolved = reviewBaseRef(dir, {});
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    assert.equal(resolved.ref, 'refs/heads/main', '没有 origin/HEAD → 回落本地 main（与 #379 之前一致）');
    assert.match(String(resolved.baseNote ?? ''), /没有 origin/, '回落必须留 baseNote');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#383 (b) 判定引擎基线：origin/HEAD→develop 时给 develop 的 merge-base，不再报「找不到基线分支」', async () => {
  const fx = await makeDevelopRepo('engine-base', { onlyDevelop: true });
  try {
    // 有真 diff 才谈得上判定：空 diff 会被 checkDiff 标成「不具判定力」（warnings，不影响 verdict）
    writeFileSync(join(fx.repo, 'note.txt'), 'CHANGED\n');
    await fx.g('add -A', fx.repo);
    await fx.g('-c user.name=t -c user.email=t@t commit -q -m change', fx.repo);

    // 旧行为（写死 main/master/origin/main/origin/master）在这条仓上一个都探不到 → null
    assert.equal((await fx.g('branch --list main', fx.repo)).trim(), '', '夹具前提：这条仓没有 main');
    const base = resolveBase(fx.repo);
    assert.ok(base, 'resolveBase 必须解析出基线，不能是 null（null 就是闸侧的 UNKNOWN）');
    const onDevelop = (await fx.g('merge-base origin/develop HEAD', fx.repo)).trim();
    assert.equal(base, onDevelop, '缺省基线要落在远端默认分支 develop 的 merge-base 上');

    // 判据引擎是这条洞真正的受害者：解析不出基线时它整块塌成 UNKNOWN /「找不到基线分支」
    const report = checkDiff(fx.repo);
    assert.notEqual(report.verdict, 'UNKNOWN', `判定引擎不该判不了：${report.reason ?? ''}`);
    assert.doesNotMatch(String(report.reason ?? ''), /找不到基线分支/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('#383 origin/HEAD 悬空（远端删过默认分支 / fetch --prune 清过跟踪分支）→ 回落 origin/main，不是 BASE_NOT_FOUND', async () => {
  const fx = await makeDevelopRepo('dangling-head');
  try {
    // 悬空 symref：头名指着一条远端已经不存在的分支。旧版（只留 headName）在这里报 BASE_NOT_FOUND，
    // 写侧恒落 UNKNOWN: → 闸侧恒 REVIEW_UNVERIFIED → 整仓拒合并，而 main 其实好好地在。
    // gate: safe repo 是 mkdtempSync 现建的临时目录
    await fx.g('symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/gone', fx.repo);
    assert.equal((await fx.g('symbolic-ref --short refs/remotes/origin/HEAD', fx.repo)).trim(), 'origin/gone');
    assert.equal((await fx.g('branch -r --list origin/gone', fx.repo)).trim(), '', '夹具前提：origin/gone 是悬空的（没有这条分支）');
    assert.notEqual((await fx.g('branch -r --list origin/main', fx.repo)).trim(), '', '夹具前提：origin/main 在');

    dropGitCache(fx.repo);
    const resolved = reviewBaseRef(fx.repo, {});
    assert.equal(resolved.ok, true, '悬空 symref 必须回落，不能整仓拒合并：' + JSON.stringify(resolved));
    assert.equal(resolved.ref, 'origin/main', 'origin/HEAD 探不到时回落 main / master，与 #383 之前一致');
    assert.equal(resolved.baseNote, undefined, '悬空的头名不是这条基线的由来，不能写成 baseNote');
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
