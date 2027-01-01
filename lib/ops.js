/**
 * concerto 操作契约（规格化接口）
 *
 * 问题：派单/合并/中止/台账这批操作原本散在三处各写一遍 ——
 *   DSH 工具（concerto / code_merge 各自的 parameters）、
 *   网页右栏的 HTTP op 分支、以及 tools 数组里的独立工具。
 * 三处参数名与返回形状不一致，外部 Agent 没法按同一契约调用。
 *
 * 这里把它们收成**一张表**：op → { summary, params, required }。
 *   - 工具层：code_op 直接用 genericSchema() 生成参数；concerto / code_merge 用 opSchema() 取同一份字段。
 *   - HTTP 层：右栏 `op: 'run'` 传 { name, args } 走同一个 runOp()。
 *   - 外部 Agent（CLI / 别的 harness）：同样按 genericSchema() 组装参数，走 HTTP。
 *
 * 本模块**不 import 任何 op 实现**：只放契约 + 注册表。实现由 lib/index.js 在 apply() 里 register()。
 * （能力闸只借用 capabilities.js 的纯函数与 capability-probe.js 的取码表。）
 * 这样它保持纯函数、可单测、不碰宿主（与 concerto-dispatch.js 同一条纪律）。
 *
 * 硬约束：不要加 `export default`（cordis 的 unwrapExports 取 exports.default，会让插件静默失效）。
 */

import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { NEEDS, capabilitiesOf, resolveCapabilities, capabilityReasonText, routeOf } from './capabilities.js';
import { pickCapabilityCode } from './capability-probe.js';
import { withLedgerTxn, withLedgerAgent } from './concerto-store.js';
import { SEAT_RE, deriveLedgerTxnKey, listSeats } from './concerto-seats.js';

