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
import { startNew } from '../lib/studio-dispatch-send.js';
import { prepareIssue } from '../lib/studio-dispatch.js';
import { getIssue } from '../lib/studio-store.js';
import { markOf, unmarkChild, markChild } from '../lib/session-roles.js';
import { createToolGate } from '../lib/studio-tool-gate.js';
import { buildBouncePrompt } from '../lib/studio-review-bounce.js';
import { rulesAudit, loadRules, removeRule, rulesPath } from '../lib/studio-rules.js';
import { ensureFactoryRules } from '../lib/studio-factory-rules.js';
import { setAction } from '../lib/tools-studio-set.js';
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

/** 先占住写者位：走人工入口（set childId），拿到真 worktree。 */
async function occupy(dir, id, childId) {
  const deps = {
    runCommand,
    resolveIssueDir: (d) => d,
    trackStudioChild: () => {},
    executorFor: () => ({ liveness: async () => 'alive' }),
  };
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
    kind: 'review', issueId: '182', worktree: 'C:/repo/.coordinate/worktrees/issue-182',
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
  const mig = ensureFactoryRules(ws);
  assert.ok(mig.added > 0, '出厂规则应先落盘');
  assert.equal(rulesAudit(ws).ok, true, '库写的文件必须带戳');
  assert.equal(JSON.parse(await readFile(rulesPath(ws), 'utf8'))._writer, 'studio-rules');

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
  const removed = removeRule(ws, factoryRule.id);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(rulesAudit(ws).ok, true, '库写入重新落戳');
  assert.ok(loadRules(ws).disabledFactoryRules.includes(String(factoryRule.factoryId)),
    '删出厂规则必须记 disabledFactoryRules（旁路漏的正是这一笔）');
});
