// #244：CHILD_LIVENESS_UNKNOWN 没有可走通的出口。
//
// 事故（2026-12-11 同一件事踩两次）：派单落在一个「台账 childId 指着一个已经撤了登记的会话」上，
// `claimWriter` 判不出死活 → CHILD_LIVENESS_UNKNOWN；而那条拒绝是**永久**的 ——
//   · E2（parentId）只从 marks 登记里取，登记不在，谁都补不出这条证据；
//   · 当时唯一的绕法是 `code_op set id=N childId=''`，它把台账三个字段清空，**marks 里那条登记还在** ——
//     于是 `code_op unmark id=N` 回「没有可抹的会话登记」（键只从台账字段取），登记变成谁也点不到的半残。
// 这里钉四条：两种半残态各自能收敛到可派单，且不回退 #191 / #224 / 墓碑三条红线。
//
//   #244-1 台账有指针、登记没了 → 重新领取（换绑 + 落墓碑），台账记 rebind.orphan
//   #244-2 台账指针已清、登记还在 → `unmark id=N` 靠登记表里「归到本单」的键找回来抹掉
//   #244-4 红线：登记不在但执行器说它还活着 → 仍 CHILD_CONFLICT；墓碑键仍 CHILD_TOMBSTONED
//   #244-5 真入口 dispatchIssue：登记不在 → decidePlan 里的 orphan 换绑（不是只修 claimWriter）
//   #244-6 真回执 dispatchSubmitAction：仍拒 UNKNOWN 时给的两条命令能照做，且真能收敛
//   #244-7 坏表：unmark fail closed（错误码 + 点名文件 + 残留仍在），修好后恢复；元角色键不连坐
//   #251-1 同族码 CHILD_TOMBSTONED：派单回执给的出口（清台账指针 → 再 dispatch）照做真能起会话
//   #251-2 set 撞墓碑：hint 给的「rebind=true + operator」照做真能换绑
//   #251-3 startNew 的墓碑回执：set 命令带的是真单号，不是 `id=N` 字面量（照抄会落到「找不到 #N」）
//   #251-4 出口② 的真实前置条件：新会话未登记先撞 CHILD_ID_UNREGISTERED，带 adopt=true 才换得成
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimWriter } from '../lib/concerto-writer.js';
import { dispatchIssue, prepareIssue } from '../lib/concerto-dispatch.js';
import { startNew } from '../lib/concerto-dispatch-send.js';
import { dispatchSubmitAction } from '../lib/tools-concerto-dispatch.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import {
  appendSettledTombstone, clearMarks, isTombstoned, markChild, markOf, unmarkChild,
} from '../lib/session-roles.js';
import { buildOpRegistry } from '../lib/tools-op.js';
import { runCommand } from '../lib/runner.js';
import { COORDINATE_DIR } from './helpers/coordinate-home.mjs';

const MARKS_FILE = join(COORDINATE_DIR, 'marks.json');

async function makeRepo(ids) {
  const dir = await mkdtemp(join(tmpdir(), 'child-liveness-'));
  // gate: safe cmd 只取本文件写死的子命令，dir 是 mkdtemp 出来的绝对路径且已加引号
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await git('add .');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  for (const id of ids) {
    const prepared = await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
  }
  return dir;
}

/** 台账写者位指向某键：先登记才写得进台账（CHILD_ID_UNRESOLVED），随后按夹具撤登记。 */
async function pointAt(dir, id, key, { orphan = false } = {}) {
  markChild(key, { role: 'worker', label: `issue:${id}`, issue: id, repo: dir });
  await upsertIssue(dir, { id, status: 'RUNNING', childId: key });
  if (orphan) {
    unmarkChild(key, { issue: id, repo: dir });
    assert.equal(markOf(key), undefined, '夹具：登记已撤，台账指针还在');
  }
}

/** 判不出死活的执行器：不命中 E1（alive），也不给死证。正是踩雷那一刻的现场。 */
const unknownEx = { kind: 'fake', async liveness() { return 'unknown'; } };
const aliveEx = { kind: 'fake', async liveness() { return 'alive'; } };

