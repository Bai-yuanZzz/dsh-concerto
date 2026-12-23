# 问题解决闭环（步骤 4 实现说明）

对应设计稿 `docs/self-maintaining-core-design.md` §4.2、§8.4、§9 步骤 4 与 §10 决策 6。本文件只写**已落地**的模块与契约，规则以代码为准。

## 模块

| 模块 | 职责 |
|---|---|
| `lib/concerto-knowledge-store.js` | 知识 schema 白名单新增 `kind/level/scope/problem/verifyRefs/env/feedback/owner/reviewAfter/trust/supersedes/supersededBy/shareable/negative/adrRefs/conflict`；`scope:{repos,folders,roles,env}` 落盘并合并取并集；`draft` 不参与默认召回；`verified` 必须有执行器记录；入参带 `verify` 直接抛 `UNTRUSTED_VERIFY`；`sourceKeys` 持久去重，展示用 `source[]` 有界 |
| `lib/concerto-verify-records.js` | `VerifyRecord` 只追加落 `.Concerto/memory/audit/verify-records.jsonl`（主工作区）；id 由执行器 nonce 派生；校验拒绝非执行器记录；记录绑定目标条目 `targetId` + 内容指纹 `targetHash`，条目校验时要求两者一致（换条目 / 改内容均拒） |
| `lib/concerto-verify-runner.js` | 唯一验证执行器：`runVerify` 真实跑 `testId`（`node --test <testId>`，路径锚定在工作目录内）或 `command`（`cwd` 必须落在工作区内，越界返回 `CWD_OUT_OF_ROOT`），落记录（命令、退出码、输出 hash、时间、环境、commit、runner、`targetId`/`targetHash`）；`verifyKnowledge` 回写 `status=verified` / 失败 `stale`+`feedback.failures`；执行期间条目内容被改则返回 `TARGET_CHANGED` 不挂记录；成功时 `trust` 升为 `observed`（外搜 `unverified` 来源经本地复现后升级）；成功后只作废与本次 query/条目相关（scope 对得上且词集重合）的未过期负结果，不按仓库整体清空 |
| `lib/concerto-private-root.js` | X2：私有知识、验证记录、反馈、负结果的写操作解析到**主工作区**根，副本内不留第二份真相 |
| `lib/concerto-public-kb.js` | 仓库公开知识库 `docs/knowledge/`：schema/脱敏校验、一条目一文件、`adrRefs` 只存引用+hash、repo 优先对账与 `id+hash` 投影（合入后本地完整条目移除，只留投影，不再保留第二份 verified）、preview 敏感信息 redact |
| `lib/concerto-knowledge-loop.js` | 统一检索 `retrieveKnowledge`（#342 新增 `mode=lexical|semantic|hybrid`、返回 `modeRequested/modeUsed/modeDegraded`、显式降级与脱敏）、命中/失败反馈回写、负结果缓存（TTL 默认 7 天）、外部搜索权限适配器 |
| `lib/knowledge-vector.js` | 知识层向量 sidecar `.Concerto/memory/knowledge-vectors.jsonl`：只存 key/contentHash/provider/model/dim/vec（不含正文/key），增量复用、坏行/换模型/维度不符自愈重建、纯命中不重写、写盘失败不阻断检索 |
| `lib/tools-memory.js` | `code_memory knowledge` 带 `q`（或 `retrieve:true`/`knowledgeOp:"retrieve"`）走统一检索并透传 `mode` 与 `issue/fingerprint/path/folders/role/roles/level/env/crossProject`；`knowledgeOp` 提供闭环写侧生产入口：`verify`（verifyKnowledge/runVerify）、`feedback`（recordKnowledgeFeedback）、`negative`（addNegativeKnowledge）、`publish`（buildPublicEntry+writePublicEntry）、`reconcile`（reconcilePublicKB）、`external`（externalSearch，默认 HTTP fetcher 只在 approved:true 时调用）；不带参数保持列表视图 |
| `lib/concerto-dispatch-decide.js` | 派单注入双口径：`verified` 必须有执行器 VerifyRecord 支撑，存量 `active` 条目（旧采集入口写的状态）保持原注入行为；`draft`/`stale`/`retired`/`promoted` 不注入。注入硬预算：最多 5 条、2048 字节；`fitKnowledge` 返回预算内保留的条目数组 |
| `lib/concerto-knowledge-migration.js` / `lib/concerto-knowledge-v2.js` | S4 一次性迁移与 v2 切换：仅主工作区可执行 dry-run/apply/finalize/rollback（linked worktree 拒 `MIGRATION_REQUIRES_MAIN_WORKTREE`）；`level` 公开层仅 `repo`、私有层仅 `workspace`/`session`/`factory`，存量缺失按 `workspace` 迁移，旧私有显式 `repo` 且无公开 canonical 进冲突报告阻塞，非法值阻塞，`env`/`repos` 多来源不一致阻塞；apply 维护窗口 fail-closed（`--maintenance-window` + 台账在飞单/未超龄锁检查，锁扫描覆盖 `.Concerto/memory/knowledge.json.lock`、侧车 `private-store.lock` 及侧车条目锁等真实知识写锁）；已切换或 pending 后 apply 为纯 no-op，侧车恢复只在未写 switch/pending 前中断场景靠重跑按 id 补齐；git 仓写公开层后进 pending（运行时仍 v1，旧写路径拒 `MIGRATION_PENDING`），提交后 finalize 校验 HEAD 快照与旧 `knowledge.json` 摘要未变（变了拒 `LEGACY_STORE_CHANGED`）再切 switch；侧车 `v1Shape` 保真往返 hash（含 `repos`/`scope.repos` 双槽不等时的 `repoOnly` 占位）；切换后 `readKnowledge`/`writeStore`/`addKnowledge` 与 `code_memory` 读写走 v2 单一写路径，旧 `knowledge.json` 只作只读归档不再写，旧 v1 JSON frontmatter 公开写入拒 `LEGACY_PUBLIC_PATH_FROZEN` |

