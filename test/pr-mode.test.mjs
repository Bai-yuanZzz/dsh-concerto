// #296 PR 模式：仓库级 prMode 开关、code_merge 过闸后 push + 建 PR（不本地合 main）、
// 失败留 REVIEW、重复 open PR 幂等复用、PR 合并后转 DONE + 拆副本。
import test from 'node:test';
import { overrideGithubFetch } from '../lib/concerto-gh-http.js';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadPrMode, savePrMode, upsertIssue, getIssue, loadIssues } from '../lib/concerto-store.js';
import { setAction } from '../lib/tools-concerto-set.js';
import { OPS } from '../lib/ops.js';
import { buildMergeTool } from '../lib/tools-merge.js';
import { submitPrForIssue, createPr, postGateStatus, restampIfHeadMoved, ungatedPrNote } from '../lib/concerto-pr-create.js';
import { requestAutoMerge } from '../lib/auto-merge.js';
import { reconcile } from '../lib/remote-sync.js';
import { applyRemoteActions } from '../lib/watcher-remote.js';
import { cleanupMergedPrCopies, runGithubSync } from '../lib/watcher-sync.js';
import { runCommand as rc } from '../lib/runner.js';
import { patchIdOf, reviewBaseRef, defaultBaseNamesOf, dropGitCache } from '../lib/concerto-worktree.js';
import { bindRepository } from '../lib/remote-store.js';

const isConstraintCli = (command) => Array.isArray(command) && String(command[1] ?? '').includes('constraint-cli');
const isGh = (command) => Array.isArray(command) && command[0] === 'gh';
const isPush = (command) => Array.isArray(command) && command[0] === 'git' && command[1] === 'push';

function tempRepo(label) {
  return mkdtempSync(join(tmpdir(), `cs-prmode-${label}-`));
}

