# A6 设计：执行器适配器——外部 Agent 的 prompt 递送与结果读回契约

> 行号基准：按 main `8c96871` 取（本单只写文档，没有改动任何被引用的文件；所有 `path:line` 在那棵树上量的）。
> 上位条目：`docs/design-backlog.md:99`（D. daemon）、`docs/design-backlog.md:101`（D1，桌面捆绑 codex.exe 无 local package）。
> 交叉：`#496` 的 `docs/design/a5-seat-generic.md`（本单备单时该文件尚未合入，**未验证**其行号；本文只在第 4 节引用其结论口径，不重复设计席位通用化）。
> 本文只写设计与判据，不写实现；实现按第 7 节拆单。

今天的现实是：**「起一个外部 Agent 当 worker」这件事有两套互不相认的适配器**——`lib/adapters/{dsh,cli}` 是执行器适配器，`lib/concerto-hub.js:1233` 的 `codexAdapter` 是席位/信箱唤醒适配器。两者都叫 adapter、都在 `lib/` 下、都写 prompt，但形状不同（`start/wait/interrupt` vs `send/probe`）、注册点不同（`lib/adapters/index.js:20` 的 `ADAPTERS` 常量 vs `createHub({adapters})` 的配置字典，`lib/concerto-hub.js:404`）、消费方不同（`dispatchIssue` vs `deliverToSeat`）。结果是：

- 执行器侧「加一个新 agent」要改注册表 + 写一个 `make*Executor` 包装 + 改 `runtime.js` 的选择逻辑，而 `codex-bridge.js` 明明已经能读 thread、能入队，却**明确写着「不接 adapters 注册表（后续单）」**（`lib/codex-bridge.js:8`）。
- 执行器契约本身是两层拼的：适配器层导出 `start/wait/interrupt/resume?`（`lib/adapters/index.js:6-11`），执行器对象层要求 `start/send/list/isLive`（`lib/executor.js:35`），中间靠 `makeDshExecutor`/`makeCliExecutor` 两个工厂桥接（`lib/executor.js:100`、`lib/executor.js:309`）。新 agent 要同时满足哪一层、`wait` 到底喂给谁，文档没有一个地方说清。

所以本设计只做三件事：**把两套形状收成一套契约**（第 2 节）、**给 codex / Gemini CLI / 其他 CLI 逐家判定落哪条路**（第 3 节）、**把执行器与席位反向通道的边界画死**（第 4 节）。其余是现状证据与闸（第 1、5 节）、验收（第 6 节）、拆单（第 7 节）。

---

## 一、现状盘点：两套适配器、一层包装、三类共七处硬编码

### 1.1 适配器注册表的契约（`lib/adapters/index.js`）

| 导出 | 位置 | 做什么 | 现状问题 |
|---|---|---|---|
| `ADAPTERS` | `lib/adapters/index.js:20` | `Object.freeze({ dsh, cli })`：**编译期常量**，不是配置 | 新 agent 必须改这一行源码；运行期无法注册 |
| `resolveAdapter(name)` | `lib/adapters/index.js:26-29` | 命中返回模块，未命中返回 `null`（不抛） | 只查 `ADAPTERS`，与 `createHub` 的 `adapters` 字典完全无关 |
| `capsFor(name)` | `lib/adapters/index.js:35-38` | 返回 `{...adapter.caps}` 副本，防调用方改常量 | 未注册返回 `null` |
| `checkCaps(adapterName, required)` | `lib/adapters/index.js:46-51` | 未知适配器 → `CAPS_UNKNOWN_ADAPTER`；缺项 → `CAPS_MISSING` | 注释自认「**派单前先 `checkCaps`（S6 才接线，本单只做库层）**」（`lib/adapters/index.js:14`）——但真正接线的是另一条路（见 1.4），这句注释已过期 |
| `normalizeOutcome(raw)` | `lib/adapters/index.js:73-97` | 产出归一化：`status` 只认三态 `ok`/`fail`/`unknown` | 见 1.6 |

头部契约注释（`lib/adapters/index.js:6-11`）说每个适配器文件导出 `name`、`caps`、`start`、`wait`、`interrupt`、可选 `resume`；`caps` 是**手写常量，不探测、不推断**（`lib/adapters/index.js:13-14`）。

### 1.2 两个现有实现各导出什么

| 导出 | `lib/adapters/dsh.js` | `lib/adapters/cli.js` |
|---|---|---|
| `name` | `'dsh'`（`:11`） | `'cli'`（`:10`） |
| `caps` | 六项全真（`:14`） | 只有 `interrupt:true`，其余五项全假（`:16`）；理由注释在 `:13-15`（工具/技能/记忆由被拉起 Agent 自决，桥不冒充；无沙箱、无持久会话） |
| `start(opts)` | 要求 `subagents.startActivation`（`:39`）与 `parent.id`（`:40`）；`withDepthCap(buildDispatchRequest(...))`（`:43`）→ `subagents.startActivation`（`:44`）→ `pinSandbox`（`:50`）；返回 `{childId, sandboxPinned, handle:{childId}}`（`:51`） | 要求 `command`（`:36`）；`spawn(command, argv, {stdio:['pipe','pipe','pipe'], windowsHide:true})`（`:41-45`）；prompt 走 `child.stdin?.end(String(prompt ?? ''))`（`:69-70`）；返回 `{childId, handle:entry}`（`:71`） |
| `wait(handle)` | 返回归一化产出；终态被淘汰过 → `unknown`（`lib/adapters/dsh.js:65`），绝不挂起 | 同形状；未知 handle → `unknown`（`lib/adapters/cli.js:92`） |
| `send`（§2.2 标为可选） | **没有**（DSH 的 send 由执行器包装层 `lib/executor.js:193-200` 补） | 有：`send({childId,text,run})` → 写 stdin（`lib/adapters/cli.js:98-106`），找不到 run 抛 `NO_SEND_MESSAGE`（`:101-103`） |
| `interrupt(handle, ctx)` | `subagents.interrupt(id, {kind:'ancestor', agent:parent})`（`lib/adapters/dsh.js:95-100`） | `child.kill()`（`lib/adapters/cli.js:112`） |
| `resume(childId)` | 有，返回 `{childId}` 句柄（`lib/adapters/dsh.js:103-105`） | 没有（CLI 进程无持久会话） |
| 专有 | `emitEnd(info)`（`:73-88`，终态缓存 `OUTCOME_KEEP=50`，淘汰记 `ended`） | — |

结论：`lib/adapters/index.js:6-11` 那份「统一契约」并不被两个实现一致满足——`send` 只在 cli 有、`list`/`isLive` 两个都没有、`resume` 只在 dsh 有。真正的执行器方法集在下一层。

### 1.3 执行器对象层：`lib/executor.js`

