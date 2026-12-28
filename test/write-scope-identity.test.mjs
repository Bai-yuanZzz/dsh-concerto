// #396：写域（write_scope / folders）只能由主 Agent（根会话）改，且每次改动留痕。
//
// 为什么这是个洞（#393 实测）：写域是 `outside-write-scope` 判据的**判据范围**。实现者被拦下之后
// 自己 `code_op set write_scope=[...,那个文件]` 再合，就绿了 —— 台账里连一行写入方痕迹都没有，
// 是事后追认的。二审又抓到更狠的一层：写域有**四个**写入口（set / submit 的 prepareIssue /
// dispatch 的 recordLedger / 远端重放），只在 `set` 那一扇门上拦，换 `submit` 原样活着。
// 所以闸在台账的唯一落盘入口（`applyIssuePatch` 的 `writeScopeGate`），本文件的 ① ② 两条
// 就是「换一扇门再来」的反证。
// 反证映射：删掉 store 的 `writeScopeGate` 身份判断 ⇒ 第 1、2、①、② 条红；
// 删掉 `body.writeScopeAudit = …` 那一行 ⇒ 第 3、②、⑤ 条红；去掉 `MAX_WRITE_SCOPE_AUDIT` 的 slice ⇒ 条数上限那条红。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAction, writeScopeNotLanded } from '../lib/tools-concerto-set.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { recordLedger } from '../lib/concerto-dispatch-send.js';
import { JUDGE_INPUT_FIELDS, consumedWriteScope, deriveWriteScope, getIssue, judgeInputsOf } from '../lib/concerto-store.js';
import { checkDiff } from '../lib/constraint-engine.js';
import { scopesOfIssue } from '../lib/concerto-tool-gate.js';
import { markChild, unmarkChild } from '../lib/session-roles.js';
import { runCommand } from '../lib/runner.js';

const deps = { runCommand, resolveIssueDir: (d) => d, trackConcertoChild: () => {}, executorFor: () => null };

/** 根会话（主 Agent）：宿主会话头里没有父会话、也不是 subagent 派生。 */
const ROOT = { agent: { id: 'root-396', session: { header: { id: 'root-396', parentSession: null, origin: 'user' } } } };
/** 没登记过的子会话：会话头就够判出来了。 */
const CHILD = { agent: { id: 'child-396', session: { header: { id: 'child-396', parentSession: 'root-396', origin: 'subagent' } } } };

async function makeRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'i396-scope-id-'));
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { encoding: 'utf8' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'a@b.c'], { encoding: 'utf8' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'a'], { encoding: 'utf8' });
  await writeFile(join(dir, 'a.txt'), 'x\n');
  execFileSync('git', ['-C', dir, 'add', '-A'], { encoding: 'utf8' });
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'base'], { encoding: 'utf8' });
  // prepareIssue 有 git 闸：非 git 目录会被拒，所以上面先建仓
  const prepared = await prepareIssue({ dir, issue: { id: '3961', title: 't', body: '', folders: ['lib'] }, runCommand });
  assert.notEqual(prepared?.ok, false, `备单失败：${JSON.stringify(prepared)}`);
  return dir;
}

