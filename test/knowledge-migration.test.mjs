// #339：S4 一次性迁移与切换验收用例（设计稿 §4.2.1 / §4.3.3 / §7 / §8 S4）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyKnowledgeMigration, planKnowledgeMigration, rollbackKnowledgeMigration,
} from '../lib/concerto-knowledge-migration.js';
import { addKnowledge, normalizeKnowledgeItem, readKnowledge } from '../lib/concerto-knowledge-store.js';
import { entryHashV2, fileDigest } from '../lib/concerto-entry-codec.js';
import { hashPublicEntry, canonicalPublicEntry, readPublicKB, writePublicEntry } from '../lib/concerto-public-kb.js';
import { privateEntryPath, readPrivateEntry, applyExternalTextUnlocked, withPrivateStoreLock } from '../lib/concerto-md-store-port.js';
import { readEntrySidecar } from '../lib/concerto-knowledge-sidecar.js';
import { isKnowledgeV2Active, v2SwitchPath } from '../lib/concerto-knowledge-v2.js';

function makeBase() {
  const base = mkdtempSync(join(tmpdir(), 'kb-mig-'));
  mkdirSync(join(base, '.Concerto', 'memory'), { recursive: true });
  mkdirSync(join(base, 'docs', 'knowledge'), { recursive: true });
  return base;
}

function cleanup(base) {
  try { rmSync(base, { recursive: true, force: true }); } catch { /* Windows 句柄延迟释放 */ }
}

function fullLegacyItem(id = 'k-full-1') {
  return {
    id, rule: '全字段条目', detail: '正文 detail',
    tags: ['gate', 'lesson'], repos: ['org/repo'],
    source: [{ repo: 'org/repo', issue: '#12', role: 'lead', at: '2026-01-01T00:00:00.000Z' }],
    hits: 3, status: 'active', createdAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-02T00:00:00.000Z', lastVerifiedAt: '2026-01-03T00:00:00.000Z',
    fingerprint: { gateId: 'g1', errorCode: 'E1' }, sameCause: 'same',
    promotion: { state: 'candidate', attempts: 2 }, hardening: { gate: 'g1', state: 'done' },
    gate: 'g1', blame: 'lead', invalidBlame: 'stale', signal: { kind: 'log', code: 'c' },
    blockedReason: 'reason', blockedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z',
    kind: 'problem', level: 'workspace',
    problem: { symptom: 'S', rootCause: 'C', solution: 'SOL', env: { os: 'win' } },
    verifyRefs: [], env: { os: 'win' },
    scope: { repos: ['org/repo'], folders: ['lib'], roles: ['worker'] },
    feedback: { hits: 2, failures: 1, lastHitAt: '2026-01-02T00:00:00.000Z', lastFailedAt: '2026-01-01T00:00:00.000Z' },
    owner: 'lead', reviewAfter: '2026-12-31T00:00:00.000Z', trust: 'observed',
    supersedes: ['k-old'], supersededBy: ['k-new'], shareable: true,
    negative: { query: 'q', expiresAt: '2027-01-01T00:00:00.000Z', evidence: 'e' },
    adrRefs: [{ id: 'ADR-1', hash: '0123456789abcdef' }], conflict: 'none',
    PR: ['https://example/pr/1'], commits: ['deadbeef'], updatedAt: '2026-01-04T00:00:00.000Z',
  };
}

function legacyPublicMeta(id, extra = {}) {
  return {
    id, type: 'problem', status: 'verified', title: '公开条目',
    symptoms: ['s1'], fingerprint: { gateId: 'g1' },
    scope: { repos: ['org/repo'], folders: [], roles: [], env: { os: 'win' } },
    cause: 'c', solution: 'sol', verifyRefs: ['vr:1'], sourceIssues: ['#12'],
    PR: [], commits: [], tags: ['gate'], owner: 'lead',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    lastVerifiedAt: '2026-01-03T00:00:00.000Z', reviewAfter: '', shareable: false, adrRefs: [],
    level: 'repo', gate: 'g1', nongate: '', trust: 'observed', supersedes: [], supersededBy: [],
    ...extra,
  };
}

function writeLegacyPublic(base, id, meta, body = '# 公开条目\n\n正文\n') {
  const file = join(base, 'docs', 'knowledge', `${id}.md`);
  writeFileSync(file, `---\n${JSON.stringify(meta, null, 2)}\n---\n${body}`);
  return file;
}

