/**
 * 审校与审计结论的台账回写，以及报告里 sha 的核验。
 *
 * 从 lib/studio-review.js 拆分而来（#117），纯搬家，未改逻辑。
 */

import { execFileSync } from 'node:child_process';
import { normalizeIssueId } from './studio-ids.js';
import { worktreeState, patchIdOf } from './studio-worktree.js';
import { loadIssues, upsertIssue } from './studio-store.js';
import { REVIEW_VERDICTS, REVIEWER_ROLES, AUDITOR_ROLES } from './studio-review-identity.js';
import { normalizeReview, normalizeAudit } from './studio-review-parse.js';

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
export async function recordReview(dir, issueId, { verdict, by, byRole, note, report, sessionId } = {}) {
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
  // #76：派审校时记下的 reviewBindSha 才是「审校者实际看到的那一版」。
  // 副本 HEAD 仍等于它 → 优先绑它（与现 HEAD 同值，语义更明确：绑的是派单那一刻的被审对象）。
  // 不相等 → 实现者审校期间又提交了；照旧绑现 HEAD，并在回执里说清楚。
  let bound = null;
  let bindNote = '';
  let bindSha;
  let patchId = '';
  // #176：审校沙箱事实只从台账取（派单时插件落的 reviewSandbox），不认调用方参数 ——
  // 审校者能写 PASS，但不能顺手声明「我这个沙箱跑不动测试」来自证放行。
  // #183：事实按**本轮派单的 sessionId** 精确绑定，不再按时间戳挑最近一条。
  // 落账失败的那一轮以前什么都不写 → 按最近一条挑就拿到上一轮的证词（继承）。
  // 现在读侧只认自己的那条记录：没有记录、或记录标了 noLedger，一律判「本轮事实不可判」。
  let sandbox;
  let sandboxFact = 'UNKNOWN:台账读不到，无事实可判';
  try {
    const ledger = await loadIssues(dir);
    const row = (Array.isArray(ledger?.issues) ? ledger.issues : []).find((i) => String(i?.id) === id);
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
    const want = String(row?.reviewBindSha ?? '').trim();
    if (want && bound?.sha) {
      if (bound.sha === want) bindSha = want;
      else bindNote = `实现者在审校期间又提交了（派审时被审 commit ${want.slice(0, 12)}，现在 HEAD ${bound.sha.slice(0, 12)}），本次 PASS 绑的是新 HEAD。`;
    }
    // #141：内容指纹按「被审的那一版」算（reviewBindSha 优先，退到现 HEAD）。
    // 算不出就不记 —— 不许编一个值去骗合并闸。
    const bindTarget = bindSha ?? bound?.sha;
    if (row?.worktree && bindTarget) {
      const pid = patchIdOf(row.worktree, undefined, bindTarget);
      if (pid.ok && pid.patchId) patchId = pid.patchId;
    }
  } catch { /* 台账读不到就不绑定：合并闸会按 legacy 处理并给出提示 */ }
  const review = normalizeReview({
    verdict, by, note, report,
    sha: bindSha ?? bound?.sha,
    ...(patchId ? { patchId } : {}),
    ...(sandbox ? { sandbox } : {}),
    // 审校时副本就是脏的 → 被审对象里有未提交内容，而合并只认 commit，两者不是一回事。
    clean: bound ? bound.clean : undefined,
  });
  if (!review) {
    return { ok: false, code: 'BAD_VERDICT', reason: `review.verdict 只能是 ${REVIEW_VERDICTS.join(' / ')}，收到「${verdict ?? ''}」。` };
  }
  const badShas = unverifiedShas(dir, review.report ?? '');
  await upsertIssue(dir, {
    id,
    review,
    // 绑定说明（实现者审校期间又提交了）必须落台账：返回值只有调用方看得见，
    // reviewNote 才会进 upsertIssue 的展示（#76）。PASS 本来会清旧 reviewNote，
    // 有漂移说明时改为写说明，别让它在返回值里悄悄蒸发。
    ...(review.verdict === 'PASS' && !bindNote ? { reviewNote: undefined } : bindNote ? { reviewNote: bindNote } : {}),
    // 审校报告里引用的 sha 也验一遍：审校者「我看过 xxx 提交」同样可以是编的。
    ...(badShas ? { reviewUnverified: badShas } : {}),
  });
  return { ok: true, review, sandboxFact, ...(bindNote ? { note: bindNote } : {}) };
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
