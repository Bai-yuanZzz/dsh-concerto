/**
 * 审校与审计结论的台账回写，以及报告里 sha 的核验。
 *
 * 从 lib/concerto-review.js 拆分而来（#117），纯搬家，未改逻辑。
 */

import { normalizeIssueId } from './concerto-ids.js';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeFileAtomicAsync } from './fs-lock.js';
// #227：报告 sha 核验搬进独立模块（副本 → 主仓两级）；导出面不变，仍从这里转出。
import { reportShas, unverifiedShas } from './report-sha-check.js';
import { worktreeState, patchIdOf, reviewBaseRef } from './concerto-worktree.js';
import { loadIssues, upsertIssue, getIssue, mutateLedger } from './concerto-store.js';
import { REVIEW_VERDICTS, AUDIT_VERDICTS, REVIEWER_ROLES, AUDITOR_ROLES } from './concerto-review-identity.js';
import { normalizeReview, normalizeAudit, trimReport } from './concerto-review-parse.js';
import { syncPrReview, summarizePrReview } from './concerto-pr-review.js';
// #402：判「上一份结论出自哪个会话」要看会话登记里有没有 settledAt 留档。
// #437：reviews 落盘目录挂在 coordinate home 的 `runtime/` 下（与 `runtime/jobs` 同一棵树）。
import { markOf, runtimeDir } from './session-roles.js';
import { raiseAttention } from './concerto-attention.js';

/** 「没拿到结论」的留痕字段：与 verdict 分开，一眼能看出「没审」和「审了判负」。 */
export const GAP_FIELDS = { review: 'reviewGaps', audit: 'auditGaps' };
/** 每单保留最近几条 gap（崩三次是常态，不无限长）。 */
export const MAX_GAPS = 20;
/** 每单保留最近几条被覆盖掉的审校结论（#402：覆盖不是丢弃，但也不无限长）。 */
export const MAX_REVIEW_HISTORY = 5;
/** #437：落进 gap 的「最终文本尾部」保留几行 —— 够看见「完整报告在我的最终答复里」这种收尾即可。 */
export const GAP_TAIL_LINES = 8;

/** 结算最终文本的落盘目录：`<coordinate home>/runtime/reviews/`（与 `runtime/jobs` 同一棵树）。 */
export function reviewTextDir() {
  return join(runtimeDir(), 'reviews');
}

/** id 直接进文件名：除安全字符外全换成 `_`，别让路径分隔符混进来。 */
function safeName(value, fallback) {
  const text = String(value ?? '').trim().replace(/[^A-Za-z0-9_.-]/g, '_');
  return text || fallback;
}

/**
 * #437：把审校/审计会话的最终文本留档（`runtime/reviews/<issueId>-<sessionId>.md`）。
 *
 * 为什么要有它：结算只从最终答复里解析 `VERDICT:` 行，解析不到时以前的实现「什么都不发生」——
 * 台账没 verdict、reviewGaps 只有一句 reason，那两万字审校报告随会话一起蒸发，
 * 连「它到底说过什么」都得回去翻会话记录（#435 第 2、3 轮就这么白烧的）。
 * 落盘点选在拿到最终文本的这一层（`info.lastAssistantMessage`），不在上游重新捞一遍。
 *
 * 空文本不落盘：会话崩了、助理什么都没输出时没有可留的东西。
 * @returns {Promise<null|{ok:boolean, path?:string, tail?:string, code?:string, reason?:string}>}
 */
export async function saveSettlementText({ issueId, sessionId, text, suffix } = {}) {
  const body = String(text ?? '').trim();
  if (!body) return null;
  // #439：`suffix` 让同一次结算落两份文本（结算文本 + 消息通道正文）时不互相覆盖。
  const tag = String(suffix ?? '').trim();
  const path = join(reviewTextDir(), `${safeName(issueId, 'issue')}-${safeName(sessionId, 'session')}${tag ? `-${safeName(tag, 'text')}` : ''}.md`);
  const lines = body.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim());
  const tail = lines.slice(-GAP_TAIL_LINES).join('\n');
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomicAsync(path, `${body}\n`);
  } catch (error) {
    return { ok: false, code: 'REVIEW_TEXT_WRITE_FAILED', reason: `审校最终文本落盘失败（${path}）：${error?.message ?? error}` };
  }
  return { ok: true, path, tail };
}

