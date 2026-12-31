// #476（E2）：计数型断言的正控闸 —— assertProbe / runner 计数 / probeScan / 合并回执提示。
import './helpers/coordinate-home.mjs'; // 必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertProbe } from '../lib/test-probe.js';
import { probeSnapshot, resetSpawnProbe, runCommand } from '../lib/runner.js';
import { parseProbeAudit } from '../lib/concerto-review-parse.js';
import { probeScanText, formatProbeScan, probeScanRepo } from '../lib/review.js';
import { buildReviewPrompt } from '../lib/concerto-review.js';
import { mergeWorkspace as rawMergeWorkspace } from '../lib/concerto-dispatch.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
import { gitDouble } from './git-double.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });

function fakeProbe() {
  let n = 0;
  return { probe: { reset: () => { n = 0; }, read: () => n }, bump: (k = 1) => { n += k; }, set: (v) => { n = v; } };
}

// C1/C9：正常路径返回 {control, cases}；期望不符抛 PROBE_MISMATCH（带期望/实得/正控读数）。
test('assertProbe：正控 + case 期望不符抛 PROBE_MISMATCH，报文带期望/实得/正控读数', async () => {
  const { probe, bump } = fakeProbe();
  const ok = await assertProbe('demo', probe, {
    control: () => bump(2),
    cases: [{ label: '零事件', run: () => {}, expect: 0 }],
  });
  assert.equal(ok.control, 2);
  assert.deepEqual(ok.cases, [{ label: '零事件', expect: 0, actual: 0 }]);

  let caught = null;
  try {
    await assertProbe('demo', probe, {
      control: () => bump(1),
      cases: [{ label: '故意写错', run: () => bump(2), expect: 0 }],
    });
  } catch (error) { caught = error; }
  assert.equal(caught?.code, 'PROBE_MISMATCH');
  assert.match(caught.message, /期望 0/);
  assert.match(caught.message, /实得 2/);
  assert.match(caught.message, /正控读数 1/);
});

// C2：正控读数为 0（探针没接上被测代码）→ INSTRUMENT_DEAD，报文点明先修正控、不要改期望值。
test('assertProbe：死探针（正控读数为 0）抛 INSTRUMENT_DEAD，不按期望值放行', async () => {
  const dead = { reset: () => {}, read: () => 0 };
  let caught = null;
  try {
    await assertProbe('dead', dead, { control: () => {}, cases: [{ label: 'x', run: () => {}, expect: 0 }] });
  } catch (error) { caught = error; }
  assert.equal(caught?.code, 'INSTRUMENT_DEAD');
  assert.match(caught.message, /先修正控/);
});

// C2：嵌套调用 assertProbe → PROBE_REENTRANT（同一把进程级探针不许重入）。
test('assertProbe：嵌套调用抛 PROBE_REENTRANT', async () => {
  const { probe, bump } = fakeProbe();
  let caught = null;
  await assertProbe('outer', probe, {
    control: async () => {
      bump(1);
      try {
        await assertProbe('inner', probe, { control: () => bump(1), cases: [{ label: 'x', run: () => {}, expect: 0 }] });
      } catch (error) { caught = error; }
    },
    cases: [{ label: '外层照常通过', run: () => {}, expect: 0 }],
  });
  assert.equal(caught?.code, 'PROBE_REENTRANT');
});

// C7：read() 不是数字（比如返回字符串 / 布尔）→ BAD_PROBE。
test('assertProbe：read() 返回非数字抛 BAD_PROBE（只认计数，不认状态）', async () => {
  const bad = { reset: () => {}, read: () => '0' };
  let caught = null;
  try {
    await assertProbe('bad', bad, { control: () => {}, cases: [{ label: 'x', run: () => {}, expect: 0 }] });
  } catch (error) { caught = error; }
  assert.equal(caught?.code, 'BAD_PROBE');
});

