// #164：同一个副本只能有一个写者。
// `set childId` 以前恒传 force，bindExisting 的 CHILD_CONFLICT 在这条路径上永远不可达 ——
// 副本被静默交给第二个会话，两个写者同时改同一批文件（#162 事故）。
// 钉住四条：老会话活 → 拒且台账/副本不动；老会话死 → 放行并记 rebind.from；
// rebind=true → 强制放行并记 rebind.forced；判不出死活 → 保守拒。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAction } from '../lib/tools-concerto-set.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue } from '../lib/concerto-store.js';
import { markChild, markOf, unmarkChild } from '../lib/session-roles.js';
import { runCommand } from '../lib/runner.js';

const EXEC = { agent: { id: 'lead' } };

async function makeRepo(id) {
  const dir = await mkdtemp(join(tmpdir(), 'child-rebind-'));
  // gate: safe cmd 只取本文件写死的子命令（init -q / add . / commit -q -m base），dir 是 mkdtemp 出来的绝对路径且已加引号
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await git('add .');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
  return dir;
}

/** deps 的 executorFor：liveness 用测试给的三态（null = 拿不到执行器）。
 *  opts 透传（#169）：判活必须拿**被判会话自己的**父会话，测试要能看见调用方传了什么。 */
function makeDeps(liveness) {
  return {
    runCommand,
    resolveIssueDir: (d) => d,
    trackConcertoChild: () => {},
    executorFor: liveness === null
      ? () => null
      : liveness === 'no-liveness'
        ? () => ({})
        : () => ({ liveness: async () => liveness }),
  };
}

// #191：set 只接受能解析出登记的 childId（外部会话走 adopt=true）。本文件测换绑/三态，
// 不是登记本身 —— 夹具按「宿主（dispatch）已经见过的会话」补一条 host 登记。
// host 才判得出 LIVE：adopt 的 typed 登记会被 classify 压成 UNKNOWN（换绑必须人工 rebind）。
function set(dir, deps, id, extra = {}) {
  const key = String(extra.childId ?? '').trim();
  if (key && !markOf(key)) markChild(key, { role: 'worker', issue: String(id), repo: dir });
  return setAction({ deps, args: { id, ...extra }, exec: EXEC, dir });
}

test('老会话还活着 → CHILD_CONFLICT，childId 与副本都不动', async () => {
  const dir = await makeRepo('960');
  const deps = makeDeps('alive');
  try {
    const first = await set(dir, deps, '960', { childId: 'cs-164-alive-1' });
    assert.equal(first.ok, undefined, JSON.stringify(first));
    const before = await getIssue(dir, '960');

    const conflict = await set(dir, deps, '960', { childId: 'cs-164-alive-2' });
    assert.equal(conflict.ok, false, JSON.stringify(conflict));
    assert.equal(conflict.code, 'CHILD_CONFLICT');
    assert.match(conflict.report, /cs-164-alive-1/);
    // #174：活着的会话走「复用」出口，回执点名它活着（E1 命中），不再只说「只能有一个写者」。
    assert.match(conflict.report, /仍活着（E1 命中）/);

    const after = await getIssue(dir, '960');
    assert.equal(after.childId, 'cs-164-alive-1');
    assert.equal(after.worktree, before.worktree);
    assert.equal(after.rebind, undefined);
    // #191：set 不再自己造登记，被拒时也不许动夹具那条（身份不由 set 改写）。
    assert.equal(markOf('cs-164-alive-2')?.issue, '960', '被拒的 set 不许改写会话登记');
  } finally {
    unmarkChild('cs-164-alive-1', { issue: '960' });
  }
});

test('老会话已死 → 放行，台账记 rebind.from', async () => {
  const dir = await makeRepo('961');
  try {
    const depsAlive = makeDeps('alive');
    await set(dir, depsAlive, '961', { childId: 'cs-164-dead-1' });

    const depsDead = makeDeps('dead');
    const rebind = await set(dir, depsDead, '961', { childId: 'cs-164-dead-2' });
    assert.equal(rebind.ok, undefined, JSON.stringify(rebind));
    assert.match(rebind.report, /换绑自 cs-164-dead-1/);

    const after = await getIssue(dir, '961');
    assert.equal(after.childId, 'cs-164-dead-2');
    assert.equal(after.rebind?.from, 'cs-164-dead-1');
    assert.equal(after.rebind?.to, 'cs-164-dead-2');
    assert.equal(after.rebind?.forced, undefined);
    // #169：换人成功后撤销老会话的登记 —— 标记就是副本白名单，不撤 = 老会话仍能写同一副本。
    assert.equal(markOf('cs-164-dead-1'), undefined, '老会话的登记必须撤掉');
    assert.notEqual(markOf('cs-164-dead-2'), undefined, '新会话必须登记');
    assert.match(rebind.report, /已撤销老会话 cs-164-dead-1 的登记/);
  } finally {
    unmarkChild('cs-164-dead-1', { issue: '961' });
    unmarkChild('cs-164-dead-2', { issue: '961' });
  }
});

