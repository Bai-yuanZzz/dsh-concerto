# 冻结落盘 · 判活 / 写权 / 记账（2026-12-08 16:56）

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。

用户令：这三层整体冻结，等状态机设计定稿后再动。本文只记**现场事实**，不含设计结论——设计在别处讨论。

## 一、冻结执行状况

| 单 | 状态 | 处理 |
| --- | --- | --- |
| #169 判活三态整改 | **已合并（不可逆）** | 冻令到达前已合进主干 `2754ce4`，我实测 `npm test` 477/477 绿、生产 `marks.json` 未被弄脏。不能再「暂停」，只能选择保留或回滚。 |
| #170 写盘失败分级 | REVIEW，停 | 二审会话在跑（只读草稿副本，不写盘）；解冲突成果 `752ee96` 留在副本里，不丢。**不合并**。 |
| #172 假失败→双写者 | READY，未开工 | 曾有一个 worker 起来改了两个文件（未提交、未验证），已叫停并 `git checkout -- .` 清干净；过程稿存 `%TEMP%\172-aborted.diff`。台账回 READY、无 childId。 |
| #171 留档后当空表 | READY | 归入冻结（读路径属记账层），不派。 |
| #166 `set work=副本` 造假台账 | READY | 归入冻结（记账落盘），不派。 |
| #173 审校覆盖率闸 | READY | 判定**不属**这三层（它管合并闸的置信度，不碰判活/写权/记账），可继续；有异议随时叫停。 |
| #165 changelog 判据 glob / #168 派生写域 | READY | 属「其它」，可继续。 |

## 二、现场事实（来自被叫停 worker 的读数，均未经执行验证，仅作设计输入）

1. **追回判定在 `lib/concerto-dispatch-run.js` 的 `decidePlan`**：把 `isLive` 传给 `decideDispatch`；DSH 执行器的 `isLive`（`lib/executor.js:137-144`）判据是 `agents.get()` ∪ **启动时缓存的 continuable 目录快照**。已结束的 continuable 子会话仍在该快照里 → 返回 true → `mode:'reuse'` → 走 `ex.send`。
2. **`REUSE_FAILED` 只有一个出口**：`lib/concerto-dispatch-send.js` 的 `sendExisting` 里那个 `catch (error)`，文案带 `error.message`（`throwIfAborted` 由此泄漏）。该 catch 覆盖 `getInjection` / `memoryFor` / `ex.send` 全部步骤 —— **现有代码区分不出失败发生在「消息已投递」之前还是之后**。
3. **追回失败在上层是终局**：`lib/tools-concerto-dispatch.js:134-147` 直接 `return {ok:false}`，不再尝试新建，也没有任何代码回头检查旧会话是否已被唤醒。
4. **两个执行器对同一个 `isLive` 回答的是不同问题**：CLI 执行器只认本进程 `live` 集合（跨进程历史会话一律 false），DSH 执行器认「目录里有没有它」。同名两义。
5. **`childLiveness` 判 dead 需要 `parentId`**，唯一来源是会话标记 `markOf(childId)?.parentId`；`tools-concerto-dispatch.js` 登记时写了 `parentId: parent.id`。标记读不到 → 一律 `unknown`（`lib/executor.js:158-173`）。
6. **在飞计数包含被派单这条 issue 自己**：`runningCount(issues)`（#221 之后在 `lib/concerto-dispatch-decide.js:256`）按 `status=RUNNING` 数，`decidePlan` 的 queue 闸与 `startNew` 的 maxGroups 闸当时都直接用它 —— 「RUNNING 但会话已死」的单重派时会被自己那一行挡住（`TOO_MANY_GROUPS` / `REPO_QUEUED`）。**#221 已修**：两道闸改数活写者（`probeWriterSlots`，同文件 `:348`；LIVE/UNKNOWN 计 1、DEAD 计 0），`runningCount` 退回台账视图。
7. **`lib/tools-concerto-dispatch.js:162-173`**：`markChild` 只在 `MARK_NAME_TAKEN` 时转结构化回执；其它错误（`MARKS_READ_FAILED` / `MARKS_WRITE_CONFLICT` / `MARKS_LOCK_TIMEOUT`，见 `lib/session-roles.js:306-317` 只放行普通 IO 失败）在 `:170` 原样 throw，而 `trackConcertoChild` 在 `:173` —— 抛出时子会话已建出，且既无身份登记也无在飞登记。
8. **`lib/tools-op.js:24-38`**：无论是否传显式 `sessionId`，都会把 `issue.childId / reviewerChildId / auditorChildId` 一并 push 进 `keys` 再交 `unmarkChildren` 整批删 —— 显式点名抹一个会话时，连带抹掉该单其它登记，与「谁还活着」无关。

