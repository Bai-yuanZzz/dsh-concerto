// #317 Forge 接线验收：假 Forge / 假 ctx.inject / 假详情读 / 假清理 / 假 token，不联网，走真台账与真 reconcile。
import './helpers/coordinate-home.mjs';
import { overrideGithubFetch } from '../lib/concerto-gh-http.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getIssue, loadIssues, upsertIssue } from '../lib/concerto-store.js';
import { applyRemoteActions } from '../lib/watcher-remote.js';
import { bindRepository } from '../lib/remote-store.js';
import { persistPrIdentity } from '../lib/concerto-pr-create.js';
import {
  runGithubSync, syncWatcherStatusLabels,
} from '../lib/watcher-sync.js';
import {
  initForgeWatch, ensureForgeWatchForIssue, ensureForgeWatches, ensureForgeWatchesForDirs, inspectForgeWatch,
} from '../lib/concerto-forge-watch.js';

const PR_URL = (n) => `https://github.com/acme/app/pull/${n}`;
const FORGE_REPO = { forge: 'github', host: 'github.com', owner: 'acme', name: 'app' };
const forgeRef = (n) => ({ repository: FORGE_REPO, number: n });
const refKeyOf = (ref) => (ref?.key ?? `${ref.repository.owner}/${ref.repository.name}#${ref.number}`);
// 真实 Forge ChangeRequestSnapshot 没有 number/prNumber（号码在 ref.number），时间字段是 updatedAt/closedAt。
const forgeSnap = (n, state, extra = {}) => ({
  ref: forgeRef(n), url: PR_URL(n), title: 't', state, draft: false, author: 'acme',
  headBranch: 'issue/1', headSha: 'head1', baseBranch: 'main',
  updatedAt: '2026-01-02T00:00:00Z', closedAt: state === 'open' ? null : '2026-01-02T00:00:00Z', ...extra,
});
const mergedSnap = (n = 42, extra = {}) => forgeSnap(n, 'merged', extra);
const closedSnap = (n = 42, extra = {}) => forgeSnap(n, 'closed', extra);
const openSnap = (n = 42, extra = {}) => forgeSnap(n, 'open', { updatedAt: 't2', ...extra });

async function settle(ms = 80) {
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
const tempDir = () => mkdtempSync(join(tmpdir(), 'cs-forge-'));
const dropDir = (dir) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响断言 */ } };

function makeForge() {
  const watches = new Map(); // refKey -> [rec]
  const latestByRef = new Map();
  const calls = { watch: 0, refresh: 0, latest: 0, disposed: 0, refreshArgs: [] };
  const api = {
    calls, latestByRef, watches, failWatchTimes: 0,
    changeRequestFromUrl(url) {
      const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(String(url ?? ''));
      return m ? { repository: { ...FORGE_REPO, owner: m[1], name: m[2] }, number: Number(m[3]) } : undefined;
    },
    watch(ref, listener) {
      calls.watch += 1;
      if (api.failWatchTimes > 0) { api.failWatchTimes -= 1; throw Object.assign(new Error('watch boom'), { code: 'WATCH_BOOM' }); }
      const key = refKeyOf(ref);
      const rec = { key, ref, listener, disposed: false };
      const recs = watches.get(key) ?? [];
      recs.push(rec);
      watches.set(key, recs);
      return () => { if (!rec.disposed) { rec.disposed = true; calls.disposed += 1; } };
    },
    latest(ref) { calls.latest += 1; return latestByRef.get(refKeyOf(ref)); },
    refresh(ref, ...rest) {
      calls.refresh += 1;
      calls.refreshArgs.push([ref, ...rest]);
      if (api.onRefresh) api.onRefresh(ref);
    },
    lastRec(url) {
      const ref = api.changeRequestFromUrl(url);
      const key = ref ? refKeyOf(ref) : '';
      const recs = watches.get(key) ?? [];
      return recs[recs.length - 1];
    },
    emit(url, snapshot) {
      const rec = api.lastRec(url);
      if (!rec) throw new Error(`no watcher for ${url}`);
      rec.listener({ key: rec.key, fetchedAt: '2026-01-02T00:00:00Z', snapshot });
    },
    emitFailure(url, code) {
      const rec = api.lastRec(url);
      if (!rec) throw new Error(`no watcher for ${url}`);
      rec.listener({ key: rec.key, fetchedAt: 't', failure: { code } });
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
      const inv = { services, cb, disposers: [] };
      inv.spawn = (forge) => {
        const forgeCtx = {
          forge,
          effect(fn) { const d = fn(); if (typeof d === 'function') inv.disposers.push(d); return d; },
        };
        cb(forgeCtx);
      };
      inv.disposeChild = () => { for (const d of inv.disposers.splice(0)) d(); };
      injections.push(inv);
    },
  };
  return {
    ctx, injections, outer,
    spawn(forge, i = 0) { injections[i].spawn(forge); },
    disposeAll() { for (const inv of injections) inv.disposeChild(); for (const d of outer.splice(0)) d(); },
  };
}

