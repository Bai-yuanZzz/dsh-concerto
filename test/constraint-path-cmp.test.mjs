// #403：路径比较未归一做成判据（P1 形状扫）+ 短路名/长名夹具（P2 语义级反证）。
//
// 事故：test/git-double.mjs 里 `line.includes(dir)` 的 dir 是 `<tmp>\...\issue-397z` 前缀，
// 替身收到的命令串在开发机是长名、在 CI 是 8.3 短名（RUNNER~1），字符串前缀相同纯属巧合 ——
// CI 恒红、本地全绿。#397 就是这么红掉的。
//
// ①x.includes(os.tmpdir()) 命中 ②归一后放行 ③字面量放行 ④行级豁免放行 ⑤path.relative 放行
// ⑥形参名直接是路径（`dir`）：一侧路径前缀 + 另一侧整串命令 → 命中（#397 那类比较的**形状**）
// ⑦dir === process.cwd() 命中；两个同源路径变量比较不命中（收窄的误报面）
// ⑧P2：assertPathAgnostic 必须能在未归一的比较上红、在归一的比较上绿
// ⑨名字只有「词」才算路径：redirects / dirty 不误伤（#403 审校实测的误报）
// ⑩真阳性仍在（6 条）
// ⑪模板插值里是数据不是代码：`${fn('line.includes(dir);')}` 不命中、`${`b${line.includes(dir)}`}` 命中
// ⑫codeOnly 行注释按行复位（多行文本不再整段抹空）
// ⑬已知上限：事故**原文**（路径藏在 `rules.find(...).must` 这类数组字段里、经 for…of 绑给一个
//    名字看不出是路径的变量）不命中 —— 上限声明，不是漏报待补
// ⑭豁免只认注释形态：字符串里抄一遍 `// path-cmp: literal` 不能静音同一行的真命中
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { BUILTIN } from '../lib/constraint-defs.js';
import { codeOnly } from '../lib/constraint-defs-core.js';
import { checkDiff } from '../lib/constraint-engine.js';
import { GIT_STDIO } from '../lib/constraint-util.js';
import { assertPathAgnostic } from './fixtures/path-forms.mjs';

const sh = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: GIT_STDIO });

/** 真 git 仓（空基线提交）：写进去的文件在 checkDiff 里就是「全新增行」。 */
function makeRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-path-cmp-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'pcmp@example.com');
  sh(dir, 'config', 'user.name', 'pcmp');
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text, 'utf8');
}

/** 真跑一次 checkDiff，只取 path-cmp-unnormalized 命中（path:line 形式，好断言行号）。 */
function cmpHits(dir) {
  return checkDiff(dir, { scope: ['**'], constraints: BUILTIN }).hits
    .filter((h) => h.id === 'path-cmp-unnormalized')
    .map((h) => `${h.path}:${h.line}`);
}

test('① 一侧是 os.tmpdir()、另一侧整串命令 → 命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/a.js', [
    "import os from 'node:os';",
    'export const hit = (line) => line.includes(os.tmpdir());',
    '',
  ].join('\n'));
  assert.deepEqual(cmpHits(dir), ['lib/a.js:2']);
});

test('② 归一后（path.resolve）放行', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/a.js', [
    "import os from 'node:os';",
    "import path from 'node:path';",
    'export const ok = (line) => line.includes(path.resolve(os.tmpdir()));',
    '',
  ].join('\n'));
  assert.deepEqual(cmpHits(dir), []);
});

test('③ 另一侧是字符串字面量 → 放行（与路径无关）', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/a.js', [
    'export const isHook = (mode) => mode === "preToolUse";',
    'export const hasSlash = (line) => line.startsWith("/");',
    '',
  ].join('\n'));
  assert.deepEqual(cmpHits(dir), []);
});

test('④ 行级豁免注释 // path-cmp: literal 放行', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/a.js', [
    'export function f(line, dir) {',
    '  return line.includes(dir); // path-cmp: literal —— 另一侧确实是字面量',
    '}',
    '',
  ].join('\n'));
  assert.deepEqual(cmpHits(dir), []);
});

test('⑤ path.relative(a, b) === "" 放行（这正是不写 path.resolve 的正解）', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/a.js', [
    "import path from 'node:path';",
    'export const same = (a, b) => path.relative(a, b) === "";',
    '',
  ].join('\n'));
  assert.deepEqual(cmpHits(dir), []);
});

test('⑥ 形参名直接是路径（dir）：一侧路径前缀、另一侧整串命令 → 命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'test/git-double.mjs', [
    'export const double = async (cmd, dir, branch) => {',
    '  const line = Array.isArray(cmd) ? cmd.join(" ") : String(cmd);',
    '  assert.ok(line.includes(dir), "替身收到的命令没点名该目录：" + line);',
    '  return line;',
    '};',
    '',
  ].join('\n'));
  assert.deepEqual(cmpHits(dir), ['test/git-double.mjs:3']);
});

