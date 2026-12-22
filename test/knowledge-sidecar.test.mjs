// #335：机器侧车（§4.4 / §9 决策 7）的直接用例：分文件布局、锁内原子读写、并发不丢、机器字段不进 Markdown。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';

import {
  SIDECAR_ROOT_REL,
  SIDECAR_ENTRIES_REL,
  SIDECAR_EVENTS_REL,
  sidecarRoot,
  entrySidecarPath,
  eventSidecarPath,
  entrySidecarExists,
  eventSidecarExists,
  readEntrySidecar,
  readEventSidecar,
  writeEntrySidecar,
  writeEventSidecar,
  updateEntrySidecar,
} from '../lib/concerto-knowledge-sidecar.js';
import { parseEntry, stringifyEntry } from '../lib/concerto-entry-codec.js';

const makeDir = () => mkdtempSync(join(tmpdir(), 'cs-sidecar-'));
const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* Windows 偶发占用 */ } };

function walkFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

test('#335 侧车路径：根常量、按条目/事件分文件、除 .Concerto 外无点段', () => {
  const root = makeDir();
  try {
    assert.equal(SIDECAR_ROOT_REL, join('.Concerto', 'memory', 'knowledge-sidecar'));
    assert.equal(SIDECAR_ENTRIES_REL, join('.Concerto', 'memory', 'knowledge-sidecar', 'entries'));
    assert.equal(SIDECAR_EVENTS_REL, join('.Concerto', 'memory', 'knowledge-sidecar', 'events'));

    const entryPath = entrySidecarPath(root, 'example-entry-id');
    const eventPath = eventSidecarPath(root, 'event-001');
    assert.equal(entryPath, resolve(root, '.Concerto', 'memory', 'knowledge-sidecar', 'entries', 'example-entry-id.json'));
    assert.equal(eventPath, resolve(root, '.Concerto', 'memory', 'knowledge-sidecar', 'events', 'event-001.json'));
    assert.equal(sidecarRoot(root), resolve(root, '.Concerto', 'memory', 'knowledge-sidecar'));

    for (const path of [entryPath, eventPath]) {
      const rel = relative(resolve(root), path).split(sep);
      assert.equal(rel[0], '.Concerto');
      for (let i = 1; i < rel.length; i += 1) {
        assert.equal(rel[i].startsWith('.'), false, `路径段不得以点开头：${rel[i]}`);
      }
    }
  } finally {
    cleanup(root);
  }
});

test('#335 侧车读写：条目/事件分文件，原子写入，存在检查', async () => {
  const root = makeDir();
  try {
    assert.equal(entrySidecarExists(root, 'example-entry-id'), false);
    assert.equal(readEntrySidecar(root, 'example-entry-id'), null);

    const entryData = {
      hits: 3,
      lastUsedAt: '2026-12-22T00:00:00.000Z',
      feedback: { hits: 2, failures: 1, lastHitAt: '2026-12-22T00:00:01.000Z', lastFailedAt: '2026-12-22T00:00:02.000Z' },
      lastVerifiedAt: '2026-12-22T00:00:03.000Z',
      source: [{ repo: 'owner/repo', issue: '123', role: 'worker', at: '2026-12-22T00:00:00.000Z' }],
    };
    await writeEntrySidecar(root, 'example-entry-id', entryData);
    assert.equal(entrySidecarExists(root, 'example-entry-id'), true);
    assert.deepEqual(readEntrySidecar(root, 'example-entry-id'), entryData);
    assert.equal(existsSync(entrySidecarPath(root, 'example-entry-id')), true);

    await writeEventSidecar(root, 'event-001', { kind: 'verify', at: '2026-12-22T00:00:00.000Z', fileDigest: '0123456789abcdef' });
    assert.equal(eventSidecarExists(root, 'event-001'), true);
    assert.deepEqual(readEventSidecar(root, 'event-001'), { kind: 'verify', at: '2026-12-22T00:00:00.000Z', fileDigest: '0123456789abcdef' });
    assert.equal(readEventSidecar(root, 'event-missing'), null);
    assert.equal(entrySidecarExists(root, 'event-001'), false, '条目与事件分目录，不得串号');

    const files = walkFiles(sidecarRoot(root));
    assert.equal(files.some((file) => file.endsWith('example-entry-id.json')), true);
    assert.equal(files.some((file) => file.endsWith('event-001.json')), true);
    assert.equal(files.some((file) => file.endsWith('.md')), false, '侧车不得写人类 Markdown');
    assert.deepEqual(readdirSync(root), ['.Concerto'], '只允许在侧车根下落盘');
  } finally {
    cleanup(root);
  }
});

