// #399：派审校前断言「被审对象真的存在」。#398 空跑那一轮：副本 HEAD 与 main 同一个提交、
// progress=[]、没有 childId，派单照样起了只读审校会话，结论还被合并闸当成一次审校读。
// 这里四种现场都用**真 git**（临时仓 + 真 worktree + 真提交），不 mock execFileSync。
import './helpers/coordinate-home.mjs'; // 必须第一行：把 marks.json 落盘目录挪出生产目录（派单要领写者位）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assertReviewable } from '../lib/review-preconditions.js';
import { dispatchIssue } from '../lib/concerto-dispatch.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { runCommand as rc } from '../lib/runner.js';

const IMPL = { childId: 'cs-499-impl' };

async function git(dir, cmd) {
  const r = await rc(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error(`git ${cmd} => code ${r.code} stderr ${r.stderr}`);
  return r;
}

async function commitAll(dir, message) {
  await git(dir, 'add -A');
  await git(dir, `-c user.name=t -c user.email=t@t commit -q -m "${message}"`);
}

async function makeRepo(label) {
  const repo = mkdtempSync(join(tmpdir(), `cs-399-${label}-`));
  await git(repo, 'init -q -b main');
  writeFileSync(join(repo, 'f.txt'), 'BASE\n');
  writeFileSync(join(repo, '.gitignore'), '.Concerto/\n');
  await commitAll(repo, 'base');
  const cleanup = () => rmSync(repo, { recursive: true, force: true });
  return { repo, cleanup };
}

/** 真 worktree 副本（不是目录拷贝：HEAD / status 才是审校读的那棵树）。 */
async function makeCopy(repo, tag) {
  const parent = mkdtempSync(join(tmpdir(), `cs-399-copy-${tag}-`));
  const copy = join(parent, 'wt');
  await git(repo, `worktree add -q "${copy}" -b issue-${tag}`);
  return copy;
}

function subs() {
  const calls = [];
  return {
    calls,
    subagents: {
      listDescendants: async () => [],
      startActivation: async (spec) => { calls.push(spec); return { childId: spec?.childId ?? `cs-399-${calls.length}` }; },
      sendMessage: async () => ({ ok: true }),
    },
  };
}

test('① 零提交（HEAD 与 base 同一个提交）→ REVIEW_EMPTY_DIFF，next 说先派实现者', async () => {
  const { repo, cleanup } = await makeRepo('empty');
  const copy = await makeCopy(repo, '4901');
  try {
    const r = assertReviewable(copy, '', IMPL);
    assert.equal(r.ok, false, `零提交要拒：${JSON.stringify(r)}`);
    assert.equal(r.code, 'REVIEW_EMPTY_DIFF');
    assert.match(r.reason, /rev-list --count .*\.\.HEAD = 0/, `reason 要带实测计数：${r.reason}`);
    assert.match(r.next, /先派实现者/, 'next 要一句话说清该先做什么');
    // 判据③的实现者信息不是这一条的理由：先命中「没有可审的东西」。
    assert.equal(assertReviewable(copy, '', {}).code, 'REVIEW_EMPTY_DIFF');
  } finally {
    cleanup();
  }
});

test('② 未提交改动 → REVIEW_DIRTY_COPY（审校读的是 commit，未提交的审不到）', async () => {
  const { repo, cleanup } = await makeRepo('dirty');
  const copy = await makeCopy(repo, '4902');
  try {
    writeFileSync(join(copy, 'f.txt'), 'WORK\n');
    await commitAll(copy, 'issue-4902 work');
    const clean = assertReviewable(copy, '', IMPL);
    assert.equal(clean.ok, true, `提交且干净要放行：${JSON.stringify(clean)}`);
    writeFileSync(join(copy, 'f.txt'), 'HALF\n');
    writeFileSync(join(copy, 'untracked.txt'), 'U\n');
    const r = assertReviewable(copy, '', IMPL);
    assert.equal(r.ok, false, `脏副本要拒：${JSON.stringify(r)}`);
    assert.equal(r.code, 'REVIEW_DIRTY_COPY');
    assert.match(r.reason, /2 项未提交改动/, `reason 要数清几项：${r.reason}`);
    assert.match(r.reason, /untracked\.txt/, '-uall：未跟踪文件也算脏');
    assert.match(r.next, /提交/, 'next 要说先提交');
  } finally {
    cleanup();
  }
});

test('③ 台账无 childId 且无 progress → REVIEW_NO_IMPLEMENTER', async () => {
  const { repo, cleanup } = await makeRepo('noimpl');
  const copy = await makeCopy(repo, '4903');
  try {
    writeFileSync(join(copy, 'f.txt'), 'WORK\n');
    await commitAll(copy, 'issue-4903 work');
    for (const row of [null, {}, { childId: '   ', progress: [] }]) {
      const r = assertReviewable(copy, '', row);
      assert.equal(r.ok, false, `无实现者要拒（row=${JSON.stringify(row)}）：${JSON.stringify(r)}`);
      assert.equal(r.code, 'REVIEW_NO_IMPLEMENTER');
      assert.match(r.next, /先派实现者/);
    }
    // progress 有实现轮次也算有实现者
    assert.equal(assertReviewable(copy, '', { progress: [{ at: '2026-12-28T00:00:00Z', text: '实现完成' }] }).ok, true);
  } finally {
    cleanup();
  }
});

test('④ 有提交 + 干净 + 有实现者 → 放行；副本不是 git 目录 → REVIEW_UNVERIFIED（判不了不等于通过）', async () => {
  const { repo, cleanup } = await makeRepo('ok');
  const copy = await makeCopy(repo, '4904');
  const notGit = mkdtempSync(join(tmpdir(), 'cs-399-notgit-'));
  try {
    writeFileSync(join(copy, 'f.txt'), 'WORK\n');
    await commitAll(copy, 'issue-4904 work');
    assert.deepEqual(assertReviewable(copy, '', IMPL), { ok: true });
    const r = assertReviewable(notGit, '', IMPL);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'REVIEW_UNVERIFIED');
  } finally {
    rmSync(notGit, { recursive: true, force: true });
    cleanup();
  }
});

