// #339：S4 一次性迁移与切换验收用例（设计稿 §4.2.1 / §4.3.3 / §7 / §8 S4）。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyKnowledgeMigration, finalizeKnowledgeMigration, planKnowledgeMigration, rollbackKnowledgeMigration,
} from '../lib/concerto-knowledge-migration.js';
import {
  addKnowledge, knowledgeStoreLockPath, normalizeKnowledgeItem, readKnowledge, writeStore,
} from '../lib/concerto-knowledge-store.js';
import { entryHashV2, fileDigest, parseEntry, stringifyEntry, validateEntry } from '../lib/concerto-entry-codec.js';
import {
  hashPublicEntry, canonicalPublicEntry, readPublicKB, writePublicEntry, reconcilePublicKB,
} from '../lib/concerto-public-kb.js';
import { privateEntryPath, readPrivateEntry, applyExternalTextUnlocked, withPrivateStoreLock } from '../lib/concerto-md-store-port.js';
import { entrySidecarPath, readEntrySidecar } from '../lib/concerto-knowledge-sidecar.js';
import {
  isKnowledgeV2Active, itemToV2, v2ToItem, v2SwitchPath, writeV2PrivateStore,
} from '../lib/concerto-knowledge-v2.js';
import { withFileLock } from '../lib/fs-lock.js';
import { recordKnowledgeFeedback, addNegativeKnowledge } from '../lib/concerto-knowledge-loop.js';
import { harvestAndStore } from '../lib/concerto-experience.js';
import { isLinkedWorktreeDir } from '../lib/concerto-ledger-root.js';
import {
  appendVerifyRecord, validateVerifyRefs, verifyTargetHash, VERIFY_RUNNER_ID,
} from '../lib/concerto-verify-records.js';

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
    const defaultNoWindow = await applyKnowledgeMigration(base);
    assert.equal(defaultNoWindow.ok, false);
    assert.equal(defaultNoWindow.code, 'MAINTENANCE_WINDOW_REQUIRED');

    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true, now: '2026-12-23T00:00:00.000Z' });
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

    // 切换后高层 addKnowledge 路由到 v2 写入：旧 knowledge.json 文件不再被写，新条目落 v2 私有库。
    const legacyTextBefore = readFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'), 'utf8');
    const added = await addKnowledge(base, { id: 'new-id', rule: 'r', detail: 'd' });
    assert.equal(added.merged, false);
    const fbBefore = readPrivateEntry(base, 'k-fallback', { mainRoot: base });
    assert.equal(fbBefore.ok, true);
    assert.equal(fbBefore.sidecar.version, 1);
    const afterAdd = await readKnowledge(base);
    assert.ok(afterAdd.items.some((i) => i.id === added.item.id));
    assert.ok(existsSync(join(base, 'knowledge-private', `${added.item.id}.md`)));
    // 无关条目（空串 solution 的 k-fallback）不应因写入新条目被重写/涨版本。
    const fbAfter = readPrivateEntry(base, 'k-fallback', { mainRoot: base });
    assert.equal(fbAfter.sidecar.version, 1);
    assert.equal(readFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'), 'utf8'), legacyTextBefore);

    // 重跑幂等：无新增写入、hash 不变。
    const snapshotBefore = treeDigest(join(base, 'knowledge-private'));
    const again = await applyKnowledgeMigration(base, { maintenanceWindow: true });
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
    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true);
    assert.equal(isKnowledgeV2Active(base), true);

    const rb = await rollbackKnowledgeMigration(base, { maintenanceWindow: true });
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
    const rb2 = await rollbackKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(rb2.ok, false);
    assert.equal(rb2.code, 'SNAPSHOT_NOT_FOUND');
  } finally { cleanup(base); }
});

test('#339 维护窗口与已切换语义：dry-run 已切换不计 create', async () => {
  const base = makeFixture();
  try {
    await applyKnowledgeMigration(base, { maintenanceWindow: true });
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
    const run = (mode, extra = []) => JSON.parse(execFileSync(process.execPath, [script, mode, '--root', base, ...extra, '--json'], {
      encoding: 'utf8', timeout: 60000,
    }));
    const plan = run('dry-run');
    assert.equal(plan.ok, true);
    assert.equal(plan.counts.private.create, 2);
    let refused;
    try { run('apply'); assert.fail('apply 缺 --maintenance-window 应退出 1'); } catch (err) {
      refused = JSON.parse(err.stdout);
    }
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'MAINTENANCE_WINDOW_REQUIRED');
    const applied = run('apply', ['--maintenance-window']);
    assert.equal(applied.ok, true);
    assert.equal(isKnowledgeV2Active(base), true);
    const rolled = run('rollback', ['--maintenance-window']);
    assert.equal(rolled.ok, true);
    assert.equal(isKnowledgeV2Active(base), false);
  } finally { cleanup(base); }
});

function gitRun(cwd, args) {
  return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('#339 level 口径：缺失默认 workspace（私有）、显式 repo 无公开 canonical 阻塞、非法 level 阻塞', async () => {
  const base = makeBase();
  try {
    const missingItem = {
      id: 'k-level-missing', rule: '缺失 level 的存量条目', detail: '',
      status: 'active', kind: 'problem', repos: ['org/repo'],
      createdAt: '2026-01-01T00:00:00.000Z',
      problem: { symptom: 's', rootCause: 'c', solution: 'sol' },
    };
    const wsItem = {
      id: 'k-level-ws', rule: '显式 workspace 条目', detail: '',
      status: 'active', kind: 'fact', level: 'workspace', repos: ['org/repo'],
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const repoItem = {
      id: 'k-level-repo', rule: '显式 repo 条目但无公开 canonical', detail: '',
      status: 'active', kind: 'fact', level: 'repo', repos: ['org/repo'],
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    writeFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'),
      `${JSON.stringify({ version: 1, items: [missingItem, wsItem, repoItem] }, null, 2)}\n`);

    const blockedPlan = planKnowledgeMigration(base);
    assert.equal(blockedPlan.ok, false);
    assert.ok(blockedPlan.private.conflicts.some(
      (c) => c.id === 'k-level-repo' && c.code === 'PRIVATE_REPO_LEVEL_WITHOUT_PUBLIC_CANONICAL',
    ), JSON.stringify(blockedPlan.private.conflicts));
    const blockedApply = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(blockedApply.ok, false);
    assert.equal(blockedApply.code, 'MIGRATION_BLOCKED');
    assert.equal(isKnowledgeV2Active(base), false);
    assert.equal(existsSync(join(base, 'knowledge-private')), false);

    // 人工确认后把显式 repo 改为 workspace（或删掉）才可迁移；缺失 level 按 workspace 落私有库。
    writeFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'),
      `${JSON.stringify({ version: 1, items: [missingItem, wsItem] }, null, 2)}\n`);
    const missingHashBefore = verifyTargetHash(normalizeKnowledgeItem(missingItem, { fromStore: true }));
    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    const recMissing = readPrivateEntry(base, 'k-level-missing', { mainRoot: base });
    assert.equal(recMissing.ok, true, JSON.stringify(recMissing.errors ?? recMissing));
    assert.equal(recMissing.entry.level, 'workspace');
    // 往返后读回仍保留「原本缺省」的形状，验证 hash 与迁移前一致（不因默认填充而漂移）。
    assert.equal(
      verifyTargetHash(normalizeKnowledgeItem(v2ToItem(recMissing.entry, recMissing.sidecar, recMissing.body), { fromStore: true })),
      missingHashBefore,
    );
    const after = (await readKnowledge(base)).items;
    const missing = after.find((i) => i.id === 'k-level-missing');
    assert.equal(missing.level, undefined);
    assert.equal(after.find((i) => i.id === 'k-level-ws').level, 'workspace');
  } finally { cleanup(base); }

  const bad = makeBase();
  try {
    writeFileSync(join(bad, '.Concerto', 'memory', 'knowledge.json'), `${JSON.stringify({
      version: 1,
      items: [{ id: 'k-bad-level', rule: '非法 level', detail: '', level: 'global', createdAt: '2026-01-01T00:00:00.000Z' }],
    }, null, 2)}\n`);
    const plan = planKnowledgeMigration(bad);
    assert.equal(plan.ok, false);
    assert.ok(plan.private.blocked.some((b) => b.code === 'INVALID_LEVEL'), JSON.stringify(plan.private.blocked));
    const res = await applyKnowledgeMigration(bad, { maintenanceWindow: true });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'MIGRATION_BLOCKED');
  } finally { cleanup(bad); }
});

