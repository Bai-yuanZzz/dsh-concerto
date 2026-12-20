/**
 * concerto-gate-provenance —— 升格合并产出判据的归属核对（#323）。
 *
 * 升格单合并落地回填 promotion.gateIds 时，只认本升格单合并提交里**新增或修改过定义**的判据：
 * 报告里写一个既有内置判据的 id 不算产出。只看 git diff 与定义文件文本，失败一律 fail-closed。
 */
import { git, readAt, msgOf } from './constraint-util.js';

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

/** 内置判据定义文件：抽出 `id → 整段定义文本`（条目在 2 空格缩进处 `{` 开、`},` 收）。 */
export function defBlocksOf(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = new Map();
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (start < 0) {
      if (/^  \{\s*$/.test(lines[i])) start = i;
      continue;
    }
    if (/^  \},?\s*$/.test(lines[i])) {
      const block = lines.slice(start, i + 1).join('\n');
      const m = block.match(/^\s*id:\s*['"]([a-z0-9][a-z0-9_-]*)['"]/m);
      if (m && !out.has(m[1])) out.set(m[1], block);
      start = -1;
    }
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
    out.set(id, line);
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
  const defFiles = files.filter(isGateDefPath);
  const produced = [];
  for (const p of defFiles) {
    const before = gateDefsOf(readAt(dir, base, p) ?? '', p);
    const after = gateDefsOf(readAt(dir, mc, p) ?? '', p);
    for (const id of wanted) {
      if (produced.includes(id)) continue;
      const now = after.get(id);
      if (now != null && before.get(id) !== now) produced.push(id);
    }
  }
  return { ok: true, produced };
}