test('#335 侧车并发写不丢：锁内读-改-写增量与多条目并行', async () => {
  const root = makeDir();
  try {
    const workers = Array.from({ length: 20 }, () => updateEntrySidecar(root, 'example-entry-id', async (current) => {
      const hits = (current?.hits ?? 0) + 1;
      await new Promise((r) => setTimeout(r, 2));
      return { ...(current ?? {}), hits };
    }));
    await Promise.all(workers);
    assert.deepEqual(readEntrySidecar(root, 'example-entry-id'), { hits: 20 }, '并发增量被覆盖说明锁没生效');

    const ids = Array.from({ length: 12 }, (_, i) => `entry-${i}`);
    await Promise.all(ids.map((id) => writeEntrySidecar(root, id, { hits: 1 })));
    for (const id of ids) assert.deepEqual(readEntrySidecar(root, id), { hits: 1 });
  } finally {
    cleanup(root);
  }
});

test('#335 侧车拒绝人类字段与越界 id', async () => {
  const root = makeDir();
  try {
    await assert.rejects(
      () => writeEntrySidecar(root, 'example-entry-id', { title: 'x', hits: 1 }),
      (error) => error.code === 'HUMAN_FIELD_IN_SIDECAR',
    );
    await assert.rejects(
      () => writeEntrySidecar(root, 'example-entry-id', { arbitraryKey: 1 }),
      (error) => error.code === 'UNKNOWN_SIDECAR_FIELD',
    );
    assert.equal(readEntrySidecar(root, 'example-entry-id'), null, '被拒写入不得落盘');
    await assert.rejects(
      () => updateEntrySidecar(root, 'example-entry-id', () => ({ hits: 1, typoHit: 2 })),
      (error) => error.code === 'UNKNOWN_SIDECAR_FIELD',
    );
    await writeEntrySidecar(root, 'example-entry-id', { hits: 1, feedback: { hits: 1 } });
    assert.equal(readEntrySidecar(root, 'example-entry-id')?.feedback?.hits, 1);

    assert.throws(() => entrySidecarPath(root, '../outside'), (error) => error.code === 'INVALID_ID');
    assert.throws(() => eventSidecarPath(root, '../outside'), (error) => error.code === 'INVALID_EVENT_ID');
    assert.throws(() => eventSidecarPath(root, 'a..b'), (error) => error.code === 'INVALID_EVENT_ID');
  } finally {
    cleanup(root);
  }
});

test('#335 机器字段不进 Markdown：人类文档序列化不含侧车字段', () => {
  const text = [
    '---',
    'formatVersion: 2',
    'id: example-entry-id',
    'type: problem',
    'level: repo',
    'status: draft',
    'title: 一句话结论',
    'symptoms: []',
    'gate: ""',
    'nongate: ""',
    'trust: observed',
    'scopeRepos: []',
    'scopeFolders: []',
    'scopeRoles: []',
    'scopeEnv: ""',
    'fingerprintGateId: ""',
    'fingerprintErrorCode: ""',
    'fingerprintPathClass: ""',
    'fingerprintCommandClass: ""',
    'fingerprintErrorSignature: ""',
    'fingerprintText: ""',
    'cause: ""',
    'solution: ""',
    'verifyRefs: []',
    'adrRefs: []',
    'sourceIssues: []',
    'supersedes: []',
    'supersededBy: []',
    'PR: []',
    'commits: []',
    'tags: []',
    'owner: ""',
    'shareable: false',
    'createdAt: "2026-12-22T00:00:00.000Z"',
    'updatedAt: "2026-12-22T00:00:00.000Z"',
    'reviewAfter: ""',
    '---',
    '',
    '正文',
    '',
  ].join('\n');
  const parsed = parseEntry(text, { filename: 'example-entry-id.md' });
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  const markdown = stringifyEntry(parsed.entry, parsed.body);
  for (const machineKey of ['hits', 'feedback', 'lastUsedAt', 'lastVerifiedAt', 'promotion', 'blame']) {
    assert.equal(markdown.split('\n').some((line) => line.startsWith(`${machineKey}:`)), false, `Markdown 不得包含机器字段 ${machineKey}`);
  }
});
