/**
 * #416 反证：写者闸必须管住「能落盘的工具」整类，而不是逐个工具手挂。
 *
 * 现场（#414 三审返工）：一个被判「没有写权」的会话 `pwsh` / `code_check` / `edit` 全被拒，
 * `apply_patch` 一次没被拦，直接往副本里落了三个文件的改动 —— 写者闸承诺的「一个副本只有一个写者」
 * 在这条路径上不成立；#353 的「结算后不许再写」同样只钉住了工具的一半。这里钉四件事：
 *   A. 非写者 `apply_patch` → deny + `WRITER_SLOT_TAKEN`，且**文件内容与 mtime 都没变**
 *      （不只看回执文案 —— 文案是闸自己写的，盘才是事实）；
 *   B. 同一个越权动作在 `edit` 与 `apply_patch` 上回同一个码（调用方才能写统一处理）；
 *   C. 已结算会话（墓碑）的 `apply_patch` → `MARK_SETTLED`，与 `edit` 一致；
 *   D. 表外工具（既不是已知写工具、也不在只读表里）同样被写者位挡住（fail-closed），只读工具放行，
 *      写者本人的 `apply_patch` 照常放行。
 *
 * #416 二审又抓出三条「闸装上了但装错了层」，各留一条反证（F/G/H）：
 *   F. 写者位排在内容判据**之前**：表外工具与 shell 带了历史改写命令时，最硬的那条（写者位）先出结论；
 *   G. 副本必须还挂在**实际**的分支上（`git checkout --detach` 之后 base 一字未变，判 base 等于没判）；
 *   H. 写入面要看得见**未提交**的改动（只判 HEAD 会把 apply_patch 落盘未 commit 的现场当成「无改动」）。
 */
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 把 marks.json 落盘目录挪到本进程独占的临时目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createToolGate } from '../lib/concerto-tool-gate.js';
import { markChild, unmarkChild, appendSettledTombstone } from '../lib/session-roles.js';

function gateFor(dir, issues) {
  let handler;
  createToolGate({
    ctx: { on: (name, fn) => { handler = fn; return () => {}; }, get: () => undefined },
    listRepos: () => [{ dir }],
    loadIssues: async () => ({ issues }),
    repoRoots: () => [tmpdir()],
  });
  return handler;
}

/** 一份最小现场：主树 + 副本 `wt/`（里面有一个真文件）+ 台账里写着写者是 `cs-416-owner`。 */
function fixture(issueId, childId = 'cs-416-owner') {
  const dir = mkdtempSync(join(tmpdir(), 'cs-416-gate-'));
  mkdirSync(join(dir, '.Concerto'), { recursive: true });
  const worktree = join(dir, 'wt');
  mkdirSync(join(worktree, 'lib'), { recursive: true });
  const file = join(worktree, 'lib/a.js');
  writeFileSync(file, 'x\n');
  const handler = gateFor(dir, [{ id: issueId, status: 'RUNNING', childId, worktree }]);
  return { dir, worktree, file, handler };
}

/** 闸的返回值：放行时监听器返回 undefined，这里归一成 `{kind:'allow'}`，断言不用区分两种放行形态。 */
const call = (handler, sid, name, args) => handler(
  { name, arguments: args, agent: { session: { header: { id: sid } } } },
  () => ({ kind: 'allow' }),
).then((out) => out ?? { kind: 'allow' });

/** 一段最小合法补丁：`@@` 那几行只是内容，闸只看 `*** Update File:` 的行。 */
const patch = (rel) => `*** Begin Patch\n*** Update File: ${rel}\n@@\n-x\n+y\n*** End Patch`;
const shot = (file) => ({ text: readFileSync(file, 'utf8'), mtimeMs: statSync(file).mtimeMs });

