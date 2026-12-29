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

// ⑬⑭：CI 上的 HEAD 不是副本分支头，是 GitHub 套在分支外面造的 PR 合成 merge
// （parent1 = 主干 tip、parent2 = 分支头）。判据必须判分支自己的历史，不能把外层那层 merge 当历史。
test('#422 ⑬ PR 合成 merge 套在分支外（parent1 = 主干 tip）→ PASS（CI 形状不许误判）', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-b');
    commit(dir, 'f1', 'f1.txt');
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'b2', 'b2.txt');
    // 主干停在 b2 不动，检出 b2 造合成 merge：分支头永远不是主干祖先（正是每次 PR CI 的形状）
    git(dir, 'checkout', '-q', '--detach', 'main');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'Merge pull request #113 from o/issue-b', 'issue-b');

    const res = run(dir);
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
    assert.equal(res.hits.filter((h) => h.id === ID).length, 0, JSON.stringify(res.hits));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#422 ⑭ 合成 merge 套着的分支历史里混了兄弟 merge → 仍 FAIL，且只指兄弟那条', () => {
  const dir = newRepo();
  try {
    git(dir, 'checkout', '-q', '-b', 'issue-x');
    commit(dir, 'x', 'x.txt');
    git(dir, 'checkout', '-q', '-b', 'issue-b', 'main');
    commit(dir, 'f1', 'f1.txt');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'merge issue-x', 'issue-x');
    const sibling = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'b2', 'b2.txt');
    git(dir, 'checkout', '-q', '--detach', 'main');
    git(dir, 'merge', '--no-ff', '-q', '-m', 'Merge pull request #113 from o/issue-b', 'issue-b');
    const wrapper = git(dir, 'rev-parse', 'HEAD');

    const res = run(dir);
    assert.equal(res.verdict, 'FAIL', JSON.stringify(res));
    const hits = res.hits.filter((h) => h.id === ID);
    assert.equal(hits.length, 1, `只报兄弟那一处，合成 merge 那次不算：${JSON.stringify(res.hits)}`);
    assert.ok(hits[0].evidence.includes(sibling.slice(0, 12)), hits[0].evidence);
    assert.ok(!hits[0].evidence.includes(wrapper.slice(0, 12)), `证据不许指合成 merge：${hits[0].evidence}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
