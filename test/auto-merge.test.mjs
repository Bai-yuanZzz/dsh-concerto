// #86：审校 PASS 后自动走合并闸（人只在闸失败时介入）。
// 钉住：PASS → 真合并转 DONE 并拆副本；APPROVAL_REQUIRED 不自动放行；失败落 reviewNote 不静默；
// autoMerge:false 不合并；落地序列只有 landMerge 一份实现（tools.js 里不再直接拆副本）。
// #147：会写 marks 的测试先把落盘目录挪到临时目录（必须在 session-roles 之前 import）。
//
// #358：夹具去 shell 化。这台机器每次 spawn 200–300ms，而 `runCommand` 收**字符串**时走
// `shell: true`，一次 spawn（cmd.exe → git）实测 ~2s；单个用例从零建仓要 8 次真 git。
// 两条改动，断言一条没动：
//   ① 模板仓只建一次（argv 数组形态，不起 shell），各用例 `cpSync` 一份，只补副本与那一笔提交；
//   ② ②③④⑥ 断定的是**闸的判定**（APPROVAL_REQUIRED / USER_DRIFT / autoMerge:false / AUDIT_PENDING），
//      不需要真合并 → git 换按命令作答的替身（test/git-double.mjs，#211：未知命令抛错，不静默成功）。
// ①⑤⑦⑧⑨⑩⑪ 是端到端 / 善后 / 串行 / 收尾证据，仍走真 git。
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { autoMergeAfterPass } from '../lib/index.js';
import { recordReview, stampReviewStart } from '../lib/concerto-review-record.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { markChild, unmarkChild } from '../lib/session-roles.js';
import { runCommand as rc } from '../lib/runner.js';
import { gitDouble } from './git-double.mjs';

/** 在某个目录里跑 git：只收参数数组，执行时拼成 argv（shell:false，省掉一次 cmd.exe）。 */
function gitIn(cwd) {
  return async (args, cwdOverride = cwd) => {
    const r = await rc(['git', '-C', cwdOverride, ...args], { cwd: cwdOverride, timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} => code ${r.code} stderr ${r.stderr}`);
    return r;
  };
}

// 模板仓：`git init` + 两笔空提交，按有没有 build:web 分两版。每个用例复制一份，
// 取代「每条用例各跑 8 次真 git」。
const templates = new Map();
const templateDirs = [];
process.on('exit', () => {
  for (const dir of templateDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 退出时删不掉只留临时目录，不影响结论 */ }
  }
});

async function templateRepo({ buildWeb } = { buildWeb: false }) {
  const key = buildWeb ? 'web' : 'plain';
  if (!templates.has(key)) {
    templates.set(key, (async () => {
      const dir = mkdtempSync(join(tmpdir(), `cs-automerge-tpl-${key}-`));
      templateDirs.push(dir);
      const g = gitIn(dir);
      await g(['init', '-q', '-b', 'main']);
      if (buildWeb) {
        // buildOnMain 只在有 build:web 脚本时跑；给主目录一份（副本 add 时会带上）。
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 't', scripts: { 'build:web': 'node -e 0' } }));
        await g(['add', '-A']);
      }
      await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'init']);
      await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-q', '-m', 'init']);
      return dir;
    })());
  }
  return templates.get(key);
}

/** 真 git 仓库 + 副本（副本在 repo 外，免得被漂移闸当未跟踪文件）；git 走真 runner。 */
async function makeRepo(label, { buildWeb = false } = {}) {
  const repo = mkdtempSync(join(tmpdir(), `cs-automerge-${label}-`));
  cpSync(await templateRepo({ buildWeb }), repo, { recursive: true });
  const g = gitIn(repo);
  const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
  await g(['worktree', 'add', '-q', '-b', 'issue-86', wt]);
  // 副本里真改一个文件并提交（合并只认 commit）。
  writeFileSync(join(wt, 'src.txt'), 'CHANGED\n');
  await g(['add', '-A'], wt);
  await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'change'], wt);
  await upsertIssue(repo, { id: '86', title: '自动合并', status: 'REVIEW', worktree: wt, write_scope: ['**'] });
  await stampReviewStart(repo, '86'); // 夹具没有真派单，起点按副本现 HEAD 手记
  return { repo, wt, g };
}

function cleanup(repo) {
  rmSync(repo, { recursive: true, force: true });
  rmSync(join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`), { recursive: true, force: true });
}

const headOf = async (g) => String((await g(['rev-parse', 'HEAD'])).stdout ?? '').trim();

