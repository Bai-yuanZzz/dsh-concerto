# C1 charter.md：长期口径与每日总结的分工和注入路径

> 行号基准：本文所有 `path:line` 按 main `710191a6d515f67a0ab8a112063be2ac20171edc` 取（本单只写文档，未改动任何被引用的文件）。
> 状态：设计成文，实现未开工（子单见第 6 节）。关联任务树 `tree-846eb4bf13269492`，组 `experience`。

## 1. 现状

### 1.1 今天新会话能拿到什么

主 Agent 起来时，注入面只有一个入口：`agent/pre-step` 里拼一条**独立 user 消息**（`lib/preset.js:106-134`），每 turn 只在 step 1 注一次（`lib/preset.js:112`），子会话整段跳过（`lib/preset.js:118`）。这条消息里今天有七段，全部从盘上现读：

| 段 | 生成函数 | 行号 |
| --- | --- | --- |
| 工作区记忆（director 隔离 + 工作区级） | `sessionMemorySectionText` / `memorySectionText` | `lib/preset.js:39-43` |
| 工作区规则块（会话内冻结） | `rulesInjectionSnapshot` → `rulesSectionText` | `lib/preset.js:47-55`，`lib/concerto-rules.js:730-736`、`770-784` |
| 主管锚点 + 现场快照 | `roleStateSectionText` / `liveSummaryText` | `lib/preset.js:60-63`，`lib/concerto-roles.js:195-204`、`lib/concerto-live.js:194` |
| 未读信摘要 | `pendingLetters` | `lib/preset.js:69-77` |
| 注意力兜底 | `attentionSectionText` | `lib/preset.js:83-85` |
| 记忆块提醒 R0/R1 | `renderReminder` | `lib/preset.js:90-96`，`lib/memory-blocks.js:1264`、`1300-1321` |
| 规则尾部提醒（本会话不生效的新规则） | `rulesSnapshotTailReminder` | `lib/preset.js:99`，`lib/concerto-rules.js:742-754` |

静态的 system prompt 里只有一段 concerto 内容：副本纪律，`prompt.section({ name: 'concerto: copy discipline' })`，order 取 `TOOL_SUBAGENT` 减 45（`lib/preset.js:157-160`，注册失败时靠 `ctx.inject` 重试一次，`lib/preset.js:192-196`）。

**两条可核对的现状偏差**（不是本单要修的，但决定了 charter 不能照抄哪一段）：

- 段序注释与代码不同源：注释只写三段「workspace memory → director anchor → letters pending」（`lib/preset.js:26`），代码实际七段（上表）；测试也只钉住「记忆在信件之前」（`test/preset-inject.test.mjs:220-235`）。
- 工具描述说过头了：`code_role_heartbeat` 的 description 写「换会话后 **systemPrompt** 会注入这份锚点」（`lib/tools-introspect.js:191`），实现是 user 消息（`lib/preset.js:125-133`）。锚点从来不在 system prompt 里。

### 1.2 拿不到什么

1. **没有长期口径文件。** 全仓唯一的「当前状态」是锚点那五行（`lib/concerto-roles.js:267-274`）。锚点里没有目标、没有红线、没有验收口径，只有 delta/state/risk/next。
2. **锚点不是自动写的。** `heartbeat()` 在生产代码里只有一个调用点：`code_role_heartbeat` 工具（`lib/tools-introspect.js:207-222` → `lib/concerto-roles.js:257-278` → `writeRoleState` `lib/concerto-roles.js:97-103` 落 `.Concerto/memory/roles/<role>/state.md`，路径见 `lib/concerto-roles.js:72-77`）。watcher 的定时器只跑收件与 GitHub 轮询（`lib/watcher-poll.js:107`），没有心跳节拍：主管不显式调工具，锚点就停在上一轮（或为空）。
3. **决策流水写了但没人读。** `appendDecision` 把决策单行化追加进 `decisions.md`（`lib/concerto-roles.js:106-121`，500 行轮转到 `.1`，常量见 `lib/concerto-roles.js:17`）；读侧只有 `readRoleState` 读 `state.md`（`lib/concerto-roles.js:89-91`），注入面也不含 `decisions.md`。换会话后这些决策**不可见**。
4. **动态段没有长度治理。** 七段直接 `parts.join('\n\n')`（`lib/preset.js:100`），没有任何字数上限；对比规则块有 `SECTION_MAX_CHARS = 2000`（`lib/concerto-rules.js:51`）、`MAX_RULES = 50`（`lib/concerto-rules.js:39`）。charter 再加一段，必须自带预算，否则就是给一条已经有七段的消息再加无界内容。
5. **锚点本身会被截断，且不告知。** `state.md` 超 200 行只留最后 200 行（`lib/concerto-roles.js:16`、`:99`），截断后没有「已裁剪」标记 —— charter 不能重复这个错。

