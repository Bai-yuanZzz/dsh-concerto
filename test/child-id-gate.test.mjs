// #191：`childId` 是身份键 —— 台账写它之前必须能在 marks.json 里解析到登记（`lib/concerto-store.js`
// 的 `assertChildIdResolvable`），人给的「会话名字」不许经 set/dispatch/rebind 任何一条路变成身份。
//
// 反证：删掉 `applyIssuePatch` 里那把闸，第 2、3 条必红（`set` 自己的形态预检只挡得住中文名字，
// 挡不住 `cs-191-nomark` 这种长得像 id 却没登记的键 —— 事故里真正的入口）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { markChild, markOf, unmarkChild } from '../lib/session-roles.js';
import { classify } from '../lib/session-classify.js';
import { claimWriter } from '../lib/concerto-writer.js';
import { setAction } from '../lib/tools-concerto-set.js';

const EXEC = { agent: { id: 'lead' } };
const deps = {
  runCommand,
  resolveIssueDir: (d) => d,
  trackConcertoChild: () => {},
  executorFor: () => null,
};
const set = (dir, id, extra = {}) => setAction({ deps, args: { id, ...extra }, exec: EXEC, dir });

async function makeRepo(ids) {
  const dir = await mkdtemp(join(tmpdir(), 'child-id-gate-'));
  // gate: safe cmd 只取本文件写死的子命令，dir 是 mkdtemp 出来的绝对路径且已加引号
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await git('-c user.name=t -c user.email=t@t commit -q --allow-empty -m base');
  for (const id of ids) await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
  return dir;
}

test('set 收下「名字」→ CHILD_ID_UNRESOLVED，台账一字未改', async () => {
  const dir = await makeRepo(['960']);
  const before = await getIssue(dir, '960');
  const out = await set(dir, '960', { childId: '随便一个名字' });
  assert.equal(out?.ok, false, JSON.stringify(out));
  assert.equal(out.code, 'CHILD_ID_UNRESOLVED');
  assert.match(out.report, /名字不是身份/);
  const after = await getIssue(dir, '960');
  assert.equal(after.childId, undefined, '被拒的 set 不许落下 childId');
  assert.equal(after.status, before.status);
  assert.equal(after.updatedAt, before.updatedAt, '被拒的 set 不许动台账');
});

test('绕过 set 直接写台账：没登记的 id 形态键同样被入口闸拦（CHILD_ID_UNRESOLVED）', async () => {
  const dir = await makeRepo(['961']);
  await assert.rejects(
    () => upsertIssue(dir, { id: '961', status: 'RUNNING', childId: 'cs-191-nomark' }),
    (error) => error?.code === 'CHILD_ID_UNRESOLVED' && /先建登记/.test(error.message),
  );
  const row = await getIssue(dir, '961');
  assert.equal(row.childId, undefined);
  assert.equal(row.status, 'READY', '抛错就是没落盘');
});

test('rebind.to 是第二个写点，同样要过闸', async () => {
  const dir = await makeRepo(['962']);
  await assert.rejects(
    () => upsertIssue(dir, { id: '962', rebind: { to: 'cs-191-nomark2', operator: 'x' } }),
    (error) => error?.code === 'CHILD_ID_UNRESOLVED',
  );
  assert.equal((await getIssue(dir, '962')).rebind, undefined);
});

test('有登记 → set 与直接写都照常落盘；同值幂等重写不用重新登记', async () => {
  const dir = await makeRepo(['963']);
  try {
    markChild('cs-191-ok', { role: 'worker', issue: '963', repo: dir });
    const out = await set(dir, '963', { childId: 'cs-191-ok' });
    assert.equal(out?.ok, undefined, JSON.stringify(out));
    assert.equal((await getIssue(dir, '963')).childId, 'cs-191-ok');
    // 登记被抹掉之后，台账里那条**同一个值**的幂等重写仍然放行（结算后的行要能改别的字段）。
    unmarkChild('cs-191-ok', { issue: '963' });
    await upsertIssue(dir, { id: '963', childId: 'cs-191-ok', report: '改报告' });
    const row = await getIssue(dir, '963');
    assert.equal(row.childId, 'cs-191-ok');
    assert.equal(row.report, '改报告');
  } finally {
    unmarkChild('cs-191-ok', { issue: '963' });
  }
});

test('例外钉在来源上：远端重放（origin=remote）写得进，且台账留 childIdUnverified', async () => {
  const dir = await makeRepo(['964']);
  await upsertIssue(dir, { id: '964', status: 'RUNNING', childId: 'cs-other-machine' }, { origin: 'remote' });
  const row = await getIssue(dir, '964');
  assert.equal(row.childId, 'cs-other-machine');
  assert.equal(row.childIdUnverified?.reason, 'remote-replay');
  // 同一个值换成普通写入方照旧被拦（开关是来源，不是字段）。
  await assert.rejects(
    () => upsertIssue(dir, { id: '964', childId: 'cs-other-machine-2' }),
    (error) => error?.code === 'CHILD_ID_UNRESOLVED',
  );
});

