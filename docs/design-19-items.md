# 19 项设计清单（逐项批准用）

> 状态：**2026-12-18 用户已裁定，19 项全部有结论、不再是未决**（第 4 项暂不做，第 10–15 项砍掉；逐项结论见各表「结论」列与文末「2026-12-18 用户裁定」段）。本清单是历史设计结论的存档，不代表已实施；下文 2026-12-17 及更早的「待批」文字为当时历史记录，原样保留。
> 来源：旧会话 `session-b0301012-e0c5-4714-bc84-49beb70ae787`（工作区 `--C-Users-White-Documents-deepseek-harness-default-workspace--`）turn 1069 的 `assistant/message` **seq 93418**，用户原始要求 m50978「将上面那些设计的内容整理成一张单子我逐个批」。清单交付后用户未批复（同会话 seq 93632 记「They haven't replied yet」），旧交接里的「编号体系已失传」是误记：编号体系就是下表 1–19 分三组。
> **核现状口径**：下文引用源码/文档时只给路径、不带行号（行号随代码树漂移）；核现状请按符号名或原句 `grep -n`。
> 档内证据：会话日志 `C:\Users\White\.dsh\sessions\--C-Users-White-Documents-deepseek-harness-default-workspace--\session-b0301012-e0c5-4714-bc84-49beb70ae787\session.v4.jsonl.zstd`；提取产物 `C:\Users\White\AppData\Local\Temp\design-19.txt`（3474 字符，逐字取自 seq 93418 的 text）；提取命令 `zstd.exe -d -c <日志> | Select-String -Pattern '19 项'` 定位后按 `"turn":1069` 过滤。落盘时间 2026-12-14 17:18 +08:00。

## 一、建议做（6 项）

| # | 事项 | 现状（实测） | 补它的实际代价 | 结论（截至 2026-12-18） |
|---|---|---|---|---|
| **1** | **文档说反了三处** | `docs/memory-architecture.md` 写「`memory.md`/`agents/` 已消失」；实际 `lib/concerto-memory.js` 还在算 `memory.md` 路径、还在写 `agents/<childId>.md`。`docs/memory-architecture.md`、`docs/scheduling-architecture.md`、`docs/session-per-repo.md` 标题仍写「设计稿，未实现」 | 10 分钟，改文字 | 已落地（#310 已纠正文档口径） |
| **2** | **删掉两个死状态** `PLANNING` / `AUDITING` —— **已过期（#261 裁定）：保留在册，本条只剩「文档别再说该删」** | 原写「全库无写入方、建议删」已被 #261 推翻：`lib/concerto-store.js` 仍 8 值、注释陈述「插件自己只写 READY/RUNNING/REVIEW/DONE/FAILED；PLANNING/AUDITING 无人写入」、断言「#261 还原 8 值」 | 小。保留在册 + 注释陈述事实；删状态这条路已被 #261 明确否掉，别再按旧结论批 | 已过期（#261 裁定：保留在册，不再建议删） |
| **3** | **`.github/ISSUE_TEMPLATE`** | 不存在。GitHub 上开单没有模板，正文格式全靠人记 | 5 分钟。收益直接：远端单和本地单的正文结构能对齐，`planSectionOf` 才有东西可判 | 已落地（#297） |
| **4** | **面板区分本地单 / 远端单** —— **事实过期：来源标识与绑定链已存在** | 原写「无来源标识、要加 `sourceKind`（0 处）」不成立：`issue.source`（`lib/index-child-end.js`、`lib/concerto-github-writeback.js`）、`githubNumber`/`remoteIssueId`/`repoId`（`lib/remote-store.js`、`lib/remote-sync.js`）、`linkRemote`（`lib/remote-store.js`）与 `lib/remote-outbox.js` 已构成绑定链；`sourceKind` 字段名仍 0 处 | 中。只剩「面板/列表如何展示来源」的 UI 选择，不改数据模型 | 暂不做（2026-12-18 用户裁定；数据层已存在，仅面板展示 UI 不做） |
| **5** | **`adapters/` 文档对齐** | `lib/adapters/` 实际只有 `cli.js` / `dsh.js` / `index.js`（两种执行器），文档写五种 | 10 分钟改文档。**不建议补那三种空实现**——没有第二个执行器要接，写了就是摆设 | 已落地（#310：文档对齐两种执行器） |
| **6** | **`docs/agent-bus.md` 定性** | 整篇是设计，零落地。跟 `code_letter`（已实现）职责重叠 | 10 分钟，二选一：删掉，或在开头写「已由 `code_letter`/`letters.jsonl` 取代」。**不建议实现** | 已定性（#310：已由 `code_letter` 承担，文档标注搁置与替代物） |