test('#416-A 非写者 apply_patch → deny WRITER_SLOT_TAKEN，文件内容与 mtime 都没变', async () => {
  const { dir, worktree, file, handler } = fixture('41601');
  markChild('cs-416-owner', { role: 'worker', label: 'issue:41601', issue: '41601', worktree, repo: dir });
  markChild('cs-416-intruder', { role: 'worker', label: 'issue:41601', issue: '41601', worktree, repo: dir });
  try {
    const before = shot(file);
    const res = await call(handler, 'cs-416-intruder', 'apply_patch', { input: patch('lib/a.js') });
    assert.equal(res.kind, 'deny', `非写者的 apply_patch 不许过去：${JSON.stringify(res)}`);
    assert.equal(res.info?.code, 'WRITER_SLOT_TAKEN', `要回结构化码：${JSON.stringify(res.info)}`);
    assert.match(res.reason, /cs-416-owner/, '回执要点名当前写者');
    const after = shot(file);
    assert.equal(after.text, before.text, '拒绝之后文件内容不许被改（不是只看回执文案）');
    assert.equal(after.mtimeMs, before.mtimeMs, 'mtime 也不许变（没被写过）');
  } finally {
    unmarkChild('cs-416-intruder', { issue: '41601' });
    unmarkChild('cs-416-owner', { issue: '41601' });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#416-B 同一个越权动作：edit 与 apply_patch 回同一个码（否者调用方没法写统一处理）', async () => {
  const { dir, worktree, handler } = fixture('41602', 'cs-416-owner-b');
  markChild('cs-416-owner-b', { role: 'worker', label: 'issue:41602', issue: '41602', worktree, repo: dir });
  markChild('cs-416-intruder-b', { role: 'worker', label: 'issue:41602', issue: '41602', worktree, repo: dir });
  try {
    const viaPatch = await call(handler, 'cs-416-intruder-b', 'apply_patch', { input: patch('lib/a.js') });
    const viaEdit = await call(handler, 'cs-416-intruder-b', 'edit', { file_path: 'lib/a.js', old_string: 'x', new_string: 'y' });
    assert.equal(viaEdit.info?.code, 'WRITER_SLOT_TAKEN', `edit 的码：${JSON.stringify(viaEdit.info)}`);
    assert.equal(viaPatch.info?.code, viaEdit.info?.code, '两条路径必须同一个码（两条真实输出见测试报告）');
  } finally {
    unmarkChild('cs-416-intruder-b', { issue: '41602' });
    unmarkChild('cs-416-owner-b', { issue: '41602' });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#416-C 已结算会话（墓碑）的 apply_patch → MARK_SETTLED，与 edit 一致', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-416-settled-'));
  mkdirSync(join(dir, '.Concerto'), { recursive: true });
  const sid = '2b6d4c11-4160-4a00-8aaa-416000000001';
  appendSettledTombstone(sid, { issue: '41603', executor: 'fake' });
  try {
    const handler = gateFor(dir, []);
    const viaPatch = await call(handler, sid, 'apply_patch', { input: patch('lib/a.js') });
    const viaEdit = await call(handler, sid, 'edit', { file_path: 'lib/a.js', old_string: 'x', new_string: 'y' });
    assert.equal(viaPatch.kind, 'deny', `结算后的会话不许再补丁写盘：${JSON.stringify(viaPatch)}`);
    assert.equal(viaPatch.info?.code, 'MARK_SETTLED', `要回 MARK_SETTLED：${JSON.stringify(viaPatch.info)}`);
    assert.equal(viaEdit.info?.code, viaPatch.info?.code, '墓碑在两条路径上同一个码');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#416-D 表外工具同样核写者位（fail-closed）；只读工具与写者本人照常放行', async () => {
  const { dir, worktree, handler } = fixture('41604', 'cs-416-owner-d');
  markChild('cs-416-owner-d', { role: 'worker', label: 'issue:41604', issue: '41604', worktree, repo: dir });
  markChild('cs-416-intruder-d', { role: 'worker', label: 'issue:41604', issue: '41604', worktree, repo: dir });
  try {
    // 表外工具 = 下一个「没登记在表里、但能写盘」的口子。受管表按「只读放行、其余全查写权」组织，
    // 所以它不该因为「名字不认识」就被放过去。
    const foreign = await call(handler, 'cs-416-intruder-d', 'mcp__fastsh__run', { cmd: 'echo y > lib/a.js' });
    assert.equal(foreign.kind, 'deny', `表外工具也核写者位：${JSON.stringify(foreign)}`);
    assert.equal(foreign.info?.code, 'WRITER_SLOT_TAKEN');

    const readOnly = await call(handler, 'cs-416-intruder-d', 'read', { file_path: 'lib/a.js' });
    assert.notEqual(readOnly.kind, 'deny', '只读工具不拦（只读表里的放行）');

    const mine = await call(handler, 'cs-416-owner-d', 'apply_patch', { input: patch('lib/a.js') });
    assert.notEqual(mine.kind, 'deny', `写者本人的 apply_patch 照常放行：${JSON.stringify(mine)}`);
  } finally {
    unmarkChild('cs-416-intruder-d', { issue: '41604' });
    unmarkChild('cs-416-owner-d', { issue: '41604' });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#416-E 一条补丁里文档 + 代码：文档那条放行不代表整条放行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-416-multi-'));
  mkdirSync(join(dir, '.Concerto'), { recursive: true });
  const handler = gateFor(dir, [{ id: '41605', status: 'RUNNING', title: '改 lib', write_scope: ['lib/**'] }]);
  try {
    // 未登记会话（主 Agent 形态）：相对/绝对路径都按仓库根解析。
    const docOnly = await call(handler, 'root-41605', 'apply_patch', {
      input: `*** Begin Patch\n*** Update File: ${dir}/docs/note.md\n*** End Patch`,
    });
    assert.notEqual(docOnly.kind, 'deny', `只改文档照旧放行：${JSON.stringify(docOnly)}`);

    // 文档排在前：先放行那一条就出结论的老写法会漏掉后面那条在飞单写域内的代码改动。
    const mixed = await call(handler, 'root-41605', 'apply_patch', {
      input: `*** Begin Patch\n*** Update File: ${dir}/docs/note.md\n*** Update File: ${dir}/lib/a.js\n*** End Patch`,
    });
    assert.equal(mixed.kind, 'deny', `多目标补丁要逐条判：${JSON.stringify(mixed)}`);
    assert.match(mixed.reason, /#41605/, '拒的理由要点名那张在飞单');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 真 git 仓 + 一份真副本（分支 `issue-<id>`）：F/G/H 要判的是实际工作区，糊一个目录不够。 */
function gitFixture(issueId) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-416-git-'));
  mkdirSync(join(dir, '.Concerto'), { recursive: true });
  const g = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  g('config', 'user.email', 'a@b.c');
  g('config', 'user.name', 'a');
  writeFileSync(join(dir, 'seed.txt'), 'x\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  const worktree = join(dir, 'wt');
  g('worktree', 'add', '-q', '-b', `issue-${issueId}`, worktree);
  mkdirSync(join(worktree, 'lib'), { recursive: true });
  writeFileSync(join(worktree, 'lib/a.js'), 'x\n');
  // 提交要落在副本自己的索引上（`git -C <副本>`），别用主树的 `g` —— 那会把 wt 当嵌入仓库 add 进去。
  const inCopy = (...args) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' });
  inCopy('add', '-A');
  inCopy('commit', '-qm', 'copy base');
  return { dir, worktree, file: join(worktree, 'lib/a.js'), g, inCopy };
}

test('#416-F 写者位先判：表外工具与 shell 都先回 WRITER_SLOT_TAKEN，不被 R1c（历史改写）抢答', async () => {
  const { dir, worktree } = fixture('41611', 'cs-416-owner-f');
  markChild('cs-416-owner-f', { role: 'worker', label: 'issue:41611', issue: '41611', worktree, repo: dir });
  markChild('cs-416-intruder-f', { role: 'worker', label: 'issue:41611', issue: '41611', worktree, repo: dir });
  try {
    const handler = gateFor(dir, [{ id: '41611', status: 'RUNNING', childId: 'cs-416-owner-f', worktree }]);
    // 二审现场：`mcp__fastsh__run` 带 `rm -rf <别人的副本>`，回执给的是 R1c（命中 1 条）——
    // 「这个工具不许你碰」比「命令内容命中某条判据」硬，必须它先说。
    const foreign = await call(handler, 'cs-416-intruder-f', 'mcp__fastsh__run', { cmd: `rm -rf ${worktree}` });
    assert.equal(foreign.info?.code, 'WRITER_SLOT_TAKEN', `表外工具先说写者位：${JSON.stringify(foreign)}`);
    const shell = await call(handler, 'cs-416-intruder-f', 'pwsh', { command: 'git reset --hard origin/main' });
    assert.equal(shell.info?.code, 'WRITER_SLOT_TAKEN', `shell 也先说写者位：${JSON.stringify(shell)}`);
    // 反过来：写者本人敲同一条命令，内容判据照旧生效（前移没有把 R1c 吞掉）。
    const mine = await call(handler, 'cs-416-owner-f', 'pwsh', { command: 'git reset --hard origin/main' });
    assert.equal(mine.info?.code, 'HISTORY_REWRITE_IN_COPY', `写者本人的历史改写仍要拒：${JSON.stringify(mine)}`);
  } finally {
    unmarkChild('cs-416-intruder-f', { issue: '41611' });
    unmarkChild('cs-416-owner-f', { issue: '41611' });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#416-G 副本不在自己的分支上（detached）→ 写者本人也拒 COPY_OFF_BRANCH', async () => {
  const { dir, worktree, inCopy } = gitFixture('41612');
  markChild('cs-416-owner-g', { role: 'worker', label: 'issue:41612', issue: '41612', worktree, repo: dir });
  try {
    const handler = gateFor(dir, [{ id: '41612', status: 'RUNNING', childId: 'cs-416-owner-g', worktree }]);
    const before = await call(handler, 'cs-416-owner-g', 'apply_patch', { input: patch('lib/a.js') });
    assert.notEqual(before.kind, 'deny', `前提：挂在自己分支上时写者本人放行（${JSON.stringify(before)}）`);
    // 二审 ②：`base` 是路径字符串，`git checkout <sha>` 改的是 HEAD —— 拿 base 比等于没比。
    inCopy('checkout', '--detach'); // 改的是**副本**的 HEAD，主树不动（二审 ②：判的就是这份实际工作区）
    const detached = await call(handler, 'cs-416-owner-g', 'apply_patch', { input: patch('lib/a.js') });
    assert.equal(detached.kind, 'deny', `detached 的副本不许再写：${JSON.stringify(detached)}`);
    assert.equal(detached.info?.code, 'COPY_OFF_BRANCH');
    assert.match(detached.reason, /issue-41612/, '拒因要给出回自己分支的命令');
    // 回到分支上（新 handler：`readCopyState` 每次调用现读，没有缓存），写权随副本一起恢复。
    inCopy('switch', 'issue-41612');
    const back = await call(gateFor(dir, [{ id: '41612', status: 'RUNNING', childId: 'cs-416-owner-g', worktree }]), 'cs-416-owner-g', 'apply_patch', { input: patch('lib/a.js') });
    assert.notEqual(back.kind, 'deny', `回到分支后照常放行：${JSON.stringify(back)}`);
  } finally {
    unmarkChild('cs-416-owner-g', { issue: '41612' });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#416-H 只判 HEAD 不够：apply_patch 落盘但没 commit 时，非写者照样拒（拒因点名未提交改动）', async () => {
  const { dir, worktree, file } = gitFixture('41613');
  markChild('cs-416-owner-h', { role: 'worker', label: 'issue:41613', issue: '41613', worktree, repo: dir });
  markChild('cs-416-intruder-h', { role: 'worker', label: 'issue:41613', issue: '41613', worktree, repo: dir });
  try {
    const handler = gateFor(dir, [{ id: '41613', status: 'RUNNING', childId: 'cs-416-owner-h', worktree }]);
    const mine = await call(handler, 'cs-416-owner-h', 'apply_patch', { input: patch('lib/a.js') });
    assert.notEqual(mine.kind, 'deny', `前提：写者本人放行：${JSON.stringify(mine)}`);
    // 写者落了盘但没提交（apply_patch 就是这么用的）：HEAD 一点没动，工作区已经不是基线的样子了。
    writeFileSync(file, 'patched by owner\n');
    const before = shot(file);
    const intruder = await call(handler, 'cs-416-intruder-h', 'apply_patch', { input: patch('lib/a.js') });
    assert.equal(intruder.kind, 'deny', `未提交的改动也是改动：${JSON.stringify(intruder)}`);
    assert.equal(intruder.info?.code, 'WRITER_SLOT_TAKEN');
    assert.match(intruder.reason, /未提交改动 1 个（lib\/a\.js）/, `拒因要点名那个没提交的文件：${intruder.reason}`);
    assert.equal(shot(file).text, before.text, '拒绝之后现场不许被动过');
  } finally {
    unmarkChild('cs-416-intruder-h', { issue: '41613' });
    unmarkChild('cs-416-owner-h', { issue: '41613' });
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * #416 ④：命令文本只从 `commandTextOf` 取。`mcp__fastsh__run` 的参数叫 `cmd`，不叫 `command` ——
 * 内联 `String(args.command ?? '')` 会取到空串，写者本人换个口子就跳过 R1b/R1c。
 * 这两条不核写者位（就是写者本人在自己副本里跑），只核命令内容判据有没有看到那条命令。
 */
test('#416-I 写者本人 mcp__fastsh__run {cmd:"npm test"} → FULL_TEST_IN_COPY', async () => {
  const { dir, worktree, handler } = fixture('41614', 'cs-416-owner-i');
  markChild('cs-416-owner-i', { role: 'worker', label: 'issue:41614', issue: '41614', worktree, repo: dir });
  try {
    const res = await call(handler, 'cs-416-owner-i', 'mcp__fastsh__run', { cmd: 'npm test' });
    assert.equal(res.kind, 'deny', `写者本人也不能在副本里跑全量测试：${JSON.stringify(res)}`);
    assert.equal(res.info?.code, 'FULL_TEST_IN_COPY', `命令文本要从 cmd 取到：${JSON.stringify(res.info)}`);
    assert.match(res.reason, /npm test/, '回执要引用命中的那一段');
  } finally {
    unmarkChild('cs-416-owner-i', { issue: '41614' });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#416-J 写者本人 mcp__fastsh__run {cmd:"git -C <副本> reset --hard …"} → HISTORY_REWRITE_IN_COPY', async () => {
  const { dir, worktree, handler } = fixture('41615', 'cs-416-owner-j');
  markChild('cs-416-owner-j', { role: 'worker', label: 'issue:41615', issue: '41615', worktree, repo: dir });
  try {
    const res = await call(handler, 'cs-416-owner-j', 'mcp__fastsh__run', {
      cmd: `git -C ${worktree} reset --hard origin/main`,
    });
    assert.equal(res.kind, 'deny', `副本里不许改已推送的历史：${JSON.stringify(res)}`);
    assert.equal(res.info?.code, 'HISTORY_REWRITE_IN_COPY', `命令文本要从 cmd 取到：${JSON.stringify(res.info)}`);
    assert.match(res.reason, /git reset --hard/, '回执要点名命中的那条命令');
  } finally {
    unmarkChild('cs-416-owner-j', { issue: '41615' });
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * #416 三审 ①：审校/审计会话的登记**带真副本 worktree**（`lib/tools-concerto-dispatch.js:238`）。
 * 所以「角色是 reviewer」不能当成「不用核写者位」—— 那是相对主干的行为回归（main 上回
 * `WRITER_SLOT_TAKEN`）。它唯一该写的目录是自己的草稿副本（主 Agent 从那里读审校报告）。
 */
test('#416-K 审校会话：写实现者的真副本 → WRITER_SLOT_TAKEN（edit / apply_patch 同码）；写自己的草稿 → 放行', async () => {
  const { dir, worktree, handler } = fixture('41616', 'cs-416-owner-k');
  const scratch = join(dir, '.Concerto', 'tmp', 'review-41616');
  mkdirSync(scratch, { recursive: true });
  markChild('cs-416-owner-k', { role: 'worker', label: 'issue:41616', issue: '41616', worktree, repo: dir });
  markChild('cs-416-reviewer-k', { role: 'reviewer', label: 'issue:41616', issue: '41616', worktree, repo: dir, scratch });
  try {
    const viaEdit = await call(handler, 'cs-416-reviewer-k', 'edit', { file_path: join(worktree, 'lib/a.js'), old_string: 'x', new_string: 'y' });
    const viaPatch = await call(handler, 'cs-416-reviewer-k', 'apply_patch', { input: patch(join(worktree, 'lib/a.js')) });
    assert.equal(viaEdit.kind, 'deny', `审校会话不许写实现者的副本：${JSON.stringify(viaEdit)}`);
    assert.equal(viaEdit.info?.code, 'WRITER_SLOT_TAKEN', `要回结构化码：${JSON.stringify(viaEdit.info)}`);
    assert.equal(viaPatch.info?.code, viaEdit.info?.code, 'edit 与 apply_patch 同码');

    const toScratch = await call(handler, 'cs-416-reviewer-k', 'write', { file_path: join(scratch, 'report.md'), content: '# 审校\n' });
    assert.notEqual(toScratch.kind, 'deny', `审校自己的草稿必须能写：${JSON.stringify(toScratch)}`);
  } finally {
    unmarkChild('cs-416-reviewer-k', { issue: '41616' });
    unmarkChild('cs-416-owner-k', { issue: '41616' });
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * #416 三审 ②：二审只判了 detached。`git switch main` / `git switch -c 别人的分支` 之后副本还在
 * 某个分支上，但已经不是 `issue-N` —— 合并闸按分支取改动、审校基线按分支核 sha，同样核不到。
 */
test('#416-L 副本切到别人的分支（不是 detached）→ 写者本人也拒 COPY_OFF_BRANCH', async () => {
  const { dir, worktree, inCopy } = gitFixture('41617');
  markChild('cs-416-owner-l', { role: 'worker', label: 'issue:41617', issue: '41617', worktree, repo: dir });
  try {
    const handler = gateFor(dir, [{ id: '41617', status: 'RUNNING', childId: 'cs-416-owner-l', worktree }]);
    const before = await call(handler, 'cs-416-owner-l', 'apply_patch', { input: patch('lib/a.js') });
    assert.notEqual(before.kind, 'deny', `前提：挂在自己分支上时放行（${JSON.stringify(before)}）`);
    inCopy('switch', '-c', 'someone-elses-branch');
    const moved = await call(handler, 'cs-416-owner-l', 'apply_patch', { input: patch('lib/a.js') });
    assert.equal(moved.kind, 'deny', `分支不对的副本不许再写：${JSON.stringify(moved)}`);
    assert.equal(moved.info?.code, 'COPY_OFF_BRANCH');
    assert.match(moved.reason, /someone-elses-branch/, '拒因要点名实际所在的分支');
    assert.match(moved.reason, /switch issue-41617/, '拒因要给出回自己分支的命令');
  } finally {
    unmarkChild('cs-416-owner-l', { issue: '41617' });
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * #416 五审 ①：`COPY_OFF_BRANCH` 曾把解药本身拦掉。拒因写着「先 `git -C <副本> switch <want>`」，
 * 而那条命令本身又命中同一个判据 —— 写者手上再没有别的动作（换绑要主管、cancel 是关单）。
 */
test('#416-M COPY_OFF_BRANCH 不拦解药：detached 时 `git -C <副本> switch <自己的分支>` 放行，切完写权回来', async () => {
  const { dir, worktree, inCopy } = gitFixture('41618');
  markChild('cs-416-owner-m', { role: 'worker', label: 'issue:41618', issue: '41618', worktree, repo: dir });
  try {
    const handler = gateFor(dir, [{ id: '41618', status: 'RUNNING', childId: 'cs-416-owner-m', worktree }]);
    inCopy('checkout', '--detach');
    const detached = await call(handler, 'cs-416-owner-m', 'apply_patch', { input: patch('lib/a.js') });
    assert.equal(detached.info?.code, 'COPY_OFF_BRANCH', `前提：detached 时写盘仍拒：${JSON.stringify(detached)}`);
    // 解药：拒因点名的那条命令必须能跑（闸只判命令文本，不代跑 —— 真切换由下一步做）。
    const remedy = await call(handler, 'cs-416-owner-m', 'pwsh', { command: `git -C ${worktree} switch issue-41618` });
    assert.notEqual(remedy.kind, 'deny', `解药被自己拦掉了：${JSON.stringify(remedy)}`);
    inCopy('switch', 'issue-41618');
    const back = await call(handler, 'cs-416-owner-m', 'apply_patch', { input: patch('lib/a.js') });
    assert.notEqual(back.kind, 'deny', `切回自己的分支后照常放行：${JSON.stringify(back)}`);
    // 切到**别的**分支不算解药：分支名不同就还是 COPY_OFF_BRANCH（不然「解药」会扩成「任何 git 命令」）。
    inCopy('switch', '-c', 'someone-elses-branch');
    const wrong = await call(handler, 'cs-416-owner-m', 'pwsh', { command: `git -C ${worktree} switch main` });
    assert.equal(wrong.kind, 'deny', `切到别的分支仍拒：${JSON.stringify(wrong)}`);
    assert.equal(wrong.info?.code, 'COPY_OFF_BRANCH');
  } finally {
    unmarkChild('cs-416-owner-m', { issue: '41618' });
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * #416 五审 ②：判不了被说成干净。`readCopyState` 只要 `rev-parse` 成功就返回对象，
 * `status --porcelain` 探针失败时 `dirty` 落成空数组，取证就写「工作区干净」——
 * 把「没判」写成「判过且没事」。这里真把状态探针弄坏（截断索引文件：`rev-parse` 不读索引，`status` 读）。
 */
test('#416-N status 探针失败 → 取证说「判不了」，不许说「工作区干净」', async () => {
  const { dir, worktree } = gitFixture('41619');
  markChild('cs-416-owner-n', { role: 'worker', label: 'issue:41619', issue: '41619', worktree, repo: dir });
  markChild('cs-416-intruder-n', { role: 'worker', label: 'issue:41619', issue: '41619', worktree, repo: dir });
  try {
    const handler = gateFor(dir, [{ id: '41619', status: 'RUNNING', childId: 'cs-416-owner-n', worktree }]);
    // 前提：探针正常时这份干净副本就是被说成「干净」的（对照，证明下面那条差别不是文案巧合）。
    const clean = await call(handler, 'cs-416-intruder-n', 'apply_patch', { input: patch('lib/a.js') });
    assert.equal(clean.info?.code, 'WRITER_SLOT_TAKEN', `前提：非写者被挡：${JSON.stringify(clean)}`);
    assert.match(clean.reason, /工作区干净/, `前提：探针正常时取证说干净：${clean.reason}`);
    // 弄坏 status 探针（索引文件截断）。rev-parse 不读索引 → 状态对象照样拿得到，只有 dirty 这一项判不出。
    const index = resolve(worktree, execFileSync('git', ['-C', worktree, 'rev-parse', '--git-path', 'index'], { encoding: 'utf8' }).trim());
    writeFileSync(index, 'garbage\n');
    const unknown = await call(gateFor(dir, [{ id: '41619', status: 'RUNNING', childId: 'cs-416-owner-n', worktree }]),
      'cs-416-intruder-n', 'apply_patch', { input: patch('lib/a.js') });
    assert.equal(unknown.info?.code, 'WRITER_SLOT_TAKEN', `判据不变，仍是写者位：${JSON.stringify(unknown)}`);
    assert.match(unknown.reason, /工作区状态判不了/, `取证要说判不了：${unknown.reason}`);
    assert.doesNotMatch(unknown.reason, /工作区干净/, `判不了不许说成干净：${unknown.reason}`);
  } finally {
    unmarkChild('cs-416-intruder-n', { issue: '41619' });
    unmarkChild('cs-416-owner-n', { issue: '41619' });
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * #416 五审 ③：审校会话**没有草稿副本**时，它的只读校验（`node --check`）被写成「等写者结算」。
 * 判据保留（没有草稿就没有该它写的目录，fail-closed），回执必须给出能照做的下一步。
 */
test('#416-O 审校会话没有草稿副本 → 拒因说「请由主 Agent 在副本外执行」，不说「等写者结算」', async () => {
  const { dir, worktree, handler } = fixture('41620', 'cs-416-owner-o');
  markChild('cs-416-owner-o', { role: 'worker', label: 'issue:41620', issue: '41620', worktree, repo: dir });
  // 只登记 worktree、不带 scratch：这就是「派单没给草稿」的形态（`lib/tools-concerto-dispatch.js` 的 lead 分支）。
  markChild('cs-416-reviewer-o', { role: 'reviewer', label: 'issue:41620', issue: '41620', worktree, repo: dir });
  try {
    const check = await call(handler, 'cs-416-reviewer-o', 'pwsh', { command: 'node --check lib/a.js' });
    assert.equal(check.kind, 'deny', `没有草稿时碰副本照旧拒（fail-closed）：${JSON.stringify(check)}`);
    assert.equal(check.info?.code, 'WRITER_SLOT_TAKEN');
    assert.match(check.reason, /没有草稿副本，只读校验请由主 Agent 在副本外执行/, `回执要给出能照做的下一步：${check.reason}`);
    assert.doesNotMatch(check.reason, /让写者改/, `别把只读校验说成「等写者结算」：${check.reason}`);
  } finally {
    unmarkChild('cs-416-reviewer-o', { issue: '41620' });
    unmarkChild('cs-416-owner-o', { issue: '41620' });
    rmSync(dir, { recursive: true, force: true });
  }
});
