/**
 * concerto / concerto-hub —— 本机 hub 最小实现（#348）。
 *
 * 会话目录 + 文件信箱 + adapter 唤醒，见 docs/mcp-a2a-design.md 第二/三节。
 * 存储：<dir>/sessions/<sid>.json、<dir>/mailboxes/<principal>.json（幂等索引在信箱文件内）。
 * 工具全部返回普通对象，失败 { ok:false, code, reason }，不抛异常。
 * `session_send` 的成功回执以 ok:true 开头，唤醒失败收在嵌套 wakeError 里 ——
 * 顶层不出现 code/reason/hint，免得和失败形状同名同层（#353）。
 * 唤醒语义（#389）：`queued`（信已落信箱，恒真）与 `awakened`（适配器明确回 `delivered:'started'`）分开报 ——
 * 入队成功不等于已唤醒；门铃只发 `wakeTextFor` 的固定短口令，正文留在信箱里由对方按需读；
 * 同一封信重复投递走 poke 账本（冷却/限次），`session_inbox` 读过即 ack，已 ack 的不再戳。
 * 账本只把**真敲开**的次数记进预算：敲不开记 `failCount`（连坏 5 次 `POKE_FAILED_OUT`，与
 * `POKE_EXHAUSTED`「戳够了别戳」分开），修好门铃之后还能接着戳（#391）。
 * 冷却表对失败同样生效（`lastFailAt` 与 `pokedAt` 取较晚者当起点），成功一次即清零 `failCount`
 * —— `failCount` 数的是**连续**失败，不是病史（#391）。
 * 信箱锁只包读改写快照：`probe` 与 `adapter.send` 都在锁外，慢唤醒不挡 `session_inbox`（#391）。
 * 身份只来自 principal 参数（HTTP 层按 token 绑定），工具入参里出现身份键一律拒。
 * 唯一例外：`session_spawn` 的 `agent` 字段 —— 它不是「调用方自称是谁」，而是**为这次登记
 * 指定消费方**（信落谁的信箱），只在适配器没声明 principal 时才被采用；调用方身份始终来自连接凭证。
 * 席位投递（#478，A3b）：工单按席位投递（`seat.deliver` / `seat.accept`），信封 `from{seat,session,host,epoch}`
 * 由宿主盖章（不入参、不可覆盖），收方核 (from.host, from.session) 与 from.epoch 不符 → `SEAT_EDGE_DENIED` / `STALE_EPOCH`；
 * 三态回执 executed / queued{why} / failed，`ok:true` 缺 `phase` → `REPLY_MALFORMED`；
 * 同 requestId 重投查回执（幂等，不新开查询 op）；席位文件走 `concerto-seats.js`，信箱读改写套 `withFileLock`（§2.7）。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, join, posix, resolve, sep, win32 } from 'node:path';
import { withFileLock, writeFileAtomic } from './fs-lock.js';
import { SEAT_RE, deriveLedgerTxnKey, isReentrant, listSeats, pathPush, readSeat, seatEdgeAllows } from './concerto-seats.js';
import { readThread, enqueueMessage } from './codex-bridge.js';
import { createHeadlessRun, opsToolSpecs, recordOpsCall } from './mcp.js';
import { OPS } from './ops.js';

/** 工具入参里不允许出现的身份键：身份只能来自连接凭证。 */
const FORBIDDEN_IDENTITY_KEYS = ['from', 'by', 'principal', 'caller', 'to', 'sender'];

/** adapter.probe 允许返回的状态。 */
const PROBE_STATES = new Set(['idle', 'busy', 'dead', 'unknown']);

/** 会话 id 作为文件名，必须安全。 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** poke 冷却（毫秒），按已戳次数取：#1 之后 5min、#2 之后 15min、#3 之后 60min（#389）。 */
const POKE_COOLDOWNS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];

/** 戳到第 4 次（pokeCount > 3）仍没人读就停手：再投递不再敲对方的门（#389）。 */
const MAX_POKES = 3;

/**
 * 门铃连续失败上限（#391）：失败**不**消耗 pokeCount 预算 —— 敲不开是门铃坏了，
 * 不是「戳得够多了」；但同一个门铃连坏 5 次就停手（`failedOut`），别再对着坏门铃敲。
 */
const MAX_POKE_FAILS = 5;

/**
 * 在途戳记的过期时间（#391）：认领后崩溃/`adapter.send` 卡死留下的 `poking` 不能永久封死这封信，
 * 超过这个时长就当作没人在敲。
 * 不变量：TTL 必须**明显大于**一次 send 的上界，否则 send 卡在超时边界时并发重投能再认领一次、
 * 对同一封信并发敲两次。send 的上界是 `enqueueMessage` 的超时（默认 30s，见 codex-bridge.js），
 * 所以取 3×：90s；比较用 `<=`，等于 TTL 那一刻仍算在途。
 */
const POKE_INFLIGHT_TTL_MS = 90_000;

/**
 * 工单 `running` 声明的过期时间（#481）：accept 的进程若在读锁外执行时崩掉，票会永远卡 running，
 * 同 requestId 重投永远 busy。执行体（dispatch 等）可能跑几分钟，取 10min；比较用 `>`，
 * 等于 TTL 那一刻仍算在跑。读不出 claimedAt（老票/坏数据）按过期处理 —— 宁可重跑也别永久卡死。
 */
const SEAT_RUNNING_TTL_MS = 10 * 60_000;

/** running 票还在 TTL 内（没人在跑的判断与 pokeInFlight 同口径）。 */
function seatClaimExpired(ticket, nowMs) {
  const at = Date.parse(String(ticket?.claimedAt ?? ''));
  return !Number.isFinite(at) || nowMs - at > SEAT_RUNNING_TTL_MS;
}

const fail = (code, reason) => ({ ok: false, code, reason: reason ?? code });

/**
 * session_send 成功回执的形状出口（#353）：`ok:true` 只表示「信已落信箱」，
 * 唤醒失败收进嵌套 `wakeError`，顶层不再出现 `code`/`reason`/`hint` ——
 * 那三个键是 `fail()` 失败形状的名字，同名同层会让客户端把「没唤醒」误读成「没投递」。
 * `queued`（恒真）与 `awakened`（适配器回了 `delivered:'started'`）是两件事，
 * `queuedOnly` 就是「只入队、没唤醒」的显式标记（#389）—— 别让客户端自己从两个布尔反推。
 * demo 与文档 8.4 都从这里出，避免形状漂移。
 */
function sendReceipt({ messageId, duplicate, awakened, wakeError, sessionStatus, mailbox }) {
  return {
    ok: true,
    messageId,
    queued: true,
    queuedOnly: !awakened,
    duplicate,
    awakened,
    ...(wakeError ? { wakeError } : {}),
    sessionStatus,
    mailbox,
  };
}

