// #150：名字键是全局键。
//
// `MARKS` / `marks.json` 按同一个字符串存取，而宿主里会话名只在各自 creator 目录内唯一 ——
// 两棵树下的 `writer` / 默认 `agent-1` 是**不同会话**。过去后登记的会静默覆盖先登记者的
// 副本白名单（`markChild` 里 `all[id] = …`），先结算者的 `unmarkChild` 还会抹掉后者。
// 这里钉住：登记不许静默覆盖（`MARK_NAME_TAKEN`），同 issue 重复登记仍幂等，
// 名字命中的放行在证据日志第 8 列留 `name-only`。
//
// 落盘目录经 #147 的 helper 注入到本进程独占的临时目录（`DSH_COORDINATE_DIR`）；
// 不这么做，测试上下文里写盘会被「拒写生产路径」硬闸直接拦掉。
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 让 marks 落盘目录指向本进程独占的临时目录
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { COORDINATE_DIR, childEnv } from './helpers/coordinate-home.mjs';

const { clearMarks, markChild, markOf, unmarkChild, markNameTaken } = await import('../lib/session-roles.js');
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

// #150 三审·高：单号按仓库独立编号，`issue:12` 在两个仓库里是两张单。归属必须带仓库维度，
// 否则两棵树各自的 `issue-12` + 同名 `writer` 会被判成同一张单，后登记直接覆盖前者的副本白名单。
test('跨仓同号：两个仓库各自的 issue-12 + 同名键 writer → 后登记抛 MARK_NAME_TAKEN，先登记者原样', () => {
  const repoA = mkdtempSync(join(tmpdir(), 'cross-repo-a-'));
  const repoB = mkdtempSync(join(tmpdir(), 'cross-repo-b-'));
  const wtA = join(repoA, '.coordinate', 'worktrees', 'issue-12');
  const wtB = join(repoB, '.coordinate', 'worktrees', 'issue-12');
  // 不显式给 repo：仓库根从副本路径回推，钉住回推这条路。
  markChild('writer', { role: 'worker', label: 'issue:12', worktree: wtA });
  assert.equal(markOf('writer')?.repo, repoA.replaceAll('\\', '/').toLowerCase());
  let error;
  try {
    markChild('writer', { role: 'worker', label: 'issue:12', worktree: wtB });
  } catch (e) { error = e; }
  assert.equal(error?.code, 'MARK_NAME_TAKEN', '跨仓同号不是同一张单，必须拦（只比单号会静默覆盖）');
  assert.match(error.message, /issue #12/);
  assert.equal(markOf('writer')?.worktree, wtA, '先登记者原样，没被另一个仓的副本顶掉');
  // 显式 repo（dispatch 那条路没有 worktree 时）同样参与归属。
  unmarkChild('writer', { issue: '12' });
  markChild('writer', { role: 'worker', label: 'issue:12', repo: repoA });
  let explicit;
  try {
    markChild('writer', { role: 'worker', label: 'issue:12', repo: repoB });
  } catch (e) { explicit = e; }
  assert.equal(explicit?.code, 'MARK_NAME_TAKEN', '显式 repo 也必须挡跨仓同号');
});

test('同仓同号换会话（不同名字键）→ 都放行；同键重登记幂等', () => {
  const repo = mkdtempSync(join(tmpdir(), 'same-repo-'));
  const wt = join(repo, '.coordinate', 'worktrees', 'issue-12');
  markChild('bot-old', { role: 'worker', label: 'issue:12', worktree: wt });
  markChild('bot-new', { role: 'worker', label: 'issue:12', worktree: wt });
  markChild('bot-old', { role: 'worker', label: 'issue:12', worktree: wt, writeScope: ['lib/**'] });
  assert.deepEqual(markOf('bot-old')?.writeScope, ['lib/**']);
  assert.equal(markOf('bot-new')?.issue, '12');
  assert.equal(markOf('bot-new')?.repo, repo.replaceAll('\\', '/').toLowerCase());
});

// #150 四审：同一张单被两个写入方各取各的仓库根（`set` 传工作区根、`dispatch` 传子仓目录），
// 若先信调用方传的 repo，就会把同一张单判成两张、把正常重登记误拦成跨仓。
test('同一张单：repo 传子仓目录 vs 工作区根（worktree 回推优先）→ 幂等，不误判跨仓', () => {
  const wt = 'C:/ws/repoA/.coordinate/worktrees/issue-7';
  markChild('writer', { role: 'worker', label: 'issue:7', repo: 'C:/ws/repoA', worktree: wt });
  markChild('writer', { role: 'worker', label: 'issue:7', repo: 'C:/ws', worktree: wt, writeScope: ['lib/**'] });
  assert.equal(markOf('writer')?.repo, 'c:/ws/repoa', '仓库根以 worktree 回推为准，不被调用方的工作区根带偏');
  assert.deepEqual(markOf('writer')?.writeScope, ['lib/**']);
});

test('显式把副本路径当 repo 传（无 worktree）→ 与仓根判同一张单', () => {
  markChild('bot-a', { role: 'worker', label: 'issue:12', repo: 'C:/repoA/.coordinate/worktrees/issue-12' });
  markChild('bot-a', { role: 'worker', label: 'issue:12', repo: 'C:/repoA', writeScope: ['lib/**'] });
  assert.equal(markOf('bot-a')?.repo, 'c:/repoa', '副本路径先剥回仓根再比');
  markChild('bot-b', { role: 'worker', label: 'issue:12', repo: 'C:/repoA' });
  assert.equal(markOf('bot-b')?.repo, 'c:/repoa');
});

// #150 四审·发现 1 的另一半：set 的预检（tools-studio-set 的 markNameTaken）不一定拿得到
// 已解析的仓根，但它手上有台账里的副本路径 —— 有副本路径时以副本为准，工作区根不算跨仓。
test('预检带副本路径、repo 传工作区根 → 同仓同号不误拦；跨仓同号仍拦', () => {
  const wt = 'C:/ws/repoA/.coordinate/worktrees/issue-7';
  markChild('cs-7-abc-1', { role: 'worker', label: 'issue:7', repo: 'C:/ws/repoA', worktree: wt });
  assert.equal(markNameTaken('cs-7-abc-1', { issue: '7', repo: 'C:/ws', worktree: wt }), undefined,
    '副本落在 repoA，工作区根只是调用方的视角，不是另一张单');
  const other = 'C:/ws/repoB/.coordinate/worktrees/issue-7';
  assert.equal(markNameTaken('cs-7-abc-1', { issue: '7', repo: 'C:/ws/repoB', worktree: other })?.code,
    'MARK_NAME_TAKEN', '兄弟仓的同号单仍然是另一张单');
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

  unmarkChild(NAME, { issue: '150' });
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
  const prepared = await prepareIssue({ dir, issue: { id: '960', title: 't', body: '' }, runCommand });
  assert.equal(prepared?.ok, true, `建单失败：${JSON.stringify(prepared)}`);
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
    unmarkChild('bot-a', { issue: '960' });
    unmarkChild('bot-b', { issue: '960' });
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
    unmarkChild('writer', { issue: '150' });
  }
});

