# #195 bot 绑定是不是「写者位唯一领取点」的例外

> 行号按 main `f95ed58` 取（本单只改 `docs/collaboration.md:149`/`:157` 的文字，行数不变，两棵树行号一致）。

结论：**是例外，走路线 B**（保留直连 `bindExisting`，把「唯一领取口」的说法改准）。判据不是猜的，是这次在真机上跑出来的。

## 1. 现象

`docs/collaboration.md` 写「写者位只有一个领取点 `claimWriter`」，但 bot 绑定是第四条直连
`bindExisting` 的路径：`lib/concerto-scheduler.js` 的 `bind` → `lib/index.js` 接的 `dispatch.bindExisting`
→ `bindExisting`。它不过 `claimWriter`、不判活、不留 `rebind`。撞上活写者仍由
`lib/concerto-dispatch-bind.js` 的 `CHILD_CONFLICT` 兜住，所以双写者没有重演，但文案说过头了。

（原单引用的 `docs/collaboration.md:105` 已漂移：那行现在是标签章节。实际句子在 `:149`，本次改的就是它。）

## 2. 判定：三态判不出来

### 2.1 实测：assignment 的 sessionId 在 DSH 会话空间里（是根会话，没有父会话）

读本机 BotHarness 库（只读）+ 最新一条真实 assignment：

```
$ node .coordinate/tmp/probe195b.mjs
LATEST ASSIGNMENTS:
{"sid":"botharness-0b4e721e-555d-411b-8dab-8182ba1417af","bot":"bot-63d2a0…","archived_at":"2026-11-21T10:35:43.254Z",…}
IN DSH SESSIONS: C:\Users\White\.dsh\sessions\--C-Users-White-.dsh--\botharness-0b4e721e-…\session.v4.jsonl.zstd
readSessionEnd: {"kind":"settled","why":"turn/end 正常收尾（completed，seq 1063）"}
```

会话日志第一行（真实内容）：

```json
{"type":"session","version":4,"id":"botharness-0b4e721e-…","cwd":"C:\\Users\\White\\.dsh","isSeeded":false,"delegationDepth":0,"agentPreset":"deepseekbot"}
```

`delegationDepth:0` = **根会话**，不是任何 DSH 会话的子会话；日志头没有父会话字段。

### 2.2 实测：拿 bot 绑定现场的参数跑 `classify()`，恒 `unknown`

bot 绑定的现场是「只有 sessionId」：`lib/tools-concerto-bind.js` 只传 `{id, repoDir}`，
`lib/concerto-scheduler.js` 的 `bind` 透传 `issue?.parentId`（undefined）→ `bindExisting` 的 `parentId` 为空。
用插件自己的 `makeDshExecutor`（没有宿主 ctx，等价于「本进程运行集里没有这个 agent」）+ 真实的 `classify()`：

```
classify verdict: unknown code: ""
evidence.inputs: {"childId":"botharness-0b4e…","parentId":"","executor":"dsh","exec":"unknown",
 "typed":false,"e1":{"fresh":0,...},"gone":{"entries":0,...},"end":null,...}
```

对照实验：给它一个「列得到这个会话的父会话」，同一份日志立刻判出死证：

```
classify verdict (with a parent that lists it): dead
evidence.inputs: {...,"exec":"dead",...,"end":{"kind":"settled","why":"turn/end 正常收尾（completed，seq 1063）",...}}
```

死证路径的唯一来源是 `lib/executor.js` 的 `liveness`：`agents.get(key)` → alive；否则
**必须有 `opts.parentId` 且 `subagents.listDescendants(parentId)` 里列得到它** → dead；两者都拿不到 →
`unknown`（`lib/executor.js`，`if (!parentText || typeof subagents.listDescendants !== "function") return "unknown";`）。
DSH 也不写 E1 心跳（心跳只有 CLI 执行器写），所以 bot 路径没有任何替补证据。

**判定**：LIVE 只在「该会话此刻恰好挂在本进程运行集」时可能成立（无法从插件进程外证实），
DEAD / RESUMABLE 结构性不可达 —— 一个根会话永远不会出现在任何父会话的 descendant 列表里。
三态判不出来 ⇒ 按施工单走路线 B。

## 3. 为什么不是路线 A

接进 `claimWriter` 也不会更安全，只会更死：`claimWriter` 只在**换绑**时调 `classify`，
判不出就是 `CHILD_LIVENESS_UNKNOWN`（`lib/concerto-writer.js` 的 `decideReuse` 分支）——
每次重绑一个已经结束的 assignment 都会被永久拒掉，需要人工 `rebind=true` 才能过。
换来的是「判据看起来统一」，实际把 bot 重绑从「能用」变成「每次都要人工」。
要真判得出，得先有「assignment → 父会话」的映射，而这东西 BotHarness 的 assignment 行里没有
（只读列：session_id / bot_slug / title / activity / stop_state / workspace_id，无 parent）。

## 4. 改了什么

- `docs/collaboration.md:149`：`写者位只有一个领取点` → `**派单与换绑**的唯一领取点是 claimWriter`，
  并点名「bot 绑定是判据更弱的例外」；`:157` 行尾补例外段（根会话、无父会话死证、由 `CHILD_CONFLICT` 兜底、
  不判活不留 `rebind`）。**全文件行数不变（287 行）**，`docs/issue-188-tails-report.md`、`docs/issue-187-review-sandbox-facts.md`、
  `lib/index-child-end.js:205` 里那批 `collaboration.md:NNN` 引用不漂。
- `lib/concerto-writer.js:1`：头部从「唯一领取点」改成「**派单与换绑**的唯一领取点（bot 绑定是例外）」。
- `lib/concerto-scheduler.js` 的 `bind`：注释写明**此处不判活、不留 rebind** 及理由；
  代码不动（本来就直连 `bindExisting`，回执原样返回）。
- `test/concerto-scheduler.test.mjs`：新增用例钉住这条路径（此前该路径一条测试都没有）——
  `CHILD_CONFLICT` 原样透传、入参不带 `rebind`/`force`，并用源码断言钉死「scheduler 里不许出现 `claimWriter`」
  （谁若改走路线 A，必须同时改文档口径与这条用例）。

## 5. 遗留

- 例外只在「判不出」的意义上成立：若将来 BotHarness 在 assignment 行里给出父会话（或 DSH 给出根会话的
  结束记录读口），这条路径可以重判一次，届时走路线 A。
- `classify()` 的 `resumable` 判定对 bot 会话同样不可达（同一原因）；不额外补洞。
