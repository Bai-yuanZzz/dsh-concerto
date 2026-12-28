import './helpers/coordinate-home.mjs';
/**
 * #397：审校 PASS 缺 `TEST-COVERAGE: executed=<n>/<m>` 行时，结算侧先回冲一次
 * （向**同一**审校会话要那一行），而不是把一份有效结论连同那行字一起丢掉。
 *
 * 旧行为：PASS 照常落账，合并闸判 REVIEW_NO_COVERAGE 拒 —— 评审做完了、结论也给了，
 * 却因为少一行机器可解析的声明整轮作废（#394 连丢两轮，最后靠主管 skipReview 放行）。
 * 新行为：第一次结算只落 `review.bounce{at,reason}` + 发一条补行请求，verdict 不入账；
 * 第二次结算带行 → 正常入账并补 `resolvedAt/secondPass`；仍缺行 → 按现行为落 verdict 并记
 * `unresolved:true`（合并闸的拒绝文案据此点出「已试过一次」）。回冲次数恒为 1。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild } from '../lib/session-roles.js';
import { createChildEnd } from '../lib/index-child-end.js';

const REPORT_NO_COVERAGE = '问题：无\n做法：看过 diff\nVERDICT: PASS';
const REPORT_WITH_COVERAGE = '问题：无\n做法：看过 diff\nTEST-COVERAGE: executed=2/2\nVERDICT: PASS';

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-coverage-bounce-'));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  for (const args of ['add -A', '-c user.name=t -c user.email=t@t commit -q -m base']) {
    // gate: safe cwd 是同目录 mkdtemp，args 是写死字面量
    const r = await runCommand(`git -C "${dir}" ${args}`, { cwd: dir, timeoutMs: 60000 });
    assert.equal(r.code, 0, `git ${args} 失败：${r.stderr}`);
  }
  return dir;
}

/** 建一条在待合并区的单，并把审校起点（startedAtSha）盖好 —— recordReview 认这个起点。 */
async function seedIssue(dir, issueId) {
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  await upsertIssue(dir, { id: issueId, title: 't', status: 'REVIEW', worktree: prepared.worktree });
  // gate: safe cwd 是 prepareIssue 现建的副本；命令写死
  const head = await runCommand(`git -C "${prepared.worktree}" rev-parse HEAD`, { cwd: prepared.worktree, timeoutMs: 60000 });
  assert.equal(head.code, 0, head.stderr);
  await upsertIssue(dir, {
    id: issueId,
    review: { startedAtSha: String(head.stdout).trim(), startedAt: new Date().toISOString() },
  });
}

/**
 * 跑一次 reviewer 结算。`sent` 收集发给审校会话的补行请求（父→子 sendMessage 通道）。
 * @returns {Promise<object>} 结算后的台账行
 */
async function settleOnce({ dir, issueId, reviewerId, report, sent }) {
  clearMarks();
  markChild(reviewerId, { role: 'reviewer', issue: issueId, parentId: `p-${issueId}`, label: `issue:${issueId}` });
  const subagents = {
    sendMessage: async (parent, childId, content) => {
      sent.push({ parentId: parent?.id, childId: String(childId), text: String(content?.[0]?.text ?? '') });
    },
  };
  const { handleChildEnd } = createChildEnd({
    ctx: {
      get: (name) => (name === 'subagents' ? subagents : name === 'agents' ? { get: (id) => ({ id }) } : undefined),
      logger: { info() {}, debug() {}, warn() {} },
    },
    config: { autoMerge: false },
    CONCERTO_CHILDREN: new Map([[reviewerId, { dir, issueIds: [issueId] }]]),
    trackConcertoChild: () => {},
    executorFor: () => null,
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async () => {},
  });
  await handleChildEnd({ childId: reviewerId, lastAssistantMessage: report, stopReason: 'end_turn' });
  return getIssue(dir, issueId);
}

function cleanup(dir) {
  clearMarks();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
}

