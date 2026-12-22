// #326 审校：skipReview/skipAudit/skipTest 是闸的逃生口，身份判定与 approve 同纪律 ——
// 只认根会话（主 Agent），实现者/子会话/未知身份传 skip* 必须在闸前被拒（SKIP_APPROVAL_REQUIRED）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { skipIdentityOf } from '../lib/concerto-review-identity.js';
import { skipBindingOf, sameSkipBinding, resolveSkip, reviewSkipIdentity } from '../lib/concerto-skip-policy.js';
import { normalizeReview } from '../lib/concerto-review-parse.js';
import { mergeWorkspace } from '../lib/concerto-gates-merge.js';
import { clearMarks, markChild } from '../lib/session-roles.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';

const noopRun = async () => ({ code: 0, stdout: '', stderr: '' });

test('skipIdentityOf：只认根会话（会话头 parentSession 为空且非 subagent）；worker/reviewer/未知都拒', () => {
  clearMarks();
  try {
    assert.equal(skipIdentityOf(ROOT_AGENT).ok, true);
    markChild('w-326skip', { role: 'worker', parentId: 'root-326-test', label: 'issue:326skip' });
    assert.deepEqual(skipIdentityOf({ id: 'w-326skip' }).ok, false);
    assert.equal(skipIdentityOf({ id: 'w-326skip' }).code, 'SKIP_APPROVAL_REQUIRED');
    markChild('rev-326skip', { role: 'reviewer', parentId: 'root-326-test', label: 'issue:326skip' });
    assert.equal(skipIdentityOf({ id: 'rev-326skip' }).ok, false);
    // 子会话头（origin=subagent / 有 parentSession）即使没登记标记也不是 main
    assert.equal(skipIdentityOf({ session: { header: { id: 'sub-1', parentSession: 'root-1', origin: 'subagent' } } }).ok, false);
    assert.equal(skipIdentityOf(null).ok, false);
    assert.equal(skipIdentityOf({}).ok, false);
  } finally { clearMarks(); }
});

test('mergeWorkspace：worker/未知传 skip* 在闸前被拒，根会话可通过身份闸', async () => {
  clearMarks();
  try {
    markChild('w-326merge', { role: 'worker', parentId: 'root-326-test', label: 'issue:326m' });
    const issue = { id: '326m', status: 'REVIEW' };
    for (const flag of ['skipReview', 'skipAudit', 'skipTest']) {
      const worker = await mergeWorkspace({ issue, dir: '.', runCommand: noopRun, agent: { id: 'w-326merge' }, [flag]: true });
      assert.equal(worker.ok, false, flag);
      assert.equal(worker.code, 'SKIP_APPROVAL_REQUIRED', `${flag}: ${JSON.stringify(worker)}`);
      const unknown = await mergeWorkspace({ issue, dir: '.', runCommand: noopRun, agent: null, [flag]: true });
      assert.equal(unknown.code, 'SKIP_APPROVAL_REQUIRED', `${flag} null agent: ${JSON.stringify(unknown)}`);
    }
    // 根会话带 skipReview=true 不因身份被拒（无副本 → 后续正常的 NO_WORKSPACE 之类）
    const root = await mergeWorkspace({ issue, dir: '.', runCommand: noopRun, agent: ROOT_AGENT, skipReview: true });
    assert.notEqual(root.code, 'SKIP_APPROVAL_REQUIRED', JSON.stringify(root));
  } finally { clearMarks(); }
});

test('patchId 判不出（patchOk:false）标为不可沿用，与空 diff 区分', () => {
  const future = new Date(Date.now() + 3600_000).toISOString();
  const emptyDiff = skipBindingOf({ headSha: 'abc', patchId: '', patchOk: true });
  const unverified = skipBindingOf({ headSha: 'abc', patchId: '', patchOk: false });
  assert.equal(sameSkipBinding(emptyDiff, emptyDiff), true, '可验证的空 diff 可继承');
  assert.equal(sameSkipBinding(emptyDiff, unverified), false, '当前判不出 diff 不沿用');
  assert.equal(sameSkipBinding(unverified, unverified), false, '判不出的留痕不沿用');
  const res = resolveSkip({ trace: { expiresAt: future, binding: unverified }, explicit: false, binding: emptyDiff });
  assert.equal(res.skip, false);
  assert.match(res.reason, /patch-id 判不出|不可验证/);
});

// #330 复审：缺 at 的旧审校记录不能再被 normalizeReview 每次补成新的当前时间 ——
// 否则 reviewAt 每次都变，skip 留痕在重试时必然判 stale、无法继承。
test('#330 缺 at 的旧审校对象：normalizeReview 与 skip 绑定稳定，同 HEAD/patch 重试可继承', () => {
  const oldReview = { verdict: 'PASS', by: 'rv-old', report: '审校通过' };
  const n1 = normalizeReview(oldReview);
  const n2 = normalizeReview(oldReview);
  assert.equal(n1.at, n2.at, `缺 at 时归一化结果必须稳定：${n1.at} vs ${n2.at}`);
  const id1 = reviewSkipIdentity(n1);
  const id2 = reviewSkipIdentity(n2);
  assert.deepEqual(id1, id2, '审校身份必须可重复');
  const future = new Date(Date.now() + 3600_000).toISOString();
  const binding = skipBindingOf({ verdict: 'PASS', headSha: 'abc', patchId: 'pid1', patchOk: true, ...id1 });
  const trace = { expiresAt: future, binding };
  const retry = skipBindingOf({ verdict: 'PASS', headSha: 'abc', patchId: 'pid1', patchOk: true, ...id2 });
  const res = resolveSkip({ trace, explicit: false, nowMs: Date.now(), binding: retry });
  assert.equal(res.skip, true, `同 HEAD/patch 重试应继承 skip：${JSON.stringify(res)}`);
});
