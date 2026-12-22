/**
 * concerto / concerto-external-edit-ingress —— 私有可见层外部编辑入索引（设计稿 §5 / §8 S2）。
 *
 * 入口两类（同一状态机）：
 *   - ingestExternalFile(root, filePath)    watcher 事件触发的单文件稳定读提交；
 *   - reconcilePrivateEntries(root)        周期对账兜底（漏事件、重启、半文件恢复）。
 *
 * 原则：
 *   - 稳定读（前后 stat 一致 + 字节数稳定）且完整 UTF-8、完整 frontmatter、parse/validate 成功才入索引；
 *   - 半文件/坏文件/改名文件保留上一版有效条目，返回结构化原因与退避，零副作用；
 *   - 锁与 MdStorePort 共用（private-store.lock），读-解析-侧车-索引都在锁内；
 *   - 水位/条目数/目录摘要指纹持久化侧车 reconcile.json，索引与目录不符时按现场重建；
 *   - 事件按文件 hash/事件幂等（内容语义不变不写侧车）。
 */
import { readFileSync, readdirSync, statSync, watch, existsSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileDigest, parseEntry, validateEntry } from './concerto-entry-codec.js';
import { readEntrySidecar, sidecarRoot } from './concerto-knowledge-sidecar.js';
import {
  applyExternalTextUnlocked,
  deleteEntryUnlockedForReconcile,
  privateVisibleRoot,
  readPrivateIndex,
  rebuildIndexFromSidecars,
  writeReconcileStateUnlocked,
  withPrivateStoreLock,
} from './concerto-md-store-port.js';
import { privateRootOf } from './concerto-private-root.js';

const PRIVATE_MD_RE = /\.md$/i;
const MAX_WATCH_BACKOFF_MS = 30_000;

function isUtf8(buf) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    decoder.decode(buf);
    return true;
  } catch {
    return false;
  }
}

function backoffFor(attempt) {
  const n = Math.max(1, Number(attempt) || 1);
  return Math.min(1000 * 2 ** (n - 1), MAX_WATCH_BACKOFF_MS);
}

function stableRead(filePath) {
  let first;
  try {
    first = statSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unstable', reason: String(error?.code ?? error) };
  }
  let buf;
  try {
    buf = readFileSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unstable', reason: String(error?.code ?? error) };
  }
  let second;
  try {
    second = statSync(filePath);
  } catch {
    return { status: 'unstable', reason: 'STAT_DISAPPEARED' };
  }
  if (first.mtimeMs !== second.mtimeMs || first.size !== second.size || buf.length !== second.size) {
    return { status: 'unstable', reason: 'FILE_CHANGED_DURING_READ' };
  }
  return { status: 'stable', buf, size: second.size, mtimeMs: second.mtimeMs };
}

function resolveBase(root, opts = {}) {
  if (opts.mainRoot !== undefined && opts.mainRoot !== null && String(opts.mainRoot).trim()) return resolve(String(opts.mainRoot));
  if (typeof root !== 'string' || !root.trim()) return null;
  return privateRootOf(root);
}

function parseErrorKind(errors) {
  const first = Array.isArray(errors) ? errors[0] : null;
  const code = first?.code ?? '';
  if (
    code === 'FRONTMATTER_MISSING'
    || code === 'FRONTMATTER_UNCLOSED'
    || code === 'YAML_PARSE_ERROR'
    || code === 'FRONTMATTER_NOT_MAP'
    || code === 'FRONTMATTER_TOO_LARGE'
    || code === 'ENTRY_TOO_LARGE'
    || code === 'ENTRY_TOO_MANY_LINES'
    || code === 'YAML_TOO_DEEP'
    || code === 'ENTRY_NOT_OBJECT'
    || code === 'INVALID_INPUT'
  ) {
    return 'incomplete';
  }
  if (code === 'INVALID_ID' || code === 'ID_FILENAME_MISMATCH') return 'invalid';
  return 'invalid';
}

/**
 * 单文件稳定读 → 锁内提交索引。零副作用失败：
 *   - status:'skipped'|'deleted'|'unstable'|'invalid'|'incomplete' 均不改侧车与索引；
 *   - 返回 { ok, status, code, retryable, backoffMs, errors, ... }。
 */
