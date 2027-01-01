// lib/mcp.js —— 把 lib/ops.js 的 OPS 契约暴露成 MCP stdio server。
//
// 用途：外部 Agent（Claude Desktop / codex / 任何 MCP 客户端）不开 DSH 宿主也能操作 concerto。
// 运行：node lib/mcp.js --root <仓库目录>  （默认取 cwd）
// 形态：stdin/stdout NDJSON JSON-RPC，不监听端口不联网；调试输出只走 stderr。
//
// 三条硬规矩（对应 lib/ops.js 的文件头契约）：
// 1. tools/list 必须由 OPS 表自动生成 —— 不许手写第二份工具定义，OPS 加了 op 这里自动跟上。
// 2. tools/call 只做一层转接：run({ name, args, work })，work 取 args.work 否则用 --root。
// 3. 工具异常一律包成 isError:true 返回，不许把异常抛回协议层把 stdio 流搞挂。
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPS, opSchema } from './ops.js';
import { headlessProvides } from './capabilities.js';
import { probeAll, providesFromProbes } from './capability-probe.js';
import { ROLE_CARDS, roleCardText } from './concerto-roles.js';
import { discoverRepos } from './concerto-repo.js';
import { appendOpsAudit } from './session-roles.js';
import { createTools } from './tools.js';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'concerto', version: readPackageVersion() };
const SKILL_URIS = ['skills/agent-team-autonomy/SKILL.md'];
// SKILL.md 与角色卡是插件自带资产，跟 --root（目标仓库）无关，一律按本包位置解析。
const MODULE_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');

/** A4-3：hub / 无宿主面 provides 实测结果的 TTL（到期重探）。 */
export const HEADLESS_CAPS_TTL_MS = 60_000;

/** 缓存条目上限：超限按插入顺序淘汰最旧（#491）。 */
export const HEADLESS_CAPS_CACHE_MAX = 64;

/** 归一 workDir（resolve）→ { at, provides }：无宿主面 provides 缓存（TTL 内不重复起进程探测）。 */
const headlessCapsCache = new Map();

/** A4-3：posthoc 兜底命中计数（C13 用它断言规范路径不再靠 `is not a function` 认亲）。 */
let posthocHits = 0;
export function headlessPosthocHits() {
  return posthocHits;
}
export function resetHeadlessPosthocHits() {
  posthocHits = 0;
}

/**
 * 无宿主面本次运行的 provides：
 *   - 有探针的键（PROBE_CAP_KEY 值域里非 host.* 的：git.write / gh.cli / drainer）← probeAll 实测
 *     （这里不传 sent：drainer 恒落 NO_DRAINER「未注入消费证据 = 未实测」fail-closed，真会 true 的只有 git.write / gh.cli）；
 *   - 声明类键（host.*）← 保持 `headlessProvides()` 的 false（无宿主注入是事实，探针改不掉）；
 *   - 探针整轮抛错 → fail-closed 回落 `headlessProvides()`（不阻断 op 调用）。
 * 首调同步 await（不做后台预热：测试与调用方都拿得到实测态，口径单一）。
 */
export async function headlessCapabilities(workDir, { probe = probeAll, now = Date.now } = {}) {
  const key = workDir ? resolve(workDir) : workDir;
  const hit = headlessCapsCache.get(key);
  if (hit && now() - hit.at < HEADLESS_CAPS_TTL_MS) return hit.provides;
  let measured = {};
  try {
    measured = providesFromProbes(await probe({ cwd: key }));
  } catch { /* fail-closed：下面按 headlessProvides() 全 false 走 */ }
  const provides = mergeHeadlessProvides(measured);
  headlessCapsCache.delete(key); // 刷新插入顺序，淘汰时它算最新
  headlessCapsCache.set(key, { at: now(), provides });
  while (headlessCapsCache.size > HEADLESS_CAPS_CACHE_MAX) {
    headlessCapsCache.delete(headlessCapsCache.keys().next().value);
  }
  return provides;
}

