# 记忆块设计：怎么分、怎么编号、怎么检索召回

> 行号按本单提交 `96c39b3` 取

> 状态：设计稿，待用户拍板后开工。落盘 2026-12-15 11:10 +08:00，11:30 按用户澄清改正全量口径，11:55 用户定稿**三层精度索引**（L0 精简历史 / L1 叙事 / L2 探究）。回应时间线讨论 `note-f6dc0859dd9448d1`。
> 定位：`docs/memory-architecture.md` §8 冷层升级的落地形态——底层全量记忆（**会话全部信息**）分块可召回、上层最近记忆会更新。只服务主管 `code_memory query`，不进派单 prompt。
> 现场：写侧 `lib/index-child-end.js:456-458`（`appendEvent`+`rollEvents`）与 `lib/concerto-memory-events.js:239`（按月下沉 `events-YYYY-MM.jsonl`，写归档→读回校验行数→再重写热层）；读侧 `queryEvents`:147 线性扫、`readRecentEvents`:131 尾 3 条；注入侧 `lib/preset.js:21-68`；索引层 `lib/concerto-memory-index.js` 目前只列旧 `.md`，与事件块无关。

## 一、块怎么分

**块 = 一个作用域（scope）× 一个时间窗内的会话消息索引**，一块一个 JSONL 文件，外加一行索引记录。类型不参与切分（类型是索引项字段，做块内过滤，避免「作用域×时间×类型」三维组合爆炸）。

- **作用域（第一维，决定召回边界）**
  - `ws`：工作区通用（跨仓库、跨会话的注入与全局事实）；
  - `s-<sid>`：会话作用域（该会话的全部消息，全量本体的主承载）；
  - `i-<issueId>`：单作用域（该单的实现、审校、合并消息，是 `s-` 的聚合视图）。
  - 一条消息可同时带 `issue`/`sid` 标签，但只归一个主作用域（按写入时的 `scope` 字段，缺省 `ws`；同时有 sid 与 issue 时按 issue 优先，sid 记标签）。跨作用域不合并块。
- **时间窗（第二维，决定粒度）**
  - 默认按月：与 `rollEvents` 现有按月下沉对齐，`period = YYYYMM`；
  - 切分阈值：单 scope 单月超过 `MAX_EVENTS = 5000` 条或 `MAX_BYTES = 2MB` 时按写入顺序切片 `-1/-2/…`；不建空块（无内容的月不产生块）；
  - 跨月事件按 `ts` 落月；月界与归档文件名同源，避免两套时间语义。
- **块内内容**：逐行「会话消息索引项」——`{seq, ts, layer, kind, role?, tool?, turn?, step?, callId?, offset, len, preview, l2?}`，覆盖该会话该月的**全部消息**（用户消息、助手消息、工具调用与输出、消息流里的系统注入、子会话结算、压缩标记）；派生事件层（`events.jsonl` 的 `ts/type/role/repo/repos/issue/sid/summary/details/tags`）另作热层/摘要，不冒充全量本体。文件尾部不写元数据；元数据只在索引行。`request/header`、`plugin:timeline/request|failure` 等**请求元数据不是会话消息**，不逐条进块索引（实测见 §六末，可按 `seq` 显式回取）。`layer` 见 §四「分层召回」；`assistant/message` 的 `content[]` 按子项拆索引行（`reasoning`/`text` 归 L1、`tool-call` 只记 L2 指针，不复制 arguments）。

### 切分边界与缓冲（2026-12-15 增补）

**结论：切分永远落在消息行边界，单条消息不会被切开；会「碎」的是叙事连续性（一个 issue/会话的活动跨两个块），用「软边界 + carry 指针」解决，不做内容复制、不做重叠块。**

- 硬边界只有一种：单条消息（如超长工具输出）超过 `MAX_BYTES`；发生时用 `offset/len` 分段，并在索引行记 `carryOut` 位置。
- 软边界（默认）：当月内达到阈值后不立刻切，继续写，直到「本 scope 当前活动流出现空档」——同一 issue/sid 连续消息之间间隔 ≥ 1 小时，或 scope 切换（issue 结束、会话结算），才切下一片；切点仍落在两条消息之间。
- 跨月同理：月界处若某 issue/sid 上月尾与本月头连续（间隔 < 1h），本月块头索引记 `carryIn: [{issue|sid, block, lastLine, ts}]`；上月块尾记 `carryOut`。查询按 issue/sid 命中时，用指针顺带读前块尾部若干行（默认 5 行，可按 `--carry N` 调），**只读不复制**，避免旧形态「报告存两份」的病。
- 块头尾的 `carryIn/carryOut` 只是指针，不占块内容；块仍只属于一个 scope、一个 period，归并排序在查询侧做（`ts` 升序），主管看到的是连续时间线。
- 「预留空白余量」不采用：块写完即封、只追加，预留空白只会让文件虚胖，且切片时真正需要的是「切在活动空档」，不是「切在容量 90%」。

## 二、块怎么编号

`blockId = <scope>:<period>[-<n>]`

| 例 | 含义 |
|---|---|
| `ws:202612` | 工作区 2026-12 整月 |
| `ws:202612-2` | 当月第 2 片（超阈值切分） |
| `s-cs16ql9mb:202612` | 会话 cs-16ql9mb 当月 |
| `i-287:202612` | #287 当月 |

- 前缀 `ws:` / `s-` / `i-` 单字符加稳定键；会话 id 原样保留（含 `-`），结构化字段在索引里，不靠解析 id 猜作用域。
- 编号单调：同 scope 内按 `period` 升序、片号升序；块写完只追加、不修改，编号可回放。
- 目录布局：`archive/blocks/<scope>/<period>[-<n>].jsonl`，与 blockId 一一对应；`scope` 里的 `:` 在路径里落成目录分隔（`s-cs16ql9mb/202612.jsonl`）。

## 三、索引行（唯一注入新会话的东西）

`archive/index.jsonl` 每行一条：

