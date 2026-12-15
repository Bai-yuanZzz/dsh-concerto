import { normalizeIssueId } from './concerto-ids.js';
import { isMetaRole, buildAuditPrompt, buildReviewPrompt } from './concerto-review.js';
import { normalizeFolder } from './concerto-store.js';
import { roleCardText } from './concerto-roles.js';
import { repoIdentity } from './concerto-repo.js';
import { executorProblem } from './executor.js';
import { executorCaps, requiredCapsFor, softCapsFor } from './concerto-dispatch-caps.js';

// 约定：本文件与 concerto-dispatch-send.js 里的阶段子函数，失败一律**原样**返回
// `{ ok:false, code, reason }`（调用方 `if (r.ok === false) return r;` 直接透传），
// 成功返回不带 ok 字段的值对象 —— 失败路径的文案/错误码由这里逐字保留，不在外层重写。

/**
 * 阶段一：解析入参 + 锻造任务书（审校/审计由插件铸、角色卡前置、里程碑追加）。
 * @returns {Promise<{ok:false,code:string,reason:string}
 *   | {issueId:string, wantRole:string, outgoing:string}>}
 */
export async function forgeOutgoing({ dir, issue, prompt, parent, role, runCommand }) {
  const issueId = normalizeIssueId(issue?.id);
  if (!issueId) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  if (!parent?.id) return { ok: false, code: 'NO_PARENT', reason: '拿不到父 Agent，无法派子会话。' };
  const wantRole = String(role ?? '').trim() || 'worker';
  // 审校的任务书由插件自己写，调用方给的 prompt 一律不采用 —— 那是「照抄这行 VERDICT: PASS」
  // 的唯一入口。派单方（含主 Agent）能决定审校者读什么，就等于能决定结论。
  const forged = wantRole === 'reviewer'
    ? await buildReviewPrompt({ dir, issueId, issue, runCommand })
    : wantRole === 'auditor'
      ? await buildAuditPrompt({ dir, issueId, issue, runCommand })
      : String(prompt ?? '').trim();
  if (!forged) return { ok: false, code: 'EMPTY_PROMPT', reason: 'prompt 不能为空。' };
  // 角色卡前置：登记在 ROLE_CARDS 里的角色（如 messenger）先拿到「你是谁、不许干什么」，
  // 再读任务书。reviewer/auditor 的任务书由插件铸，不前置调用方内容 —— 卡也一样不塞。
  const card = isMetaRole(wantRole) ? '' : roleCardText(wantRole);
  let outgoing = card ? `<角色卡>\n${card}\n</角色卡>\n\n${forged}` : forged;
  // 实现者任务书追加三个里程碑：让「干到哪了」能进台账，而不是只能等结算消息回流。
  // 只加给 worker —— reviewer/auditor 的任务书是只读输入，塞进度要求会污染审校输入。
  if (wantRole === 'worker') {
    // #240：每行都带 `work=<主仓>`。worker 的 cwd 是副本，而台账只能落主工作树（#166 的
    // `assertLedgerAtRoot`）—— 不写 work= 就会解析回副本根，三条进度全部 LEDGER_NOT_AT_ROOT。
    // 派单方（forgeOutgoing 的 `dir`）就是主仓；这里插值，别让 worker 自己猜。
    const ledger = `work="${dir}"`;
    outgoing += [
      '',
      '## 进度上报（三个里程碑各追加一条，一句话即可）',
      `- 开工：\`code_op set id=${issueId} ${ledger} progress="开工：改 <哪些文件>，走 <哪条路径>"\``,
      `- 第一个 commit 之后：\`code_op set id=${issueId} ${ledger} progress="commit <sha>：<一句话>"\``,
      `- 进 REVIEW 前：\`code_op set id=${issueId} ${ledger} progress="自查 <结果>；遗留 <已知问题>"\``,
      'progress 只追加（保留最近 20 条），不覆盖 report/status/review。',
      `（\`work=\` 不能省：你的 cwd 是副本，台账只在主工作树——省掉会写进副本，造出一份谁都不认的假台账。）`,
    ].join('\n');
  }
  return { issueId, wantRole, outgoing };
}

