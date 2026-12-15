/**
 * Concerto PR 自检 —— 注入假 run，覆盖各种失败与 happy path，不触碰真 git/gh。
 *
 * #118：整段自检从 `lib/concerto-pr.js` 尾端原样搬出；由 barrel 在
 * `node lib/concerto-pr.js` 时动态引入，触发条件与拆分前一致。
 */

import { createPr, resolvePrDir, parsePorcelain, withGithubCloses, clearCleanedWorkspace } from './concerto-pr-create.js';

// ---------------------------------------------------------------------------
// 自检：注入假 run，覆盖各种失败与 happy path，不触碰真 git/gh。
// ---------------------------------------------------------------------------
{
  const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-pr demo FAIL: ${msg}`); };

  const commandText = (input) => Array.isArray(input) ? input.join(' ') : input;
  const makeRun = (map) => async (input) => {
    assert(Array.isArray(input), 'concerto-pr commands must use argv');
    const command = commandText(input);
    for (const [needle, res] of map) if (command.includes(needle)) return { code: 0, stdout: '', stderr: '', ...res };
    if (command.startsWith('gh pr list')) return { code: 0, stdout: '[]', stderr: '' };
    if (command === 'git rev-parse HEAD') return { code: 0, stdout: 'abc123\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };

  const prJson = (number, branch = 'issue/12', extra = {}) => JSON.stringify({
    id: `PR_${number}`, number, state: 'OPEN', url: `https://github.com/o/n/pull/${number}`,
    headRefName: branch, headRefOid: 'abc123', baseRefName: 'main',
    headRepository: { name: 'n' }, headRepositoryOwner: { login: 'o' }, isDraft: false,
    mergedAt: null, mergeCommit: null, ...extra,
  });

  // 缺 id
  {
    const r = await createPr({ dir: '/x', issue: {}, run: makeRun([]) });
    assert(r.code === 'NO_ISSUE_ID', '缺 id 应返回 NO_ISSUE_ID');
  }
  // 不是 git 仓库
  {
    const r = await createPr({ dir: '/x', issue: { id: 7 }, run: makeRun([['rev-parse --is-inside-work-tree', { code: 128, stderr: 'not a git repo' }]]) });
    assert(r.code === 'NOT_A_REPO', '非仓库应 NOT_A_REPO');
  }
  // gh 未登录
  {
    const r = await createPr({ dir: '/x', issue: { id: 7 }, run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 1, stderr: 'not logged in' }],
    ]) });
    assert(r.code === 'GH_NOT_AUTHED', 'gh 未登录应 GH_NOT_AUTHED');
  }
  // happy path：在 main 上、有改动、推送成功、PR 返回链接
  {
    const r = await createPr({ dir: '/x', issue: { id: 12, title: '修登录' }, run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0, stdout: 'Logged in' }],
      ['rev-parse --abbrev-ref HEAD', { code: 0, stdout: 'main\n' }],
      ['checkout -b', { code: 0 }],
      ['status --porcelain', { code: 0, stdout: ' M src/auth/login.ts\n' }],
      ['commit -m', { code: 0 }],
      ['push -u origin', { code: 0 }],
      ['gh pr create', { code: 0, stdout: 'https://github.com/o/n/pull/42\n' }],
      ['gh pr view 42', { code: 0, stdout: prJson(42) }],
    ]) });
    assert(r.ok === true, 'happy path 应 ok');
    assert(r.branch === 'issue/12', '分支名应为 issue/12');
    assert(r.url === 'https://github.com/o/n/pull/42', '应抓到 PR 链接');
    assert(r.prNumber === '42', 'PR number persisted for later reads');
    assert(r.prId === 'PR_42' && r.headSha === 'abc123' && r.baseBranch === 'main', 'complete PR identity');
  }
  // 推送失败
  {
    const r = await createPr({ dir: '/x', issue: { id: 9 }, run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0 }],
      ['rev-parse --abbrev-ref HEAD', { code: 0, stdout: 'main\n' }],
      ['checkout -b', { code: 0 }],
      ['status --porcelain', { code: 0, stdout: '' }],
      ['push -u origin', { code: 1, stderr: 'rejected' }],
    ]) });
    assert(r.code === 'PUSH_FAILED', '推送失败应 PUSH_FAILED');
  }

  // resolvePrDir：issue.worktree 优先 → 仓库根
  {
    assert(resolvePrDir({ dir: '/repo', issue: { worktree: '/wt/12' } }) === '/wt/12', 'issue.worktree 优先');
    assert(resolvePrDir({ dir: '/repo', issue: {} }) === '/repo', '无 worktree 退回仓库根');
  }
  // parsePorcelain：解析改动文件（含 M/A/?? 前缀）
  {
    assert(JSON.stringify(parsePorcelain(' M src/a.ts\n?? src/b.ts\nA  src/c.ts\n')) === JSON.stringify(['src/a.ts', 'src/b.ts', 'src/c.ts']), 'parsePorcelain 三条');
    assert(parsePorcelain('').length === 0, 'parsePorcelain 空');
  }

  // C3：fork 场景 —— prRepo 与 prHeadOwner 要拼进 gh pr create 命令
  {
    let cmd = '';
    let createArgv = [];
    const recRun = async (input) => {
      assert(Array.isArray(input), 'fork commands use argv');
      const command = commandText(input);
      if (command.includes('gh pr create')) { cmd = command; createArgv = input; }
      for (const [needle, res] of [
        ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
        ['gh auth status', { code: 0, stdout: 'Logged in' }],
        ['rev-parse --abbrev-ref HEAD', { code: 0, stdout: 'main\n' }],
        ['checkout -b', { code: 0 }],
        ['status --porcelain', { code: 0, stdout: '' }],
        ['push -u origin', { code: 0 }],
        ['gh pr create', { code: 0, stdout: 'https://github.com/up/next/pull/7\n' }],
      ]) if (command.includes(needle)) return { code: 0, stdout: '', stderr: '', ...res };
      if (command.startsWith('gh pr list')) return { code: 0, stdout: '[]', stderr: '' };
      if (command === 'git rev-parse HEAD') return { code: 0, stdout: 'abc123\n', stderr: '' };
      if (command.startsWith('gh pr view')) {
        const number = command.match(/^gh pr view (\d+)/)?.[1];
        const branch = cmd.match(/--head (?:[^ ]+:)?([^ ]+)/)?.[1];
        const owner = createArgv[createArgv.indexOf('--head') + 1]?.split(':')[0] || 'o';
        return { code: 0, stdout: prJson(number, branch, { url: `https://github.com/up/next/pull/${number}`, headRepositoryOwner: { login: owner } }), stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    await createPr({ dir: '/x', issue: { id: 5, title: 't' }, prRepo: 'up/next', prHeadOwner: 'white-gamerzzz', run: recRun });
    assert(cmd.includes('--repo up/next'), 'fork: --repo 指向目标仓库，got ' + cmd);
    assert(cmd.includes('--head white-gamerzzz:issue/5'), 'fork: --head 带 owner 前缀，got ' + cmd);
    // 不给 prRepo/prHeadOwner 时不该出现这些参数
    cmd = '';
    await createPr({ dir: '/x', issue: { id: 6, title: 't' }, run: recRun });
    assert(!cmd.includes('--repo') && cmd.includes('--head issue/6'), 'plain: 无 --repo，--head 只 branches');
  }

  // 幂等：同 head/base 的 OPEN/MERGED 直接认领，不再 create/push。
  for (const state of ['OPEN', 'MERGED']) {
    let creates = 0;
    let pushes = 0;
    const baseRun = makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0 }],
      ['gh pr list', { code: 0, stdout: `[${prJson(51, 'issue/8', { state, mergedAt: state === 'MERGED' ? '2026-01-01T00:00:00Z' : null })}]` }],
    ]);
    const r = await createPr({ dir: '/x', issue: { id: 8 }, run: async (input) => {
      const command = commandText(input);
      if (command.startsWith('gh pr create')) creates += 1;
      if (command.startsWith('git push')) pushes += 1;
      return baseRun(input);
    } });
    assert(r.ok && r.prId === 'PR_51' && creates === 0 && pushes === 0, `${state} PR adopted without create/push`);
  }

  // 旧 attempt 的 OPEN PR 必须挡住，且不能推分支覆盖。
  {
    let pushed = false;
    const baseRun = makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0 }],
      ['gh pr list', { code: 0, stdout: `[${prJson(52)}]` }],
    ]);
    const r = await createPr({ dir: '/x', issue: { id: 12, attempt: 2, prNumber: '52', prAttempt: 1 }, run: async (input) => {
      const command = commandText(input);
      if (command.startsWith('git push')) pushed = true;
      return baseRun(input);
    } });
    assert(r.code === 'PR_ATTEMPT_CONFLICT' && !pushed, 'old OPEN attempt blocks before push');
  }

  // owner 客户端过滤，gh --head 永远只收 branch。
  {
    let listArgv;
    const rows = `[${prJson(56, 'issue/8', { headRepositoryOwner: { login: 'fork' } })},${prJson(57, 'issue/8')}]`;
    const r = await createPr({ dir: '/x', issue: { id: 8 }, prHeadOwner: 'o', run: async (input) => {
      if (input[0] === 'gh' && input[1] === 'pr' && input[2] === 'list') { listArgv = input; return { code: 0, stdout: rows, stderr: '' }; }
      return makeRun([
        ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }], ['gh auth status', { code: 0 }],
      ])(input);
    } });
    assert(r.ok && r.prNumber === '57', 'owner mismatch is filtered client-side');
    assert(listArgv[listArgv.indexOf('--head') + 1] === 'issue/8' && !listArgv.includes('o:issue/8'), 'gh list head excludes owner');
  }

  // 匹配 PR 身份不完整立即失败，且不能 checkout/push/create。
  {
    const incomplete = JSON.parse(prJson(58)); delete incomplete.id;
    let continued = false;
    const r = await createPr({ dir: '/x', issue: { id: 12 }, run: async (input) => {
      if (['checkout', 'push'].includes(input[1]) || input[2] === 'create') continued = true;
      return makeRun([
        ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }], ['gh auth status', { code: 0 }],
        ['gh pr list', { code: 0, stdout: JSON.stringify([incomplete]) }],
      ])(input);
    } });
    assert(r.code === 'PR_IDENTITY_FAILED' && !continued, 'incomplete matched PR blocks all mutations');
  }

  // create 成功回读必须校验 owner 与 SHA。
  for (const extra of [{ headRepositoryOwner: { login: 'attacker' } }, { headRefOid: 'other-sha' }]) {
    const r = await createPr({ dir: '/x', issue: { id: 12 }, prHeadOwner: 'o', run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }], ['gh auth status', { code: 0 }],
      ['gh pr create', { code: 0, stdout: 'https://github.com/o/n/pull/59' }],
      ['gh pr view 59', { code: 0, stdout: prJson(59, 'issue/12', extra) }],
    ]) });
    assert(r.code === 'PR_IDENTITY_FAILED', 'successful create rejects owner/SHA mismatch');
  }

  // 不可信参数保持单一 argv 元素，不经 shell 拼接。
  {
    const title = 'title";$(touch SHOULD_NOT_EXIST)&';
    const body = 'body\n";$(touch SHOULD_NOT_EXIST)&';
    const base = 'main;$(touch SHOULD_NOT_EXIST)';
    const id = '12";$(touch SHOULD_NOT_EXIST)&';
    const prRepo = 'o/n;$(touch SHOULD_NOT_EXIST)';
    const prHeadOwner = 'owner;$(touch SHOULD_NOT_EXIST)';
    let createArgv;
    const r = await createPr({ dir: '/x', issue: { id, title, body }, base, prRepo, prHeadOwner, run: async (input) => {
      if (input[2] === 'create') createArgv = input;
      return makeRun([
        ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }], ['gh auth status', { code: 0 }],
        ['status --porcelain', { code: 0, stdout: ' M x' }],
        ['gh pr create', { code: 0, stdout: 'https://github.com/o/n/pull/60' }],
      ])(input);
    } });
    assert(!r.ok && createArgv, 'injection-shaped create is contained');
    assert(createArgv[createArgv.indexOf('--title') + 1] === title, 'title remains one argv');
    assert(createArgv[createArgv.indexOf('--body') + 1].startsWith(body), 'body remains one argv');
    assert(createArgv[createArgv.indexOf('--base') + 1] === base, 'base remains one argv');
    assert(createArgv[createArgv.indexOf('--repo') + 1] === prRepo, 'repo remains one argv');
    assert(createArgv[createArgv.indexOf('--head') + 1] === `${prHeadOwner}:issue/${id}`, 'owner/branch remain one argv');
  }

  // create 抛错但输出带 PR URL：只按该 number 回读并完整校验。
  {
    let views = 0;
    const r = await createPr({ dir: '/x', issue: { id: 12 }, run: async (input) => {
      const command = commandText(input);
      if (command.startsWith('gh pr create')) throw new Error('socket reset; created https://github.com/o/n/pull/53');
      if (command.startsWith('gh pr view 53')) { views += 1; return { code: 0, stdout: prJson(53), stderr: '' }; }
      return makeRun([
        ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
        ['gh auth status', { code: 0 }],
      ])(input);
    } });
    assert(r.ok && r.prNumber === '53' && views === 1, 'post-error numbered read adopts verified PR');
  }

  // create 失败且重查不到匹配 PR：明确失败，不伪造身份。
  {
    const r = await createPr({ dir: '/x', issue: { id: 12 }, run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0 }],
      ['gh pr create', { code: 1, stderr: 'network down' }],
    ]) });
    assert(!r.ok && r.code === 'PR_FAILED' && r.reason.includes('没有可回读的 PR URL'), 'unconfirmed create stays failed');
  }

  // CLOSED 未合并不认领，可以继续创建新 PR。
  {
    const r = await createPr({ dir: '/x', issue: { id: 12 }, run: makeRun([
      ['rev-parse --is-inside-work-tree', { code: 0, stdout: 'true' }],
      ['gh auth status', { code: 0 }],
      ['gh pr list', { code: 0, stdout: `[${prJson(54, 'issue/12', { state: 'CLOSED' })}]` }],
      ['gh pr create', { code: 0, stdout: 'https://github.com/o/n/pull/55\n' }],
      ['gh pr view 55', { code: 0, stdout: prJson(55) }],
    ]) });
    assert(r.ok && r.prNumber === '55', 'closed unmerged PR does not block replacement');
  }

  assert(withGithubCloses('实现', '99') === '实现\n\nCloses #99', 'GitHub number gets standalone Closes');
  const safeBody = withGithubCloses('cLoSeS #12\nFixed: o/n#13\nResolve https://github.com/o/n/issues/14\n```md\nCloses #15\n```', '99');
  assert(safeBody === 'Related to #12\nRelated to o/n#13\nRelated to https://github.com/o/n/issues/14\n```md\nCloses #15\n```\n\nCloses #99', 'existing directives neutralized outside fences only');
  assert(safeBody.match(/^Closes #99$/gm).length === 1, 'exactly one active closing directive');
  assert(withGithubCloses('Closes #3\r\n~~~\r\nCloses #4\r\n~~~\r\nresolves #5', '') === 'Related to #3\r\n~~~\r\nCloses #4\r\n~~~\r\nRelated to #5', 'local-only body neutralizes directives and handles CRLF fences');
  assert(withGithubCloses('```inline```\ncloses GH-6', '') === '```inline```\nRelated to GH-6', 'inline backticks do not hide closing directives');
  assert(withGithubCloses('````js\nexample', '99') === '````js\nexample\n````\n\nCloses #99', 'unclosed backtick fence is closed before Closes');
  assert(withGithubCloses('~~~js\r\nexample', '99') === '~~~js\r\nexample\r\n~~~\n\nCloses #99', 'unclosed tilde fence preserves CRLF before Closes');

  const cleanupWrites = [];
  const cleanupStore = async (dir, patch) => { cleanupWrites.push(patch); return patch; };
  await clearCleanedWorkspace('/repo', { id: '3' }, { ok: true }, cleanupStore);
  await clearCleanedWorkspace('/repo', { id: '3' }, { ok: true, reason: 'already gone' }, cleanupStore);
  await clearCleanedWorkspace('/repo', { id: '3' }, { ok: false }, cleanupStore);
  assert(cleanupWrites.length === 2 && cleanupWrites.every((patch) => patch.worktree === ''), 'successful/already-gone cleanup clears pointer; failure preserves it');

  console.log('concerto-pr: demo OK');
}
