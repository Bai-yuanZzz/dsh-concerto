// #361：合并闸测试关按 diff 影响面选测（本地只跑被本单碰到的测试，全量交 CI）。
// 钉住：纯函数五种形态（selected / docs-only / no-changes / global-surface / no-match）、
// 删除与重命名、`changedFiles` 取不到时**不抛**（闸要能当 UNKNOWN 处理）、
// 以及一条真合并的端到端：只改一个 lib 模块 → 只跑它对应的那个测试文件（不跑全量）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

import { changedFiles, impactedTests, impactTestCommand, isDocPath, isGlobalSurface, listTestFiles, moduleNameOf, testReferences } from '../lib/test-impact.js';
import { mergeWorkspace } from '../lib/concerto-dispatch.js';
import { getIssue } from '../lib/concerto-store.js';
import { runCommand as rc } from '../lib/runner.js';

const TESTS = ['test/alpha.test.mjs', 'test/beta-widget.test.mjs', 'test/gone.test.mjs'];

test('影响面①：lib 模块按模块名子串 + 正文引用选测（并集，只多跑不少跑）', () => {
  const byName = impactedTests({ changed: ['lib/widget.js'], allTests: TESTS });
  assert.equal(byName.reason, 'selected');
  assert.deepEqual(byName.files, ['test/beta-widget.test.mjs'], '模块名子串应匹配上');

  const byRef = impactedTests({
    changed: ['lib/alpha.js'],
    allTests: TESTS,
    references: { alpha: ['test/gone.test.mjs'] },
  });
  assert.deepEqual(byRef.files, ['test/alpha.test.mjs', 'test/gone.test.mjs'], '名字命中与正文引用都要跑');
  assert.deepEqual(byRef.unmatched, []);
});

test('影响面②：scripts 脚本与测试自身改动直接入选', () => {
  const r = impactedTests({ changed: ['scripts/alpha.mjs', 'test/beta-widget.test.mjs'], allTests: TESTS });
  assert.deepEqual(r.files, ['test/alpha.test.mjs', 'test/beta-widget.test.mjs']);
});

test('影响面③：只改文档 → docs-only，不跑也不假装跑', () => {
  for (const changed of [
    ['README.md'],
    ['docs/collaboration.md', 'changelog.d/361.md', 'ARCHITECTURE.md'],
    ['docs/x.mdx'],
  ]) {
    const r = impactedTests({ changed, allTests: TESTS });
    assert.equal(r.reason, 'docs-only', `应判 docs-only：${changed.join(',')}`);
    assert.deepEqual(r.files, []);
    assert.deepEqual(r.docs, changed, 'docs 要如实带出改了哪些文件');
  }
  assert.equal(isDocPath('changelog.d/1.md'), true);
  assert.equal(isDocPath('lib/x.js'), false);
});

test('影响面④：全局面文件 → global-surface（给出全量清单但不许当绿）', () => {
  for (const p of ['package.json', 'vite.config.mjs', 'lib/concerto-gates-merge.js', 'lib/concerto-worktree.js', 'test/helpers/coordinate-home.mjs']) {
    const r = impactedTests({ changed: [p, 'docs/a.md'], allTests: TESTS });
    assert.equal(r.reason, 'global-surface', `应判全局面：${p}`);
    assert.deepEqual(r.files, TESTS, '全局面给的是 allTests（闸据此判不了，不是据此跑）');
    assert.deepEqual(r.unmatched, [p]);
    assert.equal(isGlobalSurface(p), true);
  }
});

test('影响面⑤：有改动但一个测试都没匹配上 → no-match（不静默跳过）', () => {
  const r = impactedTests({ changed: ['web/src/panel.jsx', 'web/app.css'], allTests: TESTS });
  assert.equal(r.reason, 'no-match');
  assert.deepEqual(r.files, []);
  assert.deepEqual(r.unmatched, ['web/src/panel.jsx', 'web/app.css']);
});

test('影响面⑤b：碰到核心模块带出超过 30% 的套件 → too-broad（选测没意义就直说，不硬跑）', () => {
  const many = Array.from({ length: 60 }, (_, i) => `test/case-${i}.test.mjs`);
  const refs = { 'concerto-store': many.slice(0, 25) }; // 25/60 ≈ 42% > 30%
  const r = impactedTests({ changed: ['lib/concerto-store.js'], allTests: many, references: refs });
  assert.equal(r.reason, 'too-broad', `应判太宽：${JSON.stringify(r)}`);
  assert.deepEqual(r.files, [], '太宽就不给文件：给了就是在催闸去跑那 25 个');
  assert.equal(r.candidates, 25);
  // 少数命中仍照常选测（阈值不能把正常改动也挡了）
  const few = impactedTests({ changed: ['lib/concerto-store.js'], allTests: many, references: { 'concerto-store': many.slice(0, 3) } });
  assert.equal(few.reason, 'selected');
  assert.equal(few.files.length, 3);
});

