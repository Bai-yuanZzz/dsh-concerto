# #224 派单判死：区分「结算式结束」与「中断式结束」（RESUMABLE）

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。

- 行号口径：全部按 main `98394ee` 现取（#250 重取了一遍；本文件写作时用的是副本树，合并后整体位移）。
- 测试：`npm test` → **725 pass / 0 fail**（`duration_ms: 147848.98`）；`test/concerto-dispatch-reuse.test.mjs` 单文件 18/18。
- 跑测试前备份 `~/.dsh/coordinate/marks.json`（SHA256 `5734A9B6…AF07`），跑后哈希一致，未污染生产台账。

## 1. 根源（改机制，不在症状处加特判）

宿主重启 / 429 / 停摆打断的会话，DSH 执行器的 `liveness()` 返回 `dead`（进程目录里没它了），旧代码把 `dead` 一律当「判死」：
`lib/concerto-writer.js` 换绑 + `lib/concerto-dispatch-run.js` 落结算墓碑。于是**一个还能续跑的会话被永久作废**，派单白开一个新写者。

让这个洞存在的机制是：**「没在跑」被当成了「已收尾」**。判活只有一维证据（运行集 / 心跳），而 DSH 写着自己的会话日志，日志里**结束记录的形状**（`turn/end` 的原因）本来就区分了这两种情况 —— 只是没人读。

修法：`dead` 之后再加一级证据 —— 读会话日志的最后一轮怎么结束的。

## 2. 改动

### 2.1 证据层：`lib/session-classify.js`

| 位置 | 内容 |
|---|---|
| `lib/session-classify.js:246` | `DSH_SESSION_FILE = 'session.v4.jsonl.zstd'`（宿主真文件名，不是推断） |
| `lib/session-classify.js:238` | `dshSessionsRoot()` = `<DSH_HOME 或 ~/.dsh>/sessions`（与 `lib/concerto-director.js` 同口径，测试据此指到临时目录） |
| `lib/session-classify.js:260` | `decodeSessionLog()`：整份先解；解不开（崩溃现场留下半帧 / `Z_BUF_ERROR`）就按帧头逐帧解、丢掉写坏的尾帧 |
| `lib/session-classify.js:318` | `readSessionEnd(childId, opts)`：取最后一条 `turn/start` / `turn/end`，判「最后一次收尾是否落在最后一次开轮之后」+「收尾原因是否属正常集」 |
| `lib/session-classify.js:382` / `:405-410` | `classify()` 在 `exec==='dead' && executorName==='dsh'` 分支窄化：结算式 → `dead`；中断式 → `resumable`；读不出（日志缺失 / 解压失败 / 没有开轮）→ `unknown` |

- 正常收尾集**只有一处出处**：`lib/dispatch.js` 的 `stopReasonText`。`lib/session-classify.js:48` 直接 `import { stopReasonText } from './dispatch.js'`，不另抄一份；`dispatch.js` 零 import（`grep -c '^import ' lib/dispatch.js` = 0），不成环。
- 缺失不是死亡证据：日志找不到 → `unknown`，不猜。
- CLI 执行器的 gone 直通 `dead` 不变（那是写者自己写的显式墓碑，不是「消失了所以死了」）。

### 2.2 判决层：`lib/concerto-dispatch-decide.js`

- `:128` `REUSE_STATES` 加 `RESUMABLE`；`:131` `reuseStateOf()` 认 `resumable`。
- `:197` `decideReuse()`：RESUMABLE ⇒ `action:'reuse'`（续跑原会话），理由写「没在跑但没结算，唤醒它续跑；换绑等于白白扔掉一个还在的会话」。
- `:158` `missingEvidence()`：「执行器说 dead 但结束记录读不出」给专门的 E2 文案（缺的是结束记录本身，不是「父目录里找不到它」）。
- `:282` `occupiesSlot()`：只有 DEAD 释放名额，RESUMABLE 照占（没结算的单还在飞）。

### 2.3 写权层：`lib/concerto-writer.js:118`

换绑闸从两档变三档：LIVE → `CHILD_CONFLICT`；**RESUMABLE → `CHILD_RESUMABLE`**（没结算的会话不许被新会话顶掉）；UNKNOWN → `CHILD_LIVENESS_UNKNOWN`。

### 2.4 回执与出口

- `lib/concerto-dispatch-run.js:322` 挂 `plan.resume = {state, from, reason}`，`:210`（投递失败但回查可续）与 `:269`（成功）都带上。
- `lib/tools-concerto-dispatch.js:197` 措辞三档：`续跑原会话（上次被中断，未结算，串行追加）` —— 不把 RESUMABLE 说成「复用活会话」，也不说成「新建」。
- `lib/tools-concerto-set.js:286` 的 `CHILD_RESUMABLE` 出口也指到 dispatch 续跑，不再劝人 `cancel`（cancel 会作废可续跑的会话）。
- `isLive` 现在同时代表 LIVE 与 RESUMABLE（两者都投给原会话）。