```json
{"v":1,"block":"i-287:202612","scope":"issue","key":"287","from":"2026-12-01T00:00:00Z","to":"2026-12-31T23:59:59Z","issues":["287"],"sids":["cs-287-mxmv0ofy-3"],"types":{"user":8,"assistant":14,"tool":9},"count":31,"bytes":18420,"l1Count":22,"l2Count":9,"l2Bytes":16384,"sha256":"…","logPath":"~/.dsh/sessions/<ws>/<sid>/session.v4.jsonl.zstd","path":"blocks/i-287/202612.jsonl","carryIn":[],"carryOut":[]}
```

- `types` 是计数不是内容；`count/bytes/sha256` 用于一致性校验（块被改动/删除时索引与块对不上，测试必红）；`logPath` 让跨工作区会话也能回取原文；`l1Count/l2Count/l2Bytes` 让第一层检索连「本轮有没有工具调用、多少字节」都不必展开 L2 就能看见。架构定稿以 [docs/memory-blocks-architecture-task.md](<./memory-blocks-architecture-task.md>) 的 I1–I6 与「注入分层 R0/R1/R2」为准，待拍两处见 §七。
- 索引行只追加；块切片时补新行，不重写旧行。
- 注入侧：**已拍板（用户 12:31）**「≤6 行分层提醒」——只注规模与查法、不注块内容，R0 常驻 ≤3 行 + R1 触发展开 ≤3 行 + R2 仅显式查询；详见 [任务书 §三 注入分层](<./memory-blocks-architecture-task.md>)。防规则层 44 条超预算重演。

## 四、怎么快速检索召回

**检索执行三步**（与下节「精度三层」正交，别混成一套「三层」）：

1. **索引过滤（O(块数)）**：`code_memory query` 的 `since/until/repos/issue/sid/role/text` 先落成索引行条件——时间窗、scope 键、issue/sid 集合、types 计数；候选块几十到几百行，毫秒级。
2. **块内过滤（O(块内行数)）**：候选块按「时间近 + 条件命中数」排序，逐块读 JSONL 行做精确匹配（text 子串、kind、role、tool、issue/sid），命中行返回 `{block, line, seq, ts, sid, preview}`；会话原文按 `seq` + 索引行的 `logPath` 回取（宿主 `session_event_read`/`session_event_search`，跨工作区兜底 zstd 解压），`issues/<id>.json` 的 report 是附带指针，不把全文塞进返回。
3. **词法倒排（可选，块建立时写）**：只对高频查询词建 `archive/terms/index.json`（单文件 `token → [{block,line,seq}]`，可删可重建；#292 实现口径），token 限于 issue 号、sid、角色名、文件路径、标签；不做全量词表。向量检索（#341）已接同一 blockId/seq 定位层，默认仍是词法、显式开启语义/混合（见下「多模式检索」）。块行不含的索引附加字段（`unknownTypeCount`/`hintSkipped`/`carryIn`/`carryOut`）落在块旁注 `archive/blocks/<scope>/<period>[-n].meta.json`，删 `index.jsonl` 后 `rebuild()` 仍能逐字节还原。宿主日志多帧 zstd 的坏尾帧在写侧读取时按帧丢弃（完整帧照常投影，一帧都解不出明确抛错），同批块冲突改名时 `carryIn`/`carryOut` 指针随改名映射同步到整批所有块，与盘上 meta/index 一致（#292 复审返工口径）。

召回协议：

- 默认返回前 20 条命中 + 每块命中摘要（块号、时间跨度、条数），避免一次拉全量；
- **硬上限（防工具原文/系统提示撑爆上下文）**：索引阶段记 `len`；`preview` 一律 ≤200 字；`len > MAX_INLINE_BYTES = 4096` 的行（典型是 `tool/result` 大输出、`request/header`）**默认不回取正文**，只回 `{block, line, seq, len, first200, segments:[{offset,len}]}`；要看全文必须显式 `--full <seq>` 或按 `offset/len` 指定段，单次回取总量上限 `MAX_RECALL_BYTES = 32768`，超出按段截断并报 `TRUNCATED`；`request/header` 类元数据还需显式 `--meta <seq>` 才取。这些上限是**召回层的机制**，不是「查询时记得别选大的」的自律。
- 命中为空时退化为「按索引返回最近 N 块清单」，让主管知道「有这些块可翻」；
- 每条命中带 `path:line` 与 `seq` 指针，`code_memory` 只读返回，不改块。

### 精度三层：L0 / L1 / L2（2026-12-15 11:55 用户定稿）

用户原话（m33539）：「可以通过速度和精度做分层索引总共可以分三层索引，最顶上那一级就是你之前提的精简历史」。

| 层 | 内容 | 载体 | 速度 | 精度 | 进入方式 |
|---|---|---|---|---|---|
| **L0 精简历史**（顶） | ≤120 字 `summary` 事件、最近记忆与主管锚点 | `events.jsonl`（`appendEvent`/`rollEvents`）、`live.json`、`roles/director/state.md`、尾 3 条 | 最快：常驻注入/尾读，O(1) | 最低：派生摘要，写入即丢原话与过程 | 默认注入、`code_memory recent` |
| **L1 叙事** | 用户提问 → 模型思考 → 模型回答 | 块内 L1 索引项 + 宿主 `session_event_read(seq)` 回取 | 中：索引过滤 → 块内匹配 → 按 seq 取 | 中：原文逐条，无工具正文 | `query` 默认 `--layer=1` |
| **L2 探究**（底） | 调了什么工具、工具输出了什么 | 同块 L2 索引项，按 `(turn, step, callId)` 成组 | 最慢：显式展开、分段回取、可能要 zstd 解压 | 最高：原文全量一条不少 | `--layer=2` / `--expand` / `--full` |

- 正交关系：§四开头「检索执行三步」是**怎么找**（索引过滤 / 块内过滤 / 词法倒排），本表是**找到哪一层精度**；L0/L1/L2 每一层都可走那三步，L0 通常只走第一步甚至不走路（常驻注入）。
- 下钻方向 L0 → L1 → L2 是「速度换精度」；L0 的 `summary` 里带 `sid/issue/ts/seq?`，作为跳到 L1 的指针；L1 索引项的 `l2` 是跳到 L2 的指针。上层永不复制下层正文。
- 这就是把「旧方案（我自己总结的块）」收编成顶层而不是废弃：它保留速度与体积优势，精度损失由下面两层补齐；原 §六「派生层」条按本表理解。

### 分层召回 L1 / L2（2026-12-15 用户定稿口径）

