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
import { pathToFileURL } from 'node:url';
import { writeFileAtomic } from '../lib/fs-lock.js';
import { applyEntries, keysUnder } from '../lib/codex-config-toml.js';

const SERVER = 'mcp_servers.concerto';
const HEADERS = `${SERVER}.http_headers`;
const DEFAULT_URL = 'http://127.0.0.1:18777/mcp';
/** codex-cli 0.178 的合法值（本机 `codex mcp get` 读非法值时回显枚举）。 */
const APPROVAL_MODES = ['auto', 'prompt', 'writes', 'approve'];

/**
 * 取旗标后面的值。缺值（末尾、空串、后面紧跟另一个旗标）当场报错 —— 否则 `undefined` 会被当成
 * 真值往上走：`--token` 写出字面 `Bearer undefined`（还被 mask() 打成 `****`，日志像是成功），
 * `--file` 静默回落去改用户的全局配置。
 */
function takeValue(argv, i, flag) {
  const value = argv[i + 1];
  if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`${flag} 缺少取值`);
  return value;
}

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
    if (a === '--dry') opts.dry = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--url') { opts.url = takeValue(argv, i, a); i += 1; }
    else if (a === '--token-env') { opts.tokenEnv = takeValue(argv, i, a); i += 1; }
    else if (a === '--token') { opts.token = takeValue(argv, i, a); i += 1; }
    else if (a === '--agent') { opts.agent = takeValue(argv, i, a); i += 1; }
    else if (a === '--approval-mode') { opts.approvalMode = takeValue(argv, i, a); i += 1; }
    else if (a === '--file') { opts.file = takeValue(argv, i, a); i += 1; }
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

/**
 * 「这个键的值像凭据」：键名像凭据（`Authorization` / `api_key` / `secret`），或者值本身带 `Bearer `。
 * 不按「无空格且 ≥8 字符」一刀切 —— 那样 `url` 也会被抹成 `****`，用户就没法判断要不要 `--force`。
 * `bearer_token_env_var` 存的是环境变量名、不是凭据，不抹（抹了就看不出配置的是哪个变量）。
 */
const SECRET_KEY = /authorization|api[-_]?key|secret|password/i;
const isSecret = (key) => SECRET_KEY.test(key) || (/token/i.test(key) && !/env/i.test(key));

/**
 * 脱敏：只抹 token 本体，值两端的引号与 `Bearer ` 前缀原样保留 —— 一起吃掉收尾引号时，
 * 冲突行会打成 `现有 "Bearer **** ≠ 期望 "Bearer ****`，引号不配对、看不出哪边是日志。
 * 认的是「像凭据」而不是「带 Bearer 前缀」：`Authorization = "sk-raw"` 这种无前缀写法同样不能明文进日志。
 */
function mask(key, value) {
  const text = String(value);
  if (!isSecret(key) && !/Bearer\s/i.test(text)) return text;
  const quote = text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.endsWith(text[0]) ? text[0] : '';
  const body = quote ? text.slice(1, -1) : text;
  const masked = /^Bearer\s/i.test(body) ? 'Bearer ****' : '****';
  return quote ? `${quote}${masked}${quote}` : masked;
}

function printPlan(plan) {
  for (const item of plan.added) console.log(`+ [${item.table}] ${item.key} = ${mask(item.key, item.value)}`);
  for (const item of plan.updated) {
    console.log(`~ [${item.table}] ${item.key}: ${mask(item.key, item.from)} -> ${mask(item.key, item.to)}`);
  }
  for (const item of plan.conflicts) {
    console.log(`! [${item.table}] ${item.key}: 现有 ${mask(item.key, item.from)} ≠ 期望 ${mask(item.key, item.to)}`);
  }
}

/**
 * 换 token 口径时，旧口径那个键本模块删不掉（模块没有删键能力）—— 提示由人来删，别让两处并存。
 * 认的是「该表**或其内联子树**里有这个键」，不是只认 `[mcp_servers.concerto.http_headers]` 表形态：
 * 父表里内联写 `http_headers = { Authorization = "Bearer …" }` 同样是那条旧口径。
 */
function staleTokenKey(before, opts) {
  const key = opts.token !== null ? 'bearer_token_env_var' : 'Authorization';
  const hit = keysUnder(before, [SERVER]).find((entry) => entry.key === key);
  return hit ? { table: hit.table || SERVER, key } : null;
}

/**
 * 明文 token 落在本模块改不了的形态里：父表内联 `http_headers = { Authorization = "Bearer …" }`。
 * env 口径本身不会写坏文件（改的是父表别的键），但会把一条明文凭据静默留在盘上、第二遍就只剩
 * `already configured` 再也不提醒；`--token` 口径要写那张表、更是直接重复定义。两种口径都拒写，
 * 由人把那行删掉（或改成 `[mcp_servers.concerto.http_headers]` 表）再重跑。
 */
function inlineTokenLiteral(before) {
  return keysUnder(before, [SERVER]).find((entry) => entry.inline && entry.key === 'Authorization') ?? null;
}

function printNextSteps(opts) {
  console.log('');
  console.log('重启 Codex 会话后 `codex mcp list` 应看到 concerto。');
  console.log('headless / 自动批准（不动你的全局 approval_policy）：');
  console.log("  codex -c 'approval_policy=\"on-request\"' --approve-for-me -s workspace-write");
  // 提示要跟实际写入形态走：`--token` 口径写的是明文 Authorization，盘上没有 bearer_token_env_var
  // 这个键，照旧提示「<CONCERTO_HUB_TOKEN 的值>」会让人去设一个根本没被读的环境变量，连上就 401。
  if (opts.token !== null) {
    console.log(`hub 侧要一致：--client <本次 --token 的同一个值>:${opts.agent}（配置里是明文 Authorization，不读 ${opts.tokenEnv}）`);
  } else {
    console.log(`hub 侧要一致：--client <${opts.tokenEnv} 的值>:${opts.agent}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node scripts/concerto-codex-config.mjs [--url <mcp-url>] [--token-env <ENV>|--token <token>]');
    console.log('       [--agent <principal>（只改提示里的 --client 文案，不写进配置）] [--approval-mode auto|prompt|writes|approve]');
    console.log('       [--file <path>] [--dry] [--force]');
    return;
  }

  const file = configPath(opts.file);
  let before = '';
  try {
    before = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const literal = inlineTokenLiteral(before);
  if (literal) {
    throw new Error(
      `[${literal.table}] 里的 Authorization 是内联表写法（第 ${literal.line} 行），`
      + '本工具只支持 [table] + k = v，改不了它；请先手工删掉那行'
      + '（或改成 [mcp_servers.concerto.http_headers] 表）再重跑',
    );
  }

  const plan = applyEntries(before, buildEntries(opts), { force: opts.force });
  printPlan(plan);

  if (plan.conflicts.length > 0) {
    console.log(`\n${plan.conflicts.length} 个键与现有值不同：确认要覆盖后加 --force 重跑。`);
    process.exitCode = 1;
    return;
  }
  const stale = staleTokenKey(before, opts);
  if (stale) {
    console.log(`提示：[${stale.table}] 里仍有 ${stale.key}（本次不改它，本工具不删键）；若已换 token 口径请手工删掉那行，别让两处并存。`);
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

// 直接跑才写盘；被 import 时不执行 main。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`concerto-codex-config failed: ${error?.message ?? error}`);
    process.exit(1);
  });
}
