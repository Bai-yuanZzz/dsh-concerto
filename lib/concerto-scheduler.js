// 调度适配器：把「有活要干」翻译成两种执行世界各自的语言。
//
// 天花板（写在这里是为了别处不再重复踩）：
// - 无人值守的自主派单只在 agent 模式成立——DSH 子会话可以直接被 spawn 出来。
// - Bot 模式（@botharness assignment）必须有人类消息叫醒 orchestrator，
//   orchestrator 的 run 才能用 create_assignment 建出 assignment（core 对
//   非 orchestrator run 直接抛错）。本适配器不伪造唤醒，只负责 assignment
//   已经出现之后把它绑到 issue 上（建副本、set childId、mark）。
//
// 契约：createScheduler({ kind?, ctx, dispatch }) -> {
//   kind（getter，每次读都现求值）, available(), capabilities() -> {spawn, discover, bind, stop},
//   spawn, discover, bind, stop
// }
// kind 省略时按现场探测：ctx.get('botharness') 命中 listAssignments 才算 botharness，
// 否则 agent；探测抛错也退 agent。传入字符串则固定该档。

function agentAdapter({ ctx, dispatch }) {
	return {
		available: () => typeof dispatch === "function",
		capabilities() {
			return { spawn: typeof dispatch === "function", discover: false, bind: false, stop: false };
		},
		// spawn 直接委托注入的 dispatch —— 派单流水线（git 闸、副本、台账）
		// 只有一套，适配器不做第二份实现。
		spawn: (task) => dispatch(task),
		discover: () => [],
		bind() {
			throw new Error("agent scheduler cannot bind an existing session; it spawns its own");
		},
		stop: () => ({ ok: false, reason: "agent scheduler has no stop" })
	};
}

