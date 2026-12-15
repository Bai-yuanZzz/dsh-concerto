/**
 * #300 迁移：把本地台账里「未完成」的单上传为 GitHub Issues。
 *
 * 规则（写进 docs/collaboration.md，改规则先改这里）：
 *   - 纳入：status 非 DONE 的本地单（READY/RUNNING/PLANNING/AUDITING/REVIEW/APPROVING/FAILED/未知均算未完成）。
 *   - 排除：status === DONE（历史已完单不导）；已有 githubNumber（已链接）跳过；标题为空跳过。
 *   - 标签：只写一枚机器标签 status:*（按 #298 口径映射），不碰人类标签。
 *   - 认领人：只认本地 issue 上显式写的 assignee/assignees；childId 是本地会话 id，绝不映射成 GitHub 用户。
 *   - 默认 dry-run：不调任何网络。apply 才 POST /repos/{repo}/issues。
 *   - 成功后回写走 linkRemote 的同一核心 bindRemoteIssue（githubNumber/remoteIssueId/source=github），
 *     下次扫描凭 githubNumber 跳过 → 重复运行幂等。
 *   - 单条失败不中断其余，逐条记结果。
 */
import { bindRepository, findRepositoryBinding, bindRemoteIssue } from './remote-store.js';
import { loadIssues } from './studio-store.js';
import { API_BASE, ghHeaders, loadGithub, loadGithubToken, parseRepoSlug } from './studio-github-config.js';
import { fetchRepository } from './studio-github.js';

// #298 的状态标签口径（#297 docs/github-workflow.md 的状态标签表）。
export const STATUS_LABELS = {
  READY: 'status:ready',
  RUNNING: 'status:running',
  // PLANNING/AUDITING 是在制状态，#297 没有单独标签，归入 running。
  PLANNING: 'status:running',
  AUDITING: 'status:running',
  REVIEW: 'status:review',
  APPROVING: 'status:approving',
  FAILED: 'status:failed',
  DONE: 'status:done',
};

/** 本地 status → GitHub 机器标签；未知/空状态按 READY 兜底（未完成单不能因为状态词怪就漏导）。 */
export function statusLabel(status) {
  const key = String(status ?? '').trim().toUpperCase();
  return STATUS_LABELS[key] ?? STATUS_LABELS.READY;
}

/** 本地单号写进 body 的隐藏标记（人工排查/回写失败时对账用）。 */
export function localMarker(id) {
  return `<!-- concerto:local-issue:${String(id ?? '')} -->`;
}

/** 写域：write_scope 优先；没有就从 folders 派生 <folder>/**。 */
export function writeScopeOf(issue) {
  const explicit = Array.isArray(issue?.write_scope)
    ? issue.write_scope.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  if (explicit.length) return explicit;
  return Array.isArray(issue?.folders)
    ? issue.folders.map((f) => String(f ?? '').trim()).filter(Boolean).map((f) => `${f}/**`)
    : [];
}

/** 认领人：只认显式 assignee/assignees，childId 不参与。 */
export function assigneesOf(issue) {
  const raw = issue?.assignees !== undefined ? issue.assignees : issue?.assignee;
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
  return [...new Set(list
    .map((s) => String(s ?? '').trim().replace(/^@/, ''))
    .filter(Boolean))];
}

/** 本地 issue → GitHub POST /repos/{repo}/issues 的请求体。 */
export function buildMigrationPayload(issue) {
  const id = String(issue?.id ?? '');
  const body = String(issue?.body ?? '').trim();
  const scope = writeScopeOf(issue);
  const parts = [];
  if (body) parts.push(body);
  parts.push('---');
  parts.push(localMarker(id));
  parts.push(`> 迁移自本地台账 #${id}（本地 id 保留，GitHub 号记在 issue.githubNumber）。`);
  if (scope.length) {
    parts.push('');
    parts.push('## 写域（write_scope）');
    parts.push('');
    for (const s of scope) parts.push(`- \`${s}\``);
  }
  const payload = {
    title: String(issue?.title ?? '').trim(),
    body: parts.join('\n'),
    labels: [statusLabel(issue?.status)],
  };
  const assignees = assigneesOf(issue);
  if (assignees.length) payload.assignees = assignees;
  return payload;
}

/** 纯函数：从台账行算出「将创建 / 跳过」两份清单。 */
export function planMigration(issues) {
  const planned = [];
  const skipped = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    const id = String(issue?.id ?? '');
    const title = String(issue?.title ?? '').trim();
    const status = String(issue?.status ?? '').trim().toUpperCase();
    const githubNumber = String(issue?.githubNumber ?? '').trim();
    if (githubNumber) {
      skipped.push({ id, title, status, code: 'ALREADY_LINKED', githubNumber });
      continue;
    }
    if (status === 'DONE') {
      skipped.push({ id, title, status, code: 'DONE' });
      continue;
    }
    if (!title) {
      skipped.push({ id, title: '', status, code: 'NO_TITLE' });
      continue;
    }
    planned.push({ id, title, status, label: statusLabel(status), payload: buildMigrationPayload(issue) });
  }
  const byReason = {};
  for (const row of skipped) byReason[row.code] = (byReason[row.code] ?? 0) + 1;
  return { planned, skipped, counts: { planned: planned.length, skipped: skipped.length, byReason } };
}

