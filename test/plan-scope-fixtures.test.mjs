// #273 回归夹具：**真实台账**里的施工单片段（照抄原文，只截相邻两句），断言越界闸不再误拒。
// 片段以字符串内联 —— 测试不读 `.Concerto/`（测试不得依赖生产台账，见 test/helpers/coordinate-home.mjs）。
//
// 覆盖六类误报：引用句（来自/指向）、举例（如/照）、通配（lib/*.js、*.md）、否定（不改/不碰/不动）、
// 命令片段（含空格，本来就不抽）、豁免行（`不在写域：`path`（理由）`）。另留 3 条真越界，防止「全放行」。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 把 marks.json 落盘目录挪到临时目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planContextSkip, planPathsOf, planWaiversOf, planWithinScope } from '../lib/concerto-intake.js';
import { createTools } from '../lib/tools.js';
import { upsertIssue } from '../lib/concerto-store.js';

// id/class/plan/scope 都取自台账原文（scope 是该单当时的 write_scope）。class 只用来标注误报类型。
const FALSE_POSITIVES = [
  { id: '127', cls: '否定', scope: ['lib/concerto-github-config.js', 'test/infer-folders.test.mjs', 'CHANGELOG.md'],
    plan: '1. 不引新依赖，不新建工具函数。\n2. 不动 `deriveWriteScope`、不动 `lib/concerto-repo.js`。' },
  { id: '128', cls: '否定', scope: ['lib/concerto-dispatch-land.js', 'lib/concerto-gates-merge.js', 'lib/index.js', 'lib/tools-merge.js'],
    plan: '1. 不加依赖，不新增台账字段（`mergeCommit` 已经有了）。\n2. 不碰 `lib/concerto-github.js`。' },
  { id: '126', cls: '否定', scope: ['lib/concerto-memory-index.js', 'test/self-check-demos.test.mjs'],
    plan: '- 不改 `lib/web-server.js` 的 `scanMemoryIndex` 可见性逻辑。' },
  { id: '266', cls: '引用', scope: ['docs/**', 'changelog.d/**'],
    plan: '内容只写能落到代码的：\n   - `status` 词表 8 值来自 `lib/concerto-store.js`。\n   - `closedReason` 词表来自 `lib/concerto-outcome.js`。' },
  { id: '271', cls: '引用', scope: ['scripts/**', 'test/**', 'docs/**', 'changelog.d/**'],
    plan: '补回归用例：夹具行 `code` + 裸锚 `:<行号>` 指向 `lib/concerto-store.js` 的同一行。' },
  { id: '87', cls: '举例', scope: ['scripts/**', 'test/**', 'docs/**', 'package.json', 'CHANGELOG.md'],
    plan: '1. 照 `lib/concerto-experience.js:30` 的写法补一条同形用例。' },
  { id: '205', cls: '举例', scope: ['lib/constraint-defs-core.js', 'test/constraint-auth-weakened.test.mjs', 'changelog.d/205.md'],
    plan: '用例照 `test/constraint-data-migration.test.mjs` 写（不引新依赖）。' },
  { id: '106', cls: '举例', scope: ['lib/concerto-review.js', 'lib/concerto-worktree.js', 'lib/concerto-dispatch.js'],
    plan: 'demo 已外迁，只对仍有 `demo()` 的模块成立（如 `lib/concerto-factory-rules.js`）。' },
  { id: '149', cls: '引用', scope: ['lib/**', 'test/**', 'changelog.d/**'],
    plan: '1. 先读 `lib/concerto-store.js` 全文再动手。' },
  { id: '130', cls: '引用', scope: ['lib/concerto-worktree.js', 'lib/concerto-dispatch-land.js', 'test/worktree-cleanup.test.mjs'],
    plan: '1. 先读 `lib/concerto-worktree.js`，看清副本删除的唯一入口。' },
  { id: '97', cls: '引用', scope: ['lib/**', 'test/**', 'CHANGELOG.md', 'README.md'],
    plan: '1. 先读 `saveIssue` / `saveIssues` 全文（约 150–220 行），再读 `lib/watcher.js:200-260` 的 liveness。' },
  { id: '161', cls: '举例', scope: ['lib/**', 'test/**', 'docs/**', 'changelog.d/**'],
    plan: '3. 测试（**先写会红的**，照 `test/blame.test.mjs:93` 的写法）。' },
  { id: '107', cls: '通配', scope: ['lib/concerto-constraints.js', 'lib/constraint-*.js', 'scripts/constraint-self-allow.json'],
    plan: '新增文件会被自检当 `lib/**` 扫；如有自指命中需补白名单（附 why）。' },
  { id: '120', cls: '通配+举例', scope: ['lib/constraint-defs-core.js', 'test/**', 'docs/**', 'CHANGELOG.md'],
    plan: '把所有走 `/schema/i` 命中的可能路径列出来（如 `lib/*schema*.js`）。' },
  { id: '214', cls: '通配', scope: ['lib/constraint-defs.js', 'lib/constraint-defs-injection.js', 'lib/constraint-defs/*.js'],
    plan: '**判据先落闸，再清存量**（顺序别反：先写闸，用它照出还剩几条）。\n   在 `lib/constraint-defs*.js` 加一条判据。' },
  { id: '132', cls: '通配', scope: ['lib/concerto-receipt-notes.js', 'lib/tools-concerto-dispatch.js', 'lib/tools-concerto-set.js'],
    plan: '这两句在 `lib/` 下的落点（`tools-concerto*.js` 或 `lib/tools-*.js`）。' },
  { id: '237', cls: '通配', scope: ['lib/constraint-doc-line-ref.js', 'scripts/self-check-constraints.mjs', 'test/**', 'docs/**'],
    plan: '3. 去掉「文首前 N 行」锚：banner 在文件任意位置都算，`changelog.d/*.md` 也一样。' },
  { id: '255', cls: '通配', scope: ['docs/**', 'changelog.d/**'],
    plan: '对账表：单号 / 台账 status / 期望 status / 差异原因（引用到 `lib/**.js:行号` 时只记文件）。' },
  { id: '259', cls: '通配', scope: ['lib/**', 'scripts/**', 'test/**', 'docs/**', 'changelog.d/**'],
    plan: '扫描 `changelog.d/` 时，遇到 `*.md` 的坏名（`162-fix.md`）就报错。' },
];

