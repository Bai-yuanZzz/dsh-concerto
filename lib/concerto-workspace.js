/**
 * concerto / concerto-workspace —— 工作区级状态目录 `.Concerto/` 的读写。
 *
 * 只做「索引 + 会话绑定的落盘与读取」，不含监听/派单/记忆逻辑。
 * 目录形态（见 ARCHITECTURE.md）：
 *   <工作区根>/.Concerto/index.json                     ← 总账：仓库清单 + 会话指针
 *   <工作区根>/.Concerto/sessions/<sid>/session.json    ← 单会话：绑了谁 / 状态目录 / 子会话
 *   <工作区根>/.Concerto/memory/workspace.md            ← 工作区记忆（由 concerto-memory 写）
 *   <工作区根>/.Concerto/sessions/<sid>/{memory.md,agents/,regions/}
 *
 * 两条铁律：①只放索引+记忆，不重复仓库工作状态（issues/regions 也在这里）
 *          ②除 memory/workspace.md 外所有记忆按会话隔离。
 *
 * 兼容：`.Concerto` 是新增的；老工作区没有它时，loadIndex 返回空壳，调用方按需创建。
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 exports.default）。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { writeFileAtomicAsync } from './fs-lock.js';
import { canonicalKey, underCanonical } from './path-canonical.js';

export const CONCERTO_DIR = '.Concerto';
export const INDEX_FILE = 'index.json';
export const SESSIONS_DIR = 'sessions';
export const DIRECTORS_DIR = 'directors';
export const MEMORY_DIR = 'memory';
export const WORKSPACE_MEMORY_FILE = 'workspace.md';
export const REPOS_DIR = 'repos';
const INDEX_SCHEMA = 1;

/** .Concerto 根目录 */
export function rootDir(workspaceRoot) {
  return join(workspaceRoot, CONCERTO_DIR);
}

/**
 * 向上找工作区根（#329）：`.Concerto` 所在目录或 `.git`（文件/目录）所在仓根，遇到即停，
 * 不越过仓根去捡仓外 `.Concerto`；到盘根仍无边界返回 null。盘根自身的 `.Concerto` 不算边界；
 * 盘根的 `.git` 只认真实仓（文件或非空目录，读失败按非边界处理），空的遗留 `.git` 目录不算。
 *
 * #408：临时沙箱（`tempRoot`，缺省 `os.tmpdir()`，与 #388 同一口径）也是边界 —— 输入落在沙箱内时
 * 上溯不得越过沙箱。Windows 的 TEMP 挂在用户目录里（`C:\Users\<u>\AppData\Local\Temp`），
 * 于是任意 `mkdtemp` 的祖先链上都挂着真实用户库 `C:\Users\<u>\.Concerto`：不截断的话，
 * 一个临时目录的「工作区根」会变成整个用户库 —— 信件落进真实信箱，合并锁键也变成用户库
 * （同一个仓根走 .Concerto/worktrees/<id> 剪回的是临时目录，于是同一份副本被两条路并发动）。
 *
 * `rootDir`/`tempRoot`/`statSync`/`readdirSync` 仅供测试注入模拟盘根/沙箱与故障，生产不传。
 */
export function findWorkspaceRoot(p, {
  rootDir: fakeDiskRoot,
  tempRoot: fakeTempRoot,
  statSync: stat = statSync,
  readdirSync: readdir = readdirSync,
} = {}) {
  let cur;
  try { cur = resolve(p); } catch { return null; }
  const stop = fakeDiskRoot ? resolve(fakeDiskRoot).toLowerCase() : null;
  const sandbox = canonicalKey(fakeTempRoot ?? tmpdir());
  const inSandbox = Boolean(sandbox) && underCanonical(p, sandbox);
  for (;;) {
    const isDiskRoot = dirname(cur) === cur || (stop !== null && cur.toLowerCase() === stop);
    const git = join(cur, '.git');
    let isRepo = existsSync(git);
    if (isRepo && isDiskRoot) {
      // 盘根只认真实仓（文件或非空目录）；权限/竞态读失败按非边界处理，不能让 lettersRoot 抛。
      try {
        isRepo = stat(git).isFile() || readdir(git).length > 0;
      } catch {
        isRepo = false;
      }
    }
    if (isRepo) return cur;
    if (!isDiskRoot && existsSync(join(cur, CONCERTO_DIR))) return cur;
    // 沙箱边界：沙箱内的真仓/真 `.Concerto`（上面两条）照旧认；走到沙箱根还没有边界就停。
    if (inSandbox && canonicalKey(cur) === sandbox) return null;
    if (isDiskRoot) return null;
    cur = dirname(cur);
  }
}

