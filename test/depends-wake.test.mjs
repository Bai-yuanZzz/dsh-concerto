// #431：单与单的依赖边 + 唤醒闸。
//
// 病：`#427` 合进主干后 `#430` 没人叫醒（台账里根本没有「我在等 #427」这条边）。
// 这里逐条钉住 `lib/concerto-depends-wake.js` 头部写的六条判据 —— 「加命中条件、防误判唤醒」，
// 所以负例比正例多：每一条「不该唤醒」的形态都要有一条用例。
//
// 夹具分两层：
//   · 纯函数层（computeWake / selectWakeBatch）：in-memory 台账 + 注入 isAncestor，毫秒级；
//   · 真 git 层（runDependsWake）：真仓 + 真 merge commit + 真台账（`.Concerto/issues`），
//     因为祖先关系是本单的核心 —— 进程内假数据证明不了 `merge-base --is-ancestor` 的口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  computeWake, selectWakeBatch, wokeForOf, dependsOnOf, runDependsWake, DEPENDS_MAX_PER_TICK,
} from '../lib/concerto-depends-wake.js';
import { upsertIssue, loadIssues, savePrMode, normalizeDependsOn } from '../lib/concerto-store.js';
import { deriveLive } from '../lib/concerto-live.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { applyRemoteActions } from '../lib/watcher-remote.js';

const cleanups = [];
process.on('exit', () => {
  for (const fn of cleanups) { try { fn(); } catch { /* 清理失败不挡结论 */ } }
});
function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(dir, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).trim();
}

function newRepo() {
  const dir = tmp('cs-dep-wake-');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  commit(dir, 'init', 'init.txt');
  return dir;
}

function commit(dir, message, file = 'f.txt') {
  writeFileSync(join(dir, file), `${message}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** 依次写台账（前置先写，依赖边才指得到人）。 */
async function seed(dir, rows) {
  for (const row of rows) {
    const res = await upsertIssue(dir, { title: String(row.id), ...row });
    assert.notEqual(res?.ok, false, `seed #${row.id} 被拒：${JSON.stringify(res)}`);
  }
}

async function rowOf(dir, id) {
  const ledger = await loadIssues(dir);
  return (ledger.issues ?? []).find((row) => String(row.id) === String(id));
}

const parked = (extra = {}) => ({ id: '2', title: '等前置', status: 'PARKED', dependsOn: ['#1'], ...extra });
const landedDep = (extra = {}) => ({ id: '1', title: '前置', status: 'DONE', mergeCommit: 'abc1234', ...extra });
const ledgerOf = (...rows) => ({ issues: rows });

// ---------------------------------------------------------------------------
// 纯函数层：六条判据逐条打掉
// ---------------------------------------------------------------------------

test('#431 ② 前置已合且是目标分支祖先 → wake，指纹是 sha256', () => {
  const ledger = ledgerOf(landedDep());
  const verdict = computeWake(parked(), ledger, { isAncestor: () => true });
  assert.equal(verdict.action, 'wake');
  assert.match(verdict.wokeFor, /^[0-9a-f]{64}$/);
  assert.equal(verdict.wokeFor, wokeForOf(parked(), ledger));
  assert.equal(verdict.depsFingerprint, '1');
});

test('#431 ②③ 前置 DONE 但提交不在目标分支上 → 不唤醒（这条钉住「只看 status===\'DONE\'」的退化写法）', () => {
  const ledger = ledgerOf(landedDep());
  const verdict = computeWake(parked(), ledger, { isAncestor: () => false });
  assert.equal(verdict.action, 'wait', '只看 DONE 就唤醒是错的：提交不在主干 = 前置没真的落地');
  assert.match(verdict.why, /不在目标分支/);
  // 反面立据：同一份台账，只要祖先成立就该唤醒 —— 差别只可能来自祖先判定。
  assert.equal(computeWake(parked(), ledger, { isAncestor: () => true }).action, 'wake');
});

test('#431 ③ 祖先关系判不了（命令失败）→ fail-closed 不唤醒', () => {
  const verdict = computeWake(parked(), ledgerOf(landedDep()), { isAncestor: () => null });
  assert.equal(verdict.action, 'wait');
  assert.match(verdict.why, /判不了/);
  // 忘传 facts 也必须不唤醒（缺省方向与「判不了」一致）。
  assert.equal(computeWake(parked(), ledgerOf(landedDep()), {}).action, 'wait');
});

