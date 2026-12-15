/**
 * constraint-load —— 三层判据加载与合并（#107 从 lib/concerto-constraints.js 原样搬出，
 * 纯搬家、零行为变化，doc 块随函数走）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRules } from './concerto-rules.js';
import { BUILTIN, DEF_BY_ID } from './constraint-defs.js';
import { msgOf, normalizeLevel } from './constraint-util.js';

const COLUMN_ALIASES = [
  ['id', /^id$|^默认\s*id$|^条目$/i],
  ['level', /^level$|层级|级别|^改成$/i],
  ['when', /^when$|^判据$|条件|何时/],
  ['check', /^check$|检查|说明|为什么|原因/],
  ['action', /^action$|动作|处置/],
];

/** 解析 docs/constraints.md 的表格；解析不了就返回空 + warnings，绝不抛。 */
export function parseConstraintsMarkdown(text) {
  const items = [];
  const warnings = [];
  let columns = null;
  for (const raw of String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('|')) { columns = null; continue; }
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (!columns) {
      const mapped = [];
      cells.forEach((cell, idx) => {
        const hit = COLUMN_ALIASES.find(([, re]) => re.test(cell));
        if (hit) mapped[idx] = hit[0];
      });
      if (!mapped.includes('id')) {
        warnings.push(`constraints.md 表格缺少 id 列，已忽略：${line.slice(0, 60)}`);
        continue;
      }
      columns = mapped;
      continue;
    }
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
    const rec = {};
    cells.forEach((cell, idx) => { if (columns[idx]) rec[columns[idx]] = cell; });
    const id = String(rec.id ?? '').trim();
    if (!id || id.startsWith('_') || /[\u4e00-\u9fa5]/.test(id)) continue;
    const level = normalizeLevel(rec.level);
    items.push({
      id,
      level: level ?? 'WARN',
      when: rec.when || rec.check || id,
      check: rec.check || '',
      action: rec.action || '',
      source: 'project',
    });
  }
  return { items, warnings };
}

/** 合并同一 id：后者覆盖 level / action（及非空的 when / check），但 fixed 的内置判据不吃 level。 */
function mergeInto(map, item) {
  const prev = map.get(item.id);
  if (!prev) { map.set(item.id, { ...item }); return; }
  map.set(item.id, {
    ...prev,
    level: prev.fixed ? prev.level : (item.level ?? prev.level),
    action: item.action || prev.action,
    when: item.when || prev.when,
    check: item.check || prev.check,
    source: item.source ?? prev.source,
  });
}

/**
 * 三层判据合并。
 * @param {string} root 仓库根
 * @returns {{items:Array, warnings:string[]}}
 */
export function loadConstraints(root) {
  const warnings = [];
  const map = new Map();
  for (const c of BUILTIN) map.set(c.id, { ...c });

  const mdPath = join(root, 'docs', 'constraints.md');
  if (existsSync(mdPath)) {
    try {
      const parsed = parseConstraintsMarkdown(readFileSync(mdPath, 'utf8'));
      warnings.push(...parsed.warnings);
      for (const item of parsed.items) mergeInto(map, item);
    } catch (error) {
      warnings.push(`docs/constraints.md 解析失败，已忽略（${msgOf(error)}）`);
    }
  }

  try {
    const { rules } = loadRules(root);
    for (const rule of rules) {
      const spec = rule?.constraint;
      if (!spec || !spec.id) continue;
      const id = String(spec.id).trim();
      const builtin = DEF_BY_ID.get(id);
      mergeInto(map, {
        id,
        // #279：id 命中内置判据就交给 def.run（level/when/check 留它自己的描述，
        // 否则一条 @gate:shell-template-injection 会把 FAIL 降成 WARN）；
        // 自定义 id 才把 spec.regex（缺省是规则文本）当正则扫 diff，并给独立 level/action。
        ...(builtin ? {} : {
          level: normalizeLevel(spec.level) ?? 'WARN',
          when: String(spec.regex ?? rule.text ?? id),
          check: '规则文本作正则扫 + 行',
          action: '记录并决定是否打回',
          regex: true,
        }),
        source: 'rule',
      });
    }
  } catch (error) {
    warnings.push(`rules.json 读取失败，已忽略（${msgOf(error)}）`);
  }

  return { items: Array.from(map.values()), warnings };
}

/** 供 `concerto action=rule list` 复用的规则读取（不重写 rules.json 逻辑）。 */
export function listRulesForConstraints(root) {
  try { return loadRules(root); } catch (error) {
    return { version: 0, rules: [], updatedAt: '', error: msgOf(error) };
  }
}
