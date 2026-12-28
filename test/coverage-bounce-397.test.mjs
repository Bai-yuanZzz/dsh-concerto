import './helpers/coordinate-home.mjs';
/**
 * #397：审校 PASS 缺 `TEST-COVERAGE: executed=<n>/<m>` 行时，结算侧先回冲一次
 * （向**同一**审校会话要那一行），而不是把一份有效结论连同那行字一起丢掉。
 *
 * 旧行为：PASS 照常落账，合并闸判 REVIEW_NO_COVERAGE 拒 —— 评审做完了、结论也给了，
 * 却因为少一行机器可解析的声明整轮作废（#394 连丢两轮，最后靠主管 skipReview 放行）。
 * 新行为：第一次结算只落 `review.bounce` + 发一条补行请求，verdict 不入账；
 * 第二次结算带行 → 正常入账并补 `resolvedAt/secondPass`；仍缺行 → 按现行为落 verdict 并记
 * `unresolved:true`（合并闸的拒绝文案据此点出「已试过一次」）。回冲次数恒为 1。
 *
 * 用例按**生产形状**跑：审校会话不进在飞表（`CONCERTO_CHILDREN` 恒空），登记只由派单写一次，
 * 第一次结算末尾 `unmarkSettled` 会把它抹掉 —— 第二轮的归属只能来自台账里的回冲记录。
 * 以前这里每次结算都 `clearMarks(); markChild(...)` 并往在飞表塞一条，等于给了第二轮一个
 * 生产里不存在的入口，于是「第二轮没人接」这个真问题在用例里查不出来。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { mergeWorkspace as rawMergeWorkspace, prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild } from '../lib/session-roles.js';
import { authorizeWorkspace, unauthorizeWorkspace } from '../lib/concerto-workspaces.js';
import { createChildEnd } from '../lib/index-child-end.js';
import { parseTestCoverage } from '../lib/concerto-review-parse.js';
import { ROOT_AGENT } from './helpers/root-agent.mjs';
import { gitDouble } from './git-double.mjs';

// #326：skip* 身份闸只认根会话；本文件测的是缺行语义，统一以主 Agent 身份调。
const mergeWorkspace = (opts) => rawMergeWorkspace({ agent: ROOT_AGENT, ...opts });

const REPORT_NO_COVERAGE = '问题：无\n做法：看过 diff\nVERDICT: PASS';
const REPORT_WITH_COVERAGE = '问题：无\n做法：看过 diff\nTEST-COVERAGE: executed=2/2\nVERDICT: PASS';
const REPORT_NO_VERDICT = '看完了，没什么问题。';

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-coverage-bounce-'));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  for (const args of ['add -A', '-c user.name=t -c user.email=t@t commit -q -m base']) {
    // gate: safe cwd 是同目录 mkdtemp，args 是写死字面量
    const r = await runCommand(`git -C "${dir}" ${args}`, { cwd: dir, timeoutMs: 60000 });
    assert.equal(r.code, 0, `git ${args} 失败：${r.stderr}`);
  }
  // 结算第二轮要按 childId 回查台账，而台账是「每仓库一份」—— 仓库必须登记在授权清单里
  // （生产上这台机器能被派单的仓库本来就都在清单里）。
  await authorizeWorkspace(dir);
  return dir;
}

/**
 * 建一条在待合并区的单，并把审校起点（startedAtSha）盖好 —— recordReview 认这个起点。
 * @returns {Promise<string>} 审校会话的副本路径（派单登记要用它回推台账目录）
 */
async function seedIssue(dir, issueId) {
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  await upsertIssue(dir, { id: issueId, title: 't', status: 'REVIEW', worktree: prepared.worktree });
  // gate: safe cwd 是 prepareIssue 现建的副本；命令写死
  const head = await runCommand(`git -C "${prepared.worktree}" rev-parse HEAD`, { cwd: prepared.worktree, timeoutMs: 60000 });
  assert.equal(head.code, 0, head.stderr);
  await upsertIssue(dir, {
    id: issueId,
    review: { startedAtSha: String(head.stdout).trim(), startedAt: new Date().toISOString() },
  });
  return prepared.worktree;
}

/**
 * 派单侧的登记动作：派单在会话开跑前写一次，此后不再补（与 lib/concerto-dispatch-run.js 同形）。
 * 第二轮的入口**不许**再靠它 —— 那时它已经被抹掉了。
 */
function dispatchReviewer({ issueId, reviewerId, worktree }) {
  markChild(reviewerId, {
    role: 'reviewer', issue: issueId, parentId: `p-${issueId}`, label: `issue:${issueId}`, worktree,
  });
}

