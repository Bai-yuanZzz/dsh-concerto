// lib/concerto-plan.js — S7a 计划视图的数据接口（#267）。
//
// 纯函数：不读盘、不 spawn；时钟由调用方传（`now` 省略时才退化为 `Date.now()`，
// 只给顺手调用兜底，测试与面板一律显式传）。只有两份输入 ——
// 台账 issues 与 docs/implementation-plan.md 的文本，都由调用方读好传进来；
// 所以这里没有 tmpdir、没有宿主依赖，换画法也不用改。
//
// 形状定死在 docs/implementation-plan.md 的 `S7a-数据接口`：
//   { lanes, stages, tree } —— 面板三档（主线/支线/项目树）各吃一份，前端只管画。
//
// 明确不做：**不重算 rounds**（tree.issues 原样透传）。生长树的 rounds 归前端
// （web/src/pixel/growthTree.js 的 buildRounds），后端再算一份就是第二份实现，迟早漂。

export const DEFAULT_LANE = 'main';
export const LANE_MAX = 32;

const STAGE_ID = /^S\d+[a-z]?$/;
// 阶段标题：行首 h2 + `S<数字><可选小写字母>` + 空白 + 标题（`## S7b 子会话进度上报 + 心跳`）。
const STAGE_HEADING = /^##[ \t]+(S\d+[a-z]?)[ \t]+(\S.*?)[ \t]*$/;
// 标题里的阶段标记：`S7b 子会话…`；`S7bb` 不算（\b 挡住）。
const TITLE_STAGE = /^(S\d+[a-z]?)\b/;
const ACTIVE = new Set(['RUNNING', 'REVIEW', 'APPROVING', 'TRIAGING', 'PARKED']);

/** lane 归一化：只认 1..32 字符的非空字符串，其余一律 'main'（超长不截断——截断会让两条不同的线悄悄并成一条）。 */
export function normalizeLane(value) {
  if (typeof value !== 'string') return DEFAULT_LANE;
  const lane = value.trim();
  return lane && lane.length <= LANE_MAX ? lane : DEFAULT_LANE;
}

/** stage 归一化：只认 `S<数字><可选小写字母>`；不合法返回 ''（= 没有这个字段）。 */
export function normalizeStage(value) {
  if (typeof value !== 'string') return '';
  const stage = value.trim();
  return STAGE_ID.test(stage) ? stage : '';
}

/**
 * 从 implementation-plan.md 文本抽阶段标题。
 * 只认行首 `## S…`（`### S7a-数据接口` 是 h3 子标题，不算阶段）；同 id 只留第一条。
 * @param {string} markdown
 * @returns {{id: string, title: string}[]}
 */
export function parseStageHeadings(markdown) {
  const out = [];
  for (const line of String(markdown ?? '').split(/\r?\n/)) {
    const m = STAGE_HEADING.exec(line);
    if (!m || out.some((stage) => stage.id === m[1])) continue;
    out.push({ id: m[1], title: m[2].trim() });
  }
  return out;
}

/** 这条单属于哪个阶段：字段优先，其次标题开头；都没有 → null（不进任何阶段）。 */
function stageOfIssue(issue) {
  const field = normalizeStage(issue?.stage);
  if (field) return field;
  const m = TITLE_STAGE.exec(String(issue?.title ?? '').trim());
  return m ? m[1] : null;
}

const statusOf = (issue) => String(issue?.status ?? '').trim().toUpperCase();

/** ageH：updatedAt 优先，退化 createdAt；解析不出就是 null（不是 0 —— 0 会被读成「刚动过」）。 */
function ageHoursOf(issue, now) {
  const ts = Date.parse(String(issue?.updatedAt ?? issue?.createdAt ?? ''));
  if (!Number.isFinite(ts)) return null;
  return Math.max(0, Math.round((now - ts) / 3600000));
}

function lastProgressOf(issue) {
  const list = Array.isArray(issue?.progress) ? issue.progress : [];
  const tail = list.length ? String(list.at(-1)?.text ?? '').trim() : '';
  return tail || null;
}

