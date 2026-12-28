// lib/tools-concerto-pr.js — concerto pr / watch action 的实现（自 tools.js 纯搬家拆出）。
import { loadIssues, getIssue } from './concerto-store.js';
import { cleanupAfterPr } from './concerto-dispatch.js';
import { loadWatch, saveWatch, normalizeWatch, inboxDir } from './concerto-watch.js';
import { parseRepoSlug, writeBackIssue, saveGithubTo } from './concerto-github.js';
import { createPr, resolvePrDir, persistPrIdentity } from './concerto-pr.js';
import { ungatedPrNote } from './concerto-pr-create.js';
import { prDestination, enrichRemotes } from './concerto-repo.js';
import { syncPrReviewAfterPr } from './concerto-pr-review.js';

export async function prAction({ deps, args, exec, dir }) {
  const { runCommand, listRepos, loadSessionGithub, loadSessionToken } = deps;
  const id = String(args.id ?? '').trim();
  if (!id) return { report: 'pr 需要 id。' };
  const { issues } = await loadIssues(dir);
  const issue = (Array.isArray(issues) ? issues : []).find((it) => String(it.id) === id.replace(/^#/, '')) ?? { id };
  const prDir = resolvePrDir({ dir, issue });
  // fork 场景：显式 prRepo/prHeadOwner 优先；否则看 prDir 的 remote 自动判（upstream 存在=本地是 fork，PR 提上游）
  let prDest = { prRepo: args.prRepo ?? issue.prRepo ?? '', prHeadOwner: args.prHeadOwner ?? issue.prHeadOwner ?? '' };
  if (!prDest.prRepo || !prDest.prHeadOwner) {
    try {
      const found = await enrichRemotes(listRepos(prDir).map((r) => r), runCommand);
      const fRepo = found.find((r) => r.dir === prDir) ?? found[0];
      const auto = prDestination(fRepo ?? { remotes: { all: [] } }, prDest);
      prDest = { prRepo: prDest.prRepo || auto.prRepo, prHeadOwner: prDest.prHeadOwner || auto.prHeadOwner };
    } catch { /* 自动判定失败就用显式值 */ }
  }
  let res;
  try {
    res = await createPr({
      dir: prDir,
      issue: { ...issue, id, title: args.title ?? issue.title, body: args.body ?? issue.body },
      base: args.base ?? issue.base,
      prRepo: prDest.prRepo || undefined,
      prHeadOwner: prDest.prHeadOwner || undefined,
    });
  } catch (error) {
    return { ok: false, report: `建 PR 失败：${error instanceof Error ? error.message : String(error)}` };
  }
  if (!res.ok) {
    const hint = res.code === 'GH_NOT_AUTHED'
      ? '\n先在终端跑 `gh auth login`（选 github.com，勾 git 凭据），再回来重试。'
      : '';
    return { ok: false, code: res.code, report: `建 PR 被拒（${res.code}）：${res.reason ?? ''}${hint}` };
  }
  // 创建或认领都只进入 REVIEW；DONE 只能来自严格 merged 对账或人工显式设置。PR 建成功但台账没推进（终态守卫拒了已结束的单）时，回执要如实说，不能只报 PR 建好了。
  const persisted = await persistPrIdentity(dir, issue, res);
  const ledgerNote = persisted?.ok === false
    ? `\n台账没推进成 REVIEW（${persisted.code ?? 'UNKNOWN'}，保留 ${persisted.kept ?? '?'}）：PR 已建，该单状态未改。`
    : '';
  // #299：PR 身份落账后补触发审校回写（PR 模式首次 PASS 落账时还没有 PR）；失败只记 warning。
  let prReviewNote = '';
  if (persisted && persisted.ok !== false && !persisted.ledgerFailed) {
    try {
      const synced = await syncPrReviewAfterPr({ dir, id, runCommand });
      if (synced?.warning) prReviewNote = `\n${synced.warning}`;
    } catch { /* 补触发失败不影响 PR 结果 */ }
  }
  // GitHub 双向同步：来源是 GitHub 的 issue 建完 PR 后回写评论（带 PR 链接），不自动关单。
  try {
    const ghCur = await getIssue(dir, id);
    if (ghCur?.source === 'github' || ghCur?.githubNumber) {
      const ghCfg = await loadSessionGithub(dir, exec?.agent);
      const ghTok = await loadSessionToken(dir, exec?.agent);
      if (ghCfg?.repo) await writeBackIssue({ repoRoot: dir, cfg: ghCfg, issue: ghCur, close: false, token: ghTok });
    }
  } catch { /* 回写 GitHub 失败不影响 PR 结果 */ }
  // PR 建完，该仓库无在飞 issue → 拆 worktree
  try {
    const { issues: allIssues } = await loadIssues(dir);
    const cur2 = await getIssue(dir, id);
    if (cur2?.worktree && !allIssues.some((it) => it.status === 'RUNNING' && it.id !== cur2.id)) {
      await cleanupAfterPr({ issue: cur2, dir, runCommand });
    }
  } catch { /* 清理失败不影响 PR 结果 */ }
  return { report: `已建 PR：${res.url}\n分支 ${res.branch}。${ledgerNote}${prReviewNote}${ungatedPrNote(id)}` };
}

// watch：开关 / 改间隔 / 立即扫 / 绑 GitHub 源（本地配置落 watch.json，GitHub 落 github.json）
export async function watchAction({ deps, args, exec, dir }) {
  const { loadSessionGithub, saveSessionGithub, sessionConcertoDir, runScan, runGithubSync, ensureWatcher, summarizeScan, formatGithubResults } = deps;
  const parent = exec?.agent;
  const touched = ['enabled', 'autoMerge', 'intervalMs', 'scan', 'github', 'token'].some((k) => args[k] !== undefined);
  if (!touched) {
    const cfg = await loadWatch(dir);
    const gh = await loadSessionGithub(dir, parent);
    const watchText = cfg ? `本地：${cfg.enabled ? '开' : '关'}；间隔 ${Math.round(cfg.intervalMs / 1000)}s；收件 ${inboxDir(dir, cfg)}` : '本地：未配置';
    const ghText = gh ? `GitHub：${gh.enabled ? '开' : '关'}；仓库 ${gh.repo || '（无）'}；每 ${Math.round(gh.intervalMs / 1000)}s；PAT ${gh.hasToken ? '已存' : '未存'}` : 'GitHub：未配置';
    return { report: `${watchText}\n${ghText}` };
  }
  let cfg = (await loadWatch(dir)) ?? normalizeWatch({});
  if (args.enabled !== undefined) cfg = await saveWatch(dir, { enabled: args.enabled === true });
  if (args.autoMerge !== undefined) await saveSessionGithub(dir, parent, { autoMerge: args.autoMerge === true });
  if (args.intervalMs !== undefined) cfg = await saveWatch(dir, { intervalMs: Number(args.intervalMs) });
  if (args.github !== undefined) {
    const target = String(args.github ?? '').trim().toLowerCase();
    if (target === 'off' || target === '') await saveSessionGithub(dir, parent, { enabled: false });
    else {
      const slug = parseRepoSlug(args.github);
      if (!slug) return { report: `github 需要 owner/repo 或 GitHub URL，收到「${args.github}」。` };
      await saveSessionGithub(dir, parent, { repo: slug.slug, enabled: true });
    }
  }
  if (args.token !== undefined) {
    const tk = String(args.token ?? '').trim();
    const clear = tk.toLowerCase() === 'off' || tk.toLowerCase() === 'clear';
    const sdir = await sessionConcertoDir(dir, parent);
    await saveGithubTo(sdir, { token: clear ? '' : tk });
  }
  if (parent) await ensureWatcher(dir, parent);
  if (args.scan === true) {
    const results = await runScan(dir, parent, cfg);
    const gh = await loadSessionGithub(dir, parent);
    let ghText = '';
    if (gh?.enabled) {
      const res = await runGithubSync(dir, parent, gh);
      ghText = res?.ok ? `\nGitHub：${formatGithubResults(res)}` : `\nGitHub：失败（${res?.code}）${res?.reason ?? ''}`;
    }
    return { report: `监听${cfg.enabled ? '开' : '关'}（间隔 ${Math.round(cfg.intervalMs / 1000)}s）。${summarizeScan(results)}${ghText}` };
  }
  const gh = await loadSessionGithub(dir, parent);
  const ghPart = gh?.enabled ? `；GitHub ${gh.repo} 每 ${Math.round(gh.intervalMs / 1000)}s` : '';
  return { report: `本地监听已${cfg.enabled ? '开' : '关'}：每 ${Math.round(cfg.intervalMs / 1000)}s 扫 ${inboxDir(dir, cfg)}（收件丢 *.json 即派单）${ghPart}。` };
}
