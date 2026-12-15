# issue #30 审校记录（S7 心跳：定时 + 事件强制）

> **存档：以下 `path:line` 是当时那棵工作树上取的值，不保证在今日 main 上复现（本轮修复后行号已整体位移）。要核现状请按符号名 `grep -n`，不要按本文行号。**

## 第一轮审校（VERDICT: FAIL）

| 严重度 | 位置 | 发现 |
| --- | --- | --- |
| 高 | lib/index.js:471 | `ctx.effect(stop)` 把停止函数当 effect 回调，照既有 `ctx.effect(() => () => cleanup)` 语义会在注册当刻就 `clearInterval`，定时心跳永不 tick |
| 中 | lib/concerto-heartbeat.js:117-121 | RUNNING 且无 progress 尾条时只看 `childId` 就判超时，刚派单必误报「#N 无进度超 30m（0m）」 |
| 低 | lib/concerto-heartbeat.js:156-158,179 | `done` 先 `slice(0,5)` 再取 `.length`，台账有 12 条 DONE 也只报「完成 5」 |
| 低 | lib/concerto-heartbeat.js:41-75,191-219 | 心跳状态是无互斥 read-modify-write，并发可能丢一条心跳，且无 `ponytail:` 注释标明天花板 |

## 修复

1. `lib/index.js:471` → `ctx.effect(() => stop)`，与 lib/index.js:110、lib/preset.js:62、lib/client.js:645、lib/web-server.js:241 同形。
   未直接观察 cordis `ctx.effect` 实现（app.asar 读不到），结论来自本仓 6 处既有用法。
2. 判据 1 退回 `progress 尾条 at || updatedAt/createdAt` 计时，只有真超 30m 才报；`buildHeartbeatText` 的在飞行同口径。
   无时间戳（0）不报，避免拿 `now` 自欺。
3. `done.length` 取全部 DONE，只把**显示**的单号截到最近 5 条。
4. 在 `runHeartbeat` 上方加 `ponytail:` 注释，说明丢一条流水的天花板与收紧路径（文件锁 / 单写者队列）。

## 复验

- `node lib/concerto-heartbeat.js` → `concerto-heartbeat: demo OK`（新增两条断言：刚派单 5s 不报超时；7 条 DONE 报「完成 7」）。
- `node --check lib/index.js lib/concerto-heartbeat.js` 通过。

## 未观察

- cordis `ctx.effect` 库实现本身；按本仓既有用法反推。
- 「两项目心跳各自独立」依赖每个 repo 目录各带 `.coordinate`，未起两仓库实测。

## 第二轮审校（VERDICT: FAIL）

| 严重度 | 位置 | 发现 |
| --- | --- | --- |
| 中 | lib/index.js:469、lib/concerto-heartbeat.js:225-226 | 定时心跳关不掉：`Number(config.heartbeatMs) > 0 ? … : DEFAULT` 让 0/负数/非数字一律回落 2h，计划里的回滚「关定时器」没有可执行路径 |
| 中 | lib/concerto-heartbeat.js:186-209 | 报告只落 `messenger/state.json`，`readHeartbeatState` 除自检外无人调用，「risk 非空时信使提示」不成立 |
| 中 | lib/index.js:458-466、lib/concerto-workspaces.js:25、lib/concerto-heartbeat.js:31-34 | `loadWorkspaces()` 返回小写路径、`process.cwd()` 是原始大小写，`new Set()` 按字符串去重 → 同一 `.coordinate` 根每 tick 产多份报告 |
| 低 | lib/tools.js:1128-1131 | `capsWarnings` 只写不清，换钉得住的执行器重派也不复位，risk 第 5 条永久为真 |
| 低 | lib/index.js:460、lib/concerto-heartbeat.js:199-202 | `process.cwd()` 无条件进 dirs，空闲分支也 `writeHeartbeatState`，其 `mkdirSync` 让 cwd 凭空长出 `.coordinate/messenger/` |
| 低 | lib/index.js:256,301,407 | 事件强制心跳挂在每次子会话结算（实现者/审校/审计都触发），超出计划列的五类触发点；`runHeartbeat` 里每条带 `review.sha` 的单都同步 `execFileSync` 跑 git，阻塞事件线程 |

## 修复（第二轮）

1. `resolveHeartbeatMs(value)` 成为唯一语义来源：`0`/负数 → 0（真关），`undefined`/非数字 → 默认 2h；`startHeartbeatTimer` 不再夹第二层。
   `lib/index.js` 负数时记一句 warn。回滚路径 = `config.heartbeatMs = 0`。
2. `lib/tools.js` `code_state` 末尾读 `readHeartbeatState(dir).heartbeats.at(-1)`，把最近一条心跳的首行附在台账后（`[心跳 <at>] <首行>`），无记录显示「无心跳记录」。这是心跳报告的最小消费方。
3. `heartbeatDirs()` 改成 `Map` 去重：键为 `lettersRoot(dir)` 归一后的根 `.toLowerCase()`，值为原始大小写路径；
   `listRepos` 命中的子仓也走同一个 `add`，自然归并到父根。
4. `capsWarnings` 加 else 分支：本轮钉住了就 `upsertIssue(…, { capsWarnings: [] })` 复位。
5. `heartbeatDirs` 只收「祖先里真有 `.coordinate`」的目录；`runHeartbeat` 空闲分支在状态文件不存在时直接返回、不写盘，杜绝凭空建目录。
6. 事件侧强制心跳收敛到计划列的五类：保留审校 FAIL（`lib/index.js:237`），删掉实现者结算/审校回写/审计结算三处（`lib/index.js:256,301,407`）；
   `runHeartbeat` 的 `force` 路径传 `checkSha: false`，跳过要同步跑 git 的 risk 第 2 条，定时路径照跑。

## 复验（第二轮）

- `node lib/concerto-heartbeat.js` → `concerto-heartbeat: demo OK`
  - 新增 ⑥：`heartbeatMs` 三态——`0` 时定时器一次都不问 dirs、`-5` → 0、`undefined`/`'abc'` → 2h。
  - 新增 ⑦：`collectRisks(…, { checkSha: false })` 不报「审校结论已过期」，默认报（临时 git 仓 + `review.sha: 'deadbeef'`）。
  - 新增 ⑧：空目录跑 `runHeartbeat` 不产报告，且不建 `.coordinate`。
- `node --check lib/concerto-heartbeat.js lib/index.js lib/tools.js` 通过；`npm run smoke` 通过。
- 本仓无 `npm test`（package.json 只有 `smoke`/`build:web`/`dev:web`），无 eslint 配置。

## 仍未观察（第二轮）

- cordis `ctx.effect` 语义仍是按本仓 6 处既有用法反推（`app.asar` 单文件拆不开）。
- 第 3 条（大小写重复）只做了代码层归并，未起真实两仓库观察 tick 次数。
- `checkSha: false` 的代价：事件心跳的报告里不会出现「审校结论已过期」，该条只由 2h 定时心跳报出。这是为不阻塞事件线程做的取舍。

