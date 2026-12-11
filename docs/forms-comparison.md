# 三种形态：单 Bot / DSH Agent Teams / BotHarness Team mode

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。

写这份文档的原因：我们要决定「什么任务给一个主管单干，什么任务升级成 Team」。三个东西常被混着叫「Team」，但它们的边界完全不同——判据也就完全不同。

- **A 单 Bot**：一条控制面会话（主管）+ N 条子任务会话（worker）。BotHarness 的 Orchestrator/Assignment 就是它最成熟的实现；我们的 issue 台账 + worktree 副本 + worker/reviewer 是同一形态的另一种切法。
- **B DSH Agent Teams**：一条 Team Lead 会话 + 每个子任务一个 teammate 会话，共用一块 `team_task` 板（revision CAS、`blocked_by`、`write_scopes`），共享同一工作目录。
- **C BotHarness Team mode**（M1–M12）：让**人类团队成员**在别的机器上登录同一个 Host，看到自己的 Tob、自己的私有 Bot、按角色受限的权限与审批。它解决的是「多人共用一个 Host」，不是「多 Agent 协作」。

先把 C 摘出去：它不是任务形态，是**部署形态**。所以「按任务特征选 A 还是 B」的问题里，C 只提供能力参照（下表第三列）。

---

## 1. 一张表

| 维度 | A 单 Bot（主管+子会话） | B DSH Agent Teams | C BotHarness Team mode |
|---|---|---|---|
| 谁派活 | 主管（人或 Agent）逐单派 | Team Lead 按 subtask 建 teammate | 成员（人）各自对自己的 Bot 提需求 |
| 会话数 | 1 + 每单 1 条 | 1 + 每 subtask 1 条 | 每成员 × 每 Bot 各 1 条控制面 |
| 共享状态在哪 | 台账文件（`.coordinate/issues/`，一实体一文件）/ Orchestrator 的 Assignment 表 | `team_task` 板（服务端，带 revision） | 各 Bot 的记忆仓 + Channel |
| 隔离靠什么 | git worktree 副本（一人一目录） | 同一工作目录 + `write_scopes` **只是建议，不是锁** | 成员身份/密码/角色 + runnerCommand 包装（M12 起隔离网络与 `/home`） |
| 并发控制 | 我们的在飞闸（同 issue 不并派） | CAS + `blocked_by` + 「ready 不自动开工，要 `send_message`」 | Bot 内 turn 按 `botSlug` 串行；Assignment 并发上限默认 8，超限**立即失败不排队** |
| 权限模型 | 派单时 caps + 只读沙箱钉 reviewer | 继承卡片 pin 的 permission，子任务默认继承父 | Access Preset（workspace-write+ask 默认）、工具审批规则表、审批 Reviewer 会话 |
| 冲突处理 | `merge --no-ff`，冲突回副本、`rebased=true` 重试 | 同目录同时写同一文件——**没有机制**，靠 `write_scopes` 自律 | 人之间的动作冲突，与 Agent 无关 |
| 失败恢复 | 单条 issue 落 FAILED，不拖累别人 | 一个 subtask 失败不影响其他，父卡在任一成员失败时失败 | 恢复带 `--recovery continue\|compact\|new-session` |
| 交付语义 | 写文件 + 结算报告 | 完成任务卡（`complete`），结果靠 board | Assignment 必须 `report_to_orchestrator`，纯文本 final 不算交付 |
| 记忆归属 | 每仓 `.coordinate/memory/` | 无（板是临时的，跑完即散） | 每 Bot 一个 git 记忆仓（`SOUL.md`/`MEMORY.md` 冻结注入、5000/3000 字上限） |
| 可观测 | 台账 + 面板 + 心跳 | 任务板 + 各会话 | Channel + 审计链（hash-chained SQLite） |
| 成本 | 1× 会话历史 | ≈N× 会话历史 + 板同步开销 | 与 Agent 无关；模型成本随成员数线性增 |
| 主要瓶颈 | 主管本人（它要先读、再派、再收） | 写域冲突与「你以为的并行其实是同目录乱写」 | 权限/审批摩擦 |

## 2. 能力差异（谁有谁没有）

**A 有、B 没有**
- 副本隔离：每条活都有自己的 worktree 和合并闸（`write_scope`/判据/`REVIEW_STALE`）。B 共享一个目录，两个 teammate 同时改一个文件谁都不知道。
- 审校比实施晚，且钉在某个具体 sha 上（`review.sha`）。B 的任务板没有「通过/驳回」语义，只有 completed。
- 长期记忆：床是持久文件，换会话能接上。B 的板是一次性的。

**B 有、A 没有**
- 依赖图：`blocked_by` + readiness 是板自己算的。A 里我要自己在派单脚本里排顺序。
- 结构化认领：teammate 自己 `claim`（CAS 防抢），A 里派单是单向的，被派的人不能拒绝或转交。
- 规模：一条 Lead 会话能开很多 teammate；A 里每单派一次就是一次母子会话往返。
- **同级之间的横向协商**：teammate 之间可以直接 `send_message`。A 里子会话只能回主管。

