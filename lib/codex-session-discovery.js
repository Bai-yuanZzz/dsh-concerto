/**
 * concerto / codex-session-discovery —— 从落盘的 rollout 里发现 codex threadId（#387）。
 *
 * codex 每个会话落盘一份 `~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl`，
 * 首行 `session_meta` 带 `payload.id`（threadId）与 `payload.cwd`。hub 的 `session_spawn`
 * 要求 `threadId` 必填（THREAD_ID_REQUIRED），以前得人工去 app-server 现开线程；
 * 这里按工作区把落盘会话找出来，供 scripts/concerto-hub-codex-register.mjs 登记。
 *
 * 只读首行，不解析后续行、不复活/续跑会话；读不到/坏行/非 session_meta 一律跳过，
 * 不让一条坏文件拖垮整次发现。路径比较先 resolve 再按平台折大小写。
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';

const ROLLOUT_RE = /^rollout-.*\.jsonl$/;
/** 首行按块读：session_meta 里带 base_instructions 时会很长，不能假设 64KB 够。 */
const CHUNK_BYTES = 64 * 1024;
const MAX_FIRST_LINE_BYTES = 1024 * 1024;
/** sessions/<年>/<月>/<日>/rollout-*.jsonl —— 三层目录，留一拍余量。 */
const MAX_DEPTH = 4;

/** 默认 sessions 根：`$CODEX_HOME/sessions`，没有 CODEX_HOME 就是 `~/.codex/sessions`。 */
export function defaultSessionsRoot(env = process.env) {
  const home = env.CODEX_HOME ? String(env.CODEX_HOME) : join(homedir(), '.codex');
  return join(home, 'sessions');
}

/**
 * 工作区归一化：resolve（吃掉尾斜杠与 `..`）+ win32 折大小写。
 * resolve 按「目标平台」而不是宿主平台来（同 concerto-hub 的 resolveCodexCommand）：
 * platform 参数要能真的换语义，否则 win32 路径在 linux 上测不出等价性。
 */
export function normalizeWorkspace(dir, platform = process.platform) {
  const abs = (platform === 'win32' ? win32 : posix).resolve(String(dir ?? ''));
  return platform === 'win32' ? abs.toLowerCase() : abs;
}

/** 只读到第一个换行为止（最多 1MB），不把整份 rollout 读进内存。 */
function readFirstLine(file) {
  const fd = openSync(file, 'r');
  try {
    const chunks = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.allocUnsafe(CHUNK_BYTES);
      const n = readSync(fd, buf, 0, CHUNK_BYTES, total);
      if (n <= 0) break;
      total += n;
      const text = buf.subarray(0, n).toString('utf8');
      const nl = text.indexOf('\n');
      if (nl !== -1) {
        chunks.push(text.slice(0, nl));
        return chunks.join('');
      }
      chunks.push(text);
      if (total >= MAX_FIRST_LINE_BYTES) break;
    }
    return chunks.join('');
  } finally {
    closeSync(fd);
  }
}

/**
 * 解析一份 rollout 的元信息：`{ ok:true, threadId, cwd, timestamp }` 或 `{ ok:false, reason }`。
 * 坏 JSON / 非 session_meta / 缺 id 或 cwd 都算「不是可用会话」，调用方直接跳过。
 */
export function readCodexThreadMeta(file) {
  let line;
  try {
    line = readFirstLine(file);
  } catch (error) {
    return { ok: false, reason: `首行读不到：${error instanceof Error ? error.message : String(error)}` };
  }
  let meta;
  try {
    meta = JSON.parse(line);
  } catch {
    return { ok: false, reason: '首行不是 JSON' };
  }
  if (!meta || typeof meta !== 'object' || meta.type !== 'session_meta') {
    return { ok: false, reason: '首行不是 session_meta' };
  }
  const payload = meta.payload ?? {};
  if (typeof payload.id !== 'string' || !payload.id) return { ok: false, reason: 'session_meta 缺 payload.id' };
  if (typeof payload.cwd !== 'string' || !payload.cwd) return { ok: false, reason: 'session_meta 缺 payload.cwd' };
  return {
    ok: true,
    threadId: payload.id,
    cwd: payload.cwd,
    timestamp: typeof meta.timestamp === 'string' ? meta.timestamp : null,
  };
}

