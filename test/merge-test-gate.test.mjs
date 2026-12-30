// #69：合并闸自动跑 npm test（skipTest 显式出口）。
// #189：闸跑**合并树**（git merge --no-commit 之后、commit 之前）—— 副本与合并目标各自绿、
// 合成之后才红的那种改动，以前能带着红测试进主干（#174×#178）。
// 钉住：闸序在判据闸之后、USER_DRIFT 之前；TEST_FAILED 带输出尾与失败用例名 / 无 test 脚本跳过（TEST_SKIPPED）/
// skipTest=true 账本留痕 testSkip 且 gate.test.ranOn=null / 超时与 spawn 失败判 TEST_UNVERIFIED（判不了 ≠ 通过）/
// 合并树红时 abort 且工作区复核干净。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mergeWorkspace, delegatesToNpm } from '../lib/concerto-dispatch.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
import { landMerge, settleAlreadyMerged } from '../lib/concerto-dispatch-land.js';
import { buildMergeTool } from '../lib/tools-merge.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { runCommand as rc } from '../lib/runner.js';
import { MERGE_TEST_TIMEOUT_DEFAULT_MS, mergeTestTimeoutMs } from '../lib/concerto-gates-merge.js';
import { buildStateTool } from '../lib/tools-basic.js';
import { touchesOf } from '../lib/trace-touches.js';

/** #93：判据闸是一次性子进程（现读盘上引擎）。假闸只该替身 npm，不该替身「跑判据」——
 *  这里让 CLI 命令照走真 runner，断言仍测合并语义。 */
const isConstraintCli = (command) => Array.isArray(command) && String(command[1] ?? '').includes('constraint-cli');

/** 替身只该劫持 `npm test` 这一族。按前缀 `startsWith('npm test')` 判的话，闸哪天改跑
 *  `npm --silent test` 就会静默漏过替身、去跑真 npm，用例变成「碰巧绿」而不是「断言住了」（#214）。 */
const IS_NPM_TEST = /^npm(?:\s+--silent)*\s+test\b/;

test('测试闸⓪：npm 形态识别不按前缀 —— `npm --silent test` 也是被劫持的 npm test', () => {
  for (const hit of ['npm test', 'npm --silent test', 'npm  test']) {
    assert.equal(IS_NPM_TEST.test(hit), true, `应认作 npm test：${hit}`);
  }
  for (const miss of ['npm run test:unit', 'npm install', 'node test', 'npm --silent run test']) {
    assert.equal(IS_NPM_TEST.test(miss), false, `不该认作 npm test：${miss}`);
  }
});

/** 建一个真 git 仓库 + 副本 worktree（照 demo 的做法，git 走真 runner）。
 *  targetScripts：先在主目录提交 package.json 再开副本 —— 副本改它才是 modify，合并不会 add/add 冲突。 */
async function makeRepo(label, targetScripts = null) {
  const repo = mkdtempSync(join(tmpdir(), `cs-testgate-${label}-`));
  // #358：建仓这几行改 argv（shell:false，省一次 cmd.exe）；本文件其余探针仍传字符串，照原样过 shell。
  const g = async (cmd) => {
    const r = await rc(Array.isArray(cmd) ? ['git', '-C', repo, ...cmd] : `git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
    const shown = Array.isArray(cmd) ? cmd.join(' ') : cmd;
    if (r.code !== 0) throw new Error(`git ${shown} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
  await g(['init', '-q', '-b', 'main']);
  await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'init']);
  if (targetScripts) await commitTargetPackage(repo, targetScripts);
  // 副本放仓库外：放里面会被主树当成未跟踪文件，漂移闸会拦
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await g(['worktree', 'add', '-q', '-b', 'issue-69', wt]);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  await commitCopy(wt);
  const issue = {
    id: '69',
    worktree: wt,
    // 判据闸放行全写域。
    write_scope: ['**'],
    review: { verdict: 'PASS', by: 'reviewer-1', at: new Date().toISOString() },
  };
  /** 只劫持 `npm test`，git 与判据子进程照走真 runner。 */
  const gate = (npmResult, calls = []) => async (command, opts) => {
    if (isConstraintCli(command)) return rc(command, opts);
    if (IS_NPM_TEST.test(String(command))) {
      calls.push({ command, opts });
      return npmResult();
    }
    return rc(command, opts);
  };
  return { repo, wt, issue, gate };
}