用户要求（m33522）：「工具原文能不能过滤，让这个检索包含两个层级，第一层是读用户提问-模型思考-模型回答事件，第二层是更深一层，需要探究调用工具，工具输出了什么」。

**过滤发生在召回层，不发生在落盘层**：全量原文一条不少（§六），块索引里 L2 索引项也在（可定位），只是默认不进上下文。按 `layer` 字段分组：

| 层 | 内容 | 日志里的对应物 | 默认返回 |
|---|---|---|---|
| **L1 叙事层** | 用户提问 → 模型思考 → 模型回答 | `user/message`（含其中 149 行 `<system-reminder>` 注入片段，标 `derived`）、`assistant/message` 的 `content[]` 中 `{"type":"reasoning","text":…}` 与 `{"type":"text","text":…}` 子项 | 是 |
| **L2 探究层** | 调了什么工具、工具输出了什么 | `tool/call`（`data.turn/step/callId/name/arguments`）+ `tool/result`（`data.message.toolCallId/content`），按 `(turn, step, callId)` 成对成组 | 否 |

- 下钻键天然存在：`assistant/message` 的 `{"type":"tool-call","id":"call_…","name":"pwsh","arguments":…}` 与 `tool/call` 的 `callId`、`tool/result` 的 `message.toolCallId` 同源，`data.turn`/`data.step` 三者一致；L1 索引项带 `l2: [{callId, seq, kind, len}]`，**只记指针与长度，不复制 arguments/正文**。
- 接口：`code_memory query` 默认 `--layer=1`；`--layer=2` 或 `--expand <seq|turn.step|callId>` 才展开 L2，返回「工具名 + 结果 preview + seq 指针」，仍受 `MAX_INLINE_BYTES=4096` / `MAX_RECALL_BYTES=32768` / `preview ≤200 字` / 分段回取四条上限；`--full <seq>` 才拿单条全文。
- L1 命中末尾附一行 `本轮 N 次工具调用、共 X 字节（--expand <turn.step> 展开）`，把「要不要深挖」变成显式动作，而不是自动把工具输出倒进上下文。
- 与旧摘要热层的关系：`events.jsonl` 的 ≤120 字 `summary` 大致等于 L1 的抽稀版，但**不是** L1 本体；L1 读的是原文消息的三类事件，不读摘要。

### 关系召回：关键词 → 谓词 → 邻域（需求澄清 2026-12-15 12:07）

用户口径（m33573）：「我想要的多维度本质还是增加索引条件，比如说我给出关键词，他可能是时间，可能是模糊的事件，能不能用关系索引出来」。即查询输入是**一个词**，输出是「与它有关的一串消息」，而非多条件 AND 列表。待并入实现范围，不新增待拍项。

1. **归一化成谓词**：输入先判类型——时间词（`since/until`，复用 `queryEvents` 现成参数）、issue 号 / sid / 角色 / 路径（索引行集合与倒排）、自由词（模糊事件，`text` 子串或 preview 词法）。一个词只生成一个谓词，不做多维组合猜测。
2. **命中**：`archive/terms/<token>.idx` 或块内扫描得到 `{block, line, seq}` 命中集；仍走 §四检索执行三步、仍受 20 条/`MAX_RECALL_BYTES` 上限。
3. **沿边扩展（关系本体）**：关系不用新数据库，索引项里已有边——`ts`（前后邻域/时间先后）、`turn/step`（同轮共现）、`callId` + `l2`（回答→工具调用→结果链）、`issue/sid`（同单/同会话聚合）、`layer`（跨层下钻）。扩展 = 命中行沿这些字段取 ±N 行或同组行，再按 `ts` 归并排序、按层截断。
4. **模糊事件分两级**：先词法（token 倒排 + preview 匹配，token 限 issue 号/sid/角色/路径/标签，§四第 3 步已留）；模糊到语义级才接向量检索，仍用同一 `blockId` 定位层（§四已留口子），不引新依赖（#341 通过本地/远程 HTTP embedding 端点实现，零新增 npm 依赖）。
5. **例子**：输入「合并失败」→ 词法命中若干 `assistant/message` 的 `text` 子项 → 按 `(turn, step)` 取同轮 `tool/call`/`tool/result`（经 `l2` 指针）→ 默认只给 preview 与 seq，回答「当时跑了什么命令、报了什么错」要 `--expand`；输入「12-14 下午」→ 时间谓词 → 索引行过滤 → 块内按 `ts` 返回 L1 叙事 + 邻域。

与「一维物理块 + N 维索引列」是同一件事的两面：列做过滤，边做关联，正文始终只有一份。

### 多模式检索（#341 已落地）

`code_memory query` 的 `mode` 参数显式三选一，缺省 `lexical` 与旧行为/报告逐字节兼容；未知值显式报 `INVALID_MODE`，不静默回落。`mode` 只经 `code_memory` 工具暴露（仓库当前没有携带 `mode` 的记忆 CLI 入口）。

- **lexical**：原关键词路径不变（倒排/块内扫描 → 关系一跳 → 预算）。
- **semantic**：自由文本谓词改为向量相似度 seed（`topK` + 相似度阈值），`issue/sid/since/until/layer/surface/expand` 等确定性过滤在打分与 `topK` 截断前生效，`topK` 只从目标层里取（他层高相似行不挤占目标层名额）；关系扩展仍从 seed 出发、最多一跳。
- **hybrid**：先合并词法 seed 与语义 seed（`lexicalWeight`/`semanticWeight` 融合分排序），词法 seed 同样只在目标层内取，再走同一套关系扩展与预算。

**向量适配层** `lib/embedder.js`：`ollama`（默认，`/api/embeddings`，`bge-m3`）/ `openai-compatible`（完整 URL，`Authorization: Bearer`，`{model,input}` → `data[0].embedding`）/ `none`；支持超时、失败重试一次（单条 `embed` 默认重试一次，`embedBatch` 逐条复用同一重试）、持续失败熔断；熔断按 `provider|endpoint|model` 分键，显式 `opts.endpoint` 的失败只写自己的 key，不阻断默认 ollama 端点。配置来自环境变量或调用参数：`CONCERTO_EMBED_PROVIDER`、`CONCERTO_EMBED_ENDPOINT`、`CONCERTO_EMBED_MODEL`、`CONCERTO_EMBED_API_KEY`（只从 env 取，脱敏不进日志/错误/缓存）、`CONCERTO_EMBED_TIMEOUT_MS`、`CONCERTO_EMBED_DIM`（可选期望维度）；端点仅接受 `http/https` 且拒绝内联凭据，URL 解析失败的错误只给固定说明、不回显原始 endpoint（防止内联凭据泄露）。

