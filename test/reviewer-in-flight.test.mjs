/**
 * #419：同一单同时只许一个审校在飞。
 *
 * 现场：两个审校会话并行审同一单，结论互相覆盖 —— `recordReview` 按时间覆盖 `review.verdict`，
 * 后结算的赢，先结算那份的 PASS/FAIL 静默消失，合并闸读到的是一次来历不明的结论。
 * 派单侧原来只判「身份是不是主 Agent」，从不看台账里 `reviewerChildId` 是不是还活着。
 *
 * 断言落在派单之前：被拒的派单不起会话（`startActivation` 一次都不许调）、不提交副本、不落 review。
 *
 * 判活只复用既有四态（`session-classify.classify` + `reuseStateOf`），本文件按四态各钉一条：
 * 没有指针 / DEAD 放行；LIVE / RESUMABLE 拒；UNKNOWN 也拒（判不了不等于不在）。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { runCommand } from '../lib/runner.js';
import { dispatchIssue } from '../lib/concerto-dispatch.js';
import { getIssue, mutateLedger, upsertIssue } from '../lib/concerto-store.js';
import { assertReviewerIdle } from '../lib/review-preconditions.js';
import { createRuntime } from '../lib/runtime.js';
import { ensureWorktree } from '../lib/concerto-worktree.js';
import { DSH_SESSION_FILE } from '../lib/session-classify.js';

async function makeRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-419-${label}-`));
  writeFileSync(join(dir, 'f.txt'), 'BASE\n');
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  const opts = { cwd: dir, timeoutMs: 60000 };
  for (const command of ['git init -q -b main', 'git add -A', 'git -c user.name=t -c user.email=t@t commit -q -m base']) {
    const r = await runCommand(command, opts);
    assert.equal(r.code, 0, `${command} 不可用：${r.stderr}`);
  }
  mkdirSync(join(dir, '.Concerto'), { recursive: true });
  return dir;
}

/** 假执行器：`liveness` 自报四态之一的原始值（classify 只认 alive/dead，其余归 unknown）。 */
function fakeEx(state) {
  const ex = { kind: 'fake', asked: 0 };
  if (state !== undefined) ex.liveness = async () => { ex.asked += 1; return state; };
  return ex;
}

/** 按宿主的格式造一份会话日志（`session.v4.jsonl.zstd`，一帧装完）。 */
function writeSessionFile(sessionRoot, sid, events) {
  const at = join(sessionRoot, 'ws-1', sid);
  mkdirSync(at, { recursive: true });
  const body = events.map((item) => JSON.stringify(item)).join('\n') + '\n';
  writeFileSync(join(at, DSH_SESSION_FILE), zstdCompressSync(Buffer.from(body)));
}

