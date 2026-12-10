# #170 marks.json 落盘失败：不再「告警后当成功」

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

## 失败如何抵达用户

`markChild` 抛 → 工具层（`lib/tools-studio-set.js:265`、`lib/studio-dispatch-bind.js:70,82` 只吞 `MARK_NAME_TAKEN`）上抛 → `code_op set childId` 回执写明「登记没落盘」，不再回「已登记…」。子会话结算侧的 `unmarkSettled`（`lib/index-child-end.js:107`）本来就有 try/catch + 日志，不因抛错中断结算。

## 验证

- `test/marks-persist-failure.test.mjs`：①重试一次成功且键在盘上；②两次失败抛 `MARKS_PERSIST_FAILED` 且盘上字节不变；③已提交未校验返回 `persisted:true,verified:false` 且盘上是新内容。
- 反证（人工执行，改完即还原）：去掉重试 → ①红；把抛错改回 `warnDropped` + 返回 → ②红与 `marks-warn-dropped` 的 #170 用例红。
- 重试有界性由 `test/marks-concurrency.test.mjs` 断言「恰好 2 次尝试」。
- `npm test` 全绿；满载复跑结果见报告。

## 遗留

- 未提交类失败仍可能第二次换一种错（如 ENOSPC → EBUSY），错误码只报最后一次；不影响「必须抛」的判定。
- 一次性重试对「盘真的满了」无效（第二次必败）——这是有意的：持久满盘属于环境故障，重试无意义，正确做法是把失败交给调用方。
