// #490 rotate：持租者换代四步状态机（假 deps 注入，不碰宿主）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rotate, leaseLineText, rotationIdOf, rotationsRoot } from '../lib/concerto-rotate.js';

function freshRoot() {
  return mkdtempSync(join(tmpdir(), 'concerto-rotate-'));
}

function seedLease(root, sid, role = 'director') {
  const dir = join(root, '.Concerto', 'memory', 'roles', role);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.md'), `# 主管锚点 · ${role}\n- 更新：2027-01-01T00:00:00.000Z · 会话 ${sid}\n`, 'utf8');
}

function readLease(root, role = 'director') {
  try {
    const text = readFileSync(join(root, '.Concerto', 'memory', 'roles', role, 'state.md'), 'utf8');
    return /^- 更新：.*·\s*会话\s+(\S+)/m.exec(text)?.[1] ?? '';
  } catch { return ''; }
}

function makeDeps(over = {}) {
  const steps = [];
  const calls = [];
  const deps = {
    classify: async () => ({ verdict: 'dead', evidence: {} }),
    readWatermark: () => ({ state: 'unproven' }),
    loadIssues: async () => ({ issues: [] }),
    markChild: async (sid, info) => { calls.push(['markChild', sid, info.role]); return { role: info.role }; },
    isTombstoned: () => false,
    appendSettledTombstone: async (sid, info) => { calls.push(['tombstone', sid, info]); return true; },
    heartbeat: async () => { calls.push(['heartbeat']); return {}; },
    upsertSession: async (_r, sid, patch) => { calls.push(['upsert', sid, patch?.inheritFrom]); return {}; },
    ensureSession: async () => { calls.push(['ensure']); return { ok: true }; },
    promptSession: async (_c, sid, text) => { calls.push(['prompt', sid, text]); return { ok: true }; },
    onStep: (name) => steps.push(name),
    ...over,
  };
  return { deps, steps, calls };
}

function heartbeatWriter(root, role = 'director') {
  return async (_r, opts) => {
    const cur = readLease(root, role);
    if (cur !== String(opts.expectOldSid ?? '')) {
      const error = new Error(`换代失败：租约当前是 ${cur}`);
      error.code = 'ROTATE_LEASE_MOVED';
      error.holder = cur;
      throw error;
    }
    seedLease(root, opts.sid, role);
    return {};
  };
}

