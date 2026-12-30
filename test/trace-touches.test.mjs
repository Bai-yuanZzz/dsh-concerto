// #456 合并留痕：landMerge 必须把「这次合并碰了哪些模块、谁被牵连」与 mergeCommit **同一笔**
// 写进 issue.touches。分两笔会留下「已 DONE、无 touches」的单，没有任何闸能发现。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { landMerge, settleAlreadyMerged } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { runCommand } from '../lib/runner.js';
import { touchesOf, touchesOfMerge, touchesWarning } from '../lib/trace-touches.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(dir, args) {
  const res = spawnSync('git', ['--no-optional-locks', '-C', dir, ...args], { encoding: 'utf8', env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${res.stderr || res.stdout}`);
  return String(res.stdout ?? '').trim();
}

const LOCK_V1 = 'export const withLock = (id, fn) => fn(id);\n';
const LOCK_V2 = `${LOCK_V1}// #456\n`;

/** 真 git 仓：lib/concerto-store.js 引 lib/fs-lock.js —— 反向图该认出这条边。 */
function setupRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'cs-touches-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'repo');
  mkdirSync(join(dir, 'lib'), { recursive: true });
  writeFileSync(join(dir, 'lib', 'fs-lock.js'), LOCK_V1);
  writeFileSync(join(dir, 'lib', 'concerto-store.js'), "import { withLock } from './fs-lock.js';\nexport const upsert = (id) => withLock(id, (x) => x);\n");
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return { root, dir };
}

/** 真合并一个改 lib/fs-lock.js 的分支，返回那个 merge commit。 */
function mergeOneChange(dir) {
  git(dir, ['checkout', '-q', '-b', 'issue-1']);
  writeFileSync(join(dir, 'lib', 'fs-lock.js'), LOCK_V2);
  git(dir, ['commit', '-qam', '改 fs-lock']);
  git(dir, ['checkout', '-q', 'main']);
  git(dir, ['merge', '-q', '--no-ff', 'issue-1', '-m', 'merge issue-1']);
  return git(dir, ['rev-parse', 'HEAD']);
}

/** 真合并一个只改 `lib/<file>` 的分支（--no-ff），返回那个 merge commit。 */
function mergeFileChange(dir, { branch, file, body }) {
  git(dir, ['checkout', '-q', '-b', branch, 'main']);
  writeFileSync(join(dir, 'lib', file), body);
  git(dir, ['add', '-A']); // 新文件：`commit -a` 只覆盖已跟踪的
  git(dir, ['commit', '-qm', `改 ${file}`]);
  git(dir, ['checkout', '-q', 'main']);
  git(dir, ['merge', '-q', '--no-ff', branch, '-m', `merge ${branch}`]);
  return git(dir, ['rev-parse', 'HEAD']);
}

test('touchesOfMerge：docs-only（files 空）不出假模块，反向图计数照记', (t) => {
  const { dir } = setupRepo(t);
  const touches = touchesOfMerge({ dir, files: [], sha: 'a'.repeat(40), by: { sessionId: null, via: 'code_merge' }, tests: [] });
  assert.deepEqual(touches.modules, []);
  assert.deepEqual(touches.importers, []);
  assert.deepEqual(touches.core, []);
  assert.equal(touches.schema, 'touches@1');
  assert.equal(touches.batch, null, '验收 6：batch 恒 null');
  assert.equal(touches.by.sessionId, null, '没有会话 id 记 null，不编假 id');
  assert.equal(touches.graph.files, 2, '图是主树现读的，不是空壳');
  assert.match(touches.graph.edgeHash, /^[0-9a-f]{8}$/);
});

test('真合并：mergeCommit 与 touches 同一笔落账，dependsOn/write_scope 一个字不动', async (t) => {
  const { dir } = setupRepo(t);
  const sha = mergeOneChange(dir);
  await upsertIssue(dir, {
    id: '456a', title: '留痕', status: 'REVIEW',
    dependsOn: ['1', '2'], write_scope: ['lib/**'],
    gate: { test: { mode: 'impact', reason: 'impact', files: ['test/trace-touches.test.mjs'] } },
  });
  const before = await getIssue(dir, '456a');

  const res = await landMerge({ dir, issue: { id: '456a' }, id: '456a', runCommand, mergeCommit: sha });
  assert.equal(res.ok, true, JSON.stringify(res));

  const after = await getIssue(dir, '456a');
  assert.equal(after.status, 'DONE');
  assert.equal(after.mergeCommit, sha);
  const touches = touchesOf(after);
  assert.ok(touches, '验收 1：touches 必须和 mergeCommit 同一笔写进去');
  assert.equal(touches.commit, after.mergeCommit, 'commit 就是 mergeCommit，别记成别的 sha');
  assert.deepEqual(touches.modules, ['lib/fs-lock.js']);
  assert.ok(touches.importers.includes('lib/concerto-store.js'), `importers 该含引用方：${JSON.stringify(touches.importers)}`);
  assert.deepEqual(touches.tests, ['test/trace-touches.test.mjs'], 'tests 直接取 G3 选测闸的结果，不重算');
  assert.equal(touches.batch, null);

  // 验收 2：原串比对 —— 合并前/后 dependsOn 与写域必须完全一致（深比较看不出顺序问题，这里看字符串）。
  assert.equal(JSON.stringify(after.dependsOn), JSON.stringify(before.dependsOn));
  assert.equal(JSON.stringify(after.write_scope), JSON.stringify(before.write_scope));
});

test('幂等：同一 commit 重放两次，touches 逐字段相等', async (t) => {
  const { dir } = setupRepo(t);
  const sha = mergeOneChange(dir);
  await upsertIssue(dir, { id: '456b', title: '幂等', status: 'REVIEW' });

  const first = await landMerge({ dir, issue: { id: '456b' }, id: '456b', runCommand, mergeCommit: sha });
  assert.equal(first.ok, true, JSON.stringify(first));
  const once = JSON.stringify((await getIssue(dir, '456b')).touches);

  const second = await landMerge({ dir, issue: { id: '456b' }, id: '456b', runCommand, mergeCommit: sha });
  assert.equal(second.ok, true, JSON.stringify(second));
  const twice = JSON.stringify((await getIssue(dir, '456b')).touches);

  assert.equal(twice, once, '验收 5：同一 commit 重放不能刷新 at / 不能堆 prev');
  assert.ok(JSON.parse(twice).count === undefined && JSON.parse(twice).prev === undefined, '没有任何 prev/history 堆积');
});

test('台账写失败：回执 merged+ledgerWritten:false 带原码，副本保留，进度写失败不盖码', async (t) => {
  const { root, dir } = setupRepo(t);
  const sha = mergeOneChange(dir);
  const wt = join(root, 'wt');
  git(dir, ['worktree', 'add', '-q', '-b', 'issue-4wt', wt, 'main']);
  // 用「.Concerto 是普通文件」让台账写入必失败：比 chmod 只读可靠（Windows 上 chmod 不挡写），
  // 且 upsertIssue 与 appendProgress 会**同时**真失败 —— 正好验证进度失败不盖掉失败码。
  writeFileSync(join(dir, '.Concerto'), 'not a dir\n');

  const res = await landMerge({ dir, issue: { id: '456c', worktree: wt }, id: '456c', runCommand, mergeCommit: sha });
  assert.equal(res.merged, true, '合并已在 git 落地，回执必须说清楚');
  assert.equal(res.ledgerWritten, false);
  assert.equal(res.code, 'LEDGER_WRITE_FAILED', `验收 4：必须是既有码，不做新码：${JSON.stringify(res)}`);
  assert.equal('touchesWritten' in res, false, '不新增 touchesWritten 字段');
  assert.equal(res.ok, false);
  assert.ok(touchesWarning({ id: '456c', status: 'DONE', mergeCommit: sha }) === 'TOUCHES_MISSING', '台账确实没写进去');
  git(wt, ['rev-parse', 'HEAD']); // 副本还在（拆掉后这里会抛）
});

test('ALREADY_MERGED：ancestry 回填的主干 HEAD 是别人的合并，不许算成留痕', async (t) => {
  const { dir } = setupRepo(t);
  mergeFileChange(dir, { branch: 'issue-100', file: 'a.js', body: 'export const a = 1;\n' });
  // 后合的一单：主干 HEAD 现在指向**它**的合并提交，diff 里只有 lib/b.js
  const otherHead = mergeFileChange(dir, { branch: 'issue-200', file: 'b.js', body: 'export const b = 2;\n' });
  await upsertIssue(dir, { id: '456d', title: '已合', status: 'REVIEW' });

  const res = await settleAlreadyMerged({
    dir, issue: { id: '456d' }, id: '456d', runCommand,
    res: { ancestry: { sha: otherHead, branch: 'issue-456d' } },
  });
  assert.equal(res.ok, true, JSON.stringify(res));

  const after = await getIssue(dir, '456d');
  assert.equal(after.status, 'DONE');
  assert.equal(after.mergeCommit, otherHead, 'mergeCommit 沿用既有语义（主干 HEAD），本单不改它');
  assert.equal(touchesOf(after), null, '认不出是本单自己的合并提交 → 不写留痕（否则 modules 记成别人的 lib/b.js）');
  assert.ok(after.touchesWriteFailedAt, '缺留痕要记账，否则 TOUCHES_MISSING 会把这张单当漏写');
  assert.equal(after.touchesWriteFailedReason, 'not-own-merge-commit');

  // 判据是**来源**不是 sha：同一个 sha 以显式 mergeCommit 身份回来时照常算留痕。
  await upsertIssue(dir, { id: '456e', title: '已合·显式证据', status: 'REVIEW' });
  const res2 = await settleAlreadyMerged({ dir, issue: { id: '456e' }, id: '456e', runCommand, res: { mergeCommit: otherHead } });
  assert.equal(res2.ok, true, JSON.stringify(res2));
  const explicit = touchesOf(await getIssue(dir, '456e'));
  assert.deepEqual(explicit.modules, ['lib/b.js'], '显式证据下 diff 就是那一笔真合并');
  assert.equal(explicit.commit, otherHead);
  // 图可用且确实没人引用 → [] 但 importersKnown:true（与「不知道」区分开）
  assert.deepEqual(explicit.importers, []);
  assert.equal(explicit.importersKnown, true);
});

test('importersKnown：图不可用时 importers:[] 是「不知道」，不是「没人引用」', (t) => {
  const { dir } = setupRepo(t);
  const touches = touchesOfMerge({ dir, files: ['lib/x.js'], sha: 'b'.repeat(40) });
  assert.equal(touches.graph.files, 2, '图可用，x.js 只是不在图里');
  assert.equal(touches.importersKnown, false, '种子不在图里 = 不知道，不是没人引用');
  renameSync(join(dir, 'lib'), join(dir, 'lib-moved'));
  const blind = touchesOfMerge({ dir, files: ['lib/x.js'], sha: 'b'.repeat(40) });
  assert.deepEqual(blind.importers, []);
  assert.equal(blind.importersKnown, false, '图建不出来（available:false）同样是不知道');
  assert.equal(blind.graph.files, 0);
  assert.equal(blind.graph.edgeHash, 'e3b0c442', '空图的指纹照记，不编假边');
});

test('touchesWarning：老单无留痕不判违规，只有刚合并又漏写才 WARN', () => {
  assert.equal(touchesWarning({ id: '1', status: 'DONE', mergeCommit: 'abc' }), 'TOUCHES_MISSING');
  // 验收 3：迁移兼容 —— 老单没有 touches 也没有 mergeCommit / 不是 DONE，都不许因此 FAIL。
  assert.equal(touchesWarning({ id: '2', status: 'DONE' }), null, '老单没有 mergeCommit');
  assert.equal(touchesWarning({ id: '3', status: 'REVIEW', mergeCommit: 'abc' }), null, '没合完不算');
  assert.equal(touchesWarning({ id: '4', status: 'DONE', mergeCommit: 'abc', touchesWriteFailedAt: '2026-01-01T00:00:00Z' }), null, '已记账缺留痕的原因，不重复告警');
  assert.equal(touchesWarning({ id: '5', status: 'DONE', mergeCommit: 'abc', touches: { commit: 'abc' } }), null);
  assert.equal(touchesWarning(null), null);
  assert.equal(touchesOf({ id: '6' }), null, '老单读 touches 不抛');
  assert.equal(touchesOf({ touches: [] }), null, '数组是脏数据，按没有处理');
});