test('⑦ 路径取用调用做 === 命中；两个同源路径变量比较不命中（误报面已收窄）', (t) => {
  const repo = makeRepo(t);
  put(repo, 'lib/b.js', [
    'export const inCwd = (dir) => dir === process.cwd();',
    'export const samePath = (a, b) => a.path === b.path;',
    '',
  ].join('\n'));
  assert.deepEqual(cmpHits(repo), ['lib/b.js:1']);
});

test('⑨ 名字只有「词」才算路径：redirects / dirty 不误伤，camelCase 的 tmpDir 仍命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/c.js', [
    'export const hasRedirect = (redirects, entry) => redirects.includes(entry);',
    'export const isDirty = (dirty, key) => dirty.includes(key);',
    'export const inName = (tmpDir, name) => tmpDir.includes(name);',
    '',
  ].join('\n'));
  // 前两行只是字符串数组的包含判断；第三行才是路径前缀比较（切词后 dir 独立成词）。
  assert.deepEqual(cmpHits(dir), ['lib/c.js:3']);
});

test('⑧ P2 夹具：未归一的比较必须在异体写法上红，归一后必须绿', () => {
  // 命令串由真实路径拼出来（就像 git-double 收到的 `git -C <dir> ...`）。
  const command = (primary) => 'git -C ' + primary + ' status --porcelain';
  // 旧实现（#397 的写法）：一侧整串当 needle、另一侧路径前缀直接 includes。参数名不参与判定。
  assert.throws(
    () => assertPathAgnostic((alt, real) => command(real).includes(alt), '#397 形态'),
    /结论不同/,
    '未归一的比较居然通过了 —— 夹具失去了反证能力',
  );
  // 正解：两侧都按文件系统真实身份归一（realpath 展开 8.3 短名 / `..` / 分隔符，大小写归一）。
  const canon = (p) => realpathSync.native(p).replace(/\\/g, '/').toLowerCase();
  const got = assertPathAgnostic((dir, primary) => command(canon(primary)).includes(canon(dir)), '#397 形态');
  assert.equal(got.value, true);
});

test('⑩ 收窄：非路径语义四处历史误伤 → 0，路径路口与模板串仍命中', (t) => {
  // 前半段是 #403 收窄时本仓实扫出来的四处误伤，原文照抄（只把探测函数换成形参，避免引入 import）。
  // 后半段是反证：真路口不能被一起收窄掉，否则这条判据就成了摆设。
  const src = [
    // ① lib/toolkit.js:20 —— 常量集合成员判定 + 本地剥前缀得到的串
    'const MANAGED_DIRS = [".Concerto/", ".agents/"];',
    'export const managed = (line) => {',
    '  const path = line.replace(/^..\\s*/, "");',
    '  for (const d of MANAGED_DIRS) {',
    '    if (path === d || path.startsWith(d)) return true;',
    '  }',
    '  return false;',
    '};',
    // ② lib/codex-config-toml.js:221 —— TOML 表路径，前缀由模板拼出来
    'export const occupiedTable = (headerPathOf, table) => {',
    '  const path = headerPathOf(table);',
    '  const prefix = `${table}.`;',
    '  return path.startsWith(prefix);',
    '};',
    // ③ web/src/App.jsx:712 —— 两个键都过同一个归一函数
    'export const sameRepo = (workspacePathKey, dir, root) => {',
    '  const dirKey = workspacePathKey(dir);',
    '  const rootKey = workspacePathKey(root);',
    '  return dirKey === rootKey || dirKey.startsWith(rootKey);',
    '};',
    // ④ lib/session-roles.js:729 —— 通配前缀（两侧都来自 relativeTo，前缀是 slice 出来的）
    'export const inScope = (relativeTo, target, writeScope, cwd) => {',
    '  const path = relativeTo(target, cwd);',
    '  for (const raw of writeScope) {',
    '    const scope = relativeTo(raw, cwd);',
    '    if (scope === null) continue;',
    '    const prefix = scope.slice(0, -1);',
    '    if (path === scope || path.startsWith(prefix)) return true;',
    '  }',
    '  return false;',
    '};',
    // ⑤ 真路口：形参叫 dir 的路径前缀
    'export const wantsDir = (line, dir) => line.includes(dir);',
    // ⑥ 模板串里插的是路径
    'export const wantsTemplate = (line, dir) => line.includes(`${dir}`);',
    // ⑦ 归一写在上一行（#397 事故里的正解写法）
    'export const sameRel = (ws, ws2, key) => {',
    '  const s2Rel = path.relative(ws, ws2).split(path.sep).join("/") + "/";',
    '  return s2Rel === key;',
    '};',
    // ⑧ 路径取用在上一行赋给变量、下一行拿去 includes（数据流要追得到）
    'export const mentionsTmp = (line) => {',
    '  const base = mkdtempSync(join(tmpdir(), "cs-x-"));',
    '  return line.includes(base);',
    '};',
  ];
  const at = (needle) => src.findIndex((l) => l.includes(needle)) + 1;
  const repo = makeRepo(t);
  put(repo, 'lib/narrow.js', `${src.join('\n')}\n`);
  assert.deepEqual(cmpHits(repo), [
    `lib/narrow.js:${at('line.includes(dir);')}`,
    `lib/narrow.js:${at('line.includes(`${dir}`);')}`,
    `lib/narrow.js:${at('line.includes(base);')}`,
  ]);
});

