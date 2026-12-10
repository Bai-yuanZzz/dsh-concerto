/**
 * constraint-defs-docs —— 文档类判据（#235）。
 * 判定零件在 lib/constraint-doc-line-ref.js（纯函数、可单测），这里只负责接 diff 与 git。
 */
import { checkDocLineRefBasis } from './constraint-doc-line-ref.js';
import { git, readAt } from './constraint-util.js';

const SHA = /^[0-9a-f]{7,40}$/i;

/**
 * 期望基准 sha = 基线与 head 的 merge-base。
 * checkDiff 默认的 ctx.base 已经是 `git merge-base main HEAD`（resolveBase），直接用；
 * 显式传了 ref 的（code_constraints base=…）在这里现算一次，传的已是 sha 就不必再问 git。
 * 取不到返回 null —— 判不了 ≠ 通过，由 run() 留告警。
 */
function baseShaOf(ctx) {
  const base = String(ctx.base ?? '').trim();
  if (!base) return null;
  if (SHA.test(base)) return base.toLowerCase();
  const head = !ctx.head || ctx.head === 'WORKTREE' ? 'HEAD' : String(ctx.head);
  try { return git(ctx.dir, ['merge-base', base, head]).trim().toLowerCase() || null; } catch { return null; }
}

export const DOCS_DEFS = [
  {
    id: 'doc-line-ref-basis',
    level: 'FAIL',
    when: '改动的 .md 里写了 `path:line` 引用，却没带「按 main <sha> 取」基准 banner，或 banner 的 sha 不是本条基线的 merge-base',
    check: '只看本次 diff 改动的 .md（新增/修改；删除不算），命中 `path:line` 才判；期望 sha 取 `git merge-base <基线> <head>`，'
      + 'banner 正则 `按\\s*(?:main\\s*)?([0-9a-f]{7,40})\\s*取`，短 sha 按前缀比。存档文档（`docs/review-*.md`、'
      + '`docs/implementation-plan.md`）只要求 banner 存在、不比对 sha。取不到 merge-base 时留告警（判不了 ≠ 通过）。'
      + '已知上限：不解析行号是否真指向某个函数（做不到）；只扫改动文件、不扫存量（全仓 500+ 处引用会把闸变噪音）',
    action: '打回：在文档文首写「按 main <merge-base sha> 取」，或把引用改到当前树上重取。'
      + '改动文件按一棵树取，banner 与取值同源',
    run(ctx) {
      const files = [];
      for (const f of ctx.diff.files) {
        const path = String(f.path).replace(/\\/g, '/');
        // 删除的文件没有全文可看；非 md 不归这条判据管。
        if (f.status === 'D' || !/\.md$/i.test(path)) continue;
        const text = readAt(ctx.dir, ctx.head, path);
        if (text == null) continue;
        files.push({ path, text });
      }
      if (!files.length) return [];
      const baseSha = baseShaOf(ctx);
      if (!baseSha) {
        ctx.warnings?.push('doc-line-ref-basis：取不到基线 merge-base sha，未判（判不了 ≠ 通过）');
        return [];
      }
      return checkDocLineRefBasis({ files, baseSha }).verdicts
        .filter((v) => !v.ok)
        .map((v) => ({ path: v.path, line: v.line, evidence: v.reason }));
    },
  },
];
