# 调度架构（金字塔模型 · 设计稿，整体未实现；记忆/知识层部分已落地）

> **文档状态（三态格式：已落地 / 已废弃 / 搁置）**
> - **已落地**：上下文供给层——事件/知识/角色锚点 `lib/concerto-memory-events.js`、`lib/concerto-knowledge.js`、`lib/concerto-roles.js`；记忆块 `lib/memory-blocks.js`（`renderReminder`）、写侧 `lib/memory-blocks-store.js`（`writeProjection`/`rebuild`，CLI 手动同步）、读侧 `lib/memory-blocks-read.js`（`queryMemoryBlocks`）与 `lib/tools-memory.js` 的 `code_memory query` 接线、注入侧 `lib/preset.js` 注入 R0/R1（#291–#294）；信件层库 `lib/concerto-letters.js` + `lib/letter-mailbox.js` 的 `code_letter`（send/inbox/reply）、执行器桥 `lib/adapters/{dsh,cli,index}.js`。
> - **已废弃**：无。
> - **搁置**：整篇金字塔调度仍是设计稿，未按此落地——L2 规划者层、L3 前置方案审计、常驻独立信使/主管会话、`budget`/`memory.mode` 开关等未实现；下方各节保留为设计记录，与代码冲突时以代码为准。

> 行号引用基准：行号按 main `388cb9f34c2d91c405fbb8f5a6c69c433504db3d` 取（本文件所有 `path:line` 均为该树的坐标；#310 按收尾时的 main 树重核，banner 与取值同源）。
>
> 状态：设计记录。用户口述定型于 2026-11-30，本文件为当前共识。
> 与 `docs/memory-architecture.md` 配套：记忆/知识是该架构的上下文供给层。

## 1. 一句话

**信使是唯一与用户对话的角色；除信使外，所有职能按项目并行**——项目主管接信、规划者出方案、安全审计前置把关、主管终审后实现、审查+测试收口。

## 2. 为什么要金字塔

现状是「lead 一个模型干所有事」：既和用户对话，又判断任务粒度，又派单，又审校，又合并。问题不在能力而在**上下文污染**：

- 用户的闲聊、打断、纠错全部沉在派单决策的上下文里；
- 一个项目的细节会带进另一个项目的判断；
- 用户一句话的需求，需要 lead 现场拆成单，拆错了没人复核。

金字塔把这个过程拆成**固定关卡**，每层只干一件事，每层都有上层的输入契约和下层的输出契约。

## 3. 层级与角色

| 层 | 角色 | 与用户对话 | 并行 | 关键职责 | 产出 |
|---|---|---|---|---|---|
| L0 | **信使 messenger** | **是（唯一）** | 否（串行） | 理解意图、判定属于哪个项目、投递信件、汇总回话 | 信件 envelope |
| L1 | **项目主管 director** | 否 | **是（每项目一个，常驻）** | 持项目上下文（台账/知识/历史）、拆任务、终审方案、决定合并 | 任务单 issue |
| L2 | **规划者 planner** | 否 | **是** | 出实施方案（改哪些文件、怎么改、风险点、验收判据） | 方案方案 plan |
| L3 | **安全审计 auditor** | 否 | **是** | 审**方案**（不是审代码）：越界、破坏性、权限、数据丢失风险 | PASS / FAIL + 理由 |
| L4 | **实现者 implementer** | 否 | **是（多单并行，写域互斥）** | 编码 + 自测 + 提交 | 分支 + 报告 |
| L5 | **审查者 reviewer** | 否 | **是** | 只读沙箱审代码 + 机器门（build/test/smoke） | VERDICT + 缺陷清单 |
| L6 | **归档 archival** | 否 | 是 | 写记忆/知识、更新台账、拆副本 | 记忆事件 + 知识条目 |

**「除信使外皆可并行」的含义**：L1 的多项目互不阻塞；L2~L6 在单个项目内按关卡串行，但**不同项目之间整条链并行**。

## 4. 全流程图

```mermaid
flowchart TD
    U([用户]) -->|自然语言| M[L0 信使]

    M -->|判定项目| P1[L1 项目主管 A]
    M -->|判定项目| P2[L1 项目主管 B]
    M -->|判定项目| P3[L1 项目主管 C]

    P1 -->|判定路径| PATH{direct / standard / full}
    PATH -->|direct 小改动| IM
    PATH -->|standard / full| PL
    PL --> AU[L3 安全审计<br/>审方案 + 核对判据]
    AU -->|FAIL 打回| PL
    AU -->|PASS + 风险≤MED| IM
    AU -->|PASS 但 HIGH/例外| DG{L1 主管终审<br/>仅例外}
    DG -->|否 / 改需求| PL
    DG -->|驳回| M
    DG -->|批准| IM

    IM --> RV[L5 审查 + 测试]
    RV -->|FAIL 回原实现者| IM
    RV -->|PASS| MG{合并闸<br/>漂移/冲突/审校结论}
    MG -->|冲突| IM
    MG -->|通过| MR[合入主干]
    MR --> AR[L6 归档<br/>记忆 + 知识 + 台账]
    AR -->|结果摘要| P1
    P1 -->|汇总| M
    M -->|回话| U

    P2 -.->|独立并行| PL2[L2 规划者]
    P3 -.->|独立并行| PL3[L2 规划者]

    classDef gate fill:#2b2b33,stroke:#b19af0,color:#fff
    classDef link fill:#1f2430,stroke:#59a6ff,color:#fff
    class DG,MG,AU gate
    class M,P1,P2,P3 link
```

### 4.1 单项目内的关卡时序

```
信件 → 主管拆单 → 规划 → 安全审计 → 主管终审 → 实现 → 审查+测试 → 合并 → 归档 → 汇报
              ↑          │FAIL                ↑否
              └──────────┘                    └──────
                                   审查FAIL → 回原实现者（不重新规划）
```

### 4.2 状态机

| 状态 | 谁推进 | 出口 |
|---|---|---|
| `INBOX` | 信使 | → `ASSIGNED` |
| `ASSIGNED` | 项目主管 | → `PLANNING` |
| `PLANNING` | 规划者 | → `AUDITING` |
| `AUDITING` | 安全审计 | PASS → LOW/MED 跳过 `APPROVING` 直达 `READY`，HIGH → `APPROVING`；FAIL → `PLANNING` |
| `APPROVING` | 主管（仅 HIGH/例外） | 批准 → `READY`；驳回 → `INBOX`/`CLOSED` |
| `READY`→`RUNNING` | 实现者 | → `REVIEW` |
| `REVIEW` | 审查者 | PASS → `MERGEABLE`；FAIL → `RUNNING`（同实现者） |
| `MERGEABLE` | 主管/合并闸 | → `DONE`（冲突 → `RUNNING`） |
| `DONE` | 归档 | 写记忆/知识 |

插件台账（`.Concerto/issues/`，一实体一文件 + `_meta.json`；#163 之前是单文件 `issues.json`）的状态白名单是 `READY` / `RUNNING` / `PLANNING` / `AUDITING` / `APPROVING` / `REVIEW` / `DONE` / `FAILED` 八个（`lib/concerto-store.js:58` 的 `STATUSES`）。其中插件**自己只写** `READY` / `RUNNING` / `REVIEW` / `DONE` / `FAILED`，以及 `APPROVING`（合并闸判人工级高危时写入，等人 `approve=true`）。`PLANNING` / `AUDITING` 保留但零写点（#261 还原）：它们目前只是 §4 上图（角色流水线）里的规划/审计**阶段**，无人落盘，词表是给外部写入立据的 —— 零写点 ≠ 该删词表。账本状态宽松（未知值不抛），谁合法由工具层校验；存量单不动。

## 5. 角色卡要点

### L0 信使 messenger
- **只做三件事**：听懂、投递、汇总。不做技术判断，不拆任务，不看代码。
- 判定不明确时**问用户**（一次一问），不猜。
- 上下文**短**：用户原话 + 最近几封信 + 各项目一句话状态。这是它省 token 的关键。
- 单点串行——天然成为「谁在跟用户说话」的唯一入口，避免多角色抢话。

### L1 项目主管 director
- 每项目一个，**常驻**，持有：台账、知识、历史记忆、技术栈约定。
- 拆任务粒度：**一个任务 = 一次可独立验收的改动**（用户口径：先问「要改哪些地方」，按改动声明定粒度）。
- 终审不是重做规划，是**判断方案是否符合项目意图**（成本、范围、破坏性）。
- 合并决定权在这一层，不在实现者也不在审查者。

### L2 规划者 planner
- 产出方案：改哪些文件、每个文件怎么改、风险点、验收判据、影响面（要 grep 谁）。
- **token 便宜**：只读代码不写代码，可以多轮，但单次上下文只需相关文件。
- 不判可行性（不写「做不到」），只给方案；做不到由主管驳回。

### L3 安全审计 auditor（前置，审方案）
- 审的是**方案**，不是代码——和 L5 审查者是两件事，别合并。
- 检查项：越界（超出发声明）、破坏性（删数据/改契约/不可逆迁移）、权限（凭证/网络/文件系统）、依赖风险（新依赖/版本升级）。
- FAIL 必须给「打回给规划者的具体修改点」，不能只说「不安全」。
- **轻量**：一页检查表 + 三点结论，不是长报告。

### L4 实现者 implementer
- 单副本、写域互斥、落 REVIEW 前必须 commit（现有规则）。
- **干净 ≠ 可拆**（#88）：副本没未提交改动（`git status` 干净）不代表没有成果——成果在 `issue-<id>` 分支的提交上。所以拆副本前先数 `git rev-list --count main..issue-<id>`：
  - `>0`：`cleanupWorkspace` 返 `WORKTREE_UNMERGED`，**目录与分支都不动**（成果是唯一副本，拆掉就成孤儿提交，重派还会静默开一个空副本，审校审空 diff 也能给 PASS），回执点名未合并的 sha 与条数；保留成果走 `code_op merge`，确认不要了先人工 `git branch -D issue-<id>` 再拆。
  - **`force` 不豁免这条**（#241）：`code_op cancel removeCopy=true` 是真正的删除点，force 只丢弃**未提交改动**（先把 porcelain 摘要记进回执）；分支上还有未合并提交时拒拆。判不出（git 跑不动 / 找不到 `main`、`master`）时删除路径也拒（`WORKTREE_UNMERGED_UNKNOWN`）——判不了不等于没成果，非删除路径保持旧行为。
  - `removeWorktree` 自己再兜一层：删分支前重数一遍，还有未合并提交就只拆目录、保留分支并回报 `branchKept`。
  - 「分支曾经存在」只认盘上证据（#238）：`logs/refs/heads/issue-<id>` 里还有行（`branch -D` 会连 log 一起删，手工删 ref 不会），或 `.Concerto/worktrees/issue-<id>` 目录还残留。**台账里有 progress/report/review 不算**——那只是「登记过」，分支可能从没建过（#188/#192 就是被这条误拒成 `WORKTREE_BRANCH_GONE`，只能人工 `git branch` 才过得去）。有证据才拒 `WORKTREE_BRANCH_GONE`，并把读到的 reflog 行/目录路径原样回执；没有证据就按新单建，回执写清基座与它的来源（#424）：`branchBase` 是分支**实际**从哪笔提交开的，同一笔 sha 并进台账 `issue.worktreeBaseSha`，来源 `branchBasis` 说明这 sha 怎么来的 —— prMode 下基座取**远端默认分支**（先 `git fetch` 抓到那条同名远端跟踪分支、再 `rev-parse origin/<名>`；名字对不上按回落处理，回执一并给出抓不到的原因与本地 HEAD 落后的提交数），取不到才回落本地 HEAD 并写明回落原因；非 prMode 不碰远端，基座就是本地 HEAD，回执注明没有远端依据。
  - 已经丢了（reflog 行里还有 sha）：`git fsck --lost-found` → `git branch issue-<id> <要接上的提交>`；插件不替你猜哪条是该留的成果。