**向量 sidecar 缓存** `archive/vectors/index.jsonl`（`lib/memory-blocks-vector.js`）：只存 key/identity/contentHash/provider/model/dim/vec，不存正文、不并入 `blocks/index.jsonl`（I1 无正文不变）；按源日志行增量补齐嵌入，源文本变化/模型切换/维度不符/坏行过期自动忽略并重建，`writeFileAtomic` 落盘。维度进入记录校验：查询侧把期望维度设为查询向量长度（或 `CONCERTO_EMBED_DIM`），`recordValid` 对 dim 不符的缓存记录判无效并重算覆盖，批次返回的错误维度向量也不落盘，下一轮返回正确维度即恢复。源文本只从 archive 索引/水位登记的绝对 `logPath` 读取（经现有 `readSessionLogLines`，zstd/明文均可）；相对路径、未登记路径或 `..` 逃逸路径一律告警跳过，不读盘也不送去嵌入，不从块索引复制。
已知性能边界：增量只省嵌入，不省源日志读取——每次 semantic/hybrid 查询仍会经 `readSessionLogLines` 重读并解析涉及的源日志来重算文本 hash；归档大时这是每次查询的固定开销。后续方向：在 sidecar 记录源日志大小/mtime/行数水位，命中水位时跳过当日志重读直接复用缓存。

**降级**：embedding 关闭、端点不可达、超时、格式错误、重算后仍无可用向量（含维度仍不符）时，`queryMemoryBlocksMulti` 不抛错，返回词法结果并带 `modeRequested`（请求值）、`modeUsed: "lexical"`、`degraded`（脱敏原因）；部分行嵌入失败但仍有可用向量时保留 semantic，并在 `warnings` 显式告警「部分行嵌入失败（N 条），semantic 结果可能不完整」，不静默返回不完整结果；整批 `embedBatch` 抛错时 `failed` 计入全部待嵌入行（`failed = need.length`），`warnings` 记「批量嵌入失败（N 条）：…」，降级原因里的失败条数与此一致；工具报告首行显示 `mode requested=… used=…`，有降级时附 `degraded: "…"`，警告行一并输出。默认词法请求不输出这两个字段，保持旧报告格式。

**调优项**（保守默认）：`SEMANTIC_DEFAULTS = { topK: 20, minScore: 0.35, lexicalWeight: 0.5, semanticWeight: 0.5 }`，可由 `CONCERTO_MEMORY_SEMANTIC_TOPK`、`CONCERTO_MEMORY_SEMANTIC_MIN_SCORE`、`CONCERTO_MEMORY_HYBRID_LEXICAL_WEIGHT`、`CONCERTO_MEMORY_HYBRID_SEMANTIC_WEIGHT` 或 query 的 `semantic` 参数覆盖并夹紧。`retrieveKnowledge`（知识层）未改。

**评测方法**（固定夹具 + 注入向量，可重复对照）：

1. 夹具：`test/memory-blocks-semantic.test.mjs` 的 `fixture()` 7 条事件（无词面重叠、跨 issue/sid、shadowed、L1/L2），`vecOf()` 给确定性向量；`makeEmbedder()` 计 `stats.queryCalls/batchCalls`。
2. 召回效果：同一查询分别跑 `lexical` / `semantic` / `hybrid`，比对命中 seq 集合与排序——断言语义能命中无词面重叠行、hybrid 同时保留词法命中、结构化过滤（issue/sid/since/until/layer/surface）不被绕过、关系扩展只从 seed 出发且限一跳、预算截断语义不变。调 `topK`/`minScore`/`lexicalWeight`/`semanticWeight` 时改 `opts.semantic` 或对应 `CONCERTO_MEMORY_*` 环境变量重跑同一组断言，记录命中集合/首位 seq 的变化；有标注查询集时再算 recall@k 与 MRR（top-20 内）。
3. 缓存与成本：用 `stats.batchCalls` 校验首次生成、二次零重算、坏行/模型切换/维度不符重建、错误维度不落盘且恢复后不永久降级；用本地 mock HTTP 校验成功/超时/重试/熔断路径。
4. 真实归档 A/B（手动可选）：在归档快照副本上固定一组真实查询，逐组参数比较 lexical 基线与 semantic/hybrid 的命中差异与延迟，只作为调参参考；单测本身不联网、不依赖本机 ollama。

**校验**：`test/embedder.test.mjs`（ollama/openai-compatible 形状、Bearer key 脱敏、none 关闭、端点校验与 URL 解析失败不回显内联凭据、超时、单条与批量重试/熔断、显式 endpoint 失败不熔断默认配置、cosine 退避）；`test/memory-blocks-semantic.test.mjs`（无词面重叠语义命中、hybrid 双命中融合、结构化过滤不被绕过、layer 过滤先于评分与 topK（topK=1 不被他层高相似行挤占）、关系扩展仅从 seed、预算截断、降级/key 脱敏、部分行嵌入失败显式告警、整批嵌入抛错时 failed 与 warning/降级原因口径一致、向量同步拒绝未登记/相对 logPath、缓存增量/坏行重建/模型切换/维度自愈/不含 key、配置与未知模式（含无 archive 入口）、工具报告兼容与本地 mock HTTP 成功路径），全部注入向量或本地 mock，不联网、不依赖本机 ollama。

## 五、与现有代码的接口

