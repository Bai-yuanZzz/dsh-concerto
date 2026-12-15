/**
 * 执行器接口（用户 m14694 拍板：「我不想让我们这套工作方式捆绑我们自己的 Agent」）。
 *
 * 派单/结算曾经直接焊在 DSH 上：`subagents.startActivation` + `buildContinuableActivation`
 * 派单、`ctx.on('subagent/end')` 结算。于是 region/issue/副本/待合并区这一整套工作方式
 * 只能服务 DSH 自己的子 Agent。本模块把那四个焊点收成一个对象：
 *
 *   start({ childId, label, prompt, cwd, route, signal }) -> { childId }
 *   send({ childId, text, signal })                       -> void
 *   list({ signal })                                      -> [{ id, mode?, depth? }]
 *   isLive(childId)                                       -> boolean
 *   onEnd(handler)                                        -> unsubscribe   （可选，但结算必需）
 *
 * 谁实现它，谁就能挂进同一套流程：DSH 子 Agent（makeDshExecutor）、本机任意 CLI
 * （makeCliExecutor：claude / codex / 自写脚本都行）。上层 dispatchIssue / settleIssue
 * 只认这个接口，不再 import 任何宿主 API。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */

import * as dshAdapter from './adapters/dsh.js';
import * as cliAdapter from './adapters/cli.js';
import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ADAPTERS, resolveAdapter, capsFor, checkCaps, normalizeOutcome } from './adapters/index.js';
import { LIVE_DIR, liveFile, livenessRoot } from './session-classify.js';
import { writeFileAtomic } from './fs-lock.js';
import { DETACHED_SIGNAL } from './dispatch.js';

// 桥的库层入口：注册表 / 能力清单 / 归一化产出。对外导出名与签名保持原样，
// 只是把「派给谁跑」的 if 挪进了 lib/adapters/*。
export { ADAPTERS, resolveAdapter, capsFor, checkCaps, normalizeOutcome };

/** 执行器必须实现的方法（onEnd 单独判，因为只读执行器不需要结算）。 */
export const EXECUTOR_METHODS = ['start', 'send', 'list', 'isLive'];

/**
 * 校验一个对象够不够当执行器。缺方法时返回中文原因，够了返回 null。
 * @param {object} ex
 * @param {{needEnd?:boolean}} [opts] needEnd=true 时还要求 onEnd（要结算就必须有）
 * @returns {string|null}
 */
export function executorProblem(ex, opts = {}) {
  if (!ex || typeof ex !== 'object') return '执行器不是一个对象。';
  const missing = EXECUTOR_METHODS.filter((name) => typeof ex[name] !== 'function');
  if (missing.length) return `执行器缺少方法：${missing.join('、')}。`;
  if (opts.needEnd && typeof ex.onEnd !== 'function') return '执行器缺少 onEnd，无法把结算结果写回台账。';
  return null;
}

/** 把子 Agent 的结束信息规整成结算要的两段文本。 */
export function normalizeEnd(info = {}) {
  return { childId: String(info?.childId ?? info?.id ?? ''), lastAssistantMessage: info?.lastAssistantMessage, stopReason: info?.stopReason };
}

/**
 * 运行集主证（#169）：agents.get 里还在 = 进程内还挂着。宿主把会话 dispose 掉就从
 * 运行集摘除（"the agent was disposed outside the bridge"），所以它能证活，不能证死。
 */
function dshAlive(agents, key) {
  return typeof agents?.get === 'function' && agents.get(key) !== undefined;
}

/**
 * 三态判活（#164）：'alive' | 'dead' | 'unknown'。
 *
 * 换绑（set childId 换人）必须分清「老会话死了该放行」与「老会话还活着必须拦」——
 * 布尔 isLive 在探测失败时只能猜，猜错就是把副本交给第二个写者。所以只认执行器
 * 自己实现的 liveness；没实现或探测抛错一律 unknown（调用方保守拒绝，判不了不放行）。
 *
 * @param {object|null} executor
 * @param {string} childId
 * @param {{parentId?:string}} [opts] 被判会话自己的父会话 id（探测范围用它，不用调用方的）
 * @returns {Promise<'alive'|'dead'|'unknown'>}
 */
