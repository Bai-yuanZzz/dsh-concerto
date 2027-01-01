# MCP 多 Agent 通信 · 方案（独立外部程序 hub）

> 状态：**方向稿 v5（已并入三项拍板与联网/本机核实结论），待过目，未开工**。2026-12-24。v1–v4 作废。
> 用户口径（m52539）：**最终形态是一个独立的外部应用程序**，不依赖 DSH。先做「DSH → 其他 Agent」，再考虑「其他 Agent → DSH」（下一个大阶段）。借这个外部程序打破 **Gemini 桌面端**在 A2A 跨会话上的限制。

## 一、形态

**concerto-hub：一个独立常驻的外部程序**（自带进程、自己的工作目录），不 import DSH 代码、不依赖 DSH 运行。

- 对外：一个 MCP server 端点（stdio / 本地 HTTP，供任意 Agent 当 MCP 客户端连）+ 预留的 A2A 端点（Agent Card / SendMessage，跨机与 Gemini 桌面端对接的入口）。
- 对内：会话目录（持久/一次性、能力、地址、resume 句柄）+ 信箱 + 「唤醒器」。
- 适配器（adapter）是可插拔的：每个 Agent 一家，负责「起会话 / 投消息 / 判活 / resume」。
- DSH 只是其中一家 adapter + 一个客户端，不是底座。

```
DSH（阶段1：客户端） ──MCP──▶  concerto-hub（独立外部程序）
                                 │  会话目录 + 信箱 + 唤醒器
                                 │  A2A 端点（预留）
          ┌──────────────────────┼──────────────────────────┐
   claude adapter          codex adapter            gemini-desktop adapter
   (CLI resume)            (codex-reply / CLI)      (桌面端会话桥，打破其 A2A 限制)
                                 │
                    （阶段2）DSH adapter：经 DSH 插件暴露的本地 MCP 端点
                    调 promptSession / sendMessage 唤醒 DSH 会话
```

- 阶段 1「DSH → 其他 Agent」：DSH 插件（或 DSH 里任意 Agent）把 hub 当 MCP server 连上，通过 hub 起/唤醒其他 Agent 的持久会话。
- 阶段 2「其他 Agent → DSH」：其他 Agent 经 hub 唤 DSH 的会话。DSH 会话在宿主进程里，hub 摸不到 `subagents`，所以 DSH 侧需要插件开一个本地 MCP 端点（只监听回环）把 `promptSession` / `subagents.sendMessage` 暴露给 hub——这是阶段 2 才做的一段。
- Gemini 桌面端：它没有给外部程序留会话接入的口子，hub 的 `gemini-desktop adapter` 负责把它「代理」成一个可寻址的持久会话（具体手段待核实，不在本文拍板），对外则用标准 A2A/MCP 接口，不再受它自身的跨会话限制。

## 二、会话模型（持久为主，一次性可选）

| 模式 | 谁持有会话 | 唤醒方式 |
| --- | --- | --- |
| `persistent` | 各家 Agent 自己的会话存储（hub 只记地址/resume 句柄） | adapter 的 `resume/send`；对外仍是同一个 address |
| `one_shot` | 无 | adapter 起一次进程，结果落回执 |

- 地址：`agent://<host>/<workspace>/<sid>`，host 本机为 localhost，跨机为域名/节点名（为 A2A 预留）。
- 判活：adapter 自己给（进程表/句柄探测）；判不了的是 `unknown`，不唤醒只落信箱。**hub 不维护「永远在线」假象**。
- 投递：先落信箱（幂等键去重），再按判活敲门铃（只发短口令，正文留在信箱）；回执把 `queued`（信已落盘）与 `awakened`（对方真被跑起来）分开报，唤醒失败给 `wakeError` + 信箱位置。

## 三、hub 的 MCP 工具（最小一组）

| 工具 | 作用 |
| --- | --- |
| `session_list` / `session_resolve` | 列出/精确解析会话（含 mode、kind、真实判活状态） |
| `session_spawn` | 按 `kind` 调对应 adapter 起会话；`persistent` 落登记返回 address |
| `session_send` | 落信箱 + 按判活唤醒；带 `idempotencyKey` |
| `session_inbox` | 读自己信箱（`to` 由 hub 按连接主体注入，不接调用方传参） |
| `session_status` / `session_close` | 查状态 / 关会话 |

上表是 hub 自己的**会话**面。自 #420 起 `tools/list` = 这 7 件 + `lib/ops.js` 的 `OPS` 全表（条数以 `OPS` 表为准，与 stdio 面
`lib/mcp.js` 由同一份 `OPS` 派生，不再各写一份工具面）；`tools/call` **先查会话 7 件、未命中才落 OPS 面**，
将来 OPS 里出现同名 op 也顶不掉会话工具。逐 op 在无宿主时的降级面见 §九。

## 四、阶段

1. **本机 hub + 一家外部 Agent 打通**（阶段 1 起点）：独立 hub 进程 + `claude`（或 `codex`）adapter，能起持久会话、经 MCP 发消息并唤醒它拿到回复；DSH 侧通过 MCP 连它。
2. **第二家 adapter + one_shot**：同类接口复用；一次性会话跑完落结果。
3. **Gemini 桌面端 adapter**：先核实它能用什么入口（扩展/窗口控制/本地服务），把它变成可寻址会话；这是外部程序形态的核心目标。
4. **A2A 端点**：对外发布 Agent Card + SendMessage，跨机/跨应用；先只跑本机回环。
5. **阶段 2：其他 Agent → DSH**：DSH 插件开本地 MCP 端点把会话唤醒暴露给 hub。

## 五、隐患反思（根源 vs 表面）

