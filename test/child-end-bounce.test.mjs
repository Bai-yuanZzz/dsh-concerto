import './helpers/coordinate-home.mjs';
/**
 * #153：`bounceToImplementer` 在子会话**已经建出**之后，`markChild` / `trackConcertoChild`
 * 失败不得被吞成「打回失败」。判据是「会话是否已建出」这条事实，不是错误码串。
 *
 * 走真实路径：handleChildEnd 收到 reviewer 的 `VERDICT: FAIL` → bounceToImplementer →
 * dispatchIssue（注入假 executor，仅起会话不真起进程）→ 建出 childId 后记账。
 * 三档断言：登记失败仍回传 id 并 track；track 也失败 → 明说「未登记，需人工认领」；
 * 无侵入时正常打回。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild, markOf, unmarkChild, isTombstoned } from '../lib/session-roles.js';
import { createChildEnd } from '../lib/index-child-end.js';

async function git(cwd, args) {
  // gate: safe cwd 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码串，不接用户输入
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return r;
}

// #194/#187：审校起点 sha —— 生产里派单记这一笔；夹具不记，recordReview 会判 REVIEW_UNBOUND 不落账。
async function seedReviewStart(dir, issueId, worktree) {
  const sha = String((await git(worktree, 'rev-parse HEAD')).stdout).trim();
  await upsertIssue(dir, { id: issueId, review: { startedAtSha: sha, startedAt: new Date().toISOString() } });
  return sha;
}

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-child-end-'));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m base');
  return dir;
}

/**
 * 起一套最小环境，跑一次 reviewer FAIL 触发的 bounce。
 * @param {{taken:boolean, trackFails:boolean}} opts
 */
async function runBounce(issueId, { taken, trackFails, seedReview, dirtyCopy, startThrows }) {
  const dir = await makeRepo();
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  await upsertIssue(dir, { id: issueId, title: 't', status: 'REVIEW', worktree: prepared.worktree });
  // #201：上一轮派单记下的起点（review.startedAtSha）—— bounce 之后它必须还在。
  let seededSha = '';
  if (seedReview === 'current') {
    seededSha = String((await git(prepared.worktree, 'rev-parse HEAD')).stdout).trim();
    await upsertIssue(dir, { id: issueId, review: { startedAtSha: seededSha, startedAt: new Date().toISOString() } });
  } else if (seedReview) {
    await upsertIssue(dir, { id: issueId, review: seedReview });
  }
  if (!seededSha) {
    // #194：没有起点的结论会被 recordReview 判 REVIEW_UNBOUND 直接不落账，这些用例测的是 bounce
    // 不是起点，所以替生产的派单把起点补上。
    seededSha = String((await git(prepared.worktree, 'rev-parse HEAD')).stdout).trim();
    await upsertIssue(dir, {
      id: issueId,
      review: {
        ...(seedReview && typeof seedReview === 'object' ? seedReview : {}),
        startedAtSha: seededSha,
        startedAt: new Date().toISOString(),
      },
    });
  }
  // #201：脏副本 → recordReview 必然失败（REVIEW_DIRTY_COPY），用来走「结论没落账」那条分支。
  if (dirtyCopy) writeFileSync(join(prepared.worktree, 'src-dirty.txt'), 'DIRTY\n');

  clearMarks();
  const newChildId = `cs-taken-${issueId}`;
  if (taken) {
    // 把将建出的 childId 预先登记给另一张单 → bounce 里的 markChild 必抛 MARK_NAME_TAKEN
    markChild(newChildId, { role: 'worker', label: 'issue:9999', worktree: join(dir, '.Concerto', 'worktrees', 'issue-9999') });
  }
  const REVIEWER = `rev-${issueId}`;
  const parent = { id: `p-${issueId}`, session: { header: { cwd: dir } } };
  markChild(REVIEWER, { role: 'reviewer', parentId: parent.id, label: `issue:${issueId}` });

  const executor = {
    adapter: 'fake',
    caps: {},
    // #201：会话可能「建出后才抛」（执行器异常上带 childId）—— 回执照样带 id，计数要推进。
    start: async () => {
      if (!startThrows) return { childId: newChildId };
      const err = new Error('start boom');
      err.childId = newChildId;
      throw err;
    },
    send: async () => {},
    list: async () => [],
    isLive: () => false,
  };
  const tracked = [];
  const CONCERTO_CHILDREN = new Map([[REVIEWER, { dir, issueIds: [issueId] }]]);
  const { handleChildEnd } = createChildEnd({
    ctx: {
      get: (svc) => (svc === 'agents' ? { get: (id) => (id === parent.id ? parent : null) } : undefined),
      logger: { info() {}, debug() {}, warn() {} },
    },
    config: { autoMerge: false },
    CONCERTO_CHILDREN,
    trackConcertoChild: (...args) => { if (trackFails) throw new Error('track boom'); tracked.push(args); },
    executorFor: () => executor,
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async () => {},
  });

  // handleChildEnd 是旁路异步：它把 promise 交回来，等它就等于等链路真实落定（#198）——
  // 不再按墙钟轮询台账：全量并发下链路没失败，只是被 git 子进程与调度拖过了固定预算。
  // #187：结论没落账时它会 reject（REVIEW_WRITE_FAILED）；夹具把那个拒绝收下来，
  // 各条用例断言各自关心的东西（bounce 照样发生），不把拒绝当成测试失败。
  let settleRejection = null;
  try {
    await handleChildEnd({ childId: REVIEWER, lastAssistantMessage: 'VERDICT: FAIL', stopReason: 'end_turn' });
  } catch (error) {
    settleRejection = error;
  }
  const row = await getIssue(dir, issueId);
  return { dir, worktree: prepared.worktree, row, tracked, newChildId, seededSha, settleRejection };
}

