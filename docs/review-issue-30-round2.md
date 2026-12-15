# issue #30 第二轮审校（S7 心跳）

> **存档：以下 `path:line` 是当时那棵工作树上取的值，不保证在今日 main 上复现（本轮修复后行号已整体位移）。要核现状请按符号名 `grep -n`，不要按本文行号。**

审校会话 `cs-30-mx4b032r-11`（只读沙箱，不能落盘，由主 Agent 代记）。
结论 **VERDICT: FAIL**。第一轮四条已确认修好；本轮是功能面问题。

## 发现

| 严重度 | 位置 | 问题 |
|---|---|---|
| 中 | `lib/index.js:469`、`lib/concerto-heartbeat.js:225-226` | 定时心跳关不掉：`Number(config.heartbeatMs) > 0 ? … : DEFAULT` 让 0/负/非数字全回落 2h；`startHeartbeatTimer` 内再夹一次。计划写的回滚「关定时器」没有可执行路径，只能卸插件。 |
| 中 | `lib/concerto-heartbeat.js:186-209` | 报告只写 `.coordinate/messenger/state.json`，无消费方：`readHeartbeatState` 仅在 demo 内使用；`grep heartbeats` 的生产代码只有写入侧。计划验收「risk 非空时信使提示」不成立。 |
| 中 | `lib/index.js:458-466`、`lib/concerto-workspaces.js:25`、`lib/concerto-heartbeat.js:31-34` | 同一台账每 tick 可能产多份报告：`loadWorkspaces()` 路径小写归一、`process.cwd()` 原始大小写，`new Set()` 去重不掉；`concertoRoot` 又归到同一个 `.coordinate`。`listRepos` 命中的子仓同样归一到父 root。 |
| 低 | `lib/tools.js:1128-1131` | `capsWarnings` 只写不清；换执行器重派后不清空，risk 第 5 条永久为真。 |
| 低 | `lib/index.js:460`、`lib/concerto-heartbeat.js:199-202` | `process.cwd()` 无条件进 dirs，空闲分支也 `writeHeartbeatState`（`mkdirSync recursive`）→ cwd 没有 `.coordinate` 时每 tick 凭空建文件。 |
| 低 | `lib/index.js:256,301,407` | 强制心跳挂在每次子会话结算上（超出计划的五类触发点），20 条环被流水挤满；且每条带 `review.sha` 的单同步 `execFileSync` 跑 git，阻塞事件线程。 |

## 需人工确认

- cordis `ctx.effect` 真实语义未读到（`F:\DSH\resources\app.asar` 209MB 单文件，只读沙箱拆不开）。结论由本仓 6 处既有用法反推；若宿主语义相反，问题在全仓 6 处而非本单。
- 只读沙箱跑不了 demo（`mkdtemp EPERM`），`docs/review-issue-30.md:25` 的「demo OK」审校方未复现。
- 第 3 条的运行时重复条数未实测；「两项目心跳各自独立」未起两仓库实测。

## 处置

六条全部打回 impl-30 修（画法/形状类决策不在本单范围）。修复判法见任务消息：`heartbeatMs===0` 显式禁用；`code_state` 末尾带最近一条心跳；去重键用 `lettersRoot(dir)` 解析结果；dispatch 成功且无 warning 时清空 `capsWarnings`；只保留祖先真有 `.coordinate` 的目录；强制触发收窄到五类且 `DONE/FAILED` 不跑 `worktreeState`。
