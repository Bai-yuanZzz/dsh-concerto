// lib/capability-probe.js —— 六条能力实测（A1b，#467）。
//
// 存在的理由：`docs/design/a1-capability.md` §2.1 那条「自述骗人」——`NO_DRAINER` 之所以能被写成常量，
// 是因为过去没有任何一处**真去探**本机能不能跑 dispatch。这里把六件事各做一次真探测，
// 结果只回答「这台机器今天能不能跑」，不回答「配置里写了什么」：
//
//   git        `git rev-parse --git-dir`（真起进程）
//   gh         `gh --version`（真起进程）
//   ghAuth     `gh auth status` 退出码 0（真问 gh，不读配置/环境变量）
//   drainer    只认可观测的消费证据（沿用 lib/concerto-hub.js 的 `delivered === 'started'` 判据）
//   sandbox    宿主服务上四方法求交（照 lib/executor.js 的派单+钉档路径真碰到的四个方法）
//   mcpSurface 真起一次 MCP server 的 `initialize`，看回不回 capabilities（不 import mcp.js 到顶层，避免循环）
//
// 三条红线（缺一条就等于白做）：
//   ① fail-closed：探不到 = `ok:false` + 明确 code，绝不因为「没报错」就判 ok；
//   ② 单条抛异常不许拖垮整轮：每条各自 catch，`detail` 只留首行；
//   ③ 超时上界：单条 2s、整轮 5s，超时按 fail-closed 记账。
import { spawn } from 'node:child_process';
import { NEEDS, resolveCapabilities, capabilityReasonText } from './capabilities.js';

/** 单条 probe 的超时上界。 */
export const PROBE_TIMEOUT_MS = 2000;
/** 整轮 probe 的超时上界（单条都超时也不许把调用方挂住）。 */
export const ROUND_TIMEOUT_MS = 5000;
/** 输出键顺序（稳定序，测试与报告都按它）。 */
export const PROBE_KINDS = Object.freeze(['git', 'gh', 'ghAuth', 'drainer', 'sandbox', 'mcpSurface']);

/**
 * 能力键取值域：照 `docs/design/a1-capability.md` §2.1 的 CAP_KEYS（十二键：十条 op 依赖 +
 * `host.identity`/`host.sessions` 两把声明类键 + sandbox.write/test.run）。
 * 两把声明类键没有探针（不进 `PROBE_CAP_KEY`），由面声明 / `capabilitiesOf` 派生供给。
 * `NEEDS`（A1c 才填）只许用这些键，`provides` 也按这些键建 —— 谁都不许在实现里现造字符串。
 */
export const CAP_KEYS = Object.freeze([
  'host.concerto', 'host.cancel', 'host.subagents', 'host.watcher', 'host.github',
  'host.identity', 'host.sessions',
  'git.write', 'gh.cli', 'drainer', 'sandbox.write', 'test.run',
]);

/**
 * probe 名 → 它实测的那把设计键（`null` = 这条探的不是能力键）。
 *
 * 少了这层映射，`provides` 里只有 `sandbox`/`ghAuth` 这种 probe 名，而 `NEEDS` 写的是
 * `host.subagents`/`gh.cli`：A1c 一填表整张表匹配不上，全表被误判 fail-closed。
 * 口径说明：`git` 只证明 git 在仓里能跑（不等于真写过一个提交，A1c 要严格可换真写探针）；
 * `sandbox` 的四方法全落在 `subagents`/`agents` 服务上，所以归 `host.subagents`；
 * `mcpSurface` 探的是本插件自己的 MCP 对外面，不对应任何一条能力键。
 */
export const PROBE_CAP_KEY = Object.freeze({
  git: 'git.write',
  gh: 'gh.cli',
  ghAuth: 'gh.cli',
  drainer: 'drainer',
  sandbox: 'host.subagents',
  mcpSurface: null,
});

