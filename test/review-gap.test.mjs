import './helpers/coordinate-home.mjs';
/**
 * #200：审校会话崩溃被写成 `review.verdict="FAIL"` —— 没审 ≠ 判负。
 *
 * 判据全是结构化的：`review.verdict` 只来自报告最后一行 `VERDICT: PASS|FAIL`；
 * 没拿到结论（会话崩了 / 没写 VERDICT / 写了解析不出）只落 `reviewGaps[]`，
 * 合并闸与回执说「审校未完成，重派审校」，不许说「审校未通过」。
 *
 * 现场样本是 `.Concerto/issues/198.json`：审校会话 `cs-198-mxgb7ukj-r` 的 run 直接失败，
 * 台账却留下 `verdict:"FAIL"` + `note:"审校会话失败：子 Agent 的 run 失败了"`。
 * 第二个用例就是把它重放一遍（stopReason=error、助理没有任何输出）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue, mergeWorkspace, resolveReviewerOutcome } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild } from '../lib/session-roles.js';
import { createChildEnd } from '../lib/index-child-end.js';
import { stopReasonText } from '../lib/dispatch.js';

async function git(cwd, args) {
  // gate: safe cwd 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码串，不接用户输入
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return r;
}

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-review-gap-'));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m base');
  return dir;
}

function cleanup(dir) {
  clearMarks();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
}

async function waitFor(pred, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

// ---------------------------------------------------------------------------
// ① 纯函数：三种「没审」都要给出 gap，且都不给 verdict
// ---------------------------------------------------------------------------
test('#200 resolveReviewerOutcome：会话失败 / 没写 VERDICT / 写了解析不出 —— 都不判 FAIL', () => {
  const crashed = resolveReviewerOutcome({
    failure: '子 Agent 的 run 失败了', stopReason: 'error', report: '', sessionId: 'cs-198-mxgb7ukj-r',
  });
  assert.equal(crashed.verdict, null, '会话崩了不许写 verdict');
  assert.equal(crashed.gap.reason, 'session-failed');
  assert.equal(crashed.gap.stopReason, 'error', 'stopReason 要落进 gap，方便人查是崩在哪');
  assert.equal(crashed.gap.sessionId, 'cs-198-mxgb7ukj-r');
  assert.match(crashed.note, /未完成/);
  assert.match(crashed.note, /不是 FAIL/);

  const missing = resolveReviewerOutcome({ report: '我看了代码，感觉还行。' });
  assert.equal(missing.verdict, null);
  assert.equal(missing.gap.reason, 'verdict-missing');

  const unparsed = resolveReviewerOutcome({ report: '问题：无\n做法：看过\nVERDICT: MAYBE' });
  assert.equal(unparsed.verdict, null);
  assert.equal(unparsed.gap.reason, 'verdict-unparsed', '「写错了」和「没写」要能分开');

  const audit = resolveReviewerOutcome({ failure: '子 Agent 的 run 失败了', stopReason: 'error', kind: 'audit' });
  assert.equal(audit.verdict, null, '审计会话崩了同样不许当否决票（那会 AUDIT_FAILED 否掉合并）');
  assert.equal(audit.gap.reason, 'session-failed');
  assert.match(audit.note, /审计未完成/);
});

test('#200 回归：报告写了 VERDICT 就是结论，会话最后怎么退出都不改它', () => {
  // 会话异常退出但报告里有明确结论 → 照旧 PASS/FAIL（#153/#174 的既有路径）。
  assert.equal(resolveReviewerOutcome({ failure: '子 Agent 的 run 失败了', stopReason: 'error', report: 'VERDICT: FAIL' }).verdict, 'FAIL');
  assert.equal(resolveReviewerOutcome({ stopReason: 'end_turn', report: '正文\nVERDICT: PASS' }).verdict, 'PASS');
  assert.equal(resolveReviewerOutcome({ stopReason: 'end_turn', report: 'VERDICT: PASS' }).gap, null);
});

test('#200 收口：正常收尾（end_turn / 无 stopReason）没写 VERDICT → verdict-missing，不是 session-failed', () => {
  // 中#2：`end_turn` 曾被 stopReasonText 当成异常，把「没写结论」误标成「会话崩了」。
  for (const stopReason of ['end_turn', 'completed', undefined]) {
    const res = resolveReviewerOutcome({ failure: stopReasonText(stopReason), stopReason, report: '看过了，没意见。' });
    assert.equal(res.verdict, null);
    assert.equal(res.gap.reason, 'verdict-missing', `stopReason=${stopReason} 应算正常收尾`);
  }
  // 真崩照旧是 session-failed，两者的区分不能被这次收口抹平。
  const crashed = resolveReviewerOutcome({ failure: stopReasonText('error'), stopReason: 'error', report: '看过了。' });
  assert.equal(crashed.gap.reason, 'session-failed');
});

// ---------------------------------------------------------------------------
// ② 真实结算：把 198 的现场重放一遍
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// ④ #449：「写错了」与「没写」的分界线只有解析侧一份
// ---------------------------------------------------------------------------
test('#449 gap.reason：行中的 VERDICT 也算「写了」，记 verdict-unparsed 而不是 verdict-missing', () => {
  // 报告把结论收在一句里、或值写错 —— parseVerdict 采信不了，但这明显是「写了没解析出」，不是「压根没写」。
  // 红证：把 bounce 换回自己那份行首锚定正则（`^[ \t>*`#_-]*VERDICT`）→ 头一条报告变 verdict-missing，这里红。
  // 值一律取「任何版本的 parser 都认不出」的写法（不写 PASS/FAIL/通过），这样 #447 放宽采信边界后这几条仍然解析不出。
  for (const report of ['问题：无\n结论：VERDICT: 我还没看完', '> VERDICT: ???', '看完了。`VERDICT: PASSED`']) {
    const res = resolveReviewerOutcome({ stopReason: 'end_turn', report });
    assert.equal(res.verdict, null, `解析不出来就不许给结论：${report}`);
    assert.equal(res.gap.reason, 'verdict-unparsed', `报告里有 VERDICT 字样就该说「解析不出」：${report}`);
    assert.match(res.note, /解析不出/, `措辞也要跟着 reason 走：${res.note}`);
  }
  // 反向：通篇没有 VERDICT 字样的才是「没写」。
  assert.equal(resolveReviewerOutcome({ report: '看过了，没意见。' }).gap.reason, 'verdict-missing');
});

test('#200 审校会话崩了：台账不写 review.verdict，只落 reviewGaps + reviewNote + progress', async () => {
  const dir = await makeRepo();
  const issueId = '20001';
  const REVIEWER = 'cs-198-mxgb7ukj-r';
  try {
    const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    await upsertIssue(dir, { id: issueId, title: 't', status: 'REVIEW', worktree: prepared.worktree });

    clearMarks();
    markChild(REVIEWER, { role: 'reviewer', label: `issue:${issueId}`, issue: issueId, repo: dir });
    const calls = { start: 0, send: 0 };
    const executor = {
      adapter: 'fake',
      caps: {},
      start: async () => { calls.start += 1; return { childId: 'nope' }; },
      send: async () => { calls.send += 1; },
      list: async () => [],
      isLive: () => false,
    };
    const CONCERTO_CHILDREN = new Map([[REVIEWER, { dir, issueIds: [issueId] }]]);
    const { handleChildEnd } = createChildEnd({
      ctx: { get: () => undefined, logger: { info() {}, debug() {}, warn() {} } },
      config: { autoMerge: false },
      CONCERTO_CHILDREN,
      trackConcertoChild: () => {},
      executorFor: () => executor,
      makeMemoryFor: () => (async () => ''),
      autoMergeAfterPass: async () => {},
    });

    // 198 的原样：run 失败，助理没有任何输出。
    handleChildEnd({ childId: REVIEWER, lastAssistantMessage: '', stopReason: 'error' });

    let row;
    // 等到 gap、reviewNote、progress 三样都落齐（它们是三次独立的台账写，别只看第一样）。
    assert.equal(await waitFor(async () => {
      row = await getIssue(dir, issueId);
      return Array.isArray(row?.reviewGaps) && row.reviewGaps.length > 0
        && Boolean(row.reviewNote) && Boolean(row.progress?.length);
    }), true, `应落下 reviewGaps + reviewNote + progress，实际：${JSON.stringify(row)}`);

    assert.equal(row.review, undefined, '没审过就不许有 review 字段 —— 这正是 198 的病');
    assert.equal(row.reviewGaps.length, 1);
    const gap = row.reviewGaps[0];
    assert.equal(gap.kind, 'review');
    assert.equal(gap.reason, 'session-failed');
    assert.equal(gap.stopReason, 'error');
    assert.equal(gap.sessionId, REVIEWER, 'gap 要能指回是哪次会话');
    assert.ok(gap.at, 'gap 要有时间');
    assert.match(String(row.reviewNote ?? ''), /审校未完成/);
    assert.match(String(row.reviewNote ?? ''), /不是 FAIL/);
    const lastProgress = String(row.progress?.at(-1)?.text ?? '');
    assert.match(lastProgress, /审校未完成/, `progress 也要留痕：${JSON.stringify(row.progress)}`);
    assert.equal(row.status, 'REVIEW', '状态不变：没审过就别装成审完了');
    assert.equal(calls.start + calls.send, 0, '没有 FAIL 就不打回实现者');
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// ③ 合并闸与回执：说「审校未完成」，不说「审校未通过」
// ---------------------------------------------------------------------------
test('#200 合并闸：只有 reviewGaps 时拒合并的理由是「审校未完成，重派审校」', async () => {
  const dir = await makeRepo();
  const issueId = '20002';
  try {
    const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    await upsertIssue(dir, { id: issueId, title: 't', status: 'REVIEW', worktree: prepared.worktree });
    // 走真实写盘路径落 gap（不手改 json）。
    const { recordReviewGap } = await import('../lib/concerto-dispatch.js');
    const rec = await recordReviewGap(dir, issueId, {
      reason: 'session-failed', stopReason: 'error', sessionId: 'cs-198-mxgb7ukj-r', note: '审校未完成：会话异常结束',
    });
    assert.equal(rec.ok, true, JSON.stringify(rec));
    assert.equal(rec.field, 'reviewGaps');

    const row = await getIssue(dir, issueId);
    const res = await mergeWorkspace({ issue: row, dir, runCommand });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'REVIEW_REQUIRED');
    assert.match(res.reason, /审校未完成/, `理由要说「未完成」：${res.reason}`);
    assert.doesNotMatch(res.reason, /审校结论是 FAIL/, '没人给出过 FAIL，不许这么说');
    assert.match(res.reason, /重派一次审校即可/, '要给出路：重派审校，而不是「先改代码」');
    assert.match(res.reason, /cs-198-mxgb7ukj-r/, '回执要能指回崩掉的那次会话');
    // gap 是「没审」，不是「驳回」：跳过审校的留痕原因仍是 missing。
    const after = await getIssue(dir, issueId);
    assert.equal(after.review, undefined);
    assert.equal(after.status, 'REVIEW', '被拒合并不改状态');
  } finally {
    cleanup(dir);
  }
});

test('#200 recordReviewGap：追加不覆盖，并且不动 verdict 字段', async () => {
  const dir = await makeRepo();
  try {
    const { recordReviewGap } = await import('../lib/concerto-dispatch.js');
    await upsertIssue(dir, { id: '20003', title: 't', status: 'REVIEW' });
    await recordReviewGap(dir, '20003', { reason: 'session-failed', stopReason: 'error' });
    await recordReviewGap(dir, '20003', { reason: 'verdict-missing' });
    const row = await getIssue(dir, '20003');
    assert.deepEqual(row.reviewGaps.map((g) => g.reason), ['session-failed', 'verdict-missing'], '两条都要留下');
    assert.equal(row.review, undefined);
    const missing = await recordReviewGap(dir, '99999', { reason: 'session-failed' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'NO_ISSUE');
  } finally {
    cleanup(dir);
  }
});
