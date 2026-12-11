import './helpers/coordinate-home.mjs';
// #240：启动收敛以前把 `mutateLedger` 的**所有**异常一起吞掉。
// 台账根闸（#166 的 LEDGER_NOT_AT_ROOT）不是「这次写不进去、下次再收」—— 目录不变时重试一万次
// 都是同一个拒。从副本里跑一次收敛，结果和「没有孤儿」长得一模一样，谁也不知道它白跑了。
// 这条钉：拒绝必须进 `stats.refused`（带 dir / code / 回执原文），不静默消失。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { reconcileOrphanRuns } from '../lib/studio-reconcile.js';

function git(cwd, ...args) {
  const res = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} 失败：${res.stderr}`);
  return String(res.stdout ?? '').trim();
}

/** 临时主仓库 + 一条真副本（`git worktree add`）。 */
function makeRepoWithCopy() {
  const base = mkdtempSync(join(tmpdir(), 'cs-reconcile-root-'));
  const main = join(base, 'main');
  const copy = join(base, 'copy');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, 'a.txt'), 'a\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'worktree', 'add', '-q', '-b', 'issue-1', copy);
  return { base, main, copy, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('#240 副本里的收敛被根闸拒：进 stats.refused，不静默吞', async () => {
  const repo = makeRepoWithCopy();
  try {
    // 真实现场：副本是整棵树的拷贝，`.coordinate` 跟着来（.gitignore 不进版本库，但会话会写进去）。
    // 手写一份 RUNNING 行 —— upsertIssue 在副本里本身就被根闸拒，造不出夹具。
    const issuesDir = join(repo.copy, '.coordinate', 'issues');
    mkdirSync(issuesDir, { recursive: true });
    writeFileSync(join(issuesDir, '1.json'), JSON.stringify({
      id: '1', status: 'RUNNING', childId: 'cs-240-old', createdAt: '2026-01-01T00:00:00.000Z',
    }), 'utf8');

    const stats = await reconcileOrphanRuns({ dirs: [repo.copy] });
    assert.equal(stats.revived, 0, '被拒的一处不该报成收敛成功');
    assert.equal(stats.refused.length, 1, `拒绝要出回执：${JSON.stringify(stats)}`);
    assert.equal(stats.refused[0].dir, repo.copy);
    assert.equal(stats.refused[0].code, 'LEDGER_NOT_AT_ROOT');
    assert.match(stats.refused[0].reason, /台账只在主工作树/, '回执要带上原话（含 work=<主工作树> 的改法）');
  } finally {
    repo.cleanup();
  }
});

test('#240 正常目录（主工作树）照旧收敛，refused 为空', async () => {
  const repo = makeRepoWithCopy();
  try {
    const { upsertIssue } = await import('../lib/studio-store.js');
    await upsertIssue(repo.main, { id: '2', status: 'RUNNING' });
    const stats = await reconcileOrphanRuns({ dirs: [repo.main] });
    assert.equal(stats.revived, 1, `主工作树的孤儿照收：${JSON.stringify(stats)}`);
    assert.deepEqual(stats.refused, []);
  } finally {
    repo.cleanup();
  }
});
