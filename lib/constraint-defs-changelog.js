/**
 * constraint-defs-changelog —— 内置判据（CHANGELOG 载体类，<!-- constraints:count:changelog -->4<!-- /constraints:count --> 条）。
 *
 * #139：CHANGELOG.md 是「每单写一次」的单点文件，两条分支都在同一个位置（最新版本段之前）
 * 追加条目，git 只能报冲突（#135 合并时唯一的冲突文件）。约定改成每单写
 * `changelog.d/<单号>.md` 碎片，发版时由 scripts/changelog-release.mjs 按单号升序拼装。
 * 没有这道闸，「别直接改 CHANGELOG.md」只是一句文档——下一单照样会去改。
 *
 * #259：碎片名不合约定（`162-fix.md`）以前脚本静默跳过、判据也不表态，条目无声消失。
 * 脚本改成 `FRAGMENT_NAME_BAD` 硬错，判据侧由 `changelog-fragment-name`（WARN）提前说清。
 *
 * #404：#401 改了 lib/ 三个文件却没留 `changelog.d/401.md`，审校只能写 LOW、合并闸也不拦 ——
 * 前面三条都在管「写了碎片就得写对」，没有一条管「改了实现就得写」。`changelog-fragment-missing`
 * （WARN）补这一步：实现有改动 + 碎片无改动即命中。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, MAX_EVIDENCE } from './constraint-util.js';

const CHANGELOG_PATH = 'CHANGELOG.md';
/** 「实现文件」口径：lib/ 与 web/ 下的脚本源码（#404 用来判「改了实现有没有留碎片」）。 */
const IMPL_PATH = /^(lib|web)\/.+\.(js|mjs|jsx|ts|tsx)$/;
/** 发版提交是唯一允许动 CHANGELOG.md 的路径（发版脚本自己跑出来的那一次）。 */
const RELEASE_SUBJECT = /^chore\(release\)/;

/** diff 的对比终点：WORKTREE 就看当前 HEAD，显式给了 head 就用它。 */
function headRev(ctx) {
  return !ctx.head || ctx.head === 'WORKTREE' ? 'HEAD' : ctx.head;
}

/**
 * 本次 diff 区间内**真正改过 CHANGELOG.md** 的提交 subject（升序历史顺序）。
 * 不拿「HEAD 的 subject」当「本次提交」：合并闸先跑判据、后提交副本（concerto-gates-merge.js），
 * 副本 HEAD 还是分支起点（主干 tip），主干 tip 恰好是发版提交时，单点追加会被静默放行。
 * 归属到具体提交才是根的判法：哪条改动引入了 CHANGELOG 新增行，就看那条提交的 subject。
 */
