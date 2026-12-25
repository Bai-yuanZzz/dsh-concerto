/**
 * constraint-defs-docs —— 文档类判据（#235；#242 加「目标在不在那棵树里」）。
 * 判定零件在 lib/constraint-doc-line-ref.js（纯函数、可单测），这里只负责接 diff 与 git。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkDocLineRefBasis, checkDocLineRefTargets } from './constraint-doc-line-ref.js';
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
  const refs = [...new Set([head, mergeHeadOf(dir), 'main', 'master'].filter(Boolean))];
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

/**
 * 合并现场（#355）：`git merge --no-ff --no-commit` 之后 HEAD 仍是主干，待合的提交只挂在本步
 * 的 **MERGE_HEAD** 上。合并闸把测试闸摆在那儿跑（#189），而 `npm test` 里的判据调用
 * （test/promotion.test.mjs）扫的就是这棵树 —— 于是「banner 按本单提交 <sha> 取」必然既不是
 * HEAD 的祖先、也不是主干 tip 的祖先，诚实 banner 被判 FAIL、整个测试闸跟着判红（#352 实测：
 * `gate.ranOn="merge-tree"` + `mergeHead=2b58bbe`，判据却拿 HEAD=main tip 问祖先）。
 * 这是判据少认一棵**会落地**的树，不是文档写错。
 * 用 `rev-parse -q --verify MERGE_HEAD` 取（与合并闸同一条判据；worktree 的 gitdir 布局会让手工
 * 拼 `.git/MERGE_HEAD` 落空）。不在合并中 / 非 git 目录 → null，退回 head 与主干 tip 两棵树。
 */
