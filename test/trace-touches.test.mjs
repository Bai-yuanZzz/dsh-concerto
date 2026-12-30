// #456 合并留痕：landMerge 必须把「这次合并碰了哪些模块、谁被牵连」与 mergeCommit **同一笔**
// 写进 issue.touches。分两笔会留下「已 DONE、无 touches」的单，没有任何闸能发现。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { landMerge, settleAlreadyMerged } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { runCommand } from '../lib/runner.js';
import { touchesOf, touchesOfMerge, touchesWarning } from '../lib/trace-touches.js';
import { buildMergeTool } from '../lib/tools-merge.js';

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
  assert.equal(touches.testsKnown, true, '有 gate.test.files 就是「已知」');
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
  assert.equal(touches.testsKnown, false, '没传 tests = 不知道，与「确实没有相关测试」分开');
  renameSync(join(dir, 'lib'), join(dir, 'lib-moved'));
  const blind = touchesOfMerge({ dir, files: ['lib/x.js'], sha: 'b'.repeat(40) });
  assert.deepEqual(blind.importers, []);
  assert.equal(blind.importersKnown, false, '图建不出来（available:false）同样是不知道');
  assert.equal(blind.graph.files, 0);
  assert.equal(blind.graph.edgeHash, 'e3b0c442', '空图的指纹照记，不编假边');
});

test('testsKnown：skipTest 的闸证据没有 files → 不知道；docs-only 的空数组 → 已知', async (t) => {
  const { dir } = setupRepo(t);
  // skipTest=true 的证据形态（lib/concerto-gates-merge.js）：只有 why/total/pass，没有 files 也没有 reason。
  await upsertIssue(dir, { id: '456f', title: '跳测', status: 'REVIEW', gate: { test: { ranOn: null, why: 'skipTest=true', total: 0, pass: 0 } } });
  const sha1 = mergeOneChange(dir);
  const skipped = (await landMerge({ dir, issue: { id: '456f' }, id: '456f', runCommand, mergeCommit: sha1 }));
  assert.equal(skipped.ok, true, JSON.stringify(skipped));
  const skippedTouches = touchesOf(await getIssue(dir, '456f'));
  assert.deepEqual(skippedTouches.tests, []);
  assert.equal(skippedTouches.testsKnown, false, '跳测时的 tests:[] 是「不知道」，不许读成「确实没有相关测试」');

  await upsertIssue(dir, { id: '456g', title: '只改文档', status: 'REVIEW', gate: { test: { mode: 'impact', reason: 'docs-only' } } });
  const sha2 = mergeFileChange(dir, { branch: 'issue-456g', file: 'c.js', body: 'export const c = 3;\n' });
  const docs = await landMerge({ dir, issue: { id: '456g' }, id: '456g', runCommand, mergeCommit: sha2 });
  assert.equal(docs.ok, true, JSON.stringify(docs));
  const docTouches = touchesOf(await getIssue(dir, '456g'));
  assert.deepEqual(docTouches.tests, []);
  assert.equal(docTouches.testsKnown, true, 'docs-only 的空数组是「已知没有」，不是不知道');
});

/**
 * 复审②的重试链：第一次 ancestry 收尾 upsert 成功、`settleIssue` 写失败 → 台账停在
 * 「非 DONE + mergeCommit=主干 HEAD + touchesWriteFailedAt」；再合一次仍走 ancestry 分支。
 * 旧守卫（`row.mergeCommit !== sha` 才拒）在这个状态上放行 —— 主干 HEAD 正是其中记着的值 ——
 * 于是 `${sha}^1..${sha}` 算出主干上**别人**那笔合并的 diff，别人的模块记到本单头上。
 */
