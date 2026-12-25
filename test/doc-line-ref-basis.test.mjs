// #235 / #237：改动文档里的 `path:line` 必须按「落地后那棵树」取 —— 必须有基准 banner，
// 且 banner 的 sha 必须是本条 head（或基线分支 tip）的祖先（不是「等于 merge-base」：#235 合入
// 主干后 merge-base 会变成副本自己的合并提交，合法 banner 每合一次被咬一次，#229 已白跑一轮）。
// ① 引用块 banner（反引号 + 加粗、短 sha）→ 不命中（#229 的真实写法）
// ② banner 写在正文中段（引用块 / 带「行号」，第 30 行之后）→ 命中：正文不是整篇基准（#250）
// ③ 无 banner → 命中，点名首处引用行
// ④ 文首 12 行内的**裸句**「按 main <sha> 取」算声明（现行打回文案教的写法）
// ⑤ 引用块外、且在第 15 行之后的裸句 → 不算声明，命中
// ⑥ changelog.d/*.md 整类豁免（发版原料，不承载文档坐标）
// ⑦ 存档文档不比对 sha：中文存档措辞、banner 指向未并入的提交都放行；都没有才命中
// ⑧ banner 既不是 head 祖先、也不是 main tip 祖先 → 命中，证据给 banner sha 与当前基线
// ⑨ banner = main tip，head 不含它（副本落后 main 时如实取值的形状）→ 放行
// ⑩ banner 指向非本仓对象（0000000）→ 命中，不当成「判不了」放过
// ⑪ 仓里三类真实 banner 写法 → 纯函数全部认
// ⑫ 没有 path:line 引用的 md 不判（时间 `12:30` 不是引用）
// ⑬ 取不到 merge-base → 整轮 UNKNOWN 而不是 PASS（判不了 ≠ 通过）
// ⑭ 反证：sha 尾段不容忍反引号后，① 的用例必须变红
// ⑮ H1 在 12 行之后（带前置元信息）时，H1 下方的 banner 仍算文首区域
// ⑯ 全仓 docs 扫一遍：带引用的文档 banner 必须在文首（存量文档也判，#250）
// ⑰ 合并中（`merge --no-commit`）banner 写「按本单提交 <sha> 取」→ 放行：待合提交只在 MERGE_HEAD 上（#355）
// ⑱ 反证：同一合并现场，banner 写一条谁都不含的旁支提交 → 仍命中（有 MERGE_HEAD 不等于谁都放）
// ⑲ 反证：合并撤掉后同一条 banner 立刻命中 —— MERGE_HEAD 只在合并中算一棵树
// ⑳ 合并现场探测只留一份：判据模块里没有第二份 `rev-parse -q --verify MERGE_HEAD`，且归因闸与判据侧读到同一个 sha
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { BUILTIN } from '../lib/constraint-defs.js';
import { checkDiff } from '../lib/constraint-engine.js';
import { GIT_STDIO, mergeHeadOf } from '../lib/constraint-util.js';
import { checkDocLineRefBasis } from '../lib/constraint-doc-line-ref.js';
import { tableSource } from '../lib/constraint-defs-blame.js';

const ID = 'doc-line-ref-basis';
const SRC = fileURLToPath(new URL('../lib/constraint-doc-line-ref.js', import.meta.url));

const sh = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: GIT_STDIO });

/** 真 git 仓（空基线提交）：随后写进去的 md 是未跟踪文件，在 checkDiff 里就是「新增」。 */
function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-doc-basis-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'docbasis@example.com');
  sh(dir, 'config', 'user.name', 'docbasis');
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text, 'utf8');
}

/** 真跑一次 checkDiff，只取本判据的命中。 */
function basisHits(dir, opts = {}) {
  return checkDiff(dir, { scope: ['**'], constraints: BUILTIN, ...opts }).hits.filter((h) => h.id === ID);
}

const DOC = '见 `lib/session-roles.js:42`。\n';

/** 用 n 段填充行把目标行推到文首 12 行之外。 */
const pushDown = (n) => Array.from({ length: n }, (_, i) => `第 ${i + 1} 段说明。`).join('\n');

