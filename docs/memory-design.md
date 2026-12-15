# 记忆与交班设计

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。

一句话：插件服务的是「**一个 Bot = 一个项目主管**」，它的记忆不是知识库，是**作战地图 + 交班卡**；主管换会话时能不能接上，取决于「写」和「换」的先后。

## 一、拓扑与归属

- 默认用法：一个 Bot 主管一个项目/仓库，由它自己派子会话干活。不是多个专职 Agent 平级协作——那种切分反而更慢。
- **一个主管只管一个仓库项目**（不论它是 Bot 还是 Agent）：一个仓一个 `.Concerto/`，不需要全局共享记忆层。要管第二个仓，就再起一个主管，而不是让一个主管横跨多个仓——横跨会让 `live.json`、`state.md`、锚点读取的「当前项目」全部失去唯一性。
- 记忆的分区单位是**仓库**，第二轴是**角色**（director / worker / reviewer），不是 Agent 个体。

## 二、三层记忆

```
<repo>/.Concerto/memory/
  state.md          主管自述：项目现在什么状态、下一步（已有）
  decisions.md      我拍过什么、为什么，防反复（已有）
  live.json         现场：在飞、待拍板、挂了的单（**缺**）
  events/           历史：每单状态迁移，只追加（已有）
  knowledge.json    沉淀：跨单经验，按 repo×role 检索（已有）
```

三层职责：

| 层 | 回答什么 | 谁写 | 何时读 |
|---|---|---|---|
| 现场 `live.json` | 我现在手上有几单、卡在哪 | 派单/结算/失败时机器写 | 每次开工第一眼 |
| 自述 `state.md` + `decisions.md` | 这项目什么状态、我定过什么 | 心跳与重大取舍时主管写 | 会话开头注入 |
| 历史 `events/` + 沉淀 `knowledge.json` | 以前怎么做的、踩过什么 | 结算时机器写 | 派单时按 repo×role 检索 |

`live.json` 是唯一新增文件，字段刻意少：

```json
{ "updatedAt": "…", "inFlight": [{"id":"34","role":"worker","since":"…"}],
  "awaitingMe": [{"id":"16","why":"审校 FAIL 待定"}],
  "stuck": [{"id":"12","why":"三次失败，需换思路"}] }
```

它不替代 `issues.json`（台账是权威），只是**把「要看什么」提前算好**，免得每次现扫。

## 三、交班时序（本设计的核心）

记忆在会话里是**冻结**的：新会话第一次组装 prompt 时才读 `MEMORY.md`/`state.md`，之后中途写入不回改。所以顺序是硬约束：

```
① 交班写入   现场 → live.json；结论/未决 → state.md；跨单经验 → knowledge.json
② 换会话     归档旧会话，下一条消息开新会话
③ 冻结注入   新会话开场即带上 ① 写的东西
```

**先换后写 = 白写**：那一刻的冻结快照里没有你写的内容。

反过来，这也说明「记什么」的标准：**只有写进 ① 的东西才跨得过会话边界**。会话里说过但没落盘的，换会话就没了——这不是 bug，是设计。

## 四、触发与安全

- **该不该换**：不猜。看当前会话的 token 估算与模型容量（BotHarness 提供 `botContext` / `bot-context`；容量未知按 200,000 估算），或直接依赖它的空闲自动压缩。插件的职责是「该换时把 ① 写好」，不是替它判断时机。
- **换之前必须空闲**：进行中的轮次/待处理投递会以 `bot-busy` 拒绝。等待或先停下当前轮次，别硬换。
- **换会话 ≠ 重试**：失败卡住的恢复路径会顺带重投一条消息，普通换会话不会。两条别混用，混了会重放已发生的副作用。
- **旧会话不删**：换会话是归档，历史、记忆、独立子任务都在；需要时能回看。
- **同一单不许并派**：这是已知会踩的坑（同一 issue 派两次 → 两个会话共享同一副本），与换会话无关，靠派单前查 `live.json` 挡。

## 五、BotHarness 适配（主管是它的 Bot 时）

不重复造记忆，**消费它的**。一手事实（`F:\BotHarness`）：

- 每个 Bot 一个 Memory Repository（git 仓），根目录 `SOUL.md` + `MEMORY.md`，其余普通 Markdown（ADR-0134 / ADR-0047）。
- 两文件在 Session 首次组装 system prompt 时**冻结快照**注入；默认上限 `SOUL.md` 5000、`MEMORY.md` 3000 字符（可配 500–50000）。
- `MEMORY.md` 是**索引不是仓库**：一条一行指向主题文件。
- 主题文件 front-matter：必需 `summary` / `updated_at` / `sources`，可选 `tags`（ADR-0012）；缺了会优雅降级。
- 默认路径 `bots/<personabot-id>/memory/`；桥 `PersonaBotDetail.memoryDir` 可取实际路径。

映射：它的 `MEMORY.md` 就是我们的 `state.md`，它的主题文件就是 `tasks/*.md`。