- 写侧（#292 已落地库与 CLI；#318 已接线自动触发与懒迁移）：`lib/memory-blocks-store.js` 的 `writeProjection` 把 `project()` 输出落盘为 `blocks/**` + `archive/index.jsonl` + `terms/index.json`，CLI `node lib/memory-blocks-store.js --sync <logPath>` 仍可手动同步宿主会话日志；#318 起结算调用点（`lib/index-child-end.js:468`）自动投影本会话宿主日志，`code_memory query` 前按当前/显式 sid 懒迁移（索引缺该 logPath / 为空 / 过期补投影一次（过期按每份日志自己的投影水位 `.projection-state.json`：logPath → 源日志 size+mtimeMs + 完整 seq 范围 + 本日志产出的索引条目数 entries，不再比共享 `index.jsonl` 的 mtime；entries>0 而索引条目数对不上（index 被清空/条目丢失/`rm blocks` 后 rebuild）即判过期并重投影自愈，仅元数据日志 entries=0 不反复投影；`rebuild` 不为有块内容的日志留下无索引水位），`lib/tools-memory.js:13`、`lib/tools-memory.js:107`、`lib/tools-memory.js:148`）；seq 回取未显式指定会话时不注入当前会话 sid/logPath，由 read 层按已登记索引全量判定（多会话同 seq 报歧义并列候选），显式 sid/logPath 才精确收窄；普通 L1 命中行带 seq 与 sid；sid 经 `isSafeSessionId`（`lib/session-classify.js:253`）校验且定位路径按 resolve+relative 校验包含性（`lib/session-classify.js:303`）。缺日志跳过、读取/投影失败只告警不阻断结算；仅含元数据（无 admitted 块行）的日志也在投影水位里带 path 登记（entries=0，投影后不每次 query 重复投影），read 层从水位补齐候选与 sid；`projectHostSessionLog` 在展开 `opts` 之后写入定位到的真实 `logPath` 与定位 sid，调用方 `opts.logPath` 不能覆盖；`readSessionLog` 接收 `opts.sid`，宿主定位 sid 优先于目录兜底（`session-<sid>` 目录）（`lib/memory-blocks-store.js:347`、`lib/memory-blocks-store.js:371`）；`appendEvent` 热层格式不动；`readRecentEvents` 不动。
- 读侧（#293 已落地；#318 补原文回取）：`lib/memory-blocks.js` 是纯函数库（`classify`/`project`/`buildTerms`/`recall`/`Budget`/`resolveArchiveRoot`）；读盘侧在 `lib/memory-blocks-read.js`——`loadArchive` 读 `archive/index.jsonl` 并按行装载 `blocks/**`（`index.jsonl` 不存在返回 null；坏 JSON 行/缺块 `INDEX_CORRUPT`；块路径不在 `blocks/` 内 `BLOCK_PATH_ESCAPE`；index 声明的 `count/bytes/sha256` 与读出的块内容对不上同样 `INDEX_CORRUPT`），`queryMemoryBlocks` 建 `Budget` 后调 `recall`。`code_memory query` 在 `lib/tools-memory.js` 接线，报告显式带 `layer`/`surface`/`degraded`/`truncated`/`remainingSeq`，并输出命中上的 `refs.l2`（工具调用数 + 下钻入口）、`l2Pointers`（一跳扩展的 L2 指针）、空命中时的 `catalog` 与 `TRUNCATED` 截断提示；无 `index.jsonl` 时**回落旧线性扫并按 L0 显式输出** `layer: L0` + `degraded: "L0 only"`，不静默冒充 L1。`queryEvents` 新增 `sid` 过滤（热层 `sessions/<sid>.jsonl`、冷层 `archive/session-<sid>-<月>.jsonl` 按文件名归属，workspace 事件按自身 `sid` 字段），块路径的旧 `text` L0 摘要扫描与无索引回落都传 `sid`，跨会话结果不混入；旧 query 参数 `since/until/issue/text/limit` 映射进 `recall`，非法 `since/until` 丢弃并警告。块行不含正文（I1），所以旧 `text` 子串语义额外扫一遍 `events.jsonl`（L0 摘要事件）并在报告里单列 `L0 摘要事件命中`，不因有索引而丢失；块行也没有 repo 列，`repos` 非空时工具层显式回落旧 `queryEvents` 线性扫（保住按仓库收窄，不放大成全仓库）。截断且无命中时不再打印「没有命中」的自相矛盾提示。`lib/concerto-memory-index.js` 仍只管旧 `.md` 清单，互不混用。#318 起原文回取走 `lib/memory-blocks-read.js:190` 的 `readEventBySeq`：只认 archive 索引登记的绝对 `logPath`（`readSessionLogLines` 解 zstd/明文并返回源 JSONL 原始行，不做 time→ts/补 sid 归一化），按索引中该 seq 的 surface（current/shadowed/log-only）过滤（真实 DSH 日志没有 `surface` 字段，投影与回取都按 `surfaceOp:{op:"replace",startSeq,endSeq}` 推导面位：`lib/memory-blocks.js:326` 的 `eventSurfaces` 在 surface 顺序上原位替换并把被替换节点标 shadowed，链式替换保持；无显式 surface 时按宿主 `analyzeEventLog` 语义取缺省——surface 事件类型（system/developer/user/assistant/tool/result 消息）缺省 current，非 surface 事件（request/header、tool/call、compaction/summary、agent/inbox/spliced 等）缺省 log-only；current 查询不命中被替换行与 log-only 行，current 回取被替换或 log-only 的 seq 报 `SEQ_REPLACED`，shadowed 请求返回原文，log-only 请求返回对应原文（元数据仍按 meta 规则默认只给指针）；旧夹具显式 `ev.surface` 仍优先），未显式指定会话时按已登记索引全量判定（唯一命中带 sid，多份日志同 seq 返回 `SEQ_AMBIGUOUS` + 候选 sid，不静默取第一条，超出范围才 `SEQ_NOT_FOUND`），显式 sid/logPath 才精确收窄（q.logPath/opts.logPath 必须是索引登记过的绝对路径，未登记路径拒 `LOG_PATH_UNREGISTERED`；工具层不隐式注入当前会话），仅业务事件白名单（`user/message`、`assistant/message`、`tool/call`、`tool/result`、`agent/inbox/spliced`）直接返回记录，其余（`request/header`、`system/message`、`plugin:*`、`type:'session'` 等骨架/未知类型）正向准入为元数据：默认只给指针、显式 `meta:true` 才回取（`meta`/`full` 兼容 q 与 opts，q 优先）；原始 event 无显式 surface 时按宿主语义推导（非 surface 事件 log-only，见上；请求面与事件面不一致报 `SEQ_REPLACED`），显式 `ev.sid` 与请求 sid 不一致不返回原文（`EVENT_NOT_IN_LOG`）；旧归档里无 header 日志按目录兜底记为 `session-<sid>` 时，显式 sid 查询按该别名匹配并回显请求 sid；单次回取穿过同一个 `Budget`（默认 ≤ `MAX_INLINE_BYTES=4096`，`full:true` 仍受 `MAX_RECALL_BYTES=32768` 封顶；`full`/`meta` 兼容 q 与 opts，q 优先），超限 `TRUNCATED` + `nextOffset` + `remainingSeq` 按 `offset` 续取；seq 不存在/被替换/歧义/日志读不出各有错误码（`SEQ_NOT_FOUND`/`SEQ_REPLACED`/`SEQ_AMBIGUOUS`/`EVENT_NOT_IN_LOG`/`LOG_UNREADABLE`）与提示，不伪造内容。工具层 schema 增 `seq`/`logPath`/`meta`/`offset`（`lib/tools-memory.js:61`，回取入口 `lib/tools-memory.js:116`），普通 L1 命中行带 seq 与 sid；自检 `node lib/memory-blocks-read.js`（`lib/memory-blocks-read.js:441`）；坏索引/坏日志查询显式降级 L0 并带 warning。
- 注入侧（#294 已落地）：`lib/preset.js` 动态段末尾调 `renderReminder('R0', { index })` 常驻注入（≤3 行，块数/时间跨度由 index 现算，无块不注入）；同一会话首次 `code_memory query` 后 `sessionWasRecalled(header.id ?? header.cwd)` 为真，再追加 `renderReminder('R1', { index })`（≤3 行），R0+R1 ≤6 行；R2 不进注入。`lib/memory-blocks-read.js` 提供进程内布尔触发表 `markSessionRecalled`/`sessionWasRecalled`（不落盘、不读自由文本），`lib/tools-memory.js` 的 `action=query` 置位；文本全部来自 `renderReminder`，`preset.js` 不拼块目录字面量；缺索引/坏索引当没有、不抛；派单 prompt 不注入。
- 迁移：旧 `events-YYYY-MM.jsonl` 首次读时懒生成块（或一次性 `migrate`），生成后旧文件保留只读，不删。
- 校验：写侧 `test/memory-blocks-store.test.mjs`（幂等、I1 无正文、索引/terms 重建、越界拒绝、坏索引拒覆盖）；读侧 `test/memory-blocks-read.test.mjs`（有索引走 recall 返回 layer/surface、无索引显式 L0 回落、默认 L1 只有 `layer=2`/`expand` 才出 L2、单 query 字节封顶 `TRUNCATED`+`remainingSeq`、hops 上限 1、坏索引 `INDEX_CORRUPT`/越界 `BLOCK_PATH_ESCAPE`/索引与块 count·bytes·sha256 不一致拒绝、旧参数映射、真实宿主事件形状下旧 `text` 子串仍命中 L0 摘要、报告输出 L2 指针/下钻入口、`repos` 收窄走旧线性扫、`sid` 在块路径 L0 扫描与无索引回落都过滤掉其他会话、截断无命中不报「没有命中」）；多模式检索见上「多模式检索」的 `test/embedder.test.mjs` 与 `test/memory-blocks-semantic.test.mjs`，改回旧实现必红。

