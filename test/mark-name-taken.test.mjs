// #150：名字键是全局键。
//
// `MARKS` / `marks.json` 按同一个字符串存取，而宿主里会话名只在各自 creator 目录内唯一 ——
// 两棵树下的 `writer` / 默认 `agent-1` 是**不同会话**。过去后登记的会静默覆盖先登记者的
// 副本白名单（`markChild` 里 `all[id] = …`），先结算者的 `unmarkChild` 还会抹掉后者。
// 这里钉住：登记不许静默覆盖（`MARK_NAME_TAKEN`），同 issue 重复登记仍幂等，
// 名字命中的放行在证据日志第 8 列留 `name-only`。
//
// 落盘路径在 `session-roles.js` 加载时从 `homedir()` 算出，所以先把「家」指到本进程
// 独占的临时目录再动态 import —— 否则会写进生产 marks.json（脚本目前没带 #147 的注入 helper）。
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'mark-taken-home-'));
process.env.USERPROFILE = HOME;
process.env.HOME = HOME;

const { clearMarks, markChild, markOf, unmarkChild } = await import('../lib/session-roles.js');
const { createToolGate } = await import('../lib/studio-tool-gate.js');
const { bindExisting, prepareIssue } = await import('../lib/studio-dispatch.js');
const { getIssue, upsertIssue } = await import('../lib/studio-store.js');
const { runCommand } = await import('../lib/runner.js');

beforeEach(() => { clearMarks(); });

const WT_A = 'C:/repo-a/.coordinate/worktrees/issue-150';
const WT_B = 'C:/repo-b/.coordinate/worktrees/issue-150';

test('同一名字键换一个 issue 再登记 → MARK_NAME_TAKEN，原登记不被覆盖', () => {
  markChild('writer', { role: 'worker', label: 'issue:150', worktree: WT_A });
  let error;
  try {
    markChild('writer', { role: 'worker', label: 'issue:151', worktree: WT_A.replace('issue-150', 'issue-151') });
  } catch (e) { error = e; }
  assert.ok(error, '不同 issue 用同一名字键必须抛错，不许静默覆盖');
  assert.equal(error.code, 'MARK_NAME_TAKEN');
  assert.match(error.message, /#150/, '消息要带已有登记的 issue 号');
  assert.match(error.message, /worktrees[\\/]issue-150/, '消息要带已有登记的副本');
  // 原 mark 原样还在：后登记者的副本白名单没有串到先登记者的会话上。
  assert.equal(markOf('writer')?.worktree, WT_A);
  assert.equal(markOf('writer')?.label, 'issue:150');
});

test('同一会话同 issue 重复登记 → 幂等更新，不抛', () => {
  markChild('writer', { role: 'worker', label: 'issue:150', worktree: WT_A, writeScope: ['lib/**'] });
  markChild('writer', { role: 'worker', label: 'issue:150', worktree: WT_A, writeScope: ['test/**'] });
  assert.equal(markOf('writer')?.worktree, WT_A);
  assert.deepEqual(markOf('writer')?.writeScope, ['test/**']);
});

test('markFor 靠名字命中 → 证据日志第 8 列 name-only；靠 id 命中不带', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mark-taken-gate-'));
  mkdirSync(join(dir, '.coordinate'));
  const NAME = 'writer';
  const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  let handler;
  createToolGate({
    ctx: {
      on: (name, fn) => { handler = fn; return () => {}; },
      get: (name) => (name === 'subagents' ? { namesOf: () => ({ self: NAME, creator: 'lead' }) } : undefined),
    },
    listRepos: () => [{ dir }],
    loadIssues: async () => ({ issues: [] }),
    repoRoots: () => [tmpdir()],
  });
  const logLines = () => readFileSync(join(dir, '.coordinate', 'tool-gate.log'), 'utf8')
    .split('\n').filter(Boolean).map((line) => line.split('\t'));
  const agent = { session: { header: { id: UUID } } };
  const run = () => handler({ name: 'write', arguments: { file_path: 'report.md', content: '' }, agent }, () => ({ kind: 'allow' }));

  markChild(NAME, { role: 'worker', label: 'issue:150', worktree: dir });
  await run();
  assert.equal(logLines()[0][6], 'name');
  assert.equal(logLines()[0][7], 'name-only', '靠全局名字键命中的那次必须留痕');

  unmarkChild(NAME);
  markChild(UUID, { role: 'worker', label: 'issue:150', worktree: dir });
  await run();
  assert.equal(logLines()[1][6], 'id');
  assert.equal(logLines()[1][7], '', 'id 命中是自己的登记，不用 name-only');
});