// C11：失败之后同一探针还能继续用（锁在 finally 释放）+ env 复原（原来没设就删掉，原来有值就还回去）。
test('assertProbe：一个 case 失败后能自愈，env 复原（原来未设 / 原来有值）', async () => {
  const { probe, bump } = fakeProbe();
  const prev = process.env.CONCERTO_GIT_SPAWN_TRACE;
  delete process.env.CONCERTO_GIT_SPAWN_TRACE;
  try {
    await assertProbe('fails', probe, {
      control: () => bump(1),
      cases: [{ label: 'fail', run: () => bump(2), expect: 0 }],
    }).catch(() => {});
    assert.equal('CONCERTO_GIT_SPAWN_TRACE' in process.env, false, '原来未设 → 失败路径也必须删掉');
    const again = await assertProbe('after-failure', probe, {
      control: () => bump(1),
      cases: [{ label: 'ok', run: () => {}, expect: 0 }],
    });
    assert.equal(again.control, 1, '失败后锁必须已释放');
    assert.equal(probe.read(), 0, 'finally 里探针已复位');

    process.env.CONCERTO_GIT_SPAWN_TRACE = 'keep-me';
    await assertProbe('keeps-env', probe, { control: () => bump(1), cases: [{ label: 'ok', run: () => {}, expect: 0 }] });
    assert.equal(process.env.CONCERTO_GIT_SPAWN_TRACE, 'keep-me', '原来有值要还回去');
  } finally {
    if (prev === undefined) delete process.env.CONCERTO_GIT_SPAWN_TRACE;
    else process.env.CONCERTO_GIT_SPAWN_TRACE = prev;
  }
});

// C4/C9：runner 唯一口径计数 —— 不设 env 不计；设 env 记 1；reset 后归 0；probeSnapshot 形状 {spawns}。
test('runner 计数：不设 CONCERTO_GIT_SPAWN_TRACE 不累加，设了记 1，reset 归零', async () => {
  const prev = process.env.CONCERTO_GIT_SPAWN_TRACE;
  delete process.env.CONCERTO_GIT_SPAWN_TRACE;
  try {
    resetSpawnProbe();
    for (let i = 0; i < 3; i += 1) await runCommand([process.execPath, '-e', '0']);
    assert.deepEqual(probeSnapshot(), { spawns: 0 });

    process.env.CONCERTO_GIT_SPAWN_TRACE = '1';
    resetSpawnProbe();
    await runCommand([process.execPath, '-e', '0']);
    assert.equal(probeSnapshot().spawns, 1);
    resetSpawnProbe();
    assert.equal(probeSnapshot().spawns, 0);
  } finally {
    if (prev === undefined) delete process.env.CONCERTO_GIT_SPAWN_TRACE;
    else process.env.CONCERTO_GIT_SPAWN_TRACE = prev;
  }
});

// C3：gitSpawnCount 的累加只允许出现在 lib/runner.js。
test('静态扫：lib 下对 gitSpawnCount 的累加/赋值只命中 lib/runner.js', () => {
  const libDir = join(REPO_ROOT, 'lib');
  const hits = [];
  for (const name of readdirSync(libDir)) {
    if (!name.endsWith('.js')) continue;
    const text = readFileSync(join(libDir, name), 'utf8');
    for (const m of text.matchAll(/gitSpawnCount\s*(\+\+|--|\+=|-=|=)/g)) {
      hits.push({ file: `lib/${name}`, snippet: m[0] });
    }
  }
  assert.ok(hits.length > 0, '扫描本身必须扫到 runner 里的计数（否则规则失效）');
  assert.deepEqual([...new Set(hits.map((h) => h.file))], ['lib/runner.js'], JSON.stringify(hits));
});

// C5：probeScan 可疑清单 —— 12 条输入只列 10 条 + 总数；同文件有 assertProbe( 即豁免。
test('probeScan：12 条可疑只列 10 条且写出总数；有 assertProbe( 的文件豁免', () => {
  const suspicious = Array.from({ length: 12 }, (_, i) => `if (ghostCount === 0) ok${i}();`).join('\n');
  const hits = probeScanText('test/fake.test.mjs', suspicious);
  assert.equal(hits.length, 12);
  const out = formatProbeScan({ total: hits.length, items: hits });
  const bullets = out.split('\n').filter((l) => l.startsWith('- `test/fake.test.mjs:'));
  assert.equal(bullets.length, 10, '最多列 10 条');
  assert.match(out, /共 12 条/);

  assert.deepEqual(probeScanText('test/exempt.test.mjs', `spawnCount === 0;\nassertProbe('x', probe, {});`), []);
  assert.deepEqual(probeScanText('test/clean.test.mjs', 'const x = 1;\nif (count === 1) {}'), []);
});

