// lib/watcher-remote.js — 远端回写的纯逻辑层：轮询器 key 的目录规范化 + 「状态翻译层」。
import { appendFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve as pathResolve } from 'node:path';
import { upsertIssue, getIssue, isClosed, isLanded } from './concerto-store.js';
import { runtimeDir } from './session-roles.js';
import { isBlockedProductionWrite } from './coordinate-home.js';
import { syncPromotionForIssue } from './concerto-knowledge-audit.js';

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

export async function applyRemoteActions(dir, actions, issueStore = {}) {
  // 状态写入收口（#97）：逐条走 upsertIssue，让 #94 的终态守卫真正拦住远端回写；
  // saveIssues 直写整表会把本地 DONE 改成 READY 且绕过守卫 —— 不再从这里走。
  const upsert = issueStore.upsertIssue ?? upsertIssue;
  const read = issueStore.getIssue ?? getIssue;
  const syncPromotion = issueStore.syncPromotion ?? syncPromotionForIssue;
  const applied = [];
  const issues = [];
  const rejectedActions = [];
  const warnings = [];
  const terminal = [];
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
    if (String(write.patch?.status ?? '').trim().toUpperCase() === 'DONE'
      || String(write.patch?.status ?? '').trim().toUpperCase() === 'FAILED') {
      // upsertIssue 成功时直接返回 issue 对象（只有守卫拒绝才带 .issue），两种形状都认。
      terminal.push({ id: String(action.id), row: result?.issue ?? result ?? null });
    }
  }
  // 远端 PR 合并等落账入口不经过 settleIssue（#323）：终态写成功后补同一份升格生命周期判定。
  for (const { id, row } of terminal) {
    try { await syncPromotion(dir, id, row); } catch { /* 生命周期回写失败不挡远端落账 */ }
  }
  return { issues, applied, rejected: rejectedActions, warnings };
}
