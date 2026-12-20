# 记忆块架构实现任务书（设计定稿，待开单）

> 行号按本单提交 `13e69cc059a6` 取
> 注：#289 落地后 `lib/preset.js` 三段动态段已迁出 `prompt.section`（改为 `dynamicText` + `agent/pre-step` 注入）；正文 12:43–13:59 段落里的 `prompt.section` / order 叙述为当时口径，本单按当前树把行号重定位到对应符号，最新落地状态以文末 14:03 段为准。

> 状态：架构设计态产物，2026-12-15 12:16 +08:00 落盘。用户要求（m33594）：「现在处于架构设计状态，直接从架构上去杜绝大部分可能的问题发生，避免后期落地时反复修」。本文件是可直接投递的施工单，未开单、未改代码。
> 上游设计：[docs/memory-blocks-design.md](<./memory-blocks-design.md>)（§四精度三层、§四关系召回、§八潜在隐患）。本任务书把 §八八条隐患从「补丁清单」升成**架构不变式**，让它们在结构上没有发生的路径。

## 一、七条架构不变式（实现必须满足，验收逐条断言）

| id | 不变式 | 结构上杜绝了什么 |
|---|---|---|
| **I1 单一真相** | 宿主 `~/.dsh/sessions/<ws>/<sid>/session.v4.jsonl.zstd` 是唯一正文；块、倒排、视图一律不含正文副本，`preview` 标 `derived` 且回取时即时计算 | 阴影面/替换事件导致的「索引与原文不一致」；两份真相漂移 |
| **I2 单向派生** | 只允许 `日志 → 块投影 → 倒排/视图` 一条方向，每步都是纯函数 `project()`；块只读追加，倒排/视图随时可按块幂等重建 | 双写点、并发丢键、切片后倒排指向失效行 |
| **I3 单一分类入口** | `classify(event) → {admitted, layer, kind, columns}` 是事件进消息流的唯一入口，正向准入白名单（`user/message`、`assistant/message` 的 `reasoning`/`text` 子项、`tool/call`、`tool/result`、`agent/inbox/spliced` 等）；`request/header`、`system/message` 等请求元数据与未识别类型进 `unknownTypeCount`，不产生索引项 | 宿主新增事件类型漏进块（含 `request/header` 162553B、`system/message` ~20.5KB 类快照） |
| **I4 单一召回出口** | `recall(query)` 是唯一取原文路径，持一个 `Budget{bytes, rows, hops}`；命中、邻域扩展、L2 展开、兜底全从同一预算扣，扣完 `TRUNCATED` + 剩余指针 | 多次 `--expand` 累计绕过单次回取上限；关系扩展扇出 |
| **I5 显式层与显式面** | 每次返回必带 `layer: "L0"|"L1"|"L2"` 与 `surface`；L0 兜底是「明确返回 L0」，不是「降级成别的层」 | 静默降级成摘要；`current/shadowed/log-only` 取错面 |
| **I6 根唯一** | `resolveArchiveRoot()` 一次 `resolve + normalize` 定根，索引行 `logPath` 绝对化；写侧/读侧都调它，路径判定锚点显式 | 副本 cwd 与主仓 root 落点分叉 |
| **I7 静态前缀** | `prompt.section` 的 `text` 只收恒定字符串/字符串数组；状态、台账、信件、锚点、时间等现算事实一律走尾部追加消息或工具按需读，不进 system prompt 前缀 | 13:10 用户裁定：`lib/preset.js:45-51` 主管锚点这类动态段每轮改前缀，660 次 prompt rewrite / 70.47M tok re-billed；杜绝「内容变了 → 前缀断 → tools 与历史全重付」 |

一句话核心：**单一真相 + 单向派生 + 单一分类入口 + 单一召回出口 + 显式层 + 唯一根**。§八八条隐患里六条源于「内容副本 / 双写点 / 多出口」，收口后不再需要后期补丁。

## 二、八条隐患的消解对照

| §八 # | 架构消解 | 还需保留的运行期措施 |
|---|---|---|
| 1 seq 阴影面 | I1（块无正文副本）+ I5（显式 surface）+ 索引项存 `(logPath, seq, surface, sourceEventSeqs)` | 宿主 `session_event_read(seq)` 按面过滤；demo 断回取 hash |
| 2 元数据类型漂移 | I3 正向准入 | `unknownTypeCount` 上限告警 |
| 3 总预算绕过 | I4 单次 `Budget` 贯穿展开 | 总预算值 64KB 可调 |
| 4 倒排/块并发 | I2 纯函数投影 + 幂等重建 | 追加序号保证单写者；`sha256`/计数校验作发现手段，不作同步手段 |
| 5 关系扇出 | I4 `hops ≤ 1`、`rows` 扣减；边只是索引项列 | token 限结构化词 |
| 6 zstd 延迟 | I4 唯一取原文路径 = 宿主原生 API；块存 seq 不存字节偏移 | 帧缓存是可选加速，不进正确性依赖；demo 测真实耗时 |
| 7 兜底静默降级 | I5 显式 `layer` + `degraded` 字段 | 无 |
| 8 写读根不一致 | I6 | 测试让写侧 cwd=副本、读侧 root=主仓断言同根 |

## 三、模块与接口（最小 diff）

- 新增 `lib/memory-blocks.js`：`classify` / `project` / `recall` / `resolveArchiveRoot` / `expand`（纯函数，无状态单例）。
- `lib/concerto-memory-events.js`（`rollEvents` 按月下沉）**不动**：它写的是 L0 摘要热层，与块投影两条独立写入线。
- `lib/index-child-end.js:456-458`（`appendEvent` 旁）挂一条只读追加触发；或由 `memory-blocks` 直接读宿主日志增量投影，二选一在开工时按现场写侧定，报告需写明选了哪条。
- `code_memory query` / `lib/tools-concerto.js` 接 `recall(query, budget)`，旧 `queryEvents` 线性扫保留为 L0 路径并显式标层。
- 落盘物：`archive/blocks/<scope>/<period>[-n].jsonl`、`archive/blocks/<scope>/<period>[-n].meta.json`（块行里没有的索引字段旁注）、`archive/index.jsonl`、`archive/terms/index.json`（派生物，可重建）。写侧同步宿主日志时把 `time`（毫秒）归一成 `ts`、缺 issue/sid 时补会话 sid；索引按 `logPath` 合并，多会话同步互不抹掉；块路径必须落在 `archive/blocks` 内。同一 `scope×period` 被不同 `logPath` 同时投影时不再冲突：后到者的块路径/块 id 追加 `logPath` 归属短哈希（`<period>~<hash>.jsonl` / `<scope>:<period>~<hash>`），两份块共存且 `rebuild()` 逐字节一致（#292 返工）。同批块因路径冲突改名时，`carryIn`/`carryOut` 的改名映射作用于整批所有块（含未改名块），返回对象与盘上 meta/index 一致。宿主会话日志是多帧 zstd 且尾帧可能半写：按帧头魔数逐帧解码、丢弃坏尾帧，前面完整帧事件照常读回与落盘；缓冲非空且一帧都解不出时明确抛错，不写半行垃圾。写侧整段读-改-写由 `lib/fs-lock.js` 的跨进程目录锁 `archive/.archive.lock` 保护（带超时与陈旧锁接管）；`index.jsonl` 的坏 JSON 行/读取错误一律上抛拒绝覆盖，只有 ENOENT 当作空索引；同一 `logPath` 再同步即便产出 0 块，也按该 `logPath` 归属清掉旧块、旁注与索引项。

