# 公开知识库（仓库共享层）

这里是**仓库协作者可见**的知识层：随 git 版本化、经 PR 审校合并进 main 后，所有合作者和 worktree 都读**合并提交快照**（git 对象，如 `main` 最新提交的 `docs/knowledge/<id>.md`）。它和本机 `.Concerto/` 里的私有记忆是两层，不要混写。

- 私有草稿/未验证采集/本地 verified/会话原文 → 留在 `.Concerto/`，不进本目录。
- 事实与决策全文 → `docs/ADR/`；本目录只存 `adrRefs` 引用（`ADR-<id>@<16位内容hash>`），ADR canonical 快照随条目同样读 git HEAD（不读工作树脏改），HEAD 中 ADR 改动导致 hash 不匹配时条目判 `stale` 并告警。
- 本目录 canonical 的条目是 `docs/knowledge/<id>.md`；本地对同 id 只保留 `id+hash` 投影（`.Concerto/memory/kb-projection.json`）。同 id 内容冲突时以仓库文件为准，本地条目标 `stale` / `conflict: "repo-canonical"`。
- **Obsidian 编辑公开层**：可以直接用 Obsidian 打开/阅读 `docs/knowledge/`，但修改必须在 **issue worktree（`.Concerto/worktrees/issue-*`）** 里进行，提交后走 `code_op` 审校、测试、判据闸与 PR 合并流程进入 main。主工作树里的 `docs/knowledge/` 直改不是 canonical（`readPublicKB` 读 git 合并快照，不是脏工作树文件），`writePublicEntry` 也会以 `PUBLISH_REQUIRES_WORKTREE` 拒绝主工作区/普通目录直接写入；不要绕过 PR 直接改 main 分支。

## 一个条目一个文件（v2 格式）

`README.md` 被读取器跳过；其余 `*.md` 都是条目，frontmatter 是 **YAML**（`---` 包住），正文是给人读的说明。文件名就是稳定 id，小写字母数字与 `. _ -`，不随修改变化、不复用。v1 的 JSON frontmatter 文件仅作**只读基线**保留，不再新写；新条目一律 v2。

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

