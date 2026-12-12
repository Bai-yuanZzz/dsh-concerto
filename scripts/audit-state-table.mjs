// #268 状态表对账（只读体检）：`lib/studio-state.js` 的两张镜像表怎么说 → 真实现怎么答 → 一致吗。
//
// 三块体检，各自对一处「镜像」：
//   1. 差分（写守卫）：`transitionTo(record, next, opts)` vs 真守卫 `applyIssuePatch(data, patch, opts)`。
//      枚举 `record.status` × `next` × 六种开关，逐对比 `ok` 与 `code`。
//   2. 差分（合并闸）：7 条可达场景逐条跑真 `mergeWorkspace`，比 `deriveState().blocker` 与闸回的 `code`。
//   3. 锚体检：`STATE_ROWS` 每行尾注的 `path:line` 锚是不是还指着那个码（文件/行越界 = 锚失效，
//      锚周边 ±3 行找不到该码 = 码不存在，行上根本没锚 = 无锚）。注释里的行号会随主干漂移 ——
//      这块就是把「还能不能顺着注释找回现场」变成机器可判的东西。
//
// 只读纪律：
//   - 不碰仓库台账：合并闸那组在 mkdtemp 出来的空目录里建夹具，闸的写回全落在那里，跑完即删。
//   - 不改 issue、不改 `lib/`：发现不一致只记录（改表另开单，#265 刚改过三处）。
//
// 用法：node scripts/audit-state-table.mjs [--json]   （有 FAIL 则 exit 1）

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deriveState, transitionTo, STATE_ROWS } from '../lib/studio-state.js';
import { applyIssuePatch } from '../lib/studio-store.js';
import { mergeWorkspace } from '../lib/studio-gates-merge.js';
import { gitDouble } from '../test/git-double.mjs';

/** 仓库根（本文件在 `<root>/scripts/`）。锚体检的所有相对路径都从这里解析。 */
export const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

/** 被体检的表所在文件 —— 锚体检的默认输入。 */
export const STATE_FILE = 'lib/studio-state.js';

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

const STATUSES = ['READY', 'RUNNING', 'REVIEW', 'APPROVING', 'DONE', 'FAILED'];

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
// 2. 锚体检：STATE_ROWS 每行尾注的 path:line 还指着那个码吗
// ---------------------------------------------------------------------------

/** `:172` / `:219-235` / `gate-policy:105` / `lib/studio-store.js:583` 四种写法。 */
const ANCHOR_RE = /(?:([A-Za-z][\w./-]*))?:(\d{3,5})(?:-(\d{3,5}))?/g;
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
 * `// ...（lib/studio-gate-policy.js:92）` 用来类比判据口径），按「最近提到」会把整段锚算到错文件上。
 */
function defaultFileAt(lines, upto) {
  let file = 'lib/studio-gates-merge.js';
  for (let i = 0; i <= upto; i += 1) {
    if (!/^\s*\/\/ ----/.test(lines[i])) continue;
    const mentions = [...lines[i].matchAll(MENTION_RE)];
    file = mentions.length ? mentions[mentions.length - 1][0] : 'lib/studio-gates-merge.js';
  }
  return file;
}

/**
 * 从表源码里抽出「码 → 它带的锚」。纯文本解析，不 import 表。
 * @param {string} sourceText `lib/studio-state.js` 的全文
 * @returns {Array<{code:string, rowLine:number, anchors:Array<{file:string, line:number, raw:string}>}>}
 */
