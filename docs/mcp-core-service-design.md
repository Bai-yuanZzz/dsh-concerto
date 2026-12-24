# Concerto MCP 通用服务化设想与注意事项（草案）

> 状态：**设想草案，未开工**。2026-12-16 讨论后落盘，只记设想、边界与风险清单，不承诺最终接口形状；实现以后续 issue 的施工单为准。
> 前情：[docs/agent-bus.md](<./agent-bus.md>) 是 2026-12-02 的早期备忘（共享总线 + watchdog）；本文是 2026-12-16 讨论后的完整服务化设想，二者关系见文末。

## 一、结论与目标

- **不是**把 DSH 插件整体包一层 MCP，而是拆成「**一个 Concerto 核心服务 + 多个入口**」：入口包括 DSH 插件适配器、MCP 适配器（stdio / streamable HTTP）、面板 API/UI。
- **核心服务是唯一真源**：台账、状态机、闸门、规则/记忆、执行器调度只有一份实现；MCP 和面板只做传输与展示，不复制业务逻辑。
- 目标：任何能接入 MCP 的 Agent（Claude Desktop、codex、其它 harness、自写脚本）都能调用与 DSH 中相同的 Concerto 操作；人继续用面板裁决。
- 现状锚点（2026-12-16，以代码为准）：`lib/ops.js` 已是操作契约与注册表，DSH 工具（`lib/tools.js` 装配、`lib/index.js` 注册）与面板 HTTP（`lib/web-server.js`）共用 `opRegistry`；`lib/mcp.js` 已有 stdio MCP 薄适配，把 `OPS` 暴露成工具。缺口不在「有没有 MCP 皮」，而在核心操作仍随 DSH 插件进程装配（宿主服务由 `lib/index.js` 注入），离开 DSH 宿主就无法常驻、接不了多入口与长任务。本设想就是把这块内核抽出来。

## 二、目标形态图

```text
                            ┌──────────────────────────────────────────────┐
  DSH 宿主 ────────────────►│             Concerto 核心服务（常驻）          │
  （DSH 适配器）  本地 RPC   │                                              │
                            │  台账 · 状态机 · 闸门 · 规则/记忆 · job 表    │
  MCP 适配器 ──────────────►│  authorize(principal, action, resource)       │
  （stdio / streamable HTTP）│  操作注册表（唯一一份契约与实现）             │
  本地 RPC / HTTP           │                                              │
                            │  单写者 lease · 幂等键 · 追加式事件日志        │
  面板 API/UI ◄────────────►│                                              │
  （HTTP/WS → 浏览器 UI）    └───────────────────┬──────────────────────────┘
                                                │ 执行器适配器接口
                        ┌───────────────────────┼───────────────────────┐
                        ▼                       ▼                       ▼
                 DSH 执行器（宿主 subagent）  外部 Agent worker      CLI 执行器
                                              MCP 客户端 claim 后    codex exec /
                                              在 worktree 里干活      claude -p / 脚本
                                              干完 submit 回写
```

要点：所有入口都只连核心服务；worker 执行器适配器也挂在核心服务后面，DSH 只是其中一种执行器实现（参考 `lib/executor.js` 已定义的 `start/send/list/isLive/onEnd` 接口形状）。

## 三、操作分层

### ① 可直接 MCP 化的纯服务操作

不依赖 DSH 宿主，只需要核心服务与文件系统/台账即可完成：

- **只读查询**：`code_state`、`code_op issues/plan/rule list/openItems`、`code_brief`、`code_constraints`、`code_review` 等。
- **安全写操作**：`submit`（备单/建副本）、`set`（字段/状态/报告/progress，身份相关字段除外）、状态推进相关操作（`pending`、`mergeStatus` 等）、`rule add/remove` 等。
- 这些操作也可能有副作用（建 worktree、写台账、写事件日志），仍要走核心服务的 lease、幂等键与身份审计，不能因为「不是宿主操作」就降低校验。

### ② 依赖宿主的操作

核心服务本身不具备的能力，通过执行器适配器或能力协商解决；缺失时明确报能力缺失，不伪造成功：

