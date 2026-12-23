# 记忆与知识架构（设计稿 · S1/S2/S3 与记忆块已落地）

> 行号按 main `388cb9f34c2d91c405fbb8f5a6c69c433504db3d` 取（#310 按收尾时的 main 树重核；本文件里的 `path:line` 均按该树）。

> **文档状态（三态格式：已落地 / 已废弃 / 搁置）**
> - **已落地**：S1 `lib/concerto-memory-events.js`（events 写入 + 热冷下沉 + `code_memory query`）、S2 `lib/concerto-knowledge.js`（`knowledge.json` + 三处采集 + 派单注入）、S3 `lib/concerto-roles.js`（角色锚点 + 轮换注入）；记忆块（#291–#294）：`lib/memory-blocks.js`（`classify`/`project`/`recall`/`renderReminder`）、写侧 `lib/memory-blocks-store.js`（`writeProjection`/`rebuild`，落 `<主仓>/.Concerto/memory/archive/` 的 `index.jsonl`、`blocks/**`、`terms/index.json`；自动触发未接线，靠 CLI `--sync` 手动同步）、读侧 `lib/memory-blocks-read.js`（`loadArchive`/`queryMemoryBlocks`）与 `lib/tools-memory.js` 的 `code_memory query` 接线、注入侧 `lib/preset.js` 调 `renderReminder` 注入 R0/R1（R2 不进注入）；多模式检索（#341）：`lib/embedder.js`（ollama/openai-compatible/none、超时重试熔断、密钥脱敏）、`lib/memory-blocks-vector.js`（`archive/vectors/index.jsonl` 增量 sidecar，不含正文/key）、`queryMemoryBlocksMulti` 的 lexical/semantic/hybrid 与显式降级，`code_memory query` 新增 `mode`（缺省 lexical 兼容）；知识层多模式检索（#342）：`retrieveKnowledge` 新增 `mode=lexical|semantic|hybrid`（缺省 lexical 逐字兼容、零 embedding 调用，非 lexical 新增 `modeRequested`/`modeUsed`/`modeDegraded` 与显式脱敏降级）、`lib/knowledge-vector.js`（`.Concerto/memory/knowledge-vectors.jsonl` 向量 sidecar，不含正文/key，增量复用/自愈/纯命中不重写/只裁剪完整枚举前缀（`repo-canonical:rule:` / `constraint:` / `adr:`）的失效 hash 键、其余稳定 key 跨查询保留，非 ENOENT 读错误不覆盖旧缓存、写盘失败/读错误用内存向量继续保持 semantic/hybrid，只有查询向量不可用或本次候选 0 可用向量才降级 lexical，部分候选嵌入失败仍有向量时保持 semantic/hybrid 不降级）、`code_memory knowledge` 透传 `mode` 并仅非 lexical 首行输出 requested/used/degraded，semantic/hybrid 下记忆块走 `queryMemoryBlocksMulti` 并复用知识层 `queryVector`（同一查询只嵌入一次，块层预选命中直接并入、不再被 preview 二次打分；块层 warnings/降级透传）、历史单全量收集后按分数取 ≤3 条、事件层仍词法，离线评测 `scripts/knowledge-retrieval-eval.mjs`。
> - **已废弃**：无（`memory.md`/`agents/*.md` 仅保留路径与读写函数作历史/显式调用，结算钩子不再自动写，见 §5）。
> - **搁置**：本文其余仍是设计描述（如 §6.0 信使记忆锚点与 `memory.mode: own|hosted` 开关），未落地；与代码冲突时以代码为准。

> 状态：设计记录。用户在设计过程中逐步修正，本文件是当前共识，实现前可继续改。
> 取代：`lib/concerto-memory.js` 现有 `appendSessionMemory` / `appendAgentMemory` / `appendWorkspaceMemory` 三函数与 `memory.md` 落盘方式。

## 1. 为什么要拆

现在 `.Concerto/sessions/<sid>/memory.md` 存的是**结算报告截断成一行**，同时 `agents/*.md` 存同一份。结果是：

- 8 条记录全是「#9 完成…」「#11 审校…」的流水，读不出经验；
- 同一条报告存两份；
- 唯一跨会话共享层 `memory/workspace.md` 从未被写入（`appendWorkspaceMemory` 只在 demo 里被调用）；
- 派单**不注入**历史，只有冷恢复走 `memoryFor`。

