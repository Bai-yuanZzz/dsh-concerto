// #342 知识层多模式检索：lexical 兼容零 embedding、semantic/hybrid 召回与降级、向量 sidecar 缓存自愈。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  addKnowledge, verifyKnowledge, retrieveKnowledge, buildPublicEntry, writePublicEntry, addNegativeKnowledge, readKnowledge,
} from '../lib/concerto-knowledge.js';
import { buildMemoryTool } from '../lib/tools-memory.js';
import { knowledgeVectorsPathOf, syncKnowledgeVectors } from '../lib/knowledge-vector.js';
import { writeProjection } from '../lib/memory-blocks-store.js';

const tmpMains = [];
function tmpWs(prefix = 'kb-mode-') {
  const main = mkdtempSync(join(tmpdir(), prefix));
  tmpMains.push(main);
  mkdirSync(join(main, '.Concerto', 'memory'), { recursive: true });
  const wt = join(main, '.Concerto', 'worktrees', 'issue-test');
  mkdirSync(wt, { recursive: true });
  return wt;
}
after(() => { for (const p of tmpMains) { try { rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } } });

const mainOf = (root) => resolve(root, '..', '..', '..');
const NODE = JSON.stringify(process.execPath);
const OK_CMD = `${NODE} -e "console.log('ok')"`;
const EMBED_CONFIG = { provider: 'ollama', endpoint: 'http://127.0.0.1:9/api/embeddings', model: 'm1' };

function makeFakeEmbedder(table, counter = { embed: 0, batch: 0, batchSizes: [] }) {
  const vecOf = (text) => {
    const s = String(text ?? '');
    for (const [needle, vec] of table) if (s.includes(needle)) return vec.slice();
    return [0, 0, 0, 1];
  };
  return {
    counter,
    embedder: {
      embed: async (text) => { counter.embed += 1; return vecOf(text); },
      embedBatch: async (texts) => { counter.batch += 1; counter.batchSizes.push(texts.length); return texts.map(vecOf); },
    },
  };
}

async function addVerified(root, input) {
  const { item } = await addKnowledge(root, input);
  const v = await verifyKnowledge(root, { id: item.id, command: OK_CMD, cwd: root });
  assert.equal(v.ok, true);
  return item;
}

