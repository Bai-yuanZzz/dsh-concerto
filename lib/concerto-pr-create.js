/**
 * Concerto PR —— 建 PR（gh pr create）、PR 正文规范化，以及 issue 侧的目录/副本簿记。
 *
 * #118：纯搬家自 `lib/concerto-pr.js`，逻辑与 gh 参数一字未改。
 */

import { runCommand } from './runner.js';
import { upsertIssue } from './concerto-store.js';
import { findRepositoryBinding } from './remote-store.js';
import {
  tail, ghAuthStatus, listHeadPrs, prIdentity, isOldAttempt, parsePrUrl, readCreatedPr,
} from './concerto-pr-gh.js';
import { syncPrReviewAfterPr } from './concerto-pr-review.js';
import { ensureForgeWatchForIssue } from './concerto-forge-watch.js';
import { logRemoteWarning } from './watcher-remote.js';
import { patchIdOf, reviewBaseRef, defaultBaseNamesOf } from './concerto-worktree.js';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_BASE = 'main';
export const PR_BRANCH_PREFIX = 'issue/';

/** 四道闸过了才会被要求的那条必需状态检查；分支保护（ruleset）按这个名字认。 */
export const GATE_STATUS_CONTEXT = 'gate/concerto';

/**
 * #375（二审 HIGH）：盖章必须绑住「审校/合并当时看过的那份内容」。
 *
 * 只看 `review.verdict === 'PASS'` 会这样漏：审校之后又往 PR 分支追加了提交 → 补盖照样发 success，
 * 而紧接着 `mergeWorkspace` 用 patch-id 判 `REVIEW_STALE` 拒绝 —— 本地拒绝、GitHub 已经绿了，
 * 人可以在网页上直接把没审过的内容合进 main。这正是本单要堵的那类绕过，不能留。
 *
 * 口径与合并闸一致（`concerto-gates-merge` 里 `review.patchId` 对 `patchIdOf(worktree, issue.review.patchBase)`）：
 * 内容等价才盖。`gh pr update-branch` 的 rebase 属于「内容没变」的正当路径，靠 patch-id 过得去。
 */
/** `origin/main` / `refs/heads/main` / `refs/remotes/origin/main` → `main`：只用来判「两侧是不是同一条基线」。 */
function branchOf(ref) {
  return String(ref ?? '').trim()
    .replace(/^refs\/remotes\//, '')
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '');
}

async function gateContentBinding({ dir, issue, sha, prNumber, run, base }) {
  const recorded = String(issue?.review?.patchBase ?? '').trim();
  const prBase = String(base ?? '').trim();
  // #379（审校 HIGH）：基线名只由写侧落账（`review.patchBase`），闸侧不再自己看 PR 的 `baseRefName`。
  // 写侧永远不知道将来的 PR base；让闸跟随写侧，两侧才必然同名。老台账没有该字段才回落 PR base。
  const useBase = recorded || prBase;
  const baseNote = recorded
    ? ''
    : (prBase ? `台账没有 review.patchBase（老记录），回落用 PR 的基线 ${prBase}` : '');
  const reviewedSha = String(issue?.review?.headSha ?? '').trim();
  if (reviewedSha && reviewedSha === sha) {
    return {
      ok: true, patchId: String(issue?.review?.patchId ?? '').trim(),
      ...(recorded ? { patchBase: recorded } : {}),
    };
  }
  const head = await prHeadPatchId({ dir, sha, prNumber, run, base: useBase });
  if (!head.ok) {
    return {
      // 对外仍是 REVIEW_STALE（一个都别盖），但把判不了的原因单独带上：NO_WORKTREE / NO_ORIGIN /
      // BASE_NOT_FOUND / BASE_FETCH_FAILED 是不同的坏，塌成一个码等于把「仓库没配远端」报成「内容变了」。
      ok: false, code: 'REVIEW_STALE', cause: head.code ?? '',
      reason: `PR 头提交 ${sha.slice(0, 12)} 不是台账记录的那一份，也算不出它的内容指纹（${head.reason}）：判不了等价就不盖章。`,
    };
  }
  // 与合并闸同源，别在这里放宽：`concerto-gates-merge` 里台账没有 `review.patchId` 就一律判
  // `REVIEW_STALE`（无指纹 = 证明不了审过）。这里若回落到「本地副本现头」的指纹，等价于拿没被
  // 审过的内容当期望值 —— PR 头与本地分支一致就盖章，本地闸随后拒合，又变成「GitHub 绿、本地拒」。
  const expected = String(issue?.review?.patchId ?? '').trim();
  if (!expected) {
    return {
      ok: false, code: 'REVIEW_STALE',
      reason: `PR 头提交 ${sha.slice(0, 12)} 不是被审过的那一份，台账里没有审校记下的 patch-id：判不了等价就不盖章（与合并闸同口径）。`,
    };
  }
  if (head.patchId !== expected) {
    // 基线名不一致是真错配（可修），不能混进「审校之后又追加了提交」里 —— 两者要做的事不一样。
    const rb = branchOf(recorded);
    const pb = branchOf(prBase);
    if (rb && pb && rb !== pb) {
      return {
        ok: false, code: 'BASE_MISMATCH', sha,
        reason: `审校时的基线是 ${recorded}，这个 PR 的基线是 ${prBase} —— 两侧算的不是同一段 diff`
          + `（patch-id ${expected.slice(0, 12)} ≠ ${String(head.patchId ?? '').slice(0, 12)}），不盖章。`
          + `要么把 PR 的 base 改回 ${recorded}，要么按这个 base 重审一次：\`code_op dispatch id=${issue?.id ?? '…'} role=reviewer\`。`,
      };
    }
    return {
      ok: false, code: 'REVIEW_STALE', sha,
      reason: `PR 头提交 ${sha.slice(0, 12)} 的内容与审校/合并当时（patch-id ${expected.slice(0, 12)}）不同 —— 审校之后又被追加了提交，不盖章；先走 code_merge 重新审这一份。`,
    };
  }
  const note = [baseNote, head.baseNote].filter(Boolean).join('；');
  return {
    ok: true, patchId: head.patchId,
    ...(head.base ? { patchBase: head.base } : {}),
    ...(note ? { baseNote: note } : {}),
  };
}

/**
 * PR head 的内容指纹：`update-branch` 是服务端造的提交，本地没有 → 先抓 `refs/pull/<n>/head` 再算。
 *
 * #379：基线**不在这里挑** —— 选哪个 ref 由 `reviewBaseRef` 统一决定（写侧 `patchIdOf` 默认走同一个
 * 函数）。这里只负责把 origin 的引用刷新到本地：PR 读回 `baseRefName` 时抓它，读不出才按
 * `defaultBaseNamesOf`（与 `reviewBaseRef` 同一条缺省决策：先 `origin/HEAD`，才 main / master）依次试。
 * 抓不到与「origin 上没有这条分支」是两个失败码，不许塌成一个。`refs/heads/*`（#382 的回落形态）是本地分支，**不抓**：见下面的 `localBase`。
 */
