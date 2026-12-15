// #182：写者位只有一条领取路径。
//
// 事故（2026-12-09 实测两例、同族第三次）：`set childId` 有「一个副本一个写者」的判定，
// 而插件自己起会话的路径（`dispatch` / 审校 FAIL 自动打回）不经过它 —— 先起会话、后写台账。
// 于是同一个副本上同时有两个写者，各自把对方的改动当成自己没做的改，靠其中一个自觉停手才没交叉覆盖。
//
// 这里钉四条：
//   1. 自动建会话的入口（startNew）在别人活着占着写者位时**根本不起会话**，回执点名 owner；
//   2. 工具闸在「自己的副本」里也核对写者位（台账 childId 不是你就拒，判不出才放行）；
//   3. 审校报告打进 prompt 时必须带三行「不是执行许可 / 写权归谁 / 先自检脏改动」；
//   4. rules.json 只有 writeRulesDoc 一个写入口，手改的旁路按戳认出来。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startNew } from '../lib/concerto-dispatch-send.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { isTombstoned, markOf, unmarkChild, markChild, updateMarksFile, settledTombstonePath, appendSettledTombstone } from '../lib/session-roles.js';
import { createToolGate } from '../lib/concerto-tool-gate.js';
import { buildBouncePrompt } from '../lib/concerto-review-bounce.js';
import { rulesAudit, loadRules, removeRule, rulesPath } from '../lib/concerto-rules.js';
import { ensureFactoryRules } from '../lib/concerto-factory-rules.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { runCommand } from '../lib/runner.js';

async function makeRepo(id) {
  const dir = await mkdtemp(join(tmpdir(), 'writer-slot-'));
  // gate: safe cmd 只取本文件写死的子命令，dir 是 mkdtemp 出来的绝对路径且已加引号
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await git('add .');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
  return dir;
}

/** 该会话键在结算墓碑文件里有几条记录（墓碑只增不减，重复写会永久留下两条）。 */
async function settledRows(childId) {
  let text = '';
  try { text = await readFile(settledTombstonePath(), 'utf8'); } catch { return 0; }
  return text.split('\n').filter((line) => line.includes(`"childId":"${childId}"`)).length;
}

/** 先占住写者位：走人工入口（set childId），拿到真 worktree。
 *  #191：set 不再替外部会话造登记，而 host 登记才判得出 LIVE（adopt 的 typed 只会 UNKNOWN）——
 *  夹具按「插件已经起过这个会话」先登记，再照原样 set。 */
async function occupy(dir, id, childId) {
  const deps = {
    runCommand,
    resolveIssueDir: (d) => d,
    trackConcertoChild: () => {},
    executorFor: () => ({ liveness: async () => 'alive' }),
  };
  if (!markOf(childId)) markChild(childId, { role: 'worker', label: `issue:${id}`, issue: String(id), repo: dir });
  const res = await setAction({ deps, args: { id, childId }, exec: { agent: { id: 'lead' } }, dir });
  assert.equal(res.ok, undefined, JSON.stringify(res));
  return getIssue(dir, id);
}

test('#182-1 自动建会话入口：别人活着占着写者位 → 不起会话，回执点名 owner', async () => {
  const dir = await makeRepo('982');
  const issue = await occupy(dir, '982', 'cs-182-owner-1');
  let started = false;
  const ex = {
    kind: 'dsh',
    liveness: async () => 'alive',
    start: async () => { started = true; throw new Error('写者位被占时不许起会话'); },
  };
  try {
    const out = await startNew({
      issueId: '982', wantRole: 'worker', outgoing: '干活', promptPrefix: '', promptAnchor: '',
      ex, signal: undefined, route: null, dir, issues: [], ledgerRow: {},
      runCommand, maxGroups: 3, capsWarnings: [], makeWorkspace: async () => ({ ok: true, worktree: issue.worktree }),
      knowledgeFor: () => '', getInjection: async () => ({ text: '', ids: [] }), noteUsed: () => {},
    });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'CHILD_CONFLICT');
    assert.match(out.reason, /cs-182-owner-1/, '回执必须点名当前 owner');
    assert.match(out.reason, /不许先起会话后登记/);
    assert.equal(started, false, '领不到写者位就不许起会话');
    assert.equal((await getIssue(dir, '982')).childId, 'cs-182-owner-1', '台账写者不许被悄悄覆盖');
  } finally {
    unmarkChild('cs-182-owner-1', { issue: '982' });
  }
});

