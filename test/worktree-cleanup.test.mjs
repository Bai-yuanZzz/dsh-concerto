/**
 * #130：`git worktree remove --force` 非零退出 ≠ 目录完整。
 * 实测：子进程 cwd 钉在副本里时，git 把内容删光、根目录留在原地退 255
 * （stderr: failed to delete ... Permission denied）—— 残留空壳目录就是
 * #123/#126/#128 的 MODULE_NOT_FOUND 现场。removeWorktree 必须清掉残留，
 * 清不掉就如实回报 ok:false + path；landMerge 对 ok:false 落进度留痕。
 *
 * 走真实 git + 真实子进程占用（lib/runner.js 的 runCommand），不做同进程 stub。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { removeWorktree } from '../lib/concerto-dispatch.js';
import { landMerge } from '../lib/concerto-dispatch-land.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { runCommand as rc } from '../lib/runner.js';

const git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (args, cwd) => git(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], cwd);

/** 真仓 + 干净副本（worktree add 后无改动，remove 时不会被未合并闸挡）。 */
function makeRepo(prefix, id) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(['init', '-q'], dir);
  const current = git(['symbolic-ref', '--short', 'HEAD'], dir).trim();
  if (current !== 'main') git(['branch', '-m', current, 'main'], dir);
  writeFileSync(join(dir, 'f.txt'), 'BASE\n');
  git(['add', '-A'], dir);
  commit(['commit', '-q', '-m', 'base'], dir);
  const wt = join(dir, `.Concerto`, 'worktrees', `issue-${id}`);
  mkdirSync(wt, { recursive: true });
  git(['worktree', 'add', '-q', '-b', `issue-${id}`, wt], dir);
  return { dir, wt };
}

/** 起一个 cwd 钉在副本里的子进程，制造 Windows 上删不掉的目录占用。 */
function lockCwd(wt) {
  return spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: wt, stdio: 'ignore' });
}

