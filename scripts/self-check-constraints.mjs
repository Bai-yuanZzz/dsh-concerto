#!/usr/bin/env node
// #81 判据自检（观测层，不是判据层）：钉住判据自己的四处边界。
//
//   1. 自指命中：判据源码里不许出现会被自己命中的 sink 模板（#77 踩过：注释里写了真实样例，
//      判据扫自己就 FAIL，靠人工发现）。做法：把 lib/**/*.js 全量当「新增行」跑一遍
//      shell-template-injection，命中集合必须等于 scripts/constraint-self-allow.json。
//      新增命中 → 失败；白名单条目不再命中 → 也失败（白名单会腐烂，得有人删）。
//   2. 条数漂移：全仓 .md 与 lib/tools*.js 里的「内置 N 条」必须等于 BUILTIN.length。
//   3. gate: safe 台账：把生产代码里的 `// gate: safe` 出口全量列出并计数，只统计不判定。
//   4. 文档行号基准（#235）：在临时仓里对 docs/*.md 真跑一次引擎子进程 —— 加一条判据必须
//      证明它真被引擎调用过；注册漏接线、run() 被 try 吞掉，都只有这里看得见。
//      用例覆盖：#237 之后的两种 banner 认法（声明行任意位置 / 文首 12 行裸句）、
//      正文深处的裸句不算、changelog.d 碎片豁免、banner sha 必须是 head 祖先。
//
// 白名单用「路径 + 该行原文」做身份，不用行号：行号会在任何人往上面插一行时全部失效，
// 那是噪音不是信号；原文变了才是真该重看一遍。line 字段只留给人看，不参与匹配。
//
// 退出码：1/2 任一失败 → 1；3 只打印。第 1 项**没有判定力**时 SKIP（显著标出 + 汇总行说明覆盖
// 缺口），按 exit 0 处理。没有判定力只有两种：git 没装（ENOENT），或本环境禁止捕获子进程输出
// （EPERM/EACCES 且 syscall 是 spawn* —— 判据引擎读不到 `git diff`；fs 的 EPERM 不算，
// 那是真故障，见 captureRefused）。**其余任何异常一律 FAIL**（打印堆栈 + exit 1）：
// 判据引擎崩了、白名单 JSON 坏了、checkDiff 改了签名、临时目录写不了，这些和「环境跑不了 git」
// 完全是两回事，混进 SKIP 通道就是无声失效（#83）。
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GIT_STDIO } from '../lib/concerto-constraints.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ALLOW_PATH = join(HERE, 'constraint-self-allow.json');
// #93：自查也必须走盘上的判据入口。本进程 import 的 concerto-constraints.js 是启动那一刻的旧模块
// （它能算 BUILTIN.length，但「跑判定」只能交给子进程，否则自查仍是旧代码测新代码）。
const CONSTRAINT_CLI = join(HERE, '..', 'lib', 'constraint-cli.mjs');

const INJECTION_ID = 'shell-template-injection';
const DOC_LINE_REF_ID = 'doc-line-ref-basis';
const DOC_LINE_REF_TARGETS_ID = 'doc-line-ref-targets';
// 「内置 N 条」与「内置默认判据集（v1，N 条）」两种写法都要认：附录 A 的标题用的是后者，
// 它停在 40 条而引擎已 41 条时旧正则扫不到 —— selfcheck 绿着、文档已经 stale（#403 审校实测）。
// 第二种只认「默认判据集」这个短语：模块头「内置判据（…，N 条）」说的是本模块 N 条，不是总数。
const COUNT_TEXT = /内置\s*(\d+)\s*条|内置默认判据集[^\n]{0,10}?(\d+)\s*条/g;
// 附录 A 是「当前状态」表：一条判据一行。条数写对了表里少一行，读者照样拿不到那条判据，
// 所以数据行数也要跟内置条数对齐（#403）。
const APPENDIX_HEAD = /^\*\*附录 A：内置默认判据集/m;
const APPENDIX_ROW = /^\|\s*`[a-z0-9][a-z0-9-]*`\s*\|/gm;
// 与 lib/concerto-constraints.js 的 GATE_SAFE 同形，但**锚在注释开头**：真豁免是一条只有
// `// gate: safe <理由>` 的注释；而「文档里提到这个语法」的句子（判据自己的 check/action
// 描述、本文件的说明）不算出口。判据那边不锚是因为它要认整行任意位置，这里统计的是「谁在用」。
const GATE_SAFE = /^\/\/\s*gate:\s*safe\s+(\S.*)$/;