根因是把两件不同的事塞进一个容器。所以拆成 **记忆（memory）** 与 **知识（knowledge）**。

## 2. 概念定义（用户口径）

- **记忆 = 最近做了什么**。时间线、事实、会过期。**消费者是主管（Agent，即 lead），用来决定下一步**；面板只展示主管编译后的状态，不读原始事件。
- **知识 = 总结的经验**。条目化、可复用、跨会话、给 Agent 用。

判据：如果一句话回答「我上次做到哪」→ 记忆；回答「做这类事该注意什么」→ 知识。

## 3. 两者对照

| | 记忆 memory | 知识 knowledge |
|---|---|---|
| 回答 | 最近做了什么 | 学到什么可复用 |
| 内容 | 事件流：谁、哪单、改了啥、结果、时间 | 提炼结论 + tags + 来源 |
| 作用域 | workspace / session 两层 | workspace 共享层 + rules 硬规则 |
| 写入 | 结算自动，无人工判断 | 从报告 `[经验]` 行提炼 / lead 口述 |
| 检索 | 不检索，按时间读尾部 | 按 folders/tags 相关性挑 top-N |
| 过期 | 时间衰减，超期归档，只留尾部 | 未命中 90 天降级，重复合并 hits+1 |
| 规模 | 会一直长，但只读尾 | 有界（数十~数百条） |
| 注入 | 「你上次做到 #18，刚落 REVIEW」 | 「这仓库踩过：合并冲突先 abort」 |
| 消费者 | 主管（含其 DSH 实现 lead）、面板、复盘 | 派单时注入实现者/审校者；主管结单时做判断依据 |

## 4. 消费者（决定要不要存）

| 角色 | 用不用记忆 | 用不用知识 | 说明 |
|---|---|---|---|
| **主管（director = lead）** | **用，读写** | 用（结单判断的输入） | 是一个**角色**，当前由 DSH 的 root agent（lead）实现，未来可换 Bot/独立 Agent（调度 §6.4）。**读**：事件尾部 3 条、`roles/director/{state.md,decisions.md}`、冷层按需查；**写**：结单复盘 `[经验]`、decisions.md、state.md（心跳）。典型用途=决定下一步派谁、要不要拆分、上单为什么 FAILED |
| 用户 / 操作者 | 看面板 | 不读 | 只消费主管编译后的状态（心跳报告、项目卡），不直接读原始事件；用户是最初的 A2A 输入源，不是记忆读者 |
| 实现者（子会话） | **半个** | 用（主要） | 只在「同 repo 同区域有人做过」时有价值；大部分单子独立，注入多即噪音 |
| reviewer | **不用** | 不用 | 「实现者声称做了什么」台账 `issues/<id>.json` 的 `report` 已有，二手转述不给 |
| 信使 | 不用（只读自己的 `messenger/state.json`） | 不用 | 信件内容不是记忆，不进 events/knowledge |

**结论：砍掉「子会话级」记忆，保留「角色级」记忆。** 一次性子会话结算即死，`agents/*.md` 删除；但主管不是一次性会话——换会话要接得上，所以 `roles/director/*` 必须留，且它是**记忆的主要读写方**，不是旁观者。

职责因此干净：**memory 给主管与面板看（主管是主要读者与主要写手），knowledge 给派单注入 + 主管结单判断用。**

## 5. 落盘结构

```
.Concerto/
  memory/
    rules.json                     硬规则（现状，不动）
    knowledge.json                 知识条目（新增）
    events/
      workspace.jsonl              记忆：跨会话事件流
      sessions/<sid>.jsonl         记忆：单会话事件流
    roles/<role>/                  角色层锚点（会话可换、记忆不丢），当前只有 director
      state.md                     阶段/未决/风险，主管调 code_role_heartbeat 时整份重写（定时触发在 S7 接）
      decisions.md                 拆单判据历史（同类任务不再重想）
    archive/
      workspace-<yyyy-mm>.jsonl    过期归档
  issues/<id>.json                 台账：报告全文留这里（已存在，不重复存）
```