## 二、建议砍掉，永不实现（9 项）

| # | 事项 | 现状 | 为什么砍 | 结论（截至 2026-12-18） |
|---|---|---|---|---|
| **7** | **planner（L2）整层 + `code_op plan`** | `ROLE_CARDS` 只有 `messenger` 一个键（运行时打印确认）；`ops` 的 role 枚举只有 `worker`/`reviewer`/`auditor`；`code_op plan` **不存在**（`lib/ops.js` 里 `plan` 命中 0 次） | 主 Agent 现在已经承担 planner 的活：拆单、写 `## 怎么做`、派单、审不过就打回。加一层 planner 等于在主 Agent 和子会话之间再插一个模型调用，多一次上下文传递、多一处能编数据的地方。**除非要同时跑 5 个以上项目、主 Agent 一个人盯不过来** | 已有替代/不需要：L2 planner 层不实现；`code_op plan` 只读视图已落地（#267），与 planner 模型层无关 |
| **8** | `waived` 字段 | 0 处 | 判据豁免已有三条路：`constraint-self-allow.json`、`declaredDeletes`、`skipAudit`。再加一个 per-issue `waived` 等于给三条路各开一个后门 | 已有替代/不需要 |
| **9** | `issue.lane` | 2 处命中，但那是 `gate.mjs` 的并发车道，与文档里「issue 分组并行」无关 | 现在靠 `folders` 撞不撞来决定能不能并行，够用。真按 lane 分组得先有准确的写域，而写域本身还在出问题（见 #117/#118 的 scope 事故） | 已有替代：`issue.lane` 仅用于计划视图分组（#267 已落地）；不按 lane 分组并行，并行仍靠 `folders`/写域 |
| **10** | `budget`（每单 token/时间预算） | 0 处 | 单的价值不在省 token。真跑超了主 Agent 会看见，不需要开关 | 砍掉（2026-12-18 用户裁定）/不需要 |
| **11** | `path` 分级授权 | 未实现 | `write_scope` + 判据闸已经在管这件事，虽然它自己还有 bug（垃圾路径），但那是修不是重做 | 砍掉（2026-12-18 用户裁定）/不需要 |
| **12** | `memory.mode: hosted/perRole` | 0 处 | 记忆分层已经落到磁盘（`roles/*/state.md`、`sessions/*/memory.md`），再加一层 mode 开关是配置项通胀 | 砍掉（2026-12-18 用户裁定）/不需要 |
| **13** | `ensureRepoSession` / `docs/session-per-repo.md` | 函数 0 处，文档整篇未开工 | 「每仓库一个常驻会话」解决的是重复冷启动。实际用起来 `code_op messenger` 按需起一个就够，常驻会话在没人说话时纯烧钱 | 砍掉（2026-12-18 用户裁定）/不需要 |
| **14** | `decideForm` / `form_parts` / `serial` / `coordination` | 全部 0 处（`docs/forms-comparison.md` 的设计） | 这是「一单要不要再切成几单」的自动决策。人工判这个比模型判准，切错了代价还高 | 砍掉（2026-12-18 用户裁定）/不需要 |
| **15** | issue 父子单 `parentId` | 32 处命中，但**全在会话标记**（`lib/session-roles.js`），issue 上无父子关系 | 现有替代：`blocked_by` + 单号引用（#121 就写明了「#123 在改，别撞」）。真做父子单要连带改面板、判据、合并顺序 | 砍掉（2026-12-18 用户裁定）/不需要 |

