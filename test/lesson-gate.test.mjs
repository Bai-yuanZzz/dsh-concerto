// #72 教训必须声明归宿：@gate 指向真实判据、@nongate 自动落规则（带额度）、无归宿只计数。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addKnowledge, auditKnowledge, KNOWLEDGE_FILE } from '../lib/concerto-knowledge.js';
import { addRule, loadRules, listRules, isAutoRule, AUTO_RULES_MAX, MAX_TEXT, MAX_TAG, MAX_RULES, SECTION_MAX_CHARS, archivePath, rulesPath, rulesSectionText } from '../lib/concerto-rules.js';
import { harvestAndStore, harvest } from '../lib/concerto-experience.js';
import { createTools } from '../lib/tools.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'lesson-gate-'));
  mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
  return root;
}

const EXPERIENCE_LINE = (body) => `- [经验] ${body}`;

// 近重复阈值 0.4：多条自动规则的 fixture 必须词集互异，否则写入路径会按设计收敛成一条。
const AUTO_RULE_TEXT = (n, len = null) => {
  const seed = Number.isFinite(Number(n)) ? Number(n) : [...String(n)].reduce((h, c) => h + c.codePointAt(0), 0);
  const head = `自动 ${n} `;
  const chars = Array.from({ length: (len ?? 12) + 8 }, (_, k) => (
    String.fromCodePoint(0x4e00 + (((seed + 1) * 997 + k * 17) % 20000))
  )).join('');
  return len ? `${head}${chars}`.slice(0, len) : head + chars.slice(0, 12);
};

test('harvest 解析 @gate / @nongate（与 #tag 先后不定），gate/nongate 互斥 gate 优先', () => {
  const a = harvest(EXPERIENCE_LINE('解冲突先 --abort 再重试 #git @gate:merge-conflict'));
  assert.equal(a.items.length, 1);
  assert.equal(a.items[0].gate, 'merge-conflict');
  assert.equal(a.items[0].nongate, undefined);
  assert.equal(a.items[0].rule, '解冲突先 --abort 再重试');
  assert.deepEqual(a.items[0].tags, ['git']);

  const b = harvest(EXPERIENCE_LINE('审校口味没法机器判 @nongate:依赖主观判断 #review'));
  assert.equal(b.items[0].nongate, '依赖主观判断');
  assert.equal(b.items[0].gate, undefined);
  assert.deepEqual(b.items[0].tags, ['review']);

  const c = harvest(EXPERIENCE_LINE('两头都写 @gate:merge-conflict @nongate:假的'));
  assert.equal(c.items[0].gate, 'merge-conflict');
  assert.equal(c.items[0].nongate, undefined);

  // 无后缀：不携带归宿字段
  const d = harvest(EXPERIENCE_LINE('老式一条 #x'));
  assert.equal(d.items[0].gate, undefined);
  assert.equal(d.items[0].nongate, undefined);
});