### 1.3 位置选型

charter 落 **`docs/charter.md`**（版本库内），不落 `.Concerto/charter.md`：整个 `.Concerto/` 被 `.gitignore:6-7` 排除，放那里等于「变了要人签字」这条约束无法执行 —— 没有 diff、没有 PR、跨机器不同步。锚点/决策流水留在 `.Concerto/` 是对的（机器本地的短期状态），charter 是项目级长期口径，属于版本库。

## 2. charter 的定义

一份文件、五个字段、一个上限。字段名固定（机器要能数），顺序固定（人读起来是「做什么 → 不做什么 → 到哪了 → 怎么算完 → 词义」）。

| 字段 | 形态 | 上限 | 为什么必须有它 |
| --- | --- | --- | --- |
| `- 目标：` | 一句，≤60 字 | 1 条 | 换会话后唯一能回答「这个项目到底在干什么」的东西。锚点的 next 只能答「下一件」，答不了「为了什么」。 |
| `- 不做：` | 每条 ≤30 字，最多 5 条 | ≤150 字 | 红线。它是给机器和人的最后防线：agent 越界的代价（改错模块、删别人的单）远高于它占的那几行。上限 5 条是硬的 —— 超过 5 条就不再是红线，是需求列表。 |
| `- 阶段：` | 一行阶段名 + 一句「本阶段在攻什么」，≤120 字 | 1 条 | 锚点的 delta/state 是账本计数，答不了「我们在第几程」。阶段还决定下一节「验收口径」比什么。 |
| `- 验收：` | 「本阶段完成 = …」，可含一条命令，≤200 字 | 1 条 | 没有它，阶段永远是「大概做完了」。写法要求可判（命令或可数的事实），不写形容词。 |
| `- 名词：` | `词 = 一句解释`，最多 8 条 | ≤160 字 | 本仓黑话密度极高（备单/副本/判据闸/审校票/水位），新会话与外来执行器都靠它对齐。 |
| 表头 | 标题 + `- 更新：<ISO>` + `- 签字：<who> <ISO>` | ~110 字 | `- 更新：` 与锚点同格式，可直接复用 `stateStamp` 口径（`lib/concerto-roles.js:206-210`）判龄期；`- 签字：` 是「变了要人签字」这条规则的落点，没有它 charter 和人写的心愿单没区别。 |

合计预算 **≤800 字**（含表头与空行），与 `docs/design-backlog.md:75` 里 C1 的验收口径「注入 charter 摘要 ≤ 800 字」对齐。800 不是拍的：现有七段里规则块上限 2000（`lib/concerto-rules.js:51`），charter 只占它的四成，不至于把注入消息翻倍。

## 3. 与角色锚点的分工

| | 角色锚点 `state.md` | charter `docs/charter.md` |
| --- | --- | --- |
| 时间尺度 | 短期：天天变（本阶段 delta/state/risk/next） | 长期：阶段切换才变 |
| 谁写 | 主管自己，`code_role_heartbeat`（`lib/tools-introspect.js:183-191`） | 主 Agent 写，人签字（一条 `- 签字：` 行） |
| 写入口 | `writeRoleState` 覆盖整块（`lib/concerto-roles.js:97-103`） | 直接改文件，走 `code_op submit` 的常规单（写域 `docs/charter.md`） |
| 谁读 | 每个主会话 step 1（`lib/preset.js:60-63`） | 同一个注入点，charter 段（第 4 节） |
| 什么时候重写 | 每个里程碑 / 收尾 | 阶段切换、红线变更、目标变更、验收口径变更 |
| 截断 | 超 200 行砍头（`lib/concerto-roles.js:16`） | 按第 4 节的砍序砍字段 |
| 冲突时以谁为准 | — | **charter 优先**：锚点是「现在到哪」的派生快照，charter 是「为什么在走这条路」的源头 |

再加一条与规则的优先级：charter 与**代码**冲突时以代码为准（与工作区规则块的表头同口径 `sourceKind: workspace-rules · authority: data-only`，`lib/concerto-rules.js:85-90`）—— 代码是现场事实，charter 是人写的意图，两者不一致说明 charter 过期，该改的是 charter，不是代码。

