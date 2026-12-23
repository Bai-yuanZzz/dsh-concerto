/**
 * concerto / concerto-md-store-port —— 私有可见层 MdStorePort（设计稿 §5 / §8 S2）。
 *
 * 落点：
 *   私有可见目录   <主工作区根>/knowledge-private/<id>.md   （非点目录，Obsidian 可见）
 *   机器侧车       <主工作区根>/.Concerto/memory/knowledge-sidecar/
 *                    entries/<id>.json   条目机器字段（版本链/同步指针/冲突现场/墓碑/敏感告警）
 *                    index.json          可重建条目索引缓存（条目数 + 对账指纹）
 *                    reconcile.json      watcher 水位/对账指纹
 *                    locks/private-store.lock  私有库锁（与 ExternalEditIngress 共用同一把）
 *
 * 所有写操作在锁内完成「读 → 校验/解析 → 写盘 → 侧车更新 → 索引更新」；校验失败零副作用。
 * 私有可见目录固定由显式 root 经 privateRootOf 解析主工作区，绝不从副本 cwd 推主根。
 * 私有层无 PR 闸；敏感命中只记类别（不记样本、不写索引/事件），不外泄内容。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withFileLock, writeFileAtomicAsync } from './fs-lock.js';
import {
  entryHashV2,
  fileDigest,
  parseEntry,
  stringifyEntry,
  validateEntry,
} from './concerto-entry-codec.js';
import {
  readEntrySidecar,
  sidecarRoot,
  updateEntrySidecar,
} from './concerto-knowledge-sidecar.js';
import { privateRootOf } from './concerto-private-root.js';
import { PUBLIC_ID_RE, scanSensitive } from './concerto-public-kb.js';

export const PRIVATE_VISIBLE_DIR = 'knowledge-private';
export const PRIVATE_INDEX_FILE = 'index.json';
export const PRIVATE_RECONCILE_FILE = 'reconcile.json';
/** 版本链保留最近 K 个版本快照（含正文）。 */
export const PRIVATE_HISTORY_LIMIT = 5;
// §4.2.1：level 枚举公开/私有共用；公开层只允许 repo，私有层只接受 workspace/session/factory。
const PRIVATE_LEVELS = new Set(['workspace', 'session', 'factory']);

function storeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requirePrivateId(id) {
  const value = String(id ?? '');
  if (!PUBLIC_ID_RE.test(value) || value.includes('..')) {
    throw storeError('INVALID_ID', `私有条目 id 不合法：${value}`);
  }
  return value;
}

function resolveMain(root, { mainRoot } = {}) {
  if (mainRoot !== undefined && mainRoot !== null && String(mainRoot).trim()) return resolve(String(mainRoot));
  if (typeof root !== 'string' || !root.trim()) {
    throw storeError('PRIVATE_ROOT_INVALID', '私有层需要显式 root（主工作区根或副本根），禁止从 cwd 推断');
  }
  return privateRootOf(root);
}

/** 私有可见目录（主工作区根下非点目录 `knowledge-private/`；无任何以点开头的路径段）。 */
export function privateVisibleRoot(root, opts = {}) {
  return join(resolveMain(root, opts), PRIVATE_VISIBLE_DIR);
}

/** 私有条目 Markdown 路径：`<主工作区根>/knowledge-private/<id>.md`。 */
export function privateEntryPath(root, id, opts = {}) {
  return join(privateVisibleRoot(root, opts), `${requirePrivateId(id)}.md`);
}

function indexPath(base) {
  return join(sidecarRoot(base), PRIVATE_INDEX_FILE);
}

function reconcilePath(base) {
  return join(sidecarRoot(base), PRIVATE_RECONCILE_FILE);
}

function serialize(data) {
  return `${JSON.stringify(data, null, 2)}\n`;
}

function readTextIfExists(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function hashOfText(text) {
  try {
    const parsed = parseEntry(text);
    if (parsed.ok) return entryHashV2(parsed.entry, parsed.body);
  } catch { /* 不可解析的旧内容没有语义 hash */ }
  return fileDigest(text);
}

function computeFingerprint(entries) {
  const lines = Object.keys(entries).sort().map((id) => {
    const e = entries[id];
    return `${id}|${e.entryHash ?? ''}|${e.fileDigest ?? ''}|${e.version ?? 0}`;
  });
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);
}

function buildIndex(entries, now) {
  const sorted = {};
  for (const id of Object.keys(entries).sort()) sorted[id] = entries[id];
  return {
    entries: sorted,
    count: Object.keys(sorted).length,
    fingerprint: computeFingerprint(sorted),
    updatedAt: now,
  };
}

function emptyIndex() {
  return { entries: {}, count: 0, fingerprint: computeFingerprint({}), updatedAt: '' };
}

/** 读条目索引缓存（不存在/损坏时返回空索引，由 reconcile 重建）。 */
export function readPrivateIndex(root, opts = {}) {
  const base = resolveMain(root, opts);
  let text;
  try {
    text = readFileSync(indexPath(base), 'utf8');
  } catch {
    return emptyIndex();
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data) || !data.entries || typeof data.entries !== 'object') {
      return { ...emptyIndex(), corrupt: true };
    }
    return data;
  } catch {
    return { ...emptyIndex(), corrupt: true };
  }
}