async function createRemoteIssue(fetchImpl, repo, token, payload) {
  let res;
  try {
    res = await fetchImpl(`${API_BASE}/repos/${repo}/issues`, {
      method: 'POST',
      headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    return { ok: false, code: 'NETWORK', reason: `POST 失败：${error instanceof Error ? error.message : String(error)}` };
  }
  let data = null;
  try { data = await res?.json?.(); } catch { /* 响应不是 JSON */ }
  if (!res?.ok) {
    const message = String(data?.message ?? '').slice(0, 300);
    return {
      ok: false,
      code: 'CREATE_FAILED',
      status: Number(res?.status) || 0,
      reason: `GitHub 创建 issue 失败（HTTP ${res?.status ?? '?'}）${message ? `：${message}` : ''}`,
    };
  }
  const number = String(data?.number ?? '').trim();
  const nodeId = String(data?.node_id ?? '').trim();
  if (!/^\d+$/.test(number) || !nodeId) {
    return {
      ok: false,
      code: 'BAD_REMOTE_RESPONSE',
      status: Number(res?.status) || 0,
      reason: 'GitHub 创建响应缺少有效 number/node_id，未回写 githubNumber。',
    };
  }
  return { ok: true, remote: { ...data, number, node_id: nodeId } };
}

/**
 * 执行迁移（默认 dry-run）。fetchImpl 可注入（单测替身）；dry-run 不调它。
 * @returns {Promise<object>} { ok, mode, repo, planned, skipped, results, counts, code?, reason? }
 */
export async function migrateIssuesToGithub(opts = {}) {
  const work = opts.work ?? process.cwd();
  const apply = opts.apply === true;
  const fetchImpl = opts.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const rawRepo = String(opts.repo ?? '').trim();
  // 显式给的 --repo 解析不出时不回退到配置：免得把单建到另一个仓。
  const repo = rawRepo ? (parseRepoSlug(rawRepo)?.slug ?? '') : ((await loadGithub(work))?.repo ?? '');
  const token = String(opts.token ?? await loadGithubToken(work)).trim();

  const data = await loadIssues(work);
  const plan = planMigration(data.issues);
  const base = { mode: apply ? 'apply' : 'dry-run', repo, planned: plan.planned, skipped: plan.skipped };

  if (!apply) {
    return { ok: true, ...base, results: [], counts: { ...plan.counts, created: 0, failed: 0 } };
  }
  if (!repo) {
    return { ok: false, code: 'NO_REPO', reason: 'apply 需要 --repo OWNER/REPO 或 .Concerto/github.json 的 repo。', ...base, results: [], counts: { ...plan.counts, created: 0, failed: 0 } };
  }
  if (!token) {
    return { ok: false, code: 'NO_TOKEN', reason: 'apply 需要 token（.Concerto/github-token 或 --token）。', ...base, results: [], counts: { ...plan.counts, created: 0, failed: 0 } };
  }
  if (!fetchImpl) {
    return { ok: false, code: 'NO_FETCH', reason: '当前 Node 没有全局 fetch，无法调用 GitHub。', ...base, results: [], counts: { ...plan.counts, created: 0, failed: 0 } };
  }

  // 先解析仓库绑定：拿不到 repoId 就一条都不建 —— 否则建出来了却无法回写，重跑会重复创建。
  let binding = await findRepositoryBinding(work, repo);
  if (!binding) {
    const got = await fetchRepository(repo, fetchImpl, { token });
    if (!got.ok) {
      return { ok: false, code: got.code ?? 'BIND_FAILED', reason: `读取仓库 ${repo} 失败：${got.reason ?? ''}`, ...base, results: [], counts: { ...plan.counts, created: 0, failed: 0 } };
    }
    binding = await bindRepository(work, got.repository);
  }

  const results = [];
  for (const item of plan.planned) {
    const created = await createRemoteIssue(fetchImpl, repo, token, item.payload);
    if (!created.ok) {
      results.push({ id: item.id, ok: false, code: created.code, status: created.status, reason: created.reason });
      continue;
    }
    const linked = await bindRemoteIssue(work, item.id, binding, created.remote);
    if (!linked.ok) {
      results.push({
        id: item.id,
        ok: false,
        code: linked.code ?? 'WRITE_BACK_FAILED',
        githubNumber: String(created.remote.number),
        url: created.remote.html_url ?? '',
        reason: `GitHub 已创建 #${created.remote.number}，但回写本地失败：${linked.reason ?? ''}`,
      });
      continue;
    }
    results.push({
      id: item.id,
      ok: true,
      githubNumber: String(created.remote.number),
      url: String(created.remote.html_url ?? ''),
    });
  }
  const created = results.filter((r) => r.ok).length;
  const failed = results.length - created;
  return {
    ok: failed === 0,
    ...base,
    results,
    counts: { ...plan.counts, created, failed },
  };
}
