// #322 自动规则生命周期：单一生产入口、重复对收敛/防复活、预算拒写候选队列（有界+过期）、
// 存量 rule-budget 待办只读归档清单、live 缓存标记。全用真实 tmp 目录，固定 now 断言可复现。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addRule, removeRule, loadRules, isBudgetedAutoRule, produceAutoRule,
  dedupeAutoRules, backfillAutoBudget, planRuleBudgetArchive, formatRuleBudgetArchivePlan,
  archivePath, rulesPath, writeJsonAtomic, AUTO_RULES_MAX, MAX_RULES, MAX_TEXT,
} from '../lib/concerto-rules.js';
import {
  blockedCandidates, markAutoBudgetCandidate, AUTO_BUDGET_MAX, AUTO_BUDGET_TTL_MS,
} from '../lib/concerto-knowledge-store.js';
import { addKnowledge, listKnowledge } from '../lib/concerto-knowledge.js';
import { readOpen, writeOpen } from '../lib/open-items-store.js';
import { deriveLive, readLiveSync, LIVE_CACHE_KIND } from '../lib/concerto-live.js';
import { buildMemoryTool } from '../lib/tools-memory.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'rule-life-'));
  mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
  return root;
}
const memOf = (ws) => join(ws, '.Concerto', 'memory');
// 唯一词集：近重复阈值为 0.4，填充语必须每条都不同，否则写入路径会按设计收敛成一条。
const uniqueFill = (n, fill = 110, stride = 17) => {
  const seed = Number.isFinite(Number(n)) ? Number(n) : [...String(n)].reduce((h, c) => h + c.codePointAt(0), 0);
  return Array.from({ length: fill }, (_, k) => (
    String.fromCodePoint(0x4e00 + (((seed + 1) * 997 + k * stride) % 20000))
  )).join('');
};
const LESSON = (i, fill = 110) => `教训${i} ${uniqueFill(i, fill)}`;

