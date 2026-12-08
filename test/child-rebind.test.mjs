// #164：同一个副本只能有一个写者。
// `set childId` 以前恒传 force，bindExisting 的 CHILD_CONFLICT 在这条路径上永远不可达 ——
// 副本被静默交给第二个会话，两个写者同时改同一批文件（#162 事故）。
// 钉住四条：老会话活 → 拒且台账/副本不动；老会话死 → 放行并记 rebind.from；
// rebind=true → 强制放行并记 rebind.forced；判不出死活 → 保守拒。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAction } from '../lib/tools-studio-set.js';
import { prepareIssue } from '../lib/studio-dispatch.js';
import { getIssue } from '../lib/studio-store.js';
import { markOf, unmarkChild } from '../lib/session-roles.js';
import { runCommand } from '../lib/runner.js';

const EXEC = { agent: { id: 'lead' } };

async function makeRepo(id) {
  const dir = await mkdtemp(join(tmpdir(), 'child-rebind-'));
  // gate: safe cmd 只取本文件写死的子命令（init -q / add . / commit -q -m base），dir 是 mkdtemp 出来的绝对路径且已加引号
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await git('add .');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
  return dir;
}

/** deps 的 executorFor：liveness 用测试给的三态（null = 拿不到执行器）。 */
function makeDeps(liveness) {
  return {
    runCommand,
    resolveIssueDir: (d) => d,
    trackStudioChild: () => {},
    executorFor: liveness === null ? () => null : () => ({ liveness: async () => liveness }),
  };
}

function set(dir, deps, id, extra = {}) {
  return setAction({ deps, args: { id, ...extra }, exec: EXEC, dir });
}

test('老会话还活着 → CHILD_CONFLICT，childId 与副本都不动', async () => {
  const dir = await makeRepo('960');
  const deps = makeDeps('alive');
  try {
    const first = await set(dir, deps, '960', { childId: 'cs-164-alive-1' });
    assert.equal(first.ok, undefined, JSON.stringify(first));
    const before = await getIssue(dir, '960');

    const conflict = await set(dir, deps, '960', { childId: 'cs-164-alive-2' });
    assert.equal(conflict.ok, false, JSON.stringify(conflict));
    assert.equal(conflict.code, 'CHILD_CONFLICT');
    assert.match(conflict.report, /cs-164-alive-1/);
    assert.match(conflict.report, /只能有一个写者/);

    const after = await getIssue(dir, '960');
    assert.equal(after.childId, 'cs-164-alive-1');
    assert.equal(after.worktree, before.worktree);
    assert.equal(after.rebind, undefined);
    assert.equal(markOf('cs-164-alive-2'), undefined);
  } finally {
    unmarkChild('cs-164-alive-1', { issue: '960' });
  }
});

test('老会话已死 → 放行，台账记 rebind.from', async () => {
  const dir = await makeRepo('961');
  try {
    const depsAlive = makeDeps('alive');
    await set(dir, depsAlive, '961', { childId: 'cs-164-dead-1' });

    const depsDead = makeDeps('dead');
    const rebind = await set(dir, depsDead, '961', { childId: 'cs-164-dead-2' });
    assert.equal(rebind.ok, undefined, JSON.stringify(rebind));
    assert.match(rebind.report, /换绑自 cs-164-dead-1/);

    const after = await getIssue(dir, '961');
    assert.equal(after.childId, 'cs-164-dead-2');
    assert.equal(after.rebind?.from, 'cs-164-dead-1');
    assert.equal(after.rebind?.to, 'cs-164-dead-2');
    assert.equal(after.rebind?.forced, undefined);
  } finally {
    unmarkChild('cs-164-dead-1', { issue: '961' });
    unmarkChild('cs-164-dead-2', { issue: '961' });
  }
});

test('rebind=true → 强制放行，留痕 rebind.forced，回执点名老会话可能仍在写', async () => {
  const dir = await makeRepo('962');
  const deps = makeDeps('alive');
  try {
    await set(dir, deps, '962', { childId: 'cs-164-force-1' });
    const forced = await set(dir, deps, '962', { childId: 'cs-164-force-2', rebind: true });
    assert.equal(forced.ok, undefined, JSON.stringify(forced));
    assert.match(forced.report, /已强制换绑/);
    assert.match(forced.report, /cs-164-force-1 可能仍在写同一副本/);

    const after = await getIssue(dir, '962');
    assert.equal(after.childId, 'cs-164-force-2');
    assert.equal(after.rebind?.from, 'cs-164-force-1');
    assert.equal(after.rebind?.forced, true);
  } finally {
    unmarkChild('cs-164-force-1', { issue: '962' });
    unmarkChild('cs-164-force-2', { issue: '962' });
  }
});

test('判不出老会话死活（拿不到执行器）→ 保守拒 CHILD_LIVENESS_UNKNOWN', async () => {
  const dir = await makeRepo('963');
  try {
    await set(dir, makeDeps('alive'), '963', { childId: 'cs-164-unk-1' });
    const unknown = await set(dir, makeDeps(null), '963', { childId: 'cs-164-unk-2' });
    assert.equal(unknown.ok, false, JSON.stringify(unknown));
    assert.equal(unknown.code, 'CHILD_LIVENESS_UNKNOWN');
    assert.match(unknown.report, /判不了/);
    assert.equal((await getIssue(dir, '963')).childId, 'cs-164-unk-1');
  } finally {
    unmarkChild('cs-164-unk-1', { issue: '963' });
  }
});
