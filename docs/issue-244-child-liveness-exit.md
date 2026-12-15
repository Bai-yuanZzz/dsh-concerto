# #244 CHILD_LIVENESS_UNKNOWN 的出口：写者定义收敛到一处，回执只写真能照做的路

> 取值基准：本单落地后的树（base `812260a` + 本单改动）。本文只写文件与函数名，不写 `path:line`——行号随别的单落地会漂，函数名不会。现场行号已用 `grep -n` 逐条核过，记在 issue 报告里。

## 根源 vs 表面

表面：派 `#179` 撞 `CHILD_LIVENESS_UNKNOWN`，回执让人「先 `code_op unmark`」，可 `unmark` 回「登记表里没这个键」；今天唯一走通的是 `code_op set id=179 childId=''` 再 dispatch。把回执里的 `unmark` 换成 `cancel` 还是不通：`cancel` 只打断会话/落 FAILED（`lib/tools-op.js` `cancelOp`），不动写者位。看起来是文案写错出口，实际上是**写权状态被拆成两半，各有各的权威，谁都不收敛另一半**。

### 两半状态与两条半残

- 台账 `childId` 是**历史指针**：`lib/concerto-store.js` 的 `upsertIssue` 写、`lib/concerto-writer.js` 的 `claimWriter` 读、`lib/concerto-tool-gate.js` 的 `writerSlot` 认它。
- `~/.dsh/coordinate/marks.json` 的登记是**身份/证据**：`lib/session-roles.js` 的 `markChild`/`identityOf`/`unmarkForIssue` 写读，`lib/session-classify.js` 的 `classify` 从登记的 `parentId` 取 E2，`lib/concerto-tool-gate.js` 的 `markOf`/墓碑判断认它。

`classify` 的判序（`lib/session-classify.js`）：`exec === 'alive' || inLive` → alive；`execVerdict === 'resumable'` → resumable；`dead || inGone` → dead；否则 unknown；`typed` 登记一律 unknown（#191）。E2（`parentId`）**只从登记表里取**，登记表没有那个键 → 永久缺 E2；`decideReuse`（`lib/concerto-dispatch-decide.js`）对 unknown 给 `CHILD_LIVENESS_UNKNOWN`，且墓碑非 DEAD 一律 `CHILD_TOMBSTONED`。所以「会话已死但没有结束记录」不是「等证据会来」，是**判据的输入永远不在**。

两种半残，正好互为镜像：

| | 台账 `childId` | marks 登记 | 原来的后果 |
|---|---|---|---|
| 半残 A（#179 那次） | 还指着老键 | 键没了（登记被抹/宿主重启丢档） | UNKNOWN 永久判不出，`set childId` 被 `CHILD_LIVENESS_UNKNOWN` 拒；回执指向的 `unmark` 找不到键；`set childId=''` 才绕通 |
| 半残 B（`set childId=''` 之后） | 空 | 键还在 | `unmarkForIssue` 只认台账字段 + 显式 `sessionId/name`（`#150` 的 `assertMarkOwnership`），「没有可抹的会话登记」；键成了谁也点不到名的孤儿，`markNameTaken`/墓碑仍会挡新会话 |

启动收敛（`reconcile` 一类）只处理「登记→台账」方向的存活扫描，不处理这两半；`settleIssue`（`lib/concerto-dispatch-land.js`）结算也不清 `childId`。**没有人负责让两半一致**，所以每次撞上都只能手改字段。

## 真相源

**写权真相 = 台账 `childId` 指向的键 且 该键有 marks 登记；两个条件同时成立才算「有写者」。** 台账是指针，marks 是身份权威；指针必须跟随登记，登记必须能被单号点名。

按这条定义改一处**判据**（`lib/concerto-dispatch-decide.js` 的 `decideReuse`）：新增 `hasMark` 入参，UNKNOWN 且该键没有登记、也没有墓碑时判 `rebind` + `orphan:true`，理由写明「E2 只从登记取，这条证据不会再有；台账指针不指向任何写者」。这是唯一判词来源，两条主路都消费它：

