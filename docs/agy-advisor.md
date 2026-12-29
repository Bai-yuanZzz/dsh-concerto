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
| `--model` / `--effort` | 否 | 透传给 agy |
| `--sandbox` | 否 | 透传 agy 的 `--sandbox` |
| `--help` | 否 | 打印用法，退出 0 |

### agy 可执行文件：`AGY_BIN`

默认取 `agy`（走 `PATH`）。**审校/CI 环境里 `where agy` 常常没有结果**——agy 是装在用户目录下的，
不在系统 `PATH` 里，所以要给它绝对路径：

```bash
# Windows（本机实测路径，示例，不要硬编进脚本）
AGY_BIN='C:\Users\White\AppData\Local\agy\bin\agy.exe' node scripts/agy-advise.mjs --repo . --prompt "…"
# 没设 AGY_BIN 时回落 "agy"，起不来就退出 1 并在 stderr 提示用 AGY_BIN
```

`AGY_BIN` 指到 `.mjs`/`.cjs`/`.js` 时脚本用当前 node 执行它——这是给测试的假 agy 留的路
（Windows 上 `.cmd` 垫片无法直接 spawn，`EINVAL`），正常用法仍是一支真可执行文件。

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
3. **输出校验**：按 schema 现读的 `required`/`enum`/`minItems` 逐条校验，另加一条语义：`verdict` 非 `APPROVE` 必须有 `premise_issues`。
   `evidence[].path` 不存在**只警告、不阻断**（stderr 一行 `evidence 路径不存在，仅记录不阻断：<path>`）：
   「某文件/接口根本不存在」正是 `REVISE_PREMISE` 最该引用的证据，判无效等于把最正确的答案打回，用户只能把话塞进 `summary` 绕开。

   **本地只验顶层结构与枚举**；嵌套项（`evidence[]` 缺 `quote`、`out_of_scope_paths` 该是对象却给了字符串、
   `summary:''`、`line:'12'`）由 `--json-schema` 在 agy 生成侧约束，本地不复查。

**将来不管换成哪种传输方式，git status 前后兜底都不能省。**换成桌面端 MCP 调用也一样默认带写权限，这一层仍是唯一的硬证据。

**但这层的视野有边界**：它比的是 `git status --porcelain -uall` 的前后两份**被 Git 跟踪范围的快照**，所以

- 看不到被 `.gitignore` 忽略的写入：`.Concerto/`、`*.log`、`node_modules/`、构建产物 —— 顾问往这些地方写，兜底照样全绿；
- 看不到**仓库外**的写入（`~/.gemini/`、`%TEMP%`、别的项目目录）；
- 只比工作树快照，不比历史：`git commit`/`git checkout`/`stash` 之后快照可能重新对齐。

所以「兜底绿 + 退出 0」只证明**仓库跟踪范围内的文件没被改**，不等于「它什么都没写」。真要收紧就得换更硬的环境（容器/只读挂载/`--sandbox`），文档不假装 git 兜底能包住这些。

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

将来要接桌面端 Agy 的 MCP 工具，就是再写一个 `runAgyMcp()` 加一个 `if` 分支 ——
**不为它预建工厂、基类、传输层注册表或 interface 文件，也不先加一个只有 `cli` 一个合法取值的 `--transport` 开关**：
一个实现不配抽象，等真有第二路传输时再加参数，那时它的取值有两个。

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
| 2 | 用法错误（缺参数、未知参数、`--scenario`/`--effort` 取值非法、repo 不存在、`--timeout` 非正数、参数位漏进禁传旗标如 `--model --resume`） | 改参数；stderr 会列出允许值 |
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

## 9. 施工单草稿被改掉的四处（照实测改，不是照草稿写）

| # | 草稿怎么说 | 实测后改成什么 | 记在哪 |
| --- | --- | --- | --- |
| 1 | 全局规则落 `~/.gemini/GEMINI.md` | **不是 agy 的全局规则路径**（见下） | 本节 |
| 2 | 固定参数照草稿抄（草稿漏了 `--output-format`） | 必须显式给 `--output-format json`：单给 `--json-schema` 不保证 stdout 是 JSON（默认 `text`） | 第 2 节 |
| 3 | `--print-timeout` 传裸秒数 | 必须带单位：Go 的 `time.Duration`，`600` 非法、`600s`/`10m` 合法 | 第 2 节 |
| 4 | 禁传清单照草稿列 | 补 `--dangerously-skip-permissions`（无头下等于自己给自己开闸），且对最终 argv 做断言而不是靠注释 | 第 2 节 |

实现时另外撞出三处（issue 没点名，做法同样改了）：`--mode plan` 与 `--disable-slash-commands` 同给时被静默忽略
（第 2 节）、`-p` 打印模式不加载规则文件所以只读规则必须写进提示词（第 4 节）、传输层只留一个 `runAgyCli()`
函数不做 interface（第 5 节）。

> 本表按 `git show --stat 57973b9` 数：#425 的合并提交共 6 个文件，其中实现件 4 个 ——
> `scripts/agy-advise.mjs`、`schemas/agy-advisor.schema.json`、`.agents/rules/advisor.md`、
> `test/agy-advise.test.mjs`；另 2 个是本单自己的 `docs/agy-advisor.md` 与 `changelog.d/425.md`
> （文档与碎片，不算「被改掉的处」）。

### 第 1 处：agy 到底从哪儿读规则

`~/.gemini/GEMINI.md` 是 Gemini CLI 的全局记忆文件，**agy 不认这个路径**。agy 的规则发现口径是：

- **项目级**：从 `cwd` 逐级向上走到仓库根的 `GEMINI.md` / `AGENTS.md`，以及 `.agents/rules/*.md`；
- **全局级**：`~/.gemini/config/` 下的配置（不是 `~/.gemini/GEMINI.md` 这个文件）；
- **`-p` 打印模式不加载规则文件**（本机实测）——所以反迎合、只读取证那几条**必须写进提示词本身**
  （`buildPrompt` 里就是干的这件事），`.agents/rules/advisor.md` 只对交互式会话有用，不能当兜底。

## 10. 测试覆盖到哪儿

`node --test test/agy-advise.test.mjs` 覆盖：`--help`（真进程）；`assertSafeArgv` / `buildArgv` / `buildPrompt` /
`parseOutput` / `validateAdvice`（纯函数）；`--scenario` / `--effort` 非法值 → exit 2（真进程）；
外壳把结论放在对象里 `{status:'SUCCESS',response:{…}}` → exit 0 且 stdout 是校验过的 JSON（真进程 + 假 agy + 真 git 兜底）；
`evidence` 路径不存在 → exit 0 + 一行 stderr（同上）。

**exit 3（只读兜底破防）目前只有人工验证记录**（2026-12-29 审校实跑：假 agy 在仓库里写一个 tracked 文件 →
exit 3、stdout 空、stderr 打出 drift 行），没有自动化用例 —— 补它另开单，别以为它在测试里。
