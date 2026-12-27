// #268 状态表对账（只读体检）：`lib/concerto-state.js` 的两张镜像表怎么说 → 真实现怎么答 → 一致吗。
//
// 三块体检，各自对一处「镜像」：
//   1. 差分（写守卫）：`transitionTo(record, next, opts)` vs 真守卫 `applyIssuePatch(data, patch, opts)`。
//      枚举 `record.status` × `next` × 六种开关，逐对比 `ok` 与 `code`。
//   2. 差分（合并闸）：7 条可达场景逐条跑真 `mergeWorkspace`，比 `deriveState().blocker` 与闸回的 `code`。
//   3. 锚体检：`STATE_ROWS` 每行尾注的锚是不是还指着那个码。锚有两种写法（#370）：
//      - **符号锚** `path#符号`（推荐）：符号按「定义行 → 包含它的那个块结束」解析成区间，判
//        「符号定义还在吗」（改名/删掉 = 符号不存在 = FAIL）+「该行的码落在这个区间里吗」。
//        区间按缩进算，**不记行号** —— 主干往前挪代码不会再让锚失效。
//      - 行号锚 `path:line`（旧写法，仍接受）：文件/行越界 = 锚失效，锚周边 ±3 行找不到该码 =
//        锚处无码，整份 lib/*.js 都找不到该码 = 码不存在。行号会随主干漂移，转换脚本已经跑过一遍，
//        新写锚一律用符号锚（体检摘要会把残留的行号锚条数报出来）。
//      行上根本没锚 = 无锚。这块就是把「还能不能顺着注释找回现场」变成机器可判的东西。
//      #271：整张表 41 行都进分母（此前只抽 `code: '<大写码>'`，8 行 `code: null` 整行跳过）；
//      无码行只验锚目标存在，没锚记 `无锚（不计）`；「码还在吗」在**整份 lib/*.js** 里查，
//      裸锚在段落归属文件里找不到时按同一行号跨文件定位 —— 归属是启发式，猜错不该判「码不存在」假红。
//
// 只读纪律：
//   - 不碰仓库台账：合并闸那组在 mkdtemp 出来的空目录里建夹具，闸的写回全落在那里，跑完即删。
//   - 不改 issue、不改 `lib/`：发现不一致只记录（改表另开单，#265 刚改过三处）。
//
// 用法：node scripts/audit-state-table.mjs [--json]   （有 FAIL 则 exit 1）

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deriveState, transitionTo, STATE_ROWS } from '../lib/concerto-state.js';
import { applyIssuePatch } from '../lib/concerto-store.js';
import { mergeWorkspace } from '../lib/concerto-gates-merge.js';
import { gitDouble } from '../test/git-double.mjs';

/** 仓库根（本文件在 `<root>/scripts/`）。锚体检的所有相对路径都从这里解析。 */
export const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

/** 被体检的表所在文件 —— 锚体检的默认输入。 */
export const STATE_FILE = 'lib/concerto-state.js';

/**
 * 读表源码。读不到 = **搞错了树**（`root` / `anchorRoot` 指到没有 `lib/` 的目录），不是一条锚结论：
 * 直接抛带路径的错，别让它退化成「41 行全通过」的假绿，也别抛裸 `ENOENT` 让人猜是哪棵树。
 */
function readStateText(root) {
  const abs = join(root, STATE_FILE);
  try {
    return readFileSync(abs, 'utf8');
  } catch {
    throw new Error(`锚体检读不到表：${abs}（root/anchorRoot 指到了没有 ${STATE_FILE} 的树？）`);
  }
}

const PASS = { verdict: 'PASS' };

/** 部分覆盖的审校报告（`parseTestCoverage` 只认 `TEST-COVERAGE: executed=x/y` 这一行）。 */
const PARTIAL_REPORT = '审校通过。\nTEST-COVERAGE: executed=2/9';

// ---------------------------------------------------------------------------
// 1. 写守卫差分：transitionTo vs applyIssuePatch
// ---------------------------------------------------------------------------

/** 六种开关（施工单第 1 步点名的那六个；`带 mergeCommit` / `closedReason` 是**台账行**形态，见 RECORD_VARIANTS）。 */
export const SWITCHES = [
  { label: '无开关', opts: {} },
  { label: 'reopen:true', opts: { reopen: true } },
  { label: 'force:true', opts: { force: true } },
  { label: "origin:'rollback'", opts: { origin: 'rollback' } },
  { label: "source:'remote'", opts: { source: 'remote' } },
];

/** 台账行形态：光有状态 / 带 mergeCommit（合并窗口）/ 中止单。 */
const RECORD_VARIANTS = [
  { label: '普通行', extra: {} },
  { label: '带 mergeCommit', extra: { mergeCommit: 'abc1234' } },
  { label: "closedReason:'abandoned'", extra: { closedReason: 'abandoned' } },
];

const STATUSES = ['READY', 'RUNNING', 'REVIEW', 'APPROVING', 'DONE', 'FAILED', 'TRIAGING', 'PARKED'];