function lanesOf(issues, now) {
  const map = new Map();
  for (const issue of issues) {
    const lane = normalizeLane(issue?.lane);
    if (!map.has(lane)) map.set(lane, { id: lane, title: lane === DEFAULT_LANE ? '主线' : lane, open: 0, done: 0, issues: [] });
    const group = map.get(lane);
    const status = statusOf(issue);
    if (status === 'DONE') group.done += 1;
    else if (status !== 'FAILED') group.open += 1;  // FAILED 既不算开放也不算完成
    group.issues.push({
      id: String(issue?.id ?? '').trim(),
      title: String(issue?.title ?? ''),
      status,
      lane,
      ageH: ageHoursOf(issue, now),
      lastProgress: lastProgressOf(issue),
    });
  }
  // main 永远排第一（面板第一档就是主线），其余按 id 字典序 —— 与台账落盘顺序无关。
  return [...map.values()].sort((a, b) => (
    a.id === DEFAULT_LANE ? -1 : b.id === DEFAULT_LANE ? 1 : a.id.localeCompare(b.id)
  ));
}

/**
 * 一个阶段标题该吃哪些单：精确 id + （只有纯父阶段如 `S4`）它的小写字母子阶段 `S4a`/`S4b`。
 * 子阶段各自的标题条目仍单独出现，所以父阶段是「汇总视图」而不是把子条目搬走。
 */
function relatedIssuesOf(rows, id) {
  const own = rows.get(id) ?? [];
  if (!/^S\d+$/.test(id)) return own;
  const children = [...rows.keys()]
    .filter((key) => key.startsWith(id) && key.length === id.length + 1 && /^[a-z]$/.test(key.slice(-1)))
    .sort();
  return children.length ? [...own, ...children.flatMap((key) => rows.get(key))] : own;
}

function stagesOf(issues, headings) {
  const rows = new Map();
  for (const issue of issues) {
    const stage = stageOfIssue(issue);
    if (!stage) continue;
    if (!rows.has(stage)) rows.set(stage, []);
    rows.get(stage).push(issue);
  }
  return (Array.isArray(headings) ? headings : []).map((heading) => {
    const related = relatedIssuesOf(rows, String(heading?.id ?? ''));
    let state = 'todo';
    if (related.some((issue) => ACTIVE.has(statusOf(issue)))) state = 'doing';
    else if (related.length && related.every((issue) => statusOf(issue) === 'DONE')) state = 'done';
    return {
      id: String(heading?.id ?? ''),
      title: String(heading?.title ?? ''),
      state,
      issues: related.map((issue) => ({
        id: String(issue?.id ?? '').trim(),
        title: String(issue?.title ?? ''),
        status: statusOf(issue),
      })),
    };
  });
}

/**
 * 一次算出三档数据。
 * @param {{ issues?: object[], headings?: {id:string,title:string}[], now?: number }} input
 * @returns {{ lanes: object[], stages: object[], tree: { issues: object[] } }}
 */
export function planOf({ issues, headings, now } = {}) {
  const list = Array.isArray(issues) ? issues : [];
  // 只在调用方省略 now 时取真实时钟（兜底，不是默认路径）。
  const at = Number.isFinite(now) ? now : Date.now();
  return {
    lanes: lanesOf(list, at),
    stages: stagesOf(list, headings),
    tree: { issues: list },
  };
}

