// #173 审校覆盖率闸：PASS 建立在「验证命令没真跑成」之上不算 PASS。
// 审校报告必须含 `TEST-COVERAGE: executed=<n>/<m>`；合并闸解析到 n<m 时
// verdict 视为 PASS-PARTIAL，不得当 PASS 放行（REVIEW_PARTIAL）。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mergeWorkspace as rawMergeWorkspace } from '../lib/concerto-dispatch.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
// #326：skip* 身份闸只认根会话；本文件测覆盖率闸语义，统一以主 Agent 身份调。
const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });
import { parseTestCoverage } from '../lib/concerto-review-parse.js';
import { buildReviewPrompt } from '../lib/concerto-review.js';
import { runCommand } from '../lib/runner.js';
import { gitDouble } from './git-double.mjs';

test('parseTestCoverage：标准行 / 加粗 / 引号 / 取最后一次出现 / 缺行返 null', () => {
  assert.deepEqual(parseTestCoverage('TEST-COVERAGE: executed=9/9'), { executed: 9, total: 9 });
  assert.deepEqual(parseTestCoverage('**TEST-COVERAGE: executed=2/9**'), { executed: 2, total: 9 });
  assert.deepEqual(parseTestCoverage('> `TEST-COVERAGE: executed=0/3`'), { executed: 0, total: 3 });
  assert.deepEqual(parseTestCoverage('验证: executed=1/1'), null, '不是 TEST-COVERAGE 行不认');
  // 取最后一次：正文里引用旧结论在前、自己的声明在后 —— 两处都能匹配，取后面那处（#409 起不再锚行首）
  assert.deepEqual(
    parseTestCoverage('上一轮结论是 TEST-COVERAGE: executed=1/1\nTEST-COVERAGE: executed=9/9'),
    { executed: 9, total: 9 },
  );
  // #409：声明接在正文同一行后面照样认（#402 的现场形状），全角冒号也认
  assert.deepEqual(
    parseTestCoverage('复审 PASS：副本工作区干净。TEST-COVERAGE: executed=16/18（未跑成两条，沙箱起不了子进程）'),
    { executed: 16, total: 18 },
  );
  assert.deepEqual(parseTestCoverage('结论：全跑过。TEST-COVERAGE：executed=4/4'), { executed: 4, total: 4 });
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
  // #211：替身按命令作答，不再「git 开头一律 exit 0」（那会让 #210 的祖先预判把整片夹具判成已合并）。
  // 未知命令直接抛错，见 test/git-double.mjs。
  const run = (issue, opts = {}) => gitDouble({ issueId: typeof issue === 'string' ? issue : issue.id, dir, ...opts });
  return { dir, wt, run };
}

const reviewWith = (report) => ({ verdict: 'PASS', by: 'r1', at: new Date().toISOString(), report });
// #187： legacy 的判据是「写报告的那一刻这条要求还不存在」。用 #168 的真实结论时刻
// （2026-12-08T10:13:15.580Z，早于 TEST_COVERAGE_SINCE 那次重启）当历史台账的样本。
const LEGACY_AT = '2026-12-08T10:13:15.580Z';
const legacyReviewWith = (report) => ({ ...reviewWith(report), at: LEGACY_AT });

test('executed<total → REVIEW_PARTIAL，回执点名未执行条数，不落 gate 之后的闸', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const issue = { id: '173a', worktree: wt, write_scope: ['**'], review: reviewWith('只跑了 2 条\nTEST-COVERAGE: executed=2/9'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'REVIEW_PARTIAL');
  assert.ok(String(res.reason).includes('2/9') && String(res.reason).includes('7'), `回执要点名未执行条数：${res.reason}`);
  assert.ok(String(res.reason).includes('skipReview=true'), '回执要给人工放行的路');
});

test('executed==total → 不拦，走完后续闸正常合并', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const issue = { id: '173b', worktree: wt, write_scope: ['**'], review: reviewWith('全跑过\nTEST-COVERAGE: executed=9/9'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, true, `全覆盖应放行：${JSON.stringify(res)}`);
});

// #409 反证①：声明接在正文同一行后面（#402 的现场形状）必须放行 —— 排版不该决定放行。
// 反证②是上面 187a：真的没有这串仍判 REVIEW_NO_COVERAGE（放宽不等于取消这条硬要求）。
test('#409 覆盖率声明接在正文后面（非行首）→ 照常放行，不再判「报告没这行」', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const report = '复审 PASS：改的是写侧白名单，副本工作区干净。TEST-COVERAGE: executed=9/9';
  const issue = { id: '409a', worktree: wt, write_scope: ['**'], review: reviewWith(report), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, true, `同一行的声明也是声明，不该判 REVIEW_NO_COVERAGE：${JSON.stringify(res)}`);
});

