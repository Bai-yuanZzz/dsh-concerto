#!/usr/bin/env node
// #403 判据压测：把整仓当「全新增行」跑一次引擎，只报 path-cmp-unnormalized。
//
// 为什么要有它：这条判据的误报数只能在同一份文件集上比较（前面几轮报告里写死了「116178 行 / 6 条」，
// 谁都无法复现）。这里把文件集固化成一个动作：复制本仓（跳过依赖/工作区目录）进临时 git 仓、
// 不 commit → 每个文件都是未跟踪 = 全新增行，再跑盘上的判据引擎。
//
//   node scripts/stress-path-cmp.mjs
//
// 输出：文件数 / 新增行数 / verdict / 每条命中 / 命中总数。数字随工作区状态变，所以只登记
// 「这一次跑出来是多少」，不写进任何判据口径。
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 与 scripts/self-check-constraints.mjs 的 SKIP_DIRS 同口径：依赖、构建产物、工作区状态都不算源码。
const SKIP_DIRS = new Set(['.git', '.coordinate', '.Concerto', 'node_modules', 'dist', 'coverage', '.vite', '.released']);
const ID = 'path-cmp-unnormalized';

const tmp = mkdtempSync(join(tmpdir(), 'stress-path-cmp-'));
/** 从本仓复制进临时仓（`rel` 是仓库内相对路径，正斜杠/反斜杠由 join 归一）。 */
function copy(rel = '') {
  for (const name of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
    if (SKIP_DIRS.has(name.name)) continue;
    const path = join(rel, name.name);
    if (name.isDirectory()) { mkdirSync(join(tmp, path), { recursive: true }); copy(path); }
    else copyFileSync(join(ROOT, path), join(tmp, path));
  }
}
try {
  copy();
  const git = (...args) => execFileSync('git', ['-C', tmp, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'stress@local');
  git('config', 'user.name', 'stress');
  git('commit', '-q', '--allow-empty', '-m', 'base');

  const load = (rel) => import(pathToFileURL(join(ROOT, 'lib', rel)).href);
  const { collectDiff } = await load('constraint-diff.js');
  const { BUILTIN } = await load('constraint-defs.js');
  const { checkDiff } = await load('constraint-engine.js');

  const diff = collectDiff(tmp, {});
  const result = checkDiff(tmp, { scope: ['**'], constraints: BUILTIN });
  const hits = result.hits.filter((h) => h.id === ID);
  console.log(`文件 ${diff.files.length} / 新增行 ${diff.addedAt.length} / verdict ${result.verdict}`);
  for (const h of hits) console.log(`  ${h.path}:${h.line} — ${h.evidence}`);
  console.log(`${ID} ${hits.length} 条`);
  // 判据扫到自己测试夹克的字符串字面量 = codeOnly 又把插值里的串当代码（#403 返工的反证）。
  const self = hits.filter((h) => h.path.startsWith('test/constraint-path-cmp.test.mjs'));
  if (self.length) {
    console.error(`\nFAIL：判据在自己测试文件上误报 ${self.length} 条（codeOnly 的模板插值没剥干净）`);
    process.exitCode = 1;
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
