import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub, codexAdapter, PATH_ARGS, resolveCodexCommand, wakeTextFor } from '../lib/concerto-hub.js';
import { writeSeat } from '../lib/concerto-seats.js';
import { createHubHttp } from '../lib/concerto-hub-http.js';
import {
  createHeadlessRun, headlessCapabilities, headlessPosthocHits, headlessRunContext, mergeHeadlessProvides,
  resetHeadlessPosthocHits,
} from '../lib/mcp.js';
import { assertProbe } from '../lib/test-probe.js';
import { probeGit } from '../lib/capability-probe.js';
import { opsAuditPath } from '../lib/session-roles.js';
import { OPS } from '../lib/ops.js';
import { workspacesFile } from '../lib/concerto-workspaces.js';
import { childEnv } from './helpers/coordinate-home.mjs';
import { OPS_NO_HOST, opsArgs } from './fixtures/ops-no-host.mjs';

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-hub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAdapter(overrides = {}) {
  const calls = { send: [], probe: [] };
  const adapter = {
    calls,
    async probe({ session }) {
      calls.probe.push(session.threadId);
      return 'idle';
    },
    // delivered:'started' 是 #389 之后「真唤醒」的唯一凭据：假适配器要明说自己真把对方跑起来了。
    async send({ session, wakeText }) {
      calls.send.push({ threadId: session.threadId, wakeText });
      return { ok: true, delivered: 'started', queuedId: 'q1' };
    },
    ...overrides,
  };
  return adapter;
}

// 可控时钟（poke 冷却/上限要按假时间走，不能真的等 60min）
function makeClock(startISO = '2026-12-28T00:00:00.000Z') {
  let ms = Date.parse(startISO);
  return {
    now: () => new Date(ms).toISOString(),
    advance: (deltaMs) => { ms += deltaMs; },
  };
}

// #389 的 codex 门铃台架：可控时钟 + 只回「入队成功」的 codex adapter（run 不真 spawn）
function wakeRig(t) {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const clock = makeClock();
  const calls = [];
  const adapter = codexAdapter({
    command: 'codex-bin',
    principal: 'codex',
    // 判活要让 probe 真的回 idle（不然 sessionStatus=unknown 根本不敲门铃）
    spawnFn: fakeCodexSpawn([
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, result: { thread: { turns: [] } } }),
    ]),
    run: async (argv) => {
      calls.push(argv);
      return { code: 0, stdout: 'Queued message q-1 for thread th-1\n', stderr: '' };
    },
  });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { codex: adapter }, now: clock.now });
  return { dir, ws, clock, calls, hub, mailboxFile: join(dir, 'hub', 'mailboxes', 'codex.json') };
}

// #391 的门铃台架：可控时钟 + 真回 delivered:'started' 的适配器 —— 冷却/预算按「真敲开」走
function sendRig(t) {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const clock = makeClock();
  const adapter = makeAdapter();
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: adapter }, now: clock.now });
  return { dir, ws, clock, adapter, hub, mailboxFile: join(dir, 'hub', 'mailboxes', 'alice.json') };
}

const readPokes = (mailboxFile) => JSON.parse(readFileSync(mailboxFile, 'utf8')).pokes;

/** 门铃坏了：只把信放进队列，不回 delivered:'started'（本机没有 drainer 的常态）。 */
const brokenSend = (counter) => async () => {
  if (counter) counter.n += 1;
  return { ok: true, delivered: 'queued', code: 'NO_DRAINER', reason: '本机没有 drainer（入队不等于已唤醒）' };
};

/** 门铃修好了：适配器明确回 delivered:'started'。 */
const workingSend = (counter) => async () => {
  if (counter) counter.n += 1;
  return { ok: true, delivered: 'started' };
};

async function spawnOne(hub, { workspace, kind = 'fake', mode = 'persistent', threadId = 't-1' } = {}) {
  const res = await hub.tools.session_spawn({ kind, mode, workspace, name: 'n', threadId }, 'alice');
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
}

// 假 codex 子进程：按脚本回一行 JSON 然后退出
function fakeCodexSpawn(lines) {
  return () => {
    const child = new EventEmitter();
    child.stdin = { write() {}, on() {} };
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    setImmediate(() => {
      for (const line of lines) child.stdout.emit('data', `${line}\n`);
      child.emit('close', 0, null);
    });
    return child;
  };
}

test('workspace whitelist rejects .. and prefix-similar dirs with zero side effects', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const evil = join(dir, 'workspace-evil');
  const adapter = makeAdapter();
  const hub = createHub({
    dir: join(dir, 'hub'),
    workspaces: [ws],
    adapters: { fake: adapter },
  });

  for (const target of [join(ws, '..', 'workspace-evil'), evil, join(ws, '..', 'outside')]) {
    const res = await hub.tools.session_spawn({ kind: 'fake', mode: 'persistent', workspace: target, threadId: 't' }, 'alice');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'WORKSPACE_NOT_ALLOWED');
  }
  assert.equal(adapter.calls.probe.length, 0);
  assert.equal(existsSync(join(dir, 'hub', 'sessions')), false, '越界被拒时不应落任何会话文件');
});

test('one_shot mode is rejected with zero side effects', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const adapter = makeAdapter();
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: adapter } });
  for (const mode of ['one_shot', 'nonsense']) {
    const res = await hub.tools.session_spawn({ kind: 'fake', mode, workspace: ws, threadId: 't' }, 'alice');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'MODE_NOT_SUPPORTED');
  }
  assert.equal(existsSync(join(dir, 'hub', 'sessions')), false, 'one_shot 被拒时不应落任何会话文件');
  assert.equal(adapter.calls.probe.length, 0);
});

test('unknown kind and missing threadId for codex persistent', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const hub = createHub({
    dir: join(dir, 'hub'),
    workspaces: [ws],
    adapters: { codex: codexAdapter({ spawnFn: () => { throw new Error('must not spawn'); } }) },
  });
  const unknown = await hub.tools.session_spawn({ kind: 'nope', mode: 'persistent', workspace: ws, threadId: 't' }, 'alice');
  assert.equal(unknown.code, 'ADAPTER_NOT_FOUND');
  const missing = await hub.tools.session_spawn({ kind: 'codex', mode: 'persistent', workspace: ws }, 'alice');
  assert.equal(missing.code, 'THREAD_ID_REQUIRED');
});

test('prototype-chain kind names are rejected as ADAPTER_NOT_FOUND with zero writes', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const store = join(dir, 'hub');
  const hub = createHub({ dir: store, workspaces: [ws], adapters: { fake: makeAdapter() } });
  for (const kind of ['constructor', 'toString', '__defineGetter__', 'hasOwnProperty']) {
    const res = await hub.tools.session_spawn({ kind, mode: 'persistent', workspace: ws }, 'alice');
    assert.equal(res.ok, false, `${kind} 应被拒`);
    assert.equal(res.code, 'ADAPTER_NOT_FOUND', `${kind}: ${JSON.stringify(res)}`);
  }
  assert.equal(existsSync(join(store, 'sessions')), false, '不应落盘任何会话');
});

test('identity arguments are forbidden on every tool', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: makeAdapter() } });
  const spawned = await spawnOne(hub, { workspace: ws });
  const addr = spawned.address;

  const cases = [
    ['session_list', { from: 'director' }],
    ['session_resolve', { address: addr, principal: 'director' }],
    ['session_spawn', { kind: 'fake', mode: 'persistent', workspace: ws, threadId: 't', caller: 'director' }],
    ['session_send', { address: addr, text: 'hi', by: 'director' }],
    ['session_inbox', { to: 'director' }],
    ['session_status', { address: addr, sender: 'director' }],
    ['session_close', { address: addr, from: 'director' }],
  ];
  for (const [name, args] of cases) {
    const res = await hub.tools[name](args, 'alice');
    assert.equal(res.ok, false, `${name} 应拒身份键`);
    assert.equal(res.code, 'IDENTITY_ARG_FORBIDDEN', `${name}: ${JSON.stringify(res)}`);
  }
});

test('send is idempotent per principal+key and wakes only once', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const adapter = makeAdapter();
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: adapter } });
  const { address } = await spawnOne(hub, { workspace: ws });

  const first = await hub.tools.session_send({ address, text: 'hello', idempotencyKey: 'k1' }, 'alice');
  assert.equal(first.ok, true);
  assert.equal(first.queued, true);
  assert.equal(first.awakened, true);
  assert.equal(first.duplicate, false);

  const second = await hub.tools.session_send({ address, text: 'hello', idempotencyKey: 'k1' }, 'alice');
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.messageId, first.messageId);
  assert.equal(second.awakened, false);

  assert.equal(adapter.calls.send.length, 1, '同 key 只应唤醒一次');
  const inbox = await hub.tools.session_inbox({}, 'alice');
  assert.equal(inbox.messages.length, 1, '同 key 只应落一封信');

  // 不同 principal 的同 key 不冲突
  const other = await hub.tools.session_send({ address, text: 'hello', idempotencyKey: 'k1' }, 'bob');
  assert.equal(other.duplicate, false);
  assert.equal(adapter.calls.send.length, 2);
});

test('mail goes to the session owner inbox; sender sees nothing in own inbox', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const adapter = makeAdapter();
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: adapter } });
  const { address } = await spawnOne(hub, { workspace: ws }); // spawned by alice
  const sent = await hub.tools.session_send({ address, text: 'from bob' }, 'bob');
  assert.equal(sent.ok, true);
  assert.equal(sent.mailbox.principal, 'alice');

  const aliceInbox = await hub.tools.session_inbox({}, 'alice');
  assert.equal(aliceInbox.messages.length, 1);
  assert.equal(aliceInbox.messages[0].from, 'bob');
  assert.equal(aliceInbox.messages[0].to, address);
  const bobInbox = await hub.tools.session_inbox({}, 'bob');
  assert.equal(bobInbox.messages.length, 0);
});

