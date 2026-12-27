/**
 * concerto-gate-provenance —— 升格合并产出判据的归属核对（#323）。
 *
 * 升格单合并落地回填 promotion.gateIds 时，只认本升格单合并提交里**新增或修改过定义**的判据：
 * 报告里写一个既有内置判据的 id 不算产出。只看 git diff 与定义文件文本，失败一律 fail-closed。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, readAt, msgOf, GIT_STDIO } from './constraint-util.js';
import { childEnvWithoutTlsOverrides, gitTlsArgsFromEnv } from './concerto-net-env.js';

const DOC_PATH = 'docs/constraints.md';
/** 判据定义文件口径（#323）：升格写域与归属核对共用一份，壳文件（barrel / 自检脚本）也算。 */
const GATE_DEF_FILES = [
  'lib/constraint-defs.js',
  'lib/constraint-defs-*.js',
  'lib/concerto-constraints.js',
  'scripts/self-check-constraints.mjs',
  DOC_PATH,
];
const GATE_DEF_RES = GATE_DEF_FILES.map((p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`));
const isGateDefPath = (p) => GATE_DEF_RES.some((re) => re.test(p));
const SHA = /^[0-9a-f]{7,40}$/i;

/** 本地对象库有没有这个提交（PR 模式远端合并在册的 sha 本地通常没有对象；本地合并的都有）。 */
export function hasCommitObject(dir, sha) {
  const mc = String(sha ?? '').trim();
  if (!SHA.test(mc)) return false;
  try {
    git(dir, ['cat-file', '-e', `${mc}^{commit}`]);
    return true;
  } catch { return false; }
}

/**
 * 仅取回远端合并提交对象（git fetch --no-tags origin <sha>）：只下载对象，
 * 不动本地分支、工作树与 main（PR 模式 watcher 本来就不 pull）。
 * 失败不抛 —— 调用方按「暂时无法验证」保留升格活跃态，等下一次重试。
 * @returns {{ok:boolean, fetched:boolean, reason?:string}}
 */
export function fetchCommitObject(dir, sha, { timeoutMs = 30000, pullRequestNumber = '' } = {}) {
  const mc = String(sha ?? '').trim();
  if (!SHA.test(mc)) return { ok: false, fetched: false, reason: 'mergeCommit 不是合法提交号' };
  if (hasCommitObject(dir, mc)) return { ok: true, fetched: false };
  // 远端 fetch 走 TLS 净化 + 显式 CA（#374）：继承 SSL_CERT_FILE 会让 openssl 后端报 trust anchors。
  const fetchRef = (ref) => execFileSync('git', [...gitTlsArgsFromEnv(), '--no-optional-locks', '-C', dir, 'fetch', '--no-tags', 'origin', ref], {
    encoding: 'utf8',
    stdio: GIT_STDIO,
    timeout: timeoutMs,
    windowsHide: true,
    env: childEnvWithoutTlsOverrides(),
  });
  try {
    fetchRef(mc);
  } catch (error) {
    // PR 头提交在 Rebase/分支删除后可能不按裸 sha 可取，但 GitHub 仍保留 refs/pull/<n>/head。
    const pr = String(pullRequestNumber ?? '').trim();
    if (!/^\d+$/.test(pr)) return { ok: false, fetched: false, reason: msgOf(error) || 'git fetch 失败' };
    try {
      fetchRef(`refs/pull/${pr}/head`);
    } catch (error2) {
      return { ok: false, fetched: false, reason: msgOf(error2) || msgOf(error) || 'git fetch 失败' };
    }
  }
  if (!hasCommitObject(dir, mc)) {
    return { ok: false, fetched: false, reason: 'git fetch 返回成功但对象仍不在本地' };
  }
  return { ok: true, fetched: true };
}

/**
 * 把合并提交的 post-merge 树落到临时目录（detached git worktree），给重放当可信规则根：
 * 升格校验必须对**已合入主干的那棵树**跑，不能拿旧本地 main 顶替（PR 模式本地不 pull）。
 * 只读该树，不碰任何分支；用完必须调 cleanup。
 * @returns {{ok:boolean, dir?:string, cleanup?:()=>void, reason?:string}}
 */
export function materializeCommitTree(dir, sha, { timeoutMs = 30000 } = {}) {
  const mc = String(sha ?? '').trim();
  if (!SHA.test(mc)) return { ok: false, reason: 'mergeCommit 不是合法提交号' };
  if (!hasCommitObject(dir, mc)) return { ok: false, reason: '合并提交对象不在本地，无法落盘合并树' };
  let tmp = '';
  try {
    tmp = mkdtempSync(join(tmpdir(), 'gate-merged-tree-'));
  } catch (error) {
    return { ok: false, reason: `临时目录创建失败（${msgOf(error)}）` };
  }
  const target = join(tmp, 'tree');
  try {
    execFileSync('git', ['--no-optional-locks', '-C', dir, 'worktree', 'add', '--detach', '--quiet', target, mc], {
      encoding: 'utf8',
      stdio: GIT_STDIO,
      timeout: timeoutMs,
      windowsHide: true,
    });
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    return { ok: false, reason: `合并提交树落盘失败（${msgOf(error)}）` };
  }
  const cleanup = () => {
    try {
      execFileSync('git', ['--no-optional-locks', '-C', dir, 'worktree', 'remove', '--force', target], {
        stdio: GIT_STDIO, timeout: timeoutMs, windowsHide: true,
      });
    } catch { /* 已不在登记里 */ }
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录清不掉不挡校验 */ }
    try {
      execFileSync('git', ['--no-optional-locks', '-C', dir, 'worktree', 'prune'], {
        stdio: GIT_STDIO, timeout: timeoutMs, windowsHide: true,
      });
    } catch { /* prune 失败不影响结果 */ }
  };
  return { ok: true, dir: target, cleanup };
}

/**
 * 升格写域按目标仓库**实际布局**派生（#327）：只声明真实存在的面，
 * 不是本仓的判据布局（缺 lib/constraint-defs*.js 或 lib/concerto-constraints.js）就 fail-closed。
 * @returns {{ok:boolean, scope?:string[], reason?:string}}
 */
export function promotionScopeFor(rootDir) {
  const root = String(rootDir ?? '').trim();
  if (!root) return { ok: false, reason: '没有可定位的仓库根' };
  const existsFile = (rel) => { try { return statSync(join(root, rel)).isFile(); } catch { return false; } };
  const existsDir = (rel) => { try { return statSync(join(root, rel)).isDirectory(); } catch { return false; } };
  let names = [];
  try { names = readdirSync(join(root, 'lib')); } catch { names = []; }
  const defFiles = names.filter((f) => /^constraint-defs.*\.js$/.test(f));
  if (!defFiles.length || !existsFile('lib/concerto-constraints.js')) {
    return {
      ok: false,
      reason: '目标仓库没有判据定义布局（缺 lib/constraint-defs*.js 或 lib/concerto-constraints.js）',
    };
  }
  const scope = [];
  if (existsFile('lib/constraint-defs.js')) scope.push('lib/constraint-defs.js');
  scope.push('lib/constraint-defs-*.js');
  scope.push('lib/concerto-constraints.js');
  if (existsFile('scripts/self-check-constraints.mjs')) scope.push('scripts/self-check-constraints.mjs');
  if (existsDir('test')) scope.push('test/**');
  if (existsDir('docs')) scope.push('docs/**');
  if (existsDir('changelog.d')) scope.push('changelog.d/**');
  return { ok: true, scope };
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await', 'default',
]);
const PUNCT_RE = /^(?:>>>=|===|!==|>>>|<<=|>>=|\*\*=|&&=|\|\|=|\?\?=|=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.|\+\+|--|<<|>>|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|\*\*|\.\.\.)/;
const IDENT_START = /[A-Za-z_$\u0080-\uffff]/;
const IDENT_PART = /[\w$\u0080-\uffff]/;

/**
 * JS 词法扫描（#327）：字符串/模板字符串（含 `${}` 嵌套表达式与注释）、正则字面量、
 * 行/块注释与空白全部按真实边界切分；注释/空白不进 token 流，字面量原样保留。
 * 模板里的 `${ … }` 表达式按代码扫描（内部注释/空白照常剔除），嵌套反引号不会失步。
 */
function lexDefSource(src) {
  const s = String(src ?? '');
  const n = s.length;
  const tokens = [];
  let i = 0;
  let lastToken = null;
  const push = (kind, text, start, end) => {
    tokens.push({ kind, text, start, end });
    lastToken = { kind, text };
  };
  const regexAllowed = () => {
    if (!lastToken) return true;
    if (lastToken.kind === 'ident') return REGEX_PREFIX_KEYWORDS.has(lastToken.text);
    if (lastToken.kind === 'punct') return ![')', ']', '}', '++', '--'].includes(lastToken.text);
    return false; // 数字/字符串/模板/正则之后是除号
  };
  const lexTemplate = () => {
    let chunk = '`';
    let chunkStart = i;
    i += 1;
    while (i < n) {
      const ch = s[i];
      if (ch === '\\') { chunk += ch + (s[i + 1] ?? ''); i += 2; continue; }
      if (ch === '`') {
        chunk += ch;
        i += 1;
        tokens.push({ kind: 'template', text: chunk, start: chunkStart, end: i });
        lastToken = { kind: 'template', text: '`' };
        return;
      }
      if (ch === '$' && s[i + 1] === '{') {
        chunk += '${';
        i += 2;
        tokens.push({ kind: 'template', text: chunk, start: chunkStart, end: i });
        lastToken = { kind: 'punct', text: '${' };
        lexCode(true);
        chunk = '';
        chunkStart = i;
        continue;
      }
      chunk += ch;
      i += 1;
    }
    if (chunk) tokens.push({ kind: 'template', text: chunk, start: chunkStart, end: i });
    lastToken = { kind: 'template', text: '`' };
  };
  const lexCode = (untilBrace) => {
    let depth = 0;
    while (i < n) {
      const ch = s[i];
      if (/\s/.test(ch)) { i += 1; continue; }
      if (ch === '/') {
        const next = s[i + 1];
        if (next === '/') {
          i += 2;
          while (i < n && s[i] !== '\n' && s[i] !== '\r') i += 1;
          continue;
        }
        if (next === '*') {
          i += 2;
          while (i < n && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
          i = Math.min(n, i + 2);
          continue;
        }
        if (regexAllowed()) {
          const start = i;
          let j = i + 1;
          let inClass = false;
          let closed = false;
          while (j < n) {
            const c = s[j];
            if (c === '\\') { j += 2; continue; }
            if (c === '[') inClass = true;
            else if (c === ']') inClass = false;
            else if (c === '/' && !inClass) { j += 1; closed = true; break; }
            else if (c === '\n' || c === '\r') break;
            j += 1;
          }
          if (closed) {
            while (j < n && /[a-z]/i.test(s[j])) j += 1;
            i = j;
            push('regex', s.slice(start, i), start, i);
            continue;
          }
          // 没闭合的 `/` 按除号处理，不吞后续代码
        }
        if (s[i + 1] === '=') { push('punct', '/=', i, i + 2); i += 2; } else { push('punct', '/', i, i + 1); i += 1; }
        continue;
      }
      if (ch === "'" || ch === '"') {
        const start = i;
        const quote = ch;
        i += 1;
        while (i < n) {
          const c = s[i];
          if (c === '\\') { i += 2; continue; }
          if (c === quote) { i += 1; break; }
          i += 1;
        }
        const end = Math.min(i, n);
        push('string', s.slice(start, end), start, end);
        continue;
      }
      if (ch === '`') { lexTemplate(); continue; }
      if (ch === '{') { depth += 1; push('punct', '{', i, i + 1); i += 1; continue; }
      if (ch === '}') {
        if (untilBrace && depth === 0) {
          tokens.push({ kind: 'template', text: '}', start: i, end: i + 1 });
          i += 1;
          return;
        }
        if (depth > 0) depth -= 1;
        push('punct', '}', i, i + 1);
        i += 1;
        continue;
      }
      if (IDENT_START.test(ch)) {
        const start = i;
        i += 1;
        while (i < n && IDENT_PART.test(s[i])) i += 1;
        push('ident', s.slice(start, i), start, i);
        continue;
      }
      if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(s[i + 1] ?? ''))) {
        const start = i;
        i += 1;
        while (i < n && /[\w.]/.test(s[i])) i += 1;
        push('number', s.slice(start, i), start, i);
        continue;
      }
      const pm = PUNCT_RE.exec(s.slice(i, i + 4));
      if (pm) { push('punct', pm[0], i, i + pm[0].length); i += pm[0].length; continue; }
      push('punct', ch, i, i + 1);
      i += 1;
    }
  };
  lexCode(false);
  return tokens;
}

