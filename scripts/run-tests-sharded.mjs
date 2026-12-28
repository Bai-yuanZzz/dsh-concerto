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
//   - 耗时表有两层：**种子** `test/shard-durations.json`（随仓库走、只由人提交）与**本地实测缓存**
//     `.Concerto/cache/shard-durations.json`（机器写、被 .gitignore 掉）。读的时候**逐文件合并**：
//     缓存优先、缓存里没有的回落种子（CI 上永远没有缓存，整份回落种子会把先验全丢掉）。
//     #365 审校点过：写回落点绝不能是仓库里被跟踪的文件 —— 测试闸就在开发者主工作树上跑 `npm test`
//     （`lib/concerto-gates-merge.js`），写脏主树会被下次 `code_merge` 的漂移闸判成用户手改（USER_DRIFT）。
//   - 每次跑完把各组实测耗时写进缓存（旁挂一个 junit reporter 落临时 XML，逐文件 duration 求和，不猜、
//     不摊派），默认开，`CONCERTO_SHARD_DURATIONS=off` 关（测试闸跑测时显式关：闸只负责跑，不负责校准）。
//     写回带 20% 死区：实测与记录相差不到 20% 就不改文件，免得每跑一次都把表抖一遍。
//   - 已知事实：**CI 永远拿不到校准**（写回落在 runner 的临时盘，跑完就没了）。要让 CI 受益，
//     得有人在本地跑一遍、再把 `.Concerto/cache/shard-durations.json` 的内容人工并进种子表提交。
//   - 不变量：装箱结果必须覆盖 test/ 下全部 *.test.mjs 各一次，`--dry` 会当场断言这件事。
//   - 大件独占：单文件权重超过「总权重 / 组数」的 40% 时，它先进哪组就把那组顶成最慢片，
//     其余组再均衡也没用（PR #49 的组 1 = auto-merge 580s 混在一堆未记录文件里被砍）。
//     把最重的那一个单独放一组，其余文件按 LPT 填别的组（独占多个会把剩下的挤成一片）。
//     阈值只由**已记录**权重决定：未知项权重是猜的，拿它抬阈值等于用猜测否决实测。
//     两种装法（纯 LPT / 大件独占）都算，取最慢片更小的那个 —— 规则再合理也不许把装箱弄坏
//     （均匀权重下「大件」会一次触发好几个，独占反而把剩下的挤成一片）。
//
// `--dry`：只跑到装箱阶段，打印每片预估耗时（含本片最重三个文件）+ 大件判据 + 覆盖数 + 失衡度，
//   不跑任何测试。判据（#365）：各片预估耗时差 <15%，且最慢片 < 其它片之和；不满足时 exit 1。
//
// `--shard N/M`（N 从 1 开始，#373）：跨 runner 分片，CI 里每个 matrix job 跑一片。选择算法是
//   **稳定哈希** `sha1(相对路径) 前 4 字节 % M === N-1` —— 跨 runner 只需要「每片文件数大致相等、每次跑结果
//   一致」，不做耗时权重/LPT（那是单机内负载均衡，跨 runner 学不到别的 runner 的耗时）。本模式下
//   进程内只跑一片（等价于 1 组），日志开头打本次选中的文件数与清单首尾，结尾打
//   `Σ各片文件数 X / 全量 Y（各片 a/b/c）`（同一行，便于 grep 核对没漏片），不硬失败（只报警）。
//   原「一个 job 内并发跑 N 片」的路径（CONCERTO_TEST_SHARDS）保留：部署期要能回退。
//
// 【止血，不是终局】CI 把每组超时抬到 25min（`CONCERTO_TEST_SHARD_TIMEOUT_MS`）、job
// 超时抬到 45min，只是因为 GitHub runner 2 核、本仓并发退化系数 4.4–5.3×，600s 在这台机器上
// 必然被踩。测试架构改造（拆 git 夹具、缩子进程数）落地后应当把这些上限调回去 —— 25min 的
// 一片仍然是「最慢那片决定总墙钟」，只是不再被砍。
//
// 【#378 实测，2026-12-28，本地 8 核，`CONCERTO_TEST_SHARD_TIMEOUT_MS=2400000` 保不被砍】
//   3 片：1327.9s / 631.1s / 667.6s → 最慢片 1327.9s（总墙钟 1327.9s）
//   4 片：661.4s / 1166.8s / 445.2s / 388.7s → 最慢片 1166.8s（1166.8s）
//   6 片：209.0s / 289.3s / 1092.7s / 391.4s / 529.0s / 229.5s → 最慢片 1092.7s（1092.8s）
//   三次都是种子表冷启动（162 文件里只有 24 条实测），未记录的 138 个一律按中位数估，
//   所以装箱比预热后更失衡 —— 这正是「新 clone 的第一跑」。作为对照，2026-12-27 同一台机器
//   用预热过的耗时表跑 3 片是 986.8/1003.0/1006.1s（更均衡、更快）：
//   同一份代码在不同负载下最慢片能差 32%，这也是默认值要留 1.5 倍的直接理由。
//   结论：**片数保持 3**（4/6 片只把墙钟压 13%/18%，代价是并发进程翻倍、重货照样独占一片），
//   **超时抬到 2000s**（1327.9 × 1.5 = 1991.9）。旧值 3 片 × 900s 是自相矛盾的配置：
//   裸 `npm test` 每片都被砍。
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
//   CONCERTO_TEST_SHARDS=3                     分组数（默认见 DEFAULT_SHARDS，与超时是一对）
//   CONCERTO_TEST_SHARD_TIMEOUT_MS=2000000     每组超时（默认见 DEFAULT_TIMEOUT_MS；CI 走 --shard 模式设 1500000 = 25min）
//   CONCERTO_TEST_SHARD_CONCURRENCY=1          组内并发文件数。默认 1 = 同时跑 N 个文件。
//      为什么不是 CPU 数：这台机器的单文件耗时几乎全在 spawn（每个 node/git 进程 200–300ms，
//      Defender 还扫一遍），实测 10 个文件并发时 bind-existing 从 ~40s 变成 322s（约 8 倍），
//      并发度越高越亏。想再加宽得先按实测调，别照 CPU 数开。
//   CONCERTO_SHARD_DURATIONS=off               关掉耗时表读/写（两边一起关）
//   CONCERTO_TEST_FILES=a.test.mjs,b.test.mjs  只跑名字能匹配上的文件（逗号/空格分隔的子串）。
//      给自己验脚本用（全量在这台机器上跑不完），日志里会明写「这是过滤跑，不是全量」。
//   --shard N/M                             跨 runner 分片（见文件头；M 片里的第 N 片）
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PRELOAD = './test/helpers/coordinate-home.mjs';
// 【#378】默认片数与默认超时是**一对**：改一个就要看另一个（依据与实测见文件头）。旧组合
// 3 片 × 900s 自相矛盾 —— 实测最慢片 1327.9s，每片都被砍，裸 `npm test` 必红。
const DEFAULT_SHARDS = 3;
const DEFAULT_TIMEOUT_MS = 2_000_000;   // 1327.9s（2026-12-28 实测最慢片）× 1.5 = 1991.9 → 2000s
const TAIL_LINES = 100;   // stdout 与 stderr 各留这么多行，合计不超过每组 200 行
const SEED_FILE = join(ROOT, 'test', 'shard-durations.json');                    // 随仓库走，只由人提交
const CACHE_FILE = join(ROOT, '.Concerto', 'cache', 'shard-durations.json');     // 机器写，gitignore 掉
const PLAN_SPREAD_LIMIT = 0.15;     // dry 判据：三片预估耗时的相对差上限
const PLAN_TOP_FILES = 3;           // 计划里每组列出最重的几个文件
const BIG_FILE_RATIO = 0.4;         // 单文件权重 > 均摊权重 × 该比例 → 独占一组（其余按 LPT 填别组）
const WRITE_BACK_DEAD_BAND = 0.2;   // 实测与记录相差不到 20% 不写回，避免每跑一次都抖表
const DRY = process.argv.includes('--dry');
const durationsEnabled = process.env.CONCERTO_SHARD_DURATIONS !== 'off';

