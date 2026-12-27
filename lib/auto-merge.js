import { runCommand } from './runner.js';
import { upsertIssue } from './concerto-store.js';

const IGNORED_CI = new Set(['SKIPPED', 'NEUTRAL']);
const fail = (reason) => ({ ok: false, reason });
const STDERR_TAIL = 500;
// stderr 可能是空串（gh 成功但 warn 在 stdout），`??` 不会回落到 stdout，所以要判空串。
const tail = (result) => (String(result?.stderr ?? '') || String(result?.stdout ?? '')).slice(-STDERR_TAIL);
/** 单次 attempt 内最多 update-branch 几轮；主干持续前进时不至于无限 update→重跑 CI。 */
const MAX_UPDATES_PER_ATTEMPT = 2;
/** update 后 GitHub 侧算合并提交有延迟，head 读不到就重读几次（每次都是一趟 gh，本身就是等待）。 */
const REREAD_ATTEMPTS = 3;

/**
 * 身份只认「我们亲手排过队的那个 head」：审校绑定的 `headSha`，或上一轮 update-branch 产生、
 * 已落进台账的 `autoMergeHeadSha`。都不等 = 有新提交没人审过 → 不许自动合并、也不许 update。
 */
const recognizesHead = (issue, pr) => {
  const head = String(pr?.headRefOid ?? '');
  return head !== '' && (head === String(issue?.headSha ?? '') || head === String(issue?.autoMergeHeadSha ?? ''));
};

/** 本轮已 update 几次；回到「审校绑定的 head」说明作者推了新提交、链条重开，预算归零。 */
const updateBudget = (issue, pr) => (String(pr?.headRefOid ?? '') === String(issue?.headSha ?? '')
  ? 0
  : Number(issue?.autoMergeUpdates) || 0);

/** 纯判定：调用方负责传入同一 attempt 的台账与扩展 PR 数据。 */
export function evaluateAutoMerge(issue, pr, { enabled = false, repo = '' } = {}) {
  if (enabled !== true) return fail('disabled');
  if (!issue || !pr || !repo || pr.baseRepo !== repo) return fail('identity-mismatch');
  if (Number(issue.prAttempt) !== (Number(issue.attempt) || 1)
    || Number(issue.prNumber) !== Number(pr.number)
    || String(issue.prId || '') !== String(pr.id || '')
    || !recognizesHead(issue, pr)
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
 * 失败回执也带 `headRefOid`：update-branch 一旦跑过，PR 的 head 可能已经换了，调用方必须先把这个
 * 新 head 落盘再管失败原因（否则下一轮认不出它，见 requestAutoMerge 的注释）。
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
  if (read.mergeStateStatus === 'DIRTY' || read.mergeable === 'CONFLICTING') {
    return { ok: false, reason: 'MERGE_CONFLICT', headRefOid: read.headRefOid, stderrTail: '' };
  }
  return { ok: true, headRefOid: read.headRefOid };
}

/** 唯一 gh merge 执行入口；成功只记录 queued，不把本地 issue 置 DONE。 */
export async function requestAutoMerge(dir, issue, pr, options = {}) {
  const verdict = evaluateAutoMerge(issue, pr, options);
  if (!verdict.ok) return verdict;
  let headRefOid = pr.headRefOid;
  let branchUpdated = false;
  if (pr.mergeStateStatus === 'BEHIND') {
    const used = updateBudget(issue, pr);
    if (used >= MAX_UPDATES_PER_ATTEMPT) return { ok: false, reason: 'update-limit', stderrTail: '' };
    const updated = await (options.updateBranch ?? updateBranchAndReread)(dir, pr, options);
    // 走到这里说明 head 已被 recognizesHead 认可（headSha 或上一轮排过的 autoMergeHeadSha），
    // 否则 evaluateAutoMerge 已判 identity-mismatch 且零命令返回。
    headRefOid = String(updated?.headRefOid ?? headRefOid);
    // 换 head 的路径先落盘、后副作用：update-branch 已经跑过，这个 head 是我们自己造出来的，
    // 台账必须先认得它——否则 merge 一失败就直接 return，下一轮它既不是 headSha 也不是
    // autoMergeHeadSha → 永久 identity-mismatch，PR 再也排不上队。
    if (updated?.headRefOid && String(updated.headRefOid) !== String(pr.headRefOid)) {
      await (options.store ?? upsertIssue)(dir, { id: issue.id, autoMergeHeadSha: headRefOid, autoMergeUpdates: used + 1 });
    }
    if (!updated?.ok) {
      return { ok: false, reason: updated?.reason ?? 'update-branch-failed', stderrTail: updated?.stderrTail ?? '' };
    }
    branchUpdated = true;
  }
  const enabledAt = pr.autoMergeRequest?.enabledAt
    ?? (typeof options.now === 'function' ? options.now() : new Date()).toISOString();
  const patch = { id: issue.id, autoMergeStatus: 'queued', autoMergeEnabledAt: enabledAt, autoMergeHeadSha: headRefOid };
  // 已有 autoMergeRequest 且 head 没变才是幂等；BEHIND 刚换了 head，必须重新排队。
  if (pr.autoMergeRequest && !branchUpdated) {
    const saved = await (options.store ?? upsertIssue)(dir, patch);
    return { ok: true, queued: true, alreadyQueued: true, issue: saved };
  }
  const argv = ['pr', 'merge', String(pr.number), '--auto', '--squash', '--repo', options.repo, '--match-head-commit', headRefOid];
  const result = await (options.runCommand ?? runCommand)(['gh', ...argv], { cwd: dir, shell: false });
  if (result.code !== 0 || result.timedOut) return { ok: false, reason: 'merge-command-failed', stderrTail: tail(result) };
  const saved = await (options.store ?? upsertIssue)(dir, patch);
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
