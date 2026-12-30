/**
 * #433：依赖单唤醒后，副本基座必须是「含前置提交」的那棵树。
 *
 * 病：依赖单在**备单**那一刻就把副本建出来（`worktreeBaseSha` 记的也是那一刻的树），唤醒后
 * `dispatch` 复用同一份副本（`reuseIfExists:true`）→ 子会话站在前置合并**之前**的代码上开工。
 * 状态说「前置已合、可以开工」，代码给的却是前置之前的树，于是把前置已实现过的东西再实现一遍。
 *
 * 六条（判据在 `lib/concerto-worktree.js` 的 `reuseBaseCheck`）：
 *   ① 备单建副本 → 前置合入主干（带一个新文件）→ 唤醒 → 派单 → 副本 HEAD 含前置提交、前置文件在副本里；
 *   ② 副本里有本单自己的提交 → 拒派 `BASE_STALE_DEP`，且那个提交**仍在**（不删人家的活）；
 *   ③ 前置 DONE 但台账没有 `mergeCommit` → 拒派 `BASE_STALE_UNVERIFIED`，回执点名字段；
 *   ④ 无依赖边的单完全不受影响：同一副本复用、不重建、git 子进程数不多跑；
 *   ⑤ **台账被清成「无依赖」也改不了判据**（审校中危，红证就是它）：唤醒 → 前置 `mergeCommit` 被抹 →
 *      改一次状态把 `wokeDeps` 作废 → 再派单，闸仍判得住（拒派，或把副本重置到含前置的树），
 *      绝不静默复用缺前置的旧副本 —— 事实存在副本自己的基座记录（`<gitdir>/concerto-base.json`）里，
 *      台账怎么写都动不了它；
 *   ⑥ 前置的提交连最新基座里都没有（远端重开 / 主干改写历史）→ 拒派 `BASE_STALE_DEP`，不白把副本挪到另一棵缺前置的树。
 *
 * #435 补的两条（闸装了一半的缺口）：
 *   ⑦ **会话续跑也过闸**：`plan.mode==='reuse'` 时副本完好就不建 workspace，于是 `reuseBaseCheck` 一次都不跑，
 *      新指令照样投在缺前置的旧树上。闸必须落在「谁把 cwd 交给会话」那一层，不是只在 `ensureWorktree` 里；
 *   ⑧ 基座记录的 `deps` 只累积没有出口：前置已经进了基座历史（`merge-base --is-ancestor` 为真）就该把那笔边清掉，
 *      否则该单每次派单都永久 `BASE_STALE_DEP`。判据只认 git 实体，不认台账状态。
 *   ⑨ **prune 的 id 集合 ≡ 本次探针实际证过的集合**：主干被 reset / 改写时，「在旧 HEAD 里、新基座里没有」的边
 *      不许被整批带走 —— 那条边是台账被改状态后闸唯一的凭据，删掉无痕。
 *
 * 反证：把 `reuseBaseCheck` 开头改成 `return { ok:true }` → ① 必须红（副本缺前置文件）；
 * 把「有本单提交就不删」改成无条件重置 → ② 必须红（提交不见了）；
 * 把 `readWorktreeBase` 短路成 `return null`（判据只认台账）→ ⑤ 必须红（静默复用旧副本）。
 *
 * #438 补的三条（同一批终态此前全仓无断言）：
 *   ⑦ 静默换树要告诉写者：真 `reset --hard` 过之后，投给会话的正文里带「基座移动」通告（点名新基座、
 *      点明「不是新任务」）；没移动过的派单一个字都不许带（通告不是常驻噪音）；
 *   ⑧ 副本缺前置 + 工作区有未提交文件（只 add 不 commit）→ 拒派 `WORKTREE_DIRTY`，那个文件内容仍在、HEAD 未动；
 *   ⑨ 重置本身失败 → 拒派 `WORKTREE_FAILED`，副本一动不动、也不起会话。
 * 反证：把 startNew 里拼 `baseShiftNotice(made.baseNote)` 那段短路掉 → ⑦ 必须红。
 * 把重置分支的 `resolved` 改回 `deps.list.map((dep) => dep.id)` 整批 → ⑨（#435 那条）必须红（边被删，记录变空）。
 *
 * #440 补的四条（同一个病根：同一件事有两个入口，只修了其中一个）：
 *   ① 通告里的「从哪」取**重置前实测的 HEAD**，不取基座记录里那棵树（记录可能过期，副本可能被挪过）；
 *   ② `bindExisting`（手动登记写者那条路）同样会静默换树 —— 它没有投递通道，至少要让回执带 `baseNote`；
 *   ③ 打回任务书不再外泄 `<副本>` 占位符（有真路径就写路径，没有就给通用命令）；
 *   ④ 续跑（`sendExisting`）也拼通告；reviewer/auditor 的新会话不拼（它们没有「上一轮」）。
 * 反证：① `fromSha` 换回 `deps.base`；② 删掉 bindExisting 回执里那行；③ 还原 `wt || '<副本>'`；
 *   ④ 删掉 `baseShiftNoticeForNewSession` 的角色判断、或去掉 sendExisting 的拼接。
 * #441 补的一条：`set childId` 这条人工入口同样会复用副本、同样会 `reset --hard` —— 但通告以前只到
 * `ensureWorktree` 的返回值就断了，回执正文一个字都没说（#438 只关了派单那条路）。这里钉的是
 * **回执文本**里那句通告（只断言返回对象字段不算，那正是 #440 漏掉的地方）。
 *
 * #445 补的三条：`deps` 边干净 ≠ 基座新鲜。单子自己等了一次人工合并（#443）之后主干前进，
 * 但没有任何依赖边可查 —— 复用路径照样把旧树当新树用（`git rev-parse` 停在上一笔 main）。
 *   ⑪ 主干前进 + 副本干净 + 无本单提交 → 重置到新基座，正文通告点名「从哪到哪」；
 *   ⑫ 主干前进 + 副本里有本单自己的提交 → **不重置**（#435 口径），正文里明说没重建；
 *   ⑬ 主干前进 + 副本有未提交改动 → 拒派 `WORKTREE_DIRTY`，改动仍在、HEAD 未动。
 * 红证（旧实现 = 没有 `baseDriftCheck`，实测）：`git checkout origin/main -- lib/concerto-worktree.js
 * lib/concerto-dispatch-send.js` 后跑本文件 → ⑪⑫⑬ 三条全红，原文
 * 「副本仍停在旧基座 e79015a045（主干已到 456db40817）」。反证：把 `baseDriftCheck` 开头改成
 * `return { ok:true }` → 同样三条红（⑬ 甚至放行起会话）。判据掉一条，这三条一起响。
 *
 * ⑪⑫ 的红证（#445 审校中危 1）：只断 `/没有重建/` 是**零覆盖** —— `baseNote` 的正文本身就含这四个字，
 * 把 `baseShiftNotice` 的分支条件改坏（`shift === 'kept'` → `'keptXX'`）它照样 pass。所以这里改断
 * `baseShift` 这个**结构**字段的值 + 抬头字面量「副本基座没有重建」，并反向断「不许出现『基座移动了』」。
 *
 * #445 复审补的三条（通告里的「怎么办」以前是假话，而那段通告是直接投给写者当指令用的）：
 *   ⑭ `kept`（副本里有本单自己的提交）时通告**不许**承诺「commit 后重派会自动重置」—— 重置分支只在
 *      **副本零提交**时可达，`git commit` 一笔就让 `own ≥ 1`，照做永远不生效；
 *   ⑮ 通告给的那条出口真能跑：脏工作区拒派 `WORKTREE_DIRTY` → `git stash` → 重派 → 结局 `moved`、
 *      副本 HEAD 到新主干、`stash pop` 后手头改动回得来（把「照做有效」写进机器判据）；
 *   ⑯ `baseDriftCheck` 的 `BASE_STALE_UNVERIFIED`（`git rev-list` 判不了落后没落后）以前零覆盖 → 拒派、不起会话。
 * 反证：把 `catchUpBaseText` 的措辞改回「commit 后重派，那时会自动把副本重置到最新基座」→ ⑭ 必红。
 *
 * #445 复查第二轮（审校中危）：通告里那条「怎么跟上主干」的命令，目标改成**判据实际用的那一笔提交**
 * （`baseDriftCheck` 算出的 tip，沿 `baseShift` 以 `baseTip` 透到投递层），不写死 `origin/main` ——
 * 非 prMode 下判据取的是本地 HEAD（实测本仓 `main` 落后 `origin/main` 2 笔），无远端的仓里那条命令干脆
 * `merge: origin/main - not something we can merge`。⑭ 因此改断「正文里出现的就是那个 tip sha」并反向断
 * `origin/`；⑰ 照正文里那条 merge 命令真跑一次（exit 0、主干新文件进副本、本单文件还在）——
 * merge 出口此前全仓从未被执行过。红证：把目标改回 `origin/main`，⑭⑰ 双红。
 *
 * #445 回归（CI shard 3）：这条闸只该管**写者**。审校/审计派单复用同一份副本，审的就是实现者那棵树，
 * 基座由 `refreshReviewBase` 另管；闸跑到那条路上时，fail-closed 抢在 `commitWorktreePending` 前面早退，
 * 把 `WORKTREE_COMMIT_FAILED` 顶成 `BASE_STALE_UNVERIFIED`（`test/review-object.test.mjs` ③）。
 *   ⑱ 审校派单 + `rev-list` 判不了 → 拒因仍是 `WORKTREE_COMMIT_FAILED`（⑯ 保证写者侧的 fail-closed 没放宽）。
 *
 * #449 补的三条：闸「判不了」的三条路必须关死。少跑成一条 git 就当「工作区干净 / 没有自有提交 /
 * 主干就在手边」，正是 #433 要挡的静默复用（副本留在缺前置的旧树上）。
 * 第 4 轮审校实测：旧 ⑲⑳㉑ 全带 `dependsOn:['1']` + `seedWoke`，**依赖边先拒**，一次都不进
 * `baseDriftCheck` —— 把那函数开头插 `return { ok:true, worktreeBaseSha: … }`，⑲⑳㉑ 照样绿。
 * 现在按路径分工，谁也不顶替谁：
 *   ⑲ 无依赖边（真穿 `baseDriftCheck`）+ 主干前进 + 副本干净，判不出主干 tip
 *      （`decideBranchBase` 的 `rev-parse HEAD` 取空）→ 拒 `BASE_STALE_UNVERIFIED`，副本不动
 *      （`lib/concerto-worktree.js:833-836` 那个出口）；
 *   ⑳ 同一夹具，`git -C <副本> status --porcelain` 非 0 → 拒，不重置（`:868-871`）；
 *   ㉑ 带依赖边：它测的是 `reuseBaseCheck` **依赖边**路径上的 tip 守卫（`:1037`），不是 `baseDriftCheck`。
 * 红证：把 `baseDriftCheck` 首行改成 `return { ok:true, worktreeBaseSha: String(base ?? '').trim() }`
 * 后 ⑲⑳ 必须变红，撤回后变绿。
 *
 * 措辞只有一份（`lib/concerto-worktree.js` 的 `catchUpBaseText`）：投递通告与两处 `WORKTREE_DIRTY`
 * 回执共用，不再各写一份 —— 同一句话在三处漂移就是三颗同款雷。
 * #449：`catchUpBaseText` 的 `ownCommits` 档位只给 merge/rebase —— `kept` 的前提是工作区干净，
 * `stash -u` 在 kept 下收不到任何东西，写者照做白跑一轮（⑭ 因此改断「kept 通告里不出现 stash」）。
 */
