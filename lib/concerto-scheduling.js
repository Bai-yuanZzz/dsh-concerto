// lib/concerto-scheduling.js — 调度适配器的结果归一（#269 / #272）。
//
// 为什么要这一层：lib/concerto-scheduler.js 用「抛异常」说能力不支持（agent 不会 bind、
// bot 不会 spawn），用返回值说别的。消费侧只要写一句 `catch { rows = [] }`，服务炸了
// 就跟「没有 assignment」同形 —— 一次静默漏活，事后谁都看不出区别。
//
// 本层只换形状、不改选档与 capability 逻辑：每个方法都返回
//   { ok:true, value } | { ok:false, code, reason }
//   - SPAWN_UNSUPPORTED / BIND_UNSUPPORTED / STOP_UNSUPPORTED：适配器抛错（能力不支持），原 message 进 reason
//   - DISCOVER_FAILED：discover 期抛错（服务炸了，不是没活）
//   - BIND_FAILED：bind 回了个没说清原因的 ok:false，兜底别让调用方读 undefined
// bind 收到带码的结构化拒绝（CHILD_CONFLICT / ISSUE_CLOSED …）时原样透传那个码：
// 那是「这一单真绑不上」，不是「这一档没有 bind 能力」；改写成 UNSUPPORTED 会让人查错方向。
//
// capabilities() / available() 也归一：探测本身抛错（适配器半初始化）与「这档没有这个能力」
// 是两种原因，不分开就只能把回执写成「没有服务（或没初始化）」——那正是这两单要消灭的合并句。
// available() 以前直调适配器（#272）：bot 档的 available 要读 ctx.get('botharness')，宿主服务
// 抛错时它跟着抛，落进 lib/index.js 启动期的 catch 被记成「调度适配器初始化失败」——探测故障
// 冒充构造故障。现在它也走归一，码是 AVAILABLE_FAILED（缺方法另给 AVAILABLE_UNSUPPORTED）。
//
// 没有 UNKNOWN_KIND 这个码（#272 明写不设）：createScheduler 在构造期就为未知 kind 抛错，
// 包装层根本收不到未知档；读得到 kind 只有 agent / botharness，拿不到（没适配器、或裸对象没给
// kind）时是 null，展示层回落成「未知」——那是展示回落，不是失败码。

const text = (value) => String(value?.message ?? value ?? '');

// 包装标记走全局符号表：同进程里就算被 import 出两份模块，认的还是同一个标记。
const WRAPPED = Symbol.for('concerto.scheduling');

function createScheduling({ scheduler } = {}) {
	// 适配器可能整个没建起来（index.js 那段 try/catch）：缺哪个方法就按「不支持」如实报，不抛。
	// missingCode 与 code 分开：没有方法 = 这一档没这个能力，有方法但抛错 = 探测/调用故障。
	const invoke = (name, code, args, missingCode = code) => {
		const fn = scheduler?.[name];
		if (typeof fn !== 'function') return { ok: false, code: missingCode, reason: `scheduler has no ${name}()` };
		try {
			return { ok: true, value: fn.apply(scheduler, args) };
		} catch (error) {
			return { ok: false, code, reason: text(error) };
		}
	};
	// await 必须在 try 里：适配器可以是 async（botharness 的 discover/spawn/stop 都是），
	// 被拒的 Promise 在 invoke 的 try 之外展开就没人接，直接冒给调用方——而消费侧
	// （lib/tools-concerto-bind.js 的 discover）没有 try/catch，一句被拒就让整个 code_op 抛异常。
	// 所以这里自己兜一层：invoke 管同步抛错，await 的拒绝在下面接住，形状一样是 {ok:false,code}。
	const call = async (name, code, args) => {
		const result = invoke(name, code, args);
		if (!result.ok) return result;
		try {
			return { ok: true, value: await result.value };
		} catch (error) {
			return { ok: false, code, reason: text(error) };
		}
	};

	return {
		[WRAPPED]: true,
		get kind() {
			return scheduler?.kind ?? null;
		},
		// 同步：这是个查询，别为了统一形状把消费侧读的值变成 Promise。
		available: (...args) => invoke('available', 'AVAILABLE_FAILED', args, 'AVAILABLE_UNSUPPORTED'),
		capabilities: (...args) => {
			const result = invoke('capabilities', 'CAPABILITIES_FAILED', args, 'CAPABILITIES_UNSUPPORTED');
			return result.ok ? { ok: true, value: result.value ?? null } : result;
		},

		spawn: (...args) => call('spawn', 'SPAWN_UNSUPPORTED', args),

		// 成功时 value 恒为数组：适配器给了 undefined / 非数组都按空数组（那是真没有作业）。
		// 抛错走不到这里 —— 它已经在 call 里变成 DISCOVER_FAILED。
		discover: async (...args) => {
			const result = await call('discover', 'DISCOVER_FAILED', args);
			if (!result.ok) return result;
			return { ok: true, value: Array.isArray(result.value) ? result.value : [] };
		},

		bind: async (...args) => {
			const result = await call('bind', 'BIND_UNSUPPORTED', args);
			if (!result.ok) return result;
			const value = result.value;
			if (value && value.ok === false)
				return { ok: false, code: value.code ?? 'BIND_FAILED', reason: text(value.reason) };
			return { ok: true, value: value ?? { ok: true } };
		},

		// 注意这里的 { ok:false, reason } 是既有返回值、不是异常：两个适配器都用它说「停不了」。
		stop: async (...args) => {
			const result = await call('stop', 'STOP_UNSUPPORTED', args);
			if (!result.ok) return result;
			const value = result.value;
			if (value && value.ok === false)
				return { ok: false, code: 'STOP_UNSUPPORTED', reason: text(value.reason) };
			return { ok: true, value: value ?? { ok: true } };
		},
	};
}

