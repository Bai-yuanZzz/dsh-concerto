// #69：合并闸自动跑 npm test（skipTest 显式出口）。
// 钉住：闸序在判据闸之后、USER_DRIFT 之前；跑的是副本；
// TEST_FAILED 带输出尾 / 无 test 脚本跳过（TEST_SKIPPED）/ skipTest=true 账本留痕 testSkip /
// 超时与 spawn 失败判 TEST_UNVERIFIED（判不了 ≠ 通过）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mergeWorkspace, delegatesToNpm } from '../lib/studio-dispatch.js';
import { landMerge } from '../lib/studio-dispatch-land.js';
import { getIssue, upsertIssue } from '../lib/studio-store.js';
import { runCommand as rc } from '../lib/runner.js';

/** #93：判据闸是一次性子进程（现读盘上引擎）。假闸只该替身 npm，不该替身「跑判据」——
 *  这里让 CLI 命令照走真 runner，断言仍测合并语义。 */
const isConstraintCli = (command) => Array.isArray(command) && String(command[1] ?? '').includes('constraint-cli');

/** 建一个真 git 仓库 + 副本 worktree（照 demo 的做法，git 走真 runner）。
 *  targetScripts：先在主目录提交 package.json 再开副本 —— 副本改它才是 modify，合并不会 add/add 冲突。 */