/** `code_op op=unmark` 的 op 表；unmark 只用 getIssue + 登记表，其余 op 给空实现。 */
function ops() {
  const stub = { execute: async () => ({ report: '' }) };
  return buildOpRegistry({
    concertoTool: stub, mergeTool: stub, cancelIssue: async () => ({ report: '' }), runCommand,
  });
}

test('#244-1 台账有 childId、登记已撤 → 按无写者重新领取，台账记 rebind.orphan', async () => {
  const dir = await makeRepo(['2440']);
  const stale = 'cs-2440-stale';
  try {
    await pointAt(dir, '2440', stale, { orphan: true });

    const out = await claimWriter({
      repoDir: dir, issueId: '2440', sessionId: 'cs-2440-fresh', executor: unknownEx, root: dir,
    });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.rebind.from, stale);
    assert.equal(out.rebind.orphan, true, '没有死亡证据的换绑要留在台账上，事后分得清');
    assert.equal(out.rebind.operator, 'auto:orphan');
    assert.equal(isTombstoned(stale), true, '老键照样下线（墓碑挡住它继续写）');
    assert.equal((await getIssue(dir, '2440')).childId, 'cs-2440-fresh');
    assert.equal(markOf('cs-2440-fresh')?.issue, '2440', '新写者已登记');
  } finally {
    unmarkChild('cs-2440-fresh', { issue: '2440' });
  }
});

test('#244-2 台账 childId 已清空、登记还在 → unmark id=N 从登记表找回那条键', async () => {
  const dir = await makeRepo(['2441']);
  const key = 'cs-2441-halfmark';
  try {
    await pointAt(dir, '2441', key);
    // 今天的绕法：set childId='' 清台账（三个字段全空），登记留在 marks 里
    await upsertIssue(dir, { id: '2441', childId: '' });
    assert.equal(markOf(key)?.issue, '2441', '夹具：登记还在，但它已经不在台账任何字段里');

    const res = await ops().run('unmark', { id: '2441' }, { dir, agent: { id: 'lead' } });
    assert.equal(res.ok, true, res.text);
    assert.match(res.text, new RegExp(key), '回执必须点名到底抹了哪个键');
    assert.equal(markOf(key), undefined, '登记表的残留键要被真正抹掉');
  } finally {
    unmarkChild(key, { issue: '2441' });
  }
});

