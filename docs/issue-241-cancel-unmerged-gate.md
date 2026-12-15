# #241 cancel removeCopy=true 的删除点必须自证：分支上还有未合并提交就拒拆

> 行号按本单提交 `0c2a81423119ff4a6d662caa11402365cdb12a73` 取（base 是 main `f20ec7e`）；一份文档只按这一棵树取，跨 commit 后会漂，重取范围是整篇。

## 问题

`#238`（合并 `1d8468c9`）把 `WORKTREE_BRANCH_GONE` 的证据换成盘上现场（reflog 文件 + 副本目录残留），台账字段不再算证据。这方向是对的，但它**同单丢掉了 #88 的拦截**：

`git worktree remove --force` + `git branch -D` 这一形态盘上不留任何痕迹 —— `branch -D` 连 reflog 文件一起删、目录已拆 → 下一次 `ensureWorktree` 的 `branchTraceOf` 得到 `null` → 静默按新单建空副本 → 审校审空 diff 还能给 PASS。旧代码正是靠「台账 progress 里有痕迹」拦下这一步。

真正该补的位置不是派单入口（悬空对象不带分支名，按 dangling commit 拒会让任何有悬空对象的仓库都拦死 —— `#238` 已实测），而是**真正的删除点**：`cancel removeCopy=true`。

## 根源 vs 表面

- 根源：`cleanupWorkspace({ force: true })` 这个开关**同时**豁免了两件性质不同的事 ——
  1. 「副本里还有**未提交**改动」（丢掉 = 丢一个还没成型的中间态）；
  2. 「**`issue-<id>` 分支上还有已提交、未合进主干的成果」（丢掉 = 把成果变成没有引用指向的孤儿提交，且盘上不留痕）。

  第 2 件被第 1 件的 `force` 顺带豁免，才有 `cancel removeCopy=true` 静默强删这条路。
- 表面做法是「派单入口发现分支没了就拒」——那正是 `#238` 刚拆掉的错证据模型（台账字段），换成「按 dangling commit 猜」也一样错：悬空提交不带分支名，证明不了属于哪根分支。
- 本单做法：把两件事拆开。`force` 只保留第 1 件的豁免；第 2 件在删除点（`cleanupWorkspace`）**自证**：数 `git rev-list main..issue-<id>`，`>0` → 拒并点名提交；判不出 → 也拒（判不了不等于没成果）。

## 做法

| 点 | 位置 |
| --- | --- |
| 主干/分支比较范围抽成内部 `unmergedRange`（分支不存在 = `gone`/0 个，不是判不了；`main` 没有试 `master`） | `lib/concerto-worktree.js:119` |
| `unmergedCount` 改为复用 `unmergedRange`（行为不变：判不了仍是 `null`） | `lib/concerto-worktree.js:140` |
| 新增 `unmergedCommits(dir, id, runCommand, limit=10)` → `{count, base, commits}`，回执要能点名「即将丢掉哪几笔」 | `lib/concerto-worktree.js:156` |
| 删除点闸：`WORKTREE_UNMERGED` 不再被 `force` 豁免（回执列 sha + 条数 + `code_op merge` / 人工 `git branch -D` 两条出路） | `lib/concerto-worktree.js:565`–`586`（`code: 'WORKTREE_UNMERGED'` 在 `:577`） |
| 判不出 + `force` → `WORKTREE_UNMERGED_UNKNOWN` 拒拆；非删除路径保持旧行为 | `lib/concerto-worktree.js:588`–`595`（码在 `:592`） |
| `removeWorktree` 去掉 `force` 开关：未合并分支一律只拆目录、保留分支并回报 `branchKept` | `lib/concerto-worktree.js:627`、`:634` |
| `cancel` 的 `removeCopy=true`：拒拆时回执写「副本没拆 + 原因（含 sha）」，机器码经 `data.code` 一路带回调用方 | `lib/runtime.js:118`、`:131` |
| 缺省 cancel 的提示改成真实出路（`code_op merge` / 先人工 `git branch -D`），不再教人跑「removeCopy=true 一定会拒」的命令 | `lib/runtime.js:143`–`150` |
| 备单回执补 `branchCreated/branchBase`：与派单共用 `branchNewText`（`prepareIssue` 早就返回了这三个字段，备单这条腿全丢） | `lib/tools-concerto-dispatch.js:16`、`:107`、`:220` |
| 架构文档同步新口径（`force` 只丢未提交改动；判不出也拒） | `docs/scheduling-architecture.md:128`–`131` |
| op 描述 / 失败结案提示同步（不再宣传「先记摘要再 force remove」） | `lib/ops.js:74`、`lib/ops.js:157`、`lib/tools-concerto.js:30`、`lib/index-child-end.js:472` |

