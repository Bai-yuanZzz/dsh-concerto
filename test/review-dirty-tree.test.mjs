/**
 * #194：审校结论必须绑它**实际检出的那棵树**（headSha + dirty）。
 *
 * 干净副本 → review.headSha === review.sha === 副本 HEAD、dirty:false，能合；
 * 脏副本 → recordReview 拒出结论（REVIEW_DIRTY_COPY），台账不落 PASS（#182 现场）；
 * 旧账/手改留下的 dirty:true PASS → 合并闸 REVIEW_STALE，不落地；
 * 副本读不出 HEAD → REVIEW_UNVERIFIED（fail closed，不静默放行）。
 *
 * 全部真建仓、真 git，不 mock。真派单的用例走 dispatchIssue（会话是桩，副本与 git 是真的）。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue, commitWorktreePending, mergeWorkspace as rawMergeWorkspace, dispatchIssue } from '../lib/concerto-dispatch.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { buildMergeTool } from '../lib/tools-merge.js';
import { buildStateTool } from '../lib/tools-basic.js';
import { normalizeReview } from '../lib/concerto-review-parse.js';

async function makeRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-review-tree-${tag}-`));
  // gate: safe dir 是 mkdtempSync 造的临时目录，只用双引号裹进 git 实参
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  // gate: safe 同上（临时目录 + 本文件写死的 git 子命令）
  const git = (args) => runCommand(`git -C "${dir}" ${args}`, { cwd: dir, timeoutMs: 60000 });
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git('add -A');
  const commit = await git('-c user.name=t -c user.email=t@t commit -q -m base');
  assert.equal(commit.code, 0, `base commit 失败：${commit.stderr}`);
  return { dir, git, head: async () => String((await git('rev-parse HEAD')).stdout).trim(),
    // gate: safe worktree 是本进程刚建出的副本路径（prepareIssue 返回），无外部输入
    copyHead: async (worktree) => String((await runCommand(`git -C "${worktree}" rev-parse HEAD`, { timeoutMs: 30000 })).stdout).trim() };
}

/** 建单 + 副本里写一个写域内的改动（提交与否由各用例决定）。 */
async function prepare(dir, id) {
  const prepared = await prepareIssue({ dir, issue: { id, title: `t${id}`, folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  mkdirSync(join(prepared.worktree, 'src'), { recursive: true });
  writeFileSync(join(prepared.worktree, 'src', 'a.txt'), `WORK-${id}\n`);
  // #399：派审校前要能证明有过实现者（childId 或 progress 轮次），否则拒派 REVIEW_NO_IMPLEMENTER。
  // 夹具不起实现者会话，就显式记一轮 —— 这条断言要的就是「不证明就别审」。
  await upsertIssue(dir, { id, progress: [{ at: new Date().toISOString(), text: '实现：写了 src/a.txt' }] });
  return prepared;
}

test('① 干净副本：结论记 headSha=dirty:false，headSha===sha===副本 HEAD，回执显示 @sha7 干净，可合并', async () => {
  const { dir, git, copyHead: copyHeadOf } = await makeRepo('clean');
  const id = '9401';
  try {
    const prepared = await prepare(dir, id);
    const committed = await commitWorktreePending(prepared.worktree, id, runCommand, await getIssue(dir, id));
    assert.equal(committed.ok, true, JSON.stringify(committed));
    const copyHead = await copyHeadOf(prepared.worktree);
    // 夹具没有真派单：显式记一次起点（= 这棵干净的树），起点之后走的就是生产逻辑。
    assert.equal((await stampReviewStart(dir, id)).ok, true);

    const rec = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(rec.ok, true, JSON.stringify(rec));

    const row = await getIssue(dir, id);
    assert.equal(row.review.headSha, copyHead, 'headSha = 记录结论时副本 HEAD');
    assert.equal(row.review.sha, copyHead, 'sha（合并闸的绑定对象）与 headSha 同值');
    assert.equal(row.review.dirty, false, '干净副本记 dirty:false');

    // 台账视图（code_merge status）显示 headSha 前 7 位 + 干净
    const tool = buildMergeTool({ workDir: () => dir, runCommand });
    const st = await tool.execute({ id, action: 'status' }, { agent: null });
    assert.ok(st.report.includes(`@${copyHead.slice(0, 7)}`), `回执带 headSha 前 7 位：${st.report}`);
    assert.match(st.report, /干净/, '回执标明干净');

    const merged = await mergeWorkspace({ issue: row, dir, runCommand, skipAudit: true });
    assert.equal(merged.ok, true, `干净副本可合并：${JSON.stringify(merged)}`);
    const landed = await git('show main:src/a.txt');
    assert.ok(String(landed.stdout).includes(`WORK-${id}`), '被审内容落进主干');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('② 真派单：派审校时副本脏 → 派单先把改动提交（审校者读的就是这个 commit），结算能出结论并绑它', async () => {
  const { dir, copyHead: copyHeadOf } = await makeRepo('dispatch-dirty');
  const id = '9402';
  try {
    const prepared = await prepare(dir, id); // 只写不提交 = 脏
    const sent = await dispatchReviewer(dir, id);
    assert.equal(sent.ok, true, `派单应成功：${JSON.stringify(sent)}`);
    assert.equal(sent.pendingCommit?.committed, true, '派单先把未提交改动收进 commit');

    const row = await getIssue(dir, id);
    assert.equal(row.review.startedAtSha, sent.pendingCommit.sha, '起点 = 派单收进去的那个 commit');
    assert.equal(row.review.startDirty, undefined, '起点脏不单独记：审校者读到的就是提交后的树');

    const copyHead = await copyHeadOf(prepared.worktree);
    assert.equal(copyHead, sent.pendingCommit.sha, '副本 HEAD 就是被审 commit');
    const rec = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(rec.ok, true, `提交后的树能出结论：${JSON.stringify(rec)}`);
    assert.equal((await getIssue(dir, id)).review.headSha, copyHead, '结论绑的就是提交后的 HEAD');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('②b 起点干净、结论时副本脏了 → 仍拒（REVIEW_DIRTY_COPY，回执列出待提交文件）', async () => {
  const { dir } = await makeRepo('end-dirty');
  const id = '9410';
  try {
    const prepared = await prepare(dir, id);
    await commitWorktreePending(prepared.worktree, id, runCommand, await getIssue(dir, id));
    const start = await stampReviewStart(dir, id); // 起点 = 这棵干净的树
    assert.equal(start.ok, true, JSON.stringify(start));
    writeFileSync(join(prepared.worktree, 'src', 'late.txt'), 'LATE\n'); // 结论落下前又脏了

    const rec = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(rec.ok, false, '终点脏也不许出结论');
    assert.equal(rec.code, 'REVIEW_DIRTY_COPY', `拒因：${JSON.stringify(rec)}`);
    assert.match(rec.reason, /未提交改动/, '回执说明有未提交改动');
    assert.ok(Array.isArray(rec.dirty) && rec.dirty.some((f) => /src[/\\]late\.txt/.test(f)),
      `回执列出待提交文件：${JSON.stringify(rec.dirty)}`);
    assert.equal((await getIssue(dir, id)).review.verdict, undefined, '台账里没有 PASS');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('③ 旧账/手改留下 dirty:true 的 PASS → 合并闸 REVIEW_STALE，主干不动（#182 现场作回归夹具）', async () => {
  const { dir, git, head } = await makeRepo('legacy-dirty');
  const id = '9403';
  try {
    const prepared = await prepare(dir, id);
    await commitWorktreePending(prepared.worktree, id, runCommand, await getIssue(dir, id));
    assert.equal((await stampReviewStart(dir, id)).ok, true); // 夹具没有真派单
    const rec = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(rec.ok, true, JSON.stringify(rec));

    // 模拟「新闸之前写进去的脏树结论」：手改台账把 dirty 翻成 true
    const row = await getIssue(dir, id);
    await upsertIssue(dir, { id, review: { ...row.review, dirty: true } });
    const headBefore = await head();

    const merged = await mergeWorkspace({ issue: await getIssue(dir, id), dir, runCommand, skipAudit: true });
    assert.equal(merged.ok, false, '脏树结论不许合并');
    assert.equal(merged.code, 'REVIEW_STALE', `拒因：${JSON.stringify(merged)}`);
    assert.match(merged.reason, /脏副本/, '回执说明结论来自脏副本');
    assert.match(merged.reason, /role=reviewer/, '回执给出重审入口');
    assert.equal(await head(), headBefore, '主干 HEAD 未变');
    const landed = await git('show main:src/a.txt');
    assert.notEqual(landed.code, 0, '被审内容没有落进主干');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('④ code_state 的审校行也带 headSha 前 7 位与干净/脏', async () => {
  const { dir, copyHead: copyHeadOf } = await makeRepo('state');
  const id = '9404';
  try {
    const prepared = await prepare(dir, id);
    await commitWorktreePending(prepared.worktree, id, runCommand, await getIssue(dir, id));
    const copyHead = await copyHeadOf(prepared.worktree);
    assert.equal((await stampReviewStart(dir, id)).ok, true); // 夹具没有真派单
    await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });

    const tool = buildStateTool({ workDir: () => dir });
    const res = await tool.execute({}, { agent: null });
    assert.ok(res.report.includes(`审校 PASS@${copyHead.slice(0, 7)} 干净`), `台账视图：${res.report}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('③b 旧台账的 clean:false 归一成 dirty:true（历史结论按同一个事实判）', () => {
  const legacy = normalizeReview({ verdict: 'PASS', by: 'rv', clean: false });
  assert.equal(legacy.dirty, true, 'clean:false → dirty:true');
  const modern = normalizeReview({ verdict: 'PASS', by: 'rv', dirty: false, headSha: 'a'.repeat(40) });
  assert.equal(modern.dirty, false);
  assert.equal(modern.headSha, 'a'.repeat(40), 'headSha 进台账字段');
  assert.equal(normalizeReview({ verdict: 'PASS', by: 'rv' }).dirty, false, '没写 dirty 的老结论按干净处理（不凭空造拒绝）');
});

// ——— #194 补充判据：结论必须绑**派单那一刻**的树 ———

test('⑤ 没有起点 sha → 不出结论（REVIEW_UNBOUND），既不判脏也不放行', async () => {
  const { dir } = await makeRepo('unbound');
  const id = '9405';
  try {
    await prepare(dir, id); // 故意保持脏：证明「没有起点」排在脏判定之前，不是被脏顺带挡掉
    const rec = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(rec.ok, false, '没有起点不许出结论');
    assert.equal(rec.code, 'REVIEW_UNBOUND', `拒因：${JSON.stringify(rec)}`);
    assert.match(rec.reason, /没有起点 sha/, '回执说明缺的是起点 sha');
    assert.equal((await getIssue(dir, id)).review, undefined, '台账里没有 PASS');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('⑥ 审校区间内副本变了 → REVIEW_STALE_SHA，不照写 PASS', async () => {
  const { dir, copyHead: copyHeadOf } = await makeRepo('stale');
  const id = '9406';
  try {
    const prepared = await prepare(dir, id);
    await commitWorktreePending(prepared.worktree, id, runCommand, await getIssue(dir, id));
    const started = await stampReviewStart(dir, id); // 起点 = A
    assert.equal(started.ok, true, JSON.stringify(started));

    writeFileSync(join(prepared.worktree, 'src', 'later.txt'), 'LATER\n');
    await commitWorktreePending(prepared.worktree, id, runCommand, await getIssue(dir, id)); // 区间内变成 B
    const headB = await copyHeadOf(prepared.worktree);
    assert.notEqual(headB, started.startedAtSha, '夹具前提：区间里真的换了提交');

    const rec = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(rec.ok, false, '区间变了不许出结论');
    assert.equal(rec.code, 'REVIEW_STALE_SHA', `拒因：${JSON.stringify(rec)}`);
    assert.equal(rec.startedAtSha, started.startedAtSha, '回执带回起点');
    assert.equal(rec.headSha, headB, '回执带回结论时的 HEAD');
    assert.match(rec.reason, /审校区间内副本变了/, '回执说明区间变了');
    assert.ok(rec.reason.includes(`code_op dispatch id=${id} role=reviewer`), '回执给出重派命令');
    assert.equal((await getIssue(dir, id)).review.verdict, undefined, '台账里没有 PASS');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 真派单一个 reviewer（会话用桩，副本与 git 都是真的）。 */
function dispatchReviewer(dir, id) {
  let seq = 0;
  return dispatchIssue({
    dir, parent: { id: 'p-194' }, agents: {}, runCommand,
    subagents: {
      listDescendants: async () => [],
      startActivation: async () => { seq += 1; return { childId: `cs-194-rv-${seq}` }; },
      sendMessage: async () => ({ ok: true }),
    },
    issue: { id, title: `t${id}` }, prompt: '审一下', role: 'reviewer',
  });
}

test('⑦ 副本读不出 HEAD（git 跑不动）→ REVIEW_UNVERIFIED，不静默写 PASS（fail closed）', async () => {
  const { dir } = await makeRepo('unverified');
  const id = '9407';
  const notGit = mkdtempSync(join(tmpdir(), 'cs-review-tree-nogit-'));
  try {
    await prepare(dir, id);
    // 手改成「有起点、但副本读不出 HEAD」的现场：老实现到这一步会照写 PASS（还带 dirty:false），
    // 合并闸再按「没有 sha」的 legacy 分支放行 —— 正是审校指出的 fail-open。
    await upsertIssue(dir, {
      id,
      worktree: notGit,
      review: { startedAtSha: 'a'.repeat(40), startedAt: new Date().toISOString() },
    });

    const rec = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(rec.ok, false, '判不出树就不出结论');
    assert.equal(rec.code, 'REVIEW_UNVERIFIED', `拒因：${JSON.stringify(rec)}`);
    assert.match(rec.reason, /读不出 HEAD/, '回执说明读不到副本');
    assert.ok(rec.reason.includes(`code_op dispatch id=${id} role=reviewer`), '回执给出重派命令');
    assert.equal((await getIssue(dir, id)).review.verdict, undefined, '台账里没有 PASS');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(notGit, { recursive: true, force: true });
  }
});

test('⑧ 真派单：干净副本 → 起点 sha === 副本 HEAD，结算能出结论且带着同一个起点', async () => {
  const { dir, copyHead: copyHeadOf } = await makeRepo('dispatch-clean');
  const id = '9408';
  try {
    const prepared = await prepare(dir, id);
    await commitWorktreePending(prepared.worktree, id, runCommand, await getIssue(dir, id));
    const copyHead = await copyHeadOf(prepared.worktree);

    const sent = await dispatchReviewer(dir, id);
    assert.equal(sent.ok, true, `派单应成功：${JSON.stringify(sent)}`);
    const row = await getIssue(dir, id);
    assert.equal(row.review.startedAtSha, copyHead, '起点就是副本 HEAD');
    assert.match(String(row.review.startedAt ?? ''), /^\d{4}-\d{2}-\d{2}T/, '起点带时间戳');
    assert.equal(row.review.verdict, undefined, '派单本身不是结论');

    const rec = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(rec.ok, true, `干净副本能出结论：${JSON.stringify(rec)}`);
    const after = await getIssue(dir, id);
    assert.equal(after.review.startedAtSha, copyHead, '结论带着起点（证明审的就是这个 commit）');
    assert.equal(after.review.headSha, copyHead, 'headSha 与起点同值');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #201：合并闸那侧的同一道判据 —— 副本读不出 HEAD 时不许跳过 sha 比对
// ---------------------------------------------------------------------------

test('#201 合并闸：PASS 绑了 sha、副本读不出 HEAD → REVIEW_UNVERIFIED，不落地（修前静默放行）', async () => {
  const { dir, git, head } = await makeRepo('gate-unverified');
  const id = '9411';
  const notGit = mkdtempSync(join(tmpdir(), 'cs-review-tree-gate-nogit-'));
  try {
    writeFileSync(join(notGit, 'work.txt'), 'WORK\n'); // 不能是空壳：空壳在漂移/审校闸之前就被判成 ALREADY_MERGED
    await prepare(dir, id);
    const baseHead = await head();
    // 现场：台账里有一条绑了 sha 的 PASS，但副本已经读不出 HEAD（被拆 / 是坏路径）。
    // 旧实现是 `if (now && now.sha !== reviewedSha)`：now 为 null 直接跳过比对，放行合并。
    await upsertIssue(dir, {
      id,
      worktree: notGit,
      review: { verdict: 'PASS', by: 'rv-201', headSha: 'b'.repeat(40), sha: 'b'.repeat(40), dirty: false },
    });
    const row = await getIssue(dir, id);

    const merged = await mergeWorkspace({ issue: row, dir, runCommand, skipAudit: true });
    assert.equal(merged.ok, false, `读不出 HEAD 不许合并：${JSON.stringify(merged)}`);
    assert.equal(merged.code, 'REVIEW_UNVERIFIED', `拒因：${JSON.stringify(merged)}`);
    assert.match(merged.reason, /读不出/, '回执说清副本 HEAD 读不出');
    assert.equal(await head(), baseHead, '主干没被动过');
    const after = await getIssue(dir, id);
    assert.notEqual(String(after.status ?? '').toUpperCase(), 'DONE', '单子没被写成已合并');
    assert.equal(after.mergeCommit, undefined, '没落 commit');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(notGit, { recursive: true, force: true });
  }
});

test('#201 只有 sha、没有 dirty 的老结论 → 视图说「干净未证」，不许显示成「干净」', async () => {
  const { dir } = await makeRepo('legacy-dirty-unknown');
  const id = '9412';
  try {
    await prepare(dir, id);
    const sha = 'c'.repeat(40);
    // 老台账形态（#194 之前写的 PASS）：有 sha，没有 dirty 字段。
    await upsertIssue(dir, { id, review: { verdict: 'PASS', by: 'rv-old', sha } });

    const mergeTool = buildMergeTool({ workDir: () => dir, runCommand });
    const st = await mergeTool.execute({ id, action: 'status' }, { agent: null });
    assert.match(st.report, /干净未证/, `合并前检查要标出「没证过」：${st.report}`);
    assert.ok(!/干净(?!未证)/.test(st.report), `不许把没证过的说成干净：${st.report}`);

    const stateTool = buildStateTool({ workDir: () => dir });
    const views = await stateTool.execute({}, { agent: null });
    assert.match(views.report, /干净未证/, `台账视图同样三态：${views.report}`);
    assert.ok(!/干净(?!未证)/.test(views.report), `台账视图不许说干净：${views.report}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

