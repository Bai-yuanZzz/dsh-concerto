# 会话生命周期状态机设计（v1 · 已过目落地）

状态：设计方过目稿 v1，主管（本会话）过目后落库。落库动作为**原文照抄**，未改动任何条款；主管的异议集中在 §10「待裁定问题」，不混入正文，避免过目稿与落库版分叉。
来源：2026-12-08 冻结对齐（[liveness-freeze-2026-12-08.md](liveness-freeze-2026-12-08.md) §5 + 两轮回信）。
范围：判活 / 写权 / 记账三层；审校结论绑指纹（REVIEW_STALE）不在本篇。行号基准：按 main `98394ee` 取（#250 全篇重取）。

## 1. 证据分层

| 层 | 来源 | 能证明什么 | 约束 |
|---|---|---|---|
| E1 | 实时运行集 + live 文件（`live:[{sid,parentId,at}]` **及 gone 区** `gone:[{sid,parentId,at}]`） | 此刻能否接消息；gone 区命中即「已显式声明终结」 | **必须带时间戳**，结论形如 `LIVE(asof T)`；`now−T > 阈值` ⇒ 降 UNKNOWN，绝不降 DEAD。gone 区与 live 区同文件同写者 |
| E2 | 心跳文件 gone 区的 `child→parent` 映射（**载体是心跳文件，不是 marks**） | 只用于 DEAD 判定 | **gone 只在「结算 / 中止」时显式写入，禁止由「live 里消失」推断**；判死全程不回查 marks（E3 永不单独判活/判死的老规矩不变） |

- **E2 父子归属（只读佐证，禁止自证循环）**：只允许回答「这次观测里，父的执行器运行集是否存在该子 id」这一事实问题；**禁止向被判定方或其父会话询问作为判据**。E2 只能把 UNKNOWN 加强为 LIVE，**不得单独判 DEAD**。
| E3 | 账本登记（marks） | 曾经存在过，仅此而已 | 只做佐证，永不单独判活 |
| E3′ | 墓碑通道（`runtime/settled-<executor>.jsonl`） | 明确已结算 | 覆盖层：命中 ⇒ 复用一律拒绝，优先级高于 marks 表 |
| E4 | 启动时快照、缓存 | 永远不是证据 | 写死：任何「快照 ∋ sid ⇒ LIVE」路径 = #172-1 同根违反 |

- E1 写者唯一：`live-<executor>.json` 只允许执行器心跳进程写；任何调用方触碰它使 UNKNOWN→LIVE = 违反（E1 传输通道退化为可操纵证据源，视为 E4）。
- 阈值默认 30s，随执行器心跳间隔定；**不是运行时可调旋钮**。跨进程 CLI 会话按设计**永不复用**；live 文件过期是正常终态，不是慢性故障。

## 2. classify() 契约

- **唯一入口**：所有判活调用方只准问 `classify(sid)`，散落的「看运行集/看 marks/看 childId」全部收编。
- **执行器中立**：E1 统一定义为「该会话此刻能否接消息」；两个执行器各报原始集合，聚合在 classify 内。同名两义取消。
- **不缓存**，但**必须记录**：每次结论连证据快照（时间、依据层、输入集合、结论）写观测日志——事后能区分「判错」与「当时证据不足」。
- 返回：`LIVE(asof T)` / `RESUMABLE` / `DEAD` / `UNKNOWN(缺哪条证据)`。UNKNOWN 理由必须具体：E1 查了什么、E2 归属在哪断的；不许只回一个码。

## 3. 判活四态与未知处置

```
sid ∈ live ∧ 新鲜                          ⇒ LIVE(asof T)
执行器亲见进程退出（CLI gone：sid ∈ gone）  ⇒ DEAD
执行器说没在跑 ∧ 会话日志最后一次 turn/end 正常收尾 ⇒ DEAD（结算式结束）
执行器说没在跑 ∧ 最后一轮 turn/start 没收尾 / turn/end 非正常收尾 ⇒ RESUMABLE（被中断，能续跑）
其余（既不在 live 新鲜集，也没有结束记录）  ⇒ UNKNOWN → QUARANTINED
```