test('#350: 适配器声明 principal 时信落消费方信箱，登记方信箱为空', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const store = join(dir, 'hub');
  const adapter = makeAdapter({ principal: 'codex', requiresThreadId: true });
  const hub = createHub({ dir: store, workspaces: [ws], adapters: { codex: adapter } });
  // dsh（登记方）起了一个代 codex 收信的会话
  const spawned = await hub.tools.session_spawn(
    { kind: 'codex', mode: 'persistent', workspace: ws, threadId: 'th-1' },
    'dsh',
  );
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  assert.equal(spawned.session.owner, 'dsh');
  assert.equal(spawned.session.agent, 'codex');

  const sent = await hub.tools.session_send({ address: spawned.address, text: 'hi codex' }, 'dsh');
  assert.equal(sent.ok, true);
  assert.equal(sent.mailbox.principal, 'codex', '收件方应是消费方 codex');
  assert.equal(sent.awakened, true, '唤醒语义不变');

  const codexInbox = await hub.tools.session_inbox({}, 'codex');
  assert.equal(codexInbox.messages.length, 1);
  assert.equal(codexInbox.messages[0].from, 'dsh');
  assert.equal(codexInbox.messages[0].to, spawned.address);
  const dshInbox = await hub.tools.session_inbox({}, 'dsh');
  assert.equal(dshInbox.messages.length, 0, '信不该落进登记方自己的信箱');

  // 重启 hub 后（文件里存的 agent）仍投给 codex
  const hub2 = createHub({ dir: store, workspaces: [ws], adapters: { codex: makeAdapter({ principal: 'codex' }) } });
  const again = await hub2.tools.session_send({ address: spawned.address, text: 'after restart' }, 'dsh');
  assert.equal(again.mailbox.principal, 'codex');
  assert.equal((await hub2.tools.session_inbox({}, 'codex')).messages.length, 2);
});

test('#350: 未声明 principal 的适配器仍落 owner（旧行为）；显式 agent 可覆盖；非法 agent 拒', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: makeAdapter() } });

  // 回归保护：不声明 principal、也不给 agent → owner（#348 行为不变）
  const plain = await spawnOne(hub, { workspace: ws });
  assert.equal(plain.session.agent, 'alice');
  const toOwner = await hub.tools.session_send({ address: plain.address, text: 'owner mail' }, 'bob');
  assert.equal(toOwner.mailbox.principal, 'alice');

  // 三级回落的中档：显式 agent 覆盖 owner
  const explicit = await hub.tools.session_spawn(
    { kind: 'fake', mode: 'persistent', workspace: ws, threadId: 't-2', agent: 'codex' },
    'alice',
  );
  assert.equal(explicit.ok, true, JSON.stringify(explicit));
  const toAgent = await hub.tools.session_send({ address: explicit.address, text: 'agent mail' }, 'bob');
  assert.equal(toAgent.mailbox.principal, 'codex');
  assert.equal((await hub.tools.session_inbox({}, 'alice')).messages.length, 1, 'alice 只该有 owner 那封');

  // 非法 agent：拒绝且不落会话（不静默回落 owner，否则投错人）
  const sessionsBefore = (await hub.tools.session_list({})).sessions.length;
  for (const agent of ['bad\nname', 'x'.repeat(200), 42]) {
    const res = await hub.tools.session_spawn(
      { kind: 'fake', mode: 'persistent', workspace: ws, threadId: 't-3', agent },
      'alice',
    );
    assert.equal(res.ok, false, `agent=${JSON.stringify(agent)} 应被拒`);
    assert.equal(res.code, 'INVALID_AGENT', JSON.stringify(res));
  }
  assert.equal((await hub.tools.session_list({})).sessions.length, sessionsBefore, '被拒时不应落会话文件');
});

test('#350: 同 idempotencyKey 重发不重复入队，且仍落消费方信箱', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const adapter = makeAdapter({ principal: 'codex', requiresThreadId: true });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { codex: adapter } });
  const { address } = await hub.tools.session_spawn(
    { kind: 'codex', mode: 'persistent', workspace: ws, threadId: 'th-1' },
    'dsh',
  );

  const first = await hub.tools.session_send({ address, text: 'once', idempotencyKey: 'k1' }, 'dsh');
  assert.equal(first.duplicate, false);
  const second = await hub.tools.session_send({ address, text: 'once', idempotencyKey: 'k1' }, 'dsh');
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.messageId, first.messageId);
  assert.equal(second.awakened, false);
  assert.equal(second.mailbox.principal, 'codex');
  assert.equal(adapter.calls.send.length, 1, '同 key 只唤醒一次');

  const codexInbox = await hub.tools.session_inbox({}, 'codex');
  assert.equal(codexInbox.messages.length, 1, '同 key 只落一封');
  assert.equal(codexInbox.messages[0].id, first.messageId);
  assert.equal((await hub.tools.session_inbox({}, 'dsh')).messages.length, 0);
});

test('#350: 旧 session 文件没有 agent 时懒回落 owner，且不回写文件', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const store = join(dir, 'hub');
  // #349 及之前的会话形状：只有 owner，没有 agent
  mkdirSync(join(store, 'sessions'), { recursive: true });
  const address = 'agent://localhost/workspace/s-legacy';
  const legacyFile = join(store, 'sessions', 's-legacy.json');
  const legacy = {
    id: 's-legacy', address, kind: 'fake', mode: 'persistent', workspace: ws,
    name: null, threadId: 't-1', state: 'idle', owner: 'alice',
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  };
  writeFileSync(legacyFile, `${JSON.stringify(legacy, null, 2)}\n`);
  const before = readFileSync(legacyFile, 'utf8');

  const hub = createHub({ dir: store, workspaces: [ws], adapters: { fake: makeAdapter() } });
  assert.equal((await hub.tools.session_resolve({ address })).session.agent, undefined);
  const sent = await hub.tools.session_send({ address, text: 'legacy mail' }, 'bob');
  assert.equal(sent.ok, true);
  assert.equal(sent.mailbox.principal, 'alice', '没有 agent 的老会话仍落 owner');
  assert.equal((await hub.tools.session_inbox({}, 'alice')).messages.length, 1);
  assert.equal(readFileSync(legacyFile, 'utf8'), before, '懒回落只读推导，不回写 session 文件');
});

test('idempotency key is scoped to (principal, address, key): same key to another session is not swallowed', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: makeAdapter() } });
  const a = await spawnOne(hub, { workspace: ws });
  const b = await spawnOne(hub, { workspace: ws });
  const first = await hub.tools.session_send({ address: a.address, text: 'x', idempotencyKey: 'same' }, 'alice');
  const second = await hub.tools.session_send({ address: b.address, text: 'x', idempotencyKey: 'same' }, 'alice');
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, false);
  assert.notEqual(first.messageId, second.messageId);
  const inbox = await hub.tools.session_inbox({}, 'alice');
  assert.equal(inbox.messages.length, 2, '同 key 发给两个会话，两封都要落');
  // 同 address 同 key 才判 duplicate
  const again = await hub.tools.session_send({ address: a.address, text: 'x', idempotencyKey: 'same' }, 'alice');
  assert.equal(again.duplicate, true);
  assert.equal(again.messageId, first.messageId);
});

test('concurrent sends do not lose mail: A blocked on adapter.send, B still lands', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  let release;
  const gate = new Promise((r) => { release = r; });
  const calls = [];
  const adapter = makeAdapter({
    async send({ text }) {
      calls.push(text);
      if (text === 'A') await gate;
      return { ok: true };
    },
  });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: adapter } });
  const { address } = await spawnOne(hub, { workspace: ws });

  const aPromise = hub.tools.session_send({ address, text: 'A', idempotencyKey: 'ka' }, 'alice');
  // 等 A 真正进入 adapter.send（probe 是 async 的，让出若干轮）
  for (let i = 0; i < 20 && calls.length === 0; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1, 'A 应已进入 adapter.send');
  const bPromise = hub.tools.session_send({ address, text: 'B' }, 'alice');
  release();
  const [aRes, bRes] = await Promise.all([aPromise, bPromise]);
  assert.equal(aRes.ok, true);
  assert.equal(bRes.ok, true);
  assert.equal(aRes.duplicate, false);
  assert.equal(bRes.duplicate, false);
  const inbox = await hub.tools.session_inbox({}, 'alice');
  const texts = inbox.messages.map((m) => m.text).sort();
  assert.deepEqual(texts, ['A', 'B'], 'A 等待期间 B 的信不能被旧快照覆盖');
});

test('concurrent same-key sends: adapter.send called once, one message', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  let release;
  const gate = new Promise((r) => { release = r; });
  const sends = [];
  const adapter = makeAdapter({
    async send() { sends.push(1); await gate; return { ok: true }; },
  });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: adapter } });
  const { address } = await spawnOne(hub, { workspace: ws });

  const p1 = hub.tools.session_send({ address, text: 'same', idempotencyKey: 'k' }, 'alice');
  const p2 = hub.tools.session_send({ address, text: 'same', idempotencyKey: 'k' }, 'alice');
  await new Promise((r) => setTimeout(r, 10));
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(sends.length, 1, '同 key 并发只发一次 adapter.send');
  assert.equal([r1.duplicate, r2.duplicate].filter(Boolean).length, 1, '恰好一个是 duplicate');
  const inbox = await hub.tools.session_inbox({}, 'alice');
  assert.equal(inbox.messages.length, 1);
});

test('dead/unknown sessions queue without calling adapter.send; closed is rejected with zero side effects', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  for (const state of ['dead', 'unknown']) {
    const adapter = makeAdapter({ async probe() { return state; } });
    const hub = createHub({ dir: join(dir, `hub-${state}`), workspaces: [ws], adapters: { fake: adapter } });
    const { address } = await spawnOne(hub, { workspace: ws });
    const res = await hub.tools.session_send({ address, text: 'still queued' }, 'alice');
    assert.equal(res.ok, true);
    assert.equal(res.awakened, false, `${state} 不应唤醒`);
    assert.equal(res.queued, true);
    assert.equal(adapter.calls.send.length, 0, `${state} 不应调 adapter.send`);
    const inbox = await hub.tools.session_inbox({}, 'alice');
    assert.equal(inbox.messages.length, 1, `${state} 时信仍在信箱`);
  }

  const adapter = makeAdapter();
  const hub = createHub({ dir: join(dir, 'hub-closed'), workspaces: [ws], adapters: { fake: adapter } });
  const { address } = await spawnOne(hub, { workspace: ws });
  const closed = await hub.tools.session_close({ address });
  assert.equal(closed.session.state, 'closed');
  const send = await hub.tools.session_send({ address, text: 'nope' }, 'alice');
  assert.equal(send.ok, false);
  assert.equal(send.code, 'SESSION_CLOSED');
  assert.equal(adapter.calls.send.length, 0);
  const inbox = await hub.tools.session_inbox({}, 'alice');
  assert.equal(inbox.messages.length, 0, 'closed 会话零副作用，不应落信');
  const status = await hub.tools.session_status({ address });
  assert.equal(status.ok, true);
  assert.equal(status.alive, false);
});

test('status alive comes from adapter.probe', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  let state = 'idle';
  const adapter = makeAdapter({ async probe() { return state; } });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: adapter } });
  const { address } = await spawnOne(hub, { workspace: ws });
  const idle = await hub.tools.session_status({ address });
  assert.equal(idle.alive, true);
  state = 'dead';
  const dead = await hub.tools.session_status({ address });
  assert.equal(dead.alive, false);
});

