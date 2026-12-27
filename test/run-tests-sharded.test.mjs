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
