# 19 项设计清单（逐项批准用）

> 行号按本单提交 `eeb43d9` 取

> 状态：**待用户按编号批准**。回复编号即可（如「做 1、2、5；3 砍掉」）。本清单是历史设计结论的存档，不代表已实施。
> 来源：旧会话 `session-b0301012-e0c5-4714-bc84-49beb70ae787`（工作区 `--C-Users-White-Documents-deepseek-harness-default-workspace--`）turn 1069 的 `assistant/message` **seq 93418**，用户原始要求 m50978「将上面那些设计的内容整理成一张单子我逐个批」。清单交付后用户未批复（同会话 seq 93632 记「They haven't replied yet」），旧交接里的「编号体系已失传」是误记：编号体系就是下表 1–19 分三组。
> **行号口径**：下文每个 `path:line` 都按 turn 1069 当时那棵工作树取（约 2026-12-07），今日 main 已整体位移；核现状请按符号名 `grep -n`，不要按本文行号。
> 档内证据：会话日志 `C:\Users\White\.dsh\sessions\--C-Users-White-Documents-deepseek-harness-default-workspace--\session-b0301012-e0c5-4714-bc84-49beb70ae787\session.v4.jsonl.zstd`；提取产物 `C:\Users\White\AppData\Local\Temp\design-19.txt`（3474 字符，逐字取自 seq 93418 的 text）；提取命令 `zstd.exe -d -c <日志> | Select-String -Pattern '19 项'` 定位后按 `"turn":1069` 过滤。落盘时间 2026-12-14 17:18 +08:00。

## 一、建议做（6 项）

| # | 事项 | 现状（实测） | 补它的实际代价 |
|---|---|---|---|
| **1** | **文档说反了三处** | `docs/memory-architecture.md:70` 写「`memory.md`/`agents/` 已消失」；实际 `lib/studio-memory.js:93` 还在算 `memory.md` 路径、`:124` 还在写 `agents/<childId>.md`。`docs/memory-architecture.md:1`、`docs/scheduling-architecture.md:1`、`docs/session-per-repo.md:1` 标题仍写「设计稿，未实现」 | 10 分钟，改文字 |
| **2** | **删掉两个死状态** `PLANNING` / `AUDITING` —— **已过期（#261 裁定）：保留在册，本条只剩「文档别再说该删」** | 原写「全库无写入方、建议删」已被 #261 推翻：`lib/studio-store.js:58` 仍 8 值、`:51` 注释陈述「插件自己只写 READY/RUNNING/REVIEW/DONE/FAILED；PLANNING/AUDITING 无人写入」、`:898-900` 断言「#261 还原 8 值」 | 小。保留在册 + 注释陈述事实；删状态这条路已被 #261 明确否掉，别再按旧结论批 |
| **3** | **`.github/ISSUE_TEMPLATE`** | 不存在。GitHub 上开单没有模板，正文格式全靠人记 | 5 分钟。收益直接：远端单和本地单的正文结构能对齐，`planSectionOf` 才有东西可判 |
| **4** | **面板区分本地单 / 远端单** —— **事实过期：来源标识与绑定链已存在** | 原写「无来源标识、要加 `sourceKind`（0 处）」不成立：`issue.source`（`lib/index-child-end.js:412`、`lib/studio-github-writeback.js:68-75`）、`githubNumber`/`remoteIssueId`/`repoId`（`lib/remote-store.js:158-159`、`lib/remote-sync.js:19-70`）、`linkRemote`（`lib/remote-store.js:236`）与 `lib/remote-outbox.js` 已构成绑定链；`sourceKind` 字段名仍 0 处 | 中。只剩「面板/列表如何展示来源」的 UI 选择，不改数据模型 |
| **5** | **`adapters/` 文档对齐** | `lib/adapters/` 实际只有 `cli.js` / `dsh.js` / `index.js`（两种执行器），文档写五种 | 10 分钟改文档。**不建议补那三种空实现**——没有第二个执行器要接，写了就是摆设 |
| **6** | **`docs/agent-bus.md` 定性** | 整篇是设计，零落地。跟 `code_letter`（已实现）职责重叠 | 10 分钟，二选一：删掉，或在开头写「已由 `code_letter`/`letters.jsonl` 取代」。**不建议实现** |

## 二、建议砍掉，永不实现（9 项）

