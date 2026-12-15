// lib/web-server-actions.js — 面板 POST 动作分发（page/state 之外的 op 端点实现）。
// 自 lib/web-server.js 原样搬出（纯搬家）：分支顺序、状态码、响应体一字不改；
// 面板作用域的闭包（resolveDir/liveAgent/themeDir 等）由 web-server-panel.js 注入。
import { saveWatch, loadWatch, normalizeWatch } from './concerto-watch.js';
import { saveGithubTo } from './concerto-github.js';
import { loadSessionGithub } from './watcher.js';
import { saveTheme } from './concerto-theme.js';
import { canonicalOp, OPS } from './ops.js';
import { authorizeWorkspace, unauthorizeWorkspace } from './concerto-workspaces.js';
import {
  githubConfigPatch,
  clearSessionAndLegacyToken,
  resolveAuthorizedRepoDir,
  resolveGithubAuthRoot,
  authorizedRepos,
} from './web-server-targeting.js';

const GITHUB_REPO_OPS = new Set(['github', 'githubOff', 'githubSync', 'token', 'tokenOff']);

export function createActionHandler(deps) {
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
    resolveDir,
    liveAgent,
    authorizedRepoDirs,
    themeDir,
    anchorDir,
    sendJson,
    readBody,
    appendPanelLog,
  } = deps;

  return async (req, res) => {
    try {
      const rejection = ctx.get?.('connection')?.requestRejection?.(req);
      if (rejection) { sendJson(res, rejection.status ?? 403, { ok: false, error: rejection.message ?? 'forbidden' }); return; }
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: '只接受 POST' }); return; }
      const raw = await readBody(req);
      if (raw === undefined) { sendJson(res, 413, { ok: false, error: '请求体过大或读取失败' }); return; }
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { sendJson(res, 400, { ok: false, error: 'body 不是合法 JSON' }); return; }
      const op = String(body.op ?? '').trim();
      const sid = String(body.sid ?? '').trim();
      const dir = resolveDir(sid, body.dir);
      const agent = liveAgent(sid);
      const needAgent = () => {
        if (!agent) { sendJson(res, 409, { ok: false, error: '该会话当前不活跃，派单/扫描需要一个活着的会话。请先在对话里说句话再试。' }); return true; }
        return false;
      };
      // dir 仅用于 issue/页面展示；GitHub 授权根独立于 body.dir，防止请求自行扩白名单。
      let repoDir = null;
      if (GITHUB_REPO_OPS.has(op)) {
        const authRoot = await resolveGithubAuthRoot({ sid, agent, sessionCwd });
        const authorized = authorizedRepos(authRoot, listRepos);
        repoDir = resolveAuthorizedRepoDir(authorized.repoDirs, body.repoDir);
        if (!repoDir) {
          sendJson(res, body.repoDir ? 403 : 400, { ok: false, error: body.repoDir ? 'repoDir 不是已授权仓库。' : '缺少 repoDir。' });
          return;
        }
      }
      if (op === 'panelLog') {
        // 面板诊断：页面内 JS 报错回传（只记日志，不算用户操作）
        try {
          appendPanelLog(`[err] ${new Date().toISOString()} ${String(body.msg ?? '').slice(0, 300)}`);
        } catch { /* 忽略 */ }
        sendJson(res, 200, { ok: true });
      } else if (op === 'theme') {
        const next = await saveTheme(await themeDir(sid, body.dir), body.theme ?? {});
        sendJson(res, 200, { ok: true, text: '配色已保存', theme: next });
      } else if (op === 'authorize') {
        const r = await authorizeWorkspace(body.wsDir);
        sendJson(res, r.ok ? 200 : 400, r.ok
          ? { ok: true, text: `已授权工作区 ${r.dir}`, dir: r.dir }
          : { ok: false, error: r.error ?? '授权失败' });
      } else if (op === 'unauthorize') {
        const r = await unauthorizeWorkspace(body.wsDir);
        sendJson(res, 200, { ok: true, text: `已移除工作区 ${r.dir}`, dir: r.dir });
      } else if (op === 'scan') {
        if (needAgent()) return;
        const cfg = normalizeWatch((await loadWatch(dir)) ?? {});
        const results = await runScan(dir, agent, cfg);
        const gh = await loadSessionGithub(dir, agent);
        let ghText = '';
        if (gh?.enabled) { const r = await runGithubSync(dir, agent, gh); ghText = r?.ok ? `；GitHub：${formatGithubResults(r)}` : `；GitHub 失败（${r?.code}）`; }
        sendJson(res, 200, { ok: true, text: summarizeScan(results) + ghText });
      } else if (op === 'watchOn' || op === 'watchOff') {
        await saveWatch(dir, { enabled: op === 'watchOn' });
        if (agent) await ensureWatcher(dir, agent);
        sendJson(res, 200, { ok: true, text: op === 'watchOn' ? '本地收件监听已开。' : '本地收件监听已关。' });
      } else if (op === 'github') {
        const parsed = githubConfigPatch(body);
        if (parsed.error) { sendJson(res, 400, { ok: false, error: parsed.error }); return; }
        await saveSessionGithub(repoDir, sid || agent, parsed.patch);
        if (agent) await ensureWatcher(repoDir, agent);
        sendJson(res, 200, { ok: true, text: agent ? 'GitHub 配置已保存并重载监听。' : 'GitHub 配置已保存，会话活跃后重载监听。' });
      } else if (op === 'githubOff') {
        await saveSessionGithub(repoDir, sid || agent, { repo: '', enabled: false, autoMerge: false });
        if (agent) await ensureWatcher(repoDir, agent);
        sendJson(res, 200, { ok: true, text: agent ? '已解绑 GitHub 仓库。' : '已解绑并保存，会话活跃后重载监听。' });
      } else if (op === 'githubSync') {
        if (!agent) { sendJson(res, 409, { ok: false, error: '立即同步需要活跃会话，请先在对话里说句话再试。' }); return; }
        const gh = await loadSessionGithub(repoDir, agent);
        if (!gh?.repo) { sendJson(res, 400, { ok: false, error: '当前仓库未绑定 GitHub。' }); return; }
        const result = await runGithubSync(repoDir, agent, gh);
        const text = result?.ok ? `GitHub 同步完成：${formatGithubResults(result)}` : `GitHub 同步失败（${result?.code || 'UNKNOWN'}）。`;
        sendJson(res, result?.ok ? 200 : 502, { ok: !!result?.ok, text, ...(result?.ok ? {} : { error: text }) });
      } else if (op === 'token') {
        const tok = String(body.token ?? '').trim();
        if (!tok) { sendJson(res, 400, { ok: false, error: 'PAT 为空。' }); return; }
        const sdir = await sessionConcertoDir(repoDir, sid || agent);
        await saveGithubTo(sdir, { token: tok });
        sendJson(res, 200, { ok: true, text: 'PAT 已存（只在本机会话目录，不进版本库）。' });
      } else if (op === 'tokenOff') {
        await clearSessionAndLegacyToken(repoDir, sid || agent);
        sendJson(res, 200, { ok: true, text: '会话及 legacy PAT 已清除。' });
      } else if (op === 'pr') {
        // 与 code_op / concerto 同一张操作表（lib/ops.js），不再自实现。
        const id = String(body.id ?? '').trim();
        if (!id) { sendJson(res, 400, { ok: false, error: '缺少 issue id。' }); return; }
        const requestedWork = String(body.dir ?? '').trim();
        const work = requestedWork ? resolveAuthorizedRepoDir(await authorizedRepoDirs(), requestedWork) : dir;
        if (requestedWork && !work) { sendJson(res, 403, { ok: false, error: 'dir 不是已授权仓库。' }); return; }
        const r = await opRegistry.run('pr', { work, id, prRepo: body.prRepo, prHeadOwner: body.prHeadOwner },
          { dir: work, agent, exec: { agent } });
        sendJson(res, 200, { ok: r.ok, text: r.text, ...(r.data !== undefined ? { data: r.data } : {}) });
      } else if (op === 'merge') {
        // 待合并区的手动落地：走同一张操作表（跟 code_op / code_merge 一份实现）。
        const id = String(body.id ?? '').trim();
        if (!id) { sendJson(res, 400, { ok: false, error: '缺少 issue id。' }); return; }
        const requestedWork = String(body.dir ?? '').trim();
        const work = requestedWork ? resolveAuthorizedRepoDir(await authorizedRepoDirs(), requestedWork) : dir;
        if (requestedWork && !work) { sendJson(res, 403, { ok: false, error: 'dir 不是已授权仓库。' }); return; }
        const r = await opRegistry.run('merge', {
          work, id,
          allowDrift: body.allowDrift === true,
          rebased: body.rebased === true,
          skipReview: body.skipReview === true,
          skipAudit: body.skipAudit === true,
          skipTest: body.skipTest === true,
          // 面板放行 APPROVING 单：只传意图，身份仍由插件按会话头判（判不出就拒）。
          approve: body.approve === true,
        }, { dir: work, agent, exec: { agent } });
        sendJson(res, r.ok ? 200 : 200, { ok: r.ok, text: r.text, ...(r.ok ? {} : { error: r.text }) });
      } else if (op === 'cancel') {
        const id = String(body.id ?? '').trim();
        if (!id) { sendJson(res, 400, { ok: false, error: '缺少 issue id。' }); return; }
        const requestedWork = String(body.dir ?? '').trim();
        const work = requestedWork ? resolveAuthorizedRepoDir(await authorizedRepoDirs(), requestedWork) : dir;
        if (requestedWork && !work) { sendJson(res, 403, { ok: false, error: 'dir 不是已授权仓库。' }); return; }
        const r = await opRegistry.run('cancel', { work, id, removeCopy: body.removeCopy === true }, { dir: work, agent, exec: { agent } });
        sendJson(res, 200, { ok: r.ok, text: r.text });
      } else if (op === 'run') {
        // 规格化入口：外部 Agent（CLI / 别的 harness）按同一份契约调这一条。
        const name = canonicalOp(body.name ?? body.action);
        if (!name) {
          sendJson(res, 400, { ok: false, error: `未知操作：${body.name ?? '（空）'}。可用：${OPS.map((o) => o.name).join('、')}` });
          return;
        }
        const requestedWork = body.args?.work;
        let work = requestedWork ? resolveAuthorizedRepoDir(await authorizedRepoDirs(), requestedWork) : dir;
        if (requestedWork && !work) {
          sendJson(res, 403, { ok: false, error: 'work 不是已授权仓库。' });
          return;
        }
        if (!work) work = anchorDir();
        const r = await opRegistry.run(name, { ...(body.args ?? {}), work }, { dir, agent, exec: { agent } });
        sendJson(res, 200, { ok: r.ok, text: r.text, ...(r.data !== undefined ? { data: r.data } : {}) });
      } else {
        sendJson(res, 400, { ok: false, error: `未知操作：${op}` });
      }
    } catch (error) {
      sendJson(res, 500, { ok: false, error: '服务器内部错误。' });
      console.error('[concerto:web] 请求处理异常：', error);
    }
  };
}
