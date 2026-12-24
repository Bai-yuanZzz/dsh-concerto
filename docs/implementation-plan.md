# 实施阶段计划（记忆/知识 → 角色 → 关卡 → 桥 → 信件）

> **存档：以下 `path:line` 是当时那棵工作树上取的值，不保证在今日 main 上复现（本轮修复后行号已整体位移）。要核现状请按符号名 `grep -n`，不要按本文行号。**
>
> **文档状态（三态格式：已落地 / 已废弃 / 搁置）**：本文是**历史实施计划**，各节保留当时的计划口径；与当前实现的差异已在总览与 S5/S6 的「现状注」标出。
> - **已落地**：S1/S2/S3/S7/S7a/S7b；S5 执行器桥（实际只有 `lib/adapters/{dsh,cli,index}.js`、两种执行器，见 §S5）；S6 信件层（`code_letter`，见 §S6）。
> - **已废弃**：S5 历史计划里的五适配器方案与 `{name, caps, spawn, wait, interrupt, resume?, deliver?}` 契约（未按此落地）。
> - **搁置**：S4 中未落地部分（planner 角色层、`path: direct|standard|full`、自动放行等）与其余未批设计项。

> 配套 `docs/memory-architecture.md`（记忆知识定义）与 `docs/scheduling-architecture.md`（金字塔调度）。
> 原则：每个阶段独立可交付、可回滚，上阶段验收物是下阶段的输入。粒度按「能独立审校的一单」切，不按文件数切。
> 消费者前提（勿再漂移）：**主管（=lead=Agent）是记忆的主要读写者**；面板/用户只看主管编译后的状态；实现者/审校者只消费知识注入；信使只读自己的 state。

## 总览

| 阶段 | 主题 | 依赖 | 产出 | 回滚点 | 现状（2026-12-12 按 main `41e2c04` 复核） |
|---|---|---|---|---|---|
| S1 | 记忆层地基（#21） | — | events 写入 + 热冷下沉 + query 穿透 | 删 events/ 即回旧行为 | 已落（`lib/concerto-memory-events.js`） |
| S2 | 知识层（#22） | S1（同套落盘约定） | knowledge.json + 三处采集 + 派单注入 | 停注入即回旧行为 | 已落（`lib/concerto-knowledge.js`） |
| S3 | 角色层锚点 + 主管常驻会话 | S1 | `memory/roles/director/*` + 轮换注入 | 删 roles/ 退回会话内记忆 | 已落（`lib/concerto-roles.js`） |
| S4 | planner/auditor 角色 + 审计闸 | S2（知识注入）/ S3 | `AUDITING` 状态 + 三层判据 + 直派通道 | 状态机加回直连 | 已落（`lib/concerto-constraints.js`） |
| S5 | 执行器桥 adapters 化 | S4（派单路径要能换执行器） | 执行器契约（`start`/`wait`/`interrupt`/`resume?`）+ `caps` + 适配器 | 退回 `lib/executor.js` 单实现 | 已落（`lib/adapters/{dsh,cli,index}.js`，两种执行器：DSH 子会话 + 本机 CLI；五适配器与五动作契约是历史计划，未落地） |
| S6 | 信件层 + 信使锚点 | S4/S5 | `code_letter` + `messenger/state.json` | 信使不启用，lead 直接对话 | 已落（`lib/concerto-letters.js` / `lib/letter-mailbox.js`，工具名 `code_letter`，动作 send/inbox/reply；信使投递会话按需起并绑定复用） |
| S7 | 双项目并行 + 心跳 | 全部 | 定时心跳 + 隔离验证 | 关定时器 | 已落（`lib/concerto-heartbeat.js`） |
| S7a | 计划视图（前端数据接口） | S7b | `code_op plan action=view` 的 stages/lanes | 面板退回列表 | 已落（`code_op plan action=view`，`lib/concerto-plan.js` + `lib/tools-op.js` 的 `planOp`；面板未画） |
| S7b | 子会话进度上报 | S7 | `issue.progress` 三里程碑 | 不写 progress 即退化 | 已落（`lib/concerto-store.js` 的 `progress`，`lib/ops.js` 的 `set progress`） |

**S1/S2 可并行**（不同文件），S3 起串行。

---

## S1 记忆层地基（#21）

