// #68：shell-template-injection —— 模板插值进 shell / 正则 sink 必须过白名单或显式声明。
// 钉住三件事：真注入 FAIL；三个出口（表达式消毒 / 同文件赋值消毒 / gate: safe 带理由）放行；
// #67 的真实写法不被误杀（这条闸的价值全在「不误报」上，误报会让人直接关掉它）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILTIN, checkDiff } from '../lib/concerto-constraints.js';
import { STATE_PROBES } from '../lib/constraint-defs-injection.js';

const ID = 'shell-template-injection';

const HERE = fileURLToPath(new URL('.', import.meta.url));

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** 临时仓：空提交当基线，正文当未跟踪文件（collectDiff 会把未跟踪文件算成全新增行）。 */
function withRepo(body) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-injection-'));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@e.com']);
  git(dir, ['config', 'user.name', 't']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', 'base']);
  mkdirSync(join(dir, 'lib'), { recursive: true });
  writeFileSync(join(dir, 'lib', 'app.js'), `${body.join('\n')}\n`, 'utf8');
  return dir;
}

function run(lines) {
  const dir = withRepo(lines);
  try {
    const res = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    return { ...res, mine: res.hits.filter((h) => h.id === ID) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('真注入：模板插值直接拼进 shell 命令 → FAIL', () => {
  const res = run([
    'export async function f(runCommand, from) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  return runCommand(`git log --grep="${from}"`);',
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1);
  assert.equal(res.mine[0].level, 'FAIL');
  assert.match(res.mine[0].evidence, /\$\{from\}/, '命中行要点出违规插值名');
});

test('消毒器直包：${normalizeIssueId(from)} → 不命中', () => {
  const res = run([
    'export function f(runCommand, from) {',
    '  return runCommand(`git log --grep="${normalizeIssueId(from)}"`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('变量已消毒：同文件 const id = normalizeIssueId(raw) → 不命中', () => {
  const res = run([
    'export function f(runCommand, raw) {',
    '  const id = normalizeIssueId(raw);',
    '  return runCommand(`git show ${id}`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('显式声明：上一行 // gate: safe 带理由 → 不命中', () => {
  const res = run([
    'export function f(prefix) {',
    '  // gate: safe prefix 来自模块常量表，不接用户输入',
    '  return new RegExp(`${prefix}.*`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('声明理由为空：// gate: safe 不算出口 → 仍 FAIL', () => {
  const res = run([
    'export function f(prefix) {',
    '  // gate: safe',
    // gate: safe 测试夹具：下面是被测样例文本（夹具里那句空理由 gate 才是被测对象），不是真的 RegExp 调用
    '  return new RegExp(`${prefix}.*`);',
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1, '空理由不是声明');
});

test('无插值：普通字符串实参 → 不命中', () => {
  const res = run([
    'export function f(runCommand) {',
    "  return runCommand('git status');",
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#67 真实写法：const from = normalizeIssueId(args.from) 后插值 → PASS（不误杀）', () => {
  const res = run([
    'export async function regress(runCommand, args) {',
    '  const from = normalizeIssueId(args.from);',
    '  return runCommand(`git log --oneline --grep="^merge issue-${from}$" -1`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
  // #404 起「只改 lib、没留 changelog.d 碎片」本身就是一条 WARN，整轮 verdict 不再可能是 PASS
  // （夹具就是一个 lib-only diff）。这条用例要钉的是「不误杀」——所以钉「没有 FAIL」，
  // 而不是钉一个与本判据无关的全局 PASS。
  assert.notEqual(res.verdict, 'FAIL', JSON.stringify(res.hits));
});

test('边界：字符串拼接不在范围（宁可漏报）', () => {
  const res = run([
    'export function f(runCommand, from) {',
    "  return runCommand('git log --grep=' + from);",
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

// 下面四条是 #68 审校打回的误报/漏报，钉住「闸不许咬自己的夹具」与「豁免不许跨作用域」。

test('边界：sink 藏在字符串字面量里仍命中（已知误报，靠 gate: safe 声明）', () => {
  const res = run([
    'export const FIXTURE = [',
    "  '  return runCommand(`git log --grep=\"${from}\"`);',",
    '];',
  ]);
  assert.equal(res.mine.length, 1, '不做字符串跟踪，字面量里的样例文本也会命中');

  const declared = run([
    'export const FIXTURE = [',
    '  // gate: safe 这一行是被测样例文本，不是真的 runCommand 调用',
    "  '  return runCommand(`git log --grep=\"${from}\"`);',",
    '];',
  ]);
  assert.equal(declared.mine.length, 0, JSON.stringify(declared.mine));
});

test('豁免跨作用域：另一个函数里的消毒赋值不算数 → 仍 FAIL', () => {
  const res = run([
    'export function sanitize(raw) {',
    '  const from = normalizeIssueId(raw);',
    '  return from;',
    '}',
    'export function f(runCommand, from) {',
    '  return runCommand(`git log --grep="${from}"`);',
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('豁免看行序：调用之后的消毒赋值不算数 → 仍 FAIL', () => {
  const res = run([
    'export function f(runCommand, from) {',
    '  const cmd = runCommand(`git log --grep="${from}"`);',
    '  const from2 = normalizeIssueId(from);',
    '  return [cmd, from2];',
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('shelljs 的 shell.exec / sh.exec 是真 sink → 命中', () => {
  const res = run([
    'export function f(shell, from) {',
    '  return shell.exec(`git log --grep="${from}"`);',
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('re.exec 仍放过（正则匹配不是 shell sink）', () => {
  const res = run([
    'export function f(re, from) {',
    '  return re.exec(`issue-${from}`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

// #77：模板不在第一个实参（`spawn('sh', ['-c', `…`])` 是最常见的 shell 包装写法）。
test('#77 非首参模板：spawn(\'sh\', [\'-c\', `git log ${id}`]) 未消毒 → FAIL', () => {
  const res = run([
    'export function f(spawn, id) {',
    "  return spawn('sh', ['-c', `git log --grep=${id}`]);",
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1);
  assert.match(res.mine[0].evidence, /\$\{id\}/);
});

test('#77 非首参模板：插值走 normalizeIssueId → 放行', () => {
  const res = run([
    'export function f(spawn, id) {',
    "  return spawn('sh', ['-c', `git log --grep=${normalizeIssueId(id)}`]);",
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#77 非首参模板：上一行 // gate: safe 带理由 → 放行', () => {
  const res = run([
    'export function f(spawn, id) {',
    '  // gate: safe id 来自模块常量表，不接用户输入',
    "  return spawn('sh', ['-c', `git log --grep=${id}`]);",
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('条数不漂移：BUILTIN 与文档附录 A 逐条一致', () => {
  const doc = readFileSync(join(HERE, '..', 'docs', 'scheduling-architecture.md'), 'utf8');
  const appendix = doc.slice(doc.indexOf('附录 A：内置默认判据集'));
  const rows = [...appendix.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]);
  const want = BUILTIN.map((d) => d.id);
  const missing = want.filter((id) => !rows.includes(id));
  const extra = rows.filter((id) => !want.includes(id));
  assert.deepEqual(
    { missing, extra },
    { missing: [], extra: [] },
    `附录 A 与 BUILTIN 不一致：表格缺 ${missing.join(',') || '无'}；表格多 ${extra.join(',') || '无'}`,
  );
  assert.ok(
    appendix.includes(`内置默认判据集（v1，${BUILTIN.length} 条）`),
    `附录 A 的条数没跟着 BUILTIN 走（应为 ${BUILTIN.length} 条）`,
  );
});

// #76 审校遗留：工具 description 里的「内置 N 条」在 lib/tools-introspect.js（#112 拆分），附录 A 的比对抓不到它。
// #201 审校遗留：lib/concerto-constraints.js 的头注释也写条数，同样抓不到（曾停在「内置 16 条」）。
// 弱校验：扫出这两处源码里的「内置 N 条」必须等于 BUILTIN.length —— 再漂一次就能被抓到。
test('条数不漂移：lib/tools-introspect.js 与 lib/concerto-constraints.js 的「内置 N 条」跟 BUILTIN.length 对齐', () => {
  const files = ['lib/tools-introspect.js', 'lib/concerto-constraints.js'];
  for (const p of files) {
    const src = readFileSync(join(HERE, '..', p), 'utf8');
    const counts = [...src.matchAll(/内置 (\d+) 条/g)].map((m) => Number(m[1]));
    assert.ok(counts.length > 0, `${p} 里应至少有一处「内置 N 条」文案`);
    for (const n of counts) {
      assert.equal(n, BUILTIN.length, `${p} 写「内置 ${n} 条」，实际 BUILTIN.length=${BUILTIN.length} —— 条数漂了`);
    }
  }
});

// ---------------------------------------------------------------------------
// #80：嵌套模板与判不了信号
// ---------------------------------------------------------------------------

test('#80 嵌套模板：三元内层带注入 ${x ? `--author=${x}` : "--all"} → FAIL', () => {
  const res = run([
    'export function f(runCommand, x) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  return runCommand(`git log ${x ? `--author=${x}` : "--all"}`);', // gate: safe 测试夹具
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1);
  // evidence 要点名内层的 --author=${x}
  assert.match(res.mine[0].evidence, /--author=\$\{x\}/, JSON.stringify(res.mine[0]));
});

test('#80 嵌套模板：三元内层 ${x ? `--grep=${x}` : ""} → 也命中（内层插值是真注入点）', () => {
  const res = run([
    'export function f(runCommand, x) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  return runCommand(`git log ${x ? `--grep=${x}` : ""}`);', // gate: safe 测试夹具
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('#80 嵌套模板：内层插值过消毒器 → 放行', () => {
  const res = run([
    'export function f(runCommand, x) {',
    '  return runCommand(`git log ${x ? `--author=${normalizeIssueId(x)}` : "--all"}`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#80 嵌套模板：内层消毒、外层另一分支裸插值 → 仍 FAIL（外层文本盖不住第二分支）', () => {
  const res = run([
    'export function f(runCommand, x, ok) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  return runCommand(`git log ${ok ? `--author=${normalizeIssueId(x)}` : `--grep=${x}`}`);', // gate: safe 测试夹具
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('#80 gate: safe 只豁免当前 sink：同一行第二个未声明的 sink → FAIL', () => {
  const res = run([
    'export function f(runCommand, id, x) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  runCommand(`git log --grep="${id}"`); // gate: safe id 已锚定  runCommand(`echo ${x}`);', // gate: safe 测试夹具
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.match(res.mine[0].evidence, /\$\{x\}/, JSON.stringify(res.mine[0]));
});

// ---------------------------------------------------------------------------
// #82：正文里的转义反引号不是嵌套模板起点
// ---------------------------------------------------------------------------

test('#82 正文含转义反引号 + 未消毒插值 → FAIL（修前 fail-open 放过）', () => {
  const res = run([
    'export function f(runCommand, from) {',
    // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
    '  return runCommand(`git log --grep="\\`${from}"`);', // gate: safe 测试夹具
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.match(res.mine[0].evidence, /\$\{from\}/, JSON.stringify(res.mine[0]));
});

test('#82 正文含转义反引号 + 插值已消毒 → 放行', () => {
  const res = run([
    'export function f(runCommand, from) {',
    '  return runCommand(`git log --grep="\\`${normalizeIssueId(from)}"`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#82 正文只有转义反引号、无插值 → 不命中', () => {
  const res = run([
    'export function f(runCommand) {',
    '  return runCommand(`git log --grep="\\`"`);',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#80 已知边界（不修）：跨行实参列表维持放过', () => {
  const res = run([
    'export function f(runCommand, id) {',
    '  runCommand(',
    '    `git log --grep="${id}"`,',
    '  );',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

// ---------------------------------------------------------------------------
// #90：搬家豁免 —— 基线里已有的同文本行不算本单新引入，拆分/重命名文件不再被闸锁死
// ---------------------------------------------------------------------------

/**
 * 仓库基线含 baseFiles（path → 行数组），提交后由 change 函数改工作区。
 * 基线是 main 上的提交，改动留在工作区 → collectDiff 看到的就是「相对 main 的改动」。
 */
function repoWithBase(baseFiles, change) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-move-'));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@e.com']);
  git(dir, ['config', 'user.name', 't']);
  for (const [path, lines] of Object.entries(baseFiles)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  change(dir);
  return dir;
}

function runMoved(baseFiles, change, opts = {}) {
  const dir = repoWithBase(baseFiles, change);
  try {
    const res = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN, ...opts });
    return { ...res, mine: res.hits.filter((h) => h.id === ID) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const DANGER = 'export function removeWorktree(runCommand, dir, worktree) {';
// gate: safe 测试夹具（字符串，不是真 sink）：这一行是喂给临时 repo 的用例正文
const DANGER_LINE = '  return runCommand(`git worktree remove --force "${worktree}"`);'; // gate: safe 测试夹具：字符串常量，不是真 sink，本文件永不执行

test('#90 搬家豁免：同一行从 A 文件搬到 B 文件 → 不命中（既有代码换位置，不是新注入）', () => {
  const res = runMoved(
    { 'lib/a.js': [DANGER, DANGER_LINE, '}'] },
    (dir) => {
      rmSync(join(dir, 'lib/a.js'));
      writeFileSync(join(dir, 'lib/b.js'), `${[DANGER, DANGER_LINE, '}'].join('\n')}\n`, 'utf8');
    },
    { declaredDeletes: ['lib/a.js'] },
  );
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
  // 整体可能是 WARN：`irreversible` 这类 WARN 判据仍会咬搬家的行（#90 明确只修这条，见报告）。
  assert.notEqual(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.ok(res.hits.every((h) => h.id !== ID));
});

test('#90 豁免不漏真注入：同形状的行在新文件里新增（基线没有）→ 仍 FAIL', () => {
  const res = runMoved(
    { 'lib/a.js': ['export function ok(runCommand) {', "  return runCommand('git status');", '}'] },
    (dir) => {
      writeFileSync(join(dir, 'lib/b.js'), `${[DANGER, DANGER_LINE, '}'].join('\n')}\n`, 'utf8');
    },
  );
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.match(res.mine[0].evidence, /\$\{worktree\}/);
});

test('#90 豁免不漏真注入：全新模板注入 runCommand(`x ${userInput}`) → FAIL', () => { // gate: safe 测试夹具：用例标题是说明文本，不是真实 sink
  const res = runMoved(
    { 'lib/a.js': ['export function ok(runCommand) {', "  return runCommand('git status');", '}'] },
    (dir) => {
      writeFileSync(
        join(dir, 'lib/b.js'),
        `${['export function f(runCommand, userInput) {', '  return runCommand(`x ${userInput}`);', '}'].join('\n')}\n`, // gate: safe 测试夹具：待写文件正文是字符串常量，不是真 sink
        'utf8',
      );
    },
  );
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.match(res.mine[0].evidence, /\$\{userInput\}/);
});

test('#90 豁免只认同文本：基线行改一个变量名就不算搬家 → FAIL', () => {
  const res = runMoved(
    { 'lib/a.js': [DANGER, DANGER_LINE, '}'] },
    (dir) => {
      writeFileSync(
        join(dir, 'lib/b.js'),
        // gate: safe 测试夹具（字符串，不是真 sink）
        `${[DANGER, '  return runCommand(`git worktree remove --force "${other}"`);', '}'].join('\n')}\n`, // gate: safe 测试夹具：待写文件正文是字符串常量，不是真 sink
        'utf8',
      );
    },
  );
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.match(res.mine[0].evidence, /\$\{other\}/);
});

test('#90 豁免不认「复制」：源文件只是被无关改动、该行原样复制进新文件 → FAIL', () => {
  // 审校实测过的洞：按「基线任一文件的全部行」豁免时，对 a.js 做任意一次无关改动，
  // 它的裸插值行就能被复制到 b.js 且不被拦。豁免只认本 diff 的 - 行，复制源没删 → 照判。
  const res = runMoved(
    { 'lib/a.js': [DANGER, DANGER_LINE, '}'] },
    (dir) => {
      writeFileSync(join(dir, 'lib/a.js'), `${[DANGER, DANGER_LINE, '}', '// 无关改动'].join('\n')}\n`, 'utf8');
      writeFileSync(join(dir, 'lib/b.js'), `${[DANGER, DANGER_LINE, '}'].join('\n')}\n`, 'utf8');
    },
  );
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.equal(res.mine[0].path, 'lib/b.js');
});

test('#90 搬家豁免认「重命名 + 拆出片段」：git mv 后把行从新文件搬去另一个文件 → 不命中', () => {
  // 审校发现的 rename 盲区：之前按基线新路径读内容，rename 后 git show base:新路径 恒空。
  // 按 - 行判定后天然成立：拆走的行在重命名后的文件 hunk 里有对应 - 行。
  const res = runMoved(
    { 'lib/a.js': [DANGER, DANGER_LINE, '}'] },
    (dir) => {
      git(dir, ['mv', 'lib/a.js', 'lib/b.js']);
      writeFileSync(join(dir, 'lib/b.js'), `${[DANGER, '}'].join('\n')}\n`, 'utf8');
      writeFileSync(join(dir, 'lib/c.js'), `${[DANGER, DANGER_LINE, '}'].join('\n')}\n`, 'utf8');
    },
  );
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#110 搬家豁免按空白归一化：同一行文本、缩进层级不同（旧文件删+新文件加）→ 不命中', () => {
  // 函数从模块级搬进嵌套/类里，缩进变多但文本内容相同——之前 trim() 逐字比对会误报 FAIL。
  const res = runMoved(
    { 'lib/a.js': [DANGER, DANGER_LINE, '}'] },
    (dir) => {
      rmSync(join(dir, 'lib/a.js'));
      writeFileSync(
        join(dir, 'lib/b.js'),
        `${[DANGER, '    return runCommand(`git worktree remove --force "${worktree}"`);', '}'].join('\n')}\n`, // gate: safe 测试夹具：待写文件正文是字符串常量，不是真 sink
        'utf8',
      );
    },
    { declaredDeletes: ['lib/a.js'] },
  );
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
  assert.notEqual(res.verdict, 'FAIL', JSON.stringify(res.hits));
});

test('#110 归一化不扩大豁免：缩进不同但内容不同的行（换变量名）→ 仍 FAIL', () => {
  const res = runMoved(
    { 'lib/a.js': [DANGER, DANGER_LINE, '}'] },
    (dir) => {
      writeFileSync(
        join(dir, 'lib/b.js'),
        `${[DANGER, '    return runCommand(`git worktree remove --force "${other}"`);', '}'].join('\n')}\n`, // gate: safe 测试夹具：待写文件正文是字符串常量，不是真 sink
        'utf8',
      );
    },
  );
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.match(res.mine[0].evidence, /\$\{other\}/);
});

test('#90 纯 rename（无内容改动）→ 0 命中：重命名本身不产生新增行，无需豁免', () => {
  const res = runMoved(
    { 'lib/a.js': [DANGER, DANGER_LINE, '}'] },
    (dir) => { git(dir, ['mv', 'lib/a.js', 'lib/b.js']); },
  );
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#90 rename 同时把旧行复制进新文件（源文件仍在）→ 仍 FAIL：那是复制不是搬家', () => {
  // 审校把这条叫「重命名场景仍被锁死」，定性错误：c.js 那行是真新增的复制，恰恰要拦；
  // 纯 rename 不产生 + 行，不存在「被锁死」。
  const res = runMoved(
    { 'lib/a.js': [DANGER, DANGER_LINE, '}'] },
    (dir) => {
      git(dir, ['mv', 'lib/a.js', 'lib/b.js']);
      writeFileSync(join(dir, 'lib/c.js'), `${[DANGER, DANGER_LINE, '}'].join('\n')}\n`, 'utf8');
    },
  );
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.equal(res.mine[0].path, 'lib/c.js');
});

test('#90 无基线（空仓）时豁免不生效：既有用例口径不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-move-legacy-'));
  try {
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 't@e.com']);
    git(dir, ['config', 'user.name', 't']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'base']);
    mkdirSync(join(dir, 'lib'), { recursive: true });
    writeFileSync(join(dir, 'lib', 'a.js'), `${[DANGER, DANGER_LINE, '}'].join('\n')}\n`, 'utf8');
    const res = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    assert.equal(res.hits.filter((h) => h.id === ID).length, 1, '空基线里没有可豁免的行');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #98：gate-engine-no-static-import —— 合并闸不得静态 import 判据引擎。
// 钉住五形态：from-import / require / 副作用 import / 动态 import() / 模板字面量动态 import；
// 出口复用 #68
// 的 `// gate: safe <理由>`（空理由不放行）；允许 ./constraint-cli.mjs。
// ---------------------------------------------------------------------------

const GATE_ID = 'gate-engine-no-static-import';

function runGate(file, lines) {
  const dir = withRepo(['']);
  try {
    writeFileSync(join(dir, 'lib', file), `${lines.join('\n')}\n`, 'utf8');
    const res = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    return { ...res, mine: res.hits.filter((h) => h.id === GATE_ID) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ENGINE_IMPORTS = {
  esm: "import { checkDiff } from './concerto-constraints.js';",
  esmSideEffect: "import './concerto-constraints.js';",
  cjs: "const engine = require('./concerto-constraints.js');",
  dynamic: "const engine = await import('./concerto-constraints.js');",
  // #102：模板字面量形动态调用 —— 引号换成反引号就不该绕过（import 与 require 同口径）。
  dynamicTemplate: 'const engine = await import(`./concerto-constraints.js`);',
  requireTemplate: 'const engine = require(`./concerto-constraints.js`);',
  // #102：插值里拼模块名，整行没有引擎名字面量 —— 只认形状、不解析插值。
  dynamicTemplateExpr: 'const engine = await import(`${name}.js`);',
  requireTemplateExpr: 'const engine = require(`./${name}.js`);',
};

const ENGINE_FILES = ['concerto-gates-merge.js', 'concerto-gate-policy.js'];

for (const file of ENGINE_FILES) {
  for (const [kind, line] of Object.entries(ENGINE_IMPORTS)) {
    test(`#98 ${file}：${kind} 静态导入判据引擎 → FAIL`, () => {
      const res = runGate(file, [`// ${kind}`, line]);
      assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
      assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
      assert.equal(res.mine[0].path, `lib/${file}`);
      assert.equal(res.mine[0].level, 'FAIL');
    });
  }
}

test('#98 引擎子进程导入 ./constraint-cli.mjs → 不命中', () => {
  const res = runGate('concerto-gates-merge.js', [
    "import { fileURLToPath } from 'node:url';",
    "const CONSTRAINT_CLI = fileURLToPath(new URL('./constraint-cli.mjs', import.meta.url));",
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#98 gate: safe 带理由 → 放行（复用 #68 出口，非行首也认）', () => {
  const res = runGate('concerto-gate-policy.js', [
    `import { formatReport } from './concerto-constraints.js'; // gate: safe 仅做报告格式化兜底`,
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#98 gate: safe 空理由 → 不放行', () => {
  const res = runGate('concerto-gates-merge.js', [
    "import { checkDiff } from './concerto-constraints.js'; // gate: safe",
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
});

test('#98 gate: safe 理由写在紧邻上一行 → 也放行（与 shell 规则同口径）', () => {
  const res = runGate('concerto-gates-merge.js', [
    '// gate: safe 报告格式化兜底，判定仍走子进程',
    "import { formatReport } from './concerto-constraints.js';",
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#102 模板字面量动态 import 带 gate: safe 理由 → 仍可放行（不封死出口）', () => {
  const res = runGate('concerto-gates-merge.js', [
    'const engine = await import(`./concerto-constraints.js`); // gate: safe 历史兜底，判定仍走子进程',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#98 真仓现状：把 lib/concerto-gates-merge.js 与 lib/concerto-gate-policy.js 当新增行 → 0 命中', () => {
  // 若这里 FAIL，说明有人往两个文件里塞了新的静态引擎导入且没写 gate: safe —— 那是真残留。
  const dir = withRepo(['']);
  try {
    for (const file of ENGINE_FILES) {
      const text = readFileSync(join(HERE, '..', 'lib', file), 'utf8');
      writeFileSync(join(dir, 'lib', file), text, 'utf8');
    }
    const res = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    // 其余判据（如 shell 模板）不在本条管辖内，只盯自己的 id。
    assert.equal(res.hits.filter((h) => h.id === GATE_ID).length, 0, JSON.stringify(res.hits));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #201：读状态失败一律 Unknown→拒，不许拿 `x &&` 当成「没变化」
// ---------------------------------------------------------------------------

const PROBE_ID = 'state-probe-failopen';

function runProbe(lines) {
  const dir = withRepo(lines);
  try {
    const res = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    return { ...res, mine: res.hits.filter((h) => h.id === PROBE_ID) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PROBE_HEAD = "import { worktreeState } from './concerto-worktree.js';";

test('#201 读不出状态被 `x &&` 短路、文件里没有 fail-closed 出口 → FAIL', () => {
  const res = runProbe([
    PROBE_HEAD,
    'export function gate(worktree, want) {',
    '  const now = worktreeState(worktree);',
    '  if (now && now.sha !== want) return { ok: false, code: "REVIEW_STALE" };',
    '  return { ok: true };',
    '}',
  ]);
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.hits));
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.equal(res.mine[0].level, 'FAIL');
  assert.match(res.mine[0].evidence, /now 是读状态的结果/);
});

test('#201 同一文件里有 `if (!now)` 否定分支 → 放行（fail closed）', () => {
  const res = runProbe([
    PROBE_HEAD,
    'export function gate(worktree, want) {',
    '  const now = worktreeState(worktree);',
    '  if (!now) return { ok: false, code: "REVIEW_UNVERIFIED" };',
    '  if (now && now.sha !== want) return { ok: false, code: "REVIEW_STALE" };',
    '  return { ok: true };',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#201 `x == null` 同样算否定分支（写法不作要求）', () => {
  const res = runProbe([
    PROBE_HEAD,
    'export function gate(worktree, want) {',
    '  const now = worktreeState(worktree);',
    '  if (now == null) return { ok: false, code: "REVIEW_UNVERIFIED" };',
    '  if (now) return { ok: now.sha !== want };',
    '  return { ok: true };',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#201 不是读状态的变量（普通布尔）→ 不误杀', () => {
  const res = runProbe([
    'export function gate(landed) {',
    '  const needsApproval = Boolean(landed);',
    '  if (needsApproval && landed) return { ok: false };',
    '  return { ok: true };',
    '  }',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#201 gate: safe 带理由 → 放行（出口没被堵死）', () => {
  const res = runProbe([
    PROBE_HEAD,
    'export function gate(worktree, want) {',
    '  const now = worktreeState(worktree);',
    '  // gate: safe 这条分支后面对 null 另有处理，见下方 guard',
    '  if (now && now.sha !== want) return { ok: false, code: "REVIEW_STALE" };',
    '  return { ok: true };',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

// #201 审校：同名变量在文件更后面再赋值一次，不能把前面的 fail-open 用法整段跳过
// （真仓 lib/concerto-store.js:651/731/774 三处 `const data = await loadIssues(...)` 就是这么漏的）。
test('#201 审校：同名 `const data = await loadIssues()` 出现多次 → 每处短路用法都要判', () => {
  const res = runProbe([
    PROBE_HEAD,
    'export async function a(dir) {',
    '  const data = await loadIssues(dir);',
    '  if (data && data.items.length) return data;', // gate: safe 测试夹具：被测样例文本
    '  return null;',
    '}',
    'export async function b(dir) {',
    '  const data = await loadIssues(dir);',
    '  if (data) return data;', // gate: safe 测试夹具：被测样例文本
    '  return null;',
    '}',
  ]);
  assert.equal(res.mine.length, 2, JSON.stringify(res.mine));
  assert.deepEqual(res.mine.map((h) => h.line).sort((x, y) => x - y), [4, 9]);
});

// #201 审校：`if (nowPatch.ok && …)` / `if (now.sha !== reviewedSha)` 是把探针结果的成员当布尔短路，
// 只认裸标识符会把真仓 concerto-gates-merge.js:485/:490 那形状整段漏掉。
test('#201 审校：`if (nowPatch.ok && …)` 成员形态 → 仍命中', () => {
  const res = runProbe([
    PROBE_HEAD,
    'export function gate(dir, reviewed) {',
    '  const nowPatch = patchIdOf(dir);',
    '  if (nowPatch.ok && reviewed && nowPatch.patchId === reviewed) return { ok: true };', // gate: safe 测试夹具：被测样例文本
    '  return { ok: false };',
    '}',
  ]);
  assert.equal(res.mine.length, 1, JSON.stringify(res.mine));
  assert.equal(res.mine[0].line, 4);
});

test('#201 审校：成员形态 + 同文件 `!nowPatch.ok` 出口 → 放行', () => {
  const res = runProbe([
    PROBE_HEAD,
    'export function gate(dir, reviewed) {',
    '  const nowPatch = patchIdOf(dir);',
    '  const why = !nowPatch.ok ? "unverified" : "";',
    '  if (nowPatch.ok && reviewed) return { ok: true };',
    '  return { ok: false, why };',
    '}',
  ]);
  assert.equal(res.mine.length, 0, JSON.stringify(res.mine));
});

test('#201 真仓现状：lib/concerto-gates-merge.js 当全新增行 → 0 命中（修复后的形态自己过判据）', () => {
  const dir = withRepo(['']);
  try {
    writeFileSync(join(dir, 'lib', 'concerto-gates-merge.js'), readFileSync(join(HERE, '..', 'lib', 'concerto-gates-merge.js'), 'utf8'), 'utf8');
    const res = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    assert.equal(res.hits.filter((h) => h.id === PROBE_ID).length, 0, JSON.stringify(res.hits));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #377：这条 FAIL 判据按名字认探针，所以「改名」会让覆盖静默归零 —— #367 把
// worktreeStateCached 窄化成 headShaOf 时，合并闸 `if (!now)` 那处就一度零覆盖。
// 这里把名单本身钉死：少一个名字、文案与实际覆盖面不一致、某个名字 fail-open 不红，都红。
// ---------------------------------------------------------------------------

const PROBE_NAMES = ['worktreeState', 'headShaOf', 'patchIdOf', 'loadIssues', 'readLedger'];

// 只对「名单 ↔ 用例里的第二份名单」对账 = 自我一致：把探针改名后两份名单照样相等、用例照绿。
// 所以再对一次真代码：名单里的每个名字，lib/ 里必须真有**定义或导入**。
// 只认定义/导入形态（不认 `name(`）：否则改名后残留一行「`headShaOf(x)` 已改名」的注释或
// 字符串里提到旧名，守卫就被一句话骗过去了（审校实测：加一行注释即转绿，而覆盖已归零）。
const PROBE_DEF = (name) => new RegExp(
  '(?:export\\s+)?(?:async\\s+)?function\\s+' + name + '\\s*\\('
  + '|(?:const|let|var)\\s+' + name + '\\s*='
  + '|import\\s*\\{[^}]*\\b' + name + '\\b',
);

/** 名单里在源码中找不到定义/导入的名字。注释与字符串里提到名字不算。 */
function missingProbeDefs(source, names) {
  return names.filter((name) => !PROBE_DEF(name).test(source));
}

test('#377 名单里的每个名字都必须在 lib/ 里有定义或导入（改名 / 幽灵名当场红）', () => {
  const lib = join(HERE, '..', 'lib');
  const files = readdirSync(lib, { recursive: true })
    .map(String)
    .filter((f) => /\.(?:js|mjs)$/.test(f) && !f.split(/[\\/]/).includes('web-dist'));
  assert.ok(files.length > 50, `lib/ 源码文件只扫到 ${files.length} 个，扫描口径坏了`);
  const source = files.map((f) => readFileSync(join(lib, f), 'utf8')).join('\n');
  assert.deepEqual(
    missingProbeDefs(source, STATE_PROBES),
    [],
    'STATE_PROBES 里有名字在 lib/ 中既没有定义也没有导入 —— 探针改名或已被删，名单与真实现脱钩（改名 = 覆盖静默归零，正是 #377）',
  );
});

// 反证：这条守卫的敌人是「改名后残留一行提到旧名的注释/字符串」。夹具先证明它确实能骗过
// 旧的匹配口径（`\bname\s*\(`），再要求新口径判缺 —— 否则这条用例只是重复「改名会红」。
test('#377 反证：改名后残留提到旧名的注释 / 字符串 → 仍然判缺（一句话骗不过守卫）', () => {
  const source = [
    '// legacy: headShaOf(x) 已改名 headShaRenamed，这行只是历史说明',
    "const HELP = 'setTimeout(headShaOf(x)) 是旧写法';",
    'export function headShaRenamed(worktree) { return null; }',
  ].join('\n');
  assert.match(source, /\bheadShaOf\s*\(/, '夹具必须含旧口径能命中的 `name(` 文本，否则证明不了什么');
  assert.deepEqual(missingProbeDefs(source, ['headShaOf']), ['headShaOf']);
  // 定义形态、赋值形态、导入形态都算「在」——出口没被堵死。
  assert.deepEqual(missingProbeDefs('export function a(x) {}', ['a']), []);
  assert.deepEqual(missingProbeDefs('const a = (x) => x;', ['a']), []);
  assert.deepEqual(missingProbeDefs("import { a } from './a.js';", ['a']), []);
});

test('#377 探针名单 / 判据文案 / 实际覆盖面三者一致：每个名字 fail-open 必红', () => {
  const def = BUILTIN.find((d) => d.id === PROBE_ID);
  assert.deepEqual(
    [...STATE_PROBES].sort(),
    [...PROBE_NAMES].sort(),
    '新增或改名探针必须同时更新 STATE_PROBES 与本用例的权威名单（改名 = 覆盖静默归零，正是 #377）',
  );
  const lines = ['export function gate(dir) {'];
  const useLine = new Map();
  for (const name of PROBE_NAMES) {
    assert.ok(def.check.includes(name), `check 文案漏了探针 ${name}：${def.check}`);
    lines.push(`  const p${lines.length} = ${name}(dir);`);
    lines.push(`  if (p${lines.length - 1}) return { ok: true };`);
    useLine.set(name, lines.length);
  }
  lines.push('  return { ok: false };', '}');
  const res = runProbe(lines);
  const hitLines = new Set(res.mine.map((h) => h.line));
  for (const name of PROBE_NAMES) {
    assert.ok(hitLines.has(useLine.get(name)), `${name} 的 fail-open 用法没有被判据命中（这条 FAIL 判据对该探针零覆盖）：${JSON.stringify(res.hits)}`);
  }
  assert.equal(res.mine.length, PROBE_NAMES.length, JSON.stringify(res.mine));
});