/**
 * 按生产形状跑一次 reviewer 结算。
 * @param channel false = 宿主没有 subagents.sendMessage（回冲通道不存在）
 * @returns {Promise<object>} 结算后的台账行
 */
async function settle({ dir, issueId, reviewerId, report, sent, channel = true }) {
  const subagents = channel
    ? {
      sendMessage: async (parent, childId, content) => {
        sent.push({ parentId: parent?.id, childId: String(childId), text: String(content?.[0]?.text ?? '') });
      },
    }
    : {};
  const { handleChildEnd } = createChildEnd({
    ctx: {
      get: (name) => (name === 'subagents' ? subagents : name === 'agents' ? { get: (id) => ({ id }) } : undefined),
      logger: { info() {}, debug() {}, warn() {} },
    },
    config: { autoMerge: false },
    // 审校会话不进在飞表（isMetaRole 只交 id 不 adopt）：这条 Map 在生产里就是空的。
    CONCERTO_CHILDREN: new Map(),
    trackConcertoChild: () => {},
    executorFor: () => null,
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async () => {},
  });
  await handleChildEnd({ childId: reviewerId, lastAssistantMessage: report, stopReason: 'end_turn' });
  return getIssue(dir, issueId);
}

function progressText(row) {
  return (Array.isArray(row?.progress) ? row.progress : []).map((p) => String(p?.text ?? '')).join('\n');
}

async function cleanup(dir) {
  clearMarks();
  try { await unauthorizeWorkspace(dir); } catch { /* 授权清单写失败不影响断言 */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
}

test('#397 缺 TEST-COVERAGE 的 PASS：先回冲（verdict 不入账 + 给审校会话发一条补行请求）', async () => {
  const dir = await makeRepo();
  const issueId = '397a';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    const worktree = await seedIssue(dir, issueId);
    dispatchReviewer({ issueId, reviewerId, worktree });
    const row = await settle({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent });

    assert.equal(row?.review?.verdict, undefined, `回冲这一轮不许落 verdict：${JSON.stringify(row?.review)}`);
    assert.equal(row?.review?.bounce?.reason, 'NO_COVERAGE_LINE', 'bounce 要写明原因');
    assert.ok(row?.review?.bounce?.at, 'bounce 要有时刻');
    // 归属必须落在台账里：下一轮登记已经没了，只能靠这三项认出「谁、哪张单、哪个主管」。
    assert.equal(row?.review?.bounce?.reviewerChildId, reviewerId, 'bounce 要记住是哪条审校会话');
    assert.equal(row?.review?.bounce?.issue, issueId, 'bounce 要记住单号');
    assert.equal(row?.review?.bounce?.parentId, `p-${issueId}`, 'bounce 要记住主管会话（登记会被抹掉）');
    assert.ok(row?.review?.bounce?.report, 'bounce 要存住第一轮正文：第二轮没带回 VERDICT 时靠它入账');
    // 起点标记必须还在：下一轮 recordReview 靠它判「审的是同一棵树」。
    assert.ok(row?.review?.startedAtSha, '回冲不许把审校起点一起冲掉');

    assert.equal(sent.length, 1, `只发一条补行请求：${JSON.stringify(sent)}`);
    assert.equal(sent[0].childId, reviewerId, '必须回冲**同一**审校会话，不是另派一个');
    assert.equal(sent[0].parentId, `p-${issueId}`, '走父→子 sendMessage 通道');
    // 命令串要锚定：只补这一行，不许改结论。
    assert.match(sent[0].text, /^合并闸要求/, '开口就说清是谁在拒');
    assert.match(sent[0].text, /TEST-COVERAGE: executed=<[^>]+>\/<[^>]+>/, '给出确切的行格式');
    assert.match(sent[0].text, /不要改/, '必须点明只补这一行、别改其余');

    assert.match(progressText(row), /已回冲审校会话补这一行/, `progress 要留痕：${progressText(row)}`);
  } finally {
    await cleanup(dir);
  }
});