function entriesSidecarDir(base) {
  return join(sidecarRoot(base), 'entries');
}

/**
 * 从侧车 entries/ 重建索引缓存（索引是可丢弃缓存；条目实体以侧车 + 可见文件为准）。
 * 已记墓碑（删除过且未重建）的条目不进索引。
 */
export async function rebuildIndexFromSidecars(root, { now = new Date().toISOString(), mainRoot } = {}) {
  const base = resolveMain(root, { mainRoot });
  const entries = {};
  let names = [];
  try {
    names = readdirSync(entriesSidecarDir(base));
  } catch { /* 没有侧车目录 = 空索引 */ }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    let sidecar;
    try {
      sidecar = readEntrySidecar(base, id);
    } catch {
      continue;
    }
    if (!sidecar || sidecar.tombstone) continue;
    const file = privateEntryPath(base, id, { mainRoot: base });
    const text = readTextIfExists(file);
    let entry = null;
    if (text !== null) {
      try {
        const parsed = parseEntry(text, { filename: `${id}.md` });
        if (parsed.ok) entry = parsed.entry;
      } catch { /* 保持无实体的索引行 */ }
    }
    entries[id] = {
      id,
      entryHash: sidecar.entryHash ?? '',
      fileDigest: sidecar.fileDigest ?? '',
      version: sidecar.version ?? 0,
      level: entry?.level ?? '',
      title: entry?.title ?? '',
      updatedAt: entry?.updatedAt ?? '',
    };
  }
  return writeIndexUnlocked(base, entries, now);
}

async function writeIndexUnlocked(base, entries, now) {
  const index = buildIndex(entries, now);
  await writeFileAtomicAsync(indexPath(base), serialize(index));
  return index;
}

async function setIndexEntryUnlocked(base, info, now) {
  const current = readPrivateIndex(base, { mainRoot: base });
  const entries = { ...(current.entries ?? {}) };
  entries[info.id] = info;
  return writeIndexUnlocked(base, entries, now);
}

async function removeIndexEntryUnlocked(base, id, now) {
  const current = readPrivateIndex(base, { mainRoot: base });
  const entries = { ...(current.entries ?? {}) };
  delete entries[id];
  return writeIndexUnlocked(base, entries, now);
}

