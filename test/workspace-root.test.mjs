/**
 * #329：工作区根上溯边界（lettersRoot / resolveMemoryRootDir 同源 `findWorkspaceRoot`）。
 * 全部受控夹具：用 `{ rootDir }` 把临时目录模拟成盘根，不依赖真机 C:\ 状态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { lettersRoot } from '../lib/letter-mailbox.js';
import { resolveMemoryRootDir } from '../lib/concerto-memory-events.js';

function inTemp(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('lettersRoot：仓外祖先 .Concerto 被内层 .git（目录/文件）截断；副本正则仍归一', () => {
  inTemp('cs-root-git-', (outer) => {
    mkdirSync(join(outer, '.Concerto'), { recursive: true });
    const repo = join(outer, 'repo');
    const sub = join(repo, 'tmp', 'work');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(sub, { recursive: true });
    assert.equal(resolve(lettersRoot(sub)), resolve(repo), '临时子树停在仓根，不越过到仓外 .Concerto');
    assert.equal(resolve(lettersRoot(repo)), resolve(repo));
    // .git 文件（worktree 形态）同样截断上溯
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    writeFileSync(join(repo, '.git'), 'gitdir: ../main/.git/worktrees/x\n');
    assert.equal(resolve(lettersRoot(sub)), resolve(repo), '.git 文件也是边界');
    // 副本路径仍按 .Concerto/worktrees/<id> 正则归一到主仓根
    const wtPath = join(outer, '.Concerto', 'worktrees', 'issue-9', 'src');
    mkdirSync(wtPath, { recursive: true });
    assert.equal(resolve(lettersRoot(wtPath)), resolve(outer));
  });
});

test('lettersRoot：受控盘根 .Concerto 不吞临时子树；传盘根自身仍返回它', () => {
  inTemp('cs-root-drive-', (drive) => {
    mkdirSync(join(drive, '.Concerto'), { recursive: true });
    const sub = join(drive, 'tmp', 'work');
    mkdirSync(sub, { recursive: true });
    // 旧实现上红：一路走到受控盘根，命中 .Concerto 返回 drive
    assert.equal(resolve(lettersRoot(sub, { rootDir: drive })), resolve(sub));
    assert.equal(resolve(lettersRoot(drive, { rootDir: drive })), resolve(drive));
  });
  inTemp('cs-root-plain-', (plain) => {
    const sub = join(plain, 'tmp', 'work');
    mkdirSync(sub, { recursive: true });
    // 无边界时返回入参
    assert.equal(resolve(lettersRoot(sub, { rootDir: plain })), resolve(sub));
  });
});

test('resolveMemoryRootDir：祖先 .Concerto 被内层 .git 截断；仓根/子目录归一到 .Concerto 根', () => {
  inTemp('cs-memroot-git-', (outer) => {
    mkdirSync(join(outer, '.Concerto'), { recursive: true });
    const repo = join(outer, 'repo');
    const sub = join(repo, 'src', 'deep');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(sub, { recursive: true });
    // 旧实现上红：穿过仓根捡到 outer/.Concerto
    assert.equal(resolve(resolveMemoryRootDir(sub)), resolve(repo));
    assert.equal(resolve(resolveMemoryRootDir(repo)), resolve(repo));
    // .git 文件同样截断
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    writeFileSync(join(repo, '.git'), 'gitdir: ../main/.git/worktrees/x\n');
    assert.equal(resolve(resolveMemoryRootDir(sub)), resolve(repo));
    // 仓根本身带 .Concerto 时：根与子目录都归一到它
    mkdirSync(join(repo, '.Concerto'), { recursive: true });
    assert.equal(resolve(resolveMemoryRootDir(sub)), resolve(repo));
    assert.equal(resolve(resolveMemoryRootDir(repo)), resolve(repo));
  });
});

test('resolveMemoryRootDir：受控盘根 .Concerto 不吞临时子树；找不到/坏入参返回入参', () => {
  inTemp('cs-memroot-drive-', (drive) => {
    mkdirSync(join(drive, '.Concerto'), { recursive: true });
    const sub = join(drive, 'tmp', 'work');
    mkdirSync(sub, { recursive: true });
    // 旧实现上红：受控盘根的 .Concerto 吞并任意临时子树
    assert.equal(resolve(resolveMemoryRootDir(sub, { rootDir: drive })), resolve(sub));
    assert.equal(resolve(resolveMemoryRootDir(drive, { rootDir: drive })), resolve(drive));
    assert.equal(resolveMemoryRootDir(null), null, '异常入参原样返回');
  });
});
