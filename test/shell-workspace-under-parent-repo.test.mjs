/**
 * #134：空壳判定只看盘，不问 git。
 *
 * 副本路径 `.Concerto/worktrees/issue-<id>` 在主仓目录内部。副本被清空（且 git 登记被 prune）
 * 后，在这个路径里跑 git 会向上找到主仓：`ls-files` / `rev-parse` 回答的是主仓，不是这棵副本。
 * 于是「副本是不是空壳」被主仓的受控文件带偏，掉进后面的闸 → MODULE_NOT_FOUND → 假 TEST_FAILED。
 * 本文件把「真仓内部的残留目录」与「有文件的目录」两种现场钉住。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { isShellWorkspace } from '../lib/concerto-gates-merge.js';

async function makeRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-shell-under-repo-${tag}-`));
  // gate: safe dir 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码的固定串
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await runCommand('git add -A', { cwd: dir, timeoutMs: 60000 });
  const commit = await runCommand('git -c user.name=t -c user.email=t@t commit -q -m base', { cwd: dir, timeoutMs: 60000 });
  assert.equal(commit.code, 0, `commit 失败：${commit.stderr}`);
  // 模拟副本路径：主仓内部、未登记为 worktree
  const shell = join(dir, '.Concerto', 'worktrees', 'issue-x');
  mkdirSync(shell, { recursive: true });
  return { dir, shell };
}

test('真仓内部的空目录（副本被清空且未登记）→ 空壳；放过一个文件就不是', async () => {
  const { dir, shell } = await makeRepo('empty');
  try {
    // 前提：在这个残留目录里跑 git，回答的是主仓（这正是 #134 判错的来源）
    // gate: safe dir 是 mkdtempSync 现建的临时目录
    const ls = await runCommand('git ls-files', { cwd: shell, timeoutMs: 30000 });
    assert.equal(ls.code, 0);
    const top = await runCommand('git rev-parse --show-toplevel', { cwd: shell, timeoutMs: 30000 });
    assert.equal(top.code, 0);
    const norm = (p) => String(p).trim().replace(/\//g, '\\').toLowerCase();
    assert.notEqual(norm(top.stdout), norm(shell), '前提：git 会向上找到主仓，回答的不是这棵副本');

    assert.equal(isShellWorkspace(shell), true, '空目录应判空壳，不管 git 怎么说');

    writeFileSync(join(shell, 'stray.txt'), 'leftover\n');
    assert.equal(isShellWorkspace(shell), false, '有一个文件就不是空壳（哪怕 git 认为它在主仓里）');

    rmSync(join(shell, 'stray.txt'), { force: true });
    assert.equal(isShellWorkspace(shell), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('清空后只剩空子目录骨架 → 仍是空壳（Windows 占用下顶目录/子目录删不掉）', async () => {
  const { dir, shell } = await makeRepo('skeleton');
  try {
    mkdirSync(join(shell, 'lib', 'nested'), { recursive: true });
    mkdirSync(join(shell, '.Concerto', 'memory'), { recursive: true });
    assert.equal(isShellWorkspace(shell), true, '整棵树没有文件 = 空壳');

    writeFileSync(join(shell, 'lib', 'nested', 'left.js'), 'x\n');
    assert.equal(isShellWorkspace(shell), false, '深层残留文件也算内容');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});