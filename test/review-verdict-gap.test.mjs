import './helpers/coordinate-home.mjs';
/**
 * #437：审校跑了却没解析到 `VERDICT:` —— 结论不许静默蒸发。
 *
 * 现场是 #435：审校会话正常收尾，最终答复写的是「报告在正文里，完整报告与 VERDICT 在我的最终答复里」，
 * 结算解析不到 `VERDICT:` 行 → 以前台账什么也不落，报告随会话一起消失，`code_merge` 只回一句
 * 「没有审校结论」，主管既看不出它跑过、也不知道它说了什么，只能重派。
 *
 * 三条判据（都是结构化的，不看字面运气）：
 *   ① 最终文本落盘（`runtime/reviews/<单号>-<会话>.md`），gap 带 `sha` / `textPath` / `tail`；
 *   ② 有真结论的那一轮不落盘、不喊人（别把噪声塞进注意力通道）；
 *   ③ 合并闸回执区分「没派过审校」与「派了没给结论」，后者把路径与尾部摆出来。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue, mergeWorkspace } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild } from '../lib/session-roles.js';
import { createChildEnd, outgoingVerdictText } from '../lib/index-child-end.js';
import { reviewTextDir } from '../lib/concerto-review-record.js';
import { parseVerdict } from '../lib/concerto-review-parse.js';
import { resolveReviewerOutcome } from '../lib/concerto-review-bounce.js';
import { startJob, settleJob, jobPath } from '../lib/concerto-jobs.js';

async function git(cwd, args) {
  // gate: safe cwd 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码串，不接用户输入
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return r.stdout ?? '';
}

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-review-verdict-gap-'));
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

/** 起一个 reviewer 结算（注入 raiseAttention 探针，其余照真实路径走）。 */
function reviewerEnd({ dir, issueId, childId, raiseAttention }) {
  const CONCERTO_CHILDREN = new Map([[childId, { dir, issueIds: [issueId] }]]);
  const { handleChildEnd } = createChildEnd({
    ctx: { get: () => undefined, logger: { info() {}, debug() {}, warn() {} } },
    config: { autoMerge: false },
    CONCERTO_CHILDREN,
    trackConcertoChild: () => {},
    executorFor: () => ({
      adapter: 'fake',
      caps: {},
      start: async () => ({ childId: 'nope' }),
      send: async () => {},
      list: async () => [],
      isLive: () => false,
    }),
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async () => {},
    raiseAttention,
  });
  return handleChildEnd;
}

// 435 的现场：正文说报告在别处，最后一行不是 VERDICT。
const SUMMARY_WITHOUT_VERDICT = [
  '审校做完了，副本干净，两处细节没问题。',
  '完整报告与 VERDICT 在我的最终答复里。',
].join('\n');

