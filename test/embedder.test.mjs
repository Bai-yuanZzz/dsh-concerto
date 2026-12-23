/**
 * #341 embedding 适配层：ollama / openai-compatible / none、鉴权头、超时/重试/熔断、错误脱敏、URL 校验。
 * 只跑本地 mock HTTP，不联网、不依赖本机 ollama。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  embed, embedBatch, cosine, resolveEmbedderConfig, resetEmbedderCircuit, redactSecret,
  DEFAULT_MODEL, DEFAULT_ENDPOINT,
} from '../lib/embedder.js';

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => resolve(raw));
  });
}

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/v1/embeddings`;
  try {
    return await fn(url, server);
  } finally {
    resetEmbedderCircuit();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('① ollama 默认形状：POST {model,prompt} → {embedding}', async () => {
  let seen = null;
  await withServer(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    seen = { url: req.url, body, contentType: req.headers['content-type'] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ embedding: [0.1, 0.2, 0.3] }));
  }, async (url) => {
    // 显式 endpoint：按自身 provider|endpoint|model 分键记账（#341）
    const vec = await embed('hello', { provider: 'ollama', endpoint: url, model: 'm1', env: {} });
    assert.deepEqual(vec, [0.1, 0.2, 0.3]);
    assert.equal(seen.url, '/v1/embeddings');
    assert.deepEqual(seen.body, { model: 'm1', prompt: 'hello' });
    assert.match(String(seen.contentType), /application\/json/);
  });
});

test('② openai-compatible：完整 endpoint + Bearer key + {model,input} + data[0].embedding', async () => {
  const SECRET = ['sk', 'test', 'openai', '9f3a'].join('-');
  let seen = null;
  await withServer(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    seen = { auth: req.headers.authorization, body };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ embedding: [0.5, 0.5] }] }));
  }, async (url) => {
    const env = {
      CONCERTO_EMBED_PROVIDER: 'openai-compatible',
      CONCERTO_EMBED_ENDPOINT: url,
      CONCERTO_EMBED_MODEL: 'ext-model',
      CONCERTO_EMBED_API_KEY: SECRET,
    };
    const vec = await embed('hello', { env });
    assert.deepEqual(vec, [0.5, 0.5]);
    assert.equal(seen.auth, `Bearer ${SECRET}`);
    assert.deepEqual(seen.body, { model: 'ext-model', input: 'hello' });
    // 密钥只在环境变量：opts.apiKey 不生效
    const cfg = resolveEmbedderConfig({ provider: 'ollama', apiKey: 'opts-key' }, {});
    assert.equal(cfg.apiKey, '');
  });
});

test('③ 密钥脱敏：错误文本/可序列化错误都不含 API key', async () => {
  const SECRET = ['sk', 'test', 'secret', 'should', 'not', 'leak'].join('-');
  await withServer(async (_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `bad key ${SECRET}` }));
  }, async (url) => {
    resetEmbedderCircuit();
    const env = {
      CONCERTO_EMBED_PROVIDER: 'openai-compatible',
      CONCERTO_EMBED_ENDPOINT: url,
      CONCERTO_EMBED_API_KEY: SECRET,
    };
    await assert.rejects(() => embed('hello', { env }), (err) => {
      assert.equal(String(err.message).includes(SECRET), false, '错误文本不得含 key');
      assert.equal(JSON.stringify(err).includes(SECRET), false, '错误对象不得含 key');
      return err.code === 'EMBEDDER_FAILED';
    });
    assert.equal(redactSecret(`prefix ${SECRET} suffix`, SECRET), 'prefix [redacted] suffix');
  });
});

test('④ provider=none 关闭：embed 抛 EMBEDDER_DISABLED，embedBatch 返回 null 占位', async () => {
  const env = { CONCERTO_EMBED_PROVIDER: 'none' };
  await assert.rejects(() => embed('hi', { env }), (err) => err.code === 'EMBEDDER_DISABLED');
  assert.deepEqual(await embedBatch(['a', 'b'], { env }), [null, null]);
});

test('⑤ endpoint 仅接受 http/https，且拒绝内联凭据；缺 endpoint 显式报配置错', () => {
  const SECRET = 'topsecret-pw';
  assert.throws(
    () => resolveEmbedderConfig({ provider: 'openai-compatible', endpoint: `http://user:${SECRET}@[bad` }, {}),
    (err) => {
      assert.equal(err.code, 'EMBEDDER_ENDPOINT_INVALID');
      assert.equal(String(err.message).includes(SECRET), false, 'URL 解析失败的错误不得回显内联凭据');
      assert.equal(String(err.message).includes('user:'), false, 'URL 解析失败的错误不得回显原始 endpoint');
      return true;
    },
  );
  assert.throws(
    () => resolveEmbedderConfig({ provider: 'openai-compatible', endpoint: 'ftp://127.0.0.1/v1' }, {}),
    (err) => err.code === 'EMBEDDER_ENDPOINT_INVALID',
  );
  assert.throws(
    () => resolveEmbedderConfig({ provider: 'openai-compatible', endpoint: 'http://user:pass@127.0.0.1/v1' }, {}),
    (err) => err.code === 'EMBEDDER_ENDPOINT_INVALID',
  );
  assert.throws(
    () => resolveEmbedderConfig({ provider: 'openai-compatible' }, {}),
    (err) => err.code === 'EMBEDDER_CONFIG',
  );
  assert.throws(
    () => resolveEmbedderConfig({ provider: 'mystery' }, {}),
    (err) => err.code === 'EMBEDDER_CONFIG',
  );
  // 默认值与旧导出一致
  const cfg = resolveEmbedderConfig({}, {});
  assert.equal(cfg.provider, 'ollama');
  assert.equal(cfg.model, DEFAULT_MODEL);
  assert.equal(cfg.endpoint, DEFAULT_ENDPOINT);
});

test('⑥ 超时：慢响应按 timeoutMs 中止，错误带超时且不含 key', async () => {
  const SECRET = ['sk', 'timeout', 'secret'].join('-');
  const sockets = new Set();
  await withServer(async (_req, res) => {
    setTimeout(() => {
      try {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
      } catch { /* 客户端已中止 */ }
    }, 300);
  }, async (url, server) => {
    server.on('connection', (s) => sockets.add(s));
    resetEmbedderCircuit();
    const env = {
      CONCERTO_EMBED_PROVIDER: 'openai-compatible',
      CONCERTO_EMBED_ENDPOINT: url,
      CONCERTO_EMBED_API_KEY: SECRET,
      CONCERTO_EMBED_TIMEOUT_MS: '40',
    };
    await assert.rejects(() => embed('slow', { env }), (err) => {
      assert.match(err.message, /超时/);
      assert.equal(String(err.message).includes(SECRET), false);
      return true;
    });
    for (const s of sockets) s.destroy();
  });
});

