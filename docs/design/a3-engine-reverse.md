> 来源：`docs/design-backlog.md` A3（`D:\DSH\concerto-design\A3-engine-reverse.md` 原样落库，#477 实现准绳）。落盘仓外。
> 行号按 main `992ea63` 取：正文 §一 的 `lib/concerto-review-identity.js:85` / `:103` 按该树重取（原文记的 165/183 是旧基线行号）。

# A3 · engine-reverse —— 反向通道：席位锚定的跨进程调度

> 来源：`docs/design-backlog.md` A3（第 28–34 行）。依赖 A2（写口已收进 `mutateLedger`）。
> 基线：主干 `20017b7`。本文件只做设计，不含代码。落盘仓外。
> **v2**：放弃自造队列，复用 hub 已有信箱/唤醒，补席位拓扑 + 相关号 + 回执。
> **v3（本版）**：吸收外部评审 6 条口径。采纳 4 条全收、2 条改口径，未采纳 2 项（席位级 `scope` 路由、`fs.watch` 控制面）理由见 §2.1 与 §六。

---

## 一、问题复述（用实例）

**实例 1 · 宿主 op 在 hub 面恒拒。**
`dispatch`/`cancel`/`messenger`/`set`(childId)/`watch` 的执行体不是「算数据」，是**操作 DSH 进程里的会话对象**。`lib/mcp.js:188` 把失败统一盖成 `HOST_DEPS_MISSING`。注意 `lib/mcp.js:252` 的 MCP stdio 面**就跑在插件进程里**——缺的不是进程可达性，是 `createHeadlessRun`（`:174-183`）**故意只注入最小环境**（`workDir`/`listRepos`/`resolveIssueDir`），会话对象一个不给。这是权限设计问题。

**实例 2 · 跨进程通道已经有大半。**
`lib/concerto-hub.js`（#348）：「会话目录 + 文件信箱 + adapter 唤醒，见 `docs/mcp-a2a-design.md` 第二/三节」。存储 `<dir>/sessions/<sid>.json`、`<dir>/mailboxes/<principal>.json`（幂等索引在信箱文件内）；`session_send` 把 `queued` 与 `awakened` 分开报；`one_shot` 会话结果落回执（`docs/mcp-a2a-design.md:36`）。

**实例 3 · 缺的三样恰好是「树」。**
hub 只有 sessions **平表**，`session_spawn` 的 `agent` 是「这次登记指定消费方」而不是上级；`persistent` 会话没有相关号（只有「被敲开了」，没有「做完了」）；hub 自承「不做并发锁/多写者租约（隐患 #7）」——跨进程后两进程同写信箱会丢幂等索引。

**实例 4 · 会话不是身份，锚点会指着前任。**
`docs/design-backlog.md:55` 已记着真实故障：「换会话会**丢锚**，主管锚点 `state.md` 里还指着**前任会话** id」。而 `lib/concerto-roles.js:95` 明说 `state.md`「读取侧刻意不解析格式」——人读锚点不能当树边用。树必须锚在**结构化席位事实**上，会话只是占位者。

**实例 5 · 重入与代签。**
`dispatch` 执行体里会调 `code_op set`，`messenger` 执行体里会调 `session_send`，绕回即成环。另：`lib/concerto-review-identity.js:85 approvalIdentityOf` / `:103 skipIdentityOf` **只判「是不是根会话」，不判「这单是不是你的」**——所以总管在机械上早就能代签任何席位持有的单，缺的是责任边界与留痕，不是能力。

---

## 二、方案（机制层）

### 2.1 相对 v2 的修订（对应评审 6 条）

