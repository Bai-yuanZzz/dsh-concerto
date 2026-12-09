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
import { dispatchIssue, prepareIssue } from '../lib/studio-dispatch.js';
import { getIssue, upsertIssue } from '../lib/studio-store.js';
import { clearMarks, markChild, markOf } from '../lib/session-roles.js';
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
  writeFileSync(join(dir, '.gitignore'), '.coordinate/\n');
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
      trackStudioChild: (childId, d, issueId) => tracked.push({ childId, dir: d, issueId }),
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
    assert.equal(row.childId, r.childId, 'childId 已落台账（重派才能追回同一条会话）');
    assert.equal(row.status, 'RUNNING', '会话可能已在跑，状态不能停在 READY');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#154/#182 落账失败：结构化回执，且会话压根不起（写者位领不到就不许先起会话）', async () => {
  const dir = await makeRepo('ledger');
  const lock = join(dir, '.coordinate', 'issues.json.lock');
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
      trackStudioChild: (childId, d, issueId) => tracked.push({ childId, dir: d, issueId }),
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
      STUDIO_CHILDREN: new Map([[REVIEWER, { dir, issueIds: ['15402'] }]]),
      trackStudioChild: (childId, d, issueId) => tracked.push({ childId, dir: d, issueId }),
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

    handleChildEnd({ childId: REVIEWER, lastAssistantMessage: 'VERDICT: FAIL', stopReason: 'end_turn' });

    let row;
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) {
      row = await getIssue(dir, '15402');
      if (row?.reviewNote) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(row?.reviewNote, `应落下 reviewNote，实际：${JSON.stringify(row)}`);
    assert.match(row.reviewNote, new RegExp(asked.id), '回执必须回传已建出的 childId');
    assert.match(row.reviewNote, /START_FAILED/, '分类成 START_FAILED，而不是裸异常文案');
    assert.match(row.reviewNote, /未确认/, '会话可能已建出时不许写成「打回失败」');
    assert.doesNotMatch(row.reviewNote, /打回失败/, '不许再压成一句「打回失败」');
    assert.match(row.reviewNote, /已记入台账/, '明确告诉人：id 没丢，重派可追回');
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
