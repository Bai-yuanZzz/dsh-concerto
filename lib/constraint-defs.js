/**
 * constraint-defs —— 内置判据总表（#107 拆分后的汇总层）。
 * 实现分两份：constraint-defs-core.js（文件型/依赖型/内容型 11 条）与
 * constraint-defs-injection.js（注入类与闸自守类 3 条）。顺序保持原 DEFS 的先后，
 * 纯搬家、零行为变化。
 */
import { DEFS_CORE } from './constraint-defs-core.js';
import { INJECTION_DEFS } from './constraint-defs-injection.js';

const DEFS = [...DEFS_CORE, ...INJECTION_DEFS];

export const DEF_BY_ID = new Map(DEFS.map((d) => [d.id, d]));

/** 内置 14 条（checkDiff 用 id 找 run）。 */
export const BUILTIN = DEFS.map(({ run, ...rest }) => Object.freeze({
  ...rest,
  source: 'builtin',
}));
