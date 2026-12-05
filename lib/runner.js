/**
 * dsh-agent-team-autonomy / runner —— 自动门的执行器（唯一跑命令的地方）。
 *
 * 为什么单独一个模块：跑命令的通道要可控可审计（命令来自 `.coordinate/checks.json` 或任务单），
 * 但「代码写完必须过机器检查」是这套架构的硬门。所以留一条**窄通道**：
 * code_check 只按仓库声明的验收命令逐条跑，返回结构化结果，不让模型发任意 shell。
 * 它比放开发 shell 更安全：命令来自 `.coordinate/checks.json` 或任务单，
 * 不是模型临时编的；而且只读回执、不落盘。
 */

import { spawn } from 'node:child_process';

/**
 * 跑一条命令，收 exit code 与输出尾部。
 * @param {string|string[]} command 要跑的 shell 命令；数组按 argv 直接执行，不经过 shell
 * @param {{cwd?: string, timeoutMs?: number, env?: object}} opts
 * @returns {Promise<{command: string|string[], code: number|null, signal: string|null, timedOut: boolean, stdout: string, stderr: string}>}
 */
export function runCommand(command, opts = {}) {
  const { cwd, timeoutMs = 600000, env } = opts;
  const argv = Array.isArray(command) ? command.map(String) : null;
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ command, code, signal, timedOut, stdout: out, stderr: err });
    };
    let out = '';
    let err = '';
    let child;
    try {
      child = argv
        ? spawn(argv[0], argv.slice(1), { cwd, shell: false, windowsHide: true, env: { ...process.env, ...(env ?? {}) } })
        : spawn(command, { cwd, shell: true, windowsHide: true, env: { ...process.env, ...(env ?? {}) } });
    } catch (error) {
      err = error instanceof Error ? error.message : String(error);
      settled = true;
      resolve({ command, code: null, signal: null, timedOut: false, stdout: '', stderr: err });
      return;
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
      finish(null, null);
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      finish(code, signal);
    });
  });
}

/**
 * git 只读快查的公共入口：统一加 `--no-optional-locks`，避免只读查询和进行中的写操作抢索引锁。
 * 收敛点（#89）：原来 mergeWorkspace 里那处内联写法是唯一代码调用，后续再加 git 只读查询一律走这里。
 */
export function gitIn(dir, ...args) {
  return runCommand(`git --no-optional-locks -C "${dir}" ${args.join(' ')}`, { cwd: dir, timeoutMs: 30000 });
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
