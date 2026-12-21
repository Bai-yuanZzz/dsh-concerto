// #280：档② 17 条判据，每条一个反向用例（docs/rules-injection-design.md:86-102 第 4 列）。
// 夹具形状与 test/constraint-rule-derived.test.mjs 相同：临时 git 仓 + 未跟踪文件算全新增行 + checkDiff。
// 摘掉该 def 后同一夹具必须不再出现该 id —— 证明命中来自 def.run，不是别的判据蹭上的。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { BUILTIN, checkDiff } from '../lib/concerto-constraints.js';
import { DEF_BY_ID } from '../lib/constraint-defs.js';
import { RULES_DEFS } from '../lib/constraint-defs-rules.js';
import { loadConstraints } from '../lib/constraint-load.js';
import { addRule } from '../lib/concerto-rules.js';

const RULE_TEXT = '档② 判据反向用例夹具规则';
const git = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const write = (dir, path, lines) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), lines.join('\n') + '\n', 'utf8');
};

/** baseline 文件与规则台账都进基线提交，让 diff 里只有本次用例造出的改动。 */
async function fixture({ files = [], baseline = [], deletePaths = [], commitSubject, commitBranch }) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-rulesdefs-'));
  try {
    mkdirSync(join(dir, '.Concerto', 'memory'), { recursive: true });
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 't@e.com']);
    git(dir, ['config', 'user.name', 't']);
    await addRule(dir, { answers: { blocks: '测试', without: '测试', machine: '测试' },  text: RULE_TEXT });
    for (const b of baseline) write(dir, b.path, b.lines);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'base']);
    const base = git(dir, ['rev-parse', 'HEAD']).trim();
    if (commitBranch) git(dir, ['checkout', '-q', '-b', commitBranch]);
    if (commitSubject) {
      // 默认就在 main 上提交（HEAD 属主干才该被 main-merge-only 判）；显式给 commitBranch
      // 时走副本分支，验证守卫不咬副本自己的 feat(...)。base 显式传给 checkDiff：
      // main 上的新提交会让默认 resolveBase 取 merge-base(main,HEAD)=HEAD，区间反而为空。
      for (const f of files) write(dir, f.path, f.lines);
      git(dir, ['add', '-A']);
      git(dir, ['commit', '-q', '-m', commitSubject]);
    }
    for (const f of files.slice(commitSubject ? files.length : 0)) write(dir, f.path, f.lines);
    for (const path of deletePaths) rmSync(join(dir, path));
    return { dir, items: loadConstraints(dir).items, base };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** 触发条件与反向用例逐条对应 docs/rules-injection-design.md:86-102 第 3/4 列。 */
const CASES = [
  { id: 'report-on-disk', files: [{ path: 'notes.md', lines: ['验证：跑过 npm test'] }] },
  { id: 'lesson-declare-home', files: [{ path: 'docs/lesson.md', lines: ['- [经验] 测试要跑两遍'] }] },
  {
    id: 'fix-root-mechanism',
    files: [
      { path: 'lib/a.js', lines: ['  if (!args.x) return;'] },
      { path: 'lib/b.js', lines: ['  if (!args.y) return;'] },
    ],
  },
  { id: 'flatten-evidence-args', files: [{ path: 'lib/evidence.js', lines: ['function logEvidence(args, extra) {'] }] },
  {
    id: 'diff-shared-fields',
    baseline: [{ path: 'lib/shared.js', lines: ['export function loadIssue(id, opts) {', '}'] }],
    files: [{ path: 'lib/shared.js', lines: ['export function loadIssue(id) {', '}'] }],
  },
  {
    id: 'sweep-dead-selfrefs',
    baseline: [{ path: 'scripts/old-tool.mjs', lines: ['console.log(1);'] }],
    deletePaths: ['scripts/old-tool.mjs'],
    files: [{ path: 'README.md', lines: ['node scripts/old-tool.mjs 跑自测'] }],
  },
  { id: 'state-root-parity', files: [{ path: 'test/state.test.mjs', lines: ['const fixture = { cwd: dir, root: dir };'] }] },
  { id: 'lesson-gate-exists', files: [{ path: 'docs/report.md', lines: ['教训已修，见本报告'] }] },
  { id: 'plugin-name-threeway', files: [{ path: 'patch.yml', lines: ['insert name: concerto-next'] }] },
  { id: 'plan-deviation-declared', files: [{ path: 'docs/report.md', lines: ['未按第 3 步，改了做法'] }] },
  { id: 'report-line-ref-live', files: [{ path: 'docs/report.md', lines: ['坐标按 diff 偏移推算'] }] },
  { id: 'stamp-receiver-side', files: [{ path: 'lib/letter.js', lines: ['const body = `来自 ${from} 的信`;'] }] },
  { id: 'docs-exit-run-verified', files: [{ path: 'docs/promise.md', lines: ['出口：走 `code_op op=unmark`'] }] },
  { id: 'review-coverage-denominator', files: [{ path: 'docs/review.md', lines: ['TEST-COVERAGE: executed=0/24'] }] },
  { id: 'test-process-dual-signal', files: [{ path: 'lib/test-probe.js', lines: ['const isTest = !!process.env.NODE_TEST_CONTEXT;'] }] },
  { id: 'npm-test-no-prod-marks', files: [{ path: 'docs/cmds.md', lines: ['node --test-isolation=none --test test/x.mjs'] }] },
  {
    id: 'main-merge-only',
    commitSubject: 'docs: 直改',
    files: [{ path: 'docs/direct.md', lines: ['直改的一条说明'] }],
  },
];