/**
 * 全枚举写守卫两侧：同一组参数分别喂 `transitionTo` 与 `applyIssuePatch`。
 *
 * `applyIssuePatch` 吃的是台账快照 + patch（它就地改 `data`），所以每条用例一个新快照 —— 复用会串味。
 *
 * @param {object} [opts]
 * @param {Function} [opts.transitionOf] 表侧实现，默认 `transitionTo`。注入只为让用例能证明差分不是恒绿。
 * @param {Function} [opts.patchOf] 真守卫实现，默认 `applyIssuePatch`。
 * @returns {Array<{label:string, tableOk:boolean, tableCode:string|null, realOk:boolean, realCode:string|null, agree:boolean}>}
 */
export function diffWriteGuard({ transitionOf = transitionTo, patchOf = applyIssuePatch } = {}) {
  const rows = [];
  for (const prev of STATUSES) {
    for (const variant of RECORD_VARIANTS) {
      for (const sw of SWITCHES) {
        for (const next of [undefined, ...STATUSES]) {
          const record = { id: '268', status: prev, ...variant.extra };
          const table = transitionOf(record, next, { ...sw.opts });
          const patch = next === undefined ? { id: '268' } : { id: '268', status: next };
          const real = patchOf({ issues: [{ ...record }] }, patch, { ...sw.opts });
          const tableCode = table?.ok === true ? null : (table?.code ?? 'UNKNOWN');
          const realCode = real?.ok === true ? null : (real?.code ?? 'UNKNOWN');
          rows.push({
            label: `${prev}${variant.label === '普通行' ? '' : `（${variant.label}）`} → ${next ?? '（不带 status）'}｜${sw.label}`,
            prev,
            variant: variant.label,
            next,
            opts: sw.opts,
            tableOk: table?.ok === true,
            tableCode,
            realOk: real?.ok === true,
            realCode,
            agree: tableOkAgrees(table, real) && tableCode === realCode,
          });
        }
      }
    }
  }
  return rows;
}

const tableOkAgrees = (table, real) => (table?.ok === true) === (real?.ok === true);

// ---------------------------------------------------------------------------
// 2. 锚体检：STATE_ROWS 每行尾注的锚还指着那个码吗
// ---------------------------------------------------------------------------

/** 行号锚（旧写法，仍接受）：`:172` / `:219-235` / `gate-policy:105` / `lib/concerto-store.js:583`。 */
const ANCHOR_RE = /(?:([A-Za-z][\w./-]*))?:(\d{3,5})(?:-(\d{3,5}))?/g;
/**
 * 符号锚：`#decideReuse` / `gate-policy#decideRelease` / `lib/concerto-writer.js#resumable` /
 * `#mergeWorkspace/spawnBlocked`（`/` 分段 = 由外到内定位同名内层函数）。
 *
 * 符号名必须字母/`_$` 开头 —— 注释里的 issue 号（`#265` `#271` `#50`）因此不会被当成锚。
 */
const SYMBOL_RE = /(?:([A-Za-z][\w./-]*))?#([A-Za-z_$][\w$]*(?:\/[A-Za-z_$][\w$]*)*)/g;

/** 定义行的形态：顶格/缩进的 `function f`、`const|let|var f =`、`f: (...) =>`。 */
const DEF_RES = [
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/,
  /^\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?(?:function|\()/,
];

const indentOf = (line) => line.search(/\S/);

/** 定义行认出的名字；不是定义行 → `null`。 */
function defNameOf(line) {
  return DEF_RES.map((re) => re.exec(line)?.[1]).find(Boolean) ?? null;
}

/**
 * 定义区间 = 定义行 .. 先到的那个：
 *   - 缩进更小且以 `}` 开头的行（含）—— 函数体结束；
 *   - **同级/更外层的下一个定义行**（不含）—— 兄弟语句结束。
 *
 * 按缩进而不是数括号：数括号要先做正经词法（模板串里的 `{}`、正则里的引号），本仓不需要那个精度。
 * 顶格函数的区间就是它的函数体；函数内一行 `const` 的区间 = 它之后直到下一个兄弟定义 ——
 * 这正是「这行代码镜像的是这块地方」的粒度：闸里没有「一道闸一个函数」，只有 `mergeWorkspace` 内的一串地标。
 *
 * 为什么收口要认「下一个定义行」（#370 审校实测：只认 `}` 时有 23/42 条锚拖到外层函数尾）：
 * 闸里一串平铺的 `let note = ''` 之间没有 `}`，不收口就会把整段（含别人的 return）都算进自己的区间，
 * 「锚处有码」于是变成一条永远过、也永远不指向现场的判据。只认同级/更外层（缩进 ≤ 本行）的定义行，
 * 不认更深的：更深的 `const` 属于本块内容，认它会把 `#mergeWorkspace` 的区间塌成两行，嵌套解析就没了。
 *
 * 代价（明确写下）：区间仍是「块级」而不是「语句级」，同一块里代码整体搬家不会被判「锚处无码」；
 * 真正会 FAIL 的是符号改名/删除（那才是行号锚时代静默漂移的那一类）。
 */
export function regionEnd(lines, defIdx) {
  const defIndent = Math.max(indentOf(lines[defIdx]), 1);
  for (let i = defIdx + 1; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    const ind = indentOf(lines[i]);
    if (ind < defIndent && /^\s*\}/.test(lines[i])) return i + 1;
    if (ind <= defIndent && defNameOf(lines[i])) return i;
  }
  return lines.length;
}

