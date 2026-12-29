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
 */
import './helpers/coordinate-home.mjs'; // 必须第一行：#147 把 marks.json 落盘目录挪到本进程独占的临时目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
