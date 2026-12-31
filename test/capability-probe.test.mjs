// test/capability-probe.test.mjs —— A1b（#467）六条能力 probe + capabilities op 的机器判据。
//
// 覆盖：六条 probe 各一例、三条红线各一例（fail-closed / 单条抛错不拖垮整轮 / 超时上界）、
// 取码优先级一例、无宿主可用性一例。
// 红线用例的写法是「对结论断言」而不是「对实现断言」：把某条 probe 改成恒 ok:true、
// 或把取码换成 `missing[0]`，对应用例必须红（红证见报告）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROBE_KINDS, probeAll, probeDrainer, probeGit, probeMcpSurface, probeSandbox,
  pickCapabilityCode, opsCapabilityView,
} from '../lib/capability-probe.js';
import { capabilitiesOp } from '../lib/tools-op.js';
import { OPS } from '../lib/ops.js';
import { NEEDS } from '../lib/capabilities.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 四方法齐备的假宿主（形状照 lib/executor.js 真碰到的那四个方法）。 */
const FULL_HOST = {
  agents: { get: () => null },
  subagents: { startActivation: () => {}, listDescendants: async () => [], sendMessage: async () => {} },
};

test('#467 git probe 真起进程：本仓里 rev-parse 拿得到 git-dir', async () => {
  const probe = await probeGit({ cwd: REPO });
  assert.equal(probe.kind, 'git');
  assert.equal(probe.ok, true, `git 探测应当通过，实际：${JSON.stringify(probe)}`);
  assert.match(probe.detail, /\.git/);
});

