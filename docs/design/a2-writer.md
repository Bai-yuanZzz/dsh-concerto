> 来源：D:\DSH\concerto-design\A2-engine-writer.md
> 行号按本单改动前的树 `4db834e` 取（§一 的 `path:line` 记的是改动前现状）。

# A2 · engine-writer：台账单写者与写侧搬迁

> 来源：`docs/design-backlog.md` A2。依赖 #443/#444 的锁口径（已落主干：`withFileLock` 判活 + 原子 rename）。
> 基线：主干 `20017b7`（#444 合并后）。本文件只做设计，不含代码。落盘仓外。
>
> **v2 修订**：第一版把「单次请求的重试键」和「内容哈希去重」混成了同一个东西，导致合法重复操作被吞、`replayed:true` 谎报成功、`classifyInterrupted` 信息论上判不出来。本版把幂等键收窄为**请求级 id**，把落盘改成**锁内 redo 日志（pending → applied）**，删掉按内容哈希自动派生与 24h 内容去重。
>
> **v2.1 修订**：补两个 WAL 边界 —— 拿锁后先 `healPending()` 愈合上一笔残留（恢复动力来自下一个写者，不依赖原请求重试，见 2.4.1）；同请求内多次 `mutateLedger` 由 `ledgerTxn` 计数器自动加 `#N` phase 后缀（见 2.3）。`pending` 记录补 `baseRevision` 与每行 `prevDigest`，跨进程恢复才有比对依据。

---

## 一、问题复述（用实例）

**实例 1 · 今天真实存在的是「两个写者」，不是「一个写者 + 一个引擎」。**
引擎（常驻 daemon）还不存在（那是 D1），所以「插件写 vs 引擎写」的搬迁风险今天表现为另一对：**DSH 进程 与 hub 进程**。两者跑同一份 `lib/`，`lib/mcp.js:175` 的 `createHeadlessRun` 走同一批 op，最终都落到 `mutateLedger`（`lib/concerto-store.js:1090`）。互斥靠 `.Concerto/issues.json.lock` 目录锁（`lib/concerto-store.js:42` 定义、`:1053` 路径、`:1061` `withLedgerLock`，超时抛 `LEDGER_LOCK_TIMEOUT`）。

也就是说：**今天能撑住，靠的是锁写得对，而不是架构上只有一个写者。** 一旦有人在别处开第二个写口（直写 `.Concerto/issues/<id>.json`、或未来的 daemon 加一层内存缓存后回写），分叉立刻发生，而且不会有任何一处代码在结构上阻止它。

**实例 2 · 「写不进去却显示已落」是这个仓今年真的出过的病。**
`mutateLedger` 现在是这么活的：`written.ok === false` 就抛 `ledgerWriteError`（`lib/concerto-store.js:1128-1132`，#149/#352），meta 写失败同样抛（`:1148`）。这条性质是 A2 的唯一硬底线：**任何搬迁（本地→引擎、同步→转发）都不许把「没落地」说成「已落地」**，也不许把「稍后重试就行」的 `WRITE_BUSY` 说成硬失败。

**实例 3 · 重试没有载体。**
`mutateLedger` 的注释写明「冲突**不重放 fn**：fn 有副作用（追加 progress / 写 recovery / 改内存对象），重放会重复追加」（`lib/concerto-store.js:1078-1080` 一带）。所以今天的外部重试只有两种下场：**要么丢（不重试）、要么重（重试则 progress 追加两次）**。搬迁到引擎后网络失败变成常态，这个洞会被放大成「同一件事写两遍」。

**实例 4 · 已经有一个不占锁的第二写口，且必须说明它为什么安全。**
hub 面每次 op 调用都写一条 `runtime/ops-<日期>.jsonl`（`lib/mcp.js:204-218`）。它 append-only、单行、不同文件、不参与台账状态机 —— 所以它不进锁是对的；但它也因此**不能作为「台账是否落地」的证据**，所以 A2 要求它带上与台账可对账的 `revision`/`writer`（见隐患 8）。

**实例 5（v2 新增，第一版设计自己的反例）· 内容哈希当幂等键会吞掉合法操作。**
10:00 `set #444 status=blocked` → 10:10 `set #444 status=in_progress` → 10:30 又 `set #444 status=blocked`。按「`sha256(op+args)` 自动派生 + 24h 缓存」的写法，第三次与第一次同键，会直接返回 `{ok:true, replayed:true}` 而台账纹丝不动，状态还停在 `in_progress`。**这正是实例 2 那条底线被自己的「优化」踩穿的样子。** 结论：幂等键只能是**一次请求的身份**，不能是**内容指纹**。

