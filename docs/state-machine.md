# 状态机：一张表、一份写点清单、一份拒码清单

> 行号按 `1e4bdc1`（= `main` tip，也是 `issue-264` 副本基线）的树取；新增文件 `lib/studio-state.js`、`test/studio-state.test.mjs` 按副本 HEAD 取。
> `main` 前移后这些 `path:line` 会整体漂移，要重取得按「合并后会落地的那棵树」重新 `grep -n`，别对旧值做加减。

本文件配 `lib/studio-state.js`（纯数据 + 纯函数）与 `test/studio-state.test.mjs`（15 条断言）。
**这三个东西现在都没有接线**：没有任何生产路径 import `studio-state.js`，合并闸、dispatch、`code_op set` 的行为一行未变。下游若要用，用法是「查好的事实 → `deriveState(record, facts)` → 要拒就带 `code`」，函数在 `lib/studio-state.js` 里。

## 1. 六个状态与它们的写点

`STATES`（`lib/studio-state.js` 顶部导出的六个值）取台账现役的六个值。逐值 `git grep -n "status = \|status: '"` 只有下面这些**生产**写点（demo、断言、测试里的同名字符串不算）：

| 状态 | 生产写点 |
| --- | --- |
| `READY` | `lib/studio-store.js:545`（建行兜底）、`lib/studio-intake.js:94`（归一化缺省）、`lib/studio-dispatch-send.js:216`（upsert 立行）、`lib/tools-studio-regress.js:38`、`:82`、`lib/watcher-remote.js:72`、`lib/remote-store.js:170`、`lib/remote-sync.js:155`、`lib/studio-reconcile.js:35`（重启收敛，直接赋值，绕过 `applyIssuePatch` 的回归闸） |
| `RUNNING` | `lib/studio-dispatch-bind.js:126`、`lib/studio-dispatch-send.js:401`、`:452`（keepReview 分支）、`lib/tools-studio-set.js:435`、`lib/remote-sync.js:191` |
| `REVIEW` | `lib/index-child-end.js:276`、`:334`（子会话结算兜底）、`lib/studio-gates-merge.js:605`（APPROVING 被拒时退回）、`lib/studio-pr-create.js:41` |
| `APPROVING` | `lib/studio-gate-policy.js:126`、`:139`、`lib/studio-gates-merge.js:635` |
| `DONE` | `lib/studio-gate-policy.js:149`（返回值）、`lib/studio-dispatch-land.js:284`（三分支三元式）+ 归并点 `lib/index-child-end.js:276`/`:334` |
| `FAILED` | 只有 `lib/studio-dispatch-land.js:284` 的失败支与 `lib/index-child-end.js:354`；全仓没有 `status: 'FAILED'` 字面量的生产写点 |

`lib/studio-store.js:58` 仍写着 8 值：`PLANNING` 与 `AUDITING` **零生产写点**（逐值 grep 无命中），只有 `code_op set status=<X>` 这条无白名单的人工通道写得进。本单不动它们：`STATES` 只收六个有写点的值，词表本身保留（`docs/state-machine-redesign.md:99`、`:159` 已裁定「删写点不删词」）。

写口只有一个：`applyIssuePatch`（`lib/studio-store.js:553`），落盘走 `mutateLedger`（`:730`，持 `LEDGER_LOCK_FILE`，见 `:39`）与 `upsertIssue`（`:816`）。`saveIssues` 现在**不是函数**了——这名字只剩在注释里（`lib/studio-live.js:10`、`lib/watcher-remote.js:94`）与静态守卫 `test/save-issues-guard.test.mjs`（它断言 `lib/*.js` 里不再出现裸 `saveIssues(` 调用）。读侧 `loadIssues` 在 `:308`。

## 2. 拒码清单

前段（dispatch/判活）：`CHILD_TOMBSTONED`（`lib/studio-dispatch-decide.js:192`）、`CHILD_RESUMABLE` 与 `CHILD_CONFLICT`（同一处产出，`lib/studio-writer.js:130`）、`CHILD_LIVENESS_UNKNOWN`（`lib/studio-dispatch-decide.js:227`、`lib/studio-writer.js:136`）；孤儿换绑没有拒码（`rebind.orphan`）。绑定时另有三码：`CHILD_ID_FOREIGN`（`lib/studio-store.js:507`）、`CHILD_ID_UNRESOLVED`（`:528`）、`CHILD_ID_UNREGISTERED`（`lib/tools-studio-set.js:230`），换绑撞已有绑定时 `CHILD_CONFLICT`（`lib/studio-dispatch-bind.js:168`）。

合并闸前段（审校 → 审计 → 判据 → 放行），独立成码的：