**现状（与代码一致）**：`memory.md` 与 `agents/` 并未消失。`lib/concerto-memory.js` 仍保留并计算这些路径：经 `memoryDirOf`（`lib/concerto-workspace.js`，主管记忆根为 `.Concerto/directors/<key>/`）落到 `sessionMemoryPath` → `.Concerto/directors/<key>/memory.md`、`agentMemoryPath` → `.Concerto/directors/<key>/agents/<childId>.md`、`sessionRegionMemoryPath` → `.Concerto/directors/<key>/regions/<region>.md`；`appendSessionMemory`/`appendAgentMemory`/`appendSessionRegionMemory` 仍提供写入，`sessionMemorySectionText` 的 `includeAgents`/`includeRegions` 仍会读。区别在于结算钩子（`lib/index-child-end.js`）只追加 events，不再自动写这些 md；上面的 `.Concerto/sessions/<sid>/memory.md` 只是设计稿里的旧布局——`memoryDirOf` 只调用 `directorDir` 并 `mkdirSync(dir, { recursive: true })`，**不做旧目录自动迁移**（旧布局不会被自动 rename 到 `directors/<key>/`；`lib/concerto-memory.js` 注释里「会 rename」的说法与实现不符，待另单修正）。

### 5.0 实现落点

`roles/director/` **已实现**（`lib/concerto-roles.js`，issue #23）：

- `state.md`：主管心跳时整份覆盖（≤200 行，只留最后 200 行）；换会话后由 `lib/preset.js:23` 的 `dynamicText` 经 `agent/pre-step` user 头注入自动带入。
- `decisions.md`：拆单/取舍判据追加一行（换行压成空格）；超 500 行轮转到 `decisions.md.1`。
- 读取时机：每轮 turn 首个 step 注入时读 `state.md` + 台账摘要（`code_role_heartbeat` 写，`roleStateSectionText` 读）；文件缺失/读失败返回 `''`，不阻塞派单。
- 台账摘要：状态计数 + 未决单（REVIEW / FAILED / RUNNING 优先，最多 30 行）。

| 能力 | 函数 | 文件 |
|---|---|---|
| 追加事件（workspace / session，summary 硬截 120 字符） | `appendEvent(root, {scope, sid, ev})` | `lib/concerto-memory-events.js` |
| 读热层尾部（默认 3 条，最新在前） | `readRecentEvents(root, n, {scope, sid})` | `lib/concerto-memory-events.js` |
| 穿透热冷两层查询 | `queryEvents(root, {since, until, issue, text, limit, repos, sid})` | `lib/concerto-memory-events.js` |
| 热→冷下沉（月份 / 会话结束 / 超 200 条兜底） | `rollEvents(root, now)` | `lib/concerto-memory-events.js` |
| 单会话整份下沉（跨月 `rollEvents` 兜底，不在 `removeSession` 里做） | `sinkSession(root, sid)` | `lib/concerto-memory-events.js` |
| 结算钩子写入 + 注入侧读取 | `settleIssue`（结单时 `appendEvent`×2 + `rollEvents`）、`sessionMemorySectionText`（读 `readRecentEvents`） | `lib/concerto-dispatch-land.js` / `lib/concerto-memory.js` |
| 结算钩子（只追加事件，失败不挡落账） | — | `lib/concerto-dispatch-land.js` 的 `settleIssue` |
| 工具入口 `action=recent` / `action=query` | — | `lib/tools-memory.js` 的 `code_memory` |
| 旧 md 流水迁移 | `scripts/migrate-memory.mjs` | `scripts/` |
| 角色锚点路径 / 读 / 原子写 / 决策追加 | `roleDir` / `readRoleState` / `writeRoleState` / `appendDecision` | `lib/concerto-roles.js` |
| 台账摘要 + 注入文本 | `ledgerDigest` / `roleStateSectionText` | `lib/concerto-roles.js` |
| 主管心跳工具 | `code_role_heartbeat` | `lib/tools-introspect.js` |
| 主管锚点注入 | `installPreset` 的 `dynamicText`（`agent/pre-step` user 头注入） | `lib/preset.js` |
| 信箱未读注入（未读 = `pendingLetters`（`lib/letter-mailbox.js` 的 `scanMailbox` 读 `letters/inbox/` 一信一文件 + 老 `letters.jsonl` 减 `.moved.jsonl`）；只报计数 + 最新一封。`state:'replied'` 不参与） | `installPreset` 的 `dynamicText`（`agent/pre-step` user 头注入） | `lib/preset.js` |


### 5.1 memory 事件（JSONL 一行一条）

```json
{"ts":"2026-11-30T07:51:00.000Z","issue":"16","actor":"impl-16","role":"worker",
 "status":"REVIEW","files":["lib/concerto-workspace.js","lib/web-server.js"],
 "summary":"目录穿越×4、记忆隔离、argv 化，已 commit 2b9f928"}
```