---

## 二、方案（机制层）

### 2.1 一句话

**不新建引擎。把「谁是写者」收进 `mutateLedger` 一个函数里的三样东西：owner 声明、请求级幂等键、锁内 redo 日志。** 引擎真出现时只换这个函数的肚子，28 个 op 与四个入口一行不改 —— 包括**不需要任何调用方手传 key**。

### 2.2 根源在哪

| 症状 | 机制缺口 |
|---|---|
| 两个进程都能写 | **写者身份没有载体**：`mutateLedger` 不知道自己是不是被授权的写者，也没人记录这一笔是谁写的 |
| 重试丢或重（且重则双写 progress） | **重试没有载体，且崩溃窗口没有可重放的中间态**：既没有请求身份，也没有「这一笔写到哪里了」的落盘记录 |
| 重试与「合法的第二次相同操作」分不开 | **幂等键被当成内容指纹**：一旦按 args 指纹去重，语义相同的两次真意图必然合并 |
| 锁被占很久 | **锁内做了锁外的事**：外部副作用（跑测试、push、起会话）若有任何一段在锁内，全员排队 |
| 搬去哪都是改 28 个 op | 写者决策散在调用方脑子里，不在一个函数里 |

### 2.3 机制一：幂等键 = 请求 id（唯一一种键）

- **生成点在入口，不在调用方**：`createOpRegistry().run`（`lib/ops.js:432`）在进入 op 前生成一次 `idempotencyKey = crypto.randomUUID()`，随 context 下传到 `mutateLedger`。DSH 工具、面板 HTTP、hub OPS 面、MCP stdio 四个入口全走 `run`，所以**没有调用方需要手写 key**，`code_op` 的对外参数表一个字段都不加。
- **一次请求一个 key，只在该次请求的转发重试里复用**。用户/模型发起**新一次**调用 → 新 key → 一定进 `fn` → 撞上 `mergeCommit` 在册、`CHILD_CONFLICT`、`ISSUE_ALREADY_CLOSED` 等既有守卫，得到明确拒绝码。
- **不做内容哈希去重**。同一 args 的两次独立调用各写一次（这正是实例 5 要保住的行为）。键是 UUID，撞键概率为零，因此 TTL 只是**垃圾回收参数**，不再是语义参数。
- **`IDEMPOTENCY_KEY_REQUIRED` 不下发到 op 层**：只在两处 fail-closed —— A3 的引擎转发 RPC 边界（跨进程必须带）、以及 `mutateLedger` 在 `writer==='engine'` 时不得缺 key。本地同步写即使没有 key 也照旧执行（`key=null` ⇒ 不落 redo 记录，行为等价今天）。
- **一次请求里多次写 = 多个事务，自动加 phase 后缀**：`run` 在 context 里放的是**计数器对象** `ledgerTxn = { key, n: 0 }`，`mutateLedger` 每次拿到它就地 `recordKey = \`${txn.key}#${++txn.n}\``。这样两段式 op（§2.7：锁内标记开始 → 锁外执行 → 锁内提交结果）调两次 `mutateLedger` 得到 `#1`/`#2` 两条独立记录，既不会命中自己的重放，也不会炸 `IDEMPOTENCY_KEY_CONFLICT`。转发层重试**整个请求**时计数从头开始，恰好逐相对齐既有记录 ⇒ 每一相都命中重放，语义正确。**配套约束**：一笔逻辑事务在同一 `mutateLedger` **内部**重试（引擎转发失败降级本地、锁超时重试），不得在 op 层重调 `mutateLedger` —— 否则会变成 `#2` 这个「第二次事务」。

### 2.4 机制二：锁内 redo 日志（pending → applied），让崩溃窗口可判定

`applied/<key>.json` 里同时承担三件事：**重放结果**、**冲突校验**、**崩溃现场证据**。写入时序（全部在同一把锁内）：