export async function ingestExternalFile(root, filePath, { now = new Date().toISOString(), mainRoot, attempt = 1 } = {}) {
  const base = resolveBase(root, { mainRoot });
  if (!base) return { ok: false, status: 'invalid', code: 'PRIVATE_ROOT_INVALID', retryable: false };
  const visibleRoot = privateVisibleRoot(base, { mainRoot: base });
  const target = isAbsolute(filePath) ? resolve(filePath) : resolve(visibleRoot, filePath);
  const rel = relative(visibleRoot, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
    return { ok: false, status: 'invalid', code: 'OUTSIDE_PRIVATE_VISIBLE', retryable: false, filePath };
  }
  if (rel.includes(sep)) {
    // 私有可见层是扁平结构：只接顶层 `<id>.md`。
    return { ok: false, status: 'invalid', code: 'PRIVATE_VISIBLE_FLAT_ONLY', retryable: false, filePath };
  }
  if (!PRIVATE_MD_RE.test(basename(target))) {
    return { ok: false, status: 'invalid', code: 'NOT_MD', retryable: false, filePath };
  }

  const read = stableRead(target);
  if (read.status === 'missing') {
    return { ok: false, status: 'skipped', code: 'FILE_MISSING', retryable: false, filePath: basename(target) };
  }
  if (read.status === 'unstable') {
    return {
      ok: false,
      status: 'incomplete',
      code: 'UNSTABLE_READ',
      reason: read.reason,
      retryable: true,
      backoffMs: backoffFor(attempt),
      filePath: basename(target),
    };
  }
  if (!isUtf8(read.buf)) {
    return {
      ok: false,
      status: 'incomplete',
      code: 'INVALID_UTF8',
      retryable: true,
      backoffMs: backoffFor(attempt),
      filePath: basename(target),
    };
  }
  const text = read.buf.toString('utf8');
  const filename = basename(target);
  const parsed = parseEntry(text, { filename });
  let parseFailure = null;
  if (!parsed.ok) {
    parseFailure = parsed.errors;
  } else {
    const errors = validateEntry(parsed.entry);
    if (errors.length) parseFailure = errors;
  }
  if (parseFailure) {
    const kind = parseErrorKind(parseFailure);
    return {
      ok: false,
      status: kind,
      code: kind === 'incomplete' ? 'INCOMPLETE' : (parseFailure[0]?.code ?? 'INVALID_ENTRY'),
      parseError: parseFailure[0]?.code ?? null,
      errors: parseFailure,
      retryable: kind === 'incomplete',
      backoffMs: kind === 'incomplete' ? backoffFor(attempt) : 0,
      filePath: filename,
    };
  }

  const result = await withPrivateStoreLock(
    base,
    () => applyExternalTextUnlocked(base, { filename, text, now, mainRoot: base }),
    { mainRoot: base },
  );
  if (!result.ok) {
    return {
      ok: false,
      status: result.status ?? 'invalid',
      code: result.code ?? 'EXTERNAL_EDIT_REJECTED',
      // 锁内失败均为确定性拒绝（冲突需显式裁决、校验失败、墓碑重放），重试不会变；
      // 可重试的只有前面 incomplete/unstable 路径。
      retryable: false,
      errors: result.errors,
      id: result.id,
      filePath: filename,
      conflict: result.conflict,
    };
  }
  return { ...result, filePath: filename, fileDigest: fileDigest(text) };
}

function readVisibleFiles(visibleRoot) {
  const files = [];
  if (!existsSync(visibleRoot)) return files;
  const entries = readdirSyncSafe(visibleRoot);
  for (const name of entries) {
    if (!PRIVATE_MD_RE.test(name)) continue;
    const full = join(visibleRoot, name);
    files.push({ name, full });
  }
  return files;
}