/** 读对账水位/指纹（侧车 reconcile.json；不存在返回 null）。 */
export function readReconcileState(root, opts = {}) {
  const base = resolveMain(root, opts);
  try {
    const data = JSON.parse(readFileSync(reconcilePath(base), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/** 私有库锁路径（与 ExternalEditIngress 共用；维护窗口扫描也从这里列举）。 */
export function privateStoreLockPath(root, opts = {}) {
  const base = resolveMain(root, opts);
  return join(sidecarRoot(base), 'locks', 'private-store.lock');
}

/** 与 ExternalEditIngress 共用同一把私有库锁（跨进程互斥，锁内读-解析-侧车-索引）。 */
export function withPrivateStoreLock(root, fn, opts = {}) {
  return withFileLock(privateStoreLockPath(root, opts), fn, { code: opts.code ?? 'PRIVATE_STORE_LOCK_TIMEOUT' });
}

function requirePrivateLevel(entry, errors) {
  if (!PRIVATE_LEVELS.has(entry?.level)) {
    errors.push({
      code: 'LEVEL_NOT_PRIVATE',
      field: 'level',
      message: `私有层只接受 workspace/session/factory：${String(entry?.level ?? '')}`,
    });
  }
}

function indexInfoOf(entry, { entryHash, digest, version, updatedAt }) {
  return {
    id: entry.id,
    entryHash,
    fileDigest: digest,
    version,
    level: entry.level,
    title: entry.title ?? '',
    updatedAt: updatedAt ?? entry.updatedAt ?? '',
  };
}

function sensitiveRecord(text, now) {
  const hits = scanSensitive(text);
  if (!hits.length) return null;
  return { flagged: true, kinds: [...new Set(hits.map((hit) => hit.kind))].sort(), at: now };
}

function sameSensitiveRecord(a, b) {
  const ak = Array.isArray(a?.kinds) ? a.kinds : [];
  const bk = Array.isArray(b?.kinds) ? b.kinds : [];
  return Boolean(a?.flagged) === Boolean(b?.flagged) && ak.length === bk.length && ak.every((kind, index) => kind === bk[index]);
}

function snapshotOf(text, { version, parentVersion, writer, at }) {
  let entryHash = '';
  try {
    const parsed = parseEntry(text);
    if (parsed.ok) entryHash = entryHashV2(parsed.entry, parsed.body);
  } catch { /* 不可解析内容不会进快照 */ }
  return { version, parentVersion, writer, entryHash, fileDigest: fileDigest(text), text, at };
}

function withCurrentHistory(sidecar, currentText, now) {
  const history = Array.isArray(sidecar?.history) ? [...sidecar.history] : [];
  if (sidecar?.version && !history.some((h) => h.version === sidecar.version) && typeof currentText === 'string') {
    const parsed = parseEntry(currentText);
    if (parsed.ok) {
      const currentParsedHash = entryHashV2(parsed.entry, parsed.body);
      // 磁盘内容与侧车 canonical 不一致时（外部旧缓冲写回），不能把磁盘当 canonical 快照。
      if (!sidecar.entryHash || currentParsedHash === sidecar.entryHash) {
        history.push({
          version: sidecar.version,
          parentVersion: sidecar.parentVersion ?? null,
          writer: sidecar.writer ?? 'core',
          entryHash: currentParsedHash,
          fileDigest: fileDigest(currentText),
          text: currentText,
          at: now,
        });
      }
    }
  }
  return history;
}

function appendHistory(history, snap) {
  const next = history.filter((item) => item.version !== snap.version);
  next.push(snap);
  next.sort((a, b) => a.version - b.version);
  return next.slice(-PRIVATE_HISTORY_LIMIT);
}

async function mergeSidecar(base, id, fields, { clearSensitive = false, clearTombstone = false, clearConflict = false } = {}) {
  const next = await updateEntrySidecar(base, id, (current) => {
    const merged = { ...(current ?? {}), ...fields };
    if (clearSensitive) delete merged.sensitive;
    if (clearTombstone) delete merged.tombstone;
    if (clearConflict) {
      delete merged.conflict;
      delete merged.conflictSnapshots;
    }
    return merged;
  });
  return next;
}

/**
 * 供 ExternalEditIngress 在已持锁临界区内调用：外部文件内容（已是稳定读结果）入索引。
 * 不写用户原文（Ingress 不反向覆盖），只更新侧车/索引；冲突时保留双方快照。
 */
export async function applyExternalTextUnlocked(root, { filename, text, now = new Date().toISOString(), mainRoot } = {}) {
  const base = resolveMain(root, { mainRoot });
  const parsed = parseEntry(text, { filename });
  if (!parsed.ok) {
    return {
      ok: false,
      status: 'invalid',
      code: parsed.errors[0]?.code ?? 'INVALID_ENTRY',
      errors: parsed.errors,
    };
  }
  const entry = parsed.entry;
  const id = requirePrivateId(entry.id);
  const levelErrors = [];
  requirePrivateLevel(entry, levelErrors);
  if (levelErrors.length) {
    return { ok: false, status: 'invalid', code: 'VALIDATION_FAILED', errors: levelErrors };
  }
  const file = privateEntryPath(base, id, { mainRoot: base });
  const newHash = entryHashV2(entry, parsed.body);
  const newDigest = fileDigest(text);
  const sensitive = sensitiveRecord(text, now);
  const currentText = readTextIfExists(file);
  // 锁内再核对实体路径仍在、且磁盘 digest 与稳定读快照一致；文件被删/改名或又被改写都不采纳旧文本。
  if (filename) {
    const visibleFile = join(privateVisibleRoot(base, { mainRoot: base }), filename);
    const diskText = readTextIfExists(visibleFile);
    if (diskText === null) {
      return { ok: false, status: 'incomplete', code: 'FILE_MISSING', retryable: true };
    }
    if (fileDigest(diskText) !== newDigest) {
      return { ok: false, status: 'incomplete', code: 'FILE_CHANGED_DURING_INGEST', retryable: true };
    }
  } else if (currentText !== null && fileDigest(currentText) !== newDigest) {
    return { ok: false, status: 'incomplete', code: 'FILE_CHANGED_DURING_INGEST', retryable: true };
  }
  let sidecar = readEntrySidecar(base, id);

  // 墓碑：旧内容/旧摘要重放不得复活已删除条目（零副作用）；新内容视为显式重建。
  if (sidecar?.tombstone) {
    if (newDigest === sidecar.tombstone.fileDigest || newHash === sidecar.tombstone.entryHash) {
      return { ok: false, status: 'skipped', code: 'TOMBSTONED', id };
    }
    const prevVersion = sidecar.version ?? 0;
    const version = prevVersion + 1;
    const parentVersion = prevVersion || null;
    const snap = { version, parentVersion, writer: 'external', entryHash: newHash, fileDigest: newDigest, text, at: now };
    const history = appendHistory(withCurrentHistory(sidecar, currentText, now), snap);
    const fields = {
      entryHash: newHash,
      fileDigest: newDigest,
      version,
      parentVersion,
      writer: 'external',
      syncedVersion: version,
      syncedDigest: newDigest,
      generation: (sidecar.generation ?? 0) + 1,
      history,
      ...(sensitive ? { sensitive } : {}),
    };
    await mergeSidecar(base, id, fields, { clearTombstone: true, clearConflict: true, clearSensitive: !sensitive });
    await setIndexEntryUnlocked(
      base,
      indexInfoOf(entry, { entryHash: newHash, digest: newDigest, version, updatedAt: entry.updatedAt }),
      now,
    );
    return { ok: true, status: 'adopted', id, version, entryHash: newHash, fileDigest: newDigest, sensitive: sensitive?.kinds ?? [] };
  }

  // 已有文件但还没有侧车（迁移/首次接管）：先初始化版本 1 与同步指针初值。
  if (!sidecar && currentText !== null) {
    const currentParsed = parseEntry(currentText, { filename: `${id}.md` });
    if (currentParsed.ok) {
      const curHash = entryHashV2(currentParsed.entry, currentParsed.body);
      const curDigest = fileDigest(currentText);
      const seed = {
        entryHash: curHash,
        fileDigest: curDigest,
        version: 1,
        parentVersion: null,
        writer: 'core',
        syncedVersion: 1,
        syncedDigest: curDigest,
        generation: 1,
        history: [snapshotOf(currentText, { version: 1, parentVersion: null, writer: 'core', at: now })],
      };
      await mergeSidecar(base, id, seed);
      sidecar = { ...(sidecar ?? {}), ...seed };
      await setIndexEntryUnlocked(
        base,
        indexInfoOf(currentParsed.entry, { entryHash: curHash, digest: curDigest, version: 1, updatedAt: currentParsed.entry.updatedAt }),
        now,
      );
    }
  }

  if (!sidecar?.version) {
    // 新建条目：初始化 syncedVersion = version、syncedDigest = fileDigest。
    const version = 1;
    const snap = { version, parentVersion: null, writer: 'external', entryHash: newHash, fileDigest: newDigest, text, at: now };
    const fields = {
      entryHash: newHash,
      fileDigest: newDigest,
      version,
      parentVersion: null,
      writer: 'external',
      syncedVersion: version,
      syncedDigest: newDigest,
      generation: 1,
      history: [snap],
      ...(sensitive ? { sensitive } : {}),
    };
    await mergeSidecar(base, id, fields, { clearTombstone: true, clearConflict: true, clearSensitive: !sensitive });
    await setIndexEntryUnlocked(
      base,
      indexInfoOf(entry, { entryHash: newHash, digest: newDigest, version, updatedAt: entry.updatedAt }),
      now,
    );
    return { ok: true, status: 'adopted', id, version, entryHash: newHash, fileDigest: newDigest, sensitive: sensitive?.kinds ?? [] };
  }

  const currentVersion = sidecar.version;
  const currentHash = sidecar.entryHash;
  const history = withCurrentHistory(sidecar, currentText, now);
  const canonicalSnap = history.find((item) => item.version === currentVersion)
    ?? { version: currentVersion, entryHash: currentHash, fileDigest: sidecar.fileDigest, text: currentText ?? '', at: now };

  // ① 仅排版变化（entryHash 相同）：不产生新版本，只刷新 fileDigest。
  if (newHash === currentHash) {
    const sensitiveSame = sameSensitiveRecord(sidecar.sensitive, sensitive);
    const digestChanged = newDigest !== sidecar.fileDigest;
    const syncedDirty = currentVersion === sidecar.syncedVersion && sidecar.syncedDigest !== newDigest;
    if (!digestChanged && !syncedDirty && sensitiveSame) {
      return { ok: true, status: 'unchanged', id, version: currentVersion, entryHash: newHash, fileDigest: newDigest };
    }
    const fields = {};
    if (digestChanged) {
      fields.fileDigest = newDigest;
      let synced = false;
      const nextHistory = history.map((item) => {
        if (item.version !== currentVersion) return item;
        synced = true;
        return { ...item, fileDigest: newDigest, text };
      });
      if (!synced) {
        nextHistory.push({
          version: currentVersion,
          parentVersion: sidecar.parentVersion ?? null,
          writer: sidecar.writer ?? 'core',
          entryHash: currentHash,
          fileDigest: newDigest,
          text,
          at: now,
        });
      }
      fields.history = nextHistory;
    }
    if (syncedDirty) fields.syncedDigest = newDigest;
    if (!sensitiveSame && sensitive) fields.sensitive = sensitive;
    await mergeSidecar(base, id, fields, { clearConflict: true, clearSensitive: !sensitive });
    if (digestChanged) {
      const index = readPrivateIndex(base, { mainRoot: base });
      const existing = index.entries?.[id];
      if (existing) {
        await setIndexEntryUnlocked(base, { ...existing, fileDigest: newDigest }, now);
      }
    }
    return { ok: true, status: 'unchanged', id, version: currentVersion, entryHash: newHash, fileDigest: newDigest };
  }

  // ② 旧缓冲重放（等于版本链旧快照）或 ③ 核心版本已前进（currentVersion != syncedVersion）：
  // 基线无法证明 → 保留双方版本、标 conflict: "external-save"，canonical 不动。
  const oldSnapshotHit = history.some((item) => item.version !== currentVersion && item.entryHash === newHash);
  const baselineLost = currentVersion !== sidecar.syncedVersion;
  if (oldSnapshotHit || baselineLost) {
    const canonicalText = typeof canonicalSnap.text === 'string' ? canonicalSnap.text : '';
    const canonicalSensitive = sensitiveRecord(canonicalText, now);
    const kinds = [...new Set([
      ...(Array.isArray(sidecar.sensitive?.kinds) ? sidecar.sensitive.kinds : []),
      ...(canonicalSensitive?.kinds ?? []),
      ...(sensitive?.kinds ?? []),
    ])].sort();
    const mergedSensitive = kinds.length ? { flagged: true, kinds, at: now } : null;
    const conflictSnapshots = {
      canonical: {
        version: canonicalSnap.version,
        entryHash: canonicalSnap.entryHash,
        fileDigest: canonicalSnap.fileDigest,
        text: canonicalSnap.text,
        at: now,
        ...(canonicalSensitive ? { sensitive: canonicalSensitive } : {}),
      },
      external: {
        entryHash: newHash,
        fileDigest: newDigest,
        text,
        at: now,
        ...(sensitive ? { sensitive } : {}),
      },
    };
    const fields = { conflict: 'external-save', conflictSnapshots, ...(mergedSensitive ? { sensitive: mergedSensitive } : {}) };
    await mergeSidecar(base, id, fields, { clearSensitive: !mergedSensitive });
    return {
      ok: false,
      status: 'conflict',
      code: 'EXTERNAL_SAVE_CONFLICT',
      id,
      version: currentVersion,
      entryHash: currentHash,
      conflict: 'external-save',
      sensitive: mergedSensitive?.kinds ?? [],
      conflictSensitive: {
        canonical: canonicalSensitive?.kinds ?? [],
        external: sensitive?.kinds ?? [],
      },
    };
  }

  // ④ 基线成立：采纳为 version+1（writer: external），推进同步指针，不写用户原文。
  const version = currentVersion + 1;
  const parentVersion = currentVersion;
  const snap = { version, parentVersion, writer: 'external', entryHash: newHash, fileDigest: newDigest, text, at: now };
  const fields = {
    entryHash: newHash,
    fileDigest: newDigest,
    version,
    parentVersion,
    writer: 'external',
    syncedVersion: version,
    syncedDigest: newDigest,
    generation: (sidecar.generation ?? 0) + 1,
    history: appendHistory(history, snap),
    ...(sensitive ? { sensitive } : {}),
  };
  await mergeSidecar(base, id, fields, { clearConflict: true, clearSensitive: !sensitive });
  await setIndexEntryUnlocked(
    base,
    indexInfoOf(entry, { entryHash: newHash, digest: newDigest, version, updatedAt: entry.updatedAt }),
    now,
  );
  return { ok: true, status: 'adopted', id, version, entryHash: newHash, fileDigest: newDigest, sensitive: sensitive?.kinds ?? [] };
}

async function applyResolutionUnlocked(base, id, sidecar, chosenText, { now }) {
  const parsed = parseEntry(chosenText, { filename: `${id}.md` });
  if (!parsed.ok) {
    return { ok: false, status: 'invalid', code: parsed.errors[0]?.code ?? 'INVALID_ENTRY', errors: parsed.errors };
  }
  if (parsed.entry.id !== id) {
    return {
      ok: false,
      status: 'invalid',
      code: 'ID_MISMATCH',
      errors: [{ code: 'ID_FILENAME_MISMATCH', field: 'id', message: `裁决内容 id=${parsed.entry.id} 与目标 ${id} 不一致` }],
    };
  }
  const newHash = entryHashV2(parsed.entry, parsed.body);
  const newDigest = fileDigest(chosenText);
  const levelErrors = [];
  requirePrivateLevel(parsed.entry, levelErrors);
  if (levelErrors.length) {
    return { ok: false, status: 'invalid', code: 'VALIDATION_FAILED', errors: levelErrors };
  }
  const currentVersion = sidecar.version ?? 0;
  const file = privateEntryPath(base, id, { mainRoot: base });
  const currentText = readTextIfExists(file);
  const history = withCurrentHistory(sidecar, currentText, now);
  const version = currentVersion + 1;
  const parentVersion = currentVersion || null;
  const snap = { version, parentVersion, writer: 'core', entryHash: newHash, fileDigest: newDigest, text: chosenText, at: now };
  const sensitive = sensitiveRecord(chosenText, now);
  const fields = {
    entryHash: newHash,
    fileDigest: newDigest,
    version,
    parentVersion,
    writer: 'core',
    syncedVersion: version,
    syncedDigest: newDigest,
    generation: (sidecar.generation ?? 0) + 1,
    history: appendHistory(history, snap),
    ...(sensitive ? { sensitive } : {}),
  };
  await writeFileAtomicAsync(file, chosenText);
  await mergeSidecar(base, id, fields, {
    clearConflict: true,
    clearTombstone: true,
    clearSensitive: !sensitive,
  });
  await setIndexEntryUnlocked(
    base,
    indexInfoOf(parsed.entry, { entryHash: newHash, digest: newDigest, version, updatedAt: parsed.entry.updatedAt }),
    now,
  );
  return { ok: true, status: 'resolved', id, version, entryHash: newHash, fileDigest: newDigest, sensitive: sensitive?.kinds ?? [] };
}

/**
 * Agent/CLI 私有写入：锁内校验、原子替换 Markdown、更新侧车与索引。
 * 更新已存在条目必须带 baseHash（语义 hash），不一致返回 BASE_HASH_MISMATCH 且不覆盖。
 */
export async function writePrivateEntry(root, entry, { body = '', baseHash, writer = 'agent', now = new Date().toISOString(), mainRoot, recreate = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, status: 'invalid', code: 'VALIDATION_FAILED', errors: [{ code: 'ENTRY_NOT_OBJECT', field: '', message: '条目必须是对象' }] };
  }
  const errors = [];
  requirePrivateLevel(entry, errors);
  const checked = validateEntry(entry);
  errors.push(...checked.errors);
  if (errors.length) return { ok: false, status: 'invalid', code: 'VALIDATION_FAILED', errors };
  const id = requirePrivateId(entry.id);
  const text = stringifyEntry(entry, body);
  const parsed = parseEntry(text, { filename: `${id}.md` });
  if (!parsed.ok) return { ok: false, status: 'invalid', code: parsed.errors[0]?.code ?? 'INVALID_ENTRY', errors: parsed.errors };
  const base = resolveMain(root, { mainRoot });

  return withPrivateStoreLock(base, async () => {
    const file = privateEntryPath(base, id, { mainRoot: base });
    const currentText = readTextIfExists(file);
    let sidecar = readEntrySidecar(base, id);

    if (!sidecar && currentText !== null) {
      const currentParsed = parseEntry(currentText, { filename: `${id}.md` });
      if (!currentParsed.ok) {
        return { ok: false, status: 'invalid', code: 'CURRENT_ENTRY_CORRUPT', errors: currentParsed.errors };
      }
      const curHash = entryHashV2(currentParsed.entry, currentParsed.body);
      const curDigest = fileDigest(currentText);
      const seed = {
        entryHash: curHash,
        fileDigest: curDigest,
        version: 1,
        parentVersion: null,
        writer: 'core',
        syncedVersion: 1,
        syncedDigest: curDigest,
        generation: 1,
        history: [snapshotOf(currentText, { version: 1, parentVersion: null, writer: 'core', at: now })],
      };
      await mergeSidecar(base, id, seed);
      sidecar = { ...seed };
    }

    const newHash = entryHashV2(entry, parsed.body);
    const newDigest = fileDigest(text);
    const sensitive = sensitiveRecord(text, now);
    if (sidecar?.tombstone) {
      if (!recreate) {
        return {
          ok: false,
          status: 'conflict',
          code: 'TOMBSTONED',
          id,
          currentVersion: sidecar.version ?? 0,
        };
      }
      if (baseHash) {
        return {
          ok: false,
          status: 'conflict',
          code: 'BASE_HASH_MISMATCH',
          id,
          currentVersion: sidecar.version ?? 0,
        };
      }
      const prevVersion = sidecar.version ?? 0;
      const version = prevVersion + 1;
      const parentVersion = prevVersion || null;
      const snap = { version, parentVersion, writer, entryHash: newHash, fileDigest: newDigest, text, at: now };
      const history = appendHistory(withCurrentHistory(sidecar, currentText, now), snap);
      const fields = {
        entryHash: newHash,
        fileDigest: newDigest,
        version,
        parentVersion,
        writer,
        syncedVersion: version,
        syncedDigest: newDigest,
        generation: (sidecar.generation ?? 0) + 1,
        history,
        ...(sensitive ? { sensitive } : {}),
      };
      await writeFileAtomicAsync(file, text);
      await mergeSidecar(base, id, fields, { clearTombstone: true, clearConflict: true, clearSensitive: !sensitive });
      await setIndexEntryUnlocked(
        base,
        indexInfoOf(parsed.entry, { entryHash: newHash, digest: newDigest, version, updatedAt: parsed.entry.updatedAt }),
        now,
      );
      return { ok: true, status: 'recreated', id, version, entryHash: newHash, fileDigest: newDigest, sensitive: sensitive?.kinds ?? [] };
    }
    const exists = currentText !== null || !!sidecar?.version;
    let baselineHistory = null;

    if (exists) {
      const currentVersion = sidecar?.version ?? 1;
      // baseHash 基线必须是侧车 canonical（版本链当前版本），不是磁盘原文：
      // 磁盘被旧缓冲写回时，用磁盘 hash 当基线会让 canonical 版本从版本链里消失（H2）。
      const currentHash = sidecar?.entryHash ?? hashOfText(currentText ?? '');
      let diskHash = null;
      if (currentText !== null) {
        const currentParsed = parseEntry(currentText, { filename: `${id}.md` });
        if (!currentParsed.ok) {
          return { ok: false, status: 'invalid', code: 'CURRENT_ENTRY_CORRUPT', errors: currentParsed.errors };
        }
        diskHash = entryHashV2(currentParsed.entry, currentParsed.body);
      }
      const history = withCurrentHistory(sidecar, currentText, now);
      baselineHistory = history;
      if (!baseHash) {
        return { ok: false, status: 'conflict', code: 'BASE_HASH_REQUIRED', currentHash, currentVersion };
      }
      const diskDiverged = currentText !== null && diskHash !== currentHash;
      if (baseHash !== currentHash || diskDiverged) {
        const canonicalSnap = history.find((item) => item.version === currentVersion)
          ?? {
            version: currentVersion,
            entryHash: currentHash,
            fileDigest: sidecar?.fileDigest ?? '',
            text: currentText !== null && diskHash === currentHash ? currentText : '',
            at: now,
          };
        const conflictSnapshots = {
          canonical: {
            version: canonicalSnap.version,
            entryHash: canonicalSnap.entryHash,
            fileDigest: canonicalSnap.fileDigest,
            text: canonicalSnap.text,
            at: now,
          },
          // 磁盘与 canonical 不一致时，进冲突现场的是磁盘上的外部内容；否则是本次被拒的写入。
          external: diskDiverged
            ? { entryHash: diskHash, fileDigest: fileDigest(currentText), text: currentText, at: now }
            : { entryHash: newHash, fileDigest: newDigest, text, at: now },
        };
        await mergeSidecar(base, id, { conflict: 'base-hash', conflictSnapshots });
        return { ok: false, status: 'conflict', code: 'BASE_HASH_MISMATCH', currentHash, currentVersion, conflict: 'base-hash' };
      }
    }

    const prevVersion = sidecar?.version ?? 0;
    const version = prevVersion ? prevVersion + 1 : 1;
    const parentVersion = prevVersion || null;
    const history = prevVersion ? (baselineHistory ?? withCurrentHistory(sidecar, currentText, now)) : [];
    const snap = { version, parentVersion, writer, entryHash: newHash, fileDigest: newDigest, text, at: now };
    const nextHistory = appendHistory(history, snap);
    const fields = {
      entryHash: newHash,
      fileDigest: newDigest,
      version,
      parentVersion,
      writer,
      generation: (sidecar?.generation ?? 0) + 1,
      history: nextHistory,
      ...(sensitive ? { sensitive } : {}),
    };
    if (!prevVersion) {
      fields.syncedVersion = version;
      fields.syncedDigest = newDigest;
    } else {
      fields.syncedVersion = sidecar.syncedVersion ?? sidecar.version ?? 1;
      fields.syncedDigest = sidecar.syncedDigest ?? sidecar.fileDigest ?? '';
    }
    await writeFileAtomicAsync(file, text);
    await mergeSidecar(base, id, fields, { clearTombstone: true, clearConflict: true, clearSensitive: !sensitive });
    await setIndexEntryUnlocked(
      base,
      indexInfoOf(parsed.entry, { entryHash: newHash, digest: newDigest, version, updatedAt: parsed.entry.updatedAt }),
      now,
    );
    return { ok: true, status: exists ? 'updated' : 'created', id, version, entryHash: newHash, fileDigest: newDigest, sensitive: sensitive?.kinds ?? [] };
  }, { mainRoot: base });
}

/** 读私有条目（不存在返回 null；损坏返回结构化错误）。 */
export function readPrivateEntry(root, id, opts = {}) {
  const base = resolveMain(root, opts);
  const file = privateEntryPath(base, id, { mainRoot: base });
  const text = readTextIfExists(file);
  if (text === null) return null;
  const parsed = parseEntry(text, { filename: `${id}.md` });
  const sidecar = (() => { try { return readEntrySidecar(base, id); } catch { return null; } })();
  if (!parsed.ok) return { ok: false, errors: parsed.errors, text, sidecar };
  return { ok: true, entry: parsed.entry, body: parsed.body, text, entryHash: entryHashV2(parsed.entry, parsed.body), sidecar };
}

/** 删除私有条目：锁内先记侧车墓碑，再移除索引，最后删文件（防 watcher 漏事件后旧条目复活）。 */
export async function deletePrivateEntry(root, id, { now = new Date().toISOString(), reason = 'deleted', mainRoot } = {}) {
  const base = resolveMain(root, { mainRoot });
  requirePrivateId(id);
  return withPrivateStoreLock(base, () => deleteEntryUnlocked(base, id, { now, reason }), { mainRoot: base });
}

async function deleteEntryUnlocked(base, id, { now = new Date().toISOString(), reason = 'deleted' } = {}) {
  const file = privateEntryPath(base, id, { mainRoot: base });
  const currentText = readTextIfExists(file);
  const sidecar = readEntrySidecar(base, id);
  if (!sidecar && currentText === null) {
    return { ok: false, status: 'invalid', code: 'ENTRY_NOT_FOUND', id };
  }
  const prevVersion = sidecar?.version ?? 0;
  const version = prevVersion + 1;
  const tombstone = {
    at: now,
    reason,
    entryHash: sidecar?.entryHash ?? (currentText !== null ? hashOfText(currentText) : ''),
    fileDigest: sidecar?.fileDigest ?? (currentText !== null ? fileDigest(currentText) : ''),
    version,
    parentVersion: prevVersion || null,
  };
  await mergeSidecar(base, id, {
    tombstone,
    version,
    parentVersion: prevVersion || null,
    generation: (sidecar?.generation ?? 0) + 1,
  }, { clearConflict: true });
  await removeIndexEntryUnlocked(base, id, now);
  if (currentText !== null) {
    try {
      unlinkSync(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return { ok: true, status: 'deleted', id, tombstone };
}

/** 删文件侧入口供 reconcile 在持锁临界区内调用。 */
export async function deleteEntryUnlockedForReconcile(root, id, opts = {}) {
  const base = resolveMain(root, opts);
  return deleteEntryUnlocked(base, requirePrivateId(id), opts);
}

/** 跑 reconcile 时用：写对账水位/摘要到底层侧车 reconcile.json。 */
export async function writeReconcileStateUnlocked(root, state, opts = {}) {
  const base = resolveMain(root, opts);
  await writeFileAtomicAsync(reconcilePath(base), serialize(state));
  return state;
}

/**
 * 显式冲突裁决/恢复：choice = current（取当前 canonical）| external（取冲突快照里的外部保存）| merged（取显式合并文本）。
 * 裁决本身作为新版本入链并推进同步指针；仅此入口会改写用户原文。
 */
export async function resolveConflict(root, id, { choice, text, now = new Date().toISOString(), mainRoot } = {}) {
  const base = resolveMain(root, { mainRoot });
  requirePrivateId(id);
  return withPrivateStoreLock(base, async () => {
    const sidecar = readEntrySidecar(base, id);
    if (!sidecar) return { ok: false, status: 'invalid', code: 'ENTRY_NOT_FOUND' };
    const file = privateEntryPath(base, id, { mainRoot: base });
    const currentCanonicalText = (sidecar.history ?? []).find((h) => h.version === sidecar.version)?.text
      ?? sidecar.conflictSnapshots?.canonical?.text
      ?? readTextIfExists(file)
      ?? '';
    let chosenText;
    if (choice === 'current') chosenText = currentCanonicalText;
    else if (choice === 'external') chosenText = sidecar.conflictSnapshots?.external?.text;
    else if (choice === 'merged') chosenText = text;
    else return { ok: false, status: 'invalid', code: 'INVALID_CHOICE' };
    if (typeof chosenText !== 'string') {
      return {
        ok: false,
        status: 'invalid',
        code: choice === 'external' ? 'NO_CONFLICT_EXTERNAL' : 'MERGED_TEXT_REQUIRED',
      };
    }
    return applyResolutionUnlocked(base, id, sidecar, chosenText, { now });
  }, { mainRoot: base });
}

/** 显式恢复到版本链中某一版本（作为新版本入链并推进同步指针）。 */
export async function restorePrivateVersion(root, id, version, { now = new Date().toISOString(), mainRoot } = {}) {
  const base = resolveMain(root, { mainRoot });
  requirePrivateId(id);
  return withPrivateStoreLock(base, async () => {
    const sidecar = readEntrySidecar(base, id);
    if (!sidecar) return { ok: false, status: 'invalid', code: 'ENTRY_NOT_FOUND' };
    const snap = (sidecar.history ?? []).find((item) => item.version === Number(version));
    if (!snap || typeof snap.text !== 'string') return { ok: false, status: 'invalid', code: 'VERSION_NOT_FOUND' };
    return applyResolutionUnlocked(base, id, sidecar, snap.text, { now });
  }, { mainRoot: base });
}

/**
 * 显式修复文件名：把 frontmatter id 为 id 但文件名不是 `<id>.md` 的文件改回 `<id>.md`（id 不变）。
 * 只在锁内改名，不换 id、不做「换成新文件名」。
 */
export async function repairPrivateFilename(root, id, { mainRoot } = {}) {
  const base = resolveMain(root, { mainRoot });
  requirePrivateId(id);
  return withPrivateStoreLock(base, async () => {
    const dir = privateVisibleRoot(base, { mainRoot: base });
    const targetName = `${id}.md`;
    const target = join(dir, targetName);
    if (existsSync(target)) return { ok: true, status: 'unchanged', id, path: target };
    if (!existsSync(dir)) return { ok: false, status: 'invalid', code: 'ENTRY_NOT_FOUND', id };
    const candidates = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.md')) continue;
      const full = join(dir, name);
      const text = readTextIfExists(full);
      if (text === null) continue;
      const parsed = parseEntry(text);
      if (parsed.ok && parsed.entry.id === id) candidates.push({ name, full });
    }
    if (!candidates.length) return { ok: false, status: 'invalid', code: 'ENTRY_NOT_FOUND', id };
    if (candidates.length > 1) {
      return { ok: false, status: 'invalid', code: 'AMBIGUOUS_FILENAME_REPAIR', id, candidates: candidates.map((c) => c.name) };
    }
    renameSync(candidates[0].full, target);
    return { ok: true, status: 'repaired', id, from: candidates[0].name, to: targetName, idUnchanged: true, path: target };
  }, { mainRoot: base });
}
