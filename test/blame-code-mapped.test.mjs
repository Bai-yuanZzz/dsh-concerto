/**
 * #142：闸码归因登记自查（判据 blame-code-mapped）。
 *
 * 两张表（CODE_KIND / BLAME_TABLE）是闭集，查不到码就回 unknown/unknown —— 新闸码悄悄
 * 抬高 unknownShare，指标看起来只是「退化」。这条判据把「谁把码写进台账谁必须登记」机器判。
 *
 * 覆盖面是两个扫描面：`recordGate('<码>')`（直接写台账）与 `refuse('<码>')`（决策层的码，
 * 经 `recordGate(code)` 变量通路间接进台账）。
 * 不在覆盖面内：函数返回的 `code:` 返回码（如 COMMIT_OUT_OF_SCOPE）—— 它不进台账
 * `issue.gate.code`，所以本判据守不住它，别拿它当覆盖证据。
 *
 * 正例用**删键实验**：真从两表删掉一个码，判据必须真的红（否则用例是假绿）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEF_BY_ID, BUILTIN } from '../lib/constraint-defs.js';
import { CODE_KIND, BLAME_TABLE } from '../lib/studio-knowledge-blame.js';
import { RECORD_GATE, REFUSE } from '../lib/constraint-defs-blame.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const DEF = () => DEF_BY_ID.get('blame-code-mapped');
const HITS = (dir) => DEF().run({ dir });

/** 临时仓：给定相对路径与内容，返回目录；用完由调用方删。 */
function tmpLib(files) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-blame-'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

/** 真从两张表删键（返回恢复函数），用例必须因此变红。 */
function dropFromTables(code) {
  const saved = [['CODE_KIND', CODE_KIND], ['BLAME_TABLE', BLAME_TABLE]].map(([name, table]) => {
    const value = table[code];
    delete table[code];
    return () => { if (value !== undefined) table[code] = value; };
  });
  return () => saved.forEach((restore) => restore());
}

test('blame-code-mapped：内置判据表登记了它', () => {
  assert.ok(DEF(), '判据必须在 DEFS 里');
  // 条数不写死（#142）：条数漂移由 test/constraints-count-drift.test.mjs 对着文档守。
  assert.equal(DEF().level, 'FAIL');
});

test('blame-code-mapped：未登记的 recordGate 字面量 → 命中（FAIL）', () => {
  const dir = tmpLib({
    'lib/gates.js': ['export function g() {', "  return recordGate('NEW_GATE_CODE');", '}', ''].join('\n'),
  });
  try {
    const hits = HITS(dir);
    assert.equal(hits.length, 1, JSON.stringify(hits));
    assert.equal(hits[0].path, 'lib/gates.js');
    assert.equal(hits[0].line, 2, '指到字面量那一行');
    assert.match(hits[0].evidence, /NEW_GATE_CODE/);
    assert.match(hits[0].evidence, /BLAME_TABLE/);
    assert.match(hits[0].evidence, /CODE_KIND/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：未登记的双引号 recordGate 字面量 → 命中（#144 反例）', () => {
  const dir = tmpLib({
    'lib/gates.js': ['export function g() {', '  return recordGate("DOUBLE_QUOTED_CODE");', '}', ''].join('\n'),
  });
  try {
    const hits = HITS(dir);
    assert.equal(hits.length, 1, JSON.stringify(hits));
    assert.equal(hits[0].path, 'lib/gates.js');
    assert.equal(hits[0].line, 2, '指到字面量那一行');
    assert.match(hits[0].evidence, /DOUBLE_QUOTED_CODE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：未登记的双引号 refuse 决策码 → 命中（#144 反例）', () => {
  const dir = tmpLib({
    'lib/studio-gate-policy.js': [
      'function decide() {',
      '  return refuse(',
      '    "DOUBLE_QUOTED_DECISION",',
      '    "原因",',
      '    null,',
      '  );',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const hits = HITS(dir);
    assert.equal(hits.length, 1, JSON.stringify(hits));
    assert.equal(hits[0].path, 'lib/studio-gate-policy.js');
    assert.equal(hits[0].line, 2, '指到调用起点那一行');
    assert.match(hits[0].evidence, /DOUBLE_QUOTED_DECISION/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：两个扫描面同时接受单/双引号字面量（正则自检）', () => {
  // 每次用同源新正则：带 /g 的 test 会推进 lastIndex，复用会让断言互相污染。
  const once = (re, text) => new RegExp(re.source, re.flags).test(text);
  for (const [re, name] of [[RECORD_GATE, 'recordGate'], [REFUSE, 'refuse']]) {
    assert.ok(once(re, `${name}('CODE')`), `${name} 单引号必须能扫到`);
    assert.ok(once(re, `${name}("CODE")`), `${name} 双引号必须能扫到`);
    assert.ok(!once(re, `${name}(\`CODE\`)`), '模板字符串不在覆盖面内（已知上限）');
  }
});

test('blame-code-mapped：未登记的 refuse 决策码 → 命中（这是 recordGate(变量) 那条通路）', () => {
  // 跨行调用形态与真仓一致：refuse 的码在下一行。
  const dir = tmpLib({
    'lib/studio-gate-policy.js': [
      'function decide() {',
      '  return refuse(',
      "    'NEW_DECISION_CODE',",
      "    '原因',",
      '    null,',
      '  );',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const hits = HITS(dir);
    assert.equal(hits.length, 1, JSON.stringify(hits));
    assert.equal(hits[0].path, 'lib/studio-gate-policy.js');
    assert.equal(hits[0].line, 2, '指到调用起点那一行（跨行实参也要认出来）');
    assert.match(hits[0].evidence, /NEW_DECISION_CODE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：删掉 recordGate 字面量码 → 真仓也红（删键实验，防假绿）', () => {
  const restore = dropFromTables('DIRTY_COPY');
  try {
    const hits = HITS(repoRoot);
    assert.ok(hits.some((h) => /DIRTY_COPY/.test(h.evidence)), `删掉登记后应命中原仓的 recordGate 字面量：${JSON.stringify(hits)}`);
  } finally { restore(); }
  assert.deepEqual(HITS(repoRoot), [], '恢复后应重新零命中');
});

test('blame-code-mapped：删掉 refuse 决策码 → 真仓也红（删键实验，防假绿）', () => {
  const restore = dropFromTables('CONSTRAINT_FAILED');
  try {
    const hits = HITS(repoRoot);
    assert.ok(hits.some((h) => /CONSTRAINT_FAILED/.test(h.evidence)), `删掉登记后应命中决策层的 refuse 字面量：${JSON.stringify(hits)}`);
  } finally { restore(); }
  assert.deepEqual(HITS(repoRoot), [], '恢复后应重新零命中');
});

test('blame-code-mapped：recordGate(变量) 与 code: 返回码都不算台账码（反例，零命中）', () => {
  const dir = tmpLib({
    'lib/gates.js': [
      'export function g(code) {',
      '  recordGate(code);', // 变量调用：由 refuse 面覆盖，本判据不直接判
      "  return { ok: false, code: 'COMMIT_OUT_OF_SCOPE' };", // 返回码：不进台账，不在覆盖面内
      '}',
      '',
    ].join('\n'),
  });
  try {
    assert.deepEqual(HITS(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：本仓 lib/ 零命中（全量台账码都已登记）', () => {
  assert.deepEqual(HITS(repoRoot), []);
});
