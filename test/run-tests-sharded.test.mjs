/**
 * #365 分片装箱脚本 `scripts/run-tests-sharded.mjs`：耗时表的两层读写与 LPT 装箱。
 *
 * 为什么不 import 它：脚本是 CLI（顶层 await + spawn + process.exit），import 进来会就地开跑。
 * 所以每个用例搭一个临时项目（mkdtemp）、把脚本**复制**进去、用假 test/*.test.mjs 真跑它 ——
 * 走的是真实执行边界，不是同进程自测（`#318` 那条工作区规则：同进程序内自测只证明旧模块还活着）。
 *
 * 审校点过的高危项在这里钉死（用例 ④）：写回落点是 `.Concerto/cache/shard-durations.json`，
 * 仓库里被跟踪的种子 `test/shard-durations.json` 一个字节都不许动 —— 测试闸就在开发者主工作树上
 * 跑 `npm test`，写脏主树会被下次 `code_merge` 判成 USER_DRIFT。
 *
 * 预算类用例按上限 90% 给负载（#392）：耗能不许写死毫秒数，一律由**本机实测启动地板**推出睡眠与上限 ——
 * 写死就把红绿钉在机器速度上了（#390 的坑）。自证行是给人看的（`toFixed(1)`），回读它做算术要显式定下限。
 * @nongate:夹具是否按上限比例给负载属用例设计语义，判据引擎不解析测试夹具的预算算术
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/run-tests-sharded.mjs', import.meta.url));
const TRIVIAL = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
  + "test('trivial', () => { assert.equal(1, 1); });\n";

/** 搭一个够跑的最小项目：脚本副本 + 假预加载 + 假测试文件 +（可选）两层耗时表。 */
function makeProject({ files, cache, seed }) {
  const dir = mkdtempSync(join(tmpdir(), 'shard-proj-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'test', 'helpers'), { recursive: true });
  copyFileSync(SCRIPT, join(dir, 'scripts', 'run-tests-sharded.mjs'));
  writeFileSync(join(dir, 'test', 'helpers', 'coordinate-home.mjs'), '// 假预加载\n');
  for (const name of files) writeFileSync(join(dir, 'test', name), TRIVIAL);
  if (cache !== undefined) {
    mkdirSync(join(dir, '.Concerto', 'cache'), { recursive: true });
    writeFileSync(join(dir, '.Concerto', 'cache', 'shard-durations.json'), cache);
  }
  if (seed !== undefined) writeFileSync(join(dir, 'test', 'shard-durations.json'), seed);
  return dir;
}

/**
 * 跑脚本。TEMP 指到一个空目录，好断言 xml 报告有没有被清掉（os.tmpdir() 在 Windows 上认 TEMP）。
 * 环境必须干净：`NODE_TEST_CONTEXT` 带着会让被 spawn 的孙进程按「测试子协议」跑（不产 junit、
 * 0.2s 就退出）；父进程若是过滤跑（`CONCERTO_TEST_FILES=…`）或 CI 设了 `CONCERTO_TEST_SHARDS=3`，
 * 这些也会漏进孙进程。两条都踩过，所以这里把 `CONCERTO_*` 与测试上下文变量统统摘掉再按用例给。
 */
function runScript(dir, args, env = {}) {
  const reports = mkdtempSync(join(tmpdir(), 'shard-tmp-'));
  const base = { ...process.env };
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_V8_COVERAGE']) delete base[key];
  for (const key of Object.keys(base)) if (key.startsWith('CONCERTO_')) delete base[key];
  const res = spawnSync(process.execPath, ['scripts/run-tests-sharded.mjs', ...args], {
    cwd: dir, encoding: 'utf8', timeout: 120000,
    env: { ...base, TEMP: reports, TMP: reports, ...env },
  });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const leftovers = readdirSync(reports).filter((name) => name.startsWith('concerto-shard-'));
  rmSync(reports, { recursive: true, force: true });
  return { code: res.status, out, leftovers };
}

/** 取 `[plan] 组 N：  X 文件，预估     Ys` 里的预估秒数（只认逐组那行，尾部「三片预估 …」不算）。 */
function estimates(out) {
  return [...out.matchAll(/组\s+\d+：\s*\d+ 文件，预估\s+([\d.]+)s/g)].map((m) => Number(m[1]));
}

const CACHE_REL = join('.Concerto', 'cache', 'shard-durations.json');

test('实测耗时装箱：重文件不挤同一片（不是按文件数均分）', () => {
  // 权重 60/60/50/50/40/40，三片。LPT 应给出 100/100/100；按文件数均分会是 120/100/80。
  const dir = makeProject({
    files: ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs', 'e.test.mjs', 'f.test.mjs'],
    cache: JSON.stringify({
      'test/a.test.mjs': 60, 'test/b.test.mjs': 60, 'test/c.test.mjs': 50,
      'test/d.test.mjs': 50, 'test/e.test.mjs': 40, 'test/f.test.mjs': 40,
    }),
  });
  try {
    const { code, out } = runScript(dir, ['--dry'], { CONCERTO_TEST_SHARDS: '3' });
    assert.deepEqual(estimates(out), [100, 100, 100], out);
    assert.match(out, /组 1：\s+2 文件，预估\s+100s；最重 test\/a\.test\.mjs 60s/, out);   // 计划里要看得到重货落哪片
    // 大件判据触发了（60s > 已记录 300s/3 组 的 40% = 40s），但独占会让最慢片从 100s 变 120s ——
    // 「不更差才采用」要把它挡掉，否则规则反过来把装箱弄坏。
    assert.match(out, /大件独占：触发但未采用（阈值 已记录 300s \/ 3 组 的 40% = 40s；test\/a\.test\.mjs 60s 独占后最慢片 140s 比纯 LPT 的 100s 更慢）/, out);
    assert.match(out, /覆盖 6\/6 文件，无漏跑/);
    assert.equal(code, 0, out);          // 差值 0% + 最慢片 100 < 其它两片之和 200
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('种子与本地缓存逐文件合并：缓存优先，缓存没有的回落种子', () => {
  // a 在缓存里实测 50s（覆盖种子的 100s），b 只有种子记录 —— 合并后 a=50、b=100。
  const dir = makeProject({
    files: ['a.test.mjs', 'b.test.mjs'],
    seed: JSON.stringify({ 'test/a.test.mjs': 100, 'test/b.test.mjs': 100 }),
    cache: JSON.stringify({ 'test/a.test.mjs': 50 }),
  });
  try {
    const { out } = runScript(dir, ['--dry'], { CONCERTO_TEST_SHARDS: '2' });
    assert.match(out, /耗时来源：seed 2 条 \/ cache 1 条（cache 优先逐文件合并）→ 合并 2 条/, out);
    assert.deepEqual(estimates(out), [100, 50], out);   // 若整份回落种子会得到 100/100
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('大件独占：单文件超过「已记录权重/组数」的 40% 就单独成一组，其余按 LPT 填别组', () => {
  // a=100s 而均摊只有 43.3s（阈值 17.3s）：LPT 会把它和一堆小文件混在一组，那组必然最慢。
  const dir = makeProject({
    files: ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs'],
    seed: JSON.stringify({
      'test/a.test.mjs': 100, 'test/b.test.mjs': 10, 'test/c.test.mjs': 10, 'test/d.test.mjs': 10,
    }),
  });
  try {
    const { out } = runScript(dir, ['--dry'], { CONCERTO_TEST_SHARDS: '3' });
    assert.match(out, /大件独占 1 个（阈值 已记录 130s \/ 3 组 的 40% = 17\.3s）：组 1 = test\/a\.test\.mjs 100s/, out);
    assert.match(out, /组 1：\s+1 文件，预估\s+100s/, out);   // 大件自己一组，不再掺小文件
    assert.match(out, /组 2：\s+2 文件，预估\s+20s/, out);    // 其余三个小文件 LPT 填满另外两组
    assert.match(out, /组 3：\s+1 文件，预估\s+10s/, out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('没有耗时表：退回按文件数均分，仍然全跑、不套耗时判据', () => {
  const dir = makeProject({ files: ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs'] });
  try {
    const { code, out } = runScript(dir, ['--dry'], { CONCERTO_TEST_SHARDS: '3' });
    assert.match(out, /无耗时表，按文件数均分/);
    assert.match(out, /覆盖 4\/4 文件，无漏跑/);
    assert.equal(code, 0, out);          // 没有表就没有耗时判据，不许因此判红
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('耗时表里的坏行逐条跳过，不整体失效、不停跑', () => {
  const dir = makeProject({
    files: ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs'],
    cache: JSON.stringify({ 'test/a.test.mjs': 100, 'test/b.test.mjs': 'oops', 'test/c.test.mjs': -5 }),
  });
  try {
    const { out } = runScript(dir, ['--dry'], { CONCERTO_TEST_SHARDS: '2' });
    assert.match(out, /耗时来源：seed 0 条 \/ cache 1 条（cache 优先逐文件合并）→ 合并 1 条/, out);   // 只有 a 是可用记录
    assert.match(out, /覆盖 4\/4 文件，无漏跑/);
    assert.doesNotMatch(out, /SyntaxError|TypeError|Uncaught/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('真跑一次：实测写回 .Concerto/cache，仓库种子表一个字节不动', () => {
  const seed = '{\n  "test/a.test.mjs": 1,\n  "test/b.test.mjs": 1\n}\n';
  const dir = makeProject({ files: ['a.test.mjs', 'b.test.mjs'], seed });
  try {
    const { code, out, leftovers } = runScript(dir, [], { CONCERTO_TEST_SHARDS: '2' });
    assert.equal(code, 0, out);
    // 每片自证行（#378）：耗时 / 上限 / 余量（秒 + 百分比）同列，谁怀疑超时就看这行。上限值随默认值变，所以不钉数字。
    assert.match(out, /shard 1\/2: [\d.]+s \(limit \d+s, headroom -?[\d.]+s = -?[\d.]+%\) — PASS 1 文件/, out);
    assert.match(out, /shard 2\/2: [\d.]+s \(limit \d+s, headroom -?[\d.]+s = -?[\d.]+%\) — PASS 1 文件/, out);
    assert.match(out, /耗时表已写回 \.Concerto\/cache\/shard-durations\.json/);
    assert.match(out, /耗时来源：seed 2 条 \/ cache 0 条（cache 优先逐文件合并）→ 合并 2 条/);
    assert.equal(readFileSync(join(dir, 'test', 'shard-durations.json'), 'utf8'), seed, '种子表被改了');
    const written = JSON.parse(readFileSync(join(dir, CACHE_REL), 'utf8'));
    assert.deepEqual(Object.keys(written), ['test/a.test.mjs', 'test/b.test.mjs']);
    for (const seconds of Object.values(written)) assert.ok(seconds >= 0.1, `写回值 ${seconds} 太小`);
    assert.deepEqual(leftovers, [], 'junit xml 没清掉');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CONCERTO_SHARD_DURATIONS=off：不读不写，xml 报告照样清掉', () => {
  const dir = makeProject({ files: ['a.test.mjs', 'b.test.mjs'] });
  try {
    const { code, out, leftovers } = runScript(dir, [], { CONCERTO_TEST_SHARDS: '2', CONCERTO_SHARD_DURATIONS: 'off' });
    assert.equal(code, 0, out);
    assert.match(out, /CONCERTO_SHARD_DURATIONS=off/);
    assert.equal(existsSync(join(dir, CACHE_REL)), false, 'off 时不该写回');
    assert.deepEqual(leftovers, [], 'off 时 junit xml 没清掉');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** 取 `[plan] 本片文件（N）：a,b,c` 里的文件清单（--shard 的 --dry 才打）。 */
function shardFiles(out) {
  const line = /\[plan\] 本片文件（\d+）：(.*)$/m.exec(out);
  return line ? line[1].split(',').filter(Boolean) : [];
}

test('--shard N/M：三片恰好覆盖全量、互不重叠，且同一片每次选中的文件一致', () => {
  // 12 个文件分 3 片：哈希选片只保证「大致相等」，所以断言的是**划分性质**（不重叠 + 覆盖），
  // 不是每片正好 4 个 —— 把「大致相等」写成硬断言等于让哈希算法的实现细节进测试。
  const names = Array.from({ length: 12 }, (_, index) => `f${String(index).padStart(2, '0')}.test.mjs`);
  const dir = makeProject({ files: names });
  try {
    const picked = [];
    let total = 0;
    for (const shard of [1, 2, 3]) {
      const { code, out } = runScript(dir, ['--shard', `${shard}/3`, '--dry']);
      assert.equal(code, 0, out);
      const files = shardFiles(out);
      assert.ok(files.length > 0, `第 ${shard} 片是空的：${out}`);
      assert.ok(files.every((file) => file.startsWith('test/')), out);
      // Σ 与全量同一行，便于在 CI 日志里 grep 核对（本片也打，空片时不打）。
      assert.match(out, new RegExp('\\[shard\\] Σ各片文件数 12 / 全量 12（各片 [\\d/]+）'), out);
      const [, seedCount] = /\[shard 1\/3\] 选中 (\d+) 个文件/.exec(out) ?? [];
      if (seedCount) total = Number(seedCount);
      picked.push(...files);
      if (shard === 2) {
        const again = runScript(dir, ['--shard', '2/3', '--dry']);
        assert.deepEqual(shardFiles(again.out), files, '同一片的选中文件不稳定（哈希不可复现）');
      }
    }
    assert.equal(picked.length, 12, `Σ选中 ${picked.length} 个文件，应等于全量 12：${picked.join(',')}`);
    assert.equal(new Set(picked).size, 12, `有文件被两片同时选中：${picked.join(',')}`);
    assert.ok(total > 0, '第一片的文件数没打出来');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--shard 参数非法当场失败（静默跑全量或跑空片都会把 CI 变成假绿）', () => {
  const dir = makeProject({ files: ['a.test.mjs', 'b.test.mjs', 'c.test.mjs'] });
  try {
    for (const bad of ['4/3', '0/3', 'x/3', '3']) {
      const { code, out } = runScript(dir, ['--shard', bad, '--dry']);
      assert.equal(code, 1, `--shard ${bad} 应该被拒：${out}`);
      assert.match(out, /--shard 需要形如 2\/3 的参数/, out);
    }
    const detached = runScript(dir, ['--shard'], {});
    assert.equal(detached.code, 1, detached.out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/*
 * `--shard` 的片号必须透到真跑的自证行（#378 审校 LOW 4）：上面所有 --shard 用例都带 --dry，
 * 走不到 `shardLabel`；把 M 退回本进程的 1（`shard 1/1:`）不会有任何用例变红。所以这里**真跑**一片。
 * 片号不能写死：稳定哈希会把 2 个空壳文件分到任意一片，落到空片就早退不打自证行了，
 * 先用 --dry 找出一个非空的片，再拿它真跑。
 */
test('--shard 真跑：自证行带 matrix 片号（2/3），不是本进程的 1/1', () => {
  const names = Array.from({ length: 6 }, (_, index) => `h${index}.test.mjs`);
  const dir = makeProject({ files: names });
  try {
    let picked = null;
    for (const shard of [1, 2, 3]) {
      const { out } = runScript(dir, ['--shard', `${shard}/3`, '--dry']);
      if (shardFiles(out).length > 0) { picked = shard; break; }
    }
    assert.ok(picked, '三片都空？稳定哈希不可能把 6 个文件全丢掉');
    const { code, out } = runScript(dir, ['--shard', `${picked}/3`], { CONCERTO_SHARD_DURATIONS: 'off' });
    assert.equal(code, 0, out);
    assert.ok(out.includes(`shard ${picked}/3: `), `片号应该是 matrix 的 ${picked}/3：${out}`);
    assert.match(out, /shard \d+\/3: [\d.]+s \(limit \d+s, headroom -?[\d.]+s = -?[\d.]+%\) — PASS/, out);
    assert.doesNotMatch(out, /shard 1\/1:/, `--shard 模式打成了本进程片号：${out}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/*
 * 预估余量：估值不可信时必须**不吵**（#378 二审 MEDIUM）。新 clone 第一次裸跑只有过期种子，
 * 138/162 个文件按中位数 25s 摊，估出最慢片 ~1850s → 7.5%，而同一场景实测 1327.9s → 33.6%。
 * 默认值本来就是为了「第一跑」才调宽的，那条告警恰在那一次误报 —— 所以冷启动只提示，不 warn。
 */
test('预估余量：冷启动（无 cache / 种子覆盖不过半）只提示，不发 warn', () => {
  // 场景一：种子只有 1 条、无 cache，估值 92s 对默认上限 2000s 只有 4.6% 覆盖率 —— 按定义不可信。
  const draft = makeProject({ files: ['a.test.mjs'], seed: JSON.stringify({ 'test/a.test.mjs': 92 }) });
  // 场景二：照搬线上误报形状 —— 74 个文件只有 2 条种子（74 × 25s = 1850s），贴着默认 2000s 上限 = 7.5%。
  const many = Array.from({ length: 74 }, (_, index) => "p" + index + ".test.mjs");
  const stale = makeProject({
    files: many,
    seed: JSON.stringify({ 'test/p0.test.mjs': 25, 'test/p1.test.mjs': 25 }),
  });
  try {
    const one = runScript(draft, ['--dry'], { CONCERTO_TEST_SHARDS: '1', CONCERTO_TEST_SHARD_TIMEOUT_MS: '100000' });
    assert.doesNotMatch(one.out, /余量仅/, `冷启动不该 warn：${one.out}`);
    assert.match(one.out, /\[shard\] 首次运行：按种子估值最慢片 92s（8\.0%），跑完会用实测复核/, one.out);

    const tight = runScript(stale, ['--dry'], { CONCERTO_TEST_SHARDS: '1' });   // 默认 2000s 上限
    assert.doesNotMatch(tight.out, /余量仅/, `过期种子估出 7.5% 就吵 = 线上那次误报：${tight.out}`);
    assert.match(tight.out, /\[shard\] 首次运行：按种子估值最慢片 1850s（7\.5%）/, tight.out);
  } finally {
    rmSync(draft, { recursive: true, force: true });
    rmSync(stale, { recursive: true, force: true });
  }
});

/*
 * 同一判据的另一半：估值**可信**时（种子覆盖过半 + 有本地实测 cache）<20% 还是要 warn。
 * 用 --dry + 两层表造确定的低余量（92s / 100s = 8.0%），不靠真实耗时抖动，顺带钉住百分比算术。
 */
test('预估余量：估值可信时 < 20% 才 warn', () => {
  // 可信 = 种子覆盖过半 + 有本地实测 cache，两层都要给（只给种子就是上一个用例的冷启动形状）。
  const seed = JSON.stringify({ 'test/a.test.mjs': 92 });
  const dir = makeProject({ files: ['a.test.mjs'], seed, cache: seed });
  try {
    const tight = runScript(dir, ['--dry'], { CONCERTO_TEST_SHARDS: '1', CONCERTO_TEST_SHARD_TIMEOUT_MS: '100000' });
    assert.match(tight.out, /\[shard\] 余量仅 8\.0%（预估最慢片 92s \/ limit 100s \/ 估值）/, tight.out);
    const roomy = runScript(dir, ['--dry'], { CONCERTO_TEST_SHARDS: '1', CONCERTO_TEST_SHARD_TIMEOUT_MS: '900000' });
    assert.doesNotMatch(roomy.out, /余量仅/, roomy.out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/*
 * 跑完按实测判的那条（#378 二审 LOW 1）：整段删掉它上面的用例全绿，说明这条告警此前无人守护。
 *
 * 但 fixture 里绝不能把「本机启动多快」写死 —— 这是 #390 判反了方向、#392 修正的地方。
 * 一段分片的墙钟是 `base + 睡眠`（base = 脚本 + node --test 冷启），判据是 `(limit - used)/limit < 20%`
 * 才报，于是报不报只取决于 base/limit，跟睡眠本身没关系。实测（同一台机、同一份 300ms 睡眠文件，
 * 只改上限）：500ms → -10.0% 报、1000ms → 43.7% 不报、2000ms → 73.0% 不报。
 * 边界是 limit = base / 0.2 = 1.5s（本机 base≈0.3s）：旧 fixture 给 500ms，等于把边界钉在 base=100ms 上，
 * 于是**启动越快越容易红**（Linux CI 热容器 node --test 冷启 40–80ms 几乎恒红），慢机器反而是唯一绿的那档。
 * 所以「慢 runner 把 node 启动压死」是反的；#390 把预算抬到 7200/8000 只是把边界挪到 base=1600ms
 * （本机 7.1% 勉强过），机器依赖没消掉，还让这条检查白跑 7.5s。
 *
 * #392 起两半都从**本机实测的启动地板**推出来，但 #442 之后睡眠与上限各自换了依据：
 *   base  = 空壳文件跑一次（脚本 + node --test 冷启），既是「启动免费」的实价，也顺手当「余量充足」对照组；
 *   睡眠  = max(SLEEP_MULTIPLE × base, MIN_SLEEP_MS)（#442 给睡眠加了下限 1000ms，见下）；
 *   上限  = ceil(D × LIMIT_SAFETY) + PARSE_TICK_MS，D = 同一次实测耗时（#442 换掉的正是这里：不再拿 base + 睡眠推算）。
 * 8 倍是容差解出来的不是手感：判据要报得成立需 used > 0.8 × limit，即 0.12 × 睡眠 + base' > 0.88 × base，
 * 取 base' 最坏 = base/3（冷启动地板比热跑贵 3 倍）解得 睡眠 > 4.6 × base；8 × 留一倍余量，最坏 15.9% 仍在线内。
 * 但 8 × base 在快机器上撑不住抖动，所以睡眠另有 MIN_SLEEP_MS = 1000 兜底：它现在负责「墙钟远大于
 *   ±100ms 抖动与 0.1s 打印格」，容差带宽改由实测 D 决定（见下「余量不是常数」）。
 * 机器快 10 倍（base 0.3→0.03s）：自证行只印到 0.1s，0.03s 读成 `0.0s`，靠 PARSE_FLOOR_MS 落回 50ms
 *   尺度 —— 睡眠 = max(8 × 50, 1000) = 1000ms，D ≈ 1.03–1.05s，紧上限 = ceil(1.1D) + 100 ≈ 1.24–1.26s
 *   → 余量 ≈ 16% 照样报，墙钟 1.3s 量级。解析层不许留「机器越快越红」的口子（#392 审校中①）。
 * 机器慢 10 倍（base→3s）：睡眠 24s、D ≈ 27s、上限 ≈ 29.8s → 9% 照样报，代价是这条检查慢到 30s。
 * 判据与机器速度无关，代价可预测。
 *
 * #442（第三次，同一个用例第三次拦 CI）：根因不是读数，是**上限该按谁算**。
 * 此前上限取 `1.1 × (另一次运行的启动地板 + 睡眠)` —— base 来自 floor 项目那次运行，共享 runner 上
 * 同一 fixture 的第二次运行冷启比第一次慢一倍是常态，于是两次运行之间的方差全被算进上限：
 * 实际耗时 > 1.1 × 地板推算值 → 分片被自己的上限砍掉 → `assert.equal(tight.code, 0)` 红（PR #130 / CI `shard (2)`）。
 * 现在上限按**同一次实测**算：先宽档跑同一 fixture，从自证行读本次真实耗时 D，再 `tight = ceil(D × 1.1)`
 * （加一格解析容差）跑第二遍；同一机器、同一时刻、同一份 fixture，跨运行方差项消失。
 * 上限还**每次重试都按上一次的实测重算**（静态一次测量追不上跑动中变化的负载），最多 3 次重试：
 * 被上限砍掉、或跑太快没触发告警，都算「没拿到证据」再来一次，全耗尽才红，失败信息带每次实测值。
 * 睡眠取 `SLEEP_MULTIPLE × 地板` 并且不低于 MIN_SLEEP_MS：它现在只负责让墙钟远大于绝对抖动（±100ms 级）
 * 与打印格（0.1s），好让「第二次比第一次快/慢多少」落进 `0.88D – 1.1D` 这条带子里。
 */
const SLEEP_MULTIPLE = 8;      // 睡眠 / 启动地板：老口径的解（4.6）留作下限；现在主要靠 MIN_SLEEP_MS 压抖动
const MIN_SLEEP_MS = 1000;     // 睡眠下限：#442 后墙钟 D 决定容差带宽（0.22D），D 太小则带子撑不住 ±100ms 抖动
const LIMIT_SAFETY = 1.1;      // 紧上限 / 实测耗时 D：只保证不被超时砍掉，不参与判据（余量 = (0.1D+100)/(1.1D+100)，D 大趋近 9%）
const ROOMY_MULTIPLE = 4;      // 宽上限 = ROOMY_MULTIPLE × (地板 + 睡眠) → 余量 75%，用来钉「充足时不误报」
const PARSE_FLOOR_MS = 50;     // 自证行只印到 0.1s，回读不到地板时按 50ms 兜底（见用例内推导）
const PARSE_TICK_MS = 100;     // 自证行耗时是 `toFixed(1)`（0.1s 一格，最多印小 50ms），回读比对整格容差
const TIGHT_ATTEMPTS = 4;      // 紧档最多 3 次重试（含首次共 4 次）：负载在跑的过程中变化时靠重试收敛

/*
 * 回读自证行的**耗时**（`scripts/run-tests-sharded.mjs` 用 `toFixed(1)` 印）与睡眠时长比对，必须带量化容差。
 * 裸 `>` 比 `sleepMs` 等于留零余量（#392 审校中①残余）：地板档 `sleepMs = 8 × 50 = 400` 时真机
 * `used ≈ base' + 400 < 450ms` 印成 `0.4s`（`400 > 400` 假），base 落在 50–55ms 舍入边界同样假红
 * （`sleepMs = 424`、`used = 434ms` 也印 `0.4s`）—— 正是这条地板要救的那档机器。
 * 容差取一整格：真跑了则 `used ≥ sleepMs`，最多被骗小 50ms；「睡眠没跑起来」仍抓得住（那时只剩启动地板，
 * 印 0.0–0.2s，离 `sleepMs - 100 ≥ 300` 差得远）。
 */
function assertSleptEnough(printedSeconds, sleepMs) {
  return Number(printedSeconds) * 1000 >= sleepMs - PARSE_TICK_MS;
}

/** 读自证行里这一片的实测耗时（毫秒）；格式变了就返回 null，由调用方 assert 出原文。 */
function shardUsedMs(out) {
  const line = /^shard \d+\/\d+: ([\d.]+)s \(limit/m.exec(out);
  return line ? Math.round(Number(line[1]) * 1000) : null;
}

test('自证行耗时回读：地板档与 50–55ms 舍入边界不再假红，睡眠没跑仍红', () => {
  assert.equal(assertSleptEnough('0.4', 400), true, '地板档 baseMs=50 → 睡 400ms，印 0.4s');
  assert.equal(assertSleptEnough('0.4', 424), true, 'base=53 → 睡 424ms 也印 0.4s（舍入边界）');
  assert.equal(assertSleptEnough('0.8', 800), true, 'base=100 → 睡 800ms');
  assert.equal(assertSleptEnough('1.0', 900), true, 'base=113 → 睡 904ms');
  assert.equal(assertSleptEnough('0.0', 400), false, '睡眠没跑起来（只剩启动地板）必须红');
  assert.equal(assertSleptEnough('0.3', 800), false, '慢机上没睡：0.3s 远小于 800ms');
});

test('实测余量：充足时不误报、不足时必报，且判据不吃本机启动速度', () => {
  const floor = makeProject({ files: ['base.test.mjs'] });   // 只有启动地板，余量 ~99%
  const dir = makeProject({ files: [] });
  try {
    const roomy = runScript(floor, [], { CONCERTO_TEST_SHARDS: '1', CONCERTO_TEST_SHARD_TIMEOUT_MS: '30000' });
    assert.equal(roomy.code, 0, roomy.out);
    assert.doesNotMatch(roomy.out, /余量仅/, `余量 99% 还报：${roomy.out}`);
    // 自证行是给人看的，按 `toFixed(1)` 量化：地板 < 50ms 时读成 `0.0s`（ubuntu runner 的
    // node --test 冷启正好在 40–60ms 这条线上），不兜就整条用例在快机器上变假红（#392 审校中①）。
    // 读不到地板就退到 PARSE_FLOOR_MS：可退是因为它只决定睡眠/上限的**尺度**，判据看的是比例 ——
    // 地板取 50ms 时任何 base ≤ 50ms 的真机都落同一档：睡眠被 MIN_SLEEP_MS 顶成 1000ms，
    // 余量 = (0.1D+100)/(1.1D+100) → base=50（D≈1050）16.3%、base→0（D≈1000）16.7%，都 < 20%。
    const line = /^shard 1\/1: ([\d.]+)s \(limit/m.exec(roomy.out);
    assert.ok(line, `自证行读不到（格式变了？）：${roomy.out}`);
    const baseMs = Math.max(Math.round(Number(line[1]) * 1000), PARSE_FLOOR_MS);

    const sleepMs = Math.max(baseMs * SLEEP_MULTIPLE, MIN_SLEEP_MS);
    writeFileSync(join(dir, 'test', 'slow.test.mjs'),
      `import test from 'node:test';\ntest('slow', async () => { await new Promise((r) => setTimeout(r, ${sleepMs})); });\n`);

    // 方向二先跑（#442）：同一份重文件、上限放宽到 4 倍 —— 余量 ~75%，一行都不许报（防「总是报」的退化），
    // 同时把**本次真实耗时 D** 交出来，紧档的上限就从 D 算，不再拿另一次运行的启动地板推。
    const wideLimitMs = Math.ceil((baseMs + sleepMs) * ROOMY_MULTIPLE);
    const wide = runScript(dir, [], { CONCERTO_TEST_SHARDS: '1', CONCERTO_TEST_SHARD_TIMEOUT_MS: String(wideLimitMs) });
    assert.equal(wide.code, 0, wide.out);
    assert.doesNotMatch(wide.out, /余量仅/, `余量 75% 还报：${wide.out}`);
    const self = /shard 1\/1: [\d.]+s \(limit [\d.]+s, headroom -?[\d.]+s = (-?[\d.]+)%\)/.exec(wide.out);
    assert.ok(self && Number(self[1]) > 50, `宽上限下的自证行余量不对（${self?.[1]}%）：${wide.out}`);
    const measuredMs = shardUsedMs(wide.out);
    assert.ok(measuredMs && measuredMs >= sleepMs,
      `宽档自证行读不到实测耗时（${measuredMs}ms）或比睡眠 ${sleepMs}ms 还短：${wide.out}`);

    /*
     * 方向一：余量不足 —— 上限只比**实测耗时**高 10%，吃掉 90% 就必须报。
     * 上限不只从宽档那一次来，而是**每次重试都按上一次的实测重算**（#442）：负载可能在跑的过程中变化
     * （CI 上别的 job 起来/退掉），一次静态测量追不上渐变 —— 第二次比第一次慢 20% 就足以把分片砍掉。
     * 被砍（code≠0）时上限偏小、跑太快没告警（余量 ≥20%）时上限偏大，两种都按上一次的实测值重算，直到落进 [0, 20%)。
     * 余量**不是常数**：`limit = ceil(1.1D) + PARSE_TICK_MS` 时余量 = (0.1D + 100)/(1.1D + 100) —— D 越大越接近 9%
     * （27s 档 ≈ 9%），小 D 档被那 100ms 加项抬高：地板档 1s 级 ≈ 16%，D = 1.9s 实测 15.8%。
     * 重试用尽还拿不到就红，失败信息带每次的上限、实测耗时与告警百分比。
     */
    let tightLimitMs = Math.ceil(measuredMs * LIMIT_SAFETY) + PARSE_TICK_MS;
    const attempts = [];
    let tight = null;
    let hit = null;
    for (let attempt = 1; attempt <= TIGHT_ATTEMPTS; attempt += 1) {
      const run = runScript(dir, [], { CONCERTO_TEST_SHARDS: '1', CONCERTO_TEST_SHARD_TIMEOUT_MS: String(tightLimitMs) });
      const warned = /\[shard\] 余量仅 (-?[\d.]+)%（shard 1\/1 耗时 ([\d.]+)s \/ limit ([\d.]+)s \/ 实测）/.exec(run.out);
      const usedMs = shardUsedMs(run.out);
      attempts.push(`第 ${attempt} 次：limit ${tightLimitMs}ms，code=${run.code}，耗时 ${usedMs}ms，`
        + `告警 ${warned ? `${warned[1]}%` : '无'}`);
      tight = run;
      // 只认「按实测算的 20% 线」这一条路：被砍（code≠0 / 余量 ≤0）与没报（余量 ≥20%）都不算证据。
      if (run.code === 0 && warned && Number(warned[1]) > 0 && Number(warned[1]) < 20
        && assertSleptEnough(warned[2], sleepMs)) {
        hit = warned; break;
      }
      if (usedMs) tightLimitMs = Math.ceil(usedMs * LIMIT_SAFETY) + PARSE_TICK_MS;
    }
    assert.ok(hit, `紧档跑了 ${TIGHT_ATTEMPTS} 次都没拿到「按实测 20% 线」的告警（${attempts.join('；')}）：${tight.out}`);
  } finally {
    rmSync(floor, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

/*
 * 可信度的分子（#384）：判的是**本地实测缓存**覆盖多少文件，不是种子表也不是合并表的大小。
 * 旧式 `seedCount * 2 >= files.length` 把分子钉死在种子表规模上 —— 种子随仓库走、本仓恒 24 条，
 * 48 < 162 永远不成立，于是 162 个文件全量注满 cache 也照打「首次运行」，那条预估告警是死分支。
 * 这里造出「种子只有 1 条、cache 覆盖全部 6 个文件」的形状：旧式判不可信（2 < 6），新式判可信（6 >= 3）。
 */
test('预估可信度按实测缓存覆盖判：cache 注满就算种子很少也可信', () => {
  const names = Array.from({ length: 6 }, (_, index) => `t${index}.test.mjs`);
  const seed = JSON.stringify({ 'test/t0.test.mjs': 92 });
  // cache 覆盖全部 6 个文件 = 本地实测把表补满，种子那 1 条被覆盖，合并表 6 条。
  const cache = JSON.stringify(Object.fromEntries(names.map((name) => [`test/${name}`, 92])));
  const full = makeProject({ files: names, seed, cache });
  const cold = makeProject({ files: names, seed });          // 同一形状的冷启动（无 cache），仍降级
  try {
    // 6 x 92s 装 3 片 → 最慢片 184s；上限压到 200s → 余量 8.0%，必须 warn。
    const env = { CONCERTO_TEST_SHARDS: '3', CONCERTO_TEST_SHARD_TIMEOUT_MS: '200000' };
    const trusted = runScript(full, ['--dry'], env);
    assert.doesNotMatch(trusted.out, /首次运行/, `cache 已注满还按不可信降级（分子用了种子规模）：${trusted.out}`);
    assert.match(trusted.out, /\[shard\] 余量仅 8\.0%（预估最慢片 184s \/ limit 200s \/ 估值）/, trusted.out);

    // 冷启动降级语义保留：cache 为 0 时估值仍只提示一行，绝不 warn。
    const draft = runScript(cold, ['--dry'], env);
    assert.doesNotMatch(draft.out, /余量仅/, `冷启动不该 warn：${draft.out}`);
    assert.match(draft.out, /\[shard\] 首次运行：按种子估值最慢片 184s（8\.0%），跑完会用实测复核/, draft.out);
  } finally {
    rmSync(full, { recursive: true, force: true });
    rmSync(cold, { recursive: true, force: true });
  }
});

/*
 * 分子只数**实测层**的另一半（#384 三审）：种子一旦扩到过半，只要 1 条 cache 就能把整份过期先验
 * 顶成「可信」—— 合并表当分子时 6 >= 3 成立，于是 #378 要防的那条「过期种子喊 7.5%」原样回来。
 * 形状：6 个文件种子全覆盖（合并表 6 条），cache 只有 1 条（实测覆盖 1/6）→ 必须仍走「首次运行」。
 */
test('可信度只数实测缓存：种子覆盖 100% + cache 只有 1 条仍须降级', () => {
  const names = Array.from({ length: 6 }, (_, index) => `s${index}.test.mjs`);
  const seed = JSON.stringify(Object.fromEntries(names.map((name) => [`test/${name}`, 92])));
  const cache = JSON.stringify({ 'test/s0.test.mjs': 92 });
  const dir = makeProject({ files: names, seed, cache });
  try {
    // 6 x 92s 装 3 片 → 最慢片 184s；上限压到 200s → 若被判可信就会喊 8.0%。
    const { out } = runScript(dir, ['--dry'], { CONCERTO_TEST_SHARDS: '3', CONCERTO_TEST_SHARD_TIMEOUT_MS: '200000' });
    assert.match(out, /耗时来源：seed 6 条 \/ cache 1 条（cache 优先逐文件合并）→ 合并 6 条/, out);
    assert.doesNotMatch(out, /余量仅/, `种子过半 + 1 条 cache 被当成可信（过期先验顶替实测）：${out}`);
    assert.match(out, /\[shard\] 实测缓存只覆盖 1\/6 个文件：/, out);   // 文案要说清是缓存不足，不是「首次运行」
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/*
 * 默认值的回归守护（#384）：`DEFAULT_TIMEOUT_MS` 是「片数 x 每片上限」那一对里的另一半，
 * 改回 900_000（原 bug 的取值）会让裸 `npm test` 每片被砍。此前没有任何用例看它 —— #378 三审把
 * 默认改回 900_000，13/13 照样全绿。
 *
 * 基准取**整仓实测最慢片**，不是种子合成小项目：`test/shard-durations.json` 只有 24 条重货，
 * 拿它们当 test 目录跑出来的是「重货下界」700s，×1.4 = 980s —— 那个下限会让 1_000_000 也过关，
 * 而整仓 162 个文件的第一跑实测最慢片是 1327.9s（1327.9 × 1.4 = 1859s）。所以基准写成**实测常量**，
 * 出处 `changelog.d/378.md`：3 片 `1327.9 / 631.1 / 667.6s`、6 片最慢 1092.7s（2026-12-28 同一台机器）。
 * 换机器 / 测试集明显变重后要重测并更新这张表，否则这条守的是一个过期的事实。
 * 已知上限：它只保证「第一跑」够用，不证明预热后（实测 892s）也够 —— 那一档由跑完的自证行守。
 */
test('默认超时守护：DEFAULT_TIMEOUT_MS >= 整仓实测最慢片 x 1.4（改回 900_000 或 1_000_000 必红）', () => {
  // 实测最慢片（秒），按脚本默认片数取。改 DEFAULT_SHARDS 会移动基准 —— 新片数没实测值就红，
  // 逼你补一行实测（不然这条会拿 3 片的 1327.9 去衡量 6 片的运行，守错对象）。
  const MEASURED_SLOWEST_SHARD_S = { 3: 1327.9, 6: 1092.7 };
  const src = readFileSync(SCRIPT, 'utf8');
  const shardsDecl = /const DEFAULT_SHARDS = (\d+)/.exec(src);
  assert.ok(shardsDecl, '脚本里找不到 DEFAULT_SHARDS 的字面声明');
  const shards = Number(shardsDecl[1]);
  const slowest = MEASURED_SLOWEST_SHARD_S[shards];
  assert.ok(slowest, `DEFAULT_SHARDS=${shards} 没有实测最慢片基准：先跑一遍整仓 3/6 片把实测填进 MEASURED_SLOWEST_SHARD_S`);
  const declared = /const DEFAULT_TIMEOUT_MS = ([\d_]+)/.exec(src);
  assert.ok(declared, '脚本里找不到 DEFAULT_TIMEOUT_MS 的字面声明');
  const defaultMs = Number(declared[1].replace(/_/g, ''));
  assert.ok(defaultMs >= slowest * 1000 * 1.4,
    `默认上限 ${defaultMs}ms 撑不住整仓实测最慢片 ${slowest}s x 1.4（= ${(slowest * 1400).toFixed(0)}ms）：`
    + '改小默认值前先看 scripts/run-tests-sharded.mjs 文件头那对「片数 x 超时」的取舍依据');
});

/*
 * 分子与分母必须是**同一个集合**（#384 审校 LOW 1）：`table` 是「cache 覆盖 seed」的合并表，
 * 它含 cache 里**已删除文件**的历史键（脚本不清理，文件删了键还在），拿 `table.size` 当分子就等于
 * 用「库里攒过的所有键」去比「本仓现在的文件数」—— 陈旧键能把覆盖数抬到可信，把 #384 刚修掉的
 * 误报重新引回来。审校实测的形状：6 个真实文件、cache 6 条全指向 GONE*.test.mjs、seed 只有 1 条
 * 真文件 → 合并 7 条 ≥ 3 判可信（错），真实覆盖只有 1/6。
 */
test('可信度分子与分母同集合：cache 里的已删除键不得抬高覆盖（陈旧键）', () => {
  const names = Array.from({ length: 6 }, (_, index) => `g${index}.test.mjs`);
  const seed = JSON.stringify({ 'test/g0.test.mjs': 92 });
  const cache = JSON.stringify(Object.fromEntries(
    Array.from({ length: 6 }, (_, index) => [`test/GONE${index}.test.mjs`, 92]),
  ));
  const dir = makeProject({ files: names, seed, cache });
  try {
    const { out } = runScript(dir, ['--dry'], { CONCERTO_TEST_SHARDS: '3', CONCERTO_TEST_SHARD_TIMEOUT_MS: '200000' });
    // 合并表里确实有 7 条（1 条真文件 + 6 条陈旧键）—— 分母仍是 6 个文件，覆盖率只能算 1/6。
    assert.match(out, /耗时来源：seed 1 条 \/ cache 6 条（cache 优先逐文件合并）→ 合并 7 条/, out);
    assert.doesNotMatch(out, /余量仅/, `陈旧键把覆盖抬成可信（分子含已删除文件）：${out}`);
    assert.match(out, /\[shard\] 实测缓存只覆盖 0\/6 个文件：/, out);   // 陈旧键不算覆盖，但 cache 表在 → 不是「首次运行」
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/*
 * 分片模式的可信度（#385）：`CACHE_COVERAGE_TRUST_RATIO = 0.5` 是按**整仓**定的，而 `--shard N/M`
 * 在分片选择那一步就把 `files` 过滤成了本片 —— 本地预热后本片常常全命中，同一棵树跑单片反而比全量更早
 * 判「可信」，再拿本片估值去对整仓上限喊出负数余量（线上形状：cache 覆盖 30/162，`--shard 1/6` 打
 * 「余量仅 -38.0%（预估最慢片 2760s / limit 2000s / 估值）」）。单片样本不足，任何比例都不可靠，
 * 所以分片模式一律降级，结论只由跑完的实测给。
 * 造法：6 个文件 cache 全命中。全量：6 × 46s = 276s 对 50s 上限 → 判可信必 warn；
 * 单片：1–3 个文件 = 46–138s，余量同样 < 20% —— 若还按 0.5 判就会 warn，新口径只提示。
 * 变异实验：把 `estimateTrusted` 里的 `!shardSelect` 去掉（分片也按 0.5 判）→ 该用例红。
 */
test('--shard 模式一律降级：本片缓存全命中也不按整仓 0.5 判可信', () => {
  const names = Array.from({ length: 6 }, (_, index) => `q${index}.test.mjs`);
  const cache = JSON.stringify(Object.fromEntries(names.map((name) => [`test/${name}`, 46])));
  const dir = makeProject({ files: names, cache });
  const env = { CONCERTO_TEST_SHARD_TIMEOUT_MS: '50000' };
  try {
    // 同一棵树、同一个上限：全量判可信（276s vs 50s 上限）必须 warn —— 这证明降级是分片模式带来的。
    const full = runScript(dir, ['--dry'], { ...env, CONCERTO_TEST_SHARDS: '1' });
    assert.match(full.out, /\[shard\] 余量仅 -452\.0%（预估最慢片 276s \/ limit 50s \/ 估值）/, full.out);

    let picked = null;
    for (const shard of [1, 2, 3]) {
      const { out } = runScript(dir, ['--shard', `${shard}/3`, '--dry'], env);
      if (shardFiles(out).length > 0) { picked = { shard, out }; break; }
    }
    assert.ok(picked, '三片都空？稳定哈希不可能把 6 个文件全丢掉');
    assert.doesNotMatch(picked.out, /余量仅/, `分片模式还按整仓 0.5 判可信：${picked.out}`);
    const line = /\[shard\] 分片模式不判预估余量（覆盖率阈值按整仓定）：按耗时表估值最慢片 ([\d.]+)s（(-?[\d.]+)%），跑完会用实测复核/.exec(picked.out);
    assert.ok(line, `分片模式没打降级提示：${picked.out}`);
    // 自证这条用例真能咬人：本片估值若被当成可信就会 warn（余量 < 20%），不是「反正也不紧」。
    assert.ok(Number(line[2]) < 20, `本片估值余量 ${line[2]}% 不紧，这条用例失去判别力：${picked.out}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