- 方法集合 `EXECUTOR_METHODS = ['start','send','list','isLive']`（`lib/executor.js:35`）；`onEnd` 单独判，只读执行器不需要结算（`:34`、`:43-49` 的 `executorProblem`）。
- 三态判活 `childLiveness(executor, childId)`（`lib/executor.js:76-86`）：执行器没实现 `liveness` 或抛错 → `unknown`（`:79`、`:83-84`），调用方保守拒绝。`lib/executor.js:65-70` 的注释写明理由：布尔 `isLive` 在探测失败时只能猜，猜错就是把副本交给第二个写者。
- `makeDshExecutor`（`:100-221`）：`kind:'dsh'`（`:142`）；`list` 是 continuable 目录缓存（`:143-146`，`:114-116` 写清它只回答「能不能复用」、不是判活）；`isLive` 运行集主证 + 探活失败降不活（`:147-154`）；`liveness` 三态（`:168-183`，#164/#169）；`start` 委托 `dshAdapter.start`（`:184-192`）；`send` 走 `subagents.sendMessage`，缺服务抛 `NO_SEND_MESSAGE`（`:193-200`）；`onEnd` 订阅表（`:201-205`）；`emitEnd` 先喂 adapter 再喂订阅者（`:207-215`）；`stop` 转 `dshAdapter.interrupt`（`:217-219`）。
- `makeCliExecutor`（`:309-422`）：`kind:'cli'`（`:378`）；`live`/`ended`/`gone` 三个集合（`:313-318`，`GONE_LIMIT=1024`）；`handles` 只认本实例的进程（`:319`、`:76-78` 的 `ownOnly` 理由）；`start` 委托 `cliAdapter.start`（`:397-409`）；心跳文件 E1（`:321-356`，`writeFileAtomic` 落 `live/cli-*.json`，`:343`；10 秒刷一次 `:354`）；`liveness` 三态：`live→alive`、`gone→dead`、其余 `unknown`（`:390-396`）；`send`（`:410-412`）；`stop`（`:418-420`）。
- 派单前能力校验的真实接线不在 `adapters/index.js` 的 `checkCaps`，而是 `lib/concerto-dispatch-caps.js:13` 的 `executorCaps(ex)`（先看 `ex.caps` 对象，再 `capsFor(ex.adapter ?? ex.kind)`）→ `lib/concerto-dispatch-prepare.js:137-176` 的 `checkCaps({ex, issue, known, wantRole, outgoing})`：`issue.caps` 硬项缺 → `CAPS_MISSING`（`:153-158`）；只读角色隐含的 `sandbox` 是软项 → 警告 + 任务书头插「没被钉住」（`:160-171`）；**未知适配器不拦**（注释 `:141`「未知 ≠ 缺能力，不替它编一张表」）。
- 执行器的沙箱只能由 dsh 侧钉：`pinSandbox` 追加 `sandbox/mode` 事件（`lib/executor.js:277-291`）；CLI 钉不住，回执如实交代（`lib/concerto-dispatch-send.js:430-432`）。

### 1.4 派单调用路径：从 op 到 `ex.start`

1. op 声明：`dispatch` 带 `hostOnly:true`（`lib/ops.js:178-183`），`submit` 不带（`:172-176`）；`NEEDS.dispatch = ['host.concerto','host.subagents','git.write']`（`lib/capabilities.js:27`）。
2. 能力闸：`run()` 里 `routeOf(missing, {hostOnly})`（`lib/ops.js:478-479`）——执行侧是 **fail-closed**（`lib/capabilities.js:85-106`）。
3. 分发：`dispatchSubmitAction`（`lib/tools-concerto-dispatch.js:43`）由 `lib/tools-concerto.js:189` 调用。
4. 派单入口 `lib/tools-concerto-dispatch.js:210-263`：审校/审计角色只许主 Agent 派（`:213-218`）；任务书由插件铸（`:219-222`）；取执行器 `executorFor(parent)`（`:223`）；调 `dispatchIssue`（`:229-239`）。
5. 编排 `lib/concerto-dispatch-run.js:47` `dispatchIssue({...})`，九阶段编号写在 `:15-26`：`:59` 字段解析 → `:64` 分诊闸 → `:69` 解析执行器 → `:74` 能力校验 → `:90` 计划 → `:213` 续跑（`sendExisting`）或 `:238` 新建（`startNew`）→ `:277` 写台账；判活 `:325` `ex.list({signal})`、`:341` `classify(...)`，证据层名只有两个值：`ex?.kind === 'cli' ? 'cli-live' : 'dsh-runset'`（`:344`）。**同款硬编码在 `lib/` 下共 5 处**（两种写法：`ex?.kind === 'cli'` 3 处、`executor?.kind === 'cli'` 2 处；`rg -n "dsh-runset" lib/` 全中，另 `lib/session-classify.js:552` 原样收 `opts.layer`）：本处之外另有 `lib/concerto-dispatch-decide.js:413`（`probeWriterSlots`，写者名额探测）、`lib/concerto-dispatch-send.js:177`（`stillAlive`，投递失败后回查）、`lib/concerto-writer.js:110`（`claimWriter`，写者位换绑判活）、`lib/review-preconditions.js:135`（`assertReviewerIdle`，审校/审计前置判活）。其余 `classify(...)` 调用点不按执行器 kind 二分，不算同款：`lib/concerto-rotate.js:134`、`:321` 传固定字面 `layer:'rotate'`；`lib/session-classify.js:695`、`:721-722` 是模块自检夹具。
6. `resolveExecutor`（`lib/concerto-dispatch-prepare.js:114-131`）：显式 `executor` 优先；没给且没有 `subagents.startActivation` → `NO_EXECUTOR`（`:119`）；兜底现场 `makeDshExecutor`（`:122-123`）；`executorProblem` → `BAD_EXECUTOR`（`:128-129`）。
7. 真起会话：`lib/concerto-dispatch-send.js:428-433` `ex.start({childId, label, prompt, cwd, route, signal, sandboxMode})`；发送失败/钉沙箱失败的失败出口见 `:434-489`——执行器异常若带 `childId` 就按「会话可能已建出」处理（`:441-442`），不回滚。
8. 续跑：`lib/concerto-dispatch-send.js:79` `sendExisting` → `:137` `await ex.send({childId, text, signal})`。
9. 执行器从哪来：`lib/runtime.js:48-52`，`config.executor = { command, args?, cwdOf? }` 时建**一个** `CLI_EXECUTOR = makeCliExecutor(config.executor)`，否则 `makeDshExecutor`；`lib/runtime.js:65` 把 CLI 的 `onEnd` 接到 `env.onChildEnd`。`lib/index.js:628` 与 `lib/index-child-end.js:202-204` 的直调路径也走 `executorFor`。
10. 派发记录：`lib/tools-concerto-dispatch.js:277` 的 `executorLabel` 是 `deps.config?.executor?.command ? 'cli' : EXECUTOR_LABEL`——**从配置猜，不从执行器对象取**；落盘 `startJob` 只记 `executor` 与 `promptSha256`（`lib/concerto-jobs.js:152-161`）。

### 1.5 `codexAdapter` 与 `lib/codex-bridge.js` 的关系：不是执行器

`lib/concerto-hub.js:1233-1292` 的 `codexAdapter` 是**席位/信箱唤醒适配器**：形状是 `{kind:'codex', requiresThreadId:true, send({session,wakeText}), probe({session})}`（`:1241-1291`），消费方是 `createHub` 的 `adapterMap`：

- 判活 `adapterMap[session.kind].probe`（`lib/concerto-hub.js:500-503`），没 probe → `{state:'unknown'}`（`:501`）；
- 唤醒 `adapterMap[session.kind].send`（`:601-602`、`:624`），`awakened = res?.delivered === 'started'`（`:625`）；`codexAdapter.send` 入队后只回 `delivered:'queued'` + `NO_DRAINER`（`:1262-1268`）。
- 它不导出 `start/wait/interrupt/resume`，`lib/adapters/index.js:20` 也没有它。