import './helpers/coordinate-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../lib/runner.js';
import { dispatchIssue, prepareIssue } from '../lib/concerto-dispatch.js';
import { ensureWorktree, readWorktreeBase, writeWorktreeBase } from '../lib/concerto-worktree.js';
import { runDependsWake } from '../lib/concerto-depends-wake.js';
import { loadIssues, upsertIssue } from '../lib/concerto-store.js';
import { clearMarks, markChild } from '../lib/session-roles.js';
// #440/#441：同一病根的入口 —— 手动登记写者（bindExisting / set）换树都不许沉默。
import { bindExisting } from '../lib/concerto-dispatch-bind.js';
import { buildBouncePrompt } from '../lib/concerto-review-bounce.js';
import { baseShiftNoticeForNewSession } from '../lib/concerto-dispatch-send.js';
import { setAction } from '../lib/tools-concerto-set.js';
// #445：回执那一行就是 `copyBaseText(result)` 拼的，直接断言它，别只断字段。
import { copyBaseText } from '../lib/tools-concerto-dispatch.js';

process.env.CONCERTO_GIT_SPAWN_TRACE = '1';

async function git(cwd, args) {
  // gate: safe cwd 是本文件 mkdtempSync 现建的临时仓库；args 全是硬编码串
  const r = await runCommand(`git -C "${cwd}" ${args}`, { cwd, timeoutMs: 60000 });
  assert.equal(r.code, 0, `git ${args} 失败：${r.stderr || r.stdout}`);
  return String(r.stdout ?? '').trim();
}

async function makeRepo(label) {
  const dir = mkdtempSync(join(tmpdir(), `cs-433-${label}-`));
  // gate: safe dir 由上一行 mkdtempSync 现建
  const init = await runCommand(`git init -q -b main "${dir}"`, { cwd: tmpdir(), timeoutMs: 60000 });
  assert.equal(init.code, 0, `git 不可用：${init.stderr}`);
  writeFileSync(join(dir, '.gitignore'), '.Concerto/\n');
  writeFileSync(join(dir, 'README.md'), 'BASE\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m base');
  return dir;
}

function fakeExec(liveness = 'dead') {
  const calls = { send: 0, start: 0, sent: [] };
  return {
    calls,
    kind: 'fake', adapter: 'fake', caps: { sandbox: true },
    list: async () => [],
    isLive: () => false,
    liveness: async () => liveness,
    start: async (spec) => { calls.start += 1; return { childId: spec.childId }; },
    send: async (msg) => { calls.send += 1; calls.sent.push(String(msg?.text ?? '')); },
  };
}

/** 派单；`seen` 收「投给会话的正文」、`run` 可换成挑命令失败的 runCommand（⑨ 用），也接受直接传 executor（#435 的用例这么调）。 */
function dispatch(dir, issue, arg = {}) {
  const isExecutor = typeof arg?.send === 'function';
  const seen = isExecutor ? [] : (arg.seen ?? []);
  const run = isExecutor ? runCommand : (arg.run ?? runCommand);
  const ex = {
    ...(isExecutor ? arg : fakeExec()),
    start: async (spec) => {
      seen.push(String(spec.prompt ?? ''));
      return { childId: spec.childId };
    },
  };
  return dispatchIssue({
    dir, issue, prompt: '接着干', parent: { id: 'p-1' }, executor: ex, runCommand: run,
    trackConcertoChild: () => {},
    ...(arg.role ? { role: arg.role } : {}),
  });
}

