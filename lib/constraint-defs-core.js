/**
 * constraint-defs-core —— 内置判据（文件型 / 依赖型 / 内容型，共 <!-- constraints:count:core -->14<!-- /constraints:count --> 条）。
 * #107 从 lib/concerto-constraints.js 原样搬出（纯搬家、零行为变化），doc 块随条目走。
 * 注入类与闸自守类判据见 constraint-defs-injection.js。
 */
import { inScope, depKeys, parseJson, readAt, hostOf, git, msgOf } from './constraint-util.js';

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
// #205：纯改写（如 async 化多包一层 await）在 diff 里同时产生一条 - 行与一条 + 行，
// 抹掉 await 与括号、压掉空白后同一行代码就重合了 —— 那行是改写不是删校验。
// 只抹这两样：抹多了（比如连标识符也归一化）等于把闸改废。`\bawait\b` 不吃 awaited。
const REWRITE_NOISE = /\bawait\b|[()[\]{}]/g;
const normalizeRewrite = (text) => text.replace(REWRITE_NOISE, '').replace(/\s+/g, '');

// #120 data-migration 判据只认语句内容。DDL 的标识符可以夹在动词短语中间
// （ALTER 与 ADD/COLUMN 之间还有表名），所以只匹配动词短语，不要求语句完整合法。
// 左边界要求语句从行首、引号、反引号、分号或括号开起：散文里提到这个词（本文件自己的
// `when` 文案就提到过）不算改表，真语句总在 SQL 串里或独占一行。注释里同样不写
// 带空格的完整语句 —— 那会让判据命中自己。
const DDL_AT = /(?:^|['"`;(])\s*(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)|ALTER\s+TABLE|DROP\s+TABLE|TRUNCATE\s+TABLE|(?:ADD|DROP|ALTER)\s+COLUMN)\b/i;
// 路径只作排除项：文档里的 DDL 示例、测试夹具不是真的改表（旧实现拿路径当命中依据，
// 纯 JS 模块名里带 schema 就误判 —— 见 #120）。
const NO_DDL_PATH = /\.md$|(^|\/)(?:test|tests)\//i;

// #403 路径比较未归一：同一目录在 Windows 上还有 8.3 短名（`RUNNER~1`）与长名两种写法，
// `\` 与 `/` 也随时会换。一侧是完整路径、另一侧是路径前缀或整串命令时，直接 includes/=== 会
// 恒假 —— #397 的 CI 就红在这里，而开发机上「两边碰巧都是长名」全绿。判据只认代码形状。
const PATH_CMP_FILE = /\.(?:js|mjs|cjs|ts|tsx|jsx)$/i;
// 路径取用：这些调用拿到的字符串还没经过任何归一，和另一侧的命令串/前缀不同源。
// 只认「取用调用在表达式最外层」：`canonicalKey(tmpdir())` / `readFileSync(path.join(...))` 的值已经过
// 一层别的函数（往往是本仓自己的归一），不能再当未归一用 —— #403 收窄时 memory-events / projects /
// memory-blocks 那几处实测误伤就是栽在这一条上。
const PATH_TAKE = /^(?:await\s+)?(?:path\s*\.\s*(?:join|resolve|toNamespacedPath)\s*\(|mkdtemp(?:Sync)?\s*\(|realpath(?:Sync)?\s*\(|(?:os\s*\.\s*)?tmpdir\s*\(|process\s*\.\s*cwd\s*\(|process\s*\.\s*env\s*\.\s*(?:TMP|TEMP|TMPDIR)\b)/i;
// 名字就能看出是路径的变量（夹具里 `line.includes(dir)` 的 dir 就是这种：它是 `<tmp>\...\issue-397z` 前缀）。
// 按 camelCase 与分隔符切词、整词比对：子串匹配会把 `redirects` / `dirty` 里的 dir 也算成路径名，
// 把与路径无关的包含判断判 FAIL（#403 审校实测）。
const PATHISH_WORD = /^(?:dir|path|tmp|cwd|worktree|tmpdir|dirname|basename)s?$/i;
const pathish = (side) => String(side)
  .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/)
  .some((word) => PATHISH_WORD.test(word));
// 归一：把两侧变成同一种表示，比较才有意义（path.relative(x, y) === '' 是正解之一）。
// 裸调用也要认 —— 大仓里 `import { resolve, basename } from 'node:path'` 很常见，那时归一函数没有 `path.`
// 前缀；`foo.resolve(` / `.normalize(` 靠 lookbehind 挡掉，`normalizeTags(` 这种名字对不上括号也不匹配。
const PATH_NORMALIZED = /(?<![.\w])(?:path\s*\.\s*)?(?:resolve|normalize|relative|basename|dirname|realpath|realpathSync)\s*\(|(?<![.\w])(?:realpath|realpathSync)\s*\.\s*native\s*\(|\btoPosix\b/i;
// 全局：同一行可能有好几处比较，全都要看过去（`a === b || a.startsWith(b)`）。
const CMP_METHOD = /([A-Za-z_$][\w$.]*)\s*\.\s*(includes|startsWith|endsWith|indexOf|lastIndexOf)\s*\(/g;
// 方法形态的参数按括号配平取（右侧不是字面量时可能是嵌套调用：includes(os.tmpdir())）。
// 字符串内容已被 codeOnly 抹成空格，所以括号不会从字符串里冒出来打乱配平。
function methodArgs(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '(') depth += 1;
    else if (code[i] === ')') {
      depth -= 1;
      if (depth === 0) return code.slice(open + 1, i);
    }
  }
  return code.slice(open + 1);
}
const CMP_EQUAL = /([A-Za-z_$][\w$.]*(?:\([^()]*\))?)\s*(===|!==)\s*([A-Za-z_$][\w$.]*(?:\([^()]*\))?|'[^']*'|"[^"]*"|`[^`]*`)/g;

// 抹掉字符串/模板字面量的内容与行注释（引号留下，好判「另一侧是字面量」），只留代码形状。
// 模板串里的 `${…}` 表达式原样留下：`line.includes(`${dir}`)` 才算得出 dir 是路径（#403 反证夹具）。
// 栈式扫描（#403 返工）：`${` 压一个代码帧，代码帧里照常剥字符串/注释，里面的嵌套模板串再入栈，
// 与它配对的 `}` 弹帧回到模板串 —— 单层计数会把 `${fn('a.includes(b)')}` 的参数串也当代码复制，
// 判据在自己的测试夹具上误报 FAIL。行注释标志挂在代码帧上、遇换行复位（多行文本不再整段抹空）。
// 已知上限：块注释与正则字面量不剥离 —— 别把 `.includes(` 原样写进正则字面量。
// 导出给 test/constraint-path-cmp.test.mjs 直测（单行入参在引擎里看不出「行注释按行复位」）。
export function codeOnly(text) {
  let out = '';
  // 每帧一层上下文：code（代码，depth 记花括号配平）/ mt（模板串，quote 恒为反引号）。
  const frames = [{ kind: 'code', depth: 0, quote: '', comment: false }];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const f = frames[frames.length - 1];
    if (f.quote) {
      if (ch === '\\') { out += '  '; i += 1; continue; }
      if (f.kind === 'mt' && ch === '$' && text[i + 1] === '{') {
        frames.push({ kind: 'code', depth: 0, quote: '', comment: false });
        out += '${';
        i += 1;
        continue;
      }
      if (ch === f.quote) {
        f.quote = '';
        out += ch;
        if (f.kind === 'mt') frames.pop();
        continue;
      }
      out += ' ';
      continue;
    }
    if (f.comment) {
      if (ch === '\n') { f.comment = false; out += '\n'; } else out += ' ';
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { f.comment = true; out += '  '; i += 1; continue; }
    if (ch === '"' || ch === "'") { f.quote = ch; out += ch; continue; }
    if (ch === '`') { frames.push({ kind: 'mt', quote: '`' }); out += ch; continue; }
    if (ch === '{') { f.depth += 1; out += ch; continue; }
    if (ch === '}') {
      if (f.depth > 0) f.depth -= 1;
      else if (frames.length > 1) { frames.pop(); out += ch; continue; } // 插值结束，回到模板串
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

// 行级豁免只认「写成注释」的那一处（#403 审校）：原先按原始行文本 `includes('// path-cmp: literal')`，
// 于是字符串常量里抄一遍这个串（`const s = '// path-cmp: literal'`，或夹具数据里带这串）就能静音一条真命中。
// 判法不另写一套扫描：codeOnly 把注释抹到行尾，字符串内容也抹空，但字符串的收尾引号留着 ——
// 所以「这个 `//` 到行尾在 codeOnly 结果里全是空白」才是真注释（字符串里的那份后面还有引号等真码）。
// 已知上限（与 codeOnly 同源）：跨行模板串的本行若只开了引号没闭合，行尾会被当成注释。
function exemptedByComment(text) {
  const code = codeOnly(text);
  for (let i = text.indexOf('//'); i !== -1; i = text.indexOf('//', i + 2)) {
    if (!/^[ \t\r]*$/.test(code.slice(i))) continue;
    if (/^\/\/\s*path-cmp: literal\b/.test(text.slice(i))) return true;
  }
  return false;
}

/** codeOnly 之后是不是字面量：引号串（不包括带 ${} 的模板）、数字、true 系、字面量数组、空对象。 */
function literalOnly(code) {
  const t = String(code).trim();
  if (!t) return false;
  if (/^['"`]/.test(t)) return /^['"`]\s*['"`]$/.test(t);
  if (/^-?\d[\d.eE+_-]*$/.test(t)) return true;
  if (/^(?:true|false|null|undefined)$/i.test(t)) return true;
  return /^\[[\s,'"`\d]*\]$/.test(t) || /^\{\s*\}$/.test(t);
}
const isLiteral = (side) => literalOnly(side);

// 同函数内的数据流窗口（行）。为什么不只两行：`const s2Rel = path.relative(...)` 之后常夹两三行
// 无关语句，比较落在第 6 行；窗口太小会让「已归一」与「常量侧」两种放行都失效（#403 实测黑名单）。
// ponytail: 遇函数头即停 + 40 行上限；跨函数（归一写在 helper 里、回调用点比较）不追，写进已知上限。
const SCOPE_WINDOW = 40;
const FUNC_HEAD = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|(?:static\s+)?(?!(?:if|for|while|switch|catch|return)\b)[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{)/;
const ASSIGNED_AT = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=(?![=>])\s*(.*)$/;
const FOR_OF_AT = /\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+([^)]*)\)/;
// 顶格写才算模块级：函数体里的 `const repo = mkdtempSync(...)` 缩进过，不能当成模块常量
// 去解释别处同名的 `repo`（#403 收窄时 merge-test-gate 那处误伤就是这么来的）。
const MODULE_CONST_AT = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=(?![=>])\s*(.*)$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
// 全大写下划线名 = 模块常量的书写约定（MANAGED_DIRS / PROTECTED_CORE / OLD_ZH / TEST_DIR）。
// 取不到赋值又长得像常量时按常量算：`PROTECTED_CORE.includes(f.path)` 是集合成员判定，不是路径比较。
const CONSTANT_NAME = /^[A-Z][A-Z0-9_]*$/;
/** 赋值右值去掉行尾分号/逗号（`const SECRET = 'x';` 取到的是 `'x';`）。 */
const cleanRhs = (rhs) => String(rhs ?? '').replace(/[;,]\s*$/, '').trim();

/** 文件的行（每个文件只读一次；WORKTREE 走盘、ref 走 git show）。 */
function linesAt(ctx, cache, path) {
  if (cache.has(path)) return cache.get(path);
  const lines = String(readAt(ctx.dir, ctx.head, path) ?? '').split('\n').map((l) => l.replace(/\r$/, ''));
  cache.set(path, lines);
  return lines;
}

/** 同一函数内往前找这个标识符最近的赋值右值；它是形参/模块级常量时返回 null。 */
function bindingOf(name, lines, index) {
  if (!lines.length) return null;
  for (let i = index - 1; i >= Math.max(0, index - SCOPE_WINDOW); i -= 1) {
    const line = lines[i];
    if (line == null) continue; // 行号对不上（读到的版本更短）就当没线索，不拿 undefined 去扫
    const code = codeOnly(line);
    const of = FOR_OF_AT.exec(code);
    if (of && of[1] === name) return of[2];
    const asg = ASSIGNED_AT.exec(code);
    if (asg && asg[1] === name) return cleanRhs(asg[2]);
    if (FUNC_HEAD.test(lines[i])) break;
  }
  return null;
}

/** 文件级 `const NAME = …`（模块常量：MANAGED_DIRS / PROTECTED_CORE / OLD_ZH 之类）。 */
function moduleConstOf(name, lines) {
  for (const line of lines) {
    const m = MODULE_CONST_AT.exec(codeOnly(line));
    if (m && m[1] === name) return cleanRhs(m[2]);
  }
  return null;
}

/**
 * 一侧的来源：
 * · normalized —— 已归一（resolve/normalize/relative/basename/realpath/toPosix，含裸调用）
 * · path —— 直接就是路径取用调用（tmpdir()/process.cwd()/path.join(...)），或它刚赋给的那一行变量
 * · constant —— 字面量 / 模块级常量 / 字面量数组（集合成员判定）
 * · built —— 本地拼出来的串（`foo(x)`、`x.replace(...)`、`relativeTo(target, cwd)`），不是文件系统路径
 * · namePath —— 没有调用括号、但名字里有 dir/path/tmp/cwd/worktree 的标识符或成员访问（`dir`、`d.path`）
 * · name —— 其余（普通形参、文本、键名）
 */
function kindOf(side, lines, index, depth = 0) {
  const code = String(side).trim();
  if (!code) return 'name';
  if (PATH_NORMALIZED.test(code)) return 'normalized';
  if (PATH_TAKE.test(code)) return 'path';
  if (literalOnly(code)) return 'constant';
  if (/^\[/.test(code)) return 'constant';
  // 模板串按里面插的值判：`${dir}` 是路径侧、`${TEST_DIR}/helpers/` 只是常量前缀（TOML 表路径也一样）。
  if (/^`/.test(code)) {
    const inner = [...code.matchAll(/\$\{([^{}]*)\}/g)].map((m) => kindOf(m[1], lines, index, depth + 1));
    if (inner.includes('normalized')) return 'normalized';
    if (inner.includes('path')) return 'path';
    return inner.includes('namePath') ? 'namePath' : 'built';
  }
  if (IDENTIFIER.test(code) && depth < 2) {
    const bound = bindingOf(code, lines, index);
    if (bound != null) return kindOf(bound, lines, index, depth + 1);
    if (CONSTANT_NAME.test(code)) return 'constant';
    const konst = moduleConstOf(code, lines);
    if (konst != null) return kindOf(konst, lines, index, depth + 1);
    return pathish(code) ? 'namePath' : 'name';
  }
  // 带调用括号又不是上面任何一种取用：本地拼出来的串，不算路径侧（这条否掉了大多数历史误伤）。
  if (/\(/.test(code)) return 'built';
  // 成员访问跟着根标识符走：`occupied.path` 里的 occupied 来自 `occupations(...)`，那它是表路径不是目录。
  const root = IDENTIFIER.exec(code)?.[0];
  if (root && root !== code && depth < 2) {
    const kind = kindOf(root, lines, index, depth + 1);
    if (kind === 'normalized' || kind === 'path' || kind === 'constant' || kind === 'built') return kind;
  }
  return pathish(code) ? 'namePath' : 'name';
}

/** 一行里所有比较（同行多处比较全看；命中一行只报一条）。 */
function pairsOf(code) {
  const pairs = [];
  for (const m of code.matchAll(CMP_METHOD)) {
    const args = methodArgs(code, m.index + m[0].length - 1);
    pairs.push({ op: m[2], left: m[1], right: args, desc: `${m[1]}.${m[2]}(${args.trim()})` });
  }
  for (const m of code.matchAll(CMP_EQUAL)) {
    pairs.push({ op: m[2], left: m[1], right: m[3], desc: `${m[1]} ${m[2]} ${m[3]}` });
  }
  return pairs;
}

/** 这一对操作数算不算「路径比较没归一」。#403 口径见 path-cmp-unnormalized 的 check 文案。 */
function cmpUnnormalized({ op, left, right, lines = [], index = 0 }) {
  if (isLiteral(left) || isLiteral(right)) return false;
  const kl = kindOf(left, lines, index);
  const kr = kindOf(right, lines, index);
  if (kl === 'normalized' || kr === 'normalized') return false;
  if (kl === 'constant' || kr === 'constant') return false;
  if (op === '===' || op === '!==') return kl === 'path' || kr === 'path';
  return kl === 'path' || kr === 'path' || kl === 'namePath' || kr === 'namePath';
}

// ── #422：副本里混进兄弟 issue 分支 ────────────────────────────────────────────
const REF_SHA = /^[0-9a-f]{7,40}$/i;

/**
 * 「主干 tip」是哪一棵树。#422 判的是「第二父在不在主干上」，所以不能拿 `ctx.base`（那是
 * merge-base，分叉点）当比较对象 —— 合法地并 `origin/main` 时，第二父（`origin/main` tip）永远
 * 不是分叉点的祖先，那样会把每一次正常并主干都判红。
 * 候选顺序：调用方显式传的 base 若是 ref 名，先试 `origin/<名>` 与 `<名>`（`--base origin/main`
 * 这条路径就是）；否则按主干四名 + 远端默认分支。候选顺序只决定「先试哪个名字」，不决定谁更新：
 * 同一分支的 `origin/<名>` 与 `<名>` 都在时取**较新**的那个（#427），谁是谁的祖先谁旧。
 */
const twinOf = (ref) => (ref.startsWith('origin/') ? ref.slice('origin/'.length) : `origin/${ref}`);

function refShaOf(dir, ref) {
  try {
    return String(git(dir, ['rev-parse', '--verify', `${ref}^{commit}`])).trim().toLowerCase() || null;
  } catch {
    return null; // 这个 ref 不存在，试下一个
  }
}

function nonBaseTipOf(dir, ctx) {
  const raw = String(ctx.base ?? '').trim();
  const named = raw && !REF_SHA.test(raw) ? raw.replace(/^refs\/heads\//, '').replace(/^origin\//, '') : '';
  const refs = named ? [`origin/${named}`, named] : [];
  refs.push('origin/main', 'origin/master', 'main', 'master');
  try {
    const remoteHead = String(git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).trim();
    if (remoteHead) refs.push(remoteHead);
  } catch { /* 没有 origin/HEAD：只用上面几条 */ }
  const tried = Array.from(new Set(refs));
  for (const ref of tried) {
    const sha = refShaOf(dir, ref);
    if (!sha) continue;
    // #427：同一分支的两个名字都在时取**较新**的那个。`origin/<名>` 排在前面只代表「优先试它」，
    // 不代表它更新 —— 本地合并模式下 `main` 领先 `origin/main` 是常态（squash 只发生在远端）。
    const twin = twinOf(ref);
    const twinSha = refShaOf(dir, twin);
    if (!twinSha || twinSha === sha) return { ref, sha };
    const refIsOlder = isAncestorOf(dir, sha, twin);
    if (refIsOlder.unknown) return { ref: null, sha: null, reason: refIsOlder.unknown };
    if (refIsOlder.ok) return { ref: twin, sha: twinSha }; // sha 是 twin 的祖先 → twin 更新
    const twinIsOlder = isAncestorOf(dir, twinSha, ref);
    if (twinIsOlder.unknown) return { ref: null, sha: null, reason: twinIsOlder.unknown };
    if (twinIsOlder.ok) return { ref, sha };
    // 两边各有独占提交（远端被重写 / 本地 rebase 过）：判不出哪个是主干 tip，别随手挑一个继续判。
    return {
      ref: null,
      sha: null,
      reason: `${twin} (${twinSha.slice(0, 7)}) 与 ${ref} (${sha.slice(0, 7)}) 已分叉，判不出哪个是主干 tip：先让两个分支对齐再判`,
    };
  }
  return { ref: null, sha: null, reason: `取不到主干 tip（试过 ${tried.join('、')}）` };
}

/** `--is-ancestor` 的退出码语义：0 是祖先、1 不是、128 是 sha 不在本仓；没有退出码才是 git 跑不动。 */
function isAncestorOf(dir, sha, ref) {
  try {
    git(dir, ['merge-base', '--is-ancestor', sha, ref]);
    return { ok: true };
  } catch (error) {
    const status = typeof error?.status === 'number' ? error.status : null;
    if (status == null) return { ok: false, unknown: `git merge-base --is-ancestor ${sha} ${ref} 跑不动（${msgOf(error)}）` };
    return { ok: false, status };
  }
}

/** 第二父的 subject（证据里给出人能认的那一行）；读不出来就退回 sha。 */
function subjectOf(dir, sha) {
  try {
    return String(git(dir, ['log', '-1', '--pretty=%s', sha])).split(/\r?\n/)[0].trim().slice(0, 80) || sha.slice(0, 12);
  } catch {
    return sha.slice(0, 12);
  }
}

// ── #427：兄弟单按 `issue-*` 登记集合认，祖先关系只是快路径 ────────────────────
// 「第二父是主干祖先」在 squash 仓里**不是不变量**：`git merge origin/main` 那一刻它成立，主干随后被
// squash 重写/推进，那笔快照就成了没谁指着的游离提交 —— 拿祖先关系当主判据会把它误判成并兄弟单
// （#427 CI 红就是这个形状）。改成「谁指着它」：`issue-*` 头 → 兄弟单；认不出的活分支 → 判不了。
const ISSUE_REF = /^refs\/(?:heads|remotes\/origin)\/(issue-\d+)$/;

/** 本单自己的分支名（副本目录名、当前检出分支）：它们不是「兄弟单」，别拿自己判自己。 */
function ownBranchNamesOf(dir) {
  const names = new Set();
  const fromDir = /(?:^|[\\/])(issue-\d+)[\\/]?$/.exec(String(dir));
  if (fromDir) names.add(fromDir[1]);
  try {
    const head = String(git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (/^issue-\d+$/.test(head)) names.add(head);
  } catch { /* detached HEAD / 判不出：只靠目录名 */ }
  return names;
}

/** `for-each-ref` 清单 → Map<sha, [refname…]>；git 跑不动给 unknown（判不了 ≠ 通过）。 */
function refTipsOf(dir, globs) {
  try {
    const tips = new Map();
    const text = String(git(dir, ['for-each-ref', '--format=%(objectname) %(refname)', ...globs]) ?? '');
    for (const line of text.split(/\r?\n/)) {
      const [sha, refname] = line.trim().split(/\s+/, 2);
      if (!REF_SHA.test(sha ?? '') || !refname) continue;
      const key = sha.toLowerCase();
      tips.set(key, [...(tips.get(key) ?? []), refname]);
    }
    return { tips };
  } catch (error) {
    return { unknown: `git for-each-ref ${globs.join(' ')} 跑不动（${msgOf(error)}）` };
  }
}

export const DEFS_CORE = [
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
    // 负例夹具（#323）：事故样本必须能让这条判据真实命中；重放变红才可能不算弱闸。
    negativeFixture: {
      base: { 'package.json': '{"dependencies":{}}\n' },
      files: { 'package.json': '{"dependencies":{"left-pad":"1.0.0"}}\n' },
    },
    positiveFixture: {
      base: { 'package.json': '{"dependencies":{"left-pad":"1.0.0"}}\n' },
      files: { 'package.json': '{"dependencies":{"left-pad":"1.0.0"}}\n' },
    },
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
    when: '新增行里出现 DDL 语句（CREATE/ALTER/DROP/TRUNCATE 加 TABLE、CREATE [UNIQUE] INDEX、ADD/DROP/ALTER 加 COLUMN）',
    check: '只扫 + 行的语句内容；路径只作排除项（*.md、test/**）（写域内降 WARN）',
    action: '写域外的迁移打回；写域内的给 WARN 提醒走终审',
    run(ctx) {
      // #120：判据看内容不看名字。旧实现按路径 /schema/i 命中，纯 JS 模块名带 schema
      // 就被判成数据迁移 —— 改个名字就能绕过，保护不了任何东西，只会误伤。
      // 现在只认 DDL 语句本身；db/schema.sql、migrations/ 里的真改动同样落在这些语句上，
      // 所以不需要另一条路径分支（覆盖论证见 test/constraint-data-migration.test.mjs）。
      return ctx.diff.addedAt
        .filter((a) => !NO_DDL_PATH.test(a.path))
        .filter((a) => DDL_AT.test(a.text))
        .map((a) => ({
          path: a.path,
          line: a.line,
          evidence: `新增 DDL：${a.text.trim()}`,
          // 出口同 delete-not-declared：本单声明了这个目录，迁移就是它的份内事，别造死单。
          ...(ctx.scope.length && inScope(a.path, ctx.scope) ? { level: 'WARN' } : {}),
        }));
    },
  },
  {
    id: 'secret-in-code',
    level: 'FAIL',
    when: '新增行里出现密钥 / token / 私钥字面量（跳过构建产物与超长压缩行）',
    check: '只扫 + 行；构建产物（(^|/)*dist/、*.min.js、*.bundle.js）由源码扫，产物本身是压缩结果；单行超 1000 字符按压缩产物跳过并留 WARN',
    action: '打回并轮换凭证',
    negativeFixture: {
      base: { 'README.md': 'base\n' },
      // 假密钥运行时拼接：源码新增行本身不得命中 SECRET_PATTERNS（#323 合并闸自指）。
      files: { 'lib/leak.js': `export const apiKey = '${'sk-' + 'abcdefghijklmnopqrstuv'}';\n` },
    },
    positiveFixture: {
      base: { 'README.md': 'base\n' },
      // #404：正例要求整次判定 PASS，而「改了 lib 就得留碎片」现在也是内置判据 ——
      // 夹具按真实提交的形状补一份碎片，别让另一条判据的正例替它背红。
      files: { 'lib/safe.js': "export const name = 'ok';\n", 'changelog.d/1.md': '- #1：正例夹具碎片\n' },
    },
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
    check: '路径 + 删除行；同一 path 里存在等价改写行（仅差 await / 括号 / 空白）的不算删除',
    action: '人工确认鉴权是否被削弱（只收紧不放宽）',
    negativeFixture: {
      base: { 'lib/auth.js': 'export function check(token) {\n  assert(token);\n}\n' },
      files: { 'lib/auth.js': 'export function check(token) {\n  return token;\n}\n' },
    },
    positiveFixture: {
      base: { 'lib/auth.js': 'export function check(token) {\n  assert(token);\n}\n' },
      // #404：同上 —— 改了 lib 的夹具要带碎片，正例才是整次 PASS。
      files: {
        'lib/auth.js': 'export function check(token) {\n  assert(token);\n  return token;\n}\n',
        'changelog.d/1.md': '- #1：正例夹具碎片\n',
      },
    },
    run(ctx) {
      // #205：按 path + 具体行文配对。只有同一文件里真有「与删除行等价的改写行」才豁免；
      // 按文件整体判「这文件有新增行」等于关闸（任务书易错点①）。
      const rewritten = new Set(ctx.diff.addedAt.map((a) => `${a.path}\u0000${normalizeRewrite(a.text)}`));
      return ctx.diff.removedAt
        .filter((r) => AUTH_PATH.test(r.path) && AUTH_WEAKENED_LINE.test(r.text))
        .filter((r) => !rewritten.has(`${r.path}\u0000${normalizeRewrite(r.text)}`))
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
    id: 'marks-ttl-in-write-path',
    // #196：`updateMarksFile` 的清理曾按 `at` 直接删过期键 —— 「记多久」这条策略被用来决定
    // 「现在还算不算数」，于是无关写盘会删掉别人 25h 前登记的活写者（at 只在重写登记时刷新，
    // 长跑会话没有续期路径）。判据盯的就是这个形状：写盘函数体里再出现时间判定，闸先拦。
    level: 'FAIL',
    when: '`lib/session-roles.js` 的 `updateMarksFile` 函数体内新增了基于 `at` / 墙钟的过期判定或删除',
    check: '只扫 + 行、只看 `lib/session-roles.js`；从 head 版本里定位 `updateMarksFile` 的函数体（按括号配平取范围），'
      + '落在body 内的新增行只要命中 `isExpired` / `MARK_TTL_MS` / `Date.now(` / `Date.parse(` / `expired` 就判命中。'
      + '已知上限：不追被调函数（写个 `prune(all)` 在别处按时间删就判不出），也不看注释以外的语义 —— '
      + '这是「形状闸」，不是证明清理无害；清理通道见 `sweepSettledMarks`（唯一允许判死的地方，判死证据是结算墓碑）',
    action: '打回：写盘路径不许读时间、不许删任何东西。清理只能走 `sweepSettledMarks()`（显式触发、'
      + '「过期 + 结算墓碑」双条件、每次留痕），要在文档里写清谁在什么时候触发它',
    run(ctx) {
      const PATH = 'lib/session-roles.js';
      const FN = 'function updateMarksFile(';
      const TIME = /isExpired|MARK_TTL_MS|Date\.now\s*\(|Date\.parse\s*\(|expired/i;
      const hits = [];
      const file = ctx.diff.files.find((f) => String(f.path).replace(/\\/g, '/') === PATH);
      if (!file) return hits;
      const targets = ctx.diff.addedAt.filter((a) => String(a.path).replace(/\\/g, '/') === PATH);
      if (!targets.length) return hits;
      const source = readAt(ctx.dir, ctx.head, PATH) ?? '';
      const at = source.indexOf(FN);
      if (at < 0) {
        // 函数被改名/搬走 = 判不了（不静默放过，也不冤枉：交给审校看）。
        ctx.warnings?.push('找不到 updateMarksFile（marks-ttl-in-write-path 未判）');
        return hits;
      }
      const open = source.indexOf('{', at);
      if (open < 0) {
        ctx.warnings?.push('updateMarksFile 没有函数体（marks-ttl-in-write-path 未判）');
        return hits;
      }
      let depth = 0;
      let close = -1;
      for (let i = open; i < source.length; i += 1) {
        const ch = source[i];
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) { close = i; break; }
        }
      }
      if (close < 0) {
        ctx.warnings?.push('updateMarksFile 函数体配不平（marks-ttl-in-write-path 未判）');
        return hits;
      }
      const firstLine = source.slice(0, open).split('\n').length;
      const lastLine = source.slice(0, close).split('\n').length;
      for (const a of targets) {
        if (a.line < firstLine || a.line > lastLine) continue;
        if (!TIME.test(a.text)) continue;
        hits.push({
          path: a.path,
          line: a.line,
          evidence: `写盘路径里出现时间判定（该行在 updateMarksFile 函数体内）：${a.text.trim().slice(0, 160)}`
            + ' —— 过期只许影响清理，不许影响写盘',
        });
      }
      return hits;
    },
  },
  {
    id: 'path-cmp-unnormalized',
    // #403：形状闸。语义级的证明（同一目录两种写法跑一遍结论必须相同）在
    // test/fixtures/path-forms.mjs 的 assertPathAgnostic()，不在本判据射程内 ——
    // 路径藏在对象里经两层函数传递时这里抓不到，那正是 P2 存在的理由。
    level: 'FAIL',
    when: '新增行把可追溯到路径来源的值直接 includes/startsWith/indexOf（或与路径取用调用做 === / !==），且该侧没有先归一',
    check: '只扫 + 行、只看 JS 系文件；先抹掉字符串内容与行注释（模板串里的 `${…}` 表达式保留；'
      + '块注释/正则字面量不剥离，是形状启发式），再逐处取比较的两侧按来源判：'
      + '（1）出现 resolve/normalize/relative/basename/dirname/realpath/toPosix（含 `import { resolve }` 之后的裸调用）'
      + '＝已归一，放行；'
      + '（2）字面量、数字、或模块级 const 常量/字面量数组（`MANAGED_DIRS.includes(x)`）、'
      + '全大写常量名（`PROTECTED_CORE`/`TEST_DIR`，取不到赋值也按常量算）＝与路径无关，放行；'
      + '（3）直接是路径取用（tmpdir()/process.cwd()/env.TMP*/path.join/path.resolve/mkdtemp/realpath）且在表达式最外层，'
      + '或同函数内（向前 40 行、遇函数头即停）刚由这些调用、或由 `for (const X of 常量数组)` 赋给该变量＝路径侧；'
      + '`canonicalKey(tmpdir())`、`readFileSync(path.join(...))` 这种外面还套一层函数的，算已经过一道处理，不算路径侧；'
      + '（4）其余看名字：没有调用括号的标识符/成员访问里含整词 dir|path|tmp|cwd|worktree|tmpdir|dirname|basename'
      + '（按 camelCase 与分隔符切词，`redirects`/`dirty` 不算）＝路径侧；带调用括号的（`foo(x)`、`x.replace(...)`）'
      + '＝本地拼出来的串，不算路径侧 —— `workspacePathKey(a) === workspacePathKey(b)`、`relativeTo(target, cwd)`'
      + '这类同源比较就是靠这条放行的；成员访问跟着根标识符走（`occupied.path` 里的 occupied 来自函数调用，'
      + '那是 TOML 表路径不是目录）。模板串按 `${…}` 里的值判（`${dir}` 算路径侧、`${TEST_DIR}/x` 只是常量前缀）。'
      + '`===`/`!==` 只认「有一侧是路径取用调用」——两个同源路径变量比较太常见，不在此判。'
      + '行级豁免：在该行写成**注释** `// path-cmp: literal`（另一侧确实是字面量）——'
      + '只认注释形态，字符串里的同名字串（`const s = "// path-cmp: literal"`）不算豁免。'
      + '已知上限：数据流只在同行与同函数向前 40 行内追，归一写在 helper 里再回调用点比较追不到（跨函数不追）；'
      + '接收者是下标/调用结果时（`files[0].includes(dir)`）取不到左侧，漏报；路径藏在数组字段里、'
      + '经 `for (const x of hit.must)` 绑给一个名字看不出是路径的变量再比较不追 —— #397 事故行本体就是这个'
      + '形状（两侧形参名都不像路径），`test/constraint-path-cmp.test.mjs` ⑬ 把这条上限钉成用例。'
      + '仍会误伤：名字带 dir/path/tmp/cwd/worktree 但不是文件系统路径的标识符（`routePath`、`criticalPath`、'
      + '`d.path` 这种成员访问按名字判），以及本来就在比数组/集合成员的 `includes`、'
      + '拿路径取用值跟同源值做 `===` 的断言（`res3.dir === ws`）—— 这类在该行写 `// path-cmp: literal`'
      + '并在报告里说明理由即可放行。'
      + '报告形如 `path:line — 路径比较未归一`',
    action: '打回：两侧先 path.resolve/realpath 归一（或改用 path.relative(a, b) === \'\'）再比较；'
      + '确实与路径无关就在该行写 `// path-cmp: literal` 并在报告里说明理由',
    // 夹具（#323）：事故样本必须能让判据真实命中；PASS 侧证明归一后的同形写法不误伤。
    negativeFixture: {
      base: { 'lib/x.js': 'export const same = (a, b) => a === b;\n' },
      files: { 'lib/x.js': "import os from 'node:os';\nexport const hit = (line) => line.includes(os.tmpdir());\n" },
    },
    positiveFixture: {
      base: { 'lib/x.js': 'export const same = (a, b) => a === b;\n' },
      // #404：同上 —— 改了 lib 的夹具要带碎片，正例才是整次 PASS。
      files: {
        'lib/x.js': "import os from 'node:os';\nimport path from 'node:path';\n"
          + "export const ok = (line) => line.includes(path.resolve(os.tmpdir()));\n",
        'changelog.d/1.md': '- #1：正例夹具碎片\n',
      },
    },
    run(ctx) {
      const hits = [];
      const cache = new Map();
      for (const a of ctx.diff.addedAt) {
        if (!PATH_CMP_FILE.test(a.path)) continue;
        if (exemptedByComment(a.text)) continue;
        const code = codeOnly(a.text);
        const lines = linesAt(ctx, cache, a.path);
        const index = a.line - 1;
        for (const pair of pairsOf(code)) {
          if (!cmpUnnormalized({ ...pair, lines, index })) continue;
          hits.push({ path: a.path, line: a.line, evidence: `路径比较未归一：${pair.desc}` });
          break;
        }
      }
      return hits;
    },
  },
  {
    id: 'copy-merged-nonbase-branch',
    // #422：同一病根第三次咬人（#418 banner 悬空、#419 restampGate 重复定义、#421 三处冲突）。
    // 机制：副本里 `git merge issue-420` 把兄弟单的**原始 commit** 并进来，而合并闸/CI 对兄弟单走
    // squash —— 同一份内容两条历史 sha 不同源，之后并 `origin/main` 必撞冲突（#421 实测
    // MERGE_CONFLICT: docs/mcp-a2a-design.md, lib/concerto-hub.js, test/concerto-hub.test.mjs），
    // 解完冲突 sha 又变，审校结论被 REVIEW_STALE 判失效、白重审一轮。
    // 它守的不是风格而是「副本只从主干长出去」这个前提（合并闸的整套推导都建在它上面），
    // 所以 fixed：项目层不能把它降成 WARN。
    level: 'FAIL',
    fixed: true,
    when: '副本历史（`base..HEAD`）里的 merge commit 把**兄弟单分支**并了进来 —— 第二父是某条 `issue-*` 单分支的头'
      + '（`refs/heads/issue-*` / `refs/remotes/origin/issue-*`），且不是主干 tip 的祖先'
      + '—— 典型：#421 副本里 `git merge issue-420`；'
      + '副本零自有提交、HEAD 本身就是那笔兄弟 merge 时一样命中；'
      + 'GitHub 给 `pull_request` 造的合成 merge 外壳（第一父 = 主干 tip、第二父 = PR 头，被 `refs/pull/N/merge` 指着）不算',
    check: '先定「要判哪段历史」：判的就是 `HEAD` 自己（`<base>..HEAD`）—— 合并闸在副本里直接跑、`gate.yml` 钉的是分支头，'
      + '两处拿到的都是分支头。**唯一例外是宿主检出的合成外壳**（#427 第三轮）：`ci.yml` 的 `pull_request` checkout 不带 ref，'
      + '`actions/checkout` 于是检出 `refs/pull/N/merge` 并把该 sha 留在 `refs/remotes/pull/N/merge` —— 那笔 merge 第一父 = 主干 tip、'
      + '第二父 = PR 头，判它等于把 PR 自己的头当兄弟单。识别靠两条可验的等式：merge sha === `HEAD` 且第一父是主干 tip'
      + '（造外壳时的那个 —— 主干在 run 之前又前进过就是旧 tip，按 `is-ancestor` 判，判不出就不跳），'
      + '**并且**该 sha 被某条 `refs/pull/*/merge` 指着（宿主自己写的 ref，不从 CI 文件名/事件类型推）；成立就整笔跳过那一行 —— '
      + '它第二父以内的历史仍在区间里逐笔判，不开白名单。外壳与「副本零自有提交、直接并兄弟单」形状相同，'
      + '所以只凭「第一父是主干 tip」跳过会漏判（夹具 ⑤ 钉的就是这条）。先 `git rev-list --merges --parents <那段历史>`'
      + '取区间全部 merge 及其父 —— **区间为空就直接放行**（这条判据无事可判），**再**解析主干 tip：'
      + '主干 ref 分叉只该影响真有 merge 要判的单，不能让零 merge 的单也塌成 UNKNOWN（#427）。'
      + '然后对每个 merge 的**每个**非第一父**先跑快路径** `git merge-base --is-ancestor <第二父> <主干 tip>`：'
      + '退出 0 直接通过（主干上已有的提交，正常追主干），没有退出码（git spawn 失败）整轮 UNKNOWN。'
      + '**不成立时不再直接判命中**（#427 口径改锚点）：squash 仓里「第二父是主干祖先」不是不变量 —— '
      + '`git merge origin/main` 之后主干被 squash 重写，那笔快照就成了游离提交，按祖先关系判会把每次正常追主干都误杀。'
      + '改成看**谁指着那个 sha**：`git for-each-ref --format=\'%(objectname) %(refname)\' refs/heads/issue-* refs/remotes/origin/issue-*` '
      + '取兄弟单登记集合，第二父是其中某条的头 → 判命中并**点名叫出那条 ref**；本单自己的分支（副本目录名 / 当前检出分支）不算兄弟；'
      + '被**别的活 ref**（`refs/heads`、`refs/remotes` 下非 `issue-*`）指着 → 认不出它是什么，整轮 UNKNOWN，不猜；'
      + '**没有任何 ref 指着** → 是历史快照（老主干 / 自己早先的合并头），不是兄弟单，放行。'
      + '`for-each-ref` 跑不动整轮 UNKNOWN。'
      + '主干 tip 按「调用方显式 base（是 ref 名时，先 `origin/<名>` 再 `<名>`）→ `origin/main` → `origin/master` → '
      + '`main` → `master` → 远端默认分支」取第一个能解析的 ref，**同一分支的两个名字都在时取较新的那个**（用 `is-ancestor` 判谁旧，'
      + '两边已分叉判不出就整轮 UNKNOWN）—— 本地合并模式下 `main` 领先 `origin/main` 是常态，拿旧的那份判会把「副本追本地主干」'
      + '误报成并兄弟单。**不拿 `ctx.base` 的 merge-base 当比较对象** —— 分叉点上合法并主干时第二父必然不是它的祖先，'
      + '那样会把每次正常追主干都判红。一个主干 ref 都取不到、或 rev-list 跑不动时整轮判 UNKNOWN（判不了 ≠ 通过）。'
      + '放行：`git merge origin/main` / `git merge main`（第二父就是那份主干 tip 本身，快路径直接过；哪怕主干后来被重写，也没有 ref 指着那笔快照）；'
      + '返工单 ff 到更新后的主干（没有 merge commit，不触发）；'
      + 'octopus 里混进兄弟分支 —— 每个非第一父都判，不因为第一父是主干就放过。'
      + '**也回溯**：判的是副本历史（`base..HEAD`）**当下的形状**，没有「判据启用时间」这道口径 —— '
      + '判据上线前就建好、里面早就混进兄弟 merge 的老副本一样会被拦成 `CONSTRAINT_FAILED`（合并闸每次合并都对现场跑一遍）。'
      + '正常副本不会被误伤，只因为能被拦的东西本就不该存在：它只拦「指向 `issue-*` 单分支头的 merge 父」，'
      + '而正常副本里 merge 的第二父只有两类 —— 主干 tip 本身（`git merge origin/main` / `git merge main`）、主干上已有的提交，两类都走快路径；'
      + '追主干的 `--ff-only`、rebase、cherry-pick 压根不产生 merge commit。'
      + '已知上限：老主干快照（主干被重写后没人指着它）现在 PASS —— 它按形状确实不是兄弟单，代价是「并了过时主干」这类'
      + '冲突要留到真并主干时由 git 自己撞出来；认不出的活分支（例如 `feature-x`）判 UNKNOWN 而非 FAIL，要人工看一眼；'
      + '只判「第二父在不在主干」，不判内容是否重复 —— squash 过后再用 cherry-pick / rebase 把兄弟单抄进来的形态看不出'
      + '（那是另一类事故，靠 patch-id 与审校发现）；不判上游 fork 分支（第二父在任意一支主干上即通过）',
    action: '打回：**缺前置就等它先合主干，别把兄弟单分支并进副本** —— 要它的代码就等它合进 `origin/main` 后'
      + '`git merge origin/main`（或 `git merge main`），或者在本单里自己重写那部分。已经并进去了：先按第一次报的 sha'
      + '定位（证据里有 merge sha），副本还没推远端时 `git reset --hard <merge 之前的自己提交>`；想从主干 tip 重做就'
      + '`git reset --hard <主干 tip>` 再 `git cherry-pick <自己那笔提交>`；已经推过、要保住后续提交就'
      + '`git revert -m 1 <merge sha>` 把抄进来的兄弟 commit 反掉，然后只从 `origin/main` 追主干。别用 `git merge -s ours`'
      + '骗过判据，也别随手 `skipAudit` 跳过这一条 —— 判的是历史的形状，跳过去只是把冲突推到合并那一刻（#421 就是这么撞的）。'
      + '**判据来源**：兄弟单按 `issue-*` 登记集合认（`refs/heads/issue-*`、`refs/remotes/origin/issue-*`），祖先关系只作快路径 —— '
      + '所以证据里的那条 ref 才是「它并了谁」的答案。**已知上限**：证据只说 UNKNOWN（记「判不出它是什么」）时，'
      + '第二父被某个非 `issue-*` 的分支指着：`git log -1 --graph <sha>` 看它到底是不是兄弟单，是就同样 rebase 掉那笔 merge，'
      + '不是就人工确认后 `code_merge skipAudit=true`（账本留痕）；分支里合并过一笔**已过时**的主干快照（远端被重写、'
      + '那笔快照被 squash 掉、也没有 ref 指着它）现在放行 —— 那种冲突会在下一次并主干时由 git 自己撞出来',
    run(ctx) {
      const headRev = !ctx.head || ctx.head === 'WORKTREE' ? 'HEAD' : String(ctx.head);
      // 区间起点叫 since 不叫 from：模板里的那个自报身份字段名会被 stamp-receiver-side 误当成投递来源（#422）。
      // base 为空只在引擎层 diff.error 时出现（那时根本走不到 run），这里兜底成空区间而不是乱判。
      const since = String(ctx.base ?? '').trim() || headRev;
      // 判的就是 HEAD 自己（#427）：CI 的检出点与合并闸拿到的都是分支头，没有「套在分支外面的合成 merge」，
      // 所以不再猜 HEAD 是谁 —— 那层猜测把「零自有提交、HEAD 就是那笔兄弟 merge」整条漏判了。
      let lines = [];
      try {
        lines = git(ctx.dir, ['rev-list', '--merges', '--parents', `${since}..${headRev}`])
          .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      } catch (error) {
        ctx.unknown = `copy-merged-nonbase-branch: git rev-list ${since}..${headRev} 跑不动（${msgOf(error)}）`;
        return [];
      }
      // 先取区间再看主干 tip（#426 审校中危）：区间里没有 merge commit = 这条无事可判，直接放行。
      // 反过来的顺序让「main 与 origin/main 分叉」冻结整轮 —— 那是与「副本有没有并兄弟单」无关的状况，
      // 却会把全部零 merge 的单判成 UNKNOWN，合并闸按 CONSTRAINT_UNVERIFIED 拒，一处 ref 分叉停摆全仓。
      if (!lines.length) return [];
      const tip = nonBaseTipOf(ctx.dir, ctx);
      if (!tip.sha) {
        // 判不了 ≠ 通过：真有 merge 要判、却定不了主干 tip，这条没有判定力。
        ctx.unknown = `copy-merged-nonbase-branch: ${tip.reason}`;
        return [];
      }
      // #427：兄弟单按 `issue-*` 登记集合认（不看 subject 文本，不留 main 快照白名单）。
      const siblings = refTipsOf(ctx.dir, ['refs/heads/issue-*', 'refs/remotes/origin/issue-*']);
      if (siblings.unknown) { ctx.unknown = `copy-merged-nonbase-branch: ${siblings.unknown}`; return []; }
      const live = refTipsOf(ctx.dir, ['refs/heads', 'refs/remotes']);
      if (live.unknown) { ctx.unknown = `copy-merged-nonbase-branch: ${live.unknown}`; return []; }
      const own = ownBranchNamesOf(ctx.dir);
      const refsHitting = (tips, parent) => (tips.get(parent.toLowerCase()) ?? [])
        .filter((ref) => !own.has(ISSUE_REF.exec(ref)?.[1]));
      // #427 外壳识别：`ci.yml` 的 `pull_request` checkout 不带 ref，`actions/checkout` 于是检出
      // `refs/pull/<N>/merge` —— GitHub 造的合成 merge（第一父 = 主干 tip、第二父 = PR 头），并把它留在
      // `refs/remotes/pull/<N>/merge`。这笔 merge 是**宿主给的检出点**，不是「副本并了谁」；判它只会把 PR
      // 自己的头当成兄弟单（#427 第二次 CI 红正是 `并入的 383053c8c111 是 refs/remotes/origin/issue-427 的头`）。
      // 认它靠两条可验的等式：这个 sha 就是 `HEAD` 且第一父就是主干 tip，**并且**它被某条 `refs/pull/*/merge`
      // 指着（那条 ref 是宿主自己写的名字，不是我们从 CI 文件名/事件类型推出来的）。
      const headSha = refShaOf(ctx.dir, headRev);
      const shellRefs = refTipsOf(ctx.dir, ['refs/pull/*/merge', 'refs/remotes/pull/*/merge']);
      // 外壳的第一父是「造那笔 merge 时的主干 tip」：主干在 run 开始前又前进过就是旧 tip，所以按祖先判，
      // 不要求恰好等于当前 tip（判不出就不跳，fail-closed）。
      const isShell = (merge, firstParent) => {
        if (!headSha || shellRefs.unknown || merge !== headSha || !shellRefs.tips.has(merge)) return false;
        return firstParent === tip.sha || isAncestorOf(ctx.dir, firstParent, tip.sha).ok;
      };
      const hits = [];
      for (const line of lines) {
        const [merge, ...parents] = line.split(/\s+/);
        if (parents.length < 2) continue;  // `--merges` 不该给单父提交；给了就当不是合并
        // 外壳那一行整笔跳过（它的历史仍在区间里，逐笔照旧判，不给第二父开白名单）。副本里的真案子不带这条
        // ref —— 夹具 ⑤「零自有提交、HEAD 本身就是并兄弟单的那笔 merge」第一父同样是主干 tip，靠 `pull/*/merge`
        // 这一条才不会被一起放过。
        if (isShell(merge, parents[0])) continue;
        for (const parent of parents.slice(1)) {
          const anc = isAncestorOf(ctx.dir, parent, tip.sha);
          if (anc.unknown) { ctx.unknown = `copy-merged-nonbase-branch: ${anc.unknown}`; return hits; }
          if (anc.ok) continue;  // 快路径：主干上已有的提交，正常追主干
          // 128 = 这个 sha 不在本仓（浅克隆）：连存在性都看不到，任何一侧都判不了。
          if (anc.status === 128) {
            ctx.unknown = `copy-merged-nonbase-branch: merge ${merge.slice(0, 12)} 的第二父 ${parent.slice(0, 12)} 不在本仓`
              + '（浅克隆？）—— 先用 `git fetch --unshallow` 或 `git fetch origin` 补齐历史再判';
            return hits;
          }
          const compared = `（比对的是主干 ${tip.ref} (${tip.sha.slice(0, 7)})）`;
          // 叫 merged 不叫 from：模板插值里出现 from 会被 stamp-receiver-side 当成自报身份字段（同 #422 的 since）。
          const merged = `副本历史里的 merge ${merge.slice(0, 12)} 并入的 ${parent.slice(0, 12)}`;
          const subject = subjectOf(ctx.dir, parent);
          const sib = refsHitting(siblings.tips, parent);
          if (sib.length) {
            hits.push({
              evidence: `${merged} 是兄弟单分支 ${sib[0]} 的头「${subject}」—— `
                + '缺前置就等它先合主干，别把兄弟单分支并进副本（只允许 `git merge origin/main` / `git merge main`）'
                + compared,
            });
            continue;
          }
          // 还有别的活 ref 指着它：认不出这是什么分支，宁可整轮判不了（合并闸按 UNVERIFIED 拒），不猜。
          const other = refsHitting(live.tips, parent);
          if (other.length) {
            ctx.unknown = `copy-merged-nonbase-branch: ${merged} 被 ${other[0]} 指着，既不是主干 ${tip.ref} 的祖先，`
              + `也不属于任何 issue-* 单分支，判不出它是什么 —— 先 \`git log -1 --graph ${parent.slice(0, 12)}\` `
              + '看这笔 merge 怎么来的，确认它不是兄弟单再人工放行';
            return hits;
          }
          // 没有任何 ref 指着：历史快照（老主干 / 自己早先的合并头），不是兄弟单 —— 放行。
        }
      }
      return hits;
    },
  },
];