| 评审 | 处置 | 落点 |
|---|---|---|
| Q1 席位 ≠ 一仓一席位 | **半采纳**：`workspace` 允许 `null`（总管）或数组（跨仓主管），取消 1:1；**不新增 `scope` 路由字段** | §2.3 |
| Q2 三层派生防混用 | **全采纳**：`traceId` / `requestId` / `ledgerTxn.key` 分层，目标席位**确定性派生、禁止 randomUUID** | §2.5 |
| Q3 三条机械硬锁 | **全采纳**：单射、管理面收口父席位、验信核对发送方真实身份 | §2.4 |
| Q4 控制面升级 | **改口径**：数据面不变；控制面**不做 `fs.watch`**，改「退避轮询」（空队列 3s / 有 pending 500ms），理由见 §2.7 | §2.7 |
| Q5 不篡位的第三条路 | **半采纳**：做**显式越级拍板（override + 双身份留痕）**；**不做时限委派（`delegations`）**，见 §六 | §2.4 / §三-5 |
| Q6 交接五步状态机 | **全采纳但归位**：A3 只加 `epoch` 与 `state:'rotating'` 两个字段 + 一条不变量；五步机属 B2（`code_op rotate`） | §2.8 |

### 2.2 根源在哪

| 症状 | 机制缺口 |
|---|---|
| hub 面五类宿主 op 恒 `HOST_DEPS_MISSING` | 没有「把活派给拥有会话对象的那个节点」的载体 |
| 「总管管主管」无处表达 | 没有稳定节点身份：会话 id 会变、`state.md` 不可解析、平表无父边 |
| 总管等不到主管结果 | 没有相关号：请求与回执无法配对，重投即重复执行 |
| 换会话后全树散架 | 树边挂错了层（挂在会话上） |
| 交接期漏单/脑裂 | 没有「正在换班」的可见态，也没有单调计数器区分新旧占位者 |
| 跨席位代签责任不清 | 机械上能签，账上没留痕 |

### 2.3 机制一：席位（seat）= 树的节点

```
<dir>/seats/<seat>.json
<dir>/seats.lock            // withFileLock
```

```js
{ seat: 'lead:repo-a',        // ^[A-Za-z0-9_.:-]{1,64}$，防路径穿越
  parentSeat: 'director',     // 根为 null；**永不写会话 id**
  host: 'win-桌面机-A',        // 主机维度（与 #444 给 owner 补主机维度同源）
  workspace: null             // 总管：不绑工作区
           | 'D:/repo/a'      // 单仓主管
           | ['D:/repo/a','D:/repo/b'],  // 跨仓主管（取消「一仓一席位」约束）
  incumbent: { sessionId, since, prov } | null,   // 可为 null
  epoch: 0,                   // 单调递增；每次换占位者 +1（B2 的提交点）
  state: 'active' | 'vacant' | 'rotating',
  acceptedOps: ['dispatch','cancel','messenger','set','watch'] }
```

**分工写死**：`<ws>/.Concerto/memory/roles/<role>/state.md` 保持人读散文（`lib/concerto-roles.js` 现行为不动）；`seats/*.json` 只放「是谁、上级是谁、谁在位、在哪台机、肯执行什么、第几任」。判据只读后者，**永不解析前者**。

**不新增 `scope` 字段**的理由：同仓多席位并行的踩踏已由 A2 台账单写者锁 + `issue.write_scope`/`folders` 挡住；席位再声明一份 scope 是重复概念，且会引入「路由该按标签还是按目录」的二次判定。**谁派活谁决定 `toSeat`**（总管自己选），派错了由 `write_scope` 与台账闸兜。等真出现「按标签自动路由」的需求再加。

**七条不变量**：