// ②③④⑥ 只断言闸的判定，不需要真合并：替身按命令作答（分支还没合、副本干净、MERGE_HEAD 不存在）。
// 未知命令直接抛错 —— 实现多一条预判而夹具没准备时变红，而不是「替身一律成功」假绿（#211 / #214）。
const doubleFor = (repo) => gitDouble({ issueId: '86', dir: repo });

test('① PASS → 真合并：主干出现该提交、转 DONE、副本目录没了', async () => {
  const { repo, wt, g } = await makeRepo('pass');
  try {
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: rc });
    assert.equal(res.ok, true, `应自动合并：${JSON.stringify(res)}`);
    assert.ok(readFileSync(join(repo, 'src.txt'), 'utf8').includes('CHANGED'), '改动已落地主干');
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'DONE', `应转 DONE：${row.status}`);
    assert.equal(existsSync(wt), false, '副本目录已拆');
    assert.match(String(row.progress?.at(-1)?.text ?? ''), /审校 PASS，已自动合并/, '进度里留了自动合并一行');
  } finally {
    cleanup(repo);
  }
});

test('② APPROVAL_REQUIRED 不重试：停在 APPROVING、reviewNote 指向人工放行、主干无新提交', async () => {
  const { repo, g } = await makeRepo('approve');
  try {
    const before = await headOf(g);
    await recordReview(repo, '86', {
      verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer',
      report: '| 级别 | 文件 | 说明 |\n| 高 | src.txt | 泄漏 |\nVERDICT: PASS',
    });
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: doubleFor(repo) });
    assert.equal(res.code, 'APPROVAL_REQUIRED', `应停在人工放行：${JSON.stringify(res)}`);
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'APPROVING', `应停在 APPROVING：${row.status}`);
    assert.match(String(row.reviewNote ?? ''), /人工放行/, `reviewNote 应指向人工放行：${row.reviewNote}`);
    assert.equal(await headOf(g), before, '自动路径不许自己 approve 落地');
  } finally {
    cleanup(repo);
  }
});

test('③ 失败不静默：主目录有未提交改动 → USER_DRIFT 写进 reviewNote、状态仍 REVIEW', async () => {
  const { repo } = await makeRepo('drift');
  // 这条要的是「主树真的脏」，所以 status 现问真 git（argv，不经 shell）；其余仍交给替身。
  // 问哪棵树就真跑哪棵：命令里带 `-C <dir>`（副本脏检查就是这种形态）就按它跑，否则按 opts.cwd，
  // 最后才回落到主树 —— 拿 cwd 顶替会答复本的 status 时答成主树的，替身自己造出一个假答案。
  const dbl = doubleFor(repo);
  const driftRunner = async (command, opts) => {
    const line = Array.isArray(command) ? command.join(' ') : String(command);
    if (!line.includes('status --porcelain')) return dbl(command, opts);
    const at = Array.isArray(command)
      ? (command.includes('-C') ? command[command.indexOf('-C') + 1] : undefined)
      : (/-C\s+"([^"]+)"/.exec(line)?.[1] ?? /-C\s+(\S+)/.exec(line)?.[1]);
    const cwd = at ?? opts?.cwd ?? repo;
    // 问的什么形态就答什么形态：带 -uall 的探针也算出未跟踪文件，否则答的是另一道题。
    const r = await rc(['git', '--no-optional-locks', '-C', cwd, 'status', '--porcelain', ...(line.includes('-uall') ? ['-uall'] : [])], { cwd, timeoutMs: 30000 });
    return { ...r, command };
  };
  try {
    writeFileSync(join(repo, 'dirty.txt'), '手改\n');
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: driftRunner });
    assert.equal(res.code, 'USER_DRIFT', `应被漂移闸拦住：${JSON.stringify(res)}`);
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'REVIEW', `状态仍是 REVIEW：${row.status}`);
    assert.match(String(row.reviewNote ?? ''), /自动合并未执行（USER_DRIFT）/, `reviewNote 应说明原因：${row.reviewNote}`);
  } finally {
    cleanup(repo);
  }
});

test('④ autoMerge:false 不合并：主干没有新提交、reviewNote 不提自动合并', async () => {
  const { repo, g } = await makeRepo('off');
  try {
    const before = await headOf(g);
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: doubleFor(repo), enabled: false });
    assert.equal(res.skipped, true, '开关关掉直接跳过');
    assert.equal(await headOf(g), before, '主干没有新提交');
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'REVIEW', '状态没被自动改成 DONE');
    assert.doesNotMatch(String(row.reviewNote ?? ''), /自动合并/, 'reviewNote 不提自动合并');
  } finally {
    cleanup(repo);
  }
});