/**
 * 实测 provides 合并进声明基底：host.* 是声明类键，实测值一律跳过（sandbox 探针归 host.subagents，
 * 不许靠它把声明 false 改成 true）。导出是为了让这条守卫有反证（C14 喂 host.subagents:{ok:true}）。
 */
export function mergeHeadlessProvides(measured) {
  const provides = { ...headlessProvides() };
  for (const [key, value] of Object.entries(measured ?? {})) {
    if (key.startsWith('host.')) continue; // 声明类键不许被实测覆盖
    provides[key] = value;
  }
  return provides;
}

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * tools/list 的条目：名字与描述直接取 OPS 表，inputSchema 用契约自带的 opSchema。
 * 导出给同样要挂 OPS 全表的入口复用（hub 的 /mcp，见 lib/concerto-hub.js）——
 * 两处各写一份 OPS→schema 映射就是契约分叉：OPS 加一个 op，stdin 面自动跟上，另一处不会。
 */
export function opsToolSpecs() {
  return OPS.map((op) => {
    const inputSchema = opSchema(op.name);
    // A3c-2：hostOnly op 可按席位转投递（createHeadlessRun 读 args.toSeat/requestId/traceId）。
    // 这三个字段不在 ops.js 的 op.params 里，schema 是 additionalProperties:false，
    // 不补进 inputSchema 外部客户端根本发现不了、严格校验的还会直接拒。
    if (op.hostOnly === true) {
      inputSchema.properties = {
        ...inputSchema.properties,
        toSeat: { type: 'string', description: '按席位转投递的目标席位（形如 lead:repo-a）' },
        requestId: { type: 'string', description: '相关号：投递/工单幂等键（缺省现生成）' },
        traceId: { type: 'string', description: '相关号：全链追踪 id（缺省取 requestId）' },
      };
    }
    return {
      name: op.name,
      description: `${op.summary}\n参数：${op.params.join('、') || '（无）'}`,
      inputSchema,
    };
  });
}

function skillPath() {
  for (const rel of SKILL_URIS) {
    const full = join(MODULE_ROOT, rel);
    if (existsSync(full)) return full;
  }
  return null;
}

function listResources() {
  const items = [];
  if (skillPath()) {
    items.push({ uri: 'concerto://skill', name: 'Concerto（协奏） SKILL.md', mimeType: 'text/markdown' });
  }
  for (const role of Object.keys(ROLE_CARDS)) {
    items.push({ uri: `concerto://role/${role}`, name: `Concerto（协奏） 角色卡：${role}`, mimeType: 'text/markdown' });
  }
  return items;
}

function readResource(uri) {
  if (uri === 'concerto://skill') {
    const file = skillPath();
    if (!file) throw new Error(`找不到 SKILL.md（本包 ${MODULE_ROOT} 下既无 skills/concerto/SKILL.md 也无 skills/agent-team-autonomy/SKILL.md）。`);
    return { contents: [{ uri, mimeType: 'text/markdown', text: readFileSync(file, 'utf8') }] };
  }
  if (typeof uri === 'string' && uri.startsWith('concerto://role/')) {
    const role = uri.slice('concerto://role/'.length);
    const text = roleCardText(role);
    if (!text) throw new Error(`未知角色：${role}（可选：${Object.keys(ROLE_CARDS).join('、') || '（无）'}）。`);
    return { contents: [{ uri, mimeType: 'text/markdown', text }] };
  }
  throw new Error(`未知资源 URI：${uri ?? '（空）'}（可用：${['concerto://skill', ...Object.keys(ROLE_CARDS).map((r) => `concerto://role/${r}`)].join('、')}）。`);
}

function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }; }

/**
 * 协议核心：一条 JSON-RPC 消息进，回包出（notification 回 null，不写 stdout）。
 * run 是 tools/call 的实现注入，签名 run({ name, args, work, principal }) → { ok, text }。
 * principal 是 stdio 连接的调用方身份（--principal / CONCERTO_PRINCIPAL），空串 = 未指定。
 */
