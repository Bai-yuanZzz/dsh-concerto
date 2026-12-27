#!/usr/bin/env node
// #359 测试分片并行跑：把 test/*.test.mjs 装箱成 N 组，各组一个 `node --test` 子进程并行跑，
// 每组独立超时，最后汇总。
//
// 为什么要有它：全量套件串行在这台机器上 >60 分钟（每次进程 spawn 200–300ms，git 夹具一次
// 命令还要再套一层 shell），合并闸 15 分钟必超。串行跑法的墙面时间 ≈ Σ单文件耗时，分片把它
// 压成 ≈ max(组耗时)。
//
// #365 装箱依据从「文件数」改成「实测耗时」：按文件数均分时三片 49/52/53 个文件，真实耗时却是
// 600s(超时)/494s/323s —— 本仓单文件 3s–226s 不等，文件数和成本无关。现在读 test/shard-durations.json
// （`{ "test/x.test.mjs": 12.3 }`，单位秒）装箱：
//   - 表里没有的文件按「已记录文件的中位数」估（不是按 3s 瞎猜：本仓最小的文件也要 3–10s，
//     3s 会把没有记录的 130 个文件整体估低，装箱又回到按文件数均分）；
//   - 读数失败 / 表不存在 / 表里一条可用记录都没有 → 退回按文件数轮转均分，**照样把每个文件都跑上**；
//   - 每次跑完把各组实测耗时写回（旁挂一个 junit reporter 落临时 XML，逐文件 duration 求和，不猜、不摊派），
//     默认开，`CONCERTO_SHARD_DURATIONS=off` 关（CI 只读、或不想让本地工作树变脏时用）。
//     写回带 20% 死区：实测与记录相差不到 20% 就不改文件，免得每跑一次都把表抖一遍。
//   - 不变量：装箱结果必须覆盖 test/ 下全部 *.test.mjs 各一次，`--dry` 会当场断言这件事。
//
// `--dry`：只跑到装箱阶段，打印每片预估耗时 + 覆盖数 + 失衡度，不跑任何测试。
//   判据（#365）：三片预估耗时差 <15%，且最慢片 < 其它两片之和；不满足时 exit 1。
//
// 【止血，不是终局】CI 把每组超时抬到 25min（`CONCERTO_TEST_SHARD_TIMEOUT_MS`）、job
// 超时抬到 45min，只是因为 GitHub runner 2 核、本仓并发退化系数 4.4–5.3×，600s 在这台机器上
// 必然被踩。测试架构改造（拆 git 夹具、缩子进程数）落地后应当把这些上限调回去 —— 25min 的
// 一片仍然是「最慢那片决定总墙钟」，只是不再被砍。
//
// 设计约束（合并闸只认 `npm test` 的 exit code 与失败输出尾，`lib/concerto-gates-merge.js`）：
//   - 任一组红/超时 → 该组 stdout/stderr 尾部原样打出来（每组最多 200 行，stdout 100 + stderr
//     100），否则闸只会看到一句「Shard 2 failed」，没人能判断是哪个文件、哪条断言。
//   - 组内 env 与单进程跑法完全一致（`--import ./test/helpers/coordinate-home.mjs` 预加载，
//     一次性临时目录隔离照旧由它做；这里不改 HOME、不改 DSH_COORDINATE_DIR）。
//   - stdout 上仍旧是 spec reporter（人读、闸读），tap 只作为耗时测量的旁路写到临时文件。
//     测量走 junit reporter：node 的 spec/tap 都只打「用例名」，不带文件名（实测），
//     junit 的 testcase 带 file= 属性，是唯一能把耗时按文件归位的机器可读面。
//     已知上限：按文件下各用例 duration 求和，不含进程内 `import` 该文件的加载时间 ——
//     装箱看的是相对成本，别拿它当「这一片一定跑得完」的证明。
//
// 环境变量：
//   CONCERTO_TEST_SHARDS=3                     分组数
//   CONCERTO_TEST_SHARD_TIMEOUT_MS=600000      每组超时（CI 设 1500000 = 25min）
//   CONCERTO_TEST_SHARD_CONCURRENCY=1          组内并发文件数。默认 1 = 同时跑 N 个文件。
//      为什么不是 CPU 数：这台机器的单文件耗时几乎全在 spawn（每个 node/git 进程 200–300ms，
//      Defender 还扫一遍），实测 10 个文件并发时 bind-existing 从 ~40s 变成 322s（约 8 倍），
//      并发度越高越亏。想再加宽得先按实测调，别照 CPU 数开。
//   CONCERTO_SHARD_DURATIONS=off               关掉耗时表读/写（两边一起关）
//   CONCERTO_TEST_FILES=a.test.mjs,b.test.mjs  只跑名字能匹配上的文件（逗号/空格分隔的子串）。
//      给自己验脚本用（全量在这台机器上跑不完），日志里会明写「这是过滤跑，不是全量」。
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PRELOAD = './test/helpers/coordinate-home.mjs';
const DEFAULT_TIMEOUT_MS = 600_000;
const TAIL_LINES = 100;   // stdout 与 stderr 各留这么多行，合计不超过每组 200 行
const DURATIONS_FILE = join(ROOT, 'test', 'shard-durations.json');
const PLAN_SPREAD_LIMIT = 0.15;     // dry 判据：三片预估耗时的相对差上限
const WRITE_BACK_DEAD_BAND = 0.2;   // 实测与记录相差不到 20% 不写回，避免每跑一次都抖表
const DRY = process.argv.includes('--dry');
const durationsEnabled = process.env.CONCERTO_SHARD_DURATIONS !== 'off';