test('#339 私有/公开同 id：公开侧车写入合并保留私有 hits/feedback/source，repo 本地条目转 stale', async () => {
  const base = makeBase();
  try {
    writeFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'), `${JSON.stringify({
      version: 1,
      items: [{
        id: 'k-pub-1', rule: '同 id 本地条目', detail: '本地正文',
        status: 'active', kind: 'problem', level: 'repo', repos: ['org/repo'],
        hits: 7,
        feedback: { hits: 4, failures: 2, lastHitAt: '2026-01-05T00:00:00.000Z' },
        source: [{ repo: 'org/repo', issue: '#99', role: 'worker', at: '2026-01-04T00:00:00.000Z' }],
        createdAt: '2026-01-01T00:00:00.000Z',
      }],
    }, null, 2)}\n`);
    writeLegacyPublic(base, 'k-pub-1', legacyPublicMeta('k-pub-1'));

    const plan = planKnowledgeMigration(base);
    assert.equal(plan.ok, true, JSON.stringify(plan.blocked));
    assert.ok(plan.private.conflicts.some((c) => c.code === 'PRIVATE_PUBLIC_ID_CONFLICT'));

    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    const rec = readPrivateEntry(base, 'k-pub-1', { mainRoot: base });
    assert.equal(rec.ok, true, JSON.stringify(rec.errors ?? rec));
    assert.equal(rec.entry.status, 'stale');
    assert.equal(rec.entry.level, 'workspace');
    assert.equal(rec.sidecar.conflict, 'repo-canonical');
    assert.equal(rec.sidecar.hits, 7);
    assert.deepEqual(rec.sidecar.feedback, { hits: 4, failures: 2, lastHitAt: '2026-01-05T00:00:00.000Z' });
    assert.equal(rec.sidecar.source[0].issue, '#99');
    // 公开迁移写入的 lastVerifiedAt 仍在，且没有覆盖私有侧车字段。
    assert.equal(rec.sidecar.lastVerifiedAt, '2026-01-03T00:00:00.000Z');
    const pub = readPublicKB(base).entries.find((e) => e.entry.id === 'k-pub-1');
    assert.equal(pub.hashVersion, 'v2');
  } finally { cleanup(base); }
});

test('#339 solution 空串往返保持空串：不回退 detail，也不丢 problem', () => {
  const item = normalizeKnowledgeItem({
    id: 'k-empty-solution', rule: '空 solution', detail: 'fallback detail',
    problem: { symptom: 's', solution: '' }, createdAt: '2026-01-01T00:00:00.000Z',
  }, { fromStore: true });
  assert.equal(item.problem.solution, '');
  const converted = itemToV2(item);
  assert.equal(converted.entry.solution, '');
  assert.equal(converted.body, 'fallback detail');
  const back = normalizeKnowledgeItem(
    v2ToItem(converted.entry, converted.machine, converted.body), { fromStore: true },
  );
  assert.equal(back.detail, 'fallback detail');
  assert.equal(back.problem.solution, '');
  assert.equal(back.problem.symptom, 's');
});

test('#339 worktree 拒绝闸：真实 linked worktree 上 plan/apply/rollback 均拒，主工作区零改动', async () => {
  const main = mkdtempSync(join(tmpdir(), 'kb-mig-git-'));
  const wt = join(main, '.Concerto', 'worktrees', 'issue-1');
  try {
    gitRun(main, ['init', '-b', 'main']);
    mkdirSync(join(main, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(main, 'docs', 'knowledge'), { recursive: true });
    writeFileSync(join(main, '.Concerto', 'memory', 'knowledge.json'),
      `${JSON.stringify({ version: 1, items: [fullLegacyItem()] }, null, 2)}\n`);
    writeLegacyPublic(main, 'k-pub-1', legacyPublicMeta('k-pub-1'));
    gitRun(main, ['add', '-A']);
    gitRun(main, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);
    gitRun(main, ['worktree', 'add', '--detach', wt, 'HEAD']);

    const plan = planKnowledgeMigration(wt);
    assert.equal(plan.ok, false);
    assert.equal(plan.code, 'MIGRATION_REQUIRES_MAIN_WORKTREE');
    const applied = await applyKnowledgeMigration(wt, { maintenanceWindow: true });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'MIGRATION_REQUIRES_MAIN_WORKTREE');
    const rolled = await rollbackKnowledgeMigration(wt, { maintenanceWindow: true });
    assert.equal(rolled.ok, false);
    assert.equal(rolled.code, 'MIGRATION_REQUIRES_MAIN_WORKTREE');
    assert.equal(isKnowledgeV2Active(main), false);
    assert.equal(existsSync(join(main, 'knowledge-private')), false);

    // 主工作树的子目录不是 linked worktree：plan/apply 都放行（此前被误判为副本）。
    mkdirSync(join(main, 'lib'), { recursive: true });
    const subPlan = planKnowledgeMigration(join(main, 'lib'));
    assert.equal(subPlan.ok, true, JSON.stringify(subPlan.blocked ?? subPlan));
    assert.equal(subPlan.code, undefined);
    const subApply = await applyKnowledgeMigration(join(main, 'lib'), { maintenanceWindow: true });
    assert.equal(subApply.ok, true, JSON.stringify(subApply.errors ?? subApply));
    assert.equal(subApply.pending, true, 'git 仓有公开写入 → 走 pending 等提交后 finalize，不是被误判成副本');
  } finally {
    try { gitRun(main, ['worktree', 'remove', '--force', wt]); } catch { /* 清理失败不盖住断言 */ }
    cleanup(main);
  }
});

test('#339 真 git 仓：apply 回执要求提交迁移产物；commit 后 readPublicKB/reconcile/dry-run 按 v2 处理', async () => {
  const main = mkdtempSync(join(tmpdir(), 'kb-mig-pubgit-'));
  try {
    gitRun(main, ['init', '-b', 'main']);
    mkdirSync(join(main, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(main, 'docs', 'knowledge'), { recursive: true });
    writeFileSync(join(main, '.Concerto', 'memory', 'knowledge.json'), `${JSON.stringify({
      version: 1,
      items: [{ id: 'k-local-git', rule: '本地条目', detail: '本地正文', createdAt: '2026-01-01T00:00:00.000Z' }],
    }, null, 2)}\n`);
    writeLegacyPublic(main, 'k-pub-git', legacyPublicMeta('k-pub-git'));
    gitRun(main, ['add', '-A']);
    gitRun(main, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'legacy']);

    const applied = await applyKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(applied.pending, true);
    assert.equal(applied.publicCommitRequired, true);
    assert.ok(applied.warnings.some((w) => w.code === 'PENDING_FINALIZE'));
    // pending 期间运行时仍完整走 v1（未写 switch），readPublicKB 仍读 git HEAD 的 v1 快照。
    assert.equal(isKnowledgeV2Active(main), false);
    assert.ok(readPublicKB(main).entries.every((e) => e.hashVersion === 'v1'));
    const early = await finalizeKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(early.ok, false);
    assert.equal(early.code, 'PUBLIC_MIGRATION_NOT_COMMITTED');
    assert.equal(isKnowledgeV2Active(main), false);
    const again = await applyKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(again.ok, true);
    assert.equal(again.pending, true);
    assert.equal(again.alreadyPending, true);

    gitRun(main, ['add', 'docs/knowledge']);
    gitRun(main, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'migrate v2']);
    const kb = readPublicKB(main);
    assert.equal(kb.entries.length, 1);
    const pub = kb.entries[0];
    assert.equal(pub.hashVersion, 'v2');
    assert.equal(pub.valid, true);
    assert.match(pub.hash, /^v2:[0-9a-f]{16}$/);
    const finalized = await finalizeKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(finalized.ok, true, JSON.stringify(finalized.errors ?? finalized));
    assert.equal(finalized.finalized, true);
    assert.equal(isKnowledgeV2Active(main), true);
    assert.equal(existsSync(join(main, '.Concerto', 'memory', 'knowledge-migration', 'pending.json')), false);

    const plan = planKnowledgeMigration(main);
    assert.equal(plan.ok, true, JSON.stringify(plan.blocked));
    assert.equal(plan.switched, true);
    assert.equal(plan.public.entries[0].hashVersion, 'v2');
    assert.equal(plan.public.entries[0].action, 'skip');
    assert.equal(plan.conflicts.length, 0);

    const rec = await reconcilePublicKB(main);
    assert.equal(rec.ok, true, JSON.stringify(rec.errors ?? rec));
    assert.equal(rec.conflicts.length, 0);
    assert.ok(!rec.warnings.some((w) => w.code === 'HASH_VERSION_MISMATCH'));
    assert.deepEqual(rec.projection.find((p) => p.id === 'k-pub-git'), { id: 'k-pub-git', hash: pub.hash });
  } finally { cleanup(main); }
});

test('#339 未写 switch 前中断恢复：删掉侧车与 switch 重跑 apply 按 id 补齐机器字段；高层写/负结果/反馈/采集走 v2', async () => {
  const base = makeFixture();
  try {
    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true);
    rmSync(entrySidecarPath(base, 'k-full-1'), { force: true });
    rmSync(v2SwitchPath(base), { force: true });
    const again = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(again.ok, true, JSON.stringify(again.errors ?? again));
    const sc = readEntrySidecar(base, 'k-full-1');
    assert.equal(sc.hits, 3);
    assert.equal(sc.feedback.hits, 2);
    assert.equal(sc.feedback.failures, 1);
    assert.equal(sc.promotion.state, 'candidate');
    assert.equal(isKnowledgeV2Active(base), true);

    const fb = await recordKnowledgeFeedback(base, 'k-full-1', { outcome: 'hit' });
    assert.equal(fb.ok, true, JSON.stringify(fb));
    assert.equal(readEntrySidecar(base, 'k-full-1').feedback.hits, 3);
    const neg = await addNegativeKnowledge(base, { query: '迁移后负结果', evidence: 'x' });
    assert.equal(neg.ok, true, JSON.stringify(neg));
    const harvested = await harvestAndStore(base, {
      text: '- [经验] 迁移后采集仍落 v2 #mig @nongate:机器判不了',
      issue: '339', role: 'worker', repos: ['lib'], folders: ['lib'],
    });
    assert.equal(harvested.added, 1);
    const items = (await readKnowledge(base)).items;
    assert.ok(items.some((i) => i.rule.includes('迁移后采集仍落 v2')));
    assert.ok(items.some((i) => i.negative?.query === '迁移后负结果'));
  } finally { cleanup(base); }
});

test('#339 已切换后 apply 为纯 no-op：删侧车不再补齐', async () => {
  const base = makeFixture();
  try {
    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true);
    const sidecar = entrySidecarPath(base, 'k-full-1');
    rmSync(sidecar, { force: true });
    const again = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(again.ok, true);
    assert.equal(again.applied, false);
    assert.equal(again.alreadySwitched, true);
    assert.equal(existsSync(sidecar), false);
  } finally { cleanup(base); }
});

test('#339 迁移 status 派生与运行时同源：真实成功 VerifyRecord 迁移后仍 verified', async () => {
  const base = makeBase();
  try {
    const legacy = {
      id: 'k-verified-mig', rule: '已验证条目', detail: '验证正文',
      tags: ['gate', 'lesson'], repos: ['org/repo'],
      status: 'verified', verifyRefs: ['v-mig-verified'], createdAt: '2026-01-01T00:00:00.000Z',
      kind: 'problem', level: 'workspace',
      problem: { symptom: 'S', rootCause: 'C', solution: 'SOL' },
      scope: { repos: ['org/repo'], folders: ['lib'], roles: ['worker'] },
    };
    const normalized = normalizeKnowledgeItem(legacy, { fromStore: true });
    appendVerifyRecord(base, {
      id: 'v-mig-verified', runner: VERIFY_RUNNER_ID, exitCode: 0,
      targetId: legacy.id, targetHash: verifyTargetHash(normalized),
      command: 'npm test', at: '2026-01-02T00:00:00.000Z',
    });
    writeFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'),
      `${JSON.stringify({ version: 1, items: [legacy] }, null, 2)}\n`);

    const plan = planKnowledgeMigration(base);
    assert.equal(plan.ok, true, JSON.stringify(plan.blocked));
    const planned = plan.private.entries.find((e) => e.id === legacy.id);
    assert.equal(planned.declaredStatus, 'verified');
    assert.equal(planned.derivedStatus, 'verified');

    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    const rec = readPrivateEntry(base, legacy.id, { mainRoot: base });
    assert.equal(rec.ok, true);
    assert.equal(rec.entry.status, 'verified');
    const item = normalizeKnowledgeItem(v2ToItem(rec.entry, rec.sidecar, rec.body), { fromStore: true });
    assert.equal(item.status, 'verified');
    assert.equal(validateVerifyRefs(base, item.verifyRefs, {
      id: item.id, hash: verifyTargetHash(item),
    }).ok, true);
    const read = (await readKnowledge(base)).items.find((i) => i.id === legacy.id);
    assert.equal(read.status, 'verified');
  } finally { cleanup(base); }
});

test('#339 rollback 保留 apply 前已有私有 v2 文件', async () => {
  const base = makeFixture();
  try {
    const privDir = join(base, 'knowledge-private');
    mkdirSync(privDir, { recursive: true });
    const preexisting = join(privDir, 'k-preexisting.md');
    const preText = '---\n{"formatVersion":1,"id":"k-preexisting","type":"fact","level":"workspace","status":"active","title":"已有私有文件"}\n---\n旧私有正文\n';
    writeFileSync(preexisting, preText);

    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(existsSync(preexisting), true);

    const rb = await rollbackKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(rb.ok, true);
    assert.equal(existsSync(preexisting), true);
    assert.equal(readFileSync(preexisting, 'utf8'), preText);
    // apply 新写的私有条目被清理，只留 apply 前已有的文件。
    assert.deepEqual(
      readdirSync(privDir).filter((n) => n.endsWith('.md')).sort(),
      ['k-preexisting.md'],
    );
  } finally { cleanup(base); }
});

test('#339 env/repos 多来源不一致：迁移前显式阻塞，不可逆合并前人工确认', async () => {
  const envBase = makeBase();
  try {
    writeFileSync(join(envBase, '.Concerto', 'memory', 'knowledge.json'), `${JSON.stringify({
      version: 1,
      items: [{
        id: 'k-env-conflict', rule: 'env 冲突条目', detail: '',
        env: { os: 'win' }, problem: { symptom: 's', env: { os: 'linux' } },
        createdAt: '2026-01-01T00:00:00.000Z',
      }],
    }, null, 2)}\n`);
    const plan = planKnowledgeMigration(envBase);
    assert.equal(plan.ok, false);
    assert.ok(plan.private.conflicts.some((c) => c.code === 'ENV_SOURCE_CONFLICT'), JSON.stringify(plan.private.conflicts));
    const applied = await applyKnowledgeMigration(envBase, { maintenanceWindow: true });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'MIGRATION_BLOCKED');
    assert.equal(isKnowledgeV2Active(envBase), false);
    assert.equal(existsSync(join(envBase, 'knowledge-private')), false);
  } finally { cleanup(envBase); }

  const repoBase = makeBase();
  try {
    writeFileSync(join(repoBase, '.Concerto', 'memory', 'knowledge.json'), `${JSON.stringify({
      version: 1,
      items: [{
        id: 'k-repo-conflict', rule: 'repos 冲突条目', detail: '',
        repos: ['org/a'], scope: { repos: ['org/b'] },
        createdAt: '2026-01-01T00:00:00.000Z',
      }],
    }, null, 2)}\n`);
    const plan = planKnowledgeMigration(repoBase);
    assert.equal(plan.ok, false);
    assert.ok(plan.private.conflicts.some((c) => c.code === 'REPOS_SOURCE_CONFLICT'), JSON.stringify(plan.private.conflicts));
    const applied = await applyKnowledgeMigration(repoBase, { maintenanceWindow: true });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'MIGRATION_BLOCKED');
  } finally { cleanup(repoBase); }
});

test('#339 维护窗口在飞写入检测：RUNNING 单与未超龄锁阻塞，超龄锁放行', async () => {
  const base = makeFixture();
  try {
    mkdirSync(join(base, '.Concerto'), { recursive: true });
    writeFileSync(join(base, '.Concerto', 'issues.json'), `${JSON.stringify({
      version: 1, issues: [{ id: '9', status: 'RUNNING', title: '在飞单' }],
    }, null, 2)}\n`);
    const blocked = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'MAINTENANCE_WINDOW_IN_FLIGHT');
    assert.equal(blocked.inFlightIssues[0].id, '9');
    assert.equal(isKnowledgeV2Active(base), false);
    rmSync(join(base, '.Concerto', 'issues.json'), { force: true });

    const lockDir = join(base, '.Concerto', 'memory', 'locks');
    mkdirSync(lockDir, { recursive: true });
    const lockFile = join(lockDir, 'other.lock');
    writeFileSync(lockFile, 'busy');
    const blockedByLock = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(blockedByLock.ok, false);
    assert.equal(blockedByLock.code, 'MAINTENANCE_WINDOW_IN_FLIGHT');
    assert.ok(blockedByLock.inFlightLocks.some((l) => l.name === 'other.lock'));

    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(lockFile, old, old);
    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(applied.maintenanceWindow.declared, true);
    assert.equal(isKnowledgeV2Active(base), true);
  } finally { cleanup(base); }
});

test('#339 git 仓 pending 期间 rollback：清 pending、恢复公开层 v1、不激活 v2', async () => {
  const main = mkdtempSync(join(tmpdir(), 'kb-mig-pending-rb-'));
  try {
    gitRun(main, ['init', '-b', 'main']);
    mkdirSync(join(main, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(main, 'docs', 'knowledge'), { recursive: true });
    writeFileSync(join(main, '.Concerto', 'memory', 'knowledge.json'), `${JSON.stringify({
      version: 1,
      items: [{ id: 'k-local-rb', rule: '本地条目', detail: '本地正文', createdAt: '2026-01-01T00:00:00.000Z' }],
    }, null, 2)}\n`);
    const pubFile = writeLegacyPublic(main, 'k-pub-rb', legacyPublicMeta('k-pub-rb'));
    const pubV1 = readFileSync(pubFile, 'utf8');
    gitRun(main, ['add', '-A']);
    gitRun(main, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'legacy']);

    const applied = await applyKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(applied.pending, true);
    assert.equal(existsSync(join(main, '.Concerto', 'memory', 'knowledge-migration', 'pending.json')), true);
    assert.equal(isKnowledgeV2Active(main), false);

    const rb = await rollbackKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(rb.ok, true, JSON.stringify(rb.errors ?? rb));
    assert.equal(existsSync(join(main, '.Concerto', 'memory', 'knowledge-migration', 'pending.json')), false);
    assert.equal(isKnowledgeV2Active(main), false);
    assert.equal(readFileSync(pubFile, 'utf8'), pubV1);
    assert.equal(existsSync(join(main, 'knowledge-private')), false);
    const plan = planKnowledgeMigration(main);
    assert.equal(plan.switched, false);
  } finally { cleanup(main); }
});

test('#339 v1Shape 往返 hash 保真：单 errorSignature/顶层 env/顶层 repos/双症状+空 solution/CRLF detail/缺省 kind+level', () => {
  const raws = [
    {
      id: 'k-shape-esig', rule: '单 errorSignature', detail: '', kind: 'problem',
      problem: { symptom: 'S', errorSignature: 'ES' }, createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'k-shape-env', rule: '顶层 env', detail: '', env: { os: 'win', node: '22' },
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'k-shape-repos', rule: '顶层 repos', detail: '', repos: ['org/repo'],
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'k-shape-sol', rule: '双症状+空 solution', detail: 'fallback',
      problem: { symptoms: ['a', 'b'], solution: '' }, createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'k-shape-crlf', rule: 'CRLF detail', detail: '第一行\r\n第二行',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'k-shape-nosol', rule: '无 solution 回退 detail',
      detail: 'fallback detail', problem: { symptom: 'S' },
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'k-shape-combo', rule: '组合形状',
      detail: '组合\r\n正文', tags: ['gate', 'lesson'], repos: ['org/repo'],
      env: { os: 'win' }, fingerprint: { gateId: 'g1', errorCode: 'E9' },
      source: [{ repo: 'org/repo', issue: '#339', role: 'worker', at: '2026-01-01T00:00:00.000Z' }],
      kind: 'problem',
      problem: { symptom: 'S', errorSignature: 'E', rootCause: 'C', solution: 'SOL' },
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'k-shape-absent', rule: '缺省 kind 与 level', detail: '',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'k-shape-repos-split', rule: 'repos 与 scope.repos 不同', detail: '',
      repos: ['org/repo'], scope: { repos: ['org/other'] },
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ];
  for (const raw of raws) {
    const normalized = normalizeKnowledgeItem(raw, { fromStore: true });
    const converted = itemToV2(normalized);
    const viaPlain = v2ToItem(converted.entry, converted.machine, converted.body);
    const back = normalizeKnowledgeItem(viaPlain, { fromStore: true });
    assert.equal(
      verifyTargetHash(back), verifyTargetHash(normalized),
      `${raw.id}: shape 往返后验证 hash 不一致`,
    );
  }
  const combo = normalizeKnowledgeItem(raws.find((r) => r.id === 'k-shape-combo'), { fromStore: true });
  const comboV2 = itemToV2(combo);
  const changed = normalizeKnowledgeItem(
    v2ToItem(comboV2.entry, comboV2.machine, `${comboV2.body}\n真实改动一行`), { fromStore: true },
  );
  assert.notEqual(verifyTargetHash(changed), verifyTargetHash(combo), '内容真改动后验证 hash 必须变化');
});

function makeGitFixture(prefix) {
  const main = mkdtempSync(join(tmpdir(), prefix));
  gitRun(main, ['init', '-b', 'main']);
  mkdirSync(join(main, '.Concerto', 'memory'), { recursive: true });
  mkdirSync(join(main, 'docs', 'knowledge'), { recursive: true });
  writeFileSync(join(main, '.Concerto', 'memory', 'knowledge.json'), `${JSON.stringify({
    version: 1,
    items: [{ id: 'k-pending-1', rule: '本地条目', detail: '本地正文', createdAt: '2026-01-01T00:00:00.000Z' }],
  }, null, 2)}\n`);
  writeLegacyPublic(main, 'k-pub-pending', legacyPublicMeta('k-pub-pending'));
  gitRun(main, ['add', '-A']);
  gitRun(main, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'legacy']);
  return main;
}

test('#339 pending 期间旧写路径拒写 MIGRATION_PENDING；finalize 后写恢复', async () => {
  const main = makeGitFixture('kb-mig-freeze-');
  try {
    const applied = await applyKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(applied.pending, true);
    assert.equal(isKnowledgeV2Active(main), false);
    const legacyFile = join(main, '.Concerto', 'memory', 'knowledge.json');
    const legacyBefore = readFileSync(legacyFile, 'utf8');
    await assert.rejects(
      addKnowledge(main, { id: 'k-while-pending', rule: 'pending 期间写', detail: 'x' }),
      (err) => err?.code === 'MIGRATION_PENDING',
    );
    await assert.rejects(
      writeStore(main, { version: 1, items: [] }),
      (err) => err?.code === 'MIGRATION_PENDING',
    );
    assert.equal(readFileSync(legacyFile, 'utf8'), legacyBefore);

    gitRun(main, ['add', 'docs/knowledge']);
    gitRun(main, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'migrate v2']);
    const finalized = await finalizeKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(finalized.ok, true, JSON.stringify(finalized.errors ?? finalized));
    assert.equal(isKnowledgeV2Active(main), true);
    const added = await addKnowledge(main, { id: 'k-after-finalize', rule: 'finalize 后新增', detail: 'y' });
    assert.equal(added.merged, false);
    const items = (await readKnowledge(main)).items;
    assert.ok(items.some((i) => i.id === added.item.id));
    assert.equal(readFileSync(legacyFile, 'utf8'), legacyBefore);
  } finally { cleanup(main); }
});

test('#339 pending 期间外部改 knowledge.json：finalize 拒 LEGACY_STORE_CHANGED，switch 未切，rollback 后写恢复', async () => {
  const main = makeGitFixture('kb-mig-srcdiff-');
  try {
    const applied = await applyKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(applied.pending, true);
    const legacyFile = join(main, '.Concerto', 'memory', 'knowledge.json');
    const original = readFileSync(legacyFile, 'utf8');
    const changed = JSON.parse(original);
    changed.items.push({ id: 'k-manual', rule: '人工改旧库', detail: 'x', createdAt: '2026-01-02T00:00:00.000Z' });
    writeFileSync(legacyFile, `${JSON.stringify(changed, null, 2)}\n`);

    gitRun(main, ['add', 'docs/knowledge']);
    gitRun(main, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'migrate v2']);
    const rejected = await finalizeKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'LEGACY_STORE_CHANGED');
    assert.equal(isKnowledgeV2Active(main), false);
    assert.equal(existsSync(join(main, '.Concerto', 'memory', 'knowledge-migration', 'pending.json')), true);

    const rb = await rollbackKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(rb.ok, true, JSON.stringify(rb.errors ?? rb));
    assert.equal(isKnowledgeV2Active(main), false);
    assert.equal(readFileSync(legacyFile, 'utf8'), original);
    const added = await addKnowledge(main, { id: 'k-after-rb2', rule: 'rollback 后写恢复', detail: 'z' });
    assert.equal(added.merged, false);
    assert.ok((await readKnowledge(main)).items.some((i) => i.id === added.item.id));
  } finally { cleanup(main); }
});

test('#339 维护窗口锁扫描覆盖真实知识写锁：knowledge.json.lock 与 private-store.lock 持锁时 apply 被拒', async () => {
  const base = makeFixture();
  try {
    await withFileLock(knowledgeStoreLockPath(base), async () => {
      const res = await applyKnowledgeMigration(base, { maintenanceWindow: true });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'MAINTENANCE_WINDOW_IN_FLIGHT', JSON.stringify(res));
      assert.ok(res.inFlightLocks.some((l) => l.name === 'knowledge.json.lock'), JSON.stringify(res.inFlightLocks));
    });
    await withPrivateStoreLock(base, async () => {
      const res = await applyKnowledgeMigration(base, { maintenanceWindow: true });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'MAINTENANCE_WINDOW_IN_FLIGHT', JSON.stringify(res));
      assert.ok(res.inFlightLocks.some((l) => l.name.endsWith('private-store.lock')), JSON.stringify(res.inFlightLocks));
    });
    assert.equal(isKnowledgeV2Active(base), false);
  } finally { cleanup(base); }
});

test('#339 v2 写回不把已删 symptom 回灌：运行时写只保留传入条目', async () => {
  const base = makeBase();
  try {
    writeFileSync(v2SwitchPath(base), JSON.stringify({ version: 1, switchedAt: '2026-12-23T00:00:00.000Z' }));
    const baseItem = {
      id: 'k-sym', rule: '症状条目', detail: 'd',
      problem: { symptom: 'S1', errorSignature: 'S2' },
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    await writeV2PrivateStore(base, [baseItem]);
    const file = privateEntryPath(base, 'k-sym', { mainRoot: base });
    assert.match(readFileSync(file, 'utf8'), /"S1"/);
    // 人工删除/S1 收敛后的运行时写：传入条目只有 S2，不得把旧 S1 再塞回去。
    await writeV2PrivateStore(base, [{ ...baseItem, problem: { symptom: 'S2' } }]);
    assert.equal(readFileSync(file, 'utf8').includes('"S1"'), false, readFileSync(file, 'utf8'));
    const fb = await recordKnowledgeFeedback(base, 'k-sym', { outcome: 'hit' });
    assert.equal(fb.ok, true, JSON.stringify(fb));
    assert.equal(readFileSync(file, 'utf8').includes('"S1"'), false, readFileSync(file, 'utf8'));
  } finally { cleanup(base); }
});

test('#339 CLI 非 --json dry-run 在 linked worktree 输出可读拒绝信息而非 TypeError', () => {
  const main = makeGitFixture('kb-mig-cli-wt-');
  const wt = join(main, '.Concerto', 'worktrees', 'issue-1');
  try {
    gitRun(main, ['worktree', 'add', '--detach', wt, 'HEAD']);
    const script = join(process.cwd(), 'scripts', 'knowledge-migrate-v2.mjs');
    let failure;
    try {
      execFileSync(process.execPath, [script, 'dry-run', '--root', wt], {
        encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.fail('worktree dry-run 应退出 1');
    } catch (err) {
      failure = err;
    }
    assert.equal(failure.status, 1);
    const out = `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
    assert.ok(out.includes('MIGRATION_REQUIRES_MAIN_WORKTREE'), out);
    assert.equal(out.includes('TypeError'), false, out);
  } finally {
    try { gitRun(main, ['worktree', 'remove', '--force', wt]); } catch { /* 清理失败不盖住断言 */ }
    cleanup(main);
  }
});

