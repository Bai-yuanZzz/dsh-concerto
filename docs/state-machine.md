# 状态机：一张表、一份写点清单、一份拒码清单

> 行号按 main `388cb9f34c2d91c405fbb8f5a6c69c433504db3d` 取（#310 收尾时按 main 树逐条重新 `grep -n`；`lib/concerto-state.js` 已在 main 上）—— 一份文档只按一棵树取。
> `main` 前移后这些 `path:line` 会整体漂移，要重取得按「合并后会落地的那棵树」重新 `grep -n`，别对旧值做加减。

本文件配 `lib/concerto-state.js`（纯数据 + 纯函数）与 `test/concerto-state.test.mjs`（25 个用例）。
**这三个东西现在都没有接线**：没有任何生产路径 import `concerto-state.js`，合并闸、dispatch、`code_op set` 的行为一行未变。下游若要用，用法是「查好的事实 → `deriveState(record, facts)` → 要拒就带 `code`」，函数在 `lib/concerto-state.js` 里。

## 1. 八个有写点的状态与它们的写点

`STATES`（`lib/concerto-state.js:33`）取台账现役的八个有写点的值。逐值 `git grep -n "status = \|status: '"` 只有下面这些**生产**写点（demo、断言、测试里的同名字符串不算）：

| 状态 | 生产写点 |
| --- | --- |
| `READY` | `lib/concerto-store.js:559`（建行兜底）、`lib/concerto-intake.js:174`（归一化缺省）、`lib/concerto-dispatch-send.js:216`（upsert 立行）、`lib/tools-concerto-regress.js:38`、`:82`、`lib/watcher-remote.js:100`、`lib/remote-store.js:170`、`lib/remote-sync.js:206`、`lib/concerto-reconcile.js:35`（重启收敛，直接赋值，绕过 `applyIssuePatch` 的回归闸） |
| `RUNNING` | `lib/concerto-dispatch-bind.js:139`、`lib/concerto-dispatch-send.js:401`、`:452`（keepReview 分支）、`lib/tools-concerto-set.js:462`、`lib/remote-sync.js:246` |
| `REVIEW` | `lib/index-child-end.js:311`、`:369`（子会话结算兜底）、`lib/concerto-gates-merge.js:621`（APPROVING 被拒时退回）、`lib/concerto-pr-create.js:50` |
| `APPROVING` | `lib/concerto-gate-policy.js:126`、`:139`、`lib/concerto-gates-merge.js:653` |
| `DONE` | `lib/concerto-gate-policy.js:149`（返回值）、`lib/concerto-dispatch-land.js:288`（三分支三元式）+ 归并点 `lib/index-child-end.js:311`/`:369` |
| `FAILED` | 只有 `lib/concerto-dispatch-land.js:288` 的失败支（子会话失败经 `lib/index-child-end.js:390-392` 的 `settleIssue({ ok:false })` 汇入）；全仓没有 `status: 'FAILED'` 字面量的生产写点 |
| `TRIAGING` | `lib/index-child-end.js`（审校 FAIL 超轮后转分诊） |
| `PARKED` | `lib/index-child-end.js`（triage 用尽自动搁置，走 store 私有通道 `autoParkTriageIssue`）、`lib/concerto-review-triage.js`（主管 split/park 四动作） |

`lib/concerto-store.js:59` 写着 10 值：`PLANNING` 与 `AUDITING` **零生产写点**（逐值 grep 无命中），只有 `code_op set status=<X>` 这条无白名单的人工通道写得进。本单不动它们：`STATES` 只收八个有写点的值，词表本身保留（`docs/state-machine-redesign.md:99`、`:159` 已裁定「删写点不删词」）。

写口只有一个：`applyIssuePatch`（`lib/concerto-store.js:567`），落盘走 `mutateLedger`（`:746`，持 `LEDGER_LOCK_FILE`，见 `:39`）与 `upsertIssue`（`:834`）。`saveIssues` 现在**不是函数**了——这名字只剩在注释里（`lib/concerto-live.js:10`、`lib/watcher-remote.js:122`）与静态守卫 `test/save-issues-guard.test.mjs`（它断言 `lib/*.js` 里不再出现裸 `saveIssues(` 调用）。读侧 `loadIssues` 在 `:309`。