test('#409 放宽后覆盖率数字仍照判：正文后面的 16/18 依旧 REVIEW_PARTIAL', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const report = '复审 PASS：副本工作区干净。TEST-COVERAGE: executed=16/18（未跑成两条，沙箱起不了子进程）';
  const issue = { id: '409b', worktree: wt, write_scope: ['**'], review: reviewWith(report), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, false, `部分覆盖不得因排版放宽而放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
});

test('没有 TEST-COVERAGE 行的**历史**报告（review.at 早于判据生效）→ legacy 放行，回执带提示', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const issue = { id: '173c', worktree: wt, write_scope: ['**'], review: legacyReviewWith('老格式报告（#168 那种形状），没有覆盖率行'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, true, `历史报告应放行：${JSON.stringify(res)}`);
  assert.ok(String(res.note ?? '').includes('TEST-COVERAGE'), '回执要提示缺覆盖率行');
  assert.ok(String(res.note ?? '').includes(LEGACY_AT), `回执要说出凭什么算 legacy（结论时刻）：${res.note}`);
});

// #187 反证：去掉「按 review.at 分代」这道判据（改回无条件 legacy 放行），这条会变绿 —— 也就是
// 「删掉 TEST-COVERAGE 那一行」重新变成一条从「部分覆盖被拒」滑到放行的后门。
test('#187 结论晚于判据生效却没有 TEST-COVERAGE 行 → REVIEW_NO_COVERAGE 拒（不是 legacy）', async (t) => {
  const { TEST_COVERAGE_SINCE } = await import('../lib/concerto-gates-merge.js');
  const { dir, wt, run } = setupRepo(t);
  const issue = { id: '187a', worktree: wt, write_scope: ['**'], review: reviewWith('新报告，但忘了写覆盖率行'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, false, `漏写声明不得放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_NO_COVERAGE');
  assert.ok(String(res.reason).includes(TEST_COVERAGE_SINCE), `回执要给出分代边界：${res.reason}`);
  assert.ok(String(res.reason).includes('skipReview=true'), '回执要给人工放行的路');
});

test('没有报告正文的 PASS（只盖章）按 legacy 放行并提示 —— 没有可核对的声明就不算漏写', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  // 刻意的取舍：正文都没有的结论从来不存在「覆盖率声明」可漏，逼它补一行只会造出假覆盖率。
  // 真正逃不掉的是写了正文却漏这行的（上面 187a）。
  const issue = { id: '187f', worktree: wt, write_scope: ['**'], review: { verdict: 'PASS', by: 'r1', at: new Date().toISOString() }, status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, true, `无正文的结论不该被缺行拦住：${JSON.stringify(res)}`);
  assert.ok(String(res.note ?? '').includes('TEST-COVERAGE'), `回执仍要提示缺这行：${res.note}`);
});

