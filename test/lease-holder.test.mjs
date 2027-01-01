// #489 租约机制：mutateLedger 持租者闸 / heartbeat 持租者校验 / 换代 CAS。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mutateLedger, upsertIssue } from '../lib/concerto-store.js';
import { heartbeat, readRoleState, roleDir } from '../lib/concerto-roles.js';
import { markChild, clearMarks, runtimeDir, settledTombstonePath } from '../lib/session-roles.js';

const stateFile = (root, role = 'director') => join(roleDir(root, role), 'state.md');
const agentOf = (sid, role) => ({ session: { header: { id: sid, ...(role ? { role } : {}) } } });

function freshRoot() {
  return mkdtempSync(join(tmpdir(), 'lease-holder-'));
}

test('C7：非持租者 mutateLedger 被拒 LEASE_NOT_HOLDER，持租者通过', async () => {
  const root = freshRoot();
  try {
    await heartbeat(root, { role: 'director', sid: 'holder-1' });
    assert.match(readRoleState(root, 'director'), /会话 holder-1/);

    await assert.rejects(
      () => upsertIssue(root, { id: '1', title: 'x' }, { agent: agentOf('other-1', 'director') }),
      (error) => error.code === 'LEASE_NOT_HOLDER' && error.holder === 'holder-1' && error.you === 'other-1',
    );
    // 持租者照常写
    const saved = await upsertIssue(root, { id: '1', title: 'x' }, { agent: agentOf('holder-1', 'director') });
    assert.equal(saved.id, '1');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C7 反证：无 role 的调用者 × headless（无 agent）仍放行', async () => {
  const root = freshRoot();
  try {
    await heartbeat(root, { role: 'director', sid: 'holder-1' });
    // 同仓 worker：有 sid、无 role → 不归租约管
    const byWorker = await upsertIssue(root, { id: '2', title: 'w' }, { agent: agentOf('worker-1') });
    assert.equal(byWorker.id, '2');
    // headless merge：完全没有 agent
    const res = await mutateLedger(root, (data) => { data.queue = true; return true; });
    assert.equal(res, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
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
    // 新会话没在 marks 里持该 role
    await assert.rejects(
      () => heartbeat(root, { role: 'director', sid: 'unmarked-1', expectOldSid: 'holder-1' }),
      (error) => error.code === 'ROTATE_LEASE_MOVED',
    );
    assert.equal(readFileSync(stateFile(root), 'utf8'), before, '被拒的 CAS 不动锚点');
    // 两条都成立 → 翻写
    await heartbeat(root, { role: 'director', sid: 'new-1', expectOldSid: 'holder-1', rotationId: 'rot-1' });
    assert.match(readRoleState(root, 'director'), /会话 new-1/);
    // 老持租者此后被常规校验拒掉
    await assert.rejects(
      () => heartbeat(root, { role: 'director', sid: 'holder-1' }),
      (error) => error.code === 'LEASE_NOT_HOLDER' && error.holder === 'new-1',
    );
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
      () => upsertIssue(root, { id: '3', title: 'y' }, { agent: agentOf('old-1') }),
      (error) => error.code === 'LEASE_ROTATED_AWAY' && error.holder === 'new-1' && error.you === 'old-1' && error.rotationId === 'rot-1',
    );
  } finally { clearMarks(); rmSync(root, { recursive: true, force: true }); }
});