export function indexPath(workspaceRoot) {
  return join(rootDir(workspaceRoot), INDEX_FILE);
}
export function sessionsRoot(workspaceRoot) {
  return join(rootDir(workspaceRoot), SESSIONS_DIR);
}
export function sessionDir(workspaceRoot, sessionId) {
  const p = join(sessionsRoot(workspaceRoot), sanitizeId(sessionId));
  // 越界断言：解析后的路径必须仍在 sessions/ 下（防 sanitize 之外的绕过）。
  const rp = resolve(p);
  const rr = resolve(sessionsRoot(workspaceRoot));
  if (!(rp === rr || rp.startsWith(rr + sep))) throw new Error(`sessionDir 越界：${sessionId}`);
  return p;
}
export function sessionJsonPath(workspaceRoot, sessionId) {
  return join(sessionDir(workspaceRoot, sessionId), 'session.json');
}

/** 主管记忆根目录 `.Concerto/directors/`（与 sessions/ 分开：前者放记忆，后者放会话绑定）。 */
export function directorsRoot(workspaceRoot) {
  return join(rootDir(workspaceRoot), DIRECTORS_DIR);
}
export function directorDir(workspaceRoot, directorKey) {
  const p = join(directorsRoot(workspaceRoot), sanitizeId(directorKey));
  const rp = resolve(p);
  const rr = resolve(directorsRoot(workspaceRoot));
  if (!(rp === rr || rp.startsWith(rr + sep))) throw new Error(`directorDir 越界：${directorKey}`);
  return p;
}
/**
 * 记忆目录（`memory.md` / `agents/` / `regions/` 都放这里），按**主管身份**而非会话 id。
 * 首次访问即建目录：调用方（appendMemory / 索引）直接往里写，不自己 mkdir。
 */
export function memoryDirOf(workspaceRoot, directorKey) {
  const dir = directorDir(workspaceRoot, directorKey);
  mkdirSync(dir, { recursive: true });
  return dir;
}
export function workspaceMemoryPath(workspaceRoot) {
  return join(rootDir(workspaceRoot), MEMORY_DIR, WORKSPACE_MEMORY_FILE);
}
/** 插件代 clone 的根目录 `<ws>/.Concerto/repos/`。仅 demo 自测用，生产未引用。 */
export function reposRoot(workspaceRoot) {
  return join(rootDir(workspaceRoot), REPOS_DIR);
}

/** slug 化一个 id（防路径穿越）：只留字母数字 . _ - */
export function sanitizeId(id) {
  const slug = String(id ?? '').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
  if (/^\.+$/.test(slug)) return 'default'; // 纯点（../.. 等）穿越防护
  return slug || 'default';
}

/**
 * 从 Agent 取稳定的会话 id。跟 session-roles.js 的来源保持一致，避免两套 id。
 * @param {object} agent
 * @returns {string}
 */
export function sessionIdOf(agent) {
  const id = agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id;
  return String(id ?? '').trim();
}

function emptyIndex(workspaceRoot) {
  return { version: INDEX_SCHEMA, workspace: String(workspaceRoot ?? ''), updatedAt: '', repos: {}, sessions: {} };
}

async function writeAtomic(file, text) {
  // #203：临时文件、rename 与共享冲突重试都在原语里（Win32 上目标被别的句柄开着时 rename 报 EPERM）。
  await writeFileAtomicAsync(file, text);
}