| # | 隐患 | 根源收口 | 可断言验收 |
| --- | --- | --- | --- |
| 1 | 身份伪造（客户端自报 from/to） | 身份按连接凭证/会话头判，入参同名键拒；`session_inbox` 无 `to` 参数 | 伪造 `to:"director"` 被拒；落账记真实主体 |
| 2 | 重复唤醒/重复投递 | `idempotencyKey` 持久去重；adapter 侧 resume 用稳定会话 id | 同 key 发两次只 1 封信、1 次唤醒 |
| 3 | 已死会话仍 send | 唤醒前 adapter 实判；unknown 不唤醒只落信箱 | dead/unknown → `awakened:false`，adapter.send 未被调 |
| 4 | hub 越界起进程/写目录 | 工作区白名单（路径 resolve+normalize+分隔符比较）；adapter 命令固定白名单、argv 不拼 shell | 越界路径被拒且零副作用 |
| 5 | 回执把落信箱报成已唤醒（#389） | `queued` 与 `awakened` 分开报，`awakened` 只认适配器回的 `delivered:"started"`；只入队必带 `queuedOnly:true` + `wakeError.code` | codex 只入队时回执 `awakened:false`/`queuedOnly:true`/`NO_DRAINER`，且 `--message` 里没有正文 |
| 6 | 独立程序与 Agent 会话句柄脱钩（重启后找不到） | 登记只做索引，真相在各家会话存储；adapter 重启后按 address 重新解析 | 重启 hub 后同一 address 仍能 send 到原会话 |
| 7 | 多客户端/Gemini 桌面端并发写同一会话 | 每个 address 单写者租约 + epoch，旧连接写入被拒 | 旧 epoch 写入 `STALE_CONNECTION` |
| 8 | 桌面端适配器脆弱（窗口/状态变化） | 适配器把「唤起失败」当正常结果返回，不重试到死；可观测状态 | 桌面端没开时 spawn/resume 返回明确失败码，不报成功 |

## 六、已拍板（m52552）

1. 形态：**Node 常驻进程 + 本地 HTTP**（MCP streamable http），存储先用文件（会话目录 + 信箱 JSON），不引入 SQLite。
2. 阶段 1 先接 **codex** adapter。
3. Gemini 桌面端入口：先联网查，再只读核实本机安装目录。结论见下节。

## 七、核实结论（2026-12-24，只读，未起任何进程）

### codex（本机 `codex-cli 0.178.0-alpha.5`，`C:/Users/White/AppData/Local/OpenAI/Codex/bin/45e19b7046936a1c/codex.exe`）

两条现成入口，持久会话优先用前者：

- **`codex app-server`（experimental，JSON-RPC）**：长连接上 `thread/start`、`thread/resume {threadId}`、`thread/list`、`thread/read`、`turn/start {threadId, input}`、`turn/steer {threadId, expectedTurnId, input}`、`turn/interrupt`。另有 `app-server daemon start|stop|proxy|version`（本机控制 socket，`proxy` 可透传 stdio）与 `remote-control start|pair`。协议 schema 可用 `codex app-server generate-json-schema --out DIR` 现生成。**adapter 走它**：hub 起一个常驻 app-server 子进程，会话即 `threadId`，重启后 `thread/resume` 重挂，不必每次拉起 CLI。
- **`codex exec resume <SESSION_ID> [PROMPT]`**（或 `--last`，prompt 可从 stdin 读）：一次性补发，转录落在 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`。作为 one_shot / 兜底路径。
- 该版本顶层已无 `mcp-server` 子命令（只有 `mcp` 管理外部 MCP server），别依赖旧文档里的 `codex-reply`。

### Gemini 桌面端（本机 `Gemini 1.29.3`，`C:/Users/White/AppData/Local/Google/Gemini/app-1.29.3/`）

- 形态：Electron 壳 `Gemini.exe` + 常驻 `GeminiConnector.exe`（1.8.0）。`GeminiConnector` 监听命名管道 `\\\\.\\pipe\\Google.Gemini.Connector`，日志显示它向 `robinfrontend-pa.googleapis.com:443` 注册设备，管道协议只有 `LIST_FOLDERS / MOUNT_FOLDER / DETACH_FOLDER / ATTACH_FOLDER / UNMOUNT_FOLDER / SET_ALLOW_FOLDER_SEARCH` 这类云侧「连接文件夹」操作——**云端任务的设备连接器，不是本地会话接口**。本机 OS 沙箱不可用（要求 Win11 24H2 + 2026-08 更新），日志自报本地任务执行与 connected folders 已禁用。
- `app.asar` 检索 `mcp` 命中 0 次；`a2a` 3 次全是 TTS 配置（`beyond-a2a-recognizer`，语音识别端点），与 Agent2Agent 无关；DevTools 只藏在 dev 菜单，运行进程没有 `DevToolsActivePort`。
- 联网对照：Gemini 消费版（`gemini.google.com` / 桌面应用）没有可安装自定义 MCP server 的官方入口，只有 Gemini Enterprise 支持自定义 MCP 连接器与托管 A2A（[Google 支持社区](https://support.google.com/gemini/thread/438486321/is-the-apps-integration-is-present-in-the-gemini-for-me-to-integrate-my-custom-mcp-on-gemini-app?hl=en#1)、[Google Developers Blog A2A](https://developers.googleblog.com/en/search/?tag=Agent2Agent%20(A2A)#1)）；社区的 `gemini-app-mcp`、`gemini-desktop-mcp` 都是外部用 Windows UI Automation 或 CDP 驱动桌面窗口（[gemini-app-mcp](https://github.com/Hansel-vlnt/gemini-app-mcp#1)、[gemini-desktop-mcp](https://github.com/pikakolendo02/gemini-desktop-mcp#1)）。
- 结论：**Gemini 桌面端本身没给外部程序留本地会话接口**。hub 要「唤醒它的会话」只能走窗口层：
  - A. Windows UI Automation 驱动 `Gemini.exe` 窗口（找窗口/输入框/发送键，读回复文本）：最通用，也最脆。
  - B. CDP 附加：要它带调试端口启动，当前没有，也不替用户改启动参数。
  - C. 连接器管道：内部协议且走云账号，不是会话通道，不做。
  - 建议按 A 做 `gemini-desktop` adapter 最小骨架（只做 spawn/send/status 三件事，失败明确返回），套在隐患 #8「失败即 `awakened:false`」契约下。**是否按 A 走，等用户一句话。**

日期：2026-12-24

## 八、Codex 接入（as MCP 客户端，2026-12-25，本机实测口径）

Codex 桌面端既能当 **hub 的客户端**（连 MCP 端点、读自己信箱），也能**被 hub 当会话**（codex adapter 经 `codex queue` / `app-server thread/read`）。两侧各自配一次。

### 8.1 起 hub

```bash
node scripts/concerto-hub.mjs \
  --dir ~/.concerto/hub \
  --host 127.0.0.1 --port 18777 \
  --workspace <允许 agent 操作的工作区> \
  --client <CONCERTO_HUB_TOKEN>:codex \
  --codex-agent codex