**C 独有**
- 人级身份与撤销（成员、密码、角色、暂停）。
- 私有 Bot 归属：成员只能看到自己的 Bot。
- 审批与审计：谁批准了什么进审计链。
- 远程接入：非本机 Client。

## 3. 判据：什么时候升级到 B

默认是 A，因为 A 的隔离成本已经付了（worktree + 闸门），而 B 的隔离是零。升级只在**同时**满足下面三条时划算：

1. **任务本身可拆成 ≥2 个写域互不相交的子任务**（不然并行就是抢同一份文件）。
2. **子任务之间需要交换中间结论**（不需要 → 它们其实是独立 issue，直接多派几条 A 就行，不用 Team）。
3. **总量超一次会话预算**（单会话写得完的活拆开只会更慢，因为每多一条会话就多一次冷启动读上下文）。

再加两条硬性否决：

- 有**不可并行的副作用**（迁移、发布、改共享配置）→ 必须串行，A。
- 需要**一条独立的审校链**（我们现在的 reviewer/auditor）→ A，因为 B 的板没有 verdict 语义，硬塞只会多一层翻译。

反过来，**以下情况不要用 B**：
- 任务能在一条会话里做完（绝大多数 P0/P1 单都属此类）。
- 子任务之间互相依赖结果（B 的 `blocked_by` 能表达顺序，但那样并行度=1，额外开销全是净亏）。
- 需要留下可审计的交付证据（B 的 `complete` 只是一行状态，我们的 `report` + `reportUnverified` 才能查证）。

## 4. Bottleneck 对照：慢在哪

- A 慢在主管：它要先读台账、再派、再等、再收。开销随「在飞单数 × 往返次数」增长，且全部串在同一条会话历史上。
- B 慢在协调：teammate 数量上来后，板本身的读写与「等下一个人」的等待占比上升；而且 **`task readiness never starts an owner`** —— 板准备好不等于有人开工，必须显式 `send_message`，否则整队停在那里。
- C 慢在人：跨时区、跨机器、审批来回。

结论：**A 的单位成本低、可预测；B 只在「宽且相互独立」的活上赚回启动费**。

## 5. 落成设计：`decideForm`

纯函数，输入一条 issue，输出形态 + 理由。不猜、不调模型。

```js
// lib/studio-form.js  （提议；未实现）
export function decideForm(issue) {
  const scopes = issue.write_scope ?? [];
  const reasons = [];
  const parts = issue.form_parts ?? 0;        // 显式声明「可拆至少几份」
  const heavy = (issue.body?.length ?? 0) > 8000 || parts >= 3;

  if (issue.form_parts === 1) reasons.push('explicit-single');
  if (scopes.length <= 1) reasons.push('single-write-scope');
  if (!heavy && parts < 2) reasons.push('fits-one-session');
  if (reasons.length) return { form: 'single', reasons };

  if (issue.serial) return { form: 'single', reasons: ['declared-serial'] };
  if (!issue.coordination) return { form: 'parallel', reasons: ['independent-issues'] };
  return { form: 'team', reasons: ['disjoint-scopes', 'needs-exchange', 'over-budget'] };
}
```

三个输入字段是本设计唯一新增：`form_parts`（可拆几份）、`serial`（有不可并行副作用）、`coordination`（子任务之间要交换中间结论）。默认全空 → 落到 `single`。

三种形态在派单处只差一个分支：

| form | 派单动作 | 回写 |
|---|---|---|
| `single` | 现有的 `dispatchIssue`（一条 worker） | 现有结算 |
| `parallel` | 同一 issue 拆 N 条子 issue，各派一条 | 各子 issue 结算后汇总进父 |
| `team` | `task_board_create` 带 `teamRun`，或直接 `team_task_create` 若干张 + 一张 blocked_by 链 | teammate `complete` → 读板 → `set progress` |

## 6. 不做的

- **不做 C**：多人共享不是我们的问题域；需要时就装 BotHarness，它已经做得比我们细。
- **不做 Team 里的写域锁**：DSH 的 `write_scopes` 明确是 advisory；真要锁就得自己实现文件锁，而 B 的价值恰恰在「不付隔离成本」。锁了就退回 A，不如直接用 A。
- **不做「自动判定可拆性」**：靠模型读 issue 正文猜能不能拆，猜错就是把一件活撕成两半再撞车。拆不拆由写字的人声明（`form_parts`），这是 3 个字段换掉一整类错误。

## 7. 待核实

- DSH `teamRun` 在我们的部署下是否真的可跑（要有 Agent Teams 服务）；没服务时 `task_board_create` 会被拒。
- `parallel` 形态的父子汇总：现在台账没有 `parentId`，要加字段还是用 `tags` 挂关系。
- BotHarness 侧若要驱动它的 Assignment，必须走 `send_assignment_request` + `report_to_orchestrator`，不要用 `ctx.subagents.sendMessage()`（BotHarness 仓库的 `bot-runtime-architecture.md` 第 116-144 行；那是外部仓库，本仓未收该文件，故不给 `path:line`）。