**做什么**
1. `lib/concerto-memory-events.js`：`appendEvent(root, {scope:'workspace'|'session', sid, ev})`，一行一 JSON，`summary` 硬截 120 字符；写用 `appendFileSync`（单行 ≤ PIPE_BUF 免锁）。
2. 结算钩子（现 `lib/index.js:288-304`）改：**只**追加事件 + 调 S2 的经验采集；移除 `appendSessionMemory`/`appendAgentMemory` 的 md 写法，删 `agents/` 与 `memory.md`（迁移脚本先把旧 8 条转事件）。**现状**：结算钩子已只追加 events，但 `lib/concerto-memory.js` 仍保留这些路径与函数（落在 `.Concerto/directors/<key>/memory.md` 与 `agents/<childId>.md`，见 `docs/memory-architecture.md` §5），未删除。
3. 热冷下沉：`rollEvents(root)` —— 进新月份把旧月份段挪 `archive/workspace-<yyyy-mm>.jsonl`；会话结束整份下沉；热层 > 200 条兜底下沉。
4. `code_memory` 工具扩展 `action: 'query'`，扫热 + 冷按时间倒序合并。**同一 API 供三方用**：主管开工读尾部（`since` 缺省=最近 3 条）、面板查、复盘翻旧账。
5. 主管轮换/新会话的注入钩子：`readRecentEvents(root, 3)` → 首条上下文「最近活动」。

**验收**
- 跑一次 `code_op` 结算 → `events/workspace.jsonl` 增一行，格式含 `{ts,role,issue,text,summary}`。
- 把一条事件时间改到上月再跑 `rollEvents` → 出现在 `archive/workspace-<上月>.jsonl`，热层不再有。
- `code_memory query{text:'merge'}` 能同时命中热层与冷层各一条。
- **主管视角**：新开会话时首条注入含「最近活动」3 行摘要，且不含原始报告全文（≤120 字符/条）。
- 旧 `memory.md` 8 条经迁移后，事件数 = 8（逐条对号）。

**回滚**：删除 `memory/events/`、恢复旧 `index.js` 结算钩子（git revert 单 commit 即可，无数据丢失——旧 md 未删或已归档副本）。

## S2 知识层（#22）

**做什么**
1. `lib/concerto-knowledge.js` 重写为 `memory/knowledge.json` 的唯一读写口：`add/merge/bump/archive/list`，写走「唯一 tmp + rename」，解析失败 `copyFileSync(.bad-<ts>)` 再降级。
2. 采集：扫三方报告（实现者/审校者/主管复盘）的 `- [经验] …` 行 → 同 issue+同 tags 范围内去重（Jaccard，阈值 0.8）→ 命中 `hits+1`，未命中新增；`source` 数组保来源。
3. tags：`folders` 末段派生 + 手写 `#tag` 覆盖，上限 5。
4. 注入：派单 promptPrefix 两段（「最近活动（事实）」尾部 3 条 +「相关经验（未必适用）」top-5），后者按 role×folders 过滤。

**验收**
- 手写一个含两行 `[经验]` 的报告模拟结算 → knowledge.json 增 2 条，tags 含派生值。
- 再写一条同义经验 → `hits` 变 1，条目不增。
- 派一单（role=worker, folders=['lib']）→ prompt 里两段分标题出现，经验段无 `web/` 专属条目。
- 坏 JSON：手动截断 knowledge.json → 出现 `.bad-<ts>` 备份且工具不抛错。
- **主管视角**：`code_memory action:'knowledge'` 能按 role/folders 列出条目，主管结单时据此判断是否已有同类经验（避免重复提炼）。

**回滚**：知识注入是 append 到 prompt，删注入代码即回旧 prompt（不影响台账）。

## S3 角色层锚点 + 主管常驻会话

**做什么**
1. `memory/roles/director/{state.md, decisions.md}` 读写（`lib/concerto-roles.js` 加 `readRoleState/writeRoleState`）。
2. 心跳写 state.md（§6.3 schedule 在 S7 接，这里先做手工触发 `code_role_heartbeat`）。
3. 轮换：会话超阈值（`usage > 0.7 * contextWindow` 或固定轮数）时，主管收尾写 state.md → 新会话首条注入 `{state.md, 台账 ≤30 行摘要, 未决清单}`。
4. 迁移：现有 `.Concerto/sessions/*` 的结算流水保留为历史，不再追加。

