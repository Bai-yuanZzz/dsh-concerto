/**
 * 合并闸：六道闸（审校/审计/判据/审批/漂移/冲突/测试）与落地。
 *
 * 从 lib/concerto-dispatch.js 拆分而来（#89），纯搬家，未改逻辑。
 */

import { normalizeIssueId } from './concerto-ids.js';
import { REVIEW_VERDICTS, approvalIdentityOf, skipIdentityOf, normalizeAudit, normalizeReview } from './concerto-review.js';
import { parseTestCoverage, parseProbeAudit } from './concerto-review-parse.js';
import { probeScanRepo } from './review.js';
import { isGateRefusalCode } from './concerto-metrics.js';
// #366/#367：这里两处只用 `.sha`（skip 绑定 / REVIEW_STALE 比对），所以走 `headShaOf` —— 它只回
// sha，返回值里根本没有 `clean`；读 `clean` 的脏树闸在 concerto-review-record.js，那条路径必须用
// 不缓存的 worktreeState。收窄成只回 sha 之后，「顺手读 clean」在形状上已经不可能。
import { headShaOf, pendingPaths, patchIdOf, dropGitCache, reviewBaseRef } from './concerto-worktree.js';
import { delegatesToNpm, runLifecycle } from './concerto-gates-npm.js';
import { changedFiles, impactedTests, impactTestCommand, listTestFiles, moduleNameOf, testImports, testReferences } from './test-impact.js';
import { buildImportGraph } from './module-graph.js';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { upsertIssue, getIssue, loadIssues, mutateLedger, applyIssuePatch, appendProgressOn, isLanded, judgeInputsOf } from './concerto-store.js';
import { notManagedLine } from './toolkit.js';
import { tail } from './runner.js';
import { decideRelease } from './concerto-gate-policy.js';
import { skipExpiresAt, resolveSkip, recordSkipEvent, skipBindingOf, reviewSkipIdentity } from './concerto-skip-policy.js';
import { appendEvent } from './concerto-memory-events.js';
import { loadSessionGithub, loadSessionToken } from './watcher-session.js';
import { syncIssueStatusLabel } from './concerto-github-writeback.js';
import { sessionIdOf } from './concerto-workspace.js';

// #93：判据闸改成一次性子进程，每次现读盘上的 lib/concerto-constraints.js。进程内直接 import
// 拿到的是 DSH 启动那一刻的模块缓存 —— 引擎改动合进 main 后不重启就永远不生效，旧判据假 FAIL
// 会把人逼去 skipAudit。禁 query-string 缓存穿透：那只救这一处引用，别处静态 import 仍是旧模块。
const CONSTRAINT_CLI = fileURLToPath(new URL('./constraint-cli.mjs', import.meta.url));
const CONSTRAINT_TIMEOUT_MS = 120000;

/**
 * #187：`TEST-COVERAGE: executed=<n>/<m>` 这行是从哪一刻起变成**硬要求**的。
 *
 * #225：依据取**最早一次真被这道闸拦下**的现场记录，不再拿宿主重启时刻当替身。
 * docs/plugin-reload-2026-12-09.md:11 记着 2026-12-09 12:28（+0800）`code_merge id=178`
 * 已被 `REVIEW_PARTIAL` 拒过，措辞逐字来自 `7883a66` —— 那一刻闸已经在拦人。重启（12:58:45）
 * 只是让新代码进内存，不是「要求生效」的时刻；拿它划线会把半小时的拦人历史错算成 legacy。所以：
 * - `review.at` **早于**这一刻 → 写报告时还没有这条要求，按 legacy 放行（#168 就是这种形状）；
 * - `review.at` 晚于/等于这一刻却没有这行 → 是漏写，不是历史包袱，拒（REVIEW_NO_COVERAGE）。
 * 已知上限：这是「要求已存在」的**上界**（最早留档的拦截证据）；证据之前若还有拦过却没留档的单，
 * 会被多放行。宁可多放行几条旧报告，也不冤枉历史 issue；真要再收紧，去找更早的实测回执，别猜。
 */
export const TEST_COVERAGE_SINCE = '2026-12-09T04:28:00.000Z';

/**
 * #225：两条 `reviewSkip` 留痕（审校 FAIL/缺席、PASS 被跳过）落同一种形状 —— 各写一份必然漂，
 * 读台账的人也就分不清「这条 skip 有没有记覆盖率/沙箱结论」。判不出时如实写 unknown，不编观测。
 */
function reviewSkipTrace(review, binding) {
  const cov = parseTestCoverage(review?.report);
  const sb = review?.sandbox;
  const sandboxFact = !sb ? null
    : typeof sb.spawnBlocked === 'boolean'
      ? { mode: sb.mode ?? null, spawnBlocked: sb.spawnBlocked, source: 'tier-lookup' }
      : { mode: sb.mode ?? null, spawnBlocked: null, source: 'unknown', ...(sb.why ? { why: sb.why } : {}) };
  return {
    at: new Date().toISOString(),
    expiresAt: skipExpiresAt(),
    // #326 审校：留痕绑定批准时看到的审校结论与副本 HEAD —— 新 HEAD / 新 FAIL 不继承。
    binding: skipBindingOf(binding),
    cov: cov ? { executed: cov.executed, total: cov.total } : null,
    sandboxFact,
  };
}

/** reviewSkipTrace 的人话版本：回执里说清「这次跳过记了什么」。 */
function reviewSkipNote(trace) {
  const cov = trace.cov ? `TEST-COVERAGE ${trace.cov.executed}/${trace.cov.total}` : '无 TEST-COVERAGE 行';
  const sb = trace.sandboxFact
    ? `沙箱 ${trace.sandboxFact.mode ?? '未知'} spawnBlocked=${trace.sandboxFact.spawnBlocked}（${trace.sandboxFact.source}）`
    : '无沙箱事实';
  return `已记入 reviewSkip（${cov}；${sb}）`;
}

/**
 * 跑判据子进程：JSON 走 stdin/stdout，复用注入的 runCommand（不另造执行器）。
 * 跑不动一律判 UNKNOWN —— 判不了 ≠ 通过，沿用旧语义（CONSTRAINT_UNVERIFIED，不静默放行）。
 */
async function runConstraintGate(issue, dir, runCommand) {
  const res = await runCommand([process.execPath, CONSTRAINT_CLI], {
    input: JSON.stringify({
      dir: issue.worktree,
      // 判据规则从合并目标读，不从副本读：副本里写一条降级规则就是自证循环（旧防线，原样保留）。
      rulesRoot: dir,
      // #398：判据输入只从 JUDGE_INPUT_FIELDS 一处派（写域 + 删除声明），
      // 与写入侧的归属闸、`code_constraints check` 用同一张表，别在这儿另抄一份键名。
      ...judgeInputsOf(issue),
    }),
    timeoutMs: CONSTRAINT_TIMEOUT_MS,
  });
  if (res.timedOut || res.code !== 0) {
    return {
      verdict: 'UNKNOWN', hits: [], warnings: [],
      reason: `判据子进程跑不动（${res.timedOut ? `超时 ${CONSTRAINT_TIMEOUT_MS}ms` : `exit ${res.code}`}）：${tail(res.stderr || res.stdout, 200)}`,
    };
  }
  try {
    const parsed = JSON.parse(res.stdout);
    if (!parsed || typeof parsed.verdict !== 'string' || !parsed.verdict) {
      throw new Error('输出里没有 verdict 字段');
    }
    return parsed;
  } catch (error) {
    return {
      verdict: 'UNKNOWN', hits: [], warnings: [],
      reason: `判据子进程输出不是合法 JSON（${error?.message ?? error}）：${tail(res.stdout, 200)}`,
    };
  }
}

/**
 * #326 受保护核心：skipAudit=true 时判据闸不跑，但核心自守必须照跑 —— 单独起一次子进程
 * （guard 从可信 rulesRoot 读、diff 从副本读），走同一条 runCommand/现读盘边界。
 */
async function runProtectedCoreGate(issue, dir, runCommand) {
  const res = await runCommand([process.execPath, CONSTRAINT_CLI], {
    input: JSON.stringify({ mode: 'core', dir: issue.worktree, rulesRoot: dir }),
    timeoutMs: CONSTRAINT_TIMEOUT_MS,
  });
  if (res.timedOut || res.code !== 0) {
    return {
      error: `受保护核心子进程跑不动（${res.timedOut ? `超时 ${CONSTRAINT_TIMEOUT_MS}ms` : `exit ${res.code}`}）：${tail(res.stderr || res.stdout, 200)}`,
      hits: [], weakened: [],
    };
  }
  try {
    const parsed = JSON.parse(res.stdout);
    const pc = parsed?.protectedCore;
    if (!pc || typeof pc !== 'object' || Array.isArray(pc)) throw new Error('输出里没有 protectedCore 字段');
    return {
      error: String(pc.error ?? ''),
      hits: Array.isArray(pc.hits) ? pc.hits : [],
      weakened: Array.isArray(pc.weakened) ? pc.weakened : [],
    };
  } catch (error) {
    return {
      error: `受保护核心子进程输出不是合法 JSON（${error?.message ?? error}）：${tail(res.stdout, 200)}`,
      hits: [], weakened: [],
    };
  }
}

/** 判据子进程已返回的 protectedCore 规范成 { error, hits, weakened }；缺字段按判不了。 */
function normalizeProtectedCore(pc) {
  if (!pc || typeof pc !== 'object' || Array.isArray(pc)) {
    return { error: '判据子进程未返回受保护核心判定', hits: [], weakened: [] };
  }
  return {
    error: String(pc.error ?? ''),
    hits: Array.isArray(pc.hits) ? pc.hits : [],
    weakened: Array.isArray(pc.weakened) ? pc.weakened : [],
  };
}

/**
 * 副本目录是不是「已经拆掉、只剩空壳」：cleanupWorkspace 把 worktree 从 git 摘掉后目录可能
 * 留在原地（#123/#126），里面没有任何可提交内容。空壳里跑任何闸都只会得到
 * MODULE_NOT_FOUND，所以合并前先认出来，别把它误报成测试或判据失败。
 *
 * 只问盘、不问 git（#134）：副本位于主仓目录内部，空壳里跑 git 会向上找到主仓 ——
 * `ls-files` / `rev-parse` 回答的是主仓，不是这棵副本，据此判空壳必然判错。判空壳纯看文件系统：
 * 整棵树里没有任何文件才是空壳；只要还剩一个文件（含 `.git` 文件、符号链接）就不是空壳，宁可
 * 让后续闸如实报错，也不谎称「已经合过了」。
 * 「空」按递归判：被清空的目录常残留空子目录（Windows 占用时顶目录/子目录删不掉），只看第一层
 * 会把它们当成有内容。目录读不了（EACCES / EPERM）按「不是空壳」处理，不为探不到的答案新增误拒。
 */
/**
 * 「已落地」谓词（#146/#152）已收敛到 lib/concerto-store.js 的 `isLanded` —— 以前 recordGate 只看 DONE、
 * rereadMerged 认 DONE 或 mergeCommit、结算路径又写一份，一宽一窄就出现「一条路径认已落地、另一条
 * 还在写闸码」。现在全包只 import 那一份。
 */

/**
 * 「已落地但未结案」的状态描述（#146）：landMerge 先写 mergeCommit、再 settleIssue 写 DONE
 * （lib/concerto-dispatch-land.js 的 landMerge），中间断掉时单子只能拿到 ALREADY_MERGED，DONE 永远补不上。
 * 文案只有这一份，recordGate / rereadMerged / mergedHint 都复用它，别造第三套措辞。
 *
 * #210 审校②：**只描述状态，不附手工收尾命令**。这条文案会进「调用方随后自动收尾为 DONE」的回执，
 * 把 `code_op set id=N status=DONE` 拼进去就和下一行「台账已按此收尾为 DONE」自相矛盾
 * （#146② 当年钉的是那条死命令）。真正没有自动收尾的出口（NO_WORKSPACE、闸码作废留痕）各自加命令。
 * @returns {string} 空串 = 已结案（或没落地），不需要人工收尾
 */
function landedNotSettled(issue) {
  const sha = String(issue?.mergeCommit ?? '').trim();
  if (!sha || String(issue?.status ?? '').toUpperCase() === 'DONE') return '';
  return `已落地但未结案（mergeCommit ${sha.slice(0, 8)} 在册，status 仍是 ${issue?.status ?? '空'}）`;
}

/**
 * #437：没结论的那条 gap 用「人话」说清它走到哪一步（#200 的底线：一个字都不许写成「未通过/FAIL」）。
 * 三种原因分开报 —— 查台账时一眼能对上是「崩了」「报告没写 VERDICT」还是「写了但值不合法」；
 * 未知原因原样带出，别吞成一句「unknown」（那等于又把现场抹平）。
 * @returns {string}
 */
function gapWhyText(gap) {
  const reason = String(gap?.reason ?? '').trim();
  const who = gap?.sessionId ? `会话 ${gap.sessionId}` : '会话未知';
  // 前半句固定「审校未完成（不是 FAIL）」：#200 的既有口径与既有用例都钉着它，别为措辞改闸。
  const body = reason === 'session-failed'
    ? `${who} 异常结束，没给出结论`
    : reason === 'verdict-missing'
      ? `${who} 跑过一轮，但它最后的文本里没有 \`VERDICT:\` 行`
      : reason === 'verdict-unparsed'
        ? `${who} 写了 \`VERDICT:\` 行，但值不是 PASS/FAIL`
        : `${who} 没给出结论（${reason || 'unknown'}）`;
  return `审校未完成（不是 FAIL）：${body}`;
}

export function isShellWorkspace(worktree) {
  const hasFile = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return true; }
    return entries.some((e) => e.isFile() || e.isSymbolicLink() || (e.isDirectory() && hasFile(join(dir, e.name))));
  };
  return !hasFile(worktree);
}

/**
 * #406：合并闸「判定那一刻」要用的台账字段，一律现读一次，不用进门口那份快照。
 *
 * 进门口那份 `issue` 是调用方 load 出来的快照，闸从审校跑到测试是分钟量级；这段时间里
 * 审校/审计结论可能已经被别的写者落账（reviewer 结算、另一个 DSH 实例、并发的 `code_op set`）。
 * 按快照判两个方向都是事故：盘上已经是 PASS 却报 REVIEW_REQUIRED，人只能盲重试一次
 * （#396/#398 各踩一次）；盘上已经是 FAIL 却按旧 PASS 放行，等于把 FAIL 合进主干 ——
 * 后者才是真事故，而它此前没人测过。
 *
 * 返回 `row: null` = 台账里没有这一行（测试桩、还没落账），调用方沿用传入的快照。
 * `mtimeMs` 只用来在回执里说清「读的是哪一版」，读不到就不写时刻。
 */
const JUDGED_LEDGER_FIELDS = ['review', 'audit', 'reviewGaps', 'reviewNote', 'reviewSkip', 'auditSkip', 'testSkip'];

