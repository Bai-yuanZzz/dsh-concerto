/**
 * #292 记忆块写侧持久化 lib/memory-blocks-store.js：
 * 幂等写、I1 无正文、I2 索引/terms 可重建、I6 同根与 logPath 绝对化、bytes/sha256 同源、CLI 入口。
 * 只跑：node --test test/memory-blocks-store.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { project, resolveArchiveRoot } from '../lib/memory-blocks.js';
import { writeProjection, rebuild, readSessionLog, demo } from '../lib/memory-blocks-store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const storeScript = path.resolve(here, '../lib/memory-blocks-store.js');
const SECRET = '机密正文_绝不落盘_9f3c';

function ev(seq, type, extra = {}) {
  return { seq, ts: '2026-12-15T10:00:00.000Z', type, issue: '292', sid: 's-1', ...extra };
}

function fixture() {
  return [
    ev(1, 'user/message', { terms: ['alpha'], data: { message: { content: [{ type: 'text', text: SECRET }] } } }),
    ev(2, 'assistant/message', {
      ts: '2026-12-15T10:00:01.000Z',
      data: { message: { content: [{ type: 'reasoning', text: `想 ${SECRET}` }, { type: 'text', text: `答 ${SECRET}` }, { type: 'tool-call', id: 'call_1', name: 'pwsh', arguments: '{}' }] } },
    }),
    ev(3, 'tool/call', { ts: '2026-12-15T10:00:02.000Z', turn: 1, step: 1, callId: 'call_1', tool: 'pwsh' }),
    ev(4, 'tool/result', { ts: '2026-12-15T10:00:03.000Z', turn: 1, step: 1, callId: 'call_1', tool: 'pwsh', len: 100, terms: ['beta'], data: { content: `${SECRET}${'z'.repeat(60)}` } }),
    { seq: 5, ts: '2026-12-15T10:05:00.000Z', type: 'user/message', issue: '293', sid: 's-2', terms: ['gamma'], data: { message: { content: [{ type: 'text', text: SECRET }] } } },
  ];
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) walk(file, out);
    else out.push(file);
  }
  return out;
}

function snapshot(root) {
  const out = {};
  for (const file of walk(root)) out[path.relative(root, file).replace(/\\/g, '/')] = readFileSync(file, 'utf8');
  return out;
}

function withTmp(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cs-mem-store-test-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('① 同输入写两次幂等：块文件与 index 逐字节一致，无重复追加', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  const events = fixture();
  writeProjection(main, events, { logPath: log });
  const root = resolveArchiveRoot(main);
  const first = snapshot(root);
  writeProjection(main, events, { logPath: log });
  const second = snapshot(root);
  assert.deepEqual(second, first, '两次落盘逐字节相同');
  assert.ok(first['index.jsonl'], 'index.jsonl 存在');
  const lines = first['index.jsonl'].trim().split('\n');
  assert.equal(lines.length, project(fixture().map((e) => ({ ...e, logPath: log }))).index.length, '索引行数不翻倍');
  assert.equal(new Set(lines.map((l) => JSON.parse(l).block)).size, lines.length, '同一 block 不重复出现');
  for (const rel of Object.keys(first)) {
    if (rel.startsWith('blocks/')) assert.ok(rel.endsWith('.jsonl'), `${rel} 是块文件`);
  }
}));

test('② 块文件/索引/terms 不含正文（I1：只有 seq 引用、结构化列与统计）', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  writeProjection(main, fixture(), { logPath: log });
  const root = resolveArchiveRoot(main);
  const files = snapshot(root);
  for (const [rel, text] of Object.entries(files)) {
    assert.equal(text.includes(SECRET), false, `${rel} 不得含正文`);
  }
  for (const rel of Object.keys(files).filter((r) => r.startsWith('blocks/'))) {
    for (const line of files[rel].trim().split('\n')) {
      const row = JSON.parse(line);
      assert.ok(Object.hasOwn(row, 'refs') && row.refs.seq !== undefined, '块行必须有 seq 引用');
      for (const k of ['content', 'text', 'body', 'arguments', 'preview']) {
        assert.equal(Object.hasOwn(row, k), false, `块行不得含 ${k}`);
        assert.equal(Object.hasOwn(row.columns ?? {}, k), false, `columns 不得含 ${k}`);
      }
    }
  }
  assert.ok(files['terms/index.json'], 'terms 派生文件存在');
}));

test('③ 删 index / 删 terms 后 rebuild 逐字节相同（I2）', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  writeProjection(main, fixture(), { logPath: log });
  const root = resolveArchiveRoot(main);
  const first = snapshot(root);

  rmSync(path.join(root, 'index.jsonl'), { force: true });
  rebuild(root);
  assert.deepEqual(snapshot(root), first, '删 index 后重建逐字节相同');

  rmSync(path.join(root, 'terms', 'index.json'), { force: true });
  rebuild(root);
  assert.deepEqual(snapshot(root), first, '删 terms 后重建逐字节相同');

  rmSync(path.join(root, 'index.jsonl'), { force: true });
  rmSync(path.join(root, 'terms', 'index.json'), { force: true });
  rebuild(root);
  assert.deepEqual(snapshot(root), first, 'index 与 terms 都删后重建逐字节相同');
}));

test('④ I6：写侧 cwd 在副本、root 主仓时同根；logPath 绝对化', () => withTmp((main) => {
  const wt = path.join(main, '.Concerto', 'worktrees', 'issue-292');
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  const fromWorktree = writeProjection({ cwd: wt, root: main }, fixture(), { logPath: log });
  assert.equal(fromWorktree.root, resolveArchiveRoot({ cwd: wt }));
  assert.equal(fromWorktree.root, resolveArchiveRoot({ cwd: main, root: main }));
  const first = snapshot(fromWorktree.root);
  const fromMain = writeProjection(main, fixture(), { logPath: log });
  assert.equal(fromMain.root, fromWorktree.root, '两种入参落点一致');
  assert.deepEqual(snapshot(fromMain.root), first, '同一 archive 树逐字节一致');

  const rows = [];
  for (const rel of Object.keys(first).filter((r) => r.startsWith('blocks/'))) {
    for (const line of first[rel].trim().split('\n')) rows.push(JSON.parse(line));
  }
  const entries = first['index.jsonl'].trim().split('\n').map((l) => JSON.parse(l));
  const isAbs = (p) => p.startsWith('/') || /^[A-Za-z]:\//.test(p);
  assert.ok(entries.length > 0 && rows.length > 0);
  for (const x of entries) assert.ok(isAbs(x.logPath), `index.logPath 应绝对化: ${x.logPath}`);
  for (const r of rows) assert.ok(isAbs(r.refs.logPath), `row.refs.logPath 应绝对化: ${r.refs.logPath}`);

  // 传入相对 logPath 也由 project() 绝对化（前导 /），且不产生反斜杠。
  const rel = writeProjection(path.join(main, 'other-root'), fixture(), { logPath: 'sessions/relative.jsonl' });
  const relEntry = rel.index[0];
  assert.ok(isAbs(relEntry.logPath) && !relEntry.logPath.includes('\\'), `相对 logPath 应绝对化: ${relEntry.logPath}`);
}));

test('⑤ bytes/sha256 与 project() 输出一致且可按盘上块字节复算', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  const events = fixture();
  const res = writeProjection(main, events, { logPath: log });
  const root = resolveArchiveRoot(main);
  const expected = project(events.map((e) => ({ ...e, logPath: log })));
  assert.deepEqual(res.index, expected.index, '索引项与 project().index 一致');
  for (const entry of res.index) {
    const file = path.join(root, entry.path);
    const bytes = readFileSync(file);
    assert.equal(entry.bytes, bytes.length, `${entry.block} bytes 与盘上文件字节数一致`);
    assert.equal(entry.sha256, createHash('sha256').update(bytes).digest('hex'), `${entry.block} sha256 可复算`);
    const lines = bytes.toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    const block = expected.blocks.find((b) => b.block === entry.block);
    assert.deepEqual(lines, block.rows, '块文件行与 project().blocks rows 一致');
    assert.equal(entry.count, lines.length);
  }
}));

test('⑥ CLI：--sync 宿主日志（明文与 zstd）落盘、--rebuild 重建、demo 自检可跑', () => withTmp((main) => {
  const events = fixture();
  const jsonl = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
  const plainLog = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  const zstdLog = `${plainLog}.zstd`;
  const raw = `${main}/plain`;
  mkdirSync(path.dirname(plainLog), { recursive: true });
  writeFileSync(plainLog, jsonl, 'utf8');
  if (typeof zlib.zstdCompressSync === 'function') writeFileSync(zstdLog, zlib.zstdCompressSync(Buffer.from(jsonl, 'utf8')));

  const syncPlain = spawnSync(process.execPath, [storeScript, '--sync', plainLog, '--root', main], { encoding: 'utf8', cwd: main });
  assert.equal(syncPlain.status, 0, `--sync 明文失败: ${syncPlain.stderr}`);
  const plainRoot = resolveArchiveRoot(main);
  const plainSnap = snapshot(plainRoot);
  assert.ok(plainSnap['index.jsonl'] && Object.keys(plainSnap).some((r) => r.startsWith('blocks/')), 'CLI 落盘块与索引');

  // 与直接调用 writeProjection 的结果一致。
  const directRoot = path.join(raw, 'direct');
  writeProjection(directRoot, events, { logPath: plainLog });
  const directSnap = snapshot(resolveArchiveRoot(directRoot));
  // logPath 不同（归档根不同不影响 logPath，相同绝对路径），可逐字节比较。
  assert.deepEqual(plainSnap, directSnap, 'CLI --sync 与 writeProjection 输出逐字节一致');

  if (existsSync(zstdLog)) {
    assert.equal(readSessionLog(zstdLog).length, events.length, 'zstd 解压读取事件数一致');
    const other = path.join(raw, 'zstd');
    const r = spawnSync(process.execPath, [storeScript, '--sync', zstdLog, '--root', other], { encoding: 'utf8', cwd: main });
    assert.equal(r.status, 0, `--sync zstd 失败: ${r.stderr}`);
    writeProjection(path.join(raw, 'zstd-direct'), events, { logPath: zstdLog });
    assert.deepEqual(
      snapshot(resolveArchiveRoot(other)),
      snapshot(resolveArchiveRoot(path.join(raw, 'zstd-direct'))),
      'zstd 日志输出与同一 logPath 的直接投影一致',
    );
  }

  // 删 index 后走 CLI --rebuild
  rmSync(path.join(plainRoot, 'index.jsonl'), { force: true });
  const rb = spawnSync(process.execPath, [storeScript, '--rebuild', main], { encoding: 'utf8', cwd: main });
  assert.equal(rb.status, 0, `--rebuild 失败: ${rb.stderr}`);
  assert.deepEqual(snapshot(plainRoot), plainSnap, 'CLI --rebuild 后逐字节一致');

  const demoRun = spawnSync(process.execPath, [storeScript], { encoding: 'utf8', cwd: main });
  assert.equal(demoRun.status, 0, `demo 失败: ${demoRun.stderr}`);
  assert.equal(demo(), 'OK (I1/I2/I6)');
}));

test('⑦ 重建后旧投影多余的块文件被清掉，rebuild 只认现存块', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  writeProjection(main, fixture(), { logPath: log });
  const root = resolveArchiveRoot(main);
  const only292 = fixture().filter((e) => e.issue === '292');
  writeProjection(main, only292, { logPath: log });
  const snap = snapshot(root);
  assert.equal(Object.keys(snap).filter((r) => r.startsWith('blocks/')).length, 1, '只剩 i-292 一块');
  rebuild(root);
  assert.deepEqual(snapshot(root), snap, '清理后 rebuild 仍幂等');
}));
