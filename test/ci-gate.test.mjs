// #393：`gate/concerto` 从「本地 POST commit status」挪到「每次 PR 头都重算的 workflow」。
// 这里验三件不许退化的事：
//   1. CI 侧判定与 `code_constraints check` 是同一个函数 —— 越界 diff 必须红（真 git 仓，不是假数据）；
//   2. workflow 用的那条入口（env + PR 正文里的写域标记）能把 scope 真的送到判据里；
//   3. 仓库里已有同名 job 时，本地不再 POST status / 不再报「已补盖」。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

import { runGate, declaredDeletesFromPrBody } from '../scripts/ci-gate.mjs';
import {
  gateWorkflowOf, gateWorkflowOnRef, prBodyForIssue, prGateReceipt,
} from '../lib/concerto-pr-create.js';

function git(dir, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).trim();
}

/** 一个 main + 一条 feature 的临时仓；返回改动入口。 */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-ci-gate-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'lib'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'lib', 'a.js'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'scripts', 'old.sh'), 'echo old\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'feature');
  return { dir, base, commit(message) { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); } };
}

test('#393 写域内的改动 → PASS；越界的改动 → FAIL（与 code_constraints check 同一个 checkDiff）', async () => {
  const f = fixture();
  try {
    // 写域带 `changelog.d/**`：真实单就是这个形状（#404 的 write_scope 即 `lib/**,test/**,docs/**,changelog.d/**`）。
    // 改了 lib 就得同时留碎片 —— 否则 `changelog-fragment-missing` 会多给一条 WARN，这里断言的 PASS 就不再成立，
    // 而那条 WARN 正是本夹具应该表现的「真实 PR」，不是该被忽略的噪声。
    const scope = ['lib/**', 'changelog.d/**'];
    mkdirSync(join(f.dir, 'changelog.d'), { recursive: true });
    writeFileSync(join(f.dir, 'changelog.d', '393.md'), '- #393：夹具碎片（无用户可见变化）\n');
    writeFileSync(join(f.dir, 'lib', 'a.js'), 'export const a = 2;\n');
    f.commit('in scope');
    const ok = await runGate({ dir: f.dir, base: f.base, scope, write: false });
    assert.equal(ok.verdict, 'PASS', ok.report);
    assert.equal(ok.ok, true);

    // 同一个仓、同一份判据，只多碰一个写域外的文件 —— 必须红。
    writeFileSync(join(f.dir, 'scripts', 'old.sh'), 'echo hijacked\n');
    f.commit('out of scope');
    const bad = await runGate({ dir: f.dir, base: f.base, scope, write: false });
    assert.equal(bad.verdict, 'FAIL', bad.report);
    assert.equal(bad.ok, false);
    assert.match(bad.report, /outside-write-scope/);
    assert.match(bad.report, /scripts\/old\.sh/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('#393 workflow 入口：写域从 PR 正文标记来，越界时退出码 1（新进程跑，验的就是 CI 那条边界）', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, 'scripts', 'old.sh'), 'echo hijacked\n');
    f.commit('out of scope');
    const scope = ['lib/**'];
    const body = prBodyForIssue({ id: '393', title: 't', report: 'r', write_scope: scope });
    assert.match(body, /<!-- concerto-write-scope: lib\/\*\* -->/, '正文必须带机器可读写域');

    // 脚本本身在仓库里，不在夹具仓里：用绝对路径跑它、cwd 指夹具（CI 里两者是同一个工作目录）。
    // out = stdout + stderr，两种退出码都收：`execFileSync` 成功时只回 stdout，于是「stderr 必须说清」这类
    // 断言会意外变成「stdout 里有就行」—— 而 CI 里报告可能整段进了 step summary，stdout 就空了。
    // 这个坑真实红过一次（runs/52296981339，shard5），所以合流是这里必须做的事，不是口味。
    const script = fileURLToPath(new URL('../scripts/ci-gate.mjs', import.meta.url));
    const run = (env) => {
      const r = spawnSync(process.execPath, [script], {
        cwd: f.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        env: { ...process.env, GATE_BASE: f.base, CONCERTO_PR_BODY: '', ...env },
      });
      return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
    };

    const bad = run({ CONCERTO_PR_BODY: body });
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /outside-write-scope/);

    // 正文里没有标记 = 跳过 that 条（同一份 diff 于是不再红），但 stderr 必须说清是跳过了，不是通过了。
    const skipped = run({ CONCERTO_PR_BODY: '' });
    assert.equal(skipped.code, 0, skipped.out);
    assert.match(skipped.out, /跳过 outside-write-scope/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('#393 仓库里已有同名 workflow job 时，本地不再往 PR 头 POST gate/concerto', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-gate-wf-'));
  try {
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'jobs:\n  test:\n    name: test\n');
    assert.equal(gateWorkflowOf(dir), '', '没有同名 job 时返回空 = 本地照旧盖章');

    writeFileSync(join(dir, '.github', 'workflows', 'gate.yml'), [
      'jobs:',
      '  gate:',
      '    name: gate/concerto',
      '    runs-on: ubuntu-latest',
      '',
    ].join('\n'));
    assert.equal(gateWorkflowOf(dir), 'gate.yml');
    assert.equal(gateWorkflowOf(''), '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#393 分支落后于 main 时，main 自己的改动不算本 PR 的越界（base 走 merge-base）', async () => {
  const f = fixture();
  try {
    // 主干在自己头上加一个写域外的文件：分支落后时它会被 `git diff main HEAD` 显示成「本 PR 删了它」。
    git(f.dir, 'checkout', '-q', 'main');
    writeFileSync(join(f.dir, 'scripts', 'main-only.sh'), 'echo main\n');
    git(f.dir, 'add', '-A');
    git(f.dir, 'commit', '-q', '-m', 'main moves on');
    git(f.dir, 'checkout', '-q', 'feature');
    // 同上：改了 lib 就留碎片，也把碎片放进写域（否则 outside-write-scope 会把碎片本身判成本 PR 越界）。
    mkdirSync(join(f.dir, 'changelog.d'), { recursive: true });
    writeFileSync(join(f.dir, 'changelog.d', '393.md'), '- #393：夹具碎片（无用户可见变化）\n');
    writeFileSync(join(f.dir, 'lib', 'a.js'), 'export const a = 3;\n');
    f.commit('in scope only');

    const res = await runGate({ dir: f.dir, base: 'main', scope: ['lib/**', 'changelog.d/**'], write: false });
    assert.equal(res.verdict, 'PASS', res.report);
    assert.doesNotMatch(res.report, /scripts\/main-only\.sh/, 'main 的改动不能算到本分支头上');
    assert.notEqual(res.base, 'main', 'base 必须换成 merge-base 的 sha');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

// 审校④：判据表不能由 PR 自己提供 —— 否则「在 PR 里写一行
// `outside-write-scope | WARN`」就把闸给自己降级了，正是自证循环。这里用真 git 仓验两个方向：
// rulesRoot=目标分支 → 越界照红；rulesRoot=PR 头（旧行为）→ 同一份 diff 变成 WARN。
test('#393 判据规则取自目标分支：PR 里改 docs/constraints.md 不能给自己降级', async () => {
  const f = fixture();
  const baseWt = mkdtempSync(join(tmpdir(), 'cs-gate-base-'));
  try {
    writeFileSync(join(f.dir, 'scripts', 'old.sh'), 'echo hijacked\n');            // 越界改动
    mkdirSync(join(f.dir, 'docs'), { recursive: true });
    writeFileSync(join(f.dir, 'docs', 'constraints.md'), [
      '| id | level | when | check | action |',
      '| --- | --- | --- | --- | --- |',
      '| outside-write-scope | WARN | 越界 | PR 自己想降级 | 放行 |',
      '',
    ].join('\n'));
    f.commit('out of scope + 自降判据表');
    git(f.dir, 'worktree', 'add', '--detach', baseWt, f.base);

    const trusted = await runGate({ dir: f.dir, base: f.base, scope: ['lib/**'], rulesRoot: baseWt, write: false });
    assert.equal(trusted.verdict, 'FAIL', trusted.report);
    assert.match(trusted.report, /outside-write-scope/);
    assert.match(trusted.report, /规则源（目标分支）/, '报告必须写明判据表来源');

    const selfServed = await runGate({ dir: f.dir, base: f.base, scope: ['lib/**'], rulesRoot: f.dir, write: false });
    assert.equal(selfServed.verdict, 'WARN', `PR 自己带的判据表确实会把它降成 WARN（这条是旧行为的反证）：\n${selfServed.report}`);
  } finally {
    rmSync(baseWt, { recursive: true, force: true });
    rmSync(f.dir, { recursive: true, force: true });
  }
});

// 审校①：让位判据必须对着 workflow 真正生效的那份来源 —— `on: pull_request` 取目标分支那一版。
test('#393 让位判据看目标分支的树：gate.yml 只在本分支时不许让位', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(f.dir, '.github', 'workflows', 'gate.yml'), 'jobs:\n  gate:\n    name: gate/concerto\n');
    f.commit('add gate workflow');
    const run = (cmd) => {
      try {
        return {
          code: 0,
          stdout: execFileSync(cmd[0], cmd.slice(1), {
            cwd: f.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
          }),
        };
      } catch (error) {
        return { code: error.status ?? 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
      }
    };

    assert.equal(await gateWorkflowOnRef({ dir: f.dir, run, ref: 'main' }), '', 'base 上还没有 workflow → 不让位（回退本地盖章）');
    assert.equal(await gateWorkflowOnRef({ dir: f.dir, run, ref: 'feature' }), 'gate.yml');
    assert.equal(gateWorkflowOf(f.dir), 'gate.yml', '工作区扫描只用来解释为什么回退');
    assert.equal(await gateWorkflowOnRef({ dir: f.dir, run, ref: 'no-such-ref' }), '', '判不出 = 没有，宁可多盖一条 status');
    assert.equal(await gateWorkflowOnRef({ dir: f.dir, run: null, ref: 'main' }), '');
    assert.equal(await gateWorkflowOnRef({ run, ref: 'feature' }), '', '没有 dir 就判不出，按「没有」处理（不继承通道 cwd）');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

// #396：判据必须钉在**这单的仓库**上。命令通道的 cwd 可能是另一个仓（进程在跑的地方，
// 例如本仓检出目录 / pr-mode 夹具的 process.cwd()）—— 继承它就会把那个仓的 gate.yml 当成本单
// 目标分支的 workflow，该补盖的 PR 于是全被静默「让位」。旧写法（argv 不带 `-C`）在 pr-mode 里
// 红了五条「必须补盖」用例，这里用「两个仓、通道 cwd 指向另一个」把它钉住。
test('#396 让位判据钉在 dir 上：通道 cwd 是另一个有 gate.yml 的仓也不许串味', async () => {
  const target = fixture();       // 这单的仓库：feature 上没有 workflow
  const other = fixture();        // 通道 cwd 指向的仓库：feature 上有 workflow
  try {
    mkdirSync(join(other.dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(other.dir, '.github', 'workflows', 'gate.yml'), 'jobs:\n  gate:\n    name: gate/concerto\n');
    other.commit('add gate workflow');
    const run = (cmd) => {
      try {
        return {
          code: 0,
          // cwd = 另一个仓：旧写法（不带 -C）会在这里读到 other 的 gate.yml
          stdout: execFileSync(cmd[0], cmd.slice(1), {
            cwd: other.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
          }),
        };
      } catch (error) {
        return { code: error.status ?? 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
      }
    };
    assert.equal(
      await gateWorkflowOnRef({ dir: target.dir, run, ref: 'feature' }), '',
      '目标仓 feature 上没有 workflow：不许把通道 cwd 那个仓的 gate.yml 算进来（否则不补盖、PR 永久 Expected）',
    );
    assert.equal(
      await gateWorkflowOnRef({ dir: other.dir, run, ref: 'feature' }), 'gate.yml',
      '真正有 workflow 的那个仓照样认得出',
    );
  } finally {
    rmSync(target.dir, { recursive: true, force: true });
    rmSync(other.dir, { recursive: true, force: true });
  }
});

// 审校②：回执按对象形状分支写 —— 让位时没有 sha，旧写法打印的是字面量 `undefined`。
test('#393 回执三态：workflow / status / status-fallback，任何一态都不许出现 undefined', () => {
  const workflow = prGateReceipt({ ok: true, covered: 'workflow', workflow: 'gate.yml', context: 'gate/concerto' });
  assert.match(workflow, /由 workflow「gate\.yml」在 PR head 上重算（本提交没有本地盖章）/);
  assert.doesNotMatch(workflow, /undefined/);
  assert.doesNotMatch(workflow, /打上 gate\/concerto 成功状态/, '让位时不许报「已盖章」');

  const status = prGateReceipt({ ok: true, covered: 'status', sha: 'abcdef1234567890', context: 'gate/concerto' });
  assert.match(status, /已给 PR 头提交 abcdef123456 打上 gate\/concerto 成功状态/);

  const fallback = prGateReceipt({
    ok: true, covered: 'status-fallback', fallbackReason: 'workflow-not-on-base',
    workflow: 'gate.yml', sha: 'abcdef1234567890', context: 'gate/concerto',
  });
  assert.match(fallback, /目标分支上还没有这个 workflow（workflow-not-on-base）/);
  assert.match(fallback, /abcdef123456/);

  // 形状不全（ok 但没有 sha）也不许打出 undefined：这是审校实测到的那条真回执形态。
  for (const bad of [{ ok: true, covered: 'workflow' }, { ok: true }, { ok: true, sha: undefined }, null, undefined]) {
    assert.doesNotMatch(prGateReceipt(bad), /undefined/, JSON.stringify(bad));
  }
  assert.equal(prGateReceipt({ ok: false, code: 'X' }), '', '失败交给 prGateWarning 说，别重复');
});

// 审校③：声明删除也走 PR 正文通道 —— 读侧（ci-gate）与写侧（prBodyForIssue）必须对得上。
test('#393 声明删除写进 PR 正文，ci-gate 读得回来', () => {
  const body = prBodyForIssue({ id: '1', title: 't', report: 'r', write_scope: ['lib/**'], declaredDeletes: ['lib/gone.js'] });
  assert.match(body, /<!-- concerto-declared-deletes: lib\/gone\.js -->/);
  assert.deepEqual(declaredDeletesFromPrBody(body), ['lib/gone.js']);
  assert.deepEqual(declaredDeletesFromPrBody('no marker'), []);
});

// 审校④（中）：判据表、判据引擎、**判定入口**三者都必须来自目标分支。原来入口写的是
// `node scripts/ci-gate.mjs`（PR 头那份），于是任何一个 PR 把入口改成 `process.exit(0)`
// 就能让自己的 gate/concerto 永远绿 —— 必需检查被 PR 自己控制，等于闸不存在。
//
// 这条用例钉两件事，缺一个洞就回来：
//   1. yaml 接线：base 检出里有 `scripts`（否则 `-f .gate-base/scripts/ci-gate.mjs` 恒假），
//      且 then 分支（先判的）跑的是 `.gate-base` 那份，PR 头那份只在引导期（base 无此文件）退回；
//   2. 真跑一遍等价流程：`.gate-base` 里是真脚本 + 真引擎，PR 头里是 `process.exit(0)` 的桩，
//      同一个越界 diff 必须仍然被判红 —— 而单跑头那份桩是 0（这就是被修掉的那个洞）。
test('#393 反证：PR 把判定入口换成 process.exit(0) 也变不绿（判定跑目标分支那份脚本）', () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const workflow = parseYaml(readFileSync(join(repoRoot, '.github', 'workflows', 'gate.yml'), 'utf8'));
  const steps = workflow.jobs.gate.steps;
  const baseCheckout = steps.find((s) => s?.with?.path === '.gate-base');
  assert.ok(baseCheckout, 'workflow 必须有一份 path: .gate-base 的目标分支检出');
  const sparse = String(baseCheckout.with['sparse-checkout'] ?? '').split('\n').map((s) => s.trim());
  assert.ok(sparse.includes('scripts'), `base 检出必须含 scripts（否则入口永远退回 PR 头）：${sparse.join(',')}`);

  const run = String(steps.find((s) => s.name === 'Run constraint gate')?.run ?? '');
  const baseAt = run.indexOf('node .gate-base/scripts/ci-gate.mjs');
  const headAt = run.indexOf('node scripts/ci-gate.mjs');
  assert.ok(baseAt >= 0, `gate 步骤必须跑目标分支那份入口：${run}`);
  assert.ok(headAt > baseAt, `PR 头那份只能出现在引导期回退分支里（base 入口在前）：${run}`);
  assert.match(run, /-f \.gate-base\/scripts\/ci-gate\.mjs/, '回退必须以「base 树里有没有这份脚本」为条件，不能无条件退回');

  // 真跑：夹具仓的 HEAD = PR 头（桩 + 越界改动），`.gate-base` = 目标分支检出。
  const f = fixture();
  try {
    mkdirSync(join(f.dir, 'docs'), { recursive: true });
    writeFileSync(join(f.dir, 'scripts', 'ci-gate.mjs'), 'process.exit(0);\n');
    writeFileSync(join(f.dir, 'docs', 'sneaky.md'), 'out of scope\n');
    f.commit('PR 把入口换成 exit(0) + 一处写域外改动');

    const baseTree = join(f.dir, '.gate-base');
    mkdirSync(join(baseTree, 'scripts'), { recursive: true });
    cpSync(join(repoRoot, 'lib'), join(baseTree, 'lib'), { recursive: true });
    cpSync(join(repoRoot, 'scripts', 'ci-gate.mjs'), join(baseTree, 'scripts', 'ci-gate.mjs'));

    const body = prBodyForIssue({ id: '393', title: 't', report: 'r', write_scope: ['lib/**'] });
    const runIt = (script) => {
      const env = {
        ...process.env,
        GATE_BASE: f.base,
        GATE_RULES_ROOT: '.gate-base',
        CONCERTO_PR_BODY: body,
        GITHUB_STEP_SUMMARY: '', // 别写进真 CI 的 step summary
      };
      try {
        return {
          code: 0,
          out: execFileSync(process.execPath, [script], {
            cwd: f.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env,
          }),
        };
      } catch (error) {
        return { code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` };
      }
    };

    const wired = runIt('.gate-base/scripts/ci-gate.mjs');
    assert.equal(wired.code, 1, `按目标分支那份脚本必须红：\n${wired.out}`);
    assert.match(wired.out, /outside-write-scope/);
    assert.match(wired.out, /docs\/sneaky\.md/);

    // 反证：同样的树、只把入口换成 PR 头那份桩 —— 旧接线就是这个形状，恒绿。
    const selfServed = runIt('scripts/ci-gate.mjs');
    assert.equal(selfServed.code, 0, '桩自己当然绿；这条断言存在的意义是证明洞的形状（入口在 PR 手里 = 0）');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
