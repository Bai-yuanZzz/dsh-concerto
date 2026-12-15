# 状态层重设计（方案，非实现）

> 方案来源：对账报告 docs/issue-255-state-reconciliation.md（#255）；实现单 #256。

> 输入：`docs/issue-255-state-reconciliation.md`（对账报告，245 单全覆盖）+ 主干 `6d8d456` 现场代码。
> 本文只出方案：**不改代码、不开单、不提交**。落地路径建议 `docs/state-machine-redesign.md`（由实现单复制进去）。
> **溯源基准**：`4ff8a87`（普查数字于此测量，即本单普查时的代码树）。
> **行号基准**：本文自指用锚点、不写 `:行号`；外部代码的 `path:line` 按合并树 `86fcb3e` 取（#258/#261 之后的树）。引用到的文件在这棵树与合入主干后的合并树里内容相同（`lib/concerto-gates-merge.js`、`lib/concerto-gate-policy.js` 与主干逐字节相同；`lib/concerto-store.js`、`lib/concerto-dispatch-bind.js` 的改动在本单里；#256/#257/#258 都已落在这棵树上），所以同一组行号在合并树上成立。**#261 回来后 `lib/concerto-store.js:58` 的 `STATUSES` 仍在 `:58`**（注释行数不变，demo 断言 `:899-900`）。改本单代码后必须对改后的树整篇重取（#258 七审给 `applyIssuePatch` 插了 8 行，守卫与表级都在新位置）。§0–§6 保留方案写作时（主干 `98394ee`）的**行为描述**作依据 —— `cancel`/`CANCELLED` 已被 #256 改掉，`STATUSES` 八状态在 #256 被删两个、**#261 已还原**（保留但零写点）；实际交付看下方「落地情况」表；§7 是 #256 的施工原文，行号同上。某句说「今天」而所指代码已是改后的样子时，认「落地情况」表，不认那句话。
> #258 之后：`lib/concerto-store.js` 新增 `isClosed`/`isRedoable`（`applyIssuePatch` 里的统一重开清理），`isLanded` 与两条守卫整体后移：`ISSUE_ALREADY_CLOSED` 守卫 `:583-584`（权限判定 `mayReopen` `:580-582`）、`ISSUE_STATUS_REGRESSION` `:591-594`、`isLanded` `:411-415`、`isClosed` `:427-430`、`assertChildIdResolvable` `:480-533`、`opts.reopen` 同笔清理由 `:605-607`。

## 落地情况（#256，实现单回填）

§0–§6 保留原样作依据；下表是**实际交付**与方案的差异，逐条点名。

| 方案 | 落地 |
|---|---|
| `closedReason` 五值 + 结算成为唯一写点（§2.2、§5） | `lib/concerto-outcome.js`、`lib/concerto-dispatch-land.js` |
| `cancel` 改落 `DONE + abandoned`，带 `closedReasonBy/At/reason`（§2.1） | `lib/runtime.js`、`lib/watcher-command.js` |
| 远端 `not_planned` → `DONE + abandoned`（§8 A） | 只在 action 层（`lib/remote-sync.js:174`）；落盘被 `lib/watcher-remote.js:58` 的 `REMOTE_CLOSE_STATUSES` 早返回拦住，`status`/`closedReason` 都不动 |
| `STATUSES` 删 `PLANNING`/`AUDITING`（§1.1） | `lib/concerto-store.js`；**#261 已还原成 8 值**（§8 更正裁定：保留，零写点 ≠ 该删词表） |
| §3.3 **五条** GAP，`FAILED_UNWRITTEN` 与 `FAILED_BORROWED` 两条独立分支、互斥 | `lib/concerto-outcome.js` 的 `gapsOf` |
| `code_state` 每行显示关单理由与 GAP（§5 接线点 1） | `lib/tools-basic.js` |
| §5 接线点 2（主管锚点 risk 行加 GAP 计数） | **没做**：锚点是主 Agent 手写的一次性快照，塞进一个要跑全表的函数不合适；要看计数直接跑 §7 探针 |
| 存量回填脚本（§4） | `scripts/backfill-closed-reason.mjs` |
| §4 表格 C2：`#50 #52 #53` 标 `closedReason:'merged'` | **没做，且有意不写**（见下） |
| #257：中止（`DONE + abandoned`）不算「已落地」，且能 `code_op set status=READY` 重开 | `lib/concerto-store.js:411` 的 `isLanded` 排除 `abandoned`；`lib/tools-concerto-set.js:95-98` 把重开算成 `reopen` 交给台账同笔清 `closedReason/By/At/reason`，回执 `:357` 写「已重开」；出口文案 `lib/concerto-dispatch-bind.js:161`（`ISSUE_CLOSED`）与 `lib/runtime.js:170-171`（cancel 回执里的重开提示）；测试 `test/cancel-reopen.test.mjs` |
| #260：中止单不许被合并闸合进主干 | `lib/concerto-gates-merge.js:189-202`（行号按合并树取）：入口判 `closedReason==='abandoned'` 即回 `ISSUE_ABANDONED`，回执给重开口 `code_op set id=N status=READY`。判定只此一处 —— 手动 `code_merge`（`lib/tools-merge.js:128`）与审校 PASS 自动合并（`lib/index.js:86`）都走这个函数；已落地优先（`DONE + mergeCommit` 仍短路 `ALREADY_MERGED`）；测试 `test/merge-abandoned.test.mjs` |
| #258：把「已落地」拆成两个谓词 —— `isClosed`（写入保护：DONE/FAILED/mergeCommit）与 `isLanded`（语义：进没进主干）；重开统一成 `upsertIssue(..., { reopen: true })` | `lib/concerto-store.js:427`（`isClosed`）、`:437`（`isRedoable`）、`:605`（`opts.reopen` 同笔清理由，唯一实现）、`:583`（`ISSUE_ALREADY_CLOSED` 守卫改读 `isClosed`，七审起按锁内 `prev` 再判 `mayReopen` `:580-582`）；结算 `lib/concerto-dispatch-land.js:304`（`keep`）、`:299-300`（`reasonLocked` 两条并列：已写过理由的结束单不再改写；已落地但还没写理由的过渡态只许写 `merged`，否则合并窗口里迟到的 `failed` 会把已合的单读成跑挂的）；重做入口 `lib/concerto-dispatch-bind.js:129`、`:323`（备单 submit 对 FAILED 行同样显式 `reopen`）、`lib/concerto-dispatch-send.js:385`、`lib/tools-concerto-set.js:95`/`:442`；文案 `lib/tools-concerto-set.js:109`；测试 `test/closed-write-guard.test.mjs`（含合并窗口与反证：改回 `isLanded` 一条用例转红 —— `test/closed-write-guard.test.mjs:77`；备单对 FAILED 不传 `reopen` 则 `:170` 转红） |