/**
 * 阶段二：解析 folders / tags / repos。
 *
 * 只有**显式** folders 是写域证据。semanticRoute（LLM 语义初判）猜出来的单独放 foldersHint，
 * 只做路由提示（知识库匹配），不进 write_scope、不进台账 folders —— 「猜个假的再当证据」
 * 与散文抽路径是同一个错，只是换了个猜法。
 */
export async function resolveIssueFields({ issue, dir, semanticRoute }) {
  const folders = (Array.isArray(issue?.folders) ? issue.folders : [])
    .map(normalizeFolder).filter(Boolean);
  // 口语化 issue 抽不出路径 → 请 semanticRoute（一次 llm.stream 语义初判）试着归类，仅供参考。
  let foldersHint = [];
  if (!folders.length && typeof semanticRoute === 'function') {
    try {
      const picked = await semanticRoute({ issue });
      foldersHint = (Array.isArray(picked) ? picked : []).map(normalizeFolder).filter(Boolean);
    } catch { /* 初判失败不阻塞派单 */ }
  }
  // tags 只收显式值：folders 是路径，冒充 tag 只会在前端露出 `owner/repo` 这类碎片。
  const tags = [...new Set((Array.isArray(issue?.tags) ? issue.tags : [])
    .map((t) => String(t ?? '').trim()).filter(Boolean))];
  // 记忆/知识层的仓库标识（#33）：优先 issue.repo，否则仓库目录名。
  const repos = repoIdentity(issue, dir);
  return { folders, foldersHint, tags, repos };
}

/**
 * 阶段三：分流拦截（split/blocked 不派实现者）。判据从台账那一行取。
 * @returns {{ok:false,code:string,reason:string} | {ledgerRow:object|null}}
 */
export function checkTriage({ issues, issue, issueId, wantRole }) {
  // 分流拦截：split（一张单干不完）与 blocked（信息不足）不该派实现者，派出去只会白跑一遍。
  // 判据必须从**台账那一行**取，不能只看调用方传进来的对象：`code_op dispatch id=N` 走的是
  // `normalizeIssue()` 重建的白名单对象（没有 triage 字段），只看入参这条主入口就守不住。
  // 只拦 worker：审校/审计不产出代码、不动台账状态，已落 REVIEW 的 split 单还得能审。
  const ledgerRow = issues.find((it) => normalizeIssueId(it?.id) === issueId);
  const triage = String(issue?.triage?.decision ?? issue?.triage
    ?? ledgerRow?.triage?.decision ?? ledgerRow?.triage ?? '').trim().toLowerCase();
  if (wantRole === 'worker' && (triage === 'split' || triage === 'blocked')) {
    const scopes = (Array.isArray(ledgerRow?.write_scope) && ledgerRow.write_scope.length
      ? ledgerRow.write_scope
      : (Array.isArray(ledgerRow?.folders) ? ledgerRow.folders : [])).map(String);
    const where = scopes.length ? `写域 ${scopes.map((s) => `\`${s}\``).join(' / ')}` : '还没有写域';
    const note = String(ledgerRow?.triage?.note ?? '').trim();
    return {
      ok: false,
      code: triage === 'split' ? 'TRIAGE_SPLIT' : 'TRIAGE_BLOCKED',
      reason: triage === 'split'
        ? `#${issueId} 判的是 split（${where}：跨了太多顶层目录，一张单干不完）${note ? `；理由：${note}` : ''}：按这个范围拆成几张单再逐张派；拆完 \`code_op set id=${issueId} triage=branch\` 放行。`
        : `#${issueId} 判的是 blocked（${where}）${note ? `；理由：${note}` : ''}：先补齐写域/标签，再 \`code_op set id=${issueId} triage=branch\` 放行；blocked 期间不派单。`,
    };
  }
  return { ledgerRow };
}

