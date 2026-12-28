// #92 教训归因：blame 记「谁在哪个阶段犯的错」，与 source[].role（谁说的）分开。
// 钉住（lead 变更版）：解析优先级 asserted > signal 查表 > implied > unknown（不许猜）；
// asserted 证据必填；lead/gate/unknown 不许升格；audit 报 unknownShare 与 byBlame。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { harvest, harvestAndStore } from '../lib/concerto-experience.js';
import {
  addKnowledge, auditKnowledge, promotionCandidates, listKnowledge,
  signalFromIssue, blameFromSignal, BLAME_TABLE, CODE_KIND,
} from '../lib/concerto-knowledge.js';
import { mergeWorkspace } from '../lib/concerto-dispatch.js';
import { getIssue } from '../lib/concerto-store.js';
import { runCommand as rc } from '../lib/runner.js';
import { createTools } from '../lib/tools.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'blame-'));
  mkdirSync(join(root, '.Concerto', 'memory'), { recursive: true });
  return root;
}
const line = (s) => `- [经验] ${s}`;
const exec = { agent: { agentName: 'test-agent' } };

test('harvest 解析 @blame：三个后缀任意顺序任意组合都能剥出，tag 不被吞', () => {
  const a = harvest(line('两个会话同写一个副本 @blame:lead/dispatch 结算钩子自动起了新实现者 @nongate:流程问题 @x'));
  assert.equal(a.items[0].rule, '两个会话同写一个副本');
  assert.deepEqual(a.items[0].blame, { role: 'lead', stage: 'dispatch', evidence: '结算钩子自动起了新实现者', source: 'asserted' });
  assert.equal(a.items[0].nongate, '流程问题');
  assert.ok(a.items[0].tags.includes('x'));

  const b = harvest(line('同写副本 @gate:secret-in-code @blame:lead/dispatch lead 没拦住 @tail'));
  assert.equal(b.items[0].gate, 'secret-in-code');
  assert.equal(b.items[0].blame.evidence, 'lead 没拦住');
  assert.ok(b.items[0].tags.includes('tail'));

  const c = harvest(line('先声明后闸 @blame:implementer/implement 没消毒 #c @nongate:主观'));
  assert.equal(c.items[0].blame.evidence, '没消毒');
  assert.equal(c.items[0].nongate, '主观');
  assert.ok(c.items[0].tags.includes('c'), '证据后的 tag 要拆回 tags');
});

test('缺省补全：worker 写的无后缀教训 → implied；reviewer/auditor/main 各有映射', () => {
  assert.deepEqual(harvest(line('经验一条'), { role: 'worker' }).items[0].blame,
    { role: 'implementer', stage: 'implement', evidence: '', source: 'implied' });
  assert.deepEqual(harvest(line('经验一条'), { role: 'reviewer' }).items[0].blame,
    { role: 'reviewer', stage: 'review', evidence: '', source: 'implied' });
  assert.deepEqual(harvest(line('经验一条'), { role: 'auditor' }).items[0].blame,
    { role: 'auditor', stage: 'audit', evidence: '', source: 'implied' });
  assert.deepEqual(harvest(line('经验一条'), { role: 'main' }).items[0].blame,
    { role: 'lead', stage: 'dispatch', evidence: '', source: 'implied' });
  // 写入者角色不在映射表 → unknown，不许猜。
  assert.deepEqual(harvest(line('经验一条'), { role: 'weird' }).items[0].blame,
    { role: 'unknown', stage: 'unknown', evidence: '', source: 'unknown' });
});

test('解析优先级：同一行既有 @blame: 又有可查信号 → asserted 赢', () => {
  const got = harvest(line('归因声明优先 @blame:implementer/implement 我亲眼看见'), { signal: { kind: 'git', code: 'WORKTREE_UNMERGED' } });
  assert.equal(got.items[0].blame.source, 'asserted');
  assert.equal(got.items[0].blame.role, 'implementer');
});