## 统一检索顺序

`retrieveKnowledge(root, { query, tags, repos, limit, includeDraft })` 固定顺序，任何入口不得另定序：

1. **负结果缓存**：未过期且 query/repo 匹配 → 返回 `excluded:true` 与证据，不再往下查；过期且与本次 query/scope 相关的才记 `negative-expired` 告警并继续（无关查询不被旧负缓存告警污染）。
2. **仓库 verified 公开知识库**（`docs/knowledge/`，repo、`scope.folders`/env 匹配、ADR hash 有效、非 `stale`）；`draft` 默认过滤，仅 `includeDraft:true` 展示。先 fingerprint/issue/路径/标签确定性匹配，再词法匹配。
3. **仓库 canonical**：`docs/ADR` 只按 `id+hash` 引用（失效即 stale 告警）、判据、当前 rules 快照。
4. **本地私有记忆**：只认 `status=verified` 且有执行器 `VerifyRecord` 的条目，按 `level`（workspace/session 需查询显式同层）与 `scope.repos/folders/roles/env` 过滤；其余（记忆块、事件、历史单台账报告 `.Concerto/issues` 的 `report`）作为私有层参考，不冒充 repo 级已验证。
5. **未命中**：逐层回退后仍无 verified（或 repo canonical）命中才输出 `degraded: "no-index-coverage"` + 同义词/标签建议；只有草稿/记忆块/事件命中不算覆盖；零命中不等于不存在。非法公开条目给 `invalid-public-entry`，`stale` 条目不作为有效命中。

仓库归属默认取 git 主工作树目录名（副本 cwd 也解析回主仓名，不因 `issue-N` 副本目录名漂移；非 git 目录回退私有根目录名），也可用 `opts.repos` 显式指定；跨仓库读取必须显式指定仓库，不隐式联网、不隐式跨项目。`issue` 确定性匹配按 `sourceKeys` 的 `#<issue>` 尾部锚定（`issue=1` 不命中 `#12`）。