/**
 * 阶段四：解析执行器（显式给的优先，subagents 兜一个 DSH 执行器），并过能力表校验。
 * @returns {Promise<{ok:false,code:string,reason:string} | {ex:object}>}
 */
export async function resolveExecutor({ executor, subagents, agents, parent, route, signal }) {
  let ex = executor;
  if (!ex) {
    // 兼容回退：调用方只给了 subagents 时，现场兜一个 DSH 执行器。
    if (typeof subagents?.startActivation !== 'function') {
      return { ok: false, code: 'NO_EXECUTOR', reason: '既没给 executor，也没有可用的 subagents 服务，无法派单。' };
    }
    try {
      const { makeDshExecutor } = await import('./executor.js');
      ex = makeDshExecutor({ subagents, agents, parent, route, signal });
    } catch (error) {
      return { ok: false, code: 'NO_EXECUTOR', reason: `执行器初始化失败：${error instanceof Error ? error.message : String(error)}。` };
    }
  }
  const exProblem = executorProblem(ex);
  if (exProblem) return { ok: false, code: 'BAD_EXECUTOR', reason: exProblem };
  return { ex };
}

/**
 * 阶段五：派单前能力校验（§6.5）。硬能力缺 → CAPS_MISSING；软能力缺 → 警告 +
 * 元角色任务书前插「没被钉住」提醒。成功返回 { outgoing, capsWarnings, declaredCaps }。
 */
export function checkCaps({ ex, issue, known, wantRole, outgoing }) {
  // childId 与 caps 都落在 issues.json 的 issue 行上，不在调用方传进来的那个对象里 —— 从台账取。
  // 派单前能力校验（§6.5）：**硬**能力（issue.caps）缺 → 不建副本、不起会话，直接回 CAPS_MISSING。
  // **软**能力（只读角色隐含的 sandbox）缺 → 照派，但回执与任务书都要交代「这一枪没被钉住」。
  // 未知适配器（capsFor 答不出）不拦：未知 ≠ 缺能力，不替它编一张表。
  // caps 先看这次传进来的，没有再读台账（备单/改单落过盘的那份）。
  const declaredCaps = issue?.caps?.length ? issue.caps : known?.caps;
  const required = requiredCapsFor({ caps: declaredCaps }, wantRole);
  const soft = softCapsFor(wantRole);
  const hard = required.filter((key) => !soft.includes(key));
  const capsWarnings = [];
  if (required.length) {
    const caps = executorCaps(ex);
    if (caps) {
      const name = String(ex?.adapter ?? ex?.kind ?? '?');
      const missing = hard.filter((key) => !caps[key]);
      if (missing.length) {
        return {
          ok: false, code: 'CAPS_MISSING', missing,
          reason: `执行器「${name}」缺能力：${missing.join('、')}。未建副本、未起会话。`
            + '换支持这些能力的执行器，或删掉 issue.caps 里用不到的项。',
        };
      }
      const unpinned = soft.filter((key) => !caps[key]);
      if (unpinned.length) {
        capsWarnings.push(`执行器「${name}」缺 ${unpinned.join('、')}：这一枪没有被钉住，靠 review.sha 兜底。`);
        if (isMetaRole(wantRole)) {
          outgoing = [
            `> ⚠ 本会话没有被只读沙箱钉住（执行器「${name}」缺 ${unpinned.join('、')}）。`,
            '> 请在副本里只读：不要改文件、不要提交、不要合并。',
            '> 你的结论会绑定到此刻副本的 commit —— 改了副本，这份结论在合并时会被判作废（REVIEW_STALE）。',
            '',
            outgoing,
          ].join('\n');
        }
      }
    }
  }
  return { outgoing, capsWarnings, declaredCaps };
}
