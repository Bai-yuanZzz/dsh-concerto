/**
 * 单号归一与子会话 id 生成：派单/审校/副本三边的公共叶子（无依赖）。
 *
 * 从 lib/concerto-dispatch.js 拆分而来（#89），纯搬家，未改逻辑。
 */



let seq = 0;
/** 进程内自增，保证同一进程内新铸的 childId 不撞。 */
export function mintChildId(issueId) {
  seq += 1;
  const slug = String(issueId ?? 'issue').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 40) || 'issue';
  return `cs-${slug}-${Date.now().toString(36)}-${seq.toString(36)}`;
}

/** 归一化 issue 编号（去掉前缀 #）；白名单外（空串、路径字符等）一律返回空串拒单。 */
export function normalizeIssueId(id) {
  const raw = String(id ?? '').trim().replace(/^#/, '');
  return /^[A-Za-z0-9_-]+$/.test(raw) ? raw : '';
}