test('#244-3 回执照做：仍拒 UNKNOWN，但两条出口（unmark 后重试 / rebind=true）都真的通', async () => {
  const dir = await makeRepo(['2442', '2443']);
  const key = 'cs-2442-legacy';
  try {
    // 登记在，但没 parentId（E2 空），执行器也判不出死活 —— 拒绝是对的，不许自动换绑
    await pointAt(dir, '2442', key);

    const refused = await claimWriter({
      repoDir: dir, issueId: '2442', sessionId: 'cs-2442-next', executor: unknownEx, root: dir,
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.code, 'CHILD_LIVENESS_UNKNOWN');
    assert.equal((await getIssue(dir, '2442')).childId, key, '被拒就不许动台账写者位');

    // 出口②：先把这条证不出死活的登记抹掉，再重试 —— 指针不再指向写者，按无写者领取。
    const res = await ops().run('unmark', { id: '2442' }, { dir, agent: { id: 'lead' } });
    assert.equal(res.ok, true, res.text);
    const healed = await claimWriter({
      repoDir: dir, issueId: '2442', sessionId: 'cs-2442-next', executor: unknownEx, root: dir,
    });
    assert.equal(healed.ok, true, JSON.stringify(healed));
    assert.equal((await getIssue(dir, '2442')).childId, 'cs-2442-next');

    // 出口①：人工强制接管（不抹登记也能换人），台账留 rebind.forced。
    await pointAt(dir, '2443', 'cs-2443-legacy');
    const forced = await claimWriter({
      repoDir: dir, issueId: '2443', sessionId: 'cs-2443-next', executor: unknownEx, root: dir,
      force: true, operator: 'tester', reason: '人工接管',
    });
    assert.equal(forced.ok, true, JSON.stringify(forced));
    assert.equal(forced.rebind.forced, true);
    assert.equal((await getIssue(dir, '2443')).childId, 'cs-2443-next');
  } finally {
    unmarkChild(key, { issue: '2442' });
    unmarkChild('cs-2442-next', { issue: '2442' });
    unmarkChild('cs-2443-legacy', { issue: '2443' });
    unmarkChild('cs-2443-next', { issue: '2443' });
  }
});

/** 真入口的判活桩（照 concerto-dispatch-reuse.test.mjs 的 fakeExec 形状，只留必要字段）。 */
function fakeExec(liveness) {
  const calls = { start: 0, send: 0 };
  return {
    ex: {
      kind: 'fake', adapter: 'fake', caps: { sandbox: true },
      list: async () => [], isLive: () => false,
      liveness: async () => liveness,
      start: async (spec) => { calls.start += 1; return { childId: spec.childId }; },
      send: async () => { calls.send += 1; return {}; },
    },
    calls,
  };
}

function dispatch(dir, id, ex) {
  return dispatchIssue({
    dir, issue: { id, title: 't', folders: ['lib'] }, prompt: '接着干',
    parent: { id: 'p-244' }, executor: ex, runCommand, trackConcertoChild: () => {},
  });
}

/** 真工具入口（code_op op=dispatch）：任务书要带 `## 怎么做`，否则 BODY_NO_PLAN 先拦。 */
function dispatchTool(dir, id, ex) {
  return dispatchSubmitAction({
    deps: {
      runCommand, resolveIssueDir: () => dir, makeSemanticRoute: async () => null,
      ensureConcerto: async () => {}, buildIssuePrompt: () => '干活', rulesForRole: () => '',
      makeMemoryFor: () => async () => '', executorFor: () => ex, trackConcertoChild: () => {},
    },
    args: { id }, exec: { agent: { id: 'root-1' } }, dir, action: 'dispatch',
  });
}

test('#244-5 真入口 dispatchIssue：登记不在 → decidePlan 判 orphan 换绑，不是只修 claimWriter', async () => {
  const dir = await makeRepo(['2446']);
  const stale = 'cs-2446-orphan';
  try {
    await pointAt(dir, '2446', stale, { orphan: true });
    const { ex, calls } = fakeExec('unknown');   // 判不出死活：事故当场那台执行器

    const r = await dispatch(dir, '2446', ex);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.mode, 'rebind', JSON.stringify(r));
    assert.notEqual(r.childId, stale);
    assert.equal(calls.start, 1, '主路径必须真的走到 startNew 起会话');
    assert.equal(calls.send, 0, '不许给孤儿会话投消息');

    const row = await getIssue(dir, '2446');
    assert.equal(row.childId, r.childId);
    assert.equal(row.rebind?.from, stale);
    assert.equal(row.rebind?.orphan, true, '台账要说清这次换绑没有死亡证据');
    assert.equal(row.rebind?.operator, 'auto:orphan');
    assert.equal(isTombstoned(stale), true, '旧键照样走换绑下线');
    assert.equal(markOf(r.childId)?.issue, '2446', '新写者已登记');
  } finally {
    clearMarks();
  }
});

