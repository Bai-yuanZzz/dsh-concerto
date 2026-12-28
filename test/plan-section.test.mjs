/**
 * #96 任务书强制 `## 怎么做` 段：
 * - 纯函数判定（缺失/空段/占位话拒；全角空格、### 子标题不影响）
 * - submit/dispatch 入口拒单码 BODY_NO_PLAN（历史单不回写，审校/审计任务书由插件铸、豁免）
 * - 派单任务书原样带上这一段；审校任务书含「偏离」判据并引用计划原文
 */
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 把 marks.json 落盘目录挪到临时目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planSectionOf, planPathsOf, planWithinScope, planWaiversOf } from '../lib/concerto-intake.js';
import { createTools } from '../lib/tools.js';
import { createWatcher } from '../lib/watcher.js';
import { buildReviewPrompt } from '../lib/concerto-review.js';
import { upsertIssue } from '../lib/concerto-store.js';

const PLAN = '## 怎么做\n1. 先读 lib/x.js，改 y。\n2. 只改 lib/x.js 与 test/x.test.mjs。';

test('planSectionOf：缺段/空段/占位话拒，正常段取到下一个 h2 为止', () => {
  assert.equal(planSectionOf('## 问题\n只有问题').ok, false);
  assert.equal(planSectionOf('## 怎么做\n\n## 验收\nx').ok, false);
  assert.equal(planSectionOf('## 怎么做\n照上面做。').ok, false);
  const ok = planSectionOf(`## 要求\nx\n\n${PLAN}\n\n### 容易错\n只改一处\n\n## 验收\ny`);
  assert.equal(ok.ok, true);
  assert.match(ok.text, /容易错/, '### 子标题留在计划段内');
  assert.doesNotMatch(ok.text, /## 验收/, '到下一个 h2 截止');
  assert.equal(planSectionOf('##\u3000怎么做\n先读文件再动手，只改一处。').ok, true, '全角空格不绕过');
  // 围栏里的同名字样是示例，不算段标题；围栏里的 h2 也不截断计划段（#100）。
  assert.equal(
    planSectionOf('## 问题\n示例：\n```md\n## 怎么做\n1. 先读文件。\n```\n\n## 验收\nx').ok, false,
    '围栏里的 ## 怎么做 不是施工单',
  );
  const fenced = planSectionOf('## 怎么做\n1. 第一步。\n\n```md\n## 验收\n示例\n```\n\n## 验收\n真验收');
  assert.equal(fenced.ok, true);
  assert.match(fenced.text, /示例/, '围栏内的 h2 留在计划段内');
  assert.doesNotMatch(fenced.text, /真验收/, '围栏外的 h2 才截止');
  const tilde = planSectionOf('## 怎么做\n1. 第一步。\n\n~~~\n## 验收\n示例\n~~~\n\n## 验收\n真验收');
  assert.doesNotMatch(tilde.text, /真验收/, '~~~ 围栏同样生效');
  // #223：标题尾巴带一对括注也算计划段（写单的人习惯加副题）；括注以外不放宽。
  const paren = planSectionOf('## 怎么做（四小块，各自带反证）\n1. 先读文件。\n\n## 验收\nx');
  assert.equal(paren.ok, true, `带括注的标题应通过：${JSON.stringify(paren)}`);
  assert.match(paren.text, /先读文件/);
  assert.equal(planSectionOf('## 怎么做参考\n先读文件再动手，只改一处。').ok, false, '`## 怎么做参考` 仍是别的段');
  assert.equal(planSectionOf('## 怎么做（参考）\n照上面做。').ok, false, '带括注 + 占位话仍拒');
});

function makeHarness(dir, extra = {}) {
  const ctx = { get: () => null };
  return createTools({
    ctx, config: {}, workDir: () => dir, ensureConcerto: async () => {},
    resolveIssueDir: () => dir,
    makeSemanticRoute: async () => null,
    executorFor: () => undefined,
    buildIssuePrompt: () => '干活',
    rulesForRole: () => '',
    makeMemoryFor: () => undefined,
    trackConcertoChild: () => {},
    loadSessionGithub: async () => ({ repo: '', autoMerge: false }),
    ...extra,
  });
}

test('submit 缺 `## 怎么做` 拒单，机器码 BODY_NO_PLAN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-plan-gate-'));
  try {
    const { concertoTool } = makeHarness(dir);
    const res = await concertoTool.execute(
      { action: 'submit', id: '9601', title: 't', folders: ['lib'], body: '## 问题\n只有问题，没有施工单。' },
      { agent: { id: 'test-parent' } },
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'BODY_NO_PLAN', JSON.stringify(res));
    assert.match(res.report, /## 怎么做/);
    const empty = await concertoTool.execute(
      { action: 'submit', id: '9602', title: 't', folders: ['lib'], body: '## 怎么做\n   \n## 验收\nx' },
      { agent: { id: 'test-parent' } },
    );
    assert.equal(empty.code, 'BODY_NO_PLAN');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('派单任务书原样带上 `## 怎么做`（不丢段、不截断）', () => {
  const watcher = createWatcher({ ctx: { get: () => null }, config: {} });
  const prompt = watcher.buildIssuePrompt({ id: '96', title: 't', body: `## 问题\nx\n\n${PLAN}` });
  assert.ok(prompt.includes(PLAN), prompt);
});

test('审校任务书含偏离判据，并引用计划原文', async () => {
  const prompt = await buildReviewPrompt({
    dir: process.cwd(),
    issueId: '96',
    issue: { title: 't', body: `## 问题\nx\n\n${PLAN}` },
    worktree: join(process.cwd(), '.Concerto', 'worktrees', 'issue-96'),
  });
  assert.match(prompt, /偏离/, prompt);
  assert.match(prompt, /## 怎么做/);
  assert.ok(prompt.includes('只改 lib/x.js 与 test/x.test.mjs'), '计划原文进任务书');
});

test('审校任务书对历史单（无计划段）不炸', async () => {
  const prompt = await buildReviewPrompt({
    dir: process.cwd(), issueId: '1', issue: { title: 'old', body: '## 问题\nx' }, worktree: process.cwd(),
  });
  assert.match(prompt, /偏离/);
});

test('谁走闸谁不走：dispatch worker 缺段拒；reviewer 豁免；历史单可读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-plan-dispatch-'));
  const git = (...argv) => execFileSync('git', argv, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    git('init', '-q');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const { concertoTool } = makeHarness(dir);
    const bare = '## 问题\n没有施工单。';

    const worker = await concertoTool.execute(
      { action: 'dispatch', id: '9603', title: 't', folders: ['lib'], body: bare },
      { agent: { id: 'test-parent' } },
    );
    assert.equal(worker.code, 'BODY_NO_PLAN', JSON.stringify(worker));

    const reviewer = await concertoTool.execute(
      { action: 'dispatch', id: '9604', title: 't', folders: ['lib'], body: bare, role: 'reviewer' },
      { agent: { id: 'root-1', session: { header: { id: 'root-1' } } } },
    );
    // 真跑通：reviewer 越过施工单闸继续走到后段（这里停在执行器缺席，不是 BODY_NO_PLAN）——
    // 旧用例靠 harness 漏注入 resolveIssueDir 抛错通过，闸有没有生效其实没验。
    assert.notEqual(reviewer.code, 'BODY_NO_PLAN', `reviewer 不该被施工单闸拦下：${JSON.stringify(reviewer)}`);
    assert.match(String(reviewer.report ?? ''), /没有可用执行器/, `reviewer 应越过闸走到后段：${JSON.stringify(reviewer)}`);

    // 历史单（无该段）读取不炸：判定只返回 reason，不抛
    const old = planSectionOf(bare);
    assert.equal(old.ok, false);
    assert.equal(typeof old.reason, 'string');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #123：dispatch 只传 id 时，台账里已有的完整记录（submit 落 READY 的那行）必须当底 ——
// 否则 body/title/folders/write_scope/declaredDeletes/caps/tags 全按缺失值走，
// 正文为空就误判 BODY_NO_PLAN。
test('#123 dispatch 只传 id：台账正文/字段兜底，显式 body 优先，兜不到仍拒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-dispatch-ledger-base-'));
  const git = (...argv) => execFileSync('git', argv, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  const captured = [];
  const executor = {
    adapter: 'fake',
    caps: {},
    list: async () => ({}),
    isLive: () => false,
    // #174：老会话「判不出死活」现在一律拒（缺 E1/E2 不当死亡证据）。本用例要验的是
    // 正文兜底，所以让假执行器明说结束 → DEAD → 走 rebind 开新会话。
    liveness: async () => 'dead',
    start: async (spec) => { captured.push(String(spec?.prompt ?? '')); return { childId: `fake-w-${captured.length}` }; },
    send: async () => {},
  };
  try {
    git('init', '-q', '-b', 'main');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    // buildIssuePrompt 走真实口径：任务书里带 issue.body（这样能看出底来自台账还是 args）
    const { concertoTool } = makeHarness(dir, {
      executorFor: () => executor,
      buildIssuePrompt: (issue) => `${issue?.title ?? ''}\n${issue?.body ?? ''}`,
    });
    const parent = { agent: { id: 'root-1', session: { header: { id: 'root-1' } } } };
    await upsertIssue(dir, {
      id: '12301', title: '台账标题', folders: ['lib'], tags: ['gate'], body: `## 问题\nx\n\n${PLAN}`,
    });

    // ① 只传 id → 不拒，任务书里是台账正文
    const first = await concertoTool.execute({ action: 'dispatch', id: '12301' }, parent);
    assert.match(String(first.report ?? ''), /子会话/, `只传 id 应派成功：${JSON.stringify(first)}`);
    assert.ok(captured[0]?.includes('只改 lib/x.js 与 test/x.test.mjs'), `台账正文进任务书：${captured[0]}`);
    assert.match(captured[0], /台账标题/, '台账 title 也兜上了（不被空值覆盖）');

    // ② 显式传新 body → 用新的，不能被台账反过来盖掉
    const second = await concertoTool.execute({
      action: 'dispatch', id: '12301', body: '## 问题\ny\n\n## 怎么做\n1. 新计划 NEWPLAN。',
    }, parent);
    assert.match(String(second.report ?? ''), /子会话/, `带新 body 应派成功：${JSON.stringify(second)}`);
    assert.ok(captured[1]?.includes('新计划 NEWPLAN'), `显式 body 优先：${captured[1]}`);
    assert.ok(!captured[1]?.includes('只改 lib/x.js 与 test/x.test.mjs'), '台账旧正文不能回盖显式 body');

    // ③ 台账没有该 id + 只传 id → 仍 BODY_NO_PLAN（不许因为兜不到就 fail-open）
    const third = await concertoTool.execute({ action: 'dispatch', id: '12399' }, parent);
    assert.equal(third.code, 'BODY_NO_PLAN', JSON.stringify(third));
    assert.equal(captured.length, 2, '被拒的单不许派出子会话');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #270：施工单点名的路径必须落在本单 write_scope 内 —— 只认反引号里的显式路径，
// 散文与命令不算；`path:12` 剥行号；显式 `不在写域：`path`（理由）` 放行但回执记警告。
test('#270 planPathsOf / planWithinScope / planWaiversOf：只抽反引号路径，越界可判，豁免要理由', () => {
  assert.deepEqual(
    planPathsOf('改 `lib/a.js:12-14`、`test/a.test.mjs`、`docs/x.md`、`scripts/x.mjs` 与 `CHANGELOG.md`'),
    ['lib/a.js', 'test/a.test.mjs', 'docs/x.md', 'scripts/x.mjs', 'CHANGELOG.md'],
  );
  assert.deepEqual(planPathsOf('散文里的 lib/a.js 不算；`npm test`、`path:line`、`<id>`、`a(i)` 也不算'), []);
  // 剥行号后按路径判（alias 写域也要认）：`lib/a.js:12` → lib/a.js
  assert.equal(planWithinScope(planPathsOf('改 `lib/a.js:12`'), ['lib/a.js']).ok, true);
  const out = planWithinScope(['lib/a.js', 'docs/x.md'], ['docs/**']);
  assert.equal(out.ok, false);
  assert.deepEqual(out.outside, ['lib/a.js']);
  assert.equal(planWithinScope(planPathsOf('改 `lib/a.js`'), [], []).ok, false, '空写域 ⇒ 越界');
  assert.deepEqual(planWaiversOf('不在写域：`lib/a.js`（历史遗留）'), ['lib/a.js']);
  assert.deepEqual(planWaiversOf('不在写域：`lib/a.js`（）'), [], '理由为空不算放行');
  assert.deepEqual(planWaiversOf('不在写域：`lib/a.js`'), [], '没有括号说明不算放行');
  assert.equal(
    planWithinScope(['lib/a.js'], ['docs/**'], planWaiversOf('不在写域：`lib/a.js`（历史遗留）')).ok,
    true,
  );
});

function gitRepo(dir) {
  const git = (...argv) => execFileSync('git', argv, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
}

test('#270 施工单越界 → BODY_PLAN_OUT_OF_SCOPE（回执列出越界路径与当前写域）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-plan-scope-'));
  try {
    const { concertoTool } = makeHarness(dir);
    const res = await concertoTool.execute(
      { action: 'submit', id: '27001', title: 't', folders: ['docs'], body: '## 怎么做\n1. 只改 `lib/x.js`。' },
      { agent: { id: 'test-parent' } },
    );
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'BODY_PLAN_OUT_OF_SCOPE', JSON.stringify(res));
    assert.match(res.report, /lib\/x\.js/, '回执列出越界路径');
    assert.match(res.report, /docs\/\*\*/, '回执列出当前写域');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#270 写域内放行；`不在写域：`path`（理由）` 放行但回执带警告', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-plan-scope-ok-'));
  const captured = [];
  let n = 0;
  const executor = {
    adapter: 'fake',
    caps: {},
    list: async () => ({}),
    isLive: () => false,
    liveness: async () => 'dead',
    start: async (spec) => { captured.push(String(spec?.prompt ?? '')); n += 1; return { childId: `fake-scope-${n}` }; },
    send: async () => {},
  };
  try {
    gitRepo(dir);
    const { concertoTool } = makeHarness(dir, {
      executorFor: () => executor,
      buildIssuePrompt: (issue) => `${issue?.title ?? ''}\n${issue?.body ?? ''}`,
    });
    const parent = { agent: { id: 'root-1', session: { header: { id: 'root-1' } } } };

    // ① 写域内 → 过闸，派出去，回执无警告
    const ok = await concertoTool.execute({
      action: 'dispatch', id: '27002', title: 't', folders: ['docs'],
      body: '## 怎么做\n1. 只改 `docs/x.md`。',
    }, parent);
    assert.match(String(ok.report ?? ''), /子会话/, `写域内应派成功：${JSON.stringify(ok)}`);
    assert.doesNotMatch(String(ok.report ?? ''), /警告/, `不该有越界警告：${ok.report}`);

    // ② 显式豁免（带理由）→ 过闸，回执把那条路径列成警告
    const waived = await concertoTool.execute({
      action: 'dispatch', id: '27003', title: 't', folders: ['docs'],
      body: '## 怎么做\n1. 改 `docs/x.md`。\n2. 不在写域：`lib/x.js`（历史遗留，顺手修掉调用点）。',
    }, parent);
    assert.match(String(waived.report ?? ''), /子会话/, `豁免后应派成功：${JSON.stringify(waived)}`);
    assert.match(String(waived.report ?? ''), /警告/, `回执应带警告：${waived.report}`);
    assert.match(String(waived.report ?? ''), /lib\/x\.js/, '警告点名那条路径');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #100 的回归防线：文档里最常见的派审方式 `dispatch id=N role=reviewer` 不带 body，
// 计划原文在台账里 —— 审校任务书必须从台账补上，否则「偏离判定」空转。
test('dispatch id=N role=reviewer 不带 body：审校任务书仍含台账里的计划原文', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-plan-ledger-'));
  const git = (...argv) => execFileSync('git', argv, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    git('init', '-q', '-b', 'main');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await upsertIssue(dir, { id: '9605', title: 't', folders: ['lib'], body: `## 问题\nx\n\n${PLAN}` });

    let captured = '';
    const executor = {
      adapter: 'fake',
      caps: { sandbox: true },
      list: async () => ({}),
      isLive: () => false,
      start: async (spec) => { captured = String(spec?.prompt ?? ''); return { childId: 'fake-rv-1' }; },
      send: async () => {},
    };
    const { concertoTool } = makeHarness(dir, { executorFor: () => executor });
    // #399：派审校前插件断言「被审对象真的存在」—— 先跑一轮实现者并在副本里留一条真提交，
    // 否则这条夹具会被 REVIEW_EMPTY_DIFF 拒掉（它要测的是任务书内容，不是空跑）。
    const w = await concertoTool.execute(
      { action: 'dispatch', id: '9605', prompt: '实现' },
      { agent: { id: 'root-1', session: { header: { id: 'root-1' } } } },
    );
    assert.match(String(w.report ?? ''), /issue #9605/, `实现者派单应成功：${JSON.stringify(w)}`);
    const wt = join(dir, '.Concerto', 'worktrees', 'issue-9605');
    writeFileSync(join(wt, 'lib-x.js'), '// WORK\n');
    git('-C', wt, 'add', '-A');
    git('-C', wt, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'issue-9605 work');
    const res = await concertoTool.execute(
      { action: 'dispatch', id: '9605', role: 'reviewer' }, // 不带 body
      { agent: { id: 'root-1', session: { header: { id: 'root-1' } } } },
    );
    assert.match(String(res.report ?? ''), /已派审校/, `派审校应成功：${JSON.stringify(res)}`);
    assert.match(captured, /偏离/, '任务书含偏离判据');
    assert.ok(captured.includes('只改 lib/x.js 与 test/x.test.mjs'), `计划原文进任务书，实际：${captured}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
