/**
 * concerto / concerto-gh-http —— 把 GitHub API 调用改走 `gh api`（#374）。
 *
 * 为什么不用 Node 的全局 `fetch`：本机 `SSL_CERT_FILE` 指向的企业合并 CA 里没有中间证书链，
 * 插件进程内的 fetch 必然 `unable to verify the first certificate`；把中间证书补进进程级信任锚
 * 要重启宿主才生效。`gh` 是 Go 写的、走系统证书库，本机可用（#309 已剥过它的 env）。
 *
 * 形状与 `fetch` 对齐（status / ok / headers.get / json / text），调用方一行都不用改：
 * 只要把默认的 `fetchImpl` 从全局 fetch 换成 `ghApiFetch`。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 取 default）。
 */
import { runCommand } from './runner.js';

const STATUS_LINE = /^HTTP\/[\d.]+\s+(\d{3})/;

/**
 * 解析 `gh api --include` 的输出：`HTTP/2.0 200 OK` + 头块 + 空行 + body。
 * @param {string} text
 * @returns {{status:number, headers:Map<string,string>, body:string}|null} 没有状态行（TLS/网络失败）返回 null
 */
export function parseGhInclude(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n');
  const first = raw.match(STATUS_LINE);
  if (!first) return null;
  const split = raw.indexOf('\n\n');
  const head = split === -1 ? raw : raw.slice(0, split);
  const body = split === -1 ? '' : raw.slice(split + 2);
  const headers = new Map();
  for (const line of head.split('\n').slice(1)) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  return { status: Number(first[1]), headers, body };
}

/** gh 的 argv：method + 头（Authorization 单独转 GH_TOKEN）+ body 走 stdin。 */
export function ghApiArgv(url, init = {}) {
  const method = String(init.method ?? 'GET').toUpperCase();
  const argv = ['gh', 'api', '--include', '--method', method];
  let token = '';
  for (const [name, value] of Object.entries(init.headers ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    if (String(name).toLowerCase() === 'authorization') {
      token = String(value).replace(/^(bearer|token)\s+/i, '').trim();
      continue;
    }
    argv.push('-H', `${name}: ${value}`);
  }
  argv.push(String(url));
  if (typeof init.body === 'string') argv.push('--input', '-');
  return { argv, token };
}

/**
 * fetch 兼容的 GitHub 调用（默认实现：gh api --include）。
 * @param {string} url 完整 URL（gh api 认 https://api.github.com/...）或 API 相对路径
 * @param {{method?:string, headers?:object, body?:string}} [init]
 * @param {{run?: Function}} [opts] run 可注入（单测替身，argv 与 runCommand 同形）
 * @returns {Promise<{ok:boolean, status:number, headers:{get:(n:string)=>string|null}, json:Function, text:Function}>}
 */
export async function ghApiFetch(url, init = {}, opts = {}) {
  const run = typeof opts.run === 'function' ? opts.run : runCommand;
  const { argv, token } = ghApiArgv(url, init);
  const extra = {};
  if (token) extra.env = { GH_TOKEN: token };
  if (typeof init.body === 'string') extra.input = init.body;
  const res = await run(argv, { timeoutMs: 60000, ...extra });
  const parsed = parseGhInclude(res?.stdout ?? '');
  if (!parsed) {
    // 没有状态行 = 请求没到 GitHub：TLS/网络/凭据失败。抛出去由调用方按 NETWORK 归类（与 fetch 一致）。
    const detail = String(res?.stderr ?? res?.stdout ?? '').trim().slice(0, 300);
    throw new Error(`gh api 失败（${res?.code ?? '?'}）${detail ? `：${detail}` : ''}`);
  }
  return {
    ok: parsed.status >= 200 && parsed.status < 300,
    status: parsed.status,
    headers: { get: (name) => parsed.headers.get(String(name).toLowerCase()) ?? null },
    text: async () => parsed.body,
    json: async () => JSON.parse(parsed.body),
  };
}

/**
 * 单测的传输层替身开关（默认 null = 走 gh api）。
 * 为什么需要它：换成 gh api 之后单测不能再靠 `globalThis.fetch` 打桩（那条路已不是默认传输），
 * 而 GitHub 调用散在 watcher / 标签回写 / 迁移多层深处，逐层塞 fetchImpl 参数只会把偶合搬个地方。
 * 这里只留一个进程内开关，单测一行换掉整层；生产代码不碰它。
 */
let transportOverride = null;

/** @param {Function|null} fn */
export function overrideGithubFetch(fn) {
  transportOverride = typeof fn === 'function' ? fn : null;
  return transportOverride;
}

/**
 * 默认传输：生产 = gh api；被 overrideGithubFetch 换过 = 用替身（单测）。
 * @param {string} url
 * @param {object} [init]
 */
export function githubFetch(url, init = {}) {
  return (transportOverride ?? ghApiFetch)(url, init);
}
