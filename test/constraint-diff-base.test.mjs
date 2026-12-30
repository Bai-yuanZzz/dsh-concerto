// #308：resolveBase 在没有本地 main/master 时回退到 origin/main、origin/master。
// GitHub Actions PR 检出只有 detached merge ref，以前会返回 null 让判据闸 UNKNOWN。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { collectDiff, resolveBase } from '../lib/constraint-diff.js';

function git(dir, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

test('#308：只有 origin/main 时 resolveBase 回退到该远程跟踪分支', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-constraint-diff-base-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@example.invalid');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'init');
    const mainSha = git(dir, 'rev-parse', 'HEAD');

    git(dir, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'feature');

    git(dir, 'update-ref', 'refs/remotes/origin/main', mainSha);
    git(dir, 'branch', '-D', 'main');
    assert.equal(resolveBase(dir), mainSha, '本地 main 缺失时应回退到 origin/main');

    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    assert.equal(resolveBase(dir), null, '连 origin/main 也没有时必须返回 null，不退回 HEAD');
    assert.match(collectDiff(dir).error, /origin\/main\/origin\/master/, '报错文案要列出全部候选基线');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #432：基线不再「按名字顺序取第一个存在的」，改为取最新的那条主干 tip。
// 现场：prMode 下本地 main 不随 GitHub 合并前进，落后 origin/main 时，
// merge-base(main, HEAD) 会把副本里 merge 进来的、主干早已合过的别的单改动算成本单 diff
// → 受保护核心假命中 → 每单都逼人 approve。
function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-constraint-diff-tip-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'lib'), { recursive: true });
  return dir;
}

function commit(dir, file, body, message) {
  writeFileSync(join(dir, file), body);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

test('#432 ①：本地 main 落后 origin/main（prMode 现场）→ 基线取 origin/main 的 tip', () => {
  const dir = makeRepo();
  try {
    const aSha = commit(dir, 'lib/tools-op.js', 'v1\n', 'A');
    git(dir, 'update-ref', 'refs/remotes/origin/main', aSha);
    git(dir, 'checkout', '-q', '-b', 'copy');
    git(dir, 'checkout', '-q', 'main');
    const bSha = commit(dir, 'lib/tools-op.js', 'v2\n', 'B：主干已合的别的单（#426/#429）');
    git(dir, 'update-ref', 'refs/remotes/origin/main', bSha);
    git(dir, 'reset', '-q', '--hard', aSha); // 本地 main 不随远端合并前进（prMode 现场）
    git(dir, 'checkout', '-q', 'copy');
    git(dir, 'merge', '-q', '--no-ff', '-m', 'merge origin/main', 'origin/main');
    commit(dir, 'lib/other.js', 'x\n', '本单改动');

    assert.equal(git(dir, 'rev-parse', 'main'), aSha, '夹具：本地 main 落后 origin/main');
    assert.equal(resolveBase(dir), bSha, '基线必须是最新主干 tip（origin/main），不是落后的本地 main');
    const paths = collectDiff(dir).files.map((f) => f.path);
    assert.deepEqual(paths, ['lib/other.js'], '本单 diff 只该有本单改的文件，兄弟单的改动不许混进来');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#432 ②：本地 main 比 origin/main 新（本地合并未推）→ 基线取本地 tip', () => {
  const dir = makeRepo();
  try {
    const aSha = commit(dir, 'lib/base.js', 'a\n', 'A');
    git(dir, 'update-ref', 'refs/remotes/origin/main', aSha);
    git(dir, 'checkout', '-q', '-b', 'copy');
    git(dir, 'checkout', '-q', 'main');
    const bSha = commit(dir, 'lib/local.js', 'b\n', 'B：本地合并，未推远端');
    git(dir, 'checkout', '-q', 'copy');
    git(dir, 'merge', '-q', '--ff-only', 'main');
    commit(dir, 'lib/other.js', 'x\n', '本单改动');

    assert.equal(resolveBase(dir), bSha, '本地领先时基线取本地 main tip，不是落后的 origin/main');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#432 ③：两个 tip 互不祖先（真分叉）→ 保持原顺序取第一个，不抛错', () => {
  const dir = makeRepo();
  try {
    const aSha = commit(dir, 'lib/base.js', 'a\n', 'A');
    git(dir, 'update-ref', 'refs/remotes/origin/main', aSha);
    const mSha = commit(dir, 'lib/m.js', 'm\n', 'M1：本地 main');
    git(dir, 'checkout', '-q', '-b', 'other', aSha);
    const oSha = commit(dir, 'lib/o.js', 'o\n', 'O1：origin/main 另一条');
    git(dir, 'update-ref', 'refs/remotes/origin/main', oSha);
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'copy');
    commit(dir, 'lib/other.js', 'x\n', '本单改动');

    assert.equal(resolveBase(dir), mSha, '真分叉时保守回退原顺序第一个（main）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#432 ④：只有一个主干分支 → 就是它', () => {
  const dir = makeRepo();
  try {
    const aSha = commit(dir, 'lib/base.js', 'a\n', 'A');
    git(dir, 'checkout', '-q', '-b', 'copy');
    commit(dir, 'lib/other.js', 'x\n', '本单改动');
    assert.equal(resolveBase(dir), aSha);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
