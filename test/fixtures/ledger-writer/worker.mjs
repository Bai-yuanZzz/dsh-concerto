/**
 * #472 夹具：子进程写台账（真 node 进程，不是 worker_threads / 同进程 promise）。
 * 用法：node worker.mjs '<JSON 配置>'
 * 配置：{ repo, mode: 'keyed'|'plain', count, id, tag, keyPrefix }
 */
import { appendProgressOn, loadIssues, mutateLedger } from '../../../lib/concerto-store.js';

const cfg = JSON.parse(process.env.LEDGER_WRITER_CFG ?? '{}');
const id = String(cfg.id);
const count = Number(cfg.count ?? 1);
const tag = String(cfg.tag ?? 'w');

for (let i = 0; i < count; i += 1) {
  const opts = { ids: [id] };
  if (cfg.mode === 'keyed') {
    opts.op = 'set';
    opts.idempotencyKey = `${cfg.keyPrefix ?? 'worker'}#${i}`;
    opts.args = { id, i };
  }
  await mutateLedger(cfg.repo, (data) => {
    const row = data.issues.find((item) => String(item?.id ?? '') === id);
    if (!row) throw new Error(`台账里没有 ${id}`);
    row.hits = (row.hits || 0) + 1;
    row.log = [...(row.log || []), `${tag}:${i}`];
    appendProgressOn(data, id, `${tag}:${i}`);
  }, opts);
  // 随机让出事件循环，逼两个进程的读-改-写窗口真的重叠。
  await new Promise((r) => setTimeout(r, Math.random() * 3));
}

const data = await loadIssues(cfg.repo);
process.stdout.write(JSON.stringify({ revision: data.revision, hits: data.issues.find((x) => String(x.id) === id)?.hits ?? 0 }));
