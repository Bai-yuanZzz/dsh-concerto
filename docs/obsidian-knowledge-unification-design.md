# Obsidian 统一知识读写架构设计（#332）

> 证据基线：main `855f687`（2026-12-22 取数）；本单只落设计稿，不改运行时代码。
> 日期：2026-12-22　状态：S1–S4 已实现（2026-12-23，#337/#338/#339；S5 可选未做）
> 口径：本文引用现有实现一律写文件名、函数名、常量名，不写易漂移的行号。运行时台账数字（例如取数时点私有 `knowledge.json` 为 203 条、version 1）只是取数时点快照，实施前必须重新核对。

## 0. 现状事实与口径（已有实现 vs 拟实施方案）

本节把「仓库现在是什么」与「本文提议什么」分开写，避免把设计稿读成已落地。

| 层 | 已有实现（基线事实） | 现状约束 | 拟实施方案（本文） |
|---|---|---|---|
| 私有知识 | `.Concerto/memory/knowledge.json` 单文件全量条目；读写入口 `lib/concerto-knowledge-store.js` 的 `readKnowledge` / `writeStore` / `withWriteLock` / `addKnowledge` / `bumpUsed`；写根由 `lib/concerto-private-root.js` 的 `privateRootOf` 解析到主工作区；跨进程锁与原子替换来自 `lib/fs-lock.js` 的 `withFileLock` / `writeFileAtomicAsync` | 所有条目（人类规则文本 + `hits`、`feedback`、`promotion`、`hardening`、`blame`、`verifyRefs` 等机器字段）混在同一个 JSON 里；`.Concerto/` 被 `.gitignore` 忽略，且默认点目录 | 私有可见层改为一条目一个 Markdown（v2），机器状态迁到独立侧车目录；`knowledge.json` 只作为一次性迁移输入 |
| 公开知识 | `docs/knowledge/<id>.md`，frontmatter 为 JSON（`lib/concerto-public-kb.js` 的 `parsePublicFile` 用 `JSON.parse`）；`PUBLIC_KB_DIR`、`ADR_DIR`、`PUBLIC_ID_RE`、`PUBLIC_TYPES`、`PUBLIC_STATUSES`；读 `readPublicKB`，写 `writePublicEntry`，校验 `validatePublicEntry`，构造 `buildPublicEntry`，投影 `KB_PROJECTION_REL`、`readKBProjection`、`reconcilePublicKB` | 公开层 canonical 在仓库树内；写入口要求 issue worktree；公开层只允许 repo 级；`docs/ADR` 目前只有常量与 `adrHash` / `checkAdrRefs`，目录尚未创建（取数时点 `docs/knowledge/` 只有 `README.md`） | 同一 Markdown 格式 v2，frontmatter 改为 YAML；公开写仍强制走 issue worktree → 审校/测试/判据 → PR，合并后才是 canonical |
| 验证记录 | `lib/concerto-verify-records.js` 的 `VERIFY_AUDIT_REL = .Concerto/memory/audit/verify-records.jsonl`、`appendVerifyRecord`、`validateVerifyRefs`、`filterSuccessfulVerifyRefs`、`verifyTargetHash`；唯一执行器 `lib/concerto-verify-runner.js` 的 `runVerify` / `verifyKnowledge` | 条目只存 `verifyRefs`，状态由验证记录反推；`addKnowledge` 拒绝调用方自带的 `verify` 字段 | 保持不变；v2 仍只存 `verifyRefs` 引用，`status` 由记录派生，不信任 frontmatter 写入 |
| 投影与冲突 | `lib/concerto-public-kb.js` 的 `KB_PROJECTION_REL = .Concerto/memory/kb-projection.json`；`reconcilePublicKB` 只投影 `valid === true` 的公开条目，投影内容为 `{ id, hash }`；同 id 冲突本地标 `stale` / `conflict: "repo-canonical"`；`writePublicEntry` 在非 issue worktree 直接拒绝 | 投影已做到「只存 id+hash」；公开层读取仍在工作树上进行，主仓手改会进入工作树视图 | 投影契约沿用并纳入 v2 的语义 hash；公开层 canonical 读取按 git 提交对象固定（见 §7 H3） |
| 检索与反馈 | `lib/concerto-knowledge-loop.js` 的 `retrieveKnowledge`、`recordKnowledgeFeedback`、`SEARCH_LAYER_ORDER`（`negative-cache` → `repo-kb` → `repo-canonical` → `private` → `private-memory`） | 索引/反馈等机器状态与人类条目同文件 | 检索顺序不变，机器状态改读侧车；人类文档变更不改写机器字段 |
| 依赖 | `package.json` 的 `dependencies` 为空，没有直接 YAML 依赖；`package-lock.json` 中存在经工具链带入的传递依赖 `yaml@2.9.1` 与 `js-yaml@4.3.2` | 传递依赖不是承诺，升级/裁剪工具链后可能消失 | 实施时在 `package.json` 显式声明直接依赖 `yaml@2.9.1`（已决决策 2）并锁定版本，统一从 `EntryCodec v2` 这一个模块导入（见 §7 H10） |

取数时点的公开/私有文件形状仅作背景，不作为验收数字；任何迁移前后计数都应在实施时重新查询。

## 1. 目标与非目标

### 1.1 目标

- 让 Obsidian 成为**文件系统上的可选编辑器**，而不是一个运行模式：核心逻辑不探测、不判断「有没有 Obsidian」。
- 公开层（`docs/knowledge`、`docs/ADR`）与私有层（本机可见目录）**共用同一套 Markdown 文件格式、Entry 编解码器和校验器**；差异只在存储策略、`level` 与写入门禁。
- 把人类知识与机器热状态（`hits`、`feedback`、`promotion`、`hardening`、`blame`、blocked 状态、verify 记录、索引等）物理分离，避免 Obsidian 保存旧缓冲区时覆盖机器写入。
- 显式定义两处真正的分叉：公开/私有的权威归属与写入门禁；文件外部编辑/服务调用的入口（`ExternalEditIngress`）。
- 给出可拆实现单的分阶段落地计划、机制层隐患收口与可断言验收，以及已定稿的决策清单（§9）。
- 明确现有 `knowledge.json` 与公开层 JSON frontmatter 只做**一次性迁移输入**，迁移后只有一条写路径，不双写。

### 1.2 非目标

- 不新增管理角色、审批角色、常驻守护进程或新的消息链路；不重写合并闸、审校闸与判据引擎。
- 不改变公开层「issue worktree → 审校/测试/判据 → PR → 合并」的既有流程，也不允许 Obsidian 绕过它。
- 不为「无 Obsidian」和「有 Obsidian」维护两份格式或两条业务分支。
- 不在本设计单中改运行时代码、测试、依赖清单或创建 `knowledge-private/**`、`.Concerto/**`。
- 不规定 Obsidian 的插件或主题；不把 `.Concerto` 机器目录暴露给 Obsidian。

## 2. 统一原则

1. **Obsidian 可选、核心不感知**：核心只认「文件何时被外部改动」这一通用入口；没有 Obsidian 时同一入口由 CLI/测试/其他编辑器触发，行为一致。
2. **公开/私有同格式**：一份 v2 Markdown 格式，`EntryCodec v2` 编解码，`Validator / Canonicalizer` 共用；`level`、存储根与写入门禁决定条目能落在哪里。
3. **人类知识与机器侧车分离**：Markdown 里只放人类可编辑字段与不可变引用（如 `verifyRefs`、`adrRefs`）；`hits`、`feedback`、`promotion`、`hardening`、`blame`、blocked、verify 记录、索引、锁状态等只存机器侧车，Obsidian 永远不打开。
4. **canonical 归属显式**：同一事实只有一个 canonical 归属。repo 级归公开层；workspace/session/factory 级归私有层；本地私有层对公开层条目只保存 `id + hash` 投影，不存正文。
5. **写入先过入口**：任何写入（Agent/CLI/UI 或外部编辑器）都经过 `Knowledge Core` 的同一校验/规范化路径；不存在绕过校验直接改索引的旁路。
6. **状态由证据派生**：`status` 不信任 frontmatter 自报；`verified` 必须能追到执行器生成的 `VerifyRecord`，否则降级/拒绝。
7. **失败不改索引**：半文件、坏 YAML、超限文件、重命名错位等一律判为无效事件，保留上一份有效索引与侧车，不产生半个条目。

## 3. 架构