test('① 引用块 banner（反引号 + 加粗、短 sha）→ 不命中', (t) => {
  const dir = makeRepo(t);
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  put(dir, 'docs/ok.md', `> **行号基准**：按 **main \`${head.slice(0, 7)}\`** 取\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), []);
});

test('② banner 在正文中段（引用块）→ 命中：正文里的声明句不是整篇基准', (t) => {
  const dir = makeRepo(t);
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  put(dir, 'docs/late.md', `${DOC}\n${pushDown(30)}\n> 行号按 main \`${head.slice(0, 7)}\` 取\n`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `正文中段的 banner 不该被认：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, /没有基准 banner/);
});

test('③ 无 banner → 命中并点名首处引用行', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/nobanner.md', `# 说明\n\n${DOC}`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `应命中一次：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, /第 3 行/, `证据要给出首处引用的行号：${hits[0].evidence}`);
  assert.match(hits[0].evidence, /按 main/);
});

test('④ 文首裸句「按 main <sha> 取」→ 放行（打回文案教的就是这句）', (t) => {
  const dir = makeRepo(t);
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  put(dir, 'docs/bare.md', `按 main \`${head.slice(0, 7)}\` 取。\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), []);
});

test('⑤ 第 15 行的裸句不算声明 → 命中', (t) => {
  const dir = makeRepo(t);
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  put(dir, 'docs/deep.md', `${DOC}\n${pushDown(12)}\n说明：这里按 main \`${head.slice(0, 7)}\` 取过旧值。\n`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `正文深处的裸句不是基准声明：${JSON.stringify(hits)}`);
});

test('⑥ changelog.d/*.md 整类豁免（发版原料，不承载文档坐标）', (t) => {
  const dir = makeRepo(t);
  put(dir, 'changelog.d/237.md', `- 修好了\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), []);
});

test('⑦ 存档文档不比对 sha：中文存档措辞 / banner 指向未并入提交都放行；都没有才命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/review-229-tails.md', `> **存档：以下 \`path:line\` 是当时那棵树取的值**\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), [], '写明「存档 / 当时那棵树」即通过，不需要 sha');

  put(dir, 'docs/review-229-tails.md', `> 按 main 0000000 取\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), [], '存档记的是当时的事实：banner 指向未并入的提交也不拦');

  put(dir, 'docs/review-229-tails.md', DOC);
  assert.equal(basisHits(dir).length, 1, '存档不是免死金牌：既没 banner 也没存档说明一样命中');
});

test('⑧ banner 既不是 head 祖先、也不是 main tip 祖先 → 命中，证据给 banner sha 与当前基线', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/later.md', '后来才有的文件\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'later');
  const later = sh(dir, 'rev-parse', 'HEAD').trim();
  // 两条分支各走一步：`later` 既不在 feature 历史里，也不在 main(已退回 base) 里。
  sh(dir, 'checkout', '-q', '-b', 'feature', 'HEAD~1');
  put(dir, 'docs/feature-only.md', '分支上的文件\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'feature work');
  sh(dir, 'branch', '-f', 'main', 'feature');
  sh(dir, 'reset', '-q', '--hard', 'HEAD~1');
  const base = sh(dir, 'rev-parse', 'HEAD').trim();
  put(dir, 'docs/future.md', `> 按 main \`${later.slice(0, 7)}\` 取\n\n${DOC}`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `应命中一次：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, new RegExp(later.slice(0, 7)), '证据要点名 banner 写的 sha');
  assert.ok(hits[0].evidence.includes(base), `证据要给当前基线：${hits[0].evidence}`);
  assert.match(hits[0].evidence, /祖先/);
});

test('⑨ banner = main tip、head 不含它（副本落后 main 时如实取值）→ 放行', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/on-main.md', '主干上的文件\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'main moves on');
  const mainTip = sh(dir, 'rev-parse', 'HEAD').trim();
  // 副本停在 base：main tip 必然不是它的祖先（#237 审校实测：50a2bfd → origin/issue-229 exit=1）
  sh(dir, 'checkout', '-q', '-b', 'feature', 'HEAD~1');
  put(dir, 'docs/copy.md', `> 行号按 main \`${mainTip.slice(0, 7)}\` 取（与取值同源）\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), []);
});

test('⑩ banner 指向非本仓对象（0000000）→ 命中，不当成「判不了」放过', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/fake.md', `> 按 main 0000000 取\n\n${DOC}`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `伪造 sha 要判红：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, /0000000/);
});