test('#182-2 工具闸：副本里写的人不是台账写者 → 拒并点名；判不出归属 → 放行', async () => {
  const dir = await makeRepo('983');
  const issue = await occupy(dir, '983', 'cs-182-owner-2');
  const worktree = issue.worktree;
  // 台账快照是每次建闸时喂进去的：闸有 2 秒缓存，同一实例里换台账等于没换（会读到旧行）。
  const gateFor = (issues) => {
    let handler;
    createToolGate({
      ctx: { on: (name, fn) => { handler = fn; return () => {}; } },
      listRepos: () => [{ dir }],
      loadIssues: async () => ({ issues }),
      repoRoots: () => [tmpdir()],
    });
    return handler;
  };
  const write = (handler, sid) => handler(
    { name: 'write', arguments: { file_path: join(worktree, 'src/a.js') }, agent: { session: { header: { id: sid } } } },
    () => ({ kind: 'allow' }),
  ).then((out) => out ?? { kind: 'allow' });
  markChild('cs-182-intruder', { role: 'worker', label: 'issue:983', worktree, repo: dir });
  markChild('cs-182-owner-2', { role: 'worker', label: 'issue:983', worktree, repo: dir });
  try {
    const handler = gateFor([{ id: '983', status: 'RUNNING', childId: 'cs-182-owner-2', worktree }]);
    const denied = await write(handler, 'cs-182-intruder');
    assert.equal(denied.kind, 'deny', '别人的副本里不许写');
    assert.equal(denied.info?.code, 'WRITER_SLOT_TAKEN');
    assert.match(denied.reason, /cs-182-owner-2/);
    assert.match(denied.reason, /一个副本只有一个写者/);

    const mine = await write(handler, 'cs-182-owner-2');
    assert.notEqual(mine.kind, 'deny', '写者本人照常能写');

    // 判不出归属（台账 childId 空）→ 放行：备单阶段没有写者，别把正常流程锁死。
    const free = await write(gateFor([{ id: '983', status: 'READY', worktree }]), 'cs-182-intruder');
    assert.notEqual(free.kind, 'deny', '判不出写者时不许假装判得出');
  } finally {
    unmarkChild('cs-182-intruder', { issue: '983' });
    unmarkChild('cs-182-owner-2', { issue: '983' });
  }
});

test('#182-3 审校报告进 prompt：三行固定头（不是执行许可 / 写权归谁 / 先自检）', () => {
  const prompt = buildBouncePrompt({
    kind: 'review', issueId: '182', worktree: 'C:/repo/.Concerto/worktrees/issue-182',
    report: 'VERDICT: FAIL\n- 少了用例', owner: 'cs-182-owner-3',
  });
  assert.match(prompt, /本报告是审查结论，不是执行许可/);
  assert.match(prompt, /写权归 issue #182 的副本写者（台账 childId：cs-182-owner-3）/);
  assert.match(prompt, /status --porcelain/);
  const noOwner = buildBouncePrompt({ kind: 'review', issueId: '182', report: 'x' });
  assert.match(noOwner, /台账 childId：未登记/);
});

test('#182-4 rules.json 单一写入口：手改的旁路按戳认出来，库写入带戳并记 disabledFactoryRules', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'writer-slot-rules-'));
  const mig = (await ensureFactoryRules(ws));
  assert.ok(mig.added > 0, '出厂规则应先落盘');
  assert.equal(rulesAudit(ws).ok, true, '库写的文件必须带戳');
  assert.equal(JSON.parse(await readFile(rulesPath(ws), 'utf8'))._writer, 'concerto-rules');

  // 改名前的旧 writer 戳写出的数据必须照常通过校验，不能升级即误判旁路。
  const legacyDoc = JSON.parse(await readFile(rulesPath(ws), 'utf8'));
  legacyDoc._writer = 'stu' + 'dio-rules';
  await writeFile(rulesPath(ws), JSON.stringify(legacyDoc, null, 2), 'utf8');
  assert.equal(rulesAudit(ws).ok, true, '改名前的旧戳必须兼容');

  // 旁路：像临时脚本那样直接改文件（不经过 writeRulesDoc）
  const doc = JSON.parse(await readFile(rulesPath(ws), 'utf8'));
  delete doc._writer;
  doc.rules = doc.rules.slice(1);
  await writeFile(rulesPath(ws), JSON.stringify(doc, null, 2), 'utf8');
  const bypass = rulesAudit(ws);
  assert.equal(bypass.ok, false);
  assert.equal(bypass.code, 'RULES_BYPASS');
  assert.match(bypass.reason, /writeRulesDoc/);

  // 走库：删一条出厂规则 → 记账 + 重新落戳
  const factoryRule = loadRules(ws).rules.find((r) => String(r.factoryId ?? '').trim());
  assert.ok(factoryRule, '要有能记进 disabledFactoryRules 的出厂规则');
  const removed = (await removeRule(ws, factoryRule.id));
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(rulesAudit(ws).ok, true, '库写入重新落戳');
  assert.ok(loadRules(ws).disabledFactoryRules.includes(String(factoryRule.factoryId)),
    '删出厂规则必须记 disabledFactoryRules（旁路漏的正是这一笔）');
});