- `summary` ≤120 字，**只放一句事实**，报告全文不在这里。
- `files` 从结算的 `changedFiles` 拿（已有）。
- 追加写，不读改写。

### 5.2 knowledge 条目

```json
{"id":"k-a1b2","text":"合并冲突时副本里先 git merge --abort 再 rebased=true 重试",
 "tags":["merge","conflict"],"scope":{"kind":"all"},
 "source":"issue-15","hits":3,"lastHit":"2026-11-30T07:00:00.000Z",
 "createdAt":"2026-11-29T10:00:00.000Z"}
```

- `text` 一句话，**规则**不是叙述（「X 会发生，所以做 Y」）。
- `scope` 与 `rules.json` 同构，可复用 `normalizeScope`。
- `hits` / `lastHit` 是淘汰依据，不是装饰。

## 6. 写入链路

### 6.0 信使的记忆锚点（跨项目角色的特殊性）

子 Agent 的记忆按 role×repo 隔离已有方案；**信使不落在其中任何一个格子里**——它是唯一跨项目的常驻角色，而记忆层现有落盘锚点是「仓库」（repo-scoped）。给信使单独定锚：

**锚点 = 工作区级，不是仓库级**。放 `<宿主工作区根>/.Concerto/messenger/`，与各项目仓库的 `.Concerto/` 平级。理由：信使服务所有项目，挂进任一仓库的记忆树，删/重建那个仓库就会弄丢信使状态。

**信使记忆是「状态」不是「知识」**。它要记住的不是经验，是三样东西：

```
messenger/
  state.json     项目索引：每项目当前阶段、未决事项、欠用户的汇报、待回执的信
  log.jsonl      对话流水 append-only，按天分文件，只审计与冷恢复尾部回放
```

- `state.json` 是唯一会被注入的东西；`log.jsonl` 只在冷恢复时取最近 N 行。
- 写回时机：**每处理完一封信原子写一次 state**（信使单实例串行，无并发问题，不需要锁）。
- 读回时机：信使会话重启（Agent 形态无跨重启记忆）→ 开场自动注入 state 摘要 + 最近对话尾部，这就是它的「常驻感」。
- 与 `memory.mode` 的关系：`own` 模式信使写自有本地文件+git（state/log 格式不变，只是自己管）；`hosted` 模式信使通过工具读写这个锚点，不落自有文件。
- 信使**不进 knowledge 层**：它不沉淀经验（那是主管/实现者的事），也不被项目知识注入——它只拿 state。它可以在信件里转述各项目主管的汇报，那是信件内容不是记忆。

至此记忆层四件套各司其职：`rules`（硬规则）、`knowledge`（项目经验，repo 过滤）、`sessions/events`（项目流水）、`messenger`（跨项目状态）。

**一次结算，两件事：**

1. 无条件追加一条 memory 事件（memory 层）。
2. 扫本次涉及的三方报告里的 `- [经验] …` 行（见下「经验写在哪」）→ 与现有 knowledge 做**去重比对**（判断是不是同一件事）：
   - 命中 → `hits+1`、`lastHit` 更新，不新增；
   - 未命中 → 新增条目，`source` 记 issue 号 + 谁写的。

### 6.1 经验写在哪（三个时机，不只结单）

用户定：结单时总结是主入口，但「实现者过程中自己发现问题并修好」也是真经验——若只允许结单写，就只有审查者能写，实现者的现场发现会丢。所以**三个时机都可以写，靠 `source` 区分**：

| 时机 | 谁写 | 写在哪 | 典型内容 |
|---|---|---|---|
| **交付时** | 实现者 | 交付报告的 `- [经验] …` 行（可多行） | 动手时撞到的坑：「副本 reset 会抹未提交改动，先 commit」 |
| **审校时** | reviewer | 审查报告的 `- [经验] …` 行 | 审出来的模式：「`-X theirs` 在解冲突时可能反向覆盖」 |
| **结单时** | 主管 | 结单复盘（`[经验]` 行 + 一句结论） | 提炼与判据：「这类改动必须前置验收判据，否则审计无锚」 |

