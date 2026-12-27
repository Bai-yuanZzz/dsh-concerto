/**
 * #220：副本目录被拆掉时 dispatch 必须重建，而不是起一个 cwd 指向不存在目录的死会话；
 * 启动失败的清理只拆目录、分支必留（删了分支就连自愈的依据都没了）。
 *
 * 四条：
 *   ① 目录被拆、分支还在 → 复用前先问盘 → 重建 + 回执 COPY_REBUILT + 台账指向新副本 + 分支仍只一条；
 *   ② 目录与分支都被删、台账无「干过活」痕迹 → 从 base 重建（不是死会话）+ COPY_REBUILT；
 *   ③ spawn 必失败（执行器没带回 id = 会话确实没建出来）→ SPAWN_FAILED：目录拆掉、分支保留、台账指针置空；
 *   ④ 副本目录存在但挂在别的分支上 → 仍判不可用（只判 existsSync 的实现会在这里红）。
 *
 * 反证（人工逐条贴输出，见 docs/issue-220-copy-rebuild.md）：把 ① 的盘上校验注掉 → ① 必须红；
 * 把「失败清理只拆目录」改回「连分支删」→ ③ 必须红。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../lib/runner.js';
import { dispatchIssue, prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild } from '../lib/session-roles.js';
import { realpathNative } from '../lib/path-canonical.js';

async function git(cwd, args) {
  // gate: safe cwd 是 mkdtempSync 现建的临时仓库；args 全是本文件硬编码串
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return r;
}

async function makeRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-220-${label}-`));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m base');
  return dir;
}

/** 台账 + 身份标记摆成「这单已经派过一个实现者」：备单建出副本（分支 issue-<id> 也就有了）。 */
async function seed(dir, id, childId) {
  const prepared = await prepareIssue({ dir, issue: { id, title: 't', folders: ['lib'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  markChild(childId, { role: 'worker', parentId: 'p-1', label: `issue:${id}`, issue: id, repo: dir });
  await upsertIssue(dir, { id, title: 't', folders: ['lib'], status: 'RUNNING', childId, role: 'worker', worktree: prepared.worktree });
  return prepared.worktree;
}

function fakeExec(verdict) {
  const calls = { send: 0, start: 0 };
  const ex = {
    kind: 'fake', adapter: 'fake', caps: { sandbox: true },
    list: async () => [],
    isLive: () => false,
    liveness: async () => verdict,
    start: async (spec) => { calls.start += 1; return { childId: spec.childId }; },
    send: async () => { calls.send += 1; },
  };
  return { ex, calls };
}

function dispatch(dir, id, ex) {
  return dispatchIssue({
    dir, issue: { id, title: 't', folders: ['lib'] }, prompt: '接着干',
    parent: { id: 'p-1' }, executor: ex, runCommand, trackConcertoChild: () => {},
  });
}

test('#220 ① 目录被拆、分支还在 → 重建副本，回执 COPY_REBUILT', async () => {
  const dir = await makeRepo('rebuild');
  const id = '22001';
  try {
    const wt = await seed(dir, id, 'cs-220-a1');
    assert.ok(existsSync(join(wt, '.git')), '前置：备单已建出副本');
    // 现场：副本目录被拆掉，分支保留（#219 的形态之一）
    await git(dir, `worktree remove --force "${wt}"`);
    assert.equal(existsSync(wt), false, '前置：目录确实没了');

    const { ex } = fakeExec('alive');
    const r = await dispatch(dir, id, ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.mode, 'reuse', '老会话还活着，仍走复用');
    assert.equal(r.copyCode, 'COPY_REBUILT', `回执必须带原因码：${JSON.stringify(r)}`);
    assert.ok(existsSync(join(wt, '.git')), '盘上副本已重建（子会话的 cwd 必须真的存在）');
    const row = await getIssue(dir, id);
    assert.equal(row.worktree, wt, '台账副本指针指向重建出来的那份');
    const branches = (await git(dir, `branch --list "issue-${id}"`)).stdout.trim();
    assert.equal(branches.split('\n').filter(Boolean).length, 1, `分支仍只一条：${branches}`);
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#220 ② 目录与分支都被删且无痕迹 → 从 base 重建（不静静起死会话）', async () => {
  const dir = await makeRepo('gone');
  const id = '22002';
  try {
    const wt = await seed(dir, id, 'cs-220-a2');
    await git(dir, `worktree remove --force "${wt}"`);
    await git(dir, `branch -D "issue-${id}"`);
    // 台账里没有任何「干过活」的痕迹（无 progress/report/review/audit）：不触发 #88 的拒建闸
    const before = await getIssue(dir, id);
    assert.equal((before.progress ?? []).length, 0);

    const { ex } = fakeExec('alive');
    const r = await dispatch(dir, id, ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.copyCode, 'COPY_REBUILT', `回执必须带原因码：${JSON.stringify(r)}`);
    assert.ok(existsSync(join(wt, '.git')), '副本重建出来了');
    const base = (await git(dir, 'rev-parse main')).stdout.trim();
    const head = (await git(wt, 'rev-parse HEAD')).stdout.trim();
    assert.equal(head, base, '新副本从 base 起（没有凭空接上一段旧历史）');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#220 ③ spawn 必失败（会话没建出来）→ 目录拆掉、分支保留、台账指针置空', async () => {
  const dir = await makeRepo('spawn');
  const id = '22003';
  try {
    await upsertIssue(dir, { id, title: 't', folders: ['lib'], status: 'READY' });
    clearMarks();
    // 执行器没在异常上带 childId ⇒ 会话确实没建出来（#182 的回滚分支）
    const subagents = () => ({
      listDescendants: async () => [],
      startActivation: async () => { throw new Error('spawn boom'); },
      sendMessage: async () => ({ ok: true }),
    });
    const r = await dispatchIssue({
      dir, issue: { id, title: 't', folders: ['lib'] }, prompt: '实现',
      parent: { id: 'p-22003' }, subagents: subagents(), agents: {}, runCommand,
      trackConcertoChild: () => {},
    });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'START_FAILED', '既有失败码不动（#154 的对外契约）');
    assert.equal(r.copyCode, 'SPAWN_FAILED', `回执要能分出「副本缺」还是「spawn 死」：${JSON.stringify(r)}`);
    assert.equal(r.rolledBack, true, '会话没建出来');
    const wt = join(dir, '.Concerto', 'worktrees', `issue-${id}`);
    assert.equal(existsSync(wt), false, '启动失败的副本目录已拆掉');
    const branches = (await git(dir, `branch --list "issue-${id}"`)).stdout.trim();
    assert.ok(branches.split('\n').some((l) => l.trim() === `issue-${id}`), '分支必须保留（下次重建的依据）');
    const row = await getIssue(dir, id);
    assert.equal(row.worktree, '', '台账副本指针置空（否则下一次复用会拿着不存在的路径起死会话）');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#220 ④ 副本目录在、但挂在别的分支上 → 仍判不可用并重建', async () => {
  const dir = await makeRepo('wrongbranch');
  const id = '22004';
  const other = '22005';
  try {
    await seed(dir, other, 'cs-220-o1'); // 另一条单的活副本
    const otherWt = join(dir, '.Concerto', 'worktrees', `issue-${other}`);
    // 把这单的台账指到别人的副本上（帧外手改台账的形态）
    markChild('cs-220-a4', { role: 'worker', parentId: 'p-1', label: `issue:${id}`, issue: id, repo: dir });
    await upsertIssue(dir, {
      id, title: 't', folders: ['lib'], status: 'RUNNING',
      childId: 'cs-220-a4', role: 'worker', worktree: otherWt,
    });

    const { ex } = fakeExec('alive');
    const r = await dispatch(dir, id, ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.copyCode, 'COPY_REBUILT', `挂在别的分支上的副本不算可用：${JSON.stringify(r)}`);
    const own = join(dir, '.Concerto', 'worktrees', `issue-${id}`);
    assert.equal(realpathNative(r.worktree), realpathNative(own), '重建回本单自己的路径');
    assert.ok(existsSync(join(own, '.git')));
    const row = await getIssue(dir, id);
    assert.equal(realpathNative(row.worktree), realpathNative(own), '台账指针已改回本单副本');
    assert.ok(existsSync(otherWt), '别人的副本一动不动');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});
