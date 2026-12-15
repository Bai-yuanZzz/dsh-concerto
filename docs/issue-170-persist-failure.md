# #170 marks.json 落盘失败：不再「告警后当成功」

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。

回归自 #167 满载挖出的第二条丢键路径。参见 `docs/issue-158-verify-conflict.md`（读回不符 → 冲突）、`docs/handoff-triage.md` 第 171 条（#150 读合并写 + 落盘复核）。

## 问题

`updateMarksFile`（`lib/session-roles.js`）在锁内落盘时，只要错误码不是 `PRODUCTION_WRITE_REFUSED` 就交给 `warnDropped` **然后返回成功**。满载下「写 tmp 时 ENOSPC/EBUSY」正好落在这一类：

1. 调用方（`markChild` → `code_op set childId`）收到成功回执，键只活在本进程内存；
2. 下一次整表写以「盘面现状 + 本次内存」为基准，那条从未落盘的键被覆盖 —— 会话重启即丢，且**没有人被通知**。

`persistMark` 同样把未列出的错误码一律 `warnDropped` 吞掉。

## 分类（三条路，互不混同）

| 现场 | 判定 | 处置 |
| --- | --- | --- |
| 写 tmp / 读盘 / 取锁失败（ENOSPC·EACCES·EBUSY·EPERM·未知 IO） | **未提交**：盘上还是上一次的内容 | 退避 `WRITE_RETRY_MS=25` 重试一次；仍失败 → 抛 `MARKS_PERSIST_FAILED`（`original` 带原始错误，文案含原始 errno） |
| rename 已成功、读回**抛错**（Win32 上 EPERM/EBUSY 常态） | **已提交、未校验**：盘上就是本次字节 | `warnDropped(error,'写盘未校验')` + 返回 `{ persisted: true, verified: false }`，不冒充 verified |
| 读回成功但**字节不等** | 真并发写（#158） | 照旧抛 `MARKS_WRITE_CONFLICT`（`fs-lock` 打 `readbackMismatch` 标记，`verifyFailed` 保留） |

重试次数固定 1 次（`for attempt <= 1`）：有界，不做无上限重投。`updateMarksFile` 返回该元信息，`persistMark` 原样透传。

## 失败如何抵达用户（#175 回执化、#193 补上 verified）

写层与工具层是**两个层次**，回执不许混：

| 现场 | 写层（`persistMark` → `updateMarksFile`） | `markChild` 回执 | 工具层回执（`code_op set childId`、派单落账、认领） |
| --- | --- | --- | --- |
| 没写成（未提交类，重试一次仍失败） | 抛 `MARKS_PERSIST_FAILED` | 收成 `registration:'incomplete'` + `registrationError`，**不抛** | 「登记没落盘」，不回「已登记…」 |
| rename 成功、读回没确认 | 返回 `{ persisted: true, verified: false }`（一条 `warnDropped` 告警） | 带出 `persisted/verified` 两字段（#193，不再蒸发在库边界） | 「登记已写但未校验，重跑写口可复核」（`registration:'unverified'`） |

`markChild` 不把存储失败抛给「会话已建」的调用方（#175）：会话本身能跑能结算，把派单报成失败会诱使调用方丢掉这个 id。
但也不许静默 —— `registration` / `verified` 两个独立字段程序化可判，文案分别说清处置。
工具层只吞 `MARK_NAME_TAKEN`（`lib/tools-concerto-set.js:382`、`lib/concerto-dispatch-bind.js:182,203`），其余异常照旧上抛。
子会话结算侧的 `unmarkSettled`（`lib/index-child-end.js:136`）本来就有 try/catch + 日志，不因抛错中断结算。

## 验证

- `test/marks-persist-failure.test.mjs`：①重试一次成功且键在盘上；②两次失败抛 `MARKS_PERSIST_FAILED` 且盘上字节不变；③已提交未校验返回 `persisted:true,verified:false` 且盘上是新内容；④（#193）同一现场经 `markChild` 回执带出 `persisted:true / verified:false`，不冒充 `incomplete`。
- `test/incomplete-receipt.test.mjs`：A1–A3 钉「没落盘」的三处回执；A4（#193）钉 `code_op set childId` 回执带 `registration:'unverified'`、文案说「读回未校验 / 重跑这次写口」且不谎称「登记没落盘」。
- 反证（人工执行，改完即还原）：去掉重试 → ①红；把抛错改回 `warnDropped` + 返回 → ②红与 `marks-warn-dropped` 的 #170 用例红。
- 重试有界性由 `test/marks-concurrency.test.mjs` 断言「恰好 2 次尝试」。
- `npm test` 全绿；满载复跑结果见报告。

## 遗留

- 未提交类失败仍可能第二次换一种错（如 ENOSPC → EBUSY），错误码只报最后一次；不影响「必须抛」的判定。
- 一次性重试对「盘真的满了」无效（第二次必败）——这是有意的：持久满盘属于环境故障，重试无意义，正确做法是把失败交给调用方。
