// #97 行为验收：远端回写经 upsertIssue 的终态守卫，close 不伪造 DONE、reopen 清 merge 证据。
// 真 git 临时目录，真 upsertIssue 落盘。
import './helpers/coordinate-home.mjs';   // 必须是第一个 import：写 childId 要查登记，别查生产 ~/.dsh
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { upsertIssue, getIssue, deleteBareIssue } from '../lib/concerto-store.js';
import { startNew } from '../lib/concerto-dispatch-send.js';
import { runCommand } from '../lib/runner.js';
import { markChild } from '../lib/session-roles.js';
import { remoteWriteback } from '../lib/watcher.js';
import { applyRemoteActions, remoteWritebackLogPath } from '../lib/watcher-remote.js';
import { reconcile } from '../lib/remote-sync.js';
import { readFile } from 'node:fs/promises';
import { writeFile } from 'node:fs/promises';
import { touchesOfMerge } from '../lib/trace-touches.js';

async function gitRoot() {
  const dir = await mkdtemp(join(tmpdir(), 'issue97-writeback-'));
  await mkdir(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
  return dir;
}

const closeAction = (id) => ({ type: 'setStatus', id, repoId: 101, githubNumber: '12', status: 'DONE' });
const reopenAction = (id, attempt) => ({ type: 'newAttempt', id, attempt });

async function closedLocalIssue(dir, extra = {}) {
  await upsertIssue(dir, { id: '1', title: 'x', status: 'DONE', mergeCommit: 'abc123', ...extra });
}

test('远端 close（非 merged）：翻译成 closedByRemote，状态不被伪造', async () => {
  const dir = await gitRoot();
  try {
    await closedLocalIssue(dir);
    const write = remoteWriteback(closeAction('1'));
    assert.deepEqual(write.patch, { closedByRemote: true });
    const result = await upsertIssue(dir, { id: '1', ...write.patch });
    const row = await getIssue(dir, '1');
    assert.equal(row.status, 'DONE', 'close ≠ merged，仍是 DONE');
    assert.equal(row.closedByRemote, true);
    assert.equal(row.mergeCommit, 'abc123', 'merge 证据不被 close 抹掉');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('远端 reopen：READY + mergeCommit 清空 + remoteReopenAt 留痕', async () => {
  const dir = await gitRoot();
  try {
    await closedLocalIssue(dir);
    const write = remoteWriteback(reopenAction('1', 2));
    assert.equal(write.opts.reopen, true);
    assert.equal(write.opts.source, 'remote');
    const result = await upsertIssue(dir, { id: '1', ...write.patch }, write.opts);
    const row = await getIssue(dir, '1');
    assert.equal(row.status, 'READY');
    assert.equal(row.mergeCommit, undefined, '远端说回到 open，旧 merge 证据必须作废');
    assert.ok(row.remoteReopenAt, 'reopen 留痕 remoteReopenAt');
    assert.equal(row.attempt, 2);
    assert.equal(row.closedByRemote, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('远端 merged PR（remoteMerged:true）：真写 DONE，守卫放行', () => {
  const write = remoteWriteback({ type: 'setStatus', id: '1', status: 'DONE', remoteMerged: true, mergeCommit: 'sha' });
  assert.equal(write.patch.status, 'DONE');
  assert.equal(write.patch.remoteMerged, true);
  assert.equal(write.patch.closedByRemote, undefined);
});

test('本地 DONE 的单被远端回写改成非终态：守卫拒绝（ISSUE_ALREADY_CLOSED）', async () => {
  const dir = await gitRoot();
  try {
    await closedLocalIssue(dir);
    const result = await upsertIssue(dir, { id: '1', status: 'REVIEW' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ISSUE_ALREADY_CLOSED');
    assert.equal((await getIssue(dir, '1')).status, 'DONE');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('带空白的历史状态串不误判：\' done \' 与 DONE 同态放行', async () => {
  const dir = await gitRoot();
  try {
    await upsertIssue(dir, { id: '1', title: 'x', status: ' done ', mergeCommit: 'sha' });
    const result = await upsertIssue(dir, { id: '1', status: 'DONE' }); // 同态幂等写
    assert.equal(result.ok !== false, true);
    assert.equal((await getIssue(dir, '1')).status, 'DONE');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('非状态 action 透传：updateSnapshot / markMissing 走原 patch', () => {
  const snap = remoteWriteback({ type: 'updateSnapshot', repoId: 101, githubNumber: '12', remoteIssueId: 'N', remoteSnapshot: { title: 't', body: 'b', labels: ['a'] }, remoteState: { state: 'open' }, remoteStatus: 'open', remoteMissingStrikes: 0 });
  assert.equal(snap.patch.title, 't');
  assert.deepEqual(snap.patch.tags, ['a']);
  assert.deepEqual(snap.opts, {});
  const miss = remoteWriteback({ type: 'markMissing', remoteMissingStrikes: 3 }, { remoteState: { updatedAt: 'x' } });
  assert.equal(miss.patch.remoteMissingStrikes, 3);
  assert.equal(miss.patch.remoteState.availability, 'remote-missing');
  assert.equal(miss.patch.remoteState.updatedAt, 'x', '保留已有 remoteState');
});

// #228：未落地行的状态单调性。RUNNING 的语义是「有人正在写这个副本」，普通写不许把它打回 READY。
// 事故形态：并发首派里后到者那条 `upsertIssue({status:'READY'})` 覆盖掉先到者刚领到的 RUNNING
// （还返回 ok），台账就留下「READY + childId」—— reconcile 看到的是「没人在跑」，于是再派一个写者。
async function runningRow(dir, id = '5') {
  const childId = `cs-228-${id}`;
  markChild(childId, { role: 'worker', label: `issue:${id}`, issue: id, repo: dir });   // #191：写 childId 得有登记
  await upsertIssue(dir, { id, title: 'x', status: 'READY' });
  await upsertIssue(dir, { id, status: 'RUNNING', childId });
}

test('#228-1 RUNNING 被打回 READY：拒 ISSUE_STATUS_REGRESSION，台账一字不动', async () => {
  const dir = await gitRoot();
  try {
    await runningRow(dir);
    const res = await upsertIssue(dir, { id: '5', status: 'READY' });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'ISSUE_STATUS_REGRESSION');
    assert.equal(res.kept, 'RUNNING', '回执要说清拒绝时这单实际是什么状态');
    const row = await getIssue(dir, '5');
    assert.equal(row.status, 'RUNNING');
    assert.equal(row.childId, 'cs-228-5', '写者位不许被这条写顺手清掉');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('#228-2 三个出口照旧放行：reopen / force / origin:"rollback" / source:"remote"', async () => {
  const escapes = {
    reopen: { reopen: true },
    force: { force: true },
    rollback: { origin: 'rollback' },   // concerto-writer.js 的领取失败回滚走这条
    remote: { source: 'remote' },       // 远端说 PR 关掉未合入 → 重新开跑，是远端权威结论
  };
  let n = 0;
  for (const [name, opts] of Object.entries(escapes)) {
    const id = `5${n++}`;   // 会话名全局唯一：每个出口给一个新单号
    const dir = await gitRoot();
    try {
      await runningRow(dir, id);
      const res = await upsertIssue(dir, { id, status: 'READY' }, opts);
      assert.equal(res.ok !== false, true, `${name} 出口被误拦：${JSON.stringify(res)}`);
      assert.equal((await getIssue(dir, id)).status, 'READY', name);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

// #228 审校必改一：远端 PR 被关掉未合入 → 「重新开跑」这条写本来能落盘（主干如此），
// 新守卫必须靠真实生产者把 source:'remote' 传下去，不能只活在注释里。
// 反证：去掉 lib/watcher-remote.js setStatus 分支的 source:'remote' → 本用例红（applied 空、台账仍 RUNNING）。
test('#228-6 远端 PR 关掉未合入：reconcile → remoteWriteback → applyRemoteActions 真链把 RUNNING 落成 READY', async () => {
  const dir = await gitRoot();
  try {
    const local = {
      id: '9', repoId: 101, githubNumber: '12', remoteIssueId: 'I_12',
      status: 'RUNNING', executionStatus: 'RUNNING', attempt: 1,
      remoteSnapshot: { title: 'x', body: 'b', labels: [] },
      remoteState: { state: 'open', stateReason: null, updatedAt: '2026-01-02T00:00:00Z' },
      remoteStatus: 'remote-ok', remoteMissingStrikes: 0,
      prNumber: '7', prAttempt: 1,
    };
    const remote = {
      number: 12, node_id: 'I_12', state: 'open', state_reason: null,
      title: 'x', body: 'b', labels: [], updated_at: '2026-01-02T00:00:00Z',
    };
    const pr = { number: 7, state: 'CLOSED', mergedAt: null, mergeCommit: null };
    await upsertIssue(dir, local);
    const actions = reconcile(local, remote, pr);
    assert.deepEqual(actions.map((a) => a.type), ['setStatus'], JSON.stringify(actions));
    assert.equal(actions[0].status, 'READY');

    const out = await applyRemoteActions(dir, actions);
    assert.deepEqual(out.applied, ['setStatus'], `远端写被吞了：${JSON.stringify(out)}`);
    assert.deepEqual(out.rejected, []);
    assert.equal((await getIssue(dir, '9')).status, 'READY', '台账必须真变 READY（远端权威压过本地 RUNNING）');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// #258：本地 FAILED（没落地）的单遇到「PR 关掉未合入 → 重新开跑」，远端写必须带 reopen ——
// 否则终态守卫按 ISSUE_ALREADY_CLOSED 拒掉，行永远停在 FAILED。已落地的单不带（reopen 会抹掉合并证据）。
test('#258 远端重开打到本地 FAILED 单：带 reopen 放行，落 READY 且失败理由清掉', async () => {
  const dir = await gitRoot();
  try {
    const local = {
      id: '13', repoId: 101, githubNumber: '12', remoteIssueId: 'I_12',
      status: 'FAILED', executionStatus: 'FAILED', attempt: 1, closedReason: 'failed', reason: '测试没跑过',
      remoteSnapshot: { title: 'x', body: 'b', labels: [] },
      remoteState: { state: 'open', stateReason: null, updatedAt: '2026-01-02T00:00:00Z' },
      remoteStatus: 'remote-ok', remoteMissingStrikes: 0,
      prNumber: '7', prAttempt: 1,
    };
    const remote = {
      number: 12, node_id: 'I_12', state: 'open', state_reason: null,
      title: 'x', body: 'b', labels: [], updated_at: '2026-01-02T00:00:00Z',
    };
    const pr = { number: 7, state: 'CLOSED', mergedAt: null, mergeCommit: null };
    await upsertIssue(dir, local);
    const actions = reconcile(local, remote, pr);
    assert.deepEqual(actions.map((a) => a.type), ['setStatus'], JSON.stringify(actions));
    const out = await applyRemoteActions(dir, actions);
    assert.deepEqual(out.applied, ['setStatus'], `远端重开被吞了：${JSON.stringify(out)}`);
    const row = await getIssue(dir, '13');
    assert.equal(row.status, 'READY');
    assert.equal(row.closedReason, '', '重开要清掉 failed 理由，不留 READY+failed');
    // 已落地（mergeCommit 在册）的单不带 reopen：远端 open 不许抹掉本地合并证据。
    const landed = remoteWriteback({ type: 'setStatus', id: '14', status: 'READY' }, { status: 'DONE', mergeCommit: 'abc', closedReason: 'merged' });
    assert.deepEqual(landed.opts, { source: 'remote' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// #228 审校必改一（后半）：守卫拒绝时回执要有 rejected 条目，运行日志也要有一行 —— 不许静默 continue。
test('#228-7 守卫拒绝的远端写：回执带 rejected，运行日志留一行', async () => {
  const dir = await gitRoot();
  try {
    await upsertIssue(dir, { id: '10', title: 'x', status: 'DONE', mergeCommit: 'abc123' });
    const out = await applyRemoteActions(dir, [{ type: 'setStatus', id: '10', status: 'READY' }]);
    assert.deepEqual(out.applied, []);
    assert.equal(out.rejected.length, 1, JSON.stringify(out));
    assert.equal(out.rejected[0].type, 'setStatus');
    assert.equal(out.rejected[0].id, '10');
    assert.equal(out.rejected[0].code, 'ISSUE_ALREADY_CLOSED');
    assert.equal((await getIssue(dir, '10')).status, 'DONE', '拒绝就是没落写');
    const log = await readFile(remoteWritebackLogPath(), 'utf8');
    const lines = log.trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(lines.some((line) => line.id === '10' && line.code === 'ISSUE_ALREADY_CLOSED'), `运行日志没有这次拒绝：${log}`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('#228-3 deleteBareIssue 只删「本轮立起、还没人认领」的裸行', async () => {
  const dir = await gitRoot();
  try {
    await upsertIssue(dir, { id: '6', status: 'READY' });   // 真·裸行：没 title/body/tags
    await runningRow(dir, '7');
    markChild('cs-228-8', { role: 'worker', label: 'issue:8', issue: '8', repo: dir });
    await upsertIssue(dir, { id: '8', title: 'review', status: 'REVIEW', childId: 'cs-228-8' });
    assert.deepEqual(await deleteBareIssue(dir, '6'), { deleted: true, reason: 'deleted' });
    assert.equal(await getIssue(dir, '6'), undefined, '删掉后就不在台账里了（不再占待开工区）');
    assert.equal((await deleteBareIssue(dir, '7')).deleted, false, '领成 RUNNING+childId 的行是别人的现场，不删');
    assert.equal((await getIssue(dir, '7'))?.childId, 'cs-228-7');
    assert.equal((await deleteBareIssue(dir, '8')).reason, 'not-bare', '非 READY 的行不删');
    assert.equal((await deleteBareIssue(dir, '404')).reason, 'missing', '本来就没有的行返回 missing（不是错误）');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// #228 审校必改三（lead 裁决：指纹链删掉，窄窗由裸行判据自己堵）。断言放在生产调用点上：
// 走真 startNew（只 stub 执行器），两条 —— ① 首派失败后幻影行真没了；② 同一窗口里行已被写进
// title，不许当幻影删掉，回执写明没删。
// 反证：注掉 lib/concerto-store.js deleteBareIssue 的裸行判据（bare 恒 true）→ ② 红；
// 让裸行判据不看 title/body/tags → ② 也红；把 dropPhantomRow 的 rowCreated 条件去掉 → ① 会删别人的行（#228-4 红）。
async function dispatchFailed(dir, issueId, ex) {
  return startNew({
    issueId, wantRole: 'worker', outgoing: '干活', promptPrefix: '', promptAnchor: '',
    ex, signal: undefined, route: null, dir, issues: [], ledgerRow: null,
    runCommand, maxGroups: 3, capsWarnings: [], makeWorkspace: async () => ({ ok: true, worktree: dir }),
    knowledgeFor: () => '', getInjection: async () => ({ text: '', ids: [] }), noteUsed: () => {},
  });
}

test('#228-3b 首派失败的幻影行收回走生产调用点：裸行删掉，被写进内容的行不删', async () => {
  const dir = await gitRoot();
  try {
    // ① 台账里本来没这行，startNew 自己立起 READY → 会话起不来 → 行必须一起没
    const out1 = await dispatchFailed(dir, '11', {
      kind: 'dsh', liveness: async () => 'alive',
      start: async () => { throw new Error('spawn 失败'); },
    });
    assert.equal(out1.code, 'START_FAILED', JSON.stringify(out1));
    assert.equal(await getIssue(dir, '11'), undefined, '首派失败后幻影行必须删掉');
    assert.match(String(out1.reason ?? ''), /READY 行已删除/);

    // ② 同一窗口里别人把 title 写进了这行 → 不是裸行，不删，回执写明
    const out2 = await dispatchFailed(dir, '12', {
      kind: 'dsh', liveness: async () => 'alive',
      start: async () => {
        await upsertIssue(dir, { id: '12', title: '同一窗口里 submit 写进来的真单' });
        throw new Error('spawn 失败');
      },
    });
    assert.equal(out2.code, 'START_FAILED', JSON.stringify(out2));
    assert.ok(await getIssue(dir, '12'), '已被写进内容的行不许被当幻影删掉');
    assert.match(String(out2.reason ?? ''), /没删（这行已被别人写进内容或领走）/, String(out2.reason));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('#317 审校：带 expected 的 setStatus 落账不带控制字段（merged / closedByRemote / 标签路径）', async () => {
  const dir = await gitRoot();
  const control = ['expected', 'fromLabel', 'labelConflict', 'labelWarning', 'type'];
  const noControl = (row, label) => { for (const key of control) assert.ok(!(key in row), `${label}：控制字段 ${key} 不得落账`); };
  try {
    // merged 路径：expected 进 upsert opts 做身份校验，但不得进 patch 落账
    await upsertIssue(dir, {
      id: '1', title: 'x', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1,
      prNumber: '42', prUrl: 'https://github.com/acme/app/pull/42', prAttempt: 1, tags: ['keep'],
    });
    const expected = { attempt: 1, prAttempt: 1, prNumber: '42', prUrl: 'https://github.com/acme/app/pull/42' };
    const merged = await applyRemoteActions(dir, [{
      type: 'setStatus', id: '1', status: 'DONE', mergeCommit: 'abc123', mergedAt: 't', remoteMerged: true, expected,
    }]);
    assert.equal(merged.rejected.length, 0, JSON.stringify(merged.rejected));
    const done = await getIssue(dir, '1');
    assert.equal(done.status, 'DONE');
    assert.equal(done.mergeCommit, 'abc123');
    assert.equal(done.remoteMerged, true);
    assert.deepEqual(done.tags, ['keep'], '既有字段不丢');
    noControl(done, 'merged');
    assert.deepEqual(remoteWriteback({ type: 'setStatus', id: '1', status: 'DONE', mergeCommit: 'abc123', remoteMerged: true, expected }).patch,
      { status: 'DONE', executionStatus: 'DONE', mergeCommit: 'abc123', remoteMerged: true }, 'remoteWriteback 不把 expected 展开进 patch');

    // closedByRemote 路径（DONE 未带 remoteMerged）：早返回 patch 也不带控制字段
    const closed = await applyRemoteActions(dir, [{ type: 'setStatus', id: '1', status: 'DONE', expected }]);
    assert.equal(closed.rejected.length, 0);
    const closedRow = await getIssue(dir, '1');
    assert.equal(closedRow.closedByRemote, true);
    noControl(closedRow, 'closedByRemote');

    // 标签状态路径（fromLabel）：控制字段从 action 上被消费，不进 patch
    await upsertIssue(dir, { id: '2', title: 'y', status: 'REVIEW', executionStatus: 'REVIEW', attempt: 1 });
    const labeled = await applyRemoteActions(dir, [{
      type: 'setStatus', id: '2', status: 'READY', fromLabel: true, labelConflict: true, labelWarning: 'w',
      expected: { attempt: 1 },
    }]);
    assert.equal(labeled.rejected.length, 0, JSON.stringify(labeled.rejected));
    const labeledRow = await getIssue(dir, '2');
    assert.equal(labeledRow.status, 'READY');
    noControl(labeledRow, 'fromLabel');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// #458：PR 模式（远端 merged 事件 → 转 DONE）不经过 landMerge，所以 #456 的 touches 对主用路径
// 0 覆盖（实测 150 个 DONE 单 0 个有留痕），TOUCHES_MISSING 还会把它们全量误报。这里用真 git 仓的
// 真合并 sha 验收：留痕必须与 mergeCommit 同一笔 upsert。
async function mergedRepo() {
  const dir = await gitRoot();
  const git = (...args) => execFileSync('git', args, { cwd: dir }).toString().trim();
  const put = async (rel, text) => {
    await mkdir(join(dir, ...rel.split('/').slice(0, -1)), { recursive: true });
    await writeFile(join(dir, rel), text, 'utf8');
  };
  await put('lib/a.js', 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', '--abbrev-ref', 'HEAD');
  git('checkout', '-qb', 'topic');
  await put('lib/topic.js', "import { a } from './a.js';\nexport const topic = a;\n");
  git('add', '.');
  git('commit', '-qm', 'topic');
  git('checkout', '-q', base);
  git('merge', '--no-ff', '-qm', 'merge topic', 'topic');
  return { dir, sha: git('rev-parse', 'HEAD') };
}

const mergedAction = (id, sha) => ({ type: 'setStatus', id, status: 'DONE', remoteMerged: true, mergeCommit: sha });

/** 包一层 upsertIssue：记下每次写的 patch（同一个 id 写了几笔就是几笔）。 */
function spyingStore(calls, extra = {}) {
  return {
    getIssue,
    upsertIssue: async (dir, patch, opts) => {
      calls.push({ id: String(patch.id), patch });
      return upsertIssue(dir, patch, opts);
    },
    ...extra,
  };
}

test('#458-1 PR 模式转 DONE：touches 与 mergeCommit 同一笔 upsert，不留中间态', async () => {
  const { dir, sha } = await mergedRepo();
  try {
    await upsertIssue(dir, { id: '20', title: 'x', status: 'REVIEW', executionStatus: 'REVIEW', prNumber: '7', prAttempt: 1 });
    const calls = [];
    const out = await applyRemoteActions(dir, [mergedAction('20', sha)], spyingStore(calls));
    assert.deepEqual(out.applied, ['setStatus'], JSON.stringify(out));
    assert.deepEqual(out.warnings, [], `算得出留痕就不该告警：${JSON.stringify(out.warnings)}`);
    assert.equal(calls.filter((c) => c.id === '20').length, 1,
      `DONE 与 touches 必须同一笔：第二笔写就是「已 DONE、无留痕」的中间态 —— ${JSON.stringify(calls.map((c) => Object.keys(c.patch)))}`);
    const written = calls[0].patch;
    assert.equal(written.mergeCommit, sha, '同一笔里要带 mergeCommit');
    assert.ok(written.touches, `同一笔里还要有 touches：${JSON.stringify(written)}`);
    assert.equal(written.touches.schema, 'touches@1');
    assert.equal(written.touches.commit, sha);
    assert.deepEqual(written.touches.modules, ['lib/topic.js'], 'modules 只收这次 diff 里 lib/ 下的路径');
    assert.equal(written.touches.by.via, 'remote', 'PR 模式与本机合并（code_merge）在 by 上要分得开');

    const row = await getIssue(dir, '20');
    assert.equal(row.status, 'DONE');
    assert.equal(row.touches.commit, sha);
    assert.equal(row.touchesWriteFailedAt, undefined, '算得出来就不该记失败');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('#458-2 算不出留痕：照写 DONE，但记下原因并告警（不许无声）', async () => {
  const { dir, sha } = await mergedRepo();
  try {
    await upsertIssue(dir, { id: '21', title: 'x', status: 'REVIEW', executionStatus: 'REVIEW', prNumber: '7', prAttempt: 1 });
    const calls = [];
    const out = await applyRemoteActions(dir, [mergedAction('21', sha)], spyingStore(calls, {
      touchesOfMerge: () => { throw new Error('graph 建不起来'); },
    }));
    assert.deepEqual(out.applied, ['setStatus'], `留痕算不出来不能挡住 DONE：${JSON.stringify(out)}`);
    const written = calls[0].patch;
    assert.equal(written.status, 'DONE');
    assert.equal(written.touches, undefined, '算不出来就整棵不写 —— 假留痕比没有更坏');
    assert.ok(written.touchesWriteFailedAt, '要记下缺留痕的时间，否则 touchesWarning 把它当漏写');
    assert.equal(written.touchesWriteFailedReason, 'trace-error');
    assert.deepEqual(out.warnings.map((w) => [w.type, w.id, w.reason]), [['touches-missing', '21', 'trace-error: graph 建不起来']],
      JSON.stringify(out.warnings));
    const row = await getIssue(dir, '21');
    assert.equal(row.status, 'DONE');
    assert.equal(row.touches, undefined);
    assert.ok(row.touchesWriteFailedAt);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('#458-3 重放同一个 merged 事件：touches.commit 不变，不重算', async () => {
  const { dir, sha } = await mergedRepo();
  try {
    await upsertIssue(dir, { id: '22', title: 'x', status: 'REVIEW', executionStatus: 'REVIEW', prNumber: '7', prAttempt: 1 });
    let computed = 0;
    const calls = [];
    const store = spyingStore(calls, {
      touchesOfMerge: (opts) => { computed += 1; return touchesOfMerge(opts); },
    });
    await applyRemoteActions(dir, [mergedAction('22', sha)], store);
    const first = (await getIssue(dir, '22')).touches;
    assert.equal(computed, 1);
    await applyRemoteActions(dir, [mergedAction('22', sha)], store);
    const second = (await getIssue(dir, '22')).touches;
    assert.equal(computed, 1, '同一个 sha 重放不重算');
    assert.deepEqual(second, first, 'touches 一个字都不变（at 也不刷新）');
    assert.equal(calls[1].patch.touches, undefined, '第二笔根本不带 touches 字段');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
