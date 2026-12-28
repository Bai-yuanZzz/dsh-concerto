import { runCommand } from './runner.js';
import { upsertIssue } from './concerto-store.js';
import { fetchPrByNumber } from './concerto-github-read.js';
import { restampIfHeadMoved } from './concerto-pr-create.js';

const IGNORED_CI = new Set(['SKIPPED', 'NEUTRAL']);
const fail = (reason) => ({ ok: false, reason });
const STDERR_TAIL = 500;
// stderr 可能是空串（gh 成功但 warn 在 stdout），`??` 不会回落到 stdout，所以要判空串。
const tail = (result) => (String(result?.stderr ?? '') || String(result?.stdout ?? '')).slice(-STDERR_TAIL);
/** 连续几次「真的发出 update」的上限：每次 update 都会重跑一遍 CI，超了就停，别无限 update→重跑。 */
const MAX_UPDATES_PER_ATTEMPT = 2;
/** update 后 GitHub 侧算合并提交有延迟，head 没换成 / 读不到就重读几次。 */
const REREAD_ATTEMPTS = 3;
/**
 * `gh pr view` 紧跟在 `update-branch` 之后可能还回放缓存里的**旧** head：读到非空不等于读到了新 head。
 * 相等就只能等，所以这是唯一需要真实延时的地方（测试里传 `rereadDelayMs: 0`）。
 */
const REREAD_DELAY_MS = 1000;
const sleep = (ms) => (ms > 0 ? new Promise((resolve) => { setTimeout(resolve, ms); }) : Promise.resolve());

/**
 * 身份只认「我们亲手排过队的那个 head」：审校绑定的 `headSha`，或此前 update-branch 产生、
 * 已落进台账的 `autoMergeHeadSha`。都不等 = 有新提交没人审过 → 不许自动合并、也不许 update。
 * 这条闸永不放宽（没有 pending 旁路）；「改了 head 但读不到」由 `head-change-unverified` 上报给人。
 */
const recognizesHead = (issue, pr) => {
  const head = String(pr?.headRefOid ?? '');
  return head !== '' && (head === String(issue?.headSha ?? '') || head === String(issue?.autoMergeHeadSha ?? ''));
};

/**
 * 预算记的是「上一次不需要 update 之后，已经真的发出过几次 update」——防的是我们把 CI 反复重跑。
 * 所以**只在 update 成功时计费**：失败的 update 不重跑 CI，不该吃预算（否则两次网络失败就能把
 * 预算吃光，之后 GitHub 恢复健康也永久 update-limit，无自愈无出口）。归零点两个，都在 requestAutoMerge：
 * 本次不需要 update（读到 `CLEAN`/`MERGEABLE`）与成功排队。不用「最近 30 分钟滚动窗口」是因为那要落
 * 时间戳数组并把时钟引进判定；`issue.headSha` 只在建 PR 时写一次、真实流程回不到它，所以
 * 「head 回到 headSha 才归零」等价于终生 2 次，不能那么写。
 */
const updateBudget = (issue) => Number(issue?.autoMergeUpdates) || 0;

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
  // UNKNOWN = GitHub 还在算（`update-branch` 之后会短暂这样）：说「冲突」是假话，给它独立码、零命令。
  if (pr.mergeable === 'UNKNOWN') return fail('mergeable-unknown');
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
 * 回读必须**真的换了 head**：返回的 sha 与 update 之前相同（缓存旧值）算没换成，重试到上限后按
 * `reread-failed` 上报。否则会把旧 sha 当成新 head 落盘、计费、排队，分支其实还 BEHIND，
 * 下一轮再变成裸 `identity-mismatch` —— 假成功比失败更难查。
 * 返回 `reread-failed` 时调用方据此上报 `head-change-unverified`（head 已被我们改掉、值没读到），
 * 不做跨轮自愈——重读到什么就认什么，等于把未核实的提交放进自动合并。
 */