```
0  拿锁后先 healPending()（见 2.4.1）：把上一笔遗留的 pending 愈合完，才轮到本请求
1  fn(data) 算出 val，drift 校验通过，baseRevision = latestRevision，revIntent = baseRevision + 1
2  写 applied/<key>.json = {
     key, op, argsDigest, status:'pending', baseRevision, revIntent, at,
     rows:[{id, bytes, prevDigest}],   // bytes = 最终字节（就是 writeAtomic 要写的）；prevDigest = 改动前字节的摘要（新增行为 'absent'）
     removed:[ids], metaBytes, result              // result 超限则存 digest + resultOmitted
   }                                             ← 原子写，先于任何实体
3  逐条写实体（bytes 原样）、删 removed、写 _meta.json(revIntent)、writeLive
4  原子翻成 {status:'applied', revision:revIntent, result…}   ← 清掉 rows/metaBytes，只留回执
```

**为什么必须先写 pending 再写实体**：这样「自己崩在实体与 meta 之间」和「外部把实体改脏」在磁盘上不再等价 —— 前者有 `pending` 记录且行字节与记录一致，后者没有记录。这是 v1 判不出来的根因，也是本节存在的全部理由。

**恢复语义（`replayOrComplete(repoRoot, key)`，纯函数判类 + 一个写动作）**：

| 记录 | 磁盘 | 判定 | 动作 |
|---|---|---|---|
| `applied` | revision ≥ 记录 revision | `replayed` | 返回记录 result，**不调 fn** |
| `applied` | revision < 记录 revision | `conflict` | 抛 `LEDGER_REVISION_REGRESSED`（有人回滚/篡改） |
| `pending` | 每行字节的摘要 ∈ {`digest(bytes)`, `prevDigest`}（含 `'absent'`） | `pending-complete` | **按记录原样重写 rows/meta 到 revIntent，翻 applied，返回 result** —— 不重跑 fn，因此 progress 只追加一次 |
| `pending` | 任一字节两者都不符 | `conflict` | 抛 `LEDGER_WRITE_CONFLICT`（外部改脏） |
| 无记录 | 与快照不符 | 现有行为 | `ledgerDrift` → `LEDGER_WRITE_CONFLICT`（保持今天的篡改检测，不削弱） |

**`prevDigest` 为什么必须落盘**：跨进程恢复时「记录前快照」只在崩溃进程的内存里，磁盘上只剩当前字节；不记 `prevDigest`，判定表的左列就无从比对，只能退化成「pending 就放行」—— 那等于废掉篡改检测。

**没有「重跑 fn」这个选项。** 崩溃恢复只做 redo，所以实例 3 的「双写 progress」在协议层被消掉，而不是靠 fn 自律。

**代价，写明**：每笔带 key 的写多一次落盘（体积 = 本次改动行的字节，通常几 KB，报告类最大约 20KB）；成功后只留一行回执。这是用一次多余 IO 换「崩溃窗口可判定 + 不双写」，值。

### 2.4.1 WAL 自愈：拿锁先愈合「别人的」pending，不依赖原请求重试

`replayOrComplete(repoRoot, key)` 按**当前请求的 key** 查记录，这有一个致命边界：请求 A 写完 `pending` 和第 1 行后进程崩了，随后进来的是**请求 B（新 key）**。B 查自己的 key 什么都查不到，于是按「无记录 + 与快照不符」撞 `ledgerDrift` 抛 `LEDGER_WRITE_CONFLICT` —— **整仓被一笔没人会再重试的残留记录锁死到 GC 超时**。

收口：`mutateLedger` 拿锁后、跑 `fn` 前，先扫 `applied/` 里 `status==='pending'` 的记录（单写者锁下最多一条），**先愈合再执行本请求**：

- 字节与记录一致 → 按 2.4 判定表补完到 `revIntent`、翻 `applied`，在 `runtime/ops` 记一条 `healed:true`（归属是原 key，回执给不出去也不假装给）；
- 字节被改脏 → **不愈合**，抛 `LEDGER_WRITE_CONFLICT` 并把出问题的 id 与摘要写进错误体（此时拒绝是对的：仓确实被外部改过）；但超过 GC TTL 的脏 pending 改走 GC 分支（`runtime/ops` 记 `healed:false` 后删记录，不改台账），否则这笔没人会再重试的记录会把整仓锁死到永远；
- 愈合本身是「按记录重写字节」，天然幂等，重跑一次结果相同。

这样 WAL 才对得起「**写前日志**」这个名字：恢复的动力来自下一个写者，而不是「祈祷原请求还会重试」。

