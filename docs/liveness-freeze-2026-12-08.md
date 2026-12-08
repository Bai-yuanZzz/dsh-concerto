# 冻结落盘 · 判活 / 写权 / 记账（2026-12-08 16:56）

用户令：这三层整体冻结，等状态机设计定稿后再动。本文只记**现场事实**，不含设计结论——设计在别处讨论。

## 一、冻结执行状况

| 单 | 状态 | 处理 |
| --- | --- | --- |
| #169 判活三态整改 | **已合并（不可逆）** | 冻令到达前已合进主干 `2754ce4`，我实测 `npm test` 477/477 绿、生产 `marks.json` 未被弄脏。不能再「暂停」，只能选择保留或回滚。 |
| #170 写盘失败分级 | REVIEW，停 | 二审会话在跑（只读草稿副本，不写盘）；解冲突成果 `752ee96` 留在副本里，不丢。**不合并**。 |
| #172 假失败→双写者 | READY，未开工 | 曾有一个 worker 起来改了两个文件（未提交、未验证），已叫停并 `git checkout -- .` 清干净；过程稿存 `%TEMP%\172-aborted.diff`。台账回 READY、无 childId。 |
| #171 留档后当空表 | READY | 归入冻结（读路径属记账层），不派。 |
| #166 `set work=副本` 造假台账 | READY | 归入冻结（记账落盘），不派。 |
| #173 审校覆盖率闸 | READY | 判定**不属**这三层（它管合并闸的置信度，不碰判活/写权/记账），可继续；有异议随时叫停。 |
| #165 changelog 判据 glob / #168 派生写域 | READY | 属「其它」，可继续。 |

## 二、现场事实（来自被叫停 worker 的读数，均未经执行验证，仅作设计输入）

1. **追回判定在 `lib/studio-dispatch-run.js` 的 `decidePlan`**：把 `isLive` 传给 `decideDispatch`；DSH 执行器的 `isLive`（`lib/executor.js:137-144`）判据是 `agents.get()` ∪ **启动时缓存的 continuable 目录快照**。已结束的 continuable 子会话仍在该快照里 → 返回 true → `mode:'reuse'` → 走 `ex.send`。
2. **`REUSE_FAILED` 只有一个出口**：`lib/studio-dispatch-send.js` 的 `sendExisting` 里那个 `catch (error)`，文案带 `error.message`（`throwIfAborted` 由此泄漏）。该 catch 覆盖 `getInjection` / `memoryFor` / `ex.send` 全部步骤 —— **现有代码区分不出失败发生在「消息已投递」之前还是之后**。
3. **追回失败在上层是终局**：`lib/tools-studio-dispatch.js:134-147` 直接 `return {ok:false}`，不再尝试新建，也没有任何代码回头检查旧会话是否已被唤醒。
4. **两个执行器对同一个 `isLive` 回答的是不同问题**：CLI 执行器只认本进程 `live` 集合（跨进程历史会话一律 false），DSH 执行器认「目录里有没有它」。同名两义。
5. **`childLiveness` 判 dead 需要 `parentId`**，唯一来源是会话标记 `markOf(childId)?.parentId`；`tools-studio-dispatch.js` 登记时写了 `parentId: parent.id`。标记读不到 → 一律 `unknown`（`lib/executor.js:158-173`）。
6. **在飞计数包含被派单这条 issue 自己**：`runningCount(issues)`（`lib/studio-dispatch-decide.js:142-145`）按 `status=RUNNING` 数，`decidePlan` 的 queue 闸与 `startNew` 的 maxGroups 闸都直接用它 —— 「RUNNING 但会话已死」的单重派时会被自己那一行挡住（`TOO_MANY_GROUPS` / `REPO_QUEUED`）。
7. **`lib/tools-studio-dispatch.js:162-173`**：`markChild` 只在 `MARK_NAME_TAKEN` 时转结构化回执；其它错误（`MARKS_READ_FAILED` / `MARKS_WRITE_CONFLICT` / `MARKS_LOCK_TIMEOUT`，见 `lib/session-roles.js:306-317` 只放行普通 IO 失败）在 `:170` 原样 throw，而 `trackStudioChild` 在 `:173` —— 抛出时子会话已建出，且既无身份登记也无在飞登记。
8. **`lib/tools-op.js:24-38`**：无论是否传显式 `sessionId`，都会把 `issue.childId / reviewerChildId / auditorChildId` 一并 push 进 `keys` 再交 `unmarkChildren` 整批删 —— 显式点名抹一个会话时，连带抹掉该单其它登记，与「谁还活着」无关。

## 三、这两条事实对状态机的直接影响（只陈述约束，不做设计）

- 事实 1+4 说明：「可追回」与「此刻在跑」是两个不同问题，而代码里只有一条 `isLive` 同时回答两者。三态分类若要有唯一入口，需要先决定**调用方问的是哪个问题**。
- 事实 2 说明：`REUSE_FAILED` 的语义本身是「不知道成没成」——按用户的 UNKNOWN 一等公民原则，它天然属于 unknown，不该是终态。
- 事实 6 说明：在飞计数与判活是耦合的，判活改三态后，`runningCount` 必须能从 `classify` 派生，否则会出现「已死的 RUNNING 单挡住重派」。
- 事实 7+8 说明：会话一旦建出来就必须被登记（外部资源不可回收），以及「显式点名」与「按单批量」必须是两个 API。
