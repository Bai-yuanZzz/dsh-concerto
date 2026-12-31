/**
 * 审校与审计结论的解析与归一：VERDICT 行、报告截断、台账字段校验。
 *
 * 从 lib/concerto-review.js 拆分而来（#117），纯搬家，未改逻辑。
 */

import { REVIEW_VERDICTS, AUDIT_VERDICTS } from './concerto-review-identity.js';

/** 归一化 audit 字段（枚举校验）；非法返回 null。 */
export function normalizeAudit(audit) {
  const verdict = String(audit?.verdict ?? '').trim();
  if (!AUDIT_VERDICTS.includes(verdict)) return null;
  const note = String(audit?.note ?? '').trim();
  const report = trimReport(audit?.report);
  return {
    verdict,
    by: String(audit?.by ?? '').trim(),
    at: String(audit?.at ?? '').trim() || new Date().toISOString(),
    ...(note ? { note } : {}),
    ...(report ? { report } : {}),
  };
}
/**
 * 从子会话报告里取 `VERDICT: PASS|FAIL` —— 取**最后一次**出现的那处。
 *
 * 上一版只认「最后一行非空内容」：reviewer 写完 `VERDICT: PASS` 再补一句「以上是结论」，
 * 合法审校就取不到结论、被当成「没结论」拒合。
 *
 * #447：结论也常被写在同一行的句末 —— `#445 审校完成 · VERDICT: PASS`、
 * `#435 审校完成，报告已发给 lead。**VERDICT: PASS**`。行首锚定把这两类**真实**结算文本
 * 判成「没结论」（#435 第 3 轮那条 `verdict-missing` 就是这么来的）。
 * 但「前面是一句的结尾」不够严（#447 复审用真实 import 打出来的三个假阳性）：
 * `上一轮结论是 PASS。VERDICT: PASS 那行是旧的，本轮我没给结论。`、
 * `上一轮我判了 FAIL。VERDICT: FAIL 之后又补了件，本轮未出结论。`、
 * `标签写在任务书里。VERDICT: PASS|FAIL` —— 都是「我没给结论」却被判成有结论。
 * 所以采信条件是**命中一路延续到行尾**：
 * - 前面：行首（容忍 `> * ` # _ -` 这类标记）或一句的结尾（`。！？；;!?·`）；
 * - 后面：只许留空白、markdown 收尾标记（`*` 反引号 `_`）与句号。
 * 续写的字样一律不采信（上面三条、`VERDICT: PASS 后接说明`、`PASS/FAIL` 模板）。
 * 取向始终是**宁可误判成没结论**：结论要么独占一行、要么收在句末把话说完。
 * @returns {'PASS'|'FAIL'|null}
 */
