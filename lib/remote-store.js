/**
 * Repository bindings and remote issue identity storage.
 * Remote imports never dispatch work and never create outbound GitHub writes.
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { loadIssues, mutateLedger, applyIssuePatch, STUDIO_DIR } from './studio-store.js';
import { fetchIssueByNumber, fetchRepository } from './studio-github.js';

const BIND_LOCKS = new Map();
async function bindLocked(repoRoot, fn) {
  const previous = BIND_LOCKS.get(repoRoot) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(fn);
  BIND_LOCKS.set(repoRoot, current);
  try { return await current; } finally { if (BIND_LOCKS.get(repoRoot) === current) BIND_LOCKS.delete(repoRoot); }
}

export const BINDINGS_FILE = 'bindings.json';

function bindingsPath(repoRoot) {
  return join(repoRoot, STUDIO_DIR, BINDINGS_FILE);
}

async function writeAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  try { await rename(tmp, file); }
  catch (error) { await unlink(tmp).catch(() => {}); throw error; }
}

export function normalizeBinding(raw) {
  const repoId = Number(raw?.repoId);
  const fullName = String(raw?.fullName ?? raw?.repo ?? '').trim();
  const defaultBranch = String(raw?.defaultBranch ?? '').trim() || 'main';
  if (!Number.isSafeInteger(repoId) || repoId <= 0) throw new TypeError('repoId must be a positive integer');
  if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) throw new TypeError('fullName must be owner/repo');
  return { repoId, fullName, defaultBranch };
}

export async function loadBindings(repoRoot) {
  let raw;
  try { raw = JSON.parse((await readFile(bindingsPath(repoRoot), 'utf8')).replace(/^\uFEFF/, '')); }
  catch { return { version: 1, bindings: [] }; }
  const rows = Array.isArray(raw) ? raw : (raw.bindings ?? raw.repositories);
  const sync = !Array.isArray(raw) && raw.sync && typeof raw.sync === 'object' ? raw.sync : {};
  const bindings = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    try { bindings.push(normalizeBinding(row)); } catch { /* Ignore malformed legacy rows. */ }
  }
  return { version: 1, bindings, sync };
}

export async function saveBindings(repoRoot, data) {
  const bindings = [];
  for (const row of data?.bindings ?? []) {
    const binding = normalizeBinding(row);
    const index = bindings.findIndex((item) => item.repoId === binding.repoId);
    if (index < 0) bindings.push(binding);
    else bindings[index] = binding;
  }
  const body = { version: 1, bindings, sync: data?.sync && typeof data.sync === 'object' ? data.sync : {} };
  await writeAtomic(bindingsPath(repoRoot), body);
  return body;
}

export async function loadSyncState(repoRoot, key) {
  const state = (await loadBindings(repoRoot)).sync[String(key)];
  return { didFullList: state?.didFullList === true, since: typeof state?.since === 'string' ? state.since : null };
}

export async function saveSyncState(repoRoot, key, state) {
  const id = String(key);
  const next = { didFullList: state?.didFullList === true, since: typeof state?.since === 'string' ? state.since : null };
  const data = await loadBindings(repoRoot);
  const previous = data.sync[id];
  if (previous?.didFullList === next.didFullList && (previous?.since ?? null) === next.since) return next;
  data.sync[id] = next;
  await saveBindings(repoRoot, data);
  return next;
}

export async function bindRepository(repoRoot, raw) {
  const binding = normalizeBinding(raw);
  const data = await loadBindings(repoRoot);
  const index = data.bindings.findIndex((item) => item.repoId === binding.repoId || item.fullName.toLowerCase() === binding.fullName.toLowerCase());
  if (index < 0) data.bindings.push(binding);
  else data.bindings[index] = binding;
  await saveBindings(repoRoot, data);
  return binding;
}

export async function findRepositoryBinding(repoRoot, fullName) {
  const expected = String(fullName ?? '').trim().toLowerCase();
  const data = await loadBindings(repoRoot);
  return data.bindings.find((item) => item.fullName.toLowerCase() === expected) ?? null;
}

function remoteNumber(remote) {
  const number = String(remote?.githubNumber ?? remote?.number ?? '').trim();
  return /^\d+$/.test(number) ? number : '';
}