test('C1 spawn 失败 → ROTATE_SPAWN_FAILED，墓碑/state.md 未动', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const { deps, calls } = makeDeps({ ensureSession: async () => ({ ok: false, error: 'CREATE_FAILED：boom' }) });
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ROTATE_SPAWN_FAILED');
    assert.equal(res.data.step, 'spawn');
    assert.ok(!calls.some((c) => c[0] === 'tombstone'), 'spawn 失败不该落墓碑');
    assert.equal(readLease(root, 'director'), 'old-1', 'state.md 不该动');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C2 resumable 无 force → ROTATE_LEASE_RESUMABLE（不是说教文案）', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const { deps, calls } = makeDeps({ classify: async () => ({ verdict: 'resumable', evidence: {} }) });
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.code, 'ROTATE_LEASE_RESUMABLE');
    assert.match(res.text, /能续跑的不是尸体/);
    assert.ok(!calls.some((c) => c[0] === 'ensure'), '被拒后不该起会话');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C3 unknown 无 force → ROTATE_LIVENESS_UNKNOWN 带 missing', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const evidence = { inputs: JSON.stringify({ gone: {}, end: null }) };
    const { deps } = makeDeps({ classify: async () => ({ verdict: 'unknown', evidence }) });
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.code, 'ROTATE_LIVENESS_UNKNOWN');
    assert.deepEqual(res.data.missing.sort(), ['E1', 'E2']);
    assert.match(res.text, /missing:E1,E2/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C4 宿主缺 session.prompt → OP_DEGRADED，一步不动', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const before = readLease(root, 'director');
    const ctx = {
      get: (name) => (name === 'sessionController' ? { resolveAgent() {}, create() {} }
        : name === 'workspaceRegistry' ? { create() {} } : null),
    };
    const { deps, calls } = makeDeps({ ctx, classify: async () => ({ verdict: 'alive', evidence: {} }) });
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.code, 'OP_DEGRADED');
    assert.deepEqual(res.data.missing, ['session.prompt']);
    assert.equal(readLease(root, 'director'), before);
    assert.equal(calls.length, 0, '缺能力时不该有任何写动作');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C5 四步顺序恰好一次', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const { deps, steps, calls } = makeDeps({ heartbeat: heartbeatWriter(root) });
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.ok, true, res.text);
    assert.deepEqual(steps, ['preflight', 'spawn', 'move', 'announce']);
    const count = (name) => calls.filter((c) => c[0] === name).length;
    assert.equal(count('ensure'), 1);
    assert.equal(count('markChild'), 1);
    assert.equal(count('tombstone'), 1);
    assert.equal(count('prompt'), 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C6 换代产物：墓碑 oldSid、marks 指向 newSid、state.md 第二行 newSid、upsert 继承 oldSid', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const { deps, calls } = makeDeps({ heartbeat: heartbeatWriter(root) });
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.ok, true, res.text);
    const tomb = calls.find((c) => c[0] === 'tombstone');
    assert.equal(tomb[1], 'old-1');
    assert.equal(tomb[2].kind, 'rotated');
    assert.equal(tomb[2].rotatedTo, 'new-1');
    const mark = calls.find((c) => c[0] === 'markChild');
    assert.equal(mark[1], 'new-1');
    assert.equal(mark[2], 'director');
    assert.equal(readLease(root, 'director'), 'new-1');
    const up = calls.find((c) => c[0] === 'upsert');
    assert.equal(up[1], 'new-1');
    assert.equal(up[2], 'old-1');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C9 objectives 从台账未完结单派生（3 张 → 至少 3 条，回执打印条数）', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const issues = [
      { id: '1', title: '甲', status: 'READY' },
      { id: '2', title: '乙', status: 'RUNNING' },
      { id: '3', title: '丙', status: 'REVIEW' },
      { id: '4', title: '丁', status: 'DONE' },
    ];
    const { deps } = makeDeps({ heartbeat: heartbeatWriter(root), loadIssues: async () => ({ issues }) });
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.ok, true, res.text);
    const id = rotationIdOf('role', 'director', 'old-1');
    const handoff = JSON.parse(readFileSync(join(rotationsRoot(root), id, 'handoff.json'), 'utf8'));
    assert.ok(handoff.objectives.length >= 3, `objectives 应有 3 条：${JSON.stringify(handoff.objectives)}`);
    assert.ok(!handoff.objectives.some((o) => o.includes('丁')), 'DONE 单不进 objectives');
    assert.match(res.text, /objectives：4 条|objectives：3 条/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C10 注入路径：state.md 写新 sid，锚点行派生「第 2 代」', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const { deps } = makeDeps({ heartbeat: heartbeatWriter(root) });
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.ok, true, res.text);
    assert.match(readFileSync(join(root, '.Concerto', 'memory', 'roles', 'director', 'state.md'), 'utf8'), /会话 new-1/);
    const line = leaseLineText(root, 'director');
    assert.match(line, /持租者：new-1（第 2 代，接自 old-1）/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C11 两个候选并发 → 后到者 ROTATE_LEASE_MOVED，锚点只指一个 sid', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const runner = () => makeDeps({ heartbeat: heartbeatWriter(root) });
    const a = runner();
    const b = runner();
    const [ra, rb] = await Promise.all([
      rotate(root, { role: 'director', newSid: 'new-a' }, a.deps),
      rotate(root, { role: 'director', newSid: 'new-b' }, b.deps),
    ]);
    const codes = [ra, rb].map((r) => (r.ok ? 'OK' : r.code));
    assert.ok(codes.includes('ROTATE_LEASE_MOVED'), `应有一个拿 ROTATE_LEASE_MOVED：${codes.join(',')}`);
    const holder = readLease(root, 'director');
    assert.ok(['new-a', 'new-b'].includes(holder), `锚点应指向胜者：${holder}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C12 静态扫描：不调 sessionMetrics / decodeSessionLog', () => {
  const text = readFileSync(new URL('../lib/concerto-rotate.js', import.meta.url), 'utf8');
  assert.ok(!/sessionMetrics\s*\(/.test(text), '不许调 sessionMetrics(');
  assert.ok(!/decodeSessionLog\s*\(/.test(text), '不许调 decodeSessionLog(');
});

test('C15 续跑 step=move：不再 ensureSession，墓碑不重复 append', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const run1 = makeDeps({ markChild: async () => { throw new Error('MARKS_WRITE_CONFLICT'); } });
    const first = await rotate(root, { role: 'director', newSid: 'new-1' }, run1.deps);
    assert.equal(first.code, 'ROTATE_MARK_FAILED');
    const run2 = makeDeps({ heartbeat: heartbeatWriter(root) });
    const second = await rotate(root, { role: 'director', newSid: 'new-1', step: 'move' }, run2.deps);
    assert.equal(second.ok, true, second.text);
    assert.ok(!run2.calls.some((c) => c[0] === 'ensure'), '续跑不该再 ensureSession');
    assert.equal(run2.calls.filter((c) => c[0] === 'tombstone').length, 1);
    // 再续一次（step=move）：已落碑 → 不重复 append
    const run3 = makeDeps({ heartbeat: heartbeatWriter(root), isTombstoned: () => true });
    const third = await rotate(root, { role: 'director', newSid: 'new-1', step: 'move' }, run3.deps);
    assert.equal(third.ok, true, third.text);
    assert.equal(run3.calls.filter((c) => c[0] === 'tombstone').length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C16 rotate 在 OPS 表里且已注册（无缺实现）', async () => {
  const { OPS } = await import('../lib/ops.js');
  const { buildOpRegistry } = await import('../lib/tools-op.js');
  const spec = OPS.find((op) => op.name === 'rotate');
  assert.ok(spec, 'OPS 缺 rotate');
  assert.equal(spec.hostOnly, true);
  const registry = buildOpRegistry({
    concertoTool: {}, mergeTool: {}, cancelIssue: async () => ({}), runCommand: async () => ({}), ctx: null,
  });
  assert.ok(!registry.missing().includes('rotate'), 'rotate 没注册实现');
});