test('影响面⑥：diff 为空 → no-changes', () => {
  assert.equal(impactedTests({ changed: [], allTests: TESTS }).reason, 'no-changes');
});

test('影响面⑦：删除与重命名都不许选到不存在的测试文件', () => {
  // 删掉的 lib 模块：它的测试（按名匹配）还要跑 —— 模块没了，测试就该红。
  const del = impactedTests({ changed: ['lib/gone.js'], allTests: TESTS });
  assert.deepEqual(del.files, ['test/gone.test.mjs']);
  // 重命名（--no-renames 形状 = 删 + 增）：旧名不在 allTests 里，不能被选进命令（node --test 会假红）。
  const renamed = impactedTests({
    changed: ['test/old-name.test.mjs', 'test/new-name.test.mjs'],
    allTests: ['test/new-name.test.mjs', ...TESTS],
  });
  assert.deepEqual(renamed.files, ['test/new-name.test.mjs']);
  assert.equal(moduleNameOf('test/merge-test-gate.test.mjs'), 'merge-test-gate');
});

test('影响面⑧：#358 的真实 diff 回放 —— 映射集必须覆盖它改到的 6 个测试文件', () => {
  // `git diff --name-status main...issue-358` 的真实输出（含 changelog 碎片）。
  const diff358 = [
    'changelog.d/358.md',
    'test/auto-merge.test.mjs',
    'test/land-merge-commit.test.mjs',
    'test/merge-abandoned.test.mjs',
    'test/merge-already-merged.test.mjs',
    'test/merge-lock.test.mjs',
    'test/merge-test-gate.test.mjs',
  ];
  const all = listTestFiles(join(import.meta.dirname, '..'));
  const r = impactedTests({ changed: diff358, allTests: all });
  assert.equal(r.reason, 'selected');
  for (const f of diff358.filter((p) => p.startsWith('test/'))) {
    assert.ok(r.files.includes(f), `#358 改到的 ${f} 必须被选中：${JSON.stringify(r.files)}`);
  }
  assert.equal(r.unmatched.length, 0, 'changelog 碎片是文档，不算未匹配');
});