正文说明。
```

## schema 规则

格式与 hash 口径由 `lib/concerto-entry-codec.js`（EntryCodec v2）定义；公开层另有 `lib/concerto-public-kb.js` 的 `PublicWriteGate` 集中门禁。

| 字段 | 约束 |
|---|---|
| `formatVersion` | 必填 `2` |
| `id` | 必填，稳定、可作文件名（`^[a-z0-9][a-z0-9._-]{1,63}$`，忽略大小写），必须与文件名一致 |
| `type` | `problem` / `fact` / `preference` / `decision`；不变量落判据，`invariant` 不发布 |
| `level` | 公开层只收 `repo`；私有层只收 `workspace` / `session` / `factory`，发布 `workspace` / `session` / `factory` 拒 `LEVEL_NOT_PUBLIC`。旧条目缺失 `level` 按 `workspace` 迁移；旧私有条目显式 `repo` 且无公开 canonical 时迁移阻塞待人工确认 |
| `status` | `draft` / `verified` / `stale`；公开层不出现 `promoted` / `retired` |
| `title` | 必填 |
| `scopeRepos` | 必须非空且包含本仓库（owner/repo）；`scopeRoles` 必须为空；`scopeFolders` / `scopeEnv` 可选 |
| `fingerprint*` | 可选错误特征（gateId / errorCode / pathClass / commandClass / errorSignature / text），供确定性检索 |
| `verifyRefs` | `status: "verified"` 时必填；写入（发布）时每个 id 必须对应本机 `.Concerto/memory/audit/verify-records.jsonl` 中**执行器**生成的 `VerifyRecord`；仓库文件读回按 canonical 口径只要求非空（换 clone 仍有效）。只追加成功记录 |
| `adrRefs` | `"ADR-<id>@<16位内容hash>"`，只存引用，不贴 ADR 全文 |
| `shareable` | 默认 `false`；跨项目发布（`scopeRepos` 多于一个）须 `true` 且用户显式确认（`writePublicEntry(..., { confirm: true })`） |

闭集校验：frontmatter 只允许 35 个人类键；出现机器侧车字段（`hits` / `lastUsedAt` / `feedback` / `conflict` / `lastVerifiedAt` / `syncedVersion` 等 `MACHINE_FIELDS`）或未知键直接拒；`verify` 字段拒 `UNTRUSTED_VERIFY`；含 token、私钥、内网地址、个人主目录路径等敏感样本直接拒 `SENSITIVE_CONTENT`。`verified` 但没有执行器记录会被拒 `VERIFY_RECORD_MISSING`。

### hash 版本

- v2 语义 hash 带前缀：`v2:<16hex>`，由 EntryCodec v2 的 `entryHashV2` 计算，覆盖规范化人类 frontmatter 与正文、**不覆盖** `formatVersion` / `updatedAt` / `PR` / `commits`。YAML 字段顺序变化不改变 hash（H7）。
- v1 旧 hash 无前缀（16hex），只作只读迁移基线保留；不补 `v2:` 前缀，也不与 v2 hash 交叉比较（投影里的旧值按 `hashVersionOf` 分派）。跨版本升级只重建投影并告警 `HASH_VERSION_MISMATCH`。

## 发布路径

1. 本地条目先落 `.Concerto/` 私有库，状态为 `draft`（默认不进召回）。
2. 用唯一验证执行器跑真实命令/测试，写入不可覆盖的 `VerifyRecord`：
   - 编程入口：`lib/concerto-verify-runner.js` 的 `runVerify(root, { testId })` 或 `verifyKnowledge(root, { id, testId | command })`。
   - 成功回写条目 `status=verified` 与 `verifyRefs`；失败标 `stale` 并累计 `feedback.failures`。
3. 在 issue worktree 的副本里发布：`buildPublicEntry(item, { repo, confirm, crossProject, root })` → `writePublicEntry(root, entry, { repo, confirm, baseHash })`，由 EntryCodec v2 确定性序列化成 `docs/knowledge/<id>.md`。跨项目条目缺 `confirm:true` 或 `shareable:true` 直接拒；非 repo 级拒 `LEVEL_NOT_PUBLIC`；非 issue worktree 拒 `PUBLISH_REQUIRES_WORKTREE`；发布路径会用本地条目当前内容（`verifyTargetHash`）复核 `verifyRefs`，内容或环境（`env`/`problem.env`/`scope.env`）改过即拒 `TARGET_CHANGED`；带 `baseHash` 且当前公开文件 hash 不一致拒 `BASE_HASH_MISMATCH`（并发改写保护，写入持锁原子替换）。
4. 走现有 `code_op` 审校、测试、判据闸、PR 合并链进入 main。合并后**校验通过**的仓库文件成为 canonical（按合并提交快照读），本地同 id 投影在 `reconcilePublicKB(root)`（只能主工作区执行）时刷新；校验失败的公开文件（`valid=false`）不参与投影/去重/降级，同 id 本地条目保持原样；冲突时以仓库为准并标 stale。
5. 退役/修改公开条目只经 PR 改仓库文件（删除或改 `stale` 并写理由），不直接改主工作树的缓存或未合并副本。

## 检索规则

统一检索入口是 `lib/concerto-knowledge-loop.js` 的 `retrieveKnowledge(root, { query, tags, repos, limit, includeDraft, mode })`，顺序固定：未过期负结果 → 仓库公开 verified 条目 → 仓库 canonical（ADR/判据/rules） → 本地私有 verified 与记忆。`draft` 默认过滤，只由 `includeDraft: true` 显式查看；`stale` 与 ADR 失效条目只带 warning 展示。

`mode`（#342）缺省 `lexical`，行为与返回结构保持原样且零 embedding 调用；`semantic` 在同样的结构过滤与层序之后用向量余弦召回（不再因无词面重叠被 `termScore` 拦掉）；`hybrid` 合并词法与语义候选并去重融合（确定性排序：层顺序 → score 降序 → kind/id/preview）。未知值显式抛 `INVALID_MODE`。负结果短路（非 lexical 如实报 `modeUsed=lexical`）、scope/env/status/verified、`includeDraft`、`repos`/`crossProject`、fingerprint/issue/path/tags 确定性过滤、ADR hash、`reviewAfter`、公开层压同 id 私有层、`limit` 预算都先于或独立于语义评分生效；历史单 lexical 按词面过滤且最多 3 条，semantic/hybrid 全量收集非空 report 打分后取 issue 层最多 3 条；记忆块在 semantic/hybrid 走 `queryMemoryBlocksMulti` 同模式召回并复用知识层已算的 `queryVector`（同一查询只嵌入一次；块层按块正文选出的命中作为预选命中直接并入，不用 ≤200 字 preview 二次打分，知识层降级回填按原样保留；块层 `warnings` 与块层降级以 `memory-block-warning` / `memory-block-degraded` 并入知识层 `warnings`），历史事件层仍只按词面（`queryEvents`）；确定性过滤命中在 semantic 下同样收录；无 `q` 的确定性查询不硬调 embedding。非 lexical 返回新增 `modeRequested`/`modeUsed`/`modeDegraded`（不覆盖 `degraded` 的覆盖度语义，仅非 lexical 时 `code_memory knowledge` 报告首行输出 requested/used/降级信息）；embedding 关闭/失败/超时/非法向量或查询向量不可用时降级 `modeUsed=lexical`，sidecar 写盘失败/读错误只记 warning、用内存向量继续保持 `semantic`/`hybrid`，本次候选 0 个可用向量（按本次候选集中实际拿到长度=查询向量维度的向量判定，不按 sidecar 全量 key）且嵌入有失败时降级 lexical，部分候选嵌入失败但仍有可用向量时保持 `semantic`/`hybrid` 并给 warning（无向量候选不参与语义命中，hybrid 仍可词法命中），均在 `modeDegraded` 与 `warnings` 写明脱敏原因（endpoint 内联凭据与 API key 不外泄）。向量缓存 sidecar 落 `.Concerto/memory/knowledge-vectors.jsonl`，只存 key/contentHash/provider/model/dim/向量（不含正文/key），按 key+contentHash+provider/model/dim 增量复用（换内容后重嵌失败不沿用旧向量），坏行/换模型/维度不符自愈重建，只对完整枚举的内容寻址前缀（`repo-canonical:constraint:` / `rule:` / `adr:`）裁剪本次已不存在的旧 hash 键、其余稳定键跨查询保留，纯命中不重写文件，非 ENOENT 读错误不写盘不覆盖旧缓存，写盘失败仍用内存向量继续检索；embedding 会把候选正文/摘要发往所配 provider（本机 ollama 不出机，远端 openai-compatible 即外发原文，未做内容脱敏）。

## 一次性迁移与切换（S4）

迁移在 `lib/concerto-knowledge-migration.js`，CLI 是 `scripts/knowledge-migrate-v2.mjs`：

- `dry-run` / `apply` / `finalize` / `rollback` 都只能在主工作区执行；从 linked worktree 调用直接返回 `MIGRATION_REQUIRES_MAIN_WORKTREE`（不写任何文件）；git 工作区形态判断失败（无法区分主工作区与副本）同样保守拒 `MIGRATION_REQUIRES_MAIN_WORKTREE`，不当成非 git 工作区。
- `node scripts/knowledge-migrate-v2.mjs dry-run [--root <dir>] [--json]`：只读零写，逐条给出字段落点、冲突/阻塞原因，并用 v1 原算法重建公开 hash 与旧 `pub.hash` 对账；`oldHash` 与 `v1RecomputedHash` 不一致进对账冲突报告；旧条目非法 `level` 直接阻塞（`INVALID_LEVEL`）；旧私有条目显式 `level: repo` 且没有公开 canonical 进冲突报告阻塞（`PRIVATE_REPO_LEVEL_WITHOUT_PUBLIC_CANONICAL`），不静默降级；缺失 `level` 默认 `workspace`。`env` 在 `scope.env`/`env`/`problem.env` 多处取值不一致阻塞 `ENV_SOURCE_CONFLICT`，`repos` 与 `scope.repos` 两处不一致阻塞 `REPOS_SOURCE_CONFLICT`（不可逆合并前人工确认）。
- `apply`：维护窗口 fail-closed——必须显式 `maintenanceWindow: true`（或返回真值的函数）与 CLI `--maintenance-window`，未声明返回 `MAINTENANCE_WINDOW_REQUIRED`；同时机器检查在飞写入（台账 `RUNNING`/`REVIEW`/`APPROVING` 单 + 未超龄锁：`.Concerto/memory/locks/`、`.Concerto/memory/knowledge.json.lock`、侧车 `knowledge-sidecar/locks/` 下全部知识写锁（含 `private-store.lock` 与条目锁），命中返回 `MAINTENANCE_WINDOW_IN_FLIGHT`），进程内未落锁的瞬时写无法可靠检查，由操作者声明兜底并在回执 `maintenanceWindow` 字段如实记录。公开层读取/快照/解析错误（`readPublicKB` 的 `errors`）按 `(file,id)` 去重进 blocked（带 path 与原因），`plan.ok=false` 时 apply 拒 `MIGRATION_BLOCKED`（不会把读取失败当空输入继续迁移）；公开条目的 `UNKNOWN_KEY` 等 warnings 同时汇总到顶层 `plan.warnings` 并挂到 entry。先写 `.Concerto/memory/knowledge-migration/snapshot/` 快照（含旧 `knowledge.json`、公开层、侧车、投影、切换标记以及 apply 前已有的 `knowledge-private/`；pending 标记不纳入快照——它在快照之后才生成，rollback 直接清理它而不是恢复它），再写 v2 私有/公开文件、侧车与投影。非 git 仓或本次未写公开层时直接原子写切换标记 `.Concerto/memory/knowledge-v2.json`（只有明确非 git 工作区才走这条直写）；git 仓写了公开层时**不写切换标记**，而是写 `.Concerto/memory/knowledge-migration/pending.json` 并返回 `pending:true`/`publicCommitRequired:true`（运行时仍完整走 v1，无 v2 私有 + v1 公开混态，pending 期间旧写路径冻结并拒 `MIGRATION_PENDING`）。pending 载荷记录 apply 时旧 `knowledge.json` 摘要。重跑幂等：已切换或 pending 均为纯 no-op（先于维护窗口声明检查早退，不带 `maintenanceWindow` 也不报错不写盘）；公开写入中途失败（`PUBLIC_WRITE_FAILED`）后重跑时，若工作树公开文件已是本次计划的 v2 产物（hash 等于计划 entryHash），按 resume 继续而不再判 `PUBLIC_FILE_DIRTY`；侧车恢复只适用于 apply 尚未写 switch/pending 前中断的场景。
- `finalize --maintenance-window`：git 仓 apply 并提交公开层 v2 文件（`git add docs/knowledge && git commit`）后执行，先校验旧 `knowledge.json` 与 apply 快照摘要一致（变化则拒 `LEGACY_STORE_CHANGED`，需 rollback 后重跑），再校验 pending 中每条公开条目在 HEAD 快照里已是 v2 且 hash 与迁移产物一致（否则 `PUBLIC_MIGRATION_NOT_COMMITTED`/`PUBLIC_MIGRATION_CONTENT_CHANGED`），再原子写切换标记并删除 pending，返回 `finalized:true`。若崩溃发生在写 switch 之后、删 pending 之前，重跑 finalize 不二次切换（返回 `alreadySwitched:true`/`recoveredPending:true` 并清掉残留 pending）；此时 rollback 同样能清 switch/pending 并恢复旧层。
- `rollback --maintenance-window`：与 apply/finalize 同门槛——必须显式维护窗口 `maintenanceWindow`/`--maintenance-window`（否则 `MAINTENANCE_WINDOW_REQUIRED`），并机器检查在飞单与未超龄锁（命中 `MAINTENANCE_WINDOW_IN_FLIGHT`）；恢复期间持有运行时写锁（`knowledge.json.lock`、`private-store.lock`、公开条目 `public-kb-*.lock`）与运行时写入互斥。恢复前先把当前 v2 状态（`knowledge-private/`、公开层、侧车、投影、切换标记、pending 标记）另存到 `.Concerto/memory/knowledge-migration/pre-rollback/<时间戳>/`（含 `manifest.json`），并在回执 `preRollbackBackup`/`discarded` 列出相对迁移产物的新增/修改/删除条目，避免静默丢弃迁移后新增数据。随后从快照恢复旧 `knowledge.json`、公开层、侧车、投影与 apply 前已有的私有 v2 文件，并清理 apply 新增的 v2 产物、pending 标记与切换标记；快照用后即删（pre-rollback 备份保留）。同样拒绝在 linked worktree 执行。

迁移后运行时：`readKnowledge`/`writeStore`/`addKnowledge` 与 `code_memory` 的检索/verify/feedback/publish 走 v2 单一写路径（`lib/concerto-knowledge-v2.js`，读写复用 `MdStorePort`、`PublicWriteGate`、`readPublicKB`/`reconcilePublicKB`）；高层 `addKnowledge` 也路由到 v2 私有库；旧 `knowledge.json` 只作只读归档，不再有 v1 JSON 写路径；旧 v1 JSON frontmatter 形状的公开写入拒 `LEGACY_PUBLIC_PATH_FROZEN`。迁移产物初始化 `syncedVersion = version`（初始 1）、`syncedDigest = fileDigest`，作为后续外部保存版本链判定的基线。侧车 `v1Shape` 记录 v1 字段原始形状（errorSignature/单症状、env/repos 来源槽位、solution 是否回退、detail 原始文本、kind/level 是否缺省），`v2ToItem` 按标记还原，迁后 `verifyTargetHash(normalizeItem(v2ToItem(itemToV2(v1)))) === verifyTargetHash(v1)`，既有 VerifyRecord 不因迁移失真（内容真改动仍失效）。`v1Shape.solution=false` 只在当前 `solution` 仍等于 `detail` 时按缺省还原；人工把 solution 改成其他值后读回新值、写回保留新值且 verify hash 变化。`readKnowledge` 返回的 store 附带快照指纹（不可枚举），`writeStore` 用它做乐观并发校验：快照后被外部编辑（含并发新增）会拒 `V2_CONCURRENT_EDIT`，不覆盖外部改动。v2 私有读取遇到无法解析或文件名 id 不符的条目时，`readKnowledge` 返回 `diagnostics` 列出文件与原因，写路径拒写（`V2_PRIVATE_ENTRY_INVALID`），不静默跳过；`validateEntry` 拒绝 `symptoms` 超过 2 条（`SHAPE_INVALID`），避免读回丢字段并永久删除。