### 注入分层（用户 12:31 拍板：小于 6 行够用，但要分成多层提醒）

用户口径（m33663）：「小于6行确实够用了，但是我觉得完全可以分成多层提醒告知模型，有多少块可以查，怎么按需查」。注入的不是块内容，而是**规模 + 查法**，按需要深浅分三层；常驻总量 ≤6 行（R0 ≤3 + R1 ≤3），R2 零常驻。

| 层 | 何时出现 | 内容 | 行数 |
|---|---|---|---|
| **R0 常驻** | 每轮 | 规模 `N 块 / M 行事件 / 时间 A–B`（原文本落盘，不占上下文）；入口 `code_memory query --q "<关键词>"`（默认前 20 条 + preview、按 seq 回取整行）；展开 `--catalog` | ≤3 |
| **R1 触发展开** | 首次召回 / #279 标签命中 | 目录：最近 3 块 `bId seqFrom–seqTo` + 时间跨度；层义 `L0 精简历史 / L1 叙事(含 reasoning) / L2 工具调用(按 turn.step.callId)`；可查列 `layer/ts/surface/issue/sid/callId` 与一跳边 `ts,turn,step,callId,l2,issue,sid,layer` | ≤3 |
| **R2 用法** | `--guide` 或首次 `--full` | 预算四条（`MAX_INLINE_BYTES=4096` / `MAX_RECALL_BYTES=32768` / `preview ≤200 字` / `TRUNCATED` 分段回取）；`--full <seq>` 整行、`--meta <seq>` 请求头/prompt 快照、`--no-reminders` 排除 `<system-reminder>`、`--l2` 展开工具组；降级 `degraded:"L0 only"` | 按需，不计常驻、不进 `recall` 返回结构 |

- **单一装配点**：`renderReminder(phase, stats) → string[]` 是提醒文本唯一产生处；`lib/preset.js` 注入段只调它，不拼块目录字面量（I3 的分类入口思路延伸到注入侧）。
- **派生而非副本**：规模与目录数字从 `archive/index.jsonl` 的 `blocks` / `seqFrom` / `seqTo` 现算（I1/I2），索引变则提醒变；提醒字节计入 `Budget.bytes`（I4）；每段标 `hintLayer`，L0 兜底仍标 `degraded`（I5）。
- **复用 #279 按标签按需注入**决定 R1 出现时机，不新开固定段；R2 由命令层调 `renderReminder("R2", stats)` 直接输出静态说明（零正文、零 `Budget`、零 `layer`），不混进 `recall` 返回结构。R0/R1 各几行是旋钮，合计不越过 6 行。

### 架构反思（用户 12:40：「还是那个问题，有没有隐患」）

**根源**：提醒层是继 `日志 → 块投影 → 倒排/视图` 之后新引入的**注入侧派生线**，原 I2 只约束了前三者；不改机制、只在文案层自律，就会再长出一份真相。以下按会咬人程度排，每条给机制收口，不列运行期补丁。

| # | 隐患（机制层） | 收口 |
|---|---|---|
| 1 | **提醒自己变成被检索的事件**：`lib/preset.js` 注入内容以 `user/message`/`agent/inbox/spliced` 形态落盘（实测 `allReminderLines=149`），`classify` 白名单会把 R0 收进 L1，632 轮 × 3 行自我引用噪声 | 把 `renderReminder` 显式并入 I2 派生链（`日志 → 块投影 → 倒排/视图/提醒`），提醒打 `derived`；I3 对 `derived` 零索引项、单列 `hintSkipped`。**根源**：派生线未纳入正向准入 |
| 2 | **R1 抢首次召回额度**：提醒字节计入 `Budget.bytes`，首次 query 的命中被目录挤空，「想查时只拿到说明」 | I4 预算分账：`hintBudget` 与 `hits` 分开扣，命中优先；`TRUNCATED` 只对命中段。**根源**：说明项与取原文项混用同一预算 |
| 3 | **每轮 R0 打断前缀缓存**：规模按行数现算 → 每轮数字都变 → 宿主提示词缓存逐轮 miss（本会话 ACP cache 老问题） | R0 规模按**块粒度**派生（5000 行/片才变一次），行数只在 R1 展开时给；块号不变则 R0 逐字相同 |
| 4 | **根不一致**：I6 只管块落盘，未管提醒读哪棵树 | `renderReminder` 必须从 `resolveArchiveRoot()` 拿的同一 `archive/index.jsonl` 读；验收让写侧 cwd=副本、读侧 root=主仓 |
| 5 | **R2 语义污染**：用法说明混进 `recall` 返回结构，破坏 I5「每次返回必带 `layer`/`surface`」的断言 | R2 走独立 `renderReminder("R2")` 由命令层输出，零 `layer`、零预算（已改正上表 R2 行） |
| 6 | **两个「层」撞名**：I5 `layer` = L0/L1/L2 精度层，`hintLayer` = R0/R1/R2 提醒层，实现者互换即静默降级 | 字段名固定互斥：`layer` 只属召回返回，`hintLayer` 只属提醒；验收断言不可互换 |
| 7 | **查法字面量过期**：R0 写死 `code_memory query --q`，工具改名（#287 全仓改名先例）后提醒变死命令 | 命令名从 `lib/tools-concerto.js` 注册项/单一常量 `COMMANDS` 生成，改回硬编码必红 |
| 8 | **标签准入失守**：R1 触发若读台账自由文本标签，等于数据内容决定提醒层准入（I3 同类） | 触发只读 `phase` 与 `hintLayer` 两个枚举；#279 决定「注不注」，不决定「注什么」 |
| 9 | **目录被当全量**：R1 只给最近 3 块，模型误以为目录穷尽 | 目录带 `shown/total/truncated`，与召回 `TRUNCATED` 同形 |

与 I1–I6 的关系：不是新增第七条不变式，而是把**提醒层接进已有的 I2/I3/I4/I5/I6**（派生链、正向准入、预算分账、层名隔离、根唯一）。I1 的「块无正文副本」对提醒同样成立——提醒只有计数与命令，无正文。

### 位置与缓存成本（用户 12:43：「这个注入为什么不放在最后？只增加一点点的输入成本」）