test('⑦ 重试与熔断：embedBatch 首次失败重试一次成功；持续失败后熔断短路', async () => {
  let count = 0;
  await withServer(async (req, res) => {
    count += 1;
    await readBody(req);
    if (count === 1) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ embedding: [1, 2, 3] }));
  }, async (url) => {
    resetEmbedderCircuit();
    const env = { CONCERTO_EMBED_PROVIDER: 'ollama', CONCERTO_EMBED_ENDPOINT: url };
    const out = await embedBatch(['one'], { env });
    assert.deepEqual(out, [[1, 2, 3]]);
    assert.equal(count, 2, 'embedBatch 失败后重试一次');
  });

  let hits = 0;
  await withServer(async (req, res) => {
    hits += 1;
    await readBody(req);
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end('{}');
  }, async (url) => {
    resetEmbedderCircuit();
    const env = { CONCERTO_EMBED_PROVIDER: 'ollama', CONCERTO_EMBED_ENDPOINT: url };
    await assert.rejects(() => embed('x', { env }), (err) => err.code === 'EMBEDDER_FAILED');
    await assert.rejects(() => embed('y', { env }), (err) => err.code === 'EMBEDDER_DOWN');
    assert.equal(hits, 2, '单条 embed 失败默认重试一次；熔断后不再打服务端');
  });
});

test('⑧ cosine 兼容：等长/非等长/全零/非法输入安全退避', () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([1, 0], [1, 0, 0]), 0);
  assert.equal(cosine([0, 0], [1, 0]), 0);
  assert.equal(cosine(null, [1]), 0);
});

test('⑨ 显式 endpoint 失败只熔断自己的 key，不阻塞默认配置（#341）', async () => {
  let goodHits = 0;
  await withServer(async (req, res) => {
    await readBody(req);
    if (req.url === '/v1/bad') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    goodHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ embedding: [0.4, 0.6] }));
  }, async (goodUrl) => {
    resetEmbedderCircuit();
    const badUrl = goodUrl.replace('/v1/embeddings', '/v1/bad');
    await assert.rejects(
      () => embed('x', { provider: 'ollama', endpoint: badUrl, env: {}, retries: 0 }),
      (err) => err.code === 'EMBEDDER_FAILED',
    );
    const env = { CONCERTO_EMBED_PROVIDER: 'ollama', CONCERTO_EMBED_ENDPOINT: goodUrl };
    assert.deepEqual(await embed('y', { env }), [0.4, 0.6], '默认端点不应被显式 endpoint 的失败熔断');
    assert.equal(goodHits, 1);
    await assert.rejects(
      () => embed('z', { provider: 'ollama', endpoint: badUrl, env: {}, retries: 0 }),
      (err) => err.code === 'EMBEDDER_DOWN',
      '坏 endpoint 自己的 key 仍应处于熔断',
    );
  });
});