```

- `--client <token>:<principal>`：Bearer token → 主体，可重复。**token 换成自己生成的随机串**，别写进版本库。
  上面这条把 codex 这个客户端登记成主体 `codex`，因此它 `session_inbox` 读到的正是发给它的信。
- `--codex-agent codex`：codex 会话的**收件方**（信落谁的信箱），不是登记方（#350）。启动日志会打一行
  `concerto-hub listening on http://127.0.0.1:18777/mcp；codex 会话收件方：codex`。
- `--codex-bin <path>`：显式指定 `codex.exe`；不给则按 `CONCERTO_CODEX_BIN` → `PATH` → `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`（取 mtime 最新）发现（#349）。

### 8.2 让 Codex 连上（`~/.codex/config.toml`）

一条命令写（幂等：同值打印 `already configured` 且一个字节都不写；值不同只打印差异，`--force` 才覆盖）：

```bash
node scripts/concerto-codex-config.mjs --url http://127.0.0.1:18777/mcp --token-env CONCERTO_HUB_TOKEN
```

它写出来的就是下面这张表（`--dry` 先看差异；`--file` 换配置文件，缺省 `$CODEX_HOME/config.toml`）：

```toml
[mcp_servers.concerto]
url = "http://127.0.0.1:18777/mcp"
startup_timeout_sec = 30
default_tools_approval_mode = "auto"
bearer_token_env_var = "CONCERTO_HUB_TOKEN"
```

- 走 **streamable HTTP**（`url`），不是 stdio：hub 是独立常驻进程，Codex 只当客户端连。
- **token 走 `bearer_token_env_var`**（Codex 原生字段）：配置里只留环境变量名，token 值不落盘。
  本机实测 `codex mcp get concerto` 能读回它（`bearer_token_env_var: CONCERTO_HUB_TOKEN`）；
  旧手配写法 `[mcp_servers.concerto.http_headers] Authorization = "Bearer <TOKEN>"` 仍可用（`--token <值>` 就写这条），
  但那是明文落盘。两条口径别并存：换用环境变量后请把旧的字面 `Authorization` 行删掉（脚本不会替你删）。
- **拒写边界**：本工具只认 `[table] + k = v`。要写的表（及其祖先链）若被别的写法占住 —— 点号键、内联表、
  标量、`[[数组表]]`、字符串里的表头样式 —— 脚本一律 exit 1 且一个字节都不改，不会补一份同名表头把整份
  `config.toml` 写成重复定义。父表内联的 `http_headers = { Authorization = "Bearer …" }` 同样拒写：
  先手工删掉那行（或改成 `[mcp_servers.concerto.http_headers]` 表）再重跑 —— 工具不替你改内联表，
  也就不会把一条明文凭据静默留在盘上。
- `<CONCERTO_HUB_TOKEN>`（即该环境变量的值）必须与启动 hub 时 `--client` 的 token 一致；不一致会被 401 拒（token 不回显）。
- `default_tools_approval_mode` **单独不够**。本机实测：只在 server 级写 `auto` 时，Codex 侧调 `session_send` 仍被拦
  （`MCP tool call requires approval`，即便 `~/.codex/config.toml` 里 `approval_policy = "never"`）。
  真正打通的是运行时三件套 —— 日志出现 `mcp: concerto/session_send started`，hub 侧收到调用：

  ```bash
  codex -c 'approval_policy="on-request"' --approve-for-me -s workspace-write
  ```

  旗标名以 `codex --help` 为准（本机 codex-cli 0.180.0-alpha.5.1 实测有 `--approve-for-me`：
  「Route approval requests through automatic review using the workspace-write sandbox」；
  没有 `--approvals-reviewer`，写了会 `error: unexpected argument`）。
  脚本只写 server 级这个键并打印上面这行建议，**不动用户的全局 `approval_policy`**（那是用户级策略）。
- 写完重启 Codex 会话，`codex mcp list` 能看到 `concerto`。

### 8.3 非交互跑一轮（`codex exec`）

```bash
codex exec --approve-for-me "调 session_inbox 读出我的信，逐封摘要"
```

- **必须带 `--approve-for-me`**（本机 `codex exec --help` 实测有该 flag，不随小版本变）：它把 MCP 工具调用走 workspace-write 沙箱的自动批准；
  不带的话非交互会话在第一次工具调用就卡在批准环节。
- 为什么非带不可：桌面 GUI 里这个批准是**弹窗**（人点一下就过），`codex exec` 没有 GUI，弹窗没人点，
  于是第一次 MCP 工具调用直接被取消（`MCP tool call cancelled: interactive approval is unavailable in exec mode`）。
- 想让它只读不写、连沙箱都不要时，用 `--sandbox read-only`，别用 `--dangerously-bypass-approvals-and-sandbox`。
- `codex exec resume <SESSION_ID>` 用于补发一次性消息（`--last` 取最近会话）；持久会话的正文留在 `~/.codex/sessions/**/rollout-*.jsonl`。

### 8.4 发信与预期输出

从任意客户端（DSH 侧）先 `session_spawn` 一个 codex 会话（`kind:"codex"`, `workspace` 须在白名单内, `threadId` 必填），
再 `session_send`。发信分两步，回执也分开报（#389）：**信先落对方信箱**，**门铃只发短口令**——
`codex queue --message` 收到的是 `wakeTextFor(message)` 的固定短句 `[Concerto] 信箱唤醒`（**不含 `messageId`、不含正文**），
正文留在信箱里等对方 `session_inbox` 读走；整段正文灌进对方输入口既可能落错线程，也让「有来信」比信还长。

