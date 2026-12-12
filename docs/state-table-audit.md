# 状态表对账：`lib/studio-state.js` vs 真闸（#268）

> 行号按 `17c7f58`（本单开工时的 `main` tip）取，`lib/` 与 `scripts/` 之外的引用同理。
> 本单**只读体检**：不改 `lib/`，不改台账，发现的不一致只记录（要改表另开单）。

## 1. 结论

7 条可达场景逐条对账，**表与闸零不一致**。也就是说：`deriveState` 在五组关键判据上给出的
`blocker`，和 `mergeWorkspace` 撞同一个事实时回的 `code` 是同一个字。

对账不是读源码「看着像」——两侧真跑：表侧 `deriveState(record, facts)`，闸侧真 `mergeWorkspace`，
git / 判据子进程用按命令作答的替身（`test/git-double.mjs`，未备答案的命令抛错而不是静默成功）。
夹具落在 `mkdtemp` 出来的空目录里，闸的写回全在那里，跑完即删。

## 2. 怎么跑

```bash
node scripts/audit-state-table.mjs     # 打印对账表；有不一致 exit 1
node --import ./test/helpers/coordinate-home.mjs --test test/state-table-audit.test.mjs
```

## 3. 实测输出（`node scripts/audit-state-table.mjs`）

| 场景 | 表 state | 表答 | 闸答 | 一致 |
| --- | --- | --- | --- | --- |
| abandoned（中止单：只认 closedReason） | REVIEW | ISSUE_ABANDONED | ISSUE_ABANDONED | 一致 |
| ALREADY_MERGED（DONE + mergeCommit） | DONE | ALREADY_MERGED | ALREADY_MERGED | 一致 |
| REVIEW_REQUIRED（没有审校结论） | REVIEW | REVIEW_REQUIRED | REVIEW_REQUIRED | 一致 |
| REVIEW_REQUIRED（verdict=PENDING 这类非法值） | REVIEW | REVIEW_REQUIRED | REVIEW_REQUIRED | 一致 |
| REVIEW_PARTIAL（部分覆盖，spawnBlocked=false） | REVIEW | REVIEW_PARTIAL | REVIEW_PARTIAL | 一致 |
| 合并成立（部分覆盖 + spawnBlocked=true，交测试闸） | DONE | （不拒） | （不拒，合并成立） | 一致 |
| APPROVAL_REQUIRED（审校报告含高危行） | APPROVING | APPROVAL_REQUIRED | APPROVAL_REQUIRED | 一致 |

```
对账 7 条：一致 7，不一致 0。
```

## 4. 五组判据各自的真闸锚点

| 组 | 表里那一行 | 真闸 |
| --- | --- | --- |
| 中止单 | `lib/studio-state.js:59` —— `when: { abandoned: true }`，**不看 status** | `lib/studio-gates-merge.js:195` —— `closedReason.trim() === 'abandoned'` |
| ALREADY_MERGED | `lib/studio-state.js:55` —— `status: 'DONE'` **且** `mergeCommit` | `lib/studio-gates-merge.js:182` —— `landedCommit && status === 'DONE'` |
| 审校 PASS / 非 PASS | `lib/studio-state.js:97` —— `review: (v) => v !== 'PASS'` | `lib/studio-gates-merge.js:397` —— `review?.verdict !== 'PASS'` |
| `reviewPartial` × `spawnBlocked` | `lib/studio-state.js:132` —— `reviewPartial: true, spawnBlocked: false` | `lib/studio-gates-merge.js:891`（部分覆盖拒）/ `:900`（`spawnBlocked` 为真就交测试闸）/ `:864`（事实来源 `review.sandbox.spawnBlocked`） |
| `APPROVAL_REQUIRED` | `lib/studio-state.js:115-117` —— `high` / `sensitive` / 已停 APPROVING，都要 `approve: false` | `lib/studio-gates-merge.js:626`（`needsApproval`）→ `:631`（`approve !== true` 才拒） |

`spawnBlocked` 只从 `facts.review.sandbox.spawnBlocked` 读（`lib/studio-state.js:173`），平级的
`facts.spawnBlocked` 不被认 —— 夹具多塞一层会得到「表说 REVIEW_PARTIAL、闸说合并成立」的假不一致，
这正是本单调试时踩到的第一处（不是表的错，是事实没喂全）。

## 5. 活证：把一行改回去，用例必须红

在 `lib/studio-state.js:59` 上把 `abandoned` 那行改回 `#265` 之前的样子（加回 `status: 'DONE'`），
跑同一套用例：

```
✖ 状态表对账：表与真闸零不一致
  AssertionError [ERR_ASSERTION]: abandoned（中止单：只认 closedReason）：表答 REVIEW_REQUIRED，闸答 ISSUE_ABANDONED
ℹ fail 1
```

改回后全绿（`pass 2 / fail 0`），`lib/` 净改动为零（`git status` 只剩本单两个新文件）。
测试里另有一条不依赖改 `lib/` 的等价用例：注入一版「倒退的表」（同上那条规则），
对账必须当场报出这一处不一致并点名 `ISSUE_ABANDONED` —— 否则用例 1 全绿只证明「脚本还在跑」。

## 6. 上限（本单没做的事）

- **只对账 7 条可达场景**。判据/审计/漂移/冲突这一段（`MERGE_BASE_UNKNOWN`、`USER_DRIFT`、
  `MERGE_CONFLICT`、`TEST_FAILED`…）要构造更重的现场，没做；表里那些行仍只有「抄源码」这一层证据。
- **不改表、不改闸**：表里若有抄歪的行，这里只负责让它红，修哪边是另一张单的事。
- 对账跑的是**当前工作树**的 `lib/`。主干再动这两处时，重跑一条命令即可复核，不需要改文档。
