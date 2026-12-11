// #196：判据 `marks-ttl-in-write-path` 的回归用单测（照 test/blame-code-mapped.test.mjs 的先例）。
//
// 为什么单测一条判据：闸坏了没人发现就又退回「靠人看」。这里钉三种形状 ——
// 命中（函数体内读时间）、不命中（体内不读时间 / 体外读时间）、**判不了不许静默**（函数改名 → warnings）。
// 判据只把「判不了」写进 warnings、不进 verdict（lib/constraint-cli.mjs:44），所以第 4 条必须断言 warnings。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { DEFS_CORE } from '../lib/constraint-defs-core.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PATH = 'lib/session-roles.js';
const def = DEFS_CORE.find((d) => d.id === 'marks-ttl-in-write-path');
assert.ok(def, '第 20 条内置判据 marks-ttl-in-write-path 不见了');

/** 真实函数体的行范围：判据自己也是这么定位的（按 `function updateMarksFile(` + 括号配平）。 */
function bodyRange(src) {
  const at = src.indexOf('function updateMarksFile(');
  if (at < 0) return null;
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) return { first: src.slice(0, open).split('\n').length, last: src.slice(0, i).split('\n').length }; }
  }
  return null;
}

const wt = bodyRange(readFileSync(join(ROOT, PATH), 'utf8'));
assert.ok(wt, 'worktree 的 lib/session-roles.js 里找不到 updateMarksFile 函数体');
const inBody = wt.first + 1;

const mk = (addedAt, dir = ROOT) => ({
  dir, head: 'WORKTREE', base: 'HEAD', warnings: [],
  diff: { files: [{ path: PATH }], addedAt },
});

test('命中：函数体内新增一行读时间 → 1 hit（改坏 PATH/FN/判空早退都会让这条红）', () => {
  const hits = def.run(mk([{ path: PATH, line: inBody, text: '  const stale = isExpiredMark(m) || Date.now() > 0;' }]));
  assert.equal(hits.length, 1);
  assert.match(hits[0].evidence, /updateMarksFile 函数体内/);
});

test('不命中：体内新增行不读时间 → 0 hit', () => {
  assert.deepEqual(def.run(mk([{ path: PATH, line: inBody, text: '  const doc = readMarksFileStrict();' }])), []);
});

test('不命中：函数体之外读时间不算（判据只管写盘路径）', () => {
  assert.deepEqual(def.run(mk([{ path: PATH, line: 1, text: 'const TTL = Date.now();' }])), []);
});

test('判不了不许静默：函数被改名 → hits 空 + warnings 点名「找不到 updateMarksFile」', () => {
  const dir = join(ROOT, `tmp-judge-196-${process.pid}`);
  try {
    mkdirSync(join(dir, 'lib'), { recursive: true });
    // 只有注释、没有 updateMarksFile：模拟改名/搬家后判据定位不到函数体。
    writeFileSync(join(dir, PATH), '// updateMarksFile 搬到别的模块去了\nexport const x = 1;\n', 'utf8');
    const ctx = mk([{ path: PATH, line: 3, text: '  if (isExpiredMark(m)) delete next[k];' }], dir);
    const hits = def.run(ctx);
    assert.deepEqual(hits, [], '定位不到函数体时不许瞎命中');
    assert.ok(ctx.warnings.some((w) => w.includes('找不到 updateMarksFile')), '判不了必须写进 warnings，否则 verdict 看起来是 PASS');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