/**
 * 门铃口令（#389）：固定短句，只带 messageId，**不含正文**。
 * 正文留在信箱里由对方 `session_inbox` 按需读 —— 整段灌进输入口既可能落进别的线程，
 * 又把「有来信」这句话说得比信还长。长度与形状由测试钉住（<200 字、含 msgId、不含原文）。
 */
export function wakeTextFor(message) {
  return `[Concerto] 你有来信（${message?.id ?? '未知'}）。先调 session_inbox 读信；有未读按优先级处理并 session_send 回报，无未读立即结束，不要做别的。`;
}

/** 账本项去掉在途标记后的本体：认领/结算都从它出发，别把 `poking` 带进落盘结果。 */
function withoutInflight(entry) {
  const { poking, pokingAt, ...rest } = entry && typeof entry === 'object' ? entry : {};
  return rest;
}

/** 计数归一：非正整数一律当 0（老账本项没有新字段）。 */
function ledgerCount(value) {
  return Number.isInteger(value) && value > 0 ? value : 0;
}

/** 在途戳记还算不算「有人在敲」：时间戳读不出来就当过期，宁可再敲一次也别永久卡死。 */
function pokeInFlight(entry, nowMs) {
  if (!entry?.poking) return false;
  const at = Date.parse(String(entry.pokingAt ?? ''));
  return Number.isFinite(at) && nowMs - at <= POKE_INFLIGHT_TTL_MS;
}

/**
 * 成功一次 = 连续失败链断了（#391）：清 `failCount`/`failedOut`/`lastError`，
 * `lastFailAt` 只留作病史 —— 它不参与 `failedOut` 判定，也不会掩盖下一次冷却前的等待
 * （下一次冷却起点取它与 `pokedAt` 的较晚者，而成功刚写了更新的 `pokedAt`）。
 */
function withoutFailures(entry) {
  const { failCount, failedOut, lastError, ...rest } = entry && typeof entry === 'object' ? entry : {};
  return rest;
}

/**
 * 这一封信现在该不该再戳一次（#389/#391）：读 poke 账本，纯函数、无 IO。
 * 账本项按 messageId 记 `pokedAt`/`pokeCount`/`ackedAt`/`exhausted`/`failCount`/`failedOut`。
 * 五道门：已读（读即 ack）> 门铃坏透（连坏 5 次）> 戳够次数（第 4 次之后）> 正在敲 > 冷却未到。
 * `pokeCount` 只数**真敲开**的次数：敲不开记 `planPokeFailure` 的 `failCount`，不烧预算（#391）。
 * 放行时 `next` 就是要落盘的账本项；拒绝时 `code` 说明原因（也进回执的 `wakeError`）。
 */
export function planPoke({ entry, at } = {}) {
  const nowMs = Date.parse(String(at));
  if (!Number.isFinite(nowMs)) throw new TypeError('planPoke: at 必须是可解析的时间');
  const count = ledgerCount(entry?.pokeCount);
  const fails = ledgerCount(entry?.failCount);
  if (entry?.ackedAt) {
    return { poke: false, code: 'ALREADY_ACKED', reason: `信已在 ${entry.ackedAt} 被读走，不再戳` };
  }
  if (entry?.failedOut || fails >= MAX_POKE_FAILS) {
    return {
      poke: false,
      code: 'POKE_FAILED_OUT',
      reason: `门铃已连续失败 ${fails} 次（适配器始终没回 delivered:'started'），停手：修好适配器后清掉该 messageId 的账本项或换 idempotencyKey 重投`,
    };
  }
  if (entry?.exhausted || count > MAX_POKES) {
    return { poke: false, code: 'POKE_EXHAUSTED', reason: `已戳 ${count} 次仍未读，停戳` };
  }
  if (pokeInFlight(entry, nowMs)) {
    return { poke: false, code: 'POKE_IN_FLIGHT', reason: '上一次门铃还在路上（adapter.send 未回），别并发重敲' };
  }
  // 冷却：成功与失败共用一张表（#391）—— 门铃坏着时的重复投递同样不许打爆适配器。
  // 起点取「上次敲门」的较晚者：`pokedAt`（真敲开）与 `lastFailAt`（敲不开）都算敲过。
  const lastPokeMs = Date.parse(String(entry?.pokedAt ?? ''));
  const lastFailMs = Date.parse(String(entry?.lastFailAt ?? ''));
  const lastMs = Math.max(
    Number.isFinite(lastPokeMs) ? lastPokeMs : Number.NEGATIVE_INFINITY,
    Number.isFinite(lastFailMs) ? lastFailMs : Number.NEGATIVE_INFINITY,
  );
  if (Number.isFinite(lastMs)) {
    // 还没有成功过（count 为 0）按第 1 档冷却；之后按已敲开的次数取档。
    const tier = Math.max(count, 1);
    const waitMs = POKE_COOLDOWNS_MS[Math.min(tier, POKE_COOLDOWNS_MS.length) - 1];
    if (nowMs - lastMs < waitMs) {
      return {
        poke: false,
        code: 'POKE_COOLDOWN',
        reason: `距上次敲门 ${nowMs - lastMs}ms，未到第 ${tier} 次之后的冷却 ${waitMs}ms`,
      };
    }
  }
  const next = {
    ...withoutFailures(withoutInflight(entry)),
    pokedAt: new Date(nowMs).toISOString(),
    pokeCount: count + 1,
    ...(count + 1 > MAX_POKES ? { exhausted: true } : {}),
  };
  return { poke: true, next };
}

/**
 * 门铃没敲开（#391）：只加 `failCount`，**不动** `pokeCount`/`pokedAt` —— 预算要留给修好门铃之后的真戳。
 * `pokeCount` 与 `pokedAt` 原样保留，成功的一次冷却不会被后来的失败抹掉。
 * `lastFailAt` 是下一次 `planPoke` 的冷却起点之一（失败也冷却），成功结算时清零 `failCount`（只留病史）。
 * 连续满 `MAX_POKE_FAILS` 次置 `failedOut`，`planPoke` 之后一律回 `POKE_FAILED_OUT`。
 * 传 `error` 时把当次失败码记进 `lastError.code`：回执发出去之后就只剩账本能回答「为什么敲不开」。
 */