test('#397 缺 TEST-COVERAGE 的 PASS：先回冲（verdict 不入账 + 给审校会话发一条补行请求）', async () => {
  const dir = await makeRepo();
  const issueId = '397a';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    await seedIssue(dir, issueId);
    const row = await settleOnce({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent });

    assert.equal(row?.review?.verdict, undefined, `回冲这一轮不许落 verdict：${JSON.stringify(row?.review)}`);
    assert.equal(row?.review?.bounce?.reason, 'NO_COVERAGE_LINE', 'bounce 要写明原因');
    assert.ok(row?.review?.bounce?.at, 'bounce 要有时刻');
    // 起点标记必须还在：下一轮 recordReview 靠它判「审的是同一棵树」。
    assert.ok(row?.review?.startedAtSha, '回冲不许把审校起点一起冲掉');

    assert.equal(sent.length, 1, `只发一条补行请求：${JSON.stringify(sent)}`);
    assert.equal(sent[0].childId, reviewerId, '必须回冲**同一**审校会话，不是另派一个');
    assert.equal(sent[0].parentId, `p-${issueId}`, '走父→子 sendMessage 通道');
    // 命令串要锚定：只补这一行，不许改结论。
    assert.match(sent[0].text, /^合并闸要求/, '开口就说清是谁在拒');
    assert.match(sent[0].text, /TEST-COVERAGE: executed=<[^>]+>\/<[^>]+>/, '给出确切的行格式');
    assert.match(sent[0].text, /不要改/, '必须点明只补这一行、别改其余');

    const progress = (Array.isArray(row?.progress) ? row.progress : []).map((p) => String(p?.text ?? '')).join('\n');
    assert.match(progress, /已回冲审校会话补这一行/, `progress 要留痕：${progress}`);
  } finally {
    cleanup(dir);
  }
});

test('#397 第二次结算带行：正常入账，bounce 留 resolvedAt，且不再发第二条请求', async () => {
  const dir = await makeRepo();
  const issueId = '397b';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    await seedIssue(dir, issueId);
    await settleOnce({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent });
    const row = await settleOnce({ dir, issueId, reviewerId, report: REPORT_WITH_COVERAGE, sent });

    assert.equal(row?.review?.verdict, 'PASS', `补上行就按普通 PASS 入账：${JSON.stringify(row?.review)}`);
    assert.equal(row?.review?.bounce?.reason, 'NO_COVERAGE_LINE', 'bounce 保留为审计痕迹');
    assert.ok(row?.review?.bounce?.resolvedAt, '补上了要记 resolvedAt');
    assert.equal(row?.review?.bounce?.secondPass, true, '第二次结算的痕迹');
    assert.equal(sent.length, 1, `回冲次数恒为 1：${JSON.stringify(sent)}`);
  } finally {
    cleanup(dir);
  }
});

test('#397 第二次仍缺行：按现行为落 verdict 并记 unresolved，回冲次数仍为 1', async () => {
  const dir = await makeRepo();
  const issueId = '397c';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    await seedIssue(dir, issueId);
    await settleOnce({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent });
    const row = await settleOnce({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent });

    // 口径不变：结论照旧落账，由合并闸判 REVIEW_NO_COVERAGE（不是这里放宽）。
    assert.equal(row?.review?.verdict, 'PASS', `落空 verdict 仍要留档：${JSON.stringify(row?.review)}`);
    assert.equal(row?.review?.bounce?.unresolved, true, '试过却没补上要标未收敛');
    assert.equal(row?.review?.bounce?.resolvedAt, undefined, '没补上就不会有 resolvedAt');
    assert.equal(sent.length, 1, `不许反复回冲：${JSON.stringify(sent)}`);

    // 合并闸的拒绝文案要承认「已经试过一次」——否则人以为没人管过。
    const src = readFileSync(new URL('../lib/concerto-gates-merge.js', import.meta.url), 'utf8');
    assert.match(src, /已尝试回冲一次/, 'REVIEW_NO_COVERAGE 文案缺回冲说明');
  } finally {
    cleanup(dir);
  }
});

test('#397 正常路径（报告有这行）：零变化，不产生 review.bounce、不发消息', async () => {
  const dir = await makeRepo();
  const issueId = '397d';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    await seedIssue(dir, issueId);
    const row = await settleOnce({ dir, issueId, reviewerId, report: REPORT_WITH_COVERAGE, sent });

    assert.equal(row?.review?.verdict, 'PASS', JSON.stringify(row?.review));
    assert.equal(row?.review?.bounce, undefined, '有行就不该有 bounce 痕迹');
    assert.equal(sent.length, 0, '不打无谓的补行请求');
  } finally {
    cleanup(dir);
  }
});
