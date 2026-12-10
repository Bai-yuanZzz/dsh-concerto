/**
 * 审校与审计结论的台账回写，以及报告里 sha 的核验。
 *
 * 从 lib/studio-review.js 拆分而来（#117），纯搬家，未改逻辑。
 */

import { execFileSync } from 'node:child_process';
import { normalizeIssueId } from './studio-ids.js';
import { worktreeState, patchIdOf } from './studio-worktree.js';
import { loadIssues, upsertIssue, getIssue, mutateLedger } from './studio-store.js';
import { REVIEW_VERDICTS, AUDIT_VERDICTS, REVIEWER_ROLES, AUDITOR_ROLES } from './studio-review-identity.js';
import { normalizeReview, normalizeAudit, trimReport } from './studio-review-parse.js';

/** 「没拿到结论」的留痕字段：与 verdict 分开，一眼能看出「没审」和「审了判负」。 */
export const GAP_FIELDS = { review: 'reviewGaps', audit: 'auditGaps' };
/** 每单保留最近几条 gap（崩三次是常态，不无限长）。 */
export const MAX_GAPS = 20;

/**
 * 记一条「没拿到结论」的审校/审计事实（#200）。
 *
 * 会话崩了 / 报告里没有 `VERDICT:` 行 / 那行解析不出 PASS|FAIL —— 这三种都**不是** FAIL，
 * 所以不写 `review.verdict`（那会让合并闸与回执都说「审校未通过」），只往
 * `reviewGaps` / `auditGaps` 追加一条结构化事实：reason + stopReason + 会话 id + 时间。
 * 追加走 `mutateLedger`（锁内读改写），并发结算不互相覆盖已有的 gap。
 *
 * @param {{kind?:'review'|'audit', reason?:string, stopReason?:string, sessionId?:string, note?:string}} gap
 * @returns {Promise<{ok:boolean, code?:string, field?:string, entry?:object}>}
 */
export async function recordReviewGap(dir, issueId, { kind = 'review', reason, stopReason, sessionId, note } = {}) {
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  const fileKind = kind === 'audit' ? 'audit' : 'review';
  const field = GAP_FIELDS[fileKind];
  const entry = {
    kind: fileKind,
    reason: String(reason ?? '').trim() || 'unknown',
    at: new Date().toISOString(),
    ...(String(stopReason ?? '').trim() ? { stopReason: String(stopReason).trim() } : {}),
    ...(String(sessionId ?? '').trim() ? { sessionId: String(sessionId).trim() } : {}),
    ...(String(note ?? '').trim() ? { note: trimReport(note) } : {}),
  };
  const found = await mutateLedger(dir, (data) => {
    const row = (data.issues ?? []).find((item) => String(item.id) === id);
    if (!row) return false;
    const prev = Array.isArray(row[field]) ? row[field] : [];
    row[field] = [...prev, entry].slice(-MAX_GAPS);
    row.updatedAt = entry.at;
    return true;
  }, { ids: [id] });
  if (!found) return { ok: false, code: 'NO_ISSUE', reason: `台账里没有 issue #${id}。` };
  return { ok: true, field, entry };
}

const SHA_RE = /^[0-9a-f]{7,40}$/;

/**
 * #194：审校「起点」的形状 —— `{ startedAtSha, startedAt }`。
 *
 * 为什么要有它：审校是一个**区间**（派单 → 审 → 出结论），不是一个时刻。只在结论落下时记
 * HEAD 描述的是「终点那棵树」，而审校者实际读到的是起点那棵：区间里有人补了 commit，
 * headSha 只会照抄新 HEAD，台账里没有任何东西能证伪「审的是 A、结论落在 B」。
 *
 * 起点 sha 取的是派单那一刻的 HEAD。派单会先把副本里的未提交改动提交掉
 * （`commitWorktreePending`），草稿再从那个 commit 起 —— 所以「起点脏」不需要单独记：
 * 审校者读到的就是提交后的那棵树，脏与干净在起点是同一件事。
 *
 * 取不到起点 sha 就返回 null —— 不许编一个起点去交差（没有起点 = 结论证明不了自己审的是什么）。
 */
export function buildReviewStart({ sha, at } = {}) {
  const startedAtSha = String(sha ?? '').trim();
  if (!SHA_RE.test(startedAtSha)) return null;
  return {
    startedAtSha,
    startedAt: String(at ?? '').trim() || new Date().toISOString(),
  };
}

/**
 * #194：手工/测试路径显式记一次起点（与派单同一条写入形状）。
 *
 * 生产路径不经过这里：派单时 recordLedger 用 buildReviewStart 写进台账。
 * 它存在是为了让「没有 dispatch 的结论」也能被建起来（夹具、以及人工替审的历史单），
 * 但它不是权限 —— 谁能写起点，谁本来就能写 verdict（同一个 upsertIssue 通道）。
 */