## 三、只改文档，别写代码（4 项）

| # | 事项 | 处理方式 | 结论（截至 2026-12-18） |
|---|---|---|---|
| **16** | `docs/memory-architecture.md` / `scheduling-architecture.md` / `session-per-repo.md` / `agent-bus.md` 四份设计稿 | 各自开头加一行状态：**已落地**（列出落地在哪些文件）/ **已废弃**（替代物是什么）/ **搁置**（搁置原因）。不删——留着能解释历史决策 | 已落地（#310：四份设计稿均已补「已落地 / 已废弃 / 搁置」三态状态说明） |
| **17** | `code_mail` → 实际叫 `code_letter` | 文档统一改名，别留两个名字 | 已落地（#310：活文档已统一为 `code_letter`；上方历史表第 17 项原名保留作历史记录） |
| **18** | 信使「常驻会话」 | 文档改成「按需起，用完即弃」，与实际一致 | 已落地（#310 纠正：核实现行为「按需起主管会话并在项目登记里绑定复用」，`docs/implementation-plan.md` 已按此写明；不是用完即弃，也不是无条件常驻） |
| **19** | `docs/collaboration.md` 的 ff-only / 协作模式开关 | 文档里写了 `collabMode`/`ff-only`，代码 0 处。改成「目前靠人工守则，未做机器开关」——别让文档看起来像已经生效的硬闸 | 已落地（#310：标明现行 PR 模式 `code_op set prMode=true` + GitHub ruleset，`git pull --ff-only` 仅人工拉取方式；`collabMode` 全仓 0 处） |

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
| **2** | **已失效，需改判** | #261 明确裁定不许删 `PLANNING`/`AUDITING`；`lib/concerto-store.js` 仍是 8 值、断言标「#261 还原 8 值」、注释写「插件自己只写 READY/RUNNING/REVIEW/DONE/FAILED；PLANNING/AUDITING 无人写入」。正确表述变成「保留在册、注释陈述事实」，原文「建议删」与现状冲突。 |
| **7** | **事实过期、结论仍立** | `code_op plan` 现已存在：`lib/ops.js`（只读 `action=view`，返回 `{lanes, stages, tree}`）、`lib/concerto-plan.js`、`lib/tools-concerto.js` 接线、`docs/implementation-plan.md` 自记「数据接口已落地」。这是 #267 的计划视图，不是当年要砍的 planner 模型层；planner 层仍无，主 Agent 仍承担拆单。故「不加 planner 层」结论不变，但「`code_op plan` 不存在、`lib/ops.js` 命中 0 次」这句已不成立。 |
| **9** | **事实过期，需重新表述** | `issue.lane` 已被 #267 落地：`lib/concerto-intake.js` 的 `normalizeLane(src.lane)`、`lib/tools-concerto-set.js`、`lib/concerto-plan.js`，并有 `normalizeIssue` 断言；lane 现在只用于计划视图分组，并行决策仍靠 `folders`/写域（默认并行分叉）。原文「2 处命中且是 gate.mjs 并发车道」已不成立；「砍掉按 lane 分组的并行」要按新语义重说，别照抄。 |
| **1** | 部分消化 | `docs/memory-architecture.md` 标题已改「设计稿 · S1/S2/S3 已落地」+ 另有状态说明；`docs/session-per-repo.md` 有「状态：A/B 档未实现（2026-12-12 按 main 复核）」；`docs/handoff-triage.md` 把「memory-architecture 指错文件」结案为「已不成立，无需修」。残留：`docs/scheduling-architecture.md` 标题仍「设计稿，未实现」、文内仍「记忆/知识 L6 设计稿已出，未实现」。 |
| **16** | 部分消化、非本条格式 | memory-architecture / session-per-repo 各自在后续单里加了状态行；scheduling-architecture 与 agent-bus 未加；四份稿没有统一「已落地 / 已废弃 / 搁置 + 替代物」的三态格式。本条仍待批。 |
| **17** | 仍有效 | `code_mail` 残留在 `docs/implementation-plan.md` 多处，只有一处括号注了「工具名 `code_letter`」，未统一改名。 |
| **19** | 部分消化 | `collabMode` 全仓现已 0 处（只在清单自己里出现）；`ff-only` 在 `docs/collaboration.md` 仍是 PR 同步流程描述，`docs/collaboration-review.md` 明确 ff-only 对本地 main 只读无保证、也证明不了已落地。口径仍未改成「靠人工守则，未做机器开关」。 |
| **3 / 4 / 5 / 6** | 仍待批 | `.github/ISSUE_TEMPLATE` 只在 `docs/collaboration.md` 被引用、目录未建；`sourceKind` 全仓 0 处（只清单自己）；adapters 五种与 agent-bus 定性未见处理。 |
| **8 / 10 / 11 / 12 / 13 / 14 / 15** | 结论未变 | 后续没引入 `waived`、`budget`、path 分级授权、`memory.mode`、`ensureRepoSession`、`decideForm` 系、issue `parentId`，仍按「建议砍」归档即可；用户尚未批准任何编号，这些是待批条目，不是既成决定。 |

