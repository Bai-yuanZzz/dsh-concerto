/**
 * concerto / concerto-github-read —— 远端读写（GitHub → 本地拉单方向）。
 *
 * 从 concerto-github 拆出（原文件注释的搬家，零行为变化）：
 *   - fetchOpenIssues / syncGithub：拉 open issues 并派单（Legacy 入口）
 *   - getGithubJson + 响应缓存：只读同步辅助（fetchRepository / fetchIssueByNumber /
 *     fetchSince / fetchPrByNumber），ETag 以完整请求 URL（含 query/page）为键
 *
 * 与 concerto-watch 同构：都是「把外部来的东西变成 issue 丢进派单管线」。
 * 硬约束：不加 `export default`（cordis unwrapExports 取 default）。
 */
import {
  API_BASE,
  ghHeaders,
  foldersFromMarker,
  loadGithubToken,
  parseRepoSlug,
} from './concerto-github-config.js';

// Full request URL is the cache key, including query parameters and page number.
const GITHUB_RESPONSE_CACHE = new Map();
// ponytail: 简单 FIFO 上限防长驻进程无界增长；命中不提升（LRU 复杂度不值得）。
const GITHUB_RESPONSE_CACHE_MAX = 500;
function cacheSet(cache, url, value) {
  cache.set(url, value);
  if (cache === GITHUB_RESPONSE_CACHE && cache.size > GITHUB_RESPONSE_CACHE_MAX) {
    for (const k of cache.keys()) {
      cache.delete(k);
      if (cache.size <= GITHUB_RESPONSE_CACHE_MAX) break;
    }
  }
}

/**
 * 拉一页 open issues（默认 50 条）。注入 fetchImpl 便于单测。
 * @param {object} cfg normalizeGithub 的产物
 * @param {Function} [fetchImpl]
 * @param {{etag?:string, token?:string}} [opts]
 * @returns {Promise<{ok:true, issues:object[], etag?:string, notModified?:boolean}
 *                 | {ok:false, code:string, reason:string}>}
 */
