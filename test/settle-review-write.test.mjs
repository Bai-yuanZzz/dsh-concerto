import './helpers/coordinate-home.mjs';
/**
 * #187：结算「解析出了 VERDICT，但 issue.review 没写进台账」这一轮必须**算失败**。
 *
 * 旧实现：`if (!rec.ok)` 只留 progress + reviewNote 就继续往下走，外层还有一只
 * `catch { /* 审校回写失败不影响主流程 *\/ }` 兜着 —— 台账看上去「结算过了」，报告正文却没了：
 * 事后连「它当时到底写了什么 PASS」都找不回来，也没人知道这一轮结算失败了。
 * 现在：原文落进 `reviewWriteFailed{at,reason,text}`（另起字段，`reviewUnverified` 保持 sha 数组形状），
 * 清理做完后整轮结算抛错（REVIEW_WRITE_FAILED）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild, markOf, isTombstoned } from '../lib/session-roles.js';
import { createChildEnd } from '../lib/index-child-end.js';
import { recordReview, buildReviewStart, MAX_REVIEW_HISTORY } from '../lib/concerto-review-record.js';
import { recordLedger } from '../lib/concerto-dispatch-send.js';
import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';

const MARKS_FILE = join(COORDINATE_DIR, 'marks.json');

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-settle-review-'));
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

/**
 * 起一套最小宿主环境，跑一次 reviewer 结算。@returns {{dir, row, reviewerId, settleError, autoMerged}}
 * `status` 是结算前单子的状态；`seedReview` 是上一轮留下的 review（函数形式可拿到副本 HEAD）。
 */
async function settleReviewer(issueId, { seedStart, status = 'REVIEW', seedReview, verdict = 'PASS', getIssue: getIssueImpl, rawText, reviewerChildId }) {
  const dir = await makeRepo();
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  // 预置一条既有的幽灵 sha 数组：结算失败那条路径不许把它改写成对象
  // （面板 web/src/App.jsx:1002 按数组展开，对象会让报告视图 TypeError）。
  await upsertIssue(dir, {
    id: issueId, title: 't', status, worktree: prepared.worktree, reviewUnverified: ['deadbeef'],
    // 台账上「这一轮被派来审的会话」（dispatch 自己写的归属，tools-concerto-dispatch.js:277）。
    ...(reviewerChildId ? { reviewerChildId } : {}),
    // APPROVING 是闸写出来的：连 approving{at,reason,risks} 一起种上，才测得到「放行作废要连记录一起清」。
    ...(status === 'APPROVING'
      ? { approving: { at: new Date().toISOString(), reason: 'APPROVAL_REQUIRED', risks: ['旧告警'] } }
      : {}),
  });
  if (seedStart) {
    // gate: safe cwd 是 mkdtemp 现建的仓库；命令是写死字面量
    const head = await runCommand(`git -C "${prepared.worktree}" rev-parse HEAD`, { cwd: prepared.worktree, timeoutMs: 60000 });
    assert.equal(head.code, 0, head.stderr);
    const headSha = String(head.stdout).trim();
    await upsertIssue(dir, {
      id: issueId,
      review: {
        startedAtSha: headSha,
        startedAt: new Date().toISOString(),
        ...(typeof seedReview === 'function' ? seedReview(headSha) : seedReview ?? {}),
      },
    });
  }
  clearMarks();
  const reviewerId = `rev-${issueId}`;
  const settles = [];
  const children = new Map();
  const { handleChildEnd } = createChildEnd({
    ctx: { get: () => undefined, logger: { info() {}, debug() {}, warn() {} } },
    config: { autoMerge: false },
    CONCERTO_CHILDREN: children,
    trackConcertoChild: () => {},
    executorFor: () => ({ adapter: 'fake', caps: {}, start: async () => ({ childId: 'x' }), send: async () => {}, list: async () => [], isLive: () => false }),
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async (...args) => { settles.push(args); },
    ...(getIssueImpl ? { getIssue: getIssueImpl } : {}),
  });
  // issue 字段必须显式给：否则 markChild 会从 cwd（...\worktrees\issue-187）回推出 187，
  // unmarkSettled 按归属校验会对不上而拒绝抹除，测试就变成在测别的规则了。
  // worktree 与生产派单一致（tools-concerto-dispatch 传 result.worktree）：#402 的二次结算
  // 要靠登记重建 (dir, issue)，没有 worktree 就重建不出台账目录。
  const attach = (childId) => {
    markChild(childId, {
      role: 'reviewer', issue: issueId, parentId: `p-${issueId}`, label: `issue:${issueId}`, worktree: prepared.worktree,
    });
    children.set(childId, { dir, issueIds: [issueId] });
  };
  const settleAs = async (childId, text) => {
    let error = null;
    await handleChildEnd({ childId, lastAssistantMessage: text, stopReason: 'end_turn' })
      .catch((e) => { error = e; });
    return error;
  };
  attach(reviewerId);
  // #397 起：完整报告要带覆盖率声明，否则结算侧会先回冲一次（那是另一条用例的事）。
  // rawText 给「故意不带声明」的用例留口子（#402 的二次结算用例第一轮就不带）。
  const settleError = await settleAs(reviewerId, rawText ?? `审校完毕，全文见下。\n\nTEST-COVERAGE: executed=2/2\nVERDICT: ${verdict}`);
  return {
    dir, issueId, row: await getIssue(dir, issueId), settleError, reviewerId, autoMerged: settles.length,
    settleAs, attach,
  };
}