test('@gate 写进知识库并落盘：normalizeItem 白名单不丢字段（#42/#43 同类回归）', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '带闸的经验', repos: ['lib'], source: { issue: '72', role: 'worker' }, gate: 'secret-in-code' });
    const raw = JSON.parse(readFileSync(join(ws, KNOWLEDGE_FILE), 'utf8'));
    assert.equal(raw.items[0].gate, 'secret-in-code');
    // 再写一条 nongate 的，合并命中后归宿补挂（老条目没写时）
    await addKnowledge(ws, { rule: '带闸的经验', repos: ['lib'], source: { issue: '73', role: 'worker' }, nongate: '重复文本命中' });
    const after = JSON.parse(readFileSync(join(ws, KNOWLEDGE_FILE), 'utf8'));
    assert.equal(after.items.length, 1);
    assert.equal(after.items[0].gate, 'secret-in-code'); // gate 优先，不被 nongate 覆盖
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('auditKnowledge：合法 gate 通过；@gate:no-such-gate 进 invalidGate；无归宿只计数', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '好的', source: { issue: '1' }, gate: 'secret-in-code' });
    await addKnowledge(ws, { rule: '坏的', source: { issue: '1' }, gate: 'no-such-gate' });
    await addKnowledge(ws, { rule: '老的', source: { issue: '1' } });
    await addKnowledge(ws, { rule: '豁免的', source: { issue: '1' }, nongate: '主观' });
    const catalog = [{ id: 'secret-in-code', level: 'FAIL' }];
    const replay = (_root, gateId) => (gateId === 'secret-in-code'
      ? { status: 'red', red: true, catalog, positive: { checked: true, pass: true } }
      : { status: 'unverified', red: false, reason: 'NO_DEF', catalog });
    const audit = await auditKnowledge(ws, { replay });
    assert.equal(audit.invalidGate.length, 1);
    assert.equal(audit.invalidGate[0].gate, 'no-such-gate');
    assert.equal(audit.unclassified, 1);
    assert.equal(audit.total, 4);
    assert.ok(audit.gates.includes('secret-in-code'));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('@nongate 教训自动落成规则（source=lesson:<issue>）；合并命中不重复落', async () => {
  const ws = tmpWs();
  try {
    const r1 = await harvestAndStore(ws, { text: EXPERIENCE_LINE('主观经验甲 @nongate:机器判不了'), issue: '72', role: 'worker', repos: ['lib'], folders: ['lib'] });
    assert.equal(r1.added, 1);
    assert.equal(r1.rulesAdded, 1);
    const doc = loadRules(ws);
    const auto = doc.rules.filter(isAutoRule);
    assert.equal(auto.length, 1);
    assert.equal(auto[0].source, 'lesson:72');
    assert.equal(auto[0].createdBy, 'lesson');
    // 同文再次结算 → 知识库合并命中，不再加规则
    const r2 = await harvestAndStore(ws, { text: EXPERIENCE_LINE('主观经验甲 @nongate:机器判不了'), issue: '73', role: 'worker', repos: ['lib'], folders: ['lib'] });
    assert.equal(r2.merged, 1);
    assert.equal(r2.rulesAdded, 0);
    assert.equal(loadRules(ws).rules.filter(isAutoRule).length, 1);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('自动准入预算封顶：超出写入期拒写并给候选，不静默轮转、手工不动', async () => {
  const ws = tmpWs();
  try {
    for (let i = 0; i < AUTO_RULES_MAX; i++) {
      const r = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: AUTO_RULE_TEXT(i, 120), source: `lesson:9${i}` }));
      assert.ok(r.ok, `auto ${i} added`);
    }
    let doc = loadRules(ws);
    assert.equal(doc.rules.filter(isAutoRule).length, AUTO_RULES_MAX);
    // 再来一条自动的：超预算拒写，不再自动滚档，手工规则一条不少
    (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '手工锚点', source: 'chat' }));
    const r = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: AUTO_RULE_TEXT('最新', 120), source: 'lesson:99' }));
    assert.equal(r.ok, false);
    assert.equal(r.error, 'RULES_BUDGET_EXCEEDED');
    assert.ok(r.budget.candidates.length >= 1, '回执列出候选删除项');
    doc = loadRules(ws);
    assert.equal(doc.rules.filter(isAutoRule).length, AUTO_RULES_MAX);
    assert.ok(doc.rules.some((x) => x.text === AUTO_RULE_TEXT(0, 120)), 'oldest auto not rotated');
    assert.ok(doc.rules.some((x) => x.text === '手工锚点'), 'manual untouched');
    assert.equal(existsSync(archivePath(ws)), false, '没有静默归档');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('注入预算：自动规则超了在**写入期**就拒（#180），读取期不再裁任何一条', async () => {
  const ws = tmpWs();
  try {
    // 手工规则（人手写的，模拟真仓库已有的几条）：都顶到 MAX_TEXT，占住预算。
    const manualCount = 4;
    for (let i = 0; i < manualCount; i++) {
      const r = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: `手工${i}${'规'.repeat(MAX_TEXT)}`.slice(0, MAX_TEXT), source: 'chat' }));
      assert.ok(r.ok);
    }
    // 自动规则：每条 MAX_TEXT、tags 顶满，逐条加到被拒为止。
    // text 必须互不相同，否则会被 dedupeKey 合并成一条（踩过）。
    const accepted = [];
    let refusal = null;
    for (let i = 0; i < AUTO_RULES_MAX; i++) {
      const tags = Array.from({ length: 6 }, (_, k) => `t${i}${k}${'g'.repeat(MAX_TAG)}`.slice(0, MAX_TAG));
      const r = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: AUTO_RULE_TEXT(i, MAX_TEXT), source: `lesson:${i}`, tags }));
      if (!r.ok) { refusal = r; break; }
      assert.equal(r.rule.text.length, MAX_TEXT);
      assert.ok(r.rule.tags.every((t) => t.length <= MAX_TAG), 'tag 长度被 MAX_TAG 截断');
      accepted.push(r.rule);
    }
    assert.ok(refusal, '自动规则必须真的撞到预算上限，否则这条用例什么也没测');
    assert.equal(refusal.error, 'RULES_BUDGET_EXCEEDED', '预算满必须是写入期拒，不是先写再裁');

    // 1) 盘上只该有写入成功的那些：拒绝之后一条不多。
    const all = loadRules(ws).rules;
    assert.equal(all.length, manualCount + accepted.length);
    assert.equal(all.filter(isAutoRule).length, accepted.length);

    // 2) 写入成功的自动规则必须全都出现在注入块里（历史上它们会被读取期裁掉）。
    const section = rulesSectionText(ws);
    for (const r of accepted) assert.ok(section.includes(r.text), `自动规则「${r.text.slice(0, 6)}」写进去了却没注入`);
    // 3) 手工规则一条都不能丢（人手写的优先于机器写的）。
    for (let i = 0; i < manualCount; i++) assert.ok(section.includes(`手工${i}`), `手工规则 ${i} 被裁了`);
    // 4) 读取期不再自报「被裁」：写入期已经堵住了，再出现这句说明还有暗裁。
    assert.ok(!/另有 \d+ 条自动规则因每会话预算未注入/.test(section), '读取期仍在裁剪自动规则');
    // 5) 硬预算仍成立：数字从模块读，谁调大预算/上限这条就红。
    assert.ok(section.length < SECTION_MAX_CHARS, `注入 ${section.length} 字符 ≥ SECTION_MAX_CHARS=${SECTION_MAX_CHARS}`);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('注入预算：存量手工规则自己就超预算 → 读取期显式告警「手工规则不可自动裁剪」，一条都不裁', async () => {
  const ws = tmpWs();
  try {
    // 模拟存量/手改文件：直接写入超过 SECTION_MAX_CHARS 的手工规则（写入期闸拒新写，但读路径仍要自愈告警）。
    const rules = Array.from({ length: 12 }, (_, n) => ({
      id: `r-manual-${n}`,
      text: `手工${n}${'规'.repeat(MAX_TEXT)}`.slice(0, MAX_TEXT),
      scope: { kind: 'all' }, tags: [], kind: 'manual', owner: 'tech-lead',
      answers: { blocks: '测试', without: '测试', machine: '测试' },
      createdAt: new Date(2026, 0, n + 1).toISOString(), source: 'chat',
    }));
    writeFileSync(rulesPath(ws), JSON.stringify({ version: 1, rules, updatedAt: '' }));
    const before = loadRules(ws).rules.length;
    assert.ok(before > 0);
    const section = rulesSectionText(ws);
    // 超了：必须看得见，且指向人去删，而不是机器替他删纪律。
    assert.ok(section.length > SECTION_MAX_CHARS, '用例前提：手工规则自己就超预算');
    assert.match(section, /工作区规则共 \d+ 条，已超出每会话预算：手工规则不可自动裁剪，请运行 code_op rule remove 精简/);
    assert.ok(!section.includes('因每会话预算未注入'), '没有自动规则时不该出现自动侧说明行');
    // 一条都没少。
    assert.equal(loadRules(ws).rules.length, before);
    assert.equal(listRules(ws).rules.length, before);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('记忆根归一：仓库是工作区子目录时，知识条目与自动规则都落在工作区根（不是子仓）', async () => {
  // 场景：<ws>/.Concerto 存在，<ws>/sub 自己没有 .Concerto。
  // addKnowledge 内部会 resolveMemoryRootDir，addRule 不会 —— 采集入口不统一就会分叉：
  // 自动规则写进 <sub>/.Concerto，工作区根的注入路径永远读不到，@nongate 静默空转。
  const ws = tmpWs();
  try {
    const sub = join(ws, 'sub');
    mkdirSync(sub, { recursive: true });
    const r = await harvestAndStore(sub, {
      text: EXPERIENCE_LINE('子仓场景的主观经验 @nongate:机器判不了'),
      issue: '72',
      role: 'worker',
      repos: ['lib'],
      folders: ['lib'],
    });
    assert.equal(r.added, 1);
    assert.equal(r.rulesAdded, 1);

    // 1) 规则落在工作区根
    const ruleDoc = JSON.parse(readFileSync(join(ws, '.Concerto', 'memory', 'rules.json'), 'utf8'));
    assert.equal(ruleDoc.rules.filter(isAutoRule).length, 1);
    assert.equal(ruleDoc.rules[0].source, 'lesson:72');
    assert.equal(loadRules(ws).rules.filter(isAutoRule).length, 1);

    // 2) 子仓没被凭空造出 .Concerto
    assert.equal(existsSync(join(sub, '.Concerto')), false, '子仓不该长出 .Concerto');

    // 3) 知识条目也落在工作区根
    const kDoc = JSON.parse(readFileSync(join(ws, '.Concerto', 'memory', 'knowledge.json'), 'utf8'));
    assert.equal(kDoc.items.length, 1);
    assert.equal(kDoc.items[0].nongate, '机器判不了');
    assert.equal(existsSync(join(sub, '.Concerto', 'memory', 'knowledge.json')), false);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('旧存量条目首次收到 @nongate：合并命中也要落规则，否则有归宿却没规则、注入里看不见', async () => {
  const ws = tmpWs();
  try {
    // 无后缀时期入库的存量条目（现有 100+ 条都是这个形态）。
    await addKnowledge(ws, {
      rule: '新旧条目合并时归宿必须一起生效',
      repos: ['lib'],
      source: { issue: '70', role: 'worker' },
    });
    // 同一句带 @nongate 再走采集：文本一致 → addKnowledge 必然合并（merged=true）。
    // 不传 folders：tags 两边都为空才走「都空则跳过」分支；一边空一边有按无交集算，合并不上。
    const r = await harvestAndStore(ws, {
      text: EXPERIENCE_LINE('新旧条目合并时归宿必须一起生效 @nongate:机器判不了该不该合并'),
      issue: '72',
      role: 'worker',
      repos: ['lib'],
    });
    assert.equal(r.merged, 1, '用例前提：命中存量条目并合并');
    assert.equal(r.added, 0);
    assert.equal(r.rulesAdded, 1, '合并命中也必须落规则');

    const ruleDoc = JSON.parse(readFileSync(join(ws, '.Concerto', 'memory', 'rules.json'), 'utf8'));
    const auto = ruleDoc.rules.filter(isAutoRule);
    assert.equal(auto.length, 1);
    assert.equal(auto[0].source, 'lesson:72');
    assert.equal(auto[0].text, '新旧条目合并时归宿必须一起生效');
    // 归宿确实回填到了条目上（合并分支的补挂逻辑）。
    const kDoc = JSON.parse(readFileSync(join(ws, '.Concerto', 'memory', 'knowledge.json'), 'utf8'));
    assert.equal(kDoc.items.length, 1);
    assert.equal(kDoc.items[0].nongate, '机器判不了该不该合并');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('手工超预算告警里的「共 N 条」是工作区真实总数，不是 maxRules 截断后的条数', async () => {
  const ws = tmpWs();
  try {
    // 20 条存量手工规则，每条写满 MAX_TEXT（直接写盘模拟历史/手改文件）。
    const total = 20;
    const rules = Array.from({ length: total }, (_, i) => ({
      id: `r-manual-${i}`,
      text: `手工${i}${'规'.repeat(MAX_TEXT)}`.slice(0, MAX_TEXT),
      scope: { kind: 'all' }, tags: [], kind: 'manual', owner: 'tech-lead',
      answers: { blocks: '测试', without: '测试', machine: '测试' },
      createdAt: new Date(2026, 0, i + 1).toISOString(), source: 'chat',
    }));
    writeFileSync(rulesPath(ws), JSON.stringify({ version: 1, rules, updatedAt: '' }));
    assert.equal(loadRules(ws).rules.length, total);
    // 调用方只要 11 条：这 11 行自己就超预算 → 出告警，但「共 N 条」必须是 20 不是 11。
    const section = rulesSectionText(ws, { maxRules: 11 });
    assert.ok(section.length > SECTION_MAX_CHARS, '用例前提：截断后的 11 行自己就超预算');
    const m = section.match(/工作区规则共 (\d+) 条/);
    assert.ok(m, '缺少手工超预算告警');
    assert.equal(Number(m[1]), total, `告警说共 ${m[1]} 条，真实是 ${total} 条`);
    assert.notEqual(Number(m[1]), 11);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('过滤撞空也要出「归宿校验」：假 @gate 不能被「没有匹配条目」提前 return 藏起来', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '假闸经验', tags: ['real-tag'], repos: ['lib'], source: { issue: '1' }, gate: 'no-such-gate' });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    // 用不存在的 tag 过滤：条目撞空，但归宿校验必须照出。
    const out = await mem.execute({ action: 'knowledge', tags: ['no-match'] }, {});
    assert.match(out.report, /没有匹配的知识条目/);
    assert.match(out.report, /归宿校验/);
    assert.match(out.report, /no-such-gate/, '过滤撞空时假 @gate 被静默吞掉');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('maxRules 先挤掉的老规则也算进「另有 N 条」，不只在预算裁剪时才报', async () => {
  const ws = tmpWs();
  try {
    for (let i = 0; i < 6; i++) (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: AUTO_RULE_TEXT(i), source: `lesson:${i}` }));
    // addRule 自己会把超 AUTO_RULES_MAX 的最老自动规则滚档，所以按盘上真实条数算。
    const total = loadRules(ws).rules.length;
    assert.ok(total > 3, `用例前提：盘上规则多于 3 条（实际 ${total}）`);
    const section = rulesSectionText(ws, { maxRules: 3 });
    const m = section.match(/另有 (\d+) 条自动规则/);
    assert.ok(m, '缺少未注入说明行');
    assert.equal(Number(m[1]), total - 3, `应报 ${total - 3} 条（${total}-3），实际 ${m[1]}`);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('总量 MAX_RULES 满载时再写被拒写，回执列候选与建议删项（不滚档）', async () => {
  const ws = tmpWs();
  try {
    // 填满：AUTO_RULES_MAX 条自动 + (MAX_RULES - AUTO_RULES_MAX) 条手工
    for (let i = 0; i < AUTO_RULES_MAX; i++) (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: AUTO_RULE_TEXT(i), source: `lesson:${i}` }));
    const manualCount = MAX_RULES - AUTO_RULES_MAX;
    for (let i = 0; i < manualCount; i++) (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: `手工 ${i}`, source: 'chat' }));
    assert.equal(loadRules(ws).rules.length, MAX_RULES);
    // 再加一条手工：满载拒写，自动/手工都不被静默滚掉
    const r = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: '手工 新', source: 'chat' }));
    assert.equal(r.ok, false);
    assert.equal(r.error, 'RULES_BUDGET_EXCEEDED');
    assert.ok(r.budget.suggest, '回执带建议删哪条');
    const doc = loadRules(ws);
    assert.equal(doc.rules.length, MAX_RULES);
    assert.ok(doc.rules.some((x) => x.text === AUTO_RULE_TEXT(0)), 'auto not evicted');
    assert.ok(doc.rules.some((x) => x.text === '手工 0'), 'oldest manual kept');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