**两处与方案文档不一致，都按主管口径改了，写在这里免得下一个人照旧文重做：**

1. **`#50 #52 #53` 不回填任何字段。** 它们是 `GAP:FAILED_UNWRITTEN`（FAILED 且 `error` 空，现役代码写不出来），同时是 `GAP:ORPHAN_MERGE`。§4 的 C2 要求给它们标 `closedReason:'merged'`，但那是把「不知道谁写的」写成「已落地」；§7 验收本身也只要求 `DONE_UNEXPLAINED` 与 `FAILED_BORROWED` 为 0，并明确允许这 3 条常驻告警。机器不替人下这个结论。
2. **web 面板不单独显示关单理由。** 面板按台账 `status` 染色（`web/src/App.jsx:37`/`:423` 的 `CANCELLED`/`BLOCKED` 染色保留，读旧台账仍会遇到）；要看理由走 `code_state`。

GAP **不进任何闸**（§5 红线）：`decideRelease`/`decideReuse`/`isLanded`/`lib/concerto-store.js:583-584`/`:591-594` 未动，新增写点为零。
（#257 之后：`isLanded` 只因「中止 ≠ 落地」收紧了一行，与 GAP 仍无关；同文件经 #257 插入 5 行、#258 再前移、#258 七审又插 8 行，本文引用 `lib/concerto-store.js:544`/`:554` 的现值是 `:583`（`ISSUE_ALREADY_CLOSED` 守卫）/`:594`（`ISSUE_STATUS_REGRESSION` 返回）。）

## 0. 现状（实测，非摘抄）

| 事实 | 值 | 证据 |
|---|---|---|
| 声明状态集合 | 8 个：`READY / RUNNING / PLANNING / AUDITING / APPROVING / REVIEW / DONE / FAILED`（#256 曾删 `PLANNING`/`AUDITING`，**#261 已还原**；两者保留但零写点） | `lib/concerto-store.js:58` |
| 实际写点覆盖 | 6 个（`PLANNING`、`AUDITING` **零写点**） | 全仓 `status: '<X>'` 写点清单见 §2（合法性）与 §3.1（写点） |
| 第 9 个事实状态（#256 前） | `CANCELLED` 由远端回放写入（GitHub `not_planned`），不在 `STATUSES` 里；#256 后改落 `DONE + abandoned` | `lib/remote-sync.js:172-175`；`lib/client.js:378`/`:454` 已按它染色 |
| 全量分布（245 单，此刻） | `DONE 233 / FAILED 5 / READY 4 / REVIEW 3 / RUNNING 0` | `.Concerto/issues/*.json` 逐条 `JSON.parse` |
| `DONE` 无 `mergeCommit` | 6 条：`#15 #16 #33`（`#128` 前无该字段）、`#143`（EPERM + 人工补）、`#114 #192`（**结论型关单**） | 同报告 §C1 |
| `FAILED` 借义 | 3 条实为「已落地被打回」（`#50 #52 #53`，sha 在册但已不可达）；2 条实为「人工中止」（`#13 #254`，`error:"人工中止"`） | 同报告 §C2/§C3；本次复读 `error` 字段佐证 |
| 「放弃」的写点（#256 前） | **#256 前 `code_op cancel` 一定写 `FAILED` + `error:'人工中止'`**，是活代码不是历史；#256 后改为落 `DONE + closedReason:'abandoned'`（见落地情况表） | `lib/runtime.js:114-121`、`lib/watcher-command.js:115-122` |
| 落盘两道关（不是一道） | 表级 `mutateLedger`（锁 / `revision+1` / 漂移复核）→ 行级 `applyIssuePatch`（身份闸 `:565`、终态闸 `:583-584`（权限判定 `mayReopen` `:580-582`）、单调性闸 `:591-594`） | `lib/concerto-store.js:553-611`（行级）、`:730-797`（表级） |
| 合法跳过行级闸的写点 | **新行导入**：`importedRow()` 直接 `data.issues.push(row)`，不经 `applyIssuePatch`（`lib/remote-store.js:299-301`，行由 `:151` 造、`status:'READY'` 在 `:170`） | 只过表级闸。**这是合法的**：行级三道闸都要跟「前态」比（终态/倒退/身份），新行没有前态，比不了。同函数 `:296` 对**更新**路径就要求守卫通过，否则抛错 —— 两条分支的不对称正是「只对已存在的行加行级闸」的写法，不是漏洞 |

**一条必须先说的发现（它推翻了报告里那条判据的可用形式）**：报告建议「`FAILED` 必须带 `error` 或 `closedReason`」。实测 `#13`、`#254` **都有** `error:"人工中止"` —— 因为 `cancel` 本来就往 `error` 里写这四个字（#256 前的写点；`lib/runtime.js:114-121`，现在是关单写点）。所以「有没有 `error`」不能区分「执行失败」与「人工关单」，判据必须**看值**（§3.3），否则新字段会被同一个习惯绕开，等于没加。

### 0.1 作用域：状态机是「每仓一份」，不是全局一份

这一点必须先钉死，否则 §3 的 GAP 判据、§4 的迁移脚本、§7 的验收都会写错范围。

| 层 | 落在哪 | 内容 | 隔离键 |
|---|---|---|---|
| **仓库级**（状态机本体） | `<repo>/.Concerto/issues/<id>.json` + `<repo>/.Concerto/issues/_meta`（`CONCERTO_DIR='.Concerto'` `lib/concerto-store.js:32`、`ISSUES_DIR='issues'` `:36`/`:83`；旧的单文件 `issues.json` 已迁移到目录形态，见 `:350-383`） | issue 行、`status`、`review`/`audit`、`closedReason`（本方案新增）、`revision` | **repo root**：`code_op .. work=<仓库名或目录>` 解析；不在授权工作区 → 拒读（`lib/tools-introspect.js:151`、`lib/tools-memory.js:46`） |
| **用户级**（跨仓簿记） | `~/.dsh/coordinate/`（`lib/coordinate-home.js`） | `marks.json`（childId → (repo, issue)）、`workspaces.json`、`projects.json`、`bindings.json`、`runtime/*.jsonl`、`letters.jsonl` | 无隔离，**单份**；靠 value 里带的 `repo` 区分归属 |
| **会话级** | 会话自身的工作目录 + 会话头 | 一个会话当前绑定一个工作区；`work` 参数可以在单次调用里指向别的仓 | 会话 |
| **进程级** | 进程内 | `MAX_GROUPS`、`withMergeLock`（`lib/concerto-merge-lock.js:18`）、`seq` 计数器（`lib/concerto-ids.js:13`） | 进程 |