export function createMcpServer({ run, root, principal = '' }) {
  const tools = opsToolSpecs();

  async function callTool(name, args) {
    if (!OPS.some((op) => op.name === name)) {
      return { content: [{ type: 'text', text: `未知工具：${name ?? '（空）'}（可用：${OPS.map((o) => o.name).join('、')}）。` }], isError: true };
    }
    try {
      const work = args?.work ? resolve(root, String(args.work)) : root;
      const res = await run({ name, args: args ?? {}, work, principal: String(principal ?? '').trim() });
      return {
        content: [{ type: 'text', text: String(res?.text ?? '') }],
        ...(res?.ok === false ? { isError: true } : {}),
      };
    } catch (err) {
      return { content: [{ type: 'text', text: `工具 ${name} 执行失败：${err?.message ?? err}` }], isError: true };
    }
  }

  /** @returns {Promise<object|null>} null 表示 notification，不回包 */
  async function handle(message) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return rpcError(message?.id, -32600, '请求不是合法的 JSON-RPC 2.0 消息。');
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;
    switch (method) {
      case 'initialize':
        return rpcResult(id, {
          protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {} },
          serverInfo: SERVER_INFO,
        });
      case 'notifications/initialized':
        return null;
      case 'ping':
        return isNotification ? null : rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools });
      case 'tools/call': {
        const out = await callTool(params?.name, params?.arguments);
        return isNotification ? null : rpcResult(id, out);
      }
      case 'resources/list':
        return rpcResult(id, { resources: listResources() });
      case 'resources/read': {
        try {
          return rpcResult(id, readResource(params?.uri));
        } catch (err) {
          return isNotification ? null : rpcError(id, -32602, String(err?.message ?? err));
        }
      }
      default:
        return isNotification ? null : rpcError(id, -32601, `未知 method：${method}`);
    }
  }

  return { handle };
}

/**
 * 无宿主一次调用的上下文（导出给测试固定形状）：调用方身份 = 连接凭证 principal。
 *
 * 按本仓既有约定（同 `lib/tools-op.js` 里 unmark 留痕的 `sessionIdOf(agent) || agent.name`）
 * 把 principal 落成 `exec.agent.name`，**故意不给 id**：`marks.json` 是按键（session id）记角色的，
 * 给 id 就可能被一个恰好同名的登记顶成 worker/reviewer 而白拿身份权。只给 name 时
 * `reviewIdentityOf` / `auditIdentityOf` 恒判 unknown —— review / audit / approve / skip* / 写域
 * 这些闸一点没放宽。「谁调的」不靠台账字段（那些留痕点自带 unknown 守卫），而是
 * OPS wrapper 出口的审计流水（`recordOpsCall` → `runtime/ops-<日期>.jsonl`）。
 *
 * 身份只落 `exec.agent` 一处：op 一律解构 `{deps,args,exec,dir}`，顶层再放一份 `agent`
 * 就是第二个事实源（改一处忘一处，读侧还得猜哪份是真的）。
 */
export function headlessRunContext(work, principal, extra) {
  const name = String(principal ?? '').trim();
  const base = name ? { dir: work, exec: { agent: { name } } } : { dir: work, exec: {} };
  if (!extra || typeof extra !== 'object') return base;
  // A3c §2.5/§2.7：转投递那一跳带相关号（origin=发起席位，path=转投路径，traceId 全链同一个）。
  // 只收白名单键 —— 不传 extra 时形状与老调用点完全一致，也不允许被 extra 覆写 exec。
  const ctx = { ...base };
  for (const key of ['origin', 'path', 'traceId', 'requestId', 'seatId']) {
    if (extra[key] !== undefined) ctx[key] = extra[key];
  }
  return ctx;
}