function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function declaredEntryIds(text, filename) {
  const ids = new Set();
  const strict = parseEntry(text, { filename });
  if (strict.ok) {
    ids.add(strict.entry.id);
    return ids;
  }
  // 改名（ID_FILENAME_MISMATCH）或带其他校验错误时，frontmatter id 仍声明该条目存活（H9）。
  const loose = parseEntry(text);
  if (loose.ok) {
    ids.add(loose.entry.id);
    return ids;
  }
  const match = /^id:[ \t]*['"]?([a-z0-9][a-z0-9._-]{1,63})['"]?[ \t]*$/mi.exec(text);
  if (match && !match[1].includes('..')) ids.add(match[1]);
  return ids;
}

/**
 * 周期对账兜底：扫描目录与索引/侧车对账，重建索引（可丢弃缓存）、清理消失条目（墓碑）、
 * 提交新文件/变更文件，并持久化水位（条目数 + 文件名→摘要指纹 + 对账时间）。
 */
export async function reconcilePrivateEntries(root, { now = new Date().toISOString(), mainRoot } = {}) {
  const base = resolveBase(root, { mainRoot });
  if (!base) return { ok: false, status: 'invalid', code: 'PRIVATE_ROOT_INVALID' };
  return withPrivateStoreLock(base, async () => {
    const visibleRoot = privateVisibleRoot(base, { mainRoot: base });
    const files = readVisibleFiles(visibleRoot);
    const results = [];
    const presentIds = new Set();
    const digests = {};
    const indexBefore = readPrivateIndex(base, { mainRoot: base });

    for (const { name, full } of files) {
      let buf;
      try {
        buf = readFileSync(full);
      } catch {
        results.push({ filePath: name, status: 'skipped', reason: 'READ_FAILED' });
        continue;
      }
      digests[name] = fileDigest(buf);
      const text = isUtf8(buf) ? buf.toString('utf8') : '';
      for (const id of declaredEntryIds(text, name)) presentIds.add(id);
      // 即使解析失败，同名索引条目仍视为「实体还在」（改名/损坏都不删旧条目，只保留上一版）
      if (indexBefore.entries?.[name.replace(/\.md$/i, '')]) presentIds.add(name.replace(/\.md$/i, ''));
      const outcome = await reconcileOne(base, name, buf, now);
      results.push({ filePath: name, ...outcome });
    }

    const sidecarIds = readdirSyncSafe(join(sidecarRoot(base), 'entries'))
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -5));
    const candidateIds = new Set([...Object.keys(indexBefore.entries ?? {}), ...sidecarIds]);
    for (const id of candidateIds) {
      if (presentIds.has(id)) continue;
      const sidecar = readEntrySidecar(base, id);
      if (!sidecar || sidecar.tombstone) continue;
      const deleted = await deleteEntryUnlockedForReconcile(base, id, { now, reason: 'external-removed' });
      results.push({ filePath: `${id}.md`, ...deleted, reason: 'external-removed' });
    }

    const index = await rebuildIndexFromSidecars(base, { now, mainRoot: base });
    const state = {
      lastScanAt: now,
      entryCount: index.count,
      fingerprint: index.fingerprint,
      digests,
    };
    await writeReconcileStateUnlocked(base, state, { mainRoot: base });
    return { ok: true, status: 'reconciled', results, index, state };
  }, { mainRoot: base });
}

async function reconcileOne(base, name, buf, now) {
  if (!isUtf8(buf)) return { ok: false, status: 'incomplete', code: 'INVALID_UTF8', retryable: true };
  const text = buf.toString('utf8');
  const parsed = parseEntry(text, { filename: name });
  if (!parsed.ok) {
    const kind = parseErrorKind(parsed.errors);
    return {
      ok: false,
      status: kind,
      code: kind === 'incomplete' ? 'INCOMPLETE' : (parsed.errors[0]?.code ?? 'INVALID_ENTRY'),
      errors: parsed.errors,
      retryable: kind === 'incomplete',
    };
  }
  const errors = validateEntry(parsed.entry);
  if (errors.length) {
    return { ok: false, status: 'invalid', code: errors[0]?.code ?? 'INVALID_ENTRY', errors, retryable: false };
  }
  const result = await applyExternalTextUnlocked(base, { filename: name, text, now, mainRoot: base });
  return result;
}

/** 触发一次对账（供 watcher/CLI/测试调用；与 reconcilePrivateEntries 同实现）。 */
export const scanPrivateEntries = reconcilePrivateEntries;

/**
 * watcher：监听私有可见目录变化（防抖），每事件调 ingestExternalFile；
 * 可选周期性 reconcile 兜底（pollMs>0）。返回 { close(), kick() }。
 * 所有失败经 onChange 回传，不抛到 watcher 循环。
 */