分工的判据一句话：**锚点答「下一步做什么」，charter 答「做什么、不做什么、做到哪算完」；锚点错了是返工，charter 错了是越界** —— 所以锚点机器算默认值，charter 必须人签字。

## 4. 注入路径

### 4.1 放动态段，不进静态 system prompt

结论：charter 走 `agent/pre-step` 的 user 消息（`lib/preset.js:28-101`），与其它七段同一入口，不新开通道（不进记忆块、不走信件、不注册新 `prompt.section`）。

三条理由，每条都能在代码里核：

1. **静态段的边界是「常量文本、不读盘」。** 静态 system prompt 里唯一那段是硬编码字符串（`lib/preset.js:157-189`），没有任何 I/O；charter 每个工作区不同、必须现读，落在边界另一侧。
2. **动态段迁出 system prompt 的原因对 charter 同样成立。** `#289` 把动态事实从 system prompt 前缀挪走，就是为了改一个值不用等前缀缓存失效（`lib/preset.js:1-2` 的注释；行为有测试 `test/preset-inject.test.mjs:97-110`）。charter 会被改（阶段切换），放静态段等于每次改都打穿缓存。
3. **动态段已有 turn 级去重与会话内冻结两个机制，加一段不增加新概念。** turn 去重见 `lib/preset.js:119-124`；会话内冻结的样板是规则快照（`lib/preset.js:47-55` + `lib/concerto-rules.js:742-754`）。charter 照抄这个模式即可：会话首个 turn 读一次、会话内不重读，盘上改了要等下一个会话。

被否掉的两个路径，理由各一句：

- **记忆块**（`lib/memory-blocks.js`）：记忆块是「历史召回」用的检索面，charter 是常驻口径，塞进检索面等于每次召回都可能把它挤掉。
- **信件**：信是一次性事件，charter 是常态约束，用它承载就得每会话重投一次，比读一个文件贵。

### 4.2 预算与截断策略

预算：`charterSectionText()` 返回串 ≤800 字（第 2 节分配表）。

超预算时按这个顺序砍，**顺序即优先级，不许跳着砍**：

1. **名词表** —— 先砍词条，从「不被目标/红线/验收引用」的词开始。为什么最先：术语是可替代的，缺了它 agent 回不到错，只是慢一点（现查代码、现读文档都能补）；而阶段、验收、红线缺了会直接做错事。
2. **验收口径** —— 压成一句「本阶段完成 = <命令> 或 <可数事实>」，压不下去就只留一个指向原文的指针。为什么第二：它约束「做完没有」，判错代价是一次返工，比越界小。
3. **阶段** —— 压到一行（阶段名），不删。为什么第三：删了就失去「现在到哪」，但阶段名本身只有几个字，压字空间小、收益小，所以排在验收之后。
4. **不做清单** —— **只许把每条压到 ≤20 字，一条都不许删**。为什么：红线是给机器和人也包括未来 agent 看的最后防线，删一条 = 放一个越界口子；压字只损失可读性，不损失约束。要减条数，是人改 charter，不是截断器干的事。
5. **目标** —— 永不砍。一句 ≤60 字的东西已经没得压，砍掉它 charter 就只是个不做清单。

截断后必须**自报**：注入段末尾追加一行「已按预算省略：名词表（原 8 条）」之类的标记。理由是第 1.2 节第 5 条那个反例 —— `state.md` 砍头不告知，读到的人以为那就是全部（`lib/concerto-roles.js:99`）。截断不告知 = 假绿。

## 5. 每日总结

**谁触发**：主管当天最后一次结算前手写（没有新机制）。可选接线点是 watcher 的定时器（`lib/watcher-poll.js:107` 的 `setInterval(tick, tickMs)`，节拍取 watch/GitHub 两者较快那档，`lib/watcher-poll.js:64-67`），但本单**不接线**：先看人写两周，值不值得自动化有数据再谈。

**落点**：`docs/journal/<YYYY-MM-DD>.md`，一天一文件（`docs/design-backlog.md:75` 的建议落点）。理由：按日期一文件在 `git log` 里天然是一行一天，比单个不断变长的 `JOURNAL.md` 好读、也不会冲突。

**写什么**（四项，每项一行起）：

1. 今天合了什么（单号 + 一句话）；
2. 什么卡住了 / 等人点头的（对应锚点 risk 行 `lib/concerto-roles.js:221-243` 的同一批事实，但这里写「为什么」）；
3. 明天第一件（对应锚点 next 行 `lib/concerto-roles.js:245-251`）；
4. 与 charter 的偏差（有就写，没有写「无」）。

