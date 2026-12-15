/**
 * constraint-util —— 判据引擎共用底层：git 封装、文件读取、小工具函数。
 * #107 从 lib/concerto-constraints.js 原样搬出（纯搬家、零行为变化），doc 块随函数走。
 * 设计纪律沿用：所有 git / 文件失败一律降级返回，不抛 —— 审计坏掉不能阻塞合并流程。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_EVIDENCE = 80;
const MAX_BUFFER = 32 * 1024 * 1024;

// 子进程 stdio：判据引擎要读 git 的输出，所以必然是管道。自检脚本的环境探针必须与执行
// 同一来源（scripts/self-check-constraints.mjs import 它）——两处靠约定对齐时，任一处改动
// 就静默破坏「探测镜像执行」的前提，受限环境会重新谎报（#85）。
export const GIT_STDIO = ['ignore', 'pipe', 'pipe'];

export function git(dir, args) {
  return execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    stdio: GIT_STDIO,
  });
}

export function msgOf(error) {
  const e = String(error?.stderr || error?.message || error);
  return e.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** 路径是否落在声明的写域内（前缀按目录边界算）。 */
export function inScope(path, scope) {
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

export function readAt(dir, rev, path) {
  if (!rev || rev === 'WORKTREE') {
    try { return readFileSync(join(dir, path), 'utf8'); } catch { return null; }
  }
  try { return git(dir, ['show', `${rev}:${path}`]); } catch { return null; }
}

export function parseJson(text) {
  if (text == null) return null;
  try { return JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { return null; }
}

export function depKeys(pkg) {
  const out = new Map();
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = pkg?.[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, version] of Object.entries(deps)) out.set(name, `${field}:${version}`);
  }
  return out;
}

export function hostOf(line) {
  const m = String(line).match(/https?:\/\/([^/'"`\s)]+)/i);
  return m ? m[1].toLowerCase() : null;
}

export function normalizeLevel(value) {
  const s = String(value ?? '').trim().toUpperCase();
  if (/\bFAIL\b/.test(s)) return 'FAIL';
  if (/\bWARN\b/.test(s)) return 'WARN';
  return null;
}

export function toList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value ?? '').split(/[,，]/).map((v) => v.trim()).filter(Boolean);
}