test('#431 ⑤ 前置死路四种形态 → block 且 why 非空（FAILED / DONE+abandoned / 不存在 / DONE 无 mergeCommit）', () => {
  const cases = [
    ['FAILED', ledgerOf({ id: '1', status: 'FAILED' }), /FAILED/],
    ['DONE+abandoned', ledgerOf(landedDep({ closedReason: 'abandoned' })), /abandoned/],
    ['DONE+superseded', ledgerOf(landedDep({ closedReason: 'superseded' })), /superseded/],
    ['前置不存在', ledgerOf(), /不在台账/],
    ['DONE 无 mergeCommit', ledgerOf({ id: '1', status: 'DONE' }), /mergeCommit/],
  ];
  for (const [name, ledger, why] of cases) {
    const verdict = computeWake(parked(), ledger, { isAncestor: () => true });
    assert.equal(verdict.action, 'block', `${name} 应判死路`);
    assert.match(verdict.why, why, `${name} 的 why 要写清楚`);
  }
});

test('#431 ① 不是 PARKED / 没有依赖边 / 分诊搁置 → 都不归唤醒闸管', () => {
  const ledger = ledgerOf(landedDep());
  for (const status of ['READY', 'RUNNING', 'REVIEW', 'DONE', 'FAILED', 'TRIAGING']) {
    const verdict = computeWake(parked({ status }), ledger, { isAncestor: () => true });
    assert.equal(verdict.action, 'none', `${status} 不该被唤醒闸动`);
  }
  assert.equal(computeWake(parked({ dependsOn: [] }), ledger, { isAncestor: () => true }).action, 'none');
  assert.equal(computeWake(parked({ dependsOn: undefined }), ledger, { isAncestor: () => true }).action, 'none');
  // #326 的分诊搁置借同一个 PARKED，出边只认人工恢复条件。
  const triaged = computeWake(parked({ reviewTriage: { parkedReason: '审校重试耗尽' } }), ledger, { isAncestor: () => true });
  assert.equal(triaged.action, 'none');
  assert.match(triaged.why, /分诊/);
});

test('#431 ④ 唤醒后状态已不是 PARKED → 不会再算一次 wake（幂等）', () => {
  const woken = parked({ status: 'READY', wokeAt: 'T', wokeFor: 'x' });
  assert.equal(computeWake(woken, ledgerOf(landedDep()), { isAncestor: () => true }).action, 'none');
});

test('#431 ⑥ selectWakeBatch 每 tick 最多唤醒 2 单', () => {
  const deps = [landedDep()];
  const parkedRows = ['2', '3', '4', '5'].map((id) => parked({ id, dependsOn: ['1'] }));
  const batch = selectWakeBatch(parkedRows, ledgerOf(...deps), { isAncestor: () => true });
  assert.equal(batch.length, DEPENDS_MAX_PER_TICK);
  assert.deepEqual(batch.map((row) => row.id), ['2', '3']);
  const one = selectWakeBatch(parkedRows, ledgerOf(...deps), { isAncestor: () => true }, { maxPerTick: 1 });
  assert.deepEqual(one.map((row) => row.id), ['2']);
});

test('#431 ⑤ block 只在原因变了才写盘（否则每 tick 刷一遍 waitingOn）', () => {
  const ledger = ledgerOf({ id: '1', status: 'FAILED' });
  const fresh = parked();
  const first = selectWakeBatch([fresh], ledger, { isAncestor: () => true });
  assert.deepEqual(first.map((row) => row.action), ['block']);
  const already = parked({ waitingOn: { state: 'blocked', why: first[0].why, at: 'T' } });
  assert.deepEqual(selectWakeBatch([already], ledger, { isAncestor: () => true }), []);
});

test('#431 依赖边归一：去 #、去空、去重（store 与纯函数同口径）', () => {
  assert.deepEqual(normalizeDependsOn(['#1', ' 2 ', '2', '', '#1', null]), ['1', '2']);
  assert.deepEqual(normalizeDependsOn(undefined), []);
  assert.deepEqual(dependsOnOf({ dependsOn: ['#1', 1, '  '] }), ['1']);
});

