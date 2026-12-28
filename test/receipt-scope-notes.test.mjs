/**
 * #132：写域与 status 的可观测性。
 * - dispatch/submit 回执回显「本次生效的写域」；显式值被 folders 派生值顶替时必须点名。
 * - set 写 write_scope/folders 牵动 status（含幽灵新建行）时回执注明；status 没变不写。
 * 判定看 args 的键（write_scope 是否出现），不看归一化后的值 —— 归一化后分不出「没给」。
 */
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 把 marks.json 落盘目录挪到临时目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTools } from '../lib/tools.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { scopeReceiptNote, statusReceiptNote } from '../lib/concerto-receipt-notes.js';

const PLAN = '## 怎么做\n1. 先读 lib/x.js，改 y。\n2. 只改 lib/x.js 与 test/x.test.mjs。';

function makeHarness(dir, extra = {}) {
  const ctx = { get: () => null };
  return createTools({
    ctx, config: {}, workDir: () => dir, ensureConcerto: async () => {},
    resolveIssueDir: () => dir,
    makeSemanticRoute: async () => null,
    executorFor: () => undefined,
    buildIssuePrompt: () => '干活',
    rulesForRole: () => '',
    makeMemoryFor: () => undefined,
    trackConcertoChild: () => {},
    loadSessionGithub: async () => ({ repo: '', autoMerge: false }),
    ...extra,
  });
}

// 会话 id 全局递增：生产里 `mintChildId` 按单生成（`cs-<slug>-<时间>-<seq>`），
// 同一个 id 不会重复出现在两张单上；替身也用单调计数，别模拟出「一 id 两单」（#150 起会被登记闸拒）。
let childSeq = 0;

function fakeExecutor(captured) {
  return {
    adapter: 'fake',
    caps: {},
    list: async () => ({}),
    isLive: () => false,
    start: async (spec) => { captured.push(String(spec?.prompt ?? '')); return { childId: `fake-132-${++childSeq}` }; },
    send: async () => {},
  };
}

function makeGitRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-132-${label}-`));
  const git = (...argv) => execFileSync('git', argv, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return { dir, git };
}

test('#132 dispatch 显式 write_scope：回执回显生效写域，不出现派生提示', async () => {
  const { dir, git } = makeGitRepo('explicit');
  const captured = [];
  try {
    await upsertIssue(dir, { id: '13201', title: 't', folders: ['lib'], write_scope: ['lib/index.js', 'CHANGELOG.md'], body: PLAN });
    const { concertoTool } = makeHarness(dir, { executorFor: () => fakeExecutor(captured) });
    const res = await concertoTool.execute(
      { action: 'dispatch', id: '13201', write_scope: ['lib/index.js', 'CHANGELOG.md'] },
      { agent: { id: 'root-1', session: { header: { id: 'root-1' } } } },
    );
    assert.match(String(res.report ?? ''), /子会话/, `dispatch 应成功：${JSON.stringify(res)}`);
    assert.match(res.report, /写域（本次生效）：lib\/index\.js、CHANGELOG\.md/);
    assert.doesNotMatch(res.report, /派生/, '显式给过就不得说「派生」');

    // 负向验证：把判定改成看归一化值（argsHadWriteScope 恒真）就不可能区分「没给」，
    // 这里钉的是「显式路径不误报派生」——去掉显式分支的话 helper 单测会红，此处钉接线。
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#132 dispatch 只给 folders 不给 write_scope：回执点名「已按 folders 派生」', async () => {
  const { dir, git } = makeGitRepo('derived');
  const captured = [];
  try {
    await upsertIssue(dir, { id: '13202', title: 't', folders: ['lib'], body: PLAN });
    const { concertoTool } = makeHarness(dir, { executorFor: () => fakeExecutor(captured) });
    const res = await concertoTool.execute(
      { action: 'dispatch', id: '13202' }, // 不带 write_scope（键不存在）
      { agent: { id: 'root-1', session: { header: { id: 'root-1' } } } },
    );
    assert.match(String(res.report ?? ''), /子会话/, `dispatch 应成功：${JSON.stringify(res)}`);
    assert.match(res.report, /未显式给 write_scope/);
    assert.match(res.report, /派生为 lib\/\*\*/);
    assert.match(res.report, /同一个 dispatch 调用里带上 write_scope/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#132 helper：台账原有显式写域被派生值顶替时用加重措辞（接线兜底分支）', () => {
  const note = scopeReceiptNote({
    action: 'dispatch', effective: ['lib/**'], argsHadWriteScope: false, argsHadFolders: true,
    prevExplicit: ['CHANGELOG.md'],
  });
  assert.match(note, /顶替/);
  assert.match(note, /CHANGELOG\.md/);
  const inherited = scopeReceiptNote({
    action: 'dispatch', effective: ['CHANGELOG.md'], argsHadWriteScope: false, argsHadFolders: true,
    prevExplicit: ['CHANGELOG.md'],
  });
  assert.match(inherited, /沿用台账显式写域/);
  assert.doesNotMatch(inherited, /顶替/);
});

test('#132 set 写 write_scope 到不存在的 id：回执点名「新建了行」+ status=READY（幽灵行）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-132-ghost-'));
  try {
    const { concertoTool } = makeHarness(dir);
    const res = await concertoTool.execute(
      { action: 'set', id: '13299', write_scope: ['lib/x.js'] },
      { agent: { id: 'root-1', session: { header: { id: 'root-1', parentSession: null, origin: 'user' } } } },
    );
    assert.match(String(res.report ?? ''), /已更新 issue #13299/, JSON.stringify(res));
    assert.match(res.report, /新建了行/);
    assert.match(res.report, /status=READY/, '幽灵行的 status 必须在回执里现形');
    // 现场确实是新建行：write_scope 落了、无 title，status 由写入侧补默认值（#166：不再靠读侧猜）
    const row = await getIssue(dir, '13299');
    assert.deepEqual(row.write_scope, ['lib/x.js']);
    assert.equal(row.status, 'READY');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#132 set 对已有单写 write_scope：status 没变就不写重置提示（不谎报）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-132-quiet-'));
  try {
    await upsertIssue(dir, { id: '13203', title: 't', status: 'REVIEW' });
    const { concertoTool } = makeHarness(dir);
    const res = await concertoTool.execute(
      { action: 'set', id: '13203', write_scope: ['lib/x.js'] },
      { agent: { id: 'root-1', session: { header: { id: 'root-1', parentSession: null, origin: 'user' } } } },
    );
    assert.match(String(res.report ?? ''), /status=REVIEW/, JSON.stringify(res));
    assert.doesNotMatch(res.report, /重置/);
    assert.doesNotMatch(res.report, /新建了行/);
    assert.equal((await getIssue(dir, '13203')).status, 'REVIEW', 'status 原样保留');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#132 statusReceiptNote：真实牵动才产文字；显式改 status 与无变化都返回空', () => {
  assert.match(
    statusReceiptNote({ prev: { status: 'REVIEW' }, saved: { status: 'READY' }, argsHadStatus: false }),
    /status 从 REVIEW 重置为 READY/,
  );
  assert.equal(statusReceiptNote({ prev: { status: 'REVIEW' }, saved: { status: 'DONE' }, argsHadStatus: true }), '');
  assert.equal(statusReceiptNote({ prev: { status: 'REVIEW' }, saved: { status: 'REVIEW' }, argsHadStatus: false }), '');
  // 幽灵行提示不受「是否显式给了 status」影响：新建行本身就值得点名
  assert.match(statusReceiptNote({ prev: null, saved: { status: 'READY' }, argsHadStatus: true }), /新建了行/);
});