- `dispatch` 起 worker：需要 DSH 的 `subagents.startActivation` 或外部执行器（`codex exec`、`claude -p` 等）；
- `messenger` 注入消息：需要宿主的会话投递通道或外部 CLI 投递；
- **Codex 外部 Agent 的接入边界（2026-12-24 实测）**：
  - Codex 桌面端 = Electron 壳 + 常驻 `codex.exe app-server` 子进程（stdio），与 CLI `codex app-server` 同一引擎、共享 `~/.codex`（`state_5.sqlite` + `sessions/**/rollout-*.jsonl`）。桌面端打开过的线程，`~/.codex/thread-writer-locks/<id>.lock` 由桌面 app-server 独占（切到「新聊天」也不释放）；此时独立起 `codex.exe exec resume <id>` 报 `active writer`。
  - **读**：经 `codex app-server` JSON-RPC `thread/read {threadId, includeTurns:true}`（只读，不拿写锁）读桌面端输入，锁被桌面持有时照样返回 turns 里的 userMessage/agentMessage；不直读 rollout/sqlite 文件。
  - **写**：只走 `codex queue --thread <id> --message <text>`（或等价的 queue 入口）入队，由持有线程的 app-server 按序消费；实测锁被持有时入队成功（exit 0，打印 `Queued message <uuid> for thread <id>`），落 `~/.codex/queue_1.sqlite` 的 `queued_items` 表，消费后条目删除；随后 `thread/read` 看到 turns 2→3、agent 回复 `qok`。`--thread` 接受 Session UUID 或 exact session name；`--resume` 是「入队后尝试 resume，失败只告警仍 exit 0」，默认不入队后强抢锁。
  - **不采用**：直写 rollout/sqlite（破坏单写者假设）、在写路径上抢 `thread-writer-locks`、把 `codex exec resume` 当桌面活跃线程的写入口。
  - **未确认**：app-server 的 experimental RPC `thread/queue/add|list|start`（需 initialize 时声明 `experimentalApi`）本次探测挂起，响应形状不作结论；等价 queue 入口落地前先以 CLI `codex queue` 为准。
- `rebind` / `unmark` 会话身份：依赖宿主会话头或服务端 token 证明「谁是谁」；
- `skills` / `caps`：客户端先声明自己具备的能力（可用 skills、执行器类型、沙箱能力），服务端据此做能力协商或选择执行器适配器，缺 caps 的派单直接拒（与现有 `CAPS_MISSING` 语义一致）。
- **外部 Agent 的替代路径**：没有宿主时，外部 Agent 可以自己（或由服务代建）claim 一份 worktree，在副本里干活，然后 `submit` 回写台账；服务端只负责发号、校验与收账。

### ③ 永远只留给面板人工的操作

这些操作**不作为模型可调用的 MCP 工具暴露**，只接受面板人工 token：

- `approve`（审批放行 APPROVING，仅根会话/人工）；
- `skipReview` / `skipTest` / `skipAudit`（跳过闸门必须留痕，且只能人工发起）；
- `openItemVerify` / `openItemClear`（「用户已验证」必须由人点，agent 没有令牌）；
- 原则：人工裁决权不能被模型工具化；人工操作写审计字段（谁批准、谁跳过、何时验证），跳过类操作不得静默。

## 四、面板定位

- MCP 协议本身没有标准 UI；MCP Apps 扩展各客户端支持碎片化、生命周期不稳，**不作为依赖**。
- 面板继续挂 DSH 或做成独立 Web UI，直接调核心服务的 HTTP/WS API；与 MCP 走同一操作层，只负责展示、人工裁决入口与触发重查询。
- MCP 返回结构化结果，并附面板链接（issue 链接 / 待裁决项链接）；需要人拍板时，Agent 把链接交给用户，而不是在 MCP 结果里塞 UI 控件。
- **业务逻辑不写两套**：面板的 action 分支改为调用核心服务操作注册表，不再维护第二份 op 分支（现状 `lib/web-server.js` 的 `/op` 分支即待迁移对象）。

## 五、身份与权限

