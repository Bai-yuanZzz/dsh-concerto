/**
 * #329：lettersRoot 的 `.git`/`.Concerto` 边界 + resolveMemoryRootDir 的 `.Concerto` 上溯
 * （记忆根不以 `.git` 截断：副本/多仓子仓仍归一到主工作区）。
 * 全部受控夹具：用 `{ rootDir }` 把临时目录模拟成盘根，不依赖真机 C:\ 状态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { lettersRoot } from '../lib/letter-mailbox.js';
import { resolveMemoryRootDir } from '../lib/concerto-memory-events.js';
import { findWorkspaceRoot } from '../lib/concerto-workspace.js';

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
  // F2：盘根自身是真实 git 仓（非空 .git）时仍返回该根
  inTemp('cs-root-drive-git-', (drive) => {
    mkdirSync(join(drive, '.git'), { recursive: true });
    writeFileSync(join(drive, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    mkdirSync(join(drive, '.Concerto'), { recursive: true });
    const sub = join(drive, 'tmp', 'work');
    mkdirSync(sub, { recursive: true });
    assert.equal(resolve(lettersRoot(sub, { rootDir: drive })), resolve(drive));
  });
  // 盘根的空 .git 遗留目录（如真机 C:\.git）不算边界，临时子树不被吞
  inTemp('cs-root-drive-empty-git-', (drive) => {
    mkdirSync(join(drive, '.git'), { recursive: true });
    const sub = join(drive, 'tmp', 'work');
    mkdirSync(sub, { recursive: true });
    assert.equal(resolve(lettersRoot(sub, { rootDir: drive })), resolve(sub));
  });
  // 盘根的 .git 是文件（worktree 形态）同样算真实仓
  inTemp('cs-root-drive-gitfile-', (drive) => {
    writeFileSync(join(drive, '.git'), 'gitdir: ../main/.git/worktrees/x\n');
    const sub = join(drive, 'tmp', 'work');
    mkdirSync(sub, { recursive: true });
    assert.equal(resolve(lettersRoot(sub, { rootDir: drive })), resolve(drive));
  });
  // 盘根 .git 的 stat/readdir 抛错：按非边界处理，不抛给调用方
  inTemp('cs-root-drive-git-error-', (drive) => {
    mkdirSync(join(drive, '.git'), { recursive: true });
    writeFileSync(join(drive, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const sub = join(drive, 'tmp', 'work');
    mkdirSync(sub, { recursive: true });
    const boom = () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };
    assert.equal(findWorkspaceRoot(sub, { rootDir: drive, statSync: boom }), null, 'stat 失败按非边界');
    assert.equal(findWorkspaceRoot(sub, { rootDir: drive, readdirSync: boom }), null, 'readdir 失败按非边界');
    assert.equal(resolve(lettersRoot(sub, { rootDir: drive, statSync: boom })), resolve(sub), 'lettersRoot 不抛');
  });
});

test('resolveMemoryRootDir：副本路径与多仓子仓归一到主工作区 .Concerto；仓根/子目录仍归一', () => {
  inTemp('cs-memroot-ws-', (ws) => {
    mkdirSync(join(ws, '.Concerto'), { recursive: true });
    // 多仓子仓：带 .git 目录也不截断，归一到工作区共享的 .Concerto
    const repo = join(ws, 'repoA');
    const sub = join(repo, 'src', 'deep');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(sub, { recursive: true });
    // 0936136 上红：.git 截断在子仓根
    assert.equal(resolve(resolveMemoryRootDir(sub)), resolve(ws));
    assert.equal(resolve(resolveMemoryRootDir(repo)), resolve(ws));
    // 副本路径（.git 文件）归一到主仓 .Concerto
    const wt = join(ws, '.Concerto', 'worktrees', 'issue-1');
    const wtSub = join(wt, 'lib');
    mkdirSync(wtSub, { recursive: true });
    writeFileSync(join(wt, '.git'), 'gitdir: ../../.git/worktrees/issue-1\n');
    assert.equal(resolve(resolveMemoryRootDir(wtSub)), resolve(ws));
    assert.equal(resolve(resolveMemoryRootDir(wt)), resolve(ws));
    // 仓根自带 .Concerto 时：根与子目录都归一到它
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

test('#388 临时沙箱边界：沙箱之上的 .Concerto 不吞沙箱子树（win32 的 TEMP 就挂在用户目录里）', () => {
  inTemp('cs-memroot-sandbox-', (home) => {
    // home 模拟用户目录：它下面的 .Concerto 是**真实用户库**，不是某个临时目录的工作区
    mkdirSync(join(home, '.Concerto', 'memory'), { recursive: true });
    // sandbox 模拟 TEMP：win32 上 `C:\Users\<u>\AppData\Local\Temp` 正是 HOME 的子孙
    const sandbox = join(home, 'AppData', 'Local', 'Temp');
    const loose = join(sandbox, 'cs-demo-loose', 'sub');
    const ws = join(sandbox, 'cs-ws');
    mkdirSync(loose, { recursive: true });
    mkdirSync(join(ws, '.Concerto'), { recursive: true });
    mkdirSync(join(ws, 'sub'), { recursive: true });

    // ① 沙箱内没有自己 .Concerto 的目录：不许上溯到沙箱之外（旧实现返回 home → demo 写进真实用户库）
    assert.equal(resolve(resolveMemoryRootDir(loose, { tempRoot: sandbox })), resolve(loose));
    // ② 沙箱**之内**的真工作区仍照旧归一（边界只挡沙箱之上，不挡沙箱之内）
    assert.equal(resolve(resolveMemoryRootDir(join(ws, 'sub'), { tempRoot: sandbox })), resolve(ws));
    // ③ 不传 tempRoot 时也生效：真 os.tmpdir() 下的 mkdtemp 必须留在 tmpdir 里
    const real = mkdtempSync(join(tmpdir(), 'cs-memroot-real-'));
    try {
      const out = resolve(resolveMemoryRootDir(real));
      assert.equal(out, resolve(real), `临时根逃出了沙箱：${out}（本机 ${join(process.env.HOME ?? '', '.Concerto')} 会被当成工作区）`);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });
});