/** 共用字段（多处复用的参数只定义一次，避免三处写法漂移）。 */
const P = {
  work: { type: 'string', description: '仓库名或目录；省略时用会话工作区' },
  key: { type: 'string', description: 'openItem：待办条目 key（open.json 里的 key）' },
  panelToken: { type: 'string', description: '面板令牌：只有Concerto 面板页面从 bootstrap 里拿得到（openItemVerify / openItemClear 必需）。Agent 与 MCP 没有它，传不上就被拒（USER_ONLY）' },
  id: { type: 'string', description: 'issue 编号，如 "12" 或 "#12"' },
  issueId: { type: 'string', description: 'jobs：只列这张单的派发记录（不给 = 最近的全列，按 limit 截）' },
  limit: { type: 'number', description: 'jobs：最多返回几条，默认 20' },
  dir: { type: 'string', description: 'authorize/unauthorize：工作区绝对路径' },
  title: { type: 'string', description: 'issue 标题' },
  body: { type: 'string', description: 'issue 原文' },
  repo: { type: 'string', description: '来源仓库，如 o/n' },
  folders: { type: 'array', items: { type: 'string' }, description: 'issue 触碰的文件夹（写域只认它；正文路径不抽）' },
  write_scope: { type: 'array', items: { type: 'string' }, description: 'issue 允许改的路径（glob）；省略时由 folders 派生 `<folder>/**`，folders 含 lib 时并入根级同步文件（README.md/ARCHITECTURE.md/skills/**）；显式 `[]` 就是空写域、不回落 folders。set 改它（或 folders）只认主 Agent（根会话），子会话被拒 WRITE_SCOPE_IDENTITY_UNKNOWN；每次改动追加 issue.writeScopeAudit {by,role,at,from,to,reason?}，from/to 记的就是合并闸判越界读的那份值' },
  writeScopeReason: { type: 'string', description: 'set write_scope/folders 时说明为什么扩/收写域；写进 issue.writeScopeAudit 那一条的 reason。只补记（不改值）同样只认主 Agent —— 留痕也是审计摘要在读的判据输入' },
  declaredDeletes: { type: 'array', items: { type: 'string' }, description: '本次故意删除的文件路径（合并判据据此放行；否则写域外的未声明删除判 FAIL）' },
  openRef: {
    type: 'object',
    description: '这单属于哪条待办：{seq: 待办序号, key: 待办主键（open.json 的 key）, part: 这单负责待办里的哪一部分（一句话）}',
    properties: {
      seq: { type: 'integer', description: '待办序号（open.json 里的 seq）' },
      key: { type: 'string', description: '待办主键（必填）' },
      part: { type: 'string', description: '这单负责待办里的哪一部分' },
    },
  },
  triage: { type: 'string', enum: ['branch', 'split', 'blocked'], description: '分流档位：branch=走副本（默认）；split/blocked=明确不许直改，拦派单直到改回 branch。不填则写域照常占着' },
  // #326：审校 FAIL 的分诊决定（主管用 set 落账）。triageAction 与上面的分流档位 triage 是两回事。
  triageAction: { type: 'string', enum: ['continue', 'split', 'scope', 'park'], description: '审校 FAIL 分诊决定：continue=原范围重做（回 READY 轮次清零）；scope=调整范围后重做；split=拆成 1–3 个子单（落 PARKED）；park=搁置（落 PARKED，需 note+resumeWhen）' },
  triageNote: { type: 'string', description: '分诊决定的说明（park 必填）' },
  triageResumeWhen: { type: 'string', description: 'park 的恢复条件（park 必填）' },
  triageChildren: { type: 'array', items: { type: 'string' }, description: 'split 的子单号（已存在的 issue 编号，1–3 条；写入 reviewTriage.children 作为父单的挂起链接）' },
  caps: { type: 'array', items: { type: 'string' }, description: '这单要求的执行器能力（如 tools/sandbox/skills/memory）；派单前缺项即 CAPS_MISSING、不建副本。只读角色（reviewer/auditor）强制 sandbox，不用写' },
  dependsOn: { type: 'array', items: { type: 'string' }, description: '前置单号（去 # 去重后存）：每个前置都 DONE、且 mergeCommit 已是目标分支的祖先时，本单才会从 PARKED 自动唤醒成 READY（每 tick 最多 2 单；判不了祖先就不唤醒）。唤醒那一笔把 dependsOn 清成 []（凭哪批提交唤醒留在 wokeAt/wokeFor），所以唤醒后 dispatch 能直接起会话。前置 FAILED / 中止 / 不存在 / 没有 mergeCommit → 不唤醒，把原因写进 waitingOn.why。成环（含自依赖）当场拒 DEPENDS_CYCLE。prMode 下按 origin/<默认分支> 判祖先，不看落后的本地 HEAD' },
  // 三个角色，**没有 main**：主 Agent 是「没有父会话的根会话」这件事由插件自己认，
  // 不是调用方填的一个值 —— 以前这里是自由字符串，于是 `set childId=w1 role=main` 就能
  // 把自己的会话抬成审校者，自审自过。
  // reviewer/auditor 在这里只是**派单许可**（dispatch 用），schema 放开不等于谁都能写结论：
  //   - set 只接受 worker（tools 里显式拒），
  //   - 这两个角色的子会话是否成立由插件自己判（必须主 Agent 派），
  //   - 结论的写入方身份由 reviewIdentityOf / auditIdentityOf 从会话标记与会话头判。
  role: {
    type: 'string',
    enum: ['worker', 'reviewer', 'auditor'],
    description: '子会话用途标签（规则过滤/记忆分层用），默认 worker。reviewer/auditor 只能由 dispatch 指定（只读沙箱、任务书由插件铸）；set 只接受 worker。',
  },
  // #490：rotate 换代的 role 是角色锚点目录名（director/worker 等），不是 dispatch 的 worker/reviewer/auditor
  // 枚举。单独一份自由字符串定义，不放开 P.role 的枚举（set/dispatch 的 opSchema 仍受枚举约束）。
  roleFree: { type: 'string', description: 'rotate 等持租者 op 的角色名（角色锚点目录名，如 director）' },
  // #490 rotate（持租者换代）
  newSid: { type: 'string', description: 'rotate：新会话 id（省略则按 rotationId 生成 session-rotate-<rotationId>-1）' },
  force: { type: 'boolean', description: 'rotate：判活不是 dead 仍强行换代（必须同时给 operator）' },
  step: { type: 'string', enum: ['preflight', 'spawn', 'move', 'announce'], description: 'rotate：从该步起强制重做（补落卡住的那一步；之前的按 state 跳过）' },
  skipAudit: { type: 'boolean', description: '显式跳过判据闸（账本记 auditSkip 留痕；只认主 Agent/根会话，子会话传被拒 SKIP_APPROVAL_REQUIRED）。审计票本身可选、不必跳；但 audit.verdict=FAIL 不受它影响（AUDIT_FAILED）' },
  skipTest: { type: 'boolean', description: '显式跳过测试闸（账本记 testSkip 留痕）。默认在**合并树**上跑 npm test（#189：merge --no-commit 之后、commit 之前；副本改写 scripts.test 时由闸接管：目标三段原文 + npm 系拒）：FAIL 拒（TEST_FAILED），跑不动/超时拒（TEST_UNVERIFIED），合并目标与副本都没有 test 脚本才跳过（TEST_SKIPPED）；prMode 且主仓有 CI 工作流时本地全量自动让位给 CI（TEST_DELEGATED_TO_CI，#369：闸交给 PR 检查与分支保护，不是取消闸）' },
  prompt: { type: 'string', description: '投给子会话的任务正文（省略则按 issue 自动组）' },
  status: { type: 'string', description: 'issue 状态，如 DONE/RUNNING/READY/FAILED/REVIEW' },
  report: { type: 'string', description: '处理结果报告' },
  progress: { type: 'string', description: '进度一句话：追加到 issue.progress（保留最近 20 条），只追加这一条，不动 report/status/review 等任何其它字段' },
  lane: { type: 'string', description: '#267 计划视图：支线名（自由字符串，默认 main；trim 后非空且 ≤32 字符才认，其余一律归 main）' },
  stage: { type: 'string', description: '#267 计划视图：关联的阶段 id（`S<数字><可选小写字母>`，如 S7a）。不合法则不写该字段；为空时计划视图退化为按标题开头的 `S7a …` 匹配' },
  action: { type: 'string', enum: ['view'], description: 'plan：只读动作，目前只有 view' },
  childId: { type: 'string', description: '持久子会话 id（已知时传入）' },
  rebind: { type: 'boolean', description: 'set：强制接管/换绑到新的 childId（判不了死活时的**人工**出口，必须同时给 operator）。不给时按四态推导：LIVE 拒 CHILD_CONFLICT、RESUMABLE 拒 CHILD_RESUMABLE（会话没在跑但没结算，能续跑 —— 该 `code_op dispatch` 唤醒它，不是换人）、DEAD 放行并记 rebind、UNKNOWN 拒 CHILD_LIVENESS_UNKNOWN（理由写明缺 E1 还是 E2）' },
  adopt: { type: 'boolean', description: 'set：采纳一个**不是插件起的**外部会话（登记不存在时）。true = 按 provenance:typed 记名、台账记 childIdProvenance:typed，回执只说「已记名（未验证，非宿主会话）」；typed 不是判活证据（classify 不给 LIVE），换绑必须人工 rebind=true + operator。插件自己起的会话走 dispatch，别用 adopt 冒充。unmark：接管**登记自身判不出归属**的会话键（原 issue 字段为空）后删除 —— 有归属的键照旧按原判据拒；每笔记审计流水 runtime/adopted-*.jsonl 与台账 unmarkAdopted（#218）' },
  operator: { type: 'string', description: 'set：强制接管（rebind=true）时必填的操作者标识 —— 台账 rebind.operator 与旧会话墓碑 {forced:true} 都记它' },
  sessionId: { type: 'string', description: '会话 id：messenger 表示投给该会话（回信/点对点，不经项目绑定）；unmark 表示要抹除的会话键' },
  name: { type: 'string', description: 'unmark：会话名（与 sessionId 二选一；机器入口，别手改 marks.json）' },
  new: { type: 'boolean', description: 'messenger：即使已绑定主管会话也另起一个' },
  preset: { type: 'string', description: 'messenger：新起主管会话时用的 agent preset id' },
  allowDrift: { type: 'boolean', description: '主工作树有手改也覆盖（会先备份）' },
  rebased: { type: 'boolean', description: '合并 Agent 解完冲突后重试时置 true：声明冲突已在副本里解掉' },
  skipReview: { type: 'boolean', description: '显式跳过审校闸（账本记 reviewSkip 留痕；只认主 Agent/根会话，子会话传被拒 SKIP_APPROVAL_REQUIRED）；不给时无 review.verdict=PASS 一律拒' },
  approve: { type: 'boolean', description: '人工确认放行：issue 停在 APPROVING 时带它重试（账本记 approved:{by,at}）。只认主 Agent（根会话），实现者/子会话调用被拒（APPROVAL_IDENTITY_UNKNOWN）' },
  removeCopy: { type: 'boolean', description: 'cancel：中止后连副本（git worktree）一起拆掉，丢掉副本里未提交的改动；分支上还有未合进主干的提交（或判不出）时拒绝拆除，先 merge 或人工 git branch -D；默认 false 保留现场' },
  review: {
    type: 'object',
    description: '审校结论 {verdict:"PASS"|"FAIL", by, at, report?}。写入方身份由插件自己判（会话标记 + 宿主会话头），不认调用方传入的 by/byRole —— 实现者自评、未登记身份一律无效；by 只是账本上的显示名。report 由插件从审校会话正文写入（合并闸要从里面抽人工级高危），调用方填了也以会话产出为准',
    properties: {
      verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
      by: { type: 'string' },
      at: { type: 'string' },
      report: { type: 'string', description: '审校报告正文（插件写入，截断 8000 字）' },
    },
    required: ['verdict'],
  },
  audit: {
    type: 'object',
    description: '审计结论 {verdict:"PASS"|"FAIL", by, note, report?}。与 review 同规格：写入方身份由插件自己判（只认插件铸的 auditor 会话或根会话），实现者自评无效；report 同样由插件写入',
    properties: {
      verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
      by: { type: 'string' },
      note: { type: 'string' },
      report: { type: 'string', description: '审计报告正文（插件写入，截断 8000 字）' },
    },
    required: ['verdict'],
  },
  queue: { type: 'boolean', description: '仓库级串行开关（set 不带 id 时生效）：true = 有在飞单不接新单。默认关 = 并行分叉' },
  prMode: { type: 'boolean', description: '仓库级 PR 模式开关（set 不带 id 时生效）：true = code_merge 过闸后 push 副本分支并建 PR，不本地合进 main；默认 false = 本地合并' },
  // 注意：rule 的子操作叫 ruleOp，不叫 op —— op 已经是「操作名」字段，同名字段会被覆盖。
  ruleOp: { type: 'string', enum: ['add', 'list', 'remove'], description: 'rule：add 加规则 / list 列出 / remove 删除' },
  text: { type: 'string', description: 'rule：规则正文（≤200 字）；remove 时可指定要删的规则文本；messenger：要投给主管的话' },
  scope: { type: 'string', description: 'rule：适用对象 all（全 Agent，默认）/ 逗号分隔的角色名' },
  tags: { type: 'array', items: { type: 'string' }, description: '显式标签。issue 侧：不派生自 folders（路径碎片不是标签），上限 5；rule 侧：规则标签' },
  answers: {
    type: 'object',
    description: 'rule add：三问准入答案 {blocks,without,machine}，三项都必填；缺项拒写并返回缺失字段',
    properties: {
      blocks: { type: 'string', description: 'blocks：这条规则挡住什么坑' },
      without: { type: 'string', description: 'without：不写它会怎样' },
      machine: { type: 'string', description: 'machine：为什么今天只能提醒、还没法机器判' },
    },
    required: ['blocks', 'without', 'machine'],
  },
  owner: { type: 'string', description: 'rule add：规则负责人（默认 tech-lead）' },
  reviewAfter: { type: 'string', description: 'rule add：复核日期 ISO 时间（默认 90 天后）' },
  enabled: { type: 'boolean', description: 'watch：开/关本地收件监听' },
  autoMerge: { type: 'boolean', description: 'watch：开/关条件式 GitHub 自动合并，默认关' },
  intervalMs: { type: 'number', description: 'watch：本地轮询间隔（毫秒）' },
  scan: { type: 'boolean', description: 'watch：立即扫一遍（本地收件 + GitHub）' },
  github: { type: 'string', description: 'watch：绑 GitHub 源（owner/repo 或 URL；传 "off" 关闭）' },
  token: { type: 'string', description: 'watch：GitHub PAT（传 "off" 清除）。存 .Concerto/github-token，不进版本库' },
  base: { type: 'string', description: 'pr：目标分支，默认 main' },
  prRepo: { type: 'string', description: 'pr：PR 目标仓库（owner/repo；fork 场景填上游）' },
  prHeadOwner: { type: 'string', description: 'pr：从谁的 fork 提' },
  githubNumber: { type: 'string', description: 'GitHub issue number（仅仓库内唯一）' },
  dryRun: { type: 'boolean', description: 'bindAssignments：只列出发现的 assignment，不绑定（默认 false）' },
  from: { type: 'string', description: 'regress：老单号（`64` 或 `#64`），回归单从它继承写域/标签' },
  note: { type: 'string', description: 'regress：复现步骤（写进新单 body 的「复现：」段）' },
  knowledge: { type: 'string', description: 'promote：要升格的知识条目 id（k-xxxxxx）' },
  seatOp: { type: 'string', enum: ['register', 'list', 'reassign', 'rotate', 'vacate'], description: 'seat：register 登记 / list 列出 / reassign 换占位者 / rotate 轮换 epoch / vacate 腾空' },
  seat: { type: 'string', description: 'seat：席位名（SEAT_RE：字母数字与 _ . : -，1-64）' },
  parentSeat: { type: 'string', description: 'seat：父席位名（树边授权来源；根席位省略即 null）' },
  acceptedOps: { type: 'array', items: { type: 'string' }, description: 'seat：该席位准许接收的 op 名' },
  host: { type: 'string', description: 'seat：占位者主机名（省略＝本机 hostname）' },
};