test('信号映射：码来自生产者（gate.code / 裸码 error），每个 kind 至少一条覆盖', () => {
  const cases = [
    ['TEST_FAILED', 'implementer', 'test'],
    ['CONSTRAINT_FAILED', 'implementer', 'implement'],
    ['AUDIT_FAILED', 'implementer', 'implement'],
    ['MERGE_CONFLICT', 'implementer', 'merge'],
    ['STASH_FAILED', 'lead', 'merge'],
    ['CONSTRAINT_UNVERIFIED', 'unknown', 'unknown'],
    ['REVIEW_REQUIRED', 'lead', 'merge'],
  ];
  for (const [code, role, stage] of cases) {
    const sig = signalFromIssue({ gate: { code } });
    assert.equal(sig.code, code);
    const got = harvest(line('一条经验'), { signal: sig });
    assert.deepEqual(got.items[0].blame, { role, stage, evidence: '', source: 'signal' }, code);
  }
  // signalFromIssue 读取优先级：gate.code 优先；裸码 error 兜底；整句 / 无码 → undefined。
  assert.equal(signalFromIssue({ gate: { code: 'TEST_FAILED' }, error: 'MERGE_CONFLICT' }).code, 'TEST_FAILED');
  assert.deepEqual(signalFromIssue({ error: 'USER_DRIFT' }), { kind: 'git', code: 'USER_DRIFT' });
  assert.equal(signalFromIssue({ error: '子 Agent 的 run 失败了' }), undefined, '整句中文不是码');
  assert.equal(signalFromIssue({ error: '人工中止' }), undefined);
  assert.equal(signalFromIssue({}), undefined);
  // 表覆盖四个 kind（env 暂无一员：没有把 env 类码落到台账的生产者，等派单失败也写 gate 再加）。
  assert.deepEqual(new Set(Object.values(CODE_KIND)),
    new Set(['test', 'constraint', 'state', 'git']));
});

