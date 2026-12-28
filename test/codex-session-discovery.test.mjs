import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  discoverCodexThreads,
  normalizeWorkspace,
  pickCodexThread,
  readCodexThreadMeta,
} from '../lib/codex-session-discovery.js';

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'cs-codex-sessions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** 造一份 rollout：`sessions/2026/12/28/rollout-<name>.jsonl`，mtime 按 minutesAgo 拉开。 */
function writeRollout(root, name, { cwd, threadId = `t-${name}`, minutesAgo = 0, firstLine } = {}) {
  const day = join(root, '2026', '12', '28');
  mkdirSync(day, { recursive: true });
  const file = join(day, `rollout-2026-12-28T00-00-00-${name}.jsonl`);
  const line = firstLine ?? JSON.stringify({ timestamp: '2026-12-28T00:00:00.000Z', type: 'session_meta', payload: { id: threadId, cwd } });
  writeFileSync(file, `${line}\n{"type":"message","payload":{}}\n`);
  const at = (Date.now() - minutesAgo * 60_000) / 1000;
  utimesSync(file, at, at);
  return file;
}

test('按 cwd 过滤 + 按 mtime 取最新 + 坏首行/非 session_meta 跳过', (t) => {
  const root = makeRoot(t);
  const ws = join(root, 'workspace');
  const other = join(root, 'elsewhere');
  const older = writeRollout(root, 'a-older', { cwd: ws, minutesAgo: 10, threadId: 'thread-older' });
  const newer = writeRollout(root, 'b-newer', { cwd: ws, minutesAgo: 1, threadId: 'thread-newer' });
  writeRollout(root, 'c-other', { cwd: other, minutesAgo: 0, threadId: 'thread-other' });
  writeRollout(root, 'd-broken', { firstLine: 'not json at all' });
  writeRollout(root, 'e-notmeta', { firstLine: JSON.stringify({ type: 'message', payload: { id: 'x', cwd: ws } }) });
  writeRollout(root, 'f-noid', { firstLine: JSON.stringify({ type: 'session_meta', payload: { cwd: ws } }) });

  const found = discoverCodexThreads({ root, workspace: ws });
  assert.deepEqual(found.map((x) => x.threadId), ['thread-newer', 'thread-older'], JSON.stringify(found));
  assert.equal(found[0].file, newer);
  assert.equal(found[1].file, older);
  assert.equal(found[0].cwd, ws);
  assert.match(found[0].mtime, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(pickCodexThread({ root, workspace: ws }).threadId, 'thread-newer');
  assert.equal(pickCodexThread({ root, workspace: join(root, 'nobody') }), null);
});

test('目录不存在时返回空数组，不抛', (t) => {
  const root = makeRoot(t);
  assert.deepEqual(discoverCodexThreads({ root: join(root, 'missing'), workspace: root }), []);
  assert.equal(pickCodexThread({ root: join(root, 'missing'), workspace: root }), null);
});

test('win32 大小写与尾斜杠等价；posix 区分大小写', (t) => {
  const root = makeRoot(t);
  // win32 语义：注册表里记的是 D:\Work\Repo\，命令行给 d:\work\repo，仍算同一工作区。
  writeRollout(root, 'win', { cwd: 'D:\\Work\\Repo\\', threadId: 'thread-win', minutesAgo: 2 });
  const win = discoverCodexThreads({ root, workspace: 'd:/work/repo', platform: 'win32' });
  assert.deepEqual(win.map((x) => x.threadId), ['thread-win']);

  // posix 语义：尾斜杠等价，但大小写不等价（别把 linux 上两个真实不同目录并成一个）。
  writeRollout(root, 'posix', { cwd: '/srv/ws/', threadId: 'thread-posix', minutesAgo: 1 });
  assert.deepEqual(
    discoverCodexThreads({ root, workspace: '/srv/ws', platform: 'linux' }).map((x) => x.threadId),
    ['thread-posix'],
  );
  assert.deepEqual(discoverCodexThreads({ root, workspace: '/SRV/ws', platform: 'linux' }), []);

  assert.equal(normalizeWorkspace('/srv/ws/', 'linux'), '/srv/ws');
  assert.equal(normalizeWorkspace(`D:${sep}Work${sep}Repo${sep}`, 'win32'), 'd:\\work\\repo');
});

test('readCodexThreadMeta：坏文件/坏 JSON 都给 reason，不抛', (t) => {
  const root = makeRoot(t);
  const bad = writeRollout(root, 'bad', { firstLine: '{oops' });
  const meta = readCodexThreadMeta(bad);
  assert.equal(meta.ok, false);
  assert.match(meta.reason, /JSON/);
  assert.equal(readCodexThreadMeta(join(root, 'nope.jsonl')).ok, false);
});