**判定顺序固定，不许重排。** 反例：会话进程崩了、没来得及写 gone ⇒ 它落进最后一行，是**隔离**不是判死，自动路径不许回收。
理由：gone 由写入者明确声明，是**观测**；「live 里没有」只是**缺失**，缺失不能当死亡证据（E4 那条不变量管的就是这个）。

**RESUMABLE（#224，第四态）**：DSH 执行器的 `dead` 只证明「没在跑 ∧ 在它自己的父目录里找得到」，它不区分
「结算式结束」与「被宿主重启杀掉的中断式结束」—— 两者在目录里长得一模一样。#187 现场就是这样：会话可续跑，
却被当尸体换绑，白扔一个还在的会话。所以 DSH 的死证要再读一次**会话日志自己的结束记录**（真字段，不是推断）：

- 落点 `<DSH_HOME|~/.dsh>/sessions/<workspace>/<sid|session-<sid>>/session.v4.jsonl.zstd`，多帧 zstd，帧按 JSONL 行边界追加；
- 每行 `{seq, type, data}`：`turn/start` 开一轮、`turn/end` 收一轮，`turn/end.data.reason.kind` 说明为什么停；
- 最后一次 `turn/end` 落在最后一次 `turn/start` 之后 ∧ 它的 `reason.kind` 属「正常收尾」（唯一出处：
  `lib/dispatch.js` 的 `stopReasonText`：`completed`/`end_turn`/缺省）= 结算式 ⇒ DEAD；
- 有 `turn/start` 没收尾，或 `turn/end` 是 `error`/`aborted`/`interrupted` 一类 = 中断式 ⇒ **RESUMABLE**；
- 日志找不到 / 解压失败 / 没有 `turn/start` = 判不出 ⇒ **UNKNOWN**（缺失不得当死亡证据）。

CLI 的 gone 仍是写入者亲见进程退出，语义不变、直通 DEAD —— 第四态只为 DSH 那条推断式死证而存在。

UNKNOWN 是一等公民，下游固定三拒且调用方无权覆盖：不复用、不换绑、不释放写权。
集合/日志溢出（如 CLI gone > 1024）⇒ UNKNOWN，不许「读到哪算哪」。

- 对外判定是**四态**（#224 加了 RESUMABLE）；UNKNOWN 的**落地形态**名为 `QUARANTINED`（隔离区），不是第五种判定。
- RESUMABLE 与 UNKNOWN 不同：前者有证据（打断）且可续跑，后者没证据（判不了）。两者都占名额、都不许换绑 —— 但 RESUMABLE 该被唤醒，UNKNOWN 只能等人工。
- 理由：撞车（两会话写同一副本）= 不可逆数据丢失；锁死（副本暂不可用）= 可逆可用性损失。故 UNKNOWN 一律取「保留 + 人工出口」，**「判死并回收」这条边在自动路径上不存在**。

## 4. 写权层与复用语义（「追回」退役）

- 不变量：一个副本同一时刻至多一个 `WRITING`。
- 复用四态表：

| classify | 处置 |
|---|---|
| LIVE | 允许复用（= 给活会话发消息） |
| RESUMABLE | 允许复用（= 唤醒原会话续跑，不是「还活着」）；换绑拒 `CHILD_RESUMABLE`（#224：没结算的会话不许被新会话顶掉） |
| DEAD | 禁止静默复用；走新会话 + `rebind:true`，**DEAD 必须有结束记录**（CLI = `sid ∈ gone` 亲见退出；DSH = 会话日志最后一轮正常收尾的 `turn/end`），无结束记录一律 UNKNOWN → QUARANTINED |
| UNKNOWN | 拒绝，理由写明缺哪条证据 |