## 2. 拒码清单

前段（dispatch/判活）：`CHILD_TOMBSTONED`（`lib/concerto-dispatch-decide.js:192`）、`CHILD_RESUMABLE` 与 `CHILD_CONFLICT`（同一处产出，`lib/concerto-writer.js:130`）、`CHILD_LIVENESS_UNKNOWN`（`lib/concerto-dispatch-decide.js:227`、`lib/concerto-writer.js:136`）；孤儿换绑没有拒码（`rebind.orphan`）。绑定时另有三码：`CHILD_ID_FOREIGN`（`lib/concerto-store.js:521`）、`CHILD_ID_UNRESOLVED`（`:542`）、`CHILD_ID_UNREGISTERED`（`lib/tools-concerto-set.js:257`），换绑撞已有绑定时 `CHILD_CONFLICT`（`lib/concerto-dispatch-bind.js:186`）。

合并闸前段（审校 → 审计 → 判据 → 放行），独立成码的：

| 码 | 出处 |
| --- | --- |
| `NO_ISSUE_ID` | `lib/concerto-gates-merge.js:175`（另有 `:178` 的 id 非法） |
| `NO_RUN_COMMAND` | `lib/concerto-gates-merge.js:176`（调用方没给 runCommand；不是台账事实，表里不建行，见 §6） |
| `ALREADY_MERGED` | `lib/concerto-gates-merge.js:199`（sha **且** DONE）、`:240`（空壳副本）、`:401`（中转读台账 `isLanded`）、`:763`（祖先预判） |
| `ISSUE_ABANDONED` | `lib/concerto-gates-merge.js:212` |
| `NO_WORKSPACE` | `lib/concerto-gates-merge.js:229`、`:232` |
| `REVIEW_REQUIRED` | `lib/concerto-gates-merge.js:446` |
| `REVIEW_STALE` | `lib/concerto-gates-merge.js:481`、`:530` |
| `REVIEW_UNVERIFIED` | `lib/concerto-gates-merge.js:504` |
| `AUDIT_FAILED` | `lib/concerto-gates-merge.js:552` |
| `CONSTRAINT_UNVERIFIED` / `CONSTRAINT_FAILED` | `lib/concerto-gate-policy.js:105` / `:116`（判据在子进程里跑，判不了是 UNKNOWN，不是通过） |
| `APPROVAL_REQUIRED` | `lib/concerto-gates-merge.js:658`（放行判定） |

后段（现场：提交 → 祖先 → 测试计划 → 覆盖率 → 漂移 → 冲突）：`MERGE_IN_PROGRESS`（`:688`）、`COMMIT_FAILED`（`:704`、`:1241`）、`DIRTY_COPY`（`:709`）、`MERGE_BASE_UNKNOWN`（`:781`）、`TEST_UNVERIFIED`（`:836`、`:850`、`:1061`）、`REVIEW_PARTIAL`（`:910`、`:923`、`:1131`）、`REVIEW_NO_COVERAGE`（`:950`）、`USER_DRIFT`（`:970`）、`STASH_FAILED`（`:981`）、`MERGE_CONFLICT`（`:1002`）、`TEST_FAILED`（`:1094`）、`MERGE_TREE_NOT_STAGED`（`:1225`）。

闸内顺序以 `lib/concerto-gates-merge.js:732-733` 的注释为准，行表按同一顺序排。

写入侧两个码：`ISSUE_ALREADY_CLOSED`（`lib/concerto-store.js:598`）、`ISSUE_STATUS_REGRESSION`（`:608`）。