// ---------------------------------------------------------------------------
// ① 没结论：落盘 + gap 证据 + 喊人
// ---------------------------------------------------------------------------
test('#437 审校没写出 VERDICT：最终文本落盘，gap 带 path/tail/sha，并向注意力通道喊一次', async () => {
  const dir = await makeRepo();
  const issueId = '43701';
  const REVIEWER = 'cs-437-noverdict';
  try {
    const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const sha = (await git(prepared.worktree, 'rev-parse HEAD')).trim();
    await upsertIssue(dir, {
      id: issueId,
      title: 't',
      status: 'REVIEW',
      worktree: prepared.worktree,
      review: { startedAtSha: sha, startedAt: new Date().toISOString() },
    });

    clearMarks();
    markChild(REVIEWER, { role: 'reviewer', label: `issue:${issueId}`, issue: issueId, repo: dir });

    const raised = [];
    const handleChildEnd = reviewerEnd({
      dir, issueId, childId: REVIEWER,
      raiseAttention: (payload) => { raised.push(payload); return { ok: true, event: { id: 'a1' } }; },
    });
    handleChildEnd({ childId: REVIEWER, lastAssistantMessage: SUMMARY_WITHOUT_VERDICT, stopReason: 'end_turn' });

    let row;
    // 喊人排在落账之后，所以条件里带上它 —— 只等 gap 会在 push 之前就断言。
    assert.equal(await waitFor(async () => {
      row = await getIssue(dir, issueId);
      return Array.isArray(row?.reviewGaps) && row.reviewGaps.length > 0
        && Boolean(row.reviewGaps[0].textPath) && raised.length > 0;
    }), true, `应落下带 textPath 的 gap 并喊一次人，实际 gap=${JSON.stringify(row?.reviewGaps)} raised=${raised.length}`);

    const gap = row.reviewGaps[0];
    assert.equal(gap.reason, 'verdict-missing', '正常收尾没写那行 —— 这是 verdict-missing，不是会话崩了');
    assert.equal(gap.sha, sha, 'gap 要记审的是哪棵树（review.startedAtSha）');
    assert.ok(existsSync(gap.textPath), `落盘文件应存在：${gap.textPath}`);
    assert.equal(readFileSync(gap.textPath, 'utf8').trimEnd(), SUMMARY_WITHOUT_VERDICT, '落盘的必须是原文，不是摘要');
    assert.ok(String(gap.textPath).endsWith(join('reviews', `${issueId}-${REVIEWER}.md`)), `路径要能指回是哪一轮审校：${gap.textPath}`);
    assert.match(String(gap.tail), /VERDICT 在我的最终答复里/u, `尾部要给到那几句：${gap.tail}`);
    assert.equal(row.review?.verdict, undefined, '没结论就不许写 verdict —— 结论只能来自 VERDICT 行');

    assert.equal(raised.length, 1, '要恰好喊一次（重派是靠人看回执，不靠刷屏）');
    assert.equal(raised[0].kind, 'gate-unverified', '「闸判不了，要人看」，不是 review-failed（那不是判负）');
    assert.equal(raised[0].subject, `review:#${issueId}`);
    assert.match(String(raised[0].reason), /不是判负/, `喊人的理由要说清不是判负：${raised[0].reason}`);
    assert.match(String(raised[0].reason), /VERDICT 在我的最终答复里/u, '喊人时也带上尾部，省一次翻文件');
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// ② 有真结论：不落盘、不喊人
// ---------------------------------------------------------------------------
test('#437 审校写出了 VERDICT: PASS：不落盘、不喊人（注意力通道别被正常轮次污染）', async () => {
  const dir = await makeRepo();
  const issueId = '43702';
  const REVIEWER = 'cs-437-pass';
  try {
    const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const sha = (await git(prepared.worktree, 'rev-parse HEAD')).trim();
    await upsertIssue(dir, {
      id: issueId,
      title: 't',
      status: 'REVIEW',
      worktree: prepared.worktree,
      review: { startedAtSha: sha, startedAt: new Date().toISOString() },
    });

    clearMarks();
    markChild(REVIEWER, { role: 'reviewer', label: `issue:${issueId}`, issue: issueId, repo: dir });

    const raised = [];
    const handleChildEnd = reviewerEnd({
      dir, issueId, childId: REVIEWER,
      raiseAttention: (payload) => { raised.push(payload); return { ok: true }; },
    });
    const report = ['审过了，副本干净。', 'TEST-COVERAGE: executed=2/2', 'VERDICT: PASS'].join('\n');
    handleChildEnd({ childId: REVIEWER, lastAssistantMessage: report, stopReason: 'end_turn' });

    let row;
    assert.equal(await waitFor(async () => {
      row = await getIssue(dir, issueId);
      return String(row?.review?.verdict ?? '') !== '';
    }), true, `应回写 review.verdict，实际：${JSON.stringify(row)}`);

    assert.equal(row.review.verdict, 'PASS');
    assert.equal(raised.length, 0, '有结论的一轮不喊人');
    const archive = join(reviewTextDir(), `${issueId}-${REVIEWER}.md`);
    assert.equal(existsSync(archive), false, `有结论就没必要留档：${archive}`);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// ③ 合并闸回执：三种情形不许混成一句话
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// ④ #439：四个来源场景
//   ① 结算文本有 VERDICT      → 用它，来源 settlement-text
//   ② 结算文本没有、消息正文有 → 用它，来源 session-message（报告走 message 通道的现场）
//   ③ 两边都有但相反          → 一个都不写，落 gap 说明冲突 + 喊人（二选一就是把 FAIL 洗成 PASS）
//   ④ 两边都没有              → 仍是 #437 原路径（落盘 + gap + 喊人）
// ---------------------------------------------------------------------------
/** 建一张 REVIEW 单 + reviewer 登记，返回 { dir, sha, handleChildEnd, raised }。 */
async function reviewFixture(issueId, reviewerId) {
  const dir = await makeRepo();
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const sha = (await git(prepared.worktree, 'rev-parse HEAD')).trim();
  await upsertIssue(dir, {
    id: issueId,
    title: 't',
    status: 'REVIEW',
    worktree: prepared.worktree,
    review: { startedAtSha: sha, startedAt: new Date().toISOString() },
  });
  clearMarks();
  markChild(reviewerId, { role: 'reviewer', label: `issue:${issueId}`, issue: issueId, repo: dir });
  const raised = [];
  const handleChildEnd = createChildEnd({
    ctx: { get: () => undefined, logger: { info() {}, debug() {}, warn() {} } },
    config: { autoMerge: false },
    CONCERTO_CHILDREN: new Map([[reviewerId, { dir, issueIds: [issueId] }]]),
    trackConcertoChild: () => {},
    executorFor: () => ({
      adapter: 'fake', caps: {}, start: async () => ({ childId: 'nope' }), send: async () => {},
      list: async () => [], isLive: () => false,
    }),
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async () => {},
    raiseAttention: (payload) => { raised.push(payload); return { ok: true, event: { id: 'a1' } }; },
  }).handleChildEnd;
  return { dir, sha, handleChildEnd, raised };
}

test('#439 ① 结算文本里有 VERDICT：用它，来源记 settlement-text', async () => {
  const issueId = '43901';
  const REVIEWER = 'cs-439-settle';
  const { dir, handleChildEnd, raised } = await reviewFixture(issueId, REVIEWER);
  try {
    const report = ['审过了，副本干净。', 'TEST-COVERAGE: executed=2/2', 'VERDICT: PASS'].join('\n');
    handleChildEnd({ childId: REVIEWER, lastAssistantMessage: report, stopReason: 'end_turn' });

    let row;
    assert.equal(await waitFor(async () => {
      row = await getIssue(dir, issueId);
      return String(row?.review?.verdict ?? '') !== '';
    }), true, `应回写 review.verdict，实际：${JSON.stringify(row?.review)}`);

    assert.equal(row.review.verdict, 'PASS');
    assert.equal(row.review.verdictSource, 'settlement-text', '结算文本给的结论要标清来源');
    assert.equal(raised.length, 0, '有结论的一轮不喊人');
  } finally {
    cleanup(dir);
  }
});

test('#439 ② 结算文本只有一句「已发给你」、VERDICT 在消息正文里：从消息通道取结论', async () => {
  const issueId = '43902';
  const REVIEWER = 'cs-439-message';
  const { dir, handleChildEnd, raised } = await reviewFixture(issueId, REVIEWER);
  try {
    // 现场：审校把完整报告 send_message 给主管，收尾只回一句「报告已发给你」。
    const settlement = '报告已通过消息发给你了。';
    const sessionText = ['审完了，两处细节没问题。', 'TEST-COVERAGE: executed=2/2', 'VERDICT: PASS'].join('\n');
    handleChildEnd({ childId: REVIEWER, lastAssistantMessage: settlement, stopReason: 'end_turn', sessionText });

    let row;
    assert.equal(await waitFor(async () => {
      row = await getIssue(dir, issueId);
      return String(row?.review?.verdict ?? '') !== '';
    }), true, `消息正文里的结论应被采纳，实际：${JSON.stringify(row?.review)} gaps=${JSON.stringify(row?.reviewGaps)}`);

    assert.equal(row.review.verdict, 'PASS');
    assert.equal(row.review.verdictSource, 'session-message', '必须标成消息通道来源，别冒充结算文本');
    assert.equal(raised.length, 0, '捡到真结论就不喊人');
    const copy = join(reviewTextDir(), `${issueId}-${REVIEWER}-message.md`);
    assert.ok(existsSync(copy), `消息正文要留一份带出处的副本：${copy}`);
    assert.match(readFileSync(copy, 'utf8'), /VERDICT: PASS/u, '副本里要能看见那条结论');
  } finally {
    cleanup(dir);
  }
});

test('#439 ③ 结算文本说 PASS、消息正文说 FAIL：两边都不采信，落冲突 gap 并喊人', async () => {
  const issueId = '43903';
  const REVIEWER = 'cs-439-conflict';
  const { dir, sha, handleChildEnd, raised } = await reviewFixture(issueId, REVIEWER);
  try {
    handleChildEnd({
      childId: REVIEWER, lastAssistantMessage: ['审过了。', 'VERDICT: PASS'].join('\n'), stopReason: 'end_turn',
      sessionText: ['复审补一句。', 'VERDICT: FAIL'].join('\n'),
    });

    let row;
    assert.equal(await waitFor(async () => {
      row = await getIssue(dir, issueId);
      return Array.isArray(row?.reviewGaps) && row.reviewGaps.length > 0
        && String(row.reviewGaps[0].textPath ?? '') !== '' && raised.length > 0;
    }), true, `应落冲突 gap 并喊人，实际 gaps=${JSON.stringify(row?.reviewGaps)} raised=${raised.length}`);

    assert.equal(row.review?.verdict, undefined, '冲突时不写 verdict —— 挑一个就是把 FAIL 洗成 PASS');
    const gap = row.reviewGaps[0];
    assert.equal(gap.reason, 'verdict-conflict');
    assert.equal(gap.sha, sha, 'gap 要记审的是哪棵树');
    assert.match(String(gap.note), /审校结论冲突/u, `要写清是冲突：${gap.note}`);
    assert.match(String(gap.note), /-message\.md/u, '要指到消息正文那份留档');
    assert.ok(existsSync(gap.textPath), `结算文本仍要留档：${gap.textPath}`);
    assert.ok(existsSync(join(reviewTextDir(), `${issueId}-${REVIEWER}-message.md`)), '消息正文也要留档，两份摆在人面前');
    assert.equal(raised[0].subject, `review:#${issueId}`);
    assert.match(String(raised[0].reason), /冲突/u, `喊人要说清冲突：${raised[0].reason}`);
  } finally {
    cleanup(dir);
  }
});

test('#439 ④ 结算文本和消息正文都没有 VERDICT：走 #437 原路径（落盘 + gap + 喊人）', async () => {
  const issueId = '43904';
  const REVIEWER = 'cs-439-neither';
  const { dir, handleChildEnd, raised } = await reviewFixture(issueId, REVIEWER);
  try {
    handleChildEnd({
      childId: REVIEWER, lastAssistantMessage: SUMMARY_WITHOUT_VERDICT, stopReason: 'end_turn',
      sessionText: '报告见上，没有结论行。', // 有消息也不算数：没有 `VERDICT:` 就不许编一个出来
    });

    let row;
    assert.equal(await waitFor(async () => {
      row = await getIssue(dir, issueId);
      return Array.isArray(row?.reviewGaps) && row.reviewGaps.length > 0
        && Boolean(row.reviewGaps[0].textPath) && raised.length > 0;
    }), true, `应落 gap 并喊人，实际 gaps=${JSON.stringify(row?.reviewGaps)} raised=${raised.length}`);

    assert.equal(row.review?.verdict, undefined, '没结论就不写 verdict');
    assert.equal(row.reviewGaps[0].reason, 'verdict-missing', '仍是「没写那行」，不是冲突');
    assert.ok(existsSync(row.reviewGaps[0].textPath), '最终文本照常落盘');
    assert.equal(raised.length, 1, '喊一次人');
  } finally {
    cleanup(dir);
  }
});

test('#439 ⑤ 写文件不是发送：`write` 的 content 里带 VERDICT 一律不收（否则能凭空造 PASS）', () => {
  // 审校实测的反证：白名单里的 `content` 与 `write` 的参数撞名，抄一段任务书的模板就成了一条结论 ——
  // 结算文本没结论时它会变成 verdict，冲突保护还不触发。
  const writeCall = (args) => ({ type: 'tool/call', data: { name: 'write', arguments: JSON.stringify(args) } });
  const borrowed = '任务书要求：\n最后一行只写\nVERDICT: PASS';
  assert.equal(outgoingVerdictText(writeCall({ file_path: 'notes.md', content: borrowed })), '',
    '带 file_path 的写盘参数是落盘，不是往外发');
  assert.equal(outgoingVerdictText(writeCall({ path: 'notes.md', content: borrowed })), '',
    'path 形态同样忽略');
  // 反向对照：真正的发送通道（没有文件路径）照旧收 —— 别把 #439 的主路径一起关掉。
  assert.equal(outgoingVerdictText({ type: 'tool/call', data: { name: 'send_message', arguments: JSON.stringify({ message: borrowed }) } }),
    borrowed, '发送通道不受影响');
});

test('#437 合并回执：派过审校但没给结论 —— 说清它跑过、把留档路径与尾部摆出来', async () => {
  const dir = await makeRepo();
  const issueId = '43703';
  try {
    const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    await upsertIssue(dir, {
      id: issueId,
      title: 't',
      status: 'REVIEW',
      worktree: prepared.worktree,
      reviewerChildId: 'cs-437-merge',
      review: { startedAtSha: 'deadbee', startedAt: new Date().toISOString() },
    });

    const { recordReviewGap } = await import('../lib/concerto-dispatch.js');
    const textPath = join(reviewTextDir(), `${issueId}-cs-437-merge.md`);
    const rec = await recordReviewGap(dir, issueId, {
      reason: 'verdict-missing',
      sessionId: 'cs-437-merge',
      note: '审校未完成（verdict-missing）：没给出结论',
      sha: 'deadbee',
      textPath,
      tail: '完整报告与 VERDICT 在我的最终答复里。',
    });
    assert.equal(rec.ok, true, JSON.stringify(rec));

    const row = await getIssue(dir, issueId);
    const res = await mergeWorkspace({ issue: row, dir, runCommand });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'REVIEW_REQUIRED');
    assert.match(res.reason, /审校未完成/, `口径仍是「未完成」：${res.reason}`);
    assert.match(res.reason, /没有 `VERDICT:` 行/, '要说清它缺的是那行结论，不是别的东西');
    assert.match(res.reason, /cs-437-merge/, '要能指回那一次会话');
    assert.match(res.reason, /deadbee/, '要报出审的是哪棵树');
    assert.match(res.reason, new RegExp(textPath.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')), '回执要给出留档路径');
    assert.match(res.reason, /VERDICT 在我的最终答复里/u, '回执要带上尾部 —— 那句话正是要人一眼看到的证据');
    assert.doesNotMatch(res.reason, /审校结论是 FAIL/, '没人给出过 FAIL，不许这么说');

    // 删掉 gap（模拟「派过审校但连 gap 都没落」）：仍不许退回「没派过审校」。
    await upsertIssue(dir, { id: issueId, reviewGaps: [] });
    const bare = await getIssue(dir, issueId);
    const res2 = await mergeWorkspace({ issue: bare, dir, runCommand });
    assert.equal(res2.code, 'REVIEW_REQUIRED');
    assert.match(res2.reason, /派过审校/, `起点在就只能说「跑过」：${res2.reason}`);
    assert.doesNotMatch(res2.reason, /账本里没有审校结论/, '派过就说派过，别把现场抹成「没跑」');
    assert.match(res2.reason, /cs-437-merge/, '仍要指回那一次会话');
  } finally {
    cleanup(dir);
  }
});

test('#447 ① 结论写在同一行的句末（`…已发给 lead。**VERDICT: PASS**`）：照样落账，不许判成没结论', async () => {
  const issueId = '44701';
  const REVIEWER = 'cs-447-inline';
  const { dir, handleChildEnd, raised } = await reviewFixture(issueId, REVIEWER);
  try {
    // 现场原样（`cs-435-my9o3f9c-2u`，结算时间与 gap 同一毫秒）：最终答复 485 字，
    // 第一行是 `#435 审校完成，报告已发给 lead。**VERDICT: PASS**` —— 行首锚定把它判成「没结论」。
    const settlement = [
      '#435 审校完成，报告已发给 lead。**VERDICT: PASS**',
      '',
      '- 闸只装了一半的洞已证实',
      'TEST-COVERAGE: executed=3/3',
    ].join('\n');
    handleChildEnd({ childId: REVIEWER, lastAssistantMessage: settlement, stopReason: 'end_turn' });

    let row;
    assert.equal(await waitFor(async () => {
      row = await getIssue(dir, issueId);
      return String(row?.review?.verdict ?? '') !== '';
    }), true, `句末结论也要落账，实际：${JSON.stringify(row?.review)} gaps=${JSON.stringify(row?.reviewGaps)}`);

    assert.equal(row.review.verdict, 'PASS');
    assert.equal(row.review.verdictSource, 'settlement-text', '来自结算文本，别标成消息通道');
    assert.equal(raised.length, 0, '有真结论就不喊人');
    // #447 观测：结算到底递了什么，落一份原件（形状 + 两份文本）。
    const observation = join(reviewTextDir(), `${issueId}-${REVIEWER}-observation.md`);
    assert.ok(existsSync(observation), `结算观测要落盘：${observation}`);
    assert.match(readFileSync(observation, 'utf8'), /"reportLen": \d+/u, '观测里要有结算文本长度');
  } finally {
    cleanup(dir);
  }
});

test('#447 ② 句中的 VERDICT 字样（格式模板 / 引用旧结论）依旧不采信：不写 verdict、走 gap', async () => {
  const issueId = '44702';
  const REVIEWER = 'cs-447-quote';
  const { dir, handleChildEnd, raised } = await reviewFixture(issueId, REVIEWER);
  try {
    // 放宽到句末边界不等于「全文里出现过就算」：模板语法与转述都要继续判成没结论，
    // 否则一段抄来的任务书就能凭空造出一个 PASS。
    // #449：句中引用旧结论 = 写了 VERDICT 标记但解析不出（`verdict-unparsed`），不是「压根没写」——
    // 两个 reason 都指向「重派一次审校」，但措辞精度只能由解析侧那一份判据决定。
    const settlement = [
      '格式：VERDICT: PASS|FAIL（最后一行只写这个）',
      '',
      '正文引用旧结论 VERDICT: PASS 那行不算数。',
    ].join('\n');
    handleChildEnd({ childId: REVIEWER, lastAssistantMessage: settlement, stopReason: 'end_turn' });

    let row;
    assert.equal(await waitFor(async () => {
      row = await getIssue(dir, issueId);
      return Array.isArray(row?.reviewGaps) && row.reviewGaps.length > 0 && raised.length > 0;
    }), true, `应落 gap 并喊人，实际 gaps=${JSON.stringify(row?.reviewGaps)} raised=${raised.length}`);

    assert.equal(row.review?.verdict, undefined, '句中的字样不许变成结论');
    assert.equal(row.reviewGaps[0].reason, 'verdict-unparsed');
    assert.equal(raised.length, 1, '喊一次人');
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// ⑤ #447 复审：采信边界收窄到「一路延续到行尾」+ 四个消费者各一条断言
// ---------------------------------------------------------------------------
// 这三句是审校用 `node --input-type=module` 直接 import `parseVerdict` 打出来的假阳性：
// 句式都长得像「引用旧结论」，实际是「本轮我没给结论」。放宽必须同时证「哪些仍不采信」。
const NOT_VERDICTS = [
  '上一轮结论是 PASS。VERDICT: PASS 那行是旧的，本轮我没给结论。',
  '上一轮我判了 FAIL。VERDICT: FAIL 之后又补了件，本轮未出结论。',
  '标签写在任务书里。VERDICT: PASS|FAIL',
];

test('#447 ③ 采信边界：续写的字样逐条不算结论，行尾结论才算', () => {
  for (const text of NOT_VERDICTS) assert.equal(parseVerdict(text), null, `不许采信：${text}`);
  assert.equal(parseVerdict('#435 审校完成，报告已发给 lead。**VERDICT: PASS**'), 'PASS', '行尾句末结论要采信');
  assert.equal(parseVerdict('#445 审校完成 · VERDICT: FAIL'), 'FAIL', '同一行 `·` 之后的结论要采信');
  assert.equal(parseVerdict('正文\nVERDICT: PASS'), 'PASS', '独占一行照旧');
  assert.equal(parseVerdict('**VERDICT: PASS**.  '), 'PASS', '尾部 `**` 与句号照旧容忍');
  assert.equal(parseVerdict('VERDICT: PASS 那行是上一轮的'), null, '行尾续写说明同样不采信（宁可判没结论）');
});

test('#447 ④ 四个消费者同源：审校 / 审计 / job 结算 / 回冲 都按同一份采信边界', async () => {
  // 审校（concerto-review-bounce 的 resolveReviewerOutcome，review 与 audit 共用同一个解析）
  assert.equal(resolveReviewerOutcome({ report: NOT_VERDICTS[0] }).verdict, null);
  assert.equal(resolveReviewerOutcome({ report: '#435 审校完成。**VERDICT: PASS**' }).verdict, 'PASS');
  // 审计
  assert.equal(resolveReviewerOutcome({ kind: 'audit', report: NOT_VERDICTS[2] }).verdict, null);
  assert.equal(resolveReviewerOutcome({ kind: 'audit', report: '审计完成。VERDICT: FAIL' }).verdict, 'FAIL');
  // 回冲：会话中途失败 + 正文只引用旧结论 → `failure` 分支必须轮得到（不许先判出结论）
  const failed = resolveReviewerOutcome({
    failure: '子会话异常结束：boom', stopReason: 'error', report: NOT_VERDICTS[0],
  });
  assert.equal(failed.verdict, null, '引用旧结论不许把会话失败洗成 PASS');
  assert.equal(failed.gap?.reason, 'session-failed');
  // job 结算（lib/concerto-jobs.js:186）
  const { jobId } = await startJob({ issueId: '44703', role: 'auditor', prompt: '审它', startedAt: '2026-03-01T00:00:00.000Z' });
  await settleJob({ jobId, role: 'auditor', report: NOT_VERDICTS[1] });
  const job = JSON.parse(readFileSync(jobPath(jobId), 'utf8'));
  assert.equal(job.verdict, null, 'job 结算同一份边界');
  assert.equal(job.status, 'unknown', '没结论就是 unknown，不是 done');
});