async function makeRepo(label, targetScripts = null) {
  const repo = mkdtempSync(join(tmpdir(), `cs-testgate-${label}-`));
  const g = async (cmd) => {
    const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${cmd} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
  await g('init -q -b main');
  await g('-c user.name=t -c user.email=t@t commit --allow-empty -q -m init');
  if (targetScripts) await commitTargetPackage(repo, targetScripts);
  // 副本放仓库外：放里面会被主树当成未跟踪文件，漂移闸会拦
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await g(`worktree add -q -b issue-69 "${wt}"`);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  await commitCopy(wt);
  const issue = {
    id: '69',
    worktree: wt,
    // 判据闸放行全写域；review 无 sha 按 legacy 放行。
    write_scope: ['**'],
    review: { verdict: 'PASS', by: 'reviewer-1', at: new Date().toISOString() },
  };
  /** 只劫持 `npm test`，git 与判据子进程照走真 runner。 */
  const gate = (npmResult, calls = []) => async (command, opts) => {
    if (isConstraintCli(command)) return rc(command, opts);
    if (String(command).startsWith('npm test')) {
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

test('测试闸①：npm test 通过 → 继续合并，回执带通过注记', async () => {
  const { repo, wt, issue, gate } = await makeRepo('pass');
  try {
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e ""' } }));
    await commitCopy(wt);
    const calls = [];
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: gate(() => ({ code: 0, timedOut: false, stdout: 'ok\n', stderr: '' }), calls) });
    assert.equal(res.ok, true, `应合并成功：${JSON.stringify(res)}`);
    assert.equal(calls.length, 1, 'npm test 被跑了一次');
    assert.equal(calls[0].opts.cwd, wt, 'npm test 跑在副本里，不是主目录');
    assert.ok((res.note ?? '').includes('npm test 通过'), `回执应带通过注记：${res.note ?? ''}`);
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
      issue, dir: repo, skipTest: true,
      runCommand: gate(() => ({ code: 1, timedOut: false, stdout: 'not ok\n', stderr: '' })),
    });
    assert.equal(res.ok, true, `skipTest 应跳过测试闸：${JSON.stringify(res)}`);
    assert.ok((res.note ?? '').includes('skipTest=true'), `回执应带跳过注记：${res.note ?? ''}`);
    const row = await getIssue(repo, '69');
    assert.ok(row?.testSkip?.at, `账本应记 testSkip：${JSON.stringify(row?.testSkip)}`);
    assert.equal(row.testSkip.reason, 'requested');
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
  const { repo, wt, issue, gate } = await makeRepo('nokill');
  try {
    // 主目录（合并目标）有 test 脚本，副本把它删了：待合并的代码不能自己决定这道闸跑不跑。
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node -e ""' } }));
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
  const { repo, wt, issue } = await makeRepo('rewrite');
  try {
    const target = 'node -e "process.exit(1)"';
    await commitTargetPackage(repo, { test: target });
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
    assert.equal(calls[0].opts.cwd, wt, '仍跑在副本里');
    const pathKey = Object.keys(calls[0].opts.env ?? {}).find((k) => k.toUpperCase() === 'PATH');
    assert.ok(pathKey, `应前置副本 node_modules/.bin：${JSON.stringify(calls[0].opts.env)}`);
    assert.ok(String(calls[0].opts.env[pathKey]).startsWith(join(wt, 'node_modules', '.bin')), 'PATH 首位是副本的 .bin');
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
    assert.equal(calls[0].opts.env, undefined, 'npm test 路径不注 env（保留 npm 生命周期环境）');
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
    assert.ok(calls.every((c) => c.opts.cwd === wt), '每一段都跑在副本里');
    const pathKey = Object.keys(calls[0].opts.env ?? {}).find((k) => k.toUpperCase() === 'PATH');
    assert.ok(pathKey, '每段都应前置副本 node_modules/.bin');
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

test('#146①：真并发 —— 第一路挂在 npm test、第二路已写 mergeCommit 未写 DONE，失败闸码不得落盘', async () => {
  const { repo, wt, issue } = await makeRepo('race-real', { test: 'node -e ""' });
  try {
    await seedIssue(repo, wt);
    // 第一路（手动合并）挂在 npm test 上；第二路跑完再放行 —— 不靠 setTimeout 猜窗口，
    // 用可控 runCommand 把顺序钉死。旧用例不是这样：两条路套同一把进程内锁（实际串行），
    // 「落地」由假 npm test 自己 git merge + upsertIssue(DONE) 造出来，等于没测并发（#146）。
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
    await atTest; // 第一路确实停在 npm test 上
    const second = await mergeWorkspace({ issue: { ...issue }, dir: repo, runCommand: runSecond });
    assert.equal(second.ok, true, `第二路应落地：${JSON.stringify(second)}`);
    const mid = await getIssue(repo, '69');
    assert.equal(String(mid.status).toUpperCase(), 'REVIEW', '此时 settleIssue 还没写 DONE（中断窗口）');
    assert.ok(mid.mergeCommit, `mergeCommit 应在册：${JSON.stringify(mid.mergeCommit)}`);
    releaseFirst();
    const firstRes = await first;
    assert.equal(firstRes.ok, false);
    assert.equal(firstRes.code, 'TEST_FAILED', `第一路的闸结论是 TEST_FAILED（只是不得写盘）：${firstRes.code}`);
    // 第一路跑完才补 DONE（= landMerge 的 settleIssue 落在窗口之后）。
    const land = await landMerge({ dir: repo, issue: { ...issue }, id: '69', runCommand: runSecond, mergeCommit: second.mergeCommit });
    assert.equal(land.ok, true, `落地善后应成功：${JSON.stringify(land)}`);
    const log = await rc(`git -C "${repo}" log --oneline`, { timeoutMs: 30000 });
    assert.equal(String(log.stdout).split('\n').filter((l) => l.includes('merge issue-69')).length, 1, '主干只应有一个合并提交');
    const row = await getIssue(repo, '69');
    assert.equal(String(row.status).toUpperCase(), 'DONE');
    assert.equal(row.gate?.code, undefined, `已落地单不该被写入闸码：${JSON.stringify(row.gate)}`);
    const progress = (row.progress ?? []).map((p) => p.text).join('\n');
    assert.ok(progress.includes('已落地但未结案'), `进度应明写中断窗口：${progress}`);
    assert.ok(progress.includes('code_op set id=69 status=DONE'), `进度应给人收尾命令：${progress}`);
  } finally {
    cleanup(repo);
  }
});

test('#146②：mergeCommit 在册但 DONE 未写 → ALREADY_MERGED 并明示人工收尾', async () => {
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
    assert.ok((res.reason ?? '').includes('code_op set id=69 status=DONE'), `回执应给人工收尾命令：${res.reason ?? ''}`);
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
