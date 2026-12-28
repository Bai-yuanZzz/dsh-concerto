/**
 * concerto-constraints —— 审计判据引擎（纯函数层，不依赖模型）。
 *
 * 三层判据合并成一个数组，后面的可以覆盖前面的 level/action：
 *   1. 内置 <!-- constraints:count -->40<!-- /constraints:count --> 条（BUILTIN，随插件版本走；数字由 `npm run sync:constraints` 写）
 *   2. 项目层 <repo>/docs/constraints.md（Markdown 表格，解析失败降级忽略）
 *   3. 规则层 <repo>/.Concerto/memory/rules.json 里带 constraint:{id,level} 的规则
 *
 * 设计纪律：所有 git / 文件失败一律降级返回，不抛 —— 审计坏掉不能阻塞合并流程。
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 *
 * #107 拆分：本文件是对外 barrel，只重导出既有名字、不改任何调用方 import。实现按职责住进：
 *   - lib/constraint-util.js（git/文件/小工具）
 *   - lib/constraint-shell-scan.js（shell-template-injection 判定零件）
 *   - lib/constraint-defs-core.js / -injection.js / -changelog.js / -blame.js（内置判据，经
 *     lib/constraint-defs.js 汇总成 DEFS/DEF_BY_ID/BUILTIN）
 *   - lib/constraint-load.js（三层判据加载合并）
 *   - lib/constraint-diff.js（diff 采集）
 *   - lib/constraint-engine.js（checkDiff/formatReport）
 *   - lib/constraint-demo.js（demo 自检）
 */
export { GIT_STDIO } from './constraint-util.js';
export { BUILTIN } from './constraint-defs.js';
export { parseConstraintsMarkdown, loadConstraints, listRulesForConstraints } from './constraint-load.js';
export { collectDiff } from './constraint-diff.js';
export { checkDiff, formatReport } from './constraint-engine.js';

import { runDemo } from './constraint-demo.js';

if (process.argv[1]?.endsWith('concerto-constraints.js')) {
  try {
    runDemo();
  } catch (error) {
    console.error(`constraints demo FAIL: ${error?.message ?? error}`);
    process.exit(1);
  }
}
