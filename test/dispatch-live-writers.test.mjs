// #221：并发闸（TOO_MANY_GROUPS）按**活写者**数名额，不按台账 status 字符串。
//
// 事故形态（#219/#220 实证）：上游 429 秒死的会话没有结算路径，台账一直停在 RUNNING；
// 按 status 数等于让两句尸体永久占住 maxGroups 名额 —— 15:49 重派 #219 被
// `TOO_MANY_GROUPS（在飞的单已有 2 个：#219、#220）` 拒，只能人工 rebind 腾位。
//
// 判活只问 classify()（唯一入口）。四态（#224）→ 名额：LIVE 1 / RESUMABLE 1 / DEAD 0 / UNKNOWN 1（缺失不能当死）。
// #224：DSH 的 DEAD 还要「有结算式结束记录」才成立 —— 尸体夹具必须带真会话日志（`withSettledSession`）。
// 反证：把 startNew 的名额计数改回「数 status 字符串」（= rows.length）→ 本文件第一条用例必须红。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { startNew } from '../lib/concerto-dispatch-send.js';
import { MAX_GROUPS, probeWriterSlots } from '../lib/concerto-dispatch-decide.js';
import { DSH_SESSION_FILE } from '../lib/session-classify.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, saveQueue, upsertIssue } from '../lib/concerto-store.js';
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

/**
 * #224：DSH 的 `dead` 只是「没在跑」的主证，DEAD 还要有结算式结束记录才成立 ——
 * 尸体夹具必须留下真会话日志（`<DSH_HOME>/sessions/<ws>/<sid>/session.v4.jsonl.zstd`），
 * 否则状态降成 UNKNOWN，占名额但不换绑。
 */
async function withSettledSession(sid, fn) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-home-'));
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const at = join(home, 'sessions', 'ws-1', sid);
  mkdirSync(at, { recursive: true });
  const lines = [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];
  writeFileSync(join(at, DSH_SESSION_FILE), zstdCompressSync(Buffer.from(lines.map((item) => JSON.stringify(item)).join('\n') + '\n')));
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
}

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
    await withSettledSession(dead, async () => {
      const issues = await snapshot(dir, ['901', '902']);
      const out = await dispatchThird({ dir, issues, ex: exWith({ [live]: 'alive', [dead]: 'dead' }), issueId: '903' });

      assert.notEqual(out.ok, false, `DEAD 不该占名额：${JSON.stringify(out)}`);
      assert.ok(out.childId, JSON.stringify(out));
      // 放行路径也要说清：那句尸体不占名额了，但台账状态没被动过（结算/人工的事）。
      assert.match(String(out.writerNote ?? ''), /未计入在飞/, '回执要明说死写者没计入在飞');
      assert.match(String(out.writerNote ?? ''), /#902 DEAD\(21m/, '死写者要逐单带三态与年龄');
      assert.equal((await getIssue(dir, '902')).status, 'RUNNING', '计数不许悄悄改台账 status');
    });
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

// ── #222：同一类洞的第三处 —— 备单闸（prepareIssue 的 REPO_QUEUED）也按活写者数，不按 status。
// #221 只改了派单闸（TOO_MANY_GROUPS）与派单路径的 queue 闸，备单路径漏在外面：
// 一句 429 秒死的尸体就能让整仓备不出新单，重派被拒、备单也被拒，只能人工 rebind 腾位。
// 反证：把 prepareIssue 的判定改回 `runningCount(issues) >= 1`（数 status）→ 下面第一条必须红。

/** 队列仓库：备单路径的串行闸只在这里面生效。 */
async function queuedRepo(ids) {
  const dir = await makeRepo(ids);
  await saveQueue(dir, true);
  return dir;
}

const prepareNew = (dir, id, extra = {}) => prepareIssue({
  dir, issue: { id, title: 't', body: '' }, runCommand, ...extra,
});

test('#222 队列仓库：一具可证 DEAD 的尸体不挡备单（旧实现数 status 会永久卡死）', async () => {
  const dir = await queuedRepo(['961', '962']);
  const dead = await inFlight(dir, '961', 'cs-222-dead-1', { minutes: 21 });
  try {
    await withSettledSession(dead, async () => {
      const out = await prepareNew(dir, '962', { ex: exWith({ [dead]: 'dead' }), parentId: 'lead-222' });

      assert.equal(out.ok, true, `DEAD 不该挡备单：${JSON.stringify(out)}`);
      // 放行也要说清：尸体没计入在飞、但台账状态没被动过。
      assert.match(String(out.writerNote ?? ''), /未计入在飞/, '回执要明说死写者没计入在飞');
      assert.match(String(out.writerNote ?? ''), /#961 DEAD\(21m/, '死写者要逐单带三态与年龄');
      assert.equal((await getIssue(dir, '961')).status, 'RUNNING', '备单不许顺手改尸体 status');
    });
  } finally {
    unmarkChild(dead, { issue: '961' });
    await saveQueue(dir, false);
    const second = await getIssue(dir, '962');
    if (second?.childId) unmarkChild(second.childId, { issue: '962' });
  }
});

test('#222 队列仓库：LIVE + UNKNOWN → 拒 REPO_QUEUED，回执逐单带三态与年龄', async () => {
  const dir = await queuedRepo(['971', '972']);
  const live = await inFlight(dir, '971', 'cs-222-live-1', { minutes: 2 });
  const unknown = await inFlight(dir, '972', 'cs-222-unknown-1', { minutes: 11 });
  try {
    const out = await prepareNew(dir, '973', {
      ex: exWith({ [live]: 'alive', [unknown]: 'unknown' }), parentId: 'lead-222',
    });

    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'REPO_QUEUED');
    // 人能据此决定「等它跑完」还是「它早死了、去腾位」——所以逐单三态 + 年龄，不只一个总数。
    assert.match(out.reason, /#971 LIVE\(2m\)/, out.reason);
    assert.match(out.reason, /#972 UNKNOWN\(11m/, out.reason);
    assert.match(out.reason, /判不出死活，按占用处理/, out.reason);
  } finally {
    unmarkChild(live, { issue: '971' });
    unmarkChild(unknown, { issue: '972' });
    await saveQueue(dir, false);
  }
});

test('#222 没拿到执行器时不许退化成数 status：一律 UNKNOWN 按占用拒，并明说没有执行器', async () => {
  const dir = await queuedRepo(['981']);
  const row = await inFlight(dir, '981', 'cs-222-unknown-2', { minutes: 4 });
  try {
    // 故意不给 ex：台账行是 RUNNING，旧实现在这条路径上也「恰好」拒 —— 这里锚的是口径不是结果，
    // 回执必须说「UNKNOWN / 没拿到执行器」，不许把 status 当判活证据。
    const out = await prepareNew(dir, '982');

    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.code, 'REPO_QUEUED');
    assert.match(out.reason, /#981 UNKNOWN\(4m/, out.reason);
    assert.match(out.reason, /没拿到执行器/, out.reason);
  } finally {
    unmarkChild(row, { issue: '981' });
    await saveQueue(dir, false);
  }
});
