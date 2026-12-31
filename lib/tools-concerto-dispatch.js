// lib/tools-concerto-dispatch.js — concerto submit / dispatch action 的实现（自 tools.js 纯搬家拆出）。
import { loadIssues, upsertIssue, isClosed } from './concerto-store.js';
import { dispatchIssue, prepareIssue, reviewIdentityOf, auditIdentityOf } from './concerto-dispatch.js';
import { normalizeIssue, planSectionOf, planPathsOf, planWithinScope, planWaiversOf } from './concerto-intake.js';
import { inScope } from './constraint-util.js';
import { markChild, registrationCaveat } from './session-roles.js';
import { EXECUTOR_LABEL } from './session-roles.js';
import { needsChildRegistration } from './concerto-dispatch-decide.js';
import { sessionIdOf } from './concerto-workspace.js';
import { forceHeartbeat } from './concerto-heartbeat.js';
import { scopeReceiptNote } from './concerto-receipt-notes.js';
import { startJob } from './concerto-jobs.js';

/**
 * #238/#241：分支是本次新建的（reflog 与副本目录都无痕迹）就把 base 与依据一并说出来 ——
 * 备单与派单共用这一份文案，以前备单回执把 `prepareIssue` 已经返回的 branchCreated/branchBase
 * 全丢了，人只能从「什么都没说」猜分支是新是旧。
 */
export function branchNewText(result, id) {
  if (!result?.branchCreated) return '';
  // #424：基座来历也要说出来 —— prMode 下取远端默认分支、取不到回落本地 HEAD 时，人得从回执里
  // 直接读出「基座是谁、为什么是它、落后多少」，不然「基座取了本地 HEAD」永远是事后才发现的。
  const basis = String(result.branchBasis ?? '').trim();
  return `（分支 issue-${id} 按新单新建：reflog 与副本目录都无痕迹，base ${String(result.branchBase ?? '').slice(0, 10) || 'HEAD'}`
    + `${basis && basis !== 'no-evidence' ? `；${basis}` : ''}）`;
}

/**
 * #433：复用副本时也要说出基座 —— `worktreeBaseSha` 以前只写不读，
 * 「子会话站在哪一刻的树上开工」在回执里看不见，正是「唤醒后仍跑在前置之前」没人发现的原因。
 */
export function copyBaseText(result) {
  const note = String(result?.baseNote ?? '').trim();
  if (note) return `（${note}）`;
  if (result?.branchCreated) return '';
  const sha = String(result?.worktreeBaseSha ?? '').trim();
  return sha ? `（副本基座 ${sha.slice(0, 10)}）` : '';
}