1. **席位先于会话存在**：`vacant` 的席位仍可接收工单（落 pending），不是失败。
2. **树边只挂席位**：任何文件里都不出现以会话 id 为父的树边。
3. **工单按席位投递**：`{traceId, requestId, from, toSeat, op, args, deadlineAt}`；投递时读 `toSeat.incumbent` → 有活人敲铃，没人在位落 pending。
4. **结论按席位出**：`approve`/`skip*` 默认只在持有该单的席位的 incumbent 处生效；跨席位须走 §2.4 的 override。
5. **单射**：同一个 `(host, sessionId)` 全树最多占一个 `active`/`rotating` 席位；占新席位前必须先 `vacate` 或 `rotate`。
6. **epoch 单调**：`epoch` 只增不减；信封带 `from.epoch`，与席位当前 `epoch` 不符的投递一律 `STALE_EPOCH` 拒（天然防脑裂）。
7. **`rotating` 期间只进不出**：新工单只落 pending 并回 `queued{why:'rotating'}`，不敲旧占位者。

### 2.4 机制二：授权 = 树边 + 三条硬锁

调用方身份仍**只来自连接凭证 principal**（`lib/concerto-hub.js:17`，`FORBIDDEN_IDENTITY_KEYS:31` 不动）。

**树边判定**（纯函数）：`seatEdgeAllows(fromSeat, toSeat, op)` —— 当且仅当 `toSeat.parentSeat === fromSeat`（下行派活）或 `fromSeat.parentSeat === toSeat`（上行回执），且 `op ∈ toSeat.acceptedOps`。**不引入 principals 白名单**：资格是拓扑位置，不是配置表。

**硬锁一 · 单射**：`reassign`/`rotate` 在 `withFileLock` 内校验 `(host, sessionId)` 全树唯一。失控 Agent 同时占两棵子树 = 身份歧义源头，机械拒 `SEAT_ALREADY_HELD`。

**硬锁二 · 管理面收口到父席位**：席位自己只能 `rotate`（只换 `incumbent`，**禁改 `parentSeat` / `acceptedOps`**）；`reassign`、改 `parentSeat`、改 `acceptedOps` 只有 `parentSeat` 的当前 incumbent 或本地人类 CLI 可执行。权限从「谁能连」改成「谁在你上面」。

**硬锁三 · 验信，不盲信信封**：投递信封里的 `from{seat, session, host, epoch}` **不是入参，是宿主进程在投递时盖的章**（与 `FORBIDDEN_IDENTITY_KEYS` 同一条纪律：身份不得由调用方自称）。收方核对：`(from.host, from.session)` 必须等于 `seats[from.seat].incumbent`，且 `from.epoch` 等于该席位当前 `epoch`。不符 → `SEAT_EDGE_DENIED` / `STALE_EPOCH`。

**跨席位放行（评审 Q5 采纳项，取代「绝不代签」）**：

- 默认仍拒：不带 `override` 的跨席位 `approve`/`skip*` → `APPROVAL_CROSS_SEAT_DENIED`。
- 允许 `parentSeat` 的 incumbent 带 `override: { targetSeat, reason }` 签，**机械前置**：`targetSeat` 处于 `vacant`/`dead`（`probeSession` 判）**或**该单审批已超时（`review`/`audit` 落账超过阈值，默认 24h）。
- 留痕永不冒充：台账记 `approvedBy: { seat:'director', host, session, override:{ targetSeat, reason } }`，展示为 `director (override for lead:repo-a)`；`approvalIdentityOf` 一行不改（签的人确实是根会话）。
- **不做 `delegations`（时限委派）**：它给席位加一个带过期时间的子 schema，读侧每次都要判过期，与 override 覆盖同一场景；运营真需要长期代理时再升格，见 §六。

### 2.5 机制三：相关号三层派生（评审 Q2）

三个 id，三个用途，不许混：

| 字段 | 生命期 | 用途 | 生成 |
|---|---|---|---|
| `traceId` | 整棵树一次外部请求 | 链路追踪、环检测、日志串联 | 最外层发起方生成一次 |
| `requestId` | **每条树边每次派活** | 请求↔回执配对、重投去重 | 扇出到 A/B 两个主管时**各自一个**，共享同一 `traceId` |
| `ledgerTxn.key` | 台账幂等 | A2 的重放判定 | 目标席位**确定性派生** `${requestId}:${seatId}`；阶段序沿用 A2 的 `#n`（`recordKey = key#++n`） |

