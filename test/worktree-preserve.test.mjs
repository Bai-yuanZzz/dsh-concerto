/**
 * #88：干净副本 ≠ 可拆。成果在分支上时，拆目录 + `branch -D` 会把它变成孤儿提交；
 * 分支被删后 `ensureWorktree` 又从当前 HEAD 静默开一份空副本 —— 审校就审到空 diff。
 * #238：反过来也不行 —— 台账里「登记过」不是「分支存在过」的证据，只认 reflog 文件与副本目录残留。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { cleanupWorkspace, ensureWorktree, prepareIssue, unmergedCount } from '../lib/concerto-dispatch.js';
import { upsertIssue, savePrMode, loadIssues } from '../lib/concerto-store.js';
import { branchNewText } from '../lib/tools-concerto-dispatch.js';

const git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (args, cwd) => git(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], cwd);

/** 空仓库 + 一个 base 提交。`.Concerto/` 进 .gitignore：生产布局里副本就落在那里，不算脏。 */
function makePlainRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(['init', '-q'], dir);
  const current = git(['symbolic-ref', '--short', 'HEAD'], dir).trim();
  if (current !== 'main') git(['branch', '-m', current, 'main'], dir);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'f.txt'), 'BASE\n');
  git(['add', '-A'], dir);
  commit(['commit', '-q', '-m', 'base'], dir);
  return dir;
}

/**
 * 「克隆 + 本地 main 落后」的仓：origin/main 有 c1、c2，本地 main 退回 c1 ——
 * prMode 的真实形态（合并发生在 GitHub 侧，本地 main 只在有人手动 ff 时前进）。
 */