test('#182-5 判不出死活 → 自动强制换绑只留一个写者：老会话登记撤销 + 墓碑 + 工具闸拒它', async () => {
  const dir = await makeRepo('985');
  const issue = await occupy(dir, '985', 'cs-182-old-5');
  const old = 'cs-182-old-5';
  // 换绑后由一个「登记在册但不是台账写者」的会话去写同一份副本 —— 这条才是 writerSlot 分支，
  // 换下来的老会话走的是更早的墓碑分支（MARK_SETTLED），两条都归工具闸拒。
  markChild('cs-182-other-5', { role: 'worker', label: 'issue:985', worktree: issue.worktree, repo: dir });
  const gateFor = (issues) => {
    let handler;
    createToolGate({
      ctx: { on: (name, fn) => { handler = fn; return () => {}; } },
      listRepos: () => [{ dir }],
      loadIssues: async () => ({ issues }),
      repoRoots: () => [tmpdir()],
    });
    return handler;
  };
  const write = (handler, sid) => handler(
    { name: 'write', arguments: { file_path: join(issue.worktree, 'src/a.js') }, agent: { session: { header: { id: sid } } } },
    () => ({ kind: 'allow' }),
  ).then((out) => out ?? { kind: 'allow' });
  const ex = {
    kind: 'dsh',
    liveness: async () => 'unknown',   // 判不出死活 → 自动入口降级成强制换绑
    start: async ({ childId }) => ({ childId }),
  };
  try {
    const settledBefore = await settledRows(old);
    const out = await startNew({
      issueId: '985', wantRole: 'worker', outgoing: '干活', promptPrefix: '', promptAnchor: '',
      ex, signal: undefined, route: null, dir, issues: [], ledgerRow: {},
      runCommand, maxGroups: 3, capsWarnings: [], makeWorkspace: async () => ({ ok: true, worktree: issue.worktree }),
      knowledgeFor: () => '', getInjection: async () => ({ text: '', ids: [] }), noteUsed: () => {},
    });
    assert.equal(out.code, undefined, JSON.stringify(out));   // startNew 成功回执不带 ok 字段（失败才带 code）
    assert.ok(out.childId, JSON.stringify(out));
    assert.notEqual(out.childId, old, '判不出死活也换新会话（否则这张单永远派不出去）');

    const row = await getIssue(dir, '985');
    assert.equal(row.childId, out.childId, '台账写者位只有新会话一个');
    assert.equal(row.rebind?.from, old);
    assert.equal(row.rebind?.forced, true, '强制换绑必须留痕 forced');
    assert.equal(row.rebind?.operator, 'auto:unknown', '自动强制换绑写固定 operator（问责三要素）');
    assert.match(String(row.rebind?.reason ?? ''), /unknown|E1|E2/, '理由要带探活失败原话（问责三要素）');
    assert.equal(markOf(old), undefined, '老会话的登记已撤销');
    assert.equal(isTombstoned(old), true, '老会话已落墓碑（真换绑成功之后才落）');
    assert.equal(markOf(out.childId)?.role, 'worker', '新会话是唯一在册写者');
    assert.equal(await settledRows(old), settledBefore + 1,
      '一次换绑在 settled-*.jsonl 只新增一条（喊了两次落墓碑会留下重复的不可逆记录）');

    // 后续写入：老会话被墓碑挡（MARK_SETTLED），另一个登记在册的非写者被写者位挡（WRITER_SLOT_TAKEN）。
    const handler = gateFor([{ id: '985', status: 'RUNNING', childId: out.childId, worktree: issue.worktree }]);
    const deniedOld = await write(handler, old);
    assert.equal(deniedOld.kind, 'deny', '换下来的老会话不许再写这份副本');
    assert.equal(deniedOld.info?.code, 'MARK_SETTLED');
    const deniedOther = await write(handler, 'cs-182-other-5');
    assert.equal(deniedOther.kind, 'deny', '登记在册 ≠ 有写权');
    assert.equal(deniedOther.info?.code, 'WRITER_SLOT_TAKEN');
    assert.match(deniedOther.reason, new RegExp(out.childId), '点名真正的写者');
    const mine = await write(handler, out.childId);
    assert.notEqual(mine.kind, 'deny', '新写者本人照常能写');
  } finally {
    unmarkChild(old, { issue: '985' });
    unmarkChild('cs-182-other-5', { issue: '985' });

  }
});