test('① produceAutoRule 是自动规则唯一入口：固定 scope=all/source=lesson:<issue>，预算被拒落候选，腾出预算再生成自动出队', async () => {
  const ws = tmpWs();
  try {
    const mem = memOf(ws);
    for (let i = 0; i < AUTO_RULES_MAX; i += 1) {
      const r = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: LESSON(i), source: `lesson:${i}` });
      assert.equal(r.ok, true, `夹具自动规则 ${i} 应写入`);
    }
    const item = (await addKnowledge(mem, {
      rule: LESSON(999), tags: ['回归'], source: { issue: '999', role: 'worker' },
      nongate: '依赖主观判断',
    })).item;
    const refused = await produceAutoRule(ws, { text: item.rule, issue: '999', tags: item.tags, id: item.id });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'RULES_BUDGET_EXCEEDED');
    assert.ok(refused.candidate?.id, '预算拒写要落进候选队列');
    const cands = await blockedCandidates(mem);
    assert.equal(cands.length, 1);
    assert.equal(cands[0].id, refused.candidate.id);
    assert.equal(cands[0].blockedReason, 'auto-budget');
    assert.ok(Date.parse(cands[0].expiresAt) > Date.now());

    // 腾出一个自动规则位，再走同一生产入口 → 规则落成，候选自动出队
    const removed = await removeRule(ws, LESSON(0));
    assert.equal(removed.ok, true);
    const ok = await produceAutoRule(ws, { text: item.rule, issue: '999', tags: item.tags, id: item.id });
    assert.equal(ok.ok, true);
    assert.equal(ok.rule.scope.kind, 'all');
    assert.equal(ok.rule.source, 'lesson:999');
    assert.equal((await blockedCandidates(mem)).length, 0, '规则重新落成后候选出队');
    assert.ok((await listKnowledge(mem, { limit: 50 })).items.some((k) => k.id === item.id), '知识条目本体保留');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('② 近重复写入即收敛；存量重复对收敛/防复活/退役带理由；超预算拒写不静默归档', async () => {
  const ws = tmpWs();
  try {
    const base = '大改前先读调用方，避免改到一半才发现共享契约被破坏，返工成本比多读十分钟高得多';
    const a = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: base, source: 'lesson:1', tags: ['甲'] });
    const b = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: `${base}，所以要读全。`, source: 'lesson:2', tags: ['乙'] });
    assert.equal(a.ok && b.ok, true);
    assert.equal(b.nearDuplicate, true, '写入路径就近重复收敛，不等 CLI 清');
    assert.equal(b.rule.id, a.rule.id);
    assert.equal(loadRules(ws).rules.length, 1, '近重复不落第二条');
    assert.ok(b.rule.tags.includes('甲') && b.rule.tags.includes('乙'), '新写入的 tags 并入保留条');

    // 存量两份近重复（旧版本写下的）→ CLI 收敛：保留最早一条，退役条进归档并写理由
    const legacyDoc = loadRules(ws);
    legacyDoc.rules[0].createdAt = '2026-01-01T00:00:00.000Z';
    legacyDoc.rules.push({
      id: 'r-legacy-dup', text: `${base}，所以要读全。`, scope: { kind: 'all' }, tags: ['乙'],
      createdBy: 'lesson', createdAt: '2026-02-01T00:00:00.000Z', source: 'lesson:2',
    });
    await writeJsonAtomic(rulesPath(ws), legacyDoc);
    assert.equal((await dedupeAutoRules(ws, { dryRun: true })).retired.length, 1);
    assert.equal(loadRules(ws).rules.length, 2, 'dry-run 不动 rules.json');
    const run = await dedupeAutoRules(ws);
    assert.equal(run.retired.length, 1);
    assert.equal(run.retired[0].keep, a.rule.id);
    assert.equal(run.retired[0].retire, 'r-legacy-dup');
    const kept = loadRules(ws).rules;
    assert.equal(kept.length, 1);
    assert.ok(kept[0].tags.includes('甲') && kept[0].tags.includes('乙'), '保留条合并退役条 tags');
    const arc1 = JSON.parse(readFileSync(archivePath(ws), 'utf8')).rules;
    assert.equal(arc1.length, 1);
    assert.equal(arc1[0].retiredReason, `duplicate-of:${a.rule.id}`);
    assert.equal(arc1[0].status, 'retired');
    // 幂等
    assert.equal((await dedupeAutoRules(ws)).retired.length, 0);
    assert.equal(JSON.parse(readFileSync(archivePath(ws), 'utf8')).rules.length, 1, '归档不重复追加');
    // 被退役文本再写 → 返回保留条，不重新建规则也不重复归档
    const back = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: `${base}，所以要读全。`, source: 'lesson:3' });
    assert.equal(back.ok, true);
    assert.equal(back.retiredDuplicate, 'r-legacy-dup');
    assert.equal(back.rule.id, a.rule.id);
    assert.equal(loadRules(ws).rules.length, 1);
    assert.equal(JSON.parse(readFileSync(archivePath(ws), 'utf8')).rules.length, 1);

    // 普通 overflow 不再静默轮转：写入期预算拒写，归档文件不产生。
    const ws2 = tmpWs();
    try {
      let refusal = null;
      for (let i = 0; i < MAX_RULES + 5; i += 1) {
        const r = await addRule(ws2, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: `手工规则 ${i} ${'规'.repeat(180)}`.slice(0, MAX_TEXT), source: 'chat' });
        if (!r.ok) { refusal = r; break; }
      }
      assert.ok(refusal, '夹具必须触发预算闸');
      assert.equal(refusal.error, 'RULES_BUDGET_EXCEEDED');
      assert.ok(refusal.budget.candidates.length > 0, '回执列出候选');
      assert.equal(existsSync(archivePath(ws2)), false, '不静默归档');
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('③ gate 规则不占自动预算；候选队列有界且过期自愈（只清标记，不删知识条目）', async () => {
  const ws = tmpWs();
  const mem = memOf(ws);
  try {
    // gate 规则不进注入块也不吃自动预算
    assert.equal(isBudgetedAutoRule({ source: 'lesson:1', scope: { kind: 'gate' } }), false);
    assert.equal(isBudgetedAutoRule({ source: 'lesson:1', scope: { kind: 'all' } }), true);
    assert.equal(isBudgetedAutoRule({ source: 'chat', scope: { kind: 'all' } }), false);
    const doc = loadRules(ws);
    doc.rules.push({
      id: 'r-gate', text: '判据提示 @gate:no-debug', scope: { kind: 'gate' }, tags: [],
      createdBy: 'lesson', createdAt: '2026-01-01T00:00:00.000Z', source: 'lesson:1',
    });
    await writeJsonAtomic(rulesPath(ws), doc);
    const added = await addRule(ws, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: LESSON(77), source: 'lesson:77' });
    assert.equal(added.ok, true, '存在 gate 规则时自动规则仍可写入');

    // 有界：写入超过 AUTO_BUDGET_MAX 条 → 只保留最新 cap 条阻断标记，知识条目一条不丢
    const t0 = Date.parse('2026-06-01T00:00:00.000Z');
    for (let i = 0; i < AUTO_BUDGET_MAX + 5; i += 1) {
      const res = await markAutoBudgetCandidate(mem, { rule: `${LESSON(i)} 候选`, issue: `${i}`, now: t0 + i });
      assert.equal(res.ok, true);
    }
    const cands = await blockedCandidates(mem, { now: t0 + AUTO_BUDGET_MAX + 10 });
    assert.equal(cands.length, AUTO_BUDGET_MAX, `候选队列有界 ${AUTO_BUDGET_MAX}`);
    const all = (await listKnowledge(mem, { limit: 100 })).items;
    assert.ok(all.length >= AUTO_BUDGET_MAX + 5, '被挤出队列的知识条目只清标记，不删除');
    assert.ok(all.some((k) => k.rule.includes(LESSON(0)) && !k.blockedReason), '最老的候选被清标记');

    // 同毫秒批量写入（backfill 循环常见）：淘汰不能因跳过保留位而停在 cap+1（#322 审校）
    // #343：12×3=36 轮即可稳定复现旧算法缺陷（按 id 排序跳过保留位，sim 500/500 命中），从 60×3 压回秒级。
    const batchNow = Date.parse('2026-06-15T00:00:00.000Z');
    for (let trial = 0; trial < 12; trial += 1) {
      for (let j = 0; j < 3; j += 1) {
        const r = await markAutoBudgetCandidate(mem, {
          rule: `同刻候选-${trial}-${j}`, issue: `${trial}${j}`, now: batchNow, max: 2,
        });
        assert.equal(r.ok, true);
        const cur = await blockedCandidates(mem, { now: batchNow + 1000 });
        assert.ok(cur.length <= 2, `同 now 批量写入后候选队列必须 ≤ cap（trial=${trial}, j=${j}，实得 ${cur.length}）`);
      }
    }

    // 过期自愈：到期后读不到，下一次写入顺手把旧标记清掉
    const t1 = Date.parse('2026-07-01T00:00:00.000Z');
    const one = await markAutoBudgetCandidate(mem, { rule: '会过期的候选', issue: 'x', now: t1, ttlMs: 1000 });
    assert.equal((await blockedCandidates(mem, { now: t1 + 5000 })).length, 0, '过期条不出现在候选队列');
    await markAutoBudgetCandidate(mem, { rule: '新候选', issue: 'y', now: t1 + 6000 });
    const after = (await listKnowledge(mem, { limit: 100 })).items.find((k) => k.id === one.id);
    assert.ok(after && !after.blockedReason && !after.expiresAt, '过期标记在下一次写入时被清掉');
    assert.ok(after.rule.includes('会过期的候选'), '知识条目本体还在');
    assert.equal(AUTO_BUDGET_TTL_MS, 14 * 24 * 60 * 60 * 1000);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('④ 存量 rule-budget 待办只读归档清单：按 seq 确定性、不改台账、理由可核对', async () => {
  const ws = tmpWs();
  try {
    await writeOpen(ws, {
      version: 1,
      items: [
        { seq: 5, key: 'rule-budget:r-abc', title: '自动规则超 1/3 预算：#r-abc「自动」', detail: '去 rules.archive.json' },
        { seq: 2, key: 'rule-budget:deadbeef00', title: '教训没能落成规则（注入预算满）：「甲|乙」' },
        { seq: 9, key: 'other-item', title: '不归本清单管' },
        { seq: 3, key: 'rule-budget:r-def', title: '自动规则超 1/3 预算：#r-def「手工」', verifiedAt: '2026-06-01T00:00:00.000Z' },
      ],
    });
    const openFile = join(ws, '.Concerto', 'open.json');
    const before = readFileSync(openFile, 'utf8');
    const p1 = await planRuleBudgetArchive(ws);
    const p2 = await planRuleBudgetArchive(ws);
    assert.deepEqual(p1, p2, '同一输入两次生成完全一致');
    assert.equal(p1.total, 3, '只列 rule-budget:*');
    assert.equal(p1.verified, 1, 'verifiedAt 计数如实给出');
    assert.deepEqual(p1.items.map((r) => r.seq), [2, 3, 5], '按 seq 排序');
    assert.deepEqual(p1.items.map((r) => r.reasonCode), ['budget-rejected-lesson', 'rule-retired', 'rule-retired']);
    assert.equal(p1.items[0].reasonCode, 'budget-rejected-lesson');
    assert.equal(p1.items[0].disposition, 'archive');
    assert.ok(p1.items.every((r) => r.reason && r.disposition === 'archive'));
    assert.equal(readFileSync(openFile, 'utf8'), before, '清单只读，不改 open.json');
    const md = formatRuleBudgetArchivePlan(p1);
    assert.ok(md.includes('共 3 条') && md.includes('rule-budget:r-abc') && md.includes('rule-budget:deadbeef00'));
    assert.ok(md.includes('甲\\|乙'), '表格单元格里的竖线要转义');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('⑤ live.json 是派生物化视图：写读都带 cacheKind 标记', async () => {
  const ws = tmpWs();
  try {
    const view = deriveLive(ws, { issues: [{ id: '1', status: 'RUNNING', role: 'worker' }] }, new Date('2026-06-01T00:00:00.000Z'));
    assert.equal(view.cacheKind, LIVE_CACHE_KIND);
    assert.equal(view.cacheKind, 'derived-cache');
    assert.equal(readLiveSync(ws).cacheKind, LIVE_CACHE_KIND, '空现场也带标记');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('⑥ backfill 与 produceAutoRule 同判据：同一批教训走两条路径，候选语义一致', async () => {
  const ws = tmpWs();
  try {
    const doc = loadRules(ws);
    const fillers = ['甲', '乙', '丙', '丁', '戊'];
    doc.rules = Array.from({ length: 5 }, (_, i) => ({
      id: `r-old${i}`, text: `老自动${i}${fillers[i].repeat(150)}`, scope: { kind: 'all' }, tags: [], roles: [],
      createdAt: '2026-01-01T00:00:00.000Z', source: `lesson:${i}`,
    }));
    await writeJsonAtomic(rulesPath(ws), doc);
    const done = await backfillAutoBudget(ws);
    assert.ok(done.dropped > 0);
    const mem = memOf(ws);
    const cands = await blockedCandidates(mem);
    assert.equal(cands.length, done.dropped);
    assert.ok(cands.every((c) => c.blockedReason === 'auto-budget' && Date.parse(c.expiresAt) > Date.now()));
    assert.equal(readOpen(ws).items.length, 0, 'backfill 不再开逐条待办');
    const before = loadRules(ws).rules.length;
    for (let i = 0; i < 20; i += 1) {
      const rr = await produceAutoRule(ws, { text: `重构冲击${i}${'新'.repeat(150)}`, issue: `${i}` });
      assert.equal(rr.error, 'RULES_BUDGET_EXCEEDED', '预算仍满，produceAutoRule 与 backfill 同一拒写判据');
      assert.ok(rr.candidate?.id);
    }
    assert.equal(loadRules(ws).rules.length, before, '被拒规则一条不进 rules.json');
    assert.ok((await blockedCandidates(mem)).length <= AUTO_BUDGET_MAX, '两路径共用同一个有界候选队列');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('⑦ 记忆工具 knowledge 渲染路径：await 候选队列、输出候选段、无 nongate 不显示 undefined', async () => {
  const ws = tmpWs();
  const mem = memOf(ws);
  try {
    const marker = '预算拒写教训渲染检查';
    const hit = await markAutoBudgetCandidate(mem, { rule: marker, issue: '321', now: Date.now() });
    assert.equal(hit.ok, true);
    const tool = buildMemoryTool({ workDir: () => ws, isWsAuthorized: () => true });
    const out = await tool.execute({ action: 'knowledge', work: ws }, {});
    const report = String(out?.report ?? '');
    assert.ok(report.includes('预算拒写候选（1）'), '候选段必须真渲染（async 要 await）');
    assert.ok(report.includes(hit.id), '候选 id 出现在报告');
    assert.ok(report.includes(marker));
    assert.ok(!report.includes('@nongate:undefined'), '无 nongate 的候选不能输出 undefined');
    assert.ok(report.includes('未声明归宿'), '无归宿字段时给兜底文本');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
