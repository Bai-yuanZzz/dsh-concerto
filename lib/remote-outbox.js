/**
 * 显式发布 GitHub issue 的持久 outbox。
 * 每条本地 issue 只有一次 POST；超时或异常后只能按隐藏 token + 创建者对账。
 * watcher 不调用本模块。
 */

import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, unlink, stat, rm, open } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { runCommand as defaultRunCommand } from './runner.js';
import { writeFileAtomicAsync } from './fs-lock.js';
import { getIssue } from './studio-store.js';
import { bindRepository, findRepositoryBinding, bindRemoteIssue } from './remote-store.js';
import { fetchRepository } from './studio-github.js';

const ROOT_LOCKS = new Map();
const ISSUE_LOCKS = new Map();
const fileOf = (repoRoot) => join(repoRoot, '.coordinate', 'remote-outbox.json');

async function locked(map, key, fn) {
  const previous = map.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(fn);
  map.set(key, current);
  try { return await current; } finally { if (map.get(key) === current) map.delete(key); }
}

function claimPath(repoRoot, issueId) {
  // 文件已位于物理仓库内；只哈希 issueId，让大小写/junction 别名竞争同一把锁。
  const key = createHash('sha256').update(issueId).digest('hex');
  return join(repoRoot, '.coordinate', `publish-${key}.lock`);
}

/**
 * 原子文件锁；只有本次成功创建的锁才允许释放。
 *
 * 用 `mkdir` 而不是 `open(file,'wx')`（#199，与 `lib/fs-lock.js` 同一口径）：
 * win32 上「文件已存在」可以是 `EEXIST`，也可以是 `EPERM`/`EACCES` —— 取决于对方句柄
 * 此刻是不是还开着（本函数在 open 与 close 之间还 `await` 了一次写 metadata）。
 * 只认 `EEXIST` 就会把「别人正持锁」当成「写盘没有权限」抛出，并发下整条 publish 直接失败。
 * 建目录是原子的，且「已存在」在两平台都确定报 `EEXIST`：一个码就是全部竞争判据。
 */