function remoteLabels(remote) {
  if (!Array.isArray(remote?.labels)) return [];
  return remote.labels.map((label) => String(typeof label === 'string' ? label : label?.name ?? '').trim()).filter(Boolean);
}

function remoteState(remote) {
  return {
    state: String(remote?.state ?? 'open').toLowerCase(),
    stateReason: remote?.state_reason == null ? null : String(remote.state_reason),
    updatedAt: remote?.updated_at == null ? null : String(remote.updated_at),
  };
}

function remoteSnapshot(remote) {
  return { title: String(remote?.title ?? ''), body: String(remote?.body ?? ''), labels: remoteLabels(remote) };
}

function sameRemote(issue, binding, number) {
  if (Number(issue?.repoId) === binding.repoId && String(issue?.githubNumber ?? '') === number) return true;
  // Migrate legacy GitHub rows whose local id was the issue number and repoId was absent.
  if (issue?.repoId != null || issue?.source !== 'github') return false;
  const legacyRepo = String(issue?.repo ?? '').trim().toLowerCase();
  return String(issue?.githubNumber ?? issue?.id ?? '') === number
    && (!legacyRepo || legacyRepo === binding.fullName.toLowerCase());
}

function sameTombstone(tombstone, binding, number, remoteIssueId) {
  if (!tombstone || typeof tombstone !== 'object') return false;
  const node = String(tombstone.remoteIssueId ?? '');
  if (node && remoteIssueId && node === remoteIssueId) return true;
  return Number(tombstone.repoId) === binding.repoId && String(tombstone.githubNumber ?? '') === number;
}

function tombstoneId(tombstone) {
  return String(typeof tombstone === 'object' ? tombstone?.id ?? '' : tombstone ?? '');
}

