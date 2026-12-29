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
import { classify, logClassify } from './session-classify.js';
import { reuseStateOf } from './concerto-dispatch-decide.js';
import { mutateLedger } from './concerto-store.js';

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

/**
 * 拒态的出口文案。命令里的单号是**插值后的真值**（`id=N` 照抄会落到「找不到 #N」，#251）。
 * 出口必须真能解：`cancel` 现在会同时清 `reviewerChildId` / `auditorChildId`（`lib/runtime.js`），
 * 否则这条闸一旦落到 RESUMABLE / UNKNOWN 就是永久锁死 —— 全仓只有派单成功时才写那个指针。
 */
const busyNext = (id) => ({
  live: `等那个会话结算（它的结论会自动写进台账），不要并行再派一个；确实要丢掉它改派：\`code_op cancel id=${id}\`（打断审校/审计会话并清指针）后 \`code_op set id=${id} status=READY\` 重开再派`,
  resumable: `那个会话没结算就断了，结论没进台账：\`code_op cancel id=${id}\`（打断并清指针，那一轮丢弃）后 \`code_op set id=${id} status=READY\` 重开再派`,
  unknown: `判不了它还在不在，所以不放行：先人工确认那个会话真不在了，再 \`code_op cancel id=${id}\`（打断并清指针）+ \`code_op set id=${id} status=READY\` 重开`,
});

/**
 * #419：派审校/审计前的第二条现场断言 —— 「这一单没有在飞的审校」。
 *
 * 两个审校会话同时审同一单，结论会互相覆盖：`recordReview` 按时间覆盖 `review.verdict`，
 * 后结算的那一份赢，先结算那份的 PASS/FAIL 悄悄消失，合并闸读到的是一次来历不明的结论。
 * 派单侧原来只判「身份是不是主 Agent」，从不看台账里是否已经有一个 `reviewerChildId` 在跑。
 *
 * 判活只复用既有四态（`session-classify.classify` + `concerto-dispatch-decide.reuseStateOf`），
 * 不新造判据；唯一真源是台账行自己的 `reviewerChildId` / `auditorChildId`：
 *   · 没有指针 → 放行；
 *   · DEAD（会话存在过且已结束）→ 放行：结算过的审校正是「再审一轮」的正常起点；
 *   · LIVE / RESUMABLE → 拒（RESUMABLE 尤其要拒：那一轮的结论没写进台账，覆盖了就再也找不回）；
 *   · UNKNOWN → 拒：判不了不等于不在（同 `CHILD_LIVENESS_UNKNOWN` 的纪律）。
 * 拒态必须可解：`cancel` 会同时清 `reviewerChildId` / `auditorChildId`（出口文案见 `busyNext`）。
 *
 * @param {object|null} executor 执行器（`makeDshExecutor` / CLI 适配器 / 测试假执行器）
 * @param {{reviewerChildId?:string, auditorChildId?:string}} [ledgerRow] 本单台账行
 * @param {{field?:string, root?:string, parentId?:string, sessionRoot?:string, signal?:object, sid?:string}} [opts]
 *   field：检查哪个指针（审校 `reviewerChildId` / 审计 `auditorChildId`）；root：判活用的工作目录；
 *   parentId / sessionRoot / sid：透传给 `classify`（找会话日志用；sid 进证据快照第 3 列，
 *   事后 grep `tool-gate.log` 能直接看见被判的是哪个会话）
 * @returns {Promise<{ok:true} | {ok:false, code:'REVIEWER_IN_FLIGHT', reason:string, next:string}>}
 */
