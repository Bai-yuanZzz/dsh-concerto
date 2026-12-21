/**
 * 出厂内置规则（#95）：首启只补缺不覆盖、删过的不复活、开关生效、打包清单含 assets。
 * 直接打真实的 lib 模块 + 临时工作区，不 mock 文件系统。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ensureFactoryRules, FACTORY_FILE, loadFactoryRules } from '../lib/concerto-factory-rules.js';
import { addRule, listRules, loadRules, MAX_TEXT, removeRule, rulesPath, rulesSectionText } from '../lib/concerto-rules.js';

const mkws = () => mkdtempSync(join(tmpdir(), 'cs-factory-rules-'));

test('出厂文件随包：assets/default-rules.json 存在、可解析、条目合规', () => {
  assert.ok(existsSync(FACTORY_FILE), 'assets/default-rules.json 必须存在');
  const rules = loadFactoryRules();
  assert.ok(rules.length >= 3, '至少三条出厂规则');
  for (const r of rules) {
    assert.ok(r.text.length <= MAX_TEXT, `出厂规则超 ${MAX_TEXT} 字：${r.text.slice(0, 20)}…`);
    assert.equal(r.scope.kind, 'all');
  }
  const keys = rules.map((r) => r.text.replace(/\s+/g, ''));
  assert.equal(new Set(keys).size, keys.length, '出厂规则不许有重复文本');
  // id 是身份契约：每条必有、全文件唯一
  for (const r of rules) assert.equal(typeof r.id, 'string');
  assert.ok(rules.every((r) => r.id.trim()), '每条出厂规则必须有非空 id');
  const ids = rules.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, '出厂规则 id 必须唯一');

  // 三条必收：堵机制不堵症状 / 路径先 resolve+normalize / 证据日志入参压平
  const all = rules.map((r) => r.text).join('\n');
  assert.match(all, /机制/);
  assert.match(all, /resolve/);
  assert.match(all, /压平/);
});

test('打包清单含 assets（tarball 里必须有默认规则）', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.files.includes('assets'), 'package.json files 必须含 assets');
});

test('空 rules.json → 补入全部出厂条目，source=factory，且不会当自动规则被裁', async () => {
  const ws = mkws();
  try {
    const factory = loadFactoryRules();
    const res = (await ensureFactoryRules(ws));
    assert.equal(res.added, factory.length);
    const doc = loadRules(ws);
    assert.equal(doc.rules.length, factory.length);
    assert.ok(doc.rules.every((r) => r.source === 'factory'));
    // 出厂规则不是 `lesson:` 自动规则：注入块里一条都不会因预算被裁掉
    const text = rulesSectionText(ws);
    for (const r of factory) assert.ok(text.includes(r.text), `注入块缺出厂规则：${r.text.slice(0, 12)}…`);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('只补缺：已有的同文本规则不重复、原有 tags/scope/顺序不被改', async () => {
  const ws = mkws();
  try {
    const factory = loadFactoryRules();
    const userText = factory[0].text;
    const add = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: userText, scope: 'reviewer', tags: ['我的'], createdBy: 'me', source: 'chat' }));
    assert.equal(add.ok, true);
    const before = loadRules(ws);
    assert.equal(before.rules.length, 1);

    const res = (await ensureFactoryRules(ws));
    assert.equal(res.existed >= 1, true);
    assert.equal(res.added, factory.length - 1);
    const after = loadRules(ws);
    const mine = after.rules[0];
    assert.equal(mine.text, userText);
    assert.equal(mine.createdBy, 'me');
    assert.deepEqual(mine.tags, ['我的']);
    assert.deepEqual(mine.scope, { kind: 'roles', roles: ['reviewer'] });
    // 已有条目仍在最前，出厂补在后面
    assert.equal(after.rules.length, factory.length);

    // 再跑一次幂等
    const again = (await ensureFactoryRules(ws));
    assert.equal(again.added, 0);
    assert.equal(loadRules(ws).rules.length, factory.length);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('删过的出厂规则不复活：removeRule 记 disabledFactoryRules，重启迁移跳过', async () => {
  const ws = mkws();
  try {
    (await ensureFactoryRules(ws));
    const factory = loadFactoryRules();
    const victim = factory[0].text;
    const del = (await removeRule(ws, victim));
    assert.equal(del.ok, true);
    const doc = loadRules(ws);
    assert.equal(doc.rules.some((r) => r.text === victim), false);
    assert.equal(Array.isArray(doc.disabledFactoryRules) && doc.disabledFactoryRules.length, 1, '删出厂规则要留禁用记录');
    assert.equal(doc.disabledFactoryRules[0], factory[0].id, '禁用记录必须是不可变 id，不是文本');

    const res = (await ensureFactoryRules(ws));
    assert.equal(res.added, 0);
    assert.equal(res.disabled >= 1, true);
    assert.equal(loadRules(ws).rules.some((r) => r.text === victim), false, '删过的出厂规则不许复活');

    // 用户自己写一条同文本规则后，再迁移也不该被当缺项
    (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: factory[1].text, source: 'chat' }));
    assert.equal((await ensureFactoryRules(ws)).added, 0);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('旧数据兼容：disabledFactoryRules 里是归一化文本时，ensure 仍按文本跳过', async () => {
  const ws = mkws();
  try {
    (await ensureFactoryRules(ws));
    const factory = loadFactoryRules();
    const victim = factory[2];
    // 模拟 #95 时代留下的禁用名单（文本键），并手删这条规则
    const path = rulesPath(ws);
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    doc.rules = doc.rules.filter((r) => r.factoryId !== victim.id);
    doc.disabledFactoryRules = [victim.text.replace(/\s+/g, '').toLowerCase()];
    writeFileSync(path, JSON.stringify(doc), 'utf8');

    const res = (await ensureFactoryRules(ws));
    assert.equal(res.added, 0, '旧文本形态的禁用键必须继续生效');
    assert.ok(res.disabled >= 1);
    assert.equal(loadRules(ws).rules.some((r) => r.factoryId === victim.id), false);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('改写出厂规则文本（同 factoryId）→ 再 ensure 不重复补一条', async () => {
  const ws = mkws();
  try {
    const factory = loadFactoryRules();
    (await ensureFactoryRules(ws));
    const target = factory[3];
    const path = rulesPath(ws);
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    const mine = doc.rules.find((r) => r.factoryId === target.id);
    mine.text = '我自己改写的说法（同一条出厂规则）';
    writeFileSync(path, JSON.stringify(doc), 'utf8');

    const res = (await ensureFactoryRules(ws));
    assert.equal(res.added, 0, '改写文本不改身份，不该被当成缺项补回');
    const after = loadRules(ws);
    assert.equal(after.rules.length, factory.length, '条目数不变');
    assert.equal(after.rules.filter((r) => r.factoryId === target.id).length, 1, '同 factoryId 只有一条');
    assert.ok(after.rules.some((r) => r.text === '我自己改写的说法（同一条出厂规则）'), '用户的改写被保留');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('删一条 → 用户回写整表（addRule）→ 禁用记录仍在且不复活', async () => {
  const ws = mkws();
  try {
    const factory = loadFactoryRules();
    (await ensureFactoryRules(ws));
    const victim = factory[4];
    const ruleId = loadRules(ws).rules.find((r) => r.factoryId === victim.id).id;
    assert.equal((await removeRule(ws, ruleId)).ok, true);
    // addRule 走整表读-改-写；若 loadRules 丢了 disabledFactoryRules，这里就是丢失点
    assert.equal((await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '用户自己的一条规则', source: 'chat' })).ok, true);
    const doc = loadRules(ws);
    assert.deepEqual(doc.disabledFactoryRules, [victim.id], '回写后禁用记录不能丢');

    assert.equal((await ensureFactoryRules(ws)).added, 0);
    assert.equal(loadRules(ws).rules.some((r) => r.factoryId === victim.id), false, '删过的出厂规则不许复活');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('disableFactoryRules=true → 一条不加，用户文件不被创建', async () => {
  const ws = mkws();
  try {
    const res = (await ensureFactoryRules(ws, { disabled: true }));
    assert.equal(res.added, 0);
    assert.equal(existsSync(rulesPath(ws)), false);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('升级路径：出厂文件新增条目时，已装用户下次启动只补新增的', async () => {
  const ws = mkws();
  const file = join(ws, 'factory-next.json');
  try {
    const factory = loadFactoryRules();
    (await ensureFactoryRules(ws, { file: FACTORY_FILE }));
    // 模拟新版出厂文件：多一条规则（带新 id）；再塞一条缺 id 的坏条目，必须被跳过而不是炸
    const next = { version: 1, rules: [...factory, { id: 'brand-new-rule', text: '新增的出厂纪律', tags: [], scope: 'all' }, { text: '缺 id 的坏条目' }] };
    writeFileSync(file, JSON.stringify(next), 'utf8');
    const res = (await ensureFactoryRules(ws, { file }));
    assert.equal(res.added, 1);
    assert.equal(res.existed, factory.length);
    assert.ok(listRules(ws).rules.some((r) => r.text === '新增的出厂纪律'));
    assert.equal(listRules(ws).rules.some((r) => r.text === '缺 id 的坏条目'), false, '缺 id 的出厂条目必须跳过');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