- 派单主路 `lib/concerto-dispatch-run.js` 的 `decidePlan` 传 `hasMark: Boolean(markOf(own))`，orphan 时把 `plan` 改成 `mode:'create'` 并留 `rebind`（`operator:'auto:orphan'`、`orphan:true`），`recordLedger` 原样落台账。**修在这里才有用**：原先 `decidePlan` 对 UNKNOWN 在 `reuse.action === 'refuse'` 处直接返回，`dispatchIssue` 跟着返回，压根走不到 `startNew` 里的 `claimWriter`。
- 领取主路 `lib/concerto-writer.js` 的 `claimWriter` 传 `hasMark: Boolean(previousMark)`，不再就地改写 `reuse`；换绑时 `finalize` 撤旧登记 + `appendSettledTombstone` 落墓碑，新键 `markChild`，台账 `childId` 与 `rebind` 一次写齐。

旧键复活仍被 `lib/concerto-tool-gate.js` 的 `if (settled)` 与 `markNameTaken` 挡住；E1 存活（不需要登记）、`typed` 登记不算 E2（#191）、墓碑非 DEAD 一律 `CHILD_TOMBSTONED`、#224 结算式/中断式区分全部不动。真判不出的 UNKNOWN（登记在、缺 E1/E2）照旧三拒。

另一半由 `lib/session-roles.js` 的 `unmarkForIssue` 收敛：把登记表自身能判出归属的键（`identityOf`：`issue === issueId` 且 repo 一致）补进待抹集合。**读、锁、删三者同源**：`unmarkChildren` 新增 `expand(all)`，`all` 就是 `updateMarksFile` 在 `withFileLock` 里用 `readMarksFileStrict` 读出的那一份基准表；扫表不再放到锁外用宽松的 `readMarksFile()`。

- 判不了 ≠ 空表：`expand` 路径给严格读带 `failOnArchive`，半截 JSON 在留档前抛 `MARKS_READ_FAILED`（message 点名 `marks.json` 路径），`lib/tools-op.js` 的 `unmarkOp` 把它变成 `ok:false` + 错误码，不报「已抹除」、也不留档覆盖坏文件，人修好文件再重试。宽松读仍只服务只读查询；写路径的留档行为已由 #171 改准——复制 `marks.json.bad-<ts>`、原文件留原位、随后整笔中止（`test/marks-read-failure.test.mjs` 钉住「抛错 + 活表字节不变」），不再有「留档后按空表继续写」。
- 爆炸半径：`expand` 只收登记自身归到本单的**实现者**键，`role` 为 `reviewer`/`auditor` 的键不进扫描（`docs/status-letter-2026-12-08.md` 记过同类事故）；台账 `reviewerChildId`/`auditorChildId` 是显式点名，照旧按原合同一起抹。`adopt=true` 仍是**人工**接管判不出归属的键（`onAdopted` 留痕、`unmarkAdopted` 记账），扫表不会自动 adopt。
- 跨仓同号、登记自身没有 repo 的老登记按 `sameIssue` 既有口径「判不出就不拦」纳入扫描，仓库一致时要求相等。

回执同步收口：`lib/tools-concerto-set.js` 的 `setAction` hint 不再写「先 cancel」，只列真出口；`lib/tools-concerto-dispatch.js` 的失败回执补上 **dispatch 侧能照做的两条命令**（`code_op op=unmark id=<N>` → `code_op op=dispatch id=<N>`），并把 `decideReuse` 的 UNKNOWN 理由里那句 `rebind=true` 明说是 `code_op op=set` 的参数（dispatch 收不到这个入参）。原先只重复判词、把人指到不存在的出口，等于没给出口。

