// #180 注入预算：自动规则超 1/3（或让注入块溢出）在**写入期**就拒；已超额的老数据由回填降级并逐条开待办。
// 全部性质断言：不硬编码「几条几字」，条数/字数都从现场算。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addRule, loadRules, isAutoRule, rulesSectionText, autoBudgetRefusal,
  backfillAutoBudget, planAutoBudget, ruleLineOf, rulesBlockChars,
  AUTO_BUDGET_CHARS, SECTION_MAX_CHARS, MAX_TEXT, AUTO_RULES_MAX, archivePath, rulesPath, writeJsonAtomic,
} from '../lib/concerto-rules.js';
import { readOpen } from '../lib/open-items-store.js';
import { harvestAndStore } from '../lib/concerto-experience.js';
import { blockedCandidates } from '../lib/concerto-knowledge-store.js';
import { listKnowledge } from '../lib/concerto-knowledge.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'rules-budget-'));
  mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
  return root;
}

// 唯一词集：近重复阈值为 0.4，填充语必须每条都不同，否则写入路径会按设计收敛成一条。
const uniqueFill = (n, fill = 110, stride = 17) => {
  const seed = Number.isFinite(Number(n)) ? Number(n) : [...String(n)].reduce((h, c) => h + c.codePointAt(0), 0);
  return Array.from({ length: fill }, (_, k) => (
    String.fromCodePoint(0x4e00 + (((seed + 1) * 997 + k * stride) % 20000))
  )).join('');
};
const LESSON = (i, fill = 110) => `教训${i} ${uniqueFill(i, fill)}`;

// 逐条加自动规则直到被拒（不预设条数/字数：常数改了这条路径也不假绿）
async function fillAutoUntilRefused(ws) {
  const accepted = [];
  for (let i = 0; i < AUTO_RULES_MAX + 20; i += 1) {
    const r = (await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: LESSON(i), source: `lesson:${i}` }));
    if (!r.ok) return { accepted, refusal: r };
    accepted.push(r.rule);
  }
  return { accepted, refusal: null };
}