const shardSelect = parseShardArg(process.argv);
// --shard 模式：本进程只跑被选中的那片（= 1 组），片数由 matrix 决定，不再读 CONCERTO_TEST_SHARDS。
const shardCount = shardSelect ? 1 : Math.max(1, Number(process.env.CONCERTO_TEST_SHARDS) || DEFAULT_SHARDS);
const timeoutMs = Number(process.env.CONCERTO_TEST_SHARD_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;

// 组内并发默认 1：同时只跑 N 个文件（见文件头「为什么不是 CPU 数」）。
const innerConcurrency = Math.max(1, Number(process.env.CONCERTO_TEST_SHARD_CONCURRENCY) || 1);

const round1 = (n) => Math.round(n * 10) / 10;

/*
 * 余量判据（#378 任务书第 3 步）：耗时离上限不到 20% 就该响，而不是等人盯日志里的数字。
 * 自证行给百分比，这里给告警 —— 缺了告警，「默认值贴近实测」这件事就只有撞上才被发现。
 *
 * 两条路分开，因为它们的证据强度不同（#378 二审判定 MEDIUM）：
 *   · 跑完按**实测**判 —— 硬结论，本次真跑离上限多远就是多远，一律 warn；
 *   · 开跑前按**预估**判 —— 只是「提前提示」，耗时表本身是猜的（种子过期、未记录按中位数摊），
 *     所以只在估值可信时才 warn，否则降级成一行提示。反例：新 clone 第一次裸跑，24 条过期种子
 *     估出最慢片 1850s → 7.5%，而同一场景实测 1327.9s → 33.6% —— 最需要它别吵的那一次恰好误报。
 */
const HEADROOM_WARN_PERCENT = 20;
/** 余量占上限的百分比（按上限算，不按耗时算：被砍的位置就是上限）。被砍时是负数，照样告警。 */
const headroomPercent = (usedMs) => ((timeoutMs - usedMs) / timeoutMs) * 100;

/** 实测余量紧就报。`where` 说清是哪个片 / 哪个进程，`实测` 两个字把证据强度钉在文案里。 */
function warnMeasuredHeadroom(usedMs, where) {
  const percent = headroomPercent(usedMs);
  if (percent >= HEADROOM_WARN_PERCENT) return;
  console.warn(`[shard] 余量仅 ${percent.toFixed(1)}%（${where} / limit ${round1(timeoutMs / 1000)}s / 实测），`
    + '默认上限贴近实测，考虑抬高 CONCERTO_TEST_SHARD_TIMEOUT_MS 或加片');
}

/**
 * 开跑前的预估余量：估值可信才 warn，不可信只提示一行。
 * 无耗时表时 `slowest` 是**文件数**（weight 恒为 1），拿它当秒级断言就是瞎判，直接不判。
 * 降级文案按**证据**说真话（#385）：没有本地实测缓存才叫「首次运行」（估值只靠种子先验）；
 * 有缓存但覆盖不足要说清覆盖了几条；`--shard` 模式另说 —— 那条判据在单片上不成立。
 */
function warnEstimatedHeadroom(estimateSeconds) {
  if (!table) return;
  const percent = headroomPercent(estimateSeconds * 1000);
  if (!estimateTrusted) {
    const why = shardSelect
      ? '分片模式不判预估余量（覆盖率阈值按整仓定）'
      : cacheTable ? `实测缓存只覆盖 ${cacheCovered}/${files.length} 个文件` : '首次运行';
    console.log(`[shard] ${why}：按${cacheTable ? '耗时表' : '种子'}估值最慢片 ${round1(estimateSeconds)}s（${percent.toFixed(1)}%），`
      + '跑完会用实测复核');
    return;
  }
  if (percent >= HEADROOM_WARN_PERCENT) return;
  console.warn(`[shard] 余量仅 ${percent.toFixed(1)}%（预估最慢片 ${round1(estimateSeconds)}s / limit ${round1(timeoutMs / 1000)}s / 估值），`
    + '默认上限贴近预估，考虑抬高 CONCERTO_TEST_SHARD_TIMEOUT_MS 或加片');
}

/**
 * 片号（1-based）：sha1(相对路径) 前 4 字节 mod M。
 * 用 sha1 而不是手搓 FNV：FNV 在「只差几个字符」的路径集合上分布很差（`test/fNN.test.mjs` 这种
 * 同构名字 12 个文件会分成 5/2/5），sha1 一行代码、同一份标准库、分布均匀。只要求「同一条路径
 * 永远落同一片」，不需要抗碰撞。
 */
function shardIndexOf(file, total) {
  return (createHash('sha1').update(file).digest().readUInt32BE(0) % total) + 1;
}

/** 解析 `--shard N/M`（N 1-based）。参数坏就当场失败：静默跑全量或跑空片都会把 CI 变成假绿。 */
function parseShardArg(argv) {
  const at = argv.indexOf('--shard');
  if (at < 0) return null;
  const match = /^(\d+)\/(\d+)$/.exec(argv[at + 1] ?? '');
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (!match || !Number.isInteger(total) || total < 1 || !Number.isInteger(index) || index < 1 || index > total) {
    console.error(`--shard 需要形如 2/3 的参数（1 <= N <= M），收到：${argv[at + 1] ?? '<缺失>'}`);
    process.exit(1);
  }
  return { index, total };
}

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
let files = fileFilter.length === 0
  ? allFiles
  : allFiles.filter((file) => fileFilter.some((pattern) => file.includes(pattern)));
if (files.length === 0) {
  console.error(`CONCERTO_TEST_FILES=${process.env.CONCERTO_TEST_FILES} 没有匹配到任何文件`);
  process.exit(1);
}
if (files.length !== allFiles.length) {
  console.log(`[plan] CONCERTO_TEST_FILES 过滤：只跑 ${files.length}/${allFiles.length} 个文件 —— 这不是全量覆盖`);
}

// 分片选择：稳定哈希（见文件头）。`shardCounts` 由全量算一次，用来在每片日志里自证
// 「各片加起来正好是全量」—— 漏掉一整片时没有这行根本看不出来。
let shardCounts = null;
let shardPool = 0;   // 参与分片的文件数（= 过滤后的全量；CONCERTO_TEST_FILES 时不是仓库全量）
if (shardSelect) {
  const { index, total } = shardSelect;
  shardPool = files.length;
  const shardOf = (file) => shardIndexOf(file, total);
  shardCounts = Array.from({ length: total }, (_, offset) => files.filter((file) => shardOf(file) === offset + 1).length);
  files = files.filter((file) => shardOf(file) === index);
  const ends = files.length === 0 ? '<空>' : `首个 ${files[0]} / 末个 ${files[files.length - 1]}`;
  console.log(`[shard ${index}/${total}] 选中 ${files.length} 个文件（${ends}）；各片 ${shardCounts.join('/')}`);
  if (files.length === 0) {
    // node --test 不带文件参数会去跑整个目录 —— 空片绝不能就这么掉下去，否则「一片 0 文件」变成「全量跑三遍」。
    logShardTotals('本片为空，不跑测试');
    process.exit(0);
  }
}

/**
 * 跨 runner 分片的覆盖自证：Σ各片文件数必须等于全量，否则「有一片没跑」在三个 job 各自的日志里看不出来。
 * 同一行输出（便于日志里 grep 核对）。只报警不判红：部署期把 CI 弄红只会挡住回退，而真漏了文件时
 * 别的片也不会替它红。
 */
function logShardTotals(extra = '') {
  if (!shardCounts) return;
  const sum = shardCounts.reduce((total, count) => total + count, 0);
  console.log(`[shard] Σ各片文件数 ${sum} / 全量 ${shardPool}（各片 ${shardCounts.join('/')}）`
    + (sum === shardPool ? '' : ' —— 不等于全量：有文件没被任何一片选中')
    + (extra ? ` ${extra}` : ''));
}

/** 读一张表；文件不存在返回 null（无声），坏 JSON/坏行逐条跳过，整张表读不成也不抛。 */
function readTable(path, label) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    console.warn(`[plan] 耗时表 ${label} 读取失败（${error.message}），跳过它`);
    return null;
  }
  let parsed;
  try {
    // Windows 编辑器顺手存成 UTF-8 with BOM 是常事：带 BOM 的 JSON 会解析失败，
    // 那等于整张表静默失效（退回按文件数分）。去掉它比报错重跑强。
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    console.warn(`[plan] 耗时表 ${label} 不是合法 JSON（${error.message}），跳过它`);
    return null;
  }
  const table = new Map();
  for (const [key, value] of Object.entries(parsed ?? {})) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds <= 0) continue;   // 手写坏行跳过，不因它停跑
    table.set('test/' + String(key).replace(/^test[/\\]/, ''), seconds);
  }
  if (table.size === 0) { console.warn(`[plan] 耗时表 ${label} 里没有可用记录，跳过它`); return null; }
  return table;
}