/**
 * 操作表 —— 唯一真相源。
 * 每个 op：summary（一句话，给人和 Agent 看）、params（JSON Schema properties）、required。
 * `run` 不在这里：实现由 index.js register()，本模块只管契约。
 */
export const OPS = [
  {
    name: 'submit',
    summary: '备单：git 闸 → worktree 副本 → READY 台账，不开会话；主 Agent 自己起子会话后用 set 登记 childId。body 必须含非空 `## 怎么做` 段（施工单：改动边界/步骤/易错点/不做什么；标题可带括注，如 `## 怎么做（四小块）`），缺失即拒（BODY_NO_PLAN）；历史单不回溯。`## 怎么做` 里点名的仓库路径必须落在本单 write_scope 内，越界即拒（BODY_PLAN_OUT_OF_SCOPE）——引用/否定/通配（`不改 X`、`词表来自 X`、`lib/*.js`）不算点名，确实要碰写域外就单写一行 `不在写域：`路径`（理由）` 放行（回执记警告）。caps 声明这单要求的执行器能力（dispatch 时缺项即 CAPS_MISSING）。',
    params: ['work', 'id', 'title', 'body', 'repo', 'folders', 'write_scope', 'declaredDeletes', 'caps', 'dependsOn', 'tags', 'status'],
    required: [],
  },
  {
    name: 'dispatch',
    hostOnly: true,
    summary: '派单（watch 预授权路径）：建副本并直接起子会话。body 同样必须含非空 `## 怎么做` 段（标题可带括注；reviewer/auditor 任务书由插件铸，豁免）。`## 怎么做` 点名越界即拒（BODY_PLAN_OUT_OF_SCOPE），但返工/唤醒有历史的单只警告不拦；引用/否定/通配不算点名，`不在写域：`路径`（理由）` 放行。手动流程请用 submit + set childId。',
    params: ['work', 'id', 'title', 'body', 'repo', 'folders', 'write_scope', 'declaredDeletes', 'caps', 'dependsOn', 'tags', 'role', 'prompt', 'status'],
    required: [],
  },
  {
    name: 'pending',
    summary: '待合并区：列出已写完（REVIEW）但还没合回主干的 issue。',
    params: ['work'],
    required: [],
  },
  {
    name: 'merge',
    summary: '合并：把某条 issue 的副本合回主干。需先有 issue.review.verdict=PASS，否则拒（REVIEW_REQUIRED）；skipReview=true 可显式跳过并在账本留痕。被判 APPROVING（高危/敏感告警）时需 approve=true 人工放行。冲突不落地、副本留作现场，解完 rebased=true 重试。',
    params: ['work', 'id', 'allowDrift', 'rebased', 'skipReview', 'skipAudit', 'skipTest', 'approve'],
    required: ['id'],
  },
  {
    name: 'mergeStatus',
    summary: '合并前检查（只读）：主目录有没有漂移。',
    params: ['work', 'id'],
    required: ['id'],
  },
  {
    name: 'cancel',
    hostOnly: true,
    summary: '中止：打断该 issue 的子会话，账本落 DONE + closedReason=abandoned（人工关单，不再借 FAILED）并解除写权（清 childId、给被中止会话落结算墓碑）。DONE 是终态，直接再派会回 ISSUE_CLOSED —— 要接着派先 `code_op set id=<单号> status=READY` 重开。默认保留副本现场；removeCopy=true 连副本一起拆（先记未提交改动摘要），但分支上还有未合并提交时拒拆。',
    params: ['work', 'id', 'removeCopy'],
    required: ['id'],
  },
  {
    name: 'issues',
    summary: '列 issue 台账（status / tags / 标题）。',
    params: ['work'],
    required: [],
  },
  {
    name: 'jobs',
    // 只读：一次派发到底发生了什么（`runtime/jobs/<jobId>.json`）。执行器无关 —— 今天只有 dsh，
    // 将来 agy 只是多一个 executor 取值，字段不变。
    summary: '派发记录（只读）：一行一个 job `<jobId> <issue> <role> <executor> <status> <verdict> <耗时> <artifacts 数>`，按开始时间倒序；没有记录返回「无」。这里的 status 是**执行事实**（running/done/failed/unknown），不是 issue 状态；verdict 是审校结论（PASS/FAIL/null），两者不是一回事。',
    params: ['issueId', 'role', 'status', 'limit'],
    required: [],
  },
  {
    name: 'plan',
    summary: '计划视图（只读，action=view）：一次返回 {lanes, stages, tree} —— 支线按 issue.lane 分组、主线按 docs/implementation-plan.md 的 `## S…` 标题 + 关联单推进展、项目树原样透传台账 issues（rounds 由前端现算，后端不重算）。不写台账、不落文件、不加锁。',
    params: ['work', 'action'],
    required: [],
  },
  {
    name: 'set',
    // 不给 set 打 hostOnly：只有 set(childId) 那条分支碰宿主会话对象，整 op 打标会把台账写入也判成宿主 op（A4 逐 op needs 定表时再拆）。
    summary: '直接写一条 issue 的字段（status / report / childId / tags / title / write_scope / declaredDeletes / review / audit…）；progress 只追加一条进度、不动其它字段；role 只接受 worker（审校/审计身份只能由 dispatch 铸）；review / audit 只收 {verdict:"PASS"|"FAIL"}，写入方身份由插件自己判；不带 id 传 queue=true|false 切仓库级串行、prMode=true|false 切协作 PR 模式。同一副本只有一个写者：换绑时按四态走 —— LIVE 拒 CHILD_CONFLICT、RESUMABLE 拒 CHILD_RESUMABLE（#224：没在跑但没结算，能续跑，先 dispatch 唤醒它）、DEAD 放行并记 rebind、UNKNOWN 拒 CHILD_LIVENESS_UNKNOWN（理由写明缺 E1/E2）；判不了死活时要强换传 rebind=true + operator（台账 rebind.operator 留痕、旧会话落 {forced:true} 墓碑）。写域（write_scope / folders）只认主 Agent（根会话）改，子会话被拒 WRITE_SCOPE_IDENTITY_UNKNOWN，每次改动追加 issue.writeScopeAudit {by,role,at,from,to,reason?}。',
    params: ['work', 'id', 'title', 'repo', 'body', 'status', 'report', 'progress', 'lane', 'stage', 'childId', 'rebind', 'operator', 'role', 'folders', 'write_scope', 'writeScopeReason', 'declaredDeletes', 'dependsOn', 'openRef', 'tags', 'triage', 'triageAction', 'triageNote', 'triageResumeWhen', 'triageChildren', 'queue', 'prMode', 'review', 'audit'],
    required: [],
  },
  {
    name: 'unmark',
    summary: '抹除会话登记（机器入口，别手改 marks.json）。必须给 id（issue 号）声明归属：只抹属于该单的登记（repo 从副本路径回推），属于别的单拒（MARK_OWNERSHIP_MISMATCH）；登记自身判不出 (repo, issue) 也拒（MARK_OWNERSHIP_UNKNOWN），这种情况人工核对后传 adopt=true 接管清除（只放行判不出归属的键，回执写「已接管无主登记」、审计流水 runtime/adopted-*.jsonl + 台账 unmarkAdopted 留痕）。抹除对象 = 该单的 childId/reviewerChildId/auditorChildId + 显式 sessionId/name；多目标在同一把锁内先全量校验再删，任一不符整批不删。',
    params: ['work', 'id', 'sessionId', 'name', 'adopt'],
    required: [],
  },
  {
    name: 'regress',
    summary: '从老单一键开回归单：读老单（标题/报告/写域/标签），取它的 merge commit，落一条 READY 新单（标题前缀 `【回归】#<老单号>`，body 四段：来源 / merge commit / 原单报告 / 复现）。老单不存在 → NO_ISSUE。',
    params: ['work', 'from', 'title', 'note'],
    required: ['from'],
  },
  {
    name: 'promote',
    summary: '把复发 ≥2 且 @nongate: 的知识条目铸成 READY 升格单（人工写成机器判据，改 lib/constraint-defs.js 及其模块）。非候选 → NOT_CANDIDATE（带原因）。',
    params: ['work', 'knowledge', 'title'],
    required: ['knowledge'],
  },
  {
    name: 'repos',
    summary: '发现工作区里的 git 仓库（有 .git 的子目录才算）。',
    params: ['work'],
    required: [],
  },
  {
    name: 'messenger',
    hostOnly: true,
    summary: '信使：不带 text 时汇总各项目现场（live.json）；带 work=<项目名或路径> + text=<话> 时投给该项目的主管会话（先把正文落进收件方信箱，再经宿主 sessions.prompt 发固定唤醒文本「[Concerto] 信箱唤醒」），该项目还没绑定主管会话或传 new=true 时就地起一个；带 dir=<仓库路径> 顺便登记项目，带 childId=<会话 id> 记下它的主管会话；sessionId 也接受 issue:<id> 形态（按台账 childId 投，childId 为空或单不在飞拒 NO_CHILD）。',
    params: ['work', 'dir', 'text', 'childId', 'title', 'new', 'preset', 'sessionId'],
    required: [],
  },
  {
    name: 'pr',
    summary: '用本机 gh CLI 把这条 issue 的改动提成 PR（插件不存凭据）。',
    params: ['work', 'id', 'base', 'prRepo', 'prHeadOwner'],
    required: ['id'],
  },
  {
    name: 'autoMerge',
    summary: '显式请求条件式 PR 自动合并；仅在 GitHub 配置 autoMerge=true 且全部资格通过时排队。',
    params: ['work', 'id'],
    required: ['id'],
  },
  {
    name: 'publish',
    summary: '显式发布本地 issue 到 GitHub；pending/unknown 重试只对账，绝不重复 POST。',
    params: ['work', 'id'],
    required: ['id'],
  },
  {
    name: 'linkRemote',
    summary: '把本地 issue 绑定到指定 GitHub number；远程正文/标签权威，执行状态不动。',
    params: ['work', 'id', 'githubNumber'],
    required: ['id', 'githubNumber'],
  },
  {
    name: 'rule',
    summary: '工作区规则层：add / list / remove。',
    params: ['work', 'ruleOp', 'text', 'scope', 'tags', 'role', 'answers', 'owner', 'reviewAfter'],
    required: [],
  },
  {
    name: 'watch',
    hostOnly: true,
    summary: '本地收件监听 + GitHub 轮询：开关、改间隔、立即扫、绑仓库、存 PAT。',
    params: ['work', 'enabled', 'autoMerge', 'intervalMs', 'scan', 'github', 'token'],
    required: [],
  },
  {
    name: 'authorize',
    summary: '授权一个工作区目录（BH 面板仓库列表的来源；存 ~/.dsh/coordinate/workspaces.json）。',
    params: ['dir'],
    required: ['dir'],
  },
  {
    name: 'unauthorize',
    summary: '撤销一个工作区目录的授权。',
    params: ['dir'],
    required: ['dir'],
  },
  {
    name: 'openItems',
    summary: '工作区待办列表（open.json 人工核对项）：只读，返回各条 title/机器比对状态/关联单/是否已验证，带摘要计数。',
    params: ['work'],
    required: [],
  },
  {
    name: 'bindAssignments',
    summary:
      '发现并绑定 BotHarness assignment 到 issue（一次性扫描）：按标题开头的标记（issue #N / issue:N / [issue:N] / [#N] / #N）认单，'
      + '逐条复用 bindExisting 建/复用副本、写 childId、登记会话标记。不自动 spawn（assignment 只能由 orchestrator 的 create_assignment 创建）；'
      + '没有 botharness 服务或拿不到 botSlug 时如实返回 UNAVAILABLE / NO_BOT_SLUG；发现期服务报错 → DISCOVER_FAILED，能力探测抛错 → CAPABILITIES_FAILED，均不伪造成功。dryRun=true 只列出发现结果不绑。',
    params: ['work', 'dryRun'],
    required: [],
  },
  {
    name: 'openItemVerify',
    summary: '记「用户已验证」一条待办：只写 verifiedAt，不清条目。只许面板（需 panelToken，从面板 bootstrap 取）；Agent 与 MCP 拿不到令牌，调用被拒（USER_ONLY）—— 它们只能提醒用户去面板点。',
    params: ['work', 'key', 'panelToken'],
    required: ['key'],
  },
  {
    name: 'openItemClear',
    summary: '清一条已验证的待办：移出 open.json 并留档进 open-archive.json。没 verifiedAt 会被后端拒（NOT_VERIFIED）；只许面板（需 panelToken），Agent 与 MCP 调用被拒（USER_ONLY）—— 只有面板能销账。',
    params: ['work', 'key', 'panelToken'],
    required: ['key'],
  },
  {
    name: 'capabilities',
    summary:
      '能力实测（只读，#467）：真跑六条 probe（git / gh / ghAuth / drainer / sandbox / mcpSurface），'
      + '再按 NEEDS × probes 求交给每条 op 一个能不能跑的结论。回答「这台机器今天能不能跑 dispatch」，'
      + '不读配置、不信自述；单条 ≤2s、整轮 ≤5s，探不到一律 fail-closed。',
    params: ['work'],
    required: [],
  },
  {
    name: 'seat',
    summary: '席位管理（A3c）：register / list / reassign / rotate / vacate —— 语义复用 lib/concerto-seats.js 的席位存储层，落盘 <work>/.Concerto/hub/seats/<seat>.json；vacate 置 vacant 并 +epoch，reassign/rotate 换占位者（同一 (host,session) 只能占一席）。reassign / register / vacate 只有父席位当前 incumbent 或本地直调能做（§2.4 硬锁二），认不出调用方身份一律拒；register 的 parentSeat 必须已存在且不成环（读改写同一把锁）。',
    params: ['work', 'seatOp', 'seat', 'parentSeat', 'acceptedOps', 'sessionId', 'host'],
    required: [],
  },
  {
    name: 'rotate',
    summary: '持租者换代（#490，hostOnly）：四步固定顺序 —— preflight（判活闸 + handoff 草稿）→ spawn（ensureSession 最多一次）→ move（marks 改指 newSid + 老 sid 落 rotated 墓碑）→ announce（heartbeat 带 expectOldSid CAS → upsertSession 带 inheritFrom → promptSession 投一次手册）。目标 role=<角色名> 或 id=<issue号>；判活用 classify（alive 拒 ROTATE_LEASE_LIVE、resumable 拒 ROTATE_LEASE_RESUMABLE、unknown 拒 ROTATE_LIVENESS_UNKNOWN）；force 必须带 operator；rotationId 由 (targetType,targetKey,oldSid) 派生，重跑即续跑。',
    params: ['work', 'role', 'id', 'newSid', 'force', 'operator', 'step'],
    paramOverrides: { role: P.roleFree },
    required: [],
    hostOnly: true,
  },
];