async function prHeadPatchId({ dir, sha, prNumber, run, base }) {
  let fetchNote = '';
  try {
    const fetched = await run(['git', '--no-optional-locks', '-C', dir, 'fetch', '--quiet', '--no-tags', 'origin', `refs/pull/${prNumber}/head`]);
    if (fetched?.code !== 0) fetchNote = tail(fetched?.stderr ?? fetched?.stdout);
  } catch (error) {
    fetchNote = String(error?.message ?? error);
  }
  // #375（三审 FAIL）：基线不能钉本地 `refs/heads/main` —— prMode 下 main 只在 GitHub 侧前进，本地不会自动
  // pull。`update-branch` 之后 PR 头含上游新提交，`diff 本地main...head` 把上游改动一起算进来 → patch-id
  // 必然不等 → `REVIEW_STALE` 拒盖 → 必需检查武装后 PR 永远停在 Expected（「可绕过」变成「卡死」）。
  //
  // #379（审校 HIGH）：传进来的 base 可能是写侧落账的**显式引用**（`origin/develop` / `refs/heads/main`）。
  // 那种要原样用：它正是写侧算那个指纹时用的 ref，再按名字重新解析一次就可能落到另一个 ref，两侧又拆开了。
  const rawBase = String(base ?? '').trim();
  const explicit = /^(refs\/|origin\/)/.test(rawBase);
  // #382：`refs/heads/*` 是**本地分支** —— 它就是写侧算那个指纹时用的那个 ref，origin 上有没有同名分支
  // 与它无关。旧口径先 `git fetch origin refs/heads/<name>`，抓不到就 `BASE_FETCH_FAILED`；而「origin 没有
  // 同名分支」恰是写侧回落成 `refs/heads/*` 的原因（#379 的回落形态），于是这种台账**一次都盖不了**。
  // 本地引用不抓取，原地算，并在 baseNote 里写明这是本地基线（不静默当远端）。
  const localBase = /^refs\/heads\//.test(rawBase);
  const baseName = branchOf(rawBase); // 拿去 origin 抓同名分支用
  // 缺省候选与解析同源（`defaultBaseNamesOf`，含 `origin/HEAD` → develop 这类远端默认分支）：这里若另抄一份
  // `['main','master']`，解析落到 develop 而抓取只刷新 main，闸侧就会拿没刷新的远端跟踪分支算指纹（#382）。
  const names = baseName ? [baseName] : defaultBaseNamesOf(dir).names;
  if (!localBase && await originExists({ dir, run })) {
    let fetchedAny = false;
    for (const name of names) {
      try {
        const fetched = await run(['git', '--no-optional-locks', '-C', dir, 'fetch', '--quiet', '--no-tags', 'origin', `refs/heads/${name}`]);
        if (fetched?.code === 0) { fetchedAny = true; break; }
      } catch { /* 试下一个 */ }
    }
    // 明确指定了 base 却抓不下来：不能拿一只可能过期的本地引用当基线，那正是误判 REVIEW_STALE 的源头。
    if (!fetchedAny && baseName) {
      return { ok: false, code: 'BASE_FETCH_FAILED', reason: `origin 上抓不到基线分支 ${baseName}${fetchNote ? `（${fetchNote}）` : ''}` };
    }
  }
  const resolved = explicit
    ? {
      ok: true,
      ref: rawBase,
      ...(localBase ? { baseNote: `基线 ${baseName || rawBase} 是本地分支，按写侧记的这个 ref 直接算（未向 origin 抓取）` } : {}),
    }
    : reviewBaseRef(dir, { base: baseName });
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, reason: `${resolved.reason}${fetchNote ? `；fetch 也失败：${fetchNote}` : ''}` };
  }
  const now = patchIdOf(dir, resolved.ref, sha);
  if (now?.ok) {
    return {
      ok: true, patchId: String(now.patchId ?? ''), base: resolved.ref,
      ...(resolved.baseNote ? { baseNote: resolved.baseNote } : {}),
    };
  }
  return { ok: false, reason: `${now?.reason ?? 'git 跑不动'}${fetchNote ? `；fetch 也失败：${fetchNote}` : ''}` };
}

/** 有没有 `origin` 远端 —— 决定「抓不到基线」是 NO_ORIGIN 还是 BASE_FETCH_FAILED。 */
async function originExists({ dir, run }) {
  try {
    const res = await run(['git', '--no-optional-locks', '-C', dir, 'remote', 'get-url', 'origin']);
    return res?.code === 0;
  } catch { return false; }
}

/**
 * #375：四道闸（审校 PASS + 判据 PASS + 审计非 FAIL + 测试）都过了，给 PR 的**头提交**打一条
 * 成功状态 `gate/concerto`。手工 `gh pr create` 的 PR 走不到这里 → 那条必需检查永远缺席，
 * 「闸只长在 code_merge 里」这条缝就被 GitHub 自己封上。
 *
 * 只发 success，不发 failure：必需检查**缺席**本身就是没通过（GitHub 显示 Expected / Waiting for
 * status to be reported），而 failure 会在修好、新提交已发 success 之后仍留在旧 sha 上误导人。
 * sha 取自 `gh pr view --json headRefOid`（GitHub 上的头提交），**不取本地 HEAD**：rebase 之后
 * 两者不同，拿本地 HEAD 盖章等于给别人的提交背书。
 */