async function makeRepo() {  const dir = await mkdtemp(join(tmpdir(), 'mark-taken-repo-'));
  const git = (cmd) => runCommand(`git -C "${dir}" ${cmd}`, { timeoutMs: 60000 }); // gate: safe dir 是 mkdtempSync 生成的临时仓库绝对路径，cmd 全部是本文件内写死的 git 子命令字面量，无外部输入
  await git('init -q');
  await writeFile(join(dir, 'a.txt'), 'x\n');
  await git('add .');
  await git('-c user.name=t -c user.email=t@t commit -q -m base');
  await prepareIssue({ dir, issue: { id: '960', title: 't', body: '' }, runCommand });
  return dir;
}

test('同 issue 换会话（重派/重绑新名字）→ 仍能登记，不误拦', async () => {
  const dir = await makeRepo();
  try {
    const first = await bindExisting({ repoDir: dir, issueId: '960', sessionId: 'bot-a', runCommand });
    assert.equal(first.ok, true, JSON.stringify(first));
    // 实现者会话死了，换新会话重绑同一张单：名字不同、issue 相同 —— 必须照旧能过。
    const second = await bindExisting({ repoDir: dir, issueId: '960', sessionId: 'bot-b', force: true, runCommand });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal((await getIssue(dir, '960'))?.childId, 'bot-b');
    assert.equal(markOf('bot-b')?.worktree, second.worktree);
  } finally {
    unmarkChild('bot-a');
    unmarkChild('bot-b');
  }
});

test('bindExisting：会话键已被别的 issue 占着 → 拒，账本不写半套 childId', async () => {
  const dir = await makeRepo();
  try {
    markChild('writer', { role: 'worker', label: 'issue:150', worktree: WT_A });
    await upsertIssue(dir, { id: '961' });
    const res = await bindExisting({ repoDir: dir, issueId: '961', sessionId: 'writer', runCommand });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'MARK_NAME_TAKEN');
    assert.equal((await getIssue(dir, '961'))?.childId, undefined, '绑不上就不许留下 childId');
    assert.equal(markOf('writer')?.label, 'issue:150', '原登记仍是 #150 的');
  } finally {
    unmarkChild('writer');
  }
});

// ---- 落盘并发：读合并写 + 落盘复核（#150 同源缺陷） ----
// 多进程（主 Agent / 各子会话 / 审校）共用一份 marks.json。写盘若拿本进程的内存快照整表覆写，
// 后写者的表里没有别人的键，别人的登记就没了 —— 现场连 `.tmp` 残留都没有，查不出来。
const MARKS_FILE = join(HOME, '.dsh', 'coordinate', 'marks.json');
const SESSION_ROLES_URL = new URL('../lib/session-roles.js', import.meta.url).href;
const readDiskMarks = () => JSON.parse(readFileSync(MARKS_FILE, 'utf8'));

/** 真的另起一个 node 进程登记一个键（不是本进程的 MARKS）。 */
function markInOtherProcess(key, issue) {
  const code = `import(${JSON.stringify(SESSION_ROLES_URL)}).then((m) => {`
    + `m.markChild(${JSON.stringify(key)}, { role: 'worker', label: 'issue:${issue}' }); });`;
  execFileSync(process.execPath, ['-e', code], { env: process.env, stdio: 'pipe' });
}

test('进程 A 登记 ka、进程 B 登记 kb → 盘上两个键都在（读合并写，不是整表覆写）', () => {
  markChild('ka', { role: 'worker', label: 'issue:1' });
  markInOtherProcess('kb', 2);
  assert.ok(readDiskMarks().ka && readDiskMarks().kb, 'B 的登记把 A 冲掉了');
  // A 再登记一次（它的内存里没有 kb）：落盘必须是「盘上现状 + 自己这一键」，kb 不许消失。
  markChild('ka', { role: 'worker', label: 'issue:1', writeScope: ['lib/**'] });
  const disk = readDiskMarks();
  assert.deepEqual(disk.ka.writeScope, ['lib/**'], '本次的键要写进去');
  assert.ok(disk.kb, '别人的键不许被整表覆写冲掉');
});

test('判重看盘上现状：别的进程登记的键，本进程（干净 MARKS）也拦得住', () => {
  markInOtherProcess('writer', 9001);
  let error;
  try {
    markChild('writer', { role: 'worker', label: 'issue:9002' });
  } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_NAME_TAKEN', '只判内存会放过跨进程的占用');
  assert.match(error.message, /#9001/);
});