/** 别名：status 是 mergeStatus 的短名。 */
export const OP_ALIASES = { status: 'mergeStatus' };

const BY_NAME = new Map(OPS.map((op) => [op.name, op]));
for (const alias of Object.keys(OP_ALIASES)) {
  const target = BY_NAME.get(OP_ALIASES[alias]);
  if (target) BY_NAME.set(alias, { ...target, name: alias });
}

/** 解析别名，返回规范 op 名；未知返回 null。 */
export function canonicalOp(name) {
  const key = String(name ?? '').trim();
  if (!key) return null;
  if (OP_ALIASES[key]) return OP_ALIASES[key];
  return BY_NAME.has(key) ? key : null;
}

/** 单个 op 的元数据（含别名）；未知返回 null。 */
export function getOp(name) {
  return BY_NAME.get(String(name ?? '').trim()) ?? null;
}

/** 单个 op 的参数 JSON Schema（直接给工具层当 parameters 用）。 */
export function opSchema(name) {
  const op = getOp(name);
  if (!op) return { type: 'object', additionalProperties: false, properties: {}, required: [] };
  const properties = {};
  for (const key of op.params) {
    const def = op.paramOverrides?.[key] ?? P[key];
    if (def) properties[key] = def;
  }
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    required: (op.required ?? []).filter((key) => properties[key]),
  };
}