test('executed=0/0（一条验证都没试图执行）→ REVIEW_PARTIAL 拒放', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const issue = { id: '173d', worktree: wt, write_scope: ['**'], review: reviewWith('一条都没跑\nTEST-COVERAGE: executed=0/0'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, false, `0/0 不得放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
});

test('PASS + 部分覆盖 + skipReview=true → 放行且台账写 reviewSkip{reason:partial-coverage,cov,sandboxFact}', async (t) => {
  const { loadIssues } = await import('../lib/concerto-store.js');
  const { dir, wt, run } = setupRepo(t);
  const issue = { id: '173e', worktree: wt, write_scope: ['**'], review: reviewWith('只跑了 2 条\nTEST-COVERAGE: executed=2/9'), status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true, skipReview: true });
  assert.equal(res.ok, true, `显式跳过应放行：${JSON.stringify(res)}`);
  const ledger = await loadIssues(dir);
  const entry = (ledger.issues ?? []).find((it) => it.id === '173e');
  assert.ok(entry?.reviewSkip, '台账必须留 reviewSkip 痕');
  assert.equal(entry.reviewSkip.reason, 'partial-coverage');
  // #187：跳过的是什么也要写下来 —— 只写 reason 的话，事后分不清「0/0」还是「8/9」，
  // 也不知道 spawnBlocked 那条结论哪来的（本单没有沙箱事实 → 如实 null，不编一条「观测」）。
  assert.deepEqual(entry.reviewSkip.cov, { executed: 2, total: 9 }, '跳过时的覆盖率数字要落账');
  assert.equal(entry.reviewSkip.sandboxFact, null, '没有沙箱事实就写 null');
});

// #187 反证：删掉 reviewSkip 里的 cov / sandboxFact 两个字段，下面两条会红。
test('#187 skipReview 留痕要标明沙箱结论的来源（查表，不是观测）', async (t) => {
  const { loadIssues } = await import('../lib/concerto-store.js');
  const { dir, wt, run } = setupRepo(t);
  const issue = {
    id: '187c', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: { ...sandboxedReview('只跑了 2 条\nTEST-COVERAGE: executed=2/9'), at: new Date().toISOString() },
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true, skipReview: true });
  assert.equal(res.ok, true, `显式跳过应放行：${JSON.stringify(res)}`);
  const entry = ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '187c');
  assert.deepEqual(
    entry.reviewSkip.sandboxFact,
    { mode: 'workspace-write', spawnBlocked: true, source: 'tier-lookup' },
    '沙箱事实要带来源：tier-lookup = 档位表结论，不是运行时观测',
  );
  assert.deepEqual(entry.reviewSkip.cov, { executed: 2, total: 9 });

  // 三态的「未知」落到留痕里也不许冒充查表结论。
  const unknown = {
    id: '187e', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: {
      ...reviewWith('只跑了 2 条\nTEST-COVERAGE: executed=2/9'),
      at: new Date().toISOString(),
      sandbox: { mode: 'workspace-write', spawnBlocked: null, source: 'unknown', why: 'x' },
    },
  };
  const res2 = await mergeWorkspace({ issue: unknown, dir, runCommand: run(unknown), skipAudit: true, skipReview: true });
  assert.equal(res2.ok, true, JSON.stringify(res2));
  const entry2 = ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '187e');
  // #225：unknown 连同 why 一起落进留痕（与 PASS 分支同一份 reviewSkipTrace），不是只留一个空壳。
  assert.deepEqual(entry2.reviewSkip.sandboxFact, {
    mode: 'workspace-write', spawnBlocked: null, source: 'unknown',
    why: 'spawnBlocked 不是布尔（不知道能不能起子进程）',
  });
});

// #225：两条 reviewSkip 分支（审校 FAIL/缺席、PASS 跳过）必须同形状 ——
// 反证：把 FAIL 分支的 cov 去掉（或把 PASS 分支多加一个键），下面一条立刻红。
test('#225 reviewSkip 两条分支形状一致：FAIL / 缺席 / PASS 跳过 → 同一组键', async (t) => {
  const { loadIssues } = await import('../lib/concerto-store.js');
  const { dir, wt, run } = setupRepo(t);
  const base = { worktree: wt, write_scope: ['**'], status: 'REVIEW' };
  const cases = [
    { ...base, id: '225f', review: { ...reviewWith('FAIL 单也带覆盖率声明\nTEST-COVERAGE: executed=2/9'), verdict: 'FAIL', by: 'r1' } },
    { ...base, id: '225m' }, // 压根没有 review 字段（审校缺席）
    { ...base, id: '225p', review: reviewWith('PASS 被跳过\nTEST-COVERAGE: executed=9/9') },
  ];
  const shapes = [];
  for (const issue of cases) {
    const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true, skipReview: true });
    assert.equal(res.ok, true, `${issue.id} 应放行：${JSON.stringify(res)}`);
    assert.ok(String(res.note ?? '').includes('reviewSkip'), `${issue.id} 回执要说清跳过时记了什么：${res.note}`);
    const entry = ((await loadIssues(dir)).issues ?? []).find((it) => it.id === issue.id);
    assert.ok(entry?.reviewSkip, `${issue.id} 必须留 reviewSkip 痕`);
    shapes.push(Object.keys(entry.reviewSkip).sort().join(','));
  }
  assert.equal(shapes[1], shapes[0], '审校缺席的行与 FAIL 行同形状');
  assert.equal(shapes[2], shapes[0], 'PASS 跳过行与 FAIL/缺席行同形状');
  // 同形状之外还要内容对：FAIL 分支的覆盖率声明照样要落下来。
  const fail = ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '225f');
  assert.deepEqual(fail.reviewSkip.cov, { executed: 2, total: 9 }, 'FAIL 分支也要记覆盖率');
  assert.equal(fail.reviewSkip.sandboxFact, null, '没有沙箱事实就写 null（与 PASS 分支同口径）');
});

// #225：分界改为「最早一次真被这道闸拦下」（docs/plugin-reload-2026-12-09.md:11，2026-12-09 12:28），
// 不再拿宿主重启时刻（12:58:45）当替身。#178 的 review.at = 04:28:02.023Z 正好落在两者之间：
// 按新分界是漏写（REVIEW_NO_COVERAGE），按旧分界是 legacy —— 这条同时钉住常量值与行为。
// 反证：分界调回 04:58:45，本用例变绿（loosen），也就是把半小时的拦人历史又算回 legacy。
test('#225 分界取最早拦截时刻：04:28:02 的 #178 形状判 REVIEW_NO_COVERAGE', async (t) => {
  const { TEST_COVERAGE_SINCE } = await import('../lib/concerto-gates-merge.js');
  assert.equal(TEST_COVERAGE_SINCE, '2026-12-09T04:28:00.000Z');
  const at = '2026-12-09T04:28:02.023Z';
  assert.ok(Date.parse(at) >= Date.parse(TEST_COVERAGE_SINCE));
  assert.ok(Date.parse(at) < Date.parse('2026-12-09T04:58:45.000Z'), '样本必须落在新旧分界之间，否则测不出收紧');
  const { dir, wt, run } = setupRepo(t);
  const issue = { id: '225a', worktree: wt, write_scope: ['**'], status: 'REVIEW', review: { ...reviewWith('#178 形状：有正文、没有覆盖率行'), at } };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, false, `新分界之后缺行不得按 legacy 放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_NO_COVERAGE');
});

test('部分覆盖 + audit FAIL → AUDIT_FAILED（人的否决权盖过机器覆盖率理由）', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const issue = {
    id: '173f', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: reviewWith('只跑了 2 条\nTEST-COVERAGE: executed=2/9'),
    audit: { verdict: 'FAIL', by: 'a1', note: '人工否决', at: new Date().toISOString() },
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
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

// 测试闸红的答案：替身其余命令照旧按形状作答，只有 npm test 回红。
const NPM_RED = { code: 1, stdout: 'not ok 1 - boom\n', stderr: '' };

test('#176 部分覆盖 + 沙箱事实 spawnBlocked + 测试闸绿 → 放行，台账记 reviewPartial', async (t) => {
  const { loadIssues } = await import('../lib/concerto-store.js');
  const { dir, wt, run } = setupRepo(t);
  const issue = {
    id: '176a', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: sandboxedReview('报告：沙箱里起不了 node --test，只跑了 2 条\nTEST-COVERAGE: executed=2/9'),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, true, `沙箱已证明 + 测试闸绿应放行：${JSON.stringify(res)}`);
  const entry = ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '176a');
  assert.ok(entry?.reviewPartial, '台账必须记 reviewPartial（补验的替代证据）');
  assert.equal(entry.reviewPartial.executed, 2);
  assert.equal(entry.reviewPartial.total, 9);
  // #189：补验发生在**合并树**上（不是副本），台账里如实写 merge-tree-test-gate。
  assert.equal(entry.reviewPartial.satisfiedBy, 'merge-tree-test-gate');
  assert.deepEqual(entry.reviewPartial.tests, { total: 1, pass: 1 });
});

test('#176 部分覆盖 + 沙箱事实 + 测试闸红 → 仍拒（TEST_FAILED）', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const issue = {
    id: '176b', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: sandboxedReview('只跑了 2 条\nTEST-COVERAGE: executed=2/9'),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue, { npmTest: NPM_RED }), skipAudit: true });
  assert.equal(res.ok, false, `测试闸红不得放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'TEST_FAILED');
});

test('#176 executed=0 + 沙箱事实 → 仍拒（与沙箱无关）', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const issue = {
    id: '176c', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: sandboxedReview('一条都没跑成\nTEST-COVERAGE: executed=0/9'),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, false, `一条都没跑成不得放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
});

