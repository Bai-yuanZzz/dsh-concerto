// #303：makeDshExecutor 未传 signal 时不得把 undefined 交给宿主。
// DSH 宿主把 AbortSignal 当必填：sendMessage 一进来就 `signal.throwIfAborted()`（现场报的
// `Cannot read properties of undefined (reading 'throwIfAborted')`），listDescendants 也按
// readonly signal 解引用。这里用会真调 throwIfAborted() 的宿主替身钉住默认路径与显式 sig 优先。
import './helpers/coordinate-home.mjs'; // 必须先 import：runtime.js 会间接取 session-roles，把 marks 落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDshExecutor } from '../lib/executor.js';
import { DETACHED_SIGNAL } from '../lib/dispatch.js';
import { createRuntime } from '../lib/runtime.js';

const PARENT = { id: 'p-303' };

/** 宿主替身：模仿 DSH 对 signal 的必填用法 —— 传 undefined 立刻抛 TypeError。 */
function host({ kids = [] } = {}) {
  const seen = { send: [], list: [], start: [] };
  const subagents = {
    startActivation: async (spec) => {
      spec.signal.throwIfAborted();
      seen.start.push(spec);
      return { childId: spec.childId };
    },
    listDescendants: async (parentId, signal) => {
      signal.throwIfAborted();
      seen.list.push({ parentId, signal });
      return kids;
    },
    sendMessage: async (parent, childId, blocks, opts) => {
      opts.signal.throwIfAborted();
      seen.send.push({ parent, childId, blocks, signal: opts.signal });
      return 'm-1';
    },
  };
  const agents = { get: () => undefined };
  return { subagents, agents, seen };
}

test('#303：不传 signal 时 send / list / liveness / start 都不把 undefined 交给宿主', async () => {
  const h = host({ kids: [{ id: 'c-303', mode: 'continuable', depth: 1 }] });
  const ex = makeDshExecutor({ subagents: h.subagents, agents: h.agents, parent: PARENT });

  await ex.send({ childId: 'c-303', text: '继续' });
  assert.equal(h.seen.send.length, 1);
  assert.equal(h.seen.send[0].signal, DETACHED_SIGNAL, 'send 默认用永不中止的 DETACHED_SIGNAL');
  assert.deepEqual(h.seen.send[0].blocks, [{ type: 'text', text: '继续' }]);

  await ex.list();
  assert.equal(h.seen.list.length, 1);
  assert.equal(h.seen.list[0].signal, DETACHED_SIGNAL, 'list 刷新目录用同一份默认 signal');
  assert.deepEqual(await ex.list(), [{ id: 'c-303' }], '缓存命中后仍是可复用集合');

  assert.equal(await ex.liveness('c-303', { parentId: 'p-303' }), 'dead');
  assert.equal(h.seen.list.length, 2);
  assert.equal(h.seen.list[1].signal, DETACHED_SIGNAL, 'liveness 现场探测用同一份默认 signal');

  await ex.start({ childId: 'c-303', label: 'issue:303', prompt: '干活', cwd: '/tmp/cs-303' });
  assert.equal(h.seen.start.length, 1);
  assert.equal(h.seen.start[0].childId, 'c-303');
  assert.equal(h.seen.start[0].signal, DETACHED_SIGNAL, 'start 交给宿主的 spec.signal 是永不中止的 signal');
});

test('#303：构造时显式传 signal → send / list / liveness 全用它', async () => {
  const ctorSignal = new AbortController().signal;
  const h = host();
  const ex = makeDshExecutor({ subagents: h.subagents, agents: h.agents, parent: PARENT, signal: ctorSignal });

  await ex.send({ childId: 'c-303', text: 'hi' });
  await ex.list();
  await ex.liveness('c-303', { parentId: 'p-303' });
  assert.equal(h.seen.send[0].signal, ctorSignal);
  assert.deepEqual(h.seen.list.map((it) => it.signal), [ctorSignal, ctorSignal]);
});

test('#303：单次调用显式 sig 优先于构造 signal（send / list）', async () => {
  const ctorSignal = new AbortController().signal;
  const sendSignal = new AbortController().signal;
  const listSignal = new AbortController().signal;
  const h = host();
  const ex = makeDshExecutor({ subagents: h.subagents, agents: h.agents, parent: PARENT, signal: ctorSignal });

  await ex.send({ childId: 'c-303', text: 'hi', signal: sendSignal });
  await ex.list({ signal: listSignal });
  assert.equal(h.seen.send[0].signal, sendSignal, 'send 的显式 sig 不被默认值盖掉');
  assert.equal(h.seen.list[0].signal, listSignal, 'list 的显式 signal 不被默认值盖掉');
});

test('#303：executorFor(parent) 不传 signal 的真实调用形态也不再抛', async () => {
  const h = host();
  const ctx = { get: (name) => (name === 'subagents' ? h.subagents : name === 'agents' ? h.agents : undefined) };
  const runtime = createRuntime({ ctx, config: {} });
  const ex = runtime.executorFor(PARENT);
  assert.ok(ex, 'executorFor 返回 DSH 执行器');
  await ex.send({ childId: 'c-303', text: '续跑' });
  assert.equal(h.seen.send.length, 1);
  assert.equal(h.seen.send[0].signal, DETACHED_SIGNAL);
  assert.equal(runtime.executorFor(PARENT), ex, '按 parent.id 缓存同一实例');
});

test('#303 反证：宿主替身对 undefined signal 真的会抛同一 TypeError（默认值改回 undefined 必红）', async () => {
  const h = host();
  await assert.rejects(
    () => h.subagents.sendMessage(PARENT, 'c-303', [], { signal: undefined }),
    /Cannot read properties of undefined \(reading 'throwIfAborted'\)/,
  );
  await assert.rejects(
    () => h.subagents.listDescendants(PARENT.id, undefined),
    /Cannot read properties of undefined \(reading 'throwIfAborted'\)/,
  );
});
