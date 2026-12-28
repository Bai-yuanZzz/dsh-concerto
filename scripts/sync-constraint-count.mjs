#!/usr/bin/env node
/**
 * sync-constraint-count —— 把内置判据条数写进文档的标记区间（#407）。
 *
 * 条数是派生值，只该有一处算出来（`lib/constraint-defs.js` 的 `COUNT_SOURCES` = BUILTIN 与各模块的
 * length）。人只写标记：
 *     <!-- constraints:count -->41<!-- /constraints:count -->
 * 数字由本脚本重写；附录 A 缺的判据行也由本脚本按 defs 补（已有行一个字符都不动 —— 那些行带手写的
 * 已知上限）。
 *
 *   node scripts/sync-constraint-count.mjs          # 改盘（幂等：值对了一个字节都不写）
 *   node scripts/sync-constraint-count.mjs --check  # 只报不改，有问题 exit 1
 *
 * 幂等性也是验收标准：连跑两次，第二次零 diff。所以「值已经对了」就跳过写盘，不做无意义的重写。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILTIN, COUNT_SOURCES } from '../lib/constraint-defs.js';
import {
  APPENDIX_DOC, COUNT_KEYS, SYNC_COMMAND, appendMissingRows, appendixAnchorLine, applyCounts,
  countFiles, countProblems,
} from '../lib/constraint-count-sync.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');

const problems = [];
let rewritten = 0;
const files = countFiles(ROOT);

for (const path of files) {
  const abs = join(ROOT, ...path.split('/'));
  const before = readFileSync(abs, 'utf8');
  let text = before;

  if (path === APPENDIX_DOC) {
    const rows = appendMissingRows(text, BUILTIN);
    text = rows.text;
    if (rows.added.length && CHECK) {
      // --check 不写盘，但缺行必须算问题：否则 self-check 第 2 项会在附录缺行时照样 PASS。
      problems.push({
        path,
        line: appendixAnchorLine(before), // 指标题行，不指正文里那句「本文件附录 A」
        message: `附录 A 缺 ${rows.added.length} 行（${rows.added.join('、')}）—— 运行 \`${SYNC_COMMAND}\``,
      });
    } else if (rows.added.length) {
      console.log(`  ${path}：附录 A 补 ${rows.added.length} 行（${rows.added.join('、')}）`);
    }
  }

  let applied;
  try {
    applied = applyCounts(text, COUNT_SOURCES);
  } catch {
    // 未知标记键：本文件不重写，交给下面的 countProblems 按 unknown-key 带行号报出来。
    // 让它当场崩掉的话，`--check` 只剩一个 stack、没有 `- ` 条目，自检第 2 项会把仓库侧
    // 的真漂移误诊成「条数同步脚本没跑通」（#407 审校）。
    problems.push(...countProblems(path, before, COUNT_SOURCES));
    continue;
  }
  for (const c of applied.changes) console.log(`  ${path}:${c.line} 条数 ${c.from} → ${c.to}（${c.key}）`);
  text = applied.text;

  if (text !== before) {
    rewritten += 1;
    if (!CHECK) writeFileSync(abs, text, 'utf8');
  }
  // 写盘后按新内容对账；--check 就是拿盘上现状对账（过期的标记与手抄的条数都在这儿露出来）。
  problems.push(...countProblems(path, CHECK ? before : text, COUNT_SOURCES));
}

const summary = COUNT_KEYS.map((k) => `${k}=${COUNT_SOURCES[k]}`).join(' ');
console.log(`BUILTIN.length = ${COUNT_SOURCES.total}（${summary}）`);
console.log(`扫描 ${files.length} 个文件；${CHECK ? '应改写' : '已改写'} ${rewritten} 个；问题 ${problems.length} 处`);

if (problems.length) {
  for (const p of problems) console.log(`- ${p.path}:${p.line} ${p.message}`);
  console.log(`\nFAIL：条数没对上。修法：\`${CHECK ? SYNC_COMMAND : 'node scripts/sync-constraint-count.mjs'}\` 之后再跑一遍。`);
  process.exitCode = 1;
} else {
  console.log(CHECK ? 'PASS：标记区间与 BUILTIN 同源，没有手抄的条数' : 'PASS：条数已同步');
}
