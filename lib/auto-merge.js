import { runCommand } from './runner.js';
import { upsertIssue } from './concerto-store.js';

const IGNORED_CI = new Set(['SKIPPED', 'NEUTRAL']);
const fail = (reason) => ({ ok: false, reason });
const STDERR_TAIL = 500;
// stderr 可能是空串（gh 成功但 warn 在 stdout），`??` 不会回落到 stdout，所以要判空串。
const tail = (result) => (String(result?.stderr ?? '') || String(result?.stdout ?? '')).slice(-STDERR_TAIL);
/** 同一个 attempt 内连续「发得出 update、看不见新 head」的上限；超了就停，不要无限 update→重跑 CI。 */
const MAX_UPDATES_PER_ATTEMPT = 2;
/** update 后 GitHub 侧算合并提交有延迟，head 读不到就重读几次（每次都是一趟 gh，本身就是等待）。 */
const REREAD_ATTEMPTS = 3;

/**
 * 身份只认「我们亲手排过队的那个 head」：审校绑定的 `headSha`，或上一轮 update-branch 产生、
 * 已落进台账的 `autoMergeHeadSha`。都不等 = 有新提交没人审过 → 不许自动合并、也不许 update。
 *
 * `autoMergePendingHead` 是第三种、更早的状态（见 `requestAutoMerge` 的不变式）：update-branch
 * 已发出但新 head 还没读回来。它只放行到「先重读、认领 head」这一步，不放行直接 merge。
 */
const recognizesHead = (issue, pr) => {
  const head = String(pr?.headRefOid ?? '');
  return head !== '' && (head === String(issue?.headSha ?? '') || head === String(issue?.autoMergeHeadSha ?? ''));
};

/**
 * 预算记的是「连续几次发得出 update、却始终没看见新 head」。
 * 归零点有两个，都发生在这次 attempt 的自然边界上：①重读到了一个与台账不同的 head（看见了，盲区结束）；
 * ②成功排队。不用「最近 30 分钟滚动窗口」是因为那要落时间戳数组并把时钟引进判定，而上面两个点
 * 已经把「终生 2 次」这个坑填掉了：`issue.headSha` 只在建 PR 时写一次、真实流程里不会再回到它。
 */
const updateBudget = (issue) => Number(issue?.autoMergeUpdates) || 0;

/** 看见新 head 的那一刻：认下它、清 pending；只有 head 真的变了才把预算归零（旧的 head 不算是新证据）。 */
const observedPatch = (issue, headRefOid) => ({
  id: issue.id,
  autoMergeHeadSha: headRefOid,
  autoMergePendingHead: false,
  autoMergeUpdates: headRefOid === String(issue?.autoMergeHeadSha ?? '') ? updateBudget(issue) : 0,
});

