/**
 * #137：手动 code_merge 与自动合并必须共用同一把进程内锁，且台账快照在锁内读。
 *
 * 根因现场：自动合并走 withMergeLock，手动 code_merge 完全没拿锁 —— 一条在拆副本、
 * 一条还在主工作树的合并树上跑 npm test（#189 前是副本里）。以及 mergeWorkspace 进来时读一次台账、之后跑 60s
 * 量级闸，期间并发落地已把 mergeCommit/DONE 写进台账。
 *
 * 这里真建仓、真合并，不 mock git；锁的行为用「排队期间改台账」来观测。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue, commitWorktreePending } from '../lib/concerto-dispatch.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { buildMergeTool } from '../lib/tools-merge.js';
import { withMergeLock } from '../lib/concerto-merge-lock.js';
import { canonicalKey } from '../lib/path-canonical.js';
import * as pluginRoot from '../lib/index.js';

const ID = '9101';
const WAIT_ID = '9102';

async function makeRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-merge-lock-${tag}-`));
  // gate: safe dir 是 mkdtempSync 现建的临时目录
  const init = await runCommand(['git', 'init', '-q', '-b', 'main', dir], { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  // gate: safe dir 是 mkdtempSync 现建的临时目录
  // #358：夹具里的 git 一律 argv（shell:false，省一次 cmd.exe）；字符串形态已被下面的 assert 挡死。
  const git = (args) => {
    assert(Array.isArray(args), 'git 只接 argv 数组：字符串形状要过 shell，正是本单要拆掉的东西');
    return runCommand(['git', '-C', dir, ...args], { cwd: dir, timeoutMs: 60000 });
  };
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(['add', '-A']);
  const commit = await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  assert.equal(commit.code, 0, `base commit 失败：${commit.stderr}`);
  return dir;
}

/** 建一个能真的合回主干的单：副本里有改动 + 审校 PASS。 */
async function preparedIssue(dir, id) {
  const prepared = await prepareIssue({ dir, issue: { id, title: `t${id}`, folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  mkdirSync(join(prepared.worktree, 'src'), { recursive: true });
  writeFileSync(join(prepared.worktree, 'src', 'a.txt'), `CHANGED-${id}\n`);
  assert.equal((await commitWorktreePending(prepared.worktree, id, runCommand)).ok, true);
  await stampReviewStart(dir, id); // 夹具没有真派单，起点按副本现 HEAD 手记
  assert.equal((await recordReview(dir, id, { verdict: 'PASS', by: 'rv-137', byRole: 'reviewer' })).ok, true);
  return prepared;
}

test('锁：同根（大小写/尾斜杠不同）串行执行，且 index.js 的 re-export 是同一个函数', async () => {
  assert.equal(pluginRoot.withMergeLock, withMergeLock, 'index.js 必须 re-export 同一个实现，不许有第二份');

  const dir = mkdtempSync(join(tmpdir(), 'cs-lock-key-'));
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  try {
    const first = withMergeLock(dir, async () => { order.push('a-start'); await gate; order.push('a-end'); });
    // 同一个根，换个写法（多一层 .、win32 下大小写）也必须排到同一条队上
    const alt = process.platform === 'win32' ? `${dir}\\.` : join(dir, '.');
    const second = withMergeLock(alt, async () => { order.push('b-start'); });    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, ['a-start'], '前一个没释放，后一个不许开始');
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ['a-start', 'a-end', 'b-start']);
  } finally {
    release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('锁：仓根与 .Concerto/worktrees/<id> 必须是同一把锁（否则手动路径仍绕开自动合并）', async () => {
  // lettersRoot 对两种入参返回两种分隔符（根：existsSync 循环 → `\`；副本：正则 cut → `/`），
  // 键不归一就会开出两条队，而手动 code_merge 的 dir 取自会话 cwd —— 在副本里发起正是副本路径。
  // 夹具故意**不**建 `.git`/`.Concerto`（#408 现场）：它测的正是「仓根还不是工作区边界」这条形状 ——
  // TEMP 挂在用户目录下，祖先那条 `.Concerto` 不许被当成这个目录的工作区根。
  const dir = mkdtempSync(join(tmpdir(), 'cs-lock-wt-'));
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  try {
    const first = withMergeLock(dir, async () => { order.push('root-start'); await gate; order.push('root-end'); });
    const second = withMergeLock(join(dir, '.Concerto', 'worktrees', 'issue-1'), async () => { order.push('wt-start'); });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, ['root-start'], '副本路径没排到仓根那条队上 → 同一棵副本会被两条路同时动');
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ['root-start', 'root-end', 'wt-start']);
  } finally {
    release();
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 8.3 短名（`CSLOCK~1`）：8.3 生成被关掉的盘/机器上造不出来，返回 null（那种机器上这条形态跳过）。
 * 前 6 位按 Win32 的生成规则猜，猜完用 `canonicalKey` 验回同一个物理目录 —— 猜不中就是 null，不会假绿。
 */
function shortForm(dir) {
  if (process.platform !== 'win32') return null;
  const parent = dirname(dir);
  const base = basename(dir);
  const stems = new Set([base.slice(0, 6), base.replace(/[^A-Za-z0-9]/gu, '').slice(0, 6)]);
  for (const stem of stems) {
    for (let n = 1; n <= 9; n += 1) {
      const cand = join(parent, `${stem.toUpperCase()}~${n}`);
      if (!existsSync(cand)) continue;
      if (canonicalKey(cand) === canonicalKey(dir)) return cand;
    }
  }
  return null;
}

test('锁：同一目录的多种写法（长名/短名/正斜杠/`..` 绕一圈）必须是同一把锁', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-lock-forms-'));
  mkdirSync(join(dir, 'sub'), { recursive: true });
  const win = process.platform === 'win32';
  const forms = [
    ['长名', dir],
    ['正斜杠+尾斜杠', `${dir.replace(/\\/g, '/')}/`],
    ['`..` 绕一圈', `${join(dir, 'sub')}${sep}..`],
    ...(win ? [['扩展长度前缀', `\\\\?\\${dir}`], ['大小写另一种写法', dir.toUpperCase()]] : []),
  ];
  const short = shortForm(dir);
  if (short) forms.push(['8.3 短名', short]);
  else t.diagnostic('8.3 短名造不出来（该盘关了 8.3 生成），这条形态本机跳过');
  // 先证明这几种写法**字面确实不同**：否则下面的串行断言什么也没验到。
  assert.equal(new Set(forms.map(([, p]) => p)).size, forms.length, `写法去重后不足：${JSON.stringify(forms)}`);

  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  try {
    const held = withMergeLock(forms[0][1], async () => { order.push(forms[0][0]); await gate; order.push('release'); });
    const waiting = forms.slice(1).map(([label, p]) => withMergeLock(p, async () => { order.push(label); }));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, [forms[0][0]], `同一个目录换了写法就没排到同一条队上（键没归一）：${JSON.stringify(order)}`);
    release();
    await Promise.all([held, ...waiting]);
    assert.deepEqual(order, [forms[0][0], 'release', ...forms.slice(1).map(([label]) => label)]);
  } finally {
    release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('code_merge：排队期间写的台账必须在锁内被读到（快照不是进门前那次读）', async () => {
  const dir = await makeRepo('snapshot');
  const tool = buildMergeTool({ workDir: () => dir, runCommand });
  let release;
  const gate = new Promise((r) => { release = r; });
  try {
    const holding = withMergeLock(dir, () => gate);
    const merging = tool.execute({ id: WAIT_ID, action: 'merge' }, { agent: null });
    await new Promise((r) => setImmediate(r));
    // 锁还没放：此时台账里根本没有这条单。若 getIssue 在锁外读，结果会是 NO_ISSUE。
    assert.equal(await getIssue(dir, WAIT_ID), undefined);
    await upsertIssue(dir, { id: WAIT_ID, title: 'late', status: 'REVIEW', review: { verdict: 'PASS', by: 't' } });
    release();
    await holding;
    const res = await merging;
    assert.notEqual(res.code, 'NO_ISSUE', `锁内读不到新写的台账：${JSON.stringify(res)}`);
    assert.equal(res.code, 'NO_WORKSPACE', JSON.stringify(res));
  } finally {
    release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('code_merge：包进锁之后真合并照常走通（转 DONE、副本已拆）', async () => {
  const dir = await makeRepo('e2e');
  const tool = buildMergeTool({ workDir: () => dir, runCommand });
  try {
    const prepared = await preparedIssue(dir, ID);
    const res = await tool.execute({ id: ID, action: 'merge' }, { agent: null });
    assert.equal(res.ok, true, JSON.stringify(res));
    const row = await getIssue(dir, ID);
    assert.equal(row.status, 'DONE');
    assert.match(String(row.mergeCommit), /^[0-9a-f]{7,40}$/);
    // 不过 shell、不拼模板：路径来自 prepareIssue，是本文件刚建的临时目录（#135 同款 argv 写法）
    const list = await runCommand(['git', '-C', dir, 'worktree', 'list', '--porcelain'], { cwd: dir, timeoutMs: 30000 });
    assert.equal(String(list.stdout).includes(prepared.worktree), false, '副本确实已摘掉');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