/**
 * 读耗时表：**逐文件合并**种子与本地缓存，缓存优先、缺失回落种子。
 * 不做「有缓存就不用种子」：cache 冷启动时为空（CI 首轮、新 clone），整份回落会把仓库里攒下的
 * 先验全丢掉（PR #49 实测过）。两份都没有就返回 null（调用方退回按文件数均分，绝不因此不跑）。
 * 日志要把两层各自的条数打出来：CI 上「到底有没有拿到 cache」只能靠这行自证，合并后的总数看不出来。
 */
let cacheTable = null;   // 本地实测缓存表（冷启动为 null）—— 可信度只数这一层，见 estimateTrusted
function loadDurations() {
  if (!durationsEnabled) { console.log('[plan] CONCERTO_SHARD_DURATIONS=off：不读不写耗时表'); return null; }
  const seeded = readTable(SEED_FILE, 'test/shard-durations.json');
  const cached = readTable(CACHE_FILE, '.Concerto/cache/shard-durations.json');
  cacheTable = cached;
  if (!seeded && !cached) {
    console.log('[plan] 没有可用耗时表（首次运行），先按文件数均分，跑完把实测耗时写回 .Concerto/cache');
    return null;
  }
  const merged = new Map(seeded ?? []);
  for (const [file, seconds] of cached ?? []) merged.set(file, seconds);   // 本地实测覆盖种子
  console.log(`[plan] 耗时来源：seed ${seeded?.size ?? 0} 条 / cache ${cached?.size ?? 0} 条（cache 优先逐文件合并）→ 合并 ${merged.size} 条`);
  return merged;
}

