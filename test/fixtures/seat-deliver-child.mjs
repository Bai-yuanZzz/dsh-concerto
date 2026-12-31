/**
 * #478 判据12 夹具：在子进程里对同一 requestId 连投 N 次（跨进程并发投同一键）。
 * 参数走 SEAT_FIX_* 环境变量，不读命令行位置参数。
 */
import { createHub } from '../../lib/concerto-hub.js';

const e = process.env;
const [hubDir, toSeat, requestId, principal, host] = ['HUB_DIR', 'TO_SEAT', 'REQUEST_ID', 'PRINCIPAL', 'HOST']
  .map((k) => e[`SEAT_FIX_${k}`]);
const count = Number(e.SEAT_FIX_COUNT);
if (!hubDir || !toSeat || !requestId || !principal || !host || !Number.isInteger(count) || count < 1) {
  console.error('seat-deliver-child: missing SEAT_FIX_* env');
  process.exit(2);
}

const hub = createHub({ dir: hubDir, host });
const results = await Promise.all(
  Array.from({ length: count }, (_, i) =>
    hub.seat.deliver({ toSeat, op: 'dispatch', traceId: `${requestId}-t`, requestId, args: { i } }, principal),
  ),
);
const bad = results.filter((r) => r?.ok !== true);
if (bad.length) {
  console.error(JSON.stringify(bad[0]));
  process.exit(1);
}
console.log(JSON.stringify({ pid: process.pid, count: results.length, requestId }));