const TRUE_POSITIVES = [
  { id: 'self-1', scope: ['docs/**'], outside: 'lib/concerto-intake.js',
    plan: '1. 只改 `lib/concerto-intake.js` 的抽取函数。' },
  { id: '268', scope: ['scripts/**', 'test/**', 'docs/**', 'changelog.d/**'], outside: 'lib/concerto-state.js',
    plan: '差分活证：临时把 `lib/concerto-state.js` 改坏，必须报差异（证明不是恒绿）。' },
  { id: '262', scope: ['docs/**', 'changelog.d/**'], outside: 'lib/runtime.js',
    plan: '- `settle:cancel` —— 经 `cancelIssue`（`lib/runtime.js`）落台账。' },
];

test('#273 台账真实误报片段：引用/举例/通配/否定/命令都不再算越界', () => {
  for (const f of FALSE_POSITIVES) {
    const paths = planPathsOf(f.plan);
    const check = planWithinScope(paths, f.scope, planWaiversOf(f.plan));
    assert.equal(check.ok, true, `#${f.id}（${f.cls}）不该被拒，抽出 ${JSON.stringify(paths)}，越界 ${JSON.stringify(check.outside)}`);
  }
  // 命令片段 / 豁免行：本来就抽不出路径，或由豁免行放行。
  const cmd = planPathsOf('跑 `npm test` 与 `node --import ./test/helpers/coordinate-home.mjs --test test/plan-section.test.mjs`，'
    + '再用 `git -C . diff main...HEAD` 看改动。');
  assert.deepEqual(cmd, [], `命令片段不该被当路径：${JSON.stringify(cmd)}`);
  const waived = '2. 不在写域：`lib/x.js`（历史遗留，顺手修掉调用点）。\n3. 只改 `docs/x.md`。';
  assert.deepEqual(planWaiversOf(waived), ['lib/x.js'], '豁免行仍要被读到（回执据此记警告）');
  assert.equal(planWithinScope(planPathsOf(waived), ['docs/**'], planWaiversOf(waived)).ok, true, '豁免行放行');
});

test('#273 真越界仍被拒：三段真实「要改写域外文件」的施工单', () => {
  for (const f of TRUE_POSITIVES) {
    const check = planWithinScope(planPathsOf(f.plan), f.scope);
    assert.equal(check.ok, false, `#${f.id} 应判越界，却放行了：${f.plan}`);
    assert.deepEqual(check.outside, [f.outside], `#${f.id} 越界路径应只有 ${f.outside}`);
  }
});