test('#419 台账没有 reviewerChildId / auditorChildId → 放行，且一次判活都不问', async () => {
  const dir = await makeRepo('idle');
  const ex = fakeEx('alive');
  try {
    assert.deepEqual(await assertReviewerIdle(ex, { id: '41900' }, { root: dir }), { ok: true });
    assert.deepEqual(await assertReviewerIdle(ex, { id: '41900', reviewerChildId: '   ' }, { root: dir }), { ok: true });
    assert.equal(ex.asked, 0, '没有指针就没有判活对象，不许为空的字段白问一次');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 拒态必须真能解：`reviewerChildId` 全仓只有派单成功时才写，没有清除写入
// ⇒ 一次被中断的审校（RESUMABLE）会让这单永远派不出审校、也就永远合不了。
// 这条用例走真台账文件 + 真 cancel，断言「拒 → cancel → 再派成功」这一整条路。
test('#419 拒态可解：cancel 清掉审校指针后，再派审校真的起得来', async () => {
  const dir = await makeRepo('recover');
  const calls = [];
  const subagents = {
    listDescendants: async () => [],
    startActivation: async (spec) => { calls.push(spec); return { childId: spec?.childId ?? 'cs-419-new' }; },
    sendMessage: async () => ({ ok: true }),
  };
  const runtime = createRuntime({ ctx: { get: () => null }, config: {} });
  try {
    await upsertIssue(dir, {
      id: '41911', title: 't', folders: ['src'], status: 'REVIEW',
      progress: [{ at: '2026-12-29T00:00:00Z', text: '实现：改了 lib/x.js' }],
      reviewerChildId: 'cs-419-stuck',
    });
    // ① 一个在飞的审校 → 拒（指针指向运行集里的会话 = LIVE）
    const refused = await dispatchIssue({
      dir, parent: { id: 'cs-419-parent' }, subagents,
      agents: { get: (key) => (key === 'cs-419-stuck' ? {} : undefined) },
      runCommand, issue: await getIssue(dir, '41911'), role: 'reviewer', prompt: '审 #41911',
    });
    assert.equal(refused.code, 'REVIEWER_IN_FLIGHT', `要拒：${JSON.stringify(refused)}`);
    assert.equal(calls.length, 0, '被拒的派单不许起会话');
    // ② 照回执给的出口走：cancel（清指针）→ 重开
    const cancelled = await runtime.cancelIssue(dir, '41911', null);
    assert.equal(cancelled.ok, true, `cancel 要成功：${JSON.stringify(cancelled)}`);
    assert.match(String(cancelled.text), /reviewerChildId/, '回执要交代指针已清，别让人以为还得手工改台账');
    const cleaned = await getIssue(dir, '41911');
    assert.equal(cleaned.reviewerChildId, '', 'cancel 必须清掉审校指针，否则拒态永久锁死');
    await upsertIssue(dir, { id: '41911', status: 'READY' }, { reopen: true });
    // ③ 副本里得有可审的东西。注意 #419 之后被拒的派单不再建副本（闸提到了 makeWorkspace 之前），
    // 所以这里显式建一份 —— 拒单不留下副本本身也是一条要守住的性质（见下一条用例）。
    assert.equal(existsSync(join(dir, '.Concerto', 'worktrees', 'issue-41911')), false, '被拒的派单不许建副本');
    const built = await ensureWorktree(dir, '41911', runCommand);
    assert.equal(built.ok, true, `建副本失败：${JSON.stringify(built)}`);
    const wt = join(dir, '.Concerto', 'worktrees', 'issue-41911');
    writeFileSync(join(wt, 'work.txt'), 'the work\n');
    for (const command of ['git add -A', 'git -c user.name=t -c user.email=t@t commit -q -m work']) {
      const r = await runCommand(command, { cwd: wt, timeoutMs: 60000 });
      assert.equal(r.code, 0, `${command} 失败：${r.stderr}`);
    }
    // ④ 再派：同一份台账，闸必须放行，会话必须真起来
    const again = await dispatchIssue({
      dir, parent: { id: 'cs-419-parent' }, subagents, agents: { get: () => undefined },
      runCommand, issue: await getIssue(dir, '41911'), role: 'reviewer', prompt: '审 #41911',
    });
    assert.notEqual(again.code, 'REVIEWER_IN_FLIGHT', `出口之后不该再被同一条闸拦：${JSON.stringify(again)}`);
    assert.equal(again.ok, true, `出口之后要能派起来：${JSON.stringify(again)}`);
    assert.equal(calls.length, 1, '再派必须真的起会话（startActivation 被调用一次）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#419 指针指向活会话（LIVE）→ REVIEWER_IN_FLIGHT，回执点名那个会话', async () => {
  const dir = await makeRepo('live');
  try {
    const r = await assertReviewerIdle(fakeEx('alive'), { id: '41901', reviewerChildId: 'cs-419-live' }, { root: dir });
    assert.equal(r.ok, false, `活会话必须拒：${JSON.stringify(r)}`);
    assert.equal(r.code, 'REVIEWER_IN_FLIGHT');
    assert.match(r.reason, /cs-419-live/, '回执要点名那个在飞的会话');
    assert.match(r.reason, /LIVE/);
    assert.match(r.next, /cancel/, '要给出路，否则人只能干等');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#419 指针指向已结算的会话（DEAD）→ 放行：结算过的审校正是「再审一轮」的起点', async () => {
  const dir = await makeRepo('dead');
  try {
    assert.deepEqual(
      await assertReviewerIdle(fakeEx('dead'), { id: '41902', reviewerChildId: 'cs-419-old' }, { root: dir }),
      { ok: true },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#419 指针指向中断未结算的会话（RESUMABLE）→ 同样拒：那一轮的结论没进台账，覆盖了就找不回', async () => {
  const dir = await makeRepo('resumable');
  const sessionRoot = mkdtempSync(join(tmpdir(), 'cs-419-sessions-'));
  const sid = 'cs-419-interrupted';
  try {
    // 只有 turn/start、没有 turn/end = 这一轮被中断（宿主关闭 / 429 / 停摆）
    writeSessionFile(sessionRoot, sid, [{ seq: 1, type: 'turn/start' }, { seq: 2, type: 'tool/call' }]);
    const ex = { kind: 'dsh', async liveness() { return 'dead'; } };
    const r = await assertReviewerIdle(ex, { id: '41903', reviewerChildId: sid }, {
      root: dir, sessionRoot, parentId: 'cs-419-parent',
    });
    assert.equal(r.ok, false, `中断未结算的会话要拒：${JSON.stringify(r)}`);
    assert.equal(r.code, 'REVIEWER_IN_FLIGHT');
    assert.match(r.reason, new RegExp(sid));
    assert.match(r.reason, /RESUMABLE/);
    assert.match(r.next, /没结算/, '文案要说清它没结算，别让人以为在等一个活会话');
  } finally {
    rmSync(sessionRoot, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#419 判不出死活（UNKNOWN）→ 拒：判不了不等于不在', async () => {
  const dir = await makeRepo('unknown');
  try {
    // 执行器没有 liveness 实现 = 判不了（childLiveness 归 unknown）
    const r = await assertReviewerIdle(fakeEx(undefined), { id: '41904', reviewerChildId: 'cs-419-blind' }, { root: dir });
    assert.equal(r.ok, false, `判不出要拒：${JSON.stringify(r)}`);
    assert.equal(r.code, 'REVIEWER_IN_FLIGHT');
    assert.match(r.reason, /UNKNOWN/);
    assert.match(r.next, /人工确认/, '判不了只能人工确认，别把出路写成「再派一次」');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#419 只查本次要写的那个指针：派审计不看审校指针', async () => {
  const dir = await makeRepo('fields');
  try {
    const row = { id: '41905', reviewerChildId: 'cs-419-live' };
    assert.equal((await assertReviewerIdle(fakeEx('alive'), row, { root: dir })).ok, false, '派审校看 reviewerChildId');
    assert.deepEqual(
      await assertReviewerIdle(fakeEx('alive'), row, { root: dir, field: 'auditorChildId' }),
      { ok: true },
      '派审计只看 auditorChildId（审校在飞不妨碍另派审计）',
    );
    const both = { ...row, auditorChildId: 'cs-419-aud' };
    assert.equal(
      (await assertReviewerIdle(fakeEx('alive'), both, { root: dir, field: 'auditorChildId' })).code,
      'REVIEWER_IN_FLIGHT',
      '审计指针活着同样拒（两个审计并行会互相覆盖 audit 结论）',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#419 dispatch role=reviewer：审校还在飞 → 拒，且一个会话都不许起', async () => {
  const dir = await makeRepo('dispatch');
  const calls = [];
  const subagents = {
    listDescendants: async () => [],
    startActivation: async (spec) => { calls.push(spec); return { childId: spec?.childId ?? 'cs-419-new' }; },
    sendMessage: async () => ({ ok: true }),
  };
  try {
    await upsertIssue(dir, {
      id: '41910', title: 't', folders: ['src'], status: 'READY',
      progress: [{ at: '2026-12-29T00:00:00Z', text: '实现：改了 lib/x.js' }],
      reviewerChildId: 'cs-419-rv',
    });
    const refused = await dispatchIssue({
      dir, parent: { id: 'cs-419-parent' }, subagents,
      // 运行集里有它 = LIVE（makeDshExecutor 的 liveness 主证）
      agents: { get: (key) => (key === 'cs-419-rv' ? {} : undefined) },
      runCommand, issue: await getIssue(dir, '41910'), role: 'reviewer', prompt: '审 #41910',
    });
    assert.equal(refused.ok, false, `双审校要拒：${JSON.stringify(refused)}`);
    assert.equal(refused.code, 'REVIEWER_IN_FLIGHT');
    assert.match(refused.reason, /cs-419-rv/);
    assert.equal(calls.length, 0, '被拒的派单不许起会话（禁止 spawn）');
    const row = await getIssue(dir, '41910');
    assert.equal(row.reviewerChildId, 'cs-419-rv', '指针不许被覆盖成新会话');
    assert.equal(row.review, undefined, '被拒的派单不落 review 记录');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 判活与写指针原来是两段：判活在派单里、指针要等 dispatchIssue 返回后由工具层写，中间没有互斥。
// 竞赛现场（race-probe）显示两个并发派单都判成「没人审」，然后 startActivation 被调了 3 次。
// 修法是把判活之后的占位做成台账写锁内的 CAS，所以这条用例必须真的并发，不能顺序调两次。
test('#419 并发派两个审校：只有一个起得来，另一个按在飞拒（判活+占位不再有缝）', async () => {
  const dir = await makeRepo('race');
  const calls = [];
  const subagents = {
    listDescendants: async () => [],
    startActivation: async (spec) => { calls.push(spec); return { childId: spec?.childId ?? 'cs-419-race' }; },
    sendMessage: async () => ({ ok: true }),
  };
  try {
    await upsertIssue(dir, {
      id: '41930', title: 't', folders: ['src'], status: 'READY',
      progress: [{ at: '2026-12-29T00:00:00Z', text: '实现：改了 lib/x.js' }],
    });
    // 副本里要有可审的 commit（否则两条都会死在 REVIEW_EMPTY_DIFF，测不到这条闸）
    assert.equal((await ensureWorktree(dir, '41930', runCommand)).ok, true);
    const wt = join(dir, '.Concerto', 'worktrees', 'issue-41930');
    writeFileSync(join(wt, 'work.txt'), 'the work\n');
    for (const command of ['git add -A', 'git -c user.name=t -c user.email=t@t commit -q -m work']) {
      const r = await runCommand(command, { cwd: wt, timeoutMs: 60000 });
      assert.equal(r.code, 0, `${command} 失败：${r.stderr}`);
    }
    const dispatch = async () => dispatchIssue({
      dir, parent: { id: 'cs-419-parent' }, subagents, agents: { get: () => undefined },
      runCommand, issue: await getIssue(dir, '41930'), role: 'reviewer', prompt: '审 #41930',
    });
    const [a, b] = await Promise.all([dispatch(), dispatch()]);
    const ok = [a, b].filter((r) => r.ok);
    const refused = [a, b].filter((r) => !r.ok);
    assert.equal(ok.length, 1, `必须只起一个：${JSON.stringify([a, b])}`);
    assert.equal(refused.length, 1, `另一个要拒：${JSON.stringify([a, b])}`);
    assert.equal(refused[0].code, 'REVIEWER_IN_FLIGHT', `拒因要是 REVIEWER_IN_FLIGHT：${JSON.stringify(refused[0])}`);
    assert.equal(calls.length, 1, '并发下也只能起一个会话（startActivation 恰好一次）');
    const row = await getIssue(dir, '41930');
    assert.equal(row.reviewerChildId, ok[0].childId, '台账指针要指向真起来的那个会话');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 只清指针不打断会话，等于让老审校继续跑、新的又能起来 —— 上一轮审校把它判成高危。
test('#419 cancel 连带打断审校/审计会话：三个指针（含实现者）都要收到打断', async () => {
  const dir = await makeRepo('cancel-meta');
  const stopped = [];
  const runtime = createRuntime({
    ctx: {
      get: (key) => (key === 'subagents'
        ? { interrupt: async (sid) => { stopped.push(sid); return { ok: true }; } }
        : null),
    },
    config: {},
  });
  try {
    await upsertIssue(dir, { id: '41920', title: 't', status: 'RUNNING' });
    // childId 走 upsert 会被「会话登记必须存在」的守卫拦下（名字不是身份）—— 这条用例只测 cancel 的打断范围，
    // 所以直接按台账实况摆一份：三个指针各指一个会话。
    await mutateLedger(dir, (data) => {
      const row = (data.issues ?? []).find((it) => String(it?.id) === '41920');
      row.childId = 'cs-419-impl';
      row.reviewerChildId = 'cs-419-rv';
      row.auditorChildId = 'cs-419-au';
    }, { ids: ['41920'] });
    const cancelled = await runtime.cancelIssue(dir, '41920', null);
    assert.equal(cancelled.ok, true, `cancel 要成功：${JSON.stringify(cancelled)}`);
    assert.deepEqual(stopped.sort(), ['cs-419-au', 'cs-419-impl', 'cs-419-rv'], '三个会话都要打断，不只是实现者');
    assert.match(String(cancelled.text), /审校\/审计指针已清/, '回执要交代审校/审计会话也被打断、指针已清');
    const after = await getIssue(dir, '41920');
    assert.equal(String(after.reviewerChildId ?? ''), '', 'reviewerChildId 要清空');
    assert.equal(String(after.auditorChildId ?? ''), '', 'auditorChildId 要清空');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
