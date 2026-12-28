import './helpers/coordinate-home.mjs';
/**
 * #283：结算入口在进程内在飞表丢 entry 时的重建路径。
 *
 * 现场：CONCERTO_CHILDREN 是进程内 Map（lib/runtime.js），派单与 subagent/end 之间插件重载/重启，
 * 或结束事件落到另一个插件实例，Map 里就没有这条 childId —— 旧实现 `if (!entry) return`
 * 静默返回，审校的 PASS 凭空消失（#280/#281/#282 三连复现）。
 *
 * 两条用例走真入口 createChildEnd + 真 recordReview / 真台账：
 *   ① 登记完好（label + worktree）→ 结算仍把 PASS 写进 review.verdict，并触发 autoMergeAfterPass；
 *   ② 登记判不出 (issue, dir) → 不写 review、不抛异常，但必须留一行日志（不许静默）。
 * 改回旧实现时 ① 必红 —— 这就是本单的回归钉。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '../lib/runner.js';
import { prepareIssue } from '../lib/concerto-dispatch.js';
import { getIssue, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild } from '../lib/session-roles.js';
import { createChildEnd } from '../lib/index-child-end.js';
import { childEnv } from './helpers/coordinate-home.mjs';

async function git(cwd, args) {
  // gate: safe cwd 是 mkdtempSync 现建的临时目录，args 全是本文件硬编码串，不接用户输入
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return r;
}

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-child-end-rebuild-'));
  // gate: safe dir 由上一行 mkdtempSync 现建，其余是写死字面量
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m base');
  return dir;
}

/** 真副本 + 台账行 + 派审起点（recordReview 要求 review.startedAtSha 且副本干净）。 */
async function seedReviewIssue(dir, issueId) {
  const prepared = await prepareIssue({ dir, issue: { id: issueId, title: 't', folders: ['src'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  await upsertIssue(dir, { id: issueId, title: 't', status: 'REVIEW', worktree: prepared.worktree });
  const sha = String((await git(prepared.worktree, 'rev-parse HEAD')).stdout).trim();
  await upsertIssue(dir, { id: issueId, review: { startedAtSha: sha, startedAt: new Date().toISOString() } });
  return prepared.worktree;
}

function makeChildEnd({ CONCERTO_CHILDREN, logs, mergeCalls }) {
  return createChildEnd({
    ctx: { get: () => undefined, logger: { info: (m) => logs.push(String(m)), debug() {}, warn() {} } },
    config: { autoMerge: false },
    CONCERTO_CHILDREN,
    trackConcertoChild: () => {},
    executorFor: () => null,
    makeMemoryFor: () => (async () => ''),
    autoMergeAfterPass: async (args) => { mergeCalls.push(args); },
  });
}

function cleanup(dir) {
  clearMarks();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 占用清不掉不影响断言 */ }
}

test('#283 在飞表为空但登记完好：审校 PASS 仍落账且触发自动合并', async () => {
  const dir = await makeRepo();
  const issueId = '28301';
  const REVIEWER = `rev-${issueId}`;
  try {
    const worktree = await seedReviewIssue(dir, issueId);
    const sha = String((await git(worktree, 'rev-parse HEAD')).stdout).trim();
    clearMarks();
    // 派单登记的形状（lib/tools-concerto-dispatch.js 的 markChild）：label 给单号、worktree 给台账目录。
    markChild(REVIEWER, {
      role: 'reviewer', parentId: `p-${issueId}`, label: `issue:${issueId}`, worktree, repo: dir,
    });
    const logs = [];
    const mergeCalls = [];
    const { handleChildEnd } = makeChildEnd({ CONCERTO_CHILDREN: new Map(), logs, mergeCalls });

    // 旧实现：`if (!entry) return` → 这里什么都不发生，review.verdict 永远缺席（#280–#282 现场）。
    // 带上 TEST-COVERAGE：#397 起缺这行的 PASS 会被回冲而不是直接落账，这条用例要的是「落账」。
    await handleChildEnd({ childId: REVIEWER, lastAssistantMessage: '审完了。\nTEST-COVERAGE: executed=1/1\nVERDICT: PASS', stopReason: 'end_turn' });

    const row = await getIssue(dir, issueId);
    assert.equal(row?.review?.verdict, 'PASS', `无在飞 entry 也要把 PASS 写进台账：${JSON.stringify(row?.review)}`);
    assert.equal(row?.review?.by, REVIEWER, '结论仍记在被登记的审校会话上');
    // 重建之后 recordReview 的绑定判据真的跑过：结论盖在审校起点那棵树上（sha/headSha/dirty）。
    assert.equal(row?.review?.sha, sha, '结论绑定的 sha 就是审校起点');
    assert.equal(row?.review?.headSha, sha, '结论记录的头部 sha 就是被审的那棵树');
    assert.equal(row?.review?.startedAtSha, sha, '派审起点随结论一起落账');
    assert.equal(row?.review?.dirty, false, '干净副本才出结论');
    assert.equal(mergeCalls.length, 1, 'PASS 必须走到 autoMergeAfterPass 那条路径');
    assert.equal(mergeCalls[0].issueId, issueId);
    assert.equal(row?.status, 'REVIEW', '结算后仍停在待合并区');
    assert.match(logs.join('\n'), /按持久登记重建/, '重建必须留一行日志');
  } finally {
    cleanup(dir);
  }
});

test('#283 登记判不出 (issue, dir)：不写 review、不抛异常，但日志说明跳过', async () => {
  const dir = await makeRepo();
  const issueId = '28302';
  const GHOST = `ghost-${issueId}`;
  try {
    clearMarks();
    // 既无 label、也无 repo/worktree —— 从持久状态推不出它属于哪张单、回写哪个台账。
    markChild(GHOST, { role: 'reviewer' });
    const logs = [];
    const mergeCalls = [];
    const { handleChildEnd } = makeChildEnd({ CONCERTO_CHILDREN: new Map(), logs, mergeCalls });

    // 不 reject 本身就是一条断言（旧实现也 return；这里钉的是**不许抛**）。
    await handleChildEnd({ childId: GHOST, lastAssistantMessage: 'VERDICT: PASS', stopReason: 'end_turn' });

    const row = await getIssue(dir, issueId);
    assert.equal(row ?? null, null, '判不出归属就不该往任何台账写东西');
    assert.equal(mergeCalls.length, 0, '没有落账就没有自动合并');
    assert.match(logs.join('\n'), /判不出归属/, '判不出归属必须留日志，不许静默');
  } finally {
    cleanup(dir);
  }
});

/**
 * 真入口：不在同一进程删 Map，而是让**全新 Node 进程**从持久 `marks.json` 冷恢复。
 * 派单与结算分属两个进程（宿主重启 / 不同执行器）才是 #280–#282 的真实现场；
 * 子进程不 import 测试 helper（那会换掉 DSH_COORDINATE_DIR），只继承父进程的隔离 env。
 */
test('#283 新进程冷恢复：只靠持久 marks.json 把 PASS 落进台账', async (t) => {
  const dir = await makeRepo();
  const issueId = '28303';
  const REVIEWER = `rev-${issueId}`;
  try {
    await seedReviewIssue(dir, issueId);
    clearMarks();
    markChild(REVIEWER, {
      role: 'reviewer', parentId: `p-${issueId}`, label: `issue:${issueId}`,
      worktree: join(dir, '.Concerto', 'worktrees', `issue-${issueId}`), repo: dir,
    });

    const scriptDir = mkdtempSync(join(tmpdir(), 'cs-child-end-cold-'));
    const script = join(scriptDir, 'settle.mjs');
    const libUrl = (name) => new URL(`../lib/${name}`, import.meta.url).href;
    writeFileSync(script, `
import { createChildEnd } from ${JSON.stringify(libUrl('index-child-end.js'))};
import { getIssue } from ${JSON.stringify(libUrl('concerto-store.js'))};
const [dir, issueId, childId] = process.argv.slice(2);
const logs = [];
let merges = 0;
const { handleChildEnd } = createChildEnd({
  ctx: { get: () => undefined, logger: { info: (m) => logs.push(String(m)), debug() {}, warn() {} } },
  config: { autoMerge: false },
  CONCERTO_CHILDREN: new Map(),
  trackConcertoChild: () => {},
  executorFor: () => null,
  makeMemoryFor: () => (async () => ''),
  autoMergeAfterPass: async () => { merges += 1; },
});
await handleChildEnd({ childId, lastAssistantMessage: '审完了。\\nTEST-COVERAGE: executed=1/1\\nVERDICT: PASS', stopReason: 'end_turn' });
const row = await getIssue(dir, issueId);
console.log(JSON.stringify({ verdict: row?.review?.verdict, merges, logs }));
`);
    const run = spawnSync(process.execPath, [script, dir, issueId, REVIEWER], {
      cwd: scriptDir, env: childEnv(), encoding: 'utf8', timeout: 120000,
    });
    if (run.error?.code === 'EPERM' || run.error?.code === 'EACCES') {
      // 沙箱禁管道 spawn：如实标未执行，绝不拿同进程用例冒充新进程验证。
      t.skip(`新进程用例未执行（spawn ${run.error.code}）`);
      return;
    }
    assert.equal(run.status, 0, `子进程结算失败：${run.stderr || run.stdout}`);
    const out = JSON.parse(String(run.stdout).trim().split(/\r?\n/).at(-1));
    assert.equal(out.verdict, 'PASS', `新进程只靠 marks.json 也要落账：${JSON.stringify(out)}`);
    assert.equal(out.merges, 1, 'PASS 后必须走 autoMergeAfterPass');
    assert.match(out.logs.join('\n'), /按持久登记重建/, '重建日志来自子进程自身');
    const row = await getIssue(dir, issueId);
    assert.equal(row?.review?.verdict, 'PASS', '父进程读回的台账同样是 PASS');
  } finally {
    cleanup(dir);
  }
});