`queued`（信已落盘，恒真）与 `awakened`（对方**真被跑起来了**）是两件事：`awakened` 只在适配器明确回
`delivered:"started"` 时为真，否则是 `awakened:false` + `queuedOnly:true`，原因在 `wakeError.code`。
`node lib/concerto-hub.js` 会把下面几种形状都打出来：

- `session_send` 的参数名是 `address` / `text`：传 `session_id` 不会被认，会走成空地址（本机实测）。
- `session_spawn kind=codex mode=persistent` 缺 `threadId` 直接回 `THREAD_ID_REQUIRED`，不是起个空会话。

① 正常唤醒 —— `awakened:true`，连 `wakeError` 键都不出现：

```json
{
  "ok": true,
  "messageId": "m-...",
  "queued": true,
  "queuedOnly": false,
  "duplicate": false,
  "awakened": true,
  "sessionStatus": "idle",
  "mailbox": { "principal": "codex", "count": 1, "file": "<hub-dir>/mailboxes/codex.json" }
}
```

**`mailbox.principal` 必须是 `codex`，不是登记方**（发给 owner=dsh 登记的 codex 会话却落进 dsh 自己的信箱是 #350 的 bug）。
之后 Codex 侧 `session_inbox` 读到的就是这封。

② 只入队（codex 最常见的形状，也是 #389 修掉的谎报）—— `codex queue` 只把口令放进 thread 队列，
本机没有 drainer 去跑它，所以**信到了、人没醒**：`awakened:false` + `queuedOnly:true` + `NO_DRAINER`。

```json
{ "ok": true, "messageId": "m-2", "queued": true, "queuedOnly": true, "duplicate": false, "awakened": false, "wakeError": { "code": "NO_DRAINER", "reason": "信已入 codex 队列，但本机没有 drainer（daemon/queue 开跑）—— 入队不等于已唤醒" }, "sessionStatus": "idle", "mailbox": { "principal": "codex", "count": 1, "file": "<hub-dir>/mailboxes/codex.json" } }
```

③ 该不该再敲由账本定 —— 门铃账本随信箱落盘，按 `messageId` 记一行；重复投递先过 `planPoke` 的五道门
（先命中先返回），命中的码就是回执里的 `wakeError.code`：

| 码 | 什么时候出 | 调用方该做什么 |
| --- | --- | --- |
| `ALREADY_ACKED` | 这封信已被 `session_inbox` 读走（账本有 `ackedAt`） | 别重投；要内容直接读信箱 |
| `POKE_FAILED_OUT` | 门铃**连续**敲不开 5 次（`failCount` 满 5，账本置 `failedOut`） | 修适配器；修好后重投也不会敲，得清掉该 `messageId` 的账本项或换 `idempotencyKey` |
| `POKE_EXHAUSTED` | 已**真敲开** 4 次仍没人读（`pokeCount` 到 4，账本置 `exhausted`） | 人一直没来，再加码也没用；要重开预算得清掉该 `messageId` 的账本项或换 `idempotencyKey`（等于当新信重投） |
| `POKE_IN_FLIGHT` | 上一次敲门还在路上（认领了 `poking`，未超 90s TTL；**恰好** 90s 仍算在途，比较用 `<=`） | 等它回，不要并发重投同一封 |
| `POKE_COOLDOWN` | 距上次敲门未到档位冷却；成功与失败共用同一张表 | 等；`reason` 写明「距上次敲门 Nms，未到第 k 次之后的冷却 Mms」 |

**两条预算是分开的，按一条算就会算错**：`pokeCount`（真敲开的次数；`MAX_POKES=3` 不是「只敲 3 次」——
隔过冷却后第 4 次照样敲，敲完 `pokeCount=4` 才置 `exhausted`，之后才停）管「人一直不来」，
`failCount`（连续敲不开，上限 5 次）管「门铃一直坏」。敲不开**不**消耗 `pokeCount`，所以**没满 5 次**时
修好门铃这封信还能接着敲（冷却照旧等）；满 5 次就落到 `POKE_FAILED_OUT`，之后 `adapter.send` 根本不再被调，
得清掉该 `messageId` 的账本项或换 `idempotencyKey` 才能重来；反过来读到 `POKE_EXHAUSTED` 说明信一直没到
人手上，不是适配器的问题。`failCount` 数的是**连续**失败：成功一次即清零；`lastFailAt` 留作病史并充当失败
冷却的起点（与 `pokedAt` 取较晚者），只是**不参与 `failedOut` 判定**。

账本字段（写者只有 hub 自己；接入方读它是为了自查，不要手写）：

| 字段 | 谁在什么时候写 | 说明 |
| --- | --- | --- |
| `pokedAt` | 真敲开（适配器回 `delivered:"started"`）时 | 冷却起点之一 |
| `pokeCount` | 真敲开时 +1；失败**不动**它；`session_inbox` 读即 ack 时若还没有戳记也补一行 `pokeCount: 0` | 数「敲开了几次」，不是「试了几次」 |
| `ackedAt` | `session_inbox` 读走时（读即 ack） | 有它就不再响 |
| `exhausted` | `pokeCount` 到 4 时 | 报「戳够了」，别误读成适配器坏了 |
| `failCount` | 每次敲不开 +1；成功一次清零 | 数的是连续失败 |
| `lastFailAt` | 每次敲不开时 | 失败冷却的起点（与 `pokedAt` 取较晚者） |
| `lastError.code` | 敲不开时记当次码（`NO_DRAINER` / `AWAKEN_FAILED` / `CODEX_CMD_NOT_EXECUTABLE` …） | 回执发出去后只剩账本能回答「为什么敲不开」 |
| `failedOut` | `failCount` 到 5 时 | 报「门铃坏透」，别修错方向 |
| `poking` / `pokingAt` | 认领时写、结算时抹掉；超 90s 当作过期 | 防同一封信并发重敲 |

冷却档位按 `max(pokeCount,1)` 取：一次都没敲开过按第 1 档，之后 1→5min、2→15min、3→60min；
起点取 `pokedAt` 与 `lastFailAt` 的**较晚者**，所以失败之后同样要等冷却，不许对着坏门铃连敲。
这些数字都写死在 `lib/concerto-hub.js`（`MAX_POKES=3`、`MAX_POKE_FAILS=5`、`POKE_COOLDOWNS_MS`、
`POKE_INFLIGHT_TTL_MS=90s`），改代码时记得回来同步这一节。