test('#182-6 工具闸：副本写者跑 bash/pwsh 也核对写者位（git checkout -- . 绕不过去）', async () => {
  const dir = await makeRepo('986');
  const issue = await occupy(dir, '986', 'cs-182-owner-6');
  const worktree = issue.worktree;
  markChild('cs-182-intruder-6', { role: 'worker', label: 'issue:986', worktree, repo: dir });
  const gateFor = (issues) => {
    let handler;
    createToolGate({
      ctx: { on: (name, fn) => { handler = fn; return () => {}; } },
      listRepos: () => [{ dir }],
      loadIssues: async () => ({ issues }),
      repoRoots: () => [tmpdir()],
    });
    return handler;
  };
  const shell = (handler, sid, name) => handler(
    { name, arguments: { command: 'git checkout -- .' }, agent: { session: { header: { id: sid } } } },
    () => ({ kind: 'allow' }),
  ).then((out) => out ?? { kind: 'allow' });
  try {
    const handler = gateFor([{ id: '986', status: 'RUNNING', childId: 'cs-182-owner-6', worktree }]);
    for (const name of ['bash', 'pwsh']) {
      const denied = await shell(handler, 'cs-182-intruder-6', name);
      assert.equal(denied.kind, 'deny', `${name} 不许绕过写者位`);
      assert.equal(denied.info?.code, 'WRITER_SLOT_TAKEN', `${name} 走同一套写者位核对`);
      const mine = await shell(handler, 'cs-182-owner-6', name);
      assert.notEqual(mine.kind, 'deny', `写者本人跑 ${name} 照常放行`);
    }
  } finally {
    unmarkChild('cs-182-owner-6', { issue: '986' });
    unmarkChild('cs-182-intruder-6', { issue: '986' });
  }
});

test('#182-7 不做身份归一：键不同就是不同会话，判不出就如实拒（不猜、不销户）', async () => {
  const dir = await makeRepo('987');
  const NAME = 'w182-name-7';
  const ID = 'cs-182-real-7';
  // 事故现场：人工入口按**名字**登记，另一条路径拿**会话 id** 来领。
  const issue = await occupy(dir, '987', NAME);
  const deps = {
    runCommand,
    resolveIssueDir: (d) => d,
    trackConcertoChild: () => {},
    executorFor: () => ({ liveness: async () => 'alive' }),
  };
  try {
    const settledBefore = await settledRows(NAME);
    // #191：真正的会话 id 也得先有登记 —— 否则它连「另一个人」都算不上（先被入口闸拒）。
    markChild(ID, { role: 'worker', label: 'issue:987', issue: '987', repo: dir });
    // 两边是不同字符串，没有权威映射能证明是同一个会话 —— 不猜，就按「另一个人」处理：
    // 老会话判出还活着 ⇒ 拒（CHILD_CONFLICT），别人的登记一条不少。
    const other = await setAction({ deps, args: { id: '987', childId: ID }, exec: { agent: { id: 'lead' } }, dir });
    assert.equal(other.code, 'CHILD_CONFLICT', JSON.stringify(other));
    assert.equal((await getIssue(dir, '987')).childId, NAME, '拒了就没人动台账');
    assert.equal(markOf(NAME)?.role, 'worker', '老会话的登记还在（没被当成自己销户）');
    assert.equal(isTombstoned(NAME), false, '不许给还活着的会话落墓碑');
    assert.equal(await settledRows(NAME), settledBefore, '拒的路径不写墓碑');

    // 同一个键再登记一次 = 同一会话，未变更：不判活、不换绑、不落墓碑。
    const same = await setAction({ deps, args: { id: '987', childId: NAME }, exec: { agent: { id: 'lead' } }, dir });
    assert.equal(same.ok, undefined, JSON.stringify(same));
    const row = await getIssue(dir, '987');
    assert.equal(row.childId, NAME);
    assert.equal(row.rebind ?? null, null, '同一会话不记换绑');
    assert.equal(await settledRows(NAME), settledBefore, '同一会话不写墓碑');
    assert.ok(issue.worktree);
  } finally {
    unmarkChild(NAME, { issue: '987' });
    unmarkChild(ID, { issue: '987' });
  }
});