test('#467 git probe：不是仓（退出码非 0 且说 not a git repository）不算「没装 git」', async () => {
  // 用一个空临时目录当 cwd：git 本身在跑，只是这里不是仓 —— 结论必须是 ok:true，
  // 否则「本机能不能跑 git」会被工作目录的偶然性回答。
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const empty = await mkdtemp(join(tmpdir(), 'cap-probe-'));
  try {
    const probe = await probeGit({ cwd: empty });
    assert.equal(probe.ok, true, `空目录不是仓，但 git 可跑：${JSON.stringify(probe)}`);
    assert.match(probe.detail, /不是仓/);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

test('#467 drainer probe：入队/投递回执不算唤醒，只有 started 才算', () => {
  const none = probeDrainer({});
  assert.equal(none.ok, false);
  assert.equal(none.code, 'NO_DRAINER');

  const queued = probeDrainer({ sent: { delivered: 'queued', code: 'NO_DRAINER' } });
  assert.equal(queued.ok, false, '进队列 ≠ 有人消费，这条正是自述骗人的源头');

  const started = probeDrainer({ sent: { delivered: 'started' } });
  assert.equal(started.ok, true);

  const awakened = probeDrainer({ sent: { awakened: true } });
  assert.equal(awakened.ok, true);
});

test('#467 sandbox probe：四方法求交，缺一个就 fail-closed 并点名缺哪个', () => {
  const withoutHost = probeSandbox(null);
  assert.equal(withoutHost.ok, false);
  assert.equal(withoutHost.code, 'CAPS_MISSING');
  assert.match(withoutHost.detail, /subagents\.startActivation/);

  const partial = probeSandbox({ agents: { get: () => null }, subagents: { startActivation: () => {} } });
  assert.equal(partial.ok, false);
  assert.match(partial.detail, /subagents\.listDescendants/);
  assert.doesNotMatch(partial.detail, /agents\.get/, '齐备的方法不该被点名');

  const full = probeSandbox(FULL_HOST);
  assert.equal(full.ok, true, `四方法齐备应当通过：${JSON.stringify(full)}`);
});

test('#467 mcpSurface probe：真跑一次 initialize，看回不回 capabilities', async () => {
  const probe = await probeMcpSurface();
  assert.equal(probe.ok, true, `进程内 MCP server 应当能回 initialize：${JSON.stringify(probe)}`);
  assert.match(probe.detail, /tools/);
});

test('#467 红线①fail-closed + 红线③超时上界：探不到就是 ok:false + 明确 code', async () => {
  const started = Date.now();
  // 1ms 上界：起进程那几条必然来不及返回 —— 必须折成 ok:false + code，而不是「没报错就算过」。
  const probes = await probeAll({ host: null, cwd: REPO, timeoutMs: 1 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `整轮必须有界，实际 ${elapsed}ms`);
  for (const kind of PROBE_KINDS) {
    assert.ok(probes[kind], `缺 ${kind} 的结果`);
    if (probes[kind].ok !== false) continue; // 进程内那几条 1ms 也来得及，别把它判成超时
    assert.ok(probes[kind].code, `${kind} 失败必须带 code`);
  }
  // 起进程的三条必然来不及：超时按 fail-closed 记账，而不是「没报错就算过」。
  for (const kind of ['git', 'gh', 'ghAuth']) {
    assert.equal(probes[kind].ok, false, `${kind} 超时必须是 false：${JSON.stringify(probes[kind])}`);
    assert.match(probes[kind].detail, /超时/);
  }
});

test('#467 红线②单条抛异常不许拖垮整轮：坏的宿主只让 sandbox 那条红', async () => {
  const hostileHost = {
    get agents() { throw new Error('宿主服务炸了'); },
    subagents: FULL_HOST.subagents,
  };
  const probes = await probeAll({ host: hostileHost, cwd: REPO });
  assert.equal(probes.sandbox.ok, false, '抛异常的宿主不能判成能钉沙箱');
  assert.match(probes.sandbox.detail, /宿主服务炸了/);
  // 其余五条照常出结果（不被拖垮）。
  for (const kind of PROBE_KINDS.filter((name) => name !== 'sandbox')) {
    assert.ok(probes[kind], `${kind} 被别人的异常拖没了`);
  }
  assert.equal(probes.git.ok, true);
});

test('#467 取码优先级：HOST_DEPS_MISSING > CAPS_MISSING > NO_DRAINER，不是 missing[0]', () => {
  // 顺序陷阱：missing[0] 是 drainer，但真有宿主缺项 → 必须是 HOST_DEPS_MISSING。
  assert.equal(pickCapabilityCode(['drainer', 'gh', 'sandbox']), 'HOST_DEPS_MISSING');
  assert.equal(pickCapabilityCode(['git', 'mcpSurface']), 'HOST_DEPS_MISSING');
  // 只有本机能力缺 → CAPS_MISSING（drainer 不是本机能力缺，它有自己的码）。
  assert.equal(pickCapabilityCode(['drainer', 'git']), 'CAPS_MISSING');
  assert.equal(pickCapabilityCode(['gh']), 'CAPS_MISSING');
  // 只剩 drainer → NO_DRAINER。
  assert.equal(pickCapabilityCode(['drainer']), 'NO_DRAINER');
  assert.equal(pickCapabilityCode([{ kind: 'drainer' }]), 'NO_DRAINER');
  // 没有缺项 → 没有码（不要给一个假 code）。
  assert.equal(pickCapabilityCode([]), null);
  assert.equal(pickCapabilityCode(undefined), null);
});

test('#467 逐 op 结论：NEEDS 空表全放行；注入需求表时真求交并给出优先级码', () => {
  const probes = Object.fromEntries(PROBE_KINDS.map((kind) => [kind, { kind, ok: true }]));
  const view = opsCapabilityView(probes, ['merge', 'capabilities']);
  assert.deepEqual(view.merge, { ok: true });
  assert.deepEqual(view.capabilities, { ok: true });
  assert.deepEqual(Object.keys(NEEDS), [], 'A1a 的 NEEDS 仍是空表：本单不碰它的语义');

  // 注入假需求表：证明求交/取码这条链真接上了，而不是恒定 ok。
  const missingProbes = { ...probes, sandbox: { kind: 'sandbox', ok: false, code: 'CAPS_MISSING', detail: '无宿主' } };
  const hard = opsCapabilityView(missingProbes, ['dispatch'], { dispatch: ['sandbox', 'git'] });
  assert.equal(hard.dispatch.ok, false);
  assert.equal(hard.dispatch.code, 'HOST_DEPS_MISSING', '宿主缺项优先级最高');
  assert.match(hard.dispatch.reason, /缺能力：sandbox/);
  assert.doesNotMatch(hard.dispatch.reason, /git/, '齐备的 git 不该出现在缺席清单里');
});

test('#467 无宿主也要能回：capabilities op 自身不含宿主需求', async () => {
  const out = await capabilitiesOp({}, { dir: REPO }, null);
  assert.equal(out.ok, true, 'hub/MCP 侧没有宿主，capabilities 仍必须能答');
  assert.deepEqual(Object.keys(out.data.probes), [...PROBE_KINDS]);
  assert.deepEqual(Object.keys(out.data.ops), OPS.map((op) => op.name), '每条 op 都要有结论，一条不许漏');
  assert.equal(out.data.probes.sandbox.ok, false, '无宿主时 sandbox 必然是 false —— 这是事实，不是降级');
  assert.match(out.text, /能力实测/);
  // NEEDS 空表期间逐 op 全放行；A1c 填表后这条会自然变红，届时连同本断言一起改。
  assert.deepEqual(Object.values(out.data.ops).filter((value) => value.ok !== true), []);
});
