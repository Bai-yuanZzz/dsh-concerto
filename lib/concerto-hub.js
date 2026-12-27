/**
 * concerto / concerto-hub —— 本机 hub 最小实现（#348）。
 *
 * 会话目录 + 文件信箱 + adapter 唤醒，见 docs/mcp-a2a-design.md 第二/三节。
 * 存储：<dir>/sessions/<sid>.json、<dir>/mailboxes/<principal>.json（幂等索引在信箱文件内）。
 * 工具全部返回普通对象，失败 { ok:false, code, reason }，不抛异常。
 * `session_send` 的成功回执以 ok:true 开头，唤醒失败收在嵌套 wakeError 里 ——
 * 顶层不出现 code/reason/hint，免得和失败形状同名同层（#353）。
 * 身份只来自 principal 参数（HTTP 层按 token 绑定），工具入参里出现身份键一律拒。
 * 唯一例外：`session_spawn` 的 `agent` 字段 —— 它不是「调用方自称是谁」，而是**为这次登记
 * 指定消费方**（信落谁的信箱），只在适配器没声明 principal 时才被采用；调用方身份始终来自连接凭证。
 * 本单不做并发锁/多写者租约（隐患 #7），单进程文件写。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, posix, resolve, sep, win32 } from 'node:path';
import { writeFileAtomic } from './fs-lock.js';
import { readThread, enqueueMessage } from './codex-bridge.js';

/** 工具入参里不允许出现的身份键：身份只能来自连接凭证。 */
const FORBIDDEN_IDENTITY_KEYS = ['from', 'by', 'principal', 'caller', 'to', 'sender'];

/** adapter.probe 允许返回的状态。 */
const PROBE_STATES = new Set(['idle', 'busy', 'dead', 'unknown']);

/** 会话 id 作为文件名，必须安全。 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const fail = (code, reason) => ({ ok: false, code, reason: reason ?? code });

/**
 * session_send 成功回执的形状出口（#353）：`ok:true` 只表示「信已落信箱」，
 * 唤醒失败收进嵌套 `wakeError`，顶层不再出现 `code`/`reason`/`hint` ——
 * 那三个键是 `fail()` 失败形状的名字，同名同层会让客户端把「没唤醒」误读成「没投递」。
 * demo 与文档 8.4 都从这里出，避免形状漂移。
 */
function sendReceipt({ messageId, duplicate, awakened, wakeError, sessionStatus, mailbox }) {
  return {
    ok: true,
    messageId,
    queued: true,
    duplicate,
    awakened,
    ...(wakeError ? { wakeError } : {}),
    sessionStatus,
    mailbox,
  };
}

/**
 * 合法 principal：非空、≤128、无控制字符（路径安全由 mailboxFile 的 encodeURIComponent 兜）。
 * 只管「字符串形状」，不做身份校验（同 host 单机信任边界，见 session_send 注释）。
 */