**验收**
- 手工触发心跳 → state.md 更新，含 delta/state/risk/next 四行。
- 模拟轮换（新开会话）→ 首条上下文中出现 state.md 全文 + 台账摘要，且不含旧会话的对话流水。
- 删除 state.md 后新会话仍能起（降级为只注入台账）——**不得因缺文件阻塞派单**。

**回滚**：删 `memory/roles/`，主管退回「会话内记忆 + 台账」模式。

## S4 planner/auditor 角色 + 审计闸

**做什么**
1. 两个角色卡（`lib/concerto-roles.js` 的 ROLES 加 `planner`/`auditor`），auditor 只读、产出 `VERDICT + 命中判据 id + 证据`。
2. 状态机加 `PLANNING`/`AUDITING`/`APPROVING`（台账 `status` 白名单同步）。（#256 曾删 `PLANNING`/`AUDITING`；#261 已还原为 8 值：两者保留但零写点，词表给外部写入立据，终态原因仍由 `closedReason` 承载，`APPROVING` 保留）
3. 三层判据：内置 13 条硬编码 + `<repo>/docs/constraints.md` 解析（表格）+ `rules.json` 派生；`constraints.template.md` 随插件提供。
4. 路径判定：`path: direct|standard|full` 写进 issue，direct 跳 L2/L3；审计可升不可降。
5. 自动放行：PASS + 风险 ≤MED → 直接 READY，不通知主管；HIGH/例外进 `APPROVING`。

**验收**
- direct 单：派单后无 planner 会话，直接进 RUNNING。
- standard 单：planner 出方案 → auditor PASS → 直接 READY（台账里看不到 APPROVING）。
- 制造一条越界写（方案声明 `lib/`，diff 改 `web/`）→ auditor 报 `outside-write-scope` FAIL，自动打回实现者，任务书里带这条判据命中项。
- 在 `constraints.md` 加一条硬约束 → 审计命中该 id。

**回滚**：状态机与派单路径都在 `concerto-dispatch.js`/`ops.js` 内，git revert 该 commit 回到「lead 直接派单」。

## S5 执行器桥 adapters 化

> **现状注（历史计划 vs 当前实现）**：历史计划原定抽五个适配器 `dsh-subagent` / `dsh-cli` / `cli-codex` / `cli-claude` / `bot`；实际以 `lib/adapters/` 下**三个源文件、两种执行器**落地：`dsh.js`（DSH 子 Agent）、`cli.js`（本机 CLI）、`index.js`（注册表：`ADAPTERS`、`resolveAdapter`、`capsFor`、`checkCaps`、`normalizeOutcome`）。那三个不存在的适配器不补空实现。适配器导出契约是 `name` / `caps` / `start` / `wait` / `interrupt` / `resume?`——不是旧计划里的 `{name, caps, spawn, wait, interrupt, resume?, deliver?}`，也没有「五动作」枚举；`caps` 是六个布尔能力位 `{tools, skills, sandbox, memory, persist, interrupt}`（`dsh.js` 全 true；`cli.js` 只有 `interrupt:true`）。

**做什么（历史计划）**
1. `lib/executor.js` 抽 `adapters/{dsh-subagent,dsh-cli,cli-codex,cli-claude,bot}.mjs`，每个导出 `{name, caps, spawn, wait, interrupt, resume?, deliver?}`。**实际落地**：`lib/adapters/{dsh,cli,index}.js`，契约见上方现状注。
2. `caps`：`{tools:[], skills:[], sandbox:'read-only'|'write', memory:'own'|'hosted', persist:bool, interrupt:bool}`。**实际落地**：布尔位 `{tools, skills, sandbox, memory, persist, interrupt}`（没有列表项，也没有 `'read-only'|'write'` 或 `'own'|'hosted'` 枚举）。
3. 派单前校验「任务书必需能力 ⊆ 适配器能力」：`lib/adapters/index.js` 的 `checkCaps(adapterName, required)`，缺项返回 `{ok:false, missing, code:'CAPS_MISSING'}`，未注册适配器返回 `CAPS_UNKNOWN_ADAPTER`。
4. `pinReadOnly`/审校身份铸造留在桥里，不泄漏给适配器。