const table = loadDurations();
const fallbackEstimate = table ? median([...table.values()]) : 0;
/*
 * 预估的可信度（#378 二审，口径 #384 三审收口）：只有**本地实测缓存**覆盖过半，估值才算「有依据」。
 * 只满足一半就只有猜的成分 —— 24 条过期种子配 138 个中位数推定，估出来的数比实测高 40%，那条
 * 「余量仅 7.5%」的误报恰在默认值最需要它别吵的那一次出现。
 *
 * 分子必须是 **cache 表里、且落在本仓现有文件上** 的条数（`cacheTable ∩ files`）。三层口径都试过：
 *   · 用种子的 `seedCount`（#378 原式 `seedCount * 2 >= files.length`）是死分支 —— 种子表随仓库走，
 *     本仓恒 24 条，48 < 162 永远不成立，就算 cache 把 162 个文件全量注满也照打「首次运行」；
 *   · 用 `cacheCount + seedCount` 会重复计两层都有的文件（本仓 seed 与 cache 全重叠时虚高 15%）；
 *   · 用合并表 `table`（cache 覆盖 seed 之后）看着像「去重后的覆盖」，但它的分子里**混着种子**：
 *     种子一旦扩到过半，1 条 cache 就能把整份过期先验顶成「可信」，#378 要防的误报原样回来；而且
 *     `table` 里还带 cache 里**已删除文件**的历史键，与分母 `files` 根本不是一个集合。
 * 所以只数实测层，并向上取整：一半以上文件有真实耗时，中位数推定只剩少数派，最慢片估值才有参考价值。
 *
 * `--shard` 模式一律不可信（#385）：0.5 是按**整仓**定的阈值，而 `files` 在分片选择那一步已被过滤成
 * 本片，覆盖率因此天然虚高（本地预热后本片往往全命中），同一棵树跑单片就比全量更早判可信，还会拿本片
 * 估值去对整仓上限喊出负数余量。单片样本不足时再给一个比例，只是把没实测过的数换成新的错误自信 ——
 * 所以分片模式只提示一行，结论交给跑完的实测。
 */