test('restart hub (same dir) still resolves sessions and inbox', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const store = join(dir, 'hub');
  const adapter = makeAdapter();
  const hub1 = createHub({ dir: store, workspaces: [ws], adapters: { fake: adapter } });
  const { address } = await spawnOne(hub1, { workspace: ws });
  await hub1.tools.session_send({ address, text: 'persist me', idempotencyKey: 'k' }, 'alice');

  const hub2 = createHub({ dir: store, workspaces: [ws], adapters: { fake: makeAdapter() } });
  const resolved = await hub2.tools.session_resolve({ address });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.session.address, address);
  const inbox = await hub2.tools.session_inbox({}, 'alice');
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].text, 'persist me');
  const dup = await hub2.tools.session_send({ address, text: 'persist me', idempotencyKey: 'k' }, 'alice');
  assert.equal(dup.duplicate, true);
  assert.equal(dup.messageId, inbox.messages[0].id);
});

test('HTTP: auth, initialize -> tools/list -> tools/call, token never echoed', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const store = join(dir, 'hub');
  const token = ['hub', 'tok', '1'].join('-');
  let toolCalls = 0;
  const adapter = makeAdapter({
    async probe() { toolCalls += 1; return 'idle'; },
    async send() { return { ok: true, delivered: 'started' }; },
  });
  const hub = createHub({ dir: store, workspaces: [ws], adapters: { fake: adapter } });
  const http = createHubHttp({ hub, clients: { [token]: 'alice' }, host: '127.0.0.1', port: 0 });
  const url = await http.listen();
  t.after(() => http.close());
  const endpoint = `${url}/mcp`;
  assert.equal(http.url, url);

  // 无 token / 错 token：401 且不调用工具
  const noAuth = await fetch(endpoint, { method: 'POST', body: '{}' });
  assert.equal(noAuth.status, 401);
  const badAuth = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}-wrong` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_list', arguments: {} } }),
  });
  assert.equal(badAuth.status, 401);
  assert.equal(toolCalls, 0);
  const badAuthBody = await badAuth.text();
  assert.equal(badAuthBody.includes(token), false);
  assert.equal((await noAuth.text()).includes(token), false);

  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const call = async (method, params, id = 1) => {
    const res = await fetch(endpoint, {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    return { res, text: await res.text() };
  };

  const init = await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.res.status, 200);
  const firstSid = init.res.headers.get('mcp-session-id');
  assert.ok(firstSid, 'initialize 应带 Mcp-Session-Id');
  // 大小写不敏感的 Bearer（RFC 7235）
  const lower = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }),
  });
  assert.equal(lower.status, 200);
  assert.equal(lower.headers.get('mcp-session-id'), firstSid, '所有 POST 响应头共用同一个 Mcp-Session-Id');
  const initBody = JSON.parse(init.text);
  assert.equal(initBody.result.serverInfo.name, 'concerto-hub');
  assert.ok(initBody.result.capabilities.tools);

  const notified = await fetch(endpoint, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notified.status, 202);
  assert.equal(await notified.text(), '');

  const listed = await call('tools/list', {});
  const tools = JSON.parse(listed.text).result.tools;
  const names = tools.map((x) => x.name);
  for (const want of ['session_spawn', 'session_send', 'session_inbox', 'session_list', 'session_resolve', 'session_status', 'session_close']) {
    assert.ok(names.includes(want), `tools/list 缺 ${want}`);
  }

  const spawned = await call('tools/call', { name: 'session_spawn', arguments: { kind: 'fake', mode: 'persistent', workspace: ws, threadId: 't-1' } }, 2);
  const spawnOut = JSON.parse(JSON.parse(spawned.text).result.content[0].text);
  assert.equal(spawnOut.ok, true);
  assert.equal(spawnOut.address.startsWith('agent://localhost/'), true);

  const sent = await call('tools/call', { name: 'session_send', arguments: { address: spawnOut.address, text: 'over http' } }, 3);
  const sentOut = JSON.parse(JSON.parse(sent.text).result.content[0].text);
  assert.equal(sentOut.ok, true);
  assert.equal(sentOut.awakened, true);

  const inbox = await call('tools/call', { name: 'session_inbox', arguments: {} }, 4);
  const inboxOut = JSON.parse(JSON.parse(inbox.text).result.content[0].text);
  assert.equal(inboxOut.ok, true);
  assert.equal(inboxOut.messages.length, 1);
  assert.equal(inboxOut.messages[0].text, 'over http');
  assert.equal(inboxOut.principal, 'alice');

  // 身份键伪造经 HTTP 也拒
  const forged = await call('tools/call', { name: 'session_inbox', arguments: { to: 'director' } }, 5);
  const forgedOut = JSON.parse(JSON.parse(forged.text).result.content[0].text);
  assert.equal(forgedOut.code, 'IDENTITY_ARG_FORBIDDEN');

  // 未知 method -> -32601；GET /mcp -> 405
  const unknown = await call('no/such/method', {}, 6);
  assert.equal(JSON.parse(unknown.text).error.code, -32601);
  const getRes = await fetch(endpoint, { method: 'GET', headers });
  assert.equal(getRes.status, 405);

  // 响应体不含 token
  for (const text of [init.text, listed.text, spawned.text, sent.text, inbox.text, forged.text, unknown.text]) {
    assert.equal(text.includes(token), false);
  }
});

test('HTTP: prototype tool names return TOOL_NOT_FOUND, not 500', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const token = ['hub', 'tok', '4'].join('-');
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: makeAdapter() } });
  const http = createHubHttp({ hub, clients: { [token]: 'alice' } });
  const url = await http.listen();
  t.after(() => http.close());
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  for (const name of ['constructor', 'toString', '__defineGetter__', 'no_such_tool']) {
    const res = await fetch(`${url}/mcp`, {
      method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: {} } }),
    });
    assert.equal(res.status, 200, `${name} 不应 500`);
    const body = await res.json();
    assert.equal(body.result.isError, true, `${name} 应标 isError`);
    const out = JSON.parse(body.result.content[0].text);
    assert.equal(out.code, 'TOOL_NOT_FOUND', `${name}: ${JSON.stringify(out)}`);
  }
  // server 仍活着
  const alive = await fetch(`${url}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' }) });
  assert.equal(alive.status, 200);
});