test('回滚来源：退回前任（predecessorOnly）放行并留 childIdRestored；非前任的未登记值照样被拦', async () => {
  const dir = await makeRepo(['965']);
  const OLD = 'cs-191-rollback-old';
  const NEW = 'cs-191-rollback-new';
  try {
    // 前任只活在台账里、登记已解析不到（人工清掉 / #191 之前落的）—— 这正是回滚被自己的闸堵死的现场。
    await upsertIssue(dir, { id: '965', status: 'RUNNING', childId: OLD }, { origin: 'remote' });
    markChild(NEW, { role: 'worker', issue: '965', repo: dir });
    await upsertIssue(dir, { id: '965', childId: NEW, status: 'RUNNING', rebind: { from: OLD, to: NEW, operator: 'x' } });
    assert.equal(markOf(OLD), undefined, '前提：前任解析不到登记');

    const saved = await upsertIssue(dir, { id: '965', childId: OLD, status: 'REVIEW', rebind: null }, { origin: 'rollback' });
    assert.equal(saved?.id, '965', JSON.stringify(saved));
    const row = await getIssue(dir, '965');
    assert.equal(row.childId, OLD, '退回的是方才台账里那个值');
    assert.equal(row.status, 'REVIEW', 'status 一起退回（不许冻在 RUNNING）');
    assert.equal(row.rebind ?? null, null, '换绑留痕一起撤掉');
    assert.equal(row.childIdRestored?.reason, 'rollback', '绕闸要留痕，事后可对账');
    assert.equal(row.childIdRestored?.childId, OLD);

    // predecessorOnly：来源对了、值不是前任 —— 退不回去（只钉来源 = 谁都能自称回滚）。
    await assert.rejects(
      () => upsertIssue(dir, { id: '965', childId: 'cs-191-not-predecessor' }, { origin: 'rollback' }),
      (error) => error?.code === 'CHILD_ID_UNRESOLVED',
    );
    assert.equal((await getIssue(dir, '965')).childId, OLD, '被拒的回滚不许动台账');
  } finally {
    unmarkChild(NEW, { issue: '965', repo: dir });
  }
});

test('例外不是字段：patch 里塞 childIdUnverified:true 但不带来源 → 照样被拦', async () => {
  const dir = await makeRepo(['966']);
  await assert.rejects(
    () => upsertIssue(dir, { id: '966', childId: 'cs-191-field-not-switch', childIdUnverified: true }),
    (error) => error?.code === 'CHILD_ID_UNRESOLVED',
  );
  assert.equal((await getIssue(dir, '966')).childId, undefined);
});

// ── 三审返工（#191）：闸不能由写方自己满足 ───────────────────────────────────────────
// 旧洞：`set childId=res182` 先 `markChild` 造登记、再由入口闸问「登记在吗」—— 闸的被满足端和
// 写端在同一次调用里，任何 id 形态的名字都能过。现在未登记一律 `CHILD_ID_UNREGISTERED`，
// 外部会话只能 `adopt=true` 记名，而 typed 不是判活证据。

test('没登记的 id 形态键 → CHILD_ID_UNREGISTERED（不是 UNRESOLVED）：台账不动，也不许自己造登记', async () => {
  const dir = await makeRepo(['967']);
  const before = await getIssue(dir, '967');
  const out = await set(dir, '967', { childId: 'res182' });
  assert.equal(out?.ok, false, JSON.stringify(out));
  assert.equal(out.code, 'CHILD_ID_UNREGISTERED');
  assert.match(out.report, /adopt=true/, '回执要点名出口：dispatch 建登记，或 adopt 记名');
  assert.equal(markOf('res182'), undefined, '被拒的 set 不许顺手 markChild —— 就是这把自证把闸架空了');
  const after = await getIssue(dir, '967');
  assert.equal(after.childId, undefined);
  assert.equal(after.updatedAt, before.updatedAt, '被拒的 set 不许动台账');
});

test('adopt=true：marks 记 provenance:typed，台账留 childIdProvenance，回执只说「已记名（未验证）」', async () => {
  const dir = await makeRepo(['968']);
  try {
    const out = await set(dir, '968', { childId: 'res182-adopted', adopt: true });
    assert.equal(out?.ok, undefined, JSON.stringify(out));
    assert.equal(markOf('res182-adopted')?.provenance, 'typed');
    const row = await getIssue(dir, '968');
    assert.equal(row.childId, 'res182-adopted');
    assert.equal(row.childIdProvenance?.kind, 'typed');
    assert.match(out.report, /已记名（未验证/);
    assert.doesNotMatch(out.report, /已登记/, 'typed 不许说成已登记');
  } finally {
    unmarkChild('res182-adopted', { issue: '968' });
  }
});