// .released 是已发版的历史碎片（changelog.d/.released/）：那是「当时」的记录，
// 条数一变不该逼人去改历史碎片。
// 扫描排除项不跟产品名改名：旧状态目录在重启窗口迁移完之前仍需跳过。
export const SKIP_DIRS = new Set(['node_modules', '.git', '.coordinate', '.Concerto', 'dist', 'coverage', '.vite', '.released']);
// 台账只扫生产代码：test/ 里的 gate 是被测样例，不是真的豁免。
const LEDGER_DIRS = ['lib', 'scripts'];

/** 仓库内文件（相对路径，正斜杠），跳过依赖/构建/工作区目录。 */
function walk(dir = ROOT, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) walk(full, out);
    else out.push(relative(ROOT, full).replace(/\\/g, '/'));
  }
  return out;
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function keyOf(path, snippet) {
  return `${path}\u0000${snippet}`;
}

function loadAllow() {
  if (!existsSync(ALLOW_PATH)) return [];
  const raw = JSON.parse(readFileSync(ALLOW_PATH, 'utf8').replace(/^\uFEFF/, ''));
  return Array.isArray(raw) ? raw : (raw.entries ?? []);
}

/** lib/ 下所有 .js（含 adapters/ 等子目录）：只收集路径，不改白名单机制。 */
function libFiles() {
  const out = [];
  for (const path of walk(join(ROOT, 'lib'))) {
    // lib/web-dist/ 是打包产物（源码在 web/），扫它只会把 bundle 里的第三方正则算成自指命中。
    if (path.endsWith('.js') && !path.startsWith('lib/web-dist/')) out.push(path);
  }
  return out;
}

// 判据引擎要读 `git diff` 输出，所以执行必然用管道；探测必须与执行同一形态（#84）。
// 单一来源（#85）：与 lib/concerto-constraints.js 的 git() 共用同一个常量，不靠两处约定对齐。
const EXEC_STDIO = GIT_STDIO;

/**
 * 是不是「环境不许捕获子进程输出」。命中返回如实的理由，否则 null。
 * EPERM/EACCES 与「git 不可用」是两回事：git 可能装着，只是这个沙箱不让读它的输出。
 *
 * 必须**同时锚 syscall**（#84 审校·高）：EPERM 有两个来源 ——
 *   spawn*（`spawnSync git`）：环境禁捕获子进程输出，判据引擎读不到 git diff → SKIP 是如实结论；
 *   fs（`mkdtemp`/`mkdir`/`copyfile`）：临时目录不可写之类，是**真故障** → 必须走 error/FAIL。
 * 只认 code 会把后者降级成 SKIP，main() 就打「PASS（第 1 项未判定）」并 exit 0，闸假绿、
 * `npm test` 也变绿 —— 正是 #83 堵过的「无声失效」换了个形状回来。
 * syscall 缺失时一律不认（宁可响一声 FAIL，不静默放过）。
 */
function captureRefused(error) {
  const code = error?.code;
  if (code !== 'EPERM' && code !== 'EACCES') return null;
  if (!String(error?.syscall ?? '').startsWith('spawn')) return null;
  return `本环境禁止捕获子进程输出（${code}；git 本身可能可用，但判据引擎拿不到 git diff 输出）`;
}