// #150 四审·发现 1：dispatch 按子仓目录登记、set 按工作区根登记，同一张单重登记不许被判成跨仓。
test('bindExisting：repoIdentity 与已登记的仓根不同 → 仍按同一张单放行（副本路径为准）', async () => {
  const dir = await makeRepo();
  try {
    const first = await bindExisting({ repoDir: dir, repoIdentity: 'C:/ws-root-view', issueId: '960', sessionId: 'bot-x', runCommand });
    assert.equal(first.ok, true, JSON.stringify(first));
    const again = await bindExisting({ repoDir: dir, repoIdentity: dir, issueId: '960', sessionId: 'bot-x', force: true, runCommand });
    assert.equal(again.ok, true, `重登记被误判成跨仓：${JSON.stringify(again)}`);
    assert.equal(markOf('bot-x')?.repo, dir.replaceAll('\\', '/').toLowerCase(), '登记里的仓根以副本路径为准');
  } finally {
    unmarkChild('bot-x', { issue: '960' });
  }
});

// ---- 落盘并发：读合并写 + 落盘复核（#150 同源缺陷） ----
// 多进程（主 Agent / 各子会话 / 审校）共用一份 marks.json。写盘若拿本进程的内存快照整表覆写，
// 后写者的表里没有别人的键，别人的登记就没了 —— 现场连 `.tmp` 残留都没有，查不出来。
const MARKS_FILE = join(COORDINATE_DIR, 'marks.json');
const SESSION_ROLES_URL = new URL('../lib/session-roles.js', import.meta.url).href;
const readDiskMarks = () => JSON.parse(readFileSync(MARKS_FILE, 'utf8'));

/** 真的另起一个 node 进程登记一个键（不是本进程的 MARKS）。 */
function markInOtherProcess(key, issue) {
  const code = `import(${JSON.stringify(SESSION_ROLES_URL)}).then((m) => {`
    + `m.markChild(${JSON.stringify(key)}, { role: 'worker', label: 'issue:${issue}' }); });`;
  execFileSync(process.execPath, ['-e', code], { env: childEnv(), stdio: 'pipe' });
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
