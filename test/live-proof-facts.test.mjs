/**
 * issue #475 · live-proof 判据测试（覆盖设计验收 C1–C17 的机器判据部分）。
 * 运行：npm test（分片入口会自动带上它；带 test/helpers/coordinate-home.mjs 预加载）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  PROBE_OPS, probeFacts, renderEvidence, parseEvidence, verifyEvidence, sanitizeEvidence,
} from '../lib/live-proof-facts.js';
import { probeLive, readLedger, fetchState, stateBases } from '../scripts/live-proof.mjs';

const NOW = Date.parse('2026-12-31T05:00:00.000Z');
const DONE_ISSUE = {
  id: '1', status: 'DONE', childId: 'cs-1-abcdefgh', report: '做完了',
  review: { verdict: 'PASS' }, mergeCommit: 'abcdef0123456789abcdef0123456789abcdef01',
};

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** 全绿夹具（probeFacts 纯函数输入）。 */
function green({ repo = 'D:/ws/a', name = 'a' } = {}) {
  return {
    state: { ok: true, status: 200, repos: [{ dir: repo, name, count: 1 }], issues: [{ id: '1', __dir: repo }] },
    issues: [{ repo, ledger: { ok: true, revision: 10, issues: [{ ...DONE_ISSUE }] } }],
    live: [{ repo, updatedAt: '2026-12-31T04:59:00.000Z', inFlight: [] }],
    git: [{ repo, porcelain: '', copyHead: 'c0ffee0', isAncestor: true }],
    now: NOW,
    opts: { issue: '1', ops: PROBE_OPS },
  };
}

function hostStub(repo, issues) {
  return async () => ({
    ok: true, status: 200,
    json: async () => ({
      ok: true, dir: repo,
      repos: [{ dir: repo, name: 't', count: issues.length }],
      issues: issues.map((i) => ({ ...i, __dir: repo })),
    }),
  });
}

/** 临时仓库：.Concerto/issues/_meta.json + issues/*.json，可选 live.json。 */
function makeRepo({ issues = [{ id: '1', status: 'RUNNING', childId: 'cs-1' }], live = true, corruptMeta = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'live-proof-'));
  // 真 git 仓库（.Concerto 不入库）：git status 可判——非 git 目录会被判 GIT_UNVERIFIED
  const git = (argv) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...argv], { stdio: 'ignore' });
  git(['init', '-q']);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  git(['add', '.gitignore']);
  git(['commit', '-q', '-m', 'init']);
  const iss = join(dir, '.Concerto', 'issues');
  mkdirSync(iss, { recursive: true });
  writeFileSync(join(iss, '_meta.json'), corruptMeta ? '{bad' : JSON.stringify({ revision: 3, tombstones: [] }));
  for (const i of issues) writeFileSync(join(iss, `${i.id}.json`), JSON.stringify(i));
  if (live) {
    mkdirSync(join(dir, '.Concerto', 'memory'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'memory', 'live.json'),
      JSON.stringify({ updatedAt: new Date(NOW).toISOString(), inFlight: issues.map((i) => ({ id: i.id })) }));
  }
  return dir;
}

function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = statSync(p);
        out[relative(dir, p).replace(/\\/g, '/')] = `${st.size}:${st.mtimeMs}`;
      }
    }
  };
  walk(dir);
  return out;
}

test('C16 确定性：同一输入两次调用 deepEqual，入参冻结不抛', () => {
  const fixture = deepFreeze(green());
  const a = probeFacts(fixture);
  const b = probeFacts(fixture);
  assert.deepEqual(a, b);
  assert.equal(a.verdict, 'PASS');
});

