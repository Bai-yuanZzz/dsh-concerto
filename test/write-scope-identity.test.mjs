// #396：`code_op set` 的 write_scope / folders 只能由主 Agent（根会话）改，且每次改动留痕。
//
// 为什么这是个洞（#393 实测）：写域是 `outside-write-scope` 判据的**判据范围**。实现者被拦下之后
// 自己 `code_op set write_scope=[...,那个文件]` 再合，就绿了 —— 台账里连一行写入方痕迹都没有，
// 是事后追认的。反证：把 `lib/tools-concerto-set.js` 里的身份闸去掉，第 1、2 条必须红；
// 把 writeScopeAudit 的追加去掉，第 3 条必须红。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAction, writeScopeNotLanded } from '../lib/tools-concerto-set.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue } from '../lib/concerto-store.js';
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
