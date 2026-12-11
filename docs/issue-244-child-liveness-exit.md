# #244 CHILD_LIVENESS_UNKNOWN 的出口：写者定义收敛到一处，回执只写真能照做的路

> 取值基准：本单落地后的树（base `812260a` + 本单改动）。本文只写文件与函数名，不写 `path:line`——行号随别的单落地会漂，函数名不会。现场行号已用 `grep -n` 逐条核过，记在 issue 报告里。

## 根源 vs 表面

表面：派 `#179` 撞 `CHILD_LIVENESS_UNKNOWN`，回执让人「先 `code_op unmark`」，可 `unmark` 回「登记表里没这个键」；今天唯一走通的是 `code_op set id=179 childId=''` 再 dispatch。把回执里的 `unmark` 换成 `cancel` 还是不通：`cancel` 只打断会话/落 FAILED（`lib/tools-op.js` `cancelOp`），不动写者位。看起来是文案写错出口，实际上是**写权状态被拆成两半，各有各的权威，谁都不收敛另一半**。

### 两半状态与两条半残

- 台账 `childId` 是**历史指针**：`lib/studio-store.js` 的 `upsertIssue` 写、`lib/studio-writer.js` 的 `claimWriter` 读、`lib/studio-tool-gate.js` 的 `writerSlot` 认它。
- `~/.dsh/coordinate/marks.json` 的登记是**身份/证据**：`lib/session-roles.js` 的 `markChild`/`identityOf`/`unmarkForIssue` 写读，`lib/session-classify.js` 的 `classify` 从登记的 `parentId` 取 E2，`lib/studio-tool-gate.js` 的 `markOf`/墓碑判断认它。

`classify` 的判序（`lib/session-classify.js`）：`exec === 'alive' || inLive` → alive；`execVerdict === 'resumable'` → resumable；`dead || inGone` → dead；否则 unknown；`typed` 登记一律 unknown（#191）。E2（`parentId`）**只从登记表里取**，登记表没有那个键 → 永久缺 E2；`decideReuse`（`lib/studio-dispatch-decide.js`）对 unknown 给 `CHILD_LIVENESS_UNKNOWN`，且墓碑非 DEAD 一律 `CHILD_TOMBSTONED`。所以「会话已死但没有结束记录」不是「等证据会来」，是**判据的输入永远不在**。

两种半残，正好互为镜像：

| | 台账 `childId` | marks 登记 | 原来的后果 |
|---|---|---|---|
| 半残 A（#179 那次） | 还指着老键 | 键没了（登记被抹/宿主重启丢档） | UNKNOWN 永久判不出，`set childId` 被 `CHILD_LIVENESS_UNKNOWN` 拒；回执指向的 `unmark` 找不到键；`set childId=''` 才绕通 |
| 半残 B（`set childId=''` 之后） | 空 | 键还在 | `unmarkForIssue` 只认台账字段 + 显式 `sessionId/name`（`#150` 的 `assertMarkOwnership`），「没有可抹的会话登记」；键成了谁也点不到名的孤儿，`markNameTaken`/墓碑仍会挡新会话 |

启动收敛（`reconcile` 一类）只处理「登记→台账」方向的存活扫描，不处理这两半；`settleIssue`（`lib/studio-dispatch-land.js`）结算也不清 `childId`。**没有人负责让两半一致**，所以每次撞上都只能手改字段。

## 真相源

**写权真相 = 台账 `childId` 指向的键 且 该键有 marks 登记；两个条件同时成立才算「有写者」。** 台账是指针，marks 是身份权威；指针必须跟随登记，登记必须能被单号点名。

按这条定义改一处机制（`lib/studio-writer.js` 的 `claimWriter`，所有 `set childId` / `dispatch` 起会话前都过它）：孤儿指针（台账有键、登记不在）不再给 UNKNOWN，直接按「无写者」走 `claimWriter` 的领取路径——旧键照常走 `finalizeChildSession` 落墓碑，新键 `markChild`，台账 `childId` 与 `rebind` 一次写齐（`rebind.orphan: true`、`operator: 'auto:orphan'`、reason 记 `#244`）。旧键复活仍被 `R0 MARK_SETTLED` 与 `markNameTaken` 挡住（`lib/studio-tool-gate.js` 的 `if (settled)`、墓碑使 `markOf` 返回 undefined），E1 存活与 `typed` 不算证据两条红线原样不动，#224 的结算式/中断式区分不动。

