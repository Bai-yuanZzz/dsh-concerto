// #469 注意力通道的投递证据 + GitHub 状态变化叫醒主控。
// 夹具复用 attention.test.mjs（抓 tick）/ forge-watch.test.mjs（假 Forge）的形状，不联网。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPoller } from '../lib/watcher-poll.js';
import {
  attentionDeliverFailuresPath, attentionEventsPath, attentionAcksPath, attentionSectionText, attentionSeenPath,
  claimAttentionSeen, pendingAttention, raiseAttention, readAttentionSeen,
} from '../lib/concerto-attention.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { applyRemoteActions } from '../lib/watcher-remote.js';
import { initForgeWatch, inspectForgeWatch } from '../lib/concerto-forge-watch.js';
import { saveSessionGithub } from '../lib/watcher-session.js';

const PARENT = { id: 'sid-469' };
const PR_URL = (n) => `https://github.com/acme/app/pull/${n}`;
const FORGE_REPO = { forge: 'github', host: 'github.com', owner: 'acme', name: 'app' };
const forgeSnap = (n, state, extra = {}) => ({
  ref: { repository: FORGE_REPO, number: n }, url: PR_URL(n), title: 't', state, draft: false, author: 'acme',
  headBranch: 'issue/1', headSha: 'head1', baseBranch: 'main',
  updatedAt: '2026-01-02T00:00:00Z', closedAt: state === 'open' ? null : '2026-01-02T00:00:00Z', ...extra,
});

function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
}