`#251` 补同族码：`CHILD_TOMBSTONED` 过去只在 `lib/concerto-dispatch-decide.js` 的 `decideReuse` 里拒，派单回执与 `set` 的 hint 都没有这个码的出口。现在两处各补一句，给的都是**清掉台账指针**（`code_op op=set id=<N> childId=''` → 再 `dispatch`）或**强制换新写者**（`rebind=true + operator`）—— 墓碑只禁「复用那个已结算的会话」，不封锁这张单（`docs/collaboration.md` 的墓碑段）；`unmark` 不是出口，它不动台账指针，重试会撞同一个墓碑。`lib/concerto-dispatch-send.js` 里那句「等它结算，或先 `code_op cancel` 再派」一并换成上面的真出口，免得同一份回执一边写 `cancel`、一边写真命令。

## 今天这次该怎么走通（可执行命令序列）

以 `#179` 那次（半残 A：台账指着老键、marks 无键）为例，`<主仓根>` = 派单时 `work=` 的那个仓库根：

```
code_op op=dispatch id=179 work=<主仓根>
```

`decidePlan` 从 `markOf(own)` 拿到 `hasMark: false` → `decideReuse` 判 `rebind/orphan` → `plan.mode='create'` → `startNew` → `claimWriter` 正常领位（旧键落墓碑、新键登记、`rebind.orphan` 入台账）；不需要 `set childId=''`，不需要 `unmark`，不需要 `cancel`。

若现场是半残 B（台账已空、marks 残留键，或仍撞 UNKNOWN 要看回执出口）：

```
code_op op=unmark id=179 work=<主仓根>
code_op op=dispatch id=179 work=<主仓根>
```

第一条按登记表归属抹掉残留键（回执给被抹的键名；这两条命令就是 `dispatch` 被拒时回执里写出的出口），第二条派单。判不出归属的键才需要人工 `adopt=true`；确实要跳过判活还有 `code_op op=set id=179 childId=<新会话> rebind=true operator=<你>`。读不出登记表（`MARKS_READ_FAILED`）时 `unmark` 回 ok:false 并给出 `marks.json` 路径，修好文件再重试，不会留档覆盖坏文件。

`cancel` 不在恢复路径里：它落 FAILED、打断会话，但不清写者位；照它做一轮回来还是 UNKNOWN。

## 偏离施工单

**偏离「要做的（只挑一条主路）」**：两条半残态各需一个收敛口，只做一条另一半仍死锁——用例要求「两种半残状态各跑一遍恢复路径 → 能收敛到可派单状态」，只挑一条无法满足。返工后两条主路共用同一条判据（`lib/concerto-dispatch-decide.js` 的 `hasMark`），落点分别是 `decidePlan` 与 `claimWriter`，清理口是 `unmarkForIssue`；`adopt` 仍须人工、#224 区分不动。

**偏离「怎么做第 1 步（先读 `lib/concerto-dispatch-run.js` 的 `decidePlan`）」**：首轮只读到 `claimWriter` 就动手，把判据写在领取函数里，真实派单入口仍在 `reuse.action === 'refuse'` 处短路，端到端探针必红（审校 FAIL 指出）。返工按第 1 步补读 `decidePlan`/`recordLedger`/`decideReuse`，把唯一判词挪到 `decideReuse` 并由两路传参；这是修第一轮偏离，不是新增偏离。其余「怎么做」四步按序执行，未偏离。

## 验收

