// #308：resolveBase 在没有本地 main/master 时回退到 origin/main、origin/master。
// GitHub Actions PR 检出只有 detached merge ref，以前会返回 null 让判据闸 UNKNOWN。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