test('rebind=true → 强制放行，留痕 rebind.forced，回执点名接管人', async () => {
  const dir = await makeRepo('962');
  const deps = makeDeps('alive');
  try {
    await set(dir, deps, '962', { childId: 'cs-164-force-1' });
    // #174：强制接管必须点名 operator（问责三要素之一），不传就拒。
    const noOperator = await set(dir, deps, '962', { childId: 'cs-164-force-2', rebind: true });
    assert.equal(noOperator.code, 'REBIND_OPERATOR_REQUIRED', JSON.stringify(noOperator));
    assert.equal((await getIssue(dir, '962')).childId, 'cs-164-force-1', '没接管人就不许换绑');

    const forced = await set(dir, deps, '962', { childId: 'cs-164-force-2', rebind: true, operator: 'ops-zhang' });
    assert.equal(forced.ok, undefined, JSON.stringify(forced));
    assert.match(forced.report, /已强制接管（ops-zhang 换下原会话 cs-164-force-1/);
    // 强换同样要撤老登记：白名单只剩一个写者。
    assert.equal(markOf('cs-164-force-1'), undefined);
    assert.notEqual(markOf('cs-164-force-2'), undefined);

    const after = await getIssue(dir, '962');
    assert.equal(after.childId, 'cs-164-force-2');
    assert.equal(after.rebind?.from, 'cs-164-force-1');
    assert.equal(after.rebind?.forced, true);
    assert.equal(after.rebind?.operator, 'ops-zhang', '接管人要进台账');
  } finally {
    unmarkChild('cs-164-force-1', { issue: '962' });
    unmarkChild('cs-164-force-2', { issue: '962' });
  }
});

test('判不出老会话死活（拿不到执行器）→ 保守拒 CHILD_LIVENESS_UNKNOWN', async () => {
  const dir = await makeRepo('963');
  try {
    await set(dir, makeDeps('alive'), '963', { childId: 'cs-164-unk-1' });
    const unknown = await set(dir, makeDeps(null), '963', { childId: 'cs-164-unk-2' });
    assert.equal(unknown.ok, false, JSON.stringify(unknown));
    assert.equal(unknown.code, 'CHILD_LIVENESS_UNKNOWN');
    // #174：拒绝理由必须点出缺哪条证据，只说「判不了」等于让运维无从下手。
    assert.match(unknown.report, /判不出死活/);
    assert.match(unknown.report, /缺 E1/);
    assert.match(unknown.report, /缺 E2/);
    assert.equal((await getIssue(dir, '963')).childId, 'cs-164-unk-1');
  } finally {
    unmarkChild('cs-164-unk-1', { issue: '963' });
  }
});

test('判不出死活的两条路都拒：执行器没实现 liveness / 目录里找不到', async () => {
  const dir = await makeRepo('964');
  try {
    await set(dir, makeDeps('alive'), '964', { childId: 'cs-169-unk-1' });
    for (const mode of ['no-liveness', 'unknown']) {
      const unknown = await set(dir, makeDeps(mode), '964', { childId: `cs-169-unk-${mode}` });
      assert.equal(unknown.ok, false, `${mode}: ${JSON.stringify(unknown)}`);
      assert.equal(unknown.code, 'CHILD_LIVENESS_UNKNOWN', mode);
      assert.match(unknown.report, /缺失不能当死亡证据/, mode);
      assert.equal(markOf(`cs-169-unk-${mode}`)?.issue, '964', `${mode}: 判不了只拒台账，不碰登记`);
    }
    assert.equal((await getIssue(dir, '964')).childId, 'cs-169-unk-1');
  } finally {
    unmarkChild('cs-169-unk-1', { issue: '964' });
  }
});

