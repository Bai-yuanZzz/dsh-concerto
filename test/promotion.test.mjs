// #73 教训升格流水线：复发计数（派生）、假闸重放验证（weakGate）、升格候选与 promote op。
// 钉住：recurrence 是派生值不落字段；weakGate 与 invalidGate 互斥；过滤撞空也要出 weakGate；
// archiveStale 不埋候选；promote 只成单不改 DEFS，非候选 → NOT_CANDIDATE。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTools } from '../lib/tools.js';
import { addKnowledge, auditKnowledge, promotionCandidates, recurrenceOf, archiveStale, listKnowledge, PROMOTE_MIN } from '../lib/concerto-knowledge.js';
import { getIssue, loadIssues } from '../lib/concerto-store.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'promote-op-'));
  mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
  return root;
}

const exec = { agent: { agentName: 'test-agent' } };

test('recurrenceOf：source 里不同非空 issue 才计数；同单多 source 只算 1；空 issue 不计', async () => {
  assert.equal(recurrenceOf({ source: [{ issue: '70' }, { issue: '70' }, { issue: '72', role: 'worker' }] }), 2);
  assert.equal(recurrenceOf({ source: [{ issue: '' }, { role: 'worker' }, {}] }), 0);
  assert.equal(recurrenceOf({}), 0);
  assert.equal(recurrenceOf({ source: '不是数组' }), 0);
  // 派生值，不落字段：addKnowledge 归一化后不出现 recurrence
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, { rule: '复发条目', repos: ['lib'], source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    assert.equal('recurrence' in item, false, '不得新增 recurrence 字段');
    assert.equal(recurrenceOf(item), 2);
    // 排序：hits 打平时复发多的排前面
    await addKnowledge(ws, { rule: '低复发条目', repos: ['lib'], source: [{ issue: '1' }] });
    const ranked = (await listKnowledge(ws)).items;
    assert.equal(ranked[0].rule, '复发条目');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('auditKnowledge weakGate：挡不住合并的判据才算假闸（WARN + INPUT_SENSITIVE 不算）', async () => {
  const ws = tmpWs();
  try {
    // dependency-added 是 WARN 且不在 INPUT_SENSITIVE → 真放行 → 弱闸。
    // auth-weakened 虽是 WARN，但命中 INPUT_SENSITIVE → 转 APPROVING 拒合并 → 不是弱闸。
    // secret-in-code 是 FAIL 级。
    await addKnowledge(ws, { rule: '弱闸经验', repos: ['lib'], source: { issue: '72' }, gate: 'dependency-added' });
    await addKnowledge(ws, { rule: '敏感闸经验', repos: ['lib'], source: { issue: '72' }, gate: 'auth-weakened' });
    await addKnowledge(ws, { rule: '假闸经验', repos: ['lib'], source: { issue: '72' }, gate: 'no-such-gate' });
    await addKnowledge(ws, { rule: '好闸经验', repos: ['lib'], source: { issue: '72' }, gate: 'secret-in-code' });
    const audit = await auditKnowledge(ws);
    assert.deepEqual(audit.weakGate.map((b) => b.gate), ['dependency-added']);
    assert.equal(audit.weakGate[0].level, 'WARN');
    assert.deepEqual(audit.invalidGate.map((b) => b.gate), ['no-such-gate'], '不存在的仍进 invalidGate');
    assert.equal(audit.weakGate.some((b) => b.id === audit.invalidGate[0]?.id), false, '两条互斥');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('weakGate 在过滤撞空时也要出（不得被「没有匹配条目」提前 return 藏掉）', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '弱闸经验', tags: ['real-tag'], repos: ['lib'], source: { issue: '72' }, gate: 'dependency-added' });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    const out = await mem.execute({ action: 'knowledge', tags: ['no-match'] }, {});
    assert.match(out.report, /没有匹配的知识条目/);
    assert.match(out.report, /归宿校验/);
    assert.match(out.report, /dependency-added/, '过滤撞空时弱闸被静默吞掉');
    // 有命中时同样要出
    const out2 = await mem.execute({ action: 'knowledge', tags: ['real-tag'] }, {});
    assert.match(out2.report, /dependency-added/);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promotionCandidates：nongate 且复发 ≥2 入选；复发 1 不入选；@gate 条目即使复发也不入选', async () => {
  const ws = tmpWs();
  try {
    // 词集互不相交，避免被去重判据并成一条。
    await addKnowledge(ws, { rule: '主观经验甲 @x', repos: ['lib'], nongate: '机器判不了甲', source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    await addKnowledge(ws, { rule: '主观经验乙 @y', repos: ['lib'], nongate: '机器判不了乙', source: [{ issue: '71', role: 'worker' }] });
    await addKnowledge(ws, { rule: '带闸经验', repos: ['lib'], gate: 'secret-in-code', source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    const cands = await promotionCandidates(ws);
    assert.deepEqual(cands.map((c) => c.rule), ['主观经验甲 @x']);
    // min 显式放宽：min=1 时乙也入选
    assert.equal((await promotionCandidates(ws, { min: 1 })).length, 2);
    assert.equal(PROMOTE_MIN, 2);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('archiveStale：复发 ≥ PROMOTE_MIN 的候选不被 90 天降级', async () => {
  const ws = tmpWs();
  try {
    const { item: cand } = await addKnowledge(ws, { rule: '候选不降级', repos: ['lib'], nongate: '机器判不了', source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    await addKnowledge(ws, { rule: '普通条目照样降级', repos: ['lib'], source: [{ issue: '1' }] });
    assert.equal(await archiveStale(ws, 0), 1, '只有普通条目被降级');
    const store = await listKnowledge(ws);
    const kept = store.items.find((i) => i.id === cand.id);
    assert.equal(kept.status, 'active', '升格候选不得被 archiveStale 埋掉');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：候选铸 READY 单（title/body/写域/标签），不改知识条目', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, {
      rule: '冲突别手撕，先 abort 再重放',
      detail: '合并撞车时手改会把上游改动抹掉',
      repos: ['lib'],
      tags: ['merge', 'git'],
      nongate: '「该保留哪边」要人看语义',
      source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const res = await tools.opRegistry.run('promote', { work: ws, knowledge: item.id }, { dir: ws, exec });
    assert.equal(res.ok, true, `promote 应成功：${res.text ?? ''}`);
    const created = await getIssue(ws, res.data.id);
    assert.ok(created, '升格单应存在');
    assert.equal(created.status, 'READY');
    assert.ok(created.title.startsWith('【升格】'), created.title);
    assert.ok(created.title.includes('冲突别手撕'), created.title);
    assert.ok(created.body.includes(`原教训（${item.id}）`), created.body);
    assert.ok(created.body.includes('@nongate:（为什么机器判不了）：「该保留哪边」'), created.body);
    assert.ok(created.body.includes('复发来源 issue：#70、#72'), created.body);
    assert.ok(created.body.includes('lib/constraint-defs.js'), 'body 必须指向 DEFS（拆分后的判据本体）');
    assert.deepEqual(created.write_scope, [
      'lib/constraint-defs.js',
      // #142：判据本体按职责分文件，新 topic（changelog/blame…）要能落地，用通配而不是逐个列
      'lib/constraint-defs-*.js',
      'lib/concerto-constraints.js',
      'test/**',
      'docs/**',
      'changelog.d/**',
    ]);
    // #142：升格单要记 changelog 时只能写碎片 —— 授权 CHANGELOG.md 等于印一条必被
    // changelog-fragment-only 判 FAIL 的路标（单点追加必冲突）。
    assert.equal(created.write_scope.includes('CHANGELOG.md'), false, '不得授权直改 CHANGELOG.md');
    assert.deepEqual(new Set(created.tags), new Set(['升格', 'merge', 'git']));
    assert.ok(res.text.includes('op:"submit"'), res.text);
    // 只成单：知识条目原样（status 仍 active，没被删/改）
    const { items } = await listKnowledge(ws);
    assert.equal(items.length, 1);
    assert.equal(items[0].status, 'active');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote：非候选 → NOT_CANDIDATE（带原因），不写台账', async () => {
  const ws = tmpWs();
  try {
    const { item: gateItem } = await addKnowledge(ws, { rule: '带闸不升格', repos: ['lib'], gate: 'secret-in-code', source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    const { item: freshItem } = await addKnowledge(ws, { rule: '复发不够', repos: ['lib'], nongate: '机器判不了', source: [{ issue: '71', role: 'worker' }] });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const run = (kid) => tools.opRegistry.run('promote', { work: ws, knowledge: kid }, { dir: ws, exec });

    const r1 = await run('no-such-id');
    assert.equal(r1.ok, false);
    assert.equal(r1.data?.code, 'NOT_CANDIDATE');
    assert.match(r1.text, /没有这条知识/);

    const r2 = await run(gateItem.id);
    assert.equal(r2.data?.code, 'NOT_CANDIDATE');
    assert.match(r2.text, /@nongate/);

    const r3 = await run(freshItem.id);
    assert.equal(r3.data?.code, 'NOT_CANDIDATE');
    assert.match(r3.text, /复发 1 < 2/);

    assert.equal((await loadIssues(ws)).issues.length, 0, 'NOT_CANDIDATE 不得写台账');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('code_memory action=knowledge 末尾出「升格候选」段（撞空路径也要有）', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '候选条目', tags: ['real-tag'], repos: ['lib'], nongate: '机器判不了', source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }] });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    const out = await mem.execute({ action: 'knowledge', tags: ['no-match'] }, {});
    assert.match(out.report, /## 升格候选/);
    assert.match(out.report, /候选条目/);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
