/**
 * #433：依赖单唤醒后，副本基座必须是「含前置提交」的那棵树。
 *
 * 病：依赖单在**备单**那一刻就把副本建出来（`worktreeBaseSha` 记的也是那一刻的树），唤醒后
 * `dispatch` 复用同一份副本（`reuseIfExists:true`）→ 子会话站在前置合并**之前**的代码上开工。
 * 状态说「前置已合、可以开工」，代码给的却是前置之前的树，于是把前置已实现过的东西再实现一遍。
 *
 * 六条（判据在 `lib/concerto-worktree.js` 的 `reuseBaseCheck`）：
 *   ① 备单建副本 → 前置合入主干（带一个新文件）→ 唤醒 → 派单 → 副本 HEAD 含前置提交、前置文件在副本里；
 *   ② 副本里有本单自己的提交 → 拒派 `BASE_STALE_DEP`，且那个提交**仍在**（不删人家的活）；
 *   ③ 前置 DONE 但台账没有 `mergeCommit` → 拒派 `BASE_STALE_UNVERIFIED`，回执点名字段；
 *   ④ 无依赖边的单完全不受影响：同一副本复用、不重建、git 子进程数不多跑；
 *   ⑤ **台账被清成「无依赖」也改不了判据**（审校中危，红证就是它）：唤醒 → 前置 `mergeCommit` 被抹 →
 *      改一次状态把 `wokeDeps` 作废 → 再派单，闸仍判得住（拒派，或把副本重置到含前置的树），
 *      绝不静默复用缺前置的旧副本 —— 事实存在副本自己的基座记录（`<gitdir>/concerto-base.json`）里，
 *      台账怎么写都动不了它；
 *   ⑥ 前置的提交连最新基座里都没有（远端重开 / 主干改写历史）→ 拒派 `BASE_STALE_DEP`，不白把副本挪到另一棵缺前置的树。
 *
 * 反证：把 `reuseBaseCheck` 开头改成 `return { ok:true }` → ① 必须红（副本缺前置文件）；
 * 把「有本单提交就不删」改成无条件重置 → ② 必须红（提交不见了）；
 * 把 `readWorktreeBase` 短路成 `return null`（判据只认台账）→ ⑤ 必须红（静默复用旧副本）。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../lib/runner.js';
import { dispatchIssue, prepareIssue } from '../lib/concerto-dispatch.js';
import { ensureWorktree, gitSpawnCountNow, resetGitSpawnCount } from '../lib/concerto-worktree.js';
import { runDependsWake } from '../lib/concerto-depends-wake.js';
import { loadIssues, upsertIssue } from '../lib/concerto-store.js';

process.env.CONCERTO_GIT_SPAWN_TRACE = '1';

async function git(cwd, args) {
  // gate: safe cwd 是本文件 mkdtempSync 现建的临时仓库；args 全是硬编码串
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return String(r.stdout ?? '').trim();
}

async function makeRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-433-${label}-`));
  // gate: safe dir 由上一行 mkdtempSync 现建
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m base');
  return dir;
}

function fakeExec() {
  return {
    kind: 'fake', adapter: 'fake', caps: { sandbox: true },
    list: async () => [],
    isLive: () => false,
    liveness: async () => ({ state: 'dead' }),
    start: async (spec) => ({ childId: spec.childId }),
    send: async () => {},
  };
}

function dispatch(dir, issue) {
  return dispatchIssue({
    dir, issue, prompt: '接着干', parent: { id: 'p-1' }, executor: fakeExec(), runCommand,
    trackConcertoChild: () => {},
  });
}

/** 前置单在主干上落地：写一个新文件并提交，返回那一笔提交。 */
async function landDep(dir, file = 'dep.txt') {
  writeFileSync(join(dir, file), 'DEP\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m "dep lands"');
  return git(dir, 'rev-parse HEAD');
}

