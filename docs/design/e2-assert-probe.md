# E2. 断言空转：「判据没生效」写成断言时没人验它真的在数

> 行号按 main `ffaa9ef` 取（与本文基线一致，文中 `path:line` 坐标均以该树为准）。
基线：主干 `20017b7`（2026-12-30）。上游：无（独立小项）。本文只做设计，不含实现。
来源：`D:\DSH\concerto-design\E2-assert-probe.md`（#476 原样落地进仓，除本行来源注外逐字保留）。

## 0. 一句话

给「计数型断言」定一条硬规矩：**没有正控的零断言不许存在** —— 用 `assertProbe(name, probe, {control, cases})` 把「探针必须先动一次」写进 API 形状里，再把探针钉在真实进程出口（`lib/runner.js` 的 `runCommand`），最后给审校清单加一问兜语义。

## 1. 问题复述（用实例）

- `#433 ④`：为证明「缓存生效、没有多余 git 调用」，测试写了 `assert(gitSpawnCountNow() <= 2)`。而那个计数器只在模块内部的记忆化辅助里累加，被测函数**自己起的那几个子进程一个都没被计到** ⇒ 计数器恒为 0 ⇒ 断言恒真 ⇒ **空转通过**。`#445` 的实现者发现并把它改成「按 `runCommand` 出口计数」才暴露真实数字。
- 这类断言的特殊危险：它不红、也不假装红，它**绿得毫无意义**，而且它保护的对象（性能/缓存/幂等）恰恰是回归时最难肉眼发现的。
- 代码事实（基线 `20017b7` 实读，**病根今天还在**）：计数器仍定义在 `lib/concerto-worktree.js:25-29`（`let gitSpawnCount = 0`，只在模块内的 `noteSpawn` 自增，开关是 `spawnTraceOn()` 读 `CONCERTO_GIT_SPAWN_TRACE === '1'`），`lib/runner.js:85-86` 的 `spawn(...)` 完全没被计数——也就是说「按 `runCommand` 出口计数」这条修法在主干上看不到，模块内自增仍在，`#433 ④` 的病因是活的。
- 同一个文件 `:1690-1700` 的 demo 已经在**手工**做正控（第一次调用取 `firstSpawns`、第二次取 `secondSpawns`，`secondSpawns !== 0` 才报「缓存没生效」），但它只 `console.log(firstSpawns)` —— 第一次到底起了几个进程**没有人断言**，计数器坏了照样绿。这正是本项要把它从「惯例」变成「入口唯一」的地方。
- 归宿判定：这条注定是 `@nongate:` —— 判据引擎判不出「这个断言是否在测量它声称测量的东西」。所以机制必须落在**测试写法**与**审校问法**上，机器只能做「可疑清单」。

## 2. 方案

### 2.1 正控强制：让「只写零断言」在语法上写不出来

新增 `lib/test-probe.js`：

```
assertProbe(label, probe, { control, cases })
  probe   = { reset(), read() }            // 探针：只认数字，不认语义
  control = async () => {...}              // 一定会产生 ≥1 次事件的动作
  cases   = [{ label, run, expect }]       // 被测场景与期望次数（0 是其中一个值）
```

行为（顺序固定）：

1. `probe.reset()` → `await control()` → `probe.read()`；
2. 若读数 `=== 0` → 抛 `INSTRUMENT_DEAD`（**探针没接上被测代码**，与「场景本来不产生事件」无关）；
3. 逐条 case：`reset → run → read`，不等于 `expect` → 抛 `PROBE_MISMATCH`（带 label、期望、实得、control 读数）；
4. 全部通过时返回 `{control: n, cases:[...]}` 供日志打印。

**整个函数体必须 `try { … } finally { … }`**：`probe.reset()`、`CONCERTO_GIT_SPAWN_TRACE` 的开启/复原、in-flight 重入锁三件事都在 `finally` 里复原。否则任一 case 抛 `PROBE_MISMATCH`/`INSTRUMENT_DEAD` 之后，env 漏关、重入锁留真 ⇒ 后续所有测试永远炸 `PROBE_REENTRANT`，一个断言失败会连带整个文件变红。

形状上没有任何「只给一堆期望值」的入口 ⇒ 想写「只断言 0」就必须先给一个正控场景，写不出来就写不成这条断言。

### 2.2 探针必须钉在真实出口

