// #400：TRIAGING（冻结态）下 `set childId=… rebind=true operator=…` 回执说「已更新、已强制接管」，
// 台账却一个字段都没写（status 仍 TRIAGING、childId 仍是旧会话），实现者拿着回执去写副本被写者闸拒。
// 根因：markRunning 把 applyIssuePatch 的守卫结果对象（{ok:false,code,kept,issue,refused}）当台账行
// 交给 bindExisting，后者照报 ok:true。
// 本文件钉三条：① 冻结态只许出两种结果 —— 台账真变了，或明确拒 SET_FIELD_REJECTED（带下一步），
// 不许「回执说已更新、台账没变」；② 回执里的 status 取落盘后那一行（不许把 RUNNING 印成 READY）；
// ③ 正常态（READY）换绑仍然成功（正例）。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAction } from '../lib/tools-concerto-set.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { markChild, unmarkChild } from '../lib/session-roles.js';
import { runCommand } from '../lib/runner.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';

const EXEC = { agent: { id: 'lead' } };

async function makeRepo(id, status = null) {
  const dir = await mkdtemp(join(tmpdir(), 'set-frozen-'));
  // gate: safe cmd 只取本文件写死的子命令（init -q / add . / commit -q -m base），dir 是 mkdtemp 出来的绝对路径且已加引号
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await git('add .');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
  if (status) await upsertIssue(dir, { id, status });
  return dir;
}

function makeDeps() {
  return {
    runCommand,
    resolveIssueDir: (d) => d,
    trackConcertoChild: () => {},
    executorFor: () => ({ liveness: async () => 'alive' }),
  };
}

/**
 * set 只接受能解析出登记的 childId（#191）：夹具按「宿主已经见过的会话」补 host 登记。
 * 登记要带上台账里那份 worktree —— 登记的身份是 (repo, issue)，repo 由 worktree 反推，
 * 只写 repo 不写 worktree 会让同一条单看起来像「别人占着」（lib/session-roles.js:842）。
 */
async function set(dir, deps, id, extra = {}, exec = EXEC) {
  const key = String(extra.childId ?? '').trim();
  if (key) {
    const row = await getIssue(dir, id);
    markChild(key, { role: 'worker', issue: String(id), repo: dir, worktree: row?.worktree });
  }
  return setAction({ deps, args: { id, ...extra }, exec, dir });
}

test('TRIAGING 换绑：回执与台账不许打架（要么真写，要么明确 SET_FIELD_REJECTED）', async () => {
  const dir = await makeRepo('400f1', 'TRIAGING');
  const deps = makeDeps();
  const oldChild = 'cs-400-frozen-1';
  const newChild = 'cs-400-frozen-2';
  try {
    const before = await getIssue(dir, '400f1');
    markChild(oldChild, { role: 'worker', issue: '400f1', repo: dir, worktree: before.worktree });
    await upsertIssue(dir, { id: '400f1', childId: oldChild });
    assert.equal(before.status, 'TRIAGING');

    const out = await set(dir, deps, '400f1', { childId: newChild, rebind: true, operator: 'lead' });
    const after = await getIssue(dir, '400f1');
    const wrote = after.childId === newChild;

    // 唯一不许的形状：回执说已更新/已换绑，台账却没变。
    if (!wrote) {
      assert.equal(out.ok, false, `台账没变时回执不许报成功：${JSON.stringify(out)}`);
      assert.equal(out.code, 'SET_FIELD_REJECTED', JSON.stringify(out));
      assert.match(String(out.report ?? ''), /SET_FIELD_REJECTED/);
      // 拒因必须能照做：先出冻结态，再重发。
      assert.match(String(out.report ?? ''), /triageAction=continue/);
      assert.doesNotMatch(String(out.report ?? ''), /已强制接管|已换绑/);
      assert.equal(after.status, 'TRIAGING', '被拒的那一笔不许动状态');
      assert.equal(after.childId, oldChild);
      assert.equal(after.rebind, undefined);
      assert.equal(after.worktree, before.worktree, '被拒时不许建/换副本');
    } else {
      assert.equal(out.ok, undefined, JSON.stringify(out));
      assert.equal(after.status, 'RUNNING');
    }
  } finally {
    unmarkChild(oldChild, { issue: '400f1' });
    unmarkChild(newChild, { issue: '400f1' });
  }
});

test('出冻结态后同一条换绑照做：triageAction=continue（→READY）再 set childId 成功', async () => {
  const dir = await makeRepo('400f2', 'TRIAGING');
  const deps = makeDeps();
  const oldChild = 'cs-400-exit-1';
  const newChild = 'cs-400-exit-2';
  try {
    const before = await getIssue(dir, '400f2');
    markChild(oldChild, { role: 'worker', issue: '400f2', repo: dir, worktree: before.worktree });
    await upsertIssue(dir, { id: '400f2', childId: oldChild });

    // 分诊是主管决策，只认根会话（test/helpers/root-agent.mjs）。
    const back = await set(dir, deps, '400f2',
      { triageAction: 'continue', triageNote: '按 #400 的修订计划重做' }, { agent: ROOT_AGENT });
    assert.equal(back.ok, undefined, JSON.stringify(back));
    assert.equal((await getIssue(dir, '400f2')).status, 'READY');

    const out = await set(dir, deps, '400f2', { childId: newChild, rebind: true, operator: 'lead' });
    assert.equal(out.ok, undefined, JSON.stringify(out));
    const after = await getIssue(dir, '400f2');
    assert.equal(after.childId, newChild);
    assert.equal(after.status, 'RUNNING');
    assert.equal(after.rebind?.operator, 'lead');
  } finally {
    unmarkChild(oldChild, { issue: '400f2' });
    unmarkChild(newChild, { issue: '400f2' });
  }
});

