/**
 * PR 审校回写（#299）：把本地审校结论发到 GitHub PR。
 *
 * 只对「绑定了 PR 的 issue」生效：结论经 recordReview 落账后调用 syncPrReview。
 *  - PASS → 提交 PR review（Approve）；FAIL → Request changes；
 *  - 报告正文作为 PR 评论贴出；两者都带幂等标记
 *    `<!--concerto:review:<issueId>:<headSha>:<verdict>-->`；
 *  - 只有 OPEN 且 head 仍是审校绑定的那个提交才写（避免把旧结论盖到新提交上）；
 *  - 回写失败只返回 warning，绝不回滚本地审校结论。
 *
 * 身份走 `gh` 登录态（runCommand 可注入替身）；非 PR 的 issue 零 gh 调用。
 */

import { runCommand as defaultRunCommand } from './runner.js';
import { parsePrUrl } from './concerto-pr-gh.js';
import { loadGithub, parseRepoSlug } from './concerto-github-config.js';
import { normalizeIssueId } from './concerto-ids.js';
import { trimReport, reportTruncated, REPORT_MAX } from './concerto-review-parse.js';
import { getIssue, upsertIssue } from './concerto-store.js';

/** 收尾一行，避免把整段 gh 输出糊进台账。 */
function tail(text, limit = 800) {
  return String(text ?? '').trim().slice(-limit);
}

function outputOf(r) {
  return `${r?.stdout ?? ''}${r?.stderr ?? ''}`.trim();
}

function tailError(r) {
  return tail(outputOf(r)) || `exit ${r?.code ?? 'null'}`;
}

function repoSlug(value) {
  if (!value) return '';
  const raw = typeof value === 'string' ? value : String(value.slug ?? value.fullName ?? value.repo ?? '');
  return parseRepoSlug(raw)?.slug ?? '';
}

function sameSha(a, b) {
  const x = String(a ?? '').trim().toLowerCase();
  const y = String(b ?? '').trim().toLowerCase();
  if (!x || !y) return false;
  return x === y || (x.length >= 7 && y.startsWith(x)) || (y.length >= 7 && x.startsWith(y));
}

async function runGh(run, argv, dir, timeoutMs) {
  let r;
  try {
    r = await run(argv, { cwd: dir, timeoutMs });
  } catch (error) {
    return { code: null, stdout: '', stderr: String(error?.message ?? error) };
  }
  return {
    code: r?.code ?? null,
    stdout: String(r?.stdout ?? ''),
    stderr: String(r?.stderr ?? ''),
  };
}

/** 幂等标记：同一个 issue、同一个审校提交、同一个结论 → 同一标记。 */
export function reviewMarker(id, sha, verdict) {
  return `<!--concerto:review:${id}:${sha}:${verdict}-->`;
}

/**
 * 组装 review 正文与报告评论正文（两者都带同一 marker，可分别判断是否已发）。
 * 报告按台账上限 REPORT_MAX 截断（trimReport：头尾各半）；台账存的就是这份截断版，
 * 所以截断提示只说明「已截断」，不指向一个并不存在的「完整版」。
 */
export function buildPrReviewBodies({ id, review, sha }) {
  const verdict = String(review?.verdict ?? '').trim();
  const by = String(review?.by ?? '').trim() || '未知';
  const marker = reviewMarker(id, sha, verdict);
  const rawReport = typeof review?.report === 'string' ? review.report : '';
  const bodyText = trimReport(rawReport);
  // 是否截断只看明确来源：台账归一化时落的 reportTruncated 标记，或原始入参本身超过上限。
  const truncated = review?.reportTruncated === true || reportTruncated(rawReport);
  const truncNote = truncated
    ? `\n\n> 报告正文已按 ${REPORT_MAX} 字上限截断（头尾各保留一半）。`
    : '';
  const reviewBody = `本地审校结论：**${verdict}**（issue #${id}，绑定提交 \`${sha}\`，审校者 ${by}）\n\n${marker}`;
  const commentBody = `## 本地审校报告（issue #${id}）\n\n- 结论：**${verdict}**\n- 审校者：${by}\n- 绑定提交：\`${sha}\`\n\n---\n\n${bodyText || '（本地审校报告正文为空）'}${truncNote}\n\n${marker}`;
  return { marker, reviewBody, commentBody, truncated };
}

function skipResult(code, message) {
  return { ok: false, skipped: true, code, message, warning: `PR 审校回写跳过（${code}）：${message}` };
}

