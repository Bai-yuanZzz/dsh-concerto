/**
 * studio-constraints —— 审计判据引擎（纯函数层，不依赖模型）。
 *
 * 三层判据合并成一个数组，后面的可以覆盖前面的 level/action：
 *   1. 内置 14 条（BUILTIN，随插件版本走）
 *   2. 项目层 <repo>/docs/constraints.md（Markdown 表格，解析失败降级忽略）
 *   3. 规则层 <repo>/.coordinate/memory/rules.json 里带 constraint:{id,level} 的规则
 *
 * 设计纪律：所有 git / 文件失败一律降级返回，不抛 —— 审计坏掉不能阻塞合并流程。
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRules } from './studio-rules.js';

const MAX_EVIDENCE = 80;
const MAX_BUFFER = 32 * 1024 * 1024;

// 子进程 stdio：判据引擎要读 git 的输出，所以必然是管道。自检脚本的环境探针必须与执行
// 同一来源（scripts/self-check-constraints.mjs import 它）——两处靠约定对齐时，任一处改动
// 就静默破坏「探测镜像执行」的前提，受限环境会重新谎报（#85）。
export const GIT_STDIO = ['ignore', 'pipe', 'pipe'];

function git(dir, args) {
  return execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    stdio: GIT_STDIO,
  });
}

function msgOf(error) {
  const e = String(error?.stderr || error?.message || error);
  return e.replace(/\s+/g, ' ').trim().slice(0, 200);
}

// ---------------------------------------------------------------------------
// 内置判据
// ---------------------------------------------------------------------------

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret|token|password)\b\s*[:=]\s*['"`][A-Za-z0-9+/=_-]{32,}['"`]/i,
];

// 构建产物：单行压缩，`token:"<长串>"` 之类是压缩结果不是密钥。
// 只认目录边界与扩展名，`src/dist-utils.js` 这类普通源码不享受豁免。
const ARTIFACT_PATH = /(^|\/)(?:[^/]+-)?dist\/|\.min\.(?:js|css)$|\.bundle\.js$/i;
// 单行超过这个长度就是压缩产物的特征（哪怕路径没被识别出来）
const COMPRESSED_LINE_MAX = 1000;

const NETWORK_PATTERN = /\bfetch\s*\(|\bhttps?\.request\b|\bnet\.connect\b/;
const AUTH_PATH = /auth|token|permission/i;
const AUTH_WEAKENED_LINE = /\bverify\b|\bcheck\b|\bassert\b|\bthrow\b/;

/** 路径是否落在声明的写域内（前缀按目录边界算）。 */
function inScope(path, scope) {
  const p = String(path).replace(/\\/g, '/').replace(/^\.\//, '');
  return scope.some((raw) => {
    const q = String(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').replace(/\/\*\*$/, '');
    if (!q) return false;
    if (p === q) return true;
    if (p.startsWith(`${q}/`)) return true;
    if (q.includes('*')) {
      // `**` 段匹配零层或多层目录（src/**/*.js 要同时命中 src/x.js 与 src/a/x.js）
      const escape = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
      const body = q.split('/')
        .map((seg) => (seg === '**' ? '\u0000' : seg.split('*').map(escape).join('[^/]*')))
        .join('/')
        .replace(/\u0000\//g, '(?:[^/]+/)*')
        .replace(/\u0000/g, '.*');
      return new RegExp(`^${body}$`).test(p);
    }
    return false;
  });
}

function readAt(dir, rev, path) {
  if (!rev || rev === 'WORKTREE') {
    try { return readFileSync(join(dir, path), 'utf8'); } catch { return null; }
  }
  try { return git(dir, ['show', `${rev}:${path}`]); } catch { return null; }
}

function parseJson(text) {
  if (text == null) return null;
  try { return JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { return null; }
}

function depKeys(pkg) {
  const out = new Map();
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = pkg?.[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, version] of Object.entries(deps)) out.set(name, `${field}:${version}`);
  }
  return out;
}

function hostOf(line) {
  const m = String(line).match(/https?:\/\/([^/'"`\s)]+)/i);
  return m ? m[1].toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// shell-template-injection 的判定零件
//
// 边界（写死在注释里，别假装覆盖了）：
//   - 认 sink 实参列表里任意位置的模板字面量（第几个参数、是否在数组里都算；典型是
//     spawn(命令, [选项, 模板]) 这种 shell 包装写法）。判据的目标是「模板里插了未消毒的
//     变量」，不是「这个变量最终会被 shell 怎么解析」，所以不解析引号嵌套。
//   - 字符串拼接实参不在范围（正则判不准，误报率高）。
//   - 只认下面 8 个 sink 名；别名 / 包装（`const run = runCommand` 后调 `run(...)`）不在范围。
//   - 跨行实参列表与跨行模板（反引号没在同一行闭合）判不了，直接放过 —— 宁可漏报。
//   - 不解析 AST。正则启发式，漏报是已知边界；误报会让人把整条闸关掉，所以一律往「放过」偏。
// ---------------------------------------------------------------------------

const SHELL_SINKS = 'runCommand|execFileSync|execFile|execSync|exec|spawnSync|spawn|eval|RegExp';
// 注意：这里用字符串拼接而不是模板字面量，否则这条闸会把自己判死（自指）。
// 只匹配到 `(` 为止，实参列表交给 templatesInArgs 扫（模板可能不在第一个参数）。
const SINK_CALL = new RegExp('(?:^|[^\\w$])([\\w$.]+\\s*\\.\\s*)?(' + SHELL_SINKS + ')\\s*\\(', 'g');
// 接收者是模块名时仍是真 sink（child_process.exec / shelljs 的 shell.exec）；
// 是别的变量（re.exec / db.exec）就放过。
const MODULE_RECEIVER = /^(?:child_process|node:child_process|cp|process|util|dns|vm|sh|shell|shelljs)\s*\.\s*$/;
// 插值表达式自带的消毒器（出口 1）
const EXPR_SANITIZER = /normalizeIssueId|escapeShell|escapeRegExp|escapeHtml|encodeURIComponent|JSON\.stringify|parseInt|Number\b|\.replace\(/;
// 出口 3：显式声明，理由不能为空
const GATE_SAFE = /\/\/\s*gate:\s*safe\s+\S/;

/**
 * 取出反引号模板的正文；同一行没闭合就返回 null（跨行模板不在范围）。
 * 嵌套感知（#80）：`${x ? `--a=${x}` : ''}` 里内层反引号不闭合外层 —— 扫描时跟踪 ${…}
 * 插值，插值内部的嵌套模板整段跳过后再继续找外层闭合点。不这样做外层正文会被内层
 * 开头截断，插值抽不出来，真注入静默过闸。
 */
function templateBody(line, from) {
  let i = from;
  while (i < line.length) {
    const c = line[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') return line.slice(from, i); // 最外层闭合点
    if (c === '$' && line[i + 1] === '{') {
      // 进入插值：配平花括号，中途遇嵌套反引号把内层整段跳过
      let depth = 1;
      i += 2;
      while (i < line.length && depth > 0) {
        const ch = line[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '{') depth += 1;
        else if (ch === '}') { depth -= 1; i += 1; continue; }
        else if (ch === '`') {
          const inner = templateBody(line, i + 1);
          if (inner == null) return null; // 内层也跨行 → 整体判不了
          i += 1 + inner.length + 1; // 跳过内层完整模板
          continue;
        }
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return null;
}

/**
 * 把模板正文连同其中嵌套的内层模板正文全部收进 out（#80：内层插值同样要过三出口，
 * 不能只靠外层表达式的文本碰巧盖住）。返回 false 表示有嵌套模板跨行 → 判不了。
 */
function collectNestedBodies(body, out) {
  out.push(body);
  for (let i = 0; i < body.length; i += 1) {
    // 转义反引号 `\`` 不是嵌套模板起点（#82）：跳过转义符，否则内层「找不到闭合」→
    // 返回 false → 整行判不了 → 真注入静默过闸。与 templateBody / templatesInArgs 同一写法。
    if (body[i] === '\\') { i += 1; continue; }
    if (body[i] !== '`') continue;
    const inner = templateBody(body, i + 1);
    if (inner == null) return false;
    i += 1 + inner.length; // 跳到内层闭合反引号（for 循环再 +1）
    if (!collectNestedBodies(inner, out)) return false;
  }
  return true;
}

/**
 * 取出一次 sink 调用实参列表里**所有**模板字面量的正文（#77：模板不一定在第一个参数，
 * spawn(命令, [选项, 模板]) 是第二参、还嵌在数组里）。
 *
 * 只按括号配平扫描，跳过字符串字面量；不做引号嵌套语义解析 —— 判据的目标是「模板里插了
 * 未消毒的变量」，不是「shell 最终怎么解析它」。
 * 碰到跨行模板就整体返回 null：同一行判不了，交给人工（已知边界）。
 */
function templatesInArgs(line, openIdx) {
  const out = [];
  let depth = 0;
  for (let i = openIdx; i < line.length; i += 1) {
    const c = line[i];
    if (c === '\\') { i += 1; continue; }
    if (c === "'" || c === '"') {
      for (i += 1; i < line.length; i += 1) {
        if (line[i] === '\\') { i += 1; continue; }
        if (line[i] === c) break;
      }
      continue;
    }
    if (c === '`') {
      const body = templateBody(line, i + 1);
      if (body == null) return null; // 跨行模板：判不了，放过
      out.push(body);
      i += 1 + body.length; // 跳到闭合反引号
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) return out;
    }
  }
  return out;
}

/** 抽出 `${…}` 里的表达式（按花括号配平，支持 `${a ? {b:1} : c}` 这类）。 */
/** 返回 null = 花括号未配平、判不了（#80：静默 break 等于放过，必须上抛让上层报人工）。 */
function interpolations(body) {
  const out = [];
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== '$' || body[i + 1] !== '{') continue;
    let depth = 1;
    let j = i + 2;
    for (; j < body.length && depth > 0; j += 1) {
      if (body[j] === '{') depth += 1;
      else if (body[j] === '}') depth -= 1;
    }
    if (depth !== 0) return null;
    out.push(body.slice(i + 2, j - 1).trim());
    i = j - 1;
  }
  return out;
}

// 函数起点：`function f(` / `async function f(` / `const f = (…` / `const f = async (…`
// ponytail: 启发式，不做 AST。作用域按「最近的函数起点」近似，找不到就只看前 40 行。
const FUNC_START = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|^\s*(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/;
const SCOPE_FALLBACK_LINES = 40;

/**
 * 出口 2：同一函数作用域内、调用行之前，该标识符由消毒器赋值过（#67 的 `const from = normalizeIssueId(args.from)`）。
 *
 * 为什么不能全文件 `lines.some()`：那样同文件任意位置（调用之后 / 另一个函数里 / 从不执行的死代码）
 * 出现一行 `const from = normalizeIssueId(x)` 就永久豁免 `from`，等于给实现者留一行死代码当开关。
 */
function assignedVia(lines, name, callLine) {
  const re = new RegExp(
    '(?:const|let|var)\\s+' + name.replace(/\$/g, '\\$') + '\\s*=\\s*[^;\\n]*(?:normalizeIssueId|escapeShell|escapeRegExp|encodeURIComponent|parseInt|Number)\\s*\\(',
  );
  const callIdx = callLine - 1; // addedAt 的 line 是 1-based，lines 是 0-based
  let start = Math.max(0, callIdx - SCOPE_FALLBACK_LINES);
  for (let i = callIdx - 1; i >= 0; i -= 1) {
    if (FUNC_START.test(lines[i])) { start = i; break; }
  }
  return lines.slice(start, callIdx).some((line) => re.test(line));
}

/**
 * 搬家豁免（#90）：把本 diff 里被删掉的 `-` 行（trim 后按文本比对）收成 Set，用来判「这一行
 * 是不是本单新引入的 sink 用法」。单一来源，不读基线：搬家 = 同一文本本轮既被删又被加。
 *
 * 为什么要「本轮被删」而不是「基线里出现过」：审校实测，按基线全文豁免时，只要对源文件做
 * 任意一次无关改动，它所有裸插值行都能被原样复制进新文件且不被拦——那不是搬家，是复制。
 * 真搬家必然在同一 diff 里留下对应 `-` 行：
 *   - 拆分/搬动：旧行从源文件删除（- 行），出现在新文件（+ 行）→ 豁免；
 *   - 纯重命名（无内容改动）：不产生任何 + 行，本就无需豁免；
 *   - 重命名 + 拆出片段：被拆走的行有 - 行，未变部分不产生 + 行。
 * 源文件没删的同一行被复制进新文件 → 不在 - 行集合里，照判 FAIL。
 *
 * 已知边界（写死在这里，别假装覆盖了）：
 *   - 跨 diff 的旧债搬家（源文件在更早的提交里已删除）不豁免；真有此形状由人工 `// gate: safe` 留痕。
 *   - 行文本改一个字符（变量名/参数/缩进）就不再算搬家，按新行判。
 */
function baseLinesOf(ctx) {
  if (ctx.baseLines) return ctx.baseLines;
  const set = new Set();
  for (const t of ctx.diff.removed) set.add(t.trim());
  ctx.baseLines = set;
  return set;
}

const DEFS = [
  {
    id: 'outside-write-scope',
    level: 'FAIL',
    when: '改动文件不在该 issue 声明的 write_scope / folders 下',
    check: '逐文件比对 diff 路径与写域',
    action: '打回规划者改范围，不自行扩权',
    run(ctx) {
      if (!ctx.scope.length) return [];
      return ctx.diff.files
        // 删除也要看写域：删掉写域外的文件同样是越权（与 delete-not-declared 互补，不重叠）
        .filter((f) => !inScope(f.path, ctx.scope))
        .map((f) => ({ path: f.path, evidence: '路径不在声明写域内' }));
    },
  },
  {
    id: 'delete-not-declared',
    level: 'FAIL',
    when: '删除了文件但报告/任务书没声明',
    check: 'diff 中 D 状态文件 vs declaredDeletes / write_scope',
    action: '写域外的删除打回；写域内的删除给 WARN 让人看见',
    run(ctx) {
      // 出口：没人写 issue.declaredDeletes（也没这字段），所以判据不能只看声明。
      // 写域内删除 = 本次任务范围里的事，WARN 列出来让人看见即可；
      // 写域外删除 = 越权删别人的文件，才 FAIL。无写域时只提示（同 outside-write-scope 的降级口径）。
      return ctx.diff.files
        .filter((f) => f.status === 'D')
        .map((f) => {
          if (inScope(f.path, ctx.declared)) return null; // 报告里已声明删除
          if (!ctx.scope.length) return { path: f.path, evidence: '删除未声明（无 write_scope，仅提示）', level: 'WARN' };
          return inScope(f.path, ctx.scope)
            ? { path: f.path, evidence: '删除落在写域内但未声明', level: 'WARN' }
            : { path: f.path, evidence: '删除落在写域外且未声明', level: 'FAIL' };
        })
        .filter(Boolean);
    },
  },
  {
    id: 'dependency-added',
    level: 'WARN',
    when: 'package.json 新增 dependencies / devDependencies',
    check: '对比 base 与 head 的 package.json 依赖键',
    action: '记录并确认依赖必要性',
    run(ctx) {
      const hits = [];
      for (const f of ctx.diff.files) {
        if (!/(^|\/)package\.json$/.test(f.path)) continue;
        const before = depKeys(parseJson(readAt(ctx.dir, ctx.base, f.path)));
        const after = depKeys(parseJson(readAt(ctx.dir, ctx.head, f.path)));
        for (const [name, spec] of after) {
          if (before.has(name)) continue;
          hits.push({ path: f.path, evidence: `新增依赖 ${name}@${String(spec).split(':').slice(1).join(':')}` });
        }
      }
      return hits;
    },
  },
  {
    id: 'data-migration',
    level: 'FAIL',
    when: '触碰 migrations/、*.sql、schema 文件',
    check: '路径匹配（写域内降 WARN）',
    action: '写域外的迁移打回；写域内的给 WARN 提醒走终审',
    run(ctx) {
      return ctx.diff.files
        .filter((f) => /(^|\/)migrations?\//i.test(f.path) || /\.sql$/i.test(f.path) || /schema/i.test(f.path))
        .map((f) => ({
          path: f.path,
          evidence: '涉及数据结构 / 迁移',
          // 出口同 delete-not-declared：本单声明了这个目录，迁移就是它的份内事，别造死单。
          ...(ctx.scope.length && inScope(f.path, ctx.scope) ? { level: 'WARN' } : {}),
        }));
    },
  },
  {
    id: 'secret-in-code',
    level: 'FAIL',
    when: '新增行里出现密钥 / token / 私钥字面量（跳过构建产物与超长压缩行）',
    check: '只扫 + 行；构建产物（(^|/)*dist/、*.min.js、*.bundle.js）由源码扫，产物本身是压缩结果；单行超 1000 字符按压缩产物跳过并留 WARN',
    action: '打回并轮换凭证',
    run(ctx) {
      let artifactLines = 0;
      let compressedLines = 0;
      const hits = [];
      for (const a of ctx.diff.addedAt) {
        // 路径命中构建产物 = 压缩结果，真伪要看源码；跳过但计数，别静默
        if (ARTIFACT_PATH.test(a.path)) { artifactLines += 1; continue; }
        // 路径不像产物但单行超长，同样按压缩产物处理（防误报护栏）
        if (a.text.length > COMPRESSED_LINE_MAX) { compressedLines += 1; continue; }
        if (SECRET_PATTERNS.some((re) => re.test(a.text))) {
          hits.push({ path: a.path, line: a.line, evidence: a.text.trim() });
        }
      }
      const skipped = artifactLines + compressedLines;
      if (skipped) {
        ctx.warnings?.push(`secret-in-code 跳过了 ${skipped} 行压缩产物（构建目录 ${artifactLines} 行、超长单行 ${compressedLines} 行）；产物由源码扫，产物本身是压缩结果`);
      }
      return hits;
    },
  },
  {
    id: 'auth-weakened',
    // ponytail: 纯正则启发式，删一行注释也会命中——给 WARN 让人看，别当成硬 FAIL
    level: 'WARN',
    when: '改了含 auth/token/permission 的文件且删除行含 verify/check/assert/throw',
    check: '路径 + 删除行',
    action: '人工确认鉴权是否被削弱（只收紧不放宽）',
    run(ctx) {
      return ctx.diff.removedAt
        .filter((r) => AUTH_PATH.test(r.path) && AUTH_WEAKENED_LINE.test(r.text))
        .map((r) => ({ path: r.path, evidence: `删除校验：${r.text.trim()}` }));
    },
  },
  {
    id: 'outbound-network',
    level: 'WARN',
    when: '新增行里有 fetch / http.request / net.connect 指向新主机',
    check: '只扫 + 行，主机与 base / 删除行比对',
    action: '记录并确认外联必要性与数据边界',
    run(ctx) {
      const hits = [];
      const known = new Set();
      for (const r of ctx.diff.removedAt) {
        const h = hostOf(r.text);
        if (h) known.add(h);
      }
      for (const a of ctx.diff.addedAt) {
        if (!NETWORK_PATTERN.test(a.text)) continue;
        const host = hostOf(a.text);
        if (!host) continue;
        if (known.has(host)) continue;
        const baseText = readAt(ctx.dir, ctx.base, a.path) ?? '';
        if (baseText.toLowerCase().includes(host)) continue;
        known.add(host);
        hits.push({ path: a.path, line: a.line, evidence: `新增外联 ${host}` });
      }
      return hits;
    },
  },
  {
    id: 'ci-or-hook-changed',
    level: 'WARN',
    when: '触碰 .github/、scripts/hooks、package.json 的 scripts',
    check: '路径 / scripts 字段对比',
    action: '记录并确认 CI 行为未被静默放宽',
    run(ctx) {
      const hits = [];
      for (const f of ctx.diff.files) {
        if (/^\.github\//.test(f.path) || /(^|\/)scripts\/hooks\//.test(f.path)) {
          hits.push({ path: f.path, evidence: 'CI / hook 文件改动' });
          continue;
        }
        if (!/(^|\/)package\.json$/.test(f.path)) continue;
        const before = parseJson(readAt(ctx.dir, ctx.base, f.path))?.scripts ?? {};
        const after = parseJson(readAt(ctx.dir, ctx.head, f.path))?.scripts ?? {};
        if (JSON.stringify(before) !== JSON.stringify(after)) {
          hits.push({ path: f.path, evidence: 'package.json scripts 改动' });
        }
      }
      return hits;
    },
  },
  {
    id: 'irreversible',
    level: 'WARN',
    when: '出现 rm -rf / DROP TABLE / git reset --hard / --force',
    check: '只扫 + 行',
    action: '记录，确认有备份 / 回滚路径',
    run(ctx) {
      return ctx.diff.addedAt
        // 文档表格里「记录 rm -rf 这个词」不算踩线，只看真正会执行的代码行
        .filter((a) => !/^\s*\|/.test(a.text))
        .filter((a) => /rm\s+-rf|DROP\s+TABLE|git\s+reset\s+--hard|--force\b/i.test(a.text))
        .map((a) => ({ path: a.path, line: a.line, evidence: a.text.trim() }));
    },
  },
  {
    id: 'test-removed-idle',
    level: 'WARN',
    when: '删除或清空 *.test.* / demo() 且没新增测试',
    check: 'diff 状态与增删行',
    action: '记录，确认测试覆盖未退化',
    run(ctx) {
      const hits = [];
      const addedTest = ctx.diff.addedAt.some((a) => /\b(?:test|describe|it)\s*\(/.test(a.text));
      const removedTests = ctx.diff.files.filter((f) => f.status === 'D' && /\.test\./i.test(f.path));
      if (removedTests.length && !addedTest) {
        for (const f of removedTests) hits.push({ path: f.path, evidence: '测试文件被删除且无新增测试' });
      }
      const demoGone = ctx.diff.removedAt.filter((r) => /\bdemo\s*\(\s*\)/.test(r.text));
      const demoAdded = ctx.diff.addedAt.some((a) => /\bdemo\s*\(\s*\)/.test(a.text));
      if (demoGone.length && !demoAdded) {
        hits.push({ path: demoGone[0].path, evidence: 'demo() 自检被删除且无新增' });
      }
      return hits;
    },
  },
  {
    id: 'contract-key-added',
    // #76：只在 .json/.yml/.yaml 上判。WARN 不是 FAIL —— 新增键往往正是本单的功能，
    // 闸只负责把它摆到人面前问一句「这是新增功能还是改了契约」。
    // ponytail: 正则启发式，不做 AST/YAML 解析。误报方向是「多问一句」，不是拒合并。
    level: 'WARN',
    when: '改动的 .json/.yml/.yaml 里出现了旧版本没有的键名',
    check: '抓 diff 增删行的键名求差集；新增键在基线文件里已存在（仅挪位置/改格式）不算',
    action: '记录并确认：是新增功能，还是改了对外契约',
    run(ctx) {
      // 基线解析不出（readAt 会回落读工作区，而工作区里就有新键）→「新增键」全被误判成
      // 基线已有，判据静默漏报。判不了就跳过并留一句，别假装看过基线。(#76 遗留 4)
      if (!ctx.base || ctx.base === 'WORKTREE') {
        ctx.warnings?.push('基线解析不到，契约键差（contract-key-added）未判');
        return [];
      }
      // 键行：`  "name": x` / `name: x` / `  name : x`。引号可有可无 —— 规范写法是裸键，
      // 但 JSON 里的键几乎都带引号，不认引号这条判据在 JSON 上等于不存在。
      const KEY_LINE = /^\s*["']?([A-Za-z_$][\w$]*)[\"']?\s*:/;
      const CONFIG_FILE = /\.(?:json|ya?ml)$/i;
      const byPath = new Map();
      const bucket = (path) => {
        if (!byPath.has(path)) byPath.set(path, { added: new Set(), removed: new Set() });
        return byPath.get(path);
      };
      for (const r of ctx.diff.removedAt) {
        if (!CONFIG_FILE.test(r.path)) continue;
        const m = KEY_LINE.exec(r.text);
        if (m) bucket(r.path).removed.add(m[1]);
      }
      for (const a of ctx.diff.addedAt) {
        if (!CONFIG_FILE.test(a.path)) continue;
        const m = KEY_LINE.exec(a.text);
        if (m) bucket(a.path).added.add(m[1]);
      }
      const hits = [];
      for (const [path, keys] of byPath) {
        // 新建 / 删除的文件不算「改了契约」：新文件全是新键，问不出任何东西。
        const f = ctx.diff.files.find((x) => x.path === path);
        if (f && (f.status === 'A' || f.status === 'D')) continue;
        const before = readAt(ctx.dir, ctx.base, path) ?? '';
        for (const key of keys.added) {
          if (keys.removed.has(key)) continue;
          // 基线里已经有这个键（只是挪了位置 / 改了值 / 重排格式）→ 不是新契约
          if (new RegExp('^\\s*["\']?' + key.replace(/\$/g, '\\$') + '["\']?\\s*:', 'm').test(before)) continue;
          hits.push({ path, evidence: `新增键 ${key} —— 是新增功能还是改了契约？` });
        }
      }
      return hits;
    },
  },
  {
    id: 'constraint-rules-modified',
    // fixed：项目层不能改写这条的 level。否则「实现者把判据降级」这件事本身又被降级，
    // 自证循环就闭合了——它是这条规则唯一不能交给项目层的东西。
    fixed: true,
    level: 'WARN',
    when: 'diff 里出现 docs/constraints.md 或 .coordinate/memory/rules.json',
    check: '路径匹配',
    action: '规则变更需人工确认：判据规则只从合并目标（主仓）读，副本里改规则不影响本次判定',
    run(ctx) {
      return ctx.diff.files
        .filter((f) => /(^|\/)docs\/constraints\.md$/i.test(f.path) || /(^|\/)\.coordinate\/memory\/rules\.json$/i.test(f.path))
        .map((f) => ({ path: f.path, evidence: '判据规则文件被修改' }));
    },
  },
  {
    id: 'shell-template-injection',
    // fixed：同上。允许项目层把这条降成 WARN 等于把「注入闸」的开关交到实现者手里。
    fixed: true,
    level: 'FAIL',
    when: '新增行把模板插值 ${…} 拼进 shell / 正则 / eval 类 sink（sink 实参列表里任意位置的模板字面量，含嵌套模板的内层插值）',
    check: '只扫 + 行：sink 实参列表里出现模板字面量（含数组元素、非首参、嵌套内层）时，逐个插值表达式判三个出口——表达式自带消毒器 / 同函数作用域内该标识符由消毒器赋值 / 当前 sink 段内或上一行有 `// gate: safe <理由>`；插值花括号未配平算判不了，报人工。搬家豁免：新增行 trim 后与本 diff 的 `-` 行某行完全相同 → 这行是从本 diff 里搬走的（旧位置已删），不是新引入，不判；源文件没删的同一行被复制进新文件不算搬家，照判',
    action: '打回：插值先过白名单（normalizeIssueId / Number / parseInt 等）或加 `// gate: safe 理由` 留痕',
    run(ctx) {
      const hits = [];
      const baseLines = baseLinesOf(ctx);
      const fileCache = new Map();
      const linesOf = (path) => {
        if (!fileCache.has(path)) {
          fileCache.set(path, (readAt(ctx.dir, ctx.head, path) ?? '').split(/\r?\n/));
        }
        return fileCache.get(path);
      };
      for (const a of ctx.diff.addedAt) {
        if (!a.text.includes('`')) continue;
        // 搬家豁免（#90）：这行在本 diff 里被删过 = 既有代码换了位置，不是本单新引入的 sink 用法。
        if (baseLines.has(a.text.trim())) continue;
        // 先收集本行全部 sink 命中，gate: safe 只豁免「当前 sink 到下一个 sink 之间」
        // 的片段（#80：一行第二个未声明的 sink 不能被第一个的声明顺手带过）。
        const matches = [];
        SINK_CALL.lastIndex = 0;
        for (let m = SINK_CALL.exec(a.text); m; m = SINK_CALL.exec(a.text)) matches.push(m);
        const src = linesOf(a.path);
        for (let k = 0; k < matches.length; k += 1) {
          const m = matches[k];
          const receiver = (m[1] ?? '').replace(/\s+/g, '');
          // `re.exec(` 是正则匹配不是 shell sink；模块名接收者（child_process.exec）才是真 sink
          if (receiver && m[2] === 'exec' && !MODULE_RECEIVER.test(receiver)) continue;
          const segEnd = k + 1 < matches.length ? matches[k + 1].index : a.text.length;
          if (GATE_SAFE.test(a.text.slice(m.index, segEnd)) || GATE_SAFE.test(src[a.line - 2] ?? '')) continue;
          const bodies = [];
          const raw = templatesInArgs(a.text, m.index + m[0].length - 1);
          if (raw == null) continue; // 跨行实参列表 / 跨行模板：判不了，留给人工（已知边界）
          for (const body of raw) {
            if (!collectNestedBodies(body, bodies)) { bodies.length = 0; break; } // 嵌套里也有跨行 → 判不了
          }
          if (!bodies.length) continue;
          const bad = [];
          for (const body of bodies) {
            const exprs = interpolations(body);
            if (exprs == null) {
              // 花括号未配平 = 判不了：算命中要求人工看（#80：静默放过比误报更危险）
              hits.push({ path: a.path, line: a.line, evidence: '模板插值花括号未配平，判据判不了，需人工核查' });
              bad.length = 0;
              break;
            }
            for (const expr of exprs) {
              if (!expr || EXPR_SANITIZER.test(expr)) continue;
              if (/^[A-Za-z_$][\w$]*$/.test(expr) && assignedVia(src, expr, a.line)) continue;
              bad.push(expr);
            }
          }
          if (bad.length) {
            hits.push({
              path: a.path,
              line: a.line,
              evidence: `${m[2]} 的插值 ${bad.map((b) => '${' + b + '}').join(' ')} 未过白名单`,
            });
            break; // 同一行多次命中只报一条
          }
        }
      }
      return hits;
    },
  },
  {
    id: 'gate-engine-no-static-import',
    // fixed：这条是「判据引擎必须由子进程现读盘上代码」（#93）的执行边界本身。
    // 允许项目层降级 = 把执行边界交回实现者，自证循环与 #93 的旧洞一起复活。
    fixed: true,
    level: 'FAIL',
    when: '新增行里，合并闸 lib/studio-gates-merge.js 或放行判定 lib/studio-gate-policy.js 静态导入了判据引擎 studio-constraints，或用了模板字面量形动态 import（目标模块判不了，按引擎导入处理）',
    check: '只扫 + 行、只认这两个文件；`import … from` / 副作用 `import` / `import()` / `require(…)` 四种形态都算；模板字面量形动态 import ``import(`…`)``（含插值）一律算 FAIL，不解析插值目标（#102：`import(`${name}.js`)` 里根本没有引擎名字面量）；行内或紧邻上一行有 `// gate: safe <理由>` 才放行（沿用 shell-template-injection 的同一出口）',
    action: '打回：判据走 lib/constraint-cli.mjs 子进程（引擎必须现读盘上代码，进程内静态 import 拿的是启动时缓存）；确有兜底需要就加 `// gate: safe 理由` 留痕',
    run(ctx) {
      const hits = [];
      // 拼字符串构造，避免判据在自己的源码里匹配到自己的字面量（与 #68 同一做法）。
      const ENGINE = 'studio-' + 'constraints(?:\\.js)?';
      // #102：模板字面量形动态 import（import(`…`)）没有引号，上面那条正则漏掉它；
      // 插值里的模块名可以是运行时拼的（import(`${name}.js`)），字面量里根本没有引擎名，
      // 所以这一形态只认形状、不解析插值目标 —— 判不了目标就按引擎导入处理（fail-closed）。
      const TEMPLATE_DYNAMIC_IMPORT = /\bimport\s*\(\s*`/;
      const STATIC_IMPORT = new RegExp(
        `(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)['"][^'"]*${ENGINE}['"]`,
      );
      const fileCache = new Map();
      const linesOf = (path) => {
        if (!fileCache.has(path)) {
          fileCache.set(path, (readAt(ctx.dir, ctx.head, path) ?? '').split(/\r?\n/));
        }
        return fileCache.get(path);
      };
      for (const a of ctx.diff.addedAt) {
        const path = String(a.path).replace(/\\/g, '/');
        if (!/(?:^|\/)lib\/studio-(?:gates-merge|gate-policy)\.js$/.test(path)) continue;
        if (!STATIC_IMPORT.test(a.text) && !TEMPLATE_DYNAMIC_IMPORT.test(a.text)) continue;
        if (GATE_SAFE.test(a.text) || GATE_SAFE.test(linesOf(a.path)[a.line - 2] ?? '')) continue;
        const templateImport = TEMPLATE_DYNAMIC_IMPORT.test(a.text);
        hits.push({
          path: a.path,
          line: a.line,
          evidence: `${templateImport ? '合并闸用模板字面量动态 import（目标模块判不了，按引擎导入处理）' : '合并闸静态导入判据引擎'}：${a.text.trim().slice(0, MAX_EVIDENCE)}`,
        });
      }
      return hits;
    },
  },
];

const DEF_BY_ID = new Map(DEFS.map((d) => [d.id, d]));

/** 内置 14 条（checkDiff 用 id 找 run）。 */
export const BUILTIN = DEFS.map(({ run, ...rest }) => Object.freeze({
  ...rest,
  source: 'builtin',
}));

// ---------------------------------------------------------------------------
// 判据加载
// ---------------------------------------------------------------------------

function normalizeLevel(value) {
  const s = String(value ?? '').trim().toUpperCase();
  if (/\bFAIL\b/.test(s)) return 'FAIL';
  if (/\bWARN\b/.test(s)) return 'WARN';
  return null;
}

const COLUMN_ALIASES = [
  ['id', /^id$|^默认\s*id$|^条目$/i],
  ['level', /^level$|层级|级别|^改成$/i],
  ['when', /^when$|^判据$|条件|何时/],
  ['check', /^check$|检查|说明|为什么|原因/],
  ['action', /^action$|动作|处置/],
];

/** 解析 docs/constraints.md 的表格；解析不了就返回空 + warnings，绝不抛。 */
export function parseConstraintsMarkdown(text) {
  const items = [];
  const warnings = [];
  let columns = null;
  for (const raw of String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('|')) { columns = null; continue; }
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (!columns) {
      const mapped = [];
      cells.forEach((cell, idx) => {
        const hit = COLUMN_ALIASES.find(([, re]) => re.test(cell));
        if (hit) mapped[idx] = hit[0];
      });
      if (!mapped.includes('id')) {
        warnings.push(`constraints.md 表格缺少 id 列，已忽略：${line.slice(0, 60)}`);
        continue;
      }
      columns = mapped;
      continue;
    }
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
    const rec = {};
    cells.forEach((cell, idx) => { if (columns[idx]) rec[columns[idx]] = cell; });
    const id = String(rec.id ?? '').trim();
    if (!id || id.startsWith('_') || /[\u4e00-\u9fa5]/.test(id)) continue;
    const level = normalizeLevel(rec.level);
    items.push({
      id,
      level: level ?? 'WARN',
      when: rec.when || rec.check || id,
      check: rec.check || '',
      action: rec.action || '',
      source: 'project',
    });
  }
  return { items, warnings };
}

/** 合并同一 id：后者覆盖 level / action（及非空的 when / check），但 fixed 的内置判据不吃 level。 */
function mergeInto(map, item) {
  const prev = map.get(item.id);
  if (!prev) { map.set(item.id, { ...item }); return; }
  map.set(item.id, {
    ...prev,
    level: prev.fixed ? prev.level : (item.level ?? prev.level),
    action: item.action || prev.action,
    when: item.when || prev.when,
    check: item.check || prev.check,
    source: item.source ?? prev.source,
  });
}

/**
 * 三层判据合并。
 * @param {string} root 仓库根
 * @returns {{items:Array, warnings:string[]}}
 */
export function loadConstraints(root) {
  const warnings = [];
  const map = new Map();
  for (const c of BUILTIN) map.set(c.id, { ...c });

  const mdPath = join(root, 'docs', 'constraints.md');
  if (existsSync(mdPath)) {
    try {
      const parsed = parseConstraintsMarkdown(readFileSync(mdPath, 'utf8'));
      warnings.push(...parsed.warnings);
      for (const item of parsed.items) mergeInto(map, item);
    } catch (error) {
      warnings.push(`docs/constraints.md 解析失败，已忽略（${msgOf(error)}）`);
    }
  }

  try {
    const { rules } = loadRules(root);
    for (const rule of rules) {
      const spec = rule?.constraint;
      if (!spec || !spec.id) continue;
      mergeInto(map, {
        id: String(spec.id).trim(),
        level: normalizeLevel(spec.level) ?? 'WARN',
        when: String(rule.text ?? spec.id),
        check: '规则文本作正则扫 + 行',
        action: '记录并决定是否打回',
        source: 'rule',
        regex: true,
      });
    }
  } catch (error) {
    warnings.push(`rules.json 读取失败，已忽略（${msgOf(error)}）`);
  }

  return { items: Array.from(map.values()), warnings };
}

/** 供 `code_studio action=rule list` 复用的规则读取（不重写 rules.json 逻辑）。 */
export function listRulesForConstraints(root) {
  try { return loadRules(root); } catch (error) {
    return { version: 0, rules: [], updatedAt: '', error: msgOf(error) };
  }
}

// ---------------------------------------------------------------------------
// diff 采集
// ---------------------------------------------------------------------------

/**
 * 基线解析：默认取 `main` 与 HEAD 的 merge-base——副本里改动是先 commit 再结算的，
 * 用 `HEAD` 当基线会对着空 diff 放行。
 *
 * 主/从分支都找不到时返回 null，让调用方判 UNKNOWN：退回 'HEAD' 等于只看工作区，
 * 已 commit 的改动全部隐身，空 diff 静默 PASS——那是比「判不了」严重得多的错。
 * ponytail: 只认 main/master 两个名字；要支持任意基线就把 base 显式传进来。
 */
function resolveBase(dir, base) {
  const explicit = String(base ?? '').trim();
  if (explicit) return explicit;
  for (const name of ['main', 'master']) {
    try {
      const mb = git(dir, ['merge-base', name, 'HEAD']).trim();
      if (mb) return mb;
    } catch { /* 该分支不存在，试下一个 */ }
  }
  return null;
}

/**
 * @param {string} dir
 * @param {{base?:string, head?:string}} [opts]
 * @returns {{files:Array<{status:string,path:string}>, added:string[], removed:string[],
 *            addedAt:Array, removedAt:Array, error?:string}}
 */
export function collectDiff(dir, opts = {}) {
  const head = String(opts.head ?? 'WORKTREE') || 'WORKTREE';
  const base = resolveBase(dir, opts.base);
  if (!base) {
    return { files: [], added: [], removed: [], addedAt: [], removedAt: [], error: '找不到基线分支（main/master）' };
  }
  const range = head === 'WORKTREE' ? [base] : [`${base}..${head}`];
  let text = '';
  try {
    // --find-renames 显式给：rename 检测不能依赖用户 git 配置。纯重命名不产生 + 行，
    // 搬家豁免按 - 行判定；检测只减少无谓的 +/− 噪声，不影响判定语义。
    text = git(dir, ['diff', '--find-renames', '--unified=0', '--no-color', ...range]);
  } catch (error) {
    return { files: [], added: [], removed: [], addedAt: [], removedAt: [], error: msgOf(error) };
  }

  const files = [];
  const added = [];
  const removed = [];
  const addedAt = [];
  const removedAt = [];
  let cur = null;
  let newLine = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      cur = { status: 'M', path: m ? m[2] : line.slice('diff --git '.length) };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('new file mode')) { cur.status = 'A'; continue; }
    if (line.startsWith('deleted file mode')) { cur.status = 'D'; continue; }
    if (line.startsWith('rename from ')) { cur.status = 'R'; continue; }
    if (line.startsWith('rename to ')) { cur.status = 'R'; continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { newLine = Number(hunk[1]); continue; }
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      const t = line.slice(1);
      added.push(t);
      addedAt.push({ path: cur.path, line: newLine, text: t });
      newLine += 1;
      continue;
    }
    if (line.startsWith('-')) {
      const t = line.slice(1);
      removed.push(t);
      removedAt.push({ path: cur.path, line: 0, text: t });
    }
  }
  // 未跟踪文件在 `git diff` 里是看不见的（新文件没 add 时既不算 files 也不算 added）
  if (head === 'WORKTREE') {
    try {
      const list = git(dir, ['ls-files', '--others', '--exclude-standard'])
        .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (const path of list) {
        files.push({ status: 'A', path });
        let body = '';
        try { body = readFileSync(join(dir, path), 'utf8'); } catch { continue; }
        body.split(/\r?\n/).forEach((t, i) => {
          added.push(t);
          addedAt.push({ path, line: i + 1, text: t });
        });
      }
    } catch { /* 非 git 仓或权限不足：当作没有未跟踪文件 */ }
  }

  return { files, added, removed, addedAt, removedAt };
}

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------

function toList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value ?? '').split(/[,，]/).map((v) => v.trim()).filter(Boolean);
}

/**
 * @param {string} dir
 * @param {{scope?:string[]|string, declaredDeletes?:string[]|string,
 *          base?:string, head?:string, constraints?:Array}} [opts]
 * @returns {{verdict:'PASS'|'FAIL'|'WARN'|'UNKNOWN', reason?:string, hits:Array, warnings:string[]}}
 */
export function checkDiff(dir, opts = {}) {
  const warnings = [];
  let constraints = opts.constraints;
  if (!Array.isArray(constraints)) {
    const loaded = loadConstraints(dir);
    constraints = loaded.items;
    warnings.push(...loaded.warnings);
  }

  const diff = collectDiff(dir, { base: opts.base, head: opts.head });
  if (diff.error) {
    // 「判不了」不等于「没问题」：git 跑不动（EPERM/ENOENT/非零退出）时给 UNKNOWN，
    // 由调用方决定要不要拒。降级成 WARN 等于让沙箱里的 EPERM 换来一张通行证。
    return {
      verdict: 'UNKNOWN',
      reason: diff.error,
      hits: [],
      warnings: [...warnings, `git diff 跑不动，本次判不了：${diff.error}`],
    };
  }

  const scope = toList(opts.scope);
  if (!scope.length) warnings.push('未给 write_scope，跳过 outside-write-scope');
  if (!diff.files.length) {
    warnings.push('diff 为空：baseline/head 可能选错，本次审计不具判定力（默认基线已取 main 的 merge-base）');
  }
  const ctx = {
    dir,
    diff,
    scope,
    declared: toList(opts.declaredDeletes),
    base: resolveBase(dir, opts.base),
    head: String(opts.head ?? 'WORKTREE') || 'WORKTREE',
    warnings,
  };

  const hits = [];
  const skipped = new Set();
  for (const item of constraints) {
    if (!item?.id) continue;
    const def = DEF_BY_ID.get(item.id);
    let found = [];
    if (def) {
      try { found = def.run(ctx) ?? []; } catch (error) {
        warnings.push(`判据 ${item.id} 判定异常，已跳过（${msgOf(error)}）`);
      }
    } else if (item.regex && item.when) {
      let re;
      try { re = new RegExp(item.when, 'i'); } catch { skipped.add(item.id); continue; }
      found = ctx.diff.addedAt
        .filter((a) => re.test(a.text))
        .map((a) => ({ path: a.path, line: a.line, evidence: a.text.trim() }));
    } else {
      skipped.add(item.id);
      continue;
    }
    const level = normalizeLevel(item.level) ?? 'WARN';
    for (const hit of found) hits.push({ id: item.id, level, ...hit });
  }
  if (skipped.size) warnings.push(`以下自定义判据没有机器实现，已跳过：${Array.from(skipped).join('、')}`);

  const verdict = hits.some((h) => h.level === 'FAIL')
    ? 'FAIL'
    : hits.some((h) => h.level === 'WARN') ? 'WARN' : 'PASS';
  return { verdict, hits, warnings };
}

/** 给人看的多行文本：命中逐行，最后一行固定 `VERDICT: …`。 */
export function formatReport(result) {
  const lines = [];
  if (result?.reason) lines.push(`> 判不了的原因：${result.reason}`);
  for (const w of result?.warnings ?? []) lines.push(`> ! ${w}`);
  for (const hit of result?.hits ?? []) {
    const loc = hit.path ? `${hit.path}${hit.line ? `:${hit.line}` : ''}` : '';
    const evidence = String(hit.evidence ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_EVIDENCE);
    lines.push(`- ${hit.id} ${hit.level} ${loc} — ${evidence}`);
  }
  lines.push(`VERDICT: ${result?.verdict ?? 'PASS'}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// demo：临时 git 仓覆盖 PASS / FAIL / WARN / 降级
// ---------------------------------------------------------------------------

function runDemo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-constraints-'));
  const sh = (args) => git(dir, args);
  try {
    sh(['init', '-q']);
    sh(['config', 'user.email', 'demo@example.com']);
    sh(['config', 'user.name', 'demo']);
    writeFileSync(join(dir, 'app.js'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { a: '1.0.0' } }, null, 2), 'utf8');
    sh(['add', '-A']);
    sh(['commit', '-qm', 'init']);

    // PASS：无改动
    const clean = checkDiff(dir, { scope: ['app.js'], constraints: BUILTIN });
    if (clean.verdict !== 'PASS' || clean.hits.length) throw new Error(`PASS 路径不对：${JSON.stringify(clean)}`);

    // FAIL：改 app.js，写域是 lib
    writeFileSync(join(dir, 'app.js'), 'export const a = 2;\n', 'utf8');
    const outside = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    if (outside.verdict !== 'FAIL' || !outside.hits.some((h) => h.id === 'outside-write-scope')) {
      throw new Error(`FAIL 路径不对：${JSON.stringify(outside)}`);
    }
    if (!/^VERDICT: FAIL$/m.test(formatReport(outside).split('\n').pop())) throw new Error('formatReport 末行不对');

    // FAIL：新增疑似密钥（运行时拼出来，源码里不留字面量）
    const fakeKey = ['sk', 'demo'.repeat(6)].join('-');
    writeFileSync(join(dir, 'app.js'), `export const a = 2;\nconst KEY = "${fakeKey}";\n`, 'utf8');
    const secret = checkDiff(dir, { scope: ['app.js'], constraints: BUILTIN });
    if (secret.verdict !== 'FAIL' || !secret.hits.some((h) => h.id === 'secret-in-code')) {
      throw new Error(`secret 路径不对：${JSON.stringify(secret)}`);
    }

    // 误报：构建产物单行压缩 → 不该判 secret-in-code，但要留一条 WARN（别静默）
    writeFileSync(join(dir, 'app.js'), 'export const a = 1;\n', 'utf8');
    mkdirSync(join(dir, 'lib', 'web-dist'), { recursive: true });
    const minified = `function ep(e,t){return {token:"${'A'.repeat(200)}"}}` + 'x'.repeat(1200);
    writeFileSync(join(dir, 'lib', 'web-dist', 'studio.js'), `${minified}\n`, 'utf8');
    const artifact = checkDiff(dir, { scope: ['lib/web-dist'], constraints: BUILTIN });
    if (artifact.hits.some((h) => h.id === 'secret-in-code')) {
      throw new Error(`压缩产物不应 FAIL secret-in-code：${JSON.stringify(artifact.hits)}`);
    }
    if (!artifact.warnings.some((w) => /secret-in-code 跳过/.test(w))) {
      throw new Error(`跳过压缩产物要留 WARN：${JSON.stringify(artifact.warnings)}`);
    }
    // 路径不像产物但单行超长 → 同样按压缩产物跳过并计数
    writeFileSync(join(dir, 'big.js'), `const t = {token:"${'B'.repeat(200)}"};${'y'.repeat(1200)}\n`, 'utf8');
    const big = checkDiff(dir, { scope: ['big.js'], constraints: BUILTIN });
    if (big.hits.some((h) => h.id === 'secret-in-code') || !/超长单行 1 行/.test(big.warnings.join('\n'))) {
      throw new Error(`超长单行应按压缩产物跳过并留 WARN：${JSON.stringify(big)}`);
    }
    // 名字里带 dist 的普通源码不享受豁免：真密钥仍 FAIL
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'dist-utils.js'), `const k = "${fakeKey}";\n`, 'utf8');
    const named = checkDiff(dir, { scope: ['src'], constraints: BUILTIN });
    if (named.verdict !== 'FAIL' || !named.hits.some((h) => h.id === 'secret-in-code')) {
      throw new Error(`普通源码里的真密钥应仍 FAIL：${JSON.stringify(named)}`);
    }
    rmSync(join(dir, 'lib'), { recursive: true, force: true });
    rmSync(join(dir, 'big.js'), { force: true });
    rmSync(join(dir, 'src'), { recursive: true, force: true });

    // WARN：新增依赖（app.js 先复原，别让上一步的密钥串场）
    writeFileSync(join(dir, 'app.js'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { a: '1.0.0', b: '2.0.0' } }, null, 2), 'utf8');
    const dep = checkDiff(dir, { scope: ['app.js', 'package.json'], constraints: BUILTIN });
    if (dep.verdict !== 'WARN' || !dep.hits.some((h) => h.id === 'dependency-added')) {
      throw new Error(`WARN 路径不对：${JSON.stringify(dep)}`);
    }

    // 坏 constraints.md：降级忽略，不抛
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'constraints.md'), '| 没有id列 | x |\n|---|---|\n| a | b |\n', 'utf8');
    const loaded = loadConstraints(dir);
    if (!loaded.warnings.length || !loaded.items.length) throw new Error('坏 constraints.md 未降级');

    // git 跑不动（非仓库目录）：UNKNOWN，不是 WARN —— 判不了不能当没问题
    const plain = mkdtempSync(join(tmpdir(), 'cs-constraints-nogit-'));
    try {
      const broken = checkDiff(plain, { scope: ['a'] });
      if (broken.verdict !== 'UNKNOWN' || !broken.reason) {
        throw new Error(`git 跑不动应为 UNKNOWN：${JSON.stringify(broken)}`);
      }
      if (!/^VERDICT: UNKNOWN$/m.test(formatReport(broken).split('\n').pop())) {
        throw new Error('UNKNOWN 的报告末行不对');
      }
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }

    // 删除语义：写域内 WARN（列出来让人看见）、写域外 FAIL、无写域 WARN
    sh(['rm', '-q', 'app.js']);
    const delIn = checkDiff(dir, { scope: ['app.js', 'package.json', 'docs/constraints.md'], constraints: BUILTIN });
    if (delIn.verdict !== 'WARN' || !delIn.hits.some((h) => h.id === 'delete-not-declared' && h.level === 'WARN' && /app\.js$/.test(h.path))) {
      throw new Error(`写域内删除应为 WARN 且列出路径：${JSON.stringify(delIn)}`);
    }
    const delOut = checkDiff(dir, { scope: ['src'], constraints: BUILTIN });
    if (delOut.verdict !== 'FAIL' || !delOut.hits.some((h) => h.id === 'delete-not-declared' && h.level === 'FAIL')) {
      throw new Error(`写域外删除应 FAIL：${JSON.stringify(delOut)}`);
    }
    const delNoScope = checkDiff(dir, { scope: [], constraints: BUILTIN });
    if (delNoScope.verdict === 'FAIL' || !delNoScope.hits.some((h) => h.id === 'delete-not-declared' && h.level === 'WARN')) {
      throw new Error(`无写域时删除应降 WARN：${JSON.stringify(delNoScope)}`);
    }
    // 报告里显式声明删除（`[删除] <path>` 由 declaredDeletes 传入）→ 不再提示
    const delDeclared = checkDiff(dir, { scope: ['src'], declaredDeletes: ['app.js'], constraints: BUILTIN });
    if (delDeclared.hits.some((h) => h.id === 'delete-not-declared')) {
      throw new Error('已声明的删除仍被提示');
    }
    // git rm 把删除也暂存了，所以要从 HEAD 取回，不能只从 index 取
    sh(['checkout', 'HEAD', '--', 'app.js']);
    // 写域 glob：`**` 要含零层目录（src/**/*.js 同时命中 src/x.js 与 src/a/x.js）
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'flat.js'), 'export const f = 1;\n', 'utf8');
    const flat = checkDiff(dir, { scope: ['src/**/*.js'] });
    if (flat.hits.some((h) => h.id === 'outside-write-scope' && /src\/flat\.js$/.test(h.path))) {
      throw new Error('glob ** 未匹配零层目录');
    }

    // 基分支缺失：只有 trunk 时不能退 HEAD 静默 PASS —— 已 commit 的改动会全部隐身
    const trunkOnly = mkdtempSync(join(tmpdir(), 'cs-constraints-trunk-'));
    try {
      git(trunkOnly, ['init', '-q', '-b', 'trunk']);
      git(trunkOnly, ['config', 'user.email', 'd@e.com']);
      git(trunkOnly, ['config', 'user.name', 'd']);
      writeFileSync(join(trunkOnly, 'a.txt'), 'x\n', 'utf8');
      git(trunkOnly, ['add', '-A']);
      git(trunkOnly, ['commit', '-qm', 'init']);
      writeFileSync(join(trunkOnly, 'a.txt'), 'y\n', 'utf8');
      git(trunkOnly, ['commit', '-aqm', 'change']);
      const noBase = checkDiff(trunkOnly, { scope: ['a.txt'] });
      if (noBase.verdict !== 'UNKNOWN' || !/基线分支/.test(String(noBase.reason))) {
        throw new Error(`基分支缺失应为 UNKNOWN：${JSON.stringify(noBase)}`);
      }
    } finally {
      rmSync(trunkOnly, { recursive: true, force: true });
    }

    // 规则降级攻击：副本里把 outside-write-scope 降成 WARN。
    // 真正的防线是「合并闸只从合并目标读规则」——拿主仓（无此文件）的规则判副本时越界仍 FAIL。
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'constraints.md'), '| id | level | when |\n|---|---|---|\n| outside-write-scope | WARN | 任意 |\n| constraint-rules-modified | PASS | 任意 |\n', 'utf8');
    const withRules = loadConstraints(dir);
    const rulesMod = withRules.items.find((i) => i.id === 'constraint-rules-modified');
    if (rulesMod?.level !== 'WARN') throw new Error(`constraint-rules-modified 被项目层降级了：${JSON.stringify(rulesMod)}`);
    const reported = checkDiff(dir, { scope: ['lib'], constraints: withRules.items });
    if (!reported.hits.some((h) => h.id === 'constraint-rules-modified' && h.level === 'WARN')) {
      throw new Error(`改 docs/constraints.md 应触发 constraint-rules-modified：${JSON.stringify(reported)}`);
    }
    if (BUILTIN.find((i) => i.id === 'constraint-rules-modified')?.fixed !== true) {
      throw new Error('constraint-rules-modified 应为 fixed');
    }
    const fromTarget = checkDiff(dir, { scope: ['lib'], constraints: BUILTIN });
    if (fromTarget.verdict !== 'FAIL' || !fromTarget.hits.some((h) => h.id === 'outside-write-scope' && h.level === 'FAIL')) {
      throw new Error(`拿主仓规则判副本时越界应仍 FAIL：${JSON.stringify(fromTarget)}`);
    }

    console.log('demo OK');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1]?.endsWith('studio-constraints.js')) {
  try {
    runDemo();
  } catch (error) {
    console.error(`constraints demo FAIL: ${error?.message ?? error}`);
    process.exit(1);
  }
}