function collectRollouts(dir, out, depth = 0) {
  if (depth > MAX_DEPTH) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // 目录不存在/无权限：当作没有会话
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collectRollouts(path, out, depth + 1);
    else if (entry.isFile() && ROLLOUT_RE.test(entry.name)) out.push(path);
  }
}

/**
 * 按工作区发现 codex 会话，按落盘时间（mtime）新→旧返回。
 * 返回 `[{ file, threadId, cwd, mtime, timestamp }]`；`mtime` 是 ISO 字符串。
 */
export function discoverCodexThreads({
  root = defaultSessionsRoot(),
  workspace,
  limit = 20,
  platform = process.platform,
} = {}) {
  const want = normalizeWorkspace(workspace ?? '', platform);
  const files = [];
  collectRollouts(resolve(String(root)), files);
  const hits = [];
  for (const file of files) {
    const meta = readCodexThreadMeta(file);
    if (!meta.ok) continue;
    if (normalizeWorkspace(meta.cwd, platform) !== want) continue;
    let mtimeMs;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      continue; // 扫描与 stat 之间被删掉：跳过
    }
    hits.push({ file, threadId: meta.threadId, cwd: meta.cwd, mtime: new Date(mtimeMs).toISOString(), timestamp: meta.timestamp });
  }
  hits.sort((a, b) => (a.mtime === b.mtime ? 0 : a.mtime < b.mtime ? 1 : -1));
  return limit > 0 ? hits.slice(0, limit) : hits;
}

/** 取该工作区最新的一条；没有就 null（调用方自己决定怎么报）。 */
export function pickCodexThread(options = {}) {
  return discoverCodexThreads({ ...options, limit: 1 })[0] ?? null;
}

if (process.argv[1]?.endsWith('codex-session-discovery.js')) {
  // 自检：造一份夹具，不依赖真实 ~/.codex。
  const { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { sep } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'cs-codex-discovery-'));
  try {
    const day = join(dir, '2026', '12', '28');
    mkdirSync(day, { recursive: true });
    const ws = join(dir, 'workspace');
    const other = join(dir, 'other');
    const write = (name, payload, secondsAgo) => {
      const file = join(day, `rollout-2026-12-28T00-00-0${secondsAgo}-${name}.jsonl`);
      writeFileSync(file, `${JSON.stringify({ timestamp: '2026-12-28T00:00:00.000Z', type: 'session_meta', payload })}\n{"type":"message"}\n`);
      const at = (Date.now() - secondsAgo * 60_000) / 1000;
      utimesSync(file, at, at);
      return file;
    };
    write('older', { id: 'thread-older', cwd: ws }, 5);
    write('newer', { id: 'thread-newer', cwd: `${ws}${sep}` }, 1);
    write('elsewhere', { id: 'thread-other', cwd: other }, 0);
    const bad = join(day, 'rollout-2026-12-28T00-00-09-bad.jsonl');
    writeFileSync(bad, 'not json\n');

    const found = discoverCodexThreads({ root: dir, workspace: ws });
    const picked = pickCodexThread({ root: dir, workspace: ws });
    if (found.length !== 2) throw new Error(`自检失败：应命中 2 条，实际 ${found.length}`);
    if (picked?.threadId !== 'thread-newer') throw new Error(`自检失败：应挑最新，实际 ${picked?.threadId}`);
    console.log(`命中 ${found.length} 条同工作区 thread，挑中 ${picked.file}`);
    console.log(`threadId=${picked.threadId}（坏首行与非本工作区已跳过）`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