- 墓碑命中（E3′）⇒ 无论上表说什么，拒绝。
- **归属回落（#185）**：E2 探测地址优先取**派单方自己的会话 id**（`lib/concerto-dispatch-run.js` 的 `dispatcherId`），会话标记的 `parentId` 只当兜底。标记是生命周期产物，结算时会被抹掉 —— 所以**回落只在标记仍存在时才有值；标记不存在时回落为空 ⇒ 缺 E2 ⇒ UNKNOWN（三拒）**，不许拿别的会话去凑。`parent` 为空的调用在阶段①就回 `NO_PARENT`（不建副本、不起会话、一次判活都不问），根本走不到回落。
- ORPHAN 两级，均不进自动追回：
  ① 无法独立判死：**隔离（QUARANTINED）**——保留副本、发告警、待合并区标「待接管」；自动路径永不回收。人工出口：`rebind:true` 强制接管（§4 §10.1(c) 三要素）；
  ② 无登记孤儿：E1 里活着但台账/标记找不到归属 —— 心跳对账扫描（E1 全集 ∖ 台账 childId 并集）发现，只报告不处置。
- **强制接管（问责三要素，与 10.1 的口径无关，始终成立）**：`rebind:true` 的人工出口保留，但必须留痕三要素——台账 rebind 记录加 `operator`、待合并区显示「已换绑」、对旧 childId 落墓碑 `{settled:true, forced:true}`（依赖 §5 墓碑通道）。**CLI gone 映射判死（原方案 a）已由 §14 收回 A 的范围**，见 §14。

## 5. 记账层

- 读完整性：读失败 → `BAD_FILE` → **复制**留档（`marks.json.bad-<ts>`，原文件留原位）→ 直接抛 `MARKS_READ_FAILED`，本次写**整笔中止**。既没有「当空表继续写」这条边，也没有「留档后重试读」这条边（#171：改名留档会让活表变「不存在」，下一条写读到 ENOENT 就当合法空表，别人的键只剩 `.bad` 里那一份）。
- 写完整性（按**提交点**分流）：分诊只留一处，在 `writeMarksFileWithRetry`。
  未提交（write/rename 失败）→ 重试一次 → 仍败抛 `MARKS_PERSIST_FAILED`（真没落盘，重跑写口可纠正）；
  已提交、**读回字节不等** → `MARKS_WRITE_CONFLICT`（盘上是别人的字节 = 真并发写，重放会再撞，本次不重放）；
  已提交、**读回自己抛错**（Win32 上 `EPERM`/`EBUSY` 是常态）→ **软成功** `{persisted:true, verified:false}`（#170/#193）：
  盘上大概率就是本次字节，只是没法确认。`marks` 分诊读的是物理标记 `readbackMismatch` / `verifyFailed`，不做 errno 文本匹配；
  `writeFileAtomic` 另带 `committed:true`（rename 已成功）作为对外分类契约，由 `test/marks-readback-unverified.test.mjs` 直接断言，当前 `marks` 侧不读它。
  这条条件**只有一套语义**（#179 复审裁定）：不另造错误码，`verified:false` 如实透给回执。
  回执侧：`incomplete` = 没落盘（要换新 childId 重登记，旧键别复用）；`unverified` = 已提交未复核（键照常可用，
  **别重放这次派单、别换新 childId**，要复核就重跑同一条登记写口）。
- 落盘先于拒绝：同批字段先原子写完，拒绝只发生在回执层；childId 校验失败不许吞同批其它字段。
- ORPHAN 补登：`markChild` 写整表失败照样 `trackConcertoChild`，并落最小登记 `{issue, childId, registration:"incomplete"}`，
  转结构化回执、不许原样 throw。覆盖面（#179/#247）：`PRODUCTION_WRITE_REFUSED`（根本不许写）照旧上抛，
  catch 里其余失败一律落 `incomplete` —— 已确认的码是 `MARKS_PERSIST_FAILED` / `MARKS_WRITE_CONFLICT` / `MARKS_READ_FAILED` / `MARKS_LOCK_TIMEOUT`，
  外加无 `code` 的未分类异常（回执里 `registrationError` 记它的 `code`）。
  「已提交未复核」**不进 catch**（软成功从返回值走），所以不会被降级成 `incomplete`，也就不会诱使换新 childId 重登记。