export async function stampReviewStart(dir, issueId, { sha, at } = {}) {
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  const row = await getIssue(dir, id).catch(() => null);
  const state = row?.worktree ? worktreeState(row.worktree) : null;
  const marker = buildReviewStart({ sha: sha ?? state?.sha, at });
  if (!marker) {
    return {
      ok: false, code: 'REVIEW_START_UNKNOWN',
      reason: `issue #${id} 记不下起点：拿不到副本 HEAD（${row?.worktree ? `读不到 ${row.worktree}` : '台账里没有 worktree'}）。`,
    };
  }
  await upsertIssue(dir, { id, review: marker });
  return { ok: true, ...marker };
}


/**
 * 把审计结论写回 issue 行（`issue.audit = { verdict, by, at, note? }`）。
 * 合同同 recordReview：只认 AUDITOR_ROLES，实现者自评、未登记会话一律拒。
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, audit?:object}>}
 */
export async function recordAudit(dir, issueId, { verdict, by, byRole, note, report } = {}) {
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  const role = String(byRole ?? '').trim() || 'unknown';
  if (!AUDITOR_ROLES.includes(role)) {
    const unknown = role === 'unknown';
    return {
      ok: false,
      code: unknown ? 'AUDIT_IDENTITY_UNKNOWN' : 'AUDIT_BY_IMPLEMENTER',
      reason: unknown
        ? 'audit 的写入方身份未登记：只认插件自己起的 auditor 子会话，或宿主给的根会话（主 Agent）。'
          + '没在会话标记里的子会话没有审计权 —— 请用 `code_op dispatch id=N role=auditor` 让插件代起审计会话。'
        : `audit 必须由非实现者写入（auditor 子会话或主 Agent），收到的身份是「${role}」——实现者自审无效。`,
    };
  }
  const audit = normalizeAudit({ verdict, by, note, report });
  if (!audit) {
    return { ok: false, code: 'BAD_VERDICT', reason: `audit.verdict 只能是 ${AUDIT_VERDICTS.join(' / ')}，收到「${verdict ?? ''}」。` };
  }
  await upsertIssue(dir, { id, audit });
  return { ok: true, audit };
}
/**
 * 把审校结论写回 issue 行（`issue.review = { verdict, by, at, note? }`）。
 * 合同：review 必须由非实现者写入 —— 白名单只认 `reviewer` / `main`，
 * 实现者的真实标记是 `worker`（dispatch 与 set 的默认值），只挡字面量 `implementer`
 * 等于给自称 worker 的实现者留了后门。
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, review?:object}>}
 */
