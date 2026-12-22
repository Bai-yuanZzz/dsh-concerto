// #326 步骤5：审校 FAIL 三态机（返工 2 轮 → TRIAGING → PARKED）、分诊四动作与自动搁置。
// 覆盖：纯判定；真实结算边界（handleChildEnd → 台账）；set 入口（triageAction）；状态不进派单池。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild, markOf, unmarkChild } from '../lib/session-roles.js';
import { createChildEnd } from '../lib/index-child-end.js';
import { evaluateReviewFail, applyTriageAction, triageWakeText, TRIAGE_MAX } from '../lib/concerto-review-triage.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { eventsDir } from '../lib/concerto-memory-events.js';
import { checkTriage } from '../lib/concerto-dispatch-prepare.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
import { settleIssue } from '../lib/concerto-dispatch-land.js';
import { createRuntime } from '../lib/runtime.js';
import { registerWatchCommand } from '../lib/watcher-command.js';
import { deriveLive } from '../lib/concerto-live.js';
import { buildHeartbeatText } from '../lib/concerto-heartbeat.js';

const git = async (cwd, args) => {
  // gate: safe cwd 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码串，不接用户输入
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return r;
};

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-review-triage-'));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  await git(dir, 'init -q -b main');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q --allow-empty -m base');
  return dir;
}

test('纯状态机：返工 2 轮 → TRIAGING；2 次 triage 后仍 FAIL → 自动 PARKED', () => {
  assert.deepEqual(evaluateReviewFail({ reviewRounds: 0 }), { action: 'rework', reviewRounds: 1 });
  assert.deepEqual(evaluateReviewFail({ reviewRounds: 1 }), { action: 'rework', reviewRounds: 2 });
  assert.equal(evaluateReviewFail({ reviewRounds: 2, reviewTriage: { attempts: 0 } }).action, 'triage');
  assert.equal(evaluateReviewFail({ reviewRounds: 2, reviewTriage: { attempts: TRIAGE_MAX } }).action, 'park');
});

test('triage 四动作：continue 需 note 并重置轮次；split 1–3 子单；park 需恢复条件；达上限只许 park', () => {
  assert.equal(applyTriageAction({ action: 'continue', reviewTriage: {} }).code, 'TRIAGE_NOTE_REQUIRED');
  const c = applyTriageAction({ action: 'continue', note: '逐条修订', reviewTriage: {} });
  assert.equal(c.ok, true);
  assert.equal(c.patch.status, 'READY');
  assert.equal(c.patch.reviewRounds, 0);
  assert.equal(applyTriageAction({ action: 'split', children: ['a', 'b', 'c', 'd'], reviewTriage: {} }).code, 'TRIAGE_SPLIT_LIMIT');
  assert.equal(applyTriageAction({ action: 'split', children: ['a'], issueId: 'a', reviewTriage: {} }).code, 'TRIAGE_SPLIT_SELF');
  const sp = applyTriageAction({ action: 'split', children: ['31', '32'], issueId: '30', knownIssues: ['30', '31', '32'], reviewTriage: {} });
  assert.equal(sp.patch.status, 'PARKED');
  assert.deepEqual(sp.patch.reviewTriage.children, ['31', '32']);
  assert.ok(sp.patch.reviewTriage.parkedReason, 'split parked needs parkedReason');
  assert.ok(sp.patch.reviewTriage.resumeWhen, 'split parked needs resumeWhen');
  assert.equal(applyTriageAction({ action: 'split', children: ['99'], issueId: '30', knownIssues: ['30'], reviewTriage: {} }).code, 'TRIAGE_CHILD_UNKNOWN');
  assert.equal(applyTriageAction({ action: 'park', note: 'x', reviewTriage: {} }).code, 'TRIAGE_NOTE_REQUIRED');
  assert.equal(applyTriageAction({ action: 'continue', note: 'x', reviewTriage: { attempts: TRIAGE_MAX } }).code, 'TRIAGE_LIMIT');
  assert.equal(applyTriageAction({ action: 'park', note: 'x', resumeWhen: '条件满足', reviewTriage: { attempts: TRIAGE_MAX } }).ok, true);
});