async function readJson(file, fallback) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return fallback;
  }
  try {
    const v = JSON.parse(text.replace(/^\uFEFF/, ""));
    return v && typeof v === 'object' ? v : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 读 index.json。缺文件/坏文件 → 返回带默认骨架的空索引（版本、空 repos/sessions）。
 * @param {string} workspaceRoot
 * @returns {Promise<{version:number,workspace:string,updatedAt:string,repos:object,sessions:object}>}
 */
export async function loadIndex(workspaceRoot) {
  const base = emptyIndex(workspaceRoot);
  const data = await readJson(indexPath(workspaceRoot), base);
  return {
    version: Number(data.version) || INDEX_SCHEMA,
    workspace: String(data.workspace ?? workspaceRoot ?? ''),
    updatedAt: String(data.updatedAt ?? ''),
    repos: data.repos && typeof data.repos === 'object' ? data.repos : {},
    sessions: data.sessions && typeof data.sessions === 'object' ? data.sessions : {},
  };
}

// 进程内串行队列：并发 saveIndex 的读-改-写会互相覆盖，同 workspaceRoot 排队执行。
// ponytail: 只做进程内互斥；跨进程并发靠 writeAtomic 原子性兜底（最后写者赢）。
const SAVE_QUEUES = new Map();
function withSaveLock(workspaceRoot, fn) {
  const key = String(workspaceRoot);
  const prev = SAVE_QUEUES.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  SAVE_QUEUES.set(key, next.catch(() => {}));
  return next;
}

/** 深合并写 index（只覆盖给定键，其余保留） */
export function saveIndex(workspaceRoot, patch = {}) {
  return withSaveLock(workspaceRoot, async () => {
    const cur = await loadIndex(workspaceRoot);
    const next = {
      ...cur,
      ...patch,
      repos: { ...cur.repos, ...(patch.repos ?? {}) },
      sessions: { ...cur.sessions, ...(patch.sessions ?? {}) },
      updatedAt: new Date().toISOString(),
    };
    await writeAtomic(indexPath(workspaceRoot), JSON.stringify(next, null, 2));
    return next;
  });
}

/**
 * 登记/更新一个仓库。slug 形如 `owner/repo`。
 * @param {string} workspaceRoot
 * @param {string} slug
 * @param {{dir:string, kind?:'local'|'cloned', remotes?:object}} info
 */
export async function upsertRepo(workspaceRoot, slug, info = {}) {
  const key = String(slug ?? '').trim();
  if (!key) throw new Error('upsertRepo 需要 slug（owner/repo）');
  const prev = (await loadIndex(workspaceRoot)).repos[key] ?? {};
  // 单键 patch：saveIndex 的 repos 合并是 key 级的，别的键不会被这份读快照覆盖回去。
  return saveIndex(workspaceRoot, { repos: { [key]: {
    ...prev,
    dir: info.dir ?? prev.dir ?? '',
    kind: info.kind ?? prev.kind ?? 'local',
    remotes: { ...(prev.remotes ?? {}), ...(info.remotes ?? {}) },
  } } });
}

/**
 * 登记/更新一个会话绑定。sessionId 由 sessionIdOf(agent) 给。
 * @param {string} workspaceRoot
 * @param {string} sessionId
 * @param {object} patch  { title?, boundRepo?, prRepo?, prHeadOwner?, stateDir?, activeRegions? }
 */
export async function upsertSession(workspaceRoot, sessionId, patch = {}) {
  const sid = sanitizeId(sessionId);
  if (!sid) throw new Error('upsertSession 需要 sessionId');
  const idx = await loadIndex(workspaceRoot);
  const prev = idx.sessions[sid] ?? {};
  const next = {
    ...prev,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  idx.sessions[sid] = next;
  // 同时写单独的 session.json（Tab/子会话可只读这一份）
  await writeAtomic(sessionJsonPath(workspaceRoot, sid), JSON.stringify({ sessionId: sid, ...next }, null, 2));
  return saveIndex(workspaceRoot, { sessions: idx.sessions });
}

/** 读单会话 session.json；没有就回退 index.sessions[sid]；都没有 → null */
export async function loadSession(workspaceRoot, sessionId) {
  const sid = sanitizeId(sessionId);
  const direct = await readJson(sessionJsonPath(workspaceRoot, sid), null);
  if (direct && typeof direct === 'object') return direct;
  const idx = await loadIndex(workspaceRoot);
  return idx.sessions[sid] ?? null;
}

/**
 * 沿 inheritFrom 指针解析出「记忆/配置真正所在的会话目录」。
 * 不复制任何文件：新会话只写一条 inheritFrom:<旧sid>，读的时候指回根会话。
 * 返回 { rootSessionId, chain, readonly, cycle }：
 *   - rootSessionId：链末端（真正存记忆的那份会话目录，写入也写这里）
 *   - chain：从当前到根的 sid 序列（含自身）
 *   - readonly：**仅看当前会话自身的 readonly**（源会话被标只读＝它不能再写；接手的新会话本身没标就是可写）
 *   - cycle：检测到环则为 true（拒绝无限递归，退回自身）
 * 语义：同一份记忆只允许一个会话写。换会话后旧会话标 readonly（它写就拒），新会话可写并写进根目录。
 */
export async function resolveMemoryRoot(workspaceRoot, sessionId) {
  const start = sanitizeId(sessionId);
  const idx = await loadIndex(workspaceRoot);
  const chain = [];
  const seen = new Set();
  let cur = start;
  const readonly = !!(idx.sessions[start]?.readonly); // 只看当前会话自身
  for (let guard = 0; guard < 64; guard += 1) {
    const row = idx.sessions[cur];
    if (!row) break;
    chain.push(cur);
    seen.add(cur);
    const next = row.inheritFrom ? sanitizeId(row.inheritFrom) : '';
    if (!next) break;
    if (seen.has(next)) return { rootSessionId: cur, chain, readonly, cycle: true };
    cur = next;
  }
  return { rootSessionId: chain.length ? chain[chain.length - 1] : start, chain, readonly, cycle: false };
}

/**
 * resolveMemoryRoot 的同步版本：给 systemPrompt.section 这类同步回调用。
 * 语义与异步版一致（readonly 只看当前会话自身）。
 */
export function resolveMemoryRootSync(workspaceRoot, sessionId) {
  const start = sanitizeId(sessionId);
  let idx;
  try { idx = JSON.parse(readFileSync(indexPath(workspaceRoot), 'utf8')); } catch { return { rootSessionId: start, chain: [start], readonly: false, cycle: false }; }
  const sessions = idx && typeof idx.sessions === 'object' && idx.sessions ? idx.sessions : {};
  const chain = [];
  const seen = new Set();
  let cur = start;
  const readonly = !!(sessions[start] && sessions[start].readonly);
  for (let guard = 0; guard < 64; guard += 1) {
    const row = sessions[cur];
    if (!row) break;
    chain.push(cur);
    seen.add(cur);
    const next = row.inheritFrom ? sanitizeId(row.inheritFrom) : '';
    if (!next) break;
    if (seen.has(next)) return { rootSessionId: cur, chain, readonly, cycle: true };
    cur = next;
  }
  return { rootSessionId: chain.length ? chain[chain.length - 1] : start, chain, readonly, cycle: false };
}

/**
 * 建「继承」关系：新会话 newSid 指向 oldSid 的记忆目录，并把 oldSid 标成只读（只读不写）。
 * 这是「快速换会话」的核心：新会话可读写，旧会话转为只读（同一份记忆不允许被多会话同时写）。
 * @returns {Promise<{ok:boolean,newSessionId:string,fromSessionId:string,error?:string}>}
 */
export async function linkInherit(workspaceRoot, newSessionId, fromSessionId, patch = {}) {
  const nid = sanitizeId(newSessionId);
  const fid = sanitizeId(fromSessionId);
  if (!nid) return { ok: false, newSessionId: '', fromSessionId: fid, error: '需要新会话 id' };
  if (!fid || fid === nid) return { ok: false, newSessionId: nid, fromSessionId: fid, error: '需要一个不同的源会话 id' };
  const idx = await loadIndex(workspaceRoot);
  if (!idx.sessions[fid]) return { ok: false, newSessionId: nid, fromSessionId: fid, error: `源会话 ${fid} 不在索引里` };
  // 源会话若本身是从别处继承来的，直接继承到它的根（避免链越拉越长）
  const root = await resolveMemoryRoot(workspaceRoot, fid);
  const targetRoot = root.rootSessionId || fid;
  // 旧会话转只读（只读不写）—— session.json 也要同步写，否则 loadSession 先读旧 json 会看不到 readonly
  idx.sessions[fid] = { ...(idx.sessions[fid] ?? {}), readonly: true, updatedAt: new Date().toISOString() };
  await writeAtomic(sessionJsonPath(workspaceRoot, fid), JSON.stringify({ sessionId: fid, ...idx.sessions[fid] }, null, 2));
  // 新会话挂指针，可读写
  const next = { ...(idx.sessions[nid] ?? {}), ...patch, inheritFrom: targetRoot, readonly: false, updatedAt: new Date().toISOString() };
  idx.sessions[nid] = next;
  await writeAtomic(sessionJsonPath(workspaceRoot, nid), JSON.stringify({ sessionId: nid, ...next }, null, 2));
  await saveIndex(workspaceRoot, { sessions: idx.sessions });
  return { ok: true, newSessionId: nid, fromSessionId: fid, rootSessionId: targetRoot };
}

/**
 * 解绑继承：新会话不再指回旧会话（旧会话恢复可写）。用于「退回独立」。
 */
export async function unlinkInherit(workspaceRoot, sessionId) {
  const sid = sanitizeId(sessionId);
  const idx = await loadIndex(workspaceRoot);
  const row = idx.sessions[sid];
  if (!row) return { ok: false, error: `会话 ${sid} 不在索引里` };
  const from = row.inheritFrom;
  delete row.inheritFrom;
  row.readonly = false;
  row.updatedAt = new Date().toISOString();
  idx.sessions[sid] = row;
  if (from && idx.sessions[from]) {
    idx.sessions[from] = { ...idx.sessions[from], readonly: false, updatedAt: new Date().toISOString() };
    await writeAtomic(sessionJsonPath(workspaceRoot, from), JSON.stringify({ sessionId: from, ...idx.sessions[from] }, null, 2));
  }
  await writeAtomic(sessionJsonPath(workspaceRoot, sid), JSON.stringify({ sessionId: sid, ...row }, null, 2));
  await saveIndex(workspaceRoot, { sessions: idx.sessions });
  return { ok: true, sessionId: sid };
}

/** 删一个会话目录（含它的会话/子Agent/region 记忆与绑定）——隔离删除，不碰别的会话 */
export async function removeSession(workspaceRoot, sessionId) {
  const sid = sanitizeId(sessionId);
  // 注意：这里**不**下沉事件热层。事件在 `memory/events/sessions/<sid>.jsonl`，不在
  // `sessions/<sid>/` 里，删会话目录动不到它；整份下沉由 `rollEvents` 在跨月时统一做。
  // （早先在这里动态 import 调 sinkSession，构成 concerto-workspace → events → concerto-workspace
  //  的运行时环：模块自身还在求值（自检 demo 就调了本函数）时该 import 永不 resolve，demo 挂死。）
  const idx = await loadIndex(workspaceRoot);
  if (idx.sessions[sid]) {
    // saveIndex 是深合并，删 key 必须整份写回，不能用 patch 合并。
    delete idx.sessions[sid];
    idx.updatedAt = new Date().toISOString();
    await writeAtomic(indexPath(workspaceRoot), JSON.stringify(idx, null, 2));
  }
  const dir = sessionDir(workspaceRoot, sid);
  const rp = resolve(dir);
  const rr = resolve(sessionsRoot(workspaceRoot));
  if (!(rp === rr || rp.startsWith(rr + sep))) throw new Error(`removeSession 路径越界：${dir}`);
  try {
    const { rm } = await import('node:fs/promises');
    await rm(dir, { recursive: true, force: true });
    // 记忆目录按主管身份存在 directors/<key>，同一个 key 一并删干净。
    await rm(directorDir(workspaceRoot, sid), { recursive: true, force: true });
  } catch { /* 目录不存在不挡 */ }
  return { ok: true, sessionId: sid };
}

/** .Concerto/.gitignore 默认内容（忽略 clone 下来的仓库与本地凭据类文件） */
const DEFAULT_GITIGNORE = ['repos/', '*.tmp', '**/github-token', ''].join('\n');

/** 确保 .Concerto 骨架存在（index.json + .gitignore），已存在则不动。幂等。 */
export async function ensureWorkspaceDir(workspaceRoot) {
  const root = rootDir(workspaceRoot);
  await mkdir(join(root, MEMORY_DIR), { recursive: true });
  await mkdir(sessionsRoot(workspaceRoot), { recursive: true });
  await mkdir(directorsRoot(workspaceRoot), { recursive: true });
  const gi = join(root, '.gitignore');
  if (!existsSync(gi)) await writeFile(gi, DEFAULT_GITIGNORE, 'utf8').catch(() => {});
  if (!existsSync(indexPath(workspaceRoot))) {
    await saveIndex(workspaceRoot, {});
  }
  return { root };
}

/** 同步判断是否已有 .Concerto（给同步场景用） */
export function hasWorkspaceDir(workspaceRoot) {
  try { return existsSync(indexPath(workspaceRoot)); } catch { return false; }
}

// ---------------------------------------------------------------------------
// 自检：用临时目录跑一遍读写/合并/隔离删除，不碰真实工作区。
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('concerto-workspace.js')) {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-workspace demo FAIL: ${msg}`); };

  const ws = await mkdtemp(join(tmpdir(), 'cs-ws-'));

  // 空工作区
  const empty = await loadIndex(ws);
  assert(empty.version === 1 && Object.keys(empty.repos).length === 0, 'empty index shape');
  assert(hasWorkspaceDir(ws) === false, 'no dir yet');

  // ensure 建骨架
  await ensureWorkspaceDir(ws);
  assert(hasWorkspaceDir(ws) === true, 'dir created');
  assert(existsSync(workspaceMemoryPath(ws)) === false, 'workspace.md not auto-created');
  assert(existsSync(join(rootDir(ws), '.gitignore')) === true, '.gitignore created');

  // 仓库登记 + 合并更新 remotes
  await upsertRepo(ws, 'someone/astrbot', { dir: 'D:/projects/my-repo', kind: 'local', remotes: { origin: 'white-gamerzzz/my-repo' } });
  await upsertRepo(ws, 'someone/astrbot', { remotes: { upstream: 'someone/astrbot' } });
  let idx = await loadIndex(ws);
  assert(idx.repos['someone/astrbot'].remotes.origin === 'white-gamerzzz/my-repo', 'remote origin kept');
  assert(idx.repos['someone/astrbot'].remotes.upstream === 'someone/astrbot', 'remote upstream merged');
  assert(idx.repos['someone/astrbot'].dir === 'D:/projects/my-repo', 'dir kept');

  // 会话绑定：写 index + session.json
  await upsertSession(ws, 'sess-abc', { boundRepo: 'someone/astrbot', prRepo: 'someone/astrbot', prHeadOwner: 'white-gamerzzz', stateDir: 'D:/projects/my-repo/.Concerto' });
  idx = await loadIndex(ws);
  assert(idx.sessions['sess-abc'].boundRepo === 'someone/astrbot', 'session in index');
  const s = await loadSession(ws, 'sess-abc');
  assert(s && s.prHeadOwner === 'white-gamerzzz', 'session.json direct read');

  // 更新会话只改给定字段，不丢别的
  await upsertSession(ws, 'sess-abc', { activeRegions: ['auth-api'] });
  const s2 = await loadSession(ws, 'sess-abc');
  assert(s2.boundRepo === 'someone/astrbot' && s2.activeRegions[0] === 'auth-api', 'session partial update merges');

  // 会话隔离：两个会话，删一个不影响另一个
  await upsertSession(ws, 'sess-xyz', { boundRepo: 'other/repo' });
  await removeSession(ws, 'sess-abc');
  idx = await loadIndex(ws);
  assert(!idx.sessions['sess-abc'], 'removed session gone from index');
  assert(idx.sessions['sess-xyz'], 'other session survives');
  assert(existsSync(sessionDir(ws, 'sess-abc')) === false, 'removed session dir gone');

  // sanitizeId 防穿越
  assert(sanitizeId('../../etc') === 'etc' || !sanitizeId('../../etc').includes('/'), 'sanitizeId blocks traversal');
  assert(sessionIdOf({ session: { header: { id: 'S1' } } }) === 'S1', 'sessionIdOf header.id');
  assert(sessionIdOf({ id: 'A1' }) === 'A1', 'sessionIdOf fallback agent.id');

  // ── inheritFrom：新会话用指针指回旧会话，不复制文件；旧会话转只读 ──
  await upsertSession(ws, 'sess-old', { boundRepo: 'a/b' });
  const link = await linkInherit(ws, 'sess-new', 'sess-old');
  assert(link.ok && link.rootSessionId === 'sess-old', 'linkInherit points to root');
  const oldS = await loadSession(ws, 'sess-old');
  const newS = await loadSession(ws, 'sess-new');
  assert(oldS.readonly === true, 'source session becomes readonly');
  assert(newS.inheritFrom === 'sess-old' && newS.readonly === false, 'new session writable + has pointer');
  let rmr = await resolveMemoryRoot(ws, 'sess-new');
  assert(rmr.rootSessionId === 'sess-old' && rmr.readonly === false && !rmr.cycle, 'resolve new → old root, writable');
  rmr = await resolveMemoryRoot(ws, 'sess-old');
  assert(rmr.rootSessionId === 'sess-old' && rmr.readonly === true, 'resolve old → itself readonly');
  // 链式：从 sess-new 再继承出 sess-new2 → 指回同一根（不拉长链）
  const link2 = await linkInherit(ws, 'sess-new2', 'sess-new');
  assert(link2.ok && link2.rootSessionId === 'sess-old', 'second inherit reuses root, not mid-link');
  const rmr2 = await resolveMemoryRoot(ws, 'sess-new2');
  assert(rmr2.rootSessionId === 'sess-old' && rmr2.chain.length === 2, 'chained resolve collapses to root (chain new2→old)');
  // 解绑：新会话恢复独立、旧会话恢复可写
  const un = await unlinkInherit(ws, 'sess-new');
  assert(un.ok, 'unlink ok');
  const oldS2 = await loadSession(ws, 'sess-old');
  const newS2 = await loadSession(ws, 'sess-new');
  assert(!newS2.inheritFrom && newS2.readonly === false, 'after unlink new session independent');
  assert(oldS2.readonly === false, 'after unlink source writable again');
  // 环检测
  await upsertSession(ws, 'loop-a', { inheritFrom: 'loop-b' });
  await upsertSession(ws, 'loop-b', { inheritFrom: 'loop-a' });
  const loopRmr = await resolveMemoryRoot(ws, 'loop-a');
  assert(loopRmr.cycle === true, 'cycle detected');
  // 源不存在
  const badLink = await linkInherit(ws, 'sess-x', 'nope');
  assert(!badLink.ok, 'linkInherit rejects missing source');

  // ── 记忆目录按主管身份：directors/<key>/，与 sessions/<sid>/ 分离 ──
  await upsertSession(ws, 'sess-legacy', {});
  const moved = memoryDirOf(ws, 'sess-legacy');
  assert(moved === directorDir(ws, 'sess-legacy'), 'memoryDirOf 指向 directors/');
  assert(memoryDirOf(ws, 'sess-legacy') === moved, '二次访问稳定在同一目录');

  console.log('concerto-workspace: demo OK');
}
