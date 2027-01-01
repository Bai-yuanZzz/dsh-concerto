// test/capability-probe.test.mjs —— A1b（#467）六条能力 probe + capabilities op 的机器判据。
//
// 15 例，覆盖：六条 probe 各一（`gh`/`ghAuth` 用假 runner，不依赖本机装没装 gh —— 缺 gh 的机器上也要能跑）、
// ghAuth 的预算内退化（在生产路径 `probeAll` 里就拿到「已退化」，不是只直调能走）、
// 能力键空间（probe 名 → CAP_KEYS 映射闭合）、三条红线各一例、取码优先级一例、无宿主可用性一例。
// 红线用例的写法是「对结论断言」而不是「对实现断言」：把某条 probe 改成恒 ok:true、
// 或把取码换成 `missing[0]`，对应用例必须红（红证见报告）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CAP_KEYS, GH_AUTH_BUDGET_SHARES, PROBE_CAP_KEY, PROBE_KINDS, PROBE_TIMEOUT_MS,
  probeAll, probeDrainer, probeGh, probeGhAuth, probeGit, probeMcpSurface, probeSandbox,
  pickCapabilityCode, opsCapabilityView,
} from '../lib/capability-probe.js';
import { capabilitiesOp } from '../lib/tools-op.js';
import { OPS } from '../lib/ops.js';
import { NEEDS, headlessProvides } from '../lib/capabilities.js';
import { HEADLESS_CAPS_CACHE_MAX, HEADLESS_CAPS_TTL_MS, headlessCapabilities } from '../lib/mcp.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 四方法齐备的假宿主（形状照 lib/executor.js 真碰到的那四个方法）。 */
const FULL_HOST = {
  agents: { get: () => null },
  subagents: { startActivation: () => {}, listDescendants: async () => [], sendMessage: async () => {} },
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * 假 runner（替掉真 spawn）：按「命令 参数」给剧本，顺便记下每次调用的超时预算。
 * 剧本值是回执或 `(opts) => 回执`；没有剧本就抛错 —— 免得测试静默走到真进程。
 */
function fakeRunner(script) {
  const calls = [];
  const runner = async (cmd, args, opts = {}) => {
    const key = [cmd, ...args].join(' ');
    calls.push({ key, timeoutMs: opts.timeoutMs });
    const answer = script[key] ?? script[cmd];
    if (!answer) throw new Error(`假 runner 没剧本：${key}`);
    return typeof answer === 'function' ? answer(opts) : answer;
  };
  runner.calls = calls;
  return runner;
}

/** 所有探针都「能跑」的剧本（gh 那条按需换成别的）。 */
const HEALTHY = {
  'git rev-parse --git-dir': { code: 0, out: '.git\n' },
  'gh --version': { code: 0, out: 'gh version 2.60.0 (2025-01-01)\ngithub.com\n' },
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

test('#467 gh probe：gh 不存在 → CAPS_MISSING 且 detail 说原因；gh 在 → ok:true', async () => {
  // 假 runner 而不是真装 gh：没装 gh 的机器上这条也得能跑，而且「装了」那一支不能被本机偶然性回答。
  const missing = await probeGh({
    runner: fakeRunner({ 'gh --version': { code: null, out: '', error: new Error('spawn gh ENOENT') } }),
  });
  assert.equal(missing.kind, 'gh');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'CAPS_MISSING');
  assert.match(missing.detail, /ENOENT/);

  const present = await probeGh({ runner: fakeRunner(HEALTHY) });
  assert.equal(present.ok, true, `gh 在应当通过：${JSON.stringify(present)}`);
  assert.match(present.detail, /gh version/);
});

test('#467 ghAuth probe：auth status 退出码 0 → ok:true（真问 gh，不读配置/环境变量）', async () => {
  const probe = await probeGhAuth({
    runner: fakeRunner({ 'gh auth status': { code: 0, out: 'Logged in to github.com account x (keyring)\n' } }),
  });
  assert.equal(probe.ok, true);
  assert.match(probe.detail, /Logged in/);
  assert.doesNotMatch(probe.detail, /退化/, '没超时就不该报退化');
});

test('#467 ghAuth probe：auth status 超时 → 退到 auth token 并标「已退化」；token 也没有 → CAPS_MISSING', async () => {
  const degradedRunner = fakeRunner({
    'gh auth status': ({ timeoutMs }) => sleep(timeoutMs).then(() => ({ code: null, out: '', timedOut: true })),
    'gh auth token': { code: 0, out: 'gho_fake_token\n' },
  });
  const degraded = await probeGhAuth({ runner: degradedRunner, timeoutMs: 200 });
  assert.equal(degraded.ok, true, `超时应当退化成功而不是判死：${JSON.stringify(degraded)}`);
  assert.match(degraded.detail, /已退化/, 'detail 必须写明这是退化结论，不能被读成「能推」');
  assert.match(degraded.detail, /未联网校验/);
  assert.deepEqual(degradedRunner.calls.map((call) => call.key), ['gh auth status', 'gh auth token']);

  const noToken = await probeGhAuth({
    runner: fakeRunner({
      'gh auth status': ({ timeoutMs }) => sleep(timeoutMs).then(() => ({ code: null, out: '', timedOut: true })),
      'gh auth token': { code: 1, out: 'no oauth token found\n' },
    }),
    timeoutMs: 200,
  });
  assert.equal(noToken.ok, false);
  assert.equal(noToken.code, 'CAPS_MISSING');
  assert.match(noToken.detail, /auth token 拿不到凭据/);
});

test('#467 ghAuth 的退化必须走生产路径：probeAll 里就能拿到「已退化」，且份额之和 < 1', async () => {
  const shares = GH_AUTH_BUDGET_SHARES.status + GH_AUTH_BUDGET_SHARES.token;
  assert.ok(shares < 1, `两段预算之和必须 < 1（外层定时器先注册），实际 ${shares}`);

  // 模拟本机真实形状：auth status 卡满自己那段预算才超时，token 立刻回。
  // 份额碰到 1 时外层 withTimeout 先触发 → 这条会变成 CAPS_MISSING「probe 超时」（红证见报告）。
  const runner = fakeRunner({
    ...HEALTHY,
    'gh auth status': ({ timeoutMs }) => sleep(timeoutMs).then(() => ({ code: null, out: '', timedOut: true })),
    'gh auth token': { code: 0, out: 'gho_fake_token\n' },
  });
  const started = Date.now();
  const probes = await probeAll({ host: FULL_HOST, cwd: REPO, runner });
  const elapsed = Date.now() - started;

  assert.equal(probes.ghAuth.ok, true, `生产路径上退化必须可达：${JSON.stringify(probes.ghAuth)}`);
  assert.match(probes.ghAuth.detail, /已退化/);
  assert.ok(elapsed < PROBE_TIMEOUT_MS, `退化必须在单条预算内完成，实际 ${elapsed}ms ≥ ${PROBE_TIMEOUT_MS}ms`);
});

test('#467 能力键空间：probe 名 → CAP_KEYS 映射闭合，NEEDS 用设计键真能匹配', () => {
  // 每条 probe 都在映射表里（新增 probe 忘了登记 → 这里红）。
  for (const kind of PROBE_KINDS) {
    assert.ok(Object.hasOwn(PROBE_CAP_KEY, kind), `${kind} 没在 PROBE_CAP_KEY 里登记`);
  }
  // 映射到的键必须在 CAP_KEYS 取值域内（null = 这条探的不是能力键）。
  for (const key of Object.values(PROBE_CAP_KEY)) {
    if (key === null) continue;
    assert.ok(CAP_KEYS.includes(key), `${key} 不在 CAP_KEYS 里 —— 键名空间被现造了`);
  }

  const allOk = Object.fromEntries(PROBE_KINDS.map((kind) => [kind, { kind, ok: true }]));
  // NEEDS 用设计键（A1c 的写法）：sandbox 挂了要算 host.subagents 缺席 → HOST_DEPS_MISSING。
  const sandboxDown = { ...allOk, sandbox: { kind: 'sandbox', ok: false, code: 'CAPS_MISSING', detail: '宿主缺方法' } };
  const view = opsCapabilityView(sandboxDown, ['dispatch'], { dispatch: ['host.subagents', 'git.write'] });
  assert.equal(view.dispatch.ok, false);
  assert.equal(view.dispatch.code, 'HOST_DEPS_MISSING', 'host.* 缺席必须是 HOST_DEPS_MISSING');
  assert.match(view.dispatch.reason, /host\.subagents/);
  assert.doesNotMatch(view.dispatch.reason, /git\.write/, '齐备的 git.write 不该被点名');

  // gh 两条探针共同供给 gh.cli：ghAuth 挂了 gh.cli 就是挂（CAPS_MISSING，不是宿主缺项）。
  const authDown = { ...allOk, ghAuth: { kind: 'ghAuth', ok: false, code: 'CAPS_MISSING', detail: '没登录' } };
  const ghView = opsCapabilityView(authDown, ['pr'], { pr: ['gh.cli'] });
  assert.equal(ghView.pr.code, 'CAPS_MISSING');
  assert.match(ghView.pr.reason, /gh\.cli/);

  // declare-only 键（今天没人造 probe：host.concerto/host.cancel/host.watcher/host.github）缺席即 fail-closed。
  const declareOnly = opsCapabilityView(allOk, ['submit'], { submit: ['host.concerto'] });
  assert.equal(declareOnly.submit.code, 'HOST_DEPS_MISSING');

  // 全齐时放行，别把映射做成一堵墙。
  assert.deepEqual(opsCapabilityView(allOk, ['pr'], { pr: ['gh.cli', 'git.write'] }).pr, { ok: true });
});

test('#467 drainer probe：入队/投递回执不算唤醒，只有 started 才算；没注入要标「未实测」', () => {
  const none = probeDrainer({});
  assert.equal(none.ok, false);
  assert.equal(none.code, 'NO_DRAINER');
  assert.match(none.detail, /未实测/, '唯一生产调用点不注入 sent —— 报告里必须写清这不是实测结果');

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

test('#467 红线①fail-closed + 红线③超时上界：超时就是 ok:false + 明确 code，整轮按预算有界', async () => {
  // 注入一个永不返回的 runner：不管机器多快，起进程那三条都必然撞上预算。
  // （旧写法用真 spawn + 1ms 上界是在赌挂钟：CI 机器快时 git 已跑完返回 ok:true，PR #158 红在这。）
  const hang = () => new Promise(() => {});
  const budget = 50;
  const started = Date.now();
  const probes = await probeAll({ host: null, cwd: REPO, runner: hang, timeoutMs: budget });
  const elapsed = Date.now() - started;

  // 整轮上界 = 注入的预算 + 事件循环余量（六条并行，不该退化成 ROUND_TIMEOUT_MS）。
  assert.ok(elapsed < budget + 500, `整轮必须有界（预算 ${budget}ms），实际 ${elapsed}ms`);
  for (const kind of PROBE_KINDS) {
    assert.ok(probes[kind], `缺 ${kind} 的结果`);
    if (probes[kind].ok === false) {
      assert.ok(probes[kind].code, `${kind} 失败必须带 code（fail-closed）`);
    }
  }
  // 起进程的三条：超时按 fail-closed 记账，而不是「没报错就算过」。
  for (const kind of ['git', 'gh', 'ghAuth']) {
    assert.equal(probes[kind].ok, false, `${kind} 超时必须是 false：${JSON.stringify(probes[kind])}`);
    assert.equal(probes[kind].code, 'CAPS_MISSING');
    assert.match(probes[kind].detail, /超时/);
  }

  // 反面：runner 立刻回，同样的预算内三条照样 ok:true —— 结论由结果决定，不由挂钟决定。
  const fast = fakeRunner({ ...HEALTHY, 'gh auth status': { code: 0, out: 'Logged in to github.com account x\n' } });
  const quick = await probeAll({ host: FULL_HOST, cwd: REPO, runner: fast, timeoutMs: budget });
  for (const kind of ['git', 'gh', 'ghAuth']) {
    assert.equal(quick[kind].ok, true, `立刻回就该通过：${JSON.stringify(quick[kind])}`);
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
  assert.equal(pickCapabilityCode(['drainer', 'gh.cli', 'host.subagents']), 'HOST_DEPS_MISSING');
  // probe 名也照样归一（`sandbox` → `host.subagents`）：按 probe 名传的老调用点不许被判成本机缺项。
  assert.equal(pickCapabilityCode(['drainer', 'sandbox']), 'HOST_DEPS_MISSING');
  // 归不到任何能力键的探针（`mcpSurface`）不能被吞掉 → 保守记 CAPS_MISSING。
  assert.equal(pickCapabilityCode(['git.write', 'mcpSurface']), 'CAPS_MISSING');
  // 只有本机能力缺 → CAPS_MISSING（drainer 不是本机能力缺，它有自己的码）。
  assert.equal(pickCapabilityCode(['drainer', 'git.write']), 'CAPS_MISSING');
  assert.equal(pickCapabilityCode(['gh.cli']), 'CAPS_MISSING');
  // 只剩 drainer → NO_DRAINER。
  assert.equal(pickCapabilityCode(['drainer']), 'NO_DRAINER');
  assert.equal(pickCapabilityCode([{ kind: 'drainer' }]), 'NO_DRAINER');
  // 没有缺项 → 没有码（不要给一个假 code）。
  assert.equal(pickCapabilityCode([]), null);
  assert.equal(pickCapabilityCode(undefined), null);
});

test('#467 逐 op 结论：NEEDS 12 条带键（含 rule/messenger/rotate），注入需求表时真求交并给出优先级码', () => {
  const probes = Object.fromEntries(PROBE_KINDS.map((kind) => [kind, { kind, ok: true }]));
  const view = opsCapabilityView(probes, ['merge', 'capabilities']);
  assert.deepEqual(view.merge, { ok: true });
  assert.deepEqual(view.capabilities, { ok: true });
  assert.equal(Object.keys(NEEDS).length, 12, 'A4-1 (#486) 后 11 条，B2-2 (#490) 加 rotate → 12 条');

  // 注入假需求表：证明求交/取码这条链真接上了，而不是恒定 ok（需求键沿用设计口径 `CAP_KEYS`）。
  const missingProbes = { ...probes, sandbox: { kind: 'sandbox', ok: false, code: 'CAPS_MISSING', detail: '无宿主' } };
  const hard = opsCapabilityView(missingProbes, ['dispatch'], { dispatch: ['host.subagents', 'git.write'] });
  assert.equal(hard.dispatch.ok, false);
  assert.equal(hard.dispatch.code, 'HOST_DEPS_MISSING', '宿主缺项优先级最高');
  assert.match(hard.dispatch.reason, /缺能力：host\.subagents/);
  assert.doesNotMatch(hard.dispatch.reason, /git\.write/, '齐备的 git.write 不该出现在缺席清单里');
});

test('#486 两把声明类键进 CAP_KEYS 但无探针：PROBE_CAP_KEY 不登记 host.identity/host.sessions', () => {
  assert.ok(CAP_KEYS.includes('host.identity'));
  assert.ok(CAP_KEYS.includes('host.sessions'));
  for (const key of Object.values(PROBE_CAP_KEY)) {
    assert.notEqual(key, 'host.identity');
    assert.notEqual(key, 'host.sessions');
  }
});

test('#467 无宿主也要能回：capabilities op 自身不含宿主需求', async () => {
  const out = await capabilitiesOp({}, { dir: REPO }, null);
  assert.equal(out.ok, true, 'hub/MCP 侧没有宿主，capabilities 仍必须能答');
  assert.deepEqual(Object.keys(out.data.probes), [...PROBE_KINDS]);
  assert.deepEqual(Object.keys(out.data.ops), OPS.map((op) => op.name), '每条 op 都要有结论，一条不许漏');
  assert.equal(out.data.probes.sandbox.ok, false, '无宿主时 sandbox 必然是 false —— 这是事实，不是降级');
  assert.match(out.text, /能力实测/);
  // 填表后（#470）：capabilities 自己零需求仍放行；带宿主/本机需求的 op 逐条给出结论。
  assert.equal(out.data.ops.capabilities.ok, true, 'capabilities 自己不该被判缺能力');
  const blocked = Object.entries(out.data.ops).filter(([, value]) => value.ok !== true);
  assert.ok(blocked.length > 0, '无宿主 + NEEDS 有键，至少应有若干 op 被判不可用');
  for (const [name, value] of blocked) {
    assert.ok(value.code, `${name} 被判不可用却没给 code`);
    assert.match(value.reason, /缺能力：/, `${name} 没给缺席清单`);
  }
});

test('#491 headlessCapabilities：TTL 内命中、到期重探，同一路径不同写法共用缓存键', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'caps-ttl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let calls = 0;
  let clock = 1_000_000;
  const probe = async () => {
    calls += 1;
    return { git: { kind: 'git', ok: true, detail: `call-${calls}` } };
  };
  const now = () => clock;

  const first = await headlessCapabilities(dir, { probe, now });
  assert.equal(calls, 1);
  assert.equal(first['git.write'].ok, true);

  // 同一条路径换个写法（混分隔符 + ..）→ 归一后命中同一条缓存，不重探
  const viaDotDot = `${dir}/sub/..`;
  assert.equal(await headlessCapabilities(viaDotDot, { probe, now }), first);
  assert.equal(calls, 1, '归一后的缓存键应当命中');

  clock += HEADLESS_CAPS_TTL_MS - 1;
  await headlessCapabilities(dir, { probe, now });
  assert.equal(calls, 1, 'TTL 内不该重探');

  clock += 1;
  const fresh = await headlessCapabilities(dir, { probe, now });
  assert.equal(calls, 2, 'TTL 到期应当重探');
  assert.equal(fresh['git.write'].detail, 'call-2');
});

test('#491 headlessCapabilities：probeAll 抛错走 fail-closed，回落 headlessProvides()', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'caps-throw-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const provides = await headlessCapabilities(dir, {
    probe: async () => { throw new Error('probe boom'); },
    now: () => 1,
  });
  assert.deepEqual(provides, headlessProvides());
  assert.equal(Object.values(provides).every((p) => p.ok === false), true, '失败必须全 false，不许放行');
});

test('#491 headlessCapabilities：缓存条目有上限，超限淘汰最旧', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'caps-max-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const calls = new Map();
  const probe = async ({ cwd }) => {
    calls.set(cwd, (calls.get(cwd) ?? 0) + 1);
    return {};
  };
  const now = () => 42;
  const dirs = Array.from({ length: HEADLESS_CAPS_CACHE_MAX + 1 }, (_, i) => join(base, `w${i}`));
  for (const d of dirs) await headlessCapabilities(d, { probe, now });

  const oldest = resolve(dirs[0]);
  assert.equal(calls.get(oldest), 1);
  await headlessCapabilities(dirs[0], { probe, now });
  assert.equal(calls.get(oldest), 2, '最旧条目应已被淘汰，再访问要重探');
  const newest = resolve(dirs[dirs.length - 1]);
  await headlessCapabilities(newest, { probe, now });
  assert.equal(calls.get(newest), 1, '最新条目仍在缓存里');
});
