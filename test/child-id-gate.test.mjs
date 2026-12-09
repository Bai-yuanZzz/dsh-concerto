// #191：`childId` 是身份键 —— 台账写它之前必须能在 marks.json 里解析到登记（`lib/studio-store.js`
// 的 `assertChildIdResolvable`），人给的「会话名字」不许经 set/dispatch/rebind 任何一条路变成身份。
//
// 反证：删掉 `applyIssuePatch` 里那把闸，第 2、3 条必红（`set` 自己的形态预检只挡得住中文名字，
// 挡不住 `cs-191-nomark` 这种长得像 id 却没登记的键 —— 事故里真正的入口）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue } from '../lib/studio-dispatch.js';
import { getIssue, upsertIssue } from '../lib/studio-store.js';
import { markChild, markOf, unmarkChild } from '../lib/session-roles.js';
import { setAction } from '../lib/tools-studio-set.js';

const EXEC = { agent: { id: 'lead' } };
const deps = {
  runCommand,
  resolveIssueDir: (d) => d,
  trackStudioChild: () => {},
  executorFor: () => null,
};
const set = (dir, id, extra = {}) => setAction({ deps, args: { id, ...extra }, exec: EXEC, dir });

async function makeRepo(ids) {
  const dir = await mkdtemp(join(tmpdir(), 'child-id-gate-'));
  // gate: safe cmd 只取本文件写死的子命令，dir 是 mkdtemp 出来的绝对路径且已加引号
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await git('-c user.name=t -c user.email=t@t commit -q --allow-empty -m base');
  for (const id of ids) await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
  return dir;
}

test('set 收下「名字」→ CHILD_ID_UNRESOLVED，台账一字未改', async () => {
  const dir = await makeRepo(['960']);
  const before = await getIssue(dir, '960');
  const out = await set(dir, '960', { childId: '随便一个名字' });
  assert.equal(out?.ok, false, JSON.stringify(out));
  assert.equal(out.code, 'CHILD_ID_UNRESOLVED');
  assert.match(out.report, /名字不是身份/);
  const after = await getIssue(dir, '960');
  assert.equal(after.childId, undefined, '被拒的 set 不许落下 childId');
  assert.equal(after.status, before.status);
  assert.equal(after.updatedAt, before.updatedAt, '被拒的 set 不许动台账');
});

test('绕过 set 直接写台账：没登记的 id 形态键同样被入口闸拦（CHILD_ID_UNRESOLVED）', async () => {
  const dir = await makeRepo(['961']);
  await assert.rejects(
    () => upsertIssue(dir, { id: '961', status: 'RUNNING', childId: 'cs-191-nomark' }),
    (error) => error?.code === 'CHILD_ID_UNRESOLVED' && /先建登记/.test(error.message),
  );
  const row = await getIssue(dir, '961');
  assert.equal(row.childId, undefined);
  assert.equal(row.status, 'READY', '抛错就是没落盘');
});

test('rebind.to 是第二个写点，同样要过闸', async () => {
  const dir = await makeRepo(['962']);
  await assert.rejects(
    () => upsertIssue(dir, { id: '962', rebind: { to: 'cs-191-nomark2', operator: 'x' } }),
    (error) => error?.code === 'CHILD_ID_UNRESOLVED',
  );
  assert.equal((await getIssue(dir, '962')).rebind, undefined);
});

test('有登记 → set 与直接写都照常落盘；同值幂等重写不用重新登记', async () => {
  const dir = await makeRepo(['963']);
  try {
    markChild('cs-191-ok', { role: 'worker', issue: '963', repo: dir });
    const out = await set(dir, '963', { childId: 'cs-191-ok' });
    assert.equal(out?.ok, undefined, JSON.stringify(out));
    assert.equal((await getIssue(dir, '963')).childId, 'cs-191-ok');
    // 登记被抹掉之后，台账里那条**同一个值**的幂等重写仍然放行（结算后的行要能改别的字段）。
    unmarkChild('cs-191-ok', { issue: '963' });
    await upsertIssue(dir, { id: '963', childId: 'cs-191-ok', report: '改报告' });
    const row = await getIssue(dir, '963');
    assert.equal(row.childId, 'cs-191-ok');
    assert.equal(row.report, '改报告');
  } finally {
    unmarkChild('cs-191-ok', { issue: '963' });
  }
});

test('例外钉在来源上：远端重放（origin=remote）写得进，且台账留 childIdUnverified', async () => {
  const dir = await makeRepo(['964']);
  await upsertIssue(dir, { id: '964', status: 'RUNNING', childId: 'cs-other-machine' }, { origin: 'remote' });
  const row = await getIssue(dir, '964');
  assert.equal(row.childId, 'cs-other-machine');
  assert.equal(row.childIdUnverified?.reason, 'remote-replay');
  // 同一个值换成普通写入方照旧被拦（开关是来源，不是字段）。
  await assert.rejects(
    () => upsertIssue(dir, { id: '964', childId: 'cs-other-machine-2' }),
    (error) => error?.code === 'CHILD_ID_UNRESOLVED',
  );
});

test('回滚来源：退回前任（predecessorOnly）放行并留 childIdRestored；非前任的未登记值照样被拦', async () => {
  const dir = await makeRepo(['965']);
  const OLD = 'cs-191-rollback-old';
  const NEW = 'cs-191-rollback-new';
  try {
    // 前任只活在台账里、登记已解析不到（TTL 清掉 / #191 之前落的）—— 这正是回滚被自己的闸堵死的现场。
    await upsertIssue(dir, { id: '965', status: 'RUNNING', childId: OLD }, { origin: 'remote' });
    markChild(NEW, { role: 'worker', issue: '965', repo: dir });
    await upsertIssue(dir, { id: '965', childId: NEW, status: 'RUNNING', rebind: { from: OLD, to: NEW, operator: 'x' } });
    assert.equal(markOf(OLD), undefined, '前提：前任解析不到登记');

    const saved = await upsertIssue(dir, { id: '965', childId: OLD, status: 'REVIEW', rebind: null }, { origin: 'rollback' });
    assert.equal(saved?.id, '965', JSON.stringify(saved));
    const row = await getIssue(dir, '965');
    assert.equal(row.childId, OLD, '退回的是方才台账里那个值');
    assert.equal(row.status, 'REVIEW', 'status 一起退回（不许冻在 RUNNING）');
    assert.equal(row.rebind ?? null, null, '换绑留痕一起撤掉');
    assert.equal(row.childIdRestored?.reason, 'rollback', '绕闸要留痕，事后可对账');
    assert.equal(row.childIdRestored?.childId, OLD);

    // predecessorOnly：来源对了、值不是前任 —— 退不回去（只钉来源 = 谁都能自称回滚）。
    await assert.rejects(
      () => upsertIssue(dir, { id: '965', childId: 'cs-191-not-predecessor' }, { origin: 'rollback' }),
      (error) => error?.code === 'CHILD_ID_UNRESOLVED',
    );
    assert.equal((await getIssue(dir, '965')).childId, OLD, '被拒的回滚不许动台账');
  } finally {
    unmarkChild(NEW, { issue: '965', repo: dir });
  }
});

test('例外不是字段：patch 里塞 childIdUnverified:true 但不带来源 → 照样被拦', async () => {
  const dir = await makeRepo(['966']);
  await assert.rejects(
    () => upsertIssue(dir, { id: '966', childId: 'cs-191-field-not-switch', childIdUnverified: true }),
    (error) => error?.code === 'CHILD_ID_UNRESOLVED',
  );
  assert.equal((await getIssue(dir, '966')).childId, undefined);
});