```mermaid
flowchart TB
  subgraph Entry["入口"]
    A["Agent / CLI / UI"]
    O["Obsidian（可选编辑器）"]
  end

  A --> KC["Knowledge Core"]
  O -->|"保存文件"| ING["ExternalEditIngress"]
  ING --> KC

  KC --> CODEC["EntryCodec v2"]
  CODEC --> VAL["Validator / Canonicalizer"]
  VAL --> ROUTER["StoreRouter"]

  ROUTER -->|"level=repo（公开）"| GW["PublicWriteGate"]
  ROUTER -->|"level=workspace/session/factory（私有）"| MSP["MdStorePort"]

  GW --> MSP
  MSP --> PUB["公开层：docs/knowledge、docs/ADR"]
  MSP --> PRIV["私有可见层：knowledge-private/（非点目录）"]

  KC <--> SIDE["机器侧车目录：.Concerto/memory/knowledge-sidecar/"]
  MSP <--> SIDE

  PUB -->|"issue worktree → 审校/测试/判据 → PR → 合并"| MAIN["main canonical"]
  PRIV -->|"本地直改，经 Ingress 校验后入索引"| LOCAL["本机主工作区 private root"]
```

职责边界（拟新增模块，均在 `lib/` 或经既有模块扩展，具体落点在实现单决定）：

| 组件 | 职责 | 不做什么 |
|---|---|---|
| `Knowledge Core` | 统一用例入口：增删改查、反馈、验证、发布、对账 | 不直接读写磁盘，不判断是否有 Obsidian |
| `EntryCodec v2` | Markdown（YAML frontmatter + 正文）↔ 条目对象；确定性序列化 | 不做 schema 业务校验，不做权限/门禁 |
| `Validator / Canonicalizer` | schema 闭集校验、id 规范化、字段排序、语义 hash、脱敏扫描；拒绝机器字段混入人类文档 | 不决定写到哪一层，不提交/不合并 |
| `StoreRouter` | 按 `level` + 请求写域选择公开层或私有层，解析写根 | 不绕过 `PublicWriteGate` |
| `PublicWriteGate` | 公开层写门禁：只允许 issue worktree、只允许 repo 级、验证记录/ADR 引用/脱敏检查、显式发布 | 不代替审校、测试、判据或合并闸 |
| `MdStorePort` | 文件读写端口：锁内读取、稳定性检查、原子替换、按锁写临时文件再 rename | 不解析 YAML 语义，不修改机器侧车 |
| `ExternalEditIngress` | 观察外部文件改动（监听 + 周期对账兜底），读稳定文件后交给 Core；按侧车的版本链与上次同步快照判定外部保存基线，无法证明基线时保留双方版本并标冲突；幂等事件 | 不信任半文件，不依赖外部编辑器提供 `baseHash`，不反向覆盖用户原文 |
| 机器侧车目录 | 存放 `hits`、`feedback`、`promotion`、`hardening`、`blame`、blocked、verify 索引、版本链快照、冲突现场、生成号等 | 不被 Obsidian 映射，不进 git |

## 4. 统一文件格式 v2

### 4.1 文件形状

- 一个条目一个文件，UTF-8、LF；首段是 `---` 包裹的 YAML frontmatter，之后是 Markdown 正文。
- 文件名恒为 `<id>.md`（`id` 须匹配 `PUBLIC_ID_RE`：`^[a-z0-9][a-z0-9._-]{1,63}$`，忽略大小写）；`id` 与文件名均永久不可变，不随修改、改名或复用变化。人类可读标题写 `title`（白名单不含 `aliases`，不另设别名键）；要换 `id` 只能新建条目并用 `supersedes`/重定向记录指向旧 id。
- frontmatter **只允许一层扁平字段**：标量或标量/引用列表；禁止任意嵌套、禁止锚点 `&`/别名 `*`、禁止自定义 tag、禁止多文档。**键白名单** = §4.2 字段总表列出的完整闭集（示例与总表键集一致）；白名单之外的未知键判校验失败。
- 复合值的展平规则（唯一编码，不做兼容分支）：
  - 固定形状对象按「字段前缀 + 子键首字母大写」展平为多个标量键：`scope.*` → `scopeRepos`/`scopeFolders`/`scopeRoles`；`fingerprint.gateId`/`errorCode`/`pathClass`/`commandClass`/`errorSignature` → `fingerprintGateId`/`fingerprintErrorCode`/`fingerprintPathClass`/`fingerprintCommandClass`/`fingerprintErrorSignature`；旧版字符串型 `fingerprint` → `fingerprintText` 标量（与对象型互斥，对象型存在时 `fingerprintText` 为空串）。
  - 嵌套 `env` 对象（`normalizeEnv` 的 `os`/`runtime`/`sandbox`/`network`/`versions`）不逐子键展开，整对象存为一个 **规范 JSON 字符串标量** `scopeEnv`：键按字典序、无多余空白、单行、空环境为空串；校验先 `JSON.parse` 再按 `normalizeEnv` 闭集检查，非法 JSON 或未知子键判 `ENV_INVALID`。`scopeEnv` 的迁移来源按优先级取 `scope.env`（公开/私有同名字段）→ 私有顶层 `env` → `problem.env`；来源之间取值冲突时迁移 dry-run 报冲突、不静默丢弃。
  - v1 私有条目的语义字段（`rule`/`detail`/`problem`/`gate`/`nongate`/`trust`/`supersedes`/`supersededBy`）归属 human frontmatter 或正文，逐项映射见 §4.2 总表；`source`/`sourceKeys`/`recurrenceLowerBound`/`sameCause`/`negative` 与其余热状态归属侧车，见 §4.4。迁移器必须对 `normalizeItem` 的每个返回字段（嵌套对象逐子键）都有明确落点（human / 正文 / 侧车），不存在「不在白名单就丢」的字段。
- 既有公开 frontmatter 的 `PR`、`commits`、`owner` 在 v2 的归属：三者是公开条目的发布层 provenance（`PR` 为 PR 引用字符串列表、`commits` 为提交摘要字符串列表、`owner` 为字符串默认空串），**留在人类 frontmatter**（YAML 扁平列表/标量，键名原样沿用，不重命名），不进侧车；迁移器从旧 JSON frontmatter 原样搬到 YAML，不丢字段。`lastVerifiedAt` 是验证派生值，只进侧车、不进人类文档。v1 的 `hashPublicEntry`（经 `canonicalPublicEntry`）实际覆盖 `lastVerifiedAt`、`updatedAt`、`PR`、`commits` 等公开字段且不覆盖正文；`reconcilePublicKB` 的覆写/条件回填口径与 v2 `entryHash` 不同，v1/v2 算法差异与分阶段对账规则统一见 §4.3，不得把 v1 口径直接套到 v2 上。
- `adrRefs` 在 v2 只定一种形态：扁平引用串列表 `"ADR-001@<hash>"`（id 精确匹配、hash 为 `adrHash` 口径的 16 位内容摘要）；现有 JSON 的 `[{ "id", "hash" }]` 由迁移器逐条转成该串。不引入 `adrRefIds` + `adrRefHashes` 之类的平行字段；条目内 `adrRefs` 重复 id、缺 `@`、hash 非 16 位十六进制或 id 非法一律判校验失败。`verifyRefs` 只放执行器记录 id 列表。
- 机器字段不允许出现在 frontmatter：`hits`、`feedback`、`promotion`、`hardening`、`blame`、`invalidBlame`、`signal`、`blockedReason`/`blockedAt`/`expiresAt`、`conflict`、`stale`、`sameCause`、`negative`、`lastUsedAt`、`lastVerifiedAt`、`source`、`sourceKeys`、`recurrenceLowerBound` 等一律进侧车；出现即判 `MACHINE_FIELD_IN_HUMAN_DOC`。
- `status` 字段可作为人类声明存在，但读取时由验证记录与事件派生；写入 `verified` 若没有对应成功 `VerifyRecord`（或 `verifyRefs` 校验失败）则降级为 `draft`/`stale`。

### 4.2 公开/私有共用示例

示例列出白名单的**完整键集**（字段总表见下）；例中某些值为空串/空列表，只为展示键的形状。私有条目里 `gate` 与 `nongate` 二选一按需填值（互斥），公开层两者留空；示例取空值。

```md
---
formatVersion: 2
id: example-entry-id
type: problem
level: repo
status: draft
title: 一句话结论
symptoms:
  - "报错码或关键词"
gate: ""
nongate: ""
trust: observed
scopeRepos:
  - "owner/repo"
scopeFolders: []
scopeRoles: []
scopeEnv: '{"os":"windows","runtime":"node-22"}'
fingerprintGateId: ""
fingerprintErrorCode: "E42"
fingerprintPathClass: ""
fingerprintCommandClass: ""
fingerprintErrorSignature: ""
fingerprintText: ""
cause: "根因"
solution: "解法与适用条件"
verifyRefs:
  - "vr-20261222-0001"
adrRefs:
  - "ADR-001@0123456789abcdef"
sourceIssues:
  - "123"
supersedes: []
supersededBy: []
PR: []
commits: []
tags:
  - "example"
owner: ""
shareable: false
createdAt: "2026-12-22T00:00:00.000Z"
updatedAt: "2026-12-22T00:00:00.000Z"
reviewAfter: ""
---

# 一句话结论

正文说明。公开层与私有层共用这份格式；`level` 为 `workspace`/`session`/`factory` 时只落私有可见层，私有层也可保存 `repo` 级本地候选（待发布）。
```

