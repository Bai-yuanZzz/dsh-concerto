// #279：@gate: 落成机器判据（退出提示词注入）+ 按 issue/role 标签收窄注入。
// 每条断言都选「改回旧写法就红」的量：旧实现没有 constraint 派生、也没有 tags 过滤。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addRule, loadRules, listRules, rulesSectionText, rulesReceipt, ruleAppliesTo, gateIdOf,
  isAutoRule, rulesPath, gateCluesPath, AUTO_RULES_MAX, MAX_RULES,
} from '../lib/concerto-rules.js';
import { issueTagsOf } from '../lib/watcher-prompt.js';
import { DEF_BY_ID } from '../lib/constraint-defs.js';
import { loadConstraints } from '../lib/constraint-load.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'cs-rules279-'));
  mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
  return root;
}

test('① role 回归：scope=all 与 scope=roles 的过滤口径没被 tags 改动碰坏', async () => {
  const ws = tmpWs();
  try {
    await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '全员纪律', scope: 'all' });
    await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '审校专用纪律', scope: 'reviewer' });
    assert.equal(listRules(ws, { role: 'reviewer' }).rules.length, 2);
    assert.equal(listRules(ws, { role: 'worker' }).rules.length, 1);
    assert.ok(rulesSectionText(ws, { role: 'reviewer' }).includes('审校专用纪律'));
    assert.ok(!rulesSectionText(ws, { role: 'worker' }).includes('审校专用纪律'));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('② tags 过滤：只留交集命中的规则 + 无 tags 的 always-on 核心规则', async () => {
  const ws = tmpWs();
  try {
    await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '核心纪律', tags: [] });
    await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '闸门纪律', tags: ['gate', 'lesson'] });
    await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '文档纪律', tags: ['docs'] });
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
    await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '核心纪律', tags: [] });
    await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '闸门纪律', tags: ['gate'] });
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

test('④ @gate: 规则层不再承载已落闸声明：人工写入拒收并保留线索', async () => {
  const ws = tmpWs();
  try {
    assert.equal(gateIdOf('经验 @gate:doc-line-ref-basis'), 'doc-line-ref-basis');
    assert.equal(gateIdOf('经验 @nongate:判不了'), '', '@nongate 不该被认成 gate');
    assert.equal(gateIdOf('经验 @gate:<判据id>'), '', '占位符不该派生出判据');

    const text = '文档坐标按合并后的树取 @gate:doc-line-ref-basis';
    const added = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text, tags: ['gate'] });
    assert.equal(added.ok, false);
    assert.equal(added.error, 'RULE_GATE_REFUSED');
    assert.equal(added.gateId, 'doc-line-ref-basis');
    assert.match(added.message, /待升格线索/);
    assert.equal(loadRules(ws).rules.length, 0, '拒写后台账一条都不多');
    assert.equal(rulesReceipt(ws).total, 0);
    // 反证：线索只留在 message 里，调用方一丢就没了；原文本必须落盘待升格。
    assert.equal(added.clue?.gateId, 'doc-line-ref-basis');
    const clues = JSON.parse(readFileSync(gateCluesPath(ws), 'utf8')).clues;
    assert.equal(clues.length, 1);
    assert.equal(clues[0].text, text, '原文本必须存进 gate-clues.json');
    assert.equal(clues[0].gateId, 'doc-line-ref-basis');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑤ 无 @gate 的手工规则行为不变：scope/tags 照旧', async () => {
  const ws = tmpWs();
  try {
    const r = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '纯手工纪律', scope: 'reviewer', tags: ['gate'] });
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
  // #284：folder 是写域 glob，当 tag 前要剥掉尾斜杠/**，否则永远命中不了 [docs] 规则。
  assert.deepEqual(tags, ['worker', 'gate', 'test', 'lib', 'docs']);
  assert.deepEqual(issueTagsOf('reviewer', null), ['reviewer']);
});

