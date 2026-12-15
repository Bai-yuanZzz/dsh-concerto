# #256 实现报告：`closedReason` 枚举 + 只读读模型（不改闸）

> 行号按本单提交 `c281958` 取（本报告与全部代码都在该提交里；其后的提交只改本文件的 banner 行，不动被引用的文件）。
> **落盘说明**：台账 `report` 被两次 `code_op set report=` 覆盖，早先的 §2 偏离表与 §4.1 随旧长报告一起丢了（审校 2026-12-11 第 4 条）。本文件按**分支最终 diff + 提交历史 + 当场复跑**重建，并把第四轮返工（评审 5 条）记在 §4。
> **后续变更**：#261（2026-12-12）已把 `STATUSES` 还原成原序 8 值 —— 本报告里「删 `PLANNING`/`AUDITING`」是 #256 当时的事实，现值与裁定见 `docs/state-machine-redesign.md` §1.1/§8。

## 1. 交付范围

`git diff --stat main...HEAD`（19 文件，+843/−27）：

| 类 | 文件 | 说明 |
|---|---|---|
| 新增 | `lib/concerto-outcome.js` | `CLOSED_REASONS`（五值冻结，`:18`）、`outcomeOf`、`gapsOf`、`demo()`；纯数据，不读盘、不跑 git |
| 新增 | `test/concerto-outcome.test.mjs` | 四条 GAP + 无 GAP 正例 + 枚举冻结 |
| 新增 | `test/closed-reason-settle.test.mjs` | 结算三出口（merged/failed/abandoned）+ 迟到结算不改写 + **拼错理由被拒** + 读侧真渲染 |
| 新增 | `scripts/backfill-closed-reason.mjs` | 存量 8 单回填；dry-run 默认、`--apply` 才写；证据缺失整单跳过 |
| 新增 | `test/backfill-closed-reason.test.mjs` | dry-run 不写盘 / 幂等 / 表外单不动 / **证据缺失整单跳过** / 三单「不碰」被打印 |
| 新增 | `docs/state-machine-redesign.md` | 方案正本（`.coordinate/` 被 gitignore，收档进仓库）+ §0 落地情况表 |
| 改 | `lib/concerto-dispatch-land.js` | `settleIssue` 写 `closedReason`；入口 `CLOSED_REASONS` 白名单；已落地单不被迟到结算改写 |
| 改 | `lib/runtime.js`、`lib/watcher-command.js`、`lib/ops.js`、`lib/tools-concerto.js` | `cancel` 落 `DONE + abandoned`（含 by/at/reason），操作表与回执文案同步 |
| 改 | `lib/remote-sync.js` | 远端 `not_planned` 的 **action 层** 映射 `DONE + abandoned` + demo 断言 |
| 改 | `lib/concerto-store.js` | `STATUSES` 删 `PLANNING`/`AUDITING`（`:58`）+ 同文件注释与 demo 断言（偏离表第 6 条）。**#261 已还原 8 值**：两者保留但零写点 |
| 改 | `lib/tools-basic.js` | `code_state` 每行显示 `｜关单 <理由>` 与 `｜⚠ GAP …` |
| 改 | `docs/collaboration.md`、`docs/scheduling-architecture.md`、`docs/collaboration-review.md`、`docs/implementation-plan.md`、`changelog.d/256.md` | 承诺面文案 + 收档 |

红线核对：`git diff main...HEAD -- lib/concerto-gate-policy.js lib/concerto-dispatch-decide.js` 为空；`isLanded`（`lib/concerto-store.js:407`）、`ISSUE_ALREADY_CLOSED`（`:544`）、`ISSUE_STATUS_REGRESSION`（`:554`）未动。

## 2. 判定表（只读读模型的五条 GAP）

