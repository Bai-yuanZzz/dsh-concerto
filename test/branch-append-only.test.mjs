// #401：issue 分支只许追加。
//
// 事故：issue-396 的副本被自己人 `git reset --hard origin/issue-396` —— reflog 里那条
// `reset: moving to origin/issue-396`，中间那版提交丢了、换成等价内容 cherry-pick 重来，
// 远端因此出现 `(forced update)`。后果不是「历史难看」，是合并闸的 patch-id 与审校基线
// 指向一棵已经不存在的树（REVIEW_STALE 假象、restamp 反复），事后谁都没法核对审校报告里的 sha。
//
// 两条腿，缺一条都堵不住：
//   1. 推侧闸：推之前用 `merge-base --is-ancestor <remote-head> <local-head>` 判快进 ——
//      不看命令文本，所以脚本、子进程、插件内部调用一样挡得住；
//   2. 写侧闸：副本里 `push -f` / `reset --hard` / `rebase` / 已推送后的 `commit --amend` 直接 deny，
//      并给出「新开一条提交 / `git merge origin/main`」的替代做法。
//
// 夹具用真 git（裸仓 origin + 两个克隆），不 mock execFileSync —— 祖先判定与 argv 里
// 那个 `-C` 都只有在真仓库上才判得出来（#396 的红正是 argv 漏了 `-C` 继承了进程 cwd）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../lib/runner.js';
import { assertAppendOnlyPush, createPr } from '../lib/concerto-pr-create.js';
import { createToolGate } from '../lib/concerto-tool-gate.js';
import { markChild, unmarkChild } from '../lib/session-roles.js';

const BRANCH = 'issue-401';