// ---- 自检 ----
const isDirectRun = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('concerto-plan.js');
if (isDirectRun) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-plan demo FAIL: ${msg}`); };
  const now = Date.parse('2026-12-12T12:00:00Z');

  // 标题解析：只认 h2，h3 与同 id 重复都不算
  {
    const headings = parseStageHeadings([
      '# 计划',
      '## S1 记忆层地基（#21）',
      '### S7a-数据接口（形态无关）',
      '## S7a 计划视图',
      '## S7a 重复的一条',
      '## 风险与对策',
    ].join('\n'));
    assert(JSON.stringify(headings.map((h) => h.id)) === '["S1","S7a"]', `headings = ${JSON.stringify(headings)}`);
    assert(headings[1].title === '计划视图', `title trimmed, got ${headings[1].title}`);
  }

  // lanes：同 lane 两单（一 RUNNING 一 DONE），尾条 progress 当 lastProgress
  {
    const plan = planOf({
      issues: [
        { id: '1', title: 'S7a 计划视图', status: 'RUNNING', lane: 'ui', progress: [{ at: 'a', text: '首条' }, { at: 'b', text: ' 尾条 ' }], updatedAt: '2026-12-12T10:00:00Z' },
        { id: '2', title: '别的单', status: 'DONE' },
        { id: '3', title: '挂了', status: 'FAILED' },
      ],
      headings: [{ id: 'S7a', title: '计划视图' }],
      now,
    });
    assert(plan.lanes[0].id === 'main', 'main first');
    assert(plan.lanes[0].open === 0 && plan.lanes[0].done === 1, `main counts, got ${JSON.stringify(plan.lanes[0])}`);
    const ui = plan.lanes[1];
    assert(ui.open === 1 && ui.done === 0 && ui.title === 'ui', `ui lane, got ${JSON.stringify(ui)}`);
    assert(ui.issues[0].lastProgress === '尾条', `tail progress, got ${ui.issues[0].lastProgress}`);
    assert(ui.issues[0].ageH === 2, `ageH from updatedAt, got ${ui.issues[0].ageH}`);
    assert(plan.stages[0].state === 'doing', 'RUNNING 单 ⇒ doing');
    assert(plan.tree.issues.length === 3, 'tree 原样透传');
    assert(plan.tree.rounds === undefined, 'tree 不加 rounds（前端算）');
  }

  // 状态推导：全 DONE ⇒ done；无关联 ⇒ todo
  {
    const plan = planOf({
      issues: [{ id: '1', title: 'S1 甲', status: 'DONE' }, { id: '2', status: 'DONE', stage: 'S2' }],
      headings: [{ id: 'S1', title: '甲' }, { id: 'S2', title: '乙' }, { id: 'S3', title: '丙' }],
      now,
    });
    assert(plan.stages[0].state === 'done' && plan.stages[1].state === 'done' && plan.stages[2].state === 'todo',
      `states = ${JSON.stringify(plan.stages.map((s) => s.state))}`);
  }

  // 父阶段汇总子阶段：S4 吃 S4a/S4b 的单，S40 不算（末字符必须是小写字母）
  {
    const plan = planOf({
      issues: [
        { id: '1', status: 'DONE', stage: 'S4a' },
        { id: '2', status: 'DONE', stage: 'S4b' },
        { id: '3', status: 'RUNNING', stage: 'S40' },
      ],
      headings: [{ id: 'S4', title: '父阶段' }],
      now,
    });
    assert(plan.stages[0].state === 'done' && plan.stages[0].issues.length === 2,
      `父阶段汇总子阶段, got ${JSON.stringify(plan.stages[0])}`);
  }

  // 关联优先级：字段 > 标题
  {
    const plan = planOf({
      issues: [{ id: '1', title: 'S7b 子会话进度上报', status: 'DONE', stage: 'S7a' }],
      headings: [{ id: 'S7a', title: 'a' }, { id: 'S7b', title: 'b' }],
      now,
    });
    assert(plan.stages[0].issues.length === 1 && plan.stages[1].issues.length === 0, 'stage 字段优先于标题');
  }

  // 归一化
  {
    assert(normalizeLane(123) === 'main' && normalizeLane('  ') === 'main', 'lane 非字符串/空 ⇒ main');
    assert(normalizeLane('x'.repeat(40)) === 'main' && normalizeLane('x'.repeat(LANE_MAX)) === 'x'.repeat(LANE_MAX), 'lane 超 32 ⇒ main，32 以内原样');
    // `S7x` 是合法形状（正则 `^S\d+[a-z]?$` 收任意一个小写字母），非法样本用 `S7ab`/`X7a`。
    assert(normalizeStage('S7ab') === '' && normalizeStage('X7a') === '' && normalizeStage('S7a') === 'S7a'
      && normalizeStage(' S7 ') === 'S7', 'stage 归一化');
  }

  console.log('concerto-plan: demo OK');
}
