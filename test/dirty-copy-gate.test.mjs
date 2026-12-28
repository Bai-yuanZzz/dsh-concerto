/**
 * #138：合并收尾不许替副本所有者提交快照（会扫走正在写的中间态）。
 *
 * 根因两层：① 合并路径 `git add -A && commit` 把此刻的中间态落成正式提交；
 * ② 快照时机无握手（所有者可能正写到一半）。
 * 主修：副本工作区有未提交改动 → code_merge 直接拒（DIRTY_COPY），不 add/commit/reset。
 * 兜底：commitWorktreePending 只提交写域（write_scope / folders 派生）+ declaredDeletes 的路径，
 * 域外改动整体拒（COMMIT_OUT_OF_SCOPE）。
 *
 * 全部真建仓、真 git，不 mock。
 */
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue, commitWorktreePending, mergeWorkspace as rawMergeWorkspace } from '../lib/concerto-dispatch.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { LEDGER_LOCK_FILE, getIssue } from '../lib/concerto-store.js';
import { buildMergeTool } from '../lib/tools-merge.js';

async function makeRepo(tag) {
  const dir = mkdtempSync(join(tmpdir(), `cs-dirty-copy-${tag}-`));
  // gate: safe dir 是 mkdtempSync 现建的临时目录
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  // gate: safe dir 是 mkdtempSync 现建的临时目录、双引号包裹；args 只接收本文件里写死的 git 子命令字面量，不接外部输入
  const git = (args) => runCommand(`git -C "${dir}" ${args}`, { cwd: dir, timeoutMs: 60000 });
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git('add -A');
  const commit = await git('-c user.name=t -c user.email=t@t commit -q -m base');
  assert.equal(commit.code, 0, `base commit 失败：${commit.stderr}`);
  return { dir, git };
}

