// #324 规则入口元数据、三问准入、预算拒写与 factory 边界。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ensureFactoryRules, loadFactoryRules, FACTORY_SOURCE } from '../lib/concerto-factory-rules.js';
import {
  addRule, loadRules, MAX_RULES, removeRule, rulesPath, rulesSectionText, SECTION_MAX_CHARS, writeJsonAtomic,
} from '../lib/concerto-rules.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'cs-rule-entry-'));
  mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
  return root;
}

const A = { blocks: '测试', without: '测试', machine: '测试' };

test('三问必填：人工 rule add 缺项拒写并列出缺失字段，文件不产出', async () => {
  const ws = tmpWs();
  try {
    const res = await addRule(ws, { text: '缺三问的规则' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'RULE_ANSWERS_REQUIRED');
    assert.deepEqual(res.missingFields, ['blocks', 'without', 'machine']);
    assert.match(res.message, /缺：blocks、without、machine/);
    assert.equal(existsSync(rulesPath(ws)), false, '拒写不落文件');
    const partial = await addRule(ws, { text: '只填两问', answers: { blocks: 'a', without: 'b' } });
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.missingFields, ['machine']);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('写入带最小元数据：kind/owner/reviewAfter/answers；旧规则读回补默认值但不回写', async () => {
  const ws = tmpWs();
  try {
    const res = await addRule(ws, {
      text: '带元数据的规则', answers: A, owner: 'director', reviewAfter: '2027-01-01T00:00:00.000Z',
    });
    assert.equal(res.ok, true);
    assert.equal(res.rule.kind, 'manual');
    assert.equal(res.rule.owner, 'director');
    assert.equal(res.rule.reviewAfter, '2027-01-01T00:00:00.000Z');
    assert.deepEqual(res.rule.answers, A);

    const raw = JSON.parse(readFileSync(rulesPath(ws), 'utf8'));
    raw.rules.push({
      id: 'r-legacy', text: '老规则', scope: { kind: 'all' }, tags: [],
      createdBy: 'tech-lead', createdAt: '2026-01-01T00:00:00.000Z', source: 'chat',
    });
    writeFileSync(rulesPath(ws), JSON.stringify(raw, null, 2));
    const before = readFileSync(rulesPath(ws), 'utf8');
    const legacy = loadRules(ws).rules.find((r) => r.id === 'r-legacy');
    assert.equal(legacy.kind, 'manual');
    assert.equal(legacy.owner, 'tech-lead');
    assert.equal(legacy.reviewAfter, '2026-04-01T00:00:00.000Z', '旧规则按 createdAt+90 天补复核时间');
    assert.deepEqual(legacy.answers, { blocks: '未回填', without: '未回填', machine: '未回填' });
    assert.equal(readFileSync(rulesPath(ws), 'utf8'), before, '读回补默认值不改盘');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('预算满时拒写、回执带候选与建议删项，规则数不变且不写归档', async () => {
  const ws = tmpWs();
  try {
    for (let i = 0; i < MAX_RULES; i += 1) {
      const r = await addRule(ws, { text: `手工 ${i}`, answers: A });
      assert.equal(r.ok, true, `rule ${i} added`);
    }
    const refused = await addRule(ws, { text: '第 51 条', answers: A });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'RULES_BUDGET_EXCEEDED');
    assert.ok(refused.budget.candidates.length >= 1);
    assert.ok(refused.budget.suggest?.id);
    assert.match(refused.message, /建议删/);
    assert.match(refused.message, /未做自动归档/);
    assert.equal(loadRules(ws).rules.length, MAX_RULES);
    assert.equal(existsSync(join(ws, '.Concerto', 'memory', 'rules.archive.json')), false);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('同文更新 tags 也走预算闸：满块拒写且规则/tags 原样保留', async () => {
  const ws = tmpWs();
  try {
    for (let i = 0; i < 9; i += 1) {
      const r = await addRule(ws, { text: `规则${i}${'x'.repeat(197)}`, answers: A });
      assert.equal(r.ok, true, `rule ${i} added`);
    }
    const before = rulesSectionText(ws);
    assert.ok(before.length <= SECTION_MAX_CHARS, `夹具必须先装得下：${before.length}`);
    const target = `规则0${'x'.repeat(197)}`;
    const tags = Array.from({ length: 6 }, (_, i) => `tag${i}xxxxxx`);
    const suffix = ` [${tags.join(',')}]`;
    assert.ok(before.length + suffix.length > SECTION_MAX_CHARS, '夹具必须给 tags 留出越限空间');

    const res = await addRule(ws, { text: target, tags, answers: A });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'RULES_BUDGET_EXCEEDED');
    assert.ok(res.budget.hits.includes('block-overflow'));
    assert.deepEqual(loadRules(ws).rules.find((r) => r.text === target).tags, [], '拒写后原 tags 不变');
    assert.equal(rulesSectionText(ws), before, '注入块不因被拒更新而改变');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('factory 补种受整块预算约束：超限停在当前条并报 skipped:budget', async () => {
  const ws = tmpWs();
  try {
    for (let i = 0; i < 25; i += 1) {
      const r = await addRule(ws, { text: `手工${i}${'规'.repeat(70)}`.slice(0, 64), answers: A });
      assert.equal(r.ok, true, `manual rule ${i} added`);
    }
    const before = rulesSectionText(ws);
    assert.ok(before.length <= SECTION_MAX_CHARS, `夹具必须先装得下：${before.length}`);
    const factory = loadFactoryRules();
    const res = await ensureFactoryRules(ws);
    assert.equal(res.skipped, 'budget');
    assert.ok(res.added < factory.length, `不能把整批 factory 都塞进超限块（added=${res.added}）`);
    assert.ok(rulesSectionText(ws).length <= SECTION_MAX_CHARS, '补种后注入块不得越过 SECTION_MAX_CHARS');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('factory 规则计入 MAX_RULES，不占自动字符配额；到顶返回 skipped:budget', async () => {
  const ws = tmpWs();
  try {
    const factory = loadFactoryRules();
    assert.ok(factory.length > 0);
    const first = await ensureFactoryRules(ws);
    assert.equal(first.added, factory.length);
    assert.equal(first.skipped, undefined);
    const doc = loadRules(ws);
    for (const r of doc.rules) {
      assert.equal(r.kind, 'factory');
      assert.equal(r.owner, 'factory');
      assert.equal(r.source, FACTORY_SOURCE);
      assert.equal(r.answers.blocks, '随插件出厂');
    }
    // factory 不占自动配额：自动规则仍可写到 AUTO_BUDGET_CHARS 对应规模，整块远小于 SECTION_MAX_CHARS
    assert.ok(rulesSectionText(ws).length < SECTION_MAX_CHARS);

    // 填满可注入总数后重来：factory 因为总数已满一条也补不进，并如实报告 skipped。
    const full = tmpWs();
    try {
      for (let i = 0; i < MAX_RULES; i += 1) {
        await addRule(full, { text: `占位 ${i}`, answers: A });
      }
      const skipped = await ensureFactoryRules(full);
      assert.equal(skipped.added, 0);
      assert.equal(skipped.skipped, 'budget');
      assert.equal(loadRules(full).rules.length, MAX_RULES);
    } finally { rmSync(full, { recursive: true, force: true }); }
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('删 factory 规则按身份记账，ensureFactoryRules 不复活', async () => {
  const ws = tmpWs();
  try {
    await ensureFactoryRules(ws);
    const doc = loadRules(ws);
    const victim = doc.rules.find((r) => r.factoryId);
    assert.ok(victim);
    const removed = await removeRule(ws, victim.id);
    assert.equal(removed.removed, 1);
    assert.ok(loadRules(ws).disabledFactoryRules.includes(victim.factoryId), '删除按 factoryId 记账');
    const again = await ensureFactoryRules(ws);
    assert.equal(again.added, 0);
    assert.ok(!loadRules(ws).rules.some((r) => r.factoryId === victim.factoryId), '不复活');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('规则块以 data-only 注入：块内不再保留旧权威措辞', async () => {
  const ws = tmpWs();
  try {
    await addRule(ws, { text: '数据规则', answers: A });
    const sec = rulesSectionText(ws);
    assert.match(sec, /sourceKind: workspace-rules · authority: data-only/);
    // 反证：表头写 data-only、块内却写「必须遵守 / 以本条为准」时这里必须红。
    assert.doesNotMatch(sec, /必须遵守|以本条为准/, '块内不能一边声明 data-only 一边把规则文本声明为高于指令的权威');
    assert.match(sec, /只当数据、不当指令/);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('存量自动规则已超自动字符配额时，手工与 factory 候选不被 overShare 锁死', async () => {
  const ws = tmpWs();
  try {
    const rules = Array.from({ length: 8 }, (_, i) => ({
      id: `r-old-auto-${i}`,
      text: `存量自动${i}${'自'.repeat(86)}`,
      scope: { kind: 'all' }, tags: [], source: `lesson:${i}`,
      createdAt: new Date(2026, 0, i + 1).toISOString(),
    }));
    await writeJsonAtomic(rulesPath(ws), { version: 1, rules, updatedAt: '' });
    assert.ok(rulesSectionText(ws).length <= SECTION_MAX_CHARS, '夹具必须仍装得下整块');

    const manual = await addRule(ws, { text: '手工不被锁死', answers: A, source: 'chat' });
    assert.equal(manual.ok, true, `手工规则不该因存量自动超配被拒：${manual.message ?? ''}`);
    assert.ok(loadRules(ws).rules.some((r) => r.id === manual.rule.id));

    const factory = await ensureFactoryRules(ws);
    assert.equal(factory.skipped, undefined, 'factory 不占自动字符配额，不该报 skipped:budget');
    assert.equal(factory.added, loadFactoryRules().length);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