const CACHE_COVERAGE_TRUST_RATIO = 0.5;
const cacheCovered = cacheTable ? files.filter((file) => cacheTable.has(file)).length : 0;   // 只数实测层，陈旧键与种子都不算
const estimateTrusted = !shardSelect && cacheCovered >= Math.ceil(files.length * CACHE_COVERAGE_TRUST_RATIO);
/** 有记录用记录，没有用「已记录文件的中位数」（见文件头）。 */
const weightOf = (file) => (table ? (table.get(file) ?? fallbackEstimate) : 1);

const groupCount = Math.min(shardCount, files.length);
/*
 * 大件阈值只由**已记录**权重决定：未知项的权重是猜的（按中位数摊），用猜出来的数抬高阈值
 * 等于「用猜测否决实测」—— 131 个 25s 推定项一进来，均摊被抬到 1790s、阈值 716s，
 * 580s 的实测大件就不算大件了，方向正好反了。所以分子只算 `table` 里真有记录的文件。
 */
const recordedWeight = files.reduce((sum, file) => sum + (table?.has(file) ? weightOf(file) : 0), 0);
const recordedAverage = groupCount > 0 ? recordedWeight / groupCount : 0;
const bigFileLimit = recordedAverage * BIG_FILE_RATIO;
const byWeightDesc = (a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b);