/** hostOnly op 名（A3c §2.9）：无宿主面不直接跑，改为按席位转投递。 */
const HOST_ONLY_OPS = OPS.filter((op) => op.hostOnly === true).map((op) => op.name);

/**
 * A3c-2 §2.9：hostOnly op 从无宿主面按席位转投递 —— 投递本身走 hub 的 seat.deliver
 * （信封 from 由 hub 按 principal 盖章、树边闸、poke、环检测都在那边），这里不自己写信箱。
 * toSeat 只认调用方给的（args.toSeat），不替它挑「第一个边允许的席位」。
 * 动态 import：concerto-hub 静态 import 本文件，静态反向会成环。
 */
let defaultSeatAdapters = null;

async function deliverToSeat({ work, op, args, principal, toSeat, requestId, traceId, path, adapters }) {
  const { createHub, codexAdapter } = await import('./concerto-hub.js');
  const { toSeat: _toSeat, ...opArgs } = args ?? {};
  // 审校 #483：seatDeliveryWhy 的 poke 判定完全依赖 adapters —— 临时 hub 漏传适配器时
  // probeSession 恒 unknown → why 恒 vacant，codex 的 poke 永不触发。缺省按生产入口
  // scripts/concerto-hub.mjs 的默认构造建 codex adapter；调用方/测试可用 adapters 注入。
  defaultSeatAdapters ??= { codex: codexAdapter({ principal: 'codex' }) };
  const hub = createHub({
    dir: join(String(work), '.Concerto', 'hub'),
    workspaces: [String(work)],
    adapters: adapters ?? defaultSeatAdapters,
  });
  return hub.seat.deliver({
    toSeat,
    op,
    args: opArgs,
    requestId,
    traceId,
    path: Array.isArray(path) ? path : [],
  }, principal);
}

/**
 * 无宿主的 run：借 createTools 的规格化操作表（工具层自己 catch 成 { ok, text }），
 * 不为 MCP 重写第二份 op 实现。dispatch/pr/watch 这类要宿主的 op 会拿到
 * ok:false 的失败回包而不是把 stdio 流搞挂 —— 语义与网页右栏一致。
 */
