// #298 GitHub 真源同步：status:* 标签 ↔ 本地状态、assignee 认领、本地→远端只动机器标签、新 issue 落行幂等。
// 全部走真实导出函数 + 替身（fetch / deps），不碰真实网络。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  STATUS_LABELS, statusLabelFor, labelStatusOf, statusFromLabels, statusLabelNames,
  assigneesOfGithub, pickAssignee,
} from '../lib/status-labels.js';
import { reconcile } from '../lib/remote-sync.js';
import { applyRemoteActions, remoteWritebackWarningsPath } from '../lib/watcher-remote.js';
import { syncIssueStatusLabel, writeBackIssue } from '../lib/concerto-github-writeback.js';
import { bindRepository, importRemoteIssues } from '../lib/remote-store.js';
import { getIssue, loadIssues, upsertIssue } from '../lib/concerto-store.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { runCommand } from '../lib/runner.js';
import { saveGithub } from '../lib/concerto-github-config.js';
import { settleIssue } from '../lib/concerto-dispatch-land.js';
import { saveSessionGithub } from '../lib/watcher-session.js';
import { runGithubSync } from '../lib/watcher-sync.js';
import { markRunning } from '../lib/concerto-dispatch-bind.js';

const API = 'https://api.github.com';
const res = (status, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

function fakeGitHub({ labels = [], failAdd = false, failDeleteName = null, assignees } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined });
    if (failAdd && method === 'POST' && url.endsWith('/labels')) return res(500, {});
    if (failDeleteName && method === 'DELETE' && url.endsWith(`/labels/${encodeURIComponent(failDeleteName)}`)) return res(500, {});
    if (method === 'GET' && url.endsWith('/comments?per_page=100')) return res(200, []);
    if (method === 'POST' && url.endsWith('/comments')) return res(201, { html_url: 'c/1' });
    if (method === 'PATCH') return failAdd ? res(500, {}) : res(200, {});
    if (method === 'POST' && url.endsWith('/labels')) return res(200, labels);
    if (method === 'DELETE' && url.includes('/labels/')) return res(200, {});
    return res(200, { number: 12, labels, ...(assignees !== undefined ? { assignees } : {}) });
  };
  return { fetch, calls };
}

function withRoot(fn) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-298-'));
    try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
  };
}

test('标签映射：单一来源双向转换、PLANNING/AUDITING 并入 running、无标签=READY', () => {
  const pairs = [['READY', 'status:ready'], ['RUNNING', 'status:running'], ['REVIEW', 'status:review'],
    ['APPROVING', 'status:approving'], ['TRIAGING', 'status:triaging'], ['PARKED', 'status:parked'],
    ['FAILED', 'status:failed'], ['DONE', 'status:done']];
  for (const [status, label] of pairs) {
    assert.equal(statusLabelFor(status), label);
    assert.equal(statusLabelFor(status.toLowerCase()), label);
    assert.equal(statusFromLabels([{ name: label }]), status);
    assert.equal(labelStatusOf([label]).known, true);
  }
  assert.equal(statusLabelFor('PLANNING'), 'status:running');
  assert.equal(statusLabelFor('AUDITING'), 'status:running');
  assert.equal(labelStatusOf(['status:running']).status, 'RUNNING');
  assert.equal(statusLabelFor('BOGUS'), '');
  const none = labelStatusOf([{ name: 'bug' }]);
  assert.equal(none.status, 'READY');
  assert.equal(none.hasLabel, false);
  assert.equal(none.known, true);
  const unknown = labelStatusOf(['status:mystery']);
  assert.equal(unknown.known, false);
  assert.equal(unknown.hasLabel, true);
  const conflict = labelStatusOf(['status:ready', 'status:done']);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.status, 'READY');
  assert.deepEqual(statusLabelNames([{ name: 'status:Review' }, 'bug', 'status:done']), ['status:Review', 'status:done']);
  assert.deepEqual(assigneesOfGithub({ assignees: [{ login: 'alice' }, { login: '@alice' }, 'bob'] }), ['alice', 'bob']);
  assert.equal(assigneesOfGithub({}), null);
  assert.equal(pickAssignee(['alice', 'bob']).assignee, 'alice');
  assert.match(pickAssignee(['alice', 'bob']).warning, /alice, bob/);
});

test('远端标签 → 本地状态：已知标签覆盖、删除标签回落 READY、未知标签不覆盖、PR 关闭让位于标签', () => {
  const local = (extra = {}) => ({
    id: '7', repoId: 101, githubNumber: '12', status: 'RUNNING', executionStatus: 'RUNNING', attempt: 1,
    remoteState: { state: 'open', stateReason: null, updatedAt: 't1' },
    remoteSnapshot: { title: 't', body: 'b', labels: ['bug'] },
    childId: 'cs-keep', worktree: 'wt-keep', ...extra,
  });
  const remote = (labels, extra = {}) => ({ number: 12, node_id: 'I12', state: 'open', state_reason: null, title: 't', body: 'b', labels, updated_at: 't1', ...extra });

  const ready = reconcile(local(), remote([{ name: 'bug' }, { name: 'status:ready' }]));
  const statusAction = ready.find((a) => a.type === 'setStatus');
  assert.equal(statusAction.status, 'READY');
  assert.equal(statusAction.fromLabel, true);
  assert.ok(ready[0].remoteSnapshot.labels.includes('status:ready'));

  const done = reconcile(local(), remote(['status:done']));
  assert.equal(done.find((a) => a.type === 'setStatus').status, 'DONE');

  // 从未带过 status 标签的老单保持本地状态；带过又被远端删掉 → 回落 READY
  assert.equal(reconcile(local(), remote(['bug'])).some((a) => a.type === 'setStatus'), false);
  const deleted = reconcile(local({ remoteSnapshot: { title: 't', body: 'b', labels: ['status:running', 'bug'] } }), remote(['bug']));
  assert.equal(deleted.find((a) => a.type === 'setStatus').status, 'READY');

  assert.equal(reconcile(local(), remote(['status:mystery'])).some((a) => a.type === 'setStatus'), false);

  const prClosed = { number: 7, state: 'CLOSED', mergedAt: null };
  const labeled = reconcile(local({ prNumber: 7, prAttempt: 1 }), remote(['status:review']), prClosed);
  const statuses = labeled.filter((a) => a.type === 'setStatus').map((a) => a.status);
  assert.deepEqual(statuses, ['REVIEW']);
  const merged = { number: 7, state: 'MERGED', mergedAt: 't2', mergeCommit: { oid: 'abc' } };
  assert.equal(reconcile(local({ prNumber: 7, prAttempt: 1 }), remote(['status:review']), merged).find((a) => a.type === 'setStatus').status, 'DONE');
});