function cleanup(dir) {
  clearMarks();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
}

// #187 反证：把 settleError 那段删掉（回到「只留 progress + reviewNote 就算结算成功」），这条必红。
test('#187 VERDICT 解析出来了但 issue.review 没落账 → 结算失败，原文进 reviewWriteFailed', async () => {
  // 让 recordReview 必失败：台账里没有 review.startedAtSha（派单没记起点）→ REVIEW_UNBOUND。
  const { dir, row, settleError, reviewerId } = await settleReviewer('187f', { seedStart: false });
  try {
    assert.ok(settleError, '这一轮结算必须失败（旧实现静默 return undefined）');
    assert.equal(settleError.code, 'REVIEW_WRITE_FAILED', `要带明确错误码：${settleError.code}`);
    assert.match(settleError.message, /REVIEW_UNBOUND/, '错误里要写清真实拒因');
    // 原文必须留档：没有它，「它当时写了什么 PASS」永远查不回来。
    assert.equal(row?.reviewWriteFailed?.text, '审校完毕，全文见下。\n\nTEST-COVERAGE: executed=2/2\nVERDICT: PASS', '报告正文原样落账');
    assert.match(String(row?.reviewWriteFailed?.reason ?? ''), /REVIEW_UNBOUND/, '留档要说清为什么没写进去');
    assert.ok(row?.reviewWriteFailed?.at, '留档要有时刻');
    assert.equal(Array.isArray(row?.reviewWriteFailed), false, '留档是对象，不是数组字段');
    // 反证：把这条留档塞回 reviewUnverified（对象进 sha 数组字段）→ 这条必红，
    // 面板按数组展开该字段（web/src/App.jsx:1002）会在命中 REVIEW_WRITE_FAILED 的单上 TypeError。
    assert.deepEqual(row?.reviewUnverified, ['deadbeef'], '既有 sha 数组字段形状不许动');
    assert.equal(row?.review, undefined, '没写进去就不许有 review 结论');
    assert.match(String(row?.reviewNote ?? ''), /审校结论未落账/, 'reviewNote 仍要提示（#194 的可见性不许回退）');
    const progress = (Array.isArray(row?.progress) ? row.progress : []).map((p) => String(p?.text ?? '')).join('\n');
    assert.match(progress, /审校结论未落账（REVIEW_UNBOUND）/, `progress 也要留痕：${progress}`);
    // #402：元角色结算后登记改「留档」不再抹除（留档才判得出这份结论是谁写的、二次结算才重建得出目录）。
    // 「清理不能被跳过」这条要求没变 —— 只是从「键消失」变成「键带上 settledAt 且仍挡复用」。
    assert.ok(markOf(reviewerId)?.settledAt, '元角色登记要留档（settledAt），不许再无痕抹掉');
    // 正常留档就不该有墓碑：墓碑是「连留档都失败」时的覆盖层，两者不该同时出现。
    assert.equal(isTombstoned(reviewerId), false, '正常留档就不许再留墓碑');
  } finally {
    cleanup(dir);
  }
});