function fixture({ hosted = true, throws = false, fail = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cs-attn-delivery-'));
  mkdirSync(join(root, '.Concerto'), { recursive: true });
  writeFileSync(join(root, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
  const calls = [];
  const state = { fail };
  const env = {
    ctx: { get: () => undefined },
    ...(hosted ? {
      promptText: async (sid, text, opts) => {
        calls.push({ sid, text, opts });
        if (throws) throw new Error('投递失败');
        return state.fail ? { ok: false, error: 'gone' } : { ok: true };
      },
    } : {}),
  };
  const poll = createPoller({ env, ensureConcerto: async () => {}, runGithubSync: async () => ({}) });
  let tick;
  return {
    root, calls, poll, state,
    async start() {
      const original = globalThis.setInterval;
      globalThis.setInterval = (fn) => { tick = fn; return { unref() {} }; };
      try { await poll.ensureWatcher(root, PARENT); } finally { globalThis.setInterval = original; }
      assert.equal(typeof tick, 'function', '轮询器应装上 tick');
      return () => tick();
    },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

async function withFixture(opts, fn) {
  const f = fixture(opts);
  try { await fn(f); } finally { f.cleanup(); }
}

function raise(root, kind, subject, reason, extra = {}) {
  const res = raiseAttention({ kind, subject, reason, ...extra }, root);
  assert.equal(res.ok, true, `raise 失败：${res.reason ?? ''}`);
  return res;
}

test('① 真 promptText 投递成功 → events.jsonl 的 deliveredAt 非空、pending 清空', async () => {
  // 红证：把 `markDelivered` 短路成空操作（或删掉 stampDeliveredAt），本用例必红
  //（deliveredAt 仍为 null、pending 还有那一条、acks.jsonl 没有 delivered 行）。
  await withFixture({}, async (f) => {
    const ev = raise(f.root, 'pr-merged', '#1', 'PR #42 已合并');
    const tick = await f.start();
    await tick();
    assert.equal(f.calls.length, 1, '真投递一次');
    assert.equal(f.calls[0].sid, PARENT.id);
    assert.match(String(f.calls[0].opts?.requestId ?? ''), /^attention:/, 'requestId 走注意力前缀');

    const row = readJsonl(attentionEventsPath(f.root)).find((it) => it.id === ev.id);
    assert.ok(row, 'events.jsonl 里有该事件');
    assert.ok(row.deliveredAt, `投递后 deliveredAt 必须非空：${JSON.stringify(row)}`);
    assert.equal(pendingAttention(f.root).length, 0, '已送达 → 不再进 pending');
    assert.ok(readJsonl(attentionAcksPath(f.root)).some((it) => it.id === ev.id && it.state === 'delivered'), 'acks.jsonl 有 delivered');
  });
});

test('② 三种失败出口都落 deliver-failures.jsonl（字段固定、压平成单行），事件留 pending', async () => {
  for (const [label, opts, reasonRe] of [
    ['无 promptText', { hosted: false }, /promptText/],
    ['promptText 抛错', { hosted: true, throws: true }, /投递失败/],
    ['promptText 返回失败', { hosted: true, fail: true }, /gone/],
  ]) {
    await withFixture(opts, async (f) => {
      const ev = raise(f.root, 'ci-failed', '#9', 'CI 变红');
      const tick = await f.start();
      await tick();   // 不许抛（抛了本用例直接失败），tick 其余部分照跑
      const failures = readJsonl(attentionDeliverFailuresPath(f.root));
      assert.equal(failures.length, 1, `${label}：必须留一条失败记录`);
      const row = failures[0];
      assert.deepEqual(Object.keys(row).sort(), ['at', 'reason', 'requestId', 'sid', 'to'], `${label}：字段固定`);
      assert.equal(row.to, 'director');
      assert.match(String(row.requestId), /^attention:/);
      assert.match(row.reason, reasonRe, `${label}：reason 说明失败原因`);
      assert.ok(row.at, `${label}：带 at`);
      assert.equal(pendingAttention(f.root).length, 1, `${label}：失败不许 markDelivered，事件仍 pending`);
      assert.ok(readJsonl(attentionEventsPath(f.root)).find((it) => it.id === ev.id)?.deliveredAt === null, `${label}：deliveredAt 仍空`);
    });
  }
});

test('③ 模拟一次 PR 合并：forge-watch 收敛后 events.jsonl 出现 pr-merged，tick 投递后 deliveredAt 非空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-attn-469-forge-'));
  try {
    const seeded = await upsertIssue(dir, {
      id: '1', title: 't', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1,
      prUrl: PR_URL(42), prNumber: '42', prAttempt: 1, headSha: 'head1', worktree: join(dir, 'wt'),
    });
    assert.notEqual(seeded?.ok, false, JSON.stringify(seeded));
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');

    const forge = makeForge();
    const host = makeHost();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps: forgeDeps() });
    try {
      host.spawn(forge);
      await settleForge();
      forge.emit(PR_URL(42), forgeSnap(42, 'merged'));
      await settleForge();
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      const event = readJsonl(attentionEventsPath(dir)).find((it) => it.kind === 'pr-merged');
      assert.ok(event, 'PR 合并后 events.jsonl 应有 pr-merged 事件');
      assert.equal(event.subject, '#1');

      // 同一个工作区走真 tick + 真 promptText：事件被标 deliveredAt。
      const calls = [];
      const env = {
        ctx: { get: () => undefined },
        promptText: async (sid, text) => { calls.push({ sid, text }); return { ok: true }; },
      };
      const poll = createPoller({ env, ensureConcerto: async () => {}, runGithubSync: async () => ({}) });
      let tick;
      const original = globalThis.setInterval;
      globalThis.setInterval = (fn) => { tick = fn; return { unref() {} }; };
      try { await poll.ensureWatcher(dir, PARENT); } finally { globalThis.setInterval = original; }
      await tick();
      assert.equal(calls.length, 1, 'pr-merged 应被喊一次');
      assert.ok(readJsonl(attentionEventsPath(dir)).find((it) => it.id === event.id)?.deliveredAt, '投递后 deliveredAt 非空');
      assert.equal(pendingAttention(dir).length, 0);
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('④ CI 变红 → ci-failed 事件（high），且只有 checksRollup 变了的快照不被指纹吞掉', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-attn-469-ci-'));
  try {
    await upsertIssue(dir, {
      id: '1', title: 't', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1,
      prUrl: PR_URL(42), prNumber: '42', prAttempt: 1, headSha: 'head1', worktree: join(dir, 'wt'),
    });
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
    const forge = makeForge();
    const host = makeHost();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps: forgeDeps() });
    try {
      host.spawn(forge);
      await settleForge();
      forge.emit(PR_URL(42), forgeSnap(42, 'open', { checksRollup: 'pending' }));
      await settleForge();
      assert.equal(readJsonl(attentionEventsPath(dir)).filter((it) => it.kind === 'ci-failed').length, 0, 'pending 不喊');
      // updatedAt 不变，只有 checksRollup 从 pending 变 failure —— 指纹必须认这次变化。
      forge.emit(PR_URL(42), forgeSnap(42, 'open', {
        checksRollup: 'failure',
        checks: [{ name: 'unit', conclusion: 'FAILURE', status: 'COMPLETED' }, { name: 'lint', conclusion: 'SUCCESS' }],
      }));
      await settleForge();
      const ev = readJsonl(attentionEventsPath(dir)).find((it) => it.kind === 'ci-failed');
      assert.ok(ev, 'CI 变红必须产生 ci-failed 事件');
      assert.equal(ev.severity, 'high');
      assert.match(ev.reason, /unit/);
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('⑤ 反证：别的仓/他人 PR 不写事件、不投递；本单 PR 合并恰好 1 条 pr-merged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-attn-469-unrelated-'));
  try {
    await upsertIssue(dir, {
      id: '1', title: 't', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1,
      prUrl: PR_URL(42), prNumber: '42', prAttempt: 1, headSha: 'head1', worktree: join(dir, 'wt'),
    });
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
    const { calls, tick } = await armPoller(dir);
    const forge = makeForge();
    const host = makeHost();
    const raises = [];
    const deps = {
      ...forgeDeps(),
      raiseAttention: (ev, root) => { raises.push(ev); return raiseAttention(ev, root); },
    };
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps });
    try {
      host.spawn(forge);
      await settleForge();
      await tick();
      assert.equal(calls.length, 0, '无事件时 deliver 不该被调');

      // 别的仓（repo slug 不匹配）同号 PR：整条忽略，不收敛也不喊
      forge.emit(PR_URL(42), forgeSnap(42, 'merged', { ref: { repository: { ...FORGE_REPO, owner: 'acme2', name: 'other' }, number: 42 } }));
      await settleForge();
      // 他人 PR（同仓不同号）
      forge.emit(PR_URL(42), forgeSnap(77, 'merged', { ref: { repository: FORGE_REPO, number: 77 } }));
      await settleForge();
      assert.equal(readJsonl(attentionEventsPath(dir)).length, 0, '无关 PR 不写事件');
      assert.equal(raises.length, 0, 'raiseAttention 不该被调');
      await tick();
      assert.equal(calls.length, 0, 'deliver 调用数不变');
      assert.equal((await getIssue(dir, '1')).status, 'REVIEW', '别的仓 PR 不收敛本地单');

      // 同一 issue 的 PR 合并 → 恰好 1 条
      forge.emit(PR_URL(42), forgeSnap(42, 'merged'));
      await settleForge();
      const events = readJsonl(attentionEventsPath(dir)).filter((it) => it.kind === 'pr-merged');
      assert.equal(events.length, 1, '同一 issue 的 PR 合并恰好 1 条 pr-merged');
      assert.equal(raises.length, 1, '只为该 PR 调一次 raiseAttention');
      await tick();
      assert.equal(calls.length, 1, 'deliver 恰好一次');
      assert.ok(readJsonl(attentionEventsPath(dir)).find((it) => it.id === events[0].id)?.deliveredAt, '投递后 deliveredAt 非空');
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('⑥ 同一 PR 同一状态只喊一次（基线落盘，重启不重喊）；状态翻转才再喊', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-attn-469-seen-'));
  try {
    assert.equal(claimAttentionSeen(dir, 'pr-state:acme/app#42:closed'), true, '第一次见 closed 要喊');
    assert.equal(claimAttentionSeen(dir, 'pr-state:acme/app#42:closed'), false, '同一 PR 同一状态不喊第二次');
    assert.equal(claimAttentionSeen(dir, 'pr-state:acme/app#42:merged'), true, '状态翻转（merged）是新事实，要喊');
    assert.equal(claimAttentionSeen(dir, 'pr-state:acme/app#42:merged'), false, 'merged 也只喊一次');
    assert.ok(existsSync(attentionSeenPath(dir)), '基线落盘到 attention/seen.jsonl（不是只放内存）');
    assert.ok(readAttentionSeen(dir).has('pr-state:acme/app#42:merged'), '重启后从磁盘读回基线');
    assert.equal(claimAttentionSeen(dir, 'pr-state:acme/app#42:merged'), false, '重启后同一状态不重喊');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('⑦ ci-failed 按 commit sha 去重：同 sha 只喊一次、新 sha 再红才再喊、重启不重喊', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-attn-469-ci-sha-'));
  const failSnap = (sha, updatedAt) => forgeSnap(42, 'open', {
    headSha: sha, updatedAt, checksRollup: 'failure',
    checks: [{ name: 'unit', conclusion: 'FAILURE', status: 'COMPLETED' }],
  });
  try {
    await upsertIssue(dir, {
      id: '1', title: 't', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1,
      prUrl: PR_URL(42), prNumber: '42', prAttempt: 1, headSha: 'sha1', worktree: join(dir, 'wt'),
    });
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
    const count = () => readJsonl(attentionEventsPath(dir)).filter((it) => it.kind === 'ci-failed').length;
    const forge = makeForge();
    const host = makeHost();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps: forgeDeps() });
    try {
      host.spawn(forge);
      await settleForge();
      forge.emit(PR_URL(42), failSnap('sha1', 't1'));
      await settleForge();
      assert.equal(count(), 1, 'sha1 红了喊一次');
      forge.emit(PR_URL(42), failSnap('sha1', 't2'));
      await settleForge();
      assert.equal(count(), 1, '同一 sha 再红不喊（updatedAt 变了也不算新事实）');
      forge.emit(PR_URL(42), failSnap('sha2', 't3'));
      await settleForge();
      assert.equal(count(), 2, '新 sha 再红才再喊');
    } finally { handle.dispose(); host.disposeAll(); }
    // 「重启」：全新 Forge 接到同一工作区，重放已见 sha 不该重喊（基线在磁盘上）。
    const forge2 = makeForge();
    const host2 = makeHost();
    const handle2 = initForgeWatch(host2.ctx, { listDirs: () => [dir], deps: forgeDeps() });
    try {
      host2.spawn(forge2);
      await settleForge();
      forge2.emit(PR_URL(42), failSnap('sha1', 't4'));
      await settleForge();
      forge2.emit(PR_URL(42), failSnap('sha2', 't5'));
      await settleForge();
      assert.equal(count(), 2, '重启后重放已见 sha 不重喊');
    } finally { handle2.dispose(); host2.disposeAll(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('⑧ watch 关闭 / 未绑 GitHub 时不喊、不写假事件（raiseAttention 不该被调）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-attn-469-off-'));
  try {
    await upsertIssue(dir, {
      id: '1', title: 't', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1,
      prUrl: PR_URL(42), prNumber: '42', prAttempt: 1, headSha: 'head1', worktree: join(dir, 'wt'),
    });
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'watch.json'), JSON.stringify({ enabled: false, intervalMs: 10000 }), 'utf8');
    const raises = [];
    const forge = makeForge();
    const host = makeHost();
    const deps = {
      ...forgeDeps(),
      raiseAttention: (ev, root) => { raises.push(ev); return raiseAttention(ev, root); },
    };
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps });
    try {
      host.spawn(forge);
      await settleForge();
      forge.emit(PR_URL(42), forgeSnap(42, 'merged'));
      await settleForge();
      assert.equal((await getIssue(dir, '1')).status, 'DONE', '收敛不受影响（只是不喊）');
      assert.equal(raises.length, 0, 'watch 关闭时 raiseAttention 不该被调');
      assert.equal(readJsonl(attentionEventsPath(dir)).length, 0, '不写假事件');
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }

  const dir2 = mkdtempSync(join(tmpdir(), 'cs-attn-469-unbound-'));
  try {
    await upsertIssue(dir2, { id: '1', title: 't', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1, worktree: join(dir2, 'wt') });
    mkdirSync(join(dir2, '.Concerto'), { recursive: true });
    writeFileSync(join(dir2, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
    const raises = [];
    const forge = makeForge();
    const host = makeHost();
    const deps = {
      ...forgeDeps(),
      raiseAttention: (ev, root) => { raises.push(ev); return raiseAttention(ev, root); },
    };
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir2], deps });
    try {
      host.spawn(forge);
      await settleForge();
      assert.equal(forge.watches.size, 0, '没绑 GitHub 的 issue 不建 PR watcher');
      assert.equal(raises.length, 0, '未绑 GitHub 时 raiseAttention 不该被调');
      assert.equal(readJsonl(attentionEventsPath(dir2)).length, 0, '不写假事件');
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { rmSync(dir2, { recursive: true, force: true }); }
});

test('⑩ 只按会话绑 GitHub、watch.json 未开：也算有人在听，PR 合并照喊 pr-merged', async () => {
  // 红证：把 attentionListening 里 watcherListens 的 sid 传参改回漏传（watcherListens(dir, undefined, deps)）
  // → 只读得到工作区级 github.json，本用例必红（events.jsonl 里没有 pr-merged）。
  const dir = mkdtempSync(join(tmpdir(), 'cs-attn-469-session-gh-'));
  try {
    await upsertIssue(dir, {
      id: '1', title: 't', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1,
      prUrl: PR_URL(42), prNumber: '42', prAttempt: 1, headSha: 'head1', worktree: join(dir, 'wt'),
    });
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'watch.json'), JSON.stringify({ enabled: false, intervalMs: 10000 }), 'utf8');
    await saveSessionGithub(dir, PARENT, { repo: 'acme/app', enabled: true });
    assert.ok(existsSync(join(dir, '.Concerto', 'sessions', PARENT.id, 'github.json')), 'GitHub 源按会话存');
    const forge = makeForge();
    const host = makeHost();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps: forgeDeps() });
    try {
      host.spawn(forge);
      await settleForge();
      forge.emit(PR_URL(42), forgeSnap(42, 'merged'));
      await settleForge();
      assert.equal((await getIssue(dir, '1')).status, 'DONE');
      const events = readJsonl(attentionEventsPath(dir)).filter((it) => it.kind === 'pr-merged');
      assert.equal(events.length, 1, '按会话绑 GitHub、watch.json 未开也要喊 pr-merged');
      assert.equal(events[0].subject, '#1');
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('⑪ raise 失败不认领基线：下一轮同一事实还会再喊（成功后才落 seen）', async () => {
  // 红证：把 announceOnce 改回「先 claimFor 落 seen 再 raise」→ 第二次 emit 不会再喊、seen 里已有
  // 该 key 而 events.jsonl 里没有事件，本用例必红。
  const dir = mkdtempSync(join(tmpdir(), 'cs-attn-469-raise-fail-'));
  const failSnap = (updatedAt) => forgeSnap(42, 'open', {
    headSha: 'sha1', updatedAt, checksRollup: 'failure',
    checks: [{ name: 'unit', conclusion: 'FAILURE', status: 'COMPLETED' }],
  });
  try {
    await upsertIssue(dir, {
      id: '1', title: 't', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1,
      prUrl: PR_URL(42), prNumber: '42', prAttempt: 1, headSha: 'sha1', worktree: join(dir, 'wt'),
    });
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'watch.json'), JSON.stringify({ enabled: true, intervalMs: 10000 }), 'utf8');
    const raises = [];
    let failFirst = true;
    const deps = {
      ...forgeDeps(),
      raiseAttention: (ev, root) => {
        raises.push(ev);
        if (failFirst) { failFirst = false; return { ok: false, code: 'ATTENTION_WRITE_FAILED', reason: '磁盘满了' }; }
        return raiseAttention(ev, root);
      },
    };
    const count = () => readJsonl(attentionEventsPath(dir)).filter((it) => it.kind === 'ci-failed').length;
    const forge = makeForge();
    const host = makeHost();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps });
    try {
      host.spawn(forge);
      await settleForge();
      forge.emit(PR_URL(42), failSnap('t1'));
      await settleForge();
      assert.equal(raises.length, 1, '第一轮喊过但失败');
      assert.equal(count(), 0, 'raise 失败不落事件');
      assert.equal(readAttentionSeen(dir).has('pr-ci:acme/app#42:sha1'), false, 'raise 失败不许认领基线');
      forge.emit(PR_URL(42), failSnap('t2'));
      await settleForge();
      assert.equal(raises.length, 2, '下一轮同一 sha 还会再喊');
      assert.equal(count(), 1, '这次喊成功，事件落盘');
      assert.equal(readAttentionSeen(dir).has('pr-ci:acme/app#42:sha1'), true, '成功后才认领基线');
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('⑨ 没有 director 会话：轮询器不启动、不投递、不伪造送达，事件走既有注入兜底', async () => {
  await withFixture({}, async (f) => {
    const ev = raise(f.root, 'issue-failed', '#7', '子会话挂了');
    let armed = false;
    const original = globalThis.setInterval;
    globalThis.setInterval = () => { armed = true; return { unref() {} }; };
    try { await f.poll.ensureWatcher(f.root, {}); } finally { globalThis.setInterval = original; }
    assert.equal(armed, false, '没有 director 会话就不装轮询');
    assert.equal(f.calls.length, 0, '不投递');
    assert.equal(existsSync(attentionDeliverFailuresPath(f.root)), false, '没跑过投递，也不写失败记录');
    assert.ok(readJsonl(attentionEventsPath(f.root)).find((it) => it.id === ev.id)?.deliveredAt === null, '没有伪造 deliveredAt');
    assert.equal(pendingAttention(f.root).length, 1, '事件留 pending');
    assert.match(attentionSectionText(f.root), /issue-failed #7/, '既有降级路径（会话注入兜底）仍能报出来');
  });
});

async function armPoller(root, parent = PARENT) {
  const calls = [];
  const env = {
    ctx: { get: () => undefined },
    promptText: async (sid, text, opts) => { calls.push({ sid, text, opts }); return { ok: true }; },
  };
  const poll = createPoller({ env, ensureConcerto: async () => {}, runGithubSync: async () => ({}) });
  let tick;
  const original = globalThis.setInterval;
  globalThis.setInterval = (fn) => { tick = fn; return { unref() {} }; };
  try { await poll.ensureWatcher(root, parent); } finally { globalThis.setInterval = original; }
  return { calls, tick };
}

// --- 假 Forge 夹具（与 forge-watch.test.mjs 同形状） -------------------------
function makeForge() {
  const watches = new Map();
  const api = {
    watches,
    changeRequestFromUrl(url) {
      const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(String(url ?? ''));
      return m ? { repository: { ...FORGE_REPO, owner: m[1], name: m[2] }, number: Number(m[3]) } : undefined;
    },
    watch(ref, listener) {
      const key = `${ref.repository.owner}/${ref.repository.name}#${ref.number}`;
      const rec = { key, listener, disposed: false };
      watches.set(key, [...(watches.get(key) ?? []), rec]);
      return () => { rec.disposed = true; };
    },
    latest() { return undefined; },
    refresh() {},
    lastRec(url) {
      const ref = api.changeRequestFromUrl(url);
      const recs = watches.get(`${ref.repository.owner}/${ref.repository.name}#${ref.number}`) ?? [];
      return recs[recs.length - 1];
    },
    emit(url, snapshot) {
      const rec = api.lastRec(url);
      if (!rec) throw new Error(`no watcher for ${url}`);
      rec.listener({ key: rec.key, fetchedAt: '2026-01-02T00:00:00Z', snapshot });
    },
  };
  return api;
}

function makeHost() {
  const injections = [];
  const outer = [];
  const ctx = {
    effect(fn) { const d = fn(); if (typeof d === 'function') outer.push(d); return d; },
    inject(services, cb) {
      const inv = { disposers: [], spawn(forge) { cb({ forge, effect(fn) { const d = fn(); if (typeof d === 'function') inv.disposers.push(d); return d; } }); } };
      injections.push(inv);
    },
  };
  return {
    ctx,
    spawn(forge, i = 0) { injections[i].spawn(forge); },
    disposeAll() { for (const inv of injections) for (const d of inv.disposers.splice(0)) d(); for (const d of outer.splice(0)) d(); },
  };
}

function forgeDeps() {
  return {
    async fetchPrByNumber(repo, number) {
      return { ok: true, pr: { number: Number(number), state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: 'abc123' } } };
    },
    async cleanupMergedPrCopies() { return { cleanedCopies: [], failed: [] }; },
    async loadSessionToken() { return ''; },
    async syncWatcherStatusLabels() { return []; },
    logRemoteWarning() {},
    getIssue, upsertIssue, applyRemoteActions,
  };
}

async function settleForge(ms = 80) {
  if (ms !== 80) return new Promise((resolve) => setTimeout(resolve, ms));
  const end = Date.now() + 3000;
  await new Promise((resolve) => setTimeout(resolve, 0));
  let quiet = 0;
  while (Date.now() < end) {
    const info = inspectForgeWatch();
    const idle = info.busy === 0 && info.pending === 0 && !info.entries.some((entry) => entry.dirty || entry.running);
    if (idle) { quiet += 1; if (quiet >= 2) break; } else quiet = 0;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