// 消费侧（createTools 的 getScheduler）的公开形状没规定必须是包装实例（#272）：
// 裸适配器也收，在这里一次归位，「必须给包装」不再是隐含契约。按标记认，不重复包。
function asScheduling(value) {
	if (!value) return null;
	return value[WRAPPED] === true ? value : createScheduling({ scheduler: value });
}

// 启动日志一句话：把两个探测的 {ok,code} 讲成人话。探测故障写它的码，
// 别让调用方再自己猜 —— 猜出来的结论就是「初始化失败」。
function describeStartup(scheduling) {
	const available = scheduling.available();
	const caps = scheduling.capabilities();
	const bind = caps.ok ? caps.value?.bind === true : caps.code;
	return `concerto: scheduler=${scheduling.kind ?? '未知'} available=${available.ok ? available.value : available.code} bind=${bind}`;
}

export { createScheduling, asScheduling, describeStartup };

if (process.argv[1] && process.argv[1].endsWith('concerto-scheduling.js')) {
	const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-scheduling demo FAIL: ${msg}`); };
	const fake = (over) => ({
		kind: 'botharness',
		available: () => true,
		capabilities: () => ({ spawn: false, discover: true, bind: true, stop: false }),
		discover: () => [],
		bind: async () => ({ ok: true }),
		stop: () => ({ ok: false, reason: 'no stopAssignment' }),
		...over,
	});

	// ① 适配器抛错 = 能力不支持，不抛到调用方
	const unsupported = createScheduling({ scheduler: fake({ spawn() { throw new Error('cannot spawn'); } }) });
	const spawned = await unsupported.spawn();
	assert(spawned.ok === false && spawned.code === 'SPAWN_UNSUPPORTED', 'spawn 抛错 → SPAWN_UNSUPPORTED');
	assert(/cannot spawn/.test(spawned.reason), '原 message 进 reason');
	assert(unsupported.kind === 'botharness' && unsupported.available().ok && unsupported.available().value === true, 'kind/available 透传');
	assert(unsupported.capabilities().ok && unsupported.capabilities().value.discover === true, 'capabilities 归一后仍带原值');
	const capsThrew = createScheduling({ scheduler: fake({ capabilities() { throw new Error('ctx.get 炸了'); } }) });
	const capsFailed = capsThrew.capabilities();
	assert(capsFailed.ok === false && capsFailed.code === 'CAPABILITIES_FAILED', 'capabilities 抛错 → CAPABILITIES_FAILED');
	assert(/ctx.get 炸了/.test(capsFailed.reason), 'caps 的 reason 是原 message');

	// ①b available() 也归一（#272）：探测抛错不许冒到调用方，缺方法另给码
	const availThrew = createScheduling({ scheduler: fake({ available() { throw new Error('ctx.get 炸了'); } }) });
	const availFailed = availThrew.available();
	assert(availFailed.ok === false && availFailed.code === 'AVAILABLE_FAILED', 'available 抛错 → AVAILABLE_FAILED');
	assert(availFailed.reason === 'ctx.get 炸了', 'available 的 reason 是原 message');
	const noAvail = createScheduling({ scheduler: { discover: () => [] } }).available();
	assert(noAvail.ok === false && noAvail.code === 'AVAILABLE_UNSUPPORTED', '没有 available() → AVAILABLE_UNSUPPORTED');
	assert(/available=AVAILABLE_FAILED/.test(describeStartup(availThrew)), '启动日志写探测码');
	assert(!/初始化失败/.test(describeStartup(availThrew)), '探测故障不写成「初始化失败」');

	// ② 服务炸了 ≠ 没有作业
	const broken = createScheduling({ scheduler: fake({ discover() { throw new Error('botharness 503'); } }) });
	const failed = await broken.discover('b1');
	assert(failed.ok === false && failed.code === 'DISCOVER_FAILED', 'discover 抛错 → DISCOVER_FAILED');
	assert(failed.reason === 'botharness 503', 'discover 的 reason 是原 message');

	// ②b 异步适配器被拒也归一（#272）：await 在 try 里，拒绝不许冒给调用方
	const rejected = await createScheduling({ scheduler: fake({ discover: async () => { throw new Error('adaptor rejected'); } }) }).discover('b1');
	assert(rejected.ok === false && rejected.code === 'DISCOVER_FAILED' && rejected.reason === 'adaptor rejected', 'async discover 被拒 → DISCOVER_FAILED');

	// ③ 成功恒为数组；非数组按空（那才是真没有）
	assert(JSON.stringify((await createScheduling({ scheduler: fake({ discover: () => null }) }).discover('b1')).value) === '[]', '非数组 → []');
	const rows = await createScheduling({ scheduler: fake({ discover: () => [{ issueId: 7 }] }) }).discover('b1');
	assert(rows.ok && rows.value[0].issueId === 7, '数组原样透传');

	// ④ stop 的 { ok:false, reason } 归一成 STOP_UNSUPPORTED
	const stopped = await unsupported.stop('s1');
	assert(stopped.ok === false && stopped.code === 'STOP_UNSUPPORTED' && stopped.reason === 'no stopAssignment', 'stop ok:false → STOP_UNSUPPORTED');

	// ⑤ bind：能力不支持 vs 业务拒绝要分得开
	const noBind = await createScheduling({ scheduler: fake({ bind() { throw new Error('no bindExisting'); } }) }).bind({ id: 1 }, 's');
	assert(noBind.code === 'BIND_UNSUPPORTED', 'bind 抛错 → BIND_UNSUPPORTED');
	const conflict = await createScheduling({ scheduler: fake({ bind: async () => ({ ok: false, code: 'CHILD_CONFLICT', reason: '已绑' }) }) }).bind({ id: 1 }, 's');
	assert(conflict.code === 'CHILD_CONFLICT' && conflict.reason === '已绑', '业务拒绝原样透传');
	const bound = await createScheduling({ scheduler: fake({ bind: async () => ({ ok: true, reused: true }) }) }).bind({ id: 1 }, 's');
	assert(bound.ok && bound.value.reused === true, 'bind 成功 → value 带原返回');

	// ⑥ 没有适配器：如实报不支持，不抛
	const none = createScheduling({});
	assert(none.kind === null, '没有适配器 kind 为 null');
	const noSpawn = await none.spawn();
	assert(noSpawn.ok === false && noSpawn.code === 'SPAWN_UNSUPPORTED', '没有适配器 → 照常结构化失败');
	const noCaps = none.capabilities();
	assert(noCaps.ok === false && noCaps.code === 'CAPABILITIES_UNSUPPORTED', '没有适配器 → 能力探测如实报不支持，不抛');

	// ⑦ 消费侧形状（#272）：包装认标记、裸对象就地归位；kind 读不到就是 null（没有 UNKNOWN_KIND）
	const wrappedOnce = createScheduling({ scheduler: fake() });
	assert(asScheduling(wrappedOnce) === wrappedOnce, '已是包装 → 原样返回，不重复包');
	assert(asScheduling(null) === null, '没有适配器 → null');
	const bare = asScheduling({ discover: () => [] });
	assert(bare && bare.available().code === 'AVAILABLE_UNSUPPORTED', '裸对象 → 包一层，缺方法按码报');
	assert(bare.kind === null && /scheduler=未知/.test(describeStartup(bare)), 'kind 读不到回落到「未知」，不是失败码');

	console.log('concerto-scheduling: demo OK');
}