async function postGateStatusOnce({ run, prNumber, repo, description = 'review+audit+constraints passed', dir, issue } = {}) {
  const n = String(prNumber ?? '').trim();
  if (!n) return { ok: false, code: 'NO_PR_NUMBER', reason: '没有 PR 号，发不了 gate/concerto 状态。' };
  const repoFlag = repo ? ['--repo', repo] : [];
  // baseRefName 是**回落**来源：基线名以写侧落账的 `review.patchBase` 为准（老台账没有才用它），
  // 由 gateContentBinding 决定 —— 闸侧自己挑一次基线正是 #379 的死锁来源。
  const vr = await run(['gh', 'pr', 'view', n, ...repoFlag, '--json', 'state,headRefOid,baseRefName,url']);
  if (vr?.code !== 0) return { ok: false, code: 'PR_READ_FAILED', reason: `读 PR #${n} 失败：${tail(vr?.stderr ?? vr?.stdout)}` };
  let info;
  try {
    info = JSON.parse(vr.stdout || '');
    if (!info || typeof info !== 'object' || Array.isArray(info)) throw new Error('not an object');
  } catch (error) {
    return { ok: false, code: 'PR_READ_FAILED', reason: `gh pr view 返回无效 JSON：${error.message}` };
  }
  const state = String(info.state ?? '').toUpperCase();
  if (state !== 'OPEN') return { ok: false, code: 'PR_NOT_OPEN', reason: `PR #${n} 状态是 ${state || 'UNKNOWN'}，只给 OPEN 的 PR 发状态。` };
  const sha = String(info.headRefOid ?? '').trim();
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return { ok: false, code: 'PR_READ_FAILED', reason: `PR #${n} 读不出 headRefOid，判不出该给哪个提交盖章。` };
  // 内容指纹不匹配就到此为止：一个字的状态都不发（见 gateContentBinding 的注释）。
  const base = String(info.baseRefName ?? '').trim();
  const binding = issue
    ? await gateContentBinding({ dir, issue, sha, prNumber: n, run, base })
    : { ok: true, patchId: '' };
  if (!binding.ok) return { ...binding, sha, context: GATE_STATUS_CONTEXT };
  const slug = repo || parsePrUrl(info.url)?.repo || '';
  if (!slug) return { ok: false, code: 'NO_REPO', reason: `PR #${n} 读不出所属仓库，发不了状态。`, sha };
  const posted = await run(['gh', 'api', '-X', 'POST', `repos/${slug}/statuses/${sha}`,
    '-f', 'state=success', '-f', `context=${GATE_STATUS_CONTEXT}`, '-f', `description=${description}`]);
  if (posted?.code !== 0) {
    return {
      ok: false, code: 'STATUS_POST_FAILED', sha, context: GATE_STATUS_CONTEXT,
      reason: `给 ${sha.slice(0, 12)} 发 ${GATE_STATUS_CONTEXT} 失败：${tail(posted?.stderr ?? posted?.stdout)}`,
    };
  }
  return {
    ok: true, sha, context: GATE_STATUS_CONTEXT, repo: slug, prNumber: n, patchId: binding.patchId,
    ...(binding.baseNote ? { baseNote: binding.baseNote } : {}),
  };
}

/** gh 侧读/写失败（网络抖动、瞬时 5xx）值得再试一次；PR_NOT_OPEN / NO_REPO / NO_PR_NUMBER 重试无意义。 */
// BASE_FETCH_FAILED 也是网络侧抖动（抓 origin/<base> 失败），同样值得再试一次。
const GATE_RETRY_CODES = new Set(['PR_READ_FAILED', 'STATUS_POST_FAILED', 'BASE_FETCH_FAILED']);

export async function postGateStatus(opts = {}) {
  const first = await postGateStatusOnce(opts ?? {});
  if (first?.ok || !GATE_RETRY_CODES.has(String(first?.code ?? ''))) return first;
  // 重试一次；postGateStatusOnce 各路径都返回对象，不需要再判 undefined。
  const second = await postGateStatusOnce(opts ?? {});
  return { ...second, retried: true };
}

/**
 * #375：`concerto pr` / `/concerto-watch pr` 这两个建 PR 入口**不走四道闸**，所以不许盖章。
 * 但也不能让人对着一个永远绿的 CI 猜为什么合不进去 —— 回执里必须提前说清这条 PR 天生拿不到票。
 */
export function ungatedPrNote(id) {
  const n = String(id ?? '').trim() || '<编号>';
  return `\n本 PR 未过本地四道闸（没走 code_merge）：本地不会给 ${GATE_STATUS_CONTEXT} 盖章。`
    + `仓库里配了同名 workflow job（#393）时，闸由 CI 按 PR 头重算，这类 PR 仍可合并；`
    + `没有配的话分支保护会卡住它 —— 要能合并请改走 code_merge id=${n}。`;
}

/**
 * #375：PR 的 head 会变（`gh pr update-branch`、外部追提交、rebase），而盖章只有「建 PR」那一处 →
 * 必需检查一开，这类 PR 会永久停在 Expected，本地分支又已分叉、再跑 code_merge 也推不上去。
 *
 * 补盖做成幂等的：head 与台账 `prGateSha` 相同就**一次 gh 写都不发**（每轮重复盖章会把状态史刷成噪音）；
 * 不同且本地四闸记录仍是 PASS（审计非 FAIL）才重盖，并把新 sha 写回台账。
 */
export async function restampIfHeadMoved({ dir, issue, run, runCommand, repo, description, store = upsertIssue } = {}) {
  const runCmd = run ?? (typeof runCommand === 'function'
    ? (command, opts) => runCommand(command, { cwd: dir, timeoutMs: 180000, ...(opts ?? {}) })
    : shell(dir));
  const n = String(issue?.prNumber ?? '').trim();
  if (!n) return { ok: false, code: 'NO_PR_NUMBER', reason: '台账没有 PR 号，没有可补盖的对象。' };
  // #393：仓库里已经配了 gate/concerto 的 workflow 时，闸由 CI 每次按 PR 头重算，本地再 POST 一条同
  // context 的 status 只会让两个来源互相盖掉（现象③：回执里「已补盖」与 PUSH_FAILED 同框）。
  // 审校①：判据对着**目标分支**（`origin/<base>`）的树 —— `pull_request` 跑的是 base 那一版 workflow，
  // 读副本工作区会把「base 上还没有、本分支才加」的过渡窗口误判成「已有 workflow」：本地不盖章、
  // CI 也起不来，PR 静默停在 Expected。判不出（抓不到 ref）时按「没有」处理，回退本地盖章。
  const baseBranch = String(issue?.baseBranch ?? DEFAULT_BASE).trim() || DEFAULT_BASE;
  const baseRef = `origin/${baseBranch}`;
  // 引用旧了就会把「目标分支上已有同名 job」误判成没有 → 回退本地盖章，两个来源互相盖（旧版现象③）。
  // 抓不动（离线 / 网络抖动）不拦：按旧引用判，宁可多盖一条 status，也不能让 PR 静默停在 Expected。
  // `-C dir` 与 gateWorkflowOnRef 同一个道理：通道的 cwd 不可信，不显式指定就会抓错仓库。
  // 目的端必须写全名 `refs/remotes/origin/<base>`：写成 `origin/<base>` 时 git 会猜成
  // `refs/heads/origin/<base>`，在副本里造一条本地影子分支，还让 `origin/<base>` 变歧义名
  // （本地分支压过远端跟踪引用）→ 之后默认抓取刷了远端，这里仍读旧影子，回退本地盖章。
  // 同仓另两处正确写法：lib/concerto-gates-merge.js 的 refreshReviewBase、lib/concerto-gate-provenance.js 的 resolveFork。
  if (String(dir ?? '').trim()) {
    try {
      await runCmd(['git', '-C', String(dir), '--no-optional-locks', 'fetch', '--no-tags', 'origin',
        `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`]);
    } catch { /* 用旧引用继续 */ }
  }
  const coveredBy = await gateWorkflowOnRef({ dir, run: runCmd, ref: baseRef });
  if (coveredBy) return { ok: true, covered: 'workflow', workflow: coveredBy, prNumber: n };
  // 闸的记录被推翻过就别补章：给新 head 盖章等于替没审过的提交背书。
  const reviewVerdict = String(issue?.review?.verdict ?? '').toUpperCase();
  if (reviewVerdict !== 'PASS') {
    return {
      ok: false, code: 'NOT_GATED',
      reason: `台账审校结论是 ${reviewVerdict || '缺失'}，不给新 head 补盖 ${GATE_STATUS_CONTEXT}。`,
    };
  }
  if (String(issue?.audit?.verdict ?? '').toUpperCase() === 'FAIL') {
    return { ok: false, code: 'AUDIT_FAIL', reason: `审计结论是 FAIL，不给新 head 补盖 ${GATE_STATUS_CONTEXT}。` };
  }
  const read = await runCmd(['gh', 'pr', 'view', n, ...(repo ? ['--repo', String(repo)] : []), '--json', 'state,headRefOid,baseRefName']);
  let info;
  try {
    info = JSON.parse(String(read?.stdout ?? '') || 'null');
  } catch { info = null; }
  if (read?.code !== 0 || !info || typeof info !== 'object') {
    return { ok: false, code: 'PR_READ_FAILED', reason: `读 PR #${n} 的 head 失败：${tail(read?.stderr ?? read?.stdout)}` };
  }
  const sha = String(info.headRefOid ?? '').trim();
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
    return { ok: false, code: 'PR_READ_FAILED', reason: `PR #${n} 读不出 headRefOid，判不出该给哪个提交补盖。` };
  }
  const previous = String(issue?.prGateSha ?? '').trim();
  if (previous && previous === sha) return { ok: true, unchanged: true, sha, prNumber: n };
  const posted = await postGateStatus({
    run: runCmd, prNumber: n, repo: repo ?? issue?.repo ?? '', description, dir, issue,
    base: String(info.baseRefName ?? '').trim(),
  });
  if (!posted?.ok) return posted;
  // 回退本地盖章是因为 base 上还没有同名 job（本分支新加、或压根没配）。这条回退必须显式出现：
  // 它就是个鸡生蛋的过渡窗口 —— workflow 合进目标分支那天起改由 CI 按每个 head 重算。
  const localWorkflow = gateWorkflowOf(dir);
  const covered = localWorkflow
    ? { covered: 'status-fallback', fallbackReason: 'workflow-not-on-base', workflow: localWorkflow }
    : { covered: 'status' };
  try {
    // 同时记内容指纹：下次 head 再变，「等价」按 patch-id 判，不只认 sha。
    await store(dir, { id: String(issue?.id ?? ''), prGateSha: posted.sha, ...(posted.patchId ? { prGatePatchId: posted.patchId } : {}) });
  } catch { /* 记不上台账不阻断盖章，下一轮会按旧 sha 再补一次 */ }
  return { ...posted, ...covered, restamped: true, previous };
}

