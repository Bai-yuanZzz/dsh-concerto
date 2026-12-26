#!/usr/bin/env node
// #359 测试分片并行跑：把 test/*.test.mjs 按「已知耗时权重」贪心装箱成 N 组，各组一个
// `node --test` 子进程并行跑，每组独立超时，最后汇总。
//
// 为什么要有它：全量套件串行在这台机器上 >60 分钟（每次进程 spawn 200–300ms，git 夹具一次
// 命令还要再套一层 shell），合并闸 15 分钟必超。串行跑法的墙面时间 ≈ Σ单文件耗时，分片把它
// 压成 ≈ max(组耗时)。
//
// 设计约束（合并闸只认 `npm test` 的 exit code 与失败输出尾，`lib/concerto-gates-merge.js`）：
//   - 任一组红/超时 → 该组 stdout/stderr 尾部原样打出来（每组最多 200 行，stdout 100 + stderr
//     100），否则闸只会看到一句「Shard 2 failed」，没人能判断是哪个文件、哪条断言。
//   - 组内 env 与单进程跑法完全一致（`--import ./test/helpers/coordinate-home.mjs` 预加载，
//     一次性临时目录隔离照旧由它做；这里不改 HOME、不改 DSH_COORDINATE_DIR）。
//
// 环境变量：
//   CONCERTO_TEST_SHARDS=3                     分组数
//   CONCERTO_TEST_SHARD_TIMEOUT_MS=600000      每组超时
//   CONCERTO_TEST_SHARD_CONCURRENCY=1          组内并发文件数。默认 1 = 同时跑 N 个文件。
//      为什么不是 CPU 数：这台机器的单文件耗时几乎全在 spawn（每个 node/git 进程 200–300ms，
//      Defender 还扫一遍），实测 10 个文件并发时 bind-existing 从 ~40s 变成 322s（约 8 倍），
//      并发度越高越亏。想再加宽得先按实测调，别照 CPU 数开。
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PRELOAD = './test/helpers/coordinate-home.mjs';
const DEFAULT_TIMEOUT_MS = 600_000;
const TAIL_LINES = 100;   // stdout 与 stderr 各留这么多行，合计不超过每组 200 行

// 已知耗时权重（秒）—— 只列「明显拖后腿」的那批，其余按 DEFAULT_WEIGHT 计；权重只影响装箱平衡，
// 表烂掉最多让某组变慢，不会漏跑。取值来源（2026-12-26 本机实测，机器 spawn 成本此时剧烈抖动，
// 见文件头；#358 把 auto-merge 的 shell 化 git 换掉后这张表要重取）：
//   ① 串行单跑实测：auto-merge 576.3s、changelog-fragment 126.0s、bind-existing 73.6s、blame 61.5s；
//   ② 分片跑里各组 stdout 逐条用例耗时相加：blame-code-mapped ~280s、child-liveness-exit ~160s、
//      child-end-bounce ~121s；
//   ③ constraints-injection 串行跑了 >240s 未结束（进程里 git 子进程还在持续 spawn）后人工中止，
//      按 400 估 —— 这条是估计值，不是实测完成值。
const DEFAULT_WEIGHT = 3;
const WEIGHTS = {
  'auto-merge.test.mjs': 580,
  'constraints-injection.test.mjs': 400,
  'blame-code-mapped.test.mjs': 300,
  'changelog-fragment.test.mjs': 130,
  'child-liveness-exit.test.mjs': 160,
  'child-end-bounce.test.mjs': 120,
  'bind-existing.test.mjs': 75,
  'blame.test.mjs': 60,
  'child-end-rebuild.test.mjs': 40,
  'audit-brief.test.mjs': 25,
  'cancel-reopen.test.mjs': 25,
  'merge-test-gate.test.mjs': 25,
  'promotion.test.mjs': 25,
  'closed-reason-settle.test.mjs': 15,
  'review-coverage.test.mjs': 15,
  'self-check.test.mjs': 15,
  'writer-slot.test.mjs': 15,
  'backfill-closed-reason.test.mjs': 10,
  'protected-core-gate.test.mjs': 10,
  'pr-review-writeback.test.mjs': 10,
  'concerto-hub.test.mjs': 10,
  'forge-watch.test.mjs': 10,
  'knowledge-loop.test.mjs': 10,
  'knowledge-migration.test.mjs': 10,
};