test('#244-6 真回执：仍拒 UNKNOWN 时给的出口命令能照做，做完真能派出去', async () => {
  const dir = await makeRepo(['2447']);
  const key = 'cs-2447-legacy';
  try {
    // 登记还在、执行器判不出死活 ⇒ 三拒是对的（#191 不放宽；反证：去掉 decideReuse 的
    // hasMark 分支，#244-5 就会在这条拒绝上挂死，不会走到 startNew）
    await pointAt(dir, '2447', key);
    await upsertIssue(dir, { id: '2447', body: '## 怎么做\n1. 改 lib/x.js。\n2. 只改这一个文件。' });
    const { ex } = fakeExec('unknown');

    const refused = await dispatchTool(dir, '2447', ex);
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.code, 'CHILD_LIVENESS_UNKNOWN');
    assert.match(refused.report, /出口：/);
    assert.match(refused.report, /code_op op=unmark id=2447/, '回执得给 dispatch 侧能照做的命令');
    assert.match(refused.report, /code_op op=dispatch id=2447/);
    assert.equal((await getIssue(dir, '2447')).childId, key, '被拒不许动写者位');

    // 照回执第一条做：点名抹登记
    const cleaned = await ops().run('unmark', { id: '2447' }, { dir, agent: { id: 'lead' } });
    assert.equal(cleaned.ok, true, cleaned.text);
    assert.equal(markOf(key), undefined);

    // 照回执第二条做：登记不在 → orphan 换绑，单子重新可派
    const sent = await dispatchTool(dir, '2447', ex);
    assert.equal(sent.ok, undefined, `派单应成功：${JSON.stringify(sent)}`);
    const row = await getIssue(dir, '2447');
    assert.equal(row.rebind?.orphan, true);
    assert.equal(row.rebind?.operator, 'auto:orphan');
    assert.notEqual(row.childId, key);
  } finally {
    clearMarks();
  }
});

test('#244-7 坏表：unmark fail closed + 元角色键不连坐，修好后能恢复', async () => {
  const dir = await makeRepo(['2448']);
  const key = 'cs-2448-residue';
  const reviewer = 'cs-2448-reviewer';
  try {
    await pointAt(dir, '2448', key);
    markChild(reviewer, { role: 'reviewer', label: 'issue:2448', issue: '2448', repo: dir });
    await upsertIssue(dir, { id: '2448', childId: '' });
    const good = readFileSync(MARKS_FILE, 'utf8');

    // 半截 JSON：宽松读当 {}，写路径会留档后当 {} 继续 —— 两种都等于「谎报已抹除」
    const broken = good.slice(0, good.length - 1);
    writeFileSync(MARKS_FILE, broken, 'utf8');
    const res = await ops().run('unmark', { id: '2448' }, { dir, agent: { id: 'lead' } });
    assert.equal(res.ok, false, `坏表不许报成功：${res.text}`);
    assert.equal(res.data?.code, 'MARKS_READ_FAILED');
    assert.match(res.text, /marks\.json/, '回执要点名是哪份文件读不了');
    assert.equal(readFileSync(MARKS_FILE, 'utf8'), broken, '不留档、不重写：坏文件原样留给人修');

    // 修好文件后：同一条命令真把残留键抹掉，且不连坐点名的 reviewer
    writeFileSync(MARKS_FILE, good, 'utf8');
    const healed = await ops().run('unmark', { id: '2448' }, { dir, agent: { id: 'lead' } });
    assert.equal(healed.ok, true, healed.text);
    assert.equal(markOf(key), undefined, '归到本单的残留键被真正抹掉');
    assert.equal(markOf(reviewer)?.role, 'reviewer', '在飞的审校登记不许被批量 unmark 一起抹掉');
  } finally {
    clearMarks();
  }
});

