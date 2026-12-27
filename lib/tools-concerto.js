// lib/tools-concerto.js — concerto 工具本体：操作表文案 + 参数表 + action 路由。
// 各 action 的实现拆在同目录 tools-concerto-*.js（纯搬家，不改逻辑与文案）。
import { unionSchema } from './ops.js';
import { reportOutput, textResult } from './toolkit.js';
import { setAction } from './tools-concerto-set.js';
import { regressAction, promoteAction } from './tools-concerto-regress.js';
import { prAction, watchAction } from './tools-concerto-pr.js';
import { dispatchSubmitAction } from './tools-concerto-dispatch.js';
import { messengerAction } from './tools-concerto-messenger.js';
import { bindAssignmentsAction, openItemsAction, openItemVerifyClearAction, issuesAction } from './tools-concerto-bind.js';
import { planOp } from './tools-op.js';
import { getIssue } from './concerto-store.js';
import { addRule, removeRule, listRules, rulesAudit, ruleScopeLabel, SECTION_MAX_CHARS } from './concerto-rules.js';
import { fetchPrByNumber } from './concerto-github.js';
import { requestAutoMerge } from './auto-merge.js';
import { publishIssue } from './remote-outbox.js';
import { linkRemote } from './remote-store.js';
import { authorizeWorkspace, unauthorizeWorkspace } from './concerto-workspaces.js';
import { rethrowUnlessLedgerRoot } from './concerto-ledger-root.js';