底下 `lib/codex-bridge.js` 做两件事：读 `readThread`（`:71`，只读 JSON-RPC `thread/read`，起 `codex app-server`，写两条 JSON-RPC 等 id===2，`lib/codex-bridge.js:6`）；写 `enqueueMessage`（`:200-249`，`codex queue --thread <id> --message <text>`，文本只作 argv 单个元素、绝不拼 shell，`:196`、`:216`，从 stdout 抠 `Queued message (\S+) for thread`，`:240`）。头部注释写明：app-server 独占 `~/.codex/thread-writer-locks/<id>.lock`，`codex exec resume` 会被拒（active writer）（`:4-5`）；不碰 `~/.codex` 下 rollout/sqlite/lock（`:8`）；**「不接 adapters 注册表（后续单）」**（`:8`）。

判活映射写在 `codexAdapter.probe`：`readThread` ok → `'idle'`（`:1283`）；`CODEX_RPC_ERROR` → `'dead'`（`:1284`）；`ENOENT` → 诊断对象带 `codexNotFoundReason`（`:1285`）；其余 → `{alive:false, reason}`（`:1286`）。命令发现 `resolveCodexCommand`（`lib/concerto-hub.js:1170`，注释 `:1230` 说明不再写死 `'codex'`）；Windows `.cmd` 包装会被判 `CODEX_CMD_NOT_EXECUTABLE`（`:1237-1240`、`:1246`）。threadId 发现与登记另有 `lib/codex-session-discovery.js`（从 `~/.codex/sessions/**/rollout-*.jsonl` 找）与 `scripts/concerto-hub-codex-register.mjs`。

### 1.6 `normalizeOutcome` 的三态口径（所有适配器必须走它）

`lib/adapters/index.js:73-97`：`report` 取 `report` 或 `lastAssistantMessage`（`:75`）；`OK_REASONS = {completed, exit, done}`（`:80`），`FAIL_REASONS = {error, interrupted, aborted, stopped, killed, timeout}`（`:81`）；`r.error` 或 FAIL 原因 → `fail`（`:84`）；**只有**「OK 原因 + 非空报告」才 `ok`（`:85`）；调用方自带 `status:'fail'` 采信（`:88`）；其余留 `unknown`（`:89`，注释「判不了 ≠ 通过」）。`exitCode` 只有 CLI 结束事件带（`lib/index-child-end.js:779`），进程内会话是 `null`。两个实现的 `end` 形状：cli 是 `{childId, stopReason, exitCode, lastAssistantMessage:[{type:'text',text:(out||err).trim()}]}`（`lib/adapters/cli.js:58`）；dsh 的 `emitEnd` 直接喂 `normalizeOutcome`（`lib/adapters/dsh.js:76`）。

`wait()` 在生产路径上**只在 `lib/executor.js` 的自检里被调用**（`lib/executor.js:599-628`）；派单/结算链路读结果走的是 `onEnd`（收归一化前的原始 end：`lastAssistantMessage`/`stopReason`/`exitCode`，`lib/executor.js:207-214`、`:362-374`，结算端 `lib/index-child-end.js:434-435`、`:779` 读的就是这些字段），`normalizeOutcome` 的产出只落在 `wait` 的终态缓存里，不喂给 `onEnd`。`ex.stop` 才调 `interrupt`。这是 1.7 的第一个卡点。

### 1.7 今天加一个新 agent 要改哪几处、卡在哪

| 要改的点 | 位置 | 不说的后果 |
|---|---|---|
| 注册表 | `lib/adapters/index.js:20` | 不登记 → `resolveAdapter` 返回 `null`、`capsFor` 返回 `null` |
| 适配器实现 | 新建 `lib/adapters/<name>.js`，导出 `name`/`caps`/`start`/`wait`/`interrupt` | 没 `caps` → `executorCaps` 走 `capsFor(ex.adapter ?? ex.kind)`（`lib/concerto-dispatch-caps.js:13`）得 `null` → **放行**（`lib/concerto-dispatch-prepare.js:141`） |
| 执行器包装 | `make*Executor` 工厂（`lib/executor.js:100`/`:309` 两个样板） | 没有 `kind`/`adapter` 字段 → 失败码里名字是 `'?'`（`lib/concerto-dispatch-prepare.js:151`） |
| 选择逻辑 | `lib/runtime.js:48-52` 只有「config.executor.command → cli，否则 dsh」 | 想按名字选 adapter（`adapter:'gemini'`）没有入口 |
| 执行器标签 | `lib/tools-concerto-dispatch.js:277` 只认 `cli` 与 `EXECUTOR_LABEL` | 新适配器的派发记录全记成 `dsh` |
| 判活证据层 | **五处**同款硬编码（`ex?.kind === 'cli'` ×3、`executor?.kind === 'cli'` ×2）：`lib/concerto-dispatch-run.js:344`（续跑复查）、`lib/concerto-dispatch-decide.js:413`（`probeWriterSlots`）、`lib/concerto-dispatch-send.js:177`（`stillAlive`）、`lib/concerto-writer.js:110`（写者位换绑 `claimWriter`）、`lib/review-preconditions.js:135`（审校/审计前置 `assertReviewerIdle`），都是 `layer: … === 'cli' ? 'cli-live' : 'dsh-runset'` | 新 `kind` 的证据层被记成 `dsh-runset`（只认 `cli`/其余二分；`lib/session-classify.js:552` 原样收 `opts.layer`）——派单续跑、名额探测、失败回查、换绑、审校前置五条判活路径全中 |
| E1 心跳 | 只有 `makeCliExecutor` 写 `live/cli-*.json`（`lib/executor.js:343`） | 新执行器不写心跳 → `childLiveness` 恒 `unknown`（`lib/executor.js:79`），换绑闸保守拒绝 |
| `wait` 接线 | 派单/结算走 `onEnd`，不走 `wait`（见 1.6） | 适配器层 `wait` 写了也没人消费；两套产出形状（`handle` vs `end` 事件）没有对账点 |
| 席位侧另起炉灶 | `lib/concerto-hub.js:1233` + `lib/codex-bridge.js:8` | codex 已能读/写 thread，却接不进执行器；Gemini CLI 与桌面端也没有执行器侧入口（桌面端见 `docs/mcp-a2a-design.md:93-102`） |

卡点一句话：**「怎么起/怎么递/怎么读/怎么判活/怎么中断」没有单一形状**——适配器层有 `wait` 没 `send/list/isLive`，执行器层有 `send/list/isLive` 没 `wait`，两个工厂再把它们拼起来；新 agent 要同时补两层、再改七处硬编码（执行器标签 1 处、判活证据层名 5 处、选择逻辑 1 处），否则「能起但校验不到、活着判成 unknown、记录记错人」。

---

## 二、单一执行器契约

### 2.1 两层对齐，不新造第二套名字

契约分两层，但**方法名取并集、不再各说各话**：

- **适配器文件层（`lib/adapters/<name>.js`，注册进 `ADAPTERS`）**：导出 `name`、`caps`、`start`、`send?`、`wait`、`interrupt`、`resume?`。
- **执行器对象层（`make*Executor` 工厂产出，喂给 `dispatchIssue`）**：`EXECUTOR_METHODS = ['start','send','list','isLive']`（`lib/executor.js:35`）+ 可选 `onEnd`（结算必需，`lib/executor.js:43-49`）+ 可选 `liveness`（三态判活，`lib/executor.js:76-86`）+ `stop`（中断）+ 标识字段 `kind`/`adapter`/`caps`。

规则：