## 三、对齐结论（2026-12-08 17:00，来自状态机设计方回信）

### 四个决定
1. **#169 保留，不回滚**。冻结解除范围加一条：它留下的「判活无唯一入口」是现状，**不许在它基础上再叠局部修补**；等 #172 那批把 `classify()` 收编时一起换。
2. **UNKNOWN → 自动拒绝 + 报告，定案**。拒绝理由必须写明缺哪条证据（E1 查了什么、E2 归属在哪断的），不许只回一个码。
3. **`classify()` 不缓存，定案**。不缓存 ≠ 不记录：每次判活把证据快照写观测日志（时间、依据 E1/E2、输入集合、结论），事后能区分「判错」与「当时证据不足」。
4. **#173 不属三层，继续；#165/#168 照常。**

### 八条读数的落点
- **读数 1**：启动时的 continuable 快照降级为 **E4**——最多证明「曾经可续」，永不足以判 LIVE；`classify()` 的 E1 只认实时运行集。要写成判据：任何「快照 ∋ sid ⇒ LIVE」的路径都是 #172-1 同根。
- **读数 2+3**：reuse 按投递阶段建模，两个显式出口 `REUSE_BEFORE_DELIVERY`（可安全重试）/ `REUSE_AFTER_DELIVERY`（消息可能已到，禁止自动重试，只能报告 + 人工决定）；失败路径必须回头对旧会话再跑一次 `classify`，`LIVE` ⇒ 回执改报「假失败但会话活着、单据仍有效」。终局失败从状态机里消失。
- **读数 4**：`classify` 执行器中立——E1 定义为「该会话此刻能否接消息」，接口一次回答，两个执行器各报自己的原始集合，聚合在 `classify` 里。
- **读数 5**：确认现状（marks 缺失 ⇒ unknown），E3 只做佐证。
- **读数 6**：在飞计数改派生 `runningCount = count(childId classify==LIVE)`；「RUNNING 但会话非 LIVE」是新形态**台账孤儿**，查询时派生标 `stale`、**不落库**、不许挡重派，但必须出现在待合并区/心跳的风险行。
- **读数 7**：ORPHAN 补登——`markChild` 任何 `MARKS_*` 失败时照样 `trackConcertoChild`，并落最小登记 `{issue, childId, registration:"incomplete"}`，回执明说「会话已建、登记未落」；全部 `MARKS_*` 转结构化回执，不许原样 throw。
- **读数 8**：拆两个 API——`unmarkOne(id, sessionId)`（显式点名，只动这一个）与 `unmarkForIssue(id)`（按单批量，含三个 childId 键）；`tools-op` 按有无 sessionId 路由，兼职函数取消。

### 解除冻结的条件
设计方把以上定稿写成 `docs/state-machine-design.md`（证据分层表 + 三层状态图 + 每条不变量的判据化写法）之后：#172 按新语义重写任务书再派；#170 解冲突成果留现场等记账层定稿；#171/#166 同理。**doc 落地前维持冻结。**

## 四、#170 二审的四条发现（2026-12-08 17:00，冻结输入，不据此改代码）