由此四条硬结论：

1. **issue 号只在仓内唯一**。`#190` 在 A 仓与 B 仓是两个互不相关的东西；`mintLocalId`（`lib/remote-store.js:145-148`）也在各自 `data.seq` 上自增。所以任何汇总视图必须先带仓名，任何迁移脚本必须**以仓库根为参数**（`scripts/backfill-closed-reason.mjs <repoRoot>`，不许向上递归扫父目录）。
2. **`MAX_GROUPS=2` 是每仓的，不是全局的**。`runningCount(issues)`（`lib/concerto-dispatch-decide.js` 附近）只数传进来的那个数组，派单读的是本仓台账 → N 个授权仓最多 2N 个在飞。今天在本仓撞到的 `TOO_MANY_GROUPS` 是**仓内**两个槽被占，不是全机两个槽。若本意是「整机 2 个」，现在没有这个闸；若本意是「每仓 2 个」，那文案「槽是共享的全局 2 个」是错的（§8 记一笔）。
3. **锁天然分仓**：`mutateLedger` 的锁文件在 `<repo>/.Concerto/issues.json.lock`（`lib/concerto-store.js:39`/`:694`），`withMergeLock` 键是 `resolve(lettersRoot(dir)).toLowerCase()` —— 都不跨仓。所以「多仓并行」在文件层本来就安全，不需要全局锁，也不该加（加了就把并行能力废掉）。
4. **跨仓唯一的状态关联是 `marks.json`**：`RUNNING` 的证据（`childId` 能解析出登记）落在用户级单份文件里，登记里带 `repo` —— 这就是为什么换绑/抹除要判归属（`MARK_OWNERSHIP_*`），也是为什么同一 `childId` 不能同时属于两个仓的单。

**对方案的影响**：状态机结构（§1 六状态、§2 合法性表）与仓数无关，**不用改**；要按仓参数化的是三个东西 —— 迁移脚本（§4）、GAP 渲染（`code_state` 只列本仓；面板/信使汇总时必须逐仓显示，不许把 `#12` 的两个仓加成一个数）、验收口径（`GAP:FAILED_BORROWED = 0` 是**逐仓**成立，不是全机求和为 0）。§7 第 7/9 条据此补参数。

## 1. 状态清单（一个状态一个含义）

保留状态轴不动，**用 `closedReason` 收掉借义**，不新增状态。理由见 §1.2。

| 状态 | 唯一含义 | 终态 | 允许关单理由（`closedReason`） |
|---|---|---|---|
| `READY` | 排队中，没有写者位 | 否 | — |
| `RUNNING` | 有写者位（`childId` 在册、未结算） | 否 | — |
| `REVIEW` | 干完了，改动在副本里等合并闸 | 否 | — |
| `APPROVING` | 合并决策被挂起，等人点头 | 否 | — |
| `DONE` | **关单**（不再需要任何动作） | 是 | `merged` / `abandoned` / `superseded` |
| `FAILED` | **执行失败**（执行器/流程挂了，非人的决定） | 是 | `failed` |

`closedReason` 五值，冻结：

| 值 | 含义 | 必带字段 |
|---|---|---|
| `merged` | 合进主干 | `mergeCommit`（且可达） |
| `abandoned` | 人决定不做 / 判死 | `closedReasonBy` + `closedReasonAt` + `reason` 文本 |
| `superseded` | 已被别的单吸收 / 被更大改动覆盖 | 同上 + `supersededBy`（单号） |
| `blocked` | 被外部依赖挡住而关单（不是「现在挡住」——那用 `triage=blocked`） | 同上 |
| `failed` | 执行失败（唯一允许配 `FAILED` 的值） | `error`（且不是中止短语） |

### 1.1 `PLANNING` / `AUDITING` / `CANCELLED` 的处置

- `PLANNING`、`AUDITING`：声明 8 个状态里这 2 个**从未有写点**（`grep` 全仓无 `status: 'PLANNING'` / `'AUDITING'` 落盘路径，只有 `code_state` 的显示兜底 `lib/tools-basic.js:128-133`）。**结论更正：保留在 `STATUSES` 里**（设计会话 2026-12-12 裁定，#261 已还原 8 值）—— 零写点 ≠ 该删词表，词表是给外部写入立据的；要收敛就删写点，不要删词。
- `CANCELLED`：远端权威（GitHub `not_planned`）会把本地单写成它（#256 前；`lib/remote-sync.js:172-175`，现在映射成 `DONE + abandoned`），但它**不在** `STATUSES`、也不带 `closedReason`。处置二选一，建议 **A**：
  - **A（建议）**：远端映射改成 `DONE` + `closedReason:'abandoned'`（`not_planned` 就是「上游决定不做」），`CANCELLED` 从本地台账消失。改点：`lib/remote-sync.js:174-175`。
  - B：把 `CANCELLED` 收进 `STATUSES`，并同样要求 `closedReason`。代价：多一个终态，所有 `isLanded`/染色分支都要跟一遍。

### 1.2 为什么不拆状态（二选一的理由）

`DONE` 借义的解法有两条：拆成 `DONE`（已落地）/ `CLOSED`（结论型关单），或加 `closedReason` 字段。**选字段，不拆状态**，三条理由：

1. **状态轴现在的消费方全是「下一步谁动」**：`code_state` 分组（`lib/tools-basic.js:125-166`）、`decideDispatch` 的复用、合并闸的 `isLanded`。拆状态会让这些地方从「等于某值」变成「等于两值之一」，每一处都要改，改一处漏一处就是新 bug —— 这正是 #152/#190 那类「同一谓词写多份」的复发形态。
2. **差异的实质是「关单理由」**，不是流程阶段。报告的分类（C1c `DONE` 借义、C3/C4 `FAILED` 借义）都发生在**终态**上，终态之后没有「下一步」，只有「为什么结束」。
3. **兼容成本**：`closedReason` 是 `applyIssuePatch` 里一行默认值（`null`），存量 245 条不用改就能读；拆状态则 233 条 `DONE` 要逐条判「落地了没」才能分派到新状态。

## 2. 状态 × 操作合法性表

操作面取自 `lib/ops.js`（`code_op` 的 op 表）与合并闸。**「判定所在行」= 今天真的会在那里拦**；标「无闸」的是今天不校验、只能靠约定，新设计里要么补读侧告警、要么明确不管。

