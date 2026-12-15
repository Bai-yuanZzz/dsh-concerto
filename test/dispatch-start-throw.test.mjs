import './helpers/coordinate-home.mjs';
/**
 * #154：`ex.start` 之后抛异常时，已铸出的 childId 不得随栈帧一起丢。
 *
 * 起会话是不可回退的副作用（执行器可能已经把会话建出来才抛）。裸异常逃出 dispatchIssue，
 * bounceToImplementer 的 catch 就把它压成一句「打回失败」：台账上没有 childId，重派会铸新
 * id 另开枝杈，后台还可能跑着一条无人认领的会话。
 *
 * 两条真实路径各钉一次：
 *   ① 直派（dispatchIssue worker 分支）→ { ok:false, code:'START_FAILED', childId } + 台账已记；
 *   ② 审校 FAIL 自动打回（handleChildEnd → bounceToImplementer）→ reviewNote 里带得回那个 id。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../lib/runner.js';
import { dispatchIssue, prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, isTombstoned, markChild, markOf, unmarkChild } from '../lib/session-roles.js';
import { createChildEnd } from '../lib/index-child-end.js';

async function git(cwd, args) {
  // gate: safe cwd 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码串，不接用户输入
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return r;
}

async function makeRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-154-${label}-`));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m base');
  return dir;
}

/** 执行器桩：startActivation 收到 spec 后把会话「建出来」再抛（模拟建好后钉沙箱/投递失败）。 */
function throwingSubagents(asked) {
  return () => ({
    listDescendants: async () => [],
    startActivation: async (spec) => {
      asked.id = String(spec?.childId ?? '');
      const err = new Error('start boom after create');
      err.childId = asked.id; // 执行器把已建出的 id 挂在异常上
      throw err;
    },
    sendMessage: async () => ({ ok: true }),
  });
}

test('#154 直派：ex.start 抛异常 → 结构化 START_FAILED 且 childId 落账', async () => {
  const dir = await makeRepo('direct');
  try {
    await upsertIssue(dir, { id: '15401', title: 't', folders: ['lib'], status: 'READY' });
    clearMarks();
    const asked = {};
    const tracked = [];
    const r = await dispatchIssue({
      dir,
      issue: { id: '15401', title: 't', folders: ['lib'] },
      prompt: '实现',
      parent: { id: 'p-15401' },
      subagents: throwingSubagents(asked)(),
      agents: {},
      runCommand,
      trackConcertoChild: (childId, d, issueId) => tracked.push({ childId, dir: d, issueId }),
    });
    assert.equal(r.ok, false, `应返回结构化失败而不是抛：${JSON.stringify(r)}`);
    assert.equal(r.code, 'START_FAILED');
    assert.ok(r.childId, `失败回执必须带回 childId：${JSON.stringify(r)}`);
    assert.equal(r.childId, asked.id, '带回的就是执行器手上的那个 childId');
    assert.ok(r.worktree, `失败回执要带副本路径（调用方拿不到就没法去现场看）：${JSON.stringify(r)}`);
    assert.match(r.reason, /boom/, '原因原样带上，不吞');

    // 失败出口的认领：身份 + 在飞表各登记一次，且登记的就是回执上那条会话。
    assert.deepEqual(tracked.map((t) => [t.childId, t.issueId]), [[r.childId, '15401']], `在飞表必须恰好登记一次：${JSON.stringify(tracked)}`);
    assert.equal(markOf(r.childId)?.role, 'worker', '身份标记必须落在同一个 childId 上（只 track 不 mark 会走错分支）');
    assert.match(String(r.adopted ?? ''), /已登记/, `回执要说明已认领：${JSON.stringify(r)}`);

    const row = await getIssue(dir, '15401');
    assert.equal(row.childId, r.childId, 'childId 已落台账（重派才能复用同一条会话）');
    assert.equal(row.status, 'RUNNING', '会话可能已在跑，状态不能停在 READY');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#154/#182 落账失败：结构化回执，且会话压根不起（写者位领不到就不许先起会话）', async () => {
  const dir = await makeRepo('ledger');
  const lock = join(dir, '.Concerto', 'issues.json.lock');
  try {
    await upsertIssue(dir, { id: '15403', title: 't', folders: ['lib'], status: 'READY' });
    clearMarks();
    const tracked = [];
    let started = false;
    // 用「台账写锁被占」让领取写者位那一步失败。#182 之后领取发生在起会话之前，
    // 所以这条路径的结论从「起完会话才发现落不了账」变成「根本没起会话」——
    // 更严也更安全：不会留下一个台账里没有的孤儿会话。
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: 'test-held' }));
    const r = await dispatchIssue({
      dir,
      issue: { id: '15403', title: 't', folders: ['lib'] },
      prompt: '实现',
      parent: { id: 'p-15403' },
      executor: {
        kind: 'fake', list: async () => [], isLive: () => false, send: async () => {},
        start: async ({ childId }) => { started = true; return { childId }; },
      },
      runCommand,
      trackConcertoChild: (childId, d, issueId) => tracked.push({ childId, dir: d, issueId }),
    });
    assert.equal(r.ok, false, `落账失败必须返回结构化回执而不是抛：${JSON.stringify(r)}`);
    assert.equal(r.code, 'LEDGER_FAILED');
    assert.equal(started, false);
    assert.deepEqual(tracked, [], '没起会话就不许登记进在飞表');
    assert.match(String(r.reason ?? ''), /没有起会话/, JSON.stringify(r));
  } finally {
    rmSync(lock, { force: true });
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
  }
});

