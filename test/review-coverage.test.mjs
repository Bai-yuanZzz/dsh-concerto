// #173 审校覆盖率闸：PASS 建立在「验证命令没真跑成」之上不算 PASS。
// 审校报告必须含 `TEST-COVERAGE: executed=<n>/<m>`；合并闸解析到 n<m 时
// verdict 视为 PASS-PARTIAL，不得当 PASS 放行（REVIEW_PARTIAL）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mergeWorkspace } from '../lib/studio-dispatch.js';
import { parseTestCoverage } from '../lib/studio-review-parse.js';
import { buildReviewPrompt } from '../lib/studio-review.js';

test('parseTestCoverage：标准行 / 加粗 / 引号 / 取最后一次出现 / 缺行返 null', () => {
  assert.deepEqual(parseTestCoverage('TEST-COVERAGE: executed=9/9'), { executed: 9, total: 9 });
  assert.deepEqual(parseTestCoverage('**TEST-COVERAGE: executed=2/9**'), { executed: 2, total: 9 });
  assert.deepEqual(parseTestCoverage('> `TEST-COVERAGE: executed=0/3`'), { executed: 0, total: 3 });
  assert.deepEqual(parseTestCoverage('验证: executed=1/1'), null, '不是 TEST-COVERAGE 行不认');
  // 取最后一次：正文引用旧结论在前（行首不是锚定前缀，不匹配），自己的声明在后
  assert.deepEqual(
    parseTestCoverage('上一轮结论是 TEST-COVERAGE: executed=1/1\nTEST-COVERAGE: executed=9/9'),
    { executed: 9, total: 9 },
  );
  assert.equal(parseTestCoverage('没有这行'), null);
  assert.equal(parseTestCoverage(null), null);
});

test('buildReviewPrompt：任务书里含机器可解析的 TEST-COVERAGE 声明行', async () => {
  const prompt = await buildReviewPrompt({ dir: '.', issueId: '173', issue: {}, worktree: 'wt' });
  assert.ok(/TEST-COVERAGE: executed=<n>\/<m>/.test(prompt), '必须给出固定格式的覆盖率行');
});

// ---- 合并闸实测（真 gate 链，不只断言函数返回值）----

function setupRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-review-coverage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, 'wt');
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }));
  writeFileSync(join(wt, 'package.json'), JSON.stringify({ scripts: {} }));
  return { dir, wt };
}

const fakeRun = async (cmd) => {
  if (Array.isArray(cmd)) return { code: 0, stdout: JSON.stringify({ verdict: 'PASS', hits: [], warnings: [] }), stderr: '' };
  if (String(cmd).startsWith('git ')) return { code: 0, stdout: '', stderr: '' };
  return { code: 0, stdout: 'ok\n', stderr: '' };
};

const reviewWith = (report) => ({ verdict: 'PASS', by: 'r1', at: new Date().toISOString(), report });

test('executed<total → REVIEW_PARTIAL，回执点名未执行条数，不落 gate 之后的闸', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = { id: '173a', worktree: wt, write_scope: ['**'], review: reviewWith('只跑了 2 条\nTEST-COVERAGE: executed=2/9'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'REVIEW_PARTIAL');
  assert.ok(String(res.reason).includes('2/9') && String(res.reason).includes('7'), `回执要点名未执行条数：${res.reason}`);
  assert.ok(String(res.reason).includes('skipReview=true'), '回执要给人工放行的路');
});

test('executed==total → 不拦，走完后续闸正常合并', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = { id: '173b', worktree: wt, write_scope: ['**'], review: reviewWith('全跑过\nTEST-COVERAGE: executed=9/9'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, true, `全覆盖应放行：${JSON.stringify(res)}`);
});

test('没有 TEST-COVERAGE 行（旧台账）→ legacy 放行，回执带提示', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = { id: '173c', worktree: wt, write_scope: ['**'], review: reviewWith('老格式报告，没有覆盖率行'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, true, `legacy 应放行：${JSON.stringify(res)}`);
  assert.ok(String(res.note ?? '').includes('TEST-COVERAGE'), '回执要提示缺覆盖率行');
});