test('assignees 经 reconcile → applyRemoteActions 真链落本地：0/1/>1 规则与本机字段不被覆盖', withRoot(async (root) => {
  await upsertIssue(root, { id: '7', title: 'x', status: 'READY', worktree: 'wt-keep' });
  const remote = (assignees, labels = ['status:running']) => ({
    number: 12, node_id: 'I12', state: 'open', state_reason: null, title: 'x', body: '', labels, updated_at: 't1', assignees,
  });
  let row = await getIssue(root, '7');
  const many = reconcile(row, remote([{ login: 'alice' }, { login: 'bob' }, { login: '@alice' }]));
  const snap = many.find((a) => a.type === 'updateSnapshot');
  assert.deepEqual(snap.assignees, ['alice', 'bob']);
  assert.equal(snap.assignee, 'alice');
  assert.match(snap.assigneeWarning, /alice, bob/);
  const applied = await applyRemoteActions(root, many);
  assert.equal(applied.warnings.length, 1);
  assert.equal(applied.warnings[0].type, 'assignee-conflict');
  assert.ok(applied.applied.includes('updateSnapshot') && applied.applied.includes('setStatus'));
  row = await getIssue(root, '7');
  assert.equal(row.status, 'RUNNING');
  assert.equal(row.executionStatus, 'RUNNING');
  assert.equal(row.assignee, 'alice');
  assert.deepEqual(row.assignees, ['alice', 'bob']);
  assert.match(row.assigneeWarning, /多个负责人/);
  assert.equal(row.worktree, 'wt-keep');
  assert.ok(existsSync(remoteWritebackWarningsPath()), '告警要留痕，不静默');
  assert.match(readFileSync(remoteWritebackWarningsPath(), 'utf8'), /assignee-conflict/);

  // 归零：0 人 = 未认领，告警清空
  const zero = reconcile(row, remote([]));
  await applyRemoteActions(root, zero);
  row = await getIssue(root, '7');
  assert.equal(row.assignee, '');
  assert.deepEqual(row.assignees, []);
  assert.equal(row.assigneeWarning, '');

  // 单人：认领者，无告警
  const one = reconcile(row, remote([{ login: 'carol' }]));
  assert.equal(one.find((a) => a.type === 'updateSnapshot').assigneeWarning, '');
  await applyRemoteActions(root, one);
  row = await getIssue(root, '7');
  assert.equal(row.assignee, 'carol');

  // 远端没带 assignees 字段：本地认领信息原样保留
  const absent = reconcile(row, remote(undefined));
  assert.equal(absent.some((a) => a.type === 'updateSnapshot'), false);
  assert.equal((await getIssue(root, '7')).assignee, 'carol');

  // remoteWriteback 纯函数：assigneeWarning 缺省不落 undefined
  const wb = remoteWritebackShape({ type: 'updateSnapshot', id: '7', remoteSnapshot: { title: '', body: '', labels: [] }, remoteState: {}, remoteStatus: 'remote-ok', remoteMissingStrikes: 0, assignees: [], assignee: '', assigneeWarning: '' });
  assert.equal(wb.assigneeWarning, '');
}));

import { remoteWriteback } from '../lib/watcher-remote.js';
function remoteWritebackShape(action) { return remoteWriteback(action, {}).patch; }

test('syncIssueStatusLabel：只 POST 加目标标签 + 逐枚 DELETE 其它 status:*，绝不 PATCH / 不动人类标签', async () => {
  const fake = fakeGitHub({ labels: [{ name: 'bug' }, { name: 'status:ready' }, { name: 'help wanted' }] });
  const out = await syncIssueStatusLabel({
    repoRoot: null, cfg: { repo: 'acme/app' }, issue: { id: '5', githubNumber: '12' }, status: 'RUNNING',
    fetchImpl: fake.fetch, tokenOverride: 'T',
  });
  assert.equal(out.ok, true);
  assert.equal(out.targetLabel, 'status:running');
  assert.equal(out.added, true);
  assert.deepEqual(out.removed, ['status:ready']);
  assert.deepEqual(fake.calls.map((c) => `${c.method} ${c.url.replace(API, '')}`), [
    'GET /repos/acme/app/issues/12',
    'POST /repos/acme/app/issues/12/labels',
    'DELETE /repos/acme/app/issues/12/labels/status%3Aready',
  ]);
  assert.deepEqual(fake.calls[1].body, { labels: ['status:running'] });
  assert.equal(fake.calls.some((c) => c.method === 'PATCH'), false);
  assert.equal(fake.calls.some((c) => /bug|help%20wanted/.test(c.url)), false, '人类标签一个都不碰');

  // 目标已存在：不重复 POST
  const fake2 = fakeGitHub({ labels: ['status:running', 'bug'] });
  const out2 = await syncIssueStatusLabel({
    repoRoot: null, cfg: { repo: 'acme/app' }, issue: { githubNumber: '12' }, status: 'RUNNING', fetchImpl: fake2.fetch, tokenOverride: 'T',
  });
  assert.equal(out2.ok, true);
  assert.equal(out2.added, false);
  assert.deepEqual(fake2.calls.map((c) => c.method), ['GET']);

  // 添加失败：不删旧标签（不留下无状态的半成品），如实报错
  const failAdd = fakeGitHub({ labels: ['status:ready'], failAdd: true });
  const out3 = await syncIssueStatusLabel({
    repoRoot: null, cfg: { repo: 'acme/app' }, issue: { githubNumber: '12' }, status: 'RUNNING', fetchImpl: failAdd.fetch, tokenOverride: 'T',
  });
  assert.equal(out3.ok, false);
  assert.equal(out3.code, 'HTTP');
  assert.match(out3.reason, /status:running/);
  assert.equal(failAdd.calls.some((c) => c.method === 'DELETE'), false);

  // 删除部分失败：逐枚继续，failed 列明，ok=false 带告警
  const failDel = fakeGitHub({ labels: ['status:ready', 'status:failed', 'bug'], failDeleteName: 'status:failed' });
  const out4 = await syncIssueStatusLabel({
    repoRoot: null, cfg: { repo: 'acme/app' }, issue: { githubNumber: '12' }, status: 'RUNNING', fetchImpl: failDel.fetch, tokenOverride: 'T',
  });
  assert.equal(out4.ok, false);
  assert.equal(out4.code, 'HTTP');
  assert.deepEqual(out4.removed, ['status:ready']);
  assert.equal(out4.failed[0].label, 'status:failed');
  assert.match(out4.reason, /status:failed/);

  // 非 GitHub 单 / 未知状态：跳过且不联网
  const noNet = async () => { throw new Error('should not call network'); };
  assert.equal((await syncIssueStatusLabel({ repoRoot: null, cfg: { repo: 'acme/app' }, issue: { id: '9' }, status: 'READY', fetchImpl: noNet })).skipped, true);
  const unknown = await syncIssueStatusLabel({ repoRoot: null, cfg: { repo: 'acme/app' }, issue: { githubNumber: '12' }, status: 'WEIRD', fetchImpl: noNet });
  assert.equal(unknown.skipped, true);
  assert.equal(unknown.code, 'UNKNOWN_STATUS');
});

