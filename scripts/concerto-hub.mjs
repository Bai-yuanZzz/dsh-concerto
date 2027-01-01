#!/usr/bin/env node
/**
 * scripts/concerto-hub.mjs —— concerto-hub 独立入口（#348）。
 *
 * 用法：
 *   node scripts/concerto-hub.mjs [--host 127.0.0.1] [--port <n>] \
 *     --workspace <path>（可重复） --client <token>:<principal>（可重复） [--allow-remote] \
 *     [--state-dir <dir>] \
 *     [--codex-bin <path>] [--codex-agent <principal>]
 *
 * 只起本地 HTTP MCP 端点，不自动连 codex；非 loopback 需要 --allow-remote 且至少一个 client。
 * 状态目录（sessions/ 与 mailboxes/）默认落在 `<workspace>/.Concerto/hub`（#421：以前默认落在
 * 仓库根，hub 一起来主工作树就多两个未跟踪目录，每次 code_merge 都撞 USER_DRIFT）；
 * `--state-dir` 显式覆盖，`--dir` 保留为它的旧别名。
 * codex 可执行文件默认自动发现（CONCERTO_CODEX_BIN / PATH / %LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe），
 * --codex-bin 显式覆盖（#349）。
 * codex 会话的信落谁的信箱由 --codex-agent 决定（缺省 codex），不是由登记方决定（#350）。
 */
import { join, resolve } from 'node:path';
import { createHub, codexAdapter } from '../lib/concerto-hub.js';
import { seatExecutors } from '../lib/mcp.js';
import { createHubHttp } from '../lib/concerto-hub-http.js';

function parseArgs(argv) {
  const opts = { stateDir: null, host: '127.0.0.1', port: 0, workspaces: [], clients: {}, allowRemote: false, codexBin: null, codexAgent: 'codex' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--state-dir' || a === '--dir') opts.stateDir = argv[++i];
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
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  // 工作区根 = 第一个 --workspace（没配就是当前目录）；状态目录默认在它下面的 .Concerto/hub。
  const workspaceRoot = opts.workspaces[0] ?? process.cwd();
  const stateDir = resolve(opts.stateDir ?? join(workspaceRoot, '.Concerto', 'hub'));
  const hub = createHub({
    dir: stateDir,
    workRoot: workspaceRoot,
    workspaces: opts.workspaces,
    seatExecutors: seatExecutors(workspaceRoot),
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