function botAdapter({ ctx, dispatch }) {
	const core = () => ctx?.get?.("botharness");
	return {
		available: () => typeof core()?.listAssignments === "function",
		capabilities() {
			return {
				spawn: false,
				discover: typeof core()?.listAssignments === "function",
				bind: typeof dispatch?.bindExisting === "function",
				stop: typeof core()?.runtime?.stopAssignment === "function"
			};
		},
		spawn: () => {
			// BH assignment 只能由 orchestrator 的 run 经 create_assignment 创建，
			// 外部 spawn 造不出来。要做无人值守派单，用 agent 模式。
			throw new Error(
				"botharness scheduler cannot spawn: assignments are only created by the orchestrator run via create_assignment; use the agent scheduler for unattended dispatch"
			);
		},
		discover(botSlug) {
			const rows = core()?.listAssignments?.(botSlug);
			if (!Array.isArray(rows)) return [];
			// 去重与幂等由调用方（bindExisting）负责，这里只做发现。
			return rows.flatMap((row) => {
				if (row?.archivedAt !== undefined) return [];
				// 只认标题开头的显式标记；正文里顺带提到 #N 的闲聊不算派单。
				// 接受：issue #N / issue:N / [issue:N] / [#N] / #N（orchestrator 侧约定见 docs/scheduler.md）。
				const matched = String(row?.title ?? "").match(
					/^\s*(?:\[issue:(\d+)\]|\[#(\d+)\]|issue\s*(?:#|:)\s*(\d+)|#(\d+))/i
				);
				if (!matched) return [];
				const issueId = Number(matched[1] ?? matched[2] ?? matched[3] ?? matched[4]);
				return [{ sessionId: row.sessionId, issueId, title: row.title }];
			});
		},
		bind(issue, sessionId) {
			// 绑定 = 复用 dispatch 既有的 set childId / mark 语义，不另造一套。**此处不判活、不留 rebind**（#195）：
			// assignment 的 sessionId 是 BotHarness 起的根会话（会话日志头 delegationDepth:0，无父会话），
			// classify() 要的 DSH 死证是「在它自己的父会话目录里列得到」—— 拿不出父会话就永远 UNKNOWN，
			// 所以这条路径保留直连，撞上活写者由 bindExisting 的 CHILD_CONFLICT 拦（回执原样透传，不吞）。
			if (typeof dispatch?.bindExisting !== "function")
				throw new Error("dispatch did not provide bindExisting; wire it in tools.js before using botharness bind");
			// repoDir 由消费方（bindAssignments）带进来：调度适配器不知道多仓布局。
			return dispatch.bindExisting({
				repoDir: issue?.repoDir,
				issueId: issue?.id ?? issue?.issueId ?? issue,
				sessionId: sessionId ?? issue?.sessionId,
				label: issue?.label,
				parentId: issue?.parentId,
				force: issue?.force,
			});
		},
		stop(sessionId) {
			const runtime = core()?.runtime;
			// ponytail: core 未承诺 runtime.stopAssignment 的公开契约，存在才用，
			// 拿不到就如实返回失败，不编造停止成功。
			if (typeof runtime?.stopAssignment !== "function")
				return { ok: false, reason: "botharness core does not expose runtime.stopAssignment" };
			return runtime.stopAssignment(sessionId);
		}
	};
}

function createScheduler({ kind, ctx, dispatch }) {
	if (typeof kind === "string" && kind !== "agent" && kind !== "botharness")
		throw new Error(`Unknown scheduler kind: ${String(kind)}`);

	const resolveKind = () => {
		if (typeof kind === "function") {
			try {
				return kind() === "botharness" ? "botharness" : "agent";
			} catch {
				return "agent";
			}
		}
		if (kind === "agent" || kind === "botharness") return kind;
		try {
			return typeof ctx?.get?.("botharness")?.listAssignments === "function" ? "botharness" : "agent";
		} catch {
			return "agent";
		}
	};

	const agent = agentAdapter({ ctx, dispatch });
	const bot = botAdapter({ ctx, dispatch });
	const pick = () => (resolveKind() === "botharness" ? bot : agent);

	// 每次调用都重新选档：宿主服务可能在插件装载之后才 provide，不能一次锁死。
	return {
		get kind() {
			return resolveKind();
		},
		available: () => pick().available(),
		capabilities: () => pick().capabilities(),
		spawn: (...args) => pick().spawn(...args),
		discover: (...args) => pick().discover(...args),
		bind: (...args) => pick().bind(...args),
		stop: (...args) => pick().stop(...args)
	};
}

export { createScheduler };

if (process.argv[1] && process.argv[1].endsWith('concerto-scheduler.js')) {
	const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-scheduler demo FAIL: ${msg}`); };
	const fakeCtx = (core) => ({ get: (name) => (name === 'botharness' ? core : undefined) });

	// agent 模式：spawn 委托注入的 dispatch
	let spawned;
	const agent = createScheduler({ kind: 'agent', ctx: fakeCtx(undefined), dispatch: (task) => (spawned = task) });
	assert(agent.kind === 'agent' && agent.available(), 'agent available');
	assert(agent.capabilities().spawn === true && !agent.capabilities().discover, 'agent caps');
	agent.spawn({ issue: '61' });
	assert(spawned?.issue === '61', 'agent spawn 委托 dispatch');

	// botharness 模式：服务不在 → available=false
	const none = createScheduler({ kind: 'botharness', ctx: fakeCtx(undefined), dispatch: {} });
	assert(none.available() === false, '无 botharness 服务 → 不可用');

	// botharness 模式：discover 认五种标题前缀；正文提到不算；bind 转发给 bindExisting
	const core = {
		listAssignments: (slug) => (slug === 'b1' ? [
			{ sessionId: 's1', title: '[issue:60] 一单 ._bound.' },
			{ sessionId: 's2', title: '[issue:60] 归档', archivedAt: 'x' },
			{ sessionId: 's3', title: '闲聊' },
			{ sessionId: 's4', title: '#12 井号' },
			{ sessionId: 's5', title: '[#13] 方括号井号' },
			{ sessionId: 's6', title: 'issue #14 空格井号' },
			{ sessionId: 's7', title: 'issue:15 冒号' },
			{ sessionId: 's8', title: '闲聊里提到 #16 但不在开头' },
		] : []),
		runtime: {},
	};
	const bot = createScheduler({ kind: 'botharness', ctx: fakeCtx(core), dispatch: {} });
	assert(bot.kind === 'botharness' && bot.available(), 'bot available');
	assert(bot.capabilities().spawn === false && bot.capabilities().discover === true, 'bot caps');
	const found = bot.discover('b1');
	assert(JSON.stringify(found.map((r) => r.issueId)) === '[60,12,13,14,15]', 'discover 五种标题前缀');
	assert(found[0].sessionId === 's1', 'discover 带 sessionId');
	assert(bot.discover('ghost').length === 0, '未知 bot → 空');
	let bindErr;
	try { bot.bind({ id: '60' }, 's1'); } catch (e) { bindErr = e; }
	assert(bindErr && /bindExisting/.test(bindErr.message), 'bind 缺 bindExisting → 明确抛错');
	let bound;
	const wired = createScheduler({ kind: 'botharness', ctx: fakeCtx(core), dispatch: { bindExisting: (args) => (bound = args) } });
	wired.bind({ id: '60', repoDir: '/repo' }, 's1');
	assert(bound?.issueId === '60' && bound?.sessionId === 's1' && bound?.repoDir === '/repo', 'bind 转成 bindExisting 的对象形状');
	assert(bot.stop('s1').ok === false, 'stop 无公开契约 → 如实失败');
	let spawnErr;
	try { bot.spawn(); } catch (e) { spawnErr = e; }
	assert(spawnErr && /create_assignment/.test(spawnErr.message), 'bot spawn → 指路 create_assignment');

	let unknownErr;
	try { createScheduler({ kind: 'nope' }); } catch (e) { unknownErr = e; }
	assert(unknownErr && /Unknown scheduler kind/.test(unknownErr.message), '未知 kind → 抛错');

	// kind 惰性：同一个 scheduler，ctx.get 开始返回 botharness 后自动换档
	let live;
	const lazy = createScheduler({ ctx: { get: () => live }, dispatch: {} });
	assert(lazy.kind === 'agent', 'lazy 初始 agent');
	live = { listAssignments: () => [] };
	assert(lazy.kind === 'botharness' && lazy.capabilities().discover === true, 'provide 后自动 bot');

	console.log('concerto-scheduler: demo OK');
}