test('HTTP: body over 1MB gets 413 and server stays up', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const token = ['hub', 'tok', '5'].join('-');
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: makeAdapter() } });
  const http = createHubHttp({ hub, clients: { [token]: 'alice' } });
  const url = await http.listen();
  t.after(() => http.close());
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(1100000) });
  const res = await fetch(`${url}/mcp`, { method: 'POST', headers, body: big });
  assert.equal(res.status, 413);
  // 连接仍可用
  const alive = await fetch(`${url}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) });
  assert.equal(alive.status, 200);
});

test('HTTP: malformed JSON -> 400 parse error and server stays up', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const token = ['hub', 'tok', '2'].join('-');
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: makeAdapter() } });
  const http = createHubHttp({ hub, clients: { [token]: 'alice' } });
  const url = await http.listen();
  t.after(() => http.close());

  const bad = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{not json',
  });
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.error.code, -32700);

  const alive = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(alive.status, 200);
  assert.deepEqual((await alive.json()).result, {});
});

test('HTTP: non-loopback bind refused without allowRemote or clients', async (t) => {
  const dir = makeTmp(t);
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [], adapters: {} });
  const token = ['hub', 'tok', '3'].join('-');
  const http1 = createHubHttp({ hub, clients: { [token]: 'alice' }, host: '0.0.0.0' });
  await assert.rejects(http1.listen(), /REMOTE_NOT_ALLOWED/);
  const http2 = createHubHttp({ hub, clients: {}, host: '0.0.0.0', allowRemote: true });
  await assert.rejects(http2.listen(), /REMOTE_NOT_ALLOWED/);
});

test('codexAdapter: probe maps readThread outcomes; send uses enqueueMessage argv', async () => {
  const okSpawn = fakeCodexSpawn([
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, result: { thread: { turns: [] } } }),
  ]);
  const rpcErrSpawn = fakeCodexSpawn([
    JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -1, message: 'no such thread' } }),
  ]);
  const session = { threadId: 'th-1' };

  const fromSpawn = (spawnFn, extra = {}) => codexAdapter({ spawnFn, ...extra });
  assert.equal(await fromSpawn(okSpawn).probe({ session }), 'idle');
  assert.equal(await fromSpawn(rpcErrSpawn).probe({ session }), 'dead');
  // 立即退出的子进程 = 读失败 -> CODEX_READ_FAILED -> 诊断对象（#351），不再是光秃秃的 'unknown'
  const exitSpawn = fakeCodexSpawn([]);
  const exited = await fromSpawn(exitSpawn).probe({ session });
  assert.equal(exited.alive, false, JSON.stringify(exited));
  assert.match(exited.reason, /exited before reply/);
  // 超时 -> 诊断对象（子进程不回复也不退出）
  const hangingSpawn = () => {
    const child = new EventEmitter();
    child.stdin = { write() {}, on() {} };
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    return child;
  };
  const hung = await fromSpawn(hangingSpawn, { timeoutMs: 20 }).probe({ session });
  assert.equal(hung.alive, false, JSON.stringify(hung));
  assert.match(hung.reason, /no response within 20ms/);

  const seen = [];
  const adapter = codexAdapter({
    command: 'codex-bin',
    run: async (argv) => {
      seen.push(argv);
      return { code: 0, stdout: 'Queued message q-42 for thread th-1\n' };
    },
  });
  const sent = await adapter.send({ session, wakeText: 'wake: 有新信' });
  assert.equal(sent.ok, true);
  assert.equal(sent.queuedId, 'q-42');
  // 只入队（#389）：本机没有 drainer，别把「进了队列」报成「已唤醒」
  assert.equal(sent.delivered, 'queued');
  assert.deepEqual(seen[0], ['codex-bin', 'queue', '--thread', 'th-1', '--message', 'wake: 有新信']);

  const missing = await adapter.send({ session: { threadId: null }, wakeText: 'x' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'THREAD_ID_REQUIRED');
});

test('resolveCodexCommand: 显式 > CONCERTO_CODEX_BIN > PATH > 已知目录 > 回落', () => {
  const w = (...p) => win32.join(...p);
  // 显式命令：不查盘
  const explicit = resolveCodexCommand({ command: 'my-codex', exists: () => { throw new Error('must not probe'); } });
  assert.deepEqual(explicit, { command: 'my-codex', tried: [] });

  // CONCERTO_CODEX_BIN 命中
  const envBin = w('C:\\', 'opt', 'codex.exe');
  assert.deepEqual(
    resolveCodexCommand({
      env: { CONCERTO_CODEX_BIN: envBin, PATH: '' },
      platform: 'win32',
      exists: (p) => p === envBin,
    }),
    { command: envBin, tried: [envBin] },
  );
  // env 指向不存在的路径 -> 继续往下找 PATH
  const pathBin = w('C:\\', 'bin', 'codex.exe');
  assert.equal(
    resolveCodexCommand({
      env: { CONCERTO_CODEX_BIN: w('C:\\', 'nope', 'codex.exe'), PATH: w('C:\\', 'bin') },
      platform: 'win32',
      exists: (p) => p === pathBin,
    }).command,
    pathBin,
  );

  // PATH 命中：win32 找 codex.exe，其它平台找 codex
  const secondBin = w('C:\\', 'b', 'codex.exe');
  assert.equal(
    resolveCodexCommand({
      env: { PATH: `${w('C:\\', 'a')};${w('C:\\', 'b')}` },
      platform: 'win32',
      exists: (p) => p === secondBin,
    }).command,
    secondBin,
  );
  assert.equal(
    resolveCodexCommand({
      env: { PATH: '/usr/bin:/opt/bin' },
      platform: 'linux',
      exists: (p) => p === posix.join('/opt/bin', 'codex'),
    }).command,
    '/opt/bin/codex',
  );

  // 都找不到 -> 回落 'codex'（真正 spawn 时才会 ENOENT，文案由 adapter 补）
  assert.deepEqual(
    resolveCodexCommand({ env: { PATH: '' }, platform: 'linux', exists: () => false }),
    { command: 'codex', tried: [] },
  );
});

test('resolveCodexCommand: win32 已知目录取 mtime 最新的版本', (t) => {
  const localAppData = makeTmp(t);
  const base = join(localAppData, 'OpenAI', 'Codex', 'bin');
  const oldExe = join(base, 'aaa-old', 'codex.exe');
  const newExe = join(base, 'zzz-new', 'codex.exe');
  mkdirSync(join(base, 'aaa-old'), { recursive: true });
  mkdirSync(join(base, 'zzz-new'), { recursive: true });
  writeFileSync(oldExe, '');
  writeFileSync(newExe, '');
  const past = new Date(Date.now() - 86400000);
  utimesSync(oldExe, past, past);

  const found = resolveCodexCommand({ env: { PATH: '', LOCALAPPDATA: localAppData }, platform: 'win32' });
  assert.equal(found.command, newExe);
  // 非 win32 不走这条路径
  const linux = resolveCodexCommand({ env: { PATH: '', LOCALAPPDATA: localAppData }, platform: 'linux', exists: () => false });
  assert.equal(linux.command, 'codex');
});

test('codexAdapter: 用解析出的命令且 ENOENT 文案带查过路径与 CONCERTO_CODEX_BIN', async (t) => {
  const dir = makeTmp(t);
  const resolvedBin = join(dir, 'codex.exe');
  writeFileSync(resolvedBin, '');
  const seen = [];
  const adapter = codexAdapter({
    env: { CONCERTO_CODEX_BIN: resolvedBin, PATH: '', LOCALAPPDATA: dir },
    platform: 'win32',
    run: async (argv) => {
      seen.push(argv);
      // runner 的真实形状：spawn 失败时带结构化 errno（#351）
      return { code: null, stdout: '', stderr: `spawn ${argv[0]} ENOENT`, spawnError: { code: 'ENOENT', message: `spawn ${argv[0]} ENOENT` } };
    },
  });
  const res = await adapter.send({ session: { threadId: 'th-1' }, wakeText: 'wake: 有新信' });
  assert.equal(seen[0][0], resolvedBin);
  assert.equal(res.ok, false);
  // reason 保留原始报错；诊断（查过哪些路径、怎么显式指定）只作为 hint 附加
  assert.match(res.reason, /ENOENT/);
  assert.ok(res.hint.includes(resolvedBin), res.hint);
  assert.match(res.hint, /CONCERTO_CODEX_BIN/);
  // 最常见的那种 ENOENT（PATH 里只有 npm 的 codex.cmd）也要在文案里被点名
  assert.match(res.hint, /\.cmd/, '诊断必须提 shell 包装不被 spawn(shell:false) 接受');
});

test('changelog fragment exists with list line', () => {
  const text = readFileSync(new URL('../changelog.d/348.md', import.meta.url), 'utf8');
  assert.ok(text.split('\n').some((line) => line.startsWith('- ')));
});

test('#351 spawn 诊断按事件源判：stderr 里出现 ENOENT 字样但无 spawnError 时不改写成「找不到可执行文件」', async (t) => {
  const dir = makeTmp(t);
  const bin = join(dir, 'codex.exe');
  writeFileSync(bin, '');
  const adapter = codexAdapter({
    command: bin,
    platform: 'win32',
    run: async () => ({ code: 1, stdout: '', stderr: 'thread abc not found: ENOENT (rollout missing)' }),
  });
  const res = await adapter.send({ session: { threadId: 'th-1' }, wakeText: 'wake: 有新信' });
  assert.equal(res.ok, false);
  // codex 自己的报错原样留下，不被当成 spawn 失败去拼「查过哪些路径」
  assert.match(res.reason, /rollout missing/);
  assert.equal('hint' in res, false, JSON.stringify(res));
});

test('#351 probe 失败回 {alive:false, reason}，session_status 透出 reason', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const adapter = makeAdapter({
    async probe() { return { alive: false, reason: 'thread/read 超时（30000ms）' }; },
  });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: adapter } });
  const { address } = await spawnOne(hub, { workspace: ws });
  const status = await hub.tools.session_status({ address });
  assert.equal(status.ok, true);
  assert.equal(status.alive, false);
  assert.equal(status.probe, 'unknown', '判不了就是 unknown，不谎称 dead');
  assert.equal(status.reason, 'thread/read 超时（30000ms）');

  // 诊断对象不唤醒、仍落信箱（与 unknown 同口径）
  await hub.tools.session_send({ address, text: 'queue anyway' }, 'alice');
  assert.equal(adapter.calls.send.length, 0);
  assert.equal((await hub.tools.session_inbox({}, 'alice')).messages.length, 1);

  // codexAdapter 真实失败路径也回诊断对象：command 指向不存在的 exe
  const missing = join(dir, 'no-such-codex.exe');
  const codex = codexAdapter({ command: missing, platform: 'win32', timeoutMs: 2000 });
  const probed = await codex.probe({ session: { threadId: 'th-1' } });
  assert.equal(probed.alive, false, JSON.stringify(probed));
  assert.match(probed.reason, /CONCERTO_CODEX_BIN/);
});

test('#353 唤醒失败的诊断收进嵌套 wakeError，顶层不带 code/reason/hint', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const adapter = makeAdapter({
    async send() {
      return { ok: false, code: 'CODEX_CMD_NOT_EXECUTABLE', reason: 'codex.cmd 不是可执行文件', hint: '改用 codex.exe 或 --codex-bin' };
    },
  });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { fake: adapter } });
  const { address } = await spawnOne(hub, { workspace: ws });
  const res = await hub.tools.session_send({ address, text: 'hi' }, 'alice');
  assert.equal(res.ok, true, '信已落信箱：投递本身成功，失败的是唤醒');
  assert.equal(res.awakened, false);
  assert.equal(res.wakeError.code, 'CODEX_CMD_NOT_EXECUTABLE');
  assert.equal(res.wakeError.reason, 'codex.cmd 不是可执行文件');
  assert.equal(res.wakeError.hint, '改用 codex.exe 或 --codex-bin');
  // 顶层不再出现 fail() 的键名：ok:true 的回执不该长得像失败
  for (const k of ['code', 'reason', 'hint']) {
    assert.equal(k in res, false, `${k} 不该在成功回执的顶层：${JSON.stringify(res)}`);
  }

  // 适配器抛异常也要带 reason，不吞成裸 awakened:false
  const thrower = makeAdapter({ async send() { throw new Error('queue 进程被杀'); } });
  const hub2 = createHub({ dir: join(dir, 'hub2'), workspaces: [ws], adapters: { fake: thrower } });
  const { address: addr2 } = await spawnOne(hub2, { workspace: ws });
  const res2 = await hub2.tools.session_send({ address: addr2, text: 'hi' }, 'alice');
  assert.equal(res2.awakened, false);
  assert.equal(res2.wakeError.code, 'AWAKEN_FAILED');
  assert.equal(res2.wakeError.reason, 'queue 进程被杀');

  // 成功路径连 wakeError 这个键都不该出现
  const hub3 = createHub({ dir: join(dir, 'hub3'), workspaces: [ws], adapters: { fake: makeAdapter() } });
  const { address: addr3 } = await spawnOne(hub3, { workspace: ws });
  const ok = await hub3.tools.session_send({ address: addr3, text: 'hi' }, 'alice');
  assert.equal(ok.awakened, true);
  for (const k of ['code', 'reason', 'hint', 'wakeError']) {
    assert.equal(k in ok, false, `${k} 不该出现在成功回执：${JSON.stringify(ok)}`);
  }
});

test('#353 判不活（unknown）不调 adapter.send：回执无 wakeError，诊断只在 session_status.reason', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const cmdPath = join(dir, 'codex.cmd');
  writeFileSync(cmdPath, '@echo off\r\n');
  let sent = 0;
  const adapter = codexAdapter({
    command: cmdPath,
    platform: 'win32',
    run: async () => { sent += 1; return { code: 0, stdout: 'Queued message q-1 for thread th-1\n', stderr: '' }; },
  });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { codex: adapter } });
  const { address } = await spawnOne(hub, { workspace: ws, kind: 'codex', threadId: 'th-1' });
  const res = await hub.tools.session_send({ address, text: 'hi' }, 'alice');
  assert.equal(res.ok, true);
  assert.equal(res.queued, true, '信仍落信箱');
  assert.equal(res.awakened, false);
  assert.equal(res.sessionStatus, 'unknown');
  // probe 判不活时根本不调 adapter.send，也就没有唤醒失败可报（文档 8.4 形状③）
  assert.equal('wakeError' in res, false, JSON.stringify(res));
  assert.equal(sent, 0, 'unknown 不唤醒');
  const status = await hub.tools.session_status({ address });
  assert.equal(status.probe, 'unknown');
  assert.match(status.reason, /codex\.cmd/, JSON.stringify(status));
});

test('#351 agent 校验先于优先级：声明了 principal 的适配器也拒非法 agent', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  const adapter = makeAdapter({ principal: 'codex', requiresThreadId: true });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { codex: adapter } });
  for (const agent of ['bad\nname', 'x'.repeat(200), 42]) {
    const res = await hub.tools.session_spawn(
      { kind: 'codex', mode: 'persistent', workspace: ws, threadId: 'th-1', agent },
      'dsh',
    );
    // 改前：适配器声明了 principal -> 直接返回 declared，入参 agent 从不校验，这里会 ok:true
    assert.equal(res.ok, false, `agent=${JSON.stringify(agent)} 应被拒，实得 ${JSON.stringify(res)}`);
    assert.equal(res.code, 'INVALID_AGENT');
  }
  assert.equal((await hub.tools.session_list({})).sessions.length, 0, '被拒时不该落会话文件');
  // 合法 agent 仍按「声明优先」回落
  const ok = await hub.tools.session_spawn(
    { kind: 'codex', mode: 'persistent', workspace: ws, threadId: 'th-1', agent: 'bob' },
    'dsh',
  );
  assert.equal(ok.session.agent, 'codex');
});

test('#351 信箱锁按收件方键控（不是调用方）：不同主体的并发投递不丢信', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  // send 期间 await 让出：锁若按调用方（principal）键控，alice/bob 会同时读到同一份旧快照
  const adapter = makeAdapter({
    principal: 'codex',
    requiresThreadId: true,
    async send() { await new Promise((r) => setTimeout(r, 30)); return { ok: true }; },
  });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: { codex: adapter } });
  const a = await hub.tools.session_spawn({ kind: 'codex', mode: 'persistent', workspace: ws, threadId: 'th-a' }, 'alice');
  const b = await hub.tools.session_spawn({ kind: 'codex', mode: 'persistent', workspace: ws, threadId: 'th-b' }, 'bob');
  // 两个会话同属收件方 codex：并发投递必须串行读-改-写
  await Promise.all([
    hub.tools.session_send({ address: a.address, text: 'from alice' }, 'alice'),
    hub.tools.session_send({ address: b.address, text: 'from bob' }, 'bob'),
  ]);
  const inbox = await hub.tools.session_inbox({}, 'codex');
  assert.equal(inbox.messages.length, 2, JSON.stringify(inbox.messages));
  assert.deepEqual(inbox.messages.map((m) => m.from).sort(), ['alice', 'bob']);

  // 参数名与文件头口径（改名 + 例外说明是这单的契约，机器守着别回退）
  const src = readFileSync(new URL('../lib/concerto-hub.js', import.meta.url), 'utf8');
  assert.match(src, /function withMailboxLock\(recipient, fn\)/);
  assert.match(src, /唯一例外：`session_spawn` 的 `agent` 字段/);
});

test('#351 win32 .cmd/.ps1 边界：明确拒绝并给 reason，不假装可执行', async (t) => {
  const dir = makeTmp(t);
  const cmdPath = join(dir, 'codex.cmd');
  writeFileSync(cmdPath, '@echo off\r\n');
  let spawned = 0;
  const adapter = codexAdapter({
    command: cmdPath,
    platform: 'win32',
    spawnFn: () => { spawned += 1; throw new Error('不该走到 spawn'); },
    run: async () => { spawned += 1; return { code: 0, stdout: '', stderr: '' }; },
  });
  const sent = await adapter.send({ session: { threadId: 'th-1' }, wakeText: 'wake: 有新信' });
  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'CODEX_CMD_NOT_EXECUTABLE');
  assert.match(sent.reason, /codex\.cmd/);
  assert.match(sent.reason, /codex\.exe/);
  const probed = await adapter.probe({ session: { threadId: 'th-1' } });
  assert.equal(probed.alive, false);
  assert.equal(probed.reason, sent.reason);
  assert.equal(spawned, 0, '拒绝必须发生在 spawn 之前');

  // 非 win32 不按脚本包装处理（.cmd 在 Linux 上只是个文件名）
  const posixAdapter = codexAdapter({
    command: '/opt/codex',
    platform: 'linux',
    run: async () => ({ code: 0, stdout: 'Queued message q-9 for thread th-1\n', stderr: '' }),
  });
  assert.equal((await posixAdapter.send({ session: { threadId: 'th-1' }, wakeText: 'x' })).ok, true);
});

test('#389 ① 门铃只发短口令：--message 含 msgId、不含正文、<200 字', async (t) => {
  const { ws, hub, calls } = wakeRig(t);
  const { address } = await spawnOne(hub, { workspace: ws, kind: 'codex', threadId: 'th-1' });
  const body = `正文不该进队列：${'很长的正文。'.repeat(40)}结尾标记`;
  const res = await hub.tools.session_send({ address, text: body }, 'alice');
  assert.equal(calls.length, 1, '应真调一次 adapter.send');
  const argv = calls[0];
  const wake = argv[argv.indexOf('--message') + 1];
  assert.equal(argv[0], 'codex-bin');
  assert.ok(wake.includes(res.messageId), `口令必须带 msgId：${wake}`);
  assert.equal(wake.includes('结尾标记'), false, `口令不该搬运正文：${wake}`);
  assert.ok(wake.length < 200, `口令要短，实得 ${wake.length} 字`);
  // 纯函数口径：msgId 进、正文不进
  const direct = wakeTextFor({ id: 'm-77', text: body });
  assert.ok(direct.includes('m-77') && !direct.includes('结尾标记'), direct);
});

test('#389 ② 只入队不谎报唤醒：awakened:false + queuedOnly:true + wakeError.code=NO_DRAINER', async (t) => {
  const { ws, hub } = wakeRig(t);
  const { address } = await spawnOne(hub, { workspace: ws, kind: 'codex', threadId: 'th-1' });
  const res = await hub.tools.session_send({ address, text: '正文留在信箱里' }, 'alice');
  assert.equal(res.ok, true);
  assert.equal(res.queued, true, '信已落信箱');
  assert.equal(res.queuedOnly, true);
  assert.equal(res.awakened, false, '入队成功不等于已唤醒');
  assert.equal(res.wakeError.code, 'NO_DRAINER');
  assert.equal(res.sessionStatus, 'idle');
  // 正文没进队列，但确实还在信箱里（口令短 ≠ 信丢了）
  const inbox = await hub.tools.session_inbox({}, 'codex');
  assert.equal(inbox.messages[0].text, '正文留在信箱里');
});

test('#389 ③ 冷却期内重复投递不再敲 adapter，冷却期满才放行', async (t) => {
  const { ws, hub, adapter, clock } = sendRig(t);
  const { address } = await spawnOne(hub, { workspace: ws });
  const first = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(adapter.calls.send.length, 1);
  assert.equal(first.awakened, true, '冷却只跟真敲开的那次走');

  clock.advance(60_000); // 1min < 第 1 次之后的 5min 冷却
  const second = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(second.duplicate, true);
  assert.equal(second.messageId, first.messageId);
  assert.equal(adapter.calls.send.length, 1, '冷却期内第二次不调 adapter');
  assert.equal(second.awakened, false);
  assert.equal(second.queuedOnly, true);
  assert.equal(second.wakeError.code, 'POKE_COOLDOWN');

  clock.advance(4 * 60_000 + 1); // 累计 5min01s，过了第 1 次之后的冷却
  const third = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(adapter.calls.send.length, 2, '冷却期满后允许再戳一次');
  assert.equal(third.duplicate, true);
});

test('#389 ④ 戳满 4 次后账本 exhausted，之后不再调 adapter', async (t) => {
  const { ws, hub, adapter, clock, mailboxFile } = sendRig(t);
  const { address } = await spawnOne(hub, { workspace: ws });
  const first = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(adapter.calls.send.length, 1);
  // 冷却 1→5min、2→15min、3→60min：每次等满再投，恰好放行第 2/3/4 次
  for (const waitMs of [5 * 60_000, 15 * 60_000, 60 * 60_000]) {
    clock.advance(waitMs);
    const again = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
    assert.equal(again.messageId, first.messageId);
  }
  assert.equal(adapter.calls.send.length, 4, '第 1–4 次每次都真戳');
  const entry = readPokes(mailboxFile)[first.messageId];
  assert.equal(entry.pokeCount, 4);
  assert.equal(entry.exhausted, true, '第 4 次之后账本要标 exhausted');
  assert.equal(entry.failCount, undefined, '四次都敲开了，不该有失败计数');

  clock.advance(61 * 60_000); // 就算冷却早已过，也不该再戳
  const stopped = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(adapter.calls.send.length, 4, 'exhausted 之后不该再调 adapter');
  assert.equal(stopped.awakened, false);
  assert.equal(stopped.wakeError.code, 'POKE_EXHAUSTED');
});

test('#389 ⑤ session_inbox 读即 ack：账本落 ackedAt，已读的信不再戳', async (t) => {
  const { ws, hub, adapter, clock, mailboxFile } = sendRig(t);
  const { address } = await spawnOne(hub, { workspace: ws });
  const first = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(readPokes(mailboxFile)[first.messageId].ackedAt, undefined);

  const inbox = await hub.tools.session_inbox({}, 'alice');
  assert.equal(inbox.messages.length, 1);
  const entry = readPokes(mailboxFile)[first.messageId];
  assert.ok(entry.ackedAt, '读后账本必须记 ackedAt');
  assert.equal(entry.pokeCount, 1, 'ack 不该抹掉戳过的次数');

  clock.advance(200 * 60_000);
  const again = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(adapter.calls.send.length, 1, '已读的信不再戳');
  assert.equal(again.wakeError.code, 'ALREADY_ACKED');
});

test('#391 ⑥ 门铃失败不消耗预算但同样冷却：修好之后同一封信仍能戳（failCount 与 pokeCount 分开记）', async (t) => {
  const { ws, hub, adapter, clock, mailboxFile } = sendRig(t);
  const { address } = await spawnOne(hub, { workspace: ws });
  const counter = { n: 0 };
  adapter.send = brokenSend(counter);

  const broken = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(broken.awakened, false);
  assert.equal(broken.wakeError.code, 'NO_DRAINER');
  let entry = readPokes(mailboxFile)[broken.messageId];
  assert.equal(entry.failCount, 1, '失败要单独计数');
  assert.equal(entry.pokeCount ?? 0, 0, '失败不许烧戳的次数');
  assert.equal(entry.lastError.code, 'NO_DRAINER', '账本要留当次失败码（回执发出去后只剩它能回答为什么敲不开）');
  assert.ok(entry.lastFailAt, '失败要留冷却起点：失败也冷却，不许拿成功时间当唯一时钟');

  // 门铃坏着时的同一时刻重投：冷却挡住 —— 不许对着坏门铃连敲。
  const tooSoon = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(counter.n, 1, '冷却期内失败重投不许再调 adapter.send');
  assert.equal(tooSoon.messageId, broken.messageId);
  assert.equal(tooSoon.awakened, false);
  assert.equal(tooSoon.wakeError.code, 'POKE_COOLDOWN');

  // 修好门铃 + 冷却到期：同一封信再投，必须真的再敲一次（首戳失败没烧掉预算）。
  adapter.send = workingSend(counter);
  clock.advance(5 * 60_000 + 1);
  const fixed = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(fixed.duplicate, true);
  assert.equal(fixed.awakened, true, '修好之后必须还能戳，不能被「首戳失败」记成 exhausted');
  assert.equal(counter.n, 2, '第二次必须真调 adapter.send');
  entry = readPokes(mailboxFile)[fixed.messageId];
  assert.equal(entry.pokeCount, 1);
  assert.equal(entry.failCount, undefined, '成功一次即清零：failCount 数的是连续失败，不是病史');
  assert.equal(entry.failedOut, undefined);
  assert.ok(entry.lastFailAt, 'lastFailAt 作为病史保留（但它不参与 failedOut 判定）');
  assert.equal(entry.exhausted, undefined);
});

test('#391 ⑦ 门铃连坏 5 次才 POKE_FAILED_OUT：与「戳够了」POKE_EXHAUSTED 分开', async (t) => {
  const { ws, hub, adapter, clock, mailboxFile } = sendRig(t);
  const { address } = await spawnOne(hub, { workspace: ws });
  const counter = { n: 0 };
  adapter.send = brokenSend(counter);

  const first = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  for (let i = 0; i < 4; i += 1) {
    clock.advance(5 * 60_000 + 1); // 失败也冷却：等满第 1 档（一次都没敲开过）再来
    const again = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
    assert.equal(again.messageId, first.messageId);
    assert.equal(again.awakened, false);
    assert.equal(again.wakeError.code, 'NO_DRAINER', `第 ${i + 2} 次仍应是门铃坏，不该被冷却挡住`);
  }
  assert.equal(counter.n, 5, '五次都要真敲（失败不消耗预算，所以没有被冷却挡住）');
  const entry = readPokes(mailboxFile)[first.messageId];
  assert.equal(entry.failCount, 5);
  assert.equal(entry.lastError.code, 'NO_DRAINER');
  assert.equal(entry.failedOut, true, '连坏 5 次要标 failedOut');
  assert.equal(entry.pokeCount ?? 0, 0, '一次都没敲开，预算一分没花');

  clock.advance(5 * 60_000 + 1);
  const stopped = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(stopped.wakeError.code, 'POKE_FAILED_OUT');
  assert.equal(counter.n, 5, '坏透之后不再敲门铃');
});

test('#391 ⑩ 成功一次即清零失败链：4 败 + 1 成 + 1 败 不该被判成 POKE_FAILED_OUT', async (t) => {
  const { ws, hub, adapter, clock, mailboxFile } = sendRig(t);
  const { address } = await spawnOne(hub, { workspace: ws });
  const counter = { n: 0 };
  adapter.send = brokenSend(counter);

  const first = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  for (let i = 0; i < 3; i += 1) {
    clock.advance(5 * 60_000 + 1);
    await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  }
  assert.equal(readPokes(mailboxFile)[first.messageId].failCount, 4);

  // 门铃修好一次：连续失败链就此断掉
  adapter.send = workingSend(counter);
  clock.advance(5 * 60_000 + 1);
  const fixed = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(fixed.awakened, true);
  assert.equal(readPokes(mailboxFile)[first.messageId].failCount, undefined, '成功要清零连续失败计数');

  // 再坏一次：只该重新记 1 次失败；按「累计」口径这里会永久 POKE_FAILED_OUT
  adapter.send = brokenSend(counter);
  clock.advance(5 * 60_000 + 1);
  const relapsed = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(relapsed.awakened, false);
  assert.equal(relapsed.wakeError.code, 'NO_DRAINER', `一次新失败不该被判成门铃坏透：${JSON.stringify(relapsed.wakeError)}`);
  const entry = readPokes(mailboxFile)[first.messageId];
  assert.equal(entry.failCount, 1, '失败计数从成功之后重新起算');
  assert.equal(entry.failedOut, undefined);
  assert.equal(entry.pokeCount, 1, '成功那一次真占了预算，后来这次失败不许动它');
});

test('#391 ⑧ 慢 send 期间 session_inbox 不被堵：锁只包信箱快照（<200ms，实测墙钟）', async (t) => {
  const { ws, hub, adapter } = sendRig(t);
  const { address } = await spawnOne(hub, { workspace: ws });
  let release;
  const gate = new Promise((r) => { release = r; });
  let entered;
  const enteredP = new Promise((r) => { entered = r; });
  // send 桩挂到 release() 为止（本身不设上限）：旧实现里这段时间全握着 withMailboxLock，session_inbox 只能排队等
  adapter.send = async () => { entered(); await gate; return { ok: true, delivered: 'started' }; };

  const pending = hub.tools.session_send({ address, text: 'slow send' }, 'alice');
  await enteredP;
  const startedAt = performance.now();
  // 有界等待（#394）：这条用例钉的是「锁不许包住 adapter.send」。锁一旦被扩回去，inbox 就永不返回，
  // 失败形态会变成整片 shard 挂到外部超时被杀（同片其它文件的结果一起丢，报错也只说超时、不指向这条用例）。
  // 所以这里给它 2s 上限：回归时是一条 2s 内可命名的红。
  let inboxTimer;
  const inbox = await Promise.race([
    hub.tools.session_inbox({}, 'alice'),
    new Promise((_, reject) => {
      inboxTimer = setTimeout(
        () => reject(new Error(`慢 send 期间 session_inbox 2000ms 内没返回：send 还在飞（桩未 release），信箱锁又被 adapter.send 包住了（锁只许包信箱快照），实测 ${(performance.now() - startedAt).toFixed(0)}ms`)),
        2000,
      );
      inboxTimer.unref?.();
    }),
  ]).finally(() => clearTimeout(inboxTimer));
  const elapsedMs = performance.now() - startedAt;
  assert.equal(inbox.messages.length, 1, '信在锁外就已落信箱');
  assert.ok(elapsedMs < 200, `慢 send 期间 session_inbox 必须 <200ms 返回，实测 ${elapsedMs.toFixed(1)}ms`);

  release();
  const sent = await pending;
  assert.equal(sent.awakened, true);
});

test('#391 ⑨ 重复投递重跑 probe：不复用首投缓存的 idle（死会话不白敲门铃）', async (t) => {
  const { ws, hub, adapter, clock } = sendRig(t);
  const { address } = await spawnOne(hub, { workspace: ws });
  const calls = adapter.calls;
  // 首投没敲开（预算不花）；失败也冷却，所以第二次投递要等满第 1 档才会真走到敲门铃那一步
  adapter.send = async () => ({ ok: true, delivered: 'queued', code: 'NO_DRAINER', reason: '本机没有 drainer' });
  const first = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(first.sessionStatus, 'idle');
  assert.equal(calls.probe.length, 1);
  clock.advance(5 * 60_000 + 1);

  // 会话死了：首投缓存里的那句 idle 是过去式
  adapter.probe = async () => { calls.probe.push('dead'); return 'dead'; };
  const sendCounter = { n: 0 };
  adapter.send = workingSend(sendCounter);
  const again = await hub.tools.session_send({ address, text: 'hi', idempotencyKey: 'k' }, 'alice');
  assert.equal(calls.probe.length, 2, '重复投递必须重新探活');
  assert.equal(again.sessionStatus, 'dead', '回执要报现探的状态，不是缓存');
  assert.equal(again.duplicate, true);
  assert.equal(sendCounter.n, 0, '判不活就不敲 — 缓存里的 idle 会让这里白敲一次');
});

test('#351/#353 docs: Codex 接入一节含 config.toml、--approve-for-me、--codex-agent、CONCERTO_CODEX_BIN、三种回执形状', () => {
  const doc = readFileSync(new URL('../docs/mcp-a2a-design.md', import.meta.url), 'utf8');
  assert.match(doc, /## 八、Codex 接入/);
  assert.match(doc, /\[mcp_servers\.concerto\]/);
  // #386：token 走 Codex 原生 `bearer_token_env_var`（配置里只有环境变量名，值不落盘）。
  // 手写 `Authorization` 头只在对比句里作为旧写法保留，并且必须写明它会明文落盘。
  assert.match(doc, /bearer_token_env_var = "CONCERTO_HUB_TOKEN"/);
  assert.match(doc, /\[mcp_servers\.concerto\.http_headers\] Authorization = "Bearer <TOKEN>"/);
  assert.match(doc, /明文落盘/);
  assert.match(doc, /--approve-for-me/);
  assert.match(doc, /--codex-agent/);
  assert.match(doc, /CONCERTO_CODEX_BIN/);
  assert.match(doc, /"principal": "codex"/);
  // 回执出口文档化（#353）：三种可达形状，唤醒诊断在嵌套 wakeError 里
  assert.match(doc, /"wakeError": \{ "code": "CODEX_CMD_NOT_EXECUTABLE"/);
  assert.ok(doc.includes('`ok:true` 只表示信已落信箱；`awakened:false` 不等于投递失败'), '必须写清 ok 与 awakened 的口径');
  assert.ok(doc.includes('桌面 GUI 里这个批准是**弹窗**'), '8.3 必须写清 GUI 是弹窗审批');
});

// ---- #420：hub 的 /mcp 挂上 OPS 全表（会话 7 件 + `lib/ops.js` 全表，条数现算）----

const SESSION_TOOLS = ['session_spawn', 'session_send', 'session_inbox', 'session_list', 'session_resolve', 'session_status', 'session_close'];

// 无宿主降级面：每条 op 在「空工作区 + 最小合规参数」下的 ok/code/source。
// 表与输入表都搬进 test/fixtures/ops-no-host.mjs（#470），docs §九 也按它对齐。

// 走真的 HTTP 面（不是直接调 hub.tools）：验收要的是 Codex 那条路能到 OPS 面。
async function opsRig(t) {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  mkdirSync(ws, { recursive: true });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: {} });
  const http = createHubHttp({ hub, clients: { tok: 'alice' }, host: '127.0.0.1', port: 0 });
  const url = await http.listen();
  t.after(() => http.close());
  const headers = { authorization: 'Bearer tok', 'content-type': 'application/json' };
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(`${url}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: (id += 1), method, params }) });
    return JSON.parse(await res.text());
  };
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  const call = async (name, args) => {
    const body = await rpc('tools/call', { name, arguments: args });
    const text = body.result?.content?.[0]?.text;
    return { isError: body.result?.isError === true, out: text ? JSON.parse(text) : null, body };
  };
  const list = async () => (await rpc('tools/list', {})).result.tools;
  return { ws, hub, url, call, list };
}

