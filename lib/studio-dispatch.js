/**
 * 后台派单（纯函数 + 可注入服务，模块内不直接碰宿主）。
 *
 * 设计（用户 m18382 拍板 region 退役）：**一条 issue 一根分支一个副本**，默认并行分叉、
 * 派单时不预判冲突（照 GitHub 的做法，撞车留到合并时暴露）。
 *   - 同一条 issue 再派 → 追回它自己的持久子会话（= 往同一个 PR 推新提交）。
 *   - 另一条 issue → 新开子会话 + 新副本，互不等待。
 *   - 在飞的（RUNNING）单数 ≤ MAX_GROUPS。
 *   - 仓库级 `queue: true`（issues.json wrapper）= 整仓串行：有在飞单就不接新单。
 *
 * 归属轴是「仓库」（多仓工作区由调用方解析出 dir），不再有 region。
 *
 * 「谁是父 Agent」：子会话必须有 parent（SubagentStartRequest.parent: Agent）。
 * 本模块不自己造父 —— parent 由调用方传入（前台工作区 Agent）。
 *
 * 硬约束：不加 `export default`（cordis unwrapExports 会取 default）。
 */

// 循环依赖是既有的（studio-heartbeat 反过来 import 本模块的 worktreeState）；
// 本模块只在 landMerge 内部调用它，模块求值期不碰，安全。

/** 同时在飞（RUNNING）的单数上限。 */
import { mintChildId, normalizeIssueId } from './studio-ids.js';
import { isMetaRole, buildAuditPrompt, buildReviewPrompt, unverifiedShas } from './studio-review.js';
import { ensureWorktree, gitGate, makeReviewScratch, commitWorktreePending, cleanupReviewScratch, cleanupWorkspace } from './studio-worktree.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadIssues, upsertIssue, getIssue, normalizeFolder } from './studio-store.js';
import { markOf, markChild } from './session-roles.js';
import { executorProblem } from './executor.js';
import { capsFor } from './adapters/index.js';
// 合并 main（#89 拆分）后：notManagedLine/checkDiff/formatReport/loadConstraints 随
// mergeWorkspace 一起搬去了 studio-gates-merge.js，EXPERIENCE_ASK/REPORT_FORMAT_ASK 去了
// studio-review.js —— 本文件里只剩 import、没有使用，一并去掉，避免留死引用。
import { materializeKnowledge, listKnowledge, bumpUsed, signalFromIssue } from './studio-knowledge.js';
import { harvestAndStore } from './studio-experience.js';
import { tail } from './runner.js';
import { roleCardText } from './studio-roles.js';
import { repoIdentity } from './studio-repo.js';
import { clearCleanedWorkspace } from './studio-pr.js';
import { forceHeartbeat } from './studio-heartbeat.js';

export const MAX_GROUPS = 2;

/** folders 的末段路径名，作为知识 tags 的匹配依据：`web/src/pixel` → `pixel`。 */
function folderTags(folders) {
  return [...new Set((Array.isArray(folders) ? folders : [])
    .map((f) => String(f ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).pop())
    .filter(Boolean))];
}

/**
 * 把两段注入渲染成文本。任一为空就不出标题 —— 空标题比没有更吵。
 * @param {{events?:object[], knowledge?:object[]}} data
 */
export function renderInjection({ events = [], knowledge = [] } = {}) {
  const parts = [];
  if (events.length) {
    parts.push([
      '## 最近活动（事实，仅供衔接）',
      ...events.map((e) => {
        const ts = String(e?.ts ?? '').slice(0, 16).replace('T', ' ');
        const no = e?.issue ? `#${e.issue}` : '';
        const text = String(e?.summary ?? e?.text ?? '').replace(/\s+/g, ' ').slice(0, 120);
        return `- ${[ts, no, text].filter(Boolean).join(' ')}`;
      }),
    ].join('\n'));
  }
  if (knowledge.length) {
    parts.push([
      '## 相关经验（未必适用，判断后再用）',
      ...knowledge.map((k) => {
        const tag = Array.isArray(k?.tags) && k.tags.length ? k.tags[0] : '经验';
        const from = Array.isArray(k?.source) ? k.source.find((s) => s?.issue) : null;
        return `- [${tag}] ${String(k?.rule ?? '').slice(0, 200)}${from ? `（issue#${from.issue} 发现）` : ''}`;
      }),
    ].join('\n'));
  }
  return parts.join('\n\n');
}

/** 读最近活动（#21 提供，#33 起按仓库收窄）。不存在就跳过，等 S1 落地后自动接上。 */
async function readRecentSafe(root, n = 3, { repos } = {}) {
  try {
    // TODO(#21): readRecentEvents 由记忆层提供；事件实现在 studio-memory-events.js
    // （studio-memory.js 只 import 未 export，此前 mod.readRecentEvents 恒 undefined → 注入段恒空，#33 顺手修掉）。
    const mod = await import('./studio-memory-events.js');
    if (typeof mod.readRecentEvents !== 'function') return [];
    const list = await mod.readRecentEvents(root, n, { repos });
    return Array.isArray(list) ? list.slice(-n) : [];
  } catch {
    return [];
  }
}

/** 绝不注入经验段的角色：任务书必须完全由插件铸（#11），否则实现者能用 `- [经验]` 往审校 prompt 里塞话。 */
const NO_EXPERIENCE_ROLES = new Set(['reviewer', 'auditor']);

/**
 * 派单注入：最近活动 + 相关经验 top-5。任何一步失败只丢对应的段。
 *
 * 不在这里写盘（不 bumpUsed）：本函数在派单校验之前就可能被调用，派单失败不该给条目加命中。
 * 调用方拿到 ids，等会话真的起来以后再 `bumpUsed`。
 *
 * @param {string} root
 * @param {{role?:string, folders?:string[], repos?:string[]}} opts
 * @returns {Promise<{text:string, ids:string[]}>}
 */
