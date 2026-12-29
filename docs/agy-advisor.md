# agy 只读方案顾问（#425）

把 `agy`（Antigravity CLI）当成**单轮、只读、出结构化结论**的顾问：在写施工单之前，让它先找「这个方案为什么会烂」。
它不写代码、不续会话、不改仓库；输出是一份符合 `schemas/agy-advisor.schema.json` 的 JSON，字段与 Concerto
施工单/任务包一一对齐，可以直接粘成 issue 的正文。

```
方案/想法 ──> scripts/agy-advise.mjs ──> agy（--mode plan 单轮）──> JSON ──> 施工单 / 任务包
                     │                                    │
                     └─ 调前 git status ──────────────────┴─ 调后 git status（不一致就丢输出）
```

## 1. 用法

```bash
# 直接给正文
node scripts/agy-advise.mjs --repo . --prompt "想在 lib/x.js 里加一层缓存" --scenario review

# 正文太长，走文件（推荐：正文里可以放心写反引号和多行）
node scripts/agy-advise.mjs --repo . --prompt-file /tmp/plan.md \
  --scenario review --issue 425 --tags agy,advisor

# 结果重定向到文件，再贴进 issue
node scripts/agy-advise.mjs ... > advice.json
```

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `--repo <dir>` | 是 | 同时是 agy 的 `cwd` 与 `git status` 兜底的对象 |
| `--prompt <text>` / `--prompt-file <path>` | 二选一 | 被评审的内容（数据，不是给顾问的指令） |
| `--scenario <new\|review>` | 否 | 默认 `new`（新方案）／`review`（评审已有方案） |
| `--issue <单号>` | 否 | 请求元数据，见第 5 节 |
| `--tags a,b,c` | 否 | 请求元数据，见第 5 节 |
| `--timeout <秒>` | 否 | 默认 600，脚本层超时；同时转成 agy 的 `--print-timeout <n>s` |
| `--transport <cli>` | 否 | 默认 `cli`；**目前只接受 `cli`**，其它值报「未实现」退出 2 |
| `--model` / `--effort` | 否 | 透传给 agy |
| `--sandbox` | 否 | 透传 agy 的 `--sandbox` |
| `--help` | 否 | 打印用法，退出 0 |

`agy` 可执行文件默认取 `agy`，用环境变量 `AGY_BIN` 覆盖（Windows 上是
`%LOCALAPPDATA%\agy\bin\agy.exe`）。

## 2. 固定参数与禁传清单（都是踩过的坑）

脚本每次调用都给齐六条，缺一条就没人拦得住跑偏：

| 参数 | 为什么 |
| --- | --- |
| `-p <prompt>` | 单轮入口；提示词由本脚本组装，不在外部拼 |
| `--mode plan` | 要「想」不要「做」。注意实测 warning：`--mode plan has no effect while slash command expansion is disabled` —— 与下一条同时给时它可能被静默忽略，所以别把只读押在它身上 |
| `--disable-slash-commands` | 关掉斜杠命令展开，防止提示词里的 `/xxx` 被当命令执行 |
| `--output-format json` | 要结构化外壳，不要人话 |
| `--json-schema <绝对路径>` | 顾问的输出契约由 schema 定义，不由提示词说了算 |
| `--print-timeout <n>s` | 必须带单位：这是 Go 的 `time.Duration`，裸数字会被 `invalid duration` 拒掉（`600` 非法，`600s`/`10m` 合法） |

**禁传**（`assertSafeArgv` 真断言，不是文档约定）：

`-c` / `--continue`、`-r` / `--conversation`、`--resume`、`-i` / `--prompt-interactive`、`--dangerously-skip-permissions`。

前四个会把单轮变成多轮续会话，顾问就开始继承上一轮的立场（迎合）；最后一个直接废掉权限模型。本工具**不做多轮续会话**：
每一轮都是一张白纸，这是特性不是限制。

## 3. 只读是三层兜底，最外边那层不靠模型

1. **提示词**：只读是第 1 条规则，取证只许用文件读取工具。
2. **外部校验（真正的兜底）**：调前调后各跑一次 `git -C <repo> status --porcelain -uall`，两次快照不一致就**丢弃整份输出**并非零退出（3）。桌面端环境默认带写权限，外部校验比模型自律稳。
3. **输出校验**：按 schema 现读的 `required`/`enum`/`minItems` 逐条校验，另加两条语义：`verdict` 非 `APPROVE` 必须有 `premise_issues`；`evidence[].path` 必须真实存在（凭印象写的证据会被打回）。

**不管 transport 选哪个，git status 前后兜底都不能省。**将来换成桌面端 MCP 调用，环境一样默认带写权限，这一层仍是唯一的硬证据。

