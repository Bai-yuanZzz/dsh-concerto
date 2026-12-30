// lib/watcher-remote.js — 远端回写的纯逻辑层：轮询器 key 的目录规范化 + 「状态翻译层」。
import { appendFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve as pathResolve } from 'node:path';
import { upsertIssue, getIssue, isClosed, isLanded } from './concerto-store.js';
import { runDependsWake } from './concerto-depends-wake.js';
import { runtimeDir } from './session-roles.js';
import { isBlockedProductionWrite } from './coordinate-home.js';
import { changedFiles } from './test-impact.js';
import { TOUCHES_MISSING_HINT, mergeTouches, touchesOf, touchesOfMerge } from './trace-touches.js';

/** 远端回写被台账守卫拒绝的留痕（`runtime/remote-writeback.jsonl`，一行一次拒绝）。 */
export function remoteWritebackLogPath() {
  return join(runtimeDir(), 'remote-writeback.jsonl');
}

function logRejection(record) {
  const file = remoteWritebackLogPath();
  // #236：调用点在 `try { … } catch {}` 里（applyRemoteActions），抛出去等于没拦 ——
  // 这里用不抛的谓词：命中就跳过写并留一行 stderr，别把测试进程的拒绝留痕写进生产 runtime/。
  if (isBlockedProductionWrite()) {
    process.stderr.write(`[#236] 跳过写生产台账：${file}（测试进程未设 DSH_COORDINATE_DIR）\n`);
    return;
  }
  mkdirSync(runtimeDir(), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
}

/** 远端同步告警留痕（如多个 assignee：取第一个并告警）——不静默。 */
export function remoteWritebackWarningsPath() {
  return join(runtimeDir(), 'remote-writeback-warnings.jsonl');
}

/** 远端同步告警落盘（assignee/label 冲突、status:* 标签回写失败）——自动轮询也留痕，不静默。 */
export function logRemoteWarning(record) {
  const file = remoteWritebackWarningsPath();
  if (isBlockedProductionWrite()) {
    process.stderr.write(`[#298] 跳过写生产 runtime 告警：${file}\n`);
    return;
  }
  mkdirSync(runtimeDir(), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
}

/** 轮询器 key 的目录规范化（原 task-registry.canonicalWorkspace，就地内联免依赖）。 */
export function canonicalWorkspace(workDir) {
  const abs = pathResolve(String(workDir ?? ''));
  try {
    if (existsSync(abs)) return realpathSync.native(abs);
  } catch {
    // realpath 在某些 Windows 路径上会抛（长路径/权限）；规范化的收益不值得让它失败
  }
  return abs;
}

// 远端回写「状态翻译层」：close ≠ 代码合了。GitHub 关 issue 不再把本地伪造成 DONE
// （那是绕过 upsertIssue 终态守卫的旧路径，#94 修的就是它），只记 closedByRemote。
// merged PR（remoteMerged:true）才真写 DONE。导出纯函数以便测试。
const REMOTE_CLOSE_STATUSES = new Set(['DONE', 'CANCELLED']);

// action 传输层的控制字段：只用于选分支 / 身份校验 / 告警，绝不进台账 patch（#317 审校）。
// setStatus 的 ...extra 曾把 expected 一起展开进 patch，applyIssuePatch 的 ...body 又把它落进 issue 行。
const ACTION_CONTROL_FIELDS = new Set([
  'type', 'id', 'repoId', 'githubNumber', 'expected',
  'fromLabel', 'labelConflict', 'labelWarning', 'assigneeWarning',
]);

function patchPayload(action) {
  const payload = {};
  for (const [key, value] of Object.entries(action ?? {})) {
    if (!ACTION_CONTROL_FIELDS.has(key)) payload[key] = value;
  }
  return payload;
}

export function remoteWriteback(action, current = {}) {
  switch (action?.type) {
    case 'updateSnapshot':
      return { patch: {
        repoId: action.repoId ?? current.repoId,
        githubNumber: action.githubNumber ?? current.githubNumber,
        remoteIssueId: action.remoteIssueId,
        remoteSnapshot: action.remoteSnapshot,
        remoteState: action.remoteState,
        remoteStatus: action.remoteStatus,
        remoteMissingStrikes: action.remoteMissingStrikes,
        title: action.remoteSnapshot.title,
        body: action.remoteSnapshot.body,
        tags: [...action.remoteSnapshot.labels],
        ...(action.assignees !== undefined ? {
          assignees: action.assignees,
          assignee: action.assignee,
          assigneeWarning: action.assigneeWarning ?? '',
        } : {}),
      }, opts: {} };
    case 'setStatus': {
      const { status, ...extra } = patchPayload(action);
      const fromLabel = Boolean(action.fromLabel);
      // fromLabel：status:* 标签驱动的状态，不按「远端关单」翻译成 closedByRemote。
      // #298 审校：标签驱动不是「远端权威结论」，不带 source:'remote'/reopen ——
      // 不能让标签绕过 RUNNING→READY 回归守卫，也不能借标签重开本地终态（DONE/FAILED）。
      // 被守卫拒绝的由 watcher-sync 把标签收敛回本地状态；终态单只能走显式 reopen 重开。
      if (fromLabel) {
        return { patch: { status, executionStatus: status }, opts: { source: 'label' } };
      }
      if (!fromLabel && REMOTE_CLOSE_STATUSES.has(String(status).toUpperCase()) && extra.remoteMerged !== true) {
        return { patch: { closedByRemote: true }, opts: {} };
      }
      // #228：远端 setStatus 是远端权威结论，必须带 source:'remote' —— 否则新加的
      // 「RUNNING 不许被打回 READY」守卫会静默吃掉「PR 被关掉未合入 → 重新开跑」这条写。
      // #258：本地已结束但**没落地**（FAILED / 中止单）时还要带 reopen —— 「重新开跑」是重开，
      // 不带就被终态守卫按 ISSUE_ALREADY_CLOSED 拒掉，行永远停在 FAILED。已落地的单（mergeCommit 在册）
      // 不带：reopen 会顺手抹掉合并证据，远端 open 不该推翻本地已合结论。
      const revive = isClosed(current) && !isLanded(current);
      return { patch: { status, executionStatus: status, ...extra }, opts: { source: 'remote', ...(revive ? { reopen: true } : {}) } };
    }
    case 'newAttempt':
      return { patch: {
        attempt: action.attempt,
        status: 'READY',
        executionStatus: 'READY',
        remoteStatus: 'reopen',
        remoteReopenAt: new Date().toISOString(),
        closedByRemote: false,
        ...(action.prAttempt ? { prAttempt: action.prAttempt } : {}),
      }, opts: { reopen: true, source: 'remote' } };
    case 'recordMissingMiss':
      return { patch: { remoteMissingStrikes: action.remoteMissingStrikes }, opts: {} };
    case 'markMissing':
      return { patch: {
        remoteStatus: 'remote-missing',
        remoteMissingStrikes: action.remoteMissingStrikes,
        remoteState: { ...(current.remoteState ?? {}), availability: 'remote-missing' },
      }, opts: {} };
    default:
      return null;
  }
}

/**
 * #458：PR 模式的留痕。这条路径（远端 merged 事件 → 转 DONE）不经过 `landMerge`，所以 #456 的
 * `touches` 对主用路径 0 覆盖；留痕必须与 `mergeCommit` **同一笔** upsert，分两笔会留下
 * 「已 DONE、无留痕」的中间态（那正是 G4 明确排除的形状）。
 *
 * 算不出来不写假留痕（同 #456 口径：一棵声称「没碰过任何文件」的 touches 比没有更坏），
 * 改记 `touchesWriteFailedAt` + `touchesWriteFailedReason`，让 `touchesWarning` 不误报。
 * @param {{dir?:string, current?:object, patch?:object, traceOfMerge?:Function}} opts
 *   traceOfMerge：`touchesOfMerge` 的替身（测试用，让「抛异常」这条分支可复现）。
 * @returns {Promise<{fields:object, reason?:string}>} fields = 要并进同一笔 patch 的字段
 */
async function remoteTouches({ dir, current, patch, traceOfMerge = touchesOfMerge }) {
  const sha = String(patch?.mergeCommit ?? '').trim();
  const prev = touchesOf(current);
  // 远端重复投递同一个 merged 事件：同一 sha 不重算、不覆盖（`at` 也不刷新）。
  if (prev && String(prev.commit ?? '').trim() === sha) return { fields: {} };
  const fail = (reason, code = reason) => ({
    fields: { touchesWriteFailedAt: new Date().toISOString(), touchesWriteFailedReason: code },
    reason,
  });
  // 合并发生在上游：本地仓库不一定有这个 sha（还没 fetch 到），那时 git diff 直接失败。
  const diff = await changedFiles({ dir, base: `${sha}^1`, head: sha }).catch(() => null);
  if (!diff?.ok) return fail('diff-unavailable');
  try {
    // G3 的选测闸已在合并树上算好「哪些测试与这次改动相关」，这里只读账，不重算（同 landMerge）。
    const gateTest = current?.gate?.test;
    const why = String(gateTest?.reason ?? '');
    const tests = why === 'docs-only' || why === 'no-changes' ? [] : (Array.isArray(gateTest?.files) ? gateTest.files : null);
    // by.via 记 remote：这个入口和本地合并（code_merge）是两条写路径，下游按 by 反查时要分得开。
    const next = traceOfMerge({ dir, files: diff.files, sha, by: { host: null, sessionId: null, via: 'remote' }, tests });
    if (!next) return fail('trace-error');
    // sha 换了（远端 rebase 后再合）就重算覆盖，旧的一笔压进 prev。
    return { fields: { touches: mergeTouches(prev, next) } };
  } catch (error) {
    return fail(`trace-error: ${String(error?.message ?? error).slice(0, 120)}`, 'trace-error');
  }
}

export async function applyRemoteActions(dir, actions, issueStore = {}) {
  // 状态写入收口（#97）：逐条走 upsertIssue，让 #94 的终态守卫真正拦住远端回写；
  // saveIssues 直写整表会把本地 DONE 改成 READY 且绕过守卫 —— 不再从这里走。
  const upsert = issueStore.upsertIssue ?? upsertIssue;
  const read = issueStore.getIssue ?? getIssue;
  const applied = [];
  const issues = [];
  const rejectedActions = [];
  const warnings = [];
  for (const action of actions) {
    if (!action || action.type === 'fetchIssue') continue;
    const current = await read(dir, action.id);
    if (!current) continue;
    if (action.assigneeWarning) {
      const warning = {
        type: 'assignee-conflict', id: String(action.id), warning: action.assigneeWarning, at: new Date().toISOString(),
      };
      try { logRemoteWarning(warning); } catch { /* 留痕失败不挡回写主流程 */ }
      warnings.push(warning);
    }
    if (action.labelWarning) {
      const warning = {
        type: 'status-label-conflict', id: String(action.id), warning: action.labelWarning, at: new Date().toISOString(),
      };
      try { logRemoteWarning(warning); } catch { /* 留痕失败不挡回写主流程 */ }
      warnings.push(warning);
    }
    const write = remoteWriteback(action, current);
    if (!write) continue;
    // #458：PR 模式转 DONE 的留痕并在同一笔 patch 里 —— 不许「先 upsert DONE、再补一次 upsert 写 touches」，
    // 那两笔之间就是「已 DONE、无留痕」的中间态，没有任何闸能发现。
    // 失败也不许无声：不写 touches 但记下为什么，并进 warnings（自动轮询不读回执，所以同时落一行运行日志）。
    if (String(write.patch?.status ?? '').trim().toUpperCase() === 'DONE' && String(write.patch?.mergeCommit ?? '').trim()) {
      const trace = await remoteTouches({ dir, current, patch: write.patch, traceOfMerge: issueStore.touchesOfMerge });
      write.patch = { ...write.patch, ...trace.fields };
      if (trace.reason) {
        const warning = {
          type: 'touches-missing', id: String(action.id), reason: trace.reason, hint: TOUCHES_MISSING_HINT, at: new Date().toISOString(),
        };
        try { logRemoteWarning(warning); } catch { /* 留痕失败不挡回写主流程 */ }
        warnings.push(warning);
      }
    }
    // #317 审校：action 观察时的身份随写入进同一把锁（applyIssuePatch 内比对），陈旧写拒绝。
    const writeOpts = action.expected ? { ...write.opts, expected: action.expected } : write.opts;
    const result = await upsert(dir, { id: String(action.id), ...write.patch }, writeOpts);
    if (result?.ok === false) {
      // ISSUE_ALREADY_CLOSED 等：守卫拒绝，不落写 —— 但拒绝本身要留痕（#228 审校）：
      // 回执里给 rejected 条目，运行日志再写一行，别让「远端说了、本地没动」完全无声。
      const rejected = {
        type: action.type, id: String(action.id), code: String(result.code ?? ''), at: new Date().toISOString(),
      };
      try { logRejection(rejected); } catch { /* 留痕失败不挡回写主流程 */ }
      rejectedActions.push(rejected);
      continue;
    }
    applied.push(action.type);
    issues.push(result);
  }
  // 终态落账的升格生命周期由唯一写口 upsertIssue 负责（#323 审校：此处不再重复调一次）。
  // #431：远端把单写成 DONE 之后，等它的单要在这里被放开（本地合并路径走 settleIssue，这是另一半）。
  // 只在本轮真有 DONE 落账时才跑（省掉每轮一次台账+git 查询）；自己包 try，回写主流程优先。
  // `upsertIssue` 的返回契约是**行本身**（`lib/concerto-store.js:1174` `res?.issue`），
  // 写成 `row?.issue?.status` 这条接线就恒 false —— 远端 DONE 只能等下一轮 tick 兜底。
  const sawDone = issues.some((row) => String(row?.status ?? '').trim().toUpperCase() === 'DONE');
  if (sawDone) {
    try { await runDependsWake(dir); } catch { /* 唤醒异常不挡远端回写 */ }
  }
  return { issues, applied, rejected: rejectedActions, warnings };
}
