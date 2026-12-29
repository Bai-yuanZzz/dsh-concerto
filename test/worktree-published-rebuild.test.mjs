// #414：已推送/已合并的单，分支 ref 与副本目录都被清理干净（`cleanupMergedPrCopies` 的 deleteBranch）
// 之后又派单 —— `branchTraceOf` 三条证据全空，于是被当成「全新单」从当前 HEAD 建空分支：
// 本地提交成孤儿、审校对着空树审（#403 的实证路径）。
// 现场一律取**清理链真正会跑的状态**（`status=DONE && remoteMerged=true`，见 lib/watcher-sync.js:61），
// 两道判据各测一次、互不指望：
//   ① 副本层（`ensureWorktree` → publishedTraceOf 不再豁免 DONE）→ BRANCH_PUSHED_ALREADY，不建分支、不起会话；
//   ② 反证 ①：分支上还有未合并提交（副本被拆、分支留着）→ 重派复用，`main..issue-N` 计数不减；
//   ③ 反证 ①：同一现场派审校 → 派单前就拒，不产生 reviewer 会话（不落 review / reviewerChildId）；
//   ④ 入口层（`dispatchSubmitAction` 的 DONE 闸）→ ISSUE_ALREADY_CLOSED，在建副本之前就拒。
// 全部用真 git（临时仓 + 真 worktree + 真提交），不 mock。
import './helpers/coordinate-home.mjs'; // 必须第一行：把 marks.json 落盘目录挪出生产目录
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { dispatchIssue } from '../lib/concerto-dispatch.js';
import { dispatchSubmitAction } from '../lib/tools-concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks } from '../lib/session-roles.js';
import { runCommand as rc } from '../lib/runner.js';

async function git(cwd, cmd) {
  const r = await rc(`git -C "${cwd}" ${cmd}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${cmd} 失败：${r.stderr || r.stdout}`);
  return r;
}