### 边界
- #287 改名改的是协议名/包名/状态目录（`.coordinate` → `.Concerto`），`lib/*.js` 文件名未变，故上面各条的符号名结论不受影响；仅凡引用 `.coordinate/...` 路径的原文口径（如 `docs/implementation-plan.md` 里的引用）按新目录名读，不改变任何编号的结论。
- #288 设计会话未见内容，未计入消化判断；#279/#280/#285/#286 与 19 项无直接对应（规则注入分档、来信去重、前缀定稿），不把任何编号算作被它们消化。
- 用户尚未批准任何编号；本次只核对，未开单、未改文件、未自行判定哪些该做。转述时把「2 已失效 / 7·9 事实过期 / 1·16·19 部分消化」与「其余仍待批」分开说，避免按过期事实批编号。

### 2026-12-15 用户裁定（改正）
- **真实网络请求纪律不属于本仓**：它是别的插件的约束，已从台账 `user-decisions` 整条删除，本仓不再把它当欠账或纪律挂账。
- **2、4 为过期内容**：2 按 #261 改判为「保留在册、不再建议删」；4 按现场改判为「来源标识与绑定链已存在（`issue.source`/`githubNumber`/`remoteIssueId`/`repoId` + `linkRemote`/`remote-store`），`sourceKind` 字段名 0 处，只剩面板展示待批」。

### 2026-12-17 复核（#310 文档整理）

> 本节只追加复核记录，不改写上面的历史段。

