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
