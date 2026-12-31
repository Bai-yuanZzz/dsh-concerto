/**
 * #484 接线夹具：真跑 lib/index.js 的 apply（桩 ctx + 假定时器），把「seat poller 起没起、
 * 按什么档位排的下一轮、工单有没有被消费」变成可断言的事实 —— 不用源码正则去猜接线。
 * 用法：node test/fixtures/seat-poll-apply.mjs <on|off|drive>
 *   env SEAT_POLL_APPLY_WS = 授权工作区（有 .Concerto/hub 的那棵）；drive 时用它等工单结算。
 * 输出：{ timeouts: [ms...], tools: <注册工具数>, seatDelays: [500|3000...], status? }
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [mode] = process.argv.slice(2);
const ws = process.env.SEAT_POLL_APPLY_WS ?? '';
const realSetTimeout = globalThis.setTimeout;

const timeouts = [];
globalThis.setTimeout = (fn, ms) => { timeouts.push({ fn, ms: Number(ms) || 0 }); return { unref() {} }; };
globalThis.setInterval = () => ({ unref() {} });

const { apply, SEAT_POLL_IDLE_MS, SEAT_POLL_FAST_MS } = await import(new URL('../../lib/index.js', import.meta.url).href);

let registered = 0;
const sessionController = { resolveAgent: async (sid) => (sid ? { agent: { id: sid, name: 'stub-agent' } } : null) };
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  get: (name) => (name === 'sessionController' ? sessionController : undefined),
  on: () => () => {},
  effect: (fn) => { fn(); },
  inject: () => {},
  tools: { register: () => { registered += 1; } },
};

apply(ctx, { seatPoll: mode !== 'off', heartbeatMs: 0 });

// poller 的 tick 是同步排第一轮的：它排的延迟只可能是这两个档位之一（空队列 3s / 有工单 500ms）。
const seatDelays = timeouts.map((t) => t.ms).filter((ms) => ms === SEAT_POLL_IDLE_MS || ms === SEAT_POLL_FAST_MS);
const out = { timeouts: timeouts.map((t) => t.ms), tools: registered, seatDelays };

if (mode === 'drive') {
  const seatTimer = timeouts.find((t) => t.ms === SEAT_POLL_FAST_MS || t.ms === SEAT_POLL_IDLE_MS);
  const mbFile = join(ws, '.Concerto', 'hub', 'mailboxes', `${encodeURIComponent('lead:ws')}.json`);
  const statusOf = () => {
    try { return JSON.parse(readFileSync(mbFile, 'utf8')).tickets['req-1']?.status ?? 'missing'; } catch { return 'unreadable'; }
  };
  seatTimer?.fn();   // 模拟到点：poller 的 tick → onPending → 消费体
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && ['pending', 'running'].includes(statusOf())) {
    await new Promise((r) => realSetTimeout(r, 50));
  }
  out.status = statusOf();
}

process.stdout.write(`${JSON.stringify(out)}\n`);
process.exit(0);
