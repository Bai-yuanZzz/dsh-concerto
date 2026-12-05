/**
 * #96 任务书强制 `## 怎么做` 段：
 * - 纯函数判定（缺失/空段/占位话拒；全角空格、### 子标题不影响）
 * - submit/dispatch 入口拒单码 BODY_NO_PLAN（历史单不回写，审校/审计任务书由插件铸、豁免）
 * - 派单任务书原样带上这一段；审校任务书含「偏离」判据并引用计划原文
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planSectionOf } from '../lib/studio-intake.js';
import { createTools } from '../lib/tools.js';
import { createWatcher } from '../lib/watcher.js';
import { buildReviewPrompt } from '../lib/studio-review.js';

const PLAN = '## 怎么做\n1. 先读 lib/x.js，改 y。\n2. 只改 lib/x.js 与 test/x.test.mjs。';

test('planSectionOf：缺段/空段/占位话拒，正常段取到下一个 h2 为止', () => {
  assert.equal(planSectionOf('## 问题\n只有问题').ok, false);
  assert.equal(planSectionOf('## 怎么做\n\n## 验收\nx').ok, false);
  assert.equal(planSectionOf('## 怎么做\n照上面做。').ok, false);
  const ok = planSectionOf(`## 要求\nx\n\n${PLAN}\n\n### 容易错\n只改一处\n\n## 验收\ny`);
  assert.equal(ok.ok, true);
  assert.match(ok.text, /容易错/, '### 子标题留在计划段内');
  assert.doesNotMatch(ok.text, /## 验收/, '到下一个 h2 截止');
  assert.equal(planSectionOf('##\u3000怎么做\n先读文件再动手，只改一处。').ok, true, '全角空格不绕过');
});

function makeHarness(dir) {
  const ctx = { get: () => null };
  return createTools({ ctx, config: {}, workDir: () => dir, ensureStudio: async () => {} });
}

test('submit 缺 `## 怎么做` 拒单，机器码 BODY_NO_PLAN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-plan-gate-'));
  try {
    const { studioTool } = makeHarness(dir);
    const res = await studioTool.execute(
      { action: 'submit', id: '9601', title: 't', folders: ['lib'], body: '## 问题\n只有问题，没有施工单。' },
      { agent: { id: 'test-parent' } },
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'BODY_NO_PLAN', JSON.stringify(res));
    assert.match(res.report, /## 怎么做/);
    const empty = await studioTool.execute(
      { action: 'submit', id: '9602', title: 't', folders: ['lib'], body: '## 怎么做\n   \n## 验收\nx' },
      { agent: { id: 'test-parent' } },
    );
    assert.equal(empty.code, 'BODY_NO_PLAN');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('派单任务书原样带上 `## 怎么做`（不丢段、不截断）', () => {
  const watcher = createWatcher({ ctx: { get: () => null }, config: {} });
  const prompt = watcher.buildIssuePrompt({ id: '96', title: 't', body: `## 问题\nx\n\n${PLAN}` });
  assert.ok(prompt.includes(PLAN), prompt);
});

test('审校任务书含偏离判据，并引用计划原文', async () => {
  const prompt = await buildReviewPrompt({
    dir: process.cwd(),
    issueId: '96',
    issue: { title: 't', body: `## 问题\nx\n\n${PLAN}` },
    worktree: join(process.cwd(), '.coordinate', 'worktrees', 'issue-96'),
  });
  assert.match(prompt, /偏离/, prompt);
  assert.match(prompt, /## 怎么做/);
  assert.ok(prompt.includes('只改 lib/x.js 与 test/x.test.mjs'), '计划原文进任务书');
});

test('审校任务书对历史单（无计划段）不炸', async () => {
  const prompt = await buildReviewPrompt({
    dir: process.cwd(), issueId: '1', issue: { title: 'old', body: '## 问题\nx' }, worktree: process.cwd(),
  });
  assert.match(prompt, /偏离/);
});

test('谁走闸谁不走：dispatch worker 缺段拒；reviewer 豁免；历史单可读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-plan-dispatch-'));
  const git = (...argv) => execFileSync('git', argv, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    git('init', '-q');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const { studioTool } = makeHarness(dir);
    const bare = '## 问题\n没有施工单。';

    const worker = await studioTool.execute(
      { action: 'dispatch', id: '9603', title: 't', folders: ['lib'], body: bare },
      { agent: { id: 'test-parent' } },
    );
    assert.equal(worker.code, 'BODY_NO_PLAN', JSON.stringify(worker));

    const reviewer = await studioTool.execute(
      { action: 'dispatch', id: '9604', title: 't', folders: ['lib'], body: bare, role: 'reviewer' },
      { agent: { id: 'test-parent' } },
    ).then(
      (r) => r,
      (err) => ({ ok: false, code: 'THREW_AFTER_GATE', report: String(err?.message ?? err) }),
    );
    assert.equal(reviewer.code, 'THREW_AFTER_GATE', `reviewer 越过施工单闸，停在后段依赖上（实际：${reviewer.code} ${reviewer.report ?? ''}）`);

    // 历史单（无该段）读取不炸：判定只返回 reason，不抛
    const old = planSectionOf(bare);
    assert.equal(old.ok, false);
    assert.equal(typeof old.reason, 'string');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