test('生产者真落盘：mergeWorkspace 被 USER_DRIFT 拒绝时把 gate.code 写进台账，成功合并后清掉', async () => {
  // 目的：钉死「闸码不是只写在回执里」——归因只读台账，不落盘就是死表。
  const repo = mkdtempSync(join(tmpdir(), 'cs-blame-gate-'));
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  const g = async (cmd) => {
    const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${cmd} => ${r.code} ${r.stderr}`);
  };
  try {
    await g('init -q -b main');
    await g('-c user.name=t -c user.email=t@t commit --allow-empty -q -m init');
    await g(`worktree add -q -b issue-92gate "${wt}"`);
    writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
    // #138：副本里的改动必须自己提交（合并只取已提交的 commit，不再替所有者快照）。
    {
      const c = await rc(`git -C "${wt}" add -A && git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m copy`, { timeoutMs: 60000 });
      if (c.code !== 0) throw new Error(`commit copy => ${c.code} ${c.stderr}`);
    }
    const issue = { id: '92gate', worktree: wt, write_scope: ['**'], review: { verdict: 'PASS', by: 'r1', at: new Date().toISOString() } };
    // 先让主工作树脏：漂移闸拒，拒之前必须把码写进台账。
    writeFileSync(join(repo, 'dirty.txt'), 'x\n');
    const drift = await mergeWorkspace({ issue, dir: repo, runCommand: rc });
    assert.equal(drift.ok, false);
    assert.equal(drift.code, 'USER_DRIFT');
    const stored = await getIssue(repo, '92gate');
    assert.equal(stored?.gate?.code, 'USER_DRIFT', '闸码必须落盘（否则 BLAME_TABLE 是死表）');
    assert.deepEqual(signalFromIssue(stored), { kind: 'git', code: 'USER_DRIFT' });
    // 主树干净后允许覆盖并成功合并：旧失败码必须被清掉，避免下次采集拿旧码误归因。
    const ok = await mergeWorkspace({ issue, dir: repo, runCommand: rc, allowDrift: true });
    assert.equal(ok.ok, true, `应合并成功：${JSON.stringify(ok)}`);
    const cleared = await getIssue(repo, '92gate');
    assert.equal(cleared?.gate?.code, undefined, '成功合并后旧 gate 必须清掉');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test('未映射码：blame unknown、blameSource unknown，条目仍入库', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, {
      rule: '新码的经验', repos: ['lib'], source: { issue: '92', role: 'worker' },
      signal: { kind: 'unknown', code: 'SOMETHING_NEW' }, blame: { role: 'unknown', stage: 'unknown', evidence: '', source: 'unknown' },
    });
    assert.deepEqual(item.blame, { role: 'unknown', stage: 'unknown', evidence: '', source: 'unknown' });
    assert.deepEqual(item.signal, { kind: 'unknown', code: 'SOMETHING_NEW' });
    assert.equal(item.invalidBlame, undefined);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('非法值/缺证据：invalidBlame 非空、条目仍入库、audit 报出来', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, {
      rule: '归因写错了的经验', repos: ['lib'],
      source: { issue: '92', role: 'worker' },
      blame: { role: 'someone', stage: 'planning', evidence: '', source: 'asserted' },
    });
    assert.match(item.invalidBlame, /不在闭集/);
    const noEv = await addKnowledge(ws, { rule: '缺证据的经验', repos: ['web'], blame: { role: 'lead', stage: 'dispatch', evidence: '', source: 'asserted' } });
    assert.match(noEv.item.invalidBlame, /缺证据/);
    const audit = await auditKnowledge(ws);
    assert.equal(audit.invalidBlame.length, 2);
    assert.ok(audit.invalidBlame.some((b) => b.id === item.id));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('归一化往返：写入后读回 blame/signal 仍在（防白名单漏项）', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, {
      rule: '往返经验', repos: ['lib'], source: { issue: '92', role: 'worker' },
      blame: { role: 'lead', stage: 'dispatch', evidence: '同一副本两个会话', source: 'asserted' },
      signal: { kind: 'git', code: 'WORKTREE_UNMERGED' },
    });
    const back = (await listKnowledge(ws, { blame: 'lead' })).items[0];
    assert.deepEqual(back.blame, item.blame);
    assert.deepEqual(back.signal, item.signal);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('存量回填：按 source[].role 派生 implied；audit 报 unknownShare 与 byBlame', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '旧 worker 条目', repos: ['lib'], source: { issue: '1', role: 'worker' } });
    await addKnowledge(ws, { rule: '旧 main 条目', repos: ['lib'], source: { issue: '2', role: 'main' } });
    await addKnowledge(ws, { rule: '旧 reviewer 条目', repos: ['lib'], source: { issue: '3', role: 'reviewer' } });
    await addKnowledge(ws, { rule: '没角色条目', repos: ['lib'], source: { issue: '4' } });
    const store = (await listKnowledge(ws)).items;
    assert.equal(store[3].blame.source, 'implied', '回填不是 derived（#92 变更：四值闭集）');
    assert.deepEqual([store.find((x) => x.rule === '旧 worker 条目').blame.role,
      store.find((x) => x.rule === '旧 main 条目').blame.role,
      store.find((x) => x.rule === '旧 reviewer 条目').blame.role], ['implementer', 'lead', 'reviewer']);
    const audit = await auditKnowledge(ws);
    assert.equal(audit.unknownShare, 0.25, '没角色的那条归不出来');
    assert.equal(audit.byBlame['implementer/implement'], 1);
    assert.equal(audit.byBlame['lead/dispatch'], 1);
    assert.equal(audit.byBlame['unknown/unknown'], 1);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('merge 升级：老条目 implied 被这次采集的 asserted/signal 顶掉', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '同文经验', repos: ['lib'], source: { issue: '1', role: 'worker' } });
    const { item } = await addKnowledge(ws, {
      rule: '同文经验', repos: ['lib'], source: { issue: '2', role: 'worker' },
      blame: { role: 'lead', stage: 'dispatch', evidence: 'lead 手动叫醒了原实现者', source: 'asserted' },
    });
    assert.equal(item.blame.source, 'asserted');
    assert.equal(item.hits, 1);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('blameFromSignal：表内查表、表外 unknown、无码不归', () => {
  assert.deepEqual(blameFromSignal({ code: 'USER_DRIFT' }), { role: 'lead', stage: 'merge', evidence: '', source: 'signal' });
  assert.deepEqual(blameFromSignal({ code: 'NOPE_NEW' }), { role: 'unknown', stage: 'unknown', evidence: '', source: 'unknown' });
  assert.equal(blameFromSignal({}), undefined);
  assert.equal(blameFromSignal(undefined), undefined);
});

test('升格门槛：lead/gate/unknown 都不入选；confirmed implementer 入选；implied/无效归因不入选', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '流程教训', repos: ['lib'], nongate: '机器判不了', source: [{ issue: '70', role: 'worker' }, { issue: '72', role: 'worker' }], blame: { role: 'lead', stage: 'dispatch', evidence: '', source: 'signal' } });
    await addKnowledge(ws, { rule: '环境教训', repos: ['lib'], nongate: '机器判不了', source: [{ issue: '71', role: 'worker' }, { issue: '73', role: 'worker' }], blame: { role: 'gate', stage: 'test', evidence: '', source: 'signal' } });
    await addKnowledge(ws, { rule: '没归出来的教训', repos: ['lib'], nongate: '机器判不了', source: [{ issue: '74', role: 'x' }, { issue: '75', role: 'y' }] });
    await addKnowledge(ws, { rule: 'implied 待确认', repos: ['lib'], nongate: '机器判不了', source: [{ issue: '76', role: 'worker' }, { issue: '77', role: 'worker' }] });
    await addKnowledge(ws, { rule: '实现者教训', repos: ['lib'], nongate: '机器判不了', source: [{ issue: '76', role: 'worker' }, { issue: '77', role: 'worker' }], blame: { role: 'implementer', stage: 'implement', evidence: '复盘确认', source: 'asserted' } });
    const cands = await promotionCandidates(ws);
    assert.deepEqual(cands.map((c) => c.rule), ['实现者教训']);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('promote op：lead 归因 → NOT_CANDIDATE（带原因），不写台账', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, {
      rule: '两个会话同写一个副本', repos: ['lib'], nongate: '判据看不到谁在同时写',
      source: [{ issue: '90', role: 'main' }, { issue: '91', role: 'main' }],
    });
    const tools = createTools({ workDir: () => ws, isAuthorizedWorkspace: () => true, config: {} });
    const res = await tools.opRegistry.run('promote', { work: ws, knowledge: item.id }, { dir: ws, exec });
    assert.equal(res.ok, false);
    assert.equal(res.data?.code, 'NOT_CANDIDATE');
    assert.match(res.text, /lead\/dispatch/);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('合并闸真实形态：issue.gate={code,verdict} → signal → signal 归因落库', async () => {
  const ws = tmpWs();
  try {
    // 模拟 lib/concerto-gates-merge.js:323 `recordGate` 的落盘形态。
    const gateIssue = { gate: { at: 'now', code: 'TEST_FAILED', verdict: 'FAIL' } };
    const sig = signalFromIssue(gateIssue);
    assert.deepEqual(sig, { kind: 'test', code: 'TEST_FAILED' });
    const { item } = await addKnowledge(ws, {
      rule: '测试闸真红过', repos: ['lib'], source: { issue: '92', role: 'worker' }, signal: sig,
    });
    assert.deepEqual(item.blame, { role: 'implementer', stage: 'test', evidence: '', source: 'signal' });
    const driftSig = signalFromIssue({ gate: { code: 'USER_DRIFT' } });
    assert.deepEqual(driftSig, { kind: 'git', code: 'USER_DRIFT' });
    assert.deepEqual(blameFromSignal(driftSig), { role: 'lead', stage: 'merge', evidence: '', source: 'signal' });
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('非法归因往返：写 → 读仍是「无归因 + invalidBlame」，不被洗成 implied，audit 不计 byBlame', async () => {
  const ws = tmpWs();
  try {
    const { item } = await addKnowledge(ws, {
      rule: '归因写错了的经验', repos: ['lib'],
      source: { issue: '92', role: 'worker' },
      blame: { role: 'someone', stage: 'planning', evidence: '', source: 'asserted' },
    });
    assert.ok(item.invalidBlame);
    // 读回（readKnowledge → normalizeItem 重跑 resolveBlame）。
    const back = (await listKnowledge(ws)).items[0];
    assert.equal(back.blame, undefined, '无效声明不许洗成另一种编造的归因');
    assert.ok(back.invalidBlame);
    const audit = await auditKnowledge(ws);
    assert.equal(audit.byBlame['implementer/implement'], undefined, '不进 byBlame');
    assert.equal(audit.unknownShare, 0, '也不算 unknownShare（invalidBlame 单独报）');
    assert.equal(audit.invalidBlame.length, 1);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('harvestAndStore 端到端：worker 报告 + 结算信号 → signal 落条目、blame 用声明', async () => {
  const ws = tmpWs();
  try {
    const res = await harvestAndStore(ws, {
      text: line('副本没提交完就被拆 @blame:lead/dispatch 结算钩子抢跑 #git'),
      issue: '92', role: 'worker',
      signal: signalFromIssue({ error: 'STASH_FAILED' }),
    });
    const it = res.items[0];
    assert.deepEqual(it.blame, { role: 'lead', stage: 'dispatch', evidence: '结算钩子抢跑', source: 'asserted' });
    assert.deepEqual(it.signal, { kind: 'git', code: 'STASH_FAILED' });
    assert.ok(it.tags.includes('git'));
    const back = (await listKnowledge(ws)).items[0];
    assert.deepEqual(back.blame, it.blame, '往返不丢 blame');
    assert.deepEqual(back.signal, it.signal, '往返不丢 signal');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