test('#251-1 墓碑拒单的回执出口：清掉台账指针后 dispatch 真能起会话', async () => {
  const dir = await makeRepo(['2510']);
  const dead = 'cs-2510-tombstone';
  try {
    await pointAt(dir, '2510', dead);
    appendSettledTombstone(dead, { issue: '2510' });
    await upsertIssue(dir, { id: '2510', body: '## 怎么做\n1. 改 lib/x.js。\n2. 只改这一个文件。' });
    const { ex, calls } = fakeExec('unknown');

    const refused = await dispatchTool(dir, '2510', ex);
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.code, 'CHILD_TOMBSTONED');
    assert.equal(calls.start, 0, '被拒就没起会话');
    assert.match(refused.report, /出口：/, '同族码也要给出口');
    assert.match(refused.report, /code_op op=set id=2510 childId=''/, '出口必须是真能照做的那条');
    assert.doesNotMatch(refused.report, /op=cancel|code_op cancel/,
      'cancel 只打断会话、不清写者位：照它做回来还是同一个墓碑拒绝');

    // 照回执做：墓碑只禁「复用那个已结算的会话」，不封锁这张单 —— 清指针即可继续。
    const cleared = await setAction({
      deps: {
        runCommand, resolveIssueDir: () => dir, trackConcertoChild: () => {},
        executorFor: () => ({ liveness: async () => 'unknown' }),
      },
      args: { id: '2510', childId: '' }, exec: { agent: { id: 'lead' } }, dir,
    });
    assert.equal(cleared.ok, undefined, JSON.stringify(cleared));
    assert.equal((await getIssue(dir, '2510')).childId, '', '指针必须真被清掉');

    // 第二条照做：指针不指向写者 → 按新建派单，会话真的起来。
    const sent = await dispatchTool(dir, '2510', ex);
    assert.equal(sent.ok, undefined, `派单应成功：${JSON.stringify(sent)}`);
    assert.equal(calls.start, 1, '出口要能真起会话，不是「应该可以」');
    assert.ok((await getIssue(dir, '2510')).childId, '台账记下新写者');
  } finally {
    clearMarks();
  }
});

test('#251-2 set 撞墓碑：hint 里的「rebind=true + operator」照做真能换绑', async () => {
  const dir = await makeRepo(['2511']);
  const dead = 'cs-2511-old';
  const fresh = 'cs-2511-fresh';
  const deps = {
    runCommand, resolveIssueDir: () => dir, trackConcertoChild: () => {},
    executorFor: () => ({ liveness: async () => 'unknown' }),
  };
  try {
    await pointAt(dir, '2511', dead);
    appendSettledTombstone(dead, { issue: '2511' });
    markChild(fresh, { role: 'worker', label: 'issue:2511', issue: '2511', repo: dir });

    const refused = await setAction({ deps, args: { id: '2511', childId: fresh }, exec: { agent: { id: 'lead' } }, dir });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.code, 'CHILD_TOMBSTONED');
    assert.match(refused.report, /code_op set id=2511 childId=<新会话> rebind=true operator=<你>/,
      'hint 要给出能照做的整条命令（真单号，不是 id=N 字面量）');
    assert.doesNotMatch(refused.report, /code_op cancel/, '同一份回执里不许再把人指到 cancel');
    assert.equal((await getIssue(dir, '2511')).childId, dead, '被拒不许动写者位');

    // 照 hint 做：强制接管换新写者（墓碑只禁老键复用，不封锁这张单）。
    const forced = await setAction({
      deps, args: { id: '2511', childId: fresh, rebind: true, operator: 'tester' },
      exec: { agent: { id: 'lead' } }, dir,
    });
    assert.equal(forced.ok, undefined, JSON.stringify(forced));
    const row = await getIssue(dir, '2511');
    assert.equal(row.childId, fresh);
    assert.equal(row.rebind?.forced, true, '强制接管要留痕');
    assert.equal(markOf(fresh)?.issue, '2511', '新写者已登记');
  } finally {
    clearMarks();
  }
});

test('#251-3 startNew 的墓碑回执：set 命令带真单号，不是 id=N 字面量', async () => {
  const dir = await makeRepo(['2512']);
  const dead = 'cs-2512-dead';
  try {
    await pointAt(dir, '2512', dead);
    appendSettledTombstone(dead, { issue: '2512' });
    const capsWarnings = [];
    // 真入口 startNew（dispatch 的起会话那一段）：桩只补它起会话前的依赖，判活路径照样走 claimWriter。
    const r = await startNew({
      issueId: '2512', wantRole: 'worker', outgoing: '干活', promptPrefix: '', promptAnchor: '',
      ex: fakeExec('unknown').ex, dir, issues: [], runCommand, maxGroups: 5, capsWarnings,
      makeWorkspace: async () => ({ ok: true, worktree: dir }),
      knowledgeFor: async () => '', getInjection: async () => ({ text: '' }), noteUsed: () => {},
    });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.code, 'CHILD_TOMBSTONED');
    assert.match(r.reason, /code_op set id=2512 childId=''/);
    assert.match(r.reason, /code_op set id=2512 childId=<新会话> rebind=true operator=<你>/,
      '回执里的命令必须插值成真单号：`id=N` 照抄会落到「找不到 #N」');
    assert.doesNotMatch(r.reason, /id=N/, '不许留字面量占位符');
    assert.equal((await getIssue(dir, '2512')).childId, dead, '被拒不许动写者位');
  } finally {
    clearMarks();
  }
});

