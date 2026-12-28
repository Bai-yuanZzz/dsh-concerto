// #93：判据闸改成一次性子进程，现读盘上的 lib/concerto-constraints.js。
// 钉住四件事：
//   ① 反向证明：把盘上引擎改成「必然 FAIL」，不重启进程跑闸就得 FAIL —— 这正是本单存在的理由，
//      旧实现（进程内 checkDiff）在这条用例下必然拿不到 FAIL；
//   ② 合并闸真的走子进程，协议带 dir/rulesRoot/scope（rulesRoot = 合并目标，不从副本读规则）；
//   ③ 子进程跑不动 / 输出不是 JSON / 超时 → CONSTRAINT_UNVERIFIED（判不了 ≠ 通过）；
//   ④ CLI 契约：坏 stdin → 非 0 退出 + stderr。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeWorkspace } from '../lib/concerto-dispatch.js';
import { checkDiff } from '../lib/concerto-constraints.js';
import { runCommand as rc } from '../lib/runner.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(REPO, 'lib', 'constraint-cli.mjs');
const isCli = (command) => Array.isArray(command) && String(command[1] ?? '').includes('constraint-cli');

/** 同步跑一次判据子进程，返回解析后的 JSON。 */
function runCli(cliPath, payload) {
  const res = spawnSync(process.execPath, [cliPath], { input: JSON.stringify(payload), encoding: 'utf8' });
  assert.equal(res.status, 0, `判据子进程应正常结束：${res.stderr || res.stdout}`);
  return JSON.parse(res.stdout);
}

async function git(repo, cmd) {
  const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
  if (r.code !== 0) throw new Error(`git ${cmd} => ${r.code} ${r.stderr}`);
  return r;
}

/** 真 git 仓库（空基线提交），用于「未跟踪文件 = 全新增行」。 */
async function makeRepo(dir, branch = 'main') {
  await git(dir, 'init -q -b main');
  await git(dir, '-c user.name=t -c user.email=t@t commit --allow-empty -q -m init');
  if (branch !== 'main') await git(dir, `checkout -q -b ${branch}`);
  return dir;
}

/** 主仓 + 副本 worktree（副本放仓库外，避免主树漂移闸误拦）。 */
async function makeWorktreeRepo(label) {
  const repo = mkdtempSync(join(tmpdir(), `cs-subproc-${label}-`));
  await makeRepo(repo);
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await git(repo, `worktree add -q -b issue-93 "${wt}"`);
  const issue = {
    id: '93',
    worktree: wt,
    write_scope: ['**'],
    review: { verdict: 'PASS', by: 'unit-test' }, // 无 sha = 旧台账，按 legacy 放行
  };
  return { repo, wt, issue };
}

function cleanup(repo) {
  rmSync(repo, { recursive: true, force: true });
  rmSync(join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`), { recursive: true, force: true });
}

const INJECTION_SINK = [
  'export async function f(runCommand, from) {',
  // gate: safe 测试夹具：下面这行是被测样例文本，不是真的 runCommand 调用
  '  return runCommand(`git log --grep="${from}"`);',
  '}',
].join('\n');

test('① 反向证明：盘上引擎改成必然 FAIL → 不重启进程直接跑闸得到 FAIL', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'cs-subproc-reverse-'));
  const plugin = mkdtempSync(join(tmpdir(), 'cs-subproc-plugin-'));
  try {
    await makeRepo(repo);
    writeFileSync(join(repo, 'a.txt'), 'hello\n');

    // 复制插件 lib，只改副本里的判据引擎：模拟「新判据已经落盘到 main」。
    cpSync(join(REPO, 'lib'), join(plugin, 'lib'), { recursive: true });
    writeFileSync(join(plugin, 'lib', 'concerto-constraints.js'), [
      "export const GIT_STDIO = ['ignore', 'pipe', 'pipe'];",
      'export const BUILTIN = [];',
      'export function loadConstraints() { return { items: [], warnings: [] }; }',
      "export function checkDiff() { return { verdict: 'FAIL', hits: [{ id: 'reverse-proof', level: 'FAIL', path: 'a.txt', evidence: '盘上改过的判据' }], warnings: [] }; }",
      "export function formatReport() { return 'VERDICT: FAIL'; }",
      '',
    ].join('\n'), 'utf8');

    // 本进程里还是启动那一刻的旧引擎：它对同一仓库的判定不是 FAIL。
    const inProcess = checkDiff(repo, { scope: ['**'] });
    assert.notEqual(inProcess.verdict, 'FAIL', `进程内旧引擎不该自己 FAIL：${JSON.stringify(inProcess.hits)}`);

    // 子进程入口读的是盘上那份：同一时刻、不重启，结论变 FAIL。
    const fromDisk = runCli(join(plugin, 'lib', 'constraint-cli.mjs'), { dir: repo, scope: ['**'] });
    assert.equal(fromDisk.verdict, 'FAIL', `子进程应读到盘上的新判据：${JSON.stringify(fromDisk)}`);
    assert.equal(fromDisk.hits[0]?.id, 'reverse-proof');
    assert.match(fromDisk.report, /VERDICT: FAIL/, 'report 也来自盘上同一版本');

    // 对照：未改的引擎对同一仓库不判 FAIL —— 差异只可能来自盘上的代码。
    const untouched = runCli(CLI, { dir: repo, scope: ['**'] });
    assert.notEqual(untouched.verdict, 'FAIL', `对照不该 FAIL：${JSON.stringify(untouched)}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(plugin, { recursive: true, force: true });
  }
});

