#!/usr/bin/env node
/**
 * #330 审计任务书的判据入口：argv = 副本路径、写域 CSV、声明删除 CSV。
 * 任务书直接调这个真实文件，不再把脚本内联成 base64 —— 内联脚本会与仓库源码脱节，
 * 提示词/代码一处改了另一处没改就会在用到时 ReferenceError。
 */
const mod = await import(new URL('./concerto-constraints.js', import.meta.url).href);
const [wt, scopeCsv, delCsv] = process.argv.slice(2);
const csv = (s) => String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean);
if (!wt) {
  process.stderr.write('用法：node constraint-audit-cli.mjs <副本路径> <写域CSV> <声明删除CSV>\n');
  process.exitCode = 1;
} else {
  const result = mod.checkDiff(wt, { scope: csv(scopeCsv), declaredDeletes: csv(delCsv) });
  console.log(mod.formatReport(result));
}
