// #214：test-double-always-success —— 测试替身不许「不问命令一律成功」。
//
// 来历（#211 审校实测）：把 review-coverage / gate-evidence 的 git 替身改回 `exit 0 + 空 stdout`，
// 22 条合并闸用例仍然全绿 —— 用例嘴上断言「闸拒了红测试」，实际没有任何一条命令失败过。
// 那批替身已经换成按命令作答的工厂（test/git-double.mjs），这条判据把形状本身落成机器闸：
// test/ 下的 runCommand 替身不看命令串就回固定成功 → FAIL。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILTIN, checkDiff } from '../lib/concerto-constraints.js';
import { DEF_BY_ID } from '../lib/constraint-defs.js';

const ID = 'test-double-always-success';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = dirname(HERE.slice(0, -1));

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * 临时仓：空提交当基线，夹具正文当未跟踪文件（collectDiff 把未跟踪文件算成全新增行）。
 * 夹具的每一行都是独立字符串字面量 —— 判据会先剥掉行内字符串，所以把替身样例写成
 * 单行引号文本（而不是跨行模板字面量）才不会让这个测试文件自己命中自己。
 */
function run(lines, file = 'test/case.mjs') {
  const dir = mkdtempSync(join(tmpdir(), 'cs-testdouble-'));
  try {
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 't@e.com']);
    git(dir, ['config', 'user.name', 't']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'base']);
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), lines.join('\n') + '\n', 'utf8');
    const res = checkDiff(dir, { scope: [file.split('/')[0]], constraints: BUILTIN });
    return { verdict: res.verdict, mine: res.hits.filter((h) => h.id === ID), hits: res.hits };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 三条现存形状（清理前分别住在 ledger-mutate:147 / regress:20 / marks-ownership:31）。
const ONE_LINE = [
  'const opts = {',
  '  dir: repo,',
  '  runCommand: async () => ({ code: 0, stdout: "", stderr: "" }),',
  '};',
];
const BLOCK_BODY = [
  'function makeContext(dir) {',
  '  return createTools({',
  '    workDir: () => dir,',
  '    runCommand: async (command) => {',
  '      seen.push(command);',
  '      return { command, code: 0, stdout: "16d36a4 merge issue-64\\n", stderr: "" };',
  '    },',
  '  });',
  '}',
];
const EMPTY_OBJECT = [
  'buildOpRegistry({',
  '  concertoTool: {}, mergeTool: {}, cancelIssue: async () => ({}), runCommand: async () => ({}),',
  '});',
];

test('一律成功（单行箭头回对象）→ FAIL，且指出是哪一行', () => {
  const res = run(ONE_LINE);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1);
  assert.equal(res.mine[0].line, 3);
  assert.equal(res.mine[0].level, 'FAIL');
});

test('一律成功（块体 + 固定 stdout）→ FAIL（存量的 regress 形状）', () => {
  const res = run(BLOCK_BODY);
  assert.equal(res.mine.length, 1, JSON.stringify(res.hits));
  assert.equal(res.mine[0].line, 4);
});

test('一律成功（空对象）→ FAIL（存量的 marks-ownership 形状）', () => {
  const res = run(EMPTY_OBJECT);
  assert.equal(res.mine.length, 1, JSON.stringify(res.hits));
  assert.equal(res.mine[0].line, 2);
});

test('按命令串作答 / 交给工厂 → 不命中', () => {
  const res = run([
    'const opts = {',
    '  a: { runCommand: rc },',
    '  b: { runCommand: gate(() => ({ code: 0 }), calls) },',
    '  c: { runCommand: gitDouble({ dir, issueId: "9" }) },',
    '  d: { runCommand: (cmd, opts) => rc(cmd, opts) },',
    '};',
  ]);
  assert.deepEqual(res.mine, [], JSON.stringify(res.mine));
});

test('体里有分流 / 断言 / 比较 → 不命中（哪怕默认那条成功）', () => {
  const res = run([
    'const a = { runCommand: async (cmd) => { if (/npm run build/.test(cmd)) return { code: 0 }; return rc(cmd); } };',
    'const b = { runCommand: async (c, o) => (isCli(c) ? fake() : rc(c, o)) };',
    'const c = { runCommand: async (cmd) => { seen.push(cmd); assert.ok(cmd); return { code: 0 }; } };',
    'const d = { runCommand: async (cmd) => { return { code: String(cmd) === "x" ? 0 : 1 }; } };',
  ]);
  assert.deepEqual(res.mine, [], JSON.stringify(res.mine));
});

test('回非 0 的 code → 不命中（不是「一律成功」）', () => {
  const res = run(['const o = { runCommand: async () => ({ code: 1, stdout: "" }) };']);
  assert.deepEqual(res.mine, [], JSON.stringify(res.mine));
});

test('样例文本写在引号里 → 不命中（判据先剥字符串，避免自指）', () => {
  const res = run(['const SAMPLE = "runCommand: async () => ({ code: 0 })";']);
  assert.deepEqual(res.mine, [], JSON.stringify(res.mine));
});

test('test/ 之外同样的形状 → 不命中（判据只管测试替身）', () => {
  const res = run(ONE_LINE, 'lib/app.js');
  assert.deepEqual(res.mine, [], JSON.stringify(res.mine));
});

test('`// gate: safe` 留痕 → 放行', () => {
  const res = run([
    'const o = {',
    '  // gate: safe 这条用例要的正是「一律成功」，闸的其它用例负责答不了',
    '  runCommand: async () => ({ code: 0 }),',
    '};',
  ]);
  assert.deepEqual(res.mine, [], JSON.stringify(res.mine));
});

// 存量守卫（反证也在这里）：把真仓 test/ 下**每一行**都当成新增行喂给判据。
// 存量清干净之后这条必须为空；谁把哪个替身改回「一律成功」，这条立刻红。
test('存量守卫：真仓 test/ 下没有任何「不问命令一律成功」的替身', () => {
  const def = DEF_BY_ID.get(ID);
  assert.ok(def?.run, `判据 ${ID} 必须已注册进内置表`);
  const addedAt = [];
  for (const rel of readdirSync(join(ROOT, 'test'), { recursive: true })) {
    const name = String(rel).replace(/\\/g, '/');
    if (!name.endsWith('.mjs')) continue;
    const text = readFileSync(join(ROOT, 'test', name), 'utf8');
    text.split(/\r?\n/).forEach((line, i) => addedAt.push({ path: `test/${name}`, line: i + 1, text: line }));
  }
  const hits = def.run({ dir: ROOT, head: 'WORKTREE', diff: { files: [], addedAt, removed: [] } });
  assert.deepEqual(hits.map((h) => `${h.path}:${h.line}`), [], JSON.stringify(hits));
});
