// #221：并发闸（TOO_MANY_GROUPS）按**活写者**数名额，不按台账 status 字符串。
//
// 事故形态（#219/#220 实证）：上游 429 秒死的会话没有结算路径，台账一直停在 RUNNING；
// 按 status 数等于让两句尸体永久占住 maxGroups 名额 —— 15:49 重派 #219 被
// `TOO_MANY_GROUPS（在飞的单已有 2 个：#219、#220）` 拒，只能人工 rebind 腾位。
//
// 判活只问 classify()（唯一入口）。三态 → 名额：LIVE 1 / DEAD 0 / UNKNOWN 1（缺失不能当死）。
// 反证：把 startNew 的名额计数改回「数 status 字符串」（= rows.length）→ 本文件第一条用例必须红。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startNew } from '../lib/studio-dispatch-send.js';
import { MAX_GROUPS, probeWriterSlots } from '../lib/studio-dispatch-decide.js';
import { prepareIssue } from '../lib/studio-dispatch.js';
import { getIssue, upsertIssue } from '../lib/studio-store.js';
import { markChild, unmarkChild } from '../lib/session-roles.js';
import { runCommand } from '../lib/runner.js';

async function makeRepo(ids) {
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-live-writers-'));
  // gate: safe cmd 只取本文件写死的子命令；dir 是 mkdtemp 出来的绝对路径且已加引号
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 });
  await git('init -q');
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await git('add .');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  for (const id of ids) await prepareIssue({ dir, issue: { id, title: 't', body: '' }, runCommand });
  return dir;
}

/** 分钟前（ISO）：年龄按「单的派单/写入时刻」算，不按当前时间差算成 0。 */
const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();

/**
 * 一单「在飞」：status=RUNNING + childId + sessionLog（年龄来源）。
 * #191：台账 childId 必须能解析出登记，否则 upsertIssue 抛 CHILD_ID_UNRESOLVED —— 夹具先登记。
 */
async function inFlight(dir, id, childId, { minutes = 2, role = 'worker' } = {}) {
  markChild(childId, { role, issue: String(id), repo: dir, parentId: 'lead-221' });
  await upsertIssue(dir, {
    id: String(id), status: 'RUNNING', childId, role,
    sessionLog: [{ id: childId, role, mode: 'create', at: minutesAgo(minutes) }],
  });
  return childId;
}

/** 假执行器：judgement 表 = 真执行器 isolate 掉之后剩下的三态，别的都不参与本单判据。 */
const exWith = (verdicts) => ({
  kind: 'dsh',
  liveness: async (key) => verdicts[key] ?? 'unknown',
  start: async ({ childId }) => ({ childId }),
});

/** 派第三单（create 分支），走到哪一步由用例断言。 */
async function dispatchThird({ dir, issues, ex, issueId }) {
  return startNew({
    issueId: String(issueId), wantRole: 'worker', outgoing: '做活', promptPrefix: '', promptAnchor: '',
    ex, signal: undefined, route: null, dir, issues, ledgerRow: {}, parentId: 'lead-221',
    runCommand, maxGroups: MAX_GROUPS, capsWarnings: [],
    makeWorkspace: async () => ({ ok: true, worktree: (await getIssue(dir, String(issueId))).worktree }),
    knowledgeFor: () => '', getInjection: async () => ({ text: '', ids: [] }), noteUsed: () => {},
  });
}

/** 在飞快照：真实派单喂给闸的就是 loadIssues 读出来的整行（年龄取自这一行的 sessionLog）。 */
const snapshot = (dir, ids) => Promise.all(ids.map((id) => getIssue(dir, id)));