其余零散码（不进状态表，属各自模块的失败）：`REVIEW_WRITE_FAILED`（`lib/index-child-end.js:255`）、`REPORT_SHA_UNVERIFIED`（`lib/concerto-dispatch-land.js:275`、`:280`）、`LETTER_WRITE_FAILED`（`lib/letter-mailbox.js:262`）、`PR_LOOKUP_FAILED`/`PR_IDENTITY_FAILED`/`CHECKOUT_FAILED`/`PUSH_FAILED`/`HEAD_SHA_FAILED`/`PR_FAILED`（`lib/concerto-pr-create.js`）、`WORKTREE_FAILED`（`lib/concerto-worktree.js:306`）、`ADOPT_FAILED`（`lib/concerto-child-adopt.js:34`、`:65`）、`WORKTREE_COMMIT_FAILED`/`START_FAILED`（`lib/concerto-dispatch-send.js:176`、`:336`）、`FS_WRITE_FAILED`（`lib/fs-lock.js:259`）、`LEDGER_WRITE_FAILED`（`lib/index.js:108`）、`RECONCILE_FAILED`（`lib/remote-outbox.js:219`）。

## 3. 事实行表（`STATE_ROWS`，`lib/concerto-state.js:49`）

行序 = 真实判定顺序，第一条命中即返回。`when` 的键全部命中才算命中，数组 = 枚举，函数 = 谓词（`hit` 拿归一化后的值调用它，`lib/concerto-state.js:203`）；`state:null` = 保留台账原值（「要拒但不改状态」也是合法结论）。「事实没传」与「事实为 false」必须能被区分开，缺省方向照抄被镜像的真函数（`hasMark` 的真缺省是 `true`，见本节末）。每行尾注锚的是被镜像的符号（#370 起写 `path#函数名[/内层地标]`，此前是 `path:line` —— 行号随主干往前挪一次就全废，符号名不会）：「定义 → 该块结束」的区间里出现该行的码才算命中，符号改名/删除即锚失效。

**行表按「镜像现状」写，不按「状态机应该怎样」写。** 第一版在这里犯过两次错，都记在下面：

入场（`lib/concerto-gates-merge.js:175-242`）：

| when | → | code/blocker | 依据 |
| --- | --- | --- | --- |
| 无 `id` | 保留 | `NO_ISSUE_ID` | `:175`、`:178` |
| `status=DONE` **且** `mergeCommit` 在册 | `DONE` | `ALREADY_MERGED` | `:195-202` |
| `closedReason=abandoned`（**只**判这个字段，`status` 不看） | 保留 | `ISSUE_ABANDONED` | `:208-216`（`:210` 逐字：`String(closedReason).trim() === 'abandoned'`，大写归一不算） |
| `status=DONE` **且** `mergeCommit` 不在册 **且**无副本 | 保留 | `NO_WORKSPACE` | `:229`（旧台账遗留；有副本的同类不建模，见 §6） |
| `status=FAILED` | 保留 | —（终态，等 reopen） | `lib/concerto-store.js:451-452` 的 `isRedoable` 只认 FAILED |

> 旧版把 `landed` 写成「`status=DONE` 非 abandoned **或** 任意状态带 `mergeCommit`」，于是 #50（`FAILED` + 悬挂 sha + `worktree:""`）被判成 `DONE/ALREADY_MERGED`。闸根本不会这么说：`:197` 要求 **sha 且 DONE**，而 #50 连副本都没有，会在 `:229` 答 `NO_WORKSPACE`。现在 `factsOf`（`lib/concerto-state.js:150`）把 `mergeCommit` / `status` / `worktree` 拆成三个平级事实，不再合成 `landed`。

> 中止单那行（`:210`）是**拒**不是写：真闸那一支只 `return ISSUE_ABANDONED`，台账状态不动，所以行表给它 `state:null`（`DONE` 的中止单仍回 `DONE`，非 `DONE` 的脏台账回原值）。`abandoned` 也只判 `closedReason` —— #265 之前它还多要一个 `status === 'DONE'`，脏台账（`REVIEW`/`FAILED` + abandoned）会被当普通流程走完闸序。

判活（只对 `status=RUNNING` 问，`REVIEW`/`APPROVING` 的权威是合并闸不是会话死活）：墓碑优先于登记 → `CHILD_TOMBSTONED`；`LIVE` → 复用；`RESUMABLE` → **能续跑**（`decideReuse` 返回 `action:'reuse'`，`lib/concerto-dispatch-decide.js:201`），行表里记 `CHILD_RESUMABLE` 只是为了让 `set`/换绑那条路能拒（`lib/concerto-writer.js:130`），`blocker` 留空；`UNKNOWN` 且无登记无墓碑 → 孤儿换绑（无码）；`UNKNOWN` 有登记 → `CHILD_LIVENESS_UNKNOWN`；`DEAD` → 换绑；没给事实 → 不猜。