test('#176 沙箱事实 spawnBlocked=false（钉住了但拦不住子进程）→ 部分覆盖照旧拒', async (t) => {
  // 这条才是真正钉住闸里 `spawnBlocked === true` 那一行的用例：把 :322 改成 `!!review?.sandbox`
  // （只看有没有证明）它就变绿。176a/176b 用的都是 spawnBlocked:true，改成 `!!sandbox` 也照样绿。
  const { dir, wt, run } = setupRepo(t);
  const issue = {
    id: '176k', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: sandboxedReview('只跑了 2 条\nTEST-COVERAGE: executed=2/9', false),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, false, `false 不是证明：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
});

test('#176 部分覆盖 + 没有沙箱事实（旧台账/CLI 执行器）→ 照旧拒，回执指向重派审校', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const issue = {
    id: '176d', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: reviewWith('报告里自称「我也 EPERM 了」\nTEST-COVERAGE: executed=2/9'),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
  assert.equal(res.ok, false, `报告自述不算证明：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
  assert.ok(String(res.reason).includes('spawnBlocked'), '回执要说清缺的是哪条事实');
});

test('#176 部分覆盖 + 沙箱事实但测试闸没跑（skipTest）→ 仍拒', async (t) => {
  const { dir, wt, run } = setupRepo(t);
  const issue = {
    id: '176e', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: sandboxedReview('只跑了 2 条\nTEST-COVERAGE: executed=2/9'),
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true, skipTest: true });
  assert.equal(res.ok, false, `没有替代证据不得放行：${JSON.stringify(res)}`);
  assert.equal(res.code, 'REVIEW_PARTIAL');
});

