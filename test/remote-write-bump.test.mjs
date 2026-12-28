// #160：三条远端写路径（bindRemoteIssue / importRemoteIssues / tombstoneIssue）必须走 mutateLedger。
// 区分力：改动前它们直调整表写口，台账 revision 不递增 —— 改动前本用例红，改动后绿。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadIssues, upsertIssue } from '../lib/concerto-store.js';
import { bindRemoteIssue, importRemoteIssues, tombstoneIssue } from '../lib/remote-store.js';

const BINDING = { repoId: 42, fullName: 'acme/app', defaultBranch: 'main' };
const remote = (number, extra = {}) => ({
  number, node_id: `I_${number}`, state: 'open', state_reason: null,
  title: `issue ${number}`, body: 'body', labels: [{ name: 'bug' }],
  updated_at: '2026-01-01T00:00:00Z', ...extra,
});

function makeRepo() {
  return mkdtempSync(join(tmpdir(), 'cs-write-bump160-'));
}
function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 临时目录无所谓 */ }
}

test('importRemoteIssues 落盘时 revision 必须递增（改动前直调整表写不 bump，红）', async () => {
  const dir = makeRepo();
  try {
    const before = (await loadIssues(dir)).revision;
    const res = await importRemoteIssues(dir, BINDING, [remote(11)]);
    assert.equal(res.results[0]?.status, 'imported');
    const after = (await loadIssues(dir)).revision;
    assert.equal(after, before + 1, `import 落盘必须 bump revision：${before} → ${after}`);
  } finally { cleanup(dir); }
});

test('tombstoneIssue 落盘时 revision 必须递增（改动前红）', async () => {
  const dir = makeRepo();
  try {
    await importRemoteIssues(dir, BINDING, [remote(11)]);
    const before = (await loadIssues(dir)).revision;
    const res = await tombstoneIssue(dir, '1');
    assert.equal(res.ok, true);
    const after = (await loadIssues(dir)).revision;
    assert.equal(after, before + 1, `tombstone 落盘必须 bump revision：${before} → ${after}`);
  } finally { cleanup(dir); }
});

test('bindRemoteIssue 落盘时 revision 必须递增（改动前红）', async () => {
  const dir = makeRepo();
  try {
    await upsertIssue(dir, { id: '9', repo: 'acme/app', title: 'local', status: 'READY' });
    const before = (await loadIssues(dir)).revision;
    const res = await bindRemoteIssue(dir, '9', BINDING, remote(11));
    assert.equal(res.ok, true, JSON.stringify(res));
    const after = (await loadIssues(dir)).revision;
    assert.equal(after, before + 1, `bind 落盘必须 bump revision：${before} → ${after}`);
  } finally { cleanup(dir); }
});
