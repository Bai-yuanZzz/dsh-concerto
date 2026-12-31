/**
 * #472 夹具：构造 pending / 半截 / 改脏现场（按 docs/design/a2-writer.md §2.4 的记录形状）。
 * 直接写盘，模拟「崩溃进程已写完的那一半」。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const digestText = (text) => createHash('sha256').update(String(text)).digest('hex');

export function issuesDir(repo) { return join(repo, '.Concerto', 'issues'); }
export function appliedDir(repo) { return join(repo, '.Concerto', 'runtime', 'applied'); }
export function metaPath(repo) { return join(issuesDir(repo), '_meta.json'); }

export function readMeta(repo) {
  return JSON.parse(readFileSync(metaPath(repo), 'utf8'));
}

export function readApplied(repo, key) {
  return JSON.parse(readFileSync(join(appliedDir(repo), `${key}.json`), 'utf8'));
}

export function appliedFiles(repo) {
  try { return readdirSync(appliedDir(repo)); } catch { return []; }
}

export function seedRepo(repo, { issues = [], revision = 1 } = {}) {
  rmSync(join(repo, '.Concerto'), { recursive: true, force: true });
  mkdirSync(issuesDir(repo), { recursive: true });
  for (const row of issues) {
    writeFileSync(join(issuesDir(repo), `${String(row.id).replace(/[^A-Za-z0-9._-]/g, '_')}.json`), JSON.stringify(row, null, 2), 'utf8');
  }
  writeFileSync(metaPath(repo), JSON.stringify({
    version: 1, queue: false, prMode: false, seq: 0, revision, tombstones: [],
  }, null, 2), 'utf8');
  return issues;
}

export function writeEntity(repo, id, text) {
  const file = join(issuesDir(repo), `${String(id).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  if (text === null) { rmSync(file, { force: true }); return null; }
  writeFileSync(file, text, 'utf8');
  return file;
}

export function readEntity(repo, id) {
  const file = join(issuesDir(repo), `${String(id).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

/**
 * 写一条 pending 记录：rows 里 bytes=最终字节、prevDigest=改动前字节摘要（新增 'absent'）。
 * writeRows=true 时把行字节也写到盘上（模拟崩在「实体已写、meta 未写」之间）。
 */
export function writePending(repo, cfg) {
  const rows = (cfg.rows ?? []).map((row) => {
    const id = String(row.id);
    const prev = row.prevDigest !== undefined ? row.prevDigest : (() => {
      const raw = readEntity(repo, id);
      return raw === null ? 'absent' : digestText(raw);
    })();
    const bytes = row.bytes === undefined ? null : row.bytes;
    return { id, file: `${id}.json`, bytes, prevDigest: prev };
  });
  const metaBytes = cfg.metaBytes ?? JSON.stringify({
    version: 1, queue: false, prMode: false, seq: 0, revision: cfg.revIntent, tombstones: [],
  }, null, 2);
  const record = {
    key: cfg.key,
    op: cfg.op ?? 'set',
    argsDigest: cfg.argsDigest ?? '',
    status: 'pending',
    baseRevision: cfg.baseRevision ?? 1,
    revIntent: cfg.revIntent ?? 2,
    at: cfg.at ?? new Date().toISOString(),
    rows,
    removed: cfg.removed ?? [],
    metaBytes,
    ...(cfg.result !== undefined ? { result: cfg.result } : {}),
  };
  mkdirSync(appliedDir(repo), { recursive: true });
  writeFileSync(join(appliedDir(repo), `${cfg.key}.json`), JSON.stringify(record, null, 2), 'utf8');
  if (cfg.writeRows !== false) {
    for (const row of rows) {
      writeEntity(repo, row.id, row.bytes);
    }
  }
  return record;
}

/** 模拟「pending 写了、第 1 行已写、其余没写」的半截现场（meta 还是 baseRevision）。 */
export function writePendingHalf(repo, cfg) {
  return writePending(repo, { ...cfg, writeRows: true });
}
