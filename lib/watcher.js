// lib/watcher.js — 收件目录轮询 / GitHub 同步 / 会话绑定 / /code-studio-watch 命令。
// 自 index.js 原样搬出（重构第②步）。分层纪律：可碰 ctx（注册命令），但不注册工具；
// 宿主服务与 index 内部助手一律经 createWatcher(env) 注入，模块自身不感知 DSH。
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve as pathResolve } from 'node:path';
import { loadIssues, upsertIssue, getIssue } from './studio-store.js';
import { settleIssue, dispatchIssue, cleanupWorkspace } from './studio-dispatch.js';
import { EXPERIENCE_ASK, REPORT_FORMAT_ASK } from './studio-experience.js';
import { scanInbox, loadWatch, saveWatch, inboxDir, normalizeWatch } from './studio-watch.js';
import { loadGithub, loadGithubFrom, saveGithubTo, loadTokenFrom, parseRepoSlug, writeBackIssue, fetchRepository, fetchIssueByNumber, fetchSince, fetchPrByNumber } from './studio-github.js';
import { bindRepository, findRepositoryBinding, importRemoteIssues, loadSyncState, saveSyncState } from './remote-store.js';
import { reconcile } from './remote-sync.js';
import { createPr, resolvePrDir, persistPrIdentity, clearCleanedWorkspace } from './studio-pr.js';
import { runCommand } from './runner.js';
import { ensureWorkspaceDir, upsertRepo, upsertSession, sessionDir, resolveMemoryRoot, linkInherit, unlinkInherit, sessionIdOf } from './studio-workspace.js';
import { discoverRepos, resolveIssueRepo, enrichRemotes, repoIdentity } from './studio-repo.js';
import { rulesSectionText } from './studio-rules.js';
import { ensureFactoryRules } from './studio-factory-rules.js';
import { readRecentEvents } from './studio-memory-events.js';
import { requestAutoMerge } from './auto-merge.js';

// -------------------------------------------------------------------------
// 会话级 GitHub 源 / PAT（纯逻辑，不碰 ctx）：GitHub 源与 PAT 跟人走（按会话），
// 存 <ws>/.coordinate/sessions/<rootSid>/ 下；rootSid 沿 inheritFrom 指针解析，
// 所以「换会话继承」不复制文件，直接指回旧会话那份。
// 拿不到会话概念时退回工作区根（老行为）。web-server 也用，故导出。
// -------------------------------------------------------------------------
export async function sessionStudioDir(wsRoot, agentOrSid) {
  const sid = typeof agentOrSid === 'string' ? String(agentOrSid).trim() : sessionIdOf(agentOrSid);
  if (!sid) return wsRoot;
  try {
    await ensureWorkspaceDir(wsRoot);
    const r = await resolveMemoryRoot(wsRoot, sid);
    return sessionDir(wsRoot, r.rootSessionId);
  } catch { return sessionDir(wsRoot, sid); }
}

/** 读当前会话的 GitHub 源；会话无配置则回退旧 <ws>/.coordinate/github.json（老工作区免迁移）。 */
export async function loadSessionGithub(wsRoot, agentOrSid) {
  const sdir = await sessionStudioDir(wsRoot, agentOrSid);
  const sessionCfg = await loadGithubFrom(sdir, wsRoot).catch(() => null);
  if (sessionCfg) return sessionCfg;
  return await loadGithub(wsRoot).catch(() => null);
}

/** 写当前会话的 GitHub 源；首次写且工作区级有旧配置时，把它搬进会话（一次性继承），避免切到会话级后丢源。 */
export async function saveSessionGithub(wsRoot, agent, patch) {
  const sdir = await sessionStudioDir(wsRoot, agent);
  const existing = await loadGithubFrom(sdir, wsRoot).catch(() => null);
  if (!existing) {
    const legacy = await loadGithub(wsRoot).catch(() => null);
    if (legacy?.repo) {
      await saveGithubTo(sdir, { repo: legacy.repo, labels: legacy.labels, assignee: legacy.assignee, intervalMs: legacy.intervalMs, enabled: legacy.enabled, autoMerge: legacy.autoMerge }).catch(() => {});
    }
  }
  return saveGithubTo(sdir, patch);
}

export async function loadSessionToken(wsRoot, agent) {
  const sdir = await sessionStudioDir(wsRoot, agent);
  return loadTokenFrom(sdir, wsRoot).catch(() => '');
}

/** 轮询器 key 的目录规范化（原 task-registry.canonicalWorkspace，就地内联免依赖）。 */
function canonicalWorkspace(workDir) {
  const abs = pathResolve(String(workDir ?? ''));
  try {
    if (existsSync(abs)) return realpathSync.native(abs);
  } catch {
    // realpath 在某些 Windows 路径上会抛（长路径/权限）；规范化的收益不值得让它失败
  }
  return abs;
}

// 远端回写「状态翻译层」：close ≠ 代码合了。GitHub 关 issue 不再把本地伪造成 DONE
// （那是绕过 upsertIssue 终态守卫的旧路径，#94 修的就是它），只记 closedByRemote。
// merged PR（remoteMerged:true）才真写 DONE。导出纯函数以便测试。
const REMOTE_CLOSE_STATUSES = new Set(['DONE', 'CANCELLED']);

export function remoteWriteback(action, current = {}) {
  switch (action?.type) {
    case 'updateSnapshot':
      return { patch: {
        repoId: action.repoId ?? current.repoId,
        githubNumber: action.githubNumber ?? current.githubNumber,
        remoteIssueId: action.remoteIssueId,
        remoteSnapshot: action.remoteSnapshot,
        remoteState: action.remoteState,
        remoteStatus: action.remoteStatus,
        remoteMissingStrikes: action.remoteMissingStrikes,
        title: action.remoteSnapshot.title,
        body: action.remoteSnapshot.body,
        tags: [...action.remoteSnapshot.labels],
      }, opts: {} };
    case 'setStatus': {
      const { type, id, repoId, githubNumber, status, ...extra } = action;
      if (REMOTE_CLOSE_STATUSES.has(String(status).toUpperCase()) && extra.remoteMerged !== true) {
        return { patch: { closedByRemote: true }, opts: {} };
      }
      return { patch: { status, executionStatus: status, ...extra }, opts: {} };
    }
    case 'newAttempt':
      return { patch: {
        attempt: action.attempt,
        status: 'READY',
        executionStatus: 'READY',
        remoteStatus: 'reopen',
        remoteReopenAt: new Date().toISOString(),
        closedByRemote: false,
        ...(action.prAttempt ? { prAttempt: action.prAttempt } : {}),
      }, opts: { reopen: true, source: 'remote' } };
    case 'recordMissingMiss':
      return { patch: { remoteMissingStrikes: action.remoteMissingStrikes }, opts: {} };
    case 'markMissing':
      return { patch: {
        remoteStatus: 'remote-missing',
        remoteMissingStrikes: action.remoteMissingStrikes,
        remoteState: { ...(current.remoteState ?? {}), availability: 'remote-missing' },
      }, opts: {} };
    default:
      return null;
  }
}

