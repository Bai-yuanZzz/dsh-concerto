// #161 闸失败证据落账：TEST_FAILED / TEST_UNVERIFIED 必须把 exitCode + 输出尾部写进台账；
// 自动合并失败时 reviewNote 必须保留整段 reason（不许 split('\n')[0] 把证据截掉）。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mergeWorkspace as rawMergeWorkspace } from '../lib/concerto-dispatch.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });
import { autoMergeAfterPass } from '../lib/index.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { gitDouble } from './git-double.mjs';

const BOOM = 'boom: 1 failing';

function setupRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-gate-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, 'wt');
  mkdirSync(wt, { recursive: true });
  // 合并目标有 test 脚本 → 测试闸会跑；副本脚本为空不改写 → stages=目标原文。
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }));
  writeFileSync(join(wt, 'package.json'), JSON.stringify({ scripts: {} }));
  return { dir, wt };
}

// #211：替身按命令作答（不再「git 开头一律 exit 0」），未知命令直接抛错。见 test/git-double.mjs。
// 这些夹具里测试命令一律假红 —— 那正是本文件要验的证据通道。
const NPM_BOOM = { code: 1, stdout: BOOM, stderr: '' };

const PASS_REVIEW = { verdict: 'PASS', by: 'r1', at: new Date().toISOString() };

test('TEST_FAILED 落账带 exitCode 与输出尾部（证据通道：recordGate extra）', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = { id: '161a', worktree: wt, write_scope: ['**'], review: PASS_REVIEW, status: 'REVIEW' };
  const res = await mergeWorkspace({ issue, dir, runCommand: gitDouble({ dir, issueId: '161a', npmTest: NPM_BOOM }), skipAudit: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'TEST_FAILED');
  const stored = await getIssue(dir, '161a');
  assert.equal(stored?.gate?.code, 'TEST_FAILED');
  assert.equal(stored?.gate?.exitCode, 1, 'exitCode 必须落账');
  assert.ok(String(stored?.gate?.outputTail ?? '').includes(BOOM), '输出尾部必须落账');
});

test('自动合并失败时 reviewNote 保留整段 reason（不许 split 首行丢证据）', async (t) => {
  const { dir, wt } = setupRepo(t);
  await upsertIssue(dir, { id: '161b', worktree: wt, write_scope: ['**'], review: PASS_REVIEW, status: 'REVIEW' });
  const res = await autoMergeAfterPass({ dir, issueId: '161b', runCommand: gitDouble({ dir, issueId: '161b', npmTest: NPM_BOOM }) });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'TEST_FAILED');
  const stored = await getIssue(dir, '161b');
  assert.ok(String(stored?.reviewNote ?? '').includes(BOOM), 'reviewNote 必须含输出尾部');
});

const FAIL_LINE = '✖ REAL FAILURE LINE AT END';

// ── #217：合并闸留痕要带 tableSource（判据用的是哪份归因表）──
// 同一棵副本在宿主进程内与子进程里能给出相反 verdict（#196 实证 6 条假红），账本里必须查得到「谁判的」。
const cliJson = (obj) => ({ code: 0, stdout: JSON.stringify(obj), stderr: '' });

test('#217：合并成功 → 回执与 issue.gate（含 trace）都带 tableSource', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = { id: '217a', worktree: wt, write_scope: ['**'], review: PASS_REVIEW, status: 'REVIEW' };
  const audit = cliJson({ verdict: 'PASS', hits: [], warnings: [], tableSource: 'tree:deadbeef', protectedCore: { error: '', hits: [], weakened: [] } });
  const res = await mergeWorkspace({ issue, dir, runCommand: gitDouble({ dir, issueId: '217a', audit }) });
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.tableSource, 'tree:deadbeef', '回执要原样带出表源');
  const stored = await getIssue(dir, '217a');
  assert.equal(stored?.gate?.tableSource, 'tree:deadbeef', 'issue.gate 要记表源');
  const row = (stored?.gate?.trace ?? []).find((x) => x.gate === 'constraints');
  assert.ok(String(row?.why ?? '').includes('表源=tree:deadbeef'), `trace 里也要说清表源：${JSON.stringify(row)}`);
});

test('#217：判据 FAIL 拒绝 → 回执 constraints 与 issue.gate 都带 tableSource', async (t) => {
  const { dir, wt } = setupRepo(t);
  const issue = { id: '217b', worktree: wt, write_scope: ['**'], review: PASS_REVIEW, status: 'REVIEW' };
  const audit = cliJson({
    verdict: 'FAIL',
    hits: [{ id: 'blame-code-mapped', level: 'FAIL', path: 'lib/a.js', evidence: 'X 未登记' }],
    warnings: [],
    report: 'VERDICT: FAIL',
    tableSource: 'host:2026-01-01T00:00:00.000Z',
    protectedCore: { error: '', hits: [], weakened: [] },
  });
  const res = await mergeWorkspace({ issue, dir, runCommand: gitDouble({ dir, issueId: '217b', audit }) });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CONSTRAINT_FAILED');
  assert.equal(res.constraints?.tableSource, 'host:2026-01-01T00:00:00.000Z', '拒绝回执要带表源');
  const stored = await getIssue(dir, '217b');
  assert.equal(stored?.gate?.code, 'CONSTRAINT_FAILED');
  assert.equal(stored?.gate?.tableSource, 'host:2026-01-01T00:00:00.000Z', '账本里查得到用的是宿主表');
});// 3000+ 字符的「全过」行在前，失败行在最后 —— tail 语义（保尾）才能留下它。
const LONG_STDOUT = `${Array.from({ length: 100 }, (_, i) => `✔ case ${i} passed`).join('\n')}\n${FAIL_LINE}`;

test('长输出：outputTail 结束于失败行、reviewNote 含失败行与首行摘要（截断方向必须保尾）', async (t) => {
  const { dir, wt } = setupRepo(t);
  await upsertIssue(dir, { id: '161c', worktree: wt, write_scope: ['**'], review: PASS_REVIEW, status: 'REVIEW' });
  const res = await autoMergeAfterPass({ dir, issueId: '161c', runCommand: gitDouble({ dir, issueId: '161c', npmTest: { code: 1, stdout: LONG_STDOUT, stderr: '' } }) });
  assert.equal(res.code, 'TEST_FAILED');
  const stored = await getIssue(dir, '161c');
  const tailOut = String(stored?.gate?.outputTail ?? '');
  assert.ok(tailOut.endsWith(FAIL_LINE), `outputTail 必须结束于失败行，实际结尾：${JSON.stringify(tailOut.slice(-80))}`);
  assert.ok(!tailOut.startsWith('✔ case 0 passed'), 'outputTail 不许从头截（那是头不是尾）');
  const note = String(stored?.reviewNote ?? '');
  assert.ok(note.includes(FAIL_LINE), 'reviewNote 必须含失败行');
  assert.ok(note.includes('自动合并未执行（TEST_FAILED）'), 'reviewNote 必须含首行摘要');
  assert.ok(note.includes('…（中间省略）'), '中间必须有省略标记（首行+尾部保尾）');
});