## 六、全量边界释义（2026-12-15 用户澄清后改正）

**「全量」= 会话全部信息，不是「事件流水 + 报告指针」。** 用户原话（m33449）：「我说的全量本意是指会话全部信息」。此前把全量理解成「结算事件一条不少 + 可回取报告」是口径错误，旧的 A/B 选项（事件+指针 / 报告镜像）作废。

- **全量范围**：一个会话里的全部消息——用户消息、助手消息（含思考/答复）、工具调用与工具输出、消息流里的系统注入（`<system-reminder>`，149 行挂在 `user/message` 等消息内容内）、子会话结算消息、压缩/替换标记；一条不少，**不压缩、不摘要替代**。角色卡/system prompt **全文确实落盘**，但形态是 `request/header`（每次请求一份完整请求头，实测 162553 字节/行）与 `system/message`（986 条 × ~20.5KB 逐轮快照），两者都属请求元数据：可按 `seq` 显式 `--meta` 取某次请求的完整 prompt，不逐条重复进消息索引、更不默认注入上下文。
- **唯一真相**：DSH 会话日志 `~/.dsh/sessions/<workspace>/<sid>/session.v4.jsonl.zstd`（宿主自持久化），`logPath` 记进块索引行。块层存**行级索引项**（§一），不镜像正文——避免两份真相、避免把 zstd 原文再抄一遍导致漂移与虚胖。
- **召回形态**：索引过滤 → 块内行索引 → 宿主 `session_event_read(seq)` 取原文（跨工作区用 zstd 兜底）。这正好满足用户方案里「切会话时新会话能接续、方便召回」：新会话注块目录，按 seq/时间/关键词定位到**任意一条历史消息**。
- **派生层 = L0 精简历史**：`events.jsonl`（`appendEvent`/`rollEvents`）是摘要热层，供规则注入与最近记忆用；上层最近记忆（`live.json`、`roles/director/state.md`、尾 3 条事件）照旧会更新。全量底层不进派单 prompt，三层定位见 §四「精度三层」。
- **代价/限制（如实）**：会话日志是 zstd 压缩，随机读一行要解压整文件或按帧缓存，宿主 `session_event_*` 是原生能力所以优先用它；跨工作区会话（如旧会话在 `default-workspace`）宿主工具会拒 `outside caller workspace`，靠 `logPath` + zstd 兜底；「一个文件一次读全」做不到，但「一条不少 + 可召回」做得到。
- **软边界/carry 仍适用**：切分点落在消息之间（不切一条消息内部）；单条消息过长（工具大输出）用 `offset/len` 分段并记 `carryOut`，同 §一 增补节。

### 代价对照（2026-12-15 11:37 用户确认时补）

