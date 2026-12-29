// #407：内置判据的条数是派生值，只在一处算出来（`lib/constraint-defs.js` 的 COUNT_SOURCES =
// BUILTIN 与各 defs 模块的 length）。文档里写的是标记区间
//   <!-- constraints:count -->N<!-- /constraints:count -->
// 由 `npm run sync:constraints` 重写。原先「40 条」被手抄在 10 个文件里：#403 与 #404 并行各加一条
// 判据、各自把 40 改成 41，两单都合进来真实条数是 42 —— 谁后合谁被测试闸拒。本文件钉三件事：
//   1. 全仓每个标记区间的值 == 真实条数（不一致就直接告诉你跑哪条命令）；
//   2. 标记之外不许再有手抄的「内置/判据 …… N 条」（下一个人抄数字的入口就是漂移入口）；
//   3. 附录 A 的判据行集合 == BUILTIN（加判据忘补行由脚本补、由这里对账）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILTIN, COUNT_SOURCES } from '../lib/constraint-defs.js';
import {
  APPENDIX_DOC, COUNT_KEYS, HISTORICAL_COUNT_DOCS, SKIP_DIRS, SYNC_COMMAND,
  appendMissingRows, appendixAnchorLine, appendixIds, applyCounts, countFiles, countProblems, driftItems,
  findUnmarkedCounts, isHistorical, markersIn, scanCounts,
} from '../lib/constraint-count-sync.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const read = (path) => readFileSync(join(ROOT, ...path.split('/')), 'utf8');
const HINT = `修法：运行 \`${SYNC_COMMAND}\``;

test('#407 标记键表与 COUNT_SOURCES 同源（键漂了就等于有条数没人写）', () => {
  assert.deepEqual([...COUNT_KEYS].sort(), Object.keys(COUNT_SOURCES).sort());
  assert.equal(COUNT_SOURCES.total, BUILTIN.length);
  for (const [key, n] of Object.entries(COUNT_SOURCES)) {
    assert.ok(Number.isInteger(n) && n > 0, `COUNT_SOURCES.${key} 不是正整数：${n}`);
  }
});

test('#407 全仓：标记区间 == 真实条数，且没有标记之外的条数文本', () => {
  const { files, problems } = scanCounts(ROOT, COUNT_SOURCES);
  // 前提：真的扫到了文件。walk 静默返回空数组时「零问题」是假绿，这里先钉住。
  assert.ok(files.length >= 100, `条数扫描只扫到 ${files.length} 个文件，扫描树塌了`);
  assert.deepEqual(
    problems.map((p) => `${p.path}:${p.line} ${p.message}`),
    [],
    `条数漂移 ${problems.length} 处。${HINT}`,
  );
});

test('#415 扫描面含 lib/**/*.mjs：正则收窄回 `.js` 时条数闸与 #168 互锁会一起静默少扫', () => {
  // `files.length >= 100` 那种松兜底挡不住「扫描面被悄悄收窄」。这里按名字钉住两个真实的 `.mjs` 成员：
  // 正则改回 `/^lib\/.*\.js$/`（#413 之前的样子）时，`--check` 与 #168 互锁都不再扫它们却都不红 ——
  // 只有这条会红。将来改名/删除这两个文件同样会红，那正是需要人看一眼的时刻。
  const files = countFiles(ROOT);
  for (const path of ['lib/constraint-cli.mjs', 'lib/constraint-audit-cli.mjs']) {
    assert.ok(files.includes(path), `countFiles 少了 ${path}：扫描正则被收窄了，条数闸与 #168 互锁会一起静默少扫`);
  }
});

test('#407 失败信息必须指路：漂移报告里带出要跑的命令', () => {
  // 只报「两个数字不等」等于让下一个人去翻 10 个文件；报告里必须有那条命令。
  const stale = '本插件内置 <!-- constraints:count -->13<!-- /constraints:count --> 条判据。';
  const [problem] = countProblems('README.md', stale, { total: 14 });
  assert.equal(problem.kind, 'stale');
  assert.match(problem.message, /13/);
  assert.match(problem.message, /14/);
  assert.ok(problem.message.includes(SYNC_COMMAND), `漂移报告里没有「${SYNC_COMMAND}」：${problem.message}`);
  const [unmarked] = countProblems('README.md', '本插件内置 13 条判据。', { total: 14 });
  assert.equal(unmarked.kind, 'unmarked');
  assert.ok(unmarked.message.includes(SYNC_COMMAND), `手抄条数的报告里没有「${SYNC_COMMAND}」：${unmarked.message}`);
});

