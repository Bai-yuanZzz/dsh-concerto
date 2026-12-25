/**
 * concerto / codex-bridge —— Codex 桌面端 app-server 的两动作最小桥（#347）。
 *
 * 背景：app-server 独占 ~/.codex/thread-writer-locks/<id>.lock，`codex exec resume` 会被拒
 * （active writer）。读走只读 JSON-RPC `thread/read`，写走 `codex queue`，各一条路：
 *   - readThread：spawn `codex app-server`，stdin 写两条 JSON-RPC，stdout 逐行读，等 id===2。
 *   - enqueueMessage：走 runner.runCommand 的 argv 数组（shell:false），用户文本永不进命令串。
 * 不碰 ~/.codex 下的 rollout / sqlite / lock 文件，也不接 adapters 注册表（后续单）。
 */

import { spawn } from 'node:child_process';
import { runCommand, tail } from './runner.js';

/**
 * spawn 失败的结构化标记（#351）：带 errno 码 + 实际 argv，让调用方按事件源判因，
 * 不再对 codex 自己的报错文案做 `/ENOENT/` 子串匹配。
 * @param {unknown} error spawn 的 error 事件／同步抛出的异常
 * @param {string[]} argv 实际尝试的 argv
 */
function spawnErrorOf(error, argv) {
  return {
    code: typeof error?.code === 'string' ? error.code : null,
    message: error instanceof Error ? error.message : String(error),
    argv,
  };
}

const INIT_REQUEST = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { clientInfo: { name: 'concerto', version: '0.1', title: 'concerto' } },
};

const READ_ID = 2;

/**
 * 把 thread/read 结果归一化成 [{ role:'user'|'agent', text }]。
 * turns 可能在 result.thread.turns 或 result.turns；userMessage 的 content 取 type==='text' 的 text 拼接。
 */
function normalizeMessages(result) {
  const turns = result?.thread?.turns ?? result?.turns ?? [];
  const messages = [];
  for (const turn of turns) {
    const items = turn?.items ?? [];
    for (const item of items) {
      if (item?.type === 'userMessage') {
        const content = item.content;
        let text = '';
        if (typeof content === 'string') text = content;
        else if (Array.isArray(content)) {
          text = content
            .filter((c) => c?.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text)
            .join('');
        }
        messages.push({ role: 'user', text });
      } else if (item?.type === 'agentMessage') {
        messages.push({ role: 'agent', text: typeof item.text === 'string' ? item.text : '' });
      }
    }
  }
  return messages;
}

/**
 * 只读读取一个 thread（thread/read，不抢写锁）。永不抛异常。
 * @param {{threadId: string, command?: string, args?: string[], timeoutMs?: number, spawnFn?: Function}} opts
 * @returns {Promise<{ok:true, threadId:string, messages:{role:string,text:string}[]} | {ok:false, code:string, reason:string}>}
 */