test('#431 deriveLive：两种 PARKED 语义分开说，唤醒后的 READY 进等你区', () => {
  const view = deriveLive('/x', ledgerOf(
    { id: '11', status: 'PARKED', dependsOn: ['1', '2'] },
    { id: '12', status: 'PARKED', dependsOn: ['1'], waitingOn: { state: 'blocked', why: '#1 已中止' } },
    { id: '16', status: 'PARKED', dependsOn: ['9'], waitingOn: { state: 'blocked', why: '前置 #9 不在台账里', blockedKind: 'incomplete' } },
    { id: '13', status: 'PARKED', reviewTriage: { parkedReason: '审校重试耗尽' } },
    { id: '14', status: 'READY', wokeAt: 'T', wokeFor: 'x' },
    { id: '15', status: 'READY', title: '普通新单' },
  ), new Date('2026-01-01T00:00:00Z'));
  const why = (id) => view.awaitingMe.find((row) => row.id === id)?.why;
  assert.equal(why('11'), '等前置 #1 #2');
  assert.equal(why('12'), '前置失败：#1 已中止');
  // 前置不在册 / DONE 没 mergeCommit 是台账脏了，不是「有人失败了」—— 措辞必须分开，否则人被指向不存在的失败单。
  assert.equal(why('16'), '前置数据不全：前置 #9 不在台账里');
  assert.equal(why('13'), '已搁置（等恢复条件）');
  assert.equal(why('14'), '前置已合，等你派单');
  assert.deepEqual(view.open.map((row) => row.id), ['15'], '唤醒后的 READY 不混进待开工');
});

// ---------------------------------------------------------------------------
// 真 git 层
// ---------------------------------------------------------------------------

test('#431 真 git：前置合进主干 → 唤醒成 READY，返工计数不清零', async () => {
  const dir = newRepo();
  const sha = commit(dir, 'land #1');
  await seed(dir, [
    { id: '1', status: 'DONE', mergeCommit: sha },
    { id: '2', status: 'PARKED', dependsOn: ['1'], reviewRounds: 2 },
  ]);
  const out = await runDependsWake(dir);
  assert.deepEqual(out.woken, ['2']);
  assert.equal(out.target, 'HEAD');
  const after = await rowOf(dir, '2');
  assert.equal(after.status, 'READY');
  assert.equal(after.reviewRounds, 2, 'PARKED→READY 的人工重开口径不该清返工历史');
  assert.equal(after.waitingOn.state, 'woken');
  assert.match(after.wokeFor, /^[0-9a-f]{64}$/);
  // #431 复审：唤醒即清边 —— 边留着，dispatch 会被压回 PARKED、唤醒标记被状态迁移清掉，每 tick 空转。
  // 「凭谁被唤醒」这个事实由 wokeFor 留着（sha256(id@mergeCommit)），不靠边本身。
  assert.deepEqual(after.dependsOn, [], '唤醒后这条边必须消失，否则 dispatch 会把单压回 PARKED 无限空转');
  assert.equal(after.wokeFor, wokeForOf({ dependsOn: ['1'] }, { issues: [{ id: '1', mergeCommit: sha }] }),
    '留痕靠 wokeFor：清边之后仍要能核对「凭哪个提交被唤醒」');
});

test('#431 真 git：双 tick 幂等 —— 第二次不再唤醒，台账不再变', async () => {
  const dir = newRepo();
  const sha = commit(dir, 'land #1');
  await seed(dir, [
    { id: '1', status: 'DONE', mergeCommit: sha },
    { id: '2', status: 'PARKED', dependsOn: ['1'] },
  ]);
  assert.deepEqual((await runDependsWake(dir)).woken, ['2']);
  const first = await rowOf(dir, '2');
  const second = await runDependsWake(dir);
  assert.deepEqual(second.woken, []);
  assert.deepEqual(second.blocked, []);
  const after = await rowOf(dir, '2');
  assert.equal(after.status, 'READY');
  assert.equal(after.wokeAt, first.wokeAt);
});

