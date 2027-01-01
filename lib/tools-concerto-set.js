// lib/tools-concerto-set.js — concerto set action 的实现（自 tools.js 纯搬家拆出）。
// 直接写一条 issue 的字段；登记 childId 时顺带接上结算（主 Agent 起的子会话
// 只有登了记，它的结束事件才会回写这条 issue 的台账）。
import { loadIssues, saveQueue, savePrMode, upsertIssue, getIssue, appendProgress, isRedoable, normalizeFolder, currentLedgerAudit } from './concerto-store.js';
import { runDependsWake } from './concerto-depends-wake.js';
import { isGitWorkTree } from './concerto-dispatch.js';
import { unresolvedReportShas, exemptedReportShas, exemptedReportNote } from './report-sha-check.js';
import { markChild, markOf, markNameTaken, isSessionIdShaped, registrationCaveat } from './session-roles.js';
import { claimWriter } from './concerto-writer.js';
import { isQueuedReview } from './concerto-dispatch-bind.js';
import { sessionIdOf } from './concerto-workspace.js';
import { recordReview, reviewIdentityOf, recordAudit, auditIdentityOf } from './concerto-dispatch.js';
import { lettersRoot } from './concerto-letters.js';
import { harvestAndStore } from './concerto-experience.js';
import { repoIdentity } from './concerto-repo.js';
import { signalFromIssue } from './concerto-knowledge.js';
import { statusReceiptNote } from './concerto-receipt-notes.js';
import { normalizeLane, normalizeStage } from './concerto-plan.js';
import { syncIssueStatusLabel } from './concerto-github-writeback.js';
import { statusLabelSyncNote } from './status-labels.js';
import { applyTriageAction, recordTriageAudit, TRIAGE_STATUS } from './concerto-review-triage.js';
import { toList, normalizeRepoPath } from './constraint-util.js';

/**
 * 列表字段（folders / write_scope / declaredDeletes）归一：真数组 / CSV 串 / JSON 数组文本都认。
 *
 * #357：工具 schema 里 `oneOf: [array, string]` 的实参交到 execute 时可能是 JSON 文本
 * （实测 `["lib/**"]` 到手是字符串 `'["lib/**"]'`）。以前这里写
 * `Array.isArray(args.x) ? args.x : []` —— 非数组输入被静默降级成 `[]`：`write_scope` 被清零后
 * `outside-write-scope` 判据直接跳过（闸对越权盲掉），回执照旧说「已更新」。
 */
const listField = (value, fix = (s) => s) => toList(value).map(fix).filter(Boolean);
/** 入参「看起来给了内容」：真数组非空，或字符串非空白。用来区分「显式清空」与「归一化后丢了」。 */
const hadContent = (value) => (Array.isArray(value) ? value.length > 0 : String(value ?? '').trim() !== '');

/**
 * 「给了内容却归一成空」＝ 这一笔实际在清空一个判据输入：不许静默落盘 + 回执照旧说「已更新」。
 * 写空写域让 `outside-write-scope` 整条跳过；清空的删除声明则让回执说写了、盘上什么都没声明。
 */
const emptyFieldRefusal = (id, field, code, raw, hint) => ({
  ok: false,
  code,
  report: `issue #${id} 的 ${field} 没写入（${code}）：收到 ${JSON.stringify(raw)}，归一化后为空。${hint}`,
});

/**
 * #396：写域字段到底有没有落盘 ——「回执说已更新」必须以**盘上那行**为准。
 *
 * 实测过「只给 write_scope 时静默没写、回执照旧说已更新」；而写域一没落盘，合并闸的
 * `outside-write-scope` 就整条跑在空判据上（空写域 = 跳过），闸形同不存在。所以这里把
 * 「本次想写的值」和「写完之后台账里那行的值」逐字段比一遍：不一致就不许说已更新。
 *
 * @param {{patch?:object, row?:object, refused?:boolean}} p
 * @returns {''|'write_scope'|'folders'|'declaredDeletes'|'writeScopeAudit'} 没落盘的字段名，空串 = 都落了
 */
export function writeScopeNotLanded({ patch = {}, row = {}, refused = false } = {}) {
  // 状态守卫整笔拒绝的那条路自己会如实回报，别在这里重复喊。
  if (refused) return '';
  const norm = (list, fix = String) => JSON.stringify((Array.isArray(list) ? list : []).map(fix).filter(Boolean));
  if (patch.write_scope !== undefined && norm(patch.write_scope) !== norm(row?.write_scope)) return 'write_scope';
  if (patch.folders !== undefined && norm(patch.folders, normalizeFolder) !== norm(row?.folders, normalizeFolder)) return 'folders';
  // #398：`declaredDeletes` 也是判据输入（合并闸拿它放行写域外的删除），同样不许「回执说写了、盘上没有」。
  if (patch.declaredDeletes !== undefined && norm(patch.declaredDeletes) !== norm(row?.declaredDeletes)) return 'declaredDeletes';
  if (patch.writeScopeAudit !== undefined
    && JSON.stringify(patch.writeScopeAudit.at(-1) ?? null)
      !== JSON.stringify((Array.isArray(row?.writeScopeAudit) ? row.writeScopeAudit.at(-1) : null) ?? null)) {
    return 'writeScopeAudit';
  }
  return '';
}