export function mintLocalId(data) {
  const used = new Set(data.issues.map((issue) => String(issue?.id ?? '')));
  for (const tombstone of data.tombstones) used.add(tombstoneId(tombstone));
  // seq 是唯一计数器，但老台账没有从 0 起维护（本仓 seq=1 而 id 已到 67）——
  // 起算点必须取 seq 与现存最大数字 id 的较大者，否则会发一个比现存单还小的号。
  const highest = [...used].reduce((max, id) => Math.max(max, parseInt(String(id).replace(/^#/, ''), 10) || 0), 0);
  let seq = Math.max(Number(data.seq) || 0, highest);
  do { seq += 1; } while (used.has(String(seq)));
  data.seq = seq;
  return String(seq);
}

function importedRow(binding, remote, id, now) {
  const number = remoteNumber(remote);
  const snapshot = remoteSnapshot(remote);
  return {
    id,
    repoId: binding.repoId,
    repo: binding.fullName,
    githubNumber: number,
    remoteIssueId: String(remote?.node_id ?? ''),
    source: 'github',
    title: snapshot.title,
    body: snapshot.body,
    folders: Array.isArray(remote?.folders) ? [...remote.folders] : [],
    tags: [...snapshot.labels],
    executionTags: [],
    remoteSnapshot: snapshot,
    remoteState: remoteState(remote),
    remoteStatus: 'remote-ok',
    remoteMissingStrikes: 0,
    status: 'READY',
    executionStatus: 'READY',
    attempt: 1,
    publish: { token: '', state: 'idle' },
    remoteMerged: false,
    localLanded: false,
    createdAt: now,
    updatedAt: now,
  };
}

/** Bind an existing local row to an already known remote snapshot; execution fields are untouched. */
export async function bindRemoteIssue(repoRoot, id, rawBinding, remote) {
  return bindLocked(repoRoot, async () => {
    const binding = normalizeBinding(rawBinding);
    const key = String(id ?? '').replace(/^#/, '');
    const number = remoteNumber(remote);
    const remoteIssueId = String(remote?.node_id ?? '').trim();
    if (!number) return { ok: false, code: 'BAD_REMOTE_NUMBER', reason: 'GitHub issue 缺少有效 number。' };
    if (!remoteIssueId) return { ok: false, code: 'BAD_REMOTE_ID', reason: 'GitHub issue 缺少 node_id，拒绝绑定。' };
    if (remote?.pull_request) return { ok: false, code: 'NOT_AN_ISSUE', reason: '该 number 是 Pull Request，不能作为 issue 绑定。' };
    // #160：校验全部挪进 mutateLedger 的锁内快照上做 —— 「锁外读快照再校验」等于把 TOCTOU 留在校验环节。
    const snapshot = remoteSnapshot(remote);
    const now = new Date().toISOString();
    return mutateLedger(repoRoot, (data) => {
      const index = data.issues.findIndex((issue) => String(issue?.id) === key);
      if (index < 0) return { ok: false, code: 'NOT_FOUND', reason: `找不到本地 issue #${key}。` };
      const previous = data.issues[index];
      if (previous.remoteIssueId && String(previous.remoteIssueId) !== remoteIssueId) {
        return { ok: false, code: 'REMOTE_ID_CONFLICT', reason: `本地 issue #${key} 已绑定另一个 node_id。` };
      }
      const conflict = data.issues.find((issue) => String(issue?.id) !== key && (
        sameRemote(issue, binding, number)
        || (remoteIssueId && String(issue?.remoteIssueId ?? '') === remoteIssueId)
      ));
      if (conflict) return { ok: false, code: 'REMOTE_KEY_CONFLICT', reason: `远程唯一键已被本地 issue #${conflict.id} 占用。` };
      if (data.tombstones.some((row) => sameTombstone(row, binding, number, remoteIssueId))) {
        return { ok: false, code: 'REMOTE_TOMBSTONED', reason: '该远程身份已 tombstone，拒绝复活。' };
      }
      const result = applyIssuePatch(data, {
        id: key,
        repoId: binding.repoId,
        repo: binding.fullName,
        githubNumber: number,
        remoteIssueId,
        source: 'github',
        title: snapshot.title,
        body: snapshot.body,
        tags: [...snapshot.labels],
        remoteSnapshot: snapshot,
        remoteState: remoteState(remote),
        remoteStatus: 'remote-ok',
        remoteMissingStrikes: 0,
        remoteId: remote?.id,
        remoteUrl: remote?.html_url ?? remote?.url ?? '',
        publish: { ...(previous.publish ?? {}), state: 'done', remoteNumber: number },
        // #191：远端重放的例外钉在这两条来源上 —— 另一台机器写下的 childId 本机未必有登记，
        // 跳过解析守卫并记 `childIdUnverified`（其余写口拿不到这个 opts）。
      }, { replayOrigin: 'remote' });
      if (result.ok === false) return result;
      return { ok: true, issue: result.issue };
    }, { ids: [key] });
  });
}

/** Explicit linkRemote(work,id,githubNumber); remote content is authoritative after binding. */
export async function linkRemote(work, id, githubNumber, opts = {}) {
  const issue = (await loadIssues(work)).issues.find((row) => String(row?.id) === String(id ?? '').replace(/^#/, ''));
  if (!issue) return { ok: false, code: 'NOT_FOUND', reason: `找不到本地 issue #${id}。` };
  const fullName = String(opts.repo ?? issue.repo ?? '').trim();
  if (!fullName) return { ok: false, code: 'NO_REPO', reason: 'linkRemote 需要 GitHub repo（OWNER/REPO）。' };
  let binding = await findRepositoryBinding(work, fullName);
  if (!binding) {
    const result = await fetchRepository(fullName, opts.fetchImpl, { token: opts.token });
    if (!result.ok) return result;
    binding = await bindRepository(work, result.repository);
  }
  const result = await fetchIssueByNumber(fullName, githubNumber, opts.fetchImpl, { token: opts.token });
  if (!result.ok) return result;
  return bindRemoteIssue(work, id, binding, result.issue);
}

/**
 * Import by (repoId, githubNumber). Existing rows keep their local id and execution fields.
 * GitHub is authoritative for linked issue title/body/tags.
 * Tombstoned remote identities are never resurrected.
 */
export async function importRemoteIssues(repoRoot, rawBinding, remotes) {
  const binding = normalizeBinding(rawBinding);
  // #160：全流程（墓碑判定/幂等更新/新号铸造）都在 mutateLedger 锁内最新快照上做，
  // 校验不再发生在外层读到的旧快照上；fn 的返回值原样透出。
  return mutateLedger(repoRoot, (data) => {
    const results = [];
    const seen = new Set();
    for (const remote of Array.isArray(remotes) ? remotes : []) {
      const number = remoteNumber(remote);
      if (!number || remote?.pull_request) continue;
      const remoteIssueId = String(remote?.node_id ?? '');
      const unique = `${binding.repoId}:${number}`;
      if (seen.has(unique)) continue;
      seen.add(unique);
      if (data.tombstones.some((row) => sameTombstone(row, binding, number, remoteIssueId))) {
        results.push({ githubNumber: number, status: 'tombstoned' });
        continue;
      }
      const now = new Date().toISOString();
      if (data.issues.some((issue) => sameRemote(issue, binding, number))) {
        const previous = data.issues.find((issue) => sameRemote(issue, binding, number));
        const snapshot = remoteSnapshot(remote);
        const result = applyIssuePatch(data, {
          id: String(previous.id),
          repoId: binding.repoId,
          repo: binding.fullName,
          githubNumber: number,
          remoteIssueId: remoteIssueId || String(previous.remoteIssueId ?? ''),
          source: 'github',
          title: snapshot.title,
          body: snapshot.body,
          tags: [...snapshot.labels],
          remoteSnapshot: snapshot,
          remoteState: remoteState(remote),
          remoteStatus: 'remote-ok',
          remoteMissingStrikes: 0,
          // #191：同上 —— 这条重放路径（bindRemoteIssue / importRemoteIssues）是「远端写的 childId
          // 本机没登记」的唯一合法例外，例外只由这两处传入。
        }, { replayOrigin: 'remote' });
        if (result.ok === false) throw new Error(`importRemoteIssues：#${previous.id} 更新被守卫拒绝（${result.code}）`);
        results.push({ id: String(previous.id), githubNumber: number, status: 'updated' });
      } else {
        const row = importedRow(binding, remote, mintLocalId(data), now);
        data.issues.push(row);
        results.push({ id: row.id, githubNumber: number, status: 'imported' });
      }
    }
    return { issues: data.issues, seq: data.seq, tombstones: data.tombstones, results };
  });
}

/** Delete a local row while retaining its identity so imports cannot resurrect it. */
export async function tombstoneIssue(repoRoot, id) {
  // #160：查删与墓碑登记都在锁内最新快照上做，写走 mutateLedger（revision+1）。
  return mutateLedger(repoRoot, (data) => {
    const key = String(id ?? '');
    const index = data.issues.findIndex((issue) => String(issue?.id) === key);
    if (index < 0) return { ok: true, alreadyGone: true, seq: data.seq };
    const [issue] = data.issues.splice(index, 1);
    data.tombstones.push({
      id: key,
      repoId: issue.repoId,
      githubNumber: issue.githubNumber,
      remoteIssueId: issue.remoteIssueId,
      deletedAt: new Date().toISOString(),
    });
    return { ok: true, tombstone: data.tombstones.at(-1), seq: data.seq };
  }, { ids: [String(id ?? '')] });
}

async function demo() {
  const assert = (condition, message) => { if (!condition) throw new Error(`FAIL: ${message}`); };
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'remote-store-'));
  const binding = { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' };
  const remote = (number, extra = {}) => ({
    number, node_id: `I_${number}`, state: 'open', state_reason: null,
    title: `issue ${number}`, body: 'body', labels: [{ name: 'bug' }], updated_at: '2026-01-01T00:00:00Z', ...extra,
  });
  try {
    assert((await bindRepository(root, binding)).repoId === 101, 'binding persisted');
    assert((await findRepositoryBinding(root, 'ACME/APP')).defaultBranch === 'main', 'binding lookup');
    const first = await importRemoteIssues(root, binding, [remote(12)]);
    const original = first.issues[0];
    assert(original.id === '1' && first.seq === 1, 'seq mints local id');
    assert(original.remoteIssueId === 'I_12' && original.publish.state === 'idle', 'mapping and publish fields');
    const updated = await importRemoteIssues(root, binding, [remote(12, { title: 'updated', labels: ['remote'] })]);
    assert(updated.issues.length === 1 && updated.issues[0].id === original.id && updated.seq === 1, 'existing key updates without new id');
    assert(updated.issues[0].tags[0] === 'remote', 'labels flow to remote tags');
    const other = await importRemoteIssues(root, { ...binding, repoId: 202, fullName: 'acme/other' }, [remote(12)]);
    assert(other.issues.length === 2 && other.seq === 2, 'same number in another repository is distinct');
    const third = await importRemoteIssues(root, binding, [remote(13)]);
    assert(third.seq === 3, 'third id allocated');
    await tombstoneIssue(root, '3');
    const fourth = await importRemoteIssues(root, binding, [remote(14), remote(13)]);
    assert(fourth.seq === 4 && fourth.issues.some((issue) => issue.id === '4'), 'seq never reuses deleted id');
    assert(fourth.results.find((row) => row.githubNumber === '13').status === 'tombstoned', 'tombstone prevents resurrection');
    assert(!fourth.issues.some((issue) => issue.id === '3'), 'deleted row stays deleted');
    // 夹具（演示用）：#160 起整表写口已收口，夹具也走 mutateLedger —— 演示的就是生产写路径本身。
    await mutateLedger(root, (d) => {
      d.issues.push({ id: '99', source: 'github', repo: 'acme/legacy', title: 'legacy', status: 'RUNNING' });
    }, { ids: ['99'] });
    const migrated = await importRemoteIssues(root, { ...binding, repoId: 303, fullName: 'acme/legacy' }, [remote(99)]);
    const legacy = migrated.issues.find((issue) => issue.id === '99');
    assert(legacy.repoId === 303 && legacy.githubNumber === '99' && migrated.seq === 4, 'legacy row migrates without minting an id');
    assert(legacy.status === 'RUNNING', 'remote import preserves execution status');
    const stored = await loadIssues(root);
    assert(stored.seq === 4 && stored.tombstones.length === 1 && stored.queue === false, 'compatible wrapper fields survive');

    // linkRemote：fake fetch，不访问 GitHub；恢复快照但绝不改执行状态。
    await mutateLedger(root, (d) => {
      d.issues.push(
        { id: '200', repo: 'acme/app', title: 'local', body: 'local', tags: ['local'], status: 'RUNNING', executionStatus: 'active', report: 'keep', publish: { token: 't200', state: 'unknown' } },
        { id: '201', repo: 'acme/app', title: 'other', status: 'READY' },
        { id: '202', source: 'github', repo: 'acme/app', githubNumber: '31', title: 'legacy occupied', status: 'READY' },
      );
    }, { ids: ['200', '201', '202'] });
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => remote(30, { id: 1030, title: 'from github', body: 'remote body', labels: ['remote'] }) });
    const linked = await linkRemote(root, '200', 30, { fetchImpl });
    assert(linked.ok && linked.issue.remoteIssueId === 'I_30' && linked.issue.githubNumber === '30', 'linkRemote binds node_id and repo-local number');
    assert(linked.issue.title === 'from github' && linked.issue.body === 'remote body' && linked.issue.tags[0] === 'remote', 'linkRemote restores remote title/body/tags');
    assert(linked.issue.status === 'RUNNING' && linked.issue.executionStatus === 'active' && linked.issue.report === 'keep', 'linkRemote preserves execution fields');
    const duplicate = await linkRemote(root, '201', 30, { fetchImpl });
    assert(!duplicate.ok && duplicate.code === 'REMOTE_KEY_CONFLICT', 'occupied (repoId,githubNumber) is rejected');
    const legacyFetch = async () => ({ ok: true, status: 200, json: async () => remote(31) });
    const legacyConflict = await linkRemote(root, '201', 31, { fetchImpl: legacyFetch });
    assert(!legacyConflict.ok && legacyConflict.code === 'REMOTE_KEY_CONFLICT', 'legacy repo/githubNumber row occupies the remote key');
    const missingNode = await bindRemoteIssue(root, '201', binding, { number: 32, title: 'bad' });
    assert(!missingNode.ok && missingNode.code === 'BAD_REMOTE_ID', 'missing node_id rejected');
    console.log('remote-store: demo OK');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && normalize(process.argv[1]).endsWith('remote-store.js')) {
  demo().catch((error) => { console.error(error); process.exitCode = 1; });
}
