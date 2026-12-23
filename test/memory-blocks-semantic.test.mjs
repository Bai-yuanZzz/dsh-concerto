/**
 * #341 记忆块多模式检索：semantic / hybrid / 降级 / sidecar 缓存 / 结构化过滤 / 关系扩展 / 预算截断 / 工具报告。
 * 全部注入向量或本地 mock HTTP，不联网、不依赖本机 ollama。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  queryMemoryBlocks, queryMemoryBlocksMulti, resolveSemanticConfig, SEMANTIC_DEFAULTS, loadArchive,
} from '../lib/memory-blocks-read.js';
import { writeProjection } from '../lib/memory-blocks-store.js';
import { resolveArchiveRoot, eventPartText } from '../lib/memory-blocks.js';
import { resetEmbedderCircuit } from '../lib/embedder.js';
import { createTools } from '../lib/tools.js';

const BODY_SECRET = '机密正文_向量缓存不得落盘_341';
const API_KEY_SECRET = ['sk', 'cache', 'secret', '341'].join('-');

function fixture() {
  return [
    { seq: 1, ts: '2026-12-15T10:00:01.000Z', type: 'user/message', issue: '341', sid: 's-1', terms: ['alpha'], data: { message: { content: [{ type: 'text', text: '表结构升级阻塞合并' }] } } },
    { seq: 2, ts: '2026-12-15T10:00:02.000Z', type: 'assistant/message', issue: '341', sid: 's-1', turn: 1, step: 1, callId: 'call_x', data: { message: { content: [{ type: 'text', text: '随后回答锁冲突' }] } } },
    { seq: 3, ts: '2026-12-15T10:00:03.000Z', type: 'tool/result', issue: '341', sid: 's-1', turn: 1, step: 1, callId: 'call_x', tool: 'pwsh', len: 50, terms: ['alpha'], data: { content: '工具输出：锁等待' } },
    { seq: 4, ts: '2026-12-15T10:00:04.000Z', type: 'user/message', issue: '342', sid: 's-2', terms: ['beta'], data: { message: { content: [{ type: 'text', text: '另一个 issue 的迁移记录' }] } } },
    { seq: 5, ts: '2026-12-15T10:00:05.000Z', type: 'user/message', issue: '341', sid: 's-1', terms: ['gamma'], data: { message: { content: [{ type: 'text', text: '库锁迁移冲突处理' }] } } },
    { seq: 6, ts: '2026-12-15T10:00:06.000Z', type: 'user/message', issue: '341', sid: 's-1', surface: 'shadowed', terms: ['delta'], data: { message: { content: [{ type: 'text', text: `被替换的迁移锁 ${BODY_SECRET}` }] } } },
    { seq: 7, ts: '2026-12-15T10:00:07.000Z', type: 'user/message', issue: '341', sid: 's-1', terms: ['omega'], data: { message: { content: [{ type: 'text', text: '纯词法词条只命中词面 omega' }] } } },
  ];
}

function vecOf(text) {
  const t = String(text ?? '');
  if (t === '数据库迁移锁冲突' || t === 'alpha') return [1, 0, 0, 0];
  if (t === '迁移记录查询') return [0, 0, 0, 1];
  if (t === '工具输出查询') return [0, 0.2, 0.9, 0];
  if (t.includes('表结构升级')) return [0.99, 0.1, 0, 0];
  if (t.includes('库锁迁移')) return [0.8, 0.6, 0, 0];
  if (t.includes('随后回答')) return [0.5, 0.5, 0.5, 0];
  if (t.includes('工具输出')) return [0, 0, 0, 1];
  if (t.includes('纯词法词条')) return [0, 0, 0, 0];
  if (t.includes('收件箱注入')) return [1, 0, 0, 0];
  if (t.includes('另一个 issue')) return [0, 0, 0, 1];
  if (t.includes('被替换的迁移锁')) return [0, 0, 0, 1];
  return [0, 0, 0, 1];
}

function makeEmbedder() {
  const stats = { queryCalls: 0, batchCalls: 0, batchTexts: [] };
  return {
    stats,
    embed: async (text) => { stats.queryCalls += 1; return vecOf(text); },
    embedBatch: async (texts) => {
      stats.batchCalls += 1;
      stats.batchTexts.push(...texts);
      return texts.map(vecOf);
    },
  };
}

async function withTmpAsync(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cs-mem-semantic-'));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function seeded(main) {
  const log = path.join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const events = fixture();
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeProjection(main, events, { logPath: log });
  return { log, root: resolveArchiveRoot(main) };
}

test('① semantic：无词面重叠仍按语义命中且按相似度排序；lexical 默认不变', async () => withTmpAsync(async (main) => {
  const { root } = seeded(main);
  const lexical = queryMemoryBlocks(main, { q: '数据库迁移锁冲突' });
  assert.equal(lexical.layer, 'L0', '纯词法下无词面重叠应无命中');
  assert.equal(lexical.hits.length, 0);

  const emb = makeEmbedder();
  const r = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', hops: 0 }, { embedder: emb, env: {} });
  assert.equal(r.modeRequested, 'semantic');
  assert.equal(r.modeUsed, 'semantic');
  assert.equal(r.layer, 'L1');
  assert.deepEqual(r.hits.map((h) => h.seq), [1, 5, 2], '语义命中按相似度降序（scope 内），低相似度与 shadowed 不入');
  assert.ok(r.hits.every((h) => h.layer === 'L1'));

  // sidecar 落盘：archive/vectors/index.jsonl，只含身份/hash/provider/model/dim/向量，不含正文与 API key
  const vecPath = path.join(root, 'vectors', 'index.jsonl');
  const cacheText = readFileSync(vecPath, 'utf8');
  assert.ok(cacheText.trim().length > 0);
  assert.equal(cacheText.includes('表结构升级'), false, '缓存不得包含源正文');
  assert.equal(cacheText.includes(BODY_SECRET), false, '缓存不得包含源正文');
  const records = cacheText.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(records.length >= 3);
  for (const rec of records) {
    assert.equal(typeof rec.key, 'string');
    assert.equal(rec.key.length, 64);
    assert.equal(rec.contentHash.length, 64);
    assert.equal(rec.provider, 'ollama');
    assert.equal(rec.model, 'bge-m3');
    assert.equal(rec.dim, 4);
    assert.equal(Array.isArray(rec.vec), true);
    assert.equal(rec.vec.length, 4);
    assert.equal(rec.text, undefined);
  }
  // I1：块与索引仍无正文
  const loaded = loadArchive(main);
  assert.equal(JSON.stringify(loaded.blocks).includes('表结构升级'), false);
}));

test('② hybrid：保留词法命中，同时并入语义命中并做融合排序', async () => withTmpAsync(async (main) => {
  seeded(main);
  const lex = queryMemoryBlocks(main, { q: 'alpha' });
  const lexSeqs = lex.hits.map((h) => h.seq);
  assert.ok(lexSeqs.includes(1), '词法命中 seq1');

  const lexOnly = queryMemoryBlocks(main, { q: 'omega' });
  assert.ok(lexOnly.hits.some((h) => h.seq === 7), 'omega 词法命中 seq7');
  const semOnly = await queryMemoryBlocksMulti(main, { q: 'omega', mode: 'semantic', hops: 0 }, { embedder: makeEmbedder(), env: {} });
  assert.equal(semOnly.hits.some((h) => h.seq === 7), false, '零向量行纯语义不命中');
  assert.ok(semOnly.hits.some((h) => h.seq === 4), '语义命中 seq4');

  const sem = await queryMemoryBlocksMulti(main, { q: 'alpha', mode: 'semantic' }, { embedder: makeEmbedder(), env: {} });
  const semSeqs = sem.hits.map((h) => h.seq);
  assert.ok(semSeqs.includes(5) && semSeqs.includes(1), '纯语义下命中 1/5/2');

  const hOmega = await queryMemoryBlocksMulti(main, { q: 'omega', mode: 'hybrid', hops: 0 }, { embedder: makeEmbedder(), env: {} });
  const omegaSeqs = hOmega.hits.map((x) => x.seq);
  assert.ok(omegaSeqs.includes(7), 'hybrid 保留词法-only 命中 seq7');
  assert.ok(omegaSeqs.includes(4), 'hybrid 并入语义命中 seq4');

  const h = await queryMemoryBlocksMulti(main, { q: 'alpha', mode: 'hybrid' }, { embedder: makeEmbedder(), env: {} });
  assert.equal(h.modeRequested, 'hybrid');
  assert.equal(h.modeUsed, 'hybrid');
  const seqs = h.hits.map((x) => x.seq);
  for (const s of [1, 2, 5, 7]) assert.ok(seqs.includes(s), `hybrid 应同时包含词法与语义命中（缺 seq ${s}：${seqs}）`);
  assert.equal(seqs[0], 1, '词法+语义双命中行融合分最高，排在首位');
  assert.ok(!seqs.includes(3), '默认 L1 下 L2 行不因词法或语义命中混入');
  assert.ok(!seqs.includes(6), 'shadowed 行不得混入 current');
}));

test('③ 结构化过滤不被语义绕过：issue/sid/since/until/layer/surface', async () => withTmpAsync(async (main) => {
  seeded(main);
  const opts = { embedder: makeEmbedder(), env: {}, semantic: { topK: 20, minScore: 0.35 } };

  const all = await queryMemoryBlocksMulti(main, { q: '迁移记录查询', mode: 'semantic', hops: 0 }, opts);
  assert.ok(all.hits.some((h) => h.seq === 4), '未过滤时应命中 issue 342 的迁移记录');
  assert.ok(!all.hits.some((h) => h.seq === 6), 'current 默认排除 shadowed');

  const byIssue = await queryMemoryBlocksMulti(main, { q: '迁移记录查询', mode: 'semantic', issue: '341', hops: 0 }, opts);
  assert.equal(byIssue.hits.some((h) => h.seq === 4), false, 'issue 过滤在语义召回前生效');

  const bySid = await queryMemoryBlocksMulti(main, { q: '迁移记录查询', mode: 'semantic', sid: 's-1', hops: 0 }, opts);
  assert.equal(bySid.hits.some((h) => h.seq === 4), false, 'sid 过滤在语义召回前生效');

  const bySince = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', since: '2026-12-15T10:00:04.000Z', hops: 0 }, opts);
  assert.deepEqual(bySince.hits.map((h) => h.seq), [5], 'since 过滤掉更早事件');

  const l2 = await queryMemoryBlocksMulti(main, { q: '迁移记录查询', mode: 'semantic', layer: 2, hops: 0 }, opts);
  assert.equal(l2.layer, 'L2');
  assert.deepEqual(l2.hits.map((h) => h.seq), [3], '层过滤：语义只返回请求的 L2 层');
  const l1 = await queryMemoryBlocksMulti(main, { q: '迁移记录查询', mode: 'semantic', hops: 0 }, opts);
  assert.equal(l1.hits.some((h) => h.seq === 3), false, '默认 L1 不返回 L2 命中');

  const shadow = await queryMemoryBlocksMulti(main, { q: '迁移记录查询', mode: 'semantic', issue: '341', surface: 'shadowed', hops: 0 }, opts);
  assert.deepEqual(shadow.hits.map((h) => h.seq), [6], '显式 surface=shadowed 才取 shadowed 面');
}));

test('④ 关系扩展：语义只影响 seed；hops 仍从 seed 出发、限一跳；hops:0 关闭', async () => withTmpAsync(async (main) => {
  seeded(main);
  const base = { embedder: makeEmbedder(), env: {}, semantic: { minScore: 0.9, topK: 20 } };
  const noHop = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', hops: 0 }, base);
  assert.deepEqual(noHop.hits.map((h) => h.seq), [1], 'minScore 0.9 只留 seq1；hops:0 不扩展');
  const withHop = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic' }, base);
  assert.ok(withHop.hops === 1);
  const seqs = withHop.hits.map((h) => h.seq);
  assert.ok(seqs.includes(1));
  assert.ok(seqs.includes(2), `一跳扩展应带出同 scope 的相邻行（${seqs}）`);
  assert.ok(withHop.hits.length > noHop.hits.length);
}));

test('⑤ 预算截断：语义命中响应仍受 Budget bytes 封顶，超限 TRUNCATED + remainingSeq', async () => withTmpAsync(async (main) => {
  seeded(main);
  const cap = 600;
  const r = await queryMemoryBlocksMulti(
    main,
    { q: '数据库迁移锁冲突', mode: 'semantic' },
    { embedder: makeEmbedder(), env: {}, bytes: cap, rows: 100 },
  );
  assert.equal(r.truncated, 'TRUNCATED');
  assert.ok(Array.isArray(r.remainingSeq) && r.remainingSeq.length > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(r), 'utf8') <= cap, `响应 ${Buffer.byteLength(JSON.stringify(r))}B ≤ ${cap}B`);
}));

test('⑥ 降级：embedding 关闭/异常/无向量 → 显式 lexical 结果 + modeRequested/modeUsed/degraded，且密钥脱敏', async () => withTmpAsync(async (main) => {
  seeded(main);

  const off = await queryMemoryBlocksMulti(
    main,
    { q: 'alpha', mode: 'semantic' },
    { env: { CONCERTO_EMBED_PROVIDER: 'none' } },
  );
  assert.equal(off.modeRequested, 'semantic');
  assert.equal(off.modeUsed, 'lexical');
  assert.match(String(off.degraded), /none/);
  assert.ok(off.hits.length > 0 && off.hits.some((h) => h.seq === 1), 'semantic 降级仍返回关键词结果而非空');

  const keyedEnv = {
    CONCERTO_EMBED_PROVIDER: 'ollama',
    CONCERTO_EMBED_ENDPOINT: 'http://127.0.0.1:9/embeddings',
    CONCERTO_EMBED_API_KEY: API_KEY_SECRET,
  };
  const throwing = {
    embed: async () => { throw new Error(`upstream boom ${API_KEY_SECRET}`); },
    embedBatch: async (texts) => texts.map(() => [1, 0, 0, 0]),
  };
  const bad = await queryMemoryBlocksMulti(main, { q: 'alpha', mode: 'semantic' }, { embedder: throwing, env: keyedEnv });
  assert.equal(bad.modeRequested, 'semantic');
  assert.equal(bad.modeUsed, 'lexical');
  assert.match(String(bad.degraded), /语义向量不可用/);
  assert.equal(String(bad.degraded).includes(API_KEY_SECRET), false, '降级原因不得泄漏 API key');
  assert.equal(JSON.stringify(bad).includes(API_KEY_SECRET), false, '响应体不得泄漏 API key');
  assert.ok(bad.hits.some((h) => h.seq === 1), '异常降级仍返回词法结果');

  const nullBatch = {
    embed: async () => [1, 0, 0, 0],
    embedBatch: async (texts) => texts.map(() => null),
  };
  const emptyVec = await queryMemoryBlocksMulti(main, { q: 'alpha', mode: 'hybrid' }, { embedder: nullBatch, env: {} });
  assert.equal(emptyVec.modeRequested, 'hybrid');
  assert.equal(emptyVec.modeUsed, 'lexical');
  assert.match(String(emptyVec.degraded), /没有可用向量/);
  assert.ok(emptyVec.hits.some((h) => h.seq === 1));
}));

test('⑦ 向量缓存：增量复用、损坏忽略并重建、模型切换失效、缓存不含 API key', async () => withTmpAsync(async (main) => {
  const { root } = seeded(main);
  const vecPath = path.join(root, 'vectors', 'index.jsonl');
  const emb = makeEmbedder();
  const first = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic' }, { embedder: emb, env: {} });
  assert.ok(first.hits.length > 0);
  const afterFirst = emb.stats.batchCalls;
  assert.ok(afterFirst >= 1, '首次需生成向量');

  await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic' }, { embedder: emb, env: {} });
  assert.equal(emb.stats.batchCalls, afterFirst, '二次调用命中有效缓存，不重算');

  writeFileSync(vecPath, '{not json\n', 'utf8');
  const rebuilt = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic' }, { embedder: emb, env: {} });
  assert.ok(emb.stats.batchCalls > afterFirst, '坏缓存被忽略并重建');
  assert.ok(rebuilt.hits.length > 0);
  for (const line of readFileSync(vecPath, 'utf8').trim().split('\n')) JSON.parse(line);

  const emb2 = makeEmbedder();
  const r2 = await queryMemoryBlocksMulti(
    main,
    { q: '数据库迁移锁冲突', mode: 'semantic' },
    { embedder: emb2, env: {}, embedConfig: { model: 'm2' } },
  );
  assert.ok(emb2.stats.batchCalls >= 1, '模型切换导致缓存整体失效并重算');
  assert.ok(r2.hits.length > 0);
  const lines = readFileSync(vecPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.length > 0 && lines.every((rec) => rec.model === 'm2'));

  // 带 API key 配置成功路径：缓存不得写入 key
  const keyEnv = {
    CONCERTO_EMBED_PROVIDER: 'openai-compatible',
    CONCERTO_EMBED_ENDPOINT: 'http://127.0.0.1:9/embeddings',
    CONCERTO_EMBED_API_KEY: API_KEY_SECRET,
  };
  const r3 = await queryMemoryBlocksMulti(
    main,
    { q: '数据库迁移锁冲突', mode: 'semantic' },
    { embedder: makeEmbedder(), env: keyEnv },
  );
  assert.ok(r3.hits.length > 0);
  const cacheText = readFileSync(vecPath, 'utf8');
  assert.equal(cacheText.includes(API_KEY_SECRET), false, '向量缓存不得包含 API key');
}));

test('⑧ 配置与未知模式：默认调优保守、env/参数可覆盖；未知 mode 显式 INVALID_MODE', async () => withTmpAsync(async (main) => {
  assert.deepEqual(resolveSemanticConfig({}, {}), { ...SEMANTIC_DEFAULTS });
  assert.deepEqual(
    resolveSemanticConfig({}, {
      CONCERTO_MEMORY_SEMANTIC_TOPK: '7',
      CONCERTO_MEMORY_SEMANTIC_MIN_SCORE: '0.6',
      CONCERTO_MEMORY_HYBRID_LEXICAL_WEIGHT: '0.3',
      CONCERTO_MEMORY_HYBRID_SEMANTIC_WEIGHT: '0.7',
    }),
    { topK: 7, minScore: 0.6, lexicalWeight: 0.3, semanticWeight: 0.7 },
  );
  assert.equal(resolveSemanticConfig({ topK: 5, minScore: 9 }, {}).topK, 5);
  assert.equal(resolveSemanticConfig({ minScore: 9 }, {}).minScore, 1);

  const noArchive = path.join(main, 'no-archive');
  assert.throws(
    () => queryMemoryBlocks(noArchive, { q: 'alpha', mode: 'bogus' }),
    (err) => err.code === 'INVALID_MODE',
    '没有 archive 也先校验 mode',
  );

  seeded(main);
  assert.throws(
    () => queryMemoryBlocks(main, { q: 'alpha', mode: 'bogus' }),
    (err) => err.code === 'INVALID_MODE',
  );
  await assert.rejects(
    () => queryMemoryBlocksMulti(main, { q: 'alpha', mode: 'bogus' }, { embedder: makeEmbedder(), env: {} }),
    (err) => err.code === 'INVALID_MODE',
  );
}));

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => resolve(raw));
  });
}

test('⑨ code_memory query：schema 有 mode；lexical 报告兼容；semantic/hybrid 显示 requested/used；降级显示原因；未知值报错', async () => withTmpAsync(async (main) => {
  seeded(main);
  const tools = createTools({ workDir: () => main, isAuthorizedWorkspace: () => true });
  const mem = tools.tools.find((x) => x.name === 'code_memory');
  assert.deepEqual(mem.parameters.properties.mode.enum, ['lexical', 'semantic', 'hybrid']);
  const run = async (args) => String((await mem.execute({ action: 'query', ...args }, {})).report ?? '');

  const lexical = await run({ q: 'alpha' });
  assert.match(lexical, /layer: L1/);
  assert.doesNotMatch(lexical, /mode requested=/, '默认 lexical 报告格式保持兼容');

  const bad = await run({ q: 'alpha', mode: 'bogus' });
  assert.match(bad, /INVALID_MODE/);

  const saved = {};
  const keys = ['CONCERTO_EMBED_PROVIDER', 'CONCERTO_EMBED_ENDPOINT', 'CONCERTO_EMBED_MODEL', 'CONCERTO_EMBED_API_KEY'];
  const setEnv = (patch) => {
    for (const k of keys) {
      if (!(k in saved)) saved[k] = process.env[k];
      if (patch[k] === undefined) delete process.env[k];
      else process.env[k] = patch[k];
    }
  };
  try {
    setEnv({ CONCERTO_EMBED_PROVIDER: 'none' });
    const degraded = await run({ q: 'alpha', mode: 'semantic' });
    assert.match(degraded, /mode requested=semantic used=lexical/);
    assert.match(degraded, /degraded: "/);
    assert.match(degraded, /seq 1/);
    assert.ok(!degraded.includes('没有命中'), '降级仍返回关键词命中');

    // 本地 mock HTTP（openai-compatible 形状）跑通成功语义路径
    const server = http.createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ embedding: vecOf(body.input) }] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      resetEmbedderCircuit();
      setEnv({
        CONCERTO_EMBED_PROVIDER: 'openai-compatible',
        CONCERTO_EMBED_ENDPOINT: `http://127.0.0.1:${port}/v1/embeddings`,
        CONCERTO_EMBED_MODEL: 'mock-model',
        CONCERTO_EMBED_API_KEY: API_KEY_SECRET,
      });
      const semantic = await run({ q: '数据库迁移锁冲突', mode: 'semantic' });
      assert.match(semantic, /mode requested=semantic used=semantic/);
      assert.doesNotMatch(semantic, /degraded: "/);
      assert.match(semantic, /seq 1/);
      assert.equal(semantic.includes(API_KEY_SECRET), false, '报告不得泄漏 API key');
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    resetEmbedderCircuit();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}));

test('⑩ 嵌套 content 数组：inbox/spliced 行也产向量并可被 semantic 召回', async () => withTmpAsync(async (main) => {
  const log = path.join(main, '.dsh', 'sessions', 's-inbox', 'session.v4.jsonl');
  mkdirSync(path.dirname(log), { recursive: true });
  const events = [
    { seq: 1, ts: '2026-12-15T10:00:01.000Z', type: 'user/message', issue: '341', sid: 's-inbox', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '用户提问' }] } },
    { seq: 2, ts: '2026-12-15T10:00:02.000Z', type: 'agent/inbox/spliced', issue: '341', sid: 's-inbox', data: { target: 'next-step', start: 0, inserted: [{ role: 'user', content: [{ type: 'text', text: '收件箱注入正文' }], id: 'i1' }] } },
  ];
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeProjection(main, events, { logPath: log });
  const root = resolveArchiveRoot(main);
  const emb = { embed: async (t) => vecOf(t), embedBatch: async (ts) => ts.map(vecOf) };

  assert.equal(eventPartText({ type: 'tool/call', data: { arguments: { command: 'ls' } } }), '{"command":"ls"}', '对象型 arguments 用 JSON.stringify 兜底');

  const r = await queryMemoryBlocksMulti(main, { q: '收件箱注入查询', mode: 'semantic', surface: 'log-only', hops: 0 }, { embedder: emb, env: {} });
  const records = readFileSync(path.join(root, 'vectors', 'index.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(records.length, 2, 'user 与 inbox/spliced 两行都应产出向量记录');
  assert.ok(r.hits.some((h) => h.seq === 2), 'inbox/spliced 的 L1 正文可被 semantic 召回');
  const h = await queryMemoryBlocksMulti(main, { q: '收件箱注入查询', mode: 'hybrid', surface: 'log-only', hops: 0 }, { embedder: emb, env: {} });
  assert.ok(h.hits.some((x) => x.seq === 2), 'inbox/spliced 的 L1 正文可被 hybrid 召回');
}));

test('⑪ 维度校验缓存自愈：错误维度缓存被重建，批次错误维度不落盘，恢复后不永久降级', async () => withTmpAsync(async (main) => {
  const { root } = seeded(main);
  const vecPath = path.join(root, 'vectors', 'index.jsonl');
  const readRecords = () => {
    const t = readFileSync(vecPath, 'utf8').trim();
    return t ? t.split('\n').map((l) => JSON.parse(l)) : [];
  };

  const emb = makeEmbedder();
  const ok = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', hops: 0 }, { embedder: emb, env: {} });
  assert.equal(ok.modeUsed, 'semantic');
  assert.equal(emb.stats.batchCalls, 1);
  assert.ok(readRecords().length > 0 && readRecords().every((r) => r.dim === 4));

  // 旧维度缓存（dim=2）撞上查询向量 dim=4：缓存记录不再判有效 → 重算并覆盖
  const stale = readRecords().map((r) => ({ ...r, dim: 2, vec: r.vec.slice(0, 2) }));
  writeFileSync(vecPath, `${stale.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  const healed = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', hops: 0 }, { embedder: emb, env: {} });
  assert.equal(healed.modeUsed, 'semantic', '维度不符的旧缓存重算后恢复，不是永久降级');
  assert.equal(emb.stats.batchCalls, 2, '错误维度缓存触发重算');
  assert.ok(healed.hits.length > 0);
  assert.ok(readRecords().every((r) => r.dim === 4));

  // 批次返回错误维度：本次降级，错误维度记录不写进缓存；下一轮返回正确维度即恢复
  const badDim = {
    calls: 0,
    embed: async (t) => vecOf(t),
    embedBatch: async (texts) => { badDim.calls += 1; return texts.map((t) => vecOf(t).slice(0, 3)); },
  };
  writeFileSync(vecPath, '', 'utf8');
  const degraded = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', hops: 0 }, { embedder: badDim, env: {} });
  assert.equal(degraded.modeUsed, 'lexical');
  assert.match(String(degraded.degraded), /没有可用向量/);
  assert.equal(readRecords().some((r) => r.dim === 3), false, '错误维度向量不得落入缓存');

  const goodDim = {
    calls: 0,
    embed: async (t) => vecOf(t),
    embedBatch: async (texts) => { goodDim.calls += 1; return texts.map(vecOf); },
  };
  const recovered = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', hops: 0 }, { embedder: goodDim, env: {} });
  assert.equal(recovered.modeUsed, 'semantic', '下一轮返回正确维度即恢复，不永久降级');
  assert.equal(goodDim.calls, 1);
  assert.ok(recovered.hits.length > 0);
  assert.ok(readRecords().every((r) => r.dim === 4));
}));

test('⑫ layer 过滤先于评分与 topK（#341）：他层高相似行不挤占目标层名额', async () => withTmpAsync(async (main) => {
  seeded(main);
  const emb = {
    embed: async (t) => (t === '数据库迁移锁冲突' ? [0.7, 0, 0, 0.7] : vecOf(t)),
    embedBatch: async (ts) => ts.map(vecOf),
  };
  const opts = { embedder: emb, env: {}, semantic: { topK: 1, minScore: 0.35 } };

  const semantic = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', issue: '341', hops: 0 }, opts);
  assert.equal(semantic.layer, 'L1');
  assert.deepEqual(semantic.hits.map((h) => h.seq), [1], 'L2 的 seq3 相似度更高，但 topK=1 只从 L1 取 → seq1');

  const hybrid = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'hybrid', issue: '341', hops: 0 }, opts);
  assert.equal(hybrid.layer, 'L1');
  assert.deepEqual(hybrid.hits.map((h) => h.seq), [1], 'hybrid 同样只从目标层取 topK');

  const l2 = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', issue: '341', layer: 2, hops: 0 }, opts);
  assert.equal(l2.layer, 'L2');
  assert.deepEqual(l2.hits.map((h) => h.seq), [3], 'layer=2 时只从 L2 取 topK');
}));

test('⑬ 部分行嵌入失败显式告警（#341），不静默返回不完整 semantic', async () => withTmpAsync(async (main) => {
  seeded(main);
  const emb = {
    embed: async (t) => vecOf(t),
    embedBatch: async (ts) => ts.map((t, i) => (i === 0 ? null : vecOf(t))),
  };
  const r = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', hops: 0 }, { embedder: emb, env: {} });
  assert.equal(r.modeUsed, 'semantic', '仍有可用向量时保留 semantic');
  assert.ok(Array.isArray(r.warnings) && r.warnings.some((w) => /部分行嵌入失败（1 条）/.test(w)), `warnings 应说明部分失败：${JSON.stringify(r.warnings)}`);
  assert.ok(r.hits.length > 0, '其余行仍可召回');
}));

test('⑭ 向量同步只读已登记绝对 logPath（#341）：篡改块行路径被拒且不嵌入其内容', async () => withTmpAsync(async (main) => {
  const { root } = seeded(main);
  const secret = path.join(main, 'secret.txt');
  writeFileSync(secret, '绝对不应被嵌入的秘密内容\n', 'utf8');

  // 篡改块文件里的 refs.logPath：一条改成未登记的绝对路径，一条改成相对路径。
  const entries = readFileSync(path.join(root, 'index.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  let absTampered = false;
  let relTampered = false;
  for (const entry of entries) {
    const blockFile = path.join(root, entry.path);
    const rows = readFileSync(blockFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    for (const row of rows) {
      if (!absTampered) {
        row.refs = { ...(row.refs ?? {}), logPath: secret };
        absTampered = true;
      } else if (!relTampered) {
        row.refs = { ...(row.refs ?? {}), logPath: 'relative/session.v4.jsonl' };
        relTampered = true;
        break;
      }
    }
    const nextBlock = `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
    writeFileSync(blockFile, nextBlock, 'utf8');
    // 索引校验 block 字节数与 sha256；篡改内容后同步改，才能读到向量同步那一步
    entry.bytes = Buffer.byteLength(nextBlock, 'utf8');
    entry.sha256 = createHash('sha256').update(nextBlock, 'utf8').digest('hex');
    if (relTampered) break;
  }
  writeFileSync(path.join(root, 'index.jsonl'), `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  assert.ok(absTampered && relTampered, '夹具应至少覆盖两条块行');

  const emb = makeEmbedder();
  const r = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', hops: 0 }, { embedder: emb, env: {} });
  assert.ok(Array.isArray(r.warnings) && r.warnings.some((w) => /未在档案索引登记或不是绝对路径/.test(w)), `应告警拒绝篡改路径：${JSON.stringify(r.warnings)}`);
  assert.equal(emb.stats.batchTexts.some((t) => t.includes('绝对不应被嵌入的秘密')), false, '未登记绝对路径的内容不得送去嵌入');
  assert.ok(r.hits.length > 0, '其余登记行仍可召回');
}));

test('⑮ 整批嵌入抛错（#341）：failed 计入全部行，降级原因与 warning 口径一致', async () => withTmpAsync(async (main) => {
  seeded(main);
  const emb = {
    embed: async () => [0.1, 0.2, 0.3, 0.4],
    embedBatch: async () => { throw new Error('batch boom'); },
  };
  const r = await queryMemoryBlocksMulti(main, { q: '表结构升级阻塞合并', mode: 'semantic', hops: 0 }, { embedder: emb, env: {} });
  assert.equal(r.modeUsed, 'lexical');
  const m = /嵌入失败 (\d+) 条/.exec(r.degraded ?? '');
  assert.ok(m, `降级原因应给出嵌入失败条数：${r.degraded}`);
  const n = Number(m[1]);
  assert.ok(n > 0, `整批失败必须计入 failed：${r.degraded}`);
  assert.ok((r.warnings ?? []).some((w) => w.includes(`批量嵌入失败（${n} 条）`)), `warning 条数与降级原因一致：${JSON.stringify(r.warnings)}`);
  assert.equal((r.warnings ?? []).some((w) => /部分行嵌入失败（0 条）|嵌入失败 0 条/.test(w)), false, '不应出现 0 条告警');
}));

test('⑯ queryVector 注入（#342）：有限非空向量直接复用不再嵌入；非法/缺失退回自行嵌入', async () => withTmpAsync(async (main) => {
  seeded(main);
  const emb = makeEmbedder();
  const reused = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', hops: 0 }, {
    embedder: emb, env: {}, queryVector: [1, 0, 0, 0],
  });
  assert.equal(emb.stats.queryCalls, 0, '注入有效 queryVector 时不再调用 embed');
  assert.equal(reused.modeUsed, 'semantic');
  assert.deepEqual(reused.hits.map((h) => h.seq), [1, 5, 2]);

  for (const badVec of [[], 'not-a-vector', [1, Number.NaN], [1, 'x']]) {
    const emb2 = makeEmbedder();
    const fallback = await queryMemoryBlocksMulti(main, { q: '数据库迁移锁冲突', mode: 'semantic', hops: 0 }, {
      embedder: emb2, env: {}, queryVector: badVec,
    });
    assert.equal(emb2.stats.queryCalls, 1, `非法 queryVector 退回原逻辑自行嵌入：${JSON.stringify(badVec)}`);
    assert.equal(fallback.modeUsed, 'semantic');
    assert.deepEqual(fallback.hits.map((h) => h.seq), [1, 5, 2]);
  }
}));
