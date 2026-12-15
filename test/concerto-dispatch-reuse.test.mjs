/**
 * #174（整改）：判活输入不能取自「结算时会被抹掉」的登记，新会话一律登记。
 *
 * 二审 FAIL 的两条回归各一条反证，外加两条：
 *   ⑧ 标记被 unmarkSettled 抹掉之后仍能判活复用 —— 归属取**派单方**自己的 id；
 *   ⑨ 无标记 + 判死 → 换绑，并给老 childId 落结算墓碑（不留幽灵）；
 *   ⑩ 未知 mode 也算新会话（白名单反写：只有 reuse 不登记）；
 *   ⑪ 执行器不支持 send ⇒ 归投递前（重试安全），不按「已投递」处置。
 *
 * #185 补的两条（判活归属在 dispatch 层的端到端覆盖）：
 *   ⑫ `parent` 为空 → 阶段① `NO_PARENT` 拒，一次判活都不问（不拿别的会话凑归属）；
 *      同形态只补上 parent → 复用，判活收到的是派单方自己的 id（对照）。
 *   ⑬ 标记已被结算抹掉 + 判不出（无 E1/E2）→ `CHILD_LIVENESS_UNKNOWN` 三拒。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { runCommand } from '../lib/runner.js';
import { dispatchIssue, prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { appendSettledTombstone, clearMarks, isTombstoned, markChild, markOf, unmarkChild } from '../lib/session-roles.js';
import { DSH_SESSION_FILE } from '../lib/session-classify.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { buildMergeTool } from '../lib/tools-merge.js';
import { needsChildRegistration } from '../lib/concerto-dispatch-decide.js';
import { dispatchSubmitAction } from '../lib/tools-concerto-dispatch.js';
import { createRuntime } from '../lib/runtime.js';

const EXEC = { agent: { id: 'root-1' } };

async function makeRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-174-${label}-`));
  // gate: safe dir 由上一行 mkdtempSync 现建、双引号包裹，其余是本文件写死的字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  // gate: safe dir 是 mkdtemp 现建的临时仓库绝对路径、双引号包裹，参数是写死的 git 子命令
  await runCommand(`git -C "${dir}" add -A`, { timeoutMs: 60000 });
  // gate: safe 同上：dir 是 mkdtemp 下的临时仓库路径，其余全是常量
  await runCommand(`git -C "${dir}" -c user.name=t -c user.email=t@t commit -q -m base`, { timeoutMs: 60000 });
  return dir;
}

/** 台账 + 身份标记都摆成「这单已经派过一个实现者」的样子。mark:false = 只留台账（模拟结算已抹标记）。 */
async function seed(dir, id, childId, { status = 'RUNNING', mark = true } = {}) {
  const prepared = await prepareIssue({ dir, issue: { id, title: 't', folders: ['lib'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  // #191：台账 childId 只收解析得出登记的值 —— 真实派单也是「先登记、再落账」。
  // mark:false 的现场（结算已抹标记、台账留着 id）靠落账之后再撤登记来造，不是靠先写空台账。
  markChild(childId, { role: 'worker', parentId: 'p-1', label: `issue:${id}`, issue: id, repo: dir });
  await upsertIssue(dir, { id, title: 't', folders: ['lib'], status, childId, role: 'worker', worktree: prepared.worktree });
  if (!mark) unmarkChild(childId, { issue: id });
  return prepared.worktree;
}

/** 执行器桩：liveness 决定三态（可给函数，用于「先活后判不出」这类回查场景）。kind 决定判活窄化走哪条路（#224）。 */
function fakeExec(liveness, { onSend, kind = 'fake' } = {}) {
  const calls = { send: 0, start: 0, sent: [], parentIds: [] };
  const ex = {
    kind, adapter: kind, caps: { sandbox: true },
    list: async () => [],
    isLive: () => false,
    liveness: async (key, opts = {}) => {
      calls.parentIds.push(String(opts?.parentId ?? '').trim());
      return (typeof liveness === 'function' ? liveness(key, opts) : liveness);
    },
    start: async (spec) => { calls.start += 1; return { childId: spec.childId }; },
    send: async (msg) => { calls.send += 1; calls.sent.push(String(msg?.text ?? '')); if (onSend) return onSend(msg); },
  };
  return { ex, calls };
}

/**
 * 「归属探不到就判不出」的判活桩 —— 照抄 lib/executor.js:161-176 的形状
 * （`if (!parentText) return 'unknown'`）。用它才能让「标记被抹掉」在测试里真的红：
 * 归属来源只要退回「读标记」，判活就恒 unknown，打回主线恒被拒。
 */
function ownerAware(verdictWhenOwned) {
  return (key, opts = {}) => (String(opts?.parentId ?? '').trim() ? verdictWhenOwned : 'unknown');
}

function dispatch(dir, id, ex, prompt = '接着干') {
  return dispatchIssue({
    dir, issue: { id, title: 't', folders: ['lib'] }, prompt,
    parent: { id: 'p-1' }, executor: ex, runCommand, trackConcertoChild: () => {},
  });
}

test('#174 判死 → 不投消息给老会话，改开新会话并换绑（operator=auto:dead）', async () => {
  const dir = await makeRepo('dead');
  try {
    const old = 'cs-174-dead-1';
    await seed(dir, '17410', old);
    const { ex, calls } = fakeExec('dead');

    const r = await dispatch(dir, '17410', ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.mode, 'rebind', JSON.stringify(r));
    assert.notEqual(r.childId, old, '判死必须换新会话，不许复用');
    assert.equal(calls.send, 0, '判死的会话一个字都不许投');

    const row = await getIssue(dir, '17410');
    assert.equal(row.childId, r.childId);
    assert.equal(row.rebind?.from, old);
    assert.equal(row.rebind?.operator, 'auto:dead', '自动路径的接管人固定写 auto:dead');
    // #186：换绑 = 写权交接，老会话手里的登记必须一起撤销（否则老会话被唤醒仍能写同一副本）。
    // 合并 main 后，落点收进 claimWriter.finalize，回执经 claimNotes.unmarkNote 带出。
    assert.equal(markOf(old), undefined, '换绑后老会话的登记必须撤掉');
    assert.match(r.unmarkNote ?? '', /已撤销老会话/, '回执要点名撤销结果');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 判活 → 复用同一会话投递，台账不动', async () => {
  const dir = await makeRepo('live');
  try {
    const old = 'cs-174-live-1';
    await seed(dir, '17411', old);
    const { ex, calls } = fakeExec('alive');

    const r = await dispatch(dir, '17411', ex, '追加一条约束');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.mode, 'reuse');
    assert.equal(r.childId, old, '活着就复用同一条会话');
    assert.equal(calls.start, 0, '复用时不许另开枝杈');
    assert.equal(calls.send, 1);
    assert.match(calls.sent[0], /追加一条约束/, '任务正文真的投出去了');

    const row = await getIssue(dir, '17411');
    assert.equal(row.childId, old);
    assert.equal(row.rebind, undefined, '没换绑就没有 rebind 留痕');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 判不出死活 → 拒，理由点出缺 E1/缺 E2，一个字都没投', async () => {
  const dir = await makeRepo('unknown');
  try {
    const old = 'cs-174-unk-1';
    await seed(dir, '17412', old);
    const { ex, calls } = fakeExec('unknown');

    const r = await dispatch(dir, '17412', ex);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'CHILD_LIVENESS_UNKNOWN');
    assert.match(r.reason, /缺 E1/);
    assert.match(r.reason, /缺 E2/);
    // #186：出口必须点名真能跑的那条命令 —— dispatch 没有 rebind 参数，人工出口是 set。
    assert.match(r.reason, /code_op set id=17412 childId=<新会话> rebind=true operator=<谁>/, r.reason);
    assert.equal(calls.send, 0, '判不出不许投');
    assert.equal(calls.start, 0, '判不出也不许换绑');
    assert.equal((await getIssue(dir, '17412')).childId, old, '副本写权仍归老会话');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 墓碑命中 → 即使判活也拒（被接管过的会话永不复活）', async () => {
  const dir = await makeRepo('tomb');
  try {
    const old = 'cs-174-tomb-1';
    await seed(dir, '17413', old);
    appendSettledTombstone(old, { issue: '17413', forced: false });
    const { ex, calls } = fakeExec('alive');

    const r = await dispatch(dir, '17413', ex);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'CHILD_TOMBSTONED');
    assert.equal(calls.send, 0, '墓碑命中的会话不许再投消息');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 投递后失败且回查判不出 → REUSE_AFTER_DELIVERY，只投一次（禁自动重试）', async () => {
  const dir = await makeRepo('after');
  try {
    const old = 'cs-174-after-1';
    await seed(dir, '17414', old);
    // 第一次问（复用判定）说活，第二次问（投递后回查）说判不出。
    let asked = 0;
    const { ex, calls } = fakeExec(() => (++asked === 1 ? 'alive' : 'unknown'), {
      onSend: () => { throw new Error('pipe boom'); },
    });

    const r = await dispatch(dir, '17414', ex);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'REUSE_AFTER_DELIVERY');
    assert.match(r.reason, /不许自动重试/);
    assert.equal(calls.send, 1, '已投递的单不许再投一遍');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 投递抛错但回查 LIVE → 假失败但单据有效，台账不改', async () => {
  const dir = await makeRepo('fakefail');
  try {
    const old = 'cs-174-fakefail-1';
    await seed(dir, '17415', old, { status: 'REVIEW' });
    const { ex, calls } = fakeExec('alive', { onSend: () => { throw new Error('timeout'); } });

    const r = await dispatch(dir, '17415', ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.fakeFailure, true);
    assert.match(r.note, /假失败但单据有效/);
    assert.equal(calls.send, 1);

    const row = await getIssue(dir, '17415');
    assert.equal(row.status, 'REVIEW', '假失败不许动状态');
    assert.equal(row.childId, old);
    assert.equal(row.rebind, undefined);
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 强制接管 → operator 入台账，待合并区标记「已换绑」', async () => {
  const dir = await makeRepo('force');
  try {
    const old = 'cs-174-force-1';
    const next = 'cs-174-force-2';
    await seed(dir, '17416', old, { status: 'REVIEW' });
    const deps = {
      runCommand,
      resolveIssueDir: (d) => d,
      trackConcertoChild: () => {},
      executorFor: () => ({ liveness: async () => 'alive' }),
    };
    const set = (extra) => setAction({ deps, args: { id: '17416', ...extra }, exec: EXEC, dir });

    // 未传 operator 就被拒（问责三要素缺一不可）——细节由 child-rebind 钉住，这里只验一个口子。
    // #191：新写者先有登记（插件起会话会登记；set 不再代造），否则先被入口闸拒成 UNREGISTERED。
    if (!markOf(next)) markChild(next, { role: 'worker', label: 'issue:17416', issue: '17416', repo: dir });
    const refused = await set({ childId: next, rebind: true });
    assert.equal(refused.code, 'REBIND_OPERATOR_REQUIRED', JSON.stringify(refused));

    const forced = await set({ childId: next, rebind: true, operator: 'ops-zhang' });
    assert.equal(forced.ok, undefined, JSON.stringify(forced));
    const row = await getIssue(dir, '17416');
    assert.equal(row.rebind?.operator, 'ops-zhang');

    const tool = buildMergeTool({ workDir: () => dir, runCommand });
    const list = await tool.execute({ action: 'pending' }, EXEC);
    assert.ok(list.report.includes(`已换绑（原会话 ${old}，ops-zhang）`), list.report);
  } finally {
    unmarkChild('cs-174-force-1', { issue: '17416' });
    unmarkChild('cs-174-force-2', { issue: '17416' });
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 整改：标记已被结算抹掉 → 仍判活复用（归属取派单方 id，不取标记）', async () => {
  const dir = await makeRepo('nomark');
  try {
    const old = 'cs-174-nomark-1';
    // 真实形态：实现者结算时 unmarkSettled 已经把标记抹掉（lib/index-child-end.js）。
    await seed(dir, '17417', old, { status: 'REVIEW', mark: false });
    assert.equal(markOf(old), undefined, '前提：这条会话已经没有身份标记');
    const { ex, calls } = fakeExec(ownerAware('alive'));

    const r = await dispatch(dir, '17417', ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.mode, 'reuse', '没有标记也必须判得出 LIVE，否则「结算后打回」主线恒被拒');
    assert.equal(r.childId, old);
    assert.equal(calls.start, 0, '不许另开新会话');
    assert.equal(calls.send, 1);
    assert.equal(calls.parentIds.length, 1, '只该问一次判活（复用判定）');
    assert.equal(calls.parentIds[0], 'p-1', '归属必须来自派单方自己的会话 id');
    assert.equal((await getIssue(dir, '17417')).rebind, undefined);
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 整改：无标记 + 判死 → 换绑，并给老 childId 落结算墓碑（不留幽灵）', async () => {
  const dir = await makeRepo('nomarkdead');
  try {
    const old = 'cs-174-nomarkdead-1';
    await seed(dir, '17418', old, { status: 'REVIEW', mark: false });
    assert.equal(markOf(old), undefined);
    const { ex, calls } = fakeExec(ownerAware('dead'));

    const r = await dispatch(dir, '17418', ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.mode, 'rebind', '有死证就该换绑，不该因为标记没了判不出');
    assert.notEqual(r.childId, old);
    assert.equal(calls.start, 1);
    assert.equal(calls.send, 0, '判死的会话一个字都不投');

    assert.equal(isTombstoned(old), true, '老 childId 必须落墓碑：标记已抹 + 无墓碑 = 永远判不出的幽灵');
    const row = await getIssue(dir, '17418');
    assert.equal(row.childId, r.childId);
    assert.equal(row.rebind?.from, old);
    assert.equal(row.rebind?.operator, 'auto:dead');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#186 cancel 解除写权：清 childId + 落结算墓碑，再派单不撞 CHILD_LIVENESS_UNKNOWN', async () => {
  const dir = await makeRepo('cancelrelease');
  try {
    const old = 'cs-186-cancel-1';
    await seed(dir, '17421', old);
    const runtime = createRuntime({ ctx: { get: () => null }, config: {} });

    const cancelled = await runtime.cancelIssue(dir, '17421', null, { runCommand });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.match(cancelled.text, /已解除写权/);
    assert.equal((await getIssue(dir, '17421')).childId, '', 'childId 清空（字段保留）');
    assert.equal(isTombstoned(old), true, '被中止的会话必须落结算墓碑');

    // 反证在 runtime.js 的 upsertIssue：不清 childId 时这里会拿老会话再判一次死活，
    // 执行器说 unknown ⇒ CHILD_LIVENESS_UNKNOWN，单子从此派不动。
    // 合并 main 后：#256 让 cancel 落 DONE+closedReason=abandoned（终态），#257 给了显式重开出口 ——
    // 所以「再派单」前面要一步重开。本用例钉的仍是 #186 的那条：重开后手里没有老 childId，
    // 判活无从问起，不会再撞 CHILD_LIVENESS_UNKNOWN。
    const reopened = await setAction({
      deps: { runCommand, resolveIssueDir: (d) => d, trackConcertoChild: () => {}, executorFor: () => ({ liveness: async () => 'unknown' }) },
      args: { id: '17421', status: 'READY' },
      exec: EXEC, dir,
    });
    assert.equal(reopened.ok, undefined, JSON.stringify(reopened));
    assert.equal((await getIssue(dir, '17421')).status, 'READY');
    const { ex, calls } = fakeExec('unknown');
    const r = await dispatch(dir, '17421', ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.notEqual(r.code, 'CHILD_LIVENESS_UNKNOWN');
    assert.notEqual(r.childId, old, '被中止的会话不许复用');
    assert.equal(calls.start, 1, '应当开新会话');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 整改：执行器不支持 send（NO_SEND_MESSAGE）→ 归投递前，重试安全', async () => {
  const dir = await makeRepo('nosend');
  try {
    const old = 'cs-174-nosend-1';
    await seed(dir, '17419', old, { status: 'REVIEW' });
    const { ex, calls } = fakeExec('alive', {
      onSend: () => { const e = new Error('adapter has no sendMessage'); e.code = 'NO_SEND_MESSAGE'; throw e; },
    });

    const r = await dispatch(dir, '17419', ex);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'NO_SEND_MESSAGE');
    assert.match(r.reason, /一个字都没发出去/);
    assert.doesNotMatch(r.reason, /已投递|不许自动重试|settleIssue/, '一个字都没投出去，不许按「已投递」处置');
    assert.equal(calls.parentIds.length, 1, '投递前失败不做「投递后回查」');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#174 整改：新会话一律登记（白名单反写：未知 mode 也算，只有 reuse 不登记）', () => {
  assert.equal(needsChildRegistration('create'), true);
  assert.equal(needsChildRegistration('rebind'), true);
  assert.equal(needsChildRegistration('rebind-x'), true, '下一次新增 mode 不许再漏登记');
  assert.equal(needsChildRegistration(''), true);
  assert.equal(needsChildRegistration('reuse'), false);
  assert.equal(needsChildRegistration(' REUSE '), false);
});

test('#174 整改：走工具派单，判死换绑建出的会话必须有身份登记（parentId/role/副本）', async () => {
  const dir = await makeRepo('toolrebind');
  try {
    const old = 'cs-174-toolrebind-1';
    await seed(dir, '17420', old, { status: 'REVIEW', mark: false });
    await upsertIssue(dir, { id: '17420', body: '## 怎么做\n1. 改 lib/x.js。\n2. 只改这一个文件。' });
    const { ex } = fakeExec(ownerAware('dead'));

    const r = await dispatchSubmitAction({
      deps: {
        runCommand,
        resolveIssueDir: () => dir,
        makeSemanticRoute: async () => null,
        ensureConcerto: async () => {},
        buildIssuePrompt: () => '干活',
        rulesForRole: () => '',
        makeMemoryFor: () => async () => '',
        executorFor: () => ex,
        trackConcertoChild: () => {},
      },
      args: { id: '17420' },
      exec: EXEC,
      dir,
      action: 'dispatch',
    });
    assert.equal(r.ok, undefined, `派单应成功：${JSON.stringify(r)}`);

    const row = await getIssue(dir, '17420');
    assert.notEqual(row.childId, old);
    const mark = markOf(row.childId);
    assert.ok(mark, `换绑建出的会话必须有身份登记（没有标记 = 下轮判活恒 UNKNOWN）：${JSON.stringify(row.childId)}`);
    assert.equal(mark.role, 'worker');
    assert.equal(mark.parentId, 'root-1');
    assert.ok(mark.worktree, '副本归属也要落（写闸要靠它认人）');
    assert.equal(isTombstoned(old), true, '老 childId 的墓碑要落（走工具路径同样成立）');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

// #185：`dispatcherId` 为空时 probeParent 会回落到 markOf(own)?.parentId，而标记正是结算会抹掉的东西。
// 钉住入口：`parent` 为空根本走不到回落 —— 阶段①就 NO_PARENT 拒，判活一次都不问（不许拿别的会话凑）。
// 对照：同形态只补上 parent → 复用，判活收到的就是派单方自己的 id。
test('#185 parent 为空 → NO_PARENT 拒，不判活、不建会话、不动台账与写权', async () => {
  const dir = await makeRepo('noparent');
  try {
    const old = 'cs-185-noparent-1';
    // 引用场景：实现者结算时 unmarkSettled 已经把标记抹掉。
    await seed(dir, '18501', old, { mark: false });
    assert.equal(markOf(old), undefined, '前提：这条会话已经没有身份标记');
    // 判活桩一律说「活」：只要有人问，就会在 calls.parentIds 里留下痕迹。
    const { ex, calls } = fakeExec('alive');
    const run = (parent) => dispatchIssue({
      dir, issue: { id: '18501', title: 't', folders: ['lib'] }, prompt: '接着干',
      parent, executor: ex, runCommand, trackConcertoChild: () => {},
    });

    for (const parent of [null, undefined, {}]) {
      const r = await run(parent);
      assert.equal(r.ok, false, `${JSON.stringify(parent)}: ${JSON.stringify(r)}`);
      assert.equal(r.code, 'NO_PARENT', JSON.stringify(r));
      assert.equal(calls.parentIds.length, 0, 'parent 为空时一次判活都不许问（更不许拿别的会话凑 parentId）');
      assert.equal(calls.start, 0, '不许起新会话');
      assert.equal(calls.send, 0, '一个字都不许投');
    }
    const row = await getIssue(dir, '18501');
    assert.equal(row.childId, old, '副本写权仍归老会话');
    assert.equal(row.rebind, undefined, '没换绑就没有 rebind 留痕');
    assert.equal(markOf(old), undefined, '被结算抹掉的标记不会被这次拒绝重新写上');

    // 对照：同形态只补上 parent → 复用（现有行为，防回归）。
    const ok = await run({ id: 'p-dispatch-185' });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.mode, 'reuse');
    assert.equal(ok.childId, old);
    assert.equal(calls.start, 0, '复用时不许另开枝杈');
    assert.equal(calls.send, 1);
    assert.deepEqual(calls.parentIds, ['p-dispatch-185'], '判活只用派单方自己的 id，不读被抹掉的标记');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

// #185：登记还在时「回落为空/判不出 ⇒ 缺 E2」必须落到 UNKNOWN 三拒 —— 不是静静换条枝杈。
// #244：登记**不在**的同形态不再死锁，改由 decideReuse 的 orphan 判据换绑（见 child-liveness-exit.test.mjs
// 里的 dispatchIssue 端到端用例）；这里只保留「有登记、真的判不出」该拒的那条红线。
test('#185 有登记 + 判不出（无 E1/E2）→ CHILD_LIVENESS_UNKNOWN 三拒', async () => {
  const dir = await makeRepo('nomarkunk');
  try {
    const old = 'cs-185-nomarkunk-1';
    await seed(dir, '18502', old);
    const { ex, calls } = fakeExec('unknown');

    const r = await dispatchIssue({
      dir, issue: { id: '18502', title: 't', folders: ['lib'] }, prompt: '接着干',
      parent: { id: 'p-185' }, executor: ex, runCommand, trackConcertoChild: () => {},
    });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'CHILD_LIVENESS_UNKNOWN', JSON.stringify(r));
    assert.match(r.reason, /缺 E1/);
    assert.match(r.reason, /缺 E2/);
    assert.equal(calls.start, 0, '判不出不许换绑');
    assert.equal(calls.send, 0, '判不出不许投');
    const row = await getIssue(dir, '18502');
    assert.equal(row.childId, old, '副本写权仍归老会话');
    assert.equal(row.rebind, undefined);
    assert.ok(markOf(old), '有登记、真判不出的拒绝不许顺手抹掉登记');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── #224：会话日志真字段区分「结算式结束」与「中断式结束」 ───────────────────────────────
// 现场（#187）：宿主重启杀掉的会话在父目录里留下的结束记录，与「子会话自己 end_turn 结算完了」
// 形状一模一样 ⇒ 被当尸体换绑、落墓碑，一个本来能唤醒续跑的会话就此作废。

/** 按宿主的格式造一份会话日志：多帧 zstd，帧按 JSONL 行边界追加（这里一帧装完，读侧照样逐行解）。 */
function writeSessionLog(home, sid, events) {
  const at = join(home, 'sessions', 'ws-1', sid);
  mkdirSync(at, { recursive: true });
  const body = events.map((item) => JSON.stringify(item)).join('\n') + '\n';
  writeFileSync(join(at, DSH_SESSION_FILE), zstdCompressSync(Buffer.from(body)));
}

/**
 * 宿主崩溃现场：一帧完整的前缀 + 一帧只写了一半的尾帧 —— 整份解压必失败，
 * 读侧必须退到「逐帧解、丢掉坏尾」，否则该续跑的会话会降成 UNKNOWN 连派单都过不去。
 */
function writeCrashedSessionLog(home, sid, events) {
  const at = join(home, 'sessions', 'ws-1', sid);
  mkdirSync(at, { recursive: true });
  const head = zstdCompressSync(Buffer.from(events.map((item) => JSON.stringify(item)).join('\n') + '\n'));
  const tail = zstdCompressSync(Buffer.from('{"seq":3,"type":"tool/call"}\n'));
  writeFileSync(join(at, DSH_SESSION_FILE), Buffer.concat([head, tail.subarray(0, tail.length - 5)]));
}

/** 把 DSH 会话日志根指到临时目录（classify 缺省读 `DSH_HOME/sessions`）。 */
async function withDshHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'cs-224-home-'));
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    return await fn(home);
  } finally {
    if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
}

test('#224 最后一轮没收尾（宿主重启打断）→ RESUMABLE：续跑原会话，不换绑、不落墓碑', async () => {
  const dir = await makeRepo('resumable');
  try {
    const old = 'cs-224-resume-1';
    await seed(dir, '22401', old);
    await withDshHome(async (home) => {
      // 只有 turn/start、没有 turn/end = 这一轮被中断（宿主关闭 / 429 / 停摆）
      writeSessionLog(home, old, [{ seq: 1, type: 'turn/start' }, { seq: 2, type: 'tool/call' }]);
      const { ex, calls } = fakeExec('dead', { kind: 'dsh' });

      const r = await dispatch(dir, '22401', ex, '接着干');
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.mode, 'reuse', '可续跑的会话必须续跑，不许新建白扔一个写者');
      assert.equal(r.childId, old);
      assert.equal(calls.send, 1, '任务真的投给原会话');
      assert.equal(calls.start, 0, '续跑不许另开枝杈');
      assert.equal(r.resume?.state, 'RESUMABLE', '回执自报「续跑」而不是「复用活会话」');

      const row = await getIssue(dir, '22401');
      assert.equal(row.childId, old, '写权仍在原会话');
      assert.equal(row.rebind, undefined, '没换绑就没有 rebind 留痕');
      assert.equal(isTombstoned(old), false, '可续跑的会话不许落墓碑 —— 落了就永远复活不了');
      assert.notEqual(markOf(old), undefined, '登记也不许被撤销（撤销=写权悬空）');
    });
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#224 尾帧被写坏（崩溃现场）→ 仍按已完整帧判 RESUMABLE，不降 UNKNOWN', async () => {
  const dir = await makeRepo('crashed-tail');
  try {
    const old = 'cs-224-crash-1';
    await seed(dir, '22411', old);
    await withDshHome(async (home) => {
      writeCrashedSessionLog(home, old, [{ seq: 1, type: 'turn/start' }, { seq: 2, type: 'tool/call' }]);
      const { ex } = fakeExec('dead', { kind: 'dsh' });

      const r = await dispatch(dir, '22411', ex, '接着干');
      assert.equal(r.ok, true, `坏尾不许把可续跑的会话判成读不出：${JSON.stringify(r)}`);
      assert.equal(r.resume?.state, 'RESUMABLE');
      assert.equal(isTombstoned(old), false, '崩溃现场的会话同样不许落墓碑');
    });
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#224 最后一轮正常收尾（结算式）→ DEAD：换绑 + 落墓碑（既有自愈能力不许退化）', async () => {
  const dir = await makeRepo('settled');
  try {
    const old = 'cs-224-settled-1';
    await seed(dir, '22402', old);
    await withDshHome(async (home) => {
      writeSessionLog(home, old, [
        { seq: 1, type: 'turn/start' },
        { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
      ]);
      const { ex, calls } = fakeExec('dead', { kind: 'dsh' });

      const r = await dispatch(dir, '22402', ex);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.mode, 'rebind', '结算式结束才是 DEAD，才换绑');
      assert.notEqual(r.childId, old);
      assert.equal(calls.send, 0, '判死的会话一个字都不许投');
      assert.equal(r.resume, undefined, '换绑不是续跑');

      const row = await getIssue(dir, '22402');
      assert.equal(row.childId, r.childId);
      assert.equal(row.rebind?.from, old);
      assert.equal(row.rebind?.operator, 'auto:dead');
      assert.equal(isTombstoned(old), true, '真换绑才落墓碑');
    });
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#224 会话日志读不出（残缺/找不到）→ UNKNOWN：拒派，写权不动', async () => {
  const dir = await makeRepo('nolog');
  try {
    const old = 'cs-224-nolog-1';
    await seed(dir, '22403', old);
    await withDshHome(async () => {
      // 一个字节都不写：判不出是结算式还是中断式 —— 缺失不得当死亡证据
      const { ex, calls } = fakeExec('dead', { kind: 'dsh' });

      const r = await dispatch(dir, '22403', ex);
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.equal(r.code, 'CHILD_LIVENESS_UNKNOWN', JSON.stringify(r));
      assert.match(r.reason, /缺 E2/, '缺的是结束记录本身，理由要说清');
      assert.equal(calls.start, 0, '判不出不许换绑');
      assert.equal(calls.send, 0, '判不出不许投');
      assert.equal((await getIssue(dir, '22403')).childId, old, '副本写权仍归老会话');
      assert.equal(isTombstoned(old), false);
    });
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});
