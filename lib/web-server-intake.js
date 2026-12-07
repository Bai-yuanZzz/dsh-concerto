// lib/web-server-intake.js — 外置 Agent 的 HTTP 写入接口 POST /code-studio/intake。
// 自 lib/web-server.js 原样搬出（纯搬家），注册与清理逻辑不变。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeIssue } from './studio-intake.js';
import { loadWatch, normalizeWatch, inboxDir } from './studio-watch.js';
import { authorizedRepos, resolveAuthorizedRepoDir } from './web-server-targeting.js';

export function installIntakeRoute(env) {
  const { ctx, sessionCwd, listRepos } = env;

  // 外置 Agent 的 HTTP 写入接口：POST /code-studio/intake
  // 让外部程序（不只丢文件）把 issue 提进某个工作区。落盘走和 inbox 同一条路：
  // 规范化后写 `<repo>/.coordinate/inbox/*.json`，由该工作区的 watcher 扫走派单。
  // 可选依赖 webServer：没有就跳过（不硬依赖 Host 版本）。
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
      const resolveRepoDir = (repo) => {
        const trimmed = typeof repo === 'string' ? repo.trim() : '';
        if (!trimmed) return sessionCwd() ?? process.cwd();
        // 白名单：只认授权清单里已有的仓库目录，绝不信请求方自报的任意路径
        const { repoDirs } = authorizedRepos(sessionCwd() ?? process.cwd(), listRepos);
        const hit = resolveAuthorizedRepoDir(repoDirs, trimmed);
        if (hit) return hit;
        // 未授权：退回默认根目录（不带 query 指定的路径写文件）
        return sessionCwd() ?? process.cwd();
      };
      const release = webServer.register({
        kind: 'prefix',
        path: '/code-studio/intake',
        handler: async (req, res) => {
          try {
            const rejection = ctx.get?.('connection')?.requestRejection?.(req);
            if (rejection) { sendJson(res, rejection.status ?? 403, { ok: false, error: rejection.message ?? 'forbidden' }); return; }
            if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: '只接受 POST' }); return; }
            const raw = await readBody(req);
            if (raw === undefined) { sendJson(res, 413, { ok: false, error: '请求体过大或读取失败' }); return; }
            let payload;
            try { payload = JSON.parse(raw || '{}'); } catch { sendJson(res, 400, { ok: false, error: 'body 不是合法 JSON' }); return; }
            const norm = normalizeIssue(payload, { idFallback: `http-${Date.now().toString(36)}` });
            if (!norm.ok) { sendJson(res, 400, { ok: false, error: '缺少必填字段', missing: norm.missing }); return; }
            const dir = resolveRepoDir(payload.repo);
            const cfg = await loadWatch(dir).catch(() => null);
            const inbox = inboxDir(dir, cfg ?? normalizeWatch({}));
            try { mkdirSync(inbox, { recursive: true }); } catch { /* 已存在 */ }
            const file = join(inbox, `http-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`);
            writeFileSync(file, JSON.stringify(norm.issue, null, 2), 'utf8');
            sendJson(res, 200, { ok: true, id: norm.issue.id, status: norm.issue.status, unrouted: norm.unrouted === true, dir, inbox, file });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: '服务器内部错误。' });
            console.error('[code-studio:web] 请求处理异常：', error);
          }
        },
      });
      if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { release?.(); } catch { /* 忽略 */ } }, 'code-studio: intake endpoint');
    }
  }
}