**硬纪律**：目标席位收到带 `requestId` 的工单时，**禁止再 `randomUUID()`** —— 否则「跨进程重投」会绕过 A2 幂等，同一逻辑操作写成两次。仅**无 `requestId` 的本地直调**由 `lib/ops.js:432` 生成 `randomUUID()`。

**环检测**用「路径 + requestId」：`path` 是「根→当前席位」的席位序列；进入执行前 `pathPush`；若该席位已在 path 里出现、或同一 `requestId` 在飞登记已存在 → `REENTRY`（带完整 path）。席位路径天然有向无环，合法重复调同一 op（不同 `requestId`）不误杀。

### 2.6 机制四：三态回执

| 态 | 回执 | 条件 |
|---|---|---|
| `executed` | `{ok:true, phase:'executed', traceId, requestId, executedBySeat, executedByEpoch, executedBy:{pid,host}, data}` | 拿到同 `requestId` 的回执 |
| `queued` | `{ok:true, phase:'queued', traceId, requestId, toSeat, why}` | `why ∈ {vacant, busy, poked, rotating}` |
| `failed` | `{ok:false, code, reason}` | 失败回执 / 过期 / `REENTRY` / `SEAT_EDGE_DENIED` / `STALE_EPOCH` / `SEAT_ALREADY_HELD` |

`phase` 必填；`ok:true` 缺 `phase` 一律 `REPLY_MALFORMED`。`queued` 必带 `requestId` + `toSeat`，用同一 `requestId` 重投即查回执——不新开查询 op。唤醒失败复用 hub 既有预算（`POKE_EXHAUSTED` / `POKE_FAILED_OUT` / 冷却表）。

### 2.7 机制五：唤醒策略 = 退避轮询（不采纳 `fs.watch`）

- 空队列：3s 一 tick（现 watcher 节奏）。
- 有 pending/在飞工单：500ms 一 tick，队列清空后指数退避回 3s。
- **不做 `fs.watch`**：Windows 上原子写是「临时文件 + rename」，`fs.watch` 对 rename 组合的事件送达不稳（丢 `rename`、只报 `change`、目录句柄泄漏），而这类设计的经典故障恰恰是「watcher 活着但不报事件」——比多等 500ms 糟得多。`stat` 几个小文件比维护 watcher 生命周期便宜。
- 天花板写明：延迟下界 = tick 间隔；跨机不支持（见 §六）。

多进程写纪律：席位文件、`mailboxes/*.json` 的全部读改写套 `withFileLock`（`lib/fs-lock.js:287`；hub 已 import `writeFileAtomic`，**没 import 锁**，这就是补锁点）。

### 2.8 交接：A3 只落两个字段，五步机归 B2

A3 新增 `epoch`（单调）与 `state:'rotating'`，并规定：**`epoch` 变化即为唯一提交点**，旧 epoch 的投递一律 `STALE_EPOCH`。交接编排（冻结接单 → 限时软交接 → 先起新会话 → 锁内原子切 incumbent+epoch+1 → 最后落墓碑并唤醒积压）属 **B2 `code_op rotate`**，本文件不重复设计，只在 §五 保留两条跨两项的联合验收。

### 2.9 与 A1/A2 的接缝

- **A1**：`hostOnly` op 不再 `HOST_DEPS_MISSING`，改为按席位转投递；`needs` 表不动。`capabilities` 增 `seats:{total, vacant, rotating, orphan, bySeat:[…]}`，展示不做闸。
- **A2**：工单不是写口。宿主执行时台账写一律经 `mutateLedger`；`ledgerTxn.key` 按 §2.5 派生。**席位目录、信箱、台账三者物理分离**，静态判据保证互不串用。

---

## 三、隐患反思（按会咬人的程度排序）

### 1）席位与占位者断链（工单永久 queued）