function failResult(code, message, extra = {}) {
  return { ok: false, code, message, ...extra, warning: `PR 审校回写失败（${code}）：${message}` };
}

/**
 * 找 PR 目标：prUrl → prNumber（repo 取 issue.repo 或配置）→ prBranch 走 gh pr list。
 * 非 PR 的 issue 返回 { ok:true, skipped:true, reason:'NO_PR' }，不碰网络。
 */
export async function resolvePrTarget({ dir, issue, runCommand = defaultRunCommand, timeoutMs = 60000 } = {}) {
  const parsed = parsePrUrl(issue?.prUrl);
  if (parsed) return { ok: true, repo: parsed.repo, prNumber: String(parsed.prNumber), via: 'prUrl' };

  const prNumber = String(issue?.prNumber ?? '').trim();
  if (prNumber) {
    let repo = repoSlug(issue?.repo);
    if (!repo) repo = repoSlug((await loadGithub(dir).catch(() => null))?.repo);
    return { ok: true, repo, prNumber, via: 'prNumber' };
  }

  const branch = String(issue?.prBranch ?? '').trim();
  if (!branch) return { ok: true, skipped: true, reason: 'NO_PR' };

  let repo = repoSlug(issue?.repo);
  if (!repo) repo = repoSlug((await loadGithub(dir).catch(() => null))?.repo);
  const argv = ['gh', 'pr', 'list', '--state', 'open', '--head', branch];
  if (repo) argv.push('--repo', repo);
  argv.push('--json', 'number,url,headRefOid,state,headRefName');
  const r = await runGh(runCommand, argv, dir, timeoutMs);
  if (r.code !== 0) return { ok: false, code: 'PR_LOOKUP_FAILED', message: `按分支 ${branch} 查 PR 失败：${tailError(r)}` };
  let list;
  try {
    list = JSON.parse(r.stdout || '[]');
    if (!Array.isArray(list)) throw new Error('not an array');
  } catch (error) {
    return { ok: false, code: 'PR_LOOKUP_FAILED', message: `gh pr list 返回无效 JSON：${error.message}` };
  }
  const open = list.find((pr) => String(pr?.state ?? '').toUpperCase() === 'OPEN' && String(pr?.number ?? '').trim());
  if (!open) {
    return { ok: false, skipped: true, code: 'PR_NOT_FOUND', message: `按分支 ${branch} 没有找到 OPEN 的 PR` };
  }
  return { ok: true, repo, prNumber: String(open.number), via: 'prBranch' };
}

/**
 * 把一条已落账的审校结论同步到 GitHub PR。
 *
 * 返回：
 *  - 无 PR：{ ok:true, skipped:true, reason:'NO_PR' }（调用方不落任何字段）
 *  - 成功：{ ok:true, posted, already, event, reviewPosted, commentPosted, verdict, sha, prNumber, repo, url? }
 *  - 跳过/失败：{ ok:false, code, message, warning }（skipped:true 表示明确不写，例如 STALE_HEAD）
 *
 * 幂等：已存在带 marker 的 review / comment 分别跳过对应动作；重复调用不再发。
 * 失败不回滚本地 review，只返回 warning 供调用方记台账/回执。
 */
