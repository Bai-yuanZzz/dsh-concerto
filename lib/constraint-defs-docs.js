/**
 * constraint-defs-docs —— 文档类判据（#235）。
 * 判定零件在 lib/constraint-doc-line-ref.js（纯函数、可单测），这里只负责接 diff 与 git。
 */
import { checkDocLineRefBasis } from './constraint-doc-line-ref.js';
import { git, msgOf, readAt } from './constraint-util.js';

const SHA = /^[0-9a-f]{7,40}$/i;

/**
 * 基线 sha（合并闸里即分支起点）。用来在证据里告诉人「该按哪棵树取」，
 * 也用来兜住「整轮判据不可信」：连基线 merge-base 都算不出来时判不了，判不了 ≠ 通过。
 * 显式传了 sha 的（code_constraints base=<sha>）直接用。
 */
function baseShaOf(ctx) {
  const base = String(ctx.base ?? '').trim();
  if (!base) return { sha: null, reason: '基线为空' };
  if (SHA.test(base)) return { sha: base.toLowerCase() };
  const head = !ctx.head || ctx.head === 'WORKTREE' ? 'HEAD' : String(ctx.head);
  try {
    const sha = git(ctx.dir, ['merge-base', base, head]).trim().toLowerCase();
    return sha ? { sha } : { sha: null, reason: `git merge-base ${base} ${head} 返回空` };
  } catch (error) {
    return { sha: null, reason: `git merge-base ${base} ${head} 失败：${msgOf(error)}` };
  }
}

/**
 * banner 的 sha 要落在 head 的历史里，**或**落在基线分支（main/master）tip 的历史里
 * （`git merge-base --is-ancestor` 退出 0）。
 * 不比「是否等于 merge-base」：#235 合入后主干前进，merge-base 立刻变成副本自己的合并提交，
 * 合法 banner 会被棘轮咬着判红（#229 白跑一轮）。
 * 认 main tip 是因为规则要求「副本落后 main 时按 `git show main:<path>` 取值、banner 与取值同源」——
 * 那种 banner 写的就是 main tip，它必然不是副本 head 的祖先（#237 审校实测
 * `--is-ancestor 50a2bfd origin/issue-229` exit=1）；按 head 一刀切会打死诚实取值的单。
 * 退出 0 = 祖先；退出 1 = 不是祖先；退出 128 = sha 不是本仓提交（伪造/取错仓）——都是 FAIL。
 * 只有 spawn 层失败（git 跑不动，没有退出码）才落到「判不了」。
 */
function ancestorOf(dir, sha, head) {
  const refs = [...new Set([head, 'main', 'master'].filter(Boolean))];
  let sawNotAncestor = false;
  let sawBadRev = false;
  for (const ref of refs) {
    try {
      git(dir, ['merge-base', '--is-ancestor', sha, ref]);
      return { ok: true, ref };
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : null;
      if (status == null) {
        return { ok: false, unknown: true, reason: `git merge-base --is-ancestor ${sha} ${ref} 跑不动：${msgOf(error)}` };
      }
      // 128 = sha 或 ref 解析不出来。`master` 在很多仓库里不存在，所以这一支要继续试下一个 ref，
      // 只有所有 ref 都给 128 才认定「不是本仓提交」。
      if (status === 128) { sawBadRev = true; continue; }
      if (status === 1) { sawNotAncestor = true; continue; }
      return { ok: false, status };  // 其它退出码：真实错误，别吞
    }
  }
  return { ok: false, status: sawNotAncestor ? 1 : (sawBadRev ? 128 : 1) };
}

export const DOCS_DEFS = [
  {
    id: 'doc-line-ref-basis',
    level: 'FAIL',
    when: '改动的 .md 里写了 `path:line` 引用，却没有基准 banner（引用块行「行号按 main <sha> 取」、带「行号」的行，'
      + '或文首 12 行内的裸句「按 main <sha> 取」），或 banner 里的 sha 既不是本条 head 的祖先、也不是基线分支 tip 的祖先',
    check: '只看本次 diff 改动的 .md（新增/修改；删除不算），命中 `path:line` 才判；`changelog.d/*.md` 整类豁免（发版原料，不承载文档坐标）。'
      + 'banner 两路：声明行（引用块 `> …` 或含「行号」的行）全文任意位置；裸句「按 [main] <sha> 取」只认文首 12 行。'
      + 'sha 两侧允许反引号/加粗/下划线，sha 后同一行内要有「取」。'
      + 'banner sha 用 `git merge-base --is-ancestor <banner> <head>` 判，不是 head 祖先时再问一次 `main`/`master` tip：'
      + '任一是祖先即通过（副本落后 main 时按 `git show main:<path>` 取值，banner 必然写 main tip）。'
      + '两者都不是、或不是本仓提交判 FAIL。存档文档（`docs/review-*.md`、`docs/implementation-plan.md`）有 banner '
      + '或写明「存档 / 当时那棵树 / 历史快照」即通过，不比对 sha（带 banner 的也不查祖先，整篇豁免）。'
      + '取不到 merge-base 时整轮判 UNKNOWN（判不了 ≠ 通过）。'
      + '已知上限：banner 是合法祖先但已过期时判过（行号是否仍准确靠人工抽样）；不解析行号是否真指向某个函数；'
      + '只扫改动文件、不扫存量（全仓 500+ 处引用会把闸变噪音）',
    action: '打回：在引用块行写「行号按 main <sha> 取」（sha 取本单分支起点、或 main tip），或把引用改到当前树上重取。'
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

      const base = baseShaOf(ctx);
      if (!base.sha) {
        // 判不了 ≠ 通过：基线都算不出来时，整轮判据没有判定力。
        ctx.unknown = `doc-line-ref-basis: 取不到 merge-base（${base.reason}）`;
        return [];
      }

      const head = !ctx.head || ctx.head === 'WORKTREE' ? 'HEAD' : String(ctx.head);
      const hits = [];
      for (const v of checkDocLineRefBasis({ files }).verdicts) {
        if (!v.ok) {
          hits.push({ path: v.path, line: v.line, evidence: v.reason });
          continue;
        }
        if (!v.bannerSha || v.archive) continue;
        const anc = ancestorOf(ctx.dir, v.bannerSha, head);
        if (anc.unknown) {
          ctx.unknown = `doc-line-ref-basis: ${anc.reason}`;
          continue;
        }
        if (anc.ok) continue;
        const why = anc.status === 1
          ? `不是 head \`${head}\` 的祖先，也不是基线分支的祖先 —— banner 指向了一条既没并入本条历史、也不在主干上的树`
          : `不是本仓的提交（git 退出 ${anc.status}）—— banner 的 sha 伪造或取错了仓库`;
        hits.push({
          path: v.path, line: v.line,
          evidence: `banner 写的是 ${v.bannerSha}（第 ${v.bannerLine} 行），${why}；`
            + `应写本条分支起点或更早的提交（当前基线 ${base.sha}）`,
        });
      }
      return hits;
    },
  },
];