- 报告模板：改了什么 / 怎么验证 / 未做什么 / `- [经验]` 行（喂知识层）。

### L5 审查者 reviewer
- 只读沙箱（已有内核级强制）。
- 必须真跑机器门：build / test / smoke，贴 exit code。
- **审校与实现者不能同一会话**（现已有硬闸）。

### L6 归档 archival
- 写记忆事件（最近做了什么）+ 提炼知识（总结的经验），按 `docs/memory-architecture.md`。
- 不判断对错，只做搬运与结构化。

## 6. 信件（envelope）结构

信使投递给主管的契约：

```json
{
  "id": "env-0001",
  "project": "dsh-agent-team-autonomy",
  "from": "messenger",
  "receivedAt": "2026-11-30T08:00:00Z",
  "raw": "用户原话（不改写）",
  "intent": "一句话意图（信使归纳）",
  "constraints": ["不改公共 API", "今天要能用"],
  "priority": "normal|high",
  "replyTo": "user"
}
```

主管回给信使的契约：

```json
{ "envelope": "env-0001", "status": "DONE|BLOCKED|NEED_INPUT",
  "summary": "一句话", "issues": ["#21","#22"], "question": "仅 NEED_INPUT" }
```

**约束**：信件里不放代码、不放 diff、不放方案——那些走 issue 台账。信使永远只看摘要，这是它上下文不膨胀的原因。

**落盘（#281 起一信一文件，`lib/letter-mailbox.js`；`lib/concerto-letters.js` 是兼容门面）**：`<工作区根>/.Concerto/letters/inbox/<safe-from>__<at-UTC紧凑>.json`，一封一个信封（规范 `dsh-letter/v1`，`letterFileName`）；同目录 tmp + `linkSync` 排他占名（`EEXIST` 才试 `-1`），不会覆盖同名文件。`lettersRoot()` 把路径钉在主工作区：子会话 cwd 是 `.Concerto/worktrees/issue-N`，在副本里投信也会上溯到主仓信箱——副本合并完就清掉，信不能跟着陪葬。回信同样是写一封新文件（`re` 指回原信），原信的 `state=replied` 由读路径派生（有信 `re===id` 即视为已回），所以**没有读-改-写**：不会吞并发来信，也不会把坏文件顺手删掉。**读即归档**：`code_letter action=inbox` 把本批信文件 `renameSync` 进 `letters/archive/`，并把完整正文按 `## <id>` 幂等追加到 `letters/archive.md`；文件位置就是已读状态，不再维护 `.moved.jsonl`。老 `letters.jsonl` / `.moved.jsonl` 只读兼容（`scanMailbox`），不重写不删除、不做存量迁移。

| 字段 | 说明 |
|---|---|
| `id` | `Date.now()-6位随机`，单调可排，同毫秒不撞 |
| `at` | ISO 时间；`readLetters` 倒序按 `at` 再按 `id` |
| `from` / `to` | 角色或会话 id；`to` 缺省 `director` |
| `project` | 可选，这封信属于哪个项目 |
| `body` | 正文，去首尾空行，超 4000 字符按码点截断并留 `…(truncated)` |
| `state` | `open`（未回）/ `replied`（原信被回）/ `closed`（回信本身） |
| `re` | 仅回信：原信 id；回信的 `to` 自动对齐原信 `from` |

上面那份 `intent`/`constraints`/`priority` 是信使归纳后的语义字段，今天先由正文承载（`body` 就是用户原话的一段），等语义抽取真需要时再加列——不预先长字段。读坏信封/坏行只跳过并计 `bad`，不让一封信写坏整个信箱读不出来，也绝不删文件。对外工具是 `code_letter`（`send` / `inbox` / `reply`），`from`/`by` 由插件按会话身份判，不收调用方填的值；`to` 可以填会话 id，缺省 `director`，#282 起 `lib/watcher-poll.js:22` 的 `env.resolveRecipient` 由 `lib/index.js` 注入：`director` 查 `projects.json` 登记的 `directorSessionId`，其它 `to` 原样当会话 id；拿不到登记值才退回主管会话（`createPoller` 缺省仍是恒等钩子）。

### 6.1 终审卡点问题（用户指出：同项目任务连发时，主管终审是串行瓶颈）

主管身兼「拆单」与「终审」两个串行点，同项目 N 个任务连发时每单都要过它两次。解法不是加人，是**让终审从每单必过变成按需触发**：

**① 验收判据前置（核心）**
主管在**拆单时**就写清每单的验收判据（改哪里、不碰什么、怎么算完成）。这样终审退化成「对照判据机械核对」，不再需要主管的判断力——核对工作合并给 L3 安全审计一并做（审计 + 判据核对 = 一关）。主管只处理**例外**：审计与判据冲突、判据本身含糊、方案超出拆单意图。

**② 风险分级快速通道**
审计给方案标风险级，只有 HIGH 才进主管终审：

| 风险级 | 判据 | 流程 |
|---|---|---|
| LOW | 单文件、无契约/API 变更、无新依赖、可回滚 | 规划 → 审计(含判据核对) → 直接实现 |
| MED | 跨文件但局部、有测试覆盖兜底 | 规划 → 审计 → 实现，主管**异步**知会（不阻塞） |
| HIGH | 公共契约变更 / 数据迁移 / 删依赖 / 安全敏感 | 规划 → 审计 → **主管终审** → 实现 |

分级由审计标、主管可改判（改判 = 免费的一次终审）。

**③ 主管的两个必到点不变**
拆单（写判据）和**合并决定**仍是主管的——但合并天然是批量点（攒多单一次处理），不构成每单卡点。

效果：主管在单项目内的串行介入从「每单 2 次」降到「每单 0~1 次（仅 HIGH/例外）」，LOW/MED 单全程不碰主管。

### 6.2 信使的记忆供给模式（用户补充：需要一项开关）

信使是**常驻 + 本地记忆**的会话（设计目标；现状见 §8：信使投递由 `code_op messenger` 按需起主管会话并绑定复用，不是无条件常驻）。但宿主形态不同，记忆的落盘方不同：

- **Bot 形态**（如 Bot Harness）：Bot 自己有记忆文件读写，方案已是「本地文件 + git」——自己存、自己管版本。
- **Agent 会话形态**（如 DSH 插件会话）：会话本身**不落自有记忆文件**，记忆必须由插件的记忆层供给（`events/*.jsonl` + `knowledge.json` + `rules.json`，即 `docs/memory-architecture.md`），Agent 只通过工具读写。

所以需要一项设置：

```json
{ "memory": { "mode": "own" | "hosted", "perRole": { "messenger": "own" } } }
```

| mode | 谁写 | 存哪 | 适用 |
|---|---|---|---|
| `own` | Bot 自己 | 自有本地文件 + git | Bot Harness 等自带记忆的宿主 |
| `hosted` | 插件记忆层 | `.Concerto/memory/`（插件统一管生命周期/归档/git 由仓库本身承担） | Agent 会话等无自有记忆的宿主 |

- 默认值按宿主能力探测，可按角色覆盖（信使要常驻记忆 → 至少 `messenger` 强制非 `session`；一次性实现者无所谓）。
- `hosted` 模式下角色卡里「把要点记下来」的指令一律改写成调记忆工具，不写文件——否则两套记忆并存必然漂移。
- 信使角色卡需声明所用模式，派单时随任务书注入，避免它按训练习惯自建文件。

### 6.3 项目主管定期最小化报告（心跳）

主管不能只在「被问」时才有产出——用户不问时项目状态是黑盒。主管按节奏产出**最小化报告**，经信使登记进 `messenger/state.json`，不打断用户，用户问或到汇总点时送达。

**触发（两类，取先到）**
- 定时：每工作 N 小时（默认 2h，可按项目配）；
- 事件强制：合并完成、任何单 FAIL、触发升级路径（§7）时立即出一份，不等定时器。
- 空闲豁免：距上一份报告期间台账零状态迁移且无阻塞 → 只更新心跳时间戳，不出报告（防止「无事可报」刷屏）。

**内容（固定 schema，硬上限 10 行）**

```json
{ "at": "...", "repo": "...",
  "delta":   "自上一份报告的变化：完成/合并/失败的单号",
  "state":   "当前：RUNNING n 单 / REVIEW m 单 / BLOCKED 原因",
  "risk":    "有/无：一句话风险或阻塞",
  "next":    "下一步动作一句话" }
```

硬约束：只报状态与变化，**不贴 diff、不贴日志、不贴实现细节**——细节永远在台账 issues.json 里，报告只给指针（单号）。这就是「最小化」的含义：信使和用户 10 行内看完一个项目。

**去向**
1. 信使登记（state.json 更新该项目的 delta/state/risk）——这是信使回答「项目 X 现在怎么样」的数据源；
2. 主管自己的会话记忆留一份（`appendSessionMemory`），作为主管冷恢复的最近状态锚点；
3. 用户不主动看就不推——`risk` 非空时例外，由信使按紧急度决定是否主动提示（对齐信使「只转述不判断」：它只按 risk 字段 mechanical 提示，不做自己的判断）。

### 6.4 主管会话与执行器（独立常驻、会话可换、角色跟记忆走）

**① 主管是独立常驻会话**。不为每个任务临时起会话——重新理解项目上下文的 token 远大于养一个常驻会话。常驻带来 prompt cache 红利：角色卡、项目上下文、台账摘要是稳定前缀，命中缓存只付增量。

**② 会话轮换**。会话超过阈值（token 上限的 ~70% 或固定轮数）时换新会话：旧会话冻结归档，新会话开场注入三样东西——主管状态锚点（§6.3 心跳历史最新一份）、台账摘要（issues.json 生成的 ≤30 行状态表）、未决事项清单。轮换成本 = 一次冷启动注入，不丢任何记忆。

**③ 记忆跟角色走，不跟会话走**。这是②能成立的前提：主管的持久状态不放在 `sessions/<sid>/`（会话一换就丢），放在**角色层**锚点：

```
<repo>/.Concerto/memory/roles/director/
  state.md        项目状态锚点：阶段、未决、风险（心跳自动更新）
  decisions.md    拆单判据历史（验收判据复用：同类任务不再重想）
```

会话只是「外壳」——DSH 子会话、bot、外部程序都是壳，壳可以随时换，记忆锚点不动。这与 §6.2 的 `memory.mode` 正交：`own` 模式壳自己管文件，`hosted` 模式经插件工具读写同一锚点。

**④ 主管是契约，不是实现**。主管这一层最终不是「一个子 Agent」，而是一份**契约**：

- 必须能做：读台账、按判据拆单、派单、出心跳报告、终审（HIGH/例外）——即 §3 角色卡 + §4 状态机里标 L1 的动作；
- 信件/判据/心跳三个 JSON schema 是接口（§5 envelope、§6.3 heartbeat）；
- 实现体任选：DSH 子会话（初期）、Bot Harness bot（own 记忆模式）、独立 Agent 程序（自带 Skills/工具配置）。契约里只声明**最小能力集**，Skills 和工具按部署环境注入——同一份主管契约，在插件环境里配 code_op/code_check，在 bot 环境里配它自己的 GitHub 工具。

这样 L1 与 L0 一样是「角色可替换」的：今天用子会话顶上，明天换个专职 bot，台账与信件协议不变。

### 6.5 执行器桥（真正的落点：谁在哪不重要，桥要通）

主管和它的团队跑在哪个运行时——DSH、Codex、Pi、Claude Code、桌面端 App——**不应该是架构问题**。架构只要求一件事：有一个**执行器桥**，把「派单 / 等待 / 打断 / 恢复 / 收结果」这五个动作对接到任意后端。L1-L6 的角色契约（§3）、信件协议（§5）、判据（§6.1）都不变，变的只是桥的适配器。