export function createHeadlessRun(root, { opRegistry: injectedRegistry, seatAdapters } = {}) {
  const opRegistry = injectedRegistry ?? createTools({
    workDir: (w) => (w ? resolve(root, String(w)) : root),
    // 这两个是宿主注入的纯函数，无宿主时可退回等价实现（与 tools.js demo 同款）：
    // 仓库扫描用 concerto-repo 的 discoverRepos；单仓/副本路径就是 issue.dir 或工作区根。
    listRepos: discoverRepos,
    resolveIssueDir: (_dir, issue) => issue?.dir ?? _dir,
  }).opRegistry;
  return async ({
    name, args, work, principal, requestId: inRequestId, seatId: inSeatId, traceId: inTraceId,
    origin, path,
  } = {}) => {
    const workDir = work ?? root;
    const argv = args ?? {};
    const seatId = String(inSeatId ?? '').trim();
    const targetSeat = String(argv.toSeat ?? '').trim();
    // 转投递分支：op 是 hostOnly、调用方指定了 toSeat、且这一跳不是「执行工单」（seatId 空）。
    // 执行工单由 seatExecutors 带 seatId 进 run，走下面正常执行，不再往外投（防环）。
    // 没给 toSeat 的 hostOnly 直调照旧落在能力闸上（OPS_NO_HOST 表依赖这份码）。
    if (targetSeat && !seatId && HOST_ONLY_OPS.includes(name)) {
      const reqId = String(inRequestId ?? argv.requestId ?? '').trim() || randomUUID();
      const trId = String(inTraceId ?? argv.traceId ?? '').trim() || reqId;
      const requester = String(principal ?? '').trim();
      if (!requester) {
        return { ok: false, text: `hostOnly op ${name} 无法转投递：缺少调用方身份 principal（stdio 连接未配置 --principal）。`, data: { code: 'SEAT_DELIVERY_UNAVAILABLE', source: 'mcp' } };
      }
      let receipt;
      try {
        receipt = await deliverToSeat({ work: workDir, op: name, args: argv, principal: requester, toSeat: targetSeat, requestId: reqId, traceId: trId, path, adapters: seatAdapters });
      } catch (error) {
        receipt = { ok: false, code: 'SEAT_DELIVERY_UNAVAILABLE', reason: String(error?.message ?? error) };
      }
      if (receipt?.ok === true) {
        return { ok: true, text: `已按席位投递 ${name} 到 ${receipt.toSeat ?? targetSeat}（phase=${receipt.phase ?? ''}${receipt.why ? `，why=${receipt.why}` : ''}，requestId=${receipt.requestId ?? reqId}，traceId=${receipt.traceId ?? trId}）`, data: receipt };
      }
      return { ok: false, text: `按席位投递 ${name} 失败：${receipt?.code ?? 'SEAT_DELIVERY_UNAVAILABLE'}（${receipt?.reason ?? ''}）`, data: { code: receipt?.code ?? 'SEAT_DELIVERY_UNAVAILABLE', ...(receipt?.reason ? { reason: receipt.reason } : {}), source: 'mcp' } };
    }
    let out = await opRegistry.run(
      name,
      { ...argv, work: workDir },
      { ...headlessRunContext(workDir, principal, { origin, path, traceId: inTraceId, requestId: inRequestId, seatId }), capabilities: await headlessCapabilities(workDir) },
    );
    // ponytail: 宿主注入的依赖（ensureConcerto / cancelIssue / loadSessionGithub…）在无宿主时不存在，
    // 工具里抛的 TypeError 被 op 层兜成 ok:false 且不带码。按错误文本补一个机器码，原文照旧透传
    // ——客户端据此能判「这条要宿主」而不是当成 bug。将来若依赖缺失有了真错误码，删掉这段兜底。
    if (out?.ok === false && !out.data?.code && /\bis not a function\b/.test(String(out.text ?? ''))) {
      // 前置闸能判的（NEEDS 有键的 op）已经在 ops.js 的 capabilityGate 拦掉（source:'precheck'）；
      // 这里只是漏网的 posthoc 兜底，两者靠 data.source 区分（#470）。
      posthocHits += 1;
      out = { ...out, data: { ...(out.data ?? {}), code: 'HOST_DEPS_MISSING', source: 'posthoc' } };
    }
    return out;
  };
}

/**
 * A3c-2：hub 的 seatExecutors（hub.seat.accept 执行工单时调）。
 * 执行体把工单的相关号原样带进 run（requestId / seatId / traceId）—— 少一个，
 * ops.run 就现生成 randomUUID，ledgerTxn.key 不再是 `${requestId}:${seatId}`，跨进程重投绕过幂等。
 * seatId 同时告诉 createHeadlessRun「这是执行这一跳」，不再二次投递。
 * 路径类入参与 lib/index.js 的 seatExecutorsFor 同口径：按 PATH_ARGS 表过 assertInWorkspace（越界即拒）。
 */
