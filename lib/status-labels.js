/**
 * #298 GitHub 真源同步的单一映射表：本地 status ↔ GitHub `status:*` 机器标签，
 * 以及 assignee 认领规则（0 人=未认领；1 人=认领者；>1 人=取第一个并告警）。
 *
 * 改映射只改这里（docs/collaboration.md §1 与 docs/github-workflow.md 的标签表同口径）。
 * PLANNING / AUDITING 是在制状态、零写点（#261），#297 未给它们单独标签，并入 status:running。
 */
export const STATUS_LABEL_PREFIX = 'status:';
export const DEFAULT_OPEN_STATUS = 'READY';

export const STATUS_LABELS = Object.freeze({
  READY: 'status:ready',
  RUNNING: 'status:running',
  PLANNING: 'status:running',
  AUDITING: 'status:running',
  REVIEW: 'status:review',
  APPROVING: 'status:approving',
  TRIAGING: 'status:triaging',
  PARKED: 'status:parked',
  FAILED: 'status:failed',
  DONE: 'status:done',
});

/** 标签 → 本地状态（多个本地状态共用一个标签时取主状态：status:running → RUNNING）。 */
export const LABEL_STATUSES = Object.freeze({
  'status:ready': 'READY',
  'status:running': 'RUNNING',
  'status:review': 'REVIEW',
  'status:approving': 'APPROVING',
  'status:triaging': 'TRIAGING',
  'status:parked': 'PARKED',
  'status:failed': 'FAILED',
  'status:done': 'DONE',
});

export function normalizeStatus(status) {
  const key = String(status ?? '').trim().toUpperCase();
  return STATUS_LABELS[key] ? key : '';
}

/** 本地 status → status:* 标签；未知/空状态返回 ''（不兜底成 READY，避免把未知状态悄悄写成 ready）。 */
export function statusLabelFor(status) {
  const key = normalizeStatus(status);
  return key ? STATUS_LABELS[key] : '';
}

export function labelName(label) {
  return String(typeof label === 'string' ? label : label?.name ?? '').trim();
}

/** 只挑 `status:*` 机器标签（大小写不敏感前缀），保持原有大小写与顺序。 */
export function statusLabelNames(labels) {
  return (Array.isArray(labels) ? labels : [])
    .map(labelName)
    .filter((name) => name.toLowerCase().startsWith(STATUS_LABEL_PREFIX));
}

/**
 * 从标签列表读出状态结论：
 *   - 无 status:* 标签 → { status:'READY', hasLabel:false, known:true, label:'', labels:[] }
 *   - 有已知标签 → status 取第一个已知标签（GitHub 不允许同名重复，多个不同标签视为冲突，仍取首个）
 *   - 有未知 status:* 标签 → { status:'READY', hasLabel:true, known:false, ... }（调用方不应据此覆盖本地）
 */
export function labelStatusOf(labels) {
  const names = statusLabelNames(labels);
  const seen = [];
  for (const name of names) {
    const lower = name.toLowerCase();
    if (!seen.includes(lower)) seen.push(lower);
  }
  const mapped = names
    .map((name) => ({ name, lower: name.toLowerCase() }))
    .filter((item) => LABEL_STATUSES[item.lower]);
  if (!mapped.length) {
    return {
      status: DEFAULT_OPEN_STATUS,
      label: '',
      hasLabel: names.length > 0,
      known: names.length === 0,
      labels: names,
      conflict: false,
    };
  }
  const chosen = mapped[0];
  const distinct = new Set(mapped.map((item) => LABEL_STATUSES[item.lower]));
  return {
    status: LABEL_STATUSES[chosen.lower],
    label: chosen.name,
    hasLabel: true,
    known: true,
    labels: names,
    conflict: distinct.size > 1 || seen.length > 1,
  };
}

/** 便捷读取：只取状态字符串。 */
export function statusFromLabels(labels) {
  return labelStatusOf(labels).status;
}

/** GitHub issue（或本地行）的 assignees 归一化；没有 assignees 字段返回 null（表示「远端没提供」）。 */
export function assigneesOfGithub(remote) {
  if (!Array.isArray(remote?.assignees)) return null;
  const logins = [];
  for (const raw of remote.assignees) {
    const login = String(typeof raw === 'string' ? raw : raw?.login ?? '').trim().replace(/^@/, '');
    if (login && !logins.includes(login)) logins.push(login);
  }
  return logins;
}

/**
 * 认领规则：0 人 = 未认领（assignee ''）；1 人 = 认领者；
 * >1 人 = 取列表第一个并给 warning（不静默，文档写明）。
 */
export function pickAssignee(assignees) {
  const list = Array.isArray(assignees) ? assignees : [];
  if (!list.length) return { assignee: '', assignees: [], warning: '' };
  if (list.length === 1) return { assignee: list[0], assignees: list, warning: '' };
  return {
    assignee: list[0],
    assignees: list,
    warning: `多个负责人（${list.length} 人：${list.join(', ')}）：认领者取列表第一个 ${list[0]}，其余未认领；请人工收敛为 1 人`,
  };
}

/** 把一次 syncIssueStatusLabel 的结果收成回执后缀（没同步 / 非 GitHub 单返回 ''）。 */
export function statusLabelSyncNote(sync, status) {
  if (!sync || sync.skipped) {
    return sync?.code === 'UNKNOWN_STATUS'
      ? `；状态 ${status} 没有对应的 status:* 标签，未同步 GitHub`
      : '';
  }
  if (sync.ok) return `；GitHub 状态标签已同步 → ${sync.targetLabel}`;
  return `；GitHub 状态标签未同步（${sync.code ?? 'HTTP'}）：${sync.reason ?? ''}（本地状态保持 ${status}）`;
}
