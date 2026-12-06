/**
 * dsh-agent-team-autonomy / studio-github-writeback —— 回写 GitHub（本地 → 远程）。
 *
 * 从 studio-github 拆出（原文件注释的搬家，零行为变化）：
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
} from './studio-github-config.js';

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
 * 把一条本地已结算的 issue 回写 GitHub：评论结果（+ PR 链接），可选关单。
 * 只处理来源是 GitHub 的 issue（issue.source==='github' 或有 githubNumber）。
 * @param {{repoRoot:string, cfg:object, issue:object, close?:boolean, fetchImpl?:Function}} opts
 * @returns {Promise<{ok:boolean, skipped?:boolean, comment?:boolean, closed?:boolean, code?:string, reason?:string}>}
 */
export async function writeBackIssue({ repoRoot, cfg, issue, close = false, fetchImpl, token }) {
  const parsed = parseRepoSlug(cfg?.repo);
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: '没有配置仓库。' };
  const number = issue?.githubNumber ?? (issue?.source === 'github' ? issue?.id : null);
  if (!number) return { ok: true, skipped: true, reason: '该 issue 不是来自 GitHub。' };
  const ic = cfg?.intervalMs; // 只为 lint 不报未使用，实际无用途
  void ic;
  const lines = [];
  const st = String(issue?.status ?? '').toUpperCase();
  // 幂等标记：重试/重扫时不重复发同一结算评论。
  const marker = `<!--code-studio:issue:${issue?.id}:${st}-->`;
  if (issue?.prUrl) lines.push(`已建 PR：${issue.prUrl}`);
  if (issue?.report) lines.push(`处理结果：${String(issue.report).slice(0, 1500)}`);
  if (issue?.error) lines.push(`处理失败：${String(issue.error).slice(0, 800)}`);
  if (!lines.length) lines.push(st === 'DONE' ? '已完成。' : `状态：${st || '未知'}`);
  lines.push(marker);
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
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
            return { ok: true, skipped: true, comment: false, reason: '结算评论已存在，跳过重复回写。' };
          }
        }
      } catch { /* 幂等检查失败不阻塞回写 */ }
    }
  }
  const comment = await postIssueComment(repoRoot, cfg, number, lines.join('\n\n'), fetchImpl, token);
  const out = { ok: true, comment: comment.ok, ...(comment.ok ? {} : { code: comment.code, reason: comment.reason }) };
  if (close) {
    const c = await closeIssue(repoRoot, cfg, number, fetchImpl, token);
    out.closed = c.ok;
    if (!c.ok) { out.ok = false; out.code = c.code; out.reason = c.reason; }
  }
  return out;
}
