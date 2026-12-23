/**
 * embedder — 文本向量适配层（本机 ollama 默认 / openai-compatible 外部端点 / none 关闭）
 *
 * 兼容旧导出：embed(text, opts) / embedBatch(texts, opts) / cosine(a, b)。
 * 配置来源：参数 opts > 环境变量 > 默认值（ollama + bge-m3 + http://127.0.0.1:11434/api/embeddings）。
 *   CONCERTO_EMBED_PROVIDER      ollama | openai-compatible | none（默认 ollama）
 *   CONCERTO_EMBED_ENDPOINT      完整 endpoint URL（仅 http/https）
 *   CONCERTO_EMBED_MODEL         模型名（默认 bge-m3）
 *   CONCERTO_EMBED_API_KEY       API key —— 只从环境变量读取，绝不写入错误/日志/缓存
 *   CONCERTO_EMBED_TIMEOUT_MS    单次请求超时（默认 15000）
 *   CONCERTO_EMBED_DIM           期望向量维度（可选；查询侧会再用查询向量长度覆盖）
 *
 * 容错纪律：embed 单条默认失败重试一次再抛；embedBatch 逐条调用并捕获，最终仍失败返回 null 占位，
 *   不抛——向量化是增强项，一条挂了不能让整批入库跟着崩。
 *
 * 纯 ESM、Node 原生 fetch，无第三方依赖。
 */

export const DEFAULT_PROVIDER = 'ollama';
export const DEFAULT_MODEL = 'bge-m3';
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:11434/api/embeddings';
export const DEFAULT_TIMEOUT = 15000;
export const PROVIDERS = Object.freeze(['ollama', 'openai-compatible', 'none']);

// 熔断：按 provider|endpoint|model 分别记账，免得一个坏端点拖住别的配置。
// ponytail: 全局进程内 Map（无持久化），重启清零；带显式 opts.endpoint 的旧调用不参与熔断（保持兼容）。
const circuit = new Map();
const CIRCUIT_COOLDOWN_MS = 60_000;

function circuitKey(config) {
  return `${config.provider}|${config.endpoint}|${config.model}`;
}

/** 测试用：清空熔断状态。 */
export function resetEmbedderCircuit() {
  circuit.clear();
  downUntilLegacy = 0;
  lastEndpointFailureLegacy = '';
}

// 兼容旧模块级变量语义（仅在 opts.endpoint 未给时的默认 ollama 路径上使用）
let downUntilLegacy = 0;
let lastEndpointFailureLegacy = '';

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** 把消息里可能出现的密钥抹掉（防御性：任何错误文本输出前都过一遍）。 */
export function redactSecret(text, secret) {
  let s = text === undefined || text === null ? '' : String(text);
  if (secret && typeof secret === 'string' && secret.length) s = s.split(secret).join('[redacted]');
  return s;
}

function sanitizeError(err, secret) {
  const msg = redactSecret(err instanceof Error ? err.message : String(err), secret);
  const out = new Error(msg);
  if (err && typeof err === 'object' && err.code) out.code = err.code;
  return out;
}