/** #138：副本里的改动必须由副本所有者自己提交 —— 合并只取已提交的 commit，不再替它快照。 */
async function commitCopy(wt) {
  const r = await rc(`git -C "${wt}" add -A && git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m copy-changes`, { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error(`commit copy => ${r.code} ${r.stderr}`);
}

/** 副本建在 repo 外，收尾要两个一起删，否则每条测试在 tmpdir 留一个 -wt。 */
function cleanup(repo) {
  rmSync(repo, { recursive: true, force: true });
  rmSync(join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`), { recursive: true, force: true });
}

/** #369：工作流必须提交进主仓 —— 只写文件会被漂移闸拦（USER_DRIFT）。 */
async function commitWorkflow(repo, name = 'ci.yml') {
  mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(repo, '.github', 'workflows', name), 'on: [push, pull_request]\njobs: {}\n');
  const r = await rc(`git -C "${repo}" add -A && git -C "${repo}" -c user.name=t -c user.email=t@t commit -q -m ci-workflow`, { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error(`commit workflow => ${r.code} ${r.stderr}`);
}

test('测试闸①：npm test 通过 → 继续合并，回执带通过注记', async () => {
  const { repo, wt, issue, gate } = await makeRepo('pass');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e ""' } }));
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: gate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls) });
    assert.equal(res.ok, true, `应合并成功：${JSON.stringify(res)}`);
    assert.equal(calls.length, 1, 'npm test 被跑了一次');
    // #189：cwd 是主工作树 —— 那一刻它就是合并结果，跑副本证明不了合成后能过。
    assert.equal(calls[0].opts.cwd, repo, 'npm test 跑在合并树（主工作树）上，不是副本');
    assert.ok((res.note ?? '').includes('npm test 通过'), `回执应带通过注记：${res.note ?? ''}`);
    assert.ok((res.note ?? '').includes('合并树'), `回执应说明测的是合并树：${res.note ?? ''}`);
    // #189：落地的单必须留下「闸跑过、跑在哪棵树上」——gate={} 分不出「跑过」与「没跑」。
    const row = await getIssue(repo, '69');
    assert.equal(row?.gate?.test?.ranOn, 'merge-tree', `gate.test 应记合并树：${JSON.stringify(row?.gate)}`);
    assert.ok(row.gate.test.mergeHead, 'gate.test.mergeHead 应是被合进来的那个 commit');
    // #189 需求②：回执要带被合进来的 sha，让人能自己核对「测的是谁」。
    assert.ok((res.note ?? '').includes(row.gate.test.mergeHead.slice(0, 12)), `回执应带被合进来的 sha：${res.note ?? ''}`);
    assert.ok(Array.isArray(row.gate.trace) && row.gate.trace.some((t) => t.gate === 'merge' && t.result === 'committed'), `trace 应记合并落地：${JSON.stringify(row.gate.trace)}`);
    assert.equal(row?.gate?.code, undefined, '成功落地不该留拒因码');
    assert.ok(readFileSync(join(repo, 'src.txt'), 'utf8').includes('CHANGED'), '改动已落地');
  } finally {
    cleanup(repo);
  }
});

test('测试闸②：npm test 失败 → TEST_FAILED 拒合并，回执含输出尾部', async () => {
  const { repo, wt, issue, gate } = await makeRepo('fail');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'exit 1' } }));
    // #142：脏检查提到测试闸之前 —— 副本改写必须提交，否则先撞 DIRTY_COPY（合并只取 commit，
    // 未提交的改写本来也到不了主干）。
    await commitCopy(wt);
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: gate(() => ({ code: 1, timedOut: false, stdout: 'not ok 1 - src\n', stderr: 'npm ERR!' })),
    });
    assert.equal(res.ok, false, '应拒合并');
    assert.equal(res.code, 'TEST_FAILED', `错误码应为 TEST_FAILED：${res.code}`);
    assert.ok((res.reason ?? '').includes('not ok 1 - src'), `回执应带输出尾部：${res.reason ?? ''}`);
    assert.ok(!existsInRepo(repo, 'src.txt') || !readFileSync(join(repo, 'src.txt'), 'utf8').includes('CHANGED'), '未落地');
  } finally {
    cleanup(repo);
  }
});

function existsInRepo(repo, name) {
  try { readFileSync(join(repo, name), 'utf8'); return true; } catch { return false; }
}

test('测试闸③：副本没有 test 脚本 → 跳过不拒（TEST_SKIPPED）', async () => {
  const { repo, wt, issue, gate } = await makeRepo('noscript');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'true' } }));
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: gate(() => ({ code: 0, stdout: '', stderr: '' }), calls) });
    assert.equal(res.ok, true, `无 test 脚本应照常合并：${JSON.stringify(res)}`);
    assert.equal(calls.length, 0, '不该跑 npm test');
    assert.ok((res.note ?? '').includes('TEST_SKIPPED'), `回执应记 TEST_SKIPPED：${res.note ?? ''}`);
  } finally {
    cleanup(repo);
  }
});

test('测试闸④：skipTest=true → 跳过测试闸且账本留痕 testSkip', async () => {
  const { repo, wt, issue, gate } = await makeRepo('skip');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'exit 1' } }));
    await commitCopy(wt);
    const res = await mergeWorkspace({
      issue, dir: repo, skipTest: true, agent: ROOT_AGENT,
      runCommand: gate(() => ({ code: 1, timedOut: false, stdout: 'not ok\n', stderr: '' })),
    });
    assert.equal(res.ok, true, `skipTest 应跳过测试闸：${JSON.stringify(res)}`);
    assert.ok((res.note ?? '').includes('skipTest=true'), `回执应带跳过注记：${res.note ?? ''}`);
    const row = await getIssue(repo, '69');
    assert.ok(row?.testSkip?.at, `账本应记 testSkip：${JSON.stringify(row?.testSkip)}`);
    assert.equal(row.testSkip.reason, 'requested');
    // #189 补1：跳过也要落「没跑」—— gate={} 区分不出「跑过并通过」与「根本没跑」。
    assert.equal(row?.gate?.test?.ranOn, null, `跳过时 gate.test.ranOn 必须是 null：${JSON.stringify(row?.gate)}`);
    assert.equal(row?.gate?.test?.why, 'skipTest=true', `跳过要写清原因：${JSON.stringify(row?.gate)}`);
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑤：超时 / spawn 失败 → TEST_UNVERIFIED，不静默放行', async () => {
  const { repo, wt, issue, gate } = await makeRepo('unverified');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'sleep 999' } }));
    await commitCopy(wt); // #142：脏检查在测试闸之前
    const timedOut = await mergeWorkspace({
      issue, dir: repo,
      runCommand: gate(() => ({ code: null, timedOut: true, stdout: '', stderr: '' })),
    });
    assert.equal(timedOut.ok, false, '超时应拒合并');
    assert.equal(timedOut.code, 'TEST_UNVERIFIED', `错误码应为 TEST_UNVERIFIED：${timedOut.code}`);
    assert.ok((timedOut.reason ?? '').includes('skipTest=true'), `应给 skipTest 出口：${timedOut.reason ?? ''}`);

    const eperm = await mergeWorkspace({
      issue, dir: repo,
      runCommand: gate(() => ({ code: null, timedOut: false, stdout: '', stderr: 'spawn npm EPERM' })),
    });
    assert.equal(eperm.ok, false, 'spawn 失败应拒合并');
    assert.equal(eperm.code, 'TEST_UNVERIFIED', `spawn 失败也应 TEST_UNVERIFIED：${eperm.code}`);
    assert.ok((eperm.reason ?? '').includes('EPERM'), `回执应带 spawn 错误：${eperm.reason ?? ''}`);
    assert.ok(!existsInRepo(repo, 'src.txt') || !readFileSync(join(repo, 'src.txt'), 'utf8').includes('CHANGED'), '未落地');
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑥：副本删掉 scripts.test 不能自跳闸 —— 脚本定义从合并目标读', async () => {
  // 主目录（合并目标）有 test 脚本，副本把它删了：待合并的代码不能自己决定这道闸跑不跑。
  // #189：目标的 package.json 必须在开副本**之前**就提交（makeRepo 的第二参）—— 两侧各自改
  // package.json 会在合并树上撞成 add/add 冲突，那就测不到「脚本从哪读」这件事了。
  const { repo, wt, issue, gate } = await makeRepo('nokill', { test: 'node -e ""' });
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'true' } }));
    await commitCopy(wt); // #142：脏检查在测试闸之前
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: gate(() => ({ code: 1, timedOut: false, stdout: 'not ok 1 - killed\n', stderr: '' }), calls),
    });
    assert.equal(calls.length, 1, '删掉 scripts.test 仍应跑闸（脚本从合并目标读）');
    assert.equal(res.ok, false, '测试红着不该合并');
    assert.equal(res.code, 'TEST_FAILED', `错误码应为 TEST_FAILED：${res.code}`);
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑦：合并目标没有、副本新增了 test 脚本 → 仍然跑（新加测试的仓库不跳闸）', async () => {
  const { repo, wt, issue, gate } = await makeRepo('addnew');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e ""' } }));
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: gate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(calls.length, 1, '副本新增的 test 脚本应被执行');
    assert.equal(res.ok, true, `应合并成功：${JSON.stringify(res)}`);
  } finally {
    cleanup(repo);
  }
});

/** 主目录（合并目标）写 package.json 并提交，否则漂移闸会拦。 */
async function commitTargetPackage(repo, scripts) {
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts }));
  const r = await rc(`git -C "${repo}" add -A && git -C "${repo}" -c user.name=t -c user.email=t@t commit -q -m pkg`, { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error(`commit pkg => ${r.code} ${r.stderr}`);
}

/** 劫持除 git / 判据子进程以外的一切命令，收集到 calls。 */
function commandGate(result, calls = []) {
  return async (command, opts) => {
    if (String(command).startsWith('git') || isConstraintCli(command)) return rc(command, opts);
    calls.push({ command, opts });
    return result();
  };
}

test('测试闸⑧：副本改写 scripts.test 不能自选测试命令 —— 改跑合并目标里的那句', async () => {
  // #189：目标的脚本随 makeRepo 在建副本前提交（两侧各改 package.json 会在合并树上撞冲突）。
  const target = 'node -e "process.exit(1)"';
  const { repo, wt, issue } = await makeRepo('rewrite', { test: target });
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } }));
    await commitCopy(wt); // #142：脏检查在测试闸之前
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: commandGate(() => ({ code: 1, timedOut: false, stdout: 'not ok 1 - target\n', stderr: '' }), calls),
    });
    assert.equal(calls.length, 1, '测试闸应跑一次');
    assert.equal(calls[0].command, target, `应改跑合并目标的脚本原文：${calls[0].command}`);
    assert.notEqual(calls[0].command, 'npm test', '不能跑副本自选的 npm test');
    assert.equal(calls[0].opts.cwd, repo, '跑在合并树上（主工作树）');
    const pathKey = Object.keys(calls[0].opts.env ?? {}).find((k) => k.toUpperCase() === 'PATH');
    assert.ok(pathKey, `应前置 node_modules/.bin：${JSON.stringify(calls[0].opts.env)}`);
    assert.ok(String(calls[0].opts.env[pathKey]).startsWith(join(repo, 'node_modules', '.bin')), 'PATH 首位是合并树的 .bin');
    assert.equal(res.ok, false, '目标脚本失败就不该合并');
    assert.equal(res.code, 'TEST_FAILED', `错误码应为 TEST_FAILED：${res.code}`);
    assert.ok((res.reason ?? '').includes(target), `回执应说明跑的是目标脚本：${res.reason ?? ''}`);
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑨：目标与副本脚本相同 → 仍走 npm test（不回归）', async () => {
  const { repo, wt, issue } = await makeRepo('same');
  try {
    const script = 'node -e ""';
    await commitTargetPackage(repo, { test: script });
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: script } }));
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: commandGate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(calls.length, 1, 'npm test 被跑了一次');
    assert.equal(calls[0].command, 'npm test', `脚本相同时不该改跑原文：${calls[0].command}`);
    // #208：npm test 路径现在也注 env —— 但只为把 homedir() 的落点挪进一次性目录（#147 会写生产状态）。
    // #365：再多注一个 `CONCERTO_SHARD_DURATIONS=off` —— 闸只跑不校准（spawn 风暴下量到的耗时会把全仓装箱带歪）。
    const home = calls[0].opts.env ?? {};
    assert.ok(home.HOME && home.USERPROFILE, `npm test 路径应隔离 HOME/USERPROFILE：${JSON.stringify(home)}`);
    assert.equal(home.HOME, home.USERPROFILE, 'HOME 与 USERPROFILE 指向同一个一次性目录');
    assert.notEqual(home.HOME, process.env.HOME ?? process.env.USERPROFILE, '不能是开发者的真实 home');
    // 具名断言而不是「键数 == N」：键数谁都可以改个数字变绿，这里钉的是「多出来的那个键就是它」。
    assert.deepEqual(Object.keys(home).sort(), ['CONCERTO_SHARD_DURATIONS', 'HOME', 'USERPROFILE'],
      `只注闸自己的校准开关，其余保留 npm 生命周期环境：${JSON.stringify(home)}`);
    assert.equal(home.CONCERTO_SHARD_DURATIONS, 'off', '闸跑测时不读不写耗时表（风暴量级会把装箱带歪）');
    assert.equal(res.ok, true, `应合并成功：${JSON.stringify(res)}`);
    assert.ok((res.note ?? '').includes('npm test 通过'), `回执应带通过注记：${res.note ?? ''}`);
  } finally {
    cleanup(repo);
  }
});

// #71：闸接管 npm（解析/执行/生命周期）。改写路径下 npm 忠于 cwd，副本永远能自选命令 —— 不能再委托它。
test('测试闸⑩：目标 test 是 npm 系再派发型 → TEST_UNVERIFIED，一条命令都不跑', async () => {
  const { repo, wt, issue } = await makeRepo('redispatch', { test: 'npm run test:unit' });
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e ""' } }));
    await commitCopy(wt); // #142：脏检查在测试闸之前
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: commandGate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, false, '再派发型目标脚本应拒合并');
    assert.equal(res.code, 'TEST_UNVERIFIED', `错误码应为 TEST_UNVERIFIED：${res.code}`);
    assert.ok((res.reason ?? '').includes('再派发'), `回执应说明再派发：${res.reason ?? ''}`);
    assert.equal(calls.length, 0, `不该跑任何命令（npm 会读副本的 scripts）：${JSON.stringify(calls.map((c) => c.command))}`);
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑪：目标有 pretest → 改写路径按 pretest → test 顺序跑原文', async () => {
  const pre = 'node -e "process.exit(0)"';
  const body = 'node -e "console.log(1)"';
  const { repo, wt, issue } = await makeRepo('pretest', { pretest: pre, test: body });
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(1)"' } }));
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: commandGate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, true, `应合并成功：${JSON.stringify(res)}`);
    assert.deepEqual(calls.map((c) => c.command), [pre, body], `应按 pretest → test 顺序跑原文：${JSON.stringify(calls.map((c) => c.command))}`);
    assert.ok(calls.every((c) => c.opts.cwd === repo), '每一段都跑在合并树上');
    const pathKey = Object.keys(calls[0].opts.env ?? {}).find((k) => k.toUpperCase() === 'PATH');
    assert.ok(pathKey, '每段都应前置 node_modules/.bin');
    assert.ok(String(calls[0].opts.env[pathKey]).startsWith(join(repo, 'node_modules', '.bin')), 'PATH 首位是合并树的 .bin');
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑫：目标 posttest 失败 → TEST_FAILED，回执点名 posttest', async () => {
  const post = 'node -e "process.exit(1)"';
  const { repo, wt, issue } = await makeRepo('postfail', { test: 'node -e ""', posttest: post });
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } }));
    await commitCopy(wt); // #142：脏检查在测试闸之前
    const calls = [];
    // 只有 posttest 红：按调用序给结果，test 段必须先绿，否则测不到 posttest。
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: commandGate(() => (calls.length === 1
        ? { code: 0, timedOut: false, stdout: 'test ok\n', stderr: '' }
        : { code: 1, timedOut: false, stdout: 'post broke\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, false, 'posttest 没过不该合并（npm 语义 fail-closed）');
    assert.equal(res.code, 'TEST_FAILED', `错误码应为 TEST_FAILED：${res.code}`);
    assert.ok((res.reason ?? '').includes('posttest'), `回执应点名 posttest：${res.reason ?? ''}`);
    assert.deepEqual(calls.map((c) => c.command), ['node -e ""', post], 'test 之后才跑 posttest');
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑬：npm 系 pretest（npm run build）→ TEST_UNVERIFIED，不执行', async () => {
  const { repo, wt, issue } = await makeRepo('prebuild', { pretest: 'npm run build', test: 'node -e ""' });
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } }));
    await commitCopy(wt); // #142：脏检查在测试闸之前
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: commandGate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, false, 'npm 系 pretest 应拒合并');
    assert.equal(res.code, 'TEST_UNVERIFIED', `错误码应为 TEST_UNVERIFIED：${res.code}`);
    assert.ok((res.reason ?? '').includes('再派发'), `回执应说明再派发：${res.reason ?? ''}`);
    assert.equal(calls.length, 0, '不该跑任何命令');
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑭：npm 系再派发藏在命令中段（&& / ; / |）也要拒 —— 只锚段首等于漏', async () => {
  // 段切分本身：命令里任何位置的 npm 系都算，引号内的字面量不算（`echo "npm test"` 只是打印）。
  for (const cmd of ['npm test', 'pnpm -s test', 'node prep.js && npm run test:unit', 'node prep.js; yarn test', 'echo hi | bun run x']) {
    assert.equal(delegatesToNpm(cmd), true, `应判为再派发：${cmd}`);
  }
  for (const cmd of ['node -e "console.log(\'npm test\')"', 'npx vitest run', 'node --test test/*.test.mjs', 'node -e "process.exit(0)"']) {
    assert.equal(delegatesToNpm(cmd), false, `不该判为再派发：${cmd}`);
  }

  // 走完整 mergeWorkspace：主干 `node prep.js && npm run test:unit`，副本把 test:unit 重定义成假绿。
  const { repo, wt, issue } = await makeRepo('delegate', { test: 'node prep.js && npm run test:unit' });
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } }));
    await commitCopy(wt); // #142：脏检查在测试闸之前
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: commandGate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, false, '中段再派发应拒合并');
    assert.equal(res.code, 'TEST_UNVERIFIED', `错误码应为 TEST_UNVERIFIED：${res.code}`);
    assert.ok((res.reason ?? '').includes('再派发'), `回执应说明再派发：${res.reason ?? ''}`);
    assert.equal(calls.length, 0, `不该跑任何命令：${JSON.stringify(calls.map((c) => c.command))}`);
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑮：未改写路径也拒再派发 —— 副本只改 test:unit 不改 test 也能假绿', async () => {
  // 主干 test 是 `npm run test:unit`，副本把 test 保持一字不差（rewritten=false，旧实现在这里直接跑 npm test
  // 零检查），只把 test:unit 重定义成 process.exit(0)。npm 忠于 cwd，照样假绿 —— 守卫必须在选路径之前。
  const { repo, wt, issue } = await makeRepo('delegate-same', { test: 'npm run test:unit', 'test:unit': 'node --test' });
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({
      name: 'x',
      scripts: { test: 'npm run test:unit', 'test:unit': 'node -e "process.exit(0)"' },
    }));
    await commitCopy(wt); // #142：脏检查在测试闸之前
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: commandGate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, false, '未改写路径的再派发也应拒合并');
    assert.equal(res.code, 'TEST_UNVERIFIED', `错误码应为 TEST_UNVERIFIED：${res.code}`);
    assert.ok((res.reason ?? '').includes('再派发'), `回执应说明再派发：${res.reason ?? ''}`);
    assert.equal(calls.length, 0, `不该跑任何命令：${JSON.stringify(calls.map((c) => c.command))}`);
  } finally {
    cleanup(repo);
  }
});

// ---------------------------------------------------------------------------
// #145：自动合并与手动合并并行 —— 半拆副本上跑出假 TEST_FAILED 并写进已 DONE 的台账。
// 三类回归：①闸跑动期间另一条路径落地（快照过期）；②副本已拆到一半（没有 package.json）；
// ③已 DONE 的单不接受新闸码。
// ---------------------------------------------------------------------------

/** 台账里先有一行（真实路径的 issue 一定在台账里；mergeWorkspace 的现读/闸码都读它）。 */
async function seedIssue(repo, wt, extra = {}) {
  await upsertIssue(repo, {
    id: '69', worktree: wt, status: 'REVIEW', write_scope: ['**'],
    review: { verdict: 'PASS', by: 'reviewer-1', at: new Date().toISOString() },
    ...extra,
  });
}

test('#146①：真并发 —— 第一路挂在合并树的 npm test、第二路被 MERGE_IN_PROGRESS 挡住，失败闸码不得落盘', async () => {
  const { repo, wt, issue } = await makeRepo('race-real', { test: 'node -e ""' });
  try {
    await seedIssue(repo, wt);
    // 第一路（手动合并）挂在 npm test 上；第二路跑完再放行 —— 不靠 setTimeout 猜窗口，
    // 用可控 runCommand 把顺序钉死。旧用例不是这样：两条路套同一把进程内锁（实际串行），
    // 「落地」由假 npm test 自己 git merge + upsertIssue(DONE) 造出来，等于没测并发（#146）。
    // #189 改了并发窗口的形状：测试闸在合并之后跑，于是第一路在 npm test 上时**合并树已经摆进
    // 工作区**（MERGE_HEAD 在）。第二路这时不能把它当「用户漂移」、更不能叠上去 —— 它该被 MERGE_IN_PROGRESS 挡住。
    let releaseFirst;
    const held = new Promise((r) => { releaseFirst = r; });
    let markAtTest;
    const atTest = new Promise((r) => { markAtTest = r; });
    const runFirst = async (command, opts) => {
      if (isConstraintCli(command)) return rc(command, opts);
      if (String(command).startsWith('npm test')) {
        markAtTest();
        await held;
        return { code: 1, timedOut: false, stdout: 'not ok 1 - flaky\n', stderr: '' };
      }
      return rc(command, opts);
    };
    const runSecond = async (command, opts) => {
      if (isConstraintCli(command)) return rc(command, opts);
      if (String(command).startsWith('npm test')) return { code: 0, timedOut: false, stdout: 'ok\n', stderr: '' };
      return rc(command, opts);
    };
    const first = mergeWorkspace({ issue: { ...issue }, dir: repo, runCommand: runFirst });
    await atTest; // 第一路确实停在 npm test 上（此时合并树已在工作区、未提交）
    const second = await mergeWorkspace({ issue: { ...issue }, dir: repo, runCommand: runSecond });
    assert.equal(second.ok, false, `第二路不该叠在别人的合并树上：${JSON.stringify(second)}`);
    assert.equal(second.code, 'MERGE_IN_PROGRESS', `第二路应被 MERGE_IN_PROGRESS 挡住：${second.code}`);
    const beforeAbort = await getIssue(repo, '69');
    assert.equal(String(beforeAbort.status).toUpperCase(), 'REVIEW', '第一路还没结论，状态不动');
    releaseFirst();
    const firstRes = await first;
    assert.equal(firstRes.ok, false);
    assert.equal(firstRes.code, 'TEST_FAILED', `第一路的闸结论是 TEST_FAILED：${firstRes.code}`);
    // 合并树红就该撤净：没有合并提交、没有 MERGE_HEAD、工作区干净（台账目录不算漂移）。
    const afterAbort = await rc(`git -C "${repo}" status --porcelain`, { timeoutMs: 30000 });
    const strayLines = String(afterAbort.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !l.includes('.Concerto'));
    assert.deepEqual(strayLines, [], `abort 之后工作区应干净：${String(afterAbort.stdout)}`);
    const headLine = await rc(`git -C "${repo}" rev-parse --verify -q MERGE_HEAD`, { timeoutMs: 30000 });
    assert.notEqual(headLine.code, 0, 'MERGE_HEAD 应已消失');
    const log0 = await rc(`git -C "${repo}" log --oneline`, { timeoutMs: 30000 });
    assert.equal(String(log0.stdout).split('\n').filter((l) => l.includes('merge issue-69')).length, 0, '合并树红不该留下合并提交');

    // 第二路重试（这次没人挡）：落地成功、mergeCommit 在册、DONE 还没写 —— 这就是 #146 的中断窗口。
    const landed = await mergeWorkspace({ issue: { ...issue }, dir: repo, runCommand: runSecond });
    assert.equal(landed.ok, true, `重试应落地：${JSON.stringify(landed)}`);
    const mid = await getIssue(repo, '69');
    assert.equal(String(mid.status).toUpperCase(), 'REVIEW', '此时 settleIssue 还没写 DONE（中断窗口）');
    assert.ok(mid.mergeCommit, `mergeCommit 应在册：${JSON.stringify(mid.mergeCommit)}`);
    assert.equal(mid.gate?.code, undefined, `已落地单不该被写入拒因码：${JSON.stringify(mid.gate)}`);
    assert.equal(mid.gate?.test?.ranOn, 'merge-tree', `gate.test 应记合并树：${JSON.stringify(mid.gate)}`);

    // 落在窗口之后的失败重试：不得把闸码写进已落地的单，回执要同时点明中断窗口。
    const late = await mergeWorkspace({ issue: { ...issue }, dir: repo, runCommand: runFirst });
    assert.equal(late.ok, false);
    assert.equal(late.code, 'ALREADY_MERGED', `已落地应回 ALREADY_MERGED：${late.code}`);
    assert.ok((late.reason ?? '').includes('已落地但未结案'), `回执应明写中断窗口：${late.reason ?? ''}`);
    // #210 审校②：闸内部只描述状态 —— 收尾由调用方（工具层的 settleAlreadyMerged）自动做，
    // 在这里塞「人工收尾命令」会和下一行「台账已按此收尾为 DONE」直接自相矛盾。
    assert.doesNotMatch(late.reason ?? '', /code_op set id=\d+ status=DONE/, `闸内部不该再给人工命令：${late.reason ?? ''}`);
    const stillClean = await getIssue(repo, '69');
    assert.equal(stillClean.gate?.code, undefined, `已落地单不该被写入闸码：${JSON.stringify(stillClean.gate)}`);

    // 第一路跑完才补 DONE（= landMerge 的 settleIssue 落在窗口之后）。
    const land = await landMerge({ dir: repo, issue: { ...issue }, id: '69', runCommand: runSecond, mergeCommit: landed.mergeCommit });
    assert.equal(land.ok, true, `落地善后应成功：${JSON.stringify(land)}`);
    const log = await rc(`git -C "${repo}" log --oneline`, { timeoutMs: 30000 });
    assert.equal(String(log.stdout).split('\n').filter((l) => l.includes('merge issue-69')).length, 1, '主干只应有一个合并提交');
    const row = await getIssue(repo, '69');
    assert.equal(String(row.status).toUpperCase(), 'DONE');
    assert.equal(row.gate?.code, undefined, `已落地单不该被写入闸码：${JSON.stringify(row.gate)}`);
    // 落地后 gate.test 仍在：它是「这单合进来之前测过合并树」的证据，不该被落地清掉。
    assert.equal(row.gate?.test?.ranOn, 'merge-tree', `落地后 gate.test 应保留：${JSON.stringify(row.gate)}`);
  } finally {
    cleanup(repo);
  }
});

test('#146②：mergeCommit 在册但 DONE 未写 → ALREADY_MERGED 并说清中断窗口', async () => {
  const { repo, wt, issue } = await makeRepo('interrupt');
  try {
    await seedIssue(repo, wt, { mergeCommit: 'fedcba654321' });
    const calls = [];
    const res = await mergeWorkspace({
      issue: { ...issue }, dir: repo,
      runCommand: commandGate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ALREADY_MERGED', `中断窗口应回 ALREADY_MERGED：${res.code}`);
    assert.equal(res.mergeCommit, 'fedcba654321', '回执应带台账里的合并提交');
    assert.ok((res.reason ?? '').includes('已落地但未结案'), `回执应说清中断窗口：${res.reason ?? ''}`);
    // #210 审校②：闸内部只述状态（收尾由工具层自动做；命令只留在真没有自动收尾的出口）。
    assert.doesNotMatch(res.reason ?? '', /code_op set id=\d+ status=DONE/, `闸内部不该再给人工命令：${res.reason ?? ''}`);
    assert.equal(calls.length, 0, '已落地不该跑测试闸');
    const row = await getIssue(repo, '69');
    assert.equal(row.gate, undefined, `不该写入闸码：${JSON.stringify(row.gate)}`);
  } finally {
    cleanup(repo);
  }
});

test('#146③：mergeCommit 在册但副本没了 → NO_WORKSPACE 也带人工收尾出路', async () => {
  const { repo, wt, issue } = await makeRepo('interrupt-nowt');
  try {
    await seedIssue(repo, wt, { mergeCommit: 'fedcba654321' });
    // 副本已被拆：台账 worktree 指针没了。旧文案只说「其实已合并」，DONE 补不上也没人知道。
    const res = await mergeWorkspace({ issue: { ...issue, worktree: undefined, mergeCommit: 'fedcba654321' }, dir: repo, runCommand: rc });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'NO_WORKSPACE', `应回 NO_WORKSPACE：${res.code}`);
    assert.ok((res.reason ?? '').includes('code_op set id=69 status=DONE'), `回执应给人工收尾命令：${res.reason ?? ''}`);
    const row = await getIssue(repo, '69');
    assert.equal(String(row.status).toUpperCase(), 'REVIEW', '人工收尾前状态保持原样');
  } finally {
    cleanup(repo);
  }
});

test('#145②：副本被拆到一半（没有 package.json）→ TEST_UNVERIFIED，不写 gate', async () => {
  const { repo, wt, issue } = await makeRepo('halfclean', { test: 'node -e ""' });
  try {
    await seedIssue(repo, wt);
    // 清理拆到一半：package.json 已删，别的文件还在（isShellWorkspace 只认整棵树无文件，认不出这棵）。
    const rm = await rc(`git -C "${wt}" rm -q package.json`, { timeoutMs: 30000 });
    if (rm.code !== 0) throw new Error(`git rm 失败：${rm.stderr}`);
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: commandGate(() => ({ code: 1, timedOut: false, stdout: 'MODULE_NOT_FOUND\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, false, '该拒合并');
    assert.equal(res.code, 'TEST_UNVERIFIED', `半拆副本应判不了，不是 TEST_FAILED：${res.code}`);
    assert.ok((res.reason ?? '').includes('git log --grep'), `回执应给人查证的路：${res.reason ?? ''}`);
    assert.equal(calls.length, 0, '不该在跑不起来的副本里跑测试');
    const row = await getIssue(repo, '69');
    assert.equal(row.gate, undefined, `判不了不该落闸码：${JSON.stringify(row.gate)}`);
  } finally {
    cleanup(repo);
  }
});

test('#145③：台账已 DONE + mergeCommit 后再拿旧快照合并 → ALREADY_MERGED，不跑闸', async () => {
  const { repo, wt, issue } = await makeRepo('done');
  try {
    await seedIssue(repo, wt, { status: 'DONE', mergeCommit: 'abcdef123456', mergedAt: new Date().toISOString() });
    const calls = [];
    // issue 是进门那一刻的快照（status 还是 REVIEW）—— 现读台账必须把它拦下来。
    const stale = { ...issue, status: 'REVIEW' };
    const res = await mergeWorkspace({
      issue: stale, dir: repo,
      runCommand: commandGate(() => ({ code: 1, timedOut: false, stdout: 'not ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ALREADY_MERGED', `应回 ALREADY_MERGED：${res.code}`);
    assert.equal(res.mergeCommit, 'abcdef123456', '回执应带台账里的合并提交');
    assert.equal(calls.length, 0, '不该跑任何闸');
    const row = await getIssue(repo, '69');
    assert.equal(row.gate, undefined, `不该写入闸码：${JSON.stringify(row.gate)}`);
  } finally {
    cleanup(repo);
  }
});

// #189 的核心：这条改动两侧各自绿、合成之后才红 —— 以前跑副本，红着进了主干（#174×#178）。
// 现在闸跑合并树：合进来、跑红、abort，主干一行不动。
test('测试闸⑯（#189）：两侧各自绿、合并后红 → 合并树上的红必须拦下（TEST_FAILED + 用例名 + 未落地）', async () => {
  const script = 'node run-test.js';
  const { repo, wt, issue } = await makeRepo('merged-red', { test: script });
  const commit = async (dir) => {
    const r = await rc(`git -C "${dir}" add -A && git -C "${dir}" -c user.name=t -c user.email=t@t commit -q -m sync`, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`commit => ${r.code} ${r.stderr}`);
  };
  try {
    // 目标侧：a.txt + 只看「两份是否同时在」的用例。
    const runTest = [
      "const fs = require('node:fs');",
      "if (fs.existsSync('a.txt') && fs.existsSync('b.txt')) {",
      "  console.log('✖ 两侧各留一份，合成后两份都在');",
      '  process.exit(1);',
      '}',
      "console.log('ok');",
      '',
    ].join('\n');
    writeFileSync(join(repo, 'run-test.js'), runTest);
    writeFileSync(join(repo, 'a.txt'), 'A\n');
    await commit(repo);
    // 副本侧：同一份用例 + b.txt（同一处不改，只有行为冲突 —— 合并是干净的）。
    writeFileSync(join(wt, 'run-test.js'), runTest);
    writeFileSync(join(wt, 'b.txt'), 'B\n');
    await commit(wt);

    // 两侧各自跑：都是绿的（这就是「各自绿」的证据，别靠嘴说）。
    const targetAlone = await rc(script, { cwd: repo, timeoutMs: 60000 });
    assert.equal(targetAlone.code, 0, `目标侧单独跑应绿：${targetAlone.stdout}${targetAlone.stderr}`);
    const copyAlone = await rc(script, { cwd: wt, timeoutMs: 60000 });
    assert.equal(copyAlone.code, 0, `副本侧单独跑应绿：${copyAlone.stdout}${copyAlone.stderr}`);

    const headBefore = String((await rc(`git -C "${repo}" rev-parse HEAD`, { timeoutMs: 30000 })).stdout).trim();
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: (command, opts) => rc(command, opts) });
    assert.equal(res.ok, false, `合并树红就必须拒：${JSON.stringify(res)}`);
    assert.equal(res.code, 'TEST_FAILED', `错误码应为 TEST_FAILED：${res.code}`);
    assert.ok((res.reason ?? '').includes('合并树'), `回执应说清测的是合并树：${res.reason ?? ''}`);
    assert.ok((res.reason ?? '').includes('两侧各留一份'), `回执应点名失败的用例：${res.reason ?? ''}`);
    // 未落地：主干 sha 前后相同（不存在「合了又 revert」的中间态）、MERGE_HEAD 已撤、工作区干净。
    assert.equal(String((await rc(`git -C "${repo}" rev-parse HEAD`, { timeoutMs: 30000 })).stdout).trim(), headBefore, '主干 HEAD 必须与合并前一字不差');
    const log = await rc(`git -C "${repo}" log --oneline`, { timeoutMs: 30000 });
    assert.equal(String(log.stdout).split('\n').filter((l) => l.includes('merge issue-69')).length, 0, '合并树红不该留下合并提交');
    const mergeHead = await rc(`git -C "${repo}" rev-parse --verify -q MERGE_HEAD`, { timeoutMs: 30000 });
    assert.notEqual(mergeHead.code, 0, 'MERGE_HEAD 应已消失');
    const status = await rc(`git -C "${repo}" status --porcelain`, { timeoutMs: 30000 });
    const stray = String(status.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !l.includes('.Concerto'));
    assert.deepEqual(stray, [], `abort 之后工作区应干净：${String(status.stdout)}`);
    assert.ok(!existsInRepo(repo, 'b.txt'), '副本的文件不该被合进来');
    // 证据落账：拒因 + 合并树 + 失败的用例名。
    const row = await getIssue(repo, '69');
    assert.equal(row.gate?.code, 'TEST_FAILED', `闸码应落账：${JSON.stringify(row.gate)}`);
    assert.equal(row.gate?.ranOn, 'merge-tree', `拒因应记合并树：${JSON.stringify(row.gate)}`);
    assert.ok((row.gate?.cases ?? []).some((c) => c.includes('两侧各留一份')), `失败的用例名应落账：${JSON.stringify(row.gate?.cases)}`);
    assert.ok(row.gate?.mergeHead, 'mergeHead 应落账（否则不知道测的是谁）');
  } finally {
    cleanup(repo);
  }
});

// #210（#189 遗留）：分支已是主干祖先时 `merge --no-ff --no-commit` exit 0、不留 MERGE_HEAD、工作区干净，
// 随后 commit 无东西可提交而 exit 1 —— 旧实现落成 COMMIT_FAILED「合并树已就绪但提交失败」，把人指去查提交。
// 现在合并前先 `merge-base --is-ancestor`：命中就 ALREADY_MERGED，且**一步都不碰工作区**。
test('#210①：副本分支已是主干祖先 → ALREADY_MERGED，不跑 merge/测试/commit，也不 reset --hard', async () => {
  const { repo, wt, issue } = await makeRepo('ancestor');
  try {
    // 真仓造形态：先把副本分支合进主干（--no-ff 留一个真 merge commit），再在主干上提交一次改动。
    // 那个提交就是「被 reset --hard 抹掉」的探针，也是「HEAD 前进了」的证据。
    const g = async (cmd) => {
      const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
      if (r.code !== 0) throw new Error(`git ${cmd} => ${r.code} ${r.stderr}`);
      return r;
    };
    await g('-c user.name=t -c user.email=t@t merge --no-ff -q -m "merge copy" issue-69');
    writeFileSync(join(repo, 'after.txt'), 'AFTER\n');
    await g('add -A');
    await g('-c user.name=t -c user.email=t@t commit -q -m after');
    const headBefore = String((await g('rev-parse HEAD')).stdout).trim();
    // 祖先关系是真的（不是靠断言自说自话）。
    assert.equal((await g('merge-base --is-ancestor issue-69 HEAD')).code, 0, '前置：分支应已是祖先');

    // 记下走过哪些命令：这条路径一条都不该出现（尤其 merge / commit / reset / abort）。
    const seen = [];
    const runner = async (command, opts) => {
      seen.push(Array.isArray(command) ? command.join(' ') : String(command));
      return rc(command, opts);
    };
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: runner });

    assert.equal(res.code, 'ALREADY_MERGED', `已是祖先应回 ALREADY_MERGED：${JSON.stringify(res)}`);
    assert.ok((res.reason ?? '').includes('已在主干'), `回执应说清内容已在主干里：${res.reason ?? ''}`);
    assert.ok((res.reason ?? '').includes('不需要合并'), `回执应说不需要合并：${res.reason ?? ''}`);
    assert.ok((res.reason ?? '').includes('不是「提交失败」'), `回执要明确不是提交失败（别把人指去查提交）：${res.reason ?? ''}`);
    // 现场没动：HEAD 一字不差、探针文件还在、没有新的合并提交、MERGE_HEAD 不在。
    assert.equal(String((await g('rev-parse HEAD')).stdout).trim(), headBefore, 'HEAD 必须与调用前一致（不该多出合并提交）');
    assert.equal(readFileSync(join(repo, 'after.txt'), 'utf8'), 'AFTER\n', '工作区不许被 reset --hard');
    assert.equal((await g('log --oneline')).stdout.split('\n').filter((l) => l.includes('merge issue-69')).length, 0, '不该再产出第二个合并提交');
    assert.notEqual((await rc(`git -C "${repo}" rev-parse --verify -q MERGE_HEAD`, { timeoutMs: 30000 })).code, 0, 'MERGE_HEAD 不该出现');
    // 一条都没跑：merge / commit / reset / abort 全不该出现在这条路径上。
    const forbidden = seen.filter((c) => /--no-commit|\bcommit --no-edit|\breset\b|--abort/.test(c));
    assert.deepEqual(forbidden, [], `已经是祖先就不该动工作区：${JSON.stringify(forbidden)}`);
    // 证据落账：码 + scene（「已在主干的 <sha> 里」）。
    const row = await getIssue(repo, '69');
    assert.equal(row.gate?.code, 'ALREADY_MERGED', `闸码应落账：${JSON.stringify(row.gate)}`);
    assert.equal(row.gate?.ranOn, 'ancestry', `闸应记合成前预判：${JSON.stringify(row.gate)}`);
    assert.ok(String(row.gate?.scene ?? '').includes('已在主干'), `gate.scene 应写清已在主干：${JSON.stringify(row.gate?.scene)}`);
    assert.ok(String(row.gate?.scene ?? '').includes(headBefore.slice(0, 12)), `gate.scene 应带主干 sha：${JSON.stringify(row.gate?.scene)}`);
  } finally {
    cleanup(repo);
  }
});

// #210②：真冲突仍落原有的 MERGE_CONFLICT（新预判不许把它吞掉），且 abort 后工作区干净。
test('#210②：两侧改同一行 → 仍落 MERGE_CONFLICT，主干回到合入前（不残留合并态）', async () => {
  const { repo, wt, issue } = await makeRepo('conflict');
  try {
    // 副本侧已改 src.txt（CHANGED），这里让主干改同一行 → 真冲突。
    writeFileSync(join(repo, 'src.txt'), 'MAIN\n');
    const c = await rc(`git -C "${repo}" add -A && git -C "${repo}" -c user.name=t -c user.email=t@t commit -q -m main-side`, { timeoutMs: 60000 });
    assert.equal(c.code, 0, `前置提交失败：${c.stderr}`);

    const res = await mergeWorkspace({ issue, dir: repo, runCommand: (command, opts) => rc(command, opts) });
    assert.equal(res.code, 'MERGE_CONFLICT', `真冲突应回 MERGE_CONFLICT：${JSON.stringify(res)}`);
    assert.ok(readFileSync(join(repo, 'src.txt'), 'utf8').includes('MAIN'), '冲突时主干应回到自己的版本（abort 生效）');
    assert.notEqual((await rc(`git -C "${repo}" rev-parse --verify -q MERGE_HEAD`, { timeoutMs: 30000 })).code, 0, 'abort 后 MERGE_HEAD 应消失');
    const status = await rc(`git -C "${repo}" status --porcelain`, { timeoutMs: 30000 });
    const stray = String(status.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !l.includes('.Concerto'));
    assert.deepEqual(stray, [], `abort 之后工作区应干净：${String(status.stdout)}`);
  } finally {
    cleanup(repo);
  }
});

// #210③：正常合并照旧落地（新预判不误伤）。
test('#210③：分支真有改动 → 正常合并落地（ALREADY_MERGED 不误报）', async () => {
  const { repo, issue } = await makeRepo('normal');
  try {
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: (command, opts) => rc(command, opts) });
    assert.equal(res.ok, true, `正常合并应成功：${JSON.stringify(res)}`);
    assert.equal(res.code, undefined, `不该带回拒因码：${res.code}`);
    assert.ok(readFileSync(join(repo, 'src.txt'), 'utf8').includes('CHANGED'), '改动已落地');
  } finally {
    cleanup(repo);
  }
});

// #210④：`commit` 失败但**没有 MERGE_HEAD** —— 不能报「提交失败」，也不许 reset --hard（现场原样留人）。
// 祖先预判上线后真 git 不会再产出这个形态（①拦下了），所以只替身这两条命令、其余走真 git：
// MERGE_HEAD / status 都在真仓里跑，判的是「无 MERGE_HEAD 时怎么落账」。
test('#210④：commit 失败且无 MERGE_HEAD → MERGE_TREE_NOT_STAGED，附 status 原文、不 reset --hard', async () => {
  const { repo, issue } = await makeRepo('not-staged');
  try {
    const seen = [];
    const runner = async (command, opts) => {
      const text = Array.isArray(command) ? command.join(' ') : String(command);
      seen.push(text);
      if (text.includes('merge --no-ff --no-commit')) {
        // 假装合并树已摆好（真 git 里这份形态已由 ① 拦掉），但没留下 MERGE_HEAD。
        return { command, code: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
      }
      if (text.includes('commit --no-edit')) {
        return { command, code: 1, signal: null, timedOut: false, stdout: '', stderr: 'nothing added to commit but untracked files present' };
      }
      return rc(command, opts);
    };
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: runner });

    assert.equal(res.code, 'MERGE_TREE_NOT_STAGED', `无 MERGE_HEAD 的 commit 失败应单独成码：${JSON.stringify(res)}`);
    assert.ok((res.reason ?? '').includes('没有 MERGE_HEAD'), `回执应点明没有 MERGE_HEAD：${res.reason ?? ''}`);
    assert.ok((res.reason ?? '').includes('不是「提交失败」'), `回执应纠正「提交失败」的方向：${res.reason ?? ''}`);
    assert.ok((res.reason ?? '').includes('git status --porcelain'), `回执应附 status 原文：${res.reason ?? ''}`);
    assert.ok((res.reason ?? '').includes('nothing added to commit'), `回执应带 commit stderr：${res.reason ?? ''}`);
    // 没 reset、也没 merge --abort：这条路径上没有可信的「回到合入前」参照。
    const cleaned = seen.filter((c) => /\breset\b|--abort/.test(c));
    assert.deepEqual(cleaned, [], `不该 reset --hard / abort：${JSON.stringify(cleaned)}`);
    const row = await getIssue(repo, '69');
    assert.equal(row.gate?.code, 'MERGE_TREE_NOT_STAGED', `闸码应落账：${JSON.stringify(row.gate)}`);
    assert.ok(String(row.gate?.scene ?? '').includes('MERGE_HEAD 不在'), `gate.scene 应记现场：${JSON.stringify(row.gate?.scene)}`);
  } finally {
    cleanup(repo);
  }
});

// ---------------------------------------------------------------------------
// #208：#189 把测试闸搬到**主工作树**之后，失败路径的兜底 `reset --hard HEAD` 会抹掉开发者在这
// 几分钟里的手改。两条都断言**盘上真实状态**（文件内容 + git status），不看回执说法。
// ---------------------------------------------------------------------------

/** 主工作树里，被合并之外的文件 + 一条必然红的测试。 */
async function makeHandEditCase(label) {
  const { repo, wt, issue } = await makeRepo(label);
  writeFileSync(join(repo, 'notes.txt'), 'ORIGINAL\n');
  const c = await rc(`git -C "${repo}" add -A && git -C "${repo}" -c user.name=t -c user.email=t@t commit -q -m notes`, { timeoutMs: 60000 });
  if (c.code !== 0) throw new Error(`commit notes => ${c.code} ${c.stderr}`);
  writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e ""' } }));
  await commitCopy(wt);
  return { repo, wt, issue };
}

/** 主工作树的未提交改动（台账目录不算）。 */
async function strayStatus(repo) {
  const res = await rc(`git -C "${repo}" status --porcelain`, { timeoutMs: 30000 });
  return String(res.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !l.includes('.Concerto'));
}

test('测试闸⑰（#208）：测试跑动期间出现合并之外的手改 → 不 reset --hard，手改留在盘上', async () => {
  const { repo, issue } = await makeHandEditCase('keep-hand');
  try {
    // 合并只触及 src.txt / package.json；notes.txt 不在里 —— 它在这时候的改动就是开发者的手改。
    // 模拟：测试还在跑的时候编辑器把 notes.txt 写了，随后测试红、闸要 abort。
    const run = async (command, opts) => {
      if (isConstraintCli(command)) return rc(command, opts);
      if (String(command).startsWith('npm test')) {
        writeFileSync(join(repo, 'notes.txt'), 'HAND EDIT\n');
        return { code: 1, timedOut: false, stdout: 'not ok 1 - merged\n', stderr: '' };
      }
      return rc(command, opts);
    };
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: run });
    assert.equal(res.ok, false, '测试红着不该合并');
    assert.equal(res.code, 'TEST_FAILED', `错误码应为 TEST_FAILED：${res.code}`);
    // 盘上真实状态：手改还在，且 git 看得见它（undo 掉就成了「抹掉开发者改动」）。
    assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8'), 'HAND EDIT\n', '手改被 reset --hard 抹掉了');
    assert.ok((await strayStatus(repo)).some((l) => l.includes('notes.txt')), '手改应仍是主树上的未提交改动');
    // 回执要说清没回退、点名路径、给人工处置命令 —— 否则人以为现场已经干净了。
    assert.ok((res.reason ?? '').includes('未硬回退'), `回执应说明未硬回退：${res.reason ?? ''}`);
    // #208 审校：只断言 includes('notes.txt') 会被「现场复核：…（M notes.txt）」满足 —— pathOf 把状态列
    // 一起削进路径（notes.txt → otes.txt）也照样绿。这里只认「合并之外的改动」那张表里的路径，
    // 并要求每一条都能在盘上 resolve：路径错一个字符就红。
    const kept = /处合并之外的改动（([^）]*)）/.exec(String(res.reason ?? ''))?.[1] ?? '';
    const keptPaths = kept.split('、').map((p) => p.trim()).filter(Boolean);
    assert.ok(keptPaths.length > 0, `回执应点名保留的路径：${res.reason ?? ''}`);
    for (const p of keptPaths) assert.ok(existsSync(join(repo, p)), `回执列出的路径「${p}」在盘上不存在（状态列被吃进路径了？）`);
    assert.ok(keptPaths.includes('notes.txt'), `回执应点名 notes.txt：${keptPaths.join('、')}`);
    assert.ok((res.reason ?? '').includes('git -C'), `回执应给可照抄的处置命令：${res.reason ?? ''}`);
    // 未落地：没有合并提交、合并带来的文件也没进来。
    const log = await rc(`git -C "${repo}" log --oneline`, { timeoutMs: 30000 });
    assert.equal(String(log.stdout).split('\n').filter((l) => l.includes('merge issue-69')).length, 0, '合并树红不该留下合并提交');
    assert.ok(!existsInRepo(repo, 'src.txt'), '副本的文件不该被合进来');
    // 现场也落账（不是只在回执里）。
    const row = await getIssue(repo, '69');
    assert.equal(row.gate?.code, 'TEST_FAILED', `闸码应落账：${JSON.stringify(row.gate)}`);
    assert.ok(String(row.gate?.scene ?? '').includes('未硬回退'), `gate.scene 应记未硬回退：${JSON.stringify(row.gate?.scene)}`);
  } finally {
    cleanup(repo);
  }
});

// #210⑤：工具层祖先命中 → ok:true 且台账收尾为 DONE（不再停在 REVIEW），不落新提交、不跑 build:web。
test('#210⑤：工具层祖先命中 → ok:true 且台账收尾为 DONE（不再停在 REVIEW），不落新提交', async () => {
  // #210 审校①：主干**必须**真有 build:web 脚本，否则「没跑构建」只是「压根没脚本」，证明不了缺陷。
  const { repo, wt, issue } = await makeRepo('ancestor-tool', { 'build:web': 'node -e ""' });
  try {
    const g = async (cmd) => {
      const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
      if (r.code !== 0) throw new Error(`git ${cmd} => ${r.code} ${r.stderr}`);
      return r;
    };
    // 真形态：副本分支先合进主干，主干再往前走一步 → 分支已是祖先。
    await g('-c user.name=t -c user.email=t@t merge --no-ff -q -m "merge copy" issue-69');
    writeFileSync(join(repo, 'after.txt'), 'AFTER\n');
    await g('add -A');
    await g('-c user.name=t -c user.email=t@t commit -q -m after');
    const headBefore = String((await g('rev-parse HEAD')).stdout).trim();
    const countBefore = String((await g('rev-list --count HEAD')).stdout).trim();
    // 工具层要先读到台账这一行（code_merge 进来先 getIssue）。
    await upsertIssue(repo, {
      id: '69', title: 'ancestor-tool', status: 'REVIEW', worktree: wt,
      write_scope: ['**'], review: issue.review,
    });

    // 收尾路径上的 build:web 不该被调用：拦下来记账，别真跑（真跑会改 lib/web-dist 再带出一个 chore 提交）。
    const seen = [];
    let buildRan = false;
    const runner = async (command, opts) => {
      const text = Array.isArray(command) ? command.join(' ') : String(command);
      seen.push(text);
      if (text.startsWith('npm run build:web')) { buildRan = true; return { command, code: 0, timedOut: false, stdout: '', stderr: '' }; }
      return rc(command, opts);
    };
    const tool = buildMergeTool({ workDir: () => repo, runCommand: runner });
    const res = await tool.execute({ id: '69', action: 'merge' }, { agent: null });

    assert.equal(res.ok, true, `已合过不是失败：${JSON.stringify(res)}`);
    assert.match(String(res.report), /已在主干/, `回执应说清内容已在主干：${res.report}`);
    assert.match(String(res.report), /DONE/, `回执应说清台账已收尾：${res.report}`);
    assert.doesNotMatch(String(res.report), /code_op set id=\d+ status=DONE/, `已自动收尾就不该再给人工命令：${res.report}`);
    const row = await getIssue(repo, '69');
    assert.equal(row.status, 'DONE', `台账必须收尾为 DONE（否则 pending 一直列）：${JSON.stringify(row)}`);
    assert.equal(row.mergeCommit, headBefore, 'mergeCommit 记那个已在主干上的 sha');
    // #210 审校③：闸码要清（归因只读 gate.code，收尾后留着它=把「已合过」记成一次闸拒绝），
    // 但现场证据留（ranOn 证明这条路径真跑过祖先预判）。
    assert.equal(row.gate?.code, undefined, `收尾后应清掉闸码：${JSON.stringify(row.gate)}`);
    assert.equal(row.gate?.ranOn, 'ancestry', `gate.ranOn 应保留：${JSON.stringify(row.gate)}`);
    assert.equal(buildRan, false, `已合过的单收尾不该在主干跑 build:web：${JSON.stringify(seen)}`);
    // 没有落地任何新提交：HEAD 与提交数都不变。
    assert.equal(String((await g('rev-parse HEAD')).stdout).trim(), headBefore, '不该多出提交');
    assert.equal(String((await g('rev-list --count HEAD')).stdout).trim(), countBefore, '提交数不该变');
  } finally {
    cleanup(repo);
  }
});

// #210⑥（回归，顺序）：祖先预判排在测试计划 / 覆盖率闸之前 —— 已合过的单不许先吃 TEST_UNVERIFIED。
// 形态：主干后来加了 test 脚本，副本（已合进主干）里没有 package.json → 旧顺序先报「副本跑不起来」。
test('#210⑥：已祖先 + 副本没有 package.json → 仍回 ALREADY_MERGED（不是 TEST_UNVERIFIED），不跑 npm', async () => {
  const { repo, issue, gate } = await makeRepo('ancestor-no-pkg');
  try {
    const g = async (cmd) => {
      const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
      if (r.code !== 0) throw new Error(`git ${cmd} => ${r.code} ${r.stderr}`);
      return r;
    };
    await g('-c user.name=t -c user.email=t@t merge --no-ff -q -m "merge copy" issue-69');
    // 主干此后才有 test 脚本；副本（已祖先、早已合掉）里没有 package.json。
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e ""' } }));
    await g('add -A');
    await g('-c user.name=t -c user.email=t@t commit -q -m add-test');
    assert.equal((await g('merge-base --is-ancestor issue-69 HEAD')).code, 0, '前置：分支应已是祖先');

    const calls = [];
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: gate(() => ({ code: 0, stdout: '', stderr: '' }), calls) });
    assert.equal(res.code, 'ALREADY_MERGED', `已祖先就不该走测试计划：${JSON.stringify(res)}`);
    assert.deepEqual(calls, [], '这条路径不该执行任何 npm 命令');
  } finally {
    cleanup(repo);
  }
});

// #210⑦（#210 审校 #6/#7）：三次往返的最后一跳 —— 对**已 DONE**的单再 `code_merge`。
// 这条路径只回 mergeCommit（不带给 ancestry/head），旧实现把它当「拿不到 mergeCommit」，
// 往 progress 写假证据，还白跑一遍拆副本 + 主干 `npm run build:web`。
test('#210⑦：已 DONE 的单再 code_merge → 只回执：不调 landMerge（不拆副本 / 不跑 build:web / 不写假证据）', async () => {
  const { repo, wt, issue } = await makeRepo('done-replay');
  try {
    const g = async (cmd) => {
      const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
      if (r.code !== 0) throw new Error(`git ${cmd} => ${r.code} ${r.stderr}`);
      return r;
    };
    // 主干必须真有 build:web 脚本，否则「没跑构建」是因为压根没脚本，证明不了这条缺陷。
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { 'build:web': 'node -e ""' } }));
    await g('add -A');
    await g('-c user.name=t -c user.email=t@t commit -q -m add-build');
    await g('-c user.name=t -c user.email=t@t merge --no-ff -q -m "merge copy" issue-69');
    const headSha = String((await g('rev-parse HEAD')).stdout).trim();
    await upsertIssue(repo, {
      id: '69', title: 'done-replay', status: 'DONE', worktree: wt, mergeCommit: headSha,
      mergedAt: new Date().toISOString(), write_scope: ['**'], review: issue.review,
    });

    const seen = [];
    const runner = async (command, opts) => {
      const text = Array.isArray(command) ? command.join(' ') : String(command);
      seen.push(text);
      if (text.startsWith('npm run build:web')) return { command, code: 0, timedOut: false, stdout: '', stderr: '' };
      return rc(command, opts);
    };
    const tool = buildMergeTool({ workDir: () => repo, runCommand: runner });
    const res = await tool.execute({ id: '69', action: 'merge' }, { agent: null });

    assert.equal(res.ok, true, `已合过不是失败：${JSON.stringify(res)}`);
    assert.match(String(res.report), /不需要再合/, `回执应说清不需要再合：${res.report}`);
    const row = await getIssue(repo, '69');
    assert.equal(row.status, 'DONE', '台账状态不该被改写');
    assert.equal(row.mergeCommit, headSha, 'mergeCommit 不该被改写');
    const progress = (Array.isArray(row.progress) ? row.progress : []).map((p) => String(p?.text ?? '')).join('\n');
    assert.ok(!progress.includes('拿不到 mergeCommit'), `不许往 progress 写假证据：${progress}`);
    assert.deepEqual(seen.filter((c) => c.includes('build:web')), [], `不该在主干跑 build:web：${JSON.stringify(seen)}`);
    assert.deepEqual(seen.filter((c) => /worktree (remove|prune)/.test(c)), [], `不该拆副本：${JSON.stringify(seen)}`);
    assert.ok(existsSync(wt), '副本不该被动过');
  } finally {
    cleanup(repo);
  }
});

// #210⑧（审校 #1）：`ALREADY_MERGED` ≠ 「有合并证据」。空壳副本那条生产者一个 sha 都没有 ——
// 工具层以前对它也无条件走 landMerge，把一条 READY 的单收成 DONE，progress 里还多一条
// 「合并已落地但拿不到 mergeCommit」的假证据，人再也看不见它。
test('#210⑧：空壳副本（台账无 mergeCommit）经工具层 → ok:false、台账不转 DONE、不写假证据', async () => {
  const { repo, wt, issue } = await makeRepo('shell-tool');
  try {
    const g = async (cmd) => {
      const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
      if (r.code !== 0) throw new Error(`git ${cmd} => ${r.code} ${r.stderr}`);
      return r;
    };
    // 复现 #126 现场：worktree 真摘掉、目录留成空壳，台账里没有任何合并证据。
    await g(`worktree remove --force "${wt}"`);
    mkdirSync(wt, { recursive: true });
    await upsertIssue(repo, {
      id: '69', title: 'shell-tool', status: 'READY', worktree: wt, write_scope: ['**'], review: issue.review,
    });

    const tool = buildMergeTool({ workDir: () => repo, runCommand: (command, opts) => rc(command, opts) });
    const res = await tool.execute({ id: '69', action: 'merge' }, { agent: null });

    assert.equal(res.ok, false, `没有合并证据不许说已合：${JSON.stringify(res)}`);
    // #210 审校⑤：「没有证据」是终态，码必须与可重试的 ALREADY_MERGED 分开 —— 按 code 重试的
    // 后来者不该把「永久无证据」当成「能再试一次」。
    assert.equal(res.code, 'ALREADY_MERGED_NO_EVIDENCE', `应是终态码：${res.code}`);
    assert.match(String(res.report), /没有合并证据/, `回执要点明没有证据：${res.report}`);
    assert.match(String(res.report), /台账\*\*没有\*\*转 DONE/, `回执要说清台账没转 DONE：${res.report}`);
    const row = await getIssue(repo, '69');
    assert.equal(row.status, 'READY', `台账不许被写成 DONE：${JSON.stringify(row)}`);
    assert.equal(String(row.mergeCommit ?? ''), '', '不许凭空写 mergeCommit');
    const progress = (Array.isArray(row.progress) ? row.progress : []).map((p) => String(p?.text ?? '')).join('\n');
    assert.ok(!progress.includes('合并已落地'), `不许往 progress 写「合并已落地」的假证据：${progress}`);
    assert.ok(!progress.includes('拿不到 mergeCommit'), `不许往 progress 写假证据：${progress}`);
  } finally {
    cleanup(repo);
  }
});

// #212①（#210 收尾遗留）：判「台账早已 DONE」以前读的是**调用方快照** —— 那是合并闸开跑（60 秒量级）
// 之前读的，闸跑完后台账可能已被另一路收尾成 DONE。拿旧快照判就走回落地序列：多两次台账写 +
// `git branch -D issue-N` + `git worktree prune`，与 collaboration.md「台账已是 DONE 就直接回执」相反。
// 这条把审校的探针固化成用例：调用方快照 REVIEW、盘上 DONE → 必须空操作。
test('#212①：调用方快照是 REVIEW、盘上已 DONE → 空操作，不删分支、不 prune 副本', async () => {
  const { repo, wt, issue } = await makeRepo('stale-snapshot');
  try {
    const g = async (cmd) => {
      const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
      if (r.code !== 0) throw new Error(`git ${cmd} => ${r.code} ${r.stderr}`);
      return r;
    };
    await g('-c user.name=t -c user.email=t@t merge --no-ff -q -m "merge copy" issue-69');
    const headSha = String((await g('rev-parse HEAD')).stdout).trim();
    // 盘上：这单早被另一路收尾成 DONE。
    await upsertIssue(repo, {
      id: '69', title: 'stale-snapshot', status: 'DONE', worktree: wt, mergeCommit: headSha,
      mergedAt: new Date().toISOString(), write_scope: ['**'], review: issue.review,
    });

    const seen = [];
    const runner = async (command, opts) => {
      seen.push(Array.isArray(command) ? command.join(' ') : String(command));
      return rc(command, opts);
    };
    // 调用方手里还是进门那一刻的快照（REVIEW）。
    const settled = await settleAlreadyMerged({
      dir: repo, issue: { ...issue, status: 'REVIEW', mergeCommit: undefined }, id: '69', runCommand: runner,
      res: { code: 'ALREADY_MERGED', mergeCommit: headSha, ancestry: { sha: headSha, branch: 'issue-69' } },
    });

    assert.equal(settled.settled, true, `台账已 DONE 就该空操作：${JSON.stringify(settled)}`);
    assert.equal(settled.sha, headSha, 'sha 取台账里那个已在主干上的');
    const touchedCopy = seen.filter((c) => /\bbranch\s+-D\b|worktree (remove|prune)/.test(c));
    assert.deepEqual(touchedCopy, [], `空操作不许拆副本/删分支：${JSON.stringify(touchedCopy)}`);
    assert.ok(existsSync(wt), '副本不该被动过');
    const row = await getIssue(repo, '69');
    assert.equal(row.status, 'DONE', '台账状态不该被改写');
    assert.equal(row.mergeCommit, headSha, 'mergeCommit 不该被改写');
  } finally {
    cleanup(repo);
  }
});

// #212②：降级路径 —— 台账读不出来时**不许**当成「没 DONE」去跑落地序列（那正是本单要堵的方向）。
test('#212②：台账读不出来 → 不回退跑落地序列（一条命令都不发、副本不动）', async () => {
  const { repo, wt, issue } = await makeRepo('unreadable-ledger');
  try {
    // 没有台账（.Concerto/issues 不存在）→ getIssue 现读为空。
    const sha = String((await rc(`git -C "${repo}" rev-parse HEAD`, { timeoutMs: 30000 })).stdout ?? '').trim();
    const seen = [];
    const runner = async (command, opts) => {
      seen.push(Array.isArray(command) ? command.join(' ') : String(command));
      return rc(command, opts);
    };
    const settled = await settleAlreadyMerged({
      dir: repo, issue: { ...issue, status: 'REVIEW' }, id: '69', runCommand: runner,
      res: { code: 'ALREADY_MERGED', mergeCommit: sha, ancestry: { sha, branch: 'issue-69' } },
    });

    assert.equal(settled.unreadable, true, `读不出台账要如实说：${JSON.stringify(settled)}`);
    assert.equal(settled.code, 'LEDGER_UNREADABLE', `应有独立码：${settled.code}`);
    assert.equal(settled.settled, undefined, '读不出来就不许说「早已收尾」');
    assert.deepEqual(seen, [], `读不出台账时一条命令都不该跑：${JSON.stringify(seen)}`);
    assert.ok(existsSync(wt), '副本不该被动过');
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑱（#208）：脏文件全属本次合并 → 正常回退，主树干净', async () => {
  const { repo, issue } = await makeHandEditCase('reset-merge');
  try {
    // 测试自己写脏一个**本次合并带来的**文件：它在合并触及集合里，撤掉它不需要动任何手改。
    const run = async (command, opts) => {
      if (isConstraintCli(command)) return rc(command, opts);
      if (String(command).startsWith('npm test')) {
        writeFileSync(join(repo, 'src.txt'), 'TEST SIDE WRITE\n');
        return { code: 1, timedOut: false, stdout: 'not ok 1 - merged\n', stderr: '' };
      }
      return rc(command, opts);
    };
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: run });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'TEST_FAILED', `错误码应为 TEST_FAILED：${res.code}`);
    // 盘上真实状态：合并现场撤净（工作区干净、MERGE_HEAD 不在、没留下合并提交）。
    assert.deepEqual(await strayStatus(repo), [], '脏文件全属合并时兜底回退应把工作区带回干净');
    const mergeHead = await rc(`git -C "${repo}" rev-parse --verify -q MERGE_HEAD`, { timeoutMs: 30000 });
    assert.notEqual(mergeHead.code, 0, 'MERGE_HEAD 应已消失');
    const log = await rc(`git -C "${repo}" log --oneline`, { timeoutMs: 30000 });
    assert.equal(String(log.stdout).split('\n').filter((l) => l.includes('merge issue-69')).length, 0, '不该留下合并提交');
    assert.ok(!existsInRepo(repo, 'src.txt'), '合并带来的文件应被撤掉');
    assert.ok(!(res.reason ?? '').includes('未硬回退'), `这条路径不该报未硬回退：${res.reason ?? ''}`);
  } finally {
    cleanup(repo);
  }
});

test('测试闸⑲（#343）：测试超时默认 900000ms，CONCERTO_MERGE_TEST_TIMEOUT_MS 生效，非法值回落默认', async () => {
  assert.equal(MERGE_TEST_TIMEOUT_DEFAULT_MS, 900000, '默认超时 15 分钟');
  for (const bad of [undefined, '', '  ', 'abc', '0', '-1', '1.5', 'Infinity', 'NaN', '10s']) {
    const env = bad === undefined ? {} : { CONCERTO_MERGE_TEST_TIMEOUT_MS: bad };
    assert.equal(mergeTestTimeoutMs(env), 900000, `非法值应回落默认：${String(bad)}`);
  }
  assert.equal(mergeTestTimeoutMs({ CONCERTO_MERGE_TEST_TIMEOUT_MS: '123456' }), 123456, '合法值生效');
  assert.equal(mergeTestTimeoutMs({ CONCERTO_MERGE_TEST_TIMEOUT_MS: ' 60000 ' }), 60000, '首尾空白可容忍');
  assert.equal(mergeTestTimeoutMs({ CONCERTO_MERGE_TEST_TIMEOUT_MS: '2147483647' }), 2147483647, 'Node setTimeout 上限值应接受');
  for (const over of ['2147483648', '99999999999']) {
    assert.equal(mergeTestTimeoutMs({ CONCERTO_MERGE_TEST_TIMEOUT_MS: over }), 900000, `超过 setTimeout 上限应回落默认：${over}`);
  }

  const prev = process.env.CONCERTO_MERGE_TEST_TIMEOUT_MS;
  const restoreEnv = () => {
    if (prev === undefined) delete process.env.CONCERTO_MERGE_TEST_TIMEOUT_MS;
    else process.env.CONCERTO_MERGE_TEST_TIMEOUT_MS = prev;
  };

  // 默认值实际传给 runCommand
  const def = await makeRepo('timeout-default');
  try {
    writeFileSync(join(def.wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e ""' } }));
    await commitCopy(def.wt);
    delete process.env.CONCERTO_MERGE_TEST_TIMEOUT_MS;
    const calls = [];
    const res = await mergeWorkspace({
      issue: def.issue, dir: def.repo,
      runCommand: def.gate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, true, `默认超时应照常合并：${JSON.stringify(res)}`);
    assert.equal(calls.length, 1, 'npm test 跑一次');
    assert.equal(calls[0].opts.timeoutMs, 900000, `默认超时应传给 runCommand：${calls[0].opts.timeoutMs}`);
  } finally {
    restoreEnv();
    cleanup(def.repo);
  }

  // 环境变量值实际生效，且超时回执按实际上限生成；非法值回落默认
  const envRepo = await makeRepo('timeout-env');
  try {
    writeFileSync(join(envRepo.wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'sleep 999' } }));
    await commitCopy(envRepo.wt);
    process.env.CONCERTO_MERGE_TEST_TIMEOUT_MS = '123456';
    const callsTimeout = [];
    const timedOut = await mergeWorkspace({
      issue: envRepo.issue, dir: envRepo.repo,
      runCommand: envRepo.gate(() => ({ code: null, timedOut: true, stdout: '', stderr: '' }), callsTimeout),
    });
    assert.equal(timedOut.code, 'TEST_UNVERIFIED', `超时应拒：${JSON.stringify(timedOut)}`);
    assert.equal(callsTimeout[0].opts.timeoutMs, 123456, `环境变量值应传给 runCommand：${callsTimeout[0].opts.timeoutMs}`);
    assert.ok((timedOut.reason ?? '').includes('123456'), `超时回执应带实际上限：${timedOut.reason ?? ''}`);
    assert.ok(!(timedOut.reason ?? '').includes('10 分钟'), `不能再写死 10 分钟：${timedOut.reason ?? ''}`);

    process.env.CONCERTO_MERGE_TEST_TIMEOUT_MS = 'not-a-number';
    const callsFallback = [];
    const fallback = await mergeWorkspace({
      issue: envRepo.issue, dir: envRepo.repo,
      runCommand: envRepo.gate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), callsFallback),
    });
    assert.equal(fallback.ok, true, `非法值回落默认后应正常合并：${JSON.stringify(fallback)}`);
    assert.equal(callsFallback[0].opts.timeoutMs, 900000, `非法值应回落 900000：${callsFallback[0].opts.timeoutMs}`);
  } finally {
    restoreEnv();
    cleanup(envRepo.repo);
  }
});

// #369：prMode 下本地全量让位给 CI —— 以前每单都靠主管手工 skipTest 合并，回执写「跳过测试」
// 而事实是 CI 在跑。判定只认「主仓 .github/workflows 下有 *.yml/*.yaml」+ prMode 两个事实。
test('测试闸⑳：prMode + 有 CI 工作流 → 本地不跑，码是 TEST_DELEGATED_TO_CI', async () => {
  const { repo, wt, issue, gate } = await makeRepo('delegate');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'exit 1' } }));
    await commitCopy(wt);
    await commitWorkflow(repo);
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo, prMode: true,
      runCommand: gate(() => ({ code: 1, timedOut: false, stdout: 'not ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, true, `交给 CI 后本地闸应放行：${JSON.stringify(res)}`);
    assert.equal(res.pr, true, 'prMode 成功回执应标 pr:true');
    assert.equal(calls.length, 0, 'prMode + 有工作流时本地不许跑测试');
    assert.ok((res.note ?? '').includes('TEST_DELEGATED_TO_CI'), `回执应带这次让位的码：${res.note ?? ''}`);
    assert.ok((res.note ?? '').includes('假定 CI 会跑'), `回执照实写「假定」，不能写成「已通过」：${res.note ?? ''}`);
    const row = await getIssue(repo, '69');
    assert.equal(row?.gate?.test?.why, 'delegated-to-ci', `账本应记让位：${JSON.stringify(row?.gate?.test)}`);
    assert.equal(row?.gate?.test?.code, 'TEST_DELEGATED_TO_CI', 'gate.test.code 要能被 code_state/审校看见');
    // 让位不是判负：`gate.code` 是归因入口（signalFromIssue 只读它），不许被这次放行占住。
    assert.notEqual(row?.gate?.code, 'TEST_DELEGATED_TO_CI', `gate.code 不许写让位码：${JSON.stringify(row?.gate)}`);
    assert.equal(row?.gate?.test?.ranOn, null, '本地没跑：ranOn 必须是 null');
    assert.deepEqual(row?.gate?.test?.workflows, ['ci.yml'], '回执/账本要写清是哪份工作流');
    assert.ok(Array.isArray(row?.gate?.trace) && row.gate.trace.some((t) => t.result === 'TEST_DELEGATED_TO_CI'), `trace 应记这次让位：${JSON.stringify(row?.gate?.trace)}`);
    // 台账视图（code_state）里要看得见「测试闸交 CI」—— 不靠 gateHits（让位刻意不计命中）。
    const view = String((await buildStateTool({ workDir: () => repo }).execute({}, {}))?.report ?? '');
    assert.ok(view.includes('测试闸 交CI'), `code_state 要看得见让位：${view}`);
  } finally {
    cleanup(repo);
  }
});

test('测试闸㉑：prMode 但仓库没有 CI 工作流 → 照旧真跑本地测试', async () => {
  const { repo, wt, issue, gate } = await makeRepo('delegate-nowf');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e ""' } }));
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo, prMode: true,
      runCommand: gate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, true, `应放行：${JSON.stringify(res)}`);
    assert.equal(calls.length, 1, '没有工作流就没有机器闸，本地必须真跑（别悄悄放行）');
    assert.ok(!(res.note ?? '').includes('TEST_DELEGATED_TO_CI'), `没工作流不该记让位：${res.note ?? ''}`);
    const row = await getIssue(repo, '69');
    assert.equal(row?.gate?.test?.ranOn, 'merge-tree', '本地跑了就记合并树');
  } finally {
    cleanup(repo);
  }
});

test('测试闸㉒：非 prMode + 有 CI 工作流 → 照旧真跑本地测试', async () => {
  const { repo, wt, issue, gate } = await makeRepo('no-prmode');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e ""' } }));
    await commitCopy(wt);
    await commitWorkflow(repo);
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo,
      runCommand: gate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, true, `应放行：${JSON.stringify(res)}`);
    assert.equal(res.pr, undefined, '非 prMode 走本地合并');
    assert.equal(calls.length, 1, '本地合并路径仍由本地测试把关（工作流不影响它）');
    const row = await getIssue(repo, '69');
    assert.equal(row?.gate?.test?.ranOn, 'merge-tree', '本地跑了就记合并树');
  } finally {
    cleanup(repo);
  }
});

test('测试闸㉓：显式 skipTest 优先于让位 —— 走 skipTest 分支，回执里没有让位码', async () => {
  const { repo, wt, issue, gate } = await makeRepo('delegate-skip');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'exit 1' } }));
    await commitCopy(wt);
    await commitWorkflow(repo);
    const calls = [];
    const res = await mergeWorkspace({
      issue, dir: repo, prMode: true, skipTest: true, agent: ROOT_AGENT,
      runCommand: gate(() => ({ code: 1, timedOut: false, stdout: 'not ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, true, `skipTest 应放过：${JSON.stringify(res)}`);
    assert.equal(calls.length, 0, 'skipTest 也不跑');
    assert.ok((res.note ?? '').includes('skipTest=true'), `跳过注记照旧：${res.note ?? ''}`);
    assert.ok(!(res.note ?? '').includes('TEST_DELEGATED_TO_CI'), `显式跳过不复用让位的措辞：${res.note ?? ''}`);
    const row = await getIssue(repo, '69');
    assert.equal(row?.gate?.test?.why, 'skipTest=true', `跳过的原因不许被让位顶掉：${JSON.stringify(row?.gate?.test)}`);
    assert.ok(row?.testSkip?.at, `跳过仍要留痕 testSkip：${JSON.stringify(row?.testSkip)}`);
  } finally {
    cleanup(repo);
  }
});

// #369 收口：审校覆盖不足（0 < executed < total）在 prMode + CI 下不再是死结 ——
// 「那份没跑到的验证由谁承担」统一认让位码：本地合并树，或 PR 的 `test` 检查。
// 只放开「覆盖不足」这一条：审校 verdict / 判据闸 / 审计 FAIL 照旧各拒各的（㉕ 钉住非 prMode 仍拒）。
test('测试闸㉔：prMode + 工作流 + 审校部分覆盖 → 不判 REVIEW_PARTIAL，未跑部分交 CI', async () => {
  const { repo, issue, gate } = await makeRepo('partial-ci');
  try {
    await commitWorkflow(repo);
    const calls = [];
    const res = await mergeWorkspace({
      issue: {
        ...issue,
        review: {
          verdict: 'PASS',
          by: 'reviewer-1',
          at: new Date().toISOString(),
          report: '沙箱里起不了 node --test，只跑了 24 条\nTEST-COVERAGE: executed=24/27',
          sandbox: { mode: 'workspace-write', spawnBlocked: true },
        },
      },
      dir: repo, prMode: true,
      runCommand: gate(() => ({ code: 1, timedOut: false, stdout: 'not ok\n', stderr: '' }), calls),
    });
    assert.equal(res.ok, true, `部分覆盖 + 让位码应放行（以前卡 REVIEW_PARTIAL）：${JSON.stringify(res)}`);
    assert.notEqual(res.code, 'REVIEW_PARTIAL', '让位码在场时不再判 REVIEW_PARTIAL');
    assert.equal(calls.length, 0, '交给 CI 时本地不跑测试');
    assert.ok((res.note ?? '').includes('由 CI 的 `test` 检查承担'), `注记要写清谁承担：${res.note ?? ''}`);
    assert.ok((res.note ?? '').includes('24/27'), `注记要点名覆盖数：${res.note ?? ''}`);
    const row = await getIssue(repo, '69');
    assert.equal(row?.reviewPartial?.satisfiedBy, 'ci-test-check', `台账如实记替代证据的提供方：${JSON.stringify(row?.reviewPartial)}`);
    assert.equal(row?.reviewPartial?.executed, 24);
    assert.equal(row?.reviewPartial?.total, 27);
    assert.deepEqual(row?.reviewPartial?.workflows, ['ci.yml']);
  } finally {
    cleanup(repo);
  }
});

test('测试闸㉕：非 prMode + 审校部分覆盖 → 仍 REVIEW_PARTIAL 拒（闸没被拆）', async () => {
  const { repo, issue, gate } = await makeRepo('partial-local');
  try {
    // 没有 package.json → 测试闸判 TEST_SKIPPED、真跑不到 npm test；替身只用来兜 git 与判据子进程。
    const calls = [];
    const res = await mergeWorkspace({
      issue: {
        ...issue,
        review: {
          verdict: 'PASS',
          by: 'reviewer-1',
          at: new Date().toISOString(),
          report: '只跑了 24 条\nTEST-COVERAGE: executed=24/27',
          sandbox: { mode: 'workspace-write', spawnBlocked: true },
        },
      },
      dir: repo,
      runCommand: gate(() => ({ code: 1, timedOut: false, stdout: 'not ok\n', stderr: '' }), calls),
    });
    assert.equal(calls.length, 0, '没有 test 脚本 → 不该跑 npm test');
    assert.equal(res.ok, false, `没有让位码就没有替代证据，照旧拒：${JSON.stringify(res)}`);
    assert.equal(res.code, 'REVIEW_PARTIAL');
    assert.ok(String(res.reason ?? '').includes('24/27'), `回执要点名覆盖数：${res.reason ?? ''}`);
  } finally {
    cleanup(repo);
  }
});

/** #457②：选测闸证据 `files` 只留前 50 条，`filesTotal` 同笔记真实条数 ——
 *  没有它，51 个受影响测试在台账和 touches 里都长得像「正好 50 个，没截断」。 */
test('测试闸㉖：51 个受影响测试 → gate.filesTotal=51、files 长 50、touches.testsTruncated=true', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'cs-testgate-trunc-'));
  const base = repo.split(/[\\/]/).pop();
  const g = async (cmd) => {
    const r = await rc(['git', '-C', repo, ...cmd], { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${cmd.join(' ')} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
  const wts = [];
  try {
    await g(['init', '-q', '-b', 'main']);
    mkdirSync(join(repo, 'lib'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    // 名字匹配口径（#361）：`lib/m51.js` ↔ `test/m51-*.test.mjs`。120 个 noise 只当分母 ——
    // 选测面超过全量 30% 会被判 too-broad（转 TEST_UNVERIFIED），那就测不到证据字段了。
    for (const [name, n] of [['m51', 51], ['m50', 50]]) {
      writeFileSync(join(repo, 'lib', `${name}.js`), 'export const v = 1;\n');
      for (let i = 0; i < n; i += 1) writeFileSync(join(repo, 'test', `${name}-${String(i).padStart(2, '0')}.test.mjs`), "import test from 'node:test';\n");
    }
    for (let i = 0; i < 120; i += 1) writeFileSync(join(repo, 'test', `noise-${String(i).padStart(3, '0')}.test.mjs`), "import test from 'node:test';\n");
    await g(['add', '-A']);
    await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);

    /** 副本改一个 lib 模块 → 真合并 → 走 landMerge（code_merge 的落地段）。 */
    const mergeIt = async (id, file) => {
      const wt = join(repo, '..', `${base}-${id}`);
      wts.push(wt);
      await g(['worktree', 'add', '-q', '-b', `issue-${id}`, wt]);
      writeFileSync(join(wt, 'lib', file), 'export const v = 2;\n');
      await commitCopy(wt);
      const issue = {
        id, worktree: wt, write_scope: ['**'],
        review: { verdict: 'PASS', by: 'reviewer-1', at: new Date().toISOString() },
      };
      const calls = [];
      // 只劫持选测命令（`node --test …`），git 与判据子进程照走真 runner。
      const runCommand = async (command, opts) => {
        if (isConstraintCli(command)) return rc(command, opts);
        if ((Array.isArray(command) ? command.join(' ') : String(command)).includes('--test')) {
          calls.push({ command, opts });
          return { code: 0, timedOut: false, stdout: 'ok\n', stderr: '' };
        }
        return rc(command, opts);
      };
      const res = await mergeWorkspace({ issue, dir: repo, runCommand });
      return { res, issue, calls, runCommand };
    };

    // ① 51 个受影响测试：证据留前 50 条 + filesTotal 记 51。
    const one = await mergeIt('451x', 'm51.js');
    assert.equal(one.res.ok, true, `应合并成功：${JSON.stringify(one.res)}`);
    assert.equal(one.calls.length, 1, '51 个候选没到 too-broad，选测命令该跑一次');
    const row = await getIssue(repo, '451x');
    assert.equal(row?.gate?.test?.filesTotal, 51, `真实条数要落账：${JSON.stringify(row?.gate?.test)}`);
    assert.equal(row?.gate?.test?.files?.length, 50, 'files 仍是前 50 条（既有行为一字节不改）');
    const landed = await landMerge({ dir: repo, issue: one.issue, id: '451x', runCommand: rc, mergeCommit: row.gate.test.mergeHead });
    assert.equal(landed.ok, true, JSON.stringify(landed));
    const cut = touchesOf(await getIssue(repo, '451x'));
    assert.equal(cut?.tests.length, 50);
    assert.equal(cut?.testsTruncated, true, '只留 50 条 → touches 必须标截断，否则 51 个听着像 50 个');

    // ② 正好 50 个受影响测试：不截断。
    const two = await mergeIt('450x', 'm50.js');
    assert.equal(two.res.ok, true, JSON.stringify(two.res));
    const row2 = await getIssue(repo, '450x');
    assert.equal(row2?.gate?.test?.filesTotal, 50, `真实条数照记：${JSON.stringify(row2?.gate?.test)}`);
    assert.equal(row2?.gate?.test?.files?.length, 50);
    const landed2 = await landMerge({ dir: repo, issue: two.issue, id: '450x', runCommand: rc, mergeCommit: row2.gate.test.mergeHead });
    assert.equal(landed2.ok, true, JSON.stringify(landed2));
    assert.equal(touchesOf(await getIssue(repo, '450x'))?.testsTruncated, false, '正好 50 个不算截断');
  } finally {
    for (const wt of wts) rmSync(wt, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