test('⑤ landMerge 善后五步一次到位：spy runCommand 数真调用（行为断言，不是源码正则）', async () => {
  const { repo, wt, g } = await makeRepo('spy', { buildWeb: true });
  const calls = [];
  const spy = async (cmd, opts) => {
    calls.push(String(cmd));
    // build:web 假跑但真落产物（真 npm 不进单测）：让 landMerge 的入库腿走真 git。
    if (/npm run build:web/.test(cmd)) {
      mkdirSync(join(repo, 'lib', 'web-dist'), { recursive: true });
      writeFileSync(join(repo, 'lib', 'web-dist', 'bundle.js'), 'BUILT\n');
      return { code: 0, stdout: 'built', stderr: '' };
    }
    return rc(cmd, opts);
  };
  try {
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: spy });
    assert.equal(res.ok, true, `应自动合并：${JSON.stringify(res)}`);
    const count = (re) => calls.filter((c) => re.test(c)).length;
    assert.equal(count(/worktree remove/), 1, '拆副本恰好一次');
    assert.equal(count(/npm run build:web/), 1, '主干构建恰好一次');
    assert.equal(count(/git add lib\/web-dist/), 1, 'web-dist 自动入库恰好一次');
    assert.equal(count(/chore\(web-dist\): rebuild after issue-86/), 1, '产物提交恰好一次');
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'DONE', '已转 DONE');
    assert.match(String(row.progress?.at(-1)?.text ?? ''), /web-dist 产物已自动入库/, 'landMerge 的 note 进了 progress');
    const clean = await rc(['git', '-C', repo, 'status', '--porcelain'], { cwd: repo, timeoutMs: 30000 });
    // .Concerto/ 是台账目录（notManagedLine 本来就放过它），只要求它之外不留脏。
    const drift = String(clean.stdout ?? '').trim().split('\n').filter((l) => l.trim() && !/\.Concerto\//.test(l));
    assert.deepEqual(drift, [], '主干不留脏（下一次合并不吃莫名 USER_DRIFT）');
    assert.ok(readFileSync(join(repo, 'lib', 'web-dist', 'bundle.js'), 'utf8').includes('BUILT'), '产物内容入库');
  } finally {
    cleanup(repo);
    rmSync(wt, { recursive: true, force: true });
  }
});

test('⑥ 审计让位：auditRequired / auditor 在飞 → 不自动合并、停在 REVIEW', async () => {
  const { repo } = await makeRepo('audit');
  try {
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
    await upsertIssue(repo, { id: '86', auditRequired: true });
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: doubleFor(repo) });
    assert.equal(res.code, 'AUDIT_PENDING', `auditRequired 应让位：${JSON.stringify(res)}`);
    let row = await getIssue(repo, '86');
    assert.equal(row.status, 'REVIEW', '单子留在 REVIEW 等审计票');
    assert.match(String(row.progress?.at(-1)?.text ?? ''), /auditRequired/, 'progress 说明让位原因');
    // auditor 会话在飞同样让位（AUDIT_FAILED 否决权在 PASS 之后仍可达）。
    await upsertIssue(repo, { id: '86', auditRequired: false });
    markChild('fake-auditor-86', { role: 'auditor', label: 'issue:86' });
    try {
      const res2 = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: doubleFor(repo) });
      assert.equal(res2.code, 'AUDIT_PENDING', `auditor 在飞应让位：${JSON.stringify(res2)}`);
      row = await getIssue(repo, '86');
      assert.equal(row.status, 'REVIEW', '单子仍留在 REVIEW');
    } finally {
      unmarkChild('fake-auditor-86', { issue: '86' });
    }
  } finally {
    cleanup(repo);
  }
});

