/**
 * concerto-gate-provenance —— 升格合并产出判据的归属核对（#323）。
 *
 * 升格单合并落地回填 promotion.gateIds 时，只认本升格单合并提交里**新增或修改过定义**的判据：
 * 报告里写一个既有内置判据的 id 不算产出。只看 git diff 与定义文件文本，失败一律 fail-closed。
 */
import { execFileSync } from 'node:child_process';
import { git, readAt, msgOf, GIT_STDIO } from './constraint-util.js';

const DOC_PATH = 'docs/constraints.md';
/** 判据定义文件口径（#323）：升格写域与归属核对共用一份，壳文件（barrel / 自检脚本）也算。 */
const GATE_DEF_FILES = [
  'lib/constraint-defs.js',
  'lib/constraint-defs-*.js',
  'lib/concerto-constraints.js',
  'scripts/self-check-constraints.mjs',
  DOC_PATH,
];
export const PROMOTE_SCOPE = [
  ...GATE_DEF_FILES.filter((p) => p !== DOC_PATH),
  'test/**',
  'docs/**',
  'changelog.d/**',
];
const GATE_DEF_RES = GATE_DEF_FILES.map((p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`));
const isGateDefPath = (p) => GATE_DEF_RES.some((re) => re.test(p));
const SHA = /^[0-9a-f]{7,40}$/i;

/**
 * 本地对象库有没有这个提交（PR 模式远端合并在册的 sha 本地通常没有对象；本地合并的都有）。
 */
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
 * 不动本地分支、工作树与 main（PR 模式 watcher 本来就不 pull，见 lib/watcher-sync.js:47-50）。
 * 失败不抛 —— 调用方按「暂时无法验证」保留升格活跃态，等下一次重试。
 * @returns {{ok:boolean, fetched:boolean, reason?:string}}
 */
export function fetchCommitObject(dir, sha, { timeoutMs = 30000 } = {}) {
  const mc = String(sha ?? '').trim();
  if (!SHA.test(mc)) return { ok: false, fetched: false, reason: 'mergeCommit 不是合法提交号' };
  if (hasCommitObject(dir, mc)) return { ok: true, fetched: false };
  try {
    execFileSync('git', ['--no-optional-locks', '-C', dir, 'fetch', '--no-tags', 'origin', mc], {
      encoding: 'utf8',
      stdio: GIT_STDIO,
      timeout: timeoutMs,
      windowsHide: true,
    });
  } catch (error) {
    return { ok: false, fetched: false, reason: msgOf(error) || 'git fetch 失败' };
  }
  if (!hasCommitObject(dir, mc)) {
    return { ok: false, fetched: false, reason: 'git fetch 返回成功但对象仍不在本地' };
  }
  return { ok: true, fetched: true };
}

/**
 * 判据定义文本的语义归一（#323 审校）：去掉注释与字符串外的空白，
 * 只加注释/调空白不再算「本单修改过该判据定义」。字符串/正则字面量原样保留。
 */
export function normalizeDefText(text) {
  const src = String(text ?? '');
  let out = '';
  let mode = null;
  let inClass = false;
  let prev = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (mode === 'regex') {
      out += ch;
      if (ch === '\\') { out += next ?? ''; i += 1; continue; }
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) { mode = null; prev = ')'; }
      continue;
    }
    if (mode === '//') {
      if (ch === '\n') { mode = null; prev = ''; }
      continue;
    }
    if (mode === '/*') {
      if (ch === '*' && next === '/') { mode = null; i += 1; }
      continue;
    }
    if (mode) {
      out += ch;
      if (ch === '\\') { out += next ?? ''; i += 1; continue; }
      if (ch === mode) { mode = null; prev = ')'; }
      continue;
    }
    if (ch === '/' && next === '/') { mode = '//'; i += 1; continue; }
    if (ch === '/' && next === '*') { mode = '/*'; i += 1; continue; }
    if (ch === '/' && !/[\w)\]}]/.test(prev)) { mode = 'regex'; inClass = false; out += ch; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { mode = ch; out += ch; prev = ch; continue; }
    if (/\s/.test(ch)) continue;
    out += ch;
    prev = ch;
  }
  return out;
}

/**
 * 内置判据定义文件：抽出 `id → 整段定义文本`。
 * 两种字形都认：2 空格缩进的 `{`…`},` 字面块（constraint-defs-core 等），
 * 以及 `def('id', …),` 调用块（constraint-defs-rules 的 17 条数据驱动判据）。
 */
export function defBlocksOf(text) {
  const src = String(text ?? '');
  const out = new Map();
  // 从开括号扫到配对的闭括号（跳过字符串与注释，不依赖缩进）。
  const blockEnd = (openIdx) => {
    const open = src[openIdx];
    const close = open === '(' ? ')' : '}';
    let depth = 0;
    let mode = null;
    let inClass = false;
    let prev = '';
    for (let i = openIdx; i < src.length; i += 1) {
      const ch = src[i];
      const next = src[i + 1];
      if (mode === 'regex') {
        if (ch === '\\') i += 1;
        else if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) { mode = null; prev = ')'; }
        continue;
      }
      if (mode) {
        if (mode === '//' && ch === '\n') mode = null;
        else if (mode === '/*' && ch === '*' && next === '/') { mode = null; i += 1; }
        else if (mode !== '//' && mode !== '/*' && ch === '\\') i += 1;
        else if (mode === ch) { mode = null; prev = ')'; }
        if (!mode && ch === '\n') prev = '';
        continue;
      }
      if (ch === '/' && next === '/') { mode = '//'; i += 1; continue; }
      if (ch === '/' && next === '*') { mode = '/*'; i += 1; continue; }
      if (ch === '/' && !/[\w)\]}]/.test(prev)) { mode = 'regex'; inClass = false; continue; }
      if (ch === "'" || ch === '"' || ch === '`') { mode = ch; continue; }
      if (ch === open) depth += 1;
      else if (ch === close) {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
      if (!/\s/.test(ch)) prev = ch;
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

/**
 * 本升格单的合并提交新增/修改过定义的判据 id（严格 diff 口径）。
 * @returns {{ok:boolean, produced:string[], reason?:string}}
 */
export function gatesProducedByMerge(dir, mergeCommit, gateIds = []) {
  const wanted = [...new Set((Array.isArray(gateIds) ? gateIds : []).map((g) => String(g ?? '').trim()).filter(Boolean))];
  if (!wanted.length) return { ok: true, produced: [] };
  const mc = String(mergeCommit ?? '').trim();
  if (!SHA.test(mc)) return { ok: false, produced: [], reason: '升格单没有可核对的 mergeCommit' };
  let base;
  try {
    base = git(dir, ['rev-parse', '--verify', `${mc}^1`]).trim();
  } catch (error) {
    return { ok: false, produced: [], reason: `mergeCommit ${mc} 解析不到第一父提交（${msgOf(error)}）` };
  }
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
