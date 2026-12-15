# 调度：把 BotHarness assignment 绑到 issue 上

`lib/concerto-scheduler.js`（#61）与 `lib/concerto-dispatch.js` 的 `bindExisting` 已经在主干，但它们需要一条消费路径才不空转。#64 补上了这两段：

- `lib/index.js` 把 `bindExisting` 挂到 `dispatch.bindExisting`，`scheduler.capabilities()` 里的 `bind` 才有 `true`（包装层归一后是 `{ ok, value }` 的 `value.bind`）。
- 新 op `bindAssignments`（`code_op op=bindAssignments`）负责「发现 assignment → 逐条绑定」。

## 1. orchestrator 侧：标题约定

`bindAssignments` 只认**标题开头**的显式标记，正文（或标题中段）提到 `#12` 的闲聊不算——避免把聊天误绑成派单。

允许的写法（`N` 必须是数字）：

| 写法 | 例子 |
| --- | --- |
| `issue #N` | `issue #12 登录接口 500` |
| `issue:N` | `issue:12 登录接口 500` |
| `[issue:N]` | `[issue:12] 登录接口 500` |
| `[#N]` | `[#12] 登录接口 500` |
| `#N` | `#12 登录接口 500` |

所以 orchestrator 用 `create_assignment` 起 assignment 时，标题请写成上面任意一种开头。

## 2. 为什么不能自动 spawn

BH 的 assignment 只能由 orchestrator 的 run 调 `create_assignment` 创建（core 对非 orchestrator run 直接抛错）。本插件不伪造唤醒、不自己造 assignment——这既是契约，也是权限边界。所以没有「无人值守自动派单」这条腿：

- 需要无人值守：用 agent 模式（`scheduler.spawn` 委托既有 `dispatchIssue`）。
- Bot 模式：人类消息叫醒 orchestrator → 它建出 assignment → `bindAssignments` 把已存在的 assignment 会话绑到 issue（建/复用副本、写 `childId`、登记会话标记）。

## 3. `bindAssignments` 怎么用

```
code_op op=bindAssignments work="<仓库路径或名字>" [dryRun=true]
```

- `work`：仓库（省略用会话工作区）。绑定按该仓库解析出的 `repoDir` 走，不写死当前会话 cwd。
- `dryRun`：`true` 时只列出发现的 assignment，不绑定、不建副本。

流程：

1. `scheduler.discover(botSlug)` 列出 assignment，按标题前缀提取 issue 号。
   - 适配器抛错（同步 throw 或 async 返回的 Promise 被拒）由包装层归一成 `DISCOVER_FAILED`（带原 message），与「确实没有 assignment」（`ok:true` + 空数组）分开，回执不会再把服务报错写成「发现 0 条」。
   - **任一 bot 发现失败就整单作罢**：一条都不绑，`data.found` 报已发现但未处理的条数（不硬写 0）。
2. 逐条 `scheduler.bind({ id, repoDir }, sessionId)` → `dispatch.bindExisting`（幂等：同会话重绑返回 `reused`）。差 `bindExisting` 时报 `BIND_UNSUPPORTED`；结构化业务拒绝（`CHILD_CONFLICT`、`ISSUE_CLOSED`、`NO_ISSUE` 等）原样透传。
3. 汇总 `发现 n / 已绑 m / 跳过 k`，跳过原因带机器码（`CHILD_CONFLICT`、`ISSUE_CLOSED`、`NO_ISSUE` 等）。

`botSlug` 的来源：

1. 插件配置 `botSlug`；
2. 否则问 `ctx.get('botharness')` 的已注册 bot 列表（`listBots`/`bots`）。

两者都拿不到时如实返回 `NO_BOT_SLUG`，不猜、不崩。能力探测本身失败（`capabilities()` 抛错）返回 `CAPABILITIES_FAILED`；适配器没建起来、或当前档本来就没有 `discover` 能力时返回 `UNAVAILABLE`，回执里写明 `kind` 是哪种档——这几种原因不再并成一句「没有 botharness 服务（或未初始化）」。

## 4. 形状契约与失败码（#272）

`getScheduler()` 给消费侧的东西有两种合法形状，`bindAssignments` 都收：

- `lib/concerto-scheduling.js` 的归一包装（`lib/index.js` 接线处给的正是它）；
- 裸适配器（`createScheduler(...)` 的返回值，或手写的同形对象——`capabilities()` 返回裸 caps 而非 `{ ok, value }`）。

`asScheduling()` 按包装标记（`Symbol.for('concerto.scheduling')`）认：已是包装就原样返回，不重复包；裸对象就地包一层。所以「消费侧必须拿到包装实例」不再是隐含契约，裸 `capabilities()` 也不会被误读成 `CAPABILITIES_FAILED`。

包装层的失败码：

| 码 | 含义 |
| --- | --- |
| `AVAILABLE_FAILED` | `available()` 探测抛错（宿主服务半初始化） |
| `AVAILABLE_UNSUPPORTED` | 适配器没有 `available()` 方法 |
| `CAPABILITIES_FAILED` | `capabilities()` 探测抛错 |
| `CAPABILITIES_UNSUPPORTED` | 适配器没有 `capabilities()` 方法 |
| `DISCOVER_FAILED` | `discover()` 抛错（服务炸了，不是没活） |
| `SPAWN_UNSUPPORTED` / `BIND_UNSUPPORTED` / `STOP_UNSUPPORTED` | 相应方法抛错或没给方法（能力不支持） |
| `BIND_FAILED` | `bind()` 回了个没说清原因的 `ok:false` |

**没有 `UNKNOWN_KIND` 这个码**，明写在此：`createScheduler` 在构造期就为未知 kind 抛错，包装层收不到未知档；`kind` 读不到（没适配器、裸对象没给）时是 `null`，回执展示成「未知」——那是展示回落，不是失败码。

## 5. 已知天花板

- **一次性扫描**：`bindAssignments` 不常驻轮询，需要人去调（或由主管 Agent 在收件扫描后调）。要自动跟单，把 `bindAssignments` 挂到 watcher tick 里（`ponytail:` 注释已标出位置）。
- 绑定只补登记，不改 issue 状态：状态流转仍由执行方 `code_op set status=...` 决定。