export async function setAction({ deps, args, exec, dir }) {
  const { runCommand, resolveIssueDir, trackConcertoChild, executorFor, loadSessionGithub, loadSessionToken } = deps;
  // 仓库级开关（不带 id）：queue=true|false 切整仓串行/并行。
  if (!String(args.id ?? '').trim() && args.queue !== undefined) {
    await saveQueue(dir, args.queue === true);
    if (args.prMode === undefined) {
      return { report: `仓库 ${dir} 串行已${args.queue === true ? '开启（有在飞单时不接新单）' : '关闭（默认并行分叉）'}。` };
    }
  }
  // 仓库级开关（不带 id）：prMode=true|false 切协作 PR 模式。
  if (!String(args.id ?? '').trim() && args.prMode !== undefined) {
    await savePrMode(dir, args.prMode === true);
    return {
      report: `仓库 ${dir} PR 模式已${args.prMode === true
        ? '开启（code_merge 过闸后 push 副本分支并建 PR，不本地合进 main；本地台账待 PR 合并后转 DONE）'
        : '关闭（默认：code_merge 闸过后本地合进 main）'}。`,
    };
  }
  const id = String(args.id ?? '').trim().replace(/^#/, '');
  if (!id) return { report: 'set 需要 id（或不带 id 传 queue 切仓库串行、prMode 切 PR 模式）。' };
  // #132：写入**之前**的台账行 —— 回执里判断「status 被牵动 / 幽灵新建行」要用它。
  // 顺带复用给下面的 progress 存在性检查，不再二次读台账。
  const prev = await getIssue(dir, id).catch(() => null);
  // #396：写域（write_scope / folders）是越界判据的**判据范围**，只认主 Agent（根会话）。
  // 这道闸不在本文件 —— 它在台账的唯一落盘入口（`applyIssuePatch` 的 `writeScopeGate`），
  // 因为写域有四个写入口（set / submit 的 prepareIssue / dispatch 的 recordLedger / 远端重放），
  // 只在 set 拦一次，同一攻击链换 `submit` 就原样活着（二审高危的实测）。
  // 这里只负责把身份与「为什么改」透下去，回执按 store 的 `ok:false` 如实回报。
  const patch = { id };
  for (const key of ['title', 'repo', 'body', 'status', 'report', 'prUrl', 'prBranch', 'lane']) {
    if (args[key] !== undefined) patch[key] = args[key];
  }
  // 手写的报告也过同一道 sha 校验：不然「编造交付」只要绕开结算钩子、直接 set report 就行。
  // #227：与结算同口径 —— 副本 HEAD 也算可解析，否则修好的报告（引用副本提交）反被标幽灵。
  let exemptNote = '';
  if (typeof patch.report === 'string' && patch.report.trim()) {
    const bad = unresolvedReportShas({ copyDir: prev?.worktree, repoDir: dir, text: patch.report });
    if (bad) patch.reportUnverified = bad;
    // 施工单第 4 步：豁免要在回执里回显，否则「放过哪些 token」没人看得见。
    // #428：豁免有两种来源（外部仓库写法 / 句子自报临时·示例），与结算用同一份文案分来源点名。
    const exempted = exemptedReportShas(patch.report);
    if (exempted.length) exemptNote = `；报告里${exemptedReportNote(patch.report, exempted)}`;
  }
  if (args.folders !== undefined) patch.folders = listField(args.folders);
  if (args.tags !== undefined) patch.tags = args.tags;
  // #267：lane / stage 也是普通字段，但先过归一化（与 intake 同一份实现，免得两处判定分叉）。
  // lane 不合法就是 'main'；stage 不合法直接拒——静默丢一个字段，调用方会以为计划视图已挂上。
  if (patch.lane !== undefined) patch.lane = normalizeLane(patch.lane);
  if (args.stage !== undefined) {
    const stage = normalizeStage(args.stage);
    if (!stage) return { ok: false, report: `stage 只接受 S<数字><可选小写字母>（如 S7a），收到 ${JSON.stringify(args.stage)}` };
    patch.stage = stage;
  }
  // 分流档位：只剩 split / blocked 两种「明确不许直改」。文档不需要开单，
  // 代码与配置一律走副本，所以没有 trunk 档。
  if (args.triage !== undefined) {
    const decision = String(args.triage ?? '').trim().toLowerCase();
    if (!['branch', 'split', 'blocked'].includes(decision)) {
      return { ok: false, report: `triage 只接受 branch / split / blocked，收到 ${JSON.stringify(args.triage)}` };
    }
    patch.triage = { decision, at: new Date().toISOString(), by: sessionIdOf(exec?.agent) || String(exec?.agent?.name ?? '').trim() || 'unknown' }; // 无宿主入口只带 name：退回 agent.name，否则静默记成 unknown（与 `lib/tools-op.js:112` 同口径）
  }
  // #326：审校 FAIL 的分诊决定（主管用 set 落账）：continue/scope 回 READY 且轮次清零，
  // split 生成子单落 PARKED，park 落 PARKED。判据与 UI 提示都在 concerto-review-triage。
  let triageActionNote = '';
  let triageActionProgress = '';
  let pendingTriageAudit = null;
  if (args.triageAction !== undefined) {
    const who = reviewIdentityOf(exec?.agent);
    if (who.role !== 'main') {
      return {
        ok: false,
        code: 'TRIAGE_APPROVAL_REQUIRED',
        report: `issue #${id} 的 triageAction 没写入（TRIAGE_APPROVAL_REQUIRED）：分诊是主管决策，只认主 Agent（根会话）；实现者/子会话不能自行解除返工上限。`,
      };
    }
    const statusNow = String(prev?.status ?? '').trim().toUpperCase();
    if (statusNow !== TRIAGE_STATUS) {
      return {
        ok: false,
        code: 'TRIAGE_NOT_TRIAGING',
        report: `issue #${id} 的 triageAction 没写入（TRIAGE_NOT_TRIAGING）：当前状态是 ${prev?.status ?? '(无)'}，不是 ${TRIAGE_STATUS} —— 只有审校超轮进入 ${TRIAGE_STATUS} 的单才能分诊。`,
      };
    }
    const by = who.id || 'unknown';
    const action = String(args.triageAction).trim().toLowerCase();
    // split 的子单必须是台账里已存在的编号（#326 审校：凭空单号不能写进 children）。
    const knownIssues = action === 'split'
      ? ((await loadIssues(dir).catch(() => ({ issues: [] })))?.issues ?? []).map((row) => String(row.id))
      : undefined;
    const tri = applyTriageAction({
      action: args.triageAction,
      note: args.triageNote,
      resumeWhen: args.triageResumeWhen,
      children: args.triageChildren,
      issueId: id,
      reviewTriage: prev?.reviewTriage,
      knownIssues,
      by,
    });
    if (!tri.ok) {
      return { ok: false, code: tri.code, report: `issue #${id} 的 triageAction 没写入（${tri.code}）：${tri.reason}` };
    }
    Object.assign(patch, tri.patch);
    pendingTriageAudit = {
      issue: id, action, by, note: args.triageNote, resumeWhen: args.triageResumeWhen,
      children: action === 'split' ? tri.patch.reviewTriage?.children : undefined,
    };
    triageActionNote = `，triageAction=${action}（${tri.patch.status}）`;
    triageActionProgress = `分诊决定：${action}（${by}）`
      + `${args.triageNote ? `｜${String(args.triageNote).trim()}` : ''}`
      + `${Array.isArray(tri.patch.reviewTriage?.children) && tri.patch.reviewTriage.children.length ? `｜子单：${tri.patch.reviewTriage.children.join('、')}` : ''}`;
  }
  // 写域与删除声明：合并判据只读这两个字段，没有写入入口的话
  // 「删了文件」的单子会在 delete-not-declared 上永远合不进主干。
  if (args.write_scope !== undefined) {
    patch.write_scope = listField(args.write_scope, (s) => s.replace(/\\/g, '/'));
    // 给了内容却归一化后为空：这一笔实际是在「清空写域」，而清空后 outside-write-scope 整条跳过。
    // 不许静默落盘 + 回执说「已更新」—— 要么显式传 []（用户真清），要么按规定形状给值。
    if (!patch.write_scope.length && hadContent(args.write_scope)) {
      return emptyFieldRefusal(id, 'write_scope', 'WRITE_SCOPE_EMPTY', args.write_scope,
        '写空写域会让 outside-write-scope 判据整条跳过（闸对越权盲掉），所以这一笔不落盘；真要清空请显式传 []。');
    }
  }
  if (args.declaredDeletes !== undefined) {
    // #398：路径归一只有一份（与写域同源），台账里存的就是判据两侧都认的规范形式。
    patch.declaredDeletes = listField(args.declaredDeletes, normalizeRepoPath);
    // 同款守卫：给了内容却归一成空（如 `.`）是一次静默清空 —— 回执说「已更新」，盘上一条声明都没有。
    if (!patch.declaredDeletes.length && hadContent(args.declaredDeletes)) {
      return emptyFieldRefusal(id, 'declaredDeletes', 'DECLARED_DELETES_EMPTY', args.declaredDeletes,
        '静默落成 [] 等于让回执说写了、盘上什么都没声明；真要清空请显式传 []。');
    }
  }
  // #431 审校：`dependsOn` 在 `lib/ops.js:199` 的 set 参数表与 `docs/collaboration.md` 里都承诺了，
  // 白名单漏了它 —— 回执说「已更新」、台账 `dependsOn` 仍 undefined，主管补依赖边的那一单永远不唤醒。
  // 形状归一只有 store 的 `normalizeDependsOn` 一份（写口去 `#`/去空/去重）；这里只挡「给了内容却归一成空」。
  if (args.dependsOn !== undefined) {
    patch.dependsOn = listField(args.dependsOn);
    if (!patch.dependsOn.length && hadContent(args.dependsOn)) {
      return emptyFieldRefusal(id, 'dependsOn', 'DEPENDS_ON_EMPTY', args.dependsOn,
        '归一化后为空等于静默清掉依赖边（单会停在 PARKED 里永远不唤醒）；真要清空请显式传 []。');
    }
  }
  // #396：写域留痕也由 store 的 `writeScopeGate` 在同一笔里追加（`from`/`to` 是**合并闸判越界读的那份**
  // `write_scope` 原值，不是派生值 —— 两个值不同口径时，「改了判据范围」与「合并闸看到范围变了」就对不上），
  // 本层不再自己拼 trail —— 每条写入路径各拼一遍就会漏、就会有两种字段形状。
  // 单 ↔ 待办：issue.openRef = { seq, key, part }。机器报 changed 后据此判
  // readyToClear（相关单全 DONE）/ inProgress（还有单在飞）/ noIssue。
  if (args.openRef !== undefined) {
    const ref = args.openRef && typeof args.openRef === 'object' ? args.openRef : {};
    const key = String(ref.key ?? '').trim();
    if (!key) return { ok: false, report: 'openRef 需要 key（待办主键，对应 open.json 里的 key）' };
    const seq = Number(ref.seq);
    patch.openRef = {
      seq: Number.isSafeInteger(seq) && seq > 0 ? seq : 0,
      key,
      part: String(ref.part ?? '').trim(),
    };
  }
  // #169：同批字段**先落盘**，再判 review / role / childId。以前每个拒绝点各自 `return`，
  // 更早的预检出口（markNameTaken、非 git 的 MARK_NAME_TAKEN）把 status/report/tags/
  // write_scope 整批静默吞掉，回执却只提被拒的那一项。在拒绝点补写救不了这些早退路径 ——
  // 补写只覆盖改到的那几个出口，别处照样丢，所以落盘统一提到任何判定之前。
  if (args.progress !== undefined && !prev) {
    return { ok: false, report: `issue #${id} 的 progress 没写入：找不到这条 issue。` };
  }
  // 只有 id 的同批字段 = 没有字段要落：别为一次「只改 childId」的 set 空写一遍台账（会把
  // updatedAt/revision 推一格，验收「被拒的那次台账未改」就变成假）。#191
  // #257：中止（DONE + closedReason='abandoned'）的单要能重开 —— #256 把 cancel 改成这么关单后，
  // 台账里没有任何工具入口能把它放回待开工。
  // #258：跑挂单（FAILED）同理，它是「没做完」，不是「做完了」。两者都是结束态，写守卫会拦，
  // 所以重开由这里显式传 reopen；旧关单理由由台账层（applyIssuePatch）在同一笔里清掉，
  // 别在工具层各自手清 —— 漏一处就是「READY + closedReason=abandoned」的半清状态。
  // 只放到非终态：merged / failed / superseded / blocked 的 DONE 是别的结论，改主意该另开单。
  const prevStatus = String(prev?.status ?? '').trim().toUpperCase();
  const wantStatus = String(patch.status ?? '').trim().toUpperCase();
  const reopening = wantStatus !== '' && wantStatus !== prevStatus
    && wantStatus !== 'DONE' && wantStatus !== 'FAILED'
    && (isRedoable(prev) || String(prev?.closedReason ?? '').trim() === 'abandoned');
  let saved = prev && Object.keys(patch).length === 1 ? prev : await upsertIssue(dir, patch, {
    reopen: reopening, agent: exec?.agent,
    // #396：`writeScopeReason` 只对「不改值、只补一条留痕」（存量单补记）有意义；改值时闸在 store。
    scopeReason: args.writeScopeReason,
  });
  // #94 单调性守卫命中：终态单不许被 set 打回非终态。status 拒写，其它字段（报告正文、
  // tags…）照常落盘 —— 否则「合并后补报告」会被连坐。拒绝要如实回报，不静默吞。
  // #228 同款：还在跑的单（RUNNING）不许被 set 打回 READY，处理方式一致。
  let statusRefused = '';
  const guardCode = saved?.ok === false ? String(saved.code ?? '') : '';
  if (guardCode === 'REOPEN_APPROVAL_REQUIRED') {
    return {
      ok: false,
      code: guardCode,
      report: `issue #${id} 的 status 没改（${guardCode}）：PARKED/TRIAGING 的状态变更只认主 Agent（根会话）显式处理，实现者/子会话不能自行解除返工与分诊冻结。`,
    };
  }
  // #396：写域闸拒绝 —— store 整笔不落盘（同批其它字段也没写），回执必须说清这一点，
  // 别让调用方以为「只有写域没改、其它照常」（那正是它下一轮会再犯的错觉）。
  if (guardCode === 'WRITE_SCOPE_IDENTITY_UNKNOWN') {
    const field = String(saved?.refused?.field ?? 'write_scope');
    return {
      ok: false,
      code: guardCode,
      report: `issue #${id} 这一笔没落盘（${guardCode}，被拒的字段 ${field}）：${saved?.refused?.reason ?? '判据输入只能由主 Agent（根会话）改'}`
        + '要给本单扩域或加删除声明：在报告里写明理由并停等主管，由主管调 `code_op set write_scope=… writeScopeReason=…` / `declaredDeletes=[…]`。',
    };
  }
  if (guardCode === 'ISSUE_ALREADY_CLOSED' || guardCode === 'ISSUE_STATUS_REGRESSION') {
    const kept = String(saved.kept ?? '');
    const { status: _dropped, ...rest } = patch;
    saved = Object.keys(rest).length > 1 ? await upsertIssue(dir, rest, { agent: exec?.agent }) : saved.issue;
    statusRefused = guardCode === 'ISSUE_ALREADY_CLOSED'
      ? `，status 未改（守卫 ISSUE_ALREADY_CLOSED：该单已结束（${kept}），status 不能从 ${patch.status} 回退；报告正文等其它字段照常写入。中止单（closedReason=abandoned）与跑挂单（FAILED）直接传 status=READY 即可重开（#257/#258）；DONE 的合并/失败结论要另开单，或走运维入口 upsertIssue(dir, patch, { reopen: true })）`
      : `，status 未改（守卫 ISSUE_STATUS_REGRESSION：该单还在跑（${kept}），status 不能被打回 ${patch.status}；报告正文等其它字段照常写入。确实要放回待开工走运维入口 upsertIssue(dir, patch, { force: true })）`;
  }
  // #431：`dependsOn` 成环由 store 在锁内拒（findDependsCycle）—— 整笔不落盘，回执照实说，
  // 别让「已更新」盖住一次被拒的写（成环的单会永远等不到唤醒）。
  if (guardCode === 'DEPENDS_CYCLE') {
    const cycle = Array.isArray(saved?.cycle) ? saved.cycle.map((each) => `#${each}`).join(' → ') : '';
    return {
      ok: false,
      code: guardCode,
      report: `issue #${id} 这一笔没落盘（${guardCode}）：依赖边会成环${cycle ? `（${cycle}）` : ''}，单会永远等不到唤醒。去掉造成环的那一条再试。`,
    };
  }
  // #431：终态落账（DONE / FAILED）之后跑一轮依赖唤醒 —— 谁在等这一单，就在这一刻放开。
  // 唤醒异常不挡 set 的回执：它是增量动作，下一轮 tick 会重算。
  if (['DONE', 'FAILED'].includes(wantStatus) && saved?.ok !== false) {
    try { await runDependsWake(dir, { agent: exec?.agent }); } catch { /* 唤醒异常不打断落账 */ }
  }

  // 审计事件晚于 upsertIssue：落到盘上的状态才算数，写失败不记一条对不上账的动作。
  if (pendingTriageAudit && saved?.ok !== false) {
    try { recordTriageAudit(dir, pendingTriageAudit); } catch { /* 审计事件写失败不挡分诊决定 */ }
  }
  if (triageActionProgress && saved?.ok !== false) {
    const pg = await appendProgress(dir, id, triageActionProgress, { agent: exec?.agent });
    triageActionNote += `，progress 已追加（共 ${pg?.progress?.length ?? 0} 条）`;
  }
  // 拒绝点共用这一句：字段在上面已经落了，回执不许只提被拒的那一项。
  const landedNote = () => {
    const fields = Object.keys(patch).filter((key) => key !== 'id');
    return fields.length ? `同批其它字段（${fields.join('、')}）已照常写入台账。` : '';
  };
  // childId 被拒只负责点名，不再补写（补写会漏掉更早的出口，见上）。
  const refuseChild = (code, message) => ({ ok: false, code, report: `${message}${landedNote()}` });
  // 结单时机：主管复盘里的 `- [经验]` 行也进知识库（计划 §6.1 三时机之三）。
  // 主管就靠 set report= 落复盘，所以这是主管那条的唯一入口；失败只吞不挡写盘。
  // 采集也提到 childId 判定之前（#169）：字段落了、经验没采集，回执却宣称「已照常写入」，
  // 还是「一半落一半不落」，这次丢的是知识库。
  if (typeof patch.report === 'string' && patch.report.trim()) {
    try {
      // #34：repo 身份按 issue 所属仓库目录算（与 dispatchIssue 同源的 resolveIssueDir），
      // 不用 cwd —— 子会话 cwd 是 .Concerto/worktrees/issue-N，算成它会永远注入不上。
      // 副本 cwd 先剪回主仓根；repo/folders 这类身份字段以主台账那条 issue 为准。
      const identityBase = lettersRoot(dir);
      const original = identityBase !== dir ? await getIssue(identityBase, id).catch(() => null) : saved;
      const identityIssue = { ...(original ?? saved ?? { id }), ...patch };
      const harvestDir = resolveIssueDir ? resolveIssueDir(identityBase, identityIssue) : identityBase;
      await harvestAndStore(harvestDir, {
        text: patch.report, issue: id, role: 'main', folders: identityIssue.folders,
        repos: repoIdentity(identityIssue, harvestDir),
        signal: signalFromIssue(identityIssue),
      });
    } catch { /* 经验采集失败不影响 set */ }
  }
  // review 走独立入口：枚举校验 + 拒绝实现者自评，别让 set 变成「随便写个 PASS」。
  // 身份由 reviewIdentityOf 从宿主给的会话头 + 插件自己的标记里判，**完全不看 args**
  // —— 调用方能填的身份等于可以自称审校者。
  let reviewNote = '';
  let auditNote = '';
  if (args.review !== undefined) {
    const who = reviewIdentityOf(exec?.agent);
    const rec = await recordReview(dir, id, {
      verdict: args.review?.verdict,
      // #183：沙箱事实按会话 id 绑本轮派单；身份由插件判（who.id），不认调用方传的 by。
      by: args.review?.by || who.id || 'unknown',
      sessionId: who.id || undefined,
      byRole: who.role,
      // report 由审校会话产出；set 时带进来只作为人工补录，闸门判定仍看账本这一份。
      ...(typeof args.review?.report === 'string' ? { report: args.review.report } : {}),
      runCommand,
    });
    if (!rec.ok) return { ok: false, report: `issue #${id} 的 review 没写入（${rec.code}）：${rec.reason}${landedNote()}` };
    const prNote = rec.prReview
      ? rec.prReview.warning
        ? `；${rec.prReview.warning}`
        : `；PR 审校回写：${rec.prReview.already ? 'PR 上已存在（未重发）' : `已同步${rec.prReview.event ? `（${rec.prReview.event}）` : ''}`}`
      : '';
    reviewNote = `，review=${rec.review.verdict}（${rec.review.by || '未知'}）${rec.note ? `；${rec.note}` : ''}${prNote}`;
  }
  // childId 与 role 一起登记：reviewer 不占用 issue.childId（那是实现者的工位记录），
  // 另存 reviewerChildId。否则台账仍记着实现者，再派实现者就会把写代码的指令投给
  // reviewer 会话 —— 自己实现、自己出结论。
  //
  // role 只接受 worker：审校身份只能由 dispatch 铸（插件自己起会话时登记）。
  // 一旦 set 能标 reviewer/main，主 Agent 就能把任意会话抬成审校者再自己写 PASS
  // —— 上一轮 `set childId=w1 role=main` 就是这么自审自过的。
  const childIdArg = String(args.childId ?? '').trim();
  const wantedRole = String(args.role ?? '').trim();
  if (wantedRole === 'reviewer' || wantedRole === 'auditor' || wantedRole === 'main') {
    const isAudit = wantedRole === 'auditor';
    return {
      ok: false,
      report: `role=${wantedRole} 不能由 set 指定 —— ${isAudit ? '审计' : '审校'}必须另起新会话，且只由插件自己起：`
        + `code_op dispatch id=${id} role=${isAudit ? 'auditor' : 'reviewer'}（插件会登记 ${isAudit ? 'auditorChildId' : 'reviewerChildId'}）。set 只接受 role=worker。`
        + landedNote(),
    };
  }
  if (wantedRole && wantedRole !== 'worker') {
    return { ok: false, report: `role 只接受 worker，收到「${wantedRole}」。${landedNote()}` };
  }
  // audit 与 review 同一待遇：只认插件判出来的身份（审计会话 / 主 Agent），不认 args。
  if (args.audit !== undefined) {
    const who = auditIdentityOf(exec?.agent);
    const rec = await recordAudit(dir, id, {
      verdict: args.audit?.verdict,
      by: args.audit?.by || who.id || 'unknown',
      byRole: who.role,
      note: args.audit?.note,
      ...(typeof args.audit?.report === 'string' ? { report: args.audit.report } : {}),
    });
    if (!rec.ok) return { ok: false, report: `issue #${id} 的 audit 没写入（${rec.code}）：${rec.reason}${landedNote()}` };
    auditNote = `，audit=${rec.audit.verdict}（${rec.audit.by || '未知'}）`;
  }
  // 不写 role 就是 worker（set 只有这一种角色），**不回读已有标记**：
  // 否则 `set childId=rv-1` 会把「已登记成 reviewer」当成默认值，闸自己跟自己相等。
  const regRole = wantedRole || 'worker';
  // 一个会话只能有一个角色，且是**全局**的（会话标记不按 issue 分区）：
  // 已登记成 reviewer 的会话不能再被 set 当实现者用，反之亦然。
  //
  // 会话登记用的仓库根与 dispatch 同源（#150 四审·发现 1）：dispatch 传 resolveIssueDir 出来的
  // 子仓目录，set 若传工作区根，同一 (issue, 会话键) 会被判成跨仓 → 误抛 MARK_NAME_TAKEN。
  // 台账仍读写 dir（set 是主 Agent 那条路），只有会话登记的身份改用解析出的仓根。
  const repoHome = String((resolveIssueDir ? resolveIssueDir(dir, {
    ...(prev ?? {}),
    ...(args.repo !== undefined ? { repo: args.repo } : {}),
    ...(args.folders !== undefined ? { folders: args.folders } : {}),
    id,
  }) : dir) ?? '').trim() || dir;
  const adoptArg = args.adopt === true;
  // 「这条 id 在 set 之前就已经有登记」= 由见过会话的路径（dispatch / bindExisting）建的。
  // 本函数**不再自己造登记**（#191 lead 拍板 ①）：闸问的 `markOf` 和写端在同一次调用里，
  // 等于写者自证 —— 二审现场 `set childId=res182` 就是这么让名字变成身份的。
  let adopted = false;
  if (childIdArg) {
    const sameAsLedger = childIdArg === String(prev?.childId ?? '').trim();
    const registered = Boolean(markOf(childIdArg));
    if (!sameAsLedger && !registered) {
      // #191：**登记之前**先挡掉「不可能是会话 id」的值。登记是算身份的动作 —— 以前这里对
      // 任何字符串都照登记，#182 的 `res182`/`w182fix` 就是这么变成身份的（台账里一条会话三个键，
      // 墓碑按 childId 记 → 给活着的会话立了墓碑）。身份闸在 concerto-store 的写入口；
      // 这里只挡明显是名字的（中文、空白、控制字符），因为那些值一旦登记就再也判不出真假。
      if (!isSessionIdShaped(childIdArg)) {
        return refuseChild('CHILD_ID_UNRESOLVED',
          `issue #${id} 的 childId 没换：\`${childIdArg}\` 不可能是会话 id（会话 id 是宿主给的 ASCII token，`
          + '不带空白）。名字不是身份 —— 传会话 id，或先让派单把会话起出来。');
      }
      // 与上面分开的码（lead 拍板 ①）：形态合格但**没有登记** —— 说明这个 id 不是插件见过的会话。
      // 出口：`code_op dispatch`（插件起会话、登记 provenance=host），或显式 adopt=true 采纳外部会话
      //（只记名、未验证，不当判活证据）。
      if (!adoptArg) {
        return refuseChild('CHILD_ID_UNREGISTERED',
          `issue #${id} 的 childId 没写入：\`${childIdArg}\` 没有会话登记（CHILD_ID_UNREGISTERED）。`
          + `登记只能由见过会话的路径创建 —— 用 code_op dispatch id=${id} 让插件起会话；`
          + '确实是外部起的会话，显式传 adopt=true 采纳（台账只记名，标注未验证，typed 不算判活证据）。');
      }
      adopted = true;
    }
    const liveRole = String(markOf(childIdArg)?.role ?? '').trim();

    if (liveRole && liveRole !== regRole) {
      return {
        ok: false,
        report: `会话 ${childIdArg} 已经以 role=${liveRole} 登记过（一个会话只有一个角色），`
          + `不能再按 ${regRole} 用 —— 审校必须另起新会话（自审无效）。${landedNote()}`,
      };
    }
    // 名字键是全局键（#150）：这个键属于别的 issue 就当场拒，别等落盘后才发现。
    // 预检与后面登记之间的窄窗撞键（三审 低）同样回结构化拒绝，不抛成工具异常。
    // prev.worktree 是归属最可信的来源（副本路径回推仓根），有它就以它为准。
    let taken;
    try {
      taken = markNameTaken(childIdArg, { issue: id, repo: repoHome, worktree: prev?.worktree });
    } catch (error) {
      if (error?.code === 'MARK_NAME_TAKEN') taken = error;
      else throw error;
    }
    if (taken) return refuseChild(taken.code, `issue #${id} 的 childId 没登记（${taken.code}）：${taken.message}`);
  }
  // 子会话登记统一走 bindExisting（建/复用副本 + childId + 会话标记）。
  // 非 git 台账（纯记账用途，没有副本可建）退回老的纯登记路径。
  // patch 里**永远不带 childId**：字段已整批落过，childId 走下面各自的增量写，
  // 这样任何一条拒绝出口都不会顺手把被拒的 childId 写进台账。
  const childGit = childIdArg ? await isGitWorkTree(dir, runCommand) : false;
  // 字段与 childId 分两次落盘：同批字段在上面已经整批写过（任何一条拒绝都不丢），
  // 这里只处理 childId + 会话标记 + 副本。绑定失败时台账保持「字段已写、childId 没换」，
  // 且回执明说 childId 没换成 —— 不是以前那种「字段和 childId 一起悄悄没落」。
  //
  // 一单一副本（#164）：一个副本只有一个写者。以前这里恒传 force，`bindExisting` 的
  // CHILD_CONFLICT 在这条路径上永远不可达 —— 副本被静默交给第二个会话，两个写者同时改
  // 同一批文件（#162 事故）。现在按**四态**（#174 三态 + #224 的 RESUMABLE）推导：
  //   · 无既有 childId / 同一个会话 → 现行行为；
  //   · LIVE   → 拒（副本只有一个写者）；
  //   · RESUMABLE → 拒 CHILD_RESUMABLE（#224：没在跑但没结算=被打断，能续跑，换绑等于扔掉它）；
  //   · DEAD   → 放行，台账记 rebind{from,at,operator:"auto:dead"}；
  //   · UNKNOWN → 拒，理由点明缺 E1 还是缺 E2（缺失不能当死亡证据）；
  //   · 墓碑命中 → 拒（被接管/结算过的会话永久不复用，哪怕判活判成 LIVE）；
  //   · 显式 rebind=true → **人工强制接管**，必须给 operator（问责三要素之一）。
  //
  // #169：childId 被拒时同批其它字段不许连坐丢弃 —— 字段已在函数开头整批落过，
  // 拒绝点只负责点名（refuseChild），不再在这里补写。补写只覆盖被改到的出口，
  // 更早的预检（markNameTaken）照样整批丢 —— 上一版就是那么漏的。
  // #182：写者位只从 claimWriter 领（判并存 → 台账 childId + 会话标记 → 撤销老登记），
  // 本函数不再自己判活/自己写 childId —— 判定散在入口里就一定会漏，插件自己起会话的那条
  // 路径以前就不经过这里，等于「写者唯一」只对人工入口成立。
  let rebind = null;
  let unmarkNote = '';
  let bound = null;
  let tombstoneNote = '';
  if (childIdArg && childGit) {
    const prevChild = String(prev?.childId ?? '').trim();
    // #174：人工强制接管必须点名接管人 —— 出了事得查得到是谁换的（台账 rebind.operator + 旧会话墓碑）。
    const operator = String(args.operator ?? '').trim();
    if (args.rebind === true && prevChild && prevChild !== childIdArg && !operator) {
      return refuseChild('REBIND_OPERATOR_REQUIRED', `issue #${id} 没有换绑到 ${childIdArg}：rebind=true 是人工强制接管，`
        + '必须同时传 operator（台账 rebind.operator 与旧会话墓碑都要记这个人是谁）。');
    }
    // #182：写者位只从 claimWriter 领 —— 判活判定（#174 的 LIVE/DEAD/UNKNOWN + #224 的 RESUMABLE + 墓碑）、台账 childId 落盘、
    // 会话标记、撤销老登记、旧会话墓碑，全在领取里一次做完；本函数不再自己判活，也不再自己写 childId。
    const claimed = await claimWriter({
      repoDir: dir, repoIdentity: repoHome, issueId: id, sessionId: childIdArg, label: `issue:${id}`,
      parentId: sessionIdOf(exec?.agent), force: args.rebind === true, operator, runCommand,
      executor: executorFor ? executorFor(exec?.agent) : null,
      root: dir, sid: sessionIdOf(exec?.agent),
      // #191：adopt 进来的外部会话按 typed 登记（不配说「已核验」）；其余都交给默认 host。
      ...(adopted ? { provenance: 'typed' } : {}),
    });
    if (!claimed.ok) {
      // 判词（含「缺 E1 / 缺 E2」这类证据缺口）由 claimWriter 里的 decideReuse 给，这里只补下一步该干什么。
      // #244：**回执必须能照做**。过去 UNKNOWN 给的是「先 code_op cancel」——cancel 只打断会话、不清台账
      // 指针、也不撤登记，照做之后下次换绑照样被拒（还常从 UNKNOWN 变成 RESUMABLE），等于没有出口。
      // 现在只写两条真能走通的：人工强制接管，或先抹掉那条登记（登记不在的键不再指向写者）。
      const hint = claimed.code === 'CHILD_LIVENESS_UNKNOWN'
        ? '两条出口都能走通：① 传 rebind=true + operator 显式强制接管（台账 rebind.forced 留痕，旧会话落墓碑）；'
          + `② 先 \`code_op unmark id=${id} sessionId=<老键>\` 抹掉那条登记，再重试本命令。`
          + `（\`code_op cancel id=${id}\` 会解除写权并把单子转 DONE+abandoned；要接着派先 \`code_op set id=${id} status=READY\` 重开。）`
        : claimed.code === 'CHILD_TOMBSTONED'
          // #251：墓碑键永久不复用，但这张单没被封锁 —— 两条出口都在真仓库上跑过（清指针后重派
          // 真起会话；rebind=true 真换绑）。`unmark` 不在里面：它不动台账指针，重试照样撞同一个墓碑。
          ? `两条出口：① \`code_op set id=${id} childId=''\` 清掉台账指针，再 \`code_op dispatch id=${id}\` 按新建派单；`
            + `② \`code_op set id=${id} childId=<新会话> rebind=true operator=<你>\` 直接换一个新写者`
            + '（台账 rebind.forced 留痕；那个会话不是派单起的再加 adopt=true，否则先撞 CHILD_ID_UNREGISTERED）。'
          : claimed.code === 'CHILD_RESUMABLE'
          // #224：那个会话没在跑、也没结算 —— 该续跑它，不是换人。
          ? `直接 \`code_op dispatch id=${id}\` 让它续跑；确实要丢掉它改派新会话，再传 rebind=true + operator。`
          : claimed.code === 'CHILD_CONFLICT'
          // #186+#256：cancel 现在是「解除写权」而非「只打断」—— 它清 childId、给老会话落墓碑、
          // 把单子转 DONE+abandoned。所以接着派单的路径是「cancel → set status=READY 重开 → dispatch」，
          // 而**不**是先 cancel 再在这里换绑（DONE 是终态，重开才是正门）。
          ? '真要换人传 rebind=true + operator（台账留痕），或等它结算；'
            + `\`code_op cancel id=${id}\` 会解除写权（单子转 DONE+abandoned），要接着派先 \`code_op set id=${id} status=READY\` 重开。`
          : claimed.code === 'SET_FIELD_REJECTED'
          // #400：冻结态下写权字段不隐式出冻结态 —— 出口只有一个，而且要人先做状态决定。
          ? `该单在冻结态，写权字段不隐式解冻（写入未落盘：SET_FIELD_REJECTED）：先 \`code_op set id=${id} triageAction=continue\`（或 \`code_op set id=${id} status=READY\`）出冻结态，再重发本命令。`
          : '';
      return refuseChild(claimed.code ?? 'BIND_FAILED',
        `issue #${id} 没有换绑到 ${childIdArg}：${claimed.reason ?? claimed.code}${hint ? ` ${hint}` : ''}`);
    }
    bound = {
      worktree: claimed.worktree, reused: claimed.reused,
      // #178：登记即置 RUNNING（claimWriter → bindExisting 里落的），状态如实透传。
      ...(claimed.issue ? { issue: claimed.issue } : {}),
      ...(claimed.status ? { status: claimed.status } : {}),
      ...(claimed.statusKept ? { statusKept: claimed.statusKept } : {}),
      ...(claimed.registration ? { registration: claimed.registration, registrationError: claimed.registrationError } : {}),
      // #441：基座被重置过（bindExisting → ensureWorktree 的 `reset --hard`）随绑定带上来，回执要念。
      ...(claimed.baseNote ? { baseNote: claimed.baseNote } : {}),
    };
    rebind = claimed.rebind ?? null;
    unmarkNote = claimed.unmarkNote ?? '';
    tombstoneNote = claimed.tombstoneNote ?? '';
  }
  let progressNote = '';
  if (args.progress !== undefined) {
    const pg = await appendProgress(dir, id, args.progress, { agent: exec?.agent });
    progressNote = String(args.progress).trim()
      ? `，progress 已追加（共 ${pg?.progress?.length ?? 0} 条）`
      : '，progress 为空，未追加';
  }
  // #132：写 write_scope/folders 这类字段若牵动了 status（或台账原本没这行、set 静默新建了
  // status=READY 的行），回执必须点名 —— 不然调用方拿 REVIEW 单补写域，回单时才发现状态没了。
  // #178：登 childId 引起的 READY→RUNNING 是**规定动作**，由 childNote 单独说，不算「顺手重置」。
  const statusNote = statusReceiptNote({ prev, saved, argsHadStatus: args.status !== undefined || Boolean(childIdArg) });
  // #257/#258：重开是台账的实质变化（结束态 + 理由一起翻），回执必须点名 —— 只靠 status=READY 看不出理由被清了。
  const reopenNote = reopening && saved?.ok !== false ? '，已重开（旧关单理由已清）' : '';
  let childNote = '';
  // #441：`set childId` 会顺带复用/重置副本 —— 基座真移动过就必须在**回执正文**里说出来（人看得见的位置）。
  // 措辞不另写：原样用 bind 侧已生成的那份 `baseNote`（#440），第二份口径比少一行更难维护。
  const baseNote = String(bound?.baseNote ?? '').trim();
  // #175 整改 A / #193：登记有问题（没落盘 / 没校验）时**独立字段**透出（上层要能程序化判断），
  // 文案统一走 `registrationCaveat` —— 回执里不许再出现「已登记」而无其它提示。
  let regCaveat = { note: '' };
  // 绑定已在落盘前完成（见上），这里只记账与回报。
  if (childIdArg && childGit) {
    trackConcertoChild(childIdArg, dir, id, sessionIdOf(exec?.agent));
    // 撤销老登记的结果正式由 unmarkNote 说（removed=false 时是「没有可撤销的登记」），
    // rebindNote 不再替它宣称「已撤销」—— 两句话互相打架，回执就不可信了。
    const rebindNote = !rebind ? ''
      : `${rebind.forced ? `；已强制接管（${rebind.operator} 换下原会话 ${rebind.from}` : `；换绑自 ${rebind.from}（已判死`
        + `，operator=${rebind.operator}`}`
        + `，台账记 rebind${rebind.forced ? '.forced' : ''}${unmarkNote ? '，' + unmarkNote : ''}${tombstoneNote}）`;
    regCaveat = registrationCaveat(bound);
    // 回执要报**绑定之后**的台账行：bindExisting 现在会把状态置 RUNNING（#178），
    // 不同步的话回执说 status=READY、台账其实是 RUNNING，又是一句撒谎的回执。
    saved = bound.issue ?? saved;
    const wtText = `role=worker，副本 ${bound.worktree}${bound.reused ? '（复用）' : ''}`;
    // #178：登记 = 有人真在写 → RUNNING（并发闸只数 RUNNING）。被单调性守卫挡住时点名，
    // 不许「绑定落了、状态没动」静默过关。
    const runNote = bound.status === 'RUNNING'
      ? '，台账置 RUNNING（并发闸能看见这个写者）'
      : bound.status === 'review'
        // #190：REVIEW 是排队状态 —— 换绑/登记不许把排队单踢出待合并区。
        ? '，台账保持 REVIEW（排队中的单不因登记/换绑被降级，仍在待合并区）'
        : bound.status === 'kept'
          ? `，status 未改（仍是 ${bound.statusKept || prev?.status || '原状态'}：该单已落地，单调性守卫拒绝回退）`
          : '，status 未确认（这次台账写没回执）';
    // #191（lead 拍板 ②）：只有插件自己起的会话配说「已登记」；adopt 进来的外部会话只能说
    // 「已记名（未验证，非宿主会话）」—— 回执把伪登记当既成事实正是二审那条「中」。
    const typedNow = String(markOf(childIdArg)?.provenance ?? '').trim() === 'typed';
    childNote = regCaveat.registration === 'incomplete'
      ? `，子会话 ${childIdArg} 已建出（${wtText}）${rebindNote}${runNote}；但${regCaveat.note}`
      : regCaveat.registration === 'unverified'
        // #193：盘上大概率已经写对，只是读回没确认 —— 不许说成「没落盘」，也不许不吭声。
        ? `，子会话 ${childIdArg} 已建出（${wtText}）${rebindNote}${runNote}；但${regCaveat.note}`
        : typedNow
          ? `，子会话 ${childIdArg} 已记名（未验证，非宿主会话：${wtText}；typed 不是判活证据，换绑要 rebind=true + operator）${rebindNote}${runNote}`
          : `，子会话 ${childIdArg} 已登记（${wtText}，结算报告会回写台账）${rebindNote}${runNote}`;
  } else if (childIdArg) {
    // 非 git 台账：没有副本可建，只登记会话标记（childId 的增量写在下面）。
    // #191（lead 拍板 ①②）：这条路径以前**无条件** markChild —— 闸的问询对象和写端在同一次调用里，
    // 任何字符串都能自证身份。现在只登记 `adopt=true` 采纳的外部会话，且一律 typed。
    trackConcertoChild(childIdArg, dir, id, sessionIdOf(exec?.agent));
    if (adopted) {
      const self = markOf(childIdArg) ?? {};
      let receipt;
      try {
        receipt = markChild(childIdArg, {
          ...self,
          role: regRole,
          parentId: self.parentId || sessionIdOf(exec?.agent),
          label: self.label || `issue:${id}`,
          issue: String(self.issue ?? '') || String(id),
          repo: repoHome,
          provenance: 'typed',
        });
      } catch (error) {
        if (error?.code === 'MARK_NAME_TAKEN') return refuseChild(error.code, `issue #${id} 的 childId 没记名（${error.code}）：${error.message}`);
        throw error;
      }
      regCaveat = registrationCaveat(receipt);
      childNote = regCaveat.registration
        ? `，子会话 ${childIdArg} 的${regCaveat.note}`
        : `，子会话 ${childIdArg} 已记名（未验证，非宿主会话：role=${regRole}；typed 不是判活证据，换绑要 rebind=true + operator）`;
    }
  }
  // childId 的落盘（含 `childId=''` 清空）走一次增量写：同批字段开头已整批写过，
  // 不再整批重写一遍（两次写台账会多一次 LEDGER_WRITE_CONFLICT 窗口）。
  if (args.childId !== undefined && !childGit) {
    // #178：非 git 台账同样「写入即诚实」——登 childId 就置 RUNNING（清空 childId 不动状态：
    // 那是撤登记，不是有人在写）。已落地的单被单调性守卫挡住时点名，不静默。
    // #190/#191：判据复用 `isQueuedReview`，且看**本次写完的** `saved` 而不是函数入口的 `prev` 快照 ——
    // 同一次 set 里显式 `status:'REVIEW'` + `childId` 时，prev 还是 READY，旧写法会把刚写下的 REVIEW
    // 又盖回 RUNNING（实测：READY 单上回执 status=RUNNING、台账落 {"status":"RUNNING","childId":"cs-x"}）。
    const keepReview = isQueuedReview(saved);
    const wanted = { id, childId: childIdArg, ...(childIdArg && !keepReview ? { status: 'RUNNING' } : {}) };
    // #197：入口闸（`assertChildIdResolvable`）抛的是异常，以前就这么裸逃出 setAction，
    // 回执形态与别处（`refuseChild` 的结构化 code）不一致。窗口很窄 —— 上面 :191 查过登记，
    // 只有「查完 → 这一行落盘」之间登记被抹（结算 `unmarkChild` / 人工 `code_op op=unmark`）才命中。
    let claimed;
    try {
      // #258：登记 childId 也会把状态置 RUNNING —— 对跑挂（FAILED）的单这是「重做」，
      // 显式 reopen；DONE 不在此列（继续落到 ISSUE_ALREADY_CLOSED 那条，回执点名）。
      claimed = await upsertIssue(dir, wanted, { reopen: isRedoable(saved?.issue ?? saved), agent: exec?.agent });
    } catch (error) {
      if (error?.code === 'CHILD_ID_UNRESOLVED' || error?.code === 'CHILD_ID_FOREIGN') {
        return refuseChild(error.code, `issue #${id} 的 childId 没写入：${error.message}`);
      }
      throw error;
    }
    if (claimed?.ok === false && claimed.code === 'ISSUE_ALREADY_CLOSED' && childIdArg) {
      const { status: _dropped, ...rest } = wanted;
      claimed = await upsertIssue(dir, rest, { agent: exec?.agent });
      childNote += `；status 未改（仍是 ${claimed?.status ?? prev?.status ?? '原状态'}：该单已落地，单调性守卫拒绝回退）`;
    }
    if (claimed?.ok === false) childNote += `；childId 未写入（${claimed.code ?? '写入失败'}）`;
    else {
      saved = claimed;
      if (childIdArg && keepReview) childNote += '，台账保持 REVIEW（排队中的单不因登记被降级）';
    }
  }
  // #298 本地状态变化 → GitHub status:* 机器标签。只动机器标签；失败只告警，本地状态保持。
  let labelSyncNote = '';
  const savedRow = saved?.issue ?? saved;
  // #396：字段没落盘就不许说已更新（判据见 writeScopeNotLanded）。
  const touchesScope = patch.write_scope !== undefined || patch.folders !== undefined;
  const notLanded = touchesScope
    ? writeScopeNotLanded({ patch, row: savedRow, refused: saved?.ok === false })
    : '';
  if (notLanded) {
    return {
      ok: false,
      code: 'WRITE_SCOPE_NOT_LANDED',
      report: `issue #${id} 的 ${notLanded} 没落进台账（WRITE_SCOPE_NOT_LANDED），所以不说「已更新」：`
        + `本次要写 ${JSON.stringify(patch[notLanded] ?? null)}，盘上还是 ${JSON.stringify((savedRow ?? {})[notLanded] ?? null)}。`
        + '合并闸按盘上的写域判越界 —— 回执说已更新等于让调用方以为改域成功，越界会被当成合法。',
    };
  }
  const finalStatus = String(savedRow?.status ?? '').trim().toUpperCase();
  if (finalStatus && finalStatus !== prevStatus
      && (savedRow?.githubNumber || savedRow?.source === 'github')
      && typeof loadSessionGithub === 'function') {
    try {
      const ghCfg = await loadSessionGithub(dir, exec?.agent);
      if (ghCfg?.repo) {
        const ghTok = typeof loadSessionToken === 'function' ? await loadSessionToken(dir, exec?.agent) : '';
        const sync = await syncIssueStatusLabel({
          repoRoot: dir, cfg: ghCfg, issue: savedRow, status: finalStatus, fetchImpl: deps.fetchImpl, tokenOverride: ghTok,
        });
        labelSyncNote = statusLabelSyncNote(sync, finalStatus);
      }
    } catch (error) {
      labelSyncNote = `；GitHub 状态标签未同步（${String(error?.message ?? error)}，本地状态保持 ${finalStatus}）`;
    }
  }
  // §四：写回执与 audit.writer 贯通（set 走 applyIssuePatch/mutateLedger，写者身份由当前请求事务给出）。
  const ledgerAudit = currentLedgerAudit();
  return {
    // #400：回执里的 status 取**落盘后那一行**（savedRow）而不是 upsert 的返回包 ——
    // `saved` 是 `{ok, issue}` 时 `saved.status` 恒为 undefined，回执于是把 RUNNING 印成 READY。
    report: `已更新 issue #${id}：status=${finalStatus || 'READY'}${statusNote}${reopenNote}${reviewNote}${auditNote}${triageActionNote}${childNote}${baseNote ? `；${baseNote}` : ''}${progressNote}${statusRefused}${exemptNote}${labelSyncNote}。`,
    // #175 整改 A / #193：登记没落盘 / 没校验时用独立字段透出，上层不必去正则回执。
    ...(regCaveat.registration ? {
      registration: regCaveat.registration,
      ...(regCaveat.registration === 'incomplete' ? { registrationError: regCaveat.registrationError } : {}),
      registrationNote: regCaveat.note,
    } : {}),
    ...(ledgerAudit ? { audit: ledgerAudit } : {}),
  };
}