test('#187 反向：结论正常落账时结算不许误判失败', async () => {
  const { dir, row, settleError, autoMerged } = await settleReviewer('187g', { seedStart: true });
  try {
    assert.equal(settleError, null, `正常落账不该抛：${settleError?.message}`);
    assert.equal(row?.review?.verdict, 'PASS', JSON.stringify(row?.review));
    // recordReview 成功时会顺手写一次 sha 核对结果（没有幽灵 sha 时是空数组）—— 那必须是数组，
    // 且失败留档不许落在同一个字段里。
    assert.equal(Array.isArray(row?.reviewUnverified), true, '正常落账时 reviewUnverified 仍是 sha 数组');
    assert.equal(row?.reviewWriteFailed, undefined, '没有失败就不该有留档');
    assert.equal(autoMerged, 1, 'PASS 之后仍走自动合并钩子（config.autoMerge=false 由它自己判）');
  } finally {
    cleanup(dir);
  }
});

// #330 复审：审校结算读台账抛错时不能被 catch 成 null 当成「不在 REVIEW」——
// 那会把合法审校结论只留一条「被忽略」进度就丢掉。必须走 REVIEW_WRITE_FAILED 留痕路径。
test('#330 审校结算读台账失败 → 不当成非 REVIEW，走 REVIEW_WRITE_FAILED 并保留审校原文', async () => {
  const boom = () => { throw new Error('ledger 瞬时读失败'); };
  const { dir, row, settleError, reviewerId } = await settleReviewer('330r', { seedStart: true, getIssue: boom });
  try {
    assert.ok(settleError, '读台账失败必须让这一轮结算失败（旧实现静默忽略结论、settleError=null）');
    assert.equal(settleError.code, 'REVIEW_WRITE_FAILED', `要带明确错误码：${settleError.code}`);
    assert.match(settleError.message, /读取台账失败|ledger 瞬时读失败/, '错误里要写清真实拒因');
    assert.equal(row?.reviewWriteFailed?.text, '审校完毕，全文见下。\n\nTEST-COVERAGE: executed=2/2\nVERDICT: PASS', '审校原文必须留档');
    assert.match(String(row?.reviewWriteFailed?.reason ?? ''), /读取台账失败/, '留档要说清为什么没写进去');
    assert.equal(row?.review?.verdict, undefined, '没读到台账不许乱写 review 结论（既有的 startedAt 事实保留）');
    const progress = (Array.isArray(row?.progress) ? row.progress : []).map((p) => String(p?.text ?? '')).join('\n');
    assert.match(progress, /审校结论未落账（REVIEW_WRITE_FAILED）/, `progress 也要留痕：${progress}`);
    assert.ok(markOf(reviewerId)?.settledAt, '会话登记必须留档结算（清理不能被跳过，#402）');
  } finally {
    cleanup(dir);
  }
});