export async function fetchOpenIssues(cfg, fetchImpl, opts = {}) {
  const parsed = parseRepoSlug(cfg?.repo);
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: '没有配置仓库（owner/name）。' };
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { ok: false, code: 'NO_FETCH', reason: '当前 Node 没有全局 fetch，无法拉 GitHub。' };

  const params = new URLSearchParams({ state: 'open', per_page: '50', sort: 'created', direction: 'asc' });
  if (cfg.labels) params.set('labels', cfg.labels);
  if (cfg.assignee) params.set('assignee', cfg.assignee);
  const url = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues?${params.toString()}`;
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'concerto' };
  const token = String(opts.token ?? cfg?.token ?? '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.etag) headers['If-None-Match'] = opts.etag;

  let res;
  try { res = await doFetch(url, { headers }); }
  catch (error) { return { ok: false, code: 'NETWORK', reason: String(error?.message ?? error) }; }
  if (res?.status === 304) return { ok: true, issues: [], notModified: true, etag: opts.etag };
  if (res?.status === 401 || res?.status === 403) {
    return { ok: false, code: 'AUTH', reason: `GitHub ${res.status}：token 无效或额度/权限不足。` };
  }
  if (res?.status === 404) return { ok: false, code: 'NOT_FOUND', reason: `仓库 ${parsed.slug} 不存在或无权访问。` };
  if (!res?.ok) return { ok: false, code: 'HTTP', reason: `GitHub 返回 ${res?.status ?? '?'}。` };

  let data;
  try { data = await res.json(); } catch (error) { return { ok: false, code: 'BAD_JSON', reason: String(error?.message ?? error) }; }
  if (!Array.isArray(data)) return { ok: false, code: 'BAD_SHAPE', reason: 'GitHub 返回不是数组。' };

  const issues = data
    .filter((it) => it && !it.pull_request) // PR 也会出现在 issues 接口，排除
    .map((it) => {
      const body = String(it.body ?? '');
      const labelNames = Array.isArray(it.labels) ? it.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean) : [];
      const number = String(it.number);
      return {
        id: number,
        title: String(it.title ?? ''),
        body,
        url: String(it.html_url ?? ''),
        labels: labelNames,
        folders: foldersFromMarker(`${body}\n${labelNames.join(' ')}`),
        source: 'github',       // 标记来源，结算后要回写 GitHub
        githubNumber: number,
      };
    });
  const etag = res.headers?.get?.('etag') ?? undefined;
  return { ok: true, issues, etag };
}

function rateLimitDelay(res) {
  const get = (name) => res?.headers?.get?.(name) ?? '';
  const retryAfter = String(get('retry-after') ?? '').trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  }
  const reset = Number(get('x-ratelimit-reset'));
  if (String(get('x-ratelimit-remaining')) === '0' && Number.isFinite(reset) && reset > 0) {
    return Math.max(0, reset * 1000 - Date.now());
  }
  return 0;
}

async function getGithubJson(url, fetchImpl, opts = {}) {
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { ok: false, code: 'NO_FETCH', reason: 'Current Node has no global fetch.' };
  const cache = opts.cache instanceof Map ? opts.cache : GITHUB_RESPONSE_CACHE;
  const cached = cache.get(url);
  const headers = ghHeaders(opts.token);
  if (cached?.etag) headers['If-None-Match'] = cached.etag;
  let res;
  try { res = await doFetch(url, { headers }); }
  catch (error) { return { ok: false, code: 'NETWORK', reason: String(error?.message ?? error) }; }
  const status = Number(res?.status);
  if (status === 304) {
    if (cached && Object.hasOwn(cached, 'data')) {
      return { ok: true, data: cached.data, notModified: true, etag: cached.etag };
    }
    return { ok: false, code: 'CACHE_MISS', reason: 'GitHub returned 304 without a cached response for this URL.' };
  }
  const common = { status, retryAfterMs: rateLimitDelay(res) };
  if (status === 401) return { ok: false, code: 'AUTH', reason: 'GitHub authentication failed.', ...common };
  if (status === 403) return { ok: false, code: 'FORBIDDEN', reason: 'GitHub access is forbidden or unavailable.', ...common };
  if (status === 404) return { ok: false, code: 'NOT_FOUND', reason: 'GitHub resource was not found.', ...common };
  if (status === 429) return { ok: false, code: 'RATE_LIMIT', reason: 'GitHub rate limit exceeded.', ...common };
  if (status >= 500) return { ok: false, code: 'UNAVAILABLE', reason: `GitHub returned ${status}.`, ...common };
  if (!res?.ok) return { ok: false, code: 'HTTP', reason: `GitHub returned ${res?.status ?? 'unknown'}.`, ...common };
  let data;
  try { data = await res.json(); }
  catch (error) { return { ok: false, code: 'BAD_JSON', reason: String(error?.message ?? error), ...common }; }
  const etag = res?.headers?.get?.('etag') ?? cached?.etag;
  cacheSet(cache, url, { etag, data });
  return { ok: true, data, etag, retryAfterMs: common.retryAfterMs };
}

function readRepo(input) {
  return parseRepoSlug(typeof input === 'object' ? input?.repo : input);
}

/** Read repository identity needed by bindings.json. */
export async function fetchRepository(repo, fetchImpl, opts = {}) {
  const parsed = readRepo(repo);
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: 'Repository owner/name is required.' };
  const result = await getGithubJson(`${API_BASE}/repos/${parsed.owner}/${parsed.repo}`, fetchImpl, opts);
  if (!result.ok) return result;
  const repoId = Number(result.data?.id);
  if (!Number.isSafeInteger(repoId) || repoId <= 0) return { ok: false, code: 'BAD_SHAPE', reason: 'Repository id is missing.' };
  return {
    ok: true,
    repository: {
      repoId,
      fullName: String(result.data?.full_name ?? parsed.slug),
      defaultBranch: String(result.data?.default_branch ?? 'main'),
    },
    notModified: result.notModified,
  };
}

/** Read one issue by number. A 404 is explicit; transient errors stay distinguishable. */
export async function fetchIssueByNumber(repo, number, fetchImpl, opts = {}) {
  const parsed = readRepo(repo);
  const n = String(number ?? '').trim();
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: 'Repository owner/name is required.' };
  if (!/^\d+$/.test(n)) return { ok: false, code: 'NO_NUMBER', reason: 'A numeric issue number is required.' };
  const result = await getGithubJson(`${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues/${encodeURIComponent(n)}`, fetchImpl, opts);
  if (!result.ok) return result;
  if (!result.data || result.data.pull_request) return { ok: false, code: 'BAD_SHAPE', reason: 'The response is not an issue.' };
  const issue = {
    ...result.data,
    githubNumber: String(result.data.number ?? n),
    folders: foldersFromMarker(`${result.data.body ?? ''}\n${(result.data.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean).join(' ')}`),
  };
  return { ok: true, issue, notModified: result.notModified };
}

/** Fetch all changed issues with state=all, excluding PR rows and following every page. */
export async function fetchSince(repo, since, fetchImpl, opts = {}) {
  const parsed = readRepo(repo);
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: 'Repository owner/name is required.' };
  const issues = [];
  let page = 1;
  let allNotModified = true;
  let retryAfterMs = 0;
  for (;;) {
    const params = new URLSearchParams({ state: opts.discovery === true ? 'open' : 'all', per_page: '100', sort: 'updated', direction: 'asc', page: String(page) });
    if (since) params.set('since', String(since));
    if (opts.labels) params.set('labels', String(opts.labels));
    if (opts.assignee) params.set('assignee', String(opts.assignee));
    const url = `${API_BASE}/repos/${parsed.owner}/${parsed.repo}/issues?${params.toString()}`;
    const result = await getGithubJson(url, fetchImpl, opts);
    if (!result.ok) return { ...result, issues: [] };
    retryAfterMs = Math.max(retryAfterMs, Number(result.retryAfterMs) || 0);
    allNotModified = allNotModified && result.notModified === true;
    if (!Array.isArray(result.data)) return { ok: false, code: 'BAD_SHAPE', reason: 'GitHub issue page is not an array.', issues: [] };
    for (const item of result.data) {
      if (!item || item.pull_request) continue;
      const labelNames = Array.isArray(item.labels) ? item.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean) : [];
      issues.push({ ...item, githubNumber: String(item.number), folders: foldersFromMarker(`${item.body ?? ''}\n${labelNames.join(' ')}`) });
    }
    if (result.data.length < 100) break;
    page += 1;
  }
  return { ok: true, issues, notModified: allNotModified, pages: page, retryAfterMs };
}

/** Read a single PR by its persisted number through gh, including closed and merged states. */
export async function fetchPrByNumber(repo, number, runCommand, opts = {}) {
  const parsed = readRepo(repo);
  const n = String(number ?? '').trim();
  if (!parsed) return { ok: false, code: 'NO_REPO', reason: 'Repository owner/name is required.' };
  if (!/^\d+$/.test(n)) return { ok: false, code: 'NO_NUMBER', reason: 'A numeric PR number is required.' };
  if (typeof runCommand !== 'function') return { ok: false, code: 'NO_RUN_COMMAND', reason: 'gh PR reads require runCommand.' };
  // mergeStateStatus 必读：strict 分支保护下 BEHIND/DIRTY 只出现在这个字段里，少了它 auto-merge 永远排不上队。
  const command = ['gh', 'pr', 'view', n, '--repo', parsed.slug, '--json', 'id,number,state,isDraft,mergedAt,mergeCommit,baseRefName,baseRefOid,headRefName,headRefOid,headRepository,headRepositoryOwner,url,author,autoMergeRequest,labels,mergeable,mergeStateStatus,reviewDecision,reviews,statusCheckRollup'];
  let result;
  try { result = await runCommand(command, { cwd: opts.cwd, timeoutMs: 60000 }); }
  catch (error) { return { ok: false, code: 'NETWORK', reason: String(error?.message ?? error) }; }
  if (result?.code !== 0) return { ok: false, code: 'PR_UNAVAILABLE', reason: String(result?.stderr ?? result?.stdout ?? '').slice(0, 500) };
  try {
    const pr = JSON.parse(String(result.stdout ?? ''));
    return { ok: true, pr: { ...pr, baseRepo: parsed.slug } };
  } catch (error) { return { ok: false, code: 'BAD_JSON', reason: String(error?.message ?? error) }; }
}

/**
 * Legacy import-and-dispatch entry point. Read-only watchers use fetchSince and reconcile instead.
 * Existing callers retain their old behavior; new polling must not dispatch automatically.
 */
export async function syncGithub({ repoRoot, cfg, listIssues, dispatchIssueFn, onDispatched, fetchImpl, etag, token }) {
  const pat = token !== undefined ? String(token ?? '') : (repoRoot ? await loadGithubToken(repoRoot) : '');
  const fetched = await fetchOpenIssues(cfg, fetchImpl, { etag, token: pat });
  if (!fetched.ok) return { ok: false, code: fetched.code, reason: fetched.reason };
  if (fetched.notModified) return { ok: true, status: 'not-modified', results: [], etag: fetched.etag };

  const seen = new Set((await listIssues()).map((item) => String(item?.id ?? '')));
  const results = [];
  for (const issue of fetched.issues) {
    const issueId = String(issue.id);
    if (seen.has(issueId)) { results.push({ id: issueId, status: 'dup' }); continue; }
    const outcome = await dispatchIssueFn(issue).catch((error) => ({ ok: false, code: 'THROW', reason: String(error?.message ?? error) }));
    if (outcome?.ok) {
      seen.add(issueId);
      if (typeof onDispatched === 'function') { try { onDispatched(issue, outcome); } catch { /* 忽略回调异常 */ } }
      results.push({ id: issueId, status: 'dispatched', mode: outcome.mode, title: issue.title });
    } else {
      results.push({ id: issueId, status: 'pending', code: outcome?.code, reason: outcome?.reason, title: issue.title });
    }
  }
  return { ok: true, status: 'synced', results, etag: fetched.etag };
}
