import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * constraint-count-sync —— 内置判据条数的唯一出入门（#407）。
 *
 * 起因：条数是派生值（= `BUILTIN.length` 或某个 defs 模块的 length），却被手抄进 10 个文件。
 * #403 与 #404 各自把「40 条」改成「41 条」、各自同步 10 个文件；两单都合进来真实条数是 42，
 * 谁后合谁被测试闸拒。锁的不是数字，是「加一条判据要改 10 个文件」这件事。
 *
 * 现在只允许两种写法：
 *   1. 标记区间：`<!-- constraints:count -->N<!-- /constraints:count -->`
 *      模块级用 `<!-- constraints:count:core -->N<!-- /constraints:count -->`（键见 `COUNT_KEYS`）。
 *      区间里的数字由 `npm run sync:constraints` 按真实条数重写，人不动它。
 *   2. 不写数字 —— 叙述里不需要精确条数时，删掉数字比加标记更省事。
 * 标记之外再出现「内置……N 条」「判据……N 条」就是漂移（下一个人手抄的入口），
 * `findUnmarkedCounts` 落网。
 *
 * 本模块**不 import 判据定义**：条数由调用方传进来（脚本与测试各自从盘上现读，
 * `scripts/self-check-constraints.mjs` 走子进程），免得「进程内旧模块的条数」冒充盘上真值（#85/#93）。
 */

/** 标记键 → 由 `lib/constraint-defs.js` 的 `COUNT_SOURCES` 提供数值。 */
export const COUNT_KEYS = ['total', 'core', 'injection', 'changelog', 'blame', 'docs', 'rules'];

export const SYNC_COMMAND = 'npm run sync:constraints';

// 历史性文档：记的是「当时」的快照，不随引擎条数漂移。把它们强制改到当前值等于伪造历史。
// 判断标准不是文件名拍脑袋：描述**当前状态**的文档（README、附录 A、工具 description）要扫，
// 描述**当时事实**的快照（发布记录、旧计划、某次台账现场分析）跳过。
//   CHANGELOG.md                      —— 当年发布的就是 13 条
//   docs/implementation-plan.md       —— 立项时的计划，永远写 13 条才对
//   docs/rules-injection-classify.md  —— #280 的台账现场分析（44/28/16/40 那串数就是当场的数）
export const HISTORICAL_COUNT_DOCS = new Set([
  'CHANGELOG.md',
  'docs/implementation-plan.md',
  'docs/rules-injection-classify.md',
]);

// 上面点名的三份之外，还有两类文档**按命名约定**就是现场记录：
//   docs/issue-<n>-*.md —— 每单的现场分析与复盘（那句「审校第 7、9 条」是序号，不是条数）
//   docs/review-*.md    —— 审校报告存档
// 与 `lib/constraint-doc-line-ref.js` 的 ARCHIVED 同一口径：它们的数字是当时的，不随引擎漂移。
const HISTORICAL_COUNT_PAT = /^docs\/(?:issue-\d+-[^/]+|review-[^/]+)\.md$/;

// 扫描排除项不跟产品名改名：旧状态目录在重启窗口迁移完之前仍需跳过。
export const SKIP_DIRS = new Set(['node_modules', '.git', '.coordinate', '.Concerto', 'dist', 'coverage', '.vite', '.released']);

// 数字两侧容许空格：`--> 40 <!--` 与 `-->40<!--` 等价（手写时常留空格，紧贴判法会静默放过它）。
// 不放 `\s*`（会跨行）—— 标记与数字被换行隔开时不该被算成同一个区间（#407 二审·低①）。
const MARKER_RE = /<!--\s*constraints:count(?::([a-z]+))?\s*-->[ \t]*(\d+)[ \t]*<!--\s*\/constraints:count\s*-->/g;

// 未标记的条数文本：`内置` / `判据` 后短距离内出现「N 条」（含 `**N 条**` 与「共 **N 条**」变体）。
// 锚点与数字之间放 12 个字符的插话窗口：盖住「内置…（v1，N 条）」「判据共 **N 条**」这类写法，
// 但锚必须落在词上、且不跨到下一句 —— 裸 `\d+ 条` 判不了，README 里 50 条 / 500 条 / 20 条
// 那些容量说明满地都是（#407 审校：窗口只有 10 个字符时，「判据」中间插着「共 **」的写法整段漏网）。
const UNMARKED_RE = /(?:内置|判据)[^\n]{0,12}?\d+\s*\*{0,2}\s*条/g;

/** 相对路径归一成 `/` 分隔，历史快照判定与扫描清单都用它。 */
function norm(path) {
  return String(path).replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isHistorical(path) {
  const p = norm(path);
  return HISTORICAL_COUNT_DOCS.has(p) || HISTORICAL_COUNT_PAT.test(p);
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

/** 仓库内文件（相对路径，`/` 分隔），跳过依赖/构建/工作区目录。 */
export function repoFiles(root, dir = root, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) repoFiles(root, full, out);
    else out.push(relative(root, full).replace(/\\/g, '/'));
  }
  return out;
}

