// #279：@gate: 落成机器判据（退出提示词注入）+ 按 issue/role 标签收窄注入。
// 每条断言都选「改回旧写法就红」的量：旧实现没有 constraint 派生、也没有 tags 过滤。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addRule, loadRules, listRules, rulesSectionText, rulesReceipt, ruleAppliesTo, gateIdOf,
} from '../lib/studio-rules.js';
import { issueTagsOf } from '../lib/watcher-prompt.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'cs-rules279-'));
  mkdirSync(join(root, '.coordinate', 'memory'), { recursive: true });
  return root;
}

test('① role 回归：scope=all 与 scope=roles 的过滤口径没被 tags 改动碰坏', async () => {
  const ws = tmpWs();
  try {
    await addRule(ws, { text: '全员纪律', scope: 'all' });
    await addRule(ws, { text: '审校专用纪律', scope: 'reviewer' });
    assert.equal(listRules(ws, { role: 'reviewer' }).rules.length, 2);
    assert.equal(listRules(ws, { role: 'worker' }).rules.length, 1);
    assert.ok(rulesSectionText(ws, { role: 'reviewer' }).includes('审校专用纪律'));
    assert.ok(!rulesSectionText(ws, { role: 'worker' }).includes('审校专用纪律'));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('② tags 过滤：只留交集命中的规则 + 无 tags 的 always-on 核心规则', async () => {
  const ws = tmpWs();
  try {
    await addRule(ws, { text: '核心纪律', tags: [] });
    await addRule(ws, { text: '闸门纪律', tags: ['gate', 'lesson'] });
    await addRule(ws, { text: '文档纪律', tags: ['docs'] });
    const sec = rulesSectionText(ws, { tags: ['gate'] });
    assert.ok(sec.includes('核心纪律'), '无 tags 的规则必须 always-on');
    assert.ok(sec.includes('闸门纪律'), '有交集的规则必须留下');
    // 反证：改回「不过滤 tags」的旧实现，这一条立刻红。
    assert.ok(!sec.includes('文档纪律'), '无交集的规则不许进注入块');
    assert.equal(rulesSectionText(ws, { tags: [] }).includes('闸门纪律'), false);
    assert.equal(ruleAppliesTo({ scope: { kind: 'gate' } }, 'worker'), false);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('③ opts.tags 缺省行为完全一致，且回执与注入同源', async () => {
  const ws = tmpWs();
  try {
    await addRule(ws, { text: '核心纪律', tags: [] });
    await addRule(ws, { text: '闸门纪律', tags: ['gate'] });
    const plain = rulesSectionText(ws);
    // 反证：把 tags 变成「不给也过滤」的实现，下面两条会红。
    assert.ok(plain.includes('闸门纪律') && plain.includes('核心纪律'));
    assert.equal(rulesSectionText(ws, {}), plain);
    assert.equal(rulesReceipt(ws).injectedChars, plain.length);
    const opts = { role: 'tech-lead', tags: ['director', 'gate'] };
    assert.equal(rulesReceipt(ws, opts).injectedChars, rulesSectionText(ws, opts).length);
    assert.equal(listRules(ws, opts).injectedChars, rulesSectionText(ws, opts).length);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('④ @gate: 派生 constraint + scope=gate，gate 规则退出提示词注入', async () => {
  const ws = tmpWs();
  try {
    assert.equal(gateIdOf('经验 @gate:doc-line-ref-basis'), 'doc-line-ref-basis');
    assert.equal(gateIdOf('经验 @nongate:判不了'), '', '@nongate 不该被认成 gate');
    assert.equal(gateIdOf('经验 @gate:<判据id>'), '', '占位符不该派生出判据');

    const text = '文档坐标按合并后的树取 @gate:doc-line-ref-basis';
    const added = await addRule(ws, { text, tags: ['gate'] });
    const rule = added.rule;
    // 反证：改回「addRuleCore 不派生 constraint」的旧实现，下面三条会红。
    assert.deepEqual(rule.constraint, { id: 'doc-line-ref-basis', level: 'WARN' });
    assert.equal(rule.scope.kind, 'gate');
    assert.equal(ruleAppliesTo(rule, 'tech-lead'), false);
    assert.ok(!rulesSectionText(ws).includes(text), 'gate 规则不许进注入块');
    assert.ok(!rulesSectionText(ws, { tags: ['gate'] }).includes(text));
    // 去重命中的路径也要带同一份派生（改回只在新加分支派生即红）。
    const again = await addRule(ws, { text, tags: ['gate', 'docs'] });
    assert.equal(again.duplicate, true);
    assert.deepEqual(again.rule.constraint, { id: 'doc-line-ref-basis', level: 'WARN' });
    assert.equal(again.rule.scope.kind, 'gate');
    assert.deepEqual(loadRules(ws).rules[0].constraint, { id: 'doc-line-ref-basis', level: 'WARN' });
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑤ 无 @gate 的手工规则行为不变：scope/tags 照旧', async () => {
  const ws = tmpWs();
  try {
    const r = await addRule(ws, { text: '纯手工纪律', scope: 'reviewer', tags: ['gate'] });
    assert.equal(r.rule.constraint, undefined);
    assert.equal(r.rule.scope.kind, 'roles');
    assert.equal(ruleAppliesTo(r.rule, 'reviewer'), true);
    assert.ok(rulesSectionText(ws, { role: 'reviewer', tags: ['gate'] }).includes('纯手工纪律'));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑥ issueTagsOf：角色 + issue.tags + issue.folders 去重/trim/小写', () => {
  const tags = issueTagsOf('Worker', {
    tags: ['GATE', ' gate ', 'test'],
    folders: ['lib', 'TEST', 'docs/'],
  });
  assert.deepEqual(tags, ['worker', 'gate', 'test', 'lib', 'docs/']);
  assert.deepEqual(issueTagsOf('reviewer', null), ['reviewer']);
});
