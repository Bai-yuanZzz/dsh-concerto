/**
 * 一条 issue 的真 git 全生命周期（e2e）：
 * prepareIssue 建副本 → dispatchIssue 派单（注入假 executor，不起会话）→ 副本落改动
 * → commitWorktreePending → recordReview(PASS) → mergeWorkspace 合回主干 → cleanupWorkspace 拆副本。
 *
 * 这是原 scripts/demo-dispatch.mjs 里唯一不可放弃的覆盖（真建仓 / 真提交 / 真合并），
 * 其余 304 条 demo 断言不逐条迁移。git 不可用就红，绝不 skip —— 静默跳过等于没有覆盖。
 */
// #147：会写 marks 的测试先把落盘目录挪到临时目录（必须在 session-roles 之前 import）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { realpathNative } from '../lib/path-canonical.js';
import {
  prepareIssue, dispatchIssue, commitWorktreePending,
  mergeWorkspace, cleanupWorkspace,
} from '../lib/concerto-dispatch.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { getIssue } from '../lib/concerto-store.js';

const ID = '9001';

async function git(cwd, args) {
  // gate: safe cwd 是 mkdtempSync 现建的临时目录、args 全是本文件硬编码的固定串，不接用户输入
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败（exit ${r.code}）：${r.stderr || r.stdout}`);
  return r;
}

test('issue 全生命周期：真 git 副本 → 提交 → 审校绑定 → 合并落地 → 拆副本', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-e2e-lifecycle-'));
  const startedAt = Date.now();
  try {
    // 真仓库：main 上一个基线提交。默认分支固定 main，判据闸的基线才稳定。
    // gate: safe dir 是 mkdtempSync 现建的临时目录，不接用户输入
    const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
    assert.equal(init.code, 0, `git 不可用（init exit ${init.code}）：${init.stderr}`);
    writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
    writeFileSync(join(dir, 'README.md'), 'BASE\n');
    await git(dir, 'add -A');
    await git(dir, '-c user.name=t -c user.email=t@t commit -q -m base');

    // 1. 备单：副本路径与分支名由引擎决定
    const prepared = await prepareIssue({ dir, issue: { id: ID, title: 'e2e', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const worktree = prepared.worktree;
    assert.equal(realpathNative(worktree), realpathNative(join(dir, '.Concerto', 'worktrees', `issue-${ID}`)));
    assert.equal(existsSync(worktree), true);
    assert.ok((await git(dir, `branch --list issue-${ID}`)).stdout.includes(`issue-${ID}`), '分支已建');

    // 2. 派单：注入假 executor，只验证调度与台账，不真起会话
    const started = [];
    const fakeExecutor = {
      adapter: 'fake',
      caps: {},
      start: async ({ childId, cwd }) => { started.push({ childId, cwd }); return { childId }; },
      send: async () => {},
      list: async () => [],
      isLive: () => false,
    };
    const dispatched = await dispatchIssue({
      dir, issue: { id: ID, title: 'e2e', folders: ['src'] }, prompt: 'p',
      parent: { id: 'e2e-parent' }, executor: fakeExecutor, runCommand,
    });
    assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
    assert.equal(dispatched.mode, 'create');
    assert.equal(dispatched.worktree, worktree);
    assert.equal(started.length, 1, '假 executor 只收到一次 start');
    assert.equal(started[0].cwd, worktree, '子会话 cwd 钉在副本上');
    const running = await getIssue(dir, ID);
    assert.equal(running.status, 'RUNNING');
    assert.equal(running.childId, dispatched.childId);

    // 3. 副本里写文件（落在 src/ 写域内）→ 提交成 sha
    mkdirSync(join(worktree, 'src'), { recursive: true });
    writeFileSync(join(worktree, 'src', 'a.txt'), 'CHANGED BY CHILD\n');
    writeFileSync(join(worktree, 'src', 'b.txt'), 'NEW FILE\n');
    const pending = await commitWorktreePending(worktree, ID, runCommand);
    assert.equal(pending.ok, true, JSON.stringify(pending));
    assert.equal(pending.committed, true);
    assert.match(String(pending.sha), /^[0-9a-f]{40}$/);

    // 4. 审校 PASS 绑定在被审的那个 commit 上
    await stampReviewStart(dir, ID); // 夹具没有真派审校，起点按副本现 HEAD 手记
    const reviewed = await recordReview(dir, ID, { verdict: 'PASS', by: 'rv-e2e', byRole: 'reviewer' });
    assert.equal(reviewed.ok, true, JSON.stringify(reviewed));
    const row = await getIssue(dir, ID);
    assert.equal(row.review.verdict, 'PASS');
    assert.equal(row.review.sha, pending.sha, 'review.sha 必须等于被审 commit');

    // 5. 合并回主干：分支上的改动真的落地，merge commit 非空
    const merged = await mergeWorkspace({ issue: row, dir, runCommand });
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.match(String(merged.mergeCommit), /^[0-9a-f]{7,40}$/);
    assert.match(readFileSync(join(dir, 'src', 'a.txt'), 'utf8'), /CHANGED BY CHILD/);
    assert.match(readFileSync(join(dir, 'src', 'b.txt'), 'utf8'), /NEW FILE/);

    // 6. 拆副本：目录与分支都不在了，主目录活着
    const cleaned = await cleanupWorkspace({ issue: await getIssue(dir, ID), dir, runCommand });
    assert.equal(cleaned.ok, true, JSON.stringify(cleaned));
    assert.equal(existsSync(worktree), false, '副本目录已删');
    assert.equal(String((await git(dir, `branch --list issue-${ID}`)).stdout).trim(), '', `issue-${ID} 分支已删`);
    assert.equal((await getIssue(dir, ID)).worktree || '', '', '台账 worktree 指针清掉');

    const ms = Date.now() - startedAt;
    console.log(`[e2e] 真 git 全生命周期耗时 ${ms}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