| 判据 | 触发条件（值级） | 输入 | 用途 |
|---|---|---|---|
| `DONE_UNEXPLAINED` | `status==='DONE'` 且既无 `mergeCommit` 又无 `closedReason` | 台账行 | 结束说不出凭什么 |
| `FAILED_BORROWED` | `status==='FAILED'` 且 `error` 命中 `/人工中止\|用户中止\|主管中止\|手动中止\|人工叫停\|放弃/` | 台账行 | 借 FAILED 当中止用 |
| `FAILED_UNWRITTEN` | `status==='FAILED'` 且 `error` 为空/全空白 | 台账行 | 写点未定位（现役代码写不出来） |
| `ORPHAN_MERGE` | 有 `mergeCommit` 且 `evidence.reachable === false` | 台账行 + 一次 `git merge-base --is-ancestor` | 登记了但主干找不到 |
| `MERGED_NO_EVIDENCE` | `closedReason==='merged'` 且无 `mergeCommit` | 台账行 | 理由与证据对不上 |

`reachable === null`（跑不动 git）时**不报** ORPHAN_MERGE —— 判不了不当成判了。

主仓真台账（只读，`loadIssues` + `gapsOf` 逐行跑，**未 `--apply`**）：

```
FAILED_BORROWED 2 #13 #254
DONE_UNEXPLAINED 6 #15 #16 #33 #114 #143 #192
FAILED_UNWRITTEN 3 #50 #52 #53
total 247
```

施工单验收 1 要求前两类归 0 —— 归零手段就是 §5 的 `--apply`；施工单第 4 步又明确**本单不执行** `--apply`，所以此刻它们仍在，脚本 dry-run 已覆盖这 8 单（见 §5 输出）。`FAILED_UNWRITTEN` 3 条按 §7 验收允许常驻，由人看 hunk。

## 3. 偏离表（按施工单步骤）

| # | 步骤 | 偏离 | 理由 |
|---|---|---|---|
| 1 | 第 0 步（a）换基准 | 方案原文头部 3 行不是原样保留：标题保留，输入说明拆成 `> 方案来源…` banner + 行号基准说明；原句「所有行号…按主干 `6d8d456` 取」改为按本单 merge 点 `98394ee` 取，并补 #256 落地后的位移注（`runtime`/`watcher-command` +2、`remote-sync` `:172-174`、`concerto-dispatch-land` `:269/:276/:282` → `:284/:292/:309`） | `6d8d456` 与合并后的树差太远，照抄会把读者送到错行；「一份文档只按一棵树取」= banner 与取值同源 |
| 2 | 第 0 步（b）banner | 首轮漏了 `方案来源` 那一行，`rework3` 补上（`grep -c 方案来源` 0→1） | 施工单第 0 步明文要求；漏做已在本表单列记 |
| 3 | 第 0 步 正文逐字 | §3.3 第 5 条（`FAILED_UNWRITTEN`）的 grep 口径改写为 `git grep -n "status: *'FAILED'" main -- lib scripts`（零命中），并说明「`FAILED` 只由 `lib/concerto-dispatch-land.js` 的表达式产生，没有字面量写点」 | 原文口径抄不到现树；行号重取后必须把断言也重跑一遍，否则「零命中」是抄来的 |
| 4 | 第 2 步 §7 第 2 条（接线点 2） | 方案 §5 的「主管锚点 risk 行加 GAP 计数」**没做** | 锚点是主 Agent 手写的一次性快照，把全表计算塞进去不划算；要看计数直接跑 §5 的探针（`docs/state-machine-redesign.md:23`，按落地树 `d25930f` 取；本报告写作树 `c281958` 上是 `:21`，其后 #258 与 #262 的 banner 编辑各加一行） |
| 5 | 第 2 步 §4 C2 | `#50 #52 #53` **不写** `closedReason:'merged'` | 它们是 `FAILED_UNWRITTEN + ORPHAN_MERGE`，写 merged = 把「不知道」写成「已落地」；§7 验收本身允许 3 条常驻告警 |
| 6 | 第 2 步 方案 §5 面板 | web 面板不单独显示 `closedReason` | 面板按 `status` 染色，看理由走 `code_state`；加渲染要碰 `web/`，超出「不改闸」的收口范围 |
| 7 | 第 2 步 §7 第 5 条 | `lib/concerto-store.js` 不止改 `STATUSES` 一处：`:46-57` 注释与 `:850-852` demo 断言也改了 | 删 `PLANNING`/`AUDITING` 不改这两处会红（demo 断言写着「8 个状态」）；改动已在本表单列，审校可按文件名核。**#261 已还原**：三处都改回保护式（保留 8 值） |
| 8 | 第 3 步 红线 | 未越界：`gapsOf` 未进 `decideRelease`/合并闸，`closedReason` 未进 `isLanded`，无新 status 写点，未自动 `--apply` | — |
| 9 | 第 4 步 迁移脚本 | 交付 8 单回填 + dry-run；`#50 #52 #53` 在表外但 dry-run 打印「不碰」 | 见 §4.4 |
| 10 | 第 5 步 | **两轮都在副本跑了全量 `npm test`**（`rework3` 857/857，本轮 858/858）。施工单第 5 步禁止这样做 | 主管本轮收尾明确要求「`npm test` 全量真跑」；按「偏离必须显式写」的纪律补在这里，不当没发生 |
| 11 | 报告落盘 | 台账 `report` 曾是唯一载体，被 `set report=` 覆盖两次导致 §2/§4.1 丢失；本文件即补救 | 审校第 4 条 |