/**
 * 通用 schema：`code_op` 工具与 HTTP 外部调用共用。
 * op 是枚举 + 所有 op 的字段并集（同名参数含义一致，合并无冲突）。
 */
export function genericSchema() {
  const properties = { op: { type: 'string', enum: OPS.map((op) => op.name), description: '要执行的操作' } };
  for (const def of Object.values(P)) {
    const key = Object.keys(P).find((k) => P[k] === def);
    if (key && key !== 'op' && key !== 'roleFree') properties[key] = def;
  }
  // 有 op 覆盖同名参数（如 rotate 的 role）时，以覆盖定义为准（并集 schema 不能带枚举）。
  for (const op of OPS) {
    for (const [key, def] of Object.entries(op.paramOverrides ?? {})) properties[key] = def;
  }
  // 不设 required：不同 op 的必填项不同，由 run() 逐条校验并给出人话提示。
  return { type: 'object', additionalProperties: false, properties, required: ['op'] };
}

/**
 * 组合 schema：给「一个工具承载多个 op」用（concerto 承载 11 个、code_merge 承载 4 个）。
 * 参数表与 opSchema 同源，工具描述里的 action 枚举也由 OPS 生成，不会三处漂移。
 * @param {string[]} names 该工具承载的 op 名（可含别名）
 * @param {{actionField?:string, required?:boolean}} [opts] 枚举字段名（默认 'action'）、该字段是否必填（默认 true）
 */