### 2.5 墓碑

RESUMABLE 既不 `unmarkChild`、也不 `appendSettledTombstone`。落墓碑 = 该会话永久不可复用（#175 只增不减通道），只在**真换绑**时落。

## 3. 测试

`test/concerto-dispatch-reuse.test.mjs`（`fakeExec` 加 `kind` 参数；`writeSessionLog()` `:459`、`writeCrashedSessionLog()` `:470`、`withDshHome()` `:479` 造临时 `DSH_HOME` 与真 zstd 会话日志）：

- `:491` 只有 `turn/start`（宿主重启打断）→ RESUMABLE：续跑原会话、`mode:'reuse'`、`resume.state` 自报、**不落墓碑、登记还在**。
- `:521` 尾帧被写坏（崩溃现场）→ 仍按已完整帧判 RESUMABLE，不降 UNKNOWN。
- `:541` 正常 `turn/end` → DEAD：换绑 + `operator:'auto:dead'` + 墓碑落地（既有自愈能力不退化）。
- `:572` 日志读不出（残缺/找不到）→ `CHILD_LIVENESS_UNKNOWN` 拒派、写权不动，理由写明「缺 E2」。

`test/dispatch-live-writers.test.mjs`：`:66` 新增 `withSettledSession()` —— #224 之后 DSH 的 DEAD 需要真会话日志才成立，两句「可证 DEAD 的尸体」夹具（`:104`、`:201`）必须带上，否则降 UNKNOWN 占名额。这不是放宽断言，是夹具跟着证据口径改。

`lib/session-classify.js:637-665`：模块自检加 DSH 日志段（`sessionRoot` 注入），钉住 `interrupted → resumable` / `error → resumable` / `settled → dead` / 无日志 → `unknown` / 别的执行器 dead 直通。

## 4. 反证（实测）

把 `lib/concerto-dispatch-decide.js:197` 的 RESUMABLE 分支改成 `if (false && state === REUSE_STATES.RESUMABLE)`，只跑该文件（**带 `--import` 走测试夹具**，不裸跑 `node --test`）：

```
node --import ./test/helpers/coordinate-home.mjs --test test/concerto-dispatch-reuse.test.mjs
✖ #224 最后一轮没收尾（宿主重启打断）→ RESUMABLE：续跑原会话，不换绑、不落墓碑
  AssertionError [ERR_ASSERTION]: {"ok":false,"code":"CHILD_LIVENESS_UNKNOWN","reason":"老会话 cs-224-resume-1 判不出死活：缺 E1（运行集与新鲜心跳里都没有它）；缺 E2（父会话目录里找不到它，gone 区也没有它的结束记录）…"}
✖ #224 尾帧被写坏（崩溃现场）→ 仍按已完整帧判 RESUMABLE，不降 UNKNOWN
  AssertionError [ERR_ASSERTION]: 坏尾不许把可续跑的会话判成读不出：{"ok":false,"code":"CHILD_LIVENESS_UNKNOWN",…}
ℹ fail 2
```

`git checkout -- lib/concerto-dispatch-decide.js` 恢复后同命令 **18/18 绿**。

## 5. 文档

- `docs/state-machine-design.md:29`（§3 判活四态）、`:42`（§3 的 DSH 死证读法：真字段、落点、正常集出处）、`:65`（§4 复用四态表：RESUMABLE 行 + DEAD 必须有结束记录）。
- `docs/plugin-reload-2026-12-09.md:69`：冒烟项注明 #224 起是四态，并给出复现手法（kill 一单再重派）。
- `changelog.d/224.md`。

## 6. 已知上限（有意留的）

- 正常收尾集直接复用 `lib/dispatch.js` 的 `stopReasonText`（`lib/session-classify.js:48` import）。上限：那段真源将来搬家/改名时这个 import 会立刻断（加载期就红），比复制白名单静默漂移好，但也就意味着那一层不能反向 import 本层。
- 只读 DSH 执行器的日志；CLI 执行器没有等价日志，仍靠 gone 墓碑判死（本来就区分不了中断，本单不放宽）。
- 日志读的是「已落盘的完整帧」：尾帧写坏时丢掉它、按完整帧判（用例 ②）；最后一轮正写一半会被读成「开轮没收尾」→ RESUMABLE（保守，宁可续跑也不误杀）。