| 我们的动作 | 用它什么 | 入口 |
|---|---|---|
| 交班写入 | 写 `tasks/<issue>-<slug>.md`（front-matter 齐全）+ `MEMORY.md` 追加一行索引 | 文件写 |
| 换会话 | 归档旧会话、下次投递开新会话 | IM `/new`、`bot-new-session <id>`、桥 `botNewSession(slug)` |
| 就地瘦身（不换） | 压缩当前会话、保住会话 id | `/compact`、`bot-compact <id>`、桥 `botCompact` |
| 判断时机 | token 估算 + 模型容量 | 桥 `botContext`、`bot-context` CLI |

换会话的实现要点（DSH 主包 `packages/core/src/runtime/bot-runtime.ts` 的 `startFreshOrchestrator` → `#replaceOrchestrator`；那是 DSH 自己的 checkout，本仓没有这两个文件，因此不给 `path:line`）：先 `archiveSession(旧)`，成功才建新的；失败回滚 `unarchiveSession`；进行中返回 `bot-busy`。归档保留 Channel 历史、Memory Repository 与独立子任务（ADR-0024）。

**预算纪律**：往 `MEMORY.md` 加索引行之前先量字符数；会超上限就**不加行**，只落 `tasks/` 文件并在回执里说明「索引行未写」。永不删改它已有的行——只拦增长，缩小永远放行。

**不碰 `SOUL.md`**：那是它的身份，不归我们写。

## 六、不做

- 不做租约/CAS/跨 Agent 抢单仲裁：一个项目一个主管，天然单写者。
- 不做全局共享记忆层：一个主管只管一个仓，跨仓不是记忆问题，是「再多起一个主管」。
- 不建第二份索引、不改它的字符上限、不替它整理记忆。
- 不把「有界字符墙 + 整块注入」搬回来做我们自己的 `state.md`：它家研究文档已明确拒过同类做法，理由同等适用。

## 七、待核实

1. `memoryDir` 的实际取法：桥的 `PersonaBotDetail.memoryDir` 与 `bots/<id>/memory/` 约定路径，在本地真实数据里择一。（已定方向：bot 模式下走绑定表 `repo`，见第九节）
2. 外部直写它的工作区后，它的 git「接受提交」边界怎么走——读 `packages/core` 的 memory service 确认该不该顺手 commit。
3. ~~`live.json` 的写入点~~ 已定：挂在台账唯一写口（见第九节）。

## 八、落地状态（Agent 版已完成）

四件事全部落地，均**不依赖 sid 即身份、cwd 即项目**——Bot 适配只需要换掉 `directorKeyOf` 与 `concertoRootOf` 两个函数的取值来源。

| 能力 | 模块 | 关键点 |
|---|---|---|
| 主管身份与项目根 | `lib/concerto-director.js` | `directorKeyOf(workspaceRoot, header, env)`：agent 模式取 `resolveMemoryRootSync` 的 rootSid，bot 模式取 `bot:<slug>`（`CS_DIRECTOR_MODE=bot`）；`concertoRootOf` 同理，bot 模式读 `~/.dsh/coordinate/bindings.json` 的 `repo` |
| 记忆按主管归 | `lib/concerto-workspace.js` + `lib/concerto-memory.js` | 目录从 `sessions/<sid>` 改为 `directors/<directorKey>`；旧目录首次访问自动 `renameSync` 搬过来，搬不动退回旧目录（不丢历史） |
| 现场 | `lib/concerto-live.js` | `<repo>/.Concerto/memory/live.json`，`{updatedAt,inFlight,awaitingMe,stuck,open}`；由 `deriveLive` 从台账派生，挂在台账唯一写口 `mutateLedger`（#160 起 `saveIssues` 是其内部的模块私有落盘动作）之后——所以派单/结算/失败/审校自动都算进去 |
| 锚点注入 | `lib/preset.js` | 主管段的 `state.md` 后面追加 `liveSummaryText(...)`（≤6 行，空现场不追加） |
| 跨会话投递 | `lib/concerto-sessions.js` | `promptSession(ctx, sid, text, {mode:'queue'})` 走宿主 `sessions.prompt`；默认 `queue` 不打断；`steer` 需要显式传 |
| 多项目清单 | `lib/concerto-projects.js` | `~/.dsh/coordinate/projects.json`＝发现（授权工作区本身或其**一级**子仓）+ 覆盖（name/blurb/directorSessionId）；不含它仓库里任何东西 |
| 信使 | `code_op op=messenger` | 不带 `text`＝汇总各项目现场；`work=<项目>` + `text=<话>`＝投给该项目主管会话；`dir=`/`childId=` 顺带登记 |

已知边界：
- `messenger` 的 `work` 是项目查询而不是目录，和其他 op 的 `work` 语义不同（实现里已不使用顶部算出的 `dir`）。
- 没登记 `directorSessionId` 的项目投不了，只提示改用 `code_letter`（信件不依赖会话在不在）。
- `live.json` 是派生缓存，读不到就当空现场，台账（`issues/<id>.json`）始终是权威。

