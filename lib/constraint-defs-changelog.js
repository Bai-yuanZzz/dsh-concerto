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

/**
 * 取本次 diff 所属提交的 subject。
 * ctx 里只有 dir / head，没有 subject，所以只能现问 git。
 * 读不到就返回 null，调用方降级 WARN——「判不了」不等于「通过」。
 * ponytail: head 是 WORKTREE（未提交改动）时取的是 HEAD 的 subject，也就是上一次提交；
 * 合并闸在判据之前已经把副本提交干净（settleIssue），正常路径上就是它自己那一条。
 * 若将来出现「未提交改动也要判」的入口，升级成把待提交的 message 显式传进来。
 */
function commitSubject(ctx) {
  const rev = !ctx.head || ctx.head === 'WORKTREE' ? 'HEAD' : ctx.head;
  try {
    return git(ctx.dir, ['log', '-1', '--format=%s', rev]).trim();
  } catch {
    return null;
  }
}

export const CHANGELOG_DEFS = [
  {
    id: 'changelog-fragment-only',
    level: 'FAIL',
    when: 'diff 里 CHANGELOG.md 出现新增行（`+` 行），且本次提交的 subject 不匹配 /^chore\\(release\\)/',
    check: '只扫 CHANGELOG.md 的 `+` 行；subject 由判据自己现问 git（`git log -1 --format=%s`），命中发版前缀视为发版提交、放行；subject 读不到时降级 WARN 并把原因写进 warnings（不静默放行，也不假装判过）',
    action: '打回：这一单要进 CHANGELOG 的 bullet 写到 changelog.d/<单号>.md（每条 `- ` 开头），发版时由 scripts/changelog-release.mjs 按单号升序拼装；单点追加会让每条分支在同一位置冲突',
    run(ctx) {
      const hits = ctx.diff.addedAt.filter(
        (a) => String(a.path).replace(/\\/g, '/') === CHANGELOG_PATH,
      );
      if (!hits.length) return [];
      const subject = commitSubject(ctx);
      if (subject == null) {
        ctx.warnings?.push(
          'changelog-fragment-only 判不了提交 subject（拿不到 HEAD），本次降级 WARN：分不清发版提交与单点追加',
        );
        return hits.map((a) => ({
          path: a.path,
          line: a.line,
          level: 'WARN',
          evidence: `CHANGELOG.md 新增行，但读不到提交 subject：${a.text.trim().slice(0, MAX_EVIDENCE)}`,
        }));
      }
      if (RELEASE_SUBJECT.test(subject)) return [];
      return hits.map((a) => ({
        path: a.path,
        line: a.line,
        evidence: `单点追加 CHANGELOG.md（subject「${subject.slice(0, MAX_EVIDENCE)}」不是发版提交），碎片写到 changelog.d/<单号>.md`,
      }));
    },
  },
];