test('#431 真 git：mergeCommit 在别的分支上（不是主干祖先）→ 保持 PARKED', async () => {
  const dir = newRepo();
  git(dir, 'checkout', '-q', '-b', 'side');
  const sideSha = commit(dir, 'side work', 'side.txt');
  git(dir, 'checkout', '-q', 'main');
  await seed(dir, [
    { id: '1', status: 'DONE', mergeCommit: sideSha },
    { id: '2', status: 'PARKED', dependsOn: ['1'] },
  ]);
  const out = await runDependsWake(dir);
  assert.deepEqual(out.woken, []);
  assert.equal((await rowOf(dir, '2')).status, 'PARKED');
});

test('#431 真 git：prMode 下本地 HEAD 落后，但 origin/main 已含 → 仍要唤醒', async () => {
  const dir = newRepo();
  const origin = tmp('cs-dep-origin-');
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', 'origin', 'main');
  // 上游再走一步：本地 HEAD 故意落后（squash 合并发生在 GitHub 侧）。
  const upstream = tmp('cs-dep-upstream-');
  git(upstream, 'clone', '-q', origin, '.');
  git(upstream, 'config', 'user.email', 't@example.invalid');
  git(upstream, 'config', 'user.name', 't');
  git(upstream, 'config', 'commit.gpgsign', 'false');
  const upstreamSha = commit(upstream, 'land upstream #1');
  git(upstream, 'push', '-q', 'origin', 'main');
  await savePrMode(dir, true);
  await seed(dir, [
    { id: '1', status: 'DONE', mergeCommit: upstreamSha },
    { id: '2', status: 'PARKED', dependsOn: ['1'] },
  ]);
  // 先立据：本地 HEAD 确实不含那个提交（否则这条用例证明不了 prMode 分支）。
  assert.throws(() => git(dir, 'merge-base', '--is-ancestor', upstreamSha, 'HEAD'), /.*/);
  const out = await runDependsWake(dir);
  assert.equal(out.target, 'origin/main');
  assert.equal(out.woken[0], '2');
  assert.equal((await rowOf(dir, '2')).status, 'READY');
});

test('#431 真台账：前置 FAILED → 保持 PARKED，waitingOn.state=blocked 且 why 非空', async () => {
  const dir = tmp('cs-dep-ledger-');
  await seed(dir, [
    { id: '1', status: 'FAILED' },
    { id: '2', status: 'PARKED', dependsOn: ['1'] },
  ]);
  const out = await runDependsWake(dir, { git: () => ({ code: 1, stdout: '' }) });
  assert.deepEqual(out.blocked, ['2']);
  const after = await rowOf(dir, '2');
  assert.equal(after.status, 'PARKED');
  assert.equal(after.waitingOn.state, 'blocked');
  assert.match(after.waitingOn.why, /FAILED/);
});

test('#431 真台账：分诊搁置的 PARKED（reviewTriage.parkedReason）不被依赖闸唤走', async () => {
  const dir = tmp('cs-dep-triage-');
  await seed(dir, [
    { id: '1', status: 'DONE', mergeCommit: 'deadbeef' },
    { id: '2', status: 'PARKED', dependsOn: ['1'], reviewTriage: { parkedReason: '审校重试耗尽', attempts: 2 } },
  ]);
  const out = await runDependsWake(dir, { git: () => ({ code: 0, stdout: '' }) });
  assert.deepEqual(out.woken, []);
  assert.deepEqual(out.blocked, []);
  const after = await rowOf(dir, '2');
  assert.equal(after.status, 'PARKED');
  assert.equal(after.reviewTriage.parkedReason, '审校重试耗尽');
});

test('#431 成环检测：A→B→A 与自引用都被 DEPENDS_CYCLE 拒（锁内判，绕不过 upsertIssue）', async () => {
  const dir = tmp('cs-dep-cycle-');
  await seed(dir, [{ id: '1', status: 'PARKED', dependsOn: ['2'] }]);
  const twoWay = await upsertIssue(dir, { id: '2', title: 'b', status: 'PARKED', dependsOn: ['1'] });
  assert.equal(twoWay.ok, false);
  assert.equal(twoWay.code, 'DEPENDS_CYCLE');
  assert.ok((twoWay.cycle ?? []).includes('1'), `cycle 要指出来路：${JSON.stringify(twoWay)}`);
  const selfRef = await upsertIssue(dir, { id: '3', title: 'c', status: 'PARKED', dependsOn: ['3'] });
  assert.equal(selfRef.code, 'DEPENDS_CYCLE');
  // 拒了就是拒了：台账里不许留下半个环。
  assert.equal((await rowOf(dir, '2')), undefined);
  assert.deepEqual((await rowOf(dir, '1')).dependsOn, ['2']);
});