/**
 * git 到底能不能跑。返回 null = 能判定；否则返回**如实的**不能判定原因（#84）。
 * exec 可注入，供用例模拟 EPERM / ENOENT。
 */
export function gitUsable(exec = execFileSync) {
  try {
    exec('git', ['--version'], { encoding: 'utf8', stdio: EXEC_STDIO });
    return null;
  } catch (error) {
    if (error?.code === 'ENOENT') return '未安装 git（PATH 里找不到 git 可执行文件）';
    const refused = captureRefused(error);
    if (refused) return refused;
    throw error; // 非环境类异常：自检自身出错，交给 failSelf，不混进 SKIP
  }
}

/**
 * `checkDiff` 返回 UNKNOWN 时重新取证：**别信它的 reason 字符串**（#85）。
 *
 * 洞的形状：`collectDiff` 把 git 失败压成 `msgOf(error)` 字符串返回，errno/syscall 在那一层
 * 已经丢了。于是调用方只看得见一句话，只能靠字符串黑名单猜「这是环境限制还是真故障」——
 * 猜错的方向是「找不到基线分支」被当成「本环境禁管道」，判据静默 SKIP 成 PASS。
 *
 * 修法是在这一层**自己跑一遍探针**，拿到真正的 error 对象再交给 captureRefused 分档：
 *   - 探针跑通 ⇒ UNKNOWN 与「读不到 git 输出」无关，是真故障（基线缺失 / 引擎改签名）；
 *   - 探针抛 spawn 层 EPERM/EACCES ⇒ 确实是环境限制，SKIP 如实；
 *   - 探针抛别的 ⇒ 真故障，交给 failSelf。
 *
 * 探针**必须与执行同形态**（同 EXEC_STDIO、同 `-C <dir>`、同一条 git diff）：口径不一致时
 * 探测通过、执行被拒，谎报只是换了个字段名（#84 的教训）。
 *
 * @returns {string|null} 命中环境限制返回理由；null = 不是环境限制
 */
export function diffRefused(dir, exec = execFileSync) {
  try {
    exec('git', ['-C', dir, 'diff', '--unified=0', '--no-color', 'HEAD'], { encoding: 'utf8', stdio: EXEC_STDIO });
    return null; // 探针跑通 ⇒ UNKNOWN 不是环境限制
  } catch (error) {
    return captureRefused(error); // null = 不是 spawn 层 ⇒ 真故障
  }
}

/**
 * 跑盘上的判据子进程（#93）：自查与合并闸共用同一个入口（lib/constraint-cli.mjs），
 * 否则「引擎改了没生效」这件事自查永远测不出来。
 * stdin 也必须走管道（子进程要读协议），所以 stdio 三路都是 pipe —— 与引擎内部读 git 的
 * 管道要求同构；exec 可注入，用例要模拟「探测通过、执行 EPERM」。
 */