- **收口**：`incumbent` 带 `since`/`prov`；每次投递前判活（hub `probeSession` + A1 owner 判活 + host 匹配）。判死才 `vacant`；**`unknown` 一律不抢、不起新人**。换占位者走四态（LIVE 拒 / RESUMABLE 拒 / DEAD 放行 / UNKNOWN 拒，同 #224 语义）。
- **验收**：弄死 incumbent 的 pid → 下次投递回 `queued{why:'vacant'}` 而非挂起；`unknown` 下 `reassign` 被拒且留痕。

### 2）交接期脑裂：新旧两个占位者都以为自己有权

- **收口**：`epoch` 单调 + 信封带 `from.epoch` + 收方核 epoch（§2.3 不变量 6）。旧占位者的一切投递被 `STALE_EPOCH` 拒；`rotating` 期间不敲旧会话。
- **验收**：切 epoch 后，用旧 session+旧 epoch 投一单 → `STALE_EPOCH`，台账未变；用新 session+新 epoch 投 → 成功。**（与 B2 联合验收）**

### 3）多进程同写信箱/席位文件，幂等索引丢

- **收口**：全部读改写套 `withFileLock`；跨机（NFS/SMB）明确不支持。
- **验收**：两进程并发投同一幂等键 200 次 → 信箱只 1 条、无解析错误；假共享目录时明确报不支持。

### 4）树边与身份可被伪造

- **收口**：三重——席名正则防路径穿越；`from` 由宿主盖章而非入参；收方核对 `(host,session,epoch)` 与席位当前值（§2.4 硬锁三）。**OS 用户直接改 `seats/*.json` 属 OS 权限边界**，不在设计范围（见 §六）。
- **验收**：手改 `parentSeat` 指向自己 → `reassign` 判 `SEAT_EDGE_DENIED`；伪造 `from.seat='director'` 但 session 不匹配 → `SEAT_EDGE_DENIED`；`seat` 名带 `../` → 拒且不落盘。

### 5）跨席位代签把责任抹平

- **收口**：默认拒 + override 双前置（目标 `vacant`/`dead` 或超时）+ 台账 `approvedBy.override` 永久留痕；**展示层永远显示为「X 代 Y」**，不写成 Y 本人。
- **验收**：总管无 override 签 → `APPROVAL_CROSS_SEAT_DENIED`；有 override 但目标 `active` 且未超时 → 同码拒；合规 override → 台账 `approvedBy.override.targetSeat` 存在且 `approvedBy.seat='director'`。

### 6）重入环

- **收口**：路径 + `requestId`（§2.5），纯函数 `isReentrant(path, seat, requestId)` 单测；执行体一律先 `pathPush` 再放行。
- **验收**：两跳环拒 `REENTRY` 带 path；直线 5 跳全成功；同席不同 `requestId` 不误杀。

### 7）`queued` 被当成成功

- **收口**：`phase` 必填 + `REPLY_MALFORMED`；四种 `why` 显式列出（`rotating` 尤其容易被读成「在处理」）。
- **验收**：mock 只回 `{ok:true}` → `REPLY_MALFORMED`；`rotating` 期间派活 → `queued{why:'rotating'}` 而非 `executed`。

### 8）席位悬浮（`parentSeat` 指向已删/改名席位）

- **收口**：`vacate` 前必检无子席位（有则 `SEAT_HAS_CHILDREN`）；读侧发现父席位不存在 → 该席位报 `orphan` 进 `capabilities`，本地执行仍可，**上行回执不可用**。
- **验收**：造 orphan 席位 → `capabilities` 列出；`vacate` 有子 → 拒。

### 9）退避轮询的抖动空转

- **收口**：有 pending 才快轮询；快速档位最长持续（默认 5min）后回落到慢档，防止一个永不完成的工单把 CPU 钉在 500ms。
- **验收**：造一个 10min 不完成的工单 → 5min 后 tick 间隔回到 3s（读日志计数断言）。

### 10）半截文件与无限增长

