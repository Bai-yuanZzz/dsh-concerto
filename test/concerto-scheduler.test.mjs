import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createScheduler } from "../lib/concerto-scheduler.js";

const fakeCtx = (core) => ({ get: (name) => (name === "botharness" ? core : undefined) });

test("discover 只按 [issue:N] 提取，._bound. 标题不再被误杀", () => {
	const core = {
		listAssignments: () => [
			{ sessionId: "s1", title: "[issue:60] 一单 ._bound." },
			{ sessionId: "s2", title: "[issue:61] 归档", archivedAt: "2026-12-04T00:00:00Z" },
			{ sessionId: "s3", title: "闲聊里提到 [issue:62]" },
			{ sessionId: "s4", title: "[issue:] 缺号" },
		],
	};
	const bot = createScheduler({ kind: "botharness", ctx: fakeCtx(core), dispatch: {} });
	const found = bot.discover("b1");
	assert.deepEqual(found, [{ sessionId: "s1", issueId: 60, title: "[issue:60] 一单 ._bound." }]);
});

test("capabilities 按现场探：补上 bindExisting / runtime.stopAssignment 后同一 scheduler 变 true", () => {
	const core = { listAssignments: () => [], runtime: {} };
	const dispatch = {};
	const bot = createScheduler({ kind: "botharness", ctx: fakeCtx(core), dispatch });

	assert.equal(bot.capabilities().bind, false);
	assert.equal(bot.capabilities().stop, false);

	dispatch.bindExisting = () => ({ ok: true });
	core.runtime.stopAssignment = () => ({ ok: true });

	assert.equal(bot.capabilities().bind, true);
	assert.equal(bot.capabilities().stop, true);
});

test("kind 惰性：botharness 后到，无需重建 scheduler 即从 agent 切到 botharness", () => {
	let core;
	const scheduler = createScheduler({ ctx: { get: () => core }, dispatch: () => "spawned" });

	assert.equal(scheduler.kind, "agent");
	assert.deepEqual(scheduler.capabilities(), { spawn: true, discover: false, bind: false, stop: false });

	core = { listAssignments: () => [] };

	assert.equal(scheduler.kind, "botharness");
	assert.equal(scheduler.capabilities().discover, true);
	assert.equal(scheduler.available(), true);
});

// #195：bot 绑定是「判据更弱的例外」——直连 bindExisting，不判活、不留 rebind。
// 钉两件事：① 撞上活写者时 CHILD_CONFLICT 原样透传（不吞成 false、不包成异常）；
// ② scheduler 模块里不许出现 claimWriter —— 哪天有人把它接进来，这条会红，逼他改口径与文档。
test("bind 直连 bindExisting：CHILD_CONFLICT 透传、不带 rebind（#195 bot 例外）", async () => {
	let seen;
	const dispatch = {
		bindExisting: async (args) => {
			seen = args;
			return { ok: false, code: "CHILD_CONFLICT", reason: "issue #195 已绑定会话 s-live" };
		},
	};
	const bot = createScheduler({ kind: "botharness", ctx: fakeCtx({ listAssignments: () => [] }), dispatch });
	const result = await bot.bind({ id: 195, repoDir: "/repo" }, "s-new");

	assert.deepEqual(result, { ok: false, code: "CHILD_CONFLICT", reason: "issue #195 已绑定会话 s-live" });
	assert.equal(seen.issueId, 195);
	assert.equal(seen.sessionId, "s-new");
	// 例外口径的证据：不递 rebind（不判活就没有换绑留痕），也不抬 force（那是 claimWriter 的入参）。
	assert.equal(seen.rebind, undefined);
	assert.equal(seen.force, undefined);

	const source = await readFile(new URL("../lib/concerto-scheduler.js", import.meta.url), "utf8");
	assert.equal(/claimWriter/.test(source), false, "bot 绑定若改走 claimWriter，必须同时改 docs/collaboration.md §7 与这条用例");
});