test('#251-4 出口② 的真实前置：新会话未登记先撞 CHILD_ID_UNREGISTERED，带 adopt=true 才换得成', async () => {
  const dir = await makeRepo(['2513']);
  const dead = 'cs-2513-old';
  const fresh = 'cs-2513-fresh';   // 主 Agent 自己 subagent 起的会话：插件没见过，没有登记
  const deps = {
    runCommand, resolveIssueDir: () => dir, trackConcertoChild: () => {},
    executorFor: () => ({ liveness: async () => 'unknown' }),
  };
  try {
    await pointAt(dir, '2513', dead);
    appendSettledTombstone(dead, { issue: '2513' });
    assert.equal(markOf(fresh), undefined, '夹具：这个会话没有登记');

    const refused = await setAction({
      deps, args: { id: '2513', childId: fresh, rebind: true, operator: 'tester' },
      exec: { agent: { id: 'lead' } }, dir,
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.code, 'CHILD_ID_UNREGISTERED', '出口② 不带 adopt 时撞的是这条，不是墓碑');
    assert.match(refused.report, /adopt=true/, '回执要点名 adopt 这个前置');
    assert.equal((await getIssue(dir, '2513')).childId, dead, '被拒不许动写者位');

    // 照回执补 adopt=true：换绑成立，登记按 typed 记（不算判活证据）。
    const forced = await setAction({
      deps, args: { id: '2513', childId: fresh, rebind: true, operator: 'tester', adopt: true },
      exec: { agent: { id: 'lead' } }, dir,
    });
    assert.equal(forced.ok, undefined, JSON.stringify(forced));
    const row = await getIssue(dir, '2513');
    assert.equal(row.childId, fresh);
    assert.equal(row.rebind?.forced, true);
    assert.equal(markOf(fresh)?.provenance, 'typed', 'adopt 只记名，不冒充宿主登记');
  } finally {
    clearMarks();
  }
});

test('#244-4 红线：登记不在也救不活「还活着」和「已墓碑」两条拒绝', async () => {
  const dir = await makeRepo(['2444', '2445']);
  try {
    // 没有登记，但执行器命中 E1 —— 活着就是活着，不许当孤儿换绑
    await pointAt(dir, '2444', 'cs-2444-live', { orphan: true });
    const conflict = await claimWriter({
      repoDir: dir, issueId: '2444', sessionId: 'cs-2444-next', executor: aliveEx, root: dir,
    });
    assert.equal(conflict.ok, false, JSON.stringify(conflict));
    assert.equal(conflict.code, 'CHILD_CONFLICT');
    assert.equal((await getIssue(dir, '2444')).childId, 'cs-2444-live');

    // 墓碑是身份退休的唯一权威：没有登记也不许「重新领取」
    await pointAt(dir, '2445', 'cs-2445-gone', { orphan: true });
    appendSettledTombstone('cs-2445-gone', { issue: '2445' });
    assert.equal(markOf('cs-2445-gone'), undefined);
    const tomb = await claimWriter({
      repoDir: dir, issueId: '2445', sessionId: 'cs-2445-next', executor: unknownEx, root: dir,
    });
    assert.equal(tomb.ok, false, JSON.stringify(tomb));
    assert.equal(tomb.code, 'CHILD_TOMBSTONED');
  } finally {
    unmarkChild('cs-2444-live', { issue: '2444' });
    unmarkChild('cs-2444-next', { issue: '2444' });
  }
});