- 旧「我总结的块」：≤120 字/事件，体积最小、压缩率最高，但**精度损失不可逆**——原话、过程、工具输出在写入时就丢了，事后无法重建。
- 新「原文全量」：精确、一条不少；代价落在**磁盘与索引维护/解压**，不是上下文。磁盘上原文由宿主 zstd 压缩（不算特别大），块层只多一份行级索引；取回是「索引过滤（O(块数)）→ 块内行索引 → 按 `seq` 只回取命中行」，默认前 20 条命中 + `preview`，不把整块/整份日志塞进 prompt。
- 真正会撑大上下文的三种情形：① 选 B 且一次读整块；② 命中行本身是超长工具输出（几十 KB），用 `offset/len` 分段 + `carryOut`、默认只给 preview + 指定段；③ 提醒注入越层（已拍 ≤6 行，旋钮是 R0/R1 各几行，R2 零常驻）。
- 宿主 `session_event_read` 单条取值是原生能力；zstd 随机读一行要解压整文件或按帧缓存，这是**延迟/CPU** 代价，不是上下文代价。

### 实测：落盘文件里有什么（2026-12-15 11:42 +08:00）

来源：`zstd.exe -d -c "$env:USERPROFILE\.dsh\sessions\--C-Users-White-source-repos-dsh-agent-team-autonomy--\cs-16ql9mb\session.v4.jsonl.zstd"` 全量扫一遍（本地文件，无网络请求）。`total=36801` 行，按 `type` 计数：

| type | 条数 | 是否会话消息 |
|---|---|---|
| `user/message` | 5711 | 是 |
| `step/start` / `step/end` | 4309 / 4308 | 骨架，可选 |
| `assistant/message` | 4284 | 是 |
| `tool/call` / `tool/result` | 4105 / 4104 | 是（大输出主要来源） |
| `agent/inbox/spliced` | 1890 | 是（注入/来信原文） |
| `job/registered` / `job/settled` | 1064 / 1063 | 骨架 |
| `system/message` | 986（每条 ~20.5KB） | **否**：系统提示词逐轮快照，请求元数据 |
| `request/header` | 918 | **否，请求元数据** |
| `plugin:timeline/request` / `failure` | 854 / 854 | 否 |
| `turn/start` / `turn/end` | 632 / 631 | 骨架 |
| `subagent/catalog` | 527 | 否 |
| 其余（`workspace/changes`、`plugin:translator/*`、`assistant/attempt`、`llm/retry-started`、`plugin:timeline/tree`） | 各 ≤152 | 骨架/元数据 |

- 含 `PRIME DIRECTIVE|POZHANG|systemPrompt|Little Code Sauce|system prompt` 的行共 **1087** 条；`request/header` 单行 **162553 字节**（示例 `line=18`，`data.header.config.provider="magpie"`），918 份近乎重复的完整请求头 ≈149MB 未压缩。首行 `{"type":"session",...}` 只是会话元数据；`line=13` 的 `user/message` 带 `<system-reminder>`，`line=52` 的 `tool/result` 14583 字节——这两类才是消息流里的系统注入与工具大输出。
- **结论（回应「system prompt 也会进会话落盘文件吗」）**：会，且是每请求一份 `request/header`；会话全部信息因此天然包含 system prompt，只是它以「请求头快照」形态重复 918 次，不是 918 条消息。设计上按元数据去重引用 + 显式 `--meta <seq>` 回取，别把它当消息逐条索引或注入。
- **结论（回应「担心工具原文输出塞入上下文」）**：`tool/result` 4104 条、单条可达十几 KB 以上；靠上面召回协议的 `MAX_INLINE_BYTES`/`MAX_RECALL_BYTES`/`preview ≤200 字`/分段回取四个机制在召回层堵住，不靠调用方自律。
- **L1/L2 结构实测（11:52）**：`assistant/message`（`seq=18`）的 `data.message.content` 就是 `[{"type":"reasoning","text":"Let me start with the three self-checks."},{"type":"tool-call","id":"call_00_xv99iue7edhccy2ia8l5uc4d","name":"pwsh","arguments":"…"}]`——思考与模型回答在同一条消息的 content 里按子项拆开，`tool-call` 只是 L2 指针；`tool/call`（`seq=19`）带 `data.turn=1,step=1,callId,name,arguments`，`tool/result`（`seq=22`）带 `data.message.toolCallId=call_00_xv99iue7edhccy2ia8l5uc4d`，三者 `turn/step/callId` 对齐，可直接做下钻键；含 `thinking|reasoning|thought` 的行共 3329 条（含 `request/header` 里的重复）。故「用户提问-模型思考-模型回答」不需要新造事件类型，`layer` 只是对已有 `content[].type` 与 `type` 的分类。
- **补测（12:24，为「system/message 归属」讨论取证）**：`systemMessage=986`，`withSystemReminder=0`，`allReminderLines=149`。前 6 条 `system/message` 每条 20492–20615 字节，开头均为 `You are a coding agent powered by the marvis/deepseek-v4-1-flash-261017 model.`——它是 **system prompt 逐轮快照**，不是轻提醒；`<system-reminder>` 全部挂在 `user/message` 等其他消息里。986×~20.5KB ≈ 20MB 未压缩，与 `request/header` 同类重复元数据。结论：L1 按 I3 正向准入排除 `system/message`（走 `--meta` 显式回取）；`<system-reminder>` 随 `user/message` 进 L1 并标 `derived`，可选 `--no-reminders` 过滤。此前把它写成「含 `<system-reminder>` 类注入」属事实错误，已改正。

## 七、待用户拍板的三处

**已定稿、不再拍**（11:55–11:57 讨论收敛，此前挂账是旧清单未裁剪）：

- 全量口径 = 会话全部信息；落地形态 = **A**（行级索引块 + 宿主 `session_event_*`/zstd 回取原文）。三层 L0/L1/L2 共用同一份原文，`layer` 只是索引项字段，**不镜像正文、不建第二份真相**；B 被 §六实测的 918×162553 字节 `request/header` 与两份真相风险排除。
- 块维度 = **作用域 × 月**（+ 阈值切片 `-n`）；精度分层不是切块第三维，`layer`/`kind` 做块内过滤，避免三维组合爆炸（§一已如此写）。
- 分层召回 = L0 精简历史 / L1 叙事 / L2 探究，过滤只在召回层，召回协议四条硬上限。

剩余三处：