test('② 合并闸真跑子进程：真注入样例 → CONSTRAINT_FAILED（报告来自子进程）', async () => {
  const { repo, wt, issue } = await makeWorktreeRepo('fail');
  try {
    mkdirSync(join(wt, 'lib'), { recursive: true });
    writeFileSync(join(wt, 'lib', 'app.js'), `${INJECTION_SINK}\n`, 'utf8');
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: rc });
    assert.equal(res.ok, false, `注入样例不该合并：${JSON.stringify(res)}`);
    assert.equal(res.code, 'CONSTRAINT_FAILED', `错误码应为 CONSTRAINT_FAILED：${res.code}\n${res.reason}`);
    assert.match(res.reason, /VERDICT: FAIL/, `拒绝理由应带子进程报告：${res.reason}`);
  } finally {
    cleanup(repo);
  }
});

test('③ 子进程协议：dir=副本、rulesRoot=合并目标、scope 原样传', async () => {
  const { repo, wt, issue } = await makeWorktreeRepo('protocol');
  try {
    writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
    // #138：干净副本才允许合并 —— 改动要先由副本所有者自己提交。
    {
      const c = await rc(`git -C "${wt}" add -A && git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m copy`, { timeoutMs: 60000 });
      if (c.code !== 0) throw new Error(`commit copy => ${c.code} ${c.stderr}`);
    }
    const calls = [];
    const run = async (command, opts) => {
      if (isCli(command)) calls.push({ command, opts });
      return rc(command, opts);
    };
    const res = await mergeWorkspace({ issue, dir: repo, runCommand: run });
    assert.equal(res.ok, true, `干净改动应合并成功：${JSON.stringify(res)}`);
    assert.equal(calls.length, 1, `判据子进程应跑且只跑一次：${calls.length}`);
    assert.ok(typeof calls[0].opts.input === 'string', '协议走 stdin，不靠命令行参数');
    const payload = JSON.parse(calls[0].opts.input);
    assert.equal(payload.dir, wt, '判定跑在副本上');
    assert.equal(payload.rulesRoot, repo, '规则从合并目标读（防副本自降级）');
    assert.deepEqual(payload.scope, ['**']);
  } finally {
    cleanup(repo);
  }
});

test('④ 子进程跑不动 / 输出不是 JSON / 超时 → CONSTRAINT_UNVERIFIED', async () => {
  const { repo, wt, issue } = await makeWorktreeRepo('unverified');
  try {
    writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
    const broken = [
      () => ({ code: 1, timedOut: false, stdout: '', stderr: 'engine boom' }),
      () => ({ code: 0, timedOut: false, stdout: 'not json', stderr: '' }),
      () => ({ code: 0, timedOut: false, stdout: JSON.stringify({ report: '无 verdict' }), stderr: '' }),
      () => ({ code: null, timedOut: true, stdout: '', stderr: '' }),
    ];
    for (const fake of broken) {
      const res = await mergeWorkspace({ issue, dir: repo, runCommand: async (c, o) => (isCli(c) ? fake() : rc(c, o)) });
      assert.equal(res.ok, false, `子进程异常不该放行：${JSON.stringify(res)}`);
      assert.equal(res.code, 'CONSTRAINT_UNVERIFIED', `错误码应为 CONSTRAINT_UNVERIFIED：${res.code}\n${res.reason}`);
      assert.match(res.reason, /skipAudit=true/, '应给人确认出口');
    }
  } finally {
    cleanup(repo);
  }
});

test('⑤ CLI 契约：坏 stdin → 非 0 退出且 stderr 有原因', (t) => {
  const res = spawnSync(process.execPath, [CLI], { input: '[{broken', encoding: 'utf8' });
  if (res.error) {
    // spawn 被沙箱/执行器拒绝（EPERM 等）：跳过并写明原因，不伪装成逻辑失败。
    t.skip(`spawn 跑不动（${res.error.code ?? res.error.message}），跳过真实子进程契约用例`);
    return;
  }
  assert.notEqual(res.status, 0, '坏参数必须非 0 退出');
  assert.ok(String(res.stderr).trim().length > 0, '原因应写进 stderr');
  assert.equal(String(res.stdout ?? '').trim(), '', '失败时不往 stdout 写半个 JSON');
});
