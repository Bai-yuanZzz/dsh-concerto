// #135：mergeWorkspace 成功回执缺 mergedTree —— landMerge 的 fallback 与 tools-merge 文案都在读一个
// 不存在的字段。钉住：(a) 回执 mergedTree 就是 mergeCommit 的 tree（全长 sha，同一次 rev-parse）；
// (b) mergeCommit 是主干 HEAD；(c) code_merge 成功文案带 tree 前缀，不再落到「（分支 …）」兜底。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mergeWorkspace } from '../lib/concerto-dispatch.js';
import { buildMergeTool } from '../lib/tools-merge.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { runCommand as rc } from '../lib/runner.js';

async function makeRepo(id) {
  const repo = mkdtempSync(join(tmpdir(), `cs-tree-${id}-`));
  const g = async (cmd) => {
    const r = await rc(`git -C "${repo}" ${cmd}`, { timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${cmd} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
  await g('init -q -b main');
  await g('-c user.name=t -c user.email=t@t commit --allow-empty -q -m init');
  // 副本放仓库外：放里面会被主树当成未跟踪文件，漂移闸会拦。
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await g(`worktree add -q -b issue-${id} "${wt}"`);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  const c = await rc(`git -C "${wt}" add -A && git -C "${wt}" -c user.name=t -c user.email=t@t commit -q -m work`, { timeoutMs: 60000 });
  if (c.code !== 0) throw new Error(`worktree commit => ${c.code} ${c.stderr}`);
  await upsertIssue(repo, { id, status: 'REVIEW', worktree: wt, write_scope: ['**'], title: `mergedTree #${id}` });
  await stampReviewStart(repo, id); // 夹具没有真派单，起点按副本现 HEAD 手记
  await recordReview(repo, id, { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
  return { repo, wt };
}

async function cleanup(repo, wt) {
  await rc(`git -C "${repo}" worktree remove --force "${wt}"`, { timeoutMs: 30000 });
  for (const dir of [repo, wt]) {
    // Windows 上 worktree 刚被移除时目录句柄可能尚未释放，rmSync 自带重试；清理失败不掩盖测试结论。
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 忽略 */ }
  }
}

test('mergeWorkspace 回执带 mergedTree：等于 mergeCommit 的 tree，mergeCommit 是主干 HEAD', async () => {
  const { repo, wt } = await makeRepo('135a');
  try {
    const res = await mergeWorkspace({ issue: await getIssue(repo, '135a'), dir: repo, runCommand: (cmd, opts) => rc(cmd, opts) });
    assert.equal(res.ok, true, `mergeWorkspace 应成功：${JSON.stringify(res)}`);

    const head = String((await rc(`git -C "${repo}" rev-parse HEAD`, { timeoutMs: 30000 })).stdout ?? '').trim();
    assert.equal(res.mergeCommit, head, 'mergeCommit 应是主干 HEAD（合并提交本身）');
    assert.match(String(res.mergedTree), /^[0-9a-f]{40}$/, `mergedTree 应是全长 tree sha：${res.mergedTree}`);

    // `^{tree}` 的 `^` 在 cmd.exe 是转义符，整段加引号（sh 下同样合法）。
    const tree = String((await rc(`git -C "${repo}" rev-parse "${res.mergeCommit}^{tree}"`, { timeoutMs: 30000 })).stdout ?? '').trim();
    assert.equal(res.mergedTree, tree, 'mergedTree 必须是 mergeCommit 的 tree');
  } finally {
    await cleanup(repo, wt);
  }
});

test('code_merge 成功文案给 tree 前缀，不回落到「（分支 …）」', async () => {
  const { repo, wt } = await makeRepo('135b');
  try {
    const tool = buildMergeTool({ workDir: () => repo, runCommand: (cmd, opts) => rc(cmd, opts) });
    const out = await tool.execute({ id: '135b', action: 'merge' }, { agent: null });
    assert.equal(out.ok, true, `合并应成功：${out.report}`);
    assert.match(out.report, /（tree [0-9a-f]{8}/, `成功文案应带 tree 前缀：${out.report}`);
    assert.doesNotMatch(out.report, /（分支 /, `不该再落到分支名兜底：${out.report}`);
    assert.match(out.report, /主干提交 [0-9a-f]{8}/, '长期可追溯的合并提交仍要出现');
  } finally {
    await cleanup(repo, wt);
  }
});
