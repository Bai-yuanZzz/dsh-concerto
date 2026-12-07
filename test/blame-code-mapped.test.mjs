/**
 * #142：闸码归因登记自查（判据 blame-code-mapped）。
 *
 * 两张表（CODE_KIND / BLAME_TABLE）是闭集，查不到码就回 unknown/unknown —— 新闸码悄悄
 * 抬高 unknownShare，指标看起来只是「退化」。这条判据把「谁 recordGate 谁必须登记」机器判。
 *
 * 正例：临时 lib 里出现未登记的 recordGate 字面量 → FAIL（有命中）。
 * 反例：本仓 lib/ 全部已登记 → 零命中；且内置判据表里确实有这条。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEF_BY_ID, BUILTIN } from '../lib/constraint-defs.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');

test('blame-code-mapped：内置判据表登记了它（共 16 条）', () => {
  assert.ok(DEF_BY_ID.has('blame-code-mapped'), '判据必须在 DEFS 里');
  assert.equal(BUILTIN.length, 16, '内置判据条数');
  assert.equal(DEF_BY_ID.get('blame-code-mapped').level, 'FAIL');
});

test('blame-code-mapped：未登记的 recordGate 字面量 → 命中（FAIL）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-blame-'));
  try {
    mkdirSync(join(dir, 'lib'), { recursive: true });
    writeFileSync(
      join(dir, 'lib', 'gates.js'),
      ['export function g() {', "  return recordGate('NEW_GATE_CODE');", '}', ''].join('\n'),
    );
    const hits = DEF_BY_ID.get('blame-code-mapped').run({ dir });
    assert.equal(hits.length, 1, JSON.stringify(hits));
    assert.equal(hits[0].path, 'lib/gates.js');
    assert.equal(hits[0].line, 2, '指到字面量那一行');
    assert.match(hits[0].evidence, /NEW_GATE_CODE/);
    assert.match(hits[0].evidence, /BLAME_TABLE/);
    assert.match(hits[0].evidence, /CODE_KIND/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blame-code-mapped：变量调用与普通错误码不算闸码（反例，零命中）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-blame-neg-'));
  try {
    mkdirSync(join(dir, 'lib'), { recursive: true });
    writeFileSync(
      join(dir, 'lib', 'gates.js'),
      ['export function g(code) {', '  recordGate(code);', "  return { ok: false, code: 'NO_ISSUE_ID' };", '}', ''].join('\n'),
    );
    assert.deepEqual(DEF_BY_ID.get('blame-code-mapped').run({ dir }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('blame-code-mapped：本仓 lib/ 自身零命中（DIRTY_COPY / COMMIT_OUT_OF_SCOPE 已登记）', () => {
  // 真仓自检：本单补的那两个码必须在两张表里，否则这里会红。
  assert.deepEqual(DEF_BY_ID.get('blame-code-mapped').run({ dir: repoRoot }), []);
});