function makeDeps(o = {}) {
  const calls = { cleanup: [], cleanupAttempts: [], fetch: [], labelSync: [], warnings: [], upsert: [], applied: [] };
  const state = { cleanupFail: false };
  const deps = {
    async fetchPrByNumber(repo, number) {
      calls.fetch.push({ repo, number: String(number) });
      if (o.fetchPrByNumber) return o.fetchPrByNumber(repo, number);
      return { ok: true, pr: { number: Number(number), state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: 'abc123' } } };
    },
    async cleanupMergedPrCopies(dir, store) {
      calls.cleanupAttempts.push(dir);
      if (o.cleanupMergedPrCopies) { calls.cleanup.push(dir); return o.cleanupMergedPrCopies(dir, store, state); }
      const ledger = await loadIssues(dir).catch(() => ({ issues: [] }));
      const cleanedCopies = [];
      const failed = [];
      for (const row of ledger.issues ?? []) {
        if (!row.worktree || String(row.status ?? '').toUpperCase() !== 'DONE' || row.remoteMerged !== true) continue;
        if (state.cleanupFail) { failed.push({ id: String(row.id), status: 'cleanup-failed' }); continue; }
        await upsertIssue(dir, { id: String(row.id), worktree: '' });
        cleanedCopies.push(String(row.id));
        calls.cleanup.push(dir);
      }
      return { cleanedCopies, failed };
    },
    async loadSessionToken() { return o.tokenFn ? o.tokenFn() : (o.token ?? ''); },
    async syncWatcherStatusLabels(opts) {
      calls.labelSync.push(opts);
      if (o.syncWatcherStatusLabels) return o.syncWatcherStatusLabels(opts);
      return [];
    },
    logRemoteWarning(record) { calls.warnings.push(record); if (o.logRemoteWarning) o.logRemoteWarning(record); },
    getIssue: o.getIssue ?? getIssue,
    loadIssues: o.loadIssues ?? loadIssues,
    upsertIssue: async (dir, patch, opts) => {
      calls.upsert.push(patch);
      if (o.upsertIssue) return o.upsertIssue(dir, patch, opts);
      return upsertIssue(dir, patch, opts);
    },
    applyRemoteActions: async (dir, actions, store) => {
      calls.applied.push(...actions.map((action) => action.type));
      if (o.applyRemoteActions) return o.applyRemoteActions(dir, actions, store);
      return applyRemoteActions(dir, actions, store);
    },
  };
  return { deps, calls, state };
}

async function seedIssue(dir, patch = {}) {
  const result = await upsertIssue(dir, {
    id: '1', title: 't', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1,
    prUrl: PR_URL(42), prNumber: '42', prAttempt: 1, headSha: 'head1',
    worktree: join(dir, 'wt'), ...patch,
  });
  assert.notEqual(result?.ok, false, JSON.stringify(result));
}

function startForge({ dirs = [], forge, deps }) {
  const host = makeHost();
  const handle = initForgeWatch(host.ctx, { listDirs: () => dirs, deps });
  if (forge) host.spawn(forge);
  return { host, handle };
}

test('1 建 PR 落账 → watch 调用一次；重复 ensure 不再加 watch', async () => {
  const dir = tempDir();
  try {
    const forge = makeForge();
    const { deps } = makeDeps();
    const { handle } = startForge({ dirs: [], forge, deps });
    try {
      await upsertIssue(dir, { id: '1', title: 't', status: 'READY', executionStatus: 'READY', attempt: 1 });
      const stored = await persistPrIdentity(dir, { id: '1', attempt: 1 }, {
        url: PR_URL(42), branch: 'issue/1', prNumber: '42', prId: 'PR_1', headSha: 'head1', baseBranch: 'main',
      });
      assert.notEqual(stored?.ok, false, JSON.stringify(stored));
      assert.equal(forge.calls.watch, 1);
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'REVIEW');
      assert.equal(row.prUrl, PR_URL(42));
      await ensureForgeWatches(dir);
      await ensureForgeWatchForIssue(dir, '1');
      assert.equal(forge.calls.watch, 1);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('2 启动自动恢复：无 Forge 不抛、Forge 出现自动注册；首次 merged 落 DONE 并清理', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    const { deps, calls } = makeDeps();
    const host = makeHost();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps });
    try {
      assert.equal(inspectForgeWatch().active, false);
      await ensureForgeWatchForIssue(dir, '1');
      await ensureForgeWatchesForDirs([dir]);
      assert.equal(forge.calls.watch, 0);
      host.spawn(forge);
      await settle();
      assert.equal(forge.calls.watch, 1);
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      assert.equal(row.mergeCommit, 'abc123');
      assert.equal(row.remoteMerged, true);
      assert.equal(calls.cleanup.length, 1);
      assert.equal(forge.calls.disposed, 1);
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { dropDir(dir); }
});

test('2b 已有共享 watch 且 latest=merged：经 latest 重放落 DONE，不依赖新 poll/refresh', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    forge.latestByRef.set('acme/app#42', mergedSnap());
    const { deps, calls } = makeDeps();
    const host = makeHost();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps });
    try {
      host.spawn(forge); // watch() 不 emit、不 poll，模拟共享 Watch 已停轮询
      await settle();
      assert.equal(forge.calls.watch, 1);
      assert.equal(forge.calls.refresh, 0, 'merged seed 不再 refresh');
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      assert.equal(row.mergeCommit, 'abc123');
      assert.equal(calls.cleanup.length, 1);
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { dropDir(dir); }
});