test('#182-8 换绑不是封锁：老会话的墓碑只挡它自己被复用，不挡这张单再派一个新写者', async () => {
  const dir = await makeRepo('988');
  const OLD = 'cs-182-tomb-8';
  const issue = await occupy(dir, '988', OLD);
  const deps = {
    runCommand,
    resolveIssueDir: (d) => d,
    trackConcertoChild: () => {},
    executorFor: () => ({ liveness: async () => 'dead' }),
  };
  try {
    // 老会话被接管过（有墓碑）：换成新会话照样放行 —— 否则一张单被换过一次就永久派不出去。
    appendSettledTombstone(OLD, { issue: '988', forced: true });
    const settledBefore = await settledRows(OLD);
    // #191：换上去的新写者同样先有登记（插件起会话时登记；set 不再代造）。
    markChild('cs-182-new-8', { role: 'worker', label: 'issue:988', issue: '988', repo: dir });
    const res = await setAction({ deps, args: { id: '988', childId: 'cs-182-new-8' }, exec: { agent: { id: 'lead' } }, dir });
    assert.equal(res.ok, undefined, JSON.stringify(res));
    const row = await getIssue(dir, '988');
    assert.equal(row.childId, 'cs-182-new-8', '换绑成功：墓碑只挡老键复用');
    assert.equal(row.rebind?.from, OLD, '台账记下从谁换过来');
    assert.equal(await settledRows(OLD), settledBefore, '已经有墓碑的键不再写第二条（一次换绑只多一条）');
    assert.equal(markOf(OLD), undefined, '老键自己仍然不能复活（墓碑优先于它的登记）');
    assert.equal(isTombstoned(OLD), true, '老键仍是墓碑');
    assert.ok(issue.worktree);
  } finally {
    unmarkChild(OLD, { issue: '988' });
    unmarkChild('cs-182-new-8', { issue: '988' });
  }
});

test('#182-9 墓碑压过登记：退休的会话 id 借名字键的登记偷偷写，闸必须听墓碑的', async () => {
  const dir = await makeRepo('989');
  const NAME = 'w182-name-9';
  const RETIRED = 'cs-182-retired-9';
  const prepared = await getIssue(dir, '989');
  // 现场：台账还没认领写者（备单窗口 childId 为空），名字键上留着一份登记，
  // 而这次写请求的会话 id 已经结算退休（墓碑）—— 登记和墓碑同时在场。
  await upsertIssue(dir, { id: '989', status: 'READY', childId: '', worktree: prepared.worktree });
  markChild(NAME, { role: 'worker', label: 'issue:989', issue: '989', repo: dir, worktree: prepared.worktree });
  appendSettledTombstone(RETIRED, { issue: '989' });
  const handler = (() => {
    let fn;
    createToolGate({
      ctx: {
        on: (name, f) => { fn = f; return () => {}; },
        get: (svc) => (svc === 'subagents' ? { namesOf: () => ({ self: NAME }) } : undefined),
      },
      listRepos: () => [{ dir }],
      loadIssues: async () => ({ issues: [{ id: '989', status: 'READY', childId: '', worktree: prepared.worktree }] }),
      repoRoots: () => [tmpdir()],
    });
    return fn;
  })();
  const write = () => handler(
    {
      name: 'write',
      arguments: { file_path: join(prepared.worktree, 'a.txt') },
      agent: { session: { header: { id: RETIRED } } },
    },
    () => ({ kind: 'allow' }),
  ).then((out) => out ?? { kind: 'allow' });
  try {
    const out = await write();
    assert.equal(out.kind, 'deny', `退休的会话 id 不许靠名字键的登记混进来写：${JSON.stringify(out)}`);
    assert.equal(out.info?.code, 'MARK_SETTLED', '走的是墓碑那条规则（墓碑优先于登记）');
  } finally {
    try { unmarkChild(NAME, { issue: '989' }); } catch { /* 已抹掉 */ }
  }
});

