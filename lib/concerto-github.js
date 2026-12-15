/**
 * concerto / concerto-github —— 从 GitHub Issues 拉单（Source）。
 *
 * 与 concerto-watch 同构：都是「把外部来的东西变成 issue 丢进派单管线」。
 *   - concerto-watch：本地收件目录 <repo>/.Concerto/inbox/*.json
 *   - concerto-github：GitHub 仓库的 open issues（按工作区绑定）
 *
 * 本文件是 barrel：实现按职责拆在
 *   - concerto-github-config：配置/token/认证拼装与纯函数
 *   - concerto-github-read：远端读写（fetch/sync）
 *   - concerto-github-writeback：回写 GitHub（评论/关单/结算回写）
 * 对外导出名不变，调用方 import 不用改。demo 自检留在本文件。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 取 default）。
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  CONCERTO_DIR,
  GITHUB_FILE,
  TOKEN_FILE,
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  API_BASE,
  loadGithubFrom,
  saveGithubTo,
  loadTokenFrom,
  parseRepoSlug,
  normalizeGithub,
  loadGithubToken,
  saveGithubToken,
  loadGithub,
  saveGithub,
  foldersFromMarker,
  githubPublic,
} from './concerto-github-config.js';
import {
  fetchOpenIssues,
  fetchRepository,
  fetchIssueByNumber,
  fetchSince,
  fetchPrByNumber,
  syncGithub,
} from './concerto-github-read.js';
import { postIssueComment, closeIssue, writeBackIssue, syncIssueStatusLabel } from './concerto-github-writeback.js';

export {
  CONCERTO_DIR,
  GITHUB_FILE,
  TOKEN_FILE,
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  API_BASE,
  loadGithubFrom,
  saveGithubTo,
  loadTokenFrom,
  parseRepoSlug,
  normalizeGithub,
  loadGithubToken,
  saveGithubToken,
  loadGithub,
  saveGithub,
  foldersFromMarker,
  githubPublic,
  fetchOpenIssues,
  fetchRepository,
  fetchIssueByNumber,
  fetchSince,
  fetchPrByNumber,
  syncGithub,
  postIssueComment,
  closeIssue,
  writeBackIssue,
  syncIssueStatusLabel,
};

async function demo() {
  const assert = (c, m) => { if (!c) throw new Error('FAIL: ' + m); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'concerto-github-'));
  try {
    // parseRepoSlug
    assert(parseRepoSlug('o/n').slug === 'o/n', 'slug plain');
    assert(parseRepoSlug('https://github.com/o/n').slug === 'o/n', 'slug url');
    assert(parseRepoSlug('git@github.com:o/n.git').slug === 'o/n', 'slug ssh');
    assert(parseRepoSlug('') === null, 'slug empty');

    // normalize / persist（token 不进 json）
    const d = normalizeGithub({});
    assert(d.enabled === false && d.autoMerge === false && d.repo === '' && d.intervalMs === DEFAULT_INTERVAL_MS, 'defaults');
    assert(!('token' in d), 'normalize has no token field');
    assert((await loadGithub(root)) === null, 'absent null');
    const saved = await saveGithub(root, { enabled: true, repo: 'acme/app', token: 'ghp_secret' });
    assert(saved.enabled === true && saved.repo === 'acme/app', 'save normalized');
    assert(saved.hasToken === true, 'save reports hasToken');
    const rawJson = await readFile(join(root, '.Concerto', 'github.json'), 'utf8');
    assert(!rawJson.includes('ghp_secret'), 'token NOT in github.json');
    assert((await loadGithubToken(root)) === 'ghp_secret', 'token file roundtrip');
    assert((await loadGithub(root)).hasToken === true, 'loadGithub hasToken true');
    const t2 = await saveGithub(root, { token: 'ghp_new' });
    assert(t2.repo === 'acme/app' && t2.hasToken === true, 'token-only patch keeps repo');
    assert((await loadGithubToken(root)) === 'ghp_new', 'token overwritten');
    await saveGithub(root, { token: '' });
    assert((await loadGithubToken(root)) === '', 'token cleared');
    assert((await loadGithub(root)).hasToken === false, 'hasToken false after clear');
    assert(normalizeGithub({ enabled: true, repo: '' }).enabled === false, 'enabled requires repo');
    assert(normalizeGithub({ repo: 'a/b', intervalMs: 5 }).intervalMs === MIN_INTERVAL_MS, 'interval clamped');
    assert(normalizeGithub({ repo: 'a/b', autoMerge: true }).autoMerge === true, 'explicit autoMerge opt-in');

    // githubPublic：只暴露 json 字段（不含 hasToken）
    const pub = githubPublic({ enabled: true, autoMerge: true, repo: 'a/b', labels: 'bug', assignee: '', intervalMs: 120000, hasToken: true });
    assert(pub.enabled === true && pub.autoMerge === true && pub.repo === 'a/b' && pub.labels === 'bug', 'public passthrough');
    assert(!('hasToken' in pub), 'public drops hasToken');

    // foldersFromMarker：只认显式标记，正文里的路径不是证据
    assert(foldersFromMarker('folders: src/auth, src/api').join(',') === 'src/auth,src/api', 'explicit folders');
    const f2 = foldersFromMarker('改 `src/auth/login.js` 和 src/api/user.ts 的校验');
    assert(f2.length === 0, 'prose paths are not folders: ' + f2.join(','));

    // fetchOpenIssues（假 fetch）：成功 + 排除 PR + 抽 folders + 带 token
    let seenAuth = '';
    const fakeFetch = async (url, init) => {
      seenAuth = init.headers.Authorization ?? '';
      return {
        ok: true, status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'etag' ? '"e1"' : undefined) },
        json: async () => ([
          { number: 12, title: '修登录', body: 'folders: src/auth', labels: [{ name: 'bug' }], html_url: 'u12' },
          { number: 13, title: 'PR', body: '', labels: [], pull_request: { url: 'x' } },
        ]),
      };
    };
    const got = await fetchOpenIssues({ repo: 'acme/app' }, fakeFetch, { token: 'ghp_x' });
    assert(got.ok && got.issues.length === 1 && got.issues[0].id === '12', 'fetch filters PR');
    assert(got.issues[0].folders.includes('src/auth'), 'fetch infers folders');
    assert(got.etag === '"e1"', 'etag captured');
    assert(seenAuth === 'Bearer ghp_x', 'token sent in Authorization header');

    // 304 / 401
    const f304 = async () => ({ status: 304, ok: false, headers: { get: () => undefined } });
    const r304 = await fetchOpenIssues({ repo: 'acme/app' }, f304, { etag: '"e1"' });
    assert(r304.ok && r304.notModified === true, '304 notModified');
    const f401 = async () => ({ status: 401, ok: false, headers: { get: () => undefined } });
    const r401 = await fetchOpenIssues({ repo: 'acme/app' }, f401);
    assert(!r401.ok && r401.code === 'AUTH', '401 auth');

    // syncGithub：dup 跳过、成功派单、被拒 pending；token 从 github-token 读
    await saveGithub(root, { repo: 'acme/app', enabled: true, token: 'ghp_sync' });
    let syncAuth = '';
    const dispatched = [];
    const sync = await syncGithub({
      repoRoot: root,
      cfg: { repo: 'acme/app' },
      listIssues: async () => [{ id: '12' }],
      dispatchIssueFn: async (issue) => (issue.id === '14' ? { ok: true, mode: 'create', childId: 'c1' } : { ok: false, code: 'TOO_MANY_GROUPS' }),
      onDispatched: (issue, o) => dispatched.push(issue.id),
      fetchImpl: async (url, init) => {
        syncAuth = init.headers.Authorization ?? '';
        return {
          ok: true, status: 200, headers: { get: () => undefined },
          json: async () => ([
            { number: 12, title: 'old', body: '' },
            { number: 14, title: 'new', body: 'src/export' },
            { number: 15, title: 'rejected', body: 'src/billing' },
          ]),
        };
      },
    });
    assert(sync.ok, 'sync ok');
    assert(syncAuth === 'Bearer ghp_sync', 'sync uses stored token');
    const byId = Object.fromEntries(sync.results.map((r) => [r.id, r]));
    assert(byId['12'].status === 'dup', 'dup skipped');
    assert(byId['14'].status === 'dispatched' && dispatched[0] === '14', 'dispatched');
    assert(byId['15'].status === 'pending' && byId['15'].code === 'TOO_MANY_GROUPS', 'rejected pending');

    // ── 回写 GitHub（本地 → 远程）：评论 + 关单 ──
    const wbCalls = [];
    const wbFetch = async (url, init) => {
      wbCalls.push({ url, method: init.method, body: init.body, auth: init.headers.Authorization });
      return { ok: true, status: 201, headers: { get: () => undefined }, json: async () => ({ html_url: 'c/1' }) };
    };
    await saveGithub(root, { repo: 'acme/app', token: 'ghp_wb' });
    const pc = await postIssueComment(root, { repo: 'acme/app' }, '12', '改好了', wbFetch);
    assert(pc.ok && wbCalls[0].method === 'POST' && /\/issues\/12\/comments$/.test(wbCalls[0].url), 'postIssueComment POSTs to comments endpoint');
    assert(wbCalls[0].auth === 'Bearer ghp_wb', 'postIssueComment sends token');
    const pcEmpty = await postIssueComment(root, { repo: 'acme/app' }, '12', '  ', wbFetch);
    assert(!pcEmpty.ok && pcEmpty.code === 'EMPTY_BODY', 'empty comment body rejected');
    const cl = await closeIssue(root, { repo: 'acme/app' }, '12', wbFetch);
    assert(cl.ok && wbCalls[1].method === 'PATCH' && JSON.parse(wbCalls[1].body).state === 'closed', 'closeIssue PATCHes state=closed');
    const wbAuth = async () => ({ ok: false, status: 403, headers: { get: () => undefined } });
    assert((await postIssueComment(root, { repo: 'acme/app' }, '12', 'x', wbAuth)).code === 'AUTH', 'post 403 → AUTH');

    // writeBackIssue：GitHub 来源的 issue → 评论成功并关单；非 GitHub 来源 → skipped
    const wbRes = await writeBackIssue({ repoRoot: root, cfg: { repo: 'acme/app' }, issue: { id: '12', source: 'github', status: 'DONE', report: 'r', prUrl: 'u' }, close: true, fetchImpl: wbFetch });
    assert(wbRes.ok && wbRes.comment === true && wbRes.closed === true, 'writeBackIssue comments + closes: ' + JSON.stringify(wbRes));
    const wbSkip = await writeBackIssue({ repoRoot: root, cfg: { repo: 'acme/app' }, issue: { id: '9', status: 'DONE' }, fetchImpl: wbFetch });
    assert(wbSkip.ok && wbSkip.skipped === true, 'writeBackIssue skips non-github issue');

    // ── 会话级配置：github.json/github-token 落在给定目录（.Concerto/sessions/<sid>/） ──
    const sessDir = join(root, '.Concerto', 'sessions', 'sid-A');
    assert((await loadGithubFrom(sessDir)) === null, 'session cfg absent → null');
    const s1 = await saveGithubTo(sessDir, { enabled: true, repo: 'me/proj', token: 'ghp_sess' });
    assert(s1.repo === 'me/proj' && s1.enabled === true && s1.hasToken === true, 'session save ok');
    assert(existsSync(join(sessDir, 'github.json')) && existsSync(join(sessDir, 'github-token')), 'session files in sessions dir');
    assert(!(await readFile(join(sessDir, 'github.json'), 'utf8')).includes('ghp_sess'), 'session token not in json');
    assert((await loadTokenFrom(sessDir)) === 'ghp_sess', 'loadTokenFrom session');
    // 两会话互不干扰
    const sessB = join(root, '.Concerto', 'sessions', 'sid-B');
    await saveGithubTo(sessB, { enabled: true, repo: 'other/repo' });
    assert((await loadGithubFrom(sessDir)).repo === 'me/proj', 'session A unchanged by B');
    assert((await loadGithubFrom(sessB)).repo === 'other/repo', 'session B own repo');
    // 回退：会话目录无 token → 用 workspaceRoot/.Concerto/github-token（工作区级共享 PAT）
    await saveGithubTo(sessDir, { token: '' }); // 清掉会话 token
    await saveGithub(root, { token: 'ghp_ws' }); // 工作区级 PAT
    assert((await loadTokenFrom(sessDir, root)) === 'ghp_ws', 'token falls back to workspace .Concerto');
    assert((await loadGithubFrom(sessDir, root)).hasToken === true, 'loadGithubFrom hasToken via workspace token');

    // Read-only sync helpers: pagination, PR exclusion, URL/page ETag reuse and error classes.
    const repoRead = await fetchRepository('acme/app', async () => ({
      ok: true, status: 200, headers: { get: () => undefined },
      json: async () => ({ id: 101, full_name: 'acme/app', default_branch: 'trunk' }),
    }));
    assert(repoRead.ok && repoRead.repository.repoId === 101 && repoRead.repository.defaultBranch === 'trunk', 'repository binding read');
    const pageOne = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, state: 'open', labels: [], ...(i === 0 ? { pull_request: {} } : {}) }));
    let cachedReads = false;
    const readCalls = [];
    const readFetch = async (url, init) => {
      const page = Number(new URL(url).searchParams.get('page'));
      readCalls.push({ url, etag: init.headers['If-None-Match'] });
      if (cachedReads) return { ok: false, status: 304, headers: { get: () => undefined } };
      return {
        ok: true, status: 200, headers: { get: (name) => name.toLowerCase() === 'etag' ? `"page-${page}"` : undefined },
        json: async () => page === 1 ? pageOne : [{ number: 101, state: 'closed', labels: [] }],
      };
    };
    const readCache = new Map();
    const changed = await fetchSince('acme/app', '2026-01-01T00:00:00Z', readFetch, { cache: readCache });
    assert(changed.ok && changed.pages === 2 && changed.issues.length === 100, 'fetchSince follows pages and excludes PRs');
    assert(new URL(readCalls[0].url).searchParams.get('state') === 'all' && new URL(readCalls[0].url).searchParams.has('since'), 'fetchSince state=all and since');
    readCalls.length = 0;
    const discovery = await fetchSince('acme/app', '', readFetch, { cache: new Map(), discovery: true, labels: 'bug', assignee: 'me' });
    const discoveryParams = new URL(readCalls[0].url).searchParams;
    assert(discovery.ok && discoveryParams.get('state') === 'open' && discoveryParams.get('labels') === 'bug' && discoveryParams.get('assignee') === 'me', 'open discovery with shard filters');
    cachedReads = true;
    readCalls.length = 0;
    const cached = await fetchSince('acme/app', '2026-01-01T00:00:00Z', readFetch, { cache: readCache });
    assert(cached.ok && cached.notModified && cached.issues.length === 100, '304 reuses cached page bodies');
    assert(readCalls[0].etag === '"page-1"' && readCalls[1].etag === '"page-2"', 'ETag is keyed by complete page URL');
    for (const [status, code] of [[403, 'FORBIDDEN'], [429, 'RATE_LIMIT'], [500, 'UNAVAILABLE']]) {
      const failed = await fetchIssueByNumber('acme/app', 12, async () => ({ ok: false, status, headers: { get: () => undefined } }));
      assert(!failed.ok && failed.code === code && failed.retryAfterMs === 0, `read error ${status} stays non-destructive`);
    }
    const missingRead = await fetchIssueByNumber('acme/app', 12, async () => ({ ok: false, status: 404, headers: { get: () => undefined } }));
    assert(missingRead.code === 'NOT_FOUND', 'numbered GET exposes explicit 404');
    let prArgv;
    const prRead = await fetchPrByNumber('acme/app', 7, async (argv) => { prArgv = argv; return { code: 0, stdout: '{"id":"PR_7","number":7,"state":"MERGED","isDraft":false,"mergedAt":"2026-01-01T00:00:00Z","mergeCommit":{"oid":"m1"},"baseRefName":"main","headRefName":"issue/7","headRefOid":"h1","headRepository":{"name":"app"},"headRepositoryOwner":{"login":"acme"},"url":"https://github.com/acme/app/pull/7"}' } });
    assert(prRead.ok && prRead.pr.state === 'MERGED' && prRead.pr.baseRepo === 'acme/app' && prRead.pr.headRefOid === 'h1' && prRead.pr.mergeCommit.oid === 'm1', 'numbered PR read carries full identity');
    assert(Array.isArray(prArgv) && prArgv[3] === '7' && prArgv[5] === 'acme/app', 'numbered PR read uses argv');

    console.log('concerto-github: demo OK');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && (await import('node:path')).normalize(process.argv[1]).endsWith('concerto-github.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