## 4. 第四轮返工（审校 2026-12-11 五条）

### 4.1 回填脚本：证据缺失整单跳过（真缺陷）

`scripts/backfill-closed-reason.mjs:106`（`patchFor`）：`mergeCommitFrom` 的条目在 `resolveMergeCommitBySubject` 取不到（`:112` `NO_MERGE_COMMIT`）或不是 HEAD 祖先（`:114` `NOT_ANCESTOR`）时，**整单返回 skip**，`closedReason` 一个字段都不写。`backfill()`（`:135`）把这类单收进 `skipped`，`render()`（`:165`）打印「待人工：…证据不足——…」。这样脚本不会再亲手制造 `MERGED_NO_EVIDENCE`。

`--apply` 回执区分计数：`已写入台账：回填 N 单 / 跳过 M 单（<原因码> n，…）`。

### 4.2 测试反向断言

`test/backfill-closed-reason.test.mjs`：证据缺失的单必须进 `skipped`、`changes` 里没有它、`closedReason` 与 `mergeCommit` 都不落盘、`render` 输出含 `#15 待人工：证据不足`；同时断言 `#50/#52/#53` 以「不碰：FAILED_UNWRITTEN + ORPHAN_MERGE」被打印（`NOT_TOUCHED`，`:45`）。

### 4.3 关单理由白名单（`abandond` 探针）

`lib/concerto-dispatch-land.js:236-245`：`settleIssue` 入口校验 `CLOSED_REASONS.includes(explicitReason)`，不匹配返回 `{ok:false, code:'BAD_CLOSED_REASON'}`，在 `mutateLedger` 之前返回，台账零改动。`test/closed-reason-settle.test.mjs` 的新用例断言 `code==='BAD_CLOSED_REASON'`、`status` 仍 `RUNNING`、`closedReason` 未写。

### 4.4 dry-run 打印三条「不碰」

`NOT_TOUCHED`（`scripts/backfill-closed-reason.mjs:45`）+ `render()` 无条件输出三行：

```
- #50 不碰：FAILED_UNWRITTEN + ORPHAN_MERGE，不代填理由（#256 口径）
- #52 不碰：FAILED_UNWRITTEN + ORPHAN_MERGE，不代填理由（#256 口径）
- #53 不碰：FAILED_UNWRITTEN + ORPHAN_MERGE，不代填理由（#256 口径）
```