1. 名字只许用 `start` / `send` / `list` / `isLive` / `liveness` / `stop` / `onEnd`（执行器层）与 `start` / `send?` / `wait` / `interrupt` / `resume?`（适配器层）；**不再出现第三套**。两套形状**不互喂**：`onEnd` 维持现状，收归一化前的原始 end（`lib/executor.js:207-215` 的 `emitEnd` 喂 `normalizeEnd(info)`、`:362-374` 的 `emit` 喂 `end`；结算端 `lib/index-child-end.js:434-435` 读 `lastAssistantMessage`/`stopReason`，`:779`、`:901` 读 `exitCode`，**不读** `status`/`report`）；适配器层的 `wait` 返回归一化产出 `{status, report, verdict?, exitCode?, artifacts?, usage?}`，供调用方自取，不自动喂给 `onEnd`。要让 `onEnd` 改收归一化产出，得同时把 `lib/index-child-end.js` 列入同一子单写域并改它的读取字段（§7 子单 A 未含此文件）。
2. `kind` 必须等于它在 `ADAPTERS` 里的注册键（`lib/executor.js:142`、`:378` 已经如此）；执行器对象上有 `adapter` 字段时，`executorCaps` 优先读它（`lib/concerto-dispatch-caps.js:13`）。
3. 新适配器**必须导出 `caps` 常量**（手写、不探测，`lib/adapters/index.js:13-14`）；缺 `caps` 视为未完成适配器，注册表层（`resolveAdapter` 后校 `caps` 是对象且六键齐）按 `CAPS_UNKNOWN_ADAPTER` 拒——这是对现状的收紧（现状：未知放行，`lib/concerto-dispatch-prepare.js:141`），收紧只针对「已登记但没声明能力」的残缺实现，不针对未知名字的配置入口。
4. `caps` 六键固定：`{tools, skills, sandbox, memory, persist, interrupt}`（`lib/adapters/dsh.js:14`、`lib/adapters/cli.js:16`）。

### 2.2 适配器标准形状

```js
// lib/adapters/<name>.js
export const name = '<name>';
export const caps = Object.freeze({ tools, skills, sandbox, memory, persist, interrupt });

// 起：prompt 怎么进在这里定（stdin / argv / 文件 / HTTP）；失败必须带 code，且若会话已建出要带 childId
export async function start({ childId, label, prompt, cwd, route, signal, readOnly, sandboxMode }) -> { childId, handle, sandboxPinned? }
// 递（可选，见 §2.1 规则 1）：续跑的追加文本。无持久会话的适配器可省略不导出（dsh 就没导出，
// 由执行器包装层补 send，lib/executor.js:193-200）；导出时找不到可写句柄抛 NO_SEND_MESSAGE
export function send?({ childId, text, run }) -> void | throw Error(code='NO_SEND_MESSAGE')
// 读：等终态，返回 normalizeOutcome 形状（三态）；终态已淘汰也回 unknown，绝不挂起
export function wait(handle) -> Promise<Outcome>
// 断：杀进程 / 宿主 interrupt；返回 boolean 是否真发出
export function interrupt(handle, ctx) -> boolean
// 可选：按 id 找回常驻会话
export function resume(childId) -> handle
```

`start` 的入参集合以 `lib/adapters/cli.js:35` 与 `lib/adapters/dsh.js:38` 的并集为准；`list`/`isLive` 不在适配器文件层（现状两个实现都没有），由执行器工厂实现（`lib/executor.js:143-154`、`:379-384`）。

### 2.3 执行器标准形状

| 方法 | 入参 | 返回 | 现状样板 |
|---|---|---|---|
| `start` | `{childId, label, prompt, cwd, route, signal, readOnly, sandboxMode}` | `{childId, sandboxPinned?}`；异常可带 `childId`（`lib/concerto-dispatch-send.js:441`） | `lib/executor.js:184-192`、`:397-409` |
| `send` | `{childId, text, signal}` | void；不支持抛 `NO_SEND_MESSAGE` | `lib/executor.js:193-200`、`:410-412` |
| `list` | `{signal}` | `[{id}]` | `lib/executor.js:143-146`、`:379-381` |
| `isLive` | `childId` | boolean（只服务 reuse/send 决策，`lib/executor.js:112-116`） | `lib/executor.js:147-154`、`:382-384` |
| `liveness`（可选） | `(childId, {parentId})` | `'alive'｜'dead'｜'unknown'` | `lib/executor.js:168-183`、`:390-396` |
| `onEnd` | `handler(end)` | unsubscribe | `lib/executor.js:201-205`、`:413-417` |
| `emitEnd`（dsh 专有） | `info` | void | `lib/executor.js:207-215` |
| `stop` | `childId` | boolean | `lib/executor.js:217-219`、`:418-420` |

### 2.4 归一化产出

`normalizeOutcome`（`lib/adapters/index.js:73-97`）是三态的唯一产生点，产出 `{status, report, verdict?, exitCode?, artifacts?, usage?}`（`:91-96`）供 `wait` 返回与调用方自取；它不是 `onEnd` 的入参形状——`onEnd` 订阅者仍收原始 end（`lastAssistantMessage`/`stopReason`/`exitCode`，见 §2.1 规则 1）。三态判定：

| 输入 | 输出 `status` | 依据 |
|---|---|---|
| `error` 非空，或 `stopReason∈{error,interrupted,aborted,stopped,killed,timeout}` | `fail` | `:81`、`:84` |
| `stopReason∈{completed,exit,done}` 且 `report` 非空 | `ok` | `:80`、`:85` |
| 调用方自带 `status:'fail'` | `fail` | `:88` |
| 其它（没有 `stopReason`、不认识的原因、`ok` 但报告为空） | `unknown` | `:89`，注释「判不了 ≠ 通过」 |

`verdict` 只在 `VERDICT:` 结论行（审校/审计）用；`exitCode` 只有 CLI 进程退出带（`lib/index-child-end.js:779`）；`artifacts`/`usage` 原样透传（`:94-95`）。`messageText` 把 `[{type:'text',text}]` 压成一段（`:54-61`），`normalizeEnd` 把结束信息规整成 `{childId, lastAssistantMessage, stopReason}`（`lib/executor.js:52-54`）。

### 2.5 错误形状（统一，不新造）

| code | 产生点 | 语义 |
|---|---|---|
| `CAPS_UNKNOWN_ADAPTER` | `lib/adapters/index.js:48` | 注册表里没有这个名字 |
| `CAPS_MISSING` | `lib/adapters/index.js:50`、`lib/concerto-dispatch-prepare.js:155` | 缺硬能力；回执带 `missing` 与执行器名 |
| `NO_EXECUTOR` | `lib/concerto-dispatch-prepare.js:119`、`:125` | 既没给执行器也没 `subagents` |
| `BAD_EXECUTOR` | `lib/concerto-dispatch-prepare.js:129` | 对象缺 `EXECUTOR_METHODS` |
| `NO_SEND_MESSAGE` | `lib/executor.js:196`、`lib/adapters/cli.js:102` | 适配器不支持续跑 |
| `CAPABILITIES_TIMEOUT` | `lib/capabilities.js:91` | 执行侧能力判定超时（fail-closed） |

`start` 的异常约定：适配器抛 `Error` 且尽量挂 `code` 与 `childId`；`dispatchIssue` 据 `childId` 决定回滚还是按「会话已建出」收尾（`lib/concerto-dispatch-send.js:441-442`、`:460-489`）。

---

## 三、各家适配器落地口径

判定基准：**只有能走 `dispatchIssue` 那条链（`ex.start` → 会话/进程 → `onEnd` 喂原始 end（`lastAssistantMessage`/`stopReason`/`exitCode`）→ 台账 `report`/`exitCode`）的，才算执行器适配器**；`normalizeOutcome` 的归一化产出供 `wait` 返回与调用方自取，不在 `onEnd` 到台账这段里。只回一句话、不产报告的不算 worker。