test('#407 幂等：值对了就不动一个字节，值错了只改标记里的数字', () => {
  // 已同步的真实文档：跑一遍必须原文返回（否则连跑两次第二次会有 diff）。
  for (const path of ['README.md', 'docs/scheduling-architecture.md', 'lib/concerto-constraints.js']) {
    const text = read(path);
    const once = applyCounts(text, COUNT_SOURCES);
    assert.deepEqual(once.changes, [], `${path} 的标记值与 COUNT_SOURCES 不一致，先跑 ${SYNC_COMMAND}`);
    assert.equal(once.text, text);
  }
  // 造一份错的：只有标记区间里的数字变，标记本身与上下文一个字不动。
  const before = '内置 <!-- constraints:count -->13<!-- /constraints:count --> 条；模块 <!-- constraints:count:core -->2<!-- /constraints:count --> 条。';
  const after = '内置 <!-- constraints:count -->40<!-- /constraints:count --> 条；模块 <!-- constraints:count:core -->12<!-- /constraints:count --> 条。';
  const once = applyCounts(before, { total: 40, core: 12 });
  assert.equal(once.text, after);
  assert.equal(once.changes.length, 2);
  // 再来一次：零改动、零 changes（幂等的定义）。
  const twice = applyCounts(once.text, { total: 40, core: 12 });
  assert.equal(twice.text, once.text);
  assert.deepEqual(twice.changes, []);
  // 数字与标记之间带空格也认（#407 二审·低①）：手写时常在 `-->` 后留空格，紧贴判法会静默放过它。
  // 改写只换数字，空格原样留着。
  const spaced = '内置 <!-- constraints:count --> 13 <!-- /constraints:count --> 条判据。';
  assert.deepEqual(markersIn(spaced).map((m) => m.value), [13]);
  assert.equal(
    applyCounts(spaced, { total: 40 }).text,
    '内置 <!-- constraints:count --> 40 <!-- /constraints:count --> 条判据。',
  );
});

test('#407 未知标记键立刻报错，不静默跳过（打错键名等于那个数字永远没人写）', () => {
  assert.throws(
    () => applyCounts('<!-- constraints:count:totle -->40<!-- /constraints:count -->', COUNT_SOURCES),
    /totle/,
  );
  // 未知键由 countProblems 带行号报成漂移 —— 同步脚本不再整个崩掉（崩了自检第 2 项
  // 会把仓库侧的真漂移误诊成「条数同步脚本没跑通」）。
  const [unknown] = countProblems('README.md', '<!-- constraints:count:totle -->40<!-- /constraints:count -->', COUNT_SOURCES);
  assert.equal(unknown.kind, 'unknown-key');
  assert.match(unknown.message, /totle/);
});

test('#407 手抄的条数落网：标记之外、历史快照例外', () => {
  // 夹具路径是合成路径（仓库里没有 docs/x.md），只用来判「这条路径算不算历史快照」。
  // #168 互锁改成读 `countFiles` 的扫描清单了，不再从本文件抽引号字面量 —— 普通字符串照写，不必躲。
  const unmarked = (path, text) => findUnmarkedCounts(path, text).map((u) => u.text);
  assert.equal(unmarked('README.md', '本插件内置 13 条判据。').length, 1);
  // 加粗变体与「内置默认判据集（v1，N 条）」这种插话也要落网（附录 A 的标题就是这形状）。
  assert.equal(unmarked('README.md', '- 内置判据 **13 条**（…）').length, 1);
  assert.equal(unmarked('docs/x.md', '**附录 A：内置默认判据集（v1，13 条）**').length, 1);
  assert.equal(unmarked('docs/x.md', '三层判据（判据 13 条 + 项目层）').length, 1);
  // 锚点与数字之间还夹着别的字（`判据` + `共 **`）也要落网：窗口原来只有 10 个字符，
  // docs/rules-injection-design.md 第 10 行就是这么写的，整段漏在扫描之外（#407 审校）。
  assert.equal(unmarked('docs/x.md', '`code_constraints action=list` 判据共 **13 条**（已含档②）').length, 1);
  // 标记区间里的数字不算手抄（整段抹掉后再扫）。
  assert.deepEqual(unmarked('README.md', '本插件内置 <!-- constraints:count -->13<!-- /constraints:count --> 条判据。'), []);
  // 带空格的标记写法同样是标记，不能被当成手抄的 13 条（#407 二审·低①）。
  assert.deepEqual(unmarked('README.md', '本插件内置 <!-- constraints:count --> 13 <!-- /constraints:count --> 条判据。'), []);
  // 历史快照：CHANGELOG.md 当年发布的就是 13 条，逼它改当前值等于伪造历史。
  assert.deepEqual(unmarked('CHANGELOG.md', '三层判据（内置 13 条 BUILTIN + …）'), []);
  // 与判据无关的条数不许误伤（README 的容量说明、台账条数这类）。
  assert.deepEqual(unmarked('README.md', '单个代码库上限 500 条；台账保留最近 20 条'), []);
  // 放宽窗口后也不许退化成裸 `\d+ 条`：锚点与数字隔了一句就不算同一条数声明。
  assert.deepEqual(unmarked('README.md', '判据条数别手抄；单个代码库上限 500 条'), []);
  // 现场记录按命名约定豁免（那是当时的数），但同一句话放进描述当前状态的文档照样落网。
  assert.deepEqual(unmarked('docs/issue-196-marks-ttl.md', '判据闸复算：审校报的 6 条'), []);
  assert.deepEqual(unmarked('docs/review-r1-r6.md', '判据本身可绕过（见第 2 条）'), []);
  assert.equal(unmarked('docs/constraints.md', '判据闸复算：审校报的 6 条').length, 1);
  assert.equal(unmarked('docs/issue-notes.md', '判据闸复算：审校报的 6 条').length, 1, '没有单号的 issue-*.md 不是现场记录');
});