async function git(cwd, args) {
  const r = await runCommand(["git", "-C", cwd, ...args], { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} => ${r.code} ${r.stderr}`);
  return r;
}

const commit = (cwd, message) => git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message]);
const headOf = async (cwd) => String((await git(cwd, ['rev-parse', 'HEAD'])).stdout).trim();

/** 裸仓 origin + 两个克隆：work 停在 c1，other 把 c2 推到同一条 issue 分支上。 */
async function makeOrigin() {
  const root = await mkdtemp(join(tmpdir(), 'branch-append-'));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  const other = join(root, 'other');
  await runCommand(["git", "init", "--bare", "-q", "-b", "main", origin], { timeoutMs: 60000 });
  await runCommand(["git", "clone", "-q", origin, work], { timeoutMs: 60000 });
  await commit(work, 'base');
  await git(work, ["checkout", "-q", "-b", BRANCH]);
  await git(work, ["push", "-q", "-u", "origin", BRANCH]);
  await runCommand(["git", "clone", "-q", origin, other], { timeoutMs: 60000 });
  await git(other, ["checkout", "-q", BRANCH]);
  await commit(other, '远端先行');
  await git(other, ["push", "-q", "origin", BRANCH]);
  return { origin, work, other, remoteSha: await headOf(other) };
}

/** 真 git 跑命令，gh 走假回执：createPr 的推送前流程要真仓库，PR 那半段不需要上网。 */
const runMixed = (dir) => async (command, opts) => {
  const text = Array.isArray(command) ? command.join(' ') : String(command);
  if (text.startsWith('gh ')) {
    if (text.startsWith('gh auth status')) return { code: 0, stdout: 'Logged in\n', stderr: '' };
    if (text.startsWith('gh pr list')) return { code: 0, stdout: '[]', stderr: '' };
    return { code: 1, stdout: '', stderr: 'fake gh: 不该走到这里' };
  }
  return runCommand(command, { cwd: dir, timeoutMs: 60000, ...(opts ?? {}) });
};

test('#401-1 远端领先 → 拒 BRANCH_NOT_FAST_FORWARD，并列出远端独有的 sha', async () => {
  const { origin, work, remoteSha } = await makeOrigin();
  const out = await assertAppendOnlyPush({ dir: work, branch: BRANCH, run: runMixed(work) });
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(out.code, 'BRANCH_NOT_FAST_FORWARD');
  assert.match(out.reason, new RegExp(remoteSha.slice(0, 7)), '回执必须点名远端独有的提交');
  assert.match(out.reason, /git merge/);
  // 拒的时候一个字都没推上去：远端仍是 other 推的那一版。
  const remote = String((await git(origin, ["rev-parse", "refs/heads/" + BRANCH])).stdout).trim();
  assert.equal(remote, remoteSha);
});

test('#401-2 本地领先 → 放行（普通追加提交不受影响）', async () => {
  const { work } = await makeOrigin();
  await git(work, ['fetch', '-q', 'origin']);
  await git(work, ["merge", "-q", "--ff-only", "origin/" + BRANCH]);
  await commit(work, '本地追一条');
  const out = await assertAppendOnlyPush({ dir: work, branch: BRANCH, run: runMixed(work) });
  assert.equal(out.ok, true, JSON.stringify(out));
});

test('#401-3 createPr 的推送入口真接上了推侧闸（远端领先 → 不推、回执带码）', async () => {
  const { origin, work, remoteSha } = await makeOrigin();
  const out = await createPr({ dir: work, issue: { id: '401', title: 't' }, branch: BRANCH, run: runMixed(work) });
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(out.code, 'BRANCH_NOT_FAST_FORWARD');
  const remote = String((await git(origin, ["rev-parse", "refs/heads/" + BRANCH])).stdout).trim();
  assert.equal(remote, remoteSha, '被拒时远端不许被改写');
});

/** 副本 worker 的工具闸：mark.worktree 就是它的副本，台账 childId 是它自己。 */
function gateFor(dir) {
  let handler;
  createToolGate({
    ctx: { on: (name, fn) => { handler = fn; return () => {}; } },
    listRepos: () => [{ dir }],
    loadIssues: async () => ({ issues: [{ id: '401', status: 'RUNNING', childId: 'cs-401-writer', worktree: dir }] }),
    repoRoots: () => [tmpdir()],
  });
  return (command) => handler(
    { name: 'bash', arguments: { command }, agent: { session: { header: { id: 'cs-401-writer' } } } },
    () => ({ kind: 'allow' }),
  ).then((res) => res ?? { kind: 'allow' });
}

test('#401-4 写侧闸：强推/reset --hard/rebase/已推送的 amend 拒，同步基线与普通 push 放行', async () => {
  const pushed = await mkdtemp(join(tmpdir(), 'branch-append-gate-'));
  const remote = pushed + "-remote.git";
  await runCommand(["git", "init", "--bare", "-q", "-b", "main", remote], { timeoutMs: 60000 });
  // 夹具要像真副本（#416 三审 ②）：闸现在会核对实际分支是不是 `issue-<id>`
  // （`lib/concerto-tool-gate.js` 的 R1d），停在 `main` 上的「副本」不是真副本的样子。
  await git(pushed, ['init', '-q', '-b', BRANCH]);
  await commit(pushed, 'base');
  await git(pushed, ["remote", "add", "origin", remote]);
  await git(pushed, ['push', '-q', '-u', 'origin', BRANCH]);

  const unpushed = await mkdtemp(join(tmpdir(), 'branch-append-new-'));
  await git(unpushed, ['init', '-q', '-b', BRANCH]);
  await commit(unpushed, 'base');

  markChild('cs-401-writer', { role: 'worker', label: 'issue:401', issue: '401', worktree: pushed });
  try {
    const denied = gateFor(pushed);
    for (const command of [`git push -f origin main`, `git push --force-with-lease`, `git reset --hard origin/main`, `git rebase origin/main`, `git commit --amend --no-edit`]) {
      const out = await denied(command);
      assert.equal(out.kind, 'deny', `${command} 应被拒`);
      assert.equal(out.info?.code, 'HISTORY_REWRITE_IN_COPY', `${command} 的码`);
      assert.match(out.reason, /只许追加/);
    }
    for (const command of [`git merge origin/main`, `git push origin main`, `git rebase --abort`, `git reset --soft HEAD~1`]) {
      const out = await denied(command);
      assert.notEqual(out.kind, 'deny', `${command} 不该被拒：${out.reason ?? ''}`);
    }

    // 还没推过的副本：amend 不动任何人的基线，放行。
    markChild('cs-401-writer', { role: 'worker', label: 'issue:401', issue: '401', worktree: unpushed });
    const fresh = gateFor(unpushed);
    const amend = await fresh('git commit --amend --no-edit');
    assert.notEqual(amend.kind, 'deny', `未推送的 amend 不该被拒：${amend.reason ?? ''}`);
  } finally {
    unmarkChild('cs-401-writer', { issue: '401' });
  }
});