test('#176/#187 只有 mode、没有 spawnBlocked 布尔 → 仍拒；但 sandbox 键保留成三态（source:unknown）', async (t) => {
  // 这条钉两件事：
  // ① 闸只认 `spawnBlocked === true`（钉住它的是 176k：spawnBlocked:false 的部分覆盖照旧拒）；
  // ② #187：规范化**不再把整块沙箱事实摊掉**。键消失时「钉住了但没记」与「根本没钉」在台账里一模一样，
  //    事故只能靠人回忆现场；现在缺什么就写 source:'unknown' + why。
  const { normalizeReview } = await import('../lib/concerto-review-parse.js');
  const fact = normalizeReview({ verdict: 'PASS', sandbox: { mode: 'workspace-write' } })?.sandbox;
  assert.deepEqual(
    fact,
    { mode: 'workspace-write', spawnBlocked: null, source: 'unknown', why: 'spawnBlocked 不是布尔（不知道能不能起子进程）' },
    '缺 spawnBlocked 布尔 → 三态的「未知」，键不许消失',
  );
  assert.equal(normalizeReview({ verdict: 'PASS', sandbox: {} })?.sandbox?.why, '缺 mode（不知道钉的是什么档位）', '只有空对象也要说清缺 mode');
  assert.equal(normalizeReview({ verdict: 'PASS' })?.sandbox, undefined, '压根没有沙箱字段 → 不凭空造一条事实');
  const { dir, wt, run } = setupRepo(t);
  const issue = {
    id: '176f', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: { ...reviewWith('只跑了 2 条\nTEST-COVERAGE: executed=2/9'), sandbox: { mode: 'workspace-write' } },
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: run(issue), skipAudit: true });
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

// #194：结论必须盖在副本的某棵树上 —— 下面几条测的是沙箱事实/证词，给个真 git 副本，
// 起点 sha 由 stampReviewStart 从副本现 HEAD 记（手写 sha 没有真树可对，正是这条闸要堵的）。
async function gitCopy(dir, name = 'wt') {
  const wt = join(dir, name);
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, 'README.md'), 'x');
  // gate: safe dir 是 mkdtempSync 现建的临时目录、双引号包裹；参数字面量都写在本文件里
  const cmds = [
    `git init -q "${wt}"`,
    `git -C "${wt}" add -A`,
    `git -C "${wt}" -c user.name=t -c user.email=t@t commit -qm base`,
  ];
  for (const c of cmds) {
    const r = await runCommand(c, { cwd: wt, timeoutMs: 60000 });
    assert.equal(r.code, 0, `git 不可用：${r.stderr}`);
  }
  return wt;
}