export function startPrivateWatcher(root, {
  debounceMs = 150,
  pollMs = 0,
  onChange = () => {},
  mainRoot,
  now = () => new Date().toISOString(),
} = {}) {
  const base = resolveBase(root, { mainRoot });
  if (!base) throw new Error('PRIVATE_ROOT_INVALID');
  const visibleRoot = privateVisibleRoot(base, { mainRoot: base });
  let closed = false;
  let timer = null;
  const pending = new Map(); // filePath -> attempt
  const state = { lastReconcileAt: null, lastError: null };
  const report = (event) => {
    try {
      onChange({ ...event, at: now() });
    } catch { /* 回调异常不打断 watcher */ }
  };

  const runPending = async () => {
    timer = null;
    if (closed) return;
    const batch = [...pending.entries()];
    pending.clear();
    for (const [filePath, attempt] of batch) {
      try {
        const result = await ingestExternalFile(base, filePath, { now: now(), mainRoot: base, attempt });
        report({ type: 'ingest', filePath, attempt, result });
        if (result.status === 'incomplete' && result.retryable) {
          const nextAttempt = attempt + 1;
          pending.set(filePath, nextAttempt);
          if (!timer && !closed) timer = setTimeout(runPending, result.backoffMs ?? backoffFor(nextAttempt));
        }
      } catch (error) {
        state.lastError = String(error?.message ?? error);
        report({ type: 'error', filePath, attempt, error: state.lastError });
        const nextAttempt = attempt + 1;
        pending.set(filePath, nextAttempt);
        if (!timer && !closed) timer = setTimeout(runPending, backoffFor(nextAttempt));
      }
    }
  };

  const schedule = (fullPath) => {
    if (closed) return;
    pending.set(fullPath, pending.get(fullPath) ?? 1);
    if (!timer) timer = setTimeout(runPending, Math.max(0, Number(debounceMs) || 0));
  };

  let watcher = null;
  let parentWatcher = null;
  const ensureVisibleWatcher = () => {
    if (closed || watcher) return;
    if (!existsSync(visibleRoot)) {
      if (parentWatcher) return;
      try {
        parentWatcher = watch(base, { persistent: false }, () => {
          if (!closed && !watcher && existsSync(visibleRoot)) ensureVisibleWatcher();
        });
      } catch (error) {
        state.lastError = String(error?.message ?? error);
        report({ type: 'error', error: state.lastError });
      }
      return;
    }
    try {
      if (parentWatcher) {
        try { parentWatcher.close?.(); } catch { /* ignore */ }
        parentWatcher = null;
      }
      watcher = watch(visibleRoot, { persistent: false }, (_eventType, filename) => {
        if (!filename) return;
        const name = String(filename);
        if (!PRIVATE_MD_RE.test(name)) return;
        schedule(join(visibleRoot, name));
      });
      // 目录刚建立时文件可能先于 watcher 挂载落盘：补扫现有文件。
      for (const { full } of readVisibleFiles(visibleRoot)) schedule(full);
    } catch (error) {
      state.lastError = String(error?.message ?? error);
      report({ type: 'error', error: state.lastError });
    }
  };
  ensureVisibleWatcher();

  let pollTimer = null;
  const pollInterval = Number(pollMs) || 0;
  if (pollInterval > 0) {
    pollTimer = setInterval(async () => {
      if (closed) return;
      try {
        const result = await reconcilePrivateEntries(base, { now: now(), mainRoot: base });
        state.lastReconcileAt = now();
        report({ type: 'reconcile', result });
      } catch (error) {
        state.lastError = String(error?.message ?? error);
        report({ type: 'error', error: state.lastError });
      }
    }, pollInterval);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  return {
    visibleRoot,
    state,
    kick(filePath) {
      if (filePath) schedule(filePath);
      else if (!timer) timer = setTimeout(runPending, 0);
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      try { watcher?.close?.(); } catch { /* ignore */ }
      try { parentWatcher?.close?.(); } catch { /* ignore */ }
      watcher = null;
      parentWatcher = null;
      timer = null;
      pollTimer = null;
    },
  };
}
