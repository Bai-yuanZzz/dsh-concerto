/**
 * #194：审校结论必须绑它**实际检出的那棵树**（headSha + dirty）。
 *
 * 干净副本 → review.headSha === review.sha === 副本 HEAD、dirty:false，能合；
 * 脏副本 → recordReview 拒出结论（REVIEW_DIRTY_COPY），台账不落 PASS（#182 现场）；
 * 旧账/手改留下的 dirty:true PASS → 合并闸 REVIEW_STALE，不落地。
 *
 * 全部真建仓、真 git，不 mock。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue, commitWorktreePending, recordReview, mergeWorkspace } from '../lib/studio-dispatch.js';
import { getIssue, upsertIssue } from '../lib/studio-store.js';
import { buildMergeTool } from '../lib/tools-merge.js';
import { buildStateTool } from '../lib/tools-basic.js';
import { normalizeReview } from '../lib/studio-review-parse.js';

async function makeRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-review-tree-${tag}-`));
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  const git = (args) => runCommand(`git -C "${dir}" ${args}`, { cwd: dir, timeoutMs: 60000 });
  writeFileSync(join(dir, '.gitignore'), '.coordinate/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git('add -A');
  const commit = await git('-c user.name=t -c user.email=t@t commit -q -m base');
  assert.equal(commit.code, 0, `base commit 失败：${commit.stderr}`);
  return { dir, git, head: async () => String((await git('rev-parse HEAD')).stdout).trim(),
    copyHead: async (worktree) => String((await runCommand(`git -C "${worktree}" rev-parse HEAD`, { timeoutMs: 30000 })).stdout).trim() };
}

/** 建单 + 副本里写一个写域内的改动（提交与否由各用例决定）。 */
async function prepare(dir, id) {
  const prepared = await prepareIssue({ dir, issue: { id, title: `t${id}`, folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  mkdirSync(join(prepared.worktree, 'src'), { recursive: true });
  writeFileSync(join(prepared.worktree, 'src', 'a.txt'), `WORK-${id}\n`);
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

    const rec = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(rec.ok, true, JSON.stringify(rec));

    const row = await getIssue(dir, id);
    assert.equal(row.review.headSha, copyHead, 'headSha = 记录结论时副本 HEAD');
    assert.equal(row.review.sha, copyHead, 'sha（合并闸的绑定对象）与 headSha 同值');
    assert.equal(row.review.dirty, false, '干净副本记 dirty:false');

    // 台账视图（code_merge status）显示 headSha 前 7 位 + 干净
    const tool = buildMergeTool({ workDir: () => dir, runCommand });
    const st = await tool.execute({ id, action: 'status' }, { agent: null });
    assert.match(st.report, new RegExp(`@${copyHead.slice(0, 7)}`), `回执带 headSha 前 7 位：${st.report}`);
    assert.match(st.report, /干净/, '回执标明干净');

    const merged = await mergeWorkspace({ issue: row, dir, runCommand, skipAudit: true });
    assert.equal(merged.ok, true, `干净副本可合并：${JSON.stringify(merged)}`);
    const landed = await git('show main:src/a.txt');
    assert.match(String(landed.stdout), new RegExp(`WORK-${id}`), '被审内容落进主干');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('② 脏副本：recordReview 拒出结论（REVIEW_DIRTY_COPY），台账不落 PASS；提交后同一次调用才成功', async () => {
  const { dir, copyHead: copyHeadOf } = await makeRepo('dirty');
  const id = '9402';
  try {
    const prepared = await prepare(dir, id); // 只写不提交 = 脏
    const before = await getIssue(dir, id);

    const rec = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(rec.ok, false, '脏副本不许出结论');
    assert.equal(rec.code, 'REVIEW_DIRTY_COPY', `拒因：${JSON.stringify(rec)}`);
    assert.match(rec.reason, /未提交改动/, '回执说明有未提交改动');
    assert.match(rec.reason, /先让写者提交再派审校/, '回执给出下一步');
    assert.match(rec.reason, new RegExp(`code_op dispatch id=${id} role=reviewer`), '回执给出重派命令');
    assert.ok(Array.isArray(rec.dirty) && rec.dirty.some((f) => /src[/\\]a\.txt/.test(f)),
      `回执列出待提交文件：${JSON.stringify(rec.dirty)}`);

    const after = await getIssue(dir, id);
    assert.equal(after.review, undefined, '台账里没有 PASS（不是「写了再改」）');
    assert.equal(JSON.stringify(after.review), JSON.stringify(before.review), '台账 review 字段一字未动');

    await commitWorktreePending(prepared.worktree, id, runCommand, after);
    const copyHead = await copyHeadOf(prepared.worktree);
    const again = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });
    assert.equal(again.ok, true, `提交后能出结论：${JSON.stringify(again)}`);
    assert.equal((await getIssue(dir, id)).review.headSha, copyHead, '结论绑的就是提交后的 HEAD');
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
    await recordReview(dir, id, { verdict: 'PASS', by: 'rv-194', byRole: 'reviewer' });

    const tool = buildStateTool({ workDir: () => dir });
    const res = await tool.execute({}, { agent: null });
    assert.match(res.report, new RegExp(`审校 PASS@${copyHead.slice(0, 7)} 干净`), `台账视图：${res.report}`);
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