`READY` → 保留，无码。

合并闸·入场（`status ∈ {REVIEW, APPROVING}`，`lib/concerto-state.js:90` / `:92`）：

| when | → | code/blocker | 依据 |
| --- | --- | --- | --- |
| `worktree` 缺失（字段空 / 目录不在） | 保留 | `NO_WORKSPACE` | `:229`、`:232` |
| `worktree` 是空壳副本 | 保留 | `ALREADY_MERGED` | `:238-240` |

> 「空 worktree 在前」是指：副本存在性排在审校/审计/判据/现场**全部**合并闸之前（真实代码 `:229` 早于 `:446`），也早于空壳判定的 `ALREADY_MERGED`。行表里这两行紧贴合并闸块开头，与真实顺序一致。`FAILED` 不进这块：它在上一段就被判为终态，而 `deriveState` 不会替人去「试合并一张跑挂的单」；真要合 #50，闸会答 `NO_WORKSPACE`，报告 §5 已记下这条事实。

合并闸前段：`review ≠ 'PASS'` → `REVIEW_REQUIRED`（`:412` 判，`:446` 返回；同口径 `lib/concerto-gate-policy.js:92`）——「非 PASS 即拒」而不是一张枚举：`WARN`、非法值（`PENDING`）、空（没派过审校）全落这一行，`''` 也**不**算通过；比较是**逐字**的（真闸的 `normalizeReview` 只 `trim()` 不 `toUpperCase()`，`lib/concerto-review-parse.js:89-90`，小写 `pass` 判非法），所以 `factsOf` 里只有这一维不归一大小写；`reviewDirty` → `REVIEW_STALE`（`:481`）；`headUnreadable` **且审校结论绑了 sha**（`reviewShaBound`）→ `REVIEW_UNVERIFIED`（`:500-:504`）—— 真闸先取 `review.headSha ?? review.sha`，为空就走 legacy 放行（`:492-:494`），读不读得出 HEAD 根本不问，所以这一格必须带 sha 那一维；`reviewShaStale` → `REVIEW_STALE`（`:530`）；`audit=FAIL` → `AUDIT_FAILED`（`:552`）；`constraints ∈ {'',UNKNOWN}` → `CONSTRAINT_UNVERIFIED`（`gate-policy:105`）；`constraints=FAIL` → `CONSTRAINT_FAILED`（`gate-policy:116`）。放行判定（`:642-:671`）：`high`/`sensitive`（`gate-policy:119-131`、`:136`）或账本已停在 `APPROVING`（`alreadyApproving` `:643` → `needsApproval` `:644`）**且没有 `approve`** → 保留/写 `APPROVING` + `APPROVAL_REQUIRED`（写回 `:651-:655`）。**`approve` 不是终态行**：它只解除 `:649` 那一道拒绝，之后的现场段照样无条件跑，终态由末尾 `status: AT_MERGE → DONE` 兜底；写成 `approve:true → DONE` 并排在现场段之前，会把 `MERGE_CONFLICT`/`DIRTY_COPY`/`TEST_FAILED` 整段吞掉（返工 3 的阻断项，实测 `{approve:true, conflict:true}` 曾被判 `DONE`）。

后段（`lib/concerto-state.js:120-141`）：`MERGE_IN_PROGRESS`（`:688`）→ `COMMIT_FAILED`（副本状态读不出，`:704`）→ `DIRTY_COPY`（`:709`）→ **`mergeCommit` 在册 → `ALREADY_MERGED`**（`:721` 调 `rereadMerged`，`:392-405` 的 `isLanded` 判「DONE 非 abandoned 或 sha」——这是**第二条**落地口径，与入场 `:197` 不同，顺序也不同）→ `MERGE_BASE_UNKNOWN`（`:781`）→ `TEST_UNVERIFIED`（`:836`）→ `REVIEW_PARTIAL`（`:910` 一条都没执行 / `:923` 沙箱没被钉住，见 §6）→ `REVIEW_NO_COVERAGE`（`:950`）→ `USER_DRIFT`（`:970`）→ `STASH_FAILED`（`:981`）→ `MERGE_CONFLICT`（`:1002`）→ `TEST_FAILED`（`:1094`）→ `MERGE_TREE_NOT_STAGED`（`:1225`）→ `COMMIT_FAILED`（`:1241`）；全落空 → `DONE`。

