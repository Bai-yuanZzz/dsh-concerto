// lib/tools-studio.js — code_studio 工具本体：操作表文案 + 参数表 + action 路由。
// 各 action 的实现拆在同目录 tools-studio-*.js（纯搬家，不改逻辑与文案）。
import { unionSchema } from './ops.js';
import { reportOutput, textResult } from './toolkit.js';
import { setAction } from './tools-studio-set.js';
import { regressAction, promoteAction } from './tools-studio-regress.js';
import { prAction, watchAction } from './tools-studio-pr.js';
import { dispatchSubmitAction } from './tools-studio-dispatch.js';
import { messengerAction } from './tools-studio-messenger.js';
import { bindAssignmentsAction, openItemsAction, openItemVerifyClearAction, issuesAction } from './tools-studio-bind.js';
import { getIssue } from './studio-store.js';
import { addRule, removeRule, listRules, ruleScopeLabel, SECTION_MAX_CHARS } from './studio-rules.js';
import { fetchPrByNumber } from './studio-github.js';
import { requestAutoMerge } from './auto-merge.js';
import { publishIssue } from './remote-outbox.js';
import { linkRemote } from './remote-store.js';
import { authorizeWorkspace, unauthorizeWorkspace } from './studio-workspaces.js';

export function buildStudioTool(deps) {
  return {
    name: 'code_studio',
    description:
      '工作室的规格化操作入口（唯一契约）。派单 / 合并 / 中止 / 台账这批操作在这里用同一份参数表调用，与网页右栏、外部 Agent 走 HTTP 时完全一致 —— 换执行器（DSH 子 Agent 或本机 CLI）也不改契约。缺必填参数会被逐条点出来；op 不认识时列出全部可用操作。\n\n## code-studio 操作表\n\n'
      + '- **dispatch** — 派单：归一化 issue、建 worktree 副本、起（或追回）子会话（watch 预授权路径）。submit 是它的别名。body 同样必须含非空 `## 怎么做` 段（reviewer/auditor 豁免）。\n'
      + '- **submit** — 备单：git 闸 → 副本 → READY 台账，不开会话；主 Agent 自己起子会话后用 set 登记 childId。body 必须含非空 `## 怎么做` 段，缺失即拒（BODY_NO_PLAN）。\n'
      + '- **pending** — 待合并区：列出已写完（REVIEW）但还没合回主干的 issue。\n'
      + '- **merge** — 合并：把某条 issue 的副本合回主干。冲突不落地、副本留作现场，派人解完 rebased=true 重试。｜必填：id\n'
      + '- **mergeStatus** — 合并前检查（只读）：主目录有没有漂移。｜必填：id\n'
      + '- **cancel** — 中止：打断该 issue 的子会话，账本落 FAILED（人工中止）。默认保留副本现场并给手动拆除命令；removeCopy=true 连副本一起拆（先记改动摘要再 force remove）。｜必填：id\n'
      + '- **issues** — 列 issue 台账（status / tags / 标题）。\n'
      + '- **set** — 直接写一条 issue 的字段（status / report / childId / title…）；progress 只追加一条进度（保留最近 20 条），不动别的字段；不带 id 传 queue=true|false 切仓库级串行。git 仓里登记 childId 会建/复用副本并登记会话标记；同一副本只有一个写者：换绑时老会话活着拒 `CHILD_CONFLICT`、死了放行并记 `rebind`、判不出死活拒 `CHILD_LIVENESS_UNKNOWN`，真要强换传 rebind=true（台账记 `rebind.forced`）。｜必填：id（queue 除外）\n'
      + '- **repos** — 发现工作区里的 git 仓库（有 .git 的子目录才算）。\n'
      + '- **messenger** — 信使：不带 text 汇总各项目现场；带 work=<项目名或路径> + text=<话> 投给该项目主管会话（没绑会话或 new=true 时就地起一个，标题「主管 · <项目>」）；带 sessionId=<会话 id> 直接投给该会话（回信用，不经项目绑定），sessionId 也可写 issue:<id>（按台账 childId 投，childId 为空或单不在飞拒 NO_CHILD）。每条投递自动附回信指令。\n'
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
      + '- **bindAssignments** — 发现并绑定 BotHarness assignment 到 issue（一次性扫描）。**标题约定**（orchestrator 侧 `create_assignment` 的标题必须以标记开头）：`issue #N` / `issue:N` / `[issue:N]` / `[#N]` / `#N`；正文里提到 #N 不算。绑定即复用 bindExisting（建/复用副本、写 childId、登记会话标记），不自动 spawn —— assignment 只能由 orchestrator 的 create_assignment 创建。没有 botharness 服务 → UNAVAILABLE；拿不到 botSlug → NO_BOT_SLUG；均如实返回不伪造成功。dryRun=true 只列出不绑。｜可选：work、dryRun\n\n'
      + '别名：status → mergeStatus',
    parameters: (() => {
      // 参数表从操作表（lib/ops.js）生成，不再手抄字段：加 op 只改一处。
      const schema = unionSchema(['submit', 'dispatch', 'issues', 'repos', 'messenger', 'set', 'regress', 'promote', 'watch', 'pr', 'autoMerge', 'publish', 'linkRemote', 'rule', 'authorize', 'unauthorize', 'openItems', 'openItemVerify', 'openItemClear', 'bindAssignments']);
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
          : { ok: false, reason: result.reason };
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
      // rule：工作区规则层（.coordinate/memory/rules.json）
      if (action === 'rule') {
        // 走 code_op 时字段叫 ruleOp（op 已被操作名占用）；直接调 code_studio 时老写法 args.op 仍认。
        const op = String(args.ruleOp ?? args.op ?? 'list').trim();
        // 回执必须能核对落点（#181）：root/file 证明写到哪，total 是文件里实际几条，
        // injectedChars 是注入块的实时字符数 —— 报不出这三个数，两个会话就会对「规则层现状」各说各话。
        const receipt = (res, scopeNote = '') =>
          `（root=${res.root}，现共 ${res.total} 条，注入 ${res.injectedChars}/${SECTION_MAX_CHARS}${scopeNote ? `，${scopeNote}` : ''}）`;
        if (op === 'add') {
          await deps.ensureStudio(dir, exec?.agent);
          const res = addRule(dir, {
            text: args.text,
            scope: args.scope,
            tags: args.tags,
            createdBy: 'tech-lead',
            source: 'chat',
          });
          if (!res.ok) return { report: `规则未写入：${res.error}（目标文件 ${res.file}，root=${res.root}）` };
          const scopeNote = ruleScopeLabel(res.rule);
          if (res.kept === 'manual') {
            // 自动采集撞上人工规则时 addRule 不动它（#78）；这里如实回报，别谎称已更新。
            return { report: `规则已存在（人工规则，范围未被改动）：${res.file}${receipt(res, scopeNote)}：${res.rule.text}` };
          }
          return { report: `${res.duplicate ? '规则已存在，已更新其范围' : '规则已写入'}：${res.file}${receipt(res, scopeNote)}：${res.rule.text}` };
        }
        if (op === 'remove') {
          const res = removeRule(dir, args.text ?? args.id);
          return { report: res.ok ? `已删 ${res.removed} 条规则：${res.file}${receipt(res)}` : `未删：${res.error}（目标文件 ${res.file}，root=${res.root}）` };
        }
        const role = String(args.role ?? '').trim();
        const listed = listRules(dir, { role });
        // 本会话看到的（按 role 过滤后的 rules.length）与文件里实际的（total）分开说：
        // 角色过滤是对的，错的是不说 —— 这正是 #181 那次误判的直接原因。
        // 给 role 时注入字符同样是该角色视角的那块（与 rulesSectionText 同源），不是文件全量块。
        const header = `root=${listed.root}（${listed.file}，现共 ${listed.total} 条，注入 ${listed.injectedChars}/${SECTION_MAX_CHARS}${role ? `（role=${role} 视角）` : ''}）`;
        const filterNote = role && listed.rules.length !== listed.total
          ? `按角色过滤后 ${listed.rules.length} 条 / 文件共 ${listed.total} 条（role=${role}）`
          : '';
        if (!listed.rules.length) {
          // 文件里明明有、只是这个角色看不到时不能再补一句「尚无工作区规则」——两句并列就是自相矛盾。
          const empty = listed.total ? '' : '尚无工作区规则。';
          return { report: [header, filterNote, empty].filter(Boolean).join('\n') };
        }
        const lines = [header];
        if (filterNote) lines.push(filterNote);
        lines.push('', '## 工作区规则', '');
        for (const r of listed.rules) {
          lines.push(`- [${r.id}] ${r.text}（${ruleScopeLabel(r)}）`);
        }
        return { report: lines.join('\n') };
      }
      if (action === 'issues') return issuesAction(ctxArgs);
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
          ? authorizeWorkspace(args.dir)
          : unauthorizeWorkspace(args.dir);
        if (!r.ok) return { report: `未${action === 'authorize' ? '授权' : '移除'}：${r.error ?? '需要目录路径'}` };
        return { report: `${action === 'authorize' ? '已授权工作区' : '已移除工作区'} ${r.dir}` };
      }
      if (action === 'dispatch' || action === 'submit') return dispatchSubmitAction({ ...ctxArgs, action });
      return { report: `未知操作：${action}。` };
    })(),
  };
}