**桥的接口（五动作 + 一份能力清单）**

> **现状注（历史计划 vs 当前实现）**：本节的「五动作」（`spawn` / `wait` / `interrupt` / `resume` / `deliver`）是历史计划，从未落地。当前实现是 `lib/adapters/` 下三个源文件（`dsh.js`、`cli.js`、`index.js`）的导出契约 `name` / `caps` / `start` / `wait` / `interrupt` / `resume?` 加 `normalizeOutcome`，执行器由 `lib/executor.js` 以 `start` / `send` / `list` / `isLive` / `onEnd` / `stop` 对外；详细契约见本节下文「适配器契约（当前实现）」段与 `docs/implementation-plan.md` 的 S5 现状注。

```
spawn(role, brief, opts)  → handle   起一个该角色的执行体（进程/会话/ACP 连接）
wait(handle, timeout)     → result   等到终态或超时
interrupt(handle)         → void     中止（不是 kill 就跑，先礼后兵）
resume(handle)            → handle   追回原会话继续（连续派单、审查失败回原实现者）
deliver(result)           → void     结果落台账（报告 + VERDICT 行 + 退出码归一化）
```

**归一化是桥的核心价值**：不管后端吐的是 stream-json、纯文本、还是 ACP 事件，桥统一产出 `{status, report, verdict?, exitCode, artifacts[], usage}`，台账与信使只认这一份。

**适配器契约（当前实现：`lib/adapters/`）**

```
lib/adapters/index.js   ADAPTERS 注册表 + resolveAdapter(name) / capsFor(name) / checkCaps(name, required) / normalizeOutcome(raw)
lib/adapters/dsh.js     DSH 子会话（start 走 subagents.startActivation，wait 由宿主 subagent/end 事件喂）
lib/adapters/cli.js     本机子进程（prompt 走 stdin，stdout 当报告，退出码当成败）
```

每个适配器导出同一形状：

```js
export const name = 'dsh';
export const caps = { tools, skills, sandbox, memory, persist, interrupt };
export function start(opts)            // -> { childId, handle, ... }
export function wait(handle, opts)     // -> { status, report, verdict?, exitCode?, artifacts[], usage? }
export function interrupt(handle, opts)
export function resume?(childId)       // 可选：dsh 有（常驻会话按 id 追回），cli 没有
```

能力清单是手写常量，不探测、不推断：

| 适配器 | tools | skills | sandbox | memory | persist | interrupt |
|---|---|---|---|---|---|---|
| `dsh` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `cli` | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ |

`cli` 的工具/技能/记忆由被拉起的那个 Agent 自己说了算，桥不冒充；没有宿主级沙箱，也没有持久会话——四项如实写 false。`cli` 的活进程表是**模块级单例**：`childId` 按 issue 唯一，跨实例共用同一 `childId` 由调用方保证（执行器实例自己把 `handle` 传回 adapter，不靠全局表）。

**归一化产出**：`normalizeOutcome(raw)` 把两路产出压成 `{ status: 'ok'|'fail'|'unknown', report, verdict?, exitCode?, artifacts?, usage? }`。只有**明确收敛**才算 ok：`stopReason` 属于 `completed`/`exit`/`done` 且报告非空。被中断/中止/超时/被杀即使留了半截 stdout 也是 fail（报告照留，方便人看）。其余——没有 `stopReason`、只有 `exitCode`、`stopReason` 不认识——一律 `unknown`：判不了 ≠ 通过。

**终态缓存**：`wait(handle)` 对已结束的会话必须**立即**返回，绝不挂起。`dsh` 侧保留最近 50 条终态（超出淘汰，淘汰过的 id 再 `wait` 只回 `unknown`），同一 `childId` 上的多个 `wait()` 在 end 到达时全部结算；`cli` 侧把终态挂在 `start` 返回的 `handle` 上，进程退出后同一个 handle 再 `wait` 直接命中。`lib/executor.js` 的 `emitEnd` 先喂 adapter 再跑 `endHandlers`，所以在回调里紧接着 `wait()` 也拿得到。

**派单前校验**：库层是 `checkCaps(adapterName, required)`，`required` 是字段名数组；缺一项即返回 `{ ok: false, missing: [...], code: 'CAPS_MISSING' }`，未注册的适配器返回 `CAPS_UNKNOWN_ADAPTER`。

**派单层已接线（S6，S7 改为硬/软两档）**：`dispatchIssue` 在 `executorProblem` 之后、建副本之前先算这一单要什么能力——
- 校验分两档：**硬**（`issue.caps` 里显式声明的项，我们不知道那一项具体指什么，所以只认声明值）缺即 `{ ok:false, code:'CAPS_MISSING', missing:[...] }`，**不建副本、不起会话**，台账不动；**软**（只读角色隐含的 `sandbox`，见 `softCapsFor(role)`）缺了不拦，只在回执与任务书顶上加一条 `⚠ 本会话没有被只读沙箱钉住…结论会绑定到此刻副本的 commit`。
- `caps` 走的是真实入口：`normalizeIssue` 白名单收它、`code_op` 的 submit/dispatch 参数表有它、`code_letter` 之外的工具 schema 原样透传，备单/派单还会把它写进台账（追回、改单从台账读，不靠调用方每次都传）；
- 执行器的能力表来自自带 `caps` 声明，否则按 `adapter`/`kind` 查 `capsFor()`；都答不出（未知适配器）就**不拦**：未知 ≠ 缺能力，不替它编表。

**为什么 `sandbox` 从硬降到软**：CLI 执行器永远钉不住只读（`caps.sandbox:false` 是它手写的），硬拦等于宣告「那条路上永远没有审校」——用户要么 `skipReview` 要么根本不审，比没有闸更糟。定向攻击面不在审批门，而在执行器在最需要盲区时还开着审批。

**保证改由 sha 绑定承担**：沙箱说「不许改」，sha 绑定说「改了也没用」——后者覆盖所有执行器，且便宜得多。落地形态：`recordReview` 在写结论时**自己**从副本现读 `HEAD`（`worktreeState()`，不信任调用方传的 sha）落 `review.sha`，并记它**实际检出的那棵树**：`review.headSha`（当时 HEAD）与 `review.dirty`（当时工作区脏不脏）。副本脏就地拒出结论（`REVIEW_DIRTY_COPY`，回执点名待提交文件与重派命令）——没提交的内容审了也合不进去（#194）。`code_merge` 在审校闸之后比对，`now.sha !== review.headSha`（旧账没有 `headSha` 时退到 `review.sha`；审后又提交了）或结论本身 `dirty:true`（老台账/手改遗留）一律 `REVIEW_STALE`，文案给重审与 `skipReview` 两条路；合并那一刻副本还脏另由 `DIRTY_COPY` 拒（#138，不再 `git add -A`）。既没有 `headSha` 也没有 `sha` 的 PASS（老台账遗留形态）仍按 legacy 放行，但回执明写它没绑任何 commit —— 写入口已被 `recordReview` 的 fail closed 堵死，这类记录只可能是本单之前的历史（#194 三审）。

**区间也绑死**：审校是「派单 → 审 → 出结论」一段过程，只在终点记 HEAD 描述的是终点那棵树，而审校者读到的是起点那棵。所以派 reviewer 时就把起点写进台账（`review.startedAtSha` / `startedAt`，`concerto-dispatch-send.js` 在 `commitWorktreePending` **提交之后**读 `worktreeState()`）——派单会先把副本里未提交的改动收进 commit，审校草稿再从那个 commit 起，所以「起点就脏」不是一条独立判据：审校者读到的正是提交后的那棵树（`review.startDirty` 已撤）。`recordReview` 按序判：没起点 → `REVIEW_UNBOUND`（不判脏也不放行）；副本读不出 HEAD → `REVIEW_UNVERIFIED`（判不出结论盖在哪棵树上，fail closed）；起点 sha ≠ 现在 HEAD → `REVIEW_STALE_SHA`（回执给两端 sha）；副本现在有未提交改动 → `REVIEW_DIRTY_COPY`。结论因此只在「起点与现 HEAD 是同一个 commit」时存在，合并闸不必再比一遍。


**已知缺口**：只读沙箱钉得住时也拦不掉「审校者把改动 commit 进副本再改回 HEAD」这类刻意攻击——那需要签名校验，超出当前威胁模型；sha 绑定挡的是无意的 stale，不是有意的伪造。

**与现有代码的关系**：`lib/executor.js` 的对外签名不变（`makeDshExecutor` / `makeCliExecutor` / `pinReadOnly` / `executorProblem` / `normalizeEnd`），内部委派到 `lib/adapters/*`；`start/send/list/isLive/onEnd/stop` 逐条保持旧行为，现有调用点一处不改。审校身份这类协议约束（reviewer 只能由桥铸造）保留在桥里，不泄漏给适配器。后续候选适配器（`acp`、`bot`、`cli-codex` 等）用同一份契约接入，不再改上层。

**一条边界**：桥只做进程与会话的搬运，**不做任何判断**——不满意就换个适配器，但「谁 PASS、谁合并」的决策永远在台账与角色契约里。桥可替换 = 主管可替换 = 团队可替换。

### 6.6 轻量路径（用户定：小改动直派，不进复杂流程）

金字塔的最大代价是 L2/L3 两次往返。用户已定：**小事不走全链**。判据不是「写了多少行」，而是「有没有判断空间」：

| 路径 | 触发条件（全部满足） | 流程 | 谁做 |
|---|---|---|---|
| **直派快速通道** | 单文件/单函数改动；无公共契约变更；无新依赖；需求无歧义（用户已说清改哪里） | 主管直接派实现者 → 机器门 → 审校 → 合并 | L1 + L4 + L5，**跳 L2/L3** |
| **标准链** | 跨 2-5 文件、局部改动、意图明确 | 主管拆单写判据 → 审计（含判据核对）→ 实现 → 审校 | L1/L3/L4/L5 |
| **全链** | 公共契约变更、数据迁移、删依赖、跨模块重构、需求含糊需方案对比 | planner → auditor → 实现 → 审校 → 归档 | 全层 |

- 路径由**主管判定并在拆单时写明**（`path: direct|standard|full`），审计可升级不能降级。
- 直派通道**不免除审校**——L5 只读沙箱 + 机器门照跑，这是质量地板，不因路径短而砍。
- 直派失败（跑出来超出预估范围 / 审校 FAIL 两次）→ 自动升级为标准链，不是重来。
- 用户显式说「简单改一下」「直接改」→ 主管默认走 direct。

**终审自动化（用户定：不需要事事过问主管）**：`APPROVING` 状态只保留给真正的例外，其余由闸门机械判定——

| 条件 | 处理 |
|---|---|
| 审计 PASS + 判据核对全通过 + 风险级 ≤ MED | **自动放行**到 READY，不通知主管 |
| 审计 PASS 但方案偏离判据 | 自动打回 planner（不算主管介入） |
| 风险级 HIGH / 判据缺失或含糊 / 涉及数据迁移或权限 | 进 `APPROVING`，主管终审 |
| 主管连续 N（默认 3）单未介入 | 无需动作，说明分级生效 |

**token 预算（用户定：同理，不事事过问）**：每单记预算档 `budget: small|normal|large`，由拆单时按路径定：direct→small（如 ≤20k tokens）、standard→normal（≤80k）、full→large。超额不是硬杀，是**降级重试或升级路径**：direct 超→升 standard；standard 超→升 full 并告主管；full 超→主管决定继续或拆单。心跳报告里带每项目的实际消耗，用于校准档位。

### 6.7 安全审计判据（auditor 的检查清单从哪来）

用户不提供判据也能跑——判据分三层，越靠下越硬：