export async function recordReview(dir, issueId, { verdict, by, byRole, note, report } = {}) {
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  // 不给身份 = 未登记（fail closed）。以前这里默认 'main'，等于「不报身份就是主 Agent」，
  // 任何没登记的会话只要不提 byRole 就能写 PASS —— 白名单于是成了摆设。
  const role = String(byRole ?? '').trim() || 'unknown';
  if (!REVIEWER_ROLES.includes(role)) {
    const unknown = role === 'unknown';
    return {
      ok: false,
      code: unknown ? 'REVIEW_IDENTITY_UNKNOWN' : 'REVIEW_BY_IMPLEMENTER',
      reason: unknown
        ? 'review 的写入方身份未登记：只认插件自己起的 reviewer 子会话，或宿主给的根会话（主 Agent）。'
          + '没在会话标记里的子会话没有审校权 —— 请用 `code_op dispatch id=N role=reviewer` 让插件代起审校会话。'
        : `review 必须由非实现者写入（reviewer 子会话或主 Agent），收到的身份是「${role}」——实现者自评无效。`,
    };
  }
  // 绑定对象：结论记在被审的那个 commit 上。用台账里的 worktree 现读一次 HEAD，
  // 不信任调用方传来的 sha（那等于让实现者自己挑「审的是哪一版」）。
  // 起点（startedAtSha）就是派审时落的那个 commit（#76 的 reviewBindSha 已并入它）：区间内 HEAD
  // 一漂就被下面第 ③ 条拒，「审的是 A、结论绑到 B」这条缝不再存在 —— 所以这里只认现 HEAD（= 起点），
  // 不再有「照旧绑新 HEAD 并说明漂移」的分支（那条分支现在永远到不了）。
  let bound = null;
  let row = null;
  let patchId = '';
  // #176：审校沙箱事实只从台账取（派单时插件落的 reviewSandbox），不认调用方参数 ——
  // 审校者能写 PASS，但不能顺手声明「我这个沙箱跑不动测试」来自证放行。
  let sandbox;
  try {
    const ledger = await loadIssues(dir);
    row = (Array.isArray(ledger?.issues) ? ledger.issues : []).find((i) => String(i?.id) === id) ?? null;
    if (row?.worktree) bound = worktreeState(row.worktree);
    // 证词只对**它那一轮**派单有效。派单时间取台账 sessionLog 里最近一条 reviewer 记录
    // （派单是唯一写它的地方）；reviewSandbox.at 不比它新 = 上一轮留下的旧证词，一律不采。
    // 写侧（recordLedger）会在没钉住时显式写 null，这层是第二道：堵住「写侧漏清 / 台账被手改」
    // 时旧证词被这一轮的 PASS 继承 —— 继承就等于 A′ 的「只有本轮的证词才算数」作废。
    const dispatchedAt = (Array.isArray(row?.sessionLog) ? row.sessionLog : []).reduce(
      (latest, entry) => (String(entry?.role ?? '') === 'reviewer' && String(entry?.at ?? '') > latest
        ? String(entry.at) : latest), '');
    const sb = row?.reviewSandbox;
    if (sb?.mode && typeof sb.spawnBlocked === 'boolean'
      && dispatchedAt && String(sb.at ?? '') >= dispatchedAt) {
      sandbox = { mode: String(sb.mode), spawnBlocked: sb.spawnBlocked };
    }
    // #141：内容指纹按「被审的那一版」算。算不出就不记 —— 不许编一个值去骗合并闸。
    if (row?.worktree && bound?.sha) {
      const pid = patchIdOf(row.worktree, undefined, bound.sha);
      if (pid.ok && pid.patchId) patchId = pid.patchId;
    }
  } catch { /* 台账读不到就不绑定：合并闸会按 legacy 处理并给出提示 */ }
  // #194：结论只能盖在它**审过的那棵树**上。审校是一个区间（派单 → 审 → 出结论），
  // 只在终点记 HEAD 描述的是终点那棵树，而审校者读到的是起点那棵 —— 区间里有人补 commit，
  // 台账里就没有任何东西能证伪「审的是 A、结论落在 B」。判据由强到弱：
  //   ① 没有起点（老台账/手写 review）→ 不出结论（不判脏，也不放行）；
  //   ② 副本读不出 HEAD → 判不出结论盖在哪棵树上 → 同样不出结论（fail closed：以前这里
  //      静默跳过全部判据照写 PASS，合并闸再按「没有 sha」的 legacy 分支放行）；
  //   ③ 起点 sha ≠ 现在 HEAD → 区间里树变了，结论作废；
  //   ④ 副本还有未提交改动 → 审校者读到的不是 commit，合并不进去（#182 现场）。
  // 「起点就脏」不是一条独立判据：派单会先提交副本里的改动再出草稿，审校者读到的就是那个 commit。
  const start = row?.review ?? null;
  if (!start?.startedAtSha) {
    return {
      ok: false,
      code: 'REVIEW_UNBOUND',
      reason: `issue #${id} 的这条结论没有起点 sha（review.startedAtSha），无法证明它审的是哪一棵树`
        + ' —— 先派审校（派单会记起点），别拿一次没人知道读过什么的审校去放行。'
        + `重派：\`code_op dispatch id=${id} role=reviewer\`。`,
    };
  }
  if (!bound) {
    return {
      ok: false,
      code: 'REVIEW_UNVERIFIED',
      reason: `issue #${id} 的副本读不出 HEAD（${row?.worktree ? `git 跑不动：${row.worktree}` : '台账里没有 worktree'}），`
        + '判不出这条结论盖在哪棵树上 —— 不出结论。先派审校（会建/复用副本并记起点）：'
        + `\`code_op dispatch id=${id} role=reviewer\`。`,
    };
  }
  if (start.startedAtSha !== bound.sha) {
    return {
      ok: false,
      code: 'REVIEW_STALE_SHA',
      startedAtSha: start.startedAtSha,
      headSha: bound.sha,
      reason: `issue #${id} 的审校区间内副本变了：起点 ${start.startedAtSha.slice(0, 12)} → 结论时 ${bound.sha.slice(0, 12)}，`
        + `这条结论校的不是现在的树 —— 重派审校：\`code_op dispatch id=${id} role=reviewer\`。`,
    };
  }
  // #194：脏副本拒出结论。审校者看到的树里那些未提交改动没进任何 commit，
  // 而合并只取 commit —— PASS 绑上去，等于给「谁也没审过的一版」发了通行证（#182 现场）。
  // 不替写者 stash/commit：谁留下的改动谁提交，代劳会让「PASS 之后副本为什么变了」无从追。
  if (!bound.clean) {
    const files = bound.dirty.join('、');
    return {
      ok: false,
      code: 'REVIEW_DIRTY_COPY',
      dirty: bound.dirty,
      reason: `issue #${id} 的副本有未提交改动（${bound.dirtyCount} 项，前 ${bound.dirty.length} 项：${files}），先让写者提交再派审校`
        + ' —— 结论要绑一个 commit，没提交的内容合并不进去，审了也白审。'
        + `提交后重派：\`code_op dispatch id=${id} role=reviewer\`。`,
    };
  }
  const review = normalizeReview({
    verdict, by, note, report,
    sha: bound.sha,
    ...(patchId ? { patchId } : {}),
    ...(sandbox ? { sandbox } : {}),
    // #194：结论记「它实际检出的那棵树」——当时 HEAD 是哪个 commit、工作区干不干净。
    // 脏树在上面已经被拒，所以落下来的 dirty 恒为 false；两者分开记是为了让台账自证这件事。
    headSha: bound.sha, dirty: false,
    // #194：审校区间也随结论一起落账（起点 = 派单那一刻的树）。结论能写出来，就说明起点
    // 与现在的 HEAD 是同一个 commit —— 这两个字段正是「结论绑在哪棵树上」的完整证据。
    startedAtSha: start.startedAtSha,
    startedAt: start.startedAt,
  });
  if (!review) {
    return { ok: false, code: 'BAD_VERDICT', reason: `review.verdict 只能是 ${REVIEW_VERDICTS.join(' / ')}，收到「${verdict ?? ''}」。` };
  }
  const badShas = unverifiedShas(dir, review.report ?? '');
  await upsertIssue(dir, {
    id,
    review,
    // PASS 顺手清掉上一条审校备注（旧的「绑定漂移」说明已经由 REVIEW_STALE_SHA 这条硬拒取代）。
    ...(review.verdict === 'PASS' ? { reviewNote: undefined } : {}),
    // 审校报告里引用的 sha 也验一遍：审校者「我看过 xxx 提交」同样可以是编的。
    ...(badShas ? { reviewUnverified: badShas } : {}),
  });
  return { ok: true, review };
}