test('2c 已有 latest=open/closed：注册后调 forge.refresh(ref) 且不传 options', async () => {
  for (const [label, snap, wantStatus] of [['open', openSnap(), 'REVIEW'], ['closed', closedSnap(), 'READY']]) {
    const dir = tempDir();
    try {
      await seedIssue(dir);
      const forge = makeForge();
      forge.latestByRef.set('acme/app#42', snap);
      const { deps } = makeDeps();
      const host = makeHost();
      const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps });
      try {
        host.spawn(forge);
        await settle();
        assert.equal(forge.calls.watch, 1, label);
        assert.equal(forge.calls.refresh, 1, label);
        assert.equal(forge.calls.refreshArgs[0].length, 1, `${label}: refresh 只传 ref`);
        assert.equal((await getIssue(dir, '1')).status, wantStatus, label);
      } finally { handle.dispose(); host.disposeAll(); }
    } finally { dropDir(dir); }
  }
});

test('3 本地单无 githubNumber：merged/closed 后 tags 保持，无 updateSnapshot', async () => {
  for (const [snap, wantStatus] of [[mergedSnap(), 'DONE'], [closedSnap(), 'READY']]) {
    const dir = tempDir();
    try {
      await seedIssue(dir, { tags: ['keep'] }); // 无 githubNumber / repoId
      const forge = makeForge();
      const { deps, calls } = makeDeps();
      const { handle } = startForge({ dirs: [dir], forge, deps });
      try {
        await settle();
        assert.equal(forge.calls.watch, 1);
        forge.emit(PR_URL(42), snap);
        await settle();
        const row = await getIssue(dir, '1');
        assert.equal(row.status, wantStatus);
        assert.deepEqual(row.tags, ['keep']);
        assert.equal(calls.applied.includes('updateSnapshot'), false);
        if (wantStatus === 'READY') {
          assert.equal(row.worktree, join(dir, 'wt'), 'closed-unmerged 不动 worktree');
          assert.equal(calls.cleanup.length, 0);
        }
      } finally { handle.dispose(); }
    } finally { dropDir(dir); }
  }
});