/*
 * 两种装法都算出来，取最慢片更小的那个：
 *   ① 纯 LPT —— 重的先放，每次丢进当前最轻的组；没有耗时表时 weight 恒为 1，等于按文件数轮转均分。
 *   ② 大件独占 —— 单文件权重超过「总权重 / 组数」的 40% 时，LPT 会被它拽着走：它先进哪组就把那组
 *      顶成最慢片，其余组再均衡也没用（PR #49 的组 1 就是 auto-merge 580s 混在一堆未记录文件里被砍）。
 *      所以把**最重的那一个**文件单独放一组，其余文件按 LPT 填别的组（独占更多个会把剩下的挤成一片）。
 * ② 只在**不更差**时采用（makespan 相等也采用，毕竟意图更明确）：合成用例里 60/60/50/50/40/40 这种
 * 均匀分布会让 ② 把四个「大件」挤进剩下的组，比 ① 更差 —— 规则再好也不许把装箱弄坏。
 */
function pack(reserveBig) {
  const groups = Array.from({ length: groupCount }, () => ({ files: [], weight: 0 }));
  const heaviest = [...files].sort(byWeightDesc)[0];
  const big = (reserveBig && table && bigFileLimit > 0 && groupCount > 1 && heaviest && weightOf(heaviest) > bigFileLimit)
    ? [heaviest]
    : [];
  for (const [index, file] of big.entries()) {
    groups[index].files.push(file);
    groups[index].weight = weightOf(file);
  }
  const bigSet = new Set(big);
  const targets = groups.slice(big.length);
  for (const file of [...files].filter((file) => !bigSet.has(file)).sort(byWeightDesc)) {
    const lightest = targets.reduce((min, s) => (s.weight < min.weight ? s : min), targets[0]);
    lightest.files.push(file);
    lightest.weight += weightOf(file);
  }
  return { groups, big, makespan: Math.max(...groups.map((group) => group.weight)) };
}

const plainLpt = pack(false);
const reserved = pack(true);
const useReserved = reserved.big.length > 0 && reserved.makespan <= plainLpt.makespan;
const { groups: shards, big: bigFiles } = useReserved ? reserved : plainLpt;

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

/** 大件判据每次都打出来（触发与否都打）：不打就只剩「结果是均衡的」这一句，看不出规则有没有生效。 */
function describeBigFiles() {
  if (!table) return '[plan] 大件独占：无耗时表，不判（按文件数均分）';
  const threshold = `已记录 ${round1(recordedWeight)}s / ${groupCount} 组 的 ${BIG_FILE_RATIO * 100}% = ${round1(bigFileLimit)}s`;
  if (reserved.big.length === 0) {
    const heaviest = [...files].sort(byWeightDesc)[0];
    return `[plan] 大件独占：无（阈值 ${threshold}，最重 ${heaviest} ${round1(weightOf(heaviest))}s）`;
  }
  const listed = reserved.big.map((file) => `${file} ${round1(weightOf(file))}s`).join('、');
  if (!useReserved) {
    return `[plan] 大件独占：触发但未采用（阈值 ${threshold}；${listed} 独占后最慢片 ${round1(reserved.makespan)}s`
      + ` 比纯 LPT 的 ${round1(plainLpt.makespan)}s 更慢）`;
  }
  const parts = bigFiles.map((file, index) => `组 ${index + 1} = ${file} ${round1(weightOf(file))}s`);
  return `[plan] 大件独占 ${bigFiles.length} 个（阈值 ${threshold}）：${parts.join('，')}`;
}

/**
 * 每组的估算 + 最重的三个文件。只看三片总数看不出「一片里既有巨无霸又有一堆中文件」——
 * PR #49 那次失衡（600s 被砍 / 494s / 323s）正是这么来的，所以计划里必须能一眼看到重货落哪片。
 */