### 2.5 机制三：`result` 落盘与键冲突

- `applied` 记录存 `result`（序列化后 ≤ 8KB，覆盖全部 28 个 op 的现实体积）；超限则存 `resultDigest` + `resultOmitted:true`，重放回执为 `{ok:true, replayed:true, revision, resultDigest, resultOmitted:true}` —— **明确弱于首发回执，不假装等价**。若 A3 转发链需要完整回执，由引擎在内存里带（进程活着时天然有），跨重启的只剩下 ok/revision/code。
- **同 key 不同 `argsDigest`** → `IDEMPOTENCY_KEY_CONFLICT`，fail-closed。UUID 撞键为零，命中这条只可能是调用方复用了 key，必须报错而不是静默返回旧结果。

### 2.6 机制四：owner 决策只在这一个函数里，且默认降级而不是拒绝

`ledgerWriteOwner()` 返回 `{ owner: 'local' | 'engine', reason }`，结论交给 `mutateLedger`：

1. **引擎在场**：转发；失败有界重试（指数退避，键即同一个 `idempotencyKey`）→ 仍失败则**降级本地写**，`writer:'local-fallback'`。
2. **引擎不在**：直接本地写，`writer:'local'`。
3. **拿不到锁**：`LEDGER_LOCK_TIMEOUT` 原样抛（唯一 fail-closed 的口，且本来就存在）。

**为什么降级而不是 fail-closed（必须写清代价）**：本工具的主场景是「用户在 DSH 里正干活」，因为一台外部 daemon 挂了就 deny 一次 `code_op set`，是砍自己的腿。而**正确性由锁保证，不依赖引擎在场** —— 引擎提供的是「集中排序 + 幂等记录 + 单点观测」，不是互斥。代价只有一个：引擎若缓存了读值，可能读到旧版本 → 收口见隐患 3。

### 2.7 机制五：两段式 —— 锁内只改数据，副作用全在锁外

`fn` 的契约（进 JSDoc + 测试桩）：

- 锁内**只允许**读内存快照、改 `data` 对象、返回结果；
- **禁止** `spawn` / `exec` / 网络 / 起会话 / 建 worktree；
- 需要外部结果的一律**先算、后锁内提交**两段式。

这是 `mutateLedger` 既有设计的自然延伸（它已经做到「锁内重读、只落差集」），A2 把它从「惯例」变成**可断言的契约**。

### 2.8 与 A1 的接缝

`ledgerWriteOwner()` 的结论**不进 A1 的 `DEPS`**（A1 定死注入面在单 view 内 memo，而引擎存活状态是随时变的，memo 会把它冻成脏缓存）。改为 `code_op capabilities` 返回值的**顶层字段** `ledgerOwner: { owner, reason }`，与 `face`/`wiring` 并列，文档里标明「服务面现查、不走 memo」。A2 不新增闸口：owner 决策发生在锁内，闸口在锁外，两者不混。

### 2.9 幂等键的边界（防止被当成万能重试）

| 类别 | 例子 | 幂等键能否救 |
|---|---|---|
| 台账写（全部） | 28 个 op 里所有 `mutateLedger` 调用 | **能**：同 key = 同一次请求的重试，至多一次副作用 |
| 用户二次意图 | 连点两次 merge / 两次 `set blocked` | **不能也不需要**：新 key → 进 fn → 既有守卫给明确拒绝码 |
| 外部副作用 | 建 worktree、push、跑测试、起会话 | **不能**：各有自己的幂等（副本存在即复用、分支已存在即报）。拿台账键去包 `push` 只会造出「说了成功其实没推」的新版本谎话 |

---

## 三、隐患反思（按会咬人的程度排序）

### 1）重试与真意图再次混淆（v1 踩过的坑，v2 靠「键即请求 id」堵死）

- **收口**：键只在 `createOpRegistry().run` 生成一次，只有转发层能复用；**代码里没有任何一处能按 args 算出键**（静态判据：`ops.js` 之外不得出现构造 `idempotencyKey` 的代码；`run` 之外不得出现把 `randomUUID` 赋给它的行）。
- **可断言验收**：两次独立调用 `set #444 status=blocked`（中间插一次 `set in_progress`）→ 三次都生效，revision +3；第三次**不得**是 `replayed`。

