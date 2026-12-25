import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readThread, enqueueMessage } from '../lib/codex-bridge.js';
import { runCommand } from '../lib/runner.js';

/** 假子进程：stdout/stderr 是 EventEmitter，stdin 记录写入。 */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  child.stdin = new EventEmitter();
  child.stdin.write = (chunk) => { child.written.push(String(chunk)); return true; };
  child.stdin.end = () => {};
  child.killed = 0;
  child.kill = () => { child.killed += 1; };
  return child;
}

const flush = () => new Promise((r) => setImmediate(r));

test('readThread 归一化 userMessage(多 text 片段) + agentMessage，并跳过 notification', async () => {
  let child;
  const spawnFn = (cmd, args, opts) => {
    assert.equal(cmd, 'codex');
    assert.deepEqual(args, ['app-server']);
    assert.equal(opts.shell, false);
    assert.equal(opts.windowsHide, true);
    assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'pipe']);
    child = fakeChild();
    return child;
  };
  const pending = readThread({ threadId: 'T1', spawnFn });
  await flush();
  assert.equal(child.written.length, 1);
  // 两条 JSON-RPC 一次写入，第二条是 thread/read
  const lines = child.written[0].trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].method, 'initialize');
  assert.equal(lines[0].id, 1);
  assert.equal(lines[1].method, 'thread/read');
  assert.equal(lines[1].id, 2);
  assert.deepEqual(lines[1].params, { threadId: 'T1', includeTurns: true });

  // 先来一条无 id 的 notification，再来 id===2 响应
  child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', method: 'thread/updated', params: {} }) + '\n');
  child.stdout.emit('data', JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    result: {
      thread: {
        turns: [
          {
            items: [
              { type: 'userMessage', content: [{ type: 'text', text: 'hello ' }, { type: 'image', url: 'x' }, { type: 'text', text: 'world' }] },
            ],
          },
          { items: [{ type: 'agentMessage', text: 'hi there' }] },
        ],
      },
    },
  }) + '\n');

  const res = await pending;
  assert.deepEqual(res, {
    ok: true,
    threadId: 'T1',
    messages: [
      { role: 'user', text: 'hello world' },
      { role: 'agent', text: 'hi there' },
    ],
  });
  assert.equal(child.killed, 1);
});

test('readThread 支持 result.turns 顶层形状', async () => {
  let child;
  const spawnFn = () => (child = fakeChild());
  const pending = readThread({ threadId: 'T2', spawnFn });
  await flush();
  child.stdout.emit('data', JSON.stringify({
    jsonrpc: '2.0', id: 2,
    result: { turns: [{ items: [{ type: 'agentMessage', text: 'only turns' }] }] },
  }) + '\n');
  const res = await pending;
  assert.deepEqual(res.messages, [{ role: 'agent', text: 'only turns' }]);
});

test('readThread 超时返回 CODEX_TIMEOUT 且 kill 子进程', async () => {
  let child;
  const spawnFn = () => (child = fakeChild());
  const res = await readThread({ threadId: 'T3', spawnFn, timeoutMs: 20 });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CODEX_TIMEOUT');
  assert.equal(child.killed, 1);
});

test('readThread 错误响应返回 CODEX_RPC_ERROR', async () => {
  let child;
  const spawnFn = () => (child = fakeChild());
  const pending = readThread({ threadId: 'T4', spawnFn });
  await flush();
  child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'not found' } }) + '\n');
  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CODEX_RPC_ERROR');
  assert.match(res.reason, /not found/);
});

test('readThread 无响应即退出返回 CODEX_READ_FAILED（含 stderr）', async () => {
  let child;
  const spawnFn = () => (child = fakeChild());
  const pending = readThread({ threadId: 'T5', spawnFn });
  await flush();
  child.stderr.emit('data', 'boom happened');
  child.emit('close', 1, null);
  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CODEX_READ_FAILED');
  assert.match(res.reason, /boom happened/);
});

test('enqueueMessage 传单个字符串元素 argv，解析 queuedId', async () => {
  const T = 'thread-123';
  const M = 'do it & echo HACKED | x "quoted" \'single\'';
  let seen = null;
  const fakeRun = async (argv, opts) => {
    seen = { argv, opts };
    return { code: 0, timedOut: false, stdout: `Queued message 550e8400-e29b-41d4-a716-446655440000 for thread ${T}\n`, stderr: '' };
  };
  const res = await enqueueMessage({ threadId: T, message: M, command: 'codex', run: fakeRun, timeoutMs: 1234 });
  assert.deepEqual(res, { ok: true, queuedId: '550e8400-e29b-41d4-a716-446655440000' });
  assert.deepEqual(seen.argv, ['codex', 'queue', '--thread', T, '--message', M]);
  assert.equal(seen.argv[5], M, '消息必须是单个 argv 元素，不可拆分');
  assert.equal(seen.opts.timeoutMs, 1234);
});