1. **已拍（用户 12:31，m33663）**：「小于6行确实够用了，但是我觉得完全可以分成多层提醒告知模型，有多少块可以查，怎么按需查」→ ≤6 行分层提醒：R0 规模+入口、R1 目录+层义+边、R2 用法（显式查询才出）。详见 [任务书 §三 注入分层](<./memory-blocks-architecture-task.md>) 与验收 8/9。
   - 现场（`lib/preset.js:26-43` workspace memory、`lib/preset.js:37-42` #279 按标签按需注入、`lib/preset.js:53-65` 信件注入无 limit 截断、`lib/preset.js:56` to=director）：注入是**每轮重复**的，本会话 `turn/start=632`。一行索引行约 300B：6 行 ≈1.8KB/轮 ≈1.1MB 累计，24 行 ≈7.2KB/轮 ≈4.5MB 累计；规则层 44 条超预算教训在前，24 行档排除。
2. 是否现在就开单（实现 `lib/memory-blocks.js` + 改 `rollEvents`/`queryEvents` + 扩 demo），还是先只做索引行与迁移、检索留旧线性扫。
3. `system/message` 归属（事实已由 12:24 补测纠正）：它是系统提示词逐轮快照、属请求元数据，按 I3 排除，走 `--meta <seq>` 显式回取——**这一半不再待拍**。仍待拍的是 `<system-reminder>`（149 行，含交接/时间采样/台账摘要/锚点）默认入 L1 还是 `--no-reminders` 才排除；默认按「入，标 `derived`」。

> 讨论中（12:24 起）：注入行数已拍（12:31 分层提醒）；剩 `<system-reminder>` 默认入 L1 与否、是否开单两处待拍；实测证据与倾向已写在各条，未开单。
> 12:40 用户要求「有没有隐患，接下来每次设计架构上的回答都要多这一层反思」：九条机制层隐患、根源与验收 10/11/12 落在 [任务书 §三 架构反思](<./memory-blocks-architecture-task.md>)；工作区规则层已加长期纪律（`@nongate:反思属语义级回答形态，判据引擎不解析 markdown 报告结构`）。反思 1 顺带定了 `<system-reminder>` 的口径：随 `user/message` 入 L1 但标 `derived`、`classify` 可过滤，不再作为独立待拍项。
> 12:43 用户「这个注入为什么不放在最后？只增加一点点的输入成本」：`acp_cache` 实测（4334 req、hit 82.0%、prompt rewrite 660 次 = 70.47M tok re-billed、`tail-append 0`）证明动态事实放在 `systemPrompt.section` 前缀是最大宗失效源；机制收口与六条反思、验收 13 落在 [任务书 §三 位置与缓存成本](<./memory-blocks-architecture-task.md>)。

## 八、潜在隐患与最小补丁（2026-12-15 12:13 排查，实现验收要覆盖）

针对「seq 区间块 + 索引列/边」方案，按会咬人的程度排；每条给机制与最小补丁，不新增待拍项。

| # | 隐患 | 为什么会出现 | 最小补丁 |
|---|---|---|---|
| 1 | **seq 不连续 / 阴影面** | 实测行带 `surfaceOp`、`tool/result` 带 `sourceEventSeqs`，且有 `assistant/attempt=37`、`llm/retry-started=15`、压缩替换标记；宿主 `session_event_search` 有 `current/shadowed/log-only` 三面。按 seq 回取可能拿到被替换的版本，索引项与原文不一致 | 索引项记 `surface` 与 `sourceEventSeqs`；回取按面过滤；demo 加「seq → 宿主回取内容 hash 一致」断言 |
| 2 | **元数据类型名单漂移** | 现按「`request/header`、`plugin:timeline/*` 等排除」是黑名单，宿主升级加新 type 就漏进块（918×162553B 的教训） | 改**正向准入**：只收已知消息类型；未知类型记 `unknownTypeCount` 进索引行，测试对计数设上限 |
| 3 | **总预算被多次展开绕过** | `--expand` 一次展开同轮 10 次工具调用，每次 `MAX_RECALL_BYTES=32768` → 单条回答可累计 320KB；现有限的是「单次回取」不是「单次 query」 | 加单次 query 总预算（如 64KB），达限报 `TRUNCATED` + 剩余 seq 指针 |
| 4 | **倒排/块并发不一致** | 块切片、返工、宿主重启、多子会话同时追加；本仓已有 marks 并发丢键（#274）教训 | 倒排只记 `block:line`、块只读追加；索引行 `sha256` + `l1Count/l2Count/l2Bytes` 校验；对不上按 token 幂等重建，别静默给旧结果 |
| 5 | **关系扩展扇出** | 「合并失败」类模糊词命中几百行，沿 `ts ±N` + `turn/step` + `issue/sid` 一跳后集合爆炸 | 扩展限 1 跳、每跳限 K 条、去重后按 `ts` 截断；倒排 token 限结构化词（§四已定） |
| 6 | **zstd 随机读延迟** | 36801 行、请求头 162553B/行，全文解压一次上百 MB；每次 `--expand` 重解压会卡 | 优先宿主 `session_event_read`；跨工作区兜底按帧缓存/seq→字节偏移；demo 测真实耗时而非假定 |
| 7 | **兜底静默降级成 L0** | 块目录缺失退回 `queryEvents` 旧线性扫，扫的是 ≤120 字摘要，返回看起来一样但精度低一层 | 兜底返回显式标 `degraded:"L0 only"`，别与 L1/L2 混成同一精度 |
| 8 | **写侧/读侧根目录不一致** | `logPath` 跨工作区；块目录根由谁 resolve 未定 | 路径 `resolve + normalize` 后比较（本仓路径规则）；测试让写侧 cwd=副本、读侧 root=主仓，断言落点相同 |

前三条（阴影面、正向准入、单次 query 总预算）建议直接写进施工单验收；其余按运行期补丁处理。这些都属**召回层与索引层的机制**，正文落盘形态不变。
+
+> 2026-12-15 12:16 架构设计态收口：以上八条已由 [docs/memory-blocks-architecture-task.md](<./memory-blocks-architecture-task.md>) 的六条架构不变式（I1–I6）从结构上消解，实现任务书与验收在那里，本表只留作溯源，不再作为补丁清单执行。