async function makeRepo(label) {
  const repo = tempRepo(label);
  const g = async (cmd) => {
    const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${cmd} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
  await g('init -q -b main');
  writeFileSync(join(repo, '.gitignore'), '.Concerto/\n');
  await g('add -A');
  await g('-c user.name=t -c user.email=t@t commit -q -m init');
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await g(`worktree add -q -b issue-296 "${wt}"`);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  const c = await rc(`git -C "${wt}" add -A && git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m copy-changes`, { timeoutMs: 60000 });
  if (c.code !== 0) throw new Error(`commit copy failed: ${c.stderr}`);
  await upsertIssue(repo, {
    id: '296', title: 'PR 模式演示', status: 'REVIEW', worktree: wt,
    write_scope: ['**'], folders: ['src'], report: '验收摘要内容',
    review: { verdict: 'PASS', by: 'reviewer-1', at: new Date().toISOString() },
  });
  return { repo, wt };
}

function cleanup(repo) {
  rmSync(repo, { recursive: true, force: true });
  rmSync(join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`), { recursive: true, force: true });
}

async function headSha(dir, ref = 'HEAD') {
  const r = await rc(['git', '-C', dir, 'rev-parse', ref], { timeoutMs: 30000 });
  return String(r.stdout ?? '').trim();
}

/** 假 gh + 记录 push；其余命令照走真 runner。 */
function makeWrapper({ repo, calls, pushFail = false, ghCreateFail = false } = {}) {
  const created = { count: 0, body: '', title: '', base: '', head: '' };
  const wrapper = async (command, opts) => {
    calls?.push({ command, opts });
    if (isPush(command)) {
      if (pushFail) return { code: 1, stdout: '', stderr: 'remote rejected' };
      return { code: 0, stdout: '', stderr: '' };
    }
    if (isGh(command)) {
      if (command[1] === 'auth') return { code: 0, stdout: 'Logged in', stderr: '' };
      if (command[1] === 'pr' && command[2] === 'list') return { code: 0, stdout: '[]', stderr: '' };
      if (command[1] === 'pr' && command[2] === 'create') {
        created.count += 1;
        created.body = command[command.indexOf('--body') + 1] ?? '';
        created.title = command[command.indexOf('--title') + 1] ?? '';
        created.base = command[command.indexOf('--base') + 1] ?? '';
        created.head = command[command.indexOf('--head') + 1] ?? '';
        if (ghCreateFail) return { code: 1, stdout: '', stderr: 'not authorized' };
        return { code: 0, stdout: 'https://github.com/acme/app/pull/42\n', stderr: '' };
      }
      if (command[1] === 'pr' && command[2] === 'view') {
        const dir = opts?.cwd ?? repo;
        const sha = await headSha(dir);
        return {
          code: 0, stderr: '',
          stdout: JSON.stringify({
            id: 'PR_42', number: 42, state: 'OPEN', url: 'https://github.com/acme/app/pull/42',
            headRefName: 'issue-296', headRefOid: sha, baseRefName: 'main',
            headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' },
            mergedAt: null, mergeCommit: null,
          }),
        };
      }
    }
    return rc(command, opts);
  };
  return { wrapper, created };
}

test('prMode 默认关、开关持久化且写 issue 不丢，ops 参数表有 prMode', async () => {
  const repo = tempRepo('store');
  try {
    assert.equal(await loadPrMode(repo), false, 'prMode 默认关');
    await upsertIssue(repo, { id: '296', title: 'x' });
    const setOp = OPS.find((o) => o.name === 'set');
    assert.ok(setOp?.params.includes('prMode'), 'ops.js set 参数表应包含 prMode');
    // setAction 的仓库级开关分支：不带 id
    const deps = { runCommand: rc, resolveIssueDir: () => repo, trackConcertoChild: () => {}, executorFor: () => null };
    const on = await setAction({ deps, args: { prMode: true }, exec: {}, dir: repo });
    assert.match(on.report, /PR 模式已开启/);
    assert.equal(await loadPrMode(repo), true);
    await upsertIssue(repo, { id: '297', title: 'y' });
    assert.equal(await loadPrMode(repo), true, 'prMode 写 issue 不丢');
    const meta = JSON.parse(readFileSync(join(repo, '.Concerto', 'issues', '_meta.json'), 'utf8'));
    assert.equal(meta.prMode, true, 'prMode 落 _meta.json');
    const off = await setAction({ deps, args: { prMode: false }, exec: {}, dir: repo });
    assert.match(off.report, /PR 模式已关闭/);
    assert.equal(await loadPrMode(repo), false);
    await savePrMode(repo, true);
    assert.equal(JSON.parse(readFileSync(join(repo, '.Concerto', 'issues', '_meta.json'), 'utf8')).prMode, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('prMode 开启：code_merge 过闸后 push + 建 PR，不本地合 main，状态保持 REVIEW', async () => {
  const { repo, wt } = await makeRepo('open');
  try {
    await savePrMode(repo, true);
    const mainBefore = await headSha(repo);
    const calls = [];
    const { wrapper, created } = makeWrapper({ repo, calls });
    const tool = buildMergeTool({ workDir: () => repo, runCommand: wrapper });
    const res = await tool.execute({ id: '296', action: 'merge' }, { agent: null });
    assert.match(res.report, /PR 模式已过闸/, `应走 PR 模式：${res.report}`);
    assert.match(res.report, /https:\/\/github\.com\/acme\/app\/pull\/42/, '回执给 PR 链接');
    assert.equal(created.count, 1, '建了一次 PR');
    assert.equal(created.base, 'main');
    assert.equal(created.head, 'issue-296');
    assert.match(created.body, /本地单号：#296/);
    assert.match(created.body, /验收摘要/);
    assert.match(created.body, /验收摘要内容/);
    assert.equal(/Closes #\d+/.test(created.body), false, '没有 githubNumber 不带 Closes');
    assert.ok(calls.some((c) => isPush(c.command)), '应执行 push');
    assert.equal(await headSha(repo), mainBefore, 'main HEAD 不变（不本地合）');
    const row = await getIssue(repo, '296');
    assert.equal(row.status, 'REVIEW', '状态保持 REVIEW');
    assert.equal(row.prUrl, 'https://github.com/acme/app/pull/42');
    assert.equal(row.prBranch, 'issue-296');
    assert.equal(row.mergeCommit, undefined, '不记 mergeCommit');
    assert.ok(row.gate && row.gate.test !== undefined && row.gate.total > 0, '闸证据落账（gate.test / trace）');
    assert.equal(row.approved, undefined, '无需人工放行的单不写 approved');
    assert.ok(existsSync(wt), '副本保留');
    assert.equal(existsSync(join(repo, 'src.txt')), false, '改动未进 main');
  } finally {
    cleanup(repo);
  }
});

test('prMode 开启：githubNumber 在册时正文追加 Closes #n', async () => {
  const { repo } = await makeRepo('closes');
  try {
    await savePrMode(repo, true);
    await upsertIssue(repo, { id: '296', githubNumber: '77' });
    const calls = [];
    const { wrapper, created } = makeWrapper({ repo, calls });
    const tool = buildMergeTool({ workDir: () => repo, runCommand: wrapper });
    const res = await tool.execute({ id: '296', action: 'merge' }, { agent: null });
    assert.match(res.report, /PR 模式已过闸/, res.report);
    assert.equal(created.count, 1);
    assert.match(created.body, /Closes #77/);
  } finally {
    cleanup(repo);
  }
});

test('prMode 关闭（默认）：code_merge 仍本地合并、不 push、不建 PR', async () => {
  const { repo } = await makeRepo('off');
  try {
    const calls = [];
    const { wrapper, created } = makeWrapper({ repo, calls });
    const tool = buildMergeTool({ workDir: () => repo, runCommand: wrapper });
    const res = await tool.execute({ id: '296', action: 'merge' }, { agent: null });
    assert.match(res.report, /已合并回主目录/, res.report);
    assert.equal(created.count, 0, '不建 PR');
    assert.equal(calls.some((c) => isPush(c.command)), false, '不 push');
    const row = await getIssue(repo, '296');
    assert.equal(row.status, 'DONE');
    assert.ok(row.mergeCommit, '记 mergeCommit');
    assert.equal(readFileSync(join(repo, 'src.txt'), 'utf8').replace(/\r\n/g, '\n'), 'CHANGED\n', '改动已进 main');
  } finally {
    cleanup(repo);
  }
});

test('prMode 开启：push 失败 → 明确报错、状态保持 REVIEW、副本保留', async () => {
  const { repo, wt } = await makeRepo('pushfail');
  try {
    await savePrMode(repo, true);
    const calls = [];
    const { wrapper, created } = makeWrapper({ repo, calls, pushFail: true });
    const tool = buildMergeTool({ workDir: () => repo, runCommand: wrapper });
    const res = await tool.execute({ id: '296', action: 'merge' }, { agent: null });
    assert.match(res.report, /提交 PR 失败/, res.report);
    assert.match(res.report, /PUSH_FAILED/, res.report);
    assert.equal(created.count, 0, 'push 失败不建 PR');
    const row = await getIssue(repo, '296');
    assert.equal(row.status, 'REVIEW');
    assert.equal(row.prUrl, undefined);
    assert.ok(existsSync(wt), '副本保留');
  } finally {
    cleanup(repo);
  }
});

test('prMode 开启：gh pr create 失败 → 明确报错、状态保持 REVIEW、副本保留', async () => {
  const { repo, wt } = await makeRepo('ghfail');
  try {
    await savePrMode(repo, true);
    const calls = [];
    const { wrapper, created } = makeWrapper({ repo, calls, ghCreateFail: true });
    const tool = buildMergeTool({ workDir: () => repo, runCommand: wrapper });
    const res = await tool.execute({ id: '296', action: 'merge' }, { agent: null });
    assert.match(res.report, /提交 PR 失败/, res.report);
    assert.match(res.report, /PR_FAILED/, res.report);
    assert.equal(created.count, 1, '尝试建了 PR');
    const row = await getIssue(repo, '296');
    assert.equal(row.status, 'REVIEW');
    assert.equal(row.prUrl, undefined);
    assert.ok(existsSync(wt), '副本保留');
  } finally {
    cleanup(repo);
  }
});

test('重复调用：同分支 OPEN PR 且本地无新提交 → 幂等复用，不重复 push / 建 PR', async () => {
  const { repo, wt } = await makeRepo('idem');
  try {
    const sha = await headSha(wt);
    const commands = [];
    const openPr = {
      id: 'PR_7', number: 7, state: 'OPEN', url: 'https://github.com/acme/app/pull/7',
      headRefName: 'issue-296', headRefOid: sha, baseRefName: 'main',
      headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' },
      mergedAt: null, mergeCommit: null,
    };
    const runCommand = async (command, opts) => {
      commands.push(command);
      if (isGh(command)) {
        if (command[1] === 'auth') return { code: 0, stdout: 'ok', stderr: '' };
        if (command[1] === 'pr' && command[2] === 'list') {
          return { code: 0, stdout: JSON.stringify([openPr]), stderr: '' };
        }
      }
      return rc(command, opts);
    };
    const issue = await getIssue(repo, '296');
    const res = await submitPrForIssue({ dir: repo, issue, runCommand });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.url, 'https://github.com/acme/app/pull/7');
    assert.equal(res.headSha, sha);
    assert.equal(commands.some((c) => c[0] === 'git' && c[1] === 'push'), false, '不重复 push');
    assert.equal(commands.some((c) => c[1] === 'pr' && c[2] === 'create'), false, '不重复建 PR');
    const row = await getIssue(repo, '296');
    assert.equal(row.prUrl, 'https://github.com/acme/app/pull/7');
    assert.equal(row.status, 'REVIEW');
  } finally {
    cleanup(repo);
  }
});

test('PR 合并后：reconcile 转 DONE + 清副本并删本地分支，本地 main 不 pull', async () => {
  const { repo, wt } = await makeRepo('merged');
  try {
    await upsertIssue(repo, {
      id: '296', status: 'REVIEW', prNumber: '42', prAttempt: 1,
      repoId: 101, githubNumber: '12', remoteIssueId: 'I_12',
      remoteState: { state: 'open', stateReason: null, updatedAt: '2026-01-01T00:00:00Z' },
      remoteSnapshot: { title: 'PR 模式演示', body: 'body', labels: [] },
    });
    const mainBefore = await headSha(repo);
    const local = await getIssue(repo, '296');
    const remote = {
      number: 12, node_id: 'I_12', state: 'open', state_reason: null,
      title: 'PR 模式演示', body: 'body', labels: [], updated_at: '2026-01-01T00:00:00Z',
    };
    const pr = { number: 42, state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: 'deadbeef' } };
    const actions = reconcile(local, remote, pr);
    const done = actions.find((a) => a.type === 'setStatus' && a.status === 'DONE');
    assert.ok(done?.remoteMerged === true, `应产生远端合并 DONE 动作：${JSON.stringify(actions)}`);
    await applyRemoteActions(repo, actions);
    const afterWrite = await getIssue(repo, '296');
    assert.equal(afterWrite.status, 'DONE');
    assert.equal(afterWrite.mergeCommit, 'deadbeef');
    const cleanupRes = await cleanupMergedPrCopies(repo, {}, (cmd, opts) => rc(cmd, opts));
    assert.deepEqual(cleanupRes.cleanedCopies, ['296']);
    assert.equal(existsSync(wt), false, '副本已拆');
    assert.equal((await getIssue(repo, '296')).worktree, '', 'worktree 指针清空');
    assert.equal(await headSha(repo), mainBefore, 'main HEAD 不变（不自动 pull）');
    const br = await rc(['git', '-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/issue-296'], { timeoutMs: 30000 });
    assert.notEqual(br.code, 0, '本地分支已删');
  } finally {
    cleanup(repo);
  }
});

test('DONE 但无 remoteMerged：cleanupMergedPrCopies 不动副本与分支', async () => {
  const { repo, wt } = await makeRepo('unmergedflag');
  try {
    await upsertIssue(repo, { id: '296', status: 'DONE' });
    const res = await cleanupMergedPrCopies(repo, {}, (cmd, opts) => rc(cmd, opts));
    assert.deepEqual(res.cleanedCopies, []);
    assert.deepEqual(res.failed, []);
    assert.ok(existsSync(wt), '副本保留');
    const br = await rc(['git', '-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/issue-296'], { timeoutMs: 30000 });
    assert.equal(br.code, 0, '分支保留');
    assert.equal((await getIssue(repo, '296')).worktree, wt, 'worktree 指针不动');
  } finally {
    cleanup(repo);
  }
});

test('remoteMerged 收尾：删分支失败不吞报，下轮重试（副本已拆）把分支删掉', async () => {
  const { repo, wt } = await makeRepo('branchfail');
  try {
    await upsertIssue(repo, {
      id: '296', status: 'DONE', remoteMerged: true,
      remoteState: { state: 'closed', stateReason: 'completed', updatedAt: '2026-01-02T00:00:00Z' },
    });
    const failing = async (command, opts) => {
      if (typeof command === 'string' && /^git branch -D /.test(command)) {
        return { code: 1, stdout: '', stderr: 'simulated branch delete failure' };
      }
      return rc(command, opts);
    };
    const first = await cleanupMergedPrCopies(repo, {}, failing);
    assert.deepEqual(first.cleanedCopies, []);
    assert.equal(first.failed.length, 1);
    assert.equal(first.failed[0].id, '296');
    assert.equal(first.failed[0].status, 'cleanup-failed');
    assert.match(first.failed[0].reason, /删除失败/);
    assert.equal(existsSync(wt), false, '副本已拆');
    let br = await rc(['git', '-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/issue-296'], { timeoutMs: 30000 });
    assert.equal(br.code, 0, '删分支失败时分支保留');
    assert.equal((await getIssue(repo, '296')).worktree, wt, '指针保留，等下轮重试');

    const second = await cleanupMergedPrCopies(repo, {}, (cmd, opts) => rc(cmd, opts));
    assert.deepEqual(second.cleanedCopies, ['296']);
    assert.deepEqual(second.failed, []);
    br = await rc(['git', '-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/issue-296'], { timeoutMs: 30000 });
    assert.notEqual(br.code, 0, '下轮重试分支已删');
    assert.equal((await getIssue(repo, '296')).worktree, '', '指针清空');

    const third = await cleanupMergedPrCopies(repo, {}, (cmd, opts) => rc(cmd, opts));
    assert.deepEqual(third, { cleanedCopies: [], failed: [] }, '已清理的单幂等跳过');
  } finally {
    cleanup(repo);
  }
});

test('createPr 直接调用：OPEN PR 的 head 与本地一致时返回同一身份而不执行 push/create', async () => {
  const { repo, wt } = await makeRepo('samehead');
  try {
    const sha = await headSha(wt);
    const commands = [];
    const openPr = {
      id: 'PR_9', number: 9, state: 'OPEN', url: 'https://github.com/acme/app/pull/9',
      headRefName: 'issue-296', headRefOid: sha, baseRefName: 'main',
      headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' },
      mergedAt: null, mergeCommit: null,
    };
    const run = async (command, opts) => {
      commands.push(command);
      if (isGh(command)) {
        if (command[1] === 'auth') return { code: 0, stdout: 'ok', stderr: '' };
        if (command[1] === 'pr' && command[2] === 'list') {
          return { code: 0, stdout: JSON.stringify([openPr]), stderr: '' };
        }
      }
      return rc(command, { cwd: wt, timeoutMs: 60000, ...(opts ?? {}) });
    };
    const res = await createPr({ dir: wt, issue: { id: '296', attempt: 1 }, branch: 'issue-296', run });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.prNumber, '9');
    assert.equal(res.headSha, sha);
    assert.equal(commands.some((c) => c[0] === 'git' && c[1] === 'push'), false, '同 head 不 push');
    assert.equal(commands.some((c) => c[1] === 'pr' && c[2] === 'create'), false, '不重复建 PR');
  } finally {
    cleanup(repo);
  }
});

test('createPr 直接调用：OPEN PR 落后于本地新提交 → push 并回读新身份，不重复建 PR', async () => {
  const { repo, wt } = await makeRepo('staleopen');
  try {
    const sha = await headSha(wt);
    const commands = [];
    const run = async (command, opts) => {
      commands.push(command);
      if (isGh(command)) {
        if (command[1] === 'auth') return { code: 0, stdout: 'ok', stderr: '' };
        if (command[1] === 'pr' && command[2] === 'list') {
          return {
            code: 0, stderr: '',
            stdout: JSON.stringify([{
              id: 'PR_9', number: 9, state: 'OPEN', url: 'https://github.com/acme/app/pull/9',
              headRefName: 'issue-296', headRefOid: 'older-sha', baseRefName: 'main',
              headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' },
            }]),
          };
        }
        if (command[1] === 'pr' && command[2] === 'view') {
          return {
            code: 0, stderr: '',
            stdout: JSON.stringify({
              id: 'PR_9', number: 9, state: 'OPEN', url: 'https://github.com/acme/app/pull/9',
              headRefName: 'issue-296', headRefOid: sha, baseRefName: 'main',
              headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' },
              mergedAt: null, mergeCommit: null,
            }),
          };
        }
      }
      if (isPush(command)) return { code: 0, stdout: '', stderr: '' };
      return rc(command, { cwd: wt, timeoutMs: 60000, ...(opts ?? {}) });
    };
    const res = await createPr({ dir: wt, issue: { id: '296', attempt: 1 }, branch: 'issue-296', run });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.headSha, sha, '回读刷新后的 headSha');
    assert.ok(commands.some((c) => isPush(c)), '落后时执行 push');
    assert.equal(commands.some((c) => c[1] === 'pr' && c[2] === 'create'), false, '不重复建 PR');
  } finally {
    cleanup(repo);
  }
});

test('本地自建单按 prUrl 归属轮询：PR 合并后转 DONE，脏副本不拆，下轮重试清理', async () => {
  const { repo, wt } = await makeRepo('localpr');
  try {
    await bindRepository(repo, { repoId: 101, fullName: 'acme/app', defaultBranch: 'main' });
    const prMerged = {
      id: 'PR_42', number: 42, state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z',
      mergeCommit: { oid: 'deadbeef' }, baseRefName: 'main', headRefName: 'issue-296',
      headRefOid: 'h1', url: 'https://github.com/acme/app/pull/42',
      headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' },
    };
    const githubRunCommand = async (command, opts) => {
      if (isGh(command) && command[1] === 'pr' && command[2] === 'view') {
        return { code: 0, stdout: JSON.stringify(prMerged), stderr: '' };
      }
      return rc(command, opts);
    };
    overrideGithubFetch(async () => ({
      ok: true, status: 200,
      headers: { get: () => undefined },
      json: async () => [],
    }));
    await upsertIssue(repo, {
      id: '296', prNumber: '42', prAttempt: 1,
      prUrl: 'https://github.com/acme/app/pull/42', tags: ['local-tag'],
    });
    const dirtyFile = join(wt, 'dirty.txt');
    writeFileSync(dirtyFile, 'uncommitted\n');
    const deps = { ghCache: new Map(), issueStore: { loadIssues }, githubRunCommand, ensureConcerto: async () => {} };

    const first = await runGithubSync(repo, null, { repo: 'acme/app' }, deps);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.cleanedCopies.includes('296'), false, '脏副本不拆');
    assert.ok(first.results.some((r) => r.id === '296' && r.status === 'cleanup-failed'), `应记失败项：${JSON.stringify(first.results)}`);
    assert.ok(existsSync(wt), '脏副本保留');
    const dirtyBr = await rc(['git', '-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/issue-296'], { timeoutMs: 30000 });
    assert.equal(dirtyBr.code, 0, '脏副本保护命中时分支保留');
    const mid = await getIssue(repo, '296');
    assert.equal(mid.status, 'DONE');
    assert.equal(mid.mergeCommit, 'deadbeef');
    assert.equal(mid.worktree, wt, '指针仍在，等下轮重试');
    assert.deepEqual(mid.tags, ['local-tag'], '本地标签不被远端快照覆盖');

    rmSync(dirtyFile, { force: true });
    const second = await runGithubSync(repo, null, { repo: 'acme/app' }, deps);
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.deepEqual(second.cleanedCopies, ['296']);
    assert.equal(existsSync(wt), false, '副本已拆');
    assert.equal((await getIssue(repo, '296')).worktree, '', '指针清空');
    const br = await rc(['git', '-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/issue-296'], { timeoutMs: 30000 });
    assert.notEqual(br.code, 0, '脏副本清干净后重试：本地分支已删');
  } finally {
    overrideGithubFetch(null);
    cleanup(repo);
  }
});

// ---- #375：分支保护改为要求 gate/concerto 状态检查之后，「过闸 → 给 PR 头提交盖章」必须真的发出去 ----

/**
 * 假 gh：pr list/create/view + review/comment + gh api 全走桩，其余照走真 runner。
 * `openPr` 模拟「worker 已经手工 gh pr create 过一条 PR」——这时 PR 号只能从分支查出来，
 * 没有地方硬编码。
 */
function makeReviewGh({ repo, calls, prNumber = 42, ownPr = false, openPr = null } = {}) {
  const seen = { reviews: [], comments: 0, viewed: [], statuses: [] };
  const pick = (command, key) => {
    const hit = command.find((x) => String(x).startsWith(`${key}=`));
    return hit ? String(hit).slice(key.length + 1) : '';
  };
  const url = `https://github.com/acme/app/pull/${prNumber}`;
  const wrapper = async (command, opts) => {
    calls?.push({ command, opts });
    if (isPush(command)) return { code: 0, stdout: '', stderr: '' };
    if (!isGh(command)) return rc(command, opts);
    const [, sub, act] = command;
    if (sub === 'auth') return { code: 0, stdout: 'ok', stderr: '' };
    if (sub === 'pr' && act === 'list') return { code: 0, stdout: JSON.stringify(openPr ? [openPr] : []), stderr: '' };
    if (sub === 'pr' && act === 'create') return { code: 0, stdout: `${url}\n`, stderr: '' };
    if (sub === 'pr' && act === 'view') {
      // PR 的 head 是分支上的提交，不是主目录 HEAD（syncPrReview 的 cwd 是主目录）。
      const sha = await headSha(repo, 'issue-296').catch(() => '');
      seen.viewed.push(String(command[3]));
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({
          id: `PR_${prNumber}`, number: prNumber, state: 'OPEN', url,
          headRefName: 'issue-296', headRefOid: sha, baseRefName: 'main',
          headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' },
          mergedAt: null, mergeCommit: null,
        }),
      };
    }
    if (sub === 'pr' && act === 'review') {
      if (ownPr && command.includes('--approve')) {
        return { code: 1, stdout: '', stderr: 'GraphQL: Review Can not approve your own pull request (addPullRequestReview)' };
      }
      seen.reviews.push({ pr: String(command[3]), flags: command.filter((x) => String(x).startsWith('--')) });
      return { code: 0, stdout: 'review submitted', stderr: '' };
    }
    if (sub === 'pr' && act === 'comment') {
      seen.comments += 1;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (sub === 'api') {
      const path = command.find((x) => String(x).startsWith('repos/')) ?? '';
      if (path.includes('/statuses/')) {
        seen.statuses.push({
          path,
          sha: path.split('/statuses/')[1] ?? '',
          state: pick(command, 'state'),
          context: pick(command, 'context'),
          description: pick(command, 'description'),
        });
        return { code: 0, stdout: '{"state":"success"}', stderr: '' };
      }
      return { code: 0, stdout: '[]', stderr: '' };
    }
    return rc(command, opts);
  };
  return { wrapper, seen };
}

async function bindPassReview(repo, wt) {
  await upsertIssue(repo, {
    id: '296',
    review: { verdict: 'PASS', by: 'reviewer-1', at: new Date().toISOString(), headSha: await headSha(wt) },
  });
}

test('#375 审校 PASS + prMode：过闸后给 PR 头提交盖 gate/concerto 成功状态', async () => {
  const { repo, wt } = await makeRepo('approve');
  try {
    await savePrMode(repo, true);
    await bindPassReview(repo, wt);
    const calls = [];
    const { wrapper, seen } = makeReviewGh({ repo, calls });
    const tool = buildMergeTool({ workDir: () => repo, runCommand: wrapper });
    const res = await tool.execute({ id: '296', action: 'merge' }, { agent: null });
    assert.match(res.report, /PR 模式已过闸/, res.report);
    assert.equal(seen.reviews.length, 1, `应只提交一次 review：${JSON.stringify(seen.reviews)}`);
    assert.equal(seen.reviews[0].pr, '42');
    assert.ok(seen.reviews[0].flags.includes('--approve'), `PASS 必须 approve：${JSON.stringify(seen.reviews[0])}`);
    assert.equal(seen.reviews[0].flags.includes('--request-changes'), false, 'PASS 不得 request-changes');
    // #375 的核心机制：四道闸过了才给 PR 头提交盖 gate/concerto；手工 PR 拿不到这一票。
    const branchHead = await headSha(wt);
    assert.equal(seen.statuses.length, 1, `PASS 必须给 PR 头提交盖 gate/concerto：${JSON.stringify(seen.statuses)}`);
    assert.equal(seen.statuses[0].sha, branchHead, '状态落在 PR 头提交上');
    assert.equal(seen.statuses[0].state, 'success');
    assert.equal(seen.statuses[0].context, 'gate/concerto');
    assert.match(seen.statuses[0].path, /^repos\/acme\/app\/statuses\//);
    assert.equal(seen.statuses[0].description, 'review+audit+constraints passed', '没用 skip 就照实写全都过了');
    assert.match(res.report, /gate\/concerto/, `回执要说清盖了哪条状态：${res.report}`);
  } finally {
    cleanup(repo);
  }
});

test('#375 盖章对象来自副本分支的 PR：worker 手工建的 OPEN PR #7 被复用，状态落在 #7 的头提交上', async () => {
  const { repo, wt } = await makeRepo('branchnum');
  try {
    await savePrMode(repo, true);
    await bindPassReview(repo, wt);
    const sha = await headSha(wt);
    const openPr = {
      id: 'PR_7', number: 7, state: 'OPEN', url: 'https://github.com/acme/app/pull/7',
      headRefName: 'issue-296', headRefOid: sha, baseRefName: 'main',
      headRepository: { name: 'app' }, headRepositoryOwner: { login: 'acme' },
      mergedAt: null, mergeCommit: null,
    };
    const calls = [];
    // 建 PR 的那条路径给的号是 42；实际被批准的必须是分支上已有的 7，不能是常量也不是 42。
    const { wrapper, seen } = makeReviewGh({ repo, calls, prNumber: 7, openPr });
    const tool = buildMergeTool({ workDir: () => repo, runCommand: wrapper });
    const res = await tool.execute({ id: '296', action: 'merge' }, { agent: null });
    assert.match(res.report, /pull\/7/, res.report);
    assert.equal(calls.some((c) => isGh(c.command) && c.command[2] === 'create'), false, '复用已有 PR，不重复建');
    assert.equal(seen.reviews.length, 1, JSON.stringify(seen.reviews));
    assert.equal(seen.reviews[0].pr, '7', '批准对象是分支上的 PR #7');
    assert.ok(seen.reviews[0].flags.includes('--approve'));
    assert.ok(seen.viewed.includes('7'), '读的是分支上那条 PR #7，不是常量');
    assert.equal(seen.statuses.length, 1, `应盖一条 gate/concerto：${JSON.stringify(seen.statuses)}`);
    assert.equal(seen.statuses[0].sha, sha, '#7 的头提交');
    assert.equal((await getIssue(repo, '296')).prNumber, '7', '台账落的是 7');
  } finally {
    cleanup(repo);
  }
});

test('#375 非 PASS（FAIL / 无 verdict）：不建 PR、不提交任何 review', async () => {
  const cases = [['FAIL', { verdict: 'FAIL', by: 'reviewer-1' }], ['无 verdict', { verdict: '' }]];
  for (const [label, review] of cases) {
    const { repo } = await makeRepo(label === 'FAIL' ? 'nopassfail' : 'nopassnone');
    try {
      await savePrMode(repo, true);
      await upsertIssue(repo, { id: '296', review });
      const calls = [];
      const { wrapper, seen } = makeReviewGh({ repo, calls });
      const tool = buildMergeTool({ workDir: () => repo, runCommand: wrapper });
      const res = await tool.execute({ id: '296', action: 'merge' }, { agent: null });
      assert.match(res.report, /REVIEW_REQUIRED/, `${label}: ${res.report}`);
      assert.equal(seen.reviews.length, 0, `${label}: 不得提交 review`);
      assert.equal(seen.statuses.length, 0, `${label}: 不得给 PR 盖 gate/concerto`);
      assert.equal(calls.some((c) => isGh(c.command) && c.command[2] === 'create'), false, `${label}: 不该建 PR`);
      assert.equal((await getIssue(repo, '296')).status, 'REVIEW', `${label}: 状态仍 REVIEW`);
    } finally {
      cleanup(repo);
    }
  }
});

test('#375 postGateStatus：状态落在 gh pr view 给的 headRefOid 上（不是本地 HEAD），非 OPEN 不发', async () => {
  const commands = [];
  const run = async (command) => {
    commands.push(command);
    if (command[1] === 'pr' && command[2] === 'view') {
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'abcdef1234567890', url: 'https://github.com/acme/app/pull/9' }),
      };
    }
    return { code: 0, stdout: '{"state":"success"}', stderr: '' };
  };
  const res = await postGateStatus({ run, prNumber: 9, repo: '' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.sha, 'abcdef1234567890', 'sha 取自 headRefOid');
  const post = commands.find((c) => Array.isArray(c) && c.includes('POST')) ?? [];
  assert.ok(post.length, '应发一条 commit status');
  assert.ok(post.includes('repos/acme/app/statuses/abcdef1234567890'), `盖章对象必须是 headRefOid：${post.join(' ')}`);
  assert.ok(post.includes('context=gate/concerto'), 'context 是分支保护认得的那条');
  assert.ok(post.includes('state=success'), '只发 success');

  const closed = await postGateStatus({
    run: async () => ({ code: 0, stdout: JSON.stringify({ state: 'MERGED', headRefOid: 'deadbeefdeadbeef' }), stderr: '' }),
    prNumber: 9, repo: 'acme/app',
  });
  assert.equal(closed.ok, false);
  assert.equal(closed.code, 'PR_NOT_OPEN', '非 OPEN 不发状态（发了也挂在没人看的 PR 上）');
});

test('#375 restampIfHeadMoved：绑内容指纹 —— head 换了但内容等价才补盖，被追加提交就是 REVIEW_STALE 零状态', async () => {
  const { repo, wt } = await makeRepo('restamp-bind');
  try {
    const reviewedSha = await headSha(wt);
    const reviewedPatch = patchIdOf(wt).patchId;
    assert.ok(reviewedPatch, '夹具前提：main..wt 有 diff，能算出 patch-id');
    const stored = [];
    const store = async (dir, patch) => { stored.push(patch); return { ok: true }; };
    const makeRun = (value) => {
      const commands = [];
      const run = async (command) => {
        commands.push(command);
        if (command[0] === 'gh' && command[1] === 'pr' && command[2] === 'view') {
          return { code: 0, stderr: '', stdout: JSON.stringify({ state: 'OPEN', headRefOid: value, url: 'https://github.com/acme/app/pull/11' }) };
        }
        if (command[0] === 'gh') return { code: 0, stdout: '{"state":"success"}', stderr: '' };
        return { code: 1, stdout: '', stderr: 'no remote in fixture' };
      };
      return { run, commands };
    };
    const posts = (commands) => commands.filter((c) => Array.isArray(c) && c[0] === 'gh' && c.includes('POST'));
    const gated = { id: '296', prNumber: '11', prGateSha: 'oldsha0000000000', review: { verdict: 'PASS', headSha: reviewedSha, patchId: reviewedPatch } };

    // ① 同一份内容、head 换了（rebase / amend / update-branch）：patch-id 相等 → 恰好一次盖章，新 sha 与指纹一起写回
    // 改 message 而不是靠时间戳：同一秒内 `--amend --no-edit` 会算出同一个 sha（CI 上撞过），
    // 而 patch-id 只看 diff、不看 message，语义正好是「head 换了、内容等价」。
    const amen = await rc(`git -C "${wt}" -c user.name=t -c user.email=t@t commit -q --amend -m "amended for fixture"`, { timeoutMs: 60000 });
    assert.equal(amen.code, 0, amen.stderr);
    const rebased = await headSha(wt);
    assert.notEqual(rebased, reviewedSha, '夹具前提：amend 之后 sha 必须变');
    const sameContent = makeRun(rebased);
    const stamped = await restampIfHeadMoved({ dir: wt, issue: gated, run: sameContent.run, store });
    assert.equal(stamped.ok, true, JSON.stringify(stamped));
    assert.equal(stamped.restamped, true, '内容等价（patch-id 相同）才允许补盖');
    assert.equal(posts(sameContent.commands).length, 1, `应补盖一次：${JSON.stringify(posts(sameContent.commands))}`);
    assert.ok(posts(sameContent.commands)[0].includes(`repos/acme/app/statuses/${rebased}`), '盖章对象是 PR 现在的 head');
    assert.equal(stored.at(-1).prGateSha, rebased, '新 sha 要写回台账');
    assert.equal(stored.at(-1).prGatePatchId, reviewedPatch, '内容指纹一起记，下次比对两个都看');

    // ② head 没变：一次 gh 写都不发
    const idle = makeRun(rebased);
    const again = await restampIfHeadMoved({ dir: wt, issue: { ...gated, prGateSha: rebased }, run: idle.run, store });
    assert.equal(again.unchanged, true, 'head 没变就是不变更');
    assert.equal(posts(idle.commands).length, 0, 'head 没变不许重复盖章（会把状态史刷成噪音）');

    // ③ 审校之后又被追加了提交：patch-id 不等 → REVIEW_STALE 且零 status（HIGH：不许给没审过的内容背书）
    writeFileSync(join(wt, 'src.txt'), 'AFTER REVIEW\n');
    const add = await rc(`git -C "${wt}" add -A && git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m after-review`, { timeoutMs: 60000 });
    assert.equal(add.code, 0, add.stderr);
    const appended = await headSha(wt);
    const staleRun = makeRun(appended);
    const stale = await restampIfHeadMoved({ dir: wt, issue: { ...gated, prGateSha: rebased }, run: staleRun.run, store });
    assert.equal(stale.ok, false, JSON.stringify(stale));
    assert.equal(stale.code, 'REVIEW_STALE', '审校后被追加提交不许盖章');
    assert.equal(posts(staleRun.commands).length, 0, '判 STALE 时一个字的状态都不发');

    // ④ 审校不是 PASS：比 STALE 更早的一道，零写
    const notGated = makeRun(appended);
    const refused = await restampIfHeadMoved({ dir: wt, issue: { ...gated, review: { verdict: 'FAIL' } }, run: notGated.run, store });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'NOT_GATED', '审校不是 PASS 不给新 head 盖章：那是替没审过的提交背书');
    assert.equal(posts(notGated.commands).length, 0);

    // ⑤ 台账有 headSha 但**没有** patchId：不许回落到「本地副本现头」当期望值（三审 LOW #1，二轮 HIGH 的窄口）
    //    回落等价于拿没被审过的内容当真值 —— 本地闸（gates-merge 无 patchId 一律 STALE）随后拒合，又是「GitHub 绿、本地拒」。
    const unbound = makeRun(appended);
    const noPatch = await restampIfHeadMoved({ dir: wt, issue: { ...gated, review: { verdict: 'PASS', headSha: reviewedSha } }, run: unbound.run, store });
    assert.equal(noPatch.ok, false, JSON.stringify(noPatch));
    assert.equal(noPatch.code, 'REVIEW_STALE', '台账没记 patch-id 就证明不了审过，必须 STALE（与合并闸同口径）');
    assert.equal(posts(unbound.commands).length, 0, '判 STALE 时一个字的状态都不发');
  } finally {
    cleanup(repo);
  }
});
test('#375 postGateStatus：gh 侧失败重试一次，仍失败才报错', async () => {
  let attempts = 0;
  const run = async (command) => {
    if (command[1] === 'pr' && command[2] === 'view') {
      return { code: 0, stderr: '', stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'abcdef1234567890', url: 'https://github.com/acme/app/pull/9' }) };
    }
    attempts += 1;
    return attempts === 1 ? { code: 1, stdout: '', stderr: 'HTTP 502' } : { code: 0, stdout: '{"state":"success"}', stderr: '' };
  };
  const res = await postGateStatus({ run, prNumber: 9 });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.retried, true, '第一次失败要重试一次');
  assert.equal(attempts, 2);

  const dead = await postGateStatus({
    run: async (command) => (command[1] === 'pr' && command[2] === 'view'
      ? { code: 0, stderr: '', stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'abcdef1234567890', url: 'https://github.com/acme/app/pull/9' }) }
      : { code: 1, stdout: '', stderr: 'HTTP 502' }),
    prNumber: 9,
  });
  assert.equal(dead.ok, false, '两次都失败才报错');
  assert.equal(dead.code, 'STATUS_POST_FAILED');
});