**验收（按现状）**
- 现有 DSH 子会话路径经新桥跑通一单（回归：#11 的 reviewer 只读沙箱仍生效，写文件被内核拒）。
- 桥的自检：`lib/executor.js` 的 demo 自检里断言 `caps` 六项以及 `checkCaps` 的缺项 / 通过 / 未注册三种情形（`test/` 下没有适配器或 `checkCaps` 用例）。历史计划里的「`caps.skills:['apk-reverse']` 的单派给无 skills 的适配器 → 拒派并列出可用适配器」未按该形态实现（caps 是布尔位）。

**回滚**：保留旧 `executor.js` 导出不动。

## S6 信件层 + 信使锚点

> **现状注**：工具名 `code_letter`（现行唯一名），动作 `send` / `inbox` / `reply`；落盘 `<工作区根>/.Concerto/letters/`，来信一信一文件 `inbox/<safe-from>__<at-UTC紧凑>.json`（`lib/letter-mailbox.js`），`action=inbox` 读即归档到 `archive/` 并幂等追加 `archive.md`；`from`/`by` 由插件按会话身份判、不收调用方填写，`to` 缺省 `director`（`lib/concerto-letters.js`）。`code_op messenger` 投给项目主管时：先把正文落进收件方信箱（`sendLetter`），再经 `sessionController.prompt` 只发固定唤醒文本 `[Concerto] 你有来信。`（`LETTER_WAKE_TEXT`，与 watcher 来信唤醒同一句，不把正文拼进 user 消息）；项目未绑定主管会话或传 `new=true` 时用 `ensureSession` 按需起会话，并把 `directorSessionId` 写进 `projects.json` 绑定，之后复用该会话——既不是无条件常驻，也不是用完即弃（`lib/tools-concerto-messenger.js`）。子 Agent 不能调 `messenger` / `code_letter send|reply`（工具闸 `SUBAGENT_CROSS_SESSION_DENIED`，只走宿主结算回执）。

**做什么（历史计划，工具名按现名）**
1. `code_letter` 工具：`send` / `inbox` / `reply`（历史计划里的 `send/recv/ack` 与把信件放 `.Concerto/messenger/{inbox/,outbox/}` 的落盘未按该形态落地；现信件落 `.Concerto/letters/`，`.Concerto/messenger/state.json` 由心跳写）；信件 envelope 按 §5 双 schema（只放摘要）。
2. 信使角色卡（§6.8）落成 `lib/concerto-roles.js` 的 `messenger` 卡；工具最小集给 `code_letter`。
3. 主管回执 → 信使汇总 → 用户；risk 非空机械提示。
4. `memory.mode: own|hosted`（§6.2）开关读取，hosted 下禁角色自建文件。**未落地**（`lib/` 无此开关）。

**验收**
- 用户一句话 → 信件进 inbox → 主管处理后回执 → 信使汇总一句话（全程无 lead 介入）。
- 信使会话给它的工具清单里没有 shell/code_op/写文件（越权测试：让它写文件应失败）。
- 主管不可用时信件排队，信使回「已排队」。

**回滚**：不启用 messenger 会话，lead 仍直接对话（`code_letter` 保留不影响）。

## S7 双项目并行 + 心跳定时器

**做什么**
1. 心跳定时器（2h 可配）+ 事件强制（合并/FAIL/升级）。
2. 两项目同时跑全链，验证：台账互不串、知识按 repo 过滤、心跳各自独立。
3. 面板侧：改为「计划视图」，见下面 S7a（原「项目状态卡」一条作废——无设计且与 `ReposView` 重复）。

**验收**
- 两个项目各派一单并发运行，A 的 knowledge 不出现在 B 的 prompt。
- 心跳到点产出 ≤10 行报告；**当前唯一的消费方是 `code_state`**（末尾一行「最近一条心跳」）。主管轮换注入要等 S3 主管常驻会话落地时接（角色锚点那边走的是 `roles/director/state.md`，与 `messenger/state.json` 还没接上）。**信使不直接读心跳**（它只读自己的 `messenger/state.md`，心跳由主管转述）。
- 空闲期（无状态迁移）不出报告，只更新心跳时间戳。