const shardCount = Math.max(1, Number(process.env.CONCERTO_TEST_SHARDS) || 3);
const timeoutMs = Number(process.env.CONCERTO_TEST_SHARD_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;

// 组内并发默认 1：同时只跑 N 个文件（见文件头「为什么不是 CPU 数」）。
const innerConcurrency = Math.max(1, Number(process.env.CONCERTO_TEST_SHARD_CONCURRENCY) || 1);

const round1 = (n) => Math.round(n * 10) / 10;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const allFiles = readdirSync(join(ROOT, 'test'))
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => 'test/' + name);
if (allFiles.length === 0) {
  console.error('没有找到 test/*.test.mjs');
  process.exit(1);
}

const fileFilter = (process.env.CONCERTO_TEST_FILES || '').split(/[,\s]+/).filter(Boolean);
const files = fileFilter.length === 0
  ? allFiles
  : allFiles.filter((file) => fileFilter.some((pattern) => file.includes(pattern)));
if (files.length === 0) {
  console.error(`CONCERTO_TEST_FILES=${process.env.CONCERTO_TEST_FILES} 没有匹配到任何文件`);
  process.exit(1);
}
if (files.length !== allFiles.length) {
  console.log(`[plan] CONCERTO_TEST_FILES 过滤：只跑 ${files.length}/${allFiles.length} 个文件 —— 这不是全量覆盖`);
}

/** 读耗时表；读不到就返回 null（调用方退回按文件数均分，绝不因此不跑）。 */
function loadDurations() {
  if (!durationsEnabled) { console.log('[plan] CONCERTO_SHARD_DURATIONS=off：不读不写耗时表'); return null; }
  let raw;
  try {
    raw = readFileSync(DURATIONS_FILE, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') console.log('[plan] 没有 test/shard-durations.json（首次运行），先按文件数均分，跑完写回实测耗时');
    else console.warn(`[plan] 耗时表读取失败（${error.message}），退回按文件数均分`);
    return null;
  }
  let parsed;
  try {
    // Windows 编辑器顺手存成 UTF-8 with BOM 是常事：带 BOM 的 JSON 会解析失败，
    // 那等于整张表静默失效（退回按文件数分）。去掉它比报错重跑强。
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    console.warn(`[plan] 耗时表不是合法 JSON（${error.message}），退回按文件数均分`);
    return null;
  }
  const table = new Map();
  for (const [key, value] of Object.entries(parsed ?? {})) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds <= 0) continue;   // 手写坏行跳过，不因它停跑
    table.set('test/' + String(key).replace(/^test[/\\]/, ''), seconds);
  }
  if (table.size === 0) { console.warn('[plan] 耗时表里没有可用记录，退回按文件数均分'); return null; }
  return table;
}

const table = loadDurations();
const fallbackEstimate = table ? median([...table.values()]) : 0;
/** 有记录用记录，没有用「已记录文件的中位数」（见文件头）。 */
const weightOf = (file) => (table ? (table.get(file) ?? fallbackEstimate) : 1);

// 贪心装箱（LPT）：重的先放，每次丢进当前最轻的组；没有耗时表时 weight 恒为 1，等于按文件数轮转均分。
const shards = Array.from({ length: Math.min(shardCount, files.length) }, () => ({ files: [], weight: 0 }));
for (const file of [...files].sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b))) {
  const lightest = shards.reduce((min, s) => (s.weight < min.weight ? s : min), shards[0]);
  lightest.files.push(file);
  lightest.weight += weightOf(file);
}