test('4 重复 merged 快照/重放：不重复写 DONE，清理不重复动作', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    let doneWrites = 0;
    const { deps, calls } = makeDeps({
      upsertIssue: async (dir2, patch, opts) => {
        if (patch?.status === 'DONE' && patch?.mergeCommit) doneWrites += 1;
        return upsertIssue(dir2, patch, opts);
      },
    });
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      forge.emit(PR_URL(42), mergedSnap());
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      await ensureForgeWatchForIssue(dir, '1');
      await settle();
      assert.equal((await getIssue(dir, '1')).status, 'DONE');
      assert.equal(doneWrites, 1);
      assert.equal(calls.cleanup.length, 1);
      assert.equal(forge.calls.watch, 1);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('5 合并详情读失败/缺 mergeCommit：不写 DONE，refresh 成功后落 DONE', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    let mode = 'fail';
    const forge = makeForge();
    const { deps, calls } = makeDeps({
      fetchPrByNumber: async () => {
        if (mode === 'fail') return { ok: false, code: 'PR_UNAVAILABLE' };
        if (mode === 'nooid') return { ok: true, pr: { number: 42, state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: '' } } };
        return { ok: true, pr: { number: 42, state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: 'deadbeef' } } };
      },
    });
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      let row = await getIssue(dir, '1');
      assert.equal(row.status, 'REVIEW');
      assert.equal(row.mergeCommit, undefined);
      assert.ok(calls.warnings.some((w) => w.type === 'forge-watch' && w.code === 'PR_UNAVAILABLE'));
      assert.equal(inspectForgeWatch().entries[0].failed, true);
      assert.equal(calls.cleanup.length, 0);

      mode = 'nooid';
      await ensureForgeWatchForIssue(dir, '1');
      await settle();
      row = await getIssue(dir, '1');
      assert.equal(row.status, 'REVIEW');
      assert.ok(calls.warnings.some((w) => w.code === 'NO_MERGE_COMMIT'));
      assert.ok(forge.calls.refresh >= 1);

      mode = 'ok';
      await ensureForgeWatchForIssue(dir, '1');
      await settle();
      row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      assert.equal(row.mergeCommit, 'deadbeef');
      assert.equal(calls.cleanup.length, 1);
      assert.equal(forge.calls.watch, 1);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('6 upsert 抛错：Entry failed 且保留 latestSnapshot；ensure 重放收敛且 watch 不增加', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    let throwOnce = true;
    const forge = makeForge();
    const { deps, calls } = makeDeps({
      upsertIssue: async (dir2, patch, opts) => {
        if (throwOnce && patch?.status === 'DONE') { throwOnce = false; throw new Error('boom'); }
        return upsertIssue(dir2, patch, opts);
      },
    });
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      let entry = inspectForgeWatch().entries[0];
      assert.equal((await getIssue(dir, '1')).status, 'REVIEW');
      assert.equal(entry.failed, true);
      assert.equal(entry.latestSnapshot?.state, 'merged');
      assert.equal(forge.calls.watch, 1);

      await ensureForgeWatchForIssue(dir, '1');
      await settle();
      assert.equal((await getIssue(dir, '1')).status, 'DONE');
      assert.equal(calls.cleanup.length, 1);
      assert.equal(forge.calls.watch, 1, '重放不新增 watch');
      assert.ok(forge.calls.refresh >= 1, '重试补 refresh');
      entry = inspectForgeWatch().entries[0];
      assert.equal(entry, undefined);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('7 closed 未合并 → READY 保留 worktree；closed→open 状态不变', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    const { deps, calls } = makeDeps();
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      forge.emit(PR_URL(42), closedSnap());
      await settle();
      let row = await getIssue(dir, '1');
      assert.equal(row.status, 'READY');
      assert.equal(row.worktree, join(dir, 'wt'));
      assert.equal(calls.cleanup.length, 0);

      forge.emit(PR_URL(42), openSnap());
      await settle();
      row = await getIssue(dir, '1');
      assert.equal(row.status, 'READY', 'PR reopen 不自动回翻');
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('8 issue 重开后旧 PR 的 merged 快照不写 DONE，旧 watcher 被 dispose', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    const { deps, calls } = makeDeps();
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      await upsertIssue(dir, { id: '1', attempt: 2, status: 'READY', executionStatus: 'READY' }, { reopen: true, source: 'remote' });
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'READY');
      assert.equal(row.mergeCommit, undefined);
      assert.equal(forge.calls.disposed, 1);
      assert.equal(calls.cleanup.length, 0);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('9 清理失败保留 worktree；下一次 ensureForgeWatches 重试清空', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    const { deps, calls, state } = makeDeps();
    state.cleanupFail = true;
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      const beforeAttempts = calls.cleanupAttempts.length;
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      let row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      assert.equal(row.worktree, join(dir, 'wt'));
      assert.equal(calls.cleanupAttempts.length, beforeAttempts + 1);
      assert.equal(calls.cleanup.length, 0);

      state.cleanupFail = false;
      await ensureForgeWatches(dir);
      await settle();
      row = await getIssue(dir, '1');
      assert.equal(row.worktree, '');
      assert.ok(calls.cleanup.length >= 1);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('10 Forge 热启用/禁用：generation 重建、旧 watcher 释放、旧代迟到回调丢弃', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const host = makeHost();
    const { deps } = makeDeps();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir], deps });
    try {
      const forgeA = makeForge();
      host.spawn(forgeA);
      await settle();
      assert.equal(forgeA.calls.watch, 1);
      const oldRec = forgeA.lastRec(PR_URL(42));

      host.injections[0].disposeChild(); // Forge 禁用
      assert.equal(forgeA.calls.disposed, 1);
      assert.equal(inspectForgeWatch().active, false);
      assert.equal(inspectForgeWatch().entries.length, 0);

      const forgeB = makeForge();
      host.spawn(forgeB); // 重新启用 / 换实例
      await settle();
      assert.equal(forgeB.calls.watch, 1);

      // forgeA 迟到回调：对象身份/gen 已变，必须丢弃
      oldRec.listener({ key: oldRec.key, fetchedAt: 't', snapshot: mergedSnap() });
      await settle();
      assert.equal((await getIssue(dir, '1')).status, 'REVIEW');
      assert.equal(forgeB.calls.watch, 1);

      forgeB.emit(PR_URL(42), mergedSnap());
      await settle();
      assert.equal((await getIssue(dir, '1')).status, 'DONE');
      assert.equal(forgeB.calls.disposed, 1);
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { dropDir(dir); }
});

test('11 无 Forge：init/ensure/建 PR 钩子均不抛，persistPrIdentity 结果照常', async () => {
  const dir = tempDir();
  try {
    await upsertIssue(dir, { id: '1', title: 't', status: 'READY', executionStatus: 'READY', attempt: 1 });
    const host = makeHost();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dir] }); // 从不 spawn
    try {
      await assert.doesNotReject(() => ensureForgeWatchForIssue(dir, '1'));
      await assert.doesNotReject(() => ensureForgeWatches(dir));
      await assert.doesNotReject(() => ensureForgeWatchesForDirs([dir]));
      const stored = await persistPrIdentity(dir, { id: '1', attempt: 1 }, {
        url: PR_URL(42), branch: 'issue/1', prNumber: '42', prId: 'PR_1', headSha: 'head1', baseBranch: 'main',
      });
      assert.notEqual(stored?.ok, false);
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'REVIEW');
      assert.equal(row.prUrl, PR_URL(42));
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { dropDir(dir); }
});

