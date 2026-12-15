/**
 * #267：`lib/concerto-plan.js` 的计划视图数据接口。
 *
 * 这些用例守的是「形状」与「推导」，不是画法：
 *   - lanes 的 open/done 计数、lastProgress 取尾条、ageH 由传入的时钟算；
 *   - stages 的 state 三分支（doing / done / todo）与关联优先级（stage 字段 > 标题开头）；
 *   - lane/stage 归一化（非法值不落地，别把 '123' 当支线名）；
 *   - tree 原样透传、不重算 rounds；planOf 不读盘（用例里不建临时目录也能跑，传参即是全部输入）。
 *
 * 跑法：`node test/concerto-plan.test.mjs`（同进程；不需要 --test）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import './helpers/coordinate-home.mjs';
import { LANE_MAX, parseStageHeadings, planOf } from '../lib/concerto-plan.js';
import { planOp } from '../lib/tools-op.js';
import { buildConcertoTool } from '../lib/tools-concerto.js';
import { normalizeIssue } from '../lib/concerto-intake.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const headings = (...ids) => ids.map((id) => ({ id, title: `${id} 标题` }));

test('#267 形状：同 lane 两单（RUNNING + DONE）⇒ open 1 / done 1，lastProgress 取尾条', () => {
  const plan = planOf({
    issues: [
      {
        id: '1',
        title: 'S7a 计划视图',
        status: 'RUNNING',
        lane: 'ui',
        progress: [{ at: 'a', text: '首条' }, { at: 'b', text: ' 尾条 ' }],
        updatedAt: '2026-12-12T10:00:00Z',
      },
      { id: '2', title: '别的单', status: 'DONE', lane: 'ui' },
    ],
    headings: headings('S7a'),
    now: NOW,
  });
  const ui = plan.lanes.find((lane) => lane.id === 'ui');
  assert.ok(ui, `ui lane 应在：${JSON.stringify(plan.lanes.map((l) => l.id))}`);
  assert.equal(ui.open, 1);
  assert.equal(ui.done, 1);
  // 取尾条：改坏成取首条（progress[0]）这里就红。
  assert.equal(ui.issues[0].lastProgress, '尾条');
  assert.notEqual(ui.issues[0].lastProgress, '首条');
  // ageH 由调用方传的时钟算（updatedAt 10:00Z → 12:00Z = 2h），不读系统时间。
  assert.equal(ui.issues[0].ageH, 2);
  assert.equal(ui.issues[1].lastProgress, null, '没有 progress ⇒ null，不是空串');
});

test('#267 main 永远排第一；FAILED 既不算开放也不算完成', () => {
  const plan = planOf({
    issues: [
      { id: '1', status: 'READY', lane: 'beta' },
      { id: '2', status: 'FAILED' },
      { id: '3', status: 'DONE' },
    ],
    now: NOW,
  });
  assert.equal(plan.lanes[0].id, 'main');
  assert.equal(plan.lanes[0].open, 0, 'FAILED 不计入 open');
  assert.equal(plan.lanes[0].done, 1);
});

test('#267 阶段三分支：doing / done / todo', () => {
  const doing = planOf({
    issues: [{ id: '1', status: 'RUNNING', stage: 'S7a' }, { id: '2', status: 'DONE', stage: 'S7a' }],
    headings: headings('S7a'),
    now: NOW,
  });
  assert.equal(doing.stages[0].state, 'doing');
  // REVIEW / APPROVING 也算在做
  for (const status of ['REVIEW', 'APPROVING']) {
    const one = planOf({ issues: [{ id: '1', status, stage: 'S7a' }], headings: headings('S7a'), now: NOW });
    assert.equal(one.stages[0].state, 'doing', `${status} 应算 doing`);
  }
  const done = planOf({
    issues: [{ id: '1', status: 'DONE', stage: 'S7a' }, { id: '2', status: 'DONE', stage: 'S7a' }],
    headings: headings('S7a'),
    now: NOW,
  });
  assert.equal(done.stages[0].state, 'done');
  const todo = planOf({ issues: [{ id: '1', status: 'DONE', stage: 'S7b' }], headings: headings('S7a'), now: NOW });
  assert.equal(todo.stages[0].state, 'todo', '没有关联单 ⇒ todo（不是「全部 DONE」的空胜利）');
  const empty = planOf({ issues: [], headings: headings('S1'), now: NOW });
  assert.equal(empty.stages[0].state, 'todo');
});

test('#267 关联优先级：stage 字段 > 标题开头', () => {
  const plan = planOf({
    issues: [{ id: '1', title: 'S7b 子会话进度上报', status: 'DONE', stage: 'S7a' }],
    headings: headings('S7a', 'S7b'),
    now: NOW,
  });
  const byId = Object.fromEntries(plan.stages.map((stage) => [stage.id, stage]));
  assert.equal(byId.S7a.issues.length, 1, 'stage 字段说了算');
  assert.equal(byId.S7b.issues.length, 0, '标题里的 S7b 不抢');
});

test('#267 标题兜底：没有 stage 字段时按标题开头的 S 号归阶段；S7bb 不算', () => {
  const plan = planOf({
    issues: [
      { id: '1', title: 'S7b 子会话进度上报 + 心跳', status: 'RUNNING' },
      { id: '2', title: 'S7bb 不是阶段号', status: 'RUNNING' },
    ],
    headings: headings('S7b'),
    now: NOW,
  });
  assert.deepEqual(plan.stages[0].issues.map((issue) => issue.id), ['1']);
});

test('#267 parseStageHeadings：只认行首 `## S…`，h3 子标题与重复 id 不算', () => {
  const parsed = parseStageHeadings([
    '# 计划',
    '## S1 记忆层地基（#21）',
    '### S7a-数据接口（形态无关）',
    '## S7a 计划视图',
    '## S7a 又一条',
    '## 风险与对策',
  ].join('\n'));
  assert.deepEqual(parsed.map((stage) => stage.id), ['S1', 'S7a']);
  assert.equal(parsed[1].title, '计划视图');
  assert.deepEqual(parseStageHeadings(''), []);
  assert.deepEqual(parseStageHeadings(null), []);
});

test('#267 lane 归一化：数字 / 空 / 超长 ⇒ main；stage 不合法 ⇒ 字段不落', () => {
  for (const lane of [123, '', '   ', 'x'.repeat(LANE_MAX + 1), null]) {
    const { issue } = normalizeIssue({ id: '1', lane });
    assert.equal(issue.lane, 'main', `lane=${JSON.stringify(lane)} 应归 main`);
  }
  assert.equal(normalizeIssue({ id: '1', lane: ' ui ' }).issue.lane, 'ui', 'trim 后保留');

  for (const stage of ['S7ab', 'X7a', 'S', 's7a', 7, '']) {
    const { issue } = normalizeIssue({ id: '1', stage });
    assert.equal('stage' in issue, false, `stage=${JSON.stringify(stage)} 应整条丢掉，不落空串`);
  }
  assert.equal(normalizeIssue({ id: '1', stage: ' S7a ' }).issue.stage, 'S7a');
});

// set lane/stage 是普通字段写入：既不能连带改 status，也不能碰 report/review。
async function ledgerRow(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'plan-set-'));
  await upsertIssue(dir, { id: '1', title: 't', status: 'RUNNING', report: 'r', review: { verdict: 'PASS' }, ...extra });
  return dir;
}

const setDeps = { runCommand: () => ({ code: 1 }), resolveIssueDir: (dir) => dir, trackConcertoChild: () => {}, executorFor: () => null };

test('#267 set lane/stage 不牵动 report / status / review', async () => {
  const dir = await ledgerRow();
  const out = await setAction({ deps: setDeps, args: { id: '1', lane: ' ui ', stage: ' S7a ' }, exec: { agent: { id: 'lead' } }, dir });
  assert.equal(out.ok, undefined, JSON.stringify(out));
  const row = await getIssue(dir, '1');
  assert.equal(row.lane, 'ui', 'lane 落地并 trim');
  assert.equal(row.stage, 'S7a');
  assert.equal(row.status, 'RUNNING', 'status 不被牵动');
  assert.equal(row.report, 'r');
  assert.equal(row.review.verdict, 'PASS');
});

test('#267 set stage 不合法 ⇒ 拒绝且不落任何字段', async () => {
  const dir = await ledgerRow();
  const out = await setAction({ deps: setDeps, args: { id: '1', lane: 'ui', stage: 'S7ab' }, exec: { agent: { id: 'lead' } }, dir });
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.match(out.report, /stage 只接受/);
  const row = await getIssue(dir, '1');
  assert.equal(row.stage, undefined, '整条拒绝：stage 不落');
  assert.equal(row.lane, undefined, '同一次调用的 lane 也不落（不留半成品）');
});

test('#267 父阶段汇总子阶段：S4 吃 S4a/S4b 的单，子阶段条目仍各自出现，S40 不算', () => {
  const plan = planOf({
    issues: [
      { id: '1', status: 'DONE', stage: 'S4a' },
      { id: '2', status: 'DONE', stage: 'S4b' },
      { id: '3', status: 'RUNNING', stage: 'S40' },
    ],
    headings: headings('S4', 'S4a'),
    now: NOW,
  });
  const byId = Object.fromEntries(plan.stages.map((stage) => [stage.id, stage]));
  assert.equal(byId.S4.state, 'done', 'S4a/S4b 全 DONE ⇒ 父阶段 done');
  assert.deepEqual(byId.S4.issues.map((issue) => issue.id), ['1', '2'], 'S40 不进 S4（末字符必须是小写字母）');
  assert.equal(byId.S4a.issues.length, 1, '子阶段条目仍保留自己的单');
  // 任一子阶段在做 ⇒ 父阶段 doing
  const doing = planOf({
    issues: [{ id: '1', status: 'DONE', stage: 'S4a' }, { id: '2', status: 'RUNNING', stage: 'S4c' }],
    headings: headings('S4'),
    now: NOW,
  });
  assert.equal(doing.stages[0].state, 'doing');
});

test('#267 两入口一致：concerto action=plan 与 code_op plan 对同一台账同长度', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-both-'));
  await mkdir(join(dir, 'docs'), { recursive: true });
  await writeFile(join(dir, 'docs', 'implementation-plan.md'), '## S7a 计划视图\n## S7b 心跳\n', 'utf8');
  await upsertIssue(dir, { id: '1', title: 'S7a 甲', status: 'RUNNING' });

  const concerto = buildConcertoTool({ workDir: () => dir });
  const enumValues = concerto.parameters.properties.action.enum;
  assert.ok(enumValues.includes('plan'), `concerto 参数表要收 plan：${JSON.stringify(enumValues)}`);
  assert.match(concerto.description, /\*\*plan\*\*/, '操作表文案里要有 plan，否则模型不知道它能调');

  const viaConcerto = await concerto.execute({ action: 'plan' }, {});
  assert.match(viaConcerto.report, /计划视图/, `concerto 路由可达：${viaConcerto.report}`);
  const viaOp = await planOp({ action: 'view' }, { dir });
  assert.equal(viaConcerto.data.lanes.length, viaOp.data.lanes.length);
  assert.equal(viaConcerto.data.stages.length, viaOp.data.stages.length);
  assert.equal(viaConcerto.data.stages.length, 2, '两个入口都读同一份 implementation-plan.md');
});

test('#267 tree 原样透传：不加 rounds，条数等于传入', () => {
  const issues = [{ id: '1', status: 'DONE' }, { id: '2', status: 'READY' }];
  const plan = planOf({ issues, headings: [], now: NOW });
  assert.equal(plan.tree.issues.length, issues.length);
  assert.equal(plan.tree.rounds, undefined, 'rounds 归前端（growthTree.buildRounds），后端不重算');
  // 非数组输入不抛：面板拿到的永远是三档结构。
  assert.deepEqual(planOf({}).tree.issues, []);
});