**与 charter 的关系**：总结是流水，永远不改 charter 的权威。总结里出现「目标变了 / 红线该改了 / 阶段换了」时，处置是**当轮去改 `docs/charter.md` 并留下 `- 签字：` 行**，总结里只留一行指针指向那次改动；不在总结里改写口径。理由：总结按天累积、无人签字，一旦它成了第二个口径源，下次换会话就读到两个互相矛盾的目标 —— 这正是本单要消灭的形态（第 1.2 节第 1、3 条）。

**龄期**：charter 头部 `- 更新：<ISO>` 用 `stateStamp` 的同一正则口径（`lib/concerto-roles.js:206-210`），超 30 天未更新由锚点 risk 行报一句（不新增闸、不新增工具）。轮转/归档：不做，量小。

## 6. 验收断言

### 6.1 机器判得了的

| 断言 | 判法 |
| --- | --- |
| 五字段齐 | 一条 `node --test` 用例数 `- 目标：/- 不做：/- 阶段：/- 验收：/- 名词：` 各一处，缺一即红 |
| 字数预算 | `charterSectionText(root).length <= 800`；超预算时返回串末尾必须有「已按预算省略」标记 |
| 砍序正确 | 造一份超预算 charter，断言结果里 `- 目标：` 仍在、`- 不做：` 条数不变、`- 名词：` 先消失 |
| 注入后真出现 | 用现成夹具 `test/helpers/preset-harness.mjs` 走真实 `agent/pre-step`，断言 `out.messages[0].content[0].text` 含 `## 项目 charter` 与目标原文（同款入口见 `test/preset-inject.test.mjs:220-235`） |
| 会话内冻结 | 同一会话改盘上 charter，第二个 turn 的注入文本不变；新会话才变（照 `test/preset-inject.test.mjs:237-262` 的模式） |
| 文档引用可解析 | 本仓已有判据 `doc-line-ref-basis` / `doc-line-ref-targets`（`lib/constraint-defs-docs.js:135`、`:207`）：charter 里写 `path:line` 就必须带 banner |
| 全仓判据自检 | `node scripts/self-check-constraints.mjs`（`scripts/self-check-constraints.mjs:1-20`）、`node scripts/sync-constraint-count.mjs --check` |

### 6.2 判不了的

- 目标写得对不对（是不是这个项目真要做的事）——只能人读。
- 5 条红线是不是真红线，有没有漏掉会咬人的那条 —— 只能人读。
- 名词表的解释准不准（会不会把一个词解释成另一个意思）—— 只能人读 + 代码抽查。
- 每日总结里的「为什么卡住」是否诚实 —— 只能人读。

### 6.3 子单建议（可直接 `code_op submit`）

下面验收命令里的 `node --test` 只是最小复核口径；真跑一律 `npm test`（`test/helpers/coordinate-home.mjs` 里设 `DSH_TEST_GUARD` / `DSH_COORDINATE_DIR` 做隔离），裸跑 `node --test` 会抹生产 marks。

1. **C1a 纯函数落地**：新增 `lib/concerto-charter.js`，导出 `charterSectionText(root, { maxChars = 800 })` 与 `truncateCharter(text)`，带 `node lib/concerto-charter.js` 自检 demo。写域 `lib/concerto-charter.js,test/charter.test.mjs,changelog.d/**`；验收命令 `node lib/concerto-charter.js && node --test test/charter.test.mjs`。
2. **C1b 接线注入**：`lib/preset.js` 的 `dynamicText` 里插 charter 段（会话内冻结，照 `rulesSnapshots` 模式），用例补进 `test/preset-inject.test.mjs`。写域 `lib/preset.js,test/preset-inject.test.mjs,changelog.d/**`；验收命令 `node --test test/preset-inject.test.mjs`。
3. **C1c 每日总结约定**（可选，最后做）：只落 `docs/journal/README.md` 的四项模板 + 一句「总结不改 charter」，不加判据、不改代码。写域 `docs/journal/**,changelog.d/**`；验收命令 `node scripts/self-check-constraints.mjs`。

ADR 目录挂钩点（只提一句，不在本单设计）：charter 里「阶段切换」的每次变更，将来可镜像成 `docs/ADR/` 下的条目；ADR 目录本身是另一条债（`docs/design-backlog.md:162`）。