function runConstraintCli(payload, exec = execFileSync) {
  const raw = exec(process.execPath, [CONSTRAINT_CLI], {
    encoding: 'utf8',
    input: JSON.stringify(payload),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(raw);
}

/** 盘上判据引擎的 BUILTIN 条数（子进程现读，不用本进程启动时缓存的旧模块）。 */
function builtinCount(exec = execFileSync) {
  const parsed = runConstraintCli({ mode: 'count' }, exec);
  if (!Number.isInteger(parsed?.builtinCount)) throw new Error('count 子进程输出缺 builtinCount');
  return parsed.builtinCount;
}

/**
 * 1. 自指命中：把 lib/**\/*.js 复制进一个临时 git 仓（未跟踪 = 全新增行），跑真实 checkDiff。
 * exec 可注入：用例要模拟「探测通过、执行 EPERM」。
 * @returns {{skipped:boolean, reason?:string, error?:Error, hits?:Array, newHits?:Array, stale?:Array}}
 */
export function scanSelfHits(allow, exec = execFileSync) {
  // 全部落在同一个 try 里（#84 审校·低）：gitUsable 抛错若在 try 外，会直接冒到 main()
  // 的未捕获路径，输出里没有「自检自身出错」这句统一文案 —— 与 failSelf 的承诺不符。
  let tmp = null;
  try {
    const files = libFiles();
    const why = gitUsable(exec);
    if (why) return { skipped: true, reason: why };
    tmp = mkdtempSync(join(tmpdir(), 'cs-selfcheck-'));
    const git = (...args) => exec('git', ['-C', tmp, ...args], { encoding: 'utf8', stdio: EXEC_STDIO });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'self-check@local');
    git('config', 'user.name', 'self-check');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    for (const path of files) {
      const dst = join(tmp, path);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(join(ROOT, path), dst);
    }

    const res = runConstraintCli({ dir: tmp, scope: ['lib'] }, exec);
    if (res.verdict === 'UNKNOWN') {
      // 不看 res.reason 的字符串（那一层已经把 errno/syscall 丢了），重新取证再分档（#85）。
      const refused = diffRefused(tmp, exec);
      if (refused) return { skipped: true, reason: `${refused}；引擎原话：${res.reason ?? 'git 判不了'}` };
      // 探针跑通 / 抛的不是 spawn 层错误 ⇒ 与环境无关，是真故障（基线分支缺失、引擎改签名）。
      const why = res.reason ?? 'git 判不了';
      const error = new Error(`checkDiff 返回 UNKNOWN，但 git diff 探针可正常执行 —— 不是环境限制：${why}`);
      error.code = 'EUNKNOWNNOTENV';
      return { skipped: false, error, hits: [], newHits: [], stale: [] };
    }

    const hits = res.hits
      .filter((h) => h.id === INJECTION_ID)
      .map((h) => ({ path: h.path, line: h.line, snippet: snippetAt(h.path, h.line), evidence: h.evidence }));
    const allowed = new Set(allow.map((a) => keyOf(a.path, a.snippet)));
    const hitKeys = new Set(hits.map((h) => keyOf(h.path, h.snippet)));
    return {
      skipped: false,
      hits,
      newHits: hits.filter((h) => !allowed.has(keyOf(h.path, h.snippet))),
      stale: allow.filter((a) => !hitKeys.has(keyOf(a.path, a.snippet))),
    };
  } catch (error) {
    // 第二道闸：探测通过、执行才被环境拒绝（spawn 层 EPERM），仍是「没有判定力」，与探测
    // 同一结论；不这样分档就会把环境限制报成引擎故障 —— 谎报只是换了字段名（#84 审校）。
    // fs 层 EPERM（mkdtemp/mkdir/copyfile）在这里**不会**被吃掉：captureRefused 锚了 syscall。
    const refused = captureRefused(error);
    if (refused) return { skipped: true, reason: refused };
    // 子进程非 0 退出（盘上的引擎自己崩了）时，真原因在 stderr 里，拼进 message 才定位得到。
    if (typeof error?.stderr === 'string' && error.stderr.trim()) {
      const detail = new Error(`${error.message}\n子进程 stderr：${error.stderr.trim().slice(0, 800)}`);
      detail.code = error.code;
      detail.syscall = error.syscall;
      return { skipped: false, error: detail, hits: [], newHits: [], stale: [] };
    }
    // 其余：白名单坏了、checkDiff 签名变了、引擎抛了、临时目录写不了 —— 自检自身出错，按 FAIL 处理。
    return { skipped: false, error, hits: [], newHits: [], stale: [] };
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

function snippetAt(path, line) {
  try {
    return (readFileSync(join(ROOT, path), 'utf8').split(/\r?\n/)[line - 1] ?? '').trim();
  } catch {
    return '';
  }
}

/** 2. 条数漂移：.md 与 lib/tools*.js 里的「内置 N 条」（历史性文档除外，见 HISTORICAL_COUNT_DOCS）。 */
function scanCountDrift(want) {
  const files = walk().filter((p) => p.endsWith('.md') || /^lib\/tools(-[\w-]+)?\.js$/.test(p.replace(/\\/g, '/')));
  const problems = [];
  for (const path of files) {
    let text;
    try { text = readFileSync(join(ROOT, path), 'utf8'); } catch { continue; }
    problems.push(...countDriftIn(path, text, want));
  }
  return problems;
}

// 历史性文档：记录的是「当时」的快照，不随引擎条数漂移。把它们强制改到当前值等于伪造历史 ——
// CHANGELOG 里当年发布的就是 13 条，implementation-plan 是立项时的计划，永远写 13 条才对。
// 判断标准不是文件名拍脑袋：描述**当前状态**的文档（README、附录 A、工具 description）要扫，
// 描述**当时事实**的快照（发布记录、旧计划）跳过。新增历史性文档时才往这里加，并在这说明它为什么是快照。
export const HISTORICAL_COUNT_DOCS = new Set(['CHANGELOG.md', 'docs/implementation-plan.md']);

/** 单文件条数漂移判定（纯函数，test 直接钉口径用）。 */
export function countDriftIn(path, text, want) {
  const p = String(path).replace(/\\/g, '/');
  if (HISTORICAL_COUNT_DOCS.has(p)) return [];
  const problems = [];
  COUNT_TEXT.lastIndex = 0;
  for (let m = COUNT_TEXT.exec(text); m; m = COUNT_TEXT.exec(text)) {
    const got = Number(m[1] ?? m[2]);
    if (got !== want) {
      problems.push({ path, line: lineOf(text, m.index), text: m[0], got, want });
    }
  }
  // #403：附录 A 的表格数据行数也要与内置条数对齐（只认标题起、下一个加粗小节止的那张表）。
  const head = APPENDIX_HEAD.exec(text);
  if (head) {
    const table = text.slice(head.index).split(/\n\n(?=\*\*)/)[0];
    const rows = [...table.matchAll(APPENDIX_ROW)].length;
    if (rows !== want) {
      problems.push({ path, line: lineOf(text, head.index), text: `附录 A 表格数据行 ${rows} 行`, got: rows, want });
    }
  }
  return problems;
}

/** 一行里第一个「真注释」`//` 的下标；落在字符串/模板字面量里的不算。没有就返回 -1。 */
function commentAt(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && line[i + 1] === '/') return i;
    if (c === "'" || c === '"' || c === '`') quote = c;
  }
  return -1;
}

/** 3. gate: safe 台账（只统计）。 */
function scanGateSafe() {
  const out = [];
  for (const dir of LEDGER_DIRS) {
    for (const path of walk(join(ROOT, dir))) {
      if (!/\.(?:js|mjs|cjs)$/.test(path)) continue;
      let text;
      try { text = readFileSync(join(ROOT, path), 'utf8'); } catch { continue; }
      text.split(/\r?\n/).forEach((line, i) => {
        // 只认真注释：判据自己的 check/action 描述里也写着 `// gate: safe <理由>`，
        // 那是文案不是豁免，混进台账会让「谁在用出口」这个数字直接失真。
        const at = commentAt(line);
        if (at < 0) return;
        const m = GATE_SAFE.exec(line.slice(at));
        if (!m) return;
        out.push({ path, line: i + 1, reason: m[1].replace(/[\s'"`,;)]+$/, '').trim() });
      });
    }
  }
  return out;
}

/**
 * 4. 文档行号基准（#235）：几种文档变体各真跑一次引擎子进程。
 * 加一条判据必须证明它真被引擎调用过 —— 注册漏接线、run() 被 try 吞掉，都只有这里看得见。
 * banner sha 用现算的 HEAD sha，不写死：写死的 sha 会随本仓历史立刻过期；
 * 「是 head 的祖先」这个口径下 HEAD 自身恒成立（`merge-base --is-ancestor X X` 退出 0）。
 * @returns {{skipped:boolean, reason?:string, error?:Error, cases?:Array<{name:string,want:number,got:number}>}}
 */
export function scanDocLineRefBasis(exec = execFileSync) {
  let tmp = null;
  try {
    const why = gitUsable(exec);
    if (why) return { skipped: true, reason: why };
    tmp = mkdtempSync(join(tmpdir(), 'cs-selfcheck-doc-'));
    const git = (...args) => exec('git', ['-C', tmp, ...args], { encoding: 'utf8', stdio: EXEC_STDIO });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'self-check@local');
    git('config', 'user.name', 'self-check');
    // 目标文件必须 commit 进 base：#242 的引用对象要在「banner 声明的那棵树」里读得到，
    // 只有工作区里有文件不够（banner 树 = base sha，读的是 `git show base:<path>`）。
    const target = join(tmp, 'lib', 'concerto-constraints.js');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, Array.from({ length: 20 }, (_, i) => `// 第 ${i + 1} 行`).join('\n') + '\n', 'utf8');
    git('add', 'lib/concerto-constraints.js');
    git('commit', '-q', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD').trim();
    const doc = join(tmp, 'docs', 'demo.md');
    mkdirSync(dirname(doc), { recursive: true });
    const refs = '见 `lib/concerto-constraints.js:12`。\n';
    const pushDown = (n) => Array.from({ length: n }, (_, i) => `第 ${i + 1} 段说明。`).join('\n');
    // 未跟踪文件在 checkDiff 里就是「本次新增」，不污染本仓工作区。
    const hitsOf = (id, text, path = doc) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, 'utf8');
      return runConstraintCli({ dir: tmp, scope: ['**'] }, exec).hits.filter((h) => h.id === id).length;
    };
    const run = (text, path = doc) => hitsOf(DOC_LINE_REF_ID, text, path);
    const runT = (text, path = doc) => hitsOf(DOC_LINE_REF_TARGETS_ID, text, path);
    return {
      skipped: false,
      cases: [
        { name: '没有 banner', want: 1, got: run(`# demo\n\n${refs}`) },
        {
          name: `banner 是 head 的祖先（引用块 + 反引号 + 加粗，${baseSha.slice(0, 7)}）`,
          want: 0,
          got: run(`> 行号按 **main \`${baseSha.slice(0, 7)}\`** 取\n\n${refs}`),
        },
        {
          name: '文首裸句「按 main <sha> 取」算声明',
          want: 0,
          got: run(`按 main \`${baseSha.slice(0, 7)}\` 取。\n\n${refs}`),
        },
        {
          name: '第 15 行的裸句不算声明（正文叙述）',
          want: 1,
          got: run(`${refs}\n${pushDown(12)}\n说明：这里按 main \`${baseSha.slice(0, 7)}\` 取过旧值。\n`),
        },
        { name: 'banner 指向未并入的提交（0000000）', want: 1, got: run(`> 按 main 0000000 取\n\n${refs}`) },
        {
          name: 'changelog.d 碎片整类豁免',
          want: 0,
          // 先让 docs/ 回到合规状态，否则上一条用例留下的 0000000 banner 会混进计数。
          got: (run(`> 行号按 main \`${baseSha.slice(0, 7)}\` 取\n\n${refs}`),
            run(`- 修好了\n\n${refs}`, join(tmp, 'changelog.d', '237.md'))),
        },
      ],
      // #242：引用指向的文件与行号，要在 banner 声明的那棵树里真的存在（tempfile 提交进 base，
      // 所以「树」上读得到、工作区里改动与树无关，两条路都能被这两种用例区分开）。
      targetCases: [
        {
          name: '引用在 banner 树里解析得到（第 12 行处在 20 行文件内）',
          want: 0,
          got: runT(`> 行号按 main \`${baseSha.slice(0, 7)}\` 取\n\n${refs}`),
        },
        {
          name: '行号越界（999 > 20 行）',
          want: 1,
          got: runT(`> 行号按 main \`${baseSha.slice(0, 7)}\` 取\n\n见 \`lib/concerto-constraints.js:999\`。\n`),
        },
        {
          name: '区间越界（3-999）',
          want: 1,
          got: runT(`> 行号按 main \`${baseSha.slice(0, 7)}\` 取\n\n见 \`lib/concerto-constraints.js:3-999\`。\n`),
        },
        {
          name: '引用的文件在那棵树里不存在（lib/nodir/nope.js:3）',
          want: 1,
          got: runT(`> 行号按 main \`${baseSha.slice(0, 7)}\` 取\n\n见 \`lib/nodir/nope.js:3\`。\n`),
        },
        {
          name: '「按本单提交 <sha> 取」的 banner 也当真树（目标能解析）',
          want: 0,
          got: runT(`> 行号按本单提交 \`${baseSha.slice(0, 7)}\` 取\n\n${refs}`),
        },
        {
          name: 'GitHub 形态 path#L99 同样反问行号（越界）',
          want: 1,
          got: runT(`> 行号按 main \`${baseSha.slice(0, 7)}\` 取\n\n见 \`lib/concerto-constraints.js#L99\`。\n`),
        },
        {
          name: 'URL 里的 #L999 不算本仓引用（前面紧挨 /）',
          want: 0,
          got: runT(`> 行号按 main \`${baseSha.slice(0, 7)}\` 取\n\n见 https://github.com/o/r/blob/main/lib/concerto-constraints.js#L999。\n`),
        },
        {
          name: '无 banner 时按 head 侧核对目标（越界仍判）',
          want: 1,
          got: runT(`# demo\n\n见 \`lib/concerto-constraints.js:999\`。\n`),
        },
        {
          name: 'changelog.d 碎片整类豁免（越界引用也不判）',
          want: 0,
          got: (runT(`> 行号按 main \`${baseSha.slice(0, 7)}\` 取\n\n${refs}`),
            runT(`- 修好了\n\n见 \`lib/concerto-constraints.js:9999\`。\n`, join(tmp, 'changelog.d', '237.md'))),
        },
      ],
    };
  } catch (error) {
    const refused = captureRefused(error);
    if (refused) return { skipped: true, reason: refused };
    if (typeof error?.stderr === 'string' && error.stderr.trim()) {
      const detail = new Error(`${error.message}\n子进程 stderr：${error.stderr.trim().slice(0, 800)}`);
      return { skipped: false, error: detail };
    }
    return { skipped: false, error };
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * 「自检自身出错」唯一通道（#84）：判据引擎崩了、白名单 JSON 坏了、checkDiff 改了签名 ——
 * 这些和「本机没有 git」是两回事，必须同一条文案 + 非 0 退出，混进 SKIP 就是无声失效。
 */
function failSelf(error, what) {
  console.error(`\n!! 自检自身出错（不是「判不了」，按 FAIL 处理）：${what}`);
  console.error(error?.stack ?? String(error));
  return `${what}：${error?.message ?? String(error)} —— 没有判定力，不能当通过`;
}

function main() {
  const problems = [];

  // 白名单先读一遍：它与 git 能不能用无关，不能只在第 1 项跑得动时才校验，
  // 否则「git 不可用 + 白名单坏」会静默 SKIP 成 exit 0。
  let allow = [];
  let allowErr = null;
  try { allow = loadAllow(); } catch (error) { allowErr = error; }
  if (allowErr) problems.push(failSelf(allowErr, '白名单 scripts/constraint-self-allow.json 读不了'));

  console.log('== 1. 自指命中（lib/**/*.js 全量当新增行跑 shell-template-injection）==');
  const self = allowErr ? { skipped: true, reason: '白名单读不了，无从判定' } : scanSelfHits(allow);
  if (self.error) {
    problems.push(failSelf(self.error, '第 1 项跑不动'));
  } else if (self.skipped) {
    console.log('');
    console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    console.log(`!! SKIP：第 1 项未判定（${self.reason}）`);
    console.log('!! 自指命中这项在本次运行里没有判定力，覆盖缺口见末尾汇总');
    console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
  } else {
    console.log(`实际命中 ${self.hits.length} 条，白名单 ${allow.length} 条`);
    for (const h of self.hits) console.log(`  ${h.path}:${h.line} — ${h.evidence}`);
    for (const h of self.newHits) {
      problems.push(`自指命中未登记：${h.path}:${h.line} — ${h.evidence}\n    行内容：${h.snippet}\n    → 改措辞躲开，或加进 scripts/constraint-self-allow.json（带理由）`);
    }
    for (const a of self.stale) {
      problems.push(`白名单失效：${a.path} 的这条已不再命中（${a.snippet}）\n    → 删掉这条，白名单会腐烂`);
    }
  }

  console.log('\n== 2. 条数漂移（全仓 .md + lib/tools.js 的「内置 N 条」）==');
  // 条数也从盘上现读：.md 是此刻的，判据条数也必须是此刻的，否则一次引擎合并就让第 2 项永久误报。
  let builtinLen = null;
  try { builtinLen = builtinCount(); } catch (error) { problems.push(failSelf(error, '盘上判据条数读不到')); }
  const drift = builtinLen == null ? [] : scanCountDrift(builtinLen);
  console.log(`BUILTIN.length = ${builtinLen ?? '？（子进程没跑通）'}；不一致 ${drift.length} 处`);
  for (const d of drift) {
    problems.push(`条数漂移：${d.path}:${d.line} 写「${d.text}」，应为 ${d.want}`);
  }

  console.log('\n== 3. gate: safe 台账（lib/ + scripts/，只统计）==');
  const gates = scanGateSafe();
  console.log(`共 ${gates.length} 处`);
  for (const g of gates) console.log(`  ${g.path}:${g.line} — ${g.reason || '（理由为空，判据不认它当出口）'}`);

  console.log('\n== 4. 文档行号基准（改动的 .md：banner sha 必须是 head 的祖先）==');
  const skipped = self.skipped ? [`第 1 项：${self.reason}`] : [];
  const docBasis = scanDocLineRefBasis();
  if (docBasis.error) {
    problems.push(failSelf(docBasis.error, '第 4 项跑不动'));
  } else if (docBasis.skipped) {
    console.log('');
    console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    console.log(`!! SKIP：第 4 项未判定（${docBasis.reason}）`);
    console.log('!! 文档行号基准这项在本次运行里没有判定力，覆盖缺口见末尾汇总');
    console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    skipped.push(`第 4 项：${docBasis.reason}`);
  } else {
    for (const c of docBasis.cases) {
      console.log(`  ${c.name}：命中 ${c.got} 条（应为 ${c.want}）`);
      if (c.got !== c.want) {
        problems.push(`第 4 项用例失效：${c.name} 命中 ${c.got} 条，应为 ${c.want} 条`
          + ' —— 判据没接上引擎，或 banner 声明/祖先判定被改坏了');
      }
    }
    for (const c of docBasis.targetCases) {
      console.log(`  [目标] ${c.name}：命中 ${c.got} 条（应为 ${c.want}）`);
      if (c.got !== c.want) {
        problems.push(`第 4 项用例失效（目标在不在那棵树里）：${c.name} 命中 ${c.got} 条，应为 ${c.want} 条`
          + ' —— 新判据没接上引擎，或「按 banner 的树读目标」被改坏了');
      }
    }
  }

  if (problems.length) {
    console.log(`\nFAIL（${problems.length} 条）`);
    for (const p of problems) console.log(`- ${p}`);
    return 1;
  }
  // 通过也要把覆盖缺口写在最后一行：SKIP 不是 PASS，别让「全绿」把未判定盖过去。
  if (skipped.length) {
    console.log(`\nPASS（注意：未判定 —— ${skipped.join('；')}）`);
    return 0;
  }
  console.log('\nPASS');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