export function seatExecutors(root, { opRegistry, seatAdapters } = {}) {
  const run = createHeadlessRun(root, { opRegistry, seatAdapters });
  const results = (ticket) => ({
    ...(ticket?.requestId ? { requestId: ticket.requestId } : {}),
    ...(ticket?.traceId ? { traceId: ticket.traceId } : {}),
  });
  return Object.fromEntries(OPS.map((operation) => [operation.name, async ({ op, args, ticket, toSeat }) => {
    const name = String(op ?? operation.name);
    const { PATH_ARGS, assertInWorkspace } = await import('./concerto-hub.js');
    const argv = { ...(args ?? {}) };
    for (const key of PATH_ARGS[name] ?? []) {
      const raw = typeof argv[key] === 'string' ? argv[key].trim() : '';
      if (!raw) continue;
      const abs = resolve(root, raw);
      const denied = assertInWorkspace(abs, `席位工单 ${name} 的 ${key}`, { allowed: [root], raw });
      if (denied) {
        return { ok: false, code: denied.code, reason: denied.reason, ...results(ticket) };
      }
      argv[key] = abs;
    }
    // work 一律落回本工作区：票上的 work 不可信（越界的已在上面的白名单被拒）
    argv.work = root;
    const out = await run({
      name,
      args: argv,
      work: root,
      principal: ticket?.from?.session ?? ticket?.from?.seat ?? '',
      requestId: ticket?.requestId,
      seatId: ticket?.toSeat ?? toSeat,
      traceId: ticket?.traceId,
      origin: ticket?.from?.seat ?? '',
      path: ticket?.path ?? [],
    });
    if (out?.ok === false) {
      const code = (typeof out?.data?.code === 'string' && out.data.code) || 'OP_FAILED';
      return { ok: false, code, reason: String(out?.text ?? ''), ...results(ticket) };
    }
    return { ok: true, phase: 'executed', text: String(out?.text ?? ''), data: out?.data ?? null, ...results(ticket) };
  }]));
}

/**
 * #423：外部宿主每调一次 op 落一行审计流水（`runtime/ops-<日期>.jsonl`）。
 *
 * 调用点在 hub 的 OPS wrapper **出口**（`lib/concerto-hub.js`），不在 `createHeadlessRun` 里面：
 * `arguments` 非对象、`work` 越白名单这类**前置拒绝**根本走不到 run，记在入口就等于给
 * 「外部宿主在白名单外反复试探」这类最可疑的调用留了唯一无痕路径。
 * 审计点只此一处，成功／业务失败／前置拒绝同走，`code` 各按其值（前置拒绝的码在顶层，
 * op 产出的码被 ops 层收进 `data`）。
 * 没有连接主体（stdio 面／宿主内路径）就一行都不记 —— 不拿 `unknown` 冒充主体。
 */
export function recordOpsCall({ op, actor, work, args, out }) {
  if (!String(actor ?? '').trim()) return null;
  const code = typeof out?.code === 'string' ? out.code
    : typeof out?.data?.code === 'string' ? out.data.code
      : null;
  // 目标标识：流水要能复现「调的是哪条单/哪一条」，光记「某主体在某个 work 上调过 set」查不出调的是谁。
  const target = String(args?.id ?? args?.from ?? args?.knowledge ?? '').trim() || null;
  // §三 8：与台账对账的字段（ops.run 顶层 audit；读 op 或未写台账时为 null/false）。
  const audit = out?.audit && typeof out.audit === 'object' ? out.audit : {};
  try {
    return appendOpsAudit({
      op, actor, work, ok: out?.ok !== false, code, target,
      revisionBefore: audit.revisionBefore ?? null,
      revisionAfter: audit.revisionAfter ?? null,
      writer: audit.writer ?? null,
      idempotencyKey: audit.idempotencyKey ?? null,
      replayed: audit.replayed === true,
      writes: audit.writes ?? null,
      revisionUnknown: audit.revisionUnknown === true,
    });
  } catch (error) {
    // 审计写不进去不能把这次调用一起带走（磁盘满／权限），但不许静默
    process.stderr.write(`[#423] OPS 审计流水写入失败：${error instanceof Error ? error.message : String(error)}\n`);
    return null;
  }
}

/** stdio 主循环：NDJSON 进出，调试只写 stderr。 */
export function startStdio(server, { input = process.stdin, output = process.stdout } = {}) {
  const rl = createInterface({ input, terminal: false });
  const reply = (msg) => {
    output.write(`${JSON.stringify(msg)}\n`);
  };
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch (err) {
      reply(rpcError(null, -32700, `JSON 解析失败：${err?.message ?? err}`));
      return;
    }
    server.handle(message).then((msg) => {
      if (msg) reply(msg); // notification 回 null：不写 stdout，否则客户端收到一行 "null"
    }).catch((err) => {
      reply(rpcError(message?.id, -32603, `内部错误：${err?.message ?? err}`));
    });
  });
  return rl;
}