export async function buildInjection(root, { role, folders, repos } = {}) {
  const roleName = String(role ?? '').trim() || 'worker';
  // 审校任务书必须完全由插件铸（#11）：经验与最近活动都不注入。
  if (NO_EXPERIENCE_ROLES.has(roleName)) return { text: '', ids: [] };
  const events = await readRecentSafe(root, 3, { repos });
  let knowledge = [];
  try {
    // 相关性 = folders 末段名 ∪ 角色名 ∪ 仓库标识（#33，读 entry.repos）。
    const res = await listKnowledge(root, { tags: folderTags(folders), roles: [roleName], status: 'active', limit: 5, repos });
    knowledge = res.items;
  } catch { /* 知识库坏掉不影响派单 */ }
  return { text: renderInjection({ events, knowledge }), ids: knowledge.map((k) => k.id) };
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
export function decideDispatch(issues, isLive, issue, role, roleOf) {
  const live = (id) => id !== null && (typeof isLive !== 'function' || isLive(id));
  const want = String(role ?? '').trim() || 'worker';
  const own = issue?.childId ? String(issue.childId) : null;
  // 审校/审计必须独立：这类角色绝不追回实现者自己的会话（那叫自审），一律新建。
  // 其余角色只在「role 与本单上次登记的 role 一致」时追回，避免把审校指令投给实现者。
  const ownRole = String(issue?.role ?? '').trim() || 'worker';
  const liveRole = own && typeof roleOf === 'function' ? String(roleOf(own) ?? '').trim() : '';
  // 活会话本身就是 reviewer/auditor → 永不追回（拿它写代码等于让审校自己实现自己出结论）。
  if (isMetaRole(liveRole)) return { mode: 'create', childId: null, sameIssue: false };
  if (!isMetaRole(want) && want === ownRole && live(own)) return { mode: 'reuse', childId: own, sameIssue: true };
  return { mode: 'create', childId: null, sameIssue: false };
}

/**
 * 从 folders 派生 `write_scope`（显式声明的优先，不被派生值覆盖）。
 *
 * 派生规则：`<folder>/**`。这是**记账**不是执法 —— 合并闸只按台账上已声明的 scope
 * 判越界；存量单没有 write_scope 时判据自己会跳过并记 warning（不误判 FAIL）。
 *
 * @param {object} issue
 * @param {string[]} folders 已归一化的 folders
 * @returns {string[]}
 */
export function deriveWriteScope(issue, folders) {
  const norm = (s) => String(s ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const explicit = (Array.isArray(issue?.write_scope) ? issue.write_scope : []).map(norm).filter(Boolean);
  if (explicit.length) return [...new Set(explicit)];
  const derived = (Array.isArray(folders) ? folders : []).map(normalizeFolder).filter(Boolean).map((f) => `${f}/**`);
  return [...new Set(derived)];
}

/** 在飞单数 = RUNNING 状态的 issue 数。 */
export function runningCount(issues) {
  return (Array.isArray(issues) ? issues : [])
    .filter((item) => String(item?.status ?? '').toUpperCase() === 'RUNNING').length;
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
export function executorCaps(executor) {
  const own = executor?.caps;
  if (own && typeof own === 'object') return { ...own };
  const name = String(executor?.adapter ?? executor?.kind ?? '').trim();
  return name ? capsFor(name) : null;
}

/**
 * 这一单要求的能力：`issue.caps`（数组，显式声明）+ 只读角色隐含的 `sandbox`。
 *
 * 分两档（用户 m32912 拍板方案 B）：
 *   - **硬**：`issue.caps` 里写了的 —— 缺了直接拒，那是调用方明确要求的能力。
 *   - **软**：只读角色隐含的 `sandbox` —— 缺了不拒，派单继续，但回执与任务书都要说清
 *     「这一枪没被钉住」。不做硬拦的原因：CLI 执行器没有 Session，永远钉不住，
 *     硬拦等于让那条路上的审校闸永远满足不了，只能 skipReview —— 比软着陆更糟。
 *     真正的保证改由 `review.sha` 承担：审校者若改了副本，合并时 HEAD 对不上即 `REVIEW_STALE`。
 *
 * @param {object} issue
 * @param {string} role
 * @returns {string[]}
 */
export function requiredCapsFor(issue, role) {
  const required = (Array.isArray(issue?.caps) ? issue.caps : [])
    .map((key) => String(key ?? '').trim()).filter(Boolean);
  if (isMetaRole(role)) required.push('sandbox');
  return [...new Set(required)];
}

/** 只读角色隐含、但缺了不拒的能力（见 requiredCapsFor 的说明）。 */
export function softCapsFor(role) {
  return isMetaRole(role) ? ['sandbox'] : [];
}

/**
 * 派一个 issue 到它该去的持久子会话。
 *
 * @param {object} opts
 * @param {string} opts.dir            仓库目录（台账所在）
 * @param {{id:string,title?:string,folders?:string[],tags?:string[]}} opts.issue
 * @param {string} opts.prompt         本次投给子会话的任务正文
 * @param {object} opts.parent         父 Agent（前台工作区会话）
 * @param {object} [opts.executor]     执行器（lib/executor.js）：派单只认它的 start/send/list/isLive，
 *                                     于是 DSH 子 Agent、本机 CLI、别的 Agent 都能挂进同一套流程
 * @param {object} [opts.subagents]    host subagents 服务（没给 executor 时用它兜一个 DSH 执行器）
 * @param {object} [opts.agents]       host agents 服务（判 childId 是否还活）
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.maxGroups]
 * @param {(childId:string)=>Promise<string>|string} [opts.memoryFor] 读该子会话上次落盘的结论（冷恢复用）
 * @returns {Promise<{ok:true, mode:string, childId:string, worktree?:string, tags?:string[]}
 *                 | {ok:false, code:string, reason:string}>}
 */
export async function dispatchIssue({
  dir, issue, prompt, parent, executor, subagents, agents, signal, route, maxGroups = MAX_GROUPS, role = 'worker',
  promptPrefix = '', promptAnchor = '', semanticRoute = null, runCommand = null, memoryFor = null, proposeGitInit = false,
}) {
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
    outgoing += [
      '',
      '## 进度上报（三个里程碑各追加一条，一句话即可）',
      `- 开工：\`code_op set id=${issueId} progress="开工：改 <哪些文件>，走 <哪条路径>"\``,
      `- 第一个 commit 之后：\`code_op set id=${issueId} progress="commit <sha>：<一句话>"\``,
      `- 进 REVIEW 前：\`code_op set id=${issueId} progress="自查 <结果>；遗留 <已知问题>"\``,
      'progress 只追加（保留最近 20 条），不覆盖 report/status/review。',
    ].join('\n');
  }
  let folders = (Array.isArray(issue?.folders) ? issue.folders : [])
    .map(normalizeFolder).filter(Boolean);
  // 口语化 issue 抽不出路径 → 请 semanticRoute（一次 llm.stream 语义初判）试着归类出 folders。
  if (!folders.length && typeof semanticRoute === 'function') {
    try {
      const picked = await semanticRoute({ issue });
      folders = (Array.isArray(picked) ? picked : []).map(normalizeFolder).filter(Boolean);
    } catch { /* 初判失败不阻塞派单 */ }
  }
  // tags 只收显式值：folders 是路径，冒充 tag 只会在前端露出 `owner/repo` 这类碎片。
  const tags = [...new Set((Array.isArray(issue?.tags) ? issue.tags : [])
    .map((t) => String(t ?? '').trim()).filter(Boolean))];
  // 记忆/知识层的仓库标识（#33）：优先 issue.repo，否则仓库目录名。
  const repos = repoIdentity(issue, dir);

  // 两段注入（最近活动 + 相关经验）在**校验通过、真要发**的时候才算 ——
  // 放前面会让被 git 闸/在飞闸挡回去的派单也给知识条目加命中，还会白读盘。

  const data = await loadIssues(dir);
  const issues = data.issues;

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

  // 「这条 issue 记录的 childId 还能不能追回」的判据。
  // 旧实现只看 `agents.get(childId)` —— 子会话干完一单进入 idle 后会从「活 Agent 注册表」
  // 消失，于是永远判成 create，新铸 childId 另开枝杈，持久复用形同虚设（用户 m04482 报的 bug）。
  // 正确判据：执行器的「持久子会话目录」里有它，或它当前仍活着。
  // 谁来答这个问题由执行器决定（DSH 子 Agent / 本机 CLI / 别的 Agent 各有一套），
  // 本模块只认 ex.isLive —— 于是这套工作方式不再捆绑 DSH（用户 m14694）。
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

  // childId 与 caps 都落在 issues.json 的 issue 行上，不在调用方传进来的那个对象里 —— 从台账取。
  const known = ledgerRow ?? null;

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


  // 先把目录探一次（异步），再让同步的 isLive 用这份快照。
  try { await ex.list({ signal }); } catch { /* 目录不可用时执行器自己会保守判活 */ }
  const isLive = (id) => {
    try { return ex.isLive(String(id)) !== false; } catch { return true; }
  };
  // roleOf 看活会话的真实标记：台账上的 role 可能跟实际会话对不上（手工 set childId 的路径）。
  const plan = decideDispatch(issues, isLive, known, wantRole, (id) => markOf(id)?.role);

  // 仓库级串行闸：queue 开着且另有在飞单 → 不接新单（同一条 issue 追回自己不受限）。
  // 元角色（审校/审计）不产出代码、不改台账状态，不该被「有单在飞」挡住 —— 挡住等于没人在审。
  if (!isMetaRole(wantRole) && data.queue === true && plan.mode === 'create' && runningCount(issues) >= 1) {
    return {
      ok: false, code: 'REPO_QUEUED',
      reason: `仓库开了串行（queue:true）且还有 ${runningCount(issues)} 单在飞，等它结算再派。`,
    };
  }

  let childId;
  let mode = plan.mode;
  // 只读沙箱是否真的钉上了。审校恒走 create 分支，所以这里只有 create 会置 true。
  let sandboxPinned = false;
  // 副本（用户定的「一单一副本」）：子会话永远钉在副本上改，绝不碰真实工作目录。
  // 复用时沿用本单 issue 行记的副本；create 时新建一份并记到 issue 行。
  let worktree = plan.mode === 'reuse' ? (known?.worktree ?? null) : null;
  let reviewScratch = null;
  // #74：派审校/审计前把副本未提交改动落成的那个 commit（{committed, sha}），回执透传给调用方。
  let pendingCommit = null;

  // 目标目录必须是 git 仓库：没 git 就没有分支与合并，派单无从谈起。
  const gate = await gitGate(dir, issueId, runCommand, proposeGitInit, Boolean(issue?.gitInitAsked));
  if (gate) {
    if (gate.code === 'GIT_INIT_PROPOSE') {
      try { await upsertIssue(dir, { id: issueId, gitInitAsked: true }); } catch { /* 记不上也问一次无妨 */ }
    }
    return { ok: false, code: gate.code, reason: gate.reason };
  }

  // 开一份新副本：`git worktree add`（同仓库分支，几乎零成本）。
  // create 分支用它；reuse 分支在「上一轮结算把副本清掉了」时也用它 ——
  // 一单一副本下，结算必然删副本（PR 建成 / FAILED 都走 cleanupWorkspace），
  // 而 issue 行的 childId 还留着，于是下一单会判成 reuse 却拿到一个已删除的路径。
  // 这里重建副本、仍把消息发给老子会话，上下文复用不受影响。
  // 派单路径永远**复用**已存在的副本，绝不删了重开：副本里常躺着实现者未提交的改动，
  // 而 reviewer 恒 create 且路径固定（`.coordinate/worktrees/issue-N`）——
  // 以前这里 remove --force 再 add，等于派一次审校就把实现成果整棵抹掉，
  // reviewer 审干净树写 PASS、合并无内容，闸被实质绕过（reviewer 实际复现过两次）。
  const makeWorkspace = () => ensureWorktree(dir, issueId, runCommand, { reuseIfExists: true });

  // 把子 Agent 自己上次的结论读回来垫在指令前面。冷恢复（换进程 / 追回 idle 子会话）时，
  // 子会话的对话上下文已经没了，只剩这份落盘记忆 —— 不读回来等于白记。
  // 读取由调用方注入（本模块不直接碰记忆层），读不到就当没有。
  const withMemory = async (id, text) => {
    if (typeof memoryFor !== 'function') return text;
    try {
      const mem = await memoryFor(id);
      const body = typeof mem === 'string' ? mem.trim() : '';
      return body ? `## 你上次的结论（本会话记忆）\n${body}\n\n${text}` : text;
    } catch { return text; }
  };

  // 已有结论物化进副本，任务书只留路径（grape 的做法：经验不进提示词，进工作目录）。
  // 写不进去就当没有 —— 记忆是加速器，不是派单的前置条件。
  const knowledgeFor = (wt) => {
    try {
      return materializeKnowledge({ worktree: wt, repoRoot: dir, role: wantRole }).pointer;
    } catch { return ''; }
  };

  // 两段注入延后到真要发时才算（见上方注释），这里只留取用器。
  const getInjection = () => buildInjection(dir, { role: wantRole, folders, repos });
  // 派单成功才记命中：失败路径不污染 hits/lastUsedAt。
  const noteUsed = (ids) => { if (ids.length) bumpUsed(dir, ids).catch(() => {}); };

  if (plan.mode === 'reuse') {
    // 同一条 issue：追回同一个持久子会话（串行追加，不新开枝杈）。
    childId = plan.childId;
    // 副本被人删了 / 上一轮结算时清了 / 机器重启清空 → 子会话 cwd 指向不存在目录。
    // 重建一份（不是退回仓库根：那等于在真实工作树上就地改）。
    if (!worktree || !existsSync(worktree)) {
      const again = await makeWorkspace();
      if (!again.ok) {
        return {
          ok: false, code: again.code,
          reason: `追回的子会话副本已不存在，重建失败（${again.code}）：${again.reason}`,
        };
      }
      worktree = again.worktree;
    }
    try {
      const inj = await getInjection();
      const kp = knowledgeFor(worktree);
      const body = [kp, inj.text, outgoing + promptAnchor].filter(Boolean).join('\n\n');
      const text = await withMemory(childId, body);
      await ex.send({ childId, text, signal });
      noteUsed(inj.ids);
    } catch (error) {
      // 目录/冷恢复都失败（子会话真没了、或执行器拒绝该地址）→ 报出来，别静默吞掉让 issue 卡住。
      return {
        ok: false, code: error?.code === 'NO_SEND_MESSAGE' ? 'NO_SEND_MESSAGE' : 'REUSE_FAILED',
        reason: `追回子会话 ${childId} 失败：${error instanceof Error ? error.message : String(error)}。可先 settleIssue 收尾该单再重派。`,
      };
    }
  } else {
    // 新建受「在飞 ≤ maxGroups」约束；追回自己不受限（那是串行续做）。
    // reviewer / auditor 同样不吃这道闸：并行分叉是默认模式，两单在飞就派不出审校，
    // 那审校闸在最常见的形态下等同不存在（跟队列闸同口径：审校不算产出）。
    if (!isMetaRole(wantRole) && runningCount(issues) >= maxGroups) {
      return {
        ok: false, code: 'TOO_MANY_GROUPS',
        reason: `在飞的单已有 ${runningCount(issues)} 个（${issues.filter((i) => String(i?.status ?? '').toUpperCase() === 'RUNNING').map((i) => '#' + i.id).join('、')}），上限 ${maxGroups}。等其中一单结算再派。`,
      };
    }
    const made = await makeWorkspace();
    if (!made.ok) return { ok: false, code: made.code, reason: made.reason };
    worktree = made.worktree;
    childId = mintChildId(issueId);
    // 审校/审计要跑 demo、要写临时文件 —— 只读沙箱连 mkdtemp 都拦（#35 两轮审校都死在这）。
    // workspace-write 的边界是会话自己的 workspace root，所以给它一个一次性草稿副本当 cwd：
    // 真 worktree 保持只读，草稿用完不回收（由 merge/cancel 顺手清）。
    let scratch = null;
    let sandboxMode = '';
    if (isMetaRole(wantRole)) {
      // 不变式「被审对象 == 被合并对象」的地基：草稿是 clone 出来的，只看得见 commit。
      // 真副本工作区里没提交的改动 clone 不到 —— 不先收进 commit，审的就是旧那一版，
      // 而合并闸会把这些改动一起合进主干（等于没审就合，#74）。派审校前先落 commit。
      const pending = await commitWorktreePending(worktree, issueId, runCommand);
      if (!pending.ok) {
        return { ok: false, code: 'WORKTREE_COMMIT_FAILED', reason: `issue #${issueId} 的副本有未提交改动，但提交失败，拒绝派${wantRole === 'auditor' ? '审计' : '审校'}（带着看不见的改动去审等于没审）：${pending.reason}` };
      }
      pendingCommit = pending;
      const draft = await makeReviewScratch({ dir, issueId, runCommand });
      if (draft.ok) {
        scratch = draft.path;
        sandboxMode = 'workspace-write';
        outgoing = [
          '## 草稿副本（只属于你）',
          `真副本 ${worktree} 对你只读：不要改它、不要在里面提交。`,
          `要跑命令 / 写临时文件，一律在草稿 ${scratch} 里（可写，已 checkout issue-${issueId} 的 HEAD，所以里面的代码与被审的那版一致）。`,
          '**草稿里改的东西不会被合并**：合并取的是真副本的分支，草稿随清理一起删。发现要改，写进报告让实现者改，别在草稿里顺手修——那样改动会静默消失。',
          '验证改动：在草稿里跑 `node lib/<目标>.js` 等 demo。',
          '',
          outgoing,
        ].join('\n');
      } else {
        capsWarnings.push(`草稿副本没建成（${draft.reason}），退化为只读真副本：这个会话跑不了 demo，只能 node --check / 读代码。`);
      }
    }
    const kp = knowledgeFor(worktree);
    const inj = await getInjection();
    const prompt = [kp, inj.text, promptPrefix + outgoing + promptAnchor].filter(Boolean).join('\n\n');
    const started = await ex.start({
      childId, label: `issue:${issueId}`, prompt, cwd: scratch ?? worktree, route, signal,
      // 审校/审计子会话钉沙箱：派单请求里没有沙箱字段，只能由执行器在会话建好后追加
      // `sandbox/mode`。钉不住的执行器（CLI，没有 Session）返回 false，由调用方如实交代。
      sandboxMode: sandboxMode || (isMetaRole(wantRole) ? 'read-only' : ''),
    });
    noteUsed(inj.ids);
    childId = String(started?.childId ?? childId);
    sandboxPinned = started?.sandboxPinned === true;
    mode = 'create';
    reviewScratch = scratch;
  }

  if (!worktree) {
    // 副本没了（reuse 时被清掉且未重建）→ 宁可不派，也不让子会话在主工作树上就地改。
    return {
      ok: false, code: 'NO_WORKSPACE',
      reason: `issue #${issueId} 没有可用副本（${plan.mode === 'reuse' ? '追回的子会话副本已不存在' : '未能创建副本'}）。请重新派单让它新建副本。`,
    };
  }

  // 副本记到 issue 行（一条 issue 一根分支一个副本）。
  // 元角色（reviewer / auditor）不改 childId/role/status：那是实现者的工位记录，
  // 改了会让「再派实现者」判成新会话，也会把已过审（REVIEW）的单从待合并区里挤出去。
  // 它们的归属只记在会话标记里（审计另记一份 auditorChildId 便于查是谁审的）。
  const roleName = String(role ?? '').trim() || 'worker';
  // 会话流水：一单可能同时有实现者/审校/审计三拨会话，「谁在什么时候被起/被追回」只靠 childId
  // 一个槽位看不出来。这里留最近 10 条，排查「同副本两个会话」时是第一现场证据。
  const sessionLog = [
    ...(Array.isArray(known?.sessionLog) ? known.sessionLog : []),
    { id: childId, role: roleName, mode, at: new Date().toISOString() },
  ].slice(-10);
  const ledger = {
    id: issueId,
    sessionLog,
    ...(folders.length ? { folders } : {}),
    ...(tags.length ? { tags } : {}),
    ...(isMetaRole(roleName) ? {} : { childId, status: 'RUNNING', role: roleName }),
    ...(roleName === 'auditor' ? { auditorChildId: childId } : {}),
    // #76：派审校前落的那个 commit 就是「被审对象」。记下它的 sha，
    // 审校结算时优先绑它 —— 否则实现者审校期间再提交，PASS 会绑到审校者没看过的新 HEAD。
    // #79：**只由 reviewer 写**。auditor 也是元角色，但它的绑定是另一件事：一个字段承载两种语义，
    // 派审计就会覆盖审校快照，之后补记的 PASS 绑到审计那一刻的 HEAD（没人审过它），
    // 且 bindNote 会把「审计覆盖」错归因成「实现者又提交了」。审计暂不写任何绑定（无读方，YAGNI）。
    ...(roleName === 'reviewer' && pendingCommit?.sha ? { reviewBindSha: pendingCommit.sha } : {}),
    ...(deriveWriteScope(issue, folders).length ? { write_scope: deriveWriteScope(issue, folders) } : {}),
    ...(declaredCaps?.length ? { caps: declaredCaps } : {}),
    worktree,
    // #104：审校/审计不改单子本身（它们的「任务」是审这堆 commit），调用方随手传的
    // title/body 只是本次提示，不该落账 —— 落了就整条覆盖台账里的计划原文，
    // #100 的「台账兜底读计划」随即只读到一句提示，偏离判定再次空转。
    // worker 仍按「非空才写」维护台账（直派路径要能在面板显示标题 + 正文）。
    ...(isMetaRole(roleName) ? {} : {
      ...(issue?.title ? { title: issue.title } : {}),
      ...(issue?.body ? { body: issue.body } : {}),
    }),
  };
  try {
    await upsertIssue(dir, ledger);
  } catch (error) {
    // 落账失败不能吞掉子会话：至少把 childId/RUNNING 记进台账（谁在飞得查得到），再把原错误抛出。
    if (!isMetaRole(roleName)) {
      try { await upsertIssue(dir, { id: issueId, childId, status: 'RUNNING' }); } catch { /* 保底也失败就真没辙 */ }
    }
    throw error;
  }
  return { ok: true, mode, childId, worktree, tags, role: roleName, sandboxPinned, capsWarnings, ...(reviewScratch ? { reviewScratch } : {}), ...(pendingCommit ? { pendingCommit } : {}) };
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
export async function bindExisting({ repoDir, issueId, sessionId, label, parentId, force = false, runCommand = null } = {}) {
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  const childId = String(sessionId ?? '').trim();
  if (!childId) return { ok: false, code: 'NO_SESSION_ID', reason: 'sessionId 不能为空。' };
  const dir = String(repoDir ?? '').trim();
  if (!dir) return { ok: false, code: 'NO_REPO_DIR', reason: 'repoDir 不能为空。' };
  let rc = typeof runCommand === 'function' ? runCommand : null;
  if (!rc) {
    try {
      const mod = await import('./runner.js');
      if (typeof mod.runCommand === 'function') rc = mod.runCommand;
    } catch { /* 下面统一报 NO_RUN_COMMAND */ }
  }
  if (!rc) return { ok: false, code: 'NO_RUN_COMMAND', reason: '绑定会话要建/复用副本，需要 runCommand。' };
  const issue = await getIssue(dir, id);
  if (!issue) return { ok: false, code: 'NO_ISSUE', reason: `台账里没有 issue #${id}。` };
  const status = String(issue.status ?? '').toUpperCase();
  // 只拒 DONE：FAILED 的单要能重派/重绑（dispatch 也允许重派失败单）。
  if (status === 'DONE') {
    return { ok: false, code: 'ISSUE_CLOSED', reason: `issue #${id} 已是 ${status}，不再接新会话。` };
  }
  const bound = String(issue.childId ?? '').trim();
  if (bound && bound !== childId && !force) {
    return { ok: false, code: 'CHILD_CONFLICT', reason: `issue #${id} 已绑定会话 ${bound}，不能再绑 ${childId}（要换绑传 force）。` };
  }
  // 一个会话只有一个角色（会话标记全局）：已登记成 reviewer/auditor 的会话不能被绑成实现者。
  const liveRole = String(markOf(childId)?.role ?? '').trim();
  if (liveRole && liveRole !== 'worker') {
    return { ok: false, code: 'SESSION_ROLE_CONFLICT', reason: `会话 ${childId} 已经以 role=${liveRole} 登记过（一个会话只有一个角色）。` };
  }
  const labelText = String(label ?? '').trim() || `issue:${id}`;
  // parentId 要跟着走：结算侧（记忆回写、压缩提醒）靠它找父会话，漏了会静默降级成 issue 目录。
  const parentText = String(parentId ?? '').trim() || String(markOf(childId)?.parentId ?? '').trim();
  // 幂等：账本已记着这个会话、副本也还在 → 只补标记（DSH 重启会丢进程内快表）。
  if (bound === childId && issue.worktree && existsSync(issue.worktree)) {
    markChild(childId, { ...(markOf(childId) ?? {}), role: 'worker', label: labelText, parentId: parentText, worktree: issue.worktree });
    return { ok: true, reused: true, worktree: issue.worktree, issue };
  }
  const made = await ensureWorktree(dir, id, rc, { reuseIfExists: true });
  if (!made.ok) return { ok: false, code: made.code, reason: made.reason };
  const saved = await upsertIssue(dir, { id, childId, worktree: made.worktree });
  markChild(childId, { role: 'worker', label: labelText, parentId: parentText, worktree: made.worktree });
  return { ok: true, reused: made.reused === true, worktree: made.worktree, issue: saved };
}

/**
 * 备单（手动路径：不派子会话，只把工位准备好）。
 *
 * 插件定位是「子 Agent 团队的协调工具」，不携带、不指定子 Agent 来源——
 * 主 Agent 自己起会话（DSH subagent / 外部 Bot / CLI 都行），插件只负责：
 *   git 硬闸 → 仓库串行闸 → 开 worktree 副本 → 台账落 READY。
 * 子会话起好后由主 Agent 用 `code_studio set childId=...` 登记，结算才对得上号。
 *
 * @param {object} opts
 * @param {string} opts.dir
 * @param {object} opts.issue            至少 {id, folders?}
 * @param {string[]} [opts.semanticRoute] folders 缺省时的兜底路由（watcher 提供）
 * @param {Function} [opts.runCommand]
 * @param {boolean} [opts.proposeGitInit] 交互式入口问一次 git-init
 * @returns {Promise<{ok:boolean, code?:string, reason?:string, folders?:string[], tags?:string[], worktree?:string}>}
 */
export async function prepareIssue({ dir, issue, semanticRoute, runCommand, proposeGitInit = false } = {}) {
  const id = normalizeIssueId(issue?.id);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  // semanticRoute 两种形态都收：函数（dispatchIssue 的 async ({issue})=>string[]）或数组，对齐避免调用方传函数时 map 炸。
  let route = semanticRoute;
  if (typeof route === 'function') route = await route({ issue });
  let folders = (Array.isArray(issue?.folders) && issue.folders.length ? issue.folders : route) ?? [];
  folders = folders.map(normalizeFolder).filter(Boolean);
  const tags = [...new Set((Array.isArray(issue?.tags) ? issue.tags : [])
    .map((t) => String(t ?? '').trim()).filter(Boolean))];

  const data = await loadIssues(dir);
  const issues = data.issues;

  // 仓库串行闸：queue 开着且已有在飞单 → 先等（GitHub 的 Require-branches-to-be-up-to-date）。
  if (data.queue === true && runningCount(issues) >= 1) {
    return {
      ok: false, code: 'REPO_QUEUED',
      reason: `仓库开了串行（queue:true）且还有在飞的单，等它结算再备下一单。`,
    };
  }

  const gate = await gitGate(dir, id, runCommand, proposeGitInit, Boolean(issue?.gitInitAsked));
  if (gate) {
    if (gate.code === 'GIT_INIT_PROPOSE') {
      try { await upsertIssue(dir, { id, gitInitAsked: true }); } catch { /* 同上 */ }
    }
    return { ok: false, code: gate.code, reason: gate.reason };
  }

  // reuseIfExists：备单只「确保工位存在」，绝不重建 —— 副本里可能躺着实现者的活，
  // 以前这里不带 reuse 会走 force 重建路径，把未提交改动抹掉（等于替人回滚）。
  const made = await ensureWorktree(dir, id, runCommand, { reuseIfExists: true });
  if (!made.ok) return { ok: false, code: made.code, reason: made.reason };

  // 副本记到 issue 行；READY 表示「工位已备好，等子会话开工」。
  // 不写 childId（那是主 Agent 登记的）；已 RUNNING 的单重复备单也不改状态。
  const current = issues.find((item) => normalizeIssueId(item?.id) === id);
  const nextStatus = String(current?.status ?? '').toUpperCase() === 'RUNNING' ? 'RUNNING' : 'READY';
  const writeScope = deriveWriteScope(issue, folders);
  // declaredDeletes 由备单/改单传进来，合并闸要用它区分「声明过的删除」和「越权删」。
  const declaredDeletes = Array.isArray(issue?.declaredDeletes)
    ? [...new Set(issue.declaredDeletes.map((s) => String(s ?? '').trim()).filter(Boolean))]
    : [];
  // caps 也落台账：追回/改单时从台账读，别只活在这一次调用的参数里。
  const caps = Array.isArray(issue?.caps)
    ? [...new Set(issue.caps.map((s) => String(s ?? '').trim()).filter(Boolean))]
    : [];
  await upsertIssue(dir, {
    id, folders, tags, worktree: made.worktree, status: nextStatus,
    ...(writeScope.length ? { write_scope: writeScope } : {}),
    ...(declaredDeletes.length ? { declaredDeletes } : {}),
    ...(caps.length ? { caps } : {}),
    ...(issue?.title ? { title: issue.title } : {}),
    // 原文落台账：面板要在开单阶段就能显示「标题 + 正文」，跑完才补报告。
    ...(issue?.body ? { body: issue.body } : {}),
  });
  return { ok: true, mode: 'prepare', folders, tags, worktree: made.worktree, write_scope: writeScope, caps };
}

export async function buildOnMain(dir, runCommand) {
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) return { ok: true };
  let scripts = {};
  try { scripts = JSON.parse(readFileSync(pkgPath, 'utf8'))?.scripts ?? {}; } catch { return { ok: true }; }
  if (!scripts['build:web']) return { ok: true };
  const r = await runCommand('npm run build:web', { cwd: dir, timeoutMs: 300000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
  if (r?.code === 0) return { ok: true, note: '构建：已在主干跑过 build:web（产物入库，别在副本里再 build）。' };
  return {
    ok: false,
    note: `构建：合并已落地，但主干 \`npm run build:web\` 失败（exit ${r?.code}）—— 产物与源码不一致，修好前别推。\n\`\`\`\n${tail(String(r?.stderr ?? r?.stdout ?? ''), 1500)}\n\`\`\``,
  };
}

/**
 * 合并成功后的共享落地序列（唯一实现）：转 DONE → 拆副本 → 清审校草稿 → 主干构建 → 事件心跳。
 *
 * 手动路径（code_merge，lib/tools.js）与审校 PASS 的自动路径（lib/index.js）必须走同一段善后：
 * 抄第二份的话，任一边漏一步（比如忘了清草稿或忘了清 worktree 指针）就会让台账与磁盘分叉，
 * 而这种分叉没有任何闸能发现。
 *
 * @param {{dir?:string, issue?:object, id?:string, runCommand?:Function}} opts
 * @returns {Promise<{ok:boolean, note?:string}>} ok = 主干构建是否成功；合并已落地，note 保留构建提示
 */
export async function landMerge({ dir, issue, id, runCommand } = {}) {
  const issueId = normalizeIssueId(id ?? issue?.id);
  if (!issueId) return { ok: false, note: 'landMerge 需要 issue.id。' };
  // 真落地了才转 DONE，再把副本拆掉（树已经没用了）。
  await settleIssue(dir, issueId, { ok: true, merged: true });
  // 清理失败不再静默吞：至少留一行痕迹，台账 worktree 字段不清（下次复用判断有据可查）。
  await cleanupWorkspace({ issue, dir, runCommand }).catch((error) => {
    console.error(`[code-studio] cleanupWorkspace(${issueId}) 失败（副本可能残留）：${error instanceof Error ? error.message : String(error)}`);
  });
  // 审校的草稿副本一并清掉（#36）：真副本已合完，草稿没有再存在的理由。
  try { cleanupReviewScratch(dir, issueId); } catch { /* 删不掉下次再删 */ }
  // 构建只在主干跑一次：各副本各 build 一次的话，后合的会把先合的产物盖掉。
  // 产物入库（lib/web-dist）所以这一步失败必须让调用方看见，不能像拆副本那样静默。
  const built = await buildOnMain(dir, runCommand);
  // 主干不许留脏（#86 审校③）：web-dist 已入库且未 ignore，buildOnMain 跑完主干必脏，
  // 下一次合并会被 USER_DRIFT 拒而没人知道原因。用户以前手工 add+commit 补，这里顺手自动化。
  let distNote = '';
  if (built.ok) {
    try {
      const st = await runCommand('git status --porcelain -- lib/web-dist', { cwd: dir, timeoutMs: 30000 });
      if (st?.code === 0 && String(st.stdout ?? '').trim()) {
        const add = await runCommand('git add lib/web-dist', { cwd: dir, timeoutMs: 60000 });
        if (add?.code === 0) {
          const cm = await runCommand(
            `git -c user.name=code-studio -c user.email=studio@local commit -m "chore(web-dist): rebuild after issue-${issueId}"`,
            { cwd: dir, timeoutMs: 60000 },
          );
          if (cm?.code === 0) distNote = `；web-dist 产物已自动入库（chore(web-dist): rebuild after issue-${issueId}）`;
        }
      }
    } catch { /* 提交不动就留给手工，下面 note 说清主干脏了 */ }
  }
  void forceHeartbeat(dir);
  const note = [String(built.note ?? '').trim(), distNote].filter(Boolean).join('');
  return { ...built, ...(note ? { note } : {}) };
}

/**
 * 建 PR 之后拆副本（PR 已推走，副本不再需要）。仓库还有在飞单时调用方先判掉。
 * 抽出来的理由同 landMerge：拆副本 + 清台账指针是两步，散在多个调用方就会漏第二步。
 */
export async function cleanupAfterPr({ issue, dir, runCommand } = {}) {
  const cleaned = await cleanupWorkspace({ issue, dir, runCommand });
  await clearCleanedWorkspace(dir, issue, cleaned);
  return cleaned;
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
export async function settleIssue(dir, issueId, outcome = {}) {
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  const report = String(outcome.report ?? '').trim();
  // 子会话写完 ≠ 完事：改动还在副本里，没进主干。所以成功先落「待合并区」（REVIEW），
  // 等 code_merge 真落地了才转 DONE —— 这就是 GitHub 的 PR 待合并态。
  const status = outcome.ok ? (outcome.merged === true ? 'DONE' : 'REVIEW') : 'FAILED';
  // #94：结算只许 RUNNING→REVIEW，不许从 DONE 回退。合并（landMerge）先写 mergeCommit、
  // 再调本函数写 DONE，中间子会话迟到的结算会想写 REVIEW —— 这时只更新报告，status 不动。
  // upsertIssue 的单调性守卫是同一件事的兜底；这里先判是为了给出如实回执（不谎报成 REVIEW）。
  const before = await getIssue(dir, id);
  const closed = !!before && (String(before.status ?? '').toUpperCase() === 'DONE' || !!before.mergeCommit);
  const keepStatus = closed && status !== 'DONE';
  await upsertIssue(dir, {
    id,
    ...(keepStatus ? {} : { status }),
    ...(report ? { report } : {}),
    ...(Array.isArray(outcome.changedFiles) ? { changedFiles: outcome.changedFiles } : {}),
    ...(outcome.ok ? {} : { error: String(outcome.error ?? '子会话非正常结束').trim() }),
  });
  // 报告里引用的 commit sha：查不到的记进 reportUnverified（编造 sha 的硬门）。
  // 判不了（不是 git 仓库）就什么都不写，也不当作通过。
  if (report) {
    const bad = unverifiedShas(dir, report);
    if (bad) await upsertIssue(dir, { id, reportUnverified: bad });
  }
  // 结算钩子（实现者交付时机）：扫报告里的 `- [经验] …` 行进知识库。
  // 全包 try/catch：经验采集抛错绝不挡落账（计划文档写明的风险对策）。
  if (report) {
    try {
      const row = await getIssue(dir, id);
      await harvestAndStore(dir, { text: report, issue: id, role: 'worker', folders: row?.folders, repos: repoIdentity(row, dir), signal: signalFromIssue(row) });
    } catch { /* 经验采集失败不挡结算 */ }
  }
  return { ok: true, status: keepStatus ? String(before.status) : status, ...(keepStatus ? { kept: true } : {}) };
}

/** 待合并区：已经写完、但还没合回主干的 issue（GitHub 的 open PR 列表）。 */
export async function pendingMerges(dir) {
  const { issues } = await loadIssues(dir);
  return (Array.isArray(issues) ? issues : []).filter(
    // APPROVING 也是「写完了、还没合」：它只是等人点头，不列出来就永远没人看见。
    (item) => ['REVIEW', 'APPROVING'].includes(String(item?.status ?? '').toUpperCase()) && item?.worktree,
  );
}

/* ────────────────────────────── 自检 demo ────────────────────────────── */


export { REVIEW_VERDICTS, REVIEWER_ROLES, META_ROLES, isMetaRole, reviewIdentityOf, AUDIT_VERDICTS, AUDITOR_ROLES, auditIdentityOf, approvalIdentityOf, normalizeAudit, recordAudit, auditCriteria, buildBouncePrompt, buildAuditPrompt, buildReviewPrompt, parseVerdict, REPORT_MAX, normalizeReview, resolveReviewerOutcome, MAX_REVIEW_BOUNCES, shouldBounceReview, recordReview, reportShas, unverifiedShas } from './studio-review.js';
export { isGitWorkTree, worktreeState, unmergedCount, ensureWorktree, gitGate, makeReviewScratch, commitWorktreePending, cleanupReviewScratch, cleanupWorkspace, removeWorktree } from './studio-worktree.js';
export { delegatesToNpm } from './studio-gates-npm.js';
export { mergeWorkspace } from './studio-gates-merge.js';
export { normalizeIssueId } from './studio-ids.js';