// C10：parseProbeAudit 与 parseVerdict 同口径（最后一次出现、行首可带 > * _ - 前缀）。
test('parseProbeAudit：已核 / 无 / 前缀 / 取最后一次出现 / 无该行返 null', () => {
  assert.deepEqual(parseProbeAudit('PROBE-AUDIT: 无：本次没有计数型断言'), { kind: 'none', text: '无：本次没有计数型断言' });
  assert.equal(parseProbeAudit('> 已核：lib/x.js:10 有正控，control=3\n**PROBE-AUDIT: 已核：test/a.test.mjs:5 有正控，control=2**').kind, 'checked');
  assert.equal(parseProbeAudit('PROBE-AUDIT: 无\n后来补查\nPROBE-AUDIT: 已核：a.test.mjs:1 有正控，control=4').kind, 'checked');
  assert.equal(parseProbeAudit('前面是旧结论 PROBE-AUDIT: 已核 xxx 后头没说完\nPROBE-AUDIT: 无').kind, 'none');
  assert.equal(parseProbeAudit('没有这行'), null);
});

// C6：合并闸只提示不拒 —— PROBE-AUDIT 写「无」但副本里扫到可疑计数断言 → ok:true + 回执点名不一致。
test('合并闸：PROBE-AUDIT 写「无」但扫描有可疑 → 合并照常通过，回执含「审校自述与机器扫描不一致」', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-assert-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, 'wt');
  mkdirSync(join(wt, 'test'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }));
  writeFileSync(join(wt, 'package.json'), JSON.stringify({ scripts: {} }));
  writeFileSync(join(wt, 'test', 'ghost.test.mjs'), 'if (spawnCount <= 0) throw new Error("x");\n');
  const issue = {
    id: '476a', worktree: wt, write_scope: ['**'], status: 'REVIEW',
    review: { verdict: 'PASS', by: 'r1', at: new Date().toISOString(), report: 'PROBE-AUDIT: 无：本次没有计数型断言\nTEST-COVERAGE: executed=9/9' },
  };
  const res = await mergeWorkspace({ issue, dir, runCommand: gitDouble({ issueId: issue.id, dir }), skipAudit: true, skipTest: true });
  assert.equal(res.ok, true, `只提示不拒：${JSON.stringify(res)}`);
  assert.match(String(res.note ?? ''), /审校自述与机器扫描不一致/);
  assert.match(String(res.note ?? ''), /ghost\.test\.mjs/);
  const scan = await probeScanRepo(wt);
  assert.equal(scan.total, 1);
});

// C8：worktree demo 里的 patchIdOf 缓存段走 assertProbe —— 输出同时出现「正控」与「OK」。
test('worktree demo：patchIdOf 缓存段用 assertProbe，输出含 正控 与 OK', async () => {
  const res = await runCommand([process.execPath, 'lib/concerto-worktree.js'], { cwd: REPO_ROOT, timeoutMs: 180000 });
  assert.equal(res.code, 0, `worktree demo 失败：\n${res.stderr}\n${res.stdout}`);
  assert.match(res.stdout, /正控/);
  assert.match(res.stdout, /OK/);
});

// C10 联动：任务书里包含 PROBE-AUDIT 声明行与第 13 问。
test('buildReviewPrompt：含第 13 问与 PROBE-AUDIT 声明行', async () => {
  const prompt = await buildReviewPrompt({ dir: '.', issueId: '476', issue: {}, worktree: 'wt' });
  assert.match(prompt, /第 13 问/);
  assert.match(prompt, /PROBE-AUDIT: 已核/);
  assert.match(prompt, /PROBE-AUDIT: 无/);
});
