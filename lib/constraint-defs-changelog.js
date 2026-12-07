/**
 * constraint-defs-changelog —— 内置判据（CHANGELOG 载体类，1 条）。
 *
 * #139：CHANGELOG.md 是「每单写一次」的单点文件，两条分支都在同一个位置（最新版本段之前）
 * 追加条目，git 只能报冲突（#135 合并时唯一的冲突文件）。约定改成每单写
 * `changelog.d/<单号>.md` 碎片，发版时由 scripts/changelog-release.mjs 按单号升序拼装。
 * 没有这道闸，「别直接改 CHANGELOG.md」只是一句文档——下一单照样会去改。
 */
import { git, MAX_EVIDENCE } from './constraint-util.js';

const CHANGELOG_PATH = 'CHANGELOG.md';
/** 发版提交是唯一允许动 CHANGELOG.md 的路径（发版脚本自己跑出来的那一次）。 */
const RELEASE_SUBJECT = /^chore\(release\)/;

/** diff 的对比终点：WORKTREE 就看当前 HEAD，显式给了 head 就用它。 */
function headRev(ctx) {
  return !ctx.head || ctx.head === 'WORKTREE' ? 'HEAD' : ctx.head;
}

/**
 * 本次 diff 区间内**真正改过 CHANGELOG.md** 的提交 subject（升序历史顺序）。
 * 不拿「HEAD 的 subject」当「本次提交」：合并闸先跑判据、后提交副本（studio-gates-merge.js），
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
];