// #187 派审校回执：草稿副本是 workspace-write，能写但起不了带管道的子进程 ——
// 旧文案「可写、能跑 demo」是假的（用户照它去跑 node --test 一定 EPERM）。
// 回执是模板字符串，驱动它要整个宿主 ctx；这里钉住源文件里那句话，防止假承诺被写回去。
test('#187 派审校回执不再承诺「能跑 demo」，改说子进程被拦 + 覆盖由测试闸补', () => {
  const src = readFileSync(new URL('../lib/tools-concerto-dispatch.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /能跑 demo/, '假承诺不许回来');
  assert.match(src, /走管道的子进程被内核拦/, '要说清到底拦的是什么');
  assert.match(src, /测试闸/, '要给出覆盖率的真正出口');
});

function progressText(row) {
  return (Array.isArray(row?.progress) ? row.progress : []).map((p) => String(p?.text ?? '')).join('\n');
}

// #376（#367 现场）：单子已 APPROVING（四道闸跑完、只等人工点头），派单又把 review 覆盖成起点标记
// `{startedAtSha, startedAt}`；结算时旧实现按「不在待合并区」把 PASS 整条丢掉 —— 主管以为审过了，
// 合并却报 REVIEW_REQUIRED，连烧两轮审校（约 40 分钟）才看明白。反证：把状态白名单加回去，这条必红。
test('#376 APPROVING 单上的审校结论必须落账，不许再「被忽略」', async () => {
  const { dir, row, settleError, autoMerged } = await settleReviewer('376a', { seedStart: true, status: 'APPROVING' });
  try {
    assert.equal(settleError, null, `结论落账不该让结算失败：${settleError?.message}`);
    assert.equal(row?.review?.verdict, 'PASS', `APPROVING 上的结论必须落盘：${JSON.stringify(row?.review)}`);
    assert.ok(row?.review?.headSha, '结论要绑住那棵树（headSha）');
    const progress = progressText(row);
    assert.doesNotMatch(progress, /被忽略/, `不许再出现「结论被忽略」：${progress}`);
    assert.match(progress, /已落账/, `要留一条落账进度：${progress}`);
    // 起点标记里没有上一轮的 headSha → 证明不了还是放行那一棵树 → 放行作废，退回待合并区重跑闸。
    assert.equal(row?.status, 'REVIEW', `证明不了同一棵树就必须退回 REVIEW：${row?.status}`);
    assert.equal(row?.approving, undefined, '作废的放行记录要一起清掉（否则旧 risks 会被当成这一轮的告警）');
    assert.equal(autoMerged, 0, 'APPROVING 上有人点头的流程，结算侧不自动合并');
  } finally {
    cleanup(dir);
  }
});

test('#376 同一棵树重审 PASS 不改状态：APPROVING 仍是 APPROVING', async () => {
  const { dir, row, settleError } = await settleReviewer('376b', {
    seedStart: true,
    status: 'APPROVING',
    seedReview: (headSha) => ({ verdict: 'PASS', by: 'rev-0', at: new Date().toISOString(), headSha }),
  });
  try {
    assert.equal(settleError, null, `重复审校不该让结算失败：${settleError?.message}`);
    assert.equal(row?.review?.verdict, 'PASS', JSON.stringify(row?.review));
    assert.equal(row?.status, 'APPROVING', `同 sha 的重复 PASS 不许把放行打掉：${row?.status}`);
    assert.match(progressText(row), /放行仍有效/, '要说清为什么状态没变');
  } finally {
    cleanup(dir);
  }
});

test('#376 换了树的 PASS 把 APPROVING 打回 REVIEW（点头作废）', async () => {
  const { dir, row, settleError } = await settleReviewer('376c', {
    seedStart: true,
    status: 'APPROVING',
    // 放行的是另一棵树（内容变了）→ 旧点头作废。反证：把 reviewVoidsApproval 改成恒 false，这条必红。
    seedReview: () => ({ verdict: 'PASS', by: 'rev-0', at: new Date().toISOString(), headSha: 'a'.repeat(40) }),
  });
  try {
    assert.equal(settleError, null, settleError?.message);
    assert.equal(row?.review?.verdict, 'PASS', JSON.stringify(row?.review));
    assert.equal(row?.status, 'REVIEW', `新 sha 的 PASS 必须退回待合并区：${row?.status}`);
    assert.match(progressText(row), /放行作废/, '要写清放行为什么没了');
  } finally {
    cleanup(dir);
  }
});

test('#376 同一棵树上的 FAIL 同样推翻放行（放行只因看到 PASS 才存在）', async () => {
  const { dir, row, settleError } = await settleReviewer('376d', {
    seedStart: true,
    status: 'APPROVING',
    verdict: 'FAIL',
    seedReview: (headSha) => ({ verdict: 'PASS', by: 'rev-0', at: new Date().toISOString(), headSha }),
  });
  try {
    assert.equal(settleError, null, `FAIL 也要正常落账：${settleError?.message}`);
    assert.equal(row?.review?.verdict, 'FAIL', JSON.stringify(row?.review));
    assert.equal(row?.status, 'REVIEW', `FAIL 必须把放行打掉、回到可返工的位置：${row?.status}`);
    assert.match(progressText(row), /推翻此前的放行/, '要说清是谁推翻了放行');
  } finally {
    cleanup(dir);
  }
});

// #402 现场：审校会话结算完，主管回头补一句 `TEST-COVERAGE: executed=…` 让它再结算一次（回冲机制的
// 第二条腿）。旧实现第二次结算时在飞表已删、登记也已被 unmarkSettled 抹掉，
// `entryFromMark` 判不出 (issue, dir) → 整轮「本轮结算跳过」，报告进了对话却永远进不了台账。
test('#402 同一审校会话二次结算 → 覆盖 review.report，上一轮报告留进 history', async () => {
  const { dir, row: first, reviewerId, settleAs, issueId } = await settleReviewer('402a', {
    seedStart: true,
    rawText: '审校完毕，全文见下。\n\nVERDICT: PASS',
  });
  try {
    assert.equal(first?.review?.verdict, 'PASS', JSON.stringify(first?.review));
    assert.doesNotMatch(String(first?.review?.report ?? ''), /TEST-COVERAGE/, '第一轮故意不带覆盖率声明');
    assert.equal(first?.review?.settles, 1, '第一轮记第 1 次结算');
    // 第二次结算：同一个会话、同一张单、同一棵树。
    const settleError = await settleAs(reviewerId, `补上覆盖率声明：\n\nTEST-COVERAGE: executed=3/3\n\nVERDICT: PASS`);
        const row = await getIssue(dir, issueId);
    assert.equal(settleError, null, `二次结算不该失败：${settleError?.message}`);
    assert.match(String(row?.review?.report ?? ''), /TEST-COVERAGE: executed=3\/3/, `新报告必须覆盖旧报告：${row?.review?.report}`);
    assert.equal(row?.review?.verdict, 'PASS');
    assert.equal(row?.review?.by, reviewerId, '作者身份保持同一个审校会话');
    assert.equal(row?.review?.settles, 2, `结算次数要往上记：${row?.review?.settles}`);
    // 覆盖不是丢弃：上一轮的结论原文必须还在台账里（谁说过什么，事后要查得到）。
    assert.equal(row?.review?.history?.length, 1, JSON.stringify(row?.review?.history));
    assert.equal(row.review.history[0].report, first.review.report, '历史里是第一轮原文');
    assert.equal(row?.reviewWriteFailed, undefined, '成功的二次结算不许留失败档');
  } finally {
    cleanup(dir);
  }
});

// 护栏②：已结算的审校结论只许**它自己**补写。换一个审校会话去覆盖 = 冒写别人的结论。
test('#402 换一个审校会话覆盖已结算的结论 → 拒 REVIEW_OWNED_BY_OTHER', async () => {
  const { dir, row: first, reviewerId, settleAs, attach, issueId } = await settleReviewer('402b', { seedStart: true });
  try {
    assert.equal(first?.review?.by, reviewerId);
    attach('rev-402b-other');
    const settleError = await settleAs('rev-402b-other', '我审了，\n\nVERDICT: FAIL');
    const row = await getIssue(dir, issueId);
    assert.equal(row?.review?.by, reviewerId, `结论作者不许被别会话顶掉：${row?.review?.by}`);
    assert.equal(row?.review?.verdict, 'PASS', '别人的 FAIL 不许覆盖已结算的 PASS');
    assert.match(String(row?.reviewWriteFailed?.reason ?? ''), /REVIEW_OWNED_BY_OTHER/, `拒因要写明归属：${row?.reviewWriteFailed?.reason}`);
    assert.equal(settleError?.code, 'REVIEW_WRITE_FAILED', '没写进台账这一轮就算失败（#187 同一条纪律）');
  } finally {
    cleanup(dir);
  }
});

// ── #412：重派审校只清本轮 verdict，不许连上一轮结论一起抹掉 ──────────────────────
// 走真实派单那一笔（recordLedger 的 reviewer 分支）+ 真实结算那一笔（recordReview）：
// 手搓一个 review 对象测不到「派单先把 verdict 清掉」这个现场，而洞就在那一步里。

/** 派第 N 轮审校（与生产同一次写入），返回它绑的树 sha。 */
async function dispatchReview(dir, issueId, sessionId) {
  const row = await getIssue(dir, issueId);
  // gate: safe cwd 是 mkdtemp 现建的仓库；命令是写死字面量
  const head = await runCommand(`git -C "${row.worktree}" rev-parse HEAD`, { cwd: row.worktree, timeoutMs: 60000 });
  assert.equal(head.code, 0, head.stderr);
  const sha = String(head.stdout).trim();
  await recordLedger({
    dir, issueId, issue: { id: issueId }, known: row, childId: sessionId, mode: 'session',
    role: 'reviewer', folders: ['src'], tags: [], worktree: row.worktree,
    reviewStart: buildReviewStart({ sha }),
  });
  // 派单链路紧跟着的那一笔归属（lib/tools-concerto-dispatch.js）：护栏① 认台账登记的本轮会话。
  await upsertIssue(dir, { id: issueId, reviewerChildId: sessionId });
  return sha;
}

/** 一张已进待合并区、副本就绪的单。 */
async function reviewRepo(issueId) {
  const dir = await makeRepo();
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  await upsertIssue(dir, { id: issueId, title: 't', status: 'REVIEW', worktree: prepared.worktree });
  return dir;
}

/** 结算一轮（结论盖在副本当前 HEAD 上）。 */
async function settleOnce(dir, issueId, sessionId, verdict) {
  const rec = await recordReview(dir, issueId, {
    verdict, by: sessionId, byRole: 'reviewer', sessionId, report: `${sessionId} 审过了。`, runCommand,
  });
  assert.equal(rec.ok, true, `${sessionId} 这一轮没落账：${rec.code} ${rec.reason ?? ''}`);
}

for (const verdict of ['PASS', 'FAIL']) {
  test(`#412 第 1 轮 ${verdict} → 重派审校：本轮没结论，上一轮 ${verdict} 留进 history`, async () => {
    const issueId = `412${verdict === 'PASS' ? 'a' : 'b'}`;
    const dir = await reviewRepo(issueId);
    try {
      const sha = await dispatchReview(dir, issueId, `rev-${issueId}-1`);
      await settleOnce(dir, issueId, `rev-${issueId}-1`, verdict);
      assert.equal((await getIssue(dir, issueId))?.review?.verdict, verdict, '第 1 轮结论得先落账，否则这条测的是别的');
      await dispatchReview(dir, issueId, `rev-${issueId}-2`);
      const review = (await getIssue(dir, issueId))?.review ?? {};
      // 半条命：清 verdict 是对的（合并闸按 REVIEW_REQUIRED 拒），错的是顺带把上一轮扔了。
      assert.equal(review.verdict, undefined, `重派后本轮没有结论：${JSON.stringify(review)}`);
      assert.equal(review.startedAtSha, sha, '起点是这一轮的树');
      assert.equal(review.history?.length, 1, JSON.stringify(review.history));
      assert.equal(review.history[0].verdict, verdict, '上一轮结论留在 history 里');
      assert.equal(review.history[0].by, `rev-${issueId}-1`, 'history 记的是第 1 轮那个会话');
      assert.equal(review.history[0].sha, sha, 'history 记着那份结论绑在哪棵树上');
    } finally {
      cleanup(dir);
    }
  });
}

test('#412 连派七轮：history 只留最近几条，顺序旧→新', async () => {
  const issueId = '412c';
  const dir = await reviewRepo(issueId);
  try {
    const settled = [];
    for (let round = 1; round <= 7; round += 1) {
      await dispatchReview(dir, issueId, `rev-${issueId}-${round}`);
      if (round === 7) break; // 第 7 轮只负责「派」，它自己还没有结论
      const verdict = round % 2 ? 'PASS' : 'FAIL';
      settled.push({ verdict, by: `rev-${issueId}-${round}` });
      await settleOnce(dir, issueId, `rev-${issueId}-${round}`, verdict);
    }
    const review = (await getIssue(dir, issueId))?.review ?? {};
    assert.equal(review.verdict, undefined, '重派后没有本轮结论');
    assert.equal(review.history?.length, MAX_REVIEW_HISTORY, `history 上限 ${MAX_REVIEW_HISTORY}：${JSON.stringify(review.history?.map((h) => h.verdict))}`);
    assert.deepEqual(review.history.map((h) => h.verdict), settled.slice(-MAX_REVIEW_HISTORY).map((s) => s.verdict), '旧→新，裁掉的是最老的那条');
    assert.deepEqual(review.history.map((h) => h.by), settled.slice(-MAX_REVIEW_HISTORY).map((s) => s.by), '顺序与作者都要对得上');
  } finally {
    cleanup(dir);
  }
});

// 护栏③：台账上那份结论绑的不是现在这棵树 → 同一个会话也不许把新结论盖上去。
test('#402 上一份结论绑的不是这棵树 → 拒 REVIEW_STALE', async () => {
  const { dir, row, settleError } = await settleReviewer('402c', {
    seedStart: true,
    // 起点 sha 与现在 HEAD 一致（区间没漂），但上一份结论自称审的是另一棵树。
    seedReview: () => ({ verdict: 'PASS', by: 'rev-402c', at: new Date().toISOString(), headSha: 'b'.repeat(40) }),
  });
  try {
    assert.equal(row?.review?.verdict, 'PASS');
    assert.equal(row?.review?.headSha, 'b'.repeat(40), '没落账就不许改绑到新树');
    assert.match(String(row?.reviewWriteFailed?.reason ?? ''), /REVIEW_STALE/, `拒因要写明是换树：${row?.reviewWriteFailed?.reason}`);
    assert.equal(settleError?.code, 'REVIEW_WRITE_FAILED', '没写进台账这一轮就算失败');
  } finally {
    cleanup(dir);
  }
});

// #402 返工的根因：`normalizeMark` 是白名单对象字面量，漏了 `settledAt`（以及 `provenance`），
// 于是盘上写过的值在「磁盘 → 内存」冷加载时被抹掉 —— 上面那几条护栏只在写它的同一个进程内有效，
// 插件一重载就静默退化回旧行为。反证：把 normalizeMark 里那两行删掉，这条必红。
test('#402 盘 → 内存冷加载不丢 settledAt/provenance：登记只在盘上时归属护栏照样生效', async () => {
  const issueId = '402d';
  const owner = 'rev-402d-owner';   // 上一轮那个已结算的审校会话，只存在于磁盘
  const dir = await makeRepo();
  try {
    const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    // gate: safe cwd 是 mkdtemp 现建的仓库；命令是写死字面量
    const head = await runCommand(`git -C "${prepared.worktree}" rev-parse HEAD`, { cwd: prepared.worktree, timeoutMs: 60000 });
    assert.equal(head.code, 0, head.stderr);
    const headSha = String(head.stdout).trim();
    await upsertIssue(dir, {
      id: issueId, title: 't', status: 'REVIEW', worktree: prepared.worktree,
      review: { startedAtSha: headSha, verdict: 'PASS', by: owner, at: new Date().toISOString(), headSha },
    });
    // 只写盘、不 markChild：这条登记在本进程的 MARKS 里从来不存在，
    // 下面每一次 markOf 都必须真的走一遍「读盘 → normalizeMark」。
    const settledAt = '2026-01-01T00:00:00.000Z';
    const before = (() => { try { return JSON.parse(readFileSync(MARKS_FILE, 'utf8')); } catch { return {}; } })();
    writeFileSync(MARKS_FILE, JSON.stringify({
      ...before,
      [owner]: {
        role: 'reviewer', issue: issueId, label: `issue:${issueId}`, worktree: prepared.worktree,
        settledAt, at: settledAt, provenance: 'typed',
      },
    }), 'utf8');
    // ① 归属护栏：换一个会话去改判已结算的结论 —— 冷加载读不到 settledAt 时这里会放行（旧行为）。
    const rec = await recordReview(dir, issueId, {
      verdict: 'FAIL', byRole: 'reviewer', by: 'rev-402d-other', sessionId: 'rev-402d-other',
      note: '改判', report: '我不同意上一位的结论。\n\nVERDICT: FAIL', runCommand,
    });
    assert.equal(rec.ok, false, `冷加载后也必须拒：${JSON.stringify(rec)}`);
    assert.equal(rec.code, 'REVIEW_OWNED_BY_OTHER', `拒因要写明归属：${rec.code} / ${rec.reason}`);
    // ② 往返本身：盘上写进去的字段，冷加载读回来一个都不许少。
    const cold = markOf(owner);
    assert.equal(cold?.settledAt, settledAt, 'settledAt 必须在盘 → 内存往返里活着');
    assert.equal(cold?.provenance, 'typed', 'provenance 同样不许在白名单里漏掉（typed 被洗成 host = 采纳的会话被当成宿主起的）');
    assert.equal(cold?.role, 'reviewer', '其余字段照旧');
    // 台账里那份结论不许被顶掉。
    const row = await getIssue(dir, issueId);
    assert.equal(row?.review?.by, owner, `结论作者不许被别会话顶掉：${row?.review?.by}`);
    assert.equal(row?.review?.verdict, 'PASS');
  } finally {
    cleanup(dir);
  }
});

// 审校一审的主缺陷：护栏① 原来只认「登记里带 settledAt 的那个会话」，而 dispatch 每轮审校都新建会话
// （`lib/concerto-dispatch-run.js` 元角色不复用），第 2 轮 reviewer 的 childId 必然 ≠ 第 1 轮 →
// 「FAIL → 返工 → 重派审校 → 第 2 轮 PASS」会被判成冒写、整轮不落账，合并闸永远等不到 PASS。
// 归属的**权威**是台账：dispatch 派审校时自己写 `reviewerChildId`（tools-concerto-dispatch.js），
// 所以登记的会话放行。反证：去掉那条 `dispatchedNow` 豁免，这条必红（settleError.code === REVIEW_WRITE_FAILED）。
test('#402 返工后重派审校：第 2 轮 PASS 必须落账（它正是台账登记的审校会话）', async () => {
  const first = await settleReviewer('402e', { seedStart: true, verdict: 'FAIL' });
  const { dir, settleAs, attach, issueId } = first;
  try {
    assert.equal(first.row?.review?.verdict, 'FAIL', JSON.stringify(first.row?.review));
    assert.equal(first.row?.review?.by, first.reviewerId);
    // 派第 2 轮审校时 dispatch 写的那一行归属；上一轮结论留在台账上（护栏① 判的正是这个现场）。
    const next = 'rev-402e-2';
    await upsertIssue(dir, { id: issueId, reviewerChildId: next });
    attach(next);
    const settleError = await settleAs(next, '返工改完，重审通过。\n\nTEST-COVERAGE: executed=3/3\nVERDICT: PASS');
    const row = await getIssue(dir, issueId);
    assert.equal(settleError, null, `重派审校的第 2 轮被拒了：${settleError?.message}`);
    assert.equal(row?.review?.verdict, 'PASS', JSON.stringify(row?.review));
    assert.equal(row?.review?.by, next, '结论作者换成第 2 轮的审校会话');
    assert.equal(row?.review?.settles, 2, `两次结算要数上来：${row?.review?.settles}`);
    assert.equal(row?.review?.history?.[0]?.verdict, 'FAIL', '上一轮 FAIL 要进 history（覆盖不是丢弃）');
    assert.equal(row?.status, 'REVIEW', 'PASS 之后仍在待合并区');
  } finally {
    cleanup(dir);
  }
});

// 同一道护栏的边界：豁免只给「台账登记的那个会话」。台账登记的是**另一轮**审校、第三方会话来盖 → 照旧拒。
test('#402 台账登记的是另一轮审校：第三方会话冒写仍拒 REVIEW_OWNED_BY_OTHER', async () => {
  const { dir, row: first, reviewerId, settleAs, attach, issueId } = await settleReviewer('402f', {
    seedStart: true, reviewerChildId: 'rev-402f-dispatched',
  });
  try {
    assert.equal(first?.review?.by, reviewerId);
    attach('rev-402f-intruder');
    const settleError = await settleAs('rev-402f-intruder', '我看过了，\n\nVERDICT: FAIL');
    const row = await getIssue(dir, issueId);
    assert.equal(row?.review?.by, reviewerId, `结论作者不许被第三方顶掉：${row?.review?.by}`);
    assert.equal(row?.review?.verdict, 'PASS', '第三方的 FAIL 不许覆盖已结算的 PASS');
    assert.match(String(row?.reviewWriteFailed?.reason ?? ''), /REVIEW_OWNED_BY_OTHER/, `拒因要写明归属：${row?.reviewWriteFailed?.reason}`);
    assert.equal(settleError?.code, 'REVIEW_WRITE_FAILED', '没写进台账这一轮就算失败（#187 同一条纪律）');
  } finally {
    cleanup(dir);
  }
});