| 操作 | 允许的起始状态 | 落到的状态 | 判定所在行（今天） | 不合法时说什么 |
|---|---|---|---|---|
| 备单 `submit` | 无行 | `READY` | `lib/concerto-store.js:545`（`rowDefaults`）、`:567` | — |
| 派单 `dispatch`（新建） | `READY`、`REVIEW`（返工重派）；`FAILED` 领取时自动重做，`DONE` 需先重开 | `RUNNING` | `lib/concerto-dispatch-bind.js:126`、`lib/concerto-dispatch-send.js:434`/`:462` | `ISSUE_ALREADY_CLOSED`（终态单不许回 RUNNING，`lib/concerto-store.js:583-584`） |
| 派单 `dispatch`（复用） | `RUNNING`（`LIVE`/`RESUMABLE`） | 不变 | `lib/concerto-dispatch-decide.js:108-119`、`:186-231` | `CHILD_CONFLICT`/`CHILD_RESUMABLE`/`CHILD_LIVENESS_UNKNOWN`/`CHILD_TOMBSTONED`（`decideReuse` 返回，`lib/concerto-dispatch-run.js` 落回执） |
| 换绑 `set childId` | `READY`/`RUNNING`/`REVIEW`/`FAILED` | `RUNNING`（`keepReview` 时保持 `REVIEW`） | `lib/tools-concerto-set.js:298`、`:93-100` | `CHILD_ID_UNRESOLVED`/`CHILD_ID_FOREIGN`（`lib/concerto-store.js:480-533`）、`CHILD_LIVENESS_UNKNOWN`（需 `rebind=true+operator`） |
| 结算 `settle` | `RUNNING`（也接受 `READY`/`FAILED` 的巡检式重写） | `REVIEW`（成功未合）/ `DONE`（已合）/ `FAILED`（执行异常） | `lib/concerto-dispatch-land.js:284`；`keep` 守卫 `:304` | 已落地单只更新报告、不改 status（`:304`），回执写明 `keep` |
| 写审校 `set review` | 任意（证据写入，不动 status） | 不变 | `lib/tools-concerto-set.js:144-158`（身份自判）、`lib/concerto-review-record.js` | 身份不认 → 不写；副本脏 → `REVIEW_DIRTY_COPY`（`lib/concerto-review-record.js:233`） |
| 写审计 `set audit` | 任意 | 不变 | `lib/tools-concerto-set.js`（同 review 通道） | 身份不认 → 不写 |
| 合并 `merge` | `REVIEW`、`APPROVING` | `DONE` | 闸序 `lib/concerto-gates-merge.js:713-714`；`APPROVING` 写 `:635`、退回 `:605`（行号按合并树取） | `ISSUE_ABANDONED`（中止单，`:195-202`）、`ALREADY_MERGED`（`:183-187`）、`REVIEW_REQUIRED`/`AUDIT_FAILED`/`CONSTRAINT_*`/`TEST_*`/`USER_DRIFT`/`DIRTY_COPY`/`MERGE_CONFLICT`/`APPROVAL_REQUIRED`（`lib/concerto-gate-policy.js:40-153`） |
| 放行 `approve` | `APPROVING` | `DONE` | `lib/concerto-gates-merge.js:590`（取 `decideRelease` 的 decision）、身份只认根会话 | `APPROVAL_IDENTITY_UNKNOWN`；非 `APPROVING` 时 `approve` 无意义（今天不报错，属缺口） |
| 中止 `cancel` | `READY`/`RUNNING`/`REVIEW`/`APPROVING` | **#256 前落 `FAILED` + `error:'人工中止'`**（现落 `DONE + abandoned`） | `lib/runtime.js:114-121`、`lib/watcher-command.js:115-122` | 终态单会撞 `ISSUE_ALREADY_CLOSED`，回执是「status 未改」而不是「已中止」——新设计里应显式说 `ALREADY_CLOSED` |
| `reopen` | `DONE`/`FAILED` | `READY` | 中止单（`closedReason=abandoned`）与跑挂单（`FAILED`）：`set` 通道直接放行并同笔清理由（`lib/tools-concerto-set.js:98` 把 `{ reopen }` 交给台账，回执 `:357`）；其它终态走运维入口 `upsertIssue(dir, patch, { reopen:true })`（`lib/concerto-store.js:605-607` 同笔清理由，远端另清 `mergeCommit` `:598-601`） | 其它理由的终态单撞 `ISSUE_ALREADY_CLOSED`，回执「status 未改」并点明重开入口（`lib/tools-concerto-set.js:109`） |

**新设计对这张表的改动只有三处，且都是「把已有含义写实」**：

1. `cancel` 落 **`DONE` + `closedReason:'abandoned'`**（不再写 `FAILED`）。改点：`lib/runtime.js:114-121`、`lib/watcher-command.js:115-122` 附近把「落 FAILED」换成「落关单」。这是**唯一需要碰写点的地方**，且不碰任何 `decide*`。
2. `settle` 的 `FAILED` 只在 `outcome.ok===false` 且错误来自执行器时写；`closedReason:'failed'` 同批写（`lib/concerto-dispatch-land.js:280-319` 加两个字段，判定逻辑不变）。
3. `dispatch`/`rebind` 对终态单的拒绝文案统一成 `ALREADY_CLOSED`，并指到 `reopen`（今天是 `ISSUE_ALREADY_CLOSED` + 一句散文，够用但不一致；改文案不算改闸）。

> 写点分类见 §3.1。

## 3. 字段语义（每个状态的证据）

| 状态 | 必带字段 | 「这个状态的证据」 | 缺了怎么报 |
|---|---|---|---|
| `READY` | `id`、`title`、`body`（含 `## 怎么做`）、`write_scope` 或 `folders` | 无（排队态不需要证据） | 备单时 `BODY_NO_PLAN` 拒（`lib/ops.js` 的 submit） |
| `RUNNING` | `childId`（能解析出登记） | `markOf(childId)` 命中 + `updatedAt` 新鲜 | 身份闸在入口抛 `CHILD_ID_UNRESOLVED`（`lib/concerto-store.js:525-530`） |
| `REVIEW` | `report` 或 `changedFiles` | 副本 HEAD == `report` 里引用的 sha；`review.sha` 记录审校过的树 | 合并闸 `REVIEW_REQUIRED` |
| `APPROVING` | `gate.code` ∈ 触发放行的码 + `risk` 条目 | `decideRelease` 的 `action:'approve'`（`lib/concerto-gate-policy.js:122-143`） | 缺则按 `REVIEW` 处理 |
| `DONE` | `closedReason`；`merged` 时还要 `mergeCommit` | `merged`：`git merge-base --is-ancestor <sha> main` 为真；其余三值：`closedReasonBy/At/reason` | **`GAP:DONE_UNEXPLAINED`**（§3.3） |
| `FAILED` | `error`（且不是中止短语）+ `closedReason:'failed'` | 会话日志最后一轮正常收尾 but 结局 `ok:false`（`decideReuse` 的 DEAD 证据同源） | **`GAP:FAILED_NO_EVIDENCE`** / `GAP:FAILED_BORROWED` |

