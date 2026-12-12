// lib/studio-scheduling.js — 调度适配器的结果归一（#269）。
//
// 为什么要这一层：lib/studio-scheduler.js 用「抛异常」说能力不支持（agent 不会 bind、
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
// capabilities() 也归一：探测本身抛错（适配器半初始化）与「这档没有这个能力」是两种原因，
// 不分开就只能把回执写成「没有服务（或没初始化）」——那正是本单要消灭的合并句。
// available() / kind 原样透传（它们不抛、也不是失败路径的判据）。

const text = (value) => String(value?.message ?? value ?? '');

function createScheduling({ scheduler } = {}) {
	// 适配器可能整个没建起来（index.js 那段 try/catch）：缺哪个方法就按「不支持」如实报，不抛。
	const call = async (name, code, args) => {
		const fn = scheduler?.[name];
		if (typeof fn !== 'function') return { ok: false, code, reason: `scheduler has no ${name}()` };
		try {
			return { ok: true, value: await fn.apply(scheduler, args) };
		} catch (error) {
			return { ok: false, code, reason: text(error) };
		}
	};

	return {
		get kind() {
			return scheduler?.kind ?? null;
		},
		available: () => (typeof scheduler?.available === 'function' ? scheduler.available() : false),
		capabilities: () => {
			if (typeof scheduler?.capabilities !== 'function')
				return { ok: false, code: 'CAPABILITIES_UNSUPPORTED', reason: 'scheduler has no capabilities()' };
			try {
				return { ok: true, value: scheduler.capabilities() ?? null };
			} catch (error) {
				return { ok: false, code: 'CAPABILITIES_FAILED', reason: text(error) };
			}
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

export { createScheduling };

if (process.argv[1] && process.argv[1].endsWith('studio-scheduling.js')) {
	const assert = (cond, msg) => { if (!cond) throw new Error(`studio-scheduling demo FAIL: ${msg}`); };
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
	assert(unsupported.kind === 'botharness' && unsupported.available(), 'kind/available 透传');
	assert(unsupported.capabilities().ok && unsupported.capabilities().value.discover === true, 'capabilities 归一后仍带原值');
	const capsThrew = createScheduling({ scheduler: fake({ capabilities() { throw new Error('ctx.get 炸了'); } }) });
	const capsFailed = capsThrew.capabilities();
	assert(capsFailed.ok === false && capsFailed.code === 'CAPABILITIES_FAILED', 'capabilities 抛错 → CAPABILITIES_FAILED');
	assert(/ctx.get 炸了/.test(capsFailed.reason), 'caps 的 reason 是原 message');

	// ② 服务炸了 ≠ 没有作业
	const broken = createScheduling({ scheduler: fake({ discover() { throw new Error('botharness 503'); } }) });
	const failed = await broken.discover('b1');
	assert(failed.ok === false && failed.code === 'DISCOVER_FAILED', 'discover 抛错 → DISCOVER_FAILED');
	assert(failed.reason === 'botharness 503', 'discover 的 reason 是原 message');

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

	console.log('studio-scheduling: demo OK');
}
