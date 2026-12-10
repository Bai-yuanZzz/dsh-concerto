# #224 派单判死：区分「结算式结束」与「中断式结束」（RESUMABLE）

- 行号口径：全部按本副本工作区（`.coordinate/worktrees/issue-224`）当前树现取，`grep -n` 现场值，不按 diff 偏移推算。
- 测试：`npm test` → **716 pass / 0 fail**（基线 713 + 本单 3 条）。

## 1. 根源（改机制，不在症状处加特判）

宿主重启 / 429 / 停摆打断的会话，DSH 执行器的 `liveness()` 返回 `dead`（进程目录里没它了），旧代码把 `dead` 一律当「判死」：
`lib/studio-writer.js` 换绑 + `lib/studio-dispatch-run.js` 落结算墓碑。于是**一个还能续跑的会话被永久作废**，派单白开一个新写者。

让这个洞存在的机制是：**「没在跑」被当成了「已收尾」**。判活只有一维证据（运行集 / 心跳），而 DSH 写着自己的会话日志，日志里**结束记录的形状**（`turn/end` 的原因）本来就区分了这两种情况 —— 只是没人读。

修法：`dead` 之后再加一级证据 —— 读会话日志的最后一轮怎么结束的。

## 2. 改动

### 2.1 证据层：`lib/session-classify.js`

| 位置 | 内容 |
|---|---|
| `lib/session-classify.js:246` | `DSH_SESSION_FILE = 'session.v4.jsonl.zstd'`（宿主真文件名，不是推断） |
| `lib/session-classify.js:238` | `dshSessionsRoot()` = `<DSH_HOME 或 ~/.dsh>/sessions`（与 `lib/studio-director.js` 同口径，测试据此指到临时目录） |
| `lib/session-classify.js:285` | `readSessionEnd(childId, opts)`：多帧 zstd 逐帧解、只留每帧完整的行；取最后一条 `turn/start`、`turn/end`、`turn/error\|abort`，判「最后一次收尾是否落在最后一次开轮之后」+「收尾原因是否属正常集」 |
| `lib/session-classify.js:349` / `:372` | `classify()` 在 `exec==='dead' && executorName==='dsh'` 分支窄化：结算式 → `dead`；中断式 → `resumable`；读不出（日志缺失 / 解压失败 / 没有开轮）→ `unknown` |

- 正常收尾集**只有一处出处**：`lib/dispatch.js` 的 `stopReasonText`（`completed` / `max_steps` / `interrupted` / `error` / `aborted` …）。`session-classify.js` 复制了一份同名白名单，源码注释里点名了出处 —— 因为 `dispatch.js` 是编排层（import 它会拉进整条派单链），这一层不能反向依赖它。
- 缺失不是死亡证据：日志找不到 → `unknown`，不猜。
- CLI 执行器的 gone 直通 `dead` 不变（那是写者自己写的显式墓碑，不是「消失了所以死了」）。

### 2.2 判决层：`lib/studio-dispatch-decide.js`

- `:128` `REUSE_STATES` 加 `RESUMABLE`；`:131` `reuseStateOf()` 认 `resumable`。
- `:175-201` `decideReuse()`：RESUMABLE ⇒ `action:'reuse'`（续跑原会话），理由写「没在跑但没结算，唤醒它续跑；换绑等于白白扔掉一个还在的会话」。
- `:281` `occupiesSlot()`：只有 DEAD 释放名额，RESUMABLE 照占（没结算的单还在飞）。

### 2.3 写权层：`lib/studio-writer.js:118`

换绑闸从两档变三档：LIVE → `CHILD_CONFLICT`；**RESUMABLE → `CHILD_RESUMABLE`**（没结算的会话不许被新会话顶掉）；UNKNOWN → `CHILD_LIVENESS_UNKNOWN`。

### 2.4 回执

- `lib/studio-dispatch-run.js:319-322` 挂 `plan.resume = {state, from, reason}`，`:210`（投递失败但回查可续）与 `:269`（成功）都带上。
- `lib/tools-studio-dispatch.js:196` 措辞三档：`续跑原会话（上次被中断，未结算，串行追加）` —— 不把 RESUMABLE 说成「复用活会话」，也不说成「新建」。
- `isLive` 现在同时代表 LIVE 与 RESUMABLE（两者都投给原会话）。

### 2.5 墓碑

RESUMABLE 既不 `unmarkChild`、也不 `appendSettledTombstone`。落墓碑 = 该会话永久不可复用（#175 只增不减通道），只在**真换绑**时落。

## 3. 测试

`test/studio-dispatch-reuse.test.mjs`（`fakeExec` 加 `kind` 参数，新增 `writeSessionLog()` / `withDshHome()` 造临时 `DSH_HOME`）：

- `:479` 只有 `turn/start`（宿主重启打断）→ RESUMABLE：续跑原会话、`mode:'reuse'`、`resume.state` 自报、**不落墓碑、登记还在**。
- `:509` 正常 `turn/end` → DEAD：换绑 + `operator:'auto:dead'` + 墓碑落地（既有自愈能力不退化）。
- `:540` 日志读不出 → `CHILD_LIVENESS_UNKNOWN` 拒派、写权不动。

`test/dispatch-live-writers.test.mjs`：`:66` 新增 `withSettledSession()` —— #224 之后 DSH 的 DEAD 需要真会话日志才成立，两句「可证 DEAD 的尸体」夹具（`:104`、`:201`）必须带上，否则降 UNKNOWN 占名额。这不是放宽断言，是夹具跟着证据口径改。

`lib/session-classify.js:606-632`：模块自检加 DSH 日志段（`sessionRoot` 注入），钉住 `interrupted → resumable` / `error → resumable` / `settled → dead` / 无日志 → `unknown` / 别的执行器 dead 直通。

## 4. 反证（实测）

把 `lib/session-classify.js:376` 的 `'resumable'` 改回 `'dead'`（= 退回旧语义），跑：

```
node --test --test-name-pattern="RESUMABLE：续跑原会话" test/studio-dispatch-reuse.test.mjs
✖ #224 最后一轮没收尾（宿主重启打断）→ RESUMABLE：续跑原会话，不换绑、不落墓碑
  AssertionError: 可续跑的会话必须续跑，不许新建白扔一个写者
```

改回后 17/17 绿。

## 5. 文档

- `docs/state-machine-design.md` §2（判活四态）、§3（DSH 死证的两级读法：字段名、落点、正常集出处）、§4（复用四态表：RESUMABLE 行 + DEAD 必须有结束记录）。
- `docs/plugin-reload-2026-12-09.md:68`：冒烟项「复用三态」注明 #224 起是四态，并给出复现手法（kill 一单再重派）。
- `changelog.d/224.md`。

## 6. 已知上限（有意留的）

- 正常收尾白名单是**复制**的（`lib/dispatch.js:stopReasonText` 的真源）。`dispatch.js` 新增收尾原因时这一层不会自动跟上 —— 那会让新原因被当「中断式」，保守方向（宁可判可续跑也不判死），不会造成双写者。要收敛成单一真源得先给 `dispatch.js` 拆出无依赖的 `stop-reason.js`，不在本单写域里。
- 只读 DSH 执行器的日志；CLI 执行器没有等价日志，仍靠 gone 墓碑判死（本来就区分不了中断，本单不放宽）。
- 日志读的是「已落盘的完整行」：正在写的那一帧解不出就跳过，最后一轮只在写一半时会被读成「开轮没收尾」→ RESUMABLE（保守，仍不误杀）。
