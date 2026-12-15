/**
 * concerto / concerto-github-writeback —— 回写 GitHub（本地 → 远程）。
 *
 * 从 concerto-github 拆出（原文件注释的搬家，零行为变化）：
 *   - postIssueComment / closeIssue：直接 API 回写
 *   - writeBackIssue：把一条本地已结算的 issue 回写 GitHub（结算评论带幂等标记 + 可选关单）
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 取 default）。
 */
import {
  API_BASE,
  ghHeaders,
  loadGithubToken,
  parseRepoSlug,
} from './concerto-github-config.js';
import { statusLabelFor, statusLabelNames } from './status-labels.js';
import { getIssue, upsertIssue } from './concerto-store.js';

/**
 * 给某条 issue 发一条评论（回写处理结果 / PR 链接）。
 * @returns {Promise<{ok:true,url?:string}|{ok:false,code:string,reason:string}>}
 */
export async function postIssueComment(repoRoot, cfg, number, body, fetchImpl, tokenOverride) {
  const parsed = parseRepoSlug(cfg?.repo);
  const n = String(number ?? '').trim();
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: '没有配置仓库（owner/name）。' };
  if (!n) return { ok: false, code: 'NO_NUMBER', reason: '缺少 issue 编号。' };
  const text = String(body ?? '').trim();
  if (!text) return { ok: false, code: 'EMPTY_BODY', reason: '评论正文为空。' };
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { ok: false, code: 'NO_FETCH', reason: '当前 Node 没有全局 fetch。' };
  const token = tokenOverride !== undefined ? String(tokenOverride ?? '') : (repoRoot ? await loadGithubToken(repoRoot) : '');
  const url = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues/${encodeURIComponent(n)}/comments`;
  let res;
  try {
    res = await doFetch(url, { method: 'POST', headers: { ...ghHeaders(token), 'content-type': 'application/json' }, body: JSON.stringify({ body: text }) });
  } catch (error) { return { ok: false, code: 'NETWORK', reason: String(error?.message ?? error) }; }
  if (res?.status === 401 || res?.status === 403) return { ok: false, code: 'AUTH', reason: `GitHub ${res.status}：token 无权评论。` };
  if (res?.status === 410 || res?.status === 404) return { ok: false, code: 'NOT_FOUND', reason: `issue #${n} 不存在或已删。` };
  if (!res?.ok) return { ok: false, code: 'HTTP', reason: `GitHub 返回 ${res?.status ?? '?'}。` };
  let data = {};
  try { data = await res.json(); } catch { /* 有的响应无 body */ }
  return { ok: true, url: String(data?.html_url ?? '') };
}

/**
 * 关闭一条 issue（结算/PR 合并后回写状态）。
 * @returns {Promise<{ok:true}|{ok:false,code:string,reason:string}>}
 */
