# Agent 总线（MCP + 看门狗）· 设计备忘

> **文档状态（三态格式：已落地 / 已废弃 / 搁置）**
> - **已落地**：无（本文整篇是设计备忘，零落地）。
> - **已废弃（被取代）**：总线职责已由 `code_letter` 承担——工具名 `code_letter`，动作 `send` / `inbox` / `reply`，落盘目录 `<工作区根>/.Concerto/letters/`：来信一信一文件 `inbox/<safe-from>__<at-UTC紧凑>.json`，读即归档到 `archive/` 并幂等追加 `archive.md`（`lib/letter-mailbox.js`、`lib/concerto-letters.js`；`from`/`by` 由插件按会话身份判，`to` 缺省 `director`）。
> - **搁置**：未开工。用户 2026-12-02 定下方向，要求先记下来，当前优先级是「本地 DSH 同时处理多个仓库」；整篇保留作历史设计。

## 目标

让不同 Agent 程序（CLI、桌面端、远程）互相投递任务、共享工具，不依赖 DSH 自带的 subagent。

## 形态

```
                 ┌─────────────┐
   CLI (claude)  │             │   MCP：工具共享（claim/complete/thread）
   CLI (codex)   │     bus     │
   桌面 GUI ─────│  共享台账    │   看门狗：轮询任务，命中指定 Agent 就唤起并转发
   远程/手机     │             │
                 └─────────────┘
```

两块拼起来：

1. **MCP server** —— 把 bus 的三个动作（`claim` / `complete` / `thread`）暴露成工具，任何支持 MCP 的 Agent 挂上就能用，不用在 prompt 里教。
2. **看门狗（watchdog）** —— 常驻轮询台账，发现「指派给某个 Agent 的待办」就**主动唤起**它（CLI 起进程 / 桌面端发通知 / 远程 webhook），把任务转发进去，跑完把结果收回台账。

分工要点：**MCP 解决「Agent 能看见工具」，看门狗解决「Agent 不用自己轮询」**。缺任何一个，短命 CLI 都接不住推送。

## 参与者两类

| 类型 | 谁 | 行为 |
|---|---|---|
| `agent` | CLI、托管运行的程序 | 自动认领、自动回写；由看门狗唤起 |
| `human` | 桌面 GUI 里的人、控制台页面、手机 | 只读 + 派单 + 裁决；不自动跑 |

桌面端不塞进 worker 位——它的接口是人，长驻但不自动跑；把它当 console 才合理。需要人判断的环节设计成 bus 上的「待裁决」任务。

## 存储

先文件（`.Concerto/` 下的 JSONL + 台账），后加 HTTP daemon。理由：跨机器只要共享盘，可审计可回放，零依赖。

## 不采用

- **A2A 协议**（Google HTTP+SSE 那套）：为这个规模过重。
- **ACP**：editor↔agent 协议，方向不对（那是「把外部程序当执行器」，属 adapter 的事）。
- **WebSocket 推送**：短命 CLI 进程接不住，反而要它常驻。

## 唤醒的三个真实难点（开工前要想清楚）

1. **怎么唤起桌面端**：没有稳定程序入口。现实手段 = 系统通知 + 控制台页面亮红点，人点了才算；或 UI 自动化去点（能用但脆）。
2. **唤起失败怎么记**：`spawn` 失败、进程崩、超时无回写，都得回落到「人处理」并把状态标出来，不能静默卡住。
3. **重复唤起**：看门狗轮询和人工认领可能同时命中同一单 → 认领必须原子（文件锁或 `claim` 立即改状态）。

## 与现有 concerto 的关系

bus 的 `claim/complete/thread` = concerto 台账的 `READY → RUNNING → REPORT`。所以不是新体系，是把现有台账 + `dispatch` 开放给非 DSH 执行器。看门狗 ≈ `code_op watch` 已有的轮询骨架 + 主动唤起。

## 下一步（等前一项做完再开）

1. `bus.mjs`：共享文件台账 + `claim/complete/thread`
2. `worker.mjs`：把任意 CLI 包成 领单→跑→回写 的循环
3. `console.html`：人肉通道
4. `watchdog.mjs`：轮询 + 唤起 + 失败回落
5. MCP 皮：复用 `lib/mcp.js`