function cleanup(dir) {
  clearMarks();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
}

test('#153 markChild 撞 MARK_NAME_TAKEN：回执带 childId + 登记失败，且仍 trackConcertoChild', async () => {
  const { dir, row, tracked, newChildId } = await runBounce('95301', { taken: true, trackFails: false });
  try {
    assert.ok(row?.reviewNote, `应落下 reviewNote，实际：${JSON.stringify(row)}`);
    assert.match(row.reviewNote, new RegExp(newChildId), '回执必须回传已建出的 childId');
    // #197：这条键已被别的单登记，台账补记现在也会被拒（CHILD_ID_FOREIGN），回执先报台账再报登记 ——
    // 断言钉住「说的是登记被拒（MARK_NAME_TAKEN）」，不钉它的措辞与先后。
    assert.match(row.reviewNote, /MARK_NAME_TAKEN/, '必须明确说是登记被拒（MARK_NAME_TAKEN）');
    assert.doesNotMatch(row.reviewNote, /打回失败/, '不许吞成「打回失败」');
    assert.equal(tracked.length, 1, 'trackConcertoChild 不许被跳过');
    assert.equal(tracked[0][0], newChildId, 'track 的正是已建出的会话');
    // 这条键归属别的单 → 台账补记被拒（CHILD_ID_FOREIGN），dispatchIssue 整体回「未确认」。
    // #201 裁定：会计数 —— 会话确实建出来了，这一轮返工预算就是花掉了；旧口径（回执 ok=false 就不计数）
    // 会让打回上限永不触发。台账没落账这件事由上面的 CHILD_ID_FOREIGN 断言钉住，不能靠计数 0 表达。
    assert.match(row.reviewNote, /CHILD_ID_FOREIGN/, '台账补记必须点明是跨单（CHILD_ID_FOREIGN）被拒');
    assert.equal(row.review?.bounces, 1, '会话已建出就算一轮（#201），台账没落账由回执码表达');
  } finally {
    cleanup(dir);
  }
});

test('#153 trackConcertoChild 也失败：回执明说「会话 <id> 未登记，需人工认领」', async () => {
  const { dir, row, newChildId } = await runBounce('95302', { taken: false, trackFails: true });
  try {
    assert.ok(row?.reviewNote, `应落下 reviewNote，实际：${JSON.stringify(row)}`);
    assert.match(row.reviewNote, new RegExp(newChildId), '回执必须回传 childId');
    assert.match(row.reviewNote, /未登记/, '必须说未登记');
    assert.match(row.reviewNote, /人工认领/, '必须提示需人工认领');
  } finally {
    cleanup(dir);
  }
});