### 3.1 写点普查（#262）

§0「实际写点覆盖 6 个」与 §3.3 第 5 条都建立在「谁写这个状态」这件事上，但此前没有一份写点清单可查。本节是逐值普查结果：**8 个值的迁移写点全部定位到 `file:line`**，`PLANNING`/`AUDITING` 是真零写点（不是没查到）。另有 `lib/concerto-writer.js:227` 的回滚还原路径可写回任意前值，属快照还原，不计入迁移写点（见注 5）。行号按文首 banner 取：`lib/` 的引用按合并树 `86fcb3e`；本节自指一律用锚点（不写 `:行号`）。

分类口径（三值）：`settle:dispatch-land` = 落盘经 `lib/concerto-dispatch-land.js:233` 的 `settleIssue()`；`settle:cancel` = 经取消路径（`lib/runtime.js:118`、`lib/watcher-command.js:117` 也调同一个 `settleIssue`，区别只在 `closedReason:'abandoned'`）；`unlocated` = 不经那两处落盘 —— **不表示查不到**，只表示写点散在各自模块里。写点 = 能把该值落进台账的独立路径；泛用 pass-through 落盘行（`lib/watcher-remote.js:67` 出 patch、`:106` 落盘）**按分支分别计入各自状态** —— 远端 close 与「PR 关而未合 → 重开跑」都从 `:67` 出，故它按分支在 `DONE` 与 `READY` 各计一次。计数**不含** `code_op set status=<X>` 这条通用人工通道（`lib/tools-concerto-set.js:31-32` 收字段、`:98` 落盘，无白名单，8 个值全部可写），否则每个状态都 +1，反而看不清「流水线在哪写」。写点标 `unlocated` 而又追不到证据的条目，注释照抄：`疑 superseded（#54–#57 覆盖同一 write_scope），无写点证据，故写点仍 unlocated` —— 本单 8 个值**无一**落入这种情形（全部定位到 `file:line`，两个零写点是真零）。

| 状态 | 写点数 | 写点清单（文件:行 + 哪段） | 分类 |
|---|---|---|---|
| `READY` | 9 | ① `lib/concerto-dispatch-bind.js:302`（`nextStatus`）+ `:315-316` 落盘 —— 备单 `submit`/绑定副本：既非 `RUNNING` 也非 `REVIEW` 时写 `READY`（**这才是备单的写点**；§2 该行记的 `rowDefaults` 只是兜底，见注 4）<br>② `lib/concerto-store.js:545`（`rowDefaults`）→ `:567` —— 任何不带 `status` 的新行兜底 `READY`<br>③ `lib/concerto-dispatch-send.js:216` —— 派单时台账还没这一行，先立 `{status:'READY'}` 幻影行（#188/#228，失败由 `dropPhantomRow` 删）<br>④ `lib/watcher-remote.js:72` —— 远端 reopen：`remoteWriteback()` 的 `newAttempt` 分支给 patch 写 `READY`（`{reopen:true,source:'remote'}`，watcher 轮询 `applyRemoteActions` 在 `:106` 落盘）<br>⑤ `lib/remote-store.js:170`（`importedRow`）—— GitHub issue 首次导入的新行（`data.issues.push`，绕行级闸，§0 最后一行已裁定为合法）<br>⑥ `lib/concerto-reconcile.js:35`（`revive()`）—— 进程重启把无人推进的 `RUNNING` 收回 `READY`（直接改内存行，随 `mutateLedger` 落盘，同样绕行级闸）<br>⑦ `lib/tools-concerto-regress.js:38` —— `regress` 开回归单<br>⑧ `lib/tools-concerto-regress.js:82` —— `promote` 开升格单<br>⑨ `lib/remote-sync.js:181`（`const ready = setStatus(local, 'READY')`，PR 已关未合、issue 仍 open）→ action 由 `lib/watcher-remote.js:67` 的 pass-through patch 在 `:106` 落盘（与 `DONE`（远端回放）行是同一条 pass-through 的不同分支，按上文口径各计一次） | `unlocated`（9/9） |
| `RUNNING` | 4 | ① `lib/concerto-dispatch-bind.js:126`（`:129` 落盘）—— `markRunning()`，派单主路径 `:217`<br>② `lib/concerto-dispatch-send.js:401` —— `recordLedger()` 派单落账（`keepReview` 时剥掉 `status`）<br>③ `lib/concerto-dispatch-send.js:452` —— 落账失败的占位行，同口径<br>④ `lib/tools-concerto-set.js:435` —— `set childId=` 换绑时算出的 `RUNNING`（`keepReview` 时不写） | `unlocated`（4/4） |
| `PLANNING` | 0 | 零写点：全仓无 `status: 'PLANNING'`，也没有计算式写入。唯 `code_op set status=PLANNING` 能写（人工通道），因为写入侧不拦未知状态（`lib/concerto-store.js:56`） | `unlocated`（零写点） |
| `AUDITING` | 0 | 同 `PLANNING`：零写点，只有 `set` 人工通道可写（审计结论走 `issue.audit`，不动 `status`，见 §2「写审计」行） | `unlocated`（零写点） |
| `APPROVING` | 1 | `lib/concerto-gates-merge.js:635`（同笔 `:633-637` 写 `approving:{at,reason,risks}`）—— 合并闸判定需人工放行（`decideRelease` 出 `action:'approve'`，或账本已停在 `APPROVING`）。被拒时由 `:605` 退回 `REVIEW`（那是 `REVIEW` 的写点）<br>非写点：`lib/concerto-gate-policy.js:126`/`:139` 是 `decideRelease` 的**返回值**，不落盘 —— 把它数成写点会多数一个 | `unlocated`（1/1） |
| `REVIEW` | 5 | ① `lib/concerto-dispatch-land.js:284`（`:305-307` 落盘）—— 结算成功但未合并（`outcome.ok && merged !== true`）<br>② `lib/index-child-end.js:276` —— 审校会话结算兜底，仅当当前已是 `REVIEW`（`:275` 判）<br>③ `lib/index-child-end.js:334` —— 审计会话结算兜底，同条件（`:333` 判）<br>④ `lib/concerto-gates-merge.js:605` —— 曾在 `APPROVING` 的单本次判定被拒，退回 `REVIEW`<br>⑤ `lib/concerto-pr-create.js:41`（`persistPrIdentity()`）—— `code_op pr` 建 PR 成功即写 `REVIEW`（写点语义问题，§8 已记，另开单） | `settle:dispatch-land`（1/5）+ `unlocated`（4/5） |
| `DONE`（合并落地） | 1 | `lib/concerto-dispatch-land.js:284` —— 该表达式的 `outcome.merged === true` 支（`landMerge` `:64` 调 `settleIssue`）。非写点：全仓没有 `status: 'DONE'` 字面量写点（`lib/concerto-gate-policy.js:9` 是 JSDoc、`:149` 是返回值） | `settle:dispatch-land`（1/1） |
| `DONE`（取消/关单） | 1 | `lib/runtime.js:88` 的 `cancelIssue()` → `:118-120` `settleIssue(..., { closedReason: 'abandoned' })`（`lib/watcher-command.js:117` 走同一路径）；落盘仍是 `:284` 的 `closedByReason` 支，`closedReason` 由 `:285` 定 | `settle:cancel`（1/1） |
| `DONE`（远端回放） | 1 | `lib/watcher-remote.js:67` —— `status` 取自 `lib/remote-sync.js:165`/`:175` 的 `DONE` 翻译，由 `:106` 落盘；`not_planned` 的 `closedReason` 被 `:58` 的 `REMOTE_CLOSE_STATUSES` 早返回拦住，只写 `closedByRemote`（§0 落地表已记这条）。与 `READY` ⑨ 是同一条 pass-through 的不同分支，按上文口径各计一次 | `unlocated`（远端回放） |
| `FAILED` | 2 | ① `lib/concerto-dispatch-land.js:284` —— `outcome.ok === false` 且无 `closedReason`；`error` 由 `:320` 同笔写<br>② `lib/index-child-end.js:354` —— 子会话非正常结束：`settleIssue(dir, id, { ok:false, error: failure })`，落盘仍是上面那个表达式<br>非写点：全仓没有 `status: 'FAILED'` 字面量（demo/断言除外） | `settle:dispatch-land`（2/2） |

