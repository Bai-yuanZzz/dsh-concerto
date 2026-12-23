/**
 * concerto / concerto-knowledge-sidecar —— 知识条目的机器侧车（设计稿 §4.4 / §8 S1）。
 *
 * 根目录 `.Concerto/memory/knowledge-sidecar/`（随 .Concerto 被 gitignore，Obsidian 永远不打开）：
 *   entries/<id>.json    条目机器字段（hits/feedback/promotion/blame/…，§4.4 清单）
 *   events/<eventId>.json 事件记录（按事件分文件）
 *   locks/…              并发锁（复用 fs-lock 的 withFileLock）
 * 只写机器 JSON，绝不写人类 Markdown；写盘走原子替换并复用现有锁，不新造锁。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withFileLock, writeFileAtomicAsync } from './fs-lock.js';
import { HUMAN_FRONTMATTER_KEYS, MACHINE_FIELDS } from './concerto-entry-codec.js';
import { PUBLIC_ID_RE } from './concerto-public-kb.js';

export const SIDECAR_ROOT_REL = join('.Concerto', 'memory', 'knowledge-sidecar');
export const SIDECAR_ENTRIES_REL = join(SIDECAR_ROOT_REL, 'entries');
export const SIDECAR_EVENTS_REL = join(SIDECAR_ROOT_REL, 'events');

const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HUMAN_KEY_SET = new Set(HUMAN_FRONTMATTER_KEYS);
const MACHINE_KEY_SET = new Set(MACHINE_FIELDS);

function sidecarError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requireRoot(root) {
  if (typeof root !== 'string' || !root.trim()) {
    throw sidecarError('SIDECAR_ROOT_INVALID', '侧车需要非空 root 目录');
  }
  return resolve(root);
}

function requireEntryId(id) {
  const value = String(id ?? '');
  if (!PUBLIC_ID_RE.test(value) || value.includes('..')) {
    throw sidecarError('INVALID_ID', `侧车条目 id 不合法：${value}`);
  }
  return value;
}

function requireEventId(eventId) {
  const value = String(eventId ?? '');
  if (!EVENT_ID_RE.test(value) || value.includes('..')) {
    throw sidecarError('INVALID_EVENT_ID', `侧车事件 id 不合法：${value}`);
  }
  return value;
}

/** 侧车根目录（绝对路径）。 */
export function sidecarRoot(root) {
  return join(requireRoot(root), SIDECAR_ROOT_REL);
}

/** 条目侧车文件路径：`.Concerto/memory/knowledge-sidecar/entries/<id>.json`。 */
export function entrySidecarPath(root, id) {
  return join(sidecarRoot(root), 'entries', `${requireEntryId(id)}.json`);
}

/** 事件侧车文件路径：`.Concerto/memory/knowledge-sidecar/events/<eventId>.json`。 */
export function eventSidecarPath(root, eventId) {
  return join(sidecarRoot(root), 'events', `${requireEventId(eventId)}.json`);
}

function lockPathFor(root, kind, id) {
  return join(sidecarLocksRoot(root), kind, `${id}.lock`);
}

/** 侧车并发锁根目录（条目/事件/私有库锁都在这里）。 */
export function sidecarLocksRoot(root) {
  return join(sidecarRoot(root), 'locks');
}

function serialize(data) {
  return `${JSON.stringify(data, null, 2)}\n`;
}

function readJson(file, code) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('侧车 JSON 顶层不是对象');
    }
    return data;
  } catch (error) {
    throw sidecarError(code, `侧车文件损坏：${file}（${error?.message ?? error}）`);
  }
}

function assertMachineOnly(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw sidecarError('SIDECAR_DATA_INVALID', '条目侧车数据必须是对象');
  }
  for (const key of Object.keys(data)) {
    if (HUMAN_KEY_SET.has(key)) {
      throw sidecarError('HUMAN_FIELD_IN_SIDECAR', `人类 frontmatter 字段不得写入条目侧车：${key}`);
    }
    if (!MACHINE_KEY_SET.has(key)) {
      throw sidecarError('UNKNOWN_SIDECAR_FIELD', `条目侧车只接受 §4.4 机器字段：${key}`);
    }
  }
}

export function entrySidecarExists(root, id) {
  return existsSync(entrySidecarPath(root, id));
}

export function eventSidecarExists(root, eventId) {
  return existsSync(eventSidecarPath(root, eventId));
}

/** 读条目侧车；不存在返回 null，损坏抛 SIDECAR_CORRUPT。 */
export function readEntrySidecar(root, id) {
  return readJson(entrySidecarPath(root, id), 'SIDECAR_CORRUPT');
}

/** 读事件侧车；不存在返回 null，损坏抛 SIDECAR_CORRUPT。 */
export function readEventSidecar(root, eventId) {
  return readJson(eventSidecarPath(root, eventId), 'SIDECAR_CORRUPT');
}

async function writeJsonUnlocked(file, data) {
  await writeFileAtomicAsync(file, serialize(data));
  return file;
}

/** 写条目侧车（锁内原子替换）；只接受 §4.4 机器字段，人类字段抛 HUMAN_FIELD_IN_SIDECAR。 */
export async function writeEntrySidecar(root, id, data) {
  const file = entrySidecarPath(root, id);
  assertMachineOnly(data);
  const lock = lockPathFor(root, 'entries', requireEntryId(id));
  return withFileLock(lock, () => writeJsonUnlocked(file, data));
}

/** 写事件侧车（锁内原子替换）。 */
export async function writeEventSidecar(root, eventId, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw sidecarError('SIDECAR_DATA_INVALID', '事件侧车数据必须是对象');
  }
  const file = eventSidecarPath(root, eventId);
  const lock = lockPathFor(root, 'events', requireEventId(eventId));
  return withFileLock(lock, () => writeJsonUnlocked(file, data));
}

/** 锁内读-改-写条目侧车；并发增量不丢更新。`updater(current|null)` 返回新对象。 */
export async function updateEntrySidecar(root, id, updater) {
  if (typeof updater !== 'function') {
    throw sidecarError('SIDECAR_UPDATER_INVALID', 'updateEntrySidecar 需要 updater 函数');
  }
  const file = entrySidecarPath(root, id);
  const lock = lockPathFor(root, 'entries', requireEntryId(id));
  return withFileLock(lock, async () => {
    const current = readEntrySidecar(root, id);
    const next = await updater(current);
    assertMachineOnly(next);
    await writeJsonUnlocked(file, next);
    return next;
  });
}
