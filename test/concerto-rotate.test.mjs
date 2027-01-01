// #490 rotate：持租者换代四步状态机（假 deps 注入，不碰宿主）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rotate, leaseLineText, rotationIdOf, rotationsRoot } from '../lib/concerto-rotate.js';
import { clearMarks, markChild, markOf, unmarkChild } from '../lib/session-roles.js';
import { heartbeat as realHeartbeat } from '../lib/concerto-roles.js';
import { makeDshExecutor } from '../lib/executor.js';
import { buildOpRegistry, buildOpTool } from '../lib/tools-op.js';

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
    concertoTool: {}, mergeTool: {}, cancelIssue: async () => ({}), runCommand: async (cmd) => { throw new Error('unexpected runCommand: ' + cmd); }, ctx: null,
  });
  assert.ok(!registry.missing().includes('rotate'), 'rotate 没注册实现');
});

test('C17 S4 announce 失败后重跑即续跑（租约已翻 newSid 也能找回现场），回执带重跑命令', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const run1 = makeDeps({
      heartbeat: heartbeatWriter(root),
      promptSession: async () => ({ ok: false, error: 'HOST_DOWN' }),
    });
    const first = await rotate(root, { role: 'director', newSid: 'new-1' }, run1.deps);
    assert.equal(first.code, 'ROTATE_ANNOUNCE_FAILED');
    assert.equal(first.data.retry, 'code_op rotate role=director step=announce');
    assert.match(first.text, /下一步：重跑 code_op rotate role=director step=announce/);
    assert.equal(readLease(root, 'director'), 'new-1', 'heartbeat CAS 已经把锚点翻到 newSid');

    // 裸重跑：holder 现在是 newSid，仍应认得出同一现场（不再 preflight、不再 ensureSession）
    const run2 = makeDeps({ heartbeat: heartbeatWriter(root) });
    const second = await rotate(root, { role: 'director' }, run2.deps);
    assert.equal(second.ok, true, second.text);
    assert.ok(!run2.calls.some((c) => c[0] === 'ensure'), '续跑不该再 ensureSession');
    assert.equal(run2.calls.filter((c) => c[0] === 'tombstone').length, 0);
    assert.equal(run2.calls.filter((c) => c[0] === 'prompt').length, 1);
    assert.equal(readLease(root, 'director'), 'new-1');
    assert.equal(readdirSync(rotationsRoot(root)).length, 1, '不该多出第二份现场');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C18 issue 目标继承副本：cwd/ worktree / label / writeScope 都取老 mark 与 issue，不许落仓根', async () => {
  const root = freshRoot();
  try {
    const wt = join(root, '.Concerto', 'worktrees', 'issue-7');
    markChild('old-7', { role: 'worker', label: 'issue:7', writeScope: ['lib/**'], worktree: wt, issue: '7', repo: 'o/n' });
    const issue = { id: '7', title: 't', status: 'RUNNING', childId: 'old-7', worktree: wt };
    let cwd = '';
    const { deps, calls } = makeDeps({
      loadIssues: async () => ({ issues: [issue] }),
      ensureSession: async (_c, opts) => { cwd = opts.cwd; calls.push(['ensure', opts.cwd]); return { ok: true }; },
      markChild: (sid, info) => { calls.push(['markChild', sid, info.role]); return markChild(sid, info); },
      mutateLedger: async (_r, fn) => { fn({ issues: [issue] }); return true; },
    });
    const res = await rotate(root, { id: '7', newSid: 'new-7' }, deps);
    assert.equal(res.ok, true, res.text);
    assert.equal(cwd, wt, '新会话必须起在副本目录，不是仓根');
    const mark = markOf('new-7');
    assert.equal(mark.worktree, wt);
    assert.equal(mark.label, 'issue:7');
    assert.equal(mark.issue, '7');
    assert.equal(mark.role, 'worker');
    assert.deepEqual(mark.writeScope, ['lib/**']);
    const marksOnDisk = JSON.parse(readFileSync(join(process.env.DSH_COORDINATE_DIR, 'marks.json'), 'utf8'));
    assert.equal(marksOnDisk['old-7'], undefined, '老 mark 应已从 marks.json 摘掉');
    assert.equal(issue.childId, 'new-7', '台账 childId 应指新会话');
    assert.equal(res.data.targetType, 'issue');
  } finally {
    try { unmarkChild('new-7', { issue: '7' }); } catch { /* 清理失败不影响断言 */ }
    try { unmarkChild('old-7', { issue: '7' }); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test('C19 水位读数被测到：handoff 保留完整 watermark（含 state），真实 heartbeat 把水位锚点行写进 state.md', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const wm = { state: 'measured', bytes: 2 * 1024 * 1024, estTokens: 123456, tokensPerMB: 30000, tokensSource: 'config', level: 'warn' };
    const { deps, calls } = makeDeps({
      heartbeat: realHeartbeat,
      markChild: (sid, info) => markChild(sid, info),
      readWatermark: () => wm,
    });
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.ok, true, res.text);
    const id = rotationIdOf('role', 'director', 'old-1');
    const handoff = JSON.parse(readFileSync(join(rotationsRoot(root), id, 'handoff.json'), 'utf8'));
    assert.equal(handoff.watermark.state, 'measured', 'handoff.watermark 必须保留完整对象（含 state）');
    assert.match(handoff.watermarkAnchorLine, /^- 水位：/);
    const stateText = readFileSync(join(root, '.Concerto', 'memory', 'roles', 'director', 'state.md'), 'utf8');
    assert.match(stateText, /会话 new-1/, '真实 heartbeat 应把租约翻到 new-1');
    assert.match(stateText, /^- 水位：2\.0MB ≈ 0\.0 亿 tokens（0\.0M tokens\/MB）· @/m, '真实 heartbeat 应把水位锚点行写进 state.md');
    const promptText = calls.find((c) => c[0] === 'prompt')[2];
    assert.match(promptText, /^- 水位：/m, '手册应带水位锚点行');
  } finally {
    try { clearMarks(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test('C20 连续换代第三次是「第 3 代」（不硬编码第 2 代）', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const run1 = makeDeps({ heartbeat: heartbeatWriter(root) });
    assert.equal((await rotate(root, { role: 'director', newSid: 'new-1' }, run1.deps)).ok, true);
    const run2 = makeDeps({ heartbeat: heartbeatWriter(root) });
    const second = await rotate(root, { role: 'director', newSid: 'new-2' }, run2.deps);
    assert.equal(second.ok, true, second.text);
    const promptText = run2.calls.find((c) => c[0] === 'prompt')[2];
    assert.match(promptText, /第 3 代持租者/);
    assert.match(leaseLineText(root, 'director'), /new-2（第 3 代，接自 new-1）/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C21 rotate 的 role 是自由字符串（角色锚点名），set 的 role 仍受枚举约束', async () => {
  const { opSchema, genericSchema } = await import('../lib/ops.js');
  assert.equal(opSchema('rotate').properties.role.enum, undefined, 'rotate.role 不该带 dispatch 枚举');
  assert.ok(opSchema('set').properties.role.enum.includes('worker'), 'set.role 应保留枚举');
  assert.equal(genericSchema().properties.role.enum, undefined, '并集 schema 的 role 被 rotate 覆盖成自由字符串');
  assert.equal(genericSchema().properties.roleFree, undefined, 'roleFree 不该作为参数名泄进 schema');
});

test('C22 工具入口把真实 executor 交给 rotate：走真实 classify（不注入）判出 alive，并留 classify:alive 证据', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const subagents = {
      startActivation: async () => ({}),
      listDescendants: async () => [],
      sendMessage: async () => {},
    };
    const agents = { get: (id) => (id === 'old-1' ? { id: 'old-1' } : undefined) };
    const hostCtx = {
      get: (name) => (name === 'sessionController'
        ? { resolveAgent() {}, create() {}, prompt() {} }
        : name === 'workspaceRegistry' ? { create() {} } : null),
    };
    const registry = buildOpRegistry({
      concertoTool: {}, mergeTool: {}, cancelIssue: async () => ({}), runCommand: async (cmd) => { throw new Error('unexpected runCommand: ' + cmd); },
      ctx: hostCtx,
      executorFor: (parent) => makeDshExecutor({ subagents, agents, parent }),
    });
    const tool = buildOpTool({ opRegistry: registry, workDir: () => root });
    const out = await tool.execute({ op: 'rotate', role: 'director', newSid: 'new-1' }, { agent: { id: 'parent-1' } });
    assert.equal(out.code, 'ROTATE_LEASE_LIVE', out.report);
    assert.doesNotMatch(out.report, /ROTATE_LIVENESS_UNKNOWN/);
    const gateLog = readFileSync(join(root, '.Concerto', 'tool-gate.log'), 'utf8');
    assert.match(gateLog, /\tclassify:alive\t[^\t]*\tclassify\trotate\t/, 'H3：判活必须按 watcher 同通道留痕');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('C23 真实 classify 的 dead 路径：父会话目录 + 会话日志结算式结束 → 放行（不是 UNKNOWN），并留 classify:dead 证据', async () => {
  const root = freshRoot();
  const sessionRoot = freshRoot();
  try {
    seedLease(root, 'old-1');
    markChild('old-1', { role: 'director', parentId: 'parent-1' });
    const wsDir = join(sessionRoot, 'ws');
    const sidDir = join(wsDir, 'session-old-1');
    mkdirSync(sidDir, { recursive: true });
    writeFileSync(join(sidDir, 'session.v4.jsonl'), [
      JSON.stringify({ seq: 1, type: 'turn/start' }),
      JSON.stringify({ seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } }),
    ].join('\n') + '\n', 'utf8');
    const subagents = {
      startActivation: async () => ({}),
      listDescendants: async () => [{ id: 'old-1', mode: 'continuable', depth: 1 }],
      sendMessage: async () => {},
    };
    const agents = { get: () => undefined };
    const executor = makeDshExecutor({ subagents, agents, parent: { id: 'parent-1' } });
    const { deps } = makeDeps({
      classify: undefined,
      executor,
      sessionRoot,
      ensureSession: async () => ({ ok: false, error: 'STOP_AFTER_PREFLIGHT' }),
    });
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.code, 'ROTATE_SPAWN_FAILED', res.text);
    assert.equal(res.data.step, 'spawn', '应过 preflight 闸，停在 spawn');
    const gateLog = readFileSync(join(root, '.Concerto', 'tool-gate.log'), 'utf8');
    assert.match(gateLog, /\tclassify:dead\t[^\t]*\tclassify\trotate\t/);
  } finally {
    try { clearMarks(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
    rmSync(sessionRoot, { recursive: true, force: true });
  }
});

test('C24 默认墓碑走官方 appendSettledTombstone：rotated 记录（kind/rotatedTo）照样落盘并可读', async () => {
  const root = freshRoot();
  try {
    seedLease(root, 'old-1');
    const { deps } = makeDeps();
    delete deps.appendSettledTombstone; // 不注入，走真实现
    const res = await rotate(root, { role: 'director', newSid: 'new-1' }, deps);
    assert.equal(res.ok, true, res.text);
    const { settledTombstonePath, isTombstoned } = await import('../lib/session-roles.js');
    assert.equal(isTombstoned('old-1'), true, '官方墓碑通道落盘后 isTombstoned 为真');
    const lines = readFileSync(settledTombstonePath(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const rec = lines.find((r) => r.childId === 'old-1');
    assert.equal(rec.kind, 'rotated');
    assert.equal(rec.rotatedTo, 'new-1');
    assert.equal(rec.settled, true);
  } finally {
    try { clearMarks(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  }
});