test('#221 两单在飞：LIVE + DEAD → 第三单必须派得出去（DEAD 不占名额，status 不动）', async () => {
  const dir = await makeRepo(['901', '902', '903']);
  const live = await inFlight(dir, '901', 'cs-221-live-1', { minutes: 2 });
  const dead = await inFlight(dir, '902', 'cs-221-dead-1', { minutes: 21 });
  try {
    const issues = await snapshot(dir, ['901', '902']);
    const out = await dispatchThird({ dir, issues, ex: exWith({ [live]: 'alive', [dead]: 'dead' }), issueId: '903' });

    assert.notEqual(out.ok, false, `DEAD 不该占名额：${JSON.stringify(out)}`);
    assert.ok(out.childId, JSON.stringify(out));
    // 放行路径也要说清：那句尸体不占名额了，但台账状态没被动过（结算/人工的事）。
    assert.match(String(out.writerNote ?? ''), /未计入在飞/, '回执要明说死写者没计入在飞');
    assert.match(String(out.writerNote ?? ''), /#902 DEAD\(21m/, '死写者要逐单带三态与年龄');
    assert.equal((await getIssue(dir, '902')).status, 'RUNNING', '计数不许悄悄改台账 status');
  } finally {
    unmarkChild(live, { issue: '901' });
    unmarkChild(dead, { issue: '902' });
    const third = await getIssue(dir, '903');
    if (third?.childId) unmarkChild(third.childId, { issue: '903' });
  }
});

test('#221 两单都 LIVE → 拒，且回执逐单带三态与年龄', async () => {
  const dir = await makeRepo(['911', '912', '913']);
  const a = await inFlight(dir, '911', 'cs-221-live-2', { minutes: 2 });
  const b = await inFlight(dir, '912', 'cs-221-live-3', { minutes: 21 });
  try {
    const issues = await snapshot(dir, ['911', '912']);
    const out = await dispatchThird({ dir, issues, ex: exWith({ [a]: 'alive', [b]: 'alive' }), issueId: '913' });

    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'TOO_MANY_GROUPS');
    // 人能据此决定「等它跑完」还是「它早死了、去腾位」——所以逐单三态 + 年龄，不只一个总数。
    assert.match(out.reason, /#911 LIVE\(2m\)/, out.reason);
    assert.match(out.reason, /#912 LIVE\(21m\)/, out.reason);
  } finally {
    unmarkChild(a, { issue: '911' });
    unmarkChild(b, { issue: '912' });
  }
});

test('#221 一单 LIVE、一单 UNKNOWN → 拒（判不了按占用算），回执点名按占用处理', async () => {
  const dir = await makeRepo(['921', '922', '923']);
  const live = await inFlight(dir, '921', 'cs-221-live-4', { minutes: 3 });
  const unknown = await inFlight(dir, '922', 'cs-221-unknown-1', { minutes: 11 });
  try {
    const issues = await snapshot(dir, ['921', '922']);
    const out = await dispatchThird({ dir, issues, ex: exWith({ [live]: 'alive', [unknown]: 'unknown' }), issueId: '923' });

    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'TOO_MANY_GROUPS');
    assert.match(out.reason, /#922 UNKNOWN\(11m/, out.reason);
    assert.match(out.reason, /判不出死活，按占用处理/, out.reason);
  } finally {
    unmarkChild(live, { issue: '921' });
    unmarkChild(unknown, { issue: '922' });
  }
});

test('#221 判活只走 classify()：probeWriterSlots 的三态与年龄都是现场算的，缺 childId 按占用算', async () => {
  const dir = await makeRepo(['931', '932']);
  try {
    // 没有 childId 的 RUNNING 行：没有可判的对象 → UNKNOWN → 占名额（不许当死释放）。
    const slots = await probeWriterSlots({
      ex: exWith({}), dir, parentId: 'lead-221',
      issues: [
        { id: '931', status: 'RUNNING', childId: '', updatedAt: minutesAgo(5) },
        { id: '932', status: 'RUNNING', role: 'reviewer', childId: 'cs-221-reviewer' },
        { id: '933', status: 'READY', childId: 'cs-221-ready' },
      ],
    });
    assert.equal(slots.rows.length, 1, '审校/审计与 READY 单不进 worker 名额');
    assert.equal(slots.rows[0].state, 'UNKNOWN');
    assert.equal(slots.occupied, 1, 'UNKNOWN 占名额（缺失不能当死亡证据）');
    assert.equal(slots.dead.length, 0);
  } finally {
    /* 本用例不写 childId，无需撤登记 */
  }
});