export async function childLiveness(executor, childId, opts = {}) {
  const key = String(childId ?? '').trim();
  if (!key) return 'dead';
  if (!executor || typeof executor.liveness !== 'function') return 'unknown';
  try {
    const value = await executor.liveness(key, opts);
    return value === 'alive' || value === 'dead' ? value : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * DSH 子 Agent 执行器：把 ctx 的 subagents / agents 包成接口。
 * 结束事件由宿主喂进来（`ex.emitEnd(info)`），因为 DSH 的 end 事件从 ctx 发，不从 subagents 发。
 *
 * @param {object} spec
 * @param {object} spec.subagents   ctx.get('subagents')
 * @param {object} [spec.agents]    ctx.get('agents')，只用于 isLive 的「进程内还活着」判据
 * @param {object} spec.parent      派单的父 Agent（DSH 要求每个子会话有 parent）
 * @param {object} [spec.route]     角色 → provider/model 的路由
 * @param {AbortSignal} [spec.signal]
 * @returns {object} 执行器
 */
export function makeDshExecutor({ subagents, agents, parent, route, signal } = {}) {
  if (typeof subagents?.startActivation !== 'function') {
    throw new TypeError('makeDshExecutor: 缺少 subagents.startActivation。');
  }
  if (!parent?.id) throw new TypeError('makeDshExecutor: 缺少 parent.id。');

  // 宿主把 AbortSignal 当必填：sendMessage 一进来就调 `signal.throwIfAborted()`，
  // listDescendants 也按 readonly signal 解引用。调用方（executorFor 等）不传 signal 时，
  // 闭包里必须归一成永不中止的真 signal，所有使用点共享这一份，不把 undefined 交给宿主。
  const hostSignal = signal ?? DETACHED_SIGNAL;

  const endHandlers = new Set();
  // DSH 的 listDescendants 是异步的，而 isLive 被 decideDispatch 同步调用 →
  // 先探一次缓存住，list() 再刷新。缓存为空时按「活着」处理（宁可不新建，也不重复开）。
  // #169 澄清：这份 continuable 集合回答的是「能不能复用」（宿主读目录不激活会话，
  // 已结束的 continuable 子会话仍在里面），**不是**「此刻还在不在跑」——判活不能用它，
  // liveness 只把它当死证（见下）。isLive 是 reuse/send 路径自己的判据，与 liveness 无关。
  let durable = null;
  // 探测失败（服务缺失/报错）标记：此时 isLive 按「不活」处理，避免死会话永远走 reuse。
  let probeFailed = false;

  async function refreshDurable(sig = hostSignal) {
    if (typeof subagents.listDescendants !== 'function') { probeFailed = false; return null; }
    try {
      const kids = await subagents.listDescendants(parent.id, sig);
      const set = new Set();
      for (const kid of Array.isArray(kids) ? kids : []) {
        if (kid?.mode !== 'continuable') continue;
        if (Number(kid?.depth) !== 1) continue;
        set.add(String(kid.id));
      }
      durable = set;
      probeFailed = false;
      return set;
    } catch {
      durable = null;
      probeFailed = true;
      return null;
    }
  }

  return {
    kind: 'dsh',
    async list(opts = {}) {
      if (!durable) await refreshDurable(opts?.signal ?? hostSignal);
      return [...(durable ?? [])].map((id) => ({ id }));
    },
    isLive(childId) {
      const key = String(childId ?? '');
      if (!key) return false;
      if (typeof agents?.get === 'function' && agents.get(key) !== undefined) return true;
      // 探测失败 ≠ 活着：按「不活」处理，让调用方降级 create 而不是反复 send 一个死会话。
      if (durable === null) return !probeFailed;
      return durable.has(key);
    },
    /**
     * 三态判活（#164 / #169）：换绑要区分「老会话还活着」与「老会话已死」。
     *
     * 证据只有两种，别无其它：
     *   ① agents.get(key) 在运行集里 → 'alive'（主证）；
     *   ② 在被判会话**自己的父会话**目录（`opts.parentId`，由调用方从会话标记里取）里
     *      找得到、而运行集里没有 → 存在过且已结束 → 'dead'（明确死证）。
     * continuable 目录回答「能不能复用」，运行中的 continuable 子会话也在里面 ——
     * 所以「在目录里」本身什么都不证明，必须与运行集对照才有意义。
     * 其余一律 'unknown'：探测范围拿不到、目录读失败、id 不在该父会话目录里，
     * 都只说明「没有死亡证据」，不能兜成 dead（#169 修的就是「没证据当成证据是死」）。
     * 每次现场探测，不用 decideDispatch 那份缓存（它只在缓存为空时刷新）。
     */
    async liveness(childId, opts = {}) {
      const key = String(childId ?? '');
      if (!key) return 'dead';
      if (dshAlive(agents, key)) return 'alive';
      const parentText = String(opts?.parentId ?? '').trim();
      if (!parentText || typeof subagents.listDescendants !== 'function') return 'unknown';
      try {
        const kids = await subagents.listDescendants(parentText, hostSignal);
        for (const kid of Array.isArray(kids) ? kids : []) {
          if (String(kid?.id) === key && kid?.mode === 'continuable') return 'dead';
        }
        return 'unknown';
      } catch {
        return 'unknown';
      }
    },
    async start({ childId, label, prompt, cwd, route: routeOverride, signal: sig, readOnly = false, sandboxMode } = {}) {
      // 「怎么起」在 lib/adapters/dsh.js；这里只保留 ctx 与本实例的状态。
      const started = await dshAdapter.start({
        subagents, agents, parent, route: routeOverride ?? route, signal: sig ?? hostSignal,
        childId, label, prompt, cwd, readOnly,
        sandboxMode: sandboxMode ?? (readOnly ? 'read-only' : ''),
      });
      return { childId: started.childId, sandboxPinned: started.sandboxPinned };
    },
    async send({ childId, text, signal: sig } = {}) {
      if (typeof subagents.sendMessage !== 'function') {
        const err = new Error('执行器不支持 sendMessage（宿主没提供）。');
        err.code = 'NO_SEND_MESSAGE';
        throw err;
      }
      await subagents.sendMessage(parent, String(childId), [{ type: 'text', text: String(text ?? '') }], { signal: sig ?? hostSignal });
    },
    onEnd(handler) {
      if (typeof handler !== 'function') return () => {};
      endHandlers.add(handler);
      return () => endHandlers.delete(handler);
    },
    /** 宿主把 subagent/end 原样喂进来。 */
    emitEnd(info) {
      const end = normalizeEnd(info);
      if (!end.childId) return;
      // 先喂 adapter：在 onEnd 回调里接着 wait() 的消费者必须能命中已结束的记录。
      dshAdapter.emitEnd(end);
      for (const handler of [...endHandlers]) {
        try { handler(end); } catch { /* 一个订阅者炸了不影响别人 */ }
      }
    },
    /** 中止一个子会话（可选能力；CLI 执行器是 kill 进程，这里转宿主 interrupt）。 */
    stop(childId) {
      return dshAdapter.interrupt({ childId: String(childId) }, { subagents, parent });
    },
  };
}

/**
 * 把一个子会话钉成只读。
 *
 * 为什么只能这么钉：`SubagentStartRequest` 里没有沙箱字段（子会话只继承父的**显式**覆盖，
 * `dsh-subagent/lib/types/child-agent.js` 的 `captureDelegatedPolicyOverrides`），
 * 所以「审校子会话强制 read-only」在派单请求里写不进去。宿主真正认的杠杆是
 * Session 上的 `sandbox/mode` 事件（`dsh-sandbox-policy` 的 `setSandboxMode` 就是
 * `session.append('sandbox/mode', { mode })`），沙箱投影逐次折叠它，
 * 之后的 bash/pwsh/文件工具每次调用都按 read-only 收权（Windows 走 windows-acl
 * 零授权 runner，是内核级拦截，不是提示词自律）。
 *
 * 数据只传 `{ mode }`：该事件的 schema 允许可选的 `source`，但唯一取值是 `"delegation"`，
 * 那是宿主自己写委托来源用的，插件冒充等于在日志里说谎。
 *
 * ponytail: 钉板发生在 `startActivation` 返回之后，与子会话自己的第一轮是同一条时间线上的
 * 竞速。这个窗口确实存在，但子会话要写东西得先跑完一整轮模型往返（秒级），而 `append` 就在
 * `startActivation` 返回后几微秒内发生 —— 实际撞不上，所以不留兜底闸（原先那道「指纹变了就
 * 判结论过期」的闸已随本改动删掉）。真见到这个窗口被撞上，再加「结算前读一次沙箱投影、确认
 * 是 read-only 才收 PASS」的检查。
 *
 * @param {object} agents ctx.get('agents')（缺席时无从钉，返回 false）
 * @param {string} childId 刚起的子会话 id
 * @returns {boolean} 是否真的追加成功
 */
/** sandbox/mode 事件认的两档（danger-full-access 不归派单方给）。 */
export const SANDBOX_MODES = ['read-only', 'workspace-write'];

/**
 * 这个沙箱档位会不会把「起子进程」也一起拦掉（#176）。
 *
 * 两档受限沙箱都拦 named pipes，而 Node 的 `child_process` 默认 `stdio: 'pipe'` ——
 * 于是 `node --test`、靠收输出的 `git` 一律 EPERM。这是**插件钉出来的事实**，不是审校者
 * 能在报告里自述的东西（报告写一句「我也 EPERM 了」人人会写，照抄就等于给沙箱开后门），
 * 所以由派单那一步算出来落进台账，合并闸只读台账。
 *
 * 未钉 / 未知档位一律按「不拦」返回 false —— 调用方只在真的钉住时落这条事实，
 * 缺字段时合并闸照旧拒（fail closed），不会因为这里判错而放宽。
 * @param {string} mode 'read-only' | 'workspace-write' | 其它（未钉）
 * @returns {boolean}
 */
export function sandboxBlocksSpawn(mode) {
  return SANDBOX_MODES.includes(String(mode ?? '').trim());
}

/**
 * 把一个子会话钉到指定沙箱档位。pinReadOnly 的通用版：审校要跑 demo 时
 * 钉 workspace-write，但边界是它自己的 workspace root —— 所以调用方必须同时
 * 把 cwd 指到一次性草稿副本（见 lib/concerto-dispatch.js 的 makeReviewScratch），
 * 否则 workspace-write 等于把真副本写权交出去。
 * @param {object} agents ctx.get('agents')（缺席时无从钉，返回 false）
 * @param {string} childId 刚起的子会话 id
 * @param {string} [mode] 'read-only'（默认）| 'workspace-write'
 * @returns {boolean} 是否真的追加成功
 */
export function pinSandbox(agents, childId, mode = 'read-only') {
  const id = String(childId ?? '');
  const m = String(mode ?? '').trim() || 'read-only';
  if (!id || !SANDBOX_MODES.includes(m)) return false;
  const session = agents?.get?.(id)?.session;
  if (!session || typeof session.append !== 'function') return false;
  // append 会做事件 schema 校验，会话已关也可能抛 —— 这里绝不能把派单带崩，
  // 钉不上就返回 false，由调用方如实交代（没有别的兜底，所以措辞必须诚实）。
  try {
    session.append('sandbox/mode', { mode: m });
    return true;
  } catch {
    return false;
  }
}

export function pinReadOnly(agents, childId) {
  return pinSandbox(agents, childId, 'read-only');
}

/**
 * 本机 CLI 执行器：每条 issue 起一个进程，stdout 当报告、退出码当成败。
 * 这是「外部 Agent 也能挂进来」的实证 —— claude / codex / 任何读 stdin 写 stdout 的脚本都行。
 *
 * @param {object} spec
 * @param {string} spec.command       可执行文件（如 'node'、'claude'）
 * @param {string[]|Function} spec.args 固定参数数组，或 (ctx) => string[]
 * @param {Function} [spec.cwdOf]      (ctx) => cwd，默认 ctx.cwd
 * @param {number} [spec.timeoutMs]    默认 30 分钟
 * @param {Function} [spec.spawnFn]    注入用（测试里换成假 spawn）
 * @returns {object} 执行器
 */
export function makeCliExecutor({ command, args = [], cwdOf = null, timeoutMs = 30 * 60 * 1000, spawnFn = null, heartbeatRoot = '' } = {}) {
  if (!command) throw new TypeError('makeCliExecutor: 缺少 command。');

  const endHandlers = new Set();
  const live = new Set();     // childId 集合：本实例起的、还没结束的
  const ended = new Set();    // 结束事件早于 live.add 到达的 id（同步 spawn 才会撞）
  const gone = new Set();     // #169：本实例亲眼看到结束事件的 id —— 只有这些能判 dead
  // 长驻宿主里 gone 只增不减会无上限。留最近 GONE_LIMIT 条：被挤掉的会话退回 unknown
  // （判不了就不放行），方向是保守拒绝，不是静默放行。
  const GONE_LIMIT = 1024;
  const handles = new Map();  // childId -> adapter 的 entry：send/interrupt 只命中本实例的进程

  // #172 E1 心跳（live-*.json 的唯一写者）：CLI 执行器把 live/gone 集按 §1 形状落盘，
  // classify() 只读不写。DSH 执行器走进程内运行集，绝不写这个文件（§5）。
  // `at` 每项单独打（§1：每条自带时间戳），心跳定时刷新，否则长跑会话 30s 后就过期 → 恒 UNKNOWN。
  // `parentId` 恒空（#172 二审已注明，不是漏接）：cliAdapter 起进程时拿不到父会话 id
  // （派单出参里没有它，见 concerto-dispatch-send.js 的 ex.start），判定也不读它 ——
  // 换绑闸用的 parentId 来自会话标记 marks（tools-concerto-set.js）。§1 形状保留该键，值为 ''。
  const liveAt = new Map();   // childId -> 最近一次确认在跑的毫秒
  const goneAt = new Map();   // childId -> { parentId, at }
  let beatRoot = String(heartbeatRoot ?? '');
  let beatTimer = null;

  function flushBeat() {
    if (!beatRoot) return;
    try {
      const nowMs = Date.now();
      for (const key of live) liveAt.set(key, nowMs);
      const body = {
        live: [...live].map((sid) => ({ sid, parentId: '', at: liveAt.get(sid) ?? nowMs })),
        gone: [...gone].map((sid) => ({ sid, parentId: goneAt.get(sid)?.parentId ?? '', at: goneAt.get(sid)?.at ?? nowMs })),
      };
      // 原子替换复用 fs-lock 的唯一原语（tmp → rename → 读回校验），不新造写盘；
      // 写不进去不影响执行，过期自然降 UNKNOWN。
      writeFileAtomic(join(beatRoot, LIVE_DIR, liveFile('cli')), JSON.stringify(body));
    } catch { /* 心跳写不进去不影响执行；过期自然降 UNKNOWN */ }
  }

  function startBeat(cwd) {
    // 上限（已知限制）：同一实例服务第二个仓根时心跳仍写第一个根，只为单仓宿主设计。
    // 根只认 livenessRoot（与读者、台账同源）：副本 cwd 一律剥回主仓，落点不随布局漂移。
    // 显式 heartbeatRoot 优先（宿主知道仓根时传它，cwd 在无关目录也写得回主仓）。
    if (!beatRoot) beatRoot = livenessRoot(cwd);
    flushBeat();
    if (beatTimer || !beatRoot) return;
    beatTimer = setInterval(flushBeat, 10 * 1000);
    beatTimer.unref?.(); // 别把宿主进程钉住
  }

  function stopBeatIfIdle() {
    if (live.size === 0 && beatTimer) { clearInterval(beatTimer); beatTimer = null; }
  }

  function emit(end) {
    // 正常结束：live 里有它 → 清掉，不值得记。live 里没有 = 结束比 live.add 还早。
    if (!live.delete(end.childId)) ended.add(end.childId);
    gone.add(end.childId);
    if (gone.size > GONE_LIMIT) gone.delete(gone.values().next().value);
    goneAt.set(end.childId, { parentId: String(end.parentId ?? ''), at: Date.now() });
    liveAt.delete(end.childId);
    handles.delete(end.childId);
    flushBeat();
    stopBeatIfIdle();
    for (const handler of [...endHandlers]) {
      try { handler(end); } catch { /* 同上 */ }
    }
  }

  return {
    kind: 'cli',
    async list() {
      return [...live].map((id) => ({ id }));
    },
    isLive(childId) {
      return live.has(String(childId ?? ''));
    },
    /**
     * 三态判活（#169）：本进程没起过 / 宿主重启前的老会话都不在 live 里 ——
     * 「没见过」只是没有证据，不是证据说它死了。只有本实例亲眼看到结束事件的
     * （gone）才判 dead，其余 unknown，把决定权交回调用方（保守拒绝）。
     */
    async liveness(childId) {
      const key = String(childId ?? '');
      if (!key) return 'dead';
      if (live.has(key)) return 'alive';
      if (gone.has(key)) return 'dead';
      return 'unknown';
    },
    async start({ childId, label, prompt, cwd, signal } = {}) {
      // 「怎么起进程」在 lib/adapters/cli.js；这里只保留本实例的订阅者与活跃集。
      const started = await cliAdapter.start({
        command, args, cwdOf, timeoutMs, spawnFn, childId, label, prompt, cwd, signal, onEnd: emit,
      });
      handles.set(started.childId, started.handle);
      live.add(started.childId);
      liveAt.set(started.childId, Date.now());
      // 注入的 spawn 可在 start 内同步结束：那时 live.add 会补回一条已死的记录。
      if (ended.delete(started.childId)) { live.delete(started.childId); handles.delete(started.childId); }
      startBeat(cwd);
      return { childId: started.childId };
    },
    async send({ childId, text } = {}) {
      cliAdapter.send({ childId, text, run: handles.get(String(childId ?? '')) });
    },
    onEnd(handler) {
      if (typeof handler !== 'function') return () => {};
      endHandlers.add(handler);
      return () => endHandlers.delete(handler);
    },
    stop(childId) {
      return cliAdapter.interrupt({ childId: String(childId), run: handles.get(String(childId ?? '')) });
    },
  };
}

/** 陈旧心跳的垃圾年龄（#252）：超过 7 天没更新的 live-*.json 一律当垃圾。 */
export const LIVE_STALE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 启动收敛（#252）：删掉 `.Concerto/runtime/` 里超过 maxAgeMs 的 `live-*.json`。
 *
 * 每个 CLI 进程启动都新建一个心跳文件（名字编 pid+bootId，天然不互相覆盖），没人删就只增不减：
 * 本仓实测攒到 77 个，全是自检 demo 留下的 `sid:'same'` 垃圾。判据只认文件名 + mtime，
 * 内容一律不解析 —— 删错的代价是那次判活退回 UNKNOWN（保守拒绝），不是假 alive/dead，
 * 所以按年龄一刀切是安全的。墓碑 `settled-*.jsonl` 不归这里管（scripts/settled-compact.mjs）。
 *
 * @param {{dirs?:string[], maxAgeMs?:number, now?:number}} opts dirs 是仓根或任何会被 livenessRoot 归一的路径
 * @returns {{removed:string[], kept:number}} removed 是删掉的文件全路径
 */
export function sweepStaleLiveness({ dirs = [], maxAgeMs = LIVE_STALE_MS, now = Date.now() } = {}) {
  const removed = [];
  let kept = 0;
  const seen = new Set();
  for (const raw of Array.isArray(dirs) ? dirs : []) {
    const key = String(raw ?? '').trim();
    if (!key) continue; // 空路径会被 join 成相对路径，等于对着 cwd 乱删
    let runtimeDir;
    try { runtimeDir = join(livenessRoot(key), LIVE_DIR); } catch { continue; }
    if (seen.has(runtimeDir)) continue; // 同一主仓会被多个 dirs 命中（副本 / 子仓），只扫一次
    seen.add(runtimeDir);
    let names;
    try { names = readdirSync(runtimeDir); } catch { continue; } // 没有 runtime 目录 = 没东西要清
    for (const name of names) {
      if (!name.startsWith('live-') || !name.endsWith('.json')) continue;
      const file = join(runtimeDir, name);
      try {
        const st = statSync(file);
        if (!st.isFile() || now - st.mtimeMs <= maxAgeMs) { kept += 1; continue; }
        unlinkSync(file);
        removed.push(file);
      } catch {
        kept += 1; // 删不动就留着：多一个垃圾文件不影响判活，别为它挡启动
      }
    }
  }
  return { removed, kept };
}

// ---------------------------------------------------------------------------
// 自检：一个假执行器跑通 dispatchIssue，一个真 CLI 执行器跑通 start → 结束事件
// ---------------------------------------------------------------------------

async function demo() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`FAIL: ${msg}`); };
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { dispatchIssue, settleIssue } = await import('./concerto-dispatch.js');

  // ① 接口校验
  assert(executorProblem(null) !== null, 'null 不是执行器');
  assert(executorProblem({ start() {}, send() {}, list() {}, isLive() {} }) === null, '四方法齐就够');
  assert(executorProblem({ start() {} }, { needEnd: true }) !== null, '缺 onEnd 要报');

  // ② 假执行器：dispatchIssue 全程不碰 DSH（目录须是真 git 仓库 → worktree 副本）
  const dir = await mkdtemp(join(tmpdir(), 'cs-exec-'));
  // #252：本自检会真起 CLI 执行器，心跳默认落 livenessRoot(cwd)；不传 heartbeatRoot 时任一次
  // 不带 cwd 的 start 都会落到 process.cwd()（在仓库根跑一次就在真仓 `.Concerto/runtime/`
  // 留一个 live-cli-*.json，仓里已积 77 个）。自检一律显式给临时根，跑完删掉。
  const heartRoot = await mkdtemp(join(tmpdir(), 'cs-exec-beat-'));
  try {
    await writeFile(join(dir, 'a.txt'), 'A\n');
    const gitRun = async (cmd, opts = {}) => {
      const { exec } = await import('node:child_process');
      return await new Promise((resolve) => {
        exec(cmd, { cwd: opts.cwd ?? dir }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr }));
      });
    };
    await gitRun('git init -q', { timeoutMs: 30000 });
    await gitRun('git -c user.name=t -c user.email=t@t commit --allow-empty -q -m init', { timeoutMs: 30000 });
    const calls = { start: [], send: [] };
    const fake = {
      kind: 'fake',
      async list() { return []; },
      isLive() { return false; },
      async start({ childId, prompt, cwd }) { calls.start.push({ childId, prompt, cwd }); return { childId }; },
      async send({ childId, text }) { calls.send.push({ childId, text }); },
      onEnd() { return () => {}; },
    };
    const runCommand = async (cmd, opts = {}) => {
      const { exec } = await import('node:child_process');
      return await new Promise((resolve) => {
        exec(cmd, { cwd: opts.cwd ?? dir }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr }));
      });
    };
    const first = await dispatchIssue({
      dir, issue: { id: '1', folders: ['src'] }, role: 'implementer', prompt: '干活',
      parent: { id: 'p1' }, executor: fake, runCommand,
    });
    assert(first.ok && first.mode === 'create', 'create via fake executor: ' + JSON.stringify(first));
    assert(calls.start.length === 1, 'fake executor got exactly one start');
    assert(calls.start[0].prompt.includes('干活'), 'prompt reached the executor');

    const settled = await settleIssue(dir, '1', { ok: true, report: '写完了' });
    assert(settled.status === 'REVIEW', 'settle goes to REVIEW');

    // ③ 真 CLI 执行器：node 读 stdin 回一行，走完 start → onEnd
    const cli = makeCliExecutor({ command: process.execPath, args: ['-e', 'process.stdin.on("data", d => process.stdout.write("got:" + String(d).trim()))'], heartbeatRoot: heartRoot });
    const ended = new Promise((resolve) => { cli.onEnd(resolve); });
    const started = await cli.start({ childId: 'cli-1', prompt: 'hello', cwd: dir });
    assert(started.childId === 'cli-1', 'cli keeps given childId');
    assert(cli.isLive('cli-1') === true, 'cli run is live while running');
    const end = await ended;
    assert(end.childId === 'cli-1', 'cli end carries childId: ' + JSON.stringify(end));
    assert(end.stopReason === 'completed', 'cli exit 0 → completed');
    assert(String(end.lastAssistantMessage?.[0]?.text ?? '').includes('got:hello'), 'cli stdout became the report');
    assert(cli.isLive('cli-1') === false, 'cli run gone after exit');

    // ④ 只读钉板：reviewer 子会话一建好就追加 sandbox/mode=read-only
    const appended = [];
    const fakeAgents = { get: (id) => (id === 'rev-1' ? { id, session: { append: (type, data) => appended.push({ type, data }) } } : undefined) };
    assert(pinReadOnly(fakeAgents, 'rev-1') === true, '钉得住带 Session 的子会话');
    assert(appended.length === 1 && appended[0].type === 'sandbox/mode', '写的是 sandbox/mode 事件');
    assert(appended[0].data.mode === 'read-only', 'mode=read-only');
    assert(Object.keys(appended[0].data).length === 1, '只传 { mode }：source 是宿主自己的字段');
    assert(pinReadOnly(fakeAgents, 'nope') === false, '查不到会话就返回 false');
    assert(pinReadOnly(fakeAgents, '') === false, '空 id 返回 false');
    assert(pinReadOnly(null, 'rev-1') === false, '没有 agents 服务返回 false');
    // append 抛（会话已关 / schema 拒收）不能把派单带崩
    const angry = { get: () => ({ session: { append: () => { throw new Error('session closed'); } } }) };
    assert(pinReadOnly(angry, 'rev-1') === false, 'append 抛异常时返回 false 而不是冒泡');

    // 整条链：makeDshExecutor({readOnly:true}) → 子会话建好即钉板；readOnly:false 不碰
    const subs = {
      resolveMaxDepth: () => undefined,
      startActivation: async (spec) => ({ childId: spec.childId }),
      sendMessage: async () => 'm-1',
      getProvider: () => ({ prepareContinuable: () => ({}) }),
    };
    const pinned = makeDshExecutor({ subagents: subs, agents: fakeAgents, parent: { id: 'p1' } });
    const ro = await pinned.start({ childId: 'rev-1', label: 'issue:1', prompt: '审', cwd: dir, readOnly: true });
    assert(ro.sandboxPinned === true, 'readOnly:true → sandboxPinned:true');
    assert(appended.length === 2 && appended[1].data.mode === 'read-only', '执行器真的追加了只读事件');
    const rw = await pinned.start({ childId: 'rev-1', label: 'issue:1', prompt: '写', cwd: dir });
    assert(rw.sandboxPinned === false && appended.length === 2, '默认不钉只读');
    // ④b pinSandbox：workspace-write 档（审校草稿副本用），pinReadOnly 是它的 read-only 薄包装
    assert(pinSandbox(fakeAgents, 'rev-1', 'workspace-write') === true, 'pinSandbox 钉 workspace-write');
    assert(appended.at(-1).data.mode === 'workspace-write', 'mode=workspace-write');
    assert(pinSandbox(fakeAgents, 'rev-1', 'danger-full-access') === false, '不认识的 mode 返回 false（绝不放大权限）');
    assert(pinSandbox(fakeAgents, 'rev-1') === true && appended.at(-1).data.mode === 'read-only', '缺省 mode=read-only');
    const ww = await pinned.start({ childId: 'rev-1', label: 'issue:1', prompt: '跑demo', cwd: dir, sandboxMode: 'workspace-write' });
    assert(ww.sandboxPinned === true && appended.at(-1).data.mode === 'workspace-write', '执行器 start({sandboxMode}) 透传钉板');

    // ⑤ 适配器注册表 / 能力清单 / 归一化产出（桥的库层，不真起会话）
    assert(resolveAdapter('dsh') !== null && resolveAdapter('cli') !== null, 'dsh/cli 都能解析');
    assert(resolveAdapter('nope') === null, '不认识的名字返回 null');
    const dshCaps = capsFor('dsh');
    assert(Object.keys(dshCaps).length === 6 && Object.values(dshCaps).every(Boolean), 'dsh 六项能力全 true');
    const cliNeeds = checkCaps('cli', ['sandbox', 'interrupt']);
    assert(cliNeeds.ok === false && cliNeeds.code === 'CAPS_MISSING', 'cli 缺 sandbox 派单前就拦');
    assert(cliNeeds.missing.length === 1 && cliNeeds.missing[0] === 'sandbox', 'missing 只列真正缺的');
    assert(checkCaps('cli', ['interrupt']).ok === true, 'cli 有 interrupt');
    assert(checkCaps('nope', ['tools']).code === 'CAPS_UNKNOWN_ADAPTER', '未注册适配器单独报');

    const okOut = normalizeOutcome({ stopReason: 'completed', report: '写完了', verdict: 'VERDICT: PASS' });
    assert(okOut.status === 'ok' && okOut.report === '写完了' && okOut.verdict === 'VERDICT: PASS', 'completed + 报告 → ok');
    const failOut = normalizeOutcome({ stopReason: 'error', exitCode: 1 });
    assert(failOut.status === 'fail' && failOut.exitCode === 1, '异常产出 → fail');
    const timedOut = normalizeOutcome({ stopReason: 'timeout' });
    assert(timedOut.status === 'fail', '超时无报告 → fail');
    const partial = normalizeOutcome({ exitCode: 0 });
    assert(partial.status === 'unknown' && partial.report === '', '只有 exitCode → unknown');
    assert(normalizeOutcome({ stopReason: 'completed' }).status === 'unknown', 'completed 但没报告 → unknown');
    assert(normalizeOutcome({ lastAssistantMessage: [{ type: 'text', text: '有字' }] }).status === 'unknown', '无 stopReason 只有字 → unknown');
    assert(normalizeOutcome({}).status === 'unknown', '空产出 → unknown');
    const aborted = normalizeOutcome({ stopReason: 'interrupted', lastAssistantMessage: [{ type: 'text', text: '半截' }] });
    assert(aborted.status === 'fail' && aborted.report === '半截', '被中断的半截产出不判 ok');

    // end 先于 wait 到达：必须立刻拿到结果，不能挂到天荒地老
    pinned.emitEnd({ childId: 'late', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '早结束了' }] });
    const late = await Promise.race([dshAdapter.wait({ childId: 'late' }), new Promise((r) => setTimeout(() => r('HUNG'), 300))]);
    assert(late !== 'HUNG' && late.status === 'ok' && late.report === '早结束了', 'wait 认得已结束的 id（不挂起）');

    // 同一 id 上两个 wait()：两个都得拿到终态，不能被后一个覆盖
    const a = dshAdapter.wait({ childId: 'twice' });
    const b = dshAdapter.wait({ childId: 'twice' });
    pinned.emitEnd({ childId: 'twice', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '两个都拿' }] });
    const [ra, rb] = await Promise.race([Promise.all([a, b]), new Promise((r) => setTimeout(() => r(['HUNG', 'HUNG']), 300))]);
    assert(ra?.report === '两个都拿' && rb?.report === '两个都拿', '多个 wait() 都收到终态');

    // 终态只留最近 50 条：第 51 条把最旧的挤掉，最旧的那个 wait 只回 unknown，不挂起
    for (let i = 0; i < 51; i += 1) {
      pinned.emitEnd({ childId: 'cap-' + i, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'r' + i }] });
    }
    const gone = await Promise.race([dshAdapter.wait({ childId: 'cap-0' }), new Promise((r) => setTimeout(() => r('HUNG'), 300))]);
    assert(gone !== 'HUNG' && gone.status === 'unknown', '终态被挤出 50 条上限 → 立即回 unknown');
    const kept = await dshAdapter.wait({ childId: 'cap-50' });
    assert(kept.report === 'r50', '最近 50 条仍命中缓存');

    const endPromise = dshAdapter.wait({ childId: 'wait-1' });
    pinned.emitEnd({ childId: 'wait-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: '好的' }] });
    const waited = await endPromise;
    assert(waited.status === 'ok' && waited.report === '好的', 'wait 从 end 事件拿归一化产出');
    const waitedAgain = await Promise.race([dshAdapter.wait({ childId: 'wait-1' }), new Promise((r) => setTimeout(() => r('HUNG'), 300))]);
    assert(waitedAgain !== 'HUNG' && waitedAgain.report === '好的', '已结束的 id 再 wait 也立即拿终态');

    // CLI 侧同一个坑：进程已退出，拿着旧 handle 再 wait 不能挂
    const cliWaitRun = await cliAdapter.start({ command: process.execPath, args: ['-e', 'process.stdout.write("done")'], prompt: 'x', childId: 'cli-wait' });
    const cliFirst = await cliAdapter.wait(cliWaitRun.handle);
    const cliAgain = await Promise.race([cliAdapter.wait(cliWaitRun.handle), new Promise((r) => setTimeout(() => r('HUNG'), 300))]);
    assert(cliFirst.status === 'ok' && cliAgain !== 'HUNG' && cliAgain.status === 'ok', 'CLI 已结束 handle 再 wait 也不挂');

    // 两个 CLI 执行器用同一 childId：send/interrupt 不串实例
    const { EventEmitter } = await import('node:events');
    const kids = [];
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { written: [], write(v) { this.written.push(v); return true; }, end() {} };
      child.kill = () => { child.killed = true; };
      return child;
    };
    const spawnKid = () => { const c = fakeSpawn(); kids.push(c); return c; };
    const exA = makeCliExecutor({ command: 'x', spawnFn: spawnKid, heartbeatRoot: heartRoot });
    const exB = makeCliExecutor({ command: 'x', spawnFn: spawnKid, heartbeatRoot: heartRoot });
    const ka = await exA.start({ childId: 'same', prompt: 'a' });
    const kb = await exB.start({ childId: 'same', prompt: 'b' });
    assert(ka.childId === kb.childId, '共用同一个 childId');
    assert(exA.isLive('same') === true && exB.isLive('same') === true, '两个实例各自认为活着');
    exB.send({ childId: 'same', text: '给B' });
    assert(kids[1].stdin.written.join('') === '给B\n' && kids[0].stdin.written.length === 0, 'send 只写本实例的进程');
    exB.stop('same');
    assert(kids[1].killed === true && !kids[0].killed, 'stop 只杀本实例的进程');
    kids[0].emit('close', 0);   // A 的进程自己结束
    assert(exA.isLive('same') === false && exB.isLive('same') === true, '结束事件只改本实例的活跃集');
    kids[1].emit('close', 0);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(heartRoot, { recursive: true, force: true }).catch(() => {});
  }
  console.log('executor: demo OK');
}

if (process.argv[1]?.endsWith('executor.js')) demo().catch((error) => { console.error(error); process.exitCode = 1; });