const shardCount = Math.max(1, Number(process.env.CONCERTO_TEST_SHARDS) || 3);
const timeoutMs = Number(process.env.CONCERTO_TEST_SHARD_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;

const files = readdirSync(join(ROOT, 'test'))
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => 'test/' + name);
if (files.length === 0) {
  console.error('没有找到 test/*.test.mjs');
  process.exit(1);
}

// 组内并发默认 1：同时只跑 N 个文件（见文件头「为什么不是 CPU 数」）。
const innerConcurrency = Math.max(1, Number(process.env.CONCERTO_TEST_SHARD_CONCURRENCY) || 1);

// 贪心装箱（LPT）：重的先放，每次丢进当前最轻的组。
const weightOf = (file) => WEIGHTS[file.replace('test/', '')] ?? DEFAULT_WEIGHT;
const shards = Array.from({ length: Math.min(shardCount, files.length) }, () => ({ files: [], weight: 0 }));
for (const file of [...files].sort((a, b) => weightOf(b) - weightOf(a))) {
  const lightest = shards.reduce((min, s) => (s.weight < min.weight ? s : min), shards[0]);
  lightest.files.push(file);
  lightest.weight += weightOf(file);
}

const tail = (text, lines) => {
  const all = text.split(/\r?\n/);
  return all.length <= lines ? text : all.slice(-lines).join('\n');
};

/** 起一组，收集输出（只留尾部，避免慢文件刷爆内存），返回 {code, timedOut, ms, stdout, stderr}。 */
function runShard(shard) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [
      '--import', PRELOAD, '--test', '--test-concurrency=' + innerConcurrency, ...shard.files,
    ], { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    const keep = (buf) => (buf.length > 65536 ? buf.slice(-65536) : buf);
    child.stdout.on('data', (chunk) => { stdout = keep(stdout + chunk); });
    child.stderr.on('data', (chunk) => { stderr = keep(stderr + chunk); });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // 组里还挂着 git 子进程，Windows 上单杀 node 会留下孤儿：能 taskkill 就整棵树杀。
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else child.kill('SIGKILL');
    }, timeoutMs);

    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ...shard, code: -1, timedOut, ms: Date.now() - started, stdout, stderr: stderr + '\n' + error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ...shard, code, timedOut, ms: Date.now() - started, stdout, stderr });
    });
  });
}

const started = Date.now();
const results = await Promise.all(shards.map(runShard));
const totalMs = Date.now() - started;

results.forEach((r, i) => {
  r.index = i + 1;
  const ok = r.code === 0 && !r.timedOut;
  console.log(`[shard ${i + 1}] ${ok ? 'PASS' : 'FAIL'} ${r.files.length} 文件 ${(r.ms / 1000).toFixed(1)}s`
    + (r.timedOut ? ` (超时 > ${timeoutMs}ms)` : ` (exit ${r.code})`));
});

const failed = results.filter((r) => r.code !== 0 || r.timedOut);
if (failed.length > 0) {
  for (const r of failed) {
    console.log(`\n===== shard ${r.index} 失败输出（stdout 尾部 ${TAIL_LINES} 行） =====`);
    console.log(tail(r.stdout, TAIL_LINES));
    console.log(`===== shard ${r.index} 失败输出（stderr 尾部 ${TAIL_LINES} 行） =====`);
    console.log(tail(r.stderr, TAIL_LINES));
  }
}

console.log('\n组号  文件数  耗时(s)  exit');
for (const r of results) {
  console.log(`${String(r.index).padStart(4)}  ${String(r.files.length).padStart(6)}  ${(r.ms / 1000).toFixed(1).padStart(7)}  ${r.timedOut ? 'TIMEOUT' : r.code}`);
}
console.log(`总计 ${(totalMs / 1000).toFixed(1)}s（${results.length} 组并行，组内并发 ${innerConcurrency}）`);
if (failed.length > 0) {
  console.log(`失败组：${failed.map((r) => r.index).join(', ')}`);
  process.exit(1);
}
process.exit(0);