test('12 failure 更新不写台账，同 code 连续告警去重', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    const { deps, calls } = makeDeps();
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      const before = calls.upsert.length;
      forge.emitFailure(PR_URL(42), 'rate-limited');
      await settle();
      forge.emitFailure(PR_URL(42), 'rate-limited');
      await settle();
      forge.emitFailure(PR_URL(42), 'unavailable');
      await settle();
      assert.equal(calls.upsert.length, before, 'failure 不写台账');
      assert.equal((await getIssue(dir, '1')).status, 'REVIEW');
      const codes = calls.warnings.filter((w) => w.type === 'forge-watch').map((w) => w.code);
      assert.deepEqual(codes, ['rate-limited', 'unavailable']);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

function makeGitHubFetch({ labels = ['status:review'], number = 12, remoteIssue = null } = {}) {
  let current = labels.map((name) => ({ name }));
  const calls = [];
  const res = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fetch = async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const u = String(url);
    const headers = init.headers ?? {};
    const auth = headers.Authorization ?? headers.authorization ?? '';
    calls.push({ method, url: u, auth, body: init.body ? JSON.parse(init.body) : undefined });
    if (u.includes('/issues?')) return res(200, remoteIssue ? [remoteIssue] : []);
    if (method === 'GET' && /\/issues\/\d+$/.test(u)) {
      if (!auth) return res(401, {});
      return res(200, { number, labels: current });
    }
    if (method === 'POST' && u.endsWith('/labels')) {
      if (!auth) return res(401, {});
      for (const name of init.body ? JSON.parse(init.body).labels ?? [] : []) {
        if (!current.some((x) => x.name === name)) current.push({ name });
      }
      return res(200, current);
    }
    if (method === 'DELETE' && u.includes('/labels/')) {
      if (!auth) return res(401, {});
      const name = decodeURIComponent(u.split('/labels/')[1]);
      current = current.filter((x) => x.name !== name);
      return res(200, {});
    }
    return res(200, {});
  };
  return { fetch, calls, current: () => current };
}

test('13 状态标签接线：有 token 写 status:done；无 token 记 pending 并由 runGithubSync 收敛；本地单跳过', async () => {
  // 13a 有 workspace token → 共享 syncWatcherStatusLabels 写 status:done
  let dir = tempDir();
  try {
    await seedIssue(dir, {
      source: 'github', repoId: 101, githubNumber: '12', remoteIssueId: 'I_12',
      remoteState: { state: 'open', stateReason: null, updatedAt: 't1' },
      remoteSnapshot: { title: 't', body: 'b', labels: ['status:review'] },
    });
    const gh = makeGitHubFetch({ labels: ['status:review'] });
    overrideGithubFetch(gh.fetch);
    const forge = makeForge();
    const { deps, calls } = makeDeps({ token: 'ws-token', syncWatcherStatusLabels });
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      assert.ok(calls.labelSync.length >= 1);
      const post = gh.calls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/12/labels'));
      assert.ok(post, `应 POST 标签：${JSON.stringify(gh.calls)}`);
      assert.deepEqual(post.body.labels, ['status:done']);
      assert.match(String(post.auth), /ws-token/);
    } finally { handle.dispose(); overrideGithubFetch(null); }
  } finally { dropDir(dir); }

  // 13b 无 token → statusLabelPending + warning；随后 runGithubSync（带会话 token）收敛
  dir = tempDir();
  try {
    await seedIssue(dir, {
      source: 'github', repoId: 101, githubNumber: '12', remoteIssueId: 'I_12',
      remoteState: { state: 'open', stateReason: null, updatedAt: 't1' },
      remoteSnapshot: { title: 't', body: 'b', labels: ['status:review'] },
    });
    const remoteIssue = {
      number: 12, node_id: 'I_12', state: 'open', state_reason: null, title: 't', body: 'b',
      labels: [{ name: 'status:review' }], updated_at: 't2',
    };
    const gh = makeGitHubFetch({ labels: ['status:review'], remoteIssue });
    overrideGithubFetch(gh.fetch);
    const forge = makeForge();
    const { deps, calls } = makeDeps({ token: '', syncWatcherStatusLabels });
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      let row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      assert.equal(row.statusLabelPending, 'DONE');
      assert.ok(calls.warnings.some((w) => w.type === 'status-label-sync'));
    } finally { handle.dispose(); }

    await bindRepository(dir, { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' });
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'github-token'), 'sess-token', 'utf8');
    const prMerged = {
      number: 42, state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z',
      mergeCommit: { oid: 'abc123' }, files: [], statusCheckRollup: [],
    };
    const githubRunCommand = async (command) => {
      if (command[0] === 'gh' && command[1] === 'pr' && command[2] === 'view') return { code: 0, stdout: JSON.stringify(prMerged), stderr: '' };
      return { code: 1, stdout: '', stderr: `unexpected ${command.join(' ')}` };
    };
    const sync = await runGithubSync(dir, null, { repo: 'acme/app' }, {
      ghCache: new Map(), issueStore: { loadIssues, getIssue, upsertIssue }, githubRunCommand, ensureConcerto: async () => {},
    });
    assert.equal(sync.ok, true, JSON.stringify(sync));
    let row = await getIssue(dir, '1');
    assert.equal(String(row.statusLabelPending ?? ''), '');
    const post = gh.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/issues/12/labels')).find((c) => c.body?.labels?.[0] === 'status:done');
    assert.ok(post, `runGithubSync 应收敛 status:done：${JSON.stringify(gh.calls)}`);
    assert.match(String(post.auth), /sess-token/);
  } finally { overrideGithubFetch(null); dropDir(dir); }

  // 13c 无 githubNumber 本地单跳过标签同步且无报错（不触发 fetch）
  dir = tempDir();
  try {
    await seedIssue(dir, { tags: ['keep'] });
    overrideGithubFetch(async () => { throw new Error('本地单不应触发标签接口'); });
    const forge = makeForge();
    const { deps } = makeDeps({ token: 'ws-token', syncWatcherStatusLabels });
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      assert.deepEqual(row.tags, ['keep']);
    } finally { handle.dispose(); }
  } finally { overrideGithubFetch(null); dropDir(dir); }
});