test('缺省 lexical：不调用 embedder、返回结构不变、报告逐字不变', async () => {
  const root = tmpWs();
  try {
    const item = await addVerified(root, { rule: '构建缓存损坏时清空 node_modules', kind: 'problem', repos: ['repo-a'], tags: ['build'] });
    let called = 0;
    const embedder = {
      embed: async () => { called += 1; throw new Error('should not embed'); },
      embedBatch: async () => { called += 1; throw new Error('should not embed'); },
    };
    const r = await retrieveKnowledge(root, {
      query: '缓存损坏', repos: ['repo-a'], includeMemory: false, embedder,
      embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(called, 0);
    assert.equal('modeRequested' in r, false);
    assert.equal('modeUsed' in r, false);
    assert.equal('modeDegraded' in r, false);
    assert.equal(r.degraded, '');
    assert.ok(r.hits.some((h) => h.id === item.id && h.layer === 'private'));

    const tool = buildMemoryTool({ workDir: () => root, isWsAuthorized: () => true });
    const out = await tool.execute({ action: 'knowledge', q: '缓存损坏', repos: ['repo-a'], includeMemory: false }, {});
    const firstLine = String(out.report).split('\n')[0];
    assert.equal(firstLine, `## 知识统一检索 · ${basename(root)}`);
    assert.equal(String(out.report).includes('mode requested='), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('非法 mode 显式报 INVALID_MODE（未传/空串仍按 lexical）', async () => {
  const root = tmpWs();
  try {
    await assert.rejects(
      () => retrieveKnowledge(root, { query: 'x', mode: 'fuzzy' }),
      (err) => err.code === 'INVALID_MODE',
    );
    const ok = await retrieveKnowledge(root, { query: '', fingerprint: 'FP-NONE', mode: '', includeMemory: false });
    assert.equal('modeRequested' in ok, false);

    const tool = buildMemoryTool({ workDir: () => root, isWsAuthorized: () => true });
    const bad = await tool.execute({ action: 'knowledge', q: 'x', mode: 'fuzzy', repos: ['repo-a'] }, {});
    assert.match(String(bad.report), /INVALID_MODE/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('semantic：召回无词面重叠的公开/私有条目，公开同 id 压掉私有', async () => {
  const root = tmpWs();
  try {
    const pub = await addVerified(root, { rule: 'CI 流水线红灯排查流程', kind: 'problem', repos: ['repo-a'], tags: ['ci'] });
    const itemNow = (await readKnowledge(root)).items.find((x) => x.id === pub.id);
    const built = buildPublicEntry(itemNow, { repo: 'repo-a', confirm: true });
    assert.equal(built.ok, true);
    const written = await writePublicEntry(root, built.entry, { repo: 'repo-a' });
    assert.equal(written.ok, true);
    const priv = await addVerified(root, { rule: '数据库迁移前先备份 schema', kind: 'fact', repos: ['repo-a'], tags: ['db'] });
    const noise = await addVerified(root, { rule: '完全无关主题的条目', kind: 'fact', repos: ['repo-a'] });

    const table = [
      ['发布流程挂了', [1, 0, 0, 0]],
      ['CI 流水线', [1, 0.05, 0, 0]],
      ['数据库迁移', [0, 1, 0, 0]],
      ['完全无关', [0, 0, 0, 1]],
    ];
    const { embedder, counter } = makeFakeEmbedder(table);
    const r = await retrieveKnowledge(root, {
      query: '发布流程挂了', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(r.modeRequested, 'semantic');
    assert.equal(r.modeUsed, 'semantic');
    assert.equal(r.modeDegraded, '');
    assert.equal(counter.embed, 1, '同一查询只嵌入一次 query 向量');
    assert.ok(r.hits.some((h) => h.layer === 'repo-kb' && h.id === pub.id));
    assert.equal(r.hits.some((h) => h.layer === 'private' && h.id === pub.id), false, '公开同 id 压掉私有');
    assert.equal(r.hits.some((h) => h.id === priv.id), false, '语义不相关的条目不召回');
    assert.equal(r.hits.some((h) => h.id === noise.id), false);

    // 同一查询在 lexical 下零命中且不调用 embedder
    let lexicalCalls = 0;
    const failEmbedder = {
      embed: async () => { lexicalCalls += 1; throw new Error('no'); },
      embedBatch: async () => { lexicalCalls += 1; throw new Error('no'); },
    };
    const lex = await retrieveKnowledge(root, { query: '发布流程挂了', repos: ['repo-a'], includeMemory: false, embedder: failEmbedder });
    assert.equal(lexicalCalls, 0);
    assert.equal(lex.hits.some((h) => h.id === pub.id || h.id === priv.id), false);

    // 私有条目也能被语义召回；公开层与私有层同时命中时层顺序优先于语义分数
    const { embedder: emb2 } = makeFakeEmbedder([
      ['两者都匹配', [1, 1, 0, 0]],
      ['数据库迁移失败', [0, 1, 0, 0]],
      ['CI 流水线', [1, 0, 0, 0]],
      ['数据库迁移', [0, 1, 0, 0]],
    ]);
    const r2 = await retrieveKnowledge(root, {
      query: '数据库迁移失败', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
      embedder: emb2, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.ok(r2.hits.some((h) => h.layer === 'private' && h.id === priv.id));
    const r3 = await retrieveKnowledge(root, {
      query: '两者都匹配', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
      embedder: emb2, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(r3.hits[0].layer, 'repo-kb', '层顺序优先于语义分数');
    assert.ok(r3.hits.some((h) => h.layer === 'private' && h.id === priv.id));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('hybrid：词法+语义去重融合且确定性排序', async () => {
  const root = tmpWs();
  try {
    const a = await addVerified(root, { rule: '数据库迁移前先备份 schema', kind: 'fact', repos: ['repo-a'] });
    const b = await addVerified(root, { rule: 'CI 流水线红灯排查流程', kind: 'problem', repos: ['repo-a'] });
    const table = [
      ['数据库迁移前先备份', [0, 1, 0, 0]],
      ['数据库迁移前先备份 schema', [0, 1, 0, 0]],
      ['发布流程挂了', [1, 0, 0, 0]],
      ['CI 流水线', [0.95, 0.05, 0, 0]],
    ];
    const { embedder } = makeFakeEmbedder(table);
    const opts = {
      mode: 'hybrid', repos: ['repo-a'], includeMemory: false,
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    };
    const r1 = await retrieveKnowledge(root, { query: '数据库迁移前先备份', ...opts });
    assert.equal(r1.modeUsed, 'hybrid');
    assert.equal(r1.hits.filter((h) => h.id === a.id).length, 1, 'lexical+semantic 同一候选只出现一次');
    const r2 = await retrieveKnowledge(root, { query: '数据库迁移前先备份', ...opts });
    assert.deepEqual(r2.hits.map((h) => h.id), r1.hits.map((h) => h.id), '排序确定性');

    const rSem = await retrieveKnowledge(root, { query: '发布流程挂了', ...opts });
    assert.ok(rSem.hits.some((h) => h.id === b.id), 'hybrid 也召回语义命中');
    assert.equal(rSem.hits.filter((h) => h.id === b.id).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('语义路径仍守：负结果短路、scope/env、确定性过滤、limit 预算', async () => {
  const root = tmpWs();
  try {
    const a = await addVerified(root, {
      rule: 'CI 流水线红灯排查流程', kind: 'problem', repos: ['repo-a'], fingerprint: 'FP-A', tags: ['ci'],
    });
    const b = await addVerified(root, {
      rule: 'CI 流水线部署脚本检查', kind: 'fact', repos: ['repo-b'], fingerprint: 'FP-B', tags: ['ci'],
    });
    const envItem = await addVerified(root, {
      rule: 'CI 流水线环境受限条目', kind: 'fact', repos: ['repo-a'], env: { os: 'plan9' },
    });
    await addNegativeKnowledge(root, { query: '负例语义查询', scope: { repos: ['repo-a'] }, evidence: 'x', ttlMs: 60000 });
    const table = [
      ['负例语义查询', [1, 0, 0, 0]],
      ['部署流程挂了', [1, 0, 0, 0]],
      ['CI 流水线', [1, 0, 0, 0]],
    ];
    const { embedder, counter } = makeFakeEmbedder(table);
    const base = { mode: 'semantic', repos: ['repo-a'], includeMemory: false, embedder, embedConfig: EMBED_CONFIG, embedEnv: {} };

    const neg = await retrieveKnowledge(root, { query: '负例语义查询', ...base });
    assert.equal(neg.excluded, true);
    assert.equal(counter.embed, 0, '负结果短路先于 embedding');

    const envBlocked = await retrieveKnowledge(root, { query: '部署流程挂了', env: { os: process.platform }, ...base });
    assert.equal(envBlocked.hits.some((h) => h.id === envItem.id), false);
    assert.ok(envBlocked.warnings.some((w) => w.code === 'env-mismatch' && w.id === envItem.id));

    const fp = await retrieveKnowledge(root, { query: '部署流程挂了', fingerprint: 'FP-A', ...base });
    assert.ok(fp.hits.some((h) => h.id === a.id));
    assert.equal(fp.hits.some((h) => h.id === b.id), false, 'fingerprint 确定性过滤仍生效');

    const ltd = await retrieveKnowledge(root, { query: '部署流程挂了', limit: 1, ...base });
    assert.equal(ltd.hits.length, 1, 'limit 预算仍生效');

    // 空间作用域：条目声明 folders 后路径提示不符即不收窄
    const scoped = await addVerified(root, {
      rule: 'CI 流水线限定目录条目', kind: 'fact', repos: ['repo-a'], scope: { folders: ['lib'] },
    });
    const miss = await retrieveKnowledge(root, { query: '部署流程挂了', path: 'web/x.js', ...base });
    assert.equal(miss.hits.some((h) => h.id === scoped.id), false);
    const hit = await retrieveKnowledge(root, { query: '部署流程挂了', path: 'lib/x.js', ...base });
    assert.ok(hit.hits.some((h) => h.id === scoped.id));

    // 语义模式下确定性查询（无 q）照常工作且不硬调 embedding
    const embedBeforeNoQ = counter.embed;
    const fpNoQ = await retrieveKnowledge(root, {
      fingerprint: 'FP-A', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(counter.embed, embedBeforeNoQ, '无 q 的确定性查询不调用 embedder');
    assert.equal(fpNoQ.modeUsed, 'lexical');
    assert.match(fpNoQ.modeDegraded, /查询没有文本/);
    assert.ok(fpNoQ.hits.some((h) => h.id === a.id));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('embedding 失败/关闭/非法配置：显式降级 lexical 且脱敏不泄密', async () => {
  const root = tmpWs();
  try {
    const item = await addVerified(root, { rule: '缓存损坏清理重装', kind: 'problem', repos: ['repo-a'] });
    const SECRET = ['sk', 'test', 'secret', 'leak', '9f3a'].join('-');
    const leak = () => new Error(`boom ${SECRET}`);
    const embedder = { embed: async () => { throw leak(); }, embedBatch: async () => { throw leak(); } };

    const r = await retrieveKnowledge(root, {
      query: '缓存损坏', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
      embedder, embedConfig: EMBED_CONFIG,
      embedEnv: { CONCERTO_EMBED_PROVIDER: 'ollama', CONCERTO_EMBED_API_KEY: SECRET },
    });
    assert.equal(r.modeRequested, 'semantic');
    assert.equal(r.modeUsed, 'lexical');
    assert.match(r.modeDegraded, /\[redacted\]/);
    assert.equal(r.modeDegraded.includes(SECRET), false);
    assert.equal(JSON.stringify(r).includes(SECRET), false);
    assert.ok(r.warnings.some((w) => w.code === 'semantic-degraded'));
    assert.ok(r.hits.some((h) => h.id === item.id), '降级后 lexical 命中仍可用');

    // endpoint 内联凭据被拒且不回显
    const inline = await retrieveKnowledge(root, {
      query: '缓存损坏', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
      embedder, embedConfig: { provider: 'openai-compatible', endpoint: `http://user:${SECRET}@127.0.0.1/v1` }, embedEnv: {},
    });
    assert.equal(inline.modeUsed, 'lexical');
    assert.equal(JSON.stringify(inline).includes(SECRET), false);
    assert.equal(JSON.stringify(inline).includes('user:'), false);

    // provider=none：不调用 embedder，直接降级
    let calls = 0;
    const counting = { embed: async () => { calls += 1; throw new Error('no'); }, embedBatch: async () => { calls += 1; throw new Error('no'); } };
    const off = await retrieveKnowledge(root, {
      query: '缓存损坏', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
      embedder: counting, embedEnv: { CONCERTO_EMBED_PROVIDER: 'none' },
    });
    assert.equal(calls, 0);
    assert.equal(off.modeUsed, 'lexical');
    assert.match(off.modeDegraded, /provider=none/);
    assert.ok(off.hits.some((h) => h.id === item.id));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('向量 sidecar：无正文/无密钥、增量复用、纯命中不重写、坏行与换模型自愈、写失败不阻断', async () => {
  const root = tmpWs();
  const main = mainOf(root);
  try {
    const a = await addVerified(root, { rule: 'CI 流水线红灯排查流程', kind: 'problem', repos: ['repo-a'] });
    const b = await addVerified(root, { rule: '数据库迁移前先备份 schema', kind: 'fact', repos: ['repo-a'] });
    const table = [
      ['查询甲', [1, 0, 0, 0]],
      ['查询乙', [0, 1, 0, 0]],
      ['CI 流水线', [1, 0.05, 0, 0]],
      ['数据库迁移', [0, 1, 0, 0]],
    ];
    const { embedder, counter } = makeFakeEmbedder(table);
    const SECRET = ['sk', 'cache', 'secret'].join('-');
    const call = (extra = {}) => retrieveKnowledge(root, {
      query: '查询甲', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
      embedder, embedConfig: EMBED_CONFIG,
      embedEnv: { CONCERTO_EMBED_PROVIDER: 'ollama', CONCERTO_EMBED_API_KEY: SECRET },
      ...extra,
    });
    const first = await call();
    assert.equal(first.modeUsed, 'semantic');
    const sidecar = knowledgeVectorsPathOf(main);
    assert.equal(existsSync(sidecar), true);
    const raw1 = readFileSync(sidecar, 'utf8');
    const records1 = raw1.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.ok(records1.length >= 2);
    const allowed = new Set(['v', 'key', 'contentHash', 'provider', 'model', 'dim', 'vec']);
    for (const rec of records1) {
      for (const k of Object.keys(rec)) assert.equal(allowed.has(k), true, `sidecar 记录字段仅允许白名单：${k}`);
    }
    assert.equal(raw1.includes('CI 流水线红灯排查流程'), false, 'sidecar 不含正文');
    assert.equal(raw1.includes(SECRET), false, 'sidecar 不含 API key');

    // 纯命中读路径：不重写文件、不重新嵌入候选
    const mtime1 = statSync(sidecar).mtimeMs;
    const batchBefore = counter.batch;
    await new Promise((r) => setTimeout(r, 30));
    const second = await call();
    assert.equal(second.modeUsed, 'semantic');
    assert.equal(counter.batch, batchBefore, '纯命中不调用 embedBatch');
    assert.equal(statSync(sidecar).mtimeMs, mtime1, '纯命中不重写 sidecar');
    assert.equal(readFileSync(sidecar, 'utf8'), raw1);

    // 增量复用：新增候选只嵌入新增那一条
    await addVerified(root, { rule: '权限 token 不要写日志', kind: 'fact', repos: ['repo-a'] });
    await call();
    assert.equal(counter.batch, batchBefore + 1);
    assert.equal(counter.batchSizes[counter.batchSizes.length - 1], 1, '只为新增候选嵌入一次');
    const records2 = readFileSync(sidecar, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(records2.length, records1.length + 1);

    // 坏行自愈重建
    appendFileSync(sidecar, '{not-json\n');
    await call();
    const healedLines = readFileSync(sidecar, 'utf8').trim().split(/\r?\n/);
    for (const line of healedLines) assert.doesNotThrow(() => JSON.parse(line), '坏行应被重建清掉');

    // 换模型自愈：旧模型记录不再复用，整文件重写为新模型
    await call({ embedConfig: { ...EMBED_CONFIG, model: 'm2' } });
    const recM2 = readFileSync(sidecar, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.ok(recM2.length >= 2);
    assert.ok(recM2.every((r) => r.model === 'm2'), '换模型后旧记录不再保留');

    // 读取/写盘失败：sidecar 路径被目录占住 → 仍用内存向量完成语义检索并给 warning，不覆盖盘上路径
    const root2 = tmpWs();
    try {
      const c = await addVerified(root2, { rule: 'CI 流水线红灯排查流程', kind: 'problem', repos: ['repo-a'] });
      mkdirSync(knowledgeVectorsPathOf(mainOf(root2)), { recursive: true });
      const { embedder: emb2 } = makeFakeEmbedder(table);
      const r2 = await retrieveKnowledge(root2, {
        query: '查询甲', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
        embedder: emb2, embedConfig: EMBED_CONFIG, embedEnv: {},
      });
      assert.equal(r2.modeUsed, 'semantic');
      assert.ok(r2.hits.some((h) => h.id === c.id));
      assert.ok(r2.warnings.some((w) => w.code === 'semantic-vector' && /读取失败/.test(w.msg)));
    } finally { rmSync(root2, { recursive: true, force: true }); }

    // 工具层：mode 透传到 retrieveKnowledge（provider=none 时首行给 requested/used/degraded）
    const tool = buildMemoryTool({ workDir: () => root, isWsAuthorized: () => true });
    const prev = process.env.CONCERTO_EMBED_PROVIDER;
    process.env.CONCERTO_EMBED_PROVIDER = 'none';
    try {
      const out = await tool.execute({ action: 'knowledge', q: '查询甲', mode: 'semantic', repos: ['repo-a'], includeMemory: false }, {});
      const firstLine = String(out.report).split('\n')[0];
      assert.match(firstLine, /mode requested=semantic used=lexical/);
      assert.match(firstLine, /degraded:.*provider=none/);
    } finally {
      if (prev === undefined) delete process.env.CONCERTO_EMBED_PROVIDER;
      else process.env.CONCERTO_EMBED_PROVIDER = prev;
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('回归：向量缓存换内容后嵌入失败不沿用旧向量；prune 清旧 key 不误删命中缓存；readError 不覆盖旧缓存', async () => {
  const main = mkdtempSync(join(tmpdir(), 'kb-vec-'));
  try {
    mkdirSync(join(main, '.Concerto', 'memory'), { recursive: true });
    const config = { provider: 'ollama', model: 'm1', dim: 2 };
    const first = await syncKnowledgeVectors(main, [{ key: 'k1', text: 'old text' }], {
      config, embedBatchFn: async () => [[1, 0]],
    });
    assert.deepEqual(first.vectors.get('k1'), [1, 0]);

    // 同 key 内容已改写、这次返回 null：旧向量必须被摘掉，不能给新文本打分
    const second = await syncKnowledgeVectors(main, [{ key: 'k1', text: 'new text' }], {
      config, embedBatchFn: async () => [null],
    });
    assert.equal(second.failed, 1);
    assert.equal(second.vectors.has('k1'), false);
    assert.equal(second.records.some((r) => r.key === 'k1'), false);

    const third = await syncKnowledgeVectors(main, [{ key: 'k1', text: 'new text' }], {
      config, embedBatchFn: async () => { throw new Error('boom'); },
    });
    assert.equal(third.failed, 1);
    assert.equal(third.vectors.has('k1'), false);

    // 跨查询复用：候选集外的稳定键保留（不因本次查询没带上就删掉）；仍在集内的命中缓存不被重嵌
    let batchCalls = 0;
    const fourth = await syncKnowledgeVectors(main, [
      { key: 'k1', text: 'old text' }, { key: 'kold', text: 'old other text' },
    ], {
      config, embedBatchFn: async (texts) => { batchCalls += 1; return texts.map(() => [1, 0]); },
    });
    assert.equal(fourth.records.length, 2);
    const fifth = await syncKnowledgeVectors(main, [{ key: 'k1', text: 'old text' }], {
      config, embedBatchFn: async () => { batchCalls += 1; return [[0, 1]]; },
    });
    assert.equal(batchCalls, 1, '仍在候选集内的缓存命中不重嵌');
    assert.deepEqual(fifth.vectors.get('k1'), [1, 0]);
    assert.equal(fifth.records.some((r) => r.key === 'kold'), true, '候选集外的稳定键保留');

    // 内容哈希派生的规则/判据旧键才裁掉（内容改写后旧 hash 键不会再被查询到）
    const sixth = await syncKnowledgeVectors(main, [
      { key: 'repo-canonical:rule:oldhash', text: 'rule text' },
    ], {
      config, embedBatchFn: async () => [[1, 0]],
      prunePrefixes: ['repo-canonical:rule:'],
    });
    assert.ok(sixth.records.some((r) => r.key === 'repo-canonical:rule:oldhash'));
    const seventh = await syncKnowledgeVectors(main, [
      { key: 'repo-canonical:rule:newhash', text: 'rule text v2' },
    ], {
      config, embedBatchFn: async () => [[0, 1]],
      prunePrefixes: ['repo-canonical:rule:'],
    });
    assert.equal(seventh.records.some((r) => r.key === 'repo-canonical:rule:oldhash'), false, '失效的内容 hash 旧键被裁');
    assert.ok(seventh.records.some((r) => r.key === 'repo-canonical:rule:newhash'));
    assert.ok(seventh.records.some((r) => r.key === 'kold'), '稳定键不受裁剪影响');

    // readError：sidecar 路径被目录占住（非 ENOENT 读错误）→ 用内存向量、不写盘、不覆盖
    const main2 = mkdtempSync(join(tmpdir(), 'kb-vec-err-'));
    try {
      mkdirSync(knowledgeVectorsPathOf(main2), { recursive: true });
      const r = await syncKnowledgeVectors(main2, [{ key: 'kx', text: 'err text' }], {
        config, embedBatchFn: async () => [[1, 0]],
      });
      assert.equal(r.written, false);
      assert.equal(r.changed, false);
      assert.deepEqual(r.vectors.get('kx'), [1, 0]);
      assert.ok(r.warnings.some((w) => /读取失败/.test(w)));
    } finally { rmSync(main2, { recursive: true, force: true }); }
  } finally { rmSync(main, { recursive: true, force: true }); }
});

test('回归：语义路径历史单仍守 3 条预算、负结果短路如实报 modeUsed', async () => {
  const root = tmpWs();
  const main = mainOf(root);
  try {
    const issuesDir = join(main, '.Concerto', 'issues');
    mkdirSync(issuesDir, { recursive: true });
    for (let i = 1; i <= 8; i += 1) {
      writeFileSync(join(issuesDir, `${i}.json`), JSON.stringify({
        id: String(i), title: `历史单 ${i}`, report: `缓存损坏处理记录 ${i}`,
      }));
    }
    const { embedder, counter } = makeFakeEmbedder([['缓存损坏', [1, 0, 0, 0]]]);
    const r = await retrieveKnowledge(root, {
      query: '缓存损坏', mode: 'semantic', repos: ['repo-a'],
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    const issueHits = r.hits.filter((h) => h.kind === 'issue');
    assert.equal(issueHits.length, 3, '历史单预算 3 条在语义路径同样生效');
    assert.equal(counter.batchSizes[counter.batchSizes.length - 1], 8, '语义路径全量收集历史单候选后按分数取 3 条');
    const lex = await retrieveKnowledge(root, { query: '缓存损坏', mode: 'lexical', repos: ['repo-a'] });
    assert.equal(lex.hits.filter((h) => h.kind === 'issue').length, 3, '词法路径同为 3 条');

    await addNegativeKnowledge(root, { query: '负例模式查询', scope: { repos: ['repo-a'] }, evidence: 'x', ttlMs: 60000 });
    const neg = await retrieveKnowledge(root, {
      query: '负例模式查询', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(neg.excluded, true);
    assert.equal(neg.modeRequested, 'semantic');
    assert.equal(neg.modeUsed, 'lexical');
    assert.equal(neg.modeDegraded, '负结果缓存命中，未生成语义向量');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('回归：语义模式可召回无词面重叠的历史单，仍守 3 条预算', async () => {
  const root = tmpWs();
  const main = mainOf(root);
  try {
    const issuesDir = join(main, '.Concerto', 'issues');
    mkdirSync(issuesDir, { recursive: true });
    for (let i = 1; i <= 6; i += 1) {
      writeFileSync(join(issuesDir, `${i}.json`), JSON.stringify({
        id: String(i), title: `历史单 ${i}`, report: `zz yy 记录 ${i}`,
      }));
    }
    const { embedder } = makeFakeEmbedder([
      ['aa bb 查询', [1, 0, 0, 0]],
      ['zz yy', [1, 0, 0, 0]],
    ]);
    const r = await retrieveKnowledge(root, {
      query: 'aa bb 查询', mode: 'semantic', repos: ['repo-a'],
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    const issueHits = r.hits.filter((h) => h.kind === 'issue');
    assert.equal(issueHits.length, 3, '语义命中无词面重叠的历史单，且最多 3 条');
    const lex = await retrieveKnowledge(root, {
      query: 'aa bb 查询', mode: 'lexical', repos: ['repo-a'],
    });
    assert.equal(lex.hits.filter((h) => h.kind === 'issue').length, 0, '词法路径不受影响');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('回归：semantic 也纳入确定性过滤命中；交替 repos 查询不重嵌/不重写 sidecar', async () => {
  const root = tmpWs();
  const main = mainOf(root);
  try {
    const det = await addVerified(root, {
      rule: 'zz yy 无词面重叠条目', kind: 'fact', repos: ['repo-a'], fingerprint: 'FP-Z',
    });
    const other = await addVerified(root, {
      rule: 'qq ww 另一仓库条目', kind: 'fact', repos: ['repo-b'],
    });
    const table = [
      ['aa bb 无关查询', [1, 0, 0, 0]],
      ['zz yy', [0, 1, 0, 0]],
      ['qq ww', [0, 0, 1, 0]],
    ];
    const { embedder, counter } = makeFakeEmbedder(table);
    const r = await retrieveKnowledge(root, {
      query: 'aa bb 无关查询', fingerprint: 'FP-Z', mode: 'semantic', repos: ['repo-a'],
      includeMemory: false, embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(r.modeUsed, 'semantic');
    assert.ok(r.hits.some((h) => h.id === det.id), 'semantic 下确定性过滤命中独立于语义分数');
    assert.equal(r.hits.some((h) => h.id === other.id), false, 'fingerprint 过滤仍排除其它条目');

    // 交替 repos 查询：两轮之后缓存里两条都已存在，后两轮纯命中不重嵌、不重写
    const callWith = (repos) => retrieveKnowledge(root, {
      query: 'aa bb 无关查询', mode: 'semantic', repos, includeMemory: false,
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    await callWith(['repo-b']);
    const batchAfterWarm = counter.batch;
    const sidecar = knowledgeVectorsPathOf(main);
    const mtime = statSync(sidecar).mtimeMs;
    await new Promise((res) => setTimeout(res, 30));
    await callWith(['repo-a']);
    await callWith(['repo-b']);
    await callWith(['repo-a']);
    assert.equal(counter.batch, batchAfterWarm, '交替 repos 不再为已有向量重嵌');
    assert.equal(statSync(sidecar).mtimeMs, mtime, '交替 repos 不重写 sidecar');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('回归：部分候选嵌入失败仍有向量时保持 semantic 且给警告，不降级', async () => {
  const root = tmpWs();
  try {
    const a = await addVerified(root, { rule: '缓存损坏清理一', kind: 'problem', repos: ['repo-a'] });
    await addVerified(root, { rule: '缓存损坏清理二', kind: 'problem', repos: ['repo-a'] });
    const embedder = {
      embed: async () => [1, 0],
      embedBatch: async (texts) => texts.map((_, i) => (i === 0 ? [1, 0] : null)),
    };
    const r = await retrieveKnowledge(root, {
      query: '缓存损坏', mode: 'semantic', repos: ['repo-a'], includeMemory: false,
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(r.modeUsed, 'semantic');
    assert.ok(r.hits.some((h) => h.id === a.id));
    assert.ok(r.warnings.some((w) => w.code === 'semantic-vector' && /部分候选嵌入失败/.test(w.msg)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function seedBlocks(main, events) {
  const log = join(main, '.dsh', 'sessions', 's-1', 'session.v4.jsonl');
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  writeProjection(main, events, { logPath: log });
}

test('回归 #342：记忆块复用查询向量只嵌入一次，块语义命中不被 preview 二次打分丢弃', async () => {
  const root = tmpWs();
  try {
    seedBlocks(mainOf(root), [{
      seq: 1, ts: '2026-12-15T10:00:01.000Z', type: 'user/message', issue: '1', sid: 's-1', terms: ['alpha'],
      data: { message: { content: [{ type: 'text', text: '量子纠缠校准步骤的正文记录' }] } },
    }]);
    await addVerified(root, { rule: '无关私有条目：构建缓存', kind: 'fact', repos: ['repo-a'] });
    const { embedder, counter } = makeFakeEmbedder([
      ['发布流程挂了', [1, 0, 0, 0]],
      ['量子纠缠校准', [0.99, 0.05, 0, 0]],
    ]);
    const r = await retrieveKnowledge(root, {
      query: '发布流程挂了', mode: 'semantic', repos: ['repo-a'],
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(counter.embed, 1, '知识层与记忆块层共享同一个 query 向量（修复前嵌两次）');
    assert.equal(r.modeUsed, 'semantic');
    const block = r.hits.find((h) => h.layer === 'private-memory' && h.kind === 'block' && h.id === 'block:1');
    assert.ok(block, '块层按块正文语义命中后直接并入，不被 ≤200 字 preview 的二次余弦/阈值过滤丢掉');
    assert.equal(block.score, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('回归 #342：块层降级与 warnings 透传到知识层，降级回填仍保留预选块', async () => {
  const root = tmpWs();
  try {
    seedBlocks(mainOf(root), [{
      seq: 1, ts: '2026-12-15T10:00:01.000Z', type: 'user/message', issue: '1', sid: 's-1', terms: ['alpha'],
      data: { message: { content: [{ type: 'text', text: '表结构升级阻塞合并' }] } },
    }]);
    await addVerified(root, { rule: '缓存损坏清理重装', kind: 'problem', repos: ['repo-a'] });
    const embedder = {
      embed: async (text) => (String(text).includes('alpha') ? [1, 0, 0, 0] : [0, 0, 0, 1]),
      embedBatch: async () => { throw new Error('批量嵌入通道挂了'); },
    };
    const r = await retrieveKnowledge(root, {
      query: 'alpha', mode: 'semantic', repos: ['repo-a'],
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(r.modeUsed, 'lexical');
    assert.ok(r.warnings.some((w) => w.code === 'memory-block-degraded'), '块层降级必须显式告警，不吞');
    assert.ok(r.warnings.some((w) => w.code === 'memory-block-warning'), '块层 warnings 透传给知识层');
    const block = r.hits.find((h) => h.id === 'block:1');
    assert.ok(block, '知识层降级回填时预选块按原样保留');
    assert.equal(block.score, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('回归 #342：sidecar 有跨查询保留 key 但本次候选 0 可用向量且嵌入失败时降级 lexical 并回填词法命中', async () => {
  const root = tmpWs();
  try {
    await addVerified(root, { rule: '缓存损坏清理重装', kind: 'problem', repos: ['repo-a'] });
    await addVerified(root, { rule: 'zz yy 另一仓库条目', kind: 'fact', repos: ['repo-b'] });
    // 先用 repo-b 把 key 写进 sidecar（跨查询保留）
    const { embedder } = makeFakeEmbedder([
      ['缓存损坏', [1, 0, 0, 0]],
      ['zz yy', [0, 1, 0, 0]],
    ]);
    const warm = await retrieveKnowledge(root, {
      query: 'zz yy', mode: 'semantic', repos: ['repo-b'],
      includeMemory: false, embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(warm.modeUsed, 'semantic');

    // 再查 repo-a：query 向量成功、候选批量嵌入失败 → 本次候选 0 可用向量，必须降级 lexical 并返回词法命中
    const failing = {
      embed: async () => [1, 0, 0, 0],
      embedBatch: async () => { throw new Error('批量嵌入挂了'); },
    };
    const r = await retrieveKnowledge(root, {
      query: '缓存损坏', mode: 'semantic', repos: ['repo-a'],
      includeMemory: false, embedder: failing, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(r.modeUsed, 'lexical');
    assert.ok(r.modeDegraded, '降级原因必须写明');
    assert.ok(r.hits.some((h) => h.layer === 'private' && String(h.title).includes('缓存损坏')),
      '降级后按 lexical 口径返回命中，不是 hits=[]（sidecar 里 repo-b 的旧 key 不算本次覆盖）');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('回归 #342：query 非空但无词面 term 时 semantic 仍收集记忆块/历史单，lexical 条件不变', async () => {
  const root = tmpWs();
  const main = mainOf(root);
  try {
    seedBlocks(main, [{
      seq: 1, ts: '2026-12-15T10:00:01.000Z', type: 'user/message', issue: '1', sid: 's-1', terms: ['alpha'],
      data: { message: { content: [{ type: 'text', text: '量子纠缠校准步骤的正文记录' }] } },
    }]);
    const issuesDir = join(main, '.Concerto', 'issues');
    mkdirSync(issuesDir, { recursive: true });
    writeFileSync(join(issuesDir, '1.json'), JSON.stringify({ id: '1', title: '历史单 1', report: '缓存损坏处理记录' }));
    const { embedder } = makeFakeEmbedder([
      [',,,', [1, 0, 0, 0]],
      ['量子纠缠', [1, 0, 0, 0]],
      ['缓存损坏', [1, 0, 0, 0]],
    ]);
    const r = await retrieveKnowledge(root, {
      query: ',,,', mode: 'semantic', repos: ['repo-a'],
      embedder, embedConfig: EMBED_CONFIG, embedEnv: {},
    });
    assert.equal(r.modeUsed, 'semantic');
    assert.ok(r.hits.some((h) => h.id === 'block:1'), '空 queryTerms 时语义模式仍收集记忆块');
    assert.ok(r.hits.some((h) => h.kind === 'issue' && h.id === 'issue:1'), '空 queryTerms 时语义模式仍收集历史单');
    const lex = await retrieveKnowledge(root, { query: ',,,', repos: ['repo-a'] });
    assert.equal(lex.hits.some((h) => h.id === 'block:1' || h.kind === 'issue'), false, 'lexical 条件不变');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