| 层 | 来源 | 谁维护 | 例子 |
|---|---|---|---|
| **L-内置** | 插件自带默认集（本文件附录 A） | 插件版本，不改 | 改动超出声明写域 |
| **L-项目** | `<repo>/docs/constraints.md`（随仓库版本化） | 人/主管按需写，通常 5~15 条 | 「不得改 `lib/concerto-dispatch.js` 的合并语义」 |
| **L-软** | `rules.json` 中 `scope.kind` 为角色/标签的规则 | 踩坑时随手加 | 「PS 脚本必须纯 ASCII」 |

**判据条目格式**（三层同构，便于 auditor 统一判）：

```json
{ "id": "no-outside-scope", "level": "FAIL",
  "when": "方案或 diff 触及 write_scope 之外的路径",
  "check": "逐文件比对方案声明与 diff 实际路径",
  "action": "FAIL → 回 planner 改范围，不自行扩权" }
```

`level` 只两级：`FAIL`（必须打回）、`WARN`（记录并继续，写进合并说明）。

**判定顺序**：先全部 FAIL 项 → 任一命中即 FAIL 并停止；再 WARN 项收集成清单。审计输出固定含三样：`VERDICT`、命中判据 id 列表、每条一句话证据（文件名/行号）。

**人怎么参与**：不懂技术的用户只维护 `constraints.md` 里的话术条目，甚至不写也行（内置集先兜底）；想加约束就说一句话，主管把它转成条目。审计者不判断「这个功能是否合理」——那是主管的活，审计只判「是否踩了已知红线」。

**附录 A：内置默认判据集（v1，<!-- constraints:count -->43<!-- /constraints:count --> 条）**