async function reloadJudgedIssue(dir, id) {
  try {
    const data = await loadIssues(dir);
    const row = (data.issues ?? []).find((item) => String(item?.id ?? '') === id) ?? null;
    let mtimeMs;
    for (const fact of data.fileFacts?.values?.() ?? []) {
      if (String(fact?.id ?? '') === id) { mtimeMs = Number(fact.mtimeMs) || undefined; break; }
    }
    return { ok: true, row, mtimeMs };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * #369：主仓里有没有 CI 工作流（`<dir>/.github/workflows/*.yml|*.yaml`）。
 * 只回答「有没有机器闸」这一个事实：不解析内容、不猜哪条检查是必需的 —— 那要看分支保护，
 * 本地看不见。读不到目录就当没有（照旧跑本地测试，宁可慢也不悄悄放行）。
 */
export function ciWorkflowsOf(dir) {
  try {
    return readdirSync(join(dir, '.github', 'workflows'))
      .filter((name) => /\.ya?ml$/i.test(name))
      .sort();
  } catch { return []; }
}

/**
 * #189：从测试输出里挑出「哪几条用例红了 + 第一行断言」。TEST_FAILED 以前只给一个码，
 * 人还得自己重跑一遍才知道红在哪；合并树的失败本来就更难复现（要同时有那两个改动）。
 * 识别的形态：node:test 的 `✖ <用例名> (12ms)`、jest/vitest 的 `● <用例名>`、TAP 的 `not ok 1 - <用例名>`。
 * 已知上限：只认行首记号，不解析 XML/JSON 报告；取不到就返回空数组（回执照旧带输出尾部）。
 */
export function testFailureDigest(output) {
  const cases = [];
  let assertion = '';
  for (const raw of String(output ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    const hit = /^\s*(?:✖|×|✗|●)\s+(.+?)\s*$/.exec(line)
      ?? /^\s*not ok\s+\d+\s+-\s+(.+?)\s*$/.exec(line);
    if (hit) {
      const name = hit[1].replace(/\s*\(\d+(?:\.\d+)?\s*ms\)\s*$/, '').trim();
      if (name) cases.push(name);
      continue;
    }
    if (!assertion && /^\s*(?:AssertionError|Assertion failed|Error|TypeError|RangeError|ReferenceError|SyntaxError)\b/.test(line)) {
      assertion = line.trim();
    }
  }
  return { cases: [...new Set(cases)].slice(0, 10), assertion: assertion.slice(0, 300) };
}

/**
 * #393 现象②：审校 PASS 的内容绑定会「自己过期」。
 *
 * patch-id 的口径是 `git diff $(merge-base base HEAD) HEAD` 的 +/− 行（见 `lib/concerto-worktree.js#patchIdOf`），
 * base 自己前移**不进**哈希 —— 干净地并一次主干，patch-id 是一样的。真正让 patch-id 变味的是副本里
 * `origin/main` 这个引用比 PR 实际并进来的主干**旧**：那时算的是「旧 main...HEAD」，而 HEAD 里已经含着
 * 新主干的提交，那些别人的改动被算成「本分支带了什么」→ patch-id 变 → 一句「diff 内容变了，重新审」。
 * 人做的事只是 `git merge origin/main`。
 *
 * 所以比对之前先把基线抓新一次（真副本 + 有 origin 才做；抓失败就不抓 —— 判不了不等于放行）。
 */
async function refreshReviewBase({ worktree, base, runCommand }) {
  const wt = String(worktree ?? '').trim();
  if (!wt || !existsSync(wt)) return false;
  const named = String(base ?? '').trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
  if (!named || /^[0-9a-f]{7,40}$/i.test(named)) return false;
  try {
    const res = await runCommand(
      ['git', '--no-optional-locks', '-C', wt, 'fetch', '--no-tags', 'origin', `+refs/heads/${named}:refs/remotes/origin/${named}`],
      { cwd: wt, timeoutMs: 60000 },
    );
    if (res?.code !== 0) return false;
    dropGitCache(wt);
    return true;
  } catch { return false; }
}

/**
 * #393 现象②：判定「只是 base 前移」，审校之后没人新写代码。
 *
 * 两条判据，缺一不可：
 *   1. 审校时那一版提交仍是 HEAD 的祖先（不是 force-push / rebase 改写历史）；
 *   2. `HEAD^{tree}` == `git merge-tree --write-tree <基线> <审校版>` 的树 —— 也就是 HEAD 的全部内容
 *      正好是「审校过的那版 + 现基线」的机械合并结果，一个字节都没多写。
 * merge-tree 报冲突（基线也改了同一片行、要人工解）→ 有人动过手，不放行，照旧 REVIEW_STALE。
 *
 * 它兜的具体情形（不是「干净追主干」—— 那种 patch-id 本来就不变，见 test/review-base-advance）：
 * 主干自己落了同一处改动（重复劳动 / 两边把同一行改成同样内容），合并干净、树等价，
 * 但 `base...HEAD` 里本分支已经什么都不剩 —— patch-id 变空或变味，旧逻辑会判成「内容变了」。
 */
async function baseAdvanceOnly({ worktree, base, reviewedSha, headSha, runCommand }) {
  const wt = String(worktree ?? '').trim();
  if (!wt || !existsSync(wt)) return { ok: false, reason: '副本目录不存在' };
  if (typeof runCommand !== 'function') return { ok: false, reason: '没有 runCommand，判不了' };
  const run = (args) => runCommand(['git', '--no-optional-locks', '-C', wt, ...args], { cwd: wt, timeoutMs: 60000 })
    .catch(() => null);
  const resolved = reviewBaseRef(wt, { base: base || undefined });
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  const ancestor = await run(['merge-base', '--is-ancestor', String(reviewedSha), String(headSha)]);
  if (ancestor?.code !== 0) return { ok: false, reason: '审校版已不是当前 HEAD 的祖先（历史被改写）' };
  const merged = await run(['merge-tree', '--write-tree', resolved.ref, String(reviewedSha)]);
  if (merged?.code !== 0) return { ok: false, reason: '基线并进审校版时有冲突（需要人工解，不是纯 base 前移）' };
  const mergedTree = String(merged.stdout ?? '').trim().split('\n')[0].trim();
  const headTree = await run(['rev-parse', `${String(headSha)}^{tree}`]);
  const nowTree = String(headTree?.stdout ?? '').trim();
  if (!mergedTree || !nowTree) return { ok: false, reason: '读不出树（merge-tree 或 rev-parse 没输出）' };
  return mergedTree === nowTree
    ? { ok: true, base: resolved.ref, tree: nowTree }
    : { ok: false, reason: `内容与「审校版 + 基线」的合并结果不同（${nowTree.slice(0, 8)} ≠ ${mergedTree.slice(0, 8)}）` };
}

export async function mergeWorkspace({ issue, dir, runCommand, allowDrift = false, rebased = false, skipReview = false, skipAudit = false, skipTest = false, approve = false, agent = null, prMode = false } = {}) {
  if (!issue?.id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  if (typeof runCommand !== 'function') return { ok: false, code: 'NO_RUN_COMMAND', reason: '合并需要 runCommand。' };
  const id = normalizeIssueId(issue.id);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: `issue.id 非法（只允许 [A-Za-z0-9_-]）：${String(issue.id ?? '')}` };
  // #326 审校：skip* 是闸的逃生口，身份与 approve 同一纪律（只认根会话/主 Agent）。
  // 实现者子会话传 skipReview=true 就能自签跳过审校并留下合法形状的留痕 —— 必须在闸前挡死。
  if (skipReview === true || skipAudit === true || skipTest === true) {
    const who = skipIdentityOf(agent);
    if (!who.ok) return { ok: false, code: who.code, reason: who.reason };
  }
  const branch = `issue-${id}`;
  // #298：合并闸改本地状态（APPROVING / 退回 REVIEW）时也主动推 status:* 标签，不等 watcher 轮询。
  const syncGateStatusLabel = async (status) => {
    try {
      const row = await getIssue(dir, id);
      if (!row || !(row.githubNumber || row.source === 'github')) return;
      const sid = sessionIdOf(agent);
      const ghCfg = await loadSessionGithub(dir, sid);
      if (!ghCfg?.repo) return;
      const ghTok = await loadSessionToken(dir, sid);
      await syncIssueStatusLabel({ repoRoot: dir, cfg: ghCfg, issue: row, status, tokenOverride: ghTok });
    } catch { /* 标签写回失败只影响远端展示，本地状态保持；watcher 下轮收敛 */ }
  };

  // #129：已合并的单不该再走任何闸，也不该被 NO_WORKSPACE 抢先 —— 那两处文案即使补上
  // 「其实已合并」也仍是 fail 码，调用方还得再猜一次。先认台账（最便宜也最硬）。
  const landedCommit = String(issue.mergeCommit ?? '').trim();
  const mergedAt = String(issue.mergedAt ?? '').trim();
  if (landedCommit && String(issue.status ?? '').toUpperCase() === 'DONE') {
    return {
      ok: false, code: 'ALREADY_MERGED', mergeCommit: landedCommit,
      reason: `issue #${id} 已于 ${landedCommit.slice(0, 8)} 合进主干${mergedAt ? `（${mergedAt}）` : ''}，不需要再合。`
        + '之前若看到 TEST_FAILED，那是空壳副本里的假失败：不要修副本，也不要 skipTest 重试。',
    };
  }
  // #260：中止单（`DONE + closedReason='abandoned'`，#256 口径）不是落地 —— #257 的 `isLanded` 已把它
  // 排除，但那只是收窄了「已落地」的定义，合并闸本身没读过 `closedReason`：中止单没有 mergeCommit，
  // 于是既躲过上面的 ALREADY_MERGED，又不算 landed，一路走完闸序被真合进主干 —— 等于把「判了不做」
  // 改写成「已落地」，替人反悔。只在入口判一次：手动 `code_merge`（lib/tools-merge.js:128）与审校 PASS
  // 自动合并（lib/index.js:86）都走这个函数，别在两处调用方各加一遍。
  // 已落地优先：真合过的单（DONE + mergeCommit）照旧短路成 ALREADY_MERGED，不看理由。
  if (String(issue.closedReason ?? '').trim() === 'abandoned') {
    return {
      ok: false, code: 'ISSUE_ABANDONED',
      reason: `issue #${id} 是中止单（closedReason=abandoned），合并会把「判了不做」改写成「已落地」，所以拒合。`
        + `要真的开工就重开再走流程：code_op set id=${id} status=READY（#257 的重开口，同笔清 closedReason/By/At/reason），`
        + '然后派工、审校、再 code_merge。',
    };
  }
  // #128：单子已合并（status DONE 或 mergeCommit 在册）时副本早已被 cleanupWorkspace 拆掉，
  // 旧文案只说「没有副本」，让人以为还没合、去 git log 里猜。这里把「已合并」说在明处。
  const mergedAlready = isLanded(issue);
  const unfinished = landedNotSettled(issue);
  // 没有自动收尾出口的两条 NO_WORKSPACE 路径才附命令：靠重试合并补不上（还是 NO_WORKSPACE）。
  const manualSettle = unfinished ? `；人工收尾：code_op set id=${id} status=DONE` : '';
  const mergedHint = mergedAlready
    ? `；该单其实已合并${landedCommit ? `（主干提交 ${landedCommit.slice(0, 8)}，长期引用引它）` : '（DONE，mergeCommit 缺失——旧台账遗留），可查 git log --grep "merge issue-' + id + '"'}，无需再合`
      + (unfinished ? `；${unfinished}` : '')
    : '';
  if (!issue.worktree) {
    return { ok: false, code: 'NO_WORKSPACE', reason: `issue #${id} 没有副本可合并${mergedHint}${manualSettle}。` };
  }
  if (!existsSync(issue.worktree)) {
    return { ok: false, code: 'NO_WORKSPACE', reason: `issue #${id} 的副本目录已不存在：${issue.worktree}${mergedHint}${manualSettle}。` };
  }
  // cleanupWorkspace 把 worktree 从 git 摘掉后目录可能留在原地变空壳，台账 worktree 字段按
  // 既有设计也不一定清（lib/concerto-worktree.js:607 的 upsertIssue(worktree:'') 只是尽力而为地清台账）。于是后续合并会在空壳里跑 npm test
  // → 满屏 MODULE_NOT_FOUND → 回 TEST_FAILED，把「其实早就合完了」误报成失败（#123、#126
  // 各踩一次）。空壳判定排在漂移/审校/判据/测试任何闸之前，命中即回，别再去碰副本。
  if (isShellWorkspace(issue.worktree)) {
    return {
      ok: false, code: 'ALREADY_MERGED', ...(landedCommit ? { mergeCommit: landedCommit } : {}),
      reason: [
        `issue #${id} 的副本是空壳（${issue.worktree} 整棵树里没有任何文件）—— 副本已拆，没有可合并的改动。`,
        landedCommit ? `台账已记合并提交 ${landedCommit.slice(0, 8)}。` : '台账里没有合并提交，但空壳副本也拿不出改动。',
        // #152：mergeCommit 在册但 status 还没转 DONE 的中断窗口，以前这里只说「没有合并提交」或
        // 干脆不提 —— 人看到 ALREADY_MERGED 以为是终态，DONE 永远补不上。补上同一套出路文案。
        ...(unfinished ? [`台账状态：${unfinished}。`] : []),
        '若确认要重做，请先 git worktree add 重建副本，或开回归单（code_op regress from=' + id + '）。',
      ].join('\n'),
    };
  }
  // 审校/审计/判据三道闸的判定都收敛到 decideRelease（lib/concerto-gate-policy.js）：
  // 这里只做 IO（读规则、跑 checkDiff、写留痕），判定本身是纯函数。
  // 闸码必须落盘（#92）：归因（lib/concerto-knowledge.js 的 signalFromIssue）只读台账的
  // `issue.gate.code`，拒绝只写在 return 里等于把码扔进一次性回执 —— 采不到，BLAME_TABLE 全成死键。
  // 合并成功必须清掉旧码（浅合并是整对象替换），否则重试成功后再采集会拿旧失败码误归因。
  // 定义放在最前面：下面各道闸（含 DIRTY_COPY）的拒绝都要留痕。
  // #145：写完闸就不再是「拒绝的副作用」，而是归因输入 —— 已 DONE 的单不接受新闸码。
  // 同一副本上的两条合并（自动 / 手动）在闸跑动期间可能已经有一条落地（进程内锁挡不住另一个
  // 进程，也挡不住重启前的旧宿主），这时把 TEST_FAILED 写进一条已完成的单等于凭空造指标：
  // signalFromIssue 只读 issue.gate.code，不读回执。降级成进度留痕，结论作废。
  // #152：闸码写不进台账时（锁超时 / 并发漂移），回执必须把这件事说出来 —— 静默丢掉等于归因
  // （signalFromIssue 只读 issue.gate.code）凭空消失，正是本仓一直在灭的「假指标」。
  const gateWriteFailures = [];
  // #189：每次合并尝试（放行或拒绝）都要留下「哪几道闸跑过、跑在哪棵树上、各自什么结果」。
  // `gate={}` 区分不了「跑过并通过」与「根本没跑」——#178 就这么红着进了主干（178.json 里 gate={}、
  // 没有 testSkip，回执却打了「✓ 测试闸」）。trace 随每次 recordGate 落账；成功落地时与 gate.test
  // 一起写。只留最近 40 条：这是给人看的现场，不是审计流水（全量在台账的 progress 里）。
  const trace = [];
  const traceAt = (gate, ranOn, result, why) => {
    trace.push({ gate, ranOn, result: String(result), ...(why ? { why: String(why).slice(0, 200) } : {}) });
  };
  const withGateWriteNote = (res) => {
    if (!gateWriteFailures.length) return res;
    const uniq = [...new Set(gateWriteFailures)];
    const note = `⚠ 闸码未写入台账（${uniq.join('、')}），本次归因采集会缺这一条；确认没有别的写者在跑后重试合并可补写。`;
    return res.ok
      ? { ...res, gateWriteFailed: uniq, note: [res.note, note].filter(Boolean).join('\n') }
      : { ...res, gateWriteFailed: uniq, reason: [res.reason, note].filter(Boolean).join('\n') };
  };
  // #208：#189 把测试闸搬到主工作树（`merge --no-commit` 到 `commit` 之间），于是两件以前只发生在
  // 副本里的事落到了开发者的树上：① 失败路径的兜底 `reset --hard HEAD` 会抹掉这段时间里的手改；
  // ② 测试跑在主树上，写的是开发者的真实落点。
  // 「兜底硬回退」的许可证据只有一份：mergeTouched = 本次合并自己触及的路径
  // （`git diff --name-only HEAD`，合并刚 staged 时取）。tracked 脏文件全部落在它里面才允许 reset --hard。
  // testTouched（测试前后 status 差集）只用来在回执里标注「这处脏是测试跑动期间出现的」——
  // 它不能当许可：开发者手改与测试写脏在时间上不可区分，凭它撤改动就可能抹掉手写内容。
  let mergeTouched = null; // null = 没取到证据 → 一律不许硬回退
  let testTouched = new Set();
  // `git status --porcelain` 行的路径：跳过行首固定的 `XY `（两个状态列 + 一个空格）。
  // #208：**只吃原始行**（statusLines 只去行尾空白）。porcelain 的纯工作区改动行形如 `" M x"`，
  // 只有**一个**状态字符；先 trim 再 slice(3) 会连路径首字母一起削掉（`notes.txt` → `otes.txt`），
  // 回执/台账里的路径就 resolve 不到；更糟的是截断后的名字若恰好等于某条 mergeTouched 路径，
  // 这处手改会被当成合并自有，从而允许 reset --hard 抹掉 —— 正是本单要堵的那条路。
  // 已知上限：git 会给含特殊字符的路径加引号（core.quotePath），那种路径与集合比对不上 →
  // 落进「合并之外」侧 → 拒绝硬回退。宁可留现场让人看一眼，也不抹掉手改。
  const pathOf = (line) => String(line).slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, '').trim();
  // 保留行首状态列（pathOf 依赖列宽），只去行尾空白 —— 也别 trim 掉行首那半个状态列。
  const statusLines = (res) => String(res?.stdout ?? '')
    .split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim()).filter(notManagedLine);
  const dirtyLinesNow = async () => statusLines(
    await runCommand(['git', '--no-optional-locks', '-C', dir, 'status', '--porcelain'], { cwd: dir, timeoutMs: 30000 }).catch(() => null),
  );
  /** 撤掉 `--no-commit` 的合并现场，并**复核**是否真干净（exit=0 ≠ 现场干净）。见调用处注释。 */
  const abortMergedTree = async () => {
    await runCommand(['git', '--no-optional-locks', '-C', dir, 'merge', '--abort'], { cwd: dir, timeoutMs: 30000 }).catch(() => null);
    const inspect = async () => {
      const status = await runCommand(['git', '--no-optional-locks', '-C', dir, 'status', '--porcelain'], { cwd: dir, timeoutMs: 30000 }).catch(() => null);
      const head = await runCommand(['git', '--no-optional-locks', '-C', dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: dir, timeoutMs: 30000 }).catch(() => null);
      return {
        dirty: statusLines(status),
        mergeHead: head?.code === 0,
      };
    };
    let state = await inspect();
    if (state.dirty.length || state.mergeHead) {
      // merge --abort（reset --merge）在「测试把工作区写脏」时会拒绝覆盖自己的改动。
      // #208：兜底前先要证据 —— 进合并前的漂移闸证明的是**进合并前**主树干净，证不了测试跑动
      // 这几分钟里没人手改；旧实现在这里无条件 `reset --hard HEAD`，手改就无声消失了。
      // 已知上限：开发者手改的正好是本次合并也触及的文件时，与合并结果无法区分，仍会被撤掉。
      const tracked = state.dirty.filter((line) => !line.startsWith('??'));
      const outside = tracked.filter((line) => !(mergeTouched && mergeTouched.has(pathOf(line))));
      if (!mergeTouched || outside.length) {
        state.hardReset = false;
        // 没取到合并触及的路径集合时，把所有 tracked 脏文件都当「说不清来历」—— 一条也不撤。
        state.keptHandEdits = mergeTouched ? outside.map(pathOf) : tracked.map(pathOf);
        state.fromTest = state.keptHandEdits.filter((p) => testTouched.has(p));
        return state;
      }
      await runCommand(['git', '--no-optional-locks', '-C', dir, 'reset', '--hard', 'HEAD'], { cwd: dir, timeoutMs: 60000 }).catch(() => null);
      state = await inspect();
      state.hardReset = true;
    }
    return state;
  };
  const sceneLine = (state) => {
    const head = `现场复核：git status ${state.dirty.length
      ? `仍有 ${state.dirty.length} 处改动（${state.dirty.slice(0, 3).map(pathOf).join('、')}）`
      : '干净'}；MERGE_HEAD ${state.mergeHead ? '仍在（未撤净，人工 git merge --abort 后重试）' : '已消失'}`;
    if (Array.isArray(state.keptHandEdits) && state.keptHandEdits.length) {
      // #208：保留了现场，就不许把话说成「已回干净状态」—— 给人可照抄的处置命令。
      const fromTest = Array.isArray(state.fromTest) && state.fromTest.length
        ? `；其中 ${state.fromTest.length} 处（${state.fromTest.slice(0, 2).join('、')}）是测试跑动期间出现的 ——`
          + '是测试写脏还是手改分不清，一律保留' : '';
      return `${head}。**未硬回退**：主树有 ${state.keptHandEdits.length} 处合并之外的改动（${state.keptHandEdits.slice(0, 3).join('、')}），`
        + `reset --hard 会连它们一起抹掉，已原样保留${fromTest}；人工处置：git -C "${dir}" merge --abort（若仍冲突）`
        + ` 或 git -C "${dir}" checkout -- <上述路径>，确认后重试。`;
    }
    return `${head}。`;
  };
  // code=null = 只落现场证据（trace），不写归因码 —— 「判不了」不是「判负」，别让 signalFromIssue
  // 把一次闸跑不动算到某个角色头上（#145 的老口径，原样保留）。
  const recordGate = async (code, extra = {}) => {
    // #152：判「已落地？」与写闸码同一个锁内快照 —— 旧实现在锁外 getIssue，闸跑动期间的落地写
    // 会从这个窗口漏进去，闸码仍被写进已完成的单。
    // 失败分两类：锁超时/并发漂移是「台账暂时写不进」，记日志 + 让回执带上事实（不挡拒绝）：
    // 写盘真坏了（LEDGER_WRITE_FAILED 等）照旧外抛，不能靠一句「留痕失败不挡拒绝」吞掉。
    try {
      await mutateLedger(dir, (data) => {
        const row = (data.issues ?? []).find((item) => String(item.id) === id);
        if (isLanded(row)) {
          const sha = String(row?.mergeCommit ?? '').trim();
          const pending = landedNotSettled(row);
          const where = pending || `合并已由另一路径完成（${sha ? sha.slice(0, 8) : 'DONE，mergeCommit 缺失'}）`;
          // 这条留痕没有自动收尾的下游（本闸结论已作废、回执是别的码），中断窗口要给人可照抄的出口。
          const exit = pending ? `；人工收尾：code_op set id=${id} status=DONE` : '';
          appendProgressOn(data, id, `⚠ ${where}${exit}，本闸结论作废（${code ?? '现场'} 未写入 issue.gate）。`);
          return;
        }
        applyIssuePatch(data, {
          id,
          gate: {
            at: new Date().toISOString(),
            ...(code ? { code } : {}),
            ...extra,
            // #189：trace 放最后 —— 调用方的 extra 不能把它顶掉。
            total: trace.length,
            trace: trace.slice(-40),
          },
        });
      }, { ids: [id] });
      // #326：拒绝事件落 workspace 事件流（指标 gateHits 从事件重算，不读报告自报）。
      if (isGateRefusalCode(code)) {
        try {
          appendEvent(dir, { ev: { type: 'gate_refuse', kind: 'gate_refuse', issue: String(id), code: String(code) } });
        } catch { /* 事件写失败不挡闸 */ }
      }
    } catch (error) {
      const why = String(error?.code ?? '');
      if (why !== 'LEDGER_LOCK_TIMEOUT' && why !== 'LEDGER_WRITE_CONFLICT') throw error;
      gateWriteFailures.push(why);
      const detail = Array.isArray(error?.ids) && error.ids.length ? `，被动条目：${error.ids.join('、')}` : '';
      console.error(`[concerto] issue #${id} 的闸码 ${code} 未写入台账（${why}）${detail}`);
    }
  };
  // #406：判「审校/审计过没过」之前，现读一次台账（见 reloadJudgedIssue）。读不出来就拒 ——
  // 拿进门口那份快照下结论，正是本单要堵的「按上一版判」。闸码这次不写：拒绝的原因是读不到台账，
  // 不是审校没过，写进去会把归因（只读 issue.gate.code）引到错误的那一格。
  const judgedNow = await reloadJudgedIssue(dir, id);
  if (!judgedNow.ok) {
    return withGateWriteNote({
      ok: false, code: 'LEDGER_RELOAD_FAILED',
      reason: `issue #${id} 的台账这次读不出来（${judgedNow.error?.message ?? String(judgedNow.error)}），`
        + '审校/审计结论只能按进门口那份快照判，而它可能已经是上一版 —— 不拿它下结论。'
        + '本次未合并、未写闸码；确认台账可读后重试 code_merge。',
    });
  }
  const verdictsOf = (src) => ({
    review: String(src.review?.verdict ?? '').trim(),
    audit: String(src.audit?.verdict ?? '').trim(),
  });
  const snapshotVerdicts = verdictsOf(issue);
  const judgedFromSnapshot = [];
  if (judgedNow.row) {
    // 盘上**有**这个字段就以盘上为准（`review: null` 也算「有」：那等于结论被清掉，不能沿用旧 PASS）；
    // 盘上整组没有它就沿用快照 —— 闸自己写闸码时造出的行只有 `gate`，既没审校也没审计，
    // 那不是「结论被改判」。生产上 review 只由审校会话写入、不会被清空（#257 重开只重置 reviewRounds），
    // 所以这条回落不会让「盘上已是 FAIL、闸按旧 PASS 放行」发生。
    issue = { ...issue };
    for (const field of JUDGED_LEDGER_FIELDS) {
      if (Object.hasOwn(judgedNow.row, field)) issue[field] = judgedNow.row[field];
      else judgedFromSnapshot.push(field);
    }
  }
  const verdictText = (src) => {
    const fellBack = judgedFromSnapshot.filter((field) => field === 'review' || field === 'audit');
    const now = verdictsOf(src);
    return `review.verdict=${now.review || 'missing'}、audit.verdict=${now.audit || 'missing'}`
      + (fellBack.length ? `（${fellBack.join('/')} 台账里没有，用的是快照值）` : '');
  };
  const ledgerView = judgedNow.row
    ? `台账现读（${judgedNow.mtimeMs ? `mtime ${new Date(judgedNow.mtimeMs).toISOString()}` : 'mtime 未知'}）：${verdictText(issue)}`
    : `台账里查不到这一行（测试桩或还没落账），按调用方传入的快照判：${verdictText(issue)}`;
  // 快照与现读不一致时明说是「重读过」，否则人只会以为是同一次判定换了个说法。
  const ledgerDrift = !judgedNow.row ? '' : (() => {
    const nowVerdicts = verdictsOf(issue);
    const changed = Object.keys(nowVerdicts)
      .filter((gate) => nowVerdicts[gate] !== snapshotVerdicts[gate])
      .map((gate) => `${gate}.verdict 由快照的「${snapshotVerdicts[gate] || 'missing'}」变为「${nowVerdicts[gate] || 'missing'}」`);
    return changed.length ? `判定前重读过台账：${changed.join('；')}` : '';
  })();
  const ledgerNote = [ledgerView, ledgerDrift].filter(Boolean).join('\n');
  // #145：进门口那份 issue 快照会过期 —— 闸一道接一道跑下来是 60 秒量级，期间同一单可能已被
  // 另一条路径合进主干并转 DONE。凡是「要按台账下定论」之前都现读一次：已 DONE 或 mergeCommit
  // 在册就立刻收手，不再跑闸、不再碰副本（副本可能正被那条路径拆到一半）。
  const rereadMerged = async () => {
    const now = await getIssue(dir, id).catch(() => null);
    if (!isLanded(now)) return null;
    const sha = String(now?.mergeCommit ?? '').trim();
    const at = String(now?.mergedAt ?? '').trim();
    // 中断窗口（mergeCommit 已写、DONE 未写）单独说清，并给人工收尾的路 —— 旧文案只说「已合并，
    // 不需要再合」，人以为完事了，DONE 永远补不上（#146）。
    const pending = landedNotSettled(now);
    return withGateWriteNote({
      ok: false, code: 'ALREADY_MERGED', ...(sha ? { mergeCommit: sha } : {}),
      reason: `issue #${id} ${pending || `已于 ${sha ? sha.slice(0, 8) : '（mergeCommit 缺失）'} 合进主干${at ? `（${at}）` : ''}，不需要再合。`}`
        + '本次是在另一条合并路径落地之后才读到台账（闸跑到一半时进门口的快照过期），所有闸结论作废，未写入 issue.gate。',
    });
  };
  const review = normalizeReview(issue.review);
  const audit = normalizeAudit(issue.audit);
  // #326：skip 留痕带 expiresAt + binding —— 未过期且绑定（审校 verdict + 副本 HEAD）一致才沿用；
  // 过期或绑定的结论/HEAD 变了（新提交 / 新 FAIL）不再放行并记 skip_expire 事件。
  const skipNow = Date.now();
  const skipWt = headShaOf(issue.worktree);
  const skipHeadSha = skipWt?.sha ?? '';
  // #379：审校指纹的基线由写侧落账（`review.patchBase`）。闸侧重算必须用同一个 ref，否则 PR base 不是
  // main/master 时两侧各算一段 diff，同一份内容也会判成 REVIEW_STALE。老台账没有该字段才走缺省解析。
  const reviewPatchBase = String(issue.review?.patchBase ?? '').trim();
  const skipPatch = skipHeadSha ? patchIdOf(issue.worktree, reviewPatchBase || undefined) : { ok: false };
  const skipPatchId = skipPatch.ok ? String(skipPatch.patchId ?? '') : '';
  const reviewVerdictNow = String(review?.verdict ?? (String(issue.review?.verdict ?? '').trim() || 'missing'));
  const skipBinding = {
    review: skipBindingOf({
      verdict: reviewVerdictNow, headSha: skipHeadSha, patchId: skipPatchId, patchOk: skipPatch.ok === true,
      ...reviewSkipIdentity(review),
    }),
    audit: skipBindingOf({ headSha: skipHeadSha, patchId: skipPatchId, patchOk: skipPatch.ok === true }),
    test: skipBindingOf({ headSha: skipHeadSha, patchId: skipPatchId, patchOk: skipPatch.ok === true }),
  };
  const skipRes = {
    review: resolveSkip({ trace: issue.reviewSkip, explicit: skipReview === true, nowMs: skipNow, binding: skipBinding.review }),
    audit: resolveSkip({ trace: issue.auditSkip, explicit: skipAudit === true, nowMs: skipNow, binding: skipBinding.audit }),
    test: resolveSkip({ trace: issue.testSkip, explicit: skipTest === true, nowMs: skipNow, binding: skipBinding.test }),
  };
  skipReview = skipRes.review.skip;
  skipAudit = skipRes.audit.skip;
  skipTest = skipRes.test.skip;
  // 只有本次显式传 skip*=true 才写新留痕/新 skip_grant；继承未过期的旧留痕时原样沿用，
  // 不得重写 expiresAt —— 否则 7 天内反复重试合并就能给同一次跳过无限续期。
  const skipExplicit = {
    review: skipRes.review.by === 'explicit',
    audit: skipRes.audit.by === 'explicit',
    test: skipRes.test.by === 'explicit',
  };
  const skipNames = { review: '审校', audit: '判据', test: '测试' };
  const skipNotes = [];
  for (const [kind, field, res] of [['review', 'reviewSkip', skipRes.review], ['audit', 'auditSkip', skipRes.audit], ['test', 'testSkip', skipRes.test]]) {
    if (res.by === 'expired' || res.by === 'stale') {
      if (!issue[field]?.expiredAt) {
        const why = res.by === 'expired' ? 'skip 留痕已过期，不再放行' : (res.reason ?? 'skip 留痕已失效，不再放行');
        try { recordSkipEvent(dir, { kind: 'skip_expire', issue: id, gate: kind, expiresAt: res.expiresAt, reason: why }); } catch { /* 事件写失败不挡闸 */ }
        await upsertIssue(dir, { id, [field]: { ...issue[field], expiredAt: new Date().toISOString() } }).catch(() => {});
      }
      skipNotes.push(res.by === 'expired'
        ? `${skipNames[kind]} 的旧 skip 留痕已过期，不再放行。`
        : `${skipNames[kind]} 的旧 skip 留痕已失效（${res.reason ?? '与当前现场不一致'}），不再放行。`);
    } else if (res.by === 'inherited') {
      skipNotes.push(`${skipNames[kind]} 沿用未过期的 skip 留痕（到期 ${res.expiresAt}）。`);
    }
  }
  let skipNote = '';
  let stashNote = '';
  let reviewDetail = '';
  let gateReview = review;
  if (review?.verdict !== 'PASS') {
    // 「有字段但值不合法」和「压根没写」不是一回事，分开报，否则查台账查不出来。
    const rawVerdict = String(issue.review?.verdict ?? '').trim();
    // #200：没有 verdict 时再分一层 —— 最近一次审校是「会话崩了 / 报告没写 VERDICT」（reviewGaps 有记录），
    // 还是干脆没派过审校。前者说「审校未完成」，绝不能写成「审校未通过/FAIL」：没人给出过结论。
    const gap = (Array.isArray(issue.reviewGaps) ? issue.reviewGaps : [])
      .filter((item) => item && typeof item === 'object' && String(item.kind ?? 'review') === 'review')
      .at(-1);
    const why = review?.verdict === 'FAIL'
      ? `审校结论是 FAIL（reviewer ${review.by || '未知'}）`
      : rawVerdict
        ? `账本里的 review.verdict 非法（「${rawVerdict}」，只认 ${REVIEW_VERDICTS.join(' / ')}）`
        : gap
          ? `${gapWhyText(gap)}，账本里没有 PASS/FAIL`
          : (review?.startedAtSha || issue.reviewerChildId)
            ? `派过审校（起点 ${String(review?.startedAtSha ?? '无').slice(0, 12)}`
              + `${issue.reviewerChildId ? `，会话 ${issue.reviewerChildId}` : ''}）但台账里没有任何结论记录`
              + ' —— 结算时没解析到 `VERDICT:` 行，不是判负'
            : '账本里没有审校结论（issue.review 缺失，没派过审校）';
    const note = String(issue.reviewNote ?? '').trim();
    reviewDetail = [
      `${why}，拒绝合并 issue #${id}。`,
      `${ledgerNote}。`,
      ...(gap && review?.verdict !== 'FAIL'
        ? ['没拿到结论的那次审校不算审过：重派一次审校即可（code_op dispatch id=' + id + ' role=reviewer），它不是被判负，不需要先改代码。']
        : []),
      // #437：把「它到底说了什么」直接摆进回执 —— 起点、落盘路径 + 尾部足以看出它把结论写在了别处。
      ...(gap?.sha ? [`那次审校的起点：${String(gap.sha).slice(0, 12)}`] : []),
      ...(gap?.textPath ? [`那次审校的最终文本已留档：${gap.textPath}`] : []),
      ...(gap?.tail ? ['最终文本尾部：', '```', gap.tail, '```'] : []),
      ...(note ? [`审校会话留下的备注：${note}`] : []),
      '先让插件代起审校会话：code_op dispatch id=' + id + ' role=reviewer（它去副本里审，报告最后一行写 `VERDICT: PASS|FAIL`，结算自动回写 issue.review）；',
      '结论只能由审校会话在它审过的那棵树上写出 —— 没派过审校的单没有「起点」，写 review 会被拒（REVIEW_UNBOUND）。',
      '确实要跳过审校：code_merge 传 skipReview=true（账本会记 reviewSkip 留痕）。',
    ].join('\n');
    // 审校闸是第一道：不过就立刻拒，不再跑判据 —— 闸序是 REVIEW_REQUIRED →
    // AUDIT_FAILED → CONSTRAINT_*。以前这里只拼文案不回，判据 FAIL 的单会先被报成
    // CONSTRAINT_FAILED，把真正的原因（没审校）埋掉。
    if (skipReview !== true) {
      // #189：拒因也要落账 —— 只写在 return 里的码进不了 issue.gate.code，归因查表永远看不到
      // 「这次合并没有审校结论」。（REVIEW_REQUIRED 已在归因闭集里。）
      traceAt('review', 'ledger', review?.verdict ?? 'missing', why);
      await recordGate('REVIEW_REQUIRED', { why: String(why).slice(0, 200) });
      return withGateWriteNote({
        ok: false, code: 'REVIEW_REQUIRED',
        reason: skipNotes.length ? [reviewDetail, ...skipNotes].join('\n') : reviewDetail,
      });
    }
    // 显式跳过：留痕，别让「没审就合」变成无声的默认。跳过的是 FAIL 更要显眼。
    // #225：与 PASS 跳过分支同一份形状（cov/sandboxFact 由 reviewSkipTrace 一处产出），
    // 否则同一张单的 reviewSkip 会因为走哪条分支而长得不一样，读台账的人判不出记了什么。
    const missTrace = skipExplicit.review
      ? {
        ...reviewSkipTrace(review, skipBinding.review),
        reason: review?.verdict === 'FAIL' ? 'fail' : 'missing',
        overrode: review?.verdict ?? rawVerdict ?? '',
      }
      : issue.reviewSkip;
    if (skipExplicit.review) {
      await upsertIssue(dir, { id, reviewSkip: missTrace });
      try { recordSkipEvent(dir, { kind: 'skip_grant', issue: id, gate: 'review', expiresAt: missTrace.expiresAt, reason: `skipReview: ${review?.verdict === 'FAIL' ? 'fail' : 'missing'}` }); } catch { /* 事件写失败不挡闸 */ }
      if (review?.verdict === 'FAIL') skipNote = `⚠ 本次跳过的是 FAIL 审校结论（reviewer ${review.by || '未知'}），${reviewSkipNote(missTrace)}`;
      else skipNote = `⚠ 本次跳过的是「没有审校结论」，${reviewSkipNote(missTrace)}`;
    }
    gateReview = { verdict: 'PASS', by: review?.by || 'skipReview', skipped: true };
  }
  // 结论绑定（用户 m32912：方案 B + sha 绑定）：审校闸过了之后还要问一句
  // 「审的还是现在这份吗」。副本在审校之后又有了提交，那这份 PASS 指的是另一个对象，
  // 合并过去等于把没审过的东西合进主干。（未提交改动由下方 DIRTY_COPY 统一拦，见 #138。）
  // #194：写入口已经堵死（recordReview 无起点 → REVIEW_UNBOUND、读不出 HEAD → REVIEW_UNVERIFIED、
  // 副本脏 → REVIEW_DIRTY_COPY），所以这里遇到「没有 sha 的 PASS」只剩老台账与手改 upsertIssue 两种
  // 历史形态。仍按 legacy 放行并在回执里点明代价（不是静默通过），因为本单要堵的是「结论不绑它审过
  // 的那棵树」，而这类记录在机制上已经不可能再产生。
  let staleNote = '';
  let patchNote = '';
  if (review?.verdict === 'PASS' && skipReview !== true) {
    // #194：结论必须来自一棵干净的树。脏副本上得出的 PASS，其「被审对象 = 某个 commit」不成立 ——
    // 审校者看到的未提交改动不属于任何 commit，合并带不过去。新写入已在 recordReview 里拒
    // （REVIEW_DIRTY_COPY），这里是老台账与手改的残留：同样不许放行。
    // #370：STATE_ROWS 的 `REVIEW_STALE`（reviewDirty）行锚在这个分支上 —— 分支本身没有名字，
    // 补一个具名常量当地标，锚才不会随上下文漂到相邻的 `patchNote`/`staleNote` 块（零行为变化）。
    const reviewDirty = review.dirty === true;
    if (reviewDirty) {
      traceAt('review', 'ledger', 'stale(dirty)', String(review.headSha ?? '').slice(0, 12));
      await recordGate('REVIEW_STALE', { why: 'review.dirty=true' });
      return withGateWriteNote({
        ok: false, code: 'REVIEW_STALE',
        reason: [
          `issue #${id} 的审校结论是在脏副本上得出的（review.dirty=true${review.headSha ? `，当时 HEAD ${String(review.headSha).slice(0, 12)}` : ''}）——`,
          '那时工作区有未提交改动，这份 PASS 绑不到一个确定的 commit。两条路：',
          `- 重新审：code_op dispatch id=${id} role=reviewer（现在是干净的就直接出结论）；`,
          '- 确认结论仍然成立：code_merge 传 skipReview=true（账本记 reviewSkip 留痕）。',
        ].join(''),
      });
    }
    // #194：绑的是「结论实际检出的那棵树」。recordReview 写入时 headSha 与 sha 同值；
    // 手写/老台账可能只有其中一个 —— 有 headSha 就认它。
    const reviewedSha = String(review.headSha ?? review.sha ?? '').trim();
    if (!reviewedSha) {
      staleNote = '⚠ 这份审校结论没有绑定 commit（老台账遗留形态），本次按 legacy 放行 —— 本单之后新的结论都由 recordReview 写起点，不会再缺。';
    } else {
      const now = headShaOf(issue.worktree);
      // #201：读不出当前 HEAD（副本被拆了 / git 跑不动）时以前是 `now &&` 短路跳过整段比对 ——
      // 「判不了」被当成了「没变」，一份绑在别的 commit 上的 PASS 就这么进了主干。写入口
      // （recordReview）遇到同样的情形是 REVIEW_UNVERIFIED，合并闸同口径：拒，不猜。
      if (!now) {
        traceAt('review', 'ledger', 'unverified', reviewedSha.slice(0, 12));
        await recordGate('REVIEW_UNVERIFIED', { why: '读不出副本 HEAD' });
        return withGateWriteNote({
          ok: false, code: 'REVIEW_UNVERIFIED',
          reason: [
            `issue #${id} 的副本 HEAD 读不出（${issue.worktree ? `git 跑不动：${issue.worktree}` : '台账里没有 worktree'}）——`,
            `判不了这条 PASS（绑在 ${reviewedSha.slice(0, 12)} 上）是不是盖在它审过的那棵树上，拒绝合并。`,
            '先看现场：code_op mergeStatus 或 git worktree list 查副本是否还在；',
            `副本找不回来就重审：code_op dispatch id=${id} role=reviewer；`,
            '- 确认结论仍然成立：code_merge 传 skipReview=true（账本记 reviewSkip 留痕）。',
          ].join('\n'),
        });
      }
      if (now.sha !== reviewedSha) {
        // #141：sha 变了不等于内容变了（rebase / 补一条无关提交）。PASS 绑的是 diff 内容：
        // patch-id 相同就迁移 PASS（不静默，回执明写），不同才算真过期。
        // #393 现象②：先把基线引用抓新，否则副本里旧的 `origin/main` 会让主干自己的提交
        // 被算成「本分支带了什么」→ 一份没动过的 PASS 判成 REVIEW_STALE。
        const refreshedBase = reviewPatchBase
          ? await refreshReviewBase({ worktree: issue.worktree, base: reviewPatchBase, runCommand })
          : false;
        // #393：抓新过就要说 —— 否则「内容一致」这四个字看不出比对时用的是新基线还是副本里那条旧引用。
        const refreshedNote = refreshedBase
          ? `已刷新基线（${String(reviewPatchBase).startsWith('origin/') ? reviewPatchBase : `origin/${reviewPatchBase}`}）后比对：`
          : '';
        const nowPatch = patchIdOf(issue.worktree, reviewPatchBase || undefined);
        const reviewedPatch = String(review.patchId ?? '').trim();
        const patchMatches = Boolean(nowPatch.ok && reviewedPatch && nowPatch.patchId && nowPatch.patchId === reviewedPatch);
        // #393 现象②：patch-id 不同不等于「有人新写了代码」。先问一句「是不是只并了主干」：审校版仍是
        // HEAD 祖先、且 HEAD 的树 == 「审校版 + 现基线」的机械合并结果 → 只是 base 前移。它证明的是更硬的
        // 事实（整棵树等价），所以放在「内容变了」之前判；patch-id 已经相等时不必再花子进程。
        // 但它是**对一次 patch-id 差异的解释**，前提是两侧指纹都在：写侧落过 `UNKNOWN:`（当时就算不出）
        // 或当前算不出时，没有差异可解释 —— 那就是「判不了」，走下面的 REVIEW_UNVERIFIED，不许拿树等价
        // 这条捷径顶上（#379 判据：判不了 ≠ 内容没变，也不许退化成 legacy 放行）。
        const fingerprintKnown = Boolean(reviewedPatch) && nowPatch.ok === true;
        const advanced = patchMatches || !fingerprintKnown
          ? { ok: false, reason: '' }
          : await baseAdvanceOnly({ worktree: issue.worktree, base: reviewPatchBase, reviewedSha, headSha: now.sha, runCommand });
        if (patchMatches) {
          patchNote = `${refreshedNote}审校时是 ${reviewedSha.slice(0, 12)}，现在是 ${now.sha.slice(0, 12)}，diff 内容一致（patch-id 相同），PASS 迁移 —— 审校之后副本多了提交，内容等价。`;
        } else if (advanced.ok) {
          patchNote = `${refreshedNote}审校时是 ${reviewedSha.slice(0, 12)}，现在是 ${now.sha.slice(0, 12)}：patch-id 变了，但只是基线前移（HEAD 内容 = 审校版在 ${advanced.base} 上的机械合并结果，tree ${advanced.tree.slice(0, 8)}），没有人新写代码，PASS 迁移。`;
        } else {
          // #379（判据 state-probe-failopen）：写侧落过 UNKNOWN 的账，说明这次内容绑定**当时就判不了**。
          // 那不是「内容变了」（REVIEW_STALE），是「判不了」——同口径落 REVIEW_UNVERIFIED，不许因为它
          // 长得像旧台账就退化成放行。
          const patchNoteUnknown = String(review.patchBaseNote ?? '').trim();
          const patchUnknown = patchNoteUnknown.startsWith('UNKNOWN:');
          const why = patchUnknown
            ? `审校落账时就没算出内容指纹（${patchNoteUnknown.slice(0, 120)}）—— 判不了不等于内容没变`
            : !nowPatch.ok
              ? `算不出当前 diff 的 patch-id（${nowPatch.reason ?? '未知'}）—— 判不了不等于内容没变`
              : !reviewedPatch
                ? '审校结论没有记 patch-id（旧台账），无法证明当前 diff 与当时一致'
                : `diff 内容变了（patch-id 不同，${advanced.reason}）`;
          // #383（#379 审校 LOW）：算不出来（`!nowPatch.ok`）与写侧「落账时就算不出」（`UNKNOWN:`）是同一件事
          // ——**判不了**。以前前者落在 `REVIEW_STALE`，同一种判不了按走哪条分支报出两个码，读码的人分不清
          // 「内容变了」和「算不出来」。两条合流到 `REVIEW_UNVERIFIED`（与写侧 UNKNOWN 同口径）。
          const patchUncomputable = patchUnknown || !nowPatch.ok;
          const staleCode = patchUncomputable ? 'REVIEW_UNVERIFIED' : 'REVIEW_STALE';
          traceAt('review', 'ledger', patchUncomputable ? 'unverified(patch)' : 'stale(sha)', why);
          await recordGate(staleCode, { why: String(why).slice(0, 200) });
          return withGateWriteNote({
            ok: false, code: staleCode,
            reason: [
              `issue #${id} 的审校结论绑在 ${reviewedSha.slice(0, 12)} 上，副本现在是 ${now.sha.slice(0, 12)} —— 审完之后又有了新提交，且${why}。`,
              '这份 PASS 说的是另一版内容，合并它会绕过审校。两条路：',
              `- 重新审：code_op dispatch id=${id} role=reviewer（审完自动回写新 sha 与 patch-id）；`,
              '- 确认内容等价：code_merge 传 skipReview=true（账本记 reviewSkip 留痕）。',
            ].join('\n'),
          });
        }
      }
    }
  }
  traceAt('review', 'ledger', review?.verdict === 'PASS'
    ? (skipReview === true ? 'PASS(skipReview)' : 'PASS')
    : `skipped(${review?.verdict ?? 'missing'})`);
  // 既有行为：审计人的 FAIL 先于机器判据（「人的否决权排最前」，既有 demo 依赖）。
  // 策略函数内部的判定顺序仍按 S4c 规定；这条只为保持旧优先级。
  // 审计票是可选的人工复核，不是机器闸：没票照样能合。但人写了 FAIL 就必须听。
  // #370：STATE_ROWS 的 `AUDIT_FAILED` 行锚在这个分支上 —— 审计票否决权这段没有自己的函数名，
  // 补一个具名常量当地标（零行为变化）；不要靠加宽 `#mergeWorkspace` 区间把锚救回来。
  const auditFailed = audit?.verdict === 'FAIL';
  if (auditFailed) {
    traceAt('audit', 'ledger', 'FAIL', audit.by);
    await recordGate('AUDIT_FAILED', { why: String(audit.note ?? '').slice(0, 200) });
    return withGateWriteNote({
      ok: false, code: 'AUDIT_FAILED',
      reason: [
        `审计结论是 FAIL（auditor ${audit.by || '未知'}）${audit.note ? `：${audit.note}` : ''}，拒绝合并 issue #${id}。`,
        `${ledgerNote}。`,
        '按审计意见修完再走一遍；确认是误判：审计票由 auditor 会话或主 Agent 写，实现者自评无效，',
        '所以只能让 auditor 会话重审后回写 PASS。改动仍在副本里，没丢东西。',
      ].join('\n'),
    });
  }
  traceAt('audit', 'ledger', audit?.verdict ?? 'none');
  // #173/#176 覆盖率闸：判定块挪到测试计划之后（#210）—— 已合过的单要先得到 ALREADY_MERGED，
  // 不能被「审校覆盖了多少」抢先拒掉（REVIEW_PARTIAL 以前也排在祖先预判之前）。这里只声明变量。
  let coverageNote = '';
  // 待测试闸裁决的部分覆盖；null = 不涉及。裁决在测试闸之后（那才是替代证据）。
  let partialCoverage = null;
  // 机器判据由合并闸自己跑：它跑在主 Agent 的可写会话里，不像只读的审计会话那样连 git 都起不来。
  // 判不了（UNKNOWN）不等于没问题 —— 那是没验证，不许静默放行。
  // #396/#398：判据输入只有一份口径（`judgeInputsOf`）—— 写域闸判「改没改」、合并闸交给判据子进程、
  // `code_constraints check` 三处看同一张表（`JUDGE_INPUT_FIELDS`），少一个键就是自证的口子。
  const gateNotes = [staleNote, patchNote, ...skipNotes].filter(Boolean);
  let constraints;
  let core;
  if (skipAudit === true) {
    if (skipExplicit.audit) {
      const auditSkipAt = new Date().toISOString();
      const auditSkipExpires = skipExpiresAt();
      await upsertIssue(dir, {
        id,
        auditSkip: { at: auditSkipAt, expiresAt: auditSkipExpires, binding: skipBinding.audit, reason: 'requested', overrode: '' },
      });
      try { recordSkipEvent(dir, { kind: 'skip_grant', issue: id, gate: 'audit', expiresAt: auditSkipExpires, reason: 'skipAudit' }); } catch { /* 事件写失败不挡闸 */ }
      gateNotes.push('⚠ 本次跳过判据闸（skipAudit=true），已记入 auditSkip —— 机器判据这次没跑。');
    } else {
      gateNotes.push(`⚠ 沿用未过期的 auditSkip 留痕（到期 ${skipRes.audit.expiresAt}），本次跳过判据闸 —— 机器判据这次没跑。`);
    }
    constraints = { verdict: 'PASS', hits: [], warnings: [], skipped: true };
    core = await runProtectedCoreGate(issue, dir, runCommand);
  } else {
    // 判据规则从**合并目标**读，不从副本读：副本里的 docs/constraints.md 是判据覆盖入口，
    // 实现者只要写一行「outside-write-scope | WARN」就能给自己降级，而这条降级本身
    // 又落在 diff 里被判成 WARN —— 自证循环。规则取主仓，副本里改规则只会触发
    // constraint-rules-modified（WARN，人工确认）。规则读取也随子进程走，不在这层做。
    constraints = await runConstraintGate(issue, dir, runCommand);
    if (Array.isArray(constraints.ruleWarnings) && constraints.ruleWarnings.length) {
      gateNotes.push(['判据规则读取有告警：', ...constraints.ruleWarnings.map((w) => `> ! ${w}`)].join('\n'));
    }
    // WARN 注记用子进程返回的报告：formatReport 也来自盘上同一版本，不混两个版本。
    if (constraints.verdict === 'WARN') gateNotes.push(`判据引擎放行（Verdict WARN）：\n${constraints.report ?? ''}`);
    // 判据闸本身判不了（UNKNOWN）时由它拒（CONSTRAINT_UNVERIFIED），别抢先换成 PROTECTED_CORE_UNVERIFIED。
    core = constraints.verdict === 'UNKNOWN'
      ? { error: '', hits: [], weakened: [] }
      : normalizeProtectedCore(constraints.protectedCore);
  }
  // 判据闸的结论落进本次现场（#189）：它作用在 diff 上，ranOn 写 diff 而不是副本/合并树。
  // #217：`表源` 也进 trace —— 同一棵副本在宿主侧与子进程侧能给出相反 verdict，「用哪份归因表判的」
  // 必须留在现场，事后查账本不用复算。
  traceAt('constraints', 'diff', constraints?.verdict ?? 'unknown',
    constraints?.skipped
      ? 'skipAudit=true'
      : [constraints?.reason ?? `${(constraints?.hits ?? []).length} 条命中`,
        constraints?.tableSource ? `表源=${constraints.tableSource}` : ''].filter(Boolean).join('；'));
  // #326 受保护核心（X3）：改核心 → 强制 APPROVING（交人确认）；删/弱化判据 → 硬阻断。
  // 判定来自判据子进程（guard 从可信 rulesRoot 加载、diff 读副本）；skipAudit 时单跑 core 模式。
  if (core.error) {
    traceAt('protected-core', 'diff', 'unverified', core.error);
    await recordGate('PROTECTED_CORE_UNVERIFIED', { why: String(core.error).slice(0, 200) });
    return withGateWriteNote({
      ok: false, code: 'PROTECTED_CORE_UNVERIFIED',
      reason: `issue #${id} 的受保护核心判定跑不动（${core.error}）：判不了不等于没改核心，拒绝合并。先人工看副本 diff，确认后重试。`,
    });
  }
  if (core.weakened.length) {
    traceAt('protected-core', 'diff', 'weakened', core.weakened.map((w) => `${w.path}:${w.text}`).join(' | ').slice(0, 200));
    await recordGate('PROTECTED_CORE_WEAKENED', { why: `${core.weakened.length} 处判据定义被删/弱化` });
    return withGateWriteNote({
      ok: false, code: 'PROTECTED_CORE_WEAKENED',
      reason: [
        `issue #${id} 删除了/弱化了已有判据（${core.weakened.length} 处），拒绝合并：`,
        ...core.weakened.map((w) => `- ${w.path}：${w.why}（${w.text}）`),
        '这是机器闸自守线，不提供 approve/skip 绕过：把删除/降级改成人工评审后的单独变更，并由人决定是否接受。',
      ].join('\n'),
    });
  }
  if (core.hits.length) traceAt('protected-core', 'diff', 'approval', core.hits.join('、'));
  // 报告：审校会话的完整报告优先，没有审校报告才退回审计报告 / 实现者报告 —— 人工级高危从这里抽。
  // #161：reviewNote 不进高危抽取素材 —— 它是闸与自动合并的运维流水（现在还带原始测试输出），
  // 不是审校结论；喂给 decideRelease 会让输出里恰好像「高危表格行」的一行假阳性卡成 APPROVING。
  const primaryReport = issue.review?.report || issue.audit?.report;
  const report = String(primaryReport ?? '').trim()
    ? primaryReport
    : (String(issue.report ?? '').trim() ? issue.report : '');
  const decision = decideRelease({ review: gateReview, audit, constraints, report, status: issue.status });
  // 改受保护核心 → 强制人工确认（不改写别的拒因：前面已经被拒的仍按原码拒）。
  if (core.hits.length && decision.action !== 'refuse') {
    const coreRisks = core.hits.map((f) => ({ id: 'protected-core', level: 'high', path: f, evidence: '改动受保护核心，需人工确认' }));
    decision.action = 'approve';
    decision.status = 'APPROVING';
    decision.reason = `改动受保护核心（${core.hits.join('、')}），需要人确认后 approve=true 才合并。`;
    decision.risks = [...coreRisks, ...decision.risks];
    decision.autoApprove = false;
  }
  if (decision.action === 'refuse') {
    const code = decision.code;
    // 任何拒绝都要从 APPROVING 退回 REVIEW：审校/审计被推翻或判据翻车，
    // 都不是「等人放行」了 —— 停在 APPROVING 会让下一次合并被粘滞判断再拦一次。
    const wasApproving = String(issue.status ?? '').toUpperCase() === 'APPROVING';
    traceAt(code === 'APPROVAL_REQUIRED' ? 'approval' : 'release', 'ledger', `refuse ${code}`, '');
    await recordGate(code, String(code).startsWith('CONSTRAINT')
      ? {
        verdict: constraints.verdict,
        ...(constraints.reason ? { reason: String(constraints.reason).slice(0, 200) } : {}),
        // #217：判据用的是哪份归因表 —— 落在 issue.gate 里，`code_merge` 回执也原样带出。
        ...(constraints.tableSource ? { tableSource: String(constraints.tableSource) } : {}),
      }
      : {});
    if (wasApproving) {
      await upsertIssue(dir, { id, status: 'REVIEW' });
      await syncGateStatusLabel('REVIEW');
    }
    return withGateWriteNote({
      ok: false, code,
      reason: [
        code === 'REVIEW_REQUIRED' && reviewDetail ? reviewDetail : decision.reason,
        ...(wasApproving ? ['该单已从 APPROVING 退回 REVIEW；按上面的提示重走一遍合并。'] : []),
      ].join('\n'),
      ...(String(code).startsWith('CONSTRAINT')
        ? {
          constraints: {
            verdict: constraints.verdict,
            hits: constraints.hits,
            warnings: constraints.warnings,
            ...(constraints.tableSource ? { tableSource: constraints.tableSource } : {}),
          },
        }
        : {}),
    });
  }
  // APPROVING 的出口：判定为需人工确认（或账本已停在 APPROVING）时，没 approve=true 一律不合。
  const alreadyApproving = String(issue.status ?? '').toUpperCase() === 'APPROVING';
  const needsApproval = decision.action === 'approve' || alreadyApproving;
  const risks = decision.risks.length
    ? decision.risks
    : (Array.isArray(issue.approving?.risks) ? issue.approving.risks : []);
  let approver = null;
  if (needsApproval && approve !== true) {
    await recordGate('APPROVAL_REQUIRED', { reason: String(decision.reason ?? '').slice(0, 200) });
    await upsertIssue(dir, {
      id,
      status: 'APPROVING',
      approving: { at: new Date().toISOString(), reason: decision.reason, risks },
    });
    await syncGateStatusLabel('APPROVING');
    return withGateWriteNote({
      ok: false, code: 'APPROVAL_REQUIRED', risks,
      reason: [
        `issue #${id} ${alreadyApproving ? '停在 APPROVING' : '被判定为需人工确认'}：${decision.reason}`,
        ...risks.map((r) => `- ${[r.id, r.level, r.path, r.evidence].filter(Boolean).join(' ')}`),
        `需要人确认后：code_merge id=${id} approve=true 重试（账本记 approved:{by,at}）。`,
      ].join('\n'),
    });
  }
  if (needsApproval) {
    // 放行权不能交给调用方自称的布尔：实现者同样能传 approve=true 给自己开闸。
    // 身份与 review/audit 同一套（会话标记 + 宿主会话头），判不出就拒。
    approver = approvalIdentityOf(agent);
    if (!approver.ok) return withGateWriteNote({ ok: false, code: approver.code, reason: approver.reason });
  }
  // #189：同一棵工作树上不能有第二个合并 —— 第一个已经把合并树摆进工作区（MERGE_HEAD 在），
  // 这时下面的漂移闸会把它当成「用户手改」拒掉（USER_DRIFT 的文案完全指错方向），或者更糟：
  // 第二个 merge 叠在别人还没提交的合并树上。闸序在这一刻发现了就直说，别让它伪装成漂移。
  // #210：留在这一组闸的最前面（真在飞的合并优先），判据没动。
  const inFlight = await runCommand(
    `git -C "${dir}" rev-parse -q --verify MERGE_HEAD`,
    { cwd: dir, timeoutMs: 30000 },
  ).catch(() => null);
  // #189：只认**真读到 sha**。空 stdout、非 sha 一律当「没有」—— 判据子进程的 argv 形态会回别的
  // JSON，测试替身也常回 code 0 + 空串，把它们当成「合并进行中」就是把正常路径全拒掉。
  const inFlightSha = String(inFlight?.stdout ?? '').trim();
  if (inFlight?.code === 0 && /^[0-9a-f]{7,40}$/i.test(inFlightSha)) {
    const other = inFlightSha.slice(0, 40);
    traceAt('merge', 'worktree', 'MERGE_IN_PROGRESS', other.slice(0, 12));
    await recordGate('MERGE_IN_PROGRESS', { mergeHead: other });
    return withGateWriteNote({
      ok: false, code: 'MERGE_IN_PROGRESS',
      reason: `主工作树里已经有一个没结束的合并（MERGE_HEAD=${other.slice(0, 12)}），可能是另一次合并正在跑它（测试闸默认最长 ${formatTimeout(MERGE_TEST_TIMEOUT_DEFAULT_MS)}，可用 CONCERTO_MERGE_TEST_TIMEOUT_MS 调整）。等它结束再重试：code_merge id=${id}；若是人为中断，先 git -C "${dir}" merge --abort。`,
    });
  }
  // #138：副本工作区必须干净。合并只取 issue 分支上**已提交**的 commit —— 以前这一格是
  // `git add -A && commit`，替副本所有者把工作区快照落成正式提交，所有者正写到一半时就被
  // 扫走（#137 的回归用例就这样丢了：键归一合进去了、用例留在工作区）。
  // 现在一律拒：不 add、不 commit、不 reset，把现场原样留给所有者。判定与 commitWorktreePending
  // 共用 pendingPaths（单一实现），且在 withMergeLock 内跑（tools-merge/自动合并都在锁里调本函数）。
  // #142：位置提到测试闸**之前**。合并只取 issue 分支上已提交的 commit，所以脏副本的测试
  // 结果证明不了将要合并的东西（未提交的 scripts.test 改写会让闸去判一份永远合不进去的版本）；
  // 而副本是个新 worktree、没有 node_modules，`npm test` 多半直接跑不动 —— 先跑测试只会把
  // 「先在副本里提交」这条正确下一步遮蔽成 TEST_UNVERIFIED/TEST_FAILED。脏了就直接打回。
  const pendingScan = await pendingPaths(issue.worktree, runCommand);
  if (!pendingScan.ok) {
    await recordGate('COMMIT_FAILED');
    return withGateWriteNote({ ok: false, code: 'COMMIT_FAILED', reason: `读不出副本工作区状态，拒绝合并：${pendingScan.reason}` });
  }
  if (pendingScan.paths.length) {
    await recordGate('DIRTY_COPY');
    return withGateWriteNote({
      ok: false, code: 'DIRTY_COPY',
      files: pendingScan.paths.slice(0, 20),
      reason: [
        `issue #${id} 的副本工作区有 ${pendingScan.paths.length} 处未提交改动，拒绝合并（不替副本所有者提交快照）：`,
        ...pendingScan.paths.slice(0, 10).map((p) => `> ${p}`),
        ...(pendingScan.paths.length > 10 ? [`> …其余 ${pendingScan.paths.length - 10} 处`] : []),
        `先在副本里提交，再合并：cd "${issue.worktree}" && git add … && git commit -m "…"；然后 code_merge id=${id} 重试。`,
        '若还想再审一遍：code_op dispatch id=' + id + ` role=reviewer（派审校前会把这些改动落成 commit）。`,
      ].join('\n'),
    });
  }
  // #145：闸序漫长，进门口的快照到这里可能已过期 —— 先现读台账，已合并就收手（不跑闸、不写 gate）。
  const goneAlready = await rereadMerged();
  if (goneAlready) return goneAlready;
  // #210（#189 遗留）：分支已是主干祖先时 `git merge --no-ff --no-commit` **exit 0、不留 MERGE_HEAD、
  // 工作区干净**，随后 `git commit` 无东西可提交而 exit 1 —— 旧实现落成 COMMIT_FAILED「合并树已就绪
  // 但提交失败」，读这条的人去查提交出了什么问题，实际是「没有东西可合」。合并前先问 git 一次。
  // 三态：0=已是祖先、1=不是（正常路径，不能当失败抛）、其它=判不了（分支不存在 / 不是仓库 / 跑不起来）。
  // 用 `merge-base --is-ancestor` 这**一条**权威命令，不比 sha 相等、不看 `branch --merged`：
  // 「看起来等价」的判定在合进了别的路径后会给出反向答案。#208 审校实证。
  // 对象是**将要合并的那个分支 tip**（branch），不是台账里的 base。
  // #210 回归：这条预判排在「跑什么 / 覆盖多少」这类贵闸**之前** —— 已合过的单不该先吃
  // TEST_UNVERIFIED（副本没有 package.json / 半拆）或 REVIEW_PARTIAL（审校只跑部分覆盖），
  // 那两条会继续替它背「这单可能已合并」的锅。顺序：MERGE_IN_PROGRESS → DIRTY_COPY → 祖先预判 →
  // 测试计划 → 覆盖率闸 → USER_DRIFT → 合并。
  const ancestry = await runCommand(
    `git -C "${dir}" merge-base --is-ancestor "${branch}" HEAD`,
    { cwd: dir, timeoutMs: 30000 },
  ).catch(() => null);
  if (ancestry?.code === 0) {
    // 二次确认：单看 exit 0 不够 —— 「不是祖先」也可能被判成祖先。危险来源是测试替身：曾经
    // review-coverage / gate-evidence 的假件把**所有** git 命令都回「成功」（#211 之前）。那些替身已
    // 改成按命令作答，形状本身由判据 `test-double-always-success` 机器守着（#214）；这道二次确认留作
    // 纵深防御（判据有已知上限：别的替身键、参数在另一行构造都看不到）。判定要看**有内容的答案**：
    // `rev-list --count HEAD..<branch>` 与 `--is-ancestor` 数学等价（分支 tip ⊆ HEAD ⟺ 差集 0 个提交），
    // 真回 `0` 才算「已在主干里」。真 git 里两者不可能打架；打架/读不出计数就按老路径往下走，不在这里拒。
    const countCmd = await runCommand(
      ['git', '-C', dir, 'rev-list', '--count', 'HEAD..' + branch],
      { cwd: dir, timeoutMs: 30000 },
    ).catch(() => null);
    const ahead = String(countCmd?.stdout ?? '').trim();
    if (countCmd?.code === 0 && ahead === '0') {
      // 读 sha 用 argv 形态：这条命令没有模板插值，也不会被 shell 改写。
      const headCmd = await runCommand(['git', '-C', dir, 'rev-parse', 'HEAD'], { cwd: dir, timeoutMs: 30000 }).catch(() => null);
      const headRaw = String(headCmd?.stdout ?? '').trim();
      const headSha = headCmd?.code === 0 && /^[0-9a-f]{7,40}$/i.test(headRaw) ? headRaw.slice(0, 40) : '';
      const scene = `${branch} 的内容已在主干的 ${headSha ? headSha.slice(0, 12) : 'HEAD'} 里（git merge-base --is-ancestor 判定为祖先；git rev-list --count HEAD..${branch} = ${ahead}，${branch} 没有非主干提交），不需要合并`;
      traceAt('merge', 'ancestry', 'ALREADY_MERGED', scene);
      // 这一步之前**没碰过工作区**（没 merge、没测试、没 commit），所以也不许 reset --hard 收场：
      // abortMergedTree 只在真摆过合并树之后才该出现（#208 给它加的「有证据才 reset」同一条纪律）。
      // 内容已在主干里 = 合并事实上已完成：调用方（code_merge）据此走 landMerge 把台账收成 DONE。
      // 这里只落证据（code + ranOn + sha），不写台账状态 —— 收尾是调用方的职责，别造第二个写盘点。
      await recordGate('ALREADY_MERGED', { ranOn: 'ancestry', ...(headSha ? { sha: headSha } : {}), scene });
      return withGateWriteNote({
        ok: false, code: 'ALREADY_MERGED',
        ancestry: { sha: headSha, branch },
        ...(headSha ? { head: headSha } : {}),
        reason: `${scene}。没有改动会落地，也没执行测试命令、没跑 commit（这条预判排在测试计划之前，连 package.json 都没读）；主工作树原样未动（不是「提交失败」）。`,
      });
    }
  }
  // 只有「git 明确说不是祖先（1）」和「已确认是祖先（0，见上）」才往下走；
  // 其余（分支不存在 / 不是仓库 / 跑不动）是判不了，不是「不是祖先」。
  if (ancestry?.code !== 0 && ancestry?.code !== 1) {
    const why = String(ancestry?.stderr ?? ancestry?.stdout ?? '').trim().slice(0, 300);
    const codeText = ancestry?.code === null || ancestry?.code === undefined
      ? 'null（命令没跑起来或被超时杀掉）' : String(ancestry.code);
    const scene = `现场复核：git merge-base --is-ancestor ${branch} HEAD 退出码 ${codeText}${why ? `，输出：${why}` : ''}`;
    traceAt('merge', 'ancestry', 'MERGE_BASE_UNKNOWN', why || `exit ${codeText}`);
    // 判不了 ≠ 不是祖先：这里继续往下合并就是在赌——赌错就是把「已合过」报成冲突/提交失败。
    await recordGate('MERGE_BASE_UNKNOWN', { ranOn: 'ancestry', exitCode: ancestry?.code ?? null, scene });
    return withGateWriteNote({
      ok: false, code: 'MERGE_BASE_UNKNOWN',
      reason: [
        `判不出 ${branch} 是不是主干祖先（git merge-base --is-ancestor 给不出 0 或 1），拒绝合并：判不了不等于不是祖先。`,
        scene,
        `先看一眼分支还在不在：git -C "${dir}" branch --list "${branch}"。分支已没就别再合 —— 查台账 mergeCommit，或开回归单（code_op regress from=${id}）。`,
      ].join('\n'),
    });
  }
  // 测试闸：判据闸之后、漂移闸之前。测试红着也能合进去等于没闸 —— 只有人记得手跑才发现。
  // #189：闸改跑**合并树**。以前跑的是副本，而副本基于旧主干、主干又含别人新加的用例 ——
  // 两侧各自绿（#174×#178 实证），合成之后才红，副本绿证明不了合并结果绿。跑动挪到
  // `git merge --no-commit` 之后、`git commit` 之前（见下），这里只做「跑什么」的预判。
  let testNote = '';
  // #176：测试闸真跑过的证据（null = 没跑：skipTest / 没有 test 脚本 / 判不了）。
  // total/pass 记的是**闸跑了几段**（pretest/test/posttest），不是用例数 —— 闸自己拿不到用例数，
  // 编一个出来就又是「报告说什么就是什么」。
  let testsRan = null;
  // #189：闸的留痕（写进 gate.test）。ranOn 说清测的是哪棵树，mergeHead 让回执能指认被合进来的事。
  // 宁可写「没跑」（ranOn:null + why），也不许留空对象 —— 空对象正是本单要堵的那种无声。
  let testGate = null;
  let testPlan = null;
  if (skipTest === true) {
    if (skipExplicit.test) {
      const testSkipExpires = skipExpiresAt();
      await upsertIssue(dir, {
        id,
        testSkip: { at: new Date().toISOString(), expiresAt: testSkipExpires, binding: skipBinding.test, reason: 'requested' },
      });
      try { recordSkipEvent(dir, { kind: 'skip_grant', issue: id, gate: 'test', expiresAt: testSkipExpires, reason: 'skipTest' }); } catch { /* 事件写失败不挡闸 */ }
    }
    testGate = { ranOn: null, why: 'skipTest=true', total: 0, pass: 0 };
    testNote = '⚠ 本次跳过测试闸（skipTest=true），已记入 testSkip —— 测试闸（npm test；副本改写 scripts.test 时由闸接管：目标三段原文 + npm 系拒）这次没跑；本次合并没有「合并树能跑」的证据。';
  } else if (prMode === true && ciWorkflowsOf(dir).length > 0) {
    // #369：prMode 本来就意味着「靠 PR 落地」，而 CI 早就是权威（main 上 `test` 是必需检查且 strict）。
    // 本仓全量套件在单机上 40 分钟都跑不完（3 分片 × 49–53 文件，2401s 全 TIMEOUT），以前每单都靠主管
    // 手工 skipTest 才能合并 —— 回执写「跳过测试」，事实是 CI 在跑。跳过是诚实的动作、不诚实的标签。
    // 有工作流就等于把闸交给了 CI：本地不跑全量，由 PR 的检查与分支保护把关。
    // 只认「主仓有 workflow 文件」这一个事实：不假定哪条检查必需，回执照实写「假定 CI 会跑」，
    // 不写「已通过」。没有工作流的仓库照旧跑本地测试（别把没有 CI 的仓库悄悄放行）。
    const workflows = ciWorkflowsOf(dir);
    traceAt('test', 'pr-ci', 'TEST_DELEGATED_TO_CI', `prMode=true；工作流 ${workflows.slice(0, 3).join('、')}`);
    // 不写 `gate.code`：那是归因入口（signalFromIssue 只读它），而让位不是判负 —— 后面任一道闸
    // （如 PR_ABORT_FAILED）把这次合并拒掉时，台账不能停在一个「没人该背」的码上。与 PR 撤场
    // 失败那条路径同口径：只落 trace 证据，码只出现在回执与 gate.test 里。
    await recordGate(null, { workflows: workflows.slice(0, 10) });
    testGate = {
      ranOn: null, code: 'TEST_DELEGATED_TO_CI', why: 'delegated-to-ci',
      workflows: workflows.slice(0, 10), total: 0, pass: 0,
    };
    testNote = `⏭ 测试闸：prMode + CI 工作流（${workflows.slice(0, 3).join('、')}${workflows.length > 3 ? ' …' : ''}）`
      + '→ 本地不跑全量；由 PR 的 `test` 检查与分支保护把关（必需检查：test / strict）'
      + ' —— TEST_DELEGATED_TO_CI：把闸交给 CI，不是取消闸（假定 CI 会跑，本地没有「合并树能跑」的证据）。';
  } else {
    // 脚本定义从合并目标读（同判据闸纪律）：待合并的代码不能自己决定这道闸跑哪条命令。
    // 目标没有、副本新增了才用副本的 —— 否则新加测试的仓库永远跳闸。
    // 读盘而不是读 git 对象：走到这里之前 DIRTY_COPY 已经保证了「工作区 == 已提交内容」，
    // 所以合并目标的 package.json 就是它的磁盘文件；多一层 `git show` 只是多一个失败面。
    const scriptsOf = (file) => {
      try {
        const s = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))?.scripts;
        return s && typeof s === 'object' ? s : {};
      } catch { return {}; }
    };
    const text = (v) => String(v ?? '').trim();
    // 闸跑哪些段、每段跑什么，全部由 source（合并目标）决定；副本只是「待测代码」不是「命令来源」。
    const stagesOf = (scripts) => ['pretest', 'test', 'posttest']
      .filter((name) => text(scripts[name]))
      .map((name) => ({ name, script: text(scripts[name]) }));
    const wtStages = stagesOf(scriptsOf(join(issue.worktree, 'package.json')));
    const targetStages = stagesOf(scriptsOf(join(dir, 'package.json')));
    const source = targetStages.length > 0 ? targetStages : wtStages;
    // #361：本仓有 node --test 形态的测试文件 → 走**影响面选测**（本地只跑被本单碰到的测试，
    // 全量交 CI）。没有可选测试文件的仓库退回原来的 scripts.test 口径 —— 那不是本单要改的语义。
    const testCandidates = [...new Set([...listTestFiles(dir), ...listTestFiles(issue.worktree)])];
    if (testCandidates.length > 0) {
      // 跑什么在合并之后才知道（要先有 diff），这里只声明「这单走选测」。
      testPlan = { mode: 'impact', stages: [{ name: 'test', script: 'node --test（影响面选测）' }], rewritten: false, from: 'merge-target' };
    } else if (source.length === 0) {
      testGate = { ranOn: null, why: 'no-test-script', total: 0, pass: 0 };
      testNote = '测试闸：合并目标与副本都没有 test 脚本，跳过（TEST_SKIPPED，不拒）。';
    } else if (!existsSync(join(issue.worktree, 'package.json'))) {
      // #145：副本里连 package.json 都没有 = 这棵副本跑不起来（清理拆到一半 / 空壳的确定信号，
      // isShellWorkspace 只认「整棵树无文件」，半删不算）。此时跑闸只会得到 MODULE_NOT_FOUND，
      // 把它报成 TEST_FAILED 就是假失败 —— 判不了就是判不了，且不要写 gate 码。
      return withGateWriteNote({
        ok: false, code: 'TEST_UNVERIFIED',
        reason: `issue #${id} 的副本里没有 package.json（${issue.worktree}），这棵副本已经被拆过、跑不起来，测试闸判不了。`
          + '别修副本：该单可能已由另一条路径合并，查 `git log --grep "merge issue-' + id + '"`；'
          + '确认已合就别再合（台账会回 ALREADY_MERGED）。',
      });
    } else {
      // 再派发：把命令交回 npm/pnpm/yarn/bun，它们又按被派发到的 package.json 解析脚本
      // —— 闸钉不住命令来源。这条必须在选路径**之前**判：未改写路径虽然只跑 `npm test`，但 `npm test`
      // 会顺着 test 里的 `npm run test:unit` 去解析 test:unit，改个子脚本就能假绿。
      const dispatched = source.find((s) => delegatesToNpm(s.script));
      if (dispatched) {
        // #161：判不了（闸钉不住命令来源）也留证据 —— 为什么判不了进台账。
        await recordGate('TEST_UNVERIFIED', { why: `npm 系再派发型测试脚本（${dispatched.name}: ${dispatched.script}）`.slice(0, 1500) });
        return withGateWriteNote({
          ok: false, code: 'TEST_UNVERIFIED',
          reason: `issue #${id} 的测试脚本是 npm 系再派发型（${dispatched.name}: ${dispatched.script}），闸钉不住命令来源（npm 会按被派发到的 package.json 解析脚本），拒绝合并。请摊平脚本（把那段命令内联进来）或 skipTest=true 留痕重试。`,
        });
      }
      // 副本三段与合并目标逐字一致 → 执行交给 npm，跑的就是同一批原文，同时保留它注入的
      // npm_package_* / INIT_CWD 等生命周期环境。不一致（改 test、加 pretest）由闸接管。
      // 副本把脚本**删光**（wtStages 空）不算改写：仍走 npm test，由 npm 自己报 Missing script 判红。
      const rewritten = targetStages.length > 0 && wtStages.length > 0
        && JSON.stringify(targetStages) !== JSON.stringify(wtStages);
      const stages = rewritten ? source : [{ name: 'test', script: 'npm test' }];
      // 跑在合并树上（cwd = 主工作树），命令由上面定死 —— 这里不落地，落地在 merge 之后。
      testPlan = { stages, rewritten, from: targetStages.length > 0 ? 'merge-target' : 'copy' };
    }
  }
  gateNotes.push(testNote);

  // #173 覆盖率闸（#210 起排在测试计划之后 —— 已合过的单要先得到 ALREADY_MERGED，不能被它抢先拒；
  // 人的否决权（审计 FAIL）仍在它前面，策略函数 decideRelease 的判定顺序没变）：
  // PASS 建立在「验证命令没真跑成」之上不算 PASS。审校报告必须有一行
  // `TEST-COVERAGE: executed=<n>/<m>`；total=0 或 executed=0（一条验证都没跑成）一律拒 —— 与沙箱无关。
  // #176（A′）：0<n<m 不再一律拒。沙箱能不能起子进程是**插件钉出来的事实**（issue.reviewSandbox →
  // review.sandbox，派单那一步落账），不是审校者写在报告里的一句话（那句话照抄即可伪造）。
  // 插件钉了受限沙箱（spawnBlocked）→ 剩下的覆盖交给测试闸：它在主 Agent 的可写会话里跑，
  // 通过了才算满足（记 reviewPartial）。没钉 / 没证明 → 照旧拒。
  // 没有 TEST-COVERAGE 行的旧台账按 legacy 放行并提示（与 review.sha 的 legacy 处理同一先例）；
  // #187：legacy 只覆盖「写报告时还没有这条要求」的那批（review.at < TEST_COVERAGE_SINCE），
  // 之后再交没有这行的 PASS 判 REVIEW_NO_COVERAGE 拒 —— 否则删掉一行就从「部分覆盖被拒」滑进放行。
  // skipReview=true 是 Windows 审校沙箱下唯一实际可用的逃生口：PASS+skipReview
  // 一律写 reviewSkip 留痕（partial-coverage / pass），别让「跳过部分覆盖的 PASS」无声。
  if (review?.verdict === 'PASS') {
    const cov = parseTestCoverage(review.report);
    const isPartial = !!cov && (cov.executed < cov.total || cov.total === 0);
    // 沙箱事实只认插件落的那一份；`review.sandbox` 由 recordReview 从 issue.reviewSandbox 搬来。
    const spawnBlocked = review?.sandbox?.spawnBlocked === true;
    if (skipReview === true) {
      if (skipExplicit.review) {
        // #187：跳过就把「跳过的是什么」一起记下来。只写 reason 的话，事后读台账的人分不清
        // 覆盖率是 0/0 还是 8/9，也不知道 spawnBlocked 那条结论是哪来的。
        // sandboxFact.source='tier-lookup' = 这条结论是**查档位表**得来的（该档必然拦 named pipes → 子进程 EPERM），
        // 不是哪一次运行时观测到的；没有事实时如实写 null，不编一个「观测」出来。
        // #225：形状与「审校 FAIL/缺席」那条跳过分支同一份（reviewSkipTrace），别在一处加字段。
        const passTrace = reviewSkipTrace(review, skipBinding.review);
        await upsertIssue(dir, {
          id,
          reviewSkip: {
            ...passTrace,
            reason: isPartial ? 'partial-coverage' : 'pass',
            overrode: 'PASS',
          },
        });
        try { recordSkipEvent(dir, { kind: 'skip_grant', issue: id, gate: 'review', expiresAt: passTrace.expiresAt, reason: `skipReview: ${isPartial ? 'partial-coverage' : 'pass'}` }); } catch { /* 事件写失败不挡闸 */ }
        skipNote = `⚠ 本次跳过审校闸（${isPartial ? '部分覆盖的 PASS' : 'PASS'}），${reviewSkipNote(passTrace)}`;
      }
      if (isPartial) {
        coverageNote = `⚠ 本次跳过的是**部分覆盖**的审校 PASS（TEST-COVERAGE: executed=${cov.executed}/${cov.total}），已记入 reviewSkip。`;
      }
    } else if (isPartial) {
      const head = `issue #${id} 的审校 PASS 是**部分覆盖**（TEST-COVERAGE: executed=${cov.executed}/${cov.total}，${cov.total - cov.executed} 条验证未执行），不得当 PASS 放行。`;
      if (cov.total === 0 || cov.executed === 0) {
        // #189：拒因落账（REVIEW_PARTIAL 已登记进归因闭集）。
        traceAt('review', 'ledger', 'partial(none-executed)', `executed=${cov.executed}/${cov.total}`);
        await recordGate('REVIEW_PARTIAL', { why: `TEST-COVERAGE executed=${cov.executed}/${cov.total}` });
        return withGateWriteNote({
          ok: false, code: 'REVIEW_PARTIAL',
          reason: [
            `issue #${id} 的审校 PASS 一条验证都没执行（TEST-COVERAGE: executed=${cov.executed}/${cov.total}），不得当 PASS 放行 —— 与沙箱无关，没跑就是没跑。`,
            '让审校在草稿副本里真跑几条（读文件、git diff 都算已执行），或：',
            `- 重新审：code_op dispatch id=${id} role=reviewer；`,
            '- 确认接受：code_merge 传 skipReview=true（账本记 reviewSkip 留痕）。',
          ].join('\n'),
        });
      }
      if (!spawnBlocked) {
        traceAt('review', 'ledger', 'partial(unpinned-sandbox)', `executed=${cov.executed}/${cov.total}`);
        await recordGate('REVIEW_PARTIAL', { why: 'review.sandbox.spawnBlocked 不是 true' });
        return withGateWriteNote({
          ok: false, code: 'REVIEW_PARTIAL',
          reason: [
            head,
            '台账里没有「审校沙箱跑不动子进程」这条事实（review.sandbox.spawnBlocked 不是 true）—— 部分覆盖不因报告自述而放行。',
            `- 让插件重派审校（它会钉沙箱并落账事实）：code_op dispatch id=${id} role=reviewer；`,
            '- 或去掉部分覆盖：把没跑成的验证跑完再交 PASS；',
            '- 确认接受部分覆盖：code_merge 传 skipReview=true（账本记 reviewSkip 留痕）。',
          ].join('\n'),
        });
      }
      // 沙箱钉住了、也真跑了一部分 → 不在这里拒，交给测试闸补验（下面 partialCoverage 那块裁决）。
      partialCoverage = cov;
      coverageNote = `⚠ 审校只在受限沙箱（${review.sandbox.mode}）里跑了一部分验证（TEST-COVERAGE: executed=${cov.executed}/${cov.total}）—— 该档位起不了带管道的子进程；剩余覆盖交由测试闸裁决，通过才算满足。`;
    } else if (!cov) {
      // #187：缺行只在**写报告时还没有这条要求**的旧台账上算 legacy。
      // 「有行」是 #173 之后才变成硬要求的（生效时刻见 TEST_COVERAGE_SINCE）；之后再交一份没有这行的 PASS，
      // 不是历史包袱，是审校漏了声明 —— 以前这一支无条件放行，等于给「漏写这行」发了一条永久的后门：
      // 删掉一行就从「部分覆盖被拒」滑进「legacy 放行」。
      const at = String(review.at ?? '').trim();
      const atMs = Date.parse(at);
      // 只有**写了报告正文**才算漏写声明。没有正文的 PASS（手工记结论、只用 recordReview 盖个章）
      // 从来没有可核对的覆盖率声明，拿它跟「正文在手却漏了这行」同等处置，只会逼人补一行假的覆盖率。
      const hasBody = typeof review.report === 'string' && review.report.trim().length > 0;
      // #330 复审：缺 at 的老记录不再被 normalizeReview 补成「当前时刻」；无法证明早于生效分界的
      // 带正文结论按漏写处理（fail-closed），保持原先「at 视为晚于分界」的严格度。
      if (hasBody && (!at || (Number.isFinite(atMs) && atMs >= Date.parse(TEST_COVERAGE_SINCE)))) {
        traceAt('review', 'ledger', 'missing-coverage', `review.at=${at}`);
        await recordGate('REVIEW_NO_COVERAGE', { why: `review.at=${at} 之后没有 TEST-COVERAGE 行` });
        return withGateWriteNote({
          ok: false, code: 'REVIEW_NO_COVERAGE',
          reason: [
            `issue #${id} 的审校报告没有 \`TEST-COVERAGE: executed=<n>/<m>\` 行，而这条结论盖于 ${at}（晚于该行成为硬要求的 ${TEST_COVERAGE_SINCE}）—— 这不是历史台账，是漏写声明。`,
            '没这行就判不出「验证命令全跑过」还是「只跑了几条」，等于把部分覆盖放进放行路径。',
            // #397：结算侧已经给过一次机会（回冲同一审校会话要那行），这里点出来，免得人以为没试过。
            // 读**原始台账**：`review` 是上面 normalizeReview 的白名单结果（不含 bounce），
            // 读归一化对象这句永远不渲染 —— 结算侧写进去的痕迹等于白记（#397 复审死代码）。
            ...(issue.review?.bounce?.unresolved
              ? ['- 结算侧已尝试回冲一次（向同一审校会话要过这一行），报告里仍未补上。']
              : []),
            `- 重新审（报告末尾补上这行）：code_op dispatch id=${id} role=reviewer；`,
            '- 确认接受：code_merge 传 skipReview=true（账本记 reviewSkip 留痕）。',
          ].join('\n'),
        });
      }
      coverageNote = `⚠ 这份审校报告没有 \`TEST-COVERAGE: executed=<n>/<m>\` 行${at ? `（结论盖于 ${at}，早于该行成为硬要求的 ${TEST_COVERAGE_SINCE}）` : ''}，按 legacy 放行 —— 之后重审会自动带上。`;
    }
  }
  if (coverageNote) gateNotes.push(coverageNote);

  // #476（E2）：审校自述「无计数型断言」与机器扫描不一致 —— 只在合并回执留痕，不拒合并（WARN 级）。
  if (review?.verdict === 'PASS' && issue.worktree) {
    const probeAudit = parseProbeAudit(review.report);
    if (probeAudit?.kind === 'none') {
      try {
        const scan = await probeScanRepo(issue.worktree);
        if (scan.total > 0) {
          const first = scan.items[0];
          gateNotes.push(`⚠ 审校自述与机器扫描不一致：PROBE-AUDIT 写「无」，但 probeScan 在副本里扫到 ${scan.total} 条计数型断言可疑（如 ${first.file}:${first.line} ${first.ident}）—— 只是提醒，不拒合并。`);
        }
      } catch { /* 扫描失败不影响合并：WARN 级提示 */ }
    }
  }

  // 漂移：主工作树有未提交改动就拒（除非调用方显式允许）。
  const dirty = await runCommand('git status --porcelain', { cwd: dir, timeoutMs: 30000 });
  const dirtyLines = String(dirty?.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean).filter(notManagedLine);
  if (dirtyLines.length > 0 && allowDrift !== true) {
    await recordGate('USER_DRIFT');
    return withGateWriteNote({
      ok: false, code: 'USER_DRIFT',
      reason: `主工作树有未提交改动（${dirtyLines.slice(0, 5).join('、')}），拒绝合并覆盖。先提交/暂存，或显式允许覆盖。`,
      conflicts: dirtyLines,
    });
  }
  if (dirtyLines.length > 0 && allowDrift === true) {
    // 显式允许覆盖：先把主工作树的改动 stash 备份，让 merge 能快进/合并。
    // stash 失败就拒合并 —— 手改落不进 stash 却被 merge 覆盖就是数据丢失。
    const stash = await runCommand(`git -C "${dir}" stash push -u -m "concerto backup before issue-${id}"`, { cwd: dir, timeoutMs: 60000 }); // gate: safe dir 是仓库根且双引号包裹，id 过 normalizeIssueId、只进 stash message
    if (stash?.code !== 0) {
      await recordGate('STASH_FAILED');
      return withGateWriteNote({ ok: false, code: 'STASH_FAILED', reason: `allowDrift 备份失败，拒绝合并。git stash push 报：${String(stash?.stderr ?? '').slice(0, 200)}` });
    }
    stashNote = `主工作树原改动已收进 git stash（git stash pop 可找回）；如不需要可用 git stash drop 清掉。`;
  }
  // #145：测试闸默认最长能跑 15 分钟（可配），期间另一条路径完全可能已经把这一单合进主干并转 DONE。
  // 落地前现读一次台账：已合并就收手 —— 再 merge 一次会写出第二个 merge commit、把善后序列跑第二遍。
  const landedMeanwhile = await rereadMerged();
  if (landedMeanwhile) return landedMeanwhile;
  // rebased=true：副本里已解好冲突并提交到分支，重试合并时让副本的解法优先（-X theirs），
  // 避免同一处冲突再开一次 —— 主工作树对同一文件的改动已被副本解法取代。
  // #189：合并拆成两步 —— 先 --no-commit 把合并树摆进工作区，测试闸在这棵树上跑，绿了才 commit。
  // 红就 abort：不留提交、不留半合并态，主干历史里不会出现「合了但没在合并结果上测过」的提交。
  const mergeCmd = `git -C "${dir}" -c user.name=concerto -c user.email=concerto@local merge --no-ff --no-commit${rebased ? ' -X theirs' : ''} -m "merge issue-${id}" "${branch}"`;
  const merged = await runCommand(mergeCmd, { cwd: dir, timeoutMs: 120000 });
  if (merged?.code !== 0) {
    // 冲突一律先 abort，把主工作树带回干净状态（副本留作现场，不删）。
    try { await runCommand(`git -C "${dir}" merge --abort`, { cwd: dir, timeoutMs: 30000 }); } catch { /* 没冲突态时 abort 会失败，忽略 */ }
    const conflicts = String(merged?.stdout ?? '').split('\n').filter((l) => /^CONFLICT|^Auto-merging/.test(l));
    traceAt('merge', 'merge-tree', 'MERGE_CONFLICT', rebased ? 'rebased 重试仍有冲突' : '冲突');
    await recordGate('MERGE_CONFLICT', { ranOn: 'merge-tree', conflicts: conflicts.slice(0, 10) });
    return withGateWriteNote({
      ok: false, code: 'MERGE_CONFLICT',
      reason: rebased
        ? `rebased 重试后仍有冲突，未落地（已 git merge --abort）。${String(merged?.stderr ?? '').slice(0, 200)}`
        : `合并冲突，未落地（主工作树已 git merge --abort 回干净状态）。去副本 ${issue.worktree} 里解冲突并提交到 ${branch}，再 code_merge rebased=true 重试。${String(merged?.stderr ?? '').slice(0, 200)}`,
      conflicts,
    });
  }
  // 被合进来的那个 commit（副本分支的 tip）：它才是「合并树测的是谁」的证据。
  const mergeHeadCmd = await runCommand(
    `git -C "${dir}" rev-parse MERGE_HEAD`,
    { cwd: dir, timeoutMs: 30000 },
  ).catch(() => null);
  const mergeHeadRaw = String(mergeHeadCmd?.stdout ?? '').trim();
  const mergeHead = mergeHeadCmd?.code === 0 && /^[0-9a-f]{7,40}$/i.test(mergeHeadRaw) ? mergeHeadRaw.slice(0, 40) : '';
  traceAt('merge', 'merge-tree', 'staged', mergeHead ? mergeHead.slice(0, 12) : branch);
  // #208：合并刚 staged（工作区 == index == 合并结果），`diff --name-only HEAD` 就是「本次合并触及的
  // 路径集合」—— 后面兜底硬回退只许撤这些路径。取不到就留 null：没有证据就没有硬回退。
  const touchedRes = await runCommand(
    ['git', '--no-optional-locks', '-C', dir, 'diff', '--name-only', 'HEAD'],
    { cwd: dir, timeoutMs: 30000 },
  ).catch(() => null);
  mergeTouched = touchedRes?.code === 0
    ? new Set(String(touchedRes.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean))
    : null;
  // #189：测试闸跑在**合并树**上（cwd = 主工作树，工作区此刻就是合并结果）。
  if (testPlan) {
    // #208：这棵树上跑的是**开发者自己的主工作树**（#189 搬的），三件防护：
    // ① HOME/USERPROFILE 指向一次性目录 —— #147 记过「npm test 会写生产 ~/.dsh/coordinate/marks.json」，
    //    cwd 从副本搬来后那些落点就变成了开发者的真实状态（做法同 test/atomic-write-points.test.mjs ⑲）。
    // ② 测试前后各取一次 `status --porcelain`：差集（testTouched）**只用来在回执里标注**
    //    「这处脏是测试跑动期间出现的」。它不能当硬回退的许可：测试写脏与开发者手改在时间上不可区分，
    //    凭它撤改动就可能抹掉手写内容 —— 兜底的唯一许可仍是 mergeTouched（见上文 pathOf 前的注释）。
    // ③ #365：分片跑的耗时校准（scripts/run-tests-sharded.mjs）只在本地用，闸这棵树跑完就得能干净地合 ——
    //    写回本来已改到 .Concerto/cache（gitignore 掉），再显式关一层，防「开发者自己开了校准就污染合并现场」。
    const home = mkdtempSync(join(tmpdir(), 'cs-merge-home-'));
    const env = { HOME: home, USERPROFILE: home, CONCERTO_SHARD_DURATIONS: 'off' };
    // #361：选测跑的是「本单碰到的测试」，超时单独一档（默认 5 分钟）；老路径（npm test）仍是 15 分钟。
    const opts = { cwd: dir, timeoutMs: testPlan.mode === 'impact' ? gateTestTimeoutMs() : mergeTestTimeoutMs(), env };
    if (testPlan.rewritten) {
      // 直接跑脚本原文没有 npm 帮忙前置 node_modules/.bin，mocha / vitest 这类裸命令会找不到。
      // 键名沿用 process.env 里 PATH 的实际写法（Windows 上是 Path），否则会留两个键。
      // 已知上限：这条路径拿不到 npm 注入的 npm_package_* / INIT_CWD —— 依赖它们的脚本会假红，
      // 需要摊平或 skipTest；不在这里伪造 npm 环境（伪造不全反而更难查）。
      const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
      const bin = join(dir, 'node_modules', '.bin');
      opts.env = { ...env, [pathKey]: `${bin}${delimiter}${process.env[pathKey] ?? ''}` };
    }
    // 判不了就拒：取 diff 失败 / 选不出可信子集 / 一个测试都没匹配上，全部走这条出口。
    // 不许把「跑不完」或「没跑」写成通过 —— 那是本单唯一不能碰的底线。
    const unverified = async (why) => {
      const scene = sceneLine(await abortMergedTree());
      traceAt('test', 'merge-tree', 'TEST_UNVERIFIED', String(why).slice(0, 120));
      await recordGate('TEST_UNVERIFIED', {
        ranOn: 'merge-tree', mergeHead, why: String(why).slice(0, 1500), scene,
      });
      return withGateWriteNote({
        ok: false, code: 'TEST_UNVERIFIED',
        reason: `${why}，测试闸判不了，拒绝合并 issue #${id}（已 git merge --abort；现场${scene}）。人工确认后 code_merge 传 skipTest=true（账本记 testSkip 留痕）。`,
      });
    };
    const dirtyBeforeTest = new Set((await dirtyLinesNow()).map(pathOf));
    let failed = null;
    let impact = null;
    let impactDegraded = null;
    let changedCount = 0;
    try {
      if (testPlan.mode === 'impact') {
        // diff 在 `merge --no-commit` 之后取：此刻工作区就是合并结果，`diff HEAD` 正好是「本单带来的改动」。
        const diff = await changedFiles({ dir, base: 'HEAD', runCommand });
        if (!diff.ok) return unverified(`取本单 diff 失败（${diff.code}：${diff.reason}），选不出受影响测试`);
        changedCount = diff.files.length;
        const allTests = listTestFiles(dir);
        // #455：反向闭包建在**合并目标主树**上（cwd = dir，工作区就是合并结果）—— 不吃副本自证：
        // 「副本里谁 import 了我」与「合进来之后谁 import 了我」不是一回事。
        let graph = null;
        try {
          const built = buildImportGraph(dir);
          if (built.available) graph = built;
        } catch { graph = null; /* 建图失败 → 退回 #361 的模块名口径，回执标 impactDegraded */ }
        impactDegraded = graph ? null : 'no-graph';
        // 正文子串口径只喂改动文件自己的模块名（#361 原逻辑）；上游成员不许进正文匹配 ——
        // 一句注释提到模块名就命中会把选测面放大一个量级（#455 审校实测）。上游只走 import 说明符，
        // 且只认**直接** importer（传递闭包实测会把六成模块推进判不了，见 test-impact.js 头注释）。
        const references = testReferences({ dir, allTests, names: diff.files.map(moduleNameOf) });
        const imports = testImports({ dir, allTests });
        impact = impactedTests({ changed: diff.files, allTests, references, imports, graph });
        const degradedNote = impactDegraded
          ? '；注意反向闭包不可用（合并树里没有 lib/ 或建图失败），以上按模块名口径判定，可能少选'
          : '';
        if (impact.reason === 'global-surface') {
          return unverified(`改动落在全局面文件（${impact.unmatched.slice(0, 5).join('、')}）：改的是所有测试的前提或闸自身，选不出可信子集（全量 ${allTests.length} 文件）`);
        }
        if (impact.reason === 'blind-changed') {
          return unverified(`改动文件自己解析不了依赖（盲点文件：${impact.unmatched.slice(0, 5).join('、')}）：反向闭包对它不成立，选不出可信子集`);
        }
        if (impact.reason === 'no-match') {
          return unverified(`本单改了 ${impact.unmatched.length} 个文件（${impact.unmatched.slice(0, 5).join('、')}），一个测试都没映射上${degradedNote}`);
        }
        if (impact.reason === 'too-broad') {
          // 两道出路都点名：跳过（留痕、零本地覆盖）或缩小 diff —— 只写「交 CI」是假的，非 prMode 没有 CI 承接。
          return unverified(`本单会带出 ${impact.candidates} 个测试（全量 ${allTests.length} 个，超 30%）：选测没有意义，本地也没有 CI 承接，判不了 → 拒合并；可 skipTest=true 留痕（零本地覆盖），或缩小 diff 让候选落回 30% 以内`);
        }
        if (impact.reason === 'selected') {
          const run = await runCommand(impactTestCommand({ dir, files: impact.files }), opts).catch((error) => ({ error }));
          if (run?.error) throw run.error;
          if (!run || run.timedOut || run.code !== 0) {
            failed = { stage: { name: 'test', script: `node --test ${impact.files.length} 文件（影响面选测）` }, run };
          }
        }
      } else {
        failed = await runLifecycle(testPlan.stages, opts, runCommand);
      }
    } catch (error) {
      failed = { stage: { name: 'test', script: '（测试闸）' }, error };
    } finally {
      try { rmSync(home, { recursive: true, force: true }); } catch { /* 一次性目录删不掉不算闸失败 */ }
    }
    testTouched = new Set((await dirtyLinesNow()).map(pathOf).filter((p) => !dirtyBeforeTest.has(p)));
    if (failed?.error) {
      return unverified(`测试闸跑不动（${failed.error instanceof Error ? failed.error.message : String(failed.error)}）`);
    }
    if (failed) {
      const { stage, run } = failed;
      const label = stage.name === 'test' ? stage.script : `${stage.name}（${stage.script}）`;
      if (!run || run.timedOut || run.code === null) {
        // 超时 / spawn 失败（EPERM 等）：跟判据闸同一语义 —— 判不了 ≠ 通过。
        const detail = String(run?.stderr ?? '').trim().slice(0, 200);
        return unverified(!run
          ? '测试命令没有返回结果'
          : run.timedOut ? `${label} 超时（上限 ${formatTimeout(opts.timeoutMs)}）` : `测试进程没跑起来${detail ? `（${detail}）` : ''}`);
      }
      const output = tail(`${String(run.stdout ?? '')}\n${String(run.stderr ?? '')}`.trim());
      const digest = testFailureDigest(output);
      const scene = sceneLine(await abortMergedTree());
      traceAt('test', 'merge-tree', 'TEST_FAILED', `${label} exit ${run.code}`);
      // #161：测试红也要把证据落账 —— exitCode + 输出尾部（tail 保**尾**，失败行在输出末尾），
      // #189 再加失败的用例名与断言首行（TEST_FAILED 回执不能只剩一个码）。
      await recordGate('TEST_FAILED', {
        ranOn: 'merge-tree',
        mergeHead,
        exitCode: run.code,
        cases: digest.cases,
        assertion: digest.assertion,
        outputTail: tail(output, 1500),
        scene,
      });
      return withGateWriteNote({
        ok: false, code: 'TEST_FAILED',
        reason: [
          `issue #${id} 的 ${label} 在**合并树**上没过（exit ${run.code}），未落地（已 git merge --abort；现场${scene}）。`,
          `这是合并树上的失败：副本 ${issue.worktree} 与合并目标各自可能是绿的，只有把 ${mergeHead ? mergeHead.slice(0, 12) : branch} 合进来之后才红（#174×#178 形状）。`,
          ...(digest.cases.length ? ['失败的用例：', ...digest.cases.map((c) => `> ${c}`)] : []),
          ...(digest.assertion ? ['断言首行：', `> ${digest.assertion}`] : []),
          '先在副本里改（把用例与它依赖的行为对齐），再到主干上重跑那条失败用例确认合成后也绿；',
          '确认是闸的误判：code_merge 传 skipTest=true（账本记 testSkip 留痕）。',
          '输出尾部：',
          output,
        ].join('\n'),
      });
    }
    if (impact && (impact.reason === 'docs-only' || impact.reason === 'no-changes')) {
      // 没有可跑的测试：不跑、也不假装跑过（testsRan 保持 null —— 部分覆盖的审校仍拿不到替代证据）。
      testGate = { ranOn: 'merge-tree', mergeHead, mode: 'impact', reason: impact.reason, files: [], total: 0, pass: 0 };
      testNote = impact.reason === 'docs-only'
        ? `⏭ 测试闸：本单只改文档（${impact.docs.length} 个：${impact.docs.slice(0, 5).join('、')}${impact.docs.length > 5 ? ' …' : ''}），没有可跑的测试 —— TEST_SKIPPED_DOCS_ONLY；全量交 CI。`
        : '⏭ 测试闸：本单 diff 为空（没有改动），没有可跑的测试 —— TEST_SKIPPED_NO_CHANGES；全量交 CI。';
      gateNotes.push(testNote);
    } else {
      const stagesCount = testPlan.mode === 'impact' ? 1 : testPlan.stages.length;
      testsRan = {
        total: stagesCount,
        pass: stagesCount,
        ...(testPlan.mode === 'impact' ? { mode: 'impact', files: impact?.files.length ?? 0 } : {}),
      };
      testGate = {
        ranOn: 'merge-tree',
        mergeHead,
        total: stagesCount,
        pass: stagesCount,
        ...(testPlan.mode === 'impact'
          ? {
            mode: 'impact',
            reason: impact.reason,
            changed: changedCount,
            // #457：`files` 只留前 50 条（下面一字节不改），同笔写真实条数，否则 touches 永远报
            // testsTruncated:false —— 静默丢尾比不记更坏。
            filesTotal: impact.files.length,
            files: impact.files.slice(0, 50),
            ...(impact.unmatched.length ? { unmatched: impact.unmatched.slice(0, 20) } : {}),
            ...(impact.impactBlind?.length ? { impactBlind: impact.impactBlind.slice(0, 20) } : {}),
            ...(impactDegraded ? { impactDegraded } : {}),
          }
          : testPlan.rewritten ? { rewritten: true } : {}),
      };
      if (testPlan.mode === 'impact') {
        testNote = `✓ 测试闸：本地受影响测试 ${impact.files.length} 文件全绿（本单 ${changedCount} 个改动文件 → ${impact.files.length} 个测试；**全量未跑，交 CI**；被合进来 ${mergeHead ? mergeHead.slice(0, 12) : branch}）`
          + (impact.unmatched.length ? `；未映射到测试的改动 ${impact.unmatched.length} 个：${impact.unmatched.slice(0, 5).join('、')}` : '')
          + (impact.impactBlind?.length ? `；已知盲点（动态 import 解析不了 / 图里查不到）${impact.impactBlind.length} 个：${impact.impactBlind.slice(0, 5).join('、')} —— 可能少选了测试` : '')
          + (impactDegraded ? '；反向闭包不可用（合并树里没有 lib/ 或建图失败），按模块名口径选测' : '')
          + `。文件：${impact.files.slice(0, 8).join('、')}${impact.files.length > 8 ? ' …' : ''}。`;
      } else {
        testNote = testPlan.rewritten
          ? `✓ 测试闸：在**合并树**上跑（${testPlan.stages.map((s) => s.name).join(' → ')} 跑合并目标原文；被合进来 ${mergeHead ? mergeHead.slice(0, 12) : branch}），通过。`
          : `✓ 测试闸：合并树 npm test 通过（被合进来 ${mergeHead ? mergeHead.slice(0, 12) : branch}）。`;
      }
      gateNotes.push(testNote);
    }
  }
  // #176：部分覆盖要一份「替代证据」—— 那份没跑到的验证由谁承担。提供方只有两个：
  //   ① 本地合并树上真跑过并通过（testsRan）；
  //   ② prMode + CI 工作流时，由 PR 的 `test` 检查承担（#369：testGate.code = TEST_DELEGATED_TO_CI）。
  // ② 不是「看见让位码就什么都过」：它只回答「覆盖不足这件事谁来补」—— 审校 PASS 本身、判据闸、
  // 审计 FAIL、漂移/冲突闸照旧各拒各的；没有让位码（非 prMode / 仓库没有工作流）时行为不变，仍拒。
  const evidenceByCi = testGate?.code === 'TEST_DELEGATED_TO_CI';
  let partialDelegated = false;
  if (partialCoverage && !testsRan && evidenceByCi) {
    partialDelegated = true;
    traceAt('test', 'pr-ci', 'REVIEW_PARTIAL→CI', `审校覆盖 ${partialCoverage.executed}/${partialCoverage.total}，未跑部分交 CI`);
    gateNotes.push(`⚠ 审校覆盖不足（TEST-COVERAGE: executed=${partialCoverage.executed}/${partialCoverage.total}），未跑的那部分由 CI 的 \`test\` 检查承担（假定 CI 会跑；TEST_DELEGATED_TO_CI）—— 不再需要人工 skipReview。`);
  }
  if (partialCoverage && !testsRan && !evidenceByCi) {
    // 回执里要把现场说成人话：`abortMergedTree()` 返回的是状态对象，直接插进模板会印 [object Object]。
    const scene = sceneLine(await abortMergedTree());
    traceAt('test', 'merge-tree', 'REVIEW_PARTIAL', '合并树上没有测试证据');
    await recordGate('REVIEW_PARTIAL', {
      ranOn: testGate?.ranOn ?? null, mergeHead, why: '合并树上没有测试证据', scene,
    });
    return withGateWriteNote({
      ok: false, code: 'REVIEW_PARTIAL',
      reason: [
        `issue #${id} 的审校 PASS 是**部分覆盖**（TEST-COVERAGE: executed=${partialCoverage.executed}/${partialCoverage.total}），而测试闸这次没跑（skipTest=true / 没有 test 脚本 / 已交给 CI）—— 没有替代证据，不得放行（已 git merge --abort；现场${scene}）。`,
        '去掉 skipTest / 给仓库一个 test 脚本，让测试闸在合并树上补上那份验证；',
        '- 或确认接受部分覆盖：code_merge 传 skipReview=true（账本记 reviewSkip 留痕）。',
      ].join('\n'),
    });
  }
  // 闸证据落账（reviewPartial / gate / approved）：普通模式随本地合并提交落，PR 模式也得落
  // —— 证据只在本进程内存里，提前 return 就丢，台账上看不出这道闸跑过什么。
  // withMerge=true 时沿用旧语义：没拿到 mergeCommit 就不写 gate（其余两项照写）。
  const writeGateEvidence = async ({ mergeCommit = '', withMerge = false } = {}) => {
    // 部分覆盖已由合并树上的测试补验 —— 证据现在真的存在了才落账（以前写在漂移/冲突闸之前，
    // 后面的闸拒掉时台账已经记着「已满足」）。
    // #369：替代证据也可能来自 CI（partialDelegated）—— 台账照写，但如实标 satisfiedBy。
    if (partialCoverage && (testsRan || partialDelegated)) {
      await upsertIssue(dir, {
        id,
        reviewPartial: {
          at: new Date().toISOString(),
          executed: partialCoverage.executed,
          total: partialCoverage.total,
          satisfiedBy: testsRan ? 'merge-tree-test-gate' : 'ci-test-check',
          ...(testsRan
            ? { tests: testsRan }
            : { code: 'TEST_DELEGATED_TO_CI', workflows: testGate?.workflows ?? [] }),
        },
      });
      gateNotes.push(testsRan
        ? `✓ 部分覆盖已补验：审校 executed=${partialCoverage.executed}/${partialCoverage.total}，合并树测试 ${testsRan.pass}/${testsRan.total} 段全绿（记入 reviewPartial）。`
        : `⚠ 部分覆盖交由 CI 承担：审校 executed=${partialCoverage.executed}/${partialCoverage.total}，未跑部分由 PR 的 \`test\` 检查补（satisfiedBy=ci-test-check，记入 reviewPartial）。`);
    }
    if (!withMerge || mergeCommit) {
      await upsertIssue(dir, {
        id,
        ...(mergeCommit ? { mergeCommit } : {}),
        gate: {
          test: testGate ?? { ranOn: null, why: 'unknown' },
          // #217：放行也是「用某份归因表判的」—— 回执原样带出，账本里查得到，不用复算。
          ...(constraints?.tableSource ? { tableSource: constraints.tableSource } : {}),
          total: trace.length,
          trace: trace.slice(-40),
        },
      });
    }
    // 人工确认放行的：留痕 approved:{by,at}。by 是插件判出来的身份，不是入参。
    if (approver?.ok) {
      await upsertIssue(dir, {
        id,
        approved: { by: approver.id, role: approver.role, at: new Date().toISOString() },
      });
    }
  };
  // PR 模式（仓库级开关 prMode=true）：闸照旧全跑，但绝不本地提交/合进 main。
  // 这里撤掉 `--no-commit` 暂存的合并树（同步复核干净才算过关），把分支交给 code_merge 去 push + 建 PR。
  if (prMode) {
    const scene = await abortMergedTree();
    if (scene.dirty.length || scene.mergeHead) {
      traceAt('merge', 'merge-tree', 'PR_ABORT_FAILED', 'PR 模式未能撤净暂存合并现场');
      return withGateWriteNote({
        ok: false, code: 'PR_ABORT_FAILED',
        reason: `issue #${id} 的闸已过，但 PR 模式撤掉暂存合并后现场未复核干净（${sceneLine(scene)}）；未 push、未建 PR，主树现场原样保留，人工确认后再重试。`,
      });
    }
    traceAt('merge', 'merge-tree', 'pr-mode', '闸全过，按 PR 模式不本地提交');
    await writeGateEvidence({});
    const prNotes = [skipNote, stashNote, ...gateNotes].filter(Boolean).join('\n');
    return withGateWriteNote({ ok: true, pr: true, branch, ...(prNotes ? { note: prNotes } : {}) });
  }
  // 合并树绿了才写历史：这一步之前的任何失败都不留提交。
  const committed = await runCommand(
    `git -C "${dir}" -c user.name=concerto -c user.email=concerto@local commit --no-edit`,
    { cwd: dir, timeoutMs: 120000 },
  );
  if (committed?.code !== 0) {
    // #210：commit 失败未必是「提交出错」。先问现场：MERGE_HEAD 还在 = 真有一半合并态（下面照旧报
    // COMMIT_FAILED 并 abort）；不在 = 上一步 `merge --no-commit` 根本没留下合并态（空合并 / 分支
    // 已是祖先的老形态），git 只是「没有东西可提交」—— 这时报「提交失败」会把人指去查提交。
    const stagedHead = await runCommand(
      ['git', '--no-optional-locks', '-C', dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'],
      { cwd: dir, timeoutMs: 30000 },
    ).catch(() => null);
    const stillMerging = stagedHead?.code === 0
      && /^[0-9a-f]{7,40}$/i.test(String(stagedHead?.stdout ?? '').trim());
    if (!stillMerging) {
      // 这里**不** abortMergedTree：它退到 reset --hard HEAD，而「没有 MERGE_HEAD 却 commit 失败」
      // 这一刻丢的是谁的改动说不清（可能是开发者并发手改，见 #208）。现场原样留给人看，只落事实。
      const status = await runCommand(
        ['git', '--no-optional-locks', '-C', dir, 'status', '--porcelain'],
        { cwd: dir, timeoutMs: 30000 },
      ).catch(() => null);
      const statusText = String(status?.stdout ?? '').trim().slice(0, 1500);
      const commitErr = String(committed?.stderr ?? '').trim().slice(0, 200);
      const scene = `现场复核：MERGE_HEAD 不在（merge --no-commit 没留下合并态）；git status --porcelain：${statusText || '（空，工作区干净）'}`;
      traceAt('merge', 'merge-tree', 'MERGE_TREE_NOT_STAGED', commitErr.slice(0, 120) || 'git commit 失败');
      await recordGate('MERGE_TREE_NOT_STAGED', {
        ranOn: 'merge-tree', mergeHead, exitCode: committed?.code ?? null, stderr: commitErr, scene,
      });
      return withGateWriteNote({
        ok: false, code: 'MERGE_TREE_NOT_STAGED',
        reason: [
          `合并没落地：git commit 失败（exit ${committed?.code ?? 'null'}），但现场**没有 MERGE_HEAD** —— 上一步 merge --no-commit 没进入合并态，所以这不是「提交失败」，是「没有可提交的合并」。`,
          scene,
          `commit stderr：${commitErr || '（空）'}`,
          `先确认祖先关系：git -C "${dir}" merge-base --is-ancestor ${branch} HEAD（exit 0 = 已经合过了，不需要再合）；`,
          '工作区没被 reset --hard，现场原样留着 —— 确认无人在此并发手改后再动手清理。',
        ].join('\n'),
      });
    }
    const scene = sceneLine(await abortMergedTree());
    traceAt('merge', 'merge-tree', 'COMMIT_FAILED', String(committed?.stderr ?? '').slice(0, 120) || 'git commit 失败');
    await recordGate('COMMIT_FAILED', {
      ranOn: 'merge-tree', mergeHead, stderr: String(committed?.stderr ?? '').slice(0, 200), scene,
    });
    return withGateWriteNote({
      ok: false, code: 'COMMIT_FAILED',
      reason: `合并树已就绪但提交失败（git commit 报：${String(committed?.stderr ?? '').slice(0, 200)}），未落地（已 git merge --abort；现场${scene}）。`,
    });
  }
  traceAt('merge', 'merge-tree', 'committed', mergeHead ? mergeHead.slice(0, 12) : branch);
  // 主干上的 merge commit：合并落地后，**只有它还活得久**——副本分支要拆、对象会被 gc，
  // 而它在主干历史里永远可达。所以长期引用（报告、复盘、后续单的「依据」）一律引它。
  // #135：一次 rev-parse 同时取合并提交与它的 tree —— 两个调用方（index / tools-merge）早就在读
  // `mergedTree`，回执却从没给过；再开一次命令取 tree 就是第二个真相源。失败时两行皆空，与旧行为一致。
  // 用 argv 数组（runner 走 spawn(shell:false)）：这里根本不需要 shell —— 省掉引号地狱
  // （`^{tree}` 的 `^` 在 cmd.exe 是转义符）也就没有可被注入的模板插值。
  const head = await runCommand(
    ['git', '--no-optional-locks', '-C', dir, 'rev-parse', 'HEAD', 'HEAD^{tree}'],
    { cwd: dir, timeoutMs: 30000 },
  ).catch(() => null);
  const headLines = head?.code === 0
    ? String(head.stdout ?? '').trim().split('\n').map((l) => l.trim()).filter(Boolean)
    : [];
  const mergeCommit = headLines[0]?.slice(0, 40) ?? '';
  const mergedTree = headLines[1]?.slice(0, 40) ?? '';
  // #189：闸的现场随落地一起落账 —— gate.test 说清「合并树跑过没有、跑的哪棵树」，
  // trace 说清「哪几道闸跑过、各自什么结果」。以前这里写 `gate: {}`，`gate={}` 分不出
  // 「跑过并通过」与「根本没跑」，正是 #178 红着进主干的那条无声路径。
  await writeGateEvidence({ mergeCommit, withMerge: true });
  const notes = [skipNote, stashNote, ...gateNotes].filter(Boolean).join('\n');
  // #366：合并落地 = 写操作（主干多了 merge commit，可能还落过 stash / abort）。两棵树的记忆化
  // 条目都清掉 —— 主干是刚被写的那棵，副本是这条 issue 的那棵；之后谁再问都必须重算。
  for (const tree of [dir, issue.worktree]) dropGitCache(tree);
  // mergedTree 按「有才带」给：失败回执的形状不变，success 也不新增必填字段。
  return withGateWriteNote({
    ok: true, branch,
    ...(mergeCommit ? { mergeCommit } : {}),
    ...(mergedTree ? { mergedTree } : {}),
    ...(constraints?.tableSource ? { tableSource: constraints.tableSource } : {}),
    ...(notes ? { note: notes } : {}),
  });
}