test('#182-10 撤销老写者登记失败也不放行老写者：回执点名人工 unmark，新写者照常', async () => {
  const dir = await makeRepo('990');
  const OLD = 'cs-182-old-10';
  const NEW = 'cs-182-new-10';
  // 造出「撤不掉」的现场：老登记挂在别的单名下，换绑时 unmarkChild 的归属校验必抛。
  const prepared = await getIssue(dir, '990');
  // #191：先登记再写台账。这里要造的是「撤不掉的老登记」：先在 #990 名下登记并落账本，
  // 再模拟另一进程把同名键登记给别单（#197：跨单现场已经写不进来了，入口闸 CHILD_ID_FOREIGN；
  // 盘上归属变了、账本里的值没变 —— 正是换绑时 unmarkChild 归属校验必抛的那种遗留状态）。
  markChild(OLD, { role: 'worker', label: 'issue:990', issue: '990', repo: dir, worktree: prepared.worktree });
  await upsertIssue(dir, { id: '990', status: 'REVIEW', childId: OLD, worktree: prepared.worktree });
  updateMarksFile((all) => ({ ...all, [OLD]: { ...all[OLD], issue: '99999' } }));
  // unmarkChild 的归属校验读的是锁内**盘上现值**（lib/session-roles.js:934-945）：盘上那句「它属于 #99999」
  // 就是换绑时撤不掉老登记的那种遗留状态，下面 unmarkChild 必抛。
  const issue = await getIssue(dir, '990');
  const deps = {
    runCommand,
    resolveIssueDir: (d) => d,
    trackConcertoChild: () => {},
    executorFor: () => ({ liveness: async () => 'dead' }),
  };
  const handler = (() => {
    let fn;
    createToolGate({
      ctx: { on: (name, f) => { fn = f; return () => {}; } },
      listRepos: () => [{ dir }],
      loadIssues: async () => ({ issues: [{ id: '990', status: 'RUNNING', childId: NEW, worktree: issue.worktree }] }),
      repoRoots: () => [tmpdir()],
    });
    return fn;
  })();
  const write = (sid) => handler(
    { name: 'write', arguments: { file_path: join(issue.worktree, 'a.txt') }, agent: { session: { header: { id: sid } } } },
    () => ({ kind: 'allow' }),
  ).then((out) => out ?? { kind: 'allow' });
  try {
    // #191：新写者也得先有登记（外部会话走 adopt=true；这里按宿主起过会话补登记）。
    markChild(NEW, { role: 'worker', label: 'issue:990', issue: '990', repo: dir });
    const res = await setAction({ deps, args: { id: '990', childId: NEW }, exec: { agent: { id: 'lead' } }, dir });
    assert.equal(res.ok, undefined, JSON.stringify(res));
    const row = await getIssue(dir, '990');
    assert.equal(row.childId, NEW, '换绑照成（撤销失败不是换绑失败）');
    assert.equal(row.rebind?.from, OLD);
    assert.equal(await settledRows(OLD), 1, '老键落到一条墓碑');
    // 登记确实没撤掉：按 990 抹它会因归属不符而抛（没登记时这里返回 false 而不是抛）。
    assert.throws(
      () => unmarkChild(OLD, { issue: '990' }),
      /MARK_OWNERSHIP|归属/,
      '老会话的登记残留还在（它挂在 99999 名下）',
    );

    const denied = await write(OLD);
    assert.equal(denied.kind, 'deny', `老写者必须被挡住：${JSON.stringify(denied)}`);
    assert.equal(denied.info?.code, 'MARK_SETTLED', '走的是墓碑那条规则');
    assert.notEqual((await write(NEW)).kind, 'deny', '新写者照常能写');

    // 回执不吞问题：点名要人工 unmark。
    assert.match(String(res.report ?? ''), /code_op unmark/, `回执要点名人工清理：${JSON.stringify(res.report)}`);
  } finally {
    for (const [id, expect] of [[OLD, '99999'], [NEW, '990'], [OLD, '990']]) {
      try { unmarkChild(id, { issue: expect }); } catch { /* 已抹掉 */ }
    }
  }
});