test('writeBackIssue 集成：评论照发、标签失败只告警（本地状态不回滚、ok 不翻）', async () => {
  const ok = fakeGitHub({ labels: ['status:running'] });
  const out = await writeBackIssue({
    repoRoot: null, cfg: { repo: 'acme/app' }, issue: { id: '12', source: 'github', githubNumber: '12', status: 'REVIEW', report: 'r' },
    close: false, fetchImpl: ok.fetch, token: 'T',
  });
  assert.equal(out.ok, true);
  assert.equal(out.comment, true);
  assert.equal(out.statusLabel.ok, true);
  assert.equal(out.statusLabel.targetLabel, 'status:review');
  assert.ok(ok.calls.some((c) => c.method === 'POST' && c.body?.labels?.[0] === 'status:review'));
  assert.ok(ok.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/labels/status%3Arunning')));

  const bad = fakeGitHub({ labels: ['status:running'], failAdd: true });
  const out2 = await writeBackIssue({
    repoRoot: null, cfg: { repo: 'acme/app' }, issue: { id: '12', source: 'github', githubNumber: '12', status: 'REVIEW', report: 'r' },
    close: false, fetchImpl: bad.fetch, token: 'T',
  });
  assert.equal(out2.ok, true);
  assert.equal(out2.comment, true);
  assert.equal(out2.statusLabel.ok, false);
  assert.ok(out2.warnings.length >= 1);
  assert.match(out2.warnings[0], /status:review/);
});

test('setAction：本地状态变化推标签；标签同步失败本地仍落盘并回执告警', withRoot(async (root) => {
  await upsertIssue(root, { id: '5', title: 't', source: 'github', repoId: 101, githubNumber: '50', status: 'READY' });
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ method: (init.method ?? 'GET').toUpperCase(), url, body: init.body ? JSON.parse(init.body) : undefined });
    if (String(init.method ?? 'GET').toUpperCase() === 'GET') return res(200, { labels: ['status:ready', 'bug'] });
    return res(200, {});
  };
  const deps = {
    runCommand, resolveIssueDir: (d) => d, trackConcertoChild: () => {}, executorFor: () => null,
    loadSessionGithub: async () => ({ repo: 'acme/app' }), loadSessionToken: async () => 'T', fetchImpl,
  };
  const out = await setAction({ deps, args: { id: '5', status: 'REVIEW' }, exec: { agent: { id: 'lead' } }, dir: root });
  assert.match(out.report, /已更新 issue #5/);
  assert.match(out.report, /GitHub 状态标签已同步 → status:review/);
  const row = await getIssue(root, '5');
  assert.equal(row.id, '5');
  assert.equal(row.status, 'REVIEW');
  assert.equal(row.githubNumber, '50');
  assert.ok(calls.some((c) => c.method === 'POST' && c.body?.labels?.[0] === 'status:review'));
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/labels/status%3Aready')));

  const failDeps = { ...deps, fetchImpl: async () => res(500, {}) };
  const out2 = await setAction({ deps: failDeps, args: { id: '5', status: 'APPROVING' }, exec: { agent: { id: 'lead' } }, dir: root });
  assert.match(out2.report, /GitHub 状态标签未同步/);
  assert.equal((await getIssue(root, '5')).status, 'APPROVING', '标签失败不丢本地状态');
}));

test('GitHub 新 issue 落本地缓存行：source github、本地新 id、githubNumber 原号、同 repo+number 幂等、本地编号不变', withRoot(async (root) => {
  const binding = { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' };
  const remote = (number, extra = {}) => ({
    number, node_id: `I_${number}`, state: 'open', state_reason: null,
    title: `gh ${number}`, body: 'b', labels: [{ name: 'status:running' }], updated_at: '2026-01-01T00:00:00Z', ...extra,
  });
  await upsertIssue(root, { id: '1', title: '本地单', status: 'RUNNING' });
  const first = await importRemoteIssues(root, binding, [remote(77)]);
  assert.equal(first.results[0].status, 'imported');
  const row = first.issues.find((it) => it.githubNumber === '77');
  assert.ok(row, '新 issue 要落本地行');
  assert.equal(row.source, 'github');
  assert.equal(row.githubNumber, '77');
  assert.notEqual(row.id, '77', '本地 id 是新分配的 seq，不是 GitHub 号');
  assert.equal(first.issues.find((it) => it.id === '1').id, '1', '本地编号不变');

  const again = await importRemoteIssues(root, binding, [remote(77, { title: 'gh 77 updated' })]);
  assert.equal(again.results[0].status, 'updated');
  assert.equal(again.issues.filter((it) => it.githubNumber === '77').length, 1, '同一 repo+number 不重复建行');
  assert.equal(again.issues.find((it) => it.githubNumber === '77').id, row.id);
  const after = await importRemoteIssues(root, binding, [remote(78)]);
  assert.equal(after.seq, 3);
  assert.equal(after.issues.find((it) => it.githubNumber === '78').id, '3', '后续新号接着 seq 发');
}));

test('settleIssue（合并/失败/中止主干）：结算改状态 → 推 status:* 标签；写回失败只告警、结算不翻', withRoot(async (root) => {
  await saveGithub(root, { repo: 'acme/app' });
  await upsertIssue(root, { id: '8', title: 'x', source: 'github', githubNumber: '88', status: 'REVIEW' });
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    calls.push({ method, url });
    if (method === 'GET') return res(200, { labels: ['status:review'] });
    return res(200, {});
  };
  try {
    const out = await settleIssue(root, '8', { ok: true, merged: true, report: '' });
    assert.equal(out.status, 'DONE');
    assert.match(out.note ?? '', /GitHub 状态标签已同步 → status:done/);
    assert.ok(calls.some((c) => c.method === 'GET' && /\/issues\/88$/.test(c.url)));
    assert.ok(calls.some((c) => c.method === 'POST' && /\/issues\/88\/labels$/.test(c.url)));
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/labels/status%3Areview')));
  } finally { globalThis.fetch = origFetch; }

  await upsertIssue(root, { id: '9', title: 'y', source: 'github', githubNumber: '99', status: 'RUNNING' });
  const origFetch2 = globalThis.fetch;
  globalThis.fetch = async () => res(500, {});
  try {
  const out2 = await settleIssue(root, '9', { ok: false, error: 'boom', report: '' });
    assert.equal(out2.ok, true, '标签失败不翻结算');
    assert.equal(out2.status, 'FAILED');
    assert.match(out2.note ?? '', /GitHub 状态标签未同步/);
    assert.notEqual(out2.statusLabelSynced, true, '标签同步失败不得回报已同步');
    assert.equal((await getIssue(root, '9')).status, 'FAILED', '本地状态保留');
  } finally { globalThis.fetch = origFetch2; }
}));