#### 4.2.1 字段总表（白名单唯一来源）

键集与上方示例完全一致；共 35 个键。`type`/`level`/`status` 只能取现有闭集（`KNOWLEDGE_KINDS`、`KNOWLEDGE_LEVELS`、`KNOWLEDGE_STATUSES`）。`trust` 的白名单是四值：`KNOWLEDGE_TRUST` 的三值（`observed`/`derived`/`unverified`）或空串 `""`（表示「未声明」）；空串不是 `KNOWLEDGE_TRUST` 成员，只对应 `normalizeItem` 把缺失/非法 `trust` 归一为 `''` 的既有口径，正常声明值只在这三值闭集内。迁移时旧条目的缺失/非法 `trust` 落为空串（未声明），直接写任意其它字符串判 `ENUM_INVALID`。

| v2 键 | 形状 | 层 | v1 来源（`normalizeItem` / `canonicalPublicEntry`） | 说明 |
|---|---|---|---|---|
| `formatVersion` | 标量 `2` | 共用 | 新增 | 固定值，缺失即失败 |
| `id` | 标量 | 共用 | `id` | 稳定不变，与文件名一致 |
| `type` | 标量枚举 | 共用 | 公开 `type` / 私有 `kind` | 私有缺省 `kind` 迁移为 `fact` |
| `level` | 标量枚举 | 共用 | 私有 `level` / 公开隐含 `repo` | 公开层只允许 `repo`；私有层可保存 `repo` 级本地候选；存量缺失按 `repo` 迁移，非法值阻塞 |
| `status` | 标量枚举 | 共用 | `status` | 人类声明；有效状态由 `VerifyRecord` 派生 |
| `title` | 标量 | 共用 | 公开 `title` / 私有 `rule` | 标题即结论 |
| `symptoms` | 标量列表 | 共用 | 公开 `symptoms` / 私有 `problem.symptom` + `problem.errorSignature` | 去重合并 |
| `cause` | 标量 | 共用 | 公开 `cause` / 私有 `problem.rootCause` | |
| `solution` | 标量 | 共用 | 公开 `solution` / 私有 `problem.solution ?? detail`（仅 `problem.solution` 为 null/undefined 时回退 `detail`，空串不回退） | 对齐 `publicEntryViewFromItem` 的既有回退；`detail` 始终落 Markdown 正文 |
| `gate` | 标量 | 私有为主 | 私有 `gate` | `@gate:<id>` 规则归宿；与 `nongate` 互斥 |
| `nongate` | 标量 | 私有为主 | 私有 `nongate` | `@nongate:<理由>`；`gate` 非空时 `nongate` 必须为空 |
| `trust` | 标量枚举 | 私有为主 | 私有 `trust` | 三值闭集 `KNOWLEDGE_TRUST` 或空串 `""`（未声明），详见本节开头 |
| `scopeRepos` | 标量列表 | 共用 | 公开 `scope.repos` / 私有 `repos` | 规范化小写 |
| `scopeFolders` | 标量列表 | 共用 | `scope.folders` | |
| `scopeRoles` | 标量列表 | 共用 | `scope.roles` | |
| `scopeEnv` | 规范 JSON 字符串 | 共用 | `scope.env` / 私有 `env` / `problem.env` | 编码规则见 §4.1 |
| `fingerprintGateId` | 标量 | 共用 | `fingerprint.gateId` | 五个子键合并为对象型 |
| `fingerprintErrorCode` | 标量 | 共用 | `fingerprint.errorCode` | |
| `fingerprintPathClass` | 标量 | 共用 | `fingerprint.pathClass` | |
| `fingerprintCommandClass` | 标量 | 共用 | `fingerprint.commandClass` | |
| `fingerprintErrorSignature` | 标量 | 共用 | `fingerprint.errorSignature` | |
| `fingerprintText` | 标量 | 共用 | 字符串型 `fingerprint` | 与对象型五键互斥 |
| `verifyRefs` | 标量列表 | 共用 | `verifyRefs` | 只放执行器记录 id |
| `adrRefs` | 标量列表 | 公开为主 | `adrRefs`（对象数组） | 迁移为 `"<id>@<hash16>"` 串列表 |
| `sourceIssues` | 标量列表 | 共用 | 公开 `sourceIssues` / 私有 `source[].issue` | 私有 `source` 全量仍进侧车 |
| `supersedes` | 标量列表 | 私有为主 | 私有 `supersedes` | 取代的旧 id |
| `supersededBy` | 标量列表 | 私有为主 | 私有 `supersededBy` | 被哪些新 id 取代 |
| `PR` | 标量列表 | 公开 provenance | `PR` | v2 `entryHash` 不参与；v1 `hashPublicEntry` 参与（对账口径见 §4.3.1） |
| `commits` | 标量列表 | 公开 provenance | `commits` | v2 `entryHash` 不参与；v1 `hashPublicEntry` 参与（对账口径见 §4.3.1） |
| `tags` | 标量列表 | 共用 | `tags` | |
| `owner` | 标量 | 共用 | `owner` | 参与 `entryHash` |
| `shareable` | 布尔标量 | 共用 | `shareable` | |
| `createdAt` | 时间戳标量 | 共用 | `createdAt` | 参与 `entryHash`（与既有 `hashPublicEntry` 一致） |
| `updatedAt` | 时间戳标量 | 共用 | 公开 `updatedAt`；私有由写路径生成 | v2 `entryHash` 不参与；v1 `hashPublicEntry` 参与（对账口径见 §4.3.1） |
| `reviewAfter` | 时间戳标量 | 共用 | `reviewAfter` | 参与 `entryHash`（与既有 `hashPublicEntry` 一致） |

正文（非 frontmatter）承载 `detail` 与公开条目的说明文字；两者合并为 Markdown 正文，不设 `detail` 键。迁移/公开视图的 `solution` 取值统一为 `problem.solution ?? detail`（与 `lib/concerto-public-kb.js` 的 `publicEntryViewFromItem` 一致：只有 `problem.solution` 为 null/undefined 才用 `detail`，空串 `""` 不回退）：老条目没有 `problem.solution` 时 `solution` 以 `detail` 值填充，不能让公开视图的 `solution` 变空；`detail` 仍写入正文，不丢失。对已发布公开文件做 v1 基线对账时按同一回退规则重建 v1 视图并重算 v1 hash（见 §4.3.3），不把 v2 `entryHash` 与 v1 `pub.hash` 直接比较；历史已发布文件若出现差异，迁移 dry-run 逐条列出并要求不丢字段地转成 v2 后重算对账。

说明：

- 同一个文件搬到另一层时只改 `level`/`scopeRepos` 与写入目标，不换编解码器。
- 公开层额外要求 `level: repo`、`scopeRepos` 非空且包含本仓库、`type` 属于 `PUBLIC_TYPES`、`status` 属于公开集合（不出现 `promoted`/`retired`）；私有层保留完整 `type` 与 `status` 集合。
- 示例中的 `status: draft` 只是人类声明；读取/索引用的是从验证记录派生出的有效状态（见 §4.1），写入 `verified` 必须能追到成功的 `VerifyRecord`，否则降级。
- `PR`、`commits`、`owner` 沿用现有公开字段名留在人类 frontmatter（见 §4.1），迁移时原样搬运；`lastVerifiedAt` 不在人类文档，只进侧车（见 §4.4）。
- 正文是给人读的说明；检索字段、索引派生字段不写进正文。

### 4.3 Canonicalizer 与 hash

- **确定性序列化**：`EntryCodec v2` 输出固定键顺序、固定缩进（2 空格）、统一引号规则、列表换行规则，便于 diff 与稳定 hash；读取端允许等价 YAML 排版（键重排、引号风格、尾部空白），先 `Canonicalizer` 再比较。
- **两种摘要分开**：
  - `fileDigest`：原始文件字节摘要，只用于变更检测/幂等去重；
  - `entryHash`：语义摘要，覆盖规范化后的内容类人类字段 + 规范化正文（例如统一换行、去行尾空白）；不覆盖机器侧车字段（含 `lastVerifiedAt`）、发布层 provenance（`PR`、`commits`）、`updatedAt`、`formatVersion` 与不参与语义的排版。`createdAt`、`reviewAfter` 与 `owner` 参与 `entryHash`。算法与 v1 的差异、版本标记及对账分派见 §4.3.1–§4.3.3。
- **hash 版本标记**：v2 `entryHash` 的值写作 `v2:<sha256 前16位十六进制>`；v1 遗留值是无前缀的 16 位十六进制。投影条目仍只存 `{ id, hash }`（`KB_PROJECTION_REL` 的键集不变），版本标记放在 `hash` 字符串内；侧车缓存与事件记录同形。读取/投影/对账先按前缀分派算法：`v2:` 走 v2，无前缀按 v1 只读基线处理；两种算法的结果禁止直接比较，也禁止把 v1 值补写成 `v2:` 前缀。
- 投影与公开/私有同 id 冲突比较用同版本 `entryHash`（`KB_PROJECTION_REL` 仍只存 `{ id, hash }`，版本见前缀）；`fileDigest` 变化但同版本 `entryHash` 不变时不产生语义变更事件，不触发误报。
- `adrRefs` 的 hash 沿用 `adrHash`/`checkAdrRefs` 口径；ADR 内容变化只产生 `adrStale` 告警，不改条目正文。