兜底：`{}` → 保留台账值，不猜。

`factsOf` 是唯一入口：字符串一律 `trim().toUpperCase()`，**唯一例外是审校 verdict**（逐字比较，见上）；缺省值的方向照抄被镜像的真函数 —— `hasMark` 的真缺省是 **true**（`decideReuse` 的 `hasMark = true`，`lib/concerto-dispatch-decide.js:186`，保守拒），所以只有显式 `false` 才算无登记、才走 #244 孤儿换绑那条行；其余布尔只认 `=== true`（缺省 false）；`reviewShaBound` 由 `review.headSha ?? review.sha` 是否非空算出（`gates-merge:492` 的取值口径）—— 它是 `headUnreadable` 那一行必须配的维，调用方只传 `review:{verdict:'PASS'}` 时它自动为 false，表不会误报 `REVIEW_UNVERIFIED`；`spawnBlocked` 只认 `review.sandbox.spawnBlocked === true`（`gates-merge:883` 取的就是这一份插件落的事实，报告自述不参与）；`worktree` 只认 `missing`/`shell`/`present` 三个值，缺省/不认识的输入一律当「没查」（`''`），不会静默命中 `NO_WORKSPACE`。

## 4. 写守卫镜像（`transitionTo`，`lib/concerto-state.js:244`）

**没有事件迁移表。** 第一版写过一张 `TRANSITIONS`（READY→dispatch:RUNNING…），审校实测四处与真守卫相反：`REVIEW→READY` 被判回退、`FAILED→DONE` 被判关闭、`DONE→DONE` 被判拒、`DONE + reopen:true` 被判可开。那张表已删 —— 真守卫的两条 return 里含着 `want !== prevStatus`、`mayReopen` 这类**比较谓词**，数据行表表达不了，硬做就是再编一张幻想表。现在 `transitionTo` 逐支照抄 `lib/concerto-store.js` 的 `applyIssuePatch`：先 `:597`（已结束单），再 `:605`（RUNNING 单调性），每个分支注释标回行号；`test/concerto-state.test.mjs` 里有一张 11×7×6 的矩阵把 `transitionTo` 与真函数 `applyIssuePatch` 逐格比对（462 格），真函数改了而镜像没跟上就红。

`opts` 与 `applyIssuePatch` 同名同义：`reopen`（重开请求）、`force`、`origin:'rollback'`、`source:'remote'`。

| prev | want | opts | 真实结论 | 依据 |
| --- | --- | --- | --- | --- |
| `DONE` | `DONE` | — | 放行（幂等重写） | `:597` 判 `want !== prevStatus` |
| `DONE` | `REVIEW` | — | 拒 `ISSUE_ALREADY_CLOSED` | `:597` |
| `DONE` | `READY` | `reopen:true` | **仍拒**（`isRedoable` 只认 FAILED） | `:451-452、:594-598`；既有断言 `:955-957` |
| `DONE + closedReason=abandoned` | `READY` | `reopen:true` | 放行 | `:595` |
| `DONE + closedReason=merged` | `READY` | `reopen:true` | 拒 | `:451-452、:594-598` |
| `FAILED` | `RUNNING` | — | 拒 | `:597` |
| `FAILED` | `RUNNING` | `reopen:true` | 放行（可重做） | `:451` `isRedoable` |
| `FAILED` | `DONE` | — | 放行 | `:597` 只拦改成别的非 DONE 态 |
| `REVIEW` | `READY` | — | 放行（真实只拦 RUNNING→READY） | `:605` |
| `REVIEW + mergeCommit` | `READY` | — | 拒 `ISSUE_ALREADY_CLOSED` | `:597` `isClosed` 认 sha |
| `REVIEW + mergeCommit` | `DONE` | — | 放行（合并落地窗口） | `:597` |
| `RUNNING` | `READY` | — | 拒 `ISSUE_STATUS_REGRESSION` | `:605-608` |
| `RUNNING` | `READY` | `reopen`/`force`/`origin:'rollback'`/`source:'remote'` 任一 | 放行 | `:606-607` |
| 任意 | 不带 `status` | — | 不过问（守卫只判 status 写） | `:585、:597` |
| `DONE + closedReason=abandoned` | `REVIEW` | — | 拒（中止单不许被普通写翻回去） | `:597` + `:595` |