| # | 事项 | 现状 | 为什么砍 |
|---|---|---|---|
| **7** | **planner（L2）整层 + `code_op plan`** | `ROLE_CARDS` 只有 `messenger` 一个键（运行时打印确认）；`ops` 的 role 枚举只有 `worker`/`reviewer`/`auditor`；`code_op plan` **不存在**（`lib/ops.js` 里 `plan` 命中 0 次） | 主 Agent 现在已经承担 planner 的活：拆单、写 `## 怎么做`、派单、审不过就打回。加一层 planner 等于在主 Agent 和子会话之间再插一个模型调用，多一次上下文传递、多一处能编数据的地方。**除非要同时跑 5 个以上项目、主 Agent 一个人盯不过来** |
| **8** | `waived` 字段 | 0 处 | 判据豁免已有三条路：`constraint-self-allow.json`、`declaredDeletes`、`skipAudit`。再加一个 per-issue `waived` 等于给三条路各开一个后门 |
| **9** | `issue.lane` | 2 处命中，但那是 `gate.mjs` 的并发车道，与文档里「issue 分组并行」无关 | 现在靠 `folders` 撞不撞来决定能不能并行，够用。真按 lane 分组得先有准确的写域，而写域本身还在出问题（见 #117/#118 的 scope 事故） |
| **10** | `budget`（每单 token/时间预算） | 0 处 | 单的价值不在省 token。真跑超了主 Agent 会看见，不需要开关 |
| **11** | `path` 分级授权 | 未实现 | `write_scope` + 判据闸已经在管这件事，虽然它自己还有 bug（垃圾路径），但那是修不是重做 |
| **12** | `memory.mode: hosted/perRole` | 0 处 | 记忆分层已经落到磁盘（`roles/*/state.md`、`sessions/*/memory.md`），再加一层 mode 开关是配置项通胀 |
| **13** | `ensureRepoSession` / `docs/session-per-repo.md` | 函数 0 处，文档整篇未开工 | 「每仓库一个常驻会话」解决的是重复冷启动。实际用起来 `code_op messenger` 按需起一个就够，常驻会话在没人说话时纯烧钱 |
| **14** | `decideForm` / `form_parts` / `serial` / `coordination` | 全部 0 处（`docs/forms-comparison.md` 的设计） | 这是「一单要不要再切成几单」的自动决策。人工判这个比模型判准，切错了代价还高 |
| **15** | issue 父子单 `parentId` | 32 处命中，但**全在会话标记**（`lib/session-roles.js:106`），issue 上无父子关系 | 现有替代：`blocked_by` + 单号引用（#121 就写明了「#123 在改，别撞」）。真做父子单要连带改面板、判据、合并顺序 |

## 三、只改文档，别写代码（4 项）

| # | 事项 | 处理方式 |
|---|---|---|
| **16** | `docs/memory-architecture.md` / `scheduling-architecture.md` / `session-per-repo.md` / `agent-bus.md` 四份设计稿 | 各自开头加一行状态：**已落地**（列出落地在哪些文件）/ **已废弃**（替代物是什么）/ **搁置**（搁置原因）。不删——留着能解释历史决策 |
| **17** | `code_mail` → 实际叫 `code_letter` | 文档统一改名，别留两个名字 |
| **18** | 信使「常驻会话」 | 文档改成「按需起，用完即弃」，与实际一致 |
| **19** | `docs/collaboration.md` 的 ff-only / 协作模式开关 | 文档里写了 `collabMode`/`ff-only`，代码 0 处。改成「目前靠人工守则，未做机器开关」——别让文档看起来像已经生效的硬闸 |

## 排序建议（原文）

真要做，就 **1 → 2 → 3**（都是半小时内的活，且立刻减少认知负担）；**4** 单独排，它要动前端；**5/6/16/17/18/19** 一次性扫完。

**7（planner 层）单独说清楚**：全部 19 项里只有它和 #4 是「真功能」，其余要么是文档债、要么是劝你别做的。它值不值得做，取决于后面是不是要同时开好几个项目——如果是，再单聊它的形态；如果就现在这样主 Agent 一个人盯，加了它只是让主 Agent 多写一份计划文档给另一个模型读。

## 设计会话复核（2026-12-14 18:34 +08:00）

来源：跨会话投递回信，头标 `[来源:会话Agent main/session-b0301012-e0c5-4714-bc84-49beb70ae787]`（非用户本人输入）。只读核对，未开单、未改文件；读本文档全文 + 按符号名 `grep -n` 取现场，不按本档上半部分的旧行号。

### 与原单一致性
- 问 1：编号 1–19 与三组划分一致，无遗漏、无错位、无编号记错；「编号体系已失传」确属误记；3474 字符与 turn 1069 seq 93418 的上下文口径对得上。
- 问 2：各条「现状（实测）/ 代价 / 为什么砍」与末尾排序建议逐字对：`1→2→3` 半小时内清掉、`4` 单独排（要动前端）、`5/6/16/17/18/19` 一次性扫完、`7 与 4 才是真功能`、`7 值不值得做取决于是否同时开 5 个以上项目`。

