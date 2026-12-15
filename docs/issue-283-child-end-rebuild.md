# #283 结算入口丢 entry 时静默 return：审校 PASS 三连不落账

> 取值基准：本单落地后的树。本文只写文件与函数名，不写 `path:line` —— 行号随别的单落地会漂，函数名不会。
> 现场行号已用 `grep -n` / `Select-String` 逐条核过，记在 issue #283 的报告里（改前/改后分开写）。

## 根源 vs 表面

表面：`#280`、`#281`、`#282` 三轮审校都出了 `VERDICT: PASS`，结算后 `issue.review` 却只有派单时写的
`{startedAtSha, startedAt}`；合并闸如实挡 `REVIEW_REQUIRED`，每次都要人工让登记的 reviewer 补写
`review={verdict:"PASS"}`，而且台账里没有 `reviewWriteFailed` / `reviewNote` / `reviewGaps` 任何一条。

根源：结算入口 `lib/index-child-end.js` 的 `handleChildEnd` 先查**进程内**在飞表
（`lib/runtime.js` 的 `CONCERTO_CHILDREN`，一个 `Map`，唯一写点是
`lib/tools-concerto-dispatch.js` 的 `trackConcertoChild(result.childId, …)`），查不到就
`if (!entry) return;` —— 连 `recordReview` 都到不了，所以「写失败」那套留痕
（`reviewWriteFailed`）一条都不会出现。派单与 `subagent/end` 之间只要插件进程重载/重启，
或结束事件落到另一个插件实例，Map 里就没有这条 childId。这与「三个留痕字段全缺、无回执」
的现象完全吻合；**不是**身份判据、`REVIEW_STALE_SHA`、`REVIEW_DIRTY_COPY` 或绑定判据拒——
那些失败会在 `lib/concerto-review-record.js` 里明写 `reviewWriteFailed`。

## 两份状态的分工

| | 进程内 `CONCERTO_CHILDREN` | 持久登记 `marks.json` |
|---|---|---|
| 内容 | `{ dir, issueIds, sessionId }` | `{ role, label, parentId, worktree, repo, issue, scratch, … }` |
| 寿命 | 随插件进程（重载即丢） | 跨进程（`markChild` 落盘，`markOf` 冷恢复） |
| 用途 | 一个持久子会话串行服务多个 issue 的 FIFO 队列 | 身份、归属、写者位、副本 |
| 缺了会怎样 | 旧实现静默跳过结算 | 判不出归属 = 无人认领，需人工 |

结论：**队列可以丢，归属不能丢**。结算入口拿不到 entry 时，归属从登记重建，不依赖进程内表。

## 重建的形状

`lib/index-child-end.js` 新增 `entryFromMark(childId)`（私有），`handleChildEnd` 的
`!entry` 分支改用它：

- `issueIds: [issueId]` —— 单号取 `mark.issue`（显式字段），退 `mark.label` 的 `issue:<N>`；
- `dir` —— 台账目录/仓库根，从 `mark.worktree` 按
  `<repo>/.coordinate/(worktrees|tmp)/` 回推（口径同 `lib/session-roles.js` 的 `repoFromWorktree`），
  退 `mark.repo`；
- `sessionId` —— `mark.parentId`（派单时 `markChild` 与 `trackConcertoChild` 同源写 parent id）。

形状与 `lib/runtime.js` 的 `trackConcertoChild` 产出的单元素 entry 一致，下游
（reviewer/auditor/worker 三条结算分支）一行不用改。判不出 `(issueId, dir)` 才跳过，且必须
`ctx.logger.info` 留一行「无在飞 entry 且登记判不出归属」——静默正是本单要消灭的东西。

必须持久、不能只活在 Map 里的字段就是上面三个：单号、台账目录、父会话。它们恰好都在
`markChild` 的既有登记里，所以不需要扩台账、也不需要动 Map 语义。

## 不在别处加特判

- 不给合并闸开「review 缺 verdict 但报告里有 PASS」的口子；
- 不在 `recordReview` 放宽身份或绑定判据；
- 不改 `lib/runtime.js` 的 Map 语义，不改 reviewer 只读沙箱与合并四闸。
唯一修的机制：结算入口拿不到 entry 时按持久登记重建。

重建之后 `recordReview` 全路径照跑：身份（`markOf(childId).role === 'reviewer'` + `byRole:'reviewer'`）、
起点 sha、脏副本、`patchId`/`sandboxFact` 绑定都不变 —— 登记在，身份判据就有输入。
沙箱事实仍按本轮 `sessionId`（= childId）从台账 `sessionLog` 取；取不到只是 `sandboxFact=UNKNOWN`，
不影响 verdict 落账。

## 验证

`test/child-end-rebuild.test.mjs` 三条，全部走真入口 `createChildEnd` → `handleChildEnd` +
真 `recordReview` + 真台账（不是纯函数）：

1. **进程内表为空 + 登记完好** → `review.verdict === 'PASS'`，`sha`/`headSha`/`startedAtSha`/`dirty`
   绑定字段齐，`autoMergeAfterPass` 被调用一次，日志含「按持久登记重建」。
2. **登记判不出 (issue, dir)**（无 label、无 repo、无 worktree）→ 不写任何台账、不抛异常，
   日志含「判不出归属」。
3. **新进程冷恢复**（lead 追加验收）：父进程写持久 `marks.json`，`spawnSync` 起一个全新 Node
   进程，子进程不 import 测试 helper（只继承 `DSH_COORDINATE_DIR` / `DSH_TEST_GUARD`），
   在自己的空 Map 上走结算；断言 PASS 落进台账、`autoMergeAfterPass` 被调用、日志来自子进程。
   若沙箱禁管道 spawn（`EPERM`/`EACCES`），该条 `t.skip` 并如实报 `TEST-COVERAGE: executed=n/m`，
   不拿同进程用例冒充新进程验证。

反证：临时把 `entryFromMark(childId)` 换成 `null`（等价旧 `if (!entry) return`）→ 第 1、3 条红
（第 3 条子进程日志为「判不出归属」、`verdict` 为 `undefined`），还原后三条全绿。

## 遗留

- 重建只还原**一个** issue 的队列（单元素）。若一个持久子会话在丢 entry 前串行排了多个 issue，
  这一轮只能结算登记上的那一个；登记本身是「最后一次 markChild」的快照，多单排队本来就靠进程内表。
  真出现多单排队跨进程的场景，需要把队列也持久化（另单）。
- `sessionLog` 里没有该轮派单记录时 `sandboxFact=UNKNOWN`，结论照落；合并闸的沙箱口径不变。