## 多模式检索与向量缓存（#342）

- `retrieveKnowledge(root, { ..., mode })`：`lexical`（缺省）与旧行为/返回结构逐字一致、零 embedding 调用；`semantic` 在结构门禁通过后的全部候选上做余弦相似度（`minScore` 默认 0.35，可用 `opts.semantic` 覆盖），不再因词面 `termScore=0` 被拦；`hybrid` 合并词法+语义候选（单候选只出现一次）并按 `lexicalWeight`/`semanticWeight` 融合；非 lexical 排序固定为层顺序 → score 降序 → kind/id/preview，`limit` 仍为最后预算。未知 mode 显式抛 `INVALID_MODE`。
- 策略顺序不变：负结果缓存短路（不调用 embedding，非 lexical 如实报 `modeUsed=lexical` 与 `负结果缓存命中，未生成语义向量`）、scope/env/status/verified、`includeDraft`、`repos`/`crossProject`、确定性过滤（fingerprint/issue/path/tags 命中在 semantic 下同样收录，与 lexical/hybrid 同口径）、ADR hash、`reviewAfter`、公开层压同 id 私有层、层顺序与 `limit` 都先于或独立于语义评分；历史单 lexical 按词面过滤且最多 3 条，semantic/hybrid 全量收集非空 report 作为候选、打分后按分数取 issue 层最多 3 条（无词面重叠也能语义召回）；记忆块在 semantic/hybrid 走 `queryMemoryBlocksMulti` 同模式召回并复用知识层已算的 `queryVector`（同一查询只嵌入一次；块层按块正文/多模式选出的命中作为预选命中直接并入，不再用 ≤200 字 metadata preview 做知识层二次余弦/阈值，知识层降级回填也按原样保留这些块命中；块层 `warnings` 与块层降级以 `memory-block-warning` / `memory-block-degraded` 并入知识层 `warnings`，不吞；降级时回退 lexical），**历史事件层仍只按词面（`queryEvents`）**，不做语义召回；无 `q` 的确定性查询降级 lexical，不硬调 embedding。
- 独立降级字段：返回新增 `modeRequested`/`modeUsed`/`modeDegraded`（不覆盖 `degraded` 的覆盖度语义）；lexical 响应不新增字段。embedding 关闭/失败/超时/非法向量或查询向量不可用时 `modeUsed=lexical`；sidecar 写盘失败/读错误只记 warning、用内存向量继续保持 `semantic`/`hybrid`；本次候选 0 个可用向量（按本次 `candList` 中实际拿到长度=查询向量维度的向量判定，不按 sidecar 全量 key）且嵌入有失败时降级 lexical；部分候选嵌入失败但仍有可用向量时保持 `semantic`/`hybrid` 并给部分失败 warning（无向量候选不参与语义命中，hybrid 仍可词法命中）；`modeDegraded` 与 `warnings`（`semantic-degraded`/`semantic-vector`）写明脱敏原因；`code_memory knowledge` 仅非 lexical 报告首行带 `mode requested=… used=… degraded: …`。
- 向量 sidecar：`.Concerto/memory/knowledge-vectors.jsonl`，每条只含 `v/key/contentHash/provider/model/dim/vec`；同一查询只嵌入一次 query 向量（记忆块层复用知识层已算的 `queryVector`，不再第二次嵌入），候选按 key+contentHash+provider/model/dim 增量复用（换内容后重嵌失败不得沿用旧向量）；坏行/换模型/维度不符自愈重建；**裁剪只针对调用方通过 `prunePrefixes` 声明的完整枚举内容寻址命名空间**（知识层为 `repo-canonical:constraint:` / `rule:` / `adr:`，每次语义查询都完整收集），只清这些前缀下本次已不存在的旧 hash 键，其余稳定 key（条目 id、块 seq 等）保留——候选集随 query/repos/作用域变化，不能拿来当全局有效集；纯命中读路径不重写文件；非 ENOENT 读错误只记 warning、不写盘不覆盖盘上旧缓存、用内存向量继续；写盘失败只记 warning 并用内存向量继续。复用 `lib/embedder.js` 的 endpoint 校验、超时、重试、按配置键熔断与密钥脱敏。**embedding 会把候选正文/摘要发往所配置的 provider：本机 ollama 不出机，远端 openai-compatible 即外发原文（未做内容脱敏）。**
- 离线评测：`node scripts/knowledge-retrieval-eval.mjs [--json]`（固定 fixture 查询 + 确定性假 embedder，不联网），输出 lexical/semantic/hybrid 的 recall@3 与 MRR 对比；当前 fixture 结果 lexical 0.00 / semantic 1.00 / hybrid 1.00（MRR 同）。测试见 `test/knowledge-retrieval-mode.test.mjs`。