test('settleIssue 会话级配置：只配会话也能同步；只配工作区向后兼容；都无时回执有可见告警', async () => {
  const roots = [];
  const makeRoot = () => { const r = mkdtempSync(join(tmpdir(), 'cs-298-')); roots.push(r); return r; };
  const origFetch = globalThis.fetch;
  try {
    // 1) 仅会话级
    const r1 = makeRoot();
    await saveSessionGithub(r1, 'sid-298', { repo: 'acme/app' });
    await upsertIssue(r1, { id: '8', title: 'x', source: 'github', githubNumber: '88', status: 'REVIEW' });
    let calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = String(init.method ?? 'GET').toUpperCase();
      calls.push({ method, url: String(url) });
      if (method === 'GET') return res(200, { labels: ['status:review'] });
      return res(200, {});
    };
    const out = await settleIssue(r1, '8', { ok: true, merged: true, report: '', sessionId: 'sid-298' });
    assert.equal(out.status, 'DONE');
    assert.match(out.note ?? '', /GitHub 状态标签已同步 → status:done/);
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/88/labels')));
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/labels/status%3Areview')));

    // 2) 仅工作区级（不带 sessionId，旧调用点兼容）
    const r2 = makeRoot();
    await saveGithub(r2, { repo: 'acme/app' });
    await upsertIssue(r2, { id: '8', title: 'x', source: 'github', githubNumber: '88', status: 'REVIEW' });
    calls = [];
    const out2 = await settleIssue(r2, '8', { ok: true, merged: true, report: '' });
    assert.equal(out2.status, 'DONE');
    assert.match(out2.note ?? '', /GitHub 状态标签已同步 → status:done/);
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/88/labels')));

    // 3) 两者都无 → 回执可见告警、不发请求
    const r3 = makeRoot();
    await upsertIssue(r3, { id: '8', title: 'x', source: 'github', githubNumber: '88', status: 'REVIEW' });
    calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ method: String(init.method ?? 'GET').toUpperCase(), url: String(url) });
      return res(500, {});
    };
    const out3 = await settleIssue(r3, '8', { ok: true, merged: true, report: '' });
    assert.equal(out3.status, 'DONE');
    assert.match(out3.note ?? '', /GitHub 状态标签未同步/);
    assert.match(out3.note ?? '', /未找到会话或工作区的 GitHub 仓库配置/);
    assert.equal(calls.length, 0, '无配置不联网');
  } finally {
    globalThis.fetch = origFetch;
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
});

test('缓存快照（fromCache）的旧标签不驱动状态：本地新状态不被驳回；fresh 抓取才按标签收敛', () => {
  const local = {
    id: '5', repoId: 101, githubNumber: '12', status: 'APPROVING', executionStatus: 'APPROVING', attempt: 1,
    remoteState: { state: 'open', stateReason: null, updatedAt: 't1' },
    remoteSnapshot: { title: 't', body: 'b', labels: ['status:review'] },
  };
  const cached = {
    number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b',
    labels: ['status:review'], updated_at: 't1', fromCache: true,
  };
  assert.equal(reconcile(local, cached).some((a) => a.type === 'setStatus' && a.fromLabel), false, '缓存旧标签不得把 APPROVING 改回 REVIEW');
  const fresh = { ...cached, fromCache: false };
  const action = reconcile(local, fresh).find((a) => a.type === 'setStatus' && a.fromLabel);
  assert.equal(action?.status, 'REVIEW', 'fresh 抓取的标签才是真源');
});

test('fromLabel 不绕守卫：终态单不被标签重开；RUNNING 不被标签打回 READY', withRoot(async (root) => {
  const remote = (labels) => ({ number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 'x', body: '', labels, updated_at: 't1' });
  await upsertIssue(root, { id: '7', title: 'x', source: 'github', repoId: 101, githubNumber: '12', status: 'DONE' });
  let row = await getIssue(root, '7');
  let applied = await applyRemoteActions(root, reconcile(row, remote(['status:review'])));
  assert.ok(applied.rejected.some((r) => r.code === 'ISSUE_ALREADY_CLOSED'), `终态守卫要拒：${JSON.stringify(applied.rejected)}`);
  assert.equal((await getIssue(root, '7')).status, 'DONE');

  await upsertIssue(root, { id: '8', title: 'y', source: 'github', repoId: 101, githubNumber: '13', status: 'RUNNING' });
  row = await getIssue(root, '8');
  applied = await applyRemoteActions(root, reconcile(row, remote(['status:ready'])));
  assert.ok(applied.rejected.some((r) => r.code === 'ISSUE_STATUS_REGRESSION'), `RUNNING→READY 回归守卫要拒：${JSON.stringify(applied.rejected)}`);
  assert.equal((await getIssue(root, '8')).status, 'RUNNING');
}));