export async function syncPrReview({ dir, issue, review, runCommand = defaultRunCommand, timeoutMs = 60000 } = {}) {
  const target = await resolvePrTarget({ dir, issue, runCommand, timeoutMs });
  if (target.skipped && target.reason === 'NO_PR') return target;
  if (!target.ok) {
    return target.skipped
      ? skipResult(target.code, target.message)
      : failResult(target.code, target.message);
  }

  const id = normalizeIssueId(issue?.id);
  if (!id) return failResult('NO_ISSUE_ID', 'issue.id 为空，回写不了 PR。');
  const verdict = String(review?.verdict ?? '').trim();
  if (verdict !== 'PASS' && verdict !== 'FAIL') {
    return failResult('BAD_VERDICT', `只回写 PASS / FAIL，收到「${verdict || ''}」。`);
  }
  const sha = String(review?.headSha ?? review?.sha ?? '').trim();
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
    return skipResult('REVIEW_UNBOUND', '审校结论没绑定 commit（缺 headSha/sha），不回写 GitHub。');
  }

  const repoFlag = target.repo ? ['--repo', target.repo] : [];
  const viewArgs = ['gh', 'pr', 'view', target.prNumber, ...repoFlag, '--json', 'state,url,headRefOid,headRefName,baseRefName'];
  const vr = await runGh(runCommand, viewArgs, dir, timeoutMs);
  if (vr.code !== 0) return failResult('PR_READ_FAILED', `读 PR #${target.prNumber} 失败：${tailError(vr)}`);
  let info;
  try {
    info = JSON.parse(vr.stdout || '');
    if (!info || typeof info !== 'object' || Array.isArray(info)) throw new Error('not an object');
  } catch (error) {
    return failResult('PR_READ_FAILED', `gh pr view 返回无效 JSON：${error.message}`);
  }

  const state = String(info.state ?? '').toUpperCase();
  if (state !== 'OPEN') {
    return skipResult('PR_NOT_OPEN', `PR #${target.prNumber} 状态是 ${state || 'UNKNOWN'}，只有 OPEN 才回写审校。`);
  }
  const prHead = String(info.headRefOid ?? '').trim();
  if (!prHead) return failResult('PR_READ_FAILED', `gh pr view 没返回 headRefOid，判不出 PR 是否还在审过的那一版。`);
  if (!sameSha(prHead, sha)) {
    return skipResult('STALE_HEAD',
      `PR #${target.prNumber} 的 head 现在是 ${prHead.slice(0, 12)}，审校绑定的提交是 ${sha.slice(0, 12)}；`
      + '审的不是 PR 现在这一版，跳过回写（本地结论保留）。');
  }

  // 评论与 review 单独分页拉全量：gh pr view 的 comments/reviews 只给首页，超页查不到 marker 会重发。
  const repo = target.repo || parsePrUrl(info.url)?.repo || '';
  if (!repo) return failResult('PR_READ_FAILED', `PR #${target.prNumber} 读不出所属仓库，拉不了完整评论与 review。`);
  const readPages = async (path, label) => {
    const r = await runGh(runCommand, ['gh', 'api', `${path}?per_page=100`, '--paginate', '--slurp'], dir, timeoutMs);
    if (r.code !== 0) return { ok: false, message: `${label}失败：${tailError(r)}` };
    try {
      const parsed = JSON.parse(r.stdout || '[]');
      if (!Array.isArray(parsed)) throw new Error('not an array');
      // --paginate --slurp 的结果是「每页一个数组」；也兼容平铺数组。
      return { ok: true, items: parsed.flatMap((entry) => (Array.isArray(entry) ? entry : [entry])) };
    } catch (error) {
      return { ok: false, message: `${label}返回无效 JSON：${error.message}` };
    }
  };
  const commentsRead = await readPages(`repos/${repo}/issues/${target.prNumber}/comments`, `读 PR #${target.prNumber} 评论`);
  if (!commentsRead.ok) return failResult('PR_READ_FAILED', commentsRead.message);
  const reviewsRead = await readPages(`repos/${repo}/pulls/${target.prNumber}/reviews`, `读 PR #${target.prNumber} review`);
  if (!reviewsRead.ok) return failResult('PR_READ_FAILED', reviewsRead.message);

  const { marker, reviewBody, commentBody } = buildPrReviewBodies({ id, review: { ...review, verdict }, sha });
  const reviews = reviewsRead.items;
  const comments = commentsRead.items;
  const hasMarker = (items) => items.some((x) => String(x?.body ?? '').includes(marker));
  const existingReview = reviews.find((x) => String(x?.body ?? '').includes(marker));
  let reviewDone = Boolean(existingReview);
  let commentDone = hasMarker(comments);

  const intendedFlag = verdict === 'PASS' ? '--approve' : '--request-changes';
  const intendedEvent = verdict === 'PASS' ? 'APPROVE' : 'REQUEST_CHANGES';
  const EVENT_BY_STATE = { APPROVED: 'APPROVE', CHANGES_REQUESTED: 'REQUEST_CHANGES', COMMENTED: 'COMMENT' };
  let event = existingReview ? (EVENT_BY_STATE[String(existingReview.state ?? '').toUpperCase()] ?? intendedEvent) : intendedEvent;
  let reviewPosted = false;
  let commentPosted = false;
  let fallback = '';
  const errors = [];

  if (!reviewDone) {
    const base = ['gh', 'pr', 'review', target.prNumber, ...repoFlag];
    let r = await runGh(runCommand, [...base, intendedFlag, '--body', reviewBody], dir, timeoutMs);
    // GitHub 不允许对自己的 PR 提交 approve / request-changes；退回 COMMENT 类型的 review（正文仍带 marker）。
    if (r.code !== 0 && /own pull request/i.test(outputOf(r))) {
      const retry = await runGh(runCommand, [...base, '--comment', '--body', reviewBody], dir, timeoutMs);
      if (retry.code === 0) {
        r = retry;
        fallback = 'own-pr';
        event = 'COMMENT';
      }
    }
    if (r.code === 0) {
      reviewDone = true;
      reviewPosted = true;
    } else {
      errors.push(`PR review 提交失败：${tailError(r)}`);
    }
  }

  if (!commentDone) {
    const cr = await runGh(runCommand,
      ['gh', 'pr', 'comment', target.prNumber, ...repoFlag, '--body', commentBody], dir, timeoutMs);
    if (cr.code === 0) {
      commentDone = true;
      commentPosted = true;
    } else {
      errors.push(`报告评论发布失败：${tailError(cr)}`);
    }
  }

  const baseResult = {
    verdict, sha, prNumber: target.prNumber, repo: target.repo,
    ...(info.url ? { url: String(info.url) } : {}),
    ...(fallback ? { fallback } : {}),
  };
  if (errors.length) {
    const code = !reviewDone ? 'PR_REVIEW_FAILED' : 'PR_COMMENT_FAILED';
    return failResult(code, errors.join('；'), {
      ...baseResult, event,
      reviewPosted, commentPosted,
      reviewDone, commentDone,
    });
  }
  const already = !reviewPosted && !commentPosted;
  return {
    ok: true, posted: !already, already, event,
    reviewPosted, commentPosted, ...baseResult, marker,
  };
}

