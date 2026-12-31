/**
 * concerto / runner —— 自动门的执行器（唯一跑命令的地方）。
 *
 * 为什么单独一个模块：跑命令的通道要可控可审计（命令来自 `.Concerto/checks.json` 或任务单），
 * 但「代码写完必须过机器检查」是这套架构的硬门。所以留一条**窄通道**：
 * code_check 只按仓库声明的验收命令逐条跑，返回结构化结果，不让模型发任意 shell。
 * 它比放开发 shell 更安全：命令来自 `.Concerto/checks.json` 或任务单，
 * 不是模型临时编的；而且只读回执、不落盘。
 */

import { spawn } from 'node:child_process';

import { childEnvWithoutTlsOverrides, gitTlsArgsFromEnv } from './concerto-net-env.js';

// ---- #476（E2）：子进程出口计数探针（唯一口径在 lib/runner.js，worktree 的 gitSpawnCountNow 只是投影）----
/** 只有 CONCERTO_GIT_SPAWN_TRACE=1 时才累加；生产路径零成本（一个布尔读）。 */
const spawnTraceOn = () => process.env.CONCERTO_GIT_SPAWN_TRACE === '1';
let gitSpawnCount = 0;
/** 记一次真实 spawn：runCommand 出口与 worktree 的同步 git 调用共用这一份计数。 */
export function tallySpawn(label) {
  if (!spawnTraceOn()) return;
  gitSpawnCount += 1;
  process.stderr.write(`[git-spawn #${gitSpawnCount}] ${label}\n`);
}
/** 只读快照（测试 / demo 用）：当前累计的子进程数。 */
export function probeSnapshot() { return { spawns: gitSpawnCount }; }
/** 归零计数器（env 开关由 assertProbe 负责复原）。 */
export function resetSpawnProbe() { gitSpawnCount = 0; }

/** 取命令首个词：argv 取第 0 项；shell 字符串取去空白后的首词（支持引号包裹）。 */
function commandHead(command) {
  if (Array.isArray(command)) return String(command[0] ?? '');
  const text = String(command ?? '').trim();
  const quoted = text.match(/^(["'])(.*?)\1/);
  if (quoted) return quoted[2];
  return text.split(/\s+/)[0] ?? '';
}

/** 首个词是否指向 gh（按 basename 比，忽略 Windows 扩展名与大小写）。 */
function isGhCommand(command) {
  const base = commandHead(command).split(/[\\/]/).pop().toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com)$/, '') === 'gh';
}

/** 首个词是否指向 git（同上：basename + 去 Windows 扩展名）。 */
function isGitCommand(command) {
  const base = commandHead(command).split(/[\\/]/).pop().toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com)$/, '') === 'git';
}

/**
 * 计算子进程环境。根因（#309）：Windows 上 DSH 进程环境带 SSL_CERT_FILE（Node 用的证书覆盖），
 * 子进程继承后，Go 写的 gh 会拿它替代系统证书库，报 x509: certificate signed by unknown authority。
 * #374：同一条 TLS 覆盖变量还会毒化 git（openssl 后端拿它当信任锚 → error adding trust anchors）。
 * 所以网络类子进程统一走 childEnvWithoutTlsOverrides：git 全平台、gh 仍是 win32 那一条（#309 现状）；
 * git 的信任面靠 runCommand 里显式 `-c http.sslCAInfo` 补回来，没有 CA 文件时零行为变化。
 * 其它命令（node/curl 可能依赖它）不动；调用方显式传入的 env 最后合并、仍然生效。
 * @param {string|string[]} command
 * @param {{env?: object, platform?: string}} opts
 * @returns {object}
 */
export function envForCommand(command, opts = {}) {
  const { env, platform = process.platform } = opts;
  // Windows 环境变量名大小写不敏感，剥离按大写比对（helper 里做），避免继承键大小写不一漏删。
  const sanitize = isGitCommand(command) || (platform === 'win32' && isGhCommand(command));
  const base = sanitize ? childEnvWithoutTlsOverrides(process.env) : { ...process.env };
  return { ...base, ...(env ?? {}) };
}