test('#98 口径表：历史快照就这三个，白名单不许无声膨胀', () => {
  // 新增一条的理由必须写成「记的是当时的事实」，而不是「改起来麻烦」。
  // docs/rules-injection-classify.md 是 #280 的台账现场（44/28/16/40 那串数就是当场的数）。
  assert.deepEqual([...HISTORICAL_COUNT_DOCS].sort(), [
    'CHANGELOG.md',
    'docs/implementation-plan.md',
    'docs/rules-injection-classify.md',
  ]);
  // 现场记录类豁免按命名约定走（不往这张表里逐份塞单号），描述当前状态的文档不得豁免。
  assert.equal(isHistorical('docs/issue-196-marks-ttl.md'), true);
  assert.equal(isHistorical('docs/review-r1-r6.md'), true);
  assert.equal(isHistorical('docs/rules-injection-design.md'), false);
});

test('#287 扫描排除项：工作区状态目录不参与条数扫描', () => {
  for (const d of ['.coordinate', '.Concerto', 'node_modules']) {
    assert.ok(SKIP_DIRS.has(d), `SKIP_DIRS 缺 ${d}`);
  }
});

test('#165 分类条数：模块头部与汇总层的标记值 == 该模块真实条数', () => {
  // 这些行以前写裸数字，加一条判据就得逐个手改（且与并行单撞车）；现在写标记，值由脚本写。
  const modules = [
    ['lib/constraint-defs-core.js', 'core'],
    ['lib/constraint-defs-injection.js', 'injection'],
    ['lib/constraint-defs-changelog.js', 'changelog'],
    ['lib/constraint-defs-blame.js', 'blame'],
    ['lib/constraint-defs-rules.js', 'rules'],
  ];
  for (const [path, key] of modules) {
    const marks = markersIn(read(path)).filter((m) => m.key === key);
    assert.ok(marks.length >= 1, `${path} 头部没有 ${key} 条数标记（应写 <!-- constraints:count:${key} -->N<!-- /constraints:count -->）`);
    for (const m of marks) assert.equal(m.value, COUNT_SOURCES[key], `${path}:${m.line} 的 ${key} 条数标记`);
  }
  // 汇总层：六个模块的键都要在这张表里出现（漏一个就是有一份条数没人维护）。
  const summary = markersIn(read('lib/constraint-defs.js'));
  for (const key of Object.keys(COUNT_SOURCES)) {
    const marks = summary.filter((m) => m.key === key);
    assert.ok(marks.length >= 1, `lib/constraint-defs.js 汇总层缺 ${key} 标记`);
    for (const m of marks) assert.equal(m.value, COUNT_SOURCES[key], `lib/constraint-defs.js:${m.line} 的 ${key} 条数标记`);
  }
});