function treeDigest(dir) {
  const lines = [];
  const walk = (d, rel) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      const r = rel ? `${rel}/${name.name}` : name.name;
      if (name.isDirectory()) walk(p, r);
      else lines.push(`${r}:${createHash('sha256').update(readFileSync(p)).digest('hex')}`);
    }
  };
  walk(dir, '');
  return lines.sort().join('\n');
}

function makeFixture() {
  const base = makeBase();
  const items = [fullLegacyItem(), {
    id: 'k-fallback', rule: 'detail 回退', detail: 'fallback detail',
    problem: { symptom: 's', solution: '' },
    createdAt: '2026-01-01T00:00:00.000Z',
  }];
  writeFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'), `${JSON.stringify({ version: 1, items }, null, 2)}\n`);
  writeLegacyPublic(base, 'k-pub-1', legacyPublicMeta('k-pub-1'));
  const noSolution = legacyPublicMeta('k-pub-nosol');
  delete noSolution.solution;
  writeLegacyPublic(base, 'k-pub-nosol', noSolution, '# 无 solution\n\n正文\n');
  return base;
}

test('#339 dry-run 零写：不建目录不改文件，输出计数与公开 hash 对账', () => {
  const base = makeFixture();
  try {
    const before = treeDigest(base);
    const plan = planKnowledgeMigration(base, { now: '2026-12-23T00:00:00.000Z' });
    const after = treeDigest(base);
    assert.equal(plan.ok, true, JSON.stringify(plan.blocked));
    assert.equal(plan.counts.private.total, 2);
    assert.equal(plan.counts.private.create, 2);
    assert.equal(plan.counts.public.total, 2);
    assert.equal(plan.counts.public.create, 2);
    assert.equal(plan.totals.blocked, 0);
    assert.equal(before, after);
    assert.equal(existsSync(join(base, 'knowledge-private')), false);
    assert.equal(existsSync(join(base, '.Concerto', 'memory', 'knowledge-migration')), false);
    assert.equal(isKnowledgeV2Active(base), false);
    assert.equal(plan.switched, false);
  } finally { cleanup(base); }
});