export function isPrincipal(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 128
    && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * 会话消费方（信箱归属）三级回落：#350 的根因修复。
 * 适配器声明的 principal → 调用方 args.agent → owner（登记方）。
 * 合法性先于优先级（#351）：每个被提供的来源都先校验，再挑第一个可用的 ——
 * 否则声明了 principal 的适配器会把调用方传的非法 agent 静默吃掉（`agent:'bad\nname'` 曾回 ok:true）。
 * 非法时返回 invalid 且不回落到 owner（否则信会投错人）。
 */
export function resolveSessionAgent({ declared, requested, owner } = {}) {
  const supplied = [];
  for (const [source, value] of [['adapter', declared], ['args', requested]]) {
    if (value === undefined || value === null || value === '') continue;
    if (!isPrincipal(value)) return { agent: null, invalid: source };
    supplied.push(value);
  }
  return { agent: supplied.length ? supplied[0] : (owner ?? null), invalid: null };
}

/**
 * 会话收件方：`session.agent` 优先，老 session 文件没有该字段时懒回落 `owner`。
 * 只读时推导、不回写文件（与既有懒迁移口径一致）。
 */
export function sessionRecipient(session) {
  if (isPrincipal(session?.agent)) return session.agent;
  return isPrincipal(session?.owner) ? session.owner : null;
}

/** 路径归一化：resolve + Windows 大小写不敏感比较。 */
function normPath(p) {
  const r = resolve(String(p));
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** 越界判定：p 必须等于白名单项或在其下（显式补分隔符，避免 workspace vs workspace-evil）。 */
function insideAllowed(normP, allowedNorm) {
  if (normP === allowedNorm) return true;
  const prefix = allowedNorm.endsWith(sep) ? allowedNorm : `${allowedNorm}${sep}`;
  return normP.startsWith(prefix);
}

function identityArg(args) {
  if (!args || typeof args !== 'object') return null;
  for (const key of FORBIDDEN_IDENTITY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(args, key)) return key;
  }
  return null;
}

/**
 * 工具定义表：HTTP 的 tools/list 直接用，不另写一份。
 */
export const HUB_TOOL_SPECS = [
  {
    name: 'session_list',
    description: '列出会话（可按 kind / state 过滤）。',
    inputSchema: {
      type: 'object',
      properties: { kind: { type: 'string' }, state: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'session_resolve',
    description: '按 address 精确解析一个会话。',
    inputSchema: {
      type: 'object',
      properties: { address: { type: 'string' } },
      required: ['address'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_spawn',
    description: '按 kind 调对应 adapter 登记 persistent 会话（本单只支持 persistent；one_shot 未实现）。'
      + '收件方（信落谁的信箱）= adapter 声明的 principal → agent → 登记方；不给则回落到登记方。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string' },
        mode: { type: 'string' },
        workspace: { type: 'string' },
        name: { type: 'string' },
        threadId: { type: 'string' },
        agent: { type: 'string', description: '会话消费方（信箱归属）；缺省回落到 adapter 声明的 principal 或登记方。' },
      },
      required: ['kind', 'workspace'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_send',
    description: '先落信箱，再按 adapter 真实判活唤醒；支持 idempotencyKey。',
    inputSchema: {
      type: 'object',
      properties: {
        address: { type: 'string' },
        text: { type: 'string' },
        idempotencyKey: { type: 'string' },
      },
      required: ['address', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_inbox',
    description: '读自己的信箱（主体由连接凭证决定）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'session_status',
    description: '查会话状态与真实判活（alive 来自 adapter.probe）。',
    inputSchema: {
      type: 'object',
      properties: { address: { type: 'string' } },
      required: ['address'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_close',
    description: '关闭会话（state=closed）。',
    inputSchema: {
      type: 'object',
      properties: { address: { type: 'string' } },
      required: ['address'],
      additionalProperties: false,
    },
  },
];

export function createHub({
  dir,
  workspaces = [],
  adapters = {},
  now = () => new Date().toISOString(),
  idFn = () => randomUUID(),
} = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('createHub: dir is required');
  // kind → adapter 用无原型字典：查不到时只会是 undefined，不会命中 constructor/toString。
  const adapterMap = Object.assign(Object.create(null), adapters ?? {});
  const root = resolve(dir);
  const sessionsDir = join(root, 'sessions');
  const mailboxesDir = join(root, 'mailboxes');
  const allowed = workspaces.map((w) => normPath(w));

  // ---- 存储读写（单进程，同步原子写） -------------------------------------
  const sessionFile = (sid) => join(sessionsDir, `${sid}.json`);
  const mailboxFile = (principal) => join(mailboxesDir, `${encodeURIComponent(principal)}.json`);

  function writeSession(session) {
    writeFileAtomic(sessionFile(session.id), `${JSON.stringify(session, null, 2)}\n`);
  }

  function allSessions() {
    if (!existsSync(sessionsDir)) return [];
    const out = [];
    for (const file of readdirSync(sessionsDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const s = JSON.parse(readFileSync(join(sessionsDir, file), 'utf8'));
        if (s && typeof s.id === 'string') out.push(s);
      } catch {
        // 坏文件跳过，不让一条坏会话拖垮整表
      }
    }
    return out;
  }

  function findSession(address) {
    if (typeof address !== 'string' || !address) return null;
    return allSessions().find((s) => s.address === address) ?? null;
  }

  function loadMailbox(principal) {
    const file = mailboxFile(principal);
    if (existsSync(file)) {
      try {
        const mb = JSON.parse(readFileSync(file, 'utf8'));
        return {
          principal,
          messages: Array.isArray(mb?.messages) ? mb.messages : [],
          idempotency: mb?.idempotency && typeof mb.idempotency === 'object' ? mb.idempotency : {},
        };
      } catch {
        // 坏信箱按空信箱处理，后面的写会覆盖重建
      }
    }
    return { principal, messages: [], idempotency: {} };
  }

  function saveMailbox(mb) {
    writeFileAtomic(mailboxFile(mb.principal), `${JSON.stringify(mb, null, 2)}\n`);
  }

  function mailboxInfo(mb) {
    return { principal: mb.principal, count: mb.messages.length, file: mailboxFile(mb.principal) };
  }

  // 同进程内按收件方（recipient，即 session.agent/owner，不是调用方）串行化信箱读-改-写：
  // send 跨 await 期间并发请求不能拿旧快照回写。
  // ponytail: 仅同进程 promise 队列，多进程/多写者租约属后续单（隐患 #7）。
  const mailboxQueues = new Map();
  function withMailboxLock(recipient, fn) {
    const prev = mailboxQueues.get(recipient) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    mailboxQueues.set(recipient, tail);
    tail.then(() => {
      if (mailboxQueues.get(recipient) === tail) mailboxQueues.delete(recipient);
    });
    return run;
  }

  /**
   * adapter.probe 归一成 {state, reason}（#351）：接受状态字符串，或诊断对象 {alive, reason, state?}。
   * 诊断对象 alive:false 时状态仍是 unknown（不谎称 dead，dead/unknown 在唤醒面上同义），
   * reason 由 session_status 透给调用方 —— 判不活时别只回一个 'unknown' 让人干猜。
   */
  async function probeSession(session) {
    const adapter = adapterMap[session.kind];
    if (!adapter || typeof adapter.probe !== 'function') return { state: 'unknown', reason: null };
    try {
      const out = await adapter.probe({ session, address: session.address });
      if (typeof out === 'string') return { state: PROBE_STATES.has(out) ? out : 'unknown', reason: null };
      if (out && typeof out === 'object') {
        const state = PROBE_STATES.has(out.state) ? out.state : (out.alive === true ? 'idle' : 'unknown');
        return { state, reason: typeof out.reason === 'string' && out.reason ? out.reason : null };
      }
      return { state: 'unknown', reason: null };
    } catch (error) {
      return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  // ---- 工具 ----------------------------------------------------------------
  async function session_list(args) {
    const bad = identityArg(args);
    if (bad) return fail('IDENTITY_ARG_FORBIDDEN', `入参不允许携带身份键：${bad}`);
    let sessions = allSessions();
    if (typeof args.kind === 'string') sessions = sessions.filter((s) => s.kind === args.kind);
    if (typeof args.state === 'string') sessions = sessions.filter((s) => s.state === args.state);
    return { ok: true, sessions };
  }

  async function session_resolve(args) {
    const bad = identityArg(args);
    if (bad) return fail('IDENTITY_ARG_FORBIDDEN', `入参不允许携带身份键：${bad}`);
    const session = findSession(args?.address);
    if (!session) return fail('SESSION_NOT_FOUND', `找不到会话：${args?.address ?? '（空）'}`);
    return { ok: true, session };
  }

  async function session_spawn(args, principal) {
    const bad = identityArg(args);
    if (bad) return fail('IDENTITY_ARG_FORBIDDEN', `入参不允许携带身份键：${bad}`);
    if (typeof principal !== 'string' || !principal) return fail('IDENTITY_REQUIRED', '缺少连接主体');
    const kind = args?.kind;
    const adapter = typeof kind === 'string' ? adapterMap[kind] : undefined;
    if (!adapter) return fail('ADAPTER_NOT_FOUND', `未知 kind：${kind ?? '（空）'}`);
    const mode = args?.mode ?? 'persistent';
    if (mode !== 'persistent') {
      return fail('MODE_NOT_SUPPORTED', `不支持的 mode：${mode}（本单仅实现 persistent）`);
    }
    const workspace = args?.workspace;
    if (typeof workspace !== 'string' || !workspace) {
      return fail('WORKSPACE_NOT_ALLOWED', '缺少 workspace');
    }
    const resolvedWorkspace = resolve(workspace);
    const normWs = normPath(resolvedWorkspace);
    if (!allowed.some((a) => insideAllowed(normWs, a))) {
      return fail('WORKSPACE_NOT_ALLOWED', `workspace 不在白名单内：${workspace}`);
    }
    const threadId = typeof args?.threadId === 'string' && args.threadId ? args.threadId : undefined;
    if (adapter.requiresThreadId && !threadId) {
      return fail('THREAD_ID_REQUIRED', `${kind} persistent 需要 threadId`);
    }
    const picked = resolveSessionAgent({
      declared: adapter.principal,
      requested: args?.agent,
      owner: principal,
    });
    if (picked.invalid) {
      const who = picked.invalid === 'args' ? 'agent' : `${kind} 适配器声明的 principal`;
      return fail('INVALID_AGENT', `${who} 不是合法 principal：${picked.invalid === 'args' ? args.agent : adapter.principal}`);
    }
    const sid = String(idFn());
    if (!SESSION_ID_RE.test(sid)) return fail('INVALID_SESSION_ID', `会话 id 不可用：${sid}`);
    const workspaceId = encodeURIComponent(basename(resolvedWorkspace));
    const address = `agent://localhost/${workspaceId}/${sid}`;
    const at = now();
    const session = {
      id: sid,
      address,
      kind,
      mode,
      workspace: resolvedWorkspace,
      name: typeof args?.name === 'string' ? args.name : null,
      threadId: threadId ?? null,
      state: 'idle',
      owner: principal,
      // 消费方（信落谁的信箱）：老 session 文件没这个字段，读时懒回落 owner。
      agent: picked.agent,
      createdAt: at,
      updatedAt: at,
    };
    writeSession(session);
    return { ok: true, address, session };
  }

  async function session_send(args, principal) {
    const bad = identityArg(args);
    if (bad) return fail('IDENTITY_ARG_FORBIDDEN', `入参不允许携带身份键：${bad}`);
    if (typeof principal !== 'string' || !principal) return fail('IDENTITY_REQUIRED', '缺少连接主体');
    const session = findSession(args?.address);
    if (!session) return fail('SESSION_NOT_FOUND', `找不到会话：${args?.address ?? '（空）'}`);
    if (session.state === 'closed') return fail('SESSION_CLOSED', `会话已关闭：${session.address}`);
    const text = args?.text;
    if (typeof text !== 'string' || !text) return fail('EMPTY_MESSAGE', 'text 不能为空');
    const key = typeof args?.idempotencyKey === 'string' && args.idempotencyKey ? args.idempotencyKey : null;
    // 收件方是会话「消费方」（agent）的信箱，不是登记方（owner）：#350 之前在 owner 这里投错人。
    // 发送方 principal 只记在消息的 from 里。
    const recipient = sessionRecipient(session) ?? principal;
    // 已知边界：本单设计为「同 host 内客户端按地址投递」，不校验 owner 独占（不是漏做）。
    return withMailboxLock(recipient, async () => {
      const mb = loadMailbox(recipient);
      const idemKey = key ? JSON.stringify([principal, session.address, key]) : null;
      if (idemKey && mb.idempotency[idemKey]) {
        const prev = mb.idempotency[idemKey];
        return sendReceipt({
          messageId: prev.messageId,
          duplicate: true,
          awakened: false,
          sessionStatus: prev.sessionStatus ?? session.state,
          mailbox: mailboxInfo(mb),
        });
      }

      const at = now();
      const messageId = `m-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
      const message = { id: messageId, from: principal, to: session.address, text, at, idempotencyKey: key };
      mb.messages.push(message);
      if (idemKey) mb.idempotency[idemKey] = { messageId, address: session.address, from: principal, key, at };
      // 先落信箱，再唤醒：唤醒失败也不丢消息。
      saveMailbox(mb);

      const { state: sessionStatus } = await probeSession(session);
      let awakened = false;
      // 唤醒失败要说清为什么（#351）：诊断收进嵌套 wakeError（#353），成功路径连这个键都不出现。
      let wakeError;
      if (sessionStatus !== 'dead' && sessionStatus !== 'unknown') {
        const adapter = adapterMap[session.kind];
        if (adapter && typeof adapter.send === 'function') {
          try {
            const res = await adapter.send({ session, message, text });
            awakened = res?.ok !== false;
            if (!awakened) {
              wakeError = {
                code: res?.code ?? 'AWAKEN_FAILED',
                reason: res?.reason ?? '唤醒失败（适配器未说明原因）',
                ...(res?.hint ? { hint: res.hint } : {}),
              };
            }
          } catch (error) {
            awakened = false;
            wakeError = { code: 'AWAKEN_FAILED', reason: error instanceof Error ? error.message : String(error) };
          }
        }
      }
      if (idemKey) {
        // 重新读取再合并：不拿等待前的旧快照整份回写。
        const fresh = loadMailbox(recipient);
        const rec = fresh.idempotency[idemKey] ?? { messageId, address: session.address, from: principal, key, at };
        rec.awakened = awakened;
        rec.sessionStatus = sessionStatus;
        fresh.idempotency[idemKey] = rec;
        saveMailbox(fresh);
        mb.idempotency[idemKey] = rec;
      }
      return sendReceipt({
        messageId,
        duplicate: false,
        awakened,
        ...(wakeError ? { wakeError } : {}),
        sessionStatus,
        mailbox: mailboxInfo(loadMailbox(recipient)),
      });
    });
  }

  async function session_inbox(args, principal) {
    const bad = identityArg(args);
    if (bad) return fail('IDENTITY_ARG_FORBIDDEN', `入参不允许携带身份键：${bad}`);
    if (typeof principal !== 'string' || !principal) return fail('IDENTITY_REQUIRED', '缺少连接主体');
    const mb = loadMailbox(principal);
    return { ok: true, principal, messages: mb.messages, mailbox: mailboxInfo(mb) };
  }

  async function session_status(args) {
    const bad = identityArg(args);
    if (bad) return fail('IDENTITY_ARG_FORBIDDEN', `入参不允许携带身份键：${bad}`);
    const session = findSession(args?.address);
    if (!session) return fail('SESSION_NOT_FOUND', `找不到会话：${args?.address ?? '（空）'}`);
    const probed = session.state === 'closed' ? { state: 'dead', reason: null } : await probeSession(session);
    return {
      ok: true,
      address: session.address,
      state: session.state,
      alive: probed.state === 'idle' || probed.state === 'busy',
      probe: probed.state,
      // 判不活时给原因（#351）：能说清是「没起」「读失败」还是「找不到可执行文件」。
      ...(probed.reason ? { reason: probed.reason } : {}),
    };
  }

  async function session_close(args) {
    const bad = identityArg(args);
    if (bad) return fail('IDENTITY_ARG_FORBIDDEN', `入参不允许携带身份键：${bad}`);
    // 已知边界：同 host 内客户端按地址操作，不校验 owner 独占（不是漏做）。
    const session = findSession(args?.address);
    if (!session) return fail('SESSION_NOT_FOUND', `找不到会话：${args?.address ?? '（空）'}`);
    session.state = 'closed';
    session.updatedAt = now();
    writeSession(session);
    return { ok: true, address: session.address, session };
  }

  const rawTools = {
    session_list,
    session_resolve,
    session_spawn,
    session_send,
    session_inbox,
    session_status,
    session_close,
  };

  // 工具不抛异常：任何意外都翻成普通失败对象。
  const tools = Object.create(null);
  for (const [name, fn] of Object.entries(rawTools)) {
    tools[name] = async (args, principal) => {
      try {
        if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
          return fail('INVALID_ARGUMENTS', 'arguments 必须是对象');
        }
        return await fn(args ?? {}, principal);
      } catch (error) {
        return fail('HUB_ERROR', error instanceof Error ? error.message : String(error));
      }
    };
  }

  return { dir: root, tools };
}

/**
 * codex 安装目录下的版本子目录候选（#349）：`<版本>/codex.exe`，按 mtime 新→旧。
 * 目录枚举走真实 fs，最终「这一条能不能用」一律交给调用方注入的 exists 判。
 */
function versionedCodexExes(base, joinPath = win32.join) {
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = joinPath(base, entry.name, 'codex.exe');
    try {
      found.push({ candidate, mtime: statSync(candidate).mtimeMs });
    } catch {
      /* 目录里没有 codex.exe，跳过 */
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime).map((item) => item.candidate);
}

/**
 * codex 可执行文件发现（#349）：显式 command → CONCERTO_CODEX_BIN → PATH → win32 已知目录 → 回落 'codex'。
 * 每个 probe 都走注入的 exists（测试替换），返回 { command, tried }，tried 用于 ENOENT 诊断文案。
 */
export function resolveCodexCommand({ command, env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const tried = [];
  // 候选拼接按「目标平台」而不是宿主平台：platform 参数要能真的换语义（测试/跨平台诊断）。
  const joinPath = platform === 'win32' ? win32.join : posix.join;
  const hit = (candidate) => {
    tried.push(candidate);
    return exists(candidate);
  };
  if (typeof command === 'string' && command) return { command, tried };

  const fromEnv = env.CONCERTO_CODEX_BIN;
  if (typeof fromEnv === 'string' && fromEnv && hit(fromEnv)) return { command: fromEnv, tried };

  const exe = platform === 'win32' ? 'codex.exe' : 'codex';
  const pathValue = String(env.PATH ?? env.Path ?? '');
  for (const raw of pathValue.split(platform === 'win32' ? ';' : ':')) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const candidate = joinPath(dir, exe);
    if (hit(candidate)) return { command: candidate, tried };
  }

  if (platform === 'win32' && env.LOCALAPPDATA) {
    for (const candidate of versionedCodexExes(joinPath(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin'), joinPath)) {
      if (hit(candidate)) return { command: candidate, tried };
    }
  }

  return { command: 'codex', tried };
}

/** spawn ENOENT 的诊断文案（#349）：列出查过的路径 + 怎么显式指定。 */
function codexNotFoundReason({ command, tried }) {
  // 显式 command 时 tried 为空：至少把实际用的那条列出来，别写「（无）」。
  const probes = (tried.length ? tried : [command]).map((p) => `  - ${p}`).join('\n');
  return [
    `找不到 codex 可执行文件（实际使用：${command}，spawn ENOENT）。查过的路径：`,
    probes,
    '用环境变量 CONCERTO_CODEX_BIN=<path> 或 scripts/concerto-hub.mjs --codex-bin <path> 指定 codex.exe 完整路径。',
    'PATH 里只有 npm 装的 codex.cmd/.bat/.ps1 时也会是这个错：shell 包装不被 spawn(shell:false) 接受，请指到 codex.exe 或用 --codex-bin。',
  ].join('\n');
}

/** win32 的 .cmd/.bat/.ps1 是 shell 包装，spawn(shell:false) 起不来（#351）。 */
const SHELL_SCRIPT_RE = /\.(cmd|bat|ps1)$/i;

/**
 * 可执行边界（#351）：win32 上指向 .cmd/.bat/.ps1 的 command 不能按 argv 直起。
 * 明确拒绝并给 reason，别让它假装可执行到 spawn 那一步再报个看不懂的 ENOENT/EINVAL。
 */
function shellShimOf(command, platform) {
  if (platform !== 'win32') return null;
  return SHELL_SCRIPT_RE.test(String(command ?? '')) ? String(command) : null;
}

/**
 * codex adapter（#348）：send 复用 codex-bridge.enqueueMessage，probe 复用 readThread。
 * 不直接写 ~/.codex 下任何文件；run / spawnFn 可注入（测试用假实现）。
 * probe 映射：readThread ok → idle；CODEX_RPC_ERROR → dead；
 * 超时/读失败/找不到可执行文件 → {alive:false, reason}（诊断对象，hub 的 session_status 透出）。
 * 命令发现见 resolveCodexCommand（#349）：不再写死 'codex'，落在已知目录也能跑。
 * principal（#350）：声明这个 adapter 的会话代哪个主体收信；不给就回落到登记方（旧行为）。
 */
export function codexAdapter({ run, spawnFn, command, timeoutMs, env, platform, exists, principal } = {}) {
  const resolved = resolveCodexCommand({ command, env, platform, exists });
  const codexCommand = resolved.command;
  const shim = shellShimOf(codexCommand, platform ?? process.platform);
  const shimReason = shim
    ? `${shim} 是 Windows 脚本包装（.cmd/.bat/.ps1），spawn(shell:false) 无法直接执行；`
      + '请指向 codex.exe（CONCERTO_CODEX_BIN 或 scripts/concerto-hub.mjs --codex-bin）。'
    : null;
  return {
    kind: 'codex',
    requiresThreadId: true,
    ...(principal === undefined ? {} : { principal }),
    async send({ session, text }) {
      if (shimReason) return fail('CODEX_CMD_NOT_EXECUTABLE', shimReason);
      if (!session?.threadId) return fail('THREAD_ID_REQUIRED', 'codex 会话缺少 threadId');
      try {
        const result = await enqueueMessage({
          threadId: session.threadId,
          message: text,
          command: codexCommand,
          ...(run ? { run } : {}),
        });
        // 找不到可执行文件时别让用户猜：按 spawn 事件源（spawnError.code）判，不读 reason 文案（#351）。
        // reason 保留原始报错，诊断只作为 hint 附加，不改写 codex 自己的话。
        if (result?.ok === false && result.spawnError?.code === 'ENOENT') {
          return { ...fail(result.code ?? 'CODEX_ENQUEUE_FAILED', result.reason), hint: codexNotFoundReason(resolved) };
        }
        return result;
      } catch (error) {
        return fail('CODEX_ENQUEUE_FAILED', error instanceof Error ? error.message : String(error));
      }
    },
    async probe({ session }) {
      if (shimReason) return { alive: false, reason: shimReason };
      if (!session?.threadId) return { alive: false, reason: '缺少 threadId，无法读 thread 判活' };
      try {
        const res = await readThread({
          threadId: session.threadId,
          command: codexCommand,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(spawnFn ? { spawnFn } : {}),
        });
        if (res?.ok) return 'idle';
        if (res?.code === 'CODEX_RPC_ERROR') return 'dead';
        if (res?.spawnError?.code === 'ENOENT') return { alive: false, reason: codexNotFoundReason(resolved) };
        return { alive: false, reason: res?.reason ?? `判活失败（${res?.code ?? 'no result'}）` };
      } catch (error) {
        return { alive: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

if (process.argv[1]?.endsWith('concerto-hub.js')) {
  const explicit = resolveCodexCommand({ command: 'x', exists: () => false });
  const fallback = resolveCodexCommand({ env: { PATH: '' }, platform: 'linux', exists: () => false });
  if (explicit.command !== 'x' || fallback.command !== 'codex') {
    throw new Error(`resolveCodexCommand demo FAIL: ${JSON.stringify({ explicit, fallback })}`);
  }
  // 收件方三级回落：声明 > 入参 > owner（#350）
  const cases = [
    [{ declared: 'codex', requested: 'bob', owner: 'dsh' }, 'codex'],
    [{ declared: undefined, requested: 'bob', owner: 'dsh' }, 'bob'],
    [{ owner: 'dsh' }, 'dsh'],
    [{ declared: '', requested: '', owner: 'dsh' }, 'dsh'],
  ];
  for (const [input, want] of cases) {
    const got = resolveSessionAgent(input).agent;
    if (got !== want) throw new Error(`resolveSessionAgent demo FAIL: ${JSON.stringify(input)} => ${got}，应为 ${want}`);
  }
  if (resolveSessionAgent({ requested: 'bad\nname', owner: 'dsh' }).invalid !== 'args') {
    throw new Error('resolveSessionAgent demo FAIL: 非法 agent 应返回 invalid=args');
  }
  // 校验先于优先级：声明了 principal 的适配器也不能把非法 agent 静默吃掉（#351）
  if (resolveSessionAgent({ declared: 'codex', requested: 'bad\nname', owner: 'dsh' }).invalid !== 'args') {
    throw new Error('resolveSessionAgent demo FAIL: declared 存在时非法 agent 仍应 invalid=args');
  }
  if (shellShimOf(win32.join('C:\\', 'x', 'codex.cmd'), 'win32') === null) {
    throw new Error('shellShimOf demo FAIL: win32 的 .cmd 应被认出是脚本包装');
  }
  if (shellShimOf(posix.join('/x', 'codex.cmd'), 'linux') !== null) {
    throw new Error('shellShimOf demo FAIL: 非 win32 不按脚本包装处理');
  }
  if (sessionRecipient({ owner: 'dsh' }) !== 'dsh' || sessionRecipient({ owner: 'dsh', agent: 'codex' }) !== 'codex') {
    throw new Error('sessionRecipient demo FAIL: 老会话应懒回落 owner');
  }
  // session_send 回执的三种可达形状（#353）：文档 8.4 直接抄这里的输出。
  const mailbox = { principal: 'codex', count: 1, file: '<hub-dir>/mailboxes/codex.json' };
  const shapes = [
    sendReceipt({ messageId: 'm-1', duplicate: false, awakened: true, sessionStatus: 'idle', mailbox }),
    sendReceipt({
      messageId: 'm-2',
      duplicate: false,
      awakened: false,
      wakeError: { code: 'CODEX_CMD_NOT_EXECUTABLE', reason: 'codex.cmd 不是可执行文件（win32 脚本包装）', hint: '改用 codex.exe 或 --codex-bin' },
      sessionStatus: 'idle',
      mailbox,
    }),
    sendReceipt({ messageId: 'm-3', duplicate: false, awakened: false, sessionStatus: 'unknown', mailbox }),
  ];
  // 成功回执不带 wakeError；任何一种都不许在顶层冒出 fail() 的键名。
  if ('wakeError' in shapes[0]) throw new Error('sendReceipt demo FAIL: 唤醒成功时不该有 wakeError 键');
  for (const shape of shapes) {
    for (const k of ['code', 'reason', 'hint']) {
      if (k in shape) throw new Error(`sendReceipt demo FAIL: 顶层不该有 ${k}：${JSON.stringify(shape)}`);
    }
    console.log(JSON.stringify(shape));
  }
  console.log(`concerto-hub demo OK（本机 codex：${resolveCodexCommand().command}；收件方回落：声明→agent→owner）`);
}