### 3.1 codex

| 项 | 判定 | 证据 |
|---|---|---|
| 桌面捆绑 `codex.exe` | **不能当常驻 daemon 宿主**：无 local package（`codex app-server daemon start` 报 `this CLI has no complete local package`），drainer 依赖 GUI 在跑；但 `codex app-server` 子进程仍可被 spawn（`lib/codex-bridge.js:6` 就在起），别把这条读成「桌面 exe 不能跑 app-server」 | `docs/design-backlog.md:102`（D1） |
| 常驻 thread（app-server/queue） | **本设计不选它当执行器**（能力面见下表与落地口径，非「没有」）：自有线程可 `turn/start|steer|interrupt` 驱动；桌面端已打开的线程锁被桌面独占，只能用 `codex queue` 入队 + `thread/read` 读回 | `docs/mcp-a2a-design.md:89-90`、`docs/mcp-core-service-design.md:53-58`、`:161-164`；本仓已落 `lib/codex-bridge.js`（`codex queue` + `thread/read`，`:4-8`） |
| 独立 codex CLI 一次性执行（`codex exec` 一类） | **执行器落地口径**：与 `cli` 同形，走 `start`(stdin)→`wait`(stdout/exitCode)→`interrupt`(kill) | 现状无 `lib/adapters/codex.js`（`lib/adapters/index.js:20` 只有 `dsh`/`cli`）；`docs/mcp-a2a-design.md:90` 记 `codex exec resume <SESSION_ID> [PROMPT]`（prompt 可走 stdin）；`codex exec` 具体 flags **未验证**（`lib/`/`scripts/`/`test/` 无调用） |
| threadId 发现/登记 | 有现成件：`lib/codex-session-discovery.js` 扫 rollout；`scripts/concerto-hub-codex-register.mjs` 登记 | 见 `lib/codex-session-discovery.js:4-7`、`:25`、`:115`、`:142` |
| 判活 | 进程式：`live`/`gone` 三态（`lib/executor.js:390-396`）；thread 式（本仓已落）：`readThread` ok→idle、`CODEX_RPC_ERROR`→dead、`ENOENT`→诊断原因（`lib/concerto-hub.js:1283-1285`） | — |
| 中断 | 进程式：kill（`lib/adapters/cli.js:112`）；thread 式：协议有 `turn/interrupt`（`docs/mcp-a2a-design.md:89`），但本仓 hub 适配器**未接线**（`codexAdapter` 只有 `send`/`probe`，`lib/concerto-hub.js:1241-1291`）→ 走 thread 当执行器需先补接并实测 | — |
| 结果怎么回 | 进程式：stdout（报告）+ 退出码（`lib/adapters/cli.js:58`、`:67`）；thread 式：本仓 `readThread` 只证明 RPC 通与 turns 可见（`lib/codex-bridge.js:71`），`turn` 终态→`normalizeOutcome`（报告字段、成败判据）**未验证**；`thread/read` 的结构见 `docs/mcp-core-service-design.md:55` | — |
| 限制 | 无宿主级沙箱 → `caps.sandbox=false`；只读角色会收到「没被钉住」警告，靠 `review.sha` 兜底（`lib/concerto-dispatch-prepare.js:162-171`）；Windows `.cmd/.bat/.ps1` 包装不可直接 spawn，必须指向 `codex.exe`（`lib/concerto-hub.js:1237-1240`、`:1246`）；`~/.codex` 下文件一律不碰（`lib/codex-bridge.js:8`） | — |

**thread 模式（`codex app-server`）能不能当 worker：能，面与缺口分开说；本设计第二轮仍选「一次性 CLI 执行器」，但这是选择，不是能力否定**。可用面（`docs/mcp-a2a-design.md:89`、`docs/mcp-core-service-design.md:161-164`）：`thread/start`、`thread/resume`、`thread/list`、`thread/read`、`turn/start`、`turn/steer`、`turn/interrupt`，实验协议 schema 可现生成；对 **hub 自己 `thread/start` 新建的线程** `turn/start|steer` 可直接驱动（写锁不在别的进程手里）；对 **桌面端已打开过的线程** 锁被桌面 app-server 独占，独立进程抢不到，只能 `codex queue` 入队 + `thread/read` 读回——本仓 `lib/codex-bridge.js:4-8` 已按这条落地（且 `docs/mcp-core-service-design.md:58` 记 `thread/queue/add|list|start` 的响应形状未确认）。缺口（按 `dispatchIssue` 口径逐条对，都是「要补才成立」而不是「不行」）：① 本仓没有常驻 app-server 的 `turn/start`/`turn/interrupt` 客户端（`lib/codex-bridge.js:6-7` 只做只读 `thread/read` 与 `codex queue`；`codexAdapter` 只有 `send`/`probe`，`lib/concerto-hub.js:1241-1291`）；② `turn` 终态事件 → `normalizeOutcome`（最终回答落哪个字段、成败判据、退出码缺失）**未验证**，`dispatchIssue` 要的 `onEnd` 形状没有对账点；③ 桌面捆绑 `codex.exe` 无 local package，常驻 app-server 仍依赖 GUI 在跑（`docs/design-backlog.md:102`）；④ 入队路径 `delivered:'queued'` + `NO_DRAINER`（`lib/concerto-hub.js:1262-1268`）是「没有 drainer 回执」，不等于 thread 不能驱动——但未接线前它就是当前唯一路径的实况。**因此**：本轮把 thread 模式留在席位侧（第 4 节，`codexAdapter` 已按「自有线程可驱动 / 桌面共享线程入队」现状工作），执行器落 `lib/adapters/codex.js` 一次性 CLI；若后续要「常驻 thread 当 worker」，单开子单（第 7 节子单 C 的后续），先补 ①②，并沿用 `docs/mcp-core-service-design.md:161-164` 的线程归属分治。

**落地口径**：新建 `lib/adapters/codex.js`，本质是 cli 适配器的**命名实例**（`start` 用 stdin 喂 prompt、`wait` 用 stdout+exitCode、`interrupt` kill），另加两处差异：`args` 传 codex exec 的非交互参数（参数值落地前实测，标**未验证**）；`caps = {tools:false, skills:false, sandbox:false, memory:false, persist:false, interrupt:true}`。不改 `lib/codex-bridge.js` 与 `lib/concerto-hub.js`（thread 模式归席位侧，见 §4 与 #496）。

### 3.2 Gemini CLI

范围精确说：`lib/`、`scripts/`、`test/` 对 `gemini` 零命中；`docs/` **有命中**，且已有两条既有结论必须纳入本设计——

- `docs/agy-advisor.md:185`、`:188`、`:189-190`：`~/.gemini/GEMINI.md` 是 **Gemini CLI** 的全局记忆文件（`:185`），`~/.gemini/config/` 是全局配置目录（`:188`）；`-p` 打印模式不加载规则文件（`:189-190`，本机实测）——对「Gemini CLI 当 worker」的含义：规则/反迎合要点必须写进 prompt 本身，不能指望它读 `GEMINI.md`。
- `docs/mcp-a2a-design.md:93-102`：**Gemini 桌面端**（Electron `Gemini.exe` + `GeminiConnector.exe`）没有本地会话接口——连接器命名管道只有 `MOUNT_FOLDER`/`SET_ALLOW_FOLDER_SEARCH` 这类云侧「连接文件夹」操作，`app.asar` 检索 `mcp` 0 次；当时结论是只能走窗口层（A. Windows UI Automation 驱动窗口；B. CDP 附加需改启动参数；C. 连接器管道不做），「等用户一句话」。

