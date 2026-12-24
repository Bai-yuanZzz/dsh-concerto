/**
 * concerto / concerto-sessions —— 往**任意**会话投一条消息。
 *
 * 为什么需要：`lib/executor.js` 的 `subagents.sendMessage` 只能父→子。信使要把指令
 * 投给另一个项目的主管（两个独立根会话，互不为父子），那条路走不通。
 *
 * 宿主**没有** `sessions` 服务（`ctx.get('sessions')` 恒为 null）；`dsh-superagent` 里那个
 * `host.sessions` 是它自己的类实例。真正可用的路只有一条：
 * `sessionController.resolveAgent(sessionId)` → `{agent}` → `agent.followup(msg)`
 * （queue）/ `agent.steer(msg)` / `agent.inject(msg)`。消息就是个冻结的 user 消息对象：
 * `{id, role:'user', content:[{type:'text',text}], source:{kind:'concerto'}}`
 * （DSH v4 持久化闸拒绝 `source.kind:'plugin'`，只收 producer-owned kind；形状对齐
 * `dsh-superagent/lib/index.js:8989-9073` 的 `AgentDelivery.send`，但 source 换成自己的 kind）。
 *
 * 投递（`promptSession`）与**建会话**（`ensureSession`）两件事，都只碰宿主的
 * `sessionController` / `workspaceRegistry`，不猜它们内部。
 * 建会话的配方抄自 `dsh-superagent/lib/index.js:9309-9346`（resolveAgent → 命中
 * session/not-found 就 workspaceRegistry.create(cwd) → sessionController.create）。
 * 不设权限、不改模型：那两件是本插件的立场之外的事，留给用户/预设。
 *
 * 硬约束：不要加 `export default`。
 */

/**
 * 确保 `sessionId` 这个会话在 `cwd` 里存在（不存在就建）。
 * @param {object} ctx
 * @param {{sessionId:string, cwd:string, title?:string, agentPreset?:string}} opts
 * @returns {Promise<{ok:boolean, sessionId:string, created?:boolean, error?:string}>}
 */
export async function ensureSession(ctx, opts = {}) {
  const sid = String(opts.sessionId ?? '').trim();
  const cwd = String(opts.cwd ?? '').trim();
  if (!sid) return { ok: false, sessionId: '', error: 'MISSING_SESSION：需要会话 id' };
  if (!cwd) return { ok: false, sessionId: sid, error: 'MISSING_CWD：需要会话的工作目录' };
  const controller = safeGet(ctx, 'sessionController');
  if (!controller?.resolveAgent || !controller?.create) {
    return { ok: false, sessionId: sid, error: 'NO_SERVICE：宿主没有 sessionController（或缺少 resolveAgent/create）' };
  }
  let result;
  try {
    result = await controller.resolveAgent(sid);
  } catch (error) {
    return { ok: false, sessionId: sid, error: `RESOLVE_FAILED：${error?.message ?? error}` };
  }
  let created = false;
  if (result && 'error' in result && result.error?.code === 'session/not-found') {
    const registry = safeGet(ctx, 'workspaceRegistry');
    if (!registry?.create) {
      return { ok: false, sessionId: sid, error: 'NO_SERVICE：宿主没有 workspaceRegistry，建不出会话' };
    }
    try {
      const workspace = await registry.create(cwd);
      await controller.create({
        sessionId: sid,
        workspaceId: workspace.id,
        ...(opts.agentPreset ? { agentPreset: opts.agentPreset } : {}),
      });
      result = await controller.resolveAgent(sid);
      created = true;
    } catch (error) {
      return { ok: false, sessionId: sid, error: `CREATE_FAILED：${error?.message ?? error}` };
    }
  }
  if (result && 'error' in result) {
    return { ok: false, sessionId: sid, error: `RESOLVE_FAILED：${result.error?.code ?? 'unknown'}` };
  }
  const title = String(opts.title ?? '').trim();
  if (title && typeof controller.rename === 'function') {
    try {
      await controller.rename({ sessionId: sid, title });
    } catch {
      /* 改名失败不影响会话可用 */
    }
  }
  return { ok: true, sessionId: sid, created };
}

/**
 * 从宿主查目标会话的工作目录（投递落信箱时要按收件方工作区落，不能拿发送方 cwd 兜底）。
 * 会话没在线/宿主没有该会话/查不到 cwd 一律返回 ''，调用方据此退到别的归属来源。
 * @param {object} ctx
 * @param {string} sessionId
 * @returns {Promise<string>}
 */