test('#431 字段名反证：台账写 mergeSha（不是 mergeCommit）→ 永远不唤醒', async () => {
  const dir = newRepo();
  const sha = commit(dir, 'land #1');
  await seed(dir, [
    { id: '1', status: 'DONE', mergeSha: sha },
    { id: '2', status: 'PARKED', dependsOn: ['1'] },
  ]);
  const out = await runDependsWake(dir);
  assert.deepEqual(out.woken, [], 'mergeSha 没有任何读点，依赖单不该被放出来');
  const after = await rowOf(dir, '2');
  assert.equal(after.status, 'PARKED');
  assert.match(after.waitingOn.why, /mergeCommit/);
});

// ---------------------------------------------------------------------------
// 审校四条（#431 复审：接线没接上的那两处最致命）
// ---------------------------------------------------------------------------

test('#431 审校：`set` 收 dependsOn 真落盘（归一 / 显式清空 / 归一成空拒写）', async () => {
  const dir = newRepo();
  const sha = commit(dir, 'land #1');
  await seed(dir, [{ id: '1', status: 'DONE', mergeCommit: sha }, { id: '2', status: 'PARKED' }]);
  const set = (args) => setAction({ deps: {}, args, exec: { agent: { name: 't' } }, dir });
  // 红证：改前回执「已更新」而台账 `dependsOn` 是 undefined，补的边一条都没落地。
  await set({ id: '2', dependsOn: ['#1', ' 1 ', ''] });
  assert.deepEqual((await rowOf(dir, '2')).dependsOn, ['1'], '`ops` 参数表承诺了 set 收 dependsOn，台账就必须有');
  await set({ id: '2', dependsOn: [] });
  assert.deepEqual((await rowOf(dir, '2')).dependsOn, [], '显式 [] 才是清空');
  const refused = await set({ id: '2', dependsOn: ['  '] });
  assert.equal(refused.code, 'DEPENDS_ON_EMPTY', '给了内容却归一成空 = 静默清空，必须拒');
  assert.deepEqual((await rowOf(dir, '2')).dependsOn, [], '拒了就不许动盘上的值');
  // store 锁内的成环检测对 set 同样生效：拒了就回执「没落盘」，不许盖成「已更新」。
  await set({ id: '2', dependsOn: ['1'] });
  const cyclic = await set({ id: '1', dependsOn: ['2'] });
  assert.equal(cyclic.code, 'DEPENDS_CYCLE', '成环必须当场报出来');
  assert.equal((await rowOf(dir, '1')).dependsOn, undefined, '被拒的成环边不许落盘');
});

test('#431 审校：远端把前置写成 DONE → 等它的单在**同一轮**唤醒（sawDone 读行本身）', async () => {
  const dir = newRepo();
  const sha = commit(dir, 'land #1');
  await seed(dir, [{ id: '1', status: 'REVIEW' }, { id: '2', status: 'PARKED', dependsOn: ['1'] }]);
  const out = await applyRemoteActions(dir, [{
    type: 'setStatus', id: '1', status: 'DONE', remoteMerged: true, mergeCommit: sha,
  }]);
  assert.deepEqual(out.applied, ['setStatus']);
  assert.equal((await rowOf(dir, '2')).status, 'READY', '同一轮就该放开，不是等下一 tick 兜底');
});

test('#431 审校：状态真的变了就抹掉唤醒标记（重开的单不许永远显示「前置已合，等你派单」）', async () => {
  const dir = newRepo();
  const sha = commit(dir, 'land #1');
  await seed(dir, [{ id: '1', status: 'DONE', mergeCommit: sha }, { id: '2', status: 'PARKED', dependsOn: ['1'] }]);
  assert.deepEqual((await runDependsWake(dir)).woken, ['2']);
  const woken = await rowOf(dir, '2');
  assert.ok(woken.wokeAt && woken.waitingOn, '前置：唤醒自己那一笔要写标记');
  await upsertIssue(dir, { id: '2', status: 'RUNNING' });
  await upsertIssue(dir, { id: '2', status: 'FAILED' });
  await upsertIssue(dir, { id: '2', status: 'READY' }, { reopen: true });
  const reopened = await rowOf(dir, '2');
  assert.equal(reopened.status, 'READY');
  assert.equal(reopened.wokeAt, undefined, 'wokeAt 只写不清 → 看板永久「前置已合，等你派单」');
  assert.equal(reopened.waitingOn, undefined);
  const view = deriveLive(dir, { issues: [reopened] }, new Date('2026-01-01T00:00:00Z'));
  assert.deepEqual(view.open.map((row) => row.id), ['2'], '重开的单要回到「待开工」');
});