test('enqueueMessage 非 0 退出返回 CODEX_ENQUEUE_FAILED 且 reason 含 stderr 尾部', async () => {
  const fakeRun = async () => ({ code: 1, timedOut: false, stdout: '', stderr: 'active writer lock held' });
  const res = await enqueueMessage({ threadId: 'T', message: 'm', run: fakeRun });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CODEX_ENQUEUE_FAILED');
  assert.match(res.reason, /active writer lock held/);
});

test('enqueueMessage 超时返回 CODEX_TIMEOUT', async () => {
  const fakeRun = async () => ({ code: null, timedOut: true, stdout: '', stderr: 'slow' });
  const res = await enqueueMessage({ threadId: 'T', message: 'm', run: fakeRun });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CODEX_TIMEOUT');
});

test('enqueueMessage 空 threadId/message 抛 TypeError', async () => {
  await assert.rejects(() => enqueueMessage({ threadId: '', message: 'm' }), TypeError);
  await assert.rejects(() => enqueueMessage({ threadId: 'T', message: '' }), TypeError);
  await assert.rejects(() => enqueueMessage({ threadId: 'T', message: 123 }), TypeError);
  await assert.rejects(() => enqueueMessage({ threadId: 42, message: 'm' }), TypeError);
});

test('真实执行边界：runCommand shell:false 下含 & | 的消息逐字传出，不被解释', async () => {
  const M = 'hello & echo HACKED | x "q" \'s\'';
  const result = await runCommand([process.execPath, '-e', 'process.stdout.write(process.argv[1])', M]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, M);
});

test('readThread UTF-8 流式解码：真实子进程把「中」字节切在两次 write 之间，中文不损坏', async () => {
  // 模拟 app-server：把 id===2 响应中文本字节在中文字符「中」的三个字节中间拆成两次 write。
  const script = `
    const text = process.argv[1];
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { input += c; });
    process.stdin.on('end', () => {});
    // 等到收到 thread/read 行再回响应
    let sent = false;
    const timer = setInterval(() => {
      if (!sent && input.includes('"method":"thread/read"')) {
        sent = true;
        clearInterval(timer);
        const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { turns: [{ items: [{ type: 'userMessage', content: [{ type: 'text', text }] }] }] } }) + '\\n', 'utf8');
        const idx = payload.indexOf(Buffer.from('中', 'utf8'));
        if (idx < 0) { process.stdout.write(payload); process.exit(0); }
        // 在「中」的三个字节中间切开
        process.stdout.write(payload.subarray(0, idx + 1));
        setTimeout(() => { process.stdout.write(payload.subarray(idx + 1)); process.exit(0); }, 20);
      }
    }, 5);
  `;
  const expected = '中'.repeat(2000);
  const res = await readThread({
    threadId: 'T-utf8',
    spawnFn: (cmd, args, opts) => spawn(process.execPath, ['-e', script, expected], opts),
    timeoutMs: 5000,
  });
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.messages[0].text.length, expected.length);
  assert.equal(res.messages[0].text, expected);
  assert.ok(!res.messages[0].text.includes('\uFFFD'), '不应出现 U+FFFD 替换字符');
});

test('#351 真实执行边界：spawn 失败带结构化 spawnError（code=ENOENT），reason 保持原文', async () => {
  const missing = join(tmpdir(), 'concerto-definitely-missing-codex-351.exe');
  // 读侧：spawnFn 是真 spawn，只是可执行文件不存在 —— 事件源给出的 errno 才算证据。
  const read = await readThread({ threadId: 'T-1', command: missing, timeoutMs: 5000 });
  assert.equal(read.ok, false);
  assert.equal(read.spawnError?.code, 'ENOENT', JSON.stringify(read));
  assert.deepEqual(read.spawnError.argv, [missing, 'app-server']);
  assert.ok(read.spawnError.message.includes(missing), read.spawnError.message);

  // 写侧：走真 runner + 真 spawn（不注入 run），runner 把 error 事件收成 spawnError 透上来。
  const queued = await enqueueMessage({ threadId: 'T-1', message: 'hi', command: missing, timeoutMs: 5000 });
  assert.equal(queued.ok, false);
  assert.equal(queued.spawnError?.code, 'ENOENT', JSON.stringify(queued));
  assert.equal(queued.spawnError.argv[0], missing);
  assert.deepEqual(queued.spawnError.argv.slice(1), ['queue', '--thread', 'T-1', '--message', 'hi']);
  // reason 是 codex/runner 的原始报错，诊断文案不该混进来（改写发生在 adapter 的 hint，见 hub 测试）
  assert.ok(!queued.reason.includes('CONCERTO_CODEX_BIN'), queued.reason);
});

test('#351 spawn 成功时结果形状不变：不带 spawnError 键', async () => {
  const ok = await runCommand([process.execPath, '-e', 'process.stdout.write("ok")']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal('spawnError' in ok, false, '成功路径不该多出 spawnError 字段');
  const res = await enqueueMessage({
    threadId: 'T',
    message: 'm',
    command: process.execPath,
    run: async () => ({ code: 0, stdout: 'Queued message q-1 for thread T\n', stderr: '' }),
  });
  assert.deepEqual(res, { ok: true, queuedId: 'q-1' });
});
