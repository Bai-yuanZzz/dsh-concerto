// #393：`gate/concerto` 从「本地 POST commit status」挪到「每次 PR 头都重算的 workflow」。
// 这里验三件不许退化的事：
//   1. CI 侧判定与 `code_constraints check` 是同一个函数 —— 越界 diff 必须红（真 git 仓，不是假数据）；
//   2. workflow 用的那条入口（env + PR 正文里的写域标记）能把 scope 真的送到判据里；
//   3. 仓库里已有同名 job 时，本地不再 POST status / 不再报「已补盖」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runGate } from '../scripts/ci-gate.mjs';
import { gateWorkflowOf, prBodyForIssue } from '../lib/concerto-pr-create.js';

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

test('#393 写域内的改动 → PASS；越界的改动 → FAIL（与 code_constraints check 同一个 checkDiff）', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, 'lib', 'a.js'), 'export const a = 2;\n');
    f.commit('in scope');
    const ok = runGate({ dir: f.dir, base: f.base, scope: ['lib/**'], write: false });
    assert.equal(ok.verdict, 'PASS', ok.report);
    assert.equal(ok.ok, true);

    // 同一个仓、同一份判据，只多碰一个写域外的文件 —— 必须红。
    writeFileSync(join(f.dir, 'scripts', 'old.sh'), 'echo hijacked\n');
    f.commit('out of scope');
    const bad = runGate({ dir: f.dir, base: f.base, scope: ['lib/**'], write: false });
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
    const script = fileURLToPath(new URL('../scripts/ci-gate.mjs', import.meta.url));
    const run = (env) => {
      try {
        return {
          code: 0,
          out: execFileSync(process.execPath, [script], {
            cwd: f.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
            env: { ...process.env, GATE_BASE: f.base, CONCERTO_PR_BODY: '', ...env },
          }),
        };
      } catch (error) {
        return { code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` };
      }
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

test('#393 分支落后于 main 时，main 自己的改动不算本 PR 的越界（base 走 merge-base）', () => {
  const f = fixture();
  try {
    // 主干在自己头上加一个写域外的文件：分支落后时它会被 `git diff main HEAD` 显示成「本 PR 删了它」。
    git(f.dir, 'checkout', '-q', 'main');
    writeFileSync(join(f.dir, 'scripts', 'main-only.sh'), 'echo main\n');
    git(f.dir, 'add', '-A');
    git(f.dir, 'commit', '-q', '-m', 'main moves on');
    git(f.dir, 'checkout', '-q', 'feature');
    writeFileSync(join(f.dir, 'lib', 'a.js'), 'export const a = 3;\n');
    f.commit('in scope only');

    const res = runGate({ dir: f.dir, base: 'main', scope: ['lib/**'], write: false });
    assert.equal(res.verdict, 'PASS', res.report);
    assert.doesNotMatch(res.report, /scripts\/main-only\.sh/, 'main 的改动不能算到本分支头上');
    assert.notEqual(res.base, 'main', 'base 必须换成 merge-base 的 sha');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
