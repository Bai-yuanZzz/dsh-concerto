/**
 * #399：派审校前的现场断言 —— 「被审对象真的存在」。
 *
 * `REVIEW_REQUIRED` 只看台账 `issue.review.verdict`，从不看被审的那棵树。#398 就是这么空跑一轮的：
 * 副本 HEAD 与 main 同一个提交（`git rev-list --count main..HEAD` = 0）、`progress=[]`、没有 childId，
 * 派单照样起了一个只读审校会话。审校把 FAIL 写回去，「零改动」这句是对的 —— 但那一轮什么也没验证，
 * 而结论是会被合并闸当成一次审校读的。
 *
 * 所以拒在**派单之前**（不进台账、不起会话），不是事后删 review 记录。
 *
 * 三条判据（任一不成立即拒，按顺序判，报第一个）：
 *   ① 副本真带提交：`base..HEAD` 非空（base 与判据闸同源：`constraint-diff.resolveBase`）；
 *   ② 工作区干净：`git status --porcelain -uall` 为空（审校读 commit，未提交的改动审不到）；
 *   ③ 台账确有实现者：`childId` 非空，或 `progress` 里有实现轮次记录。
 *
 * 判不了（副本读不出、基线解析不到、git 跑不动）一律拒：判不了不等于通过 —— 同一条纪律
 * 见 `concerto-review-record.js` 的 REVIEW_UNVERIFIED。
 */
import { worktreeState } from './concerto-worktree.js';
import { resolveBase } from './constraint-diff.js';
import { git, msgOf } from './constraint-util.js';

const NEXT = {
  emptyDiff: '先派实现者把改动提交进副本（`code_op dispatch id=N` 走实现者），零改动没有可审的东西',
  dirty: '先让实现者在副本里提交这些改动（未提交的内容不在 commit 上，审校读不到）',
  noImplementer: '先派实现者（`code_op dispatch id=N`），等实现轮次落进台账再派审校',
  unverified: '先人工核对副本与基线（`git -C <副本> log --oneline <base>..HEAD` 与 `git status`），再派审校',
};

/**
 * @param {string} worktree 副本目录
 * @param {string} [base] 基线引用（分支名 / origin/… / sha）；缺省按判据闸同口径解析
 * @param {{childId?:string, progress?:Array}} [ledgerRow] 本单台账行（判据③）
 * @returns {{ok:true} | {ok:false, code:string, reason:string, next:string}}
 *   code：`REVIEW_EMPTY_DIFF` / `REVIEW_DIRTY_COPY` / `REVIEW_NO_IMPLEMENTER`（与既有 `REVIEW_UNVERIFIED` 同级）
 */
export function assertReviewable(worktree, base = '', ledgerRow = null) {
  const wt = String(worktree ?? '').trim();
  const state = worktreeState(wt);
  if (!state) {
    return { ok: false, code: 'REVIEW_UNVERIFIED', reason: `副本 ${wt || '（空路径）'} 读不出 HEAD/工作区状态（非 git 目录或 git 跑不动）`, next: NEXT.unverified };
  }
  const baseSha = resolveBase(wt, base);
  if (!baseSha) {
    return { ok: false, code: 'REVIEW_UNVERIFIED', reason: `副本 ${wt} 里解析不到基线分支（main/master/origin 跟踪分支都没有）`, next: NEXT.unverified };
  }
  let count;
  let countText;
  try {
    countText = String(git(wt, ['rev-list', '--count', `${baseSha}..HEAD`])).trim();
    count = Number(countText);
  } catch (error) {
    return { ok: false, code: 'REVIEW_UNVERIFIED', reason: `数不出 ${baseSha.slice(0, 10)}..HEAD 的提交（${msgOf(error)}）`, next: NEXT.unverified };
  }
  if (!Number.isFinite(count)) {
    return { ok: false, code: 'REVIEW_UNVERIFIED', reason: `git rev-list --count 给了非数字（${countText}）`, next: NEXT.unverified };
  }
  if (count === 0) {
    return {
      ok: false, code: 'REVIEW_EMPTY_DIFF',
      reason: `副本 HEAD（${state.sha.slice(0, 10)}）与基线 ${baseSha.slice(0, 10)} 之间没有提交：git rev-list --count ${baseSha.slice(0, 10)}..HEAD = 0`,
      next: NEXT.emptyDiff,
    };
  }
  if (!state.clean) {
    return {
      ok: false, code: 'REVIEW_DIRTY_COPY',
      reason: `副本工作区有 ${state.dirtyCount} 项未提交改动（${state.dirty.join('、')}${state.dirtyCount > state.dirty.length ? ' 等' : ''}）`,
      next: NEXT.dirty,
    };
  }
  const childId = String(ledgerRow?.childId ?? '').trim();
  const progress = Array.isArray(ledgerRow?.progress) ? ledgerRow.progress : [];
  if (!childId && !progress.length) {
    return {
      ok: false, code: 'REVIEW_NO_IMPLEMENTER',
      reason: '台账里没有实现者：childId 为空，progress 也没有任何一轮记录',
      next: NEXT.noImplementer,
    };
  }
  return { ok: true };
}

/* ────────────────────────────── 自检 demo ────────────────────────────── */
// 真建仓真提交（`node lib/review-preconditions.js`）。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function demoGit(dir, args) {
  return execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

export function demo() {
  const root = mkdtempSync(join(tmpdir(), 'cs-399-demo-'));
  try {
    demoGit(root, ['init', '-q', '-b', 'main']);
    writeFileSync(join(root, 'a.txt'), 'BASE\n');
    demoGit(root, ['add', '-A']);
    demoGit(root, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
    const copy = join(root, 'copy');
    demoGit(root, ['worktree', 'add', '-q', '-b', 'issue-9399', copy]);
    const row = { childId: 'impl-9399', progress: [] };
    const empty = assertReviewable(copy, '', row);
    if (empty.ok !== false || empty.code !== 'REVIEW_EMPTY_DIFF') throw new Error(`demo FAIL: 零提交应 REVIEW_EMPTY_DIFF，实得 ${JSON.stringify(empty)}`);
    writeFileSync(join(copy, 'a.txt'), 'WORK\n');
    demoGit(copy, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'work']);
    const clean = assertReviewable(copy, '', row);
    if (clean.ok !== true) throw new Error(`demo FAIL: 有提交 + 干净应放行，实得 ${JSON.stringify(clean)}`);
    const noImpl = assertReviewable(copy, '', {});
    if (noImpl.ok !== false || noImpl.code !== 'REVIEW_NO_IMPLEMENTER') throw new Error(`demo FAIL: 无实现者应 REVIEW_NO_IMPLEMENTER，实得 ${JSON.stringify(noImpl)}`);
    writeFileSync(join(copy, 'a.txt'), 'HALF-WRITTEN\n');
    const dirty = assertReviewable(copy, '', row);
    if (dirty.ok !== false || dirty.code !== 'REVIEW_DIRTY_COPY') throw new Error(`demo FAIL: 脏副本应 REVIEW_DIRTY_COPY，实得 ${JSON.stringify(dirty)}`);
    console.log('review-preconditions demo OK');
  } finally {
    try { demoGit(root, ['worktree', 'remove', '--force', join(root, 'copy')]); } catch { /* 已拆 */ }
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href) demo();