## 5. 一致性统计（一次性 sweep，2026-12-12 #265 修正后重跑）

这是「**状态未被表改写**」的统计，**不构成「表镜像正确」的证据**：非合并行 `state:null` 直接回抄台账 `status`，序列化后必然相等。证明表对闸的东西是 §3 每行的`path#符号`依据（#370 前是 `path:line`）与 `test/concerto-state.test.mjs` 里的逐格用例（稿内 462 格矩阵对 `applyIssuePatch`）。

拿 `main` 台账 255 条记录（`_meta.json` 是台账元数据不是单，已排除；比 #264 那次多 1 条 = 本单 #265 自己 RUNNING）逐条跑 `deriveState(record, facts)`，`facts` 只取本地能证明的事实（`worktree` 有没有登记；`markOf()` / `readTombstones()` 那一步本单没接，`child` 留空不探活）：

```
台账单数: 255
状态未被改写: 255 / 255
状态不在六值内: 0
台账状态分布: DONE 249 / FAILED 5 / RUNNING 1
deriveState: DONE 249 / FAILED 5 / RUNNING 1
code 分布: ALREADY_MERGED 243 / NO_WORKSPACE 4 / (无) 8
  └ NO_WORKSPACE: DONE 无 sha 且无副本 4 条（#15 #16 #192 #33）—— 真闸在 :229 也这么答
  └ (无): DONE 无 sha 但有副本 2 条（#114 #143，见 §6）+ FAILED 5 条（#13 #50 #52 #53 #254）+ RUNNING 1 条（#265 自己）
```

三条镜像修正没有改变任何一条台账的结论（改前改后逐条对比同为 255/255）：台账里没有「非 DONE + abandoned」的脏行，也没有非法 `review.verdict`，更没有走过 `reviewPartial` 的单——修正防的是**接线后**在真实数据上咬人（尤其 `spawnBlocked` 那条：审校被钉受限沙箱是默认形态）。

返工前那条「不一致」是表自己的错，不是台账的错：

| 单 | 台账 | 旧口径（错） | 新口径（对） |
| --- | --- | --- | --- |
| #50 | FAILED + sha `c5f0761` + `worktree:""` | DONE / `ALREADY_MERGED` | FAILED / 无码 |
| #52 | FAILED + sha `5df34f0` + `worktree:""` | DONE / `ALREADY_MERGED` | FAILED / 无码 |
| #53 | FAILED + sha `e48dcb0` + `worktree:""` | DONE / `ALREADY_MERGED` | FAILED / 无码 |

三单的 sha 都真实存在（`git cat-file -t` = commit），但都不在**任何分支**上（`git branch -a --contains` 为空），也不是 `main` 的祖先（`git merge-base --is-ancestor <sha> main` 退出 1）——「曾经合进某个分支，分支后来没了」。台账字段与状态互相矛盾是**台账脏**，不是表该替它编一个 DONE；真要合并 #50，`lib/concerto-gates-merge.js:229` 会先答 `NO_WORKSPACE`（副本为空），也不是 `ALREADY_MERGED`。改成 DONE 是另一单的事（改台账不是本单写域）。

复跑：脚本未入库（写域只有 `lib/docs/test`）。做法是把 `deriveState` 动态 import 进来，遍历 `.Concerto/issues/*.json`，忽略 `_` 开头文件，`facts` 传 `{ worktree: record.worktree ? 'present' : 'missing' }`。本单的 sweep 在副本内跑、跑完即删。