export function createWatcher(env) {
  const { ctx, config, executorFor, makeMemoryFor, trackStudioChild, makeSemanticRoute, sessionCwd, STUDIO_CHILDREN, githubRunCommand = runCommand, issueStore = { loadIssues, getIssue, upsertIssue } } = env;

  // -------------------------------------------------------------------------
  // 监听轮询器：每工作区（按 cwd 目录键）一条。按 <repo>/.coordinate/watch.json 的
  // intervalMs 扫收件目录，逐条派单；派成功/重复即归档，被拒留到下一轮重试。
  // 开关与间隔都存 watch.json，天然按工作区隔离，不搞全局仓库清单。
  // ponytail: 轮询而非 fs.watch（跨平台稳、可单测）；watching 频率高或想秒级响应时再换 fs.watch。
  // -------------------------------------------------------------------------
  const WATCHERS = new Map(); // dirKey -> { dir, parent, timer, busy, intervalMs }
  const GH_CACHE = new Map(); // dirKey -> Map<full URL, cached response>

  function buildIssuePrompt(issue) {
    const parts = [`处理 issue #${issue.id}${issue.title ? `：${issue.title}` : ''}。`];
    if (Array.isArray(issue.folders) && issue.folders.length) parts.push(`涉及文件夹：${issue.folders.join('、')}。`);
    // 报告格式里的经验行是知识库的唯一生产者（#22）：没有它，注入永远是空的。
    parts.push(REPORT_FORMAT_ASK);
    // 引用口径：副本分支合并后会被拆，只有主干提交永远可达（台账里是 issue.mergeCommit）。
    parts.push('报告里写提交号时：副本里的 sha 只当过程记录，长期引用一律引主干 merge commit（分支合并后会被拆、对象会被 gc）。');
    parts.push(`收尾报告${EXPERIENCE_ASK}。`);
    if (issue.body) parts.push(`\n原文：\n${issue.body}`);
    return parts.join('\n');
  }

  /**
   * 子 Agent 开工前读的东西，拼到 prompt 前面：工作区规则（按角色过滤）+ 最近活动（事实）。
   * 两段标头不同，子会话分得清哪个是约束、哪个是事实（docs/memory-architecture.md §7）。
   * 读不到就跳过那一段，派单不因记忆层出问题而失败。
   */
  function rulesForRole(dir, role, issue) {
    const parts = [];
    try { const rules = rulesSectionText(dir, { role }); if (rules) parts.push(rules); } catch { /* 规则读不到不影响派单 */ }
    try {
      const recent = readRecentEvents(dir, 3, { scope: 'workspace', repos: repoIdentity(issue, dir) });
      if (recent.length) {
        const lines = recent.map((e) => {
          const when = String(e.ts ?? '').slice(0, 10);
          return `- ${when}${e.issue ? ` #${e.issue}` : ''}${e.role ? ` [${e.role}]` : ''}｜${e.summary ?? e.text ?? ''}`;
        });
        parts.push(['## 最近活动（事实）', ...lines].join('\n'));
      }
    } catch { /* 事件读不到不影响派单 */ }
    return parts.join('\n\n');
  }
  /**
   * 多仓库工作区：给一个 issue 算出它该落到哪个仓库目录。
   * 单仓库/非 git 时原样返回工作区根；只有 issue.repo 或 folders 首段命中某个子仓库、且该子仓库确实存在时才切走。
   * ponytail: 目录名匹配（sync、不依赖 git remote），够用；要按 remote slug 精确归属需异步 discoverRepos。
   */
  function resolveIssueDir(wsRoot, issue) {
    try {
      const repos = discoverRepos(wsRoot, { depth: 2 });
      if (!repos.length) return wsRoot;
      const r = resolveIssueRepo({ workspaceRoot: wsRoot, issue, repos });
      if (r.dir && r.dir !== wsRoot && existsSync(r.dir)) return r.dir;
    } catch { /* 发现失败按单仓库处理 */ }
    return wsRoot;
  }

  /** 列出工作区里发现的 git 仓库（给 code_studio action=repos）。 */
  function listRepos(wsRoot) {
    try { return discoverRepos(wsRoot, { depth: 2 }); } catch { return []; }
  }

  async function runScan(dir, parent, cfg) {
    const subagents = ctx.get?.('subagents');
    if (typeof subagents?.startActivation !== 'function') return [];
    await ensureStudio(dir, parent);
    const role = 'implementer';
    const semanticRoute = await makeSemanticRoute(dir);
    return scanInbox({
      repoRoot: dir,
      cfg,
      listIssues: async () => (await loadIssues(dir)).issues,
      dispatchIssueFn: (issue) => {
        const targetDir = resolveIssueDir(dir, issue);
        const role2 = role;
        return dispatchIssue({
          dir: targetDir, issue, prompt: buildIssuePrompt(issue), parent, executor: executorFor(parent),
          runCommand,
          promptPrefix: rulesForRole(targetDir, role2, issue), semanticRoute,
          memoryFor: makeMemoryFor(targetDir, parent),
        });
      },
      onDispatched: (issue, outcome) => { trackStudioChild(outcome?.childId, resolveIssueDir(dir, issue), issue.id, sessionIdOf(parent)); },
    });
  }

  /**
   * 进入「工作室语境」的幂等入口：自动建 .coordinate 骨架（index.json + memory/ + sessions/<sid>/ + .gitignore），
   * 把发现的 git 仓库登进索引，并 upsert 当前会话绑定。
   * 触发点：打开面板 / 派单(submit,dispatch) / 写规则 / 开监听 / 绑 GitHub。纯读账不调它。
   * config.autoCreate=false 时整个函数不做事（退回「只在绑 GitHub 时建」）。
   */
  async function ensureStudio(wsRoot, agent, patch = {}) {
    if (!config.autoCreate) return;
    if (!wsRoot) return;
    try {
      await ensureWorkspaceDir(wsRoot);
      // 出厂纪律随包来：首启/升级只补缺，用户删过的不复活。改动发生在用户文件里，必须留痕。
      const mig = ensureFactoryRules(wsRoot, { disabled: config.disableFactoryRules === true });
      if (mig.added) {
        const note = `code-studio: 补入 ${mig.added} 条出厂规则（${mig.existed} 条已存在、${mig.disabled} 条已被禁用）`;
        ctx.logger?.info?.(note);
        console.log(note);
      }
      const sid = sessionIdOf(agent) || 'unknown';
      const repos = await enrichRemotes(listRepos(wsRoot), runCommand).catch(() => []);
      for (const r of repos) {
        const slug = r.remotes?.origin || r.remotes?.upstream || r.name;
        await upsertRepo(wsRoot, slug, { dir: r.dir, kind: 'local', remotes: r.remotes?.raw ?? {} }).catch(() => {});
      }
      await upsertSession(wsRoot, sid, { stateDir: join(wsRoot, '.coordinate'), repos: repos.map((r) => r.name), ...patch });
    } catch { /* 索引层失败不影响主流程 */ }
  }

  /**
   * 把一个「会话 ↔ GitHub 源」绑定记进工作区级 .coordinate 索引。
   * wsRoot = 会话 cwd（工作区根）；多仓库工作区的仓库发现由 studio-repo 负责。
   */
  async function recordSessionBinding(wsRoot, agent, gh) {
    try {
      if (gh?.repo && config.autoCreate) {
        await ensureWorkspaceDir(wsRoot);
        await upsertRepo(wsRoot, gh.repo, { dir: wsRoot, kind: 'local', remotes: { origin: gh.repo } });
      }
      await ensureStudio(wsRoot, agent, { boundRepo: gh?.enabled ? (gh.repo ?? '') : '' });
    } catch { /* 索引层失败不影响监听本身 */ }
  }

  async function applyRemoteActions(dir, actions) {
    // 状态写入收口（#97）：逐条走 upsertIssue，让 #94 的终态守卫真正拦住远端回写；
    // saveIssues 直写整表会把本地 DONE 改成 READY 且绕过守卫 —— 不再从这里走。
    const upsert = issueStore.upsertIssue ?? upsertIssue;
    const read = issueStore.getIssue ?? getIssue;
    const applied = [];
    const issues = [];
    for (const action of actions) {
      if (!action || action.type === 'fetchIssue') continue;
      const current = await read(dir, action.id);
      if (!current) continue;
      const write = remoteWriteback(action, current);
      if (!write) continue;
      const result = await upsert(dir, { id: String(action.id), ...write.patch }, write.opts);
      if (result?.ok === false) continue; // ISSUE_ALREADY_CLOSED 等：守卫拒绝，不落写
      applied.push(action.type);
      issues.push(result);
    }
    return { issues, applied };
  }

  function cachedRemote(local) {
    return {
      number: Number(local.githubNumber),
      node_id: local.remoteIssueId,
      state: local.remoteState?.state ?? 'open',
      state_reason: local.remoteState?.stateReason ?? null,
      updated_at: local.remoteState?.updatedAt ?? null,
      title: local.remoteSnapshot?.title ?? local.title ?? '',
      body: local.remoteSnapshot?.body ?? local.body ?? '',
      labels: local.remoteSnapshot?.labels ?? [],
    };
  }

  async function readPrFor(dir, local, binding) {
    if (!local?.prNumber || local.remoteStatus === 'remote-missing') return null;
    const read = await fetchPrByNumber(binding.fullName, local.prNumber, githubRunCommand, { cwd: dir });
    return read.ok ? read.pr : null;
  }

  async function runGithubSync(dir, parent, gh) {
    await ensureStudio(dir, parent, { boundRepo: gh?.repo ?? '' });
    const key = canonicalWorkspace(dir) + '::' + (sessionIdOf(parent) || 'nosid') + '::' + String(gh?.repo ?? '') + '::' + String(gh?.labels ?? '') + '::' + String(gh?.assignee ?? '');
    const token = await loadSessionToken(dir, parent).catch(() => '');
    if (!gh?.repo) return { ok: false, code: 'NO_REPO', reason: 'GitHub repository is not configured.' };
    let binding = await findRepositoryBinding(dir, gh.repo);
    if (!binding) {
      const repository = await fetchRepository(gh.repo, undefined, { token });
      if (!repository.ok) return repository;
      binding = await bindRepository(dir, repository.repository);
    }
    let cache = GH_CACHE.get(key);
    if (!cache) { cache = new Map(); GH_CACHE.set(key, cache); }
    const syncState = await loadSyncState(dir, key);
    const since = syncState.since;
    const fullList = !syncState.didFullList;
    const read = await fetchSince(binding.fullName, since, undefined, { token, cache, discovery: fullList, labels: gh.labels, assignee: gh.assignee });
    if (!read.ok) return { ...read, results: [] };
    const ledger = await issueStore.loadIssues(dir);
    const results = [];
    // 本轮新从 GitHub 导入的单：台账只是 READY，没人会自己动手 → 轮询器据此叫醒主管。
    const created = [];
    const prCandidates = [];
    const pending = [];
    const seen = new Set();
    const seenRemoteIds = new Set();
    const seenNumbers = new Set();
    for (const remote of read.issues) {
      const number = String(remote.githubNumber ?? remote.number ?? '');
      const nodeId = String(remote.node_id ?? '');
      if (!number || seenNumbers.has(number) || (nodeId && seenRemoteIds.has(nodeId))) continue;
      seenNumbers.add(number);
      if (nodeId) seenRemoteIds.add(nodeId);
      let local = ledger.issues.find((issue) => Number(issue.repoId) === binding.repoId && String(issue.githubNumber ?? '') === number);
      let importStatus = '';
      if (!local) {
        const imported = await importRemoteIssues(dir, binding, [remote]);
        importStatus = imported.results.find((row) => row.githubNumber === number)?.status ?? '';
        local = imported.issues.find((issue) => Number(issue.repoId) === binding.repoId && String(issue.githubNumber ?? '') === number);
        if (!local) {
          results.push({ githubNumber: number, status: 'tombstoned' });
          continue;
        }
      }
      const pr = await readPrFor(dir, local, binding);
      if (pr) prCandidates.push({ id: local.id, pr });
      const actions = reconcile(local, remote, pr);
      pending.push(...actions);
      seen.add(String(local.id));
      const status = importStatus === 'imported' ? 'imported' : (actions.length || importStatus === 'updated' ? 'updated' : 'unchanged');
      if (importStatus === 'imported') created.push({ id: String(local.id), githubNumber: number, title: local.title ?? '' });
      results.push({ id: String(local.id), githubNumber: number, status, actions: actions.map((action) => action.type) });
    }

    // Only a successful full listing schedules absence checks; incremental pages never do.
    // Filtered/sharded rows still get a direct GET before any missing strike is recorded.
    // A prior explicit 404 is retried on later polls until the missing threshold is reached.
    for (const local of ledger.issues) {
      if (Number(local.repoId) !== binding.repoId || seen.has(String(local.id)) || local.remoteStatus === 'remote-missing') continue;
      if (!fullList && !(Number(local.remoteMissingStrikes) > 0)) continue;
      const absence = reconcile(local, null);
      if (!absence.some((action) => action.type === 'fetchIssue')) continue;
      const direct = await fetchIssueByNumber(binding.fullName, local.githubNumber, undefined, { token, cache });
      if (!direct.ok && direct.code !== 'NOT_FOUND') continue;
      const pr = direct.ok ? await readPrFor(dir, local, binding) : null;
      if (pr) prCandidates.push({ id: local.id, pr });
      const actions = reconcile(local, direct.ok ? direct.issue : direct, pr);
      pending.push(...actions);
      seen.add(String(local.id));
      results.push({ id: String(local.id), githubNumber: String(local.githubNumber), status: actions.length ? 'updated' : (direct.ok ? 'unchanged' : 'missing-check'), actions: actions.map((action) => action.type) });
    }

    // PRs can merge without updating the linked issue, so poll persisted prNumber separately.
    for (const local of ledger.issues) {
      if (Number(local.repoId) !== binding.repoId || seen.has(String(local.id)) || !local.prNumber) continue;
      const pr = await readPrFor(dir, local, binding);
      if (!pr) continue;
      prCandidates.push({ id: local.id, pr });
      const actions = reconcile(local, cachedRemote(local), pr);
      pending.push(...actions);
      results.push({ id: String(local.id), githubNumber: String(local.githubNumber), status: actions.length ? 'updated' : 'unchanged', actions: actions.map((action) => action.type) });
    }

    await applyRemoteActions(dir, pending);
    const autoMerge = [];
    if (gh.autoMerge === true) {
      for (const { id, pr } of prCandidates) {
        const current = await (issueStore.getIssue ?? getIssue)(dir, id);
        if (!current) continue;
        const merged = await requestAutoMerge(dir, current, pr, {
          enabled: gh.autoMerge, repo: gh.repo, runCommand: githubRunCommand, store: issueStore.upsertIssue ?? upsertIssue,
        });
        autoMerge.push({ id: String(id), ...merged, issue: undefined });
      }
    }
    const timestamps = read.issues.map((issue) => Date.parse(issue.updated_at)).filter(Number.isFinite);
    // Remote time only, with a one-second overlap for same-timestamp updates.
    const nextSince = timestamps.length ? new Date(Math.max(...timestamps) - 1000).toISOString() : since;
    await saveSyncState(dir, key, { didFullList: true, since: nextSince });
    return { ok: true, results, created, autoMerge, notModified: read.notModified, retryAfterMs: read.retryAfterMs };
  }

  /** 依配置重装轮询表。只要「本地收件」或「GitHub」任一开着就转；都不开或拿不到父 → 停机。
   * GitHub 源按会话隔离，所以轮询器 key 是 dir::sid，每个会话各转各的。 */
  async function ensureWatcher(dir, parent, _cfg) {
    const key = canonicalWorkspace(dir) + '::' + (sessionIdOf(parent) || 'nosid');
    const existing = WATCHERS.get(key);
    if (existing?.timer !== undefined) clearInterval(existing.timer);
    const watch = await loadWatch(dir);
    const gh = await loadSessionGithub(dir, parent);
    if ((!watch?.enabled && !gh?.enabled) || !parent?.id) { WATCHERS.delete(key); return; }
    // 轮询节拍取两者里较快的那档（各自另有 intervalMs 决定实际频率）。
    const intervals = [watch?.enabled ? watch.intervalMs : Infinity, gh?.enabled ? gh.intervalMs : Infinity].filter(Number.isFinite);
    const tickMs = Math.max(10000, Math.min(...intervals));
    const entry = { dir, parent, timer: undefined, busy: false, intervalMs: tickMs, ghLast: 0, ghBackoffUntil: 0 };
    const tick = async () => {
      if (entry.busy) return;
      entry.busy = true;
      try {
        const liveWatch = await loadWatch(dir);
        if (liveWatch?.enabled) await runScan(dir, entry.parent, liveWatch);
        const liveGh = await loadSessionGithub(dir, entry.parent);
        if (liveGh?.enabled && Date.now() - entry.ghLast >= liveGh.intervalMs && Date.now() >= entry.ghBackoffUntil) {
          entry.ghLast = Date.now();
          const result = await runGithubSync(dir, entry.parent, liveGh);
          entry.ghBackoffUntil = Date.now() + Math.max(0, Number(result?.retryAfterMs) || 0);
          // GitHub 提了 issue 却没人看，等于白提：新导入的单直接叫醒主管（不打断在跑的轮次）。
          await wakeOnNewIssues(entry.parent, result);
        }
      } catch { /* 单次失败不打断轮询 */ }
      entry.busy = false;
    };
    entry.timer = setInterval(tick, tickMs);
    entry.timer.unref?.();
    WATCHERS.set(key, entry);
  }

  /** 叫醒主管的那一句话：新导入的 GitHub 单还停在 READY，需要人决定开不开工。 */
  function ghWakeText(created) {
    const lines = created.map((it) => `- #${it.githubNumber} ${it.title || '(无标题)'} → 本地单 #${it.id}`);
    return [
      'GitHub 有新 issue 同步进来（台账里是 READY，还没有人动手）：',
      ...lines,
      '要开工：code_op {op:"dispatch", id:"<单号>"}。不打算处理就忽略本条。',
    ].join('\n');
  }

  /** 轮询发现新单时通知主管本人（不是派单）：没有 side effect 之外的失败路径，叫不醒也不打断轮询。 */
  async function wakeOnNewIssues(parent, result) {
    if (!result?.created?.length || typeof env.promptText !== 'function') return null;
    const sid = sessionIdOf(parent);
    if (!sid) return null;
    const text = ghWakeText(result.created);
    try { return await env.promptText(sid, text); } catch { return null; }
  }

  function summarizeScan(results) {
    if (!Array.isArray(results) || results.length === 0) return '收件目录为空。';
    const tally = {};
    for (const r of results) tally[r.status] = (tally[r.status] ?? 0) + 1;
    const parts = Object.entries(tally).map(([k, n]) => `${k}=${n}`);
    const rejected = results.filter((r) => r.status === 'pending' && r.reason).map((r) => `#${r.id}: ${r.reason}`);
    return `扫描完成：${parts.join('，')}。${rejected.length ? `\n未派成：${rejected.join('；')}` : ''}`;
  }

  function formatGithubResults(res) {
    if (!res) return '无结果。';
    if (res.status === 'not-modified') return '无变化（304）。';
    const rows = Array.isArray(res.results) ? res.results : [];
    if (rows.length === 0) return '没有远程变化。';
    const tally = {};
    for (const r of rows) tally[r.status] = (tally[r.status] ?? 0) + 1;
    const parts = Object.entries(tally).map(([k, n]) => `${k}=${n}`);
    const pend = rows.filter((r) => r.status === 'pending' && r.reason).map((r) => `#${r.id}: ${r.reason}`);
    return `${parts.join('，')}${pend.length ? `；未派成：${pend.join('；')}` : ''}`;
  }
  if (typeof ctx.commands?.register === 'function') {
    const disposeCommand = ctx.commands.register({
      definitionId: 'code-studio-watch',
      name: 'code-studio-watch',
      description: '工作室监听：on 全开 / off 全关 / init 建 .coordinate 骨架 / scan 立即扫（本地收件+GitHub）/ interval <ms> 本地间隔 / '
        + 'github <owner/repo> 绑 GitHub 源（仅本会话）/ github off / token <token>（仅本会话）/ pr <issueId> 用 gh 建 PR / cancel <issueId> 中止正在跑的子会话 / '
        + 'inherit <newSid> [fromSid] 让新会话继承旧会话记忆与绑定（不复制文件）/ 无参看状态。',
      input: { hint: 'on | off | init | scan | interval <ms> | github <owner/repo> | github off | token <t> | pr <issueId> | cancel <issueId> | inherit <newSid> [fromSid]' },
      recordInput: false,
      handler: async ({ agent, rawInput }) => {
        const dir = sessionCwd({ agent });
        if (!dir) return { kind: 'error', text: '拿不到当前工作区目录。' };
        const args = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean);
        const sub = (args[0] ?? '').toLowerCase();
        if (sub === 'on') {
          const cfg = await saveWatch(dir, { enabled: true });
          await ensureStudio(dir, agent);
          await ensureWatcher(dir, agent);
          return { kind: 'success', text: `本地监听已开：每 ${Math.round(cfg.intervalMs / 1000)}s 扫 ${inboxDir(dir, cfg)}。` };
        }
        if (sub === 'init') {
          // 打开工作室页时调：只建 .coordinate 骨架 + 登记会话，不改变监听状态。
          if (!config.autoCreate) return { kind: 'success', text: '自动建 .coordinate 已关闭（autoCreate=false）。' };
          await ensureStudio(dir, agent);
          return { kind: 'success', text: `.coordinate 已就绪（${join(dir, '.coordinate')}）。` };
        }
        if (sub === 'off') {
          await saveWatch(dir, { enabled: false });
          await saveSessionGithub(dir, agent, { enabled: false });
          await recordSessionBinding(dir, agent, { enabled: false });
          await ensureWatcher(dir, agent);
          return { kind: 'success', text: '监听已全关（本地收件 + GitHub）。' };
        }
        if (sub === 'interval') {
          const cfg = await saveWatch(dir, { intervalMs: Number(args[1]) });
          await ensureWatcher(dir, agent);
          return { kind: 'success', text: `本地轮询间隔已设为 ${Math.round(cfg.intervalMs / 1000)}s${cfg.enabled ? '' : '（本地监听当前关着）'}。` };
        }
        if (sub === 'github') {
          const target = (args[1] ?? '').toLowerCase();
          if (target === 'off') {
            await saveSessionGithub(dir, agent, { enabled: false });
            await recordSessionBinding(dir, agent, { enabled: false });
            await ensureWatcher(dir, agent);
            return { kind: 'success', text: 'GitHub 源已关。' };
          }
          const slug = parseRepoSlug(args[1] ?? '');
          if (!slug) return { kind: 'error', text: '用法：/code-studio-watch github owner/repo（或完整 GitHub URL）。' };
          const cfg = await saveSessionGithub(dir, agent, { repo: slug.slug, enabled: true });
          await recordSessionBinding(dir, agent, cfg);
          await ensureWatcher(dir, agent);
          return { kind: 'success', text: `GitHub 源已开（仅本会话）：${cfg.repo}，每 ${Math.round(cfg.intervalMs / 1000)}s 拉 open issues${cfg.hasToken ? '' : '（未存 PAT，私有仓库或高额度请 /code-studio-watch token <pat>）'}。` };
        }
        if (sub === 'token') {
          const raw = String(args.slice(1).join(' ') ?? '').trim();
          if (raw.toLowerCase() === 'off' || raw.toLowerCase() === 'clear') {
            const sdir = await sessionStudioDir(dir, agent);
            const cfg = await saveGithubTo(sdir, { token: '' });
            return { kind: 'success', text: `已清除本会话 GitHub PAT（${cfg.repo || '尚未绑定仓库'}）。` };
          }
          if (!raw) return { kind: 'error', text: '用法：/code-studio-watch token <pat>，或 token off 清除。' };
          const sdir = await sessionStudioDir(dir, agent);
          const cfg = await saveGithubTo(sdir, { token: raw });
          return { kind: 'success', text: `已存本会话 GitHub PAT（${cfg.repo || '尚未绑定仓库'}）。它单独存 .coordinate/sessions/<sid>/github-token，不进版本库。` };
        }
        if (sub === 'cancel' || sub === 'stop') {
          const id = String(args[1] ?? '').trim();
          if (!id) return { kind: 'error', text: '用法：/code-studio-watch cancel <issueId>（中止该 issue 正在跑的子会话）。' };
          // 找到这条 issue 挂的持久子会话 childId（从 issues.json 读，比 STUDIO_CHILDREN 更稳）
          const cur = await getIssue(dir, id);
          const childId = cur?.childId;
          if (!childId) return { kind: 'error', text: `issue #${id} 没有关联的子会话（可能还没派单或已结算）。` };
          let interrupted = false;
          try {
            const ex = executorFor(agent);
            if (typeof ex?.stop === 'function') {
              ex.stop(childId);
              interrupted = true;
            }
          } catch { /* 中断失败也把台账标 FAILED，别让状态卡在 RUNNING */ }
          // 从 FIFO 队列里摘掉这条，避免真正结束时再重复结算
          const q = STUDIO_CHILDREN.get(childId);
          if (q) {
            const idx = q.issueIds.indexOf(String(id));
            if (idx >= 0) q.issueIds.splice(idx, 1);
            if (q.issueIds.length === 0) STUDIO_CHILDREN.delete(childId);
          }
          await settleIssue(dir, id, { ok: false, error: '人工中止' });
          return { kind: 'success', text: `已中止 issue #${id}${interrupted ? '' : '（子会话中断服务不可用，已标 FAILED）'}。` };
        }
        if (sub === 'pr') {
          const id = String(args[1] ?? '').trim();
          if (!id) return { kind: 'error', text: '用法：/code-studio-watch pr <issueId>（用本机 gh 建 PR，需先 gh auth login）。' };
          const { issues } = await loadIssues(dir);
          const issue = (Array.isArray(issues) ? issues : []).find((it) => String(it.id) === id) ?? { id };
          const prDir = resolvePrDir({ dir, issue });
          const res = await createPr({ dir: prDir, issue, base: issue.base, prRepo: issue.prRepo, prHeadOwner: issue.prHeadOwner });
          if (!res.ok) {
            const hint = res.code === 'GH_NOT_AUTHED' ? ' 先在终端跑 `gh auth login`（选 github.com，勾 git 凭据），再重试。' : '';
            return { kind: 'error', text: `建 PR 被拒（${res.code}）：${res.reason ?? ''}${hint}` };
          }
          // 与 code_studio pr 共用完整身份及 REVIEW 持久化。
          await persistPrIdentity(dir, issue, res);
          // GitHub 双向同步:来源是 GitHub 的 issue 建完 PR 后回写评论（带 PR 链接）,不自动关单（等 PR 合并）。
          try {
            const ghCur = await getIssue(dir, id);
            if (ghCur?.source === 'github' || ghCur?.githubNumber) {
              const ghCfg = await loadSessionGithub(dir, agent);
              const ghTok = await loadSessionToken(dir, agent);
              if (ghCfg?.repo) await writeBackIssue({ repoRoot: dir, cfg: ghCfg, issue: ghCur, close: false, token: ghTok });
            }
          } catch { /* 回写 GitHub 失败不影响 PR 结果 */ }
          // PR 建完 → 拆掉 worktree（该单的副本使命完成，改动已推上远端）。
          try {
            const cur2 = await getIssue(dir, id);
            if (cur2?.worktree) {
              const cleaned = await cleanupWorkspace({ issue: cur2, dir, runCommand });
              await clearCleanedWorkspace(dir, cur2, cleaned);
            }
          } catch { /* 清理失败不影响 PR 结果 */ }
          return { kind: 'success', text: `已建 PR：${res.url}（分支 ${res.branch}）。` };
        }
        if (sub === 'scan') {
          const cfg = normalizeWatch((await loadWatch(dir)) ?? {});
          const results = await runScan(dir, agent, cfg);
          const gh = await loadSessionGithub(dir, agent);
          let ghText = '';
          if (gh?.enabled) {
            const res = await runGithubSync(dir, agent, gh);
            ghText = res?.ok ? `\nGitHub：${formatGithubResults(res)}` : `\nGitHub：失败（${res?.code}）${res?.reason ?? ''}`;
          }
          return { kind: 'success', text: summarizeScan(results) + ghText };
        }
        if (sub === 'inherit') {
          // 快速换会话：把当前会话的记忆/绑定「定向」给目标新会话，不复制文件。
          // 用法：inherit <newSid>  或  inherit <fromSid> <newSid>
          const hasSid = String(sessionIdOf(agent) ?? '').trim() !== '';
          const a1 = String(args[1] ?? '').trim();
          const a2 = String(args[2] ?? '').trim();
          const fromSid = a2 ? a1 : sessionIdOf(agent);
          const newSid = a2 ? a2 : a1;
          if (!newSid) return { kind: 'error', text: '用法：/code-studio-watch inherit <newSid>（从当前会话继承）或 inherit <fromSid> <newSid>。' };
          if (!fromSid || !hasSid && !a2) return { kind: 'error', text: '拿不到当前会话 id，请用 inherit <fromSid> <newSid> 显式指定。' };
          await ensureWorkspaceDir(dir);
          const res = await linkInherit(dir, newSid, fromSid, { stateDir: join(dir, '.coordinate') });
          if (!res?.ok) return { kind: 'error', text: `继承失败：${res?.error ?? '未知原因'}` };
          // 接管在跑的子 Agent：把「结算归属会话」从旧会话改挂到新会话。
          // 台账（issues.json）本来就是按仓库共享的，但 STUDIO_CHILDREN 的 entry.sessionId 决定
          // 结算时的记忆写回落到哪个会话目录；旧会话已转只读，不重挂的话这些在跑任务的记忆会被丢弃。
          let adopted = 0;
          try {
            for (const [, entry] of STUDIO_CHILDREN) {
              if (entry && entry.sessionId && String(entry.sessionId) === String(fromSid)) {
                entry.sessionId = newSid; adopted += 1;
              }
            }
          } catch { /* 重挂失败不影响继承关系本身 */ }
          const adoptText = adopted > 0
            ? ` 已接管 ${adopted} 个子会话（在跑的任务结算后会写进新会话记忆）。`
            : '';
          return { kind: 'success', text: `已让会话 ${newSid} 继承 ${fromSid} 的记忆与工作室绑定（不复制文件，指向同一份）。旧会话 ${fromSid} 转只读，新会话 ${newSid} 可读写。${adoptText}` };
        }
        if (sub === 'unlink') {
          // 取消继承：删掉本会话的 inheritFrom 指针，并把源会话恢复为可写。
          const self = String(sessionIdOf(agent) ?? '').trim();
          const target = String(args[1] ?? '').trim() || self;
          if (!target) return { kind: 'error', text: '用法：/code-studio-watch unlink [sid]（默认本会话）。' };
          const res = await unlinkInherit(dir, target);
          if (!res?.ok) return { kind: 'error', text: `取消继承失败：${res?.error ?? '未知原因'}` };
          return { kind: 'success', text: `已取消会话 ${target} 的继承关系，源会话恢复可写。` };
        }
        const cfg = await loadWatch(dir);
        const gh = await loadSessionGithub(dir, agent);
        const watchText = cfg ? `本地：${cfg.enabled ? '开' : '关'}；间隔 ${Math.round(cfg.intervalMs / 1000)}s；收件 ${inboxDir(dir, cfg)}` : '本地：未配置';
        const ghText = gh ? `GitHub：${gh.enabled ? '开' : '关'}；仓库 ${gh.repo || '（无）'}；每 ${Math.round(gh.intervalMs / 1000)}s；PAT ${gh.hasToken ? '已存' : '未存'}` : 'GitHub：未配置';
        return { kind: 'success', text: `${watchText}\n${ghText}` };
      },
    });
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        if (typeof disposeCommand === 'function') disposeCommand();
        for (const entry of WATCHERS.values()) if (entry.timer !== undefined) clearInterval(entry.timer);
        WATCHERS.clear();
      }, 'code-studio: watchers');
    }
  }

  return {
    buildIssuePrompt,
    rulesForRole,
    resolveIssueDir,
    listRepos,
    runScan,
    ensureStudio,
    recordSessionBinding,
    sessionStudioDir,
    loadSessionGithub,
    saveSessionGithub,
    loadSessionToken,
    runGithubSync,
    ensureWatcher,
    wakeOnNewIssues,
    summarizeScan,
    formatGithubResults,
  };
}