- **收口**：`writeFileAtomic`；半截 JSON 按「未完成，下个 tick 再看」（不删不判失败）；工单 TTL 默认 1 天归档进 `runtime/`。
- **验收**：手工写半截工单 → 一个 tick 后仍在、无异常；200 张过期工单 → 归档不爆盘、台账不变。

### 11）嵌套延迟与无谓跳数

- **收口**：宿主 op **能就地执行就不上行**（`hostOnly` 判定），不做无谓转发；`waitMs` 默认 30s 上限 60s。
- **验收**：`waitMs=0` 立刻 `queued`；同层派活 `path` 长度 = 2（无多余跳）。

---

## 四、要改 / 新增的文件路径

| 路径 | 动作 |
|---|---|
| `lib/concerto-seats.js` | **新增**：`readSeat`/`writeSeat`/`listSeats`/`vacateSeat`/`reassignIncumbent`/`rotateIncumbent`/`seatPath`/`SEAT_RE`；纯函数 `seatEdgeAllows(from,to,op)`、`isReentrant(path,seat,requestId)`、`pathPush`、`deriveLedgerTxnKey(requestId, seatId)` |
| `lib/concerto-hub.js` | 宿主 op 改「按席位投递」；信封 `from{seat,session,host,epoch}` **由宿主盖章**；回执带 `traceId`/`requestId`/`phase`/`executedBySeat`/`executedByEpoch`；信箱与席位读改写套 `withFileLock`；`FORBIDDEN_IDENTITY_KEYS` 不动 |
| `lib/mcp.js` | `:188` `HOST_DEPS_MISSING` 改为转投递；`headlessRunContext` 增 `origin`/`path`/`traceId`（**仍不给 `exec.agent.id`**） |
| `lib/ops.js` | op meta 增 `hostOnly: true`（逐 op `needs` 定表属 A4）；`:432` 生成 `traceId`/`requestId`；有 `requestId` 时 `ledgerTxn.key` 走确定性派生 |
| `lib/concerto-review-identity.js` | **一行不改**；override 只体现在台账 `approvedBy.override` 与展示层 |
| `lib/concerto-roles.js` | 不动 `state.md` 格式；`code_role_heartbeat` 回执增加「当前席位 + epoch + incumbent」只读关联 |
| `lib/index.js` | 席位登记 + poller（退避轮询，开关可关） |
| `lib/tools-introspect.js` / `capabilities` | `op=seat`（`register`/`list`/`reassign`/`rotate`/`vacate`）；`capabilities.seats` |
| `test/seat-channel.test.mjs` | **新增**：席位增删改、树边四拒、单射、`STALE_EPOCH`、override 三态、相关号三层派生、`REENTRY` 三例、`queued` 四因、并发幂等、半截文件、退避回落 |
| `test/fixtures/seats/*` | **新增**：双席树、跨仓席位（`workspace` 数组）、orphan、vacant、rotating、伪造 `from` |

不改：`lib/fs-lock.js`（复用）、`marks.json` 与四个 identity 函数、台账写路径（A2）、`docs/mcp-a2a-design.md` 的信箱/唤醒契约（含 poke 预算）。

---

## 五、验收判据

**能机器判（进 `npm test`）**