function describeShard(shard, index) {
  const top = shard.files
    .map((file) => [file, weightOf(file)])
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, PLAN_TOP_FILES);
  return `[plan] 组 ${index + 1}：${String(shard.files.length).padStart(3)} 文件，预估 ${String(estimated[index]).padStart(8)}s`
    + `；最重 ${top.map(([file, weight]) => `${file} ${round1(weight)}s`).join('、')}`;
}

if (DRY) {
  console.log(`[plan] 文件 ${files.length} 个，分 ${shards.length} 组`
    + (table
      ? `；耗时表 ${table.size} 条记录，未记录的文件按中位数 ${round1(fallbackEstimate)}s 估`
      : '；无耗时表，按文件数均分（不做耗时判据）'));
  console.log(describeBigFiles());
  shards.forEach((shard, index) => console.log(describeShard(shard, index)));
  // 预估余量在 --dry 与真跑下都调用；`--shard` 模式只在函数内部降级成一行提示（#385：可信度阈值
  // 是按整仓定的，单片上不成立），跑完的实测判据不受影响。
  warnEstimatedHeadroom(slowest);
  if (coverageProblems.length > 0) {
    for (const problem of coverageProblems) console.log(`[plan] 覆盖异常：${problem}`);
    process.exit(1);
  }
  console.log(`[plan] 覆盖 ${packed.length}/${files.length} 文件，无漏跑`);
  if (shardSelect) {
    // 跨 runner 分片没有「片间均衡」这件事可判：每片只有一片、权重表也不参与选择。
    console.log(`[plan] --shard ${shardSelect.index}/${shardSelect.total}：单组，不做跨片耗时判据（选择依据是稳定哈希，不是耗时表）`);
    // 只在 --dry 里打全清单：CI 真跑时每片 50 行文件列表只是噪音，但测试要能断言「三片恰好覆盖全量、不重叠」。
    console.log(`[plan] 本片文件（${files.length}）：${files.join(',')}`);
    logShardTotals();
    process.exit(0);
  }
  if (!table) process.exit(0);
  const withinSpread = spread < PLAN_SPREAD_LIMIT;
  const slowestBelowRest = slowest < others;
  console.log(`[plan] ${shards.length} 片预估 ${fastest}s–${slowest}s（合计 ${round1(others + slowest)}s）：差值 ${(spread * 100).toFixed(1)}%（判据 <${PLAN_SPREAD_LIMIT * 100}%）`
    + `，最慢片 ${slowest} < 其它 ${shards.length - 1} 片之和 ${round1(others)}：${slowestBelowRest ? '成立' : '不成立'}`);
  if (!withinSpread || !slowestBelowRest) {
    console.log('[plan] 判据不符：耗时表需要按实测更新（跑一次普通模式会自动写回），或调小片数');
    process.exit(1);
  }
  process.exit(0);
}

if (coverageProblems.length > 0) {
  for (const problem of coverageProblems) console.log(`[plan] 覆盖异常：${problem}`);
  console.log('[plan] 装箱漏跑/重复进组 —— 拒绝开跑（分片跑里的漏跑是静默跳过，比红更危险）');
  process.exit(1);
}
console.log(`[plan] ${files.length} 文件 / ${shards.length} 组`
  + (table ? `，按实测耗时装箱（未记录 ${files.filter((file) => !table.has(file)).length} 个按中位数 ${round1(fallbackEstimate)}s 估）` : '，无耗时表，按文件数均分')
  + `，预估 ${estimated.join('s / ')}s`);
console.log(describeBigFiles());
shards.forEach((shard, index) => console.log(describeShard(shard, index)));
warnEstimatedHeadroom(slowest);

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