async function createFileLock(file, metadata) {
  try { await mkdir(file); }
  catch (error) { if (error?.code === 'EEXIST') return null; throw error; }
  try {
    await writeFile(join(file, 'owner.json'), JSON.stringify({ ...metadata, pid: process.pid, createdAt: new Date().toISOString() }));
  } catch (error) {
    await rm(file, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return () => rm(file, { recursive: true, force: true }).catch(() => {});
}

async function acquireClaim(repoRoot, issueId) {
  await mkdir(join(repoRoot, '.coordinate'), { recursive: true });
  const file = claimPath(repoRoot, issueId);
  await clearStaleLock(file); // 超过 1h 的发布 claim 视为崩溃遗留
  return createFileLock(file, { issueId });
}

/** 清掉超龄锁文件（崩溃遗留）。只有 mtime 超过 maxAgeMs 才删，绝不碰活锁。 */
async function clearStaleLock(file, maxAgeMs = 60 * 60 * 1000) {
  try {
    const st = await stat(file);
    if (Date.now() - st.mtimeMs > maxAgeMs) await rm(file, { recursive: true, force: true }).catch(() => {});
  } catch { /* 不存在就没什么可清 */ }
}

/** 共享 outbox 的跨进程读改写事务；遗留事务锁只报错，绝不破锁。 */
async function repoTransaction(repoRoot, fn) {
  await mkdir(join(repoRoot, '.coordinate'), { recursive: true });
  const file = join(repoRoot, '.coordinate', 'remote-outbox.tx.lock');
  await clearStaleLock(file);
  let release;
  for (let attempt = 0; attempt < 200 && !release; attempt += 1) {
    release = await createFileLock(file, { kind: 'outbox-transaction' });
    if (!release) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  if (!release) {
    const error = new Error('outbox 事务锁被占用或崩溃遗留；请人工检查 remote-outbox.tx.lock，未执行写入。');
    error.code = 'OUTBOX_TX_LOCKED';
    throw error;
  }
  try { return await fn(); } finally { await release(); }
}

export async function loadOutbox(repoRoot) {
  try {
    const data = JSON.parse(await readFile(fileOf(repoRoot), 'utf8'));
    return { version: 1, entries: Array.isArray(data.entries) ? data.entries : [] };
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, entries: [] };
    throw error;
  }
}

async function saveOutbox(repoRoot, data) {
  // #199：走全仓唯一的原子替换原语（tmp → rename → 读回校验）。
  // 裸 rename 在 Win32 上撞见别的句柄（含同进程里还没关掉的异步读）就报 EPERM，
  // 把它当成「写不了盘」抛出 → 并发下 1 次 publish 直接失败、零 POST。异步入口会让出
  // 事件循环去重试，等那个句柄关掉再换，超预算才认输。
  await writeFileAtomicAsync(fileOf(repoRoot), JSON.stringify(data, null, 2) + '\n');
}

async function updateEntry(repoRoot, issueId, patch) {
  return locked(ROOT_LOCKS, repoRoot, () => repoTransaction(repoRoot, async () => {
    const data = await loadOutbox(repoRoot);
    const index = data.entries.findIndex((row) => row.issueId === issueId && row.kind === 'issue');
    if (index < 0) throw new Error(`outbox entry not found: ${issueId}`);
    const entry = { ...data.entries[index], ...patch, updatedAt: new Date().toISOString() };
    data.entries[index] = entry;
    await saveOutbox(repoRoot, data);
    return entry;
  }));
}

/** 同 issue/kind 永远复用第一条记录；崩溃留下的 pending 也不会另开一次发布。 */
export async function ensurePublishEntry(repoRoot, issueId, binding) {
  const id = String(issueId);
  return locked(ROOT_LOCKS, repoRoot, () => repoTransaction(repoRoot, async () => {
    const data = await loadOutbox(repoRoot);
    const found = data.entries.find((row) => row.issueId === id && row.kind === 'issue');
    if (found) return found;
    const now = new Date().toISOString();
    const entry = { issueId: id, kind: 'issue', token: randomUUID(), state: 'pending',
      repoId: binding?.repoId ?? null, repoFullName: binding?.fullName ?? null,
      remoteNumber: null, remoteId: null, remoteIssueId: null, remoteUrl: null,
      error: null, createdAt: now, updatedAt: now };
    data.entries.push(entry);
    await saveOutbox(repoRoot, data);
    return entry;
  }));
}

async function bindingFor(repoRoot, issue, opts) {
  const fullName = String(opts.repo ?? issue.repo ?? '').trim();
  if (!fullName) return { error: { ok: false, code: 'NO_REPO', reason: '发布前必须给 issue 配置 GitHub repo（OWNER/REPO）。' } };
  let binding = await findRepositoryBinding(repoRoot, fullName);
  if (!binding) {
    const result = await fetchRepository(fullName, opts.fetchImpl, { token: opts.token });
    if (!result.ok) return { error: { ok: false, code: result.code, reason: result.reason } };
    binding = await bindRepository(repoRoot, result.repository);
  }
  return { binding };
}

function repoConflict(entry, issue, binding) {
  const same = Number(entry.repoId) === binding.repoId
    && String(entry.repoFullName ?? '').toLowerCase() === binding.fullName.toLowerCase()
    && (issue.repoId == null || Number(issue.repoId) === Number(entry.repoId));
  return same ? null : result(entry, { ok: false, code: 'REPO_CONFLICT',
    reason: `outbox 属于 ${entry.repoFullName ?? '未知仓库'}（repoId=${entry.repoId ?? '未知'}），拒绝用 ${binding.fullName} 绑定或恢复。` });
}

function remoteFields(remote) {
  return {
    remoteNumber: String(remote.number), remoteId: remote.id,
    remoteIssueId: String(remote.node_id), remoteUrl: remote.html_url ?? remote.url ?? '',
    remote,
  };
}

function result(entry, extra = {}) {
  return { state: entry.state, token: entry.token, githubNumber: entry.remoteNumber ?? undefined,
    remoteIssueId: entry.remoteIssueId ?? undefined, url: entry.remoteUrl ?? undefined, ...extra };
}

async function failUnknown(repoRoot, id, entry, code, reason) {
  const next = await updateEntry(repoRoot, id, { state: 'unknown', error: reason });
  return result(next, { ok: false, code, reason: `${reason} 不会再次 POST；请人工确认 GitHub 上是否已创建，重复 publish 只会对账。` });
}

async function complete(repoRoot, id, binding, remote) {
  if (!remote?.number || !remote?.node_id || remote?.id === undefined || remote?.id === null) {
    return failUnknown(repoRoot, id, null, 'BAD_REMOTE_RESPONSE', 'GitHub 响应缺少 number/id/node_id。');
  }
  let entry = await updateEntry(repoRoot, id, { state: 'done', error: null, ...remoteFields(remote) });
  const linked = await bindRemoteIssue(repoRoot, id, binding, remote);
  if (!linked.ok) {
    entry = await updateEntry(repoRoot, id, { state: 'unknown', error: linked.reason });
    return result(entry, { ok: false, code: linked.code, reason: `${linked.reason} 远程记录已保存，不会再次 POST。` });
  }
  return result(entry, { ok: true, issue: linked.issue });
}

async function requestJson(run, command, cwd) {
  const response = await run(command, { cwd, timeoutMs: 60000, env: { GH_PROMPT_DISABLED: '1' } });
  if (response?.timedOut) throw new Error('GitHub 对账请求超时');
  if (response?.code !== 0) throw new Error(String(response?.stderr ?? response?.stdout ?? `exit ${response?.code}`).slice(-800));
  return JSON.parse(String(response.stdout ?? ''));
}

/** unknown/pending 只能做 GET 对账；唯一 token + creator 匹配才允许绑定。 */
async function reconcile(repoRoot, id, entry, binding, run) {
  let user;
  let issues;
  try {
    user = await requestJson(run, 'gh api user', repoRoot);
    const login = String(user?.login ?? '');
    if (!login) throw new Error('gh api user 未返回 login');
    const pages = await requestJson(run, `gh api --paginate --slurp repos/${binding.fullName}/issues --method GET -f creator=${login} -f state=all -f per_page=100`, repoRoot);
    if (!Array.isArray(pages)) throw new Error('GitHub issues 响应不是数组');
    issues = pages.flatMap((page) => Array.isArray(page) ? page : [page]);
    const marker = `<!-- code-studio:publish:${entry.token} -->`;
    const matches = issues.filter((remote) => !remote?.pull_request
      && String(remote?.body ?? '').includes(marker)
      && String(remote?.user?.login ?? remote?.creator?.login ?? '') === login);
    if (matches.length !== 1) {
      const reason = matches.length === 0
        ? '对账没有找到同 token + 创建者的 issue；保持 unknown，请人工检查 GitHub。'
        : `对账找到 ${matches.length} 个同 token + 创建者的 issue；保持 unknown，请人工去重后再处理。`;
      const next = await updateEntry(repoRoot, id, { state: 'unknown', error: reason });
      return result(next, { ok: false, code: matches.length === 0 ? 'NO_MATCH' : 'MULTIPLE_MATCHES', reason });
    }
    return complete(repoRoot, id, binding, matches[0]);
  } catch (error) {
    const reason = `对账失败：${error instanceof Error ? error.message : String(error)}`;
    const next = await updateEntry(repoRoot, id, { state: 'unknown', error: reason });
    return result(next, { ok: false, code: 'RECONCILE_FAILED', reason: `${reason}；保持 unknown，不会再次 POST。` });
  }
}

async function handleExisting(repoRoot, issueId, issue, binding, entry, run) {
  const conflict = repoConflict(entry, issue, binding);
  if (conflict) return conflict;
  if (entry.state === 'done') {
    if (issue.githubNumber === entry.remoteNumber && issue.remoteIssueId === entry.remoteIssueId) return result(entry, { ok: true, issue });
    if (!entry.remote) return result(entry, { ok: false, code: 'DONE_REMOTE_MISSING', reason: 'outbox 已 done 但缺远程快照，请用 linkRemote 人工绑定。' });
    const linked = await bindRemoteIssue(repoRoot, issueId, binding, entry.remote);
    return linked.ok ? result(entry, { ok: true, issue: linked.issue })
      : result(entry, { ok: false, code: linked.code, reason: linked.reason });
  }
  if (entry.state === 'unknown' || entry.state === 'pending' && entry.startedAt) {
    return reconcile(repoRoot, issueId, entry, binding, run);
  }
  return result(entry, { ok: false, code: 'PUBLISH_LOCKED', reason: '另一进程持有发布 claim；未创建 token，也未 POST。' });
}

function publishBody(body, token) {
  const reserved = /<!--\s*code-studio:publish:[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}\s*-->/g;
  const clean = String(body ?? '').replace(reserved, '').replace(/\n{3,}/g, '\n\n').trimEnd();
  return `${clean}\n\n<!-- code-studio:publish:${token} -->`;
}

/** 显式发布。首次持持久 claim 创建 pending 并 POST；其余调用只恢复或对账。 */
export async function publishIssue(work, id, opts = {}) {
  const repoRoot = resolve(work);
  const issueId = String(id ?? '').trim().replace(/^#/, '');
  // 消毒：issueId 只允许字母数字 _ . -（防 ../ 穿越拼进 payload 路径/锁名）
  if (!/^[\w.-]+$/.test(issueId)) {
    return { ok: false, code: 'BAD_ISSUE_ID', reason: `非法 issue id：${JSON.stringify(String(id ?? ''))}。` };
  }
  return locked(ISSUE_LOCKS, `${repoRoot}\0${issueId}`, async () => {
    const issue = await getIssue(repoRoot, issueId);
    if (!issue) return { ok: false, code: 'NOT_FOUND', reason: `找不到 issue #${issueId}。` };
    if (!String(issue.title ?? '').trim()) return { ok: false, code: 'NO_TITLE', reason: '发布需要非空 title。' };
    const { binding, error } = await bindingFor(repoRoot, issue, opts);
    if (error) return error;
    const run = opts.runCommand ?? defaultRunCommand;
    const release = await acquireClaim(repoRoot, issueId);
    if (!release) {
      let entry;
      for (let attempt = 0; attempt < 100 && !entry; attempt += 1) {
        entry = (await loadOutbox(repoRoot)).entries.find((row) => row.issueId === issueId && row.kind === 'issue');
        if (!entry) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      if (!entry) return { ok: false, code: 'PUBLISH_LOCKED', reason: '发布 claim 已存在且没有 outbox；按崩溃处理，拒绝新建 token 或 POST。' };
      return handleExisting(repoRoot, issueId, issue, binding, entry, run);
    }
    try {
      let entry = await ensurePublishEntry(repoRoot, issueId, binding);
      const conflict = repoConflict(entry, issue, binding);
      if (conflict) return conflict;
      if (entry.state !== 'pending' || entry.startedAt) return handleExisting(repoRoot, issueId, issue, binding, entry, run);
      entry = await updateEntry(repoRoot, issueId, { startedAt: new Date().toISOString(), error: null });
      const payloadPath = join(repoRoot, '.coordinate', `publish-${issueId}-${entry.token}.json`);
      try {
        const payload = { title: issue.title, body: publishBody(issue.body, entry.token),
          labels: Array.isArray(issue.tags) ? issue.tags : [] };
        await writeFile(payloadPath, JSON.stringify(payload), 'utf8');
        // argv 数组形式：payload 路径不再拼进 shell 字符串，杜绝注入/引号逃逸
        const response = await run(['gh', 'api', '--method', 'POST', `repos/${binding.fullName}/issues`, '--input', payloadPath],
          { cwd: repoRoot, timeoutMs: 60000, env: { GH_PROMPT_DISABLED: '1' } });
        if (response?.code !== 0 || response?.timedOut) {
          const reason = response?.timedOut ? 'GitHub 发布超时。' : `GitHub 发布失败：${String(response?.stderr ?? response?.stdout ?? `exit ${response?.code}`).slice(-800)}`;
          return await failUnknown(repoRoot, issueId, entry, 'PUBLISH_UNKNOWN', reason);
        }
        const remote = JSON.parse(String(response.stdout ?? ''));
        return await complete(repoRoot, issueId, binding, remote);
      } catch (error) {
        return failUnknown(repoRoot, issueId, entry, 'PUBLISH_UNKNOWN', `GitHub 发布异常：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await unlink(payloadPath).catch(() => {});
      }
    } finally {
      await release();
    }
  }).catch((error) => ({ ok: false, code: error?.code ?? 'OUTBOX_ERROR',
    reason: error instanceof Error ? error.message : String(error) }));
}

// 自检全部使用 fake runner；不发真实网络请求。
async function demo() {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const assert = (condition, message) => { if (!condition) throw new Error(`remote-outbox demo FAIL: ${message}`); };
  const { upsertIssue, loadIssues, mutateLedger } = await import('./studio-store.js');
  const work = await mkdtemp(join(tmpdir(), 'cs-outbox-'));
  await bindRepository(work, { repoId: 42, fullName: 'acme/app', defaultBranch: 'main' });
  const remote = (number, token, login = 'me') => ({ number, id: number + 1000, node_id: `I_${number}`,
    html_url: `https://github.test/acme/app/issues/${number}`, title: 'remote', body: `body\n<!-- code-studio:publish:${token} -->`,
    labels: [{ name: 'bug' }], state: 'open', user: { login } });
  const add = (id) => upsertIssue(work, { id, repo: 'acme/app', title: `t${id}`, body: 'local', status: 'RUNNING', executionStatus: 'active' });
  const fake = (behavior) => {
    const calls = [];
    const run = async (command, opts) => {
      // argv 数组归一成带引号的 shell 风格字符串，方便 demo 断言（真实 runner 原生支持数组）
      const cmd = Array.isArray(command)
        ? command.map((a) => (/\s/.test(String(a)) ? `"${a}"` : String(a))).join(' ')
        : command;
      calls.push({ command: cmd, opts });
      if (cmd.includes(' --method POST ')) return behavior.post(cmd, opts, calls);
      if (cmd === 'gh api user') return { code: 0, stdout: JSON.stringify({ login: 'me' }) };
      if (cmd.includes(' --method GET ')) return { code: 0, stdout: JSON.stringify(behavior.list?.() ?? []) };
      throw new Error(`unexpected command: ${cmd}`);
    };
    return { run, calls };
  };

  // 成功：fake runner 观察到调用前已持久 pending；done 保存远程身份并保留执行状态。
  await add('1');
  await upsertIssue(work, { id: '1', body: 'local\n<!-- code-studio:publish:11111111-1111-1111-1111-111111111111 -->\n<!-- code-studio:publish:22222222-2222-2222-2222-222222222222 -->' });
  let first = fake({ post: async (command) => {
    const entry = (await loadOutbox(work)).entries.find((row) => row.issueId === '1');
    assert(entry.state === 'pending', 'POST 前 pending');
    const payload = JSON.parse(await readFile(command.match(/--input "?([^"\s]+)"?/)[1], 'utf8'));
    assert((payload.body.match(/<!-- code-studio:publish:/g) ?? []).length === 1 && !payload.body.includes('11111111-'), '旧 marker 全移除，仅保留本次 token');
    return { code: 0, stdout: JSON.stringify(remote(101, entry.token)) };
  } });
  let published = await publishIssue(work, '1', { runCommand: first.run });
  assert(published.ok && published.state === 'done', `pending → done: ${JSON.stringify(published)}`);
  assert(first.calls[0].opts.env.GH_PROMPT_DISABLED === '1', '禁用 gh prompt');
  let issue = (await loadIssues(work)).issues.find((row) => row.id === '1');
  assert(issue.remoteIssueId === 'I_101' && issue.githubNumber === '101', '保存 node_id/number');
  assert(issue.status === 'RUNNING' && issue.executionStatus === 'active' && issue.title === 'remote', '执行状态不动，远程内容权威');
  // 夹具（#160 起走 mutateLedger）：抹掉本地映射，逼 publish 走 done 快照恢复。
  await mutateLedger(work, (d) => {
    const row = d.issues.find((item) => item.id === '1');
    row.githubNumber = '';
    row.remoteIssueId = '';
    delete row.remoteSnapshot;
  }, { ids: ['1'] });
  const repeated = await publishIssue(work, '1', { runCommand: first.run });
  assert(repeated.ok && repeated.githubNumber === '101', 'done 快照可恢复本地映射');
  assert(first.calls.filter((call) => call.command.includes(' --method POST ')).length === 1, '重复 done 零新增 POST');
  await bindRepository(work, { repoId: 43, fullName: 'acme/other', defaultBranch: 'main' });
  const wrongRepo = await publishIssue(work, '1', { repo: 'acme/other', runCommand: first.run });
  assert(!wrongRepo.ok && wrongRepo.code === 'REPO_CONFLICT', 'done A→B 拒绝跨仓恢复');
  assert(first.calls.filter((call) => call.command.includes(' --method POST ')).length === 1, 'A→B 零新增 POST');

  // 超时后 unknown；重试唯一匹配只 GET 并绑定。
  await add('2');
  let posts2 = 0;
  let list2 = [];
  const second = fake({ post: async () => { posts2 += 1; return { code: null, timedOut: true, stderr: 'timeout' }; }, list: () => list2 });
  const timeout = await publishIssue(work, '2', { runCommand: second.run });
  assert(!timeout.ok && timeout.state === 'unknown', 'timeout → unknown');
  const token2 = (await loadOutbox(work)).entries.find((row) => row.issueId === '2').token;
  list2 = [Array.from({ length: 100 }, (_, index) => remote(1000 + index, `noise-${index}`)), [remote(102, token2)]];
  const recovered = await publishIssue(work, '2', { runCommand: second.run });
  assert(recovered.ok && posts2 === 1 && recovered.githubNumber === '102', 'unknown 多页唯一匹配绑定且零新增 POST');

  // 无匹配/多匹配保持 unknown，均不再 POST。
  for (const [id, mode] of [['3', 'none'], ['4', 'many']]) {
    await add(id);
    let remotes = [];
    const f = fake({ post: async () => { throw new Error('boom'); }, list: () => remotes });
    await publishIssue(work, id, { runCommand: f.run });
    const token = (await loadOutbox(work)).entries.find((row) => row.issueId === id).token;
    remotes = mode === 'many' ? [remote(200, token), remote(201, token)] : [];
    const r = await publishIssue(work, id, { runCommand: f.run });
    assert(r.state === 'unknown' && r.code === (mode === 'many' ? 'MULTIPLE_MATCHES' : 'NO_MATCH'), `${mode} 不绑定`);
    assert(f.calls.filter((call) => call.command.includes(' --method POST ')).length === 1, `${mode} 零新增 POST`);
  }

  // 非零也是 unknown；并发同 issue 只 POST 一次，不同 issue token 独立。
  await add('5');
  const nonzero = fake({ post: async () => ({ code: 1, stderr: 'denied' }) });
  assert((await publishIssue(work, '5', { runCommand: nonzero.run })).state === 'unknown', '非零 → unknown');
  await add('6');
  await add('7');
  let concurrentPosts = 0;
  const concurrent = fake({ post: async () => {
    concurrentPosts += 1;
    const entry = (await loadOutbox(work)).entries.find((row) => row.issueId === '6');
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { code: 0, stdout: JSON.stringify(remote(106, entry.token)) };
  } });
  const both = await Promise.all([publishIssue(work, '6', { runCommand: concurrent.run }), publishIssue(work, '6', { runCommand: concurrent.run })]);
  assert(both.every((row) => row.ok) && concurrentPosts === 1, '同 issue 并发安全');
  const f7 = fake({ post: async () => ({ code: 0, stdout: JSON.stringify(remote(107, (await loadOutbox(work)).entries.find((row) => row.issueId === '7').token)) }) });
  await publishIssue(work, '7', { runCommand: f7.run });
  const entries = (await loadOutbox(work)).entries;
  assert(entries.find((row) => row.issueId === '6').token !== entries.find((row) => row.issueId === '7').token, '不同 issue token 独立');

  // 双独立模块实例模拟跨进程：内存锁不共享，原子文件 claim 仍保证总 POST=1。
  await add('8');
  const independent = await import(new URL('remote-outbox.js?independent-demo', import.meta.url));
  let crossPosts = 0;
  const cross = fake({ post: async () => {
    crossPosts += 1;
    const entry = (await loadOutbox(work)).entries.find((row) => row.issueId === '8');
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    return { code: 0, stdout: JSON.stringify(remote(108, entry.token)) };
  } });
  const caseAlias = work.replace(/^([A-Za-z])/, (letter) => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase());
  await Promise.all([
    publishIssue(work, '8', { runCommand: cross.run }),
    independent.publishIssue(`${caseAlias}${sep}.`, '8', { runCommand: cross.run }),
  ]);
  assert(crossPosts === 1, `跨模块实例/Windows 大小写路径别名竞争总 POST=1（实际 ${crossPosts}）`);

  // 不同 issue 双实例并发：仓库事务锁防止整文件覆盖，恢复也不新增 POST。
  await add('9');
  await add('10');
  const multiPosts = { 9: 0, 10: 0 };
  const multi = fake({ post: async (command) => {
    const id = command.match(/publish-(\d+)-/)[1];
    multiPosts[id] += 1;
    const entry = (await loadOutbox(work)).entries.find((row) => row.issueId === id);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    return { code: 0, stdout: JSON.stringify(remote(100 + Number(id), entry.token)) };
  } });
  const distinct = await Promise.all([
    publishIssue(work, '9', { runCommand: multi.run }),
    independent.publishIssue(work, '10', { runCommand: multi.run }),
  ]);
  const afterDistinct = await loadOutbox(work);
  assert(distinct.every((row) => row.ok) && afterDistinct.entries.some((row) => row.issueId === '9')
    && afterDistinct.entries.some((row) => row.issueId === '10'),
  `不同 issue 两边 entry 均保留（results=${JSON.stringify(distinct.map((row) => [row.ok, row.code, row.reason]))} ids=${JSON.stringify(afterDistinct.entries.map((row) => row.issueId))}）`);
  assert(multiPosts[9] === 1 && multiPosts[10] === 1, '不同 issue 各 POST 一次');
  const recoveredDistinct = await Promise.all([
    publishIssue(work, '9', { runCommand: multi.run }),
    independent.publishIssue(work, '10', { runCommand: multi.run }),
  ]);
  const statesAfterRecover = (await loadOutbox(work)).entries
    .filter((row) => row.issueId === '9' || row.issueId === '10')
    .map((row) => `${row.issueId}:${row.state}${row.startedAt ? '+started' : ''}`);
  assert(recoveredDistinct.every((row) => row.ok) && multiPosts[9] === 1 && multiPosts[10] === 1,
    `后续恢复零新增 POST（posts=${JSON.stringify(multiPosts)} states=${statesAfterRecover.join(',')} results=${JSON.stringify(recoveredDistinct.map((row) => [row.ok, row.code]))}）`);

  // #204：裸 rename 在 win32 上会被「别人还开着的读句柄」顶成 EPERM（#199 的偶发红就是这个形状）。
  // 这里拿**真句柄**压一次：读句柄开着的时候写路径仍必须在预算内落地 —— 不打桩 rename，也不自旋重试。
  const outboxFile = fileOf(work);
  const handle = await open(outboxFile, 'r');
  const closeSoon = new Promise((done) => setTimeout(done, 20)).then(() => handle.close());
  try {
    const [, held] = await Promise.all([
      loadOutbox(work),
      ensurePublishEntry(work, 'held-handle', { repoId: 42, fullName: 'acme/app' }),
    ]);
    assert(held?.issueId === 'held-handle', `读句柄开着时写仍落地（拿到 ${held?.issueId}）`);
  } finally { await closeSoon; }
  assert((await loadOutbox(work)).entries.some((row) => row.issueId === 'held-handle'), '读句柄那笔能读回');
  console.log('remote-outbox: demo OK');
}

if (!import.meta.url.includes('?independent-demo') && process.argv[1] && process.argv[1].endsWith('remote-outbox.js')) {
  demo().catch((error) => { console.error(error); process.exit(1); });
}