test('重试链：ancestry 收尾写失败后再来一次，仍不把别人的 diff 记成本单留痕', async (t) => {
  const { dir } = setupRepo(t);
  mergeFileChange(dir, { branch: 'issue-300', file: 'a.js', body: 'export const a = 1;\n' });
  const otherHead = mergeFileChange(dir, { branch: 'issue-400', file: 'b.js', body: 'export const b = 2;\n' });
  await upsertIssue(dir, { id: '456h', title: '已合·重试', status: 'REVIEW' });

  // 只让**结算那一笔**失败：写 mergeCommit/缺留痕原因的那笔照常落地，写 status:DONE 的那笔抛 ENOSPC
  // （写阶段的 errno 直接是硬失败 LEDGER_WRITE_FAILED，不会陪跑重试预算）。
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = (file, data, ...rest) => {
    // 只打本单实体的原子写（`issues/456h.json.<pid>.<ts>.tmp`），且只在它写 DONE 那一笔 ——
    // 前一笔（mergeCommit + touchesWriteFailedAt，status 仍是 REVIEW）照常落地。
    if (/[\\/]issues[\\/]456h\.json\./.test(String(file)) && /"status"\s*:\s*"DONE"/.test(String(data))) {
      const e = new Error('ENOSPC: no space left on device, write');
      e.code = 'ENOSPC';
      throw e;
    }
    return realWrite(file, data, ...rest);
  };
  let first;
  try {
    first = await settleAlreadyMerged({ dir, issue: { id: '456h' }, id: '456h', runCommand, res: { ancestry: { sha: otherHead } } });
  } finally {
    fs.writeFileSync = realWrite;
  }
  assert.equal(first.ledgerFailed, true, `第一笔该成功、第二笔该失败：${JSON.stringify(first)}`);
  assert.equal(first.code, 'LEDGER_WRITE_FAILED');
  assert.match(String(first.note), /留痕未写（not-own-merge-commit）/, '回执不许说「留痕已落账」—— 那笔写的是 touchesWriteFailedAt');

  // 中断现场：非 DONE + mergeCommit=主干 HEAD + 缺留痕原因。
  const stuck = await getIssue(dir, '456h');
  assert.notEqual(stuck.status, 'DONE');
  assert.equal(stuck.mergeCommit, otherHead);
  assert.equal(stuck.touchesWriteFailedReason, 'not-own-merge-commit');
  assert.ok(stuck.touchesWriteFailedAt);

  // 对照组：同一个 sha 当显式 mergeCommit 用时，diff 确实是别人的 lib/b.js（旧守卫放行的就是这一笔）。
  await upsertIssue(dir, { id: '456i', title: '显式证据对照组', status: 'REVIEW' });
  const control = await settleAlreadyMerged({ dir, issue: { id: '456i' }, id: '456i', runCommand, res: { mergeCommit: otherHead } });
  assert.equal(control.ok, true, JSON.stringify(control));
  assert.ok(touchesOf(await getIssue(dir, '456i')).modules.includes('lib/b.js'), '对照组证明那个 sha 的 diff 是别人的');

  // 重试：仍走 ancestry 分支，必须仍不写留痕。
  const again = await settleAlreadyMerged({ dir, issue: { id: '456h' }, id: '456h', runCommand, res: { ancestry: { sha: otherHead } } });
  assert.equal(again.ok, true, JSON.stringify(again));
  const after = await getIssue(dir, '456h');
  assert.equal(after.status, 'DONE');
  assert.equal(touchesOf(after), null, '重试仍认不出是本单的合并提交 → 不许有 touches');
  assert.equal(after.touchesWriteFailedReason, 'not-own-merge-commit');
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

/** #457①：闸证据只留前 50 条（`concerto-gates-merge.js` 的 `slice(0, 50)`），真实条数在 `filesTotal`。 */
test('testsTruncated：filesTotal > tests.length 才是截断，缺总数不算（#457）', (t) => {
  const { dir } = setupRepo(t);
  const fifty = Array.from({ length: 50 }, (_, i) => `test/t${String(i).padStart(2, '0')}.test.mjs`);
  const base = { dir, files: ['lib/fs-lock.js'], sha: 'c'.repeat(40) };
  const cut = touchesOfMerge({ ...base, tests: fifty, filesTotal: 51 });
  assert.equal(cut.tests.length, 50);
  assert.equal(cut.testsKnown, true);
  assert.equal(cut.testsTruncated, true, '真实 51 条只记下 50 条 → 必须说截断了');
  assert.equal(touchesOfMerge({ ...base, tests: fifty, filesTotal: 50 }).testsTruncated, false, '正好 50 条不截断');
  // 老闸证据没有 filesTotal：判不出来 —— 不许读成「截断了」（猜出来的截断比不记更坏）。
  assert.equal(touchesOfMerge({ ...base, tests: fifty }).testsTruncated, false, '缺总数 = 判不出来，不是截断');
  assert.equal(touchesOfMerge({ ...base, tests: null, filesTotal: 51 }).testsTruncated, false, '不知道 tests 时谈不上截断');
});

test('landMerge：闸证据的 filesTotal 传到 touches.testsTruncated（#457）', async (t) => {
  const { dir } = setupRepo(t);
  const sha = mergeOneChange(dir);
  const fifty = Array.from({ length: 50 }, (_, i) => `test/t${String(i).padStart(2, '0')}.test.mjs`);
  await upsertIssue(dir, {
    id: '457a', title: '截断', status: 'REVIEW',
    gate: { test: { mode: 'impact', reason: 'impact', files: fifty, filesTotal: 51 } },
  });
  const res = await landMerge({ dir, issue: { id: '457a' }, id: '457a', runCommand, mergeCommit: sha });
  assert.equal(res.ok, true, JSON.stringify(res));
  const touches = touchesOf(await getIssue(dir, '457a'));
  assert.equal(touches.tests.length, 50, '记下来的是闸给的前 50 条');
  assert.equal(touches.testsTruncated, true, '只留 50 条时必须标截断，否则回执听着像全量 50 个');
});

/** #457④：`prev` 的唯一规则 —— 换了 commit 才压一跳，同 commit 重放逐字段不变。 */
test('mergeTouches 的 prev：换 commit 压一跳，同 commit 重放不压也不刷新 at（#457）', async (t) => {
  const { dir } = setupRepo(t);
  const sha1 = mergeOneChange(dir);
  await upsertIssue(dir, { id: '457b', title: 'prev', status: 'REVIEW' });
  assert.equal((await landMerge({ dir, issue: { id: '457b' }, id: '457b', runCommand, mergeCommit: sha1 })).ok, true);
  const one = touchesOf(await getIssue(dir, '457b'));
  assert.equal(one.prev, undefined, '第一次合并没有 prev');

  const sha2 = mergeFileChange(dir, { branch: 'issue-457b-2', file: 'fs-lock.js', body: `${LOCK_V2}// again\n` });
  assert.equal((await landMerge({ dir, issue: { id: '457b' }, id: '457b', runCommand, mergeCommit: sha2 })).ok, true);
  const two = touchesOf(await getIssue(dir, '457b'));
  assert.equal(two.commit, sha2);
  assert.deepEqual(two.prev, { commit: sha1, at: one.at }, 'prev 只一跳：上一笔的 commit 与时间');

  assert.equal((await landMerge({ dir, issue: { id: '457b' }, id: '457b', runCommand, mergeCommit: sha2 })).ok, true);
  assert.deepEqual(touchesOf(await getIssue(dir, '457b')), two, '同 commit 重放：逐字段相等（不压 prev、at 不刷新）');
});

/** 只让结算那一笔（写 `status:DONE`）失败：前一笔 mergeCommit 照常落地。 */
function failSettleWriteOnce(id) {
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = (file, data, ...rest) => {
    const p = String(file).replace(/\\/g, '/');
    if (p.includes(`/issues/${id}.json.`) && /"status"\s*:\s*"DONE"/.test(String(data))) {
      const e = new Error('ENOSPC: no space left on device, write');
      e.code = 'ENOSPC';
      throw e;
    }
    return realWrite(file, data, ...rest);
  };
  return () => { fs.writeFileSync = realWrite; };
}

/** #457③：重试链双失败时，台账里上一次真合并的留痕还在 —— 回执不许说「留痕未写」。 */
test('重试链文案：台账里还有上一次真合并的留痕 → 回执说「沿用」，不说「未写」（#457）', async (t) => {
  const { dir } = setupRepo(t);
  mergeFileChange(dir, { branch: 'issue-500', file: 'a.js', body: 'export const a = 1;\n' });
  const otherHead = mergeFileChange(dir, { branch: 'issue-600', file: 'b.js', body: 'export const b = 2;\n' });
  // 上一次真合并留下的那一笔（台账是浅合并、不清旧字段，所以它还在盘上）。
  const kept = { schema: 'touches@1', at: '2026-01-01T00:00:00.000Z', commit: 'f'.repeat(40), modules: ['lib/fs-lock.js'], tests: [], testsKnown: true, testsTruncated: false };
  await upsertIssue(dir, { id: '457c', title: '已合·重试', status: 'REVIEW', touches: kept });

  const restore = failSettleWriteOnce('457c');
  let first;
  try {
    first = await settleAlreadyMerged({ dir, issue: { id: '457c' }, id: '457c', runCommand, res: { ancestry: { sha: otherHead } } });
  } finally {
    restore();
  }
  assert.equal(first.ledgerFailed, true, `第一笔该成功、第二笔该失败：${JSON.stringify(first)}`);
  assert.match(String(first.note), /沿用上一次真合并的留痕（本次未重算：not-own-merge-commit）/, `文案要认台账里还在的留痕：${first.note}`);
  assert.doesNotMatch(String(first.note), /留痕未写/, '留痕还在盘上，说「未写」是反话');
  // 「沿用」不是嘴上说：盘上那份确实没被抹掉，也没被换成别人的模块。
  assert.deepEqual(touchesOf(await getIssue(dir, '457c')), kept);
});

/** #457①：`TOUCHES_MISSING` 接进 `code_merge action=status` 回执 —— 只提醒，不改合并判定。 */
test('code_merge status：缺留痕回 warnings（不拒），记账过 / 有留痕的单不报（#457）', async (t) => {
  const { dir } = setupRepo(t);
  const tool = buildMergeTool({ workDir: () => dir, runCommand });
  await upsertIssue(dir, { id: '457d', title: '老单', status: 'DONE', mergeCommit: 'a'.repeat(40) });
  const st = await tool.execute({ id: '457d', action: 'status' }, { agent: null });
  assert.equal(st.warnings?.[0]?.code, 'TOUCHES_MISSING', `缺留痕要能读到：${JSON.stringify(st)}`);
  assert.equal(st.warnings[0].id, '457d');
  assert.ok(st.warnings[0].hint, '警告要带人话');
  assert.match(String(st.report), /TOUCHES_MISSING/, '结构化字段之外，报告里也要看得见');
  // 只提醒：DONE+mergeCommit 的既有结论一个字不动（老单一律按「无留痕」读，不判违规）。
  assert.match(String(st.report), /已合并/);

  await upsertIssue(dir, { id: '457e', title: '记账过', status: 'DONE', mergeCommit: 'b'.repeat(40), touchesWriteFailedAt: '2026-01-01T00:00:00Z' });
  const st2 = await tool.execute({ id: '457e', action: 'status' }, { agent: null });
  assert.equal(st2.warnings, undefined, '已记 touchesWriteFailedAt 不算漏写');

  await upsertIssue(dir, { id: '457f', title: '有留痕', status: 'DONE', mergeCommit: 'c'.repeat(40), touches: { schema: 'touches@1', commit: 'c'.repeat(40) } });
  assert.equal((await tool.execute({ id: '457f', action: 'status' }, { agent: null })).warnings, undefined, '有 touches 的单不报');
});