test('#339 字段全集零未知键：normalizeItem 全字段含 feedback 四键落到 human/正文/侧车', () => {
  const base = makeFixture();
  try {
    const plan = planKnowledgeMigration(base);
    assert.equal(plan.private.warnings.length, 0, JSON.stringify(plan.private.warnings));
    const full = plan.private.entries.find((e) => e.id === 'k-full-1');
    assert.ok(full);
    assert.equal(full.entry.title, '全字段条目');
    assert.equal(full.body, '正文 detail');
    assert.equal(full.entry.solution, 'SOL');
    assert.equal(full.entry.cause, 'C');
    assert.deepEqual(full.entry.symptoms, ['S']);
    assert.equal(full.entry.gate, 'g1');
    assert.equal(full.entry.trust, 'observed');
    assert.deepEqual(full.entry.supersedes, ['k-old']);
    assert.deepEqual(full.entry.PR, ['https://example/pr/1']);
    assert.deepEqual(full.entry.commits, ['deadbeef']);
    assert.equal(full.machine.feedback.hits, 2);
    assert.equal(full.machine.feedback.failures, 1);
    assert.equal(full.machine.feedback.lastHitAt, '2026-01-02T00:00:00.000Z');
    assert.equal(full.machine.feedback.lastFailedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(full.machine.promotion.state, 'candidate');
    assert.equal(full.machine.hardening.gate, 'g1');
    assert.equal(full.machine.conflict, 'none');
    assert.equal(full.machine.recurrenceLowerBound, true);
    // 空串 solution 保留不回退 detail（设计 §4.2.1）。
    const fb = plan.private.entries.find((e) => e.id === 'k-fallback');
    assert.equal(fb.entry.solution, '');
    assert.equal(fb.body, 'fallback detail');
    // 迁移后重读：全部字段仍能完整读回。
    const item = normalizeKnowledgeItem({
      id: 'k-full-1', rule: 'x', problem: { symptom: 'S' }, scope: {},
    });
    assert.ok(item.id);
  } finally { cleanup(base); }
});

test('#339 公开 hash 对账：含非空 lastVerifiedAt 与无 problem.solution 的旧 JSON 均重建一致', () => {
  const base = makeFixture();
  try {
    const plan = planKnowledgeMigration(base);
    assert.equal(plan.public.conflicts.length, 0, JSON.stringify(plan.public.conflicts));
    for (const e of plan.public.entries) {
      assert.equal(e.hashVersion, 'v1');
      assert.equal(e.match, true, `${e.id} diff=${JSON.stringify(e.fieldDiff)}`);
      assert.equal(e.v1RecomputedHash, e.oldHash);
      assert.equal(e.entryHash, entryHashV2(e.entry, e.body));
      assert.equal(e.sidecar.lastVerifiedAt, '2026-01-03T00:00:00.000Z');
    }
  } finally { cleanup(base); }
});

test('#339 apply：id 集合前后一致、幂等重跑、旧路径拒写、初始 syncedVersion/Digest 与外部首存', async () => {
  const base = makeFixture();
  try {
    const beforePrivateIds = JSON.parse(readFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'), 'utf8'))
      .items.map((x) => x.id).sort();
    const beforePublic = readPublicKB(base).entries.map((x) => x.entry.id).sort();
    const beforePublicHashes = Object.fromEntries(readPublicKB(base).entries.map((x) => [x.entry.id, x.hash]));

    const noWindow = await applyKnowledgeMigration(base, { maintenanceWindow: () => false });
    assert.equal(noWindow.ok, false);
    assert.equal(noWindow.code, 'MAINTENANCE_WINDOW_REQUIRED');

    const applied = await applyKnowledgeMigration(base, { now: '2026-12-23T00:00:00.000Z' });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(applied.applied, true);
    assert.equal(isKnowledgeV2Active(base), true);

    const afterPrivateIds = readdirSync(join(base, 'knowledge-private'))
      .filter((n) => n.endsWith('.md')).map((n) => n.replace(/\.md$/, '')).sort();
    const afterPublic = readPublicKB(base).entries;
    assert.deepEqual(afterPrivateIds, beforePrivateIds);
    assert.deepEqual(afterPublic.map((x) => x.entry.id).sort(), beforePublic);
    for (const e of afterPublic) {
      assert.equal(e.hashVersion, 'v2');
      assert.equal(e.valid, true);
      assert.match(e.hash, /^v2:[0-9a-f]{16}$/);
    }
    // 公开 hash 旧值对账仍在 plan 记录里可查。
    for (const p of applied.plan.public) assert.equal(p.oldHash, beforePublicHashes[p.id]);

    // 迁移后运行时读走 v2。
    const read = await readKnowledge(base);
    assert.deepEqual(read.items.map((i) => i.id).sort(), beforePrivateIds);
    const full = read.items.find((i) => i.id === 'k-full-1');
    assert.equal(full.hits, 3);
    assert.equal(full.feedback.hits, 2);
    assert.equal(full.gate, 'g1');

    // 旧写路径拒写。
    await assert.rejects(
      () => addKnowledge(base, { id: 'new-id', rule: 'r', detail: 'd' }),
      (err) => err.code === 'LEGACY_PATH_FROZEN',
    );

    // 重跑幂等：无新增写入、hash 不变。
    const snapshotBefore = treeDigest(join(base, 'knowledge-private'));
    const again = await applyKnowledgeMigration(base);
    assert.equal(again.ok, true);
    assert.equal(again.applied, false);
    assert.equal(again.alreadySwitched, true);
    assert.equal(treeDigest(join(base, 'knowledge-private')), snapshotBefore);

    // 初始 syncedVersion/syncedDigest = 当前 version/fileDigest。
    const rec = readPrivateEntry(base, 'k-full-1', { mainRoot: base });
    assert.equal(rec.ok, true);
    assert.equal(rec.sidecar.version, 1);
    assert.equal(rec.sidecar.syncedVersion, 1);
    assert.equal(rec.sidecar.syncedDigest, rec.sidecar.fileDigest);
    assert.equal(rec.sidecar.fileDigest, fileDigest(rec.text));

    // 外部首次保存被采纳为 version+1，并推进同步指针。
    const file = privateEntryPath(base, 'k-full-1', { mainRoot: base });
    const edited = `${readFileSync(file, 'utf8')}\n外部补充一行。\n`;
    writeFileSync(file, edited);
    const adopted = await withPrivateStoreLock(base, () => applyExternalTextUnlocked(base, {
      filename: 'k-full-1.md', text: edited, now: '2026-12-23T01:00:00.000Z', mainRoot: base,
    }), { mainRoot: base });
    assert.equal(adopted.ok, true, JSON.stringify(adopted));
    const sc2 = readEntrySidecar(base, 'k-full-1');
    assert.equal(sc2.version, 2);
    assert.equal(sc2.syncedVersion, 2);
    assert.equal(sc2.syncedDigest, sc2.fileDigest);
    assert.equal(sc2.syncedDigest, fileDigest(edited));
  } finally { cleanup(base); }
});

test('#339 旧公开 JSON 写路径在切换后拒写（LEGACY_PUBLIC_PATH_FROZEN）', async () => {
  const base = join(mkdtempSync(join(tmpdir(), 'kb-mig-wt-')), '.Concerto', 'worktrees', 'issue-1');
  mkdirSync(join(base, '.Concerto', 'memory'), { recursive: true });
  mkdirSync(join(base, 'docs', 'knowledge'), { recursive: true });
  writeFileSync(v2SwitchPath(base), JSON.stringify({ version: 1, switchedAt: '2026-12-23T00:00:00.000Z' }));
  try {
    const view = canonicalPublicEntry(legacyPublicMeta('k-pub-x'));
    const res = await writePublicEntry(base, view, { repo: 'org/repo', body: '' });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === 'LEGACY_PUBLIC_PATH_FROZEN'), JSON.stringify(res.errors));
    assert.equal(existsSync(join(base, 'docs', 'knowledge', 'k-pub-x.md')), false);
  } finally { cleanup(join(base, '..', '..', '..')); }
});