test('executed=0/0（一条验证都没试图执行）→ REVIEW_PARTIAL 拒放', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = { id: '173d', worktree: wt, write_scope: ['**'], review: reviewWith('一条都没跑\nTEST-COVERAGE: executed=0/0'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, false, `0/0 不得放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
});

test('PASS + 部分覆盖 + skipReview=true → 放行且台账写 reviewSkip{reason:partial-coverage}', async (t) => {
  const { loadIssues } = await import('../lib/studio-store.js');
  const { dir, wt } = setupRepo(t);
  const issue = { id: '173e', worktree: wt, write_scope: ['**'], review: reviewWith('只跑了 2 条\nTEST-COVERAGE: executed=2/9'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true, skipReview: true });
  assert.equal(res.ok, true, `显式跳过应放行：${JSON.stringify(res)}`);
  const ledger = await loadIssues(dir);
  const entry = (ledger.issues ?? []).find((it) => it.id === '173e');
  assert.ok(entry?.reviewSkip, '台账必须留 reviewSkip 痕');
  assert.equal(entry.reviewSkip.reason, 'partial-coverage');
});

test('部分覆盖 + audit FAIL → AUDIT_FAILED（人的否决权盖过机器覆盖率理由）', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = {
    id: '173f', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: reviewWith('只跑了 2 条\nTEST-COVERAGE: executed=2/9'),
    audit: { verdict: 'FAIL', by: 'a1', note: '人工否决', at: new Date().toISOString() },
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'AUDIT_FAILED', `人的否决权应排最前：${JSON.stringify(res)}`);
});

// ---------------------------------------------------------------------------
// #176（A′）：沙箱「跑不跑得动子进程」是插件钉出来的事实（issue.reviewSandbox →
// review.sandbox），部分覆盖由测试闸裁决 —— 不再看报告里那句自述。
// ---------------------------------------------------------------------------

// 插件派审时钉了受限沙箱（这里是最常见的 workspace-write 草稿副本）落下来的那条事实。
const sandboxedReview = (report, spawnBlocked = true) => ({
  ...reviewWith(report),
  sandbox: { mode: 'workspace-write', spawnBlocked },
});

const NPM_TEST = 'npm test';
const failingTest = async (cmd) => (String(cmd) === NPM_TEST
  ? { code: 1, stdout: 'not ok 1 - boom\n', stderr: '' }
  : fakeRun(cmd));

test('#176 部分覆盖 + 沙箱事实 spawnBlocked + 测试闸绿 → 放行，台账记 reviewPartial', async (t) => {
  const { loadIssues } = await import('../lib/studio-store.js');
  const { dir, wt } = setupRepo(t);
  const issue = {
    id: '176a', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: sandboxedReview('报告：沙箱里起不了 node --test，只跑了 2 条\nTEST-COVERAGE: executed=2/9'),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, true, `沙箱已证明 + 测试闸绿应放行：${JSON.stringify(res)}`);
  const entry = ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '176a');
  assert.ok(entry?.reviewPartial, '台账必须记 reviewPartial（补验的替代证据）');
  assert.equal(entry.reviewPartial.executed, 2);
  assert.equal(entry.reviewPartial.total, 9);
  assert.equal(entry.reviewPartial.satisfiedBy, 'test-gate');
  assert.deepEqual(entry.reviewPartial.tests, { total: 1, pass: 1 });
});

test('#176 部分覆盖 + 沙箱事实 + 测试闸红 → 仍拒（TEST_FAILED）', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = {
    id: '176b', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: sandboxedReview('只跑了 2 条\nTEST-COVERAGE: executed=2/9'),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: failingTest, skipAudit: true });
  assert.equal(res.ok, false, `测试闸红不得放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'TEST_FAILED');
});

test('#176 executed=0 + 沙箱事实 → 仍拒（与沙箱无关）', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = {
    id: '176c', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: sandboxedReview('一条都没跑成\nTEST-COVERAGE: executed=0/9'),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, false, `一条都没跑成不得放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
});

test('#176 部分覆盖 + 没有沙箱事实（旧台账/CLI 执行器）→ 照旧拒，回执指向重派审校', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = {
    id: '176d', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: reviewWith('报告里自称「我也 EPERM 了」\nTEST-COVERAGE: executed=2/9'),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, false, `报告自述不算证明：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
  assert.ok(String(res.reason).includes('spawnBlocked'), '回执要说清缺的是哪条事实');
});

test('#176 部分覆盖 + 沙箱事实但测试闸没跑（skipTest）→ 仍拒', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = {
    id: '176e', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: sandboxedReview('只跑了 2 条\nTEST-COVERAGE: executed=2/9'),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true, skipTest: true });
  assert.equal(res.ok, false, `没有替代证据不得放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
});

test('#176 反证：只有 mode、没有 spawnBlocked 布尔 → 仍拒（闸键在事实字段上）', async (t) => {
  // 删掉闸里的 spawnBlocked 判定（改成看 sandbox 存在与否），这条会变成放行 —— 它就是那个反证。
  const { dir, wt } = setupRepo(t);
  const issue = {
    id: '176f', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: { ...reviewWith('只跑了 2 条\nTEST-COVERAGE: executed=2/9'), sandbox: { mode: 'workspace-write' } },
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, false, `缺 spawnBlocked 不得当证明：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
});

test('#176 sandboxBlocksSpawn：两档受限沙箱都拦子进程，未钉/未知不拦', async () => {
  const { sandboxBlocksSpawn } = await import('../lib/executor.js');
  assert.equal(sandboxBlocksSpawn('read-only'), true);
  assert.equal(sandboxBlocksSpawn('workspace-write'), true);
  // 没钉（CLI 执行器）/ 未知值：不落事实，合并闸照旧拒部分覆盖（fail closed 由落账那侧保证）。
  assert.equal(sandboxBlocksSpawn(''), false);
  assert.equal(sandboxBlocksSpawn('danger-full-access'), false);
});

test('#176 recordReview 只从台账搬沙箱事实：调用方传的 sandbox 一律不认', async (t) => {
  const { upsertIssue, loadIssues } = await import('../lib/studio-store.js');
  const { recordReview } = await import('../lib/studio-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-review-sandbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 派单那一步落的账（插件写的，唯一合法来源）
  await upsertIssue(dir, {
    id: '176g', title: 'x',
    reviewSandbox: { mode: 'workspace-write', spawnBlocked: true, at: new Date().toISOString() },
  });
  // 调用方（这里冒充审校会话）另外传一份「不拦子进程」的沙箱，想给自己放宽 —— 必须无效。
  const res = await recordReview(dir, '176g', {
    verdict: 'PASS', by: 'r1', byRole: 'reviewer', report: 'ok',
    sandbox: { mode: 'danger-full-access', spawnBlocked: false },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.review.sandbox, { mode: 'workspace-write', spawnBlocked: true });
  const entry = ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '176g');
  assert.deepEqual(entry.review.sandbox, { mode: 'workspace-write', spawnBlocked: true }, '落账的仍是插件那份');
});