// ---------------------------------------------------------------------------
// 复审第二轮（#431）：依赖边不能默认失效 —— 备单就得把单停进 PARKED
// ---------------------------------------------------------------------------

test('#431 复审：备单带 dependsOn → 台账 PARKED + waitingOn.state=waiting，前置落地后下一 tick 变 READY', async () => {
  const dir = newRepo();
  const { prepareIssue } = await import('../lib/concerto-dispatch-bind.js');
  const { runCommand } = await import('../lib/runner.js');
  await seed(dir, [{ id: '1', status: 'READY' }]);
  const made = await prepareIssue({
    dir, runCommand,
    issue: { id: '2', title: '等前置', folders: ['lib'], dependsOn: ['#1'], body: '## 怎么做\n1. 先读 lib/x.js。' },
  });
  assert.equal(made.ok, true, `备单被拒：${JSON.stringify(made)}`);
  assert.equal(made.status, 'PARKED');
  // 红证：改前这里写的是 READY（`computeWake` 只处理 PARKED），前置再怎么合都唤不醒。
  const parkedRow = await rowOf(dir, '2');
  assert.equal(parkedRow.status, 'PARKED', '备单带依赖边必须落 PARKED，否则唤醒闸永远看不见它');
  assert.equal(parkedRow.waitingOn?.state, 'waiting');
  assert.deepEqual(parkedRow.dependsOn, ['1']);
  // 前置还没合：这一 tick 什么都不做（别在「等」和「唤醒」之间出错）。
  assert.deepEqual((await runDependsWake(dir)).woken, []);
  // 前置合进主干 → 同一套闸把它放回 READY（这就是「备单给一条边、然后什么都不用做」）。
  const sha = commit(dir, 'land #1');
  await upsertIssue(dir, { id: '1', status: 'DONE', mergeCommit: sha });
  assert.deepEqual((await runDependsWake(dir)).woken, ['2']);
  const wokenRow = await rowOf(dir, '2');
  assert.equal(wokenRow.status, 'READY');
  assert.ok(String(wokenRow.wokeAt ?? '').trim(), '唤醒要留时刻，live 据此显示「前置已合，等你派单」');
});

test('#431 复审：不带依赖边的备单照旧落 READY（行为不变）', async () => {
  const dir = newRepo();
  const { prepareIssue } = await import('../lib/concerto-dispatch-bind.js');
  const { runCommand } = await import('../lib/runner.js');
  const made = await prepareIssue({
    dir, runCommand,
    issue: { id: '7', title: '普通单', folders: ['lib'], body: '## 怎么做\n1. 先读 lib/x.js。' },
  });
  assert.equal(made.ok, true, `备单被拒：${JSON.stringify(made)}`);
  const row = await rowOf(dir, '7');
  assert.equal(row.status, 'READY');
  assert.equal(row.waitingOn, undefined);
});