- 三处格式相同：`- [经验] 一句话规则（怎么发现的）`——**写规则不写叙述**。
- 同一 issue 的多个来源在去重时合并成一条，`source` 变数组保追溯（`["issue-15:impl","issue-15:reviewer"]`）。
- **不自动从报告正文猜经验**：没写 `[经验]` 就没有，宁缺毋滥。
- 去重比对只在「同 issue + 同 tags」范围内跑，跨 issue 的相似先不合并（避免把不同项目的坑揉成一条）。
- **落地接线（#22 已接）**：三处都调同一个 `harvestAndStore`——`lib/concerto-dispatch-land.js` 的 `settleIssue`（实现者交付，role=`worker`）、`lib/index-child-end.js` 的 reviewer 结算分支（role=`reviewer`）、`lib/tools-concerto-set.js` 的 `set report=`（主管复盘，role=`main`）。采集全包 `try/catch`，抛错只吞不挡落账。

**其它入口：**

- lead：`concerto action:"memory"` / 未来的 `knowledge add`，口述入库。
- 子会话：`code_memory` 从只读升级为可 `add`（标来源）。

报告里没有 `[经验]` 行 → 只写 memory，不动 knowledge。**不自动从报告里猜经验**（猜出来的都是噪音）。

### 6.2 仓库维度（#33）

多仓工作区共用一个 `.Concerto/`（`resolveMemoryRootDir` 向上找），不收窄的话 A 仓的活动与经验会灌进 B 仓的派单。口径：

- **标识**：`repoIdentity(issue, dir)`（`lib/concerto-repo.js`）——优先 `issue.repo`，否则仓库目录名；两者都没有返回 `[]`。写入与注入两侧共用它，同一 issue 算出的标识必须稳定。
- **事件**：`appendEvent` 的 ev 可带可选 `repos: string[]`；写入方（worker 结算、watcher 派单注入、code_memory）统一传 `repoIdentity`。`readRecentEvents` / `queryEvents` 收 `{ repos }`，不传 = 不过滤（单仓行为零差异）；传了则按交集收窄，**事件 `repos` 为空 = 「通用」，仍命中**。
- **知识**：`harvestAndStore` 调用点（settleIssue / index.js reviewer+auditor / tools.js 主管）都带 `repoIdentity`；`listKnowledge({ repos })` 的过滤实现为 `i.repos.length === 0 || intersects(...)`——`repos: []` 的旧条目与口述入库的经验按「通用」对任何 repo 注入，不能靠过滤静默清掉。
- **注入**：`buildInjection(dir, { role, folders, repos })` 与 watcher 的 `rulesForRole(dir, role, issue)` 都传仓库标识；reviewer/auditor 本就不注入（#11），不受影响。

## 7. 读取链路

**派单（`lib/concerto-dispatch.js` 的 promptPrefix）分两段注入：**

```
## 最近活动（事实）
- #18 lib 中危批已合并 REVIEW
- #17 文档对齐已 DONE
-（workspace 尾部 3 条）

## 相关经验（经验，未必适用）
- 合并冲突先 abort 再重试
- 副本 reset 会抹掉未提交改动，落 REVIEW 前先 commit
-（按 issue folders/tags 匹配 top-5）
```

标头不同，Agent 能分清哪个是事实、哪个是经验。

**lead 侧：**

- `code_state` / 面板读 memory 尾部，回答「最近做了什么」；
- `code_memory` 保留只读清单能力，加 `search`（检索 knowledge，复用 `lib/kb.js` 的 embedder，词法回退已有）。

## 8. 生命周期：热层与冷层（记忆分两级，只下沉不消失）

**要防的具体故障**：会话还记着「上周那个坑」，但记忆文件里已经查不到了——人问一句，Agent 答「没记录」，实际是被轮转删了。所以记忆分层不是「过期删除」，是**热 → 冷下沉，两层都可查**。

| 层 | 范围 | 位置 | 谁读 | 何时下沉 |
|---|---|---|---|---|
| **热层 hot** | 最近 30 天 **或** 200 条（先到为准） | `events/workspace.jsonl`、`events/sessions/<sid>.jsonl` | 派单注入（尾部 3 条）、lead 开工判断 | 超窗口的条目按月挪出 |
| **冷层 cold** | 更早的全部，按月一段 | `archive/workspace-<yyyy-mm>.jsonl` | **只在查询时读**：`code_memory query{since,until,issue,text}` | 永不删除 |

划分规律（三条，机械可判）：
1. **按时间**：进入新月份时，上月之前的事件段整体下沉——不逐条判断，避免边界抖动；
2. **按会话边界**：会话结束（session 关闭/轮换）时其 `sessions/<sid>.jsonl` 整份下沉，单会话不需要热层（它已经没人读了）；
3. **按条数兜底**：热层超过 200 条时，最老的先下沉到当月归档。