export function readThread(opts) {
  const {
    threadId,
    command = 'codex',
    args = ['app-server'],
    timeoutMs = 30000,
    spawnFn = spawn,
  } = opts ?? {};
  if (typeof threadId !== 'string' || threadId.length === 0) {
    return Promise.resolve({ ok: false, code: 'CODEX_READ_FAILED', reason: 'threadId is required' });
  }
  const requests =
    `${JSON.stringify(INIT_REQUEST)}\n` +
    `${JSON.stringify({ jsonrpc: '2.0', id: READ_ID, method: 'thread/read', params: { threadId, includeTurns: true } })}\n`;

  return new Promise((resolve) => {
    const argv = [command, ...args];
    let child;
    try {
      child = spawnFn(command, [...args], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        ok: false,
        code: 'CODEX_READ_FAILED',
        reason: error instanceof Error ? error.message : String(error),
        spawnError: spawnErrorOf(error, argv),
      });
      return;
    }

    let settled = false;
    let buffer = '';
    let stderr = '';
    const killChild = () => {
      try { child.kill(); } catch { /* 已退出 */ }
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      killChild();
      resolve(value);
    };
    const handleLine = (line) => {
      const text = line.trim();
      if (!text || settled) return;
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return; // 非 JSON 行忽略
      }
      // notification 无 id，跳过；只认 id===2 的响应。
      if (message?.id !== READ_ID) return;
      if (message.error) {
        const err = message.error;
        finish({
          ok: false,
          code: 'CODEX_RPC_ERROR',
          reason: typeof err === 'string' ? err : `${err.code ?? ''} ${err.message ?? JSON.stringify(err)}`.trim(),
        });
        return;
      }
      const messages = normalizeMessages(message.result);
      finish({ ok: true, threadId, messages });
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => finish({ ok: false, code: 'CODEX_TIMEOUT', reason: `no response within ${timeoutMs}ms` }), timeoutMs)
      : null;

    if (child.stdin) {
      // 对端不读 stdin 时别让 EPIPE 带崩调用方；stdin 保持打开等响应。
      child.stdin.on('error', () => {});
      try {
        child.stdin.write(requests);
      } catch (error) {
        finish({ ok: false, code: 'CODEX_READ_FAILED', reason: error instanceof Error ? error.message : String(error) });
        return;
      }
    }
    // 按 utf8 流式解码：管道把多字节字符切在 chunk 边界时，逐 chunk String() 会产出 U+FFFD。
    if (child.stderr) {
      child.stderr.setEncoding?.('utf8');
      child.stderr.on('data', (chunk) => { stderr += chunk; });
    }
    if (child.stdout) {
      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          handleLine(line);
        }
      });
    }
    child.on('error', (error) => {
      finish({
        ok: false,
        code: 'CODEX_READ_FAILED',
        reason: tail(`${error instanceof Error ? error.message : String(error)}\n${stderr}`),
        // 事件源在此：errno 直接取自 spawn error，不用字符串猜（#351）。
        spawnError: spawnErrorOf(error, argv),
      });
    });
    child.on('close', (code, signal) => {
      if (buffer.trim()) handleLine(buffer);
      if (!settled) {
        finish({
          ok: false,
          code: 'CODEX_READ_FAILED',
          reason: tail(`codex exited before reply (code=${code}, signal=${signal})\n${stderr}`),
        });
      }
    });
  });
}

/**
 * 给 thread 入队一条消息（codex queue）。用户文本只作为 argv 的单个元素传递，绝不拼进命令字符串。
 * @param {{threadId: string, message: string, command?: string, run?: Function, timeoutMs?: number}} opts
 * @returns {Promise<{ok:true, queuedId:string} | {ok:false, code:string, reason:string}>}
 */
export async function enqueueMessage(opts) {
  const {
    threadId,
    message,
    command = 'codex',
    run = runCommand,
    timeoutMs = 30000,
  } = opts ?? {};
  if (typeof threadId !== 'string' || threadId.length === 0) {
    throw new TypeError('enqueueMessage: threadId must be a non-empty string');
  }
  if (typeof message !== 'string' || message.length === 0) {
    throw new TypeError('enqueueMessage: message must be a non-empty string');
  }
  let result;
  try {
    result = await run([command, 'queue', '--thread', threadId, '--message', message], { timeoutMs });
  } catch (error) {
    return { ok: false, code: 'CODEX_ENQUEUE_FAILED', reason: tail(error instanceof Error ? error.message : String(error)) };
  }
  // runner 把 spawn 的 error 事件收成结构化字段（#351）：有就原样带上去，reason 不动。
  const spawnError = result?.spawnError
    ? spawnErrorOf({ code: result.spawnError.code, message: result.spawnError.message }, [command, 'queue', '--thread', threadId, '--message', message])
    : null;
  if (result?.timedOut) {
    return {
      ok: false,
      code: 'CODEX_TIMEOUT',
      reason: tail(`${result.stderr ?? ''}\n${result.stdout ?? ''}`),
      ...(spawnError ? { spawnError } : {}),
    };
  }
  if (result?.code !== 0) {
    return {
      ok: false,
      code: 'CODEX_ENQUEUE_FAILED',
      reason: tail(`${result?.stderr ?? ''}\n${result?.stdout ?? ''}`),
      ...(spawnError ? { spawnError } : {}),
    };
  }
  const match = String(result?.stdout ?? '').match(/Queued message (\S+) for thread/);
  if (!match) {
    return {
      ok: false,
      code: 'CODEX_ENQUEUE_FAILED',
      reason: tail(`no queued id in stdout\n${result?.stdout ?? ''}`),
    };
  }
  return { ok: true, queuedId: match[1] };
}
