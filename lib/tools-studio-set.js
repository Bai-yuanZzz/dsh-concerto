// lib/tools-studio-set.js — code_studio set action 的实现（自 tools.js 纯搬家拆出）。
// 直接写一条 issue 的字段；登记 childId 时顺带接上结算（主 Agent 起的子会话
// 只有登了记，它的结束事件才会回写这条 issue 的台账）。
import { loadIssues, saveQueue, upsertIssue, getIssue, appendProgress } from './studio-store.js';
import { unverifiedShas, isGitWorkTree, bindExisting } from './studio-dispatch.js';
import { markChild, markOf, markNameTaken, unmarkChild } from './session-roles.js';
import { sessionIdOf } from './studio-workspace.js';
import { recordReview, reviewIdentityOf, recordAudit, auditIdentityOf } from './studio-dispatch.js';
import { lettersRoot } from './studio-letters.js';
import { harvestAndStore } from './studio-experience.js';
import { repoIdentity } from './studio-repo.js';
import { signalFromIssue } from './studio-knowledge.js';
import { statusReceiptNote } from './studio-receipt-notes.js';
import { childLiveness } from './executor.js';

export async function setAction({ deps, args, exec, dir }) {
  const { runCommand, resolveIssueDir, trackStudioChild, executorFor } = deps;
  // 仓库级开关（不带 id）：queue=true|false 切整仓串行/并行。
  if (!String(args.id ?? '').trim() && args.queue !== undefined) {
    await saveQueue(dir, args.queue === true);
    return { report: `仓库 ${dir} 串行已${args.queue === true ? '开启（有在飞单时不接新单）' : '关闭（默认并行分叉）'}。` };
  }
  const id = String(args.id ?? '').trim().replace(/^#/, '');
  if (!id) return { report: 'set 需要 id（或不带 id 传 queue 切仓库串行）。' };
  // #132：写入**之前**的台账行 —— 回执里判断「status 被牵动 / 幽灵新建行」要用它。
  // 顺带复用给下面的 progress 存在性检查，不再二次读台账。
  const prev = await getIssue(dir, id).catch(() => null);
  const patch = { id };
  for (const key of ['title', 'repo', 'body', 'status', 'report', 'prUrl', 'prBranch']) {
    if (args[key] !== undefined) patch[key] = args[key];
  }
  // 手写的报告也过同一道 sha 校验：不然「编造交付」只要绕开结算钩子、直接 set report 就行。
  if (typeof patch.report === 'string' && patch.report.trim()) {
    const bad = unverifiedShas(dir, patch.report);
    if (bad) patch.reportUnverified = bad;
  }
  if (args.folders !== undefined) patch.folders = args.folders;
  if (args.tags !== undefined) patch.tags = args.tags;
  // 分流档位：只剩 split / blocked 两种「明确不许直改」。文档不需要开单，
  // 代码与配置一律走副本，所以没有 trunk 档。
  if (args.triage !== undefined) {
    const decision = String(args.triage ?? '').trim().toLowerCase();
    if (!['branch', 'split', 'blocked'].includes(decision)) {
      return { ok: false, report: `triage 只接受 branch / split / blocked，收到 ${JSON.stringify(args.triage)}` };
    }
    patch.triage = { decision, at: new Date().toISOString(), by: sessionIdOf(exec?.agent) || 'unknown' };
  }
  // 写域与删除声明：合并判据只读这两个字段，没有写入入口的话
  // 「删了文件」的单子会在 delete-not-declared 上永远合不进主干。
  if (args.write_scope !== undefined) {
    patch.write_scope = (Array.isArray(args.write_scope) ? args.write_scope : [])
      .map((s) => String(s ?? '').trim().replace(/\\/g, '/')).filter(Boolean);
  }
  if (args.declaredDeletes !== undefined) {
    patch.declaredDeletes = (Array.isArray(args.declaredDeletes) ? args.declaredDeletes : [])
      .map((s) => String(s ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
  }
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
  // review 走独立入口：枚举校验 + 拒绝实现者自评，别让 set 变成「随便写个 PASS」。
  // 身份由 reviewIdentityOf 从宿主给的会话头 + 插件自己的标记里判，**完全不看 args**
  // —— 调用方能填的身份等于可以自称审校者。
  let reviewNote = '';
  let auditNote = '';
  if (args.review !== undefined) {
    const who = reviewIdentityOf(exec?.agent);
    const rec = await recordReview(dir, id, {
      verdict: args.review?.verdict,
      by: args.review?.by || who.id || 'unknown',
      byRole: who.role,
      // report 由审校会话产出；set 时带进来只作为人工补录，闸门判定仍看账本这一份。
      ...(typeof args.review?.report === 'string' ? { report: args.review.report } : {}),
      runCommand,
    });
    if (!rec.ok) return { ok: false, report: `issue #${id} 的 review 没写入（${rec.code}）：${rec.reason}` };
    reviewNote = `，review=${rec.review.verdict}（${rec.review.by || '未知'}）${rec.note ? `；${rec.note}` : ''}`;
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
        + `code_op dispatch id=${id} role=${isAudit ? 'auditor' : 'reviewer'}（插件会登记 ${isAudit ? 'auditorChildId' : 'reviewerChildId'}）。set 只接受 role=worker。`,
    };
  }
  if (wantedRole && wantedRole !== 'worker') {
    return { ok: false, report: `role 只接受 worker，收到「${wantedRole}」。` };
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
    if (!rec.ok) return { ok: false, report: `issue #${id} 的 audit 没写入（${rec.code}）：${rec.reason}` };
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
  if (childIdArg) {
    const liveRole = String(markOf(childIdArg)?.role ?? '').trim();
    if (liveRole && liveRole !== regRole) {
      return {
        ok: false,
        report: `会话 ${childIdArg} 已经以 role=${liveRole} 登记过（一个会话只有一个角色），`
          + `不能再按 ${regRole} 用 —— 审校必须另起新会话（自审无效）。`,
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
    if (taken) return { ok: false, code: taken.code, report: `issue #${id} 的 childId 没登记（${taken.code}）：${taken.message}` };
  }
  // 子会话登记统一走 bindExisting（建/复用副本 + childId + 会话标记）。
  // 非 git 台账（纯记账用途，没有副本可建）退回老的纯登记路径。
  const childGit = childIdArg ? await isGitWorkTree(dir, runCommand) : false;
  if (args.childId !== undefined && !childGit) patch.childId = childIdArg;
  if (args.progress !== undefined && !prev) {
    return { ok: false, report: `issue #${id} 的 progress 没写入：找不到这条 issue。` };
  }
  // 先绑定后落盘：绑定失败时账本保持原样，不会出现「status 写了、childId 没写」的半套状态。
  //
  // 一单一副本（#164）：一个副本只有一个写者。以前这里恒传 force，`bindExisting` 的
  // CHILD_CONFLICT 在这条路径上永远不可达 —— 副本被静默交给第二个会话，两个写者同时改
  // 同一批文件（#162 事故）。现在按老会话的死活推导：
  //   · 无既有 childId / 同一个会话 → 现行行为；
  //   · 老会话已死 → 放行，台账记 rebind{from,at}；
  //   · 老会话还活着 → 拒（副本只有一个写者）；
  //   · 判不出死活 → 保守拒（判不了不静默放行）；
  //   · 显式 rebind=true → 强制换绑，也必须留痕（rebind.forced）。
  //
  // #169：childId 被拒时同批其它字段不许连坐丢弃。以前两条拒绝 return 都在这条线之前，
  // status/report/tags/write_scope 被静默吞掉，回执却只说 childId —— 一半落一不落、
  // 回执只提一半，调用方无从知道。现在先把其它字段落盘、逐条点名再拒。
  const refuseChild = async (code, message) => {
    const fields = Object.keys(patch).filter((key) => key !== 'id');
    let written = '';
    if (fields.length) {
      try {
        await upsertIssue(dir, patch);
        written = `同批其它字段（${fields.join('、')}）已照常写入台账。`;
      } catch (error) {
        written = `同批其它字段（${fields.join('、')}）也写入失败：${error?.message ?? error}`;
      }
    }
    return { ok: false, code, report: `${message}${written}` };
  };
  let forceBind = false;
  let rebind = null;
  const prevChild = String(prev?.childId ?? '').trim();
  if (childIdArg && childGit && prevChild && prevChild !== childIdArg) {
    const at = new Date().toISOString();
    if (args.rebind === true) {
      forceBind = true;
      rebind = { from: prevChild, to: childIdArg, at, forced: true };
    } else {
      // 探测范围是**被判会话自己的**父会话（#169）：拿调用方的父会话去翻目录，老会话
      // 在别处起的时候永远找不到 —— 那就成了「没证据」，而不是「证据是死」。
      const liveParent = String(markOf(prevChild)?.parentId ?? '').trim() || undefined;
      const live = await childLiveness(executorFor ? executorFor(exec?.agent) : null, prevChild, { parentId: liveParent });
      if (live === 'alive') {
        return await refuseChild('CHILD_CONFLICT', `issue #${id} 的副本仍归会话 ${prevChild}（${prev?.worktree ?? '副本'} 只能有一个写者），没有换绑到 ${childIdArg}。`
          + `真要换人先 \`code_op cancel id=${id}\`，或等它结算；确实要强换传 rebind=true（台账会留痕）。`);
      }
      if (live !== 'dead') {
        return await refuseChild('CHILD_LIVENESS_UNKNOWN', `issue #${id} 没有换绑到 ${childIdArg}：判不出老会话 ${prevChild} 是否还活着`
          + `（${liveParent ? '执行器拿不到会话状态' : '会话标记里没有它的 parentId，无从探测'}），判不了就不放行 —— 同一个副本只能有一个写者。`
          + `确认它已死后传 rebind=true 强制换绑（台账留痕），或先 code_op cancel id=${id}。`);
      }
      rebind = { from: prevChild, to: childIdArg, at };
      forceBind = true;
    }
  }
  let bound = null;
  let unmarkNote = '';
  if (childIdArg && childGit) {
    // childId 与 rebind 一次落盘（#169）：以前 rebind 在 bindExisting 之后再补一次
    // upsertIssue，第二次撞 LEDGER_WRITE_CONFLICT 就留下「已换绑、无 rebind 留痕」。
    bound = await bindExisting({
      repoDir: dir, repoIdentity: repoHome, issueId: id, sessionId: childIdArg, label: `issue:${id}`,
      parentId: sessionIdOf(exec?.agent), force: forceBind, rebind: rebind ?? undefined, runCommand,
    });
    if (!bound.ok) return await refuseChild(bound.code ?? 'BIND_FAILED', `issue #${id} 的 childId 没换成 ${childIdArg}（${bound.code}）：${bound.reason}`);
    // #169：换人成功后撤销老会话的登记 —— 会话标记就是副本白名单，不撤 = 老会话被唤醒后
    // 仍能写同一份副本，两写者又回来了。归属判不出（unmarkChild 拒）就如实说，不静默吞。
    if (rebind) {
      try {
        const removed = unmarkChild(prevChild, { issue: id, repo: repoHome, worktree: prev?.worktree });
        unmarkNote = removed
          ? `已撤销老会话 ${prevChild} 的登记`
          : `老会话 ${prevChild} 没有可撤销的登记`;
      } catch (error) {
        unmarkNote = `老会话 ${prevChild} 的登记没撤销（${error?.code ?? error?.message ?? error}；需人工 \`code_op unmark id=${id}\`）`;
      }
    }
  }
  let saved = await upsertIssue(dir, patch);
  // #94 单调性守卫命中：终态单不许被 set 打回非终态。status 拒写，其它字段（报告正文、
  // tags…）照常落盘 —— 否则「合并后补报告」会被连坐。拒绝要如实回报，不静默吞。
  let statusRefused = '';
  if (saved?.ok === false && saved.code === 'ISSUE_ALREADY_CLOSED') {
    const { status: _dropped, ...rest } = patch;
    saved = Object.keys(rest).length > 1 ? await upsertIssue(dir, rest) : saved.issue;
    statusRefused = `，status 未改（守卫 ISSUE_ALREADY_CLOSED：该单已终态，status 不能从 ${patch.status} 回退；报告正文等其它字段照常写入。确要重开走运维入口 upsertIssue(dir, patch, { reopen: true })）`;
  }
  let progressNote = '';
  if (args.progress !== undefined) {
    const pg = await appendProgress(dir, id, args.progress);
    progressNote = String(args.progress).trim()
      ? `，progress 已追加（共 ${pg?.progress?.length ?? 0} 条）`
      : '，progress 为空，未追加';
  }
  // #132：写 write_scope/folders 这类字段若牵动了 status（或台账原本没这行、set 静默新建了
  // status=READY 的行），回执必须点名 —— 不然调用方拿 REVIEW 单补写域，回单时才发现状态没了。
  const statusNote = statusReceiptNote({ prev, saved, argsHadStatus: args.status !== undefined });
  // 结单时机：主管复盘里的 `- [经验]` 行也进知识库（计划 §6.1 三时机之三）。
  // 主管就靠 set report= 落复盘，所以这是主管那条的唯一入口；失败只吞不挡写盘。
  if (typeof patch.report === 'string' && patch.report.trim()) {
    try {
      // #34：repo 身份按 issue 所属仓库目录算（与 dispatchIssue 同源的 resolveIssueDir），
      // 不用 cwd —— 子会话 cwd 是 .coordinate/worktrees/issue-N，算成它会永远注入不上。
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
  let childNote = '';
  // 绑定已在落盘前完成（见上），这里只记账与回报。
  if (childIdArg && childGit) {
    trackStudioChild(childIdArg, dir, id, sessionIdOf(exec?.agent));
    const rebindNote = !rebind ? ''
      : rebind.forced
        ? `；已强制换绑（原会话 ${rebind.from} 死活未知，已撤销其登记，台账记 rebind.forced${unmarkNote.startsWith('老会话') ? '，' + unmarkNote : ''}）`
        : `；换绑自 ${rebind.from}（已判死，已撤销其登记，台账记 rebind${unmarkNote.startsWith('老会话') ? '，' + unmarkNote : ''}）`;
    childNote = `，子会话 ${childIdArg} 已登记（role=worker，副本 ${bound.worktree}${bound.reused ? '（复用）' : ''}，结算报告会回写台账）${rebindNote}`;
  } else if (childIdArg) {
    // 非 git 台账：没有副本可建，照旧只写 childId + 会话标记。
    const prev = markOf(childIdArg) ?? {};
    try {
      markChild(childIdArg, {
        ...prev,
        role: regRole,
        parentId: prev.parentId || sessionIdOf(exec?.agent),
        label: prev.label || `issue:${id}`,
        issue: String(prev.issue ?? '') || String(id),
        repo: repoHome,
      });
    } catch (error) {
      if (error?.code === 'MARK_NAME_TAKEN') return { ok: false, code: error.code, report: `issue #${id} 的 childId 没登记（${error.code}）：${error.message}` };
      throw error;
    }
    trackStudioChild(childIdArg, dir, id, sessionIdOf(exec?.agent));
    childNote = `，子会话 ${childIdArg} 已登记（role=${regRole}，结算报告会回写台账）`;
  }
  return { report: `已更新 issue #${id}：status=${saved.status ?? 'READY'}${statusNote}${reviewNote}${auditNote}${childNote}${progressNote}${statusRefused}。` };
}