## 4. 无头模式的权限事实（真跑撞出来的）

headless 下弹不出权限确认，顾问想调命令行（`Bash` 工具）会被**自动拒绝**；而被拒之后 agy 仍退出 0，外壳是

```json
{"status":"SUCCESS","response":"","denied_actions":[{"action":"command","display_name":"Bash"}]}
```

—— 空 `response` 就是全部后果。所以：

- **提示词里明确要求「只用文件读取工具取证，不要调命令行」**。这条写在 `buildPrompt` 里而不是只放在
  `.agents/rules/advisor.md`：headless 的 `-p` 不保证加载仓库规则文件，靠它拦不住。
- 确实需要跑命令时，在 agy 的 `settings.json` 里给 `permissions.allow` 放行具体命令（形如 `command(rg)`、
  `command(git status)`，不要 `command(*)`）。
- 脚本会把这类空输出翻译成一句人话并退出 4，而不是让你对着「空串」猜（见第 6 节）。

## 5. 传输层分界：一个函数，不加抽象

「怎么调」和「调什么」分开，但只分开到正好够用：

- **协议层（留主流程）**：提示词组装（路径指针 + 防锚定模板）、`assertSafeArgv`、`--json-schema` 校验、
  `git status` 前后兜底、输出映射、退出码。
- **传输层（一个函数）**：`runAgyCli(argv, cwd, timeoutMs) -> { stdout, stderr, code }`，主流程只从它拿 `stdout`。

`--transport <cli>` 现在只认 `cli`。将来要接桌面端 Agy 的 MCP 工具，就是再写一个 `runAgyMcp()` 加一个 `if` 分支 ——
**不为它预建工厂、基类、传输层注册表或 interface 文件**：一个实现不配抽象。

### 请求元数据：`--issue` / `--tags`

两个参数都不进 schema（schema 是**顾问输出**的契约，不是请求元数据），只渲染成提示词头部一行：

```
[请求元数据] issueId=425 tags=agy,advisor
```

缺省写 `-`。理由：桌面端 Agy 每调用一次就生成一个可视会话，`issueId`/`tags` 是将来给它**自动命名、打标签、用完归档**的锚 ——
现在先把字段留好，将来接 MCP 时不用回头改调用方；不这么做，侧边栏会被一次性的匿名会话刷爆。

## 6. 退出码

| 码 | 含义 | 该做什么 |
| --- | --- | --- |
| 0 | 成功，stdout 是校验过的 JSON | 粘进 issue |
| 1 | agy 自身失败（退出码非 0 / 起不来） | 看 stderr 尾部 |
| 2 | 用法错误（缺参数、未知参数、transport 未实现、repo 不存在、`--timeout` 非正数） | 改参数 |
| 3 | **只读兜底破防**（前后 `git status` 不一致） | 输出已丢弃，先 `git status` 看被动了什么 |
| 4 | 输出不是可用 JSON，或未通过 schema/语义校验 | 看 stderr：空 `response` 通常是被拒了命令权限（第 4 节） |
| 5 | 超时 | 加大 `--timeout`，或把 prompt 收窄 |

## 7. 输出怎么进 Concerto

| schema 字段 | 落到哪 |
| --- | --- |
| `objective` / `contracts` / `constraints` / `acceptance` | 任务包六要素（`code_brief` 的入参） |
| `plan_steps` | issue 的 `## 怎么做`（施工单） |
| `touched_paths` | 写域 / `source_paths` |
| `out_of_scope_paths` | issue 的「不在写域：」 |
| `verdict` / `premise_issues` | 开工前的前置判断：`REVISE_PREMISE` 先改前提，别改措辞 |
| `risks` / `alternatives` | 派的单子里附上，给实现者和审校看 |
| `open_questions` | 只读视角判不了的，先问用户 |

## 8. 实测记录（2026-12-29，agy 1.6.5）

- 外壳形状：`{conversation_id, status, response, duration_seconds, num_turns, json_schema, usage, denied_actions?}`，
  顾问结论在 `response`（是**字符串**，里面才是那份 JSON）。脚本会往里解一层，不硬编单一形状。
- 一次 review 调用约 3.5 分钟（含读源码），`usage.total_tokens` 约 1.4 万。
- 用一句**故意写错**的前提（「`lib/packet.js` 的 `buildPacket` 已经支持 `write_paths`」）做锚定测试：顾问判
  `REVISE_PREMISE`，逐条指出这个前提不成立并给出真实代码实证 —— 说明防锚定模板有效，不会顺着提问者说话。
- 同一轮调用的前后 `git status` 完全一致，工作树没被动过。