- **3 已落地（#297）**：`.github/ISSUE_TEMPLATE/` 已有 `bug.yml` / `feature.yml` / `docs.yml` 三表单（各自顶层 `labels` 为 `["status:ready"]`）+ `config.yml`（仅 `blank_issues_enabled: false`，关闭空 issue），另有 `.github/workflows/claim.yml`（`/claim`、`/unclaim` 机器人）、`.github/pull_request_template.md`、`CODEOWNERS` 与 `docs/github-workflow.md`；核实：目录在场，changelog.d 的 297 条记有落地内容。
- **7 事实已过期**：`code_op plan` 已存在，为**只读视图**——`lib/ops.js` 注册 `plan`（`action` 仅 `view`），`lib/tools-op.js` 的 `planOp` 返回 `{ok, text, data}`，其中 `data` 是 `planOf` 产物 `{lanes, stages, tree}`，`lib/concerto-plan.js` 负责分组；L2 planner 模型/角色卡仍未落地（`lib/concerto-roles.js` 的 `ROLE_CARDS` 目前只有 `messenger` 一张）。
- **9 部分事实过期**：`issue.lane` 已落地——`lib/concerto-intake.js` 的 `normalizeIssue` 用 `lib/concerto-plan.js` 的 `normalizeLane`/`normalizeStage` 归一（`lib/ops.js` 提供 `lane`/`stage` 参数）；lane 仅用于计划视图分组，并行决策仍靠 `folders`/写域（默认并行分叉），不是自动并行车道。
- **4 数据层已存在，只剩面板 UI**：来源标识与绑定链已在 `issue.source`、`githubNumber`/`remoteIssueId`/`repoId`（`lib/index-child-end.js`、`lib/remote-store.js`、`lib/remote-sync.js`、`lib/concerto-github-writeback.js`）+ `linkRemote`；web 端检索不到 `githubNumber`/`remoteIssueId`/`sourceKind` 的展示 → 面板区分 UI 未做，仍待批。
- **本批文档整理由 #310 处理 1 / 5 / 6 / 16 / 17 / 18 / 19**：四份设计稿（`docs/memory-architecture.md`、`docs/scheduling-architecture.md`、`docs/session-per-repo.md`、`docs/agent-bus.md`）开头统一为「已落地 / 已废弃 / 搁置」三态说明 + 落地文件或替代物；`docs/implementation-plan.md` 同步 S5 执行器桥（实为 `lib/adapters/{dsh,cli,index}.js` 两种执行器，不是五种）与 S6 信件层（`code_letter` 落 `<工作区根>/.Concerto/letters/`，`code_op messenger` 按需起主管会话并绑定复用——不是用完即弃，也不是无条件常驻；旧表 18 写的「按需起，用完即弃」按此纠正）；`docs/collaboration.md` 标明现行是 PR 模式 `code_op set prMode=true` + GitHub ruleset（只许 squash、linear history、required check `test`、strict 分支最新），`git pull --ff-only` 只是人工拉取方式、不是自动合入机制，`collabMode` 全仓 0 处未实现；现行唯一工具名是 `code_letter`，活文档（如 `docs/implementation-plan.md`）已统一改名，上面历史表第 17 项保留旧名 `code_mail` 作为当时原文、不改写。
- **其余功能项仍待用户批准**：4 的面板 UI、10–15 等未获批准，保持「待批 / 建议砍」；本次只做文档口径整理，不替用户批准或砍掉任何编号。

## 2026-12-18 用户裁定（全部 19 项结项）

> 本节只追加裁定记录，不改写上面的历史段；此前各段中的「待批」「仍待用户批准」是当时口径，原样保留。

- **第 4 项（面板区分本地单 / 远端单，展示来源）**：**暂不做（用户裁定）**——重心不在前端 UI；数据层来源标识与绑定链已在，本轮不动面板。
- **第 10–15 项**：**砍掉（用户裁定）/不需要**——`budget`（#10）、`path` 分级授权（#11）、`memory.mode`（#12）、`ensureRepoSession`（#13）、`decideForm` / `form_parts` / `serial` / `coordination`（#14）、issue 父子单 `parentId`（#15）全部不实现，各自已有替代或不需要。
- **其余项**：保持上表结论——已落地（#1/#3/#5/#16/#17/#18/#19，见 #297/#310 等）、已过期（#2 按 #261 保留在册）、已有替代或已定性（#6 由 `code_letter` 承担；#7–#9 对应 L2 planner 层不加、`waived` 不需要、`issue.lane` 仅作计划视图分组）。本轮不改代码、不引入新功能设计。
- **结项口径**：19 项至此**全部有结论，不再是未决**；后续若要重启某项，按新需求另开单，不沿用本清单的「待批」状态。