## 6. 已知上限

- **`reviewPartial` 与 `spawnBlocked`（#265）**：`REVIEW_PARTIAL` 在真闸里有两支来源——`:910`（`TEST-COVERAGE executed=0`，一条验证都没执行）与 `:923`（`review.sandbox.spawnBlocked !== true`，沙箱没被插件钉成受限）。行表那一条（`lib/concerto-state.js:132`）只镜像 `:923`：`reviewPartial && !spawnBlocked` 才拒；`spawnBlocked === true`（`gates-merge:883`，审校会话被钉受限沙箱的默认形态）时不在这里拒，而是交测试闸补验（`:934` → `:1123-:1138`：测试闸没跑就仍答 `REVIEW_PARTIAL`，跑了并通过才算满足）。漏这一维会把默认形态的审校几乎全判成「必须重审」。**`executed=0` 那一支没单独建维**：行表把 `reviewPartial` 当「部分覆盖且至少执行了一条」用，接线时若拿不到覆盖率分子，`reviewPartial:true + spawnBlocked:true` 会被表放行，而真闸在 `:910` 照拒——接线前要么加一维，要么别把 `executed=0` 传成 `reviewPartial`。
- `mergeCommit` 只读台账字段，**不校验 git 侧真实性**（§5 那三单就是反例）。要做强判据得加 `merge-base --is-ancestor`，那是接线阶段的事。
- 放行身份闸（`lib/concerto-gates-merge.js:666-671`）不建模：`approve:true` 之后真闸还要 `approvalIdentityOf(agent)` 判「谁在放行」，判不出就回 `APPROVAL_IDENTITY_UNKNOWN`（`lib/concerto-review-identity.js:90`）、状态不动。那是调用方身份而不是台账事实（同 `skip*` 开关一族），`approve` 只解除放行拒绝、`DONE` 由现场段落空后的末尾行给出。
- `DONE` 但台账没有 `mergeCommit` 且**有副本**（旧台账遗留，#114/#143）：闸不会短路成 `ALREADY_MERGED`，会继续往后段闸走，答案取决于审校/判据等更多事实，所以行表只对「无副本」这条确定结论建行（`:229` → `NO_WORKSPACE`），不替脏台账编一个落地判定。
- `NO_RUN_COMMAND`（`lib/concerto-gates-merge.js:176`）是调用方前置条件（没给 `runCommand` 函数），不是台账事实，行表里没有对应行；它排在 `NO_ISSUE_ID` 之后、任何台账读取之前。
- **表答的是拒绝码，不答拒绝后的状态回落**：真闸只在 `decision.action === 'refuse'` 分支里把 `APPROVING` 写回 `REVIEW`（`lib/concerto-gates-merge.js:610` / `:621`）；审校/审计那几道是 `:446` / `:481` / `:504` / `:530` / `:552` 的直接 return，不改台账状态。实际可达的回落只有走 `decideRelease` 的 `CONSTRAINT_*` 两条，所以那种情况下表答既有 `APPROVING`、真闸写回后是 `REVIEW`，差一档。要精确到「回落后的台账快照」得再加一维开关，本单不建（零接线，先用不上）。
- `skipReview` / `skipAudit` / `skipTest` 是 `code_merge` 的入参开关（`:441` / `:571` / `:802`），只**降级**对应那行（审校行被当 PASS、判据闸跳过、测试闸不跑），且只认主 Agent（根会话），实现者/子会话传入回 `SKIP_APPROVAL_REQUIRED`；表不建模它们 —— 把开关当事实传进来，等于让调用方自己给自己发 PASS，正是这套闸要防的事。要表达「审校被跳过」就传 `review:{verdict:'PASS'}` 之外的事实或直接别问表。
- 判活结论来自调用方查好的事实；`deriveState` 自己不探活、不读 marks。判不出死活一律 `CHILD_LIVENESS_UNKNOWN`，宁可拒也不猜。
- `PLANNING`/`AUDITING` 不在 `STATES` 里：写点为零。真有人用 `code_op set status=PLANNING` 写进去，`deriveState` 会走兜底行保留它，不报错——这是有意的（未知状态不改写台账）。
