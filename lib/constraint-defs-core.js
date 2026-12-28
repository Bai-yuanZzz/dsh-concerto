/**
 * constraint-defs-core —— 内置判据（文件型 / 依赖型 / 内容型，共 13 条）。
 * #107 从 lib/concerto-constraints.js 原样搬出（纯搬家、零行为变化），doc 块随条目走。
 * 注入类与闸自守类判据见 constraint-defs-injection.js。
 */
import { inScope, depKeys, parseJson, readAt, hostOf } from './constraint-util.js';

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
const PATH_CALL = /\bpath\s*\.\s*(?:join|resolve|toNamespacedPath)\s*\(|\bmkdtemp(?:Sync)?\s*\(|\brealpath(?:Sync)?\s*\(|\b(?:os\s*\.\s*)?tmpdir\s*\(|\bprocess\s*\.\s*cwd\s*\(|\bprocess\s*\.\s*env\s*\.\s*(?:TMP|TEMP|TMPDIR)\b/i;
// 名字就能看出是路径的变量（夹具里 `line.includes(dir)` 的 dir 就是这种：它是 `<tmp>\...\issue-397z` 前缀）。
// 按 camelCase 与分隔符切词、整词比对：子串匹配会把 `redirects` / `dirty` 里的 dir 也算成路径名，
// 把与路径无关的包含判断判 FAIL（#403 审校实测）。
const PATHISH_WORD = /^(?:dir|path|tmp|cwd|worktree|tmpdir|dirname|basename)s?$/i;
const pathish = (side) => String(side)
  .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/)
  .some((word) => PATHISH_WORD.test(word));
// 归一：把两侧变成同一种表示，比较才有意义（path.relative(x, y) === '' 是正解之一）。
const PATH_NORMALIZED = /\bpath\s*\.\s*(?:resolve|normalize|relative|toNamespacedPath)\s*\(|\brealpath(?:Sync)?\s*(?:\.\s*native\s*)?\(|\btoPosix\b/i;
const CMP_METHOD = /([A-Za-z_$][\w$.]*)\s*\.\s*(includes|startsWith|endsWith|indexOf|lastIndexOf)\s*\(/;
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
const CMP_EQUAL = /([A-Za-z_$][\w$.]*(?:\([^()]*\))?)\s*(===|!==)\s*([A-Za-z_$][\w$.]*(?:\([^()]*\))?|'[^']*'|"[^"]*"|`[^`]*`)/;

// 抹掉字符串/模板字面量的内容与行注释（引号留下，好判「另一侧是字面量」），只留代码形状。
// 已知上限：块注释与正则字面量不剥离 —— 别把 `.includes(` 原样写进正则字面量。
function codeOnly(text) {
  let out = '';
  let quote = '';
  let comment = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (comment) { out += ' '; continue; }
    if (quote) {
      if (ch === '\\') { out += '  '; i += 1; continue; }
      if (ch === quote) { quote = ''; out += ch; continue; }
      out += ' ';
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { comment = true; out += '  '; i += 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; continue; }
    out += ch;
  }
  return out;
}

const isLiteral = (side) => /^['"`]/.test(String(side).trim());

/** 这一对操作数算不算「路径比较没归一」。#403 口径见 path-cmp-unnormalized 的 check 文案。 */
function cmpUnnormalized({ op, left, right }) {
  if (isLiteral(left) || isLiteral(right)) return false;
  if (PATH_NORMALIZED.test(left) || PATH_NORMALIZED.test(right)) return false;
  const byCall = PATH_CALL.test(left) || PATH_CALL.test(right);
  if (op === '===' || op === '!==') return byCall;
  return byCall || pathish(left) || pathish(right);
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
      files: { 'lib/safe.js': "export const name = 'ok';\n" },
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
      files: { 'lib/auth.js': 'export function check(token) {\n  assert(token);\n  return token;\n}\n' },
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
    check: '只扫 + 行、只看 JS 系文件；先抹掉字符串内容与行注释（块注释/正则字面量不剥离，是形状启发式），'
      + '再取比较的两侧：任一侧来自路径取用（tmpdir()/process.cwd()/env.TMP*/path.join/path.resolve/mkdtemp/realpath）'
      + '或名字里有一个词是 dir|path|tmp|cwd|worktree（按 camelCase 与分隔符切词，`redirects`/`dirty` 不算）即算路径侧；'
      + '该侧出现 resolve/normalize/relative/realpath/toPosix 就是已归一；另一侧是字符串字面量则与路径无关。'
      + '`===`/`!==` 只认「有一侧是路径取用调用」——两个同源路径变量比较太常见，不在此判。'
      + '行级豁免：`// path-cmp: literal`（另一侧确实是字面量）。'
      + '已知上限：接收者是下标/调用结果时（`files[0].includes(dir)`）取不到左侧，漏报。'
      + '仍会误伤：名字带 dir/path/tmp/cwd/worktree 但不是文件系统路径的标识符（`routePath`、`criticalPath`），'
      + '以及本来就在比数组/集合成员的 `includes` —— 这类在该行写 `// path-cmp: literal` 并在报告里说明理由即可放行。'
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
      files: {
        'lib/x.js': "import os from 'node:os';\nimport path from 'node:path';\n"
          + "export const ok = (line) => line.includes(path.resolve(os.tmpdir()));\n",
      },
    },
    run(ctx) {
      const hits = [];
      for (const a of ctx.diff.addedAt) {
        if (!PATH_CMP_FILE.test(a.path)) continue;
        if (a.text.includes('// path-cmp: literal')) continue;
        const code = codeOnly(a.text);
        const pairs = [];
        const method = CMP_METHOD.exec(code);
        if (method) {
          const args = methodArgs(code, method.index + method[0].length - 1);
          pairs.push({
            op: method[2],
            left: method[1],
            right: args,
            desc: `${method[1]}.${method[2]}(${args.trim()})`,
          });
        }
        const equal = CMP_EQUAL.exec(code);
        if (equal) pairs.push({ op: equal[2], left: equal[1], right: equal[3], desc: `${equal[1]} ${equal[2]} ${equal[3]}` });
        const bad = pairs.find(cmpUnnormalized);
        if (!bad) continue;
        hits.push({
          path: a.path,
          line: a.line,
          evidence: `路径比较未归一：${bad.desc}`,
        });
      }
      return hits;
    },
  },
];