/**
 * 报告里出现的、形如 commit sha 的短 hash。
 *
 * 为什么要它：交付报告是纯文本，没有人校验它说的是不是真的。实际的失败发生过一次 ——
 * 报告写「已提交 a4ec353、测试通过」，而那个对象在仓库里根本不存在（用户追问才查出来）。
 * 编造不该靠人眼兜，所以结算时把 sha 抠出来丢给 git 验一遍。
 */
export function reportShas(text) {
  const out = new Set();
  for (const m of String(text ?? '').matchAll(/\b[0-9a-f]{7,40}\b/g)) out.add(m[0]);
  return [...out];
}

/**
 * 报告里引用、但在仓库里查不到的 sha。
 *
 * @returns {string[]|null} 查不到的 sha 列表；`null` = 判不了（目录不是 git 仓库，
 *   git 跑不动），调用方不要把它当成「全部有问题」也不要当成「全部没问题」。
 */
export function unverifiedShas(dir, text) {
  const shas = reportShas(text);
  if (!shas.length) return [];
  // 一次 `cat-file --batch-check` 就把整篇报告验完（Windows 上每次 spawn ~50–100ms，
  // 逐个验 36 个 sha 要 2 秒；批量后固定一个进程）。
  // 「不是 git 仓库」也在这里发现：cat-file 直接失败 ⇒ 判不了，省掉单独一次 rev-parse。
  let missing;
  try {
    const out = execFileSync('git', ['--no-optional-locks', '-C', dir, 'cat-file', '--batch-check'], {
      input: shas.join('\n') + '\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    missing = out.split('\n')
      .filter((line) => line && / missing$| ambiguous$/.test(line))
      .map((line) => line.split(' ')[0]);
  } catch {
    return null; // 不是 git 仓库 / 查不动 ⇒ 判不了（既不当「全对」也不当「全错」）
  }
  // 40 位整长 sha 查不到就是真没有，不必再展开（省一次进程）。
  const bad = missing.filter((sha) => sha.length >= 40);
  // 被摘要截断的简称（`4f7e8aff`）查不到时，一次 `rev-parse --disambiguate` 把**所有**
  // 前缀一起丢给 git —— 之前一个 ghost 一次 spawn，10 个 ghost 要多 0.5 秒。
  // 它的输出只有对象全名、不标是哪个前缀命中的，所以自己按前缀匹配。
  const shortShas = missing.filter((sha) => sha.length < 40);
  if (shortShas.length) {
    const resolved = new Set();
    try {
      const out = execFileSync('git', [
        '--no-optional-locks', '-C', dir, 'rev-parse',
        ...shortShas.map((sha) => '--disambiguate=' + sha),
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
      for (const full of out.split('\n').map((line) => line.trim()).filter(Boolean)) {
        for (const sha of shortShas) if (full.startsWith(sha)) resolved.add(sha);
      }
    } catch { /* 一个都没展开 → 全部记「查不到」 */ }
    for (const sha of shortShas) if (!resolved.has(sha)) bad.push(sha);
  }
  return bad;
}