## 外部搜索

`await externalSearch({ query, targets, maxQueries, approved, online, fetcher })`（异步：`fetcher` 返回 Promise 时等待真实结果）：

- 未 `approved` → `executed:false, reason:"NOT_AUTHORIZED"`，**不调用** `fetcher`、不联网；
- `online:false` → `OFFLINE` 降级；无 fetcher → `NO_FETCHER`；fetcher 抛错/拒绝 → `FETCH_FAILED`；
- 返回 `requested`（次数与目标）供审计；结果一律 `trust:"unverified"`，本地用执行器复现后才可转 `verified`。
- 工具层生产 fetcher 由 `createExternalFetcher()` 构造（#331）：默认只允许 `https:`、主机白名单默认为空（即默认拒绝所有外网目标，需显式配置才放行），带 `AbortSignal` 超时（默认 10s）、响应大小上限（默认 512KB，超限中止读取）、`redirect:'error'` 防重定向绕过。环境变量 `DSH_CONCERTO_EXTERNAL_ALLOWED_HOSTS`（逗号分隔，支持 `*.example.com`）、`DSH_CONCERTO_EXTERNAL_ALLOWED_SCHEMES`、`DSH_CONCERTO_EXTERNAL_TIMEOUT_MS`、`DSH_CONCERTO_EXTERNAL_MAX_BYTES` 可覆盖默认值；测试注入 `fetchImpl` 做离线桩，不发起真实外网请求。

## 反馈与负结果

- `recordKnowledgeFeedback(root, id, { outcome: 'hit' | 'fail' })`：回写 `feedback.hits/failures` 与 `lastHitAt/lastFailedAt`，追加知识事件。
- `addNegativeKnowledge(root, { query, scope: { repos, folders, tags }, evidence, ttlMs })`：写负结果缓存条目并带 evidence 与过期时间（默认 7 天）；检索时按声明的 repos/folders/tags 作用域匹配（没声明就不收窄）；新验证证据在 `verifyKnowledge` 成功后只作废与本次 query/条目相关（scope 对得上且词集重合）的负结果，不按仓库整体清空。
- 负结果 query 匹配（#331）与作废口径共用词集/边界匹配 `sharedToken`（中文二元组/英文整词，长度 ≥2），不做双向子串包含；单字或跨词边界的极短 query 不会命中无关旧负缓存。

## 注入预算与公开层边界

