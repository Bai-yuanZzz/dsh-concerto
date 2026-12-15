/**
 * constraint-engine —— 判定与报告（#107 从 lib/concerto-constraints.js 原样搬出，
 * 纯搬家、零行为变化，doc 块随函数走）。
 */
import { DEF_BY_ID } from './constraint-defs.js';
import { loadConstraints } from './constraint-load.js';
import { collectDiff, resolveBase } from './constraint-diff.js';
import { MAX_EVIDENCE, msgOf, normalizeLevel, toList } from './constraint-util.js';

/**
 * @param {string} dir
 * @param {{scope?:string[]|string, declaredDeletes?:string[]|string,
 *          base?:string, head?:string, constraints?:Array}} [opts]
 * @returns {{verdict:'PASS'|'FAIL'|'WARN'|'UNKNOWN', reason?:string, hits:Array, warnings:string[], tableSource?:string}}
 *
 * 判据的 `run(ctx)` 返回命中数组；判不了时置 `ctx.unknown = '原因'`（如 #209 归因闭集读不出），
 * 整轮 verdict 落 UNKNOWN 而不是 PASS —— 判不了 ≠ 通过，合并闸按 `CONSTRAINT_UNVERIFIED` 拒。
 */
export function checkDiff(dir, opts = {}) {
  const warnings = [];
  let constraints = opts.constraints;
  if (!Array.isArray(constraints)) {
    const loaded = loadConstraints(dir);
    constraints = loaded.items;
    warnings.push(...loaded.warnings);
  }

  const diff = collectDiff(dir, { base: opts.base, head: opts.head });
  if (diff.error) {
    // 「判不了」不等于「没问题」：git 跑不动（EPERM/ENOENT/非零退出）时给 UNKNOWN，
    // 由调用方决定要不要拒。降级成 WARN 等于让沙箱里的 EPERM 换来一张通行证。
    return {
      verdict: 'UNKNOWN',
      reason: diff.error,
      hits: [],
      warnings: [...warnings, `git diff 跑不动，本次判不了：${diff.error}`],
    };
  }

  const scope = toList(opts.scope);
  if (!scope.length) warnings.push('未给 write_scope，跳过 outside-write-scope');
  if (!diff.files.length) {
    warnings.push('diff 为空：baseline/head 可能选错，本次审计不具判定力（默认基线已取 main 的 merge-base）');
  }
  const ctx = {
    dir,
    diff,
    scope,
    declared: toList(opts.declaredDeletes),
    base: resolveBase(dir, opts.base),
    head: String(opts.head ?? 'WORKTREE') || 'WORKTREE',
    warnings,
  };

  const hits = [];
  const skipped = new Set();
  for (const item of constraints) {
    if (!item?.id) continue;
    const def = DEF_BY_ID.get(item.id);
    let found = [];
    if (def) {
      try { found = def.run(ctx) ?? []; } catch (error) {
        warnings.push(`判据 ${item.id} 判定异常，已跳过（${msgOf(error)}）`);
      }
    } else if (item.regex && item.when) {
      let re;
      try { re = new RegExp(item.when, 'i'); } catch { skipped.add(item.id); continue; }
      found = ctx.diff.addedAt
        .filter((a) => re.test(a.text))
        .map((a) => ({ path: a.path, line: a.line, evidence: a.text.trim() }));
    } else {
      skipped.add(item.id);
      continue;
    }
    const level = normalizeLevel(item.level) ?? 'WARN';
    for (const hit of found) hits.push({ id: item.id, level, ...hit });
  }
  if (skipped.size) warnings.push(`以下自定义判据没有机器实现，已跳过：${Array.from(skipped).join('、')}`);

  // 判据自己报「判不了」（如 #209 归因闭集读不出）：整轮 UNKNOWN，命中照返回但不改判成 PASS。
  // #217：`tableSource`（`tree:<sha>` / `merge:<mergeHead>..<head>` / `host:<startedAt>`）由 blame-code-mapped 写进 ctx ——
  // 同一棵树能因「从哪跑」给出相反 verdict，回执必须说清用的是哪份归因表。
  const extra = ctx.tableSource ? { tableSource: ctx.tableSource } : {};
  if (ctx.unknown) return { verdict: 'UNKNOWN', reason: String(ctx.unknown), hits, warnings, ...extra };

  const verdict = hits.some((h) => h.level === 'FAIL')
    ? 'FAIL'
    : hits.some((h) => h.level === 'WARN') ? 'WARN' : 'PASS';
  return { verdict, hits, warnings, ...extra };
}

/** 给人看的多行文本：命中逐行，最后一行固定 `VERDICT: …`。 */
export function formatReport(result) {
  const lines = [];
  if (result?.reason) lines.push(`> 判不了的原因：${result.reason}`);
  for (const w of result?.warnings ?? []) lines.push(`> ! ${w}`);
  for (const hit of result?.hits ?? []) {
    const loc = hit.path ? `${hit.path}${hit.line ? `:${hit.line}` : ''}` : '';
    const evidence = String(hit.evidence ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_EVIDENCE);
    lines.push(`- ${hit.id} ${hit.level} ${loc} — ${evidence}`);
  }
  // #217：判据用哪份归因表判的 —— 跟 verdict 贴在一起，别让人从「从哪里跑」倒推。
  if (result?.tableSource) lines.push(`表源: ${result.tableSource}`);
  lines.push(`VERDICT: ${result?.verdict ?? 'PASS'}`);
  return lines.join('\n');
}
