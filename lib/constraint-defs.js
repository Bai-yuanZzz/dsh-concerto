/**
 * constraint-defs —— 内置判据总表（#107 拆分后的汇总层）。
 * 实现分六份：constraint-defs-core.js（文件型/依赖型/内容型 <!-- constraints:count:core -->12<!-- /constraints:count --> 条）、
 * constraint-defs-injection.js（注入类、闸自守类与读状态 fail-open 类 <!-- constraints:count:injection -->5<!-- /constraints:count --> 条）、
 * constraint-defs-changelog.js（CHANGELOG 载体类 <!-- constraints:count:changelog -->4<!-- /constraints:count --> 条，#139/#162/#259/#404）、
 * constraint-defs-blame.js（闸码归因登记自查 <!-- constraints:count:blame -->1<!-- /constraints:count --> 条，#142）与
 * constraint-defs-docs.js（文档行号基准 <!-- constraints:count:docs -->2<!-- /constraints:count --> 条，#235）、
 * constraint-defs-rules.js（档② 规则落成机器判据 <!-- constraints:count:rules -->17<!-- /constraints:count --> 条，#280，全部 WARN）。顺序保持原 DEFS 的先后，
 * 后加的条目追加在尾部（这些数字由 `npm run sync:constraints` 重写，别手改）。
 */
import { DEFS_CORE } from './constraint-defs-core.js';
import { INJECTION_DEFS } from './constraint-defs-injection.js';
import { CHANGELOG_DEFS } from './constraint-defs-changelog.js';
import { BLAME_DEFS } from './constraint-defs-blame.js';
import { DOCS_DEFS } from './constraint-defs-docs.js';
import { RULES_DEFS } from './constraint-defs-rules.js';

const DEFS = [...DEFS_CORE, ...INJECTION_DEFS, ...CHANGELOG_DEFS, ...BLAME_DEFS, ...DOCS_DEFS, ...RULES_DEFS];

export const DEF_BY_ID = new Map(DEFS.map((d) => [d.id, d]));

/** 内置 <!-- constraints:count -->41<!-- /constraints:count --> 条（checkDiff 用 id 找 run；数字由 `npm run sync:constraints` 写）。 */
export const BUILTIN = DEFS.map(({ run, ...rest }) => Object.freeze({
  ...rest,
  source: 'builtin',
}));

/**
 * 条数标记的取值来源（#407）：条数只有这一处算出来，文档与注释靠
 * `scripts/sync-constraint-count.mjs` 同步进 `<!-- constraints:count[:键] -->` 区间。
 * 加一条判据 = 往 DEFS 里加一条 + 跑一次脚本，不用再去 10 个文件里改数字。
 */
export const COUNT_SOURCES = Object.freeze({
  total: BUILTIN.length,
  core: DEFS_CORE.length,
  injection: INJECTION_DEFS.length,
  changelog: CHANGELOG_DEFS.length,
  blame: BLAME_DEFS.length,
  docs: DOCS_DEFS.length,
  rules: RULES_DEFS.length,
});