| 码 | 出处 |
| --- | --- |
| `NO_ISSUE_ID` | `lib/studio-gates-merge.js:172` |
| `ALREADY_MERGED` | `lib/studio-gates-merge.js:184`（另有 `:225`、`:386`、`:744`） |
| `ISSUE_ABANDONED` | `lib/studio-gates-merge.js:197` |
| `NO_WORKSPACE` | `lib/studio-gates-merge.js:214`、`:217` |
| `REVIEW_REQUIRED` | `lib/studio-gates-merge.js:431` |
| `REVIEW_STALE` | `lib/studio-gates-merge.js:466`、`:515` |
| `REVIEW_UNVERIFIED` | `lib/studio-gates-merge.js:489` |
| `AUDIT_FAILED` | `lib/studio-gates-merge.js:537` |
| `CONSTRAINT_UNVERIFIED` / `CONSTRAINT_FAILED` | `lib/studio-gate-policy.js:105` / `:116`（判据在子进程里跑，判不了是 UNKNOWN，不是通过） |
| `APPROVAL_REQUIRED` | `lib/studio-gates-merge.js:639`（放行判定） |

后段（现场：提交 → 祖先 → 测试计划 → 覆盖率 → 漂移 → 冲突）：`MERGE_IN_PROGRESS`（`:669`）、`COMMIT_FAILED`（`:685`、`:1166`）、`DIRTY_COPY`（`:690`）、`MERGE_BASE_UNKNOWN`（`:762`）、`TEST_UNVERIFIED`（`:817`、`:831`、`:1042`）、`REVIEW_PARTIAL`（`:891`、`:904`、`:1112`）、`REVIEW_NO_COVERAGE`（`:931`）、`USER_DRIFT`（`:951`）、`STASH_FAILED`（`:962`）、`MERGE_CONFLICT`（`:983`）、`TEST_FAILED`（`:1075`）、`MERGE_TREE_NOT_STAGED`（`:1150`）。

闸内顺序以 `lib/studio-gates-merge.js:713-714` 的注释为准，行表按同一顺序排。

写入侧两个码：`ISSUE_ALREADY_CLOSED`（`lib/studio-store.js:584`）、`ISSUE_STATUS_REGRESSION`（`:594`）。

其余零散码（不进状态表，属各自模块的失败）：`REVIEW_WRITE_FAILED`（`lib/index-child-end.js:224`）、`REPORT_SHA_UNVERIFIED`（`lib/studio-dispatch-land.js:271`、`:276`）、`LETTER_WRITE_FAILED`（`lib/studio-letters.js:130`、`:193`）、`PR_LOOKUP_FAILED`/`PR_IDENTITY_FAILED`/`CHECKOUT_FAILED`/`PUSH_FAILED`/`HEAD_SHA_FAILED`/`PR_FAILED`（`lib/studio-pr-create.js`）、`WORKTREE_FAILED`（`lib/studio-worktree.js:306`）、`ADOPT_FAILED`（`lib/studio-child-adopt.js:34`、`:65`）、`WORKTREE_COMMIT_FAILED`/`START_FAILED`（`lib/studio-dispatch-send.js:176`、`:336`）、`FS_WRITE_FAILED`（`lib/fs-lock.js:318`）、`LEDGER_WRITE_FAILED`（`lib/index.js:95`）、`RECONCILE_FAILED`（`lib/remote-outbox.js:219`）。

## 3. 事实行表（`STATE_ROWS`）

行序 = 真实判定顺序，第一条命中即返回。`when` 只写肯定式，数组 = 枚举；`state:null` = 保留台账原值（「要拒但不改状态」也是合法结论）。

入场：

| when | → | code/blocker |
| --- | --- | --- |
| 无 `id` | 保留 | `NO_ISSUE_ID` |
| `mergeCommit` 在册 / `DONE` 且非 `abandoned` | `DONE` | `ALREADY_MERGED` |
| `closedReason=abandoned` | `DONE` | `ISSUE_ABANDONED` |
| `status=FAILED` | 保留 | —（终态，等 reopen） |

判活（只对 `status=RUNNING` 问，`REVIEW`/`APPROVING` 的权威是合并闸不是会话死活）：
墓碑优先于登记 → `CHILD_TOMBSTONED`；`LIVE` → 复用；`RESUMABLE` → **能续跑**（`decideReuse` 返回 `action:'reuse'`，`lib/studio-dispatch-decide.js:201`），行表里记 `CHILD_RESUMABLE` 只是为了让 `set`/换绑那条路能拒（`lib/studio-writer.js:130`），`blocker` 留空；`UNKNOWN` 且无登记无墓碑 → 孤儿换绑（无码）；`UNKNOWN` 有登记 → `CHILD_LIVENESS_UNKNOWN`；`DEAD` → 换绑；没给事实 → 不猜。

`READY` → 保留，无码。

合并闸前段（`status ∈ {REVIEW, APPROVING}`）：`worktree missing` → `NO_WORKSPACE`；`review ∉ PASS` → `REVIEW_REQUIRED`；`reviewDirty` → `REVIEW_STALE`；`headUnreadable` → `REVIEW_UNVERIFIED`；`reviewShaStale` → `REVIEW_STALE`；`audit=FAIL` → `AUDIT_FAILED`；`constraints ∈ {'',UNKNOWN}` → `CONSTRAINT_UNVERIFIED`；`constraints=FAIL` → `CONSTRAINT_FAILED`；`high`/`sensitive` → **`APPROVING`** + `APPROVAL_REQUIRED`；`approve` → `DONE`。