#### 4.3.1 v1 既有 hash 与对账口径（现状，作为迁移基线）

- `hashPublicEntry(entry) = hashText(stableStringify(canonicalPublicEntry(entry)))`；`hashText` 取 sha256 前 16 位十六进制。`canonicalPublicEntry` 的字段闭集包含 `id`、`type`、`status`、`title`、`symptoms`、`fingerprint`（可选）、`scope`（`repos`/`folders`/`roles`/`env`）、`cause`、`solution`、`verifyRefs`、`sourceIssues`、`PR`、`commits`、`tags`、`owner`、`createdAt`、`updatedAt`、`lastVerifiedAt`、`reviewAfter`、`shareable`、`adrRefs`（`[{ id, hash }]`）。**v1 hash 覆盖 `lastVerifiedAt`、`updatedAt`、`PR`、`commits`，且不覆盖正文**。
- `readPublicKB` 的 `pub.hash` 是对公开文件 frontmatter 的 `canonicalPublicEntry` 直接算 `hashPublicEntry`。
- `reconcilePublicKB` 的比对不是「三项无条件豁免」：先取本地视图 `publicEntryViewForPublish(item, repoOf)`，把 `updatedAt` **无条件覆写**为公开条目的 `updatedAt`；`PR`、`commits` 仅在本地列表为空时**条件回填**公开条目的值（本地非空则保留本地）；`lastVerifiedAt` 取本地条目值参与 hash。然后 `hashPublicEntry(view)` 与 `pub.hash` 比较。因此实际比对口径是：`updatedAt` 取公开值；`PR`/`commits` 本地为空取公开值、非空取本地值；`lastVerifiedAt` 是本地值对公开值的真实比对项。
- `writePublicEntry` 发布前的 `entryMatches` 是另一套口径：把 `view` 的 `updatedAt`/`PR`/`commits` 都用本地条目值覆写后再比 hash（这三项在该检查里都不比较），不能拿它当作 `reconcilePublicKB` 的豁免清单。

#### 4.3.2 v2 entryHash 算法（迁移后）

- v2 `entryHash` 覆盖规范化后的 v2 人类 frontmatter 内容字段（§4.2.1 的 35 键中除 `formatVersion`、`updatedAt`、`PR`、`commits` 外的其余键，含 `createdAt`、`reviewAfter`、`owner`、`scopeEnv` 等）与规范化正文（统一换行、去行尾空白、固定首尾边界，规则由 `EntryCodec v2` 固定，不得在校验后单独改写）；不覆盖机器侧车字段（含 `lastVerifiedAt`）、`PR`、`commits`、`updatedAt`、`formatVersion` 与排版；输出 `v2:<16hex>`。
- 与 v1 的算法差异固定为三处，均进 `EntryCodec v2` 契约夹具：(1) `lastVerifiedAt` 从人类 hash 移入侧车，v2 不再覆盖它；(2) v2 hash 覆盖正文，v1 不覆盖；(3) `updatedAt`/`PR`/`commits` 在 v2 不参与（v1 参与，对账时靠覆写/条件回填消差异）。由于 (1)(2)，同一语义的 v1 `pub.hash` 与 v2 `entryHash` 数值上没有可比性，必须按版本分派而非直接比较。

#### 4.3.3 迁移 dry-run 的 v1 重建与切换后的对账

- **dry-run（一次性、只读）**：对每个旧公开文件，用 v2 迁移产物（人类 frontmatter + 正文 + 侧车）重建 v1 视图：字段形状按 `publicEntryViewFromItem`/`canonicalPublicEntry` 还原，`solution` 按 `problem.solution ?? detail` 回退，`adrRefs` 还原为 `[{ id, hash }]`，`PR`/`commits`/`updatedAt` 取旧文件值，`lastVerifiedAt` 取旧文件值（同时写入侧车）；再用 v1 `hashPublicEntry` 重算 `v1RecomputedHash` 与旧文件的 `pub.hash` 比较。dry-run 逐条输出 `{ id, oldHash, v1RecomputedHash, fieldDiff }`，不一致进对账冲突报告（不自动覆盖、不删旧文件、不写侧车），人工确认后修正迁移映射再重跑。
- **切换原子步骤**：同一把锁内写 v2 Markdown、侧车、`v2:<16hex>` entryHash 与 `syncedVersion`/`syncedDigest`（临时文件 + 原子替换；崩溃重跑幂等）；写完后旧 `pub.hash` 不再参与运行时比较。
- **切换后**：投影/对账/冲突比较只比较同版本 hash；v1 hash 仅作为只读迁移基线与 dry-run 证据保留（归档报告/侧车历史）。投影中出现 v1 与 v2 混合条目时判 `HASH_VERSION_MISMATCH` 并重建投影，绝不混算；首次生成 v2 投影时对每个公开条目用 v2 算法重算 `v2:...` 写入投影。
- 验收断言：dry-run 对构造的 v1 样本（含非空 `lastVerifiedAt`、`PR`/`commits`、正文差异）输出 `v1RecomputedHash == oldHash`；切换后同一内容重算 `v2:...` 稳定；改侧车里的 `lastVerifiedAt` 不改变 v2 `entryHash`；v1 值与 v2 值不进入同一比较（混入 v1 投影触发 `HASH_VERSION_MISMATCH` 而非 `stale`/`conflict`）；不存在 v1/v2 共享的 hash 比较代码路径。

### 4.4 机器侧车字段清单（拟新增，私有、gitignored）

侧车目录已定为 `.Concerto/memory/knowledge-sidecar/`，按条目/事件分文件，避免整库单文件热点（§9 决策 7）。字段按类别：

| 类别 | 字段/内容 | 归属 |
|---|---|---|
| 消费与反馈 | `hits`、`lastUsedAt`、`feedback`（`hits`/`failures`/`lastHitAt`/`lastFailedAt`）、`negative`（`query`/`expiresAt`/`evidence`/`indexVersion`/`scope`（`repos`/`folders`/`tags`）） | 机器写；检索/反馈更新 |
| 升格与加固 | `promotion`（`state`/`issueId`/`at`/`gateIds`/`contentHash`/`reason`/`attempts`/`lastAttemptAt`）、`hardening`（`gate`/`state`/`reason`/`evidenceId`/`at`） | 机器写；审计/升格流程更新 |
| 归因与状态 | `blame`（`role`/`stage`/`evidence`/`source`）、`invalidBlame`、`signal`（`kind`/`code`）、`conflict`（`repo-canonical`）、`stale` 标记 | 机器写；审计/对账更新 |
| 来源与复发 | `source`（`repo`/`issue`/`role`/`at`/`key` 对象列表）、`sourceKeys`、`recurrenceLowerBound`、`sameCause` | 机器写；复发计数/跨仓合并 |
| 升格阻断 | `blockedReason`、`blockedAt`、`expiresAt` | 机器写；自动规则预算 |
| 验证 | `lastVerifiedAt` 派生值（侧车字段）；**侧车不存 `verifyRefs` 索引**：`verifyRefs` 只留人类 frontmatter，完整 `VerifyRecord` 的唯一存储是 `.Concerto/memory/audit/verify-records.jsonl`，读取时由 `validateVerifyRefs`/`deriveEntryStatus` 现查派生，不复制第二份索引 | `runVerify` 唯一写者；条目只引用 id |
| 索引与并发 | 条目索引（侧车 `index.json`，可重建缓存）、`fileDigest`/`entryHash` 缓存、版本链（侧车 `history`：`version`、`parentVersion`、`writer`（core/agent/external）、最近快照的 `entryHash`/`fileDigest`/正文快照）、`syncedVersion`/`syncedDigest`（上次经外部保存或显式裁决接纳到磁盘的外部基线版本；程序写不推进它；新建与 S4 迁移初始化时取当前 `version`/`fileDigest`，这是唯一例外）、生成号 `generation`、锁/租约、watcher 水位与对账指纹（侧车 `reconcile.json`） | 索引/Ingress 写；条目索引与水位可重建，版本链/同步指针是冲突判定的基线，需与条目同事务更新 |
| 冲突现场 | 外部编辑与 Agent 写入冲突时的双方版本快照（侧车 `conflictSnapshots`：当前 canonical 版本 + 外部保存内容）、`conflict: "external-save"`（或 `"base-hash"`）原因、待人工处理标记；删除墓碑 `tombstone`、敏感命中告警 `sensitive`（只记类别不记样本） | Ingress/Core 锁内写；不自动覆盖任一版本 |

