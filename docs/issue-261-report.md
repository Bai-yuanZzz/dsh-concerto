# #261 实现报告：`STATUSES` 恢复 8 值（撤回 #256 的删词）

> **行号口径**：本报告所有 `path:line` 按**副本 HEAD `99e38a6`** 取（即代码提交本身；`lib/concerto-store.js` 的总行数仍是 958，`STATUSES` 停在 `:58`，与合并后的主干同源 —— 本单没动 `lib/concerto-store.js` 的行数）。文档自身的行号按同一棵树取（改完文档后 `Select-String` 现场重取）。
> 工单：`code_op` #261 施工单（主管裁决：设计会话已定「先别删」，本单只还原词表与口径，不讨论要不要删）。

## 1. 改动清单

| 文件 | 行 | 改动 |
|---|---|---|
| `lib/concerto-store.js` | `:58` | `STATUSES` 恢复**原序 8 值**：`READY / RUNNING / PLANNING / AUDITING / APPROVING / REVIEW / DONE / FAILED` |
| `lib/concerto-store.js` | `:46-57` | 注释换成三点：① 现状插件自己只写 READY/RUNNING/REVIEW/DONE/FAILED；② **PLANNING/AUDITING 无人写入**（#256 核对时为零），**APPROVING 由合并闸在判人工级高危时写入**（`lib/concerto-gates-merge.js:635`；`:48` 与 `docs/scheduling-architecture.md:99` 同口径）；保留零写点的值是纯公告性的 —— `code_state` 只渲染**有单**的状态（`lib/tools-basic.js:133` 的 `if (!group?.length) continue;`），不影响视图；③「无人写」是事实不是禁令，要收敛就删写点、不要删词表 |
| `lib/concerto-store.js` | `:899-900` | demo 断言：删掉禁令 `assert(!['PLANNING','AUDITING'].some(...), 'PLANNING/AUDITING 已删，别再回来')`，换成保护式 `assert(['PLANNING','AUDITING','APPROVING'].every((s) => STATUSES.includes(s)), 'need-planning statuses listed')`；`:898` 的注释同步 |
| `docs/collaboration.md` | `:86-87` | 状态集合写回 8 值；「已删」→「保留但零写点（#261）」 |
| `docs/implementation-plan.md` | `:79` | 「#256 已把…删掉」→「#256 曾删；#261 已还原为 8 值：保留但零写点，终态原因仍由 `closedReason` 承载」 |
| `docs/scheduling-architecture.md` | `:99` | 白名单「六个」→「八个」，并补「保留但零写点（#261 还原）… 零写点 ≠ 该删词表」 |
| `docs/state-machine-redesign.md` | `:7`、`:19`、`:41`、`:98`、`:211`、`:226`、`:248` | 文件头行号口径补 #261 还原说明；落地情况表该行加「#261 已还原成 8 值」；§0 声明集合改「8 个（#256 曾删，#261 已还原；保留但零写点）」；§1.1「建议从 STATUSES 删掉」→「结论更正：保留（设计会话 2026-12-12 裁定）」；§6「反而建议删」→「词表保留」；§7 第 5 条加删除线并注明已还原；§8 裁定记录追加一行「`PLANNING`/`AUDITING` 的删留 → 保留」 |
| `docs/issue-256-report.md` | `:5`、`:22`、`:61`、`:95` | 保留历史事实（那确实是 #256 当时做的），每处加「#261 已还原」注；文件头加一行「后续变更」 |
| `changelog.d/256.md` | `:6` | 该条末尾标「**已被 #261 撤回**：`STATUSES` 恢复原序 8 值…」 |
| `changelog.d/261.md` | 新增 | 本单的发布碎片 |

## 2. 验收命令与输出（真跑）

```console
$ node lib/concerto-store.js
concerto-store: demo OK
$ echo $LASTEXITCODE
0
```

（这是模块底部自检 `demo()`，`npm test` 覆盖不到；`:899-900` 的断言就在这里跑。）

```console
$ npm test
# 尾部
ℹ tests 890
ℹ suites 0
ℹ pass 890
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 172918.5728
# exit 0
```

## 3. 自查（行为零变更的证据）