test('reconcile：远端 close 的 DONE 只在 action 层；落盘翻译仍是 closedByRemote（不改 status、不误写 status:done）', () => {
  const local = {
    id: '5', repoId: 101, githubNumber: '12', status: 'REVIEW', executionStatus: 'REVIEW',
    remoteState: { state: 'open', stateReason: null, updatedAt: 't1' }, remoteSnapshot: { title: 't', body: 'b', labels: [] },
  };
  const remote = { number: 12, node_id: 'I_12', state: 'closed', state_reason: 'completed', title: 't', body: 'b', labels: [], updated_at: 't2' };
  const done = reconcile(local, remote).find((a) => a.type === 'setStatus');
  assert.equal(done.status, 'DONE');
  const write = remoteWriteback(done, local);
  assert.deepEqual(write.patch, { closedByRemote: true });
  assert.equal('status' in write.patch, false);
});

function watcherMockFetch({ remoteIssue, calls, failLabelPostTimes = 0 }) {
  const labelNames = (remoteIssue.labels ?? []).map((label) => String(typeof label === 'string' ? label : label?.name ?? ''));
  let remainingFailures = failLabelPostTimes;
  const current = () => ({ ...remoteIssue, labels: labelNames.map((name) => ({ name })) });
  return async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const u = String(url);
    calls.push({ method, url: u, body: init.body ? JSON.parse(init.body) : undefined });
    if (u.includes('/issues?')) return res(200, [current()]);
    if (method === 'GET' && /\/issues\/\d+$/.test(u)) return res(200, current());
    if (method === 'POST' && u.endsWith('/labels')) {
      if (remainingFailures > 0) { remainingFailures -= 1; return res(500, {}); }
      for (const name of init.body ? JSON.parse(init.body).labels ?? [] : []) {
        if (!labelNames.some((n) => n.toLowerCase() === name.toLowerCase())) labelNames.push(name);
      }
      return res(200, labelNames);
    }
    if (method === 'DELETE' && u.includes('/labels/')) {
      const name = decodeURIComponent(u.split('/labels/')[1]);
      const i = labelNames.findIndex((n) => n.toLowerCase() === name.toLowerCase());
      if (i >= 0) labelNames.splice(i, 1);
      return res(200, {});
    }
    return res(200, {});
  };
}