/**
 * 跑一条命令，收 exit code 与输出尾部。
 * @param {string|string[]} command 要跑的 shell 命令；数组按 argv 直接执行，不经过 shell
 * @param {{cwd?: string, timeoutMs?: number, env?: object, input?: string}} opts input 走 stdin（#93 判据子进程协议）
 * @returns {Promise<{command: string|string[], code: number|null, signal: string|null, timedOut: boolean, stdout: string, stderr: string}>}
 */
export function runCommand(command, opts = {}) {
  const { cwd, timeoutMs = 600000, env, input } = opts;
  const plainArgv = Array.isArray(command) ? command.map(String) : null;
  // git 的 CA 兜底（#374）：`-c` 是全局选项，必须排在子命令之前，所以插在 git 之后。
  // CA 路径取合并后的 env（调用方显式传的优先），与下面 childEnv 的口径一致。
  const argv = plainArgv && isGitCommand(plainArgv[0])
    ? [plainArgv[0], ...gitTlsArgsFromEnv({ ...process.env, ...(env ?? {}) }), ...plainArgv.slice(1)]
    : plainArgv;
  const childEnv = envForCommand(command, { env });
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      // spawn 失败时带结构化 errno（#351）：调用方按事件源判 ENOENT，别再对 stderr 做子串匹配。
      resolve({ command, code, signal, timedOut, stdout: out, stderr: err, ...(spawnError ? { spawnError } : {}) });
    };
    let out = '';
    let err = '';
    let spawnError = null;
    let child;
    try {
      child = argv
        ? spawn(argv[0], argv.slice(1), { cwd, shell: false, windowsHide: true, env: childEnv })
        : spawn(command, { cwd, shell: true, windowsHide: true, env: childEnv });
    } catch (error) {
      err = error instanceof Error ? error.message : String(error);
      settled = true;
      spawnError = { code: typeof error?.code === 'string' ? error.code : null, message: err };
      resolve({ command, code: null, signal: null, timedOut: false, stdout: '', stderr: err, spawnError });
      return;
    }
    tallySpawn(`runCommand:${commandHead(command)}`);
    if (typeof input === 'string') {
      // 对端不读 stdin 时别让 EPIPE 把调用方的进程带崩；成败看 exit code / 输出。
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    }
    const killTree = () => {
      // ponytail: Windows 下孙进程不随父死（shell:true 尤甚），taskkill /T 连树端；其他平台 kill 即可
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, shell: false });
      } else {
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      }
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => { timedOut = true; killTree(); }, timeoutMs)
      : null;
    child.stdout?.on('data', (chunk) => { out += chunk; });
    child.stderr?.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      err += (err ? '\n' : '') + (error instanceof Error ? error.message : String(error));
      spawnError = {
        code: typeof error?.code === 'string' ? error.code : null,
        message: error instanceof Error ? error.message : String(error),
      };
      finish(null, null);
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      finish(code, signal);
    });
  });
}

/** 保留输出尾部若干字符（失败时最有用的是最后一屏）。 */
export function tail(text, limit = 4000) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  return `…（前 ${value.length - limit} 字符省略）…\n${value.slice(-limit)}`;
}

/**
 * 按清单逐条跑验收命令。
 * 全部 exit code===0 且无超时才算通过。
 * @param {string[]} commands 验收命令
 * @param {{cwd?: string, timeoutMs?: number}} opts
 * @returns {Promise<{passed: boolean, results: object[]}>}
 */
export async function runChecks(commands, opts = {}) {
  const results = [];
  for (const command of commands) {
    const result = await runCommand(command, opts);
    results.push(result);
  }
  const passed = results.length > 0 && results.every((r) => r.code === 0 && !r.timedOut);
  return { passed, results };
}

if (process.argv[1]?.endsWith('runner.js')) {
  const payload = 'literal;$(touch SHOULD_NOT_EXIST)&"quoted"';
  const result = await runCommand([process.execPath, '-e', 'process.stdout.write(process.argv[1])', payload]);
  if (result.code !== 0 || result.stdout !== payload || result.command[3] !== payload) {
    throw new Error(`runner demo FAIL: argv was not preserved: ${JSON.stringify(result)}`);
  }
  const legacy = await runCommand('node -e "process.stdout.write(\'legacy\')"');
  if (legacy.code !== 0 || legacy.stdout !== 'legacy') throw new Error('runner demo FAIL: legacy string command');
  console.log('runner: demo OK');
}