- 注入见 `lib/concerto-dispatch-decide.js` 双口径；最多 5 条 / 2048 字节；候选列表本身有界。
- 跨项目发布：`buildPublicEntry(item, { repo, crossProject, confirm })` 与落盘边界 `writePublicEntry(root, entry, { repo, confirm })` 都要求 `shareable:true` 且 `confirm:true`（多仓库条目在 `validatePublicEntry` 同样拦）；只有 repo 级（或未声明 `level` 的存量条目）可进入仓库知识库，workspace/session 私有记忆与安装级出厂知识不自动进仓库知识库（`LEVEL_NOT_PUBLIC`）。
- 公开 `verified` 条目：写路径要求本机 `VerifyRecord` 支撑；仓库文件读回按 canonical 口径校验（`verifyRefs` 非空即可），换 clone 不因本机没有审计记录而失效。
- `fingerprint` 随 `canonicalPublicEntry` / `publicEntryViewFromItem` 保留，仓库 KB 的确定性指纹检索生效。
- `verifyRefs` 只追加成功记录（失败记录留在审计日志与 `feedback.failures`），且记录必须绑定该条目（`targetId` 一致、内容指纹未变；内容改动须重验）；发布构建/落盘同样按本地条目当前内容复核，内容改动拒 `TARGET_CHANGED`；失败后重验成功可恢复召回。
- `addKnowledge` 合并 `status:"verified"` 的契约（#331）：以合并后的最终内容为准，校验「既有 verifyRefs ∪ 入参 verifyRefs」过滤后的有效记录（`mergedRefs`）；内容未变时调用方重提交可以省略旧 `verifyRefs`、沿用条目既有记录；内容改变则旧记录失效，必须由入参带来绑定最终内容的新有效记录，否则抛 `VERIFY_REQUIRED`；伪造/不匹配的入参 ref 会被过滤不落库。
- 公开条目只存 `adrRefs` 引用（id 精确匹配，`ADR-1` 不匹配 `ADR-10`）；`reconcilePublicKB` 以**校验通过**（`readPublicKB` 的 `valid===true`）的仓库公开条目为 canonical：同 id 内容一致时移除本地完整条目（只留 `kb-projection.json` 的 id+hash 投影），内容冲突时本地标 `stale` + `conflict:"repo-canonical"`；schema/脱敏校验失败的公开文件与投影、删除、降级、ADR 告警都不参与，不得据此清掉本地有效条目。对账与 `buildPublicEntry` 共用 `publicEntryViewForPublish` 视图（跨项目发布的 `scope.repos` 并上目标仓库、`PR`/`commits` 本地缺失时沿用公开条目、`status` 按本地实际值比对，draft↔draft 不再被强置 verified）。每条按自身公开条目补回发布时并上的目标仓库计算本地对照视图，不拿第一条的仓库套全部。
- 公开库读入校验（#331）：`readPublicKB` 要求 frontmatter `id` 与文件名（去掉 `.md`）完全一致，不一致给 `ID_FILENAME_MISMATCH` 并判 `valid:false`；同一 `id` 出现在多个文件给 `DUPLICATE_ID` 并将重复项全部判 `valid:false`，不让 `skipIds`/对账按 id 去重时静默遮蔽或错配。`reconcilePublicKB` 的公开库读取、本地库改写与 `kb-projection.json` 写入都在同一把 `withWriteLock` 锁内完成（#331），并发 `addKnowledge`/`verifyKnowledge` 不会和锁外投影写入交错；锁内读公开库也避免用锁外旧快照覆盖新合入条目。
- 公开写入路径仍是 worktree → 审校 → PR → 合并，不新增管理角色；格式与校验见 `docs/knowledge/README.md`。`writePublicEntry` 硬闸：只允许在 issue worktree（路径末三段 `.Concerto/worktrees/issue-*`）内发布，主工作区/普通目录直接返回 `PUBLISH_REQUIRES_WORKTREE` 并提示走 `code_op dispatch`；`code_memory knowledgeOp:"publish"` 只把 `docs/knowledge/<id>.md` 写进该副本，之后的审校与合并沿用现有 `code_op` worktree/PR/合并链（工具不自行调用 code_op，也不直接改主干）。
  已知限制：该硬闸按路径形状判定，不是 git worktree 实证（不校验 `.git` link/分支）；在受信任的会话环境里作为防误写闸用，不能当作对抗性安全边界。