test('#431 复审：带依赖边的 dispatch 不起会话（只备单停 PARKED），回执说清台账状态', async () => {
  const dir = newRepo();
  const { runCommand } = await import('../lib/runner.js');
  const { dispatchSubmitAction } = await import('../lib/tools-concerto-dispatch.js');
  await seed(dir, [{ id: '1', status: 'READY' }]);
  // executorFor 会被备单拿去判活（串行闸），所以这里不给副作用断言，只钉「没有会话被建出来」。
  const res = await dispatchSubmitAction({
    action: 'dispatch',
    dir,
    exec: { agent: { name: 't' } },
    args: {
      id: '8', title: '带依赖边的派单', folders: ['lib'], dependsOn: ['#1'],
      body: '## 怎么做\n1. 先读 lib/x.js。',
    },
    deps: {
      runCommand,
      resolveIssueDir: () => dir,
      makeSemanticRoute: async () => null,
      ensureConcerto: async () => {},
      buildIssuePrompt: () => 'TASK',
      rulesForRole: () => '',
      makeMemoryFor: () => () => '',
      executorFor: () => null,
      trackConcertoChild: () => {},
    },
  });
  assert.equal(res.childId, undefined, '依赖边非空时不许起会话：起了就等于这单跑在没合的前置之上');
  assert.match(res.report, /本次没有起会话/);
  assert.match(res.report, /PARKED/);
  assert.match(res.report, /#1/);
  assert.equal((await rowOf(dir, '8')).status, 'PARKED');
});

// ---------------------------------------------------------------------------
// 复审第三轮（#431）：唤醒即清边 —— 契约测试，钉住那条死锁
// ---------------------------------------------------------------------------

test('#431 契约：前置已合的单被唤醒后，dispatch 不得再把它压回 PARKED（否则每 tick 空转）', async () => {
  const dir = newRepo();
  const { runCommand } = await import('../lib/runner.js');
  const { dispatchSubmitAction } = await import('../lib/tools-concerto-dispatch.js');
  const sha = commit(dir, 'land #1');
  await seed(dir, [
    { id: '1', status: 'DONE', mergeCommit: sha },
    { id: '2', title: '等前置', status: 'PARKED', dependsOn: ['1'], folders: ['lib'],
      body: '## 怎么做\n1. 先读 lib/x.js。' },
  ]);
  assert.deepEqual((await runDependsWake(dir)).woken, ['2']);
  assert.equal((await rowOf(dir, '2')).status, 'READY');

  const res = await dispatchSubmitAction({
    action: 'dispatch',
    dir,
    exec: { agent: { name: 't' } },
    args: { id: '2' },
    deps: {
      runCommand,
      resolveIssueDir: () => dir,
      makeSemanticRoute: async () => null,
      ensureConcerto: async () => {},
      buildIssuePrompt: () => 'TASK',
      rulesForRole: () => '',
      makeMemoryFor: () => () => '',
      // 拿不到执行器 → 派单在「起会话」这一步失败。这正是本用例要的对照：
      // 失败点必须是派单失败，绝不能是「依赖边非空」那条备单分支。
      executorFor: () => null,
      trackConcertoChild: () => {},
    },
  });
  assert.equal(res.ok, false, '没有执行器就不该假装派成了');
  assert.match(res.report, /没有可用执行器/, '走到的是派单失败，不是「依赖边非空 → 只备单」那条分支');
  assert.doesNotMatch(res.report, /本次没有起会话/);
  const after = await rowOf(dir, '2');
  assert.equal(after.status, 'READY', 'dispatch 不许把它改回 PARKED：改回去 = 唤醒标记被清 = 下一 tick 再唤醒');
  assert.equal(after.childId, undefined, '没派成就不许留 childId');
  assert.ok(String(after.wokeAt ?? '').trim(), '唤醒留痕不许被这次失败的派单抹掉');
  // 再跑一轮唤醒：它已经是 READY，不该再被「唤醒」一次（空转的定义）。
  assert.deepEqual((await runDependsWake(dir)).woken, [], '唤醒后不该再空转唤醒同一单');
});

test('#431 契约：远端把前置置 DONE + mergeCommit → 同一轮唤醒 waiter，并清掉依赖边', async () => {
  const dir = newRepo();
  const sha = commit(dir, 'land #1');
  await seed(dir, [{ id: '1', status: 'REVIEW' }, { id: '2', status: 'PARKED', dependsOn: ['1'] }]);
  const out = await applyRemoteActions(dir, [{
    type: 'setStatus', id: '1', status: 'DONE', remoteMerged: true, mergeCommit: sha,
  }]);
  assert.deepEqual(out.applied, ['setStatus'], `远端写回执：${JSON.stringify(out)}`);
  const waiter = await rowOf(dir, '2');
  assert.equal(waiter.status, 'READY', '同一轮就得放开，不是等下一 tick 兜底');
  assert.deepEqual(waiter.dependsOn, [], '唤醒即清边：远端这条路也走同一个写口');
  assert.match(waiter.wokeFor, /^[0-9a-f]{64}$/);
});