### 2）崩溃窗口被判成外部改脏（v1 信息论上判不出来）

- **收口**：2.4 的 pending 前置 redo 日志 + `replayOrComplete` 的纯判定表（字节比对，不猜）。
- **可断言验收**：构造 `pending` + 行已写 → `pending-complete`，重写后 revision = `revIntent`，且 `progress` 只追加一次；把某行改脏一个字 → `conflict`；无记录但实体变了 → 仍是既有 `LEDGER_WRITE_CONFLICT`。

### 3）引擎回来时用缓存写，覆盖掉降级期写入（lost update）

- **收口**：契约层写死 —— 引擎**写**路径必须在锁内重读 `revision`，缓存只用于读展示且按 `revision` 失效；`local-fallback` 写入时在 `runtime/` 留一条 watermark（最后本地 revision）。
- **可断言验收**：mock 引擎持一份过时快照 → 写请求被要求先重读，最终台账 revision 严格单调、无回退。

### 4）redo 记录自身变成第二个写口 / 无限膨胀 / 半截文件

- **收口**：只在 `mutateLedger` 锁内写，用既有 `writeAtomic`（`lib/concerto-store.js:218`）；GC（默认 1h，参数化）**也在锁内**跑，避免删掉别人正在写的；只落 `runtime/applied/`，不进版本库、不进 `issues/`；`pending` 超过 TTL 仍未完成 → GC 时按判定表处理：字节与记录一致则补完成，否则记一条 `runtime/ops` 告警后删记录（不改台账）。
- **可断言验收**：并发两进程写同一 key → 只有一个完整的 `applied/<key>.json`（非半截）；造 100 条过期记录 → 一次写后清到 TTL 内、无 IO 报错、无台账变化。

### 5）锁内做了锁外的事（merge 跑测试 / dispatch 起会话）

- **收口**：2.7 的 `fn` 契约 + 测试桩（注入会记录调用的 `spawn` 桩，断言锁内调用数为 0）。**交付前必须核一遍** merge 的测试闸（`runner.runCommand`）与 dispatch 的建副本/起会话是否真在 `mutateLedger` 之外 —— 若其中任何一段在锁内，落地单要先拆掉它。
- **可断言验收**：桩断言锁内 `spawn` 计数为 0；给 merge 造一个 3 秒的假测试命令，另起一条 `set` 写请求，断言 `set` 不必等满 3 秒。

### 6）有人直写实体文件，绕开唯一写口

- **收口**：静态判据 —— `.Concerto/issues` 下的写盘只允许出现在 `lib/concerto-store.js`（`:218` `writeAtomic`、`:512-517` 迁移分支）；审校清单加一问。
- **可断言验收**：在别的 lib 文件里写一句 `writeFileAtomic(join(dir,'issues','x.json'), …)` → 判据 FAIL。

### 7）迁移期布局不一致（老 `issues.json` 只读回退 vs `issues/` 目录）

`lib/concerto-store.js:9-11/:415-419/:484-497` 已三态（目录布局 / 老文件只读回退 / 并存以目录为准）。转发到引擎时若版本不同会读到另一套布局。

- **收口**：A3 握手带 `layout: 'issues-dir@1'`，不符即拒；A2 侧只要求把当前 layout 报给 `ledgerWriteOwner()`。
- **可断言验收**：mock 引擎声明旧 layout → 写被拒且台账未变（不是写到一半）。

### 8）审计日志与台账对不上，事后无法归因

- **收口**：每条写日志带 `{ op, actor, work, revisionBefore, revisionAfter, writer, idempotencyKey, replayed }`。对账口径（v2 修正，把重放与失败算进去）：
  - `ok && !replayed` 的写 op：`revisionAfter - revisionBefore === 1`；
  - `replayed || !ok`（含锁超时、守卫拒绝）：增量为 `0`。
- **可断言验收**：跑一轮写 → 对账函数对所有条目成立；构造「日志有、台账没有」的现场，对账必须报出具体 op。

### 9）半截 `applied` 记录被当成「已应用」（读到 `pending` 却说成功）

- **收口**：回执里 `replayed:true` 只在 `status==='applied'` 时出现；`pending` 走 `pending-complete` 后才算成功，且回执带 `completed:true` 以示区别；`OP_DEGRADED` 式的「弱成功」必须显式标字段，不许靠文案区分。
- **可断言验收**：pending 现场下回执必须含 `completed:true` 且不含 `replayed`；applied 现场下必须含 `replayed:true` 且不含 `completed`。

