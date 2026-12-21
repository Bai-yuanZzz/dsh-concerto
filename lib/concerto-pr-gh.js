/**
 * Concerto PR —— gh 身份回读：登录态、PR 列表过滤、按 number 读回并逐字段校验。
 *
 * #118：纯搬家自 `lib/concerto-pr.js`，逻辑未改；只被 concerto-pr-create 单向依赖。
 */

import { fetchPrByNumber } from './concerto-github.js';

/** 收尾一行，避免把整段 git 输出糊到报告里。 */
export function tail(text, limit = 800) {
  return String(text ?? '').trim().slice(-limit);
}

/** gh 是否已登录。返回 { ok, text }。 */
export async function ghAuthStatus(run) {
  const r = await run(['gh', 'auth', 'status']);
  const text = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  return { ok: r.code === 0, text };
}

const PR_JSON_FIELDS = 'id,number,state,url,headRefName,headRefOid,headRepository,headRepositoryOwner,baseRefName,baseRefOid,isDraft,mergedAt,mergeCommit';

export function prIdentity(pr) {
  const prNumber = String(pr?.number ?? '').trim();
  const prId = String(pr?.id ?? '').trim();
  const url = String(pr?.url ?? '').trim();
  const headSha = String(pr?.headRefOid ?? '').trim();
  const baseBranch = String(pr?.baseRefName ?? '').trim();
  const baseSha = String(pr?.baseRefOid ?? '').trim();
  const branch = String(pr?.headRefName ?? '').trim();
  if (!prNumber || !prId || !url || !headSha || !baseBranch || !branch) return null;
  return {
    ok: true, branch, prNumber, prId, url, headSha, baseBranch, ...(baseSha ? { baseSha } : {}),
    state: String(pr.state ?? ''), mergedAt: pr.mergedAt ?? null,
    mergeCommit: pr.mergeCommit?.oid ?? pr.mergeCommit ?? null,
    baseRepo: String(pr.baseRepo ?? pr.baseRepository?.nameWithOwner ?? ''),
    headRepository: pr.headRepository?.name ?? '', headRepositoryOwner: pr.headRepositoryOwner?.login ?? '',
  };
}

export function matchingPr(pr, { base, branch, headOwner }) {
  if (String(pr?.baseRefName ?? '') !== base || String(pr?.headRefName ?? '') !== branch) return false;
  return !headOwner || String(pr?.headRepositoryOwner?.login ?? '').toLowerCase() === headOwner.toLowerCase();
}

export async function listHeadPrs(run, { prRepo, base, branch, headOwner }) {
  const command = ['gh', 'pr', 'list', '--state', 'all', '--head', branch];
  if (prRepo) command.push('--repo', prRepo);
  command.push('--json', PR_JSON_FIELDS);
  let result;
  try { result = await run(command); }
  catch (error) { return { ok: false, reason: String(error?.message ?? error) }; }
  if (result.code !== 0) return { ok: false, reason: tail(result.stderr ?? result.stdout) };
  try {
    const rows = JSON.parse(String(result.stdout ?? ''));
    if (!Array.isArray(rows)) throw new Error('not an array');
    return { ok: true, prs: rows.filter((pr) => matchingPr(pr, { base, branch, headOwner })) };
  } catch (error) { return { ok: false, reason: `gh pr list 返回无效 JSON：${error.message}` }; }
}

export function isOldAttempt(issue, pr, attempt) {
  const previousAttempt = Number(issue?.prAttempt);
  return issue?.prNumber != null && String(issue.prNumber) === String(pr?.number)
    && Number.isSafeInteger(previousAttempt) && previousAttempt > 0 && previousAttempt !== attempt;
}

export function parsePrUrl(value) {
  const match = String(value ?? '').match(/https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#][^\s]*)?/i);
  return match ? { repo: `${match[1]}/${match[2]}`, prNumber: match[3] } : null;
}

export async function readCreatedPr(run, dir, parsed, { base, branch, headOwner, headSha }) {
  const fetched = await fetchPrByNumber(parsed.repo, parsed.prNumber, run, { cwd: dir });
  const identity = fetched.ok ? prIdentity(fetched.pr) : null;
  const state = String(fetched.pr?.state ?? '').toUpperCase();
  const owner = String(fetched.pr?.headRepositoryOwner?.login ?? '');
  if (!identity || !owner || identity.headSha !== headSha || identity.baseBranch !== base
    || identity.branch !== branch || (headOwner && owner.toLowerCase() !== headOwner.toLowerCase())
    || !['OPEN', 'MERGED'].includes(state)) {
    return { ok: false, reason: `PR #${parsed.prNumber} 的身份不完整或 repo/owner/base/head/SHA 不匹配：${fetched.reason ?? ''}` };
  }
  return identity;
}