④ 适配器发送失败 —— 信已落信箱，唤醒失败，诊断收进**嵌套** `wakeError`（有诊断时再带 `hint`）；
顶层的 `code`/`reason`/`hint` 已经不存在（#353：这三个键是 `fail()` 失败形状的名字，同层同名会被误读成投递失败）：

```json
{
  "ok": true,
  "messageId": "m-...",
  "queued": true,
  "queuedOnly": true,
  "duplicate": false,
  "awakened": false,
  "wakeError": { "code": "CODEX_CMD_NOT_EXECUTABLE", "reason": "codex.cmd 不是可执行文件（win32 脚本包装）", "hint": "改用 codex.exe 或 --codex-bin" },
  "sessionStatus": "idle",
  "mailbox": { "principal": "codex", "count": 1, "file": "<hub-dir>/mailboxes/codex.json" }
}
```

⑤ 判不活（`dead`/`unknown`）—— 根本不调 `adapter.send`，所以没有唤醒失败可报：回执只有 `awakened:false`，
原因去 `session_status` 的 `reason` 看。

```json
{ "ok": true, "messageId": "m-...", "queued": true, "queuedOnly": true, "duplicate": false, "awakened": false, "sessionStatus": "unknown", "mailbox": { "principal": "codex", "count": 1, "file": "<hub-dir>/mailboxes/codex.json" } }
```

**`ok:true` 只表示信已落信箱；`awakened:false` 不等于投递失败。** 判成败认 `ok`，判「对方收没收到」认 `session_inbox`；
`fail()` 的失败形状仍是平铺 `{ ok:false, code, reason }`，与成功回执不再撞名。

### 8.5 判活口径（易踩）

- `session_status` 的 `probe` 来自 `app-server thread/read`：`idle`（读到了）、`dead`（thread 不存在）、`unknown`（超时/读失败/命令起不来）。
  `unknown` 时 `session_status` 的回执带 `reason`（发信回执不带，见 8.4 形状③），别按「活着」处理 —— `dead`/`unknown` 都只落信箱、不调 `adapter.send`。
- win32 上 `.cmd/.bat/.ps1` 不是可执行文件：`--codex-bin`/`CONCERTO_CODEX_BIN` 指到脚本会被明确拒绝（`CODEX_CMD_NOT_EXECUTABLE`），
  请指向 `codex.exe`。

### 8.6 按工作区发现并登记（threadId 从落盘 rollout 来，#387）

`session_spawn` 的 `kind:"codex"` 需要 `threadId`（`THREAD_ID_REQUIRED`），以前只能人工去 app-server 现开线程。
其实每个 codex 会话都已落盘：

```
~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl
```

**首行**是 `session_meta`，其中 `payload.id` 就是 threadId、`payload.cwd` 是会话的工作区。于是「按工作区找会话再登记」不必猜：

- `lib/codex-session-discovery.js`：`discoverCodexThreads({ root, workspace, limit })` 递归扫 `rollout-*.jsonl`，**只读首行**（按 64KB 块读到换行为止，最多 1MB —— 首行带 `base_instructions` 时会很长，别按 64KB 截断）；
  坏行/非 `session_meta`/缺 `payload.id` 或 `payload.cwd` 的文件一律跳过；`cwd` 与目标工作区先 `resolve` 再比（win32 折大小写，尾斜杠等价），结果按文件 mtime 新→旧。
  `pickCodexThread(...)` 取最新一条，没有则 `null`。`root` 缺省 `$CODEX_HOME/sessions`（无 `CODEX_HOME` 即 `~/.codex/sessions`）。
- `scripts/concerto-hub-codex-register.mjs`：发现 + 登记一条命令，走 hub 的 MCP `initialize → session_spawn`。

```bash
# 只看会登记谁：不发任何网络请求
node scripts/concerto-hub-codex-register.mjs --workspace <工作区> --dry

# 真登记（token 只从环境变量读，不写文件、不进日志）
CONCERTO_HUB_TOKEN=<token> node scripts/concerto-hub-codex-register.mjs \
  --workspace <工作区> --hub-url http://127.0.0.1:<port>
```

`--dry` 的输出形状（本机 2026-12-28 实测，`<工作区>` 为仓库根）：

```
将登记 threadId=01a2bb29-7d26-77e3-aa16-75160acc0bd1
  workspace=D:\DSH\dsh-agent-team-autonomy
  rollout=C:\Users\White\.codex\sessions\2026\12\28\rollout-2026-12-28T13-39-48-01a2bb29-...-bd1.jsonl
  同工作区命中 6 条，取 mtime 最新一条；--dry 不发请求
```

真登记的输出（同机 hub + 该脚本，全程本机 HTTP）：

```
已登记 threadId=01a2bb29-7d26-77e3-aa16-75160acc0bd1
  address=agent://localhost/dsh-agent-team-autonomy/57183755-77c0-4d2a-be6f-81fcecabeb1a
  kind=codex mode=persistent agent=codex
  workspace=D:\DSH\dsh-agent-team-autonomy
```

- `address` 的第三段是 hub 生成的会话 id（每次登记都不同），**不是** threadId：向它 `session_send` 才是投信，
  `agent` 是 hub 侧 `--codex-agent` 决定的收件方（缺省 `codex`，信落 `mailboxes/codex.json`）。
- 显式给 `--thread <id>` 可跳过发现（该 thread 没有落盘文件、或在别的工作区用过时）；`--root` 可换 sessions 根（夹具/多 profile）。
- 只做登记，不做会话复活、不解析 rollout 后续行；同工作区命中多条的取舍口径就是 mtime 最新 —— 要别的口径请显式 `--thread`。

## 九、无宿主降级面（MCP 侧）