- **墓碑（清账失败必留）**：结算侧 unmark 失败 → 单行 append 追加 `{childId, settled:true}` 到 E3′ 通道；不进整表读改写、不共用目录锁；重复追加幂等。论域：append 通道自身可写的场合；连 append 都失败 = 存储层全局失效，按 `MARKS_PERSIST_FAILED` 上抛（出现于回执与观测日志），不算违反不变量。不存在「尽力留墓碑」。
- **墓碑压缩（只增不减的口径）**：**压缩不是自动行为**：本节只是手动运维命令的规格，心跳、CI、任何单都不得调用它。压缩判据三条同时成立——该 childId 在 marks 表已确认不存在 ∧ 该 issue 已 DONE ∧ 超过 7 天（常数，不是旋钮）。产物 `settled-<executor>.ckpt` 记录折叠到某 offset 为止，原始行整段删除——**删的是已折叠行，不是墓碑语义**，只增不减在语义上仍成立。压缩者与写者同一身份（执行器心跳），无第二个写者。压缩次序：先写含折叠条目的新 ckpt，再删 offset 前的原始行；两步间崩溃 ⇒ 行被再次折叠，幂等。读取侧合并 ckpt + tail 行。执行入口 `scripts/settled-compact.mjs`，由运维手动跑；**不实现自动压缩器**。理由：压缩对磁盘做有损写、判据断言的是存储层状态，收益（半年几条日志行）远小于风险与桩测试成本。
- **bootId 身份隔离**：live 文件名编入进程身份：`runtime/live-<executor>-<bootId>.json`，bootId 仅本进程启动时生成并只活在内存。classify 只认与本进程 bootId 匹配的文件 ⇒ 跨进程一律 UNKNOWN（「跨进程永不复用」由构造落实，不靠自觉）。伪造需先知 bootId。判据：**任何读取 `runtime/live-*.json` 却不校验文件名 bootId 的路径 = E4 污染**。DSH 执行器走进程内运行集，无需该文件。
- **心跳文件的自动清理（与上面那条墓碑压缩无关）**：`live-*.json` 每个 CLI 进程新建一个、进程退出后没人回收，是只增不减的（#252 实测攒到 77 个，全是自检留下的 `sid:'same'`）。插件启动收敛时调 `sweepStaleLiveness()`：只删 mtime 超过 7 天的 `live-*.json`，判据只有文件名 + mtime、不解析内容；删错的代价是那次判活退回 UNKNOWN（保守拒绝），不会变成假 alive/dead。墓碑 `settled-*.jsonl` 不归它管 —— 上面那条墓碑压缩口径不变，仍只手动跑。
- **rebind 恒用新 childId**：换人即新会话，不存在「复用旧 childId 的 rebind」。墓碑因只增不减而永久拒绝旧 childId 的复用，语义干净，不引入「已消费」可变状态。

## 6. stale 与对账

- stale = **派生标记，不落库**：`status==RUNNING && childId 非空 && classify(childId)!==LIVE`。childId 为空的 RUNNING 不算 stale，进 ORPHAN 侧。
- stale 不挡重派，但必须出现在待合并区/心跳风险行。
- 在飞计数派生（#221 落地）：并发闸数的是**活写者**，不是 status 字符串 ——
  `probeWriterSlots()`（`lib/concerto-dispatch-decide.js`）逐单 `classify()`：LIVE 计 1、DEAD 计 0、
  UNKNOWN **计 1**（缺失不是死亡证据，#174 的规矩压过本条原先的 `count(==LIVE)` 写法：判不出来就少派）。
  DEAD 只在计数里释放名额，**不改 status**、不自动 rebind（那是结算/人工的事）；
  `runningCount()` 退回「台账视图」（RUNNING 行数，面板/回执用）；三处闸都不再用它。
  #222 收口了最后一处例外：备单闸 `prepareIssue`（`lib/concerto-dispatch-bind.js:240`）同样改走
  `probeWriterSlots()`（`lib/concerto-dispatch-bind.js:260`），放行时把尸体的 DEAD 结论写进回执
  （`deadWriterNote`，`lib/concerto-dispatch-bind.js:271`）；判活装置由调用方注入 —— `code_op submit` 传
  `ex: executorFor(parent)` 与 `parentId`（`lib/tools-concerto-dispatch.js:94`，跟派单同一个执行器）。**没传执行器时一律 UNKNOWN ⇒
  按占用拒**：那是「判不出」，既不是「活着」，也不许退化成「数 status 全放行／全占用」。（行号按 main `c444553` 取，#179 复审重取）