侧车不进入公开层，不随 PR 合并，不写进人类 Markdown；迁移时从旧 `knowledge.json` 中抽出的机器字段只进入侧车。表中对象按 `normalizeItem` 的归一化输出逐子键列出（侧车对象保留完整子键，不缩减）；迁移零丢失门槛（§8 S4）按字段与子键逐一核对，新增归一化子键必须同步补进本表。

## 5. 四种读写路径

「有/无 Obsidian」不改变业务分支，只改变文件变更从哪里被观察到。四条路径都必须经过同一 `EntryCodec v2` + `Validator / Canonicalizer`。

| 路径 | 入口 | 校验 | 锁与并发 | 门禁 | 落盘 |
|---|---|---|---|---|---|
| 无 Obsidian × 公开 | Agent/CLI/UI → `Knowledge Core` → `StoreRouter` → `PublicWriteGate` | v2 schema 闭集；`id` 合法且与文件名一致；`level=repo`；`verifyRefs` 指向执行器记录且目标 hash 有效；`adrRefs` hash 校验；`scanSensitive` 脱敏拦截；机器字段拒绝 | 文件 `withFileLock`（按条目/写域）+ 原子替换；读-改-写全程持锁；写前比对 `baseHash`，漂移则报冲突不覆盖 | 必须在 issue worktree（`isIssueWorktree` 同口径）；走审校/测试/判据/PR；合并后 canonical 才更新 | worktree 内 `docs/knowledge/<id>.md` 或 `docs/ADR/<id>.md`；提交 → PR → 合并；只更新主仓私有 `id+hash` 投影与侧车 |
| 无 Obsidian × 私有 | Agent/CLI/UI → `Knowledge Core` → `StoreRouter` → `MdStorePort` | 同 v2 schema / canonicalize / id 校验；私有 `level`；脱敏扫描在发布时强制，私有写入记录告警提示 | `privateRootOf` 解析主工作区写根；`withFileLock` 覆盖读-改-写与侧车更新；原子替换；`baseHash` 冲突检测 | 无 PR 闸；校验通过即落私有层并进索引；不得写副本 `.Concerto` | 私有可见目录 `<id>.md`；机器字段写侧车；索引在锁内更新 |
| 有 Obsidian × 公开 | Obsidian 打开含公开层的 issue worktree → 保存触发 `ExternalEditIngress` → Core | 与公开路径相同；Ingress 先判文件稳定/完整（闭合 frontmatter、完整 UTF-8），再 parse/canonicalize/校验；`id` 与文件名不一致拒绝 | Ingress 与 Agent 写共用同一把锁；外部保存不携带 `baseHash`，按侧车版本链与 `syncedVersion`/`syncedDigest` 判定基线（核心版本在同步后已前进或内容等于旧快照时保留双方版本并标 `conflict: "external-save"`，不自动覆盖）；`(mtime, size)` 仅用于稳定读辅助，不作冲突判据 | 仍只认 issue worktree；主仓直接改公开层由 Ingress 拒绝进 canonical，并由合并闸漂移检查暴露；合并仍需审校/测试/判据/PR | 改动留在同一 worktree 文件；由实现者/用户 commit 并走 PR；索引更新为 worktree 视图 + 侧车 |
| 有 Obsidian × 私有 | Obsidian 打开私有可见目录 → 保存 → watcher/定时扫描 → `ExternalEditIngress` → Core | 与私有路径相同；半文件/解析失败事件判无效并保留旧索引；id 与文件名一致性、机器字段混入检查 | 私有库锁覆盖读取-解析-侧车更新-索引更新；Agent 写者仍带 `baseHash` 乐观并发，外部保存按版本链/同步指针判定基线，无法证明基线时保留双方版本并标 `conflict: "external-save"`；Ingress 自身写入按 hash 幂等忽略，不形成回写循环 | 无 PR；仅校验闸；私有内容不因校验失败外泄，敏感命中记录待处理 | Markdown 原文留在私有可见目录；Ingress 只更新索引/侧车，不自动改写用户原文（规范化修复需显式命令）；机器状态只写侧车；冲突时当前 canonical 版本完整快照留在侧车可恢复 |

路径实现约束：

- `StoreRouter` 选择目标层后，公开写入必须再经 `PublicWriteGate`，私有写入直接到 `MdStorePort`；不存在「传 level=repo 却落到本地私有层」的双写。
- 公开读取进入「canonical 视图」时使用已合并提交快照（git 对象口径），私有层读取走主工作区私有根；`reconcilePublicKB` 的冲突/投影语义沿用。
- Agent/CLI/UI 路径写入前都做同一条 `baseHash` 比较；不一致时返回结构化冲突，不静默 last-write-wins。外部编辑器保存不携带 `baseHash`，由 Ingress 按侧车版本链与同步指针做**基线判定**：新建条目与 S4 迁移条目在初始化同步指针时写入 `syncedVersion = version`（初始 1）、`syncedDigest = fileDigest`（`§7 H2`）；此后只有 `currentVersion == syncedVersion`（自上次外部基线以来没有程序写推进核心版本）且新内容不等于任何旧版本快照时，才作为新版本采纳并推进同步指针；程序写只推进 `version`、绝不推进同步指针，外部保存或显式裁决才推进它；无法证明基线时保留当前 canonical 版本与外部保存的完整快照、标记冲突待裁决（机制见 §7 H2）。

## 6. 公开 / 私有边界

### 6.1 level 与 canonical 归属

| `level` | canonical 位置 | 说明 |
|---|---|---|
| `repo` | 公开层 `docs/knowledge/<id>.md`（问题卡/知识）；事实与决策全文在 `docs/ADR/`，知识条目只存 `adrRefs` 引用与 hash | 公开层经 issue worktree → 审校/测试/判据 → PR 合并进入仓库；私有层可保存尚未发布的 `repo` 级本地候选（发布走 `PublicWriteGate`，已发布后本地只留 `id + hash` 投影） |
| `workspace` | 私有层（主工作区私有可见目录） | 仅本环境；不得充当公开层 canonical |
| `session` | 私有层 | 仅本会话；不得充当公开层 canonical |
| `factory` | 私有层/安装级私有范围 | 出厂偏好；不得发布到公开层 |

### 6.2 同 id 冲突与投影

- 公开层与私有层同 `id` 冲突：**repo（公开层）优先**；本地条目标 `stale` / `conflict: "repo-canonical"`，不覆盖公开文件；这是既有 `reconcilePublicKB` 语义，v2 沿用。
- 投影 `KB_PROJECTION_REL = .Concerto/memory/kb-projection.json` 只存 `{ id, hash }`，不存正文、不存机器字段；`reconcilePublicKB` 仍只采信 `valid === true` 的公开条目，校验失败的公开文件不得用来删除或降级本地条目。
- 公开层只允许 `repo` 级：`validatePublicEntry` 的 `LEVEL_NOT_PUBLIC` 口径保留；跨项目发布沿用 `shareable: true` + 显式确认；`buildPublicEntry` 只从显式字段构造，不整文件复制私有条目。

### 6.3 同层写入冲突处理

- 同层（公开 or 私有）写冲突统一在锁内判定：Agent/CLI/UI 写者带 `baseHash`，锁内重读当前 `entryHash`，不一致则返回冲突并把双方版本/原因记入侧车，不覆盖；外部编辑器保存不带 `baseHash`，由 Ingress 按版本链与同步指针判定基线（§7 H2），无法证明基线时同样保留双方版本、标记冲突，不自动覆盖。公开层最终由 git/PR 解决合并冲突，私有层由用户/Agent 在冲突现场裁决（取当前/取外部/显式合并）。
- `id` 与文件名 `<id>.md` 均不可变；Obsidian 里把文件改名（如 `A.md`→`B.md`）后，Ingress 与读取器判 `ID_FILENAME_MISMATCH` 并拒绝该文件成为 canonical，索引保留旧有效版本。显式「修复文件名」命令只在锁内把文件名恢复为 `<id>.md` 并同步引用（`id` 不变），不做「换成新文件名」的操作；要换 `id` 只能新建条目并写 `supersedes`/重定向记录。
- 删除同样经入口：公开层删除需在同一 PR 内显式声明；私有层删除先记侧车墓碑再移除索引，防止 watcher 漏事件后旧条目复活。

### 6.4 私有可见目录与 Obsidian 元数据的 gitignore 契约（前置条件）

私有可见层的**位置与目录名已定**：主工作区内、根下的非点目录 `knowledge-private/`（§9 决策 1）；Obsidian vault 根 = 主工作区根，同一个 vault 同时看到公开层 `docs/knowledge`、`docs/ADR` 与私有可见层。位置与目录名定了就必须同时定忽略契约：

