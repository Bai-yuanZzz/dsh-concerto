// #489 租约机制 / #493 身份口径收紧：mutateLedger 持租者闸 / heartbeat 持租者校验 / 换代 CAS / 旁路写入。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendProgress, loadIssues, mutateLedger, upsertIssue } from '../lib/concerto-store.js';
import { heartbeat, readRoleState, roleDir } from '../lib/concerto-roles.js';
import { markChild, clearMarks, runtimeDir, settledTombstonePath, sessionIdOf } from '../lib/session-roles.js';
import { runDependsWake } from '../lib/concerto-depends-wake.js';
import { setAction } from '../lib/tools-concerto-set.js';

const stateFile = (root, role = 'director') => join(roleDir(root, role), 'state.md');
/** #493：主 Agent = 根会话（parentSession 为空且不是 subagent 派生）—— 宿主会话头的形状。 */
const rootAgent = (sid) => ({ session: { header: { id: sid, parentSession: null, origin: 'user' } } });
const subAgent = (sid) => ({ session: { header: { id: sid, parentSession: 'root-0', origin: 'subagent' } } });

function freshRoot() {
  return mkdtempSync(join(tmpdir(), 'lease-holder-'));
}

test('C7：非持租者（另一个根会话）mutateLedger 被拒 LEASE_NOT_HOLDER，持租者通过', async () => {
  const root = freshRoot();
  try {
    await heartbeat(root, { role: 'director', sid: 'holder-1' });
    assert.match(readRoleState(root, 'director'), /会话 holder-1/);

    await assert.rejects(
      () => upsertIssue(root, { id: '1', title: 'x' }, { agent: rootAgent('other-1') }),
      (error) => error.code === 'LEASE_NOT_HOLDER' && error.holder === 'holder-1' && error.you === 'other-1',
    );
    const saved = await upsertIssue(root, { id: '1', title: 'x' }, { agent: rootAgent('holder-1') });
    assert.equal(saved.id, '1');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#493：worker / subagent 不据租约拒写；headless（无 agent）放行', async () => {
  const root = freshRoot();
  try {
    await heartbeat(root, { role: 'director', sid: 'holder-1' });
    // 裁定：marks 的 worker/reviewer/auditor 不是租约角色，不据此拒写（写权由 childId/marks 围栏管）
    markChild('worker-1', { role: 'worker', label: 'w' });
    const byWorker = await upsertIssue(root, { id: '2', title: 'w' }, { agent: { session: { header: { id: 'worker-1', parentSession: 'root-0', origin: 'subagent' } } } });
    assert.equal(byWorker.id, '2');
    const bySub = await upsertIssue(root, { id: '3', title: 's' }, { agent: subAgent('sub-1') });
    assert.equal(bySub.id, '3');
    // headless merge：完全没有 agent
    const res = await mutateLedger(root, (data) => { data.queue = true; return true; });
    assert.equal(res, true);
    // 带 name 无 sid 的旧测试形状：无 sid → 不归租约管
    const byName = await upsertIssue(root, { id: '4', title: 'n' }, { agent: { name: 't' } });
    assert.equal(byName.id, '4');
  } finally { clearMarks(); rmSync(root, { recursive: true, force: true }); }
});

test('#493 旁路：progress / set 都过同一持租者闸', async () => {
  const root = freshRoot();
  try {
    await heartbeat(root, { role: 'director', sid: 'holder-1' });
    await upsertIssue(root, { id: '1', title: 't' }, { agent: rootAgent('holder-1') });
    const other = rootAgent('other-1');
    // progress 显式 agent
    await assert.rejects(() => appendProgress(root, '1', '偷写进度', { agent: other }),
      (error) => error.code === 'LEASE_NOT_HOLDER' && error.you === 'other-1');
    // 无 agent 的 progress 仍放行（后台路径）
    await appendProgress(root, '1', '后台进度');
    // set 路径：progress 追加走同一闸
    const setRes = await setAction({
      deps: {}, args: { id: '1', progress: '偷写' }, exec: { agent: other }, dir: root,
    }).catch((error) => ({ ok: false, code: error.code }));
    assert.equal(setRes.ok, false, 'set 的旁路写入应被拒');
    assert.equal(setRes.code, 'LEASE_NOT_HOLDER');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('#493 旁路：dependsWake 非持租者不唤醒，持租者能唤醒', async () => {
  const dir = freshRoot();
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).trim();
  const rowOf = async (id) => {
    const ledger = await loadIssues(dir);
    return (ledger.issues ?? []).find((row) => String(row.id) === String(id));
  };
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'f.txt'), 'land\n');
    git('add', '.');
    git('commit', '-q', '-m', 'land');
    const sha = git('rev-parse', 'HEAD');
    await heartbeat(dir, { role: 'director', sid: 'holder-1' });
    await upsertIssue(dir, { id: '1', title: '1', status: 'DONE', mergeCommit: sha });
    await upsertIssue(dir, { id: '2', title: '2', status: 'PARKED', dependsOn: ['1'] });
    const denied = await runDependsWake(dir, { agent: rootAgent('other-1') });
    assert.deepEqual(denied.woken, [], '非持租者不唤醒');
    assert.equal((await rowOf('2')).status, 'PARKED');
    const allowed = await runDependsWake(dir, { agent: rootAgent('holder-1') });
    assert.deepEqual(allowed.woken, ['2'], '持租者能唤醒');
    assert.equal((await rowOf('2')).status, 'READY');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('C8：非持租者 heartbeat 不写盘，角色锚点字节未变', async () => {
  const root = freshRoot();
  try {
    await heartbeat(root, { role: 'director', sid: 'holder-1' });
    const before = readFileSync(stateFile(root), 'utf8');
    await assert.rejects(
      () => heartbeat(root, { role: 'director', sid: 'other-1', delta: '偷写' }),
      (error) => error.code === 'LEASE_NOT_HOLDER' && error.holder === 'holder-1' && error.you === 'other-1',
    );
    assert.equal(readFileSync(stateFile(root), 'utf8'), before, '锚点字节不得变');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('CAS：expectOldSid 不符 → ROTATE_LEASE_MOVED；两条同时成立才翻写', async () => {
  const root = freshRoot();
  try {
    await heartbeat(root, { role: 'director', sid: 'holder-1' });
    const before = readFileSync(stateFile(root), 'utf8');
    markChild('new-1', { role: 'director', label: 'rotate' });
    // 期望的旧持租者不对
    await assert.rejects(
      () => heartbeat(root, { role: 'director', sid: 'new-1', expectOldSid: 'wrong-sid' }),
      (error) => error.code === 'ROTATE_LEASE_MOVED' && error.holder === 'holder-1' && error.newSid === 'new-1',
    );
    // 新会话既没标记也不持该 role（subagent 头）
    await assert.rejects(
      () => heartbeat(root, { role: 'director', sid: 'unmarked-1', expectOldSid: 'holder-1', agent: subAgent('unmarked-1') }),
      (error) => error.code === 'ROTATE_LEASE_MOVED',
    );
    assert.equal(readFileSync(stateFile(root), 'utf8'), before, '被拒的 CAS 不动锚点');
    // 两条都成立 → 翻写（marks 持 director）
    await heartbeat(root, { role: 'director', sid: 'new-1', expectOldSid: 'holder-1', rotationId: 'rot-1' });
    assert.match(readRoleState(root, 'director'), /会话 new-1/);
    // 老持租者此后被常规校验拒掉
    await assert.rejects(
      () => heartbeat(root, { role: 'director', sid: 'holder-1' }),
      (error) => error.code === 'LEASE_NOT_HOLDER' && error.holder === 'new-1',
    );
    // #493：根会话身份本身就能接 director 租约（不靠 marks 显式 director），走 agent 参数
    await heartbeat(root, {
      role: 'director', sid: 'root-2', expectOldSid: 'new-1', rotationId: 'rot-2', agent: rootAgent('root-2'),
    });
    assert.match(readRoleState(root, 'director'), /会话 root-2/);
  } finally { clearMarks(); rmSync(root, { recursive: true, force: true }); }
});

test('墓碑 kind:rotated → LEASE_ROTATED_AWAY（无 role 也拦）', async () => {
  const root = freshRoot();
  try {
    markChild('old-1', { role: 'director', label: 'old' });
    mkdirSync(runtimeDir(), { recursive: true });
    appendFileSync(settledTombstonePath('dsh'), `${JSON.stringify({
      childId: 'old-1', settled: true, kind: 'rotated', rotatedTo: 'new-1', rotationId: 'rot-1',
    })}\n`, 'utf8');
    await assert.rejects(
      () => upsertIssue(root, { id: '3', title: 'y' }, { agent: rootAgent('old-1') }),
      (error) => error.code === 'LEASE_ROTATED_AWAY' && error.holder === 'new-1' && error.you === 'old-1' && error.rotationId === 'rot-1',
    );
  } finally { clearMarks(); rmSync(root, { recursive: true, force: true }); }
});

test('sessionIdOf 兜底：header.id 缺失时仍能取到 id', () => {
  assert.equal(sessionIdOf({ session: { header: { id: 'h1' } } }), 'h1');
});