#420 把 `OPS` 全表挂上了 hub 的 `/mcp`：Codex 侧 `tools/list` 从 7 条变成 7 + `OPS` 全表（条数以 `lib/ops.js`
的 `OPS` 表为准，别写字面数），调 `code_op` 那批 op 不再回
「未知工具」。OPS 面由 `createHeadlessRun(workspaceRoot)`（`lib/mcp.js`）承接 —— 与 stdio 面同一个 run，`args.work`
相对 hub 的 workspace 根解析（同 stdio 面的 `resolve(root, String(args.work))` 口径）；`work` 落在未授权目录时回
`WORKSPACE_NOT_ALLOWED`，`args` 不是对象时回 `INVALID_ARGUMENTS`。

下表是**实测**：`test/concerto-hub.test.mjs` 的「#420 无宿主降级面」逐条经真 HTTP 面（`tools/call`）调一遍，
与本表逐行比对（期望值在 `test/fixtures/ops-no-host.mjs`，表与测试同一份）—— 改表不改测试（或反之）会红。
口径：空工作区 + 各 op 的最小合规参数，记 `ok` 与机器码 `code`（没有码记 `—`）。
`source` 记结论从哪来（#470）：`precheck` = 执行前就被 `lib/ops.js` 的能力闸拦下（`NEEDS × provides`，
`data.source:'precheck'`）；`—` = 没被闸拦（op 自己跑完，或原路业务失败）。
`needs` 列取自 `lib/capabilities.js` 的 `NEEDS`（`—` = 零需求）。

| op | ok | code | source | needs | 是否依赖宿主 |
| --- | --- | --- | --- | --- | --- |
| `submit` | fail | `HOST_DEPS_MISSING` | precheck | `host.concerto`、`git.write` | **是**：宿主注入的 `ensureConcerto`（git 闸 + 建副本）；起会话还另需执行器 |
| `dispatch` | fail | `HOST_DEPS_MISSING` | precheck | `host.concerto`、`host.subagents`、`git.write` | **是**：同 `submit`，另需子会话执行器（subagents） |
| `pending` | ok | `—` | — | — | 否（本地台账/文件，不依赖宿主） |
| `merge` | fail | `NO_ISSUE` | — | `git.write` | 否（本地台账/文件）；`git.write` 走实测（A4-3），本机有 git 即过闸、空工作区落业务失败 `NO_ISSUE`；无 git 的机器仍 `CAPS_MISSING`/precheck |
| `mergeStatus` | fail | `NO_ISSUE` | — | — | 否（本地台账/文件，不依赖宿主） |
| `cancel` | fail | `HOST_DEPS_MISSING` | precheck | `host.cancel` | **是**：宿主 runtime 的 `cancelIssue`（打断该单的子会话） |
| `issues` | ok | `—` | — | — | 否（本地台账/文件，不依赖宿主） |
| `jobs` | ok | `—` | — | — | 否（`runtime/jobs/` 下的派发记录，纯本地文件，不依赖宿主） |
| `plan` | ok | `—` | — | — | 否（本地台账/文件，不依赖宿主） |
| `set` | ok | `—` | — | — | 否（本地台账/文件，不依赖宿主） |
| `unmark` | fail | `—` | — | — | 否（本地台账/文件，不依赖宿主） |
| `regress` | ok | `—` | — | — | 否（本地台账/文件，不依赖宿主） |
| `promote` | fail | `NOT_CANDIDATE` | — | — | 否（本地台账/文件，不依赖宿主） |
| `repos` | ok | `—` | — | — | 否（本地台账/文件，不依赖宿主） |
| `messenger` | fail | `HOST_DEPS_MISSING` | precheck | `host.sessions` | **是**：宿主会话服务（落信箱 + 唤醒其它项目的会长；A4-1 补表后无宿主面由前置闸拦下） |
| `pr` | fail | `HOST_DEPS_MISSING` | precheck | `gh.cli`、`host.github`、`git.write`、`host.identity` | **是**：会话 GitHub 绑定（`loadSessionGithub`）+ `gh` CLI + `git.write` + 调用方会话身份 |
| `autoMerge` | fail | `HOST_DEPS_MISSING` | precheck | `gh.cli`、`host.github`、`host.identity` | **是**：同 `pr`，另需 GitHub 远端与合并队列 |
| `publish` | fail | `HOST_DEPS_MISSING` | precheck | `gh.cli`、`host.github`、`host.identity` | **是**：同 `pr` |
| `linkRemote` | fail | `HOST_DEPS_MISSING` | precheck | `host.github`、`host.identity` | **是**：会话 GitHub 绑定 + 调用方会话身份 |
| `rule` | fail | `HOST_DEPS_MISSING` | precheck | `host.concerto` | **是**：规则写入前的 `ensureConcerto`（#470 补表，`list`/`remove` 也随 op 一并前置拦下） |
| `watch` | fail | `HOST_DEPS_MISSING` | precheck | `host.watcher`、`host.github`、`host.identity` | **是**：会话 GitHub 绑定 + watcher（`ensureWatcher`/`runScan`）+ 调用方会话身份 |
| `authorize` | ok | `—` | — | — | 否（本地台账/文件，不依赖宿主） |
| `unauthorize` | ok | `—` | — | — | 否（本地台账/文件，不依赖宿主） |
| `openItems` | ok | `—` | — | — | 否（本地台账/文件，不依赖宿主） |
| `bindAssignments` | fail | `UNAVAILABLE` | — | — | **是**：botharness 调度适配器（agents 服务） |
| `openItemVerify` | fail | `USER_ONLY` | — | — | **是**：面板令牌只有 Concerto 面板页面拿得到 |
| `openItemClear` | fail | `USER_ONLY` | — | — | **是**：同 `openItemVerify` |
| `capabilities` | ok | `—` | — | — | 否（只读实测，本身不含宿主需求；hub 侧 `probes.sandbox` 仍如实记 false）|
| `seat` | ok | `—` | — | — | 否（本地席位文件 `<work>/.Concerto/hub/seats`，不依赖宿主）|
| `rotate` | fail | `HOST_DEPS_MISSING` | precheck | `host.sessions` | **是**：持租者换代（#490）需要宿主会话面（`ensureSession` / `promptSession`），无宿主面由前置闸拦下 |

读法：