**三张对账结论**（与 §0、§3.3 逐一对应）：

1. **§0「实际写点覆盖 6 个（`PLANNING`、`AUDITING` 零写点）」成立**：有写点的正是 `READY / RUNNING / APPROVING / REVIEW / DONE / FAILED` 六个；两个空状态零写点。普查命令见 `docs/issue-262-report.md` §1（8 行逐值计数，`PLANNING`/`AUDITING` 各贴 0）。
2. **§3.3 第 5 条（`FAILED` 且 `error` 空是现役代码写不出来的）成立**：`FAILED` 的两个写点都出自 `lib/concerto-dispatch-land.js:284` 的同一个表达式，且 `error` 与它同笔（`:320`）；`lib/` 下没有第二个裸写 `FAILED` 的点。
3. **状态机真正的收敛点只有一个**：按行计 24 条写点里，经 `settleIssue()` 落盘的只有 5 条（`REVIEW` ①、`DONE` 合并支、`DONE` 取消支、`FAILED` ①②），其余 19 条各自直接 `upsertIssue()`。**这就是「加一条合法边要改十几个文件」的量化根据** —— 也是 §7 只承诺「把已有含义写实」、不承诺收敛写点的原因。（上一版这句写「其余 17 条」，与它自己的「四支 + 一次调用 = 5」对不上：按 23 条应为 18；本轮拆 `DONE` 后为 24 条、其余 19。已在 `docs/issue-262-report.md` §6 记为修正。）

> 注 4（§2 的一处指认偏差）：§2「备单 `submit`」行的判定所在行写的是 `lib/concerto-store.js:545`/`:567`（`rowDefaults`），而备单实际写 `READY` 的是 `lib/concerto-dispatch-bind.js:302` 的 `nextStatus` 计算与 `lib/concerto-dispatch-bind.js:315-316` 的同笔写入（`:315-316` 是 `upsertIssue` 调用里的 `status: nextStatus`，与 §3.1 `READY` 行 ① 同一处，不是两个写点）。两处都通，但 `rowDefaults` 只在「patch 里没带 status」时生效，备单是**带**的 —— 照 §2 去改写点会改错文件。按本单施工单要求，§2 表格行一律不动，差异记在这里。
>
> 注 5（回滚还原路径不进逐值计数）：`lib/concerto-writer.js:227` 的 `patch.status = before.status` 经 `upsertIssue(..., { origin: 'rollback' })` 能把任意前值写回，属快照还原而不是迁移写点，故不计入上表 —— 「8 个值的迁移写点全部定位」限定为迁移写点。
>
> 本节与 §2 表下的锚句都插在 §3.3 之前（§3.3 位于本节之后）；位置不写自指数，按落地提交现取：`git show <commit>:docs/state-machine-redesign.md | grep -n '^### 3\.3'`。本节内的 `lib/` 行号按文首 banner 的 `86fcb3e` 树取。

### 3.3 机器判据（值级，读模型用，不进合并闸）

五条，全部只读、纯函数、可在 `code_state` 里打标：

1. `GAP:DONE_UNEXPLAINED` — `status==='DONE'` 且无 `mergeCommit` 且无 `closedReason`。
2. `GAP:FAILED_BORROWED` — `status==='FAILED'` 且 `error` 命中 `/人工中止|用户中止|主管中止|手动中止|人工叫停|放弃/`。**这条是本次设计的核心**：它抓的正是 #256 前 `cancel` 那条活路径（`lib/runtime.js:114-121`；现在 cancel 已落 `DONE + abandoned`）。
3. `GAP:ORPHAN_MERGE` — 有 `mergeCommit` 但 `merge-base --is-ancestor` 为假（`#50 #52 #53`）。
4. `GAP:MERGED_NO_EVIDENCE` — `closedReason==='merged'` 但 `mergeCommit` 缺失。
5. `GAP:FAILED_UNWRITTEN` — `status==='FAILED'` 且 **`error` 为空**。这不是「借了 FAILED 的义」，是**写点未定位**（比借义严重一层，两者不许合并成一条）：现场里所有置 `FAILED` 的路径都必带 `error` —— `lib/concerto-dispatch-land.js:284`（`status = outcome.ok ? … : 'FAILED'`）与 `:320`（`...(outcome.ok ? {} : { error: String(outcome.error ?? '子会话非正常结束').trim() })`）同一次写，#256 前的 `cancel` 走 `lib/runtime.js:114-121` / `lib/watcher-command.js:115-122` 传 `error:'人工中止'`；`lib/` 下没有第二个裸写 `FAILED` 的点（`git grep -n "status: *'FAILED'" main -- lib scripts` 零命中：`FAILED` 只由 `lib/concerto-dispatch-land.js:284` 那个表达式产生，从没有字面量写点）。所以「FAILED 且 `error` 空」= **现役代码写不出来**，只能是旧版本/手改/外部写法，必须人工定因。
   > 值级判据只回答「能不能判定」，回答不了「谁写的」。#50/#52/#53 属第 5 条（无写点可解释，report 自称「主干被 reset」），不是第 2 条。