test('#273 planContextSkip：同一句的句尾否定/引用词才算，跨句与远距离不算', () => {
  assert.equal(planContextSkip('- 不改 '), true, '不改');
  assert.equal(planContextSkip('词表来自 '), true, '来自');
  assert.equal(planContextSkip('列出来（如 '), true, '如');
  assert.equal(planContextSkip('先读 '), true, '先读');
  assert.equal(planContextSkip('不改 `lib/a.js`，再改 '), false, '同句里上一个片段不改，不影响下一个');
  assert.equal(planContextSkip('不动 `lib/a.js`。\n1. 改 '), false, '跨句不算');
  assert.equal(planContextSkip(''), false, '空上下文不跳过');
});

// ---- 派单入口：首派硬拒，返工/唤醒只警告（#273 第 4 步） ----
function gitRepo(dir) {
  const git = (...argv) => execFileSync('git', argv, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
}

function makeHarness(dir) {
  const started = [];
  let n = 0;
  const executor = {
    adapter: 'fake',
    caps: {},
    list: async () => ({}),
    isLive: () => false,
    liveness: async () => 'dead',
    start: async () => { n += 1; started.push(n); return { childId: `fake-rework-${n}` }; },
    send: async () => {},
  };
  const ctx = { get: () => null };
  const tools = createTools({
    ctx, config: {}, workDir: () => dir, ensureConcerto: async () => {},
    resolveIssueDir: () => dir,
    makeSemanticRoute: async () => null,
    executorFor: () => executor,
    buildIssuePrompt: (issue) => `${issue?.title ?? ''}\n${issue?.body ?? ''}`,
    rulesForRole: () => '',
    makeMemoryFor: () => undefined,
    trackConcertoChild: () => {},
    loadSessionGithub: async () => ({ repo: '', autoMerge: false }),
  });
  return { concertoTool: tools.concertoTool, started };
}

const OUT_OF_SCOPE_PLAN = '## 怎么做\n1. 只改 `lib/x.js` 的抽取函数。';

test('#273 返工单（台账已有 report）越界只警告、不拦；新备单仍硬拒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-plan-rework-'));
  const parent = { agent: { id: 'root-1', session: { header: { id: 'root-1' } } } };
  try {
    gitRepo(dir);
    const { concertoTool, started } = makeHarness(dir);

    // ① 新备单：无 report、READY → 硬拒，且不许派出会话
    const fresh = await concertoTool.execute({
      action: 'dispatch', id: '27301', title: 't', folders: ['docs'], body: OUT_OF_SCOPE_PLAN,
    }, parent);
    assert.equal(fresh.code, 'BODY_PLAN_OUT_OF_SCOPE', `新备单应硬拒：${JSON.stringify(fresh)}`);
    assert.equal(started.length, 0, '被拒的单不许起子会话');

    // ② 返工：台账里有上一轮报告 → 只警告，照常派出
    await upsertIssue(dir, { id: '27302', title: 't', folders: ['docs'], body: OUT_OF_SCOPE_PLAN, report: '上一轮报告：改了一半' });
    const rework = await concertoTool.execute({ action: 'dispatch', id: '27302' }, parent);
    assert.match(String(rework.report ?? ''), /子会话/, `返工单应放行：${JSON.stringify(rework)}`);
    assert.match(String(rework.report ?? ''), /历史施工单有 1 条越界路径（仅警告，未拦）/, `回执要写清只警告：${rework.report}`);
    assert.match(String(rework.report ?? ''), /lib\/x\.js/, '警告点名那条路径');
    assert.equal(started.length, 1, '返工单要真的派出去');

    // ③ 停在 REVIEW（没写 report 也算有历史）→ 同样只警告
    await upsertIssue(dir, { id: '27303', title: 't', folders: ['docs'], body: OUT_OF_SCOPE_PLAN, status: 'REVIEW' });
    const inReview = await concertoTool.execute({ action: 'dispatch', id: '27303' }, parent);
    assert.match(String(inReview.report ?? ''), /仅警告，未拦/, `REVIEW 单应放行：${JSON.stringify(inReview)}`);
    assert.equal(started.length, 2, 'REVIEW 单也要真的派出去');

    // ④ 本地重开的 DONE 单（READY + mergeCommit、report 为空）：也是「有历史」，不许被硬拒
    await upsertIssue(dir, { id: '27304', title: 't', folders: ['docs'], body: OUT_OF_SCOPE_PLAN, status: 'READY' });
    await upsertIssue(dir, { id: '27304', mergeCommit: 'abc1234' });
    const reopened = await concertoTool.execute({ action: 'dispatch', id: '27304' }, parent);
    assert.notEqual(reopened.code, 'BODY_PLAN_OUT_OF_SCOPE', `重开单不该被越界闸硬拒：${JSON.stringify(reopened)}`);
    assert.match(String(reopened.report ?? ''), /仅警告，未拦/, `重开单应只警告：${JSON.stringify(reopened)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
