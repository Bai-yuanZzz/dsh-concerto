// #178：手动派单（自己 `subagent` 起会话 + `code_op set childId=`）必须让该单进 RUNNING。
// 并发闸 runningCount 只数 RUNNING（lib/concerto-dispatch-decide.js:276；#221 起两道闸改数活写者，
// 台账仍要写 RUNNING 才看得见这单）—— 绑定只写 childId、
// 不动状态，闸就看不见这个真写者，上限形同虚设（#177 在飞、台账仍 READY，第三个写者照放）。
// 反证：把 bindExisting 里的状态写入删掉，本文件第一条用例必须红。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAction } from '../lib/tools-concerto-set.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { loadIssues, getIssue, upsertIssue } from '../lib/concerto-store.js';
import { runningCount, MAX_GROUPS } from '../lib/concerto-dispatch-decide.js';
import { startNew, recordLedger } from '../lib/concerto-dispatch-send.js';
import { markRunning } from '../lib/concerto-dispatch-bind.js';
import { unmarkChild, markChild, markOf } from '../lib/session-roles.js';
import { runCommand } from '../lib/runner.js';

const EXEC = { agent: { id: 'lead' } };

async function makeRepo(ids) {
  const dir = await mkdtemp(join(tmpdir(), 'set-child-running-'));
  // gate: safe cmd 只取本文件写死的子命令，dir 是 mkdtemp 出来的绝对路径且已加引号
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await git('add .');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  for (const id of ids) await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
  return dir;
}

const deps = {
  runCommand,
  resolveIssueDir: (d) => d,
  trackConcertoChild: () => {},
  executorFor: () => null,
};

// #191：set 只接受「已经能解析出登记」的 childId（外部会话走 adopt=true）。本文件测的是
// 写者位/状态机，不是登记本身 —— 夹具按「宿主（dispatch）已经见过这个会话」补一条 host 登记。
const set = async (dir, id, extra = {}) => {
  const key = String(extra.childId ?? '').trim();
  if (key && !markOf(key)) markChild(key, { role: 'worker', issue: String(id), repo: dir });
  return setAction({ deps, args: { id, ...extra }, exec: EXEC, dir });
};

test('set childId → 该单 RUNNING，runningCount 数得到它', async () => {
  const dir = await makeRepo(['980']);
  try {
    assert.equal((await getIssue(dir, '980')).status, 'READY', '前提：备单后是 READY');
    const out = await set(dir, '980', { childId: 'cs-178-w1' });
    assert.equal(out.ok, undefined, JSON.stringify(out));
    assert.match(out.report, /status=RUNNING/);
    assert.match(out.report, /台账置 RUNNING/);

    const row = await getIssue(dir, '980');
    assert.equal(row.status, 'RUNNING', JSON.stringify(row));
    assert.equal(row.childId, 'cs-178-w1');
    assert.equal(runningCount((await loadIssues(dir)).issues), 1);
  } finally {
    unmarkChild('cs-178-w1', { issue: '980' });
  }
});

test('#190 REVIEW 单换绑 → 台账仍 REVIEW（不踢出待合并区），回执点名', async () => {
  const dir = await makeRepo(['986']);
  try {
    // 排队状态：已写完、等合并。换绑写者（原会话结算后换人继续整改）不能把它踢出待合并区。
    // #191：写 childId 前先得能解析出登记 —— 老写者先登记（finally 里对称撤掉）。
    markChild('cs-190-old', { role: 'worker', issue: '986', repo: dir });
    await upsertIssue(dir, { id: '986', status: 'REVIEW', childId: 'cs-190-old' });
    const out = await set(dir, '986', { childId: 'cs-190-new', rebind: true, operator: 'ops-li' });
    assert.equal(out.ok, undefined, JSON.stringify(out));
    assert.match(out.report, /台账保持 REVIEW/);

    const row = await getIssue(dir, '986');
    assert.equal(row.status, 'REVIEW', '排队中的单不许被换绑降级成 RUNNING');
    assert.equal(row.childId, 'cs-190-new', '换绑本身照常落盘');
    assert.equal(row.rebind?.operator, 'ops-li');
    assert.equal(runningCount((await loadIssues(dir)).issues), 0, '待合并区的单不该被数成写者');
  } finally {
    unmarkChild('cs-190-old', { issue: '986' });
    unmarkChild('cs-190-new', { issue: '986' });
  }
});

