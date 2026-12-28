/**
 * constraint-defs —— 内置判据总表（#107 拆分后的汇总层）。
 * 实现分六份：constraint-defs-core.js（文件型/依赖型/内容型 13 条）、
 * constraint-defs-injection.js（注入类、闸自守类与读状态 fail-open 类 5 条）、
 * constraint-defs-changelog.js（CHANGELOG 载体类 4 条，#139/#162/#259/#404）、
 * constraint-defs-blame.js（闸码归因登记自查 1 条，#142）与
 * constraint-defs-docs.js（文档行号基准 2 条，#235）、
 * constraint-defs-rules.js（档② 规则落成机器判据 17 条，#280，全部 WARN）。顺序保持原 DEFS 的先后，
 * 后加的条目追加在尾部（分类条数由 test/constraints-count-drift.test.mjs 守）。
 */
import { DEFS_CORE } from './constraint-defs-core.js';
import { INJECTION_DEFS } from './constraint-defs-injection.js';
import { CHANGELOG_DEFS } from './constraint-defs-changelog.js';
import { BLAME_DEFS } from './constraint-defs-blame.js';
import { DOCS_DEFS } from './constraint-defs-docs.js';
import { RULES_DEFS } from './constraint-defs-rules.js';

const DEFS = [...DEFS_CORE, ...INJECTION_DEFS, ...CHANGELOG_DEFS, ...BLAME_DEFS, ...DOCS_DEFS, ...RULES_DEFS];

export const DEF_BY_ID = new Map(DEFS.map((d) => [d.id, d]));

/** 内置 42 条（checkDiff 用 id 找 run；条数注释由 test/constraints-count-drift.test.mjs 守）。 */
export const BUILTIN = DEFS.map(({ run, ...rest }) => Object.freeze({
  ...rest,
  source: 'builtin',
}));