// 不变量：每个文件恰好进一组。装箱逻辑再怎么改，这一条不许破 —— 漏跑的文件在分片跑里
// 就是「静默跳过」，比红更危险。
const packed = shards.flatMap((shard) => shard.files);
const packedSet = new Set(packed);
const missing = files.filter((file) => !packedSet.has(file));
const duplicated = packed.length !== packedSet.size;
const coverageProblems = [];
if (missing.length > 0) coverageProblems.push(`漏跑 ${missing.length} 个文件：${missing.join(', ')}`);
if (duplicated) coverageProblems.push('有文件被装进多组');
if (packed.length !== files.length) coverageProblems.push(`装箱 ${packed.length} 个文件，测试目录里有 ${files.length} 个`);

const estimated = shards.map((shard) => round1(shard.weight));
const slowest = Math.max(...estimated);
const fastest = Math.min(...estimated);
const others = estimated.reduce((sum, value) => sum + value, 0) - slowest;
const spread = slowest > 0 ? (slowest - fastest) / slowest : 0;

if (DRY) {
  console.log(`[plan] 文件 ${files.length} 个，分 ${shards.length} 组`
    + (table
      ? `；耗时表 ${table.size} 条记录，未记录的文件按中位数 ${round1(fallbackEstimate)}s 估`
      : '；无耗时表，按文件数均分（不做耗时判据）'));
  shards.forEach((shard, index) => {
    console.log(`[plan] 组 ${index + 1}：${String(shard.files.length).padStart(3)} 文件，预估 ${String(estimated[index]).padStart(8)}s`);
  });
  if (coverageProblems.length > 0) {
    for (const problem of coverageProblems) console.log(`[plan] 覆盖异常：${problem}`);
    process.exit(1);
  }
  console.log(`[plan] 覆盖 ${packed.length}/${files.length} 文件，无漏跑`);
  if (!table) process.exit(0);
  const withinSpread = spread < PLAN_SPREAD_LIMIT;
  const slowestBelowRest = slowest < others;
  console.log(`[plan] 三片预估 ${slowest}s / ${others}s：差值 ${(spread * 100).toFixed(1)}%（判据 <${PLAN_SPREAD_LIMIT * 100}%）`
    + `，最慢片 ${slowest} < 其它两片之和 ${round1(others)}：${slowestBelowRest ? '成立' : '不成立'}`);
  if (!withinSpread || !slowestBelowRest) {
    console.log('[plan] 判据不符：耗时表需要按实测更新（跑一次普通模式会自动写回），或调小片数');
    process.exit(1);
  }
  process.exit(0);
}

console.log(`[plan] ${files.length} 文件 / ${shards.length} 组`
  + (table ? `，按实测耗时装箱（未记录 ${files.filter((file) => !table.has(file)).length} 个按中位数 ${round1(fallbackEstimate)}s 估）` : '，无耗时表，按文件数均分')
  + `，预估 ${estimated.join('s / ')}s`);
for (const problem of coverageProblems) console.log(`[plan] 覆盖异常：${problem}`);

const tail = (text, lines) => {
  const all = text.split(/\r?\n/);
  return all.length <= lines ? text : all.slice(-lines).join('\n');
};

/**
 * 从 junit XML 里取逐文件耗时。node 的 spec/tap reporter 只打用例名、不带文件名（实测），
 * junit 的 testcase 带 `file="C:\...\test\foo.test.mjs"`，逐行取 file= 与 time=（属性顺序固定，
 * 名字里的引号会被转义成 &quot;，不会串台）。同一文件有多个用例就求和。
 * 取不到（没写出来 / 被超时砍断）就返回空表，调用方跳过这一组的写回 —— 不摊派估出来的数。
 */
function readReportDurations(reportFile) {
  const measured = new Map();
  let text;
  try {
    text = readFileSync(reportFile, 'utf8');
  } catch {
    return measured;
  } finally {
    try { rmSync(reportFile, { force: true }); } catch { /* 临时文件删不掉不影响结果 */ }
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimStart();   // junit 的 testcase 缩进一个 tab
    if (!trimmed.startsWith('<testcase ')) continue;
    const file = / file="([^"]+)"/.exec(trimmed);
    const time = / time="([\d.]+)"/.exec(trimmed);
    if (!file || !time) continue;
    const relativePath = relative(ROOT, file[1]).split('\\').join('/');
    if (!relativePath.startsWith('test/')) continue;   // 只认仓库里的测试文件
    const seconds = Number(time[1]);
    if (!Number.isFinite(seconds) || seconds <= 0) continue;
    measured.set(relativePath, (measured.get(relativePath) ?? 0) + seconds);
  }
  return measured;
}