test('#397 第二次结算带行：登记已被抹掉也能接住，正常入账 + resolvedAt，且不再发第二条请求', async () => {
  const dir = await makeRepo();
  const issueId = '397b';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    const worktree = await seedIssue(dir, issueId);
    dispatchReviewer({ issueId, reviewerId, worktree });
    await settle({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent });
    const row = await settle({ dir, issueId, reviewerId, report: REPORT_WITH_COVERAGE, sent });

    assert.equal(row?.review?.verdict, 'PASS', `补上行就按普通 PASS 入账：${JSON.stringify(row?.review)}`);
    assert.equal(row?.review?.bounce?.reason, 'NO_COVERAGE_LINE', 'bounce 保留为审计痕迹');
    assert.ok(row?.review?.bounce?.resolvedAt, '补上了要记 resolvedAt');
    assert.equal(row?.review?.bounce?.secondPass, true, '第二次结算的痕迹');
    assert.equal(sent.length, 1, `回冲次数恒为 1：${JSON.stringify(sent)}`);
  } finally {
    await cleanup(dir);
  }
});

test('#397 第二次仍缺行：按现行为落 verdict 并记 unresolved，回冲次数仍为 1', async () => {
  const dir = await makeRepo();
  const issueId = '397c';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    const worktree = await seedIssue(dir, issueId);
    dispatchReviewer({ issueId, reviewerId, worktree });
    await settle({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent });
    const row = await settle({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent });

    // 口径不变：结论照旧落账，由合并闸判 REVIEW_NO_COVERAGE（不是这里放宽）。
    assert.equal(row?.review?.verdict, 'PASS', `落空 verdict 仍要留档：${JSON.stringify(row?.review)}`);
    assert.equal(row?.review?.bounce?.unresolved, true, '试过却没补上要标未收敛');
    assert.equal(row?.review?.bounce?.resolvedAt, undefined, '没补上就不会有 resolvedAt');
    assert.equal(sent.length, 1, `不许反复回冲：${JSON.stringify(sent)}`);

    // 合并闸的拒绝文案要承认「已经试过一次」——否则人以为没人管过。
    // 这里**真跑那道闸**，回冲痕迹用的就是上面这次结算真写进台账的那份：以前只
    // `readFileSync` 断源码里有没有那句话，源码有字就绿 —— 于是「闸读的是归一化 review 的
    // bounce（normalizeReview 是白名单，没有这个字段，条件恒 false）」这条死代码照样拿绿卡。
    const merged = await mergeWorkspace({
      issue: {
        id: issueId, worktree, write_scope: ['**'], status: 'REVIEW',
        review: { verdict: 'PASS', by: 'r1', at: new Date().toISOString(), report: REPORT_NO_COVERAGE, bounce: row.review.bounce },
      },
      dir,
      runCommand: gitDouble({ issueId, dir }),
      skipAudit: true,
    });
    assert.equal(merged.code, 'REVIEW_NO_COVERAGE', `缺行仍要按 REVIEW_NO_COVERAGE 拒：${JSON.stringify(merged)}`);
    assert.match(String(merged.reason), /已尝试回冲一次/, `回执要点出已经试过一次：${merged.reason}`);
  } finally {
    await cleanup(dir);
  }
});

test('#397 第二轮没带回 VERDICT：按回冲记录里第一轮的 PASS 入账（不把结论丢掉）', async () => {
  const dir = await makeRepo();
  const issueId = '397e';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    const worktree = await seedIssue(dir, issueId);
    dispatchReviewer({ issueId, reviewerId, worktree });
    await settle({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent });
    // 审校会话被中断 / 只回了一句「没问题」：这一轮本身没有结论，但第一轮的 PASS 是有效的。
    const row = await settle({ dir, issueId, reviewerId, report: REPORT_NO_VERDICT, sent });

    assert.equal(row?.review?.verdict, 'PASS', `第一轮的结论要救回来：${JSON.stringify(row?.review)}`);
    // 那一行仍然缺：标未收敛，合并闸照旧拒（行为等同改动前），而不是变成「没审过」。
    assert.equal(row?.review?.bounce?.unresolved, true, '没补上这一行要标未收敛');
    assert.match(progressText(row), /按回冲记录里第一轮的 PASS 入账/, `progress 要说明救了哪一轮：${progressText(row)}`);
    assert.equal(sent.length, 1, `回冲次数恒为 1：${JSON.stringify(sent)}`);
  } finally {
    await cleanup(dir);
  }
});