test('#407 附录 A 只扫到自己那张表：后面的表不算，缺行报告指标题行', () => {
  const doc = [
    '正文里提到本文件附录 A（这是交叉引用，不是标题）。',
    '',
    '**附录 A：内置默认判据集（v1，<!-- constraints:count -->40<!-- /constraints:count --> 条）**',
    '',
    '| id | 层级 | 判据 | 动作 |',
    '|---|---|---|---|',
    '| `a` | FAIL | x | 打回 |',
    '| `b` | WARN | y | 记录 |',
    '',
    '| 场景 | 处理 |',
    '|---|---|',
    '| `c` | 另一张表，首列也是反引号 id，但不能被算进附录 A |',
  ].join('\n');
  assert.deepEqual(appendixIds(doc), ['a', 'b']);
  assert.equal(appendixAnchorLine(doc), 3, '缺行报告要指标题行，不指正文里那句交叉引用');
});

test('#407 --check 漂移与「跑不动」分开：判「判到了坏」看 stdout 条目，不看退出码', () => {
  const drift = [
    'BUILTIN.length = 40（total=40）',
    '扫描 264 个文件；应改写 1 个；问题 1 处',
    '- README.md:12 标记区间的条数写的是 13，真实条数是 40 —— 运行 `npm run sync:constraints`',
    '',
    'FAIL：条数没对上。修法：`npm run sync:constraints` 之后再跑一遍。',
  ].join('\n');
  assert.deepEqual(driftItems(drift), [
    'README.md:12 标记区间的条数写的是 13，真实条数是 40 —— 运行 `npm run sync:constraints`',
  ]);
  // spawn 失败 / 脚本自己崩：只有 stack、没有条目 —— 那种才是「判不了」，走 failSelf。
  assert.deepEqual(driftItems(''), []);
  assert.deepEqual(driftItems('Error: spawn ENOENT'), []);
});

test('#407 附录 A：判据行集合 == BUILTIN，缺行由脚本补、已有行不动', () => {
  const text = read(APPENDIX_DOC);
  const ids = appendixIds(text);
  const defIds = BUILTIN.map((d) => d.id);
  assert.equal(new Set(ids).size, ids.length, '附录 A 有重复的判据行');
  // 失败信息要说清是「缺」还是「多」：删掉一条判据后残留的行，sync 命令修不好它（#407 二审·中）。
  const absent = defIds.filter((id) => !ids.includes(id));
  const extra = ids.filter((id) => !defIds.includes(id));
  assert.deepEqual(
    [...ids].sort(),
    [...defIds].sort(),
    `附录 A 与 BUILTIN 的行集合不一致：缺 ${absent.join('、') || '无'}；多 ${extra.join('、') || '无'}。${HINT}`,
  );
  // 已同步的树：补行是空操作（幂等）。
  assert.deepEqual(appendMissingRows(text, BUILTIN).added, []);
  // 少一行的树：只补缺的那一行，且原有行逐字不动（它们带手写的已知上限）。
  const victim = BUILTIN[BUILTIN.length - 1].id;
  const lines = text.split('\n');
  const dropped = lines.filter((l) => !l.startsWith(`| \`${victim}\``));
  assert.equal(dropped.length, lines.length - 1, `夹具没删到 ${victim} 那一行`);
  const patched = appendMissingRows(dropped.join('\n'), BUILTIN);
  assert.deepEqual(patched.added, [victim]);
  assert.equal(patched.text.split('\n').length, lines.length);
  for (const l of dropped) assert.ok(patched.text.includes(l), `补行动了已有行：${l.slice(0, 40)}`);
});

test('#407 附录 A：已不在 BUILTIN 的行由脚本删掉（只补不删时删条判据没人清）', () => {
  const text = read(APPENDIX_DOC);
  const lines = text.split('\n');
  const firstRow = lines.findIndex((l, i) => i > appendixAnchorLine(text) && l.startsWith('| `'));
  const ghost = '| `ghost-rule` | FAIL | 夹具：已删掉的判据 | 打回 |';
  const withGhost = [...lines.slice(0, firstRow + 2), ghost, ...lines.slice(firstRow + 2)].join('\n');
  assert.ok(appendixIds(withGhost).includes('ghost-rule'), '夹具没把多余行插进表里');
  const patched = appendMissingRows(withGhost, BUILTIN);
  assert.deepEqual(patched.removed, ['ghost-rule']);
  assert.deepEqual(patched.added, []);
  assert.equal(patched.text, text, '删掉多余行后应与原文档逐字相同');
  // 一行都不剩的表也得能重建：插入点不能靠「剩下的最后一行」存在。
  const onlyGhost = [...lines.slice(0, firstRow), ghost, ...lines.slice(firstRow + BUILTIN.length)].join('\n');
  const rebuilt = appendMissingRows(onlyGhost, BUILTIN);
  assert.deepEqual(rebuilt.removed, ['ghost-rule']);
  assert.deepEqual(rebuilt.added, BUILTIN.map((d) => d.id));
  assert.deepEqual(appendixIds(rebuilt.text), BUILTIN.map((d) => d.id));
});