/**
 * 条数可能出现的文件：`.md`（不含发版碎片目录）与 `lib/**` 的 `.js`/`.mjs`（不含打包产物）。
 *
 * 这是「条数闸扫哪些路径」的唯一来源：`scanCounts` 与 #168 互锁都问它要，
 * 不许再有第二份清单（从测试文本里抽引号字面量那种抽法，会把合成夹具路径当成扫描目标）。
 *
 * 扫描面本身也有断言钉着：`test/constraints-count-drift.test.mjs` 的「#415 扫描面含 lib/**\/*.mjs」
 * 按名字点名本目录下真实的 `.mjs` 成员，所以改正则会让那条用例红，不再是「两边一起静默少扫」。
 */
 export function countFiles(root) {
  return repoFiles(root).filter((p) => {
    if (p.startsWith('changelog.d/')) return false; // 发版碎片 = 历史记录
    if (/^lib\/web-dist\//.test(p)) return false; // 打包产物，源码在 web/
    // `.mjs` 也算源码面：#407 删掉的 mode:'count' 分支就长在 lib/constraint-cli.mjs 里，
    // 只认 `.js` 时那类文件的条数标记在扫描面之外（静默漏检）。
    return p.endsWith('.md') || /^lib\/.*\.m?js$/.test(p);
  });
}

/** 文本里的所有标记区间（键缺省 = total）。 */
export function markersIn(text) {
  const out = [];
  MARKER_RE.lastIndex = 0;
  for (let m = MARKER_RE.exec(text); m; m = MARKER_RE.exec(text)) {
    out.push({ key: m[1] ?? 'total', value: Number(m[2]), line: lineOf(text, m.index), raw: m[0] });
  }
  return out;
}

/** 标记区间整段抹掉（值也抹掉）：剩下的文本里不该再有「内置/判据 …… N 条」。 */
export function stripMarkers(text) {
  MARKER_RE.lastIndex = 0;
  return text.replace(MARKER_RE, '');
}

/** 未标记的条数文本（历史快照除外）。 */
export function findUnmarkedCounts(path, text) {
  if (isHistorical(path)) return [];
  const stripped = stripMarkers(text);
  const out = [];
  UNMARKED_RE.lastIndex = 0;
  for (let m = UNMARKED_RE.exec(stripped); m; m = UNMARKED_RE.exec(stripped)) {
    out.push({ line: lineOf(stripped, m.index), text: m[0].trim() });
  }
  return out;
}

/** 把标记区间里的数字重写成 `counts[key]`（幂等：值已正确时原文不动）。 */
export function applyCounts(text, counts) {
  const changes = [];
  const unknown = new Set();
  const next = text.replace(MARKER_RE, (raw, key, digits, offset) => {
    const k = key ?? 'total';
    const want = counts[k];
    if (!Number.isInteger(want)) { unknown.add(k); return raw; }
    const got = Number(digits);
    if (got === want) return raw;
    changes.push({ key: k, from: got, to: want, line: lineOf(text, offset) });
    return raw.replace(digits, String(want));
  });
  if (unknown.size) {
    throw new Error(`未知条数标记键：${[...unknown].join('、')}（可用：${COUNT_KEYS.join('、')}）`);
  }
  return { text: next, changes };
}

/** 一处文件里的条数问题：标记值不对 / 标记键不认识 / 标记之外还有人手抄的条数。 */
export function countProblems(path, text, counts) {
  const problems = [];
  for (const m of markersIn(text)) {
    const want = counts[m.key];
    if (!Number.isInteger(want)) {
      problems.push({ path, line: m.line, kind: 'unknown-key', message: `条数标记键 ${m.key} 不认识（可用：${COUNT_KEYS.join('、')}）` });
    } else if (m.value !== want) {
      problems.push({ path, line: m.line, kind: 'stale', message: `标记区间的条数写的是 ${m.value}，真实条数是 ${want} —— 运行 \`${SYNC_COMMAND}\`` });
    }
  }
  for (const u of findUnmarkedCounts(path, text)) {
    problems.push({
      path,
      line: u.line,
      kind: 'unmarked',
      message: `标记之外的条数文本「${u.text}」—— 条数只由脚本写：改成标记区间或删掉数字，然后运行 \`${SYNC_COMMAND}\``,
    });
  }
  return problems;
}

/** 全仓扫一遍（读盘），返回 { files, problems }。 */
export function scanCounts(root, counts) {
  const files = countFiles(root);
  const problems = [];
  for (const path of files) {
    let text;
    try { text = readFileSync(join(root, ...path.split('/')), 'utf8'); } catch { continue; }
    problems.push(...countProblems(path, text, counts));
  }
  return { files, problems };
}

/**
 * `--check` 的 stdout → 漂移条目（`- ` 开头的行）。
 *
 * 漂移时 `--check` exit 1，`execFileSync` 也抛：**exit code 分不出「判到了坏」与「脚本自己崩了」**，
 * 所以自检按这份条目分流，不按退出码（#407 审校：主失败路径曾被误诊成「环境跑不了」）。
 */
export function driftItems(output) {
  return String(output ?? '')
    .split('\n')
    .filter((line) => /^\s*-\s/.test(line))
    .map((line) => line.replace(/^\s*-\s*/, '').trim());
}

const APPENDIX_ANCHOR = '**附录 A：';
/** 附录 A（内置判据清单）住的文档；缺行由脚本补，行文本是人写的。 */
export const APPENDIX_DOC = 'docs/scheduling-architecture.md';
const APPENDIX_ROW = /^\|\s*`([a-z0-9-]+)`\s*\|/;

/** 附录 A 标题所在行（0 基）。找不到就抛 —— 条数清单没地方补行是真故障，不是「跳过」。 */
function anchorIndex(lines) {
  const i = lines.findIndex((l) => l.trimStart().startsWith(APPENDIX_ANCHOR));
  if (i < 0) throw new Error(`找不到附录 A（锚点 ${APPENDIX_ANCHOR}），条数清单没地方补行`);
  return i;
}

/** 附录 A 标题的行号（1 基）：缺行报告指这里，不指正文里提到「附录 A」的那句交叉引用。 */
export function appendixAnchorLine(text) {
  return anchorIndex(text.split('\n')) + 1;
}

/** 附录 A 的表格块：数据行（行号 + id）、最后一行的行号。 */
function appendixBlock(lines) {
  const anchor = anchorIndex(lines);
  const rows = [];
  for (let i = anchor + 1; i < lines.length; i += 1) {
    // 表格止于第一行非表格行（空行/正文）：文档里附录 A 之后还有别的表（§7/§8），
    // 一路扫到文件尾只是靠「首列不含 `id`」的巧合没误伤。
    if (rows.length && !lines[i].trimStart().startsWith('|')) break;
    const m = APPENDIX_ROW.exec(lines[i]);
    if (m) rows.push({ index: i, id: m[1] });
  }
  if (!rows.length) throw new Error('附录 A 的表格里一行判据都没有，先手工把表建起来');
  return { rows, last: rows[rows.length - 1].index };
}

/**
 * 附录 A 按 defs 对齐两件事：
 *   1. 缺的行按 defs 顺序补在表尾（已有行一个字都不动：那些行带手写的已知上限）；
 *   2. 已不在 defs 里的行删掉 —— 只补不删时，删掉一条判据后附录多出来的行没人清，
 *      `--check` 报 0 问题而 `constraints-count-drift` 的行集合断言红（#407 二审·中）。
 */
export function appendMissingRows(text, defs) {
  const lines = text.split('\n');
  const { rows } = appendixBlock(lines);
  const known = new Set(defs.map((d) => d.id));
  const present = new Set(rows.map((r) => r.id));
  const stale = rows.filter((r) => !known.has(r.id));
  const missing = defs.filter((d) => !present.has(d.id));
  if (!stale.length && !missing.length) return { text, added: [], removed: [] };
  // 字段里的竖线必须转义，否则一行被撑成 5/8 列：`secret-in-code` 的 `(^|/)*dist/`、
  // `blame-code-mapped` 的 `test|constraint|state|git|env` 都带竖线，表格会被静默撑坏。
  const cell = (v) => String(v).replace(/\|/g, '\\|');
  const rendered = missing.map((d) => `| \`${d.id}\` | ${cell(d.level)} | ${cell(d.when)}：${cell(d.check)} | ${cell(d.action)} |`);
  // 插入点按删行之前的行号先算好：删行会让 last 偏移，全删空时 appendixBlock 还会抛。
  const kept = rows.filter((r) => known.has(r.id));
  const anchorRow = kept.length ? kept[kept.length - 1].index : rows[0].index;
  const insertAt = anchorRow - stale.filter((r) => r.index < anchorRow).length + (kept.length ? 1 : 0);
  for (const r of [...stale].reverse()) lines.splice(r.index, 1);
  lines.splice(insertAt, 0, ...rendered);
  return { text: lines.join('\n'), added: missing.map((d) => d.id), removed: stale.map((r) => r.id) };
}

/** 附录 A 表格里登记的 id 顺序（测试用来对账）。 */
export function appendixIds(text) {
  return appendixBlock(text.split('\n')).rows.map((r) => r.id);
}