test('typed 不是判活证据：classify 只出 UNKNOWN；挂真父会话（E2）也换不出自动换绑', async () => {
  const dir = await makeRepo(['969']);
  const KEY = 'res182-typed';
  try {
    // ③ 执行器说 alive 也一样：typed 不给 LIVE。
    const aliveEx = { kind: 'fake', async liveness() { return 'alive'; } };
    const c = await classify(aliveEx, KEY, { typed: true });
    assert.notEqual(c.verdict, 'alive', 'typed 不得判成 LIVE');
    assert.equal(c.verdict, 'unknown');

    // ④ 名字带一个真父会话 id、执行器照 E2 给出 dead —— 仍然不许走成自动换绑。
    markChild(KEY, { role: 'worker', issue: '969', repo: dir, parentId: 'lead-real-session', provenance: 'typed' });
    await upsertIssue(dir, { id: '969', status: 'RUNNING', childId: KEY });
    const deadEx = { kind: 'fake', async liveness() { return 'dead'; } };
    const claimed = await claimWriter({
      repoDir: dir, issueId: '969', sessionId: 'res182-newcomer', executor: deadEx, root: dir,
    });
    assert.equal(claimed?.ok, false, JSON.stringify(claimed));
    assert.equal(claimed.code, 'CHILD_LIVENESS_UNKNOWN', 'typed 只能走到「判不了」→ 必须人工 rebind=true');
    assert.equal((await getIssue(dir, '969')).childId, KEY, '没换绑就不许动台账写者位');
  } finally {
    unmarkChild(KEY, { issue: '969' });
  }
});

// ── #197：#191 遗留的两条低 ────────────────────────────────────────────────────────

test('#197 登记不是归属：别的单已登记的会话 id 写不进本单（CHILD_ID_FOREIGN，两个写点都验）', async () => {
  const dir = await makeRepo(['971', '972']);
  try {
    markChild('cs-197-foreign', { role: 'worker', issue: '972', repo: dir });
    // 直写台账 = 绕开 set 的 markNameTaken 预检，正是这条闸要堵的那条路。
    await assert.rejects(
      () => upsertIssue(dir, { id: '971', childId: 'cs-197-foreign' }),
      (error) => error?.code === 'CHILD_ID_FOREIGN' && /#972/.test(error.message),
    );
    assert.equal((await getIssue(dir, '971')).childId, undefined, '被拒的跨单写入不许落盘');
    await assert.rejects(
      () => upsertIssue(dir, { id: '971', rebind: { to: 'cs-197-foreign', operator: 'x' } }),
      (error) => error?.code === 'CHILD_ID_FOREIGN',
    );
    assert.equal((await getIssue(dir, '971')).rebind, undefined);
  } finally {
    unmarkChild('cs-197-foreign', { issue: '972' });
  }
});

test('#197 归属为空的历史登记照旧放行（不追溯老台账）', async () => {
  const dir = await makeRepo(['973']);
  // 无名登记没有 issue / label / worktree —— #191 之前的老登记就是这个样子，没有归属可声明，
  // 也就抹不掉（unmarkChild 会拒 MARK_OWNERSHIP_UNKNOWN）。测试 home 是临时目录，进程退出即清。
  markChild('cs-197-anon', { role: 'worker' });
  assert.equal(markOf('cs-197-anon')?.issue, '', '前提：这条登记没有归属');
  await upsertIssue(dir, { id: '973', status: 'RUNNING', childId: 'cs-197-anon' });
  assert.equal((await getIssue(dir, '973')).childId, 'cs-197-anon');
});

test('#197 登记在查完之后被抹掉：set 回结构化拒绝，不裸抛', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'child-id-gate-nongit-'));
  const KEY = 'cs-197-race';
  // 非 git 台账（没有副本可建）才走那条裸异常路径；这里只落一行台账，不用 prepareIssue。
  await upsertIssue(dir, { id: '974', title: 't', status: 'READY' });
  markChild(KEY, { role: 'worker', issue: '974' });
  let fired = false;
  const raceDeps = {
    ...deps,
    // 窄窗模拟：入口闸（:191）已查过登记，落盘前登记被抹（结算 unmarkChild / 人工 unmark）。
    runCommand: async (cmd, opts) => {
      if (!fired && /rev-parse --is-inside-work-tree/.test(String(cmd))) {
        fired = true;
        unmarkChild(KEY, { issue: '974' });
      }
      return runCommand(cmd, opts);
    },
  };
  const out = await setAction({ deps: raceDeps, args: { id: '974', childId: KEY }, exec: EXEC, dir });
  assert.equal(fired, true, '前提：走到了「非 git 台账」分支前那次 git 探测');
  assert.equal(out?.ok, false, JSON.stringify(out));
  assert.equal(out.code, 'CHILD_ID_UNRESOLVED', '回执要带结构化 code，不是裸异常');
  assert.equal((await getIssue(dir, '974')).childId, undefined);
});

test('markChild 重写不丢 provenance：后一次不带 provenance 也得沿用旧值（否则 typed 被悄悄洗成 host）', async () => {
  try {
    markChild('res182-rewrite', { role: 'worker', issue: '970', provenance: 'typed' });
    markChild('res182-rewrite', { role: 'worker', issue: '970' });
    assert.equal(markOf('res182-rewrite')?.provenance, 'typed');
    markChild('res182-plain', { role: 'worker', issue: '970' });
    assert.equal(markOf('res182-plain')?.provenance, 'host', '插件自己起的会话照旧是 host');
  } finally {
    unmarkChild('res182-rewrite', { issue: '970' });
    unmarkChild('res182-plain', { issue: '970' });
  }
});