- 核心层统一 `authorize(principal, action, resource)`：每次调用先解析 `principal`（来自 token/连接身份，**不来自入参**），再按 action 与 resource（工作区、issue、写域）鉴权。
- daemon 签发 token，绑定 `principal`（人或 agent 实例）、允许的 issue 与角色（worker / reviewer / auditor / panel）；token 带作用域与过期时间，签发/轮换/撤销留审计记录。
- **绝不信任调用参数里的 `sessionId` / `by` / `role` / `childId`**：这些字段只能由认证层按 token/连接身份推导并写入审计；请求参数里出现同名键一律忽略或按非法参数拒绝（不接受「客户端自报身份」）。
- **MCP token 与面板人工 token 分离**：agent 的 MCP token 调不了 ③ 类人工操作；面板 token 只随面板会话下发、不落盘、不进工具 schema 默认值、不进日志、不进 MCP 输出。
- 监听面：默认只绑 loopback（`127.0.0.1` / `[::1]`）或 Windows 命名管道（Unix domain socket）；非 loopback 绑定必须显式配置。
- 面板 HTTP：SameSite cookie + CSRF token（或等价 header 校验）。
- **token 不入日志**：日志只记 token 指纹、principal、action、resource、结果；错误信息不回显 token；活动与审计用追加式事件记录。

## 六、并发与长任务

- **服务端单写者 lease**：同一 issue / 同一副本 / 同一操作资源同一时刻只允许一个写者；lease 带 owner、过期时间与 fencing token，拿不到 lease 的操作排队或返回结构化拒绝，而不是并发落账。
- **幂等键**：所有有副作用的写操作（submit、merge、状态推进、job 启动）带幂等键（入参压平后派生）；重试命中已有结果或进行中的 job，不重复建副本、不重复派单、不重复发 PR 评论。
- **追加式事件日志**：所有状态变化写成 append-only 事件，台账快照可由事件重建/对账；并发冲突按事件顺序与服务端版本号裁决。
- **长任务由常驻服务持有 job**：dispatch 启动 worker、merge 跑测试等长任务，MCP 的 `tools/call` 只提交并立即返回 `jobId`（或 `{status:'running', jobId}`）；服务端保存 job 状态、进度、日志摘要。
- **轮询与通知**：MCP 端用 `job status` / `job result` 工具轮询，支持 MCP 通知能力（progress/notification）或客户端订阅；客户端断连后凭 `jobId` 可续查。
- **不半合并**：merge 的提交、闸门检查、落地在带 fencing 的 lease 下执行；崩溃后重试先对账（已合并则返回既有结果）。事务性步骤先写意图再落地，失败只留「未提交」现场，不产生半落地状态。
- **MCP 生命周期解耦**：`tools/call` 超时或 `notifications/cancelled` 只取消等待，不默认取消后台 job；要中止必须显式调用 cancel 操作。

## 七、操作注册表与契约

- **操作定义只写一份**：沿用 `lib/ops.js` 的 OPS 表 + `opSchema` 思路，扩展为包含 name、summary、params/required、result schema、错误码、权限标签（是否人工操作）、幂等性、是否长任务、所属分层的注册表；实现与定义绑定在核心服务侧。
- **入口只做翻译**：DSH 工具壳把 tool 调用转成核心服务调用；MCP 适配器从注册表自动生成 `tools/list`，`tools/call` 只做一层转接（`lib/mcp.js` 已有此纪律，继续沿用）；HTTP 路由同理。禁止手写第二份工具定义。
- **跨 transport 契约测试**：同一组用例分别经 DSH 适配器、MCP stdio、MCP streamable HTTP、面板 HTTP 调用同一操作，断言 schema 校验一致、错误码一致、状态变化与台账结果一致；契约快照防漂移。
- **返回分页、有界输出**：列表类（issues、pending、openItems、记忆查询等）强制 `limit`/`cursor` 或上限，截断时明确标注；大报告/长日志只返回摘要 + 取全文的句柄/资源 URI，避免单次响应过大挤爆客户端上下文或触发 413。
- **向后兼容**：现有 `code_*` 工具名与参数尽量不变；新入口复用同一操作名；破坏性变更通过版本或别名过渡，契约测试保留旧形状用例。

## 八、执行面与路径安全