async function demo() {
  const assert = (condition, message) => { if (!condition) throw new Error(`FAIL: ${message}`); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'studio-watcher-'));
  const missingRoot = await mkdtemp(join(tmpdir(), 'studio-watcher-missing-'));
  const emptyRoot = await mkdtemp(join(tmpdir(), 'studio-watcher-empty-'));
  const originalFetch = globalThis.fetch;
  let remote = {
    number: 12, node_id: 'I_12', state: 'open', state_reason: null,
    title: 'remote', body: 'body', labels: [{ name: 'bug' }], updated_at: '2026-01-01T00:00:00Z',
  };
  let remote2 = { ...remote, number: 13, node_id: 'I_13', title: 'remote 2' };
  let listed = true;
  let directStatus = 200;
  let directReads = 0;
  let saveCount = 0;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/repos/acme/app') {
      return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => ({ id: 101, full_name: 'acme/app', default_branch: 'main' }) };
    }
    if (/\/issues\/\d+$/.test(parsed.pathname)) {
      directReads += 1;
      return { ok: directStatus < 400, status: directStatus, headers: { get: () => undefined }, json: async () => remote };
    }
    return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => listed ? [remote, remote2] : [] };
  };
  const env = {
    ctx: { get: () => ({}) },
    config: { autoCreate: false },
    executorFor: () => { throw new Error('read-only sync dispatched work'); },
    makeMemoryFor: () => { throw new Error('read-only sync accessed executor memory'); },
    trackStudioChild: () => { throw new Error('read-only sync tracked a child'); },
    makeSemanticRoute: () => { throw new Error('read-only sync built a dispatch route'); },
    sessionCwd: () => root,
    STUDIO_CHILDREN: new Map(),
    issueStore: {
      loadIssues,
      getIssue,
      upsertIssue: async (...args) => { saveCount += 1; return upsertIssue(...args); },
    },
  };
  try {
    const watcher = createWatcher(env);
    const parent = { id: 'root' };
    const first = await watcher.runGithubSync(root, parent, { repo: 'acme/app' });
    assert(first.ok && first.results.every((row) => row.status === 'imported'), 'initial import results');
    assert(first.created.length === 2 && first.created[0].githubNumber === '12' && first.created[0].title, 'imported issues are reported for waking the director');
    const wakes = [];
    const wakeWatcher = createWatcher({ ...env, promptText: async (sid, text) => { wakes.push({ sid, text }); return { ok: true }; } });
    await wakeWatcher.wakeOnNewIssues(parent, first);
    assert(wakes.length === 1 && wakes[0].sid === 'root' && wakes[0].text.includes('#12') && wakes[0].text.includes('dispatch'), 'new github issues wake the director with an actionable line');
    await wakeWatcher.wakeOnNewIssues(parent, { created: [] });
    assert(wakes.length === 1, 'no wake when a poll imports nothing');
    await createWatcher(env).wakeOnNewIssues(parent, first);
    assert(wakes.length === 1, 'a host without promptText never wakes anyone');
    let row = (await loadIssues(root)).issues[0];
    assert(row.id === '1' && row.status === 'READY' && row.repoId === 101, 'import creates ledger row only');
    await upsertIssue(root, { id: row.id, status: 'RUNNING', executionStatus: 'RUNNING', report: 'keep', worktree: 'keep' });
    remote = { ...remote, title: 'steady', updated_at: '2026-01-02T00:00:00Z' };
    remote2 = { ...remote2, title: 'steady 2', updated_at: '2026-01-02T00:00:00Z' };
    const changed = await watcher.runGithubSync(root, parent, { repo: 'acme/app' });
    assert(changed.results.every((row) => row.status === 'updated') && saveCount === 2, 'multiple issue actions each go through upsertIssue');
    row = await getIssue(root, '1');
    assert(row.status === 'RUNNING' && row.title === 'steady', 'open steady state preserves execution');
    const updatedAt = row.updatedAt;
    const repeated = await watcher.runGithubSync(root, parent, { repo: 'acme/app' });
    assert(repeated.results.every((row) => row.status === 'unchanged') && saveCount === 2, 'repeat poll has truthful unchanged results and no save');
    assert((await getIssue(root, '1')).updatedAt === updatedAt, 'repeat poll preserves local updatedAt');
    remote = { ...remote, state: 'closed', state_reason: 'completed', updated_at: '2026-01-03T00:00:00Z' };
    remote2 = { ...remote2, state: 'closed', state_reason: 'completed', updated_at: '2026-01-03T00:00:00Z' };
    await watcher.runGithubSync(root, parent, { repo: 'acme/app' });
    row = await getIssue(root, '1');
    assert(row.status === 'RUNNING' && row.closedByRemote === true && saveCount === 6, 'remote close marks closedByRemote without faking DONE');
    remote = { ...remote, state: 'open', state_reason: null, updated_at: '2026-01-04T00:00:00Z' };
    remote2 = { ...remote2, state: 'open', state_reason: null, updated_at: '2026-01-04T00:00:00Z' };
    await watcher.runGithubSync(root, parent, { repo: 'acme/app' });
    row = await getIssue(root, '1');
    assert(row.status === 'READY' && row.attempt === 2 && row.report === 'keep' && row.worktree === 'keep', 'reopen preserves history');

    const autoRoot = await mkdtemp(join(tmpdir(), 'studio-watcher-automerge-'));
    try {
      const binding = { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' };
      await importRemoteIssues(autoRoot, binding, [remote]);
      await upsertIssue(autoRoot, { id: '1', status: 'REVIEW', prNumber: 7, prId: 'PR_7', prAttempt: 1, headSha: 'abc', baseBranch: 'main' });
      let prView = {
        id: 'PR_7', number: 7, state: 'OPEN', isDraft: false, mergedAt: null, baseRefName: 'main', headRefOid: 'abc',
        headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' }, author: { login: 'alice' },
        labels: [{ name: 'automerge' }], mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
        reviews: [{ author: { login: 'bob' }, state: 'APPROVED', submittedAt: '2026-01-01T00:00:00Z' }],
        statusCheckRollup: [{ conclusion: 'SUCCESS' }], autoMergeRequest: null,
      };
      let views = 0;
      let merges = 0;
      const autoWatcher = createWatcher({ ...env, githubRunCommand: async (argv) => {
        if (argv[2] === 'view') { views += 1; return { code: 0, stdout: JSON.stringify(prView), stderr: '' }; }
        assert(argv.join(' ') === 'gh pr merge 7 --auto --squash --repo acme/app --match-head-commit abc', 'watcher merge argv');
        merges += 1;
        return { code: 0, stdout: '', stderr: '' };
      } });
      listed = false;
      const off = await autoWatcher.runGithubSync(autoRoot, parent, { repo: 'acme/app', autoMerge: false });
      assert(off.ok && views === 1 && merges === 0 && !(await getIssue(autoRoot, '1')).autoMergeStatus, 'watcher autoMerge defaults off');
      const on = await autoWatcher.runGithubSync(autoRoot, parent, { repo: 'acme/app', autoMerge: true });
      row = await getIssue(autoRoot, '1');
      assert(on.ok && views === 2 && merges === 1 && row.autoMergeStatus === 'queued' && row.status === 'REVIEW', 'watcher queues only, without DONE');
      prView = { ...prView, autoMergeRequest: { enabledAt: '2026-01-02T00:00:00Z' } };
      await autoWatcher.runGithubSync(autoRoot, parent, { repo: 'acme/app', autoMerge: true });
      assert(views === 3 && merges === 1 && (await getIssue(autoRoot, '1')).autoMergeEnabledAt === '2026-01-02T00:00:00Z', 'one PR GET per poll and idempotent queued request');
      prView = { ...prView, state: 'MERGED', mergedAt: '2026-01-03T00:00:00Z', mergeCommit: { oid: 'merged-sha' } };
      await autoWatcher.runGithubSync(autoRoot, parent, { repo: 'acme/app', autoMerge: true });
      assert(merges === 1 && (await getIssue(autoRoot, '1')).status === 'DONE', 'real merged PR still reconciles to DONE without merge');
    } finally {
      await rm(autoRoot, { recursive: true, force: true });
    }

    const binding = { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' };
    await importRemoteIssues(emptyRoot, binding, [remote]);
    listed = false;
    directStatus = 200;
    const emptyReads = directReads;
    await createWatcher(env).runGithubSync(emptyRoot, parent, { repo: 'acme/app' });
    assert(directReads === emptyReads + 1, 'first empty full list checks absence once');
    await createWatcher(env).runGithubSync(emptyRoot, parent, { repo: 'acme/app' });
    assert(directReads === emptyReads + 1, 'persisted full-list state prevents repeat absence GET');

    await importRemoteIssues(missingRoot, binding, [remote]);
    directStatus = 404;
    const missingWatcher = createWatcher(env);
    await missingWatcher.runGithubSync(missingRoot, parent, { repo: 'acme/app' });
    assert((await getIssue(missingRoot, '1')).remoteMissingStrikes === 1, 'first direct 404 is tentative');
    await missingWatcher.runGithubSync(missingRoot, parent, { repo: 'acme/app' });
    assert((await getIssue(missingRoot, '1')).remoteStatus === 'remote-missing', 'second direct 404 marks missing');
    console.log('watcher: demo OK (read-only batch/no-op/empty-list)');
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
    await rm(missingRoot, { recursive: true, force: true });
    await rm(emptyRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathResolve(process.argv[1]).endsWith('watcher.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
