/**
 * #174：复用三态（LIVE / DEAD / UNKNOWN）+ 墓碑 + 强制接管问责。
 *
 * 七条反证，每条都能独立红：
 *   ① 判死 → 不往老会话投消息，改开新会话并把写权换绑过来（operator=auto:dead）；
 *   ② 判活 → 复用同一条会话投递，台账不动；
 *   ③ 判不出 → 拒，理由点出缺 E1 / 缺 E2，且一个字都没投；
 *   ④ 墓碑命中 → 即使判活也拒（被接管过的会话永不复活）；
 *   ⑤ 投递后失败、回查也判不出 → REUSE_AFTER_DELIVERY，只投一次（禁自动重试）；
 *   ⑥ 投递抛错但回查 LIVE → 假失败但单据有效，台账一个字不改；
 *   ⑦ 强制接管 → operator 进台账，待合并区显示「已换绑」。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../lib/runner.js';
import { dispatchIssue, prepareIssue } from '../lib/studio-dispatch.js';
import { getIssue, upsertIssue } from '../lib/studio-store.js';
import { appendSettledTombstone, clearMarks, markChild, unmarkChild } from '../lib/session-roles.js';
import { setAction } from '../lib/tools-studio-set.js';
import { buildMergeTool } from '../lib/tools-merge.js';

const EXEC = { agent: { id: 'root-1' } };

async function makeRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-174-${label}-`));
  // gate: safe dir 由上一行 mkdtempSync 现建、双引号包裹，其余是本文件写死的字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.coordinate/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  // gate: safe dir 是 mkdtemp 现建的临时仓库绝对路径、双引号包裹，参数是写死的 git 子命令
  await runCommand(`git -C "${dir}" add -A`, { timeoutMs: 60000 });
  // gate: safe 同上：dir 是 mkdtemp 下的临时仓库路径，其余全是常量
  await runCommand(`git -C "${dir}" -c user.name=t -c user.email=t@t commit -q -m base`, { timeoutMs: 60000 });
  return dir;
}

/** 台账 + 身份标记都摆成「这单已经派过一个实现者」的样子。 */
async function seed(dir, id, childId, { status = 'RUNNING' } = {}) {
  const prepared = await prepareIssue({ dir, issue: { id, title: 't', folders: ['lib'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  await upsertIssue(dir, { id, title: 't', folders: ['lib'], status, childId, role: 'worker', worktree: prepared.worktree });
  markChild(childId, { role: 'worker', parentId: 'p-1', label: `issue:${id}`, issue: id, repo: dir });
  return prepared.worktree;
}

/** 执行器桩：liveness 决定三态（可给函数，用于「先活后判不出」这类回查场景）。 */
function fakeExec(liveness, { onSend } = {}) {
  const calls = { send: 0, start: 0, sent: [] };
  const ex = {
    kind: 'fake', adapter: 'fake', caps: { sandbox: true },
    list: async () => [],
    isLive: () => false,
    liveness: async (...args) => (typeof liveness === 'function' ? liveness(...args) : liveness),
    start: async (spec) => { calls.start += 1; return { childId: spec.childId }; },
    send: async (msg) => { calls.send += 1; calls.sent.push(String(msg?.text ?? '')); if (onSend) return onSend(msg); },
  };
  return { ex, calls };
}

function dispatch(dir, id, ex, prompt = '接着干') {
  return dispatchIssue({
    dir, issue: { id, title: 't', folders: ['lib'] }, prompt,
    parent: { id: 'p-1' }, executor: ex, runCommand, trackStudioChild: () => {},
  });
}

test('#174 判死 → 不投消息给老会话，改开新会话并换绑（operator=auto:dead）', async () => {
  const dir = await makeRepo('dead');
  try {
    const old = 'cs-174-dead-1';
    await seed(dir, '17410', old);
    const { ex, calls } = fakeExec('dead');

    const r = await dispatch(dir, '17410', ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.mode, 'rebind', JSON.stringify(r));
    assert.notEqual(r.childId, old, '判死必须换新会话，不许复用');
    assert.equal(calls.send, 0, '判死的会话一个字都不许投');

    const row = await getIssue(dir, '17410');
    assert.equal(row.childId, r.childId);
    assert.equal(row.rebind?.from, old);
    assert.equal(row.rebind?.operator, 'auto:dead', '自动路径的接管人固定写 auto:dead');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 判活 → 复用同一会话投递，台账不动', async () => {
  const dir = await makeRepo('live');
  try {
    const old = 'cs-174-live-1';
    await seed(dir, '17411', old);
    const { ex, calls } = fakeExec('alive');

    const r = await dispatch(dir, '17411', ex, '追加一条约束');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.mode, 'reuse');
    assert.equal(r.childId, old, '活着就复用同一条会话');
    assert.equal(calls.start, 0, '复用时不许另开枝杈');
    assert.equal(calls.send, 1);
    assert.match(calls.sent[0], /追加一条约束/, '任务正文真的投出去了');

    const row = await getIssue(dir, '17411');
    assert.equal(row.childId, old);
    assert.equal(row.rebind, undefined, '没换绑就没有 rebind 留痕');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 判不出死活 → 拒，理由点出缺 E1/缺 E2，一个字都没投', async () => {
  const dir = await makeRepo('unknown');
  try {
    const old = 'cs-174-unk-1';
    await seed(dir, '17412', old);
    const { ex, calls } = fakeExec('unknown');

    const r = await dispatch(dir, '17412', ex);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'CHILD_LIVENESS_UNKNOWN');
    assert.match(r.reason, /缺 E1/);
    assert.match(r.reason, /缺 E2/);
    assert.equal(calls.send, 0, '判不出不许投');
    assert.equal(calls.start, 0, '判不出也不许换绑');
    assert.equal((await getIssue(dir, '17412')).childId, old, '副本写权仍归老会话');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 墓碑命中 → 即使判活也拒（被接管过的会话永不复活）', async () => {
  const dir = await makeRepo('tomb');
  try {
    const old = 'cs-174-tomb-1';
    await seed(dir, '17413', old);
    appendSettledTombstone(old, { issue: '17413', forced: false });
    const { ex, calls } = fakeExec('alive');

    const r = await dispatch(dir, '17413', ex);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'CHILD_TOMBSTONED');
    assert.equal(calls.send, 0, '墓碑命中的会话不许再投消息');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 投递后失败且回查判不出 → REUSE_AFTER_DELIVERY，只投一次（禁自动重试）', async () => {
  const dir = await makeRepo('after');
  try {
    const old = 'cs-174-after-1';
    await seed(dir, '17414', old);
    // 第一次问（复用判定）说活，第二次问（投递后回查）说判不出。
    let asked = 0;
    const { ex, calls } = fakeExec(() => (++asked === 1 ? 'alive' : 'unknown'), {
      onSend: () => { throw new Error('pipe boom'); },
    });

    const r = await dispatch(dir, '17414', ex);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'REUSE_AFTER_DELIVERY');
    assert.match(r.reason, /不许自动重试/);
    assert.equal(calls.send, 1, '已投递的单不许再投一遍');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 投递抛错但回查 LIVE → 假失败但单据有效，台账不改', async () => {
  const dir = await makeRepo('fakefail');
  try {
    const old = 'cs-174-fakefail-1';
    await seed(dir, '17415', old, { status: 'REVIEW' });
    const { ex, calls } = fakeExec('alive', { onSend: () => { throw new Error('timeout'); } });

    const r = await dispatch(dir, '17415', ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.fakeFailure, true);
    assert.match(r.note, /假失败但单据有效/);
    assert.equal(calls.send, 1);

    const row = await getIssue(dir, '17415');
    assert.equal(row.status, 'REVIEW', '假失败不许动状态');
    assert.equal(row.childId, old);
    assert.equal(row.rebind, undefined);
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 强制接管 → operator 入台账，待合并区标记「已换绑」', async () => {
  const dir = await makeRepo('force');
  try {
    const old = 'cs-174-force-1';
    const next = 'cs-174-force-2';
    await seed(dir, '17416', old, { status: 'REVIEW' });
    const deps = {
      runCommand,
      resolveIssueDir: (d) => d,
      trackStudioChild: () => {},
      executorFor: () => ({ liveness: async () => 'alive' }),
    };
    const set = (extra) => setAction({ deps, args: { id: '17416', ...extra }, exec: EXEC, dir });

    // 未传 operator 就被拒（问责三要素缺一不可）——细节由 child-rebind 钉住，这里只验一个口子。
    const refused = await set({ childId: next, rebind: true });
    assert.equal(refused.code, 'REBIND_OPERATOR_REQUIRED', JSON.stringify(refused));

    const forced = await set({ childId: next, rebind: true, operator: 'ops-zhang' });
    assert.equal(forced.ok, undefined, JSON.stringify(forced));
    const row = await getIssue(dir, '17416');
    assert.equal(row.rebind?.operator, 'ops-zhang');

    const tool = buildMergeTool({ workDir: () => dir, runCommand });
    const list = await tool.execute({ action: 'pending' }, EXEC);
    assert.ok(list.report.includes(`已换绑（原会话 ${old}，ops-zhang）`), list.report);
  } finally {
    unmarkChild('cs-174-force-1', { issue: '17416' });
    unmarkChild('cs-174-force-2', { issue: '17416' });
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});