test('watcher：PR 合并 → 本地 DONE → 回写 status:done 一次；下轮不重复写', withRoot(async (root) => {
  await bindRepository(root, { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' });
  await upsertIssue(root, {
    id: '5', title: 't', source: 'github', repoId: 101, githubNumber: '12', status: 'REVIEW',
    remoteIssueId: 'I_12', remoteState: { state: 'open', stateReason: null, updatedAt: 't1' },
    remoteSnapshot: { title: 't', body: 'b', labels: ['status:review'] }, prNumber: '42', prAttempt: 1,
  });
  const prMerged = { number: 42, state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: 'deadbeef' }, url: 'https://github.com/acme/app/pull/42' };
  const githubRunCommand = async (command) => {
    if (command[0] === 'gh' && command[1] === 'pr' && command[2] === 'view') return { code: 0, stdout: JSON.stringify(prMerged), stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected ${command.join(' ')}` };
  };
  const remoteIssue = { number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b', labels: [{ name: 'status:review' }], updated_at: 't2' };
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = watcherMockFetch({ remoteIssue, calls });
  try {
    const deps = { ghCache: new Map(), issueStore: { loadIssues }, githubRunCommand, ensureConcerto: async () => {} };
    const first = await runGithubSync(root, null, { repo: 'acme/app' }, deps);
    assert.equal(first.ok, true, JSON.stringify(first));
    const row = await getIssue(root, '5');
    assert.equal(row.status, 'DONE');
    assert.equal(row.mergeCommit, 'deadbeef');
    const labelWrites = () => calls.filter((c) => /\/issues\/12\/labels/.test(c.url));
    assert.equal(labelWrites().length, 2, '一次 POST + 一次 DELETE');
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/12/labels') && c.body?.labels?.[0] === 'status:done'));
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/labels/status%3Areview')));
    const before = labelWrites().length;
    const second = await runGithubSync(root, null, { repo: 'acme/app' }, deps);
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(labelWrites().length, before, '已收敛后不重复写标签');
  } finally { globalThis.fetch = origFetch; }
}));

test('watcher：多枚 status:* 冲突 → 告警 + 收敛成单标签，不覆盖本地', withRoot(async (root) => {
  await bindRepository(root, { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' });
  await upsertIssue(root, {
    id: '5', title: 't', source: 'github', repoId: 101, githubNumber: '12', status: 'READY',
    remoteIssueId: 'I_12', remoteState: { state: 'open', stateReason: null, updatedAt: 't1' },
    remoteSnapshot: { title: 't', body: 'b', labels: ['status:ready'] },
  });
  const remoteIssue = { number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b', labels: [{ name: 'status:ready' }, { name: 'status:done' }], updated_at: 't2' };
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = watcherMockFetch({ remoteIssue, calls });
  try {
    const out = await runGithubSync(root, null, { repo: 'acme/app' }, { ghCache: new Map(), issueStore: { loadIssues }, githubRunCommand: async () => ({ code: 1, stdout: '', stderr: '' }), ensureConcerto: async () => {} });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.ok(out.warnings.some((w) => w.type === 'status-label-conflict'), `要有冲突告警：${JSON.stringify(out.warnings)}`);
    assert.equal((await getIssue(root, '5')).status, 'READY');
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/labels/status%3Adone')), '冲突要收敛：删掉多余 status:*');
    assert.equal(calls.some((c) => c.method === 'POST' && c.url.endsWith('/labels')), false, '目标标签已在，不重复加');
  } finally { globalThis.fetch = origFetch; }
}));

test('reconcile：远端重开优先于旧 status:* 标签（DONE/REVIEW 起点都不被 fromLabel 翻回旧状态）', () => {
  const remote = { number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b', labels: [{ name: 'status:done' }], updated_at: 't2' };
  for (const status of ['DONE', 'REVIEW']) {
    const local = {
      id: '5', repoId: 101, githubNumber: '12', status, executionStatus: status, attempt: 1,
      remoteState: { state: 'closed', stateReason: 'completed', updatedAt: 't1' },
      remoteSnapshot: { title: 't', body: 'b', labels: ['status:done'] },
    };
    const actions = reconcile(local, remote);
    const attempt = actions.find((a) => a.type === 'newAttempt');
    assert.equal(attempt?.status, 'READY', `${status} 重开要落 READY`);
    assert.equal(attempt?.attempt, 2);
    assert.equal(actions.some((a) => a.fromLabel === true), false, '重开同批不得产生标签驱动的状态覆盖');
  }
});

test('watcher：远端重开 + 旧 status:done 标签 → 本地回 READY 不被旧标签翻回，标签收敛回 status:ready', async () => {
  const scenarios = [
    { status: 'DONE', extra: {} },
    { status: 'REVIEW', extra: {} },
  ];
  for (const { status, extra } of scenarios) {
    const dir = mkdtempSync(join(tmpdir(), 'cs-298-reopen-'));
    await bindRepository(dir, { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' });
    await upsertIssue(dir, {
      id: '5', title: 't', source: 'github', repoId: 101, githubNumber: '12', status,
      remoteIssueId: 'I_12', remoteState: { state: 'closed', stateReason: 'completed', updatedAt: 't1' },
      remoteSnapshot: { title: 't', body: 'b', labels: ['status:done'] }, attempt: 1, ...extra,
    });
    const labelNames = ['status:done'];
    const calls = [];
    const remoteIssue = () => ({
      number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b',
      labels: labelNames.map((name) => ({ name })), updated_at: 't2',
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const method = String(init.method ?? 'GET').toUpperCase();
      const u = String(url);
      calls.push({ method, url: u, body: init.body ? JSON.parse(init.body) : undefined });
      if (u.includes('/issues?')) return res(200, [remoteIssue()]);
      if (method === 'GET' && /\/issues\/\d+$/.test(u)) return res(200, remoteIssue());
      if (method === 'POST' && u.endsWith('/labels')) {
        for (const name of JSON.parse(init.body).labels ?? []) {
          if (!labelNames.some((n) => n.toLowerCase() === name.toLowerCase())) labelNames.push(name);
        }
        return res(200, labelNames);
      }
      if (method === 'DELETE' && u.includes('/labels/')) {
        const name = decodeURIComponent(u.split('/labels/')[1]);
        const i = labelNames.findIndex((n) => n.toLowerCase() === name.toLowerCase());
        if (i >= 0) labelNames.splice(i, 1);
        return res(200, {});
      }
      return res(200, {});
    };
    try {
      const deps = { ghCache: new Map(), issueStore: { loadIssues }, githubRunCommand: async () => ({ code: 1, stdout: '', stderr: '' }), ensureConcerto: async () => {} };
      const first = await runGithubSync(dir, null, { repo: 'acme/app' }, deps);
      assert.equal(first.ok, true, JSON.stringify(first));
      const row = await getIssue(dir, '5');
      assert.equal(row.status, 'READY', `${status} 起点：重开后本地回 READY`);
      assert.equal(row.attempt, 2);
      assert.deepEqual(labelNames, ['status:ready'], '旧 status:done 收敛成 status:ready');
      const writes = calls.filter((c) => /\/issues\/12\/labels/.test(c.url)).length;
      const second = await runGithubSync(dir, null, { repo: 'acme/app' }, deps);
      assert.equal(second.ok, true, JSON.stringify(second));
      assert.equal((await getIssue(dir, '5')).status, 'READY', '下一轮不被旧标签翻回 DONE');
      assert.equal(calls.filter((c) => /\/issues\/12\/labels/.test(c.url)).length, writes, '收敛后不重复写标签');
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('watcher：标签回写失败 → 下一轮无 setStatus 动作也重试收敛，成功后再下一轮不重复写', withRoot(async (root) => {
  await bindRepository(root, { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' });
  await upsertIssue(root, {
    id: '5', title: 't', source: 'github', repoId: 101, githubNumber: '12', status: 'REVIEW',
    remoteIssueId: 'I_12', remoteState: { state: 'open', stateReason: null, updatedAt: 't1' },
    remoteSnapshot: { title: 't', body: 'b', labels: ['status:review'] }, prNumber: '42', prAttempt: 1,
  });
  const prMerged = { number: 42, state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: 'deadbeef' }, url: 'https://github.com/acme/app/pull/42' };
  const githubRunCommand = async (command) => {
    if (command[0] === 'gh' && command[1] === 'pr' && command[2] === 'view') return { code: 0, stdout: JSON.stringify(prMerged), stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected ${command.join(' ')}` };
  };
  const remoteIssue = { number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b', labels: [{ name: 'status:review' }], updated_at: 't2' };
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = watcherMockFetch({ remoteIssue, calls, failLabelPostTimes: 1 });
  try {
    const deps = { ghCache: new Map(), issueStore: { loadIssues }, githubRunCommand, ensureConcerto: async () => {} };
    const first = await runGithubSync(root, null, { repo: 'acme/app' }, deps);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal((await getIssue(root, '5')).status, 'DONE');
    assert.ok(first.warnings.some((w) => w.type === 'status-label-sync'), `首轮标签写失败要告警：${JSON.stringify(first.warnings)}`);
    assert.equal(calls.filter((c) => c.method === 'POST' && c.url.endsWith('/issues/12/labels')).length, 1, '首轮注入写失败');
    const second = await runGithubSync(root, null, { repo: 'acme/app' }, deps);
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal((second.results.find((r) => r.id === '5')?.actions ?? []).includes('setStatus'), false, '第二轮没有 setStatus 动作也要重试');
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/12/labels') && c.body?.labels?.[0] === 'status:done'), '下一轮补写 status:done');
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/labels/status%3Areview')), '补写后移除旧标签');
    const writes = calls.filter((c) => /\/issues\/12\/labels/.test(c.url)).length;
    const third = await runGithubSync(root, null, { repo: 'acme/app' }, deps);
    assert.equal(third.ok, true, JSON.stringify(third));
    assert.equal(calls.filter((c) => /\/issues\/12\/labels/.test(c.url)).length, writes, '收敛成功后不再重复写');
  } finally { globalThis.fetch = origFetch; }
}));

test('watcher：标签驱动被本地守卫拒绝 → 状态不被回退，标签纠回本地状态', withRoot(async (root) => {
  await bindRepository(root, { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' });
  await upsertIssue(root, {
    id: '5', title: 't', source: 'github', repoId: 101, githubNumber: '12', status: 'RUNNING',
    remoteIssueId: 'I_12', remoteState: { state: 'open', stateReason: null, updatedAt: 't1' },
    remoteSnapshot: { title: 't', body: 'b', labels: ['status:running'] },
  });
  const remoteIssue = { number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b', labels: [{ name: 'status:ready' }], updated_at: 't2' };
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = watcherMockFetch({ remoteIssue, calls });
  try {
    const out = await runGithubSync(root, null, { repo: 'acme/app' }, { ghCache: new Map(), issueStore: { loadIssues }, githubRunCommand: async () => ({ code: 1, stdout: '', stderr: '' }), ensureConcerto: async () => {} });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal((await getIssue(root, '5')).status, 'RUNNING', '本地 RUNNING 不被标签打回 READY');
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/12/labels') && c.body?.labels?.[0] === 'status:running'), '标签纠回本地状态');
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/labels/status%3Aready')));
  } finally { globalThis.fetch = origFetch; }
}));

test('watcher：标签收敛只处理当前绑定仓库的单，别仓同号 issue 不会被写标签', withRoot(async (root) => {
  await bindRepository(root, { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' });
  await upsertIssue(root, {
    id: '5', title: 't', source: 'github', repoId: 101, githubNumber: '12', status: 'READY',
    remoteIssueId: 'I_12', remoteStatus: 'remote-ok', remoteMissingStrikes: 0,
    remoteState: { state: 'open', stateReason: null, updatedAt: 't2' },
    remoteSnapshot: { title: 't', body: 'b', labels: ['status:ready'] },
  });
  // 另一个仓库的同号 issue：本地状态与快照标签不一致，修复前会拿 acme/app 的 URL 去写标签。
  await upsertIssue(root, {
    id: '6', title: 'o', source: 'github', repoId: 102, githubNumber: '12', status: 'DONE',
    remoteIssueId: 'I_12', remoteStatus: 'remote-ok', remoteMissingStrikes: 0,
    remoteState: { state: 'open', stateReason: null, updatedAt: 't2' },
    remoteSnapshot: { title: 'o', body: 'b', labels: ['status:review'] },
  });
  const remoteIssue = { number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b', labels: [{ name: 'status:ready' }], updated_at: 't2' };
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = watcherMockFetch({ remoteIssue, calls });
  try {
    const out = await runGithubSync(root, null, { repo: 'acme/app' }, { ghCache: new Map(), issueStore: { loadIssues }, githubRunCommand: async () => ({ code: 1, stdout: '', stderr: '' }), ensureConcerto: async () => {} });
    assert.equal(out.ok, true, JSON.stringify(out));
    const labelUrls = calls.filter((c) => /\/labels/.test(c.url));
    assert.equal(labelUrls.length, 0, `别仓同号 issue 不应触发标签请求：${JSON.stringify(labelUrls)}`);
    assert.equal(calls.some((c) => c.method === 'GET' && /\/issues\/12$/.test(c.url)), false, '不应对别仓单做标签 GET');
    assert.equal((await getIssue(root, '6')).status, 'DONE', '别仓单的本地状态不被当前仓库轮询改动');
  } finally { globalThis.fetch = origFetch; }
}));

test('watcher：自动轮询里标签回写失败落盘到 remote-writeback-warnings.jsonl', withRoot(async (root) => {
  await bindRepository(root, { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' });
  await upsertIssue(root, {
    id: '777', title: 't', source: 'github', repoId: 101, githubNumber: '12', status: 'REVIEW',
    remoteIssueId: 'I_12', remoteStatus: 'remote-ok', remoteMissingStrikes: 0,
    remoteState: { state: 'open', stateReason: null, updatedAt: 't2' },
    remoteSnapshot: { title: 't', body: 'b', labels: [] },
  });
  const remoteIssue = { number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b', labels: [], updated_at: 't2' };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const u = String(url);
    if (u.includes('/issues?')) return res(200, [remoteIssue]);
    if (method === 'GET' && /\/issues\/12$/.test(u)) return res(200, remoteIssue);
    if (method === 'POST' && u.endsWith('/labels')) return res(500, {});
    return res(200, {});
  };
  try {
    const out = await runGithubSync(root, null, { repo: 'acme/app' }, { ghCache: new Map(), issueStore: { loadIssues }, githubRunCommand: async () => ({ code: 1, stdout: '', stderr: '' }), ensureConcerto: async () => {} });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.ok(out.warnings.some((w) => w.type === 'status-label-sync' && w.id === '777'), `回执要告警：${JSON.stringify(out.warnings)}`);
    const warningFile = remoteWritebackWarningsPath();
    assert.equal(existsSync(warningFile), true, '告警要落盘留痕');
    const entries = readFileSync(warningFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(entries.some((e) => e.type === 'status-label-sync' && e.id === '777' && e.at), '自动轮询的标签失败要有持久留痕');
  } finally { globalThis.fetch = origFetch; }
}));

test('结算已同步标签后，writeBackIssue 跳过第二次标签同步（不重复 GET）', withRoot(async (root) => {
  await saveGithub(root, { repo: 'acme/app' });
  await upsertIssue(root, { id: '11', title: 'x', source: 'github', githubNumber: '111', status: 'REVIEW' });
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const u = String(url);
    calls.push({ method, url: u });
    if (method === 'GET' && u.includes('/comments?')) return res(200, []);
    if (method === 'POST' && u.endsWith('/comments')) return res(201, { html_url: 'c/1' });
    if (method === 'GET' && /\/issues\/111$/.test(u)) return res(200, { labels: ['status:review'] });
    return res(200, {});
  };
  try {
    const settled = await settleIssue(root, '11', { ok: true, merged: true, report: '' });
    assert.equal(settled.status, 'DONE');
    assert.equal(settled.statusLabelSynced, true, '结算路径尝试过标签同步要回报');
    const labelApi = () => calls.filter((c) => /\/issues\/111(\/labels|\/labels\/|$)/.test(c.url));
    const afterSettle = labelApi().length;
    assert.ok(afterSettle > 0, '结算路径本身要同步标签');
    const wb = await writeBackIssue({ repoRoot: root, cfg: { repo: 'acme/app' }, issue: await getIssue(root, '11'), close: false, token: 'T', skipStatusLabelSync: settled.statusLabelSynced });
    assert.equal(wb.ok, true, JSON.stringify(wb));
    assert.equal(wb.comment, true);
    assert.equal(labelApi().length, afterSettle, '已同步过就不再发第二次标签 GET/POST');
  } finally { globalThis.fetch = origFetch; }
}));

test('写回失败 + 下一轮 fresh 抓取旧 status:* 标签：本地已推进的 REVIEW/APPROVING 不被回退，成功后清标记', async () => {
  const origFetch = globalThis.fetch;
  try {
    for (const status of ['REVIEW', 'APPROVING']) {
      const dir = mkdtempSync(join(tmpdir(), 'cs-298-stale-'));
      try {
        await bindRepository(dir, { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' });
        await upsertIssue(dir, {
          id: '5', title: 't', source: 'github', repoId: 101, githubNumber: '12', status: 'RUNNING',
          remoteIssueId: 'I_12', remoteState: { state: 'open', stateReason: null, updatedAt: 't1' },
          remoteSnapshot: { title: 't', body: 'b', labels: ['status:running'] },
        });
        // 本地推进到 REVIEW/APPROVING，标签写回失败 → 记下待收敛标记
        await upsertIssue(dir, { id: '5', status });
        const bad = await syncIssueStatusLabel({
          repoRoot: dir, cfg: { repo: 'acme/app' }, issue: await getIssue(dir, '5'), status,
          fetchImpl: async () => res(500, {}), tokenOverride: 'T',
        });
        assert.equal(bad.ok, false);
        let row = await getIssue(dir, '5');
        assert.equal(row.status, status);
        assert.equal(row.statusLabelPending, status, '写回失败要留下待收敛标记');

        // 下一轮 fresh 抓取远端还是旧 status:running
        const remote = { number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b', labels: [{ name: 'status:running' }], updated_at: 't2' };
        const staleActions = reconcile(row, remote);
        assert.equal(staleActions.some((a) => a.type === 'setStatus'), false, `${status} 不被旧标签回退`);

        // 跑一轮 watcher：fresh 抓取旧标签，写回成功 → 远端收敛、标记清掉
        const labelNames = ['status:running'];
        globalThis.fetch = async (url, init = {}) => {
          const method = String(init.method ?? 'GET').toUpperCase();
          const u = String(url);
          if (u.includes('/issues?')) return res(200, [{ ...remote, labels: labelNames.map((name) => ({ name })) }]);
          if (method === 'GET' && /\/issues\/12$/.test(u)) return res(200, { ...remote, labels: labelNames.map((name) => ({ name })) });
          if (method === 'POST' && u.endsWith('/labels')) {
            for (const name of JSON.parse(init.body).labels ?? []) {
              if (!labelNames.some((n) => n.toLowerCase() === name.toLowerCase())) labelNames.push(name);
            }
            return res(200, labelNames);
          }
          if (method === 'DELETE' && u.includes('/labels/')) {
            const name = decodeURIComponent(u.split('/labels/')[1]);
            const i = labelNames.findIndex((n) => n.toLowerCase() === name.toLowerCase());
            if (i >= 0) labelNames.splice(i, 1);
            return res(200, {});
          }
          return res(200, {});
        };
        const deps = { ghCache: new Map(), issueStore: { loadIssues }, githubRunCommand: async () => ({ code: 1, stdout: '', stderr: '' }), ensureConcerto: async () => {} };
        const out = await runGithubSync(dir, null, { repo: 'acme/app' }, deps);
        assert.equal(out.ok, true, JSON.stringify(out));
        row = await getIssue(dir, '5');
        assert.equal(row.status, status, `fresh 抓取后本地仍是 ${status}`);
        assert.equal(row.statusLabelPending, '', '写回成功后清掉待收敛标记');
        assert.deepEqual(labelNames, [statusLabelFor(status)], `远端收敛到 ${statusLabelFor(status)}`);
      } finally {
        globalThis.fetch = origFetch;
        rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('settleIssue 标签同步失败不回报 statusLabelSynced，同期 writeBackIssue 补同步并清待收敛标记', withRoot(async (root) => {
  await saveGithub(root, { repo: 'acme/app' });
  await upsertIssue(root, { id: '12', title: 'x', source: 'github', githubNumber: '120', status: 'REVIEW' });
  const calls = [];
  let failLabel = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const u = String(url);
    calls.push({ method, url: u });
    if (method === 'GET' && u.includes('/comments?')) return res(200, []);
    if (method === 'POST' && u.endsWith('/comments')) return res(201, { html_url: 'c/1' });
    if (method === 'GET' && /\/issues\/120$/.test(u)) return res(200, { labels: ['status:review'] });
    if (method === 'POST' && u.endsWith('/labels')) return failLabel ? res(500, {}) : res(200, {});
    if (method === 'DELETE' && u.includes('/labels/')) return res(200, {});
    return res(200, {});
  };
  try {
    const settled = await settleIssue(root, '12', { ok: true, merged: true, report: '' });
    assert.equal(settled.status, 'DONE');
    assert.notEqual(settled.statusLabelSynced, true, '标签同步失败不算已同步');
    assert.equal((await getIssue(root, '12')).statusLabelPending, 'DONE');
    failLabel = false;
    const before = calls.filter((c) => /\/issues\/120\/labels/.test(c.url)).length;
    const wb = await writeBackIssue({
      repoRoot: root, cfg: { repo: 'acme/app' }, issue: await getIssue(root, '12'), close: false, token: 'T',
      skipStatusLabelSync: settled.statusLabelSynced === true,
    });
    assert.equal(wb.ok, true, JSON.stringify(wb));
    assert.ok(calls.filter((c) => /\/issues\/120\/labels/.test(c.url)).length > before, '本轮由 writeBackIssue 补写标签');
    assert.equal((await getIssue(root, '12')).statusLabelPending, '', '补写成功后清待收敛标记');
  } finally { globalThis.fetch = origFetch; }
}));

test('markRunning：派单受理写 RUNNING 主动回写 status:running 标签', withRoot(async (root) => {
  await saveGithub(root, { repo: 'acme/app' });
  await upsertIssue(root, { id: '6', title: 't', source: 'github', githubNumber: '61', status: 'READY' });
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const u = String(url);
    calls.push({ method, url: u, body: init.body ? JSON.parse(init.body) : undefined });
    if (method === 'GET' && /\/issues\/61$/.test(u)) return res(200, { labels: ['status:ready'] });
    return res(200, {});
  };
  try {
    const out = await markRunning(root, '6', {});
    assert.equal(out.status, 'RUNNING');
    assert.equal((await getIssue(root, '6')).status, 'RUNNING');
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/61/labels') && c.body?.labels?.[0] === 'status:running'));
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/labels/status%3Aready')));
  } finally { globalThis.fetch = origFetch; }
}));