/**
 * 决定 PR 该在哪个目录跑：issue 的 worktree → 仓库根。
 * 子 Agent 的改动落在 worktree 里；在仓库根跑会推空分支或带上主工作树的脏改动。
 * @param {{dir:string, issue?:object}} opts
 */
export function resolvePrDir(opts = {}) {
  const issue = opts.issue ?? {};
  return String(issue.worktree || opts.dir || '');
}

/** 解析 `git status --porcelain` 输出为改动文件路径数组。 */
export function parsePorcelain(text) {
  return String(text ?? '')
    .split('\n')
    .map((l) => l.replace(/^..\s+/, '').trim())
    .filter(Boolean);
}

/** job 级 `name: gate/concerto`（缩进行）—— 与 ruleset 的 context 逐字比对，workflow 顶层的 name 不算。 */
function isGateJobNameLine(line) {
  return /^\s+name:\s*['"]?gate\/concerto['"]?\s*$/.test(line);
}

/**
 * #393 现象①：仓库里配了 `name: gate/concerto` 的 workflow 时，「闸」就不再是本地那条 commit status。
 *
 * GitHub 的 commit status 挂在某个 sha 上，PR 头一变（update-branch / rebase / 追提交）旧状态就跟着旧
 * sha 作废，分支保护于是回一句 "base branch policy prohibits the merge"；workflow 的 check 则是每个
 * PR 头都重算一遍。所以只要仓库里有这个 job，本地就不再 POST 同 context 的 status —— 两个来源盖同一个
 * context 只会互相覆盖（现象③：回执里「已补盖」与 PUSH_FAILED 同框）。
 *
 * 本函数读的是**工作区**，只用来解释「为什么这次只能本地盖章」；决定让不让位必须用
 * `gateWorkflowOnRef`（对着目标分支的树判，见那里的注释）。
 */
export function gateWorkflowOf(dir) {
  if (!dir) return '';
  const wfDir = join(String(dir), '.github', 'workflows');
  let names = [];
  try {
    names = readdirSync(wfDir).filter((f) => /\.ya?ml$/i.test(f));
  } catch { return ''; }
  for (const f of names) {
    let text = '';
    try { text = readFileSync(join(wfDir, f), 'utf8'); } catch { continue; }
    if (text.split('\n').some(isGateJobNameLine)) return f;
  }
  return '';
}

/**
 * #393 审校①：对着某个 ref 的树判「有没有 gate/concerto job」。
 *
 * `on: pull_request` 的 workflow 由 GitHub 取**目标分支**那一版执行 —— 判据必须同源，否则本单这种
 * 「gate.yml 只在本分支」的情形会被判成「已有 workflow」：本地不盖章（让位），CI 又根本不会起来，
 * PR 静默停在 Expected，正是本单要消灭的形态（只是发生在过渡窗口）。
 *
 * 任何失败（ref 抓不到、git 跑不动）都返回空串 = 「没有」→ 调用方回退本地盖章：宁可多盖一条 status，
 * 也不能让 PR 静默卡住。
 *
 * `dir` 必填：仓库由 `git -C <dir>` 显式钉住，不从命令通道继承 cwd。继承 cwd 时读到的是「谁的
 * 进程在跑」而不是「这单的仓库」—— pr-mode 夹具就是被这条坑到：夹具的 run 跑在仓检出目录，
 * 于是 `origin/main` 上（#393 起有 gate.yml）被判成「已让位」，五条「必须补盖」用例全线红。
 */
export async function gateWorkflowOnRef({ dir, run, ref } = {}) {
  const name = String(ref ?? '').trim();
  if (!name || !String(dir ?? '').trim() || typeof run !== 'function') return '';
  const inRepo = ['git', '-C', String(dir)];
  // 命令通道可能是同步的、也可能抛：统一收成 null，判不出就按「没有」处理。
  const call = async (argv) => {
    try { return await run(argv); } catch { return null; }
  };
  const list = await call([...inRepo, '--no-optional-locks', 'ls-tree', '--name-only', name, '.github/workflows/']);
  if (list?.code !== 0) return '';
  const files = String(list?.stdout ?? '').split('\n').map((s) => s.trim()).filter((f) => /\.ya?ml$/i.test(f));
  for (const path of files) {
    const shown = await call([...inRepo, '--no-optional-locks', 'show', `${name}:${path}`]);
    if (shown?.code !== 0) continue;
    if (String(shown?.stdout ?? '').split('\n').some(isGateJobNameLine)) return path.replace(/^\.github\/workflows\//, '');
  }
  return '';
}

/**
 * #393 审校②：回执里那句「闸怎么盖的」必须按对象形状分支写。
 *
 * 让位（`covered:'workflow'`）时根本没有 sha —— 旧代码无条件下 `String(prGate.sha).slice(0,12)`，
 * 实测打印出的就是字面量 `undefined`，等于报了一件没发生的事。三态各说各的，任何一态都不许缺字段。
 */
export function prGateReceipt(prGate) {
  if (!prGate || typeof prGate !== 'object') return '';
  const context = String(prGate.context ?? GATE_STATUS_CONTEXT);
  if (prGate.covered === 'workflow') {
    return `\n${context} 由 workflow「${prGate.workflow || 'gate/concerto'}」在 PR head 上重算（本提交没有本地盖章）。`;
  }
  if (!prGate.ok) return '';                                   // 失败由 prGateWarning 说，别在这里重复一遍
  const sha = String(prGate.sha ?? '').trim();
  const short = /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 12) : '';
  if (!short) return `\n本地说 ${context} 盖成了，但回执里拿不到提交号（详见 prGateWarning）。`;
  if (prGate.covered === 'status-fallback') {
    return `\n${context} 暂时只能本地盖章：目标分支上还没有这个 workflow（${prGate.fallbackReason || 'workflow-not-on-base'}），`
      + `已给 PR 头提交 ${short} 打上成功状态；合并进目标分支后改由 CI 按每个 head 重算。`;
  }
  return `\n已给 PR 头提交 ${short} 打上 ${context} 成功状态（分支保护认这条，手工 PR 拿不到）。`;
}

/**
 * push 前把「远端到底有没有、抓不抓得下来」判清（#393 现象③），并把基线追进来。
 *
 * **不并远端 issue 分支**（#401 契约优先）：远端这条分支上有本地没有的提交，是「多写者同抢一条分支」的
 * 信号 —— `issue-396` 被 reset 后远端出现 `(forced update)`，中间那版提交丢了、审校报告指向的 sha 在远端
 * 已不存在。自动 `git merge origin/<branch>` 再快进推，等于把「两个会话互相覆盖」合法化，恰好是 #401 要拦的。
 * 这种情形由 `assertAppendOnlyPush` 拒，回执给人工 `git fetch && git merge origin/<branch>` 的替代做法。
 *
 * 追主干（`origin/<base>`）照旧并：落后 base 是常态，并进来才有普通合并提交；真冲突就老实报
 * MERGE_CONFLICT（这次合并回滚掉，冲突要人工在副本里重解）。
 */
export async function syncBranchForPr({ run, base, branch }) {
  // 四审高危：refspec 的**源**必须是远端真名 `refs/heads/<name>`。旧写法
  // `ref.replace('refs/remotes/', 'refs/heads/')` 把 `refs/remotes/origin/X` 拼成 `refs/heads/origin/X`，
  // 两次 fetch 全 `fatal: couldn't find remote ref`，又被 catch 吞成 `ok:true, merged:[]` —— 追远端头
  // 的机制从未生效。字符串拼接只认真 remote 用例，读代码看不出来。
  const call = async (argv) => {
    try { return await run(argv); } catch { return null; }
  };
  const targets = [
    { name: branch, ref: 'refs/remotes/origin/' + branch, src: 'refs/heads/' + branch },
    { name: base, ref: 'refs/remotes/origin/' + base, src: 'refs/heads/' + base },
  ];
  const absent = [];
  const fetched = [];
  const unreachable = [];
  for (const t of targets) {
    // 分开抓：分支首次 push 时远端还没有它，一次失败不该把基线的引用一起拖旧。
    const res = await call(['git', '--no-optional-locks', 'fetch', '--no-tags', 'origin', '+' + t.src + ':' + t.ref]);
    if (res?.code === 0) { fetched.push(t); continue; }
    const err = String(res?.stderr ?? res?.stdout ?? '');
    // 「远端有没有这条分支」靠 ls-remote 判（exit 2 = 没有），**不靠 stderr 文案**：refspec 拼错时报的也是
    // 「couldn't find remote ref」，跟「首次 push」长得一模一样 —— 四审高危正是这样被静默吞掉的。
    const probe = await call(['git', '--no-optional-locks', 'ls-remote', '--exit-code', '--heads', 'origin', t.src]);
    if (probe?.code === 2) { absent.push(t.name); continue; }          // 远端确实没有：首次 push 的正常形态
    if (probe?.code === 0) {                                           // 远端有这条分支却抓不下来 → 真问题，必须冒出来
      return {
        ok: false, code: 'FETCH_FAILED',
        reason: `抓 origin/${t.name} 失败（远端有这条分支，抓取却失败）：${tail(err) || '未知错误'}`,
      };
    }
    // ls-remote 也跑不动（离线 / 远端不可用）：判不出远端有没有，不在这儿硬拦 —— 紧接着的 push 会报真错。
    unreachable.push(t.name);
  }
  const merged = [];
  for (const t of fetched) {
    // #401：远端 issue 分支领先时不替人合（理由见函数注释），只追主干。
    if (t.name === branch) continue;
    const short = 'origin/' + t.name;
    const already = await call(['git', 'merge-base', '--is-ancestor', t.ref, 'HEAD']);
    if (already?.code === 0) continue;                                // 已经在里面：最常见的情况
    const m = await call(['git', '--no-optional-locks', 'merge', '--no-edit', '-m', 'merge ' + short + ' for PR', t.ref]);
    if (m?.code !== 0) {
      const st = await call(['git', 'status', '--porcelain']);
      const conflicts = String(st?.stdout ?? '').split('\n')
        .filter((l) => /^(UU|AA|DD|AU|UA|DU|UD) /.test(l)).map((l) => l.slice(3).trim());
      await call(['git', 'merge', '--abort']);
      return {
        ok: false, code: 'MERGE_CONFLICT', conflicts,
        reason: '并 ' + short + ' 时有冲突（' + (conflicts.join(', ') || '未知文件') + '）：'
          + `这次合并已回滚（副本里不留冲突标记），需人工在副本里 \`git merge ${short}\` 解掉后再重跑。`,
      };
    }
    merged.push(short);
  }
  return { ok: true, merged, absent, ...(unreachable.length ? { unreachable } : {}) };
}

/** 默认命令通道：字符串兼容旧调用，argv 用于不可信参数。 */
function shell(dir) {
  return (command, opts) => runCommand(command, { cwd: dir, timeoutMs: 180000, ...(opts ?? {}) });
}

export async function persistPrIdentity(dir, issue, result, store = upsertIssue) {
  // 本地自建单没有 repoId；PR URL 所属仓库若已绑定，就把归属一起落账，watcher 轮询 PR 时才认得出它。
  let remote = {};
  try {
    const parsed = parsePrUrl(result.url);
    const binding = parsed ? await findRepositoryBinding(dir, parsed.repo) : null;
    if (binding) remote = { repoId: binding.repoId, repo: binding.fullName };
  } catch { /* 绑定读不到不挡落账 */ }
  const stored = await store(dir, {
    id: String(issue.id), status: 'REVIEW', executionStatus: 'REVIEW',
    prUrl: result.url, prBranch: result.branch, prNumber: result.prNumber, prId: result.prId,
    prAttempt: Number(issue.attempt) || 1, headSha: result.headSha, baseBranch: result.baseBranch,
    ...remote,
  });
  if (stored?.ok !== false) {
    try {
      await ensureForgeWatchForIssue(dir, String(issue.id));
    } catch (error) {
      try {
        logRemoteWarning({ type: 'forge-watch', dir, id: String(issue.id), code: String(error?.code ?? 'ENSURE_THROW'), at: new Date().toISOString() });
      } catch { /* 告警失败不挡回执 */ }
    }
  }
  return stored;
}

/** 只有清理成功（含目录已不存在）才清掉副本指针，失败留作人工现场。 */
export async function clearCleanedWorkspace(dir, issue, cleaned, store = upsertIssue) {
  if (!cleaned?.ok) return null;
  return store(dir, { id: String(issue.id), worktree: '' });
}

/** 中和正文原有的远程关闭指令；fenced code block 原样保留。 */
function neutralizeCloses(body) {
  let fence = null;
  const eol = String(body ?? '').includes('\r\n') ? '\r\n' : '\n';
  const result = String(body ?? '').split('\n').map((line) => {
    const opening = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)\r?$/);
    const marker = opening?.[1];
    const validMarker = marker && !(marker[0] === '`' && opening[2].includes('`')) ? marker : null;
    if (fence) {
      if (validMarker && validMarker[0] === fence[0] && validMarker.length >= fence.length && !opening[2].trim()) fence = null;
      return line;
    }
    if (validMarker) { fence = validMarker; return line; }
    return line.replace(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b\s*[:：]?\s*(?=(?:https?:\/\/github\.com\/[^\s]+\/issues\/\d+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+|#\d+|GH-\d+))/gi, 'Related to ');
  }).join('\n');
  return fence ? `${result}${result.endsWith('\n') ? '' : eol}${fence}` : result;
}

export function withGithubCloses(body, githubNumber) {
  const number = String(githubNumber ?? '').trim();
  const text = neutralizeCloses(body);
  return /^\d+$/.test(number) ? `${text.trimEnd()}\n\nCloses #${number}` : text;
}

/**
 * 推侧闸（#401）：issue 分支只许追加 —— 推送前用祖先判定，不看命令文本。
 *
 * 为什么不查字符串：`push -f` 只是通道之一，脚本、子进程、插件内部调用都能推，
 * 只有对 ref 本身做祖先判定才挡得住。`git merge-base --is-ancestor <remote-head> <local-head>`
 * 为 0 就是快进；否则远端有本地没有的提交，推上去只能改历史。
 *
 * argv 必须带 `-C <dir>`：漏了 `-C` 的 git 会继承进程 cwd，判的可能是另一棵树（#396 的实际红）。
 * 远端读不到（没有这条分支 / 没有 origin / ls-remote 失败）按新分支放行 —— 此时 git push 自己会报错，
 * 卡在这里只会把「网络抖一下」升级成「PR 建不出来」。
 * @returns {Promise<{ok:true}|{ok:false, code:string, reason:string}>}
 */
export async function assertAppendOnlyPush({ dir, branch, remote = 'origin', run } = {}) {
  const remoteHead = await run(['git', '-C', dir, 'ls-remote', remote, `refs/heads/${branch}`]);
  const remoteSha = String(remoteHead.stdout ?? '').trim().split(/\s+/)[0] ?? '';
  if (remoteHead.code !== 0 || !/^[0-9a-f]{7,64}$/i.test(remoteSha)) return { ok: true };
  const localHead = await run(['git', '-C', dir, 'rev-parse', 'HEAD']);
  const localSha = String(localHead.stdout ?? '').trim();
  if (localHead.code !== 0 || !localSha) {
    return { ok: false, code: 'HEAD_SHA_FAILED', reason: `无法读取本地 HEAD：${tail(localHead.stderr ?? localHead.stdout)}` };
  }
  if (localSha === remoteSha) return { ok: true };
  const ancestor = await run(['git', '-C', dir, 'merge-base', '--is-ancestor', remoteSha, localSha]);
  if (ancestor.code === 0) return { ok: true };
  const list = await run(['git', '-C', dir, 'rev-list', `${localSha}..${remoteSha}`, '--oneline']);
  const extra = String(list.stdout ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  const shown = list.code === 0 && extra.length ? extra.slice(0, 10).join('、') : remoteSha;
  return {
    ok: false,
    code: 'BRANCH_NOT_FAST_FORWARD',
    reason: `issue 分支只许追加（BRANCH_NOT_FAST_FORWARD）：远端 ${remote}/${branch} 有本地没有的提交：${shown}。`
      + `先 \`git fetch ${remote} && git merge ${remote}/${branch}\` 把远端历史接上，再推；`
      + '确实要换一条历史，让主管开新分支/新单，别在这条分支上强推。',
  };
}

/**
 * 把 issue 的改动提成 PR；重复调用会认领同 head/base 的 OPEN/MERGED PR。
 * 同分支 OPEN PR 只有本地 HEAD 与 PR head 同一个 SHA 才算幂等复用；有新提交必须 push 并回读新身份。
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, branch?:string, url?:string,
 *   prNumber?:string, prId?:string, headSha?:string, baseBranch?:string}>}
 */
export async function createPr(opts) {
  const dir = opts?.dir;
  const issue = opts?.issue ?? {};
  const id = String(issue.id ?? '').trim();
  const run = opts?.run ?? shell(dir);
  const base = String(opts?.base ?? DEFAULT_BASE).trim() || DEFAULT_BASE;
  // 默认 issue/<id> 保持对外兼容；调用方（worktree 副本）传实际分支 issue-<id>，免得把副本切到别的分支。
  const branch = String(opts?.branch ?? '').trim() || `${PR_BRANCH_PREFIX}${id}`;
  const attempt = Number(issue.attempt) || 1;
  const prRepo = String(opts?.prRepo ?? '').trim();
  const prHeadOwner = String(opts?.prHeadOwner ?? '').trim();

  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'createPr 需要 issue.id。' };
  if (!dir) return { ok: false, code: 'NO_DIR', reason: 'createPr 需要仓库目录。' };

  const inside = await run(['git', 'rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0) return { ok: false, code: 'NOT_A_REPO', reason: `不是 git 仓库：${tail(inside.stderr ?? inside.stdout)}` };
  const auth = await ghAuthStatus(run);
  if (!auth.ok) {
    return { ok: false, code: 'GH_NOT_AUTHED', reason: 'gh 未登录。请先在本机运行 `gh auth login`（选 github.com，勾选 git 凭据）。', text: auth.text };
  }

  // 推送前先查，旧 attempt 的 OPEN PR 不能被新提交覆盖。
  const lookup = { prRepo, base, branch, headOwner: prHeadOwner };
  const existing = await listHeadPrs(run, lookup);
  if (!existing.ok) return { ok: false, code: 'PR_LOOKUP_FAILED', reason: existing.reason };
  let openIdentity = null;
  for (const candidate of existing.prs) {
    const state = String(candidate.state ?? '').toUpperCase();
    if (state === 'OPEN' || state === 'MERGED') {
      const identity = prIdentity(candidate);
      if (!identity) return { ok: false, code: 'PR_IDENTITY_FAILED', reason: `现有 PR #${candidate.number} 身份不完整，拒绝继续 checkout/push/create。` };
      if (isOldAttempt(issue, candidate, attempt)) {
        if (state === 'OPEN') return { ok: false, code: 'PR_ATTEMPT_CONFLICT', reason: `旧 attempt 的 PR #${candidate.number} 仍 OPEN，请先关闭或人工处理。` };
        continue;
      }
      if (state === 'MERGED') return identity;
      openIdentity = identity;
      break;
    }
  }

  const cur = (await run(['git', 'rev-parse', '--abbrev-ref', 'HEAD'])).stdout?.trim() ?? '';
  if (cur !== branch) {
    const co = cur === base || cur === ''
      ? await run(['git', 'checkout', '-b', branch])
      : await run(['git', 'checkout', '-B', branch]);
    if (co.code !== 0) return { ok: false, code: 'CHECKOUT_FAILED', reason: tail(co.stderr ?? co.stdout) };
  }

  const st = await run(['git', 'status', '--porcelain']);
  if (String(st.stdout ?? '').trim()) {
    await run(['git', 'add', '-A']);
    const msg = String(opts?.title ?? issue.title ?? `issue #${id}`);
    const cm = await run(['git', 'commit', '-m', msg]);
    if (cm.code !== 0) return { ok: false, code: 'COMMIT_FAILED', reason: tail(cm.stderr ?? cm.stdout) };
  }

  // #393：push 之前先判清远端状态、并把基线追进来（远端 issue 分支领先一律拒，见 syncBranchForPr 注释）。
  const sync = await syncBranchForPr({ run, base, branch });
  if (!sync.ok) return sync;
  const headResult = await run(['git', 'rev-parse', 'HEAD']);
  const headSha = String(headResult.stdout ?? '').trim();
  if (headResult.code !== 0 || !headSha) return { ok: false, code: 'HEAD_SHA_FAILED', reason: tail(headResult.stderr ?? headResult.stdout) || '无法读取 head SHA。' };
  if (openIdentity && openIdentity.headSha === headSha) return openIdentity;

  const appendOnly = await assertAppendOnlyPush({ dir, branch, run });
  if (!appendOnly.ok) return appendOnly;

  const push = await run(['git', 'push', '-u', 'origin', branch]);
  if (push.code !== 0) {
    // 审校 4：`unreachable` 只进 sync 的返回值就没人看得见了。判不出远端有没有这条分支时，
    // push 的报错容易被读成「远端根本没有这条分支」—— 把「判不出」写进同一个回执。
    const blind = sync.unreachable?.length
      ? `\n判不出远端有没有这些引用（ls-remote 跑不动，离线 / 远端不可用）：${sync.unreachable.join('、')}；`
        + '别把上面的报错当成「远端没有这条分支」。'
      : '';
    return { ok: false, code: 'PUSH_FAILED', reason: tail(push.stderr ?? push.stdout) + blind };
  }
  if (openIdentity) {
    const parsed = parsePrUrl(openIdentity.url);
    if (!parsed) return { ok: false, code: 'PR_IDENTITY_FAILED', reason: `已有 PR #${openIdentity.prNumber} 的 URL 无法解析：${openIdentity.url}` };
    if (prRepo && parsed.repo.toLowerCase() !== prRepo.toLowerCase()) {
      return { ok: false, code: 'PR_IDENTITY_FAILED', reason: `已有 PR 指向其他仓库 ${parsed.repo}，拒绝认领。` };
    }
    const identity = await readCreatedPr(run, dir, parsed, { base, branch, headOwner: prHeadOwner, headSha });
    if (!identity.ok) return { ok: false, code: 'PR_PUSH_VERIFY_FAILED', reason: identity.reason };
    return identity;
  }

  const prTitle = String(opts?.title ?? issue.title ?? `issue #${id}`);
  const rawBody = String(opts?.body ?? issue.body ?? `自动为 issue #${id} 生成的 PR。`);
  const prBody = withGithubCloses(rawBody, issue.githubNumber);
  const headArg = prHeadOwner ? `${prHeadOwner}:${branch}` : branch;
  const command = ['gh', 'pr', 'create', '--base', base, '--head', headArg];
  if (prRepo) command.push('--repo', prRepo);
  command.push('--title', prTitle, '--body', prBody);
  let pr;
  try { pr = await run(command); }
  catch (error) { pr = { code: 1, stderr: String(error?.message ?? error) }; }

  const output = `${pr.stdout ?? ''}\n${pr.stderr ?? ''}`;
  const parsed = parsePrUrl(output);
  if (pr.code !== 0) {
    if (!parsed) return { ok: false, code: 'PR_FAILED', reason: `${tail(output)}\ncreate 失败且输出中没有可回读的 PR URL。`.trim() };
    if (prRepo && parsed.repo.toLowerCase() !== prRepo.toLowerCase()) {
      return { ok: false, code: 'PR_FAILED', reason: `create 输出指向其他仓库 ${parsed.repo}，拒绝认领。` };
    }
    const identity = await readCreatedPr(run, dir, parsed, { base, branch, headOwner: prHeadOwner, headSha });
    if (!identity.ok || isOldAttempt(issue, { number: identity.prNumber }, attempt)) {
      return { ok: false, code: 'PR_FAILED', reason: identity.reason ?? `PR #${parsed.prNumber} 属于旧 attempt，拒绝认领。` };
    }
    return identity;
  }

  if (!parsed) return { ok: false, code: 'PR_IDENTITY_FAILED', reason: `gh pr create 未返回可识别的 PR URL：${tail(output)}` };
  if (prRepo && parsed.repo.toLowerCase() !== prRepo.toLowerCase()) {
    return { ok: false, code: 'PR_IDENTITY_FAILED', reason: `create 输出指向其他仓库 ${parsed.repo}。` };
  }
  const identity = await readCreatedPr(run, dir, parsed, { base, branch, headOwner: prHeadOwner, headSha });
  if (!identity.ok) return { ok: false, code: 'PR_IDENTITY_FAILED', reason: identity.reason };
  return identity;
}

/** PR 正文：本地单号 + 验收摘要（issue.report 优先，退回标题）。Closes #n 由 withGithubCloses 追加。 */
export function prBodyForIssue(issue) {
  const id = String(issue?.id ?? '');
  const raw = String(issue?.report ?? '').trim() || String(issue?.title ?? '').trim();
  const summary = raw.length > 1500 ? `${raw.slice(0, 1500)}…` : raw;
  // #393：写域走 PR 正文里的机器可读标记（CI 侧 scripts/ci-gate.mjs 用同一个 scope 跑 outside-write-scope）。
  // 台账不进版本库，正文是唯一能把「这单允许改哪里」带给 CI 的通道。
  const scope = (Array.isArray(issue?.write_scope) ? issue.write_scope : [])
    .map((x) => String(x ?? '').trim()).filter(Boolean);
  const scopeLine = scope.length ? `\n<!-- concerto-write-scope: ${scope.join(', ')} -->\n` : '';
  // 审校③：声明删除（`declaredDeletes`）也走正文通道 —— CI 侧 ci-gate.mjs 已经认它。只写写域不写它，
  // 声明删除的单会出现「本地闸过、CI 红」：同名 context 两个来源给出相反结论。
  const deletes = (Array.isArray(issue?.declaredDeletes) ? issue.declaredDeletes : [])
    .map((x) => String(x ?? '').trim()).filter(Boolean);
  const deleteLine = deletes.length ? `\n<!-- concerto-declared-deletes: ${deletes.join(', ')} -->\n` : '';
  return `本地单号：#${id}\n\n## 验收摘要\n\n${summary || '（无）'}\n${scopeLine}${deleteLine}`;
}

/**
 * code_merge 的 PR 模式入口：复用 createPr 完成 push + gh pr create（已有同分支 OPEN PR 幂等复用），
 * 成功后落 prUrl/prBranch 等执行身份并保持 REVIEW；失败原样返回错误码，台账状态不改、副本保留。
 */
export async function submitPrForIssue({ dir, issue, runCommand, title, body, description } = {}) {
  if (typeof runCommand !== 'function') return { ok: false, code: 'NO_RUN_COMMAND', reason: 'PR 模式需要 runCommand。' };
  const prDir = resolvePrDir({ dir, issue });
  const run = (command, opts) => runCommand(command, { cwd: prDir, timeoutMs: 180000, ...(opts ?? {}) });
  const res = await createPr({
    dir: prDir,
    issue,
    run,
    branch: `issue-${String(issue?.id ?? '').replace(/^#/, '').trim()}`,
    base: issue?.baseBranch || DEFAULT_BASE,
    title: title ?? issue?.title ?? `issue #${issue?.id ?? ''}`,
    body: body ?? prBodyForIssue(issue),
    prRepo: issue?.prRepo ?? '',
    prHeadOwner: issue?.prHeadOwner ?? '',
  });
  if (!res?.ok) return res;
  let stored;
  try {
    stored = await persistPrIdentity(dir, issue, res);
  } catch (error) {
    return { ok: false, code: 'PR_PERSIST_FAILED', reason: String(error?.message ?? error), url: res.url, branch: res.branch };
  }
  if (stored?.ok === false || stored?.ledgerFailed) {
    return { ok: false, code: 'PR_PERSIST_FAILED', reason: stored.note ?? stored.reason ?? 'PR 身份写台账失败', url: res.url, branch: res.branch };
  }
  // #299：审校 PASS 落账时 PR 还没有（NO_PR）；PR 身份落账后补触发一次审校回写，失败只回 warning。
  let prReview;
  try {
    prReview = await syncPrReviewAfterPr({ dir, id: String(issue?.id ?? ''), runCommand });
  } catch { /* 补触发失败不影响 PR 结果 */ }
  // #375：本函数只在这四道闸全过之后被调（code_merge / 自动合并两条路径同此），
  // 于是给 PR 的头提交补上那条必需状态检查 —— 手工 `gh pr create` 的 PR 永远拿不到它。
  // #393：闸已由 workflow 提供时不再 POST 同 context 的 status（见 gateWorkflowOf）。
  // 审校①：让位判据对着目标分支（`origin/<base>`）的树 —— `pull_request` 跑的是 base 那一版 workflow。
  const gateWorkflow = await gateWorkflowOnRef({ dir: prDir, run, ref: `origin/${String(issue?.baseBranch || DEFAULT_BASE).trim() || DEFAULT_BASE}` });
  let prGate;
  if (gateWorkflow) {
    prGate = { ok: true, covered: 'workflow', workflow: gateWorkflow, context: GATE_STATUS_CONTEXT };
  } else {
    try {
      prGate = await postGateStatus({
        run, prNumber: res.prNumber, repo: parsePrUrl(res.url)?.repo ?? '', description, dir: prDir, issue,
      });
    } catch (error) {
      prGate = { ok: false, code: 'STATUS_POST_THREW', reason: String(error?.message ?? error) };
    }
    // base 上还没有同名 job = 过渡窗口（本分支新加 workflow，或仓库压根没配）：本地盖章是唯一能过
    // 分支保护的路径，但必须写清「为什么回退」，否则看起来像让位了、其实没有 —— 静默才是问题。
    if (prGate?.ok) {
      const localWorkflow = gateWorkflowOf(prDir);
      prGate = localWorkflow
        ? { ...prGate, covered: 'status-fallback', fallbackReason: 'workflow-not-on-base', workflow: localWorkflow }
        : { ...prGate, covered: 'status' };
    }
  }
  // 记下盖的是哪个 sha：head 之后变了，restampIfHeadMoved 靠它判「要不要补盖」。
  if (prGate?.ok && prGate.sha) {
    try {
      await upsertIssue(dir, {
        id: String(issue?.id ?? ''),
        prGateSha: prGate.sha,
        ...(prGate.patchId ? { prGatePatchId: prGate.patchId } : {}),
      });
    } catch { /* 记不上台账不阻断 PR */ }
  }
  const gateWarning = prGate?.ok ? '' : `PR 已建好，但 ${GATE_STATUS_CONTEXT} 状态没发出去（${prGate?.code ?? 'UNKNOWN'}）：`
    + `${prGate?.reason ?? '未知错误'}\n分支保护要求这条检查时，PR 会停在「Expected — Waiting for status to be reported」。`
    + `手工补发：gh api -X POST repos/<owner>/<repo>/statuses/${prGate?.sha ?? '<head sha>'} -f state=success -f context=${GATE_STATUS_CONTEXT}`;
  return {
    ...res,
    prGate,
    ...(gateWarning ? { prGateWarning: gateWarning } : {}),
    ...(prReview?.warning ? { prReview, prReviewWarning: prReview.warning } : {}),
  };
}