/** 纯判定：调用方负责传入同一 attempt 的台账与扩展 PR 数据。 */
export function evaluateAutoMerge(issue, pr, { enabled = false, repo = '' } = {}) {
  if (enabled !== true) return fail('disabled');
  if (!issue || !pr || !repo || pr.baseRepo !== repo) return fail('identity-mismatch');
  if (Number(issue.prAttempt) !== (Number(issue.attempt) || 1)
    || Number(issue.prNumber) !== Number(pr.number)
    || String(issue.prId || '') !== String(pr.id || '')
    || (!recognizesHead(issue, pr) && issue?.autoMergePendingHead !== true)
    || String(issue.baseBranch || '') !== String(pr.baseRefName || '')) return fail('identity-mismatch');
  if (pr.state !== 'OPEN') return fail('not-open');
  if (pr.isDraft) return fail('draft');
  if (pr.mergeable !== 'MERGEABLE') return fail('conflicts');
  // DIRTY = 合并提交建不出来（真冲突）；BEHIND 只是落后主干，由 requestAutoMerge 先 update-branch。
  if (pr.mergeStateStatus === 'DIRTY') return fail('conflicts');
  if (!(pr.labels ?? []).some((label) => String(label.name ?? label).toLowerCase() === 'automerge')) return fail('missing-label');
  if (pr.reviewDecision !== 'APPROVED') return fail('review-required');

  const latest = new Map();
  for (const review of pr.reviews ?? []) {
    const reviewer = review.author?.login?.toLowerCase();
    if (!reviewer) continue;
    const previous = latest.get(reviewer);
    if (!previous || String(review.submittedAt ?? '') >= String(previous.submittedAt ?? '')) latest.set(reviewer, review);
  }
  if ([...latest.values()].some((review) => review.state === 'CHANGES_REQUESTED')) return fail('changes-requested');
  const author = pr.author?.login?.toLowerCase();
  if (!author || ![...latest.entries()].some(([reviewer, review]) => reviewer !== author && review.state === 'APPROVED')) {
    return fail('independent-approval-required');
  }

  const checks = pr.statusCheckRollup;
  if (!Array.isArray(checks) || checks.length === 0) return fail('ci-empty');
  const states = checks.map((check) => String(check.conclusion ?? check.state ?? check.status ?? '').toUpperCase());
  if (states.some((state) => ['FAILURE', 'FAILED', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(state))) {
    return fail('ci-failed');
  }
  if (states.some((state) => state !== 'SUCCESS' && !IGNORED_CI.has(state))) return fail('ci-pending');
  return { ok: true };
}

/**
 * strict 分支保护下 `gh pr merge --auto` 设上了也会永远停在 BEHIND：
 * 先 update-branch 一次、重读新 head、再用新 sha 排队（旧 sha 的 match-head-commit 会挡住）。
 * 失败要可辨：update 本身失败是 `update-branch-failed`（权限/保护规则），回读 sha 失败是
 * `reread-failed`（网络/gh 侧），update 后反而变成真冲突是 `MERGE_CONFLICT`；都带 stderr 尾巴。
 *
 * 三种失败都**不**结束 `autoMergePendingHead`：pending 只由「真的读回一个 head」（observedPatch）结束，
 * 所以重读失败/冲突的下一轮会继续走重读这条路，而不是 fallback 成认不出 head 的 `identity-mismatch`。
 */
async function rereadHead(dir, pr, options) {
  const run = options.runCommand ?? runCommand;
  let last = null;
  for (let attempt = 0; attempt < REREAD_ATTEMPTS; attempt += 1) {
    last = await run(['gh', 'pr', 'view', String(pr.number), '--repo', options.repo,
      '--json', 'headRefOid,mergeStateStatus,mergeable'], { cwd: dir, shell: false });
    if (last?.code === 0 && !last?.timedOut) {
      try {
        const parsed = JSON.parse(String(last.stdout ?? ''));
        const headRefOid = String(parsed.headRefOid ?? '');
        if (headRefOid) {
          return {
            ok: true,
            headRefOid,
            mergeStateStatus: String(parsed.mergeStateStatus ?? ''),
            mergeable: String(parsed.mergeable ?? ''),
          };
        }
      } catch { /* 输出不是 JSON：再读一次 */ }
    }
  }
  return { ok: false, reason: 'reread-failed', stderrTail: tail(last) };
}

async function updateBranchAndReread(dir, pr, options) {
  const run = options.runCommand ?? runCommand;
  const updated = await run(['gh', 'pr', 'update-branch', String(pr.number), '--repo', options.repo], { cwd: dir, shell: false });
  if (updated?.code !== 0 || updated?.timedOut) return { ok: false, reason: 'update-branch-failed', stderrTail: tail(updated) };
  const read = await rereadHead(dir, pr, options);
  if (!read.ok) return read;
  // update 成功但重读后已是真冲突：别再以 update-branch-failed 的面目出现，让人靠 stderr 猜。
  const conflict = conflictCode(read);
  if (conflict) return { ok: false, reason: conflict, headRefOid: read.headRefOid, stderrTail: '' };
  return { ok: true, headRefOid: read.headRefOid };
}

/**
 * 重读出来的真冲突。与 `evaluateAutoMerge` 的 `conflicts` 是同义码：前者在评估期（还没动手）看
 * `mergeable`/`mergeStateStatus`，后者是我们 update 完再看一遍现场，消费方两个都要认（docs 已写明）。
 */
const conflictCode = (read) => (read.mergeStateStatus === 'DIRTY' || read.mergeable === 'CONFLICTING' ? 'MERGE_CONFLICT' : '');

/** 唯一 gh merge 执行入口；成功只记录 queued，不把本地 issue 置 DONE。 */
export async function requestAutoMerge(dir, issue, pr, options = {}) {
  const store = options.store ?? upsertIssue;
  let ledger = issue;
  let verdict = evaluateAutoMerge(ledger, pr, options);
  if (!verdict.ok) return verdict;

  /**
   * 不变式：**发出 `gh pr update-branch` 的那一刻，我们就拥有一棵「自己改了但还看不见」的 head**，
   * 所以这件事在命令之前就落盘（`autoMergePendingHead`）。命令超时、成功但进程崩、重读失败 —— 所有
   * 半步都落在同一条恢复路径上：下一轮先重读、认领 head，再继续。只有「读回一个 head」能结束 pending。
   */
  if (ledger?.autoMergePendingHead === true) {
    const read = await rereadHead(dir, pr, options);
    if (!read.ok) return { ok: false, reason: 'reread-failed', stderrTail: read.stderrTail };
    const claimed = observedPatch(ledger, read.headRefOid);
    await store(dir, claimed);
    ledger = { ...ledger, ...claimed };
    const conflict = conflictCode(read);
    if (conflict) return { ok: false, reason: conflict, stderrTail: '' };
    pr = { ...pr, headRefOid: read.headRefOid, mergeStateStatus: read.mergeStateStatus, mergeable: read.mergeable };
    verdict = evaluateAutoMerge(ledger, pr, options);
    // 新 head 还没轮到复查（CI 重跑/重新评估）：用明确码停下，绝不拿旧 sha 硬排。
    if (!verdict.ok) return verdict;
  }

  let headRefOid = pr.headRefOid;
  let branchUpdated = false;
  if (pr.mergeStateStatus === 'BEHIND') {
    const used = updateBudget(ledger);
    if (used >= MAX_UPDATES_PER_ATTEMPT) return { ok: false, reason: 'update-limit', stderrTail: '' };
    // 命令之前写盘：update-branch 可能超时、可能成功而进程崩，写在这里才覆盖所有半步。
    const pending = { id: ledger.id, autoMergeUpdates: used + 1, autoMergePendingHead: true };
    await store(dir, pending);
    ledger = { ...ledger, ...pending };
    const updated = await (options.updateBranch ?? updateBranchAndReread)(dir, pr, options);
    if (!updated?.ok) return { ok: false, reason: updated?.reason ?? 'update-branch-failed', stderrTail: updated?.stderrTail ?? '' };
    headRefOid = String(updated.headRefOid);
    const claimed = observedPatch(ledger, headRefOid);
    await store(dir, claimed);
    ledger = { ...ledger, ...claimed };
    branchUpdated = true;
  }
  const enabledAt = pr.autoMergeRequest?.enabledAt
    ?? (typeof options.now === 'function' ? options.now() : new Date()).toISOString();
  // 成功排队也是预算归零点：这次 attempt 到此结束，主干再前进属于下一轮。
  const patch = { id: ledger.id, autoMergeStatus: 'queued', autoMergeEnabledAt: enabledAt, autoMergeHeadSha: headRefOid, autoMergePendingHead: false, autoMergeUpdates: 0 };
  // 已有 autoMergeRequest 且 head 没变才是幂等；BEHIND 刚换了 head，必须重新排队。
  if (pr.autoMergeRequest && !branchUpdated) {
    const saved = await store(dir, patch);
    return { ok: true, queued: true, alreadyQueued: true, issue: saved };
  }
  const argv = ['pr', 'merge', String(pr.number), '--auto', '--squash', '--repo', options.repo, '--match-head-commit', headRefOid];
  const result = await (options.runCommand ?? runCommand)(['gh', ...argv], { cwd: dir, shell: false });
  if (result.code !== 0 || result.timedOut) return { ok: false, reason: 'merge-command-failed', stderrTail: tail(result) };
  const saved = await store(dir, patch);
  return { ok: true, queued: true, alreadyQueued: false, issue: saved };
}

async function demo() {
  const assert = (condition, message) => { if (!condition) throw new Error(`FAIL: ${message}`); };
  const issue = { id: '4', attempt: 2, prAttempt: 2, prNumber: 7, prId: 'PR_7', headSha: 'abc', baseBranch: 'main', status: 'REVIEW' };
  const pr = {
    id: 'PR_7', number: 7, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefOid: 'abc', baseRepo: 'acme/app',
    author: { login: 'alice' }, labels: [{ name: 'automerge' }], mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
    reviews: [{ author: { login: 'bob' }, state: 'APPROVED', submittedAt: '2026-01-02T00:00:00Z' }],
    statusCheckRollup: [{ conclusion: 'SUCCESS' }, { conclusion: 'SKIPPED' }, { conclusion: 'NEUTRAL' }], autoMergeRequest: null,
  };
  const options = { enabled: true, repo: 'acme/app' };
  const rejected = [
    ['default-off', {}, {}, { enabled: false }],
    ['missing-label', {}, { labels: [] }, options],
    ['same-author', {}, { reviews: [{ author: { login: 'alice' }, state: 'APPROVED', submittedAt: '2026-01-02T00:00:00Z' }] }, options],
    ['latest-changes', {}, { reviews: [...pr.reviews, { author: { login: 'bob' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-01-03T00:00:00Z' }] }, options],
    ['empty-ci', {}, { statusCheckRollup: [] }, options],
    ['red-ci', {}, { statusCheckRollup: [{ conclusion: 'FAILURE' }] }, options],
    ['pending-ci', {}, { statusCheckRollup: [{ conclusion: null, status: 'QUEUED' }, { conclusion: null, status: 'IN_PROGRESS' }] }, options],
    ['pending-status-context', {}, { statusCheckRollup: [{ conclusion: null, state: 'PENDING' }] }, options],
    ['conflict', {}, { mergeable: 'CONFLICTING' }, options],
    ['dirty-merge-state', {}, { mergeStateStatus: 'DIRTY' }, options],
    ['draft', {}, { isDraft: true }, options],
    ['attempt-identity', { prAttempt: 1 }, {}, options],
    ['number-identity', {}, { number: 8 }, options],
    ['id-identity', {}, { id: 'PR_8' }, options],
    ['head-identity', {}, { headRefOid: 'def' }, options],
    ['base-identity', {}, { baseRefName: 'release' }, options],
    ['repo-identity', {}, { baseRepo: 'other/app' }, options],
  ];
  let mergeCalls = 0;
  let writes = 0;
  const never = async () => { mergeCalls += 1; return { code: 0 }; };
  const store = async (_dir, patch) => { writes += 1; return { ...issue, ...patch }; };
  for (const [name, issuePatch, prPatch, opts] of rejected) {
    const result = await requestAutoMerge('/repo', { ...issue, ...issuePatch }, { ...pr, ...prPatch }, { ...opts, runCommand: never, store });
    assert(!result.ok, `${name} rejected`);
  }
  assert(mergeCalls === 0 && writes === 0, 'all ineligible paths have zero merge and zero writes');
  assert(evaluateAutoMerge(issue, { ...pr, reviews: [
    { author: { login: 'bob' }, state: 'APPROVED', submittedAt: '2026-01-03T00:00:00Z' },
    { author: { login: 'bob' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-01-01T00:00:00Z' },
  ] }, options).ok, 'unordered reviews use each reviewer latest timestamp');

  const calls = [];
  const run = async (argv, opts) => { calls.push({ argv, opts }); return { code: 0, stdout: '', stderr: '' }; };
  const queued = await requestAutoMerge('/repo', issue, pr, { ...options, runCommand: run, store, now: () => new Date('2026-01-04T00:00:00Z') });
  assert(queued.ok && !queued.alreadyQueued && calls.length === 1, 'eligible merge executes once');
  assert(calls[0].argv.join(' ') === 'gh pr merge 7 --auto --squash --repo acme/app --match-head-commit abc' && calls[0].opts.shell === false, 'exact merge argv and shell:false');
  assert(queued.issue.autoMergeStatus === 'queued' && queued.issue.autoMergeHeadSha === 'abc'
    && queued.issue.autoMergeEnabledAt === '2026-01-04T00:00:00.000Z' && queued.issue.status === 'REVIEW', 'success persists queued only');
  const again = await requestAutoMerge('/repo', issue, { ...pr, autoMergeRequest: { enabledAt: '2026-01-05T00:00:00Z' } }, { ...options, runCommand: run, store });
  assert(again.ok && again.alreadyQueued && calls.length === 1 && again.issue.autoMergeEnabledAt === '2026-01-05T00:00:00Z', 'existing autoMergeRequest is idempotent');
  const beforeFailureWrites = writes;
  const failed = await requestAutoMerge('/repo', issue, pr, { ...options, runCommand: async () => ({ code: 1 }), store });
  assert(!failed.ok && failed.reason === 'merge-command-failed' && writes === beforeFailureWrites, 'failed command does not persist queued');
  console.log('auto-merge: demo OK');
}

if (process.argv[1]?.endsWith('auto-merge.js')) await demo();