test('#188-1 起会话真失败 → 回滚后台账与登记对同一写者一致（老写者原样退回、新会话不留痕）', async () => {
  const dir = await makeRepo('1881');
  const OLD = 'cs-188-old-1';
  const issue = await occupy(dir, '1881', OLD);
  const ex = {
    kind: 'dsh',
    liveness: async () => 'dead',   // 判死 → 换绑先把新 childId 落账（正是要退回的那半截）
    start: async () => { throw new Error('spawn 失败：异常上没带 childId'); },   // 不带 id = 会话确实没建出来
  };
  try {
    const settledBefore = await settledRows(OLD);
    const out = await startNew({
      issueId: '1881', wantRole: 'worker', outgoing: '干活', promptPrefix: '', promptAnchor: '',
      ex, signal: undefined, route: null, dir, issues: [], ledgerRow: {},
      runCommand, maxGroups: 3, capsWarnings: [], makeWorkspace: async () => ({ ok: true, worktree: issue.worktree }),
      knowledgeFor: () => '', getInjection: async () => ({ text: '', ids: [] }), noteUsed: () => {},
    });
    assert.equal(out.code, 'START_FAILED', JSON.stringify(out));
    assert.equal(out.rolledBack, true, '会话没建出来 → 这次领取整体退回');

    const row = await getIssue(dir, '1881');
    assert.equal(row.childId, OLD, '台账退回领取前那个写者（不是新 id、也不是空）');
    assert.equal(row.status, 'RUNNING', 'status 也按快照退回');
    assert.equal(row.rebind ?? null, null, '换绑留痕一并退回');
    assert.ok(markOf(OLD), '老写者的登记还在 —— 台账说它写着，登记也得说它写着');
    assert.equal(markOf(out.childId), undefined, '没建出来的新会话一行登记都不许留');
    assert.equal(isTombstoned(OLD), false, '没换绑成功就不许落墓碑（墓碑不可逆）');
    assert.equal(await settledRows(OLD), settledBefore, '墓碑文件没有新增');

    // 两侧读同一份事实：工具闸里老写者照常能写（台账与登记都没把它撤掉，幽灵登记也没把副本锁死）。
    let handler;
    createToolGate({
      ctx: { on: (name, fn) => { handler = fn; return () => {}; } },
      listRepos: () => [{ dir }],
      loadIssues: async () => ({ issues: [{ id: '1881', status: row.status, childId: row.childId, worktree: issue.worktree }] }),
      repoRoots: () => [tmpdir()],
    });
    const mine = await handler(
      { name: 'write', arguments: { file_path: join(issue.worktree, 'a.txt') }, agent: { session: { header: { id: OLD } } } },
      () => ({ kind: 'allow' }),
    ).then((r) => r ?? { kind: 'allow' });
    assert.notEqual(mine.kind, 'deny', `台账与登记一致时老写者照常能写：${JSON.stringify(mine)}`);
  } finally {
    unmarkChild(OLD, { issue: '1881' });
  }
});

test('#188-2 从未 submit 的新单首次派单也在起会话前领位：台账与登记同时有这一个人', async () => {
  // 没有 prepareIssue：台账里根本没这一行（submit 之前就 dispatch 的那种新单）。
  const dir = await mkdtemp(join(tmpdir(), 'writer-slot-'));
  // 命令串里不拼路径（判据 shell-template-injection），目录一律走 cwd。
  const gitEnv = { cwd: dir, timeoutMs: 60000 };
  await runCommand('git init -q', gitEnv);
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await runCommand('git add .', gitEnv);
  await runCommand('git -c user.name=t -c user.email=t@t commit -q -m base', gitEnv);
  let atStart = null;
  const ex = {
    kind: 'dsh',
    liveness: async () => 'alive',
    start: async ({ childId }) => { atStart = markOf(childId); return { childId }; },
  };
  const out = await startNew({
    issueId: '1882', wantRole: 'worker', outgoing: '干活', promptPrefix: '', promptAnchor: '',
    ex, signal: undefined, route: null, dir, issues: [], ledgerRow: null,
    runCommand, maxGroups: 3, capsWarnings: [], makeWorkspace: async () => ({ ok: true, worktree: dir }),
    knowledgeFor: () => '', getInjection: async () => ({ text: '', ids: [] }), noteUsed: () => {},
  });
  const childId = String(out.childId ?? '');
  try {
    assert.equal(out.code, undefined, JSON.stringify(out));
    assert.ok(childId, JSON.stringify(out));
    assert.ok(atStart, '起会话之前这个写者就已经在册（领位是唯一领取点，不因还没记账就跳过）');
    assert.equal(atStart?.label, 'issue:1882');
    const row = await getIssue(dir, '1882');
    assert.ok(row, '没有台账行时领位先立行');
    assert.equal(row.childId, childId, '台账写者位 = 起会话前登记的那个人');
    assert.equal(row.status, 'RUNNING');
    assert.equal(markOf(childId)?.role, 'worker');
  } finally {
    unmarkChild(childId, { issue: '1882' });
  }
});