test('子会话（会话头是 subagent 派生）改 write_scope ⇒ 拒，台账一个字都不动', async () => {
  const dir = await makeRepo();
  try {
    const before = await getIssue(dir, '3961');
    assert.ok(before.write_scope.length, '前提：备单已派生写域');
    const out = await setAction({ deps, dir, exec: CHILD, args: { id: '3961', write_scope: ['**'] } });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'WRITE_SCOPE_IDENTITY_UNKNOWN');
    assert.doesNotMatch(out.report ?? '', /已更新/, '被拒就不许说已更新');
    const after = await getIssue(dir, '3961');
    assert.deepEqual(after.write_scope, before.write_scope, '写域必须原样留着');
    assert.equal(after.writeScopeAudit, undefined, '被拒的那笔不许留痕（留痕=假装改过）');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('已登记成 worker 的实现者会话同样被拒（#393 的真实路径），folders 也一样', async () => {
  const dir = await makeRepo();
  const worker = 'w-396-worker';
  try {
    markChild(worker, { role: 'worker', issue: '3961', repo: dir });
    const exec = { agent: { id: worker, session: { header: { id: worker, parentSession: 'root-396', origin: 'subagent' } } } };
    const before = await getIssue(dir, '3961');
    for (const args of [{ write_scope: ['**'] }, { folders: ['docs'] }]) {
      const out = await setAction({ deps, dir, exec, args: { id: '3961', ...args } });
      assert.equal(out.ok, false, JSON.stringify(out));
      assert.equal(out.code, 'WRITE_SCOPE_IDENTITY_UNKNOWN');
    }
    const after = await getIssue(dir, '3961');
    assert.deepEqual(after.write_scope, before.write_scope);
    assert.deepEqual(after.folders, before.folders);
  } finally {
    unmarkChild(worker, { issue: '3961' });
    await rm(dir, { recursive: true, force: true });
  }
});

test('根会话改 write_scope ⇒ 允许，且追加一条 writeScopeAudit（含 from / to / by / role）', async () => {
  const dir = await makeRepo();
  try {
    const before = await getIssue(dir, '3961');
    const out = await setAction({
      deps, dir, exec: ROOT,
      args: { id: '3961', write_scope: ['lib/**', 'docs/**'], writeScopeReason: '报告里新增了 docs 小节' },
    });
    assert.match(out.report ?? '', /已更新 issue #3961/, JSON.stringify(out));
    const row = await getIssue(dir, '3961');
    assert.deepEqual(row.write_scope, ['lib/**', 'docs/**'], '写域真落盘');
    const trail = row.writeScopeAudit;
    assert.equal(trail.length, 1, `第一次改动只该有一条留痕，实际 ${JSON.stringify(trail)}`);
    assert.equal(trail[0].by, 'root-396');
    assert.equal(trail[0].role, 'main');
    assert.ok(trail[0].at, '留痕要带时间');
    assert.deepEqual(trail[0].from, before.write_scope, 'from 是改前的生效写域');
    assert.deepEqual(trail[0].to, ['lib/**', 'docs/**'], 'to 是改后的生效写域');
    assert.equal(trail[0].reason, '报告里新增了 docs 小节');

    // 第二次改动追加、不覆盖历史
    await setAction({ deps, dir, exec: ROOT, args: { id: '3961', write_scope: ['lib/**'] } });
    const again = await getIssue(dir, '3961');
    assert.equal(again.writeScopeAudit.length, 2, '历史不许被覆盖');
    assert.deepEqual(again.writeScopeAudit[1].from, ['lib/**', 'docs/**']);
    assert.deepEqual(again.writeScopeAudit[1].to, ['lib/**']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('只给 folders（不改 write_scope）：folders 真落盘，留痕的 to 是派生后的生效写域', async () => {
  const dir = await makeRepo();
  try {
    const before = await getIssue(dir, '3961');
    const out = await setAction({ deps, dir, exec: ROOT, args: { id: '3961', folders: ['docs'] } });
    assert.match(out.report ?? '', /已更新 issue #3961/, JSON.stringify(out));
    const row = await getIssue(dir, '3961');
    assert.deepEqual(row.folders, ['docs'], 'folders 真落盘（不许「回执说更新了、字段没写」）');
    const last = row.writeScopeAudit.at(-1);
    assert.deepEqual(last.to, before.write_scope, '既有显式写域不被 folders 顶替，to 照实记生效值');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('字段没落盘就不许说已更新：逐字段核盘上那行（#396 报的现场）', () => {
  const patch = { write_scope: ['lib/**'], writeScopeAudit: [{ by: 'root-396', role: 'main' }] };
  assert.equal(writeScopeNotLanded({ patch, row: { write_scope: ['lib/**'], writeScopeAudit: patch.writeScopeAudit } }), '', '都落盘 ⇒ 可以说已更新');
  assert.equal(writeScopeNotLanded({ patch, row: { write_scope: ['docs/**'] } }), 'write_scope', '盘上还是老写域 ⇒ 不许说已更新');
  assert.equal(writeScopeNotLanded({ patch: { folders: ['docs'] }, row: { folders: ['lib'] } }), 'folders');
  assert.equal(writeScopeNotLanded({ patch, row: { write_scope: ['lib/**'] } }), 'writeScopeAudit', '改了却没留痕也算没落');
  assert.equal(writeScopeNotLanded({ patch, row: { write_scope: ['docs/**'] }, refused: true }), '', '状态守卫拒的那条路自己如实回报');
});

// #396 二审高危的反证：上一轮只给 `set` 加了闸，同一攻击链换 `submit` / `dispatch` 原样活着
// （审校实测：子会话 `submit write_scope=['lib/**','lib/evil.js']` 备单成功、台账真写进去、无留痕）。
// 这两条钉的就是「换一扇门再来」：闸在台账唯一落盘入口，所以每条门都拦得住。
test('换一扇门再来①：submit 的落账路径（prepareIssue）拦子会话扩写域，台账一字不动', async () => {
  const dir = await makeRepo();
  try {
    const before = await getIssue(dir, '3961');
    const evil = ['lib/**', 'lib/evil.js'];
    const out = await prepareIssue({
      dir, runCommand, agent: CHILD.agent,
      issue: { id: '3961', title: 't', body: '', folders: ['lib'], write_scope: evil },
    });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'WRITE_SCOPE_IDENTITY_UNKNOWN');
    const after = await getIssue(dir, '3961');
    assert.deepEqual(after.write_scope, before.write_scope, '写域必须原样留着');
    assert.equal(after.writeScopeAudit, undefined, '被拒的那笔不留痕');
    // 正例：同一调用换成根会话身份 ⇒ 真落盘并留痕（证明拒的是身份，不是这一笔本身写不了）。
    const ok = await prepareIssue({
      dir, runCommand, agent: ROOT.agent,
      issue: { id: '3961', title: 't', body: '', folders: ['lib'], write_scope: evil },
    });
    assert.notEqual(ok.ok, false, JSON.stringify(ok));
    const row = await getIssue(dir, '3961');
    assert.deepEqual(row.write_scope, evil);
    assert.equal(row.writeScopeAudit.length, 1);
    assert.equal(row.writeScopeAudit[0].role, 'main');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('换一扇门再来②：dispatch 的落账路径（recordLedger）拦子会话扩写域，且炸出来不静默', async () => {
  const dir = await makeRepo();
  const childId = 'cs-396-dispatch';
  try {
    const before = await getIssue(dir, '3961');
    await assert.rejects(
      () => recordLedger({
        dir, issueId: '3961', childId, mode: 'reuse', role: 'worker', folders: ['lib'], tags: [], worktree: dir,
        known: before, agent: CHILD.agent,
        issue: { id: '3961', write_scope: ['lib/**', 'lib/evil.js'] },
      }),
      (error) => error.code === 'WRITE_SCOPE_IDENTITY_UNKNOWN',
      '派单落账被写域闸拒时必须抛出来 —— 静默就等于回执说「已落账」',
    );
    const after = await getIssue(dir, '3961');
    assert.deepEqual(after.write_scope, before.write_scope);
    assert.equal(after.writeScopeAudit, undefined);
  } finally {
    unmarkChild(childId, { issue: '3961' });
    await rm(dir, { recursive: true, force: true });
  }
});

// #396 三审高危：`set write_scope=[]` 一次调用就能关掉整条判据。旧代码拿 `deriveWriteScope` 比
// 「改没改」，显式空数组回落到 folders 派生 ⇒ from==to ⇒ 判「没改」⇒ 闸整条跳过；而合并闸读原值
// （`[]` ⇒ `outside-write-scope` 整条不跑）。比扩域更隐蔽：扩域看得见，清空后判据根本不跑。
test('三审高危反证①：子会话清空写域（write_scope=[]）必须拒，台账一字不动', async () => {
  const dir = await makeRepo();
  try {
    const before = await getIssue(dir, '3961');
    assert.ok(before.write_scope.length, '前提：备单已派生写域');
    const out = await setAction({ deps, dir, exec: CHILD, args: { id: '3961', write_scope: [] } });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'WRITE_SCOPE_IDENTITY_UNKNOWN');
    const after = await getIssue(dir, '3961');
    assert.deepEqual(after.write_scope, before.write_scope, '清空必须拒，写域原样留着');
    assert.equal(after.writeScopeAudit, undefined, '被拒的那笔不许留痕');
    // 正例：主管清空是合法的（`test/constraint-scope-arg.test.mjs` 钉着这条），但**必须留痕** ——
    // 否则「范围被改成空」在台账里完全没有痕迹，正是三审报的那个洞。
    const ok = await setAction({ deps, dir, exec: ROOT, args: { id: '3961', write_scope: [] } });
    assert.match(ok.report ?? '', /已更新 issue #3961/, JSON.stringify(ok));
    const cleared = await getIssue(dir, '3961');
    assert.deepEqual(cleared.write_scope, []);
    assert.deepEqual(cleared.writeScopeAudit.at(-1).to, [], '主管清空要如实记 to=[]');
    assert.deepEqual(cleared.writeScopeAudit.at(-1).from, before.write_scope);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// 留痕也是判据输入：`code_op issues` 与合并回执都读这份 writeScopeAudit，
// 所以「只补一条 reason、不改值」同样是改证据 —— 子会话塞一句就能写进一条 `role:'unknown'` 的假改动。
test('三审高危反证②：子会话只写 writeScopeReason（不改值）也必须拒，台账不许被塞噪声', async () => {
  const dir = await makeRepo();
  try {
    const before = await getIssue(dir, '3961');
    const out = await setAction({
      deps, dir, exec: CHILD,
      args: { id: '3961', write_scope: before.write_scope, writeScopeReason: '假装主管补记' },
    });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'WRITE_SCOPE_IDENTITY_UNKNOWN');
    const after = await getIssue(dir, '3961');
    assert.deepEqual(after.write_scope, before.write_scope);
    assert.equal(after.writeScopeAudit, undefined, '补记也要主 Agent：伪造噪声等于污染证据');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// 三审督办的第 2 条：`deriveWriteScope`（工具闸 / 合并闸共用）不许再把显式 `[]` 当缺省回落 folders ——
// 否则同一个 `[]`，工具闸判「不认领任何路径」、合并闸判「全放行」，两个结论。
test('三审高危反证③：显式 [] 就是空写域，工具闸与合并闸看到的是同一个值', () => {
  const cleared = { write_scope: [], folders: ['lib'] };
  assert.deepEqual(deriveWriteScope(cleared, cleared.folders), [], '显式空数组不许回落 folders');
  assert.deepEqual(consumedWriteScope(cleared), [], '合并闸读的那份也是空');
  assert.deepEqual(scopesOfIssue(cleared), [], '工具闸与合并闸口径一致');
  // 缺字段（老单）才回落 folders —— 这是既有行为，别顺手改坏。
  const legacy = { folders: ['lib'] };
  const legacyScopes = deriveWriteScope(legacy, legacy.folders);
  assert.ok(legacyScopes.includes('lib/**'), `老单仍按 folders 派生，实际 ${JSON.stringify(legacyScopes)}`);
});

test('同值改写不留痕（消噪声）；显式理由允许不改值只补记；trail 上限 20 条', async () => {
  const dir = await makeRepo();
  try {
    const start = await getIssue(dir, '3961');
    // 同值改写：常见于 set 整批重传字段 —— 不许每次都留一条「from==to」的噪声。
    await setAction({ deps, dir, exec: ROOT, args: { id: '3961', write_scope: start.write_scope, folders: start.folders } });
    assert.equal((await getIssue(dir, '3961')).writeScopeAudit, undefined, '同值改写不留痕');
    // 存量单补记：不改值、只写一句理由（主管补 #393 那种现场用的就是这条路）。
    await setAction({ deps, dir, exec: ROOT, args: { id: '3961', write_scope: start.write_scope, writeScopeReason: '补记 #393' } });
    const backfilled = await getIssue(dir, '3961');
    assert.equal(backfilled.writeScopeAudit.length, 1, '给了理由才补一条');
    assert.deepEqual(backfilled.writeScopeAudit[0].from, backfilled.writeScopeAudit[0].to);
    // 条数上限对齐 progress：21 次真改动只留最近 20 条。
    for (let i = 0; i < 21; i += 1) {
      await setAction({ deps, dir, exec: ROOT, args: { id: '3961', write_scope: [`lib${i}/**`] } });
    }
    const capped = await getIssue(dir, '3961');
    assert.equal(capped.writeScopeAudit.length, 20, `trail 要有上限，实际 ${capped.writeScopeAudit.length}`);
    assert.deepEqual(capped.writeScopeAudit.at(-1).to, ['lib20/**'], '丢的是最旧的，留的是最近一次');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// =====================================================================================
// #398：`declaredDeletes` 也是判据输入。白名单漂移过两次（`bounce`、`declaredDeletes`），
// 所以这里不只测行为，还从**判据引擎的入参构造处**反查清单：引擎新读一个键、谁忘了并进
// `JUDGE_INPUT_FIELDS`，第一条就红。反证映射：
//   从 JUDGE_INPUT_FIELDS 删掉 declaredDeletes ⇒ 第 1、2、①、② 条红；
//   把 writeScopeGate 的 changed 改回只看 write_scope/folders ⇒ ① 条红；
//   把「首次赋值」判据（三个判据输入归一后全空）删掉 ⇒ ③ 条红；首次赋值也给主管留痕 ⇒ ④ 条红
//   （干净新单带 trail）；首次赋值也给非根身份留痕 ⇒ ③ 条红。
// =====================================================================================
test('判据输入清单与引擎入参对账：引擎多读一个 opts 键，这张表不跟上就红（#398）', async () => {
  // 从引擎源码把「它从 opts 里读什么」抄回来 —— 反查锚点是构造处，不是注释、不是记忆。
  const src = await readFile(new URL('../lib/constraint-engine.js', import.meta.url), 'utf8');
  const engineKeys = [...new Set([...src.matchAll(/opts\??\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))]
    // 这三个不是台账字段：规则集 / 基线 / 对比目标由调用方给，写域闸与留痕不管它们。
    .filter((k) => !['constraints', 'base', 'head'].includes(k));
  const tableKeys = Object.keys(judgeInputsOf({}));
  assert.deepEqual(engineKeys.sort(), tableKeys.sort(),
    `判据引擎读了 ${engineKeys.join(',')}，JUDGE_INPUT_FIELDS 派生出的是 ${tableKeys.join(',')}`);
  // 双向：表里每个判据键都得真被 judgeInputsOf 派生（少一个字段 = 少一道闸）。
  assert.deepEqual([...JUDGE_INPUT_FIELDS].sort(), ['declaredDeletes', 'folders', 'write_scope'],
    '清单少一个字段 = 少一道闸');
});

test('declaredDeletes 经 judgeInputsOf 真进判据：不声明 ⇒ 告警，声明了 ⇒ 放行（#398）', async () => {
  const dir = await makeRepo();
  try {
    await mkdir(join(dir, 'docs'), { recursive: true });
    await writeFile(join(dir, 'docs', 'gone.md'), 'x\n');
    execFileSync('git', ['-C', dir, 'add', '-A'], { encoding: 'utf8' });
    execFileSync('git', ['-C', dir, 'commit', '-qm', 'add docs'], { encoding: 'utf8' });
    await rm(join(dir, 'docs', 'gone.md'));
    // 写域盖住这份文件，判据里只剩「删了没声明」这一条在说话。
    const row = { write_scope: ['docs/**'] };
    const miss = await checkDiff(dir, judgeInputsOf(row));
    assert.equal(miss.verdict, 'WARN', `没声明的删除必须被点出来：${JSON.stringify(miss)}`);
    assert.ok(miss.hits.some((h) => h.id === 'delete-not-declared' && h.path === 'docs/gone.md'), JSON.stringify(miss.hits));
    // 声明了（且写法不规范：`./docs/./gone.md`）⇒ 同一条路径必须认出来，两条腿同一份归一。
    const declared = await checkDiff(dir, judgeInputsOf({ ...row, declaredDeletes: ['./docs/./gone.md'] }));
    assert.equal(declared.verdict, 'PASS', `声明过的删除不该被点：${JSON.stringify(declared)}`);
    // 声明只豁免「删了没声明」这一条，越界那条照旧 FAIL（两份判据各管各的）。
    const outside = await checkDiff(dir, judgeInputsOf({ write_scope: ['lib/**'], declaredDeletes: ['./docs/gone.md'] }));
    assert.equal(outside.verdict, 'FAIL', JSON.stringify(outside));
    assert.ok(!outside.hits.some((h) => h.id === 'delete-not-declared'), JSON.stringify(outside.hits));
    assert.ok(outside.hits.some((h) => h.id === 'outside-write-scope'), JSON.stringify(outside.hits));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('① 子会话给 declaredDeletes 加一条 ⇒ 拒，台账与留痕都不动（#398）', async () => {
  const dir = await makeRepo();
  try {
    const before = await getIssue(dir, '3961');
    const out = await setAction({ deps, dir, exec: CHILD, args: { id: '3961', declaredDeletes: ['docs/gone.md'] } });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'WRITE_SCOPE_IDENTITY_UNKNOWN');
    assert.match(out.report ?? '', /declaredDeletes/, '回执要点名被拒的字段');
    assert.doesNotMatch(out.report ?? '', /已更新/, '被拒就不许说已更新');
    assert.deepEqual(await getIssue(dir, '3961'), before, '整笔没落盘（declaredDeletes 与留痕都不许动）');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('② 主管加 declaredDeletes ⇒ 放行，留痕 fields 点名它并记 from/to（#398）', async () => {
  const dir = await makeRepo();
  try {
    const out = await setAction({
      deps, dir, exec: ROOT,
      args: { id: '3961', declaredDeletes: ['./docs/gone.md', 'lib\\old.js'] },
    });
    assert.match(out.report ?? '', /已更新 issue #3961/, JSON.stringify(out));
    const row = await getIssue(dir, '3961');
    assert.deepEqual(row.declaredDeletes, ['docs/gone.md', 'lib/old.js'], '路径归一只有一份（与写域同源）');
    const last = row.writeScopeAudit.at(-1);
    assert.deepEqual(last.fields, ['declaredDeletes'], '留痕要说清这一笔记的是哪个判据输入');
    assert.deepEqual(last.declaredDeletes, { from: [], to: ['docs/gone.md', 'lib/old.js'] });
    assert.equal(last.by, 'root-396');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// #398 CI 复审：**首次赋值**不是「改口径」。盘上三个判据输入都还没有值时，这一笔只是把它首次写上，
// 改之前没有判据范围可改 —— 要求主 Agent 会把正常派单整条拦死（`#244-5` 与 `dispatch role=reviewer`
// 就是这么红的）。所以任何调用方都能写，但判得出来路的那一笔要留 `kind:'initial'` 的痕；
// 而同一张单**登记之后**再改就回到「只认主 Agent」——那不是放宽，那是「实现者不能自己开闸」。
test('③ 非根身份在全新单上首次登记写域 ⇒ 允许且留 kind:"initial"；同一张单随后再改 ⇒ 拒（#398）', async () => {
  const dir = await makeRepo();
  const worker = 'w-398-initial';
  try {
    markChild(worker, { role: 'worker', issue: '3962', repo: dir });
    const exec = { agent: { id: worker, session: { header: { id: worker, parentSession: 'root-396', origin: 'subagent' } } } };
    const first = await prepareIssue({
      dir, runCommand, agent: exec.agent,
      issue: { id: '3962', title: '首次登记', body: '', write_scope: ['**'] },
    });
    assert.notEqual(first?.ok, false, `首次赋值谁都能写：${JSON.stringify(first)}`);
    const row = await getIssue(dir, '3962');
    assert.deepEqual(row.write_scope, ['**'], '首次赋值的值照盘上落');
    assert.equal(row.writeScopeAudit?.length, 1, `首次登记要留一条痕，实际 ${JSON.stringify(row.writeScopeAudit)}`);
    assert.equal(row.writeScopeAudit[0].kind, 'initial', '首次登记与「改口径」不是同一类');
    assert.equal(row.writeScopeAudit[0].role, 'worker');
    assert.equal(row.writeScopeAudit[0].by, worker);
    // 有了判据范围之后，同一个实现者会话再动它就是改口径 ⇒ 拒（这条别为了让 CI 绿而删）。
    const second = await setAction({ deps, dir, exec, args: { id: '3962', write_scope: ['**', 'lib/evil.js'] } });
    assert.equal(second.ok, false, `登记之后再扩域必须拒：${JSON.stringify(second)}`);
    assert.equal(second.code, 'WRITE_SCOPE_IDENTITY_UNKNOWN');
    assert.deepEqual((await getIssue(dir, '3962')).write_scope, ['**'], '被拒的那笔不许动盘');
    // 反证：主管同样备单照常放行（别把这道闸做成谁都备不了单）。
    const good = await prepareIssue({
      dir, runCommand, agent: ROOT.agent,
      issue: { id: '3963', title: '主管备单', body: '', write_scope: ['lib/**'] },
    });
    assert.notEqual(good?.ok, false, JSON.stringify(good));
    assert.deepEqual((await getIssue(dir, '3963')).write_scope, ['lib/**']);
  } finally {
    unmarkChild(worker, { issue: '3962' });
    await rm(dir, { recursive: true, force: true });
  }
});

// #398 审校 MEDIUM：首次声明不是「改动」。留痕同时是合并闸的篡改信号（`lib/tools-merge.js` 见
// `writeScopeAudit` 就喊「判据输入在合并前被改过 N 次」），每张干净新单都带一条 trail 等于每单都喊。
test('④ 首次声明不留痕：主管备干净新单 ⇒ writeScopeAudit 为空（#398 审校）', async () => {
  const dir = await makeRepo();
  try {
    const before = await getIssue(dir, '3961');
    assert.equal(before.writeScopeAudit, undefined, `干净新单本来就没有 trail，实际 ${JSON.stringify(before.writeScopeAudit)}`);
    const out = await prepareIssue({
      dir, runCommand, agent: ROOT.agent,
      issue: { id: '3964', title: '干净新单', body: '', write_scope: ['lib/**'] },
    });
    assert.notEqual(out?.ok, false, JSON.stringify(out));
    const row = await getIssue(dir, '3964');
    assert.deepEqual(row.write_scope, ['lib/**'], '判据输入照常落盘');
    assert.equal(row.writeScopeAudit, undefined,
      `首次声明不许留痕（合并闸会把它读成「判据输入被改过」）：${JSON.stringify(row.writeScopeAudit)}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('⑤ 已有行改判据输入照样逐笔 +1（首次不留痕没把留痕整条关掉）', async () => {
  const dir = await makeRepo();
  try {
    assert.equal((await getIssue(dir, '3961')).writeScopeAudit, undefined, '前提：干净新单没有 trail');
    await setAction({ deps, dir, exec: ROOT, args: { id: '3961', write_scope: ['lib/**', 'docs/**'] } });
    assert.equal((await getIssue(dir, '3961')).writeScopeAudit.length, 1, '第一笔真改动要留痕');
    await setAction({ deps, dir, exec: ROOT, args: { id: '3961', declaredDeletes: ['docs/gone.md'] } });
    const row = await getIssue(dir, '3961');
    assert.equal(row.writeScopeAudit.length, 2, `第二笔也要留痕，实际 ${JSON.stringify(row.writeScopeAudit)}`);
    assert.deepEqual(row.writeScopeAudit.at(-1).fields, ['declaredDeletes']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('⑥ declaredDeletes 归一后为空 ⇒ 拒写（不许静默写成 [] 还说已更新）', async () => {
  const dir = await makeRepo();
  try {
    const before = await getIssue(dir, '3961');
    const out = await setAction({ deps, dir, exec: ROOT, args: { id: '3961', declaredDeletes: '.' } });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'DECLARED_DELETES_EMPTY');
    assert.match(out.report ?? '', /declaredDeletes/, '回执要点名被清空的字段');
    assert.doesNotMatch(out.report ?? '', /已更新/, '被拒就不许说已更新');
    assert.deepEqual(await getIssue(dir, '3961'), before, '被拒的那笔不落盘');
    // 显式清空仍允许（那是用户的意思，不是归一化丢的）
    await setAction({ deps, dir, exec: ROOT, args: { id: '3961', declaredDeletes: [] } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