## 7. API 面

- `unmarkOne(id, sessionId)`：显式点名，只动这一个三元组；归属判不出 ⇒ 拒（`MARK_OWNERSHIP_UNKNOWN` / `MARK_OWNERSHIP_MISMATCH`）。
- `unmarkForIssue(id)`：按单批量（含三个 childId 键）。tools-op 按 sessionId 有无路由，兼职函数取消。

## 8. 不变量清单（判据化，可直接进判据引擎）

- I1 证据唯一：任何以 E3/E4 单独推出 LIVE 的路径 = 违反。
- I2 写权唯一：一个副本同时两个 WRITING = 违反。
- I3 事务边界：会话建出而登记缺失且无 `registration:"incomplete"` 补登 = 违反。
- I4 读完整：BAD_FILE 后未留档 / 留档时动了活表（改名而非复制）/ 留档后仍按空表写 = 违反。
- I5 写完整：任何「告警后返回成功」路径 = 违反。
- I6 点名抹除：unmarkOne 波及点名三元组之外的键 = 违反。
- I7 复用前置：墓碑命中仍复用 = 违反；UNCLASSIFIED 即复用 = 违反；跨进程 CLI 复用 = 违反。
- I8 落盘先于拒绝：childId 拒绝吞同批字段 = 违反。
- I9 溢出即未知：E1 集合溢出被判成 DEAD/LIVE = 违反。
- I10 写者唯一：非心跳进程写 live 文件 = 违反；把「刷新 live 文件」当复用手段的 diff = 违反，审校直接 FAIL。
- I11 自动路径无「判死并回收」边：**DEAD 必须有 gone 记录**（`sid ∈ gone`）；无 gone 一律 UNKNOWN → QUARANTINED。「live 里没有」不构成 DEAD 证据。

## 9. 迁移

1. #172 重写任务书按本文语义：三态回执（含失败后回查 classify==LIVE ⇒ 报「假失败但单据有效」）、ORPHAN 补登、双 API、tombstone 通道。classify() 收编在同一批完成。
2. #170（写失败三态）/#171（BAD_FILE）/ #166（set work=副本）解冻条件 = 本文落库 + 各自任务书按对应小节重写。
3. #169 已合入主干，保留；「无唯一入口」现状不在其上叠修补，随 #172 收编。

## 10. 待裁定问题（主管过目意见，不阻塞落库）

原文已按过目稿落库；下列是主管在对照代码现场后提出的异议，需要设计方裁定后才进正文。

### 10.1 【阻塞级】CLI 执行器没有 E2，所以「死会话的副本写权永久无人可接」

§3 判 DEAD 需要 `sid ∈ parent(sid)`，而 E2 的证据来源是**文件系统父子归属**；`lib/executor.js` 的 CLI 分支只有本进程 `live` 集合与 `gone` 集合，**没有任何父目录归属信息**（`parentId` 只存在于 marks 表，属 E3，按 §1 不能单独判死）。

后果链：
1. CLI 会话崩溃 → 进程重启后 E1 里没有它（live 文件是新进程写的，旧文件已过期）→ UNKNOWN；
2. UNKNOWN ⇒ §3 固定三拒，含**拒释放写权**；
3. 于是那个副本永远存在一个「幽灵 WRITING」，新会话拿不到写权 —— **死锁，且没有运维出口**（§4 的运维出口只给了 ORPHAN ①级登记孤儿，而这里登记是完整的）。

需要裁定其一：
- (a) 给 CLI 执行器补一条相当于 E2 的证据（例如执行器把 `childId → parentId` 与 bootId 一起写进 live 文件，让它成为**E1 的组成部分**而非 E3）；
- (b) 承认 UNKNOWN 可以释放写权，但必须「人工确认 + 留痕」，作为第四个下游动作（会打破 §3「固定三拒」的表述，需要改文字）；
- (c) 明确该场景由运维命令强制接管（`rebind:true` + 显式 `force`），并在 §4 ORPHAN 表里新增第三级。

