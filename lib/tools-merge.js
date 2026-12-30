// lib/tools-merge.js — code_merge 工具的构建（自 tools.js 纯搬家拆出）。
import { basename } from 'node:path';
import { reportOutput, textResult, notManagedLine } from './toolkit.js';
import { unionSchema } from './ops.js';
import { getIssue, loadPrMode } from './concerto-store.js';
import { pendingMerges } from './concerto-dispatch.js';
import { mergeWorkspace, landMerge, settleAlreadyMerged, describeLedgerFailure } from './concerto-dispatch.js';
import { submitPrForIssue, restampIfHeadMoved, prGateReceipt, GATE_STATUS_CONTEXT } from './concerto-pr-create.js';
import { withMergeLock } from './concerto-merge-lock.js';
import { forceHeartbeat } from './concerto-heartbeat.js';
import { rethrowUnlessLedgerRoot } from './concerto-ledger-root.js';
import { sessionIdOf } from './concerto-workspace.js';
import { raiseAttention } from './concerto-attention.js';
import { touchesWarning } from './trace-touches.js';

export function buildMergeTool({ workDir, runCommand }) {
  return {
    name: 'code_merge',
    description:
      '待合并区的操作入口。子会话写完只把 issue 落成 REVIEW（改动还在副本里），真合并回主干才转 DONE。'
      + '副本是 git worktree（`git merge --no-ff issue-<id>`），非 git 目录派单时会被硬闸拒掉。'
      + '审校闸：账本没有 issue.review.verdict==="PASS" 就拒合并（REVIEW_REQUIRED）——用 `code_op dispatch id=N role=reviewer` 让插件代起审校会话，'
      + '报告**最后一行**写 `VERDICT: PASS|FAIL` 结算时自动回写；确实要跳过传 skipReview=true（账本记 reviewSkip 留痕）。'
      + 'review 的写入方身份由插件自己判（会话标记 + 宿主会话头），`set` 只接受 role=worker，自评过不了闸。'
      + 'reviewer 子会话被钉成只读沙箱，写盘操作由内核拦掉（钉不住时派单回执会说明）。'
      + '审计票（可选）：`code_op dispatch id=N role=auditor` 让插件代起审计会话（只读、任务书由插件铸），报告最后一行写 `VERDICT: PASS|FAIL` 结算时回写 issue.audit。'
      + '没有审计票不影响合并；但审计结论是 FAIL 就拒（AUDIT_FAILED）——那是人的否决权。'
      + '判据闸（硬闸，不看 report 只看现场）：合并时对副本自己跑一次 checkDiff——verdict=FAIL 拒并返回 CONSTRAINT_FAILED + 全文报告；'
      + 'verdict=UNKNOWN（git 跑不动，判不了）拒并返回 CONSTRAINT_UNVERIFIED，不静默放行；WARN 放行但把报告附在合并回执里。'
      + '真要跳过判据闸传 skipAudit=true（账本记 auditSkip 留痕）——报告可以是编的，diff 不是，所以这是唯一出口。'
      + '放行判定走纯函数（lib/concerto-gate-policy.js）：审校/审计报告里出现高危级别（高/严重/high）的表格行，或判据 Stripe 式敏感性条目（data-migration/secret-in-code/auth-weakened）出 WARN 时，'
      + 'issue 转 APPROVING 并拒合并（APPROVAL_REQUIRED），需主 Agent 确认后传 approve=true 重试（账本记 approved:{by,role,at}；放行身份由插件判，实现者/子会话调用被拒 APPROVAL_IDENTITY_UNKNOWN）。'
      + 'skipReview/skipAudit/skipTest 与 approve 同纪律：只认主 Agent（根会话），实现者/子会话/未知身份传 skip* 被拒 SKIP_APPROVAL_REQUIRED。'
      + '合并前先查漂移：主工作树有未提交改动就拒（除非 allowDrift）。副本工作区有未提交改动也直接拒（DIRTY_COPY）——合并只取副本里已提交的 commit，不替副本所有者提交快照。'
      + '冲突一律不落地、派回副本拥有者去解，副本留作现场。'
      + 'action：pending 看待合并区（不给 id 时的默认）/ status 只看能不能合（不写文件）/ merge 真合。',
    parameters: (() => {
      // 与 code_op 同一张操作表：action 枚举与字段都从 lib/ops.js 生成。
      const schema = unionSchema(['pending', 'status', 'merge'], { required: false });
      schema.properties.action.description = '默认：有 id 时 merge，无 id 时 pending';
      return schema;
    })(),
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const dir = workDir(args.work, exec);
      const id = String(args?.id ?? '').trim();
      const action = args?.action ?? (id ? 'merge' : 'pending');

      // 待合并区（GitHub 的 open PR 列表）：写完没合的都在这，按单号升序给出合并建议。
      if (action === 'pending' || !id) {
        const pending = await pendingMerges(dir);
        if (!pending.length) return { report: `待合并区是空的（${dir}）：没有已写完但还没合回主干的 issue。` };
        // #436：待合并区积着这件事本身要被喊一声 —— 拿到清单的人不一定动手，没人开口就永远搁着。
        // 同一批（同样的单号与状态）在静默窗口内只喊一次；清单变了才算新事实。
        raiseAttention({
          kind: 'merge-queue-nonempty',
          subject: 'merge-queue',
          reason: `待合并区 ${pending.length} 单：${pending.map((item) => `#${String(item.id).replace(/^#/, '')}`).sort().join(' ')}`,
        }, dir);
        const sorted = [...pending].sort((a, b) => (parseInt(String(a.id).replace(/^#/, ''), 10) || 0) - (parseInt(String(b.id).replace(/^#/, ''), 10) || 0));
        const lines = ['## 待合并区', ''];
        for (const item of sorted) {
          const files = Array.isArray(item.changedFiles) && item.changedFiles.length
            ? `，改动 ${item.changedFiles.length} 个文件` : '';
          const tag = String(item.status ?? '').toUpperCase() === 'APPROVING' ? 'APPROVING（待人工放行）' : '';
          // #174 问责要素之三：这个副本换过人，审校得看得见（不然「谁写的这堆改动」无从追）。
          const rebound = item.rebind ? `已换绑（原会话 ${item.rebind.from}${item.rebind.operator ? `，${item.rebind.operator}` : ''}）` : '';
          const marks = [tag, rebound].filter(Boolean);
          lines.push(`- #${String(item.id).replace(/^#/, '')} ${item.title ?? ''}${files}${marks.length ? ` — ${marks.join('；')}` : ''}`);
        }
        lines.push('', '建议按单号升序合并（先合小号，后面的单以最新 base 分叉）；多单改了同一批文件时后合的可能撞车。用 code_merge id=<编号> 逐条合。');
        return { report: lines.join('\n') };
      }

      // #137：手动 code_merge 与自动合并（index.js autoMergeAfterPass）共用同一把进程内锁。
      // 以前只有自动路径拿锁，手动合并会和自动合并在同一副本上并行 —— 一条在拆副本/删目录，
      // 一条还在跑 npm test，闸读到的现场整个是错的。锁内再读台账（getIssue 搬进来了），
      // 拿到的是排队之后的最新快照，而不是进门前那次读的结果。
      return withMergeLock(dir, async () => {
        const issue = await getIssue(dir, id);
        if (!issue) return { ok: false, code: 'NO_ISSUE', report: `找不到 issue ${id}（${dir}）。` };
        const label = `issue ${id}`;
        const prMode = await loadPrMode(dir);

        if (action === 'status') {
          // #457：缺留痕要能读到，但**只 WARN 不拒** —— #456 之前 160+ 条已合单全都没有 touches，
          // 判它违规等于把历史判成违规。这里只多一句话，判定与 ok/code 一个都不动。
          const warnCode = touchesWarning(issue);
          const warnings = warnCode
            ? [{
              code: warnCode,
              id: String(issue.id ?? id),
              hint: '已合但没留 touches（碰了哪些模块 / 谁被牵连）：历史无法重建也不回填，只提示、不阻任何动作。',
            }]
            : [];
          const warnLine = warnings.length ? [`- ⚠ ${warnCode}：${warnings[0].hint}`] : [];
          // #129：已合并的单说「可以合并」等于骗人去合。第一行就给结论，后面不再提示 action=merge。
          const merged = String(issue.mergeCommit ?? '').trim();
          if (merged && String(issue.status ?? '').toUpperCase() === 'DONE') {
            const at = String(issue.mergedAt ?? '').trim();
            return {
              ...(warnings.length ? { warnings } : {}),
              report: [
                `## ${label} 合并前检查`,
                '',
                `- 已合并（主干 \`${merged.slice(0, 8)}\`${at ? `，${at}` : ''}），无需再合。`,
                ...warnLine,
                `再跑 code_merge id=${id} 只会回 ALREADY_MERGED；要接着改请开回归单：code_op regress from=${id}。`,
              ].join('\n'),
            };
          }
          const dirty = await runCommand('git status --porcelain', { cwd: dir, timeoutMs: 30000 });
          const dirtyLines = String(dirty?.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean).filter(notManagedLine);
          const driftLines = dirtyLines;
          const lines = [`## ${label} 合并前检查`, ''];
          lines.push(`- 副本：${issue.worktree ?? '（无）'}`);
          // #194：审校结论要能看出「审的是哪棵树」—— headSha 前 7 位 + 干净/脏。
          // #201：三态。只有 dirty===false 才是「证过干净」；老台账（#194 之前）压根没有这个字段，
          // 一律不许显示成「干净」—— 没证过的事不能当证过报。
          // #200：没结论（gap）与「判负」分开说 —— 前者重派审校即可，后者是审过了没过。
          const gaps = Array.isArray(issue.reviewGaps) ? issue.reviewGaps.filter((g) => g && typeof g === 'object') : [];
          const gap = gaps.at(-1);
          const rv = issue.review ?? {};
          const rvSha = String(rv.headSha ?? rv.sha ?? '').trim().slice(0, 7);
          const rvTree = rv.dirty === false ? '干净'
            : rv.dirty === true ? '脏树 → 合并会被拒（REVIEW_STALE）'
              : '干净未证（台账没记 dirty）';
          lines.push(`- 审校：${rv.verdict === 'PASS'
            ? `PASS（${rv.by || 'reviewer'}）${rvSha ? `@${rvSha} ${rvTree}` : ''}`
            : rv.verdict === 'FAIL' ? `FAIL（${rv.by || 'reviewer'}）→ 合并会被拒`
              : gap ? `未完成（${gap.reason ?? 'unknown'}${gap.sessionId ? `，会话 ${gap.sessionId}` : ''}）→ 合并会被拒（REVIEW_REQUIRED）；这不是 FAIL，重派审校即可`
                : '无 → 合并会被拒（REVIEW_REQUIRED）'}`);
          lines.push(`- 审计：${issue.audit?.verdict === 'PASS'
            ? `PASS（${issue.audit.by || 'auditor'}）`
            : issue.audit?.verdict === 'FAIL' ? `FAIL（${issue.audit.by || 'auditor'}）→ 合并会被拒（AUDIT_FAILED）`
              : '无 → 不阻合并（审计票是可选的）'}`);
          lines.push(`- 判据：${Array.isArray(issue.write_scope) && issue.write_scope.length
            ? `合并时会按 write_scope 现场跑（${issue.write_scope.join('、')}）；FAIL→CONSTRAINT_FAILED，跑不动→CONSTRAINT_UNVERIFIED`
            : '无 write_scope → outside-write-scope 判不了，合并时只跑其余判据'}`);
          lines.push(driftLines.length
            ? `- 漂移：主目录有 ${driftLines.length} 处改动（${driftLines.slice(0, 5).join('、')}）→ 合并会被拒`
            : '- 漂移：无，可以合并');
          lines.push('');
          lines.push(driftLines.length ? '确认这些改动可以覆盖后，用 allowDrift=true 再合。' : '直接 action=merge 即可。');
          if (issue.review?.verdict !== 'PASS') {
            lines.push(gap && issue.review?.verdict !== 'FAIL'
              ? '审校没跑完（不是 FAIL）：用 code_op dispatch id=<编号> role=reviewer 重派审校会话（报告最后一行 `VERDICT: PASS|FAIL`）；真不审就传 skipReview=true 留痕。'
              : '审校还没过：用 code_op dispatch id=<编号> role=reviewer 让插件代起审校会话（报告最后一行 `VERDICT: PASS|FAIL`）；真不审就传 skipReview=true 留痕。');
          }
          if (issue.audit?.verdict === 'FAIL') lines.push('审计结论是 FAIL：这是人工否决，先按审计意见改（或让 auditor 重审），不能靠 skipAudit 绕——那只是判据闸的出口。');
          return { report: lines.join('\n') };
        }

        // #375：补盖放到闸判定**之后**（见下面 res.ok && res.pr 分支）—— 闸没过就不许对外背书。
        let gateNote = '';
        // 盖章描述要说实话：过了闸但用了 skip 的，GitHub 上那条状态不能写成「全都过了」。
        const skippedGates = ['skipReview', 'skipAudit', 'skipTest'].filter((key) => args?.[key] === true);
        const gateDescription = skippedGates.length ? `passed with skips: ${skippedGates.join(', ')}` : undefined;
        const res = await mergeWorkspace({
          issue, dir, runCommand,
          prMode,
          allowDrift: args?.allowDrift === true,
          rebased: args?.rebased === true,
          skipReview: args?.skipReview === true,
          skipAudit: args?.skipAudit === true,
          skipTest: args?.skipTest === true,
          approve: args?.approve === true,
          // by 不从入参取：放行身份由插件判（会话标记 + 宿主会话头），实现者自称无效。
          agent: exec?.agent,
        });
        // 合并成功/失败都是事件强制心跳的触发点（APPROVING 也在这条路上写入）；心跳失败不影响合并。
        if (res.ok && res.pr) {
          // #375（二审 HIGH）：补盖挪到闸判定之后 —— 闸没过就不许对外背书。head 没变时一次 gh 写都不发（幂等）；
          // head 被追加了没审过的提交时，postGateStatus 内部的 gateContentBinding 判 REVIEW_STALE 且一个字的状态都不发。
          if (issue.prNumber) {
            try {
              const restamp = await restampIfHeadMoved({ dir, issue, runCommand });
              if (restamp?.restamped) gateNote = `\n已给 PR 新头提交 ${String(restamp.sha).slice(0, 12)} 补盖 ${GATE_STATUS_CONTEXT}。`;
              else if (restamp && !restamp.ok) gateNote = `\n补盖 ${GATE_STATUS_CONTEXT} 失败（${restamp.code ?? 'UNKNOWN'}）：${restamp.reason ?? ''}`;
            } catch (error) {
              gateNote = `\n补盖 ${GATE_STATUS_CONTEXT} 抛错：${String(error?.message ?? error)}`;
            }
          }
          const opened = await submitPrForIssue({ dir, issue, runCommand, description: gateDescription });
          void forceHeartbeat(dir);
          if (!opened?.ok) {
            return {
              ok: false, code: opened?.code ?? 'PR_FAILED',
              report: `${label}：PR 模式已过闸，但提交 PR 失败（${opened?.code ?? 'UNKNOWN'}）：${opened?.reason ?? '未知错误'}\n状态保持 REVIEW，副本保留；修复后重试 code_merge id=${id}。${gateNote}`,
            };
          }
          return {
            ok: true, code: 'PR_OPENED', prUrl: opened.url, prBranch: opened.branch,
            report: `${label}：PR 模式已过闸，分支已推送，未本地合进 main；状态保持 REVIEW。PR：${opened.url ?? '（未返回 URL）'}（分支 ${opened.branch ?? ''}）。PR 合并后 watcher 会把台账转 DONE 并清副本。${prGateReceipt(opened.prGate)}${gateNote}${opened.prGateWarning ? `\n${opened.prGateWarning}` : ''}${opened.prReviewWarning ? `\n${opened.prReviewWarning}` : ''}${res.note ? `\n${res.note}` : ''}`,
          };
        }
        if (res.ok) {
          // 落地序列只有一份（concerto-dispatch.landMerge）：转 DONE → 拆副本 → 清草稿 → 主干构建 → 心跳。
          const landed = await landMerge({ dir, issue, id, runCommand, mergeCommit: res.mergeCommit, mergedTree: res.mergedTree, branch: res.branch, sessionId: sessionIdOf(exec?.agent) });
          // #135：mergedTree 现在真有值了。两个 sha 一起给 —— tree 是「这次合并落地了什么」的指纹，
          // 主干提交才是长期引用（分支会拆、对象会被 gc），别让 tree 把可追溯的合并提交挤掉。
          const tail = res.mergedTree
            ? `（tree ${res.mergedTree.slice(0, 8)}${res.mergeCommit ? `，主干提交 ${res.mergeCommit.slice(0, 8)}——长期引用引它` : `，备份引用 ${res.backup ?? '无'}`}）`
            : (res.mergeCommit ? `（主干提交 ${res.mergeCommit.slice(0, 8)}，长期引用引它——副本分支已拆、对象会被 gc）` : `（分支 ${res.branch ?? ''}）`);
          // #164：强制换绑过的副本被合了，要提醒老会话的改动可能丢在原处 —— 这是留痕不是后置闸。
          const rebindNote = issue.rebind?.forced === true
            ? `\n注意：这单强制换绑过（原会话 ${issue.rebind.from}），它的改动可能丢在原处（合并只取副本里已提交的 commit）。`
            : '';
          // #396：写域在提交前被改过就在回执里点名 —— 这次合并的越界判据是**改后**那份写域判的，
          // 事后看 diff 的人必须知道「闸的判据范围被人挪过」这件事存在（改动明细在台账 writeScopeAudit）。
          // `kind:'initial'` 的痕是「首次把判据输入写上」，不是「改过」—— 它不动刚合进去的那份判据，
          // 念成「被改过 N 次」是假警报（见 `writeScopeGate`）。
          const scopeTrail = (Array.isArray(issue.writeScopeAudit) ? issue.writeScopeAudit : [])
            .filter((item) => item?.kind !== 'initial');
          const lastScope = scopeTrail.at(-1);
          const scopeNote = lastScope
            ? `\n注意：这单判据输入（write_scope / folders / declaredDeletes —— 合并闸判越界与「删了没声明」读的就是它们）在合并前被改过 ${scopeTrail.length} 次，最近一次 ${lastScope.at ?? '时间未记'}`
              + ` 由 ${lastScope.by ?? '未知'}（${lastScope.role ?? '未知'}）改了 ${(Array.isArray(lastScope.fields) && lastScope.fields.length ? lastScope.fields : ['write_scope']).join('、')}：`
              + `write_scope ${(lastScope.from ?? []).join('、') || '(空)'} → ${(lastScope.to ?? []).join('、') || '(空)'}`
              + `${lastScope.declaredDeletes ? `，declaredDeletes ${(lastScope.declaredDeletes.from ?? []).join('、') || '(空)'} → ${(lastScope.declaredDeletes.to ?? []).join('、') || '(空)'}` : ''}`
              + `${lastScope.reason ? `（${lastScope.reason}）` : ''}`
              + '。判据按改后那份值判的，改动明细见台账 writeScopeAudit。'
            : '';
          // #149：台账没落地就别说「转 DONE」—— git 侧已合、台账停在 REVIEW 的分叉只能靠
          // recovery 文件 + 这句回执被发现（#143 就是这里撒谎，事后没人知道）。
          if (landed.ledgerFailed) {
            // #352 审校②：按 code 分流 —— WRITE_BUSY 没有 recovery 文件，让人去「并回」就是错指令。
            const fail = describeLedgerFailure(landed);
            return {
              ok: false,
              code: fail.code,
              ...(fail.retryable ? { retryable: true } : { recoveryPath: fail.recoveryPath }),
              report: `${label}：git 已在主干合并${tail}，但**台账未落地**——${fail.text}\n${landed.note}`,
            };
          }
          return {
            ok: landed.ok,
            report: `${label}：已合并回主目录，转 DONE，副本已拆${tail}${res.tableSource ? `；判据表源 ${res.tableSource}` : ''}。${landed.note ? `\n${landed.note}` : ''}${res.note ? `\n${res.note}` : ''}${rebindNote}${scopeNote}`,
          };
        }
        if (res.code === 'ALREADY_MERGED') {
          // #129：已经合过了不是「合并未完成」。如实回 ALREADY_MERGED，并明确告诉调用方别再重试。
          // #210：只回 ok:true 不够 —— 内容已在主干里 = 合并事实上已经完成，台账必须跟着收尾
          // （以前这里什么都不写，回来还是 REVIEW：pending 一直列、重试仍 ALREADY_MERGED、DONE 永远
          // 补不上；#143/#174 都是手工 code_op set status=DONE 收的尾）。
          // 但「ALREADY_MERGED」不等于「有合并证据」：空壳副本那条生产者拿不到 sha，把它结案成 DONE
          // 就是把没合过的单标成已合并、人再也看不见（审校发现）。判定 + 善后收敛到 settleAlreadyMerged
          // 一份，自动合并路径（lib/index.js）走同一个函数。
          const settled = await settleAlreadyMerged({ dir, issue, id, runCommand, res, sessionId: sessionIdOf(exec?.agent) });
          void forceHeartbeat(dir);
          if (settled.noEvidence) {
            return {
              ok: false,
              // #210 审校⑤：终态码独立 —— 按 code 重试的后来者不该把「永久无证据」当「能再试一次」。
              code: 'ALREADY_MERGED_NO_EVIDENCE',
              report: [
                `${label}：${res.reason}`,
                settled.note,
                `先确认这单到底合过没有：git -C "${dir}" log --oneline --grep "merge issue-${id}"；`
                  + `没合过就别在空壳上重试 —— 重建副本后再合，或 code_op regress from=${id} 开回归单；确认要放弃用 code_op cancel id=${id}。`,
              ].filter(Boolean).join('\n'),
            };
          }
          // #212：台账读不出来 ≠ 「没 DONE」。收尾判定已经拒走落地序列，回执也不许说「已收尾」。
          if (settled.unreadable) {
            return {
              ok: false,
              code: 'LEDGER_UNREADABLE',
              report: [`${label}：${res.reason}`, String(settled.note ?? '')].filter(Boolean).join('\n'),
            };
          }
          if (settled.settled) {
            return {
              ok: true,
              report: `${label}：${res.reason}\n台账早已是 DONE${settled.sha ? `（${settled.sha.slice(0, 8)}）` : ''}，本次没有落地任何新提交，也没有改动台账。`,
            };
          }
          // 台账没写进去就别说「已收尾」：git 侧本来就已合过（没丢东西），手工收尾的出口必须点名。
          if (settled.ledgerFailed) {
            const fail = describeLedgerFailure(settled);
            return {
              ok: false,
              code: fail.code,
              ...(fail.retryable ? { retryable: true } : { recoveryPath: fail.recoveryPath }),
              report: [
                `${label}：${res.reason}`,
                `但**台账未收尾**——${fail.text}`,
                String(settled.note ?? ''),
                fail.retryable
                  ? `稍后重跑 code_merge id=${id} 即可；或直接 code_op set id=${id} status=DONE 手工收尾（改动没丢：git 侧本来就已合过，没有新提交）。`
                  : `把 recovery 内容并回台账后重试；或直接 code_op set id=${id} status=DONE 手工收尾（改动没丢：git 侧本来就已合过，没有新提交）。`,
              ].filter(Boolean).join('\n'),
            };
          }
          return {
            // 主干构建失败不许被硬编码的 true 盖掉（审校⑦）：台账已收尾，但构建结果是这条路径的真结论。
            ok: settled.ok,
            report: `${label}：${res.reason}\n台账已按此收尾为 DONE（没有落地任何新提交）。${settled.note ? `\n${settled.note}` : ''}`,
          };
        }
        const extra = Array.isArray(res.conflicts) && res.conflicts.length
          ? `\n冲突文件：${res.conflicts.slice(0, 10).join('、')}`
          : '';
        // 冲突不替你解（GitHub 的做法）：把冲突文件列出来，主 Agent 派人（任何来源的子会话）
        // 去副本里解掉，再用 rebased=true 重试合并。这里不动主目录、不删副本。
        if (res.code === 'APPROVAL_REQUIRED') {
          void forceHeartbeat(dir);
          const risks = Array.isArray(res.risks) ? res.risks : [];
          return {
            ok: false,
            report: [
              `${label}：改动静止在 APPROVING，未合并回主干（issue 已落 APPROVING）。`,
              ...(risks.length ? ['需要人工确认的风险：', ...risks.map((r) => `- ${[r.id, r.level, r.path, r.evidence].filter(Boolean).join(' ')}`)] : []),
              res.reason ?? '',
              `确认这些没问题后：code_merge id=${id} approve=true 重试。`,
            ].filter(Boolean).join('\n'),
          };
        }
        if (res.code === 'APPROVAL_IDENTITY_UNKNOWN') {
          void forceHeartbeat(dir);
          return {
            ok: false,
            report: [
              `${label}：approve=true 被拒，未合并（issue 仍在 APPROVING）。`,
              res.reason ?? '',
              '放行只能由主 Agent（根会话）发起：子会话/实现者自己调 code_merge approve=true 无效。',
            ].filter(Boolean).join('\n'),
          };
        }
        if (res.code === 'SKIP_APPROVAL_REQUIRED') {
          void forceHeartbeat(dir);
          return {
            ok: false,
            code: res.code,
            report: [
              `${label}：skipReview/skipAudit/skipTest 被拒，未合并。`,
              res.reason ?? '',
              'skip* 只能由主 Agent（根会话）传给 code_merge；实现者/子会话/未知身份传了无效。',
            ].filter(Boolean).join('\n'),
          };
        }
        if (res.code === 'MERGE_CONFLICT') {
          void forceHeartbeat(dir);
          const files = (Array.isArray(res.conflicts) ? res.conflicts : []).filter((l) => /^(CONFLICT|Auto-merging)/.test(l));
          return {
            ok: false,
            report: [
              `${label}：合并冲突，未落地。副本留作现场：${issue.worktree}`,
              files.length ? `冲突文件：\n${files.map((f) => `- ${f}`).join('\n')}` : '',
              `派一个子会话（来源不限）到副本里解完冲突后，用 code_merge id=${id} rebased=true 重试。`,
            ].filter(Boolean).join('\n'),
          };
        }
        void forceHeartbeat(dir);
        return { ok: false, code: res.code ?? 'UNKNOWN', report: `${label}：合并未完成（${res.code ?? 'UNKNOWN'}）——${res.reason ?? ''}${extra}` };
      });
    })().catch(rethrowUnlessLedgerRoot), // #166：work=副本 → 结构化拒绝（台账只在主工作树）
  };
}