export function unionSchema(names, opts = {}) {
  const field = opts.actionField ?? 'action';
  // 枚举保留调用方给的名字（别名如 status 原样留下），只按 getOp 校验存在，避免工具里的分支判据失效。
  const list = [];
  for (const name of names) {
    const op = getOp(name);
    if (op && !list.includes(op.name)) list.push(op.name);
  }
  const properties = { [field]: { type: 'string', enum: list, description: '要执行的操作' } };
  for (const name of list) {
    for (const key of getOp(name)?.params ?? []) {
      const def = getOp(name)?.paramOverrides?.[key] ?? P[key];
      if (key !== field && def && !properties[key]) properties[key] = def;
    }
  }
  return { type: 'object', additionalProperties: false, properties, required: opts.required === false ? [] : [field] };
}

/** 给人看的操作清单（Markdown）。 */
export function describeOps() {
  const lines = ['## concerto 操作表', '', '按同一份契约调用：工具 code_op，或 HTTP POST 到动作路由（{ "op": "run", "name": "...", "args": {...} }）。', ''];
  for (const op of OPS) {
    const req = (op.required ?? []).length ? `｜必填：${op.required.join('、')}` : '';
    lines.push(`- **${op.name}** — ${op.summary}${req}`);
  }
  const aliases = Object.keys(OP_ALIASES);
  if (aliases.length) lines.push('', `别名：${aliases.map((a) => `${a} → ${OP_ALIASES[a]}`).join('、')}`);
  return lines.join('\n');
}

