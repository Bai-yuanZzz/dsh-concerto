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
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPS, opSchema } from './ops.js';
import { headlessProvides } from './capabilities.js';
import { ROLE_CARDS, roleCardText } from './concerto-roles.js';
import { discoverRepos } from './concerto-repo.js';
import { appendOpsAudit } from './session-roles.js';
import { createTools } from './tools.js';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'concerto', version: readPackageVersion() };
const SKILL_URIS = ['skills/agent-team-autonomy/SKILL.md'];
// SKILL.md 与角色卡是插件自带资产，跟 --root（目标仓库）无关，一律按本包位置解析。
const MODULE_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');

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
  return OPS.map((op) => ({
    name: op.name,
    description: `${op.summary}\n参数：${op.params.join('、') || '（无）'}`,
    inputSchema: opSchema(op.name),
  }));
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
 * run 是 tools/call 的实现注入，签名 run({ name, args, work }) → { ok, text }。
 */
export function createMcpServer({ run, root }) {
  const tools = opsToolSpecs();

  async function callTool(name, args) {
    if (!OPS.some((op) => op.name === name)) {
      return { content: [{ type: 'text', text: `未知工具：${name ?? '（空）'}（可用：${OPS.map((o) => o.name).join('、')}）。` }], isError: true };
    }
    try {
      const work = args?.work ? resolve(root, String(args.work)) : root;
      const res = await run({ name, args: args ?? {}, work });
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
export function headlessRunContext(work, principal) {
  const name = String(principal ?? '').trim();
  if (!name) return { dir: work, exec: {} };
  return { dir: work, exec: { agent: { name } } };
}

/**
 * 无宿主的 run：借 createTools 的规格化操作表（工具层自己 catch 成 { ok, text }），
 * 不为 MCP 重写第二份 op 实现。dispatch/pr/watch 这类要宿主的 op 会拿到
 * ok:false 的失败回包而不是把 stdio 流搞挂 —— 语义与网页右栏一致。
 */
export function createHeadlessRun(root) {
  const { opRegistry } = createTools({
    workDir: (w) => (w ? resolve(root, String(w)) : root),
    // 这两个是宿主注入的纯函数，无宿主时可退回等价实现（与 tools.js demo 同款）：
    // 仓库扫描用 concerto-repo 的 discoverRepos；单仓/副本路径就是 issue.dir 或工作区根。
    listRepos: discoverRepos,
    resolveIssueDir: (_dir, issue) => issue?.dir ?? _dir,
  });
  const HEADLESS_PROVIDES = headlessProvides();
  return async ({ name, args, work, principal }) => {
    let out = await opRegistry.run(
      name,
      { ...(args ?? {}), work },
      { ...headlessRunContext(work, principal), capabilities: HEADLESS_PROVIDES },
    );
    // ponytail: 宿主注入的依赖（ensureConcerto / cancelIssue / loadSessionGithub…）在无宿主时不存在，
    // 工具里抛的 TypeError 被 op 层兜成 ok:false 且不带码。按错误文本补一个机器码，原文照旧透传
    // ——客户端据此能判「这条要宿主」而不是当成 bug。将来若依赖缺失有了真错误码，删掉这段兜底。
    if (out?.ok === false && !out.data?.code && /\bis not a function\b/.test(String(out.text ?? ''))) {
      // 前置闸能判的（NEEDS 有键的 op）已经在 ops.js 的 capabilityGate 拦掉（source:'precheck'）；
      // 这里只是漏网的 posthoc 兜底，两者靠 data.source 区分（#470）。
      out = { ...out, data: { ...(out.data ?? {}), code: 'HOST_DEPS_MISSING', source: 'posthoc' } };
    }
    return out;
  };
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
    startStdio(createMcpServer({ run: createHeadlessRun(root), root }));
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