test('#154 打回：审校 FAIL 触发 bounce，起会话抛异常时 reviewNote 带得回 childId', async () => {
  const dir = await makeRepo('bounce');
  try {
    const prepared = await prepareIssue({ dir, issue: { id: '15402', title: 't', folders: ['lib'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    await upsertIssue(dir, { id: '15402', title: 't', status: 'REVIEW', worktree: prepared.worktree });
    // #194：审校起点必须与副本 HEAD 对齐，否则 recordReview 判 REVIEW_UNBOUND 直接不落账，
    // bounce 就不会发生（生产里派单会记这一笔，夹具得替它记）。
    await upsertIssue(dir, {
      id: '15402',
      review: {
        startedAtSha: String((await runCommand('git rev-parse HEAD', { cwd: prepared.worktree, timeoutMs: 30000 })).stdout).trim(),
        startedAt: new Date().toISOString(),
      },
    });
    clearMarks();
    const parent = { id: 'p-15402', session: { header: { cwd: dir } } };
    const REVIEWER = 'rev-15402';
    markChild(REVIEWER, { role: 'reviewer', parentId: parent.id, label: 'issue:15402' });
    const asked = {};
    const tracked = [];
    const { handleChildEnd } = createChildEnd({
      ctx: {
        get: (svc) => (svc === 'agents' ? { get: (id) => (id === parent.id ? parent : null) } : undefined),
        logger: { info() {}, debug() {}, warn() {} },
      },
      config: { autoMerge: false },
      CONCERTO_CHILDREN: new Map([[REVIEWER, { dir, issueIds: ['15402'] }]]),
      trackConcertoChild: (childId, d, issueId) => tracked.push({ childId, dir: d, issueId }),
      executorFor: () => ({
        adapter: 'fake',
        caps: {},
        start: async (spec) => {
          asked.id = String(spec?.childId ?? '');
          const err = new Error('start boom after create');
          err.childId = asked.id;
          throw err;
        },
        send: async () => {},
        list: async () => [],
        isLive: () => false,
      }),
      makeMemoryFor: () => (async () => ''),
      autoMergeAfterPass: async () => {},
    });

    // 旁路结算：等 handleChildEnd 交回的 promise，等于等链路真实落定（#198）——
    // 不再按墙钟轮询台账（全量并发下链路没失败，只是被 git 子进程与调度拖过固定预算）。
    await handleChildEnd({ childId: REVIEWER, lastAssistantMessage: 'VERDICT: FAIL', stopReason: 'end_turn' });

    const row = await getIssue(dir, '15402');
    assert.ok(row?.reviewNote, `应落下 reviewNote，实际：${JSON.stringify(row)}`);
    assert.match(row.reviewNote, new RegExp(asked.id), '回执必须回传已建出的 childId');
    assert.match(row.reviewNote, /START_FAILED/, '分类成 START_FAILED，而不是裸异常文案');
    assert.match(row.reviewNote, /未确认/, '会话可能已建出时不许写成「打回失败」');
    assert.doesNotMatch(row.reviewNote, /打回失败/, '不许再压成一句「打回失败」');
    assert.match(row.reviewNote, /已记入台账/, '明确告诉人：id 没丢，重派可复用');
    assert.deepEqual(
      tracked.filter((t) => t.childId === asked.id).map((t) => t.issueId),
      ['15402'],
      `已建出/可能已建出的会话必须照常进在飞表（否则结束时报告无处回写）：${JSON.stringify(tracked)}`,
    );
    const after = await getIssue(dir, '15402');
    assert.equal(after.childId, asked.id, '打回路径同样把 childId 落进了台账');
  } finally {
    clearMarks();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
  }
});

test('#182 高危：判死换绑后 ex.start 抛出且没带回 id → 按领取前快照整体还原，再派一次仍能领到', async () => {
  const dir = await makeRepo('rollback');
  try {
    const prepared = await prepareIssue({ dir, issue: { id: '15404', title: 't', folders: ['lib'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const OLD = 'cs-15404-old';
    // #191：台账 childId 只收解析得出登记的值 —— 先登记老写者，再写台账（顺序变了，现场不变）。
    clearMarks();
    markChild(OLD, { role: 'worker', parentId: 'p-15404', label: 'issue:15404', issue: '15404', repo: dir, worktree: prepared.worktree });
    await upsertIssue(dir, { id: '15404', title: 't', folders: ['lib'], status: 'REVIEW', childId: OLD, role: 'worker', worktree: prepared.worktree });

    // 第一派：老写者判死 → 领到写者位；起会话抛出、异常上**没有** childId（会话真没建出来）。
    let startCalls = 0;
    const boom = {
      kind: 'fake', adapter: 'fake', caps: {},
      list: async () => [], isLive: () => false, liveness: async () => 'dead',
      send: async () => {},
      start: async () => { startCalls += 1; throw new Error('start boom no id'); },
    };
    const r1 = await dispatchIssue({
      dir, issue: { id: '15404', title: 't', folders: ['lib'] }, prompt: '实现',
      parent: { id: 'p-15404' }, executor: boom, runCommand, trackConcertoChild: () => {},
    });
    assert.equal(r1.ok, false, JSON.stringify(r1));
    assert.equal(r1.code, 'START_FAILED');
    assert.match(r1.reason, /整体还原/, `回执要说明写者位已还原、可直接重派：${JSON.stringify(r1)}`);
    assert.doesNotMatch(r1.reason, /settleIssue/, '出口不能再指向一个清不掉墓碑的死路');

    const afterFail = await getIssue(dir, '15404');
    assert.equal(afterFail.childId, OLD, '台账 childId 回到领取前的老写者');
    assert.equal(afterFail.status, 'REVIEW', 'status 回到领取前');
    assert.equal(afterFail.rebind ?? null, null, '换绑留痕一起撤掉');
    assert.equal(markOf(OLD)?.role, 'worker', '老会话的登记这一轮从没被动过');
    assert.equal(isTombstoned(OLD), false, '老会话不许留墓碑 —— 留了这张单就再也派不出去');
    assert.equal(markOf(r1.childId), undefined, '新会话的登记已撤销');

    // 第二派：老写者仍判死 → 正常换绑（回归点：以前这里撞 CHILD_TOMBSTONED，自动派单永远派不出去）。
    const ok = {
      kind: 'fake', adapter: 'fake', caps: {},
      list: async () => [], isLive: () => false, liveness: async () => 'dead',
      send: async () => {},
      start: async ({ childId }) => ({ childId }),
    };
    const r2 = await dispatchIssue({
      dir, issue: { id: '15404', title: 't', folders: ['lib'] }, prompt: '实现',
      parent: { id: 'p-15404' }, executor: ok, runCommand, trackConcertoChild: () => {},
    });
    assert.equal(r2.ok, true, `重派必须能领到写者位：${JSON.stringify(r2)}`);
    assert.notEqual(r2.childId, OLD);
    const afterOk = await getIssue(dir, '15404');
    assert.equal(afterOk.childId, r2.childId);
    assert.equal(afterOk.rebind?.from, OLD);
    assert.equal(isTombstoned(OLD), true, '真换绑成功之后才给老会话落墓碑');
    assert.equal(markOf(OLD), undefined, '老会话的登记在 finalize 时才撤');
    assert.equal(startCalls, 1, '失败那轮只起过一回会话');
  } finally {
    clearMarks();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
  }
});

test('#258 回滚：重做 FAILED 单（领取时 reopen 清理由）起会话失败 → 关单理由四件套一并还原', async () => {
  // 现场（四审）：可重做的 FAILED 单被领取时，台账同笔清掉 closedReason/By/At 与 reason（reopen 分支）；
  // 起会话失败后回滚只还原了 status，单子就停在「FAILED 但没理由」——与结算写入口的举证要求对不上。
  const dir = await makeRepo('rollback-reason');
  try {
    const prepared = await prepareIssue({ dir, issue: { id: '15406', title: 't', folders: ['lib'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const before = {
      id: '15406', title: 't', folders: ['lib'], status: 'FAILED', error: '上一轮跑挂',
      reason: '测试没跑过', closedReason: 'failed', closedReasonBy: 'lead',
      closedReasonAt: '2026-01-01T00:00:00.000Z', worktree: prepared.worktree,
    };
    await upsertIssue(dir, before, { reopen: true });

    const boom = {
      kind: 'fake', adapter: 'fake', caps: {},
      list: async () => [], isLive: () => false, liveness: async () => 'dead',
      send: async () => {},
      start: async () => { throw new Error('start boom no id'); },
    };
    const r = await dispatchIssue({
      dir, issue: { id: '15406', title: 't', folders: ['lib'] }, prompt: '实现',
      parent: { id: 'p-15406' }, executor: boom, runCommand, trackConcertoChild: () => {},
    });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'START_FAILED');
    assert.equal(r.rolledBack, true, `回滚必须干净：${JSON.stringify(r)}`);

    const row = await getIssue(dir, '15406');
    assert.equal(row.status, 'FAILED', 'status 退回 FAILED');
    assert.equal(row.reason, before.reason, '关单理由 reason 要还原，不许停在空串');
    assert.equal(row.closedReason, before.closedReason, 'closedReason 要还原');
    assert.equal(row.closedReasonBy, before.closedReasonBy, 'closedReasonBy 要还原');
    assert.equal(row.closedReasonAt, before.closedReasonAt, 'closedReasonAt 要还原');
  } finally {
    clearMarks();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
  }
});

test('#191 回滚：前任的登记已解析不到（TTL 清掉 / #191 之前没登记过）也要退得回去', async () => {
  // 回滚退回的是「方才台账里那个值」，不是新身份 —— 入口闸如果只认登记，这条路径整笔不落盘：
  // status / rebind 一起没退回，台账冻在「建不出的新 childId + RUNNING」，正是 #191 要防的形态。
  const dir = await makeRepo('rollback-unmarked');
  try {
    const prepared = await prepareIssue({ dir, issue: { id: '15405', title: 't', folders: ['lib'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const OLD = 'cs-15405-old';
    // 现场：台账认这个值，但 marks.json 里没有它的登记（登记过期被 TTL 清掉，或 #191 之前落的）。
    // 先登记老写者再写台账（#191 之后台账只收入口闸认得出的值），随后 unmarkChild 造出「前任无登记」。
    clearMarks();
    markChild(OLD, { role: 'worker', parentId: 'p-15405', label: 'issue:15405', issue: '15405', repo: dir, worktree: prepared.worktree });
    await upsertIssue(dir, { id: '15405', title: 't', folders: ['lib'], status: 'REVIEW', childId: OLD, role: 'worker', worktree: prepared.worktree });
    unmarkChild(OLD, { issue: '15405', repo: dir });
    assert.equal(markOf(OLD), undefined, '前提：老值此刻解析不到登记');

    const boom = {
      kind: 'fake', adapter: 'fake', caps: {},
      list: async () => [], isLive: () => false, liveness: async () => 'dead',
      send: async () => {},
      start: async () => { throw new Error('start boom no id'); },
    };
    const r = await dispatchIssue({
      dir, issue: { id: '15405', title: 't', folders: ['lib'] }, prompt: '实现',
      parent: { id: 'p-15405' }, executor: boom, runCommand, trackConcertoChild: () => {},
    });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'START_FAILED');
    assert.equal(r.rolledBack, true, `回滚必须干净：${JSON.stringify(r)}`);
    assert.match(r.reason, /整体还原/, `回执要说明写者位已还原、可直接重派：${JSON.stringify(r)}`);

    const row = await getIssue(dir, '15405');
    assert.equal(row.childId, OLD, '台账 childId 回到领取前的老写者（不许停在新 childId）');
    assert.equal(row.status, 'REVIEW', 'status 一起退回（不许冻在 RUNNING）');
    assert.equal(row.rebind ?? null, null, '换绑留痕一起撤掉');
    assert.equal(row.childIdRestored?.reason, 'rollback', '绕闸要留痕，事后可对账');
    assert.equal(row.childIdRestored?.childId, OLD, '留痕点名退回的是哪个值');
  } finally {
    clearMarks();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
  }
});