/**
 * 判据定义文本的语义归一（#323 审校）：去掉注释与字符串外的空白，
 * 只加注释/调空白不再算「本单修改过该判据定义」。字符串/正则字面量原样保留。
 * #327：词法用 token 扫描，模板 `${}` 嵌套、正则起点按关键词判定，不再失步。
 */
export function normalizeDefText(text) {
  // 补分隔符保留 token 边界：直接拼接会把 `return x;` 与 `returnx;` 归一成同一个串。
  return lexDefSource(text).map((t) => t.text).join(' ');
}

/**
 * 内置判据定义文件：抽出 `id → 整段定义文本`。
 * 两种字形都认：2 空格缩进的 `{`…`},` 字面块（constraint-defs-core 等），
 * 以及 `def('id', …),` 调用块（constraint-defs-rules 的 17 条数据驱动判据）。
 */
export function defBlocksOf(text) {
  const src = String(text ?? '');
  const toks = lexDefSource(src);
  const out = new Map();
  // 从开括号扫到配对的闭括号（跳过字符串与注释，不依赖缩进）。
  const blockEnd = (openIdx) => {
    const open = src[openIdx];
    const close = open === '(' ? ')' : '}';
    let startTok = -1;
    for (let k = 0; k < toks.length; k += 1) {
      if (toks[k].start === openIdx) { startTok = k; break; }
      if (toks[k].start > openIdx) break;
    }
    if (startTok < 0) return -1;
    let depth = 0;
    for (let k = startTok; k < toks.length; k += 1) {
      const t = toks[k];
      if (t.kind !== 'punct') continue;
      if (t.text === open) depth += 1;
      else if (t.text === close) {
        depth -= 1;
        if (depth === 0) return t.end;
      }
    }
    return -1;
  };
  // 字面对象块：`{` 后（可跨行、可带注释）首个键是 id。
  for (const m of src.matchAll(/\{\s*(?:(?:\/\/[^\n]*\n|\r?\n)\s*)*id:\s*['"]([a-z0-9][a-z0-9_-]*)['"]/g)) {
    const id = m[1];
    if (out.has(id)) continue;
    const end = blockEnd(m.index);
    if (end > 0) out.set(id, src.slice(m.index, end));
  }
  // def('id', …) 调用块（constraint-defs-rules）。
  for (const m of src.matchAll(/\bdef\(\s*['"]([a-z0-9][a-z0-9_-]*)['"]/g)) {
    const id = m[1];
    if (out.has(id)) continue;
    const end = blockEnd(m.index + m[0].indexOf('('));
    if (end > 0) out.set(id, src.slice(m.index, end));
  }
  return out;
}

/** docs/constraints.md 表格：抽出 `id → 整行文本`。 */
export function docRowsOf(text) {
  const out = new Map();
  let idCol = null;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('|')) { idCol = null; continue; }
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (idCol === null) {
      idCol = cells.findIndex((c) => /^id$|^默认\s*id$|^条目$/i.test(c));
      continue;
    }
    if (idCol < 0) continue;
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
    const id = String(cells[idCol] ?? '').trim();
    if (!id || id.startsWith('_')) continue;
    out.set(id, cells.map((c) => c.replace(/\s+/g, ' ').trim()).join('|'));
  }
  return out;
}

export function gateDefsOf(text, path) {
  return path === DOC_PATH ? docRowsOf(text) : defBlocksOf(text);
}

const BRANCH_RE = /^(?![.-])[A-Za-z0-9._/-]+$/;

/** 两份 diff 的补丁指纹（git patch-id --stable）；读不出来返回空串（调用方 fail-closed）。 */
function patchIdOf(dir, a, b) {
  let diff;
  try {
    diff = git(dir, ['diff', a, b]);
  } catch { return ''; }
  if (!diff.trim()) return '';
  const res = spawnSync('git', ['patch-id', '--stable'], {
    input: diff, cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  if (res.status !== 0) return '';
  return String(res.stdout ?? '').trim().split(/\s+/)[0] ?? '';
}

/**
 * PR 的实际分叉点（fork）：不能信本地 baseBranch —— PR 模式本地 main 不 pull，
 * 远端主干前进后 merge-base(本地 main, head) 会落到旧 main，把别人在主干上的提交算进 PR。
 * 优先用合并当时 PR 的 base sha（gh baseRefOid，落账时写进台账），其次取远端基线分支最新 tip
 * （远端 tip 已含合并提交也没关系：merge-base(远端 tip, PR 头) 仍是 PR 原始分叉点）。
 */
function resolveFork(dir, head, { baseSha = '', baseBranch = '', timeoutMs = 30000 } = {}) {
  const base = String(baseSha ?? '').trim();
  if (SHA.test(base) && hasCommitObject(dir, base)) {
    try {
      const fork = git(dir, ['merge-base', base, head]).trim();
      if (fork) return { ok: true, fork };
    } catch (error) {
      return { ok: false, reason: `PR 基线 ${base} 解析不到与头提交的 merge-base（${msgOf(error)}）` };
    }
  }
  const branch = String(baseBranch ?? '').trim();
  if (!branch) return { ok: false, reason: '缺少 PR 基线分支，无法确定合并基线' };
  if (!BRANCH_RE.test(branch)) return { ok: false, reason: `PR 基线分支名不合法（${branch.slice(0, 60)}）` };
  const remoteRef = `refs/remotes/origin/${branch}`;
  try {
    // 分支名已过 BRANCH_RE 白名单；用字符串拼接而非模板插值（避免自指命中 shell-template-injection）。
    execFileSync('git', [...gitTlsArgsFromEnv(), '--no-optional-locks', '-C', dir, 'fetch', '--no-tags', 'origin', 'refs/heads/' + branch + ':' + remoteRef], {
      encoding: 'utf8', stdio: GIT_STDIO, timeout: timeoutMs, windowsHide: true,
      env: childEnvWithoutTlsOverrides(),
    });
  } catch (error) {
    // 没有 origin / 离线：不拿本地可能落后的分支猜，按待验证处理等下次重试。
    return { ok: false, reason: `PR 基线分支 ${branch} 取不到远端引用（${msgOf(error)}）` };
  }
  try {
    const fork = git(dir, ['merge-base', remoteRef, head]).trim();
    if (fork) return { ok: true, fork };
    return { ok: false, reason: `PR 基线分支 ${branch} 与头提交没有共同祖先` };
  } catch (error) {
    return { ok: false, reason: `PR 基线分支 ${branch} 解析不到与头提交的 merge-base（${msgOf(error)}）` };
  }
}

/**
 * 合并产出的判据归属基线：普通 merge / 单提交 PR 是 mc^1；
 * GitHub "Rebase and merge" 的多提交 PR，mc 是最后一条重放 commit，^1 只到前一条，
 * 必须回溯 N 条（N=PR 原提交数，按作者+标题对齐首父链）才是实际落点基线。
 * 基线不可靠（链对不上且不是 squash 的整段等价改动）一律返回 ok:false 走待验证，不猜 mc^1。
 */
function resolveProvenanceBase(dir, mc, { headSha = '', baseBranch = '', baseSha = '' } = {}) {
  const firstParent = () => {
    try {
      return { ok: true, base: git(dir, ['rev-parse', '--verify', `${mc}^1`]).trim() };
    } catch (error) {
      return { ok: false, reason: `mergeCommit ${mc} 解析不到第一父提交（${msgOf(error)}）` };
    }
  };
  const head = String(headSha ?? '').trim();
  if (!head) return firstParent();
  let parents;
  try {
    parents = git(dir, ['rev-list', '--parents', '-n', '1', mc]).trim().split(/\s+/).filter(Boolean);
  } catch { return firstParent(); }
  if (parents.length > 2) return firstParent(); // 真合并提交（--no-ff）：^1 就是基线，不需要 PR 头
  if (!SHA.test(head)) return { ok: false, reason: 'PR 头提交号不合法，无法确定合并基线' };
  if (!hasCommitObject(dir, head)) return { ok: false, reason: `PR 头提交 ${head} 不在本地，无法确定合并基线` };
  const forkRes = resolveFork(dir, head, { baseSha, baseBranch });
  if (!forkRes.ok) return forkRes;
  const fork = forkRes.fork;
  let prCommits;
  try {
    prCommits = git(dir, ['log', '--no-merges', '--reverse', '--format=%an|%ae|%s', `${fork}..${head}`])
      .split(/\r?\n/).filter(Boolean);
  } catch (error) {
    return { ok: false, reason: `PR 提交列表读不出来（${msgOf(error)}）` };
  }
  const fallback = firstParent();
  const n = prCommits.length;
  if (!fallback.ok || n <= 1) return fallback;
  let candidate;
  try { candidate = git(dir, ['rev-parse', '--verify', `${mc}~${n}`]).trim(); } catch { candidate = ''; }
  if (candidate) {
    let chain = [];
    try {
      chain = git(dir, ['log', '-n', String(n), '--first-parent', '--reverse', '--format=%an|%ae|%s', mc])
        .split(/\r?\n/).filter(Boolean);
    } catch { chain = []; }
    if (chain.length === n && chain.every((line, i) => line === prCommits[i])) return { ok: true, base: candidate };
  }
  // Squash 合并（多提交压成一条落到当前基线）：mc^1..mc 的整段改动与 PR 合计改动等价 → 基线就是 mc^1。
  const prPatch = patchIdOf(dir, fork, head);
  if (!prPatch) {
    return { ok: false, reason: `合并基线无法确定：PR 合计改动读不出补丁指纹（${n} 个提交）` };
  }
  if (prPatch === patchIdOf(dir, `${mc}^1`, mc)) return fallback;
  return {
    ok: false,
    reason: `合并基线无法确定：PR 有 ${n} 个提交，但首父链对不上且不是等价的 squash 改动（拒绝猜测基线）`,
  };
}

/**
 * 本升格单的合并提交新增/修改过定义的判据 id（严格 diff 口径）。
 * @returns {{ok:boolean, produced:string[], reason?:string}}
 */
export function gatesProducedByMerge(dir, mergeCommit, gateIds = [], opts = {}) {
  const wanted = [...new Set((Array.isArray(gateIds) ? gateIds : []).map((g) => String(g ?? '').trim()).filter(Boolean))];
  if (!wanted.length) return { ok: true, produced: [] };
  const mc = String(mergeCommit ?? '').trim();
  if (!SHA.test(mc)) return { ok: false, produced: [], reason: '升格单没有可核对的 mergeCommit' };
  const resolved = resolveProvenanceBase(dir, mc, opts);
  if (!resolved.ok) return { ok: false, produced: [], reason: resolved.reason };
  const base = resolved.base;
  let files;
  try {
    files = git(dir, ['diff', '--name-only', base, mc]).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch (error) {
    return { ok: false, produced: [], reason: `合并 diff 读不出来（${msgOf(error)}）` };
  }
  // docs/constraints.md 只是文档：修改既有行永不算「产出判据定义」（#323 审计）。
  const defFiles = files.filter((p) => isGateDefPath(p) && p !== DOC_PATH);
  if (!defFiles.length) return { ok: true, produced: [] };
  // 基线以 base 上**跨全部判据定义文件**的 id 集合为准：把既有定义搬家/复制到另一个文件，
  // 归一文本未变不得算产出（#323 审计）。
  let baseFiles;
  try {
    baseFiles = git(dir, ['ls-tree', '-r', '--name-only', base]).split(/\r?\n/).map((l) => l.trim())
      .filter((p) => p && isGateDefPath(p) && p !== DOC_PATH);
  } catch (error) {
    return { ok: false, produced: [], reason: `基线判据文件清单读不出来（${msgOf(error)}）` };
  }
  const baseDefs = new Map();
  for (const p of baseFiles) {
    for (const [id, text] of defBlocksOf(readAt(dir, base, p) ?? '')) {
      if (!baseDefs.has(id)) baseDefs.set(id, new Set());
      baseDefs.get(id).add(normalizeDefText(text));
    }
  }
  const afterDefs = new Map();
  for (const p of defFiles) {
    for (const [id, text] of defBlocksOf(readAt(dir, mc, p) ?? '')) {
      if (!afterDefs.has(id)) afterDefs.set(id, []);
      afterDefs.get(id).push(normalizeDefText(text));
    }
  }
  const produced = [];
  for (const id of wanted) {
    const after = afterDefs.get(id);
    if (!after?.length) continue;
    const old = baseDefs.get(id);
    if (!old || !old.size) { produced.push(id); continue; }
    if (after.some((text) => !old.has(text))) produced.push(id);
  }
  return { ok: true, produced };
}