// ⑪ #403 返工的反证：判据曾在自己的夹具（本文件 src 里的字符串）上误报 FAIL。
// `${…}` 里的字符串参数是数据，剥成空白；只有真的代码比较才命中，嵌套深度不影响。
test('⑪ 模板插值里是数据不是代码：字符串参数不命中，嵌套插值里的真比较照样命中', (t) => {
  const src = [
    // 插值里是字符串参数 —— 旧单层计数原样复制，把引号里的 includes 当比较扫
    "export const pick = (fn) => `x${fn('line.includes(dir);')}y`;",
    // 插值里是真的比较
    'export const same = (line, dir) => line.includes(`${dir}`);',
    // 双层嵌套：外层插值里再套一个模板串，里面才是比较
    'export const deep = (line, dir) => `a${`b${line.includes(dir) ? 1 : 0}`}d`;',
  ];
  const lineOf = (needle) => {
    const i = src.findIndex((l) => l.includes(needle));
    assert.ok(i >= 0, `夹具里找不到：${needle}`);
    return i + 1;
  };
  const repo = makeRepo(t);
  put(repo, 'lib/tpl.js', `${src.join('\n')}\n`);
  assert.deepEqual(cmpHits(repo), [
    `lib/tpl.js:${lineOf('line.includes(`${dir}`);')}`,
    `lib/tpl.js:${lineOf('line.includes(dir) ? 1 : 0')}`,
  ]);
});

// ⑫ 行注释标志按行复位：引擎一次喂一行，看不出多行文本的漏报，这里直接钉 codeOnly。
test('⑫ codeOnly 只吃本行的行注释，换行后复位', () => {
  const [commented, live] = codeOnly('// a.includes(b)\nline.includes(dir)').split('\n');
  assert.equal(commented.includes('.includes('), false, '行注释里的比较应被剥掉');
  assert.ok(live.includes('.includes(dir)'), '换行后的真比较被抹掉了：行注释标志没有复位');
});

// ⑬ 上限声明：#397 事故行本身（`test/git-double.mjs` 里 `for (const needle of hit.must)` 之后
// `assert.ok(line.includes(needle))`）两侧都看不出是路径 —— 路径信息在数组字段里，形状闸没有
// 数据流可追，实测不命中。这条用例把上限钉死：谁能把它改成命中，就得交代怎么不误伤
// `for (const x of arr)` 这一大票同名写法（扩口径的误报面）。
test('⑬ 已知上限：路径藏在数组字段里经 for…of 绑定再比较 → 不命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'test/double.mjs', [
    'export const double = async (cmd, rules) => {',
    '  const line = String(cmd);',
    '  const hit = rules.find((rule) => rule.when(line));',
    '  for (const needle of hit.must) {',
    '    assert.ok(line.includes(needle), "替身收到的命令没点名");',
    '  }',
    '  return hit;',
    '};',
    '',
  ].join('\n'));
  assert.deepEqual(cmpHits(dir), []);
});

// ⑭ 豁免只认注释形态（#403 审校）：判据原先按原始行文本 includes 这个串，字符串内容里抄一遍
// 就能把同一行的真命中静音。这里钉死「字符串不算豁免、注释才算」——④ 是注释形态的放行侧。
test('⑭ 字符串里带豁免串不是豁免：同一行仍然命中', (t) => {
  const dir = makeRepo(t);
  put(dir, 'lib/a.js', [
    'export const byQuote = (line, dir) => line.includes(dir) || "// path-cmp: literal";',
    'export const byTemplate = (line, dir) => line.includes(dir) ? `// path-cmp: literal` : "";',
    'export const byComment = (line, dir) => line.includes(dir); // path-cmp: literal —— 真注释仍豁免',
    '',
  ].join('\n'));
  assert.deepEqual(cmpHits(dir), ['lib/a.js:1', 'lib/a.js:2']);
});
