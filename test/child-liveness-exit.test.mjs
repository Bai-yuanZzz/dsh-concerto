// #244：CHILD_LIVENESS_UNKNOWN 没有可走通的出口。
//
// 事故（2026-12-11 同一件事踩两次）：派单落在一个「台账 childId 指着一个已经撤了登记的会话」上，
// `claimWriter` 判不出死活 → CHILD_LIVENESS_UNKNOWN；而那条拒绝是**永久**的 ——
//   · E2（parentId）只从 marks 登记里取，登记不在，谁都补不出这条证据；
//   · 当时唯一的绕法是 `code_op set id=N childId=''`，它把台账三个字段清空，**marks 里那条登记还在** ——
//     于是 `code_op unmark id=N` 回「没有可抹的会话登记」（键只从台账字段取），登记变成谁也点不到的半残。
// 这里钉四条：两种半残态各自能收敛到可派单，且不回退 #191 / #224 / 墓碑三条红线。
//
//   #244-1 台账有指针、登记没了 → 重新领取（换绑 + 落墓碑），台账记 rebind.orphan
//   #244-2 台账指针已清、登记还在 → `unmark id=N` 靠登记表里「归到本单」的键找回来抹掉
//   #244-3 回执照做：登记还在但判不出死活时仍拒，照回执的两条出口（unmark 后重试 / rebind=true）都能通
//   #244-4 红线：登记不在但执行器说它还活着 → 仍 CHILD_CONFLICT；墓碑键仍 CHILD_TOMBSTONED
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimWriter } from '../lib/studio-writer.js';
import { prepareIssue } from '../lib/studio-dispatch.js';
import { getIssue, upsertIssue } from '../lib/studio-store.js';
import {
  appendSettledTombstone, isTombstoned, markChild, markOf, unmarkChild,
} from '../lib/session-roles.js';
import { buildOpRegistry } from '../lib/tools-op.js';
import { runCommand } from '../lib/runner.js';

async function makeRepo(ids) {
  const dir = await mkdtemp(join(tmpdir(), 'child-liveness-'));
  // gate: safe cmd 只取本文件写死的子命令，dir 是 mkdtemp 出来的绝对路径且已加引号
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await git('add .');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  for (const id of ids) {
    const prepared = await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
  }
  return dir;
}

/** 台账写者位指向某键：先登记才写得进台账（CHILD_ID_UNRESOLVED），随后按夹具撤登记。 */
async function pointAt(dir, id, key, { orphan = false } = {}) {
  markChild(key, { role: 'worker', label: `issue:${id}`, issue: id, repo: dir });
  await upsertIssue(dir, { id, status: 'RUNNING', childId: key });
  if (orphan) {
    unmarkChild(key, { issue: id, repo: dir });
    assert.equal(markOf(key), undefined, '夹具：登记已撤，台账指针还在');
  }
}

/** 判不出死活的执行器：不命中 E1（alive），也不给死证。正是踩雷那一刻的现场。 */
const unknownEx = { kind: 'fake', async liveness() { return 'unknown'; } };
const aliveEx = { kind: 'fake', async liveness() { return 'alive'; } };

/** `code_op op=unmark` 的 op 表；unmark 只用 getIssue + 登记表，其余 op 给空实现。 */
function ops() {
  const stub = { execute: async () => ({ report: '' }) };
  return buildOpRegistry({
    studioTool: stub, mergeTool: stub, cancelIssue: async () => ({ report: '' }), runCommand,
  });
}

test('#244-1 台账有 childId、登记已撤 → 按无写者重新领取，台账记 rebind.orphan', async () => {
  const dir = await makeRepo(['2440']);
  const stale = 'cs-2440-stale';
  try {
    await pointAt(dir, '2440', stale, { orphan: true });

    const out = await claimWriter({
      repoDir: dir, issueId: '2440', sessionId: 'cs-2440-fresh', executor: unknownEx, root: dir,
    });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.rebind.from, stale);
    assert.equal(out.rebind.orphan, true, '没有死亡证据的换绑要留在台账上，事后分得清');
    assert.equal(out.rebind.operator, 'auto:orphan');
    assert.equal(isTombstoned(stale), true, '老键照样下线（墓碑挡住它继续写）');
    assert.equal((await getIssue(dir, '2440')).childId, 'cs-2440-fresh');
    assert.equal(markOf('cs-2440-fresh')?.issue, '2440', '新写者已登记');
  } finally {
    unmarkChild('cs-2440-fresh', { issue: '2440' });
  }
});