| id | 层级 | 判据 | 动作 |
|---|---|---|---|
| `outside-write-scope` | FAIL | 改动路径不在 `write_scope` / folders 声明的 allowlist 内 | 打回 |
| `delete-not-declared` | FAIL / WARN | 删了文件而任务书没声明删除。声明过的不管；**删除落在 `write_scope` 内降 WARN**（写域内的重构性删除）；写域外或没给写域才 FAIL | 写域外打回，写域内记录 |
| `dependency-added` | WARN | `package.json` 新增 dependencies / devDependencies | 记录并确认必要性 |
| `data-migration` | FAIL / WARN | 新增行里出现 DDL 语句（`CREATE` / `ALTER` / `DROP` / `TRUNCATE` 加 `TABLE`、`CREATE [UNIQUE] INDEX`、`ADD` / `DROP` / `ALTER` 加 `COLUMN`）；判内容不判文件名，路径只作排除项（`*.md` / `test/**`）。命中行落在 `write_scope` 内降 WARN（那正是本单要改的东西） | 写域外打回或升 HIGH 终审，写域内记录 |
| `secret-in-code` | FAIL | 新增行出现疑似密钥 / token / 私钥字面量 | 打回并轮换凭证 |
| `auth-weakened` | WARN（`INPUT_SENSITIVE`） | 含 auth/token/permission 的文件里删掉了校验行（同一文件里存在等价改写行——仅差 `await` / 括号 / 空白——的不算删除） | 记录并人工确认鉴权是否被削弱。**WARN 不等于放行**：它属于 `INPUT_SENSITIVE`（§6.7.2 敏感性 WARN），命中即把单转 `APPROVING`、拒合并，需人 `approve=true` 重试 |
| `outbound-network` | WARN | 新增行里有 `fetch(` / `http.request` / `net.connect` 指向新主机 | 记录并确认数据边界 |
| `ci-or-hook-changed` | WARN | 改 CI、git hook、`package.json` 的 `scripts` | 记录并确认 |
| `irreversible` | WARN | 新增行出现 `rm -rf` / `DROP TABLE` / `git reset --hard` / `--force` | 记录，确认回滚路径 |
| `test-removed-idle` | WARN | 删掉 `*.test.*` / `demo()` 且没新增测试 | 记录 |
| `contract-key-added` | WARN | 改动的 `.json` / `.yml` / `.yaml` 里出现了基线没有的键名（新建/删除的文件不算，基线已有该键只是挪位置也不算） | 记录并确认：新增功能还是改了对外契约 |
| `gate-engine-no-static-import` | FAIL（`fixed`） | 新增行里 `lib/concerto-gates-merge.js` / `lib/concerto-gate-policy.js` 静态 import（`import … from` / 副作用 `import '…'` / 动态 `import()` / `require(`）判据引擎 `concerto-constraints`。判据必须由子进程现读盘上代码跑（`lib/constraint-cli.mjs`）；进程内静态引用拿到的是宿主启动那一刻的引擎，引擎改动合进 `main` 之后不重启就不生效 | 打回：改走 `constraint-cli.mjs` 子进程；确需静态引用则 `// gate: safe <理由>` 留痕。**这条不能被项目层降级** |
| `state-probe-failopen` | FAIL（`fixed`） | 新增行把读现场状态的结果当布尔短路：`if (<x> && …)` / `if (<x>)` / `if (<x>.ok && …)`（成员形态按根标识符判），而 `x` 在同一文件里由 `worktreeState` / `headShaOf` / `patchIdOf` / `loadIssues` / `readLedger` 赋值（名单见 `STATE_PROBES`；按名字认 = 改名会丢覆盖，对账机制见 changelog #377）（同名变量取用法之前最近的一次赋值）。这几个函数读不出时返回 `null`，含义是**判不了**，不是「没有变化」；没有 `if (!x)` / `x == null` / `!x.ok` 这类否定分支就等于把「判不了」静默当成「没问题」（#201 的现场：合并闸 `now && now.sha !== reviewedSha` 放行了一份绑在别的 commit 上的 PASS）。否定分支按**整文件**判（已知上限，见 §6.7）；搬家豁免与 `// gate: safe <理由>` 出口同 shell 规则 | 打回：读不出状态就显式拒（`REVIEW_UNVERIFIED` 这类结论），别用 `x &&` 跳过判据 |
| `constraint-rules-modified` | WARN（`fixed`） | diff 里出现 `docs/constraints.md` 或 `.Concerto/memory/rules.json` | 人工确认规则变更；**这条不能被项目层降级** |
| `shell-template-injection` | FAIL（`fixed`） | 新增行把模板插值 `${…}` 拼进 shell / 正则 / eval 类 sink（认 sink 实参列表里任意位置的模板字面量，含数组元素与非首参、嵌套模板的内层插值；跨行实参列表与跨行模板、字符串拼接判不了，花括号未配平报人工）。三个出口：表达式自带消毒器 / 同函数内调用行之前该标识符由消毒器赋值 / 当前 sink 段内或上一行 `// gate: safe <理由>`。**搬家豁免**：新增行按空白归一化（连续空白压成单空格再去首尾）后与**本 diff 的 `-` 行**某行相同 → 旧位置已删、这是搬家，不是本单新引入的用法，不判（否则拆分/重命名文件会被逼着逐行补 `// gate: safe`，那是给误报打补丁）。归一化使函数搬去别的缩进层级（#110）也算搬家；行文本内容改一个字符（变量名/参数）仍不算。按 `-` 行而不是「基线任一文件的全部行」：后者会让源文件任意一次无关改动都成为「所有裸插值行可被复制到新上下文」的通行证（#90 审校实测）。 | 打回：插值先过白名单或加 `// gate: safe 理由` 留痕；**这条不能被项目层降级** |
| `changelog-fragment-only` | FAIL | diff 里 `CHANGELOG.md` 出现新增行时按提交归属判：`git log base..head -- CHANGELOG.md` 取区间内真正改过该文件的提交 subject，全部命中 `/^chore\(release\)/` 才放行；工作区里还有未提交的 `+` 行 → FAIL（未提交的改动不可能是发版提交——合并闸的判据跑在 `commitWorktreePending` **之前**，副本 HEAD 还是分支起点，拿它的 subject 当证据会漏判）；一条归属提交都取不到 → FAIL（判不了按不通过）；只有 git 整体跑不动才降级 WARN 并写进 warnings。发版提交（`chore(release): …`）是唯一允许动 `CHANGELOG.md` 的路径 | 打回：这一单的条目写 `changelog.d/<单号>.md`（每条 `- ` 开头），发版时 `node scripts/changelog-release.mjs` 按单号升序拼装（#139） |
| `changelog-fragment-bullet` | FAIL | 本次 diff 里**新增**（`status=A`）的 `changelog.d/<数字>.md`（`/^changelog\.d\/\d+\.md$/`，与发版脚本收的 `/^(\d+)\.md$/` 同名口径；非数字名（`162-fix.md`）归 `changelog-fragment-name` 管、`0` 开头的名字发版脚本在 `scripts/changelog-release.mjs:53-59` 直接抛 `FRAGMENT_NAME` 退出 1（硬拒，不是跳过））磁盘内容没有任何一行匹配 `/^\s*- \S/`。发版脚本 `scripts/changelog-release.mjs` 只收 `- ` 行，纯叙述段会被当空碎片跳过（退出码 0），条目永远进不了 CHANGELOG。存量碎片不回溯；碎片读不到降级 WARN 并写进 warnings（判不了不当有罪） | 打回：碎片正文至少要一条 `- ` bullet（#162） |
| `changelog-fragment-name` | WARN | 本次 diff 里**新增**（`status=A`）的 `changelog.d/<名>.md`，文件名不匹配 `/^\d+\.md$/` 且不是 `README.md`、不是 `.` 开头的隐藏文件。发版脚本对这类名字硬错 `FRAGMENT_NAME_BAD` 并 exit 1（写 CHANGELOG 之前报，一次列出全部坏名），条目不会进 CHANGELOG。按 diff 里的真实文件名判，**不做大小写归一**——Windows/macOS 把 `CHANGELOG.D/` 与 `changelog.d/` 当同一个目录（checkout 时合并），Linux 上是两个；归一化只会让同一份 diff 在不同平台给出相反结论。存量碎片不回溯 | 改文件名：`changelog.d/<单号>.md`（纯数字、不带前导零、不带 `#`）（#259） |
| `changelog-fragment-missing` | WARN | 本次 diff 里有 `status ∈ {A,M}` 且路径匹配 `^(lib\|web)/.+\.(js\|mjs\|jsx\|ts\|tsx)$` 的实现文件改动，而 diff 里**没有任何** `changelog.d/*.md`（A 或 M）。只看本次 diff，存量实现文件不回溯；删除碎片（`D`）不算「写了碎片」——删掉的那份已经不在了。纯文档 / 测试单天然不命中，所以判 WARN 不判 FAIL | 写 `changelog.d/<单号>.md`，每条 `- ` 开头；纯内部重构 / 测试夹具也写一行「无用户可见变化」，让发版时说得清哪些改动不影响用户（#404） |
| `blame-code-mapped` | FAIL | 源码里 `recordGate('<码>')` 的字面量码没有同时登记进**扫描树 HEAD 的** `lib/concerto-knowledge-blame.js`（`git -C <dir> show HEAD:lib/concerto-knowledge-blame.js`；**合并中**——`MERGE_HEAD` 在——改读索引 `git -C <dir> show :lib/concerto-knowledge-blame.js`，因为合并闸在 `merge --no-commit` 之后跑测试、此刻 HEAD 仍是主干，#226；不是进程内 import 的宿主模块——宿主表停在 DSH 启动那一刻的主干，与扫描面不同源时「新增闸码的单必被自己的闸判红」，见下面规则 4）的 `CODE_KIND` 与 `BLAME_TABLE`，或两张表的键集合彼此不一致，或闭集比分支起点少了码（`BLAME_TABLE_REGRESSED`）。闸码是写进台账 `issue.gate.code` 的归因入口，两张表是闭集：查不到就回 `unknown/unknown`，新闸码会被静默算成指标退化（抬高 `unknownShare`）。只认 `/^[A-Z][A-Z0-9_]*$/` 的裸字符串字面量（单/双引号皆可，模板字符串拼接仍漏报），扫两个面：`recordGate('<码>')`（`lib/**` 全部源码，共 10 处）与 `refuse('<码>', …)`（仅 `lib/concerto-gate-policy.js:93-116` 的 4 个发布决策码）。后者正是 `recordGate(code)` 变量通路的唯一来源（`code = decideRelease().code`，`lib/concerto-gates-merge.js`），所以变量形态**已被覆盖**，不算漏扫。函数返回值的 `code: '<码>'`（如 `COMMIT_OUT_OF_SCOPE`）与普通参数校验码不进台账，不在覆盖面内（#142）。表源读不出来（文件不在 / git 非零退出 / 解析不出块）判 `UNKNOWN` 而不是 PASS（#209） | 打回：补 `CODE_KIND` 的 kind（test/constraint/state/git/env）与 `BLAME_TABLE` 的 `{role,stage}`；闭集比分支起点少了码说明有人删登记换放行 |
| `test-double-always-success` | FAIL（`fixed`） | `test/**/*.mjs` 新增行把 `runCommand` 直接赋成**不读命令串**的函数字面量（`async` 箭头 / `function`）：判据按括号配平取到函数体，体里有对象字面量出口（`return {…}` 或表达式体 `({…})`）且 `code` 缺省或为 `0`、整行又没有任何分流（`if` / `switch` / `?` / 比较 / `assert` / `throw` / `.test(` `.match(` 这类按命令串判定的调用）即为「不问命令一律成功」，打回。来历（#211 审校实测）：把 `git` 替身改回 `exit 0` + 空 stdout，22 条合并闸用例仍然全绿——用例嘴上断言「闸拒了红测试」，实际没有一条命令失败过。出口：交给 `test/git-double.mjs` 工厂按命令作答，或在体里断言收到的命令串；确实要「一律成功」用 `// gate: safe <理由>` 留痕。搬家豁免与「本行/上一行 `// gate: safe`」同 shell 规则。已知上限：只认 `runCommand:` 这个键（其它替身键不看）、参数在另一行构造、函数体跨 40 行以上窗口、花括号配不平——这些判不了就不判（不假装覆盖） | 打回：替身按命令作答、未知命令抛错；确需「一律成功」则 `// gate: safe 理由` 留痕 |
| `marks-ttl-in-write-path` | FAIL | `lib/session-roles.js` 的 `updateMarksFile` **函数体内**新增行出现基于 `at` / 墙钟的过期判定或删除（命中 `isExpired` / `MARK_TTL_MS` / `Date.now(` / `Date.parse(` / `expired`）。从 head 版本按 `function updateMarksFile(` 定位再括号配平取函数体；定位不到写进 warnings 报「未判」，不静默放行。来历（#196）：写盘路径曾按 `at` 直接删过期键，于是注册一个新会话就把别人 25h 前登记的活写者清掉——`at` 只在重写登记时刷新，长跑会话没有续期路径。已知上限：不追被调函数（包一层 helper 在别处按时间删判不出），这是形状闸不是无害证明 | 打回：写盘路径不许读时间、不许删任何键；清理只能走 `sweepSettledMarks()`（「过期 + 结算墓碑」双条件、显式触发、每次留痕） |
| `doc-line-ref-basis` | FAIL | 本次 diff 改动的 `.md`（新增/修改，删除文件不算）里命中 `path:line` 引用（`*.<js\|ts\|json\|md\|yml\|sh\|ps1\|py\|sql\|html\|css>:<数字>`）时，文中必须有基准 banner。banner 两路认：**(a) 声明行** —— 整行是引用块（`> …`）或该行出现「行号」二字，**全文任意位置**；**(b) 裸句** `按 [main] <sha> 取` —— **只认文首 12 行**（打回文案教的就是这句；正文深处的裸句是叙述，不算声明）。「按」与 sha 之间的限定词（`main` / `本单提交` / `本单改动后的树`）可省，sha 两侧允许反引号/加粗/下划线，sha 后同一行内还要有「取」（#242 放宽措辞：副本改了被引用的文件时，只有「按本单提交 <sha> 取」才是诚实 banner，行号在 main 上根本不成立；#239/#241 实测被旧口径误判。放宽的只是措辞，sha 仍要过祖先检查，写一条不是祖先的 sha 照样 FAIL）。判据引擎先跑 `git merge-base --is-ancestor <banner> <head>`：退出 0（是本条 head 的祖先）即通过；不是 head 祖先时再问一次 `main`/`master` tip，任一是祖先也通过——副本落后 main 时规则要求按 `git show main:<path>` 取值、banner 与取值同源，那种 banner 写的就是 main tip，它必然不是副本 head 的祖先（#237 审校实测 `--is-ancestor 50a2bfd origin/issue-229` exit=1，按 head 一刀切会打死诚实取值的单）。**合并中**（`git rev-parse -q --verify MERGE_HEAD` 读出 sha，即合并闸 `merge --no-commit` 之后、`commit` 之前，测试闸在那棵合并树上跑 `npm test`（#189）的那一刻）还认第三棵树 MERGE_HEAD：那时 HEAD 仍是主干、待合提交只挂在 MERGE_HEAD 上，「按本单提交 <sha> 取」的诚实 banner 只在它下面成立（#355；#352 实测被旧口径判 FAIL，同一根因见 #226）。三者都不是、或不是本仓提交判 FAIL。`changelog.d/*.md` **整类豁免**（发版脚本的原料，不承载文档坐标）。存档文档（`docs/review-*.md`、`docs/implementation-plan.md`）只要有 banner 或写明「存档 / 当时那棵树 / 历史快照」即通过，不比对 sha、也不查祖先：它们记的是当时的事实，sha 落后才对。取不到 merge-base 时整轮判 UNKNOWN（判不了 ≠ 通过）。来历（#235）：`docs/scheduling-architecture.md` 按 `aa3f28b` 取的行号在 #233 合入后整段 +3，同一批数字一落地就错；规则层两条纪律（按哪棵树取、改动后重取）全靠人记，记不住。已知上限：banner 是合法祖先但已过期时判过（行号是否仍准确靠人工抽样）；不解析行号是否真指向某个函数（做不到），只扫本单改动的文件不扫存量（全仓数百处引用会把闸变成噪音源） | 打回：**取值基准必须是会落地的那棵树，别为过闸写假 banner** —— 本单改了被引用的文件就写「行号按本单提交 <sha> 取」，没改就写「行号按 main <sha> 取」（sha 取本单分支起点或 main tip），或在文首写「按 main <sha> 取」；或把引用改到当前树上重取。一份文档只按一棵树取，banner 与取值同源（`doc-line-ref-targets` 拿 banner 当真树核对每个引用） |
| `doc-line-ref-targets` | FAIL | 改动的 `.md` 里 `path:NNN` / `path#LNNN` / `path:NNN-NNN` 引用的文件在 banner 声明的那棵树里读不到（`doc-line-ref-unresolvable`），或行号越过那棵树里该文件的行数（`doc-line-ref-out-of-range`；区间 `a-b` 的 `b` 越界、或反序也算）。树取自 `doc-line-ref-basis` 认的 banner（`按 main <sha> 取` / `按本单提交 <sha> 取`），无 banner 取本次 diff 的 head 侧；目标按 `<sha>:<path>` 现读 `git show`，行数按文本行算（末尾换行不多算一行，CRLF 同口径）。引用前紧挨 `/` 的是 URL/绝对路径，跳过；`changelog.d/*.md` 整类豁免；`.js` 注释不扫。存档文档没有 banner、或声明的树不在本仓时不判（它记的是当时的事实）。git 跑不动 → UNKNOWN（判不了 ≠ 通过）。已知上限：只判「文件在、行号在范围内」，不判这一行是不是那段代码（语义仍靠审校抽样）；目录/二进制行数无意义；只扫改动文件、不扫存量；示例占位路径会被当成真引用判 unresolvable —— 写示例用 `path:NNN` 这种不带扩展名的占位，就不会命中。来历：旧判据只查「声明了哪棵树」（#235/#237），banner 诚实但数字抄错照样过：#239 把 `:164-172` 写到一个 171 行的文件上 | 打回：把引用改到**会落地的那棵树**上重取 —— 本单改了被引用的文件就写「行号按本单提交 <sha> 取」，没改就写「行号按 main <sha> 取」；越界时当场 `grep -n` 重数；文件改名或删除就改引用或删掉它 |
| `report-on-disk` | WARN | 新增报告文案出现「验证：跑过 / 实测：/ 已跑：/ 报告已发会话」而 diff 里没有 `docs/` 或台账落盘（档②规则 1，#280） | 记录并确认报告当场落盘 |
| `lesson-declare-home` | WARN | 新增 `- [经验]` 行缺 `@gate:` 与 `@nongate:` 归宿（档②规则 4，#280） | 记录并补归宿 |
| `fix-root-mechanism` | WARN | 多处 `if (!x) return` 症状式守卫而共享判据文件未改（档②规则 5，#280） | 记录并确认堵在机制上 |
| `flatten-evidence-args` | WARN | 证据日志写入函数签名出现可被覆盖的字段对象、多参数形态（档②规则 7，#280） | 记录并压平为单个 JSON 字符串 |
| `diff-shared-fields` | WARN | 改了共享函数导出但调用点未同步新字段（档②规则 8，#280） | 记录并逐字段对照 |
| `sweep-dead-selfrefs` | WARN | 删文件后文档仍引用该路径的「可跑」命令（档②规则 10，#280） | 记录并清死命令 |
| `state-root-parity` | WARN | 状态机制测试夹具把 cwd 与 root 设成同一目录（档②规则 12，#280） | 记录并让两侧各自找根 |
| `lesson-gate-exists` | WARN | 报告写「教训已修」但 diff 无 `lib/constraint-defs-` 模块变化（档②规则 13，#280） | 记录并把教训落成机器闸 |
| `plugin-name-threeway` | WARN | 新增行命中三处真实形态（`insert name:` / `dependencies`·`dsh.bundles` 键 / `junction` 路径片段），叙述性文字不算（档②规则 14，#280） | 记录并三同步 |
| `plan-deviation-declared` | WARN | 报告存在偏离却未写「偏离第 N 步」（档②规则 19，#280） | 记录并显式声明偏离 |
| `report-line-ref-live` | WARN | 报告/任务书里的坐标按 diff 偏移或记忆推算（档②规则 21，#280） | 记录并当场 `grep -n` 重取 |
| `path-cmp-unnormalized` | FAIL | 新增行把可追溯到路径来源的值直接 `includes` / `startsWith` / `indexOf`（或与路径取用调用做 `===` / `!==`），而该侧没先归一。只扫 `+` 行、只看 JS 系文件（`.js` / `.mjs` / `.cjs` / `.ts` / `.tsx` / `.jsx`）。先抹字符串内容与行注释（模板串里的 `${…}` 表达式保留），再按来源判：① 出现 `resolve` / `normalize` / `relative` / `basename` / `dirname` / `realpath` / `toPosix`（含 `import { resolve }` 之后的裸调用）＝已归一，放行；② 字面量、数字、`[...]` 数组字面量、模块级常量、全大写常量名＝与路径无关，放行；③ 路径侧只认**最外层**取用（`tmpdir()` / `process.cwd()` / `env.TMP*` / `path.join` / `path.resolve` / `mkdtemp` / `realpath`）与它在本函数内（向前 40 行、遇函数头即停）的赋值、`for (const X of 常量数组)`，外面还套一层（`canonicalKey(tmpdir())`）算已经过处理；④ 其余看名字：没有调用括号的标识符/成员访问含整词 `dir|path|tmp|cwd|worktree|tmpdir|dirname|basename`（按 camelCase 与分隔符切词，`redirects` / `dirty` 不算）＝路径侧，带括号的（`foo(x)`、`x.replace(...)`）＝本地拼出来的串，成员访问跟着根标识符走（`occupied.path` 里的 occupied 来自函数调用，是 TOML 表路径）。模板串按 `${…}` 内的值判。`===` / `!==` 只认「有一侧是路径取用调用」。行级豁免是在该行写成**注释**的 `// path-cmp: literal`（字符串里的同名字串不算）。已知上限：跨函数不追（归一写在 helper 里再回调用点比较追不到），接收者是下标或调用结果时（`files[0].includes(dir)`）取不到左侧，块注释与正则字面量不剥离；仍会误伤名字带 `path`/`dir` 但非文件系统路径的标识符（`routePath`、`criticalPath`）与比数组/集合成员的 `includes`——这类写 `// path-cmp: literal` 并在报告里说明即可放行（#403） | 打回：两侧先 `path.resolve` / `realpath` 归一，或改用 `path.relative(a, b) === ""` 再比较；确实与路径无关就在该行写 `// path-cmp: literal` 并在报告里说明理由 |
| `stamp-receiver-side` | WARN | 跨会话模板里拼调用方传入的身份字段（档②规则 23，#280） | 记录并由收到投递那侧盖章 |
| `docs-exit-run-verified` | WARN | 文档承诺面写「出口」但无对应错误场景用例（档②规则 25，#280） | 记录并真跑一遍出口 |
| `review-coverage-denominator` | WARN | 审校报告 TEST-COVERAGE 出现 `executed=0` 的分母口径（档②规则 31，#280） | 记录并复核分母 |
| `test-process-dual-signal` | WARN | 判测试进程只读 argv 或只看 `NODE_TEST_CONTEXT`（档②规则 38，#280） | 记录并同看 execArgv |
| `npm-test-no-prod-marks` | WARN | 裸跑测试文件且未设 isolate 环境变量（档②规则 39，#280） | 记录并走 `npm test` |
| `main-merge-only` | WARN | 正在审主干（HEAD 属 main/master）时，主干新增 commit 的 subject 不是合并闸产生的 merge commit；副本分支不判（档②规则 44，#280） | 记录并走副本 + 合并闸 |
| `copy-merged-nonbase-branch` | FAIL | 副本历史（`base..HEAD`）里的 merge commit 把**兄弟单分支**并了进来 —— 第二父是某条 `issue-*` 单分支的头（`refs/heads/issue-*` / `refs/remotes/origin/issue-*`；主干上已有的提交走 `is-ancestor` 快路径放行，不靠祖先关系认兄弟单。典型：#421 副本里 `git merge issue-420`；副本零自有提交、HEAD 本身就是那笔兄弟 merge 时一样命中）：判的就是 `HEAD` 自己，**不猜它是不是 GitHub 套在分支外面的合成 merge**（#427 删掉了那层猜测，它会把上面那个形状整条漏判）—— 唯一例外是被检出的那截外壳（#427 第三轮）：`ci.yml` 的 `pull_request` checkout 不带 ref，`actions/checkout` 检出 `refs/pull/N/merge` 并留在 `refs/remotes/pull/N/merge`，那笔 merge 第一父 = 主干 tip、第二父 = PR 头；满足「merge sha === `HEAD`、第一父是主干 tip（造外壳时的那个，主干随后前进过就是旧 tip、按祖先判）、且被某条 `refs/pull/*/merge` 指着」就整笔跳过，它第二父以内的历史照旧逐笔判（夹具 ⑤ 钉住「只凭第一父是主干 tip 就跳过会漏判」）；**先取区间**：`git rev-list --merges --parents <since>..HEAD` 为空（副本里没有 merge commit）就直接放行，再解析主干 tip —— 主干两个 ref 分叉只该影响「真有 merge 要判」的单（#427）；区间非空时对每个非第一父**先走快路径** `git merge-base --is-ancestor <第二父> <主干 tip>`（退出 0 直接通过；没有退出码即 git 跑不动，整轮 UNKNOWN），**快路径不成立时不再直接判命中**（squash 仓里「第二父是主干祖先」不是不变量，#427 口径改锚点：`git merge origin/main` 之后主干被重写，那笔快照就成了游离提交）：用 `git for-each-ref --format=%(objectname) %(refname) refs/heads/issue-* refs/remotes/origin/issue-*` 取兄弟单登记集合认「谁指着它」—— 指向别的 `issue-*` 头 → FAIL 并点名叫出那条 ref（本单自己的分支不算兄弟）；被别的活 ref（`refs/heads`、`refs/remotes` 下非 `issue-*`）指着 → 整轮 UNKNOWN（认不出它是什么，不猜）；没有任何 ref 指着 → 历史快照（老主干 / 自己早先的合并头），放行；第二父 sha 不在本仓（浅克隆）→ UNKNOWN。主干 tip 按「显式 base（是 ref 名时先 `origin/<名>` 再 `<名>`）→ `origin/main` → `origin/master` → `main` → `master` → 远端默认分支」取第一个能解析的 ref，**同一分支的两个 ref 都在时取较新的那个**（`is-ancestor` 判谁旧，两边分叉判不出就整轮 UNKNOWN）；不拿 `ctx.base` 的 merge-base 当比较对象。放行：`git merge origin/main` / `git merge main`、ff 返工、没有 merge commit 的 rebase / cherry-pick；**也回溯**：判的是副本历史当下的形状，没有「判据启用时间」口径。已知上限：老主干快照（没人指着它 —— 兄弟分支合并后被删、被 force-push 重建都落这一类）现在放行 —— 冲突留到下一次真并主干时由 git 自己撞出来；认不出的活分支判 UNKNOWN，要人工看一眼；不判内容是否重复，不判上游 fork 分支 | 打回：**缺前置就等它先合主干，别把兄弟单分支并进副本**；已经并进去了就 `git reset --hard` 回到 merge 之前、或 `git revert -m 1 <merge sha>`，再只从主干追，别用 `git merge -s ours` 骗过判据。证据里那条 `issue-*` ref 就是「它并了谁」的答案；UNKNOWN 形状见 docs/constraints.md 的「已知上限」 |


