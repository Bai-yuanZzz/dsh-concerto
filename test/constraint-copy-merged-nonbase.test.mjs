// #422：`copy-merged-nonbase-branch` 判据 —— 副本里混进兄弟 issue 分支必撞 squash 冲突。
// 夹具走真 git（真仓 + 真 merge commit）：同进程序内的假数据只证明判据模块还活着，证不了历史形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkDiff } from '../lib/constraint-engine.js';
import { BUILTIN } from '../lib/constraint-defs.js';

const ID = 'copy-merged-nonbase-branch';

function git(dir, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function newRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-copy-merge-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  commit(dir, 'init', 'init.txt');
  return dir;
}

function commit(dir, message, file) {
  writeFileSync(join(dir, file), `${message}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
}

function run(dir) {
  return checkDiff(dir, { constraints: BUILTIN });
}

test('#422 ① 副本并了兄弟 issue 分支 → FAIL（第二父不在主干上）', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-a');
    commit(dir, 'a', 'a.txt');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-a', 'issue-a');

    const res = run(dir);
    assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
    const hit = res.hits.find((h) => h.id === ID);
    assert.ok(hit, `应命中 ${ID}：${JSON.stringify(res.hits)}`);
    assert.equal(hit.level, 'FAIL');
    assert.match(hit.evidence, /merge/, '证据里要有 merge sha');
    assert.match(hit.evidence, /主干/, '证据里要说清不在主干上');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#422 ② 副本并 origin/main → PASS（第二父就是主干 tip）', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'c', 'c.txt');
    const mainSha = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'update-ref', 'refs/remotes/origin/main', mainSha);
    git(dir, 'checkout', '-q', 'issue-b');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge origin/main', 'origin/main');

    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#422 ③ 副本没有 merge commit → PASS', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    commit(dir, 'b2', 'b2.txt');
    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#422 ④ 并过 origin/main 之后又并兄弟单 → 仍 FAIL（追主干不洗白兄弟分支）', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-a');
    commit(dir, 'a', 'a.txt');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    const mainSha = git(dir, 'rev-parse', 'main');
    git(dir, 'update-ref', 'refs/remotes/origin/main', mainSha);
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge origin/main', 'origin/main');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-a', 'issue-a');

    const res = run(dir);
    assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
    assert.equal(res.hits.filter((h) => h.id === ID).length, 1, '只报兄弟分支那一处，主干那次不算');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑤：副本零自有提交、上来就 `git merge --no-ff issue-<兄弟单>`。旧实现见「HEAD 是 merge 且第一父在主干上」
// 就当它是 CI 套在分支外面的合成 merge，改判 HEAD^2 —— 这一形状正好被跳过（#427 漏判的真形状）。
test('#427 ⑤ 副本零自有提交、直接并兄弟单 → FAIL（旧实现漏判的形状）', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-a');
    commit(dir, 'a', 'a.txt');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'issue-b'); // 分支头就是主干 tip，自己一笔提交都没有
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-a', 'issue-a');

    const res = run(dir);
    assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
    const hits = res.hits.filter((h) => h.id === ID);
    assert.equal(hits.length, 1, JSON.stringify(res.hits));
    assert.match(hits[0].evidence, /比对的是主干 main/, '证据要点名比对的是哪个主干 ref');
    assert.match(hits[0].evidence, /「a」/, '证据要点名被并进来的那笔提交');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑥：本地合并模式下 `main` 领先 `origin/main` 是常态（squash 只在远端发生）。
// 旧实现远程优先，拿旧的那份 origin/main 当主干 tip，会把「副本追本地主干」误报成并兄弟单。
test('#427 ⑥ 本地 main 领先 origin/main、副本 merge 本地 main → PASS', () => {
  const dir = newRepo();
  try {
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); // origin/main 停在 init
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt');
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'c', 'c.txt'); // 只在本地主干上
    git(dir, 'checkout', '-q', 'issue-b');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge main', 'main');

    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑦：同一分支的两个 ref 各有独占提交（远端被重写 / 本地 rebase 过）时判不出主干 tip ——
// 真有 merge 要判时宁可整轮 UNKNOWN（合并闸按 CONSTRAINT_UNVERIFIED 拒），也不随手挑一个继续判。
test('#427 ⑦ origin/main 与 main 已分叉、副本里有兄弟 merge → UNKNOWN（判不了 ≠ 通过）', () => {
  const dir = newRepo();
  try {
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'remote-side');
    commit(dir, 'r', 'r.txt');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); // 远端侧前进了
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'c', 'c.txt'); // 本地侧也前进了：两边分叉
    git(dir, 'checkout', '-q', '-b', 'issue-a');
    commit(dir, 'a', 'a.txt');
    git(dir, 'checkout', '-q', '-b', 'issue-b', 'main');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-a', 'issue-a');

    const res = run(dir);
    assert.equal(res.verdict, 'UNKNOWN', JSON.stringify(res));
    assert.match(String(res.reason ?? ''), /已分叉/, JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #427 ⑧：同样的主干 ref 分叉，但副本零 merge commit —— 这条判据无事可判。
// 旧顺序（先解析主干 tip 再取区间）把它也判成 UNKNOWN，于是一处 ref 分叉冻结全部单的合并（#426 审校中危）。
test('#427 ⑧ origin/main 与 main 已分叉、副本零 merge → PASS（无事可判就放行）', () => {
  const dir = newRepo();
  try {
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'remote-side');
    commit(dir, 'r', 'r.txt');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'c', 'c.txt');
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'b', 'b.txt'); // 只有自己一笔提交，没有 merge commit

    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