test('⑦ #324 写入期拒绝 @gate 冒充机器闸：任何 id 都拒写，台账不变', async () => {
  const ws = tmpWs();
  try {
    const typo = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '文档坐标 @gate:doc-line-ref-bass' });
    assert.equal(typo.ok, false, '拼错的 id 必须拒写');
    assert.equal(typo.error, 'RULE_GATE_REFUSED');
    assert.equal(typo.gateId, 'doc-line-ref-bass', '回执带回传的 id');
    assert.ok(typo.message.includes('doc-line-ref-bass'));
    const casing = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '写域纪律 @gate:OUTSIDE-WRITE-SCOPE' });
    assert.equal(casing.error, 'RULE_GATE_REFUSED', '任何 @gate 文本都按规则层拒收');
    assert.equal(loadRules(ws).rules.length, 0, '拒写后台账一条都不多');
    assert.equal(rulesReceipt(ws).total, 0);
    const ok = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '文档坐标 @gate:doc-line-ref-basis' });
    assert.equal(ok.ok, false, '真 id 也不能写进规则层');
    assert.equal(ok.error, 'RULE_GATE_REFUSED');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑧ #324 legacy 通道（去重命中的老条目）同样拒 @gate，且不改老条目', async () => {
  const ws = tmpWs();
  try {
    // 手改 rules.json 留下的老形态：文本里带着拼错的 @gate，scope 还是 all。
    writeFileSync(rulesPath(ws), JSON.stringify({
      version: 1,
      rules: [{ id: 'r-legacy', text: '老规则 @gate:doc-line-ref-bass', scope: { kind: 'all' }, tags: [], createdAt: '2026-01-01T00:00:00.000Z' }],
      updatedAt: '',
    }));
    // 反证：改回「只在新加分支校验」的旧实现，去重分支会把它刷成 gate + 未知 constraint。
    const res = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '老规则 @gate:doc-line-ref-bass', tags: ['docs'] });
    assert.equal(res.error, 'RULE_GATE_REFUSED');
    const old = loadRules(ws).rules[0];
    assert.equal(old.scope.kind, 'all');
    assert.equal(old.constraint, undefined);
    assert.deepEqual(old.tags, [], '拒写时不顺手改 tags/scope');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑨ #324 预算闸不静默滚档：超限拒写，候选与建议删项随回执返回', async () => {
  const ws = tmpWs();
  try {
    // 近重复阈值 0.4：每条自动规则给不同词集，避免被写入路径按设计收敛成一条。
    const autoText = (n) => {
      const seed = Number.isFinite(Number(n)) ? Number(n) : [...String(n)].reduce((h, c) => h + c.codePointAt(0), 0);
      const chars = Array.from({ length: 120 }, (_, k) => String.fromCodePoint(0x4e00 + (((seed + 1) * 997 + k * 17) % 20000))).join('');
      return `教训 ${n} ${chars}`;
    };
    for (let i = 0; i < AUTO_RULES_MAX; i++) {
      assert.equal((await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: autoText(i), source: `lesson:${i}` })).ok, true);
    }
    const added = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: autoText('溢出'), source: 'lesson:999' });
    assert.equal(added.ok, false);
    assert.equal(added.error, 'RULES_BUDGET_EXCEEDED');
    assert.ok(added.budget.candidates.length >= 1, '回执列出候选删除项');
    assert.ok(added.budget.suggest, '回执带建议删哪条');
    assert.match(added.message, /未做自动归档/);
    const doc = loadRules(ws);
    assert.equal(doc.rules.filter(isAutoRule).length, AUTO_RULES_MAX, 'auto 子集仍按原上限');
    assert.ok(doc.rules.some((r) => r.text === autoText(0)), '没有静默滚掉最老的 auto');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑩ #324 MAX_RULES 满额拒写：候选列出可删规则，不静默挤掉旧规则', async () => {
  const ws = tmpWs();
  try {
    for (let i = 0; i < MAX_RULES; i++) await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: `手工 ${i}` });
    const added = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '手工 50' });
    assert.equal(added.ok, false);
    assert.equal(added.error, 'RULES_BUDGET_EXCEEDED');
    assert.ok(added.budget.candidates.length >= 1, '回执列出候选删除项');
    const doc = loadRules(ws);
    assert.equal(doc.rules.length, MAX_RULES, '满额后一条不多一条不少');
    assert.ok(doc.rules.some((r) => r.text === '手工 0'), '最老的手工规则没有被挤掉');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑪ #284 folders 当 tag 归一：docs/ 与 lib/** 分别命中 [docs] / [lib] 规则', async () => {
  const ws = tmpWs();
  try {
    const tags = issueTagsOf('worker', { folders: ['docs/', 'lib/**'] });
    assert.deepEqual(tags, ['worker', 'docs', 'lib']);
    await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '文档纪律', tags: ['docs'] });
    await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: 'lib 纪律', tags: ['lib'] });
    await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '合并纪律', tags: ['merge'] });
    const sec = rulesSectionText(ws, { role: 'worker', tags });
    // 反证：改回「folders 只小写不归一」的旧实现，docs/ 与 lib/** 都命中不了，下面两条必红。
    assert.ok(sec.includes('文档纪律') && sec.includes('lib 纪律'));
    assert.ok(!sec.includes('合并纪律'));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑫ #324 规则层不再派生 constraint：自定义 id 的 @gate 同样拒收，判据引擎不出现 rule 来源', async () => {
  const ws = tmpWs();
  try {
    // 项目层判据：docs/constraints.md 表格里的自定义 id（不在 DEF_BY_ID 的内置集里）。
    mkdirSync(join(ws, 'docs'), { recursive: true });
    writeFileSync(join(ws, 'docs', 'constraints.md'), [
      '| id | level | when | check | action |',
      '| --- | --- | --- | --- | --- |',
      '| project-no-console | WARN | console.log | 禁调试输出 | 打回 |',
      '',
    ].join('\n'));
    // 规则层判据：老台账里带 constraint 的自定义 id，loadConstraints 加载成 source=rule/regex=true。
    writeFileSync(rulesPath(ws), JSON.stringify({
      version: 1,
      rules: [{
        id: 'r-custom', text: '自定义 TODO 判据', scope: { kind: 'all' }, tags: [],
        constraint: { id: 'custom-todo-check', level: 'WARN' }, createdAt: '2026-01-01T00:00:00.000Z',
      }],
      updatedAt: '',
    }));
    assert.ok(!DEF_BY_ID.has('project-no-console') && !DEF_BY_ID.has('custom-todo-check'), '前置：两条自定义 id 都不在 DEF_BY_ID（内置集）里');
    assert.ok(loadConstraints(ws).items.some((d) => d.id === 'project-no-console'), '前置：项目层判据仍从 docs/constraints.md 加载');
    assert.ok(!loadConstraints(ws).items.some((d) => d.source === 'rule'), '规则层不再派生 constraint');
    const fromProject = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '调试输出按判据收口 @gate:project-no-console' });
    assert.equal(fromProject.ok, false, '任何 @gate 文本都不能进规则层');
    assert.equal(fromProject.error, 'RULE_GATE_REFUSED');
    const fromRule = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: 'TODO 判据收口 @gate:custom-todo-check' });
    assert.equal(fromRule.ok, false);
    assert.equal(fromRule.error, 'RULE_GATE_REFUSED');
    const typo = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '不存在的 id @gate:project-no-consol' });
    assert.equal(typo.error, 'RULE_GATE_REFUSED');
    assert.equal(loadRules(ws).rules.length, 1, '只有原文件里那条老规则');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