test('#375/#393 不走四道闸的建 PR 入口：说清本地不盖章、配了同名 job 时由 CI 判', () => {
  const note = ungatedPrNote('296');
  assert.match(note, /gate\/concerto/);
  // #393 之前这里断言的是「它将无法合并」；闸挪进 workflow 后这句不再成立，改成两种情形分开说。
  assert.match(note, /本地不会给 gate\/concerto 盖章/);
  assert.match(note, /仍可合并/);
  assert.match(note, /分支保护会卡住它/);
  assert.match(note, /code_merge id=296/);
});
test('#375 auto-merge：update-branch 换掉 head 后立刻给新 head 补盖 gate/concerto', async () => {
  const repoSlug = 'acme/app';
  const newHead = 'aaaabbbbccccdddd';
  const oldHead = 'oldoldoldold0000';
  const pr = {
    id: 'PR_7', number: 7, state: 'OPEN', url: 'https://github.com/acme/app/pull/7',
    headRefOid: oldHead, baseRefName: 'main', baseRepo: repoSlug,
    mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND', isDraft: false, reviewDecision: 'APPROVED',
    labels: [{ name: 'automerge' }], author: { login: 'bot' },
    reviews: [{ author: { login: 'human' }, state: 'APPROVED', submittedAt: '2026-01-01T00:00:00Z' }],
    statusCheckRollup: [{ conclusion: 'SUCCESS' }],
  };
  const issue = { id: '296', attempt: 1, prAttempt: 1, prNumber: '7', prId: 'PR_7', headSha: oldHead, baseBranch: 'main' };
  const restamped = [];
  const res = await requestAutoMerge(process.cwd(), issue, pr, {
    enabled: true, repo: repoSlug, rereadDelayMs: 0,
    runCommand: async (command) => {
      assert.ok(Array.isArray(command), `requestAutoMerge 用数组形态调 gh：${JSON.stringify(command)}`);
      if (command.includes('merge') && command.includes('--auto')) return { code: 0, stdout: '', stderr: '' };
      return { code: 1, stdout: '', stderr: `本用例只允许 --auto 排队的 gh 调用，收到：${command.join(' ')}` };
    },
    store: async () => ({ ok: true }),
    updateBranch: async () => ({ ok: true, headRefOid: newHead }),
    readPr: async () => ({ ok: true, pr: { ...pr, headRefOid: newHead, mergeStateStatus: 'CLEAN' } }),
    restampGate: async (opts) => { restamped.push(opts); return { ok: true, restamped: true, sha: newHead }; },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(restamped.length, 1, 'update-branch 换了 head 就必须补盖一次');
  assert.equal(restamped[0].repo, repoSlug);
  assert.equal(String(restamped[0].issue.id), '296', '补盖时带上台账（要靠 prGateSha / 四闸记录判断）');
});
/** 本地 main 落后 origin/main 的夹具：clone 出来的 repo + 一个 rebase 到新基线的 PR 头。 */
async function makeDivergedFixture(root) {
  const server = join(root, 'server');
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  const g = async (cmd) => {
    const r = await rc(cmd, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`${cmd} => ${r.stderr}`);
    return r;
  };
  await g(`git init -q -b main "${server}"`);
  writeFileSync(join(server, 'base.txt'), 'BASE\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m base`);
  await g(`git clone -q "${server}" "${repo}"`);
  await g(`git -C "${repo}" worktree add -q -b issue-296 "${wt}"`);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  await g(`git -C "${wt}" add -A`);
  await g(`git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m pr-change`);
  const reviewedSha = await headSha(wt);
  const reviewedPatch = patchIdOf(wt).patchId;
  // 上游前进；PR 头 rebase 到新基线（gh pr update-branch 的效果），本地 main 此刻还停在旧提交
  writeFileSync(join(server, 'upstream.txt'), 'UPSTREAM\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m upstream`);
  await g(`git -C "${repo}" fetch -q origin`);
  await g(`git -C "${wt}" -c user.name=t -c user.email=t@t rebase -q origin/main`);
  const rebased = await headSha(wt);
  return { server, repo, wt, reviewedSha, reviewedPatch, rebased, g };
}

/** 一份可记命令的 run：gh 走假数据，git 真跑（fetch 抓 refs/pull 会失败，抓 refs/heads/main 会成功）。 */
// 替身必须把 cwd 透给真 runner：忽略 cwd 时 git 会落在**测试进程自己的仓库**里，目标分支上有没有
// gate.yml、origin 指向谁，全由外面的 checkout 决定 —— #393 合进 main（那时 main 带上 gate/concerto
// workflow）之后这一片就整排变红，而代码其实没动过。夹具的 git 只许看夹具。
function makeDivergedRun({ commands, rebased }) {
  return async (command, opts) => {
    commands.push(command);
    if (command[0] === 'gh' && command[1] === 'pr' && command[2] === 'view') {
      return { code: 0, stderr: '', stdout: JSON.stringify({ state: 'OPEN', headRefOid: rebased, url: 'https://github.com/acme/app/pull/11' }) };
    }
    if (command[0] === 'gh') return { code: 0, stdout: '{"state":"success"}', stderr: '' };
    return rc(command, { timeoutMs: 60000, ...(opts ?? {}) });
  };
}

// 一对对照（同一个夹具，省一次 clone）：本地 main 落后 → 追平，两种状态下同一份内容都必须算出同一个
// patch-id 并加盖。落后那侧同时断言「拿本地 main 当基线」会误判 —— 那正是四审 FAIL 的复现。
test('#375 prHeadPatchId 基线用 origin/<base>：本地 main 落后/追平两种状态下，rebase 到新基线都算出同一份指纹', async () => {
  const root = tempRepo('diverged');
  try {
    const { repo, wt, reviewedSha, reviewedPatch, rebased, g } = await makeDivergedFixture(root);
    assert.ok(reviewedPatch, '夹具前提：能算出审校当时那份内容的 patch-id');
    assert.notEqual(rebased, reviewedSha, '夹具前提：rebase 必须换掉 head');
    assert.notEqual(await headSha(repo, 'main'), await headSha(repo, 'origin/main'), '夹具前提：本地 main 必须落后 origin/main');

    const stampOnce = async (label) => {
      const stored = [];
      const store = async (dir, patch) => { stored.push(patch); return { ok: true }; };
      const commands = [];
      const runCommand = makeDivergedRun({ commands, rebased });
      const gated = { id: '296', prNumber: '11', prGateSha: 'oldsha0000000000', review: { verdict: 'PASS', headSha: reviewedSha, patchId: reviewedPatch } };
      const res = await restampIfHeadMoved({ dir: wt, issue: gated, runCommand, store });
      assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
      assert.equal(res.restamped, true, `${label}: rebase 到新基线属于「内容没变」，必须照盖（否则武装后 PR 永远 Expected）`);
      const posts = commands.filter((c) => Array.isArray(c) && c[0] === 'gh' && c.includes('POST'));
      assert.equal(posts.length, 1, `${label}: ${JSON.stringify(posts)}`);
      assert.ok(posts[0].includes(`repos/acme/app/statuses/${rebased}`), `${label}: 盖章对象是 rebase 后的新 head`);
      assert.equal(stored.at(-1).prGateSha, rebased, label);
      assert.equal(stored.at(-1).prGatePatchId, reviewedPatch, `${label}: 内容指纹不变，写回的是同一份`);
    };

    // ① 本地 main 落后（prMode 的常态）：旧口径在这份夹具上必然误判 → 正是四审 FAIL 的成因
    assert.notEqual(patchIdOf(wt, 'refs/heads/main', rebased).patchId, reviewedPatch, '写侧拿本地 refs/heads/main 当基线会误判（#379 根因）');
    // #379：同一份内容、同一条路径，写侧默认解析（reviewBaseRef → origin/main）必须等于审校值
    assert.equal(patchIdOf(wt, undefined, rebased).patchId, reviewedPatch, '#379 写侧默认基线与闸侧同源（origin/main）');
    await stampOnce('本地 main 落后');

    // ② 本地手动追平（fetch + ff）之后：旧口径也能算对 —— 反证误判来自过期基线，不是 patch-id 本身
    await g(`git -C "${repo}" merge -q --ff-only origin/main`);
    assert.equal(await headSha(repo, 'main'), await headSha(repo, 'origin/main'), '夹具前提：追平后本地 main == origin/main');
    assert.equal(patchIdOf(wt, 'refs/heads/main', rebased).patchId, reviewedPatch, '追平之后本地基线也能算对');
    await stampOnce('本地 main 追平');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * #379 主夹具：分支**并过** origin/main（产生 merge commit，内容不变但 head 换了）。
 *
 * 闸自己要求「先 merge origin/main 再落 REVIEW」，所以这条路径是必经之路，不是边界情况：
 * rebase 夹具（makeDivergedFixture）保留，但不许再当唯一覆盖 —— 它两个基线恰好同值，把这个洞整个盖住。
 */
async function makeMergedFixture(root) {
  const server = join(root, 'server');
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  const g = async (cmd) => {
    const r = await rc(cmd, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`${cmd} => ${r.stderr}`);
    return r;
  };
  await g(`git init -q -b main "${server}"`);
  writeFileSync(join(server, 'base.txt'), 'BASE\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m base`);
  await g(`git clone -q "${server}" "${repo}"`);
  await g(`git -C "${repo}" worktree add -q -b issue-379 "${wt}"`);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  await g(`git -C "${wt}" add -A`);
  await g(`git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m pr-change`);
  const reviewedSha = await headSha(wt);
  // 审校那一刻写进台账的值：写侧默认基线（#379 起 = reviewBaseRef → origin/main）
  const reviewedPatch = patchIdOf(wt).patchId;
  // 上游前进 → 分支 merge 上游（真实流程里就是 code_merge 要求的那一步），本地 main 仍停在旧提交
  writeFileSync(join(server, 'upstream.txt'), 'UPSTREAM\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m upstream`);
  await g(`git -C "${repo}" fetch -q origin`);
  await g(`git -C "${wt}" -c user.name=t -c user.email=t@t merge -q --no-edit origin/main`);
  const merged = await headSha(wt);
  return { server, repo, wt, reviewedSha, reviewedPatch, merged, g };
}

/** 假 gh 的 PR 视图**带上 baseRefName** —— 闸侧基线由 PR 指定，#379 起不再自己猜 main/master。 */
function makeMergedRun({ commands, head, base = 'main' }) {
  return async (command, opts) => {
    commands.push(command);
    if (command[0] === 'gh' && command[1] === 'pr' && command[2] === 'view') {
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({ state: 'OPEN', headRefOid: head, baseRefName: base, url: 'https://github.com/acme/app/pull/12' }),
      };
    }
    if (command[0] === 'gh') return { code: 0, stdout: '{"state":"success"}', stderr: '' };
    return rc(command, { timeoutMs: 60000, ...(opts ?? {}) });
  };
}

test('#379 (a) 分支并过 origin/main 后换头：两侧算同一份指纹，照盖 gate/concerto', async () => {
  const root = tempRepo('merged');
  try {
    const { repo, wt, reviewedSha, reviewedPatch, merged } = await makeMergedFixture(root);
    assert.ok(reviewedPatch, '前提：审校那一刻算得出内容指纹');
    assert.notEqual(merged, reviewedSha, '前提：merge 上游产生新提交，head 被换掉');
    assert.notEqual(await headSha(repo, 'main'), await headSha(repo, 'origin/main'), '前提：本地 main 落后 origin/main');
    // 写侧默认（reviewBaseRef）与「显式 origin/main」同值 —— 指纹基线只有一个来源
    assert.equal(patchIdOf(wt).patchId, patchIdOf(wt, 'origin/main', merged).patchId, '写侧默认基线 = origin/main');
    // 反证基线：本地 main 当基线在这条必经路径上必然给另一个值（#379 的根因，闸原样踩到）
    assert.notEqual(
      patchIdOf(wt, 'refs/heads/main', merged).patchId, reviewedPatch,
      '#379 根因：并过上游后拿本地 main 当基线必然算出不同指纹',
    );

    const commands = [];
    const stored = [];
    const gated = {
      id: '379', prNumber: '12', prGateSha: reviewedSha,
      review: { verdict: 'PASS', headSha: reviewedSha, patchId: reviewedPatch },
    };
    const res = await restampIfHeadMoved({
      dir: wt, issue: gated, runCommand: makeMergedRun({ commands, head: merged }),
      store: async (_dir, patch) => { stored.push(patch); return { ok: true }; },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.restamped, true, '内容没变 → 必须照盖（否则 gate/concerto 武装后 PR 永远 Expected）');
    const posts = commands.filter((c) => Array.isArray(c) && c[0] === 'gh' && c.includes('POST'));
    assert.equal(posts.length, 1, `只盖一次：${JSON.stringify(posts)}`);
    assert.ok(posts[0].includes(`repos/acme/app/statuses/${merged}`), '盖章对象是并上游后的新 head');
    assert.equal(stored.at(-1).prGateSha, merged);
    assert.equal(stored.at(-1).prGatePatchId, reviewedPatch, '内容指纹不变，写回的是同一份');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#379 (b) 反证：写侧基线改回本地 refs/heads/main → 同一夹具必须复现 REVIEW_STALE 且零状态', async () => {
  const root = tempRepo('merged-neg');
  try {
    const { wt, reviewedSha, merged } = await makeMergedFixture(root);
    // 旧口径（本地 refs/heads/main）在同一份合并后的内容上算出的值 —— #379 之前写侧会落进台账的那个
    const staleExpected = patchIdOf(wt, 'refs/heads/main', merged).patchId;
    assert.ok(staleExpected, '前提：旧口径也算得出一个值');
    assert.notEqual(
      staleExpected, patchIdOf(wt).patchId,
      '前提：两个基线在这份内容上必然不同值（否则这条反证咬不住）',
    );

    const commands = [];
    const stored = [];
    const gated = {
      id: '379', prNumber: '12', prGateSha: 'oldsha0000000000',
      review: { verdict: 'PASS', headSha: reviewedSha, patchId: staleExpected },
    };
    const res = await restampIfHeadMoved({
      dir: wt, issue: gated, runCommand: makeMergedRun({ commands, head: merged }),
      store: async (_dir, patch) => { stored.push(patch); return { ok: true }; },
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'REVIEW_STALE', JSON.stringify(res));
    const posts = commands.filter((c) => Array.isArray(c) && c[0] === 'gh' && c.includes('POST'));
    assert.equal(posts.length, 0, `判不了等价就一个字的状态都不发：${JSON.stringify(posts)}`);
    assert.equal(stored.length, 0, '没盖章就不写台账');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * #382（同一根因的另一半）：缺省基线由 `refs/remotes/origin/HEAD` 决定（develop 系仓库）时，
 * 闸侧「先去 origin 抓哪个分支」的清单若还写死 `['main','master']`，被刷新的就只有 `origin/main`，
 * 而算指纹用的 `origin/develop` 还是**过期**的 —— 同一份内容，写侧按新 develop 算、闸侧按旧 develop 算。
 *
 * 夹具把「闸侧那只克隆从没 fetch 过」做出来：先把 `origin/develop` 指回上游前进前的提交（缓存一并清掉），
 * 于是「抓没抓 develop」这件事在结果上必然可见。
 */
async function makeStaleDefaultFixture(root) {
  const server = join(root, 'server');
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  const g = async (cmd) => {
    const r = await rc(cmd, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`${cmd} => ${r.stderr}`);
    return r;
  };
  await g(`git init -q -b main "${server}"`);
  writeFileSync(join(server, 'base.txt'), 'BASE\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m base`);
  await g(`git -C "${server}" checkout -q -b develop`);
  writeFileSync(join(server, 'dev.txt'), 'DEV\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m dev1`);
  // 远端默认分支就是 develop → clone 出来的 refs/remotes/origin/HEAD 指向 origin/develop
  await g(`git -C "${server}" symbolic-ref HEAD refs/heads/develop`);
  await g(`git clone -q "${server}" "${repo}"`);
  await g(`git -C "${repo}" worktree add -q -b issue-382 "${wt}" origin/develop`);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  await g(`git -C "${wt}" add -A`);
  await g(`git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m pr-change`);
  const reviewedSha = await headSha(wt);
  // 审校那一刻：远端跟踪分支是新的，写侧算出来的就是这份
  const reviewedPatch = patchIdOf(wt, 'origin/develop').patchId;
  // 上游前进，分支并过它 —— head 换掉，但「本分支带了什么」没变
  writeFileSync(join(server, 'dev2.txt'), 'DEV2\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m dev2`);
  await g(`git -C "${repo}" fetch -q origin`);
  const dev2 = await headSha(repo, 'origin/develop');
  const staleDevelop = await headSha(repo, 'origin/develop~1');
  await g(`git -C "${wt}" -c user.name=t -c user.email=t@t merge -q --no-edit origin/develop`);
  const merged = await headSha(wt);
  const freshPatch = patchIdOf(wt, 'origin/develop', merged).patchId;
  // 模拟「这只克隆从没 fetch 过」：远端跟踪分支退回上游前进前，解析/指纹缓存一并清掉
  await g(`git -C "${repo}" update-ref refs/remotes/origin/develop ${staleDevelop}`);
  dropGitCache(wt);
  dropGitCache(repo);
  return { repo, wt, reviewedSha, reviewedPatch, merged, freshPatch, dev2, g };
}

test('#382 缺省基线由 origin/HEAD 决定（develop）：抓取清单与解析同源，先刷新 develop 再算指纹', async () => {
  const root = tempRepo('stale-default');
  try {
    const fx = await makeStaleDefaultFixture(root);
    assert.equal(fx.freshPatch, fx.reviewedPatch, '夹具前提：并过上游后内容等价（换的是 head，不是改动）');
    assert.equal(defaultBaseNamesOf(fx.wt).names[0], 'develop', '夹具前提：缺省基线由 origin/HEAD 指名 develop');
    assert.notEqual(await headSha(fx.wt, 'origin/develop'), fx.dev2, '夹具前提：闸侧那个 origin/develop 是过期的');

    const commands = [];
    const stored = [];
    // 老台账（没有 review.patchBase）且 PR 读不出 baseRefName → 闸侧只能用缺省基线
    const gated = {
      id: '382', prNumber: '14', prGateSha: 'oldsha0000000000',
      review: { verdict: 'PASS', headSha: fx.reviewedSha, patchId: fx.reviewedPatch },
    };
    const res = await restampIfHeadMoved({
      dir: fx.wt, issue: gated, runCommand: makeMergedRun({ commands, head: fx.merged, base: '' }),
      store: async (_dir, patch) => { stored.push(patch); return { ok: true }; },
    });
    // 抓取清单写死 ['main','master'] 时只刷新 origin/main，origin/develop 仍是旧提交 →
    // 闸侧 diff(旧 develop..head) 把上游 dev2 也算了进去 → REVIEW_STALE 拒盖。
    assert.equal(res.ok, true, `缺省基线 develop 必须先被刷新：${JSON.stringify(res)}`);
    assert.equal(res.restamped, true, '内容等价就要照盖，不许因为抓错了分支而拒');
    assert.equal(await headSha(fx.wt, 'origin/develop'), fx.dev2, '抓取清单必须落在 develop：远端跟踪分支已刷新');
    const posts = commands.filter((c) => Array.isArray(c) && c[0] === 'gh' && c.includes('POST'));
    assert.equal(posts.length, 1, `只盖一次：${JSON.stringify(posts)}`);
    assert.equal(stored.at(-1).prGatePatchId, fx.reviewedPatch, '写回的是写侧那份指纹');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#379 基线解析：origin 没这条分支=BASE_NOT_FOUND，没有远端=NO_ORIGIN（不许塌成一个码）', async () => {
  const root = tempRepo('base-codes');
  try {
    const { wt } = await makeMergedFixture(root);
    const missing = reviewBaseRef(wt, { base: 'release' });
    assert.equal(missing.ok, false, JSON.stringify(missing));
    assert.equal(missing.code, 'BASE_NOT_FOUND', `有 origin 但没这条分支：${JSON.stringify(missing)}`);
    const hit = reviewBaseRef(wt, { base: 'main' });
    assert.equal(hit.ok, true, JSON.stringify(hit));
    assert.equal(hit.ref, 'origin/main', 'origin 优先');
    assert.equal(hit.baseNote, undefined, 'origin 命中时不该有回落说明');
    // 前缀归一：refs/heads/main / issue 分支形态都认同一条基线
    assert.equal(reviewBaseRef(wt, { base: 'refs/heads/main' }).ref, 'origin/main');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // 没有 origin 的本地仓：NO_ORIGIN ≠ BASE_NOT_FOUND，且回落到本地分支并带 baseNote
  const { repo, wt } = await makeRepo('no-origin');
  try {
    const local = reviewBaseRef(wt, { base: 'main' });
    assert.equal(local.ok, true, JSON.stringify(local));
    assert.equal(local.ref, 'refs/heads/main');
    assert.match(String(local.baseNote ?? ''), /没有 origin/, '回落必须留 baseNote');
    const none = reviewBaseRef(wt, { base: 'release' });
    assert.equal(none.ok, false, JSON.stringify(none));
    assert.equal(none.code, 'NO_ORIGIN', `没有远端：${JSON.stringify(none)}`);
  } finally {
    cleanup(repo);
  }
});
/**
 * #379（审校 HIGH 的反证夹具）：**PR 的 base 不是 main/master** —— origin 上同时有 `main` 与
 * 「比 main 多一个提交」的 `develop`，分支从 `origin/develop` 切出。
 *
 * 为什么必须有这一条：只统一「解析函数」是不够的。闸侧若还按 PR 的 `baseRefName` 自己挑基线
 * （`origin/develop`）、写侧缺省解析成 `origin/main`，同一份内容照样算出两个 patch-id →
 * `REVIEW_STALE` 永久 → 必需检查武装后 PR 永远 Expected。基线名只能由写侧落账、闸侧读账。
 */
async function makeDevelopFixture(root) {
  const server = join(root, 'server');
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  const g = async (cmd) => {
    const r = await rc(cmd, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`${cmd} => ${r.stderr}`);
    return r;
  };
  await g(`git init -q -b main "${server}"`);
  writeFileSync(join(server, 'base.txt'), 'BASE\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m base`);
  // develop 比 main 多一个提交：两条基线在这份分支上必然算出不同的指纹
  await g(`git -C "${server}" checkout -q -b develop`);
  writeFileSync(join(server, 'dev.txt'), 'DEV\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m dev-only`);
  await g(`git -C "${server}" checkout -q main`);
  await g(`git clone -q "${server}" "${repo}"`);
  await g(`git -C "${repo}" branch --no-track issue-379 origin/develop`);
  await g(`git -C "${repo}" worktree add -q "${wt}" issue-379`);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  await g(`git -C "${wt}" add -A`);
  await g(`git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m pr-change`);
  const reviewedSha = await headSha(wt);
  return {
    server, repo, wt, reviewedSha, g,
    // 同一棵树上两个基线各算一次：写侧落账用哪个，就等于闸侧必须用哪个
    onDevelop: patchIdOf(wt, 'origin/develop').patchId,
    onMain: patchIdOf(wt, 'origin/main').patchId,
  };
}

/** 让上游 develop 再前进一个提交，并把分支并过它 —— 产生新 head，逼闸侧走真算路径。 */
async function advanceDevelopAndMerge(fx) {
  const { server, repo, wt, g } = fx;
  await g(`git -C "${server}" checkout -q develop`);
  writeFileSync(join(server, 'dev2.txt'), 'DEV2\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m dev2`);
  await g(`git -C "${repo}" fetch -q origin`);
  await g(`git -C "${wt}" -c user.name=t -c user.email=t@t merge -q --no-edit origin/develop`);
  return headSha(wt);
}

test('#379 (c) PR base=develop：闸侧读账里的 patchBase=origin/develop，两侧同指纹、照盖一次', async () => {
  const root = tempRepo('develop-base');
  try {
    const fx = await makeDevelopFixture(root);
    const { wt, reviewedSha, onDevelop, onMain } = fx;
    assert.ok(onDevelop, '前提：审校那一刻算得出内容指纹');
    assert.notEqual(onDevelop, onMain, '前提：两个基线在这份内容上必然不同值（否则这条用例咬不住 HIGH 那个洞）');
    const merged = await advanceDevelopAndMerge(fx);
    assert.notEqual(merged, reviewedSha, '前提：并上游换掉了 head');

    const commands = [];
    const stored = [];
    const gated = {
      id: '379', prNumber: '12', prGateSha: reviewedSha,
      review: { verdict: 'PASS', headSha: reviewedSha, patchId: onDevelop, patchBase: 'origin/develop' },
    };
    const res = await restampIfHeadMoved({
      dir: wt, issue: gated, runCommand: makeMergedRun({ commands, head: merged, base: 'develop' }),
      store: async (_dir, patch) => { stored.push(patch); return { ok: true }; },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.restamped, true, '账里记的基线就是 PR 的基线 → 内容等价，必须照盖');
    assert.equal(res.baseNote, undefined, '基线一致就不该有回落说明');
    const posts = commands.filter((c) => Array.isArray(c) && c[0] === 'gh' && c.includes('POST'));
    assert.equal(posts.length, 1, `只盖一次：${JSON.stringify(posts)}`);
    assert.ok(posts[0].includes(`repos/acme/app/statuses/${merged}`), '盖章对象是并上游后的新 head');
    assert.equal(stored.at(-1).prGatePatchId, onDevelop, '写回的是账里那份指纹');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#383 PR 闸信账不信 PR base：账里 origin/develop 而 PR base=main，仍按账算并照盖（useBase 改回 prBase 必红）', async () => {
  const root = tempRepo('ledger-over-prbase');
  try {
    const fx = await makeDevelopFixture(root);
    const { wt, reviewedSha, onDevelop, onMain } = fx;
    // 前提：账里的基线与 PR 的 base 是两条不同分支，且在这份内容上必然算出不同值 —— 否则这格咬不住
    assert.ok(onDevelop && onMain, '前提：两个基线都算得出');
    assert.notEqual(onDevelop, onMain, '前提：origin/develop 与 origin/main 在这份内容上不同值');
    const merged = await advanceDevelopAndMerge(fx);
    assert.notEqual(merged, reviewedSha, '前提：并过上游换掉 head');
    // 判别点：闸若把「PR 的 base」当基线（`useBase = prBase` → main），算出来的值与账不同 → 必然判不等 → 用例红
    assert.notEqual(patchIdOf(wt, 'origin/main', merged).patchId, onDevelop, '信 PR base 的值与账不同（这格就是反证）');
    assert.equal(patchIdOf(wt, 'origin/develop', merged).patchId, onDevelop, '信账的值与审校那一刻相同');

    const commands = [];
    const stored = [];
    const gated = {
      id: '379', prNumber: '12', prGateSha: reviewedSha,
      review: { verdict: 'PASS', headSha: reviewedSha, patchId: onDevelop, patchBase: 'origin/develop' },
    };
    const res = await restampIfHeadMoved({
      dir: wt, issue: gated, runCommand: makeMergedRun({ commands, head: merged, base: 'main' }),
      store: async (_dir, patch) => { stored.push(patch); return { ok: true }; },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.restamped, true, '账与内容都在 → 照盖一次');
    const posts = commands.filter((c) => Array.isArray(c) && c[0] === 'gh' && c.includes('POST'));
    assert.equal(posts.length, 1, `只盖一次：${JSON.stringify(posts)}`);
    assert.equal(stored.at(-1).prGatePatchId, onDevelop, '写回的还是账里那份指纹');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#379 (d) 账里 patchBase 与 PR base 不一致 → BASE_MISMATCH（写明两条基线），零状态零台账', async () => {
  const root = tempRepo('develop-mismatch');
  try {
    const fx = await makeDevelopFixture(root);
    const { wt, reviewedSha, onMain } = fx;
    const merged = await advanceDevelopAndMerge(fx);

    const commands = [];
    const stored = [];
    // 真错配现场：审校时记的是 origin/main，PR 的 base 却是 develop
    const gated = {
      id: '379', prNumber: '12', prGateSha: reviewedSha,
      review: { verdict: 'PASS', headSha: reviewedSha, patchId: onMain, patchBase: 'origin/main' },
    };
    const res = await restampIfHeadMoved({
      dir: wt, issue: gated, runCommand: makeMergedRun({ commands, head: merged, base: 'develop' }),
      store: async (_dir, patch) => { stored.push(patch); return { ok: true }; },
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, 'BASE_MISMATCH', `基线错配要给专用码，别混进笼统的 REVIEW_STALE：${JSON.stringify(res)}`);
    assert.match(String(res.reason ?? ''), /基线/, '原因里必须点名基线不一致');
    assert.match(String(res.reason ?? ''), /origin\/main/, '要写出审校时的基线');
    assert.match(String(res.reason ?? ''), /develop/, '要写出 PR 的基线');
    const posts = commands.filter((c) => Array.isArray(c) && c[0] === 'gh' && c.includes('POST'));
    assert.equal(posts.length, 0, `判不了等价就一个字的状态都不发：${JSON.stringify(posts)}`);
    assert.equal(stored.length, 0, '没盖章就不写台账');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#379 (e) 老台账没有 patchBase：回落 PR 的 baseRefName，并在回执里说明为什么回落', async () => {
  const root = tempRepo('legacy-base');
  try {
    const fx = await makeDevelopFixture(root);
    const { wt, reviewedSha, onDevelop } = fx;
    const merged = await advanceDevelopAndMerge(fx);

    const commands = [];
    const stored = [];
    const gated = {
      id: '379', prNumber: '12', prGateSha: reviewedSha,
      review: { verdict: 'PASS', headSha: reviewedSha, patchId: onDevelop },
    };
    const res = await restampIfHeadMoved({
      dir: wt, issue: gated, runCommand: makeMergedRun({ commands, head: merged, base: 'develop' }),
      store: async (_dir, patch) => { stored.push(patch); return { ok: true }; },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.restamped, true, '老记录按 PR base 算得出等价 → 照盖（不能把旧单永久卡死）');
    assert.match(String(res.baseNote ?? ''), /patchBase/, '回落必须留说明');
    assert.equal(stored.at(-1).prGatePatchId, onDevelop);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * #382 夹具：写侧落账的是**回落形态 `refs/heads/trunk`** —— 仓有 origin，但 origin 上没有 `trunk`
 * （`reviewBaseRef` 在 origin 找不到同名分支时会回落到本地同名分支并记 `refs/heads/<name>`）。
 *
 * trunk 比分支起点多一个**只有本机有**的提交，所以：
 * ① 审校时 `diff(merge-base(trunk, head1)=base .. head1)` = c1；
 * ② rebase 到 trunk 之后 `diff(trunk .. head2)` = 同一份内容 → patch-id 相等、sha 不同 ——
 *    「换头但内容等价」，正是闸侧必须走真算一遍的那条路径（sha 相同会被短路，咬不住这条洞）。
 */
async function makeLocalBaseFixture(root) {
  const server = join(root, 'server');
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  const g = async (cmd) => {
    const r = await rc(cmd, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`${cmd} => ${r.stderr}`);
    return r;
  };
  await g(`git init -q -b main "${server}"`);
  writeFileSync(join(server, 'base.txt'), 'BASE\n');
  await g(`git -C "${server}" add -A`);
  await g(`git -C "${server}" -c user.name=t -c user.email=t@t commit -q -m base`);
  await g(`git clone -q "${server}" "${repo}"`);
  // 本地独有基线：trunk 在 base 之上多一个提交，且**不推到 origin**
  await g(`git -C "${repo}" checkout -q -b trunk`);
  writeFileSync(join(repo, 'trunk-only.txt'), 'TRUNK\n');
  await g(`git -C "${repo}" add -A`);
  await g(`git -C "${repo}" -c user.name=t -c user.email=t@t commit -q -m trunk-only`);
  // 被审分支从 origin/main（= base）切出，不走 trunk —— 之后才 rebase 到 trunk 上
  await g(`git -C "${repo}" checkout -q --detach origin/main`);
  await g(`git -C "${repo}" branch --no-track issue-382`);
  await g(`git -C "${repo}" worktree add -q "${wt}" issue-382`);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  await g(`git -C "${wt}" add -A`);
  await g(`git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m pr-change`);
  const reviewedSha = await headSha(wt);
  // 写侧：`patchIdOf(wt, 'trunk')` 经 reviewBaseRef 回落到本地 refs/heads/trunk，落账的就是这个形态
  const reviewedPatch = patchIdOf(wt, 'trunk').patchId;
  const baseRef = reviewBaseRef(wt, { base: 'trunk' });
  await g(`git -C "${wt}" -c user.name=t -c user.email=t@t rebase -q trunk`);
  const rebased = await headSha(wt);
  return { repo, wt, reviewedSha, reviewedPatch, baseRef, rebased, g };
}

test('#382 账里基线是回落形态 refs/heads/trunk（origin 无同名分支）：不许 fetch → 照盖一次', async () => {
  const root = tempRepo('local-base');
  try {
    const { wt, reviewedSha, reviewedPatch, baseRef, rebased } = await makeLocalBaseFixture(root);
    // 夹具前提：写侧确实落的是**本地**引用（origin 没有 trunk），且换头之后内容指纹不变
    assert.equal(baseRef.ok, true, `夹具前提：${JSON.stringify(baseRef)}`);
    assert.equal(baseRef.ref, 'refs/heads/trunk', `夹具前提：origin 没有 trunk → 回落本地同名分支：${JSON.stringify(baseRef)}`);
    assert.match(String(baseRef.baseNote ?? ''), /回落/, '回落必须带 baseNote');
    assert.ok(reviewedPatch, '夹具前提：能算出审校那一刻的内容指纹');
    assert.notEqual(rebased, reviewedSha, '夹具前提：rebase 换掉了 head');
    assert.equal(
      patchIdOf(wt, 'refs/heads/trunk', rebased).patchId, reviewedPatch,
      '夹具前提：rebase 到 trunk 之后内容等价（同一份 patch-id）',
    );

    const commands = [];
    const stored = [];
    const gated = {
      id: '382', prNumber: '13', prGateSha: 'oldsha0000000000',
      review: { verdict: 'PASS', headSha: reviewedSha, patchId: reviewedPatch, patchBase: 'refs/heads/trunk' },
    };
    const res = await restampIfHeadMoved({
      dir: wt, issue: gated, runCommand: makeMergedRun({ commands, head: rebased, base: 'trunk' }),
      store: async (_dir, patch) => { stored.push(patch); return { ok: true }; },
    });
    // 旧口径在这里返回 { ok:false, code:'REVIEW_STALE', cause:'BASE_FETCH_FAILED' }：它拿 refs/heads/trunk
    // 去 `git fetch origin refs/heads/trunk`，origin 上没有 → 一单都盖不了，而结论本来就算得出来。
    assert.equal(res.ok, true, `本地基线不许再判 BASE_FETCH_FAILED：${JSON.stringify(res)}`);
    assert.equal(res.restamped, true, '内容等价就必须照盖（否则 gate/concerto 武装后 PR 永远 Expected）');
    const posts = commands.filter((c) => Array.isArray(c) && c[0] === 'gh' && c.includes('POST'));
    assert.equal(posts.length, 1, `只盖一次：${JSON.stringify(posts)}`);
    assert.ok(posts[0].includes(`repos/acme/app/statuses/${rebased}`), '盖章对象是换头后的新 sha');
    assert.equal(stored.at(-1).prGatePatchId, reviewedPatch, '写回的是账里那份指纹');
    assert.match(String(res.baseNote ?? ''), /本地/, `回执要写明这是本地基线，别静默当远端：${JSON.stringify(res)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#382 反证：账里基线是 origin/<origin 上没有的分支> 仍 BASE_FETCH_FAILED，零状态零台账', async () => {
  const root = tempRepo('ghost-base');
  try {
    const { wt, reviewedSha, reviewedPatch, rebased } = await makeLocalBaseFixture(root);
    const commands = [];
    const stored = [];
    const gated = {
      id: '382', prNumber: '13', prGateSha: 'oldsha0000000000',
      review: { verdict: 'PASS', headSha: reviewedSha, patchId: reviewedPatch, patchBase: 'origin/ghost' },
    };
    const res = await restampIfHeadMoved({
      dir: wt, issue: gated, runCommand: makeMergedRun({ commands, head: rebased, base: 'trunk' }),
      store: async (_dir, patch) => { stored.push(patch); return { ok: true }; },
    });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.cause, 'BASE_FETCH_FAILED', `远端引用抓不到仍是 BASE_FETCH_FAILED：${JSON.stringify(res)}`);
    assert.match(String(res.reason ?? ''), /ghost/, '原因要点名抓不到的分支');
    const posts = commands.filter((c) => Array.isArray(c) && c[0] === 'gh' && c.includes('POST'));
    assert.equal(posts.length, 0, `判不了等价就一个字的状态都不发：${JSON.stringify(posts)}`);
    assert.equal(stored.length, 0, '没盖章就不写台账');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