async function finishReviewerFail(issueId, seed, { onPrompt, dirty, catchEnd, message = 'VERDICT: FAIL' } = {}) {
  const dir = await makeRepo();
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const sha = String((await git(prepared.worktree, 'rev-parse HEAD')).stdout).trim();
  await upsertIssue(dir, {
    id: issueId, status: 'REVIEW', worktree: prepared.worktree,
    review: { startedAtSha: sha, startedAt: new Date().toISOString() },
    ...seed,
  });
  if (dirty) writeFileSync(join(prepared.worktree, 'uncommitted.txt'), 'dirty\n');
  clearMarks();
  const REVIEWER = `rev-${issueId}`;
  const parentId = `lead-${issueId}`;
  markChild(REVIEWER, { role: 'reviewer', parentId, label: `issue:${issueId}` });
  const sessionController = onPrompt
    ? { resolveAgent: async () => ({ agent: {} }), prompt: async (payload) => { onPrompt(payload); } }
    : undefined;
  const { handleChildEnd } = createChildEnd({
    ctx: {
      get: (svc) => (svc === 'agents' ? { get: () => null } : svc === 'sessionController' ? sessionController : undefined),
      logger: { info() {}, debug() {}, warn() {} },
    },
    config: { autoMerge: false },
    CONCERTO_CHILDREN: new Map([[REVIEWER, { dir, issueIds: [issueId] }]]),
    trackConcertoChild: () => {},
    executorFor: () => ({ adapter: 'fake', caps: {}, start: async () => ({ childId: `w-${issueId}` }), send: async () => {}, list: async () => [], isLive: () => false }),
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async () => {},
  });
  const ended = handleChildEnd({ childId: REVIEWER, lastAssistantMessage: message, stopReason: 'end_turn' });
  if (catchEnd) await ended.catch(() => {});
  else await ended;
  const row = await getIssue(dir, issueId);
  return { dir, row, worktree: prepared.worktree };
}

function cleanup(dir) {
  clearMarks();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
}

test('结算边界：第 3 次审校 FAIL → 不再打回，转 TRIAGING 并留分诊唤醒进度', async () => {
  const { dir, row } = await finishReviewerFail('326t1', { reviewRounds: 2 });
  try {
    assert.equal(row.status, 'TRIAGING', JSON.stringify(row));
    assert.match(String(row.reviewNote ?? ''), /TRIAGING/);
    assert.ok(row.progress?.some((p) => /转 TRIAGING/.test(p.text)), JSON.stringify(row.progress));
    // 不进自动打回：不建实现者会话（没有 worker 登记）
    assert.equal(markOf('w-326t1'), undefined);
  } finally { cleanup(dir); }
});

test('结算边界：2 次 triage 后仍 FAIL → 自动 PARKED', async () => {
  const { dir, row } = await finishReviewerFail('326t2', { reviewRounds: 2, reviewTriage: { attempts: TRIAGE_MAX, history: [] } });
  try {
    assert.equal(row.status, 'PARKED', JSON.stringify(row));
    assert.equal(row.reviewTriage.attempts, TRIAGE_MAX);
    assert.match(String(row.reviewTriage.parkedReason ?? ''), /自动搁置/);
    assert.match(String(row.reviewTriage.parkedReason ?? ''), /triage 2 次/);
    assert.ok(String(row.reviewTriage.resumeWhen ?? '').trim(), JSON.stringify(row.reviewTriage));
    assert.equal(row.reviewTriage.history.at(-1).resumeWhen, row.reviewTriage.resumeWhen);
    assert.equal(row.triage, undefined, '分流档位 issue.triage 与审校 triage 必须是两个字段');
  } finally { cleanup(dir); }
});