export async function closeIssue(repoRoot, cfg, number, fetchImpl, tokenOverride) {
  const parsed = parseRepoSlug(cfg?.repo);
  const n = String(number ?? '').trim();
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: '没有配置仓库（owner/name）。' };
  if (!n) return { ok: false, code: 'NO_NUMBER', reason: '缺少 issue 编号。' };
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { ok: false, code: 'NO_FETCH', reason: '当前 Node 没有全局 fetch。' };
  const token = tokenOverride !== undefined ? String(tokenOverride ?? '') : (repoRoot ? await loadGithubToken(repoRoot) : '');
  const url = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues/${encodeURIComponent(n)}`;
  let res;
  try {
    res = await doFetch(url, { method: 'PATCH', headers: { ...ghHeaders(token), 'content-type': 'application/json' }, body: JSON.stringify({ state: 'closed' }) });
  } catch (error) { return { ok: false, code: 'NETWORK', reason: String(error?.message ?? error) }; }
  if (res?.status === 401 || res?.status === 403) return { ok: false, code: 'AUTH', reason: `GitHub ${res.status}：token 无权关单。` };
  if (!res?.ok) return { ok: false, code: 'HTTP', reason: `GitHub 返回 ${res?.status ?? '?'}。` };
  return { ok: true };
}

/**
 * #298 本地状态 → GitHub `status:*` 机器标签。
 * 只做两件事：缺目标标签就加这一枚；其它 `status:*` 标签逐枚 DELETE。
 * 绝不 PATCH 整张 labels 列表、绝不碰人类标签。失败只回执告警，本地状态不进这个函数、不会被回滚。
 * @returns {Promise<{ok:boolean, skipped?:boolean, code?:string, reason?:string, number?:string,
 *   targetLabel?:string, added?:boolean, removed?:string[], failed?:Array<object>}>}
 */
async function syncIssueStatusLabelOnce({ repoRoot, cfg, issue, status, fetchImpl, tokenOverride }) {
  const parsed = parseRepoSlug(cfg?.repo);
  if (!parsed) return { ok: false, skipped: true, code: 'NO_REPO', reason: '没有配置仓库（owner/name）。' };
  const number = issue?.githubNumber ?? (issue?.source === 'github' ? issue?.id : null);
  if (!number) return { ok: true, skipped: true, code: 'NOT_GITHUB_ISSUE', reason: '该 issue 不关联 GitHub。' };
  const wantedStatus = status ?? issue?.status;
  const targetLabel = statusLabelFor(wantedStatus);
  if (!targetLabel) {
    return {
      ok: false, skipped: true, code: 'UNKNOWN_STATUS',
      reason: `状态 ${JSON.stringify(wantedStatus)} 没有对应的 status:* 标签。`,
    };
  }
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { ok: false, skipped: true, code: 'NO_FETCH', reason: '当前 Node 没有全局 fetch。' };
  const token = tokenOverride !== undefined ? String(tokenOverride ?? '') : (repoRoot ? await loadGithubToken(repoRoot) : '');
  const n = encodeURIComponent(String(number));
  const base = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues/${n}`;
  const result = {
    ok: true, skipped: false, number: String(number), targetLabel, added: false, removed: [], failed: [],
  };
  let res;
  try {
    res = await doFetch(base, { method: 'GET', headers: ghHeaders(token) });
  } catch (error) {
    return { ...result, ok: false, code: 'NETWORK', reason: String(error?.message ?? error) };
  }
  if (res?.status === 401 || res?.status === 403) {
    return { ...result, ok: false, code: 'AUTH', reason: `GitHub ${res.status}：token 无权读取 issue 标签。` };
  }
  if (res?.status === 404 || res?.status === 410) {
    return { ...result, ok: false, code: 'NOT_FOUND', reason: `issue #${number} 不存在或已删。` };
  }
  if (!res?.ok) return { ...result, ok: false, code: 'HTTP', reason: `读取 issue 标签失败：GitHub 返回 ${res?.status ?? '?'}。` };
  let data = {};
  try { data = await res.json(); } catch { /* 无 body */ }
  const current = [...new Set(statusLabelNames(data?.labels))];
  const targetLower = targetLabel.toLowerCase();
  if (!current.some((name) => name.toLowerCase() === targetLower)) {
    let addRes;
    try {
      addRes = await doFetch(`${base}/labels`, {
        method: 'POST',
        headers: { ...ghHeaders(token), 'content-type': 'application/json' },
        body: JSON.stringify({ labels: [targetLabel] }),
      });
    } catch (error) {
      return { ...result, ok: false, code: 'NETWORK', reason: `添加标签 ${targetLabel} 失败：${String(error?.message ?? error)}` };
    }
    if (!addRes?.ok) {
      const status = Number(addRes?.status) || 0;
      return {
        ...result, ok: false,
        code: status === 401 || status === 403 ? 'AUTH' : 'HTTP',
        reason: `添加标签 ${targetLabel} 失败：GitHub 返回 ${addRes?.status ?? '?'}；本地状态保持 ${wantedStatus}。`,
        failed: [{ action: 'add', label: targetLabel, status, reason: `GitHub 返回 ${addRes?.status ?? '?'}` }],
      };
    }
    result.added = true;
  }
  for (const name of current) {
    if (name.toLowerCase() === targetLower) continue;
    let delRes;
    const url = `${base}/labels/${encodeURIComponent(name)}`;
    try {
      delRes = await doFetch(url, { method: 'DELETE', headers: ghHeaders(token) });
    } catch (error) {
      result.failed.push({ action: 'remove', label: name, status: 0, reason: String(error?.message ?? error) });
      continue;
    }
    if (delRes?.ok || delRes?.status === 404) {
      result.removed.push(name);
      continue;
    }
    result.failed.push({ action: 'remove', label: name, status: Number(delRes?.status) || 0, reason: `GitHub 返回 ${delRes?.status ?? '?'}` });
  }
  if (result.failed.length) {
    result.ok = false;
    result.code = result.failed.some((f) => f.status === 401 || f.status === 403) ? 'AUTH' : 'HTTP';
    result.reason = `以下 status:* 标签未移除：${result.failed.map((f) => f.label).join('、')}；本地状态保持 ${wantedStatus}。`;
  }
  return result;
}

/**
 * #298 审校：标签写回结果落本地「待收敛」标记（statusLabelPending）——
 * 失败时记下本地当前状态，下一轮 fresh 抓取的旧 status:* 标签不得把它覆盖回退（见 remote-sync.js）；
 * 成功后清掉。只碰标记字段，不动 status/executionStatus。
 */