- `precheck` = **前置能力闸**（#470，`lib/ops.js` 的 `capabilityGate`）：`NEEDS` 有键的 op（12 条：
  `submit` / `dispatch` / `cancel` / `merge` / `messenger` / `pr` / `autoMerge` / `publish` / `linkRemote` / `watch` / `rule` / `rotate`）
  在**执行前**按 `needs(op) × provides(kind)` 求交，缺任一键（含「判不了」）就直接拒，实现代码根本不跑；
  回执带 `data.source:'precheck'` 与 `data.code`。无宿主侧（hub / stdio）供给：声明类键（`host.*`）
  由 `headlessProvides()` 显式全判 false；有探针的键（`git.write` / `gh.cli` / `drainer`）由 `probeAll`
  实测（A4-3，#488，见下节；其中 `drainer` 不传 `sent`，恒落 `NO_DRAINER`「未注入消费证据 = 未实测」）。
  所以这 12 条里 needs 带 `host.*` 的在无宿主面上仍必被前置拦下
  （`HOST_DEPS_MISSING`）；只有 `git.write` 的 `merge` 在本机有 git 时过闸落到业务失败（空工作区
  `NO_ISSUE`），无 git 的机器仍是 `CAPS_MISSING`/precheck。
- `posthoc` 是**旧兜底**（`lib/mcp.js` 的 `createHeadlessRun`）：工具实现里抛的 `TypeError`（`is not a function`）
  被 op 层兜成 `ok:false` 之后按错误文本补 `HOST_DEPS_MISSING`，标 `data.source:'posthoc'`。只给 `NEEDS`
  表外、却仍碰到宿主依赖的路径用（例如 `bindAssignments`）；前置闸能判的已不再走它。
  原文（如 `cancel 失败：cancelIssue is not a function`）照旧透传。
- 「是否依赖宿主」为**是**的那些 op 在 hub 侧必然降级，别指望经 MCP 干成：要么回 DSH 会话里用 `code_op`，
  要么把对应依赖接进 hub（下一步的事，本单不做）。
- `pr` / `autoMerge` / `publish` / `linkRemote` / `watch` 现在**无论是不是 git 仓**都先被前置闸拦：
  它们在 `NEEDS` 里有 `gh.cli` / `host.github`（`pr` 还有 `git.write`），无宿主时全缺 → `HOST_DEPS_MISSING`
  （此前非 git 仓会先回 `NOT_A_REPO`，那条只有自身能力齐备时才会出现）。
- `openItemVerify` / `openItemClear` 在 hub 侧始终 `USER_ONLY`：面板令牌是进程内随机生成、不落盘，hub 拿不到。
  这不是 hub 另加的闸，是同一个 `checkPanelToken` 判出来的（单一真相）。
- `submit` / `dispatch` 在**真 git 仓**里也还是 `HOST_DEPS_MISSING`（`ensureConcerto` 那步也是宿主注入的），
  所以「经 MCP 派单」目前不可用 —— 这是上表里最要紧的一条。
- 「不依赖宿主」不等于只读：`set` / `authorize` / `unauthorize` / `regress`（以及 `merge` / `cancel` /
  `promote` / `unmark`）都会**写**本地台账或文件（`authorize` / `unauthorize` 写的是
  `~/.dsh/coordinate/workspaces.json`），只是写盘不需要 DSH 宿主，所以能在无宿主降级面上 ok。
- **路径类入参统一过白名单**（#421）：`work` 与 `dir`（`authorize` / `unauthorize` / `messenger`）一律先相对
  hub 的 workspace 根解析、再走同一个 `assertInWorkspace()`（即 `session_spawn` 的 workspace 那把尺），
  越界回 `WORKSPACE_NOT_ALLOWED`。哪些 op 的哪个参数算路径由 `lib/concerto-hub.js` 的 `PATH_ARGS` 声明表决定，
  OPS wrapper 在入口统一过筛 —— 新增 op 登记进表就自动被覆盖，不用在每个 op 里各抄一遍；表漏登记由
  `test/concerto-hub.test.mjs` 的静态断言拦。
- **调用主体只作留痕名，不给身份权**（#423）：`--client <token>:<principal>` 映射出的主体一路传到 OPS 上下文
  （`createHeadlessRun` 的 `principal` → `headlessRunContext()` → `exec.agent.name`，见 `lib/mcp.js`），
  并经 OPS wrapper 的**出口**落一条审计流水 `~/.dsh/coordinate/runtime/ops-<YYYY-MM-DD>.jsonl`
  （一行 `{ts, op, actor, work, ok, code, target}`，按日切；字段由写侧写死、调用方不能覆盖）。
  流水点选在出口而不是 `createHeadlessRun` 里面：`arguments` 非对象、`work` 越白名单这类**前置拒绝**
  走不到 run，记在入口就等于给「在白名单外反复试探」这类最可疑的调用留了唯一无痕路径；
  `target` 记的是这一次调的是哪条单（`id` / `regress` 的 `from` / `promote` 的 `knowledge`），
  没有目标的 op 恒 `null`、不省键。「谁调了什么」看这条，不靠台账字段：台账的留痕点普遍带「判不出身份就不记」的守卫，
  外部宿主只带 name 时的写入会被丢掉。没有连接主体（stdio 面／宿主内路径）时流水一行都不写，
  也不拿 `unknown` 冒充主体。已知边界：日切按 UTC 取日期，UTC+8 凌晨那次调用会落进前一天的文件（不影响追溯）。
  `closedReasonBy` **经 hub 写不到**：无宿主时 `cancel` 降级成
  `HOST_DEPS_MISSING`（`cancelIssue` 没有注入），它的写入方全在宿主路径
  （`lib/runtime.js`、`lib/watcher-command.js`、`lib/concerto-dispatch-land.js` 的 `closedBy` 写入）；
  `unmarkAdopted.by` 能看出主体，但那条路同样只走宿主内的 `adopt` 通道。
  **故意不落成 `agent.id`**：`marks.json` 是按 session id 记角色的，撞上同名 id 就等于外部宿主白拿 worker/reviewer
  身份；只给 name 时 `reviewIdentityOf` / `auditIdentityOf` 恒判 `unknown`，于是 review / audit / approve /
  `skip*` / 写域扩域这些闸一点没放宽 —— 外部宿主 `set` 一条已登记单的 `write_scope`（扩域）仍回
  `WRITE_SCOPE_IDENTITY_UNKNOWN`（首次登记写域是「收紧」，谁都能写，见 `writeScopeGate`）。
  身份只落 `exec.agent` 一处（顶层不再放一份 `agent`）：op 一律解构 `{deps,args,exec,dir}`，
  第二个事实源只会让改一处忘一处。
  对应用例：`test/concerto-hub.test.mjs` 的 #423 四条（映射形状；真 hub 调上 `set` 后流水里有 `actor=alice` 且
  `target=<单号>`；`work` 越白名单那次前置拒绝留 `code=WORKSPACE_NOT_ALLOWED` 的行；无主体不记），
  另有一条身份权反证（同主体改写域仍回 `WRITE_SCOPE_IDENTITY_UNKNOWN`）。
