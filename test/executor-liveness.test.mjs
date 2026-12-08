// #169：判活不许复用「可追回」集合。
// DSH 宿主读 continuable 目录时**不激活会话**，已结束的 continuable 子会话仍留在目录里，
// 运行中的也在里面 —— 所以「在 durable 里」既证不了活也证不了死。
// 钉住三态只认两种证据：运行集里有 → alive；在**被判会话自己的**父目录里而运行集里没有 → dead；
// 其余（目录读不到、没有 parentId、id 不在该目录）一律 unknown，绝不兜成 dead 或 alive。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDshExecutor, makeCliExecutor, childLiveness } from '../lib/executor.js';

const PARENT = { id: 'p-169' };

/** 宿主替身：agents.get 只会对给定 id 返回句柄；listDescendants 只认给定父会话。 */
function host({ live = [], kids = {}, throwOn = null } = {}) {
  const liveSet = new Set(live);
  return {
    agents: { get: (id) => (liveSet.has(String(id)) ? { agent: { id: String(id) } } : undefined) },
    subagents: {
      startActivation: async () => ({}),
      listDescendants: async (parentId) => {
        if (throwOn && String(parentId) === String(throwOn)) throw new Error('目录读不动');
        return kids[String(parentId)] ?? [];
      },
    },
  };
}

function dsh(opts) {
  const h = host(opts);
  return makeDshExecutor({ subagents: h.subagents, agents: h.agents, parent: PARENT });
}

test('durable 里有、运行集里没有 → dead（不是 alive，那是 #169 的病根）', async () => {
  const ex = dsh({ kids: { 'p-169': [{ id: 'c-169-dead', mode: 'continuable', depth: 1 }] } });
  // 先让 durable 缓存填满（旧实现就是拿它当 alive）。
  await ex.list();
  assert.equal(ex.isLive('c-169-dead'), true, 'isLive 仍按可追回处理（reuse/send 路径自己的判据）');
  assert.equal(await ex.liveness('c-169-dead', { parentId: 'p-169' }), 'dead');
});

test('运行集里有 → alive（主证，不看目录）', async () => {
  const ex = dsh({ live: ['c-169-alive'], kids: {} });
  assert.equal(await ex.liveness('c-169-alive', { parentId: 'p-169' }), 'alive');
  assert.equal(await ex.liveness('c-169-alive'), 'alive', 'alive 不需要 parentId');
});

test('没有 parentId → unknown（判不了，不许拿调用方父会话去凑）', async () => {
  const ex = dsh({ kids: { 'p-169': [{ id: 'c-169-dead', mode: 'continuable', depth: 1 }] } });
  assert.equal(await ex.liveness('c-169-dead'), 'unknown');
});

test('id 不在被判父会话目录里 → unknown（不是它家的，就没有死证）', async () => {
  const ex = dsh({ kids: { 'p-169': [], 'p-other': [{ id: 'c-169-elsewhere', mode: 'continuable', depth: 1 }] } });
  assert.equal(await ex.liveness('c-169-elsewhere', { parentId: 'p-169' }), 'unknown');
});

test('目录读失败 → unknown（探测故障不是死证）', async () => {
  const ex = dsh({ throwOn: 'p-169' });
  assert.equal(await ex.liveness('c-169-x', { parentId: 'p-169' }), 'unknown');
});

test('非 continuable 的同名条目不算死证', async () => {
  const ex = dsh({ kids: { 'p-169': [{ id: 'c-169-run', mode: 'live', depth: 1 }] } });
  assert.equal(await ex.liveness('c-169-run', { parentId: 'p-169' }), 'unknown');
});

test('CLI 执行器：没见过结束事件的 id → unknown（不是 dead）', async () => {
  // 这里也钉住「对象字面量里重复 key」——#169 改的过程中 makeCliExecutor 里留过两份
  // liveness，后一份（almost dead）静默盖掉前一份，重复 key 不报错，只有断言能发现。
  const ex = makeCliExecutor({ command: 'node' });
  assert.equal(await ex.liveness('c-169-never-started'), 'unknown');
  assert.equal(await ex.liveness(''), 'dead', '空 id 仍是 dead');
  assert.equal(await ex.liveness('c-169-never-started', { parentId: 'p' }), 'unknown', 'CLI 版没有目录可查，opts 不影响');
});

test('childLiveness 把 opts 透传给执行器；执行器没有 liveness → unknown（不是死）', async () => {
  const seen = [];
  const ex = { liveness: async (key, opts) => { seen.push([key, opts]); return 'unknown'; } };
  assert.equal(await childLiveness(ex, 'c-169', { parentId: 'p-own' }), 'unknown');
  assert.deepEqual(seen, [['c-169', { parentId: 'p-own' }]]);
  assert.equal(await childLiveness({}, 'c-169'), 'unknown');
  assert.equal(await childLiveness(ex, ''), 'dead', '空 id 仍是 dead');
});