### 10）残留 pending 把整仓锁死到 GC 超时

原请求崩在 `pending` 之后不会再回来，而下一个**不同 key** 的写者按「无记录 + 与快照不符」必撞 `ledgerDrift` → 全局卡死一小时。这是「按 key 查记录」的必然副作用。

- **收口**：2.4.1 的 `healPending()` —— 恢复动力来自下一个写者，不依赖原请求重试；愈合归属记在原 key 上（`runtime/ops` 记 `healed:true`），当前请求照常执行。
- **可断言验收**：造请求 A 的 `pending`（第 1 行已写）→ 发起**请求 B**（新 key）→ B 必须成功，台账 revision = A.`revIntent` + 1，`progress` 只追加一次，A 记录翻成 `applied`；把 A 的第 1 行改脏后发起 B → B 抛 `LEDGER_WRITE_CONFLICT` 且错误体带出问题 id（不是静默愈合）。

### 11）两段式 op 自己撞自己的 key

单个请求内两次 `mutateLedger`（锁内标记 → 锁外执行 → 锁内提交）若共用一个裸 key，第二次会命中第一次的重放或报 `IDEMPOTENCY_KEY_CONFLICT`。

- **收口**：2.3 的 `ledgerTxn` 计数器自动拼 `#1`/`#2`；op 层不得在失败后重调 `mutateLedger`（同一事务的重试留在 `mutateLedger` 内部）。
- **可断言验收**：模拟一个两段式 op（两次 `mutateLedger`）→ 两笔都在台账生效（revision +2），无 `IDEMPOTENCY_KEY_CONFLICT`；整请求重试一次 → 两笔都 `replayed:true`，revision 不变。

---

## 四、要改 / 新增的文件路径

| 路径 | 动作 |
|---|---|
| `lib/concerto-store.js` | `mutateLedger`（:1090）加 `idempotencyKey` / `writer`；新增 `ledgerWriteOwner()`、`writePendingRecord()`/`flipApplied()`、`replayOrComplete(repoRoot, key)`（纯判定 + 一个写动作）、`reapApplied()`（锁内 GC）、`APPLIED_DIR` 常量；`audit` 写入处补 `writer`；**不动**锁语义 |
| `lib/concerto-store.js`（续） | `healPending()`（2.4.1，锁内、`fn` 之前调用，扫残留 pending 并愈合） |
| `lib/ops.js` | `run`（:432）进入 op 前生成一次 `ledgerTxn = { key: randomUUID(), n: 0 }`（`node:crypto`）并塞进 context；**不加任何 op 参数** |
| `lib/tools-op.js` | 不改参数表；把 `idempotencyKey` 从 context 透传到 `mutateLedger`；结果型 op 的守卫码原样回传（不因 key 存在而绕过） |
| `lib/tools-concerto-set.js` | 写回执与 `audit.writer` 贯通（`set` 走 `applyIssuePatch`/`mutateLedger`） |
| `lib/concerto-worktree.js` / `lib/tools-merge.js` | 核并拆掉锁内副作用（隐患 5），测试闸结果先算后提交 |
| `lib/tools-concerto-plan.js`（或 `capabilities` op 所在处） | `capabilities` 顶层加 `ledgerOwner`（现查、不走 memo，见 2.8） |
| `lib/mcp.js` | `recordOpsCall`（:204-218）补 `revisionBefore/revisionAfter/writer/idempotencyKey/replayed` |
| `test/ledger-single-writer.test.mjs` | **新增**：并发双进程、请求级幂等（同 key 重放 / 不同 key 各生效）、键冲突、pending 自愈（**B 愈合 A**）、`pending-complete` 不双写 progress、改脏判 conflict、两段式 phase 后缀、降级留痕、锁超时、对账公式、静态判据。工作区规则要求「改动闸/校验必须走真实执行边界」→ 用 `child_process` 起两个真 node 进程 |
| `test/fixtures/ledger-writer/*` | **新增**：子进程写入脚本 + 构造 `pending` / 半截 / 改脏现场的夹具 |

不改：`lib/fs-lock.js`（复用 `withFileLock` 的 owner/token/判活语义）、台账落盘粒度（#163）、任何 op 的对外参数与语义、`runtime/ops-*.jsonl` 的写入路径（只加字段）。