test('① 预算满时写入期真拒：文件一条不多，也没有「先写再裁」的落盘痕迹', async () => {
  const ws = tmpWs();
  try {
    const { accepted, refusal } = await fillAutoUntilRefused(ws);
    assert.ok(refusal, '自动规则必须真的撞到预算上限，否则这条用例什么也没测');
    assert.equal(refusal.error, 'RULES_BUDGET_EXCEEDED');
    assert.ok(accepted.length > 0, '撞上限之前必须能正常写入');

    const before = loadRules(ws).rules.length;
    const rejected = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: LESSON('再来一条'), source: 'lesson:extra' });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, 'RULES_BUDGET_EXCEEDED');
    assert.equal(loadRules(ws).rules.length, before, '被拒的规则不许出现在 rules.json');
    assert.equal(loadRules(ws).rules.length, accepted.length, '盘上只该有写入成功的那些');

    // 旧实现是「写进去、读取时裁掉」：裁掉的会进 rules.archive.json。这里必须一条都没有。
    // 留档的实际形状是 `{version, rules:[...]}`（lib/concerto-rules.js:310-312、:442-446）；
    // 读错字段（曾经读 arch.entries）会让下面两条断言恒真 —— 闸看着在，实际不咬（#219）。
    const arch = existsSync(archivePath(ws)) ? JSON.parse(readFileSync(archivePath(ws), 'utf8')) : { rules: [] };
    assert.ok(Array.isArray(arch.rules), '留档形状变了（不是 {rules:[...]}）就先修这条用例，别让它退化成恒真断言');
    const archivedTexts = arch.rules.map((e) => e.text);
    assert.ok(!archivedTexts.some((t) => String(t ?? '').includes('再来一条')), '被拒的规则更不该进留档');
    assert.ok(!archivedTexts.some((t) => String(t ?? '').includes('教训')), '写入成功的规则不该被任何机制裁进留档');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('② 同状态下手工规则照写：预算闸只拦自动规则', async () => {
  const ws = tmpWs();
  try {
    const { refusal } = await fillAutoUntilRefused(ws);
    assert.ok(refusal, '先得撞到上限');
    const manual = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: `手工${'规'.repeat(MAX_TEXT)}`.slice(0, MAX_TEXT), source: 'chat' });
    assert.equal(manual.ok, true, '人写的规则不受 1/3 限额约束');
    assert.ok(loadRules(ws).rules.some((r) => r.id === manual.rule.id));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('③ 自动规则合计超 1/3 就拒，回执里报得出数字与建议', async () => {
  assert.equal(AUTO_BUDGET_CHARS, Math.floor(SECTION_MAX_CHARS / 3), '1/3 必须现场由 SECTION_MAX_CHARS 派生');
  const ws = tmpWs();
  try {
    const { refusal } = await fillAutoUntilRefused(ws);
    assert.ok(refusal);
    const autoChars = loadRules(ws).rules.filter(isAutoRule)
      .reduce((n, r) => n + ruleLineOf(r).length + 1, 0);
    assert.ok(autoChars <= AUTO_BUDGET_CHARS, '拒付后盘上的自动规则必须落在上限内');
    assert.ok(refusal.budget.autoChars > AUTO_BUDGET_CHARS || refusal.budget.blockChars > SECTION_MAX_CHARS);
    assert.ok(refusal.budget.existing.length > 0, '要报出现有自动规则，人才知道删哪条');
    assert.ok(String(refusal.message).includes(String(AUTO_BUDGET_CHARS)), '回执要带上限值');
    assert.ok(String(refusal.message).includes('rule remove'), '回执要给出路');
    // 纯函数同一判据：库里已有的自动规则把 1/3 占满，候选再小也拒
    const fat = Array.from({ length: 4 }, (_, i) => ({ id: `r${i}`, text: '满'.repeat(MAX_TEXT), source: 'lesson:1', createdAt: '2026-01-01T00:00:00.000Z' }));
    const lonely = autoBudgetRefusal(fat, { source: 'lesson:2', text: '小' });
    assert.equal(lonely?.error, 'RULES_BUDGET_EXCEEDED');
    assert.equal(lonely.budget.reason, 'auto-share');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('④ 手工占掉九成半预算时：自动规则要么写入期被拒，要么必须真被注入——不许静默丢（核心回归）', async () => {
  const ws = tmpWs();
  try {
    // 手工规则顶到「整块已接近但还没超过预算」——这正是历史上把自动规则挤掉的状态
    for (let i = 0; i < 40; i += 1) {
      const r = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: `手工${i} ${'规'.repeat(160)}`.slice(0, MAX_TEXT), source: 'chat' });
      assert.equal(r.ok, true, '手工规则不该被拒');
      if (rulesSectionText(ws).length > SECTION_MAX_CHARS * 0.95) break;
    }
    const manualChars = rulesSectionText(ws).length;
    assert.ok(manualChars > SECTION_MAX_CHARS * 0.95, '前提没造出来：手工规则没占到 95% 以上');
    assert.ok(manualChars <= SECTION_MAX_CHARS, '前提没造出来：手工规则自己还没超预算');

    const auto = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: `自动${'要'.repeat(MAX_TEXT)}`.slice(0, MAX_TEXT), source: 'lesson:1' });
    const section = rulesSectionText(ws);
    // 允许拒（预算满），也允许写成功——但写成功就必须真的进注入块。
    assert.ok(
      auto.ok === false || section.includes(String(auto.rule?.text ?? '').slice(0, 12)),
      '自动规则被写进 rules.json 却挤出注入块 = 静默丢失（#180 的根因）',
    );
    if (!auto.ok) assert.equal(auto.error, 'RULES_BUDGET_EXCEEDED');
    // 手工一条不丢
    assert.equal((section.match(/手工\d+/g) ?? []).length, loadRules(ws).rules.filter((r) => !isAutoRule(r) && /手工/.test(r.text)).length);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('⑤ 回填：超额老数据降级到 1/3 以内，教训进有界候选队列，不新增待办', async () => {
  const ws = tmpWs();
  try {
    // 造「历史数据」：库里已有的自动规则合计远超 1/3（写入期闸管不到存量）
    const doc = loadRules(ws);
    const fillers = ['甲', '乙', '丙', '丁', '戊'];
    doc.rules = Array.from({ length: 5 }, (_, i) => ({
      id: `r-old${i}`, text: `老自动${i}${fillers[i].repeat(150)}`, source: `lesson:${i}`, tags: [], roles: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    writeJsonAtomic(rulesPath(ws), doc);
    const plan = planAutoBudget(ws);
    assert.ok(plan.dropped.length > 0, '夹具必须真的超额');
    const before = readOpen(ws).items.length;

    const res = await backfillAutoBudget(ws, { dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(res.candidates.length, plan.dropped.length, 'dry-run 也列出计划入队的候选');
    assert.equal(readOpen(ws).items.length, before, 'dry-run 不许写待办');
    assert.equal(loadRules(ws).rules.length, plan.dropped.length + plan.kept.length, 'dry-run 不动 rules.json');

    const done = await backfillAutoBudget(ws, { dryRun: false });
    const after = readOpen(ws).items;
    assert.equal(done.dropped, plan.dropped.length, '回填掉的条数必须与计划一致');
    assert.equal(after.length - before, 0, '回填不再逐条开 openItems 待办');
    assert.equal(done.candidates.length, plan.dropped.length, '溢出几条就入队几条候选');
    const mem = join(ws, '.Concerto', 'memory');
    const cands = await blockedCandidates(mem);
    const ids = new Set();
    for (const d of plan.dropped) {
      const c = cands.find((k) => k.rule === d.text);
      assert.ok(c, `缺候选：${d.id}`);
      assert.equal(c.blockedReason, 'auto-budget');
      assert.ok(Date.parse(c.expiresAt) > Date.now(), '候选要带未来的过期时间');
      ids.add(c.id);
    }
    assert.equal(ids.size, plan.dropped.length, '候选逐条唯一');
    // 销账后账本自己的不变量：自动规则字符回到上限内，保留的规则还在
    assert.ok(planAutoBudget(ws).autoChars <= AUTO_BUDGET_CHARS);
    assert.equal(loadRules(ws).rules.length, done.kept);
    const archived = JSON.parse(readFileSync(archivePath(ws), 'utf8')).rules;
    assert.ok(archived.some((e) => String(e.text).includes('老自动')), '降级掉的规则要留档，不是删掉');
    for (const d of plan.dropped) {
      const a = archived.find((e) => e.id === d.id);
      assert.equal(a?.retiredReason, 'auto-budget', '留档带退役原因');
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('⑥ 采集路径：规则没落成时不许静默——回执点名并入候选队列，知识条目保留', async () => {
  const ws = tmpWs();
  try {
    let i = 0;
    let out = null;
    for (; i < AUTO_RULES_MAX + 20; i += 1) {
      out = await harvestAndStore(ws, {
        text: `- [经验] 采集教训${i} ${uniqueFill(i, 110, 19)} @nongate:依赖主观判断 #x`,
        issue: `${900 + i}`,
        role: 'worker',
      });
      if (out.rulesRejected.length > 0) break;
    }
    assert.ok(out && out.rulesRejected.length > 0, '自动规则写不进去时采集必须报出来');
    const rej = out.rulesRejected[0];
    assert.equal(rej.reason, 'auto-share');
    assert.ok(rej.candidateId, '被拒的教训要有候选 id，否则知识库进了、提示词没有、没人知道');
    assert.ok(Date.parse(rej.expiresAt) > Date.now(), '候选要带过期时间');
    const mem = join(ws, '.Concerto', 'memory');
    const c = (await blockedCandidates(mem)).find((k) => k.id === rej.candidateId);
    assert.ok(c && c.blockedReason === 'auto-budget', '被拒的教训进知识条目候选队列');
    assert.ok(c.expiresAt, '候选有界且带过期时间');
    assert.equal(readOpen(ws).items.length, 0, '不再开逐条 openItems 待办');
    assert.ok((await listKnowledge(mem, { limit: 5 })).items.some((k) => k.rule.includes(String(rej.head))), '知识条目本体保留');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('⑦ 注入块超出时如实告警（不裁手工规则，也不假装没超）', async () => {
  const ws = tmpWs();
  try {
    const rules = Array.from({ length: 12 }, (_, i) => ({
      id: `r-manual-${i}`,
      text: `手工${i}${'规'.repeat(MAX_TEXT)}`.slice(0, MAX_TEXT),
      scope: { kind: 'all' }, tags: [], kind: 'manual', owner: 'tech-lead',
      answers: { blocks: '测试', without: '测试', machine: '测试' },
      createdAt: new Date(2026, 0, i + 1).toISOString(), source: 'chat',
    }));
    await writeJsonAtomic(rulesPath(ws), { version: 1, rules, updatedAt: '' });
    const section = rulesSectionText(ws);
    assert.ok(section.length > SECTION_MAX_CHARS, '夹具必须真的超了');
    assert.match(section, /工作区规则共 \d+ 条，已超出每会话预算/);
    const manual = loadRules(ws).rules.filter((r) => !isAutoRule(r));
    for (const r of manual) assert.ok(section.includes(r.text.slice(0, 12)), '手工规则不许被裁');
    assert.ok(rulesBlockChars(section.split('\n')) > SECTION_MAX_CHARS);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
