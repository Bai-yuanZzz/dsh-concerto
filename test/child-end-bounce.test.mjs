import './helpers/coordinate-home.mjs';
/**
 * #153：`bounceToImplementer` 在子会话**已经建出**之后，`markChild` / `trackStudioChild`
 * 失败不得被吞成「打回失败」。判据是「会话是否已建出」这条事实，不是错误码串。
 *
 * 走真实路径：handleChildEnd 收到 reviewer 的 `VERDICT: FAIL` → bounceToImplementer →
 * dispatchIssue（注入假 executor，仅起会话不真起进程）→ 建出 childId 后记账。
 * 三档断言：登记失败仍回传 id 并 track；track 也失败 → 明说「未登记，需人工认领」；
 * 无侵入时正常打回。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue } from '../lib/studio-dispatch.js';
import { getIssue, upsertIssue } from '../lib/studio-store.js';
import { clearMarks, markChild, markOf, unmarkChild } from '../lib/session-roles.js';
import { createChildEnd } from '../lib/index-child-end.js';

async function git(cwd, args) {
  // gate: safe cwd 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码串，不接用户输入
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return r;
}

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-child-end-'));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.coordinate/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m base');
  return dir;
}

/**
 * 起一套最小环境，跑一次 reviewer FAIL 触发的 bounce。
 * @param {{taken:boolean, trackFails:boolean}} opts
 */
async function runBounce(issueId, { taken, trackFails }) {
  const dir = await makeRepo();
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  await upsertIssue(dir, { id: issueId, title: 't', status: 'REVIEW', worktree: prepared.worktree });

  clearMarks();
  const newChildId = `cs-taken-${issueId}`;
  if (taken) {
    // 把将建出的 childId 预先登记给另一张单 → bounce 里的 markChild 必抛 MARK_NAME_TAKEN
    markChild(newChildId, { role: 'worker', label: 'issue:9999', worktree: join(dir, '.coordinate', 'worktrees', 'issue-9999') });
  }
  const REVIEWER = `rev-${issueId}`;
  const parent = { id: `p-${issueId}`, session: { header: { cwd: dir } } };
  markChild(REVIEWER, { role: 'reviewer', parentId: parent.id, label: `issue:${issueId}` });

  const executor = {
    adapter: 'fake',
    caps: {},
    start: async () => ({ childId: newChildId }),
    send: async () => {},
    list: async () => [],
    isLive: () => false,
  };
  const tracked = [];
  const STUDIO_CHILDREN = new Map([[REVIEWER, { dir, issueIds: [issueId] }]]);
  const { handleChildEnd } = createChildEnd({
    ctx: {
      get: (svc) => (svc === 'agents' ? { get: (id) => (id === parent.id ? parent : null) } : undefined),
      logger: { info() {}, debug() {}, warn() {} },
    },
    config: { autoMerge: false },
    STUDIO_CHILDREN,
    trackStudioChild: (...args) => { if (trackFails) throw new Error('track boom'); tracked.push(args); },
    executorFor: () => executor,
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async () => {},
  });

  handleChildEnd({ childId: REVIEWER, lastAssistantMessage: 'VERDICT: FAIL', stopReason: 'end_turn' });

  // handleChildEnd 是旁路异步：轮询 reviewNote 直到落地
  let row;
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    row = await getIssue(dir, issueId);
    if (row?.reviewNote) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return { dir, worktree: prepared.worktree, row, tracked, newChildId };
}

function cleanup(dir) {
  clearMarks();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
}

test('#153 markChild 撞 MARK_NAME_TAKEN：回执带 childId + 登记失败，且仍 trackStudioChild', async () => {
  const { dir, row, tracked, newChildId } = await runBounce('95301', { taken: true, trackFails: false });
  try {
    assert.ok(row?.reviewNote, `应落下 reviewNote，实际：${JSON.stringify(row)}`);
    assert.match(row.reviewNote, new RegExp(newChildId), '回执必须回传已建出的 childId');
    assert.match(row.reviewNote, /登记失败/, '必须明确说是登记失败');
    assert.doesNotMatch(row.reviewNote, /打回失败/, '不许吞成「打回失败」');
    assert.equal(tracked.length, 1, 'trackStudioChild 不许被跳过');
    assert.equal(tracked[0][0], newChildId, 'track 的正是已建出的会话');
    assert.equal(row.review?.bounces, 1, '打回实际发生，计数 +1');
  } finally {
    cleanup(dir);
  }
});

test('#153 trackStudioChild 也失败：回执明说「会话 <id> 未登记，需人工认领」', async () => {
  const { dir, row, newChildId } = await runBounce('95302', { taken: false, trackFails: true });
  try {
    assert.ok(row?.reviewNote, `应落下 reviewNote，实际：${JSON.stringify(row)}`);
    assert.match(row.reviewNote, new RegExp(newChildId), '回执必须回传 childId');
    assert.match(row.reviewNote, /未登记/, '必须说未登记');
    assert.match(row.reviewNote, /人工认领/, '必须提示需人工认领');
  } finally {
    cleanup(dir);
  }
});