test('C1 探针零写盘：probeLive 跑完 .Concerto 树逐字节不变', async () => {
  const dir = makeRepo();
  try {
    const before = snapshot(join(dir, '.Concerto'));
    const res = await probeLive({
      repo: dir, now: NOW, env: {},
      stateBase: 'http://127.0.0.1:1',
      fetchImpl: hostStub(dir, [{ id: '1', status: 'RUNNING', childId: 'cs-1' }]),
    });
    assert.equal(res.facts.verdict, 'PASS');
    assert.deepEqual(snapshot(join(dir, '.Concerto')), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C2 无宿主：逐候选记失败 code，默认 SKIP_NO_HOST，--require-host 转 FAIL', async () => {
  const dir = makeRepo();
  try {
    const failing = async () => { throw new Error('connect ECONNREFUSED'); };
    const env = { DSH_WEB_URL: 'http://127.0.0.1:2', CONCERTO_STATE_BASE: 'http://127.0.0.1:3' };
    assert.equal(stateBases({ stateBase: 'http://127.0.0.1:1', env }).length, 3);
    const skip = await probeLive({ repo: dir, now: NOW, env, stateBase: 'http://127.0.0.1:1', fetchImpl: failing });
    assert.equal(skip.facts.verdict, 'SKIP_NO_HOST');
    const st = skip.facts.steps[0];
    assert.equal(st.code, 'SKIP_NO_HOST');
    for (const base of ['http://127.0.0.1:1', 'http://127.0.0.1:2', 'http://127.0.0.1:3']) {
      assert.ok(st.detail.includes(`${base} → NO_HOST`), st.detail);
    }
    const need = await probeLive({ repo: dir, now: NOW, env, stateBase: 'http://127.0.0.1:1', fetchImpl: failing, requireHost: true });
    assert.equal(need.facts.verdict, 'FAIL');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C3 live.json 缺失 → FAIL NO_LIVE_JSON', async () => {
  const dir = makeRepo({ live: false });
  try {
    const res = await probeLive({ repo: dir, now: NOW, env: {}, stateBase: 'http://127.0.0.1:1', fetchImpl: hostStub(dir, [{ id: '1' }]) });
    assert.equal(res.facts.verdict, 'FAIL');
    assert.equal(res.facts.steps.find((s) => s.id === 'liveness').code, 'NO_LIVE_JSON');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C4 台账损坏（issues.json 非法 JSON）→ FAIL LEDGER_UNREADABLE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-proof-'));
  try {
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'issues.json'), '{bad');
    const res = await probeLive({ repo: dir, now: NOW, env: {}, stateBase: 'http://127.0.0.1:1', fetchImpl: hostStub(dir, []) });
    assert.equal(res.facts.verdict, 'FAIL');
    assert.equal(res.facts.steps.find((s) => s.id === 'ledger').code, 'LEDGER_UNREADABLE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C5 回执 ok 但台账未动 → FAIL NOT_LANDED', () => {
  const f = green();
  f.issues = [{ repo: 'D:/ws/a', ledger: { ok: true, revision: 10, issues: [{ id: '1', status: 'READY', childId: '', report: '' }] } }];
  f.opts = { issue: '1', ops: PROBE_OPS, receipt: '已派单', revisionBefore: 10 };
  const out = probeFacts(f);
  assert.equal(out.verdict, 'FAIL');
  assert.equal(out.steps.find((s) => s.id === 'dispatch').code, 'NOT_LANDED');
});

test('C6 证据头四行不全 → HEADER_INCOMPLETE', () => {
  const text = renderEvidence(probeFacts(green()), { trunk: 'abc123', pluginVersion: '1', dshVersion: 'x', generatedAt: new Date(NOW).toISOString() })
    .split('\n').filter((l) => !l.startsWith('- 主干：') && !l.startsWith('- 生成：')).join('\n');
  const v = verifyEvidence({ text, now: NOW });
  assert.equal(v.verdict, 'FAIL');
  assert.equal(v.code, 'HEADER_INCOMPLETE');
});

test('C7 证据超期 且 主干前进 → EVIDENCE_STALE（两者缺一不算过期）', () => {
  const facts = probeFacts(green());
  const old = new Date(NOW - 10 * 86400 * 1000).toISOString();
  const text = renderEvidence(facts, { trunk: 'abc123', pluginVersion: '1', dshVersion: 'x', generatedAt: old });
  const stale = verifyEvidence({ text, now: NOW, commitsAhead: 3 });
  assert.equal(stale.verdict, 'EVIDENCE_STALE');
  assert.ok(stale.detail.includes('已前进 3 提交'), stale.detail);

  const fresh = new Date(NOW).toISOString();
  const freshText = renderEvidence(facts, { trunk: 'abc123', pluginVersion: '1', dshVersion: 'x', generatedAt: fresh });
  const onlyAhead = verifyEvidence({ text: freshText, now: NOW, commitsAhead: 3 });
  assert.notEqual(onlyAhead.verdict, 'EVIDENCE_STALE');
  assert.equal(onlyAhead.verdict, 'INCOMPLETE');
  const onlyOld = verifyEvidence({ text, now: NOW, commitsAhead: 0 });
  assert.notEqual(onlyOld.verdict, 'EVIDENCE_STALE');
  assert.equal(onlyOld.verdict, 'INCOMPLETE');
});

test('C8 证据写链段为空 → INCOMPLETE（不是 PASS）', () => {
  const facts = probeFacts(green());
  const text = renderEvidence(facts, { trunk: 'abc123', pluginVersion: '1', dshVersion: 'x', generatedAt: new Date(NOW).toISOString() });
  assert.equal(parseEvidence(text).claims.length, 0);
  const v = verifyEvidence({ text, now: NOW, issues: [{ id: '1', childId: 'cs-1-abcdefgh' }] });
  assert.equal(v.verdict, 'INCOMPLETE');
  assert.equal(v.code, 'INCOMPLETE');
});

test('C9 写链记录 childId 对不上现场 → CLAIM_MISMATCH；对得上 → PASS', () => {
  const facts = probeFacts(green());
  const base = renderEvidence(facts, { trunk: 'abc123', pluginVersion: '1', dshVersion: 'x', generatedAt: new Date(NOW).toISOString() });
  const row = '| 链路2 结算 | 单 #1 | childId=cs-1-abc | 时间 2026-12-31T05:00:30Z |';
  const text = base.replace('| --- | --- | --- | --- |\n', `| --- | --- | --- | --- |\n${row}\n`);
  assert.equal(parseEvidence(text).claims.length, 1);
  const later = NOW + 3600 * 1000;
  const bad = verifyEvidence({ text, now: later, issues: [{ id: '1', childId: 'zz-9-other' }] });
  assert.equal(bad.verdict, 'FAIL');
  assert.equal(bad.code, 'CLAIM_MISMATCH');
  const ok = verifyEvidence({ text, now: later, issues: [{ id: '1', childId: 'cs-1-abcdefgh' }] });
  assert.equal(ok.verdict, 'PASS');
});

test('机器段非 PASS（SKIP_NO_HOST / 缺 verdict）→ 不得返回 PASS', () => {
  const facts = probeFacts(green());
  const base = renderEvidence(facts, { trunk: 'abc123', pluginVersion: '1', dshVersion: 'x', generatedAt: new Date(NOW).toISOString() });
  const row = '| 链路2 结算 | 单 #1 | childId=cs-1-abc | 时间 2026-12-31T05:00:30Z |';
  const withRow = (t) => t.replace('| --- | --- | --- | --- |\n', `| --- | --- | --- | --- |\n${row}\n`);
  const skipped = withRow(base
    .replace('| state | PASS | OK · status=200 repos=1 |', '| state | FAIL | SKIP_NO_HOST · 无宿主 · status=无 repos=0 |')
    .replace('- verdict：PASS', '- verdict：SKIP_NO_HOST'));
  assert.equal(parseEvidence(skipped).verdict, 'SKIP_NO_HOST');
  assert.equal(parseEvidence(skipped).steps[0].ok, false);
  const v = verifyEvidence({ text: skipped, now: NOW + 3600000, issues: [{ id: '1', childId: 'cs-1-abcdefgh' }] });
  assert.equal(v.verdict, 'FAIL');
  assert.equal(v.code, 'MACHINE_NOT_PASS');
  assert.ok(v.detail.includes('SKIP_NO_HOST'), v.detail);

  const failed = withRow(base.replace('- verdict：PASS', '- verdict：FAIL'));
  assert.equal(verifyEvidence({ text: failed, now: NOW + 3600000, issues: [{ id: '1', childId: 'cs-1-abcdefgh' }] }).code, 'MACHINE_NOT_PASS');

  const noVerdict = withRow(base.replace('- verdict：PASS\n', ''));
  assert.equal(verifyEvidence({ text: noVerdict, now: NOW + 3600000 }).code, 'MACHINE_INCOMPLETE');
});

test('verify 重算机器事实：证据机器段与现场不符 → MACHINE_MISMATCH', () => {
  const facts = probeFacts(green());
  const base = renderEvidence(facts, { trunk: 'abc123', pluginVersion: '1', dshVersion: 'x', generatedAt: new Date(NOW).toISOString() });
  const row = '| 链路2 结算 | 单 #1 | childId=cs-1-abc | 时间 2026-12-31T05:00:30Z |';
  const text = base.replace('| --- | --- | --- | --- |\n', `| --- | --- | --- | --- |\n${row}\n`);
  const issues = [{ id: '1', childId: 'cs-1-abcdefgh' }];
  const later = NOW + 3600 * 1000;
  // 现场一致 → 走到写链判据
  assert.equal(verifyEvidence({ text, now: later, issues, facts }).verdict, 'PASS');
  // 现场变脏（手改机器段也会被这条抓到）
  const changed = green();
  changed.git[0].porcelain = ' M lib/a.js';
  const mismatch = verifyEvidence({ text, now: later, issues, facts: probeFacts(changed) });
  assert.equal(mismatch.verdict, 'FAIL');
  assert.equal(mismatch.code, 'MACHINE_MISMATCH');
  assert.ok(mismatch.detail.includes('drift'), mismatch.detail);
});

test('写链记录：childId 前缀不足 8 位 / 时间不在生成与核对之间 → CLAIM_MISMATCH', () => {
  const facts = probeFacts(green());
  const base = renderEvidence(facts, { trunk: 'abc123', pluginVersion: '1', dshVersion: 'x', generatedAt: new Date(NOW).toISOString() });
  const withRow = (row) => base.replace('| --- | --- | --- | --- |\n', `| --- | --- | --- | --- |\n${row}\n`);
  const issues = [{ id: '1', childId: 'cs-1-abcdefgh' }];
  const later = NOW + 3600 * 1000;
  const short = verifyEvidence({ text: withRow('| 链路2 结算 | 单 #1 | childId=cs-1 | 时间 2026-12-31T05:00:30Z |'), now: later, issues });
  assert.equal(short.code, 'CLAIM_MISMATCH');
  assert.ok(short.detail.includes('不足 8 位'), short.detail);
  const early = verifyEvidence({ text: withRow('| 链路2 结算 | 单 #1 | childId=cs-1-abc | 时间 2026-12-31T04:59:00Z |'), now: later, issues });
  assert.equal(early.code, 'CLAIM_MISMATCH');
  assert.ok(early.detail.includes('不落在'), early.detail);
  const future = verifyEvidence({ text: withRow('| 链路2 结算 | 单 #1 | childId=cs-1-abc | 时间 2026-12-31T07:00:00Z |'), now: later, issues });
  assert.equal(future.code, 'CLAIM_MISMATCH');
});

test('git 读不出（porcelain=null / 无 git 事实 / 非 git 目录）→ FAIL GIT_UNVERIFIED，不当干净', async () => {
  const noGit = green();
  noGit.git = [{ repo: 'D:/ws/a', porcelain: null }];
  assert.equal(probeFacts(noGit).steps.find((s) => s.id === 'drift').code, 'GIT_UNVERIFIED');
  const missing = green();
  missing.git = [];
  assert.equal(probeFacts(missing).steps.find((s) => s.id === 'drift').code, 'GIT_UNVERIFIED');

  const dir = mkdtempSync(join(tmpdir(), 'live-proof-nogit-'));
  try {
    mkdirSync(join(dir, '.Concerto'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'issues.json'), JSON.stringify({ revision: 1, issues: [] }));
    const res = await probeLive({ repo: dir, now: NOW, env: {}, stateBase: 'http://127.0.0.1:1', fetchImpl: hostStub(dir, []) });
    assert.equal(res.facts.verdict, 'FAIL');
    assert.equal(res.facts.steps.find((s) => s.id === 'drift').code, 'GIT_UNVERIFIED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C10 证据脱敏：无盘符绝对路径、无 ≥32 位 hex 令牌', () => {
  const f = green();
  f.git[0].porcelain = 'M D:\\ws\\a\\lib\\secret.js';
  const facts = probeFacts(f);
  const text = renderEvidence(facts, {
    trunk: 'abcdef0123456789abcdef0123456789abcdef01', pluginVersion: '1', dshVersion: 'x',
    generatedAt: new Date(NOW).toISOString(), root: 'D:/ws/a',
  });
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]/);
  assert.doesNotMatch(text, /(^|[^0-9a-fA-F])[0-9a-f]{32}([^0-9a-fA-F]|$)/);
  assert.doesNotMatch(text, /\b[0-9a-f]{40}\b/);
  assert.equal(sanitizeEvidence('tok=0123456789abcdef0123456789abcdef end', ''), 'tok=012345… end');
  assert.equal(sanitizeEvidence('sha=abcdef0123456789abcdef0123456789abcdef01', ''), 'sha=abcdef01');
  assert.equal(sanitizeEvidence('at D:\\secret\\path\\file.txt', ''), 'at path/file.txt');
  assert.equal(sanitizeEvidence('base http://127.0.0.1:49594 → HTTP_401', ''), 'base http://127.0.0.1:49594 → HTTP_401');
});

test('C11 只读边界：script 的 import 里没有写 .Concerto/ 的模块，且 op 名取自 lib/ops.js', () => {
  const src = readFileSync(new URL('../scripts/live-proof.mjs', import.meta.url), 'utf8');
  const importLines = src.split('\n').filter((l) => /^\s*import\b/.test(l) || /\bfrom\s+['"]/.test(l) || /\brequire\(/.test(l));
  const joined = importLines.join('\n');
  for (const bad of ['concerto-store.js', 'session-roles.js', 'concerto-roles.js']) {
    assert.ok(!src.includes(bad), `script 不应出现 ${bad}`);
    assert.ok(!joined.includes(bad), `import 不应含 ${bad}`);
  }
  assert.ok(joined.includes("from '../lib/ops.js'"));
});

test('C12 路径口径：\\ 与 / 等价，同一事实 verdict/steps 一致', () => {
  const win = probeFacts(green({ repo: 'D:\\ws\\a' }));
  const posix = probeFacts(green({ repo: 'D:/ws/a' }));
  assert.equal(win.verdict, 'PASS');
  assert.equal(posix.verdict, 'PASS');
  assert.deepEqual(win.steps, posix.steps);
  const mixed = green({ repo: 'D:\\ws\\a' });
  mixed.live[0].repo = 'd:/ws/a';
  mixed.git[0].repo = 'D:/ws/a/';
  assert.equal(probeFacts(mixed).verdict, 'PASS');
});

test('C13 每步硬超时：无响应 → TIMEOUT 且不重试', async () => {
  const single = await fetchState('http://127.0.0.1:9', { fetchImpl: () => new Promise(() => {}), timeoutMs: 40 });
  assert.equal(single.code, 'TIMEOUT');

  const dir = makeRepo();
  try {
    let calls = 0;
    const hanging = () => { calls += 1; return new Promise(() => {}); };
    const res = await probeLive({ repo: dir, now: NOW, env: {}, stateBase: 'http://127.0.0.1:9', fetchImpl: hanging, timeoutMs: 20 });
    assert.equal(res.facts.verdict, 'FAIL');
    assert.equal(res.facts.steps[0].code, 'TIMEOUT');
    assert.equal(calls, 3); // 三个候选各打一次，不重试
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C14 op 名契约对齐：PROBE_OPS 在 lib/ops.js 的 OPS 里；缺 rotate → OP_UNKNOWN', async () => {
  const { OPS } = await import('../lib/ops.js');
  const names = new Set((OPS || []).map((o) => (typeof o === 'string' ? o : o?.name)));
  for (const n of PROBE_OPS) assert.ok(names.has(n), `OPS 缺 ${n}`);

  const missing = green();
  missing.opts = { issue: '1', ops: PROBE_OPS, rotate: true, expect: 'rotate' };
  missing.issues[0].ledger.tombstones = [{ kind: 'rotated' }];
  const out = probeFacts(missing);
  assert.equal(out.steps.find((s) => s.id === 'ops').code, 'OP_UNKNOWN');

  const good = green();
  good.opts = { issue: '1', ops: PROBE_OPS.concat('rotate'), rotate: true, expect: 'rotate', stateMd: '# x\nsid-1234' };
  good.issues[0].ledger.tombstones = [{ kind: 'rotated' }];
  const out2 = probeFacts(good);
  assert.equal(out2.verdict, 'PASS');
  assert.equal(out2.steps.find((s) => s.id === 'rotate').ok, true);
});

test('C15 多仓遍历：零 issue 仓记 EMPTY_REPO，不因它 SKIP 退化为 FAIL', async () => {
  const a = makeRepo();
  const b = makeRepo({ issues: [], live: false });
  try {
    const stub = async () => ({
      ok: true, status: 200,
      json: async () => ({
        ok: true, repos: [{ dir: a, name: 'A', count: 1 }, { dir: b, name: 'B', count: 0 }],
        issues: [{ id: '1', __dir: a }],
      }),
    });
    const res = await probeLive({ repo: a, now: NOW, env: {}, stateBase: 'http://127.0.0.1:1', fetchImpl: stub });
    assert.equal(res.facts.verdict, 'PASS');
    assert.deepEqual(res.facts.repos, [{ repo: 'A', count: 1, code: 'OK' }, { repo: 'B', count: 0, code: 'EMPTY_REPO' }]);
    assert.equal(res.facts.repos[1].note, undefined);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test('C17 两路台账单号集合不一致 → FAIL LEDGER_DIVERGENCE 并列出差集', async () => {
  const dir = makeRepo({ issues: [{ id: '1' }] });
  try {
    const res = await probeLive({
      repo: dir, now: NOW, env: {}, stateBase: 'http://127.0.0.1:1',
      fetchImpl: hostStub(dir, [{ id: '1' }, { id: '2' }]),
    });
    assert.equal(res.facts.verdict, 'FAIL');
    const st = res.facts.steps.find((s) => s.id === 'ledger');
    assert.equal(st.code, 'LEDGER_DIVERGENCE');
    assert.ok(st.detail.includes('仅 state：2'), st.detail);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