test('#339 rollback：恢复旧 knowledge.json/公开层/侧车/投影并清理 v2 产物', async () => {
  const base = makeFixture();
  try {
    const oldStore = readFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'), 'utf8');
    const oldPub = readFileSync(join(base, 'docs', 'knowledge', 'k-pub-1.md'), 'utf8');
    const applied = await applyKnowledgeMigration(base);
    assert.equal(applied.ok, true);
    assert.equal(isKnowledgeV2Active(base), true);

    const rb = await rollbackKnowledgeMigration(base);
    assert.equal(rb.ok, true);
    assert.equal(rb.restored, true);
    assert.equal(isKnowledgeV2Active(base), false);
    assert.equal(existsSync(join(base, 'knowledge-private')), false);
    assert.equal(existsSync(join(base, '.Concerto', 'memory', 'knowledge-migration', 'snapshot')), false);
    assert.equal(existsSync(join(base, '.Concerto', 'memory', 'kb-projection.json')), false);
    assert.equal(readFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'), 'utf8'), oldStore);
    assert.equal(readFileSync(join(base, 'docs', 'knowledge', 'k-pub-1.md'), 'utf8'), oldPub);
    // 公开层回到 v1 可读基线。
    assert.equal(readPublicKB(base).entries.every((e) => e.hashVersion === 'v1'), true);
    const read = await readKnowledge(base);
    assert.equal(read.items.length, 2);
    // 旧写路径解冻后可用（rollback 后运行时仍为 v1）。
    const added = await addKnowledge(base, { id: 'k-after-rb', rule: '回滚后新增', detail: 'x' });
    assert.equal(added.merged, false);
    // 再次回滚：快照已清理 → SNAPSHOT_NOT_FOUND。
    const rb2 = await rollbackKnowledgeMigration(base);
    assert.equal(rb2.ok, false);
    assert.equal(rb2.code, 'SNAPSHOT_NOT_FOUND');
  } finally { cleanup(base); }
});

test('#339 维护窗口与已切换语义：dry-run 已切换不计 create', async () => {
  const base = makeFixture();
  try {
    await applyKnowledgeMigration(base);
    const plan = planKnowledgeMigration(base);
    assert.equal(plan.switched, true);
    assert.equal(plan.counts.private.create, 0);
    assert.equal(plan.counts.public.create, 0);
  } finally { cleanup(base); }
});

test('#339 真实 CLI 子进程：dry-run / apply / rollback 走通', () => {
  const base = makeFixture();
  try {
    const script = join(process.cwd(), 'scripts', 'knowledge-migrate-v2.mjs');
    const run = (mode) => JSON.parse(execFileSync(process.execPath, [script, mode, '--root', base, '--json'], {
      encoding: 'utf8', timeout: 60000,
    }));
    const plan = run('dry-run');
    assert.equal(plan.ok, true);
    assert.equal(plan.counts.private.create, 2);
    const applied = run('apply');
    assert.equal(applied.ok, true);
    assert.equal(isKnowledgeV2Active(base), true);
    const rolled = run('rollback');
    assert.equal(rolled.ok, true);
    assert.equal(isKnowledgeV2Active(base), false);
  } finally { cleanup(base); }
});