// #169：childId 被拒时同批其它字段不许连坐丢弃 —— 以前整个 set 在拒绝处 return，
// status/report/tags/write_scope 一并静默蒸发，回执却只提 childId。
test('childId 被拒，同批 report/tags 照常落盘并点名', async () => {
  const dir = await makeRepo('965');
  const deps = makeDeps('alive');
  try {
    await set(dir, deps, '965', { childId: 'cs-169-batch-1' });
    const refused = await set(dir, deps, '965', {
      childId: 'cs-169-batch-2',
      report: '#965 同批报告',
      tags: ['batch', 'child-conflict'],
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.code, 'CHILD_CONFLICT');
    assert.match(refused.report, /同批其它字段（.*report.*tags.*）已照常写入台账/);

    const after = await getIssue(dir, '965');
    assert.equal(after.report, '#965 同批报告');
    assert.deepEqual(after.tags, ['batch', 'child-conflict']);
    assert.equal(after.childId, 'cs-169-batch-1', '被拒的是 childId，不是同批字段');
    assert.equal(after.rebind, undefined, '没换绑就没有 rebind 留痕');
    assert.equal(markOf('cs-169-batch-2')?.issue, '965', '被拒只拒 childId，不碰登记');
  } finally {
    unmarkChild('cs-169-batch-1', { issue: '965' });
  }
});

// 审校 发现 1：更早的预检出口（markNameTaken）在上一版里照样整批 `return`，
// 同批字段静默蒸发、被拒的 childId 也没被点名。落盘提到判定之前才治得住这条。
test('markNameTaken 预检拒：同批字段照常落盘，被拒的 childId 不写', async () => {
  const dir = await makeRepo('966');
  const deps = makeDeps('alive');
  const foreign = 'cs-169-taken-1';
  markChild(foreign, { role: 'worker', parentId: 'other-lead', label: 'issue:1', issue: '1', repo: dir });
  try {
    const taken = await set(dir, deps, '966', {
      childId: foreign,
      report: '#966 预检拒时的报告',
      tags: ['precheck'],
    });
    assert.equal(taken.ok, false, JSON.stringify(taken));
    assert.equal(taken.code, 'MARK_NAME_TAKEN', JSON.stringify(taken));
    assert.match(taken.report, /同批其它字段（.*report.*tags.*）已照常写入台账/);

    const after = await getIssue(dir, '966');
    assert.equal(after.childId, undefined, '被拒的 childId 不许写进台账');
    assert.equal(after.report, '#966 预检拒时的报告');
    assert.deepEqual(after.tags, ['precheck']);
    assert.equal(markOf(foreign)?.issue, '1', '别人的登记不许被改');
  } finally {
    unmarkChild(foreign, { issue: '1' });
  }
});

test('role 被拒时同批字段照常落盘并点名', async () => {
  const dir = await makeRepo('967');
  const deps = makeDeps('alive');
  const refused = await set(dir, deps, '967', { role: 'reviewer', report: '#967 报告', tags: ['role-refuse'] });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.match(refused.report, /role=reviewer/);
  assert.match(refused.report, /同批其它字段（.*report.*tags.*）已照常写入台账/);
  const after = await getIssue(dir, '967');
  assert.equal(after.report, '#967 报告');
  assert.deepEqual(after.tags, ['role-refuse']);
});

// 审校 发现 3：老登记早已被结算抹掉时，回执一边说「已撤销」一边说「没有可撤销的登记」。
test('老登记已不在时，回执只说「没有可撤销的登记」，不宣称已撤销', async () => {
  const dir = await makeRepo('968');
  const deps = makeDeps('alive');
  try {
    await set(dir, deps, '968', { childId: 'cs-169-gone-1' });
    unmarkChild('cs-169-gone-1', { issue: '968' });
    const forced = await set(dir, deps, '968', { childId: 'cs-169-gone-2', rebind: true, operator: 'ops-li' });
    assert.equal(forced.ok, undefined, JSON.stringify(forced));
    assert.match(forced.report, /老会话 cs-169-gone-1 没有可撤销的登记/);
    assert.doesNotMatch(forced.report, /已撤销/);
  } finally {
    unmarkChild('cs-169-gone-1', { issue: '968' });
    unmarkChild('cs-169-gone-2', { issue: '968' });
  }
});
