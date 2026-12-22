/**
 * #264：`lib/concerto-state.js` 的 deriveState / transitionTo 用真场景钉住。
 *
 * 期望值不是"我觉得应该"，而是从既有测试和其它模块的真实守卫里原样抄来的结论：
 *   - test/child-liveness-exit.test.mjs:90  → #244-1 无登记孤儿换绑（rebind.orphan=true）
 *   - test/child-liveness-exit.test.mjs:430 → #244-4 登记不在但执行器说活着 → CHILD_CONFLICT
 *   - test/child-liveness-exit.test.mjs:441 → #251 墓碑键 → CHILD_TOMBSTONED
 *   - test/concerto-dispatch-reuse.test.mjs:179 → CHILD_TOMBSTONED
 *   - lib/concerto-gates-merge.js:172/:182/:195/:213/:431/:951 → 入场与合并闸的码与顺序
 *   - lib/concerto-store.js:930-932 → 锁内已是 DONE + merged：reopen:true 不再是越狱钥匙
 * 另加：纯函数性、表完整性、以及"状态只能用台账六个值"这条纪律。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { applyIssuePatch } from '../lib/concerto-store.js';
import { clearMarks, markChild } from '../lib/session-roles.js';
import { STATE_ROWS, STATES, WRITE_REFUSALS, demo, deriveState, transitionTo } from '../lib/concerto-state.js';

test('#264 demo 自检通过（历史场景 + 表完整性 + 写守卫）', () => {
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

test('ALREADY_MERGED 只认「sha 且 DONE」（gates-merge:182），空副本先给 NO_WORKSPACE（:213）', () => {
  const done = deriveState({ id: '86', status: 'DONE', mergeCommit: 'abc1234' }, { worktree: 'present' });
  assert.equal(done.state, 'DONE');
  assert.equal(done.blocker, 'ALREADY_MERGED');

  // #50 现场：FAILED + 悬挂 sha + worktree:"" —— 旧口径算成 DONE/ALREADY_MERGED，闸根本不会这么说。
  const dangling = deriveState({ id: '50', status: 'FAILED', mergeCommit: 'c5f0761' }, { worktree: 'missing' });
  assert.equal(dangling.state, 'FAILED', 'FAILED 是终态，不被悬挂的 mergeCommit 抬成 DONE');
  assert.equal(dangling.code, null);

  const atMerge = deriveState({ id: '50', status: 'REVIEW', mergeCommit: 'c5f0761' }, { worktree: 'missing' });
  assert.equal(atMerge.code, 'NO_WORKSPACE', '合并阶段先答空副本，不答 ALREADY_MERGED');

  // DONE 但没有 sha（旧台账遗留）+ 无副本：闸在 :213 答 NO_WORKSPACE，不是 ALREADY_MERGED。
  const legacyDone = deriveState({ id: '114', status: 'DONE' }, { worktree: 'missing' });
  assert.equal(legacyDone.state, 'DONE');
  assert.equal(legacyDone.code, 'NO_WORKSPACE');
});

test('空壳副本（gates-merge:223）→ ALREADY_MERGED，状态不动', () => {
  const out = deriveState({ id: '123', status: 'REVIEW' }, { worktree: 'shell' });
  assert.equal(out.code, 'ALREADY_MERGED');
  assert.equal(out.state, 'REVIEW', '空壳只能证明副本被拆了，不能替台账把状态写成 DONE');
});

test('合并窗口（REVIEW + sha + 审校全通）走到 :377 rereadMerged → ALREADY_MERGED', () => {
  const facts = {
    worktree: 'present', review: { verdict: 'PASS' }, audit: { verdict: 'PASS' },
    constraints: { verdict: 'PASS' },
  };
  const out = deriveState({ id: '86', status: 'REVIEW', mergeCommit: 'abc1234' }, facts);
  assert.equal(out.code, 'ALREADY_MERGED');
  assert.equal(out.state, 'DONE');
});

test('中止单是 DONE + ISSUE_ABANDONED，不会被当成合并落地', () => {
  const out = deriveState({ id: '254', status: 'DONE', closedReason: 'abandoned' }, {});
  assert.equal(out.state, 'DONE');
  assert.equal(out.code, 'ISSUE_ABANDONED');
  assert.equal(out.blocker, 'ISSUE_ABANDONED');
});

// #265-1：真闸 gates-merge:195 只判 `String(closedReason).trim() === 'abandoned'`，不看 status。
// 旧表额外要求 `status === 'DONE'`，台账脏时会把中止单当普通流程走（改回去这组就红）。
test('#265 中止单只看 closedReason（gates-merge:195）：非 DONE 的脏台账也答 ISSUE_ABANDONED', () => {
  const dirty = deriveState({ id: '257', status: 'REVIEW', closedReason: 'abandoned' }, { worktree: 'present' });
  assert.equal(dirty.code, 'ISSUE_ABANDONED');
  assert.equal(dirty.blocker, 'ISSUE_ABANDONED');
  assert.equal(dirty.state, 'REVIEW', '闸只 return，不替台账写 DONE；状态保留原值');

  const failed = deriveState({ id: '257', status: 'FAILED', closedReason: 'abandoned' }, {});
  assert.equal(failed.code, 'ISSUE_ABANDONED', 'RUNNING/FAILED 同样按 closedReason 判');

  // 口径是逐字比较（不是大写归一）：真闸认不出 'ABANDONED'，表也不许自作主张
  const upper = deriveState({ id: '257', status: 'DONE', closedReason: 'ABANDONED' }, {});
  assert.notEqual(upper.code, 'ISSUE_ABANDONED');
});

// #265-2：真闸 :397 是 `verdict !== 'PASS'`，不是一张枚举。非法值也得落在审校行，
// 不许滑到判据行去答 CONSTRAINT_UNVERIFIED（改回枚举这组就红）。
test('#265 审校只认 PASS（gates-merge:397）：非法 verdict 也落 REVIEW_REQUIRED', () => {
  const base = { worktree: 'present', constraints: { verdict: 'PASS' } };
  for (const verdict of ['PENDING', 'WARN', 'FAIL', '', 'pass ', undefined]) {
    const out = deriveState({ id: '265', status: 'REVIEW' },
      verdict === undefined ? base : { ...base, review: { verdict } });
    assert.equal(out.code, 'REVIEW_REQUIRED', `verdict=${JSON.stringify(verdict)} 必须落审校行`);
  }
  assert.equal(deriveState({ id: '265', status: 'REVIEW' },
    { ...base, review: { verdict: 'PASS' } }).code, null, 'PASS 放行（走完全部闸 → DONE）');
});

// #265-3：gates-merge:864 / :900 —— 插件钉住的受限沙箱（spawnBlocked）下，部分覆盖不在此拒，
// 交测试闸补验（:1104-:1118）。漏这一维会把默认形态的审校几乎全判成「必须重审」。
test('#265 部分覆盖 + spawnBlocked → 不判 REVIEW_PARTIAL，继续往后走（gates-merge:900）', () => {
  const base = {
    worktree: 'present', audit: { verdict: 'PASS' }, constraints: { verdict: 'PASS' },
    reviewPartial: true,
  };
  const pinned = deriveState({ id: '176', status: 'REVIEW' },
    { ...base, review: { verdict: 'PASS', sandbox: { spawnBlocked: true } } });
  assert.equal(pinned.code, null, '沙箱钉住 → 不在 :900 拒，交给测试闸补验');
  assert.equal(pinned.state, 'DONE');

  const unpinned = deriveState({ id: '176', status: 'REVIEW' }, { ...base, review: { verdict: 'PASS' } });
  assert.equal(unpinned.code, 'REVIEW_PARTIAL', '没有沙箱事实 → 照旧拒（:904）');
  const notBlocked = deriveState({ id: '176', status: 'REVIEW' },
    { ...base, review: { verdict: 'PASS', sandbox: { spawnBlocked: false } } });
  assert.equal(notBlocked.code, 'REVIEW_PARTIAL');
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

test('APPROVING 粘滞与人工放行：approve 只解除放行拒绝，不给终态；hasMark 缺省照抄 decideReuse', () => {
  const base = { worktree: 'present', review: { verdict: 'PASS' }, audit: { verdict: 'PASS' }, constraints: { verdict: 'PASS' } };
  // gates-merge:625-638：alreadyApproving → needsApproval，没 approve=true 就再拒一次并写回 APPROVING。
  const sticky = deriveState({ id: '261', status: 'APPROVING' }, base);
  assert.equal(sticky.state, 'APPROVING');
  assert.equal(sticky.code, 'APPROVAL_REQUIRED');
  // :631 因 approve === true 跳过这道拒绝，继续合并 → 表必须给 DONE（放行身份闸见 docs/state-machine.md §6）。
  assert.equal(deriveState({ id: '261', status: 'APPROVING' }, { ...base, approve: true }).state, 'DONE');
  assert.equal(deriveState({ id: '261', status: 'REVIEW' }, { ...base, high: true, approve: true }).state, 'DONE');
  // lib/concerto-dispatch-decide.js:186 的缺省是 hasMark = true（保守拒）：没传 ≠ 无登记。
  assert.equal(deriveState({ id: '244', status: 'RUNNING' }, { child: 'UNKNOWN' }).code, 'CHILD_LIVENESS_UNKNOWN');
  assert.equal(deriveState({ id: '244', status: 'RUNNING' }, { child: 'UNKNOWN', hasMark: false }).code, null,
    '显式 false 才是 #244 的孤儿换绑');
});

test('approve 不是终态：放行后的现场闸照跑（MERGE_CONFLICT / DIRTY_COPY / TEST_FAILED）', () => {
  // 审校实测的阻断项：曾写成 `approve:true → DONE`，排在现场段之前，把整段现场闸吞掉——
  // 真闸只让 :631 那道拒绝不再命中（:647 起继续），现场闸 :657-:1166 无条件跑。
  const base = {
    worktree: 'present', review: { verdict: 'PASS' }, audit: { verdict: 'PASS' },
    constraints: { verdict: 'PASS' }, high: false, approve: true,
  };
  assert.equal(deriveState({ id: '261', status: 'REVIEW' }, { ...base, conflict: true }).code, 'MERGE_CONFLICT',
    'approve:true + conflict → MERGE_CONFLICT，不是 DONE');
  assert.equal(deriveState({ id: '261', status: 'REVIEW' }, { ...base, copyDirty: true }).code, 'DIRTY_COPY');
  assert.equal(deriveState({ id: '261', status: 'REVIEW' }, { ...base, testsFailed: true }).code, 'TEST_FAILED');
  assert.deepEqual(deriveState({ id: '261', status: 'REVIEW' }, base), { state: 'DONE', code: null, blocker: null },
    '全通 + approve:true → 由末尾 status:AT_MERGE 兜底成 DONE');
});

test('读不出副本 HEAD 只在审校结论绑了 sha 时才拒（gates-merge:477-:489）', () => {
  const base = { worktree: 'present', review: { verdict: 'PASS' }, audit: { verdict: 'PASS' }, constraints: { verdict: 'PASS' } };
  const bound = deriveState({ id: '261', status: 'REVIEW' },
    { ...base, review: { verdict: 'PASS', sha: 'abc1234' }, headUnreadable: true });
  assert.equal(bound.code, 'REVIEW_UNVERIFIED', '有 sha + 读不出 HEAD → 拒，不猜');
  const legacy = deriveState({ id: '261', status: 'REVIEW' }, { ...base, headUnreadable: true });
  assert.equal(legacy.state, 'DONE', '没有 sha 的老 PASS 走 legacy 放行（:478-:479），不误报 REVIEW_UNVERIFIED');
});

test('状态表只出八个值：任何事实组合都不许发明第九个', () => {
  const factsList = [
    {},
    { child: 'LIVE' },
    { child: 'DEAD', tombstoned: true },
    { child: 'UNKNOWN' },
    { worktree: 'missing' },
    { worktree: 'shell' },
    { review: { verdict: 'PASS' } },
    { conflict: true },
    { testsFailed: true },
    { mergeInProgress: true },
  ];
  for (const row of ['READY', 'RUNNING', 'REVIEW', 'APPROVING', 'DONE', 'FAILED', 'TRIAGING', 'PARKED']) {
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

test('写守卫镜像：终态普通写被拒，RUNNING 不许回 READY，reopen 只对可重开的单有效', () => {
  assert.equal(transitionTo({ status: 'DONE' }, 'REVIEW').code, WRITE_REFUSALS.CLOSED);
  assert.equal(transitionTo({ status: 'RUNNING' }, 'READY').code, WRITE_REFUSALS.REGRESSION);
  assert.equal(transitionTo({ status: 'RUNNING' }, 'REVIEW').ok, true);
  // #258 七审 + concerto-store.js:930-932：DONE（非中止）reopen:true 也翻不动。
  assert.equal(transitionTo({ status: 'DONE' }, 'READY', { reopen: true }).code, WRITE_REFUSALS.CLOSED);
  assert.equal(transitionTo({ status: 'DONE', closedReason: 'abandoned' }, 'READY', { reopen: true }).ok, true);
  assert.equal(transitionTo({ status: 'FAILED' }, 'RUNNING', { reopen: true }).ok, true);
});

test('写守卫逐格对照真函数：applyIssuePatch 怎么答，transitionTo 就怎么答', () => {
  const records = [
    { id: '1', status: 'READY' },
    { id: '1', status: 'RUNNING' },
    { id: '1', status: 'REVIEW' },
    { id: '1', status: 'APPROVING' },
    { id: '1', status: 'DONE' },
    { id: '1', status: 'FAILED' },
    { id: '1', status: 'TRIAGING' },
    { id: '1', status: 'PARKED' },
    { id: '1', status: 'DONE', closedReason: 'abandoned' },
    { id: '1', status: 'DONE', closedReason: 'merged' },
    { id: '1', status: 'REVIEW', mergeCommit: 'abc1234' },
    { id: '1', status: 'DONE', mergeCommit: 'abc1234' },
    { id: '1' },
  ];
  const nexts = [undefined, 'READY', 'RUNNING', 'REVIEW', 'APPROVING', 'DONE', 'FAILED', 'TRIAGING', 'PARKED'];
  const optsList = [
    {},
    { reopen: true },
    { force: true },
    { reopen: true, source: 'remote' },
    { origin: 'rollback' },
    { reopen: true, origin: 'rollback' },
  ];
  for (const record of records) {
    for (const next of nexts) {
      for (const opts of optsList) {
        // 台账快照每次给一份新的：applyIssuePatch 是就地改。
        const data = { issues: [{ ...record }] };
        const patch = next === undefined ? { id: record.id } : { id: record.id, status: next };
        const real = applyIssuePatch(data, patch, opts);
        const mirror = transitionTo(record, next, opts);
        const scene = `${record.status ?? '(无)'}${record.closedReason ? `+${record.closedReason}` : ''}${record.mergeCommit ? '+sha' : ''} → ${next ?? '(不带 status)'} ${JSON.stringify(opts)}`;
        assert.equal(mirror.ok, real.ok === true, `ok 不一致：${scene}`);
        assert.equal(mirror.code, real.ok ? null : real.code, `码不一致：${scene}`);
      }
    }
  }
});

test('迁移/行表自洽：行 state 合法', () => {
  for (const row of STATE_ROWS) assert.ok(row.state === null || STATES.includes(row.state), `行 ${row.code} state 非法`);
});

test('冻结态出边镜像与真闸同口径：worker 带根会话头也过不去，system 传参不能绕过，主 Agent 可放行', () => {
  clearMarks();
  try {
    markChild('w-326-state', { role: 'worker', parentId: 'root-326-state', label: 'issue:326state' });
    const forged = { session: { header: { id: 'w-326-state', parentSession: null, origin: 'user' } } };
    assert.equal(transitionTo({ status: 'PARKED' }, 'READY', { agent: forged }).code, WRITE_REFUSALS.FROZEN);
    assert.equal(transitionTo({ status: 'TRIAGING' }, 'PARKED', { agent: forged }).code, WRITE_REFUSALS.FROZEN);
    assert.equal(transitionTo({ status: 'TRIAGING' }, 'PARKED', { system: true }).ok, false);
    assert.equal(transitionTo({ status: 'TRIAGING' }, 'PARKED', { system: true }).code, WRITE_REFUSALS.FROZEN);
    const root = { session: { header: { id: 'root-326-state', parentSession: null, origin: 'user' } } };
    assert.equal(transitionTo({ status: 'PARKED' }, 'READY', { agent: root }).ok, true);
  } finally { clearMarks(); }
});