1. 双席树：总管派 `dispatch` 给主管 → 主管进程真起子会话 → 回执 `phase:'executed'` + `executedBySeat` + 同 `requestId`。
2. 树边四拒：反向派活 / 跨级派活 / `op ∉ acceptedOps` / `toSeat` 不存在，各一条。
3. 单射：同一 `(host,session)` 再占第二个席位 → `SEAT_ALREADY_HELD`；先 `vacate` 后可占。
4. 管理面收口：子席位改自己的 `parentSeat`/`acceptedOps` → 拒；父席位 incumbent 改 → 通过。
5. 验信：伪造 `from.seat='director'` 但 session 不匹配 → `SEAT_EDGE_DENIED`；旧 epoch → `STALE_EPOCH`。
6. 相关号：扇出到 A/B 两主管 → 两个不同 `requestId`、同一 `traceId`；目标席位 `ledgerTxn.key` = `${requestId}:${seatId}`（非随机）；同 `requestId` 重投 3 次 → 执行体只跑 1 次。
7. `REENTRY`：两跳环拒且带 path；直线 5 跳全成功；同席不同 `requestId` 不误杀。
8. `queued` 四因（`vacant`/`busy`/`poked`/`rotating`）各一条，均不带 `executed` 字段。
9. 弱成功：只回 `{ok:true}` → `REPLY_MALFORMED`。
10. override：无 override 跨席位签 → `APPROVAL_CROSS_SEAT_DENIED`；目标 `active` 且未超时 → 同码；合规 → 台账 `approvedBy.override.targetSeat` 存在。
11. 跨仓席位：`workspace` 为数组时，`work` 不在列表 → 拒；为 `null`（总管）时只能做管理 op。
12. 并发幂等：两进程并发投同一键 200 次 → 信箱 1 条、席位文件无损坏。
13. 退避：有 pending 时 tick 500ms，清空后回落 3s；10min 未完成 → 5min 处回落。
14. 静态：`seats/`、信箱不在台账写路径；`exec.agent.id` 赋值只在宿主上下文构造处；`state.md` 不被任何判据解析（grep 断言）。

**判不了（写清为什么）**

- **真机多进程在线态组合**（GUI + hub + 两个 DSH 进程同时在线、adapter 真在跑）：单测能起假 adapter，真宿主切换只能真机跑，属 C4 live-proof。
- **共享目录（NFS/SMB）锁语义**：本机文件锁不成立，设计明确不支持。
- **tick 间隔/退避档位/席位层数的最优值**：运营参数，只能定「可配 + 上限」。
- **席位怎么分层**（几个主管、按仓库还是按项目）：部署决策，代码只保证「任意树形，边只挂席位」。
- **`unknown` 死活状态下的正确处置**：判据只能要求「不抢、留痕」，无法断言「当时确实没人」。
- **override 的「超时阈值」是否合理**：24h 是运营口径，只能断言「超时后 override 放行且留痕」，不能断言阈值本身正确。

---

## 六、边界（不做什么）

- **不开入站端口**：不建 socket / HTTP 反向面；DSH 永远只是信箱的客户端。
- **不做 `fs.watch` 控制面**：原因见 §2.7；以退避轮询满足亚秒级需求。Named Pipe 留到 D1 常驻 daemon 需要流式进度时再议。
- **不做席位级 `scope` 路由**：同仓并行的写冲突交给 A2 台账锁 + `issue.write_scope`；派谁的活由调用方决定。
- **不做 `delegations`（时限委派）**：与 override 重叠，且引入带过期时间的子 schema；运营长期需要时再升格。
- **不给 hub 任何会话身份**：`approve`/`skip*` 不冒充他人（override 必须显式留痕）；principal 不进 `exec.agent.id`；不往 `marks.json` 写键。
- **不做跨机**：单机文件锁；共享目录不支持，也不假装支持。
- **不解析 `state.md`**：人读锚点保持不可解析；结构化事实只在 `seats/*.json`。
- **不管 OS 权限**：能直接写 `seats/*.json` 的本地用户属 OS 边界，不在设计范围。
- **不新增查询型 op**：回执查询走「同 `requestId` 重投」。
- **不在通道层做台账写**：宿主侧照旧经 A2 的 `mutateLedger`。
- **不做逐 op `needs` 定表**：属 A4；A3 只落 `hostOnly` 标记位。
- **不做交接状态机的实现**：`epoch`/`rotating` 由 A3 定义，五步流程属 B2。
- **不做优先级/公平调度**：先来先服务。
- **不改 `docs/mcp-a2a-design.md` 的信箱与唤醒契约**。
