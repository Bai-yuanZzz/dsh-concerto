#!/usr/bin/env node
/**
 * scripts/concerto-codex-config.mjs —— 一条命令把 concerto hub 写进 Codex 的 MCP 配置（#386）。
 *
 * 用法：
 *   node scripts/concerto-codex-config.mjs \
 *     [--url <mcp-url>] [--token-env <ENV>] [--token <字面 token>] \
 *     [--agent codex] [--approval-mode auto|prompt|writes|approve] \
 *     [--file <config.toml>] [--dry] [--force]
 *
 * 幂等：同值 → 打印 `already configured`，一个字节都不写；值不同 → 打印差异，`--force` 才覆盖。
 * token 默认写 Codex 原生的 `bearer_token_env_var`（只落环境变量名，token 值不落盘；本机
 * `codex mcp get concerto` 实测能读回该键）。`--token` 才写字面 `Authorization`（与手配旧写法一致，明文落盘）。
 * 用户的全局 `approval_policy` 一律不动 —— 那是用户级策略，脚本只写 server 级并打印建议启动命令。
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { writeFileAtomic } from '../lib/fs-lock.js';
import { applyEntries } from '../lib/codex-config-toml.js';

const SERVER = 'mcp_servers.concerto';
const HEADERS = `${SERVER}.http_headers`;
const DEFAULT_URL = 'http://127.0.0.1:18777/mcp';
/** codex-cli 0.178 的合法值（本机 `codex mcp get` 读非法值时回显枚举）。 */
const APPROVAL_MODES = ['auto', 'prompt', 'writes', 'approve'];

function parseArgs(argv) {
  const opts = {
    url: DEFAULT_URL,
    tokenEnv: 'CONCERTO_HUB_TOKEN',
    token: null,
    agent: 'codex',
    approvalMode: 'auto',
    file: null,
    dry: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--url') opts.url = argv[++i];
    else if (a === '--token-env') opts.tokenEnv = argv[++i];
    else if (a === '--token') opts.token = argv[++i];
    else if (a === '--agent') opts.agent = argv[++i];
    else if (a === '--approval-mode') opts.approvalMode = argv[++i];
    else if (a === '--file') opts.file = argv[++i];
    else if (a === '--dry') opts.dry = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`未知参数：${a}`);
  }
  if (opts.help) return opts;
  if (!opts.url) throw new Error('--url 不能为空');
  if (!opts.tokenEnv) throw new Error('--token-env 不能为空');
  if (!opts.agent) throw new Error('--agent 不能为空');
  if (!APPROVAL_MODES.includes(opts.approvalMode)) {
    throw new Error(`--approval-mode 只能是 ${APPROVAL_MODES.join('|')}（codex 接受的就是这四个）`);
  }
  return opts;
}

/** `$CODEX_HOME/config.toml`，没有 CODEX_HOME 时 `~/.codex/config.toml`（#386 实测 codex 认这个变量）。 */
function configPath(explicit) {
  if (explicit) return resolve(explicit);
  return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
}

function buildEntries(opts) {
  const entries = [
    { table: SERVER, key: 'url', value: JSON.stringify(opts.url) },
    { table: SERVER, key: 'startup_timeout_sec', value: '30' },
    { table: SERVER, key: 'default_tools_approval_mode', value: JSON.stringify(opts.approvalMode) },
  ];
  if (opts.token !== null) {
    entries.push({ table: HEADERS, key: 'Authorization', value: JSON.stringify(`Bearer ${opts.token}`) });
  } else {
    entries.push({ table: SERVER, key: 'bearer_token_env_var', value: JSON.stringify(opts.tokenEnv) });
  }
  return entries;
}

const mask = (value) => String(value).replace(/Bearer [^"]+/, 'Bearer ****');

function printPlan(plan) {
  for (const item of plan.added) console.log(`+ [${item.table}] ${item.key} = ${mask(item.value)}`);
  for (const item of plan.updated) console.log(`~ [${item.table}] ${item.key}: ${mask(item.from)} -> ${mask(item.to)}`);
  for (const item of plan.conflicts) console.log(`! [${item.table}] ${item.key}: 现有 ${mask(item.from)} ≠ 期望 ${mask(item.to)}`);
}

/** 只用环境变量供 token 时，旧的字面 Authorization 会让两处口径并存 —— 提示由人来删。 */
function staleLiteralAuthorization(before) {
  const lines = before.split(/\r?\n/);
  let inTable = false;
  for (const line of lines) {
    const header = /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      inTable = header[1].replace(/["'\s]/g, '') === HEADERS;
      continue;
    }
    if (inTable && /^\s*"?'?Authorization"?'?\s*=/.test(line)) return true;
  }
  return false;
}

function printNextSteps(opts) {
  console.log('');
  console.log('重启 Codex 会话后 `codex mcp list` 应看到 concerto。');
  console.log('headless / 自动批准（不动你的全局 approval_policy）：');
  console.log("  codex -c 'approval_policy=\"on-request\"' --approvals-reviewer auto-review -s workspace-write");
  console.log(`hub 侧要一致：--client <${opts.tokenEnv} 的值>:${opts.agent}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node scripts/concerto-codex-config.mjs [--url <mcp-url>] [--token-env <ENV>|--token <token>]');
    console.log('       [--agent <principal>] [--approval-mode auto|prompt|writes|approve] [--file <path>] [--dry] [--force]');
    return;
  }

  const file = configPath(opts.file);
  let before = '';
  try {
    before = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const plan = applyEntries(before, buildEntries(opts), { force: opts.force });
  printPlan(plan);

  if (plan.conflicts.length > 0) {
    console.log(`\n${plan.conflicts.length} 个键与现有值不同：确认要覆盖后加 --force 重跑。`);
    process.exitCode = 1;
    return;
  }
  if (opts.token === null && staleLiteralAuthorization(before)) {
    console.log(`提示：[${HEADERS}] 里已有字面 Authorization（本次不改它）；若已改用环境变量，请手工删掉那行，别让两处口径并存。`);
  }
  if (!plan.changed) {
    console.log(`already configured: ${file}`);
    printNextSteps(opts);
    return;
  }
  if (opts.dry) {
    console.log(`\ndry-run：未写入 ${file}（去掉 --dry 即写入）`);
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, plan.text);
  console.log(`\n已写入 ${file}（${plan.added.length} 增 / ${plan.updated.length} 改）`);
  printNextSteps(opts);
}

main().catch((error) => {
  console.error(`concerto-codex-config failed: ${error?.message ?? error}`);
  process.exit(1);
});