// submit：备单（不派子会话）。插件只协调，不携带子 Agent ——
// 主 Agent 自己起子会话（DSH / 外部 Bot / CLI 都行），开工前用 set childId 登记。
// dispatch：watch 路径专用（收件箱/GitHub 轮询 = 预授权自动化，才允许插件自己 start）。
export async function dispatchSubmitAction({ deps, args, exec, dir, action }) {
  const { runCommand, resolveIssueDir, makeSemanticRoute, ensureConcerto, buildIssuePrompt, rulesForRole, makeMemoryFor, executorFor, trackConcertoChild } = deps;
  // args 只是「本次参数包」，不是完整记录：台账里已有的单（submit 落 READY 之后）若没把字段
  // 全重传一遍，args.body 就是 undefined → issue.body 空 → `planSectionOf('')` 判「正文里没有
  // `## 怎么做` 段」；write_scope/declaredDeletes/caps/folders/tags 也会按缺失值走（判据写域、
  // caps 闸、合并闸全拿空值比对）。所以先按 id 从台账取既有行当底，args 只覆盖显式传入的字段。
  // #431：`dependsOn` 也透传 —— 备单/派单是「这单要等谁」的唯一人工入口，漏这一项就等于
  // 台账里的依赖边只能靠手改 json 补。
  const RAW_FIELDS = ['id', 'title', 'body', 'repo', 'folders', 'write_scope', 'declaredDeletes', 'caps', 'dependsOn', 'tags', 'progress', 'status'];
  const raw = {};
  const wantId = String(args.id ?? '').trim().replace(/^#/, '');
  let prevExplicitScope = [];
  // #273：台账里那条旧行也要给「返工判定」用（有没有 report），所以提到外层。
  let ledgerRow = null;
  if (wantId) {
    const dirs = [...new Set([resolveIssueDir(dir, { id: args.id, repo: args.repo, folders: args.folders }), dir])];
    for (const d of dirs) {
      // 读台账失败不当硬错误（git 偶发失败不能把派单全堵死），但也不 fail-open：
      // 兜不到时底为空，body 仍为空，BODY_NO_PLAN 照拦（见 test 用例③）。
      const ledger = await loadIssues(d).catch(() => null);
      const row = ledger?.issues?.find((it) => String(it?.id ?? '').trim().replace(/^#/, '') === wantId);
      if (!row) continue;
      for (const k of RAW_FIELDS) if (row[k] !== undefined && row[k] !== null) raw[k] = row[k];
      ledgerRow = row;
      break;
    }
    // #132：台账底在 args 覆盖**之前**的显式写域 —— 回执里区分「首次派生」与「被顶替」要用它。
    prevExplicitScope = (Array.isArray(ledgerRow?.write_scope) ? ledgerRow.write_scope : []).filter(Boolean);
  }
  // #414 二审：DONE 是终态 —— 在本入口就拒，位置必须在建副本之前。以前派单入口没有这道闸，
  // 拒因来自 bindExisting / 台账写守卫，而那时 `ensureWorktree` 已经建出一条空分支了：
  // 成果已推送、分支又被清理链删掉（`cleanupMergedPrCopies` 只在 DONE 上跑）的单，
  // 就这样被演成「全新单」，审校只能审到空 diff（#403 实证）。
  // 副本层另有一条同类判据（`lib/concerto-worktree.js` 的 publishedTraceOf 不再豁免 DONE），
  // 两处各拒一次、互不指望。看**台账行**而不看 args：重开要走 `set status=READY`。
  if (String(ledgerRow?.status ?? '').trim().toUpperCase() === 'DONE') {
    const abandoned = String(ledgerRow?.closedReason ?? '').trim() === 'abandoned';
    return {
      ok: false, code: 'ISSUE_ALREADY_CLOSED',
      report: `${action} 被拒（ISSUE_ALREADY_CLOSED）：issue #${wantId} 已是 DONE（终态），不建副本、也不接新会话。`
        + (abandoned
          ? `这是中止单（closedReason=abandoned）：要重新开工先 \`code_op set id=${wantId} status=READY\` 重开，再派单。`
          : `这单不重开：合并/失败的后续要另开单（回归用 \`code_op regress from=${wantId}\`）。`),
    };
  }
  for (const k of RAW_FIELDS) if (args[k] !== undefined && args[k] !== null) raw[k] = args[k];

  const norm = normalizeIssue(raw, { idFallback: args.id });
  if (!norm.ok) {
    return { ok: false, report: `${action} 缺少必填字段：${norm.missing.join('、')}（folders 要给显式值，正文路径不抽；id/title 得给）。` };
  }
  const issue = norm.issue;
  const id = issue.id;
  // #132：把「本次生效的写域」写进回执 —— 显式值被 folders 派生值顶替这件事，
  // 只能让它在派单回执里现形，不能拖到合并闸 FAIL 才暴露。判定看 args 的**键**，
  // 不看归一化后的值（归一化后分不出「没给」）。
  const scopeNote = scopeReceiptNote({
    action,
    effective: issue.write_scope ?? [],
    argsHadWriteScope: args.write_scope !== undefined,
    argsHadFolders: args.folders !== undefined,
    prevExplicit: prevExplicitScope,
  });
  // 派单前先校验施工单：缺 `## 怎么做` 的任务书，接单 Agent 只能自己猜从哪下手、分几步。
  // 审校/审计的任务书由插件铸（不采用 issue.body），历史单也不回溯重写，故这两类豁免。
  const role = action === 'dispatch' ? (String(args.role ?? '').trim() || 'worker') : 'worker';
  let planWarn = '';
  if (role !== 'reviewer' && role !== 'auditor') {
    const plan = planSectionOf(issue.body);
    if (!plan.ok) {
      return {
        ok: false,
        code: 'BODY_NO_PLAN',
        report: `${action} 被拒（BODY_NO_PLAN）：${plan.reason}。\`## 怎么做\` 是给接单 Agent 的施工单，至少写四件事：改动边界（先动哪个文件）、实现顺序（几步）、最容易错的地方、明确不做什么。最短范例：\n`
          + '## 怎么做\n1. 先读 lib/x.js，改动点在 y。\n2. 只改 lib/x.js 与 test/x.test.mjs，别的文件不碰。',
      };
    }
    // #270：施工单点名的路径必须落在本单写域内 —— 否则实现者要么越界要么卡住，
    // 而这条纯靠文本与写域比对就能判，不必等合并闸。只认反引号里的显式路径（散文不抽）。
    const scopeNow = issue.write_scope ?? [];
    const waived = planWaiversOf(plan.text);
    const check = planWithinScope(planPathsOf(plan.text), scopeNow, waived);
    const quoted = (list) => list.map((p) => `\`${p}\``).join('、');
    // #273：只有**新备单**硬拒。返工 / 唤醒一条有历史的单（台账有报告、已经结束过、或停在 REVIEW）
    // 时施工单是既成事实（写它的人不在现场，改它还会让「偏离施工单」的报告失真），按警告放行 ——
    // 越界仍由合并闸的判据兜住。「结束过」复用 store 的唯一谓词 isClosed（DONE / FAILED / mergeCommit 在册）。
    const rework = Boolean(String(ledgerRow?.report ?? '').trim())
      || String(issue.status ?? '').toUpperCase() === 'REVIEW'
      || isClosed(ledgerRow);
    if (!check.ok) {
      if (!rework) {
        return {
          ok: false,
          code: 'BODY_PLAN_OUT_OF_SCOPE',
          report: `${action} 被拒（BODY_PLAN_OUT_OF_SCOPE）：\`## 怎么做\` 点名的路径不在本单 write_scope 内：${quoted(check.outside)}。`
            + `当前 write_scope：${scopeNow.length ? quoted(scopeNow) : '（空，这单没有写域）'}。`
            + '改法：把越界路径从施工单里去掉，或给这单补写域（submit 时传 folders 或 write_scope）；'
            + '确实要碰写域外的老路径，就在施工单里单独写一行 `不在写域：`路径`（理由）` 显式放行（回执里记成警告）。'
            + '引用/否定/通配（`不改 X`、`词表来自 X`、`lib/*.js`）不算点名。',
        };
      }
      planWarn = `警告：历史施工单有 ${check.outside.length} 条越界路径（仅警告，未拦）：${quoted(check.outside)}。`;
    }
    const warn = waived.filter((p) => !inScope(p, scopeNow));
    if (warn.length) {
      planWarn += `${planWarn ? ' ' : ''}警告：施工单里 ${warn.length} 条「不在写域」声明按显式放行处理（${quoted(warn)}）——这些改动合并闸仍会判越界。`;
    }
  }
  await ensureConcerto(dir, exec?.agent);
  const parent = exec?.agent;
  if (!parent) return { ok: false, report: `${action} 失败：拿不到调用方 Agent（exec.agent 未定义）。` };
  const targetDir = resolveIssueDir(dir, issue);
  const semanticRoute = await makeSemanticRoute(targetDir);

  // #431 复审：`dependsOn` 非空时 dispatch 不能真起会话 —— 起了就等于依赖边不存在（这单跑在没合的前置之上）。
  // 这种输入按备单处理：只落台账 PARKED + 副本，等下一 tick 的唤醒闸把它放回 READY，再派。
  const dependsOn = Array.isArray(issue.dependsOn) ? issue.dependsOn : [];
  const parkedFirst = action === 'dispatch' && role === 'worker' && dependsOn.length > 0;
  if (action === 'submit' || parkedFirst) {
    let result;
    try {
      result = await prepareIssue({
        dir: targetDir, issue, runCommand, proposeGitInit: true,
        // #222：串行闸要判活写者，判活装置跟派单同一个（备单自己拿不到执行器）。
        ex: executorFor(parent), parentId: sessionIdOf(parent),
        // #396：身份透到台账层 —— 写域闸按它判「谁能改判据范围」（备单也是写域的一个入口）。
        agent: exec?.agent,
      });
    } catch (error) {
      return { ok: false, report: `submit 失败：${error instanceof Error ? error.message : String(error)}` };
    }
    if (!result.ok) {
      if (result.code === 'GIT_INIT_PROPOSE') return { ok: false, report: result.reason };
      return { ok: false, code: result.code, report: `submit 被拒（${result.code}）：${result.reason}` };
    }
    const prompt = String(args.prompt ?? '').trim()
      || buildIssuePrompt(issue, targetDir, { logger: deps.ctx?.logger });
    const tagText = Array.isArray(result.tags) && result.tags.length ? `，tags：${result.tags.join(',')}` : '';
    // 回执要说出台账到底是哪个状态：写了 PARKED 却报 READY，人就会去等一个不会开工的工位。
    // 回执说「台账哪个状态」要按**真写进去的那个**（REVIEW 排队单重复备单不会被降级）。
    const parkedNow = String(result.status ?? '').toUpperCase() === 'PARKED';
    const parkedText = parkedNow
      ? `台账 PARKED（等前置 ${dependsOn.map((dep) => `#${dep}`).join(' ')}）：`
        + '前置全部合进主干后，依赖唤醒闸最迟一个 tick 内把它放回 READY（live 的「等你」显示「前置已合，等你派单」），'
        + '那时再派单；前置 FAILED / 中止 / 不存在 → 不唤醒，原因写进 `waitingOn.why`。'
      : `台账 ${String(result.status ?? 'READY').toUpperCase()}。`;
    const what = parkedFirst ? '备单完成（本次是 dispatch，但依赖边非空：不起会话，只把工位备好）' : '备单完成';
    return {
      report: [
        `issue #${id} ${what}${tagText}，副本 ${result.worktree}，${parkedText}${branchNewText(result, id)}${copyBaseText(result)}`,
        ...(result.writerNote ? [result.writerNote] : []),
        scopeNote,
        ...(planWarn ? [planWarn] : []),
        parkedFirst
          ? '本次没有起会话：等它被唤醒成 READY 之后，再 `code_op op=dispatch`（或自己起子会话）用下面的任务单开工：'
          : '插件不派子 Agent：自己起一个子会话（cwd 用上面的副本路径），把下面的任务单投给它：',
        '---',
        prompt,
        '---',
        parkedNow
          ? `现在先别开工（台账 ${result.status}）：等 \`live\` 里它变成「前置已合，等你派单」再动手；`
            + `开工后把子会话 id 登记进来（concerto set id=${id} childId=<子会话id>），结算报告才能回写台账。`
          : `开工后把子会话 id 登记进来（concerto set id=${id} childId=<子会话id>），结算报告才能回写台账。`,
      ].join('\n'),
    };
  }

  // dispatch（watch 路径）
  // 审校/审计会话只由主 Agent 派：它们本身不产出代码，但会消耗资源、写下结论，
  // 让实现者（或任何子会话）自己派审校/审计等于给它一个可以刷的闸。
  if (role === 'reviewer' || role === 'auditor') {
    const who = role === 'auditor' ? auditIdentityOf(exec?.agent) : reviewIdentityOf(exec?.agent);
    if (who.role !== 'main') {
      return { ok: false, report: `role=${role} 只能由主 Agent 派：当前会话身份是 ${who.role}。${role === 'auditor' ? '审计' : '审校'}会话由主 Agent 用 code_op dispatch id=${id} role=${role} 起，子会话没有这个权限。` };
    }
  }
  // 审校/审计任务书都由插件写（dispatchIssue 里忽略调用方 prompt），
  // 这里只是把「调用方给的 prompt 没被采用」这件事讲明白。
  const promptGiven = String(args.prompt ?? '').trim();
  const prompt = promptGiven || buildIssuePrompt(issue, targetDir, { logger: deps.ctx?.logger });
  const executor = executorFor(parent);
  if (!executor) {
    return { ok: false, report: `${action} 失败：没有可用执行器（DSH 需要 subagents.startActivation；换成 CLI 执行器也能派单）。${scopeNote}` };
  }
  let result;
  try {
    result = await dispatchIssue({
      dir: targetDir, issue, prompt, parent, executor, role,
      runCommand,
      maxGroups: deps.config?.maxGroups,
      promptPrefix: rulesForRole(targetDir, role, issue),
      semanticRoute,
      memoryFor: makeMemoryFor(targetDir, parent),
      // #154：失败回执带 childId 时由 dispatchIssue 的失败出口负责登记（实现者会话），
      // 不传 track 它只能回一句「需人工认领」。
      trackConcertoChild,
    });
  } catch (error) {
    return { ok: false, report: `${action} 失败：${error instanceof Error ? error.message : String(error)}` };
  }
  if (!result.ok) {
    // #154：回执带 childId = 会话可能已建出。登记放在 dispatchIssue 的失败出口里做
    // （result.adopted 记结果：实现者会话已进身份表 + 在飞表，审校/审计无身份标记、只收回执 id）——
    // 这里再 track 一遍会把同一个 issueId 重复 push 进在飞表，结算时出队错位。
    const extra = result.adopted ? `（${result.adopted}）` : '';
    // #244：判不出死活时回执里的 `rebind=true` 是 `set` 的参数，dispatch 收不到；光重复判词
    // 等于把人指到一个不存在的出口。给两条 dispatch 侧能照做的命令（unmark 点名登记 →
    // 再 dispatch 由 decideReuse 的 orphan 判据换绑），别只改文案不打补丁。
    // #251：CHILD_TOMBSTONED 同族 —— 墓碑键永久不复用，但这张单**没被封锁**：清掉台账指针就能
    // 继续派（墓碑只禁「复用那个已结算的会话」）。两条都在真仓库上跑过，用例钉住「清指针后
    // dispatch 真起会话」；`unmark` 不是这里的出口（它不动台账指针，重派照样撞同一个墓碑）。
    const exitNote = result.code === 'CHILD_LIVENESS_UNKNOWN'
      ? `\n出口：\`code_op op=unmark id=${id}\` 抹掉这张单的会话登记（只抹归属判得出的键），`
        + `再 \`code_op op=dispatch id=${id}\` —— 登记不在时按「无写者」自动换绑，台账记 \`rebind.orphan\`。`
      : result.code === 'CHILD_TOMBSTONED'
        ? `\n出口：老键有结算墓碑，那个会话永久不复用，但这张单没被封锁 —— \`code_op op=set id=${id} childId=''\` 清掉台账指针，`
          + `再 \`code_op op=dispatch id=${id}\` 按新建派单；换人也可以直接 `
          + `\`code_op op=set id=${id} childId=<新会话> rebind=true operator=<你>\`（台账记 \`rebind.forced\`）。`
        : '';
    return {
      ok: false, code: result.code,
      ...(result.childId ? { childId: result.childId } : {}),
      ...(result.copyCode ? { copyCode: result.copyCode } : {}),
      report: `${action} 被拒（${result.code}）：${result.reason}${extra}`
        + (result.copyCode ? `（副本原因码 ${result.copyCode}）` : '') + exitNote,
    };
  }
  // 执行器没钉住 → 账本留 capsWarnings（心跳 risk 第 5 条据此报），并立即跑一次心跳。
  // #429：派发与结果的机读契约 —— 一次派发发生过什么落进 `runtime/jobs/<jobId>.json`（执行器无关）。
  // 只走到这里才建：被闸拒 / CAPS_MISSING / TOO_MANY_GROUPS 的派发没发生，不留痕。
  // promptSha256 取 dispatchIssue **真发出去**的那份（审校/审计的任务书由插件铸，调用方 prompt 不作数）。
  let jobNote = '';
  try {
    // 记本次派单真用的执行器：配了 `config.executor.command` 就走 CLI 执行器，不再写进程级 `dsh` 标签。
    const executorLabel = deps.config?.executor?.command ? 'cli' : EXECUTOR_LABEL;
    const started = await startJob({ issueId: id, role, executor: executorLabel, prompt: result.promptText ?? prompt });
    jobNote = `jobId=${started.jobId}`;
  } catch (error) {
    // 记录写不进去不许把一次已经起出会话的派单报成失败 —— 但也不能静默。
    jobNote = `注意：派发记录未落盘（runtime/jobs）：${error instanceof Error ? error.message : String(error)}`;
  }
  if (Array.isArray(result.capsWarnings) && result.capsWarnings.length) {
    await upsertIssue(targetDir, { id, capsWarnings: result.capsWarnings }).catch(() => {});
    void forceHeartbeat(targetDir);
  } else {
    // 这次钉住了 → 清掉上一轮的警告，否则 risk 第 5 条永久为真（派单成功路径顺手复位）。
    // 注意：`issue` 是 normalizeIssue 的产物，永远没有 capsWarnings 字段——
    // 必须读账本那一行才知道上一轮留没留过。
    const persisted = (await loadIssues(targetDir).catch(() => null))?.issues
      ?.find((it) => String(it.id) === String(id));
    if (Array.isArray(persisted?.capsWarnings) && persisted.capsWarnings.length) {
      await upsertIssue(targetDir, { id, capsWarnings: [] }).catch(() => {});
    }
  }
  let registrationNote = '';
  // #174 整改：只要这轮**建出了新会话**就登记身份 —— 判据是 `needsChildRegistration`（非 reuse），
  // 不是 `mode === 'create'`。判死换绑（mode='rebind'，lib/concerto-dispatch-run.js 的 auto:dead）
  // 同样是新会话：漏登记就等于交出一条没有 parentId / role / worktree / repo 的会话，
  // 下轮 classify 恒 unknown、写闸把它当未登记会话走主 Agent 分支（副本围栏与墓碑对它全失效）。
  if (needsChildRegistration(result.mode)) {
    try {
      // #175：markChild 的存储失败（MARKS_*）不再抛，而是返回 `registration:"incomplete"` 回执。
      // 会话已经建出来了，必须照旧 track；回执里明说「会话已建、登记未落」，不复述成派单失败。
      const registration = markChild(result.childId, { role, parentId: parent.id, label: `issue:${id}`, worktree: result.worktree, scratch: result.reviewScratch, repo: targetDir });
      // #193：除了「没落盘」，也要交底「写了但读回没校验」—— 两者处置不同，不能都不吭声。
      const caveat = registrationCaveat(registration);
      if (caveat.registration === 'incomplete') {
        registrationNote = `；身份登记未落（${registration.registrationError}）：会话已建、登记未落，只留了最小登记，复用判据须把它当孤儿处理`;
      } else if (caveat.registration === 'unverified') {
        registrationNote = `；${caveat.note}`;
      }
    } catch (error) {
      // 插件自造的 childId 按单生成，撞上别的 issue 属于真冲突（#150）：如实拒，别把异常抛成「工具挂了」。
      if (error?.code === 'MARK_NAME_TAKEN') {
        return { ok: false, code: error.code, report: `${action} 已起子会话 ${result.childId}，但会话键登记被拒（${error.code}）：${error.message}` };
      }
      throw error;
    }
  }
  trackConcertoChild(result.childId, targetDir, id, sessionIdOf(parent));
  // #182 低3：领取阶段「撤销老会话登记 / 给老会话落墓碑」这两条 note 以前在新建路径被丢了。
  const claimNote = [result.unmarkNote, result.tombstoneNote]
    .map((t) => String(t ?? '').trim().replace(/^；/, ''))
    .filter(Boolean)
    .join('；');
  // #224：第三档措辞 —— RESUMABLE 走的是复用路径，但它上次被中断、没结算，别写成「复用活会话」。
  const verb = result.resume
    ? '续跑原会话（上次被中断，未结算，串行追加）'
    : result.mode === 'reuse' ? '复用已有子会话（串行追加）' : '新建持久子会话';
  // #220：副本是重建出来的就说出来 —— 否则「副本被谁拆过、这一轮重建了」永远只有 git 现场知道。
  const copyText = result.copyCode === 'COPY_REBUILT'
    ? '（检测到台账里的副本已不可用，本轮已重建副本：COPY_REBUILT）'
    : '';
  const wtText = (result.worktree ? `，工作树 ${result.worktree}` : '（未建独立工作树，直接改原目录）') + copyBaseText(result);
  // #238：分支是本次新建的（reflog 与副本目录都没有存在痕迹）就把 base 与依据一并说出来 ——
  // 以前这里一句不提，「分支是从哪开的」只能靠人自己去 git 里猜。
  const branchText = branchNewText(result, id);
  if (role === 'reviewer' || role === 'auditor') {
    const isAudit = role === 'auditor';
    // #419：工位指针不在这里写了 —— 那样写永远是「会话起来之后才登记」，判活与写指针之间没有互斥，
    // 两个近同时的派单会双双起来；而且 `.catch(() => {})` 把「指针根本没落盘」吞成一句成功回执。
    // 现在指针由 startNew 在台账写锁内 CAS 落定（setReviewerSlot），这里只读回来如实交代，
    // 对不上就明说（这是「出现了两个在飞审校」的最后一道人工兜底，不许静默）。
    const slotField = isAudit ? 'auditorChildId' : 'reviewerChildId';
    const landed = String((await loadIssues(targetDir).catch(() => null))?.issues
      ?.find((it) => String(it?.id) === String(id))?.[slotField] ?? '').trim();
    const slotText = landed === String(result.childId ?? '').trim()
      ? `台账 ${slotField} 已记 ${result.childId}（再派按在飞拦）。`
      : `注意：台账 ${slotField} 是 ${landed || '（空）'}，与本次会话 ${result.childId} 对不上（工位没落定）：先人工核对，别紧接着再派第二个。`;
    const ignored = promptGiven ? `${isAudit ? '审计' : '审校'}提示词由插件生成，已忽略调用方传入的 prompt。` : '';
    // 方案 B（用户 m32912）：只读角色缺 sandbox 不再拦派单（CLI 执行器永远钉不住，
    // 硬拦等于那条路上永远没有审校）。没钉住就如实说，并点出兜底是 review.sha 绑定。
    // 钉的是什么档位要说准：有草稿副本时审校跑在草稿里（workspace-write），
    // 真副本靠「不在它的 workspace 里」保护，不是靠 mode 锁。
    const ro = result.reviewScratch && result.sandboxPinned
      ? `它跑在一次性草稿副本 ${result.reviewScratch}（sandbox/mode=workspace-write：可写，但走管道的子进程被内核拦 —— \`node --test\` 之类会 EPERM）；真副本 ${result.worktree ?? ''} 只读，不在它的 workspace 里。没跑成的验证由合并闸的测试闸在主工作树上补（记 reviewPartial）。`
      : result.sandboxPinned
        ? '它已被钉成只读沙箱（sandbox/mode=read-only），写操作会被内核拦掉。'
        : result.reviewScratch
          ? `它跑在一次性草稿副本 ${result.reviewScratch}（可写），但沙箱没钉住（${(result.capsWarnings ?? []).join('；') || '执行器未声明 sandbox'}）——真副本的写保护靠 cwd 隔离，不靠内核。`
          : `注意：这份结论没有只读沙箱兜着（${(result.capsWarnings ?? []).join('；') || '执行器未声明 sandbox'}）。`
            + '审校者若改了副本，合并时会因提交对不上被判 REVIEW_STALE（结论绑定在审校时的 commit 上）。';
    // #74：派审校前已把副本未提交改动落成 commit —— 审的就是那个 commit，回执里说清楚。
    const committedText = result.pendingCommit?.committed && result.pendingCommit.sha
      ? `已把副本未提交改动提交为 ${String(result.pendingCommit.sha).slice(0, 10)}，审的就是它。`
      : '';
    if (isAudit) {
      return { report: `issue #${id} 已派审计：auditor 子会话 ${result.childId}${wtText}${copyText}${branchText}${registrationNote}。${slotText}${committedText}${ro}结算时把 \`VERDICT: PASS|FAIL\` 回写 issue.audit（状态不动）。${ignored}\n${jobNote}` };
    }
    return { report: `issue #${id} 已派审校：reviewer 子会话 ${result.childId}${wtText}${copyText}${branchText}${registrationNote}。${slotText}${committedText}${ro}结算时把 \`VERDICT: PASS|FAIL\` 回写 issue.review（状态不动）。${ignored}\n${jobNote}` };
  }
  // #190：这条单本来就在待合并区排队（REVIEW）时，落账不许把它说成/改成 RUNNING
  // （判据见 concerto-dispatch-bind.js 的 isQueuedReview；reviewKept 由 recordLedger 透出）。
  const ledgerText = result.reviewKept
    ? '台账保持 REVIEW（排队中的单不因登记/换绑被降级，仍在待合并区）'
    : '账本已记 RUNNING';
  // #221：放行时说清「台账里那些 RUNNING 是尸体、没占名额」—— 否则下一个人还会去等它结算。
  const writerNote = String(result.writerNote ?? '').trim();
  return { report: `issue #${id}${verb}：子会话 ${result.childId}${wtText}${copyText}${branchText}${registrationNote}。${scopeNote}${planWarn ? `。${planWarn}` : ''}${claimNote ? `${claimNote}。` : ''}${ledgerText}${writerNote ? `。${writerNote}` : ''}；子会话结算时报告会回写 issues.json。\n${jobNote}` };
}