test('#433 ① 唤醒后派单：副本基座含前置提交（前置新文件在副本里）', async () => {
  const dir = await makeRepo('wake');
  const issue = { id: '43301', title: 't', folders: ['lib'], dependsOn: ['1'] };
  try {
    // 备单：此刻就把副本建出来了（PARKED，等前置）。
    const prepared = await prepareIssue({ dir, issue, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    assert.equal(prepared.status, 'PARKED', '带依赖边的备单必须落 PARKED');
    const wt = prepared.worktree;

    // 前置合进主干（含一个只有前置才有的文件），再让唤醒闸放行本单。
    const depSha = await landDep(dir);
    await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
    const woke = await runDependsWake(dir);
    assert.deepEqual(woke.woken, ['43301'], `唤醒闸应放行本单：${JSON.stringify(woke)}`);

    const res = await dispatch(dir, issue);
    assert.equal(res.ok, true, JSON.stringify(res));
    // 判据：副本 HEAD 含前置提交，且前置那个文件真的在副本里。
    // gate: safe res.worktree 是本用例 mkdtempSync 现建仓库下的副本，depSha 来自 git rev-parse 输出，双引号包裹
    const anc = await runCommand(`git -C "${res.worktree}" merge-base --is-ancestor "${depSha}" HEAD`, { cwd: dir, timeoutMs: 60000 });
    assert.equal(anc.code, 0, `副本 HEAD 必须含前置提交 ${depSha}（回执：${res.baseNote ?? '无'}）`);
    assert.ok(existsSync(join(res.worktree, 'dep.txt')), '前置那个新文件必须出现在副本里');
    // 基座 sha 的读取方：回执要说出来（以前 worktreeBaseSha 只写不读）。
    assert.match(String(res.baseNote ?? ''), /重置/, `回执应说明基座已重置：${JSON.stringify(res.baseNote)}`);
  } finally {
    // 清理交给系统临时目录：失败也不挡其它用例
  }
});

test('#433 ② 副本里有本单自己的提交 → 拒派 BASE_STALE_DEP，且提交仍在', async () => {
  const dir = await makeRepo('own');
  const issue = { id: '43302', title: 't', folders: ['lib'] };
  try {
    const prepared = await prepareIssue({ dir, issue, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const wt = prepared.worktree;
    // 副本里造一笔本单自己的提交。
    writeFileSync(join(wt, 'mine.txt'), 'MINE\n');
    await git(wt, 'add -A');
    await git(wt, '-c user.name=t -c user.email=t@t commit -q -m "my own work"');
    const ownSha = await git(wt, 'rev-parse HEAD');
    // 台账：本单在等前置，前置已在主干上落地（那笔提交不在副本里）。
    const depSha = await landDep(dir);
    await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
    await upsertIssue(dir, { id: '43302', dependsOn: ['1'], status: 'READY' });

    const made = await ensureWorktree(dir, '43302', runCommand, { reuseIfExists: true });
    assert.equal(made.ok, false, '基座落后前置时不许照旧复用');
    assert.equal(made.code, 'BASE_STALE_DEP', made.reason);
    assert.match(made.reason, /#1/, '回执要点名是哪个前置');
    assert.match(made.reason, new RegExp(depSha.slice(0, 8)), '回执要点名哪个 mergeCommit 不在基座里');
    // 人家的活一个字都不许丢。
    assert.equal(await git(wt, 'rev-parse HEAD'), ownSha, '副本里的本单提交必须原样还在');
    assert.ok(existsSync(join(wt, 'mine.txt')));
  } finally {
    // 同上
  }
});

test('#433 ③ 前置 DONE 但没 mergeCommit → 拒派 BASE_STALE_UNVERIFIED', async () => {
  const dir = await makeRepo('unverified');
  const issue = { id: '43303', title: 't', folders: ['lib'] };
  try {
    const prepared = await prepareIssue({ dir, issue, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE' });
    await upsertIssue(dir, { id: '43303', dependsOn: ['1'], status: 'READY' });

    const made = await ensureWorktree(dir, '43303', runCommand, { reuseIfExists: true });
    assert.equal(made.ok, false, '判不了不许放行（fail-closed）');
    assert.equal(made.code, 'BASE_STALE_UNVERIFIED', made.reason);
    assert.match(made.reason, /mergeCommit/, '回执要点名缺的是哪个字段');
  } finally {
    // 同上
  }
});

test('#433 ④ 无依赖边的单行为不变：复用同一副本、不重建、不多跑 git', async () => {
  const dir = await makeRepo('nodeps');
  const issue = { id: '43304', title: 't', folders: ['lib'] };
  try {
    const first = await prepareIssue({ dir, issue, runCommand });
    assert.equal(first.ok, true, JSON.stringify(first));
    resetGitSpawnCount();
    const again = await ensureWorktree(dir, '43304', runCommand, { reuseIfExists: true });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.worktree, first.worktree, '必须是同一份副本（不重建）');
    assert.equal(again.branchCreated, undefined, '无依赖单不该出现「分支新建」');
    // 复用分支原有的两次盘上探针（is-inside-work-tree + 当前分支）就是全部：判据没加 git 调用。
    const spawns = gitSpawnCountNow();
    assert.ok(spawns <= 2, `无依赖单的复用不该多跑 git 子进程（本次 ${spawns} 次）`);
  } finally {
    // 同上
  }
});

test('#433 ⑤ 台账被清成「无依赖」也改不了判据：wokeDeps 作废 + 前置 mergeCommit 被抹 → 仍判得住', async () => {
  const dir = await makeRepo('wipe');
  const issue = { id: '43305', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  // 前置合进主干 → 唤醒：唤醒那一刻把「凭 #1 的哪个提交」写进副本自己的基座记录。
  const depSha = await landDep(dir);
  await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
  assert.deepEqual((await runDependsWake(dir)).woken, ['43305']);
  // 审校实测的那条路：前置被远端重开 → 行上的 `mergeCommit` 抹成 undefined；本单再改一次状态 → `wokeDeps` 作废。
  await upsertIssue(dir, { id: '1', mergeCommit: undefined });
  await upsertIssue(dir, { id: '43305', status: 'FAILED' });
  await upsertIssue(dir, { id: '43305', status: 'READY' });
  const rows = (await loadIssues(dir)).issues;
  const mine = rows.find((row) => String(row.id) === '43305');
  assert.equal(mine.wokeDeps, undefined, '状态一变 wokeDeps 就作废（台账既定口径，本用例不打算改它）');
  assert.ok(!Array.isArray(mine.dependsOn) || mine.dependsOn.length === 0, '唤醒即清边');
  assert.equal(rows.find((row) => String(row.id) === '1').mergeCommit, undefined, '前置行也被抹成 undefined');

  const res = await dispatch(dir, { ...issue, dependsOn: [] });
  // 两条合法出路：拒派，或把副本重置到含前置的树。**唯一不许的是静默复用旧副本**。
  if (res.ok) {
    assert.ok(existsSync(join(res.worktree, 'dep.txt')), `静默复用了旧基座（回执：${JSON.stringify(res)}）`);
    assert.match(String(res.baseNote ?? ''), /重置/, `重置时要说明基座：${JSON.stringify(res.baseNote)}`);
  } else {
    assert.match(String(res.code ?? ''), /^BASE_STALE_/, `拒派也只许是 BASE_STALE_*：${JSON.stringify(res)}`);
  }
  assert.equal(await git(wt, 'rev-parse --abbrev-ref HEAD'), 'issue-43305', '不许换分支、不许换路径');
});

test('#433 ⑥ 前置的提交连最新基座里都没有（远端重开 / 改写历史）→ 拒派 BASE_STALE_DEP', async () => {
  const dir = await makeRepo('gone');
  const issue = { id: '43306', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  const baseSha = await git(dir, 'rev-parse HEAD');
  const depSha = await landDep(dir);
  await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
  assert.deepEqual((await runDependsWake(dir)).woken, ['43306']);
  // 主干退回前置之前 = 「那笔工作已经不在主干上了」，台账里的 mergeCommit 也抹掉。
  await git(dir, `reset --hard ${baseSha}`);
  await upsertIssue(dir, { id: '1', mergeCommit: undefined });

  const made = await ensureWorktree(dir, '43306', runCommand, { reuseIfExists: true });
  assert.equal(made.ok, false, '重置也补不齐前置时不许放行');
  assert.equal(made.code, 'BASE_STALE_DEP', made.reason);
  assert.match(made.reason, /重置也补不齐/, `回执要说清重置为什么没用：${made.reason}`);
  assert.equal(await git(wt, 'rev-parse HEAD'), baseSha, '不许白挪副本');
});