实测（`acp_cache` summary，`cs-16ql9mb`，4334 requests）：`total input 542.41M tok / cached 444.72M`（hit 82.0%）；miss 分解 `new content 6.61M`（~1526 tok/req fresh append）、`compress re-pay 2.30M`（374 folds）、`upstream-ttl-or-client-rewrite 88.78M`；`CACHE INVALIDATION` 里 **prompt rewrite 660 次 = 70.47M tok re-billed**，占 charged 71.47M 的 98.6%；`BODY STABILITY` 4288 对：`0 byte-identical`、`tail-append 0`、`mid-history 1090`、`tail(params/notes) 3196`。

- **结论**：前缀缓存按前缀，稳定前缀 + 尾部追加只付尾巴；用户说的「一点点」就是那 1526 tok/req。现状把动态事实放进 `systemPrompt.section`（`lib/preset.js:26-43`/`lib/preset.js:53-65`/`lib/preset.js:45-51`/`lib/preset.js:117-148`，order 3060/3070/3065/3055，都排在 `TOOL_SUBAGENT` 附近、消息历史之前），`text()` 每轮惰性重读 `state.md`/`live.json`/`pendingLetters`，返回值一变，其后 tools + 全部历史一起重付 → 70.47M。`lib/preset.js` 的 ponytail 注释已记下这个取舍：「这段在 system prompt 前缀里，state.md 一变就掉 cache；只在心跳时变，可接受」。
- **机制收口**：注入层只保留恒定文本；动态事实按内容 hash 缓存、变了才换；换的那份从 `prompt.section` 挪到**请求尾部**（`agent/inbox/spliced` 的 `start` 指向消息数组末尾，或 `ctx.inject` 的尾部消息），不进 `tail(params/notes)` 区。核对口径（非机器闸，按 13:37 裁定）：BODY STABILITY 的 `tail-append > 0`、`mid-history` 下降、prompt rewrite 次数下降。
- **边界**：88.78M unattributed 主要是上游 TTL/eviction 与 client wire rewrite，挪尾部修不了。承诺只到 prompt rewrite 这 70.47M，不承诺 82% → 100%。

**隐患反思（按 12:40 纪律）**，按会咬人程度：