/** 起一组，收集输出（只留尾部，避免慢文件刷爆内存），返回 {code, timedOut, ms, stdout, stderr, reportFile}。 */
function runShard(shard, index) {
  return new Promise((resolve) => {
    const started = Date.now();
    const reportFile = join(tmpdir(), `concerto-shard-${process.pid}-${index + 1}.xml`);
    try { rmSync(reportFile, { force: true }); } catch { /* 上一次的残留删不掉就覆盖 */ }
    const child = spawn(process.execPath, [
      '--import', PRELOAD, '--test', '--test-concurrency=' + innerConcurrency,
      // spec 给人看（失败尾部要原样进 CI 日志与合并闸），junit 旁路写到临时文件只为按文件量耗时。
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      '--test-reporter=junit', '--test-reporter-destination=' + reportFile,
      ...shard.files,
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
      resolve({ ...shard, index: index + 1, code: -1, timedOut, ms: Date.now() - started, stdout, stderr: stderr + '\n' + error.message, reportFile });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ...shard, index: index + 1, code, timedOut, ms: Date.now() - started, stdout, stderr, reportFile });
    });
  });
}

const started = Date.now();
const results = await Promise.all(shards.map(runShard));
const totalMs = Date.now() - started;

results.forEach((r) => {
  const ok = r.code === 0 && !r.timedOut;
  console.log(`[shard ${r.index}] ${ok ? 'PASS' : 'FAIL'} ${r.files.length} 文件 ${(r.ms / 1000).toFixed(1)}s`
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

// 写回实测耗时：只写报告里真实量到的文件；某组没量到（XML 缺失/被砍断）就跳过，不摊派。
if (durationsEnabled) {
  const measured = new Map();
  for (const r of results) for (const [file, seconds] of readReportDurations(r.reportFile)) measured.set(file, seconds);
  const unmeasured = files.filter((file) => !measured.has(file));
  if (measured.size === 0) {
    console.warn('[plan] 没量到任何文件耗时（junit 报告未产出），耗时表保持不变');
  } else {
    const next = new Map();
    let updated = 0;
    // 遍历 allFiles 而不是本次跑的文件：过滤跑/中途取消时，没跑到的文件保留原记录，不能被顺手剪掉。
    for (const file of allFiles) {
      const recorded = table?.get(file);
      const fresh = measured.get(file);
      if (fresh !== undefined && (recorded === undefined || Math.abs(fresh - recorded) / Math.max(recorded, 1) > WRITE_BACK_DEAD_BAND)) {
        // 下限 0.1s：写 0 会让读数把这条当成坏行跳过，下次又回到「未记录」。
        next.set(file, Math.max(0.1, round1(fresh)));
        updated += 1;
      } else if (recorded !== undefined) {
        next.set(file, recorded);
      }
    }
    const pruned = table ? [...table.keys()].filter((key) => !allFiles.includes(key)).length : 0;
    if (updated === 0 && pruned === 0) {
      console.log('[plan] 耗时表无变化（±20% 死区），未写回');
    } else {
      const payload = {};
      for (const key of [...next.keys()].sort()) payload[key] = next.get(key);
      writeFileSync(DURATIONS_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      console.log(`[plan] 耗时表已写回 test/shard-durations.json：更新 ${updated} 条，清理 ${pruned} 条失效键`
        + (unmeasured.length > 0 ? `，${unmeasured.length} 个文件未量到（保留原记录/仍按中位数估）` : ''));
    }
  }
}

console.log('\n组号  文件数  预估(s)  耗时(s)  exit');
results.forEach((r) => {
  console.log(`${String(r.index).padStart(4)}  ${String(r.files.length).padStart(6)}  ${String(estimated[r.index - 1]).padStart(8)}`
    + `  ${(r.ms / 1000).toFixed(1).padStart(7)}  ${r.timedOut ? 'TIMEOUT' : r.code}`);
});
console.log(`总计 ${(totalMs / 1000).toFixed(1)}s（${results.length} 组并行，组内并发 ${innerConcurrency}）`);
if (failed.length > 0) {
  console.log(`失败组：${failed.map((r) => r.index).join(', ')}`);
  process.exit(1);
}
process.exit(0);