function makeRepoBehindOrigin(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const origin = join(root, 'origin');
  const dir = join(root, 'repo');
  mkdirSync(origin);
  git(['init', '-q'], origin);
  const cur = git(['symbolic-ref', '--short', 'HEAD'], origin).trim();
  if (cur !== 'main') git(['branch', '-m', cur, 'main'], origin);
  writeFileSync(join(origin, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(origin, 'f.txt'), 'A\n');
  git(['add', '-A'], origin);
  commit(['commit', '-q', '-m', 'c1'], origin);
  writeFileSync(join(origin, 'f.txt'), 'B\n');
  git(['add', '-A'], origin);
  commit(['commit', '-q', '-m', 'c2'], origin);
  git(['clone', '-q', origin, dir]);
  git(['reset', '--hard', 'HEAD~1'], dir);
  return { root, dir };
}

/**
 * 悬空 `origin/HEAD` 的仓：远端默认分支 `develop` 已被删（远端没这条），本地还留着**没刷新**的
 * `origin/develop` 远端跟踪分支（停在 c1）；真正在前进的是 `origin/main`（c3），本地 main 落后两个提交。
 */
function makeRepoWithDanglingOriginHead(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const origin = join(root, 'origin');
  const dir = join(root, 'repo');
  mkdirSync(origin);
  git(['init', '-q'], origin);
  const cur = git(['symbolic-ref', '--short', 'HEAD'], origin).trim();
  if (cur !== 'main') git(['branch', '-m', cur, 'main'], origin);
  writeFileSync(join(origin, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(origin, 'f.txt'), 'A\n');
  git(['add', '-A'], origin);
  commit(['commit', '-q', '-m', 'c1'], origin);
  writeFileSync(join(origin, 'f.txt'), 'B\n');
  git(['add', '-A'], origin);
  commit(['commit', '-q', '-m', 'c2'], origin);
  // develop 停在 c2（落后 main 一个提交），这样三条 sha 互不相同：本地 HEAD / 残留 origin/develop / origin/main。
  git(['branch', 'develop'], origin);
  writeFileSync(join(origin, 'f.txt'), 'C\n');
  git(['add', '-A'], origin);
  commit(['commit', '-q', '-m', 'c3'], origin);
  git(['clone', '-q', origin, dir]);
  // 本地：origin/HEAD 指向一条远端已删掉的分支（tracking 分支还在，停在 c1）；本地 main 落后 origin/main 两个提交。
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop'], dir);
  git(['branch', '-D', 'develop'], origin);
  git(['reset', '--hard', 'HEAD~2'], dir);
  return { root, dir };
}

/** 副本还缺 origin/main 上几个提交（0 = 基座已到远端；1 = 仍从落后的本地 HEAD 开）。 */
const missingFromOrigin = (cwd) => git(['rev-list', '--count', 'HEAD..origin/main'], cwd).trim();

/**
 * 「origin 可达、但没有 main」的仓（#424 审校中危）：远端默认分支叫 trunk（远端没有 main），
 * clone 后删掉 `origin/HEAD`（否则名字清单先问出 trunk，抓 trunk 就成功了，构造不出「抓不到」），
 * 本地另建一条停在旧提交的 main、主树切到 feature —— 基座 sha 来自 `git rev-parse HEAD`（feature），
 * 而 reviewBaseRef 只能解析到本地 main：两者不是同一个提交，回执替本地 main 说话才看得出来。
 */
function makeRepoNoOriginMain(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const origin = join(root, 'origin');
  const dir = join(root, 'repo');
  mkdirSync(origin);
  git(['init', '-q'], origin);
  const cur = git(['symbolic-ref', '--short', 'HEAD'], origin).trim();
  if (cur !== 'trunk') git(['branch', '-m', cur, 'trunk'], origin);
  writeFileSync(join(origin, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(origin, 'f.txt'), 'A\n');
  git(['add', '-A'], origin);
  commit(['commit', '-q', '-m', 'c1'], origin);
  writeFileSync(join(origin, 'f.txt'), 'B\n');
  git(['add', '-A'], origin);
  commit(['commit', '-q', '-m', 'c2'], origin);
  git(['clone', '-q', origin, dir]);
  // 用 symbolic-ref --delete：`update-ref -d` 会顺着符号引用删掉 refs/remotes/origin/trunk，symref 还在。
  git(['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD'], dir);
  git(['branch', 'main', 'HEAD~1'], dir);
  git(['checkout', '-q', '-b', 'feature'], dir);
  return { root, dir };
}

/** 仓库 + 一条 issue-<id> 分支的副本，分支上有一个未合并提交（副本本身干净）。 */
function makeRepo(prefix, id) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(['init', '-q'], dir);
  // 主干固定叫 main：unmergedCount 先探 main，测试不依赖跑测机器的 init.defaultBranch。
  const current = git(['symbolic-ref', '--short', 'HEAD'], dir).trim();
  if (current !== 'main') git(['branch', '-m', current, 'main'], dir);
  writeFileSync(join(dir, 'f.txt'), 'BASE\n');
  git(['add', '-A'], dir);
  commit(['commit', '-q', '-m', 'base'], dir);
  const wt = join(dir, '..', `${dir.split(/[\\/]/).pop()}-wt`);
  git(['worktree', 'add', '-q', '-b', `issue-${id}`, wt], dir);
  writeFileSync(join(wt, 'work.txt'), 'THE WORK\n');
  git(['add', '-A'], wt);
  commit(['commit', '-q', '-m', 'the work'], wt);
  return { dir, wt };
}

test('① 干净副本 + 分支上有未合并提交 → WORKTREE_UNMERGED，目录与分支都不动', async () => {
  const { dir, wt } = makeRepo('cs-unmerged-', '90');
  try {
    await upsertIssue(dir, { id: '90', title: 'x', worktree: wt });
    const res = await cleanupWorkspace({ issue: { id: '90', worktree: wt }, dir, runCommand: rc });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'WORKTREE_UNMERGED');
    assert.match(res.reason, /1 个提交/);
    assert.ok(existsSync(wt), '副本目录不动');
    assert.match(git(['branch', '--list', 'issue-90'], dir), /issue-90/, '分支不动');
    assert.equal(await unmergedCount(dir, '90', rc), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('② force:true（cancel removeCopy=true）不再丢弃已提交成果：拒拆，回执点名 sha 与条数', async () => {
  const { dir, wt } = makeRepo('cs-unmerged-force-', '91');
  try {
    await upsertIssue(dir, { id: '91', title: 'x', worktree: wt });
    const sha = git(['rev-parse', 'issue-91'], dir).trim();
    const res = await cleanupWorkspace({ issue: { id: '91', worktree: wt }, dir, runCommand: rc, force: true });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'WORKTREE_UNMERGED');
    assert.equal(res.unmerged, 1, '条数');
    assert.deepEqual(res.commits, [sha], '回执带 sha');
    assert.match(res.reason, /1 个提交/);
    assert.ok(res.reason.includes(sha), '回执点名将被丢弃的提交');
    assert.ok(existsSync(wt), '副本还在');
    assert.match(git(['branch', '--list', 'issue-91'], dir), /issue-91/, '分支还在');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('②b 分支已全部并入 main → force 允许拆（成功路径不回归）', async () => {
  const { dir, wt } = makeRepo('cs-merged-', '98');
  try {
    git(['merge', '--ff-only', 'issue-98'], dir);
    const res = await cleanupWorkspace({ issue: { id: '98', worktree: wt }, dir, runCommand: rc, force: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(!existsSync(wt), '副本拆掉');
    assert.equal(git(['branch', '--list', 'issue-98'], dir).trim(), '', '分支删掉');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('②c force + 判不出（git 跑不动）→ 拒拆，不静默强删', async () => {
  // 真「跑不动」＝git 起不来（抛出），不是退出码 1：退出码 1 在 rev-parse --verify 里是「分支不存在」，
  // 那是有答案的 0 个提交，不能当成判不了。
  const fake = async () => { throw new Error('spawn git ENOENT'); };
  const wt = join(tmpdir(), 'cs-unknown-99');
  mkdirSync(wt, { recursive: true });
  try {
    const res = await cleanupWorkspace({ issue: { id: '99', worktree: wt }, dir: '/repo-nowhere', runCommand: fake, force: true });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'WORKTREE_UNMERGED_UNKNOWN');
    assert.match(res.reason, /判不出/);
    assert.ok(existsSync(wt), '判不了不等于没成果：目录不动');
  } finally {
    rmSync(wt, { recursive: true, force: true });
  }
});

test('③ removeWorktree 单独调用时保留未合并分支并回报 branchKept', async () => {
  const { dir, wt } = makeRepo('cs-unmerged-rw-', '92');
  try {
    const { removeWorktree } = await import('../lib/concerto-dispatch.js');
    const res = await removeWorktree({ worktree: wt, branch: 'issue-92', repoRoot: dir, runCommand: rc });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.branchKept, 'issue-92');
    assert.ok(!existsSync(wt), '目录拆掉');
    assert.match(git(['branch', '--list', 'issue-92'], dir), /issue-92/, '分支保留（成果还在这）');
    assert.equal(git(['rev-list', '--count', 'main..issue-92'], dir).trim(), '1', '提交仍在分支上可达');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('④ 台账登记过但分支从未建过 → 按新单建，回执给出 base（#238：不再误拒 GONE）', async () => {
  const dir = makePlainRepo('cs-branch-absent-');
  try {
    // 台账里有 progress 算什么证据都没有：这单登记过，但分支可能从没建过（#188/#192 就是这样被拦的）。
    await upsertIssue(dir, { id: '96', title: 'x', progress: ['commit abc：改完了'] });
    const res = await ensureWorktree(dir, '96', rc, { reuseIfExists: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.branchCreated, true, '回执要说清分支是新建的');
    assert.equal(res.branchBasis, 'no-evidence');
    assert.equal(res.branchBase, git(['rev-parse', 'HEAD'], dir).trim(), 'base = 派单时的 HEAD');
    assert.match(git(['branch', '--list', 'issue-96'], dir), /issue-96/, '分支建出来了');
    assert.ok(existsSync(join(dir, '.Concerto', 'worktrees', 'issue-96', '.git')), '副本建出来了');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('⑧ prMode 下副本基座取远端默认分支，不取落后的本地 main（#424）', async () => {
  const { root, dir } = makeRepoBehindOrigin('cs-prmode-base-');
  try {
    await savePrMode(dir, true);
    await upsertIssue(dir, { id: '101', title: 'x' });
    const res = await ensureWorktree(dir, '101', rc, { reuseIfExists: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.branchCreated, true);
    const originSha = git(['rev-parse', 'origin/main'], dir).trim();
    const wt = join(dir, '.Concerto', 'worktrees', 'issue-101');
    assert.equal(res.branchBase, originSha, 'base = origin/main，不是本地 HEAD');
    assert.equal(git(['rev-parse', 'HEAD'], dir).trim() === originSha, false, '前置：本地 main 确实落后');
    assert.doesNotThrow(() => git(['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], wt), '副本已含 origin/main');
    assert.equal(missingFromOrigin(wt), '0', '副本一个提交都不缺');
    assert.match(String(res.branchBasis), /origin\/main/, '回执说得出基座是远端默认分支');
    assert.match(branchNewText(res, '101'), /origin\/main/, '回执行里带基座来历');
    assert.equal(res.worktreeBaseSha, originSha, '回执带实际基座 sha（台账那一笔由调用方带上，真顺序见 ⑪）');
    // #424 审校：副本基座不许再借 `baseSha` —— 那键是 PR 的 baseRefOid，PR 基线判断会读到一个完全不同的 sha。
    assert.equal((await loadIssues(dir)).issues.find((i) => i.id === '101')?.baseSha, undefined, '不占 PR 的 baseSha 字段');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('⑨ 非 prMode：仍从本地 HEAD 开副本，行为与旧版一致（#424 不扩散）', async () => {
  const { root, dir } = makeRepoBehindOrigin('cs-noprmode-base-');
  try {
    await upsertIssue(dir, { id: '102', title: 'x' });
    const res = await ensureWorktree(dir, '102', rc, { reuseIfExists: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.branchBase, git(['rev-parse', 'HEAD'], dir).trim(), 'base 仍是本地 HEAD');
    assert.equal(res.branchBasis, 'no-evidence', '非 prMode 不多解释基座');
    assert.equal(missingFromOrigin(join(dir, '.Concerto', 'worktrees', 'issue-102')), '1', '没去抓远端');
    assert.doesNotMatch(branchNewText(res, '102'), /prMode/, '回执不掺 prMode 的话');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('⑩ prMode 但没有 origin：回落本地 HEAD，回执写明基座来历（不算出落后数）', async () => {
  const dir = makePlainRepo('cs-prmode-noorigin-');
  try {
    await savePrMode(dir, true);
    await upsertIssue(dir, { id: '103', title: 'x' });
    const res = await ensureWorktree(dir, '103', rc, { reuseIfExists: true });
    assert.equal(res.ok, true, '没有远端也不能派不出单：' + JSON.stringify(res));
    assert.equal(res.branchBase, git(['rev-parse', 'HEAD'], dir).trim(), '回落本地 HEAD');
    assert.match(String(res.branchBasis), /没有 origin 远端|回落本地 HEAD/, '说清是哪种回落');
    assert.match(String(res.branchBasis), /无远端跟踪分支可比/, '比不了就写明，不编数字');
    assert.match(branchNewText(res, '103'), /回落本地 HEAD/, '回执行能读出基座来历');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('⑪ 真顺序（台账无行 → 建副本 → 落行）：worktreeBaseSha 进台账（#424 审校中危①）', async () => {
  const { root, dir } = makeRepoBehindOrigin('cs-prmode-order-');
  try {
    await savePrMode(dir, true);
    // 真备单顺序：prepareIssue 先 ensureWorktree、后 upsertIssue —— ⑧ 那种「先预置行」把这个缺口遮住了。
    const prepared = await prepareIssue({ dir, issue: { id: '104', title: 't', body: '' }, runCommand: rc });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const row = (await loadIssues(dir)).issues.find((i) => i.id === '104');
    const originSha = git(['rev-parse', 'origin/main'], dir).trim();
    assert.equal(row?.worktreeBaseSha, originSha, '台账记实际基座 sha（真顺序下不再静默丢）');
    assert.equal(row?.baseSha, undefined, '不占 PR 的 baseSha 字段');
    assert.equal(row?.status, 'READY', '行还是那一行，没有造出只有 id + sha 的半截行');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('⑫ 悬空 origin/HEAD：抓成功的是 main，就不许拿没刷新的 origin/develop 冒充默认分支（#424 审校中危②）', async () => {
  const { root, dir } = makeRepoWithDanglingOriginHead('cs-dangling-head-');
  try {
    await savePrMode(dir, true);
    const localHead = git(['rev-parse', 'HEAD'], dir).trim();
    const staleDevelop = git(['rev-parse', 'origin/develop'], dir).trim();
    const originMain = git(['rev-parse', 'origin/main'], dir).trim();
    // 前置：残留的 origin/develop（c2）既不是本地 HEAD（c1），也不是 origin/main（c3）—— 冒充才看得出来。
    assert.equal(new Set([localHead, staleDevelop, originMain]).size, 3, '前置：三条 sha 互不相同');
    assert.equal(git(['rev-list', '--count', 'HEAD..origin/develop'], dir).trim(), '1', '前置：残留分支自己就落后 main 一个提交');
    const res = await ensureWorktree(dir, '105', rc, { reuseIfExists: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.branchBase, localHead, '名字对不上就按回落处理：基座是本地 HEAD');
    assert.notEqual(res.branchBase, staleDevelop, '不拿没刷新的 origin/develop 当基座');
    assert.match(String(res.branchBasis), /origin\/develop 抓不到/, '说清是哪条抓不到');
    assert.match(String(res.branchBasis), /回落本地 HEAD/, '说清是回落');
    assert.match(String(res.branchBasis), /落后 origin\/main 2 个提交/, '落后数用本次真抓过的那条比');
    assert.doesNotMatch(String(res.branchBasis), /prMode 远端默认分支/, '不再自称基座是远端默认分支');
    assert.equal(missingFromOrigin(join(dir, '.Concerto', 'worktrees', 'issue-105')), '2', '回落就是落后：不靠在旧分支上骗人');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('⑬ origin 上没有 main：回落文案只报本地 HEAD，不替本地 main 说话（#424 审校中危）', async () => {
  const { root, dir } = makeRepoNoOriginMain('cs-prmode-nomain-');
  try {
    await savePrMode(dir, true);
    const featureHead = git(['rev-parse', 'HEAD'], dir).trim();
    const localMain = git(['rev-parse', 'refs/heads/main'], dir).trim();
    assert.notEqual(featureHead, localMain, '前置：主树在 feature，本地 main 停在旧提交');
    const res = await ensureWorktree(dir, '106', rc, { reuseIfExists: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.branchBase, featureHead, '基座是当前 HEAD（feature）');
    assert.notEqual(res.branchBase, localMain, '不是本地 main 的尖');
    const basis = String(res.branchBasis);
    assert.match(basis, /本地 HEAD/, '说清基座是哪个标识');
    assert.doesNotMatch(basis, /main/, '回执不点任何 main：取数的那条与报告的那条必须是同一个标识');
    assert.match(basis, /无远端跟踪分支可比/, '比不了就写明，不编数字');
    assert.equal(git(['rev-parse', 'issue-106'], dir).trim(), featureHead, '盘上分支也真从 HEAD 开的');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('⑥ 分支 ref 被手工删掉但 reflog 文件还在 → 拒 GONE，并引真读到的 reflog 行', async () => {
  const { dir, wt } = makeRepo('cs-reflog-', '93');
  const br = 'issue-93';
  try {
    // 现场：副本拆掉（分支留着），再删 ref 文件 —— `branch -D` 会连 log 一起删，手工删 ref 不会。
    git(['worktree', 'remove', '--force', wt], dir);
    rmSync(join(dir, '.git', 'refs', 'heads', br), { force: true });
    assert.equal(git(['branch', '--list', br], dir).trim(), '', '前置：分支 ref 没了');
    assert.ok(existsSync(join(dir, '.git', 'logs', 'refs', 'heads', br)), '前置：reflog 文件还在');
    const res = await ensureWorktree(dir, '93', rc, { reuseIfExists: true });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'WORKTREE_BRANCH_GONE');
    assert.match(res.reason, /reflog 文件/, '说清证据是哪个文件');
    assert.match(res.reason, /logs[\\/]refs[\\/]heads[\\/]issue-93/, '引的是实际读到的路径');
    assert.match(res.reason, /:\s*the work|Created from/, '引的是实际 reflog 行，不是「可能」');
    assert.match(res.reason, /[0-9a-f]{7,40}/, '带着能找回的 sha');
    assert.ok(!existsSync(join(dir, '.Concerto', 'worktrees', 'issue-93')), '没有新建空副本');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('⑦ 只剩空副本目录（分支与 reflog 都没了）→ 报 GONE 但不说「孤儿」', async () => {
  const dir = makePlainRepo('cs-residue-');
  try {
    mkdirSync(join(dir, '.Concerto', 'worktrees', 'issue-97'), { recursive: true });
    const res = await ensureWorktree(dir, '97', rc, { reuseIfExists: true });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'WORKTREE_BRANCH_GONE', '分支也没了：按分支丢失报，别报成「副本被占用」');
    assert.match(res.reason, /残留/);
    assert.doesNotMatch(res.reason, /孤儿/, '查不到任何提交证据，不许暗示成果可能丢了');
    assert.ok(existsSync(join(dir, '.Concerto', 'worktrees', 'issue-97')), '插件不替人删目录');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('⑤ 全新单（无痕迹）照旧 add -b；unmergedCount 判不了时保持原行为', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-fresh-'));
  try {
    git(['init', '-q'], dir);
    const current = git(['symbolic-ref', '--short', 'HEAD'], dir).trim();
    if (current !== 'main') git(['branch', '-m', current, 'main'], dir);
    writeFileSync(join(dir, 'f.txt'), 'BASE\n');
    git(['add', '-A'], dir);
    commit(['commit', '-q', '-m', 'base'], dir);

    const fresh = await ensureWorktree(dir, '94', rc, { reuseIfExists: true });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.match(git(['branch', '--list', 'issue-94'], dir), /issue-94/, '新单正常建分支');

    // 判不了：分支在，但 main/master 都探不到 → null，不是 0，也不是抛出
    const fake = async (cmd) => {
      if (/rev-parse --verify --quiet "refs\/heads\/issue-95"/.test(cmd)) return { code: 0, stdout: '', stderr: '' };
      return { code: 1, stdout: '', stderr: 'nope' };
    };
    assert.equal(await unmergedCount('/repo-nowhere', '95', fake), null, '判不了返 null');
    const legacy = await cleanupWorkspace({ issue: { id: '95', worktree: join(tmpdir(), 'cs-nope-95') }, dir: '/repo-nowhere', runCommand: fake });
    assert.equal(legacy.ok, true, '判不了时不动现有清理路径：' + JSON.stringify(legacy));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


/** 真的执行器（lib/runner.js）：命令走 shell，引号语义与生产一致。 */
import { runCommand as rc } from '../lib/runner.js';