**回滚**：`heartbeatMs: 0` 关定时器（显式；undefined/非数字仍取默认 2h，负数按 0 并 warn）。

### S7-心跳报告格式（定稿形状）

**触发**
- 定时：默认 2h（`config.heartbeatMs`），只对「有在飞单」或「上次报告后状态有变」的项目跑。
- 事件强制：合并成功/失败、任一审校 `FAIL`、有单进入 `APPROVING`、`capsWarnings` 非空——立即一次，不等定时。
- 空闲豁免：无状态迁移且距上次 <2h → 只更新 `lastHeartbeatAt`，不产报告、不占上下文。

**报告（≤10 行，纯文本，一行一件事）**

```
[心跳 12:00] dsh-agent-team-autonomy
在飞 2：#29 reviewer（progress: 已改 4 文件） · #30 worker（无进度 35m ⚠）
待合 1：#29
阻塞 0
完成 5：#25 #26 #27 #28 #24
risk 1：#30 无进度超 30m
```

- 括号里优先用 `issue.progress` 尾条（S7b 的产出）；没有进度就写「无进度 Nm」。
- 「完成」只列最近 5 条 `DONE` 的单号，不写标题，省行。
- `risk` 为空写 `risk 无`，不省略这一行——空也要显式说。

**risk 判据（全机器判，不猜、不解释）**

| # | 条件 | 为什么要报 |
|---|---|---|
| 1 | `RUNNING` 且 progress 尾条超 30m | 卡住或跑偏，结算永远不来 |
| 2 | `review.sha` ≠ 副本 HEAD | 合并前就会被 `REVIEW_STALE` 挡，提前让人知道 |
| 3 | `APPROVING` 超 1h 无人处置 | 自动化拿不准、等人拍板超时 |
| 4 | 约束判据 `FAIL` 未豁免 | 越界改动已经落盘 |
| 5 | `capsWarnings` 非空（只对在飞单：`RUNNING`/`REVIEW`/`APPROVING`） | 审校会话没被钉住，结论可信度降级；DONE/FAILED 再报就是永久噪声 |

**存放**：`messenger/state.json` 的 `heartbeats: [{at, repo, text}]`，保留最近 20 条；主管轮换时取最新一条注入。**不进** `knowledge.json`——心跳是流水不是经验。

**不做**：JSON 报告格式、结构化指标、趋势图、告警去重窗口（同一 risk 连续两次就重复报，接受）。

---

## S7a 计划视图（前端，用户方案 · 设计备忘）

**形态**：监视页加一个「视图档位」按钮，切换画布与底部区域的内容；不新增页面、不新增第二个画布。

- **按钮位置**：画布上方。三个档位——`主线` / `支线` / `项目树`。
- **画布区**：复用同一块画布区域（位置、尺寸、缩放/拖动交互层不动），**但主线与支线画什么形态未定，后续另行设计**——不预设沿用生长树。`项目树` = 现在的生长树；`主线` 与 `支线` 需要各自的表现形态（待设计）。
- **底部区**：复用现有「列表 + 报告」左右分栏（`.monbottom`）。档位决定内容：
  - `主线` → 阶段安排（每个阶段做什么、进行到哪、验收状态）
  - `支线` → 支线单明细（单号、标题、状态、所属线）
  - `项目树` → 现在的内容不变
- **现状**：`项目树` 已有；`主线计划` 与 `支线` 的画法未做（数据接口已落地：`code_op plan action=view`，`lib/concerto-plan.js`）。
- **数据缺口（已补）**：`issue.lane` / `issue.stage` 归一化在 `lib/concerto-intake.js:130`（规则住 `lib/concerto-plan.js` 的 `normalizeLane`/`normalizeStage`），`set` 的 `lane`/`stage` 走普通字段写入（`lib/ops.js:179`、`lib/tools-concerto-set.js:49-53`）；阶段**只**从本文件的 `## S…` 标题解析（`parseStageHeadings`，`lib/concerto-plan.js:43`），不落第二份结构化副本 —— 前端不解析 Markdown 这件事改由后端一次读出。

**不做**：独立计划文档体系（lanes.json / PLAN.md 派生快照）、进度条组件、只读渲染器。

### S7a-数据接口（形态无关，先定数据后定画法）

