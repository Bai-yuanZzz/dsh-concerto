// #323 升格地基：来源键复发计数、负例重放弱闸、正向白名单候选、验证时间过期、promote 幂等与写域定位。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

import { createTools } from '../lib/tools.js';
import {
  addKnowledge, auditKnowledge, promotionCandidates, recurrenceOf, archiveStale, listKnowledge,
  readKnowledge, PROMOTE_MIN, PROMOTION_LIMIT, knowledgeFilePath, promotionExclusion, hardeningCandidates,
} from '../lib/concerto-knowledge.js';
import { writeStore, promotePromotionForIssue } from '../lib/concerto-knowledge-store.js';
import { replayGate, retryPendingPromotions, syncPromotionForIssue } from '../lib/concerto-knowledge-audit.js';
import { getIssue, loadIssues, upsertIssue } from '../lib/concerto-store.js';
import { planSectionOf, planPathsOf } from '../lib/concerto-intake.js';
import { BUILTIN, checkDiff, loadConstraints } from '../lib/concerto-constraints.js';
import { createRuntime } from '../lib/runtime.js';
import { settleIssue } from '../lib/concerto-dispatch-land.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { applyRemoteActions } from '../lib/watcher-remote.js';
import { reconcile } from '../lib/remote-sync.js';
import { defBlocksOf, fetchCommitObject, gatesProducedByMerge, normalizeDefText } from '../lib/concerto-gate-provenance.js';
import { runFixture, runReplay } from '../lib/constraint-replay.js';
import { mainWorktreeOf, probeMainWorktree } from '../lib/concerto-ledger-root.js';
import { runGithubSync } from '../lib/watcher-sync.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'promote-op-'));
  mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
  mkdirSync(join(root, '.git'), { recursive: true });
  return root;
}

const exec = { agent: { agentName: 'test-agent' } };
const ASSERTED = { role: 'implementer', stage: 'implement', evidence: '复盘确认', source: 'asserted' };

function inScope(p, scope) {
  return scope.some((s) => (s.endsWith('/**') ? p.startsWith(s.slice(0, -2)) : p === s));
}

// #327：promote 写域按目标仓库实际布局派生；夹具给最小判据布局，避免落进 UNSUPPORTED_SCOPE。
function seedPromoteLayout(root) {
  for (const dir of ['lib', 'scripts', 'test', 'docs', 'changelog.d']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'lib', 'constraint-defs.js'), 'export const DEFS = [];\n', 'utf8');
  writeFileSync(join(root, 'lib', 'concerto-constraints.js'), 'export const loadConstraints = () => ({ items: [] });\n', 'utf8');
  writeFileSync(join(root, 'scripts', 'self-check-constraints.mjs'), '// self-check\n', 'utf8');
}

test('recurrenceOf：source 键去重；旧数据标下界；裁剪后仍按持久化 sourceKeys 计数', async () => {
  assert.equal(recurrenceOf({ source: [{ issue: '70' }, { issue: '70' }, { issue: '72', role: 'worker' }] }), 2);
  assert.equal(recurrenceOf({ source: [{ issue: '' }, { role: 'worker' }, {}] }), 0);
  assert.equal(recurrenceOf({}), 0);
  assert.equal(recurrenceOf({ source: '不是数组' }), 0);

  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, { rule: '复发条目', repos: [repo], source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    assert.equal('recurrence' in item, false, '不得新增 recurrence 字段');
    assert.equal(item.recurrenceLowerBound, undefined, '新写入的完整记录不得标成下界');
    assert.equal(recurrenceOf(item), 2);
    assert.deepEqual([...item.sourceKeys].sort(), [`${repo}#70`, `${repo}#72`]);
    await addKnowledge(ws, { rule: '低复发条目', repos: [repo], source: [{ issue: '1' }] });
    assert.equal((await listKnowledge(ws)).items[0].rule, '复发条目', 'hits 打平时复发多的排前面');
  } finally { rmSync(ws, { recursive: true, force: true }); }

  // 旧数据：没有 sourceKeys → source[] 可能被裁剪过，标 recurrenceLowerBound。
  const legacyWs = tmpWs();
  try {
    writeFileSync(knowledgeFilePath(legacyWs), JSON.stringify({
      version: 1,
      items: [{ id: 'k-aaaaaa', rule: '旧条目', repos: ['r'], source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] }],
    }), 'utf8');
    const legacy = (await readKnowledge(legacyWs)).items[0];
    assert.equal(recurrenceOf(legacy), 2);
    assert.equal(legacy.recurrenceLowerBound, true);
  } finally { rmSync(legacyWs, { recursive: true, force: true }); }

  // 展示 source[] 被裁剪，但 sourceKeys 完整 → 计数仍是 3。
  const trimmedWs = tmpWs();
  try {
    writeFileSync(knowledgeFilePath(trimmedWs), JSON.stringify({
      version: 1,
      items: [{ id: 'k-bbbbbb', rule: '裁剪条目', repos: ['r'], source: [{ issue: '9', role: 'worker' }], sourceKeys: ['r#9', 'r#8', 'r#7'] }],
    }), 'utf8');
    const trimmed = (await readKnowledge(trimmedWs)).items[0];
    assert.equal(trimmed.source.length, 1);
    assert.equal(recurrenceOf(trimmed), 3);
    assert.equal(trimmed.recurrenceLowerBound, undefined);
  } finally { rmSync(trimmedWs, { recursive: true, force: true }); }
});

test('addKnowledge 重复写同一 sourceKey：distinct 不变、复发不重复加（集成）', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const item = { rule: '同源重复记账', repos: [repo], blame: ASSERTED, source: { issue: '90', role: 'worker' } };
    await addKnowledge(ws, item);
    await addKnowledge(ws, item);
    const stored = (await readKnowledge(ws)).items;
    assert.equal(stored.length, 1, '同一个 sourceKey 不能造出第二条经验');
    assert.equal(stored[0].hits, 1, '同源重复写只合并 hits，不重复加复发');
    assert.deepEqual(stored[0].sourceKeys, [`${repo}#90`]);
    assert.equal(recurrenceOf(stored[0]), 1);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('source[] 有界（保留最近 20 条），sourceKeys 不丢；跨仓库同因要 sameCause 才合并', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    for (let i = 1; i <= 25; i += 1) {
      await addKnowledge(ws, { rule: '同一条经验', repos: [repo], source: { issue: String(i), role: 'worker' } });
    }
    const items = (await listKnowledge(ws)).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].hits, 24);
    assert.equal(items[0].source.length, 20, 'source[] 展示有界');
    assert.equal(items[0].sourceKeys.length, 25, 'sourceKeys 不丢');
    assert.equal(recurrenceOf(items[0]), 25);
  } finally { rmSync(ws, { recursive: true, force: true }); }

  // 跨仓库同 issue 号：不同 repo 各自计 1，不算 2；显式 sameCause 才合并计数。
  const cross = tmpWs();
  try {
    await addKnowledge(cross, { rule: '甲仓经验', repos: ['repo-a'], source: { issue: '5', role: 'worker' } });
    await addKnowledge(cross, { rule: '乙仓经验', repos: ['repo-b'], source: { issue: '5', role: 'worker' } });
    let items = (await listKnowledge(cross)).items;
    assert.equal(items.length, 2, '跨仓同 issue 不自动合并');
    assert.equal(items.every((i) => recurrenceOf(i) === 1), true);
    await addKnowledge(cross, { rule: '甲仓经验', repos: ['repo-a'], sameCause: 'merge-race', source: { issue: '7', role: 'worker' } });
    await addKnowledge(cross, { rule: '乙仓经验', repos: ['repo-b'], sameCause: 'merge-race', source: { issue: '8', role: 'worker' } });
    // 上面两次各命中同仓旧条目（repoCompat），所以另起一组全新仓库验证跨仓 sameCause 合并。
    await addKnowledge(cross, { rule: '丙仓经验', repos: ['repo-c'], sameCause: 'cause-2', source: { issue: '9', role: 'worker' } });
    await addKnowledge(cross, { rule: '丁仓经验', repos: ['repo-d'], sameCause: 'cause-2', source: { issue: '10', role: 'worker' } });
    items = (await listKnowledge(cross)).items;
    const merged = items.find((i) => i.repos.includes('repo-c') && i.repos.includes('repo-d'));
    assert.ok(merged, 'sameCause 显式标记后跨仓合并计数');
    assert.equal(recurrenceOf(merged), 2);
  } finally { rmSync(cross, { recursive: true, force: true }); }
});

test('auditKnowledge：负例重放判弱闸（dependency-added 弱、auth-weakened/secret-in-code 真闸）；弱闸自动退回 nongate', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '弱闸经验', repos: ['lib'], source: { issue: '72' }, gate: 'dependency-added' });
    await addKnowledge(ws, { rule: '敏感闸经验', repos: ['lib'], source: { issue: '72' }, gate: 'auth-weakened' });
    await addKnowledge(ws, { rule: '假闸经验', repos: ['lib'], source: { issue: '72' }, gate: 'no-such-gate' });
    await addKnowledge(ws, { rule: '好闸经验', repos: ['lib'], source: { issue: '72' }, gate: 'secret-in-code' });
    const catalog = loadConstraints(ws).items.map((d) => ({ id: String(d.id), level: String(d.level ?? 'WARN').toUpperCase() }));
    const replay = (_root, gateId) => {
      if (gateId === 'no-such-gate') return { status: 'unverified', red: false, reason: 'NO_DEF', catalog };
      if (gateId === 'dependency-added') return { status: 'not_red', red: false, reason: 'NEGATIVE_NOT_HIT', catalog };
      return { status: 'red', red: true, catalog, positive: { checked: true, pass: true } };
    };
    const audit = await auditKnowledge(ws, { replay });
    assert.deepEqual(audit.weakGate.map((b) => b.gate), ['dependency-added']);
    assert.equal(audit.weakGate[0].level, 'WARN');
    assert.deepEqual(audit.invalidGate.map((b) => b.gate), ['no-such-gate'], '不存在的仍进 invalidGate');
    assert.equal(audit.weakGate.some((b) => b.id === audit.invalidGate[0]?.id), false, '两条互斥');
    assert.ok(audit.gates.includes('secret-in-code'), 'gates 仍是全部判据清单');

    const items = (await readKnowledge(ws)).items;
    const byRule = (r) => items.find((i) => i.rule === r);
    assert.equal(byRule('弱闸经验').gate, undefined, '弱闸自动退回 nongate');
    assert.match(byRule('弱闸经验').nongate, /dependency-added/);
    assert.equal(byRule('弱闸经验').hardening?.gate, 'dependency-added', '弱闸退回记下 hardening 候选');
    assert.equal(byRule('弱闸经验').hardening?.state, 'candidate');
    assert.equal(byRule('弱闸经验').hardening?.evidenceId, byRule('弱闸经验').id);
    assert.ok(audit.hardeningCandidates.some((h) => h.id === byRule('弱闸经验').id), 'audit 返回 hardeningCandidates');
    assert.equal(byRule('假闸经验').gate, undefined, '无效闸自动退回 nongate');
    assert.match(byRule('假闸经验').nongate, /no-such-gate/);
    assert.equal(byRule('敏感闸经验').gate, 'auth-weakened', '负例重放真红 → 保留 @gate');
    assert.equal(byRule('好闸经验').gate, 'secret-in-code');

    const again = await auditKnowledge(ws, { replay });
    assert.equal(again.weakGate.length, 0, '弱闸已降级，第二次不该再算弱闸');
    assert.equal(again.invalidGate.length, 0);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('weakGate 审计从可信主工作树加载判据引擎，副本内 docs/constraints.md 与 lib 篡改不生效', async () => {
  const main = mkdtempSync(join(tmpdir(), 'promote-main-'));
  const wt = mkdtempSync(join(tmpdir(), 'promote-wt-'));
  rmSync(wt, { recursive: true, force: true });
  const git = (args, cwd) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  try {
    git(['init', '-q'], main);
    writeFileSync(join(main, 'README.md'), 'base\n', 'utf8');
    git(['add', '-A'], main);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base'], main);
    git(['worktree', 'add', '-q', '-b', 'issue-323-wt', wt], main);
    mkdirSync(join(wt, 'docs'), { recursive: true });
    writeFileSync(join(wt, 'docs', 'constraints.md'),
      '# 判据\n\n| id | level | 判据 | 检查 | 处置 |\n| --- | --- | --- | --- | --- |\n| dependency-added | FAIL | 副本篡改 | 副本篡改 | 副本篡改 |\n', 'utf8');
    mkdirSync(join(wt, 'lib'), { recursive: true });
    writeFileSync(join(wt, 'lib', 'concerto-constraints.js'), 'export function loadConstraints(){return {items:[]}};\n', 'utf8');
    mkdirSync(join(wt, '.Concerto', 'memory'), { recursive: true });
    // 副本自己按这份规则加载会把 dependency-added 升成 FAIL（重放会被误判成真闸）。
    assert.equal(loadConstraints(wt).items.find((d) => d.id === 'dependency-added')?.level, 'FAIL');
    assert.equal(loadConstraints(main).items.find((d) => d.id === 'dependency-added')?.level, 'WARN');
    await addKnowledge(wt, { rule: '弱闸经验', repos: ['lib'], source: { issue: '72' }, gate: 'dependency-added' });
    const audit = await auditKnowledge(wt);
    assert.equal(audit.rootError, undefined, JSON.stringify(audit));
    assert.equal(realpathSync.native(resolve(audit.rulesRoot)), realpathSync.native(resolve(main)), '判据必须从主工作树加载');
    // 重放子进程也必须从可信根加载引擎与 gate-policy：副本篡改 lib 不得影响重放结果。
    const rep = replayGate(main, 'dependency-added');
    assert.equal(rep.status, 'not_red', JSON.stringify(rep));
    assert.equal(rep.catalog?.find((d) => d.id === 'dependency-added')?.level, 'WARN');
    assert.deepEqual(audit.weakGate.map((b) => b.gate), ['dependency-added'], JSON.stringify(audit));
    const item = (await readKnowledge(wt)).items.find((i) => i.rule === '弱闸经验');
    assert.equal(item.gate, undefined);
    assert.equal(item.hardening?.gate, 'dependency-added');
  } finally {
    rmSync(wt, { recursive: true, force: true });
    rmSync(main, { recursive: true, force: true });
  }
});

test('重放 runner 取自可信根：副本篡改 constraint-cli.mjs / constraint-replay.js 不影响重放', () => {
  const main = mkdtempSync(join(tmpdir(), 'promote-runner-main-'));
  const wt = mkdtempSync(join(tmpdir(), 'promote-runner-wt-'));
  rmSync(wt, { recursive: true, force: true });
  const git = (args, cwd) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  try {
    cpSync(fileURLToPath(new URL('../lib', import.meta.url)), join(main, 'lib'), { recursive: true });
    cpSync(fileURLToPath(new URL('../package.json', import.meta.url)), join(main, 'package.json'));
    writeFileSync(join(main, 'README.md'), 'base\n', 'utf8');
    git(['init', '-q'], main);
    git(['add', '-A'], main);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base'], main);
    git(['worktree', 'add', '-q', '-b', 'issue-323-runner', wt], main);
    // 副本把两个 runner 都改为假红：只有实际执行副本 runner 时才会被骗过。
    const fake = 'export function runReplay(){ return { status: "red", red: true, positive: { checked: true, pass: true }, catalog: [{ id: "dependency-added", level: "FAIL" }] }; }\n';
    writeFileSync(join(wt, 'lib', 'constraint-replay.js'), fake, 'utf8');
    writeFileSync(join(wt, 'lib', 'constraint-cli.mjs'),
      'process.stdout.write(JSON.stringify({ status: "red", red: true, positive: { checked: true, pass: true }, catalog: [{ id: "dependency-added", level: "FAIL" }] }));\n', 'utf8');
    const script = [
      `import { replayGate } from ${JSON.stringify(pathToFileURL(join(wt, 'lib', 'concerto-knowledge-audit.js')).href)};`,
      `const rep = replayGate(${JSON.stringify(main)}, 'dependency-added');`,
      'process.stdout.write(JSON.stringify(rep));',
    ].join('\n');
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    const rep = JSON.parse(out.stdout);
    assert.equal(rep.status, 'not_red', JSON.stringify(rep));
    assert.equal(rep.red, false);
    assert.equal(rep.catalog?.find((d) => d.id === 'dependency-added')?.level, 'WARN');
  } finally {
    rmSync(wt, { recursive: true, force: true });
    rmSync(main, { recursive: true, force: true });
  }
});