test('#420 hub 的 tools/list = 会话 7 件 + OPS 全表，每个 op 都经 tools/call 可达', async (t) => {
  const { call, list } = await opsRig(t);
  const tools = await list();
  assert.equal(tools.length, SESSION_TOOLS.length + OPS.length, `tools/list 条数应 = 7 + ${OPS.length}`);
  const names = tools.map((x) => x.name);
  for (const want of [...SESSION_TOOLS, ...OPS.map((op) => op.name)]) {
    assert.ok(names.includes(want), `tools/list 缺 ${want}`);
  }
  for (const spec of tools) assert.equal(spec.inputSchema?.type, 'object', `${spec.name} 缺 inputSchema`);

  // 会话面行为一字不改：session_list 仍回会话清单
  const sessions = await call('session_list', {});
  assert.equal(sessions.isError, false);
  assert.deepEqual(sessions.out.sessions, [], '空 hub 的 session_list 仍是空清单');

  // OPS 面：一个都不许再回 TOOL_NOT_FOUND（业务失败是另一回事，回包必须是 op 自己的）
  for (const op of OPS) {
    const { out } = await call(op.name, {});
    assert.notEqual(out?.code, 'TOOL_NOT_FOUND', `${op.name} 仍被判成未知工具`);
    assert.equal(typeof (out?.text ?? out?.report), 'string', `${op.name} 没回文本`);
  }
});