我的倾向是 (a)：让 E1 自带宽 `parentId`，判死不用回到 marks，既符合「E1 定义 = 此刻能否接消息」的扩展，也不需要给 UNKNOWN 开口子。但 (a) 要求执行器心跳写 parentId，属新的写入契约，得你拍。

### 10.2 【需明确】E2 的证据可能比 E1 更旧

DSH 的 continuable 目录是**宿主写、插件读**；一个刚结束的子会话，其目录可能已被移走而 E1 尚未更新。此时「E1 排除 ∧ 不在 parent 目录」→ 会落到 UNKNOWN（安全），但反过来「E1 排除 ∧ 目录里还在」→ DEAD，而这一条依赖「目录里还在」等价于「它还在跑或已不可追回」。§3 没写 E2 自身是否带新鲜度。建议：E2 与 E1 同一时间戳口径，过期同降 UNKNOWN。

### 10.3 【措辞】I7 的 `UNCLASSIFIED` 应为 `UNKNOWN`

全文其它地方都用 `UNKNOWN`；判据引擎按字面匹配会漏。

### 10.4 【需明确】观测日志的落点与格式要指定，否则每个实现各写一套

§2 要求「证据快照写观测日志」，但没指定位置与字段。仓库已有闸观测日志（#60 起，`lib/concerto-gate-log*`）。建议直接写进那份日志，字段固定为 `{at, sid, layer, inputs, verdict}`，避免新开通道（新通道没有消费方，等于又一条无人读的日志）。

### 10.5 【需明确】Windows 上 `renameSync` 抛 EPERM 时「未提交」的断言不成立

§5 把「未提交 → 重试一次 → 仍败抛」定死了，但 Windows 的 rename 在抛 EPERM 时**目标可能已被替换**（#170 二审已观察到此可能，只是没构造出现场）。重试是幂等的（整表写），所以不产生数据错误，但 `MARKS_PERSIST_FAILED` 的文案不得断言「本次登记没在盘上」，应改成「大概率未落盘，重跑写口可纠正」。这是 #170 二审四条发现里的低危第 3 条，建议并进 §5。

### 10.6 【建议】§9 的 #172 一批拆成三单，否则 diff 不可审

按 §9，`#172` 要同时做：classify 收编（唯一入口 + 执行器中立 + 新鲜度 + 写者唯一）、复用三态与 REUSE 双出口、ORPHAN 补登、双 API 拆分、墓碑通道。这是五个独立不变量的同时引入，审校无法在一次 PASS 里真正验证。

建议拆：
- **A**：`classify()` 唯一入口 + E1 时间戳/新鲜度 + 写者唯一（对应 I1、I9、I10）；
- **B**：复用三态 + REUSE 双出口 + 失败后回查（对应 I7、I2）；
- **C**：记账层 —— ORPHAN 补登 + 墓碑 append 通道 + 双 API（对应 I3、I6、I8）。

A 先落（它是 B 的前置），B、C 可并行。这样每单一个不变量族，审校能用一条反证证明它真的生效。

## 11. 派单方裁定（2026-12-08 17:12，逐字记录）

> 这三段是派单方对 §10 缺口的裁定，**正文 §5 尚未包含**（本文件 SHA256 `0BE1984D…`，与 17:06 落库版一致）。等设计方推送更新稿后按原文覆盖 §5，本节保留作裁定底稿。

### 11.1 墓碑压缩（采纳，补两条实现次序约束）

三条压缩判据：marks 确认不存在 ∧ issue DONE ∧ 超 7 天（**7 天是常数不是旋钮，写死**）。产物 ckpt 记 offset、删的是已折叠行、语义仍只增不减、压缩者 = 执行器心跳同一身份。补两条：