function changelogSubjects(ctx) {
  if (!ctx.base) throw new Error('没有基线（base 为空），分不清本次区间的提交');
  return git(ctx.dir, [
    'log', '--full-history', '--format=%s', `${ctx.base}..${headRev(ctx)}`, '--', CHANGELOG_PATH,
  ]).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

/** 工作区里有没有未提交的 CHANGELOG.md 新增行（不在任何提交里 = 不可能是发版提交）。 */
function hasUncommittedAdditions(ctx) {
  const text = git(ctx.dir, ['diff', '--unified=0', headRev(ctx), '--', CHANGELOG_PATH]);
  return text
    .split(/\r?\n/)
    .some((line) => line.startsWith('+') && !line.startsWith('+++'));
}

export const CHANGELOG_DEFS = [
  {
    id: 'changelog-fragment-only',
    level: 'FAIL',
    when: 'diff 里 CHANGELOG.md 出现新增行，且引入这些新增行的改动不全是 /^chore\\(release\\)/ 提交（含未提交的新增行、找不到归属提交）',
    check: '只扫 CHANGELOG.md 的 `+` 行；再按提交归属：`git log base..head -- CHANGELOG.md` 取区间内改过该文件的提交 subject，全部命中发版前缀才放行；工作区里仍有未提交的 `+` 行即 FAIL（未提交的改动不可能是发版提交）；一条归属提交都取不到也 FAIL（判不了按不通过，不静默放行）。git 整体跑不动时降级 WARN 并写进 warnings',
    action: '打回：这一单要进 CHANGELOG 的 bullet 写到 changelog.d/<单号>.md（每条 `- ` 开头），发版时由 scripts/changelog-release.mjs 按单号升序拼装；单点追加会让每条分支在同一位置冲突',
    run(ctx) {
      const hits = ctx.diff.addedAt.filter(
        (a) => String(a.path).replace(/\\/g, '/') === CHANGELOG_PATH,
      );
      if (!hits.length) return [];
      let subjects;
      let uncommitted;
      try {
        subjects = changelogSubjects(ctx);
        uncommitted = hasUncommittedAdditions(ctx);
      } catch (error) {
        ctx.warnings?.push(
          `changelog-fragment-only 判不了提交归属（${error?.message ?? error}），本次降级 WARN：分不清发版提交与单点追加`,
        );
        return hits.map((a) => ({
          path: a.path,
          line: a.line,
          level: 'WARN',
          evidence: `CHANGELOG.md 新增行，但读不到提交归属：${a.text.trim().slice(0, MAX_EVIDENCE)}`,
        }));
      }
      const offenders = subjects.filter((s) => !RELEASE_SUBJECT.test(s));
      let why = '';
      if (uncommitted) why = 'CHANGELOG.md 有未提交的新增行（不在任何提交里，不可能是发版提交）';
      else if (!subjects.length) why = '本次 diff 里找不到引入这些新增行的提交（基线可能选错）';
      else if (offenders.length) {
        why = `引入新增行的提交不是发版提交：${offenders.slice(0, 3).map((s) => `「${s.slice(0, MAX_EVIDENCE)}」`).join('、')}`;
      }
      if (!why) return [];
      return hits.map((a) => ({
        path: a.path,
        line: a.line,
        evidence: `${why}；碎片写到 changelog.d/<单号>.md`,
      }));
    },
  },
  {
    // #404：改了实现不留碎片 → CHANGELOG 事后补不上（发版脚本只认碎片），但这是文档欠账，
    // 不是红线，按 WARN 记录不拦合并。口径只认本次 diff 的 A/M：存量不回溯。
    id: 'changelog-fragment-missing',
    level: 'WARN',
    when: '本次 diff 里有 status ∈ {A,M} 且路径匹配 `/^(lib|web)\\/.+\\.(js|mjs|jsx|ts|tsx)$/` 的实现文件，而 diff 里没有任何 `changelog.d/<数字>.md`（A 或 M）',
    check: '从 ctx.diff.files 取两个集合：实现文件（status A/M，路径 `^(lib|web)/` 下的 js/mjs/jsx/ts/tsx）与碎片（status A/M，路径匹配 `/^changelog\\.d\\/\\d+\\.md$/`，与 scripts/changelog-release.mjs 收的 `/^(\\d+)\\.md$/` 同口径——`README.md`、隐藏草稿、`162-fix.md` 这类都不是碎片，写它们不会产生 CHANGELOG 条目）。实现非空而碎片为空即 WARN，按实现文件逐条报（每条指明该文件）。只看本次 diff，存量实现文件不回溯；删除碎片（D）不算「写了碎片」',
    action: '写 `changelog.d/<单号>.md`：每条以 `- ` 开头；纯内部重构 / 测试夹具也写一行「无用户可见变化」，让发版时说得清哪些改动不影响用户',
    run(ctx) {
      const norm = (f) => String(f.path).replace(/\\/g, '/');
      const files = (ctx.diff.files ?? []).filter((f) => f.status === 'A' || f.status === 'M');
      const impl = files.filter((f) => IMPL_PATH.test(norm(f)));
      if (!impl.length) return [];
      // #410：口径与发版脚本对齐（`collectFragments` 只收 `<数字>.md`）。以前 `.+\.md` 把
      // `changelog.d/README.md` / 隐藏草稿也算「写了碎片」—— 一次 README 编辑就能把这条 WARN 静音，
      // 而那种文件根本不会进 CHANGELOG。
      const documented = files.some((f) => /^changelog\.d\/\d+\.md$/.test(norm(f)));
      if (documented) return [];
      return impl.map((f) => ({
        path: norm(f),
        line: 1,
        evidence: '改了实现但本次 diff 里没有任何 changelog.d/*.md：补 changelog.d/<单号>.md（纯内部改动写一行「无用户可见变化」）',
      }));
    },
  },
  {
    // #162：碎片写成纯叙述段时，发版脚本只收 `/^\s*- \S/` 行 → 按空碎片跳过（退出码 0），
    // 条目永远进不了 CHANGELOG。只查本次**新增**的碎片：存量不回溯（main 上已发/在写的碎片都有 bullet）。
    id: 'changelog-fragment-bullet',
    level: 'FAIL',
    when: '本次 diff 里新增（status=A）的 changelog.d/<数字>.md 磁盘内容没有任何一行匹配 `/^\\s*- \\S/`（存量碎片不回溯；文件名按发版脚本收的 `/^(\\d+)\\.md$/` 收窄，README.md / 162-fix.md 这类不归本条管）',
    check: '从 ctx.diff.files 取 status=A 且路径匹配 `/^changelog\\.d\\/\\d+\\.md$/` 的碎片（与 scripts/changelog-release.mjs 收的 `/^(\\d+)\\.md$/` 同名口径：非数字名（`162-fix.md`）脚本抛 `FRAGMENT_NAME_BAD` 退出 1、本条不表态；`047.md` 这种 0 开头的名字脚本在 `:53-59` 直接抛 `FRAGMENT_NAME` 退出 1（硬拒，不是跳过）——本条仍判，那种碎片本来也进不了 CHANGELOG），读磁盘内容找 bullet 行；没有即 FAIL。碎片读不到（git/读盘失败）降级 WARN 并写 ctx.warnings —— 判不了不当有罪',
    action: '打回：碎片正文至少要一条 `- ` bullet，否则 scripts/changelog-release.mjs 按空碎片跳过，这条改动永远进不了 CHANGELOG',
    run(ctx) {
      const paths = new Set(
        (ctx.diff.files ?? [])
          .filter((f) => f.status === 'A')
          .map((f) => String(f.path).replace(/\\/g, '/'))
          .filter((p) => /^changelog\.d\/\d+\.md$/.test(p)),
      );
      const out = [];
      for (const path of paths) {
        let text;
        try {
          text = readFileSync(join(ctx.dir, path), 'utf8');
        } catch (error) {
          ctx.warnings?.push(
            `changelog-fragment-bullet 读不到碎片 ${path}（${error?.message ?? error}），本次降级 WARN：判不了有没有 bullet`,
          );
          out.push({ path, line: 1, level: 'WARN', evidence: '碎片内容读不到，无法判 bullet' });
          continue;
        }
        if (/^\s*- \S/m.test(text)) continue;
        out.push({
          path,
          line: 1,
          evidence: `碎片正文没有一条 \`- \` bullet（${text.trim().slice(0, MAX_EVIDENCE) || '空文件'}），发版脚本会按空碎片跳过`,
        });
      }
      return out;
    },
  },
  {
    // #259：发版脚本对非 `<单号>.md` 的碎片名硬错（FRAGMENT_NAME_BAD）。判据这一侧不表态的话，
    // 作者要到发版那天才发现条目早就被丢掉了。只查本次**新增**的碎片，与上面 bullet 同一口径。
    // 大小写按真实名比（不做 toLowerCase）：Windows/macOS 把 `CHANGELOG.D/` 与 `changelog.d/`
    // 当同一个目录，Linux 上是两个——归一化会让同一份 diff 在不同平台得出相反结论。
    id: 'changelog-fragment-name',
    level: 'WARN',
    when: '本次 diff 里新增（status=A）的 `changelog.d/*.md` 文件名不匹配 `/^\\d+\\.md$/`，且不是 `README.md`、不是 `.` 开头的隐藏文件',
    check: '从 ctx.diff.files 取 status=A 且路径为 `changelog.d/<名>.md` 的文件，按 diff 里的真实文件名判（不做大小写归一）：不匹配 `^\\d+\\.md$` 即 WARN。README.md 与隐藏文件放过——它们是文档/草稿，不是碎片',
    action: '改文件名：`changelog.d/<单号>.md`（纯数字、不带前导零、不带 `#`）。发版脚本对这类名字硬错 `FRAGMENT_NAME_BAD` 并 exit 1，条目不会进 CHANGELOG',
    run(ctx) {
      const out = [];
      for (const file of ctx.diff.files ?? []) {
        if (file.status !== 'A') continue;
        const path = String(file.path).replace(/\\/g, '/');
        const m = /^changelog\.d\/([^/]+\.md)$/.exec(path);
        if (!m) continue;
        const name = m[1];
        if (/^\d+\.md$/.test(name) || name === 'README.md' || name.startsWith('.')) continue;
        out.push({
          path,
          line: 1,
          evidence: `碎片名 ${name} 不合约定（应为 <单号>.md），发版脚本会拒（FRAGMENT_NAME_BAD）`,
        });
      }
      return out;
    },
  },
];