export async function assertReviewerIdle(executor, ledgerRow = null, opts = {}) {
  const field = String(opts.field ?? 'reviewerChildId');
  const root = String(opts.root ?? '');
  const pointer = String(ledgerRow?.[field] ?? '').trim();
  if (!pointer) return { ok: true };
  // CLI 执行器的 isLive 吃目录快照，classify 前先刷一次（与 dispatch 的 decidePlan 同口径）。
  try {
    await executor?.list?.({ signal: opts.signal });
  } catch { /* 刷不动就让 classify 自己判 */ }
  const classified = await classify(executor, pointer, {
    root,
    parentId: String(opts.parentId ?? '').trim() || undefined,
    sessionRoot: opts.sessionRoot,
    sid: String(opts.sid ?? opts.parentId ?? '').trim() || undefined,
    layer: executor?.kind === 'cli' ? 'cli-live' : 'dsh-runset',
  });
  logClassify(root, classified.evidence);
  const state = reuseStateOf(classified.verdict);
  if (state === 'DEAD') return { ok: true };
  const label = field === 'auditorChildId' ? '审计' : '审校';
  const reason = state === 'UNKNOWN'
    ? `台账 ${field} = ${pointer}，判不出那个${label}会话还在不在（UNKNOWN：运行集里没有它，也找不到它的结束记录）`
    : `台账 ${field} = ${pointer}，那个${label}会话还没结算（${state}）`;
  const issueId = String(ledgerRow?.id ?? '').trim() || 'N';
  return { ok: false, code: 'REVIEWER_IN_FLIGHT', reason, next: busyNext(issueId)[state.toLowerCase()] };
}

/**
 * #419：元角色工位指针（`reviewerChildId` / `auditorChildId`）的**唯一写口** —— 台账写锁内比较再写（CAS）。
 *
 * 为什么要 CAS：判活（`assertReviewerIdle`）在锁外现读，指针却原来要等会话起来之后才写，两段之间
 * 没有任何互斥 —— 两个近同时的派单都判成「没人审」，然后两个会话都起来了，正是本单要堵的形态。
 * 这里把「判活那一刻看到的值」当条件：还是它才轮到我把指针改成自己的会话，否则就是别人先占了，按在飞拒。
 * 锁复用台账唯一写口 `mutateLedger`（与 `claimWriter` 同一条文件锁），不新造锁机制。
 *
 * @param {{dir:string, issueId:string, field:string, expected?:string, value?:string}} opts
 *   expected = 判活时读到的值（'' = 当时没有指针）；value = 要写的值（'' = 释放工位）
 * @returns {Promise<{ok:true, current:string} | {ok:false, code:string, current?:string, reason:string}>}
 *   `SLOT_TAKEN` = 判活之后被别的派单抢先占住了（调用方翻成 `REVIEWER_IN_FLIGHT`）；
 *   `NO_ISSUE` = 台账里没这行；其余是台账写失败（锁超时 / 盘坏），一律不许当成功。
 */
export async function setReviewerSlot({ dir, issueId, field, expected = '', value = '' }) {
  const id = String(issueId ?? '').trim();
  const seen = String(expected ?? '').trim();
  let out = { ok: false, code: 'NO_ISSUE', reason: `台账里没有 issue #${id}，工位指针没写成` };
  try {
    await mutateLedger(dir, (data) => {
      const row = (data.issues ?? []).find((it) => String(it?.id ?? '') === id);
      if (!row) return; // out 保持 NO_ISSUE
      const current = String(row[field] ?? '').trim();
      if (current !== seen) {
        out = { ok: false, code: 'SLOT_TAKEN', current, reason: `台账 ${field} 已是 ${current || '（空）'}，判活时看到的是 ${seen || '（空）'}` };
        return;
      }
      row[field] = String(value ?? '').trim();
      out = { ok: true, current };
    }, { ids: [id] });
  } catch (error) {
    out = {
      ok: false,
      code: error?.code === 'LEDGER_LOCK_TIMEOUT' ? 'LEDGER_FAILED' : String(error?.code ?? 'LEDGER_WRITE_FAILED'),
      reason: `台账写不动（${msgOf(error)}）`,
    };
  }
  return out;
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
    // 副本 worktree 与它的 .git 元数据都在 root 里，rmSync 一次就带走。
    rmSync(root, { recursive: true });
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href) demo();