所以 **桌面端与 Gemini CLI 是两条路，别混**：

| 路 | 能不能当执行器 | 依据 / 状态 |
|---|---|---|
| **Gemini CLI**（本设计子单 B 的目标） | 按通用 CLI 一次性形状设计；flags/输出格式/续跑能力全部**未验证** | 与 `docs/agy-advisor.md:185` 记的 CLI 存在一致；见下表 |
| **Gemini 桌面端** | **不能当执行器**：无本地会话接口，只能窗口层驱动（UI Automation / CDP），产物不稳定、无标准退出码/报告形状 | `docs/mcp-a2a-design.md:93-102`（2026-12-24 只读核实）；若将来要做，归席位侧（§4）的 `gemini-desktop` adapter 最小骨架，不在本设计的执行器口径里 |

Gemini CLI 侧设计只依赖通用 CLI 形状：

| 项 | 口径 | 依据 / 状态 |
|---|---|---|
| 形态 | 一次性非交互调用（`--print` 式），不假设常驻：无会话文件、无 resume → 与 `cli` 适配器同形 | 与 `lib/adapters/cli.js:1-6` 的定位一致；Prompt 走 stdin 还是 argv **待实测**（若该 CLI 只接 argv，则在 `args({prompt})` 里传，注意 `lib/adapters/cli.js:40` 支持函数式 args） |
| prompt 怎么进 | 优先 stdin（`lib/adapters/cli.js:69-70` 的写法）；只接 argv 时用 `args` 函数，不经 shell 拼接 | 设计 |
| 结果怎么回 | stdout 当报告、退出码成败（`lib/adapters/cli.js:58`、`:67`）；若支持 `--output-format json`，在 `wait` 里解析出 report，**未验证**（不解析也不影响 `normalizeOutcome`） | 设计 |
| 判活 | 进程式三态：本实例 `live`/`gone`，其余 `unknown`（`lib/executor.js:390-396`）；不写额外心跳则换绑闸保守拒 | `lib/executor.js:343`（心跳只由 cli 工厂写） |
| 中断 | kill 进程（`lib/adapters/cli.js:112`） | — |
| caps | `{tools:false, skills:false, sandbox:false, memory:false, persist:false, interrupt:true}` | 与 `lib/adapters/cli.js:16` 一致（无宿主沙箱） |
| 限制 | 无沙箱、无持久会话、无 resume；凭证/环境继承当前进程环境（现状 `lib/adapters/cli.js:41-45` 未过滤 env，**已知限制**）；真要只读审校，只能靠任务书自律 + `review.sha` 兜底（`lib/concerto-dispatch-prepare.js:165-167`） | — |

**落地口径**：新建 `lib/adapters/gemini.js`（`name='gemini'`、`caps` 同上、`start` 复用 `cliAdapter.start` 或同形状、`wait`/`interrupt` 同形），登记进 `ADAPTERS`（`lib/adapters/index.js:20`），并在 `runtime` 选择逻辑加「按 adapter 名选」的入口（当前 `lib/runtime.js:48-52` 只有 config.executor.command 一条路）。真 CLI 调用留给人工实测条目（第 6.2 节）。

### 3.3 其他 CLI（Claude CLI 等）与自写脚本

现状已把它们当同一种：`makeCliExecutor` 的注释写明「这是『外部 Agent 也能挂进来』的实证——claude / codex / 任何读 stdin 写 stdout 的脚本都行」（`lib/executor.js:298-308`），配置入口是 `config.executor = { command, args?, cwdOf? }`（`lib/runtime.js:48-50`）。所以其他 CLI **不需要各自适配器**：能用通用 cli 就通用 cli；只有需要「自己的 caps、自己的判活证据、自己的结果解析」时才起新适配器（codex/Gemini 就属于这类）。

### 3.4 汇总

| 形态 | prompt 进 | 结果回 | 判活 | 中断 | 定位 |
|---|---|---|---|---|---|
| dsh（进程内） | subagents 激活请求 | `emitEnd` 喂原始 end（`lastAssistantMessage`/`stopReason`）；`wait` 终态走 `normalizeOutcome` | `agents.get` 主证 + continuable 目录死证（`lib/executor.js:168-183`） | `subagents.interrupt` | 执行器（已落） |
| cli（通用进程） | stdin | stdout + 退出码 | live/gone 三态 | kill | 执行器（已落） |
| codex（执行器） | stdin | stdout + 退出码 | live/gone | kill | 执行器（**设计**） |
| codex thread（席位） | `codex queue` argv（桌面共享线程）/ `turn/start`（自有线程，本仓未接线） | `thread/read`（`turn` 终态未接） | `readThread` | `turn/interrupt` 协议有、本仓未接线 | 席位唤醒（已落，留在 §4）；将来当 worker 另开子单 |
| Gemini CLI | stdin（或 argv，待实测） | stdout + 退出码 | live/gone | kill | 执行器（**设计**） |
| Gemini 桌面端 | 不可用（窗口层 UI Automation/CDP） | 无标准报告形状 | 无 | 无 | 不可当执行器（`docs/mcp-a2a-design.md:93-102`） |
| 其他 CLI / 脚本 | stdin | stdout + 退出码 | live/gone | kill | 执行器（复用 cli 即可） |

---

## 四、与席位（反向通道）的接缝

**两种 adapter 不是同一种东西，名字必须分开叫**：

| | 执行器适配器（executor adapter） | 席位适配器（seat adapter） |
|---|---|---|
| 在哪 | `lib/adapters/<name>.js`，注册表 `ADAPTERS`（`lib/adapters/index.js:20`） | `createHub({ adapters })` 配置字典（`lib/concerto-hub.js:404`、`:413`），脚本侧 `scripts/concerto-hub.mjs:57-60` |
| 形状 | `start / send / wait / interrupt / resume?` + `caps`（`lib/adapters/index.js:6-11`） | `{kind, requiresThreadId?, send({session,wakeText}), probe({session})}`（`lib/concerto-hub.js:1241-1291`） |
| 职责 | 起一个外部 Agent 当 **worker**：进 `dispatchIssue`，写副本、产报告、结算 | 起/唤醒一个外部 Agent 当**收件方/执行体**：`deliverToSeat`（`lib/mcp.js:261-271`）、`adapterMap` 唤醒（`lib/concerto-hub.js:601-628`）、`probe` 判活（`:500-503`） |
| 消费方 | `dispatchIssue`/`startNew`（`lib/concerto-dispatch-send.js:428`） | 席位/信箱（`lib/ops.js` 五个 `hostOnly` op、`seatExecutors` 工单） |

边界一句话：**执行器适配器回答「谁来干活」，席位适配器回答「外部 Agent 怎么收信/接工单」**。`codexAdapter` 和 `codex-bridge.js` 属于后者，**不**改造成执行器（它今天没接 `start`/`wait`/`interrupt`，协议面见 §3.1）；反过来 `lib/adapters/cli.js` 也**不**接席位信箱。

交叉点只两处，本单不重复设计，交给 `#496`（`docs/design/a5-seat-generic.md`，**未合入，未验证行号**）：