/**
 * 把 `a/b/c` 解析成一个定义（`{name, line, end}`）：由外到内逐段定位，每段只在上一段的区间里找。
 * 找不到任一段 → `null`（调用方报「符号不存在」）。
 * @param {string[]} lines 目标文件的行
 * @param {string} symbol `decideReuse` 或 `mergeWorkspace/spawnBlocked`
 */
export function resolveSymbol(lines, symbol) {
  let lo = 0;
  let hi = lines.length - 1;
  let def = null;
  for (const seg of String(symbol).split('/').filter(Boolean)) {
    let found = null;
    for (let i = lo; i <= hi; i += 1) {
      if (defNameOf(lines[i]) !== seg) continue;
      found = { name: seg, line: i + 1, end: regionEnd(lines, i) };
      break;
    }
    if (!found) return null;
    def = found;
    lo = found.line - 1;
    hi = found.end - 1;
  }
  return def;
}
/** 注释里提到具体文件（用来给裸 `:NNN` 找归属）。 */
const MENTION_RE = /lib\/[\w-]+\.js/g;

/** STATE_ROWS 数组正文（避免把 transitionTo / demo 里的码当表行）。 */
function stateRowsText(sourceText) {
  const lines = sourceText.split('\n');
  const start = lines.findIndex((l) => l.includes('export const STATE_ROWS'));
  if (start === -1) throw new Error(`找不到 STATE_ROWS：${STATE_FILE} 结构变了，先修体检脚本`);
  const end = lines.findIndex((l, i) => i > start && /^\];/.test(l));
  return { lines, start, end: end === -1 ? lines.length : end };
}

/** 锚所在块：码那一行 + 紧邻的纯注释行（最多 4 行；撞到代码就停，免得偷到上一行的锚）。 */
function anchorLinesOf(lines, rowLineIdx) {
  const picked = [rowLineIdx];
  for (let i = rowLineIdx - 1; i >= 0 && picked.length <= 5; i -= 1) {
    if (!lines[i].trim().startsWith('//')) break;
    picked.push(i);
  }
  return picked;
}

/**
 * 裸 `:NNN` 的归属：按**段落**取。表按真闸顺序分段（`// ---- 段落 ----`），段头里提到哪个文件，
 * 该段内的裸锚就是那个文件的。段头没提文件 = 回到默认的合并闸（表的绝大多数锚都在那里）。
 *
 * 为什么不用「最近一次提到 `lib/*.js`」：行内的解释性注释常提到**别的**文件（如
 * `// ...（lib/concerto-gate-policy.js:92）` 用来类比判据口径），按「最近提到」会把整段锚算到错文件上。
 */
function defaultFileAt(lines, upto) {
  let file = 'lib/concerto-gates-merge.js';
  for (let i = 0; i <= upto; i += 1) {
    if (!/^\s*\/\/ ----/.test(lines[i])) continue;
    const mentions = [...lines[i].matchAll(MENTION_RE)];
    file = mentions.length ? mentions[mentions.length - 1][0] : 'lib/concerto-gates-merge.js';
  }
  return file;
}

/**
 * 锚前缀 → 文件。`gate-policy` 这种短前缀按 `lib/concerto-<prefix>.js` 还原；`concerto-writer.js`
 * 补上 `lib/`；带 `lib/` 的按原样；没前缀就是所在段落的归属文件（裸锚）。
 */