test('影响面⑨：changedFiles 取不到就回 {ok:false}，绝不抛（闸要能当判不了处理）', async () => {
  const missing = await changedFiles({ dir: join(tmpdir(), 'cs-impact-does-not-exist-361') });
  assert.equal(missing.ok, false);
  assert.ok(missing.code, '要带一个码');
  assert.equal(typeof missing.reason, 'string');

  const repo = mkdtempSync(join(tmpdir(), 'cs-impact-diff-'));
  try {
    const git = async (cmd) => {
      const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
      if (r.code !== 0) throw new Error(`git ${cmd} => ${r.code} ${r.stderr}`);
    };
    await git('init -q -b main');
    await git('-c user.name=t -c user.email=t@t commit --allow-empty -q -m init');
    writeFileSync(join(repo, 'a.js'), '1\n');
    await git('add -A');
    await git('-c user.name=t -c user.email=t@t commit -q -m a');
    writeFileSync(join(repo, 'a.js'), '2\n');
    writeFileSync(join(repo, 'b.js'), '1\n');
    await git('add -A'); // git diff 不认未跟踪文件；闸那边的现场是 merge --no-commit（全部已入 index）
    const live = await changedFiles({ dir: repo });
    assert.equal(live.ok, true);
    assert.deepEqual(live.files, ['a.js', 'b.js'], '工作区相对 HEAD 的改动');
    const committed = await changedFiles({ dir: repo, base: 'HEAD', head: 'HEAD' });
    assert.deepEqual(committed.files, []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('影响面⑩：选测命令是 argv 数组（不过 shell），有隔离 helper 才加 --import', () => {
  const bare = impactTestCommand({ dir: join(tmpdir(), 'cs-impact-nodir-361'), files: ['test/a.test.mjs'] });
  assert.ok(Array.isArray(bare), '必须是 argv 数组：路径不用引号、没有 shell 注入面');
  assert.equal(bare[0], process.execPath);
  assert.equal(bare.includes('--import'), false, '仓库没有隔离 helper 时不硬塞');
  assert.deepEqual(bare.slice(-2), ['--test', 'test/a.test.mjs']);
  const withHelper = impactTestCommand({ dir: join(import.meta.dirname, '..'), files: ['test/a.test.mjs'] });
  assert.deepEqual(withHelper.slice(-4), ['--import', './test/helpers/coordinate-home.mjs', '--test', 'test/a.test.mjs']);
});

/** 真 git 仓库 + 副本；`files` 先落在主干（副本改它才是 modify，不是 add/add 冲突）。 */
async function makeRepo(label, files) {
  const repo = mkdtempSync(join(tmpdir(), `cs-impact-${label}-`));
  const g = async (cmd) => {
    const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${cmd} => ${r.code} ${r.stderr}`);
    return r;
  };
  await g('init -q -b main');
  await g('-c user.name=t -c user.email=t@t commit --allow-empty -q -m init');
  writeFiles(repo, files);
  await g('add -A');
  await g('-c user.name=t -c user.email=t@t commit -q -m base');
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await g(`worktree add -q -b issue-69 "${wt}"`);
  const issue = {
    id: '69',
    worktree: wt,
    write_scope: ['**'],
    review: { verdict: 'PASS', by: 'reviewer-1', at: new Date().toISOString() },
  };
  /** 判据子进程照走真 runner；选测命令记账后照走真 runner（要真 node --test 的退出码）。 */
  const gate = (calls = []) => async (command, opts) => {
    if (Array.isArray(command) && String(command[1] ?? '').includes('constraint-cli')) return rc(command, opts);
    if (Array.isArray(command) && command.includes('--test')) calls.push({ command, opts });
    return rc(command, opts);
  };
  return { repo, wt, issue, gate };
}

function writeFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
}

async function commitCopy(wt) {
  const r = await rc(`git -C "${wt}" add -A && git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m copy-changes`, { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error(`commit copy => ${r.code} ${r.stderr}`);
}

function cleanup(repo) {
  rmSync(repo, { recursive: true, force: true });
  rmSync(join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`), { recursive: true, force: true });
}

const OK_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n";
/** 两个测试文件：只有 alpha 会被选中；若闸把 beta 也塞进命令，计数对不上就能看出来。 */
const BASE = { 'package.json': JSON.stringify({ name: 'x', scripts: { test: 'node --test test/' } }), 'lib/alpha.js': 'export const a = 1;\n', 'lib/beta.js': 'export const b = 2;\n', 'test/alpha.test.mjs': OK_TEST, 'test/beta.test.mjs': OK_TEST };

test('端到端①：只改一个 lib 模块 → 只跑它对应的那个测试文件，回执写清「全量未跑」', async () => {
  const { repo, wt, issue, gate } = await makeRepo('selected', BASE);
  try {
    writeFileSync(join(wt, 'lib/alpha.js'), 'export const a = 42;\n');
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: gate(calls) });
    assert.equal(res.ok, true, `应合并成功：${JSON.stringify(res)}`);
    assert.equal(calls.length, 1, '选测命令只跑一次');
    const cmd = calls[0].command.map(String);
    assert.ok(cmd.includes('test/alpha.test.mjs'), `应选中 alpha：${cmd.join(' ')}`);
    assert.equal(cmd.includes('test/beta.test.mjs'), false, `不许顺手跑全量：${cmd.join(' ')}`);
    assert.equal(calls[0].opts.cwd, repo, '跑在合并树（主工作树）上');
    assert.ok((res.note ?? '').includes('本地受影响测试 1 文件'), `回执要写清本地只跑了几个：${res.note ?? ''}`);
    assert.ok((res.note ?? '').includes('全量未跑'), `回执不许把局部绿写成全量绿：${res.note ?? ''}`);
    const row = await getIssue(repo, '69');
    assert.equal(row?.gate?.test?.mode, 'impact', `gate.test 应记选测：${JSON.stringify(row?.gate?.test)}`);
    assert.deepEqual(row.gate.test.files, ['test/alpha.test.mjs']);
    assert.equal(row.gate.test.changed, 1);
    assert.ok(row.gate.test.mergeHead, 'gate.test.mergeHead 仍要被合进来的 commit');
    assert.ok(readFileSync(join(repo, 'lib/alpha.js'), 'utf8').includes('42'), '改动已落地');
  } finally {
    cleanup(repo);
  }
});

test('端到端②：纯文档改动 → TEST_SKIPPED_DOCS_ONLY，一条测试都不跑且照常合并', async () => {
  const { repo, wt, issue, gate } = await makeRepo('docs', BASE);
  try {
    writeFileSync(join(wt, 'README.md'), '# 改文档\n');
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: gate(calls) });
    assert.equal(res.ok, true, `文档改动应照常合并：${JSON.stringify(res)}`);
    assert.equal(calls.length, 0, '文档改动不该跑任何测试');
    assert.ok((res.note ?? '').includes('TEST_SKIPPED_DOCS_ONLY'), `回执要记这个码：${res.note ?? ''}`);
    const row = await getIssue(repo, '69');
    assert.equal(row?.gate?.test?.reason, 'docs-only');
    assert.deepEqual(row.gate.test.files, []);
  } finally {
    cleanup(repo);
  }
});

