/**
 * #142：闸码归因登记自查（判据 blame-code-mapped）。
 *
 * 两张表（CODE_KIND / BLAME_TABLE）是闭集，查不到码就回 unknown/unknown —— 新闸码悄悄
 * 抬高 unknownShare，指标看起来只是「退化」。这条判据把「谁把码写进台账谁必须登记」机器判。
 *
 * 覆盖面是两个扫描面：`recordGate('<码>')`（直接写台账）与 `refuse('<码>')`（决策层的码，
 * 经 `recordGate(code)` 变量通路间接进台账）。
 * 不在覆盖面内：函数返回的 `code:` 返回码（如 COMMIT_OUT_OF_SCOPE）—— 它不进台账
 * `issue.gate.code`，所以本判据守不住它，别拿它当覆盖证据。
 *
 * 正例用**删键实验**：真从两表删掉一个码，判据必须真的红（否则用例是假绿）。
 *
 * #209：归因闭集的**表源**是被扫描那棵树的 `HEAD`，不是进程内 import 的宿主模块 ——
 * 宿主表停在 DSH 启动那一刻的主干，扫描面是 `dir`，不同源就会「新增闸码的单必被自己的闸判红」。
 * 所以「删键 → 红」的用例改成在**真 git 仓**里删（HEAD 里少了码），而不是删进程内那两张表：
 * 后者已经影响不到判定，正是这单一并修掉的东西。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEF_BY_ID, BUILTIN } from '../lib/constraint-defs.js';
import { checkDiff, formatReport } from '../lib/constraint-engine.js';
import { RECORD_GATE, REFUSE } from '../lib/constraint-defs-blame.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
/** 真表的原文：夹具仓里放一份，等于「本仓副本」的形状（表源跟着树走，#209）。 */
const BLAME_REL = 'lib/concerto-knowledge-blame.js';
const TABLE_TEXT = readFileSync(join(repoRoot, ...BLAME_REL.split('/')), 'utf8');
const DEF = () => DEF_BY_ID.get('blame-code-mapped');
const HITS = (dir) => DEF().run({ dir });
/** 只跑这一条判据的引擎调用：verdict 层的用例用它，免得别的判据把结论带跑。 */
const VERDICT = (dir) => checkDiff(dir, { constraints: [{ id: 'blame-code-mapped', level: 'FAIL' }] });

/** 临时仓：给定相对路径与内容，返回目录；用完由调用方删。
 * #209 之后表源跟着树走：非 git 目录 + 盘上有表 → 用盘上那份。这些用例量的是扫描面与表比对，
 * 所以统一把真表的原文放进夹具，等同于「本仓副本」的形状。 */
function tmpLib(files) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-blame-'));
  writeFiles(dir, { [BLAME_REL]: TABLE_TEXT, ...files });
  return dir;
}