function fileOfPrefix(prefix, lines, idx) {
  if (/\.js$/.test(prefix)) return prefix.includes('/') ? prefix.replace(/^\.\//, '') : `lib/${prefix}`;
  if (prefix) return `lib/concerto-${prefix}.js`;
  return defaultFileAt(lines, idx);
}

/**
 * 从表源码里抽出「码 → 它带的锚」。纯文本解析，不 import 表。
 *
 * `code: null` 的行同样进结果（`code: null`）：它们不验码，只验锚本身 —— 漏掉这 8 行会让
 * 「41 行表零失效」读成「整张表零失效」（#271）。
 *
 * 符号锚在这里就解析成定义区间（`line`/`end`），解析不出来的标 `missing` —— 判 FAIL 留给 `checkAnchors`：
 * 解析与判定分开，测试才能只喂文本也拿到「符号不存在」。
 * @param {string} sourceText `lib/concerto-state.js` 的全文
 * @param {{root?:string, read?:(file:string)=>string|null}} [opts] 目标文件从哪读（默认本仓）
 * @returns {Array<{code:string|null, rowLine:number, anchors:Array<{file:string, line:number, end:number, raw:string, bare:boolean, symbol?:string, kind:'line'|'symbol', missing?:string}>}>}
 */
export function parseAnchors(sourceText, { root = REPO, read } = {}) {
  const { lines, start, end } = stateRowsText(sourceText);
  const cache = new Map();
  const fileLines = (file) => {
    if (!cache.has(file)) {
      let text = null;
      try {
        text = read ? read(file) : (existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : null);
      } catch {
        text = null;
      }
      cache.set(file, text === null ? null : text.split('\n'));
    }
    return cache.get(file);
  };
  const rows = [];
  for (let i = start; i < end; i += 1) {
    const m = /code:\s*(?:'([A-Z_]+)'|(null))/.exec(lines[i]);
    if (!m) continue;
    const block = anchorLinesOf(lines, i);
    const anchors = [];
    for (const idx of block) {
      for (const a of lines[idx].matchAll(ANCHOR_RE)) {
        const prefix = a[1] ?? '';
        anchors.push({
          file: fileOfPrefix(prefix, lines, idx),
          line: Number(a[2]),
          end: a[3] ? Number(a[3]) : Number(a[2]),
          raw: a[0],
          bare: prefix === '',
          kind: 'line',
        });
      }
      for (const a of lines[idx].matchAll(SYMBOL_RE)) {
        const file = fileOfPrefix(a[1] ?? '', lines, idx);
        const symbol = a[2];
        const target = fileLines(file);
        const def = target ? resolveSymbol(target, symbol) : null;
        anchors.push({
          file,
          symbol,
          kind: 'symbol',
          raw: a[0],
          bare: (a[1] ?? '') === '',
          line: def ? def.line : 0,
          end: def ? def.end : 0,
          ...(def ? {} : { missing: target ? `符号不存在（${file} 里没有 ${symbol} 的定义）` : `文件不存在（${file}）` }),
        });
      }
    }
    rows.push({ code: m[1] ?? null, rowLine: i + 1, anchors: dedupeAnchors(anchors) });
  }
  return rows;
}

function dedupeAnchors(list) {
  const seen = new Set();
  return list.filter((a) => {
    const key = a.symbol ? `${a.file}#${a.symbol}` : `${a.file}:${a.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 逐行判锚。六类结论：
 *   - `锚失效`（FAIL）：文件不存在、行号越界，或**符号不存在**（改名/删了那个函数）—— 注释指到了
 *     不存在的地方（本仓栽过多次的那种漂移）；
 *   - `码不存在`（FAIL）：该码在**整份 `lib/*.js`** 里都 grep 不到 —— 码改名/删了，注释彻底失效；
 *   - `锚处无码`（WARN）：锚的 ±3 行（符号锚：定义的整个区间）内没有该码，但码还在 lib/ 里（锚多半
 *     指着谓词/上限说明，不是 return 那行）。
 *     附「最近一次出现」，人是照着它决定要不要改注释的，机器不替你判这是错；
 *     **偏离施工单（#370 第 2 步，写明在此与 changelog.d/370.md）**：施工单写「区间里不出现该码 → 记
 *     `码不存在`」，实现里 `码不存在`（FAIL）只留给「整份 `lib/*.js` 都 grep 不到」—— 那是码真的改名/删了；
 *     「符号在、码只是不在这个区间」记 WARN，因为同一条码常在同一函数的另一分支里，把它算 FAIL 会把
 *     区间口径（块级、非语句级）的粗糙当成事实错误报红。
 *   - `行号锚`（WARN）：命中了，但用的是旧写法 `path:line` —— 行号随主干漂移，仍接受、逐行点出来，
 *     让人把它换成 `path#符号`（#370 的整件事就是消灭这一类）；
 *   - `无锚`（WARN）：带码行一个锚（`path#符号` 或 `path:line`）都没有 —— 有码却指不回现场；
 *   - `无锚（不计）`：`code: null` 的行本来就没有码，也没锚 —— 没有可验的东西，**不计 FAIL**（#271）。
 *
 * 符号锚（#370）用**区间**判：`path#符号` 解析成「定义行 → 该块结束」，该行的码落在这个区间里就算命中；
 * 区间与行号无关，主干往前挪代码不会让锚失效（行号锚时代就是这个漂移把 CI 打红的）。
 *
 * 多锚行（如 `#gateReview / #decision`）只要求「有一个锚命中」：同一行的不同锚常为不同事实取的，
 * 要求每个锚都出现 `code` 会把 `:900`（判 `spawnBlocked`，本就不含码）误报。
 *
 * 行号只在**同一个文件内**比较（只对残余的行号锚成立）：裸 `:NNN` 的段落归属是启发式，归属文件里没有该码时，
 * 拿同一个行号去其余 `lib/*.js` 找（找到唯一现场就算命中）—— 不能拿 A 文件的行号去 B 文件量距离（#271）。
 *
 * @param {object} [opts]
 * @param {string} [opts.sourceText] 表源码，默认读 `<root>/lib/concerto-state.js`
 * @param {string} [opts.root] 仓库根，默认本文件所在仓库
 * @param {Array} [opts.rows] 直接给解析结果（用例注入），给了就不解析 sourceText
 * @returns {Array<{code:string|null, rowLine:number, verdict:'ok'|'锚失效'|'码不存在'|'锚处无码'|'无锚'|'无锚（不计）', anchors:Array, detail:string}>}
 */
export function checkAnchors({ sourceText, root = REPO, rows } = {}) {
  const text = rows ? null : (sourceText ?? readStateText(root));
  // 符号区间必须按**同一棵** `root` 树解析：只把「读文件」接上 root、解析仍用本仓，
  // 换树（夹具/临时树）时会拿真仓行号去量另一棵树，判据全错（#370 审校实测：shift 200 → 31 行误判）。
  const list = rows ?? parseAnchors(text, { root });
  const cache = new Map();
  const fileLines = (file) => {
    if (!cache.has(file)) {
      const abs = join(root, file);
      cache.set(file, existsSync(abs) ? readFileSync(abs, 'utf8').split('\n') : null);
    }
    return cache.get(file);
  };
  const has = (lines, code) => lines.some((l) => l.includes(`'${code}'`) || l.includes(`"${code}"`));
  /** 锚的展示名：符号锚写 `file#sym`，行号锚写 `file:line`。 */
  const label = (a) => (a.symbol ? `${a.file}#${a.symbol}` : `${a.file}:${a.line}`);
  /** 码在文件里最近的一次出现（给 WARN 指路）。`line` 必须是**该文件**的行号；缺省 = 不按距离挑，取第一次出现。 */
  const nearest = (file, code, line = Number.POSITIVE_INFINITY) => {
    const lines = fileLines(file);
    if (!lines) return null;
    let best = null;
    lines.forEach((l, i) => {
      if (!(l.includes(`'${code}'`) || l.includes(`"${code}"`))) return;
      const d = Math.abs(i + 1 - line);
      if (!best || d < best.distance) best = { file, line: i + 1, distance: d };
    });
    return best;
  };
  // 查「码还在不在」的文件全集 = 整份 lib/*.js（不只是「表锚到的那些」）：锚到的文件是手写注释猜出来的，
  // 拿它当搜索空间会把「段落归属猜错」判成「码不存在」假 FAIL（#271 实证：concerto-state.js:63 的 :580）。
  let libCache = null;
  const libFiles = () => {
    if (!libCache) {
      try {
        libCache = readdirSync(join(root, 'lib')).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`);
      } catch {
        libCache = [];
      }
    }
    return libCache;
  };
  /** 该文件里的参照行：文件有自己的锚就用自己的，没有就不按距离挑。 */
  const refLineIn = (row, file) => row.anchors.find((a) => a.file === file)?.line;

  return list.map((row) => {
    const base = { code: row.code, rowLine: row.rowLine, anchors: row.anchors };
    if (!row.anchors.length) {
      return row.code === null
        ? { ...base, verdict: '无锚（不计）', detail: '无码行，行上（含紧邻注释）也没有 path#符号 / path:line 锚' }
        : { ...base, verdict: '无锚', detail: '行上（含紧邻注释）没有 path#符号 / path:line 锚' };
    }

    const broken = [];
    let hit = null;
    for (const a of row.anchors) {
      if (a.kind === 'symbol') {
        // 符号锚：解析期已经算好了区间；解析不出来就是「符号不存在」（改名/删除），比行号越界严重。
        if (a.missing) { broken.push(`${label(a)}：${a.missing}`); continue; }
        const lines = fileLines(a.file);
        // 锚由调用方注入（`rows`）时解析期没跑过，文件可能根本不在 `root` 里：报锚失效，不许 `.slice` 崩。
        if (!lines) { broken.push(`${a.file} 不存在`); continue; }
        if (row.code === null) continue; // 无码行只验符号还在
        if (has(lines.slice(a.line - 1, a.end), row.code)) hit = a;
        continue;
      }
      const lines = fileLines(a.file);
      if (!lines) { broken.push(`${a.file} 不存在`); continue; }
      if (a.line < 1 || a.line > lines.length) {
        broken.push(`${a.file}:${a.line} 越界（该文件 ${lines.length} 行）`);
        continue;
      }
      if (row.code === null) continue; // 无码行只验锚目标存在与行号合法
      // 现场取值：锚指向的那一段（含 `:219-235` 这种范围）±3 行内出现该行的码字面量即算命中。
      const lo = Math.max(0, a.line - 4);
      const hi = Math.min(lines.length, a.end + 3);
      if (has(lines.slice(lo, hi), row.code)) hit = a;
    }
    // 有命中的锚，但同行的另一个锚越界 —— 也算锚失效（那条注释同样指不到现场）。
    if (broken.length) return { ...base, verdict: '锚失效', detail: broken.join('；') };
    if (row.code === null) {
      return { ...base, verdict: 'ok', detail: `锚在 ${row.anchors.map(label).join('、')}（无码行，只验锚目标存在）` };
    }
    if (hit) {
      // 旧写法 `path:line` 仍接受，但逐行记 WARN：行号会随主干漂移（#370 就是被它打红 CI 的）。
      return hit.symbol
        ? { ...base, verdict: 'ok', detail: `命中 ${label(hit)}（定义 ${hit.line}-${hit.end}）` }
        : { ...base, verdict: '行号锚', detail: `命中 ${hit.file}:${hit.line}（旧的行号锚，换成 path#符号）` };
    }

    // 裸锚（注释里只写 `:NNN`，文件靠段落归属猜）在归属文件里 find 不到码时，拿**同一个行号**去其余
    // `lib/*.js` 找：归属猜错只是注释归属问题，不该判成「码不存在」。唯一命中才算，多个现场视为模糊不猜。
    for (const a of row.anchors) {
      if (a.bare !== true || a.kind === 'symbol') continue;
      if (nearest(a.file, row.code, a.line)) continue; // 归属文件本身有该码 → 是 WARN 口径（锚没指着 return 那行）
      const found = libFiles()
        .filter((f) => f !== a.file)
        .map((f) => nearest(f, row.code, a.line))
        .filter((n) => n && n.distance <= 3); // 只认「同一行号 ±3」的真现场，避免别的文件里同名的码充数
      if (found.length === 1) {
        const n = found[0];
        return { ...base, verdict: '行号锚', detail: `命中 ${n.file}:${n.line}（裸锚按同一行号跨文件定位；段落归属 ${a.file} 里没有该码；换成 path#符号）` };
      }
    }

    // 符号锚没命中：区间里没有该码，按「码还在吗」指路（符号定义本身已验证存在，不是这一段的事实）。
    const here = row.anchors
      .map((a) => nearest(a.file, row.code, a.kind === 'symbol' ? undefined : a.line))
      .filter(Boolean);
    if (here.length) {
      const n = here.sort((x, y) => x.distance - y.distance)[0];
      const symbols = row.anchors.filter((a) => a.kind === 'symbol').map(label);
      const where = symbols.length ? `${symbols.join('、')} 的区间里都没有该码` : '本行锚都没指着 return 那行';
      return { ...base, verdict: '锚处无码', detail: `${where}；最近 ${n.file}:${n.line}` };
    }
    // 码还在 lib/ 里，只是离锚不近（或锚归属猜错）：码不存在 才算 FAIL。
    // 报哪个现场：本行的锚文件 > 表里别处锚到的文件 > 其它 lib 文件；距离只用**同一个文件内**的行号算。
    const tableFiles = [...new Set(list.flatMap((r) => r.anchors.map((a) => a.file)))];
    const rank = (f) => (refLineIn(row, f) !== undefined ? 0 : (tableFiles.includes(f) ? 1 : 2));
    const anywhere = libFiles()
      .map((f) => nearest(f, row.code, refLineIn(row, f)))
      .filter(Boolean)
      .sort((x, y) => rank(x.file) - rank(y.file) || x.distance - y.distance);
    if (anywhere.length) {
      const n = anywhere[0];
      const dist = Number.isFinite(n.distance) ? `（距锚 ${n.distance} 行）` : '（该文件没有本行的锚）';
      return { ...base, verdict: '锚处无码', detail: `锚文件里没有该码；码在 ${n.file}:${n.line}${dist}` };
    }
    return { ...base, verdict: '码不存在', detail: `lib/ 里都 grep 不到 '${row.code}'` };
  });
}

// ---------------------------------------------------------------------------
// 3. 合并闸差分：7 条可达场景（原有那组，保留）
// ---------------------------------------------------------------------------

/**
 * 夹具：空目录 + 主树（`dir`）+ 副本目录（`dir/wt`）。
 * 两侧脚本与测试都从它出发，保证「脚本报的」和「测试钉的」是同一批用例。
 * @param {string} root mkdtemp 出来的临时根
 */
export function buildCases(root) {
  const wt = join(root, 'wt');
  mkdirSync(wt, { recursive: true });
  // 测试闸要看 scripts.test：主树有、副本没改过（否则判「副本改写 test 脚本」而拒）。
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }));
  writeFileSync(join(wt, 'package.json'), JSON.stringify({ scripts: {} }));

  const issue = (extra) => ({ id: '268', worktree: wt, write_scope: ['**'], status: 'REVIEW', ...extra });

  return [
    {
      // :195 —— 中止单只看 closedReason，不看 status：台账脏（非 DONE + abandoned）也照拒。
      name: 'abandoned（中止单：只认 closedReason）',
      record: { id: '268', status: 'REVIEW', closedReason: 'abandoned' },
      facts: { worktree: 'present' },
      issue: issue({ closedReason: 'abandoned' }),
      opts: {},
    },
    {
      // :182 —— 落地判定要「sha 在册 **且** status 就是 DONE」，光有 sha 不算。
      name: 'ALREADY_MERGED（DONE + mergeCommit）',
      record: { id: '268', status: 'DONE', mergeCommit: 'abc1234' },
      facts: { worktree: 'present' },
      issue: issue({ status: 'DONE', mergeCommit: 'abc1234' }),
      opts: {},
    },
    {
      // :397 —— 审校只认 `verdict === 'PASS'`，没派过审校（无 review）一律拒。
      name: 'REVIEW_REQUIRED（没有审校结论）',
      record: { id: '268', status: 'REVIEW' },
      facts: { worktree: 'present' },
      issue: issue({}),
      opts: { skipAudit: true },
    },
    {
      // :397 —— 非法/非 PASS 的 verdict 不许从枚举缝里漏到下一道闸。
      name: 'REVIEW_REQUIRED（verdict=PENDING 这类非法值）',
      record: { id: '268', status: 'REVIEW' },
      facts: { worktree: 'present', review: { verdict: 'PENDING' } },
      issue: issue({ review: { verdict: 'PENDING', by: 'r1' } }),
      opts: { skipAudit: true },
    },
    {
      // :891/:900 —— 部分覆盖 + 沙箱**没**被钉住 → 拒。
      name: 'REVIEW_PARTIAL（部分覆盖，spawnBlocked=false）',
      record: { id: '268', status: 'REVIEW' },
      facts: {
        worktree: 'present', audit: PASS, constraints: PASS, reviewPartial: true,
        review: { ...PASS, report: PARTIAL_REPORT, sandbox: { spawnBlocked: false } },
      },
      issue: issue({ review: { ...PASS, by: 'r1', report: PARTIAL_REPORT, sandbox: { mode: 'workspace-write', spawnBlocked: false } } }),
      opts: { skipAudit: true },
    },
    {
      // :864/:914 —— 同一个部分覆盖，沙箱钉住了就不在覆盖率闸拒，交测试闸补验 → 合并成立。
      name: '合并成立（部分覆盖 + spawnBlocked=true，交测试闸）',
      record: { id: '268', status: 'REVIEW' },
      // spawnBlocked 是审校事实的一部分（`factsOf` 只从 `facts.review.sandbox.spawnBlocked` 读，不认平级键），
      // 少塞这一层就会把「沙箱钉住了」当成「没钉」，表和闸当场分叉。
      facts: {
        worktree: 'present', audit: PASS, constraints: PASS, reviewPartial: true,
        review: { ...PASS, report: PARTIAL_REPORT, sandbox: { spawnBlocked: true } },
      },
      issue: issue({ review: { ...PASS, by: 'r1', report: PARTIAL_REPORT, sandbox: { mode: 'workspace-write', spawnBlocked: true } } }),
      opts: { skipAudit: true },
    },
    {
      // :624-:639 —— 审校报告里的人工级高危 → 转 APPROVING，没有 approve=true 就拒。
      name: 'APPROVAL_REQUIRED（审校报告含高危行）',
      record: { id: '268', status: 'REVIEW' },
      facts: { worktree: 'present', review: PASS, audit: PASS, constraints: PASS, high: true },
      issue: issue({ review: { ...PASS, by: 'r1', report: '| 级别 | 发现 |\n| --- | --- |\n| 高 | 端点缺校验 |' } }),
      opts: { skipAudit: true },
    },
  ];
}

/**
 * 逐条比对：表侧 blocker vs 闸侧 code。
 * @param {object} opts
 * @param {string} opts.root 夹具根目录（mkdtemp）
 * @param {Array} opts.cases buildCases(root) 的产物
 * @param {Function} [opts.tableOf] 表侧实现，默认 `deriveState`。注入只为让测试能拿「倒退版表」证明对账不是自证。
 * @returns {Promise<Array<{name:string, tableState:string|null, tableCode:string|null, gateCode:string|null, merged:boolean, agree:boolean}>>}
 */
export async function runAudit({ root, cases, tableOf = deriveState }) {
  const rows = [];
  for (const c of cases) {
    const table = tableOf(c.record, c.facts);
    const res = await mergeWorkspace({
      issue: c.issue,
      dir: root,
      runCommand: gitDouble({ issueId: c.issue.id, dir: root }),
      // #326：skipAudit 身份闸只认根会话；夹具用它隔离审校闸，故以主 Agent 身份调。
      agent: { session: { header: { id: 'audit-state-table-root', parentSession: null, origin: 'user' } } },
      ...c.opts,
    });
    const gateCode = res.ok === true ? null : (res.code ?? 'UNKNOWN');
    const tableCode = table.blocker ?? null;
    rows.push({
      name: c.name,
      tableState: table.state,
      tableCode,
      gateCode,
      merged: res.ok === true,
      // 一致 = 同一个是否能合 + 同一个码。表里 `blocker` 就是「合并闸会不会拒、以哪个码拒」。
      agree: tableCode === gateCode,
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// 渲染 / 入口
// ---------------------------------------------------------------------------

function renderGate(rows) {
  const lines = [
    '| 场景 | 表 state | 表答 | 闸答 | 一致 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    const gate = r.merged ? '（不拒，合并成立）' : r.gateCode;
    lines.push(`| ${r.name} | ${r.tableState ?? '—'} | ${r.tableCode ?? '（不拒）'} | ${gate} | ${r.agree ? '一致' : '**不一致**'} |`);
  }
  return lines.join('\n');
}

/** 锚体检里算 FAIL 的两类（其余是「人看」的 WARN / 不计项）。 */
const ANCHOR_FAIL = new Set(['锚失效', '码不存在']);
/** 无码行且没有锚：没有可验的码，也没有可验的锚 —— 不进 FAIL，也不进告警（#271）。 */
const ANCHOR_SKIP = '无锚（不计）';

function renderAnchors(rows) {
  const bad = rows.filter((r) => ANCHOR_FAIL.has(r.verdict));
  const skipped = rows.filter((r) => r.verdict === ANCHOR_SKIP);
  const warn = rows.filter((r) => !ANCHOR_FAIL.has(r.verdict) && r.verdict !== 'ok' && r.verdict !== ANCHOR_SKIP);
  const withCode = rows.filter((r) => r.code !== null).length;
  const hit = rows.filter((r) => r.verdict === 'ok').length;
  const lines = [
    `锚体检 ${rows.length} 行（带码 ${withCode}，无码 ${rows.length - withCode}）：命中 ${hit}，锚失效/码不存在 ${bad.length}，告警（锚处无码/无锚/旧的行号锚）${warn.length}，${ANCHOR_SKIP} ${skipped.length}；锚 ${countAnchors(rows)}。`,
  ];
  for (const [title, list] of [['锚失效/码不存在', bad], ['告警（锚处无码 / 无锚 / 旧的行号锚）', warn], [`${ANCHOR_SKIP}（无码行本来就没锚，不判）`, skipped]]) {
    if (!list.length) continue;
    lines.push('', `**${title}**`, '', '| 行 | 码 | 判定 | 现场 |', '| --- | --- | --- | --- |');
    for (const r of list) lines.push(`| ${STATE_FILE}:${r.rowLine} | ${r.code ?? '（无码）'} | ${r.verdict} | ${r.detail} |`);
  }
  return lines.join('\n');
}

/** 锚条数（按条不按行）：符号锚 / 行号锚各多少 —— 行号锚是待清理的旧写法（#370），不该再新增。 */
function countAnchors(rows) {
  const all = rows.flatMap((r) => r.anchors);
  const line = all.filter((a) => a.kind !== 'symbol').length;
  return `符号锚 ${all.length - line} 条 / 行号锚 ${line} 条`;
}

/**
 * 体检入口：跑完三块，返回结构化结果（脚本与用例共用）。
 *
 * `root` 与 `anchorRoot` 是**两棵树**：`root` 只放合并闸夹具（`buildCases` 在里面建空目录 + `package.json`，
 * 跑完即删），`anchorRoot` 是被锚文件（`lib/*.js`）所在的树 —— 默认本仓。别把两者并成一个：`main()` 的
 * `root` 是 mkdtemp 出来的空目录，拿它当锚树会立刻「文件不存在」，而反过来让夹具往真仓里写又破了只读纪律。
 * 结论里带 `anchors.root`，报出来的是哪棵树一目了然（此前 `root` 在这一层被整个丢掉，锚体检恒读本仓，
 * 换树的用例因此假绿 —— #370 审校实测）。
 * @param {object} [opts]
 * @param {string} [opts.root] 合并闸夹具根（临时目录）
 * @param {string} [opts.anchorRoot] 锚体检的树，默认本仓
 * @param {string} [opts.sourceText] 表源码，默认读 `<anchorRoot>/lib/concerto-state.js`
 */
export async function audit({ root, cases, tableOf = deriveState, transitionOf = transitionTo, sourceText, anchorRoot = REPO } = {}) {
  const write = diffWriteGuard({ transitionOf });
  const gate = await runAudit({ root, cases: cases ?? buildCases(root), tableOf });
  const anchors = checkAnchors({ sourceText, root: anchorRoot });
  const writeBad = write.filter((r) => !r.agree);
  const gateBad = gate.filter((r) => !r.agree);
  const anchorBad = anchors.filter((r) => ANCHOR_FAIL.has(r.verdict));
  return {
    ok: writeBad.length === 0 && gateBad.length === 0 && anchorBad.length === 0,
    write: { total: write.length, mismatches: writeBad, rows: write },
    gate: { total: gate.length, mismatches: gateBad, rows: gate },
    anchors: {
      total: anchors.length,
      root: anchorRoot,
      withCode: anchors.filter((r) => r.code !== null).length,
      withoutCode: anchors.filter((r) => r.code === null).length,
      failures: anchorBad,
      warnings: anchors.filter((r) => !ANCHOR_FAIL.has(r.verdict) && r.verdict !== 'ok' && r.verdict !== ANCHOR_SKIP),
      noAnchorNotCounted: anchors.filter((r) => r.verdict === ANCHOR_SKIP),
      // #370：行号锚是「随主干漂移」的那一类，转换完应为 0（新写锚一律符号锚）。
      lineAnchors: anchors.flatMap((r) => r.anchors).filter((a) => a.kind !== 'symbol').length,
      symbolAnchors: anchors.flatMap((r) => r.anchors).filter((a) => a.kind === 'symbol').length,
      rows: anchors,
    },
  };
}

async function main() {
  const asJson = process.argv.includes('--json');
  const root = mkdtempSync(join(tmpdir(), 'cs-state-audit-'));
  try {
    // 两棵树分开给：root 是夹具临时目录，锚体检读本仓（`anchorRoot` 默认值，这里写出来防误改）。
    const result = await audit({ root, anchorRoot: REPO });
    if (asJson) {
      console.log(JSON.stringify({
        ok: result.ok,
        write: { total: result.write.total, mismatches: result.write.mismatches },
        gate: { total: result.gate.total, mismatches: result.gate.mismatches },
        anchors: {
          total: result.anchors.total,
          withCode: result.anchors.withCode,
          withoutCode: result.anchors.withoutCode,
          failures: result.anchors.failures,
          warnings: result.anchors.warnings,
          noAnchorNotCounted: result.anchors.noAnchorNotCounted.length,
          lineAnchors: result.anchors.lineAnchors,
          symbolAnchors: result.anchors.symbolAnchors,
        },
      }, null, 2));
    } else {
      console.log('## 2. 写守卫差分（`transitionTo` vs 真 `applyIssuePatch`）\n');
      console.log(`枚举 ${result.write.total} 组（${STATUSES.length} 状态 × ${RECORD_VARIANTS.length} 行形态 × ${SWITCHES.length} 开关 × ${STATUSES.length + 1} 个 next）：不一致 ${result.write.mismatches.length}。`);
      for (const m of result.write.mismatches) console.log(`- 不一致：${m.label}（表 ${m.tableCode ?? '放行'} / 真 ${m.realCode ?? '放行'}）`);
      console.log('\n## 3. 合并闸差分（表 `blocker` vs 真 `mergeWorkspace` 的 `code`）\n');
      console.log(renderGate(result.gate.rows));
      console.log(`\n对账 ${result.gate.total} 条：一致 ${result.gate.total - result.gate.mismatches.length}，不一致 ${result.gate.mismatches.length}。`);
      console.log(`\n## 4. 锚体检（取自 ${result.anchors.root}；\`STATE_ROWS\` 尾注 \`path#符号\`，旧的 \`path:line\` 仍接受）\n`);
      console.log(renderAnchors(result.anchors.rows));
    }
    if (!result.ok) process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('audit-state-table.mjs')) {
  await main();
}