/** 归 `HOST_DEPS_MISSING` 的键前缀：宿主没把服务注入进来 ≠ 本机没装。 */
const HOST_KEY_PREFIX = 'host.';

function firstLine(value) {
  const text = String(value?.message ?? value ?? '').trim();
  return text.split(/\r?\n/)[0] ?? '';
}

function okProbe(kind, detail) {
  return { kind, ok: true, ...(detail ? { detail } : {}) };
}

function failProbe(kind, code, detail) {
  return { kind, ok: false, code, ...(detail ? { detail: firstLine(detail) } : {}) };
}

/**
 * 真起一个进程跑命令。用 spawn 而不是 execFileSync：probe 在宿主事件循环里跑，
 * 同步阻塞 2s 就等于把整个插件挂住（设计 §3.7 要的是超时上界，不是同步等待）。
 *
 * @returns {Promise<{code:number|null, out:string, error?:Error, timedOut?:boolean}>}
 */
function run(cmd, args, { cwd, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill('SIGKILL'); } catch { /* 已经退了 */ }
      resolve(result);
    };
    // Windows 上超时只 kill 垫片会留下孙进程攥着 cwd，临时目录就删不掉（单测 teardown 报 EPERM）——
    // 整棵进程树一起收。
    const timer = setTimeout(() => {
      if (process.platform === 'win32' && child?.pid) {
        try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* 已经退了 */ }
      }
      finish({ code: null, out, timedOut: true });
    }, timeoutMs);
    try {
      child = spawn(cmd, args, {
        ...(cwd ? { cwd } : {}),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      clearTimeout(timer);
      resolve({ code: null, out, error });
      return;
    }
    child.stdout?.on('data', (chunk) => { out += chunk; });
    child.stderr?.on('data', (chunk) => { out += chunk; });
    child.on('error', (error) => finish({ code: null, out, error }));
    child.on('close', (code) => finish({ code, out }));
  });
}

/**
 * `git`：`rev-parse --git-dir` 能跑通 = git 可用。
 * 当前目录不是仓（退出码 128 / "not a git repository"）说明 **git 本身在跑**，
 * 这跟「没装 git」是两件事，不能混成同一条 missing —— 所以按 ok:true 记、detail 说清。
 */
export async function probeGit({ cwd, runner = run } = {}) {
  try {
    const res = await runner('git', ['rev-parse', '--git-dir'], { cwd });
    if (res.timedOut) return failProbe('git', 'CAPS_MISSING', `git rev-parse --git-dir 超时（>${PROBE_TIMEOUT_MS}ms）`);
    if (res.error) return failProbe('git', 'CAPS_MISSING', res.error);
    if (res.code === 0) return okProbe('git', firstLine(res.out));
    if (/not a git repository/i.test(res.out)) return okProbe('git', 'git 可跑（当前目录不是仓）');
    return failProbe('git', 'CAPS_MISSING', `git rev-parse --git-dir 退出码 ${res.code}：${firstLine(res.out)}`);
  } catch (error) {
    return failProbe('git', 'CAPS_MISSING', error);
  }
}

/** `gh`：`gh --version` 能跑通。 */
export async function probeGh({ runner = run } = {}) {
  try {
    // 不落 cwd：gh 不读仓，把 cwd 挂到调用方的临时目录上会让超时残留的进程攥住它（见 run 的注释）。
    const res = await runner('gh', ['--version']);
    if (res.timedOut) return failProbe('gh', 'CAPS_MISSING', `gh --version 超时（>${PROBE_TIMEOUT_MS}ms）`);
    if (res.error) return failProbe('gh', 'CAPS_MISSING', res.error);
    if (res.code !== 0) return failProbe('gh', 'CAPS_MISSING', `gh --version 退出码 ${res.code}：${firstLine(res.out)}`);
    return okProbe('gh', firstLine(res.out));
  } catch (error) {
    return failProbe('gh', 'CAPS_MISSING', error);
  }
}