1. `hostOnly` 五条 op（`dispatch`/`cancel`/`messenger`/`watch`/`rotate`，`lib/ops.js:179`、`:204`、`:262`、`:299`、`:364`）在非 DSH 宿主里由谁执行——那是 `seatExecutors` 的通用化。现有接线：`scripts/concerto-hub.mjs:56` 传 `seatExecutors(workspaceRoot)`（`lib/mcp.js:350-351`），`lib/index.js:291-323` 的 `createSeatTicketConsumer` 用 `seatExecutorsFor`（`lib/index.js:252`）→ `hub.seat.accept`（`:310`），`hub` 按 `ticket.op` 找执行体（`lib/concerto-hub.js:1010`）。
2. `#496` 落地后若要让 codex/Gemini 从「收件方」升级成「能接工单」，它们接的是 seat adapter / seat executor 那条链，**不是**本单的执行器适配器；两条链共享的只是「按名字找适配器」这一原则（`ADAPTERS` 注册表与 `adapters` 字典都按名字查），不必合并成一个对象。

---

## 五、安全与授权

1. **caps 手写常量，不探测不推断**（`lib/adapters/index.js:13-14`）。新适配器必须显式声明六键；缺项在注册表层按 `CAPS_UNKNOWN_ADAPTER` 拒（§2.1 规则 3，对现状的收紧）。
2. **硬能力缺 → 拒**：`issue.caps` 硬项缺 → `CAPS_MISSING`，**不建副本、不起会话**（`lib/concerto-dispatch-prepare.js:153-158`）。未知适配器今天放行（`:141`、`lib/concerto-dispatch-caps.js:4-8` 的注释）——本设计不改这条软语义（未知 ≠ 缺能力，见 `docs/design/a1-capability.md` §1.1），但把「已登记却没声明 caps」归为硬拒。
3. **执行侧 fail-closed 与派单侧软能力方向相反，不是 bug**：`lib/capabilities.js:8-10` 写明「派单侧是软能力（未知即放行，用户拍板方案 B），执行侧必须 fail closed」。`NEEDS` 表见 `lib/capabilities.js:25-38`（`dispatch` 要 `host.concerto`/`host.subagents`/`git.write`，`:27`），分类见 `:44-57`，求交见 `:85-106`。
4. **`approve`/`skip*` 永不开放给任何 adapter**：放行身份由插件判，`approvalIdentityOf` → `APPROVAL_IDENTITY_UNKNOWN`（`lib/concerto-review-identity.js:90`）；`skipIdentityOf` → `SKIP_APPROVAL_REQUIRED`（`:107`）；`writeScopeIdentityOf` → `WRITE_SCOPE_IDENTITY_UNKNOWN`（`:137`）；`reviewIdentityOf` 只有会话头是根会话或带 reviewer 标记才给 `main`/`reviewer`（`:43`）。审校/审计角色只能由主 Agent 派（`lib/tools-concerto-dispatch.js:213-218`），任务书由插件铸（`:219-222`）。**适配器是执行体，不是身份来源**：任何 adapter 传 `approve=true` / `skipReview` / `skipAudit` / `skipTest` / `operator` 都走不了上面这些闸，因为它们判的是调用方会话身份，不是执行器。
5. **prompt 注入边界**：prompt 走 stdin 不经命令行，免引号与长度上限（`lib/adapters/cli.js:69`）；codex queue 的文本只作 argv 单个元素、绝不拼 shell（`lib/codex-bridge.js:196`、`:216`）；`args` 函数式入参（`lib/adapters/cli.js:40`）同样不拼字符串。不得把 prompt 拼进 shell 命令行。
6. **凭据与日志**：派发记录**不记 argv**（参数里可能带 token/URL），只记 `executor` 与 `promptSha256`（`lib/concerto-jobs.js:15`、`:161`）；适配器不得把环境变量里的凭证写进日志/台账/报告；子进程环境现状完整继承 `process.env`（`lib/adapters/cli.js:41-45` 未设 `env`）——**已知限制**，新增适配器建议显式 allowlist，但这是实现子单的事，不进本设计。
7. **沙箱只能由宿主钉**：`sandbox/mode` 只能对 DSH 会话 `session.append`（`lib/executor.js:277-291`）；外部进程无宿主级沙箱 → `caps.sandbox=false` → 只读角色拿到「没被钉住」警告，结论绑定副本 commit、改动会被判 `REVIEW_STALE`（`lib/concerto-dispatch-prepare.js:162-171`）。绝不能在适配器里把 `sandbox` 声明成 `true`。

---

## 六、验收判据

### 6.1 可机器断言（`node --test`，无框架）

子单 A（契约归一）必须钉住的最小用例：

1. **注册表**：`resolveAdapter('dsh')`/`resolveAdapter('cli')` 命中且返回模块；`resolveAdapter('nope') === null`；`capsFor('dsh')` 返回副本（改它不影响常量）；`checkCaps('cli', ['sandbox'])` → `{ok:false, code:'CAPS_MISSING', missing:['sandbox']}`；`checkCaps('nope', ['tools']).code === 'CAPS_UNKNOWN_ADAPTER'`（口径同 `lib/executor.js:573-581` 的自检）。**不要求 `resolveAdapter('mock')` 命中**：`ADAPTERS` 是 `Object.freeze({ dsh, cli })`（`lib/adapters/index.js:20`），设计不为测试开生产注册表注入口；假适配器一律走 §6.1 第 3 条的夹具（见那条的偏离说明）。
2. **归一化矩阵**：`normalizeOutcome({stopReason:'completed', report:'x'}).status==='ok'`；`{stopReason:'error'}` → `fail`；`{report:'x'}`（无原因）→ `unknown`；`{stopReason:'completed', report:'  '}` → `unknown`；`{status:'ok'}`（调用方自称 ok 无原因）→ `unknown`。依据 `lib/adapters/index.js:80-89`。
3. **mock 适配器走一次 dispatch**：造一个假执行器（`start` 回 `{childId}`、`onEnd` 在下一 tick 喂 `{childId, stopReason:'completed', lastAssistantMessage:'ok'}`、`list`/`isLive` 齐），在临时 git 仓库里调 `dispatchIssue` 并断言 `result.ok` 与台账 `status:'RUNNING'`——`lib/executor.js:483-518` 的 demo 已经这么干过（fake executor → `dispatchIssue`），可直接复用为测试夹具。再补一条：假执行器经 `normalizeOutcome` 写入 `wait` 终态缓存的 `status`/`report`，与 `onEnd` 消费端（`lib/index-child-end.js:434-435`、`:779` 读 `lastAssistantMessage`/`stopReason`/`exitCode`）的口径对齐——两种形状各走各的，不互喂。**偏离（相对 issue 原文的「一条贯通用例」）**：原要求是「假适配器 → `resolveAdapter` 解析 → 走一次 dispatch → 拿到归一化产出」一条链；本设计**拆成第 1 条（真注册表解析）与第 3 条（假执行器直接进 `dispatchIssue`）**，因为 `ADAPTERS` 是 `Object.freeze({ dsh, cli })`（`lib/adapters/index.js:20`）且不为测试开生产注册表注入口——要让假适配器过 `resolveAdapter` 只能把 mock 塞进生产注册表或新造一个注入 API，后者超出子单 A 的最小范围。真适配器的「解析 → 起 → 归一化」由子单 B/C 的 `test/adapters-<name>.test.mjs` 覆盖（走真实注册名 + `spawnFn`/`run` 注入），假适配器的契约/取消/判活由第 3 条覆盖。
4. **三态判活**：mock 执行器 `liveness` 分别返回 `'alive'`/`'dead'`/`undefined` → `childLiveness` 得 `alive`/`dead`/`unknown`；executor 没有 `liveness` → `unknown`（`lib/executor.js:76-86`；口径同 `test/executor-liveness.test.mjs:33-89`）。
5. **caps 校验**：执行器缺 `sandbox` 且 issue 声明 `caps:['sandbox']` → `CAPS_MISSING` 且不调 `start`；只读角色无 `sandbox` → 警告 + 任务书前插（`lib/concerto-dispatch-prepare.js:160-171`）。