/** 台账 + 身份标记都摆成「这单已经派过一个活着的实现者」⇒ 下一单走 `plan.mode==='reuse'`（会话续跑）。 */
async function seedReuse(dir, id, childId) {
  const prepared = await prepareIssue({ dir, issue: { id, title: 't', folders: ['lib'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  markChild(childId, { role: 'worker', parentId: 'p-1', label: `issue:${id}`, issue: id, repo: dir });
  await upsertIssue(dir, { id, title: 't', folders: ['lib'], status: 'RUNNING', childId, role: 'worker', worktree: prepared.worktree });
  return prepared.worktree;
}

/** 前置单在主干上落地：写一个新文件并提交，返回那一笔提交。 */
async function landDep(dir, file = 'dep.txt') {
  writeFileSync(join(dir, file), 'DEP\n');
  await git(dir, 'add -A');
  await git(dir, '-c user.name=t -c user.email=t@t commit -q -m "dep lands"');
  return git(dir, 'rev-parse HEAD');
}

/** 备单建出副本（PARKED）→ 前置落地 → 唤醒：此后派单走的就是「复用已有副本」那条分支。 */
async function seedWoke(dir, issue, depFile = 'dep.txt') {
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.status, 'PARKED', '带依赖边的备单必须落 PARKED');
  const depSha = await landDep(dir, depFile);
  await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
  assert.deepEqual((await runDependsWake(dir)).woken, [String(issue.id)], '唤醒闸应放行本单');
  return { wt: prepared.worktree, depSha };
}

test('#433 ① 唤醒后派单：副本基座含前置提交（前置新文件在副本里）', async () => {
  const dir = await makeRepo('wake');
  const issue = { id: '43301', title: 't', folders: ['lib'], dependsOn: ['1'] };
  try {
    // 备单：此刻就把副本建出来了（PARKED，等前置）。
    const prepared = await prepareIssue({ dir, issue, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    assert.equal(prepared.status, 'PARKED', '带依赖边的备单必须落 PARKED');
    const wt = prepared.worktree;

    // 前置合进主干（含一个只有前置才有的文件），再让唤醒闸放行本单。
    const depSha = await landDep(dir);
    await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
    const woke = await runDependsWake(dir);
    assert.deepEqual(woke.woken, ['43301'], `唤醒闸应放行本单：${JSON.stringify(woke)}`);

    const res = await dispatch(dir, issue);
    assert.equal(res.ok, true, JSON.stringify(res));
    // 判据：副本 HEAD 含前置提交，且前置那个文件真的在副本里。
    // gate: safe res.worktree 是本用例 mkdtempSync 现建仓库下的副本，depSha 来自 git rev-parse 输出，双引号包裹
    const anc = await runCommand(`git -C "${res.worktree}" merge-base --is-ancestor "${depSha}" HEAD`, { cwd: dir, timeoutMs: 60000 });
    assert.equal(anc.code, 0, `副本 HEAD 必须含前置提交 ${depSha}（回执：${res.baseNote ?? '无'}）`);
    assert.ok(existsSync(join(res.worktree, 'dep.txt')), '前置那个新文件必须出现在副本里');
    // 基座 sha 的读取方：回执要说出来（以前 worktreeBaseSha 只写不读）。
    assert.match(String(res.baseNote ?? ''), /重置/, `回执应说明基座已重置：${JSON.stringify(res.baseNote)}`);
  } finally {
    // 清理交给系统临时目录：失败也不挡其它用例
  }
});

test('#433 ② 副本里有本单自己的提交 → 拒派 BASE_STALE_DEP，且提交仍在', async () => {
  const dir = await makeRepo('own');
  const issue = { id: '43302', title: 't', folders: ['lib'] };
  try {
    const prepared = await prepareIssue({ dir, issue, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    const wt = prepared.worktree;
    // 副本里造一笔本单自己的提交。
    writeFileSync(join(wt, 'mine.txt'), 'MINE\n');
    await git(wt, 'add -A');
    await git(wt, '-c user.name=t -c user.email=t@t commit -q -m "my own work"');
    const ownSha = await git(wt, 'rev-parse HEAD');
    // 台账：本单在等前置，前置已在主干上落地（那笔提交不在副本里）。
    const depSha = await landDep(dir);
    await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
    await upsertIssue(dir, { id: '43302', dependsOn: ['1'], status: 'READY' });

    const made = await ensureWorktree(dir, '43302', runCommand, { reuseIfExists: true });
    assert.equal(made.ok, false, '基座落后前置时不许照旧复用');
    assert.equal(made.code, 'BASE_STALE_DEP', made.reason);
    assert.match(made.reason, /#1/, '回执要点名是哪个前置');
    assert.match(made.reason, new RegExp(depSha.slice(0, 8)), '回执要点名哪个 mergeCommit 不在基座里');
    // 人家的活一个字都不许丢。
    assert.equal(await git(wt, 'rev-parse HEAD'), ownSha, '副本里的本单提交必须原样还在');
    assert.ok(existsSync(join(wt, 'mine.txt')));
  } finally {
    // 同上
  }
});

test('#433 ③ 前置 DONE 但没 mergeCommit → 拒派 BASE_STALE_UNVERIFIED', async () => {
  const dir = await makeRepo('unverified');
  const issue = { id: '43303', title: 't', folders: ['lib'] };
  try {
    const prepared = await prepareIssue({ dir, issue, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE' });
    await upsertIssue(dir, { id: '43303', dependsOn: ['1'], status: 'READY' });

    const made = await ensureWorktree(dir, '43303', runCommand, { reuseIfExists: true });
    assert.equal(made.ok, false, '判不了不许放行（fail-closed）');
    assert.equal(made.code, 'BASE_STALE_UNVERIFIED', made.reason);
    assert.match(made.reason, /mergeCommit/, '回执要点名缺的是哪个字段');
  } finally {
    // 同上
  }
});

test('#433 ④ 无依赖边的单行为不变：复用同一副本、不重建、不多跑 git', async () => {
  const dir = await makeRepo('nodeps');
  const issue = { id: '43304', title: 't', folders: ['lib'] };
  try {
    const first = await prepareIssue({ dir, issue, runCommand });
    assert.equal(first.ok, true, JSON.stringify(first));
    // `gitSpawnCountNow` 只统计 lib 内部几个记忆化辅助函数发出的 git，ensureWorktree 自己那几条它数不到
    // （一直是 0，这条断言以前等于什么都没断言）。这里在 runCommand 出口处数，才是复用这条路真跑了几条。
    let gitCalls = 0;
    const counting = async (cmd, opts) => { gitCalls += 1; return runCommand(cmd, opts); };
    const again = await ensureWorktree(dir, '43304', counting, { reuseIfExists: true });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.worktree, first.worktree, '必须是同一份副本（不重建）');
    assert.equal(again.branchCreated, undefined, '无依赖单不该出现「分支新建」');
    // 复用这条路的 git 调用是**固定常数**，与依赖条数无关：两次盘上探针（is-inside-work-tree + 当前分支）
    // + `#445` 的基座新鲜度两问（主干 rev-parse HEAD + rev-list --left-right --count）= 4 次。
    // 门控在这里：只要它开始随依赖条数增长（回到「每条前置各问几遍」那种写法）就会超。
    assert.ok(gitCalls <= 4, `复用一次最多 4 个 git 子进程（探针 2 + 基座新鲜度 2），本次 ${gitCalls} 次`);
  } finally {
    // 同上
  }
});

test('#433 ⑤ 台账被清成「无依赖」也改不了判据：wokeDeps 作废 + 前置 mergeCommit 被抹 → 仍判得住', async () => {
  const dir = await makeRepo('wipe');
  const issue = { id: '43305', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  // 前置合进主干 → 唤醒：唤醒那一刻把「凭 #1 的哪个提交」写进副本自己的基座记录。
  const depSha = await landDep(dir);
  await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
  assert.deepEqual((await runDependsWake(dir)).woken, ['43305']);
  // 审校实测的那条路：前置被远端重开 → 行上的 `mergeCommit` 抹成 undefined；本单再改一次状态 → `wokeDeps` 作废。
  await upsertIssue(dir, { id: '1', mergeCommit: undefined });
  await upsertIssue(dir, { id: '43305', status: 'FAILED' });
  await upsertIssue(dir, { id: '43305', status: 'READY' });
  const rows = (await loadIssues(dir)).issues;
  const mine = rows.find((row) => String(row.id) === '43305');
  assert.equal(mine.wokeDeps, undefined, '状态一变 wokeDeps 就作废（台账既定口径，本用例不打算改它）');
  assert.ok(!Array.isArray(mine.dependsOn) || mine.dependsOn.length === 0, '唤醒即清边');
  assert.equal(rows.find((row) => String(row.id) === '1').mergeCommit, undefined, '前置行也被抹成 undefined');

  const res = await dispatch(dir, { ...issue, dependsOn: [] });
  // 两条合法出路：拒派，或把副本重置到含前置的树。**唯一不许的是静默复用旧副本**。
  if (res.ok) {
    assert.ok(existsSync(join(res.worktree, 'dep.txt')), `静默复用了旧基座（回执：${JSON.stringify(res)}）`);
    assert.match(String(res.baseNote ?? ''), /重置/, `重置时要说明基座：${JSON.stringify(res.baseNote)}`);
  } else {
    assert.match(String(res.code ?? ''), /^BASE_STALE_/, `拒派也只许是 BASE_STALE_*：${JSON.stringify(res)}`);
  }
  assert.equal(await git(wt, 'rev-parse --abbrev-ref HEAD'), 'issue-43305', '不许换分支、不许换路径');
});

test('#433 ⑥ 前置的提交连最新基座里都没有（远端重开 / 改写历史）→ 拒派 BASE_STALE_DEP', async () => {
  const dir = await makeRepo('gone');
  const issue = { id: '43306', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  const baseSha = await git(dir, 'rev-parse HEAD');
  const depSha = await landDep(dir);
  await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
  assert.deepEqual((await runDependsWake(dir)).woken, ['43306']);
  // 主干退回前置之前 = 「那笔工作已经不在主干上了」，台账里的 mergeCommit 也抹掉。
  await git(dir, `reset --hard ${baseSha}`);
  await upsertIssue(dir, { id: '1', mergeCommit: undefined });

  const made = await ensureWorktree(dir, '43306', runCommand, { reuseIfExists: true });
  assert.equal(made.ok, false, '重置也补不齐前置时不许放行');
  assert.equal(made.code, 'BASE_STALE_DEP', made.reason);
  assert.match(made.reason, /重置也补不齐/, `回执要说清重置为什么没用：${made.reason}`);
  // 补不齐的边必须留在基座记录里（#435 ⑧ 的反面）：清掉它等于下次派单再不拦。
  assert.deepEqual(readWorktreeBase(wt).deps.map((dep) => dep.id), ['1'], '没进基座的边不许 prune');
  assert.equal(await git(wt, 'rev-parse HEAD'), baseSha, '不许白挪副本');
});

test('#438 ⑦ 静默换树要告诉写者：正文带基座移动通告，没移动过就不带', async () => {
  const dir = await makeRepo('notice');
  const issue = { id: '43807', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const { depSha } = await seedWoke(dir, issue);

  const seen = [];
  const res = await dispatch(dir, issue, { seen });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(seen.length, 1, '派单要起一个会话');
  const prompt = seen[0];
  // 静默换树 = 写者下一轮照着记忆里的行号去改一个已经变了的文件：通告必须进正文，不能只进回执。
  assert.match(prompt, /环境通告/, `投给写者的正文必须带基座移动通告：${prompt}`);
  assert.ok(prompt.includes(depSha.slice(0, 10)), `通告要点名移动到哪个基座（${depSha.slice(0, 10)}）：${prompt}`);
  assert.match(prompt, /不是新任务/, `通告必须点明它不是新指令：${prompt}`);
  assert.match(prompt, /上一轮读到的文件可能已经变了/, `通告要写清「文件可能已变，以当前工作区为准」：${prompt}`);
  assert.ok(prompt.indexOf('接着干') < prompt.indexOf('环境通告'), '通告排在 outgoing 之后（先说这单要干什么）');

  // 反证的另一半：没移动过基座的派单不许带通告，否则写者每次都以为环境变了。
  const seenPlain = [];
  const plain = await dispatch(dir, { id: '43808', title: 't2', folders: ['lib'] }, { seen: seenPlain });
  assert.equal(plain.ok, true, JSON.stringify(plain));
  assert.doesNotMatch(seenPlain.join('\n'), /环境通告/, '没重置过就不许出现通告');
});

test('#438 ⑧ 副本缺前置 + 工作区有未提交文件 → 拒派 WORKTREE_DIRTY，文件仍在、HEAD 未动', async () => {
  const dir = await makeRepo('dirty');
  const issue = { id: '43809', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const { wt } = await seedWoke(dir, issue);
  const headSha = await git(wt, 'rev-parse HEAD');
  // 「只 add 不 commit」：工作区非空，但 `rev-list --count <基座>..HEAD` 仍是 0 —— 精确落在「有脏文件」这条终态上，
  // 不会先被「有本单自己的提交」那条判据吃掉。
  writeFileSync(join(wt, 'wip.txt'), 'WIP 未提交\n');
  await git(wt, 'add wip.txt');

  const res = await dispatch(dir, issue);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'WORKTREE_DIRTY', res.reason);
  // 不能只断言拒派码：拒派时不许顺手清掉人的未提交改动，也不许挪 HEAD。
  assert.equal(readFileSync(join(wt, 'wip.txt'), 'utf8'), 'WIP 未提交\n', '拒派不许动那个未提交的文件');
  assert.equal(await git(wt, 'rev-parse HEAD'), headSha, '拒派不许挪 HEAD');
  assert.ok(!existsSync(join(wt, 'dep.txt')), '脏的时候不许顺手 reset（那等于把人的改动清了）');
});

test('#438 ⑨ 重置到最新基座失败 → 拒派 WORKTREE_FAILED，副本一动不动、不起会话', async () => {
  const dir = await makeRepo('resetfail');
  const issue = { id: '43810', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const { wt } = await seedWoke(dir, issue);
  const headSha = await git(wt, 'rev-parse HEAD');
  // 只让「重置到最新基座」那条 git 命令失败，其余 git 照常：造出「基线判对了、话也说对了，只是重置本身没成功」这个终态。
  const failing = (cmd, opts) => (String(cmd).includes('reset --hard')
    ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: 造出来的重置失败' })
    : runCommand(cmd, opts));

  const seen = [];
  const res = await dispatch(dir, issue, { seen, run: failing });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.code, 'WORKTREE_FAILED', res.reason);
  assert.match(res.reason, /重置/, `回执要说清是重置那一步失败：${res.reason}`);
  assert.equal(seen.length, 0, '拒派就不许起会话');
  assert.equal(await git(wt, 'rev-parse HEAD'), headSha, '重置失败不许留下半个现场');
  assert.ok(!existsSync(join(wt, 'dep.txt')), '失败时副本仍是旧基座（没被挪到半路）');
});
test('#435 ⑦ 会话续跑（mode=reuse）同样过基座闸：前置不在旧副本里 → 拒派，一个字都不投', async () => {
  const dir = await makeRepo('reuse-stale');
  const id = '43507';
  const childId = 'cs-435-live-1';
  try {
    const wt = await seedReuse(dir, id, childId);
    // 副本里放着本单自己的提交：闸只能拒，不能悄悄重置（重置会丢活，② 已单独覆盖那条路）。
    writeFileSync(join(wt, 'mine.txt'), 'MINE\n');
    await git(wt, 'add -A');
    await git(wt, '-c user.name=t -c user.email=t@t commit -q -m "my own work"');
    // 前置在副本建好之后才落地主干 —— 续跑时副本这一棵树里没有它。
    const depSha = await landDep(dir);
    await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
    await upsertIssue(dir, { id, dependsOn: ['1'] });

    const executor = fakeExec('alive');
    const res = await dispatch(dir, { id, title: 't', folders: ['lib'] }, executor);
    assert.equal(res.ok, false, `续跑绕过了基座闸，指令投到了缺前置的旧副本：${JSON.stringify(res)}`);
    assert.match(String(res.code ?? ''), /^BASE_STALE_/, `拒派也只许是 BASE_STALE_*：${JSON.stringify(res)}`);
    assert.equal(executor.calls.send, 0, '闸拦下时一个字都不许投给子会话');
    assert.ok(existsSync(join(wt, 'mine.txt')), '拒绝时不许动副本里的活');
  } finally {
    clearMarks();
  }
});

test('#435 ⑧ 前置已进基座历史 → 记录里的那条 deps 边被清掉，不再永久要求那笔提交', async () => {
  const dir = await makeRepo('prune');
  const issue = { id: '43508', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  const depSha = await landDep(dir);
  await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
  assert.deepEqual((await runDependsWake(dir)).woken, ['43508']);
  assert.deepEqual(readWorktreeBase(wt).deps.map((dep) => dep.id), ['1'], '唤醒那一刻要把前置记进基座记录');

  // 通关一次：探针已证明那笔提交就在副本 HEAD 里（必要时先把副本重置到含它的树）→ 该边已落到树上，记录里不该再拖着它。
  const made = await ensureWorktree(dir, '43508', runCommand, { reuseIfExists: true });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.deepEqual(readWorktreeBase(wt).deps, [], '已在基座历史里的边必须 prune 掉（否则每次派单都永久 BASE_STALE_DEP）');

  // 台账把前置忘干净（改状态作废 wokeDeps + 抹 mergeCommit）之后，闸也不会再拿一笔已进过基座的提交拦人。
  await upsertIssue(dir, { id: '1', mergeCommit: undefined });
  await upsertIssue(dir, { id: '43508', status: 'FAILED' });
  await upsertIssue(dir, { id: '43508', status: 'READY' });
  const again = await ensureWorktree(dir, '43508', runCommand, { reuseIfExists: true });
  assert.equal(again.ok, true, `已落过树的边不该再拦：${JSON.stringify(again)}`);
  assert.ok(existsSync(join(wt, 'dep.txt')), '副本里前置的文件必须在');
});

test('#435 ⑨ 重置只 prune 探针证过的边：在旧 HEAD 里、新基座里没有的边必须留下', async () => {
  const dir = await makeRepo('keep-edge');
  const c0 = await git(dir, 'rev-parse HEAD');
  // 前置 #1 在副本建好**之前**就合进主干 —— 副本 HEAD 含它，探针在 HEAD 上验得过。
  await landDep(dir, 'dep1.txt');
  const dep1Sha = await git(dir, 'rev-parse HEAD');
  await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: dep1Sha });
  const prepared = await prepareIssue({ dir, issue: { id: '43509', title: 't', folders: ['lib'], dependsOn: ['1'] }, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  assert.deepEqual((await runDependsWake(dir)).woken, ['43509']);
  assert.deepEqual(readWorktreeBase(wt).deps.map((dep) => dep.id), ['1'], '唤醒那一刻把前置记进基座记录');
  assert.equal(await git(wt, 'rev-parse HEAD'), dep1Sha, '副本此刻含前置 #1（它在旧 HEAD 里）');

  // 主干被改写：#1 那笔不在新基座上了（从 c0 重做另一笔工作），台账再给本单追加一条前置边 #2。
  await git(dir, `reset --hard ${c0}`);
  await landDep(dir, 'dep2.txt');
  const tipSha = await git(dir, 'rev-parse HEAD');
  await upsertIssue(dir, { id: '2', title: 'dep', status: 'DONE', mergeCommit: tipSha });
  await upsertIssue(dir, { id: '43509', dependsOn: ['2'] });

  // 走到「有本单自己的提交就不重置」之外的那条路：缺 #2、副本干净、无本单提交 → 重置到最新基座。
  const made = await ensureWorktree(dir, '43509', runCommand, { reuseIfExists: true });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(await git(wt, 'rev-parse HEAD'), tipSha, '副本应重置到最新基座');
  assert.ok(existsSync(join(wt, 'dep2.txt')), '前置 #2 的文件必须在');
  // 判据：探针只在 tip 里证过 #2；#1 的提交既离开旧 HEAD 了、也不在新基座里 → 这条边必须留在基座记录里。
  // 红证：把 `resolved` 改回 `deps.list.map(...)` 整批 prune → 这里变成 []（闸的凭据被删，下次派单再不拦）。
  assert.deepEqual(readWorktreeBase(wt).deps, [{ id: '1', mergeCommit: dep1Sha }],
    '没在新基座里验过的边不许 prune');
});

test('#441 ⑩ set 登记写者时基座被重置 → 回执正文带通告，没移动过就不带', async () => {
  const dir = await makeRepo('set-notice');
  const id = '44110';
  const issue = { id, title: 't', folders: ['lib'], dependsOn: ['1'] };
  const { wt, depSha } = await seedWoke(dir, issue);
  const deps = {
    runCommand,
    resolveIssueDir: (d) => d,
    trackConcertoChild: () => {},
    executorFor: () => ({ liveness: async () => 'alive' }),
  };
  try {
    // #191 的口径：set 不替外部会话造登记 —— 夹具按「派单已经起过这个会话」先登记。
    const childId = 'cs-441-base-1';
    markChild(childId, { role: 'worker', parentId: 'p-1', label: `issue:${id}`, issue: id, repo: dir });
    const res = await setAction({ deps, args: { id, childId }, exec: { agent: { id: 'lead' } }, dir });
    assert.equal(res.ok, undefined, JSON.stringify(res));
    // 断言的是**回执正文**（人看得见的位置）：只断言返回对象字段就是 #440 漏掉的那一步。
    assert.match(String(res.report ?? ''), /重置/, `set 回执正文必须说明基座被重置：${res.report}`);
    assert.ok(String(res.report ?? '').includes(depSha.slice(0, 10)), `通告要点名重置到哪个基座：${res.report}`);
    assert.ok(existsSync(join(wt, 'dep.txt')), 'set 复用副本时基座真被重置到含前置的树');

    // 反面：没移动过基座的登记一个字都不许带（通告不是常驻噪音）。
    const prepared = await prepareIssue({ dir, issue: { id: '44111', title: 't2', folders: ['lib'] }, runCommand });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    markChild('cs-441-plain-2', { role: 'worker', parentId: 'p-1', label: 'issue:44111', issue: '44111', repo: dir });
    const plain = await setAction({ deps, args: { id: '44111', childId: 'cs-441-plain-2' }, exec: { agent: { id: 'lead' } }, dir });
    assert.equal(plain.ok, undefined, JSON.stringify(plain));
    assert.doesNotMatch(String(plain.report ?? ''), /重置/, `没重置过就不许出现通告：${plain.report}`);
  } finally {
    clearMarks();
  }
});

test('#440 ① 通告的「从哪」是重置前实测的 HEAD，不是基座记录里那棵树', async () => {
  const dir = await makeRepo('from-head');
  const issue = { id: '44001', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const { wt, depSha } = await seedWoke(dir, issue);
  const realHead = await git(wt, 'rev-parse HEAD');
  assert.notEqual(realHead, depSha, '副本此刻站在前置之前的那棵树上');
  // 让记录说谎：记成前置那笔。副本实际还在 c0 上 —— 记录只说「上次记的是哪笔」，不保证副本没被挪过。
  writeWorktreeBase(wt, { baseSha: depSha, deps: [{ id: '1', mergeCommit: depSha }] });

  const seen = [];
  const res = await dispatch(dir, issue, { seen });
  assert.equal(res.ok, true, JSON.stringify(res));
  const prompt = String(seen[0] ?? '');
  assert.ok(prompt.includes(`从 ${realHead.slice(0, 10)} 重置到 ${depSha.slice(0, 10)}`),
    `通告里的「从哪」必须是这次实际用的那笔提交（${realHead.slice(0, 10)}）：${prompt}`);
  // 红证：`fromSha` 改回 `deps.base` → 变成「从 c1 重置到 c1」，本条红。
});

test('#440 ② bindExisting（手动登记写者那条路）换了树，回执必须带 baseNote', async () => {
  const dir = await makeRepo('bind-note');
  const issue = { id: '44002', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const { wt, depSha } = await seedWoke(dir, issue);
  try {
    const res = await bindExisting({
      repoDir: dir, repoIdentity: dir, issueId: '44002', sessionId: 'cs-440-bind-1', runCommand,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    // 这条路不投任何正文（bind 只登记身份 + 写台账），换树这层信息只能靠回执带出去。
    // 红证：删掉 bindExisting 回执里 `...(made.baseNote ? { baseNote } : {})` 那一行 → 这里 undefined。
    assert.match(String(res.baseNote ?? ''), /基座落后前置 #1/, JSON.stringify(res));
    assert.equal(await git(wt, 'rev-parse HEAD'), depSha, '这条路上确实换过树（不是空通告）');
  } finally {
    clearMarks();
  }
});

test('#440 ③ 打回任务书不再外泄 `<副本>` 占位符字面量', () => {
  const noWt = buildBouncePrompt({ kind: 'review', issueId: '7', report: '没通过' });
  assert.ok(!noWt.includes('<副本>'), `没有副本路径时不许写占位符出去：${noWt}`);
  assert.match(noWt, /git status --porcelain/, '没有路径也要给出可跑的命令');
  const withWt = buildBouncePrompt({ kind: 'review', issueId: '7', worktree: 'D:/wt/issue-7', report: '没通过' });
  assert.ok(withWt.includes('-C "D:/wt/issue-7" status --porcelain'), `有真路径就该写真路径：${withWt}`);
  assert.ok(!withWt.includes('<副本>'));
  // 红证：还原成 `"${wt || '<副本>'}"` → 第一条断言红。
});

test('#440 ④ 续跑（同一条会话追加）也拼通告；reviewer/auditor 的新会话不拼', async () => {
  // 纯函数这一侧：只有「有过上一轮」的会话才该收到通告，只读元角色的新会话没有上一轮。
  assert.equal(baseShiftNoticeForNewSession('reviewer', '基座落后前置 #1'), '');
  assert.equal(baseShiftNoticeForNewSession('auditor', '基座落后前置 #1'), '');
  assert.match(baseShiftNoticeForNewSession('worker', '基座落后前置 #1'), /环境通告/);
  assert.equal(baseShiftNoticeForNewSession('worker', ''), '', '没移动过基座就不许出现通告');

  const dir = await makeRepo('reuse-notice');
  const id = '44003';
  const childId = 'cs-440-reuse-1';
  try {
    const wt = await seedReuse(dir, id, childId);
    // 前置在副本建好之后才落地主干：续跑时副本这一棵树里没有它 → 需要换树。
    const depSha = await landDep(dir);
    await upsertIssue(dir, { id: '1', title: 'dep', status: 'DONE', mergeCommit: depSha });
    await upsertIssue(dir, { id, dependsOn: ['1'] });

    const executor = fakeExec('alive');
    const res = await dispatch(dir, { id, title: 't', folders: ['lib'] }, executor);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(executor.calls.send, 1, '续跑是往同一条会话追加一条消息');
    const sent = executor.calls.sent.join('\n');
    // 红证：把 sendExisting 里 `baseShiftNotice(baseNote)` 那段去掉 → 这里一个字都没有（正是 #438 漏的那条路）。
    assert.match(sent, /环境通告/, `续跑换过树也必须说：${sent}`);
    assert.ok(sent.includes(depSha.slice(0, 10)), `通告要点名新基座：${sent}`);
    assert.equal(await git(wt, 'rev-parse HEAD'), depSha);
  } finally {
    clearMarks();
  }
});

test('#445 ⑪ main 前进后复用副本：干净且无本单提交 → 重置到新基座，正文带通告', async () => {
  const dir = await makeRepo('main-ahead');
  const issue = { id: '44511', title: 't', folders: ['lib'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  const oldHead = await git(wt, 'rev-parse HEAD');
  // 单子自己等了一次人工合并（#443）：主干前进了一笔，而本单**没有任何依赖边** ——
  // 旧闸只比 dependsOn 边的 mergeCommit，这条现实里最常见的漂移它一点都看不见。
  const newHead = await landDep(dir, 'main-ahead.txt');

  const seen = [];
  const res = await dispatch(dir, issue, { seen });
  assert.equal(res.ok, true, JSON.stringify(res));
  const nowHead = await git(wt, 'rev-parse HEAD');
  assert.notEqual(nowHead, oldHead, `副本仍停在旧基座 ${oldHead.slice(0, 10)}（主干已到 ${newHead.slice(0, 10)}）`);
  assert.equal(nowHead, newHead, '复用副本必须重置到主干最新提交');
  assert.ok(existsSync(join(wt, 'main-ahead.txt')), '主干上的新文件必须出现在副本里');
  // 回执与正文都要说：回执是 `baseNote`/`worktreeBaseSha`，正文是那句「环境通告」（#438 的拼接点）。
  assert.match(String(res.baseNote ?? ''), /重置/, `回执应说明基座被重置：${JSON.stringify(res.baseNote)}`);
  // 换了树就要让下游知道「讲哪一段通告」：判据是字段，不是文案前缀。
  assert.equal(res.baseShift, 'moved', `真重置过就必须是 moved（下游按它选通告，不按措辞猜）：${JSON.stringify(res)}`);
  assert.equal(res.worktreeBaseSha, newHead, '回执要说出重建到了哪一笔，不是只让人去 git 里猜');
  // 回执正文那一行是 `copyBaseText(result)` 拼的：字段有了但没进回执等于没说。
  assert.ok(copyBaseText(res).includes(`重置到 ${newHead.slice(0, 10)}`),
    `复用回执必须点明重建到哪一笔：${copyBaseText(res)}`);
  const prompt = seen.join('\n');
  assert.match(prompt, /环境通告/, `投给写者的正文必须带基座移动通告：${prompt}`);
  assert.ok(prompt.includes(oldHead.slice(0, 10)) && prompt.includes(newHead.slice(0, 10)),
    `通告要点名「从哪到哪」（${oldHead.slice(0, 10)} → ${newHead.slice(0, 10)}）：${prompt}`);
  // 抬头也要对：换过树讲「移动了」那段，不许讲「没重建」那段（两段告警的是相反的事）。
  assert.match(prompt, /副本基座移动了/, `换过树要讲「移动了」那一段：${prompt}`);
  assert.doesNotMatch(prompt, /副本基座没有重建/, `换过树就不许讲「没重建」：${prompt}`);
});

test('#445 ⑫ main 前进但副本里有本单自己的提交 → 不重置，正文里明说没重建', async () => {
  const dir = await makeRepo('main-ahead-own');
  const issue = { id: '44512', title: 't', folders: ['lib'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  writeFileSync(join(wt, 'mine.txt'), 'MINE\n');
  await git(wt, 'add -A');
  await git(wt, '-c user.name=t -c user.email=t@t commit -q -m "my own work"');
  const ownSha = await git(wt, 'rev-parse HEAD');
  const newHead = await landDep(dir, 'main-ahead.txt');

  const seen = [];
  const res = await dispatch(dir, issue, { seen });
  assert.equal(res.ok, true, `自己有提交时不该拒派（#435：不替人重置，但也别拦着它接着干）：${JSON.stringify(res)}`);
  assert.equal(await git(wt, 'rev-parse HEAD'), ownSha, '本单的提交必须原样还在（不许自动重置）');
  assert.ok(existsSync(join(wt, 'mine.txt')), '本单的文件必须原样还在');
  assert.ok(!existsSync(join(wt, 'main-ahead.txt')), '没重建就不该混进主干的新文件');
  // 回执同样不许沉默：写者拿到「工作树 …」一句会以为自己在最新主干上。
  assert.match(String(res.baseNote ?? ''), /没有重建/, `回执应明说没重建：${JSON.stringify(res.baseNote)}`);
  assert.match(copyBaseText(res), /没有重建/, `回执正文必须带这句：${copyBaseText(res)}`);
  assert.equal(res.baseShift, 'kept', `没重置必须是 kept（这是下游选哪段通告的唯一判据）：${JSON.stringify(res)}`);
  const prompt = seen.join('\n');
  // 断抬头**字面量**，不断「没有重建」四个字：#445 审校实测，只断 /没有重建/ 时把分支条件改坏照样 pass
  // （`baseNote` 正文自己也含这四个字 —— 那是零覆盖的假绿）。
  assert.match(prompt, /副本基座没有重建/, `没换树就必须明说「没有重建」（否则写者以为自己在最新主干上）：${prompt}`);
  assert.doesNotMatch(prompt, /基座移动了/, `树一个字都没动，就不许说「移动了」（写者会白重读一遍）：${prompt}`);
  assert.ok(prompt.includes(newHead.slice(0, 10)), `通告要点名主干已经到哪一笔：${prompt}`);
});

test('#445 ⑬ main 前进 + 副本有未提交改动 → 拒派 WORKTREE_DIRTY，改动仍在、HEAD 未动', async () => {
  const dir = await makeRepo('main-ahead-dirty');
  const issue = { id: '44513', title: 't', folders: ['lib'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  const headSha = await git(wt, 'rev-parse HEAD');
  writeFileSync(join(wt, 'wip.txt'), 'WIP 未提交\n');
  const newHead = await landDep(dir, 'main-ahead.txt');

  const seen = [];
  const res = await dispatch(dir, issue, { seen });
  assert.equal(res.ok, false, `带脏文件时不许静默挪树：${JSON.stringify(res)}`);
  assert.equal(res.code, 'WORKTREE_DIRTY', res.reason);
  assert.equal(seen.length, 0, '拒派就不许起会话');
  assert.equal(readFileSync(join(wt, 'wip.txt'), 'utf8'), 'WIP 未提交\n', '拒派不许动那个未提交的文件');
  assert.equal(await git(wt, 'rev-parse HEAD'), headSha, '拒派不许挪 HEAD');
  assert.ok(!existsSync(join(wt, 'main-ahead.txt')), '拒派不许顺手 reset');
  assert.match(String(res.reason ?? ''), new RegExp(newHead.slice(0, 8)), '回执要点名主干已经到哪一笔');
});

test('#445 ⑭ 有本单提交时通告不许承诺「commit 后重派会自动重置」（照做永远不生效）', async () => {
  const dir = await makeRepo('kept-truthful');
  const issue = { id: '44514', title: 't', folders: ['lib'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  writeFileSync(join(wt, 'mine.txt'), 'MINE\n');
  await git(wt, 'add -A');
  await git(wt, '-c user.name=t -c user.email=t@t commit -q -m "my own work"');
  const newHead = await landDep(dir, 'main-ahead.txt');

  const seen = [];
  const res = await dispatch(dir, issue, { seen });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.baseShift, 'kept', `有本单自己的提交就必须 kept：${JSON.stringify(res)}`);
  const prompt = seen.join('\n');
  // 机制事实：`own ≥ 1` 时 `baseDriftCheck` 先返回 `kept`，重置那一支根本不可达 ——
  // 「commit（或 stash）后重派，那时会自动把副本重置到最新基座」所以是假话，而这段通告是当指令发给写者的。
  // #449：kept 的前提是工作区干净（`baseDriftCheck` 先判 status），`stash -u` 在这里收不到任何东西 ——
  // 照做只会白跑一轮。所以 kept 档位只给 merge/rebase，stash 那条断言因此翻成反向。
  // 红证：把 `catchUpBaseText` 的措辞改回那句 → 下面三条 doesNotMatch 全红（⑮ 仍绿：脏工作区那条路上 stash 是真出口）。
  assert.doesNotMatch(prompt, /commit[^。\n]*重置/, `不许承诺 commit 会带来重置（own≥1 永远不重置）：${prompt}`);
  assert.doesNotMatch(prompt, /commit[^。\n]*重派/, `不许再把「commit 后重派」当出口：${prompt}`);
  // 正向：真能动的出口必须在，否则写者只能抱着旧树硬改。
  // 且那条 merge 的目标必须是**判据实际用的那一笔**（`decideBranchBase` 算出的 tip）：写死 `origin/main`
  // 在非 prMode 下与判据不同源（本地 main 可落后 origin/main），在没有远端的仓里干脆 `not something we can merge`。
  assert.ok(prompt.includes(`merge ${newHead}`), `merge 的目标必须是判据用的那一笔 ${newHead.slice(0, 10)}：${prompt}`);
  assert.doesNotMatch(prompt, /origin\//, `不许把远端/分支名写死进命令（判据取的是本地 HEAD）：${prompt}`);
  assert.doesNotMatch(prompt, /stash/, `kept 下工作区必干净，不许再给 stash 这条收不到东西的出口：${prompt}`);
});

test('#445 ⑰ 通告给的 merge 那条出口也真能跑：照正文里的命令执行 → 主干文件进副本', async () => {
  const dir = await makeRepo('merge-catchup');
  const issue = { id: '44517', title: 't', folders: ['lib'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  writeFileSync(join(wt, 'mine.txt'), 'MINE\n');
  await git(wt, 'add -A');
  await git(wt, '-c user.name=t -c user.email=t@t commit -q -m "my own work"');
  await landDep(dir, 'main-ahead.txt');
  // merge 要造提交，用例侧先给仓库配好身份（真实环境里有没有身份不是这条判据要看的东西）。
  await git(wt, 'config user.name t');
  await git(wt, 'config user.email t@t');

  const seen = [];
  const res = await dispatch(dir, issue, { seen });
  assert.equal(res.baseShift, 'kept', JSON.stringify(res));
  // 命令从**投给写者的正文**里取：断言的是「照通告做真能成」，不是「代码里有个函数返回了这句话」。
  // 投给会话的正文里不带 `-C "<副本>"`（写者的 cwd 就是副本），所以这里在自己的 cwd 里执行它。
  // gate: safe 正文是本用例 mkdtempSync 现建仓库下派单拼出的文本；取出的只有命令前缀与 40 位 sha
  const line = /git (?:-C "[^"]+" )?merge ([0-9a-f]{40})/.exec(seen.join('\n'));
  assert.ok(line, `正文里必须有一条能粘的 merge 命令：${seen.join('\n')}`);
  const r = await runCommand(line[0], { cwd: wt, timeoutMs: 60000 });
  assert.equal(r.code, 0, `照通告执行必须成功（${line[0]}）：${r.stderr || r.stdout}`);
  assert.ok(existsSync(join(wt, 'main-ahead.txt')), 'merge 之后主干的新文件必须进副本');
  assert.ok(existsSync(join(wt, 'mine.txt')), '本单自己的文件必须还在（通告说的是「不丢自己的提交」）');
});

test('#445 ⑮ 通告给的那条出口真能跑：stash 后重派 → moved，HEAD 到新主干，改动回得来', async () => {
  const dir = await makeRepo('stash-catchup');
  const issue = { id: '44515', title: 't', folders: ['lib'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  writeFileSync(join(wt, 'wip.txt'), 'WIP\n');
  const newHead = await landDep(dir, 'main-ahead.txt');

  const blocked = await dispatch(dir, issue);
  assert.equal(blocked.code, 'WORKTREE_DIRTY', `脏工作区先拒派：${JSON.stringify(blocked)}`);
  assert.match(String(blocked.reason ?? ''), /stash -u/, '拒派回执必须给出真能跑的那条出口（-u 不能省）');
  // 照回执做：`-u` 是必须的 —— 只写新文件时默认 `git stash` 不收未跟踪文件，做完仍是 WORKTREE_DIRTY。
  await git(wt, '-c user.name=t -c user.email=t@t stash -u');
  const seen = [];
  const res = await dispatch(dir, issue, { seen });
  assert.equal(res.ok, true, JSON.stringify(res));
  // 这就是「通告给的步骤真的可达」：stash 后副本零提交 → 重派走 `reset --hard`，不是一个空的承诺。
  assert.equal(res.baseShift, 'moved', `stash 后重派必须真重置：${JSON.stringify(res)}`);
  assert.equal(await git(wt, 'rev-parse HEAD'), newHead, '副本 HEAD 必须到新主干');
  assert.ok(existsSync(join(wt, 'main-ahead.txt')), '主干的新文件要进副本');
  await git(wt, 'stash pop');
  // 内容不断行尾（Windows 上 core.autocrlf 会把 \n 换成 \r\n）—— 断的是「改动回来了」这件事。
  assert.match(readFileSync(join(wt, 'wip.txt'), 'utf8'), /WIP/, 'stash pop 之后手头的改动必须回来');
});

test('#445 ⑯ 判不了「副本落后没落后」→ 拒派 BASE_STALE_UNVERIFIED，不静默复用旧树', async () => {
  const dir = await makeRepo('drift-unverified');
  const issue = { id: '44516', title: 't', folders: ['lib'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  await landDep(dir, 'main-ahead.txt');
  const seen = [];
  // 只弄坏一处 git：left-right 计数取不到 → `baseDriftCheck` 的 rev-list 出口（rev-parse 那个出口的同款守卫）。
  const run = (cmd, opts) => (/rev-list --left-right --count/.test(String(cmd))
    ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: 模拟判不了' })
    : runCommand(cmd, opts));
  const res = await dispatch(dir, issue, { run, seen });
  assert.equal(res.ok, false, `判不了就不许放行（判不了 ≠ 没问题）：${JSON.stringify(res)}`);
  assert.equal(res.code, 'BASE_STALE_UNVERIFIED', res.reason);
  assert.match(String(res.reason ?? ''), /rev-list/, `回执要说清是哪一步判不了：${res.reason}`);
  assert.equal(seen.length, 0, '判不了就不许起会话');
});

// #445 回归（CI shard 3 红）：这条闸装上之后也跑到了**审校**派单的复用路径上。审校副本的基座由
// `lib/concerto-gates-merge.js` 的 `refreshReviewBase` 另管，不归它判；而它的 fail-closed 抢在
// `commitWorktreePending` 前面早退，于是「未提交改动提交失败」被报成了「判不了基座落后没落后」——
// 两个完全不同的现场，回执指错了要人去看的东西。审校审的是实现者的树，也绝不能在这里被 reset。
// 判据：同样弄坏 rev-list（闸若还在这条路上，一定报 BASE_STALE_UNVERIFIED）→ 拒因必须仍是 commit 那件事。
test('#445 ⑱ 审校派单不判基座新鲜度：rev-list 判不了也照旧报 WORKTREE_COMMIT_FAILED', async () => {
  const dir = await makeRepo('review-no-drift');
  const issue = { id: '44518', title: 't', folders: ['lib'] };
  const w = await dispatch(dir, issue);
  assert.equal(w.ok, true, `worker 派单成功（只有它才该判基座）：${JSON.stringify(w)}`);
  // 写域内（folders:['lib']）：域外改动会被 `commitWorktreePending` 以 `COMMIT_OUT_OF_SCOPE` 拒掉，
  // 那样这条用例测的就不是基座闸了。
  mkdirSync(join(w.worktree, 'lib'), { recursive: true });
  writeFileSync(join(w.worktree, 'lib', 'f.txt'), 'WORK\n');
  // 两处 git 一起弄坏：commit 失败（该报的那件事）+ left-right 判不了（不许在审校路径上抢答的那件事）。
  const run = (cmd, opts) => {
    const s = String(cmd);
    if (/commit/.test(s)) return Promise.resolve({ code: 1, stdout: '', stderr: 'fatal: simulated commit failure' });
    if (/rev-list --left-right --count/.test(s)) return Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: 模拟判不了' });
    return runCommand(cmd, opts);
  };
  const rv = await dispatch(dir, issue, { run, role: 'reviewer' });
  assert.equal(rv.ok, false, `审校派单该被拒：${JSON.stringify(rv)}`);
  assert.equal(rv.code, 'WORKTREE_COMMIT_FAILED', `审校副本的基座不归基座新鲜度闸管：${JSON.stringify(rv)}`);
  assert.match(String(rv.reason ?? ''), /simulated commit failure/, '拒因要带上真实那件事的 git 报错');
});

// ⑲⑳ 走**无依赖边**那条路：`reuseBaseCheck` 里 `deps.list` 为空 → 直落 `baseDriftCheck`。夹具三件套
// 缺一不可 —— 无 `dependsOn`（否则依赖边先拒，一次都进不去）、主干前进（否则 `behind===0` 早退）、
// 副本干净（否则先撞 WORKTREE_DIRTY）。红证：把 `baseDriftCheck` 首行改成
// `return { ok:true, worktreeBaseSha: String(base ?? '').trim() }` → 这两条必须变红。
test('#449 ⑲ 判不出主干 tip（rev-parse HEAD 取空，走 baseDriftCheck）→ 拒 BASE_STALE_UNVERIFIED，副本不动', async () => {
  const dir = await makeRepo('449-tip-drift');
  const issue = { id: '44901', title: 't', folders: ['lib'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  const headSha = await git(wt, 'rev-parse HEAD');
  await landDep(dir, 'main-ahead.txt');
  // `decideBranchBase` 非 prMode 那条探的是主工作树 HEAD（`git rev-parse HEAD`，cwd=dir，不带 -C）。
  const failing = (cmd, opts) => (String(cmd).trim() === 'git rev-parse HEAD'
    ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: 造出来的 rev-parse 失败' })
    : runCommand(cmd, opts));

  const seen = [];
  const res = await dispatch(dir, issue, { seen, run: failing });
  assert.equal(res.ok, false, `取不到主干 tip 却放行了：${JSON.stringify(res)}`);
  assert.equal(res.code, 'BASE_STALE_UNVERIFIED', res.reason);
  // 断的是 `baseDriftCheck` 自己那句（`:835`），不是 rev-list 那句：换个夹具就换了个出口，回执也得对得上。
  assert.match(res.reason, /取不到主干最新提交/, `回执要点名是哪一步判不了：${res.reason}`);
  assert.equal(seen.length, 0, '判不了就不许起会话');
  assert.equal(await git(wt, 'rev-parse HEAD'), headSha, '判不了不许挪 HEAD');
  assert.ok(!existsSync(join(wt, 'main-ahead.txt')), '判不了不许顺手 reset（那等于赌副本跟得上主干）');
});

test('#449 ⑳ 判不出副本工作区干不干净（status 跑不动，走 baseDriftCheck）→ 拒 BASE_STALE_UNVERIFIED，不重置', async () => {
  const dir = await makeRepo('449-status-drift');
  const issue = { id: '44902', title: 't', folders: ['lib'] };
  const prepared = await prepareIssue({ dir, issue, runCommand });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const wt = prepared.worktree;
  const headSha = await git(wt, 'rev-parse HEAD');
  await landDep(dir, 'main-ahead.txt');
  const failing = (cmd, opts) => (String(cmd).includes('status --porcelain')
    ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: 造出来的 status 失败' })
    : runCommand(cmd, opts));

  const seen = [];
  const res = await dispatch(dir, issue, { seen, run: failing });
  assert.equal(res.ok, false, `判不了工作区却放行了：${JSON.stringify(res)}`);
  assert.equal(res.code, 'BASE_STALE_UNVERIFIED', res.reason);
  assert.match(res.reason, /工作区是否干净/, `回执要说清判不了的是什么：${res.reason}`);
  assert.equal(seen.length, 0, '拒派就不许起会话');
  assert.equal(await git(wt, 'rev-parse HEAD'), headSha, '判不了不许挪 HEAD');
  assert.ok(!existsSync(join(wt, 'main-ahead.txt')), '判不了不许顺手 reset');
});

// ㉑ 测的是**依赖边**那条路（`reuseBaseCheck` 自己的 tip 守卫 `lib/concerto-worktree.js:1037`），
// 不是 `baseDriftCheck`——⑲⑳ 已经各自钉住 `baseDriftCheck` 的 tip / status 两个出口，别再把这条读成那两处的覆盖。
// 少了它，依赖边路径上 `reset --hard ""` 之前没有任何人拦：判据取不到目标还照着重置，等于把副本挪到一棵不存在的树。
test('#449 ㉑ 依赖边路径取不到主干 tip（rev-parse HEAD 取空）→ 拒 BASE_STALE_UNVERIFIED，不重置', async () => {
  const dir = await makeRepo('449-tip');
  const issue = { id: '44903', title: 't', folders: ['lib'], dependsOn: ['1'] };
  const { wt } = await seedWoke(dir, issue);
  const headSha = await git(wt, 'rev-parse HEAD');
  // `decideBranchBase` 非 prMode 那条探的是主工作树 HEAD（`git rev-parse HEAD`，cwd=dir，不带 -C）。
  const failing = (cmd, opts) => (String(cmd).trim() === 'git rev-parse HEAD'
    ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: 造出来的 rev-parse 失败' })
    : runCommand(cmd, opts));

  const seen = [];
  const res = await dispatch(dir, issue, { seen, run: failing });
  assert.equal(res.ok, false, `取不到主干 tip 却放行了：${JSON.stringify(res)}`);
  assert.equal(res.code, 'BASE_STALE_UNVERIFIED', res.reason);
  assert.match(res.reason, /取不到最新基座|rev-parse/, `回执要点名是哪一步判不了：${res.reason}`);
  assert.equal(seen.length, 0, '拒派就不许起会话');
  assert.equal(await git(wt, 'rev-parse HEAD'), headSha, '判不了不许挪 HEAD');
  assert.ok(!existsSync(join(wt, 'dep.txt')), '判不了不许顺手 reset');
});