async function makeRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-414-${label}-`));
  await git(dir, 'init -q -b main');
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'f.txt'), 'BASE\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m base');
  return dir;
}

/** 假执行器：老会话一律判「活着」（#220 的夹具形状）—— 这里要测的是副本重建与派单前拒，不是判活。 */
function subs() {
  const calls = [];
  return {
    calls,
    ex: {
      kind: 'fake', adapter: 'fake', caps: { sandbox: true },
      listDescendants: async () => [],
      list: async () => [],
      isLive: () => true,
      liveness: async () => 'alive',
      start: async (spec) => { calls.push(spec); return { childId: spec?.childId ?? `cs-414-${calls.length}` }; },
      send: async () => ({ ok: true }),
    },
  };
}

/** 派一次实现者：副本与分支就位，再在副本里真提交一条实现。 */
async function implement(dir, id) {
  const w = await dispatchIssue({
    dir, parent: { id: 'cs-414-parent' }, executor: subs().ex, agents: {}, runCommand: rc,
    issue: { id, title: 't', folders: ['lib'] }, prompt: '实现',
  });
  assert.equal(w.ok, true, `实现者派单要成功：${JSON.stringify(w)}`);
  writeFileSync(join(w.worktree, 'work.txt'), 'THE WORK\n');
  await git(w.worktree, 'add -A');
  await git(w.worktree, '-c user.name=t -c user.email=t@t commit -q -m "issue-414 work"');
  const head = (await git(w.worktree, 'rev-parse HEAD')).stdout.trim();
  return { worktree: w.worktree, head };
}

/** 模拟清理：副本目录 + 分支 ref + reflog 文件一起没（`cleanupMergedPrCopies` 的现场）。 */
async function wipeCopy(dir, worktree, id) {
  await git(dir, `worktree remove --force "${worktree}"`);
  await git(dir, `branch -D "issue-${id}"`);
  assert.equal(existsSync(worktree), false, '前置：副本目录没了');
}

/** 清理链真正的现场：PR 已合并、成果已推（headSha/prNumber/remoteMerged 在册），分支与副本都被扫掉。 */
async function mergedAndWiped(dir, label) {
  const id = `4140${label}`;
  const made = await implement(dir, id);
  await wipeCopy(dir, made.worktree, id);
  const row = await upsertIssue(dir, {
    id, title: 't', folders: ['lib'], status: 'DONE', headSha: made.head,
    prNumber: 98, remoteMerged: true,
  });
  assert.ok(row && row.ok !== false, `前置：台账要能写成已合并的 DONE 现场：${JSON.stringify(row)}`);
  return { id, head: made.head };
}

test('#414 ① 已合并被清理的 DONE 单（副本层判据）：分支与副本都没了 → BRANCH_PUSHED_ALREADY，不建分支、不起会话', async () => {
  const dir = await makeRepo('published');
  try {
    const { id, head } = await mergedAndWiped(dir, 1);

    const stub = subs();
    const r = await dispatchIssue({
      dir, parent: { id: 'cs-414-parent' }, executor: stub.ex, agents: {}, runCommand: rc,
      issue: await getIssue(dir, id), prompt: '接着干',
    });
    assert.equal(r.ok, false, `已推送的单重派要拒：${JSON.stringify(r)}`);
    assert.equal(r.code, 'BRANCH_PUSHED_ALREADY');
    assert.match(r.reason, new RegExp(head), `reason 要点名成果在哪（headSha）：${r.reason}`);
    assert.match(r.reason, /#98/, `reason 要带 PR 号：${r.reason}`);
    // 字符串拼接而非模板插值：正则是 shell-template-injection 判据的 sink。
    assert.match(r.reason, new RegExp('git branch "issue-' + id + '"'), `reason 要给出口命令：${r.reason}`);
    assert.equal(stub.calls.length, 0, '被拒的派单不起会话');
    const branches = (await git(dir, 'branch --list')).stdout;
    assert.equal(branches.split('\n').filter((l) => l.includes(`issue-${id}`)).length, 0,
      `一条 issue-${id} 分支都不许建出来：${branches}`);
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#414 ② 反证：分支上有未合并提交、副本被拆 → 重派复用分支，计数不减', async () => {
  const dir = await makeRepo('reuse');
  const id = '41402';
  try {
    const { worktree } = await implement(dir, id);
    const before = (await git(dir, `rev-list --count main.."issue-${id}"`)).stdout.trim();
    assert.equal(before, '1', '前置：分支上有一条未合并实现');
    await git(dir, `worktree remove --force "${worktree}"`);
    assert.equal(existsSync(worktree), false, '前置：只拆了副本目录，分支留着');

    const r = await dispatchIssue({
      dir, parent: { id: 'cs-414-parent' }, executor: subs().ex, agents: {}, runCommand: rc,
      issue: await getIssue(dir, id), prompt: '接着干',
    });
    assert.equal(r.ok, true, `分支还在就该照常重建副本：${JSON.stringify(r)}`);
    const after = (await git(dir, `rev-list --count main.."issue-${id}"`)).stdout.trim();
    assert.equal(after, before, `提交一条都不许少（重建不该重置分支）：before=${before} after=${after}`);
    assert.ok(existsSync(join(r.worktree, '.git')), '副本目录回来了');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#414 ③ 反证：同一现场派审校 → 派单前拒，不产生 reviewer 会话', async () => {
  const dir = await makeRepo('review');
  try {
    const { id } = await mergedAndWiped(dir, 3);

    const stub = subs();
    const r = await dispatchIssue({
      dir, parent: { id: 'cs-414-parent' }, executor: stub.ex, agents: {}, runCommand: rc,
      issue: await getIssue(dir, id), role: 'reviewer', prompt: `审 #${id}`,
    });
    assert.equal(r.ok, false, `空副本派审校要被拒：${JSON.stringify(r)}`);
    assert.equal(r.code, 'BRANCH_PUSHED_ALREADY');
    assert.equal(stub.calls.length, 0, '被拒的审校不起会话');
    const row = await getIssue(dir, id);
    assert.equal(row.review, undefined, '被拒的审校不落 review 记录');
    assert.ok(!row.reviewerChildId, '被拒的审校不登记 reviewerChildId');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#414 ④ 入口层判据：DONE 单派单 → ISSUE_ALREADY_CLOSED，建副本之前就拒（中止单给重开出口）', async () => {
  const dir = await makeRepo('entry');
  try {
    const { id } = await mergedAndWiped(dir, 4);
    // 工具入口只用到这几个 dep：DONE 闸在 normalizeIssue / gitGate / buildIssuePrompt 之前。
    const deps = { resolveIssueDir: () => dir, runCommand: rc };
    const r = await dispatchSubmitAction({
      deps, args: { id }, exec: { agent: { id: 'cs-414-parent' } }, dir, action: 'dispatch',
    });
    assert.equal(r.ok, false, `DONE 单派单要拒：${JSON.stringify(r)}`);
    assert.equal(r.code, 'ISSUE_ALREADY_CLOSED');
    assert.match(r.report, /DONE/, `回执要说清为什么拒：${r.report}`);
    assert.match(r.report, /regress/, `已合并的 DONE 要给出后续出口：${r.report}`);
    const branches = (await git(dir, 'branch --list')).stdout;
    assert.equal(branches.split('\n').filter((l) => l.includes(`issue-${id}`)).length, 0,
      `入口层拒掉时一条分支都不许建出来：${branches}`);
    assert.equal((await getIssue(dir, id))?.status, 'DONE', '台账状态一个字不动');

    // 中止单（cancel → DONE + abandoned）没有 headSha/prNumber，判据同样要拦，且给的是「重开再派」出口。
    await upsertIssue(dir, { id: '41405', title: 't2', folders: ['lib'], status: 'DONE', closedReason: 'abandoned' });
    const ab = await dispatchSubmitAction({
      deps, args: { id: '41405' }, exec: { agent: { id: 'cs-414-parent' } }, dir, action: 'dispatch',
    });
    assert.equal(ab.code, 'ISSUE_ALREADY_CLOSED', `中止单也要拦：${JSON.stringify(ab)}`);
    assert.match(ab.report, /set id=41405 status=READY/, `中止单要给出重开命令：${ab.report}`);
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});