test('14 两工作区同号单各自 watch 互不覆盖；dispose 后残留 watch 与定时器为 0', async () => {
  const dirA = tempDir();
  const dirB = tempDir();
  try {
    await seedIssue(dirA, { prUrl: PR_URL(42), prNumber: '42' });
    await seedIssue(dirB, { prUrl: PR_URL(43), prNumber: '43' });
    const forge = makeForge();
    const { deps } = makeDeps({
      fetchPrByNumber: async (repo, number) => (String(number) === '43'
        ? { ok: false, code: 'PR_UNAVAILABLE' }
        : { ok: true, pr: { number: 42, state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: 'abc123' } } }),
    });
    const host = makeHost();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [dirA, dirB], deps });
    try {
      host.spawn(forge);
      await settle();
      assert.equal(forge.calls.watch, 2);
      let info = inspectForgeWatch();
      assert.equal(info.entries.length, 2);
      assert.notEqual(info.entries[0].key, info.entries[1].key);

      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      assert.equal((await getIssue(dirA, '1')).status, 'DONE');
      assert.equal((await getIssue(dirB, '1')).status, 'REVIEW');

      forge.emit(PR_URL(43), mergedSnap(43));
      await settle();
      info = inspectForgeWatch();
      assert.equal(info.entries.length, 1, 'B 失败待重试仍在册');
      assert.equal(info.entries[0].failed, true);
      assert.equal(info.timers, 1, '退避定时器已排');
    } finally { handle.dispose(); host.disposeAll(); }
    const after = inspectForgeWatch();
    assert.equal(after.active, false);
    assert.equal(after.entries.length, 0);
    assert.equal(after.timers, 0);
    assert.equal(forge.calls.disposed, 2);
  } finally { dropDir(dirA); dropDir(dirB); }
});

test('15 并发 ensure 去重只注册一次 watch；被替换 Entry 的迟到回调丢弃', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    const { deps } = makeDeps({
      getIssue: async (d, id) => { await new Promise((r) => setTimeout(r, 20)); return getIssue(d, id); },
    });
    const host = makeHost();
    const handle = initForgeWatch(host.ctx, { listDirs: () => [], deps });
    try {
      host.spawn(forge);
      await settle(20);
      assert.equal(forge.calls.watch, 0);

      await Promise.all([
        ensureForgeWatchForIssue(dir, '1'),
        ensureForgeWatchForIssue(dir, '1'),
        ensureForgeWatchForIssue(dir, '1'),
      ]);
      assert.equal(forge.calls.watch, 1);
      assert.equal(inspectForgeWatch().entries.length, 1);

      await Promise.all([ensureForgeWatchesForDirs([dir]), ensureForgeWatchesForDirs([dir])]);
      assert.equal(forge.calls.watch, 1, '并发 ensureForgeWatchesForDirs 不重复注册');

      const oldListener = forge.lastRec(PR_URL(42)).listener;
      await upsertIssue(dir, { id: '1', prUrl: PR_URL(44), prNumber: '44' });
      await ensureForgeWatchForIssue(dir, '1');
      assert.equal(forge.calls.watch, 2, '换 PR 后旧 watcher 释放、新 ref 注册');
      assert.equal(forge.calls.disposed, 1);

      oldListener({ key: 'acme/app#42', fetchedAt: 't', snapshot: mergedSnap(42) });
      await settle();
      assert.equal((await getIssue(dir, '1')).status, 'REVIEW', '旧 Entry 回调被身份校验丢弃');
    } finally { handle.dispose(); host.disposeAll(); }
  } finally { dropDir(dir); }
});