判据的**输入是台账行 + 一次 `git merge-base` 探针**，不是 `report` 文本 —— 文本可以编，祖先关系不能。

## 4. 与台账的兼容（10 条不一致 + 1 条无法判定）

原则：**存量不追改 status，只补字段；补不了的人工确认后一次性脚本改，脚本默认 dry-run。**

| 类 | 单号 | 处置 | 理由 |
|---|---|---|---|
| C1a | `#15 #16 #33` | 回填 `mergeCommit`（`git log --grep '^merge issue-15$'` 取 sha），`closedReason:'merged'` | 报告已证这三个提交都是主干祖先，回填是**恢复事实**不是编造 |
| C1b | `#143` | 同 C1a（主干 `7196524`） | 同上 |
| C1c | `#114` `#192` | `closedReason:'abandoned'`（#114）/ `'superseded'` + `supersededBy:'182'`（#192）；status 保持 `DONE` | 它们本来就是关单，缺的是理由；改 status 会造新的不一致 |
| C2 | `#50 #52 #53` | **不动 status**，只标 `closedReason:'merged'`，由 `GAP:ORPHAN_MERGE` 常驻告警 | 提交已被历史重写甩掉，是否「真落地」需人逐个看 hunk；机器不该替人下这个结论 |
| C3/C4 | `#13 #254` | `closedReason:'abandoned'`，status `FAILED → DONE`（合法：写 `DONE` 不会被 `:575-576` 拦） | `FAILED` 只剩「执行失败」一个含义，这两条必须搬走 |

迁移脚本形态（建议 `scripts/backfill-closed-reason.mjs`）：默认 dry-run 打印 diff；`--apply` 才写；写必须走 `mutateLedger`（不裸写 `.Concerto/issues/*.json`，否则绕开 `revision`/`updatedAt`/drift 复核，`lib/concerto-store.js:730-797`）。**断言（验收口径）**：apply 后再跑一次 `code_state`，`GAP:FAILED_BORROWED` 计数为 **0**、`GAP:DONE_UNEXPLAINED` 为 **0**；`GAP:ORPHAN_MERGE` 允许为 **3**（`#50 #52 #53`，人工未决）。

## 5. 接线边界（「不改闸」的确切含义）

**明确不动（逐条点名，改任何一条都算改闸，需另行批准）**：

| 不动的东西 | 位置 |
|---|---|
| `decideRelease()` 七条规则与其返回的 `status` | `lib/concerto-gate-policy.js:40-154` |
| `decideReuse()` / `decideDispatch()` / `REUSE_STATES` | `lib/concerto-dispatch-decide.js:108-232` |
| 合并四闸顺序与判定（审校→判据→测试→漂移→合并） | `lib/concerto-gates-merge.js:713-714`（合并段闸序）、`:972-975`（`--no-commit` 两步合并，测试闸跑在合并树上）（行号按合并树取） |
| `isLanded()` 的语义（`DONE` 或 `mergeCommit`；中止不算——#257） | `lib/concerto-store.js:411-415` |
| `isClosed()` 的语义（写入保护：`DONE`/`FAILED`/`mergeCommit`，**不是**合并判据、不进任何闸） | `lib/concerto-store.js:427-430` |
| `ISSUE_ALREADY_CLOSED` / `ISSUE_STATUS_REGRESSION` 两条守卫 | `lib/concerto-store.js:583`/`:594` |
| `assertChildIdResolvable` 身份闸 | `lib/concerto-store.js:480-533` |
| 判活三态与墓碑 | `lib/concerto-dispatch-decide.js:128-232` |

**新增（纯读模型，无 I/O、无写盘）**：

- 新文件 `lib/concerto-outcome.js`：
  - `export const CLOSED_REASONS = Object.freeze(['merged','abandoned','superseded','blocked','failed'])`
  - `export function outcomeOf(issue, evidence)` → `{ state, kind:'merged'|'abandoned'|'superseded'|'failed'|'open', gaps:[...] }`（`evidence` 由调用方给 `{ reachable: boolean|null }`，本模块不跑 git）
  - `export function gapsOf(issue, evidence)` → 上面四条 GAP 的数组
  - `demo()` 自检（`node lib/concerto-outcome.js`），与仓里其余模块同风格
- 接线点只有两处，都是**只读渲染**：
  1. `code_state`(`lib/tools-basic.js:125-166`)：每条加 `关单理由=…` 与 `⚠ GAP:…`；
  2. 主管锚点/心跳（`lib/concerto-heartbeat.js`）的 risk 行加 `GAP 计数`。
- **不许做的接线**（这是本方案的红线）：把 `gapsOf` 塞进 `decideRelease` 或合并闸（等于新增合并判据 = 改闸）；把 `closedReason` 塞进 `isLanded`（等于改终态守卫，会动到 `#94`/`#228` 两条单调性规则）。

若将来确实要在合并闸里用上 `closedReason`（例如「`DONE` 无证据不许 `ALREADY_MERGED` 直接放行」），那是**第五道判据**，须单独批准 + 单独一单 + 单独审校；本方案不含。

**#260 已按这条程序走了前一半**：合并闸入口现在读一次 `closedReason==='abandoned'` 直接拒（`ISSUE_ABANDONED`，`lib/concerto-gates-merge.js:189-202`）。这不是第五道判据 —— 它排在所有闸之前、不参与闸序、不碰 `decideRelease`，只是把「中止单不该被合」这条本就成立的语义写进闸里。`closedReason` 仍未进 `isLanded`（红线照旧）。

## 6. 不做的清单

