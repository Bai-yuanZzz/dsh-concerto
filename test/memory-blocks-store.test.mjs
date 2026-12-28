/**
 * #292 记忆块写侧持久化 lib/memory-blocks-store.js：
 * 幂等写、I1 无正文、I2 索引/terms 可重建、I6 同根与 logPath 绝对化、bytes/sha256 同源、CLI 入口。
 * 只跑：node --test test/memory-blocks-store.test.mjs
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { project, resolveArchiveRoot } from '../lib/memory-blocks.js';
import { writeProjection, rebuild, readSessionLog, demo, projectHostSessionLog, sessionProjectionNeeded } from '../lib/memory-blocks-store.js';
import { loadArchive, queryMemoryBlocks, readEventBySeq } from '../lib/memory-blocks-read.js';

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
    if (rel.startsWith('blocks/')) assert.ok(rel.endsWith('.jsonl') || rel.endsWith('.meta.json'), `${rel} 是块文件或旁注`);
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
  for (const rel of Object.keys(files).filter((r) => r.startsWith('blocks/') && r.endsWith('.jsonl'))) {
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
  for (const rel of Object.keys(first).filter((r) => r.startsWith('blocks/') && r.endsWith('.jsonl'))) {
    for (const line of first[rel].trim().split('\n')) rows.push(JSON.parse(line));
  }
  const entries = first['index.jsonl'].trim().split('\n').map((l) => JSON.parse(l));
  const isAbs = (p) => p.startsWith('/') || /^[A-Za-z]:\//.test(p);
  assert.ok(entries.length > 0 && rows.length > 0);
  for (const x of entries) assert.ok(isAbs(x.logPath), `index.logPath 应绝对化: ${x.logPath}`);
  for (const r of rows) assert.ok(isAbs(r.refs.logPath), `row.refs.logPath 应绝对化: ${r.refs.logPath}`);

  // 传入相对 logPath 由写侧先按 cwd resolve 成真实绝对路径，且不产生反斜杠。
  const rel = writeProjection(path.join(main, 'other-root'), fixture(), { logPath: 'sessions/relative.jsonl' });
  const relEntry = rel.index[0];
  const expectedRel = path.resolve('sessions/relative.jsonl').replace(/\\/g, '/');
  assert.equal(relEntry.logPath, expectedRel, `相对 logPath 应先 resolve: ${relEntry.logPath}`);
  assert.ok(isAbs(relEntry.logPath) && !relEntry.logPath.includes('\\'), `logPath 应绝对且无反斜杠: ${relEntry.logPath}`);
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
  assert.equal(Object.keys(snap).filter((r) => r.startsWith('blocks/') && r.endsWith('.jsonl')).length, 1, '只剩 i-292 一块');
  rebuild(root);
  assert.deepEqual(snapshot(root), snap, '清理后 rebuild 仍幂等');
}));

test('⑧ 宿主日志 schema：time(ms)→ts、会话 id→sid，块落正确月份', () => withTmp((main) => {
  const sid = 'cs-host-292';
  const log = path.join(main, '.dsh', 'sessions', 'ws-a', sid, 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const t0 = Date.parse('2026-12-15T10:00:00.000Z');
  const events = [
    { type: 'session', version: 4, id: sid, createdAt: t0 },
    { type: 'user/message', seq: 10, time: t0, data: { content: [{ type: 'text', text: SECRET }] } },
    { type: 'assistant/message', seq: 18, time: t0 + 1000, data: { message: { content: [{ type: 'text', text: `答 ${SECRET}` }, { type: 'tool-call', id: 'call_1', name: 'pwsh', arguments: '{}' }] } } },
    { type: 'tool/result', seq: 22, time: t0 + 2000, data: { message: { toolCallId: 'call_1', content: [{ type: 'text', text: SECRET }] } } },
  ];
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const r = spawnSync(process.execPath, [storeScript, '--sync', log, '--root', main], { encoding: 'utf8', cwd: main });
  assert.equal(r.status, 0, `--sync 宿主日志失败: ${r.stderr}`);
  const root = resolveArchiveRoot(main);
  const snap = snapshot(root);
  const entries = snap['index.jsonl'].trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(entries.length, 1);
  const e0 = entries[0];
  assert.equal(e0.block, `s-${sid}:202612`, 'scope 取会话 id、period 取 time 落月');
  assert.equal(e0.from, new Date(t0).toISOString(), 'from 非空且来自 time');
  assert.equal(e0.to, new Date(t0 + 2000).toISOString(), 'to 来自 time');
  assert.ok(e0.logPath.startsWith('/') || /^[A-Za-z]:\//.test(e0.logPath), 'logPath 绝对');
  for (const text of Object.values(snap)) assert.equal(text.includes(SECRET), false, '宿主日志也不得把正文写进块');
}));

test('⑨ issue/sid 注入 .. 的块路径被拒，archive 根外不落文件', () => withTmp((main) => {
  const events = [
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '../../../../evil-292', sid: 's-1' },
  ];
  assert.throws(
    () => writeProjection(main, events, { logPath: path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl') }),
    (err) => err && err.code === 'BLOCK_PATH_ESCAPE',
    '越界块路径应被拒绝',
  );
  assert.equal(existsSync(path.join(resolveArchiveRoot(main), 'index.jsonl')), false, '拒绝前不写任何投影产物');
  assert.equal(existsSync(path.join(main, '.Concerto', 'memory', 'evil-292')), false, 'archive 根外不落文件');
}));

test('⑩ rebuild 从旁注恢复 unknownTypeCount/hintSkipped/carryIn/carryOut（删 index+terms 后字节一致）', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  const base = (seq, ts, type, extra = {}) => ({ seq, ts, type, issue: '292', sid: 's-1', ...extra });
  const events = [
    base(1, '2026-11-30T23:50:00.000Z', 'user/message'),
    base(2, '2026-12-01T00:10:00.000Z', 'user/message'),
    base(3, '2026-12-01T00:11:00.000Z', 'unknown/thing'),
    base(4, '2026-12-01T00:12:00.000Z', 'user/message', { derived: true }),
  ];
  const res = writeProjection(main, events, { logPath: log });
  const root = resolveArchiveRoot(main);
  const byBlock = Object.fromEntries(res.index.map((e) => [e.block, e]));
  const nov = byBlock['i-292:202611'];
  const dec = byBlock['i-292:202612'];
  assert.ok(nov && dec, '跨月两块');
  assert.equal(dec.unknownTypeCount, 1);
  assert.equal(dec.hintSkipped, 1);
  assert.equal(nov.carryOut.length, 1);
  assert.equal(dec.carryIn.length, 1);
  const first = snapshot(root);
  rmSync(path.join(root, 'index.jsonl'), { force: true });
  rmSync(path.join(root, 'terms', 'index.json'), { force: true });
  rebuild(root);
  assert.deepEqual(snapshot(root), first, '删 index+terms 后 rebuild 字节一致');
}));

test('⑪ 多会话日志同步互相保留：第二份日志不抹掉第一份的块与索引', () => withTmp((main) => {
  const t0 = Date.parse('2026-12-15T10:00:00.000Z');
  const writeLog = (sid) => {
    const file = path.join(main, '.dsh', 'sessions', 'ws-a', sid, 'session.v4.jsonl');
    mkdirSync(path.dirname(file), { recursive: true });
    const events = [
      { type: 'session', version: 4, id: sid, createdAt: t0 },
      { type: 'user/message', seq: 1, time: t0, data: { content: [{ type: 'text', text: `正文 ${sid}` }] } },
    ];
    writeFileSync(file, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    return file;
  };
  const logA = writeLog('cs-a');
  const logB = writeLog('cs-b');
  writeProjection(main, readSessionLog(logA), { logPath: logA });
  const root = resolveArchiveRoot(main);
  writeProjection(main, readSessionLog(logB), { logPath: logB });
  const snap = snapshot(root);
  const entries = snap['index.jsonl'].trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(entries.map((e) => e.block).sort(), ['s-cs-a:202612', 's-cs-b:202612']);
  assert.ok(snap['blocks/s-cs-a/202612.jsonl'] && snap['blocks/s-cs-b/202612.jsonl'], '两份日志的块都在');
  rebuild(root);
  assert.deepEqual(snapshot(root), snap, '合并后 rebuild 仍字节一致');
  writeProjection(main, readSessionLog(logA), { logPath: logA });
  assert.deepEqual(snapshot(root), snap, '重同步 A 幂等且保留 B');
}));

test('⑫ 坏索引行/读错拒绝覆盖：上抛且 index/terms/块原样；ENOENT 正常走空', () => withTmp((main) => {
  const logA = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  writeProjection(main, fixture(), { logPath: logA });
  const root = resolveArchiveRoot(main);
  const indexPath = path.join(root, 'index.jsonl');
  const termsPath = path.join(root, 'terms', 'index.json');
  const good = readFileSync(indexPath, 'utf8');
  const termsBefore = readFileSync(termsPath, 'utf8');
  const blockFiles = () => Object.keys(snapshot(root)).filter((r) => r.startsWith('blocks/'));
  const blocksBefore = blockFiles();

  writeFileSync(indexPath, `${good}{broken\n`, 'utf8');
  const corrupted = readFileSync(indexPath, 'utf8');
  assert.throws(
    () => writeProjection(
      main,
      fixture().map((e) => ({ ...e, issue: '999', seq: (e.seq ?? 0) + 100 })),
      { logPath: path.join(main, '.dsh', 'sessions', 's-2', 'session.v4.jsonl') },
    ),
    (err) => err && err.code === 'INDEX_CORRUPT',
    '坏 JSON 行应抛 INDEX_CORRUPT',
  );
  assert.equal(readFileSync(indexPath, 'utf8'), corrupted, '坏索引原样不被覆盖');
  assert.equal(readFileSync(termsPath, 'utf8'), termsBefore, 'terms 原样不动');
  assert.deepEqual(blockFiles(), blocksBefore, '不写新块');

  // 读错误（非 ENOENT）：把 index.jsonl 做成目录 → 读盘错误上抛，不吞成空索引再覆盖。
  const main2 = path.join(main, 'readerr');
  const root2 = resolveArchiveRoot(main2);
  mkdirSync(path.join(root2, 'index.jsonl'), { recursive: true });
  assert.throws(
    () => writeProjection(main2, fixture(), { logPath: path.join(main2, '.dsh', 'sessions', 's-1', 'session.v4.jsonl') }),
    (err) => err && err.code && err.code !== 'ENOENT' && err.code !== 'INDEX_CORRUPT',
    '读错误应上抛而非吞成空索引',
  );
  assert.ok(statSync(path.join(root2, 'index.jsonl')).isDirectory(), 'index 原样保留');
  assert.equal(existsSync(path.join(root2, 'terms', 'index.json')), false, '拒绝时不写 terms');

  // ENOENT：归档尚无索引，走空正常投影。
  const fresh = writeProjection(path.join(main, 'fresh'), fixture(), { logPath: logA });
  assert.ok(fresh.index.length > 0, 'ENOENT 按空索引正常投影');
}));

test('⑬ 同一 logPath 再同步产出 0 块：清该 logPath 名下旧块/旁注/索引项，别家保留', () => withTmp((main) => {
  const logA = path.join(main, '.dsh', 'sessions', 'ws-a', 'cs-a', 'session.v4.jsonl');
  const logB = path.join(main, '.dsh', 'sessions', 'ws-a', 'cs-b', 'session.v4.jsonl');
  const t0 = '2026-12-15T10:00:00.000Z';
  const evs = (issue, term) => [{ seq: 1, ts: t0, type: 'user/message', issue, sid: 's-1', terms: [term] }];
  const readEntries = (root) => readFileSync(path.join(root, 'index.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  writeProjection(main, evs('292', 'alpha'), { logPath: logA });
  writeProjection(main, evs('293', 'beta'), { logPath: logB });
  const root = resolveArchiveRoot(main);

  writeProjection(main, [], { logPath: logA });
  let snap = snapshot(root);
  assert.deepEqual(readEntries(root).map((e) => e.block), ['i-293:202612'], 'A 索引项清除、B 保留');
  assert.equal(Object.keys(snap).some((r) => r.startsWith('blocks/i-292/')), false, 'A 的块与旁注都清除');
  assert.ok(existsSync(path.join(root, 'blocks/i-293/202612.jsonl')), 'B 的块保留');
  assert.equal(snap['terms/index.json'].includes('alpha'), false, 'A 的 terms 清除');
  assert.equal(snap['terms/index.json'].includes('beta'), true, 'B 的 terms 保留');

  // 事件全被拒（无块产出）同样按 logPath 归属清理。
  writeProjection(main, evs('292', 'alpha'), { logPath: logA });
  writeProjection(main, [{ seq: 9, ts: t0, type: 'request/header', issue: '292' }], { logPath: logA });
  snap = snapshot(root);
  assert.deepEqual(readEntries(root).map((e) => e.block), ['i-293:202612'], '全被拒也清 A');
  assert.ok(snap['terms/index.json'].includes('beta'), 'B 仍保留');
  rebuild(root);
  assert.deepEqual(snapshot(root), snap, '清理后 rebuild 一致');
}));

test('⑭ 两个子进程并发 --sync 不同 logPath：两份索引项/块/terms 都在（跨进程锁）', async () => {
  const run = (log, root) => new Promise((resolve) => {
    const child = spawn(process.execPath, [storeScript, '--sync', log, '--root', root], { cwd: root });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, err }));
  });
  for (let round = 0; round < 3; round += 1) {
    const dir = mkdtempSync(path.join(tmpdir(), 'cs-mem-store-conc-'));
    try {
      const t0 = Date.parse('2026-12-15T10:00:00.000Z');
      const writeLog = (sid, term) => {
        const file = path.join(dir, '.dsh', 'sessions', 'ws-a', sid, 'session.v4.jsonl');
        mkdirSync(path.dirname(file), { recursive: true });
        const events = [
          { type: 'session', version: 4, id: sid, createdAt: t0 },
          { type: 'user/message', seq: 1, time: t0, issue: '292', sid, terms: [term], data: { content: [{ type: 'text', text: '正文' }] } },
        ];
        writeFileSync(file, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
        return file;
      };
      const logA = writeLog('cs-a', 'alpha');
      const logB = writeLog('cs-b', 'beta');
      const [ra, rb] = await Promise.all([run(logA, dir), run(logB, dir)]);
      assert.equal(ra.code, 0, `A 并发 sync 失败: ${ra.err}`);
      assert.equal(rb.code, 0, `B 并发 sync 失败: ${rb.err}`);
      const root = resolveArchiveRoot(dir);
      const snap = snapshot(root);
      const entries = snap['index.jsonl'].trim().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual(
        entries.map((e) => e.logPath).sort(),
        [logA.replace(/\\/g, '/'), logB.replace(/\\/g, '/')].sort(),
        '两进程各自的索引项都在',
      );
      assert.equal(Object.keys(snap).filter((r) => r.startsWith('blocks/') && r.endsWith('.jsonl')).length, 2, '两份块文件都在');
      assert.ok(snap['terms/index.json'].includes('alpha') && snap['terms/index.json'].includes('beta'), 'terms 两份都在');
      rebuild(root);
      assert.deepEqual(snapshot(root), snap, '并发合并后 rebuild 一致');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 锁原语实测：.archive.lock 被占时子进程的读-改-写必须等锁，释放后才落盘。
  const dir2 = mkdtempSync(path.join(tmpdir(), 'cs-mem-store-lock-'));
  try {
    const log = path.join(dir2, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, `${JSON.stringify({ seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '292', sid: 's-1' })}\n`, 'utf8');
    const root2 = resolveArchiveRoot(dir2);
    const lockDir = path.join(root2, '.archive.lock');
    mkdirSync(lockDir, { recursive: true });
    const child = spawn(process.execPath, [storeScript, '--sync', log, '--root', dir2], { cwd: dir2 });
    let childErr = '';
    child.stderr.on('data', (d) => { childErr += d; });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(existsSync(path.join(root2, 'index.jsonl')), false, '持锁期间子进程不得落盘');
    rmSync(lockDir, { recursive: true, force: true });
    const code = await new Promise((r) => child.on('close', r));
    assert.equal(code, 0, `释放锁后 sync 成功：${childErr}`);
    assert.ok(existsSync(path.join(root2, 'index.jsonl')), '释放后落盘');
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('⑮ 同 scope×period 不同 logPath 共存：后到块路径/块 id 带归属短哈希，顺序无关且 rebuild 一致', () => withTmp((main) => {
  const t0 = '2026-12-15T10:00:00.000Z';
  const logA = path.join(main, '.dsh', 'sessions', 'ws-a', 'cs-a', 'session.v4.jsonl');
  const logB = path.join(main, '.dsh', 'sessions', 'ws-a', 'cs-b', 'session.v4.jsonl');
  const eventsA = [{ seq: 1, ts: t0, type: 'user/message', issue: '292', sid: 'cs-a', terms: ['alpha'] }];
  const eventsB = [{ seq: 1, ts: t0, type: 'user/message', issue: '292', sid: 'cs-b', terms: ['beta'] }];
  const orders = [['ab', [[logA, eventsA], [logB, eventsB]]], ['ba', [[logB, eventsB], [logA, eventsA]]]];
  for (const [tag, order] of orders) {
    const base = path.join(main, `order-${tag}`);
    const root = resolveArchiveRoot(base);
    for (const [log, evs] of order) writeProjection(base, evs, { logPath: log });
    let snap = snapshot(root);
    const readEntries = () => readFileSync(path.join(root, 'index.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const entries = readEntries();
    assert.equal(entries.length, 2, `${tag}: 两份索引项都在`);
    assert.equal(new Set(entries.map((e) => e.block)).size, 2, `${tag}: 块 id 不冲突`);
    assert.equal(new Set(entries.map((e) => e.path)).size, 2, `${tag}: 块路径不冲突`);
    assert.equal(entries.filter((e) => /~\w+$/.test(e.block)).length, 1, `${tag}: 一份留原名、一份带归属短哈希`);
    assert.equal(Object.keys(snap).filter((r) => r.startsWith('blocks/') && r.endsWith('.jsonl')).length, 2, `${tag}: 两份块文件都在`);
    assert.ok(snap['terms/index.json'].includes('alpha') && snap['terms/index.json'].includes('beta'), `${tag}: terms 含两份日志`);
    for (const [log, evs] of order) writeProjection(base, evs, { logPath: log });
    assert.deepEqual(snapshot(root), snap, `${tag}: 重同步幂等`);
    rmSync(path.join(root, 'index.jsonl'), { force: true });
    rmSync(path.join(root, 'terms', 'index.json'), { force: true });
    rebuild(root);
    assert.deepEqual(snapshot(root), snap, `${tag}: 删 index+terms 后 rebuild 逐字节一致`);
  }
}));

test('⑯ 多帧 zstd 尾帧半写：完整帧事件照常读回并落盘；单帧截断明确上抛且不落盘半行垃圾', () => withTmp((main) => {
  assert.equal(typeof zlib.zstdCompressSync, 'function', 'Node 需支持 zstd（测试前提）');
  const sid = 'cs-multi-292';
  const log = path.join(main, '.dsh', 'sessions', 'ws-a', sid, 'session.v4.jsonl.zstd');
  mkdirSync(path.dirname(log), { recursive: true });
  const t0 = Date.parse('2026-12-15T10:00:00.000Z');
  const frame1 = [
    { type: 'session', version: 4, id: sid, createdAt: t0 },
    { type: 'user/message', seq: 1, time: t0, data: { content: [{ type: 'text', text: SECRET }] } },
    { type: 'assistant/message', seq: 2, time: t0 + 1000, data: { message: { content: [{ type: 'text', text: `答 ${SECRET}` }, { type: 'tool-call', id: 'call_1', name: 'pwsh', arguments: '{}' }] } } },
  ];
  const frame2 = [
    { type: 'user/message', seq: 3, time: t0 + 2000, data: { content: [{ type: 'text', text: SECRET }] } },
    { type: 'user/message', seq: 4, time: t0 + 3000, data: { content: [{ type: 'text', text: SECRET }] } },
  ];
  const z = (list) => zlib.zstdCompressSync(Buffer.from(`${list.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8'));
  const b1 = z(frame1);
  const b2 = z(frame2);
  writeFileSync(log, Buffer.concat([b1, b2.subarray(0, b2.length - 3)]));

  const events = readSessionLog(log);
  assert.deepEqual(events.filter((e) => e.seq !== undefined).map((e) => e.seq), [1, 2], '完整帧事件全部读回，半写尾帧丢弃');
  assert.equal(events.length, 3, 'session 头 + 完整帧两条事件');

  const root = resolveArchiveRoot(main);
  writeProjection(main, events, { logPath: log });
  const snap = snapshot(root);
  const rows = Object.keys(snap)
    .filter((rel) => rel.startsWith('blocks/') && rel.endsWith('.jsonl'))
    .flatMap((rel) => snap[rel].trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  const seqs = rows.map((r) => r.refs?.seq);
  assert.ok(seqs.includes(1) && seqs.includes(2), '完整帧事件进入块');
  assert.equal(seqs.includes(3) || seqs.includes(4), false, '半写尾帧事件不落盘');
  for (const text of Object.values(snap)) assert.equal(text.includes(SECRET), false, '不落正文');

  // CLI --sync 走同一路径：坏尾帧不拖垮整份日志，产物与直接投影逐字节一致。
  const cliRoot = path.join(main, 'cli-root');
  const r = spawnSync(process.execPath, [storeScript, '--sync', log, '--root', cliRoot], { encoding: 'utf8', cwd: main });
  assert.equal(r.status, 0, `--sync 多帧坏尾日志失败: ${r.stderr}`);
  assert.deepEqual(snapshot(resolveArchiveRoot(cliRoot)), snap, 'CLI 多帧坏尾日志输出与直接投影一致');

  // 纯截断帧（没有任何完整帧）：明确上抛；sync 非 0 退出且不写块/索引。
  const badLog = path.join(main, '.dsh', 'sessions', 'ws-a', 'cs-trunc-292', 'session.v4.jsonl.zstd');
  mkdirSync(path.dirname(badLog), { recursive: true });
  writeFileSync(badLog, b1.subarray(0, b1.length - 3));
  assert.throws(() => readSessionLog(badLog), /no complete frame|zstd decompress failed/, '纯截断帧明确上抛');
  const badRoot = path.join(main, 'trunc-root');
  const rb = spawnSync(process.execPath, [storeScript, '--sync', badLog, '--root', badRoot], { encoding: 'utf8', cwd: main });
  assert.notEqual(rb.status, 0, '纯截断帧 --sync 明确失败');
  assert.equal(existsSync(path.join(resolveArchiveRoot(badRoot), 'index.jsonl')), false, '失败时不落盘块/索引');
}));

test('⑰ 同批一块因路径冲突改名：未改名块的 carry 指针同步指向新 id，与盘上 meta/index 一致', () => withTmp((main) => {
  const logA = path.join(main, '.dsh', 'sessions', 'ws-a', 'cs-a', 'session.v4.jsonl');
  const logB = path.join(main, '.dsh', 'sessions', 'ws-a', 'cs-b', 'session.v4.jsonl');
  const ev = (seq, ts, sid) => ({ seq, ts, type: 'user/message', issue: '292', sid });
  writeProjection(main, [ev(1, '2026-12-15T10:00:00.000Z', 'cs-a')], { logPath: logA });
  const res = writeProjection(main, [
    ev(1, '2026-11-30T23:50:00.000Z', 'cs-b'),
    ev(2, '2026-12-01T00:10:00.000Z', 'cs-b'),
  ], { logPath: logB });

  const nov = res.blocks.find((b) => b.block === 'i-292:202611');
  const dec = res.blocks.find((b) => b.block.startsWith('i-292:202612'));
  assert.ok(nov && dec, '同批产出跨月两块');
  assert.notEqual(dec.block, 'i-292:202612', '202612 与已有块路径冲突被改名');
  assert.equal(nov.carryOut.length, 1);
  assert.equal(nov.carryOut[0].block, dec.block, '未改名块的 carryOut 指向改名后的 id');
  assert.equal(dec.carryIn[0].block, nov.block, '改名块的 carryIn 指向未改名块');

  const root = resolveArchiveRoot(main);
  const entries = readFileSync(path.join(root, 'index.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const diskNov = entries.find((e) => e.block === nov.block);
  const diskDec = entries.find((e) => e.block === dec.block);
  assert.ok(diskNov && diskDec, '盘上 index 有这两块');
  assert.deepEqual(nov.carryOut, diskNov.carryOut, '返回块与盘上 index 的 carryOut 一致');
  assert.deepEqual(dec.carryIn, diskDec.carryIn, '返回块与盘上 index 的 carryIn 一致');
  const metaNov = JSON.parse(readFileSync(path.join(root, 'blocks/i-292/202611.meta.json'), 'utf8'));
  assert.deepEqual(metaNov.carryOut, diskNov.carryOut, '返回块与盘上 meta 的 carryOut 一致');
  assert.equal(metaNov.carryOut[0].block, diskDec.block);

  const snap = snapshot(root);
  rebuild(root);
  assert.deepEqual(snapshot(root), snap, '改名后 rebuild 逐字节一致');
}));

test('⑰ #318 projectHostSessionLog：按 DSH_HOME 定位会话日志投影；NO_LOG 跳过；sessionProjectionNeeded 识别缺索引/缺 logPath/过期', () => withTmp((main) => {
  const home = path.join(main, '.dsh-home');
  const sid = 's-318';
  const dir = path.join(home, 'sessions', 'ws', `session-${sid}`);
  mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'session.v4.jsonl');
  writeFileSync(log, `${fixture().map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    assert.equal(projectHostSessionLog(main, 'no-such-sid-318').skipped, 'NO_LOG', '缺日志不是错误');
    assert.equal(sessionProjectionNeeded(main, log), true, '无索引 → 需投影');
    const r = projectHostSessionLog(main, sid);
    assert.equal(r.ok, true);
    assert.equal(r.logPath, path.resolve(log).replace(/\\/g, '/'));
    assert.ok(r.index > 0);
    const root = resolveArchiveRoot(main);
    const indexText = readFileSync(path.join(root, 'index.jsonl'), 'utf8');
    assert.ok(indexText.includes(path.resolve(log).replace(/\\/g, '/')), '索引登记了绝对 logPath');
    assert.equal(indexText.includes(SECRET), false, 'I1：索引不含正文');
    assert.equal(sessionProjectionNeeded(main, log), false, '刚投影 → 不需再投影');

    // 宿主日志比索引新 → 过期，需要补投影
    const future = new Date(Date.now() + 5000);
    utimesSync(log, future, future);
    assert.equal(sessionProjectionNeeded(main, log), true, '日志更新后 → 过期需重投影');

    // 索引缺该 logPath → 需要投影
    const otherLog = path.join(dir, 'other.log');
    assert.equal(sessionProjectionNeeded(main, otherLog), true, '索引缺该 logPath → 需投影');
  } finally {
    if (before === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = before;
  }
}));

test('⑱ #318 投影入口拒绝路径穿越 sid：不定位/不投影/不写索引，正常 sid 回归', () => withTmp((main) => {
  const home = path.join(main, 'home');
  mkdirSync(path.join(home, 'sessions', 'ws'), { recursive: true });
  // 旧实现下 ../../../outside 从 home/sessions/ws 上三级 = main/outside
  const outsideDir = path.join(main, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(path.join(outsideDir, 'session.v4.jsonl'), `${fixture().map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const goodDir = path.join(home, 'sessions', 'ws', 'session-good');
  mkdirSync(goodDir, { recursive: true });
  writeFileSync(path.join(goodDir, 'session.v4.jsonl'), `${fixture().map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    for (const bad of ['../../../outside', '..\\..\\..\\outside', 'a/b', outsideDir, '..']) {
      assert.throws(() => projectHostSessionLog(main, bad), (err) => err?.code === 'INVALID_SID', `非法 sid 必须拒绝：${bad}`);
    }
    assert.equal(existsSync(path.join(resolveArchiveRoot(main), 'index.jsonl')), false, '非法 sid 不得写索引');
    const ok = projectHostSessionLog(main, 'good');
    assert.equal(ok.ok, true);
    assert.equal(ok.logPath, path.resolve(goodDir, 'session.v4.jsonl').replace(/\\/g, '/'));
  } finally {
    if (before === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = before;
  }
}));

test('⑲ #318 共享索引 mtime 不遮蔽单份日志：A 追加后 B 投影重写 index，A 仍判过期并补投影命中新事件', () => withTmp((main) => {
  const home = path.join(main, 'home');
  const writeHost = (sid, events) => {
    const dir = path.join(home, 'sessions', 'ws', `session-${sid}`);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session.v4.jsonl');
    writeFileSync(file, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    return file;
  };
  const mk = (sid, seq, text, term) => ({
    seq, ts: `2026-12-15T10:00:0${seq}.000Z`, type: 'user/message', issue: '318', sid, terms: [term],
    data: { message: { content: [{ type: 'text', text }] } },
  });
  const logA = writeHost('s-a', [mk('s-a', 1, 'first', 'firstterm')]);
  writeHost('s-b', [mk('s-b', 1, 'b', 'bterm')]);
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    projectHostSessionLog(main, 's-a');
    assert.equal(sessionProjectionNeeded(main, logA), false, 'A 刚投影 → 不需重投影');

    // A 追加新事件；把 A 的 mtime 设到过去，再由 B 投影重写共享 index（index 比 A 新）
    writeHost('s-a', [mk('s-a', 1, 'first', 'firstterm'), mk('s-a', 2, 'second', 'secondterm')]);
    const past = new Date(Date.now() - 2000);
    utimesSync(logA, past, past);
    projectHostSessionLog(main, 's-b');
    const root = resolveArchiveRoot(main);
    assert.ok(statSync(logA).mtimeMs <= statSync(path.join(root, 'index.jsonl')).mtimeMs, '夹具：共享 index 比 A 新');

    assert.equal(sessionProjectionNeeded(main, logA), true, '其他会话重写共享索引不得把 A 误判为最新');
    projectHostSessionLog(main, 's-a');
    assert.equal(sessionProjectionNeeded(main, logA), false, 'A 补投影后水位追上');
    const snapAfter = snapshot(root);
    projectHostSessionLog(main, 's-a');
    assert.deepEqual(snapshot(root), snapAfter, '重复投影逐字节幂等（含水位数）');
    const idxBefore = readFileSync(path.join(root, 'index.jsonl'), 'utf8');
    rmSync(path.join(root, '.projection-state.json'), { force: true });
    assert.equal(sessionProjectionNeeded(main, logA), true, '旧 archive 无水位 → 判 stale');
    projectHostSessionLog(main, 's-a');
    assert.equal(sessionProjectionNeeded(main, logA), false, '补投影后水位恢复');
    assert.equal(readFileSync(path.join(root, 'index.jsonl'), 'utf8'), idxBefore, '补水位不改变 index');
    const q = queryMemoryBlocks(main, { q: 'secondterm' });
    assert.ok(q.hits.some((x) => x.seq === 2), '补投影后新事件可查');
  } finally {
    if (before === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = before;
  }
}));


test('⑳ #318 水位随 rebuild 清理：已不在索引登记的 logPath 水位被清掉，在册日志水位保留', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  writeFileSync(log, `${fixture().map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeProjection(main, fixture(), { logPath: log });
  const root = resolveArchiveRoot(main);
  const stateFile = path.join(root, '.projection-state.json');
  const before = JSON.parse(readFileSync(stateFile, 'utf8'));
  const inIndex = Object.keys(before.logs);
  assert.equal(inIndex.length, 1, '投影后有一条日志水位');
  before.logs['ghost-log-key'] = { size: 1, mtimeMs: 1, seqMin: 1, seqMax: 1 };
  writeFileSync(stateFile, `${JSON.stringify(before)}\n`, 'utf8');

  rebuild(root);
  const after = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(Object.hasOwn(after.logs, 'ghost-log-key'), false, '未登记 logPath 的水位被清理');
  assert.deepEqual(Object.keys(after.logs), inIndex, '在册日志水位保留');
  assert.deepEqual(after.logs[inIndex[0]], before.logs[inIndex[0]], '在册日志水位内容不变');
}));


test('㉑ #318 projectHostSessionLog 不接受 opts.logPath 覆盖定位结果（跨平台绝对路径探针）', () => withTmp((main) => {
  const home = path.join(main, 'home');
  const sid = 's-318-override';
  const dir = path.join(home, 'sessions', 'ws', `session-${sid}`);
  mkdirSync(dir, { recursive: true });
  const realLog = path.join(dir, 'session.v4.jsonl');
  writeFileSync(realLog, `${fixture().map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const attacker = path.join(main, 'attacker', 'fake.jsonl');
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const res = projectHostSessionLog(main, sid, { logPath: attacker });
    const realAbs = path.resolve(realLog).replace(/\\/g, '/');
    const fakeAbs = path.resolve(attacker).replace(/\\/g, '/');
    assert.equal(res.logPath, realAbs, '定位结果不被 opts.logPath 覆盖');
    const root = resolveArchiveRoot(main);
    const idxText = readFileSync(path.join(root, 'index.jsonl'), 'utf8');
    assert.ok(idxText.includes(realAbs), '索引登记的是定位到的真实日志');
    assert.equal(idxText.includes(fakeAbs), false, '调用方给的 logPath 不得进索引');
    const state = JSON.parse(readFileSync(path.join(root, '.projection-state.json'), 'utf8'));
    assert.equal(Object.values(state.logs).some((w) => String(w?.path ?? '') === fakeAbs), false, '水位也不登记调用方路径');
  } finally {
    if (before === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = before;
  }
}));

test('㉒ #318 仅含元数据的日志也登记水位：投影后 sessionProjectionNeeded=false（不重复投影），可按完整范围 meta:true 回取', () => withTmp((main) => {
  const home = path.join(main, 'home');
  const sid = 's-meta318';
  const dir = path.join(home, 'sessions', 'ws', `session-${sid}`);
  mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'session.v4.jsonl');
  const events = [
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'system/message', issue: '318', sid, data: { message: { content: [{ type: 'text', text: 'SYSTEM_META_318' }] } } },
    { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'request/header', issue: '318', sid, data: { header: { prompt: 'PROMPT_META_318' } } },
  ];
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const res = projectHostSessionLog(main, sid);
    assert.equal(res.ok, true);
    assert.equal(res.index, 0, '仅元数据 → 无 admitted 块行');
    assert.equal(sessionProjectionNeeded(main, log), false, '投影后按水位登记判为最新（不再每次 query 重复投影）');
    const root = resolveArchiveRoot(main);
    assert.equal(readFileSync(path.join(root, 'index.jsonl'), 'utf8').trim(), '', 'index 无块条目（空文件）');
    const state = JSON.parse(readFileSync(path.join(root, '.projection-state.json'), 'utf8'));
    const logAbs = path.resolve(log).replace(/\\/g, '/');
    const wm = Object.values(state.logs).find((w) => w?.path === logAbs);
    assert.ok(wm, '水位登记了该日志的 path');
    assert.equal(wm.seqMin, 1);
    assert.equal(wm.seqMax, 2);
    assert.equal(wm.entries, 0, '仅元数据日志水位 entries=0（不因索引为空反复重投影）');
    const m1 = readEventBySeq(main, { seq: 1, meta: true });
    assert.equal(m1.ok, true, `仅元数据日志可按水位找到：${JSON.stringify(m1)}`);
    assert.equal(m1.text, JSON.stringify(events[0]));
    const m2Default = readEventBySeq(main, { seq: 2 });
    assert.equal(m2Default.ok, false, 'request/header 属 log-only，默认 current 不命中');
    assert.equal(m2Default.code, 'SEQ_REPLACED');
    const m2 = readEventBySeq(main, { seq: 2, surface: 'log-only' });
    assert.equal(m2.ok, true);
    assert.equal(m2.withheld, 'meta');

    rebuild(root);
    assert.equal(sessionProjectionNeeded(main, log), false, 'rebuild 后水位保留（仅元数据日志）');
    assert.equal(readEventBySeq(main, { seq: 1, meta: true }).ok, true, 'rebuild 后仍可按水位回取');
  } finally {
    if (before === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = before;
  }
}));

test('㉓ #318 无水位老归档删 state 后仍可回取元数据：!hitRow 登记取 index∪水位', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-nowm', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const events = [
    ev(1, 'user/message', { data: { message: { content: [{ type: 'text', text: SECRET }] } } }),
    ev(2, 'system/message', { data: { message: { content: [{ type: 'text', text: 'META_NO_WATERMARK_318' }] } } }),
  ];
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeProjection(main, events, { logPath: log });
  const root = resolveArchiveRoot(main);
  rmSync(path.join(root, '.projection-state.json'), { force: true });
  const block = readEventBySeq(main, { seq: 1 });
  assert.equal(block.ok, true);
  assert.equal(block.text, JSON.stringify(events[0]));
  const meta = readEventBySeq(main, { seq: 2, meta: true });
  assert.equal(meta.ok, true, `无水位老归档元数据仍按索引登记回取：${JSON.stringify(meta)}`);
  assert.equal(meta.text, JSON.stringify(events[1]));
}));


test('㉔ #318 surfaceOp replace（真实 DSH 形状，无假 surface 字段）：被替换目标标 shadowed、替换后新事件 current；current 查询不命中旧行、重复投影幂等、rebuild 后一致', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const events = [
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '318', sid: 's-1', terms: ['oldterm'], surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'OLD_ANSWER_318' }] } } },
    { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'assistant/message', issue: '318', sid: 's-1', terms: ['keepterm'], surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'KEEP_318' }] } } },
    { seq: 3, ts: '2026-12-15T10:00:02.000Z', type: 'user/message', issue: '318', sid: 's-1', terms: ['newterm'], surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1], data: { message: { content: [{ type: 'text', text: 'NEW_ANSWER_318' }] } } },
  ];
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const res = writeProjection(main, events, { logPath: log });
  const rows = res.blocks.flatMap((b) => b.rows);
  assert.equal(rows.find((r) => r.seq === 1).columns.surface, 'shadowed', '被替换的 seq 1 标 shadowed');
  assert.equal(rows.find((r) => r.seq === 1).refs.surface, 'shadowed', 'refs.surface 同步 shadowed');
  assert.equal(rows.find((r) => r.seq === 2).columns.surface, 'current', '未替换行保持 current');
  assert.equal(rows.find((r) => r.seq === 3).columns.surface, 'current', '替换后的新事件是 current');

  const qOld = queryMemoryBlocks(main, { q: 'oldterm', surface: 'current' });
  assert.equal(qOld.hits.some((h) => h.seq === 1), false, 'current 查询不得命中被替换行');
  const qNew = queryMemoryBlocks(main, { q: 'newterm', surface: 'current' });
  assert.equal(qNew.hits.some((h) => h.seq === 3), true, '替换后的新事件可在 current 命中');
  const qKeep = queryMemoryBlocks(main, { q: 'keepterm', surface: 'current' });
  assert.equal(qKeep.hits.some((h) => h.seq === 2), true, '未替换行仍可命中');

  const root = resolveArchiveRoot(main);
  const state = JSON.parse(readFileSync(path.join(root, '.projection-state.json'), 'utf8'));
  const wm = Object.values(state.logs)[0];
  assert.equal(wm.entries, res.index.length, '水位 entries = 本日志产出的索引条目数（>0）');
  assert.ok(res.index.length > 0);

  const snap = snapshot(root);
  writeProjection(main, events, { logPath: log });
  assert.deepEqual(snapshot(root), snap, '重复投影逐字节幂等（含 shadowed 面位与水位 entries）');

  rebuild(root);
  const rowsAfter = loadArchive(main).blocks.flatMap((b) => b.rows);
  assert.equal(rowsAfter.find((r) => r.seq === 1).columns.surface, 'shadowed', 'rebuild 后 shadowed 保持');
  const stateAfter = JSON.parse(readFileSync(path.join(root, '.projection-state.json'), 'utf8'));
  assert.equal(Object.values(stateAfter.logs)[0].entries, res.index.length, 'rebuild 后水位 entries 与索引一致');
  assert.equal(sessionProjectionNeeded(main, log), false, 'rebuild 后在册内容日志仍判最新');
}));

test('㉕ #319 真实宿主 payload 形状（time/无 len，user/message 正文在 data.content）：投影块行 len 非 0', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const userParts = [{ type: 'text', text: '真实 user 正文_319' }];
  const resultParts = [{ type: 'text', text: 'out_319' }];
  const events = [
    { type: 'session', version: 4, id: 's-1', cwd: main },
    { seq: 1, time: 1796611468742, type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: userParts, source: { kind: 'user' }, id: 'u1' } },
    { seq: 2, time: 1796611492359, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '答_319' }] } } },
    { seq: 3, time: 1796611492360, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call_319', name: 'pwsh', arguments: '{"command":"ls"}' } },
    { seq: 4, time: 1796611493088, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call_319', content: resultParts } } },
  ];
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const res = writeProjection(main, readSessionLog(log), { logPath: log });
  const rows = res.blocks.flatMap((b) => b.rows);
  const user = rows.find((r) => r.seq === 1);
  assert.equal(user.len, Buffer.byteLength(JSON.stringify(userParts), 'utf8'), 'user/message 行 len 来自 data.content');
  assert.ok(user.len > 0, '真实 user/message 不再 len=0');
  assert.equal(rows.find((r) => r.seq === 2).len, Buffer.byteLength('答_319', 'utf8'));
  assert.equal(rows.find((r) => r.seq === 3).len, Buffer.byteLength('{"command":"ls"}', 'utf8'));
  assert.equal(rows.find((r) => r.seq === 4).len, Buffer.byteLength(JSON.stringify(resultParts), 'utf8'));
  const disk = loadArchive(main).blocks.flatMap((b) => b.rows).find((r) => r.seq === 1);
  assert.equal(disk.len, user.len, '落盘后读回 len 一致');
}));