test('#339 人工改 solution 不被 v1Shape 抑制：读回新值、反馈回写保留、verify hash 变化', async () => {
  const base = makeBase();
  try {
    writeFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'), `${JSON.stringify({
      version: 1,
      items: [{
        id: 'k-sol-edit', rule: '人工改 solution', detail: 'fallback detail',
        problem: { symptom: 'S' }, createdAt: '2026-01-01T00:00:00.000Z',
      }],
    }, null, 2)}\n`);
    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));

    // 迁移直读：旧条目没有自己的 solution，仍按缺省（不进 problem.solution）。
    const before = (await readKnowledge(base)).items.find((i) => i.id === 'k-sol-edit');
    assert.equal(before.problem?.solution, undefined);
    const beforeHash = verifyTargetHash(before);

    // 人工把 v2 条目的 solution 改离 detail（外部编辑 → ingress 采纳）。
    const file = privateEntryPath(base, 'k-sol-edit', { mainRoot: base });
    const parsed = parseEntry(readFileSync(file, 'utf8'), { filename: 'k-sol-edit.md' });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.entry.solution, 'fallback detail');
    const edited = stringifyEntry({ ...parsed.entry, solution: '人工解法' }, parsed.body);
    writeFileSync(file, edited);
    const adopted = await withPrivateStoreLock(base, () => applyExternalTextUnlocked(base, {
      filename: 'k-sol-edit.md', text: edited, now: '2026-12-23T02:00:00.000Z', mainRoot: base,
    }), { mainRoot: base });
    assert.equal(adopted.ok, true, JSON.stringify(adopted));

    const read = (await readKnowledge(base)).items.find((i) => i.id === 'k-sol-edit');
    assert.equal(read.problem?.solution, '人工解法', '人工改离 detail 后必须读回，不再按缺省抑制');
    assert.notEqual(verifyTargetHash(read), beforeHash, 'solution 改动后 verify hash 必须变化');

    // 反馈回写（读-改-写）不得把人工 solution 覆盖回 detail。
    const fb = await recordKnowledgeFeedback(base, 'k-sol-edit', { outcome: 'hit' });
    assert.equal(fb.ok, true, JSON.stringify(fb));
    const after = (await readKnowledge(base)).items.find((i) => i.id === 'k-sol-edit');
    assert.equal(after.problem?.solution, '人工解法', '反馈回写不得把 solution 覆盖回 detail');
    assert.equal(readPrivateEntry(base, 'k-sol-edit', { mainRoot: base }).entry.solution, '人工解法');
    assert.equal(readEntrySidecar(base, 'k-sol-edit').feedback.hits, 1);
  } finally { cleanup(base); }
});

test('#339 pending 期间旧公开 v1 写路径拒写 MIGRATION_PENDING，rollback 后解冻', async () => {
  const main = makeGitFixture('kb-mig-pubfreeze-');
  try {
    const applied = await applyKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(applied.pending, true);
    const worktreeDir = join(main, '.Concerto', 'worktrees', 'issue-1');
    mkdirSync(worktreeDir, { recursive: true });
    const v1 = canonicalPublicEntry(legacyPublicMeta('k-pub-frozen'));

    const frozen = await writePublicEntry(worktreeDir, v1, { repo: 'org/repo', body: '' });
    assert.equal(frozen.ok, false);
    assert.ok(frozen.errors.some((e) => e.code === 'MIGRATION_PENDING'), JSON.stringify(frozen.errors));
    assert.equal(existsSync(join(worktreeDir, 'docs', 'knowledge', 'k-pub-frozen.md')), false);

    const rb = await rollbackKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(rb.ok, true, JSON.stringify(rb.errors ?? rb));
    const thawed = await writePublicEntry(worktreeDir, v1, { repo: 'org/repo', body: '' });
    assert.equal(
      thawed.errors.some((e) => e.code === 'MIGRATION_PENDING' || e.code === 'LEGACY_PUBLIC_PATH_FROZEN'),
      false,
      JSON.stringify(thawed.errors),
    );
  } finally { cleanup(main); }
});

test('#339 v2 写回乐观并发校验：快照后被外部编辑，writeStore 拒覆盖', async () => {
  const base = makeBase();
  try {
    writeFileSync(v2SwitchPath(base), JSON.stringify({ version: 1, switchedAt: '2026-12-23T00:00:00.000Z' }));
    await writeV2PrivateStore(base, [{
      id: 'k-race', rule: '并发条目', detail: '原正文', createdAt: '2026-01-01T00:00:00.000Z',
    }]);
    const store = await readKnowledge(base);
    assert.equal(store.items.length, 1);

    const file = privateEntryPath(base, 'k-race', { mainRoot: base });
    const edited = `${readFileSync(file, 'utf8')}\n外部新增正文。\n`;
    writeFileSync(file, edited);
    const adopted = await withPrivateStoreLock(base, () => applyExternalTextUnlocked(base, {
      filename: 'k-race.md', text: edited, now: '2026-12-23T03:00:00.000Z', mainRoot: base,
    }), { mainRoot: base });
    assert.equal(adopted.ok, true, JSON.stringify(adopted));

    // 旧快照上的写回必须被拒，不能覆盖外部编辑。
    store.items[0].detail = `${store.items[0].detail} 旧快照改动`;
    await assert.rejects(writeStore(base, store), (err) => err?.code === 'V2_CONCURRENT_EDIT');
    const after = readPrivateEntry(base, 'k-race', { mainRoot: base });
    assert.equal(after.body.includes('外部新增正文'), true, '外部编辑不得被旧快照覆盖');
    assert.equal(after.body.includes('旧快照改动'), false);
  } finally { cleanup(base); }
});

test('#339 finalize 崩溃恢复：switch 已写 pending 未删时重跑不二次切换并清 pending', async () => {
  const main = makeGitFixture('kb-mig-crash-');
  const pendingFile = join(main, '.Concerto', 'memory', 'knowledge-migration', 'pending.json');
  try {
    const applied = await applyKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(applied.pending, true);
    gitRun(main, ['add', 'docs/knowledge']);
    gitRun(main, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'migrate v2']);

    // 模拟 finalize 写完 switch、还没删 pending 时崩溃。
    const pending = JSON.parse(readFileSync(pendingFile, 'utf8'));
    const switchText = `${JSON.stringify(pending.switch, null, 2)}\n`;
    writeFileSync(v2SwitchPath(main), switchText);
    assert.equal(isKnowledgeV2Active(main), true);
    assert.equal(existsSync(pendingFile), true);

    const again = await finalizeKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(again.ok, true, JSON.stringify(again.errors ?? again));
    assert.equal(again.alreadySwitched, true);
    assert.equal(again.recoveredPending, true);
    assert.equal(existsSync(pendingFile), false);
    assert.equal(readFileSync(v2SwitchPath(main), 'utf8'), switchText, '重跑不得二次切换/改写 switch');
  } finally { cleanup(main); }
});

test('#339 switch 已写 pending 残留时 rollback 仍可回滚：清 switch/pending 并恢复旧层', async () => {
  const main = makeGitFixture('kb-mig-crash-rb-');
  const pendingFile = join(main, '.Concerto', 'memory', 'knowledge-migration', 'pending.json');
  try {
    const pubFile = join(main, 'docs', 'knowledge', 'k-pub-pending.md');
    const pubV1 = readFileSync(pubFile, 'utf8');
    const legacyFile = join(main, '.Concerto', 'memory', 'knowledge.json');
    const legacyV1 = readFileSync(legacyFile, 'utf8');
    const applied = await applyKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(applied.pending, true);
    gitRun(main, ['add', 'docs/knowledge']);
    gitRun(main, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'migrate v2']);

    const pending = JSON.parse(readFileSync(pendingFile, 'utf8'));
    writeFileSync(v2SwitchPath(main), `${JSON.stringify(pending.switch, null, 2)}\n`);
    assert.equal(isKnowledgeV2Active(main), true);

    const rb = await rollbackKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(rb.ok, true, JSON.stringify(rb.errors ?? rb));
    assert.equal(isKnowledgeV2Active(main), false);
    assert.equal(existsSync(pendingFile), false);
    assert.equal(existsSync(join(main, 'knowledge-private')), false);
    assert.equal(readFileSync(pubFile, 'utf8'), pubV1);
    assert.equal(readFileSync(legacyFile, 'utf8'), legacyV1);
  } finally { cleanup(main); }
});

test('#339 公开层解析错误 fail-closed：整批阻塞带路径、blocked 不计入 create、apply 零写', async () => {
  const base = makeFixture();
  try {
    const corrupt = join(base, 'docs', 'knowledge', 'k-broken.md');
    writeFileSync(corrupt, '---\nformatVersion: [unclosed\n---\n正文\n');
    const plan = planKnowledgeMigration(base);
    assert.equal(plan.ok, false);
    const hit = plan.blocked.find((b) => String(b.path ?? b.file ?? '').endsWith('k-broken.md'));
    assert.ok(hit, `blocked 需带损坏文件路径: ${JSON.stringify(plan.blocked)}`);
    assert.ok(hit.msg, 'blocked 需带原因');
    // blocked 单列：create 只统计可迁移的公开条目（两个合法旧条目），不再把 blocked 重复算进 create。
    assert.equal(plan.counts.public.create, 2);
    assert.equal(
      plan.counts.public.blocked,
      plan.public.blocked.length + plan.public.entries.filter((e) => e.action === 'blocked').length,
    );
    assert.equal(plan.totals.create, plan.counts.private.create + plan.counts.private.update + plan.counts.public.create);
    assert.ok(!plan.public.entries.some((e) => e.id === 'k-broken'));

    const before = treeDigest(base);
    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'MIGRATION_BLOCKED');
    assert.equal(isKnowledgeV2Active(base), false);
    assert.equal(existsSync(v2SwitchPath(base)), false);
    assert.equal(existsSync(join(base, 'knowledge-private')), false);
    assert.equal(treeDigest(base), before, '阻塞时磁盘零变化');
  } finally { cleanup(base); }
});

test('#339 git 检测失败 fail-closed：plan/apply 拒 MIGRATION_REQUIRES_MAIN_WORKTREE 且不写 switch', async () => {
  const base = makeFixture();
  const gitFail = () => {
    const err = new Error('spawnSync git EPERM');
    err.code = 'EPERM';
    throw err;
  };
  try {
    const plan = planKnowledgeMigration(base, { gitExec: gitFail });
    assert.equal(plan.ok, false);
    assert.equal(plan.code, 'MIGRATION_REQUIRES_MAIN_WORKTREE');
    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true, gitExec: gitFail });
    assert.equal(applied.ok, false);
    assert.equal(applied.code, 'MIGRATION_REQUIRES_MAIN_WORKTREE');
    assert.equal(isKnowledgeV2Active(base), false);
    assert.equal(existsSync(v2SwitchPath(base)), false);
    assert.equal(existsSync(join(base, 'knowledge-private')), false);

    // 直接验证 helper：明确非 git → false；在仓但 git 失败 → 抛保守错误；相对路径自行 resolve。
    const dir = mkdtempSync(join(tmpdir(), 'kb-wt-detect-'));
    try {
      const nonGit = () => { const e = new Error('x'); e.status = 128; e.stderr = 'fatal: not a git repository'; throw e; };
      assert.equal(isLinkedWorktreeDir(dir, { exec: nonGit }), false);
      assert.throws(
        () => isLinkedWorktreeDir(dir, { exec: gitFail }),
        (err) => err?.code === 'WORKTREE_DETECT_FAILED',
      );
      assert.equal(isLinkedWorktreeDir(dir, { exec: () => '.git\n.git\n' }), false);
      assert.equal(isLinkedWorktreeDir(dir, { exec: () => '.git\n../.git\n' }), true);
    } finally { cleanup(dir); }
  } finally { cleanup(base); }
});

test('#339 重复 apply 不带维护窗口为纯 no-op（已切换 / pending 均同）', async () => {
  const base = makeFixture();
  try {
    const first = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(first.ok, true, JSON.stringify(first.errors ?? first));
    const digest = treeDigest(base);
    const again = await applyKnowledgeMigration(base);
    assert.equal(again.ok, true, JSON.stringify(again.errors ?? again));
    assert.equal(again.applied, false);
    assert.equal(again.alreadySwitched, true);
    assert.equal(treeDigest(base), digest);
  } finally { cleanup(base); }

  const main = makeGitFixture('kb-mig-nowin-');
  try {
    const first = await applyKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(first.ok, true, JSON.stringify(first.errors ?? first));
    assert.equal(first.pending, true);
    const before = treeDigest(main);
    const again = await applyKnowledgeMigration(main);
    assert.equal(again.ok, true, JSON.stringify(again.errors ?? again));
    assert.equal(again.pending, true);
    assert.equal(again.alreadyPending, true);
    assert.equal(treeDigest(main), before);
  } finally { cleanup(main); }
});

test('#339 v2 写回快照校验前置：第 N 条冲突时磁盘零变化', async () => {
  const base = makeBase();
  try {
    writeFileSync(v2SwitchPath(base), JSON.stringify({ version: 1, switchedAt: '2026-12-23T00:00:00.000Z' }));
    const mk = (id, detail) => ({ id, rule: `条目 ${id}`, detail, createdAt: '2026-01-01T00:00:00.000Z' });
    await writeV2PrivateStore(base, [mk('k-a', 'A 原正文'), mk('k-b', 'B 原正文'), mk('k-c', 'C 原正文')]);
    const store = await readKnowledge(base);
    const snap = new Map();
    for (const id of ['k-a', 'k-b', 'k-c']) {
      const rec = readPrivateEntry(base, id, { mainRoot: base });
      assert.equal(rec.ok, true);
      snap.set(id, rec.entryHash);
    }
    // 快照之后外部改 B，写回时 B 触发并发冲突（排序在 A 之后）。
    const bFile = privateEntryPath(base, 'k-b', { mainRoot: base });
    writeFileSync(bFile, `${readFileSync(bFile, 'utf8')}\n外部追加一行。\n`);
    const before = treeDigest(base);
    // 请求：改 A、删 C、保留 B；B 冲突应让 A 的更新与 C 的删除都不发生。
    const items = store.items
      .filter((i) => i.id !== 'k-c')
      .sort((x, y) => x.id.localeCompare(y.id))
      .map((i) => (i.id === 'k-a' ? { ...i, detail: 'A 新正文' } : i));
    await assert.rejects(
      writeV2PrivateStore(base, items, { snapshot: snap }),
      (err) => err?.code === 'V2_CONCURRENT_EDIT',
    );
    assert.equal(treeDigest(base), before, '第 N 条冲突时前面条目不写、待删条目仍存在');
    const aAfter = readPrivateEntry(base, 'k-a', { mainRoot: base });
    assert.equal(aAfter.body.includes('A 新正文'), false);
    assert.equal(readPrivateEntry(base, 'k-c', { mainRoot: base }).ok, true);
  } finally { cleanup(base); }
});

test('#339 rollback 同门槛：缺维护窗口拒、持知识锁拒、正常恢复带 pre-rollback 回执', async () => {
  const base = makeFixture();
  try {
    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(isKnowledgeV2Active(base), true);

    const noWindow = await rollbackKnowledgeMigration(base);
    assert.equal(noWindow.ok, false);
    assert.equal(noWindow.code, 'MAINTENANCE_WINDOW_REQUIRED');
    assert.equal(isKnowledgeV2Active(base), true);

    // 持有运行时知识库写锁（新鲜锁文件）时拒，不得裸 fs 覆盖。
    mkdirSync(join(base, '.Concerto', 'memory', 'locks'), { recursive: true });
    writeFileSync(knowledgeStoreLockPath(base), 'held-by-writer');
    const locked = await rollbackKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(locked.ok, false);
    assert.equal(locked.code, 'MAINTENANCE_WINDOW_IN_FLIGHT');
    assert.equal(isKnowledgeV2Active(base), true);
    rmSync(knowledgeStoreLockPath(base), { force: true });

    const rb = await rollbackKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(rb.ok, true, JSON.stringify(rb.errors ?? rb));
    assert.equal(rb.restored, true);
    assert.equal(isKnowledgeV2Active(base), false);
    assert.ok(rb.preRollbackBackup);
    assert.equal(rb.maintenanceWindow.declared, true);
    assert.deepEqual(rb.discarded.private.added, []);
  } finally { cleanup(base); }
});

test('#339 finalize 后新增条目：rollback 先备份并回执列出被丢弃的新数据', async () => {
  const main = makeGitFixture('kb-mig-rbbackup-');
  try {
    const applied = await applyKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    gitRun(main, ['add', 'docs/knowledge']);
    gitRun(main, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'migrate v2']);
    const finalized = await finalizeKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(finalized.ok, true, JSON.stringify(finalized.errors ?? finalized));
    assert.equal(isKnowledgeV2Active(main), true);

    const added = await addKnowledge(main, { id: 'k-after-finalize', rule: '迁移后新增', detail: '迁移后新数据' });
    const newId = added.item?.id;
    assert.ok(newId, JSON.stringify(added));
    const rb = await rollbackKnowledgeMigration(main, { maintenanceWindow: true });
    assert.equal(rb.ok, true, JSON.stringify(rb.errors ?? rb));
    assert.equal(isKnowledgeV2Active(main), false);
    assert.ok(rb.discarded.private.added.includes(newId), JSON.stringify(rb.discarded));
    assert.ok(rb.preRollbackBackup);
    const backupFile = join(rb.preRollbackBackup, 'private', `${newId}.md`);
    assert.equal(existsSync(backupFile), true);
    assert.match(readFileSync(backupFile, 'utf8'), /迁移后新数据/);
    const manifest = JSON.parse(readFileSync(join(rb.preRollbackBackup, 'manifest.json'), 'utf8'));
    assert.ok(manifest.discarded.private.added.includes(newId));
  } finally { cleanup(main); }
});

test('#339 v2 私有坏条目不再静默：读侧暴露 diagnostics，写路径拒写', async () => {
  const base = makeBase();
  try {
    writeFileSync(v2SwitchPath(base), JSON.stringify({ version: 1, switchedAt: '2026-12-23T00:00:00.000Z' }));
    await writeV2PrivateStore(base, [{ id: 'k-good', rule: '好条目', detail: '正文', createdAt: '2026-01-01T00:00:00.000Z' }]);
    const privDir = join(base, 'knowledge-private');
    mkdirSync(privDir, { recursive: true });
    // 1) 无法解析的文件
    writeFileSync(join(privDir, 'k-broken.md'), '这不是带 frontmatter 的条目');
    // 2) frontmatter id 与文件名不一致
    const other = itemToV2({ id: 'k-other', rule: '别的条目', detail: '正文', createdAt: '2026-01-01T00:00:00.000Z' });
    writeFileSync(join(privDir, 'k-mismatch.md'), stringifyEntry(other.entry, other.body));

    const store = await readKnowledge(base);
    assert.deepEqual(store.items.map((i) => i.id), ['k-good']);
    assert.ok(Array.isArray(store.diagnostics));
    assert.ok(store.diagnostics.some((d) => d.file === 'k-broken.md'), JSON.stringify(store.diagnostics));
    assert.ok(store.diagnostics.some((d) => d.code === 'ID_FILENAME_MISMATCH' && d.file === 'k-mismatch.md'), JSON.stringify(store.diagnostics));

    await assert.rejects(
      writeV2PrivateStore(base, store.items),
      (err) => err?.code === 'V2_PRIVATE_ENTRY_INVALID',
    );
  } finally { cleanup(base); }
});

test('#339 v2 symptoms 超 2 条在校验阶段拒绝，2 条往返不丢字段', () => {
  const good = itemToV2({
    id: 'k-sym2', rule: '两条症状', detail: '正文',
    problem: { symptom: '症状一', errorSignature: '症状二' },
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(validateEntry(good.entry).ok, true);
  const bad = { ...good.entry, symptoms: ['症状一', '症状二', '症状三'] };
  const v = validateEntry(bad);
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.code === 'SHAPE_INVALID' && e.field === 'symptoms'), JSON.stringify(v.errors));
  const parsed = parseEntry(stringifyEntry(bad, good.body), { filename: 'k-sym2.md' });
  assert.equal(parsed.ok, false);
  const item = v2ToItem(good.entry, { v1Shape: good.machine.v1Shape }, good.body);
  assert.equal(item.problem.symptom, '症状一');
  assert.equal(item.problem.errorSignature, '症状二');
});

test('#339 apply 公开写中途失败后重跑：识别已写 v2 产物并 resume 成功', async () => {
  // git 仓：readPublicKB 读 HEAD 的 v1 canonical，工作树里是部分写入的 v2 产物。
  const base = makeGitFixture('kb-mig-resume-');
  try {
    const plan = planKnowledgeMigration(base);
    assert.equal(plan.ok, true, JSON.stringify(plan.blocked));
    const target = plan.public.entries.find((e) => e.action === 'convert');
    assert.ok(target);
    // 模拟上次 apply 写完该公开文件（v2 产物）后中途失败：无 pending/switch，其余文件仍是 v1。
    writeFileSync(target.file, stringifyEntry(target.entry, target.body));
    const resumedPlan = planKnowledgeMigration(base);
    assert.equal(resumedPlan.ok, true, JSON.stringify(resumedPlan.blocked));
    const resumedEntry = resumedPlan.public.entries.find((e) => e.id === target.id);
    assert.equal(resumedEntry.action, 'convert');
    assert.equal(resumedEntry.resumed, true);

    const applied = await applyKnowledgeMigration(base, { maintenanceWindow: true });
    assert.equal(applied.ok, true, JSON.stringify(applied.errors ?? applied));
    assert.equal(applied.pending, true);
    assert.ok(applied.written.public.some((x) => x.id === target.id));
    // 产物与直接写出的 v2 文件一致：不再被判 PUBLIC_FILE_DIRTY。
    assert.equal(planKnowledgeMigration(base).ok, true);
  } finally { cleanup(base); }
});

test('#339 非法公开条目 blocked 按 (file,id) 去重，公开 warnings 汇总到顶层', () => {
  const base = makeBase();
  try {
    writeFileSync(join(base, '.Concerto', 'memory', 'knowledge.json'), `${JSON.stringify({ version: 1, items: [] })}\n`);
    // 非法条目（title 空）→ kb.errors 与 !pub.valid 各产生一条，去重后只计一次。
    writeLegacyPublic(base, 'k-bad-pub', legacyPublicMeta('k-bad-pub', { title: '' }));
    // 合法但含未知键 → UNKNOWN_KEY 应进顶层 plan.warnings。
    writeLegacyPublic(base, 'k-unknown-key', legacyPublicMeta('k-unknown-key', { unknownField: 'x' }));
    const plan = planKnowledgeMigration(base);
    const fileKey = join(base, 'docs', 'knowledge', 'k-bad-pub.md');
    const blockedForFile = plan.blocked.filter((b) => {
      const f = b.file ?? b.path ?? '';
      return f && f.endsWith('k-bad-pub.md');
    });
    assert.equal(blockedForFile.length, 1, JSON.stringify(plan.blocked));
    assert.ok(blockedForFile[0].id === 'k-bad-pub');
    assert.equal(
      plan.counts.public.blocked,
      plan.public.blocked.length + plan.public.entries.filter((e) => e.action === 'blocked').length,
    );
    assert.ok(
      plan.warnings.some((w) => w.id === 'k-unknown-key' && w.code === 'UNKNOWN_KEY'),
      JSON.stringify(plan.warnings),
    );
    assert.ok(existsSync(fileKey));
  } finally { cleanup(base); }
});