// #227 审校发现 3：结算被拒（报告里有编造的 sha）时，链路仍把 issue.report 当「处理结果」
// 回写 GitHub 评论 —— 幽灵 sha 于是对外可见。被拒的那一轮不许发。
test('#227 结算被拒（幽灵 sha）⇒ 不把报告回写 GitHub 评论', async () => {
  const dir = await makeRepo();
  const issueId = '22701';
  const WORKER = `w-${issueId}`;
  try {
    const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    // 工作区级 GitHub 源：loadSessionGithub 会回退读 <dir>/.Concerto/github.json。
    writeFileSync(join(dir, '.Concerto', 'github.json'), JSON.stringify({ repo: 'o/r' }));
    markChild(WORKER, { role: 'worker', issue: issueId, repo: dir, worktree: prepared.worktree });
    await upsertIssue(dir, {
      id: issueId, title: 't', folders: ['src'], status: 'RUNNING', worktree: prepared.worktree,
      childId: WORKER, role: 'worker', source: 'github', githubNumber: '7',
    });
    const calls = [];
    const { handleChildEnd } = createChildEnd({
      ctx: { get: () => undefined, logger: { info() {}, debug() {}, warn() {} } },
      config: { autoMerge: false },
      CONCERTO_CHILDREN: new Map([[WORKER, { dir, issueIds: [issueId] }]]),
      trackConcertoChild: () => {},
      executorFor: () => ({ adapter: 'fake', caps: {}, start: async () => ({}), send: async () => {}, list: async () => [], isLive: () => false }),
      makeMemoryFor: () => (async () => ''),
      autoMergeAfterPass: async () => {},
      writeBackIssue: async (args) => { calls.push(args); return {}; },
    });
    await handleChildEnd({ childId: WORKER, lastAssistantMessage: '改完，提交 8a6c4f0，npm test 全绿。', stopReason: 'completed' });
    const row = await getIssue(dir, issueId);
    assert.equal(row.status, 'RUNNING', '幽灵 sha ⇒ 结算被拒，status 不前移');
    assert.deepEqual(row.reportUnverified, ['8a6c4f0'], '幽灵 sha 留档');
    assert.equal(calls.length, 0, '被拒报告不许回写 GitHub 评论（幽灵 sha 不得对外可见）');
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// #201：结算那侧的两处 fail-open
// ---------------------------------------------------------------------------

test('#201 结论没落账（脏副本）：不返工不消耗 bounces，上一轮的 startedAtSha 不被 `{verdict:FAIL}` 盖掉', async () => {
  const { dir, seededSha, row, settleRejection } = await runBounce('20101', { taken: false, trackFails: false, seedReview: 'current', dirtyCopy: true });
  try {
    assert.ok(seededSha, '夹具前提：起点 sha 记下来了');
    assert.equal(settleRejection?.code, 'REVIEW_WRITE_FAILED', `结论没写进台账就必须让结算失败：#187 ${settleRejection?.message ?? '（没有拒绝）'}`);
    // 结论没落账的原因记在 progress / reviewWriteFailed（#326：落账失败不算一轮 FAIL，不返工、不消耗 bounces）
    const progress = Array.isArray(row.progress) ? row.progress.map((p) => String(p?.text ?? '')).join('\n') : '';
    assert.match(progress, /REVIEW_DIRTY_COPY/, `回执要写清结论没落账的原因：${progress}`);
    assert.equal(row.review?.startedAtSha, seededSha, '起点 sha 必须还在（旧实现被 verdict:FAIL 整块盖掉）');
    assert.equal(row.review?.bounces ?? 0, 0, '结论没落账不消耗打回轮次（rec.ok 才是门槛）');
    assert.match(String(row.reviewWriteFailed?.reason ?? ''), /REVIEW_DIRTY_COPY/, '原文留档要写明落账失败原因');
    assert.equal(row.status, 'REVIEW', '台账里的状态不应被未落账的 FAIL 推动');
  } finally {
    cleanup(dir);
  }
});

test('#201 起会话失败但回执带 childId：这就是打回了一轮，bounces 要 +1（旧实现恒 0，上限永不触发）', async () => {
  const { dir, row } = await runBounce('20102', { taken: false, trackFails: false, startThrows: true });
  try {
    assert.ok(row?.reviewNote, `应落下 reviewNote：${JSON.stringify(row)}`);
    assert.match(row.reviewNote, /START_FAILED/, '回执要如实说明这次失败');
    assert.equal(row.review?.bounces, 1, '会话建出来就算一次打回（不看 ok 布尔）');
  } finally {
    cleanup(dir);
  }
});

test('#174 整改：实现者结算抹掉标记后，审校 FAIL 仍判活复用同一实现者', async () => {
  const dir = await makeRepo();
  const issueId = '17401';
  try {
    const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    // #191：台账 childId 只收解析得出登记的值 —— 先登记，再写台账；「结算后标记没了」的现场
    // 由下面的 clearMarks 制造（那是真实状态，闸只管**写** childId 那一刻）。
    markChild(`w-${issueId}`, { role: 'worker', issue: issueId, repo: dir, worktree: prepared.worktree });
    await upsertIssue(dir, {
      id: issueId, title: 't', folders: ['src'], status: 'RUNNING', worktree: prepared.worktree,
      childId: `w-${issueId}`, role: 'worker',
    });
    await seedReviewStart(dir, issueId, prepared.worktree);
    clearMarks();
    const parent = { id: `p-${issueId}`, session: { header: { cwd: dir } } };
    const WORKER = `w-${issueId}`;
    const REVIEWER = `rev-${issueId}`;
    // 实现者的登记带上归属（issue/repo），这样结算时 unmarkSettled 能真的把它抹掉。
    markChild(WORKER, { role: 'worker', parentId: parent.id, label: `issue:${issueId}`, issue: issueId, worktree: prepared.worktree, repo: dir });

    const calls = { send: [], start: 0, parentIds: [] };
    const executor = {
      adapter: 'fake',
      caps: {},
      // 照抄 lib/executor.js:161-176 的形状：归属探不到 ⇒ 没有死证 ⇒ 只能判不出。
      liveness: async (key, opts = {}) => {
        const pid = String(opts?.parentId ?? '').trim();
        calls.parentIds.push(pid);
        return pid && key === WORKER ? 'alive' : 'unknown';
      },
      start: async (spec) => { calls.start += 1; return { childId: spec.childId }; },
      send: async ({ childId, text }) => { calls.send.push({ childId, text }); },
      list: async () => [],
      isLive: () => false,
    };
    const CONCERTO_CHILDREN = new Map([[WORKER, { dir, issueIds: [issueId] }]]);
    const { handleChildEnd } = createChildEnd({
      ctx: {
        get: (svc) => (svc === 'agents' ? { get: (id) => (id === parent.id ? parent : null) } : undefined),
        logger: { info() {}, debug() {}, warn() {} },
      },
      config: { autoMerge: false },
      CONCERTO_CHILDREN,
      trackConcertoChild: () => {},
      executorFor: () => executor,
      makeMemoryFor: () => (async () => ''),
      autoMergeAfterPass: async () => {},
    });

    // ① 实现者结算 → 进待合并区，并把身份标记抹掉（lib/index-child-end.js 的 unmarkSettled）。
    // 状态与标记是两次写盘（状态先落、标记在链路末尾抹）—— 等链路落定，两件都已发生。
    await handleChildEnd({ childId: WORKER, lastAssistantMessage: '写完了，改动都在副本里', stopReason: 'completed' });
    const settledRow = await getIssue(dir, issueId);
    assert.equal(settledRow?.status, 'REVIEW', '实现者应先结算进 REVIEW —— 这正是回归的现场');
    assert.equal(markOf(WORKER), undefined, '结算必须把身份标记抹掉 —— 这正是回归的现场');

    // ② 审校 FAIL → 打回同一实现者（bounceToImplementer）。
    markChild(REVIEWER, { role: 'reviewer', parentId: parent.id, label: `issue:${issueId}`, issue: issueId, repo: dir });
    CONCERTO_CHILDREN.set(REVIEWER, { dir, issueIds: [issueId] });
    await handleChildEnd({ childId: REVIEWER, lastAssistantMessage: 'VERDICT: FAIL', stopReason: 'end_turn' });
    const row = await getIssue(dir, issueId);
    assert.ok(row?.reviewNote, `应落下 reviewNote，实际：${JSON.stringify(row)}`);

    assert.equal(calls.start, 0, `应复用同一实现者，不许另开新会话：${row.reviewNote}`);
    assert.equal(calls.send.length, 1, `打回消息必须投出去：${row.reviewNote}`);
    assert.equal(calls.send[0].childId, WORKER, '消息投给同一条实现者会话');
    assert.equal(row.childId, WORKER, '台账 childId 不变');
    assert.equal(row.rebind, undefined, '没有换绑就没有 rebind 留痕');
    assert.doesNotMatch(String(row.reviewNote), /CHILD_LIVENESS_UNKNOWN/, '不许再因为「标记没了」判不出');
    assert.equal(calls.parentIds.at(-1), parent.id, '归属必须来自派单方 id，而不是已被抹掉的标记');
  } finally {
    cleanup(dir);
  }
});

test('#174 整改：实现者已死 → 审校 FAIL 换绑出的新会话必须登记身份（不然又是个幽灵）', async () => {
  const dir = await makeRepo();
  const issueId = '17402';
  try {
    const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const WORKER = `w-${issueId}`;
    const REVIEWER = `rev-${issueId}`;
    // #191：同上 —— 先登记再写台账，随后 clearMarks 制造「标记已抹掉」的现场。
    markChild(WORKER, { role: 'worker', issue: issueId, repo: dir, worktree: prepared.worktree });
    await upsertIssue(dir, {
      id: issueId, title: 't', folders: ['src'], status: 'REVIEW', worktree: prepared.worktree,
      childId: WORKER, role: 'worker',
    });
    await upsertIssue(dir, { id: issueId, body: '## 怎么做\n1. 改 src/a.js。' });
    await seedReviewStart(dir, issueId, prepared.worktree);
    clearMarks();
    const parent = { id: `p-${issueId}`, session: { header: { cwd: dir } } };
    // 实现者的标记已经不在了（结算抹掉），且判活给的是死证 ⇒ 必须换绑。
    const calls = { start: 0, sent: 0 };
    const executor = {
      adapter: 'fake',
      caps: {},
      liveness: async (key, opts = {}) => (String(opts?.parentId ?? '').trim() && key === WORKER ? 'dead' : 'unknown'),
      start: async (spec) => { calls.start += 1; return { childId: spec.childId }; },
      send: async () => { calls.sent += 1; },
      list: async () => [],
      isLive: () => false,
    };
    const CONCERTO_CHILDREN = new Map();
    const { handleChildEnd } = createChildEnd({
      ctx: {
        get: (svc) => (svc === 'agents' ? { get: (id) => (id === parent.id ? parent : null) } : undefined),
        logger: { info() {}, debug() {}, warn() {} },
      },
      config: { autoMerge: false },
      CONCERTO_CHILDREN,
      trackConcertoChild: () => {},
      executorFor: () => executor,
      makeMemoryFor: () => (async () => ''),
      autoMergeAfterPass: async () => {},
    });

    markChild(REVIEWER, { role: 'reviewer', parentId: parent.id, label: `issue:${issueId}`, issue: issueId, repo: dir });
    CONCERTO_CHILDREN.set(REVIEWER, { dir, issueIds: [issueId] });
    await handleChildEnd({ childId: REVIEWER, lastAssistantMessage: 'VERDICT: FAIL', stopReason: 'end_turn' });

    const row = await getIssue(dir, issueId);
    assert.ok(row?.reviewNote, `应落下 reviewNote，实际：${JSON.stringify(row)}`);
    assert.equal(calls.start, 1, `判死必须新开会话：${row.reviewNote}`);
    assert.notEqual(row.childId, WORKER, '台账换成新会话');
    const mark = markOf(row.childId);
    assert.ok(mark, `换绑建出的会话必须有身份登记（没登记 = 结算时无人认领，单子永久 RUNNING）：${row.childId}`);
    assert.equal(mark.role, 'worker');
    assert.equal(mark.parentId, parent.id);
    assert.equal(isTombstoned(WORKER), true, '老实现者要落墓碑，否则下轮又变成判不出的幽灵');
  } finally {
    cleanup(dir);
  }
});