- **前置条件（先于任何 S2 实现落地）**：私有可见目录 `knowledge-private/` 与 vault 元数据目录 `.obsidian/`（位于主工作区根，Obsidian 首次打开 vault 保存配置时生成）都必须写进版本库根 `.gitignore`；两项都不入库、不提交。忽略条目与目录常量同单交付（S0 落地，§9 决策 1）。
- **为什么是硬前置**：合并前漂移检查直接跑 `git status --porcelain`，只通过 `notManagedLine` 过滤 `MANAGED_DIRS = ['.Concerto/', '.agents/']`（`lib/toolkit.js`；调用点 `lib/concerto-gates-merge.js` 与 `lib/tools-merge.js`）。未忽略的私有 Markdown（如 `?? knowledge-private/`）和未忽略的 `.obsidian/` 都会算进脏行并触发 `USER_DRIFT`；被 `.gitignore` 忽略后它们不出现在 porcelain 输出里——收口靠忽略规则，不把这两个路径加进 `MANAGED_DIRS` 白名单（那会连真实手改一起放行）。
- **可断言前置校验**（S0/S2 退出门槛）：`git check-ignore -v -- knowledge-private/probe.md` 与 `git check-ignore -v -- .obsidian/app.json` 都命中 `.gitignore`；`git status --porcelain -uall` 为空。
- **可断言运行验收**（S2）：在 Obsidian 中以主工作区根为 vault 根打开并新建、保存一条私有条目（触发 `.obsidian/` 生成与私有目录写入）后，主工作树 `git status --porcelain -uall` 仍为空，`code_merge mergeStatus` 不返回 `USER_DRIFT`。

## 7. 隐患清单（机制层收口 vs 表面补丁）

级别按会咬人程度排序：高 = 数据丢失/绕过闸/泄密；中 = 误报、可用性、供应链与漂移。每行有固定锚点 `H1`–`H12`，全文与 §8 一律按锚点编号引用（不按行号或表格行序）。

| 锚点 | 级别 | 隐患与触发条件 | 机制层收口（根源） | 表面补丁（不采用） | 可断言验收 |
|---|---|---|---|---|---|
| H1 | 高 | **Obsidian 自动保存时无锁，Ingress 读到半文件**：保存过程中的截断 YAML、空文件、写到一半的正文 | 根源：`ExternalEditIngress` 不把「事件到达」当内容完成。读取后做稳定性检查（连续两次 stat 的 size/mtime 不变或等价稳定窗口），再要求 frontmatter 闭合、UTF-8 完整、`EntryCodec v2` 解析成功且校验通过才提交索引；失败保留上一版有效条目并退避重试，事件不产生部分条目 | 只捕获解析异常并忽略/只 `sleep` 一次重试 | 注入被截断到 YAML 中间的半文件，Ingress 返回 `INCOMPLETE`/解析失败，索引与侧车不变；随后写入完整文件在一次对账/事件内收敛出新条目；弱网/慢写模拟下索引中永不出现半条目 |
| H2 | 高 | **被其它程序写入覆盖**：Agent 与 Obsidian 同时改同一文件，旧缓冲区保存覆盖新内容 | 根源：区分「带基线的程序写」与「不带基线的外部整文件落盘」。Agent/CLI/UI 写带 `baseHash`，锁内比对当前 `entryHash`，漂移即冲突。外部编辑器（Obsidian）保存不携带 `baseHash`，不能靠它做乐观并发：核心在侧车保留条目**版本链**（`version`、`parentVersion`、`writer`（core/agent/external）、最近 K 个版本的 `entryHash`/`fileDigest`/正文快照）与**外部同步指针**（`syncedVersion`/`syncedDigest`：最后一次经外部保存或显式裁决接纳为文件基线的版本；core/agent 的程序写**不推进**它，只推进 `version`）。**初值**：新建条目与 S4 迁移产出的 v2 条目在创建初始版本（`version: 1`）时初始化 `syncedVersion = version`、`syncedDigest = fileDigest`；这是「程序写不推进同步指针」的唯一例外。S4 迁移必须先把全部 v2 文件写完、且在** Obsidian 关闭**（无外部写入者）的前置条件下再初始化/刷新同步指针，否则首次外部保存会误命中 ③ 判冲突。此后仅 ④ 采纳的外部保存或显式裁决推进同步指针。Ingress 在锁内读稳定新文件后判定基线：① 新内容 `entryHash` == 当前版本 → 仅排版变化，不产生新版本；② 新内容 `entryHash` == 版本链中任一旧快照 → 旧缓冲重放，判冲突；③ `currentVersion != syncedVersion`（自上次外部基线以来已有程序写推进核心版本，外部编辑器可能看不到该写入）→ 基线无法证明，**一律保留双方版本**：当前版本保持 canonical 并留在索引，外部保存内容作为冲突快照写入侧车，条目标 `conflict: "external-save"`，不自动覆盖、不丢任一版本；④ 只有 `currentVersion == syncedVersion` 且新内容不等于任何旧快照时，才把外部保存作为 `version+1` 新版本采纳（`writer: external`）并推进 `syncedVersion`/`syncedDigest`。Ingress 不反向覆盖用户原文，避免回写循环；冲突只能经显式裁决（取当前/取外部/显式三方合并）解决，裁决本身作为新版本入链并推进同步指针 | 依赖文件 mtime/`(mtime,size)` 或「最后写入者赢」，或假设外部保存带 `baseHash` | 模拟 A 读 rev1 → B 用程序写 rev2（版本链记录 rev1→rev2，`writer: agent`，`syncedVersion` 仍是 rev1）→ A 保存基于 rev1 的旧缓冲：Ingress 不依赖 `baseHash`，判定 `currentVersion(rev2) != syncedVersion(rev1)`（必要时叠加旧快照命中），产生 `conflict: "external-save"`，rev2 仍是 canonical、其快照可完整恢复，A 保存内容也保存在冲突快照里不被丢弃；检索/对账能同时看到冲突状态与双方版本；无静默丢更新。补测：新建/迁移条目初始 `syncedVersion == version`、`syncedDigest == fileDigest`，无程序写介入时首次外部保存被采纳为 `version+1`（`syncedVersion` 同步推进）；程序写后 `currentVersion` 前进而 `syncedVersion` 不动，旧缓冲保存必判冲突；仅重排 YAML 的保存不改版本；显式裁决后冲突解除、版本链连续且同步指针推进 |
| H3 | 高 | **在主仓直接改公开层，触发脏树或绕闸**：用户/Agent 直接编辑主工作区 `docs/knowledge`，不经 worktree/PR | 根源：`PublicWriteGate` 只接受 issue worktree（`isIssueWorktree` 口径）；Ingress 对非 worktree 的公开层改动拒绝进入 canonical/索引；公开 canonical 读取按 git 提交快照而非主仓工作树；合并前主工作树脏树由既有漂移检查拒绝（除非显式确认） | 仅靠提醒「请去 worktree」或合并前 `git status` 人工检查 | 在主仓工作树改 `docs/knowledge/<id>.md`：Ingress 返回 `NOT_ISSUE_WORKTREE`，canonical 查询的 hash 不变；`mergeStatus` 对该脏树返回 `USER_DRIFT`；直接把改动提交到 main 的路径被分支保护/CI 拒（实施单断言仓库配置与工作流存在） |
| H4 | 高 | **Obsidian 缓冲覆盖 `hits`/`feedback` 等机器字段**：旧 JSON/旧缓冲区保存时带回机器字段，覆盖新计数 | 根源：机器状态物理分离到 `.Concerto/memory/knowledge-sidecar/`，人类文档不含机器字段，Obsidian 无法打开侧车；`Validator` 拒绝人类 frontmatter 中的机器字段（`MACHINE_FIELD_IN_HUMAN_DOC`）；迁移一次性抽走旧字段 | 保存后再从条目重新计算/合并字段，或靠 review 发现 | 构造含 `hits`/`feedback` 的旧缓冲区保存：校验拒绝（或迁移器在一次性迁移里剥离并迁入侧车），侧车计数不变；并发反馈自增后 Obsidian 保存人类文档，计数零丢失 |
| H5 | 高 | **私有内容误发公开层**：workspace/session 私有条目、敏感片段、未验证内容被发布到 repo 层 | 根源：`PublicWriteGate` 默认拒绝，显式发布 + `level=repo` 必检 + `scanSensitive` 脱敏拦截 + `verifyRefs`/`adrRefs` 校验；跨项目需 `shareable` 与确认；`buildPublicEntry` 只从白名单字段构造，私有机器字段/未知字段不复制 | 发布后人工审 `git diff` 或只加提示文案 | 输入 workspace/session/factory 条目发布 → `LEVEL_NOT_PUBLIC`；含敏感模式的正文 → `SENSITIVE_*` 拒绝且不落文件；无确认跨项目发布失败；公开文件 frontmatter 只含白名单字段 |
| H6 | 高 | **YAML 解析边界**：超大 frontmatter、深嵌套、锚点/别名膨胀、自定义 tag、多文档、id/引用路径逃逸 | 根源：解析前限字节/行数/字段数，选用支持深度与别名上限的解析器并显式配置（拒绝 anchors/aliases/custom tags/多文档）；`id` 与 `adrRefs` 做白名单与 basename 精确匹配，引用解析固定相对目录，禁止 `..`/绝对路径/分隔符；解析失败零副作用 | 捕获异常后当作空条目/忽略 | 夹具覆盖 1 MiB 文件、深嵌套、billion-laughs 别名、`!!js/*` tag、`../outside` id/ADR 引用：全部被拒，耗时与内存有上限，不读取目录外文件；合法示例通过 |
| H7 | 中 | **YAML 重排导致原文 hash 误报**：Obsidian/序列化器重排键、改引号/缩进/尾部空白，`fileDigest` 变化被当成内容变更 | 根源：区分 `fileDigest`（原始字节，仅变更检测）与 `entryHash`（`Canonicalizer` 后语义字段+正文），投影/冲突/stale 一律用 `entryHash`；写入端确定性序列化减少无意义 diff | 每次保存都触发 review/告警，或只归一化键顺序不归一化引号/空白 | 同一语义条目用不同 YAML 键顺序/引号/缩进/行尾空白保存：`entryHash` 相同，不产生 stale 或冲突；修改任一语义字段或正文则 `entryHash` 变化；轮询不误报 |
| H8 | 中 | **点目录在 Obsidian 不可见**：私有可见层放在 `.Concerto` 或 `.knowledge` 下，Obsidian 看不到/不监听 | 根源：私有可见层必须是仓库主工作区内**非点目录**（位置与忽略契约见 §6.4，目录名 `knowledge-private/` 见 §9 决策 1），机器侧车继续藏在 `.Concerto/` 子目录；公开层 `docs/knowledge`、`docs/ADR` 本身非点目录；路径常量集中由实现单定义并断言无点段 | 让用户改 Obsidian 设置显示隐藏目录 | 断言私有可见层路径无任何以 `.` 开头的路径段且位于主工作区；侧车路径位于 `.Concerto/`；列举可见层与公开层可被普通文件遍历/编辑器打开；私有文件在 Obsidian vault 根下可达 |
| H9 | 中 | **重命名导致 id 与文件名脱节**：在 Obsidian 里把 `<id>.md` 改名，frontmatter 的 `id` 不变或不同步 | 根源：`id` 与文件名 `<id>.md` 均永久不可变，文件名由 `id` 派生；读取器与 Ingress 比较二者，不一致判 `ID_FILENAME_MISMATCH` 不采信；Obsidian 改名不会自动换名，显式「修复文件名」命令只在锁内把文件名恢复为 `<id>.md` 并同步引用（`id` 不变）；要换 id 只能新建条目并写 supersedes/重定向记录，不能靠改名换 id；旧索引保留到确认 | 以文件名覆盖 `id` 或自动重命名文件 | 把 `A.md` 改名为 `B.md` 且 frontmatter 仍 `id: A`：Ingress 拒绝 `ID_FILENAME_MISMATCH`，索引保留 A、不出现重复 B；走显式修复文件名命令后文件恢复为 `A.md`、引用指向 A、`id` 仍为 A 且无孤儿索引；新建条目换 id 后重定向记录可把旧引用指到新 id |
| H10 | 中 | **没有直接 YAML 依赖 / 供应链风险**：当前 `package.json` 无直接 YAML 依赖，仅 `package-lock.json` 经工具链（vite 等）带入 `yaml@2.9.1` 与 `js-yaml@4.3.2`；删除/升级工具链或换包管理器即失效；直接引入解析库带来攻击面 | 根源：在 `package.json` 显式声明**一个**直接依赖 `yaml@2.9.1`（ISC）并锁定版本（lockfile integrity 固定），解析显式拒绝 anchors/aliases/custom tags/多文档并设大小与深度上限（§9 决策 2）；所有 YAML 调用只经 `EntryCodec v2` 一个模块，便于替换与审计；实施单检查 CVE/许可证并记录选型依据；禁止运行时动态安装 | 依赖当前 hoist 的传递依赖、在多个文件里各自 import 解析器 | 断言 `package.json` 直接依赖包含 `yaml@2.9.1` 且 `package-lock.json` 锁定具体版本+integrity；全仓导入该库的模块只有 `EntryCodec v2`（grep 断言）；干净 `npm ci` 后 codec 测试通过；依赖审计记录在案 |
| H11 | 中 | **监听/扫描漏事件导致缓存过期与并发写丢失**：编辑器保存没触发 watcher、进程重启、目录重建后索引陈旧；两个写者交错丢更新 | 根源：索引视为可再生缓存，记录水位与实体指纹（条目数/目录清单+每文件摘要）；查询/定时 reconcile 发现清单或摘要不符即重建对应条目；事件幂等按 `(path, fileDigest)` 去重；程序写操作锁内重读并带 `baseHash`/`generation`，外部保存按 H2 版本链基线判定，冲突不静默覆盖 | 只依赖 fs.watch，不设对账；出问题手工清索引 | 无事件场景下增/删/改文件，下一次 reconcile/查询自动发现并刷新（索引条目数与摘要匹配目录）；kill 进程后重启收敛；两写者并发提交结果无丢更新且冲突可追溯；重复事件不产生重复条目 |
| H12 | 中 | **私有可见目录与 `.obsidian/` 元数据未被忽略导致主工作树漂移**：私有层落主工作区内非点目录、Obsidian 以主工作区根为 vault 根生成 `.obsidian/`；两者未进 `.gitignore` 时合并漂移闸判出脏行并拒为 `USER_DRIFT` | 根源：忽略契约是私有层落地的前置条件——`knowledge-private/` 与 `.obsidian/` 必须同时写进版本库根 `.gitignore`（位置与契约见 §6.4），不扩 `MANAGED_DIRS` 白名单；S0/S2 用 `git check-ignore` 断言 | 只在文档/口头约定里提一句「记得忽略」，或把私有目录加进 `MANAGED_DIRS` | `git check-ignore -v -- knowledge-private/probe.md` 与 `git check-ignore -v -- .obsidian/app.json` 命中 `.gitignore`；在 Obsidian 中以主工作区根打开 vault 并新建/保存私有条目后（`.obsidian/` 已生成）主工作树 `git status --porcelain -uall` 为空、`mergeStatus` 不返回 `USER_DRIFT` |