- **次序固定**：先写含折叠条目的新 ckpt，再删 offset 前原始行；两步间崩溃 ⇒ 行会被再次折叠，天然幂等，不许设计成「先删后写」。
- **读取侧永远合并 ckpt + tail 行**，classify 不感知压缩发生过。

判据：删除 ckpt 覆盖范围之外的行、或第二个压缩者出现 = 违反。

### 11.2 bootId（采纳）

内容自证写者是空话，文件名编身份才是字符串比对级的判据。`runtime/live-<executor>-<bootId>.json`，bootId 只在内存；classify 只认本进程 bootId 匹配的文件，跨进程构造性 UNKNOWN。**DSH 执行器走进程内运行集，不需要该文件——别让实现方给 DSH 也造一个文件出来。**

判据（替换原文那条「写入者必须是心跳」）：任何读取 `runtime/live-*.json` 却不校验文件名 bootId 的路径 = E4 污染，违反 I10。

### 11.3 rebind 恒用新 childId（定死，不允许复用旧 childId）

与台账现有语义一致：rebind 就是把单换绑到新会话。墓碑只增不减 + 旧 childId 永久拒绝复用，**不引入「已消费」状态**。

## 12. 派单方裁定（第二回，2026-12-08 17:22，对 §10 逐条回答，逐字记录）

> 本节是设计方对 §10 的裁定，**正文对应段落尚未按此改写**。等更新稿到达后按原文覆盖，本节保留作裁定底稿。

### 12.1（答 10.1）选 (a)，但载体改一处：E2 的证据源是心跳文件里的 child→parent 映射，不是 marks

派单方原话要点：(b)(c) 都否 ——「(b) 是人肉绕过口子，(c) 是给死锁发许可证」。具体化：

- CLI 心跳写 live 文件时，除活会话外，**gone 区也每项带 `parentId`**：`{live:[{sid,parentId,at}], gone:[{sid,parentId,at}]}`。
- 判死读的是这份映射：`sid ∈ gone ∧ sid 有 parentId ⇒ DEAD`，**全程不回查 marks**。这样 E2 有了一个独立于 marks 的载体（心跳文件），三拒原文一字不改，幽灵 WRITING 有出口（`DEAD ⇒ 新会话 + rebind:true`，副本写权交接，正是台账已有机制）。
- **新契约**：心跳文件加 gone 区的 `parentId` 字段。写进 §1 E1 行。
- **判据补一条**：`liveness()` 忽略该映射、改查 marks 判死 = 违反（E3 不准单独判死的老规矩不变）。
- 之所以不是纯「live 自带宽 `parentId`」：死的会话不在 live 区，光给 live 带 `parentId` 判不了死；**gone 区才是判死的证据位**。

### 12.2（答 10.2）照改：E2 与 E1 同口径、过期同降 UNKNOWN

§1 加一句。

### 12.3（答 10.3）照改：I7 笔误 `UNCLASSIFIED` → `UNKNOWN`

### 12.4（答 10.4）照改：证据快照复用既有闸观测日志

字段固定 `{at, sid, layer, inputs, verdict}`，不新开通道。

### 12.5（答 10.5）照改：文案改「大概率未落盘，重跑可纠正」

理由由设计方给出：**EPERM 现场确实不能断言未落盘**。

### 12.6（答 10.6）拆单确认：A/B/C 三单

`#172` 重写为 **A**（classify 唯一入口 + E1 新鲜度 + gone 映射判死 + 写者唯一）；B、C 两单新开：

- **B**：复用三态 + REUSE 双出口 + 失败回查；
- **C**：ORPHAN 补登 + 墓碑 append 通道 + 压缩 + 双 API。

**A 是前置，B/C 并行。** 每单带反证用例。落到执行面：我把 A 写进 `#172`，B 备成 `#174`、C 备成 `#175`（两份 body 已按 §9 的 A/B/C 内容写好，等稿更新后派）。

## 13. 派单方裁定（第三回，2026-12-08 17:25 —— **覆盖 §12.1**，10.1 定稿为 (c) 留痕版）

> 设计方采纳主管更正：**出口一直存在**（`rebind:true` 跳死活判定），缺的是**出口的问责与销账**。