/**
 * 执行前能力闸（A1c，#470）：`NEEDS` 有键的 op 在执行前求交，缺席 / 判不了一律拒。
 * 返回 null 表示放行；返回对象即给调用方的拒绝回执（带 `data.source:'precheck'`）。
 */
function capabilityGate(key, ctx) {
  const canonical = canonicalOp(key) ?? key;
  const need = NEEDS[canonical] ?? [];
  if (!need.length) return null;
  const provides = capabilitiesOf(ctx);
  const gate = resolveCapabilities({ op: canonical, needs: NEEDS, provides, deadline: ctx?.deadline });
  if (gate.ok) return null;
  // 「判不了」（provides 没给该键的判定）与「知道跑不了」（给了但 ok !== true）分开：
  // unprobed 单独出 CAPS_UNPROBED（设计 §2.5），不与 missing 混着取码。
  const missing = gate.missing.filter((kind) => provides?.[kind] !== undefined);
  const unprobed = gate.missing.filter((kind) => provides?.[kind] === undefined);
  const code = gate.code ?? pickCapabilityCode(missing) ?? (unprobed.length ? 'CAPS_UNPROBED' : null);
  // A4-2（设计 §2.3）：route 是拒回执上的指路牌，不参与取码、不自动转发。
  const hostOnly = getOp(canonical)?.hostOnly === true;
  const route = routeOf(missing, { hostOnly });
  const seatHint = route === 'seat' ? activeSeatHint(ctx?.dir) : null;
  const hint = capabilityHint(route, { seatHint, unprobed, code });
  return {
    ok: false,
    text: `${key} 执行前能力检查未通过（${code ?? 'CAPS_UNPROBED'}）：${capabilityReasonText([...missing, ...unprobed], gate.reasons)}。${hint}`,
    data: { code, source: 'precheck', missing, unprobed, route, seatHint, hint },
  };
}

/** 第一个 state==='active' 且有 incumbent 的席位名；无 dir / 读不到 → null（不猜）。不判 acceptedOps。 */
function activeSeatHint(dir) {
  if (!dir) return null;
  // 席位存储根与 lib/tools-op.js seatsRootOf 同源（<dir>/.Concerto/hub）；直接传席位根的调用回落 dir。
  for (const root of [join(dir, '.Concerto', 'hub'), dir]) {
    if (!hasSeatFiles(root)) continue; // 同名 seats/ 但没有合法席位文件 → 不当席位目录
    try {
      const hit = listSeats(root).find((s) => s.state === 'active' && s.incumbent);
      if (hit) return hit.seat;
    } catch {
      // 读不到换下一处
    }
  }
  return null;
}

/** <root>/seats 里至少有一个文件名合 SEAT_RE 的 .json 才认这个候选根（#487 回落 dir 的误认守卫）。 */
function hasSeatFiles(root) {
  try {
    return readdirSync(join(root, 'seats')).some((name) => {
      if (!name.endsWith('.json')) return false;
      return SEAT_RE.test(name.slice(0, -'.json'.length).replaceAll('%3A', ':'));
    });
  } catch {
    return false;
  }
}

/** 四类路由各一句固定文案（设计 §2.3，H2 文案必须带「未实测」、H8 带 unprobed 清单）。 */
function capabilityHint(route, { seatHint, unprobed, code }) {
  if (code === 'CAPABILITIES_TIMEOUT') return '判不了：能力判定超时（CAPABILITIES_TIMEOUT），稍后重试或看 capabilities 实测';
  if (route === 'seat') {
    return seatHint
      ? `该转给席位：toSeat=${seatHint}（本机 active 候选席位，不保证受理）`
      : '该转给席位：本机暂无 active 席位（候选席位）';
  }
  if (route === 'identity') return '缺调用方会话身份：到带会话身份的宿主面（DSH GUI 会话）去调';
  if (route === 'env') return '本机运行件缺（hub 面未实测：先用 capabilities op 看实测）';
  return unprobed.length ? `判不了：unprobed=[${unprobed.join('、')}]，看 capabilities 实测` : '无缺项';
}

/**
 * 注册表：契约在本模块，实现在调用方。
 * run 签名统一为 `async (args, ctx) => ({ ok, text, data? })`，
 * ctx 由调用方决定（工具层给 {dir, exec}，HTTP 层给 {dir, agent, sid}）。
 */