// ---------------------------------------------------------------------------
// demo：子进程自测 initialize / tools/list / tools/call / resources/read
// ---------------------------------------------------------------------------
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.MCP_DEMO_CHILD === '1') {
    const rootIdx = process.argv.indexOf('--root');
    const root = resolve(rootIdx >= 0 ? process.argv[rootIdx + 1] : process.cwd());
    const principalIdx = process.argv.indexOf('--principal');
    const principal = (principalIdx >= 0 ? process.argv[principalIdx + 1] : process.env.CONCERTO_PRINCIPAL) ?? '';
    startStdio(createMcpServer({ run: createHeadlessRun(root), root, principal }));
  } else {
    const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const self = fileURLToPath(import.meta.url);
    const repoRoot = resolve(self, '..', '..');
    const emptyRoot = await mkdtemp(join(tmpdir(), 'cs-mcp-demo-'));
    await mkdir(join(emptyRoot, '.Concerto'), { recursive: true });
    const child = spawn(process.execPath, [self, '--root', emptyRoot], {
      env: { ...process.env, MCP_DEMO_CHILD: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let nextId = 1;
    const pending = new Map();
    const rl = createInterface({ input: child.stdout, terminal: false });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const settle = pending.get(msg.id);
      if (settle) pending.delete(msg.id);
      settle?.(msg);
    });
    const request = (method, params) => new Promise((ok, fail) => {
      const id = nextId++;
      pending.set(id, ok);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => { if (pending.delete(id)) fail(new Error(`mcp demo FAIL: ${method} 超时`)); }, 30000);
    });
    const assert = (cond, what) => { if (!cond) throw new Error(`mcp demo FAIL: ${what}`); };
    try {
      const init = await request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'demo', version: '0' } });
      assert(init.result?.serverInfo?.name === 'concerto', 'initialize 没回 serverInfo');
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      const listed = await request('tools/list', {});
      assert(Array.isArray(listed.result?.tools) && listed.result.tools.length === OPS.length,
        `tools/list 条数不对（${listed.result?.tools?.length} ≠ ${OPS.length}）`);
      assert(listed.result.tools.every((t) => OPS.some((op) => op.name === t.name && t.inputSchema?.type === 'object')),
        'tools/list 条目不是从 OPS 生成的');

      const called = await request('tools/call', { name: 'issues', arguments: {} });
      assert(!called.result?.isError && typeof called.result?.content?.[0]?.text === 'string', 'tools/call issues 没回文本');
      assert(called.result.content[0].text.includes('issue 记录') || called.result.content[0].text.includes('#'),
        `tools/call issues 回包不对：${called.result.content[0].text.slice(0, 80)}`);

      const bad = await request('tools/call', { name: 'no_such_op', arguments: {} });
      assert(bad.result?.isError === true, '未知工具要回 isError:true');
      const unknown = await request('no/such/method', {});
      assert(unknown.error?.code === -32601, '未知 method 要回 -32601');

      const skill = await request('resources/read', { uri: 'concerto://skill' });
      assert(typeof skill.result?.contents?.[0]?.text === 'string' && skill.result.contents[0].text.length > 200,
        `resources/read skill 没回 SKILL.md 正文：${JSON.stringify(skill).slice(0, 200)}`);
      const role = await request('resources/read', { uri: 'concerto://role/messenger' });
      assert(typeof role.result?.contents?.[0]?.text === 'string' && role.result.contents[0].text.length > 0, 'resources/read role 没回角色卡');

      console.log('mcp: demo OK');
    } finally {
      child.kill();
      await rm(emptyRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}
