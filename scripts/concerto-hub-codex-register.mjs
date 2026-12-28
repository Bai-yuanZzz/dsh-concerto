#!/usr/bin/env node
/**
 * scripts/concerto-hub-codex-register.mjs —— 按工作区发现 codex 会话并在 hub 登记（#387）。
 *
 * 用法：
 *   node scripts/concerto-hub-codex-register.mjs --workspace <path> --hub-url <http://127.0.0.1:port> \
 *     [--token-env CONCERTO_HUB_TOKEN] [--thread <id>] [--root <sessions 根>] [--dry]
 *
 * 干的事：从 `~/.codex/sessions/**\/rollout-*.jsonl` 的首行 `session_meta` 里找出 cwd 等于
 * `--workspace` 的会话，取 mtime 最新那条，再走 hub 的 MCP `initialize → session_spawn` 登记，
 * 打印 address。`--dry` 只打印将要登记的对象，**不发任何请求**。
 *
 * token 只从环境变量读（名字由 `--token-env` 指定），不写文件、不进日志：
 * 回执里只出现 `<已设置>`/`<未设置>`，绝不回显值。
 */
import { resolve } from 'node:path';
import { defaultSessionsRoot, discoverCodexThreads, pickCodexThread } from '../lib/codex-session-discovery.js';

function parseArgs(argv) {
  const opts = {
    workspace: process.cwd(),
    hubUrl: null,
    tokenEnv: 'CONCERTO_HUB_TOKEN',
    thread: null,
    root: null,
    dry: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--workspace') opts.workspace = resolve(argv[++i] ?? '');
    else if (a === '--hub-url') opts.hubUrl = argv[++i];
    else if (a === '--token-env') opts.tokenEnv = argv[++i];
    else if (a === '--thread') opts.thread = argv[++i];
    else if (a === '--root') opts.root = resolve(argv[++i] ?? '');
    else if (a === '--dry') opts.dry = true;
    else throw new Error(`未知参数：${a}`);
  }
  // --dry 不需要 hub 地址：它不联网。
  if (!opts.dry && !opts.hubUrl) throw new Error('--hub-url 必填（--dry 时免）');
  return opts;
}

/** hub 的 MCP 端点在 `<hub-url>/mcp`；用户写成带 /mcp 的也照收。 */
function mcpEndpoint(hubUrl) {
  const url = new URL(hubUrl);
  if (!url.pathname.replace(/\/+$/, '').endsWith('/mcp')) {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/mcp`;
  }
  return url.toString();
}

async function rpc(endpoint, token, body) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    // 401 的正文只有 {"error":"unauthorized"}，不含 token；仍然只透状态码与短正文。
    throw new Error(`hub 拒绝：HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`hub 回执不是 JSON：${text.slice(0, 200)}`);
  }
}

/** 取 tools/call 的 result.content[0].text（hub 把业务对象序列化在这一格里）。 */
function toolPayload(reply) {
  const text = reply?.result?.content?.[0]?.text;
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function register({ endpoint, token, workspace, threadId }) {
  const init = await rpc(endpoint, token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'concerto-hub-codex-register', version: '0.1.0' } },
  });
  if (init?.error) throw new Error(`initialize 失败：${init.error.message ?? '未知错误'}`);
  const called = await rpc(endpoint, token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'session_spawn',
      arguments: { kind: 'codex', mode: 'persistent', workspace, threadId },
    },
  });
  if (called?.error) throw new Error(`session_spawn 失败：${called.error.message ?? '未知错误'}`);
  const payload = toolPayload(called);
  if (!payload) throw new Error('session_spawn 回执里没有可解析的 content[0].text');
  if (payload.ok === false) throw new Error(`session_spawn 拒绝：${payload.code} ${payload.reason ?? ''}`.trim());
  return payload;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = opts.root ?? defaultSessionsRoot();
  // --thread 显式给了就越过发现（但仍要 cwd 匹配不上时能说清楚它来自人工指定）。
  const found = opts.thread ? [] : discoverCodexThreads({ root, workspace: opts.workspace });
  const picked = opts.thread
    ? { threadId: opts.thread, cwd: opts.workspace, file: null }
    : pickCodexThread({ root, workspace: opts.workspace });

  if (!picked) {
    throw new Error(
      `在 ${root} 下没有 cwd=${opts.workspace} 的 rollout；先在该工作区跑一轮 codex，或用 --thread <id> 显式指定。`,
    );
  }

  if (opts.dry) {
    console.log(`将登记 threadId=${picked.threadId}`);
    console.log(`  workspace=${opts.workspace}`);
    console.log(`  rollout=${picked.file ?? '（--thread 显式指定，无落盘文件）'}`);
    console.log(`  同工作区命中 ${found.length} 条${opts.thread ? '（已跳过发现）' : '，取 mtime 最新一条'}；--dry 不发请求`);
    return;
  }

  const token = process.env[opts.tokenEnv];
  if (!token) throw new Error(`环境变量 ${opts.tokenEnv} 未设置（token 只从环境变量读，不写文件）`);
  const endpoint = mcpEndpoint(opts.hubUrl);
  const payload = await register({ endpoint, token, workspace: opts.workspace, threadId: picked.threadId });
  const session = payload.session ?? {};
  console.log(`已登记 threadId=${picked.threadId}`);
  console.log(`  address=${payload.address}`);
  console.log(`  kind=${session.kind ?? 'codex'} mode=${session.mode ?? 'persistent'} agent=${session.agent ?? '（未回显）'}`);
  console.log(`  workspace=${session.workspace ?? opts.workspace}`);
}

main().catch((error) => {
  // 只打原因，不打 env 与请求头：token 不出现在任何输出里。
  console.error(`concerto-hub-codex-register failed: ${error?.message ?? error}`);
  process.exit(1);
});