- 状态目录默认 `<workspace>/.Concerto/hub`（`sessions/`、`mailboxes/`），hub 起来不再往仓库根拉未跟踪目录；
  `--state-dir`（旧别名 `--dir`）显式覆盖。
- 会话 7 件工具的行为与返回形状未动（Codex 侧已按现状调通）；OPS 面只多出 `{ok, code?, text, data?}` 这一层。

### `route` 四类与 hub 面两拓扑（#487）

执行前能力闸拒回执的 `data` 在既有 `code/source/missing/unprobed` 之外追加 `route` / `seatHint` / `hint`
（`text` 末尾追加一句 `。${hint}`，其余原样）。`route` 由缺项集合经纯函数 `routeOf` 导出，是同一集合给同一路由：

| route | 含义 | 调用方该做什么 |
|---|---|---|
| `seat` | 缺件属于宿主插件进程里才有的一类（`host.concerto/cancel/subagents/watcher/sessions`，或 op 带 `hostOnly`） | hub 面经 `toSeat` 投给席位；read 面等席位上线 |
| `identity` | 缺的是调用方会话身份（`host.identity` / `host.github`） | 到带会话身份的宿主面（DSH GUI 会话）去调；hub 面永远没有 |
| `env` | 本机运行件（git / gh / drainer / sandbox / test）缺 | 本机补齐，或在 `capabilities` 报告看实测（hub 面未实测，不写「本机没有」） |
| `none` | 没有缺项（只有 `unprobed`，或没有缺项） | 看 `unprobed` 清单（`hint` 里带着） |

- `seatHint`：只有 `route==='seat'` 时才读席位，取第一个 `state==='active' && incumbent` 非空的席位名；
  不判 `acceptedOps`（席位侧判）。读不到 / 无 dir → `null`。其它 route 不读盘。
- `hint`：四类各一句固定文案（`seat` 带 `seatHint`，`none` 带 unprobed 清单）。

hub 面一条路，两个出口：

| hub 面调用 | 走哪条 | 回执 |
|---|---|---|
| 带 `toSeat` 且 op ∈ hostOnly（dispatch / cancel / messenger / watch） | 不进 `run()`，经 `hub.seat.deliver` 投递 | A3 三态 `executed/queued/failed` |
| 不带 `toSeat` | 进 `run()` → `capabilityGate` 先拒 | `HOST_DEPS_MISSING` + `route:'seat'` + `seatHint` |

两者不冲突：`route` 是拒绝回执上的指路牌，不是第二个转发器 —— 不会自动转投（那会绕开 A3 的
树边 / incumbent / epoch 校验）。

### hub 面 provides：实测键 vs 声明类键，TTL 缓存（A4-3，#488）

`createHeadlessRun`（`lib/mcp.js`）不再把 `headlessProvides()` 一刀切当 provides，而是按 workDir 现取
`headlessCapabilities(workDir)`：

- **有探针的键**（`PROBE_CAP_KEY` 值域里非 `host.*` 的：`git.write` / `gh.cli` / `drainer`）←
  `probeAll({ cwd: workDir })` 实测，经 `providesFromProbes(probes)`（`lib/capability-probe.js`，
  与 `opsCapabilityView` 共用同一份构造）归一成 provides 后覆盖。其中 `headlessCapabilities` 不传
  `sent`，`probeDrainer`（`lib/capability-probe.js`）恒回 `NO_DRAINER`「未注入消费证据 = 未实测」
  （fail-closed）—— 所以 hub 面上真可能实测为 true 的只有 `git.write` / `gh.cli` 两把；`drainer`
  的「有人正在消费队列」结论要等 P5 注入消费证据才成立，眼下它只是 fail-closed 的 false；
- **声明类键**（`host.*` 五把 + `host.identity` + `host.sessions`）← 保持 `headlessProvides()` 的
  `{ ok:false, detail:'无宿主：宿主依赖未注入' }`，实测结果里带 `host.*` 的键一律跳过
  （`sandbox` 探针归 `host.subagents`，无宿主时本就 false，也不许被覆盖成 true）；
- **缓存**：模块级 `Map<workDir, { at, provides }>`，TTL `HEADLESS_CAPS_TTL_MS = 60_000`（导出给测试），
  到期重探；首调同步 await（不做后台预热，测试与调用方拿到的口径单一）；
- **fail-closed**：`probeAll` 抛错 → 回落 `headlessProvides()`（全 false），不阻断 op 调用。

posthoc 兜底（`is not a function` → `HOST_DEPS_MISSING`）保留，另加模块级命中计数：
`headlessPosthocHits()` 读数、`resetHeadlessPosthocHits()` 归零（`lib/mcp.js`）。
对应用例（`test/concerto-hub.test.mjs`）：#488 C12（本机有 git 时 `merge` 的 `missing` 不含
`git.write`，无 git 则 skip）、C13（`assertProbe` 正控：stub opRegistry 回 `is not a function` 走真实
posthoc 分支、读数 > 0；再 reset 后跑 hub 夹具一整轮 OPS 全表 + `toSeat` 转投递，计数为 0）、
C14（`mergeHeadlessProvides` 守卫反证：喂 `host.subagents: {ok:true}` 仍保持 false）、
反证（`dispatch` 仍是 `HOST_DEPS_MISSING`/precheck，`host.concerto`、`host.subagents` 仍在 missing，
`unprobed` 为空）。
