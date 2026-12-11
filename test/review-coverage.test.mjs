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

test('#176 沙箱事实 spawnBlocked=false（钉住了但拦不住子进程）→ 部分覆盖照旧拒', async (t) => {
  // 这条才是真正钉住闸里 `spawnBlocked === true` 那一行的用例：把 :322 改成 `!!review?.sandbox`
  // （只看有没有证明）它就变绿。176a/176b 用的都是 spawnBlocked:true，改成 `!!sandbox` 也照样绿。
  const { dir, wt } = setupRepo(t);
  const issue = {
    id: '176k', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: sandboxedReview('只跑了 2 条\nTEST-COVERAGE: executed=2/9', false),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: fakeRun, skipAudit: true });
  assert.equal(res.ok, false, `false 不是证明：${JSON.stringify(res)}`);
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

test('#176 只有 mode、没有 spawnBlocked 布尔 → 仍拒（规范化白名单先剥掉整块）', async (t) => {
  // 这条钉的是 normalizeReview 的白名单：缺 boolean spawnBlocked 的 sandbox 整块丢弃，
  // 拒绝发生在规范化而非闸的关键字判定上。钉住闸「只认 === true」的是 176k
  // （spawnBlocked:false 的部分覆盖；把闸改成看 sandbox 存在就放行，176k 会变绿而 176a/176b 不会）。
  const { normalizeReview } = await import('../lib/studio-review-parse.js');
  assert.deepEqual(
    normalizeReview({ verdict: 'PASS', sandbox: { mode: 'workspace-write' } })?.sandbox,
    undefined,
    '沙箱事实缺 spawnBlocked 布尔 → 规范化就该整块剥掉',
  );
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
  // 派单那一步落的账（插件写的，唯一合法来源）：sessionLog 的 reviewer 记录 = 本轮派单，
  // 事实带同一个 sessionId（#183：按会话绑本轮，不再按时间戳挑最近一条）。
  const at = new Date().toISOString();
  await upsertIssue(dir, {
    id: '176g', title: 'x',
    sessionLog: [{ id: 'r1', sessionId: 'r1', role: 'reviewer', mode: 'create', at }],
    reviewSandbox: { mode: 'workspace-write', spawnBlocked: true, sessionId: 'r1', at },
  });
  // 调用方（这里冒充审校会话）另外传一份「不拦子进程」的沙箱，想给自己放宽 —— 必须无效。
  const res = await recordReview(dir, '176g', {
    verdict: 'PASS', by: 'r1', byRole: 'reviewer', sessionId: 'r1', report: 'ok',
    sandbox: { mode: 'danger-full-access', spawnBlocked: false },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.review.sandbox, { mode: 'workspace-write', spawnBlocked: true });
  const entry = ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '176g');
  assert.deepEqual(entry.review.sandbox, { mode: 'workspace-write', spawnBlocked: true }, '落账的仍是插件那份');
});

test('#176 recordLedger：没钉住的那一轮必须清掉上一轮的沙箱事实（不许继承）', async (t) => {
  const { loadIssues } = await import('../lib/studio-store.js');
  const { recordLedger } = await import('../lib/studio-dispatch-send.js');
  const { recordReview } = await import('../lib/studio-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-record-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'wt'), { recursive: true });
  // 空目录会被判成「副本空壳」（isShellWorkspace）→ ALREADY_MERGED，这里给个文件让它算真副本。
  writeFileSync(join(dir, 'wt', 'README.md'), 'x');
  const flow = (childId, reviewSandbox, known) => recordLedger({
    dir, issueId: '176h', known, childId, mode: 'create', role: 'reviewer',
    issue: {}, folders: [], tags: [], worktree: join(dir, 'wt'), reviewSandbox,
  });
  const row = async () => ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '176h');

  // 第一轮：钉住了 workspace-write 草稿副本 → 事实落账。
  await flow('r1', { mode: 'workspace-write', spawnBlocked: true }, {});
  const first = await row();
  assert.deepEqual(first.reviewSandbox.mode, 'workspace-write');
  assert.equal(first.reviewSandbox.spawnBlocked, true);

  // 第二轮：CLI 执行器钉不住（sandboxPinned=false → reviewSandbox=null）→ 旧值必须被清。
  await flow('r2', null, first);
  assert.equal(await row().then((r) => r.reviewSandbox ?? null), null, '未钉住的一轮不得继承上一轮的事实');

  // 结算：这一轮的 PASS 拿不到沙箱证词 → 合并闸按「未证明」拒部分覆盖（不是放行）。
  const res = await recordReview(dir, '176h', {
    verdict: 'PASS', by: 'r2', byRole: 'reviewer', report: '只跑了 2 条\nTEST-COVERAGE: executed=2/9',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.review.sandbox, undefined, '没有本轮事实就不许有沙箱证词');
  const merged = await mergeWorkspace({
    issue: { ...(await row()), review: res.review, write_scope: ['**'], status: 'REVIEW' },
    dir, runCommand: fakeRun, skipAudit: true,
  });
  assert.equal(merged.ok, false, `继承旧证词的 PASS 不得放行：${JSON.stringify(merged)}`);
  assert.equal(merged.code, 'REVIEW_PARTIAL');
});

test('#176 旧证词（at 早于本轮派单）→ recordReview 不采信（写侧漏清时的第二道）', async (t) => {
  const { upsertIssue } = await import('../lib/studio-store.js');
  const { recordReview } = await import('../lib/studio-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-review-stale-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = '2026-01-01T00:00:00.000Z';
  const now = new Date().toISOString();
  // 第一轮钉住了（旧证词），第二轮派单了但写侧没清（模拟漏清 / 台账被手改）：
  // sessionLog 有更新的 reviewer 派单记录，reviewSandbox.at 还停在旧的那一轮。
  await upsertIssue(dir, {
    id: '176j',
    sessionLog: [
      { id: 'r1', role: 'reviewer', mode: 'create', at: old },
      { id: 'r2', role: 'reviewer', mode: 'create', at: now },
    ],
    reviewSandbox: { mode: 'workspace-write', spawnBlocked: true, at: old },
  });
  const res = await recordReview(dir, '176j', {
    verdict: 'PASS', by: 'r2', byRole: 'reviewer', report: '只跑了 2 条\nTEST-COVERAGE: executed=2/9',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.review.sandbox, undefined, '上一轮的证词不得被这一轮的 PASS 继承');
});

// ---------------------------------------------------------------------------
// #183：落账失败的那一轮以前什么都不写 → 结算按「最近一条审校流水」取事实，
// 拿到的是上一轮的 reviewSandbox；钉不住的轮次因此继承 spawnBlocked=true 放行。
// 现在：失败写 NO_LEDGER 占位 + 读侧按 sessionId 精确绑本轮。
// ---------------------------------------------------------------------------

test('#183 落账失败的那一轮留占位：结算判「本轮事实不可判」，不继承上一轮钉住的档位', async (t) => {
  const { upsertIssue, loadIssues } = await import('../lib/studio-store.js');
  const { recordLedger } = await import('../lib/studio-dispatch-send.js');
  const { recordReview } = await import('../lib/studio-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-no-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, 'wt');
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, 'README.md'), 'x');
  const flow = (opts) => recordLedger({
    dir, issueId: '183a', mode: 'create', role: 'reviewer', issue: {}, folders: [], tags: [], worktree: wt, ...opts,
  });
  const row = async () => ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '183a');

  // 第 N 轮：钉住了受限沙箱 → 事实落账。
  await flow({ childId: 'r1', reviewSandbox: { mode: 'workspace-write', spawnBlocked: true }, known: {} });
  // 第 N+1 轮：台账主写失败（第一次抛），占位写到同一个台账。
  let calls = 0;
  const flaky = async (d, payload) => {
    calls += 1;
    if (calls === 1) throw new Error('LEDGER_WRITE_FAILED: boom');
    return upsertIssue(d, payload);
  };
  const knownNow = await row();
  await assert.rejects(
    () => flow({ childId: 'r2', reviewSandbox: null, known: knownNow, write: flaky }),
    (e) => {
      assert.match(String(e.factUnavailable?.reason), /占位已写入/, `回执要说清本轮事实不可判：${e.factUnavailable?.reason}`);
      return true;
    },
  );
  const after = await row();
  const slot = [...(after.sessionLog ?? [])].reverse().find((en) => en.sessionId === 'r2');
  // 去掉占位写入这里必红：失败的那一轮在台账里连一条流水都没有。
  assert.equal(slot?.noLedger, 'NO_LEDGER:r2', '失败的那一轮必须留痕，否则结算无迹可查');
  assert.equal(after.reviewSandbox ?? null, null, '失败轮没有可采信的事实');

  // 结算：这一轮的 PASS 拿不到沙箱证词，部分覆盖被合并闸拒（不继承第 N 轮那份）。
  const res = await recordReview(dir, '183a', {
    verdict: 'PASS', by: 'r2', byRole: 'reviewer', sessionId: 'r2', report: '一条都没跑\nTEST-COVERAGE: executed=0/5',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.review.sandbox, undefined, '落账失败轮不得继承上一轮的沙箱证词');
  assert.match(res.sandboxFact, /NO_LEDGER:r2/, `事实结论要点名失败的那一轮：${res.sandboxFact}`);
  const merged = await mergeWorkspace({
    issue: { ...(await row()), review: res.review, write_scope: ['**'], status: 'REVIEW' },
    dir, runCommand: fakeRun, skipAudit: true,
  });
  assert.equal(merged.ok, false, `继承来的证词不得放行：${JSON.stringify(merged)}`);
  assert.equal(merged.code, 'REVIEW_PARTIAL');
});

test('#183 占位也写不成：回执明说「本轮事实不可判」，读侧仍按无事实处理', async (t) => {
  const { recordLedger } = await import('../lib/studio-dispatch-send.js');
  const { recordReview } = await import('../lib/studio-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-no-ledger-both-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const boom = async () => { throw new Error('LEDGER_WRITE_FAILED: 只读盘'); };
  await assert.rejects(
    () => recordLedger({
      dir, issueId: '183b', known: {}, childId: 'r9', mode: 'create', role: 'reviewer',
      issue: {}, folders: [], tags: [], worktree: join(dir, 'wt'), reviewSandbox: null, write: boom,
    }),
    (e) => {
      assert.match(String(e.factUnavailable?.reason), /占位也写不进/);
      assert.match(String(e.factUnavailable?.reason), /不可判/);
      return true;
    },
  );
  const res = await recordReview(dir, '183b', { verdict: 'PASS', by: 'r9', byRole: 'reviewer', report: 'x' });
  assert.equal(res.review.sandbox, undefined);
  assert.match(res.sandboxFact, /^UNKNOWN:/, `判不了就要说判不了：${res.sandboxFact}`);
});

test('#183 正常两轮各拿自己那份：绑的是 sessionId，不是「最近一条」', async (t) => {
  const { loadIssues } = await import('../lib/studio-store.js');
  const { recordLedger } = await import('../lib/studio-dispatch-send.js');
  const { recordReview } = await import('../lib/studio-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-per-round-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, 'wt');
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, 'README.md'), 'x');
  const flow = (opts) => recordLedger({
    dir, issueId: '183c', mode: 'create', role: 'reviewer', issue: {}, folders: [], tags: [], worktree: wt, ...opts,
  });
  const row = async () => ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '183c');

  await flow({ childId: 'r1', reviewSandbox: { mode: 'workspace-write', spawnBlocked: true }, known: {} });
  const first = await recordReview(dir, '183c', {
    verdict: 'PASS', by: 'r1', byRole: 'reviewer', sessionId: 'r1', report: 'ok\nTEST-COVERAGE: executed=0/5',
  });
  assert.deepEqual(first.review.sandbox, { mode: 'workspace-write', spawnBlocked: true }, first.sandboxFact);
  assert.match(first.sandboxFact, /^TRUSTED:/);

  await flow({ childId: 'r2', reviewSandbox: { mode: 'read-only', spawnBlocked: true }, known: await row() });
  const second = await recordReview(dir, '183c', {
    verdict: 'PASS', by: 'r2', byRole: 'reviewer', sessionId: 'r2', report: 'ok\nTEST-COVERAGE: executed=0/5',
  });
  assert.deepEqual(second.review.sandbox, { mode: 'read-only', spawnBlocked: true }, '第二轮拿到的是自己的档位');
});