async function recordStatusLabelPending({ repoRoot, issue, status }, result) {
  if (!repoRoot || !issue?.id || !result) return;
  try {
    const id = String(issue.id);
    const row = await getIssue(repoRoot, id);
    if (!row) return;
    const current = String(row.statusLabelPending ?? '').trim().toUpperCase();
    if (result.ok === true && !result.skipped) {
      if (current) await upsertIssue(repoRoot, { id, statusLabelPending: '' });
      return;
    }
    if (result.ok === false && !result.skipped) {
      const wanted = String(status ?? issue?.status ?? '').trim().toUpperCase();
      if (wanted && statusLabelFor(wanted) && wanted !== current) {
        await upsertIssue(repoRoot, { id, statusLabelPending: wanted });
      }
    }
  } catch { /* 标记写不进去不改变同步回执；本地状态本身仍在 */ }
}

export async function syncIssueStatusLabel(opts) {
  const result = await syncIssueStatusLabelOnce(opts);
  await recordStatusLabelPending(opts, result);
  return result;
}

/**
 * 把一条本地已结算的 issue 回写 GitHub：评论结果（+ PR 链接），可选关单。
 * 只处理来源是 GitHub 的 issue（issue.source==='github' 或有 githubNumber）。
 * @param {{repoRoot:string, cfg:object, issue:object, close?:boolean, fetchImpl?:Function}} opts
 * @returns {Promise<{ok:boolean, skipped?:boolean, comment?:boolean, closed?:boolean, code?:string, reason?:string}>}
 */
export async function writeBackIssue({ repoRoot, cfg, issue, close = false, fetchImpl, token, skipStatusLabelSync = false }) {
  const parsed = parseRepoSlug(cfg?.repo);
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: '没有配置仓库。' };
  const number = issue?.githubNumber ?? (issue?.source === 'github' ? issue?.id : null);
  if (!number) return { ok: true, skipped: true, reason: '该 issue 不是来自 GitHub。' };
  const ic = cfg?.intervalMs; // 只为 lint 不报未使用，实际无用途
  void ic;
  const lines = [];
  const st = String(issue?.status ?? '').toUpperCase();
  // 幂等标记：重试/重扫时不重复发同一结算评论。
  const marker = `<!--concerto:issue:${issue?.id}:${st}-->`;
  if (issue?.prUrl) lines.push(`已建 PR：${issue.prUrl}`);
  if (issue?.report) lines.push(`处理结果：${String(issue.report).slice(0, 1500)}`);
  if (issue?.error) lines.push(`处理失败：${String(issue.error).slice(0, 800)}`);
  if (!lines.length) lines.push(st === 'DONE' ? '已完成。' : `状态：${st || '未知'}`);
  lines.push(marker);
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  let duplicateComment = false;
  if (doFetch && repoRoot) {
    // 只在能读评论列表时做幂等检查；读不到就照发（乐观）。
    const parsed0 = parseRepoSlug(cfg?.repo);
    if (parsed0) {
      try {
        const tok = token !== undefined ? String(token ?? '') : (await loadGithubToken(repoRoot));
        const listUrl = `${API_BASE}/repos/${parsed0.owner}/${parsed0.repo}/issues/${encodeURIComponent(number)}/comments?per_page=100`;
        const r = await doFetch(listUrl, { method: 'GET', headers: ghHeaders(tok) });
        if (r?.ok) {
          const list = await r.json();
          if (Array.isArray(list) && list.some((c) => String(c?.body ?? '').includes(marker))) {
            duplicateComment = true;
          }
        }
      } catch { /* 幂等检查失败不阻塞回写 */ }
    }
  }
  const comment = duplicateComment
    ? { ok: true, skipped: true }
    : await postIssueComment(repoRoot, cfg, number, lines.join('\n\n'), fetchImpl, token);
  const out = {
    ok: true,
    comment: comment.ok && !duplicateComment,
    ...(duplicateComment ? { skipped: true, reason: '结算评论已存在，跳过重复回写。' } : {}),
    ...(comment.ok ? {} : { code: comment.code, reason: comment.reason }),
  };
  if (close) {
    const c = await closeIssue(repoRoot, cfg, number, fetchImpl, token);
    out.closed = c.ok;
    if (!c.ok) { out.ok = false; out.code = c.code; out.reason = c.reason; }
  }
  // 状态真源：本地状态变化只动 status:* 机器标签；失败不影响本地状态，只回执告警。
  // 调用方刚结算时已经同步过标签（settleIssue 返回值带 statusLabelSynced），跳过这次重复 GET。
  if (!skipStatusLabelSync) {
    const labelSync = await syncIssueStatusLabel({ repoRoot, cfg, issue, status: st, fetchImpl, tokenOverride: token });
    if (!labelSync.skipped || labelSync.code === 'UNKNOWN_STATUS') {
      out.statusLabel = labelSync.ok
        ? { ok: true, targetLabel: labelSync.targetLabel, added: labelSync.added, removed: labelSync.removed }
        : { ok: false, code: labelSync.code, reason: labelSync.reason };
      if (!labelSync.ok) out.warnings = [...(out.warnings ?? []), labelSync.reason];
    }
  }
  return out;
}
