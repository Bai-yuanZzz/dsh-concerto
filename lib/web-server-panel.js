// lib/web-server-panel.js — Concerto 内置网页的 page/state 两条路由 + 面板作用域闭包。
// 自 lib/web-server.js 原样搬出（纯搬家）：路由注册顺序不变（page → state → action），
// 动作分支实现在 web-server-actions.js，闭包按依赖注入。
import { basename } from 'node:path';
import { loadIssues } from './concerto-store.js';
import { loadWatch } from './concerto-watch.js';
import { githubPublic } from './concerto-github.js';
import { loadSessionGithub, loadSessionToken } from './watcher.js';
import { PAGE_PATH, API_STATE, API_ACTION, renderConcertoHtml } from './concerto-web.js';
import { panelToken } from './concerto-panel-token.js';
import { loadTheme, PRESETS } from './concerto-theme.js';
import { loadWorkspaces } from './concerto-workspaces.js';
import {
  repoPathKey,
  repoWorkspaceDir,
  repoDesc,
  authorizedRepos,
  resolveAuthorizedRepoDir,
  appendPanelLog,
} from './web-server-targeting.js';
import { createActionHandler } from './web-server-actions.js';

export function installPanelRoutes(env) {
  const {
    ctx,
    sessionCwd,
    opRegistry,
    listRepos,
    runScan,
    runGithubSync,
    ensureWatcher,
    summarizeScan,
    formatGithubResults,
    sessionConcertoDir,
    saveSessionGithub,
  } = env;

  // Concerto 内置网页：右侧栏 iframe 里跑的一张独立页面，样式/布局完全由插件自己控制（不吃宿主 slot 的挤压）。
  // 三条路由：GET 页面 / GET 状态 / POST 动作。同样把 webServer 当可选依赖。
  {
    const webServer = ctx.webServer ?? ctx.get?.('webServer');
    if (webServer?.register) {
      const MAX_BODY = 64 * 1024;
      const readBody = (req) => new Promise((resolve) => {
        let buf = '';
        let over = false;
        req.on('data', (chunk) => {
          if (over) return;
          buf += chunk;
          if (buf.length > MAX_BODY) { over = true; try { req.destroy(); } catch { /* 忽略 */ } }
        });
        req.on('end', () => resolve(over ? undefined : buf));
        req.on('error', () => resolve(undefined));
      });
      const sendJson = (res, status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      // 解析这次请求对应的工作区目录：优先 query.dir（iframe 会带 cwd），否则按 sid 找活 Agent 的 cwd。
      const resolveDir = (sid, dirQuery) => {
        const d = typeof dirQuery === 'string' ? dirQuery.trim() : '';
        if (d) return d;
        const agent = sid ? ctx.get?.('agents')?.get?.(sid) : undefined;
        return sessionCwd({ agent }) ?? process.cwd();
      };
      const liveAgent = (sid) => (sid ? ctx.get?.('agents')?.get?.(sid) : undefined);
      // 白名单锚点：以会话 cwd（缺省 process.cwd）为根展开授权仓库清单，不信请求自报的 dir
      const anchorDir = () => sessionCwd() ?? process.cwd();
      const authorizedRepoDirs = async () => (await authorizedRepos(anchorDir(), listRepos)).repoDirs;
      // 主题目录：未授权目录只读/写默认主题（落到锚点目录），不落请求指定路径
      const themeDir = async (sid, dirQuery) => {
        const d = resolveDir(sid, dirQuery);
        const hit = resolveAuthorizedRepoDir(await authorizedRepoDirs(), d);
        return hit ?? anchorDir();
      };

      const releasePage = webServer.register({
        kind: 'prefix',
        path: PAGE_PATH,
        handler: async (req, res) => {
          const rejection = ctx.get?.('connection')?.requestRejection?.(req);
          if (rejection) { sendJson(res, rejection.status ?? 403, { ok: false, error: rejection.message ?? 'forbidden' }); return; }
          const u = new URL(req.url ?? PAGE_PATH, 'http://localhost');
          const sidQ = u.searchParams.get('sid') ?? '';
          const dirQ = u.searchParams.get('dir') ?? '';
          // 面板诊断：每次页面被加载（BH iframe 重挂载会在这里留下连续记录）
          try {
            appendPanelLog(`[page] ${new Date().toISOString()} view=${u.searchParams.get('view') ?? ''} ua=${(req.headers['user-agent'] ?? '').slice(0, 80)}`);
          } catch { /* 日志失败不影响页面 */ }
          let th = {};
          try { th = loadTheme(await themeDir(sidQ, dirQ)); } catch { /* 忽略 */ }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(renderConcertoHtml({ sid: sidQ, dir: dirQ, theme: th, presets: PRESETS, panelToken: panelToken() }));
        },
      });

      const releaseState = webServer.register({
        kind: 'prefix',
        path: API_STATE,
        handler: async (req, res) => {
          try {
            const rejection = ctx.get?.('connection')?.requestRejection?.(req);
            if (rejection) { sendJson(res, rejection.status ?? 403, { ok: false, error: rejection.message ?? 'forbidden' }); return; }
            const u = new URL(req.url ?? API_STATE, 'http://localhost');
            const sid = u.searchParams.get('sid') ?? '';
            const dir = resolveDir(sid, u.searchParams.get('dir'));
            // 多仓聚合：仓库清单 = 会话工作区（自身 + depth 2 子仓库）+ 全局授权工作区
            // （BH 场景下面板不捆绑工作区，仓库来自 ~/.dsh/coordinate/workspaces.json）。
            // 零 issue 的仓库也进 repos（仓库列表视图要有东西可点），每条 issue 带 __dir 供动作回传。
            const { repoDirs, repoNames } = await authorizedRepos(dir, listRepos);
            const workspaces = loadWorkspaces();
            const aggregated = [];
            const reposOut = [];
            const githubByRepo = {};
            let gh = null;
            let token = '';
            const currentKey = repoPathKey(dir);
            for (const d of repoDirs) {
              const key = repoPathKey(d);
              const name = repoNames.get(key) || basename(d);
              const own = (await loadIssues(d).catch(() => ({ issues: [] }))).issues ?? [];
              const repoGh = await loadSessionGithub(d, sid).catch(() => null);
              const repoToken = await loadSessionToken(d, sid).catch(() => '');
              githubByRepo[d] = { ...githubPublic(repoGh), hasToken: !!repoToken };
              if (key === currentKey) { gh = repoGh; token = repoToken; }
              reposOut.push({ dir: d, name, count: own.length, desc: repoDesc(d), workspaceDir: repoWorkspaceDir(d, workspaces) });
              aggregated.push(...own.map((i) => ({ ...i, __dir: d, repoName: name })));
            }
            const watch = await loadWatch(dir).catch(() => null);
            sendJson(res, 200, { ok: true, dir, issues: aggregated, repos: reposOut, workspaces, watch, githubByRepo, github: gh ? githubPublic(gh) : null, hasToken: !!token });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: '服务器内部错误。' });
            console.error('[concerto:web] 请求处理异常：', error);
          }
        },
      });

      const handleAction = createActionHandler({
        ctx,
        sessionCwd,
        opRegistry,
        listRepos,
        runScan,
        runGithubSync,
        ensureWatcher,
        summarizeScan,
        formatGithubResults,
        sessionConcertoDir,
        saveSessionGithub,
        resolveDir,
        liveAgent,
        authorizedRepoDirs,
        themeDir,
        anchorDir,
        sendJson,
        readBody,
        appendPanelLog,
      });

      const releaseAction = webServer.register({
        kind: 'prefix',
        path: API_ACTION,
        handler: handleAction,
      });

      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          try { releasePage?.(); } catch { /* 忽略 */ }
          try { releaseState?.(); } catch { /* 忽略 */ }
          try { releaseAction?.(); } catch { /* 忽略 */ }
        }, 'concerto: web panel routes');
      }
    }
  }
}