主线/支线画成什么样由用户后续设计，**接口先定死形状**，前端只负责把数据画出来；换形态不用改后端。

一次调用给三个档位全部数据（`code_op plan action=view`，只读）：

```js
{
  lanes: [                       // 支线档位用
    { id: 'main', title: '主线', open: 3, done: 12,
      issues: [{ id, title, status, lane, ageH, lastProgress }] }
  ],
  stages: [                      // 主线档位用
    { id: 'S7b', title: '子会话进度上报', state: 'doing', // todo|doing|done
      issues: [{ id, title, status }] }
  ],
  tree: { rounds: [...], issues: [...] }   // 项目树档位用：现有生长树数据，不变
}
```

- `lanes`：由 `issue.lane` 分组，未知 lane 归到 `main`；`lastProgress` 取 `issue.progress` 尾部一条。
- `stages`：解析本文件（`docs/implementation-plan.md`）的 `## S\d+[a-z]?` 标题得 `id/title`；`state` 由关联单推——有关联单 `RUNNING/REVIEW/APPROVING` → `doing`，全部 `DONE` 且有单 → `done`，否则 `todo`。**父阶段汇总子阶段**：纯父阶段（如 `S4`）把 `<id><小写字母>` 子阶段（`S4a`/`S4b`…）的关联单一起算进 `state` 与 `issues`，子阶段条目本身仍各自出现。
- 关联方式（按优先级）：`issue.stage` 字段 → 其次从 `issue.title` 开头抽 `S\d+[a-z]?`（如 "S7b 子会话进度上报…"）→ 都没有则不进任何阶段。
- `tree` 原样返回现有生长树数据，`项目树` 档位行为不变。

**验收**：`code_op plan action=view` 在本仓返回的 `stages` 含 S1…S7b 且 `S7b` 为 `doing`；`lanes` 的 open/done 数与台账一致；`tree.issues.length` 等于台账条数。

**开工顺序**：先做接口（只读、无 UI），再做三档按钮与画布。

---

## S7b 子会话进度上报 + 心跳（心跳的前置）

**为什么**：现在只有「结算才算一条记录」，而结算消息是软的——主管换会话、宿主重启、子会话卡住，都会让台账永远停在 `RUNNING` 且无人知道它跑到哪。心跳若没有进度来源，只能报「还 RUNNING」，等于没报。

**做什么**
1. `issue.progress = [{ at, text }]`，追加式，保留最近 20 条（`lib/concerto-store.js` 落盘、`lib/concerto-intake.js` 归一化）。
2. `code_op set id=N progress="..."` 只追加，不覆盖 `report`/`status` 等任何其它字段（`lib/ops.js:61` 定字段、`:179` 进 `set` 参数表，走独立分支）。
3. 任务书写死三个里程碑必须上报（只写进 worker/实现者任务书，reviewer/auditor 不写，避免污染）：
   - 开工：打算改哪些文件、走哪条路径
   - 第一个 commit：sha + 一句话
   - 进 REVIEW 前：自查结果 + 已知遗留
4. 心跳读 `progress` 尾部与 `status`，产出 ≤10 行报告；`progress` 为空且 `RUNNING` 超阈值 → 报「疑似卡住」。

**验收**
- 派一单，`progress` 至少 3 条且按时间递增；主动不发 `progress` 的单子心跳能报「无进度」。
- `set progress` 不影响同一次调用之外的任何字段（专门断言 `report`/`status`/`review` 不变）。

**回滚**：不写入 `progress` 即退化到现状；心跳忽略该字段。

---

## 风险与对策

| 风险 | 对策 |
|---|---|
| 结算时经验采集抛错阻断落账 | 采集全包 try/catch，失败只记日志（对齐 #17 「不挡落账」原则） |
| 热冷下沉写坏文件 | 下沉用「写新文件 → fsync → 删旧行」两步，优于就地重写 |
| 知识污染跨项目 | 注入按 repo 过滤，跨项目命中降权排序；条目强制带 `repos` |
| 审计误报卡住流程 | WARN 级不阻断；FAIL 可被主管一次性豁免（台账记 `waived:[id]`） |
| 桥的能力清单与实际不符 | 不做能力推断，清单手写 + 单测覆盖；不符时拒派而非静默降级 |