---

## 五、验收判据

**能机器判（进 `npm test`）**

1. 并发：两个真 node 进程各写 50 次 `set` → 100 次全部生效、`revision` 严格单调 +100、无丢更新、无重复 `progress` 追加。
2. 请求级幂等：同 `idempotencyKey` + 同 args 重放 5 次 → 台账只变一次，后 4 次 `replayed:true` 且 `result` 与首发一致。
3. **合法重复不被吞**：`blocked` → `in_progress` → `blocked` 三次独立调用（不同 key）→ 三次全生效，revision +3，第三次不得 `replayed`。
4. 键冲突：同 key + 不同 args → `IDEMPOTENCY_KEY_CONFLICT`，台账未变。
5. 二次意图：连点两次 `merge`（不同 key）→ 第二次被既有守卫拒（明确 code），不是 `replayed:true`。
6. 崩溃恢复（同 key）：`pending` + 行已写 → `pending-complete`，revision = `revIntent`，`progress` 只追加一次，回执含 `completed:true` 不含 `replayed`。
7. 崩溃恢复（**跨 key 自愈**）：A 留下 `pending` 后发起 B → B 成功，revision = A.`revIntent` + 1，A 翻 `applied`，`runtime/ops` 有 `healed:true`。
8. 改脏检测不被削弱：`pending` + 行被改一个字 → `conflict`（同 key 与跨 key 两条路径都一样）；无记录 + 实体变了 → 仍是 `LEDGER_WRITE_CONFLICT`。
9. 两段式：一个请求内两次 `mutateLedger` → revision +2 无键冲突；整请求重试 → 两笔均 `replayed:true`、revision 不变。
10. 降级：mock 引擎不在 → `set` 成功且 `audit.writer === 'local-fallback'`，`capabilities.ledgerOwner.reason` 说明原因。
11. 锁争用：占住锁至超时 → `LEDGER_LOCK_TIMEOUT`，台账**一个字未变**。
12. 锁内无副作用：`spawn` 计数为 0；3 秒假测试期间另一条写请求不被阻塞。
13. 静态：`.Concerto/issues` 的写盘只出现在 `lib/concerto-store.js`；`idempotencyKey` 只在 `ops.js` 生成、无按 args 派生。
14. 对账：`ok && !replayed` 的写 op 增量 `=== 1`，`replayed || !ok` 增量 `=== 0`。
15. layout：mock 引擎声明旧 layout → 写被拒且台账未变。
16. 记录体积：`result` 超 8KB → 落 `resultDigest` + `resultOmitted:true`，重放回执显式弱化。

**判不了（写清为什么）**

- **真机三进程分叉**（DSH GUI + hub + 未来 daemon 同时在线）：单测能用真子进程覆盖锁竞争，但完整在线组合只能真机跑，属 C4 live-proof。
- **GC TTL 取多少**：运营参数（键是 UUID，TTL 无语义副作用），只能定「必须可配 + 默认 1h」。
- **引擎是否真的「写路径不用缓存」**：引擎未实现（D1），A2 只能定契约 + mock 断言，真正确认要等 D1 落地后的 live-proof。
- **`result` 8KB 界是否够**：界是经验值，只能靠「超限显式降级」保证不出谎，不能断言界一定够。

---

## 六、边界（不做什么）

- **不做 daemon**（D1）、**不做反向通道**（A3）：A2 只把接缝挖好，转发在 A3 填。
- **不改锁协议**：`withFileLock` / `owner.json` / 判活 / 超龄接管一律复用；A2 只消费它的 `LEDGER_LOCK_TIMEOUT`。
- **不引入数据库/SQLite/消息队列**：台账仍是「每 issue 一个文件 + meta」，redo 记录就是一个小 JSON 文件。
- **不做内容哈希去重/防抖**：实例 5 就是它的反例；幂等键只表示一次请求。
- **不做跨机台账**：单仓单机，不加分布式协调。
- **不改落盘粒度、不改「冲突不重放 fn」原则**：崩溃恢复走 redo（按记录字节重写），**任何路径都不重跑 fn**。
- **不把 `runtime/ops-*.jsonl` 并进锁**：它 append-only、不承载状态机；只加字段做对账。
- **不让幂等键接管外部副作用**（push / 建 worktree / 起会话）：见 2.9。