test('#244-2 台账 childId 已清空、登记还在 → unmark id=N 从登记表找回那条键', async () => {
  const dir = await makeRepo(['2441']);
  const key = 'cs-2441-halfmark';
  try {
    await pointAt(dir, '2441', key);
    // 今天的绕法：set childId='' 清台账（三个字段全空），登记留在 marks 里
    await upsertIssue(dir, { id: '2441', childId: '' });
    assert.equal(markOf(key)?.issue, '2441', '夹具：登记还在，但它已经不在台账任何字段里');

    const res = await ops().run('unmark', { id: '2441' }, { dir, agent: { id: 'lead' } });
    assert.equal(res.ok, true, res.text);
    assert.match(res.text, new RegExp(key), '回执必须点名到底抹了哪个键');
    assert.equal(markOf(key), undefined, '登记表的残留键要被真正抹掉');
  } finally {
    unmarkChild(key, { issue: '2441' });
  }
});

test('#244-3 回执照做：仍拒 UNKNOWN，但两条出口（unmark 后重试 / rebind=true）都真的通', async () => {
  const dir = await makeRepo(['2442', '2443']);
  const key = 'cs-2442-legacy';
  try {
    // 登记在，但没 parentId（E2 空），执行器也判不出死活 —— 拒绝是对的，不许自动换绑
    await pointAt(dir, '2442', key);

    const refused = await claimWriter({
      repoDir: dir, issueId: '2442', sessionId: 'cs-2442-next', executor: unknownEx, root: dir,
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.code, 'CHILD_LIVENESS_UNKNOWN');
    assert.equal((await getIssue(dir, '2442')).childId, key, '被拒就不许动台账写者位');

    // 出口②：先把这条证不出死活的登记抹掉，再重试 —— 指针不再指向写者，按无写者领取。
    const res = await ops().run('unmark', { id: '2442' }, { dir, agent: { id: 'lead' } });
    assert.equal(res.ok, true, res.text);
    const healed = await claimWriter({
      repoDir: dir, issueId: '2442', sessionId: 'cs-2442-next', executor: unknownEx, root: dir,
    });
    assert.equal(healed.ok, true, JSON.stringify(healed));
    assert.equal((await getIssue(dir, '2442')).childId, 'cs-2442-next');

    // 出口①：人工强制接管（不抹登记也能换人），台账留 rebind.forced。
    await pointAt(dir, '2443', 'cs-2443-legacy');
    const forced = await claimWriter({
      repoDir: dir, issueId: '2443', sessionId: 'cs-2443-next', executor: unknownEx, root: dir,
      force: true, operator: 'tester', reason: '人工接管',
    });
    assert.equal(forced.ok, true, JSON.stringify(forced));
    assert.equal(forced.rebind.forced, true);
    assert.equal((await getIssue(dir, '2443')).childId, 'cs-2443-next');
  } finally {
    unmarkChild(key, { issue: '2442' });
    unmarkChild('cs-2442-next', { issue: '2442' });
    unmarkChild('cs-2443-legacy', { issue: '2443' });
    unmarkChild('cs-2443-next', { issue: '2443' });
  }
});

test('#244-4 红线：登记不在也救不活「还活着」和「已墓碑」两条拒绝', async () => {
  const dir = await makeRepo(['2444', '2445']);
  try {
    // 没有登记，但执行器命中 E1 —— 活着就是活着，不许当孤儿换绑
    await pointAt(dir, '2444', 'cs-2444-live', { orphan: true });
    const conflict = await claimWriter({
      repoDir: dir, issueId: '2444', sessionId: 'cs-2444-next', executor: aliveEx, root: dir,
    });
    assert.equal(conflict.ok, false, JSON.stringify(conflict));
    assert.equal(conflict.code, 'CHILD_CONFLICT');
    assert.equal((await getIssue(dir, '2444')).childId, 'cs-2444-live');

    // 墓碑是身份退休的唯一权威：没有登记也不许「重新领取」
    await pointAt(dir, '2445', 'cs-2445-gone', { orphan: true });
    appendSettledTombstone('cs-2445-gone', { issue: '2445' });
    assert.equal(markOf('cs-2445-gone'), undefined);
    const tomb = await claimWriter({
      repoDir: dir, issueId: '2445', sessionId: 'cs-2445-next', executor: unknownEx, root: dir,
    });
    assert.equal(tomb.ok, false, JSON.stringify(tomb));
    assert.equal(tomb.code, 'CHILD_TOMBSTONED');
  } finally {
    unmarkChild('cs-2444-live', { issue: '2444' });
    unmarkChild('cs-2444-next', { issue: '2444' });
  }
});