/**
 * `ghAuth`：`gh auth status` 退出码 0（真问 gh，不读 token 文件也不读环境变量）。
 *
 * `gh auth status` 会联网验 token，本机实测 2.5s —— 常态就是超上界。所以退化必须在**外层预算内**完成：
 * 先给 `auth status` 60%，超了就用剩下 30% 问不联网的 `gh auth token`（只证明凭据在位，不代表 token 有效）。
 *
 * 不变量：两段份额之和 0.9 < 1，对任何预算都成立（`probeAll` 按调用方预算缩放，2000ms → 1200/600）。
 * 份额加起来碰到 1 时，外层定时器先注册先触发，退化分支永远走不到 —— 生产路径上的死代码（#467 评审必改 2）。
 */
export const GH_AUTH_BUDGET_SHARES = Object.freeze({ status: 0.6, token: 0.3 });

export async function probeGhAuth({ runner = run, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const statusBudget = Math.max(1, Math.round(timeoutMs * GH_AUTH_BUDGET_SHARES.status));
  const tokenBudget = Math.max(1, Math.round(timeoutMs * GH_AUTH_BUDGET_SHARES.token));
  try {
    const res = await runner('gh', ['auth', 'status'], { timeoutMs: statusBudget });
    if (res.code === 0) return okProbe('ghAuth', firstLine(res.out));
    // 退化必须写进 detail，否则「有凭据」会被读成「能推」。
    if (res.timedOut) {
      const token = await runner('gh', ['auth', 'token'], { timeoutMs: tokenBudget });
      if (token.code === 0 && firstLine(token.out)) {
        return okProbe('ghAuth', `已退化：auth status 超时（>${statusBudget}ms），退到 auth token：凭据在位（未联网校验）`);
      }
      return failProbe('ghAuth', 'CAPS_MISSING', `gh auth status 超时（>${statusBudget}ms）且 auth token 拿不到凭据`);
    }
    if (res.error) return failProbe('ghAuth', 'CAPS_MISSING', res.error);
    return failProbe('ghAuth', 'CAPS_MISSING', `gh auth status 退出码 ${res.code}：${firstLine(res.out)}`);
  } catch (error) {
    return failProbe('ghAuth', 'CAPS_MISSING', error);
  }
}

/**
 * `drainer`：**没有可观测的消费证据就是没有**。
 *
 * 沿用 hub 的既有判据（`lib/concerto-hub.js` 里 `awakened = res?.delivered === 'started'`）：
 * 信进队列（`delivered === 'queued'`）不算唤醒，因为本机可能根本没有 drainer 去把队列跑起来。
 * 探测本身是一次有界的发送尝试，结果由调用方 inject 进来（`sent`）；没注入 = 没证据 = fail-closed，
 * 且 detail 要写明「未注入 = 未实测」—— 今天的唯一生产调用点（`capabilitiesOp`）不注入，
 * 所以这条在报告里恒为 `NO_DRAINER`，不能当实测结论读。
 */
export function probeDrainer({ sent } = {}) {
  if (sent?.delivered === 'started' || sent?.awakened === true) {
    return okProbe('drainer', 'observed started');
  }
  return failProbe(
    'drainer',
    'NO_DRAINER',
    sent
      ? '没有可观测的消费证据（入队/投递回执不算唤醒）'
      : '未注入消费证据 = 未实测（fail-closed 记 NO_DRAINER）',
  );
}

/**
 * `sandbox`：宿主服务上四方法求交（设计 §3 P1）。
 *
 * 四个方法不是抄自 caps 自述，而是派单+钉只读沙箱这条路**真会碰到**的：
 * `subagents.startActivation`（起会话，`lib/executor.js` 的 makeDshExecutor 硬要求）、
 * `subagents.listDescendants`（判活）、`subagents.sendMessage`（复用/唤醒）、
 * `agents.get`（`pinSandbox` 拿 `session.append` 钉档）。
 * 只看对象上有没有这些方法，不看它自报什么。
 */
export const SANDBOX_METHODS = Object.freeze([
  'subagents.startActivation',
  'subagents.listDescendants',
  'subagents.sendMessage',
  'agents.get',
]);

export function probeSandbox(host) {
  try {
    const missing = SANDBOX_METHODS.filter((path) => {
      const [service, method] = path.split('.');
      return typeof host?.[service]?.[method] !== 'function';
    });
    if (missing.length) return failProbe('sandbox', 'CAPS_MISSING', `宿主缺方法：${missing.join('、')}`);
    return okProbe('sandbox', `四方法齐备：${SANDBOX_METHODS.join('、')}`);
  } catch (error) {
    return failProbe('sandbox', 'CAPS_MISSING', error);
  }
}

/**
 * `mcpSurface`：真起一次进程内 MCP server 的 `initialize`，看它回不回 `capabilities`。
 * 动态 import `./mcp.js`：它会经 `createTools` 反向引到本模块（tools-op.js 注册 op），
 * 顶层静态 import 会造出一个环 —— 探测本身是懒的，不值得为它把依赖图搅成环。
 */
export async function probeMcpSurface() {
  try {
    const { createMcpServer } = await import('./mcp.js');
    const server = createMcpServer({ run: async () => ({ ok: true, text: '' }), root: '.' });
    const res = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const caps = res?.result?.capabilities;
    if (!caps || typeof caps !== 'object') {
      return failProbe('mcpSurface', 'CAPS_MISSING', `initialize 没有回 capabilities：${JSON.stringify(res)?.slice(0, 120)}`);
    }
    return okProbe('mcpSurface', `capabilities：${Object.keys(caps).join(',') || '（空）'}`);
  } catch (error) {
    return failProbe('mcpSurface', 'CAPS_MISSING', error);
  }
}

/** 单条 probe 的超时包装：超时也按 fail-closed 记，不把异常抛给整轮。 */
function withTimeout(kind, thunk, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(
      () => resolve(failProbe(kind, 'CAPS_MISSING', `probe 超时（>${timeoutMs}ms）`)),
      timeoutMs,
    );
    Promise.resolve()
      .then(thunk)
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timer);
        resolve(failProbe(kind, 'CAPS_MISSING', error));
      });
  });
}