后段：`MERGE_IN_PROGRESS` → `COMMIT_FAILED`（副本不可读）→ `DIRTY_COPY` → `MERGE_BASE_UNKNOWN` → `TEST_UNVERIFIED` → `REVIEW_PARTIAL` → `REVIEW_NO_COVERAGE` → `USER_DRIFT` → `STASH_FAILED` → `MERGE_CONFLICT` → `TEST_FAILED` → `MERGE_TREE_NOT_STAGED` → `COMMIT_FAILED`；全落空 → `DONE`。

兜底：`{}` → 保留台账值，不猜。

`factsOf`（`lib/studio-state.js` 内的归一化函数）是唯一入口：字符串一律 `trim().toUpperCase()`（`' done '` 曾被旧代码判成非终态，`lib/studio-store.js` 已加 `trim()`），布尔只认 `=== true`。`landed` 的判定：`status=DONE` 且非 `abandoned`，**或** 有 `mergeCommit`。

## 4. 迁移表（`TRANSITIONS`）

```
READY     → dispatch:RUNNING  cancel:DONE
RUNNING   → settleReview:REVIEW  settleMerged:DONE  settleFail:FAILED  cancel:DONE  reopen:READY
REVIEW    → merge:DONE  approve:DONE  reassign:RUNNING  cancel:DONE  reopen:READY
APPROVING → approve:DONE  merge:DONE  cancel:DONE  reopen:REVIEW
DONE      → reopen:READY
FAILED    → reopen:READY
```

`reopen` 是特权事件：`transitionTo(record, next, {reopen})` 只有显式 `{reopen:true}` 才许走它，否则 `RUNNING→READY`、`DONE→REVIEW` 一律算回退（`ISSUE_STATUS_REGRESSION` / `ISSUE_ALREADY_CLOSED`，与 `lib/studio-store.js:584`/`:594` 的实际守卫一致；`DONE`/`FAILED` 只能被 `reopen` 重开，见 `lib/studio-store.js:437-439` `isRedoable`）。

## 5. 一致性统计（一次性 sweep，2026-12-12）

拿 `main` 台账 254 条记录（`_meta.json` 是台账元数据不是单，已排除）逐条跑 `deriveState(record, facts)`，`facts` 只取本地能证明的事实（`markOf()` / `readTombstones()`，即 `.coordinate/marks.json` 与 `.coordinate/runtime/settled-*.jsonl`；`child` 留空，不探活）：

```
台账单数: 254
一致: 251 / 254 = 98.82%
状态不在六值内: 0
台账状态分布: DONE 248 / FAILED 5 / RUNNING 1
deriveState: ALREADY_MERGED 251 / (无) 3
```

不一致的三条，都是同一形态：

| 单 | 台账 | 推导 | code | 台账里的 `mergeCommit` |
| --- | --- | --- | --- | --- |
| #50 | FAILED | DONE | `ALREADY_MERGED` | `c5f0761` “merge issue-50” |
| #52 | FAILED | DONE | `ALREADY_MERGED` | `5df34f0` “merge issue-52” |
| #53 | FAILED | DONE | `ALREADY_MERGED` | `e48dcb0` “merge issue-53” |

三个提交都真实存在于库里（`git cat-file -t` = commit），但都不在**任何分支**上（`git branch -a --contains` 为空），也不是 `main` 的祖先（`git merge-base --is-ancestor <sha> main` 退出 1）。即：台账字段、提交、状态三方互相矛盾——「曾经合进某个分支，分支后来没了」。

结论：**这 3 条不是表错了，是台账脏了**。`deriveState` 只读台账字段，不跑 git，所以它只能答「按台账登记的落地证据，这单该是 DONE」；要不要把这三单的状态真改成 DONE 是另一单的事（改台账不是本单写域）。反过来说，别把 `mergeCommit` 当强证据——它可以是悬挂的。

复跑：脚本未入库（写域只有 `lib/docs/test`）。做法是把 `deriveState` 与 `markOf`/`readTombstones` 动态 import 进来，遍历 `.coordinate/issues/*.json`，忽略 `_` 开头文件，`process.env.DSH_COORDINATE_DIR` 指到目标台账根后再 import。本单的 sweep 在副本内跑、跑完即删。

## 6. 已知上限

- `landed` 只认台账 `mergeCommit` 字段，**不校验 git 侧真实性**（第 5 节那三单就是反例）。要做强判据得加一步 `merge-base --is-ancestor`，那是接线阶段的事。
- 判活结论来自调用方查好的事实；`deriveState` 自己不探活、不读 marks。判不出死活一律 `CHILD_LIVENESS_UNKNOWN`，宁可拒也不猜。
- `PLANNING`/`AUDITING` 不在 `STATES` 里：写点为零。真有人用 `code_op set status=PLANNING` 写进去，`deriveState` 会走兜底行保留它，不报错——这是有意的（未知状态不改写台账）。