- **workspace 白名单**：服务维护已授权的工作区根列表（对应现有 `authorize` / `unauthorize` 操作）；任何路径参数先 resolve + normalize，再按「根路径 + 分隔符前缀」比较（防 `a/../b`、大小写、尾斜杠、符号链接/junction 逃逸）；解析后不在白名单内的路径直接拒绝，日志同时记原始值与归一值。
- **写域**：issue 的 `write_scope` / `declaredDeletes` 继续由判据引擎强制；提交与合并检查以归一化路径比较；worktree 副本路径由服务创建与登记，不信任客户端传入的 `cwd`。
- **执行器分级**：
  - **只读**：查询类操作（issues、plan、brief、state、review、constraints 等），不得有写盘/起进程副作用（reviewer 审校沙箱的只读模式是现成参照）；
  - **可写**：submit / set 等只写台账或副本工作区，不执行任意命令；
  - **可执行**：merge 测试、执行器 `start`（起子 Agent / CLI）需要单独权限标签与策略审批（命令白名单 + 受限 env）。
- **工具参数不拼 shell**：所有执行走 argv 数组（`spawn(cmd, args, { shell: false })`），参数做锚定与校验，路径加引号；需要 shell 的固定脚本由服务端写死命令模板。
- 执行器只继承最小 env（不含宿主 token、API key 等无关凭据）；服务进程本身不做非必要外连。

## 九、隐患反思表

按「会咬人程度」从高到低排序。每行区分**根源**收口与表面补丁，并给出可断言验收。