test(`#420 无宿主降级面：${OPS.length} op 的 ok/code/source 与 docs §九 的表一致`, async (t) => {
  const { ws, call } = await opsRig(t);
  const args = opsArgs(ws);
  // A4-3：git.write 走实测。本机有 git（本套件本就要求，capability-probe 的 git 用例同样依赖）→ merge 过闸；
  // 没装 git 的机器退回 CAPS_MISSING/precheck 的旧期望。
  const gitOk = (await probeGit({})).ok === true;
  const expected = gitOk ? OPS_NO_HOST : { ...OPS_NO_HOST, merge: { ok: false, code: 'CAPS_MISSING', source: 'precheck' } };
  const actual = {};
  for (const op of OPS) {
    const { out } = await call(op.name, args[op.name] ?? {});
    actual[op.name] = { ok: out?.ok !== false, code: out?.code ?? null, source: out?.data?.source ?? null };
  }
  assert.deepEqual(actual, expected);
  // 27 条分两类写（#470）：① 有意换码的两条单独断言；② 其余原码不变。
  assert.deepEqual(actual.merge,
    gitOk ? { ok: false, code: 'NO_ISSUE', source: null } : { ok: false, code: 'CAPS_MISSING', source: 'precheck' },
    'merge 有 git 时过闸落业务失败 NO_ISSUE；无 git 仍 CAPS_MISSING/precheck');
  assert.deepEqual(actual.pr, { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' }, 'pr 有意换码：NOT_A_REPO → HOST_DEPS_MISSING');
  const PRECHECK_SAME_CODE = ['submit', 'dispatch', 'cancel', 'autoMerge', 'publish', 'linkRemote', 'watch', 'rule', 'messenger'];
  for (const name of PRECHECK_SAME_CODE) {
    assert.equal(actual[name].ok, false, `${name} 被闸拦下却还 ok:true`);
    assert.equal(actual[name].code, 'HOST_DEPS_MISSING', `${name} 的码应保持 HOST_DEPS_MISSING`);
    assert.equal(actual[name].source, 'precheck', `${name} 应由前置闸拦下（不再走旧 posthoc 回填）`);
  }
  const moved = new Set(['merge', 'pr', ...PRECHECK_SAME_CODE]);
  for (const op of OPS) {
    if (moved.has(op.name)) continue;
    assert.equal(actual[op.name].code, OPS_NO_HOST[op.name].code, `${op.name} 的 code 与无宿主表不符`);
    assert.notEqual(actual[op.name].source, 'precheck', `${op.name} 不该被前置闸拦下`);
    assert.notEqual(actual[op.name].source, 'posthoc', `${op.name} 不该走旧 posthoc 兜底`);
  }

  const doc = readFileSync(new URL('../docs/mcp-a2a-design.md', import.meta.url), 'utf8');
  assert.match(doc, /## 九、无宿主降级面（MCP 侧）/);
  for (const op of OPS) {
    const row = doc.split('\n').find((line) => line.startsWith(`| \`${op.name}\` |`));
    assert.ok(row, `docs §九 缺 ${op.name} 那一行`);
    assert.ok(row.includes(expected[op.name].code ?? '—'), `${op.name} 行的 code 与实测不符：${row}`);
  }
});

// ---- #488 A4-3：hub 面 provides 实测键 vs 声明类键 + posthoc 计数 -------------------

test('#488 C12 有探针的键走实测：本机有 git 时 hub merge 的 missing 不含 git.write', async (t) => {
  const git = await probeGit({});
  if (git.ok !== true) return t.skip('本机没有 git：C12 跳过');
  const { ws, call } = await opsRig(t);
  const { out } = await call('merge', { id: '1' });
  const missing = out?.data?.missing ?? [];
  assert.equal(missing.includes('git.write'), false, `merge 的 missing 仍含 git.write：${JSON.stringify(missing)}`);
  assert.notEqual(out?.code, 'CAPS_MISSING', `merge 仍被能力闸按 git.write 拦下：${JSON.stringify(out)}`);
  assert.notEqual(out?.data?.source, 'precheck', 'merge 不该再由前置闸拦下');

  // 直接看本次 provides：有探针的键是实测值，声明类键仍是 false
  const provides = await headlessCapabilities(ws);
  assert.equal(provides['git.write']?.ok, true, `git.write 应实测为 true：${JSON.stringify(provides['git.write'])}`);
  assert.equal(provides['host.concerto']?.ok, false, 'host.concerto 必须仍是声明类 false');
  assert.equal(provides['host.subagents']?.ok, false, 'host.subagents 是 host.* 声明类键，不许被 sandbox 探针覆盖');
});

test('#488 C13 posthoc 命中计数（正控 + 归零）：兜底真能动，hub 夹具一整轮后仍为 0', async (t) => {
  const { ws, call } = await opsRig(t);
  const args = opsArgs(ws);
  // 正控：stub opRegistry 回一条 is-not-a-function 失败，走 lib/mcp.js 真实的 posthoc 兜底分支
  const run = createHeadlessRun(ws, {
    opRegistry: { run: async () => ({ ok: false, text: 'stub: ensureConcerto is not a function', data: {} }) },
  });
  const result = await assertProbe('headless posthoc 命中计数', { reset: resetHeadlessPosthocHits, read: headlessPosthocHits }, {
    control: async () => {
      const out = await run({ name: 'dispatch', args: {}, work: ws });
      assert.equal(out?.data?.code, 'HOST_DEPS_MISSING');
      assert.equal(out?.data?.source, 'posthoc');
    },
    cases: [{
      label: 'hub 夹具一整轮（OPS 全表 + hostOnly 转投递）',
      run: async () => {
        for (const op of OPS) await call(op.name, args[op.name] ?? {});
        // hostOnly 转投递路径（带 toSeat）：无论投递成没成，都不许落到 posthoc 兜底
        await call('dispatch', { ...args.dispatch, toSeat: 'lead:no-such-repo' });
        await call('cancel', { ...args.cancel, toSeat: 'lead:no-such-repo' });
      },
      expect: 0,
    }],
  });
  assert.ok(result.control > 0, `posthoc 正控读数应 > 0：${result.control}`);
});

test('#488 C14 host.* 守卫：实测里的 host.subagents ok:true 也不许覆盖声明类键', () => {
  const merged = mergeHeadlessProvides({
    'host.subagents': { ok: true, detail: '假实测：四方法齐备' },
    'git.write': { ok: true, detail: 'git rev-parse 通过' },
  });
  assert.equal(merged['host.subagents']?.ok, false, 'host.* 声明类键被实测覆盖了：守卫没生效');
  assert.equal(merged['host.subagents']?.detail, '无宿主：宿主依赖未注入');
  assert.deepEqual(merged['git.write'], { ok: true, detail: 'git rev-parse 通过' }, '非 host.* 的实测键应被合并');
});

test('#488 反证：无探针的声明类键不被实测改掉，dispatch 仍是 HOST_DEPS_MISSING / precheck', async (t) => {
  const { ws, call } = await opsRig(t);
  const args = opsArgs(ws);
  const { out } = await call('dispatch', args.dispatch);
  assert.equal(out?.ok, false);
  assert.equal(out?.code, 'HOST_DEPS_MISSING');
  assert.equal(out?.data?.source, 'precheck');
  const missing = out?.data?.missing ?? [];
  assert.ok(missing.includes('host.concerto'), `missing 应含 host.concerto：${JSON.stringify(missing)}`);
  // host.subagents 虽有 sandbox 探针，但属 host.* 声明类键：实测不许把它改成 true，也不许变成 unprobed
  assert.ok(missing.includes('host.subagents'), `missing 应含 host.subagents：${JSON.stringify(missing)}`);
  assert.equal((out?.data?.unprobed ?? []).length, 0, `声明类键应是显式 false，不该判成 unprobed：${JSON.stringify(out?.data?.unprobed)}`);
});

test('#487 闸拒回执带 route / seatHint / hint（C4–C7，hub 面）', async (t) => {
  const { ws, call } = await opsRig(t);
  const args = opsArgs(ws);

  // C4 dispatch：hostOnly → seat，missing 含 host.subagents；空席位目录 seatHint=null
  const dispatch = await call('dispatch', args.dispatch);
  assert.equal(dispatch.out?.data?.code, 'HOST_DEPS_MISSING');
  assert.equal(dispatch.out?.data?.route, 'seat');
  assert.ok(dispatch.out?.data?.missing.includes('host.subagents'), 'missing 应含 host.subagents');
  assert.equal(dispatch.out?.data?.seatHint, null, '没有席位文件时 seatHint 为 null');
  assert.match(dispatch.out?.data?.hint ?? '', /本机暂无 active 席位/);

  // C5 pr：route identity，missing 含 host.identity 与 host.github
  const pr = await call('pr', args.pr);
  assert.equal(pr.out?.data?.code, 'HOST_DEPS_MISSING');
  assert.equal(pr.out?.data?.route, 'identity');
  assert.ok(pr.out?.data?.missing.includes('host.identity'), 'missing 应含 host.identity');
  assert.ok(pr.out?.data?.missing.includes('host.github'), 'missing 应含 host.github');
  assert.equal(pr.out?.data?.seatHint, null);
  assert.match(pr.out?.data?.hint ?? '', /会话身份/);

  // C6 merge：route env。本机有 git 时 git.write 已被 A4-3 实测通过 → 过闸落业务失败 NO_ISSUE；
  // 无 git 时仍是 CAPS_MISSING，missing 深等 ['git.write']，route=env、hint 带「未实测」
  const merge = await call('merge', args.merge);
  if ((await probeGit({})).ok === true) {
    assert.equal(merge.out?.data?.code, 'NO_ISSUE');
  } else {
    assert.equal(merge.out?.data?.code, 'CAPS_MISSING');
    assert.deepEqual(merge.out?.data?.missing, ['git.write']);
    assert.equal(merge.out?.data?.route, 'env');
    assert.match(merge.out?.data?.hint ?? '', /未实测/);
  }

  // C7 messenger：hostOnly → seat，missing 深等 ['host.sessions']
  const messenger = await call('messenger', args.messenger);
  assert.equal(messenger.out?.data?.code, 'HOST_DEPS_MISSING');
  assert.deepEqual(messenger.out?.data?.missing, ['host.sessions']);
  assert.equal(messenger.out?.data?.route, 'seat');

  // seatHint 指到 active + incumbent 的席位（席位存储根 <ws>/.Concerto/hub）
  await writeSeat(join(ws, '.Concerto', 'hub'), 'lead:s', {
    state: 'active',
    incumbent: { host: 'h', sessionId: 's1' },
    acceptedOps: ['dispatch'],
  });
  const again = await call('dispatch', args.dispatch);
  assert.equal(again.out?.data?.route, 'seat');
  assert.equal(again.out?.data?.seatHint, 'lead:s');
  assert.match(again.out?.data?.hint ?? '', /toSeat=lead:s/);
});

// ---- #421：路径类入参收口 + 状态目录 -------------------------------------------

test('#421 路径类入参统一过白名单：白名单外的 authorize/unauthorize 被拒且清单字节不变', async (t) => {
  const { ws, call } = await opsRig(t);
  const outside = makeTmp(t);            // 与 ws 并列的另一个目录：白名单外
  const file = workspacesFile();
  const before = existsSync(file) ? readFileSync(file) : null;

  for (const op of ['authorize', 'unauthorize']) {
    const { out } = await call(op, { dir: outside });
    assert.equal(out?.code, 'WORKSPACE_NOT_ALLOWED', `${op} 的 dir 越界却放行了：${JSON.stringify(out)}`);
  }
  const after = existsSync(file) ? readFileSync(file) : null;
  assert.deepEqual(after, before, `workspaces.json 被白名单外的 dir 写脏了（${file}）`);

  // 白名单内照旧放行：收口不是把 authorize 关掉
  const ok = await call('authorize', { dir: ws });
  assert.equal(ok.out?.ok, true, `白名单内 authorize 应仍可用：${JSON.stringify(ok.out)}`);
});

test('#421 PATH_ARGS 覆盖 OPS 里所有路径类入参（漏登记即红）', () => {
  const PATHISH = new Set(['work', 'dir', 'cwd', 'path']);
  assert.deepEqual(Object.keys(PATH_ARGS).sort(), OPS.map((op) => op.name).sort(), 'PATH_ARGS 的 op 集合应与 OPS 一致');
  for (const op of OPS) {
    const declared = new Set(PATH_ARGS[op.name] ?? []);
    for (const p of op.params) {
      if (PATHISH.has(p)) assert.ok(declared.has(p), `${op.name}.${p} 是路径类入参却没登记进 PATH_ARGS`);
    }
    for (const p of declared) assert.ok(op.params.includes(p), `${op.name}.${p} 登记进 PATH_ARGS 但 op.params 里没有`);
  }
  assert.deepEqual(PATH_ARGS.authorize, ['dir']);
  assert.deepEqual(PATH_ARGS.messenger, ['work', 'dir'], 'messenger 两个路径类入参都要覆盖');
});

test('#421 hub 默认状态目录在 <workspace>/.Concerto/hub，仓库根不留未跟踪文件', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'repo');
  mkdirSync(ws, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: ws, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(ws, '.gitignore'), '.Concerto/\n');
  git('add', '-A');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');

  // 起真的入口脚本（不是 createHub 直调）：污染仓库根的是这个脚本的默认值。
  const script = fileURLToPath(new URL('../scripts/concerto-hub.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, '--workspace', ws, '--client', 'tok:alice'], {
    env: childEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  const url = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`hub 没起来：${buf}`)), 20000);
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      const m = buf.match(/listening on (http:\/\/\S+)\/mcp/);
      if (!m) return;
      clearTimeout(timer);
      resolve(m[1]);
    });
    child.stderr.on('data', (chunk) => { buf += String(chunk); });
    child.on('exit', (code) => reject(new Error(`hub 提前退出（${code}）：${buf}`)));
  });

  const rpc = async (method, params) => {
    const res = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return JSON.parse(await res.text());
  };
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  // 真写一次会话，状态目录必须真的被用上（不然「git status 干净」等于没测）
  const spawned = await rpc('tools/call', { name: 'session_spawn', arguments: { kind: 'codex', threadId: 'th-1', workspace: ws } });
  const out = JSON.parse(spawned.result.content[0].text);
  assert.equal(out.ok, true, `session_spawn 失败：${JSON.stringify(out)}`);

  assert.ok(existsSync(join(ws, '.Concerto', 'hub', 'sessions')), '状态目录应在 <workspace>/.Concerto/hub/sessions');
  assert.equal(git('status', '--porcelain').trim(), '', 'hub 起来后仓库根不许多出未跟踪文件');
});