/**
 * 合并落地后在主目录跑一次构建（`npm run build:web`）。
 *
 * 为什么要挪到主干：每个副本各 build 一次，产物（lib/web-dist）入库，
 * 后合并的那单会把先合并的产物盖掉 —— 主干上的包和源码对不上。
 * 没有 build:web 脚本的仓库直接跳过（不是每个仓都有前端产物）。
 *
 * @returns {Promise<{ok:boolean, note?:string}>}
 */

/** #343：合并闸测试超时默认 15 分钟；可用 CONCERTO_MERGE_TEST_TIMEOUT_MS 覆盖（正的有限整数毫秒，且不超过 Node setTimeout 上限 2147483647）。 */
export const MERGE_TEST_TIMEOUT_DEFAULT_MS = 900000;
const MAX_TIMER_TIMEOUT_MS = 2147483647;
export function mergeTestTimeoutMs(env = process.env) {
  const raw = env?.CONCERTO_MERGE_TEST_TIMEOUT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return MERGE_TEST_TIMEOUT_DEFAULT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && Number.isInteger(n) && n > 0 && n <= MAX_TIMER_TIMEOUT_MS ? n : MERGE_TEST_TIMEOUT_DEFAULT_MS;
}
const formatTimeout = (ms) => (ms % 60000 === 0 ? `${ms / 60000} 分钟` : `${ms} 毫秒`);

/** #361：影响面选测的超时默认 5 分钟（本地只跑被本单碰到的测试）；`CONCERTO_GATE_TEST_TIMEOUT_MS` 覆盖，口径同上面那条。 */
export const GATE_TEST_TIMEOUT_DEFAULT_MS = 300000;
export function gateTestTimeoutMs(env = process.env) {
  const raw = env?.CONCERTO_GATE_TEST_TIMEOUT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return GATE_TEST_TIMEOUT_DEFAULT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && Number.isInteger(n) && n > 0 && n <= MAX_TIMER_TIMEOUT_MS ? n : GATE_TEST_TIMEOUT_DEFAULT_MS;
}