/**
 * 压缩成台账里存的一份回执（issue.prReview）。
 * 不写 review 本身，也不改 status；失败原因最多保留 800 字。
 */
export function summarizePrReview(result, { verdict, sha } = {}) {
  const r = result ?? {};
  return {
    at: new Date().toISOString(),
    ...(verdict ? { verdict: String(verdict) } : {}),
    ...(sha ? { sha: String(sha) } : {}),
    ok: r.ok === true,
    ...(r.skipped ? { skipped: true } : {}),
    ...(r.code ? { code: String(r.code) } : {}),
    ...(r.reason && !r.code ? { code: String(r.reason) } : {}),
    ...(r.message ? { message: tail(r.message) } : {}),
    ...(r.prNumber ? { prNumber: String(r.prNumber) } : {}),
    ...(r.repo ? { repo: String(r.repo) } : {}),
    ...(r.event ? { event: String(r.event) } : {}),
    ...(r.already ? { already: true } : {}),
    ...(r.fallback ? { fallback: String(r.fallback) } : {}),
    ...(r.url ? { url: String(r.url) } : {}),
  };
}

/**
 * PR 创建/认领并落账之后的补触发（#299 审校返工）。
 * PR 模式里审校 PASS 落账时 PR 还不存在（recordReview 走 NO_PR）；PR 身份落账后必须再触发一次，
 * 首次审校结论才会出现在 PR 上。用台账里已有的 review 与新写的 prUrl/prNumber，幂等仍由 marker 保证。
 * 任何失败只落 prReview warning，不影响 PR 创建结果。
 */
export async function syncPrReviewAfterPr({ dir, id, runCommand = defaultRunCommand, timeoutMs = 60000 } = {}) {
  const issueId = normalizeIssueId(id);
  if (!issueId) return null;
  let issue;
  try { issue = await getIssue(dir, issueId); } catch { return null; }
  const review = issue?.review;
  if (!review || (review.verdict !== 'PASS' && review.verdict !== 'FAIL')) return null;
  if (!issue.prUrl && !issue.prNumber && !issue.prBranch) return null;
  let result;
  try {
    result = await syncPrReview({ dir, issue, review, runCommand, timeoutMs });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = { ok: false, code: 'PR_SYNC_ERROR', message, warning: `PR 审校回写失败（PR_SYNC_ERROR）：${message}` };
  }
  if (result?.skipped && result.reason === 'NO_PR') return null;
  try {
    await upsertIssue(dir, {
      id: issueId,
      prReview: summarizePrReview(result, { verdict: review.verdict, sha: review.headSha ?? review.sha }),
    });
  } catch { /* 回执落账失败不影响 PR 结果 */ }
  return result;
}