test('⑪ 仓里三类真实 banner 写法（#229 原文）→ 纯函数全部认', () => {
  const sha = '4aba7a9';
  const files = [
    { path: 'docs/atomic-write-inventory.md', text: `一句话：范围是写盘机制的盘点。**行号基准**：按 main \`${sha}\` 取（merge #234）\n\n${DOC}` },
    { path: 'docs/issue-188-tails-report.md', text: `> 行号按 **main \`${sha}\`（merge #234）** 逐处 \`git show main:<path>\` 重取\n\n${DOC}` },
    { path: 'docs/handoff-triage.md', text: `| 状态交接 | 见上（行号按 main \`${sha}\` 取：\`lib/a.js:1\`）|\n` },
  ];
  for (const v of checkDocLineRefBasis({ files }).verdicts) {
    assert.equal(v.ok, true, `${v.path} 应认出来：${v.reason}`);
    assert.equal(v.bannerSha, sha, `${v.path} 的 banner sha 取错：${v.bannerSha}`);
  }
});

test('⑫ 没有 path:line 引用的 md 不判（时刻 12:30 不是引用）', (t) => {
  const dir = makeRepo(t);
  put(dir, 'docs/plain.md', '会议 12:30 开始，改动见 src 目录。\n');
  assert.deepEqual(basisHits(dir), []);
});

test('⑬ 取不到 merge-base → 整轮 UNKNOWN，而不是 PASS', (t) => {
  const dir = makeRepo(t);
  sh(dir, 'checkout', '-q', '--orphan', 'orphan');
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'orphan');
  sh(dir, 'checkout', '-q', 'main');
  put(dir, 'docs/x.md', DOC);
  const res = checkDiff(dir, { base: 'orphan', scope: ['**'], constraints: BUILTIN });
  assert.equal(res.verdict, 'UNKNOWN', `判不了不许静默放行：${JSON.stringify(res.hits)}`);
  assert.match(String(res.reason), new RegExp(ID), `理由要点名判据：${res.reason}`);
});