| # | 隐患 | 机制收口 |
|---|---|---|
| 1 | 「最后」的定义陷阱：`prompt.section` 的 order 只在 system prompt 内部排序，system 段最后 ≠ 请求最后；它后面还有 tools + 全部消息历史，注入一变这些全重付 | 用 outbound body 的 divergence class 断言落点在 tail 区，而不是看 order 数值 |
| 2 | 尾部 `params/notes` 区会触发 provider 按 `reasoning effort` 重分区（#3803，实测 `tail(params/notes) 3196`） | 提醒作为**消息内容**追加，不进 sampling params 区 |
| 3 | 尾巴注入进消息流后被 `classify` 当 `user/message` 收进 L1 的概率比放 system 段更高（反思 1 的自我引用噪声加剧） | `derived` 标记 + `hintSkipped` 白名单，验收 10 补「尾巴注入样本」用例 |
| 4 | 指令效力：尾部提醒可能被下一轮工具结果冲掉 | 每轮重新追加（本就是每轮），带 `hintLayer`，不做跨轮状态 |
| 5 | 上游 TTL/eviction 造成的 miss 与位置无关 | 写进边界，不把 82% → 100% 当验收目标 |
| 6 | `prompt.section` / `ctx.inject` / `agent/inbox.spliced` 是宿主 API，落点行为需读宿主实现确认 | 开工前读 `F:\DSH\resources\app.asar\dsh\` 的 prompt 拼装与 inbox splice 实现；未读前标「未执行」，不靠猜 |

**根源 vs 表面**：表面是「注入行数/放在哪一段」，根源是**注入层把每轮变化的动态现场塞进了前缀**。分层提醒（R0/R1/R2）与块粒度派生只解决了「变多快」，没解决「变在哪」；把变化挪到请求尾部才是堵机制。

### 归因口径（12:48：「这就是为什么我这个会话缓存命中只剩 81% 的原因？」）

**observation（`acp_cache` summary 实测）**：miss = 542.41M − 444.72M = **97.69M**（18.0%）；分解 `new content 6.61M`(6.8%)、`compress re-pay 2.30M`(2.4%)、`upstream-ttl-or-client-rewrite 88.78M`(**90.9%**，工具注明 kernel 分不清上游 TTL 过期/驱逐与 client wire rewrite)。`CACHE INVALIDATION`：charged 71.47M，其中 `prompt rewrite 70.47M (660)`、model switch 368.8K、restart/refork 628.5K；`unattributed 17.31M`。另有 `CACHE SEAM 149 samples 13.58M`（无归因的 mid-history prefix breaks）、`PROVIDER-SIDE MISS 12 samples 1.03M`（前一轮消息列表逐字节保留、10 分钟内到达的反常 provider miss）。

**verified**：70.47M（占总 miss **72.1%**）确属「host 重写 system prompt」这一类，与本单要改的机制同类；`tail-append 0` 说明当前连「只在尾部追加」都没发生。

**hypothesis（12:59 段级 diff 后：部分验证；「660 次全由四段造成」仍不作结论）**：660 次 prompt rewrite 全由 `lib/preset.js` 四段 `text()` 重读造成。宿主自身注入段（时间采样、scenario_skills、规则层 13 条、台账摘要、主管锚点、workspace memory）与 `mid-history 1090` 的中段改写都可能贡献；报告只给 system prompt 的**整体 hash** 前后值（如 `e58a3bdce66cf671 → a59836846a4cafa4`），没有段级差异。下方补了本地日志的段级实测，已证实其中一段确会改写前缀；其余 659 次的逐次归因仍未执行。

**可修上限**：把动态事实挪到请求尾部，理论上限只是 70.47M 里由插件贡献的那部分；`17.31M unattributed`、6.61M new content、2.30M compress re-pay 不随位置改善。compress re-pay 净收益 `+11310.87M tok`（374 folds 全部 PAID BACK），别为提命中率去砍压缩。

**未执行**：段级归因（比 prompt hash 前后差）。下一步 `acp_cache detail:"full"` 取最近窗口的 line items 与 fold 明细，再对宿主 `request/header` 里的 system prompt 段做 diff。

**隐患反思**（按 12:40 纪律）：① 把 88.78M 全算到插件头上 → 改错地方（挪完仍 82–85%），机制收口：验收 13 用 divergence class 与 prompt rewrite 计数、**不以 hit% 单独作验收**；② 为提命中率关压缩看似省 2.30M，实则丢掉 +11310.87M 净收益，机制收口：fold economics 的 net 作约束；③ 整体 hash 无法证伪「已修好」，机制收口：段级 diff 列为开工第一步，未执行就标未执行。

### 前缀变化的段级实锤（12:59：「前面注入导致改变前缀是什么引起的？」）

`acp_cache detail:"full"`（4346 requests）原话：`prompt rewrite: 70.47M (660) — host rewrote its system prompt between requests (#2350)`；`BODY STABILITY` 4300 对 `0 byte-identical`，`head<1KiB 2`、`tail-append 0`、`mid-history 1092`、`tail(params/notes) 3206`；`model switch 368.8K (2)`、`restart/refork 628.5K (6)`，`effort/key/projection/wire/upstream switch` 全 0；`CACHE SEAM 149 samples 13.58M`、`PROVIDER-SIDE MISS 12 samples 1.03M`、`ORPHAN CLEANUP SEAM 2 samples 151.9K`、`ABORT-CORRELATED 86`。

**本地段级 diff（本轮执行）**：`zstd.exe -d -c` 会话日志取相邻两条 `system/message` 快照（`seq=9`/`seq=198`，正文 19961/20003 字符），比对 `data.message.content[0].text`：首个差异 `firstContentDiff=15476`，落在**主管锚点的台账摘要**里 —— A 为 `- state：RUNNING 0 / REVIEW 0 / APPROVING 0 / READY 0 / DONE 98 / FAILED 4` 与 `### 台账摘要 RUNNING 0 … DONE 126 / FAILED 4`；B 为 `### 台账摘要 RUNNING 1 … DONE 126 / FAILED 4` 并新增 `#135 RUNNING mergeWor…`。`request/header`（`seq=16/200/215`）三份同为 162553B、只含 `config/adapterDefaults/tools`，没有 system 字段，证明 system prompt 由 `system/message` 单独承载、每轮重建。

**因果链（verified 部分）**：`code_op set` / 合并闸 / `code_role_heartbeat` 改 `issues.json`、`live.json`、`.Concerto/memory/roles/director/state.md` → 下一轮 `lib/preset.js:45-51` 的 `prompt.section`（order 3065）`text()` 重读并现算锚点 + 台账摘要 → system prompt 正文在 15476 字符处字节变化 → 按前缀命中的缓存从该点断开，其后 tools 定义与全部历史重付（单次 `attributed` 100–165K tok，660 次合计 70.47M）。`lib/preset.js` 注释自承：「这段在 system prompt 前缀里，state.md 一变就掉 cache；只在心跳时变，可接受」——这是设计取舍，不是偶发故障。另外三段（`lib/preset.js:26-43` 记忆/规则层、`lib/preset.js:53-65` 信件、`lib/preset.js:117-148` 纪律）同属每轮读盘的 `prompt.section`，是同类候选。

**不是它引起的**：`user/message seq=14` 的 `<scenario_skills>` 状态块与 `seq=15` 的 time-context 快照是 `surfaceOp:"append"` 的尾部 user 消息，落在 `tail(params/notes)` 区，不改前缀；`head<1KiB 2` 只有 2 次 model/tools/sampling 变更，量级 368.8K。

**隐患反思**（按 12:40 纪律）：① 把 660 次全归到四段 `prompt.section`，会漏掉 `mid-history 1092` 的中段改写与 `CACHE SEAM 149`，机制收口：以逐次段级 diff 计数作验收，样本只证明一段；② 只把锚点段挪到尾部而不改其它三段，前缀仍会由信件/规则层变化断开，机制收口：四条 section 统一走「恒定前缀 + 尾部追加」；③ 用 `hit%` 判断改好没改好会撞上 TTL/eviction 噪声，机制收口：验收 13 用 `tail-append > 0`、`mid-history` 下降、`prompt rewrite` 计数下降三项。

### 归属判定（13:06：「这个引起源是我们自己的插件是吗？」）

**是，段级实锤的那一处属于本仓插件**：`package.json:2-3`  `"name": "concerto"`、`"version": "0.2.0"`；`lib/preset.js:45-51` 注册 `prompt.section({ name: 'concerto: director anchor', order: base-35|3065, text: (context) => ... })`，`text()` 每轮 `roleStateSectionText(repoRoot, 'director')` + `liveSummaryText(readLiveSync(repoRoot))` 现算 —— 15476 处差异的 `- delta/- state/- risk/- next` 与 `### 台账摘要` 正是这段的产物。`lib/preset.js` 自承取舍：「这段在 system prompt 前缀里，state.md 一变就掉 cache；只在心跳时变，可接受。要更省 cache 就改成工具按需读，但那样换会话第一眼又接不上」。

**但「660 次全是本仓插件」未证实，改写动作在宿主**：报告口径是 `host rewrote its system prompt between requests (#2350)`，`system/message` 986 条逐轮快照由宿主产出、`request/header` 只带 config/tools；宿主自身注入段（时间采样、scenario_skills、规则层、workspace memory）与 `mid-history 1092`、`CACHE SEAM 149 samples 13.58M` 都可能贡献。四段里 `lib/preset.js:117-148` 的 'concerto: copy discipline' 的 `text` 是静态字符串数组（不引起变化），动态的是 `lib/preset.js:26-43` 记忆/规则层、`lib/preset.js:53-65` 信件、`lib/preset.js:45-51` 主管锚点。

**结论**：主因归属本仓 concerto（有段级证据、有源码自承），修它应在**本仓开单**把动态段搬出前缀；不需要改宿主，也不需要停用那两个尾部注入。**未执行**：660 次的逐次段级归因（样本只证明锚点段一次）。

**隐患反思**：① 把 `host rewrote` 读成宿主自身缺陷 → 去错仓库改代码，机制收口：以 `section.name` 与 `package.json` 归属作判据；② 把四段一并当动态源 → 误删静态的副本纪律段，机制收口：按 `text` 是函数还是数组分类；③ 只修锚点段就宣布修好 → 另两段动态 `text()` 仍会断前缀，机制收口：验收 13 + 逐次段级 diff 计数。

### 现场注入位置对照（12:52 取证：「没完成的插件注入 skill 与时间感知注入分别在哪」）

会话日志 `cs-16ql9mb/session.v4.jsonl.zstd` 前 20 行（`zstd.exe -d -c`）：

| 注入 | 事件形态 | 落点 |
|---|---|---|
| `<scenario_skills>` 状态块 | `user/message` `seq=14`，`source.kind:"scenario-skills"`, `form:"status"`, `digest:'["apk-reverse","ego-browser"]'`, `surfaceOp:"append"`, `role:"user"`，703B | **消息流尾部追加的独立 user 消息**，紧接 `request/header` `seq=16` 之前；内容恒定（digest 不变则文本不变） |
| 时间感知 | `user/message` `seq=15`，`source.kind:"time-context"`, `form:"snapshot"`, `sections:[{name:"time-context",text:…}]`, `surfaceOp:"append"`, `role:"user"`，803B | **同一位置、紧随 skill 块之后**；内容每轮变（`Time sampled while preparing turn N, step M` / `Browser time zone` / `Elapsed`） |
| 交接书 | `agent/inbox/spliced` `seq=5`，`target:"next-turn"`, `start:0`, `inserted:[{role:"user", source.kind:"user", rpcId:"cs:cs-16ql9mb:1bwjm17"}]` | **插到下一轮消息数组最前面**（`start:0`），一次性 |
| 本插件四段 | `lib/preset.js:26-43`/`lib/preset.js:53-65`/`lib/preset.js:45-51`/`lib/preset.js:117-148` 的 `prompt.section`，order 3060/3070/3065/3055 | **system prompt 前缀段**（`TOOL_SUBAGENT` 附近、tools 与历史之前） |

- 结论：两类注入**已经在请求尾部**（`surfaceOp:"append"` 的 user 消息），与 `prompt.section` 前缀段是两个位置；时间注入是每轮变化的尾部内容，skill 状态块是恒定的尾部内容。它们对应 `BODY STABILITY` 的 `tail(params/notes) 3196` 区（报告 `tail-append 0`），所以 70.47M prompt rewrite 不能算到这两者头上。
- 插件侧：`@deepseek-ai/dsh-skill`、`@deepseek-ai/dsh-skill-filesystem`、`@deepseek-ai/dsh-upstream-skills` 是宿主内置（`plugin_manager list_plugins` 全 `enabled:true`/`fiberPhase:"active"`）；`cordis_inspect Config.listConfigs` 前 100 条无用户自装插件，共 311 条。`<scenario_skills>` 的 `source.kind:"scenario-skills"` 属宿主技能状态注入器，非本仓 `lib/preset.js`。「没完成的插件」身份未由这两份目录证实，需 `plugin_manager list_plugins` 余下 209 条或 `Config.listConfigs` 余页再核（**未执行**）。
- `F:\DSH\resources\app.asar\dsh` 用原生 grep 报 `IO error for operation on F:\DSH\resources\app.asar\dsh: 系统找不到指定的路径。 (os error 3)`；按 `dsh-doc/references/locate-docs.md`，ASAR 内文件须用 Host read 工具或 `DSH_NODE_EXECUTABLE` + `ELECTRON_RUN_AS_NODE=1` 读，原生 grep/glob 不行。

**隐患反思**：① 把 `surfaceOp:"append"` 当成 `tail-append` 命中（实测 `tail-append 0`）→ 误判「已优化」，机制收口：一律以 BODY STABILITY 的 divergence class 为准；② 恒定 skill 块每轮重复 703B × 4334 ≈ 3MB，是可省开销但非失效源，别拿它解释 70.47M；③ 「没完成的插件」身份未证实就按猜测停用，会关掉宿主内置 skill 链，机制收口：先查完插件目录余页再动，未执行就标未执行。

## 四、怎么做（施工单五步）

1. 实现 `lib/memory-blocks.js` 六个纯函数、`Budget` 与 `renderReminder`，先写 I1–I6 的六条 `assert` 自检（模块 `demo()`，按本仓纪律用 `node lib/memory-blocks.js` 真跑，不靠测试套件代跑）；`classify` 白名单按 12:24 补测口径排除 `system/message`、`request/header` 与 `derived` 提醒消息。
2. 接写侧投影：按 `seq` 区间 5000 行/片追加块，索引行写 `seqFrom/seqTo`、`logPath`（绝对化）、`l1Count/l2Count/l2Bytes`、`unknownTypeCount`、`sha256`；`classify` 正向准入，`layer` 落 L1/L2，`content[].type` 子项拆索引行（`reasoning`/`text` 归 L1、`tool-call` 只记 `l2` 指针）。
3. 接 `recall`：谓词归一化（时间/issue/sid/角色/路径/自由词）→ 倒排命中 → `expand(hits, edges, budget)` 一跳邻域 → 按 `ts` 归并 → 按 `layer` 截断；返回带 `layer`、`surface`、`degraded?`、`TRUNCATED` 与剩余 seq 指针。
4. `docs/memory-blocks-design.md` §一/§四/§七同步为「seq 区间块 + 索引列/边 + 注入分层 R0/R1/R2」定稿口径（§七 第 1 条由待拍改为已拍）；`docs/collaboration.md` 若有块目录说明一并核；`path:line` 按改动后的树 `grep -n` 重取；新增 `changelog.d/<id>.md` 碎片。
5. 扩 `test/` 的验收用例（见下），跑 `node lib/memory-blocks.js` 与两文件用例；全量 `npm test` 由合并闸测试闸在合并树上跑，副本里不跑全量。

## 五、验收（硬，改回旧实现必红）

1. I1：块文件里出现任何正文文本（除 `derived` preview / 结构列）即失败；阴影面事件回取 `surface` 与索引项一致。
2. I2：删掉 `archive/terms/` 后 `project()` 重建结果与删前逐行相同；块只追加、写两次同输入结果幂等。
3. I3：构造一个未知 `type` 事件，断言零索引项且 `unknownTypeCount` +1；`request/header` 构造一份 162553B 样本、`system/message` 构造一份 20492B 样本，均断言零索引项。
4. I4：单次 query 连续展开 10 组 L2，总回取字节 ≤ 预算且返回 `TRUNCATED` + 剩余指针；`hops=2` 请求被限为 1 跳。
5. I5：L0 兜底返回必带 `layer:"L0"` 与 `degraded:"L0 only"`；L1/L2 返回必带 `surface`。
6. I6：写侧 cwd 设副本、读侧 root 设主仓，断言 `resolveArchiveRoot()` 落点相同；`a/../b` 与尾斜杠变体不越界。
7. 端到端：关键词「合并失败」命中 L1 后一跳扩展到同 `(turn, step)` 的 `tool/call`/`tool/result` 指针，默认回 preview + seq，`--expand` 才给正文段。
8. 提醒分层：`renderReminder("R0", stats).length ≤3`、R0+R1 ≤6 且带 `hintLayer`；R2 只在 `--guide`/首次 `--full` 返回；`lib/preset.js` 注入段无硬编码块目录字面量（单一装配点）。改回 24 行固定目录必红。
9. 提醒派生：改 `archive/index.jsonl` 的块计数后 R0 规模数字随之变；提醒字节计入 `hintBudget`、与 `hits` 分账且命中优先，`TRUNCATED` 只对命中段。
10. 反思 1/2/6：`classify` 对 `derived` 提醒零索引项、`hintSkipped` +1，造 632 轮重复注入样本断言块内无提醒文本；R1 展开时连续展开 10 组 L2 仍返回 ≥1 条命中（`hintBudget` 与 `hits` 分账）；提醒段只带 `hintLayer`、召回返回只带 `layer`。
11. 反思 3/4/7：索引行数变化但块号不变时 R0 文本逐字相同；写侧 cwd=副本、读侧 root=主仓断言 `renderReminder` 与 `resolveArchiveRoot()` 同根；命令名取自 `lib/tools-concerto.js` 注册项，改回硬编码字面量必红。
12. 反思 5/8/9：`recall` 返回结构不含 R2 说明项；触发只读 `phase`/`hintLayer` 枚举（塞自由文本标签不改变输出）；R1 目录必带 `shown/total/truncated`。
13. 位置与缓存：构造一份变化后的现场摘要，断言注入文本落在 outbound body 的 tail 区（divergence class = `tail-append`）、`prompt rewrite` 计数不增；提醒样本作消息内容追加而 `classify` 仍零索引（与验收 10 同源）；把提醒塞进 params 区的实现必红。**不以 hit% 单独作验收**，同时断言 fold economics 的 net 不下降。
14. I7 静态前缀（**仅本次修复的核对，不进合并闸**）：改完后核对 `lib/preset.js` 全部 `prompt.section` 注册的 `text` 为字符串/字符串数组，动态段已迁到尾部追加或工具按需读；静态段（`'concerto: copy discipline'`）保留不动。用现有 `code_constraints check` 跑一遍确认无新 FAIL 即可，**不新增 `dynamic-prompt-section` 判据**。

### I7 的落地边界（13:37 用户裁定，替代 13:10 的「机器闸出口」）

- 用户原话（13:37）：「现在这个是之前的设计缺陷，修复一次后后续不在复发，不应该在机器闸加，要加也只是做一个检测，不硬拦，但我觉得短期内没有这个必要」。据此撤回 13:10 写下的「待开单加 `dynamic-prompt-section` 判据」「改回动态段必红」「落地后改 `@gate:dynamic-prompt-section`」三处口径。
- **已保留**：工作区规则第 14 条（记意图与纪律，措辞改成核对口径、明确非合并闸）、I7 不变式（设计约束）、验收 14（**本次**改动的静态核对）、验收 13（**本次**修复效果的运行期核对）。
- **不做**：判据引擎新条目、合并闸硬拦、常驻检测。归宿声明改为 `@nongate:一次性历史设计缺陷，修复后无复发路径，按 13:37 裁定不加判据、不做检测`——不写空归宿，也不预留「以后落地」的出口。
- **与工作区长期纪律的冲突**：规则「教训必须落成机器闸，只写文档的视为未修」是通用纪律；本条由用户明确裁定为例外（历史缺陷、无复发路径），按「与当前代码/指令冲突时以本条为准并向用户确认」在会话里点明，规则层本身不改。
- **验收 13 与 14 的分工**（都只是核对，不是闸）：13 看运行期位置/缓存证据（divergence class、prompt rewrite 计数），14 看本次源码注册形态；两者都过说明这次修到位，不构成以后每单的硬闸。
- **隐患反思**（按 12:40 纪律）：① 把「不加判据」读成「不改代码」→ 缺陷原样留着，机制收口：本单改造 `lib/preset.js` 三段动态段是主交付，规则与 I7 只记口径；② 未来真出现新插件/新 section 的动态注入没有自动提示 → 按裁定短期接受，再现时再加**不硬拦**的检测；③ 把 13/14 写成常驻 `code_constraints` 判据 → 又回到被否的第三层，机制收口：两验收只在本次合并前跑一次，不进 `checkDiff`。
- **13:37 裁定的冲突处置（待用户确认）**：工作区长期纪律「教训必须落成机器闸，只写文档的视为未修」要求与当前指令冲突时「以本条为准并向用户确认」。本次按用户裁定走例外（历史缺陷、无复发路径），规则层本身不改；可选后续是把该长期纪律改成「有复发路径的教训落闸，一次性缺陷修复后只做核对」，**未执行**，等用户发话。

### 13:48 注入位置答复（开单前，用户问「user 是动态的，user 前或后应该都可以吧」）

- 结论：**两者都成立**。缓存前缀只到「第一个变化字节」为止；user 消息位于 system/tools 之后的消息流尾部，动态段不论在这条 user 之前还是之后，只要落在全部历史之后，前面的字节都不变。
- 三个前提：① 只追加不插入 —— `agent/inbox/spliced` 的 `start` 指向消息数组末尾，`start:0` 会把后面全部历史推走（`mid-history 1092`）；② 顺序每轮固定 —— 一轮在前一轮在后，同组内容位置交替会改尾部字节，落到 `tail(params/notes)` 3206 次，`tail-append 0` 说明现状一次都没做到；③ 放在 user 之后时模型把它当最新输入，按 #286 口径带 `[Concerto]` 之类来源前缀，插件事实不自称用户。
- 倾向放在真实 user **之后**：直接复用宿主 `surfaceOp:"append"` 的独立 user 消息通道（`<scenario_skills>` `seq=14`、`time-context` `seq=15` 已如此），不新造注入通道、不碰 tools/params 区。
- 核对口径（非判据、不硬拦）：`BODY STABILITY` 出现 `tail-append > 0`、`mid-history` 与 prompt rewrite 计数下降。
- 开单范围（**13:50 用户选「调整口径后再开」，施工单未提交，等新口径重写**）：一单改 `lib/preset.js` 三段动态段（`lib/preset.js:26-43` 记忆/规则层、`lib/preset.js:53-65` 信件、`lib/preset.js:45-51` 锚点）迁出 `prompt.section` 的 `text()`；`lib/preset.js:117-148` 静态段保留；含 `test/**`、`docs/**`、`changelog.d/**` 与验收 13/14 的本次核对。并发上限 4 用不上：同一文件并行分叉必冲突，一单最省。
- 顺序（用户 13:48 定）：**先做前缀变动修复，再排记忆层改动实现**；skill 主管会话那边的规则学习搁置。

### 13:59「所有注入全放 user 头」评估（用户追问「为什么不考虑」）

- 先纠正我上一轮的口径：之前只比了「user 之后 append」这一种，是因为宿主已有 `surfaceOp:"append"` 通道、改动最小；没有把「所有注入源统一到同一位置」拿来比，「全放 user 头」不是被否，是没进入比较。
- 「user 头」要分两种做法：
  - A **拼进真实 user 消息文本头**：坏。污染用户原话；会话标题（取首条 user）、摘要/压缩、回放、审计/搜索都把注入当用户输入；旧注入随历史被反复压缩、逐轮堆积；插件事实与用户授权混为一体。不建议。
  - B **作为独立 user 消息追加在消息流尾部、真实 user 之前**（消息流顺序：…历史 → 注入块 → 本轮 user）。缓存上等价于 `append`，只要落点在全部历史之后、每轮排序固定、不插历史中间（`agent/inbox/spliced start:0` 就是反面教材）。可行，且比「user 之后」更合理：用户的话压轴，注入不会拿到最高 recency 抢用户意图。
- 缓存层面「user 前」与「user 后」等价；真正的代价是**刷新频率**：现在动态段在 system prompt 里每 step 重算（多步工具循环中途也看得到状态变），挪到 user 头后只在 turn 边界刷新（tool loop 中途的 state/信件变化等下一轮才可见）。提醒、锚点、信件都按 turn 触发，够用；要即时性的 live 状态需另走工具按需读。
- 统一注入面候选：宿主 `<scenario_skills>`、`time-context`（现为 user 后 append，seq=14/15）；本仓 `lib/preset.js` 四段（`prompt.section` 前缀）；交接书 `agent/inbox/spliced`（现 `start:0` 插最前）；信件/锚点/记忆规则层；pozhang 的 AGENTS.md 注入。宿主人格、工具定义、规则文本留在静态前缀。
- 待拍：① 范围（哪些源纳入统一）；② 是否接受每 turn 刷新；③ 顺序定为「注入在真实 user 之前」还是保持「user 之后」。改完后核对口径仍是 `BODY STABILITY` `tail-append > 0`、`mid-history`/prompt rewrite 下降，不进合并闸。

### 14:03 用户口径定稿（「就本仓内容放到 user 头，时间感知这些默认追加到 user 尾部，之前不是说索引这块就是这么来吗？」）

- **本仓动态段 → user 头**：`lib/preset.js` 三段动态段（`lib/preset.js:26-43` 记忆/规则层、`lib/preset.js:53-65` 信件、`lib/preset.js:45-51` 主管锚点）迁出 `prompt.section`，改为独立 user 消息追加在消息流尾部、**排在真实 user 之前**；每轮顺序固定（…历史 → 本仓动态块 → 真实 user → 宿主尾部注入 → request）。刷新频率 = 每 turn 一次。
- **静态段留前缀**：`lib/preset.js:117-148` `'concerto: copy discipline'` 是恒定 `text` 数组，按 I7 保留在 `prompt.section` 不动（搬它只增 token，无缓存收益）。
- **宿主注入不动**：`<scenario_skills>`、`time-context` 保持现状（`surfaceOp:"append"`，user 之后，seq=14/15）；它们的内容由宿主生成，本单不改宿主。
- **索引归属**：用户提醒「之前不是说索引这块就是这么来吗」——指 `docs/memory-blocks-design.md` 与任务书 §三 的既有设计：记忆块索引/动态事实走**尾部追加**或工具按需读，与 `time-context` 同形态（user 之后）。所以将来索引注入口归「user 尾追加」类，不随本仓动态三段搬去 user 头。两处都在全部历史之后，缓存前缀都保得住；差别只在 recency 顺序与刷新点。
- **不在本单**：交接书 `agent/inbox/spliced` 的 `start:0`（跨会话投递，属来信层；改动另算）、宿主 skill/time 注入、记忆层实现（排本单之后）。
- **已按此口径开单 #289 并落 REVIEW（2026-12-15 14:16，副本提交 `d8fd1de`，审校中）**：三段动态段合成 `dynamicText(header)`，经 `ctx.on('agent/pre-step', …, { prepend: true })` 在每 turn `step === 1` 前插独立 user 消息（`role:'user'`、`source:{kind:'plugin',plugin:'concerto'}`、深度冻结、按会话记录已注入 turn 去重、空内容不注入、`reject`/`abort` 原样返回）；三段 `prompt.section` 已删，`concerto: copy discipline` 静态段保留且 `text` 为字符串数组。`node --test test/preset-inject.test.mjs test/preset-letters.test.mjs test/letters-archive.test.mjs` 23/23 通过。核对口径仍是 `BODY STABILITY` `tail-append > 0`、`mid-history`/prompt rewrite 下降，不进合并闸；运行期缓存收益**未实测**。
- 施工单偏离：第 6 步要求改本文件「14:03 已落地」，因本文件在主工作树是未跟踪文件、副本内不存在，worker 未能在副本改；由主管在主工作树补记本段（2026-12-15 14:17）。

### 记忆层接线落地状态（#292 / #293，2026-12-15）

- **写侧投影（#292 已落地；#318 已接线）**：`lib/memory-blocks-store.js` 的 `writeProjection` / `rebuild` / `readSessionLog` 与 CLI `--sync <logPath>` / `--rebuild [root]` 已落地；块落盘 `archive/blocks/**` + `archive/index.jsonl` + `archive/terms/index.json`，跨进程目录锁、原子写、坏索引 `INDEX_CORRUPT` 拒覆盖、块路径越界 `BLOCK_PATH_ESCAPE`；`test/memory-blocks-store.test.mjs` 覆盖。**#318 接线**：结算调用点自动投影本会话宿主日志（`lib/index-child-end.js:468`），`code_memory query` 前按当前/显式 sid 懒迁移（索引缺该 logPath / 为空 / 过期时补投影一次，`lib/tools-memory.js:13`、`lib/tools-memory.js:107`、`lib/tools-memory.js:148`）；过期判定按每份日志自己的投影水位（archive `.projection-state.json` 记 logPath → 源日志 size+mtimeMs + 完整 seq 范围 + 本日志产出的索引条目数 entries，不再比共享 `index.jsonl` 的 mtime；entries>0 而索引条目数对不上（index 被清空/条目丢失/`rm blocks` 后 rebuild）即判过期并重投影自愈，仅元数据日志 entries=0 不反复投影；`rebuild` 不为有块内容的日志留下无索引水位）；sid 经 `isSafeSessionId`（`lib/session-classify.js:253`）校验，定位入口 `findDshSessionLog`（`lib/session-classify.js:303`）按 resolve+relative 校验候选路径仍在 sessionRoot 内，非法 sid 不定位/不投影/不写索引；缺日志跳过、IO/解压失败只告警不阻断结算并显式降级 L0；仅含元数据（无 admitted 块行）的日志也在投影水位里带 path 登记（entries=0，投影后 `sessionProjectionNeeded` 返回 false，不每次 query 重复投影），read 层从水位补齐该日志候选与 sid；`projectHostSessionLog` 在展开 `opts` 之后写入定位到的真实 `logPath` 与定位 sid，调用方 `opts.logPath` 不能覆盖；`readSessionLog` 接收 `opts.sid`，宿主定位 sid 优先于目录兜底（`lib/memory-blocks-store.js:347`、`lib/memory-blocks-store.js:371`）。仍保留 CLI 手动同步/重建入口。
- **读侧召回（#293 已落地）**：`lib/memory-blocks-read.js`（`loadArchive` 读 `archive/index.jsonl` + `blocks/**`，并与 index 的 `count/bytes/sha256` 比对，对不上 `INDEX_CORRUPT`；`queryMemoryBlocks` 建 `Budget` 调 `recall`），`code_memory query` 在 `lib/tools-memory.js` 接线：有索引走块召回，报告显式打印 `layer`/`surface`（空命中=L0 + `degraded: "L0 only"`；默认 L1，仅 `layer=2`/`expand` 才出 L2；`hops` 上限 1；字节超限 `TRUNCATED` + `remainingSeq` + 截断提示；截断且无命中不再打印「没有命中」），并输出命中的 `refs.l2`（工具调用数 + 下钻入口）、`l2Pointers`、空命中 `catalog`；无 `archive/index.jsonl` 时显式回落旧 `queryEvents` 线性扫并标 `layer: L0` + `degraded: "L0 only"`。旧参数 `since/until/issue/text/limit` 映射进 `recall`；块行不含正文（I1），旧 `text` 子串额外扫 `events.jsonl` 摘要事件并单列 `L0 摘要事件命中`；块行也无 repo 列，`repos` 非空时工具层显式回落旧线性扫并按仓库收窄；`sid` 同时传入块召回、块路径的 L0 摘要扫描和无索引回落（`queryEvents` 新增 `sid` 过滤，热/冷会话文件按文件名归属，workspace 事件按自身 `sid`），跨会话结果不混入；非法 `since/until` 丢弃并警告。`queryEvents` 兜底语义未改，`recent`/`knowledge`/清单分支未动。`test/memory-blocks-read.test.mjs` 13 用例 + `node lib/concerto-memory-events.js` / `node lib/memory-blocks.js` 自检通过。
- **与设计稿的偏离（如实）**：`lib/memory-blocks.js` 保持纯函数库，读盘 IO 拆到 `lib/memory-blocks-read.js`（写盘在 `lib/memory-blocks-store.js`）；`queryEvents` 未改成两段式（仍在无索引时兜底）。原文回取 #318 已接线：`lib/memory-blocks-read.js:190` 的 `readEventBySeq` 只走 archive 索引登记的绝对 `logPath`（`readSessionLogLines` 解 zstd/明文并返回源 JSONL 原始行，不做 time→ts/补 sid 归一化），按索引中该 seq 的 surface 过滤（真实 DSH 日志没有 `surface` 字段，投影与回取都按 `surfaceOp:{op:"replace",startSeq,endSeq}` 推导面位：`lib/memory-blocks.js:354` 的 `eventSurfaces` 在 surface 顺序上原位替换并把被替换节点标 shadowed，链式替换保持；无显式 surface 时按宿主 `analyzeEventLog` 语义取缺省——surface 事件类型（system/developer/user/assistant/tool/result 消息）缺省 current，非 surface 事件（request/header、tool/call、compaction/summary、agent/inbox/spliced 等）缺省 log-only；current 查询不命中被替换行与 log-only 行，current 回取被替换或 log-only 的 seq 报 `SEQ_REPLACED`，shadowed 请求返回原文，log-only 请求返回对应原文（元数据仍按 meta 规则默认只给指针）；旧夹具显式 `ev.surface` 仍优先）；未显式指定会话时按已登记索引全量判定（块行未命中时按各日志完整 seq 范围判定是否存在，含被块行白名单排除的元数据事件；多份登记日志同 seq 命中报 `SEQ_AMBIGUOUS` 并给候选 sid，唯一命中返回并标 sid，超出范围才 `SEQ_NOT_FOUND`，不静默取第一条）；显式 sid/logPath 精确收窄（q.logPath/opts.logPath 必须是索引登记过的绝对路径，未登记路径拒 `LOG_PATH_UNREGISTERED`；工具层只在显式传 sid 或 logPath 时收窄，不隐式注入当前会话），仅业务事件白名单（`user/message`、`assistant/message`、`tool/call`、`tool/result`、`agent/inbox/spliced`）直接返回记录，其余（`request/header`、`system/message`、`plugin:*`、`type:'session'` 等骨架/未知类型）正向准入为元数据：默认只给指针、显式 `meta:true` 才回取（`meta`/`full` 兼容 q 与 opts，q 优先）；原始 event 无显式 surface 时按宿主语义推导（非 surface 事件 log-only，见上；请求面与事件面不一致报 `SEQ_REPLACED`），显式 `ev.sid` 与请求 sid 不一致不返回原文（`EVENT_NOT_IN_LOG`）；旧归档里无 header 日志按目录兜底记为 `session-<sid>` 时，显式 sid 查询按该别名匹配并回显请求 sid；预算沿用 `Budget` + `MAX_INLINE_BYTES`/`MAX_RECALL_BYTES`（`full`/`meta` 兼容 q 与 opts，q 优先），超限 `TRUNCATED` + `nextOffset` + `remainingSeq` 分段续取；`seq` 不存在 / 被替换 / 跨会话歧义 / 日志读不出各有错误码与提示，不伪造内容。`code_memory query` schema 增 `seq`/`logPath`/`meta`/`offset`（`lib/tools-memory.js:61`），回取入口在 `lib/tools-memory.js:116`，普通 L1 命中行带 seq 与 sid；自检 `node lib/memory-blocks-read.js`（`lib/memory-blocks-read.js:441`）。
- **注入侧提醒（#294 已落地）**：`lib/preset.js` 动态段末尾（letters 之后）调 `renderReminder('R0', { index })` 常驻 ≤3 行（仅 `index.length > 0` 时），本会话首次 `code_memory query` 置位进程内布尔后追加 `renderReminder('R1', { index })` ≤3 行（R0+R1 ≤6），R2 不进注入；触发表 `markSessionRecalled`/`sessionWasRecalled` 在 `lib/memory-blocks-read.js`（不落盘、不读自由文本），置位在 `lib/tools-memory.js` query 分支；缺/坏索引不注入、不抛；`test/preset-inject.test.mjs` 4 条 #294 用例。R1 触发为「首次召回」近似，未接 #279 标签命中。

## 六、约束与禁止

- 不改精度三层定义、不改召回协议四条硬上限的值（只把它们收进 `Budget`）；不动 `lib/concerto-memory-events.js` 导出签名与 `queryEvents` 兜底语义以外的字段。
- 不引入新依赖、不建图数据库；向量检索口子保留但本单不接。
- 不动 `lib/preset.js` 注入段之外的内容；注入已拍板为「≤6 行分层提醒（R0 ≤3 常驻 + R1 ≤3 触发展开，R2 仅显式查询）」，复用 #279 按标签按需注入机制，不新开固定行数段；实现后报告写明分层实装与 R0/R1 行数旋钮。
- 提醒是 I2 单向派生链的一环（标 `derived`、被 `classify` 排除）；`hintLayer` 与召回 `layer` 字段不互换；R2 不进 `recall` 返回结构（验收 9/10/12 同源，无互相作废条款）。
- `## 怎么做` 共 5 步，任何偏离必须在报告里显式写「偏离第 N 步：…」并说明理由。
- 开工第一步 `git merge main`；完工提交后落 REVIEW，实现者不写 `VERDICT:` 行。
- 写域显式含 `lib/**`、`test/**`、`docs/**`、`changelog.d/**`；有意删除走 `declaredDeletes`。