export async function resolveSessionCwd(ctx, sessionId) {
  const sid = String(sessionId ?? '').trim();
  if (!sid) return '';
  const controller = safeGet(ctx, 'sessionController');
  if (!controller?.resolveAgent) return '';
  try {
    const result = await controller.resolveAgent(sid);
    if (!result || 'error' in result) return '';
    const cwd = result.agent?.session?.header?.cwd ?? result.agent?.session?.cwd ?? '';
    return typeof cwd === 'string' ? cwd.trim() : '';
  } catch {
    return '';
  }
}

/** 由项目目录推一个稳定的会话 id（同一项目永远同一个，换进程也不变）。 */
export function sessionIdForProject(cwd) {
  return `cs-${hash(String(cwd ?? '').toLowerCase())}`;
}

/** 取宿主服务，取不到返回 null。 */
function safeGet(ctx, name) {
  try {
    return ctx?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

/**
 * 投递失败的文案映射：宿主拒绝的是子 Agent 会话（origin==='subagent'），
 * 但原始 message 不说该换什么工具，等于把坑留给下一个人踩。
 * 这里只补出路，不改投递路径。
 */
export function explainDeliveryError(error, sessionId) {
  const message = String(error?.message ?? error ?? '');
  if (/subagent routing|owned by subagent/i.test(message)) {
    return `DELIVER_FAILED：${sessionId} 是子 Agent 会话，宿主不允许 prompt() 投递。改用 send_message({agent:"<名字>"})，名字用 list_agents 查（台账里的 childId 就是会话 id）。`;
  }
  return `DELIVER_FAILED：${message}`;
}

/**
 * 投一条消息给指定会话。
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 目标会话（必须是宿主里真实存在的 session id）
 * @param {string} text 正文
 * @param {{mode?:'steer'|'queue'|'inject', requestId?:string}} [opts]
 *        mode 默认 queue：目标是**另一个主管**，它可能正在干活，steer 会打断它；
 *        inject 只写进历史不唤醒（用于留个备注）。
 * @returns {Promise<{ok:boolean, mode:string, requestId?:string, error?:string}>}
 */
export async function promptSession(ctx, sessionId, text, opts = {}) {
  const sid = String(sessionId ?? '').trim();
  const body = String(text ?? '').trim();
  if (!sid) return { ok: false, mode: '', error: 'MISSING_SESSION：需要目标会话 id' };
  if (!body) return { ok: false, mode: '', error: 'MISSING_TEXT：正文为空' };
  const mode = opts.mode === 'steer' ? 'steer' : opts.mode === 'inject' ? 'inject' : 'queue';

  const controller = safeGet(ctx, 'sessionController');
  if (!controller?.resolveAgent) {
    return { ok: false, mode, error: 'NO_SERVICE：宿主没有 sessionController（或缺少 resolveAgent）' };
  }

  // 去重键：不给就按正文内容哈希，同一个主管被同一句话投两次是同一个 message id。
  const requestId = String(opts.requestId ?? `cs:${sid}:${hash(body)}`).trim();

  // 首选 sessionController.prompt()：GUI 走的就是这条，它自己解析 agent、查模型、
  // 去重、判 busy，失败时抛出真正的原因（裸 followup 失败是静默的）。
  if (typeof controller.prompt === 'function' && mode !== 'inject') {
    try {
      // 第二个参数是调用方的取消信号，宿主第一行就 signal.throwIfAborted()；
      // 不传就是 undefined.throwIfAborted 直接炸。我们自己不会中途取消，给个不中断的。
      await controller.prompt(
        {
          sessionId: sid,
          requestId,
          content: [{ type: 'text', text: body }],
          ...(mode === 'steer' ? { mode: 'steer' } : {}),
        },
        new AbortController().signal,
      );
      await flush(ctx);
      return { ok: true, mode, requestId };
    } catch (error) {
      return { ok: false, mode, requestId, error: explainDeliveryError(error, sid) };
    }
  }

  let agent;
  try {
    const result = await controller.resolveAgent(sid);
    if (result && 'error' in result) {
      return { ok: false, mode, error: `RESOLVE_FAILED：${result.error?.code ?? 'unknown'}` };
    }
    agent = result?.agent ?? null;
  } catch (error) {
    return { ok: false, mode, error: `RESOLVE_FAILED：${error?.message ?? error}` };
  }
  if (!agent) return { ok: false, mode, error: 'NO_SERVICE：宿主没有给出 agent（会话可能已释放）' };

  const method = mode === 'steer' ? 'steer' : mode === 'inject' ? 'inject' : 'followup';
  if (typeof agent[method] !== 'function') {
    return { ok: false, mode, error: `NO_SERVICE：agent 没有 ${method}()，这个版本投不了` };
  }
  // 去重键：同一句话投两次是同一个 message id（上面 prompt 分支已算过一次）。
  const message = deliverMessage(requestId, body);
  try {
    await agent[method](message);
  } catch (error) {
    return { ok: false, mode, requestId, error: explainDeliveryError(error, sid) };
  }
  // 落盘：宿主重启后这条消息还在（superagent 的 send 同样在投递后 flush）。
  await flush(ctx);
  return { ok: true, mode, requestId };
}

async function flush(ctx) {
  try {
    await safeGet(ctx, 'sessionPersistence')?.flush?.();
  } catch {
    /* flush 失败不影响投递结果 */
  }
}

/** 造一条冻结的 user 消息（形状对齐 DSH 的 `createUserMessage`，见 dsh-llm `:59`）。
 *  source 必须是 producer-owned：DSH v4 拒绝 `kind:'plugin'`，这里精确只带 `{kind:'concerto'}`。 */
function deliverMessage(requestId, text) {
  return deepFreeze({
    id: `concerto:${requestId}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'concerto' },
  });
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

/** 短哈希（只用于去重键，不需要抗碰撞）。 */
function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// ---------------------------------------------------------------------------
// 自检：node lib/concerto-sessions.js
// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('concerto-sessions.js')) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-sessions demo FAIL: ${msg}`); };

  const calls = [];
  const mkAgent = (sid) => ({
    id: sid,
    followup: async (m) => { calls.push({ sid, via: 'followup', m }); },
    steer: async (m) => { calls.push({ sid, via: 'steer', m }); },
    inject: async (m) => { calls.push({ sid, via: 'inject', m }); },
  });
  const ctx = {
    get: (name) => (name === 'sessionController' ? {
      resolveAgent: async (sid) => (sid === 'S1' ? { agent: mkAgent(sid) } : { error: { code: 'session/not-found' } }),
    } : null),
  };

  const miss = await promptSession(ctx, '', 'x');
  assert(!miss.ok && miss.error.startsWith('MISSING_SESSION'), '空 session 拒');
  const noText = await promptSession(ctx, 'S1', '  ');
  assert(!noText.ok && noText.error.startsWith('MISSING_TEXT'), '空正文拒');
  const noSvc = await promptSession({ get: () => null }, 'S1', 'hi');
  assert(!noSvc.ok && noSvc.error.startsWith('NO_SERVICE'), '无服务拒');
  const ghost = await promptSession(ctx, 'S2', 'hi');
  assert(!ghost.ok && ghost.error.startsWith('RESOLVE_FAILED'), '会话不存在报 RESOLVE_FAILED');

  const ok = await promptSession(ctx, 'S1', 'hello');
  assert(ok.ok && ok.mode === 'queue', '默认 queue');
  assert(calls.length === 1 && calls[0].sid === 'S1' && calls[0].via === 'followup', 'queue 走 followup');
  assert(ok.requestId.startsWith('cs:S1:'), '带去重键');
  const msg = calls[0].m;
  assert(msg.role === 'user' && msg.content[0].type === 'text' && msg.content[0].text === 'hello', '消息形状是 user/text');
  assert(msg.id === `concerto:${ok.requestId}`, 'message id 由去重键派生');
  assert(Object.isFrozen(msg) && Object.isFrozen(msg.content) && Object.isFrozen(msg.content[0]), '消息深度冻结');
  assert(msg.source.kind === 'concerto', 'source.kind 是 producer-owned concerto');
  assert(Object.keys(msg.source).length === 1 && Object.keys(msg.source)[0] === 'kind', 'source 键集合精确为 [kind]（不带 plugin/sessionId）');

  const again = await promptSession(ctx, 'S1', 'hello');
  assert(again.requestId === ok.requestId, '同一句话去重键稳定');
  assert(calls.at(-1).m.id === calls[0].m.id, '同一句话 message id 相同');

  const steered = await promptSession(ctx, 'S1', 'urgent', { mode: 'steer', requestId: 'r-1' });
  assert(steered.ok && steered.mode === 'steer' && calls.at(-1).via === 'steer', 'steer 走 steer');
  assert(calls.at(-1).m.content[0].text === 'urgent', 'steer 带正文');
  const injected = await promptSession(ctx, 'S1', 'note', { mode: 'inject' });
  assert(injected.ok && calls.at(-1).via === 'inject', 'inject 走 inject');

  const boomCtx = { get: () => ({ resolveAgent: async () => ({ agent: { followup: async () => { throw new Error('nope'); } } }) }) };
  const boom = await promptSession(boomCtx, 'S1', 'x');
  assert(!boom.ok && boom.error.startsWith('DELIVER_FAILED'), '投递异常转成错误码');
  // 子 Agent 路由拒绝时，错误里必须带出路（否则下次还会用 messenger 投子会话）。
  const subCtx = { get: () => ({ resolveAgent: async () => ({ agent: {} }), prompt: async () => { throw new Error('session "cs-1" is owned by subagent routing'); } }) };
  const sub = await promptSession(subCtx, 'cs-1', 'x');
  assert(!sub.ok && sub.error.includes('子 Agent 会话') && sub.error.includes('send_message'), '子 Agent 拒绝时给 send_message 出路');
  const noFollow = { get: () => ({ resolveAgent: async () => ({ agent: { id: 'S1' } }) }) };
  const cap = await promptSession(noFollow, 'S1', 'x');
  assert(!cap.ok && cap.error.startsWith('NO_SERVICE'), 'agent 没 followup 报 NO_SERVICE');

  // ---- 有 controller.prompt 时优先走它（GUI 就是这条路）----
  const promptCalls = [];
  const withPrompt = {
    get: (name) => (name === 'sessionController' ? {
      resolveAgent: async () => ({ agent: {} }),
      prompt: async (req, signal) => { promptCalls.push({ ...req, __signal: signal }); },
    } : null),
  };
  const viaPrompt = await promptSession(withPrompt, 'P1', 'hello prompt');
  assert(viaPrompt.ok && promptCalls.length === 1, '有 prompt 时走 prompt');
  assert(promptCalls[0].sessionId === 'P1' && promptCalls[0].content[0].text === 'hello prompt', 'prompt 带 sessionId/正文');
  assert(promptCalls[0].mode === undefined, 'queue 不传 mode');
  // 宿主第一行就 signal.throwIfAborted()，第二个参数必须是 AbortSignal
  assert(promptCalls[0].__signal?.aborted === false && typeof promptCalls[0].__signal?.throwIfAborted === 'function', 'prompt 带取消信号');
  await promptSession(withPrompt, 'P1', 'urgent', { mode: 'steer' });
  assert(promptCalls.at(-1).mode === 'steer', 'steer 传 mode');
  const promptBoom = {
    get: () => ({ resolveAgent: async () => ({ agent: {} }), prompt: async () => { throw new Error('busy'); } }),
  };
  const pb = await promptSession(promptBoom, 'P1', 'x');
  assert(!pb.ok && pb.error.includes('busy'), 'prompt 抛错带原因');

  // ---- ensureSession：不存在就建，存在就不建，缺服务就报错 ----
  const trace = [];
  const mkCtx = (exists) => {
    let nowExists = exists;
    return {
      trace,
      get: (name) => {
        if (name === 'sessionController') {
          return {
            resolveAgent: async (sid) => {
              trace.push(['resolve', sid, nowExists]);
              return nowExists ? { agent: { id: sid } } : { error: { code: 'session/not-found' } };
            },
            create: async (payload) => { trace.push(['create', payload]); nowExists = true; },
            rename: async (payload) => { trace.push(['rename', payload]); },
          };
        }
        if (name === 'workspaceRegistry') {
          return { create: async (cwd) => { trace.push(['workspace', cwd]); return { id: 'ws-1' }; } };
        }
        return null;
      },
    };
  };

  const made = mkCtx(false);
  const r1 = await ensureSession(made, { sessionId: 'D1', cwd: 'C:/proj/a', title: '项目 A' });
  assert(r1.ok && r1.created === true, '不存在时建出来');
  const createCall = trace.find((t) => t[0] === 'create');
  assert(createCall && createCall[1].sessionId === 'D1' && createCall[1].workspaceId === 'ws-1', 'create 带上 sessionId/workspaceId');
  assert(trace.some((t) => t[0] === 'rename' && t[1].title === '项目 A'), '给标题');

  const existing = mkCtx(true);
  const r2 = await ensureSession(existing, { sessionId: 'D1', cwd: 'C:/proj/a' });
  assert(r2.ok && r2.created === false, '已存在时不重复建');
  assert(!trace.some((t) => t[0] === 'create' && t !== createCall), '只建过一次');

  const noCtl = await ensureSession({ get: () => null }, { sessionId: 'D1', cwd: 'C:/proj/a' });
  assert(!noCtl.ok && noCtl.error.startsWith('NO_SERVICE'), '无 sessionController 报 NO_SERVICE');
  const missingCwd = await ensureSession(mkCtx(true), { sessionId: 'D1' });
  assert(!missingCwd.ok && missingCwd.error.startsWith('MISSING_CWD'), '缺 cwd 拒');

  assert(sessionIdForProject('C:/proj/a') === sessionIdForProject('c:/PROJ/a'), '项目 id 大小写无关且稳定');
  assert(sessionIdForProject('C:/proj/a') !== sessionIdForProject('C:/proj/b'), '不同项目不同 id');

  console.log('concerto-sessions: demo OK');
}