function mergeHeadOf(dir) {
  try {
    return String(git(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']) ?? '').trim() || null;
  } catch { return null; }
}

/**
 * 按「那棵树」读被引用的文件（#242）：banner 给了 sha 就读 `git show <sha>:<path>`，
 * 没给就读 head 侧（HEAD 走 `git show`，WORKTREE 读磁盘）。
 * 四种回落各有含义，别混成一团：
 *   {text}          读到了
 *   {missing}       树在、这个路径不在 —— 这就是 doc-line-ref-unresolvable
 *   {treeMissing}   声明的树不是本仓提交（存档文档据此跳过；非存档按判不了处理）
 *   {unknown}       git 本身跑不动 —— 判不了，判据层置 ctx.unknown
 */
function docBlobReader(dir, head) {
  const trees = new Map();
  const blobs = new Map();
  const side = !head || head === 'WORKTREE' ? 'WORKTREE' : String(head);
  const treeState = (rev) => {
    if (trees.has(rev)) return trees.get(rev);
    let out = { ok: true };
    try {
      git(dir, ['rev-parse', '--verify', rev + '^{commit}']);
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : null;
      out = status == null
        ? { ok: false, unknown: 'git rev-parse ' + rev + ' 跑不动：' + msgOf(error) }
        : { ok: false, treeMissing: '声明的树 ' + rev + ' 不是本仓提交（git 退出 ' + status + '）' };
    }
    trees.set(rev, out);
    return out;
  };
  const blobAt = (rev, target) => {
    try {
      return { text: git(dir, ['show', rev + ':' + target]) };
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : null;
      if (status == null) return { unknown: 'git show ' + rev + ':' + target + ' 跑不动：' + msgOf(error) };
      return { missing: true };  // 128 = 这棵树里没有这个路径
    }
  };
  return (rev, target) => {
    const path = String(target ?? '');
    // `../x`、绝对路径都不是本仓相对路径：既不读盘也不问 git（别给它穿越的机会），当一个读不到的引用。
    if (!path || path.startsWith('/') || path.split('/').some((seg) => seg === '..')) return { missing: true };
    const tree = String(rev ?? '').trim();
    const key = tree + '\u0000' + path;
    if (blobs.has(key)) return blobs.get(key);
    let out;
    if (!tree) {
      if (side === 'WORKTREE') {
        try { out = { text: readFileSync(join(dir, path), 'utf8') }; }
        catch (error) {
          out = error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
            ? { missing: true }
            : { unknown: '读工作区 ' + path + ' 失败：' + msgOf(error) };
        }
      } else {
        out = blobAt(side, path);
      }
    } else {
      const state = treeState(tree);
      out = state.ok ? blobAt(tree, path) : state;
    }
    blobs.set(key, out);
    return out;
  };
}

export const DOCS_DEFS = [
  {
    id: 'doc-line-ref-basis',
    level: 'FAIL',
    when: '改动的 .md 里写了 `path:line` 引用，却没有基准 banner（引用块行「行号按 main <sha> 取」或「行号按本单提交 <sha> 取」、'
      + '带「行号」的行，或文首 12 行内的裸句「按 <sha> 取」），或 banner 里的 sha 既不是本条 head 的祖先、'
      + '也不是基线分支 tip 的祖先、也不是合并中 MERGE_HEAD 的祖先',
    check: '只看本次 diff 改动的 .md（新增/修改；删除不算），命中 `path:line` / `path#LNNN` 才判；`changelog.d/*.md` 整类豁免（发版原料，不承载文档坐标）。'
      + 'banner 只认文首区域（前 12 行，或 H1 之后 6 行）：声明行（引用块 `> …` 或含「行号」的行）与裸句「按 [main] <sha> 取」'
      + '都在这段区域里找 —— 正文中段的一句「行号按 … 取」是叙述，不算整篇基准（#250：表格里一句旧值曾把整篇罩成另一棵树）。'
      + '「按」与 sha 之间允许有限限定词（`main` / `本单提交` / `本单改动后的树`，也可以没有）—— 副本改了被引用的文件时，'
      + '诚实 banner 写的是自己那条分支的提交，行号在 main 上根本不成立；只认「main」一种措辞等于逼人写假 banner（#239/#241 实测被误判）。'
      + 'sha 两侧允许反引号/加粗/下划线，sha 后同一行内要有「取」。'
      + 'banner sha 用 `git merge-base --is-ancestor <banner> <head>` 判，不是 head 祖先时再问一次 `main`/`master` tip：'
      + '任一是祖先即通过（副本落后 main 时按 `git show main:<path>` 取值，banner 必然写 main tip）。'
      + '**合并中**（`git rev-parse -q --verify MERGE_HEAD` 读出 sha，即合并闸 `merge --no-commit` 之后、`commit` 之前'
      + '把测试闸摆上合并树、`npm test` 里的判据调用那一刻）再认一棵树：MERGE_HEAD —— 那时 HEAD 仍是主干、'
      + '待合的提交只挂在 MERGE_HEAD 上，「按本单提交 <sha> 取」的诚实 banner 只在它下面成立（#355，'
      + '同一根因见 #226；#352 就是栽在这一刻：`gate.ranOn="merge-tree"` 而判据拿 HEAD=main tip 问祖先）。'
      + '三种树都不是、或不是本仓提交判 FAIL —— 换措辞不会放宽这一条。存档文档（`docs/review-*.md`、`docs/implementation-plan.md`）有 banner '
      + '或写明「存档 / 当时那棵树 / 历史快照」即通过，不比对 sha（带 banner 的也不查祖先，整篇豁免）。'
      + '取不到 merge-base 时整轮判 UNKNOWN（判不了 ≠ 通过）。'
      + '已知上限：banner 是合法祖先但已过期时判过（行号是否仍准确靠人工抽样）；不解析行号是否真指向某个函数；'
      + '只扫改动文件、不扫存量（全仓 500+ 处引用会把闸变噪音）',
    action: '打回：**取值基准必须是会落地的那棵树，别为过闸写假 banner** —— 本单改了被引用的文件就写「行号按本单提交 <sha> 取」'
      + '（sha 取本单的提交，或在引用块里写「行号按本单改动后的树 <sha> 取」）；没改就写「行号按 main <sha> 取」（sha 取本单分支起点、或 main tip）。'
      + '也可以把引用改到当前树上重取。一份文档只按一棵树取，banner 与取值同源（`doc-line-ref-targets` 会拿它当真树核对每个引用）',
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
          ? `不是 head \`${head}\` 的祖先，也不是基线分支（main/master）的祖先、也不在合并中的 MERGE_HEAD 上 —— `
            + 'banner 指向了一条既没并入本条历史、也不在主干上、也不是本次合并带进来的树'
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
  {
    id: 'doc-line-ref-targets',
    level: 'FAIL',
    when: '改动的 .md 里 `path:NNN` / `path#LNNN` / `path:NNN-NNN` 引用的目标文件，在文档 banner 声明的那棵树里读不到'
      + '（`doc-line-ref-unresolvable`），或行号越过那棵树里该文件的行数（`doc-line-ref-out-of-range`；'
      + '区间 `a-b` 的 `b` 越界、或 `a > b` 反序也算）',
    check: '只看本次 diff 改动的 .md（新增/修改；删除不算），`changelog.d/*.md` 整类豁免；`.js` 注释不扫（本判据只做 markdown）。'
      + '树取自 `doc-line-ref-basis` 认的 banner（`按 main <sha> 取`、`按本单提交 <sha> 取` 等），无 banner 时取本次 diff 的 head 侧。'
      + '目标文件按 `<sha>:<path>` 现读（`git show`），行数按文本行算（末尾换行不多算一行，CRLF 同口径）——'
      + '#239 的现场就是 banner 诚实、行号却写到一个更短的文件上（`:164-172` 对一个 171 行的文件）。'
      + '引用前紧挨 `/` 的是 URL 或绝对路径（`https://github.com/o/r/blob/main/lib/a.js#L12`），不是本仓相对路径，跳过。'
      + '存档文档（`docs/review-*.md`、`docs/implementation-plan.md`）没有 banner、或声明的树不在本仓时不判 ——'
      + '它记的是当时的事实，按 head 侧判只会冤枉历史快照。'
      + 'git 跑不动、或非存档文档的 banner 树解析不出来时整轮判 UNKNOWN（判不了 ≠ 通过，绝不当通过）。'
      + '已知上限：只判「文件在、行号在范围内」，不判这一行是不是那一段代码（语义仍靠审校抽样）；'
      + '目标路径是目录或二进制时行数无意义；只扫改动文件、不扫存量',
    action: '打回：把引用改到**会落地的那棵树**上重取 —— 本单改了被引用的文件就写「行号按本单提交 <sha> 取」，'
      + '没改就写「行号按 main <sha> 取」；别为过闸写假 banner（判据拿它当真树核对每一个引用，写错树立刻现形）。'
      + '越界时当场 `grep -n` 重数行数；文件改名或删除就改引用或删掉它',
    run(ctx) {
      const files = [];
      for (const f of ctx.diff.files) {
        const path = String(f.path).replace(/\\/g, '/');
        if (f.status === 'D' || !/\.md$/i.test(path)) continue;
        const text = readAt(ctx.dir, ctx.head, path);
        if (text == null) continue;
        files.push({ path, text });
      }
      if (!files.length) return [];

      const read = docBlobReader(ctx.dir, ctx.head);
      const hits = [];
      for (const v of checkDocLineRefTargets({ files, read }).verdicts) {
        if (v.unknown) {
          ctx.unknown = 'doc-line-ref-targets: ' + v.reason;
          continue;
        }
        if (v.ok) continue;
        hits.push({ path: v.path, line: v.line, evidence: v.reason });
      }
      return hits;
    },
  },
];