二审在草稿副本里审的是**合并后现场** `752ee96`（8 文件 +289/−58），结论 PASS，但两条「中」直接命中读数 7 的 ORPHAN 缺口：

| 严重度 | 文件:行 | 发现 | 证据状态 |
| --- | --- | --- | --- |
| 中 | `lib/tools-concerto-dispatch.js:162-173` | 派单 create 路径 `markChild` 的 `MARKS_PERSIST_FAILED` 在 `:170` 逃出，`:173 trackConcertoChild` 不执行：子会话**已建出**，账本无 childId、在飞表无记录、结算没处回写（单卡 RUNNING）。回执只有异常，没说「子会话 X 已起」 | 已观察 |
| 中 | `lib/index-child-end.js:107-113` | 结算侧 `unmarkSettled` 把 `MARKS_PERSIST_FAILED` 吞进 info 日志：登记撤回失败后内存没了、盘上还在，下个进程会把它当活会话继续追发约束 | 已观察 |
| 低 | `lib/session-roles.js:127` | 文案硬断言「本次登记没在盘上」；Windows 上 `renameSync` 抛 EPERM 时目标可能已被替换，而代码按 `committed` 一律判未提交。方向（必须抛）正确，文案宜写「大概率没在盘上，重跑写口」 | 已观察；EPERM-但已提交现场未构造 |
| 低 | `lib/session-roles.js:586` | `persistMark` 的 `{persisted,verified}` 在 `markChild` 被丢弃（`return mark`），`verified:false` 到不了 `code_op set childId`；上层「能选」只在 `updateMarksFile`/`persistMark` 层成立 | 已观察（全仓 grep 过调用点） |

二审反证是真实执行过的：把重试门槛 `attempt <= 1` 改 `< 1` → 用例①红；把 `throw marksPersistFailed` 改 `return {persisted:false}` → 用例②与 `marks-concurrency` 的 #170 用例同时红。
二审**未执行**全量与 `node --test`（runner 自身 spawn → `spawn EPERM`）——与 #173 是同一个沙箱限制，两处独立观察，可作为 #173 判据的第二个现场样本。

## 五、三条补充定稿（2026-12-08 17:02，设计方回信）

### 5.1 stale 与 ORPHAN 的判据写死
- **stale**（派生标记，不落库）：`status==RUNNING && childId 非空 && classify(childId)!==LIVE`。childId 为空的 RUNNING **不算 stale**——它进 ORPHAN 侧。
- **ORPHAN 两级**：
  - ①**登记孤儿**：有 childId、`classify` 不可判或非 LIVE、单未 DONE —— 即最小登记 `registration:"incomplete"` 那批，出口是运维回收；
  - ②**无登记孤儿**：会话在 E1 里活着但任何台账/标记都找不到归属 —— 靠对账扫描发现（E1 全集 ∖ 台账 childId 并集），每次心跳跑一次，**只报告不处置**。
- 两级都不许进自动追回。
- #172 现场（建了会话、没登记）属 ① 的前身：catch 里手里有 childId 就落 ①；进程死在 catch 之前就变 ②，由对账扫描兜底。

### 5.2 CLI live 文件算 E1，但必须带新鲜度
- E1 定义不变，加传输约束：**一切 E1 来源必须带时间戳**，`classify` 的结论从 `LIVE` 变成 `LIVE(asof T)`。
- `T` 超过新鲜度阈值（建议 30s，由 CLI 心跳写 `runtime/live-<executor>.json` 的间隔决定）⇒ 降级 **UNKNOWN，绝不降 DEAD**。
- 这是 E1 的传输通道而非缓存：缓存是「拿旧答案当新证据」，这里是「证据自带有效期，过期就不信」。
- 判据化：任何 `LIVE(asof T)` 且 `now-T > 阈值` 被当成 LIVE 使用的路径 = 违反。