export function createOpRegistry() {
  const impls = new Map();
  return {
    /** 注册一个 op 的实现；未知 op 名直接拒绝（防止拼错静默失效）。 */
    register(name, run) {
      const canonical = canonicalOp(name);
      if (!canonical) throw new Error(`未知操作：${name}`);
      if (typeof run !== 'function') throw new Error(`操作 ${canonical} 的实现必须是函数`);
      impls.set(canonical, run);
      // 别名一并指向同一实现：注册 dispatch 时 submit 也要能用（只按注册名登记会漏）。
      for (const [alias, target] of Object.entries(OP_ALIASES)) {
        if (target === canonical) impls.set(alias, run);
      }
      return this;
    },
    has(name) {
      return impls.has(String(name ?? '').trim());
    },
    /** 缺哪些实现（apply 末尾自检用）。 */
    missing() {
      const need = OPS.map((op) => op.name).filter((name) => !impls.has(name));
      return need;
    },
    async run(name, args, ctx = {}) {
      const key = String(name ?? '').trim();
      const runFn = impls.get(key);
      if (!runFn) return { ok: false, text: `未知操作：${key || '（空）'}。可用：${OPS.map((op) => op.name).join('、')}` };
      const meta = getOp(key);
      for (const need of meta?.required ?? []) {
        const value = args?.[need];
        if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) {
          return { ok: false, text: `${key} 缺少必填参数：${need}。` };
        }
      }
      // §2.5 相关号三层派生：入站带 requestId（席位转投递）就复用它，绝不 randomUUID（否则重投绕过 A2 幂等）；
      // 只有无 requestId 的本地直调才现生成。traceId 同理（缺省时自带一份，便于串日志）。
      const inboundRequestId = String(ctx?.requestId ?? '').trim();
      const requestId = inboundRequestId || randomUUID();
      const traceId = String(ctx?.traceId ?? '').trim() || randomUUID();
      const seatId = String(ctx?.seatId ?? '').trim();
      // §2.3：幂等键只在 run 进入 op 前生成一次（请求 id，不是 args 哈希）；一次请求里多次 mutateLedger
      // 由 mutateLedger 自动加 `#1`/`#2` phase 后缀。转发层重试整个请求时复用同一个 key。
      const ledgerTxn = {
        key: randomUUID(), n: 0, op: canonicalOp(key) ?? key, args: args ?? {},
        revisionBefore: null, revisionAfter: null, writer: null, idempotencyKey: null, replayed: false,
        writes: 0, revisionUnknown: false,
      };
      // §2.5：有 requestId + seatId（目标席位）时确定性派生 `${requestId}:${seatId}`（重投不换键）；
      // 没有的本地直调留上面那份随机键。
      if (inboundRequestId && seatId) ledgerTxn.key = deriveLedgerTxnKey(inboundRequestId, seatId);
      const auditOf = () => {
        if (ledgerTxn.revisionBefore == null && ledgerTxn.revisionAfter == null && !ledgerTxn.writer) return null;
        return {
          revisionBefore: ledgerTxn.revisionBefore ?? null,
          revisionAfter: ledgerTxn.revisionAfter ?? null,
          writer: ledgerTxn.writer ?? null,
          idempotencyKey: ledgerTxn.idempotencyKey ?? null,
          replayed: ledgerTxn.replayed === true,
          writes: ledgerTxn.writes ?? 0,
          revisionUnknown: ledgerTxn.revisionUnknown === true,
        };
      };
      try {
        const gate = capabilityGate(key, ctx);
        if (gate) return gate;
        const runCtx = { ...ctx, ledgerTxn, traceId, requestId };
        const out = await withLedgerTxn(ledgerTxn, () => withLedgerAgent(runCtx.agent, () => runFn(args ?? {}, runCtx)));
        const audit = out?.audit ?? auditOf();
        if (typeof out === 'string') return { ok: true, text: out, ...(audit ? { audit } : {}) };
        return {
          ok: out?.ok !== false,
          text: String(out?.text ?? ''),
          data: out?.data,
          ...(audit ? { audit } : {}),
        };
      } catch (error) {
        const audit = auditOf();
        return {
          ok: false,
          text: `${key} 失败：${error instanceof Error ? error.message : String(error)}`,
          ...(error?.code ? { data: { code: String(error.code) } } : {}),
          ...(audit ? { audit } : {}),
        };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 自检
// ---------------------------------------------------------------------------

function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

export async function demo() {
  // 契约完整性：每个 op 的 params 都必须在共用字段表里有定义，否则 schema 会静默少字段。
  for (const op of OPS) {
    for (const key of op.params) assert(P[key], `op ${op.name} 引用了未定义的参数 ${key}`);
  }
  for (const op of OPS) {
    for (const key of op.required ?? []) assert(op.params.includes(key), `op ${op.name} 的必填项 ${key} 不在 params 里`);
  }

  // 别名解析
  assert(canonicalOp('status') === 'mergeStatus', 'status 应归一到 mergeStatus');
  assert(canonicalOp('merge') === 'merge', 'merge 应解析为自身');
  assert(canonicalOp('nope') === null, '未知 op 应返回 null');

  // opSchema 只含本 op 的字段
  const mergeSchema = opSchema('merge');
  assert(mergeSchema.properties.id && mergeSchema.properties.allowDrift, 'merge schema 应有 id/allowDrift');
  assert(!mergeSchema.properties.title, 'merge schema 不该有 title');
  assert(mergeSchema.required.includes('id'), 'merge 的 id 必填');

  // caps 要能从真实入口传进去：submit/dispatch 的 schema 里得真有这个字段
  for (const name of ['submit', 'dispatch']) {
    const s = opSchema(name);
    assert(s.properties.caps?.type === 'array' && s.properties.caps.items?.type === 'string', `${name} schema 应带 caps(string[])`);
  }
  assert(!opSchema('merge').properties.caps, 'merge 不该有 caps');
  // rotate 的 role 必须是自由字符串（角色锚点名），set/dispatch 的 role 仍受枚举约束。
  assert(opSchema('rotate').properties.role && !opSchema('rotate').properties.role.enum, 'rotate.role 不该带 dispatch 枚举');
  assert(opSchema('set').properties.role.enum?.includes('worker'), 'set.role 应保留枚举');

  // 通用 schema 含全部 op 与并集字段
  const generic = genericSchema();
  assert(generic.properties.op.enum.length === OPS.length, '通用 schema 的 op 枚举应覆盖全部操作');
  assert(generic.properties.op.enum.length === new Set(generic.properties.op.enum).size, 'op 枚举不应重复');
  for (const op of OPS) assert(generic.properties.op.enum.includes(op.name), `通用 schema 缺 ${op.name}`);

  // 注册表：注册 / 别名 / 必填校验 / 未知 op / 抛错兜底
  const reg = createOpRegistry();
  const calls = [];
  for (const op of OPS) reg.register(op.name, async (args) => { calls.push([op.name, args]); return { ok: true, text: `did ${op.name}` }; });
  assert(reg.missing().length === 0, `不应有未注册的操作，缺：${reg.missing().join(',')}`);

  const ok = await reg.run('merge', { id: '12' });
  assert(ok.ok && ok.text === 'did merge', 'merge 应跑通');
  assert(calls.at(-1)[1].id === '12', 'merge 应收到 id');

  const direct = await reg.run('submit', { id: '13' });
  assert(direct.ok && direct.text === 'did submit', 'submit 应作为独立 op 跑通');

  const missingArg = await reg.run('merge', {});
  assert(!missingArg.ok && /缺少必填参数：id/.test(missingArg.text), `缺 id 应被拒，得到：${missingArg.text}`);

  const unknown = await reg.run('nope', {});
  assert(!unknown.ok && /未知操作/.test(unknown.text), '未知 op 应被拒');

  reg.register('cancel', async () => { throw new Error('boom'); });
  const thrown = await reg.run('cancel', { id: '1' });
  assert(!thrown.ok && /cancel 失败：boom/.test(thrown.text), `抛错应被兜成 ok:false，得到：${thrown.text}`);

  // 描述清单
  const text = describeOps();
  for (const op of OPS) assert(text.includes(op.name), `清单应含 ${op.name}`);

  console.log('ops: demo OK');
}

if (process.argv[1]?.endsWith('ops.js')) await demo();