test('dispatch role=reviewer：空副本被拒（不起会话、不落 review），有提交则照旧派成功', async () => {
  const { repo, cleanup } = await makeRepo('dispatch');
  try {
    // 台账里有过实现轮次、副本却在 base 上原地没动 —— #398 的现场
    // （用 progress 而不是 childId：childId 要能解析成真实会话登记，本测试不建会话。）
    await upsertIssue(repo, {
      id: '4911', title: 't', folders: ['src'], status: 'READY',
      progress: [{ at: '2026-12-28T13:00:00Z', text: '实现：改了 lib/x.js' }],
    });
    const stub = subs();
    const refused = await dispatchIssue({
      dir: repo, parent: { id: 'cs-399-parent' }, subagents: stub.subagents, agents: {}, runCommand: rc,
      issue: await getIssue(repo, '4911'), role: 'reviewer', prompt: '审 #4911',
    });
    assert.equal(refused.ok, false, `空副本派审校要被拒：${JSON.stringify(refused)}`);
    assert.equal(refused.code, 'REVIEW_EMPTY_DIFF');
    assert.match(refused.reason, /先派实现者/, `回执要说先派实现者：${refused.reason}`);
    assert.equal(stub.calls.length, 0, '被拒的审校不起会话');
    const row = await getIssue(repo, '4911');
    assert.equal(row.review, undefined, '被拒的审校不落 review 记录');
    assert.ok(!row.reviewerChildId, '被拒的审校不登记 reviewerChildId');

    // 正常单：实现者先起（记 childId），副本里真提交一条，再派审校
    const w = await dispatchIssue({
      dir: repo, parent: { id: 'cs-399-parent' }, subagents: subs().subagents, agents: {}, runCommand: rc,
      issue: { id: '4912', title: 't', folders: ['src'] }, prompt: '实现',
    });
    assert.equal(w.ok, true, `实现者派单成功：${JSON.stringify(w)}`);
    mkdirSync(join(w.worktree, 'src'), { recursive: true });
    writeFileSync(join(w.worktree, 'src/a.txt'), 'WORK\n');
    await commitAll(w.worktree, 'issue-4912 work');
    const ok = await dispatchIssue({
      dir: repo, parent: { id: 'cs-399-parent' }, subagents: subs().subagents, agents: {}, runCommand: rc,
      issue: await getIssue(repo, '4912'), role: 'reviewer', prompt: '审 #4912',
    });
    assert.equal(ok.ok, true, `正常单派审校仍要成功：${JSON.stringify(ok)}`);
    assert.ok(ok.reviewScratch, '审校草稿已建（说明真的走到了起会话那一步）');
  } finally {
    cleanup();
  }
});
