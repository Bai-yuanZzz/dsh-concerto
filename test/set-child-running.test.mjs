// #178：手动派单（自己 `subagent` 起会话 + `code_op set childId=`）必须让该单进 RUNNING。
// 并发闸 runningCount 只数 RUNNING（lib/studio-dispatch-decide.js:155）—— 绑定只写 childId、
// 不动状态，闸就看不见这个真写者，上限形同虚设（#177 在飞、台账仍 READY，第三个写者照放）。
// 反证：把 bindExisting 里的状态写入删掉，本文件第一条用例必须红。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAction } from '../lib/tools-studio-set.js';
import { prepareIssue } from '../lib/studio-dispatch.js';
import { loadIssues, getIssue, upsertIssue } from '../lib/studio-store.js';
import { runningCount, MAX_GROUPS } from '../lib/studio-dispatch-decide.js';
import { startNew } from '../lib/studio-dispatch-send.js';
import { unmarkChild } from '../lib/session-roles.js';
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
  trackStudioChild: () => {},
  executorFor: () => null,
};

const set = (dir, id, extra = {}) => setAction({ deps, args: { id, ...extra }, exec: EXEC, dir });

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
