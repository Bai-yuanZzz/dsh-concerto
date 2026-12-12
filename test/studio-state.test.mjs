/**
 * #264：`lib/studio-state.js` 的 deriveState / TRANSITIONS 用真场景钉住。
 *
 * 期望值不是"我觉得应该"，而是从既有测试里原样抄来的真实结论：
 *   - test/child-liveness-exit.test.mjs:90  → #244-1 无登记孤儿换绑（rebind.orphan=true）
 *   - test/child-liveness-exit.test.mjs:430 → #244-4 登记不在但执行器说活着 → CHILD_CONFLICT
 *   - test/child-liveness-exit.test.mjs:441 → #251 墓碑键 → CHILD_TOMBSTONED
 *   - test/studio-dispatch-reuse.test.mjs:179 → CHILD_TOMBSTONED
 *   - lib/studio-gates-merge.js:431 / :951 → REVIEW_REQUIRED / USER_DRIFT
 * 另加：纯函数性、表完整性、以及"状态只能用台账六个值"这条纪律。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { STATE_ROWS, STATES, TRANSITIONS, WRITE_REFUSALS, demo, deriveState, transitionTo } from '../lib/studio-state.js';

test('#264 demo 自检通过（历史场景六条 + 表完整性）', () => {
  demo();
});

test('#244-1 有指针、登记已撤、无墓碑 → 孤儿换绑，不是拒码', () => {
  const out = deriveState({ id: '244', status: 'RUNNING' }, { child: 'UNKNOWN', hasMark: false, tombstoned: false });
  assert.equal(out.state, 'RUNNING');
  assert.equal(out.code, null, '孤儿换绑没有拒码，只有台账上的 rebind.orphan 标记');
  assert.equal(out.blocker, null);
});

test('#244-4 登记不在但执行器说活着 → 仍是 RUNNING（决策层的 CHILD_CONFLICT 在 bind 里，不在状态里）', () => {
  const out = deriveState({ id: '244', status: 'RUNNING' }, { child: 'LIVE' });
  assert.equal(out.state, 'RUNNING');
  assert.equal(out.code, null);
});

test('#251 墓碑键优先于登记 → CHILD_TOMBSTONED', () => {
  const out = deriveState({ id: '251', status: 'RUNNING' }, { child: 'LIVE', tombstoned: true });
  assert.equal(out.code, 'CHILD_TOMBSTONED');
  assert.equal(out.state, 'RUNNING', '墓碑不改变状态，只解释为什么派不动');
});

test('判不出死活且有登记 → CHILD_LIVENESS_UNKNOWN（三拒之一）', () => {
  const out = deriveState({ id: '244', status: 'RUNNING' }, { child: 'UNKNOWN', hasMark: true });
  assert.equal(out.code, 'CHILD_LIVENESS_UNKNOWN');
});

test('mergeCommit 在册 = 已落地，哪怕状态还停在 REVIEW（#257 isLanded）', () => {
  const out = deriveState({ id: '86', status: 'REVIEW', mergeCommit: 'abc1234' }, {});
  assert.equal(out.state, 'DONE');
  assert.equal(out.blocker, 'ALREADY_MERGED');
});

test('中止单是 DONE + ISSUE_ABANDONED，不会被当成合并落地', () => {
  const out = deriveState({ id: '254', status: 'DONE', closedReason: 'abandoned' }, {});
  assert.equal(out.state, 'DONE');
  assert.equal(out.code, 'ISSUE_ABANDONED');
  assert.equal(out.blocker, 'ISSUE_ABANDONED');
});

test('闸序：缺审校时判据 FAIL 也报 REVIEW_REQUIRED（同 decideRelease 规则 1）', () => {
  const out = deriveState(
    { id: '11', status: 'REVIEW' },
    { worktree: 'present', constraints: { verdict: 'FAIL' }, audit: { verdict: 'FAIL' } },
  );
  assert.equal(out.blocker, 'REVIEW_REQUIRED');
});

test('审校 PASS 但审计 FAIL → AUDIT_FAILED', () => {
  const out = deriveState(
    { id: '13', status: 'REVIEW' },
    { worktree: 'present', review: { verdict: 'PASS' }, audit: { verdict: 'FAIL' }, constraints: { verdict: 'PASS' } },
  );
  assert.equal(out.blocker, 'AUDIT_FAILED');
});

test('USER_DRIFT / DIRTY_COPY 这些现场码只解释拒因，不改状态', () => {
  const base = { worktree: 'present', review: { verdict: 'PASS' }, audit: { verdict: 'PASS' }, constraints: { verdict: 'PASS' } };
  const drift = deriveState({ id: '182', status: 'REVIEW' }, { ...base, drift: true });
  assert.equal(drift.code, 'USER_DRIFT');
  assert.equal(drift.state, 'REVIEW');
  const dirty = deriveState({ id: '182', status: 'REVIEW' }, { ...base, copyDirty: true });
  assert.equal(dirty.code, 'DIRTY_COPY');
});

test('全通 → DONE；高危 → APPROVING（APPROVING 不是新状态，是台账里就有的值）', () => {
  const base = { worktree: 'present', review: { verdict: 'PASS' }, audit: { verdict: 'PASS' }, constraints: { verdict: 'PASS' } };
  assert.equal(deriveState({ id: '1', status: 'REVIEW' }, base).state, 'DONE');
  const approving = deriveState({ id: '261', status: 'REVIEW' }, { ...base, high: true });
  assert.equal(approving.state, 'APPROVING');
  assert.equal(approving.code, 'APPROVAL_REQUIRED');
  assert.ok(STATES.includes(approving.state));
});

test('状态表只出六个值：任何事实组合都不许发明第七个', () => {
  const factsList = [
    {},
    { child: 'LIVE' },
    { child: 'DEAD', tombstoned: true },
    { child: 'UNKNOWN' },
    { worktree: 'missing' },
    { review: { verdict: 'PASS' } },
    { conflict: true },
    { testsFailed: true },
    { mergeInProgress: true },
  ];
  for (const row of ['READY', 'RUNNING', 'REVIEW', 'APPROVING', 'DONE', 'FAILED']) {
    for (const facts of factsList) {
      const out = deriveState({ id: '1', status: row }, facts);
      assert.ok(out.state === null || STATES.includes(out.state), `${row} + ${JSON.stringify(facts)} 出了非法状态 ${out.state}`);
    }
  }
});

test('纯函数：不读盘、不改入参、同参两次深相等', () => {
  const record = { id: '7', status: 'REVIEW' };
  const facts = { worktree: 'present', review: { verdict: 'PASS' }, audit: { verdict: 'PASS' }, constraints: { verdict: 'PASS' } };
  const a = deriveState(record, facts);
  const b = deriveState(record, facts);
  assert.deepEqual(a, b);
  assert.equal(record.status, 'REVIEW');
  assert.equal(facts.review.verdict, 'PASS');
});

test('写守卫镜像：终态普通写被拒，RUNNING 不许回 READY，reopen 才放行', () => {
  assert.equal(transitionTo({ status: 'DONE' }, 'REVIEW').code, WRITE_REFUSALS.CLOSED);
  assert.equal(transitionTo({ status: 'RUNNING' }, 'READY').code, WRITE_REFUSALS.REGRESSION);
  assert.equal(transitionTo({ status: 'RUNNING' }, 'REVIEW').ok, true);
  assert.equal(transitionTo({ status: 'DONE' }, 'READY', { reopen: true }).ok, true);
});

test('迁移表与行表自洽：目标状态合法、行 state 合法', () => {
  for (const row of STATE_ROWS) assert.ok(row.state === null || STATES.includes(row.state), `行 ${row.code} state 非法`);
  for (const [from, dests] of Object.entries(TRANSITIONS)) {
    assert.ok(STATES.includes(from), `源状态非法 ${from}`);
    for (const [event, to] of Object.entries(dests)) assert.ok(STATES.includes(to), `${from}.${event} → ${to} 非法`);
  }
});