test('正常态换绑（正例）不受影响：台账真换、真置 RUNNING，回执印的是落盘后的 status', async () => {
  const dir = await makeRepo('400f3');
  const deps = makeDeps();
  const oldChild = 'cs-400-ok-1';
  const newChild = 'cs-400-ok-2';
  try {
    const first = await set(dir, deps, '400f3', { childId: oldChild });
    assert.equal(first.ok, undefined, JSON.stringify(first));
    assert.equal((await getIssue(dir, '400f3')).status, 'RUNNING');

    const out = await set(dir, deps, '400f3', { childId: newChild, rebind: true, operator: 'lead' });
    assert.equal(out.ok, undefined, JSON.stringify(out));
    const after = await getIssue(dir, '400f3');
    assert.equal(after.childId, newChild);
    assert.equal(after.status, 'RUNNING');
    // #400：saved 是 upsert 的返回包时 `saved.status` 恒 undefined —— 回执不许把 RUNNING 印成 READY。
    assert.match(String(out.report ?? ''), /status=RUNNING/, String(out.report));
  } finally {
    unmarkChild(oldChild, { issue: '400f3' });
    unmarkChild(newChild, { issue: '400f3' });
  }
});

// #400 合并 main（#396）后的串联反证：两段守卫按**字段类别**各判各的，同一笔里谁都不放行。
// 删掉 store 的 writeScopeGate 身份判断 ⇒ 第一段变绿；把 isFrozenStatus 换回不判 ⇒ 第二段变绿。
test('写域闸与冻结闸串起来：子会话一笔改 status+write_scope 两段都拒，主管各走各的才落盘', async () => {
  const dir = await makeRepo('400f4', 'TRIAGING');
  const deps = makeDeps();
  // 子会话（会话头是 subagent 派生）：两段守卫都不认它。
  const CHILD = { agent: { id: 'cs-400-chain', session: { header: { id: 'cs-400-chain', parentSession: 'root-400', origin: 'subagent' } } } };
  try {
    // 先由主管给一个基线写域，否则 `[]` → 非空是「收紧」，写域闸按设计放行。
    const base = await set(dir, deps, '400f4', { write_scope: ['lib/**'] }, { agent: ROOT_AGENT });
    assert.notEqual(base.ok, false, JSON.stringify(base));
    const before = await getIssue(dir, '400f4');
    assert.deepEqual(before.write_scope, ['lib/**']);

    const wide = await set(dir, deps, '400f4', { status: 'RUNNING', write_scope: ['**'] }, CHILD);
    const afterWide = await getIssue(dir, '400f4');
    assert.equal(wide.ok, false, `子会话扩写域必须拒：${JSON.stringify(wide)}`);
    assert.equal(wide.code, 'WRITE_SCOPE_IDENTITY_UNKNOWN', JSON.stringify(wide));
    assert.deepEqual(afterWide.write_scope, ['lib/**'], '被拒的写域一个字都不许改');
    assert.equal(afterWide.status, 'TRIAGING', '同一笔里的 status 也不许跟着落');

    // 第二段单独反证：只改 status（不碰写域）也该被冻结闸拦下。
    const exit = await set(dir, deps, '400f4', { status: 'RUNNING' }, CHILD);
    assert.equal(exit.ok, false, `冻结态出边只认主 Agent：${JSON.stringify(exit)}`);
    assert.equal(exit.code, 'REOPEN_APPROVAL_REQUIRED', JSON.stringify(exit));
    assert.equal((await getIssue(dir, '400f4')).status, 'TRIAGING');

    // 主管两段都过：证明两段守卫各看自己的字段类别，没有互相顶掉。
    const mainExit = await set(dir, deps, '400f4', { status: 'RUNNING' }, { agent: ROOT_AGENT });
    assert.notEqual(mainExit.ok, false, JSON.stringify(mainExit));
    assert.equal((await getIssue(dir, '400f4')).status, 'RUNNING');
    // #398：上面那笔是**首次赋值**（盘上三个判据输入全空），主管自己的首次登记按设计不留痕。
    assert.equal((await getIssue(dir, '400f4')).writeScopeAudit, undefined, '#398：首次赋值不留痕');
    // 已有判据范围之后再改，才该留痕（#396 的 writeScopeAudit）——主管放行且记 from/to。
    const widen = await set(dir, deps, '400f4', { write_scope: ['lib/**', 'test/**'] }, { agent: ROOT_AGENT });
    assert.notEqual(widen.ok, false, JSON.stringify(widen));
    const audit = (await getIssue(dir, '400f4')).writeScopeAudit;
    assert.ok(Array.isArray(audit) && audit.length === 1, '主管改写域要留痕（#396 的 writeScopeAudit）');
    assert.deepEqual(audit[0].from, ['lib/**']);
    assert.deepEqual(audit[0].to, ['lib/**', 'test/**']);
  } finally {
    unmarkChild('cs-400-chain', { issue: '400f4' });
  }
});