子单 B/C（新适配器）各加 `test/adapters-<name>.test.mjs`，全部用 `spawnFn`/`run` 注入假进程假 RPC，**不依赖真 CLI**（`lib/adapters/cli.js:27` 的 `spawnFn`、`lib/codex-bridge.js:197` 的 `run` 就是为此留的）：断言 `start` 后 prompt 出现在假进程的 stdin；假进程 `close(0)` → 归一化 `status:'ok'` 且 `report` 是 stdout；`close(1)` → `fail` 且 `exitCode:1`；超时 → `fail`（`lib/adapters/cli.js:50`、`:67`）；`interrupt` 后 `stopReason` 落 `fail` 族。

验收命令（每个子单跑）：`node scripts/self-check-constraints.mjs && node --test test/executor-liveness.test.mjs test/executor-signal.test.mjs`，加该子单新增的 `test/adapters-*.test.mjs`。

### 6.2 必须人工确认（机器断言不了）

- codex 独立 CLI 一次性执行的真实命令与 flags（`codex exec` 是否支持 stdin、输出格式、退出码约定）——本仓无调用，**未验证**。
- 桌面捆绑 `codex.exe` 无 local package 的实测（`docs/design-backlog.md:102`）是否在同一版本仍成立。
- `codex queue` 之后本机确实有 drainer 消费（否则永远 `NO_DRAINER`，`lib/concerto-hub.js:1266-1267`）。
- Gemini CLI 的 flags、非交互输出格式、退出码、是否支持续跑——**未验证**。
- 外部 CLI 在 Windows 上是 `.exe` 还是 `.cmd` 包装（后者不可直接 spawn，`lib/concerto-hub.js:1237-1240`）。
- 新适配器在真副本上写代码后，审校结论（`review.sha` 绑定）能否作为无沙箱的兜底被接受。

---

## 七、拆单建议

### 子单 A：执行器契约归一与注册表收紧（先做）

- **写域**：`lib/adapters/**`、`lib/executor.js`、`lib/concerto-dispatch-caps.js`、`lib/tools-concerto-dispatch.js`、`lib/concerto-dispatch-run.js`、`lib/concerto-dispatch-decide.js`、`lib/concerto-dispatch-send.js`、`lib/concerto-writer.js`、`lib/review-preconditions.js`、`test/**`、`docs/design/a6-executor-adapters.md`（只补实现注记）。不动 `lib/concerto-hub.js`、`lib/codex-bridge.js`、`docs/design-backlog.md`（#496 写域）。
- **做什么**：`resolveAdapter` 后校 `caps` 六键齐全（缺 → `CAPS_UNKNOWN_ADAPTER`）；统一 `kind` 必须等于注册键、执行器对象设 `adapter`；`normalizeOutcome` 加自检用例；`lib/tools-concerto-dispatch.js:277` 的 `executorLabel` 改成从执行器对象取（`ex.adapter ?? ex.kind`，拿不到才回落配置）；**五处**判活证据层硬编码一起改（不再一律 `dsh-runset`，`ex?.kind === 'cli'` 与 `executor?.kind === 'cli'` 两种写法都要改）：`lib/concerto-dispatch-run.js:344`（续跑复查）、`lib/concerto-dispatch-decide.js:413`（`probeWriterSlots`）、`lib/concerto-dispatch-send.js:177`（`stillAlive`）、`lib/concerto-writer.js:110`（`claimWriter`）、`lib/review-preconditions.js:135`（`assertReviewerIdle`），对未知 `kind` 单独一档（如 `<kind>-live` 或 `unknown-kind`，具体名子单定）。不做同款改动的 `classify(...)` 调用点：`lib/concerto-rotate.js:134`、`:321` 传的是固定字面 `layer:'rotate'`（与执行器 kind 无关），`lib/session-classify.js:695`、`:721-722` 是自检夹具。
- **验收命令**：`node scripts/self-check-constraints.mjs && node --test test/executor-liveness.test.mjs test/executor-signal.test.mjs test/adapters-contract.test.mjs`。
- **不做会坏什么**：新适配器缺 `caps` 继续被静默放行；派发记录把 Gemini/codex 全记成 `dsh`；判活证据层名冒充 `dsh-runset`，审校看错证据来源——五条判活路径（派单续跑复查、写者名额探测、投递失败回查 `stillAlive`、`claimWriter` 换绑判活、审校/审计前置 `assertReviewerIdle`）在对 Gemini/codex 等非 cli 适配器判活时全会被记成 `dsh-runset`，连这五处一起改才算堵住。

### 子单 B：Gemini CLI 适配器

- **写域**：`lib/adapters/gemini.js`（新）、`lib/adapters/index.js`、`lib/runtime.js`、`test/adapters-gemini.test.mjs`（新）、`docs/design/a6-executor-adapters.md`（实测结果回填）。
- **做什么**：`name='gemini'`、`caps` 六键（仅 `interrupt:true`）；`start` 复用 `lib/adapters/cli.js` 的 stdin 喂 prompt 形状；`wait`/`interrupt` 同形；`runtime.js` 加「按 adapter 名选执行器」入口（当前只有 `config.executor.command` 一条，`lib/runtime.js:48-52`）；测试全用 `spawnFn` 假进程。
- **验收命令**：`node scripts/self-check-constraints.mjs && node --test test/adapters-gemini.test.mjs test/executor-liveness.test.mjs`。
- **不做会坏什么**：Gemini 只能靠通用 `config.executor.command` 顶上，没有自己的 `caps`、判活证据与超时/中断约束；真用起来与 cli 没有区别，但出问题查不到「是 Gemini 的适配器，还是通用 cli」。
- **不在本子单**：Gemini 桌面端（`Gemini.exe`）没有本地会话接口（`docs/mcp-a2a-design.md:93-102`），不做窗口层驱动；它若要做只归席位侧（§4）。

### 子单 C：codex 执行器适配器（独立 CLI，不碰 thread 模式）

- **写域**：`lib/adapters/codex.js`（新）、`lib/adapters/index.js`、`lib/runtime.js`、`test/adapters-codex.test.mjs`（新）、`docs/design/a6-executor-adapters.md`（实测结果回填）。不动 `lib/codex-bridge.js`、`lib/concerto-hub.js`（thread 模式归席位侧，见 §4 与 #496）。
- **做什么**：`name='codex'`、`caps` 六键（仅 `interrupt:true`）；参数按 6.2 实测结果定；`wait` 产出走 `normalizeOutcome`（stdout+退出码）；用 `lib/codex-bridge.js:197` 同风格的 `run` 注入做测试；`docs` 回填实测命令与限制。
- **验收命令**：`node scripts/self-check-constraints.mjs && node --test test/adapters-codex.test.mjs test/codex-bridge.test.mjs test/executor-liveness.test.mjs`。
- **不做会坏什么**：派单链路上 codex 只能冒充通用 cli，`caps` 与判活证据都缺失；thread 模式（`codex app-server` 的 `turn/*`）仍只在席位侧（当前 `codexAdapter` 只有 `send`/`probe`，无 `turn` 终态读回，见 §3.1），永远走不到「codex 当 worker」的验收。**后续单（常驻 thread 当 worker）**：先补 `turn/start|interrupt` 客户端与 `turn` 终态 → `normalizeOutcome`，再按 `docs/mcp-core-service-design.md:161-164` 分自有线程/桌面共享线程，别在此子单里做。
