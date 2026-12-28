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
async function settleReviewer(issueId, { seedStart, status = 'REVIEW', seedReview, verdict = 'PASS', getIssue: getIssueImpl }) {
  const dir = await makeRepo();
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  // 预置一条既有的幽灵 sha 数组：结算失败那条路径不许把它改写成对象
  // （面板 web/src/App.jsx:1002 按数组展开，对象会让报告视图 TypeError）。
  await upsertIssue(dir, {
    id: issueId, title: 't', status, worktree: prepared.worktree, reviewUnverified: ['deadbeef'],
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
  // issue 字段必须显式给：否则 markChild 会从 cwd（...\worktrees\issue-187）回推出 187，
  // unmarkSettled 按归属校验会对不上而拒绝抹除，测试就变成在测别的规则了。
  markChild(reviewerId, { role: 'reviewer', issue: issueId, parentId: `p-${issueId}`, label: `issue:${issueId}` });
  const settles = [];
  const { handleChildEnd } = createChildEnd({
    ctx: { get: () => undefined, logger: { info() {}, debug() {}, warn() {} } },
    config: { autoMerge: false },
    CONCERTO_CHILDREN: new Map([[reviewerId, { dir, issueIds: [issueId] }]]),
    trackConcertoChild: () => {},
    executorFor: () => ({ adapter: 'fake', caps: {}, start: async () => ({ childId: 'x' }), send: async () => {}, list: async () => [], isLive: () => false }),
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async (...args) => { settles.push(args); },
    ...(getIssueImpl ? { getIssue: getIssueImpl } : {}),
  });
  let settleError = null;
  const settle = handleChildEnd({
    childId: reviewerId,
    // #397 起：完整报告要带覆盖率声明，否则结算侧会先回冲一次（那是另一条用例的事）。
    lastAssistantMessage: `审校完毕，全文见下。\n\nTEST-COVERAGE: executed=2/2\nVERDICT: ${verdict}`,
    stopReason: 'end_turn',
  }).catch((error) => { settleError = error; });
  await settle;
  return { dir, row: await getIssue(dir, issueId), settleError, reviewerId, autoMerged: settles.length };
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
    // 清理不能被跳过：登记还在盘上会让下一轮换绑判成 LIVE 冲突。
    assert.equal(markOf(reviewerId) ?? null, null, '会话登记必须已抹掉');
    // 抹除成功就不该有墓碑：墓碑是「抹不掉」时的覆盖层，两者不该同时出现。
    assert.equal(isTombstoned(reviewerId), false, '抹掉了就不许再留墓碑');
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
    assert.equal(markOf(reviewerId) ?? null, null, '会话登记必须已抹掉（清理不能被跳过）');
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