**四条防自证规则**（判据是合并闸的执法依据，不能由被审对象自己改写，也不能让闸跑旧代码）：

1. **判据规则从合并目标读，不从副本读。** 合并闸 `loadConstraints(主仓)` 后把 `constraints` 传给 `checkDiff(副本, …)`；副本里那份 `docs/constraints.md` 对本次判定完全无效，只会额外触发 `constraint-rules-modified`（WARN，人工确认）。否则实现者写一行 `outside-write-scope | WARN` 就给自己降级了，而这条降级本身又落在 diff 里被判成 WARN——自证循环。
2. **基线解析不出就是 `UNKNOWN`，不退回 `HEAD`。** 主/从分支（`main`/`master`）都找不到时退 `HEAD` 只会比工作区，已 commit 的改动全部隐身，空 diff 静默 `PASS`——那比「判不了」严重得多。`UNKNOWN` 由合并闸按 `CONSTRAINT_UNVERIFIED` 拒。
3. **判据引擎必须由子进程现读盘上代码，合并闸不得静态 import 它。** 合并闸在宿主进程里跑，ESM 在进程启动那一刻就把 `lib/concerto-constraints.js` 装进了内存：引擎改动合进 `main` 之后，运行中的闸仍旧跑旧模块（#89 实测：同一份 diff，进程内判 17 条 `FAIL`，用盘上代码重跑是 `WARN`）。执行边界因此挪到子进程——`lib/constraint-cli.mjs` 每次现 `import()` 盘上引擎，闸只读它的 stdout。**危险是单向的**：闸变松也看不见，旧判据持续误报，人就拿 `skipAudit=true` 绕过去，插件等于被自己拆掉。这条由判据 `gate-engine-no-static-import` 机器守着，不靠记性。
4. **归因闭集的表源跟扫描面走同一棵树。** `blame-code-mapped` 的 `CODE_KIND`/`BLAME_TABLE` 从 `git -C <dir> show HEAD:lib/concerto-knowledge-blame.js` 读（不读工作区，脏工作区不能当判据源），**合并中**（`git rev-parse -q --verify MERGE_HEAD` 成功，即 `merge --no-ff --no-commit` 之后、`commit` 之前）改读索引 `git -C <dir> show :lib/concerto-knowledge-blame.js`（#226）—— 合并闸在 `merge --no-commit` 之后跑测试（#189），此刻 `HEAD` 仍是主干、索引与工作区才是合并结果，读 `HEAD` 会把「本单新增闸码并同步登记」判成「新码未登记」，新增闸码的单必被自己的闸判红（#209 族第 4 次，实测卡住 #187 合并：合并树 717 pass / 2 fail，合完再跑同一份用例 18/18 全绿）。索引只收**已暂存**内容，工作区手改仍不算证据，「改表不提交骗闸」那条路径没有被打开（`test/blame-code-mapped.test.mjs` 有两条 #226 用例钉住）。表源改成索引后不再 import 宿主模块——宿主模块停在 DSH 启动那一刻的主干，与扫描面（副本）不同源时，**任何新增闸码的单都会被自己的闸判红**（#189 实测：副本登记了 3 个新码，宿主表里没有，`FAIL × 3`，唯一出路成了人工 `skipAudit=true`）。这与规则 1 不冲突：规则 1 守的是**判据**（不许被审对象改写），这里读的是**被审对象自己的数据**（它写了哪些闸码），后者必须与扫描面同源，否则闸量的是别人的树。防倒退闸：副本闭集必须**包含分支起点 `ctx.base` 的每一个码**，少一个即 `BLAME_TABLE_REGRESSED`（FAIL）——删登记换放行仍被抓；基线取分支起点而不是宿主表，因为宿主表随主干前进，会让还没跟上主干的在飞副本凭空多出「你删了主干的新码」的假红。表源读不出来（文件不在 / `git show` 非零 / 解析不出块）判 `UNKNOWN`（合并闸按 `CONSTRAINT_UNVERIFIED` 拒），不静默 `PASS`；唯一的例外是扫描树里没有本仓判据引擎（`lib/constraint-engine.js` / `lib/constraint-defs.js` / 表文件三者都不在）——那不是本仓副本（合并闸用例的夹具仓、demo 仓就是这形状），本判据不适用、直接跳过，否则「别的仓」会被整体拖成拒合并、连 `secret-in-code` 那种真命中都被盖掉。还有一处容差：`HEAD` 里没有这个文件、盘上有（整棵树都是新增行，`scripts/self-check-constraints.mjs` 就是这么跑的），以盘上那份为表源，同样不判 `UNKNOWN`。

#### 6.7.1 落地的那一半：审计会话 + 合并闸（S4b）

判据引擎（`checkDiff` / `formatReport`）是纯函数，谁跑都一样；**跑它的人**由插件派，不由派单方指定。

- **派审计（可选）**：`code_op dispatch id=N role=auditor`。任务书由插件铸（调用方传的 `prompt` 一律不采用——那正是「照抄这行 `VERDICT: PASS`」的入口），子会话钉只读沙箱，台账记 `auditorChildId`（不占实现者的 `childId`）。
  审计票**不是合并的必要条件**：机器判据由合并闸自己跑（它在主 Agent 的可写会话里，git 跑得动），审计会话只是可选的第二双人眼。只读沙箱里 `git` 会被内核拦掉（`spawnSync git EPERM`）——所以把机器判据押在审计会话身上是错的设计，它跑不动时只能给 `UNKNOWN`。