test('端到端③：根级配置（全局面）→ 明说判不了并拒（TEST_UNVERIFIED），不是绿', async () => {
  const { repo, wt, issue, gate } = await makeRepo('global', BASE);
  try {
    // 用根级 package.json 当全局面样本：改 lib/concerto-gates-merge.js 会先撞受保护核心闸（APPROVAL_REQUIRED），
    // 那样测到的就不是测试闸了。全局面判定的另一支（闸自身）由纯函数表 ④ 覆盖。
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node --test test/' }, extra: 1 }));
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: gate(calls) });
    assert.equal(res.ok, false, '全局面必须拒');
    assert.equal(res.code, 'TEST_UNVERIFIED', `拒因码：${res.code}`);
    assert.ok((res.reason ?? '').includes('全局面'), `要说清是全局面：${res.reason ?? ''}`);
    assert.equal(calls.length, 0, '判不了就不许跑一半再报绿');
    const row = await getIssue(repo, '69');
    assert.equal(row?.gate?.code, 'TEST_UNVERIFIED', '拒因落账');
  } finally {
    cleanup(repo);
  }
});

test('端到端④：有改动但没匹配到测试 → TEST_UNVERIFIED 拒（不静默跳过）', async () => {
  const { repo, wt, issue, gate } = await makeRepo('nomatch', BASE);
  try {
    writeFiles(wt, { 'web/panel.jsx': 'export default 1;\n' });
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: gate(calls) });
    assert.equal(res.ok, false, 'no-match 必须拒');
    assert.equal(res.code, 'TEST_UNVERIFIED', `拒因码：${res.code}`);
    assert.ok((res.reason ?? '').includes('没映射上'), `要说清没匹配上：${res.reason ?? ''}`);
    assert.equal(calls.length, 0);
  } finally {
    cleanup(repo);
  }
});

test('端到端⑤：改核心模块带出超过 30% 套件 → TEST_UNVERIFIED 拒，一条命令都不跑', async () => {
  // 9 个测试都引用 lib/core.js：改它就选中 9 个（> max(8, 30%)）→ too-broad。
  const files = { 'package.json': JSON.stringify({ name: 'x', scripts: { test: 'node --test test/' } }), 'lib/core.js': 'export const c = 1;\n' };
  for (let i = 0; i < 9; i += 1) {
    files[`test/t${i}.test.mjs`] = `import test from 'node:test';\nimport '../lib/core.js';\ntest('ok', () => {});\n`;
  }
  const { repo, wt, issue, gate } = await makeRepo('broad', files);
  try {
    writeFileSync(join(wt, 'lib/core.js'), 'export const c = 2;\n');
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: gate(calls) });
    assert.equal(res.ok, false, '太宽也必须拒');
    assert.equal(res.code, 'TEST_UNVERIFIED', `拒因码：${res.code}`);
    assert.ok((res.reason ?? '').includes('选测没有意义'), `要说清为什么没跑：${res.reason ?? ''}`);
    assert.equal(calls.length, 0, '判不了就不跑');
  } finally {
    cleanup(repo);
  }
});

test('端到端⑥（#455）：合并树里没有 lib/ → 退回模块名口径并如实标 impactDegraded（不静默退回）', async () => {
  // 没有 lib/ 的仓库：`buildImportGraph` 回 available:false → 闭包不可用，只能按 #361 口径选测。
  const files = {
    'package.json': JSON.stringify({ name: 'x', scripts: { test: 'node --test test/' } }),
    'src/alpha.js': 'export const a = 1;\n',
    'test/alpha.test.mjs': OK_TEST,
  };
  const { repo, wt, issue, gate } = await makeRepo('nograph', files);
  try {
    writeFileSync(join(wt, 'src/alpha.js'), 'export const a = 2;\n');
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: gate(calls) });
    assert.equal(res.ok, true, `按模块名口径仍能选测合并：${JSON.stringify(res)}`);
    assert.ok((res.note ?? '').includes('反向闭包不可用'), `回执必须说清降级了：${res.note ?? ''}`);
    const row = await getIssue(repo, '69');
    assert.equal(row?.gate?.test?.impactDegraded, 'no-graph', `gate.test 要落这个字段：${JSON.stringify(row?.gate?.test)}`);
    assert.deepEqual(row.gate.test.files, ['test/alpha.test.mjs']);
  } finally {
    cleanup(repo);
  }
});