## 一次性迁移与切换（S4）

- 命令与字段落点见 `docs/knowledge/README.md` 的「一次性迁移与切换（S4）」；迁移输入只读旧 `.Concerto/memory/knowledge.json` 与旧公开 JSON frontmatter，产物写 v2 私有条目（`knowledge-private/`）、公开层、侧车与投影；非 git 仓或未写公开层直接原子写切换标记 `.Concerto/memory/knowledge-v2.json`，git 仓写了公开层则进 `pending.json`（运行时仍完整走 v1，旧写路径冻结并拒 `MIGRATION_PENDING`），提交公开层后 `finalize --maintenance-window` 校验旧 `knowledge.json` 摘要未变（否则 `LEGACY_STORE_CHANGED`）才原子切 switch。
- `dry-run`/`apply`/`finalize`/`rollback` 都在主工作区执行；linked worktree（`.git` 为文件）调用直接返回 `MIGRATION_REQUIRES_MAIN_WORKTREE`，不落任何文件；其中 `apply`/`finalize`/`rollback` 都要求显式维护窗口并在在飞单/新鲜锁命中时拒绝。
- `level` 是公开/私有共用枚举：公开层只收 `repo`（`LEVEL_NOT_PUBLIC`）；私有层只收 `workspace`/`session`/`factory`。旧条目缺失 `level` 按 `workspace` 迁移；旧私有条目显式 `level: repo` 且没有公开 canonical 时进冲突报告阻塞（`PRIVATE_REPO_LEVEL_WITHOUT_PUBLIC_CANONICAL`），人工确认后才可迁移；非法值在 dry-run 阻塞 `INVALID_LEVEL`；`env` 多来源不一致 `ENV_SOURCE_CONFLICT`，`repos`/`scope.repos` 不一致 `REPOS_SOURCE_CONFLICT`。
- `apply` 维护窗口 fail-closed：未显式 `maintenanceWindow: true`/CLI `--maintenance-window` → `MAINTENANCE_WINDOW_REQUIRED`；台账 `RUNNING`/`REVIEW`/`APPROVING` 单或未超龄锁命中 → `MAINTENANCE_WINDOW_IN_FLIGHT`（锁路径由持锁模块导出并扫描 memory/locks 与侧车 locks 全部锁，不硬编码子集）；进程内未落锁瞬时写无法可靠检查，由操作者声明兜底（回执 `maintenanceWindow` 如实记录）。`apply` 可重跑：已切换或 pending 为纯 no-op；公开写入中途失败后重跑若工作树文件已是计划 v2 产物按 resume 继续；侧车恢复只适用于 apply 尚未写 switch/pending 前中断的场景；git 仓写了公开层时回执 `pending:true`/`publicCommitRequired:true`，运行时仍 v1 但旧写路径拒 `MIGRATION_PENDING`，提交 `docs/knowledge` 后 `finalize --maintenance-window` 校验 HEAD 快照为 v2 且 hash 一致、且旧 `knowledge.json` 与 apply 快照摘要一致（否则 `LEGACY_STORE_CHANGED`）才写 switch；`rollback --maintenance-window` 同样要求维护窗口与在飞检查，恢复期间持有运行时写锁（`knowledge.json.lock`/`private-store.lock`/公开条目锁），恢复前把当前 v2 状态另存 `.Concerto/memory/knowledge-migration/pre-rollback/<时间戳>/` 并在回执 `discarded` 列出新增/修改/删除条目。
- 切换后运行时单写路径：`readKnowledge`/`writeStore`/`addKnowledge` 与 `code_memory` 的检索/verify/feedback/publish 都走 v2；高层 `addKnowledge` 路由 v2，旧 `knowledge.json` 只作只读归档不再写；旧 v1 JSON frontmatter 形状的公开写入拒 `LEGACY_PUBLIC_PATH_FROZEN`。