test('① git remove 失败但残留可清 → 残留目录被手动清掉，ok:true，git 记录 prune 干净', async () => {
  const { dir, wt } = makeRepo('cs-clean-ok-', '130a');
  const child = lockCwd(wt);
  try {
    // 前置：确认这条失败路径真实存在（git 真的删不掉）
    const pre = await rc(`git worktree remove --force "${wt}"`, { cwd: dir, timeoutMs: 60000 });
    assert.notEqual(pre?.code, 0, '前置：占用中 git worktree remove 必须失败（否则本测试环境不复现 #130）');
    assert.ok(existsSync(wt), '前置：git 失败后目录确实残留');

    // 占用进程退出后（句柄释放），removeWorktree 的手动清理腿就能清掉残留。
    child.kill();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    const res = await removeWorktree({ worktree: wt, branch: 'issue-130a', repoRoot: dir, runCommand: rc });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.reason), /手动清掉/);
    assert.ok(!existsSync(wt), '残留目录已被清掉');
    assert.equal(git(['branch', '--list', 'issue-130a'], dir).trim(), '', '分支删掉');
    const list = git(['worktree', 'list', '--porcelain'], dir);
    assert.doesNotMatch(list, new RegExp(`issue-130a`, 'm'), 'git 的 worktree 记录已 prune');
  } finally {
    child.kill();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('② 残留清不掉（占用仍在）→ ok:false，reason 带路径，不谎报成功', async () => {
  const { dir, wt } = makeRepo('cs-clean-fail-', '130b');
  const child = lockCwd(wt);
  try {
    const res = await removeWorktree({ worktree: wt, branch: 'issue-130b', repoRoot: dir, runCommand: rc });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.path, wt, '返回体带可断言的 path 字段');
    assert.match(String(res.reason), /清不掉/);
    assert.match(String(res.reason), new RegExp(`${wt.replace(/[\\/]/g, '[\\\\/]')}`), 'reason 含残留路径');
    assert.ok(existsSync(wt), '目录确实还在（如实，不是静默）');
  } finally {
    child.kill();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

/** 让 `git worktree remove` 假装成功（exit 0）但不动磁盘，模拟 #133 的「退出 0 后剩空壳」。 */
function okButKeep(runCommand) {
  return async (cmd, opts) => (/^git worktree remove\b/.test(String(cmd))
    ? { code: 0, stdout: '', stderr: '' }
    : runCommand(cmd, opts));
}

/** 让 `git worktree remove` 假装失败（exit 1）且不动磁盘，走「残留目录被 rmSync 清掉」的成功腿。 */
function failButKeep(runCommand) {
  return async (cmd, opts) => (/^git worktree remove\b/.test(String(cmd))
    ? { code: 1, stdout: '', stderr: 'simulated remove failure' }
    : runCommand(cmd, opts));
}

test('④ git remove 退出 0 但只剩空壳 → 顶目录补删，ok:true', async () => {
  const { dir, wt } = makeRepo('cs-zero-shell-', '133a');
  try {
    // 删光副本内容（含 .git 文件），只留顶目录 —— 即「git 删完内容、顶目录没删掉」的现场。
    for (const name of readdirSync(wt)) rmSync(join(wt, name), { recursive: true, force: true });
    assert.deepEqual(readdirSync(wt), [], '前置：确是空壳目录');

    const res = await removeWorktree({ worktree: wt, repoRoot: dir, runCommand: okButKeep(rc) });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.reason), /补删/);
    assert.ok(!existsSync(wt), '空壳顶目录已被补删');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('⑤ git remove 退出 0 但目录非空 → ok:false，带 path，如实回报', async () => {
  const { dir, wt } = makeRepo('cs-zero-residue-', '133b');
  try {
    writeFileSync(join(wt, 'residue.txt'), 'x\n');
    const res = await removeWorktree({ worktree: wt, repoRoot: dir, runCommand: okButKeep(rc) });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.path, wt);
    assert.match(String(res.reason), /非空/);
    assert.ok(existsSync(wt), '真残留不静默');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('⑤b deleteBranch=true 但 worktree 残留非空 → ok:false 且分支保留（移除失败绝不删分支）', async () => {
  const { dir, wt } = makeRepo('cs-clean-keepbr-', '133c');
  try {
    writeFileSync(join(wt, 'residue.txt'), 'x\n');
    const res = await removeWorktree({ worktree: wt, branch: 'issue-133c', repoRoot: dir, runCommand: okButKeep(rc), deleteBranch: true });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.branchKept, 'issue-133c');
    assert.match(git(['branch', '--list', 'issue-133c'], dir), /issue-133c/, '分支保留');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('⑤c git remove 非零退出但残留目录被手动清掉 → keepBranch=true 仍回 branchKept', async () => {
  const { dir, wt } = makeRepo('cs-clean-fail-clear-', '133d');
  try {
    const res = await removeWorktree({ worktree: wt, branch: 'issue-133d', repoRoot: dir, runCommand: failButKeep(rc), keepBranch: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.reason), /手动清掉/);
    assert.equal(res.branchKept, 'issue-133d', '与旧实现字段一致（dispatch-send 靠它记分支）');
    assert.ok(!existsSync(wt), '残留目录已清掉');
    assert.match(git(['branch', '--list', 'issue-133d'], dir), /issue-133d/, 'keepBranch=true 时分支保留');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('③ landMerge：cleanupWorkspace ok:false → 台账落进度「副本清理失败」，不静默转 DONE', async () => {
  const { dir, wt } = makeRepo('cs-clean-land-', '130c');
  const child = lockCwd(wt);
  try {
    await upsertIssue(dir, { id: '130c', title: 'x', worktree: wt });
    const out = await landMerge({ dir, issue: { id: '130c', worktree: wt }, id: '130c', runCommand: rc, mergeCommit: git(['rev-parse', 'HEAD'], dir).trim() });
    assert.equal(out.ok, true, '合并本身落地：' + JSON.stringify(out));
    const row = await getIssue(dir, '130c');
    assert.equal(row.status, 'DONE', '状态照常 DONE（合并已发生，不因清理失败回退）');
    const note = (row.progress ?? []).map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n');
    assert.match(note, /副本清理失败/, '进度里必须留痕：' + JSON.stringify(row.progress));
    assert.match(note, /130c|worktrees/, '进度里带路径/单号，可定位现场');
    assert.ok(existsSync(wt), '现场仍在（cleaned ok:false，指针保留）');
  } finally {
    child.kill();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    rmSync(dir, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});
