/**
 * concerto / concerto-hub-http —— hub 的 MCP streamable HTTP 薄层（#348）。
 *
 * 只做四件事：Bearer token → principal、POST /mcp 的 JSON-RPC 分发、
 * 响应头 Mcp-Session-Id、以及非 loopback 绑定的显式开关。业务全在 hub.tools 里。
 * token 只从 Authorization 头来，绝不进响应体或日志。
 */
import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { HUB_TOOL_SPECS } from './concerto-hub.js';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'concerto-hub', version: '0.1.0' };
const JSON_LIMIT_BYTES = 1024 * 1024;

function isLoopbackHost(host) {
  const h = String(host).toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/** 定长摘要后比较：先 sha256 抹平长度，再 timingSafeEqual，不留长度侧信道。 */
function safeEqual(a, b) {
  const da = createHash('sha256').update(String(a), 'utf8').digest();
  const db = createHash('sha256').update(String(b), 'utf8').digest();
  return timingSafeEqual(da, db);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > JSON_LIMIT_BYTES) {
        aborted = true;
        // 不 destroy 连接：把剩余分片读空（丢弃），让 413 响应能正常写回。
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) { reject(new Error('BODY_TOO_LARGE')); return; }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (aborted) { reject(new Error('BODY_TOO_LARGE')); return; }
      reject(error);
    });
  });
}

export function createHubHttp({
  hub,
  clients = {},
  host = '127.0.0.1',
  port = 0,
  allowRemote = false,
} = {}) {
  if (!hub || !hub.tools) throw new TypeError('createHubHttp: hub is required');
  // 无原型字典：token / 工具名都不会命中 constructor 之流。
  const clientMap = Object.assign(Object.create(null), clients ?? {});
  const toolsMap = Object.assign(Object.create(null), hub.tools);
  // 每个实例一个稳定会话 id，惰性生成，所有 POST 响应共用。
  let sessionId = null;
  const getSessionId = () => {
    if (!sessionId) sessionId = randomUUID();
    return sessionId;
  };

  async function callTool(name, args, principal) {
    const fn = typeof name === 'string' ? toolsMap[name] : undefined;
    if (typeof fn !== 'function') {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'TOOL_NOT_FOUND', reason: `未知工具：${name}` }) }], isError: true };
    }
    const out = await fn(args ?? {}, principal);
    return {
      content: [{ type: 'text', text: JSON.stringify(out) }],
      ...(out?.ok === false ? { isError: true } : {}),
    };
  }

  async function handleRpc(message, principal) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return rpcError(message?.id, -32600, '请求不是合法的 JSON-RPC 2.0 消息。');
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;
    switch (method) {
      case 'initialize':
        return rpcResult(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
      case 'notifications/initialized':
        return null;
      case 'ping':
        return isNotification ? null : rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: HUB_TOOL_SPECS });
      case 'tools/call': {
        const out = await callTool(params?.name, params?.arguments, principal);
        return isNotification ? null : rpcResult(id, out);
      }
      default:
        return isNotification ? null : rpcError(id, -32601, `未知 method：${method}`);
    }
  }

  function json(res, status, body, extraHeaders = {}) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...extraHeaders });
    res.end(text);
  }

  const server = createServer(async (req, res) => {
    // 认证先于一切：没命中 token 不解析 body、不调任何工具。
    const auth = req.headers.authorization;
    let principal = null;
    const bearer = typeof auth === 'string' ? auth.match(/^Bearer\s+(.+)$/i) : null;
    if (bearer) {
      const token = bearer[1].trim();
      for (const [known, p] of Object.entries(clientMap)) {
        if (safeEqual(token, known)) { principal = p; break; }
      }
    }
    if (!principal) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }

    const pathname = (req.url ?? '').split('?')[0];
    if (pathname !== '/mcp') {
      json(res, 404, { error: 'not found' });
      return;
    }
    if (req.method === 'GET') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' });
      return;
    }

    let raw;
    try {
      raw = await readBody(req);
    } catch (error) {
      const tooLarge = error?.message === 'BODY_TOO_LARGE';
      // 请求体已超限时连接可能半途被对端关掉；状态码写不回就算了，不拖垮进程。
      if (!res.destroyed && !res.writableEnded) {
        json(res, tooLarge ? 413 : 400, rpcError(null, tooLarge ? -32600 : -32700, tooLarge ? '请求体超过 1MB 上限。' : '请求体读取失败。'));
      }
      return;
    }
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      json(res, 400, rpcError(null, -32700, 'JSON 解析失败：畸形请求体。'));
      return;
    }

    const headers = { 'mcp-session-id': getSessionId() };
    try {
      const reply = await handleRpc(message, principal);
      if (reply === null) {
        res.writeHead(202, { 'content-length': 0, ...headers });
        res.end();
        return;
      }
      json(res, 200, reply, headers);
    } catch {
      json(res, 500, rpcError(message?.id, -32603, '内部错误。'), headers);
    }
  });

  let boundUrl = null;
  function listen() {
    if (!isLoopbackHost(host) && (!allowRemote || Object.keys(clientMap).length === 0)) {
      const err = new Error('REMOTE_NOT_ALLOWED: 非 loopback 绑定需要 allowRemote:true 且 clients 非空');
      err.code = 'REMOTE_NOT_ALLOWED';
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        const portNum = typeof addr === 'object' && addr ? addr.port : port;
        const shownHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
        boundUrl = `http://${shownHost}:${portNum}`;
        resolve(boundUrl);
      });
    });
  }

  function close() {
    return new Promise((resolve) => {
      if (!server.listening) { resolve(); return; }
      server.close(() => resolve());
    });
  }

  return {
    server,
    listen,
    get url() { return boundUrl; },
    close,
  };
}