/** 把实测耗时并进本地缓存表：只写真实量到的文件，遍历 allFiles 保住没跑到的记录，清掉已删文件的失效键。 */
function writeBack(measured) {
  const unmeasured = files.filter((file) => !measured.has(file));
  if (measured.size === 0) {
    console.warn('[plan] 没量到任何文件耗时（junit 报告未产出），耗时表保持不变');
    return;
  }
  const next = new Map();
  let updated = 0;
  for (const file of allFiles) {
    const recorded = table?.get(file);
    const fresh = measured.get(file);
    if (fresh !== undefined && (recorded === undefined || Math.abs(fresh - recorded) / Math.max(recorded, 1) > WRITE_BACK_DEAD_BAND)) {
      next.set(file, Math.max(0.1, round1(fresh)));   // 下限 0.1s：写 0 会被读数当坏行跳过，下次又回到「未记录」
      updated += 1;
    } else if (recorded !== undefined) {
      next.set(file, recorded);
    }
  }
  const pruned = table ? [...table.keys()].filter((key) => !allFiles.includes(key)).length : 0;
  if (updated === 0 && pruned === 0) {
    console.log('[plan] 耗时表无变化（±20% 死区），未写回');
    return;
  }
  const payload = {};
  for (const key of [...next.keys()].sort()) payload[key] = next.get(key);
  // 落点是 .Concerto/cache（被 .gitignore 掉）：写仓库里被跟踪的 test/shard-durations.json
  // 会让合并闸在开发者主工作树上跑完测试就判出 USER_DRIFT。
  mkdirSync(dirname(CACHE_FILE), { recursive: true });
  writeFileSync(CACHE_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`[plan] 耗时表已写回 .Concerto/cache/shard-durations.json：更新 ${updated} 条，清理 ${pruned} 条失效键`
    + (unmeasured.length > 0 ? `，${unmeasured.length} 个文件未量到（保留原记录/仍按中位数估）` : ''));
}

const started = Date.now();
const results = await Promise.all(shards.map(runShard));
const totalMs = Date.now() - started;

/*
 * 每片一行自证：`shard N/M: 耗时s (limit 上限s, headroom 余量s)`。
 * 下次谁怀疑「是不是被超时砍了」，日志自己说话 —— 不用再猜默认值和实测值谁对不上（#378）。
 * --shard N/M 模式下 M 是 matrix 总片数（本进程只跑一片），否则 M 是本机并发组数。
 */
const shardLabel = (index) => (shardSelect ? `${shardSelect.index}/${shardSelect.total}` : `${index}/${results.length}`);
results.forEach((r) => {
  const ok = r.code === 0 && !r.timedOut;
  const usedSeconds = r.ms / 1000;
  const limitSeconds = timeoutMs / 1000;
  const percent = headroomPercent(r.ms);
  console.log(`shard ${shardLabel(r.index)}: ${usedSeconds.toFixed(1)}s`
    + ` (limit ${round1(limitSeconds)}s, headroom ${(limitSeconds - usedSeconds).toFixed(1)}s = ${percent.toFixed(1)}%)`
    + ` — ${ok ? 'PASS' : 'FAIL'} ${r.files.length} 文件`
    + (r.timedOut ? ' 超时' : ok ? '' : ` exit ${r.code}`));
  warnMeasuredHeadroom(r.ms, `shard ${shardLabel(r.index)} 耗时 ${usedSeconds.toFixed(1)}s`);
});

const failed = results.filter((r) => r.code !== 0 || r.timedOut);
if (failed.length > 0) {
  for (const r of failed) {
    console.log(`\n===== shard ${shardLabel(r.index)} 失败输出（stdout 尾部 ${TAIL_LINES} 行） =====`);
    console.log(tail(r.stdout, TAIL_LINES));
    console.log(`===== shard ${shardLabel(r.index)} 失败输出（stderr 尾部 ${TAIL_LINES} 行） =====`);
    console.log(tail(r.stderr, TAIL_LINES));
  }
}

// 写回实测耗时：只写报告里真实量到的文件；某组没量到（XML 缺失/被砍断）就跳过，不摊派。
// 报告文件（%TEMP% 里每片一个 xml）无论开关都读一遍并删掉 —— off 时不清就每跑一次留三个垃圾。
{
  const measured = new Map();
  for (const r of results) {
    const one = readReportDurations(r.reportFile);
    if (durationsEnabled) for (const [file, seconds] of one) measured.set(file, seconds);
  }
  if (durationsEnabled) writeBack(measured);
}

console.log('\n组号  文件数  预估(s)  耗时(s)  exit');
results.forEach((r) => {
  console.log(`${String(r.index).padStart(4)}  ${String(r.files.length).padStart(6)}  ${String(estimated[r.index - 1]).padStart(8)}`
    + `  ${(r.ms / 1000).toFixed(1).padStart(7)}  ${r.timedOut ? 'TIMEOUT' : r.code}`);
});
console.log(`总计 ${(totalMs / 1000).toFixed(1)}s（${results.length} 组并行，组内并发 ${innerConcurrency}）`);
logShardTotals();
if (failed.length > 0) {
  console.log(`失败组：${failed.map((r) => r.index).join(', ')}`);
  process.exit(1);
}
process.exit(0);