test('#190 dispatch 起会话失败但会话已建出（START_FAILED 收尾）→ 排队中的 REVIEW 不降级', async () => {
  const dir = await makeRepo(['987']);
  try {
    await upsertIssue(dir, { id: '987', status: 'REVIEW' });
    const issues = (await loadIssues(dir)).issues;
    const out = await startNew({
      issueId: '987', wantRole: 'worker', outgoing: '干活', promptPrefix: '', promptAnchor: '',
      // 执行器「把会话建出来」再抛：异常上带回真实 childId ⇒ 走 START_FAILED 的落账收尾。
      ex: {
        kind: 'dsh',
        start: async (spec) => {
          const err = new Error('boom after create');
          err.childId = spec.childId;
          throw err;
        },
      },
      dir, issues, ledgerRow: issues.find((it) => it.id === '987'),
      runCommand, maxGroups: MAX_GROUPS, capsWarnings: [],
      makeWorkspace: async () => ({ ok: true, worktree: dir }),
      knowledgeFor: () => '', getInjection: async () => ({ text: '', ids: [] }), noteUsed: () => {},
    });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'START_FAILED');
    assert.match(out.reason, /台账保持 REVIEW/, '失败收尾也必须点名状态没被降级');
    const row = await getIssue(dir, '987');
    assert.equal(row.status, 'REVIEW', '排队中的单不许被失败收尾降级成 RUNNING');
    assert.equal(row.childId, out.childId, 'childId 照常落账（重派要能复用这条会话）');
  } finally {
    const row = await getIssue(dir, '987');
    if (row?.childId) unmarkChild(row.childId, { issue: '987' });
  }
});

test('#190 recordLedger（worker 落账）→ 排队中的 REVIEW 不降级，回执透出 reviewKept', async () => {
  const dir = await makeRepo(['988']);
  try {
    await upsertIssue(dir, { id: '988', status: 'REVIEW' });
    const known = await getIssue(dir, '988');
    const out = await recordLedger({
      dir, issueId: '988', issue: { id: '988', folders: ['lib'] }, known,
      childId: 'cs-190-ledger', mode: 'create', role: 'worker',
      folders: ['lib'], tags: [], worktree: known.worktree, pendingCommit: null, declaredCaps: [],
      // #396：落账会写 write_scope，那是判据范围 —— 以主 Agent（根会话）身份派单才允许。
      agent: { id: 'root-scr', session: { header: { id: 'root-scr', parentSession: null, origin: 'user' } } },
    });
    assert.equal(out.reviewKept, true, '落账守卫保住 REVIEW 时要透出，回执才不谎报 RUNNING');
    const row = await getIssue(dir, '988');
    assert.equal(row.status, 'REVIEW', '排队中的单不许被落账降级成 RUNNING');
    assert.equal(row.childId, 'cs-190-ledger', '工位记录照常落盘');
    assert.equal(row.role, 'worker');
    assert.ok(Array.isArray(row.sessionLog) && row.sessionLog.length === 1, '会话流水照常落盘');
  } finally {
    unmarkChild('cs-190-ledger', { issue: '988' });
  }
});

test('#190 markRunning 的队列分支：调用方塞进 extra 的 status:RUNNING 也要被剥掉', async () => {
  const dir = await makeRepo(['989']);
  try {
    await upsertIssue(dir, { id: '989', status: 'REVIEW' });
    const queued = await getIssue(dir, '989');
    // 守卫若只信 extra 的顺序，`{ childId, status:'RUNNING' }` 会当场绕过它 —— 队列里的状态不由调用方决定。
    const out = await markRunning(dir, '989', { childId: 'cs-190-strip', status: 'RUNNING' }, queued);
    assert.equal(out.status, 'review');
    const row = await getIssue(dir, '989');
    assert.equal(row.status, 'REVIEW', '队列分支必须剥掉调用方传的 status');
    assert.equal(row.childId, 'cs-190-strip', '其余字段照常落盘');
  } finally {
    unmarkChild('cs-190-strip', { issue: '989' });
  }
});

test('只写 progress / report 不会把单拖进 RUNNING', async () => {
  const dir = await makeRepo(['981']);
  await set(dir, '981', { progress: '只追加进度' });
  assert.equal((await getIssue(dir, '981')).status, 'READY', 'progress 是纯记录，不动状态');
  await set(dir, '981', { report: '#981 纯报告' });
  assert.equal((await getIssue(dir, '981')).status, 'READY', 'report 是纯记录，不动状态');
});