1. **词表只被读、不被写**：`STATUSES` 全仓只有 `lib/concerto-store.js:58` 定义、`:899`/`:900` 两条 demo 断言、`lib/tools-basic.js:7` import 后 `:130` 按全量拼显示顺序；`if (!group?.length) continue;`（`lib/tools-basic.js:133`）保证**没有单的状态不渲染**——恢复两个零写点值不改变任何视图。
2. **消费方本来就按含这两个值算**：`lib/concerto-live.js:77` 的 `pick('RUNNING', 'PLANNING', 'AUDITING')` 与 `lib/tools-concerto-messenger.js:86` 的 `['RUNNING','PLANNING','AUDITING'].includes(...)`，删词后反而与它们矛盾；恢复后同一口径。
3. **未知状态仍宽松写入**：demo 里 `status: 'NOT_A_STATUS'` 的用例（`:901-902` 区域）未动，`npm test` 全绿。
4. **没碰任何闸**：代码提交 `99e38a6` 的 `git diff --stat` 是 8 文件、+31/-24（本报告是第 9 个文件，单独一笔提交），无 `lib/concerto-gates-merge.js`、`lib/concerto-gate-policy.js`、`lib/concerto-dispatch-decide.js`。

## 4. 偏离声明

| # | 任务书要求 | 实际做法 | 理由 |
|---|---|---|---|
| 1 | 文档清单只列了 5 份正文 | 另改 `changelog.d/256.md:6` 并新增 `changelog.d/261.md` | 256 碎片会进 CHANGELOG，不改就留下「STATUSES 删了两个」的死话；按施工单「凡写已删的都改回」的口径处理，并明写「已被 #261 撤回」。261 碎片是收尾要求 |
| 2 | 把「已删」改回「保留但零写点」 | `docs/issue-256-report.md` 未把「删」改写成「保留」，而是保留原文 + 加「#261 已还原」注 | 它是 #256 的历史实现报告，改事实会让报告失真（与「按哪棵树取」同理）；用「后续变更」banner 指路 |
| 3 | — | `lib/concerto-store.js` 注释控制为原行数（46-57 共 12 行） | 多一行就会让 `STATUSES` 从 `:58` 挪到 `:59`，全仓 5+ 处 `lib/concerto-store.js:58` 引用（含本单刚改的 5 份文档）全部失效 |
| 4 | — | `docs/state-machine-redesign.md` §8 在**表格末尾**追加一行裁定 | 插入点在全文最后表格，其后只有一段不被任何引用点到的复核记录（`:249`→`:250`），前述引用行号全部不变 |
| 5 | 第 2 步原文：「PLANNING / AUDITING / APPROVING 无人写入（#256 核对时为零）」 | 改成「PLANNING / AUDITING 无人写入；APPROVING 由合并闸判人工级高危时写入（`lib/concerto-gates-merge.js:635`）」 | 审校指出工单原文把有现役写点的 `APPROVING` 并进「无人写入」，与同文件 `:48`、同提交的 `docs/scheduling-architecture.md:99` 自相矛盾；按审校意见偏离工单措辞，注释仍保持 3 行（`:58`、`:899-900` 引用不变） |

## 4.1 返工记录（审校 FAIL 后）

- 审校唯一阻塞项：`lib/concerto-store.js:51-53` 把 `APPROVING` 并进「无人写入」，与 `:48`、`docs/scheduling-architecture.md:99` 矛盾。
- 修法：只改这三行注释（`PLANNING/AUDITING 无人写入` + `APPROVING 由合并闸在 lib/concerto-gates-merge.js:635 写入`），行数仍为 3，`STATUSES` 仍在 `:58`、demo 断言仍在 `:899-900`。
- 复核：`git grep -n "status: 'APPROVING'" -- lib/` 命中 `lib/concerto-gates-merge.js:635` 与 `lib/concerto-gate-policy.js:126`/`:139`；`node lib/concerto-store.js` 仍 `demo OK`。

## 5. 已知遗留

- 无功能遗留。`CHANGELOG.md:150` 里那句「台账状态集新增 `PLANNING`/`AUDITING`/`APPROVING`（`STATUSES`）」是 S4b 的历史条目，仍成立（该功能确实加过），不属「已删」口径，未动。
- `docs/state-machine-redesign.md:43`「实际写点覆盖 6 个」保持原样（行号按落地树 `d25930f` 取；本报告写作树 `99e38a6` 上是 `:42`，其后 #262 把文首 banner 改成两行）：写点数确实仍是 6，本单没增删写点。
