#!/usr/bin/env node
/**
 * scripts/concerto-hub.mjs —— concerto-hub 独立入口（#348）。
 *
 * 用法：
 *   node scripts/concerto-hub.mjs --dir <dir> --host 127.0.0.1 --port <n> \
 *     --workspace <path>（可重复） --client <token>:<principal>（可重复） [--allow-remote] \
 *     [--codex-bin <path>] [--codex-agent <principal>]
 *
 * 只起本地 HTTP MCP 端点，不自动连 codex；非 loopback 需要 --allow-remote 且至少一个 client。
 * codex 可执行文件默认自动发现（CONCERTO_CODEX_BIN / PATH / %LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe），
 * --codex-bin 显式覆盖（#349）。
 * codex 会话的信落谁的信箱由 --codex-agent 决定（缺省 codex），不是由登记方决定（#350）。
 */
import { resolve } from 'node:path';
import { createHub, codexAdapter } from '../lib/concerto-hub.js';
import { createHubHttp } from '../lib/concerto-hub-http.js';

function parseArgs(argv) {
  const opts = { dir: null, host: '127.0.0.1', port: 0, workspaces: [], clients: {}, allowRemote: false, codexBin: null, codexAgent: 'codex' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dir') opts.dir = argv[++i];
    else if (a === '--host') opts.host = argv[++i];
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--codex-bin') opts.codexBin = argv[++i];
    else if (a === '--codex-agent') opts.codexAgent = argv[++i];
    else if (a === '--workspace') opts.workspaces.push(resolve(argv[++i]));
    else if (a === '--client') {
      const spec = argv[++i] ?? '';
      const idx = spec.indexOf(':');
      if (idx <= 0 || idx === spec.length - 1) {
        throw new Error('--client 需要 <token>:<principal>');
      }
      opts.clients[spec.slice(0, idx)] = spec.slice(idx + 1);
    } else if (a === '--allow-remote') opts.allowRemote = true;
    else throw new Error(`未知参数：${a}`);
  }
  if (!opts.dir) throw new Error('--dir 必填');
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const hub = createHub({
    dir: resolve(opts.dir),
    workspaces: opts.workspaces,
    adapters: {
      codex: codexAdapter({
        principal: opts.codexAgent,
        ...(opts.codexBin ? { command: opts.codexBin } : {}),
      }),
    },
  });
  const http = createHubHttp({
    hub,
    clients: opts.clients,
    host: opts.host,
    port: Number.isFinite(opts.port) ? opts.port : 0,
    allowRemote: opts.allowRemote,
  });
  const url = await http.listen();
  // 收件方打出来（token 一律不打）：联调时「信落谁的信箱」是第一个该核对的事实。
  console.log(`concerto-hub listening on ${url}/mcp；codex 会话收件方：${opts.codexAgent}`);
}

main().catch((error) => {
  console.error(`concerto-hub failed: ${error?.message ?? error}`);
  process.exit(1);
});