test('⑦ 同仓两单同时收尾也不交叠：autoMergeAfterPass 自带串行（见到 maxDepth>1 即并发）', async () => {
  const { repo } = await makeRepo('serial');
  let depth = 0;
  let maxDepth = 0;
  const spy = async (cmd, opts) => {
    const str = String(cmd);
    // 只数会动 index/HEAD 的 git 命令：mergeWorkspace 内部本来就有两个只读探针并发
    // （concerto-dispatch.js Promise.all 跑 rev-parse，无害），锁要保证的是「会撞 index.lock
    // 的写命令在两单之间不交叠」。
    const mutating = /^git\b/i.test(str) && /\b(add|commit|merge|reset|rm\b|worktree|branch|apply|checkout|pull|rebase)\b/i.test(str);
    if (mutating) {
      depth += 1;
      maxDepth = Math.max(maxDepth, depth);
    }
    try {
      await new Promise((r) => setTimeout(r, 5));
      return await rc(cmd, opts);
    } finally {
      if (mutating) depth -= 1;
    }
  };
  try {
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
    await Promise.all([
      autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: spy }),
      autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: spy }),
    ]);
    assert.equal(maxDepth, 1, '同一仓库的自动合并不许交叠（并发时 git 会撞 index.lock）');
  } finally {
    cleanup(repo);
  }
});

test('⑧ PASS 迁移（#141）的理由进回执与台账：自动路径不再丢掉 mergeWorkspace 的 note', async () => {
  const { repo, wt, g } = await makeRepo('patch-migrate');
  try {
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
    const reviewed = await getIssue(repo, '86');
    assert.match(String(reviewed.review?.patchId ?? ''), /^[0-9a-f]{40}$/, '审校时记下 patch-id');
    // 审校之后副本多一条空提交：sha 变了，diff 一个字节没变 → 合并闸按 patch-id 迁移 PASS。
    await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'noise'], wt);
    const nowHead = String((await g(['rev-parse', 'HEAD'], wt)).stdout ?? '').trim();
    assert.notEqual(nowHead, reviewed.review.sha, 'sha 确实变了');

    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: rc });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.match(String(res.note ?? ''), /PASS 迁移/, '回执保留迁移理由');
    const row = await getIssue(repo, '86');
    assert.match(String(row.progress?.at(-1)?.text ?? ''), /PASS 迁移/, 'progress 留了迁移理由（不是只写「已自动合并」）');
  } finally {
    cleanup(repo);
  }
});

// #213：`settleAlreadyMerged` 的 `unreadable`（现读台账读不出）以前只有工具层 `code_merge` 接了，
// 自动路径没接 —— 直接落到「台账按同一落地序列收尾为 DONE」，`String(undefined).slice(0,8)` 写成
// `undefined`。这条钉住「判不了」的三种表现：不回 ALREADY_MERGED、不写任何 progress、不落 mergeCommit。
test('⑩ 自动路径遇到台账读不出 → 明说判不了（不回 ALREADY_MERGED、不写 progress、不落 mergeCommit）', async () => {
  const { repo, wt, g } = await makeRepo('auto-unreadable');
  try {
    await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '--no-ff', '-q', '-m', 'merge copy', 'issue-86']);
    writeFileSync(join(repo, 'after.txt'), 'AFTER\n');
    await g(['add', '-A']);
    await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'after']);
    assert.equal((await g(['merge-base', '--is-ancestor', 'issue-86', 'HEAD'])).code, 0, '前置：分支应已是祖先');
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
    const before = await getIssue(repo, '86');
    const rowFile = join(repo, '.Concerto', 'issues', '86.json');
    assert.ok(existsSync(rowFile), `前置：台账一实体一文件（${rowFile}）`);
    const hidden = `${rowFile}.hidden`;
    // 真形态：闸跑到一半时这一行读不出来（另一进程在改 / 盘坏），同时台账也**写不进**。
    // 两件事都必须有：① 这一行读不出（settleAlreadyMerged 的现读才走到 unreadable）；
    // ② 闸码写盘失败 —— recordGate 只吞 LEDGER_LOCK_TIMEOUT / LEDGER_WRITE_CONFLICT，
    // 写成功的话 applyIssuePatch 的 upsert 会把这一行重新造出来，settle 又有行了（实测过）。
    // 落点选在祖先预判那条命令上：它之前没有任何台账写，之后再无别的写盘点，窗口最小。
    const lockDir = join(repo, '.Concerto', 'issues.json.lock');
    const budgetMs = process.env.DSH_LOCK_BUDGET_MS;
    process.env.DSH_LOCK_BUDGET_MS = '200'; // 等锁预算：让「写不进」按产品自己的口径快速失败
    const gateNotes = [];
    const realError = console.error;
    console.error = (...args) => { gateNotes.push(args.map((a) => String(a)).join(' ')); };
    let armed = false;
    const runner = async (command, opts) => {
      const text = Array.isArray(command) ? command.join(' ') : String(command);
      if (!armed && text.includes('merge-base --is-ancestor')) {
        armed = true;
        renameSync(rowFile, hidden); // ① 现读读不到
        mkdirSync(lockDir, { recursive: true }); // ② 闸码写不进（锁被别的进程占着）
      }
      return rc(command, opts);
    };
    try {
      const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: runner });
      assert.equal(armed, true, '前置：夹具真的在祖先预判那一步把台账挪开了');
      assert.equal(res.code, 'LEDGER_UNREADABLE', `判不了就明说判不了：${JSON.stringify(res)}`);
      assert.equal(res.ok, false, `判不了不是成功：${JSON.stringify(res)}`);
      assert.equal(res.mergeCommit, undefined, '判不了不许落 mergeCommit（以前这里是个 undefined）');
      assert.match(String(res.note ?? ''), /判不了/, `回执要说清判不了：${res.note}`);
      assert.equal(existsSync(rowFile), false, '读不出就是读不出：不该有谁把这一行写回来');
      assert.ok(gateNotes.some((line) => /闸码 ALREADY_MERGED 未写入台账（LEDGER_LOCK_TIMEOUT）/.test(line)),
        `前置：闸码那次写盘确实被锁挡住（否则 upsert 会把行造回来）：${gateNotes.join(' | ')}`);
      // #215：自动路径的调用方不接返回值，判不了只能靠 stderr 到达人眼前。
      assert.ok(gateNotes.some((line) => /#86/.test(line) && /LEDGER_UNREADABLE/.test(line) && /判不了/.test(line)),
        `判不了必须进 stderr，否则单子停在 REVIEW 没人能解释：${gateNotes.join(' | ')}`);
      const branchStill = await g(['branch', '--list', 'issue-86']);
      assert.notEqual(String(branchStill.stdout ?? '').trim(), '', '判不了不许跑落地序列（分支还在）');
      assert.ok(existsSync(wt), '判不了就不许拆副本');
    } finally {
      console.error = realError;
      rmSync(lockDir, { recursive: true, force: true });
      if (budgetMs === undefined) delete process.env.DSH_LOCK_BUDGET_MS;
      else process.env.DSH_LOCK_BUDGET_MS = budgetMs;
      if (existsSync(hidden)) renameSync(hidden, rowFile);
    }
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'REVIEW', `台账状态不该动：${row.status}`);
    assert.equal(row.mergeCommit, undefined, '不该写 mergeCommit');
    assert.deepEqual(row.progress ?? [], before.progress ?? [], '不该写任何 progress（假措辞也不行）');
    assert.ok(existsSync(wt), '判不了就不许拆副本');
  } finally {
    cleanup(repo);
  }
});