| # | 隐患 | 为什么咬人 | 机制层收口（根源 vs 表面） | 可断言验收 |
|---|---|---|---|---|
| 1 | 权限穿透（人工操作被 Agent 调走） | MCP 暴露通用 `code_op` 后，agent 把 `approve`、`skipReview`、`panelToken` 当普通参数传进来就能绕过人工闸；MCP token 与面板 token 同源等于把裁决权交给模型 | **根源**：操作注册表带 `requiresHuman` 标记，核心服务入口按 `principal` 类型强制 `authorize` 拒绝，而非在工具描述里劝退或在 MCP 适配器里过滤。**表面**：只从 `tools/list` 隐藏 ③ 类操作 | worker token 调用每个 `requiresHuman` 操作均返回统一 `FORBIDDEN_PRINCIPAL` 且台账零变化；MCP `tools/list` 不含 ③ 类操作；面板 token 同操作成功；审计记录 principal |
| 2 | 身份伪冒（信任入参 `sessionId`/`by`/`role`） | MCP 客户端可伪造 `by:'reviewer'`、`sessionId`、`role:'main'` 把审校结论、绑定、审批算到别人头上；现有「写入方身份由插件按宿主会话头判」在跨进程后失效 | **根源**：principal 只由认证层从 token/连接身份解析，审计字段由服务端注入，入参同名键忽略或拒绝；token 绑定 issue/role 并留签发/撤销记录；reviewer token 只可写 review，不可写 status/report。**表面**：在报告里校验 `by` 字段或靠提示词约束 | 带伪造字段的请求只按 token 的真实 principal 落账或被拒；worker token 写 review 得到 `FORBIDDEN_PRINCIPAL`；日志里显示真实 principal 而非入参 `by` |
| 3 | 并发双写 / 重复副作用 | 多个 MCP 客户端并发 submit/merge/dispatch，或断连重试，会在同一 issue 上建两份 worktree、派两个 worker、重复发 PR 评论；跨进程后没有单进程内存锁兜底 | **根源**：服务端按 issue/资源加单写者 lease（带过期与 fencing token），写台账与申请 lease 同一临界区，冲突排队或拒绝；幂等键持久化并先写 intent 再落地。**表面**：给每个客户端加 retry 退避或只在某一入口加锁 | N 个相同幂等键的并发 submit 只产出一份副本与一条 issue；两个 lease 并发写同一 issue 只有一个成功，另一个得 `LEASE_HELD`；重启后幂等键仍命中已有结果；测试重放不重复发 PR 评论 |
| 4 | 执行面越界（路径穿越 / 白名单绕过 / 拼 shell） | daemon 跨工作区后，`work`、`cwd`、`--root` 由任意外部 agent 传入；`a/../b`、大小写、尾斜杠、symlink/junction 可逃出白名单；参数拼进 shell 等于远程命令执行 | **根源**：统一路径归一化 + 锚点前缀比较进入核心服务与执行器双入口（resolve→normalize→realpath 后比较白名单根 + 分隔符），执行器 `shell:false` argv 数组 + 命令白名单，三段权限在服务端授权。**表面**：对字符串做 `..` 关键字过滤或只在提示词里声明「不要越界」 | 白名单外路径（含 `..`、大小写、尾斜杠、symlink/junction 指向外部）一律 `PATH_NOT_ALLOWED`；只读操作在只读沙箱下零写盘；含 `;`、`$(...)` 的参数按字面量传递且无副作用（起真实子进程断言） |
| 5 | 长任务与 MCP 生命周期错位 | MCP `tools/call` 有客户端超时，客户端退出/取消会断 stdio、连带杀掉其子进程；若 worker/merge 挂在请求进程上，会留下半合并、孤儿 worker、锁不释放 | **根源**：长任务 job 由常驻 daemon 持有并持久化，MCP 请求只创建 job 返回 `jobId`，取消请求不等于取消 job；worker 是 daemon 起的独立进程组；lease 带 TTL/fencing，重启后按事件日志对账恢复。**表面**：把工具超时调长，或客户端断连时同步杀 worker | 断开 MCP stdio 后 job 仍运行至终态并可用 `jobId` 查回结果；执行中 kill 桥进程不产生半合并（只有完整落地才可见）；重启 daemon 后 lease 可回收且重复合并幂等 |
| 6 | 本地端口暴露 | 常驻 daemon 监听 HTTP 后，默认 `0.0.0.0` 或弱 token 会让同机其他用户/局域网拿到全量操作（起进程、读报告），streamable HTTP 若不鉴权等于开放执行入口 | **根源**：默认只绑 loopback 或命名管道，非 loopback 绑定必须显式开关 + 鉴权；每个连接先认证 token（绑定 principal/issue/role），面板 cookie+CSRF 与 MCP token 分离，token 不入日志。**表面**：加一个共享 secret query 参数或依赖防火墙 | 默认配置仅 loopback 可连；未认证连接被拒且占用不到任何操作；`0.0.0.0` 需显式开关并在启动日志告警；日志中 grep 不到 token 明文 |
| 7 | 两套工具漂移 | DSH/MCP/HTTP/面板各自手写参数、校验、错误码，改一处忘一处，外部 Agent 看到的 schema 与实际行为不符（`lib/ops.js` 注释记录的早期三处重复即为前科，跨进程后更严重） | **根源**：单一操作注册表 + 适配器只做翻译 + 跨 transport 契约测试，契约变更自动传导到 MCP `tools/list`。**表面**：给 MCP 再手写一份工具列表或在每个入口加一致性检查 | 新增/修改操作而漏改适配器时契约测试红；同一非法参数在 DSH/MCP/HTTP 得到同一错误码；`tools/list` 与注册表 diff 为空 |
| 8 | 跨工作区信息泄露 | 多工作区/多用户后，只读查询（报告、记忆、信件、日志）不按 principal 过滤，任意外部 agent 可以读到别的工作区内容或凭据 | **根源**：每次查询在服务层按 principal 的资源授权过滤（工作区级 ACL + issue 级），序列化层统一脱敏。**表面**：在 MCP schema 里隐藏部分参数 | 别的工作区的 principal 查本工作区 issue 返回 `FORBIDDEN_RESOURCE`；错误与响应序列化中不含 token 字段 |
| 9 | 资源耗尽 / 超大返回 | 外部 agent 循环调用 submit/merge/长查询或并发起 job，会把 daemon 队列、内存与 MCP 客户端上下文打爆（含 413） | **根源**：服务端配额（每 principal 并发 job 上限、队列、单响应字节上限、强制分页），超限返回结构化限流错误；大结果只给摘要 + 句柄。**表面**：只在客户端限速 | 超限调用得到 `RATE_LIMITED` 且队列/内存有界；大列表带截断标记与下一页游标；单响应不超过约定字节上限 |

## 十、参考

- **Agent HUD**（`jazzenchen/agent-hud-open`，Apache-2.0，Rust + TypeScript）：采用「常驻 App + 每客户端 MCP relay + 各客户端 adapter」的形态，说明常驻内核 + 薄适配器可行。
- **DeepSeek Harness**：通过插件接 `deepseek-channel` 与 `sessionController.create`，可作为「DSH 宿主侧怎么起会话、投消息」的实现参考。
- 边界与局限：Agent HUD 的 MCP 不是通用 headless 网关（更偏客户端 UI 配套），很多客户端只读或半只读，Windows 支持多数未验证；**只作参考，不作 Concerto 内核**。Concerto 的核心是带副作用与人工裁决的台账/状态机/闸门，必须有自己的授权、lease、审计设计。