// ---- #423：外部调用的 principal 进 OPS 上下文（只作留痕名，不给身份权）----------

/** 读回今天的 OPS 审计流水（没有文件 = 还没记过）。 */
function readOpsAudit() {
  const file = opsAuditPath();
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('#423 hub 的 principal 落成 op 上下文的 agent.name，且不带 id', () => {
  const withWho = headlessRunContext('/w', 'alice');
  assert.deepEqual(withWho.exec, { agent: { name: 'alice' } });
  assert.equal('agent' in withWho, false, '身份只落 exec.agent：顶层再放一份就是第二个事实源（op 只解构 exec）');
  assert.equal('id' in withWho.exec.agent, false, 'principal 不许落成 agent.id —— 那会撞上 marks 里按 session id 记的角色');

  // 没有连接主体时上下文与改前一致（stdio 面/本地 CLI 没有 principal）
  assert.deepEqual(headlessRunContext('/w'), { dir: '/w', exec: {} });
});

test('#423 外部宿主调一次 op 就在流水里留一行 actor，并记下调的是哪条单', async (t) => {
  const { call } = await opsRig(t); // 连接主体固定 alice（见 opsRig 的 clients）
  const before = readOpsAudit().length;
  const res = await call('set', { id: '9', title: '审计用' });
  assert.equal(res.out?.ok, true, `set 应成功：${JSON.stringify(res.out)}`);
  const added = readOpsAudit().slice(before);
  const row = added.find((r) => r.op === 'set' && r.actor === 'alice');
  assert.ok(row, `流水里应有一条 actor=alice 的 set：${JSON.stringify(added)}`);
  assert.equal(row.ok, true);
  assert.equal(row.code, null);
  // 「alice 在某个 work 上调过 set」不够：调的是哪条单必须查得到
  assert.equal(row.target, '9', `流水缺目标单号：${JSON.stringify(row)}`);
  assert.equal('target' in row, true, 'target 键不许省 —— 字段集稳定才 grep 得动');
});

test('#423 入口前置拒绝也落流水：work 越白名单的那次调用有 code=WORKSPACE_NOT_ALLOWED 的行', async (t) => {
  const { call } = await opsRig(t); // 白名单只有 opsRig 的 ws
  const outside = makeTmp(t);     // 与 ws 并列的另一个目录 = work_root 外
  const before = readOpsAudit().length;
  const res = await call('issues', { work: outside });
  assert.equal(res.out?.code, 'WORKSPACE_NOT_ALLOWED', `越界应先被入口拒掉：${JSON.stringify(res.out)}`);
  const added = readOpsAudit().slice(before);
  const row = added.find((r) => r.op === 'issues' && r.actor === 'alice');
  assert.ok(row, `前置拒绝也必须留痕（这正是最可疑的那类调用）：${JSON.stringify(added)}`);
  assert.equal(row.ok, false);
  assert.equal(row.code, 'WORKSPACE_NOT_ALLOWED');
  assert.equal(row.target, null, '没有目标的 op 写 null，不省键');
});

test('#423 没有连接主体就一行都不记（stdio 面／宿主内路径）', async (t) => {
  const dir = makeTmp(t);
  const ws = join(dir, 'workspace');
  mkdirSync(ws, { recursive: true });
  const hub = createHub({ dir: join(dir, 'hub'), workspaces: [ws], adapters: {} });
  const before = readOpsAudit().length;
  // 不带 principal 直接调 OPS 工具（stdio 面/本地 CLI 就是这条形态）
  const out = await hub.tools.issues({});
  assert.equal(out?.ok, true, `issues 应正常返回：${JSON.stringify(out)}`);
  assert.equal(readOpsAudit().length, before, '没有 principal 不许记流水，更不许拿 unknown 冒充主体');
});

test('#423 外部宿主的 principal 拿不到身份权：写域仍被判 unknown 拒掉', async (t) => {
  const { call } = await opsRig(t); // 连接主体固定 alice（见 opsRig 的 clients）
  // 首次登记判据输入是「收紧」，谁都能写（备单/落账走的就是这条路）
  const initial = await call('set', { id: '9', write_scope: ['a.js'] });
  assert.equal(initial.out?.ok, true, `首次登记写域应放行：${JSON.stringify(initial.out)}`);
  // 扩域是「改判据范围」，只认主 Agent：外部宿主拿 token 也不行
  const denied = await call('set', { id: '9', write_scope: ['a.js', 'b.js'] });
  assert.equal(denied.out?.ok, false, `外部宿主改写域应被拒：${JSON.stringify(denied.out)}`);
  assert.equal(denied.out?.code, 'WRITE_SCOPE_IDENTITY_UNKNOWN');
  // 同一主体调非判据字段照旧能写（收口只收身份类字段，不是把 OPS 面关掉）
  const ok = await call('set', { id: '9', title: '外部建的' });
  assert.equal(ok.out?.ok, true, `普通字段应可写：${JSON.stringify(ok.out)}`);
});