**查询必须穿透两层**：`code_memory query`（以及 lead 面板里的「找一下」）先扫热层、再扫冷层，结果按时间倒序合并。这样「会话记得但记忆查不到」不会发生——会话能记得的东西，冷层里必然还有。冷层靠**月份文件名 + issue 号**定位，不需要额外索引；量大了再加（`archive/index.jsonl` 只存 `{month, issue, sid, ts}` 三元组）。

- knowledge：`hits+1` 靠注入后被引用（实现者报告写 `[记忆#k-a1b2]`，可选）；90 天未命中降级 `archived:true`，不再注入但保留可查；重复条目合并时 `source` 拼接保追溯。
- **不做自动删除**。记忆下沉、知识降级，两者都可查——只有人明确说删才删。

## 9. 迁移

1. 现有 `.Concerto/sessions/<sid>/memory.md` 8 条 → 转 `events/workspace.jsonl`（保留历史）。
2. 人工从中提炼 3~5 条进 `knowledge.json` 做初始值。
3. 删 `agents/*.md`。
4. `memory/workspace.md`（若存在）内容并入 knowledge 后删。

## 10. 实现拆分

| 单 | 范围 | 文件 |
|---|---|---|
| **#21 记忆层** | events JSONL 两作用域写入 + 尾部读取 + 过期归档 + 迁移脚本 + 删 memory.md/agents | `lib/concerto-memory.js`、`lib/concerto-memory-events.js`、`lib/index-child-end.js:349-350`（结算钩子）、`lib/tools-memory.js` |
| **#22 知识层** | knowledge.json + `[经验]` 提炼去重 + 命中计数 + 相关性注入 + `code_memory` add/search | `lib/concerto-knowledge-store.js`、`lib/concerto-experience.js`（采集去重）、`lib/concerto-dispatch-land.js`（settleIssue 接线）、`lib/tools-memory.js` |

#22 依赖 #21 的事件结构但代码不重叠，可并行；#22 先定 schema 供 #21 引用。

## 11. 待定

**已定（2026-11-30 用户拍板）**
- ~~相似度阈值用词法还是向量~~ → 见下「这个词指什么」：**只用于知识去重**（判断新经验与旧条目是不是同一件事），与记忆无关；先词法（Jaccard + 关键词），向量可选，避免 embedder 挂起拖慢结算。
- ~~`[经验]` 行是否强制进任务书~~ → **是**，且不止一处：实现者交付报告、reviewer 审查报告、主管结单复盘三处都可写（§6.1），任务书模板里把这一行加进「交付要求」。
- ~~面板是否展示 memory 时间线~~ → **不展示**：当前在做 Bot Harness 面板，DSH 自身面板都还没做，此事挂起不做。

**仍待定**
- 无。冷层索引与 tags 来源已定（见上），设计稿视为定稿；落地细节随实现调整，改动回写本文件。

**知识 tags 的来源（已定）**：默认从 issue 的 `folders` 派生（零负担）；实现者/审校者可在 `[经验]` 行末尾手写 `#tag` 覆盖或追加。例：

```
- [经验] 解冲突用 -X theirs 会反向覆盖，先 --abort 再 rebased 重试 #git #merge
```

派生规则：`folders` 的末段路径名（`lib`、`web/src/pixel` → `pixel`）+ 手写 `#tag` 合并去重，上限 5 个。手写优先（覆盖同名派生 tag 的权重）。


## 12. 事件流补充（#326）

- `workspace.jsonl` 新增几类运维事件（只追加，读取侧照旧容忍坏行）：`gate_refuse`（合并闸拒绝，带 `issue`/`code`）、`skip_grant` / `skip_expire`（跳过留痕的发放与过期，带 `issue`/`gate`/`expiresAt`）。
- `lib/concerto-memory-events.js` 导出 `readAllEvents(root, {scope, sid})`：读热层 + 同 scope 的冷层归档全部原始事件（不裁剪、不去重），供 `lib/concerto-metrics.js` 的 `computeMetrics` 从事件/台账重算结果指标（缺字段显式 `unknown`；`rollEvents` 下沉后事件仍在，指标不缩水）；`code_state` 末尾输出「结果指标」行。设计依据见 `docs/self-maintaining-core-design.md` §5 / §10。