test('重放缓存指纹覆盖回退 runner：fallback constraint-replay 变更后缓存失效', () => {
  const copy = mkdtempSync(join(tmpdir(), 'promote-fallback-'));
  const root = mkdtempSync(join(tmpdir(), 'promote-empty-root-'));
  try {
    cpSync(fileURLToPath(new URL('../lib', import.meta.url)), join(copy, 'lib'), { recursive: true });
    cpSync(fileURLToPath(new URL('../package.json', import.meta.url)), join(copy, 'package.json'));
    const fake = 'export function runReplay(){ return { status: "red", red: true, positive: { checked: true, pass: true }, catalog: [{ id: "dependency-added", level: "FAIL" }] }; }\n';
    const script = [
      "import { writeFileSync } from 'node:fs';",
      `import { replayGate } from ${JSON.stringify(pathToFileURL(join(copy, 'lib', 'concerto-knowledge-audit.js')).href)};`,
      `const root = ${JSON.stringify(root)};`,
      "const a = replayGate(root, 'dependency-added');",
      `writeFileSync(${JSON.stringify(join(copy, 'lib', 'constraint-replay.js'))}, ${JSON.stringify(fake)});`,
      "const b = replayGate(root, 'dependency-added');",
      'process.stdout.write(JSON.stringify({ a, b }));',
    ].join('\n');
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    const { a, b } = JSON.parse(out.stdout);
    assert.equal(a.status, 'not_red', JSON.stringify(a));
    assert.equal(a.catalog?.find((d) => d.id === 'dependency-added')?.level, 'WARN');
    assert.equal(b.status, 'red', `fallback runner 变更必须让缓存失效：${JSON.stringify(b)}`);
    assert.equal(b.red, true);
  } finally {
    rmSync(copy, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test('auditKnowledge：无 gate 条目仍返回全部 gates 清单；可信根解析失败也保留清单', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '无闸经验', repos: ['lib'], nongate: '机器判不了', source: { issue: '1' } });
    const catalog = [{ id: 'secret-in-code', level: 'FAIL' }, { id: 'dependency-added', level: 'WARN' }];
    const replay = () => ({ status: 'unverified', red: false, reason: 'NO_DEF', catalog });
    const audit = await auditKnowledge(ws, { replay });
    assert.deepEqual([...audit.gates].sort(), ['dependency-added', 'secret-in-code']);
    const unresolved = await auditKnowledge(ws, {
      resolveMainWorktree: () => { throw new Error('git spawn denied'); },
      replay,
    });
    assert.match(unresolved.rootError ?? '', /TRUSTED_ROOT_UNRESOLVED/);
    assert.deepEqual([...unresolved.gates].sort(), ['dependency-added', 'secret-in-code'], '可信根失败仍返回判据清单');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('重放判不了 / 缺夹具 → unverifiedGate 且不改写 gate（判不了不是弱闸）', async () => {
  const ws = tmpWs();
  try {
    const bareDef = loadConstraints(ws).items.find((d) => d.id && !d.negativeFixture);
    assert.ok(bareDef, '内置判据里应有不带负例夹具的条目用来验 unverified 路径');
    await addKnowledge(ws, { rule: '无夹具闸经验', repos: ['lib'], source: { issue: '72' }, gate: bareDef.id });
    const audit = await auditKnowledge(ws);
    assert.equal(audit.weakGate.some((b) => b.gate === bareDef.id), false, '缺夹具不得冒充弱闸');
    assert.equal(audit.unverifiedGate.some((b) => b.gate === bareDef.id), true, JSON.stringify(audit));
    const item = (await readKnowledge(ws)).items.find((i) => i.rule === '无夹具闸经验');
    assert.equal(item.gate, bareDef.id, '判不了不得改写持久状态');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('constraint-cli replay：负例红 + 正例通过（真闸四条里的正例验收）', () => {
  const ws = tmpWs();
  try {
    const cli = fileURLToPath(new URL('../lib/constraint-cli.mjs', import.meta.url));
    const res = spawnSync(process.execPath, [cli], {
      input: JSON.stringify({ mode: 'replay', rulesRoot: ws, gateId: 'secret-in-code' }),
      encoding: 'utf8', timeout: 30000,
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.status, 'red');
    assert.equal(out.red, true);
    assert.equal(out.positive?.checked, true);
    assert.equal(out.positive?.pass, true, JSON.stringify(out.positive));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('secret-in-code 夹具内容仍命中，且本分支自身 diff 不再因夹具被 FAIL', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const rep = replayGate(root, 'secret-in-code');
  assert.equal(rep.status, 'red', JSON.stringify(rep));
  assert.equal(rep.red, true);
  assert.equal(rep.positive?.pass, true);
  const own = checkDiff(root, { base: 'main', scope: ['**'], constraints: BUILTIN });
  assert.notEqual(own.verdict, 'FAIL', JSON.stringify(own.hits.filter((h) => h.level === 'FAIL')));
  assert.equal(own.hits.some((h) => h.id === 'secret-in-code'), false, '夹具假密钥不得成为本分支新增行命中');
});

test('runReplay：负例 UNKNOWN/抛错不判 not_red；正例 UNKNOWN/WARN 不算 pass', () => {
  const policy = { INPUT_SENSITIVE: [] };
  const def = {
    id: 'g-unk', level: 'FAIL',
    negativeFixture: { base: {}, files: {} },
    positiveFixture: { base: {}, files: {} },
  };
  const mod = { loadConstraints: () => ({ items: [def] }), checkDiff: () => { throw new Error('unused'); } };
  const payload = { rulesRoot: 'x', gateId: 'g-unk' };

  const unknown = runReplay(mod, payload, policy, {
    fixtureRunner: () => ({ verdict: 'UNKNOWN', hits: [], reason: 'GIT_FAILED' }),
  });
  assert.equal(unknown.status, 'unverified');
  assert.equal(unknown.red, false);
  assert.match(unknown.reason, /NEGATIVE_VERDICT_UNKNOWN/);

  const throwing = runReplay(mod, payload, policy, {
    fixtureRunner: () => { throw new Error('spawn ENOENT'); },
  });
  assert.equal(throwing.status, 'unverified');
  assert.equal(throwing.red, false);

  for (const verdict of ['UNKNOWN', 'WARN']) {
    let calls = 0;
    const out = runReplay(mod, payload, policy, {
      fixtureRunner: () => (++calls === 1
        ? { verdict: 'FAIL', hits: [{ id: 'g-unk', level: 'FAIL' }] }
        : { verdict, hits: [], warnings: verdict === 'WARN' ? ['w'] : [] }),
    });
    assert.equal(out.status, 'red');
    assert.equal(out.positive?.checked, true);
    assert.equal(out.positive?.pass, false, `正例 ${verdict} 不得算通过`);
    assert.equal(out.positive?.verdict, verdict);
  }

  let okCalls = 0;
  const ok = runReplay(mod, payload, policy, {
    fixtureRunner: () => (++okCalls === 1
      ? { verdict: 'FAIL', hits: [{ id: 'g-unk', level: 'FAIL' }] }
      : { verdict: 'PASS', hits: [] }),
  });
  assert.equal(ok.positive?.pass, true, '正例 PASS 才算通过');
  assert.equal(ok.status, 'red');
});

test('runFixture：夹具路径越界（../、..\\、绝对路径）拒绝，不写/不删临时仓外文件', () => {
  const name = `replay-victim-${process.pid}-${Date.now()}.txt`;
  const victim = join(tmpdir(), name);
  writeFileSync(victim, 'keep', 'utf8');
  const mod = { checkDiff: () => { throw new Error('越界夹具不得跑到 checkDiff'); } };
  const cases = [
    { base: { [`../${name}`]: 'pwn' } },
    { files: { [`..\\${name}`]: 'pwn' } },
    { files: { [victim]: 'pwn' } },
    { deletes: [`../${name}`] },
  ];
  try {
    for (const fx of cases) assert.throws(() => runFixture(mod, {}, fx), /FIXTURE_PATH/);
    assert.equal(readFileSync(victim, 'utf8'), 'keep', '临时仓外文件不得被写入或删除');
  } finally { rmSync(victim, { force: true }); }
});

test('gatesProducedByMerge：搬家/复制既有判据块与改 docs 行都不算产出', () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-move-'));
  try {
    mkdirSync(join(ws, 'lib'), { recursive: true });
    mkdirSync(join(ws, 'docs'), { recursive: true });
    const git = (args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: ws, stdio: 'ignore' });
    git(['init', '-q']);
    const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
    writeFileSync(join(ws, 'lib', 'constraint-defs-core.js'), baseDefs, 'utf8');
    writeFileSync(join(ws, 'docs', 'constraints.md'),
      '# 判据\n\n| id | level | 判据 | 检查 | 处置 |\n| --- | --- | --- | --- | --- |\n| dependency-added | WARN | 旧描述 | 检查 | 处置 |\n', 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    // 把既有 secret-in-code 定义块原样复制到另一个 defs 文件：不算产出。
    const block = defBlocksOf(baseDefs).get('secret-in-code');
    assert.ok(block, '夹具必须取到既有判据块');
    writeFileSync(join(ws, 'lib', 'constraint-defs-copy.js'), `export const COPY = [\n${block}\n];\n`, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'move copy']);
    const mcCopy = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    assert.deepEqual(gatesProducedByMerge(ws, mcCopy, ['secret-in-code']).produced, [], '搬家/复制既有定义不得算产出');
    // 只改 docs/constraints.md 既有判据行：不算产出。
    writeFileSync(join(ws, 'docs', 'constraints.md'),
      '# 判据\n\n| id | level | 判据 | 检查 | 处置 |\n| --- | --- | --- | --- | --- |\n| dependency-added | WARN | 新描述 | 检查 | 处置 |\n', 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'docs row']);
    const mcDocs = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    assert.deepEqual(gatesProducedByMerge(ws, mcDocs, ['dependency-added']).produced, [], '改 docs 行不得算产出');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('auditKnowledge：重放期间条目被并发换上新闸，降级写回不得删除新闸', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, { rule: '并发换闸', repos: ['lib'], source: { issue: '72' }, gate: 'dependency-added' });
    const catalog = [{ id: 'dependency-added', level: 'WARN' }, { id: 'secret-in-code', level: 'FAIL' }];
    let swapped = false;
    const replay = (_root, gateId) => {
      if (gateId === 'dependency-added' && !swapped) {
        swapped = true;
        const file = knowledgeFilePath(ws);
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        raw.items.find((i) => i.id === item.id).gate = 'secret-in-code';
        writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8');
      }
      return { status: 'not_red', red: false, reason: 'NEGATIVE_NOT_HIT', catalog };
    };
    const audit = await auditKnowledge(ws, { replay });
    const cur = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(cur.gate, 'secret-in-code', '并发换上的新闸不得被旧弱闸降级删掉');
    assert.equal(cur.nongate, undefined);
    assert.equal(cur.hardening, undefined);
    assert.equal(audit.weakGate.length, 0);
    assert.ok(audit.unverifiedGate.some((b) => b.id === item.id && b.reason === 'GATE_CHANGED_DURING_AUDIT'), JSON.stringify(audit));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('auditKnowledge：重放结果按 (gate, 判据文件指纹) 缓存，文件未变不重复重放', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '缓存重放', repos: ['lib'], source: { issue: '72' }, gate: 'dependency-added' });
    const catalog = [{ id: 'dependency-added', level: 'WARN' }];
    let calls = 0;
    const replay = () => {
      calls += 1;
      return { status: 'red', red: true, catalog, positive: { checked: true, pass: true } };
    };
    await auditKnowledge(ws, { replay });
    await auditKnowledge(ws, { replay });
    assert.equal(calls, 1, '同一 gate 同一判据文件指纹只重放一次');
    mkdirSync(join(ws, 'lib'), { recursive: true });
    writeFileSync(join(ws, 'lib', 'constraint-engine.js'), 'export const engine = 1;\n', 'utf8');
    await auditKnowledge(ws, { replay });
    assert.equal(calls, 2, '判据引擎实现文件变化后缓存失效重新重放');
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    writeFileSync(join(ws, '.Concerto', 'memory', 'rules.json'), '{"version":1,"rules":[]}\n', 'utf8');
    await auditKnowledge(ws, { replay });
    assert.equal(calls, 3, 'rules.json 变化后缓存失效重新重放');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('auditKnowledge：已 promoted 条目被降级后退回 retired/active，非 force promote 可重入', async () => {
  const ws = tmpWs();
  try {
    seedPromoteLayout(ws);
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '降级后可重入', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const store = await readKnowledge(ws);
    const cur = store.items.find((i) => i.id === item.id);
    cur.status = 'promoted';
    cur.gate = 'dependency-added';
    delete cur.nongate;
    cur.promotion = { state: 'promoted', issueId: '90', at: '2026-01-01T00:00:00.000Z', gateIds: ['dependency-added'], contentHash: '' };
    await writeStore(ws, store);
    const catalog = [{ id: 'dependency-added', level: 'WARN' }, { id: 'secret-in-code', level: 'FAIL' }];
    const replay = (_r, gateId) => (gateId === 'dependency-added'
      ? { status: 'not_red', red: false, reason: 'NEGATIVE_NOT_HIT', catalog }
      : { status: 'red', red: true, catalog, positive: { checked: true, pass: true } });
    const audit = await auditKnowledge(ws, { replay });
    assert.equal(audit.weakGate.some((b) => b.id === item.id), true, JSON.stringify(audit));
    const demoted = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(demoted.gate, undefined);
    assert.ok(demoted.nongate);
    assert.equal(demoted.status, 'active', '降级后状态不得仍是 promoted');
    assert.equal(demoted.promotion?.state, 'retired', '降级后升格态退回 retired');
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const r = await tools.opRegistry.run('promote', { work: ws, knowledge: item.id }, { dir: ws, exec });
    assert.equal(r.ok, true, `非 force promote 应可重入：${r.text ?? ''}`);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promotionExclusion / promotionCandidates：invalidBlame（非法 role / asserted 缺证据 / 残留）都不进候选', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const src = [{ issue: '70' }, { issue: '72' }];
    await addKnowledge(ws, {
      rule: '非法角色归因', tags: ['bad-role'], repos: [repo], nongate: '机器判不了',
      blame: { role: 'root', stage: 'merge', evidence: 'x', source: 'asserted' }, source: src,
    });
    await addKnowledge(ws, {
      rule: '缺证据归因', tags: ['no-evidence'], repos: [repo], nongate: '机器判不了',
      blame: { role: 'implementer', stage: 'implement', evidence: '', source: 'asserted' }, source: src,
    });
    await addKnowledge(ws, {
      rule: '合法归因带无效残留', tags: ['leftover'], repos: [repo], nongate: '机器判不了',
      blame: ASSERTED, invalidBlame: '@blame:root/merge（旧残留）', source: src,
    });
    const items = (await readKnowledge(ws)).items;
    const badRole = items.find((i) => i.rule === '非法角色归因');
    const noEvidence = items.find((i) => i.rule === '缺证据归因');
    const withInvalid = items.find((i) => i.rule === '合法归因带无效残留');
    assert.ok(badRole?.invalidBlame);
    assert.ok(noEvidence?.invalidBlame);
    assert.ok(withInvalid?.invalidBlame, '合法 blame + invalidBlame 残留仍应保留 invalidBlame');
    for (const item of [badRole, noEvidence, withInvalid]) {
      const reason = promotionExclusion(item);
      assert.ok(reason, `应被排除：${item.rule}`);
      assert.match(reason, /归因/);
    }
    assert.match(promotionExclusion(withInvalid), /归因无效/);
    assert.deepEqual((await promotionCandidates(ws)).map((c) => c.rule), []);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('auditKnowledge：可信规则根解析失败 → 全部 gate 进 unverifiedGate，不降级、不改写', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '弱闸经验', repos: ['lib'], source: { issue: '72' }, gate: 'dependency-added' });
    for (const resolveMainWorktree of [
      () => { const e = new Error('spawn git ENOENT'); e.code = 'ENOENT'; throw e; },
      () => null,
    ]) {
      const audit = await auditKnowledge(ws, { resolveMainWorktree });
      assert.match(audit.rootError, /TRUSTED_ROOT_UNRESOLVED/);
      assert.deepEqual(audit.weakGate, []);
      assert.deepEqual(audit.invalidGate, []);
      assert.equal(audit.unverifiedGate.length, 1);
      assert.equal(audit.unverifiedGate[0].gate, 'dependency-added');
      assert.equal(audit.rulesRoot, '');
    }
    const item = (await readKnowledge(ws)).items.find((i) => i.rule === '弱闸经验');
    assert.equal(item.gate, 'dependency-added', '解析失败不得降级改写 gate');
    assert.equal(item.nongate, undefined);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('probeMainWorktree：明确非 git 与 git/spawn 解析失败分开', () => {
  const ws = tmpWs();
  try {
    const nonGit = probeMainWorktree(ws, {
      exec: () => {
        const e = new Error('git failed');
        e.status = 128;
        e.stderr = 'fatal: not a git repository (or any of the parent directories): .git';
        throw e;
      },
    });
    assert.deepEqual(nonGit, { ok: true, paths: [] });
    const failed = probeMainWorktree(ws, {
      exec: () => { const e = new Error('spawnSync git ENOENT'); e.code = 'ENOENT'; throw e; },
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'ENOENT');
    assert.throws(() => mainWorktreeOf(ws, {
      exec: () => { const e = new Error('spawnSync git ENOENT'); e.code = 'ENOENT'; throw e; },
    }), /无法解析主工作树（ENOENT）/);
    assert.equal(mainWorktreeOf(ws, {
      exec: () => {
        const e = new Error('git failed');
        e.status = 128;
        e.stderr = 'fatal: not a git repository (or any of the parent directories): .git';
        throw e;
      },
    }), '');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('weakGate 在过滤撞空时也要出（不得被「没有匹配条目」提前 return 藏掉）', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '弱闸经验', tags: ['real-tag'], repos: ['lib'], source: { issue: '72' }, gate: 'dependency-added' });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    const out = await mem.execute({ action: 'knowledge', tags: ['no-match'] }, {});
    assert.match(out.report, /没有匹配的知识条目/);
    assert.match(out.report, /归宿校验/);
    assert.match(out.report, /dependency-added/, '过滤撞空时弱闸被静默吞掉');
    // 有命中时原 gate id 仍能在条目 @nongate 文案里看到
    const out2 = await mem.execute({ action: 'knowledge', tags: ['real-tag'] }, {});
    assert.match(out2.report, /dependency-added/);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promotionCandidates：正向白名单（确认归因 + nongate + 复发 ≥2 + 可升格状态）；有界；implied/lead/draft/已升格排除', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    await addKnowledge(ws, { rule: '主观经验甲 @x', repos: [repo], nongate: '机器判不了甲', blame: ASSERTED, source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    await addKnowledge(ws, { rule: '主观经验乙 @y', repos: [repo], nongate: '机器判不了乙', blame: { role: 'reviewer', stage: 'review', evidence: '', source: 'signal' }, source: [{ issue: '71', role: 'worker' }] });
    await addKnowledge(ws, { rule: '带闸经验', repos: [repo], gate: 'secret-in-code', blame: ASSERTED, source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    await addKnowledge(ws, { rule: 'implied 未确认', repos: [repo], nongate: '机器判不了', source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    await addKnowledge(ws, { rule: '流程归因', repos: [repo], nongate: '机器判不了', blame: { role: 'lead', stage: 'dispatch', evidence: '', source: 'signal' }, source: [{ issue: '70' }, { issue: '72' }] });
    await addKnowledge(ws, { rule: '草稿条目', repos: [repo], nongate: '机器判不了', status: 'draft', blame: ASSERTED, source: [{ issue: '70' }, { issue: '72' }] });
    await addKnowledge(ws, { rule: '已在升格', repos: [repo], nongate: '机器判不了', blame: ASSERTED, promotion: { state: 'opened', issueId: '9' }, source: [{ issue: '70' }, { issue: '72' }] });
    const cands = await promotionCandidates(ws);
    assert.deepEqual(cands.map((c) => c.rule), ['主观经验甲 @x']);
    assert.equal(PROMOTE_MIN, 2);
    assert.equal(PROMOTION_LIMIT, 20);
    assert.equal((await promotionCandidates(ws, { min: 1 })).length, 2);
    assert.equal((await promotionCandidates(ws, { limit: 1 })).length, 1);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('archiveStale：看 lastVerifiedAt，清除「复发免死」；未验证的复发候选照样过期', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const { item: verified } = await addKnowledge(ws, {
      rule: '刚验证的复发条目', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      lastVerifiedAt: new Date().toISOString(), source: [{ issue: '70' }, { issue: '72' }],
    });
    const { item: unverified } = await addKnowledge(ws, {
      rule: '高复发但没验证', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const { item: plain } = await addKnowledge(ws, { rule: '普通条目', repos: [repo], source: { issue: '1' } });
    const store = await readKnowledge(ws);
    for (const it of store.items) {
      if (it.id === verified.id) continue;
      it.createdAt = '2000-01-01T00:00:00.000Z';
      // 未验证条目就算刚被用过（lastUsedAt=now）也不能续命：过期只看验证时间。
      it.lastUsedAt = it.id === unverified.id ? new Date().toISOString() : '2000-01-01T00:00:00.000Z';
    }
    await writeStore(ws, store);
    assert.equal(await archiveStale(ws, 90), 2, '未验证的复发候选 + 普通条目都过期');
    const after = (await readKnowledge(ws)).items;
    assert.equal(after.find((i) => i.id === verified.id).status, 'active', '刚验证的条目保留');
    assert.equal(after.find((i) => i.id === unverified.id).status, 'stale');
    assert.equal(after.find((i) => i.id === plain.id).status, 'stale');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：写 promotion、body 带可执行 ## 怎么做、写域按 repos 定位；二次 ALREADY_PROMOTED；force 重开', async () => {
  const ws = tmpWs();
  try {
    seedPromoteLayout(ws);
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '冲突别手撕，先 abort 再重放',
      detail: '合并撞车时手改会把上游改动抹掉',
      repos: [repo],
      tags: ['merge', 'git'],
      nongate: '「该保留哪边」要人看语义',
      blame: ASSERTED,
      source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const run = (args) => tools.opRegistry.run('promote', { work: ws, ...args }, { dir: ws, exec });
    const res = await run({ knowledge: item.id });
    assert.equal(res.ok, true, `promote 应成功：${res.text ?? ''}`);
    const created = await getIssue(ws, res.data.id);
    assert.ok(created, '升格单应存在');
    assert.equal(created.status, 'READY');
    assert.ok(created.title.startsWith('【升格】'), created.title);
    assert.ok(created.title.includes('冲突别手撕'), created.title);
    assert.ok(created.body.includes(`原教训（${item.id}）`), created.body);
    assert.ok(created.body.includes('@nongate:（为什么机器判不了）：「该保留哪边」'), created.body);
    assert.ok(created.body.includes('复发来源 issue：#70、#72'), created.body);
    assert.ok(created.body.includes('lib/constraint-defs.js'), 'body 必须指向 DEFS（拆分后的判据本体）');
    const plan = planSectionOf(created.body);
    assert.equal(plan.ok, true, `body 必须带可执行 ## 怎么做：${plan.reason}`);
    const named = planPathsOf(plan.text);
    assert.ok(named.length > 0, '怎么做段要点名仓库路径');
    for (const p of named) assert.equal(inScope(p, created.write_scope), true, `怎么做段点名路径 ${p} 应落在 write_scope`);
    assert.deepEqual(created.write_scope, [
      'lib/constraint-defs.js',
      'lib/constraint-defs-*.js',
      'lib/concerto-constraints.js',
      'scripts/self-check-constraints.mjs',
      'test/**',
      'docs/**',
      'changelog.d/**',
    ]);
    assert.equal(created.write_scope.includes('CHANGELOG.md'), false, '不得授权直改 CHANGELOG.md');
    assert.deepEqual(new Set(created.tags), new Set(['升格', 'merge', 'git']));
    assert.ok(res.text.includes('op:"submit"'), res.text);

    const { items } = await listKnowledge(ws);
    assert.equal(items.length, 1);
    assert.equal(items[0].status, 'active');
    assert.equal(items[0].promotion?.state, 'opened');
    assert.equal(items[0].promotion?.issueId, String(created.id));
    assert.match(items[0].promotion?.contentHash ?? '', /^[0-9a-f]{16}$/);

    const again = await run({ knowledge: item.id });
    assert.equal(again.ok, false);
    assert.equal(again.data?.code, 'ALREADY_PROMOTED');
    assert.equal(String(again.data?.id), String(created.id));
    assert.match(again.text, /ALREADY_PROMOTED/);
    assert.equal((await loadIssues(ws)).issues.length, 1, '幂等拒绝不得再开单');

    const forced = await run({ knowledge: item.id, force: true });
    assert.equal(forced.ok, true, 'force 允许重开');
    assert.notEqual(String(forced.data.id), String(created.id));
    assert.equal((await loadIssues(ws)).issues.length, 2);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：上次建单后 promotion 写回失败，重试复用同一张升格单并补写 promotion（不重复开单）', async () => {
  const ws = tmpWs();
  try {
    seedPromoteLayout(ws);
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '写回失败后重试复用升格单', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const run = (args) => tools.opRegistry.run('promote', { work: ws, ...args }, { dir: ws, exec });
    const first = await run({ knowledge: item.id });
    assert.equal(first.ok, true, `首次 promote 应成功：${first.text ?? ''}`);
    const issueId = String(first.data.id);
    // 模拟半途失败：单已建好，但条目 promotion 没写成。
    const store = await readKnowledge(ws);
    delete store.items.find((i) => i.id === item.id).promotion;
    await writeStore(ws, store);
    const retry = await run({ knowledge: item.id });
    assert.equal(retry.ok, true, `重试 promote 应成功：${retry.text ?? ''}`);
    assert.equal(String(retry.data.id), issueId, '重试必须复用已建升格单');
    assert.equal(retry.data.reused, true);
    assert.equal((await loadIssues(ws)).issues.length, 1, '不得重复开第二张单');
    const cur = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(cur.promotion?.issueId, issueId);
    assert.equal(cur.promotion?.state, 'opened');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：contentHash 变化时 ALREADY_PROMOTED 明确告知差异；旧数据空 hash 兼容', async () => {
  const ws = tmpWs();
  try {
    seedPromoteLayout(ws);
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '幂等键读 contentHash', detail: '原内容', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const run = (args) => tools.opRegistry.run('promote', { work: ws, ...args }, { dir: ws, exec });
    const first = await run({ knowledge: item.id });
    assert.equal(first.ok, true, first.text ?? '');
    const same = await run({ knowledge: item.id });
    assert.equal(same.data?.code, 'ALREADY_PROMOTED');
    assert.equal(same.data?.hashChanged, false, '内容未变应判同请求幂等');
    assert.doesNotMatch(same.text, /内容已变/);

    // 条目内容被修订但原升格关系仍活跃：不能静默当同一请求，也不得新建第二张单。
    const store = await readKnowledge(ws);
    store.items.find((i) => i.id === item.id).detail = '修订后的内容';
    await writeStore(ws, store);
    const changed = await run({ knowledge: item.id });
    assert.equal(changed.ok, false);
    assert.equal(changed.data?.code, 'ALREADY_PROMOTED');
    assert.equal(changed.data?.hashChanged, true, '内容已变须带出差异');
    assert.match(changed.text, /内容已变/);
    assert.match(changed.text, /contentHash/);
    assert.equal((await loadIssues(ws)).issues.length, 1, '不得新建第二张升格单');

    // 旧数据 contentHash 为空：无从判断，按同请求幂等处理并说明。
    const legacyStore = await readKnowledge(ws);
    delete legacyStore.items.find((i) => i.id === item.id).promotion.contentHash;
    await writeStore(ws, legacyStore);
    const legacy = await run({ knowledge: item.id });
    assert.equal(legacy.data?.code, 'ALREADY_PROMOTED');
    assert.equal(legacy.data?.hashChanged, false, '旧数据空 hash 不得误报变更');
    assert.match(legacy.text, /旧数据未记 contentHash/);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote --force 对已晋升（promoted、无 nongate）条目：整条绕开候选闸重开新单；旧单迟到结算不覆盖新 promotion', async () => {
  const ws = tmpWs();
  try {
    seedPromoteLayout(ws);
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '已晋升的教训要能重开升格', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const run = (args) => tools.opRegistry.run('promote', { work: ws, ...args }, { dir: ws, exec });
    const first = await run({ knowledge: item.id });
    assert.equal(first.ok, true, `首次 promote 应成功：${first.text ?? ''}`);
    const oldIssueId = String(first.data.id);

    // 模拟旧升格单已验证落地：条目晋升（gate 写回、nongate 删除、status=promoted）。
    const store = await readKnowledge(ws);
    const cur = store.items.find((i) => i.id === item.id);
    cur.status = 'promoted';
    cur.gate = 'secret-in-code';
    delete cur.nongate;
    cur.promotion = { ...cur.promotion, state: 'promoted', gateIds: ['secret-in-code'] };
    await writeStore(ws, store);

    const normal = await run({ knowledge: item.id });
    assert.equal(normal.ok, false, '已晋升条目不 force 仍须 ALREADY_PROMOTED');
    assert.equal(normal.data?.code, 'ALREADY_PROMOTED', normal.text ?? '');
    assert.equal((await loadIssues(ws)).issues.length, 1, '被拒不得新开单');

    const forced = await run({ knowledge: item.id, force: true });
    assert.equal(forced.ok, true, `已晋升条目 force 应成功：${forced.text ?? ''}`);
    const newIssueId = String(forced.data.id);
    assert.notEqual(newIssueId, oldIssueId);
    assert.equal((await loadIssues(ws)).issues.length, 2, 'force 必须真正新开一张升格单');
    const reopened = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(reopened.promotion?.state, 'opened');
    assert.equal(reopened.promotion?.issueId, newIssueId);
    assert.deepEqual(reopened.promotion?.gateIds, ['secret-in-code'], '重开时保留旧 gate，重验通过后继续追认');
    assert.equal(reopened.status, 'active', '重开期间条目退回 active 等待重验');
    assert.equal(reopened.gate, undefined);
    assert.equal(reopened.lastVerifiedAt, undefined);
    assert.match(reopened.nongate ?? '', /原判据 @gate:secret-in-code/, '重开时记录原判据来源');
    const forcedIssue = await getIssue(ws, newIssueId);
    assert.ok(forcedIssue.body.includes('@nongate:（为什么机器判不了）'), forcedIssue.body);
    assert.equal(/undefined/.test(forcedIssue.body), false, '已晋升条目重开时 body 不得出现 undefined');

    // 旧升格单迟到结算：生命周期按当前 promotion.issueId 匹配，不得把新关系退回/覆盖。
    await upsertIssue(ws, { id: oldIssueId, status: 'RUNNING' });
    const late = await settleIssue(ws, oldIssueId, { ok: true, merged: true });
    assert.equal(late.ok, true, JSON.stringify(late));
    const after = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(after.promotion?.state, 'opened', '旧单结算不得把新 promotion 退回 retired');
    assert.equal(after.promotion?.issueId, newIssueId, '旧单结算不得覆盖新 promotion.issueId');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：非候选 → NOT_CANDIDATE（带原因）；repos 定位失败 → UNSUPPORTED_SCOPE；都不写台账', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const { item: gateItem } = await addKnowledge(ws, { rule: '带闸不升格', repos: [repo], gate: 'secret-in-code', blame: ASSERTED, source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    const { item: freshItem } = await addKnowledge(ws, { rule: '复发不够', repos: [repo], nongate: '机器判不了', blame: ASSERTED, source: [{ issue: '71', role: 'worker' }] });
    const { item: impliedItem } = await addKnowledge(ws, { rule: 'implied 不升格', repos: [repo], nongate: '机器判不了', source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    const { item: leadItem } = await addKnowledge(ws, { rule: 'lead 归因不升格', repos: [repo], nongate: '机器判不了', blame: { role: 'lead', stage: 'dispatch', evidence: '', source: 'signal' }, source: [{ issue: '70' }, { issue: '72' }] });
    const { item: orphanRepoItem } = await addKnowledge(ws, { rule: '仓库定位不到', repos: ['no-such-repo'], nongate: '机器判不了', blame: ASSERTED, source: [{ issue: '70' }, { issue: '72' }] });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const run = (kid) => tools.opRegistry.run('promote', { work: ws, knowledge: kid }, { dir: ws, exec });

    const r1 = await run('no-such-id');
    assert.equal(r1.data?.code, 'NOT_CANDIDATE');
    assert.match(r1.text, /没有这条知识/);

    const r2 = await run(gateItem.id);
    assert.equal(r2.data?.code, 'NOT_CANDIDATE');
    assert.match(r2.text, /@nongate/);

    const r3 = await run(freshItem.id);
    assert.equal(r3.data?.code, 'NOT_CANDIDATE');
    assert.match(r3.text, /复发 1 < 2/);

    const r4 = await run(impliedItem.id);
    assert.equal(r4.data?.code, 'NOT_CANDIDATE');
    assert.match(r4.text, /implied/);

    const r5 = await run(leadItem.id);
    assert.equal(r5.data?.code, 'NOT_CANDIDATE');
    assert.match(r5.text, /lead\/dispatch/);

    const r6 = await run(orphanRepoItem.id);
    assert.equal(r6.data?.code, 'UNSUPPORTED_SCOPE');
    assert.match(r6.text, /UNSUPPORTED_SCOPE/);

    assert.equal((await loadIssues(ws)).issues.length, 0, '被拒的 promote 不得写台账');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：repos 支持 owner/repo slug 与相对路径，定位到子仓并写回 repo', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-slug-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    // 真 git 仓：slug 必须靠真实 remote 精确匹配；相对路径走路径精确匹配。
    for (const rel of ['my-repo', 'nested/other-repo']) {
      mkdirSync(join(ws, rel), { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: join(ws, rel), stdio: 'ignore' });
      seedPromoteLayout(join(ws, rel));
    }
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/my-repo.git'], { cwd: join(ws, 'my-repo'), stdio: 'ignore' });
    const { item: a } = await addKnowledge(ws, {
      rule: 'slug 仓库经验', repos: ['owner/my-repo'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const { item: b } = await addKnowledge(ws, {
      rule: '相对路径仓库经验', repos: ['nested/other-repo'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '71' }, { issue: '73' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const run = (kid) => tools.opRegistry.run('promote', { work: ws, knowledge: kid }, { dir: ws, exec });
    const ra = await run(a.id);
    assert.equal(ra.ok, true, ra.text);
    assert.equal((await getIssue(ws, ra.data.id)).repo, 'my-repo');
    const rb = await run(b.id);
    assert.equal(rb.ok, true, rb.text);
    assert.equal((await getIssue(ws, rb.data.id)).repo, 'other-repo');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('升格晋升清掉 hardening 候选；已 promoted 重复同步不刷新 lastVerifiedAt', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '晋升后清候选', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.hardening = {
      gate: 'dependency-added', state: 'candidate', reason: 'NEGATIVE_NOT_RED', evidenceId: item.id, at: '2026-01-01T00:00:00.000Z',
    };
    cur.promotion = { state: 'opened', issueId: '77', at: '2026-01-01T00:00:00.000Z', gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    assert.equal((await hardeningCandidates(ws)).some((h) => h.id === item.id), true, '晋升前是候选');
    await promotePromotionForIssue(ws, '77', ['secret-in-code']);
    const promoted = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(promoted.hardening, undefined, '晋升后 hardening 候选必须清除');
    assert.equal((await hardeningCandidates(ws)).some((h) => h.id === item.id), false);
    assert.equal(promoted.status, 'promoted');
    const stamp = '2020-01-01T00:00:00.000Z';
    const aged = await readKnowledge(ws);
    aged.items.find((i) => i.id === item.id).lastVerifiedAt = stamp;
    await writeStore(ws, aged);
    await promotePromotionForIssue(ws, '77', ['secret-in-code']);
    const again = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(again.lastVerifiedAt, stamp, '已 promoted 重复同步不得刷新 lastVerifiedAt');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promotePromotionForIssue：多 @gate 线索按稳定顺序选 gate，不随报告顺序漂移', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, {
      rule: '多闸顺序', repos: ['lib'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.promotion = { state: 'opened', issueId: '78', at: '2026-01-01T00:00:00.000Z', gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    await promotePromotionForIssue(ws, '78', ['zeta-gate', 'alpha-gate']);
    const first = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(first.gate, 'alpha-gate');
    await promotePromotionForIssue(ws, '78', ['zeta-gate', 'alpha-gate']);
    const same = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(same.gate, 'alpha-gate');
    const reversedSeed = await readKnowledge(ws);
    const rev = reversedSeed.items.find((i) => i.id === item.id);
    rev.promotion = { ...rev.promotion, state: 'opened' };
    await writeStore(ws, reversedSeed);
    await promotePromotionForIssue(ws, '78', ['alpha-gate', 'zeta-gate']);
    const second = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(second.gate, 'alpha-gate');
    // 后续调用只追加更大的 gate 或只传部分 gate：item.gate 取合并后全量排序最小，不随 addGates 顺序漂移。
    await promotePromotionForIssue(ws, '78', ['zeta-gate']);
    const appended = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.deepEqual(appended.promotion.gateIds, ['alpha-gate', 'zeta-gate']);
    assert.equal(appended.gate, 'alpha-gate');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('已 promoted 后报告新增 @gate 线索必须补验并追加；合并后 gateIds/gate 全量排序', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-supplement-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'lib'), { recursive: true });
    const git = (args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: ws, stdio: 'ignore' });
    git(['init', '-q']);
    const corePath = join(ws, 'lib', 'constraint-defs-core.js');
    const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
    writeFileSync(corePath, baseDefs, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    const modFirst = baseDefs.replace("    action: '打回并轮换凭证',", "    action: '打回并轮换凭证（升格单产出）',");
    const modBoth = modFirst.replace("    action: '人工确认鉴权是否被削弱（只收紧不放宽）',", "    action: '人工确认鉴权是否被削弱（只收紧不放宽，升格单产出）',");
    assert.notEqual(modFirst, baseDefs);
    assert.notEqual(modBoth, modFirst);
    writeFileSync(corePath, modBoth, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-51']);
    const mc = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '部分通过后补验', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.status = 'active';
    delete cur.gate;
    cur.nongate = '机器判不了';
    cur.promotion = { state: 'opened', issueId: '51', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    const row = { id: '51', status: 'DONE', closedReason: 'merged', mergeCommit: mc, report: '新增判据 @gate:secret-in-code。' };
    assert.equal(await syncPromotionForIssue(ws, '51', row), 1);
    let after = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(after.promotion.state, 'promoted');
    assert.deepEqual(after.promotion.gateIds, ['secret-in-code']);
    assert.equal(after.gate, 'secret-in-code');
    // 后续终态写补上另一条线索：不得因已 promoted 早退，必须补验并只追加通过的项。
    row.report = '新增判据 @gate:secret-in-code，另产出 @gate:auth-weakened。';
    assert.equal(await syncPromotionForIssue(ws, '51', row), 1);
    after = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.deepEqual(after.promotion.gateIds, ['auth-weakened', 'secret-in-code'], JSON.stringify(after.promotion));
    assert.equal(after.gate, 'auth-weakened', 'gate 取合并后 gateIds 排序最小');
    const stamp = after.lastVerifiedAt;
    assert.equal(await syncPromotionForIssue(ws, '51', row), 0, '线索全部纳入后再次终态写应幂等早退');
    assert.equal((await readKnowledge(ws)).items.find((i) => i.id === item.id).lastVerifiedAt, stamp);
    // #327：早退必须清掉残留的待验证簿记，否则 retryPendingPromotions 每轮空扫。
    const stale = await readKnowledge(ws);
    const staleItem = stale.items.find((i) => i.id === item.id);
    staleItem.promotion.reason = '待验证：上次取回超时';
    staleItem.promotion.attempts = 2;
    staleItem.promotion.lastAttemptAt = new Date(0).toISOString();
    await writeStore(ws, stale);
    assert.equal(await syncPromotionForIssue(ws, '51', row), 0, '已全部纳入仍是幂等早退');
    const cleaned = (await readKnowledge(ws)).items.find((i) => i.id === item.id).promotion;
    assert.equal(cleaned.reason, undefined, '残留待验证原因必须清掉');
    assert.equal(cleaned.attempts, undefined);
    assert.equal(cleaned.lastAttemptAt, undefined);
    assert.equal((await retryPendingPromotions(ws, { now: Date.now() })).retried, 0, '清理后周期扫描不再空转');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('code_memory action=knowledge 固定展示「升格候选」段（撞空也有；已确认归因才列）', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    await addKnowledge(ws, { rule: '候选条目', tags: ['real-tag'], repos: [repo], nongate: '机器判不了', blame: ASSERTED, source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    const out = await mem.execute({ action: 'knowledge', tags: ['no-match'] }, {});
    assert.match(out.report, /## 升格候选/);
    assert.match(out.report, /候选条目/);
    assert.match(out.report, /最多列 20 条/);

    const emptyWs = tmpWs();
    try {
      const tools2 = createTools({ workDir: () => emptyWs, isAuthorizedWorkspace: () => true });
      const mem2 = tools2.tools.find((x) => x.name === 'code_memory');
      const empty = await mem2.execute({ action: 'knowledge' }, {});
      assert.match(empty.report, /## 升格候选/);
      assert.match(empty.report, /无候选/);
    } finally { rmSync(emptyWs, { recursive: true, force: true }); }
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('指纹：同指纹自动合并计复发；同义不同指纹不自动合并', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const fp = { gateId: 'merge-conflict', pathClass: 'lib', errorCode: 'MERGE_CONFLICT' };
    await addKnowledge(ws, { rule: '合并冲突先回滚再重放', repos: [repo], fingerprint: fp, source: { issue: '1', role: 'worker' } });
    const same = await addKnowledge(ws, { rule: '措辞完全不同的同一坑', repos: [repo], fingerprint: fp, source: { issue: '2', role: 'worker' } });
    assert.equal(same.merged, true, '同指纹自动合并（不看措辞）');
    assert.equal(recurrenceOf((await readKnowledge(ws)).items[0]), 2);
    const before = (await listKnowledge(ws)).items.length;
    await addKnowledge(ws, { rule: '合并冲突先回滚再重放', repos: [repo], fingerprint: { ...fp, errorCode: 'OTHER' }, source: { issue: '3', role: 'worker' } });
    assert.equal((await listKnowledge(ws)).items.length, before + 1, '不同指纹不自动合并');
    const back = (await readKnowledge(ws)).items.find((i) => i.fingerprint?.errorCode === 'OTHER');
    assert.deepEqual(back.fingerprint, { ...fp, errorCode: 'OTHER' });

    // 一侧有指纹一侧无指纹：不得凭文本 Jaccard 合并（否则手记被新条吞并、伪造复发计数）。
    const noFp = await addKnowledge(ws, { rule: '合并冲突先回滚再重放', repos: [repo], source: { issue: '4', role: 'worker' } });
    assert.equal(noFp.merged, false, '无指纹新条不得并进有指纹条目');
    const manual = await addKnowledge(ws, { rule: '手记独有经验', repos: [repo], source: { issue: '5', role: 'worker' } });
    assert.equal(manual.merged, false);
    const withFp = await addKnowledge(ws, { rule: '手记独有经验', repos: [repo], fingerprint: { gateId: 'other-fp' }, source: { issue: '6', role: 'worker' } });
    assert.equal(withFp.merged, false, '有指纹新条不得并进无指纹条目');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('sameCause 显式同因优先于指纹差异：同因跨仓不同指纹仍合并计数（H2）', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, {
      rule: '甲仓同因经验', repos: ['repo-a'], sameCause: 'cause-fp', fingerprint: { gateId: 'a' }, source: { issue: '1', role: 'worker' },
    });
    const second = await addKnowledge(ws, {
      rule: '乙仓同因经验', repos: ['repo-b'], sameCause: 'cause-fp', fingerprint: { gateId: 'b' }, source: { issue: '2', role: 'worker' },
    });
    assert.equal(second.merged, true, '显式同因不得被不同指纹短路');
    const items = (await readKnowledge(ws)).items;
    assert.equal(items.length, 1);
    assert.equal(recurrenceOf(items[0]), 2);
    assert.deepEqual(items[0].repos.sort(), ['repo-a', 'repo-b']);
    assert.deepEqual(items[0].fingerprint, { gateId: 'a' }, '合并时保留已有指纹');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('升格单 cancel 后 promotion 退回 retired，条目重新成为候选（不永久排除）', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '取消升格后可再升格', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }],
    });
    await upsertIssue(ws, { id: '9', title: '升格单', status: 'RUNNING' });
    const store = await readKnowledge(ws);
    store.items.find((i) => i.id === item.id).promotion = { state: 'opened', issueId: '9', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, store);
    assert.equal((await promotionCandidates(ws)).some((c) => c.id === item.id), false, '升格中不进候选');
    const runtime = createRuntime({ ctx: { get: () => null }, config: {} });
    const res = await runtime.cancelIssue(ws, '9', null);
    assert.equal(res.ok, true, res.text);
    const after = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(after.promotion.state, 'retired');
    assert.equal((await promotionCandidates(ws)).some((c) => c.id === item.id), true, '取消后应重新成为候选');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('跨进程锁：多进程并发 addKnowledge 不丢更新（sourceKeys 计数完整）', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const modUrl = new URL('../lib/concerto-knowledge.js', import.meta.url).href;
    const code = `import { addKnowledge } from ${JSON.stringify(modUrl)};\nawait addKnowledge(${JSON.stringify(ws)}, { rule: '并发同一条经验', repos: [${JSON.stringify(repo)}], source: { issue: process.argv[1], role: 'worker' } });`;
    const children = Array.from({ length: 4 }, (_, i) => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', code, String(i + 1)], { stdio: 'ignore' });
      p.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`child exit ${c}`))));
      p.on('error', reject);
    }));
    await Promise.all(children);
    const items = (await listKnowledge(ws)).items;
    assert.equal(items.length, 1, '并发 add 合并成一条');
    assert.equal(items[0].hits, 3);
    assert.equal(recurrenceOf(items[0]), 4, '4 个进程的 source 都要在（跨进程锁没丢更新）');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：repos 按真实 remote slug 定位，同名目录不误配、名称歧义拒绝', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-remote-'));
  const ws2 = mkdtempSync(join(tmpdir(), 'promote-ambig-'));
  const git = (args, cwd) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    for (const [rel, url] of [
      ['my-repo', 'https://github.com/owner3/my-repo.git'],
      ['my-repo-app', 'https://github.com/other/my-repo-app.git'],
    ]) {
      mkdirSync(join(ws, rel), { recursive: true });
      git(['init', '-q'], join(ws, rel));
      git(['remote', 'add', 'origin', url], join(ws, rel));
      seedPromoteLayout(join(ws, rel));
    }
    const { item: real } = await addKnowledge(ws, {
      rule: '真实 slug 仓库经验', repos: ['owner3/my-repo'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const { item: wrong } = await addKnowledge(ws, {
      rule: '伪造 owner 的 slug', repos: ['owner/my-repo'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const run = (kid) => tools.opRegistry.run('promote', { work: ws, knowledge: kid }, { dir: ws, exec });
    const good = await run(real.id);
    assert.equal(good.ok, true, good.text);
    assert.equal((await getIssue(ws, good.data.id)).repo, 'my-repo');
    const bad = await run(wrong.id);
    assert.equal(bad.data?.code, 'UNSUPPORTED_SCOPE', 'remote 不匹配的 owner/repo 不得靠同名目录兜底');
    assert.match(bad.text, /remote slug 在仓库里找不到/);

    mkdirSync(join(ws2, '.Concerto', 'memory'), { recursive: true });
    for (const rel of ['a/my-repo', 'b/my-repo']) mkdirSync(join(ws2, rel, '.git'), { recursive: true });
    const { item: ambiguous } = await addKnowledge(ws2, {
      rule: '同名目录歧义', repos: ['my-repo'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const tools2 = createTools({ workDir: () => ws2, isAuthorizedWorkspace: () => true, config: {} });
    const r = await tools2.opRegistry.run('promote', { work: ws2, knowledge: ambiguous.id }, { dir: ws2, exec });
    assert.equal(r.data?.code, 'UNSUPPORTED_SCOPE');
    assert.match(r.text, /多个仓库/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(ws2, { recursive: true, force: true });
  }
});

test('settleIssue：FAILED/中止退回 retired 可再升格，合并但无判据产出不 promoted 只退回候选并记原因', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '结算后重开升格', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }],
    });
    for (const [id, outcome, expectStatus, expectPromo, expectCandidate] of [
      ['11', { ok: false, error: 'boom' }, 'FAILED', 'retired', true],
      ['13', { ok: true, closedReason: 'abandoned', closedBy: 'tester', reason: 'aborted' }, 'DONE', 'retired', true],
      ['12', { ok: true, merged: true }, 'DONE', 'retired', true],
    ]) {
      await upsertIssue(ws, { id, title: '升格单', status: 'RUNNING' });
      const store = await readKnowledge(ws);
      const cur = store.items.find((i) => i.id === item.id);
      cur.status = 'active';
      delete cur.lastVerifiedAt;
      cur.promotion = { state: 'opened', issueId: id, at: new Date().toISOString(), gateIds: [], contentHash: '' };
      await writeStore(ws, store);
      assert.equal((await promotionCandidates(ws)).some((c) => c.id === item.id), false);
      const res = await settleIssue(ws, id, outcome);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.status, expectStatus);
      const after = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
      assert.equal(after.promotion.state, expectPromo);
      if (expectPromo === 'promoted') assert.equal(after.status, 'promoted');
      else {
        assert.equal(after.status, 'active', '未验证产出的条目不得置 promoted，保留原状态');
        assert.equal(after.lastVerifiedAt, undefined, '未验证产出不得写 lastVerifiedAt');
      }
      if (outcome.merged) assert.match(after.promotion.reason ?? '', /没有 @gate 线索/, '合并但无判据产出要记录失败原因');
      assert.equal((await promotionCandidates(ws)).some((c) => c.id === item.id), expectCandidate);
    }
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('code_memory：「把闸变硬候选」段展示弱闸退回的 hardening 记录', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, {
      rule: '待加固经验', repos: ['lib'], nongate: '机器判不了',
      hardening: { gate: 'dependency-added', state: 'candidate', reason: '负例重放不红', evidenceId: 'k-evidence', at: '2026-01-01T00:00:00Z' },
    });
    assert.equal(item.hardening?.gate, 'dependency-added');
    const cands = await hardeningCandidates(ws);
    assert.equal(cands.length, 1);
    assert.equal(cands[0].evidenceId, 'k-evidence');
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    const out = await mem.execute({ action: 'knowledge' }, {});
    assert.match(out.report, /## 把闸变硬候选（1）/);
    assert.match(out.report, /k-evidence｜@gate:dependency-added｜负例重放不红｜待加固经验/);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：remote 读取失败时 slug 定位 fail-closed，绝不走目录名兜底', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-badgit-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    // 只有 .git 目录、不是真仓库：git remote -v 失败 → remotesError，必须拒而不是按目录名猜。
    mkdirSync(join(ws, 'my-repo', '.git'), { recursive: true });
    const { item } = await addKnowledge(ws, {
      rule: 'remote 读不到的仓库', repos: ['owner/my-repo'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const r = await tools.opRegistry.run('promote', { work: ws, knowledge: item.id }, { dir: ws, exec });
    assert.equal(r.data?.code, 'UNSUPPORTED_SCOPE', r.text);
    assert.match(r.text, /remote 无法核对/);
    assert.equal((await loadIssues(ws)).issues.length, 0, '被拒的 promote 不得写台账');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：无 remote 的仓库不做 slug 目录名兜底（fail-closed UNSUPPORTED_SCOPE）', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-noremote-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'my-repo'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: join(ws, 'my-repo'), stdio: 'ignore' });
    const { item } = await addKnowledge(ws, {
      rule: '没有 remote 的仓库', repos: ['owner/my-repo'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const r = await tools.opRegistry.run('promote', { work: ws, knowledge: item.id }, { dir: ws, exec });
    assert.equal(r.data?.code, 'UNSUPPORTED_SCOPE', r.text);
    assert.match(r.text, /remote slug 在仓库里找不到/);
    assert.equal((await loadIssues(ws)).issues.length, 0, '被拒的 promote 不得写台账');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：git spawn 失败时 slug 定位 fail-closed（不把失败当无 remote 兜底）', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-spawnfail-'));
  const oldPath = process.env.PATH;
  const oldPathWin = process.env.Path;
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'my-repo'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: join(ws, 'my-repo'), stdio: 'ignore' });
    const { item } = await addKnowledge(ws, {
      rule: 'git 跑不起来的仓库', repos: ['owner/my-repo'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    process.env.PATH = '';
    if (oldPathWin !== undefined) process.env.Path = '';
    let r;
    try {
      r = await tools.opRegistry.run('promote', { work: ws, knowledge: item.id }, { dir: ws, exec });
    } finally {
      process.env.PATH = oldPath;
      if (oldPathWin !== undefined) process.env.Path = oldPathWin;
    }
    assert.equal(r.data?.code, 'UNSUPPORTED_SCOPE', r.text);
    assert.match(r.text, /remote 无法核对/);
    assert.equal((await loadIssues(ws)).issues.length, 0, '被拒的 promote 不得写台账');
  } finally {
    process.env.PATH = oldPath;
    if (oldPathWin !== undefined) process.env.Path = oldPathWin;
    rmSync(ws, { recursive: true, force: true });
  }
});

test('promote：repos 命中多个仓库时 UNSUPPORTED_SCOPE，不落主工作区根台账', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-multi-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    for (const rel of ['repo-a', 'repo-b']) {
      mkdirSync(join(ws, rel), { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: join(ws, rel), stdio: 'ignore' });
    }
    const { item } = await addKnowledge(ws, {
      rule: '多仓库升格', repos: ['repo-a', 'repo-b'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const r = await tools.opRegistry.run('promote', { work: ws, knowledge: item.id }, { dir: ws, exec });
    assert.equal(r.data?.code, 'UNSUPPORTED_SCOPE', r.text);
    assert.match(r.text, /命中 2 个仓库/);
    assert.equal((await loadIssues(ws)).issues.length, 0, '多仓库歧义不得落主工作区根台账');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promotionCandidates/promote：blockedReason=auto-budget 的条目排除出升格候选', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '阻断态不升格', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    assert.equal((await promotionCandidates(ws)).some((c) => c.id === item.id), true);
    const store = await readKnowledge(ws);
    const cur = store.items.find((i) => i.id === item.id);
    cur.blockedReason = 'auto-budget';
    cur.blockedAt = '2026-01-01T00:00:00.000Z';
    cur.expiresAt = '2099-01-01T00:00:00.000Z';
    await writeStore(ws, store);
    assert.equal((await promotionCandidates(ws)).some((c) => c.id === item.id), false, '候选过滤要读 blockedReason');
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const r = await tools.opRegistry.run('promote', { work: ws, knowledge: item.id }, { dir: ws, exec });
    assert.equal(r.data?.code, 'NOT_CANDIDATE', r.text);
    assert.match(r.text, /阻断态|auto-budget/);
    assert.equal((await loadIssues(ws)).issues.length, 0);
    // 阻断过期后重新可升格（与 blockedCandidates 共用 isActiveBlocked 口径）。
    const expired = await readKnowledge(ws);
    expired.items.find((i) => i.id === item.id).expiresAt = '2020-01-01T00:00:00.000Z';
    await writeStore(ws, expired);
    assert.equal((await promotionCandidates(ws)).some((c) => c.id === item.id), true, '阻断过期后重新进候选');
    assert.equal(promotionExclusion((await readKnowledge(ws)).items.find((i) => i.id === item.id)), '');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('settleIssue：迟到结算按落账后的实际理由走生命周期（已是 merged 不因迟到 failed 打回 retired）', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '迟到结算不改升格态', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }],
    });
    const seed = async (id, { issuePatch = {}, promotion = {}, itemStatus = 'active' } = {}) => {
      await upsertIssue(ws, { id, title: '升格单', status: 'RUNNING', ...issuePatch });
      const store = await readKnowledge(ws);
      const cur = store.items.find((i) => i.id === item.id);
      cur.status = itemStatus;
      cur.promotion = { state: 'opened', issueId: id, at: new Date().toISOString(), gateIds: [], contentHash: '', ...promotion };
      await writeStore(ws, store);
    };
    const promoOf = async () => (await readKnowledge(ws)).items.find((i) => i.id === item.id).promotion;

    // ① 已合并落地且已验证 promoted 的单收到迟到的 FAILED 结算：status 保持 DONE，promotion 保持 promoted。
    await seed('12', {
      issuePatch: { status: 'DONE', closedReason: 'merged' },
      promotion: { state: 'promoted', gateIds: ['secret-in-code'] },
      itemStatus: 'promoted',
    });
    const lateFail = await settleIssue(ws, '12', { ok: false, error: 'late crash' });
    assert.equal(lateFail.ok, true, JSON.stringify(lateFail));
    assert.equal(lateFail.status, 'DONE');
    assert.equal(lateFail.kept, true);
    assert.equal((await promoOf()).state, 'promoted', '迟到 failed 不得把已 promoted 打回 retired');

    // ② 已中止（DONE+abandoned）的单收到迟到 merged 结算：理由保持 abandoned，promotion 保持 retired。
    await seed('13');
    await settleIssue(ws, '13', { ok: true, closedReason: 'abandoned', closedBy: 'tester', reason: 'aborted' });
    assert.equal((await promoOf()).state, 'retired');
    const lateMerged = await settleIssue(ws, '13', { ok: true, merged: true });
    assert.equal(lateMerged.status, 'DONE');
    assert.equal(lateMerged.kept, true);
    assert.equal((await promoOf()).state, 'retired', '迟到 merged 不得把中止单的 retired 写成 promoted');
    assert.equal(String((await getIssue(ws, '13')).closedReason), 'abandoned');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('settleIssue：只认本单合并提交新增/修改的判据；未产出的不 promoted，真产出且重放通过才 promoted', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-provenance-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'lib'), { recursive: true });
    const git = (args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: ws, stdio: 'ignore' });
    git(['init', '-q']);
    const corePath = join(ws, 'lib', 'constraint-defs-core.js');
    const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
    writeFileSync(corePath, baseDefs, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    // 只加注释/调空白不算修改判据定义（#323 审校）：语义归一后必须判未产出。
    const commentOnly = baseDefs.replace("  {\n    id: 'secret-in-code',\n", "  {\n    // 仅注释\n    id: 'secret-in-code',\n");
    assert.notEqual(commentOnly, baseDefs, '夹具必须真的插到注释');
    writeFileSync(corePath, commentOnly, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'comment only']);
    const mcComment = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    assert.deepEqual(gatesProducedByMerge(ws, mcComment, ['secret-in-code']).produced, [], '仅注释改动不得算产出');
    // 合并提交 1：真改 secret-in-code 的定义（模拟本升格单产出该判据）
    const modSecret = commentOnly.replace("    action: '打回并轮换凭证',", "    action: '打回并轮换凭证（升格单产出）',");
    assert.notEqual(modSecret, commentOnly, '夹具必须真的改到 secret-in-code 定义语义');
    writeFileSync(corePath, modSecret, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-31']);
    const mc1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    // 合并提交 2：真改 dependency-added 的定义（WARN 弱闸，负例不红）
    const modDep = modSecret.replace("    action: '记录并确认依赖必要性',", "    action: '记录并确认依赖必要性（升格单产出）',");
    assert.notEqual(modDep, modSecret, '夹具必须真的改到 dependency-added 定义语义');
    writeFileSync(corePath, modDep, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-32']);
    const mc2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();

    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '判据产出归属', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }],
    });
    const openPromo = async (id, mergeCommit = null) => {
      await upsertIssue(ws, { id, title: '升格单', status: 'RUNNING', ...(mergeCommit ? { mergeCommit } : {}) });
      const store = await readKnowledge(ws);
      const cur = store.items.find((i) => i.id === item.id);
      cur.status = 'active';
      delete cur.lastVerifiedAt;
      delete cur.gate;
      cur.nongate = '机器判不了';
      cur.promotion = { state: 'opened', issueId: id, at: new Date().toISOString(), gateIds: [], contentHash: '' };
      await writeStore(ws, store);
    };
    const afterOf = async () => (await readKnowledge(ws)).items.find((i) => i.id === item.id);

    // 正例：本单合并提交新增/修改了 secret-in-code；报告里的既有闸 dependency-added 与不存在的 no-such-gate 都不认。
    await openPromo('31', mc1);
    const res = await settleIssue(ws, '31', {
      ok: true, merged: true,
      report: '已完成：新增判据 @gate:secret-in-code，另提到 @gate:no-such-gate 与 @gate:dependency-added，复查 @gate:secret-in-code。',
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 'DONE');
    const after = await afterOf();
    assert.equal(after.promotion.state, 'promoted');
    assert.deepEqual(after.promotion.gateIds, ['secret-in-code'], '只回填本单产出+重放通过且去重的判据');
    assert.equal(after.status, 'promoted');
    assert.equal(after.gate, 'secret-in-code', '晋升后归宿写回 @gate');
    assert.equal(after.nongate, undefined, '晋升后不得保留 @nongate');
    assert.ok(after.lastVerifiedAt, '验证通过才写 lastVerifiedAt');
    assert.match(after.promotion.reason ?? '', /^验证未通过：.*no-such-gate.*dependency-added/, '部分通过时其余失败线索必须落 reason，不得静默丢弃');

    // 仅引用既有内置闸（本单合并提交未触碰其定义）：不得 promoted，保留原状态并记录原因。
    await openPromo('33', mc1);
    const existing = await settleIssue(ws, '33', { ok: true, merged: true, report: '引用既有闸 @gate:dependency-added。' });
    assert.equal(existing.ok, true, JSON.stringify(existing));
    const after33 = await afterOf();
    assert.equal(after33.promotion.state, 'retired');
    assert.equal(after33.status, 'active');
    assert.equal(after33.lastVerifiedAt, undefined);
    assert.match(after33.promotion.reason ?? '', /非本单新增或修改/);

    // 本单改了 dependency-added 定义（provenance 通过）但它是弱闸（负例不红）：重放不通过，不得 promoted。
    await openPromo('32', mc2);
    const weak = await settleIssue(ws, '32', { ok: true, merged: true, report: '新增判据 @gate:dependency-added。' });
    assert.equal(weak.ok, true, JSON.stringify(weak));
    const after32 = await afterOf();
    assert.equal(after32.promotion.state, 'retired');
    assert.equal(after32.status, 'active');
    assert.equal(after32.lastVerifiedAt, undefined);
    assert.match(after32.promotion.reason ?? '', /未通过可信根重放/);

    // PR 模式远端合并：取回合并对象、在可信合并树上重放，正例直接 promote。
    await openPromo('34');
    await upsertIssue(ws, {
      id: '34', title: '升格单', status: 'REVIEW', prNumber: '7', prAttempt: 1,
      repoId: 101, githubNumber: '12', remoteIssueId: 'I_34',
      report: '新增判据 @gate:secret-in-code。',
      remoteState: { state: 'open', stateReason: null, updatedAt: '2026-01-01T00:00:00Z' },
      remoteSnapshot: { title: '升格单', body: '', labels: [] },
    });
    const remote = {
      number: 12, node_id: 'I_34', state: 'open', state_reason: null,
      title: '升格单', body: '', labels: [], updated_at: '2026-01-01T00:00:00Z',
    };
    const pr = { number: 7, state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: mc1 } };
    const remoteActions = reconcile(await getIssue(ws, '34'), remote, pr);
    assert.ok(remoteActions.some((a) => a.type === 'setStatus' && a.status === 'DONE' && a.remoteMerged === true), JSON.stringify(remoteActions));
    const remoteOut = await applyRemoteActions(ws, remoteActions);
    assert.equal(remoteOut.rejected.length, 0, JSON.stringify(remoteOut));
    const row34 = await getIssue(ws, '34');
    assert.equal(row34.status, 'DONE');
    assert.equal(row34.mergeCommit, mc1);
    const after34 = await afterOf();
    assert.equal(after34.promotion.state, 'promoted', JSON.stringify(after34.promotion));
    assert.equal(after34.status, 'promoted');
    assert.equal(after34.gate, 'secret-in-code');
    assert.deepEqual(after34.promotion.gateIds, ['secret-in-code']);
    assert.equal(after34.promotion.reason, undefined);

    // 远端合并负例（弱闸）：可信合并树重放判弱闸 → 明确失败，退回 retired。
    await openPromo('35');
    await upsertIssue(ws, {
      id: '35', title: '升格单', status: 'REVIEW', prNumber: '8', prAttempt: 1,
      repoId: 101, githubNumber: '12', remoteIssueId: 'I_35',
      report: '新增判据 @gate:dependency-added。',
      remoteState: { state: 'open', stateReason: null, updatedAt: '2026-01-01T00:00:00Z' },
      remoteSnapshot: { title: '升格单', body: '', labels: [] },
    });
    const prWeak = { number: 8, state: 'MERGED', mergedAt: '2026-01-03T00:00:00Z', mergeCommit: { oid: mc2 } };
    const weakActions = reconcile(await getIssue(ws, '35'), remote, prWeak);
    const weakOut = await applyRemoteActions(ws, weakActions);
    assert.equal(weakOut.rejected.length, 0, JSON.stringify(weakOut));
    assert.equal((await getIssue(ws, '35')).status, 'DONE');
    const after35 = await afterOf();
    assert.equal(after35.promotion.state, 'retired');
    assert.equal(after35.status, 'active');
    assert.equal(after35.gate, undefined);
    assert.match(after35.promotion.reason ?? '', /未通过可信根重放/);

    // 判据定义文件口径：升格写域允许的壳文件里定义的判据也要能被归属核对识别。
    mkdirSync(join(ws, 'scripts'), { recursive: true });
    writeFileSync(join(ws, 'lib', 'concerto-constraints.js'), "export const SHELL_GATES = [\n  {\n    id: 'shell-gate',\n    level: 'FAIL',\n  },\n];\n", 'utf8');
    writeFileSync(join(ws, 'scripts', 'self-check-constraints.mjs'), "const gates = [\n  {\n    id: 'script-gate',\n    level: 'FAIL',\n  },\n];\n", 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-36']);
    const mcShell = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    const shellProv = gatesProducedByMerge(ws, mcShell, ['shell-gate', 'script-gate']);
    assert.equal(shellProv.ok, true, JSON.stringify(shellProv));
    assert.deepEqual(shellProv.produced, ['shell-gate', 'script-gate']);

    // 数据驱动 def('id', …) 调用块（constraint-defs-rules.js 的字形）同样要能被归属核对认出。
    const rulesSrc = [
      "const def = (id, when, check, action, opts) => ({ id, when, check, action, opts });",
      'export const RULES_DEFS = [',
      '  def(',
      "    'rules-gate',",
      "    'when',",
      "    'check',",
      "    'action',",
      '    { line: /x/ },',
      '  ),',
      '];',
      '',
    ].join('\n');
    writeFileSync(join(ws, 'lib', 'constraint-defs-rules.js'), rulesSrc, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-37']);
    const mcRules = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    const rulesProv = gatesProducedByMerge(ws, mcRules, ['rules-gate']);
    assert.equal(rulesProv.ok, true, JSON.stringify(rulesProv));
    assert.deepEqual(rulesProv.produced, ['rules-gate']);
    // 修改既有 def 判据定义也要认出来（不是只认新增）。
    writeFileSync(join(ws, 'lib', 'constraint-defs-rules.js'),
      rulesSrc.replace("    'action',", "    'action 已修改',"), 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-38']);
    const mcRules2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    const rulesProv2 = gatesProducedByMerge(ws, mcRules2, ['rules-gate']);
    assert.deepEqual(rulesProv2.produced, ['rules-gate']);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('upsertIssue 统一写入边界：终态落账推进/退回升格（set 路径与结算路径幂等不重复）', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-upsert-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'lib'), { recursive: true });
    const git = (args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: ws, stdio: 'ignore' });
    git(['init', '-q']);
    const corePath = join(ws, 'lib', 'constraint-defs-core.js');
    const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
    writeFileSync(corePath, baseDefs, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    const modSecret = baseDefs.replace("    action: '打回并轮换凭证',", "    action: '打回并轮换凭证（升格单产出）',");
    assert.notEqual(modSecret, baseDefs, '夹具必须真的改到 secret-in-code 定义语义');
    writeFileSync(corePath, modSecret, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-41']);
    const mc1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();

    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '统一写入边界推进升格', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }],
    });
    const afterOf = async () => (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    const openPromo = async (id, mergeCommit = null) => {
      await upsertIssue(ws, { id, title: '升格单', status: 'RUNNING', ...(mergeCommit ? { mergeCommit } : {}) });
      const store = await readKnowledge(ws);
      const cur = store.items.find((i) => i.id === item.id);
      cur.status = 'active';
      delete cur.lastVerifiedAt;
      delete cur.gate;
      cur.nongate = '机器判不了';
      cur.promotion = { state: 'opened', issueId: id, at: new Date().toISOString(), gateIds: [], contentHash: '' };
      await writeStore(ws, store);
    };

    // 经台账统一写口 upsertIssue（set 的 status DONE/FAILED、远端落账都走它）→ 正例 promoted。
    await openPromo('41', mc1);
    const done = await upsertIssue(ws, { id: '41', status: 'DONE', closedReason: 'merged', report: '新增判据 @gate:secret-in-code。' });
    assert.equal(done?.status, 'DONE');
    const after = await afterOf();
    assert.equal(after.promotion.state, 'promoted', `写入终态 DONE 应推进升格：${JSON.stringify(after.promotion)}`);
    assert.deepEqual(after.promotion.gateIds, ['secret-in-code']);
    assert.equal(after.status, 'promoted');
    assert.equal(after.gate, 'secret-in-code');
    assert.equal(after.nongate, undefined);

    // 幂等：同一终态再写一次 / 再走 settleIssue 路径，gateIds 不重复累积、状态不变。
    const stamp = '2020-01-01T00:00:00.000Z';
    const aged = await readKnowledge(ws);
    aged.items.find((i) => i.id === item.id).lastVerifiedAt = stamp;
    await writeStore(ws, aged);
    const again = await upsertIssue(ws, { id: '41', closedReason: 'merged' });
    assert.equal(again?.ok === false, false, '同态重写应放行');
    const settled = await settleIssue(ws, '41', { ok: true, merged: true, report: '新增判据 @gate:secret-in-code。' });
    assert.equal(settled.ok, true, JSON.stringify(settled));
    const idem = await afterOf();
    assert.equal(idem.promotion.state, 'promoted');
    assert.deepEqual(idem.promotion.gateIds, ['secret-in-code'], '两条终态路径不得重复累积 gateIds');
    assert.equal(idem.lastVerifiedAt, stamp, '重复终态写不得刷新 lastVerifiedAt');

    // set 路径（失败）：promotion 必须退回 retired，条目保持 active。
    await openPromo('42');
    const deps = {
      runCommand: () => { throw new Error('unused'); }, resolveIssueDir: (d) => d, trackConcertoChild: () => {},
      executorFor: () => null, loadSessionGithub: async () => null, loadSessionToken: async () => '',
    };
    const out = await setAction({ deps, args: { id: '42', status: 'FAILED' }, exec, dir: ws });
    assert.equal((await getIssue(ws, '42')).status, 'FAILED');
    assert.match(out.report, /已更新 issue #42/);
    const failed = await afterOf();
    assert.equal(failed.promotion.state, 'retired', '终态 FAILED 应退回升格');
    assert.equal(failed.promotion.issueId, '42');
    assert.equal(failed.status, 'active');
    assert.equal(failed.gate, undefined);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('syncPromotionForIssue：PR 模式远端合并（对象只在远端、本地未 pull）→ 取回对象、在可信合并树上重放并 promote', async () => {
  const fx = await remoteMergeFixture('remote', { push: true });
  try {
    const { ws, mc } = fx;
    const baseSha = execFileSync('git', ['rev-parse', 'main'], { cwd: ws, encoding: 'utf8' }).trim();
    assert.throws(
      () => execFileSync('git', ['cat-file', '-e', mc], { cwd: ws, stdio: 'ignore' }),
      '远端裸仓有合并对象、本地必须没有（未 pull）',
    );
    // X3 规则根隔离：被测工作树里的规则壳放坏模块；若误用本地工作树规则根，重放会加载它并失败。
    writeFileSync(join(ws, 'lib', 'concerto-constraints.js'), "throw new Error('local worktree rule root must not be trusted');\n", 'utf8');

    const { item } = await addKnowledge(ws, {
      rule: 'PR 模式远端合并取回对象后重放', repos: [basename(ws).toLowerCase()], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.status = 'active';
    delete cur.gate;
    cur.nongate = '机器判不了';
    cur.promotion = { state: 'opened', issueId: '52', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    await upsertIssue(ws, { id: '52', title: '升格单', status: 'REVIEW', report: '新增判据 @gate:secret-in-code。' });
    // 走真实 PR 合并落账路径（watcher reconcile → applyRemoteActions → upsertIssue 唯一写口）。
    const applied = await applyRemoteActions(ws, [{
      type: 'setStatus', id: '52', status: 'DONE', mergeCommit: mc, mergedAt: '2026-01-02T00:00:00Z', remoteMerged: true,
    }]);
    assert.equal(applied.rejected.length, 0, JSON.stringify(applied));
    assert.equal((await getIssue(ws, '52')).status, 'DONE');
    const after = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(after.promotion.state, 'promoted', JSON.stringify(after.promotion));
    assert.equal(after.status, 'promoted');
    assert.equal(after.gate, 'secret-in-code');
    assert.deepEqual(after.promotion.gateIds, ['secret-in-code']);
    assert.ok(after.lastVerifiedAt, '验证通过才写 lastVerifiedAt');
    assert.equal(after.promotion.reason, undefined);
    assert.equal(execFileSync('git', ['rev-parse', 'main'], { cwd: ws, encoding: 'utf8' }).trim(), baseSha, '不得改动本地 main');
    execFileSync('git', ['cat-file', '-e', mc], { cwd: ws, stdio: 'ignore' });
    const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: ws, encoding: 'utf8' })
      .split(/\r?\n/).filter((l) => l.startsWith('worktree '));
    assert.equal(worktrees.length, 1, '临时合并树 worktree 必须清理');
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: ws, encoding: 'utf8' }).trim();
    assert.match(status, /\?\? lib\/concerto-constraints\.js/, '测试自放的坏模块还在（未被检出的合并树覆盖）');
    assert.doesNotMatch(status, /^ [MD]/m, '已跟踪文件未被改动');
  } finally { fx.cleanup(); }
});

test('PR 模式远端合并取不到对象：留待验证并限频重试，超过次数收敛终态（活跃退回 retired / promoted 记验证未通过）', async () => {
  const fx = await remoteMergeFixture('remote-transient', { push: false });
  try {
    const { ws, mc } = fx;
    const { item } = await addKnowledge(ws, {
      rule: 'PR 远端对象暂缺留待验证', repos: [basename(ws).toLowerCase()], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.status = 'active';
    delete cur.gate;
    cur.nongate = '机器判不了';
    cur.promotion = { state: 'opened', issueId: '53', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    await upsertIssue(ws, {
      id: '53', title: '升格单', status: 'DONE', closedReason: 'merged', remoteMerged: true, mergeCommit: mc,
      report: '新增判据 @gate:secret-in-code。',
    });
    const pending = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(pending.promotion.state, 'opened', '暂时取不到对象不得 retire/promote，保留活跃态');
    assert.equal(pending.status, 'active');
    assert.equal(pending.gate, undefined);
    assert.match(pending.promotion.reason ?? '', /待验证：远端合并提交取回失败/);
    assert.equal(pending.promotion.attempts, 1);
    assert.ok(pending.promotion.lastAttemptAt);

    const t0 = Date.now();
    const early = await retryPendingPromotions(ws, { now: t0, retryIntervalMs: 60_000, maxAttempts: 2 });
    assert.equal(early.retried, 0, '未到重试间隔不得空扫');
    assert.equal((await readKnowledge(ws)).items.find((i) => i.id === item.id).promotion.attempts, 1);
    const second = await retryPendingPromotions(ws, { now: t0 + 61_000, retryIntervalMs: 60_000, maxAttempts: 2 });
    assert.equal(second.retried, 1, JSON.stringify(second));
    assert.equal(second.changed, 1);
    const after2 = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(after2.promotion.state, 'opened', '次数上限内仍保持活跃态');
    assert.equal(after2.promotion.attempts, 2);
    const third = await retryPendingPromotions(ws, { now: t0 + 122_000, retryIntervalMs: 60_000, maxAttempts: 2 });
    assert.equal(third.retried, 1, JSON.stringify(third));
    const exhausted = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(exhausted.promotion.state, 'retired', '超过次数收敛终态');
    assert.equal(exhausted.status, 'active');
    assert.match(exhausted.promotion.reason ?? '', /^验证未完成：重试 3 次仍无法验证/);
    assert.equal(exhausted.promotion.attempts, undefined);
    assert.equal(exhausted.promotion.lastAttemptAt, undefined);
    const idle = await retryPendingPromotions(ws, { now: t0 + 600_000, retryIntervalMs: 0, maxAttempts: 2 });
    assert.equal(idle.retried, 0, '终态原因不再重试');

    // 已 promoted 条目补验暂无法验证：超过次数只落验证未通过原因，保持 promoted 不降级。
    const { item: item2 } = await addKnowledge(ws, {
      rule: '已晋升条目补验暂无法验证', repos: [basename(ws).toLowerCase()], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed2 = await readKnowledge(ws);
    const cur2 = seed2.items.find((i) => i.id === item2.id);
    cur2.status = 'promoted';
    cur2.gate = 'dependency-added';
    delete cur2.nongate;
    cur2.promotion = { state: 'promoted', issueId: '54', at: new Date().toISOString(), gateIds: ['dependency-added'], contentHash: '' };
    await writeStore(ws, seed2);
    await upsertIssue(ws, {
      id: '54', title: '升格单', status: 'DONE', closedReason: 'merged', remoteMerged: true, mergeCommit: mc,
      report: '新增判据 @gate:secret-in-code。',
    });
    const p2 = (await readKnowledge(ws)).items.find((i) => i.id === item2.id);
    assert.equal(p2.promotion.state, 'promoted');
    assert.match(p2.promotion.reason ?? '', /待验证：/);
    const t1 = Date.now();
    await retryPendingPromotions(ws, { now: t1 + 61_000, retryIntervalMs: 60_000, maxAttempts: 2 });
    await retryPendingPromotions(ws, { now: t1 + 122_000, retryIntervalMs: 60_000, maxAttempts: 2 });
    const p2done = (await readKnowledge(ws)).items.find((i) => i.id === item2.id);
    assert.equal(p2done.promotion.state, 'promoted', 'promoted 补验超限不得降级');
    assert.equal(p2done.status, 'promoted');
    assert.equal(p2done.gate, 'dependency-added');
    assert.deepEqual(p2done.promotion.gateIds, ['dependency-added']);
    assert.match(p2done.promotion.reason ?? '', /^验证未通过：重试 \d+ 次仍无法验证/);
  } finally { fx.cleanup(); }
});

test('syncPromotionForIssue：暂时失败（NO_DEF/重放抛错）保持待验证可重试，明确判据失败才退役', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-transient-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'lib'), { recursive: true });
    const git = (args) => execFileSync(
      'git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
      { cwd: ws, stdio: 'ignore' },
    );
    git(['init', '-q']);
    const corePath = join(ws, 'lib', 'constraint-defs-core.js');
    const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
    writeFileSync(corePath, baseDefs, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    const mod = baseDefs.replace("    action: '打回并轮换凭证',", "    action: '打回并轮换凭证（升格单产出）',");
    assert.notEqual(mod, baseDefs, '夹具必须真的改到 secret-in-code 定义语义');
    writeFileSync(corePath, mod, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-61']);
    const mc = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    const { item } = await addKnowledge(ws, {
      rule: '暂时失败留待验证', repos: [basename(ws).toLowerCase()], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.status = 'active';
    delete cur.gate;
    cur.nongate = '机器判不了';
    cur.promotion = { state: 'opened', issueId: '61', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    const row = {
      id: '61', status: 'DONE', closedReason: 'merged', mergeCommit: mc,
      report: '新增判据 @gate:secret-in-code。',
    };
    const afterOf = async () => (await readKnowledge(ws)).items.find((i) => i.id === item.id);

    assert.equal(
      await syncPromotionForIssue(ws, '61', row, { now: 1000, replay: () => ({ status: 'unverified', red: false, reason: 'NO_DEF' }) }),
      1,
    );
    const a = await afterOf();
    assert.equal(a.promotion.state, 'opened');
    assert.match(a.promotion.reason ?? '', /^待验证：.*NO_DEF/);
    assert.equal(a.promotion.attempts, 1);
    assert.equal(a.promotion.lastAttemptAt, new Date(1000).toISOString());

    assert.equal(
      await syncPromotionForIssue(ws, '61', row, {
        now: 62_000, replay: () => { throw new Error('spawn ENOENT'); },
      }),
      1,
    );
    const b = await afterOf();
    assert.equal(b.promotion.state, 'opened');
    assert.match(b.promotion.reason ?? '', /重放异常（spawn ENOENT）/);
    assert.equal(b.promotion.attempts, 2);

    assert.equal(
      await syncPromotionForIssue(ws, '61', row, {
        now: 123_000, replay: () => ({ status: 'not_red', red: false, reason: 'NEGATIVE_NOT_BLOCKING' }),
      }),
      1,
    );
    const c = await afterOf();
    assert.equal(c.promotion.state, 'retired');
    assert.equal(c.status, 'active');
    assert.match(c.promotion.reason ?? '', /未通过可信根重放/);
    assert.equal(c.promotion.attempts, undefined);
    assert.equal(c.promotion.lastAttemptAt, undefined);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('syncPromotionForIssue：顶层异常落待验证原因，不再静默吞掉', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, {
      rule: '顶层异常留痕', repos: ['lib'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.promotion = { state: 'opened', issueId: '63', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    const poison = { id: '63', get status() { throw new Error('ledger boom'); } };
    assert.equal(await syncPromotionForIssue(ws, '63', poison, { now: 1000 }), 1, '异常必须落待验证并计为一次变更');
    const after = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(after.promotion.state, 'opened', '异常不得改升格状态');
    assert.match(after.promotion.reason ?? '', /待验证：升格同步异常（ledger boom）/);
    assert.equal(after.promotion.attempts, 1);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('syncPromotionForIssue：#327 本地合并路径归属暂解析失败保持待验证，基线恢复后可重试晋升', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-local-pending-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'lib'), { recursive: true });
    const git = (args) => execFileSync(
      'git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
      { cwd: ws, stdio: 'ignore' },
    );
    git(['init', '-q']);
    const corePath = join(ws, 'lib', 'constraint-defs-core.js');
    const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
    writeFileSync(corePath, baseDefs, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    const mod = baseDefs.replace("    action: '打回并轮换凭证',", "    action: '打回并轮换凭证（本地升格单产出）',");
    assert.notEqual(mod, baseDefs, '夹具必须真的改到 secret-in-code 定义语义');
    writeFileSync(corePath, mod, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-62']);
    const mc = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();

    const { item } = await addKnowledge(ws, {
      rule: '本地合并归属暂解析失败留待验证', repos: [basename(ws).toLowerCase()], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.status = 'active';
    delete cur.gate;
    cur.nongate = '机器判不了';
    cur.promotion = { state: 'opened', issueId: '62', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    const row = (commit) => ({
      id: '62', status: 'DONE', closedReason: 'merged', mergeCommit: commit,
      report: '新增判据 @gate:secret-in-code。',
    });
    const afterOf = async () => (await readKnowledge(ws)).items.find((i) => i.id === item.id);

    // 归属暂时核对不了（失效 mergeCommit）：旧实现直接 retire，现在必须保持 opened + 待验证原因/重试簿记。
    assert.equal(await syncPromotionForIssue(ws, '62', row('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'), { now: 1000 }), 1);
    const pending = await afterOf();
    assert.equal(pending.promotion.state, 'opened', '归属暂不可核对不得退役');
    assert.equal(pending.status, 'active');
    assert.equal(pending.gate, undefined);
    assert.match(pending.promotion.reason ?? '', /^待验证：判据归属暂时无法核对/);
    assert.equal(pending.promotion.attempts, 1);

    // 重复失败累计次数但仍保持待验证，不落永久失败原因。
    assert.equal(await syncPromotionForIssue(ws, '62', row('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'), { now: 62_000, maxAttempts: 3 }), 1);
    const pending2 = await afterOf();
    assert.equal(pending2.promotion.state, 'opened');
    assert.equal(pending2.promotion.attempts, 2);

    // 基线恢复（正确 mergeCommit）后同一路径成功晋升并清掉待验证簿记。
    const okReplay = () => ({ status: 'red', red: true, positive: { checked: true, pass: true } });
    assert.equal(await syncPromotionForIssue(ws, '62', row(mc), { now: 3000, replay: okReplay }), 1);
    const done = await afterOf();
    assert.equal(done.promotion.state, 'promoted', JSON.stringify(done.promotion));
    assert.equal(done.status, 'promoted');
    assert.equal(done.gate, 'secret-in-code');
    assert.equal(done.promotion.reason, undefined);
    assert.ok(done.lastVerifiedAt);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('retryPendingPromotions：#327 无待验证原因的活跃条目只读台账判终态，在途/查不到不计数', async () => {
  const ws = tmpWs();
  try {
    const repo = basename(ws).toLowerCase();
    const make = async (rule) => (await addKnowledge(ws, {
      rule, repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    })).item;
    const idle = await make('普通活跃无待验证原因');
    const dueItem = await make('待重试到期');
    const store = await readKnowledge(ws);
    const a = store.items.find((i) => i.id === idle.id);
    a.promotion = { state: 'opened', issueId: '71', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    const b = store.items.find((i) => i.id === dueItem.id);
    b.promotion = {
      state: 'opened', issueId: '72', at: new Date().toISOString(), gateIds: [], contentHash: '',
      reason: '待验证：远端合并提交取回失败（timeout）', attempts: 1, lastAttemptAt: new Date(1000).toISOString(),
    };
    await writeStore(ws, store);
    const asked = [];
    const out = await retryPendingPromotions(ws, {
      now: 1000 + 61_000,
      retryIntervalMs: 60_000,
      maxAttempts: 3,
      issueStore: { getIssue: async (_root, id) => { asked.push(id); return null; } },
    });
    assert.deepEqual(asked, ['71', '72'], '无待验证原因的活跃条目只读台账判终态，查不到不计数');
    assert.deepEqual(out.ids, []);
    assert.equal(out.retried, 1, '只计入真正到期待重试的条目');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('retryPendingPromotions：#327 无待验证原因的终态活跃升格按台账自愈', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, {
      rule: '终态无原因自愈', repos: ['lib'], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.promotion = { state: 'opened', issueId: '73', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    const out = await retryPendingPromotions(ws, {
      now: 1000,
      issueStore: { getIssue: async (_root, id) => ({ id, status: 'FAILED', closedReason: 'abandoned' }) },
    });
    assert.deepEqual(out.ids, ['73']);
    assert.equal(out.retried, 1);
    const after = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(after.promotion.state, 'retired', '终态单的活跃升格必须能自愈，不得永久卡死');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：#327 写域按目标仓库实际布局派生，缺布局 fail-closed（UNSUPPORTED_SCOPE）', async () => {
  const missing = tmpWs();
  try {
    mkdirSync(join(missing, 'lib'), { recursive: true });
    writeFileSync(join(missing, 'lib', 'foo.js'), '// 非判据仓库\n', 'utf8');
    const repo = basename(missing).toLowerCase();
    const { item } = await addKnowledge(missing, {
      rule: '缺判据布局不升格', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const tools = createTools({ workDir: () => missing, isAuthorizedWorkspace: () => true, config: {} });
    const res = await tools.opRegistry.run('promote', { work: missing, knowledge: item.id }, { dir: missing, exec });
    assert.equal(res.ok, false);
    assert.equal(res.data?.code, 'UNSUPPORTED_SCOPE');
    assert.match(res.text, /目标仓库实际布局/);
    assert.equal((await loadIssues(missing)).issues.length, 0, '被拒不得落台账');
  } finally { rmSync(missing, { recursive: true, force: true }); }

  const partial = tmpWs();
  try {
    mkdirSync(join(partial, 'lib'), { recursive: true });
    writeFileSync(join(partial, 'lib', 'constraint-defs.js'), 'export const DEFS = [];\n', 'utf8');
    writeFileSync(join(partial, 'lib', 'concerto-constraints.js'), 'export const loadConstraints = () => ({ items: [] });\n', 'utf8');
    const repo = basename(partial).toLowerCase();
    const { item } = await addKnowledge(partial, {
      rule: '按实际布局派生写域', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const tools = createTools({ workDir: () => partial, isAuthorizedWorkspace: () => true, config: {} });
    const res = await tools.opRegistry.run('promote', { work: partial, knowledge: item.id }, { dir: partial, exec });
    assert.equal(res.ok, true, `promote 应成功：${res.text ?? ''}`);
    const created = await getIssue(partial, res.data.id);
    assert.deepEqual(created.write_scope, [
      'lib/constraint-defs.js',
      'lib/constraint-defs-*.js',
      'lib/concerto-constraints.js',
    ]);
    for (const absent of ['scripts/self-check-constraints.mjs', 'test/**', 'docs/**', 'changelog.d/**']) {
      assert.equal(created.write_scope.includes(absent), false, `不存在的布局 ${absent} 不得进写域`);
    }
  } finally { rmSync(partial, { recursive: true, force: true }); }
});

test('定义词法（#327）：模板字符串 ${} 嵌套与正则字面量边界不失步', () => {
  const src = [
    'const a = {',
    "  id: 'tpl-gate',",
    "  check: (s) => `前缀 ${s.replace(/\\}/g, '}')} 中 ${ { x: 1 }.x } 尾`,",
    "  action: '模板定义',",
    '};',
    "const b = { id: 'after-gate', check: () => /}/.test('}') ? /[}]/.test('x') : 1 / 2, action: '正常定义' };",
  ].join('\n');
  const blocks = defBlocksOf(src);
  assert.ok(blocks.has('tpl-gate'), '模板内 } 不得提前截断定义块');
  assert.ok(blocks.get('tpl-gate').includes("action: '模板定义'"), '模板定义块应完整收尾');
  assert.ok(blocks.has('after-gate'), '模板/正则之后仍能识别下一个定义块');
  const norm = normalizeDefText(src);
  assert.ok(norm.includes('tpl-gate'));
  assert.ok(norm.includes('after-gate'), '正则之后的定义不得被吞掉');
  const tpl = (v) => `const g = { id: 't', check: () => \`a \${f( ${v} )} b\` };`;
  assert.equal(normalizeDefText(tpl("')'")), normalizeDefText(tpl("')'")));
  assert.equal(normalizeDefText(tpl("')'")), normalizeDefText(tpl(" /* c */ ')' ")));
  assert.notEqual(normalizeDefText(tpl("')'")), normalizeDefText(tpl("']'")), '模板表达式里的字符串内容差异必须被识别');
  assert.notEqual(normalizeDefText('return x;'), normalizeDefText('returnx;'), 'token 边界不得被拼接抹掉');
});

/** 远端合并对象只在 origin 的夹具（ws 本地从不 push/pull）：push:false 时本地和远端都没有该对象。 */
async function remoteMergeFixture(label, { push = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), `promote-${label}-`));
  const ws = join(base, 'ws');
  const bare = join(base, 'origin.git');
  const other = join(base, 'other');
  mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
  mkdirSync(join(ws, 'lib'), { recursive: true });
  const git = (cwd, args) => execFileSync(
    'git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
    { cwd, stdio: 'ignore' },
  );
  git(base, ['init', '--bare', '-q', bare]);
  git(ws, ['init', '-q']);
  git(ws, ['checkout', '-q', '-b', 'main']);
  const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
  writeFileSync(join(ws, 'lib', 'constraint-defs-core.js'), baseDefs, 'utf8');
  git(ws, ['add', '-A']);
  git(ws, ['commit', '-q', '-m', 'base']);
  git(ws, ['remote', 'add', 'origin', bare]);
  git(ws, ['push', '-q', 'origin', 'main']);
  git(base, ['clone', '-q', '-b', 'main', bare, other]);
  writeFileSync(join(other, 'lib', 'constraint-defs-core.js'),
    baseDefs.replace("    action: '打回并轮换凭证',", "    action: '打回并轮换凭证（升格单产出）',"), 'utf8');
  git(other, ['add', '-A']);
  git(other, ['commit', '-q', '-m', `merge ${label}`]);
  const mc = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: other, encoding: 'utf8' }).trim();
  if (push) git(other, ['push', '-q', 'origin', 'main']);
  return { base, ws, bare, other, git, mc, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

/** 多提交 PR 经 GitHub "Rebase and merge" 落到已前进的主干：合并提交只在 origin/main，PR 头只在 refs/pull/52/head。 */
async function rebaseMergeFixture(label) {
  const base = mkdtempSync(join(tmpdir(), `promote-${label}-`));
  const ws = join(base, 'ws');
  const bare = join(base, 'origin.git');
  const other = join(base, 'other');
  mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
  mkdirSync(join(ws, 'lib'), { recursive: true });
  const git = (cwd, args) => execFileSync(
    'git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
    { cwd, stdio: 'ignore' },
  );
  const rev = (cwd) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  git(base, ['init', '--bare', '-q', bare]);
  git(ws, ['init', '-q']);
  git(ws, ['checkout', '-q', '-b', 'main']);
  const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
  writeFileSync(join(ws, 'lib', 'constraint-defs-core.js'), baseDefs, 'utf8');
  git(ws, ['add', '-A']);
  git(ws, ['commit', '-q', '-m', 'base']);
  git(ws, ['remote', 'add', 'origin', bare]);
  git(ws, ['push', '-q', 'origin', 'main']);
  git(base, ['clone', '-q', '-b', 'main', bare, other]);
  git(other, ['checkout', '-q', '-b', 'pr']);
  mkdirSync(join(other, 'lib'), { recursive: true });
  writeFileSync(join(other, 'lib', 'constraint-defs-rules.js'),
    "export const DEFS = [\n  {\n    id: 'rebase-gate',\n    action: '多提交 rebase 产出',\n  },\n];\n", 'utf8');
  git(other, ['add', '-A']);
  git(other, ['commit', '-q', '-m', 'add rebase gate']);
  writeFileSync(join(other, 'lib', 'unrelated.js'), 'export const x = 1;\n', 'utf8');
  git(other, ['add', '-A']);
  git(other, ['commit', '-q', '-m', 'touch unrelated']);
  const headSha = rev(other);
  git(other, ['push', '-q', 'origin', `${headSha}:refs/pull/52/head`]);
  git(other, ['checkout', '-q', 'main']);
  writeFileSync(join(other, 'lib', 'advance.js'), 'export const advance = true;\n', 'utf8');
  git(other, ['add', '-A']);
  git(other, ['commit', '-q', '-m', 'advance main']);
  git(other, ['checkout', '-q', 'pr']);
  git(other, ['rebase', '-q', 'main']);
  git(other, ['checkout', '-q', 'main']);
  git(other, ['merge', '-q', '--ff-only', 'pr']);
  const mc = rev(other);
  assert.notEqual(mc, headSha, 'rebase 后合并提交应为重放后的新提交');
  git(other, ['push', '-q', 'origin', 'main']);
  return { base, ws, bare, other, git, mc, headSha, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('syncPromotionForIssue：#327 多提交 rebase-and-merge 按 PR 基线归属判据（首条 commit 产出不得漏判）', async () => {
  const fx = await rebaseMergeFixture('remote-rebase');
  try {
    const { ws, mc, headSha } = fx;
    assert.throws(
      () => execFileSync('git', ['cat-file', '-e', mc], { cwd: ws, stdio: 'ignore' }),
      '本地不得有重放后的合并对象',
    );
    const { item } = await addKnowledge(ws, {
      rule: '多提交 rebase 合并产出判据', repos: [basename(ws).toLowerCase()], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.status = 'active';
    delete cur.gate;
    cur.nongate = '机器判不了';
    cur.promotion = { state: 'opened', issueId: '52', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    const row = {
      id: '52', status: 'DONE', closedReason: 'merged', remoteMerged: true, mergeCommit: mc,
      prNumber: '52', headSha, baseBranch: 'main',
      report: '新增判据 @gate:rebase-gate。',
    };
    const n = await syncPromotionForIssue(ws, '52', row, {
      now: 1000,
      replay: () => ({ status: 'red', red: true, positive: { checked: true, pass: true } }),
    });
    assert.equal(n, 1);
    const after = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(after.promotion.state, 'promoted', JSON.stringify(after.promotion));
    assert.equal(after.status, 'promoted');
    assert.equal(after.gate, 'rebase-gate');
    assert.deepEqual(after.promotion.gateIds, ['rebase-gate']);
    assert.equal(after.promotion.reason, undefined);
  } finally { fx.cleanup(); }
});

test('已 promoted 条目在 PR 模式远端合并补新 @gate 线索：取回对象并在可信合并树上补验追加', async () => {
  const fx = await remoteMergeFixture('promoted-remote', { push: true });
  try {
    const { ws, mc } = fx;
    const { item } = await addKnowledge(ws, {
      rule: '已晋升条目 PR 远端合并保留待验证', repos: [basename(ws).toLowerCase()], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.status = 'promoted';
    cur.gate = 'dependency-added';
    delete cur.nongate;
    cur.promotion = {
      state: 'promoted', issueId: '60', at: new Date().toISOString(), gateIds: ['dependency-added'], contentHash: '',
    };
    await writeStore(ws, seed);

    await upsertIssue(ws, {
      id: '60', title: '升格单', status: 'DONE', closedReason: 'merged', remoteMerged: true, mergeCommit: mc,
      report: '新增判据 @gate:secret-in-code。',
    });
    const pending = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(pending.promotion.state, 'promoted', '不得改变 promoted 状态');
    assert.equal(pending.status, 'promoted', '不得降级 status');
    assert.deepEqual(pending.promotion.gateIds, ['dependency-added', 'secret-in-code'], '新线索在可信合并树通过后追加');
    assert.equal(pending.gate, 'dependency-added');
    assert.equal(pending.promotion.reason, undefined);
    assert.ok(pending.lastVerifiedAt);
  } finally { fx.cleanup(); }
});

test('已 promoted 条目补新线索验证失败：记 reason 验证未通过、保留 promoted 不降级', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-promoted-fail-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'lib'), { recursive: true });
    const git = (args) => execFileSync(
      'git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
      { cwd: ws, stdio: 'ignore' },
    );
    git(['init', '-q']);
    writeFileSync(join(ws, 'lib', 'unrelated.js'), 'export const x = 1;\n', 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    writeFileSync(join(ws, 'lib', 'unrelated.js'), 'export const x = 2;\n', 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'no def change']);
    const mc = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();

    const { item } = await addKnowledge(ws, {
      rule: '已晋升条目补新线索验证失败', repos: [basename(ws).toLowerCase()], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.status = 'promoted';
    cur.gate = 'dependency-added';
    delete cur.nongate;
    cur.promotion = {
      state: 'promoted', issueId: '61', at: new Date().toISOString(), gateIds: ['dependency-added'], contentHash: '',
    };
    await writeStore(ws, seed);

    await upsertIssue(ws, {
      id: '61', title: '升格单', status: 'DONE', closedReason: 'merged', mergeCommit: mc,
      report: '新增判据 @gate:secret-in-code。',
    });
    const after = (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    assert.equal(after.promotion.state, 'promoted', '失败原因不得把 promoted 降级/retire');
    assert.equal(after.status, 'promoted');
    assert.equal(after.gate, 'dependency-added');
    assert.deepEqual(after.promotion.gateIds, ['dependency-added']);
    assert.match(after.promotion.reason ?? '', /^验证未通过：/, '失败原因必须落盘，不能静默');
    assert.match(after.promotion.reason ?? '', /非本单新增或修改的判据/);

  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('syncPromotionForIssue：#327 多线索混合（部分通过/部分失败或待验证）不丢弃其余线索、不每轮空转', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-mixed-clues-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'lib'), { recursive: true });
    const git = (args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: ws, stdio: 'ignore' });
    git(['init', '-q']);
    const corePath = join(ws, 'lib', 'constraint-defs-core.js');
    const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
    writeFileSync(corePath, baseDefs, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    const modBoth = baseDefs
      .replace("    action: '打回并轮换凭证',", "    action: '打回并轮换凭证（升格单产出）',")
      .replace("    action: '人工确认鉴权是否被削弱（只收紧不放宽）',", "    action: '人工确认鉴权是否被削弱（只收紧不放宽，升格单产出）',");
    assert.notEqual(modBoth, baseDefs);
    writeFileSync(corePath, modBoth, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-51']);
    const mc = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    const repo = basename(ws).toLowerCase();
    const { item } = await addKnowledge(ws, {
      rule: '多线索混合不丢失败', repos: [repo], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === item.id);
    cur.status = 'active';
    delete cur.gate;
    cur.nongate = '机器判不了';
    cur.promotion = { state: 'opened', issueId: '51', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, seed);
    const row = { id: '51', status: 'DONE', closedReason: 'merged', mergeCommit: mc, report: '新增 @gate:secret-in-code 与 @gate:auth-weakened。' };
    const afterOf = async () => (await readKnowledge(ws)).items.find((i) => i.id === item.id);
    const ok = () => ({ status: 'red', red: true, positive: { checked: true, pass: true } });
    const notRed = () => ({ status: 'not_red', red: false, positive: { checked: true, pass: true } });
    // 部分通过 + 部分明确失败：通过项晋升，失败项落永久原因；重试扫描不得再命中该单。
    const mixedFail = (_root, gateId) => (gateId === 'secret-in-code' ? ok() : notRed());
    assert.equal(await syncPromotionForIssue(ws, '51', row, { replay: mixedFail }), 2);
    let after = await afterOf();
    assert.equal(after.promotion.state, 'promoted');
    assert.deepEqual(after.promotion.gateIds, ['secret-in-code']);
    assert.match(after.promotion.reason ?? '', /^验证未通过：.*auth-weakened/);
    let asked = 0;
    const retryFail = await retryPendingPromotions(ws, {
      now: 1000, issueStore: { getIssue: async () => { asked += 1; return null; } },
    });
    assert.equal(retryFail.retried, 0, '永久失败原因不得每轮重新命中');
    assert.equal(asked, 0);
    // 部分通过 + 部分暂时无法验证：通过项晋升，未验证项入待验证簿记，不因早退被丢弃。
    const reset = await readKnowledge(ws);
    const cur2 = reset.items.find((i) => i.id === item.id);
    cur2.status = 'active';
    delete cur2.gate;
    cur2.promotion = { state: 'opened', issueId: '51', at: new Date().toISOString(), gateIds: [], contentHash: '' };
    await writeStore(ws, reset);
    const mixedPending = (_root, gateId) => (gateId === 'secret-in-code' ? ok() : { status: 'unverified', reason: 'fixture missing' });
    assert.equal(await syncPromotionForIssue(ws, '51', row, { replay: mixedPending, now: 1000 }), 2);
    after = await afterOf();
    assert.equal(after.promotion.state, 'promoted');
    assert.deepEqual(after.promotion.gateIds, ['secret-in-code']);
    assert.match(after.promotion.reason ?? '', /^待验证：.*auth-weakened/);
    assert.equal(after.promotion.attempts, 1);
    assert.equal(after.promotion.lastAttemptAt, new Date(1000).toISOString(), '混合分支必须把 now 传给待验证簿记');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('syncPromotionForIssue：无关联升格条目的 DONE 单带 @gate: 不得 spawn 重放', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'promote-unlinked-'));
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'lib'), { recursive: true });
    const git = (args) => execFileSync(
      'git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
      { cwd: ws, stdio: 'ignore' },
    );
    git(['init', '-q']);
    const marker = join(ws, 'replay-called.txt');
    // 可信根的 runner 被调用就会写 marker：用来断言「没 spawn」。
    writeFileSync(join(ws, 'lib', 'constraint-cli.mjs'),
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(marker)}, 'called');\nprocess.stdout.write('{}');\n`, 'utf8');
    const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
    writeFileSync(join(ws, 'lib', 'constraint-defs-core.js'), baseDefs, 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    writeFileSync(join(ws, 'lib', 'constraint-defs-core.js'),
      baseDefs.replace("    action: '打回并轮换凭证',", "    action: '打回并轮换凭证（升格单产出）',"), 'utf8');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'merge issue-99']);
    const mc = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    await addKnowledge(ws, {
      rule: '无关联普通条目', repos: [basename(ws).toLowerCase()], nongate: '机器判不了', blame: ASSERTED,
      source: [{ issue: '70' }, { issue: '72' }],
    });
    const row = { id: '99', status: 'DONE', closedReason: 'merged', mergeCommit: mc, report: '新增判据 @gate:secret-in-code。' };
    assert.equal(await syncPromotionForIssue(ws, '99', row), 0);
    assert.equal(existsSync(marker), false, '没有 promotion.issueId 匹配的条目时必须早退、不 spawn 重放');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('defBlocksOf：仓内全部判据定义块（含 constraint-defs-rules 的 def() 调用）都能解析出 id', async () => {
  const rulesText = readFileSync(new URL('../lib/constraint-defs-rules.js', import.meta.url), 'utf8');
  const parsed = defBlocksOf(rulesText);
  const { RULES_DEFS } = await import('../lib/constraint-defs-rules.js');
  assert.equal(parsed.size, RULES_DEFS.length, `rules def() 块应解析出 ${RULES_DEFS.length} 条，实为 ${parsed.size}`);
  for (const d of RULES_DEFS) assert.ok(parsed.has(d.id), `缺 ${d.id}`);
  // 与载入的内置判据集合对账：任何内置判据的 id 都必须能从 lib/constraint-defs*.js 的文本解析出来。
  const dir = fileURLToPath(new URL('../lib/', import.meta.url));
  const all = new Set();
  for (const name of readdirSync(dir).filter((f) => /^constraint-defs.*\.js$/.test(f)).sort()) {
    for (const id of defBlocksOf(readFileSync(join(dir, name), 'utf8')).keys()) all.add(id);
  }
  // 条数是派生值（COUNT_SOURCES.total），这里不手抄数字：#403/#404 就是各自把同一个数改成下一个数、
  // 撞在同一行断言上。集合相等已经覆盖了「有没有重复/漏解析」，数字本身由条数漂移测试兜。
  assert.deepEqual([...all].sort(), BUILTIN.map((d) => d.id).sort(), '解析出的 id 必须与 loadConstraints 载入的内置判据集合一致（条数见 COUNT_SOURCES.total）');
});

test('auditKnowledge / code_memory：降级写盘失败（锁被占）不抛错、不改持久状态，报告照出', async () => {
  const ws = tmpWs();
  const prevBudget = process.env.DSH_KNOWLEDGE_LOCK_BUDGET_MS;
  const lockDir = `${knowledgeFilePath(ws)}.lock`;
  try {
    await addKnowledge(ws, { rule: '锁被占时的弱闸经验', tags: ['real-tag'], repos: ['lib'], source: { issue: '72' }, gate: 'dependency-added' });
    mkdirSync(lockDir);
    process.env.DSH_KNOWLEDGE_LOCK_BUDGET_MS = '50';
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    const out = await mem.execute({ action: 'knowledge', tags: ['real-tag'] }, {});
    assert.equal(typeof out.report, 'string', '读查询必须返回报告而不是抛错');
    assert.match(out.report, /归宿校验/);
    assert.match(out.report, /锁被占时的弱闸经验/);
    const item = (await readKnowledge(ws)).items.find((i) => i.rule === '锁被占时的弱闸经验');
    assert.equal(item.gate, 'dependency-added', '降级写盘失败不得改写持久状态');
    if (out.report.includes('DEMOTE_WRITE_FAILED')) {
      assert.match(out.report, /无法验证/);
      assert.doesNotMatch(out.report, /已自动退回/);
    }
  } finally {
    if (prevBudget === undefined) delete process.env.DSH_KNOWLEDGE_LOCK_BUDGET_MS;
    else process.env.DSH_KNOWLEDGE_LOCK_BUDGET_MS = prevBudget;
    rmSync(lockDir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});

test('applyRemoteActions：终态落账统一经 upsertIssue 写口（watcher 不再重复调升格生命周期）', async () => {
  const ws = tmpWs();
  try {
    const current = { id: '9', status: 'REVIEW', title: '升格单' };
    const row = { id: '9', status: 'DONE', title: '升格单', closedReason: 'merged' };
    let reads = 0;
    let writes = 0;
    const seen = [];
    const out = await applyRemoteActions(ws, [
      { type: 'setStatus', id: '9', status: 'DONE', remoteMerged: true, mergeCommit: 'abc1234' },
    ], {
      getIssue: async () => { reads += 1; return current; },
      upsertIssue: async () => { writes += 1; return row; },
      syncPromotion: async (dir, id, r) => { seen.push({ dir, id, row: r }); return 0; },
    });
    assert.equal(reads, 1, '只读一次当前行（初读）；终态行由 upsert 返回值带出');
    assert.equal(writes, 1, '终态只经 upsertIssue 这一道写口');
    assert.equal(out.rejected.length, 0, JSON.stringify(out));
    assert.equal(seen.length, 0, 'watcher 不再自己补调升格生命周期（避免与 upsertIssue 双写）');
    assert.equal(out.issues[0], row);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

function gitRun(cwd, args) {
  return execFileSync(
    'git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args],
    { cwd, stdio: 'ignore' },
  );
}

/**
 * #327 反证夹具：本地 ws 的 main 停在 C0（PR 模式不 pull），远端 main 先被他人推进并改了
 * secret-in-code；PR 从 C0 分叉只改 auth-weakened，经 rebase-and-merge 落回远端 main。
 * 旧实现用本地 main 当基线，会把别人在远端主干改的 secret-in-code 算成本 PR 产出。
 */
async function staleMainRebaseFixture(label, pullNumber = 54) {
  const base = mkdtempSync(join(tmpdir(), `promote-${label}-`));
  const ws = join(base, 'ws');
  const bare = join(base, 'origin.git');
  const other = join(base, 'other');
  mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
  mkdirSync(join(ws, 'lib'), { recursive: true });
  gitRun(base, ['init', '--bare', '-q', bare]);
  gitRun(ws, ['init', '-q']);
  gitRun(ws, ['checkout', '-q', '-b', 'main']);
  const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
  writeFileSync(join(ws, 'lib', 'constraint-defs-core.js'), baseDefs, 'utf8');
  gitRun(ws, ['add', '-A']);
  gitRun(ws, ['commit', '-q', '-m', 'base']);
  gitRun(ws, ['remote', 'add', 'origin', bare]);
  gitRun(ws, ['push', '-q', 'origin', 'main']);
  gitRun(base, ['clone', '-q', '-b', 'main', bare, other]);
  gitRun(other, ['checkout', '-q', '-b', 'pr']);
  const prDefs = baseDefs.replace("    action: '人工确认鉴权是否被削弱（只收紧不放宽）',", "    action: '人工确认鉴权是否被削弱（只收紧不放宽，PR 产出）',");
  assert.notEqual(prDefs, baseDefs);
  writeFileSync(join(other, 'lib', 'constraint-defs-core.js'), prDefs, 'utf8');
  gitRun(other, ['add', '-A']);
  gitRun(other, ['commit', '-q', '-m', 'change auth-weakened']);
  writeFileSync(join(other, 'lib', 'pr-only.js'), 'export const prOnly = 1;\n', 'utf8');
  gitRun(other, ['add', '-A']);
  gitRun(other, ['commit', '-q', '-m', 'touch pr only']);
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: other, encoding: 'utf8' }).trim();
  gitRun(other, ['push', '-q', 'origin', `${headSha}:refs/pull/${pullNumber}/head`]);
  gitRun(other, ['checkout', '-q', 'main']);
  const mainDefs = baseDefs.replace("    action: '打回并轮换凭证',", "    action: '打回并轮换凭证（他人主干改动）',");
  assert.notEqual(mainDefs, baseDefs);
  writeFileSync(join(other, 'lib', 'constraint-defs-core.js'), mainDefs, 'utf8');
  gitRun(other, ['add', '-A']);
  gitRun(other, ['commit', '-q', '-m', 'advance main other gate']);
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: other, encoding: 'utf8' }).trim();
  gitRun(other, ['checkout', '-q', 'pr']);
  gitRun(other, ['rebase', '-q', 'main']);
  gitRun(other, ['checkout', '-q', 'main']);
  gitRun(other, ['merge', '-q', '--ff-only', 'pr']);
  const mc = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: other, encoding: 'utf8' }).trim();
  gitRun(other, ['push', '-q', 'origin', 'main']);
  return { base, ws, bare, other, mc, headSha, baseSha, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

async function seedPromotion(ws, { rule, issueId, gateIds = [], status = 'active', gate, nongate = '机器判不了' }) {
  const { item } = await addKnowledge(ws, {
    rule, repos: [basename(ws).toLowerCase()], nongate, blame: ASSERTED,
    source: [{ issue: '70' }, { issue: '72' }],
  });
  const seed = await readKnowledge(ws);
  const cur = seed.items.find((i) => i.id === item.id);
  cur.status = status;
  cur.gate = gate;
  cur.nongate = nongate;
  cur.promotion = { state: status === 'promoted' ? 'promoted' : 'opened', issueId, at: new Date().toISOString(), gateIds, contentHash: '' };
  await writeStore(ws, seed);
  return item.id;
}

test('gatesProducedByMerge：#327 基线锚定远端 main（本地 main 落后），他人主干改的判据不算本 PR 产出', async () => {
  const fx = await staleMainRebaseFixture('remote-stale-main');
  try {
    const { ws, mc, headSha, baseSha } = fx;
    const id = await seedPromotion(ws, { rule: '多提交 rebase 只算本单产出', issueId: '54' });
    const row = {
      id: '54', status: 'DONE', closedReason: 'merged', remoteMerged: true, mergeCommit: mc,
      prNumber: '54', headSha, baseBranch: 'main',
      report: '新增判据 @gate:auth-weakened 与 @gate:secret-in-code。',
    };
    const ok = () => ({ status: 'red', red: true, positive: { checked: true, pass: true } });
    const n = await syncPromotionForIssue(ws, '54', row, { now: 1000, replay: ok });
    assert.equal(n, 2, '晋升 auth-weakened + 给 promoted 条目记下 secret-in-code 失败原因');
    const after = (await readKnowledge(ws)).items.find((i) => i.id === id);
    assert.equal(after.promotion.state, 'promoted', JSON.stringify(after.promotion));
    assert.deepEqual(after.promotion.gateIds, ['auth-weakened'], '只认本单改过的 auth-weakened');
    assert.match(after.promotion.reason ?? '', /验证未通过：@gate:secret-in-code 非本单新增或修改的判据/);

    // 带 baseSha（gh baseRefOid 落账）与只带 baseBranch 两条路径都必须排除他人主干改动。
    for (const opts of [{ headSha, baseBranch: 'main' }, { headSha, baseBranch: 'main', baseSha }]) {
      for (const [sha, prNo] of [[mc, ''], [headSha, '54']]) {
        const f = fetchCommitObject(ws, sha, { pullRequestNumber: prNo });
        assert.equal(f.ok, true, JSON.stringify(f));
      }
      const prov = gatesProducedByMerge(ws, mc, ['secret-in-code', 'auth-weakened'], opts);
      assert.equal(prov.ok, true, JSON.stringify(prov));
      assert.deepEqual(prov.produced, ['auth-weakened'], JSON.stringify(opts));
    }
  } finally { fx.cleanup(); }
});

test('gatesProducedByMerge：#327 基线不可靠（PR 空提交被 drop、首父链与指纹都对不上）返回 ok:false 走待验证', async () => {
  const base = mkdtempSync(join(tmpdir(), 'promote-dropped-empty-'));
  const ws = join(base, 'ws');
  const bare = join(base, 'origin.git');
  const other = join(base, 'other');
  try {
    mkdirSync(join(ws, '.Concerto', 'memory'), { recursive: true });
    mkdirSync(join(ws, 'lib'), { recursive: true });
    gitRun(base, ['init', '--bare', '-q', bare]);
    gitRun(ws, ['init', '-q']);
    gitRun(ws, ['checkout', '-q', '-b', 'main']);
    const baseDefs = readFileSync(new URL('../lib/constraint-defs-core.js', import.meta.url), 'utf8');
    writeFileSync(join(ws, 'lib', 'constraint-defs-core.js'), baseDefs, 'utf8');
    gitRun(ws, ['add', '-A']);
    gitRun(ws, ['commit', '-q', '-m', 'base']);
    gitRun(ws, ['remote', 'add', 'origin', bare]);
    gitRun(ws, ['push', '-q', 'origin', 'main']);
    gitRun(base, ['clone', '-q', '-b', 'main', bare, other]);
    gitRun(other, ['checkout', '-q', '-b', 'pr']);
    writeFileSync(join(other, 'lib', 'dup.txt'), 'same\n', 'utf8');
    gitRun(other, ['add', '-A']);
    gitRun(other, ['commit', '-q', '-m', 'add dup file']);
    const prDefs = baseDefs.replace("    action: '人工确认鉴权是否被削弱（只收紧不放宽）',", "    action: '人工确认鉴权是否被削弱（只收紧不放宽，PR 产出）',");
    writeFileSync(join(other, 'lib', 'constraint-defs-core.js'), prDefs, 'utf8');
    gitRun(other, ['add', '-A']);
    gitRun(other, ['commit', '-q', '-m', 'change auth-weakened']);
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: other, encoding: 'utf8' }).trim();
    gitRun(other, ['push', '-q', 'origin', `${headSha}:refs/pull/56/head`]);
    gitRun(other, ['checkout', '-q', 'main']);
    writeFileSync(join(other, 'lib', 'dup.txt'), 'same\n', 'utf8');
    const mainDefs = baseDefs.replace("    action: '打回并轮换凭证',", "    action: '打回并轮换凭证（他人主干改动）',");
    writeFileSync(join(other, 'lib', 'constraint-defs-core.js'), mainDefs, 'utf8');
    gitRun(other, ['add', '-A']);
    gitRun(other, ['commit', '-q', '-m', 'advance main']);
    gitRun(other, ['checkout', '-q', 'pr']);
    gitRun(other, ['rebase', '-q', '--empty=drop', 'main']);
    const rebasedCount = execFileSync('git', ['rev-list', '--count', 'main..HEAD'], { cwd: other, encoding: 'utf8' }).trim();
    assert.equal(rebasedCount, '1', '空提交被丢弃，重放链短于 PR 原提交数');
    gitRun(other, ['checkout', '-q', 'main']);
    gitRun(other, ['merge', '-q', '--ff-only', 'pr']);
    const mc = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: other, encoding: 'utf8' }).trim();
    gitRun(other, ['push', '-q', 'origin', 'main']);

    const id = await seedPromotion(ws, { rule: '基线不可靠不猜 mc^1', issueId: '56' });
    const row = {
      id: '56', status: 'DONE', closedReason: 'merged', remoteMerged: true, mergeCommit: mc,
      prNumber: '56', headSha, baseBranch: 'main', report: '新增判据 @gate:auth-weakened。',
    };
    const n = await syncPromotionForIssue(ws, '56', row, { now: 1000, replay: () => ({ status: 'red', red: true, positive: { checked: true, pass: true } }) });
    assert.equal(n, 1);
    const after = (await readKnowledge(ws)).items.find((i) => i.id === id);
    assert.equal(after.promotion.state, 'opened', '基线不可靠必须留待验证，不得猜基线后 promotion 或永久 retired');
    assert.equal(after.promotion.attempts, 1);
    assert.match(after.promotion.reason ?? '', /^待验证：判据归属暂时无法核对（合并基线无法确定：PR 有 2 个提交/);
    const prov = gatesProducedByMerge(ws, mc, ['auth-weakened'], { headSha, baseBranch: 'main' });
    assert.equal(prov.ok, false, JSON.stringify(prov));
    assert.match(prov.reason ?? '', /合并基线无法确定：PR 有 2 个提交/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('#327 快照更新/间隔内重复同步不消耗重试次数，超过间隔才计次', async () => {
  const fx = await remoteMergeFixture('promotion-rate-limit', { push: false });
  try {
    const { ws, mc } = fx;
    const id = await seedPromotion(ws, { rule: '快照不该触发晋升超限', issueId: '57' });
    const row = {
      id: '57', title: '升格单', status: 'DONE', closedReason: 'merged', remoteMerged: true, mergeCommit: mc,
      report: '新增判据 @gate:secret-in-code。',
    };
    await upsertIssue(ws, row);
    let cur = (await readKnowledge(ws)).items.find((i) => i.id === id);
    assert.equal(cur.promotion.attempts, 1);
    const firstAt = cur.promotion.lastAttemptAt;
    assert.ok(firstAt);

    const t0 = Date.parse(firstAt);
    assert.equal(await syncPromotionForIssue(ws, '57', row, { now: t0 + 1000 }), 0, '间隔内同一原因不得记改动');
    cur = (await readKnowledge(ws)).items.find((i) => i.id === id);
    assert.equal(cur.promotion.attempts, 1, '间隔内重试不得计次');
    assert.equal(cur.promotion.lastAttemptAt, firstAt);

    for (let i = 0; i < 6; i += 1) {
      await upsertIssue(ws, {
        id: '57', title: `快照标题更新 ${i}`, tags: [`snap-${i}`], remoteSnapshot: { title: `快照标题更新 ${i}`, labels: [] },
      });
    }
    cur = (await readKnowledge(ws)).items.find((i) => i.id === id);
    assert.equal(cur.promotion.state, 'opened', '快照更新不得把待验证条目提前退休');
    assert.equal(cur.promotion.attempts, 1, '快照更新不得消耗 attempts');
    assert.equal(cur.promotion.lastAttemptAt, firstAt);

    assert.equal(await syncPromotionForIssue(ws, '57', row, { now: t0 + 61_000 }), 1);
    cur = (await readKnowledge(ws)).items.find((i) => i.id === id);
    assert.equal(cur.promotion.attempts, 2, '超过间隔才计次');
  } finally { fx.cleanup(); }
});

test('#340 间隔内同因但 git 诊断文本漂移：不刷新原因、不计次、不动 lastAttemptAt', async () => {
  const fx = await remoteMergeFixture('promotion-stable-cause', { push: false });
  try {
    const { ws, mc, bare, git } = fx;
    const id = await seedPromotion(ws, { rule: '同因诊断文本漂移不得计次', issueId: '59' });
    const row = {
      id: '59', title: '升格单', status: 'DONE', closedReason: 'merged', remoteMerged: true, mergeCommit: mc,
      report: '新增判据 @gate:secret-in-code。',
    };
    await upsertIssue(ws, row);
    let cur = (await readKnowledge(ws)).items.find((i) => i.id === id);
    const firstReason = cur.promotion.reason;
    const firstAt = cur.promotion.lastAttemptAt;
    assert.equal(cur.promotion.attempts, 1);
    assert.match(firstReason ?? '', /待验证：远端合并提交取回失败/);

    // 同一次失败原因（取回合并提交对象失败），远端故障让 git 诊断文本变成另一种（路径/行序都会漂移）。
    git(ws, ['remote', 'set-url', 'origin', join(fx.base, 'missing-origin.git')]);
    assert.equal(await syncPromotionForIssue(ws, '59', row, { now: Date.parse(firstAt) + 1000 }), 0,
      '同因诊断文本漂移不得记改动');
    cur = (await readKnowledge(ws)).items.find((i) => i.id === id);
    assert.equal(cur.promotion.attempts, 1, '同因诊断文本漂移不得计次');
    assert.equal(cur.promotion.lastAttemptAt, firstAt);
    assert.equal(cur.promotion.reason, firstReason, '同因不得改写已在册的待验证原因');

    // 换一个不同的原因码（mergeCommit 变了）：间隔内只刷新原因文本，仍不消耗重试次数。
    git(ws, ['remote', 'set-url', 'origin', bare]);
    const otherMc = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    assert.equal(await syncPromotionForIssue(ws, '59', { ...row, mergeCommit: otherMc }, { now: Date.parse(firstAt) + 2000 }), 1,
      '原因码变化要刷新原因文本');
    cur = (await readKnowledge(ws)).items.find((i) => i.id === id);
    assert.equal(cur.promotion.attempts, 1, '间隔内换因只刷新原因，不消耗重试次数');
    assert.equal(cur.promotion.lastAttemptAt, firstAt);
    assert.match(cur.promotion.reason ?? '', /deadbeefdeadbeefdeadbeefdeadbeefdeadbeef/);
  } finally { fx.cleanup(); }
});

test('#327 runGithubSync 未配置仓库（NO_REPO）早退仍重试待验证升格', async () => {
  const fx = await remoteMergeFixture('watcher-no-repo-retry', { push: false });
  try {
    const { ws, mc } = fx;
    const id = await seedPromotion(ws, { rule: '未绑仓库也要重试升格', issueId: '58' });
    await upsertIssue(ws, {
      id: '58', title: '升格单', status: 'DONE', closedReason: 'merged', remoteMerged: true, mergeCommit: mc,
      report: '新增判据 @gate:secret-in-code。',
    });
    const seed = await readKnowledge(ws);
    const cur = seed.items.find((i) => i.id === id);
    assert.equal(cur.promotion.attempts, 1);
    cur.promotion.lastAttemptAt = new Date(0).toISOString();
    await writeStore(ws, seed);

    const out = await runGithubSync(ws, null, {}, { ghCache: new Map(), issueStore: {}, ensureConcerto: async () => {} });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'NO_REPO');
    assert.equal(out.promotionRetries.retried, 1, JSON.stringify(out.promotionRetries));
    assert.deepEqual(out.promotionRetries.ids, ['58']);
    const after = (await readKnowledge(ws)).items.find((i) => i.id === id);
    assert.equal(after.promotion.attempts, 2, '早退路径也必须重试并记录次数');
  } finally { fx.cleanup(); }
});
