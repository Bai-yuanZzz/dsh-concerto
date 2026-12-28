// #393 四审高危回归：`syncBranchForPr` 的 refspec 拼错（`refs/remotes/origin/X` → `refs/heads/origin/X`）
// 时两次 fetch 全 `fatal: couldn't find remote ref`，又被 catch 吞成 `ok:true, merged:[]` —— 静态读代码
// 一切正常，只有真 remote 才暴露。这里全部用真 git 仓 + 真 origin（本地裸仓），不走命令替身。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../lib/runner.js';
import { syncBranchForPr } from '../lib/concerto-pr-create.js';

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

test('#393 syncBranchForPr：真 origin 上追远端头，push 不再 non-fast-forward', async () => {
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

    const run = (argv) => runCommand(argv, { cwd: wt, timeoutMs: 120000 });
    const sync = await syncBranchForPr({ run, base: 'main', branch: 'issue-1' });
    assert.equal(sync.ok, true, JSON.stringify(sync));
    assert.deepEqual(sync.merged, ['origin/issue-1'], `必须真的并了远端头：${JSON.stringify(sync)}`);
    assert.ok(!sync.absent?.includes('issue-1'), '远端有这条分支，不许判成 absent');
    assert.equal(git(wt, 'rev-parse', 'HEAD'), remoteHead, '快进之后本地头就是远端头');
    // 真正要消的形态：push 不再被拒（旧 refspec 拼错时这里 exit 1 / fetch first）
    const push = spawnSync('git', ['--no-optional-locks', '-C', wt, 'push', 'origin', 'issue-1'], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(push.status, 0, `push 被拒：${push.stderr || push.stdout}`);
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