async function rereadHead(dir, pr, options) {
  const run = options.runCommand ?? runCommand;
  const delay = Number.isFinite(options.rereadDelayMs) ? options.rereadDelayMs : REREAD_DELAY_MS;
  const previous = String(pr.headRefOid ?? '');
  let last = null;
  for (let attempt = 0; attempt < REREAD_ATTEMPTS; attempt += 1) {
    // 第一次读紧跟 update：没换成才值得等，等完再读。
    if (attempt > 0) await sleep(delay);
    last = await run(['gh', 'pr', 'view', String(pr.number), '--repo', options.repo,
      '--json', 'headRefOid,mergeStateStatus,mergeable'], { cwd: dir, shell: false });
    if (last?.code === 0 && !last?.timedOut) {
      try {
        const parsed = JSON.parse(String(last.stdout ?? ''));
        const headRefOid = String(parsed.headRefOid ?? '');
        if (headRefOid && headRefOid !== previous) {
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

/**
 * 唯一 gh merge 执行入口；成功只记录 queued，不把本地 issue 置 DONE。
 *
 * 信任边界（不要放宽）：身份只认 `recognizesHead` —— 我们亲手排过队的 head 或审校绑定的 head。
 * 一旦 `update-branch` 把我们自己的 head 改了却没读回新值，这一格**不自愈、不跨轮认领**：留痕
 * `autoMergeUnverifiedAt` 并回 `head-change-unverified`，交给人看一眼（`git log` 确认 head，
 * 或 `code_op set` 重开单）。在这里做「重读到什么就认什么」等于把未核实的提交放进自动合并。
 */
export async function requestAutoMerge(dir, issue, pr, options = {}) {
  const store = options.store ?? upsertIssue;
  const run = options.runCommand ?? runCommand;
  let ledger = issue;
  let verdict = evaluateAutoMerge(ledger, pr, options);
  if (!verdict.ok) {
    // head 被我们改过、却没读到新值 → 说清楚是「需要人看」，别让人误读成「没人审过」。
    if (verdict.reason === 'identity-mismatch' && ledger?.autoMergeUnverifiedAt) {
      return {
        ok: false,
        reason: 'head-change-unverified',
        stderrTail: '',
        detail: '分支 head 已被 update-branch 改过但没读到新值，请人工确认（git log）或重开单',
      };
    }
    return verdict;
  }

  let headRefOid = pr.headRefOid;
  let branchUpdated = false;
  if (pr.mergeStateStatus === 'BEHIND') {
    const used = updateBudget(ledger);
    // 判定只发生在真的要发 update 的这一刻：不必 update 的 PR（已 CLEAN）预算耗尽也照常排队。
    if (used >= MAX_UPDATES_PER_ATTEMPT) return { ok: false, reason: 'update-limit', stderrTail: '' };
    const updated = await (options.updateBranch ?? updateBranchAndReread)(dir, pr, options);
    if (!updated?.ok) {
      // update 成功而重读失败：head 已经变了但我们不知道变成什么 —— 一次性上报，不再试。
      if (updated?.reason === 'reread-failed') {
        const unverifiedAt = (typeof options.now === 'function' ? options.now() : new Date()).toISOString();
        await store(dir, { id: ledger.id, autoMergeUnverifiedAt: unverifiedAt });
        return {
          ok: false,
          reason: 'head-change-unverified',
          stderrTail: updated.stderrTail ?? '',
          detail: 'update-branch 已改掉分支 head，但新 sha 没读到；请人工确认（git log）或重开单',
        };
      }
      // 失败的 update 没重跑 CI：不计费，下一轮还能再试。
      return { ok: false, reason: updated?.reason ?? 'update-branch-failed', stderrTail: updated?.stderrTail ?? '' };
    }
    headRefOid = String(updated.headRefOid);
    // #375：update-branch 换掉了 PR 的 head，旧 sha 上那条 gate/concerto 不再适用 —— 立刻给新 head 补盖。
    // 补不上不挡自动合并（CI 还要重跑，下一轮 code_merge 入口还有一次机会），但必须留痕。
    try {
      const restamp = await (options.restampGate ?? restampIfHeadMoved)({ dir, issue: ledger, run, repo: options.repo });
      if (restamp?.ok && restamp.restamped) ledger = { ...ledger, prGateSha: restamp.sha, prGateWarning: '' };
      else if (restamp && !restamp.ok) await store(dir, { id: ledger.id, prGateWarning: `${restamp.code ?? 'UNKNOWN'}：${restamp.reason ?? ''}` });
    } catch (error) {
      try { await store(dir, { id: ledger.id, prGateWarning: `THREW：${String(error?.message ?? error)}` }); } catch { /* 留痕失败也别挡排队 */ }
    }
    // 成功发出 update 才计费（这一次确实会重跑 CI）；没有归零，下一次仍 BEHIND 继续累计。
    const charged = { id: ledger.id, autoMergeHeadSha: headRefOid, autoMergeUpdates: used + 1, autoMergeUnverifiedAt: '' };
    await store(dir, charged);
    ledger = { ...ledger, ...charged };
    // 换了 head 就必须重评：新 head 上的批准/检查可能已经失效，不能拿旧快照的结论去排队。
    const fresh = await (options.readPr ?? ((d, n) => fetchPrByNumber(options.repo, n, run, { cwd: d })))(dir, pr.number);
    if (!fresh?.ok) return { ok: false, reason: 'reread-failed', stderrTail: '', detail: `重取整份 PR 失败：${fresh?.reason ?? ''}` };
    pr = fresh.pr;
    headRefOid = String(pr.headRefOid || headRefOid);
    verdict = evaluateAutoMerge(ledger, pr, options);
    if (!verdict.ok) return verdict;
    branchUpdated = true;
  } else if (updateBudget(ledger) !== 0) {
    // 这次不需要 update（别人把 main 修好了、或分支自己追上去了）：预算归零，别让旧计数压着这个 PR。
    await store(dir, { id: ledger.id, autoMergeUpdates: 0 });
    ledger = { ...ledger, autoMergeUpdates: 0 };
  }
  const enabledAt = pr.autoMergeRequest?.enabledAt
    ?? (typeof options.now === 'function' ? options.now() : new Date()).toISOString();
  // 成功排队也是预算归零点：这次 attempt 到此结束，主干再前进属于下一轮。
  const patch = { id: ledger.id, autoMergeStatus: 'queued', autoMergeEnabledAt: enabledAt, autoMergeHeadSha: headRefOid, autoMergeUpdates: 0, autoMergeUnverifiedAt: '' };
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
    ['mergeable-unknown', {}, { mergeable: 'UNKNOWN' }, options],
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
  // update-branch 之后 GitHub 会短暂回 UNKNOWN：那时说「冲突」是假话，也不能因此把 head 判成没人审过。
  assert(evaluateAutoMerge(issue, { ...pr, mergeable: 'UNKNOWN' }, options).reason === 'mergeable-unknown',
    'UNKNOWN 走独立码，不落进 conflicts');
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