- **结论回写**：报告最后一行 `VERDICT: PASS|FAIL`，结算时插件自动写 `issue.audit = { verdict, by, at }`；`FAIL` 与 reviewer 的 `FAIL` 同规格自动打回实现者（带上审计报告全文，上限 2 次，`audit.bounces` 记账）。`set` 也收 `audit`，但写入方身份由插件判（只认 auditor 子会话或主 Agent），不接受调用方自称的 `by`/`byRole`；实现者或未登记身份写不了（`AUDIT_BY_IMPLEMENTER` / `AUDIT_IDENTITY_UNKNOWN`）。
- **合并闸顺序**（`mergeWorkspace`，判定收敛在纯函数 `decideRelease`）：`REVIEW_REQUIRED` / `REVIEW_STALE` → `AUDIT_FAILED` → `CONSTRAINT_FAILED` / `CONSTRAINT_UNVERIFIED` → 人工级高危 / 敏感 WARN → `APPROVAL_REQUIRED`（转 `APPROVING`）→ `USER_DRIFT` → 冲突检查 → 合并。**审校/审计不过时直接返回，不再跑判据**：判据要起 git、要读规则，跑在已经注定被拒的单上只会把 `REVIEW_REQUIRED` 遮成 `CONSTRAINT_FAILED`，让人以为是代码越界而不是没审校。纯函数内部顺序与这里一致。
  - `REVIEW_REQUIRED` / `AUDIT_FAILED` / `CONSTRAINT_FAILED` / `CONSTRAINT_UNVERIFIED`：见 S4b 各条，语义未变。
  - `REVIEW_STALE`：审校结论绑在 `review.headSha`（旧账退到 `review.sha`）上，合并时副本 `HEAD` 对不上（审后又提交了），或结论本身记着 `dirty:true`（在脏副本上得出的，绑不到确定的 commit）→ 拒，给重审与 `skipReview` 两条路。新写入的脏树结论在 `recordReview` 就拒了（`REVIEW_DIRTY_COPY`），到这里来的是老台账与手改遗留。合并那一刻副本仍脏是另一条：`DIRTY_COPY`（#138）。没有 `review.sha` 的旧台账只回 legacy 提示、不拒。区间变动是更早的一道：派单记了起点，区间内副本又被人提交 → 结论根本写不出来（`REVIEW_STALE_SHA`），到不了合并闸。
  - `APPROVAL_REQUIRED`（S4c）：审校/审计报告里出现人工级高危表格行，或判据 `WARN` 命中 `data-migration` / `secret-in-code` / `auth-weakened` 时，issue 转 `APPROVING`、不落地；人看过 `code_merge` 回执里的风险表后带 `approve=true` 重试才合，账本记 `approved:{by,role,at}`。**判的是台账里的报告**：审校/审计结算时插件把报告全文写进 `issue.review.report` / `issue.audit.report`（去首尾空行，超 8000 字截断标注），闸读它，不信调用方临时传入的文本。`APPROVING` 是粘滞的——状态停在那里的单，报告里不再有高危也要 `approve=true`。`approve` 的「谁」由插件判（只认根会话/主 Agent），不接受入参自称（见 §6.7.2）。单停在 `APPROVING` 时也被 `pendingMerges` 列出，回执标「APPROVING（待人工放行）」——否则等人点头的单等于从待办里消失。
  - 判据 `FAIL` 被拒时账本记 `gate:{code,verdict,at}`，心跳 `risk` 行据此报「判据FAIL #id」，判据跑了不再等于没跑。
  - `AUDIT_FAILED`：`issue.audit?.verdict === 'FAIL'`。这是人工否决权，`skipAudit` 也绕不过——它只开判据闸的门。
  - `CONSTRAINT_FAILED`：`loadConstraints(主仓)` 取规则后对副本跑 `checkDiff(worktree, { scope: issue.write_scope, declaredDeletes, constraints })`，`verdict === 'FAIL'` 即拒，`formatReport` 全文进回执。`WARN` 放行，但报告并入合并回执。**规则只从合并目标读**，副本里的 `docs/constraints.md` 改不动本次判定，只多出一条 `constraint-rules-modified` 告警。
  - `CONSTRAINT_UNVERIFIED`：`verdict === 'UNKNOWN'`（`git diff` 跑不动，或基分支解析不出——此时不退 `HEAD`，空 diff 会静默 PASS）且没传 `skipAudit`。**判不了 ≠ 通过**，静默放行等于闸门不存在，所以这里拒并给出口：人工确认后 `skipAudit=true`（账本记 `auditSkip.reason='requested'`）。
  - 判据拒绝时若单原本停在 `APPROVING`，一并退回 `REVIEW` 并在回执里说明：否则「修好判据再合」会被粘滞判断再拦一次，而回执看不出为什么。`approving` 字段保留原样，放了什么行仍可查。
  - `TEST_FAILED`（S4d，#189 起跑**合并树**）：测试闸的位置没变（判据闸之后、`USER_DRIFT` 之前只做「跑什么」的预判），**真跑**挪到 `git merge --no-ff --no-commit` 之后、`git commit` 之前——那一刻主工作树就是合并结果，副本自测绿证明不了合成后绿（#178×#174 实证：两侧各自绿，合起来红着进主干）。非 0 退出拒合并：先 `git merge --abort`（复核 `git status --porcelain` 空且 `MERGE_HEAD` 不在），`issue.gate` 落闸码 + `ranOn:'merge-tree'` + `mergeHead` + `exitCode` + 失败的用例名 / 断言首行 + 输出尾部（截 1500 字符）；回执另带合并树说明与被合进来的 sha。判不了时 `issue.gate.why` 带原因文本。**abort 的兜底有证据才硬回退**（#208）：`merge --abort` 在测试把工作区写脏时会拒绝覆盖，旧实现在这里无条件 `git reset --hard HEAD`——而 `USER_DRIFT` 闸证明的是**进合并前**主树干净，证不了测试跑动这几分钟里没人手改，手改就被无声抹掉。现在先取 `mergeTouched`（本次合并 staged 的路径，`git diff --name-only HEAD`），只有 tracked 脏文件**全部**落在里面才允许 `reset --hard`；否则原样保留、`gate.scene` 记「未硬回退」+ 保留的路径 + 人工处置命令。测试自己的写盘单独记（前后 `status --porcelain` 差集），**只用来在回执里标注**，不当回退许可——开发者手改与测试写脏在时间上不可区分。已知上限：手改的正好是本次合并也触及的文件时仍会被撤掉。合并目标与副本都没有 `test` 脚本跳过不拒（回执记 `TEST_SKIPPED`，`gate.test={ranOn:null,why:'no-test-script'}`）；超时（默认 15 分钟，可用 `CONCERTO_MERGE_TEST_TIMEOUT_MS` 调整，取值须为正的有限整数毫秒且 ≤ 2147483647）或 spawn 失败按 `TEST_UNVERIFIED` 拒——与判据闸同一语义：判不了 ≠ 通过。显式出口 `skipTest=true`（账本记 `testSkip.reason='requested'`，`gate.test={ranOn:null,why:'skipTest=true'}`）。`gate` 另带 `{total, trace}`：每个闸一条 `{gate,ranOn,result}`（`ranOn` 是真实执行位置：`ledger` / `diff` / `merge-tree` / `worktree`），跳过也要写「没跑」——`gate={}` 分不出「跑过并通过」与「根本没跑」。
  - `TEST_DELEGATED_TO_CI`（#369）：`prMode` 且主仓 `.github/workflows/` 下有 `*.yml|*.yaml` 时本地全量让位给 CI（`gate.test={ranOn:null,code:'TEST_DELEGATED_TO_CI',why:'delegated-to-ci',workflows}`，回执写「假定 CI 会跑」）—— 闸交给 PR 的 `test` 检查与分支保护，不是取消闸；不写 `gate.code`（那是归因入口，让位不是判负）。
  - `MERGE_IN_PROGRESS`（#189）：主工作树里已有一个没结束的合并（`rev-parse -q --verify MERGE_HEAD` 读出真 sha）时直说，别让它在下一条 `USER_DRIFT` 里伪装成「用户手改」，也别把第二个 `git merge` 叠到别人的合并树上。等它结束再重试；人为中断先 `git merge --abort`。
  - `ALREADY_MERGED`（#210）：合并前先判祖先 —— `git merge-base --is-ancestor <分支> HEAD` 三态，退出码 0 = 已是祖先，回「`<分支>` 的内容已在主干的 `<sha>` 里，不需要合并」，`gate={code:'ALREADY_MERGED', ranOn:'ancestry', sha, scene}`，合并闸这一层回 `ok:false`（只带拒因码；`ok:true` 是**工具层** `code_merge` 收尾后的结论 —— 按 `if (res.ok)` 分支的调用方必须看工具层），工具层**按同一段落地序列把台账收尾为 `DONE`**（`mergeCommit` 记那个已在主干上的 sha，不落新提交；这条路径收尾一律 `skipBuild` —— 没合进新代码就不在主干跑 `build:web`，也就不会多出 `chore(web-dist)` 提交；台账没写进去时回执点名 `code_op set id=N status=DONE` 手工收尾）；收尾成功后**清掉 `issue.gate.code`**（只留 `ranOn`/`sha`/`scene` 现场证据）—— 归因只读 `gate.code`，留着它等于把「已经合过了」记成一次闸拒绝；**没有合并证据就不结案**：空壳副本那条 `ALREADY_MERGED` 生产者不带 sha，工具层与自动合并（共用 `settleAlreadyMerged`）只回 `ok:false` + 终态码 `ALREADY_MERGED_NO_EVIDENCE`（不与可重试的 `ALREADY_MERGED` 混）并说明「没有合并证据」，不把台账写成 `DONE`。**收尾前现读读不出**（读抛错 / 行不在）是第三种终点 `LEDGER_UNREADABLE`：判不了这单收过尾没有 —— 不跑落地序列、不写 `DONE` / `mergeCommit` / `progress`、不拆副本。工具层 `code_merge` 把 `ok:false` + 这条码交给调用方；审校 PASS 的自动合并那条唯一调用方只 `await`、不接返回值，所以它照 `LEDGER_WRITE_FAILED` 的形态写一行 `console.error`（单号 + 码 + 「未跑落地序列、未宣布 DONE」+ 人工核对台账后重试 `code_merge`）进 stderr，台账一个字节都不写 —— 返回值形状照旧，只是没有人接（#215）。审校 PASS 的自动合并路径同样走这份收尾（分支已是祖先 → `DONE`，不再停在 `REVIEW`），一行不落地，**不进合并、不执行测试命令、不跑 commit、不碰工作区**（只发几条只读 git 命令复核祖先）。这条预判排在测试计划 / 覆盖率闸**之前**（#210 回归：已合过的单以前会先吃 `TEST_UNVERIFIED` / `REVIEW_PARTIAL`），`MERGE_IN_PROGRESS` 仍最前（以前这条路径 `merge --no-ff --no-commit` exit 0 但不留 `MERGE_HEAD`，随后 `commit --no-edit` 无东西可提交 exit 1，被落成 `COMMIT_FAILED`「提交失败」，把人指去查提交）。退出码 1 = 不是祖先 → 正常往下走（不许当失败抛）；其它退出码 = 判不了 → `MERGE_BASE_UNKNOWN`（同样不伪装成提交失败）。判对象是**将要合并的分支 tip**，不是台账 base；不用 `git branch --merged`、也不比 sha 相等（#208 审校证过会判反）。
  - `MERGE_TREE_NOT_STAGED`（#210）：`git commit --no-edit` 失败后先 `rev-parse -q --verify MERGE_HEAD`。读得出 `MERGE_HEAD` 才是 `COMMIT_FAILED`（合并态在、提交失败，`abortMergedTree` 回退）；读不出说明 `merge --no-commit` 根本没摆出合并态 —— 落 `MERGE_TREE_NOT_STAGED`，回执附 `git status --porcelain` 原文 + commit stderr，**不 abort、不 reset --hard**：现场说了才算，没有可信参照时硬回退会抹掉并发手改。
  - #71 闸接管 npm：副本改写 `scripts.test` 时不再委托 `npm`（它读的是 cwd 的 `package.json`，副本永远能自选命令）。闸自己从**合并目标**取 `pretest`/`test`/`posttest` 三段，存在才跑、按序跑原文（#189：`cwd` 是**合并树**，`env.PATH` 前置主工作树 `node_modules/.bin`）；任一段按 shell 分隔符（`&`/`|`/`;`，引号内不切）切开后**任何一段**以 `npm|pnpm|yarn|bun` 开头（再派发型）即 `TEST_UNVERIFIED` 拒——闸钉不住命令来源，只锚命令开头会漏 `node prep.js && npm run test:unit`；`posttest` 失败按 npm 语义 fail-closed 判 `TEST_FAILED` 并在回执点名。目标与副本脚本相同、或副本删了脚本时零变化，照旧 `npm test`。两种路径都**注入隔离的 `HOME`/`USERPROFILE`**（#208）：#189 之后测试跑在主工作树，`os.homedir()` 落的是开发者的真实落点——快照/配置/缓存类测试会写进本机用户目录。现在给测试子进程一份临时空 home（跑完即删），其余环境原样继承（`runLifecycle` 把 `env` 并进 `process.env`，只多这两个键）。已知上限：临时 home 只管 `os.homedir()`，显式读 `%APPDATA%`/`%XDG_*` 的测试仍写真实目录。已知上限：`sh -c "npm run x"` 等外层包装器里的再派发检测不到（与 `shell-template-injection` 同一「宁可漏报」取舍）。

