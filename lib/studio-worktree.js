/**
 * 副本生命周期：建/复用/提交/清理/拆除，以及「干净 ≠ 可拆」的未合并闸。
 *
 * 从 lib/studio-dispatch.js 拆分而来（#89），纯搬家，未改逻辑。
 */

import { normalizeIssueId } from './studio-ids.js';
import { mergeWorkspace } from './studio-gates-merge.js';
import { existsSync, rmSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { upsertIssue, getIssue } from './studio-store.js';
import { clearCleanedWorkspace } from './studio-pr.js';

export function worktreeState(worktree) {
  const wt = String(worktree ?? '').trim();
  if (!wt || !existsSync(wt)) return null;
  const run = (args) => execFileSync('git', ['--no-optional-locks', '-C', wt, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  try {
    const sha = String(run(['rev-parse', 'HEAD'])).trim();
    if (!sha) return null;
    const porcelain = String(run(['status', '--porcelain', '-uall']));
    const dirty = porcelain.split('\n').map((s) => s.trim()).filter(Boolean);
    return { sha, clean: dirty.length === 0, dirty: dirty.slice(0, 5) };
  } catch { return null; }
}

/** 归一化 review 字段（枚举校验）；非法返回 null。 */
export async function isGitWorkTree(dir, runCommand) {
  if (!dir) return false;
  try {
    if (existsSync(`${dir}/.git`) || existsSync(`${dir}\\.git`)) return true;
  } catch { /* 忽略 */ }
  if (typeof runCommand !== 'function') return false;
  try {
    const r = await runCommand('git rev-parse --is-inside-work-tree', { cwd: dir, timeoutMs: 15000 });
    return r?.code === 0 && String(r?.stdout ?? '').trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * 纯决策：这条 issue 该「追回」还是「新建」。
 *
 * 追回的判据是「同一条 issue 自己的子会话」（issue 行的 childId 还活着）**且**登记的
 * 套接字角色与本轮要派的一致。跨单不复用 —— 默认并行分叉；仓库级串行由 dispatchIssue
 * 的 queue 闸负责，不在这层。
 *
 * `roleOf` 看的是**活会话的真实标记角色**，不是台账上的 role 字段：标记才是唯一权威
 * （reviewer 由 dispatch 铸、实现者是 worker），光比台账就会把写代码的指令投给 reviewer
 * 会话（自审）。
 *
 * @param {object[]} issues  issues.json 全部 issue（用来判在飞）
 * @param {(childId:string)=>boolean} [isLive] 判断某个 childId 当前是否仍有活会话
 * @param {object} [issue] 本单（有 childId 就说明这单派过）
 * @param {string} [role] 这一轮要派什么角色（默认 worker）
 * @param {(childId:string)=>string|undefined} [roleOf] 查某个 childId 的活会话角色
 * @returns {{mode:'reuse'|'create', childId:string|null, sameIssue:boolean}}
 */
export async function unmergedCount(dir, issueId, runCommand) {
  const id = normalizeIssueId(issueId);
  if (!id || !dir || typeof runCommand !== 'function') return null;
  const branch = `issue-${id}`;
  // gate: safe branch 由上一行 normalizeIssueId 归一（不在模板里，判据回溯看不到）；双引号包裹
  const exists = await runCommand(`git rev-parse --verify --quiet "refs/heads/${branch}"`, { cwd: dir, timeoutMs: 15000 }).catch(() => null);
  if (exists?.code !== 0) {
    // 分支本身不存在：没有可保留的成果（这是 0，不是判不了）。
    return exists?.code === 1 ? 0 : null;
  }
  for (const base of ['main', 'master']) {
    // gate: safe base 取自本行写死的字面量数组，不接外部输入；双引号包裹
    const hasBase = await runCommand(`git rev-parse --verify --quiet "refs/heads/${base}"`, { cwd: dir, timeoutMs: 15000 }).catch(() => null);
    if (hasBase?.code !== 0) continue;
    // gate: safe base 是写死字面量、branch 经 normalizeIssueId 归一；双引号包裹
    const r = await runCommand(`git rev-list --count "${base}..${branch}"`, { cwd: dir, timeoutMs: 20000 }).catch(() => null);
    const n = Number(String(r?.stdout ?? '').trim());
    return r?.code === 0 && String(r?.stdout ?? '').trim() !== '' && Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 这单「曾经有过分支、且上面很可能有成果」的痕迹。
 *
 * 分支被 `git branch -D` 删掉时，git 连它的 reflog 文件一起删，所以 `git reflog show` 在分支
 * 不存在时直接报错 —— 真正留得下痕迹的是台账。判据只认「有活干过」的记录（progress / report /
 * review / audit）：光有 childId、worktree 是每单都有的，拿它当痕迹会把「清干净后重派」也拦掉。
 */
async function branchTraceOf(dir, issueId, runCommand) {
  try {
    const row = await getIssue(dir, issueId);
    if (row && (row.report || row.review || row.audit
      || (Array.isArray(row.progress) && row.progress.length))) return 'ledger';
  } catch { /* 台账读不到就看 git */ }
  try {
    // gate: safe 分支名由现有调用方的 normalizeIssueId 归一后传入；双引号包裹
    const rg = await runCommand(`git reflog show --format=%H "issue-${issueId}"`, { cwd: dir, timeoutMs: 15000 });
    if (rg?.code === 0 && String(rg.stdout ?? '').trim()) return 'reflog';
  } catch { /* 没痕迹就是新单 */ }
  return null;
}

/**
 * 开（或复用）一份副本：`git worktree add`（同仓库分支，几乎零成本）。
 *
 * `reuseIfExists=true`（派单路径）时**绝不删已有副本**：副本里通常躺着实现者未提交的改动，
 * 以前这里先 `worktree remove --force` 再重开，等于把人家整棵工作树抹掉 —— 于是 reviewer
 * 审到的是干净树，合并时 `git merge` 无内容却照样报成功（审校闸被实质绕过）。
 * 只有路径残留（不是本单的活副本）才清，且脏就拒，不 force。
 *
 * @param {string} dir
 * @param {string} issueId
 * @param {Function} runCommand
 * @param {{reuseIfExists?:boolean}} [opts]
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, worktree?:string, reused?:boolean}>}
 */
export async function ensureWorktree(dir, issueId, runCommand, { reuseIfExists = false } = {}) {
  if (typeof runCommand !== 'function') {
    return { ok: false, code: 'NO_RUN_COMMAND', reason: '建 worktree 副本需要 runCommand。' };
  }
  // 编号先过白名单：下面的分支名/路径都会进 git 命令，未归一的编号等于给 shell 开口子。
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  issueId = id;
  const wtPath = join(dir, '.coordinate', 'worktrees', `issue-${issueId}`);
  if (existsSync(wtPath)) {
    if (reuseIfExists) {
      // 复用的前提是「它真是一份本单的工作树」：空目录/半截目录/挂着别的分支都不算。
      const [inside, branch] = await Promise.all([
        runCommand(`git -C "${wtPath}" rev-parse --is-inside-work-tree`, { cwd: dir, timeoutMs: 30000 }).catch(() => null),
        runCommand(`git -C "${wtPath}" rev-parse --abbrev-ref HEAD`, { cwd: dir, timeoutMs: 30000 }).catch(() => null),
      ]);
      const onRightBranch = String(branch?.stdout ?? '').trim() === `issue-${issueId}`;
      if (inside?.code === 0 && String(inside.stdout ?? '').trim() === 'true' && onRightBranch) {
        return { ok: true, worktree: wtPath, reused: true };
      }
    }
    // 残留（不是本单可用的工作树）：一律不重建 —— 脏的不 force 抹别人的活，干净/空目录的
    // 也不替你拆（可能是别人刚建、或手动留的现场）。只有「路径不存在」才新开。
    const st = await runCommand(`git -C "${wtPath}" status --porcelain`, { cwd: dir, timeoutMs: 30000 }).catch(() => null);
    if (st?.code === 0 && String(st.stdout ?? '').trim() !== '') {
      return {
        ok: false, code: 'WORKTREE_DIRTY',
        reason: [
          `副本 ${wtPath} 有未提交改动（或挂着别的分支），拒绝强制重建（会丢别人的活）。`,
          `先看清楚：git -C "${wtPath}" status`,
          `确认这些改动不要了再手动拆：git worktree remove --force "${wtPath}"（插件不会替你删）。`,
        ].join('\n'),
      };
    }
    const emptyish = st?.code !== 0 || !existsSync(join(wtPath, '.git'));
    return {
      ok: false, code: 'WORKTREE_RESIDUE',
      reason: [
        emptyish
          ? `副本路径 ${wtPath} 是空目录残留（不是有效工作树），插件不替你删。`
          : `副本路径 ${wtPath} 已被占用（不是本单的工作树，或挂在别的分支上），插件不替你重建。`,
        `先看清楚：git -C "${wtPath}" status`,
        `确认没用再手动拆：git worktree remove --force "${wtPath}"（插件不会替你删）。`,
      ].join('\n'),
    };
  }
  const hasBranch = await runCommand(`git rev-parse --verify --quiet "issue-${issueId}"`, { cwd: dir, timeoutMs: 15000 });
  if (hasBranch?.code !== 0) {
    // 分支没了 ≠ 全新单：分支被删过的话，之前的提交可能成了孤儿（副本被当"干净"拆掉的后果），
    // 这时静默 `add -b` 会从当前 HEAD 开一份空副本，审校就将审到空 diff（#88 的实证路径）。
    const trace = await branchTraceOf(dir, issueId, runCommand);
    if (trace) {
      return {
        ok: false, code: 'WORKTREE_BRANCH_GONE',
        reason: [
          `分支 issue-${issueId} 曾经存在（${trace === 'reflog' ? 'git reflog 有记录' : '台账里有这单的记录'}）但当前不存在：副本被拆过，之前提交可能成了孤儿。`,
          `先找回：git reflog show "issue-${issueId}"；git fsck --lost-found；git log --all --oneline`,
          `确认不要了再手动重建：git branch "issue-${issueId}" <要接上的提交>（插件不替你猜哪条是该留的成果）。`,
        ].join('\n'),
      };
    }
  }
  const addCmd = hasBranch?.code === 0
    ? `git worktree add "${wtPath}" "issue-${issueId}"`
    : `git worktree add -b "issue-${issueId}" "${wtPath}"`;
  const add = await runCommand(addCmd, { cwd: dir, timeoutMs: 60000 });
  if (add?.code !== 0) {
    return { ok: false, code: 'WORKTREE_FAILED', reason: `建 worktree 失败：${String(add?.stderr ?? '').slice(0, 300)}` };
  }
  return { ok: true, worktree: wtPath };
}

/**
 * git 硬闸：非 git 目录没有分支与合并，派单/备单都无从谈起。
 * proposeGitInit=true 且还没问过 → 返回 GIT_INIT_PROPOSE（交互式入口问一次）；
 * 其余一律 NOT_GIT_REPO。返回 null 表示放行。
 */
export async function gitGate(dir, issueId, runCommand, proposeGitInit, asked) {
  const gitOk = await isGitWorkTree(dir, runCommand);
  if (gitOk) return null;
  if (proposeGitInit && !asked) {
    return {
      code: 'GIT_INIT_PROPOSE',
      reason: [
        `「${dir}」还不是 git 仓库，无法派单（派单需要开 worktree 副本，worktree 依赖 git）。`,
        '建议先 `git init`（最好再补一个初始提交）再派——之后每单都是独立分支，可回滚、可 review。',
        `请先跟用户确认：回复「init」就先建仓库再派单；不建仓库就无法派单（issue #${issueId} 已记 gitInitAsked，不会再问第二次）。`,
      ].join('\n'),
    };
  }
  return {
    code: 'NOT_GIT_REPO',
    reason: `「${dir}」不是 git 仓库，无法派单。先 git init（或对该目录回复过 git-init 询问后仍拒绝）——没有副本就没有安全的派单方式。`,
  };
}

/**
 * 执行器对应的能力清单（不探测、只读声明）：
 *   1. 执行器自带的 `caps` 对象（自带能力声明的桥 / 测试用的假执行器）；
 *   2. 否则按 `adapter` / `kind` 查 `lib/adapters/` 的常量表。
 * 两条都答不出 → null（未知适配器）。未知 ≠ 缺能力：不替它编一张表，也就放行。
 *
 * @param {object} executor
 * @returns {object|null}
 */
export async function makeReviewScratch({ dir, issueId, runCommand } = {}) {
  if (typeof runCommand !== 'function') return { ok: false, reason: 'runCommand 缺席' };
  const scratch = join(dir, '.coordinate', 'tmp', `review-${issueId}-${Math.random().toString(36).slice(2, 8)}`);
  const clone = await runCommand(`git clone --no-hardlinks --quiet "${dir}" "${scratch}"`, { cwd: dir, timeoutMs: 120000 });
  if (clone?.code !== 0) {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* 半截目录下次清理兜底 */ }
    return { ok: false, reason: `git clone 失败：${String(clone?.stderr ?? clone?.stdout ?? '').trim().slice(0, 200)}` };
  }
  const co = await runCommand(`git -C "${scratch}" checkout --quiet "issue-${issueId}"`, { cwd: dir, timeoutMs: 60000 });
  if (co?.code !== 0) {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* 同上 */ }
    return { ok: false, reason: `checkout issue-${issueId} 失败：${String(co?.stderr ?? co?.stdout ?? '').trim().slice(0, 200)}` };
  }
  return { ok: true, path: scratch };
}

/**
 * 把副本工作区里的未提交改动提交成一个 commit，返回 {ok, committed, sha?}。
 *
 * 为什么必须有它（#74）：「被审对象 == 被合并对象」的地基。审校草稿是 clone 出来的，
 * 只看得见 commit —— 工作区里没提交的改动 clone 不到。旧流程审校审的是旧 commit，
 * 而合并闸在合并前才 `git add -A && commit`，把从未被审过的未提交改动一并合进主干。
 * 现在：派审校/审计前（dispatchIssue 的 meta 角色分支）先调它把工作区收干净，
 * mergeWorkspace 也复用它 —— 单一实现，两处共享同一份语义。
 */
export async function commitWorktreePending(worktree, issueId, runCommand) {
  if (typeof runCommand !== 'function') return { ok: false, reason: 'runCommand 缺席' };
  const wt = String(worktree ?? '').trim();
  const id = String(issueId ?? '').replace(/^#/, '');
  if (!wt || !id) return { ok: false, reason: 'worktree / issueId 缺席' };
  const st = await runCommand(`git -C "${wt}" status --porcelain -uall`, { cwd: wt, timeoutMs: 30000 });
  if (st?.code !== 0) return { ok: false, reason: `git status 失败：${String(st?.stderr ?? st?.stdout ?? '').trim().slice(0, 200)}` };
  // 根源修：旧实现把「无改动」和「没有 sha」混成同一个返回，下游（reviewBindSha）拿不到
  // 绑定对象，绑定机制只在「副本脏」这条支路上生效 —— 而实现者提交完再派审才是主路径。
  // 无改动 ≠ 没有被审对象：当前 HEAD 就是它，读一次照常带回。
  const headSha = async () => {
    const head = await runCommand(`git -C "${wt}" rev-parse HEAD`, { cwd: wt, timeoutMs: 30000 });
    return head?.code === 0 ? String(head.stdout ?? '').trim() : null;
  };
  if (!String(st.stdout ?? '').trim()) {
    const sha = await headSha();
    return { ok: true, committed: false, ...(sha ? { sha } : {}) };
  }
  const commit = await runCommand(
    `git -C "${wt}" add -A && git -C "${wt}" -c user.name=code-studio -c user.email=code-studio@local commit -m "issue-${id} work"`,
    { cwd: wt, timeoutMs: 60000 },
  );
  if (commit?.code !== 0) {
    const out = `${commit?.stdout ?? ''}${commit?.stderr ?? ''}`;
    // status 与 commit 之间工作区被并发清空 → 当作没提交，不算失败。
    if (!/nothing to commit|no changes added/i.test(out)) {
      return { ok: false, reason: String(commit?.stderr ?? '').trim().slice(0, 300) || '提交副本改动失败' };
    }
    const emptySha = await headSha();
    return { ok: true, committed: false, ...(emptySha ? { sha: emptySha } : {}) };
  }
  const head = await runCommand(`git -C "${wt}" rev-parse HEAD`, { cwd: wt, timeoutMs: 30000 });
  return { ok: true, committed: true, ...(head?.code === 0 ? { sha: String(head.stdout ?? '').trim() } : {}) };
}

/** 删掉某条 issue 的所有草稿副本（merge 成功 / cancel 时调），失败不抛。 */
export function cleanupReviewScratch(dir, issueId) {
  if (!dir || !issueId) return 0;
  const base = join(dir, '.coordinate', 'tmp');
  let names = [];
  try { names = readdirSync(base); } catch { return 0; }
  // 调用方可能传 `#36`（code_merge 允许带井号），草稿名只用归一化后的数字 → 先剥井号，否则永远删不到。
  const prefix = `review-${String(issueId).replace(/^#/, '')}-`;
  let n = 0;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    try { rmSync(join(base, name), { recursive: true, force: true }); n += 1; } catch { /* 删不掉下次再删 */ }
  }
  return n;
}

/**
 * 把「已经起好的子会话」绑到一条 issue 上：建/复用副本 + 写 childId + 登记会话标记。
 *
 * 为什么需要它：BotHarness 的 assignment 会话由外部执行器自己起，插件没参与 `ex.start()`，
 * 于是没有 mark —— 工具闸（studio-tool-gate 的 R1/R2）会把它当「未登记会话」，
 * 它在自己副本里写代码也会被拒成「主干不直接改」。dispatchIssue 那条路要求插件自己起会话，
 * 这条路径只补登记，状态不动。
 *
 * 幂等：同一 issueId + sessionId 再调一次返回 reused:true，不重开副本、不重复写账。
 *
 * 换绑：账本已绑了别的会话时默认拒（CHILD_CONFLICT），`force:true` 才覆盖 ——
 * 实现者会话死了换新会话重绑是常态，`set childId` 这条逃生门恒传 force（与 main 上一致）。
 *
 * @param {{repoDir:string, issueId:string, sessionId:string, label?:string, parentId?:string,
 *   force?:boolean, runCommand?:Function}} opts
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, worktree?:string, reused?:boolean, issue?:object}>}
 */
export async function cleanupWorkspace({ issue, dir, runCommand, force = false } = {}) {
  // 脏副本不拆：实现者干到一半失败（超时/崩溃）时，未提交的改动恰恰是唯一的现场。
  // 成功路径（merge 后、PR 建后）副本本来就该是干净的，所以这道闸不会挡正常收尾。
  if (!force && issue?.worktree && existsSync(issue.worktree) && typeof runCommand === 'function') {
    try {
      const st = await runCommand('git status --porcelain', { cwd: issue.worktree, timeoutMs: 30000 });
      const dirty = st?.code === 0 && String(st.stdout ?? '').trim();
      if (dirty) {
        const lines = String(st.stdout).trim().split('\n');
        return {
          ok: false,
          code: 'WORKTREE_DIRTY',
          reason: `副本里还有 ${lines.length} 处未提交改动，没拆：${issue.worktree}`,
          files: lines.slice(0, 10).map((l) => l.slice(3).trim()),
        };
      }
    } catch { /* 探测失败就当没脏，保持原有行为 */ }
  }
  // 干净 ≠ 可拆：已提交未合并的成果全在分支上，拆了目录再 -D 分支就等于把它扔了（#88）。
  // 判不了（null）保持原有行为 —— 不为一个探不到的答案新增误拒。
  if (!force && issue?.id && dir && typeof runCommand === 'function') {
    const unmerged = await unmergedCount(dir, issue.id, runCommand);
    if (unmerged > 0) {
      return {
        ok: false,
        code: 'WORKTREE_UNMERGED',
        reason: `副本干净，但分支 issue-${normalizeIssueId(issue.id)} 上还有 ${unmerged} 个提交没进主干（成果在这里），没拆分支；确认不要了用 force:true`,
        unmerged,
      };
    }
  }
  const cleaned = await removeWorktree({
    worktree: issue?.worktree,
    branch: issue?.id ? `issue-${normalizeIssueId(issue.id)}` : undefined,
    repoRoot: dir,
    runCommand,
    force,
  });
  // 副本真没了就把台账指针一起清掉，否则 code_state 会一直打出已经失效的路径。
  // 清理失败保留指针，留作人工现场（与 clearCleanedWorkspace 同一语义）。
  if (cleaned?.ok && dir && issue?.id) {
    try { await upsertIssue(dir, { id: String(issue.id), worktree: '' }); } catch { /* 台账写不进去不挡清理 */ }
  }
  return cleaned;
}

/**
 * 清理一棵 worktree：`git worktree remove --force` + `git branch -D`（尽力而为，失败不抛）。
 * worktrees 服务只有 create 没有 remove，所以走 git 命令。repoRoot 用于执行 git。
 * 只在该单收尾（PR 已建 / 全部终结）后调用，别在建 PR 前删。
 *
 * @param {{worktree?:string, branch?:string, repoRoot?:string, runCommand?:Function}} opts
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
export async function removeWorktree({ worktree, branch, repoRoot, runCommand, force = false }) {
  if (!worktree || typeof runCommand !== 'function') return { ok: false, reason: '缺少 worktree 或 runCommand' };
  const cwd = repoRoot || worktree;
  // 分支上还有未合并提交时只拆目录、保留分支：目录是「工位」，分支才是成果。
  // 删了分支却不删提交，等于制造孤儿（#86 的 b12c7d8）；判不了（null）时保持原行为。
  const branchId = branch && branch.startsWith('issue-') ? branch.slice('issue-'.length) : null;
  const unmerged = branchId ? await unmergedCount(cwd, branchId, runCommand) : null;
  const keepBranch = !force && unmerged > 0;
  const kept = keepBranch ? { branchKept: branch } : {};
  // 目录已消失也要删分支：否则 issue 分支永远残留，下次 worktree add -b 会撞名。
  if (!existsSync(worktree)) {
    if (branch && !keepBranch) {
      // 目录手删了，git 的 worktree 管理记录还在，直接 -D 会被「used by worktree」拒；
      // 先 prune 掉死记录再删分支（实测 Windows 上同样如此）。
      try { await runCommand('git worktree prune', { cwd, timeoutMs: 30000 }); } catch { /* prune 失败就试删 */ }
      try { await runCommand(`git branch -D "${branch}"`, { cwd, timeoutMs: 30000 }); } catch { /* 分支删不掉不挡 */ }
    }
    return { ok: true, reason: 'already gone', ...kept };
  }
  try {
    const r = await runCommand(`git worktree remove --force "${worktree}"`, { cwd, timeoutMs: 60000 });
    if (branch && !keepBranch) {
      try { await runCommand(`git branch -D "${branch}"`, { cwd, timeoutMs: 30000 }); } catch { /* 分支删不掉不挡 */ }
    }
    return { ok: r?.code === 0, reason: r?.code === 0 ? undefined : (r?.stderr ?? '').slice(0, 200), ...kept };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 子会话结算后的回写：把报告落进 issues.json，Tab 下次读文件就自动刷新。
 * ok=true → status DONE；否则 FAILED，并把原因写进 error。
 *
 * @param {string} dir 仓库目录
 * @param {string} issueId issue 编号
 * @param {{ok:boolean, report?:string, error?:string, changedFiles?:string[]}} outcome
 * @returns {Promise<{ok:true, status:string}>}
 */
/**
 * 报告里出现的、形如 commit sha 的短 hash。
 *
 * 为什么要它：交付报告是纯文本，没有人校验它说的是不是真的。实际的失败发生过一次 ——
 * 报告写「已提交 a4ec353、测试通过」，而那个对象在仓库里根本不存在（用户追问才查出来）。
 * 编造不该靠人眼兜，所以结算时把 sha 抠出来丢给 git 验一遍。
 */