export function parseVerdict(report) {
  const re = /VERDICT[ \t]*[:：][ \t*`]*(PASS|FAIL)(?![A-Za-z])/gi;
  // 前面到句末边界为止（行首标记 或 一句的结尾）。
  const leadOk = /(^|[。！？；;!?·])[ \t>*`#_|-]*$/u;
  // 后面必须延续到行尾：只容忍空白、markdown 收尾标记与句号。
  const tailOk = /^[ \t*`_]*[.。]?[ \t*`_]*$/u;
  let found = null;
  for (const raw of String(report ?? '').split(/\r?\n/)) {
    const line = String(raw ?? '').trim();
    for (const m of line.matchAll(re)) {
      if (!leadOk.test(line.slice(0, m.index))) continue;
      if (!tailOk.test(line.slice(m.index + m[0].length))) continue;
      found = String(m[1]).toUpperCase();
    }
  }
  return found;
}

/**
 * 从审校/审计报告里取 `TEST-COVERAGE: executed=<n>/<m>` —— 取**最后一次**出现的那处。
 *
 * #173：审校 PASS 可能建立在「验证命令根本没跑成」之上（只读沙箱起不了子进程），
 * 而报告里没有任何字段区分「全跑过」与「跑了 2/9」。这串是机器可解析的覆盖率声明：
 * n=真执行了的验证命令数，m=试图执行的验证命令总数。
 * #409：**不再锚行首** —— `#402` 的报告把声明接在正文后面（`…副本干净。TEST-COVERAGE: executed=16/18`），
 * 行首锚定把一条合规的 PASS 判成「报告没这行」，唯一的机器出口就被逼成 `skipReview=true`
 * （跳过整道审校闸）。报告是人的叙述、不是协议字段：全篇能解析出数字就算（冒号容忍全角）。
 * `VERDICT:` 的采信边界独立于这里（#447）：前面到句末边界、后面一路延续到行尾 —— 见
 * `parseVerdict`。那条挡的是「正文里续写引用旧结论」，与「这串写在哪儿」不是一回事。
 * 没有这串返回 null（合并闸按 legacy / 漏写处理）。
 * @returns {{executed:number, total:number}|null}
 */
export function parseTestCoverage(report) {
  const re = /TEST-COVERAGE[ \t]*[:：][ \t*`]*executed[ \t]*=[ \t]*(\d+)[ \t]*\/[ \t]*(\d+)/gi;
  const last = [...String(report ?? '').matchAll(re)].pop();
  return last ? { executed: Number(last[1]), total: Number(last[2]) } : null;
}

/**
 * #476（E2）：审校报告里的 `PROBE-AUDIT:` 行 —— 与 `parseVerdict` 同口径（取全文最后一次
 * 出现，行首可带 `> * ` # _ -` 这类标记或写在句末），冒号后到行尾是要点。
 * - `PROBE-AUDIT: 已核：<文件:行> 有正控，control=…` → {kind:'checked'}
 * - `PROBE-AUDIT: 无：本次没有计数型断言` → {kind:'none'}
 * 没有这行返回 null（老报告 / 没写）。
 * @returns {{kind:'none'|'checked', text:string}|null}
 */
export function parseProbeAudit(report) {
  const re = /PROBE-AUDIT[ \t]*[:：][ \t*`]*(.+?)[ \t*`]*$/i;
  const leadOk = /(^|[。！？；;!?·])[ \t>*`#_|-]*$/u;
  let found = null;
  for (const raw of String(report ?? '').split(/\r?\n/)) {
    const line = String(raw ?? '').trim();
    const m = line.match(re);
    if (!m) continue;
    if (!leadOk.test(line.slice(0, m.index))) continue;
    found = m[1].trim();
  }
  if (found === null) return null;
  const kind = /^(无|none)(?![A-Za-z])/i.test(found) ? 'none' : 'checked';
  return { kind, text: found };
}

/** 审校/审计报告进账本的上限：再长就截断，台账不是日志仓库。 */
export const REPORT_MAX = 8000;

/** 正文归一（去首空行与尾空白），截断判定与 trimReport 共用同一份口径。 */
function reportBodyText(report) {
  const text = typeof report === 'string' ? report : String(report?.text ?? '');
  return text.replace(/^\s*\n/, '').replace(/\s+$/, '');
}

/** 归一后的正文是否超过台账上限：按原文长度明确判断，不靠正文里有没有截断标记猜。 */
export function reportTruncated(report) {
  return reportBodyText(report).length > REPORT_MAX;
}

export function trimReport(report) {
  const body = reportBodyText(report);
  if (!body) return '';
  if (body.length <= REPORT_MAX) return body;
  // 只留头会把尾部的高危表格行切掉，而闸只读这份副本 —— 头尾各留一半。
  const half = Math.floor((REPORT_MAX - 16) / 2);
  return `${body.slice(0, half)}\n…(truncated)…\n${body.slice(-half)}`;
}

/**
 * #439：结论是从哪儿解析出来的。
 * - `settlement-text`：结算事件里那份最终文本（默认口径，历史台账没有这个字段 = 这条）；
 * - `session-message`：该会话本轮自己发出去的消息正文（报告走 message 通道、结算文本只剩一句「已发给你」）。
 * 枚举而不收自由文本：合并回执与事后追责都要靠它判「这个 verdict 有没有正文撑腰」。
 */
export const REVIEW_VERDICT_SOURCES = ['settlement-text', 'session-message'];

/** 归一化 review 字段（枚举校验）；非法返回 null。 */
export function normalizeReview(review) {
  // 严格比对原值：之前只 toUpperCase()，手改 issues.json 写个 "pass" 也能过闸。
  const verdict = String(review?.verdict ?? '').trim();
  if (!REVIEW_VERDICTS.includes(verdict)) return null;
  const note = String(review?.note ?? '').trim();
  const report = trimReport(review?.report);
  const truncated = reportTruncated(review?.report);
  // 绑定对象：审的那一枪记在哪个 commit 上。老台账（没有 sha）保持原样 —— 合并闸按 legacy 放行并在回执提示。
  const sha = String(review?.sha ?? '').trim();
  // #141：被审 diff 的内容指纹。sha 变了但 patch-id 相同 = 内容等价（rebase / 无关提交），
  // 合并闸据此迁移 PASS 而不空转重审。没有就保持缺失（旧台账走 legacy 放行）。
  const patchId = String(review?.patchId ?? '').trim();
  // #379：这次算 patch-id 用的**基线名**（写侧落账，如 `origin/main`、`refs/heads/main`）。
  // 闸侧只读这个字段来定基线 —— 让闸跟随写侧，两侧才必然同名；反过来让写侧猜将来的 PR base 是不可能的。
  // 只接受带来源的引用形态：裸分支名（`main`）会被 reviewBaseRef 重新解析成 origin 优先，
  // 那样「落账的基线」和「实际用来算的基线」就可能不是同一个，等于没记。
  const patchBase = String(review?.patchBase ?? '').trim();
  // #379（判据 state-probe-failopen）：写侧算不出内容指纹时落下的「判不了」事实（`UNKNOWN:<code>`）。
  // 只认这一个前缀形态：它决定合并闸判哪条拒（REVIEW_UNVERIFIED 而不是「内容变了」），
  // 所以不接受自由文本 —— 手改台账不能顺手把判不了改写成一句听起来合理的说明。
  const patchBaseNote = String(review?.patchBaseNote ?? '').trim();
  // #383（#379 审校 LOW）：基线名是「怎么定下来的」—— `origin/HEAD → origin/develop（远端默认分支）`
  // 或「origin 上没有 main，回落到本地 main」。它是**说明**不是判据（闸侧只看 `patchBase` 与
  // `patchBaseNote`），所以收的是单行短文本，不进 UNKNOWN 那条机器前缀。
  const baseNote = String(review?.baseNote ?? '').trim();
  // #176：审校沙箱事实（{mode, spawnBlocked}）。唯一的写入方是派单那一步（台账 issue.reviewSandbox），
  // recordReview 再把它搬进来 —— 调用方（含实现者、审校自己）传的 sandbox 不参与，报告文本更不参与。
  const sandbox = review?.sandbox;
  return {
    verdict,
    by: String(review?.by ?? '').trim(),
    // #330 复审：normalizeReview 会被合并闸反复调用，缺 at 的旧记录不能每次现取时间 ——
    // 否则 reviewSkipIdentity 的 reviewAt 每次都变，skip 留痕永远判 stale、无法继承。
    // 从记录内稳定字段派生（startedAt），仍缺则为空串；新记录的 at 由 recordReview 显式盖。
    at: String(review?.at ?? '').trim() || String(review?.startedAt ?? '').trim() || '',
    ...(note ? { note } : {}),
    // 报告正文是「人工级高危」的唯一来源；不落账本，规则 5 就永远扫不到。
    ...(report ? { report } : {}),
    // #299：截断事实显式落字段，PR 回写据此加提示（不再从正文里猜 truncated 串）。
    ...(truncated ? { reportTruncated: true } : {}),
    ...(/^[0-9a-f]{7,40}$/.test(sha) ? { sha } : {}),
    ...(/^[0-9a-f]{40,64}$/.test(patchId) ? { patchId } : {}),
    ...(/^(refs|origin)\/[A-Za-z0-9._/-]{1,190}$/.test(patchBase) ? { patchBase } : {}),
    // 判不了要能传到闸上：这条白名单漏了它，写侧写得再明确也会在这一步被摊平掉（等于静默）。
    ...(/^UNKNOWN:[A-Za-z0-9_.:-]{1,80}$/.test(patchBaseNote) ? { patchBaseNote } : {}),
    ...(/^[^\r\n]{1,200}$/.test(baseNote) ? { baseNote } : {}),
    // #194：结论检出的那棵树。headSha = 记录结论时副本 HEAD（干净时与 sha 同值）；
    // dirty 恒为布尔（false = 干净，是常态也要写出来，否则「没写」和「不知道」分不开）。
    ...(/^[0-9a-f]{7,40}$/.test(String(review?.headSha ?? '').trim()) ? { headSha: String(review.headSha).trim() } : {}),
    // 旧台账的 clean:false 迁移成 dirty:true（同一个事实，只是当年没拒写）。
    dirty: review?.dirty === true || review?.clean === false,
    // #194：审校区间的**起点** —— 派单那一刻副本停下的那棵树（派单是唯一写入口）。
    // 结论必须与它同值，否则「审的时候读的是 A、结论落下时 HEAD 已经是 B」无从证伪。
    ...(/^[0-9a-f]{7,40}$/.test(String(review?.startedAtSha ?? '').trim())
      ? { startedAtSha: String(review.startedAtSha).trim() } : {}),
    ...(String(review?.startedAt ?? '').trim() ? { startedAt: String(review.startedAt).trim() } : {}),
    // #439：结论的来源（不写 = `settlement-text`，不给历史台账补字段）。
    ...(REVIEW_VERDICT_SOURCES.includes(String(review?.verdictSource ?? '').trim())
      ? { verdictSource: String(review.verdictSource).trim() } : {}),
    // 起点脏不需要单独记：派单会先把副本的未提交改动提交掉再出草稿，审校者读到的就是那个 commit。
    ...(sandbox ? { sandbox: normalizeSandboxFact(sandbox) } : {}),
  };
}

/**
 * 报告里有没有一处 `VERDICT:` 标记（不管它的值解析得出 PASS/FAIL 没有）。
 *
 * #449：这条判据原先在 `lib/concerto-review-bounce.js` 里自己写了一份行首锚定正则，
 * 与 `parseVerdict` 各写一遍 —— 两处口径一改就分叉：#447 把采信边界放宽到「收在一句句末」后，
 * 行中的 `结论：VERDICT: PASS` 被 `parseVerdict` 判空、被那份判据判「没写」，
 * gap.reason 于是记成 `verdict-missing`（「你根本没写」）而不是 `verdict-unparsed`（「写了没解析出」）。
 * 判据只留一份：这里认的是**标记本身**（全篇任意位置，冒号容忍全角），比采信边界宽一档 ——
 * 宽的那侧只可能多报 `verdict-unparsed`，不会反过来把「写错了」说成「没写」。
 * 引用旧结论里出现 VERDICT 字样也会算「有标记」：两个 reason 都是「重派一次审校」，
 * 措辞的精度不值得换一份会漂的复制品。
 */
export function hasVerdictMarker(report) {
  return /VERDICT[ \t]*[:：]/i.test(String(report ?? ''));
}

/**
 * #187：沙箱事实归成三态 —— **不删键**。
 *
 * 以前缺 `spawnBlocked` 布尔（手改台账 / 老格式 / 某轮派单没落全）时整块被 `...({})` 摊平掉，
 * 键直接消失：于是「钉住了但没记下来」与「根本没钉」在台账里长得一模一样，谁都得靠回忆现场。
 * 现在：
 * - 已知 = `{mode, spawnBlocked:boolean}`（mode 是从档位表查出来的，见 sandboxBlocksSpawn）；
 * - 未知 = `{mode, spawnBlocked:null, source:'unknown', why}`（键保留，`why` 说清缺哪一条）；
 * - 压根没有 sandbox 字段（老台账 / CLI 执行器）= 返回 undefined，不凭空造一条事实。
 * 合并闸只认 `spawnBlocked === true`，所以三态里的 null 依旧不是证明。
 */
function normalizeSandboxFact(sandbox) {
  const mode = String(sandbox?.mode ?? '').trim();
  const blocked = sandbox?.spawnBlocked;
  if (mode && typeof blocked === 'boolean') return { mode, spawnBlocked: blocked };
  const why = !mode ? '缺 mode（不知道钉的是什么档位）' : 'spawnBlocked 不是布尔（不知道能不能起子进程）';
  return { mode: mode || null, spawnBlocked: null, source: 'unknown', why };
}
