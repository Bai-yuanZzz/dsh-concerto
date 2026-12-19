/**
 * #293 记忆块读侧 lib/memory-blocks-read.js + code_memory query 接线：
 * 有索引走 recall（layer/surface 显式）、无索引显式 L0 回落、预算封顶、越界/坏索引拒绝。
 * 只跑：npm test（或 node --import ./test/helpers/coordinate-home.mjs --test --test-isolation=none test/memory-blocks-read.test.mjs）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { queryMemoryBlocks, loadArchive, readEventBySeq } from '../lib/memory-blocks-read.js';
import { projectHostSessionLog, writeProjection } from '../lib/memory-blocks-store.js';
import { resolveArchiveRoot } from '../lib/memory-blocks.js';
import { createTools } from '../lib/tools.js';

const SECRET = '机密正文_绝不落盘_9f3c';

function ev(seq, type, extra = {}) {
  return { seq, ts: `2026-12-15T10:00:0${seq}.000Z`, type, issue: '293', sid: 's-1', ...extra };
}

function fixture() {
  return [
    ev(1, 'user/message', { terms: ['alpha'], data: { message: { content: [{ type: 'text', text: SECRET }] } } }),
    ev(2, 'assistant/message', { data: { message: { content: [{ type: 'reasoning', text: `想 ${SECRET}` }, { type: 'text', text: `答 ${SECRET}` }] } } }),
    ev(3, 'tool/call', { turn: 1, step: 1, callId: 'call_1', tool: 'pwsh' }),
    ev(4, 'tool/result', { turn: 1, step: 1, callId: 'call_1', tool: 'pwsh', len: 100, terms: ['beta'], data: { content: `${SECRET}${'z'.repeat(60)}` } }),
    ev(5, 'user/message', { terms: ['alpha'], data: { message: { content: [{ type: 'text', text: SECRET }] } } }),
  ];
}

function withTmp(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cs-mem-read-test-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function withTmpAsync(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cs-mem-read-test-'));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function seeded(main) {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  writeProjection(main, fixture(), { logPath: log });
  return { log, root: resolveArchiveRoot(main) };
}

test('① 无 index.jsonl：loadArchive/queryMemoryBlocks 返回 null（交给旧 L0 回落）', () => withTmp((main) => {
  assert.equal(loadArchive(main), null);
  assert.equal(queryMemoryBlocks(main, { q: 'alpha' }), null);
}));

test('② 有索引走块召回：默认 L1、hit 带 layer/surface/真实路径，L2 仅显式 layer 或 expand 才出', () => withTmp((main) => {
  const { root } = seeded(main);
  const loaded = loadArchive(main);
  assert.ok(loaded.index.length > 0 && loaded.blocks.length === loaded.index.length);
  assert.equal(JSON.stringify(loaded.blocks).includes(SECRET), false, '装载只带索引行，不含正文');

  const l1 = queryMemoryBlocks(main, { q: 'alpha' });
  assert.equal(l1.layer, 'L1');
  assert.equal(l1.surface, 'current');
  assert.ok(l1.hits.length > 0);
  assert.ok(l1.hits.every((h) => h.layer === 'L1'), '默认不返回 L2 行');
  const h = l1.hits[0];
  assert.equal(h.surface, 'current');
  assert.ok(h.path && existsSync(h.path.replace(/:\d+$/, '')), 'hit.path 指向真实块文件:行');
  const hitFile = path.resolve(h.path.replace(/:\d+$/, ''));
  assert.ok(hitFile.startsWith(path.resolve(root)), 'hit.path 落在 archiveRoot 内');

  const l2 = queryMemoryBlocks(main, { q: 'beta', layer: 'L2' });
  assert.equal(l2.layer, 'L2');
  assert.ok(l2.hits.some((x) => x.seq === 4 && x.layer === 'L2'), '显式 layer:2/L2 返回 L2 命中');

  const exp = queryMemoryBlocks(main, { q: 'beta', expand: true });
  assert.equal(exp.layer, 'L2', 'expand 显式展开才进 L2');
}));

test('③ 空命中显式 L0 + degraded:"L0 only"', () => withTmp((main) => {
  seeded(main);
  const r = queryMemoryBlocks(main, { q: '绝不存在的关键词zzz' });
  assert.equal(r.layer, 'L0');
  assert.equal(r.degraded, 'L0 only');
  assert.equal(r.hits.length, 0);
}));

test('④ 预算封顶：bytes 上限生效，超限 TRUNCATED + remainingSeq，整个响应 JSON 不超上限', () => withTmp((main) => {
  seeded(main);
  const cap = 700;
  const r = queryMemoryBlocks(main, { q: '' }, { bytes: cap, rows: 100 });
  assert.equal(r.truncated, 'TRUNCATED');
  assert.ok(Array.isArray(r.remainingSeq) && r.remainingSeq.length > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(r), 'utf8') <= cap, `响应 ${Buffer.byteLength(JSON.stringify(r))}B ≤ ${cap}B`);
}));

test('⑤ hops>1 仍限 1 跳', () => withTmp((main) => {
  seeded(main);
  const r = queryMemoryBlocks(main, { q: 'alpha', hops: 99, layer: 2 });
  assert.ok(r.hops <= 1, 'hops 上限 1');
}));

test('⑥ 参数归一：非法 since/until 丢弃并警告，repos 不支持显式降级且警告不污染响应体', () => withTmp((main) => {
  seeded(main);
  const r = queryMemoryBlocks(main, { q: 'alpha', since: 'not-a-date' }, { repos: ['o/r'] });
  assert.equal(r.layer, 'L1');
  assert.ok(r.hits.length > 0, '非法 since 被忽略，不把命中清空');
  assert.equal(r.warnings.length, 2);
  assert.ok(r.warnings.some((w) => w.includes('since')));
  assert.ok(r.warnings.some((w) => w.includes('repos')));
  assert.equal(JSON.stringify(r).includes('warnings'), false, 'warnings 非枚举，不占响应体预算');
}));

test('⑦ 坏索引/越界块路径/缺块明确拒绝', () => withTmp((main) => {
  const { root } = seeded(main);
  const idxPath = path.join(root, 'index.jsonl');
  const good = readFileSync(idxPath, 'utf8');

  writeFileSync(idxPath, `${good}{not json}\n`, 'utf8');
  assert.throws(() => loadArchive(main), (e) => e.code === 'INDEX_CORRUPT');

  const entry = JSON.parse(good.trim().split('\n')[0]);
  writeFileSync(idxPath, `${JSON.stringify({ ...entry, path: '../evil.jsonl' })}\n`, 'utf8');
  assert.throws(() => loadArchive(main), (e) => e.code === 'BLOCK_PATH_ESCAPE');

  writeFileSync(idxPath, `${JSON.stringify({ ...entry, path: path.resolve(main, 'evil.jsonl') })}\n`, 'utf8');
  assert.throws(() => loadArchive(main), (e) => e.code === 'BLOCK_PATH_ESCAPE');

  writeFileSync(idxPath, good, 'utf8');
  const abs = path.resolve(root, entry.path);
  const saved = readFileSync(abs, 'utf8');
  unlinkSync(abs);
  assert.throws(() => loadArchive(main), (e) => e.code === 'INDEX_CORRUPT');
  writeFileSync(abs, saved, 'utf8');
  assert.equal(loadArchive(main).index.length, 1);

  // 索引与块内容对不上（count 篡改 / 块文件改写）必须拒绝，不静默返回不一致行
  writeFileSync(idxPath, `${JSON.stringify({ ...entry, count: 999 })}\n`, 'utf8');
  assert.throws(() => loadArchive(main), (e) => e.code === 'INDEX_CORRUPT');
  writeFileSync(idxPath, good, 'utf8');
  writeFileSync(abs, saved.replace('"L1"', '"L2"'), 'utf8');
  assert.throws(() => loadArchive(main), (e) => e.code === 'INDEX_CORRUPT');
  writeFileSync(abs, saved, 'utf8');
}));

test('⑧ code_memory query：有索引走块路径打印 layer/surface；无索引显式 L0 回落旧线性扫；旧参数映射', async () => withTmpAsync(async (main) => {
  const { root } = seeded(main);
  const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
  const mem = tools.tools.find((x) => x.name === 'code_memory');
  const run = async (args) => String((await mem.execute({ action: 'query', ...args }, {})).report ?? '');

  const blockReport = await run({ q: 'alpha' });
  assert.match(blockReport, /layer: L1/);
  assert.match(blockReport, /surface: current/);
  assert.match(blockReport, /块索引/);
  assert.ok(blockReport.includes('alpha') || blockReport.includes('[L1'));
  assert.equal(blockReport.includes(SECRET), false, '报告不泄漏正文');

  const legacyReport = await run({ text: 'alpha' });
  assert.match(legacyReport, /layer: L1/, '旧 text 参数同样映射到块召回');

  // 删索引 → 显式 L0 回落：冷层 archive 写一条旧事件，旧参数仍能命中。
  unlinkSync(path.join(root, 'index.jsonl'));
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, 'workspace-2026-12.jsonl'), `${JSON.stringify({ ts: '2026-12-15T10:00:00.000Z', issue: '293', text: '旧事件_alpha' })}\n`, 'utf8');
  const l0Report = await run({ text: '旧事件_alpha' });
  assert.match(l0Report, /layer: L0/);
  assert.match(l0Report, /degraded: "L0 only"/);
  assert.match(l0Report, /旧事件_alpha/);

  // 改回旧实现必红反证：源码里 query 分支必须接线 queryMemoryBlocks，且上面的行为断言证明确实走了块路径。
  const src = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../lib/tools-memory.js'), 'utf8');
  assert.match(src, /queryMemoryBlocks\(/);
  assert.match(src, /memory-blocks-read\.js/);
}));

test('⑨ 真实宿主事件形状：有索引时旧 text 子串仍命中 L0 摘要事件（块行不含正文）', async () => withTmpAsync(async (main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  // 真实形状：正文只在 data.message.content，无人工 terms（块行只留结构化列，不含正文）
  writeProjection(main, [
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '293', sid: 's-1', data: { message: { content: [{ type: 'text', text: '这次合并失败是因为锁冲突' }] } } },
    { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'assistant/message', issue: '293', sid: 's-1', data: { message: { content: [{ type: 'reasoning', text: '想' }, { type: 'text', text: '回答' }] } } },
  ], { logPath: log });
  const eventsDir = path.join(main, '.Concerto', 'memory', 'events');
  mkdirSync(eventsDir, { recursive: true });
  writeFileSync(path.join(eventsDir, 'workspace.jsonl'),
    `${JSON.stringify({ ts: '2026-12-15T10:00:02.000Z', issue: '293', role: 'worker', text: '合并失败：锁冲突已修复' })}\n`, 'utf8');
  const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
  const mem = tools.tools.find((x) => x.name === 'code_memory');
  const report = String((await mem.execute({ action: 'query', text: '合并失败' }, {})).report ?? '');
  assert.match(report, /L0 摘要事件命中/);
  assert.ok(report.includes('合并失败：锁冲突已修复'), '有索引时旧 text 子串仍命中旧摘要事件');
  assert.match(report, /degraded: "L0 only"/);
}));

test('⑩ 块路径报告保留 L2 指针/下钻入口与空命中带引号的 degraded', async () => withTmpAsync(async (main) => {
  seeded(main);
  const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
  const mem = tools.tools.find((x) => x.name === 'code_memory');
  const run = async (args) => String((await mem.execute({ action: 'query', ...args }, {})).report ?? '');
  const r = await run({ q: 'alpha' });
  assert.match(r, /layer: L1/);
  assert.match(r, /下钻入口/);
  assert.match(r, /L2 指针（一跳扩展）：/);
  assert.match(r, /seq 4 tool-result/);
  assert.doesNotMatch(r, /seq 3 tool-call/, 'tool/call 属 log-only，不混入 current 面指针');
  const empty = await run({ q: '绝不存在的关键词zzz' });
  assert.match(empty, /degraded: "L0 only"/);
}));

test('⑪ repos 过滤：有索引时也按仓库收窄（回落旧线性扫，不静默放大成全仓库）', async () => withTmpAsync(async (main) => {
  seeded(main);
  const eventsDir = path.join(main, '.Concerto', 'memory', 'events');
  mkdirSync(eventsDir, { recursive: true });
  writeFileSync(path.join(eventsDir, 'workspace.jsonl'), [
    { ts: '2026-12-15T10:00:02.000Z', issue: '293', text: 'repo过滤_A事件', repos: ['o/a'] },
    { ts: '2026-12-15T10:00:03.000Z', issue: '293', text: 'repo过滤_B事件', repos: ['o/b'] },
    { ts: '2026-12-15T10:00:04.000Z', issue: '293', text: 'repo过滤_通用事件' },
  ].map((e) => `${JSON.stringify(e)}\n`).join(''), 'utf8');
  const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
  const mem = tools.tools.find((x) => x.name === 'code_memory');
  const report = String((await mem.execute({ action: 'query', text: 'repo过滤', repos: ['o/a'] }, {})).report ?? '');
  assert.match(report, /layer: L0/);
  assert.match(report, /repos 过滤回落旧线性扫/);
  assert.ok(report.includes('repo过滤_A事件'));
  assert.ok(!report.includes('repo过滤_B事件'), '别的仓库的结果不能混进来');
  assert.ok(report.includes('repo过滤_通用事件'), 'repos 为空按通用保留');
}));

test('⑫ sid 过滤：块路径的 L0 摘要扫描与无索引回落都只返回该会话事件', async () => withTmpAsync(async (main) => {
  const { root } = seeded(main);
  const eventsDir = path.join(main, '.Concerto', 'memory', 'events');
  const sessionsDir = path.join(eventsDir, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const line = (ts, issue, text, repos) => `${JSON.stringify({ ts, issue, text, ...(repos ? { repos } : {}) })}\n`;
  writeFileSync(path.join(eventsDir, 'workspace.jsonl'), line('2026-12-15T10:00:02.000Z', '293', 'sid过滤_alpha_通用'), 'utf8');
  writeFileSync(path.join(sessionsDir, 's-1.jsonl'), line('2026-12-15T10:00:03.000Z', '293', 'sid过滤_alpha_from-s1'), 'utf8');
  writeFileSync(path.join(sessionsDir, 's-2.jsonl'), line('2026-12-15T10:00:04.000Z', '293', 'sid过滤_alpha_from-s2'), 'utf8');
  const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
  const mem = tools.tools.find((x) => x.name === 'code_memory');
  const run = async (args) => String((await mem.execute({ action: 'query', ...args }, {})).report ?? '');

  const all = await run({ q: 'sid过滤' });
  assert.ok(all.includes('from-s1') && all.includes('from-s2') && all.includes('通用'), '不带 sid 时三条都在');

  const blockPath = await run({ q: 'sid过滤', sid: 's-2' });
  assert.ok(blockPath.includes('from-s2'), '命中目标会话事件');
  assert.ok(!blockPath.includes('from-s1') && !blockPath.includes('通用'), '其他会话与无 sid 事件不得混入');

  unlinkSync(path.join(root, 'index.jsonl'));
  const l0Path = await run({ text: 'sid过滤', sid: 's-2' });
  assert.match(l0Path, /layer: L0/);
  assert.ok(l0Path.includes('from-s2'), '无索引回落也命中目标会话事件');
  assert.ok(!l0Path.includes('from-s1') && !l0Path.includes('通用'), '无索引回落也不得混入其他会话事件');
}));

test('⑬ 截断且无命中时不打印「没有命中」自相矛盾提示', async () => withTmpAsync(async (main) => {
  seeded(main);
  const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
  const mem = tools.tools.find((x) => x.name === 'code_memory');
  const report = String((await mem.execute({ action: 'query', q: 'alpha', limit: 0 }, {})).report ?? '');
  assert.match(report, /TRUNCATED/);
  assert.ok(!report.includes('没有命中'), '截断时不再同时声称没有命中');
}));

const META_SECRET = '元数据正文_META_318';

function readFixture() {
  return [
    ev(1, 'user/message', { terms: ['alpha'], data: { message: { content: [{ type: 'text', text: SECRET }] } } }),
    ev(2, 'assistant/message', { data: { message: { content: [{ type: 'reasoning', text: '想' }, { type: 'text', text: '答' }] } } }),
    { seq: 3, ts: '2026-12-15T10:00:03.000Z', type: 'request/header', issue: '293', sid: 's-1', data: { header: { prompt: META_SECRET } } },
    ev(4, 'user/message', { surface: 'shadowed', terms: ['alpha'], data: { message: { content: [{ type: 'text', text: 'SHADOWED_318' }] } } }),
    ev(5, 'user/message', { surface: 'log-only', terms: ['alpha'], data: { message: { content: [{ type: 'text', text: 'LOGONLY_318' }] } } }),
  ];
}

test('⑭ 按 seq 回取：zstd 原文与源事件逐字一致、surface 过滤、meta 默认只给指针、错误分类清晰', () => withTmp((main) => {
  assert.equal(typeof zlib.zstdCompressSync, 'function', 'Node 需支持 zstd');
  const events = readFixture();
  const dir = path.join(main, '.dsh', 'sessions', 'ws', 'session-s-293');
  mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'session.v4.jsonl.zstd');
  writeFileSync(log, zlib.zstdCompressSync(Buffer.from(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')));
  writeProjection(main, events, { logPath: log });
  const root = resolveArchiveRoot(main);
  for (const rel of ['index.jsonl', 'terms/index.json']) {
    const text = readFileSync(path.join(root, rel), 'utf8');
    assert.equal(text.includes(SECRET) || text.includes(META_SECRET) || text.includes('SHADOWED_318'), false, `I1：${rel} 不含正文`);
  }

  const r1 = readEventBySeq(main, { seq: 1 });
  assert.equal(r1.ok, true);
  assert.equal(r1.layer, 'L1');
  assert.equal(r1.surface, 'current');
  assert.equal(r1.text, JSON.stringify(events[0]), 'zstd 原文与源事件逐字一致');
  assert.equal(Buffer.byteLength(r1.text, 'utf8'), r1.totalBytes);

  const r2 = readEventBySeq(main, { seq: 2 });
  assert.equal(r2.ok, true);
  assert.equal(r2.text, JSON.stringify(events[1]), 'assistant 多子项仍回整条源事件');

  // 元数据 request/header 属 log-only：默认 current 请求不得返回原文；显式 log-only + meta 规则才取
  const m1Default = readEventBySeq(main, { seq: 3 });
  assert.equal(m1Default.ok, false);
  assert.equal(m1Default.code, 'SEQ_REPLACED');
  assert.equal(m1Default.text, undefined);
  const m1 = readEventBySeq(main, { seq: 3, surface: 'log-only' });
  assert.equal(m1.ok, true);
  assert.equal(m1.meta, true);
  assert.equal(m1.withheld, 'meta');
  assert.equal(m1.text, undefined);
  assert.equal(m1.pointer.len, Buffer.byteLength(JSON.stringify(events[2]), 'utf8'));
  assert.equal(m1.totalBytes, m1.pointer.len);
  const m2 = readEventBySeq(main, { seq: 3, surface: 'log-only', meta: true });
  assert.equal(m2.ok, true);
  assert.equal(m2.text, JSON.stringify(events[2]));
  assert.ok(m2.text.includes(META_SECRET));

  // surface 过滤：shadowed / log-only 默认不可见；换面回取
  const rep = readEventBySeq(main, { seq: 4 });
  assert.equal(rep.ok, false);
  assert.equal(rep.code, 'SEQ_REPLACED');
  const sh = readEventBySeq(main, { seq: 4, surface: 'shadowed' });
  assert.equal(sh.ok, true);
  assert.equal(sh.surface, 'shadowed');
  assert.equal(sh.text, JSON.stringify(events[3]));
  const lo = readEventBySeq(main, { seq: 5, surface: 'log-only' });
  assert.equal(lo.ok, true);
  assert.equal(lo.surface, 'log-only');
  assert.equal(lo.text, JSON.stringify(events[4]));

  // 任意路径参数不被接受：未登记路径直接拒绝；登记过的路径可精确限定
  const badPath = readEventBySeq(main, { seq: 1, logPath: '/etc/passwd' });
  assert.equal(badPath.ok, false);
  assert.equal(badPath.code, 'LOG_PATH_UNREGISTERED');
  const pinned = readEventBySeq(main, { seq: 1, logPath: log });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.text, JSON.stringify(events[0]));

  // seq 不存在 / 日志读不出 / logPath 未登记 —— 各有清晰错误
  const nf = readEventBySeq(main, { seq: 99, sid: 's-none' });
  assert.equal(nf.ok, false);
  assert.equal(nf.code, 'SEQ_NOT_FOUND');

  const idxPath = path.join(root, 'index.jsonl');
  const goodIndex = readFileSync(idxPath, 'utf8');
  const entry = JSON.parse(goodIndex.trim().split('\n')[0]);
  writeFileSync(idxPath, `${JSON.stringify({ ...entry, logPath: '../evil.log' })}\n`, 'utf8');
  const unreg = readEventBySeq(main, { seq: 1 });
  assert.equal(unreg.ok, false);
  assert.equal(unreg.code, 'LOG_PATH_UNREGISTERED');
  writeFileSync(idxPath, goodIndex, 'utf8');

  unlinkSync(log);
  const unreadable = readEventBySeq(main, { seq: 1 });
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.code, 'LOG_UNREADABLE');
  assert.equal(unreadable.degraded, 'L0 only');
  assert.equal(unreadable.text, undefined, '读不出时不伪造内容');
}));

test('⑮ 原文回取预算：默认 MAX_INLINE_BYTES 小段 + TRUNCATED/nextOffset/remainingSeq；full 受 MAX_RECALL_BYTES 封顶，offset 续取拼回原文', () => withTmp((main) => {
  const big = '长'.repeat(20000);
  const events = [
    ev(1, 'user/message', { data: { message: { content: [{ type: 'text', text: big }] } } }),
    ev(2, 'user/message', { data: { message: { content: [{ type: 'text', text: 'tail' }] } } }),
  ];
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeProjection(main, events, { logPath: log });
  const fullText = JSON.stringify(events[0]);
  const r = readEventBySeq(main, { seq: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.truncated, 'TRUNCATED');
  assert.ok(Buffer.byteLength(r.text, 'utf8') <= 4096, '默认小段 ≤ 4096B');
  assert.ok(r.nextOffset > 0);
  assert.deepEqual(r.remainingSeq, [1]);
  let acc = r.text;
  let next = r.nextOffset;
  for (let i = 0; next < r.totalBytes && i < 50; i += 1) {
    const part = readEventBySeq(main, { seq: 1, offset: next });
    assert.equal(part.ok, true);
    assert.ok(Buffer.byteLength(part.text, 'utf8') <= 4096);
    acc += part.text;
    next = part.nextOffset ?? part.totalBytes;
  }
  assert.equal(acc, fullText, '分段续取拼回逐字原文');

  const f = readEventBySeq(main, { seq: 1, full: true });
  assert.equal(f.truncated, 'TRUNCATED');
  assert.ok(Buffer.byteLength(JSON.stringify(f), 'utf8') <= 32768, 'full 响应 ≤ MAX_RECALL_BYTES');
  assert.ok(Buffer.byteLength(f.text, 'utf8') > 4096, 'full 超过默认小段上限');
  let acc2 = f.text;
  let n2 = f.nextOffset;
  for (let i = 0; n2 < f.totalBytes && i < 10; i += 1) {
    const p = readEventBySeq(main, { seq: 1, full: true, offset: n2 });
    assert.ok(Buffer.byteLength(JSON.stringify(p), 'utf8') <= 32768);
    acc2 += p.text;
    n2 = p.nextOffset ?? p.totalBytes;
  }
  assert.equal(acc2, fullText, 'full 分段续取拼回逐字原文');

  const small = readEventBySeq(main, { seq: 2 });
  assert.equal(small.truncated, undefined);
  assert.equal(small.text, JSON.stringify(events[1]));
}));

test('⑯ code_memory query seq：工具层输出 layer/surface/原文；meta 默认 withheld，meta:true 才取；失败提示不伪造', async () => withTmpAsync(async (main) => {
  assert.equal(typeof zlib.zstdCompressSync, 'function');
  const events = readFixture();
  const logDir = path.join(main, '.dsh', 'sessions', 'ws', 'session-s-1');
  mkdirSync(logDir, { recursive: true });
  const log = path.join(logDir, 'session.v4.jsonl.zstd');
  writeFileSync(log, zlib.zstdCompressSync(Buffer.from(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')));
  writeProjection(main, events, { logPath: log });
  const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
  const mem = tools.tools.find((x) => x.name === 'code_memory');
  const run = async (args) => String((await mem.execute({ action: 'query', ...args }, {})).report ?? '');

  const r = await run({ seq: 1 });
  assert.match(r, /## 记忆原文回取（seq 1）/);
  assert.match(r, /layer: L1/);
  assert.match(r, /surface: current/);
  assert.ok(r.includes(SECRET), 'seq 回取返回真实原文');

  const metaDefault = await run({ seq: 3 });
  assert.match(metaDefault, /SEQ_REPLACED/);
  assert.ok(!metaDefault.includes(META_SECRET), 'log-only 元数据在 default current 不吐正文');
  const meta = await run({ seq: 3, surface: 'log-only' });
  assert.match(meta, /meta: withheld/);
  assert.match(meta, /surface: log-only/);
  assert.ok(!meta.includes(META_SECRET), '元数据默认不吐正文');
  const metaFull = await run({ seq: 3, surface: 'log-only', meta: true });
  assert.ok(metaFull.includes(META_SECRET), '显式 log-only + meta:true 才回取');

  const missing = await run({ seq: 99, sid: 's-none' });
  assert.match(missing, /SEQ_NOT_FOUND/);
  assert.match(missing, /layer: L0/);
  assert.match(missing, /surface: current/);
}));

test('⑰ 跨会话同 seq 不静默取错：无 sid 报 SEQ_AMBIGUOUS，带 sid 精确回取；真实宿主形状回取源 JSONL 行逐字原文', async () => withTmpAsync(async (main) => {
  const eventsOf = (tag) => [
    { seq: 1, time: 1765447200000, type: 'user/message', data: { message: { content: [{ type: 'text', text: `正文-${tag}` }] } } },
    { seq: 2, time: 1765447201000, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `答-${tag}` }] } } },
  ];
  const logA = path.join(main, '.dsh', 'sessions', 'ws', 'session-s-a', 'session.v4.jsonl.zstd');
  const logB = path.join(main, '.dsh', 'sessions', 'ws', 'session-s-b', 'session.v4.jsonl.zstd');
  const evA = eventsOf('a');
  const evB = eventsOf('b');
  mkdirSync(path.dirname(logA), { recursive: true });
  mkdirSync(path.dirname(logB), { recursive: true });
  writeFileSync(logA, zlib.zstdCompressSync(Buffer.from(`${evA.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')));
  writeFileSync(logB, zlib.zstdCompressSync(Buffer.from(`${evB.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')));
  writeProjection(main, evA, { logPath: logA });
  writeProjection(main, evB, { logPath: logB });

  // 两个会话各写 seq=1：不带 sid 必须报歧义，不能静默返回第一份日志
  const amb = readEventBySeq(main, { seq: 1 });
  assert.equal(amb.ok, false);
  assert.equal(amb.code, 'SEQ_AMBIGUOUS');
  assert.ok(amb.candidateSids.includes('session-s-a') && amb.candidateSids.includes('session-s-b'));

  // 带 sid 精确回取；真实宿主形状（time 毫秒、无 ts/sid）的原文不得被归一化改写
  const hitB = readEventBySeq(main, { seq: 1, sid: 'session-s-b' });
  assert.equal(hitB.ok, true);
  assert.equal(hitB.text, JSON.stringify(evB[0]));
  assert.equal(hitB.text.includes('"ts"'), false, '不把 time 改写成 ts');
  assert.equal(hitB.text.includes('"sid"'), false, '不补写宿主没有的 sid');
  assert.equal(Buffer.byteLength(hitB.text, 'utf8'), hitB.totalBytes);
  // 显式 logPath 收窄（q.logPath / opts.logPath）：按登记日志精确筛选，不误取另一会话
  const byLogA = readEventBySeq(main, { seq: 1, logPath: logA });
  assert.equal(byLogA.ok, true);
  assert.equal(byLogA.text, JSON.stringify(evA[0]));
  const byOptLogB = readEventBySeq(main, { seq: 1 }, { logPath: logB });
  assert.equal(byOptLogB.ok, true);
  assert.equal(byOptLogB.text, JSON.stringify(evB[0]));

  // 工具层同样不静默
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(main, 'empty-dsh-home');
  try {
    const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    const report = String((await mem.execute({ action: 'query', seq: 1 }, {})).report ?? '');
    assert.match(report, /SEQ_AMBIGUOUS/);
    assert.ok(!report.includes('正文-a') && !report.includes('正文-b'), '歧义时不返回任何会话正文');
    const narrowed = String((await mem.execute({ action: 'query', seq: 1, sid: 'session-s-b' }, {})).report ?? '');
    assert.ok(narrowed.includes(JSON.stringify(evB[0])), '带 sid 后工具层返回该会话原文');
  } finally {
    if (before === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = before;
  }
}));

test('⑱ 工具层 seq 回取不被当前会话隐式收窄：双会话同 seq 报歧义带候选、显式 sid/logPath 精确、仅另一会话有该 seq 时返回并标 sid', async () => withTmpAsync(async (main) => {
  const home = path.join(main, 'home');
  const writeHostLog = (sid, events) => {
    const dir = path.join(home, 'sessions', 'ws', `session-${sid}`);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session.v4.jsonl');
    writeFileSync(file, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    return file;
  };
  const mk = (sid, seq, text, terms = []) => ({
    seq, ts: `2026-12-15T10:00:0${seq}.000Z`, type: 'user/message', issue: '318', sid, terms,
    data: { message: { content: [{ type: 'text', text }] } },
  });
  writeHostLog('cur', [mk('cur', 1, 'cur-first', ['curterm']), mk('cur', 2, 'A-cur-event')]);
  const otherLog = writeHostLog('other', [mk('other', 1, 'other-first'), mk('other', 2, 'A-other-event'), mk('other', 3, 'B-other-event')]);
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    // other 先投影（模拟已被别处投影）；cur 由本次工具调用懒投影进索引
    projectHostSessionLog(main, 'other');
    const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    const exec = { agent: { session: { header: { id: 'cur' } } } };
    const run = async (args) => String((await mem.execute({ action: 'query', ...args }, exec)).report ?? '');

    // 当前会话也是 cur，且 cur 与 other 都有 seq 2：必须报歧义，不得静默返回 cur 的正文
    const amb = await run({ seq: 2 });
    assert.match(amb, /SEQ_AMBIGUOUS/);
    assert.ok(amb.includes('cur') && amb.includes('other'), `候选 sid 应列出 cur 与 other：${amb}`);
    assert.ok(!amb.includes('A-cur-event') && !amb.includes('A-other-event'), '歧义时不返回任何正文');

    // 只有 other 有 seq 3：当前会话没有也必须按已登记索引返回 other，并标出 sid
    const onlyOther = await run({ seq: 3 });
    assert.match(onlyOther, /seq: 3/);
    assert.match(onlyOther, /sid: other/);
    assert.ok(onlyOther.includes('B-other-event'));
    assert.ok(!/EVENT_NOT_IN_LOG/.test(onlyOther), '不得把范围差异误报成日志截断/替换');

    // 显式 sid 精确收窄
    const pinned = await run({ seq: 2, sid: 'cur' });
    assert.match(pinned, /sid: cur/);
    assert.ok(pinned.includes('A-cur-event'));
    assert.ok(!pinned.includes('A-other-event'));

    // 显式已登记 logPath 精确收窄
    const byLog = await run({ seq: 2, logPath: otherLog });
    assert.match(byLog, /sid: other/);
    assert.ok(byLog.includes('A-other-event'));
    assert.ok(!byLog.includes('A-cur-event'));

    // 确实不存在的 seq → NOT_FOUND
    const nf = await run({ seq: 99 });
    assert.match(nf, /SEQ_NOT_FOUND/);

    // 普通 L1 命中行必须带 seq 与 sid，调用方才能走原文回取
    const q = await run({ q: 'curterm' });
    assert.match(q, /｜seq 1｜sid cur｜\[L1 /, `普通命中行应带 seq/sid：${q}`);
  } finally {
    if (before === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = before;
  }
}));

test('⑲ 工具层 sid 路径穿越被拒：不定位/不投影/不写索引，合格 sid 回归正常', async () => withTmpAsync(async (main) => {
  const home = path.join(main, 'home');
  // 旧实现下 sid=../../../outside 会命中 main/outside/session.v4.jsonl（home/sessions/ws 上三级 = main）
  mkdirSync(path.join(home, 'sessions', 'ws'), { recursive: true });
  const outsideDir = path.join(main, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(path.join(outsideDir, 'session.v4.jsonl'), `${JSON.stringify({
    seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', sid: 'evil',
    data: { message: { content: [{ type: 'text', text: 'OUTSIDE_SECRET_318' }] } },
  })}\n`, 'utf8');
  const goodDir = path.join(home, 'sessions', 'ws', 'session-good');
  mkdirSync(goodDir, { recursive: true });
  writeFileSync(path.join(goodDir, 'session.v4.jsonl'), `${JSON.stringify({
    seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', sid: 'good',
    data: { message: { content: [{ type: 'text', text: 'GOOD_TEXT_318' }] } },
  })}\n`, 'utf8');
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
    const mem = tools.tools.find((x) => x.name === 'code_memory');
    const run = async (args) => String((await mem.execute({ action: 'query', ...args }, {})).report ?? '');
    const idxPath = path.join(resolveArchiveRoot(main), 'index.jsonl');

    for (const bad of ['../../../outside', '..\\..\\..\\outside', 'a/b', outsideDir, 'C:\\outside', '..']) {
      const r = await run({ seq: 1, sid: bad });
      assert.match(r, /SID_INVALID/, `非法 sid ${bad} 应被拒：${r}`);
      assert.ok(!r.includes('OUTSIDE_SECRET_318'), '不得返回越界日志正文');
      const rq = await run({ q: 'x', sid: bad });
      assert.match(rq, /SID_INVALID/, `非 seq 查询同样拒绝非法 sid ${bad}`);
    }
    assert.equal(existsSync(idxPath), false, '非法 sid 调用不得投影或写索引');

    const ok = await run({ seq: 1, sid: 'good' });
    assert.ok(ok.includes('GOOD_TEXT_318'), '合格 sid 正常回取');
    assert.match(ok, /sid: good/);
    const indexText = readFileSync(idxPath, 'utf8');
    assert.ok(!indexText.includes('outside'), '索引不得登记越界 logPath');
  } finally {
    if (before === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = before;
  }
}));

test('⑳ 尾部元数据无 sid 可回取：seq 超出块行上界（末尾 system/message）默认 withheld、meta:true 原文；范围外仍 NOT_FOUND', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const events = [
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '318', sid: 's-1', terms: ['alpha'] },
    { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'system/message', issue: '318', sid: 's-1', data: { message: { content: [{ type: 'text', text: META_SECRET }] } } },
  ];
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeProjection(main, events, { logPath: log });
  const loaded = loadArchive(main);
  assert.equal(Math.max(...loaded.index.map((e) => Number(e.seqTo))), 1, '块行上界只到 1（seq 2 元数据被白名单排除）');

  const withheld = readEventBySeq(main, { seq: 2 });
  assert.equal(withheld.ok, true);
  assert.equal(withheld.meta, true);
  assert.equal(withheld.withheld, 'meta');
  assert.equal(withheld.text, undefined, '默认只给指针');
  const full = readEventBySeq(main, { seq: 2, meta: true });
  assert.equal(full.ok, true);
  assert.equal(full.text, JSON.stringify(events[1]), '无 sid 尾部元数据 meta:true 返回原文');
  assert.ok(full.text.includes(META_SECRET));
  const bySid = readEventBySeq(main, { seq: 2, sid: 's-1', meta: true });
  assert.equal(bySid.ok, true);
  assert.equal(bySid.text, JSON.stringify(events[1]), '带 sid 对照同样返回原文');

  const nf = readEventBySeq(main, { seq: 99 });
  assert.equal(nf.ok, false);
  assert.equal(nf.code, 'SEQ_NOT_FOUND');
  const nfMeta = readEventBySeq(main, { seq: 99, meta: true });
  assert.equal(nfMeta.code, 'SEQ_NOT_FOUND', '范围外即使 meta:true 也不伪造');
}));


test('㉑ raw event 校验：缺省 surface 归一化为 current、请求 sid 与显式 ev.sid 不一致不返回原文、骨架/未知类型正向准入', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const events = [
    { seq: 1, ts: '2026-12-15T10:00:00.000Z', type: 'user/message', issue: '318', sid: 's-1', terms: ['alpha'] },
    { seq: 2, ts: '2026-12-15T10:00:01.000Z', type: 'system/message', issue: '318', sid: 's-1', data: { message: { content: [{ type: 'text', text: META_SECRET }] } } },
    { seq: 3, ts: '2026-12-15T10:00:02.000Z', type: 'session', issue: '318', version: 4, id: 's-1', cwd: '/secret/cwd', agentPreset: 'secret-preset' },
  ];
  const writeLog = (list) => writeFileSync(log, `${list.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeLog(events);
  writeProjection(main, events, { logPath: log });

  // 缺省无 surface 的 raw event 属于 current；请求 shadowed 不得返回原文
  const wrongSurface = readEventBySeq(main, { seq: 2, surface: 'shadowed', meta: true });
  assert.equal(wrongSurface.ok, false);
  assert.equal(wrongSurface.code, 'SEQ_REPLACED');
  assert.equal(wrongSurface.text, undefined);
  const currentMeta = readEventBySeq(main, { seq: 2, meta: true });
  assert.equal(currentMeta.ok, true);
  assert.equal(currentMeta.text, JSON.stringify(events[1]));

  // type:'session' 属非 surface 事件 → log-only：默认 current 请求不命中；显式 log-only 后再走正向准入
  const skelDefault = readEventBySeq(main, { seq: 3 });
  assert.equal(skelDefault.ok, false);
  assert.equal(skelDefault.code, 'SEQ_REPLACED');
  const skel = readEventBySeq(main, { seq: 3, surface: 'log-only' });
  assert.equal(skel.ok, true);
  assert.equal(skel.meta, true);
  assert.equal(skel.withheld, 'meta');
  assert.equal(skel.text, undefined);
  const skelFull = readEventBySeq(main, { seq: 3, surface: 'log-only', meta: true });
  assert.equal(skelFull.ok, true);
  assert.equal(skelFull.text, JSON.stringify(events[2]));

  // 请求带 sid 时，原始行显式 sid 不一致 → 不返回原文
  const tampered = events.map((e) => ({ ...e }));
  tampered[1] = { ...tampered[1], sid: 's-other' };
  writeLog(tampered);
  const metaMismatch = readEventBySeq(main, { seq: 2, sid: 's-1', meta: true });
  assert.equal(metaMismatch.ok, false, '元数据回退分支 sid 不一致不得吐原文');
  assert.equal(metaMismatch.code, 'EVENT_NOT_IN_LOG');
  assert.equal(metaMismatch.text, undefined);

  const tampered2 = tampered.map((e) => ({ ...e }));
  tampered2[0] = { ...tampered2[0], sid: 's-other' };
  writeLog(tampered2);
  const rowMismatch = readEventBySeq(main, { seq: 1, sid: 's-1' });
  assert.equal(rowMismatch.ok, false, '块行命中分支 sid 不一致不得吐原文');
  assert.equal(rowMismatch.code, 'EVENT_NOT_IN_LOG');
  assert.equal(rowMismatch.text, undefined);
}));


test('㉒ #318 surfaceOp replace 真实形状（无 surface 字段）：current 命中被替换 seq → SEQ_REPLACED，shadowed 回原文；链式替换与元数据同样生效', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const events = [
    { seq: 1, ts: '2026-12-15T10:00:01.000Z', type: 'system/message', issue: '318', sid: 's-1', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'SYS_OLD_318' }] } } },
    { seq: 2, ts: '2026-12-15T10:00:02.000Z', type: 'user/message', issue: '318', sid: 's-1', terms: ['alphax'], surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'USER_OLD_318' }] } } },
    { seq: 3, ts: '2026-12-15T10:00:03.000Z', type: 'assistant/message', issue: '318', sid: 's-1', terms: ['keepx'], surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'KEEP_X' }] } } },
    { seq: 4, ts: '2026-12-15T10:00:04.000Z', type: 'user/message', issue: '318', sid: 's-1', terms: ['newx'], surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [2], data: { message: { content: [{ type: 'text', text: 'USER_NEW_318' }] } } },
    { seq: 5, ts: '2026-12-15T10:00:05.000Z', type: 'system/message', issue: '318', sid: 's-1', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1], data: { message: { content: [{ type: 'text', text: 'SYS_NEW_318' }] } } },
    { seq: 6, ts: '2026-12-15T10:00:06.000Z', type: 'user/message', issue: '318', sid: 's-1', terms: ['newerx'], surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 }, sourceEventSeqs: [4], data: { message: { content: [{ type: 'text', text: 'USER_NEWER_318' }] } } },
  ];
  assert.equal(events.every((e) => e.surface === undefined), true, '夹具按真实日志形状：不带假 surface 字段');
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeProjection(main, events, { logPath: log });

  const loaded = loadArchive(main);
  const rows = loaded.blocks.flatMap((b) => b.rows);
  assert.equal(rows.find((r) => r.seq === 2).columns.surface, 'shadowed', '被替换的 seq 2 → shadowed');
  assert.equal(rows.find((r) => r.seq === 4).columns.surface, 'shadowed', '链式替换：seq 4 又被 6 替换 → shadowed');
  assert.equal(rows.find((r) => r.seq === 6).columns.surface, 'current', '最新替换者 current');
  assert.equal(rows.find((r) => r.seq === 3).columns.surface, 'current', '未替换行 current');

  // current 查询不得命中被替换行
  const qOld = queryMemoryBlocks(main, { q: 'alphax', surface: 'current' });
  assert.equal(qOld.hits.some((h) => h.seq === 2), false, 'current 查询不命中被替换旧 user/message');
  const qMid = queryMemoryBlocks(main, { q: 'newx', surface: 'current' });
  assert.equal(qMid.hits.some((h) => h.seq === 4), false, 'current 查询不命中被二次替换的行');
  const qNewer = queryMemoryBlocks(main, { q: 'newerx', surface: 'current' });
  assert.equal(qNewer.hits.some((h) => h.seq === 6), true, '最新替换者可在 current 命中');

  // seq 回取：current 命中被替换 seq → SEQ_REPLACED；shadowed → 返回原文
  const r2 = readEventBySeq(main, { seq: 2 });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'SEQ_REPLACED');
  assert.equal(r2.text, undefined, '被替换事件在 current 面不吐原文');
  const r2s = readEventBySeq(main, { seq: 2, surface: 'shadowed' });
  assert.equal(r2s.ok, true, `shadowed 面可回取：${JSON.stringify(r2s)}`);
  assert.equal(r2s.surface, 'shadowed');
  assert.equal(r2s.text, JSON.stringify(events[1]), 'shadowed 面返回源 JSONL 原文');
  const r6 = readEventBySeq(main, { seq: 6 });
  assert.equal(r6.ok, true);
  assert.equal(r6.surface, 'current');
  assert.equal(r6.text, JSON.stringify(events[5]), '替换后的新事件按 current 回原文');

  // 元数据 system/message（被替换）：current → SEQ_REPLACED；shadowed + meta:true → 原文；新的系统消息 current + meta:true → 原文
  const m1 = readEventBySeq(main, { seq: 1 });
  assert.equal(m1.ok, false);
  assert.equal(m1.code, 'SEQ_REPLACED', `被替换的元数据 current 请求报 SEQ_REPLACED：${JSON.stringify(m1)}`);
  const m1s = readEventBySeq(main, { seq: 1, surface: 'shadowed', meta: true });
  assert.equal(m1s.ok, true, `被替换元数据 shadowed 回取：${JSON.stringify(m1s)}`);
  assert.equal(m1s.text, JSON.stringify(events[0]));
  const m5 = readEventBySeq(main, { seq: 5, meta: true });
  assert.equal(m5.ok, true);
  assert.equal(m5.text, JSON.stringify(events[4]));
}));

test('㉓ #318 readEventBySeq：opts.meta / opts.full 与 q 同样生效（q 优先、opts 兜底）', () => withTmp((main) => {
  const big = '长'.repeat(20000);
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const events = [
    { seq: 1, ts: '2026-12-15T10:00:01.000Z', type: 'user/message', issue: '318', sid: 's-1', data: { message: { content: [{ type: 'text', text: big }] } } },
    { seq: 2, ts: '2026-12-15T10:00:02.000Z', type: 'system/message', issue: '318', sid: 's-1', data: { message: { content: [{ type: 'text', text: META_SECRET }] } } },
  ];
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeProjection(main, events, { logPath: log });

  // 直接 API 传 opts.meta:true → 元数据回原文（不再 withheld）
  const m = readEventBySeq(main, { seq: 2 }, { meta: true });
  assert.equal(m.ok, true);
  assert.equal(m.text, JSON.stringify(events[1]), 'opts.meta:true 回取元数据原文');
  assert.equal(m.withheld, undefined);
  // q 优先：q.meta=false 覆盖 opts.meta=true
  const mq = readEventBySeq(main, { seq: 2, meta: false }, { meta: true });
  assert.equal(mq.ok, true);
  assert.equal(mq.withheld, 'meta', 'q.meta:false 优先于 opts.meta:true');
  assert.equal(mq.text, undefined);
  // seq 也走 opts
  const mByOpts = readEventBySeq(main, {}, { seq: 2, meta: true });
  assert.equal(mByOpts.ok, true);
  assert.equal(mByOpts.text, JSON.stringify(events[1]));

  // 直接 API 传 opts.full:true → 上限 32768B，超过默认 4096B 小段
  const f = readEventBySeq(main, { seq: 1 }, { full: true });
  assert.equal(f.ok, true);
  assert.equal(f.truncated, 'TRUNCATED');
  assert.ok(Buffer.byteLength(f.text, 'utf8') > 4096, 'opts.full:true 不被默认 4096B 截断');
  assert.ok(Buffer.byteLength(JSON.stringify(f), 'utf8') <= 32768, '仍受 MAX_RECALL_BYTES 封顶');
  // q 优先：q.full=false 覆盖 opts.full=true → 仍按默认小段
  const fq = readEventBySeq(main, { seq: 1, full: false }, { full: true });
  assert.equal(fq.ok, true);
  assert.ok(Buffer.byteLength(fq.text, 'utf8') <= 4096, 'q.full:false 优先于 opts.full:true');
}));

test('㉔ #318 真实缺省形状面位（无假 surface 字段）：request/header、tool/call、compaction/summary → log-only，user/message → current；默认 current 回取 log-only 被拒，显式 log-only 才回原文', () => withTmp((main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const events = [
    { seq: 1, ts: '2026-12-15T10:00:01.000Z', type: 'request/header', issue: '318', sid: 's-1', data: { header: { prompt: META_SECRET } } },
    { seq: 2, ts: '2026-12-15T10:00:02.000Z', type: 'tool/call', issue: '318', sid: 's-1', turn: 1, step: 1, callId: 'c1', tool: 'pwsh' },
    { seq: 3, ts: '2026-12-15T10:00:03.000Z', type: 'compaction/summary', issue: '318', sid: 's-1', data: { summary: 'COMPACT_318' } },
    { seq: 4, ts: '2026-12-15T10:00:04.000Z', type: 'user/message', issue: '318', sid: 's-1', terms: ['alpha'], data: { message: { content: [{ type: 'text', text: 'REAL_USER_318' }] } } },
  ];
  assert.equal(events.every((e) => e.surface === undefined), true, '夹具按真实缺省形状：不带 surface 字段');
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeProjection(main, events, { logPath: log });

  const loaded = loadArchive(main);
  const rows = loaded.blocks.flatMap((b) => b.rows);
  const callRow = rows.find((r) => r.seq === 2);
  assert.equal(callRow.columns.surface, 'log-only', '索引 surface 列：tool/call → log-only');
  assert.equal(callRow.refs.surface, 'log-only', 'refs.surface 同步 log-only');
  assert.equal(rows.find((r) => r.seq === 4).columns.surface, 'current', 'user/message → current');

  // 投影里的块行（tool/call）在 current 下不可取，log-only 可回原文
  const callCurrent = readEventBySeq(main, { seq: 2 });
  assert.equal(callCurrent.ok, false);
  assert.equal(callCurrent.code, 'SEQ_REPLACED');
  assert.equal(callCurrent.text, undefined, '默认 current 不把 log-only tool/call 当 current 返回');
  const callLogOnly = readEventBySeq(main, { seq: 2, surface: 'log-only' });
  assert.equal(callLogOnly.ok, true, `显式 log-only 可回取：${JSON.stringify(callLogOnly)}`);
  assert.equal(callLogOnly.surface, 'log-only');
  assert.equal(callLogOnly.text, JSON.stringify(events[1]), 'log-only 返回源 JSONL 原文');

  // 无块行的 log-only 元数据（request/header、compaction/summary）：默认 current 被拒；log-only 后走 meta 规则
  for (const [seq, idx] of [[1, 0], [3, 2]]) {
    const cur = readEventBySeq(main, { seq, meta: true });
    assert.equal(cur.ok, false, `seq ${seq} 默认 current 不命中`);
    assert.equal(cur.code, 'SEQ_REPLACED');
    assert.equal(cur.text, undefined);
    const lo = readEventBySeq(main, { seq, surface: 'log-only' });
    assert.equal(lo.ok, true, `seq ${seq} log-only 可定位：${JSON.stringify(lo)}`);
    assert.equal(lo.surface, 'log-only');
    assert.equal(lo.meta, true);
    assert.equal(lo.withheld, 'meta');
    assert.equal(lo.text, undefined);
    const loFull = readEventBySeq(main, { seq, surface: 'log-only', meta: true });
    assert.equal(loFull.ok, true);
    assert.equal(loFull.text, JSON.stringify(events[idx]));
  }

  // current 面事件照常回取
  const user = readEventBySeq(main, { seq: 4 });
  assert.equal(user.ok, true);
  assert.equal(user.surface, 'current');
  assert.equal(user.text, JSON.stringify(events[3]));
}));