test('⑮ H1 在 12 行之后（前置元信息）时，H1 下方的 banner 仍算文首区域', (t) => {
  const dir = makeRepo(t);
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  const meta = Array.from({ length: 15 }, (_, i) => `元信息 ${i + 1}: x`).join('\n');
  put(dir, 'docs/h1-late.md', `${meta}\n# 标题\n\n> 行号按 main \`${head.slice(0, 7)}\` 取\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), [], 'H1 之后 6 行内的 banner 要认（否则带元信息的文档永远写不出合法 banner）');
});

test('⑯ 本仓每份带引用的文档，banner 都在文首区域（存量文档也得有，不只被改动的）', () => {
  const docsDir = fileURLToPath(new URL('../docs', import.meta.url));
  const files = readdirSync(docsDir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => ({ path: `docs/${f}`, text: readFileSync(join(docsDir, f), 'utf8') }));
  const bad = checkDocLineRefBasis({ files }).verdicts.filter((v) => !v.ok);
  assert.deepEqual(bad, [], `这些文档没有文首 banner：#250 的 16 份无基准就是这么攒出来的${JSON.stringify(bad)}`);
});

test('⑭ 反证：sha 尾段不容忍反引号后，① 的用例必须变红', async (t) => {
  const original = readFileSync(SRC, 'utf8');
  const patched = original.replace(
    /const SHA_CORE = [^\n]+;/,
    "const SHA_CORE = '按\\\\s*(?:main\\\\s*)?([0-9a-f]{7,40})\\\\s*取';",
  );
  assert.notEqual(patched, original, '反证前提：源码里必须存在 SHA_CORE 常量');
  const dir = mkdtempSync(join(tmpdir(), 'cs-doc-basis-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const copy = join(dir, 'patched.mjs');
  writeFileSync(copy, patched, 'utf8');
  const mod = await import(pathToFileURL(copy).href);

  const files = [{ path: 'docs/ok.md', text: `> 行号按 main \`9dd8cdc\` 取\n\n${DOC}` }];
  const real = checkDocLineRefBasis({ files }).verdicts;
  const broken = mod.checkDocLineRefBasis({ files }).verdicts;
  assert.equal(real[0].ok, true, '原实现：反引号包裹的 sha 必须认出来');
  assert.equal(broken[0].ok, false, '去掉反引号容忍后必须变红 —— 否则①根本不是在测这段逻辑');
});

/**
 * 真 git 仓 + 一次没提交的合并（`git merge --no-ff --no-commit`）：HEAD 仍是主干，
 * 待合的提交只挂在 MERGE_HEAD 上 —— 这正是合并闸跑判据闸的那一刻（#189/#355）。
 * 返回 `{dir, feature, side}`：feature 是 MERGE_HEAD、side 是一条谁都不含的旁支。
 */
function makeMergeRepo(t, extraFiles = {}) {
  const dir = makeRepo(t);
  const base = sh(dir, 'rev-parse', 'HEAD').trim();
  sh(dir, 'checkout', '-q', '-b', 'feature');
  put(dir, 'lib/thing.js', 'export const one = 1;\n');
  for (const [path, text] of Object.entries(extraFiles)) put(dir, path, text);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'feature work');
  const feature = sh(dir, 'rev-parse', 'HEAD').trim();

  sh(dir, 'checkout', '-q', '-b', 'side', base);
  put(dir, 'lib/side.js', 'export const side = 1;\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'side work');
  const side = sh(dir, 'rev-parse', 'HEAD').trim();

  sh(dir, 'checkout', '-q', 'main');
  sh(dir, 'merge', '--no-ff', '--no-commit', 'feature');
  const mergeHead = sh(dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').trim();
  assert.equal(mergeHead, feature, '夹具前提：MERGE_HEAD 必须指向待合的提交');
  return { dir, feature, side };
}

test('⑰ 合并中 banner 写「按本单提交 <sha> 取」→ 放行（待合提交只在 MERGE_HEAD 上）', (t) => {
  const { dir, feature } = makeMergeRepo(t);
  put(dir, 'docs/merging.md', `> 行号按本单提交 \`${feature.slice(0, 7)}\` 取\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), [], '合并闸跑判据闸时 HEAD 仍是主干：不认 MERGE_HEAD 就会打死诚实 banner（#352 实测）');
});

test('⑱ 反证：同一合并现场，banner 写一条谁都不含的旁支提交 → 仍命中', (t) => {
  const { dir, side } = makeMergeRepo(t);
  put(dir, 'docs/merging-fake.md', `> 按本单提交 \`${side.slice(0, 7)}\` 取\n\n${DOC}`);
  const hits = basisHits(dir);
  assert.equal(hits.length, 1, `有 MERGE_HEAD 不等于谁都放行：${JSON.stringify(hits)}`);
  assert.match(hits[0].evidence, /MERGE_HEAD/, `证据要点名合并树也问过了：${hits[0].evidence}`);
});

test('⑲ 反证：合并撤掉后同一条 banner 立刻命中 —— MERGE_HEAD 只在合并中算一棵树', (t) => {
  const { dir, feature } = makeMergeRepo(t);
  put(dir, 'docs/merging-aborted.md', `> 行号按本单提交 \`${feature.slice(0, 7)}\` 取\n\n${DOC}`);
  assert.deepEqual(basisHits(dir), [], '前提：合并中放行');
  sh(dir, 'merge', '--abort');
  assert.equal(basisHits(dir).length, 1, '合并撤掉后 feature 不再是任何候选树的祖先，必须命中');
});

test('⑳ 合并现场探测只留一份：判据模块里查不到第二份 rev-parse MERGE_HEAD', () => {
  const libDir = fileURLToPath(new URL('../lib/', import.meta.url));
  // 只认「把 MERGE_HEAD 当参数交给 rev-parse」的数组形态；注释与判据文案里引用这条命令是叙述，不算第二份探测。
  const probe = /\[\s*'rev-parse'\s*,\s*'-q'\s*,\s*'--verify'\s*,\s*'MERGE_HEAD'\s*\]/;
  const files = readdirSync(libDir).filter((f) => /^constraint-.*\.js$/.test(f));
  assert.ok(files.includes('constraint-util.js'), `白名单文件必须在扫描面里：${files.length} 个 constraint-*.js`);
  const owners = files.filter((f) => probe.test(readFileSync(join(libDir, f), 'utf8')));
  assert.deepEqual(owners, ['constraint-util.js'],
    `判据侧只许有一份 MERGE_HEAD 探测（合并闸自己的现场判定在 concerto-gates-merge.js，不在本扫描面）：${owners.join(', ')}`);
});

test('⑳ 合并现场：归因闸（tableSource）与判据侧读到同一个 MERGE_HEAD', (t) => {
  // 归因闸要能解析出两张表才走到「合并中读索引」那一支：把本仓真实的表文件放进待合提交。
  const table = readFileSync(fileURLToPath(new URL('../lib/concerto-knowledge-blame.js', import.meta.url)), 'utf8');
  const { dir, feature } = makeMergeRepo(t, { 'lib/concerto-knowledge-blame.js': table });
  assert.equal(mergeHeadOf(dir), feature, '判据侧探测读到的必须是待合提交');
  const source = tableSource(dir);
  assert.equal(source.source, 'merge', `归因闸必须在合并中改读索引：${JSON.stringify(source).slice(0, 200)}`);
  assert.equal(source.mergeHead, feature, '两处读到的必须是同一个 sha —— 各自复制一份探测就会在这里分叉');
});