export function parseAnchors(sourceText) {
  const { lines, start, end } = stateRowsText(sourceText);
  const rows = [];
  for (let i = start; i < end; i += 1) {
    const m = /code:\s*'([A-Z_]+)'/.exec(lines[i]);
    if (!m) continue;
    const block = anchorLinesOf(lines, i);
    const anchors = [];
    for (const idx of block) {
      for (const a of lines[idx].matchAll(ANCHOR_RE)) {
        const prefix = a[1] ?? '';
        // `gate-policy:105` 这种短前缀按 `<prefix>.js` 还原；`studio-writer.js:130` 补上 lib/；带 `lib/` 的按原样。
        let file;
        if (/\.js$/.test(prefix)) file = prefix.includes('/') ? prefix.replace(/^\.\//, '') : `lib/${prefix}`;
        else if (prefix) file = `lib/studio-${prefix}.js`;
        else file = defaultFileAt(lines, idx);
        anchors.push({ file, line: Number(a[2]), end: a[3] ? Number(a[3]) : Number(a[2]), raw: a[0] });
      }
    }
    rows.push({ code: m[1], rowLine: i + 1, anchors: dedupeAnchors(anchors) });
  }
  return rows;
}

function dedupeAnchors(list) {
  const seen = new Set();
  return list.filter((a) => {
    const key = `${a.file}:${a.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 逐行判锚。四类结论：
 *   - `锚失效`（FAIL）：文件不存在，或行号越界 —— 注释指到了不存在的地方（本仓栽过多次的那种漂移）；
 *   - `码不存在`（FAIL）：该码在**整张表锚到的所有文件**里都 grep 不到 —— 码改名/删了，注释彻底失效；
 *   - `锚处无码`（WARN）：锚的 ±3 行内没有该码，但码还在（锚多半指着谓词/上限说明，不是 return 那行）。
 *     附「最近一次出现」，人是照着它决定要不要改注释的，机器不替你判这是错；
 *   - `无锚`（WARN）：该行一个 `path:line` 注释都没有 —— 没有可体检的现场。
 *
 * 多锚行（如 `:891 / :900`）只要求「有一个锚命中」：同一行的不同锚常为不同事实取的，
 * 要求每个锚都出现 `code` 会把 `:900`（判 `spawnBlocked`，本就不含码）误报。
 *
 * @param {object} [opts]
 * @param {string} [opts.sourceText] 表源码，默认读 `<root>/lib/studio-state.js`
 * @param {string} [opts.root] 仓库根，默认本文件所在仓库
 * @param {Array} [opts.rows] 直接给解析结果（用例注入），给了就不解析 sourceText
 * @returns {Array<{code:string, rowLine:number, verdict:'ok'|'锚失效'|'码不存在'|'锚处无码'|'无锚', anchors:Array, detail:string}>}
 */
export function checkAnchors({ sourceText, root = REPO, rows } = {}) {
  const text = rows ? null : (sourceText ?? readFileSync(join(root, STATE_FILE), 'utf8'));
  const list = rows ?? parseAnchors(text);
  const cache = new Map();
  const fileLines = (file) => {
    if (!cache.has(file)) {
      const abs = join(root, file);
      cache.set(file, existsSync(abs) ? readFileSync(abs, 'utf8').split('\n') : null);
    }
    return cache.get(file);
  };
  const has = (lines, code) => lines.some((l) => l.includes(`'${code}'`) || l.includes(`"${code}"`));
  /** 码在文件里最近的一次出现（给 WARN 指路）。 */
  const nearest = (file, code, line) => {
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
  // 整张表锚到的文件全集：判「码还在不在」时不限本行的锚文件（有的行故意锚在谓词所在文件）。
  const allFiles = [...new Set(list.flatMap((r) => r.anchors.map((a) => a.file)))];

  return list.map((row) => {
    const base = { code: row.code, rowLine: row.rowLine, anchors: row.anchors };
    if (!row.anchors.length) return { ...base, verdict: '无锚', detail: '行上（含紧邻注释）没有 path:line 锚' };

    const broken = [];
    let hit = null;
    for (const a of row.anchors) {
      const lines = fileLines(a.file);
      if (!lines) { broken.push(`${a.file} 不存在`); continue; }
      if (a.line < 1 || a.line > lines.length) {
        broken.push(`${a.file}:${a.line} 越界（该文件 ${lines.length} 行）`);
        continue;
      }
      // 现场取值：锚指向的那一段（含 `:219-235` 这种范围）±3 行内出现该行的码字面量即算命中。
      const lo = Math.max(0, a.line - 4);
      const hi = Math.min(lines.length, a.end + 3);
      if (has(lines.slice(lo, hi), row.code)) hit = a;
    }
    // 有命中的锚，但同行的另一个锚越界 —— 也算锚失效（那条注释同样指不到现场）。
    if (broken.length) return { ...base, verdict: '锚失效', detail: broken.join('；') };
    if (hit) return { ...base, verdict: 'ok', detail: `命中 ${hit.file}:${hit.line}` };

    const here = row.anchors.map((a) => nearest(a.file, row.code, a.line)).filter(Boolean);
    if (here.length) {
      const n = here.sort((x, y) => x.distance - y.distance)[0];
      return { ...base, verdict: '锚处无码', detail: `最近 ${n.file}:${n.line}（距锚 ${n.distance} 行），本行锚都没指着 return 那行` };
    }
    const elsewhere = allFiles.map((f) => nearest(f, row.code, row.anchors[0].line)).filter(Boolean);
    if (elsewhere.length) {
      const n = elsewhere.sort((x, y) => x.distance - y.distance)[0];
      return { ...base, verdict: '锚处无码', detail: `锚文件里没有该码；码在 ${n.file}:${n.line}` };
    }
    return { ...base, verdict: '码不存在', detail: `整张表锚到的文件里都 grep 不到 '${row.code}'` };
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

/** 锚体检里算 FAIL 的两类（其余是「人看」的 WARN）。 */
const ANCHOR_FAIL = new Set(['锚失效', '码不存在']);

function renderAnchors(rows) {
  const bad = rows.filter((r) => ANCHOR_FAIL.has(r.verdict));
  const warn = rows.filter((r) => !ANCHOR_FAIL.has(r.verdict) && r.verdict !== 'ok');
  const lines = [
    `锚体检 ${rows.length} 行：命中 ${rows.length - bad.length - warn.length}，锚失效/码不存在 ${bad.length}，告警（锚处无码/无锚）${warn.length}。`,
  ];
  for (const [title, list] of [['锚失效/码不存在', bad], ['告警（锚处无码 / 无锚）', warn]]) {
    if (!list.length) continue;
    lines.push('', `**${title}**`, '', '| 行 | 码 | 判定 | 现场 |', '| --- | --- | --- | --- |');
    for (const r of list) lines.push(`| ${STATE_FILE}:${r.rowLine} | ${r.code} | ${r.verdict} | ${r.detail} |`);
  }
  return lines.join('\n');
}

/** 体检入口：跑完三块，返回结构化结果（脚本与用例共用）。 */
export async function audit({ root, cases, tableOf = deriveState, transitionOf = transitionTo, sourceText } = {}) {
  const write = diffWriteGuard({ transitionOf });
  const gate = await runAudit({ root, cases: cases ?? buildCases(root), tableOf });
  const anchors = checkAnchors({ sourceText });
  const writeBad = write.filter((r) => !r.agree);
  const gateBad = gate.filter((r) => !r.agree);
  const anchorBad = anchors.filter((r) => ANCHOR_FAIL.has(r.verdict));
  return {
    ok: writeBad.length === 0 && gateBad.length === 0 && anchorBad.length === 0,
    write: { total: write.length, mismatches: writeBad, rows: write },
    gate: { total: gate.length, mismatches: gateBad, rows: gate },
    anchors: {
      total: anchors.length,
      failures: anchorBad,
      warnings: anchors.filter((r) => !ANCHOR_FAIL.has(r.verdict) && r.verdict !== 'ok'),
      rows: anchors,
    },
  };
}

async function main() {
  const asJson = process.argv.includes('--json');
  const root = mkdtempSync(join(tmpdir(), 'cs-state-audit-'));
  try {
    const result = await audit({ root });
    if (asJson) {
      console.log(JSON.stringify({
        ok: result.ok,
        write: { total: result.write.total, mismatches: result.write.mismatches },
        gate: { total: result.gate.total, mismatches: result.gate.mismatches },
        anchors: { total: result.anchors.total, failures: result.anchors.failures, warnings: result.anchors.warnings },
      }, null, 2));
    } else {
      console.log('## 2. 写守卫差分（`transitionTo` vs 真 `applyIssuePatch`）\n');
      console.log(`枚举 ${result.write.total} 组（${STATUSES.length} 状态 × ${RECORD_VARIANTS.length} 行形态 × ${SWITCHES.length} 开关 × ${STATUSES.length + 1} 个 next）：不一致 ${result.write.mismatches.length}。`);
      for (const m of result.write.mismatches) console.log(`- 不一致：${m.label}（表 ${m.tableCode ?? '放行'} / 真 ${m.realCode ?? '放行'}）`);
      console.log('\n## 3. 合并闸差分（表 `blocker` vs 真 `mergeWorkspace` 的 `code`）\n');
      console.log(renderGate(result.gate.rows));
      console.log(`\n对账 ${result.gate.total} 条：一致 ${result.gate.total - result.gate.mismatches.length}，不一致 ${result.gate.mismatches.length}。`);
      console.log('\n## 4. 锚体检（`STATE_ROWS` 尾注 `path:line`）\n');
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
