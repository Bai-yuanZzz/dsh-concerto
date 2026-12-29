// #393 四审高危回归：`syncBranchForPr` 的 refspec 拼错（`refs/remotes/origin/X` → `refs/heads/origin/X`）
// 时两次 fetch 全 `fatal: couldn't find remote ref`，又被 catch 吞成 `ok:true, merged:[]` —— 静态读代码
// 一切正常，只有真 remote 才暴露。这里全部用真 git 仓 + 真 origin（本地裸仓），不走命令替身。
//
// #418 九审契约（主管裁定，#401 优先）：抓取只用来判态 + 追主干，**不并远端 issue 分支** ——
// 远端领先是「多写者同抢一条分支」的信号，拒推、让人看一眼，不替人合。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../lib/runner.js';
import { assertAppendOnlyPush, restampIfHeadMoved, syncBranchForPr } from '../lib/concerto-pr-create.js';

function git(dir, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).trim();
}

function setup(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
}

/** 裸 origin + 一个已有 `main` 的种子提交。 */
function makeOrigin(root) {
  const origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', origin);
  const seed = join(root, 'seed');
  setup(seed);
  writeFileSync(join(seed, 'a.txt'), 'a\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'init');
  git(seed, 'branch', '-M', 'main');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', '-u', 'origin', 'main');
  // 裸仓默认 HEAD 可能指向 master：不摆正的话 clone 出来是空工作区，整个夹具就错在别处。
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  return origin;
}

test('#418 syncBranchForPr：远端 issue 分支领先 → 不并、不推，远端 ref 一个字节不动；基线照旧追', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-sync-branch-'));
  try {
    const origin = makeOrigin(root);
    // 副本：分支推到远端（C1）
    const wt = join(root, 'wt');
    git(root, 'clone', '-q', origin, wt);
    setup(wt);
    git(wt, 'checkout', '-q', '-b', 'issue-1');
    writeFileSync(join(wt, 'b.txt'), 'b\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'wt commit');
    git(wt, 'push', '-q', '-u', 'origin', 'issue-1');
    const localHead = git(wt, 'rev-parse', 'HEAD');

    // 另一处往同一远端分支再推一个提交（= `gh pr update-branch` 之后的远端头，C1 的子）
    const other = join(root, 'other');
    git(root, 'clone', '-q', origin, other);
    setup(other);
    git(other, 'checkout', '-q', 'issue-1');
    writeFileSync(join(other, 'c.txt'), 'c\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', 'remote advanced');
    git(other, 'push', '-q', 'origin', 'issue-1');
    const remoteHead = git(other, 'rev-parse', 'HEAD');
    assert.notEqual(remoteHead, localHead);

    // 远端 main 也前进（改的是另一个文件，不跟 b.txt 撞）：追主干那半必须照旧生效。
    const seed = join(root, 'seed');
    writeFileSync(join(seed, 'a.txt'), 'a\nadvanced\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'advance main');
    git(seed, 'push', '-q', 'origin', 'main');

    const run = (argv) => runCommand(argv, { cwd: wt, timeoutMs: 120000 });
    const sync = await syncBranchForPr({ run, base: 'main', branch: 'issue-1' });
    assert.equal(sync.ok, true, JSON.stringify(sync));
    assert.deepEqual(sync.merged, ['origin/main'], `只许追主干，不许并远端 issue 分支：${JSON.stringify(sync)}`);
    assert.ok(!sync.absent?.includes('issue-1'), '远端有这条分支，不许判成 absent');
    const ancestor = spawnSync('git', ['--no-optional-locks', '-C', wt, 'merge-base', '--is-ancestor', remoteHead, 'HEAD'], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.notEqual(ancestor.status, 0, '远端那条提交不许被并进本地（拒推契约：不替人合）');

    // 推侧闸负责拒（createPr 走的就是这条），端到端拒态由 `test/branch-append-only.test.mjs` #401-3 断言。
    const gate = await assertAppendOnlyPush({ dir: wt, branch: 'issue-1', run });
    assert.equal(gate.ok, false, JSON.stringify(gate));
    assert.equal(gate.code, 'BRANCH_NOT_FAST_FORWARD');
    assert.match(gate.reason, /git merge/);
    // 真推也不许过去：远端 ref 一个字节不动。
    const push = spawnSync('git', ['--no-optional-locks', '-C', wt, 'push', 'origin', 'issue-1'], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.notEqual(push.status, 0, '远端领先时 push 必须被拒');
    assert.equal(git(origin, 'rev-parse', 'refs/heads/issue-1'), remoteHead, '远端 ref 一个字节不动');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#393 syncBranchForPr：远端没有该分支 = absent（正常）；refspec 拼错 = FETCH_FAILED（必须冒出来）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-sync-absent-'));
  try {
    const origin = makeOrigin(root);
    const wt = join(root, 'wt');
    git(root, 'clone', '-q', origin, wt);
    setup(wt);
    const real = (argv) => runCommand(argv, { cwd: wt, timeoutMs: 120000 });

    // 首次 push 前：远端还没有 issue-9 —— 这是正常形态，不许报错、也不许当「并过了」
    const first = await syncBranchForPr({ run: real, base: 'main', branch: 'issue-9' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(first.merged, []);
    assert.deepEqual(first.absent, ['issue-9']);

    // 反证：把 refspec 换回四审那版拼错的写法（`refs/heads/origin/X`）。远端**有**这条分支却抓不下来，
    // 报的仍是同一句 `couldn't find remote ref` —— 所以「有没有」必须问 ls-remote，问 stderr 会被吞。
    git(wt, 'push', '-q', '-u', 'origin', 'HEAD:refs/heads/issue-9');
    const broken = (argv) => real(argv.map((a) => String(a)
      .replace('+refs/heads/issue-9:refs/remotes/origin/issue-9', '+refs/heads/origin/issue-9:refs/remotes/origin/issue-9')));
    const failed = await syncBranchForPr({ run: broken, base: 'main', branch: 'issue-9' });
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.code, 'FETCH_FAILED', '远端明明有这条分支，抓不下来不许当 ok:true');
    assert.match(failed.reason, /远端有这条分支/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #418 八审：`restampIfHeadMoved` 抓目标分支时目的端写成 `origin/<base>`（而不是
// `refs/remotes/origin/<base>`），git 会猜成 `refs/heads/origin/<base>` —— 在副本里造一条本地影子分支，
// 并让 `origin/<base>` 变歧义名（本地分支压过远端跟踪引用）。之后默认抓取把远端跟踪引用刷到新提交，
// 读 `origin/<base>` 仍是旧影子 → 「base 上已有 gate workflow」被判成没有 → 回退本地盖章（现象③）。
// 静态读代码看不出歧义名，只有真仓能断言，所以这里用真 origin。
test('#418 restampIfHeadMoved：抓目标分支不许造 refs/heads/origin/<base> 影子分支，且 origin/<base> 解析到远端跟踪引用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-restamp-base-'));
  try {
    const origin = makeOrigin(root);
    const wt = join(root, 'wt');
    git(root, 'clone', '-q', origin, wt);
    setup(wt);
    const stale = git(wt, 'rev-parse', 'refs/remotes/origin/main');
    // 远端 main 前进：抓下来的引用必须是新的，否则补盖仍拿旧树判「base 上没有 workflow」
    const seed = join(root, 'seed');
    writeFileSync(join(seed, 'a.txt'), 'a\nadvanced\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'advance main');
    git(seed, 'push', '-q', 'origin', 'main');
    const advanced = git(seed, 'rev-parse', 'HEAD');
    assert.notEqual(advanced, stale);

    const run = (argv) => runCommand(argv, { cwd: wt, timeoutMs: 120000 });
    // 审校不是 PASS：走完抓取就停在 NOT_GATED —— 本用例要验的正是抓取那一步。
    const res = await restampIfHeadMoved({ dir: wt, issue: { prNumber: '7', review: { verdict: 'NONE' } }, run });
    assert.equal(res.code, 'NOT_GATED', JSON.stringify(res));
    assert.equal(git(wt, 'rev-parse', 'refs/remotes/origin/main'), advanced, '远端跟踪引用要被抓新');

    const localBranches = git(wt, 'for-each-ref', '--format=%(refname)', 'refs/heads/').split('\n');
    assert.ok(!localBranches.includes('refs/heads/origin/main'),
      `抓取造出了影子本地分支：${localBranches.join(',')}`);
    assert.equal(git(wt, 'rev-parse', 'origin/main'), git(wt, 'rev-parse', 'refs/remotes/origin/main'),
      'origin/main 必须解析到远端跟踪引用，不能是歧义名指到的本地影子分支');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