| 不做 | 理由 |
|---|---|
| 状态机库（xstate 等）、事件总线 | 状态 6 个、合法边 < 15 条，一张表能穷举；库解决的是「任意状态图 + 并发」，我们是单写入口 + 一把锁 |
| 拆分 `DONE` 为 `DONE`/`CLOSED` | 见 §1.2：读侧扩散 |
| 新增中心化 status 写点 | `mutateLedger`（表级锁+`revision`）+ `applyIssuePatch`（行级三闸）已是两道关（#152/#160），再包一层是重复。**注意「唯一漏斗」这个说法要收窄**：行级闸对**新行导入**是法外合法的（`lib/remote-store.js:299-301`，见 §0），别为了让新行也过 `applyIssuePatch` 去造一个空前态 |
| 给 `PLANNING`/`AUDITING` 补写点 | 零需求；词表保留（#261 裁定，§1.1 结论更正） |
| `closedReason` 允许自定义扩展值 | 五值足够，扩展会立刻长出第六种借义 |
| 自动迁移存量台账 | 台账是运行时资产；脚本默认 dry-run，逐类人工确认 |
| 把 GAP 判据挂进合并闸 | 改闸，需另行批准（§5） |
| 「状态流转图」生成工具/文档渲染 | 一张 Markdown 表就够，工具会腐烂 |
| 给 `triage` 与状态建立映射 | `triage` 是派单闸位（`lib/concerto-dispatch-prepare.js:91-104`），「挡住」与「关单」是两件事，#254 的教训正是把两者混用 |

## 7. 落地清单（文件级，供实现单直接抄）

| # | 文件 | 改什么 | 断言 |
|---|---|---|---|
| 1 | `lib/concerto-outcome.js`（新增） | `CLOSED_REASONS`、`outcomeOf`、`gapsOf`、`demo()` | demo: 四条 GAP 各命中一次；`DONE+merged` 带可达 sha → 无 GAP |
| 2 | `lib/tools-basic.js:125-166`（`code_state` 渲染） | 每条追加关单理由与 GAP 标记 | 现有 `tools-demo` 的 `code_state` 断言（`lib/tools-demo-extra.js:112`）仍绿 |
| 3 | `lib/concerto-dispatch-land.js:280-319` | `FAILED` 同批写 `closedReason:'failed'` | 结算单测：异常结局后 `closedReason==='failed'`；`merged` 结局写 `merged` |
| 4 | `lib/runtime.js:114-121`、`lib/watcher-command.js:115-122` | `cancel` 改落 `DONE + closedReason:'abandoned'`（含 `closedReasonBy/At/reason`） | `code_op cancel` 后 `status==='DONE'`、`error` 不再被写；`#13`/`#254` 那条借用路径消失 |
| 5 | `lib/concerto-store.js:58` | ~~从 `STATUSES` 删 `PLANNING`/`AUDITING`~~ —— **#261 已还原 8 值**（保留，§8 更正裁定） | `code_state` 对未知状态仍兜底（`:129`） |
| 6 | `lib/remote-sync.js:174-175` | `not_planned` → `DONE + closedReason:'abandoned'` | 现有断言 `:223` 从 `CANCELLED` 改 `DONE` |
| 7 | `scripts/backfill-closed-reason.mjs`（新增） | dry-run/`--apply`，走 `mutateLedger` | apply 两遍幂等：第二遍无 diff |
| 8 | `test/concerto-outcome.test.mjs`（新增） | 五条：GAP×4 + 无 GAP 正例 | `npm test` 内跑；不新建框架 |
| 9 | `docs/collaboration.md`（若已有状态一节） | 增「状态 = 阶段，关单理由 = 为什么结束」一段 | 文档行号引用用 `<sha> 取` 形态（`lib/constraint-doc-line-ref.js:151-152` 的规矩） |

**验收（人工判据，写进单里）**：

1. `code_state` 上 `GAP:FAILED_BORROWED` 与 `GAP:DONE_UNEXPLAINED` 均为 0；`GAP:FAILED_UNWRITTEN` 允许为 **3**（`#50 #52 #53`，无写点可解释、人工待定因，脚本不许替它们编 `closedReason`）；
2. 新 `cancel` 一条单后，台账 `status==='DONE'`、`closedReason==='abandoned'`、无 `error`；
3. `decideRelease` / `decideReuse` / `isLanded` / 两条守卫的**行为零变化**（可用现有单测全绿 + `git diff --stat` 证明这些文件未被改）；
4. 245 条存量里只有 §4 列出的 11 条被脚本触碰，其余逐字节不变（脚本输出可核）。

## 8. 裁定记录（主管会话 `cs-16ql9mb` 于 2026-12-11 23:25 定，本节优先于正文里的「建议」）

| 议题 | 裁定 | 对正文的影响 |
|---|---|---|
| 远端 `CANCELLED` | **走 A**：`not_planned` → `DONE + closedReason:'abandoned'`，本地不新增第 9 个状态 | §1.1 的 A 生效，B 作废；§7 第 6 条照抄 |
| 实现单 | 由主管在 `main` 仓开 **#256**（READY），施工单按 §7 九条 + 三条红线（GAP 不进闸、`closedReason` 不进 `isLanded`、不加中心化写点） | 本文档由实现者在第 0 步复制进 `docs/state-machine-redesign.md`，文件头标来源 #255 |
| `persistPrIdentity` 写 `status:'REVIEW'`（建 PR 就把单推进待合并区） | **另开一单**（排在 `#244` 之后），不并进 #256 —— 改它等于改一个写点，混进「不加写点」的单里会分不清红线 | 目标：`pr:{number,url,state}` 由 PR 路径维护、`status` 只由 `settle` 推进；验收「建 PR 后 `status` 不变、`pr` 有值」 |
| `GAP:REVIEW_NOT_FROM_SETTLE` | **暂不做**。若 `persistPrIdentity` 那单落地后 `status` 已不由 PR 路径写，该判据退化为冗余（YAGNI） | 待 `persistPrIdentity` 落地后再评估，不进 #256 |
| 「唯一漏斗 = `applyIssuePatch`」这个说法 | **收窄为两道关**：表级 `mutateLedger` + 行级 `applyIssuePatch`；新行导入只过表级（`lib/remote-store.js:299-301`），合法 | §0 与 §6 已按此修正 |
| `PLANNING`/`AUDITING` 的删留 | **保留**（设计会话于 2026-12-12 裁定，实现单 #261）：`STATUSES` 恢复原序 8 值；两者仍是零写点，但词表是给外部写入立据的，零写点 ≠ 该删词表 | §1.1 的「建议删掉」作废；§6 第 211 行、§7 第 5 条、落地情况表同步更正 |

**复核更正记录（同一轮）**：`lib/concerto-pr-create.js:39-44` 的定性从「直推」改为「过漏斗但语义错」（走 `upsertIssue`→`applyIssuePatch`，受 `:575-576`/`:583-586` 守卫）；`lib/watcher-remote.js:72` 归「状态判定点」不归「写盘点」（真写是 `:95`/`:106` 的 `upsertIssue`，落地时以 `grep -n "upsertIssue"` 现场为准）。