// 三审：`publishedTraceOf` 以前 `catch { return null }` —— 台账读不到就等于「没有痕迹」，
// 照样按全新单建空分支（fail-open）。现在读不到 / 解析失败回 `LEDGER_UNREADABLE`，不建分支。
// 反证：去掉 `readErrors` 那一段（退回 fail-open），本用例必须红。
test('#414 ⑤ 台账文件损坏/不可读：判不了就不建分支（LEDGER_UNREADABLE，fail-closed）', async () => {
  const dir = await makeRepo('unreadable');
  const id = '41406';
  try {
    // 台账实体面坏掉，且坏得持久：同名 `.json` 是个**目录**，读正文必炸、改名留档也留不成，
    // 于是每次 `loadIssues` 都会把这次降级记进 `readErrors`（真实坏文件的形态：读不出来）。
    mkdirSync(join(dir, '.Concerto', 'issues', `${id}.json`), { recursive: true });
    const stub = subs();
    const r = await dispatchIssue({
      dir, parent: { id: 'cs-414-parent' }, executor: stub.ex, agents: {}, runCommand: rc,
      issue: { id, title: 't', folders: ['lib'] }, prompt: '干活',
    });
    assert.equal(r.ok, false, `台账读不动时不许按全新单建副本：${JSON.stringify(r)}`);
    assert.equal(r.code, 'LEDGER_UNREADABLE');
    assert.match(r.reason, /台账/, `reason 要说清是台账判不了：${r.reason}`);
    assert.equal(stub.calls.length, 0, '判不了不起会话');
    const branches = (await git(dir, 'branch --list')).stdout;
    assert.equal(branches.split('\n').filter((l) => l.includes(`issue-${id}`)).length, 0,
      `判不了时一条 issue-${id} 分支都不许建：${branches}`);

    // 同一现场另一种形态：坏行**已经被上一次读盘改名留档**（`.json.bad-<ts>`），这一行从此不在
    // 扫描口径里 —— 若判据只认「本次读盘的 readErrors」，第二次派单就会把它当「这单不存在」，
    // 又是 fail-open。留档文件本身要能证明「这一行读不出来」。
    const id2 = '41407';
    writeFileSync(join(dir, '.Concerto', 'issues', `${id2}.json.bad-1700000000000`), '{坏掉了');
    const stub2 = subs();
    const r2 = await dispatchIssue({
      dir, parent: { id: 'cs-414-parent' }, executor: stub2.ex, agents: {}, runCommand: rc,
      issue: { id: id2, title: 't', folders: ['lib'] }, prompt: '干活',
    });
    assert.equal(r2.code, 'LEDGER_UNREADABLE', `坏行留档也要判「判不了」：${JSON.stringify(r2)}`);
    assert.equal(stub2.calls.length, 0, '判不了不起会话');
    const branches2 = (await git(dir, 'branch --list')).stdout;
    assert.equal(branches2.split('\n').filter((l) => l.includes(`issue-${id2}`)).length, 0,
      `坏行留档时也不许建 issue-${id2} 分支：${branches2}`);
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});
// ⑤ 的第二形态：坏行已经被**上一次**读盘改名成 `.json.bad-<ts>` 留档了 —— 现场看起来是「台账干净、这单不存在」。
// 只认本次读盘的 `readErrors` 会在这一步退回 fail-open（把「读不出来」读成「这单不存在」），
// 所以 `loadIssues` 把 `.bad-` 留档也算一条，跨次可判。
test('#414 ⑥ 坏行已被改名留档：跨次仍判不了（LEDGER_UNREADABLE，不按「这单不存在」建分支）', async () => {
  const dir = await makeRepo('renamed-bad');
  const id = '41407';
  try {
    const issuesDir = join(dir, '.Concerto', 'issues');
    mkdirSync(issuesDir, { recursive: true });
    writeFileSync(join(issuesDir, `${id}.json.bad-1756000000000`), '{"id":"41407","status":"DONE","headSh');
    const stub = subs();
    const r = await dispatchIssue({
      dir, parent: { id: 'cs-414-parent' }, executor: stub.ex, agents: {}, runCommand: rc,
      issue: { id, title: 't', folders: ['lib'] }, prompt: '干活',
    });
    assert.equal(r.ok, false, `坏行留档还在时不许当「这单不存在」建分支：${JSON.stringify(r)}`);
    assert.equal(r.code, 'LEDGER_UNREADABLE');
    assert.match(r.reason, /台账/, `reason 要说清是台账判不了：${r.reason}`);
    assert.equal(stub.calls.length, 0, '判不了不起会话');
  } finally {
    clearMarks();
    rmSync(dir, { recursive: true, force: true });
  }
});
