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
import { queryMemoryBlocks, loadArchive } from '../lib/memory-blocks-read.js';
import { writeProjection } from '../lib/memory-blocks-store.js';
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