- git/npm 类子进程的**唯一口径**是 `lib/runner.js` 的 `runCommand`（`:61` 起，`spawn(shell:false)`）。计数器在这里累加，导出 `probeSnapshot()`；`lib/concerto-worktree.js:32` 的 `gitSpawnCountNow()` 改成对它的**投影**（保留旧名字，不破坏调用点）。
- 计数只在 `CONCERTO_GIT_SPAWN_TRACE` 存在时累加（现场已有这个 env：`lib/concerto-worktree.js:1672` 开、该 demo 的 `finally` 里 `delete process.env.CONCERTO_GIT_SPAWN_TRACE` 复原，说明它就是当开关用的）—— `assertProbe` 自己负责开关与复位，测试不用记。
- 会话派发那条链（`lib/concerto-hub.js:509 session_spawn`）不是 git，**不并进这个探针**；要测它另起一个 probe 实例（同 API）。一条链一个探针，混在一起就又会数不准。

### 2.3 机器只做「可疑清单」，不做判决

`code_review`（`lib/tools-introspect.js:94`）增加一段 `probeScan`：

- 扫 `test/*.test.mjs` 与 `lib/**` 里的 `demo()`/自检块；
- 命中条件：出现形如 `/(spawn|count|calls|invocations|hits)/i` 的标识符与 `=== 0` / `<= 0` / `<= \d+` 比较，**且同文件没有 `assertProbe(`**；
- 输出 `WARN`（不是 FAIL）—— 「真零断言」（例如「这个分支不该起进程」）在语义上完全正当，只是必须配正控；
- `assertProbe(` 出现 = 显式豁免标记。

### 2.4 审校清单加一问（`@nongate` 的归宿）

reviewer 任务书由插件铸（`lib/concerto-dispatch-prepare.js`），在第 12 项后加第 13 问：

> 13. 你读到的每一条「调用次数为 0 / 不超过 N」的断言，它的正控是什么？如果探针本身坏了，这条断言会不会仍然绿？
> 报告末尾必须有一行 `PROBE-AUDIT:` —— 要么写「已核：<文件:行> 有正控，control=…」，要么写「无：本次没有计数型断言」。

`PROBE-AUDIT:` 行可被合并回执/审校报告解析（与 `VERDICT:` 同口径取最后一次出现），让人工级的这一问不至于被跳过。

## 3. 隐患反思（按咬人程度排序）

**H1 正控自己空转（正控场景本来就不产生事件）**
根源：`INSTRUMENT_DEAD` 与「场景期望 0」是两个不同故障，混报会让人把探针问题当成场景问题去改断言。
收口：两个错误码分开（`INSTRUMENT_DEAD` / `PROBE_MISMATCH`），且 `INSTRUMENT_DEAD` 的报错文案必须点明「先修正控，不要改期望值」。
可断言：C1。

**H2 探针改成全局可变状态后被并发测试互相污染**
根源：`reset/read` 是进程级单例，`test/*.test.mjs` 并行跑或在一个文件里嵌套调用会读到别人的数。
收口：`assertProbe` 内部维护 in-flight 标记，重入即抛 `PROBE_REENTRANT`；文档写明「一个 test 文件内串行使用」。
可断言：C2（嵌套调用抛 `PROBE_REENTRANT`）。

**H3 计数器挂在错误的出口（就是 #433 的现场）**
根源：谁都能 `let count = 0; count++`——写在被测函数的私有辅助里，测的却是我以为的那个函数。
收口：`gitSpawnCount` 的累加只允许出现在 `lib/runner.js`（投影在 worktree 模块）；静态扫描兜。
可断言：C3（`rg "gitSpawnCount\\s*\\+\\+|gitSpawnCount\\s*=" lib` 只命中 `lib/runner.js`）。

**H4 探针影响生产行为/性能**
根源：计数要读 `env`、要自增；若在热路径上做 I/O 或字符串拼接，会改变被测对象。
收口：只在 env 开启时自增（一个布尔读 + `+= 1`），复位由 `assertProbe` 负责；生产路径 `CONCERTO_GIT_SPAWN_TRACE` 不设即零成本。
可断言：C4（未设 env 时连调 3 次 `runCommand`，`probeSnapshot().spawns` 恒 `=== 0`；再设 env 调 1 次，读数 `=== 1` 且 `resetSpawnProbe()` 后归 0）——**不用改 cwd/权限那类间接手法**，Windows 上 ACL 语义容易踩坑，直接读计数就够。

**H5 扫描误报把噪音堆到审校脸上**
收口：WARN 分级 + 只列「可疑、请看正控」的三元组（文件:行:标识符），不列整段代码；超过 10 条时只给前 10 条与总数。
可断言：C5（构造 12 条可疑 → 输出恰 10 条 + 「共 12 条」）。

**H6 审校第 13 问变成形式主义（永远回「无」）**
收口：`PROBE-AUDIT:` 行要求给出**核过的位置**或明确「本次无计数型断言」；`probeScan` 若已报了可疑而 `PROBE-AUDIT: 无` → 合并回执附一条「审校自述与机器扫描不一致」提示（不拒合并，只留痕）。
可断言：C6（假报告 → 回执含该提示）。