## 十一、落地阶段建议

1. **从 DSH 工具壳抽出 `ConcertoService`**：把操作实现与宿主注入解耦（契约仍以 `lib/ops.js` 为种子扩展），行为零变化；补跨入口契约测试（DSH 工具壳与服务直调得到同一结果）。宿主相关部分保留薄适配器。
2. **常驻 daemon + MCP 薄适配器**：daemon 承载核心服务与本地 RPC/HTTP；先 stdio 桥、后 streamable HTTP；先接只读操作与安全写操作（submit/set 等），③ 类人工操作继续只接受面板 token。
3. **长任务 job 与外部 worker 执行器**：引入持久化 job、lease/幂等键/事件日志；实现执行器适配器（DSH 桥、`codex exec`、`claude -p` 等）；MCP 支持 `jobId` 轮询/通知与断连续查。
4. **需要时再做独立面板**：面板 API/UI 改调核心服务 HTTP/WS；在此之前面板继续挂 DSH（或让现有 `lib/web-server.js` 做薄代理）。

每阶段都以「上一阶段契约测试全绿 + 旧入口行为不变」为出口；阶段 1 不做网络监听，阶段 2 不做长任务，避免一次改动同时引入服务化与异步两种复杂度。

## 十二、待拍板问题

- **MCP 传输选型**：per-client stdio 桥（每个客户端起桥进程连常驻 daemon）vs 常驻 streamable HTTP（客户端直接配 URL）；还是两者都支持、以谁为主。
- **daemon 生命周期/自启**：随 DSH 启动、随系统服务、还是手动启动；崩溃拉起与升级时如何不打断进行中的 job。
- **首批执行器**：DSH 子会话桥、`codex exec`、`claude -p` 先接哪个；是否允许用户自定义 CLI 执行器。**已定先接 Codex**；写入路径按「三、操作分层」的 Codex 接入结论（读 `thread/read`、写 `codex queue`，不碰线程写锁，`codex exec` 不作桌面活跃线程的写入口）。
- **外部 Agent 共用 worktree 还是独立 worktree**：多 agent 同 issue 协作如何分写域、冲突在哪里暴露。
- **远端/多用户鉴权**：是否需要远端访问与多用户；token 签发/撤销/审计与工作区 ACL 的粒度。
- **是否复用 Agent HUD**：只参考形态，还是复用其 relay/UI 组件（许可证、Windows 支持、与 Concerto 面板的关系）。
- **面板独立还是继续挂 DSH**：独立 Web UI 进程，还是留在 DSH 插件里的 iframe。

## 十三、与 mcp-a2a-design.md (v5) 的口径差异

v5 设计（PR #39，**尚未合入主干**，本单不动它）把外部 Agent 的写路径定为「`codex app-server` 的 `turn/start|steer` 为主」。本单实测给出边界：

- 对 **hub 自己 `thread/start` 新建的线程**成立：写锁不在别的进程手里，`turn/start|steer` 可直接驱动。
- 对 **Codex 桌面端已打开过的线程**不成立：`thread-writer-locks/<id>.lock` 由桌面 app-server 独占持有，独立进程抢不到写锁；写只能走 `codex queue --thread <id>` 入队，由持锁的 app-server 消费。
- 因此 v5 需要补注：`turn/start|steer` 的适用范围是「自有线程」，桌面共享线程走 queue 入队；这条补注待 v5 合入主干时落。

## 十四、与 docs/agent-bus.md 的关系

- [docs/agent-bus.md](<./agent-bus.md>)（2026-12-02）是早期备忘：以 `claim` / `complete` / `thread` + watchdog 为核心的共享总线设想，重点是「Agent 间互相投递任务，看门狗主动唤起」。
- 本文（2026-12-16）在它之上补全了服务化形态：核心服务 + 多入口（DSH / MCP / 面板）、操作分层、身份与权限、并发与长任务、契约与执行面安全、隐患反思。两者方向一致（都落到同一份台账），差别在本文把 **MCP 当核心服务的入口**而非独立总线；`claim`/`complete`/`thread` 可视为操作分层里「外部 worker 认领→干活→提交」路径的早期雏形，watchdog 的主动唤起则由常驻服务持有的 job 与执行器适配器承接。

日期：2026-12-16