test('手动登满上限后，新派单被 TOO_MANY_GROUPS 拒', async () => {
  const dir = await makeRepo(['982', '983', '984']);
  try {
    // 三条都走手动路径（set childId）——正是它以前不被计数的那条路。
    await set(dir, '982', { childId: 'cs-178-a' });
    await set(dir, '983', { childId: 'cs-178-b' });
    const issues = (await loadIssues(dir)).issues;
    assert.equal(runningCount(issues), MAX_GROUPS, '两个手动绑定的写者都要被数进来');

    const rejected = await startNew({
      issueId: '984', wantRole: 'worker', outgoing: '做活', promptPrefix: '', promptAnchor: '',
      ex: { start: async () => { throw new Error('满额时不该起子会话'); } },
      dir, issues, maxGroups: MAX_GROUPS, runCommand,
      capsWarnings: [],
      makeWorkspace: async () => ({ ok: true, worktree: dir }),
      knowledgeFor: () => '', getInjection: async () => ({ text: '' }), noteUsed: () => {},
    });
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, 'TOO_MANY_GROUPS');
    assert.match(rejected.reason, /#982/);
    assert.match(rejected.reason, /#983/);
  } finally {
    unmarkChild('cs-178-a', { issue: '982' });
    unmarkChild('cs-178-b', { issue: '983' });
  }
});

test('已落地的单绑定后状态被守卫保住，回执点名不静默', async () => {
  const dir = await makeRepo(['985']);
  try {
    // 合并窗口：status 还是 REVIEW、mergeCommit 已记 —— store 的单调性守卫不许打回 RUNNING。
    await upsertIssue(dir, { id: '985', status: 'REVIEW', mergeCommit: 'abc1234' });
    const out = await set(dir, '985', { childId: 'cs-178-landed' });
    assert.equal(out.ok, undefined, JSON.stringify(out));
    assert.match(out.report, /status 未改（仍是 REVIEW：该单已落地/);
    const row = await getIssue(dir, '985');
    assert.equal(row.status, 'REVIEW', '落地单不许回退');
    assert.equal(row.childId, 'cs-178-landed', '绑定本身照常落盘');
  } finally {
    unmarkChild('cs-178-landed', { issue: '985' });
  }
});
test('#228 set 把 RUNNING 打回 READY 被单调性守卫拒：报告照写、回执点名出口', async () => {
  const dir = await makeRepo(['992']);
  try {
    markChild('cs-228-run', { role: 'worker', issue: '992', repo: dir });
    await upsertIssue(dir, { id: '992', status: 'RUNNING', childId: 'cs-228-run' });
    const out = await set(dir, '992', { status: 'READY', report: '#992 报告' });
    assert.equal(out.ok, undefined, JSON.stringify(out));
    assert.match(out.report, /status 未改（守卫 ISSUE_STATUS_REGRESSION：该单还在跑（RUNNING）/);
    assert.match(out.report, /force: true/, '回执要给真正的出口');
    const row = await getIssue(dir, '992');
    assert.equal(row.status, 'RUNNING', '还在跑的单不许被 set 打回待开工区');
    assert.equal(row.childId, 'cs-228-run', '写者位不动');
    assert.equal(row.report, '#992 报告', '同批其它字段照常落盘');
  } finally {
    unmarkChild('cs-228-run', { issue: '992' });
  }
});
test('#191 同一次 set 里显式 status:REVIEW + childId → 别把刚写下的 REVIEW 盖回 RUNNING', async () => {
  // 判据要读「本次写完之后」的行（saved），不是函数入口的 prev 快照：READY 单上
  // `set {status:REVIEW, childId}` 以前会落成 {status:RUNNING, childId}，等待合并的单被踢回在飞。
  const dir = await mkdtemp(join(tmpdir(), 'set-child-running-nogit-'));
  try {
    await upsertIssue(dir, { id: '990', status: 'READY' });
    const out = await set(dir, '990', { status: 'REVIEW', childId: 'cs-191-rev' });
    assert.equal(out.ok, undefined, JSON.stringify(out));
    assert.match(out.report, /status=REVIEW/);
    const row = await getIssue(dir, '990');
    assert.equal(row.status, 'REVIEW', '同一次 set 写下的 REVIEW 不许被 childId 那笔增量写盖掉');
    assert.equal(row.childId, 'cs-191-rev');
  } finally {
    unmarkChild('cs-191-rev', { issue: '990' });
  }
});

test('#191 备单不许把排队中的 REVIEW 重开成 READY', async () => {
  const dir = await makeRepo(['991']);
  await upsertIssue(dir, { id: '991', status: 'REVIEW' });
  const out = await prepareIssue({ dir, issue: { id: '991', title: 't', body: '' }, runCommand });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal((await getIssue(dir, '991')).status, 'REVIEW', '备单不是取消：重开会把单踢出待合并区');
});