**H7 `assertProbe` 被当成「万能断言工具」乱用**
收口：它只接受 `{reset, read}` 返回数字的探针；不接受布尔/字符串（类型断言抛 `BAD_PROBE`），把「计数」与「状态」两类断言隔开。
可断言：C7。

**H8 老测试没迁移，新规矩只对新代码生效**
收口：`probeScan` 的 WARN 清单本身就是迁移清单；`#433 ④`/`#445` 两处现成用例（`lib/concerto-worktree.js:1690-1700`）第一批改。
可断言：C8（该段落改为 `assertProbe` 且 control 读数 > 0）。

## 4. 要改 / 新增的文件

| 文件 | 动作 | 内容 |
|---|---|---|
| `lib/test-probe.js` | 新增 | `assertProbe` + `INSTRUMENT_DEAD`/`PROBE_MISMATCH`/`PROBE_REENTRANT`/`BAD_PROBE` + 尾 `demo()`（含「死探针必抛」的反证） |
| `lib/runner.js` | 改 | 计数器累加（受 `CONCERTO_GIT_SPAWN_TRACE` 控制）+ 导出 `probeSnapshot()`/`resetSpawnProbe()` |
| `lib/concerto-worktree.js:32` | 改 | `gitSpawnCountNow()` 改为投影 `probeSnapshot()`；`:1690-1700` 的 demo 改用 `assertProbe`（control=第一次 `patchIdOf`） |
| `lib/tools-introspect.js:94` | 改 | `code_review` 增加 `probeScan`（WARN 级、最多 10 条、`assertProbe(` 豁免） |
| `lib/concerto-dispatch-prepare.js` | 改 | reviewer 任务书第 13 问 + `PROBE-AUDIT:` 行要求 |
| `lib/concerto-gates-merge.js` | 改 | 可选：审校报告 `PROBE-AUDIT: 无` 与 `probeScan` 有可疑并存时，合并回执附提示（不拒） |

不改：判据引擎（`lib/constraint-defs.js`）—— 这一项按定义进不了机器判据；`test/*.test.mjs` 除第一批用例外的存量不动。

## 5. 验收判据

机器可断言（`lib/test-probe.js` 的 `demo()` + `code_review` 的快照用例）：

- C1 死探针（`read()` 恒 0）→ `INSTRUMENT_DEAD`，且错误文案含「先修正控」。
- C2 `assertProbe` 内嵌套调用 → `PROBE_REENTRANT`。
- C3 `rg "gitSpawnCount\s*(\+\+|=)" lib` 只命中 `lib/runner.js`（worktree 模块只剩读）。
- C4 未设 `CONCERTO_GIT_SPAWN_TRACE` 时 `probeSnapshot().spawns === 0`。
- C5 12 条可疑输入 → 输出 10 条 + 总数 12。
- C6 假报告（`PROBE-AUDIT: 无` 且扫描有可疑）→ 合并回执含「审校自述与机器扫描不一致」。
- C7 探针 `read()` 返回字符串 → `BAD_PROBE`。
- C8 `lib/concerto-worktree.js` 那段 demo 用 `assertProbe` 且 control 读数 > 0（日志可见）。
- C9 `assertProbe` 通过时返回 `{control, cases}`，control 读数被打印（不是只打 `ok`）。
- C10 `PROBE-AUDIT:` 行解析与 `VERDICT:` 同口径（取全文最后一次出现，行首可带 `> * _ -` 前缀）。
- C11 失败后的自愈：让一条 case 抛 `PROBE_MISMATCH`，捕获后再调一次 `assertProbe` 必须正常通过（证明 `finally` 复原了 env 与重入锁）；同一测试里 `CONCERTO_GIT_SPAWN_TRACE` 在两次调用后都回到调用前的值。

判不了的：

- **断言是否测了「正确的东西」**：探针读数正确不等于被测语义正确（`@nongate`，语义级）。
- **正控场景是否覆盖了被测分支**：只能人看（`@nongate`）。
- **CLI 执行器派出的实现者会不会写这种断言**：那是它自己的测试习惯，本仓闸不管（`@nongate`）。

## 6. 边界（不做什么）

- 不进判据引擎：这是「测试写法的元判据」，按定义 `@nongate`，只落清单与审校问法。
- 不做覆盖率工具、不引入测试框架、不新增依赖：`assertProbe` 是 `node:assert` 之外的一个几十行函数。
- 不改存量测试的断言语义：只把「计数型」那几条按新形状重写，其余不动。
- 不追求「消灭所有 WARN」：真零断言是正当的，正控到位就够。