## 8. 分阶段落地

现状中 `knowledge.json`（单文件 JSON）与公开层 JSON frontmatter 只作为**一次性迁移输入**；迁移完成后只保留 v2 单一写路径，`knowledge.json` 与旧 JSON frontmatter 不再被任何写路径双写。

| 阶段 | 交付物 | 前置决策 | 退出门槛 | 机制层收口（根源）vs 表面补丁 | 可断言验收 |
|---|---|---|---|---|---|
| S0 选型与契约冻结 | 决策记录；`package.json` 直接依赖 `yaml@2.9.1`（ISC）+ lockfile 锁定 integrity；`.gitignore` 增补 `knowledge-private/` + `.obsidian/`（见 §6.4）；`EntryCodec v2` 契约测试夹具（覆盖 v1 JSON/`knowledge.json` 输入样本、v2 示例、畸形输入） | 已决决策 1（目录名 `knowledge-private/`，位置已定，见 §6.4）、2（YAML 库 `yaml@2.9.1`）及决策 4 的迁移窗口原则 | 决策已定稿（§9）；依赖锁定；忽略契约落地且 `git check-ignore` 命中；契约夹具评审通过；不改运行时写路径 | 根源：选型集中到单模块与 lockfile；不用传递依赖；忽略契约前置而非事后手补 | `npm ls` 显示直接依赖 `yaml@2.9.1`；grep 仅 codec 导入解析库；codec round-trip/畸形夹具全通过；`git check-ignore -v -- knowledge-private/probe.md` 与 `git check-ignore -v -- .obsidian/app.json` 均命中 `.gitignore`（§7 H10、H12） |
| S1 v2 格式 + 侧车 | `EntryCodec v2`、`Validator / Canonicalizer`、侧车读写与机器字段清单；`status` 由 `VerifyRecord` 派生；语义 hash 与 `fileDigest` 分离 | S0 完成；已决决策 7（侧车目录 `.Concerto/memory/knowledge-sidecar/`、按条目/事件分文件布局） | 旧数据只读兼容；侧车与人类文档物理分离；单测覆盖 4.2 示例 | 根源：机器字段移出人类文档并在校验层拒绝混入；语义 hash 而非原文 hash | 4.2 示例双向往返一致；YAML 重排 `entryHash` 不变；含 `hits`/`feedback` 的人类文档被拒；伪造 `status: verified` 无记录时降级（§7 H4、H6、H7） |
| S2 私有层接入 | 私有可见目录 `MdStorePort`、`ExternalEditIngress`（监听+对账）、版本链/同步指针与冲突现场、显式修复文件名/删除流程 | 已决决策 1（目录名 `knowledge-private/`）；S1 | 无 Obsidian 与有 Obsidian 私有路径行为一致；坏事件零副作用；打开 vault 并保存私有条目后主工作树仍干净 | 根源：锁+Agent `baseHash`+外部保存版本链基线判定+稳定读+对账水位；不靠 watcher 单点；忽略契约前置（§6.4） | §7 H1、H2、H4、H6、H8、H9、H11、H12 的验收用例全部通过（H2 含无 `baseHash` 的旧缓冲覆盖场景与新建/迁移同步指针初值）；私有路径无 PR 但校验失败不落索引；`git status --porcelain -uall` 为空且 `mergeStatus` 不返回 `USER_DRIFT`（H12） |
| S3 公开层接线 | 公开 `MdStorePort` + `PublicWriteGate`；公开 canonical 按合并提交快照读取；`KB_PROJECTION_REL` 只存 `{id,hash}`；`reconcilePublicKB`/`writePublicEntry` 适配 v2；创建 `docs/ADR/` 目录、模板与 README（已决决策 6）；保留 worktree→审校/测试/判据→PR | S1、S2；已决决策 3（S1–S4 不做 Obsidian 编辑会话命令）、6（本阶段创建 `docs/ADR`） | 任何公开写入绕不开 worktree 与 PR；主仓直改不进 canonical | 根源：门禁在入口+git 快照读取；不在合并后补救 | §7 H2、H3、H5、H7 的验收通过；主仓脏树触发 `USER_DRIFT`；公开文件校验失败不投影/不降级本地 |
| S4 一次性迁移与切换 | 一次性迁移器（`knowledge.json` + 现有 `docs/knowledge/*.md` JSON frontmatter → v2 Markdown + 侧车）；dry-run 报告（逐条计数、逐字段落点、冲突/丢弃原因、v1 视图重建的 `oldHash` vs `v1RecomputedHash`）；切换窗口与回滚快照；旧写路径冻结（只读/拒写）；迁移在 Obsidian 关闭且 v2 文件写完的前提下初始化 `syncedVersion`/`syncedDigest`（= 当前 `version`/`fileDigest`） | 已决决策 4（无在飞写入的单次维护窗口，先 dry-run + 快照、原子切换，回滚快照保留到 S4 验收通过）、5（S4 切换后旧格式只读归档：至少 7 天且无回滚后运行时不读不写并移入 `.Concerto/memory/archive/v1/`，删除另行开单带审计）；S1–S3 | 迁移前后条目计数与 id 集合可对账；§4.2.1/§4.4 覆盖 `normalizeItem` 每个字段及其嵌套子键（含 `feedback` 四键 `hits`/`failures`/`lastHitAt`/`lastFailedAt`）且迁移产物零未知键；重跑幂等；旧路径拒绝写入；无双写代码路径；`problem.solution` 缺失的老条目 `solution` 回退取 `detail`（空串不回退）；dry-run 用 v1 原算法重建的 hash 与旧公开文件 `pub.hash` 一致（不一致进对账冲突报告，见 §4.3.3） | 根源：单一写路径 + 显式迁移器 + 按 hash 版本分派对账；不保留「新旧双写一段时间」 | 基线样本（含取数时点 203 条旧条目，实施前重新取数）迁移后 id 全集一致、机器字段只在侧车；私有 `rule`→`title`、`detail`→正文、`problem.*`→`symptoms`/`cause`/`solution`/`scopeEnv`（无 `problem.solution` 时 `solution` 取 `detail`，且 `detail` 仍进正文）、`gate`/`nongate`/`trust`/`supersedes`/`supersededBy` 在 human/正文有对应值、`source`/`negative` 等在侧车；`PR`/`commits`/`owner` 原样留在人类 frontmatter；迁移产物初始 `syncedVersion == version`、`syncedDigest == fileDigest`，Obsidian 关闭后首次外部保存被采纳为 `version+1`（§7 H2）；重复运行无新增；向旧 `knowledge.json` 写入返回拒绝；关闭迁移器后仅 v2 路径可写（§7 H4）；无 `problem.solution` 的公开样本 dry-run 的 v1 重建 hash 与旧文件一致（含非空 `lastVerifiedAt`），切换后写入 `v2:` entryHash 并按版本分派对账、不与 v1 混算、不误报 `stale`/`conflict` |
| S5 Obsidian 体验（可选） | 仅只读 `code_memory vault check`（校验/冲突提示）与打开 vault 的入口；不引入常驻进程，不新增写路径；vault 配置文档与示例 | 已决决策 1（目录名 `knowledge-private/`）、3（S1–S4 不做，S5 可选只读入口） | 不引入常驻服务；不改变 S2–S4 契约 | 根源：体验层只调用 Core/Ingress 既有入口 | 命令只读校验不写库；对账结果与 Core 一致；不新增第二条写路径 |