test('#407 附录 A 补行：字段里的竖线要转义（否则一行被撑成 5/8 列，表结构静默损坏）', () => {
  // secret-in-code 的 `(^|/)*dist/`、blame-code-mapped 的 `test|constraint|state`、
  // main-merge-only 的 `^(Merge branch|Merge pull request)`：不转义时生成的行是 5/8/8 列，
  // 而 id 仍能被 appendixIds 解析、漂移测试照旧绿 —— 静默损坏。
  const withPipes = BUILTIN.filter((d) => /\|/.test(`${d.level}${d.when}${d.check}${d.action}`));
  assert.ok(withPipes.length >= 3, `前提：BUILTIN 里得有带竖线的判据（got=${withPipes.length}）`);
  const lines = read(APPENDIX_DOC).split('\n');
  const dropped = lines.filter((l) => !withPipes.some((d) => l.startsWith(`| \`${d.id}\``)));
  assert.equal(dropped.length, lines.length - withPipes.length, '夹具没删到那几行');
  const patched = appendMissingRows(dropped.join('\n'), BUILTIN);
  assert.deepEqual(patched.added, withPipes.map((d) => d.id));
  for (const d of withPipes) {
    const row = patched.text.split('\n').find((l) => l.startsWith(`| \`${d.id}\``));
    const cells = row.replace(/\\\|/g, '').split('|').length - 2; // 去掉首尾两个空段
    assert.equal(cells, 4, `${d.id} 补出来的行是 ${cells} 列：${row}`);
  }
});

test('#403 附录 A 的「（v1，N 条）」也认作条数：旧口径只认「内置 N 条」，扫不到它', () => {
  const text = '**附录 A：内置默认判据集（v1，40 条）**\n\n| id | 层级 |\n|---|---|\n| `a` | FAIL |\n';
  // 夹具路径不是真实文件；#168 互锁不再抽本文件的文本字面量（读 `countFiles`），普通字符串照写。
  assert.deepEqual(markersIn(text), [], '手写的条数没有标记区间，脚本改不到它 —— 所以必须靠未标记检测抓');
  const unmarked = findUnmarkedCounts('docs/x.md', text);
  assert.equal(unmarked.length, 1);
  assert.match(unmarked[0].text, /40 条/);
  assert.equal(isHistorical('docs/x.md'), false, '报告要落到人眼前，不能被当历史快照豁免');
});

test('#403 附录 A：条数写对、表格少一行 → 仍必红（表行数必须等于内置条数）', () => {
  const defs = [
    { id: 'a', level: 'FAIL', when: 'x', check: '`a`', action: '打回' },
    { id: 'b', level: 'WARN', when: 'y', check: '`b`', action: '记录' },
  ];
  const text = '**附录 A：内置默认判据集（v1，<!-- constraints:count -->2<!-- /constraints:count --> 条）**\n\n'
    + '| id | 层级 | 判据 | 动作 |\n|---|---|---|---|\n| `a` | FAIL | x | 打回 |\n';
  assert.deepEqual(appendixIds(text), ['a']);
  assert.deepEqual(appendMissingRows(text, defs).added, ['b'], '条数对了但表少一行，脚本必须把缺的行补出来');
});

test('#403 附录 A：条数与表格行数都对 → 一个字都不改', () => {
  const defs = [
    { id: 'a', level: 'FAIL', when: 'x', check: '`a`', action: '打回' },
    { id: 'b', level: 'WARN', when: 'y', check: '`b`', action: '记录' },
  ];
  const text = '**附录 A：内置默认判据集（v2，2 条）**\n\n| id | 层级 | 判据 | 动作 |\n|---|---|---|---|\n'
    + '| `a` | FAIL | x | 打回 |\n| `b` | WARN | y | 记录 |\n\n**下一节**\n';
  const patched = appendMissingRows(text, defs);
  assert.deepEqual(patched.added, []);
  assert.deepEqual(patched.removed, []);
  assert.equal(patched.text, text);
});