// #210（审校 #2）：自动路径以前没接 ALREADY_MERGED —— 它落进失败分支只追加一句 reviewNote，
// 单子仍停在 REVIEW（重试还是 ALREADY_MERGED，DONE 永远补不上）。这条钉住「PASS 时分支已是祖先
// 也照样收尾为 DONE」，走的是与手动 code_merge 同一份 settleAlreadyMerged。
test('⑨ 审校 PASS 时分支已是主干祖先 → 自动路径也收尾为 DONE（不停在 REVIEW）', async () => {
  // #210 审校④：夹具必须真有 build:web 脚本，否则「没跑构建」只是「压根没脚本」，证明不了缺陷。
  const { repo, wt, g } = await makeRepo('auto-ancestor', { buildWeb: true });
  try {
    // 真形态：副本分支先合进主干（--no-ff 留合并提交），主干再往前走一步 → 分支是祖先。
    await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '--no-ff', '-q', '-m', 'merge copy', 'issue-86']);
    writeFileSync(join(repo, 'after.txt'), 'AFTER\n');
    await g(['add', '-A']);
    await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'after']);
    const headSha = String((await g(['rev-parse', 'HEAD'])).stdout ?? '').trim();
    assert.equal((await g(['merge-base', '--is-ancestor', 'issue-86', 'HEAD'])).code, 0, '前置：分支应已是祖先');
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });

    // 收尾路径上的 build:web 不该被调用：拦下来记账，别真跑（真跑会改 lib/web-dist 再带出一个 chore 提交）。
    const seen = [];
    let buildRan = false;
    const runner = async (command, opts) => {
      const text = Array.isArray(command) ? command.join(' ') : String(command);
      seen.push(text);
      if (text.startsWith('npm run build:web')) { buildRan = true; return { command, code: 0, timedOut: false, stdout: '', stderr: '' }; }
      return rc(command, opts);
    };
    const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: runner });
    assert.equal(res.ok, true, `已合过不是失败：${JSON.stringify(res)}`);
    assert.equal(res.code, 'ALREADY_MERGED', JSON.stringify(res));
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'DONE', `自动路径必须收尾为 DONE（以前停在 REVIEW）：${JSON.stringify(row)}`);
    assert.equal(row.mergeCommit, headSha, 'mergeCommit 记那个已在主干上的 sha');
    assert.match(String(row.progress?.at(-1)?.text ?? ''), /已在主干里/, '进度说清已在主干');
    assert.equal(existsSync(wt), false, '落地序列照常拆副本');
    assert.equal(buildRan, false, `已合过的单收尾不该在主干跑 build:web：${JSON.stringify(seen)}`);
    assert.equal(String((await g(['rev-parse', 'HEAD'])).stdout ?? '').trim(), headSha, '不该多出提交');
  } finally {
    cleanup(repo);
  }
});