export function buildConcertoTool(deps) {
  return {
    name: 'concerto',
    description:
      'Concerto的规格化操作入口（唯一契约）。派单 / 合并 / 中止 / 台账这批操作在这里用同一份参数表调用，与网页右栏、外部 Agent 走 HTTP 时完全一致 —— 换执行器（DSH 子 Agent 或本机 CLI）也不改契约。缺必填参数会被逐条点出来；op 不认识时列出全部可用操作。\n\n## concerto 操作表\n\n'
      + '- **dispatch** — 派单：归一化 issue、建 worktree 副本、起（或复用）子会话（watch 预授权路径）。submit 是它的别名。body 同样必须含非空 `## 怎么做` 段（标题可带括注；reviewer/auditor 豁免）。施工单点名越界即拒（BODY_PLAN_OUT_OF_SCOPE）；返工/唤醒有历史的单只警告不拦，引用/否定/通配（`不改 X`、`词表来自 X`、`lib/*.js`）不算点名，`不在写域：`路径`（理由）` 可放行。\n'
      + '- **submit** — 备单：git 闸 → 副本 → READY 台账，不开会话；主 Agent 自己起子会话后用 set 登记 childId。body 必须含非空 `## 怎么做` 段（标题可带括注，如 `## 怎么做（四小块）`），缺失即拒（BODY_NO_PLAN）。施工单点名的仓库路径必须落在 write_scope 内，越界即拒（BODY_PLAN_OUT_OF_SCOPE，口径同 dispatch）。\n'
      + '- **pending** — 待合并区：列出已写完（REVIEW）但还没合回主干的 issue。\n'
      + '- **merge** — 合并：把某条 issue 的副本合回主干。冲突不落地、副本留作现场，派人解完 rebased=true 重试。｜必填：id\n'
      + '- **mergeStatus** — 合并前检查（只读）：主目录有没有漂移。｜必填：id\n'
      + '- **cancel** — 中止：打断该 issue 的子会话，账本落 DONE + closedReason=abandoned（人工关单，不再借 FAILED）并解除写权（清 childId、给被中止会话落墓碑）。DONE 是终态，直接再派会回 ISSUE_CLOSED —— 要接着派先 `code_op set id=<单号> status=READY` 重开。默认保留副本现场并给手动拆除命令；removeCopy=true 连副本一起拆（先记未提交改动摘要），但分支上还有未合并提交时拒拆。｜必填：id\n'
      + '- **issues** — 列 issue 台账（status / tags / 标题）。\n'
      + '- **plan** — 计划视图（只读，action=view）：一次返回 {lanes, stages, tree}；与 `code_op plan` 走同一份实现，不写台账、不落文件。\n'
      + '- **set** — 直接写一条 issue 的字段（status / report / childId / title…）；progress 只追加一条进度（保留最近 20 条），不动别的字段；不带 id 传 queue=true|false 切仓库级串行、prMode=true|false 切协作 PR 模式（code_merge 过闸后 push 并建 PR，不本地合进 main）。git 仓里登记 childId 会建/复用副本并登记会话标记；同一副本只有一个写者：换绑时老会话活着拒 `CHILD_CONFLICT`、没在跑但没结算拒 `CHILD_RESUMABLE`（#224：能续跑，先 dispatch 唤醒它）、死了放行并记 `rebind`、判不出死活拒 `CHILD_LIVENESS_UNKNOWN`，真要强换传 rebind=true **并同时给 operator**（缺 operator 拒 `REBIND_OPERATOR_REQUIRED`；台账记 `rebind.forced`）。｜必填：id（queue/prMode 除外）\n'
      + '- **repos** — 发现工作区里的 git 仓库（有 .git 的子目录才算）。\n'
      + '- **messenger** — 信使：不带 text 汇总各项目现场；带 work=<项目名或路径> + text=<话> 投给该项目主管会话（没绑会话或 new=true 时就地起一个，标题「主管 · <项目>」）；带 sessionId=<会话 id> 直接投给该会话（不经项目绑定），sessionId 也可写 issue:<id>（按台账 childId 投，childId 为空或单不在飞拒 NO_CHILD）。每次投递先把正文落进收件方的信箱（`.Concerto/letters/inbox`），再给该会话发固定唤醒文本（「[Concerto] 你有来信。」），收件方用 `code_letter action=inbox` 读信。子 Agent 不能调 messenger / code_letter send|reply（SUBAGENT_CROSS_SESSION_DENIED），只走宿主结算回执。\n'
      + '- **pr** — 用本机 gh CLI 把这条 issue 的改动提成 PR（插件不存凭据）。｜必填：id\n'
      + '- **autoMerge** — 按当前配置显式请求 PR 条件式自动合并；未满足时返回结构化原因。｜必填：id\n'
      + '- **publish** — 显式发布本地 issue；超时/异常进入 unknown，重试只对账不重复 POST。｜必填：id\n'
      + '- **linkRemote** — 绑定指定 GitHub issue number，远程正文/标签权威。｜必填：id、githubNumber\n'
      + '- **rule** — 工作区规则层：add / list / remove。\n'
      + '- **watch** — 本地收件监听 + GitHub 轮询：开关、改间隔、立即扫、绑仓库、存 PAT。\n'
      + '- **authorize** — 授权一个工作区目录（BH 面板仓库列表的来源）。｜必填：dir\n'
      + '- **unauthorize** — 撤销一个工作区目录的授权。｜必填：dir\n'
      + '- **openItems** — 工作区待办列表（open.json 人工核对项）：只读，title / 机器比对状态 / 关联单 / 是否已验证 + 摘要计数。\n'
      + '- **openItemVerify** — 记「用户已验证」一条待办（只写 verifiedAt，不清）。只许面板（需 panelToken）；Agent / MCP 调用被拒（USER_ONLY）。｜必填：key\n'
      + '- **openItemClear** — 清一条已验证的待办（移出 open.json、留档 open-archive.json）；没验证过会被拒（NOT_VERIFIED）。只许面板（需 panelToken）；Agent / MCP 调用被拒（USER_ONLY）。｜必填：key\n'
      + '- **regress** — 从老单开回归单：读老单标题/报告/写域/标签，取它的 merge commit，落一条 READY 新单（标题 `【回归】#<老单号> <老标题>`）。｜必填：from（另可 title/note）\n'
      + '- **promote** — 升格：把复发 ≥2 且 @nongate: 的知识条目铸成 READY 升格单（要求写成机器判据）。非候选 → NOT_CANDIDATE。｜必填：knowledge（另可 title）\n'
      + '- **bindAssignments** — 发现并绑定 BotHarness assignment 到 issue（一次性扫描）。**标题约定**（orchestrator 侧 `create_assignment` 的标题必须以标记开头）：`issue #N` / `issue:N` / `[issue:N]` / `[#N]` / `#N`；正文里提到 #N 不算。绑定即复用 bindExisting（建/复用副本、写 childId、登记会话标记），不自动 spawn —— assignment 只能由 orchestrator 的 create_assignment 创建。没有 botharness 服务 → UNAVAILABLE；拿不到 botSlug → NO_BOT_SLUG；发现期服务报错 → DISCOVER_FAILED（不是「发现 0 条」）；均如实返回不伪造成功。dryRun=true 只列出不绑。｜可选：work、dryRun\n\n'
      + '别名：status → mergeStatus',
    parameters: (() => {
      // 参数表从操作表（lib/ops.js）生成，不再手抄字段：加 op 只改一处。
      const schema = unionSchema(['submit', 'dispatch', 'issues', 'plan', 'repos', 'messenger', 'set', 'regress', 'promote', 'watch', 'pr', 'autoMerge', 'publish', 'linkRemote', 'rule', 'authorize', 'unauthorize', 'openItems', 'openItemVerify', 'openItemClear', 'bindAssignments']);
      schema.properties.action.description = '要执行的操作（rule=工作区规则；repos=发现工作区里的 git 仓库）';
      // 老写法把 rule 的子操作写在 op 上（现在规范名是 ruleOp）；留成弃用别名，别让既有调用撞 additionalProperties。
      schema.properties.op = { type: 'string', enum: ['add', 'list', 'remove'], description: '（弃用，改用 ruleOp）rule：add / list / remove' };
      return schema;
    })(),
    output: reportOutput((_args, value) => textResult(value.report)),
    execute: (args, exec) => (async () => {
      const dir = deps.workDir(args.work, exec);
      const action = String(args.action ?? 'issues');
      const ctxArgs = { deps, args, exec, dir };
      if (action === 'autoMerge') {
        const gh = await deps.loadSessionGithub(dir, exec?.agent);
        if (gh?.autoMerge !== true) return { ok: false, report: JSON.stringify({ ok: false, reason: 'disabled' }) };
        const issue = await getIssue(dir, String(args.id ?? '').replace(/^#/, ''));
        if (!issue) return { ok: false, report: JSON.stringify({ ok: false, reason: 'issue-not-found' }) };
        const fetched = await fetchPrByNumber(gh.repo, issue.prNumber, deps.runCommand, { cwd: dir });
        if (!fetched.ok) return { ok: false, report: JSON.stringify({ ok: false, reason: fetched.code, detail: fetched.reason }) };
        const result = await requestAutoMerge(dir, issue, fetched.pr, { enabled: gh.autoMerge, repo: gh.repo, runCommand: deps.runCommand });
        const report = result.ok
          ? { ok: true, queued: true, alreadyQueued: result.alreadyQueued, autoMergeStatus: result.issue.autoMergeStatus, autoMergeHeadSha: result.issue.autoMergeHeadSha }
          // 把 gh 的 stderr 尾巴带到工具边界，否则「附 stderr」只在库函数返回值里成立，人和面板都看不到。
          : { ok: false, reason: result.reason, ...(result.stderrTail ? { stderrTail: String(result.stderrTail).slice(0, 500) } : {}) };
        return { ok: result.ok, report: JSON.stringify(report) };
      }
      if (action === 'publish' || action === 'linkRemote') {
        const issue = await getIssue(dir, String(args.id ?? '').replace(/^#/, ''));
        if (!issue) return { ok: false, code: 'NO_ISSUE', report: `找不到 issue #${args.id ?? ''}。` };
        const gh = await deps.loadSessionGithub(dir, exec?.agent);
        const repo = issue.repo || gh?.repo;
        const token = await deps.loadSessionToken(dir, exec?.agent);
        const res = action === 'publish'
          ? await publishIssue(dir, args.id, { repo, token, runCommand: deps.runCommand })
          : await linkRemote(dir, args.id, args.githubNumber, { repo, token });
        const report = res.ok
          ? `issue #${issue.id} 已绑定 ${repo}#${res.githubNumber ?? res.issue?.githubNumber}\nremoteIssueId: ${res.remoteIssueId ?? res.issue?.remoteIssueId}`
          : `${action} 未完成（${res.code ?? 'UNKNOWN'}）：${res.reason ?? ''}`;
        return { ok: res.ok, report };
      }
      // rule：工作区规则层（.Concerto/memory/rules.json）
      if (action === 'rule') {
        // 走 code_op 时字段叫 ruleOp（op 已被操作名占用）；直接调 concerto 时老写法 args.op 仍认。
        const op = String(args.ruleOp ?? args.op ?? 'list').trim();
        // #181：三条命令的回执都要报落点（root / 文件 / 条数 / 注入量）。
        // 没有落点，同一棵树在两个工作区里各说各话时只能靠人复算；角色视角也要写明，别让
        // 「按 reviewer 过滤 0 条」读成「规则没了」。注入量与该视角的注入块同源。
        const loc = (res) => `root=${res.root ?? dir}（${res.file ?? '?'}）`;
        const stats = (res, opts = {}) => {
          const role = String(opts.role ?? '').trim();
          // #284：「共 N 条」只数可注入规则，gate 那部分单独报，免得人按 44 条去精简 16 条。
          const gateNote = res.gate ? `，另有 ${res.gate} 条已落判据（不进注入）` : '';
          // gate: safe ${role} 只是本地 trim 过的查询视角标注，不是跨会话投递的自报身份字段。
          return `现共 ${res.injectable ?? res.total ?? 0} 条${gateNote}，注入 ${res.injectedChars ?? 0}/${SECTION_MAX_CHARS}${role ? `（role=${role} 视角）` : ''}`;
        };
        if (op === 'add') {
          await deps.ensureConcerto(dir, exec?.agent);
          const res = (await addRule(dir, {
            text: args.text,
            scope: args.scope,
            tags: args.tags,
            answers: args.answers,
            owner: args.owner,
            reviewAfter: args.reviewAfter,
            createdBy: 'tech-lead',
            source: 'chat',
          }));
          // RULES_BUDGET_EXCEEDED（#180）带 message：现有自动规则 / 上限 / 建议删哪条，别只回个错误码。
          if (!res.ok) return { report: `规则未写入：${res.message ?? res.error}（${loc(res)}，${stats(res)}）` };
          const scopeNote = ruleScopeLabel(res.rule);
          if (res.kept === 'manual') {
            // 自动采集撞上人工规则时 addRule 不动它（#78）；这里如实回报，别谎称已更新。
            return { report: `规则已存在（人工规则，范围未被改动）（${scopeNote}，${loc(res)}，${stats(res)}）：${res.rule.text}` };
          }
          return { report: `${res.duplicate ? '规则已存在，已更新其范围' : '规则已写入'}（${scopeNote}，${loc(res)}，${stats(res)}）：${res.rule.text}` };
        }
        if (op === 'remove') {
          const res = (await removeRule(dir, args.text ?? args.id));
          return { report: res.ok ? `已删 ${res.removed} 条规则（${loc(res)}，${stats(res)}）。` : `未删：${res.error}（${loc(res)}，${stats(res)}）` };
        }
        const listOpts = { role: args.role };
        const listed = listRules(dir, listOpts);
        // #182：回执里带上戳记审计 —— 有旁路（手改 rules.json）当场显形，而不是等丢更新那天才查。
        const audit = rulesAudit(dir);
        const bypassNote = audit.ok ? [] : ['', `⚠️ ${audit.reason}`];
        const role = String(args.role ?? '').trim();
        // 文件里有、只是不太对这个角色生效时，别再说「尚无工作区规则」（那会让人以为整个工作区空了）。
        const filterNote = role ? `按角色过滤后 ${listed.rules.length} 条 / 文件共 ${listed.total} 条（role=${role}）` : '';
        if (!listed.rules.length) {
          if (!listed.total) return { report: ['尚无工作区规则。', ...bypassNote].join('\n') };
          return { report: [loc(listed), stats(listed, listOpts), filterNote, ...bypassNote].join('\n') };
        }
        const lines = [loc(listed), stats(listed, listOpts)];
        if (filterNote) lines.push(filterNote);
        lines.push('', '## 工作区规则', '');
        for (const r of listed.rules) {
          lines.push(`- [${r.id}] ${r.text}（${ruleScopeLabel(r)}）`);
        }
        return { report: [...lines, ...bypassNote].join('\n') };
      }
      if (action === 'issues') return issuesAction(ctxArgs);
      // plan：与 code_op plan 同一份实现（planOp）。这里 action 已被操作名占用，子动作固定 view；
      // 返回折成工具的 {report,data}。
      if (action === 'plan') {
        const out = await planOp({ ...args, action: 'view' }, { dir });
        return { ok: out.ok, report: out.text, ...(out.data !== undefined ? { data: out.data } : {}) };
      }
      if (action === 'bindAssignments') return bindAssignmentsAction(ctxArgs);
      if (action === 'openItems') return openItemsAction(ctxArgs);
      if (action === 'openItemVerify' || action === 'openItemClear') return openItemVerifyClearAction({ ...ctxArgs, action });
      if (action === 'repos') {
        const repos = deps.listRepos(dir);
        if (!repos.length) return { report: `工作区「${dir}」里没发现 git 仓库（有 .git 的子目录才算）。单仓库工作区或非 git 目录直接用工作区根即可。` };
        const lines = ['## 工作区里的 git 仓库', '', `工作区根：${dir}`, ''];
        for (const r of repos) {
          const rem = r.remotes?.all?.length ? `remote: ${r.remotes.all.join(' / ')}` : 'remote: （无）';
          lines.push(`- **${r.name}** — ${r.dir}（${rem}）`);
        }
        return { report: lines.join('\n') };
      }
      // messenger：项目清单 + 投递。注意 `work` 在这里是「项目查询」而不是仓库目录，
      // 顶部那次 workDir(args.work) 算出的 dir 本分支不用。
      if (action === 'messenger') return messengerAction({ deps, args, exec });
      if (action === 'set') return setAction(ctxArgs);
      if (action === 'regress') return regressAction(ctxArgs);
      if (action === 'promote') return promoteAction({ deps, args, dir });
      if (action === 'pr') return prAction(ctxArgs);
      if (action === 'watch') return watchAction(ctxArgs);
      // authorize/unauthorize：全局工作区授权清单（BH 面板仓库列表的来源）
      if (action === 'authorize' || action === 'unauthorize') {
        const r = action === 'authorize'
          ? await authorizeWorkspace(args.dir)
          : await unauthorizeWorkspace(args.dir);
        if (!r.ok) return { report: `未${action === 'authorize' ? '授权' : '移除'}：${r.error ?? '需要目录路径'}` };
        return { report: `${action === 'authorize' ? '已授权工作区' : '已移除工作区'} ${r.dir}` };
      }
      if (action === 'dispatch' || action === 'submit') return dispatchSubmitAction({ ...ctxArgs, action });
      return { report: `未知操作：${action}。` };
    })().catch(rethrowUnlessLedgerRoot), // #166：副本里写台账 → 结构化拒绝，不是工具异常
  };
}
