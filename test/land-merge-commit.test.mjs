// #128：landMerge 从不写 mergeCommit —— 台账丢合并提交号，自动合并后 code_merge 报 NO_WORKSPACE 却不说「已合并」。
// 钉住：真 git 时序（建仓→副本提交→审校 PASS→mergeWorkspace→landMerge）里，
// (a) status DONE；(b) mergeCommit 非空且 git cat-file 查得到；(c) 副本 worktree 已拆；
// (d) 再跑一次 mergeWorkspace 回 NO_WORKSPACE 且 reason 指向「已合并」而不是空白。
import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mergeWorkspace, landMerge } from '../lib/concerto-dispatch.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { upsertIssue, getIssue } from '../lib/concerto-store.js';
import { runCommand as rc } from '../lib/runner.js';

async function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'cs-land128-'));
  // #358：建仓 / 提交改 argv（shell:false，省一次 cmd.exe 往返）。
  const g = async (args, cwd = repo) => {
    const r = await rc(['git', '-C', cwd, ...args], { cwd, timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
  await g(['init', '-q', '-b', 'main']);
  await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'init']);
  // 副本放仓库外：放里面会被主树当成未跟踪文件，漂移闸会拦。
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await g(['worktree', 'add', '-q', '-b', 'issue-128', wt]);
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  await g(['add', '-A'], wt);
  await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'work'], wt);
  await upsertIssue(repo, { id: '128', status: 'REVIEW', worktree: wt, write_scope: ['**'], title: 'landMerge 写 mergeCommit' });
  await stampReviewStart(repo, '128'); // 夹具没有真派单，起点按副本现 HEAD 手记（真派单路径见 review-dirty-tree ②/⑧）
  await recordReview(repo, '128', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
  return { repo, wt };
}

function cleanup(repo, wt) {
  void rc(['git', '-C', repo, 'worktree', 'remove', '--force', wt], { timeoutMs: 30000 });
  rmSync(repo, { recursive: true, force: true });
  rmSync(wt, { recursive: true, force: true });
}

test('mergeWorkspace + landMerge 落台账 mergeCommit，已合并单再合回 ALREADY_MERGED 且说明已合并', async () => {
  const { repo, wt } = await makeRepo();
  try {
    const res = await mergeWorkspace({ issue: await getIssue(repo, '128'), dir: repo, runCommand: (cmd, opts) => rc(cmd, opts) });
    assert.equal(res.ok, true, `mergeWorkspace 应成功：${JSON.stringify(res)}`);

    // 选了「调用方传 mergeCommit」方案：landMerge 接收 mergeWorkspace 回执里的 sha，settleIssue 之前先落账。
    await landMerge({ dir: repo, issue: await getIssue(repo, '128'), id: '128', runCommand: (cmd, opts) => rc(cmd, opts), mergeCommit: res.mergeCommit });

    // (a) status DONE
    const row = await getIssue(repo, '128');
    assert.equal(row.status, 'DONE', '落地后应是 DONE');
    // (b) mergeCommit 非空且在主干 git 对象库里查得到
    assert.ok(row.mergeCommit, `mergeCommit 应在册：${JSON.stringify(row)}`);
    const cat = await rc(['git', '-C', repo, 'cat-file', '-t', row.mergeCommit], { timeoutMs: 30000 });
    assert.equal(cat.code, 0, `mergeCommit 应是真实提交：${row.mergeCommit}`);
    assert.equal(String(cat.stdout).trim(), 'commit');
    const msg = await rc(['git', '-C', repo, 'log', '-1', '--format=%s', row.mergeCommit], { timeoutMs: 30000 });
    assert.equal(String(msg.stdout).trim(), 'merge issue-128', 'sha 应就是这单的合并提交');
    // (c) 副本 worktree 已拆
    const { existsSync } = await import('node:fs');
    assert.equal(existsSync(wt), false, '副本 worktree 应已拆');

    // (d) 再合一次：ALREADY_MERGED 且 reason 说清「已合并」
    // #129 起这个码由 NO_WORKSPACE 换成 ALREADY_MERGED（判定排在 NO_WORKSPACE 之前）。
    const again = await mergeWorkspace({ issue: await getIssue(repo, '128'), dir: repo, runCommand: (cmd, opts) => rc(cmd, opts) });
    assert.equal(again.ok, false);
    assert.equal(again.code, 'ALREADY_MERGED');
    assert.match(again.reason, /已于 .* 合进主干/, `reason 应指向已合一事：${again.reason}`);
    assert.ok(again.reason.includes(String(row.mergeCommit).slice(0, 8)), `reason 应带上可追溯的提交号前缀：${again.reason}`);
  } finally {
    cleanup(repo, wt);
  }
});