test('16 applyRemoteActions.rejected 守卫拒绝不算成功：不清理不写标签不释放；重放成功才落 DONE', async () => {
  // 16a merged 被拒（upsert 返回 ok:false）
  let dir = tempDir();
  try {
    await seedIssue(dir);
    let rejectOnce = true;
    const forge = makeForge();
    const { deps, calls } = makeDeps({
      upsertIssue: async (d, patch, opts) => {
        if (rejectOnce && patch?.status === 'DONE' && patch?.mergeCommit) {
          rejectOnce = false;
          return { ok: false, code: 'ISSUE_ALREADY_CLOSED' };
        }
        return upsertIssue(d, patch, opts);
      },
    });
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      assert.equal((await getIssue(dir, '1')).status, 'REVIEW');
      assert.equal(calls.cleanup.length, 0, '被拒不清理');
      assert.equal(calls.labelSync.length, 0, '被拒不回写标签');
      assert.equal(forge.calls.disposed, 0, '被拒不释放 watcher');
      const info = inspectForgeWatch();
      assert.equal(info.entries[0].failed, true);
      assert.equal(info.entries[0].hasWatch, true);
      assert.ok(calls.warnings.some((w) => w.type === 'forge-watch' && w.code === 'ISSUE_ALREADY_CLOSED'));

      await ensureForgeWatchForIssue(dir, '1');
      await settle();
      assert.equal((await getIssue(dir, '1')).status, 'DONE');
      assert.equal(calls.cleanup.length, 1);
      assert.equal(forge.calls.disposed, 1);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }

  // 16b closed 打到已落地单（DONE + mergeCommit）→ 真守卫拒 ISSUE_ALREADY_CLOSED，不释放 watcher
  dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    const { deps, calls } = makeDeps();
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      await upsertIssue(dir, { id: '1', status: 'DONE', mergeCommit: 'deadbeef' });
      forge.emit(PR_URL(42), closedSnap());
      await settle();
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      const info = inspectForgeWatch();
      assert.equal(info.entries.length, 1);
      assert.equal(info.entries[0].failed, true);
      assert.equal(info.entries[0].hasWatch, true);
      assert.equal(forge.calls.disposed, 0);
      assert.ok(calls.warnings.some((w) => w.code === 'ISSUE_ALREADY_CLOSED'));
      assert.equal(calls.cleanup.length, 0);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }

  // 16c RUNNING 单的 closed 快照走 source:'remote' 豁免 → 正常 READY
  dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    const { deps, calls } = makeDeps();
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      await upsertIssue(dir, { id: '1', status: 'RUNNING', executionStatus: 'RUNNING' });
      forge.emit(PR_URL(42), closedSnap());
      await settle();
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'READY');
      assert.equal(row.worktree, join(dir, 'wt'));
      assert.equal(calls.cleanup.length, 0);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('17 启动扫描只认 REVIEW+prUrl（不要求 prNumber），不扫 READY', async () => {
  const dir = tempDir();
  try {
    await upsertIssue(dir, {
      id: '1', title: 'x', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1, prUrl: PR_URL(42),
    });
    await upsertIssue(dir, {
      id: '2', title: 'r', status: 'READY', executionStatus: 'READY', attempt: 1,
      prUrl: PR_URL(43), prNumber: '43', prAttempt: 1,
    });
    const forge = makeForge();
    const { deps } = makeDeps();
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      assert.equal(forge.calls.watch, 1);
      const info = inspectForgeWatch();
      assert.equal(info.entries.length, 1);
      assert.equal(info.entries[0].id, '1');
      assert.ok(info.entries[0].key.endsWith('::1'));
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('18 无 prNumber（prUrl 建单）merged 收敛：取号回退 parsed/entry/ref.number', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir, { prNumber: undefined });
    assert.equal((await getIssue(dir, '1')).prNumber, undefined);
    const forge = makeForge();
    const { deps, calls } = makeDeps();
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      assert.equal(forge.calls.watch, 1);
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      assert.equal(row.mergeCommit, 'abc123');
      assert.equal(row.remoteMerged, true);
      assert.deepEqual(calls.fetch, [{ repo: 'acme/app', number: '42' }]);
      assert.equal(calls.cleanup.length, 1);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('19 forge.watch 抛错后 ensure 重新注册 watch 并恢复收敛', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    forge.failWatchTimes = 1;
    const { deps } = makeDeps();
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      assert.equal(forge.calls.watch, 1);
      let info = inspectForgeWatch();
      assert.equal(info.entries.length, 1);
      assert.equal(info.entries[0].failed, true);
      assert.equal(info.entries[0].hasWatch, false);
      await ensureForgeWatchForIssue(dir, '1');
      await settle();
      assert.equal(forge.calls.watch, 2);
      info = inspectForgeWatch();
      assert.equal(info.entries.length, 1);
      assert.equal(info.entries[0].hasWatch, true);
      assert.equal(forge.watches.get('acme/app#42')?.length, 1);
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      assert.equal(row.mergeCommit, 'abc123');
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('20 getIssue 瞬时抛错保留 watcher 并置 failed，下一次快照重放收敛', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    const { deps } = makeDeps();
    const realGet = deps.getIssue;
    let failOnce = false;
    deps.getIssue = async (d, id) => {
      if (failOnce) { failOnce = false; throw Object.assign(new Error('transient'), { code: 'EBUSY' }); }
      return realGet(d, id);
    };
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      failOnce = true;
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      let info = inspectForgeWatch();
      assert.equal(info.entries.length, 1, '瞬时读失败不得 dispose watcher');
      assert.equal(info.entries[0].failed, true);
      assert.equal((await getIssue(dir, '1')).status, 'REVIEW');
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      const row = await getIssue(dir, '1');
      assert.equal(row.status, 'DONE');
      assert.equal(row.mergeCommit, 'abc123');
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('21 跨 await 重开竞态：详情读挂起期间 attempt 升为 2/READY，陈旧 merged 写被锁内拒绝、不落标签不清理', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    let releaseFetch;
    let fetchStarted;
    const started = new Promise((resolve) => { fetchStarted = resolve; });
    const gate = new Promise((resolve) => { releaseFetch = resolve; });
    const { deps, calls } = makeDeps({
      fetchPrByNumber: async (repo, number) => {
        fetchStarted();
        await gate;
        return { ok: true, pr: { number: Number(number), state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: 'abc123' } } };
      },
    });
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      const cleanupBefore = calls.cleanupAttempts.length;
      forge.emit(PR_URL(42), mergedSnap());
      await started;
      // 详情读挂起期间：远端重开落新 attempt（attempt=2/READY/open，prAttempt 仍指旧 PR）
      const reopened = await upsertIssue(dir, {
        id: '1', status: 'READY', executionStatus: 'READY', attempt: 2, prAttempt: 1,
        remoteState: { state: 'open', stateReason: null, updatedAt: 't2' }, remoteReopenAt: '2026-01-02T02:00:00Z',
      }, { source: 'remote', reopen: true });
      assert.notEqual(reopened?.ok, false, JSON.stringify(reopened));
      releaseFetch();
      await settle();

      const after = await getIssue(dir, '1');
      assert.equal(after.status, 'READY', '旧 attempt 的 merged 不得覆盖新 attempt');
      assert.equal(after.attempt, 2);
      assert.equal(after.prAttempt, 1);
      assert.equal(after.mergeCommit, undefined);
      assert.notEqual(after.remoteMerged, true);
      assert.equal(after.remoteState?.state, 'open');
      assert.equal(calls.cleanupAttempts.length, cleanupBefore, '陈旧 merged 不触发清理');
      assert.equal(calls.labelSync.length, 0, '陈旧 merged 不回写标签');
      assert.ok(calls.warnings.some((w) => w.type === 'forge-watch' && w.code === 'STALE_REMOTE_WRITE'), '拒绝码留痕');

      // 直接拿陈旧 expected 再写一次：锁内条件校验仍拒、不落盘
      const stale = await applyRemoteActions(dir, [{
        type: 'setStatus', id: '1', status: 'DONE', mergeCommit: 'stale999', mergedAt: 't', remoteMerged: true,
        expected: { attempt: 1, prAttempt: 1, prNumber: '42', prUrl: PR_URL(42) },
      }]);
      assert.equal(stale.rejected[0]?.code, 'STALE_REMOTE_WRITE');
      const still = await getIssue(dir, '1');
      assert.equal(still.status, 'READY');
      assert.equal(still.mergeCommit, undefined);
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});

test('22 身份匹配的 merged 正常收敛（expected 校验不误伤）', async () => {
  const dir = tempDir();
  try {
    await seedIssue(dir);
    const forge = makeForge();
    const { deps, calls } = makeDeps();
    const { handle } = startForge({ dirs: [dir], forge, deps });
    try {
      await settle();
      forge.emit(PR_URL(42), mergedSnap());
      await settle();
      const after = await getIssue(dir, '1');
      assert.equal(after.status, 'DONE');
      assert.equal(after.mergeCommit, 'abc123');
      assert.equal(after.remoteMerged, true);
      assert.ok(!('expected' in after), '远端动作控制字段不得落账');
      assert.ok(calls.cleanupAttempts.length >= 1, '正常 merged 仍走清理');
      assert.ok(calls.labelSync.length >= 1, '正常 merged 仍回写标签');
    } finally { handle.dispose(); }
  } finally { dropDir(dir); }
});