/** 建单 + 副本里落一个已提交的写域内改动 + 审校 PASS（合并闸的前置都齐了）。 */
async function preparedIssue(dir, id) {
  const prepared = await prepareIssue({ dir, issue: { id, title: `t${id}`, folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  mkdirSync(join(prepared.worktree, 'src'), { recursive: true });
  writeFileSync(join(prepared.worktree, 'src', 'a.txt'), `COMMITTED-${id}\n`);
  const row = await getIssue(dir, id);
  const committed = await commitWorktreePending(prepared.worktree, id, runCommand, row);
  assert.equal(committed.ok, true, JSON.stringify(committed));
  assert.equal(committed.committed, true, '写域内改动应提交成 commit');
  await stampReviewStart(dir, id); // 夹具没有真派单，起点按副本现 HEAD 手记
  const review = await recordReview(dir, id, { verdict: 'PASS', by: 'rv-138', byRole: 'reviewer' });
  assert.equal(review.ok, true, JSON.stringify(review));
  return prepared;
}

test('① 副本有未提交改动 → code_merge 回 DIRTY_COPY：不提交、主干 HEAD 未变、台账未 DONE、副本仍在', async () => {
  const { dir, git } = await makeRepo('merge');
  const id = '9201';
  try {
    const prepared = await preparedIssue(dir, id);
    const headBefore = String((await git('rev-parse HEAD')).stdout).trim();
    const countBefore = String((await git('rev-list --count HEAD')).stdout).trim();

    // 所有者正在写：中间态只落工作区，不提交
    writeFileSync(join(prepared.worktree, 'src', 'a.txt'), 'HALF-WRITTEN\n');

    const tool = buildMergeTool({ workDir: () => dir, runCommand });
    const res = await tool.execute({ id, action: 'merge' }, { agent: null });
    assert.equal(res.ok, false, '脏副本不许合并');
    assert.equal(res.code, 'DIRTY_COPY', `拒因：${JSON.stringify(res)}`);
    assert.match(res.report, /src[/\\]a\.txt|未提交改动/, '回执列出待提交文件');
    assert.match(res.report, /先在副本里提交/, '回执给出「先提交再合并」的下一步');

    assert.equal(String((await git('rev-parse HEAD')).stdout).trim(), headBefore, '主干 HEAD 未变');
    assert.equal(String((await git('rev-list --count HEAD')).stdout).trim(), countBefore, '主干没有多出提交');
    const row = await getIssue(dir, id);
    assert.notEqual(row.status, 'DONE', '台账未转 DONE');
    assert.equal(row.gate?.code, 'DIRTY_COPY', '闸码落盘（#92 归因要读它）');
    assert.ok(existsSync(prepared.worktree), '副本仍在（改动是现场，不许拆）');
    // 合并闸没替所有者提交：中间态还在工作区，没变成 commit
    // gate: safe prepared.worktree 是 prepareIssue 在 mkdtemp 下自建的副本路径、双引号包裹；其余是常量参数
    const st = await runCommand(`git -C "${prepared.worktree}" status --porcelain -uall`, { cwd: prepared.worktree, timeoutMs: 30000 });
    assert.match(String(st.stdout ?? ''), /src[/\\]a\.txt/, '中间态仍留在工作区');
    // gate: safe 同上：prepared.worktree 是 mkdtemp 下的自建副本路径、双引号包裹；log 参数是常量
    const subject = String((await runCommand(`git -C "${prepared.worktree}" log --format=%s -n 2`, { cwd: prepared.worktree, timeoutMs: 30000 })).stdout);
    assert.equal(/HALF-WRITTEN/.test(subject), false, '没有把中间态落成提交');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('② 写域外改动 → commitWorktreePending 拒提交（COMMIT_OUT_OF_SCOPE）并列出该文件；域内仍可提交', async () => {
  const { dir } = await makeRepo('scope');
  const id = '9202';
  try {
    const prepared = await prepareIssue({ dir, issue: { id, title: 't', folders: ['src'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    mkdirSync(join(prepared.worktree, 'src'), { recursive: true });
    writeFileSync(join(prepared.worktree, 'src', 'a.txt'), 'IN-SCOPE\n');
    writeFileSync(join(prepared.worktree, 'stray.txt'), 'OUT-OF-SCOPE\n');

    const row = await getIssue(dir, id);
    assert.deepEqual(row.write_scope, ['src/**'], '前提：写域来自 folders');
    const refused = await commitWorktreePending(prepared.worktree, id, runCommand, row);
    assert.equal(refused.ok, false, `域外改动不许提交：${JSON.stringify(refused)}`);
    assert.equal(refused.code, 'COMMIT_OUT_OF_SCOPE');
    assert.deepEqual(refused.files, ['stray.txt'], '回执列出域外文件');
    assert.match(refused.reason, /写域/, '回执说明写域');
    // 整体拒：域内那个也没被偷偷提交（不留半个 commit）
    // gate: safe 同上：prepared.worktree 是 mkdtemp 下的自建副本路径、双引号包裹；status 参数是常量
    const st1 = await runCommand(`git -C "${prepared.worktree}" status --porcelain -uall`, { cwd: prepared.worktree, timeoutMs: 30000 });
    assert.match(String(st1.stdout ?? ''), /src[/\\]a\.txt/, '域内改动还在工作区');
    assert.match(String(st1.stdout ?? ''), /stray\.txt/, '域外改动还在工作区');

    // 域外清掉后，域内照常提交
    rmSync(join(prepared.worktree, 'stray.txt'), { force: true });
    const ok = await commitWorktreePending(prepared.worktree, id, runCommand, row);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.committed, true);
    // gate: safe 同上：prepared.worktree 是 mkdtemp 下的自建副本路径、双引号包裹；status 参数是常量
    const st2 = await runCommand(`git -C "${prepared.worktree}" status --porcelain -uall`, { cwd: prepared.worktree, timeoutMs: 30000 });
    assert.equal(String(st2.stdout ?? '').trim(), '', '提交后工作区干净');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('④ 脏副本 → 在测试闸之前就拒：一次 npm test 都没跑（#142 闸序）', async () => {
  const { dir, git } = await makeRepo('order');
  const id = '9204';
  try {
    // 让测试闸有得跑：目标仓有 test 脚本。顺序正确时它根本轮不到。
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'order-probe', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' },
    }));
    await git('add -A');
    const pkg = await git('-c user.name=t -c user.email=t@t commit -q -m pkg');
    assert.equal(pkg.code, 0, `package.json 提交失败：${pkg.stderr}`);

    const prepared = await preparedIssue(dir, id);
    writeFileSync(join(prepared.worktree, 'src', 'a.txt'), 'HALF-WRITTEN\n');

    const calls = [];
    const spy = async (cmd, opts) => { calls.push(cmd); return runCommand(cmd, opts); };
    const merged = await mergeWorkspace({
      issue: await getIssue(dir, id), dir, runCommand: spy, skipAudit: true,
    });
    assert.equal(merged.ok, false, JSON.stringify(merged));
    assert.equal(merged.code, 'DIRTY_COPY', `拒因应是脏副本，不是测试闸：${JSON.stringify(merged)}`);
    assert.equal(
      calls.some((c) => /npm\s+(run\s+)?test|npm\s+run\s+pretest/.test(c)),
      false,
      `脏副本不该进测试闸：#142 把脏检查提到测试闸之前。实际命令序列：${JSON.stringify(calls)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('③ 写域内改动已提交 → 合并照常走通（防回归）', async () => {
  const { dir } = await makeRepo('ok');
  const id = '9203';
  try {
    const prepared = await preparedIssue(dir, id);
    const merged = await mergeWorkspace({ issue: await getIssue(dir, id), dir, runCommand, skipAudit: true });
    assert.equal(merged.ok, true, `干净副本合并应成功：${JSON.stringify(merged)}`);
    assert.match(String(merged.mergeCommit ?? ''), /^[0-9a-f]{7,40}$/);
    assert.equal(readFileSync(join(dir, 'src', 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), `COMMITTED-${id}\n`, '主干落地了副本里的改动');
    assert.equal(existsSync(prepared.worktree), true, 'mergeWorkspace 不拆副本（落地序列由 landMerge 负责）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #152：闸码写不进台账（锁被占）时不许静默 —— 拒绝照旧发生，回执必须说「闸码未写入」。
// 旧实现把整个 mutateLedger 包进 try/catch{}：锁超时/写冲突连日志都不留，归因（signalFromIssue
// 只读 issue.gate.code）凭空少一条，事后看像「这单从没被闸拒过」。
test('⑤ 台账锁被占 → 拒绝照旧发生，回执明说闸码未写入（gateWriteFailed / LEDGER_LOCK_TIMEOUT）', async () => {
  const { dir } = await makeRepo('lockfail');
  const id = '9204';
  const lockFile = join(dir, '.Concerto', LEDGER_LOCK_FILE);
  try {
    const prepared = await preparedIssue(dir, id);
    writeFileSync(join(prepared.worktree, 'src', 'a.txt'), 'HALF-WRITTEN\n');
    // 新鲜锁（#157 起是目录锁，这里故意用旧版普通文件形态：mtime 是现在，不是 60s 超龄）：
    // 原语按等锁预算 2000ms 重试后抛 LEDGER_LOCK_TIMEOUT，顺带钉住「旧 .lock 文件不会把路死锁」。
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'held-by-test' }));

    // 不开 skipAudit：skipAudit 自己要先 upsert 一条 auditSkip，锁被占会先在那里抛，测不到 recordGate。
    const merged = await mergeWorkspace({ issue: await getIssue(dir, id), dir, runCommand });
    assert.equal(merged.ok, false, '锁被占不改变「拒合并」这个结论');
    assert.deepEqual(merged.gateWriteFailed, ['LEDGER_LOCK_TIMEOUT'], `失败事实要带回调用方，不许静默：${JSON.stringify(merged)}`);
    assert.match(merged.reason, /闸码未写入台账（LEDGER_LOCK_TIMEOUT）/, `回执应明写：${merged.reason}`);
    assert.equal((await getIssue(dir, id)).gate, undefined, '闸码确实没写进台账（事实与文案一致）');
  } finally {
    rmSync(lockFile, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
