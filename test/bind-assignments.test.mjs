// #64：bindAssignments 消费者 + 标题前缀约定。
// 钉住：无 botharness → UNAVAILABLE（不伪造成功）、五种标题前缀都识别、
// 正文提到 #N 不算、dryRun 不绑、绑定时把 repoDir/sessionId 如实转给 scheduler.bind。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../lib/tools.js';
import { createScheduler } from '../lib/concerto-scheduler.js';
import { createScheduling } from '../lib/concerto-scheduling.js';

function makeTools({ scheduler, botSlug = 'b1', ctx }) {
  return createTools({
    workDir: () => '/repo',
    // 消费侧拿到的就是 #269 的归一包装（lib/index.js 在接线处包一层）。
    getScheduler: () => (scheduler ? createScheduling({ scheduler }) : null),
    config: { botSlug },
    ctx,
  });
}

test('没有 botharness / 调度器 → UNAVAILABLE，不伪造成功', async () => {
  const { opRegistry } = makeTools({ scheduler: null });
  const res = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'UNAVAILABLE');
  assert.match(res.text, /UNAVAILABLE/);
});

test('拿不到 botSlug 且 botharness 不报 bot 列表 → NO_BOT_SLUG', async () => {
  const core = { listAssignments: () => [] };
  const scheduler = createScheduler({ kind: 'botharness', ctx: { get: () => core }, dispatch: { bindExisting: () => ({ ok: true }) } });
  const { opRegistry } = makeTools({ scheduler, botSlug: '' });
  const res = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(res.ok, false);
  assert.equal(res.data?.code, 'NO_BOT_SLUG');
});

test('bot 列表走 core.registry.list()，取 slug 后逐 bot discover', async () => {
  const asked = [];
  const core = {
    registry: { list: () => [{ slug: 'tech-lead' }] },
    listAssignments: (slug) => { asked.push(slug); return []; },
  };
  const scheduler = createScheduler({ kind: 'botharness', ctx: { get: () => core }, dispatch: { bindExisting: () => ({ ok: true }) } });
  const { opRegistry } = makeTools({ scheduler, botSlug: '', ctx: { get: (k) => (k === 'botharness' ? core : undefined) } });
  const res = await opRegistry.run('bindAssignments', { dryRun: true }, { dir: '/repo', exec: {} });
  assert.notEqual(res.data?.code, 'NO_BOT_SLUG', res.text);
  assert.deepEqual(asked, ['tech-lead']);
});

test('discover 五种标题前缀都识别；正文提到 #N 不算', async () => {
  const core = {
    listAssignments: (slug) => (slug === 'b1' ? [
      { sessionId: 's1', title: 'issue #11 空格井号' },
      { sessionId: 's2', title: 'issue:12 冒号' },
      { sessionId: 's3', title: '[issue:13] 方括号' },
      { sessionId: 's4', title: '[#14] 方括号井号' },
      { sessionId: 's5', title: '#15 纯井号' },
      { sessionId: 's6', title: '闲聊里提到 #16 但不在开头' },
      { sessionId: 's7', title: '[issue:17] 归档', archivedAt: 'x' },
    ] : []),
    runtime: {},
  };
  const scheduler = createScheduler({ kind: 'botharness', ctx: { get: () => core }, dispatch: { bindExisting: () => ({ ok: true }) } });
  const { opRegistry } = makeTools({ scheduler });
  const res = await opRegistry.run('bindAssignments', { dryRun: true }, { dir: '/repo', exec: {} });
  assert.equal(res.ok, true, res.text);
  assert.deepEqual(res.data.bound, 0);
  assert.equal(res.data.found, 5);
  assert.deepEqual(res.data.skipped, []);
  for (const n of [11, 12, 13, 14, 15]) assert.match(res.text, new RegExp(`#${n} ←`));
  assert.doesNotMatch(res.text, /#16 ←/);
  assert.doesNotMatch(res.text, /#17 ←/);
});

test('dryRun 不绑；正式绑定把 repoDir + sessionId 转给 scheduler.bind', async () => {
  const binds = [];
  const scheduler = {
    capabilities: () => ({ discover: true, bind: true }),
    discover: () => [
      { sessionId: 's1', issueId: 21, title: 'issue #21' },
      { sessionId: 's2', issueId: 22, title: '#22' },
    ],
    bind: async (issue, sessionId) => {
      binds.push({ issue, sessionId });
      return sessionId === 's2'
        ? { ok: false, code: 'CHILD_CONFLICT', reason: '已绑别的会话' }
        : { ok: true, reused: true, worktree: '/repo/.Concerto/worktrees/issue-21' };
    },
  };
  const { opRegistry } = makeTools({ scheduler });

  const dry = await opRegistry.run('bindAssignments', { dryRun: true }, { dir: '/repo', exec: {} });
  assert.equal(dry.ok, true);
  assert.equal(binds.length, 0, 'dryRun 不调用 bind');

  const real = await opRegistry.run('bindAssignments', {}, { dir: '/repo', exec: {} });
  assert.equal(real.ok, true);
  assert.equal(real.data.found, 2);
  assert.equal(real.data.bound, 1);
  assert.deepEqual(real.data.skipped, [{ issueId: 22, sessionId: 's2', reason: 'CHILD_CONFLICT' }]);
  assert.deepEqual(binds[0], { issue: { id: 21, repoDir: '/repo' }, sessionId: 's1' });
  assert.match(real.text, /汇总：发现 2 \/ 已绑 1 \/ 跳过 1/);
});