// #215：⑩ 只钉住「行不在」形态（getIssue 回空）；`settleAlreadyMerged` 另一条 unreadable 是**现读抛错**
// （盘坏 / 另一进程正占着），note 不同、必须同样判不了。而且自动路径是唯一不接返回值的调用方 ——
// 这条另钉「判不了进 stderr」，否则返回值里写什么都没人看见（注掉 index.js 那句 console.error 即红）。
test('⑪ 自动路径遇到「现读台账抛错」→ 同样判不了，并且进 stderr（不写 progress）', async () => {
  const { repo, wt, g } = await makeRepo('auto-unreadable-throw');
  try {
    await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '--no-ff', '-q', '-m', 'merge copy', 'issue-86']);
    writeFileSync(join(repo, 'after.txt'), 'AFTER\n');
    await g(['add', '-A']);
    await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'after']);
    assert.equal((await g(['merge-base', '--is-ancestor', 'issue-86', 'HEAD'])).code, 0, '前置：分支应已是祖先');
    await recordReview(repo, '86', { verdict: 'PASS', by: 'reviewer-1', byRole: 'reviewer', report: 'TEST-COVERAGE: executed=3/3\nVERDICT: PASS' });
    const before = await getIssue(repo, '86');
    const issuesDir = join(repo, '.Concerto', 'issues');
    assert.ok(existsSync(issuesDir), `前置：一实体一文件布局（${issuesDir}）`);
    const realStat = fs.statSync;
    const realError = console.error;
    const errors = [];
    console.error = (...args) => { errors.push(args.map((a) => String(a)).join(' ')); };
    // 真形态：收尾时这一行读不出来（EIO）。只在 settleAlreadyMerged 的现读上炸 —— 闸码那次写盘
    // （recordGate -> mutateLedger）也读台账，早炸就会变成另一条路径，证明不了本分支。
    fs.statSync = (p, ...rest) => {
      if (String(p) === issuesDir && new Error().stack.includes('settleAlreadyMerged')) {
        throw Object.assign(new Error(`EIO: i/o error, stat '${p}'`), { code: 'EIO' });
      }
      return realStat(p, ...rest);
    };
    try {
      const res = await autoMergeAfterPass({ dir: repo, issueId: '86', runCommand: rc });
      assert.equal(res.code, 'LEDGER_UNREADABLE', `判不了就明说判不了：${JSON.stringify(res)}`);
      assert.equal(res.ok, false, `判不了不是成功：${JSON.stringify(res)}`);
      assert.equal(res.mergeCommit, undefined, '判不了不许落 mergeCommit');
      assert.match(String(res.note ?? ''), /判不了/, `回执要说清判不了：${res.note}`);
      assert.ok(errors.some((line) => /#86/.test(line) && /LEDGER_UNREADABLE/.test(line) && /判不了/.test(line)
        && /未跑落地序列/.test(line) && /未宣布 DONE/.test(line)),
        `自动路径没人接返回值，判不了必须进 stderr：${errors.join(' | ')}`);
    } finally {
      fs.statSync = realStat;
      console.error = realError;
    }
    const row = await getIssue(repo, '86');
    assert.equal(row.status, 'REVIEW', `台账状态不该动：${row.status}`);
    assert.deepEqual(row.progress ?? [], before.progress ?? [], '判不了不该写任何 progress');
    assert.equal(row.mergeCommit, undefined, '不该写 mergeCommit');
    assert.notEqual(String((await g(['branch', '--list', 'issue-86'])).stdout ?? '').trim(), '', '判不了不许跑落地序列（分支还在）');
    assert.ok(existsSync(wt), '判不了就不许拆副本');
  } finally {
    cleanup(repo);
  }
});