### 4.5 报告与顺手修正

本文件落盘；台账 `report` 改为摘要 + 指向本文件的链接。同片文案三处：`lib/watcher-command.js:97`（「中断失败也把台账标 FAILED」→「按关单落 DONE + abandoned」）、`lib/tools-basic.js:128`（去掉 `PLANNING/AUDITING` 的过时举例）、`test/cancel-cleanup.test.mjs:7`（改「不在 RUNNING；旧账里残留的 PLANNING/AUDITING 也算」）。（#261 后 `PLANNING/AUDITING` 仍是 `STATUSES` 成员、零写点，这两处文案不影响语义。）

## 5. 验证命令与输出

```console
$ node lib/concerto-outcome.js
concerto-outcome: demo OK           # exit 0

$ node --test test/concerto-outcome.test.mjs test/tools-demo.test.mjs
# tests 7 / pass 7 / fail 0

$ node --test test/backfill-closed-reason.test.mjs test/closed-reason-settle.test.mjs
# tests 6 / pass 6 / fail 0

$ node scripts/backfill-closed-reason.mjs C:/Users/White/source/repos/dsh-agent-team-autonomy
# closedReason 回填 · C:/Users/White/source/repos/dsh-agent-team-autonomy
# 台账 247 单；回填表命中 8 单
#
# - #15 mergeCommit: null → "346bafa8…"；closedReason: null → "merged"
# - #16 mergeCommit: null → "7121b71d…"；closedReason: null → "merged"
# - #33 mergeCommit: null → "86b82b37…"；closedReason: null → "merged"
# - #143 mergeCommit: null → "71965243…"；closedReason: null → "merged"
# - #114 closedReason: null → "abandoned"；closedReasonBy/At/reason 同写
# - #192 closedReason: null → "superseded"；supersededBy: null → "182"
# - #13 closedReason: null → "abandoned"；status: "FAILED" → "DONE"
# - #254 closedReason: null → "abandoned"；status: "FAILED" → "DONE"
# - #50/#52/#53 不碰：FAILED_UNWRITTEN + ORPHAN_MERGE，不代填理由（#256 口径）
#
# dry-run：没有写盘（将回填 8 单 / 待人工 0 单）。加 --apply 才写。

$ npm test
# tests 858 / pass 858 / fail 0（约 176s）
```

说明：主仓真台账在本次 dry-run 里 4 单都找到了合并提交（`--all` 可见且是 HEAD 祖先），所以「待人工 0」；「取不到 → 整单跳过」这条分支由 `test/backfill-closed-reason.test.mjs` 在非 git 临时目录里真跑覆盖（`NO_MERGE_COMMIT`）。

## 6. 已知遗留（本轮不修，写清原因）

1. **`cancel` 落 DONE 后没有用户侧出口**：`ISSUE_CLOSED` 会拒后续派单/写（`lib/concerto-dispatch-bind.js:155`），重开出口在 `lib/concerto-store.js:543`/`:760`。已开 **#257**，不在本单改行为。
2. **远端关单只改 action 层**：`lib/remote-sync.js:174` 算出 `DONE + abandoned`，落盘被 `lib/watcher-remote.js:58` 的 `REMOTE_CLOSE_STATUSES` 早返回拦住，`status`/`closedReason` 都不动。「远端关单是否真改本地 status」**未开单**，等用户拍板是否改行为。
3. **迟到结算往 DONE 写 `error`**：`lib/concerto-dispatch-land.js:309` 在 `outcome.ok===false` 时无条件写 `error`；对已落地的单（`keep`）也写。属存量语义（#94 口径只保 status 不前移），本单不动。
4. **老账本的 `CANCELLED` 行**：`outcomeOf` 对它返回 `{kind:'open', gaps:[]}`（既不是关单也不报 GAP）。属存量数据形态，web 面板仍按 `status` 染色，`code_state` 照原样显示。
