// #328：并发上限可配置 —— MAX_GROUPS 默认 2，插件配置 maxGroups 覆盖；只接受正整数，非法值回退 2。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTools } from '../lib/tools.js';
import { MAX_GROUPS, normalizeMaxGroups, dispatchIssue, prepareIssue } from '../lib/concerto-dispatch.js';
import { upsertIssue } from '../lib/concerto-store.js';
import { markChild } from '../lib/session-roles.js';
import { runCommand } from '../lib/runner.js';

const PLAN = '## 怎么做\n1. 只改 lib/x.js。';

function makeGitRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-328-${label}-`));
  const git = (...argv) => execFileSync('git', argv, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

let childSeq = 0;
function fakeExecutor() {
  return {
    adapter: 'fake',
    kind: 'dsh',
    caps: {},
    list: async () => ({}),
    isLive: () => true,
    liveness: async () => 'alive',
    start: async () => ({ childId: `fake-328-${++childSeq}` }),
    send: async () => {},
  };
}

function makeHarness(dir, config) {
  const ctx = { get: () => null };
  return createTools({
    ctx, config, workDir: () => dir, ensureConcerto: async () => {},
    resolveIssueDir: () => dir,
    makeSemanticRoute: async () => null,
    executorFor: () => fakeExecutor(),
    buildIssuePrompt: () => '干活',
    rulesForRole: () => '',
    makeMemoryFor: () => undefined,
    trackConcertoChild: () => {},
    loadSessionGithub: async () => ({ repo: '', autoMerge: false }),
  });
}

/** 造 n 个占着名额的活写者（RUNNING + childId + 标记）。 */
async function seedLiveWriters(dir, n) {
  for (let i = 1; i <= n; i += 1) {
    const id = String(32800 + i);
    const childId = `cs-328-live-${++childSeq}`;
    await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
    markChild(childId, { role: 'worker', issue: id, repo: dir, parentId: 'root-1' });
    await upsertIssue(dir, {
      id, status: 'RUNNING', childId, role: 'worker',
      sessionLog: [{ id: childId, role: 'worker', mode: 'create', at: new Date(Date.now() - 120_000).toISOString() }],
    });
  }
}

async function createTargetIssue(dir, id) {
  await upsertIssue(dir, { id, title: 't', folders: ['lib'], body: PLAN });
}

async function dispatchThroughEntry(dir, config, id) {
  const { concertoTool } = makeHarness(dir, config);
  return concertoTool.execute(
    { action: 'dispatch', id },
    { agent: { id: 'root-1', session: { header: { id: 'root-1' } } } },
  );
}

test('#328 normalizeMaxGroups：默认 2，只收正整数，0/负数/小数/字符串垃圾回退 2', () => {
  assert.equal(MAX_GROUPS, 2);
  for (const bad of [undefined, null, 0, -1, 1.5, '4', 'abc', NaN, Infinity]) {
    assert.equal(normalizeMaxGroups(bad), 2, `非法值 ${JSON.stringify(bad)} 必须回退 2`);
  }
  for (const ok of [1, 2, 4, 10]) assert.equal(normalizeMaxGroups(ok), ok);
});

test('#328 createTools 入口：config.maxGroups=4 时第 4 个活写者允许新建派单', async () => {
  const dir = makeGitRepo('allow');
  try {
    await seedLiveWriters(dir, 3);
    await createTargetIssue(dir, '32805');
    const res = await dispatchThroughEntry(dir, { maxGroups: 4 }, '32805');
    assert.notEqual(res.ok, false, `3 个活写者 + 上限 4 应放行（派成第 4 个）：${JSON.stringify(res)}`);
    assert.doesNotMatch(String(res.report ?? ''), /TOO_MANY_GROUPS/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#328 createTools 入口：config.maxGroups=4 时第 5 个活写者被拒，回执上限是 4', async () => {
  const dir = makeGitRepo('full');
  try {
    await seedLiveWriters(dir, 4);
    await createTargetIssue(dir, '32806');
    const res = await dispatchThroughEntry(dir, { maxGroups: 4 }, '32806');
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'TOO_MANY_GROUPS');
    assert.match(String(res.report ?? ''), /上限 4/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#328 createTools 入口：默认配置上限仍是 2，第 3 个活写者被拒', async () => {
  const dir = makeGitRepo('default');
  try {
    await seedLiveWriters(dir, 2);
    await createTargetIssue(dir, '32807');
    const res = await dispatchThroughEntry(dir, {}, '32807');
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'TOO_MANY_GROUPS');
    assert.match(String(res.report ?? ''), /上限 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#328 createTools 入口：非法配置（0 / 小数 / 字符串）回退 2', async () => {
  for (const bad of [0, 2.5, '10']) {
    const dir = makeGitRepo('bad');
    try {
      await seedLiveWriters(dir, 2);
      await createTargetIssue(dir, '32808');
      const res = await dispatchThroughEntry(dir, { maxGroups: bad }, '32808');
      assert.equal(res.ok, false, `${JSON.stringify(bad)} 应回退 2：${JSON.stringify(res)}`);
      assert.equal(res.code, 'TOO_MANY_GROUPS');
      assert.match(String(res.report ?? ''), /上限 2/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('#328 显式 opts.maxGroups 优先级最高：覆盖默认/配置，3 个活写者仍放行第 4 个', async () => {
  const dir = makeGitRepo('explicit');
  try {
    await seedLiveWriters(dir, 3);
    await createTargetIssue(dir, '32809');
    const issue = { id: '32809', title: 't', folders: ['lib'], body: PLAN };
    const res = await dispatchIssue({
      dir, issue, prompt: '干活', parent: { id: 'root-1' }, executor: fakeExecutor(),
      runCommand, maxGroups: 4,
    });
    assert.notEqual(res.ok, false, `显式 maxGroups=4 应放行第 4 个：${JSON.stringify(res)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
