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
import { PUBLIC_ID_RE } from './concerto-public-kb.js';

const PRIVATE_MD_RE = /\.md$/i;
const MAX_WATCH_BACKOFF_MS = 30_000;
// H1 稳定窗口：连续两次 stat 的 size/mtime 不变才认为写入已落定。
// 共用同一状态机（ingest 与 reconcile），半文件/仍在写的文件都返回 incomplete。
const STABLE_SETTLE_MS = 30;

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

function statOrError(filePath) {
  try {
    return { stat: statSync(filePath) };
  } catch (error) {
    return { error };
  }
}

function statChanged(a, b) {
  return a.mtimeMs !== b.mtimeMs || a.size !== b.size || a.ctimeMs !== b.ctimeMs;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stableRead(filePath, { settleMs = STABLE_SETTLE_MS } = {}) {
  const first = statOrError(filePath);
  if (first.error) {
    if (first.error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unstable', reason: String(first.error?.code ?? first.error) };
  }
  if (settleMs > 0) await delay(settleMs);
  const second = statOrError(filePath);
  if (second.error) {
    if (second.error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unstable', reason: String(second.error?.code ?? second.error) };
  }
  if (statChanged(first.stat, second.stat)) return { status: 'unstable', reason: 'FILE_CHANGED_DURING_SETTLE' };
  let buf;
  try {
    buf = readFileSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unstable', reason: String(error?.code ?? error) };
  }
  const third = statOrError(filePath);
  if (third.error) {
    if (third.error?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unstable', reason: String(third.error?.code ?? third.error) };
  }
  if (statChanged(second.stat, third.stat) || buf.length !== third.stat.size) {
    return { status: 'unstable', reason: 'FILE_CHANGED_DURING_READ' };
  }
  return { status: 'stable', buf, size: third.stat.size, mtimeMs: third.stat.mtimeMs };
}

function resolveBase(root, opts = {}) {
  if (opts.mainRoot !== undefined && opts.mainRoot !== null && String(opts.mainRoot).trim()) return resolve(String(opts.mainRoot));
  if (typeof root !== 'string' || !root.trim()) return null;
  return privateRootOf(root);
}

// 半文件/写入中可能自愈的形态；其余 codec 错误码（FILE_TOO_LARGE / TOO_MANY_LINES /
// NESTING_TOO_DEEP / MULTI_DOCUMENT_FORBIDDEN / MACHINE_FIELD_IN_HUMAN_DOC / UNKNOWN_KEY /
// INVALID_ID / ID_FILENAME_MISMATCH / ENUM_INVALID ...）都是确定性拒绝，重试不会变。
const INCOMPLETE_PARSE_CODES = new Set([
  'FRONTMATTER_MISSING',
  'FRONTMATTER_UNCLOSED',
  'YAML_PARSE_ERROR',
  'FRONTMATTER_NOT_MAP',
  'INVALID_INPUT',
]);

function parseErrorKind(errors) {
  const first = Array.isArray(errors) ? errors[0] : null;
  return INCOMPLETE_PARSE_CODES.has(first?.code ?? '') ? 'incomplete' : 'invalid';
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

  // 稳定读 + UTF-8/parse/validate + 侧车/索引更新全在同一把锁内：
  // 锁外读出的旧 text 入索引会与磁盘当前内容分叉（审校发现 2）。
  return withPrivateStoreLock(base, async () => {
    const read = await stableRead(target);
    if (read.status === 'missing') {
      const removed = await removeMissingPrivateEntryUnlocked(base, basename(target).replace(PRIVATE_MD_RE, ''), { now, visibleRoot });
      if (!removed) {
        return { ok: false, status: 'skipped', code: 'FILE_MISSING', retryable: false, filePath: basename(target) };
      }
      return removed;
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

    const result = await applyExternalTextUnlocked(base, { filename, text, now, mainRoot: base });
    if (!result.ok) {
      const retryable = result.retryable === true;
      return {
        ok: false,
        status: result.status ?? 'invalid',
        code: result.code ?? 'EXTERNAL_EDIT_REJECTED',
        retryable,
        backoffMs: retryable ? backoffFor(attempt) : 0,
        errors: result.errors,
        id: result.id,
        filePath: filename,
        conflict: result.conflict,
        conflictSensitive: result.conflictSensitive,
        sensitive: result.sensitive,
      };
    }
    return { ...result, filePath: filename, fileDigest: fileDigest(text) };
  }, { mainRoot: base });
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
    const errors = [];
    const presentIds = new Set();
    const digests = {};
    const indexBefore = readPrivateIndex(base, { mainRoot: base });

    // 文件名即实体存活证据（半文件解析不出 id 也保留上一版，H1/H11）。
    for (const { name } of files) {
      const id = name.replace(PRIVATE_MD_RE, '');
      if (PUBLIC_ID_RE.test(id) && !id.includes('..')) presentIds.add(id);
    }

    const readable = [];
    for (const { name, full } of files) {
      // 与 ingest 共用同一稳定读状态机：仍在写/半文件不进入 reconcileOne（H1）。
      const read = await stableRead(full);
      if (read.status === 'missing') {
        results.push({ filePath: name, ok: false, status: 'skipped', code: 'FILE_MISSING', retryable: false });
        continue;
      }
      if (read.status === 'unstable') {
        results.push({
          filePath: name,
          ok: false,
          status: 'incomplete',
          code: 'UNSTABLE_READ',
          reason: read.reason,
          retryable: true,
        });
        continue;
      }
      digests[name] = fileDigest(read.buf);
      if (isUtf8(read.buf)) {
        for (const id of declaredEntryIds(read.buf.toString('utf8'), name)) presentIds.add(id);
      }
      readable.push({ name, buf: read.buf });
    }

    const sidecarIds = readdirSyncSafe(join(sidecarRoot(base), 'entries'))
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -5));
    const candidateIds = new Set([...Object.keys(indexBefore.entries ?? {}), ...sidecarIds]);

    for (const { name, buf } of readable) {
      // 稳定读之后到采纳之前文件可能被删/改名/改写（外部编辑器不持锁）：锁内再核对实体仍在且 digest 一致。
      const full = join(visibleRoot, name);
      let currentBuf = null;
      try {
        currentBuf = readFileSync(full);
      } catch {
        currentBuf = null;
      }
      if (currentBuf === null || fileDigest(currentBuf) !== fileDigest(buf)) {
        results.push({
          filePath: name,
          ok: false,
          status: 'incomplete',
          code: currentBuf === null ? 'FILE_MISSING' : 'FILE_CHANGED_DURING_RECONCILE',
          retryable: true,
        });
        continue;
      }
      try {
        const outcome = await reconcileOne(base, name, buf, now);
        results.push({ filePath: name, ...outcome });
        if (outcome?.status === 'error') {
          errors.push({ filePath: name, code: outcome.code, message: outcome.message });
        }
      } catch (error) {
        const code = String(error?.code ?? 'RECONCILE_FAILED');
        const message = String(error?.message ?? error);
        errors.push({ filePath: name, code, message });
        results.push({ filePath: name, ok: false, status: 'error', code, message });
      }
    }

    for (const id of candidateIds) {
      if (presentIds.has(id)) continue;
      if (!PUBLIC_ID_RE.test(id) || id.includes('..')) continue;
      const outcome = await removeMissingPrivateEntryUnlocked(base, id, { now, visibleRoot });
      if (!outcome) continue;
      results.push(outcome);
      if (outcome.status === 'error') {
        errors.push({ filePath: outcome.filePath, code: outcome.code, message: outcome.message });
      }
    }

    const index = await rebuildIndexFromSidecars(base, { now, mainRoot: base });
    const state = {
      lastScanAt: now,
      entryCount: index.count,
      fingerprint: index.fingerprint,
      digests,
    };
    await writeReconcileStateUnlocked(base, state, { mainRoot: base });
    return { ok: true, status: 'reconciled', results, errors, index, state };
  }, { mainRoot: base });
}

/**
 * 删除事件/对账共用的统一落墓碑入口：确认 `<id>.md` 实体不存在、且没有其他可见文件声明该 id
 * （改名不能误删旧 id）才落墓碑并移索引。返回 null 表示实体仍存活或无需处理。
 */
async function removeMissingPrivateEntryUnlocked(base, id, { now = new Date().toISOString(), visibleRoot } = {}) {
  if (!PUBLIC_ID_RE.test(id) || id.includes('..')) return null;
  const root = visibleRoot ?? privateVisibleRoot(base, { mainRoot: base });
  if (existsSync(join(root, `${id}.md`))) return null;
  for (const { name, full } of readVisibleFiles(root)) {
    let buf;
    try {
      buf = readFileSync(full);
    } catch {
      continue;
    }
    if (!isUtf8(buf)) continue;
    if (declaredEntryIds(buf.toString('utf8'), name).has(id)) return null;
  }
  const filePath = `${id}.md`;
  let sidecar;
  try {
    sidecar = readEntrySidecar(base, id);
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      code: String(error?.code ?? 'SIDECAR_CORRUPT'),
      message: String(error?.message ?? error),
      filePath,
      reason: 'external-removed',
    };
  }
  if (!sidecar || sidecar.tombstone) return null;
  try {
    const deleted = await deleteEntryUnlockedForReconcile(base, id, { now, reason: 'external-removed' });
    return { ...deleted, filePath, reason: 'external-removed' };
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      code: String(error?.code ?? 'RECONCILE_FAILED'),
      message: String(error?.message ?? error),
      filePath,
      reason: 'external-removed',
    };
  }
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
  try {
    return await applyExternalTextUnlocked(base, { filename: name, text, now, mainRoot: base });
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      code: String(error?.code ?? 'RECONCILE_FAILED'),
      message: String(error?.message ?? error),
      retryable: false,
    };
  }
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