/**
 * 跑整轮六条 probe。永远返回六个键（键序见 PROBE_KINDS），永远不抛。
 *
 * @param {object} [opts]
 * @param {{agents?:object, subagents?:object}|null} [opts.host] 宿主服务（没有宿主传 null）
 * @param {string} [opts.cwd] git/gh 的显式工作目录（不继承 process.cwd()，设计 §3.7）
 * @param {{delivered?:string, awakened?:boolean}} [opts.sent] drainer 的有界发送尝试回执
 * @param {number} [opts.timeoutMs] 单条超时，测试可调小
 * @returns {Promise<Record<string, {kind:string, ok:boolean, code?:string, detail?:string}>>}
 */
export async function probeAll({ host = null, cwd, sent, runner = run, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const runners = {
    git: () => probeGit({ cwd, runner }),
    gh: () => probeGh({ runner }),
    ghAuth: () => probeGhAuth({ runner, timeoutMs }),
    drainer: () => probeDrainer({ sent }),
    sandbox: () => probeSandbox(host),
    mcpSurface: () => probeMcpSurface(),
  };
  const probes = {};
  const work = Promise.all(
    PROBE_KINDS.map(async (kind) => { probes[kind] = await withTimeout(kind, runners[kind], timeoutMs); }),
  );
  let timer;
  const roundCap = new Promise((resolve) => { timer = setTimeout(() => resolve('round-timeout'), ROUND_TIMEOUT_MS); });
  const raced = await Promise.race([work, roundCap]);
  clearTimeout(timer);
  const snapshot = {};
  for (const kind of PROBE_KINDS) {
    snapshot[kind] = probes[kind]
      ?? (raced === 'round-timeout'
        ? failProbe(kind, 'CAPS_MISSING', `整轮超时（>${ROUND_TIMEOUT_MS}ms）未返回`)
        : failProbe(kind, 'CAPS_MISSING', '未执行'));
  }
  return snapshot;
}

/**
 * 取码优先级：`HOST_DEPS_MISSING` > `CAPS_MISSING` > `NO_DRAINER`，没有缺项返回 null。
 *
 * **禁止 `missing[0]`**：`missing` 的顺序跟着 `NEEDS` 表走，今天 `dispatch` 的 `[0]` 是 `host.concerto`，
 * 明天有人调换顺序，机器码就跟着变 —— 码是给调用方分支用的，不能是「表里第一个」这种随机量。
 */
export function pickCapabilityCode(missing = []) {
  // 一律先归一成设计键：传进来的可能是 probe 名（`sandbox`），也可能是 NEEDS 里的键（`host.subagents`）。
  // 映射表里记 null 的（`mcpSurface`）回落原名 —— 不知道归哪把键也不能把它吞掉。
  const keys = (Array.isArray(missing) ? missing : [])
    .map((item) => String(item?.kind ?? item))
    .map((name) => PROBE_CAP_KEY[name] ?? name);
  if (keys.some((key) => key.startsWith(HOST_KEY_PREFIX))) return 'HOST_DEPS_MISSING';
  if (keys.some((key) => key !== 'drainer')) return 'CAPS_MISSING';
  if (keys.includes('drainer')) return 'NO_DRAINER';
  return null;
}

/**
 * probes → provides（A4-3 抽出，`opsCapabilityView` 与无宿主面实测共用同一份）。
 * 键名必须是 CAP_KEYS 那一套（`host.subagents`/`gh.cli`），不能是 probe 名 —— 见 PROBE_CAP_KEY。
 * 一把键可能有多条探针（gh + ghAuth → gh.cli）：一条挂就是挂，detail 留挂的那条。
 */
export function providesFromProbes(probes) {
  const provides = {};
  for (const probe of Object.values(probes ?? {})) {
    const key = PROBE_CAP_KEY[probe.kind];
    if (!key) continue; // 不是能力键的探针（mcpSurface）不进 provides
    const previous = provides[key];
    const ok = probe.ok === true;
    const detail = (!ok && probe.detail) || previous?.detail || probe.detail;
    provides[key] = { ok: (previous?.ok !== false) && ok, ...(detail ? { detail } : {}) };
  }
  return provides;
}

/**
 * `NEEDS × probes` 求交：每条 op 能不能跑、不能跑是哪一类。
 * 只消费 `lib/capabilities.js` 的裁决（不在这里另立一套 need 表）；`NEEDS` 已由 A1c（#470）
 * 填入 11 条带键 op，逐 op 结论由 capabilities op 输出。
 *
 * @param {Record<string, object>} probes probeAll 的返回值
 * @param {string[]} opNames 要判的 op 名（含别名）
 * @param {Record<string, string[]>} [needs] 需求表，缺省用 `lib/capabilities.js` 的 `NEEDS`
 *        （只在测试里注入假表，用来证明求交与取码真接上了，而不是恒定 ok）
 */
export function opsCapabilityView(probes, opNames = [], needs = NEEDS) {
  // provides 是 Record<设计键, {ok}>（不是数组）：resolveCapabilities 按 NEEDS 里的键点名取用。
  const provides = providesFromProbes(probes);
  const view = {};
  for (const op of opNames) {
    const res = resolveCapabilities({ op, needs, provides });
    if (res.ok) { view[op] = { ok: true }; continue; }
    const code = pickCapabilityCode(res.missing) ?? res.code ?? null;
    view[op] = {
      ok: false,
      ...(code ? { code } : {}),
      reason: capabilityReasonText(res.missing, res.reasons),
    };
  }
  return view;
}