### 逐条消化判定（按今日 main 现场）
| # | 判定 | 现场证据 |
|---|---|---|
| **2** | **已失效，需改判** | #261 明确裁定不许删 `PLANNING`/`AUDITING`；`lib/studio-store.js:58` 仍是 8 值、`:898-900` 断言标「#261 还原 8 值」、`:51` 注释写「插件自己只写 READY/RUNNING/REVIEW/DONE/FAILED；PLANNING/AUDITING 无人写入」。正确表述变成「保留在册、注释陈述事实」，原文「建议删」与现状冲突。 |
| **7** | **事实过期、结论仍立** | `code_op plan` 现已存在：`lib/ops.js:172`（只读 `action=view`，返回 `{lanes, stages, tree}`）、`lib/studio-plan.js`、`lib/tools-studio.js:153` 接线、`docs/implementation-plan.md:186` 自记「数据接口已落地」。这是 #267 的计划视图，不是当年要砍的 planner 模型层；planner 层仍无，主 Agent 仍承担拆单。故「不加 planner 层」结论不变，但「`code_op plan` 不存在、`lib/ops.js` 命中 0 次」这句已不成立。 |
| **9** | **事实过期，需重新表述** | `issue.lane` 已被 #267 落地：`lib/studio-intake.js:209` 的 `normalizeLane(src.lane)`、`lib/tools-studio-set.js:49`、`lib/studio-plan.js:80`，并有 `normalizeIssue` 断言；lane 现在只用于计划视图分组，并行决策仍靠 `folders`/写域（默认并行分叉）。原文「2 处命中且是 gate.mjs 并发车道」已不成立；「砍掉按 lane 分组的并行」要按新语义重说，别照抄。 |
| **1** | 部分消化 | `docs/memory-architecture.md:1` 已改「设计稿 · S1/S2/S3 已落地」+ `:7` 状态说明；`docs/session-per-repo.md:5` 有「状态：A/B 档未实现（2026-12-12 按 main 复核）」；`docs/handoff-triage.md:91` 把「memory-architecture 指错文件」结案为「已不成立，无需修」。残留：`docs/scheduling-architecture.md:1` 仍「设计稿，未实现」、`:536` 仍「记忆/知识 L6 设计稿已出，未实现」。 |
| **16** | 部分消化、非本条格式 | memory-architecture / session-per-repo 各自在后续单里加了状态行；scheduling-architecture 与 agent-bus 未加；四份稿没有统一「已落地 / 已废弃 / 搁置 + 替代物」的三态格式。本条仍待批。 |
| **17** | 仍有效 | `code_mail` 残留在 `docs/implementation-plan.md:18`、`:112`、`:113`、`:122`，只有 `:18` 括号注了「工具名 `code_letter`」，未统一改名。 |
| **19** | 部分消化 | `collabMode` 全仓现已 0 处（只在清单自己里出现）；`ff-only` 在 `docs/collaboration.md:232`、`:241`、`:332` 仍是 PR 同步流程描述，`docs/collaboration-review.md:42` 明确 ff-only 对本地 main 只读无保证、也证明不了已落地。口径仍未改成「靠人工守则，未做机器开关」。 |
| **3 / 4 / 5 / 6** | 仍待批 | `.github/ISSUE_TEMPLATE` 只在 `docs/collaboration.md:122` 被引用、目录未建；`sourceKind` 全仓 0 处（只清单自己）；adapters 五种与 agent-bus 定性未见处理。 |
| **8 / 10 / 11 / 12 / 13 / 14 / 15** | 结论未变 | 后续没引入 `waived`、`budget`、path 分级授权、`memory.mode`、`ensureRepoSession`、`decideForm` 系、issue `parentId`，仍按「建议砍」归档即可；用户尚未批准任何编号，这些是待批条目，不是既成决定。 |

### 边界
- #287 改名改的是协议名/包名/状态目录（`.coordinate` → `.Concerto`），`lib/*.js` 文件名未变，故上面各条的符号名结论不受影响；仅凡引用 `.coordinate/...` 路径的原文口径（如 `docs/implementation-plan.md:112`）按新目录名读，不改变任何编号的结论。
- #288 设计会话未见内容，未计入消化判断；#279/#280/#285/#286 与 19 项无直接对应（规则注入分档、来信去重、前缀定稿），不把任何编号算作被它们消化。
- 用户尚未批准任何编号；本次只核对，未开单、未改文件、未自行判定哪些该做。转述时把「2 已失效 / 7·9 事实过期 / 1·16·19 部分消化」与「其余仍待批」分开说，避免按过期事实批编号。

### 2026-12-15 用户裁定（改正）
- **真实网络请求纪律不属于本仓**：它是别的插件的约束，已从台账 `user-decisions` 整条删除，本仓不再把它当欠账或纪律挂账。
- **2、4 为过期内容**：2 按 #261 改判为「保留在册、不再建议删」；4 按现场改判为「来源标识与绑定链已存在（`issue.source`/`githubNumber`/`remoteIssueId`/`repoId` + `linkRemote`/`remote-store`），`sourceKind` 字段名 0 处，只剩面板展示待批」。