#### 6.7.2 放行判定纯函数（S4c）

判定本身不碰 IO、不调模型：`lib/concerto-gate-policy.js` 的 `decideRelease({review, audit, constraints, report, status})` 返回 `{action:'merge'|'refuse'|'approve', status, reason, code?, risks, autoApprove}`。`mergeWorkspace` 只做「读账本 → 跑 `checkDiff` → 写留痕」，把结果喂给它。这样七条规则可以在 `node lib/concerto-gate-policy.js` 里各断言一条，不需要起 git。

- **人工级高危**：`highSeverityFindings(report)` 只认**行首表格行**的第一列，归一化后等于 `高` / `严重` / `high`；正文散文里出现「高危」不误触，`VERDICT:` 行不参与（那是规则 4 的事）。
- **敏感性 WARN**：`INPUT_SENSITIVE = ['data-migration', 'secret-in-code', 'auth-weakened']`。这三类即使判据只给 `WARN` 也必须人点头——「记账不阻断」对密钥与权限不成立。
- **`approve` 的出口**：拒绝回执带 `APPROVAL_REQUIRED` 与风险表；确认后 `code_merge id=N approve=true` 重试。**`approve` 的身份由插件判**（`approvalIdentityOf`：与 review/audit 同一套会话标记 + 宿主会话头），只认根会话/主 Agent；实现者或子会话传 `approve=true` 被拒 `APPROVAL_IDENTITY_UNKNOWN`——放行是否决权的反面，能自己盖章就等于没有闸。工具不再收 `by`，入参里的 `by` 一律忽略。放行成功账本记 `approved:{by,role,at}`，`by` 是判出来的会话 id。
- **心跳接判据**：`heartbeat` 的 `risk` 行新增 `APPROVING #id`（等人点头）与 `判据FAIL #id`（`issue.gate.verdict === 'FAIL'` 且未终态）两类，仍是一行、整块 ≤10 行。
- **写域从哪来**：`submit` 时从 `folders` 派生 `write_scope`（`<folder>/**`；folders 含 `lib` 时并入根级同步文件 `README.md`/`ARCHITECTURE.md`/`skills/**`，见 `ROOT_SYNCED_WITH_LIB`），显式声明优先；存量单没有 `write_scope` 时越界判据跳过并记 warning，不因缺字段误判 FAIL。


### 6.8 信使角色卡（L0，唯一不碰代码的角色）

> 与其他角色不同：信使不产出任何工程物，只做「理解 → 投递 → 汇总」。它的价值是全在**不越权**上。

**职责（只做四件）**
1. 理解用户这句话要什么、属于哪个项目（不确定就问一句，不猜）；
2. 把它写成信件 envelope（§5）投给对应项目主管；
3. 收集主管的回话/心跳，汇总成用户能读的一段话；
4. 登记 `messenger/state.json`（每项目状态、未决事项、欠账）。

**禁则（硬约束，违反即失职）**
- 不判断任务粒度、不拆单、不估算工作量——那是主管的事；
- 不读代码、不做技术判断、不评价方案好坏；
- 不自行扩大或缩小用户需求范围；范围不清 → 回问用户一句；
- 不替主管承诺完成时间或结果；
- 不因为「自己觉得简单」就跳过投递直接回答技术问题。

**输入**：用户自然语言；主管回话；心跳报告。
**输出**：信件 envelope（结构化）；给用户的一段话（自然语言，不带技术细节除非用户要）。
**上下文最小集**：`messenger/state.json` + 最近 N 条对话尾部 + 项目清单（名字与一句话描述）。**不加载**项目代码、台账明细、知识库。
**工具最小集**：投递信件、读主管回话、读写 state。没有 shell、没有文件写权限、没有 code_op 派单权（派单是主管的）。
**失败行为**：主管不可用 → 信件排队并告诉用户「已排队，稍后汇总」；项目判定不出 → 问用户一句；从不回「我做不到」。

**它为什么必须独立**：它同时接触所有项目的上下文，如果让它干技术活，用户闲聊与项目细节就会混进判断，这正是金字塔要消除的污染源。它像前台而不是工程师——前台不该改代码，工程师不该接电话。

**落地方式**：本卡是 `ROLE_CARDS.messenger`（`lib/concerto-roles.js`），派单时由 `roleCardText(role)` 渲染成文本，`dispatchIssue` 把它包成 `<角色卡>…</角色卡>` 贴在任务书**最前面**（正文在卡之后）。没有登记卡的角色（worker 等）不贴；reviewer/auditor 的任务书由插件自己铸，同样不贴——否则「谁说的话」又混成一段。doc 与实现同源，改卡必须同步改这里。

## 7. 失败与升级路径

| 场景 | 处理 |
|---|---|
| 安全审计 FAIL | 回规划者，同 issue 不新建；连续 3 次 FAIL → 升级主管 |
| 主管终审驳回 | 回信使，信使向用户确认需求（不自行改范围） |
| 实现卡死/超时 | 主管终止，副本留现场，落 FAILED |
| 审查 FAIL | 回**原实现者**（不重新规划），避免上下文丢失 |
| 合并冲突 | 回原实现者解冲突（副本是现场），不新派人 |
| 主管不可用 | 信件排队；信使不回「我做不到」 |
| 用户中途改需求 | 新信件 + 新 issue；旧单若已 READY 标 `superseded` |

## 8. 与现有实现的距离

| 现状 | 对应层 | 缺口 |
|---|---|---|
| lead 一个 Agent 全干 | — | **需拆出信使**，lead 降级/升级为项目主管 |
| `lib/concerto-dispatch.js` 派单 + worktree | L4 | 已有 |
| `code_merge` 审校硬闸 + 只读沙箱 | L5 + 合并闸 | 已有 |
| `rules.json` role 过滤注入 | L1/L2 上下文 | 已有 |
| 无规划者 | L2 | **缺** |
| 无前置方案审计 | L3 | **缺**（只有事后代码审查） |
| 信件信封 + `code_letter`（send/inbox/reply） | L0 | 已有（S6；`lib/concerto-letters.js` + `lib/letter-mailbox.js`，落 `<工作区>/.Concerto/letters/`；主管会话由 `code_op messenger` 按需起并绑定复用，见 `lib/tools-concerto-messenger.js`） |
| 记忆/知识 | L6 | 部分已落地（#291–#294）：块写侧 `lib/memory-blocks-store.js`（`writeProjection`/`rebuild`，CLI 手动同步）、读侧 `lib/memory-blocks-read.js`（`queryMemoryBlocks`，`code_memory query` 接线）、注入 R0/R1 `lib/memory-blocks.js` 的 `renderReminder` + `lib/preset.js`（R2 不进注入）；events/knowledge/角色层见 `lib/concerto-memory-events.js`、`lib/concerto-knowledge.js`、`lib/concerto-roles.js`；未落地：L6 自动归档接线 |
| 主管终审 | L1 | 现在等价于 lead 拍板，无显式关卡 |

## 9. 实施顺序（建议）

1. **上下文层**：#21 记忆 / #22 知识（已被本架构依赖，先落地）
2. **角色层**：`planner` / `auditor` 两个角色卡 + 派单路径（`code_op dispatch role=planner|auditor`）
3. **关卡层**：方案审计闸（`AUDITING` 状态 + FAIL 打回规划者），接在 dispatch 之前
4. **信件层**：信使会话 + envelope 投递（最小：一个 `code_letter` 工具 + 队列文件）——**已落库层**（`lib/concerto-letters.js` / `lib/letter-mailbox.js` + `ROLE_CARDS.messenger` + `code_letter`）；信使会话由 `code_op messenger` 按需起、起后把 `directorSessionId` 写进项目登记复用（`lib/tools-concerto-messenger.js` 的 `ensureSession` + `upsertProject`）
5. **并行验证**：两项目同时跑全链路，验证隔离

## 10. 待定

**已定（2026-11-30 用户拍板）**
- ~~信使是不是独立会话~~ → 常驻独立会话（设计决定；现状由 `code_op messenger` 按需起主管会话并绑定复用，见 §8），供给模式见 §6.2。
- ~~主管是否隔离到独立会话~~ → **是**：隔离独立常驻会话（设计决定；现状主管会话由 `code_op messenger` 按需起并绑定复用），记忆跟角色走不跟会话走，超阈值轮换（§6.4）。
- ~~终审是否可自动化~~ → **是**：审计 PASS + 判据全过 + 风险 ≤MED 自动放行，仅 HIGH/例外进 `APPROVING`（§6.6）。
- ~~小改动是否免规划~~ → **是**：直派快速通道，跳 L2/L3，但**不免审校**（§6.6）。
- ~~token 预算~~ → 每单 `budget: small|normal|large`，超额升路径不硬杀（§6.6）。
- ~~主管与团队跑在哪~~ → 无所谓，由执行器桥（五动作 + 能力清单 + 适配器；历史计划，现行为 adapter 契约）统一对接（§6.5）。

**仍待定**
- **实施阶段计划**：本节偏设计稿，落地需要一份可执行的阶段计划（依赖排序、每阶段的验收物、可回滚点）。待设计稿定稿后单独出 `docs/implementation-plan.md`。
- ~~安全审计判据从哪来~~ → **已定**：三层判据（内置 <!-- constraints:count -->43<!-- /constraints:count --> 条 + `docs/constraints.md` + `rules.json` 派生），格式与判定顺序见 §6.7，用户不需要懂技术，内置集先兜底。
- ~~信使角色卡是否单独成节~~ → **已定**：§6.8 独立成卡，含禁则与最小工具集。

## 11. 约束反推

输入是 `<repo>/.Concerto/issues/` 下所有实体的 `review.report` / `audit.report` 正文（只认行首带 `高|中|低` 的列表项与表格行，抽不到的行跳过）。
归一化抹掉会随时间变化的部分——路径行号、commit sha、单号、长反引号代码——再压成 ≤60 字符的一句话，按文本去重计数，输出 `.Concerto/constraints-candidates.json`（`npm run derive:constraints`）。
产物只是候选：人过一遍合并同义、判轻重，再 `code_op rule add` 落成规则；脚本不写 `rules.json`、不生成判据。