test('#176 recordReview 只从台账搬沙箱事实：调用方传的 sandbox 一律不认', async (t) => {
  const { upsertIssue, loadIssues } = await import('../lib/concerto-store.js');
  const { recordReview, stampReviewStart } = await import('../lib/concerto-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-review-sandbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = await gitCopy(dir);
  // 派单那一步落的账（插件写的，唯一合法来源）：sessionLog 的 reviewer 记录 = 本轮派单，
  // 事实带同一个 sessionId（#183：按会话绑本轮，不再按时间戳挑最近一条）。
  const at = new Date().toISOString();
  await upsertIssue(dir, {
    id: '176g', title: 'x', worktree: wt,
    sessionLog: [{ id: 'r1', sessionId: 'r1', role: 'reviewer', mode: 'create', at }],
    reviewSandbox: { mode: 'workspace-write', spawnBlocked: true, sessionId: 'r1', at },
  });
  await stampReviewStart(dir, '176g'); // 夹具没有真派审校，起点按副本现 HEAD 手记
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
  const { loadIssues, upsertIssue } = await import('../lib/concerto-store.js');
  const { recordLedger } = await import('../lib/concerto-dispatch-send.js');
  const { recordReview, stampReviewStart } = await import('../lib/concerto-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-record-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 空目录会被判成「副本空壳」（isShellWorkspace）→ ALREADY_MERGED，gitCopy 给了个已提交的 README。
  const wt = await gitCopy(dir);
  const flow = (childId, reviewSandbox, known) => recordLedger({
    dir, issueId: '176h', known, childId, mode: 'create', role: 'reviewer',
    issue: {}, folders: [], tags: [], worktree: wt, reviewSandbox,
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
  await stampReviewStart(dir, '176h'); // 夹具没有真派审校，起点按副本现 HEAD 手记
  const res = await recordReview(dir, '176h', {
    verdict: 'PASS', by: 'r2', byRole: 'reviewer', report: '只跑了 2 条\nTEST-COVERAGE: executed=2/9',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.review.sandbox, undefined, '没有本轮事实就不许有沙箱证词');
  const merged = await mergeWorkspace({
    issue: { ...(await row()), review: res.review, write_scope: ['**'], status: 'REVIEW' },
    dir, runCommand: gitDouble({ dir, issueId: '176h' }), skipAudit: true,
  });
  assert.equal(merged.ok, false, `继承旧证词的 PASS 不得放行：${JSON.stringify(merged)}`);
  assert.equal(merged.code, 'REVIEW_PARTIAL');
});

test('#176 旧证词（at 早于本轮派单）→ recordReview 不采信（写侧漏清时的第二道）', async (t) => {
  const { upsertIssue } = await import('../lib/concerto-store.js');
  const { recordReview, stampReviewStart } = await import('../lib/concerto-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-review-stale-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = await gitCopy(dir);
  const old = '2026-01-01T00:00:00.000Z';
  const now = new Date().toISOString();
  // 第一轮钉住了（旧证词），第二轮派单了但写侧没清（模拟漏清 / 台账被手改）：
  // sessionLog 有更新的 reviewer 派单记录，reviewSandbox.at 还停在旧的那一轮。
  await upsertIssue(dir, {
    id: '176j', worktree: wt,
    sessionLog: [
      { id: 'r1', role: 'reviewer', mode: 'create', at: old },
      { id: 'r2', role: 'reviewer', mode: 'create', at: now },
    ],
    reviewSandbox: { mode: 'workspace-write', spawnBlocked: true, at: old },
  });
  await stampReviewStart(dir, '176j'); // 夹具没有真派审校，起点按副本现 HEAD 手记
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
  const { upsertIssue, loadIssues } = await import('../lib/concerto-store.js');
  const { recordLedger } = await import('../lib/concerto-dispatch-send.js');
  const { recordReview, stampReviewStart } = await import('../lib/concerto-review-record.js');
  const { dir, run } = setupRepo(t);
  const wt = await gitCopy(dir, 'copy');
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
  await stampReviewStart(dir, '183a'); // 夹具没有真派审校，起点按副本现 HEAD 手记（#194）
  const res = await recordReview(dir, '183a', {
    verdict: 'PASS', by: 'r2', byRole: 'reviewer', sessionId: 'r2', report: '只跑了 1 条\nTEST-COVERAGE: executed=1/5',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  // 锋利的那一刀在上面：本轮没事实 → review.sandbox 缺省（不是上一轮的 workspace-write），
  // 判读结论点名 NO_LEDGER；下面只补一句「闸也确实没放行」（skipTest 让覆盖率闸自己说话）。
  assert.equal(res.review.sandbox, undefined, '落账失败轮不得继承上一轮的沙箱证词');
  assert.match(res.sandboxFact, /NO_LEDGER:r2/, `事实结论要点名失败的那一轮：${res.sandboxFact}`);
  const merged = await mergeWorkspace({
    issue: { ...(await row()), review: res.review, write_scope: ['**'], status: 'REVIEW' },
    dir, runCommand: run({ id: '183a' }), skipAudit: true, skipTest: true,
  });
  assert.equal(merged.ok, false, `继承来的证词不得放行：${JSON.stringify(merged)}`);
  assert.equal(merged.code, 'REVIEW_PARTIAL');
});

test('#183 占位也写不成：回执明说「本轮事实不可判」，读侧仍按无事实处理', async (t) => {
  const { upsertIssue } = await import('../lib/concerto-store.js');
  const { recordLedger } = await import('../lib/concerto-dispatch-send.js');
  const { recordReview, stampReviewStart } = await import('../lib/concerto-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-no-ledger-both-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 这一轮之前台账里已有这行（上一轮留下的）：两次写全失败，行还停在上一轮的样子。
  const wt = await gitCopy(dir);
  await upsertIssue(dir, { id: '183b', title: 'x', worktree: wt });
  await stampReviewStart(dir, '183b');
  // 抛出的是**字符串**不是 Error：回执挂字段前必须先归一，否则 `Cannot create property … on string`
  // 会把原始失败原因整个顶掉（审校低危 #1）。
  const boom = async () => { throw 'LEDGER_WRITE_FAILED: 只读盘'; };
  await assert.rejects(
    () => recordLedger({
      dir, issueId: '183b', known: {}, childId: 'r9', mode: 'create', role: 'reviewer',
      issue: {}, folders: [], tags: [], worktree: wt, reviewSandbox: null, write: boom,
    }),
    (e) => {
      assert.match(String(e.factUnavailable?.reason), /占位也写不进/);
      assert.match(String(e.factUnavailable?.reason), /不可判/);
      assert.match(String(e.message), /只读盘/, `原始失败原因不能被顶掉：${e.message}`);
      return true;
    },
  );
  // 本轮在台账里一个字都没留下 → 读侧按「没有这一轮的派单记录」处理，不接手更早那份。
  const res = await recordReview(dir, '183b', {
    verdict: 'PASS', by: 'r9', byRole: 'reviewer', sessionId: 'r9', report: 'x',
  });
  assert.equal(res.review.sandbox, undefined);
  assert.match(res.sandboxFact, /^UNKNOWN:/, `判不了就要说判不了：${res.sandboxFact}`);
});

test('#183 正常两轮各拿自己那份：绑的是 sessionId，不是「最近一条」', async (t) => {
  const { loadIssues } = await import('../lib/concerto-store.js');
  const { recordLedger } = await import('../lib/concerto-dispatch-send.js');
  const { recordReview, stampReviewStart } = await import('../lib/concerto-review-record.js');
  const dir = mkdtempSync(join(tmpdir(), 'cs-per-round-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = await gitCopy(dir);
  const flow = (opts) => recordLedger({
    dir, issueId: '183c', mode: 'create', role: 'reviewer', issue: {}, folders: [], tags: [], worktree: wt, ...opts,
  });
  const row = async () => ((await loadIssues(dir)).issues ?? []).find((it) => it.id === '183c');

  await flow({ childId: 'r1', reviewSandbox: { mode: 'workspace-write', spawnBlocked: true }, known: {} });
  await stampReviewStart(dir, '183c');
  const first = await recordReview(dir, '183c', {
    verdict: 'PASS', by: 'r1', byRole: 'reviewer', sessionId: 'r1', report: 'ok\nTEST-COVERAGE: executed=0/5',
  });
  assert.deepEqual(first.review.sandbox, { mode: 'workspace-write', spawnBlocked: true }, first.sandboxFact);
  assert.match(first.sandboxFact, /^TRUSTED:/);

  await flow({ childId: 'r2', reviewSandbox: { mode: 'read-only', spawnBlocked: true }, known: await row() });
  await stampReviewStart(dir, '183c');
  const second = await recordReview(dir, '183c', {
    verdict: 'PASS', by: 'r2', byRole: 'reviewer', sessionId: 'r2', report: 'ok\nTEST-COVERAGE: executed=0/5',
  });
  assert.deepEqual(second.review.sandbox, { mode: 'read-only', spawnBlocked: true }, '第二轮拿到的是自己的档位');
});