### 13.1 10.1 定稿 = (c) 留痕版；(a) 降为独立能力单

强制接管**三要素定死**：

1. **必须写墓碑**：指向旧 childId 的 `{childId, settled:true, forced:true}` 落 E3′ 通道 —— 旧会话从此永久拒复用，哪怕它后来没死透又冒出来（墓碑覆盖层语义正好兜住这个）；
2. **记操作者**：台账 `rebind` 记录加 `operator` 字段（现在是 `rebind.forced` 一行，看不出谁干的）；
3. **待合并区显示「已换绑」标记**：审校看得到这个副本换过人。

(a)（CLI gone 映射判死）**开成独立能力单，不挡 #172，优先级排在 B/C 之后**。§12.1 那段 gone 区 `parentId` 契约保留在本文件作底稿，但**不属 A 的范围，A 不得实现它**。

### 13.2 拆单确认（覆盖 §12.6 的派工部分）

- **A** = `classify()` 唯一入口 + E1 新鲜度 + 写者唯一，**不含 CLI 判死**；
- **B** = 复用三态 + REUSE 双出口 + 失败回查 + **强制接管三要素**；
- **C** = ORPHAN 补登 + 墓碑 append 通道 + 压缩 + 双 API。

A 前置，B/C 并行，每单带反证用例。

**依赖顺序**：强制接管的墓碑依赖 C 的 append 通道 —— B 的三要素在 C 落地前**先落「台账 operator + 已换绑标记」两要素**，墓碑要素标 `blocked-by-C`，**别让 B 等齐 C 才动工**。

### 13.3 派工事实

- A 由主管派单（`#172` 重写为 A）；B/C 由设计方在 A 派出后开单。**主管侧原备的 `#174`(B)/`#175`(C) 作废**，标题加「作废」前缀留档，不派、不删。

## 14. 派单方裁定（第四回，2026-12-08 17:41 —— **覆盖 §13.1**，10.1 回到 §12.1 的 gone 区载体）

> 设计方原话：「gone 区这个载体我认，比原方案干净（不读 marks、不需要人）。但判据必须写死一句，否则它会把「崩溃」误判成「已死」。」

### 14.1 10.1 定稿 = §12.1 的 gone 区 + 一条钉死边界

判据照抄（进 §1 E1 行与 §4 表①）：

> **gone 只在「结算 / 中止」时显式写入，禁止由「live 里消失」推断。** 判定顺序固定：`sid ∈ live ∧ 新鲜` → LIVE；`sid ∈ gone` → DEAD；其余（既不在 live 新鲜集、也不在 gone）→ UNKNOWN → QUARANTINED。
> 反例：会话进程崩了、没来得及写 gone ⇒ 它落进第三行，是隔离不是判死，自动路径不许回收。

理由（设计方给）：gone 由写入者明确声明，是**观测**；「live 里没有」只是**缺失**，缺失不能当死亡证据 —— 这正是 E4（快照缓存）那条不变量管的东西。§8 I11 措辞随之改为「DEAD 必须有 gone 记录；无 gone 一律 UNKNOWN → QUARANTINED」。

### 14.2 与 §13.1 的关系

`§13.1`（10.1 = (c) 留痕版、(a) 降为独立能力单）**被本节覆盖**：gone 映射判死回到 A 的范围。`§13.1` 的三要素问责（墓碑 + operator + 「已换绑」标记）**不受影响、继续有效**——它是「谁有权强制接管」的规矩，与「凭什么判死」是两回事。

### 14.3 A（`#172`）范围的最终口径

- 含：`classify()` 唯一入口、E1 新鲜度（含 bootId 校验）、gone 区判死三行顺序、写者唯一。
- 不含：复用三态（B）、记账写盘路径与墓碑 append 通道（C）。
- 验收必含运行时断言：`classify` 读任何 `live-*.json` 前校验文件名 bootId，不符即返回 UNKNOWN 且观测日志记 `E4`；测试伪造别的 bootId 的 `live-*.json` 断言这一条。
- 判据不写成静态 lint（设计方裁决：语义判断会误报，误报训练人忽略闸）。