### 5.3 新不变量：清账失败必须留墓碑 + 复用语义定死
**来源**：#170 二审第二条发现（`lib/index-child-end.js:107-113` 吞 `MARKS_PERSIST_FAILED`）。
- 结算侧 unmark 失败时，**登记原地保留并落 `settled:true` 墓碑**——「内存没了盘上还在」之所以危险，是因为下个进程把残登记当活会话追发；墓碑让它变成「明确已结算」，复用前置直接拒绝。
- 复用语义（「追回」这个词退役）：

| classify | 动作 |
| --- | --- |
| `LIVE` | 允许复用（给活会话发消息） |
| `DEAD` | 不许静默复用 → 「新会话 + `rebind:true`」，**DEAD 证据即 rebind 凭据**（接台账已有的 rebind 留痕机制） |
| `UNKNOWN` | 拒绝，理由写明缺哪条证据 |

### 5.4 两条实现风险 —— 已裁定（2026-12-08 17:04）

**风险一：墓碑走独立追加通道（采纳，不变量保持全称）**
- 墓碑落 `runtime/settled-<executor>.jsonl`：单行 append、不进整表读改写、不共用目录锁、幂等（重复追加同一 childId 语义不变）。整表那条路径不再承担墓碑职责。
- 不变量仍是「**清账失败必留墓碑**」，但写明论域：**append 通道自身可写**的场合。连单行 append 都失败（盘满到 `O_APPEND` 都进不去）⇒ 存储层整体失效，按 `MARKS_PERSIST_FAILED` 现有上抛语义处理，**不算违反不变量**，但必须出现在回执与观测日志里。**「尽力留墓碑」不存在**，只有「物理保证 + 全局失效例外」。
- 墓碑进入证据集，是 E3 之上的覆盖层：**settled 墓碑命中 ⇒ 复用一律拒绝，优先级高于 marks 表说什么**。读取侧合并 marks + tombstones，墓碑只增不减、无删除操作。
- 判据化：① 存在 `{childId, settled:true}` 墓碑而复用被允许的任何路径 = 违反；② unmark 失败且 append 通道可写但无墓碑落盘 = 违反。

**风险二：跨进程 CLI 永不复用（采纳，明写 + 反操纵条款）**
- 明写：跨进程 CLI 会话按设计**永不复用**；live 文件 ≥30s 未刷新是**正常终态**不是慢性故障，**禁调阈值**。
- 追加反操纵条款：**live 证据的写者唯一**。`runtime/live-<executor>.json` 只允许执行器心跳进程写；任何调用方路径通过触碰该文件使 `classify` 从 UNKNOWN 变 LIVE = 违反 —— 否则「刷新一下就能复用」会成为真实存在的优化路径，E1 传输通道退化成可操纵的证据源。
- 判据化：`classify` 的 LIVE 结论所依据的时间戳，其写入者必须是执行器心跳，其它来源一律视为 **E4**；任何把「刷新 live 文件」作为达成复用手段的 diff = 违反，审校直接 FAIL。

**unmark 连坐**：现场已发生过一次（`lib/tools-op.js:24-38`），双 API 拆分随 #172 重写任务书走，不再额外验证。

## 六、这两条事实对状态机的直接影响（只陈述约束，不做设计）

- 事实 1+4 说明：「可追回」与「此刻在跑」是两个不同问题，而代码里只有一条 `isLive` 同时回答两者。三态分类若要有唯一入口，需要先决定**调用方问的是哪个问题**。
- 事实 2 说明：`REUSE_FAILED` 的语义本身是「不知道成没成」——按用户的 UNKNOWN 一等公民原则，它天然属于 unknown，不该是终态。
- 事实 6 说明：在飞计数与判活是耦合的，判活改三态后，`runningCount` 必须能从 `classify` 派生，否则会出现「已死的 RUNNING 单挡住重派」。
- 事实 7+8 说明：会话一旦建出来就必须被登记（外部资源不可回收），以及「显式点名」与「按单批量」必须是两个 API。