迁移边界细节：

- 一次性迁移输入固定为：私有 `.Concerto/memory/knowledge.json`（按 `normalizeItem` 语义读取）与公开 `docs/knowledge/*.md` 的 JSON frontmatter（按 `readPublicKB` 语义读取）。输入只读，不原地改写；输出为 v2 Markdown + 侧车。
- 迁移器必须保留 id 与 `verifyRefs`，`status` 由既有验证记录重新派生；按 §4.2.1 字段总表逐个 `normalizeItem` 字段定落点：`rule`→`title`、`detail`→正文、`problem.*`→`symptoms`/`cause`/`solution`/`scopeEnv`（`problem.solution` 为 null/undefined 时 `solution` 以 `detail` 值回退，与 `publicEntryViewFromItem` 同口径，`detail` 仍写正文）、`gate`/`nongate`/`trust`/`supersedes`/`supersededBy` 留在人类 frontmatter；`hits`/`feedback`/`promotion`/`hardening`/`blame`/`invalidBlame`/`signal`/`blockedReason`/`blockedAt`/`expiresAt`/`conflict`/`sameCause`/`negative`/`source`/`sourceKeys`/`recurrenceLowerBound`/`lastUsedAt`/`lastVerifiedAt` 搬入侧车（`feedback` 保留 `hits`/`failures`/`lastHitAt`/`lastFailedAt` 全部四个子键），不进入人类文档；旧条目缺失/非法 `trust` 归一为空串（未声明），不写任意其它值。
- 公开迁移的 hash 口径按 §4.3.3 执行：dry-run 用 v2 文件 + 侧车重建 v1 视图并以 v1 原算法重算 `pub.hash` 对齐旧公开文件，不匹配进对账冲突报告；切换时在同一原子步骤写入 `v2:<16hex>` entryHash 与投影，之后运行时按 hash 版本前缀分派，v1 旧值不再参与比较。
- 迁移完成并切换后：旧 `knowledge.json` 与 JSON frontmatter 从读取路径退役为只读归档；至少 7 天且无回滚后，运行时不读不写，归档移到 `.Concerto/memory/archive/v1/`；删除另行开单并带审计（已决决策 5）。任何运行时代码不得同时写新旧两种格式。

## 9. 已决决策（2026-12-22）

以下 7 项已按用户授权定稿；各阶段实现单以本节为准。

| 编号 | 决策事项 | 定稿结论 |
|---|---|---|
| 1 | 私有可见目录名 | 主工作区根下非点目录 `knowledge-private/`（vault 根 = 主工作区根，§6.4）；版本库根 `.gitignore` 同时忽略 `knowledge-private/` 与 `.obsidian/`，S0/S2 用 `git check-ignore` 断言（§7 H12） |
| 2 | YAML 库选型 | 直接依赖 `yaml@2.9.1`（ISC）；`package-lock.json` 已有传递副本，S0 显式写入 `package.json` 并锁 integrity；全仓仅 `EntryCodec v2` 导入；解析拒绝 anchors/aliases/custom tags/多文档，并设大小与深度上限（§7 H6、H10） |
| 3 | Obsidian 编辑会话命令 | S1–S4 不做；S5 可选仅提供只读 `code_memory vault check`（校验/冲突提示）与打开 vault 的入口；不引入常驻进程，不新增写路径 |
| 4 | 迁移切换窗口 | 选无在飞写入（无 RUNNING/REVIEW 写入、暂停 watcher/后台任务）的单次维护窗口；先 dry-run + 快照（旧知识 JSON、公开层、侧车、索引），原子切换；回滚快照保留到 S4 验收通过 |
| 5 | 旧格式废弃时点 | S4 切换后旧 `knowledge.json` 与 JSON frontmatter 仅只读归档；至少 7 天且无回滚后，运行时不读不写，归档移到 `.Concerto/memory/archive/v1/`；删除另行开单并带审计 |
| 6 | `docs/ADR` 目录创建时点 | 在 S3 公开层接线阶段创建 `docs/ADR/` 目录、模板与 README；不在 S0/S1/S2 提前创建 |
| 7 | 侧车目录与布局 | 机器侧车目录定为 `.Concerto/memory/knowledge-sidecar/`，按条目/事件分文件（§4.4），避免整库单文件热点；随 `.Concerto/` 被 gitignore，不进入公开层与人类文档 |