for (const c of CASES) {
  test(`${c.id}：反向用例命中且摘掉 def 必红`, async () => {
    const { dir, items, base } = await fixture(c);
    try {
      const res = checkDiff(dir, { scope: [], constraints: items, base });
      const hit = res.hits.find((h) => h.id === c.id);
      assert.ok(hit, `${c.id} 的反向用例没命中（hits: ${res.hits.map((h) => h.id).join(',') || '空'}）`);
      assert.equal(hit.level, 'WARN', '档② 一律 WARN');
      assert.ok(!res.warnings.some((w) => w.includes(c.id) && w.includes('已跳过')), 'def.run 抛异常被跳过');
      // 把该 def 从数组里摘掉：同一夹具下这个 id 必须消失。
      const without = checkDiff(dir, { scope: [], constraints: RULES_DEFS.filter((d) => d.id !== c.id), base });
      assert.ok(!without.hits.some((h) => h.id === c.id), `摘掉 ${c.id} 后仍出现，说明命中的不是这条 def`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('17 个 id 全能从 DEF_BY_ID 查到，且都在 BUILTIN 里是 WARN', () => {
  assert.equal(CASES.length, 17);
  assert.equal(RULES_DEFS.length, 17);
  for (const { id } of CASES) {
    const def = DEF_BY_ID.get(id);
    assert.ok(def, `DEF_BY_ID 缺 ${id}`);
    assert.equal(def.level, 'WARN');
    assert.ok(BUILTIN.some((b) => b.id === id && b.level === 'WARN'), `BUILTIN 缺 ${id}`);
  }
});

test('stamp-receiver-side 出口：消毒器赋值与 gate: safe 都不误杀', async () => {
  for (const lines of [
    ['const from = normalizeIssueId(args.from);', 'return `git log --grep="^merge issue-${from}$"`;'],
    ['const body = `来自 ${from} 的信`; // gate: safe 模板样本'],
  ]) {
    const { dir, items, base } = await fixture({ files: [{ path: 'lib/app.js', lines }] });
    try {
      const res = checkDiff(dir, { scope: [], constraints: items, base });
      assert.ok(!res.hits.some((h) => h.id === 'stamp-receiver-side'), JSON.stringify(res.hits));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('main-merge-only 作用域：副本分支上提交 feat subject 不命中', async () => {
  const { dir, items, base } = await fixture({
    commitBranch: 'issue-x',
    commitSubject: 'feat: 副本实现',
    files: [{ path: 'lib/x.js', lines: ['export const x = 1;'] }],
  });
  try {
    const res = checkDiff(dir, { scope: [], constraints: items, base });
    assert.ok(!res.hits.some((h) => h.id === 'main-merge-only'), JSON.stringify(res.hits));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('空 diff 不误报：17 个 id 一个都不出现', async () => {
  const { dir, items, base } = await fixture({});
  try {
    const res = checkDiff(dir, { scope: [], constraints: items, base });
    assert.deepEqual(res.hits.filter((h) => CASES.some((c) => c.id === h.id)).map((h) => h.id), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