test('#228-4 并发首派的后到者不打回先到者的 RUNNING：先读后建，不立行也就不删行', async () => {
  // 调用方（ledgerRow:null）读到「还没这行」，但先到者在这之后已经立行并领成 RUNNING+childId。
  // 旧行为：无条件 upsert({status:'READY'}) 把它覆盖回 READY 还返回 ok —— 台账就变成「READY + childId」。
  const dir = await makeRepo('2281');
  const OLD = 'cs-228-owner-1';
  const before = await occupy(dir, '2281', OLD);
  let started = false;
  const ex = {
    kind: 'dsh',
    liveness: async () => 'alive',
    start: async () => { started = true; throw new Error('写者位被占时不许起会话'); },
  };
  try {
    const out = await startNew({
      issueId: '2281', wantRole: 'worker', outgoing: '干活', promptPrefix: '', promptAnchor: '',
      ex, signal: undefined, route: null, dir, issues: [], ledgerRow: null,
      runCommand, maxGroups: 3, capsWarnings: [], makeWorkspace: async () => ({ ok: true, worktree: before.worktree }),
      knowledgeFor: () => '', getInjection: async () => ({ text: '', ids: [] }), noteUsed: () => {},
    });
    assert.equal(out.code, 'CHILD_CONFLICT', JSON.stringify(out));
    assert.equal(started, false, '领不到位子不许起会话');
    const row = await getIssue(dir, '2281');
    assert.ok(row, '先到者立起的那行必须还在 —— 后到者没建它，就没资格删它');
    assert.equal(row.status, 'RUNNING', 'RUNNING 不许被后到者的 READY 覆盖（#228 单调性守卫）');
    assert.equal(row.childId, OLD, '写者位仍是先到者');
    assert.doesNotMatch(String(out.reason ?? ''), /READY 行已删除/, '别人的行不许被当幻影删掉');
  } finally {
    unmarkChild(OLD, { issue: '2281' });
  }
});

test('#228-5 首次派单起会话真失败 → 本轮立起的 READY 行一起删掉（不留幻影行）', async () => {
  // 没有 prepareIssue：台账里根本没这一行，行是本轮 startNew 自己立起来的。
  const dir = await mkdtemp(join(tmpdir(), 'writer-slot-'));
  const gitEnv = { cwd: dir, timeoutMs: 60000 };
  await runCommand('git init -q', gitEnv);
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await runCommand('git add .', gitEnv);
  await runCommand('git -c user.name=t -c user.email=t@t commit -q -m base', gitEnv);
  const ex = {
    kind: 'dsh',
    liveness: async () => 'alive',
    start: async () => { throw new Error('spawn 失败：异常上没带 childId'); },
  };
  const out = await startNew({
    issueId: '2285', wantRole: 'worker', outgoing: '干活', promptPrefix: '', promptAnchor: '',
    ex, signal: undefined, route: null, dir, issues: [], ledgerRow: null,
    runCommand, maxGroups: 3, capsWarnings: [], makeWorkspace: async () => ({ ok: true, worktree: dir }),
    knowledgeFor: () => '', getInjection: async () => ({ text: '', ids: [] }), noteUsed: () => {},
  });
  assert.equal(out.code, 'START_FAILED', JSON.stringify(out));
  assert.equal(out.rolledBack, true, '会话没建出来 → 这次领取整体退回');
  assert.equal(await getIssue(dir, '2285'), undefined, '会话没起来就不是真单：空 READY 行不许留在待开工区');
  assert.match(String(out.reason ?? ''), /READY 行已删除/, '回执要说清幻影行怎么处理了');
});