另一半由 `lib/session-roles.js` 的 `unmarkForIssue` 收敛：把登记表自身能判出归属的键（`#150` 的 `identityOf`：`issue === issueId` 且 repo 一致）并入待抹集合，与台账字段、调用方显式点名并集去重，再统一走 `assertMarkOwnership` + `removeMark`。台账 childId 空了也能按单号清掉残留键。`adopt=true` 仍是**人工**接管判不出归属的键（`onAdopted` 留痕、`unmarkAdopted` 记账），扫表不会自动 adopt；归属判不出的键照旧拒，不猜不销户。

回执同步收口（`lib/tools-studio-set.js`）：`CHILD_LIVENESS_UNKNOWN` 与 `CHILD_CONFLICT` 的 hint 不再写「先 cancel」，只列两条真出口——① `rebind=true` + `operator`（人工强换）；② `code_op unmark id=<N> sessionId=<老键>` 抹掉那条登记再重试。两条都在 `lib/tools-op.js` 的 `unmarkOp` 里跑得通；半残 A 现在连这两条都不用，`dispatch` 自己就领位了。

## 今天这次该怎么走通（可执行命令序列）

以 `#179` 那次（半残 A：台账指着老键、marks 无键）为例，`<主仓根>` = 派单时 `work=` 的那个仓库根：

```
code_op op=dispatch id=179 work=<主仓根>
```

`claimWriter` 认出孤儿指针 → 旧键落墓碑、新会话领位；不需要 `set childId=''`，不需要 `unmark`，不需要 `cancel`。

若现场是半残 B（台账已空、marks 残留键，或只想先清场）：

```
code_op op=unmark id=179 work=<主仓根>
code_op op=dispatch id=179 work=<主仓根>
```

第一条按登记表归属抹掉残留键（回执给被抹的键名），第二条派单。判不出归属的键才需要人工 `adopt=true`；确实要跳过判活还有 `code_op op=set id=179 childId=<新会话> rebind=true operator=<你>`。

`cancel` 不在恢复路径里：它落 FAILED、打断会话，但不清写者位；照它做一轮回来还是 UNKNOWN。

## 偏离施工单

**偏离「要做的（只挑一条主路）」**：两条半残态各需一个收敛口，只做一条另一半仍死锁——用例要求「两种半残状态各跑一遍恢复路径 → 能收敛到可派单状态」，只挑一条无法满足。两条不是两套方案，都是同一条判据（写者 = 台账指针 ∧ 该键有登记）的两半落点：一半落在 `claimWriter`，一半落在 `unmarkForIssue`；`adopt` 仍须人工、#224 区分不动。其余「怎么做」四步按序执行，未偏离。

## 验收

- `test/child-liveness-exit.test.mjs` 4 例：#244-1 半残 A 自动换绑并留 `rebind.orphan`/墓碑；#244-2 半残 B `unmark id=N` 抹掉残留键且不需手改文件；#244-3 回执两条出口照做都收敛到可派单（含原回执指向 `cancel` 走不通）；#244-4 红线：E1 存活仍 `CHILD_CONFLICT`、墓碑仍 `CHILD_TOMBSTONED`、`typed` 不算证据。
- 反证：去掉 `claimWriter` 的孤儿分支、把 `unmarkForIssue` 的扫表换成空表 → 3 红 1 绿（#244-1/2/3 红，红线 #244-4 仍绿），随后还原。
- `npm test` 827/827 全绿；`node scripts/self-check-constraints.mjs` PASS。跑前记生产 `~/.dsh/coordinate/marks.json` 的 sha256、跑后比对不变（`E9FB029E…6ED0`），测试用 `DSH_COORDINATE_DIR` 隔离。