test('#397 第二轮只回了那一行（没重发正文、不带 VERDICT）：补件要生效，不记 unresolved', async () => {
  const dir = await makeRepo();
  const issueId = '397g';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    const worktree = await seedIssue(dir, issueId);
    dispatchReviewer({ issueId, reviewerId, worktree });
    await settle({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent });
    // 回冲文案最省力的读法就是「只回这一行」：不重发正文、因而也没有 VERDICT。
    // 这一行必须并进救回的那份报告，否则结论救回来了、补件被丢掉，那一轮白烧。
    const row = await settle({ dir, issueId, reviewerId, report: 'TEST-COVERAGE: executed=2/2', sent });

    assert.equal(row?.review?.verdict, 'PASS', `第一轮的结论要救回来：${JSON.stringify(row?.review)}`);
    assert.ok(row?.review?.bounce?.resolvedAt, `只回那一行也算补上了：${JSON.stringify(row?.review?.bounce)}`);
    assert.equal(row?.review?.bounce?.unresolved, undefined, '补件生效就不许记未收敛');
    assert.deepEqual(parseTestCoverage(row?.review?.report), { executed: 2, total: 2 },
      `落账的正文里要带这行：${row?.review?.report}`);
    assert.equal(sent.length, 1, `回冲次数恒为 1：${JSON.stringify(sent)}`);
  } finally {
    await cleanup(dir);
  }
});

test('#397 回冲发不出去（无通道）：verdict 照常入账，progress 写明没发出', async () => {
  const dir = await makeRepo();
  const issueId = '397f';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    const worktree = await seedIssue(dir, issueId);
    dispatchReviewer({ issueId, reviewerId, worktree });
    const row = await settle({ dir, issueId, reviewerId, report: REPORT_NO_COVERAGE, sent, channel: false });

    // 口径与改动前一致：PASS 入账，缺行交给合并闸判 REVIEW_NO_COVERAGE（那条可 skipReview 放行）。
    // 最坏的结果是「本来审过了，却因为多要一行变成没审过」（REVIEW_REQUIRED）——这里不许出现。
    assert.equal(row?.review?.verdict, 'PASS', `发不出去就必须照旧入账：${JSON.stringify(row?.review)}`);
    assert.equal(row?.review?.bounce, undefined, '没发出去的请求不留回冲痕迹（这一轮已经按普通 PASS 结算）');
    assert.equal(sent.length, 0, '没有通道就一条都发不出');
    assert.match(progressText(row), /回冲未发出（无可用通道）/, `progress 要写明为什么没回冲：${progressText(row)}`);
  } finally {
    await cleanup(dir);
  }
});

test('#397 正常路径（报告有这行）：零变化，不产生 review.bounce、不发消息', async () => {
  const dir = await makeRepo();
  const issueId = '397d';
  const reviewerId = `rev-${issueId}`;
  const sent = [];
  try {
    const worktree = await seedIssue(dir, issueId);
    dispatchReviewer({ issueId, reviewerId, worktree });
    const row = await settle({ dir, issueId, reviewerId, report: REPORT_WITH_COVERAGE, sent });

    assert.equal(row?.review?.verdict, 'PASS', JSON.stringify(row?.review));
    assert.equal(row?.review?.bounce, undefined, '有行就不该有 bounce 痕迹');
    assert.equal(sent.length, 0, '不打无谓的补行请求');
  } finally {
    await cleanup(dir);
  }
});

/**
 * 替身认目录时踩到的那颗雷（CI 上 shard 2 红的那条）：同一个目录有两种写法，命令串里是
 * `realpathSync.native` 的长名（`ledgerWorktreePath` 存进台账的就是它），夹具手里是
 * `tmpdir()` 给的 8.3 短名（`C:\Users\RUNNER~1\...`）。字面 `includes` 在这两者之间恒假。
 * 本机 8.3 关掉了，造不出 `~1` 短名，改用 junction —— 同一形状：两个字符串、一个物理目录。
 */
test('#397 gitDouble 按物理路径认目录：别名/真身两种写法都算点名，指了别处照旧被拒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-git-double-alias-'));
  const alias = `${dir}-alias`;
  symlinkSync(dir, alias, 'junction');
  const other = mkdtempSync(join(tmpdir(), 'cs-git-double-other-'));
  // 命令指向仓库里的副本（生产形状）：`-C "<dir>/.Concerto/worktrees/issue-397z"`。
  mkdirSync(join(dir, '.Concerto', 'worktrees', 'issue-397z'), { recursive: true });
  const cmd = (base) => `git -C "${join(base, '.Concerto', 'worktrees', 'issue-397z')}" status --porcelain -uall`;
  try {
    await gitDouble({ issueId: '397z', dir: alias })(cmd(dir));
    await gitDouble({ issueId: '397z', dir })(cmd(alias));
    // 否则「一律通过」也能绿：锚点还在，指了别的仓库必须被拒。
    await assert.rejects(() => gitDouble({ issueId: '397z', dir: alias })(cmd(other)), /没点名/);
  } finally {
    for (const p of [alias, other, dir]) rmSync(p, { recursive: true, force: true });
  }
});
