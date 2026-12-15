// #279：规则层派生的判据（source=rule）必须走真实实现，而不是把中文规则文本当正则。
// 三条用例各带一条「改回旧写法就红」的反向证明。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { BUILTIN, checkDiff } from '../lib/concerto-constraints.js';
import { DEF_BY_ID } from '../lib/constraint-defs.js';
import { loadConstraints } from '../lib/constraint-load.js';
import { addRule } from '../lib/concerto-rules.js';

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function rulesFile(root) {
  return join(root, '.Concerto', 'memory', 'rules.json');
}

/** 空提交当基线；规则台账与夹具文件都作为未跟踪文件（collectDiff 算成全新增行）。 */
async function fixture({ text, addedLines = [], file = 'docs/case.md', spec }) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-rulederived-'));
  try {
    mkdirSync(join(dir, '.Concerto', 'memory'), { recursive: true });
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 't@e.com']);
    git(dir, ['config', 'user.name', 't']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'base']);
    await addRule(dir, { text });
    if (spec) {
      const doc = JSON.parse(readFileSync(rulesFile(dir), 'utf8'));
      doc.rules[0].constraint = { ...(doc.rules[0].constraint ?? {}), ...spec };
      writeFileSync(rulesFile(dir), JSON.stringify(doc, null, 2), 'utf8');
    }
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), addedLines.join('\n') + '\n', 'utf8');
    return { dir, items: loadConstraints(dir).items, res: checkDiff(dir, { scope: ['docs'], constraints: loadConstraints(dir).items }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

test('① 带 builtin id 的规则派生判据走 def.run（不是中文正则）', async () => {
  const { dir, items, res } = await fixture({
    text: '改了规则台账要留痕 @gate:constraint-rules-modified',
    file: 'docs/constraints.md',
    addedLines: ['- 新判据'],
  });
  try {
    const builtin = BUILTIN.find((b) => b.id === 'constraint-rules-modified');
    const item = items.find((i) => i.id === 'constraint-rules-modified');
    assert.equal(item.source, 'rule', '验收要求 code_constraints action=list 能列出 source=rule 且 id 命中 builtin');
    assert.ok(DEF_BY_ID.get(item.id), 'id 必须命中内置判据');
    // 反证：改回「when 用整段中文 + regex:true」的旧实现，下面三条会红。
    assert.equal(item.regex, undefined);
    assert.equal(item.when, builtin.when);
    assert.equal(item.check, builtin.check);
    assert.equal(item.level, builtin.level);
    assert.ok(res.hits.some((h) => h.id === 'constraint-rules-modified'
      && h.path === 'docs/constraints.md'), 'def.run 必须真的扫 diff 命中');
    assert.ok(!res.warnings.some((w) => w.includes('constraint-rules-modified') && w.includes('已跳过')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('② 带自定义 id 且给了 regex 的规则扫 diff', async () => {
  const ID = 'rule-no-todo-markers';
  const { dir, items, res } = await fixture({
    text: '新增行不许留 TODO 标记',
    spec: { id: ID, level: 'FAIL', regex: 'TODO|FIXME' },
    addedLines: ['正文', '// TODO: 收口'],
  });
  try {
    const item = items.find((i) => i.id === ID);
    assert.equal(item.source, 'rule');
    // 反证：改回 when = rule.text 的旧实现，when 会是中文、不会命中，下面逐条红。
    assert.equal(item.when, 'TODO|FIXME');
    assert.equal(item.regex, true);
    assert.equal(item.level, 'FAIL');
    assert.ok(res.hits.some((h) => h.id === ID && h.level === 'FAIL' && /TODO/.test(h.evidence)));
    assert.equal(res.verdict, 'FAIL');
    assert.ok(BUILTIN.every((b) => b.id !== ID), '自定义 id 不许混进内置清单');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('③ 中文文本不再当正则被 skipped', async () => {
  // 括号不匹配的中文文本：旧的 new RegExp(中文,'i') 会抛错进 skipped，等于闸没落地。
  const { dir, items, res } = await fixture({
    text: '拼进正则的参数必须先锚定或转义（^…$，括号不匹配: ( @gate:doc-line-ref-basis',
    addedLines: ['正文一行'],
  });
  try {
    const builtin = BUILTIN.find((b) => b.id === 'doc-line-ref-basis');
    const item = items.find((i) => i.id === 'doc-line-ref-basis');
    assert.equal(item.source, 'rule');
    assert.equal(item.regex, undefined);
    assert.equal(item.when, builtin.when);
    assert.equal(item.level, builtin.level);
    // 反证：改回 regex:true 的旧实现，这条 id 会出现在「没有机器实现，已跳过」告警里。
    assert.ok(!res.warnings.some((w) => w.includes('已跳过') && w.includes('doc-line-ref-basis')));
    assert.equal(res.hits.some((h) => h.id === 'doc-line-ref-basis'), false,
      '夹具没有 path:line 引用，def.run 应判 ok 而非误命中');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