### 为什么选「拒」而不是 `cancel.removedSummary`

施工单给了两条路：拒删，或保留 `--force` 语义但把「即将被丢弃的提交」摘要写进台账（`cancel.removedSummary`）。选前者，理由：

1. 摘要只能**事后**证明「丢过什么」，丢掉的提交仍然成了孤儿（只有 reflog 还能捞几十天）；而删除点此刻恰好**掌握着**判断依据，拒的成本只是一条回执。
2. 台账字段是 `#238` 刚判定为「不算证据」的那类东西：再引入一个「靠台账字段复原被删成果」的机制，等于把刚拆掉的错证据模型从侧门放回来。
3. 真要丢，人工两步就够：`git branch -D issue-<id>`（人已经明确看过 sha）+ `code_op cancel removeCopy=true`（此时分支上的提交本来就没了，闸判 0）。

### `WORKTREE_BRANCH_ABSENT` 核对结果

施工单要求「码名要么落地要么删」。全仓 `grep -rn "WORKTREE_BRANCH_ABSENT"`（`lib/ test/ docs/ changelog.d/`）**零命中**，`git show main:lib/concerto-worktree.js` 里也没有 —— 这个码名从未落地，没有半截可删。备单回执缺的只是 `branchCreated/branchBase` 的拼串，已补。

## 丢掉的是哪条保护

`#238` 之后丢掉的是「分支被删 + 副本被拆 = 成果成了孤儿提交，下一次派单静默建空副本」这条拦截。本单把它接在 `cancel removeCopy=true`（真正的删除点）上，而不是派单入口：

- 派单入口能看到的只有「分支不在」这一个事实，"不在" 与 "从没建过" 在盘上不可区分（这正是 `#238` 的结论），按它拒会让 `#188/#192` 那种新单永久卡死。
- 删除点则同时握着**分支、主干、提交数**三样证据，判据是确定的：`rev-list main..issue-<id>` 为 0 才允许删。

## 验证

```
node --import ./test/helpers/coordinate-home.mjs --test test/worktree-preserve.test.mjs test/cancel-cleanup.test.mjs
→ tests 16 / pass 16 / fail 0
```

用例（真 git，副本在 `tmpdir` 里真建 `git worktree`）：

| 用例 | 断言要点 | 位置 |
| --- | --- | --- |
| ② force 遇到未合并提交 | `code=WORKTREE_UNMERGED`、`unmerged=1`、`commits=[分支 tip sha]`、回执含该 sha 与「1 个提交」、副本与分支都在 | `test/worktree-preserve.test.mjs:67` |
| ②b 分支已全部并入 `main` | `ok=true`，目录与分支都删掉（成功路径不回归） | `test/worktree-preserve.test.mjs:87` |
| ②c git 跑不动 | `code=WORKTREE_UNMERGED_UNKNOWN`、目录不动（不是静默强删） | `test/worktree-preserve.test.mjs:101` |
| cancel 级（`code_op cancel removeCopy=true`） | 回执「副本没拆」+ 分支 tip sha + `data.code=WORKTREE_UNMERGED`；副本、分支、台账 `worktree` 指针三者都在 | `test/cancel-cleanup.test.mjs:174` |

反证：把删除点的闸去掉（或把 `force` 重新接回豁免），②与 cancel 级那条立刻红（`ok:true` + 目录消失）。

全量回归：`npm test` 见收尾报告。

## 遗留

- 「判不出」的口径比原来严：仓库默认分支既不叫 `main` 也不叫 `master` 时，`cancel removeCopy=true` 一律拒（先人工确认再删）。这是有意的取舍（`lib/concerto-worktree.js:134` 的 `ponytail:` 注释写明了升级路径：把 `git symbolic-ref --short HEAD` 当第三个候选），没在本单做，因为「HEAD 在 develop、成果其实已合进 main」的老单会被新候选误判成未合并，反而卡住清理。
- 派单入口**没有**按 dangling commit 猜：`#238` 已实测这条路会把任何有悬空对象的仓库拦死，施工单也明确不做。
- `#238` 的现场证据模型（reflog 文件 / 副本目录残留）一字未改；`assertLedgerAtRoot` 未放宽。
