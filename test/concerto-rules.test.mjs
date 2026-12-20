// #279：@gate: 落成机器判据（退出提示词注入）+ 按 issue/role 标签收窄注入。
// 每条断言都选「改回旧写法就红」的量：旧实现没有 constraint 派生、也没有 tags 过滤。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addRule, loadRules, listRules, rulesSectionText, rulesReceipt, ruleAppliesTo, gateIdOf,
  isAutoRule, rulesPath, AUTO_RULES_MAX, MAX_RULES,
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
  // #284：folder 是写域 glob，当 tag 前要剥掉尾斜杠/**，否则永远命中不了 [docs] 规则。
  assert.deepEqual(tags, ['worker', 'gate', 'test', 'lib', 'docs']);
  assert.deepEqual(issueTagsOf('reviewer', null), ['reviewer']);
});

test('⑦ #284 写入期校验 @gate id：拼错/大小写不符都拒写，台账不变，回执带候选', async () => {
  const ws = tmpWs();
  try {
    const typo = await addRule(ws, { text: '文档坐标 @gate:doc-line-ref-bass' });
    // 反证：改回「不查 DEF_BY_ID 只派生 scope=gate」的旧实现，ok 会是 true、台账会多一条。
    assert.equal(typo.ok, false, '拼错的 id 必须拒写');
    assert.equal(typo.error, 'UNKNOWN_GATE_ID');
    assert.equal(typo.gateId, 'doc-line-ref-bass', '回执带回传的 id');
    assert.ok(typo.candidates.includes('doc-line-ref-basis'), '回执给相近候选');
    assert.ok(typo.message.includes('doc-line-ref-bass'));
    const casing = await addRule(ws, { text: '写域纪律 @gate:OUTSIDE-WRITE-SCOPE' });
    assert.equal(casing.error, 'UNKNOWN_GATE_ID', '大小写不符同样按未知 id 拒');
    assert.ok(casing.candidates.includes('outside-write-scope'), '候选给出小写的真实 id');
    assert.equal(loadRules(ws).rules.length, 0, '拒写后台账一条都不多');
    assert.equal(rulesReceipt(ws).total, 0);
    const ok = await addRule(ws, { text: '文档坐标 @gate:doc-line-ref-basis' });
    assert.equal(ok.ok, true, '真 id 照常写入');
    assert.deepEqual(ok.rule.constraint, { id: 'doc-line-ref-basis', level: 'WARN' });
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑧ #284 legacy 通道（去重命中的老条目）同样拒未知 id，且不改老条目', async () => {
  const ws = tmpWs();
  try {
    // 手改 rules.json 留下的老形态：文本里带着拼错的 @gate，scope 还是 all。
    writeFileSync(rulesPath(ws), JSON.stringify({
      version: 1,
      rules: [{ id: 'r-legacy', text: '老规则 @gate:doc-line-ref-bass', scope: { kind: 'all' }, tags: [], createdAt: '2026-01-01T00:00:00.000Z' }],
      updatedAt: '',
    }));
    // 反证：改回「只在新加分支校验」的旧实现，去重分支会把它刷成 gate + 未知 constraint。
    const res = await addRule(ws, { text: '老规则 @gate:doc-line-ref-bass', tags: ['docs'] });
    assert.equal(res.error, 'UNKNOWN_GATE_ID');
    const old = loadRules(ws).rules[0];
    assert.equal(old.scope.kind, 'all');
    assert.equal(old.constraint, undefined);
    assert.deepEqual(old.tags, [], '拒写时不顺手改 tags/scope');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑨ #284 滚档口径排除 gate：gate 永不被挤掉，auto 仍按原上限滚', async () => {
  const ws = tmpWs();
  try {
    // 近重复阈值 0.4：每条自动规则给不同词集，避免被写入路径按设计收敛成一条。
    const autoText = (n) => {
      const seed = Number.isFinite(Number(n)) ? Number(n) : [...String(n)].reduce((h, c) => h + c.codePointAt(0), 0);
      const chars = Array.from({ length: 6 }, (_, k) => String.fromCodePoint(0x4e00 + (((seed + 1) * 997 + k * 17) % 20000))).join('');
      return `教训 ${n} ${chars}`;
    };
    for (let i = 0; i < AUTO_RULES_MAX; i++) {
      assert.equal((await addRule(ws, { text: autoText(i), source: `lesson:${i}` })).ok, true);
    }
    for (let i = 0; i < 6; i++) {
      assert.equal((await addRule(ws, { text: `判据规则 ${i} @gate:doc-line-ref-basis` })).ok, true);
    }
    // 反证：改回「autos/rest 都数 doc.rules 全量」的旧实现，这里会挤掉 gate 或让 auto 少滚。
    const added = await addRule(ws, { text: autoText('溢出'), source: 'lesson:999' });
    assert.equal(added.rotated, 1, 'AUTO_RULES_MAX 仍触发滚档');
    const doc = loadRules(ws);
    assert.equal(doc.rules.filter((r) => r.scope.kind === 'gate').length, 6, '6 条 gate 一条不少');
    assert.equal(doc.rules.filter(isAutoRule).length, AUTO_RULES_MAX, 'auto 子集仍按原上限');
    assert.ok(!doc.rules.some((r) => r.text === autoText(0)), '滚掉的是最老的 auto');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑩ #284 MAX_RULES 只数可注入规则：50 手工 + gate 不互相挤', async () => {
  const ws = tmpWs();
  try {
    for (let i = 0; i < MAX_RULES; i++) await addRule(ws, { text: `手工 ${i}` });
    for (let i = 0; i < 10; i++) await addRule(ws, { text: `判据 ${i} @gate:doc-line-ref-basis` });
    // 反证：改回「rest.length 数全量」的旧实现，这次会滚掉 11 条（含 gate）。
    const added = await addRule(ws, { text: '手工 50' });
    assert.equal(added.rotated, 1);
    const doc = loadRules(ws);
    assert.equal(doc.rules.filter((r) => r.scope.kind === 'gate').length, 10, 'gate 一条不被挤掉');
    assert.equal(doc.rules.filter((r) => r.scope.kind !== 'gate').length, MAX_RULES);
    assert.ok(!doc.rules.some((r) => r.text === '手工 0'), '滚掉的是最老的手工规则');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑪ #284 folders 当 tag 归一：docs/ 与 lib/** 分别命中 [docs] / [lib] 规则', async () => {
  const ws = tmpWs();
  try {
    const tags = issueTagsOf('worker', { folders: ['docs/', 'lib/**'] });
    assert.deepEqual(tags, ['worker', 'docs', 'lib']);
    await addRule(ws, { text: '文档纪律', tags: ['docs'] });
    await addRule(ws, { text: 'lib 纪律', tags: ['lib'] });
    await addRule(ws, { text: '合并纪律', tags: ['merge'] });
    const sec = rulesSectionText(ws, { role: 'worker', tags });
    // 反证：改回「folders 只小写不归一」的旧实现，docs/ 与 lib/** 都命中不了，下面两条必红。
    assert.ok(sec.includes('文档纪律') && sec.includes('lib 纪律'));
    assert.ok(!sec.includes('合并纪律'));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('⑫ #284 校验集合 = 三层合并 id：项目层/规则层自定义 @gate id 不再被误拒', async () => {
  const ws = tmpWs();
  try {
    // 项目层判据：docs/constraints.md 表格里的自定义 id（不在 DEF_BY_ID 的 40 条内置里）。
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
    const ids = new Set(loadConstraints(ws).items.map((d) => String(d.id)));
    assert.ok(!DEF_BY_ID.has('project-no-console') && !DEF_BY_ID.has('custom-todo-check'), '前置：两条自定义 id 都不在内置 40 条里');
    assert.ok(ids.has('project-no-console') && ids.has('custom-todo-check'), '前置：三层合并集合含两条自定义 id');
    // 反证：改回只查 DEF_BY_ID 的旧实现，下面两次 addRule 都会返回 UNKNOWN_GATE_ID。
    const fromProject = await addRule(ws, { text: '调试输出按判据收口 @gate:project-no-console' });
    assert.equal(fromProject.ok, true, '项目层判据 id 必须放行');
    assert.deepEqual(fromProject.rule.constraint, { id: 'project-no-console', level: 'WARN' });
    const fromRule = await addRule(ws, { text: 'TODO 判据收口 @gate:custom-todo-check' });
    assert.equal(fromRule.ok, true, '规则层派生判据 id 必须放行');
    assert.equal(fromRule.rule.scope.kind, 'gate');
    assert.equal(loadConstraints(ws).items.find((d) => d.id === 'custom-todo-check').regex, true, '自定义 id 仍是真机器判据');
    // 未知 id 仍拒；knownIds 与候选都来自合并集合，不是固定的 40 条内置。
    const typo = await addRule(ws, { text: '不存在的 id @gate:project-no-consol' });
    assert.equal(typo.error, 'UNKNOWN_GATE_ID');
    assert.equal(typo.knownIds, ids.size, 'knownIds 报的是合并后条数');
    assert.ok(typo.candidates.includes('project-no-console'), '相近候选也来自合并后的 id 集合');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