/**
 * 记一条「没拿到结论」的审校/审计事实（#200）。
 *
 * 会话崩了 / 报告里没有 `VERDICT:` 行 / 那行解析不出 PASS|FAIL —— 这三种都**不是** FAIL，
 * 所以不写 `review.verdict`（那会让合并闸与回执都说「审校未通过」），只往
 * `reviewGaps` / `auditGaps` 追加一条结构化事实：reason + stopReason + 会话 id + 时间。
 * 追加走 `mutateLedger`（锁内读改写），并发结算不互相覆盖已有的 gap。
 *
 * @param {{kind?:'review'|'audit', reason?:string, stopReason?:string, sessionId?:string, note?:string,
 *   textPath?:string, tail?:string, sha?:string}} gap
 * @returns {Promise<{ok:boolean, code?:string, field?:string, entry?:object}>}
 */
export async function recordReviewGap(dir, issueId, { kind = 'review', reason, stopReason, sessionId, note, textPath, tail, sha } = {}) {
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
    // #437：审的是哪棵树（起点 sha）+「它到底说了什么」（落盘路径与尾部，正文另存一份完整件）。
    // 合并回执直接摆这两样，人不用再翻会话记录才判得出「没跑审校」还是「跑了没给结论」。
    ...(String(sha ?? '').trim() ? { sha: String(sha).trim() } : {}),
    ...(String(textPath ?? '').trim() ? { textPath: String(textPath).trim() } : {}),
    ...(String(tail ?? '').trim() ? { tail: trimReport(tail) } : {}),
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


/** 一份结论绑在哪棵树上：新台账写 headSha，老台账只有 sha（#376 之前的 review 对象没有 headSha）。 */
export function reviewShaOf(review) {
  return String(review?.headSha ?? review?.sha ?? '').trim();
}

/** 两个 sha 是不是同一棵树（老台账的 sha 可能是缩写，按 git 的缩写口径前缀兼容）。 */
function sameTreeSha(a, b) {
  const sha = String(a ?? '').trim().toLowerCase();
  const other = String(b ?? '').trim().toLowerCase();
  if (!sha || !other) return false;
  if (sha === other) return true;
  return sha.length >= 7 && other.length >= 7 && (sha.startsWith(other) || other.startsWith(sha));
}

/**
 * #376：APPROVING 单上又落了一份审校结论 —— 此前的「放行」还成不成立？
 *
 * 放行是**人对某一棵树的点头**，所以唯一合法的判据是「还是不是那棵树」：
 *   · 同 headSha → 同一棵树的重复审校，放行继续有效；
 *   · sha 不同 → 树变了（rebased 也算变），点头作废；
 *   · 拿不到上一份的 sha → 证明不了是同一棵，按变了算。派单会把 `issue.review` 整体覆盖成
 *     起点标记 `{ startedAtSha, startedAt }`（concerto-dispatch-send），上一轮的 headSha 就此消失；
 *     宁可多跑一遍闸，也不许拿旧点头去合一棵没人点过头的树。
 * @returns {boolean} true = 放行作废（调用方把单子退回 REVIEW）
 */
export function reviewVoidsApproval(prev, next) {
  return !sameTreeSha(reviewShaOf(prev), reviewShaOf(next));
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
export async function recordReview(dir, issueId, { verdict, by, byRole, note, report, sessionId, runCommand, verdictSource } = {}) {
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
  let patchBase = '';
  let patchBaseNote = '';
  // #383（#379 审校 LOW）：基线是「怎么定下来的」也要入账。只记 ref 的话，`refs/heads/main`
  // 与「origin 上没有 main 所以回落到本地」在台账里长得一模一样，事后判不出这是回落还是本来如此。
  let baseNote = '';
  // #176：审校沙箱事实只从台账取（派单时插件落的 reviewSandbox），不认调用方参数 ——
  // 审校者能写 PASS，但不能顺手声明「我这个沙箱跑不动测试」来自证放行。
  // #183：事实按**本轮派单的 sessionId** 精确绑定，不再按时间戳挑最近一条。
  // 落账失败的那一轮以前什么都不写 → 按最近一条挑就拿到上一轮的证词（继承）。
  // 现在读侧只认自己的那条记录：没有记录、或记录标了 noLedger，一律判「本轮事实不可判」。
  let sandbox;
  let sandboxFact = 'UNKNOWN:台账读不到，无事实可判';
  try {
    const ledger = await loadIssues(dir);
    row = (Array.isArray(ledger?.issues) ? ledger.issues : []).find((i) => String(i?.id) === id) ?? null;
    if (row?.worktree) bound = worktreeState(row.worktree);
    const roundId = String(sessionId ?? by ?? '').trim();
    const log = Array.isArray(row?.sessionLog) ? row.sessionLog : [];
    // 同一 sessionId 多条（重派追回会再记一次）取最后一条；时间戳只在这个范围内比对。
    const mine = roundId
      ? log.filter((e) => String(e?.sessionId ?? e?.id ?? '') === roundId)
      : [];
    const entry = mine.length ? mine[mine.length - 1] : null;
    const sb = row?.reviewSandbox;
    const sbOk = Boolean(sb?.mode) && typeof sb.spawnBlocked === 'boolean';
    if (!roundId) {
      sandboxFact = 'UNKNOWN:没有会话标识，绑不到任何一轮';
    } else if (!entry) {
      sandboxFact = `UNKNOWN:台账没有会话 ${roundId} 的派单记录`;
    } else if (entry.noLedger) {
      sandboxFact = `UNKNOWN:本轮落账失败（${entry.noLedger}）`;
    } else if (sbOk && String(sb.sessionId ?? '') === roundId) {
      sandbox = { mode: String(sb.mode), spawnBlocked: sb.spawnBlocked };
      sandboxFact = `TRUSTED:${sb.mode}`;
    } else if (sbOk && !sb.sessionId && String(sb.at ?? '') >= String(entry.at ?? '')) {
      // 旧台账（#183 之前落的）：事实没有 sessionId，只能退回时间比较。它不早于本轮派单，
      // 至少不会拿到上一轮那份；新写的台账走上面的精确分支。
      sandbox = { mode: String(sb.mode), spawnBlocked: sb.spawnBlocked };
      sandboxFact = `LEGACY:${sb.mode}`;
    } else {
      sandboxFact = `UNKNOWN:本轮会话 ${roundId} 没有可采信的沙箱事实`;
    }
    // #141：内容指纹按「被审的那一版」算。算不出就不记 —— 不许编一个值去骗合并闸。
    // #379：基线名跟着指纹一起落账。闸侧（PR 盖章 / 合并闸）只读这个字段来决定拿哪个 ref 算，
    // 两侧才不会各挑一个基线（写侧 origin/main、闸侧 PR 的 origin/develop → 同一份内容算出两个值）。
    if (row?.worktree && bound?.sha) {
      const baseRef = reviewBaseRef(row.worktree, {});
      const pid = patchIdOf(row.worktree, baseRef.ok ? baseRef.ref : undefined, bound.sha);
      if (!pid.ok || !pid.patchId) {
        // #379（判据 state-probe-failopen）：算不出指纹**不是**「没问题」。以前这里是 `if (pid.ok && pid.patchId)`，
        // 判不了就什么都不写 —— 台账里「算不出」与「不必算」长得一模一样，合并闸只能当旧台账放行。
        // 现在显式落一条 `UNKNOWN:<code>`，合并闸见它按 REVIEW_UNVERIFIED 拒（判不了 ≠ 内容没变）。
        // 空 diff（patchId 是空串）也走这里：base..HEAD 一个字节没改，同样证明不了审过的是哪一版。
        patchBaseNote = `UNKNOWN:${pid.ok ? 'NO_PATCH_ID' : (pid.code || 'PATCH_ID_FAILED')}`;
      } else {
        patchId = pid.patchId;
        if (baseRef.ok) patchBase = baseRef.ref;
        if (baseRef.ok && baseRef.baseNote) baseNote = baseRef.baseNote;
      }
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
  // #402：审校会话结算过一次之后，主管回头补一句话就能让它**再结算一次**（补 `TEST-COVERAGE: executed=…`
  // 或改口）。「同一张单被覆盖」本身是合法的：结论本来就是最新一轮说了算。但两条护栏必须有：
  //   ① 只许**写这份结论的那个会话**盖 —— 换个会话去盖就是冒写别人的结论；
  //   ② 只许盖在**同一棵树**上 —— 台账上那份绑的是另一棵树，说明这份结论已经过期。
  //   ① 的例外：台账 `reviewerChildId` 登记的那个会话（dispatch 刚派来的本轮）永远算它自己写。
  // 判据只对「上一份结论出自一个**已结算**的审校会话」生效：那种归属在会话登记里留着 settledAt
  // （unmarkSettled 从「抹掉」改成「标记」），判得出来。老台账与人工替审的 review 在登记里查不到，
  // 按 legacy 放行 —— 与 review.sha、TEST-COVERAGE 的 legacy 口径同一条；无条件拦会把 #376 那批
  // 「上一轮结论 by 是个外号、换树重审」的合法二次审校一起拦死。
  const prevReview = row?.review ?? null;
  const writerId = String(sessionId ?? by ?? '').trim();
  // 归属的**权威**是台账，不是登记：dispatch 每轮审校都新建会话（元角色不复用，见
  // `lib/concerto-dispatch-run.js` 的 `!isMetaRole(want)`），第 2 轮 reviewer 的 childId 必然 ≠ 第 1 轮；
  // 它同时把本轮会话写进台账 `reviewerChildId`（`lib/tools-concerto-dispatch.js`）。只认「登记里带
  // settledAt 的那个会话」的话，「FAIL → 返工 → 重派审校 → 第 2 轮 PASS」会被当成冒写，结论落不了账。
  // 所以护栏① 对「台账登记的当前审校会话」放行；陌生会话照旧拒。
  const ledgerReviewer = String(row?.reviewerChildId ?? '').trim();
  const sameOwner = Boolean(prevReview?.by) && String(prevReview.by) === writerId;
  const dispatchedNow = Boolean(ledgerReviewer) && ledgerReviewer === writerId;
  if (prevReview?.by && markOf(String(prevReview.by))?.settledAt && !sameOwner && !dispatchedNow) {
    return {
      ok: false,
      code: 'REVIEW_OWNED_BY_OTHER',
      by: prevReview.by,
      reason: `issue #${id} 已有一份由会话 ${prevReview.by} 结算过的审校结论，这次写入方是「${writerId || '未报'}」`
        + ' —— 改判别人的结论不算审校。要重审就派一个新的审校会话：'
        + `\`code_op dispatch id=${id} role=reviewer\`。`,
    };
  }
  if (sameOwner) {
    const prevSha = reviewShaOf(prevReview);
    // 可达性说明：正常写入路径走不到这里 —— 上一份结论的 headSha 恒等于当时 bound.sha，而上面
    // `REVIEW_STALE_SHA` 已经拒掉「副本区间内漂移」。只有台账里的 headSha 是**外部构造**的
    // （手改台账、人工替审、从别处恢复的副本）时才会命中；`test/settle-review-write.test.mjs` 的
    // `#402 上一份结论绑的不是这棵树 → 拒 REVIEW_STALE` 就是 seed 一个假 sha 打到这里的那条用例。
    if (prevSha && !sameTreeSha(prevSha, bound.sha)) {
      return {
        ok: false,
        code: 'REVIEW_STALE',
        headSha: bound.sha,
        prevHeadSha: prevSha,
        reason: `issue #${id} 台账上那份结论绑的是 ${prevSha.slice(0, 12)}，现在这棵树是 ${bound.sha.slice(0, 12)}`
          + ' —— 不是同一棵树，不许把结论盖过去。按新树重审请重派：'
          + `\`code_op dispatch id=${id} role=reviewer\`。`,
      };
    }
  }
  const review = normalizeReview({
    verdict, by, note, report, at: new Date().toISOString(),
    sha: bound.sha,
    // #439：来源由调用方声明（本单只认两个枚举值），非法值被 normalizeReview 摊平掉，不落自由文本。
    ...(verdictSource ? { verdictSource } : {}),
    ...(patchId ? { patchId } : {}),
    ...(patchId && patchBase ? { patchBase } : {}),
    ...(patchBaseNote ? { patchBaseNote } : {}),
    ...(baseNote ? { baseNote } : {}),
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
  // #402：覆盖不是丢弃。上一轮那份结论的原文留在 history 里（谁、什么时候、判了什么、绑哪棵树），
  // 轮次 +1 —— 事后要查得到「这个会话先后说过什么」，而不是只剩最后一句。
  const prevHistory = Array.isArray(prevReview?.history) ? prevReview.history : [];
  const history = [
    ...prevHistory,
    ...(prevReview?.verdict
      ? [{ verdict: prevReview.verdict, by: prevReview.by ?? '', at: prevReview.at ?? '', sha: reviewShaOf(prevReview), report: prevReview.report ?? '' }]
      : []),
  ].filter((entry) => entry.verdict).slice(-MAX_REVIEW_HISTORY);
  // 结算次数（同一会话可以补结算，换会话重审也继续往上记）。故意不叫 `rounds`：台账里已有
  // `issue.reviewRounds` 表示「返工轮次」（PARKED→READY 会清零），同名不同义，别混着读。
  review.settles = Math.max(0, Math.trunc(Number(prevReview?.settles) || 0)) + 1;
  if (history.length) review.history = history;
  const badShas = unverifiedShas(dir, review.report ?? '');
  await upsertIssue(dir, {
    id,
    review,
    // PASS 顺手清掉上一条审校备注（旧的「绑定漂移」说明已经由 REVIEW_STALE_SHA 这条硬拒取代）。
    ...(review.verdict === 'PASS' ? { reviewNote: undefined } : {}),
    // 审校报告里引用的 sha 也验一遍：审校者「我看过 xxx 提交」同样可以是编的。
    ...(badShas ? { reviewUnverified: badShas } : {}),
  });
  // #436：审校判负进注意力通道 —— 结论落完账这一轮就结束了，没人接着看就停在「返工待办」里。
  // 单个抛点覆盖全部调用方（settle 与 set 两条路都走这里）。
  if (review.verdict === 'FAIL') {
    raiseAttention({ kind: 'review-failed', subject: `#${id}`, reason: review.note || review.report || '审校未通过' }, dir);
  }
  // #299：审校结论落账后，若该单绑定了 PR 则回写 GitHub（review + 报告评论）。
  // 回写失败只记 warning / 台账 prReview，绝不影响本地结论与结算流程；非 PR 的 issue 零 gh 调用。
  let prReview;
  const reviewSha = review.headSha ?? review.sha;
  try {
    const synced = await syncPrReview({ dir, issue: row, review, runCommand });
    if (!(synced?.skipped && synced.reason === 'NO_PR')) {
      prReview = synced;
      try { await upsertIssue(dir, { id, prReview: summarizePrReview(synced, { verdict: review.verdict, sha: reviewSha }) }); }
      catch { /* 回写回执落账失败不影响审校结论 */ }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    prReview = { ok: false, code: 'PR_SYNC_ERROR', message, warning: `PR 审校回写失败（PR_SYNC_ERROR）：${message}` };
    try { await upsertIssue(dir, { id, prReview: summarizePrReview(prReview, { verdict: review.verdict, sha: reviewSha }) }); }
    catch { /* 同上 */ }
  }
  // #183：沙箱事实的判读结论一并交回（`TRUSTED:` / `LEGACY:` / `UNKNOWN:<原因>`）——
  // 判不了不静默，调用方与测试都能看见「这次按什么口径算的」。
  // （#194 之后区间漂移是硬拒，旧的 `bindNote` 说明字段随之消失，别再带回来。）
  return {
    ok: true, review, sandboxFact,
    ...(patchBaseNote ? { patchBaseNote } : {}),
    ...(baseNote ? { baseNote } : {}),
    ...(prReview ? { prReview } : {}),
  };
}

// #227：报告 sha 核验已搬进 lib/report-sha-check.js（同一份实现，两级目录版本在那里）。
// 导出面保持不变：老调用点（tools-concerto-set / concerto-review / concerto-dispatch）照旧从这里取。
export { reportShas, unverifiedShas } from './report-sha-check.js';