export function planPokeFailure({ entry, at, error } = {}) {
  const nowMs = Date.parse(String(at));
  if (!Number.isFinite(nowMs)) throw new TypeError('planPokeFailure: at 必须是可解析的时间');
  const failCount = ledgerCount(entry?.failCount) + 1;
  const failedOut = failCount >= MAX_POKE_FAILS;
  const code = error?.code;
  return {
    failCount,
    failedOut,
    next: {
      ...withoutInflight(entry),
      failCount,
      lastFailAt: new Date(nowMs).toISOString(),
      ...(typeof code === 'string' && code ? { lastError: { code } } : {}),
      ...(failedOut ? { failedOut: true } : {}),
    },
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

/**
 * 路径类入参白名单判定（#421）的单一来源：落在 allowed 内（或没配白名单且非 strict）回 null，否则回失败对象。
 * hub 的会话面 / OPS 面与宿主工单执行体（lib/index.js 的 seatExecutorsFor）共用这一把尺。
 */
export function assertInWorkspace(p, label, { allowed = [], raw = null, strict = false } = {}) {
  const allow = (allowed ?? []).map((w) => normPath(w));
  if (!allow.length && !strict) return null;
  if (allow.length && allow.some((a) => insideAllowed(normPath(p), a))) return null;
  return fail('WORKSPACE_NOT_ALLOWED', `${label} 不在 hub 的 workspace 白名单里：${raw ?? p}`);
}

function identityArg(args) {
  if (!args || typeof args !== 'object') return null;
  for (const key of FORBIDDEN_IDENTITY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(args, key)) return key;
  }
  return null;
}

/**
 * hub 自己那 7 件会话工具的定义：HTTP 的 tools/list 直接用，不另写一份。
 */
export const SESSION_TOOL_SPECS = [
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
    description: '先落信箱（queued 恒真），再按 adapter 真实判活唤醒 —— 只有 adapter 回 delivered:"started" 才是 awakened:true，'
      + '只入队时 awakened:false + queuedOnly:true；门铃只发固定短口令（不含正文）。'
      + '同一封信重复投递按 poke 账本冷却/限次，session_inbox 读过的信不再戳；支持 idempotencyKey。',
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

/**
 * 对外工具表 = 会话 7 件 + OPS 全表（`OPS` 长度，别在这里抄死条数）。
 * OPS 那半边由 `lib/mcp.js` 的 `opsToolSpecs()` 派生，与 stdio 面同一份契约；
 * 合并顺序就是调用优先级：先会话，未命中才落 OPS（同名 op 顶不掉会话工具）。
 */
export const HUB_TOOL_SPECS = [...SESSION_TOOL_SPECS, ...opsToolSpecs()];

/**
 * 路径类入参声明表（#421）：op → 该 op 里按「路径」解释、必须过白名单的入参名。
 * `work` 是通用路径参（OPS 里声明了 work 的 op 一律含它，无需逐个登记）；
 * 其余按 op 显式列在这里 —— 新增 op 带 dir/cwd 一类入参却不登记，test 的静态断言会红。
 * 表是手写的：字符串类型分不出「路径」和「名字」，只能靠这一层声明 + 测试兜。
 */
const EXTRA_PATH_ARGS = {
  authorize: ['dir'],
  unauthorize: ['dir'],
  messenger: ['dir'],
};

export const PATH_ARGS = Object.fromEntries(
  OPS.map((op) => [
    op.name,
    [...(op.params.includes('work') ? ['work'] : []), ...(EXTRA_PATH_ARGS[op.name] ?? [])],
  ]),
);

export function createHub({
  dir,
  workspaces = [],
  adapters = {},
  workRoot: workRootOpt = null,
  now = () => new Date().toISOString(),
  idFn = () => randomUUID(),
  host = hostname(),
  seatExecutors = {},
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
          // poke 账本按 messageId 记：老信箱文件没有这个字段，读时懒补成空表（#389）。
          pokes: mb?.pokes && typeof mb.pokes === 'object' ? mb.pokes : {},
          // 席位工单按 requestId 记（#478）：老信箱文件同样懒补。
          tickets: mb?.tickets && typeof mb.tickets === 'object' ? mb.tickets : {},
        };
      } catch {
        // 坏信箱按空信箱处理，后面的写会覆盖重建
      }
    }
    return { principal, messages: [], idempotency: {}, pokes: {}, tickets: {} };
  }

  function saveMailbox(mb) {
    writeFileAtomic(mailboxFile(mb.principal), `${JSON.stringify(mb, null, 2)}\n`);
  }

  function mailboxInfo(mb) {
    return { principal: mb.principal, count: mb.messages.length, file: mailboxFile(mb.principal) };
  }

  // 同进程内按收件方（recipient，即 session.agent/owner，不是调用方）串行化信箱读-改-写：
  // 并发请求不能拿旧快照回写。锁只包「读改写快照」这一段同步代码（#391）——
  // 谁在锁里 await probe/send，谁就把 session_inbox 一起堵到对方超时。
  // 同进程一条 promise 链少抢几次文件锁；跨进程互斥靠 withFileLock（#478，§2.7 多进程写纪律）。
  const mailboxLockFile = (recipient) => join(mailboxesDir, `${encodeURIComponent(recipient)}.lock`);
  const mailboxQueues = new Map();
  function withMailboxLock(recipient, fn) {
    const prev = mailboxQueues.get(recipient) ?? Promise.resolve();
    const runLocked = () => withFileLock(mailboxLockFile(recipient), fn, { code: 'MAILBOX_LOCK_TIMEOUT' });
    const run = prev.then(runLocked, runLocked);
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
    const deniedWorkspace = assertInWorkspace(resolvedWorkspace, 'workspace', { allowed, raw: workspace, strict: true });
    if (deniedWorkspace) return deniedWorkspace;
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

  /**
   * 门铃（#389/#391）：唤醒只有一个来源 —— 适配器明确回 `delivered:'started'`。
   * 「进了 codex 队列」只是 queued，不是已唤醒；同一封信按 poke 账本冷却/限次，读过的信不再戳。
   * 账本走「锁内认领 → 锁外 send → 锁内结算」三步（#391）：认领只写一个账本项，
   * send 期间不持有信箱锁，`session_inbox` 不被慢 send 堵住；并发的第二次敲同一封信拿不到认领，
   * 回 `POKE_IN_FLIGHT` 而不是再敲一次。
   * 失败不烧预算（`planPokeFailure` 只加 failCount），修好门铃之后还能接着戳。
   * 返回 { awakened, wakeError? }：没唤醒时 wakeError 说清为什么（NO_DRAINER / 冷却 / 上限 / 已读 / 正在敲）。
   * **不**要求调用方已持有信箱锁（自己按需取）。
   */
  async function poke({ session, recipient, message, sessionStatus }) {
    // 判不活时不敲（dead/unknown 在唤醒面上同义，诊断只在 session_status 透出）。
    if (sessionStatus === 'dead' || sessionStatus === 'unknown') return { awakened: false };
    const adapter = adapterMap[session.kind];
    if (!adapter || typeof adapter.send !== 'function') return { awakened: false };

    const messageId = message?.id;
    // ① 认领：只读改写一个账本项，锁里不 await 任何外部调用。
    const claim = await withMailboxLock(recipient, () => {
      const mb = loadMailbox(recipient);
      const at = now();
      const plan = planPoke({ entry: mb.pokes[messageId], at });
      if (!plan.poke) return { claimed: false, plan };
      // 认领只打在途标记：预算到结算那一步才花（失败要留预算，见 planPokeFailure）。
      mb.pokes[messageId] = { ...withoutInflight(mb.pokes[messageId]), poking: true, pokingAt: at };
      saveMailbox(mb);
      return { claimed: true, plan };
    });
    if (!claim.claimed) {
      return { awakened: false, wakeError: { code: claim.plan.code, reason: claim.plan.reason } };
    }

    // ② 敲门：锁外（慢 send 不许挡别人的读写）。
    let awakened = false;
    let wakeError;
    try {
      const res = await adapter.send({ session, message, wakeText: wakeTextFor(message) });
      awakened = res?.delivered === 'started';
      if (!awakened) {
        wakeError = {
          code: res?.code ?? (res?.ok === false ? 'AWAKEN_FAILED' : 'NO_DRAINER'),
          reason: res?.reason ?? '适配器只把信放进队列，没回 delivered:started（入队不等于已唤醒）',
          ...(res?.hint ? { hint: res.hint } : {}),
        };
      }
    } catch (error) {
      wakeError = { code: 'AWAKEN_FAILED', reason: error instanceof Error ? error.message : String(error) };
    }

    // ③ 结算：再读一次再合并（不拿认领时的旧快照整份回写），成功才花预算。
    await withMailboxLock(recipient, () => {
      const fresh = loadMailbox(recipient);
      const cur = withoutInflight(fresh.pokes[messageId]);
      if (awakened) {
        // 成功一次就把连续失败链清零（#391）：不清零等于「累计失败 5 次」，4 败 + 1 成 + 1 败
        // 会把已修好的门铃重新钉成 POKE_FAILED_OUT —— 正是本单要消灭的那类钉死。
        fresh.pokes[messageId] = { ...withoutFailures(cur), ...claim.plan.next };
      } else {
        const failPlan = planPokeFailure({ entry: cur, at: now(), error: wakeError });
        fresh.pokes[messageId] = failPlan.next;
        if (failPlan.failedOut && wakeError) {
          wakeError.reason = `${wakeError.reason}（门铃已连续失败 ${failPlan.failCount} 次，之后不再敲：修好适配器后清掉该账本项或换 idempotencyKey 重投）`;
        }
      }
      saveMailbox(fresh);
    });
    return { awakened, ...(wakeError ? { wakeError } : {}) };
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
    //
    // 锁只包信箱快照的读改写（#391）：先落信（或认出这是重复投递），把 probe 与 poke 都放到锁外。
    // 之前整段 send 都在锁里，一次慢唤醒就把同收件方的 `session_inbox` 堵住（实测上界 30s）。
    const idemKey = key ? JSON.stringify([principal, session.address, key]) : null;
    const prep = await withMailboxLock(recipient, () => {
      const mb = loadMailbox(recipient);
      const at = now();
      if (idemKey && mb.idempotency[idemKey]) {
        const prev = mb.idempotency[idemKey];
        // 重复投递 = 同一个 messageId 的再次门铃（#389）：要不要再戳由 poke 账本定，
        // 不再一律回 awakened:false（那等于「重试永不生效」），也不无限重戳。
        const prior = mb.messages.find((m) => m?.id === prev.messageId)
          ?? { id: prev.messageId, from: prev.from ?? principal, to: session.address, text, at: prev.at ?? at, idempotencyKey: key };
        return { duplicate: true, idemKey, messageId: prev.messageId, message: prior, at: prev.at ?? at };
      }
      const messageId = `m-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
      const message = { id: messageId, from: principal, to: session.address, text, at, idempotencyKey: key };
      mb.messages.push(message);
      // 先落信箱，再唤醒：唤醒失败也不丢消息。
      if (idemKey) mb.idempotency[idemKey] = { messageId, address: session.address, from: principal, key, at };
      saveMailbox(mb);
      return { duplicate: false, idemKey, messageId, message, at };
    });

    // 判活每次现 probe（#391）：重复投递不再复用首投缓存的状态 ——
    // 那句 idle 早过期，死会话会白敲一次门铃。
    const { state: sessionStatus } = await probeSession(session);
    const woken = await poke({ session, recipient, message: prep.message, sessionStatus });

    const mailbox = prep.idemKey
      ? await withMailboxLock(recipient, () => {
        // 重新读取再合并：poke 刚写过账本，别拿等待前的旧快照把它冲掉。
        const fresh = loadMailbox(recipient);
        fresh.idempotency[prep.idemKey] = {
          ...(fresh.idempotency[prep.idemKey] ?? {}),
          messageId: prep.messageId,
          address: session.address,
          from: principal,
          key,
          at: prep.at,
          awakened: woken.awakened,
          // 病史字段（#391）：只有人看信箱文件时才有意义，代码一律现 probe，所以它**可能过期**。
          lastKnownStatus: sessionStatus,
        };
        saveMailbox(fresh);
        return mailboxInfo(fresh);
      })
      : mailboxInfo(loadMailbox(recipient));

    return sendReceipt({
      messageId: prep.messageId,
      duplicate: prep.duplicate,
      awakened: woken.awakened,
      ...(woken.wakeError ? { wakeError: woken.wakeError } : {}),
      sessionStatus,
      mailbox,
    });
  }

  async function session_inbox(args, principal) {
    const bad = identityArg(args);
    if (bad) return fail('IDENTITY_ARG_FORBIDDEN', `入参不允许携带身份键：${bad}`);
    if (typeof principal !== 'string' || !principal) return fail('IDENTITY_REQUIRED', '缺少连接主体');
    // 读即 ack（#389）：读过的信记 ackedAt，门铃不再为它响 —— 否则「没读」与「读完了」在账本里长得一样。
    return withMailboxLock(principal, async () => {
      const mb = loadMailbox(principal);
      const at = now();
      let acked = 0;
      for (const msg of mb.messages) {
        if (typeof msg?.id !== 'string' || !msg.id) continue;
        if (mb.pokes[msg.id]?.ackedAt) continue;
        mb.pokes[msg.id] = { ...(mb.pokes[msg.id] ?? {}), pokeCount: mb.pokes[msg.id]?.pokeCount ?? 0, ackedAt: at };
        acked += 1;
      }
      if (acked > 0) saveMailbox(mb);
      return { ok: true, principal, messages: mb.messages, mailbox: mailboxInfo(mb) };
    });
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

  function readSession(sid) {
    const file = sessionFile(sid);
    if (!existsSync(file)) return null;
    try {
      const s = JSON.parse(readFileSync(file, 'utf8'));
      return s && typeof s.id === 'string' ? s : null;
    } catch {
      return null;
    }
  }

  // ---- 席位投递（#478，A3b）：信封宿主盖章 + 三态回执 + 同 requestId 幂等 -----------
  // A3b 里 principal 按 incumbent.sessionId 认席位（A3c 接线时由 token → 会话 id 绑定）；
  // 席位存储一律走 `concerto-seats.js`（不改、不重写树边/环判纯函数）。
  const seatOf = (principal, seats) => seats.find((s) => s.incumbent && s.incumbent.sessionId === principal && s.incumbent.host === host) ?? null;

  /** 投递态为何排队：vacant / rotating / busy / poked（§2.6）。空闲才敲铃，沿用 poke 预算/冷却。 */
  async function seatDeliveryWhy(toName, ticket) {
    const seat = readSeat(root, toName);
    if (!seat) return { why: 'vacant' };
    if (seat.state === 'rotating') return { why: 'rotating' };
    const inc = seat.incumbent;
    if (!inc || typeof inc.sessionId !== 'string' || !inc.sessionId) return { why: 'vacant' };
    if (inc.host && inc.host !== host) return { why: 'vacant' }; // 别的机器的席位本机敲不到（§六 不做跨机）
    const session = SESSION_ID_RE.test(inc.sessionId) ? readSession(inc.sessionId) : null;
    if (!session || session.state === 'closed') return { why: 'vacant' };
    const { state } = await probeSession(session);
    if (state === 'dead' || state === 'unknown') return { why: 'vacant' };
    if (state === 'busy') return { why: 'busy' };
    const woken = await poke({
      session,
      recipient: toName,
      message: { id: ticket.requestId, from: ticket.from.seat, to: toName, at: ticket.at },
      sessionStatus: state,
    });
    if (woken.awakened) return { why: 'poked' };
    return { why: 'busy', ...(woken.wakeError ? { wakeError: woken.wakeError } : {}) };
  }

  /** 验信（§2.4 硬锁三）：信封 (host, session) == 席位当前 incumbent、epoch 相符、树边允许、不是环。 */
  function verifyTicketSender(ticket, seats, toSeat) {
    const from = ticket.from;
    if (!from || typeof from !== 'object' || typeof from.seat !== 'string' || !SEAT_RE.test(from.seat)) {
      return fail('SEAT_EDGE_DENIED', '工单 from 缺失或不合法');
    }
    const fromSeat = seats.find((s) => s.seat === from.seat) ?? null;
    if (!fromSeat) return fail('SEAT_EDGE_DENIED', `信封 from.seat 不存在：${from.seat}`);
    const inc = fromSeat.incumbent;
    // epoch 不符先判 STALE_EPOCH：轮换后旧会话持旧 epoch 的票，真实原因是 epoch 过期（§2.4 硬锁三）
    if ((Number(from.epoch) || 0) !== (Number(fromSeat.epoch) || 0)) {
      return fail('STALE_EPOCH', `信封 epoch=${from.epoch} ≠ 席位 ${from.seat} 当前 epoch=${fromSeat.epoch}`);
    }
    if (!inc || inc.host !== from.host || inc.sessionId !== from.session) {
      return fail(
        'SEAT_EDGE_DENIED',
        `信封身份不符：from=(${from.host ?? '?'}, ${from.session ?? '?'}) ≠ 席位 ${from.seat} 当前 incumbent (${inc?.host ?? '-'}, ${inc?.sessionId ?? '-'})`,
      );
    }
    if (!seatEdgeAllows(fromSeat, toSeat, ticket.op)) {
      return fail('SEAT_EDGE_DENIED', `树边不允许：${from.seat} → ${toSeat.seat} op=${ticket.op}`);
    }
    if (isReentrant(ticket.path, toSeat.seat, ticket.requestId)) {
      const path = pathPush(ticket.path, toSeat.seat);
      return {
        ok: false,
        code: 'REENTRY',
        reason: `环/重复进入：${toSeat.seat} 已在 path 里（path=${JSON.stringify(path)}）`,
        path,
        traceId: ticket.traceId,
        requestId: ticket.requestId,
      };
    }
    return null;
  }

  /** 执行体回执归一（§2.6）：`ok:true` 缺合法 `phase` → `REPLY_MALFORMED`（不替它补 executed）。 */
  function normalizeSeatReply(reply, { ticket, toSeat }) {
    const base = { traceId: ticket.traceId, requestId: ticket.requestId };
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
      return { ok: false, code: 'REPLY_MALFORMED', reason: `执行体必须回对象，实得 ${Array.isArray(reply) ? 'array' : typeof reply}`, ...base };
    }
    if (reply.ok !== true) {
      return {
        ok: false,
        code: typeof reply.code === 'string' && reply.code ? reply.code : 'OP_FAILED',
        reason: String(reply.reason ?? reply.code ?? '执行体回 ok:false'),
        ...base,
      };
    }
    if (reply.phase !== 'executed') {
      return {
        ok: false,
        code: 'REPLY_MALFORMED',
        reason: `ok:true 缺合法 phase（实得 ${JSON.stringify(reply.phase ?? null)}；只认 'executed'）`,
        ...base,
      };
    }
    return {
      ok: true,
      phase: 'executed',
      traceId: ticket.traceId,
      requestId: ticket.requestId,
      executedBySeat: toSeat.seat,
      executedByEpoch: Number(toSeat.epoch) || 0,
      executedBy: { pid: process.pid, host },
      data: reply.data === undefined ? null : reply.data,
    };
  }

  async function seatDeliver(args, principal) {
    const bad = identityArg(args);
    if (bad) return fail('IDENTITY_ARG_FORBIDDEN', `入参不允许携带身份键：${bad}`);
    if (typeof principal !== 'string' || !principal) return fail('IDENTITY_REQUIRED', '缺少连接主体');
    const toName = args?.toSeat;
    if (typeof toName !== 'string' || !SEAT_RE.test(toName)) return fail('SEAT_INVALID_NAME', `toSeat 不合法：${JSON.stringify(toName)}`);
    const requestId = typeof args?.requestId === 'string' && args.requestId ? args.requestId : null;
    if (!requestId) return fail('REQUEST_ID_REQUIRED', 'requestId 必填（同 requestId 重投查回执，不新开查询 op）');
    const traceId = typeof args?.traceId === 'string' && args.traceId ? args.traceId : requestId;
    const op = typeof args?.op === 'string' && args.op ? args.op : null;
    if (!op) return fail('OP_REQUIRED', 'op 必填');
    const opArgs = args?.args === undefined ? {} : args.args;
    const path = Array.isArray(args?.path) ? args.path : [];

    const seats = listSeats(root);
    const fromSeat = seatOf(principal, seats);
    if (!fromSeat) return fail('SEAT_EDGE_DENIED', `principal ${principal} 不是本机（${host}）任何席位的 incumbent`);
    if (fromSeat.state !== 'active' && fromSeat.state !== 'rotating') {
      return fail('SEAT_EDGE_DENIED', `席位 ${fromSeat.seat} 当前 state=${fromSeat.state}，不能派活`);
    }
    const toSeat = seats.find((s) => s.seat === toName) ?? null;
    if (!toSeat) return fail('SEAT_EDGE_DENIED', `目标席位不存在：${toName}`);
    if (!seatEdgeAllows(fromSeat, toSeat, op)) {
      return fail(
        'SEAT_EDGE_DENIED',
        `树边不允许：${fromSeat.seat} → ${toName} op=${op}（parentSeat=${toSeat.parentSeat ?? 'null'}，acceptedOps=${JSON.stringify(toSeat.acceptedOps ?? [])}）`,
      );
    }
    // 信封由宿主盖章：from 一个字都不从入参取（identityArg 已挡身份键）。
    const from = { seat: fromSeat.seat, session: fromSeat.incumbent.sessionId, host: fromSeat.incumbent.host, epoch: Number(fromSeat.epoch) || 0 };

    const prep = await withMailboxLock(toName, () => {
      const mb = loadMailbox(toName);
      const existing = mb.tickets[requestId];
      if (existing) {
        // 同 requestId 从另一席位（或旧 epoch）再来：不许拿到别人那单的回执（§2.4）
        if (existing.from?.seat !== from.seat) {
          return { denied: fail('SEAT_EDGE_DENIED', `requestId=${requestId} 已属席位 ${existing.from?.seat ?? '?'}，${from.seat} 不能复用`) };
        }
        if ((Number(existing.from?.epoch) || 0) !== (Number(from.epoch) || 0)) {
          return { denied: fail('STALE_EPOCH', `requestId=${requestId} 既有票 epoch=${existing.from?.epoch} ≠ 当前 epoch=${from.epoch}`) };
        }
        if ((existing.status === 'executed' || existing.status === 'failed') && existing.receipt) return { receipt: existing.receipt };
        return { ticket: existing };
      }
      if (isReentrant(path, toName, requestId)) return { reentry: true };
      const ticket = {
        requestId,
        traceId,
        op,
        args: opArgs,
        path,
        from,
        toSeat: toName,
        ledgerTxnKey: deriveLedgerTxnKey(requestId, toName),
        status: 'pending',
        receipt: null,
        at: now(),
      };
      mb.tickets[requestId] = ticket;
      saveMailbox(mb);
      return { ticket };
    });
    if (prep.denied) return prep.denied;
    if (prep.receipt) return prep.receipt;
    if (prep.reentry) {
      const fullPath = pathPush(path, toName);
      return {
        ok: false,
        code: 'REENTRY',
        reason: `环/重复进入：${toName} 已在 path 里或 requestId=${requestId} 在飞（path=${JSON.stringify(fullPath)}）`,
        path: fullPath,
        traceId,
        requestId,
      };
    }
    const why = await seatDeliveryWhy(toName, prep.ticket);
    const receipt = { ok: true, phase: 'queued', traceId, requestId, toSeat: toName, why: why.why, ...(why.wakeError ? { wakeError: why.wakeError } : {}) };
    await withMailboxLock(toName, () => {
      const mb = loadMailbox(toName);
      const cur = mb.tickets[requestId];
      if (cur && cur.status === 'pending') {
        cur.receipt = receipt;
        saveMailbox(mb);
      }
    });
    return receipt;
  }

  async function seatAccept(args, principal) {
    const bad = identityArg(args);
    if (bad) return fail('IDENTITY_ARG_FORBIDDEN', `入参不允许携带身份键：${bad}`);
    if (typeof principal !== 'string' || !principal) return fail('IDENTITY_REQUIRED', '缺少连接主体');
    const requestId = typeof args?.requestId === 'string' && args.requestId ? args.requestId : '';
    if (!requestId) return fail('REQUEST_ID_REQUIRED', 'requestId 必填');
    const seats = listSeats(root);
    const toSeat = seatOf(principal, seats);
    if (!toSeat) return fail('SEAT_EDGE_DENIED', `principal ${principal} 不是本机（${host}）任何席位的 incumbent`);
    const toName = toSeat.seat;

    // ① 锁内取工单 + 验信 + 置 running（执行体不在锁里跑，慢执行不堵同席信箱）
    const claimed = await withMailboxLock(toName, () => {
      const mb = loadMailbox(toName);
      const t = mb.tickets[requestId];
      if (!t) return { deny: fail('TICKET_NOT_FOUND', `席位 ${toName} 没有 requestId=${requestId} 的工单`) };
      if ((t.status === 'executed' || t.status === 'failed') && t.receipt) return { receipt: t.receipt };
      if (t.status === 'running' && !seatClaimExpired(t, Date.parse(now()))) {
        return { receipt: { ok: true, phase: 'queued', traceId: t.traceId, requestId, toSeat: toName, why: 'busy' } };
      }
      const denied = verifyTicketSender(t, seats, toSeat);
      if (denied) return { deny: denied };
      t.status = 'running';
      t.claimedAt = now();
      mb.tickets[requestId] = t;
      saveMailbox(mb);
      return { ticket: t };
    });
    if (claimed.deny) return claimed.deny;
    if (claimed.receipt) return claimed.receipt;

    // ② 锁外执行（只有同 requestId 的第一个 accept 能走到这里）
    const ticket = claimed.ticket;
    const executor = Object.prototype.hasOwnProperty.call(seatExecutors, ticket.op) ? seatExecutors[ticket.op] : null;
    let receipt;
    if (typeof executor !== 'function') {
      receipt = { ok: false, code: 'HOST_DEPS_MISSING', reason: `hub 没有 op=${ticket.op} 的执行体（A3c 由 mcp 注入）`, traceId: ticket.traceId, requestId };
    } else {
      let reply;
      try {
        reply = await executor({ op: ticket.op, args: ticket.args, ticket, from: ticket.from, toSeat: toName });
      } catch (error) {
        reply = { ok: false, code: 'OP_FAILED', reason: error instanceof Error ? error.message : String(error) };
      }
      receipt = normalizeSeatReply(reply, { ticket, toSeat });
    }

    // ③ 结算：终态回执落盘，之后同 requestId 重投/重取都拿这一份
    await withMailboxLock(toName, () => {
      const mb = loadMailbox(toName);
      const cur = mb.tickets[requestId];
      if (cur) {
        cur.status = receipt.ok ? 'executed' : 'failed';
        cur.receipt = receipt;
        cur.doneAt = now();
        saveMailbox(mb);
      }
    });
    return receipt;
  }

  // 席位通道不走 tools/list（A3b 不接线，A3c 再挂 op 面）；与 tools 同口径吞异常。
  const seat = Object.create(null);
  for (const [name, fn] of Object.entries({ deliver: seatDeliver, accept: seatAccept })) {
    seat[name] = async (args, principal) => {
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

  // ---- OPS 全表（#420）：与 lib/mcp.js 的 stdio 面同一份契约，无宿主降级 --------
  // 为什么在这里：hub 原先只有会话 7 件，Codex 连上来调不到任何 code_op；而 lib/mcp.js
  // 早就能在无宿主下跑全部 op。两处各写一份工具面 = 契约分叉（OPS 加一个 op，stdio 面
  // 自动跟上、hub 面不会），所以规格取 opsToolSpecs、实现复用 createHeadlessRun。
  // work 的根 = hub 的 workspace 根（workspaces[0]，没配则 hub 自己的目录）；
  // 配了白名单时 work 必须落在白名单里，与 session_spawn 的 workspace 同一把尺。
  // 路径类入参（work / dir …）一律按 PATH_ARGS 声明表过同一个 assertInWorkspace（#421）：
  // 收口在入口，不在每个 op 里各抄一遍 —— 新 op 登记进表就自动被覆盖。
  const workRoot = resolve(workRootOpt ?? workspaces[0] ?? root);
  const runOp = createHeadlessRun(workRoot);
  // 与 lib/mcp.js 的 callTool 同口径：路径类入参相对 workRoot 解析。审计流水记的也是这一份 work。
  const resolveWork = (args) => resolve(workRoot, typeof args?.work === 'string' ? args.work.trim() : '');
  for (const op of OPS) {
    if (tools[op.name]) continue; // 会话面优先：OPS 里将来出现同名 op 也不许顶掉会话工具
    // principal 一路带到 op 上下文（#423）：hub 侧调用方身份只来自 token 映射，它落成
    // `agent.name` 而不是 id —— 判角色的闸（review/audit/approve/skip*/写域）照旧判 unknown，
    // 台账里却留下「谁调的」（见 lib/mcp.js 的 headlessRunContext）。
    const opImpl = async (args, principal) => {
      try {
        if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
          return fail('INVALID_ARGUMENTS', 'arguments 必须是对象');
        }
        // 与 lib/mcp.js 的 callTool 同口径：路径类入参相对 workRoot 解析，再统一过白名单。
        const argv = { ...(args ?? {}) };
        argv.work = resolveWork(args);
        for (const key of PATH_ARGS[op.name] ?? []) {
          if (key !== 'work') {
            const raw = typeof argv[key] === 'string' ? argv[key].trim() : '';
            // 缺省不补：authorize 缺 dir 有它自己的报错，别替它编一个路径出来
            if (!raw) continue;
            argv[key] = resolve(workRoot, raw);
          }
          const given = typeof args?.[key] === 'string' ? args[key].trim() : '';
          const denied = assertInWorkspace(argv[key], key, { allowed, raw: given || argv[key] });
          if (denied) return denied;
        }
        const out = await runOp({ name: op.name, args: argv, work: argv.work, principal });
        // 失败的机器码有的在顶层、有的在 data.code（工具实现返回 out.code，ops 层收进 data）：
        // 统一提到顶层，调用方不必按 op 猜码藏在哪一层。
        const code = out?.data && typeof out.data === 'object' && typeof out.data.code === 'string' ? out.data.code : null;
        return {
          ok: out?.ok !== false,
          ...(code ? { code } : {}),
          text: String(out?.text ?? ''),
          ...(out?.data === undefined ? {} : { data: out.data }),
          ...(out?.audit ? { audit: out.audit } : {}),
        };
      } catch (error) {
        return fail('HUB_ERROR', error instanceof Error ? error.message : String(error));
      }
    };
    // 审计流水包在**出口**（#423 审校②）：`INVALID_ARGUMENTS`、`WORKSPACE_NOT_ALLOWED` 这类
    // 前置拒绝在原实现里 run 之前就 return 了，流水一行不落 —— 外部宿主在白名单外反复试探，
    // 恰恰是唯一无痕的那类调用。成功／业务失败／前置拒绝同走这一层，code 各按其值，不在三处各写一遍。
    tools[op.name] = async (args, principal) => {
      const out = await opImpl(args, principal);
      recordOpsCall({ op: op.name, actor: principal, work: resolveWork(args), args, out });
      return out;
    };
  }

  return { dir: root, tools, seat };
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
    async send({ session, wakeText }) {
      if (shimReason) return fail('CODEX_CMD_NOT_EXECUTABLE', shimReason);
      if (!session?.threadId) return fail('THREAD_ID_REQUIRED', 'codex 会话缺少 threadId');
      if (typeof wakeText !== 'string' || !wakeText) return fail('EMPTY_WAKE_TEXT', 'wakeText 不能为空（正文留在信箱里，不进队列）');
      try {
        const result = await enqueueMessage({
          threadId: session.threadId,
          message: wakeText,
          command: codexCommand,
          ...(run ? { run } : {}),
        });
        // 找不到可执行文件时别让用户猜：按 spawn 事件源（spawnError.code）判，不读 reason 文案（#351）。
        // reason 保留原始报错，诊断只作为 hint 附加，不改写 codex 自己的话。
        if (result?.ok === false && result.spawnError?.code === 'ENOENT') {
          return { ...fail(result.code ?? 'CODEX_ENQUEUE_FAILED', result.reason), hint: codexNotFoundReason(resolved) };
        }
        if (result?.ok === false) return result;
        // 只入队（#389）：本机没有 drainer 会把队列跑起来，别把「入队成功」报成「已唤醒」。
        return {
          ...result,
          delivered: 'queued',
          code: 'NO_DRAINER',
          reason: '信已入 codex 队列，但本机没有 drainer（daemon/queue 开跑）—— 入队不等于已唤醒',
        };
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
  // 门铃口令（#389）：只带 msgId，不搬运正文。
  const wake = wakeTextFor({ id: 'm-42', text: '正文不该出现在口令里' });
  if (!wake.includes('m-42') || wake.includes('正文不该出现')) {
    throw new Error(`wakeTextFor demo FAIL: 口令必须含 msgId 且不含正文：${wake}`);
  }
  if (wake.length >= 200) throw new Error(`wakeTextFor demo FAIL: 口令必须 <200 字：${wake.length}`);

  // poke 账本（#389）：冷却 5/15/60min，第 4 次之后 exhausted，读过的信不再戳。
  const t0 = Date.parse('2026-12-28T00:00:00.000Z');
  const iso = (ms) => new Date(ms).toISOString();
  const first = planPoke({ entry: undefined, at: iso(t0) });
  if (!first.poke || first.next.pokeCount !== 1) throw new Error('planPoke demo FAIL: 首戳应立即放行');
  const cooled = planPoke({ entry: first.next, at: iso(t0 + 60_000) });
  if (cooled.poke || cooled.code !== 'POKE_COOLDOWN') {
    throw new Error(`planPoke demo FAIL: 冷却期内不该戳：${JSON.stringify(cooled)}`);
  }
  let entry = first.next;
  for (const at of [iso(t0 + 5 * 60_000), iso(t0 + 20 * 60_000), iso(t0 + 80 * 60_000)]) {
    const step = planPoke({ entry, at });
    if (!step.poke) throw new Error(`planPoke demo FAIL: ${at} 应放行（pokeCount=${entry.pokeCount}）：${JSON.stringify(step)}`);
    entry = step.next;
  }
  if (entry.pokeCount !== 4 || entry.exhausted !== true) {
    throw new Error(`planPoke demo FAIL: 第 4 次后应 exhausted：${JSON.stringify(entry)}`);
  }
  if (planPoke({ entry, at: iso(t0 + 200 * 60_000) }).code !== 'POKE_EXHAUSTED') {
    throw new Error('planPoke demo FAIL: exhausted 之后不该再戳');
  }
  if (planPoke({ entry: { pokedAt: iso(t0), pokeCount: 1, ackedAt: iso(t0) }, at: iso(t0 + 200 * 60_000) }).code !== 'ALREADY_ACKED') {
    throw new Error('planPoke demo FAIL: 读过的信不该再戳');
  }

  // 失败不烧预算（#391）：敲不开只加 failCount，pokeCount/pokedAt 原样留在账本里。
  let failed = { pokedAt: iso(t0), pokeCount: 1 };
  for (let i = 1; i <= MAX_POKE_FAILS; i += 1) {
    const fp = planPokeFailure({ entry: failed, at: iso(t0 + i * 1000) });
    failed = fp.next;
    if (fp.next.failCount !== i || fp.next.pokeCount !== 1 || fp.next.pokedAt !== iso(t0)) {
      throw new Error(`planPokeFailure demo FAIL: 失败不该动预算或上次成功时间：${JSON.stringify(fp.next)}`);
    }
    if (fp.failedOut !== (i >= MAX_POKE_FAILS)) throw new Error(`planPokeFailure demo FAIL: 第 ${i} 次 failedOut 判定错`);
  }
  if (planPoke({ entry: failed, at: iso(t0 + 200 * 60_000) }).code !== 'POKE_FAILED_OUT') {
    throw new Error('planPoke demo FAIL: 门铃坏透之后不该再戳（POKE_FAILED_OUT）');
  }
  // 失败也冷却（#391）：失败 4 次不影响预算（pokeCount 还是 1），但 lastFailAt 自己起算冷却。
  const fourFails = { pokedAt: iso(t0), pokeCount: 1, failCount: 4, lastFailAt: iso(t0 + 1000) };
  if (planPoke({ entry: fourFails, at: iso(t0 + 5 * 60_000 + 1) }).code !== 'POKE_COOLDOWN') {
    throw new Error('planPoke demo FAIL: 失败后同一时刻重投必须被冷却挡住（不然门铃坏着能被连敲）');
  }
  const afterFails = planPoke({ entry: fourFails, at: iso(t0 + 1000 + 5 * 60_000) });
  if (!afterFails.poke) throw new Error(`planPoke demo FAIL: 失败不该消耗预算，冷却过后仍应放行：${JSON.stringify(afterFails)}`);
  // 成功一次即清零失败链：4 败 + 1 成之后账本里不该再留 failCount。
  if ('failCount' in afterFails.next || 'lastError' in afterFails.next) {
    throw new Error(`planPoke demo FAIL: 成功一次要清掉连续失败计数：${JSON.stringify(afterFails.next)}`);
  }
  if (afterFails.next.lastFailAt !== iso(t0 + 1000) || afterFails.next.pokeCount !== 2) {
    throw new Error(`planPoke demo FAIL: 成功要保留病史、推进预算：${JSON.stringify(afterFails.next)}`);
  }
  // 在途认领：别的请求正在敲这一封信，并发重投不该再敲一次；过了 TTL 就按过期处理。
  const inflight = { pokeCount: 1, pokedAt: iso(t0), poking: true, pokingAt: iso(t0 + 10 * 60_000) };
  if (planPoke({ entry: inflight, at: iso(t0 + 10 * 60_000 + 1000) }).code !== 'POKE_IN_FLIGHT') {
    throw new Error('planPoke demo FAIL: 在途认领期内不该并发重敲');
  }
  if (planPoke({ entry: inflight, at: iso(t0 + 10 * 60_000 + POKE_INFLIGHT_TTL_MS) }).code !== 'POKE_IN_FLIGHT') {
    throw new Error('planPoke demo FAIL: 在途 TTL 边界（=TTL）仍算在途，否则 send 卡到超时会被并发再敲一次');
  }
  if (!planPoke({ entry: inflight, at: iso(t0 + 10 * 60_000 + POKE_INFLIGHT_TTL_MS + 1) }).poke) {
    throw new Error('planPoke demo FAIL: 在途认领过期后应能重敲（别让一次崩溃永久封死这封信）');
  }

  // session_send 回执的五种可达形状（#353/#389）：文档 8.4 直接抄这里的输出。
  const mailbox = { principal: 'codex', count: 1, file: '<hub-dir>/mailboxes/codex.json' };
  const shapes = [
    // ① 真唤醒：只有适配器明确回 delivered:'started'（接了 drainer 才会发生）
    sendReceipt({ messageId: 'm-1', duplicate: false, awakened: true, sessionStatus: 'idle', mailbox }),
    // ② codex 的常态：入队成功但没有 drainer —— queued 真、awakened 假
    sendReceipt({
      messageId: 'm-2',
      duplicate: false,
      awakened: false,
      wakeError: { code: 'NO_DRAINER', reason: '信已入 codex 队列，但本机没有 drainer（daemon/queue 开跑）—— 入队不等于已唤醒' },
      sessionStatus: 'idle',
      mailbox,
    }),
    // ③ 同一封信重复投递但还在冷却：不再敲门铃（POKE_EXHAUSTED / ALREADY_ACKED 同形状）
    sendReceipt({
      messageId: 'm-2',
      duplicate: true,
      awakened: false,
      wakeError: { code: 'POKE_COOLDOWN', reason: '距上次敲门 60000ms，未到第 1 次之后的冷却 300000ms' },
      sessionStatus: 'idle',
      mailbox,
    }),
    // ④ 命令本身不可执行：诊断收进 wakeError（#351/#353 不变）
    sendReceipt({
      messageId: 'm-3',
      duplicate: false,
      awakened: false,
      wakeError: { code: 'CODEX_CMD_NOT_EXECUTABLE', reason: 'codex.cmd 不是可执行文件（win32 脚本包装）', hint: '改用 codex.exe 或 --codex-bin' },
      sessionStatus: 'idle',
      mailbox,
    }),
    // ⑤ 判不活：根本不调 adapter.send，没有唤醒失败可报
    sendReceipt({ messageId: 'm-4', duplicate: false, awakened: false, sessionStatus: 'unknown', mailbox }),
  ];
  // 成功回执不带 wakeError；任何一种都不许在顶层冒出 fail() 的键名；queuedOnly 与 awakened 必须互补。
  if ('wakeError' in shapes[0]) throw new Error('sendReceipt demo FAIL: 唤醒成功时不该有 wakeError 键');
  for (const shape of shapes) {
    for (const k of ['code', 'reason', 'hint']) {
      if (k in shape) throw new Error(`sendReceipt demo FAIL: 顶层不该有 ${k}：${JSON.stringify(shape)}`);
    }
    if (shape.queuedOnly !== !shape.awakened) throw new Error(`sendReceipt demo FAIL: queuedOnly 与 awakened 必须互补：${JSON.stringify(shape)}`);
    console.log(JSON.stringify(shape));
  }
  console.log(`concerto-hub demo OK（本机 codex：${resolveCodexCommand().command}；收件方回落：声明→agent→owner）`);
}