function validateEndpoint(endpoint) {
  let u;
  try {
    u = new URL(String(endpoint));
  } catch {
    throw fail('EMBEDDER_ENDPOINT_INVALID', `embed endpoint 不是合法 URL：${String(endpoint)}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw fail('EMBEDDER_ENDPOINT_INVALID', `embed endpoint 只接受 http/https，收到 ${u.protocol}`);
  }
  if (u.username || u.password) {
    throw fail('EMBEDDER_ENDPOINT_INVALID', 'embed endpoint 不允许携带内联账号密码（凭据只走环境变量）');
  }
  return u.toString();
}

/**
 * 归一化配置。参数覆盖环境变量，环境变量覆盖默认值。
 * API key 只从环境变量读取（opts.apiKey 被忽略）；opts.env 可注入环境对象（测试用）。
 */
export function resolveEmbedderConfig(opts = {}, env = undefined) {
  const e = env === undefined ? process.env : env;
  const o = opts && typeof opts === 'object' ? opts : {};
  const envStr = (key) => {
    const v = e ? e[key] : undefined;
    return v === undefined || v === null ? '' : String(v).trim();
  };
  const providerRaw = String(o.provider ?? envStr('CONCERTO_EMBED_PROVIDER') ?? DEFAULT_PROVIDER).trim().toLowerCase() || DEFAULT_PROVIDER;
  let provider = providerRaw;
  if (provider === 'openai_compatible' || provider === 'openai') provider = 'openai-compatible';
  if (!PROVIDERS.includes(provider)) {
    throw fail('EMBEDDER_CONFIG', `未知 embedding provider：${providerRaw}（可选 ollama|openai-compatible|none）`);
  }
  const endpointRaw = String(o.endpoint ?? envStr('CONCERTO_EMBED_ENDPOINT') ?? '').trim()
    || (provider === 'ollama' ? DEFAULT_ENDPOINT : '');
  const model = String(o.model ?? envStr('CONCERTO_EMBED_MODEL') ?? '').trim() || DEFAULT_MODEL;
  const timeoutNum = o.timeoutMs !== undefined && o.timeoutMs !== null && o.timeoutMs !== ''
    ? Number(o.timeoutMs)
    : (envStr('CONCERTO_EMBED_TIMEOUT_MS') ? Number(envStr('CONCERTO_EMBED_TIMEOUT_MS')) : DEFAULT_TIMEOUT);
  const timeoutMs = Number.isFinite(timeoutNum) && timeoutNum > 0 ? timeoutNum : DEFAULT_TIMEOUT;
  const apiKey = envStr('CONCERTO_EMBED_API_KEY');
  const dimRaw = o.dim ?? envStr('CONCERTO_EMBED_DIM');
  const dimNum = dimRaw === undefined || dimRaw === null || dimRaw === '' ? NaN : Number(dimRaw);
  const dim = Number.isInteger(dimNum) && dimNum > 0 ? dimNum : null;
  const config = {
    provider,
    enabled: provider !== 'none',
    endpoint: endpointRaw,
    model,
    timeoutMs,
    apiKey,
    dim,
  };
  if (provider !== 'none') {
    if (!endpointRaw) throw fail('EMBEDDER_CONFIG', `provider=${provider} 需要 endpoint（CONCERTO_EMBED_ENDPOINT 或 opts.endpoint）`);
    config.endpoint = validateEndpoint(endpointRaw);
  }
  return config;
}

function currentCircuit(config, opts) {
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'endpoint')) return null;
  return circuit.get(circuitKey(config)) ?? null;
}

function tripCircuit(config, opts, message) {
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'endpoint')) {
    downUntilLegacy = Date.now() + CIRCUIT_COOLDOWN_MS;
    lastEndpointFailureLegacy = message;
    return;
  }
  circuit.set(circuitKey(config), { downUntil: Date.now() + CIRCUIT_COOLDOWN_MS, error: message });
}

function clearCircuit(config, opts) {
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'endpoint')) {
    downUntilLegacy = 0;
    lastEndpointFailureLegacy = '';
    return;
  }
  circuit.delete(circuitKey(config));
}

function buildRequest(config, text) {
  if (config.provider === 'ollama') {
    return {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: config.model, prompt: String(text ?? '') }),
      pick: (data) => (data && data.embedding),
    };
  }
  if (config.provider === 'openai-compatible') {
    const headers = { 'content-type': 'application/json' };
    if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
    return {
      headers,
      body: JSON.stringify({ model: config.model, input: String(text ?? '') }),
      pick: (data) => (data && Array.isArray(data.data) && data.data[0] && data.data[0].embedding),
    };
  }
  throw fail('EMBEDDER_DISABLED', `embedding provider=${config.provider} 已关闭`);
}

/**
 * 单条文本 → 向量。
 * @param {string} text
 * @param {{provider?:string, model?:string, endpoint?:string, timeoutMs?:number, env?:object}} [opts]
 * @returns {Promise<number[]>} 失败重试一次后仍失败会抛（embedBatch 捕获为 null 占位）
 */
export async function embed(text, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const env = o.env === undefined ? process.env : o.env;
  const config = resolveEmbedderConfig(o, env);
  if (!config.enabled) throw fail('EMBEDDER_DISABLED', 'embedding provider=none 已关闭');
  const secret = config.apiKey;

  // 兼容旧熔断：显式 opts.endpoint 的旧调用看 legacy 变量；其余按配置 key 记账。
  if (!Object.prototype.hasOwnProperty.call(o, 'endpoint') && Date.now() < downUntilLegacy) {
    const e = fail('EMBEDDER_DOWN', `embedder 熔断中（${lastEndpointFailureLegacy}），${Math.ceil((downUntilLegacy - Date.now()) / 1000)}s 后重试`);
    throw e;
  }
  const c = currentCircuit(config, o);
  if (c && Date.now() < c.downUntil) {
    throw fail('EMBEDDER_DOWN', `embedder 熔断中（${c.error}），${Math.ceil((c.downUntil - Date.now()) / 1000)}s 后重试`);
  }

  const retriesRaw = o.retries === undefined || o.retries === null ? 1 : Number(o.retries);
  const attempts = 1 + Math.max(0, Math.min(5, Number.isFinite(retriesRaw) ? Math.trunc(retriesRaw) : 0));
  let lastMsg = 'embed 失败';
  let lastCode = 'EMBEDDER_FAILED';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), config.timeoutMs);
    try {
      const req = buildRequest(config, text);
      const res = await fetch(config.endpoint, {
        method: 'POST',
        headers: req.headers,
        body: req.body,
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error('embed HTTP ' + res.status);
      const data = await res.json();
      const vec = req.pick(data);
      if (!Array.isArray(vec) || !vec.length) throw new Error('embed 返回无 embedding');
      if (!vec.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new Error('embed 返回向量含非法数值');
      clearCircuit(config, o);
      return vec;
    } catch (error) {
      const clean = sanitizeError(error, secret);
      const msg = ctrl.signal.aborted && !clean.message.includes('超时')
        ? `embed 请求超时（${config.timeoutMs}ms）`
        : clean.message;
      lastMsg = msg;
      lastCode = error?.code && String(error.code).startsWith('EMBEDDER_') ? String(error.code) : 'EMBEDDER_FAILED';
      if (attempt + 1 < attempts) continue;
    } finally {
      clearTimeout(timer);
    }
  }
  tripCircuit(config, o, lastMsg);
  lastEndpointFailureLegacy = lastMsg;
  throw fail(lastCode, lastMsg);
}

/**
 * 余弦相似度。非等长/含 null/全零向量 → 0（安全退避，不抛）。
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number}
 */
export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * 批量向量化（串行，够用且不打爆本机模型）。每条失败重试一次；最终仍失败 → null 占位。
 * @param {string[]} texts
 * @param {object} [opts]
 * @returns {Promise<Array<number[]|null>>}
 */
export async function embedBatch(texts, opts = {}) {
  const list = Array.isArray(texts) ? texts : [];
  const out = [];
  for (const t of list) {
    let vec = null;
    try {
      vec = await embed(t, { ...(opts && typeof opts === 'object' ? opts : {}), retries: 1 });
    } catch {
      vec = null; // 重试后仍失败 → null
    }
    out.push(vec);
  }
  return out;
}