function writeFiles(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

function gitIn(dir, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
}

/** 真 git 仓：main 上放一份 baseline 文件，供后续 checkout -b 出「副本」。 */
function makeRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-blame-repo-'));
  gitIn(dir, 'init');
  gitIn(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  gitIn(dir, 'config', 'user.email', 'self-check@example.invalid');
  gitIn(dir, 'config', 'user.name', 'self-check');
  gitIn(dir, 'config', 'commit.gpgsign', 'false');
  writeFiles(dir, files);
  commitAll(dir, 'base');
  return dir;
}

function commitAll(dir, message) {
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-m', message, '--no-verify');
}

/** 生成一份能解析的归因表源（两张表同一批码）。 */
function tableSrc(codes) {
  const kind = codes.map((c) => `  ${c}: 'test',`).join('\n');
  const blame = codes.map((c) => `  ${c}: { role: 'implementer', stage: 'test' },`).join('\n');
  return `export const CODE_KIND = {\n${kind}\n};\n\nexport const BLAME_TABLE = {\n${blame}\n};\n`;
}

test('blame-code-mapped：内置判据表登记了它', () => {
  assert.ok(DEF(), '判据必须在 DEFS 里');
  // 条数不写死（#142）：条数漂移由 test/constraints-count-drift.test.mjs 对着文档守。
  assert.equal(DEF().level, 'FAIL');
});

test('blame-code-mapped：未登记的 recordGate 字面量 → 命中（FAIL）', () => {
  const dir = tmpLib({
    'lib/gates.js': ['export function g() {', "  return recordGate('NEW_GATE_CODE');", '}', ''].join('\n'),
  });
  try {
    const hits = HITS(dir);
    assert.equal(hits.length, 1, JSON.stringify(hits));
    assert.equal(hits[0].path, 'lib/gates.js');
    assert.equal(hits[0].line, 2, '指到字面量那一行');
    assert.match(hits[0].evidence, /NEW_GATE_CODE/);
    assert.match(hits[0].evidence, /BLAME_TABLE/);
    assert.match(hits[0].evidence, /CODE_KIND/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：未登记的双引号 recordGate 字面量 → 命中（#144 反例）', () => {
  const dir = tmpLib({
    'lib/gates.js': ['export function g() {', '  return recordGate("DOUBLE_QUOTED_CODE");', '}', ''].join('\n'),
  });
  try {
    const hits = HITS(dir);
    assert.equal(hits.length, 1, JSON.stringify(hits));
    assert.equal(hits[0].path, 'lib/gates.js');
    assert.equal(hits[0].line, 2, '指到字面量那一行');
    assert.match(hits[0].evidence, /DOUBLE_QUOTED_CODE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：未登记的双引号 refuse 决策码 → 命中（#144 反例）', () => {
  const dir = tmpLib({
    'lib/concerto-gate-policy.js': [
      'function decide() {',
      '  return refuse(',
      '    "DOUBLE_QUOTED_DECISION",',
      '    "原因",',
      '    null,',
      '  );',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const hits = HITS(dir);
    assert.equal(hits.length, 1, JSON.stringify(hits));
    assert.equal(hits[0].path, 'lib/concerto-gate-policy.js');
    assert.equal(hits[0].line, 2, '指到调用起点那一行');
    assert.match(hits[0].evidence, /DOUBLE_QUOTED_DECISION/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：两个扫描面同时接受单/双引号字面量（正则自检）', () => {
  // 每次用同源新正则：带 /g 的 test 会推进 lastIndex，复用会让断言互相污染。
  const once = (re, text) => new RegExp(re.source, re.flags).test(text);
  for (const [re, name] of [[RECORD_GATE, 'recordGate'], [REFUSE, 'refuse']]) {
    assert.ok(once(re, `${name}('CODE')`), `${name} 单引号必须能扫到`);
    assert.ok(once(re, `${name}("CODE")`), `${name} 双引号必须能扫到`);
    assert.ok(!once(re, `${name}(\`CODE\`)`), '模板字符串不在覆盖面内（已知上限）');
  }
});

test('blame-code-mapped：未登记的 refuse 决策码 → 命中（这是 recordGate(变量) 那条通路）', () => {
  // 跨行调用形态与真仓一致：refuse 的码在下一行。
  const dir = tmpLib({
    'lib/concerto-gate-policy.js': [
      'function decide() {',
      '  return refuse(',
      "    'NEW_DECISION_CODE',",
      "    '原因',",
      '    null,',
      '  );',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const hits = HITS(dir);
    assert.equal(hits.length, 1, JSON.stringify(hits));
    assert.equal(hits[0].path, 'lib/concerto-gate-policy.js');
    assert.equal(hits[0].line, 2, '指到调用起点那一行（跨行实参也要认出来）');
    assert.match(hits[0].evidence, /NEW_DECISION_CODE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：分支起点有的码被删掉 → FAIL BLAME_TABLE_REGRESSED（删键实验，防假绿）', () => {
  const dir = makeRepo({ 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA', 'BETA']) });
  try {
    gitIn(dir, 'checkout', '-b', 'issue-1');
    // 两张表一起删掉 BETA：闭集缩了水，判定必须红，别让人靠删登记换放行。
    writeFiles(dir, { 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA']) });
    commitAll(dir, 'drop BETA');
    const res = VERDICT(dir);
    assert.equal(res.verdict, 'FAIL', formatReport(res));
    assert.ok(
      res.hits.some((h) => /BLAME_TABLE_REGRESSED/.test(h.evidence) && /BETA/.test(h.evidence)),
      `删掉分支起点已有的码应报 BLAME_TABLE_REGRESSED：${JSON.stringify(res.hits)}`,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：新增闸码在副本表里登记了就不再 FAIL（#189 的形态）', () => {
  // 副本 HEAD 表里有 NEW_IN_COPY，宿主进程内那两张表里**必然没有** —— 表源若仍是宿主就必红。
  const dir = makeRepo({ 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA']) });
  try {
    gitIn(dir, 'checkout', '-b', 'issue-2');
    writeFiles(dir, {
      'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA', 'NEW_IN_COPY']),
      'lib/gates.js': "export function g() {\n  return recordGate('NEW_IN_COPY');\n}\n",
    });
    commitAll(dir, 'add code');
    const res = VERDICT(dir);
    assert.equal(res.verdict, 'PASS', formatReport(res));
    assert.deepEqual(res.hits, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：整棵树都是新增行（表在盘上、HEAD 里没有）→ 用盘上那份判，不 UNKNOWN', () => {
  // scripts/self-check-constraints.mjs 的形状：lib/** 复制进临时仓、不提交（全新增行）。
  // 这里用 git rm --cached 造出同一形状：HEAD 里没有表文件，盘上有。
  const dir = makeRepo({ 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA']), 'readme.md': 'x\n' });
  try {
    gitIn(dir, 'checkout', '-b', 'issue-9');
    writeFiles(dir, {
      'lib/gates.js': "export function g() {\n  return recordGate('NEW_GATE_CODE');\n}\n",
      'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA', 'NEW_GATE_CODE']),
    });
    commitAll(dir, 'all new lines');
    gitIn(dir, 'rm', '--cached', '-q', 'lib/concerto-knowledge-blame.js');
    gitIn(dir, 'commit', '-q', '--amend', '--no-edit', '--no-verify');
    const res = VERDICT(dir);
    assert.equal(res.verdict, 'PASS', formatReport(res));
    assert.deepEqual(res.hits, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：表源读不出来 → UNKNOWN，reason 指明清不了', () => {
  // 本仓副本的形状（引擎哨兵在），但表文件被删了 —— 判不了，不许当通过。
  const dir = makeRepo({ 'lib/constraint-engine.js': 'export const x = 1;\n' });
  try {
    gitIn(dir, 'checkout', '-b', 'issue-3');
    writeFiles(dir, { 'lib/gates.js': "export function g() {\n  return recordGate('ALPHA');\n}\n" });
    commitAll(dir, 'add code');
    const res = VERDICT(dir);
    assert.equal(res.verdict, 'UNKNOWN', formatReport(res));
    assert.match(String(res.reason), /表源=host/);
    assert.match(String(res.reason), /concerto-knowledge-blame\.js/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：树里没有本仓引擎（别的仓/夹具仓）→ 不适用，不 UNKNOWN 也不红', () => {
  const dir = makeRepo({ 'src/app.js': 'x\n' });
  try {
    gitIn(dir, 'checkout', '-b', 'issue-8');
    writeFiles(dir, { 'lib/web-dist/concerto.js': "export function g() {\n  return recordGate('ALPHA');\n}\n" });
    commitAll(dir, 'add code');
    const res = VERDICT(dir);
    assert.equal(res.verdict, 'PASS', formatReport(res));
    assert.deepEqual(res.hits, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：表源只认 HEAD，不认脏工作区（工作区里补登记不算数）', () => {
  const dir = makeRepo({ 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA']) });
  try {
    gitIn(dir, 'checkout', '-b', 'issue-4');
    writeFiles(dir, { 'lib/gates.js': "export function g() {\n  return recordGate('UNCOMMITTED_CODE');\n}\n" });
    commitAll(dir, 'gate uses new code');
    // 只改工作区、不提交：脏工作区不能当判据源，否则删/补一行登记就能骗过闸。
    writeFiles(dir, { 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA', 'UNCOMMITTED_CODE']) });
    const res = VERDICT(dir);
    assert.equal(res.verdict, 'FAIL', formatReport(res));
    assert.ok(res.hits.some((h) => /UNCOMMITTED_CODE/.test(h.evidence)), JSON.stringify(res.hits));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：本仓（扫描树与分支起点一致）仍 PASS，没放松', () => {
  const res = VERDICT(repoRoot);
  assert.equal(res.verdict, 'PASS', formatReport(res));
  assert.deepEqual(res.hits, []);
});

test('blame-code-mapped：recordGate(变量) 与 code: 返回码都不算台账码（反例，零命中）', () => {
  const dir = tmpLib({
    'lib/gates.js': [
      'export function g(code) {',
      '  recordGate(code);', // 变量调用：由 refuse 面覆盖，本判据不直接判
      "  return { ok: false, code: 'COMMIT_OUT_OF_SCOPE' };", // 返回码：不进台账，不在覆盖面内
      '}',
      '',
    ].join('\n'),
  });
  try {
    assert.deepEqual(HITS(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blame-code-mapped：本仓 lib/ 零命中（全量台账码都已登记）', () => {
  // 走引擎（有 ctx.base）而不是裸 run()：防倒退闸的基线是分支起点，裸 run() 没有 base 只能退回宿主表。
  assert.deepEqual(VERDICT(repoRoot).hits, []);
});

// ── #217：tableSource（判据用的是哪份归因表）──
// 同一棵副本在宿主进程内与子进程里能给出相反 verdict（#209 FAIL×3、#196 FAIL×6，都是宿主旧表造的假红）。
// 这三条钉住「回执说清用的哪份表」+「宿主表出 hits 时显式警告」+「键集合差集不许静默」。

test('#217：tableSource=tree:<sha>，sha 就是被扫树的 HEAD', () => {
  const dir = makeRepo({ 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA']) });
  try {
    gitIn(dir, 'checkout', '-b', 'issue-217-tree');
    writeFiles(dir, { 'lib/gates.js': "export function g() {\n  return recordGate('ALPHA');\n}\n" });
    commitAll(dir, 'add gate');
    const head = gitIn(dir, 'rev-parse', 'HEAD').trim();
    const res = VERDICT(dir);
    assert.equal(res.tableSource, `tree:${head}`, formatReport(res));
    assert.ok(formatReport(res).includes(`表源: tree:${head}`), '报告里也要有一行表源');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#217：走宿主表且出 hits → tableSource=host:* 且报告出现「可能是假红」警告（不改 verdict）', () => {
  // 本仓副本的形状但表文件没了（引擎哨兵在）：表源退回宿主进程，gates.js 的码宿主表里没有 → 命中。
  // 这正是 #196 审校那一轮的形状：宿主旧表把副本里的码报成未登记。
  const dir = makeRepo({ 'lib/constraint-engine.js': 'export const x = 1;\n' });
  try {
    gitIn(dir, 'checkout', '-b', 'issue-217-host');
    writeFiles(dir, { 'lib/gates.js': "export function g() {\n  return recordGate('ALPHA');\n}\n" });
    commitAll(dir, 'add code');
    const res = VERDICT(dir);
    assert.match(String(res.tableSource), /^host:/, formatReport(res));
    assert.ok(res.hits.length > 0, `夹具必须真出 hits（否则警告分支没被走到）：${JSON.stringify(res.hits)}`);
    assert.ok(
      res.warnings.some((w) => /可能是假红/.test(w) && /constraint-cli\.mjs/.test(w)),
      `走宿主表出 hits 必须在 warnings 里说「可能是假红，用子进程复算」：${res.warnings.join('\n')}`,
    );
    assert.match(formatReport(res), /可能是假红/, '报告（合并闸/工具回执都读它）里也要有这条');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#217：宿主表比被扫树表少一个码 → warnings 写出该码名（差集不许静默）', () => {
  // 树表里登记了一个宿主进程内那两张表必然没有的码（#209 的真实形状：副本新增闸码）。
  const dir = makeRepo({ 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA', 'HOST_TABLE_MISSING_CODE']) });
  try {
    gitIn(dir, 'checkout', '-b', 'issue-217-diff');
    writeFiles(dir, {
      'lib/gates.js': "export function g() {\n  return recordGate('HOST_TABLE_MISSING_CODE');\n}\n",
    });
    commitAll(dir, 'add code');
    const res = VERDICT(dir);
    assert.equal(res.verdict, 'PASS', formatReport(res));
    assert.match(String(res.tableSource), /^tree:/, formatReport(res));
    assert.ok(
      res.warnings.some((w) => /宿主 CODE_KIND 少/.test(w) && /HOST_TABLE_MISSING_CODE/.test(w)),
      `宿主表少的码必须出现在 warnings 差集里：${res.warnings.join('\n')}`,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── #226：合并现场（HEAD 仍是主干、索引是合并结果）──
// 合并闸是 `git merge --no-ff --no-commit` → 跑测试 → commit（#189）。测试跑的时候 HEAD 还没动，
// 表源读 HEAD 就会把「本单新增闸码并同步登记」判成「新码未登记」——新增闸码的单必被自己的闸判红
// （#209 族第 4 次，实测卡住 #187 合并：717 pass / 2 fail，合完再跑同一份用例 18/18 全绿）。

test('#226：合并中（HEAD 仍是主干）→ 表源读索引，新增闸码的单 PASS', () => {
  const dir = makeRepo({ 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA']) });
  try {
    gitIn(dir, 'checkout', '-q', '-b', 'issue-226');
    writeFiles(dir, {
      'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA', 'NEW_IN_MERGE']),
      'lib/gates.js': "export function g() {\n  return recordGate('NEW_IN_MERGE');\n}\n",
    });
    commitAll(dir, 'add new code');
    gitIn(dir, 'checkout', '-q', 'main');
    gitIn(dir, 'merge', '--no-ff', '--no-commit', 'issue-226');
    // 合成现场必须真的是缺陷形状：HEAD 表落后于索引（合并结果）。
    assert.ok(!gitIn(dir, 'show', `HEAD:${BLAME_REL}`).includes('NEW_IN_MERGE'), 'HEAD 表里不该有新码');
    assert.ok(gitIn(dir, 'show', `:${BLAME_REL}`).includes('NEW_IN_MERGE'), '索引里必须有新码');
    const res = VERDICT(dir);
    assert.equal(res.verdict, 'PASS', formatReport(res));
    assert.deepEqual(res.hits, []);
    assert.match(String(res.tableSource), /^merge:[0-9a-f]{7}\.\.[0-9a-f]{7}$/, formatReport(res));
    assert.ok(
      res.warnings.some((w) => /索引/.test(w) && /不是 HEAD/.test(w)),
      `报告里必须显式说「判据源是合并结果的索引」：${res.warnings.join('\n')}`,
    );
    assert.match(formatReport(res), /表源: merge:/, '报告里也要有一行表源');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#226：合并中只改工作区（未暂存）→ 仍按索引判，仍然 FAIL（作弊路径没被打开）', () => {
  const dir = makeRepo({ 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA']) });
  try {
    gitIn(dir, 'checkout', '-q', '-b', 'issue-226-cheat');
    writeFiles(dir, { 'lib/gates.js': "export function g() {\n  return recordGate('UNSTAGED_IN_MERGE');\n}\n" });
    commitAll(dir, 'gate uses new code');
    gitIn(dir, 'checkout', '-q', 'main');
    gitIn(dir, 'merge', '--no-ff', '--no-commit', 'issue-226-cheat');
    // 索引（合并结果）里没有这条登记；只在工作区补、不 git add —— 不算证据。
    writeFiles(dir, { 'lib/concerto-knowledge-blame.js': tableSrc(['ALPHA', 'UNSTAGED_IN_MERGE']) });
    const res = VERDICT(dir);
    assert.equal(res.verdict, 'FAIL', formatReport(res));
    assert.ok(res.hits.some((h) => /UNSTAGED_IN_MERGE/.test(h.evidence)), JSON.stringify(res.hits));
    assert.match(formatReport(res), /表源=合并结果的索引/, '命中里要写清用的是索引表');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