- `test/child-liveness-exit.test.mjs` 7 例：`#244-1` 半残 A 自动换绑并留 `rebind.orphan`/墓碑；`#244-2` 半残 B `unmark id=N` 抹掉残留键且不需手改文件；`#244-3` 两条出口（`unmark` 后重试 / `rebind=true`）照做都收敛到可派单 —— **「照 `cancel` 走不通」这一条没有专门用例**，只在 `lib/tools-concerto-set.js` 的 `setAction` hint 与 `lib/concerto-dispatch-send.js` 的拒绝话术里写明（`cancel` 只打断会话，不清写者位）；`#244-4` 红线：E1 存活仍 `CHILD_CONFLICT`、墓碑仍 `CHILD_TOMBSTONED` —— **`RESUMABLE` 不在本文件**：派单侧的续跑由 `test/concerto-dispatch-reuse.test.mjs` 的两条 #224 用例钉住，`claimWriter` 那条 `CHILD_RESUMABLE` 拒绝本身没有用例；`#244-5` 真入口 `dispatchIssue` 端到端探针；`#244-6` 真回执写出出口并照做成功；`#244-7` 坏表 `MARKS_READ_FAILED` fail-closed、修好后真抹掉残留键且元角色键不动。`test/concerto-dispatch-reuse.test.mjs` 旧「标记已抹 + 判不出」用例改为「有登记 + 判不出」，并断言拒绝不许顺手抹掉登记。
- `#251` 补的四条（同族码 `CHILD_TOMBSTONED` 的回执出口）：`test/child-liveness-exit.test.mjs` 的 `#251-1` 照回执做 `code_op set id=2510 childId=''` 后 `dispatch` 真起会话（`calls.start===1`），`#251-2` 照 `set` 的 hint 做 `rebind=true + operator` 真换绑，两条都断言回执里不再出现 `op=cancel` 这类照做不通的出口。审校返工又补两条：`#251-3` 走真入口 `startNew` 撞墓碑，断言回执里的 `set` 命令是**插值后的真单号**（全文不含 `id=N`，照抄它会落到「找不到 #N」）；`#251-4` 钉出口② 的真实前置 —— 新会话未登记先撞 `CHILD_ID_UNREGISTERED`，补 `adopt=true` 才换绑成，`#251-2` 用 `markChild` 预登记新键正好绕开了这一步。
- 反证：把 `decidePlan` 的 `hasMark` 临时钉成 `true` → #244-5/#244-6 两例真红（#244-5 报 `CHILD_LIVENESS_UNKNOWN`、理由点名 dispatch 侧没有 `rebind` 入参），随后还原；首轮改在 `claimWriter` 的写法就是被这条探针判死的。
- `npm test` 830/830 全绿；`node scripts/self-check-constraints.mjs` PASS；`code_constraints action=check scope=[备单 write_scope] work=<副本>` VERDICT: PASS（表源 `tree:0127d19f…`）。
- 跑前备份生产 `~/.dsh/coordinate/marks.json`，跑后按 JSON.parse 逐键比对：5 键键名与值全同，sha256 前后同为 `55E66839…F7C`；测试用 `DSH_COORDINATE_DIR` 隔离，未裸跑 `node --test`。
- 一处形状闸的坑：`updateMarksFile(mutator, opts)` 不能写成 `opts = {}`。`marks-ttl-in-write-path` 判据用「从 `function updateMarksFile(` 起找第一个 `{` 再括号配平」定位函数体，签名里的 `{}` 会让函数体只剩一行、判据静默失效（`test/marks-ttl-judge.test.mjs` 全量跑红过一次）。已改回带 `?.` 的无默认值形参。

## 遗留 / 需人工确认

- 跨仓同号、登记自身没有 `repo`/`worktree` 的老登记：按 `assertMarkOwnership` 既有「判不出就不拦」口径纳入扫描，可能被本单 `unmark id=N` 一并抹掉；生产登记都带 `worktree`/`repo`，列为已知风险。
- 测试夹具里同名辅助函数的活登记状态：`test/review-coverage.test.mjs` 的夹具不走占位事实写入，不能证明 `assertNotProductionWrite` 守卫接线；本次没有扩大到那一条路径。
- 台账显式点名的 `reviewerChildId`/`auditorChildId` 仍按原合同一起抹（扫描过滤只管 `expand` 找出的键），这是既有行为，未改。