test('结算边界：转 TRIAGING 经 messenger 唤醒主管（成功路径可观测）', async () => {
  const calls = [];
  const { dir, row } = await finishReviewerFail('326t3', { reviewRounds: 2 }, { onPrompt: (payload) => calls.push(payload) });
  try {
    assert.equal(row.status, 'TRIAGING', JSON.stringify(row));
    assert.equal(calls.length, 1, JSON.stringify(calls));
    assert.equal(calls[0].sessionId, 'lead-326t3');
    assert.match(calls[0].content[0].text, /TRIAGING/);
    assert.match(calls[0].content[0].text, /\[来源:会话Agent reviewer\//);
    assert.ok(row.progress?.some((p) => /已唤醒主管分诊（经 messenger）/.test(p.text)), JSON.stringify(row.progress));
  } finally { cleanup(dir); }
});

test('set triageAction：continue 放回 READY 并重置轮次；progress 留痕；达上限拒 continue', async () => {
  const dir = await makeRepo();
  try {
    await upsertIssue(dir, { id: '326s1', title: 't', status: 'TRIAGING', reviewRounds: 2, reviewTriage: { attempts: 0, history: [] } });
    const deps = { runCommand, resolveIssueDir: (d) => d, trackConcertoChild: () => {}, executorFor: () => null };
    const out = await setAction({
      deps, args: { id: '326s1', triageAction: 'continue', triageNote: '修 A、补 B' }, exec: { agent: ROOT_AGENT }, dir,
    });
    assert.equal(out.ok, undefined, JSON.stringify(out));
    const row = await getIssue(dir, '326s1');
    assert.equal(row.status, 'READY');
    assert.equal(row.reviewRounds, 0);
    assert.equal(row.reviewTriage.attempts, 1);
    assert.ok(row.progress?.some((p) => /分诊决定：continue/.test(p.text)));
    const audit = readFileSync(join(eventsDir(dir), 'workspace.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(audit.some((e) => e.type === 'triage_decision' && e.issue === '326s1' && e.action === 'continue'), JSON.stringify(audit));

    await upsertIssue(dir, { id: '326s2', title: 't', status: 'TRIAGING', reviewTriage: { attempts: TRIAGE_MAX, history: [] } });
    const refused = await setAction({
      deps, args: { id: '326s2', triageAction: 'continue', triageNote: 'x' }, exec: { agent: ROOT_AGENT }, dir,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'TRIAGE_LIMIT');
    assert.equal((await getIssue(dir, '326s2')).status, 'TRIAGING');

    await upsertIssue(dir, { id: '326s3', title: 't', status: 'REVIEW' });
    const notTriaging = await setAction({
      deps, args: { id: '326s3', triageAction: 'continue', triageNote: 'x' }, exec: { agent: ROOT_AGENT }, dir,
    });
    assert.equal(notTriaging.ok, false);
    assert.equal(notTriaging.code, 'TRIAGE_NOT_TRIAGING');
    const row3 = await getIssue(dir, '326s3');
    assert.equal(row3.status, 'REVIEW');
    assert.equal(row3.reviewTriage, undefined);
  } finally { cleanup(dir); }
});

test('审校 FAIL 未落账（脏副本 REVIEW_DIRTY_COPY）：不返工、不转 TRIAGING、不消耗轮次与审计', async () => {
  const { dir, row } = await finishReviewerFail(
    '326r1', { reviewRounds: 2, reviewTriage: { attempts: 0, history: [] } }, { dirty: true, catchEnd: true },
  );
  try {
    assert.equal(row.status, 'REVIEW', JSON.stringify(row));
    assert.equal(row.reviewRounds, 2);
    assert.equal(row.reviewTriage?.attempts ?? 0, 0);
    assert.equal(row.review?.verdict, undefined);
    assert.equal(markOf('w-326r1'), undefined);
    assert.ok(row.progress?.some((p) => /审校结论未落账/.test(p.text)), JSON.stringify(row.progress));
    const evFile = join(eventsDir(dir), 'workspace.jsonl');
    const evs = existsSync(evFile) ? readFileSync(evFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    assert.equal(evs.filter((e) => (e.type === 'triage_decision' || e.kind === 'triage_decision')).length, 0, JSON.stringify(evs));
  } finally { cleanup(dir); }
});

test('PARKED 重开：reviewRounds 与 triage.attempts 清零（保留 history），下一次 FAIL 回到返工', async () => {
  const dir = await makeRepo();
  try {
    const history = [{ at: '2026-12-21T00:00:00.000Z', action: 'park', note: 'x', resumeWhen: 'y' }];
    await upsertIssue(dir, {
      id: '326p1', title: 't', status: 'PARKED', reviewRounds: 2,
      reviewTriage: { attempts: TRIAGE_MAX, history, parkedReason: 'x', resumeWhen: 'y' },
    });
    const deps = { runCommand, resolveIssueDir: (d) => d, trackConcertoChild: () => {}, executorFor: () => null };
    const out = await setAction({
      deps, args: { id: '326p1', status: 'READY' }, exec: { agent: ROOT_AGENT }, dir,
    });
    assert.match(String(out.report ?? ''), /READY/, JSON.stringify(out));
    const row = await getIssue(dir, '326p1');
    assert.equal(row.status, 'READY');
    assert.equal(row.reviewRounds, 0);
    assert.equal(row.reviewTriage.attempts, 0);
    assert.deepEqual(row.reviewTriage.history, history);
    assert.deepEqual(evaluateReviewFail({ reviewRounds: row.reviewRounds, reviewTriage: row.reviewTriage }), { action: 'rework', reviewRounds: 1 });
  } finally { cleanup(dir); }
});

test('set triage=branch 不清掉 reviewTriage：attempts/history 保留，triage 上限仍生效', async () => {
  const dir = await makeRepo();
  try {
    const history = [{ at: '2026-12-21T00:00:00.000Z', action: 'continue', note: 'x' }];
    await upsertIssue(dir, {
      id: '326x1', title: 't', status: 'TRIAGING', reviewRounds: 2,
      triage: { decision: 'split', at: '2026-12-21T00:00:00.000Z', by: 'lead' },
      reviewTriage: { attempts: TRIAGE_MAX, history, children: ['41', '42'] },
    });
    const deps = { runCommand, resolveIssueDir: (d) => d, trackConcertoChild: () => {}, executorFor: () => null };
    await setAction({
      deps, args: { id: '326x1', triage: 'branch' }, exec: { agent: ROOT_AGENT }, dir,
    });
    const row = await getIssue(dir, '326x1');
    assert.equal(row.triage.decision, 'branch', JSON.stringify(row.triage));
    assert.equal(row.reviewTriage.attempts, TRIAGE_MAX, 'set triage=branch 不得清掉审校 triage 次数');
    assert.deepEqual(row.reviewTriage.history, history);
    assert.deepEqual(row.reviewTriage.children, ['41', '42']);
    const refused = await setAction({
      deps, args: { id: '326x1', triageAction: 'continue', triageNote: 'x' }, exec: { agent: ROOT_AGENT }, dir,
    });
    assert.equal(refused.code, 'TRIAGE_LIMIT', '上限仍按 reviewTriage.attempts 判');
  } finally { cleanup(dir); }
});

test('dispatch 分流只看 issue.triage：reviewTriage 不会把 worker 拦成 TRIAGE_SPLIT', () => {
  const branch = {
    id: '326d1', write_scope: ['lib/**'],
    triage: { decision: 'branch', at: '2026-12-21T00:00:00.000Z', by: 'lead' },
    reviewTriage: { attempts: 1, history: [{ at: 'x', action: 'split' }] },
  };
  const ok = checkTriage({ issues: [branch], issue: branch, issueId: '326d1', wantRole: 'worker' });
  assert.equal(ok.ok, undefined, JSON.stringify(ok));
  assert.equal(ok.ledgerRow.id, '326d1');
  const split = { id: '326d2', triage: { decision: 'split', at: 'x', by: 'lead' } };
  assert.equal(checkTriage({ issues: [split], issue: split, issueId: '326d2', wantRole: 'worker' }).code, 'TRIAGE_SPLIT');
});

test('triageWakeText：剩余 triage 次数随 attempts 递减（0 → 2 次，1 → 1 次）', () => {
  assert.match(triageWakeText({ issueId: '1', reviewRounds: 2, attempts: 0 }), /已用 triage 决定 0\/2 次；还可用 2 次/);
  assert.match(triageWakeText({ issueId: '1', reviewRounds: 2, attempts: 1 }), /已用 triage 决定 1\/2 次；还可用 1 次/);
});

test('set triageAction 四动作：scope/park/split 落台账、progress、audit；split 校验子单存在', async () => {
  const dir = await makeRepo();
  const deps = { runCommand, resolveIssueDir: (d) => d, trackConcertoChild: () => {}, executorFor: () => null };
  try {
    // scope → READY + 轮次清零，清掉旧 parkedReason/resumeWhen
    await upsertIssue(dir, { id: '326sc', title: 't', status: 'TRIAGING', reviewRounds: 2, reviewTriage: { attempts: 0, history: [], parkedReason: '旧', resumeWhen: '旧条件' } });
    const sc = await setAction({ deps, args: { id: '326sc', triageAction: 'scope', triageNote: '收窄到 lib 并发' }, exec: { agent: ROOT_AGENT }, dir });
    assert.equal(sc.ok, undefined, JSON.stringify(sc));
    const r1 = await getIssue(dir, '326sc');
    assert.equal(r1.status, 'READY');
    assert.equal(r1.reviewRounds, 0);
    assert.equal(r1.reviewTriage.lastAction, 'scope');
    assert.equal(r1.reviewTriage.parkedReason, undefined);
    assert.equal(r1.reviewTriage.resumeWhen, undefined);
    assert.ok(r1.progress?.some((p) => /分诊决定：scope/.test(p.text)));

    // park → PARKED + 原因/恢复条件
    await upsertIssue(dir, { id: '326pk', title: 't', status: 'TRIAGING', reviewRounds: 2, reviewTriage: { attempts: 1, history: [] } });
    const pk = await setAction({ deps, args: { id: '326pk', triageAction: 'park', triageNote: '依赖不可复现', triageResumeWhen: '依赖修好后重开' }, exec: { agent: ROOT_AGENT }, dir });
    assert.equal(pk.ok, undefined, JSON.stringify(pk));
    const r2 = await getIssue(dir, '326pk');
    assert.equal(r2.status, 'PARKED');
    assert.equal(r2.reviewTriage.attempts, 2);
    assert.equal(r2.reviewTriage.parkedReason, '依赖不可复现');
    assert.equal(r2.reviewTriage.resumeWhen, '依赖修好后重开');
    assert.ok(r2.progress?.some((p) => /分诊决定：park/.test(p.text)));

    // split → PARKED + children + parkedReason/resumeWhen；子单必须已在台账
    await upsertIssue(dir, { id: '326c1', title: 'c1', status: 'READY' });
    await upsertIssue(dir, { id: '326c2', title: 'c2', status: 'READY' });
    await upsertIssue(dir, { id: '326sp', title: 't', status: 'TRIAGING', reviewRounds: 2, reviewTriage: { attempts: 0, history: [] } });
    const sp = await setAction({ deps, args: { id: '326sp', triageAction: 'split', triageChildren: ['326c1', '326c2'] }, exec: { agent: ROOT_AGENT }, dir });
    assert.equal(sp.ok, undefined, JSON.stringify(sp));
    const r3 = await getIssue(dir, '326sp');
    assert.equal(r3.status, 'PARKED');
    assert.deepEqual(r3.reviewTriage.children, ['326c1', '326c2']);
    assert.ok(r3.reviewTriage.parkedReason, JSON.stringify(r3.reviewTriage));
    assert.ok(r3.reviewTriage.resumeWhen, JSON.stringify(r3.reviewTriage));
    assert.ok(r3.progress?.some((p) => /子单：326c1、326c2/.test(p.text)), JSON.stringify(r3.progress));

    const audit = readFileSync(join(eventsDir(dir), 'workspace.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(audit.some((e) => e.type === 'triage_decision' && e.issue === '326sp' && e.action === 'split' && JSON.stringify(e.children) === '["326c1","326c2"]'), JSON.stringify(audit));
    assert.ok(audit.some((e) => e.type === 'triage_decision' && e.issue === '326pk' && e.action === 'park'), JSON.stringify(audit));
    assert.ok(audit.some((e) => e.type === 'triage_decision' && e.issue === '326sc' && e.action === 'scope'), JSON.stringify(audit));

    // split 不存在的子单 → 拒，台账不动
    await upsertIssue(dir, { id: '326sp2', title: 't', status: 'TRIAGING', reviewRounds: 2, reviewTriage: { attempts: 0, history: [] } });
    const bad = await setAction({ deps, args: { id: '326sp2', triageAction: 'split', triageChildren: ['99999'] }, exec: { agent: ROOT_AGENT }, dir });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'TRIAGE_CHILD_UNKNOWN');
    const r4 = await getIssue(dir, '326sp2');
    assert.equal(r4.status, 'TRIAGING');
    assert.equal(r4.reviewTriage.children, undefined);
  } finally { cleanup(dir); }
});

test('结算边界：返工未派出（NO_PARENT）不消耗 reviewRounds', async () => {
  const { dir, row } = await finishReviewerFail('326b1', { reviewRounds: 0 });
  try {
    assert.equal(row.status, 'REVIEW', JSON.stringify(row));
    assert.equal(row.reviewRounds, 0, '没派出实现者会话就不该 +1 轮次');
    assert.equal(Math.trunc(Number(row.review?.bounces) || 0), 0);
    assert.match(String(row.reviewNote ?? ''), /NO_PARENT/);
    assert.ok(row.progress?.some((p) => /返工未派出/.test(p.text)), JSON.stringify(row.progress));
  } finally { cleanup(dir); }
});

test('set triageAction 四动作只认根会话：worker/子会话/未知身份全拒，台账不变', async () => {
  const dir = await makeRepo();
  clearMarks();
  try {
    markChild('w-326triage', { role: 'worker', parentId: 'root-326-test', label: 'issue:326triage' });
    await upsertIssue(dir, {
      id: '326tg', title: 't', status: 'TRIAGING', reviewRounds: 2,
      reviewTriage: { attempts: 0, history: [] },
    });
    const deps = { runCommand, resolveIssueDir: (d) => d, trackConcertoChild: () => {}, executorFor: () => null };
    const actions = [
      { triageAction: 'continue', triageNote: 'worker 自行重开' },
      { triageAction: 'scope', triageNote: 'worker 自行改范围' },
      { triageAction: 'park', triageNote: 'worker 自行搁置', triageResumeWhen: 'x' },
      { triageAction: 'split', triageChildren: ['99999'] },
    ];
    const agents = [
      { id: 'w-326triage' },
      { session: { header: { id: 'sub-326triage', parentSession: 'root-326-test', origin: 'subagent' } } },
      null,
    ];
    for (const agent of agents) {
      for (const extra of actions) {
        const out = await setAction({ deps, args: { id: '326tg', ...extra }, exec: { agent }, dir });
        assert.equal(out.ok, false, JSON.stringify({ agent, extra, out }));
        assert.equal(out.code, 'TRIAGE_APPROVAL_REQUIRED', JSON.stringify({ agent, extra, out }));
      }
    }
    const row = await getIssue(dir, '326tg');
    assert.equal(row.status, 'TRIAGING');
    assert.equal(row.reviewRounds, 2);
    assert.equal(row.reviewTriage.attempts, 0);
    assert.deepEqual(row.reviewTriage.history, []);
    assert.equal(row.progress?.some((p) => /分诊决定/.test(p.text)), false);
  } finally { clearMarks(); cleanup(dir); }
});

test('PARKED/TRIAGING 的所有状态出边只认根会话：worker/子会话/未知身份全拒且计数不变，根会话可重开 PARKED 并清零', async () => {
  const dir = await makeRepo();
  clearMarks();
  try {
    markChild('w-326reopen', { role: 'worker', parentId: 'root-326-test', label: 'issue:326reopen' });
    const deps = { runCommand, resolveIssueDir: (d) => d, trackConcertoChild: () => {}, executorFor: () => null };
    const rows = [
      { id: '326ro1', prev: 'PARKED', attempts: 2 },
      { id: '326ro2', prev: 'TRIAGING', attempts: 1 },
    ];
    for (const cfg of rows) {
      await upsertIssue(dir, {
        id: cfg.id, title: 't', status: cfg.prev, reviewRounds: 2,
        reviewTriage: { attempts: cfg.attempts, history: [{ at: 'x', action: 'continue' }] },
      });
      const agents = [
        { id: 'w-326reopen' },
        { session: { header: { id: 'sub-326reopen', parentSession: 'root-326-test', origin: 'subagent' } } },
        null,
      ];
      for (const status of ['READY', 'REVIEW', 'RUNNING', 'DONE', 'FAILED']) {
        for (const agent of agents) {
          const out = await setAction({ deps, args: { id: cfg.id, status }, exec: { agent }, dir });
          assert.equal(out.ok, false, JSON.stringify({ cfg, status, agent, out }));
          assert.equal(out.code, 'REOPEN_APPROVAL_REQUIRED', JSON.stringify({ cfg, status, agent, out }));
          const row = await getIssue(dir, cfg.id);
          assert.equal(row.status, cfg.prev, JSON.stringify(row));
          assert.equal(row.reviewRounds, 2, JSON.stringify(row));
          assert.equal(row.reviewTriage.attempts, cfg.attempts, JSON.stringify(row));
        }
      }
    }
    const rootOut = await setAction({ deps, args: { id: '326ro1', status: 'READY' }, exec: { agent: ROOT_AGENT }, dir });
    assert.notEqual(rootOut.ok, false, JSON.stringify(rootOut));
    const reopened = await getIssue(dir, '326ro1');
    assert.equal(reopened.status, 'READY');
    assert.equal(reopened.reviewRounds, 0);
    assert.equal(reopened.reviewTriage.attempts, 0);
    assert.deepEqual(reopened.reviewTriage.history, [{ at: 'x', action: 'continue' }]);
    const tgOut = await setAction({ deps, args: { id: '326ro2', status: 'READY' }, exec: { agent: ROOT_AGENT }, dir });
    assert.notEqual(tgOut.ok, false, JSON.stringify(tgOut));
    const tg = await getIssue(dir, '326ro2');
    assert.equal(tg.status, 'READY');
    assert.equal(tg.reviewTriage.attempts, 1, '直接 status 写入不替 triageAction 清次数（根会话也保留）');
  } finally { clearMarks(); cleanup(dir); }
});

// #326 审校：冻结态守卫不能只测 set。settle/cancel 这些既有路径也写状态，
// 守卫拒了却把返回值丢掉 = 假成功（回执说已落账、台账没动）。这里钉真结算路径与 cancel 两条入口。
test('结算守卫：PARKED/TRIAGING 的 settle 无主 Agent 身份被拒，不假成功不改台账；根会话可正常关单', async () => {
  const dir = await makeRepo();
  clearMarks();
  try {
    for (const [id, prev] of [['326sg1', 'PARKED'], ['326sg2', 'TRIAGING']]) {
      await upsertIssue(dir, { id, title: 't', status: prev, reviewRounds: 2, reviewTriage: { attempts: 1, history: [] } });
      for (const outcome of [
        { ok: true, closedReason: 'abandoned', closedBy: 'w', reason: '人工中止' },
        { ok: false, error: '子会话挂了' },
        { ok: true, report: '迟到的实现者报告' },
      ]) {
        const out = await settleIssue(dir, id, outcome);
        assert.equal(out.ok, false, JSON.stringify({ prev, outcome, out }));
        assert.equal(out.code, 'REOPEN_APPROVAL_REQUIRED', JSON.stringify({ prev, outcome, out }));
        assert.equal(out.status, prev);
        const row = await getIssue(dir, id);
        assert.equal(row.status, prev, '台账状态不许动');
        assert.equal(row.closedReason, undefined, '关单理由不许写');
        assert.equal(row.report, undefined, '报告不许落');
        assert.equal(row.reviewRounds, 2);
      }
    }
    await upsertIssue(dir, { id: '326sg3', title: 't', status: 'PARKED', reviewRounds: 2, reviewTriage: { attempts: 2, history: [] } });
    const ok = await settleIssue(dir, '326sg3', {
      ok: true, closedReason: 'abandoned', closedBy: 'root', reason: '人工中止', agent: ROOT_AGENT,
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const row = await getIssue(dir, '326sg3');
    assert.equal(row.status, 'DONE');
    assert.equal(row.closedReason, 'abandoned');
  } finally { clearMarks(); cleanup(dir); }
});

test('cancel 入口：PARKED/TRIAGING 只认主 Agent；非主身份拒 REOPEN_APPROVAL_REQUIRED 且不结算、不谎报已中止', async () => {
  const dir = await makeRepo();
  clearMarks();
  try {
    await upsertIssue(dir, { id: '326cx1', title: 't', status: 'PARKED', reviewRounds: 2, reviewTriage: { attempts: 2, history: [] } });
    const runtime = createRuntime({ ctx: { get: () => null }, config: {} });
    const refused = await runtime.cancelIssue(dir, '326cx1', { id: 'w-326-cancel' });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.code, 'REOPEN_APPROVAL_REQUIRED');
    assert.doesNotMatch(String(refused.text ?? ''), /已中止/, '被拒不许回「已中止」');
    let row = await getIssue(dir, '326cx1');
    assert.equal(row.status, 'PARKED');
    assert.equal(row.closedReason, undefined);
    const ok = await runtime.cancelIssue(dir, '326cx1', ROOT_AGENT);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    row = await getIssue(dir, '326cx1');
    assert.equal(row.status, 'DONE');
    assert.equal(row.closedReason, 'abandoned');
  } finally { clearMarks(); cleanup(dir); }
});

test('watcher cancel：PARKED/TRIAGING 非主身份拒 kind:error，不打断子会话、不改台账', async () => {
  const dir = await makeRepo();
  clearMarks();
  try {
    await upsertIssue(dir, { id: '326cw1', title: 't', status: 'TRIAGING', reviewRounds: 2, reviewTriage: { attempts: 1, history: [] } });
    let handler = null;
    let stopped = 0;
    registerWatchCommand({
      ctx: { commands: { register: (def) => { handler = def.handler; return () => {}; } } },
      config: {},
      sessionCwd: () => dir,
      executorFor: () => ({ stop() { stopped += 1; } }),
      CONCERTO_CHILDREN: new Map(),
    }, {});
    const r = await handler({ agent: { name: 'w-326-watch' }, rawInput: 'cancel 326cw1' });
    assert.equal(r.kind, 'error', JSON.stringify(r));
    assert.match(String(r.text ?? ''), /冻结态/);
    assert.equal(stopped, 0, '被拒前不许打断子会话');
    const row = await getIssue(dir, '326cw1');
    assert.equal(row.status, 'TRIAGING');
    assert.equal(row.closedReason, undefined);
  } finally { clearMarks(); cleanup(dir); }
});

test('现场视图：live 把 TRIAGING/PARKED 列进等主管，心跳单独行点名单号', () => {
  const issues = [
    { id: '1', status: 'TRIAGING' },
    { id: '2', status: 'PARKED' },
    { id: '3', status: 'FAILED' },
  ];
  const live = deriveLive('/repo', { issues }, new Date('2026-06-01T00:00:00.000Z'));
  assert.deepEqual(live.awaitingMe, [
    { id: '1', why: '待分诊' },
    { id: '2', why: '已搁置（等恢复条件）' },
  ]);
  assert.deepEqual(live.stuck, [{ id: '3', why: '失败' }], 'PARKED 不是失败，别混进挂了');
  const text = buildHeartbeatText({ repo: 'r', issues, now: Date.parse('2026-06-01T00:00:00.000Z') });
  assert.match(text, /待分诊 1：#1 · 搁置 1：#2/, text);
});

for (const status of ['PARKED', 'TRIAGING', 'FAILED']) {
  test(`迟到/重复的审校 FAIL 事件在 ${status} 单上：不改状态、不写审校、不唤醒主管`, async () => {
    const wakes = [];
    const { dir, row } = await finishReviewerFail('326late', {
      status,
      reviewRounds: 0,
      reviewTriage: { attempts: 0, history: [] },
      onPrompt: (p) => wakes.push(p),
    });
    assert.equal(row.status, status);
    assert.equal(row.reviewRounds, 0);
    assert.equal(row.reviewTriage?.attempts, 0);
    assert.equal(row.review?.verdict, undefined, '迟到事件不得写审校结论');
    assert.equal(wakes.length, 0, '迟到事件不得唤醒主管');
    assert.match(JSON.stringify(row.progress ?? []), /被忽略/);
    rmSync(dir, { recursive: true, force: true });
  });
}

test('迟到/重复的无 verdict 审校事件在非 REVIEW 单上：不写 reviewGaps/reviewNote/progress', async () => {
  for (const status of ['PARKED', 'TRIAGING', 'FAILED']) {
    const { dir, row } = await finishReviewerFail('326late-nov', {
      status,
      reviewNote: '原有备注',
    }, { message: '审校没有给出结论' });
    try {
      assert.equal(row.status, status);
      assert.equal(row.reviewNote, '原有备注', '非 REVIEW 单不得被迟到 gap 改写 reviewNote');
      assert.equal(row.reviewGaps, undefined, '非 REVIEW 单不得追加 reviewGaps');
      assert.equal(row.progress?.length ?? 0, 0, '非 REVIEW 单不得追加迟到进度');
    } finally { cleanup(dir); }
  }
});

test('待合并区（REVIEW）的无 verdict 审校仍记录 gap/备注/进度（正例）', async () => {
  const { dir, row } = await finishReviewerFail('326late-pos', {}, { message: '审校没有给出结论' });
  try {
    assert.equal(row.status, 'REVIEW');
    assert.equal(row.reviewGaps?.length, 1, JSON.stringify(row));
    assert.ok(String(row.reviewNote ?? '').trim(), JSON.stringify(row));
    assert.ok(row.progress?.some((p) => /审校未完成/.test(p.text)), JSON.stringify(row.progress));
  } finally { cleanup(dir); }
});

test('worker 在普通 opts 里塞 system:true 也绕不过冻结态（store 层）', async () => {
  const dir = await makeRepo();
  clearMarks();
  try {
    await upsertIssue(dir, { id: '326sys', title: 't', status: 'PARKED', closedReason: '' });
    markChild('w-326sys', { role: 'worker', parentId: 'root-326sys', label: 'issue:326sys' });
    const r1 = await upsertIssue(dir, { id: '326sys', status: 'READY' }, { agent: { session: { header: { id: 'w-326sys', parentSession: 'root-326sys', origin: 'subagent' } } }, system: true });
    assert.equal(r1.ok, false, JSON.stringify(r1));
    assert.equal((await getIssue(dir, '326sys')).status, 'PARKED');
    await upsertIssue(dir, { id: '326sys', status: 'TRIAGING' }, { agent: ROOT_AGENT });
    const r2 = await upsertIssue(dir, { id: '326sys', status: 'REVIEW' }, { agent: { session: { header: { id: 'w-326sys', parentSession: 'root-326sys', origin: 'subagent' } } }, system: true });
    assert.equal(r2.ok, false, JSON.stringify(r2));
    assert.equal((await getIssue(dir, '326sys')).status, 'TRIAGING');
  } finally { clearMarks(); cleanup(dir); }
});
