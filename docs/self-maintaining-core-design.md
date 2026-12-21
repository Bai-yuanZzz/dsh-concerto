# Agent 可自维护的通用核心设计稿

> 行号按 main `516b0a5` 取；本文不复写易漂移行号，按文件、函数、常量名指认。
> 日期：2026-12-20　状态：设计稿（未实现；供后续实现单拆解与审校）　适用范围：先在 Concerto 内落地

## 0. 证据基准与口径

- 证据基线：2026-12-20 的 main `516b0a5` 现场核对（本单只落文档，未改代码）。
- 运行时台账是快照：`rules.json`、`knowledge.json`、`open.json`、`live.json` 会随会话写入持续变化，本文数字是取数时点的事实，实施前须重新查询，不得把旧数字当实时值。
- 本文引用的仓库路径均已现场核对存在；不写行号，统一写文件名、函数名、常量名，避免合并后被行号漂移误伤。
- 文中「现状」是已有实现的描述；对象契约、闭环、实施顺序均为拟实施方案，**不表示已实现**。
- 背景事实（只作背景，不是主线）：Forge watch 实测 PR #12 合并后约 3 秒自动 `remoteMerged`/DONE、写 `mergeCommit`、清 worktree；本设计不依赖 Forge。

## 1. 目标与非目标

### 1.1 目标

做一个 **Agent 可自己维护的通用核心**：把反复出现的经验沉淀下来，遇到问题时先查已有结论，复发到一定程度就升格为机器闸或测试，不再靠无限往提示词里加规则。当前先服务 Concerto，不新增管理 Agent、审批层或大框架。

三层能力：

1. **知识沉淀**：事实、问题卡、偏好（lesson）统一入库，带出处、作用域、验证证据，可命中、可失败、可过期。
2. **先查后做**：遇事按 §8.4 的统一检索顺序（仓库 verified 公开知识库 → docs/ADR 与判据/rules 快照 → 本地私有记忆含记忆块/历史单）查一遍；本地不足且权限允许才外部搜索；最小验证后写回，减少重复排查轮次，不盲重试。
3. **复发升闸**：同一问题反复出现时成为候选，分类为事实/偏好/不变量：事实进知识，偏好进提示词 lesson，不变量升格为 diff/hook/纯测试判据，用「会变红的负例 + 回归测试」验收。

### 1.2 非目标（明确不做）

- 不新增常驻脚本、管理 Agent、审批角色或消息链路；不建「知识管理子系统」大框架。
- 不把规则层当知识库用；不自动向系统提示词追加教训（自动规则满额即拒写，见 §2.1）。
- 不提前抽独立包：核心先以数据契约 + 纯函数生命周期 + 适配层在 Concerto 内实现，等第二个宿主真正用到再抽。
- 不因预算满就删事实词表、不加否定断言来「省字」；不静默滚动归档自动规则。
- 不让审校无限重派：默认 2 轮返工后仍 FAIL 转 `TRIAGING`，自动唤醒主管分流（不等待人工、不阻塞其他单、不新增管理角色或审批层，见 §5.1）；`skip` 留痕有期限。
- 不把语义判断伪装成机器闸：机器只检确定性事实（三问是否填写、事故样本是否存在、判据在夹具上是否真红、环境字段是否齐全、轮次/数量/字符计数）。
- 不把合并闸、审校、台账的既有职责搬走；本核心只提供契约、状态和读模型。

## 2. 现状事实与遗留债

### 2.1 规则层（`rules.json`）

基线时点：18 条规则、约 1956 字，构成为 **10 条 factory + 4 条旧 `lesson:*` 自动规则 + 4 条 tech-lead 手工规则**：

- 旧自动规则 id：`r-mxn18ry0-2kl`、`r-mxn1qcch-6ai`、`r-mxobls6d-7w`、`r-mxobvome-7al`；其中 `r-mxobls6d-7w` 与 `r-mxobvome-7al` 是近重复（都是 `prompt.section.text` 只能渲染字符串的教训），却各占一条自动预算。
- 4 条自动规则约占满 `AUTO_BUDGET_CHARS`（`SECTION_MAX_CHARS` 2000 的三分之一，666 字）自动配额；`AUTO_RULES_MAX = 5`、`MAX_RULES = 50`、单条 `MAX_TEXT = 200`。
- 自动规则有两个生产者（都在 `lib/concerto-rules.js` / `lib/concerto-experience.js`）：
  1. 采集路径：`harvestAndStore` 对 `@nongate:` 教训调用 `addRule`（`source = lesson:<issue>`）；
  2. 回填路径：`backfillAutoBudget` 与 CLI `node lib/concerto-rules.js backfill [--dry-run]`。
- 满额逻辑：`autoBudgetRefusal` 在写入期拒写并返回回执（现有规则 id/首 20 字/龄期/字符数/建议删哪条），但采集路径被拒后**每条教训写一个 open item**（key `rule-budget:<sha1 前 10 位>`，`appendOpenItem`），32 条教训形成无人能处理完的死队列。
- 两个上限的轮转口径已与注释分叉：注释说「超过 `MAX_RULES` 条时最老的滚进 `rules.archive.json`」，实现是自动规则先于手工规则、`scope.kind === 'gate'` 不计数、再按最老滚档；factory 规则删除另走 `disabledFactoryRules`，与轮转归档是两套语义。`source[]`（知识条目）也无界。

### 2.2 待办与缓存（`open.json` / `live.json`）

- 32 条 `rule-budget:*` 待办全部 `verifiedAt` 为空；`lastCheck.results` 有 32 项；没有 `open-archive.json`。
- `live.json` 的 `openItems` 是缓存视图：`total=32`、`unverified=32`、`checkedAt` 与 `lastCheck.at` 同值；它不是待办的真相，真相在 `open.json`。
- `openItemVerify` / `openItemClear` 只许面板（需 `panelToken`，Agent / MCP 调用返回 `USER_ONLY`）；批量归档目前没有入口，只有单条清理——32 条待办的批量处理处于 pending。

### 2.3 知识层（`knowledge.json`）

- 基线时点 116 条（现场会继续增长；实施前重新查询）。当前条目主要是 `rule`/`detail`/`tags`/`repos`/`source[]`/`hits`/`nongate`/`gate`/`blame` 的扁平结构，**没有**结构化的验证证据、环境范围、失败反馈、指纹与升格状态。
- 升格门槛常量 `PROMOTE_MIN = 2`；`recurrenceOf` 统计 `source[]` 中**不同非空 issue 号**的数量；`archiveStale` 默认 `STALE_DAYS = 90`，按 `lastUsedAt || createdAt` 降级，但**所有** `recurrenceOf >= 2` 的条目一律免死。

### 2.4 升格链路断点（逐条）

| # | 断点 | 机制 | 后果 |
|---|---|---|---|
| 1 | `promote` 单被拒 | `promoteAction`（`lib/tools-concerto-regress.js`）生成的 body 没有 `## 怎么做` 段，`submit`/`dispatch` 按 `BODY_NO_PLAN` 拒 | 升格单永远考不进可派状态 |
| 2 | 复发计数到不了 2 | `recurrenceOf` 只数 `source[].issue` 不同裸号：同一 issue 被跨目录/跨仓库合并仍算 1；不同仓库各自的 `#5` 反而被当同一事故 | 真复发进不了候选，假复发混入 |
| 3 | `promote` 无幂等/生命周期 | 无 `promotion` 状态、无幂等键，重复调用重复建单；原条目状态不迁移 | 候选列表长期噪声，重复升格 |
| 4 | `nongate` 不会升级为 `gate` | 没有写回路径把经验升格成判据；`@gate:` 只由写者手填 | 完结的教训永远停在提示词侧 |
| 5 | `weakGate` / `invalidGate` 只报告不回流 | `auditKnowledge` 只看 level（`FAIL` 或 `INPUT_SENSITIVE`），不真跑负例；且 `auditKnowledge` 用 `resolveMemoryRootDir(root)` 载入判据，合并闸则由 `runConstraintGate` 向子进程传 `dir: issue.worktree`（被测 diff 根）与 `rulesRoot: dir`（合并目标/主仓，可信规则根），由 `constraint-cli` 按 `rulesRoot` 加载判据；两边可信规则源未对齐，审计也不校验 `rulesRoot` 隔离 | 报告与真闸不同源，弱闸无法自动降级；若误把规则根统一到副本会引入自降级 |
| 6 | hook 判据写域不足 | 判据声明的写域不覆盖 hook/CI/脚本等真实失败点（如 `.github/`、`scripts/hooks/`、`package.json` scripts） | 改到写域外时闸根本不触发 |
| 7 | 候选无固定可见面 | 候选只在 `promotionCandidates` 与 `code_memory` 的片段里出现，没有统一读模型、条数上限与确定性排序 | 没人能稳定发现该升格的条目，候选列表无界 |
| 8 | `invalidBlame` 绕过排除 | 归因非法的条目读回无 `blame`，`!['lead','gate','unknown'].includes(i.blame?.role)` 让 `undefined` 通过 | 归因畸形反能升格 |
| 9 | `archiveStale` 免疫范围过大 | 只看 `recurrenceOf >= 2`，不区分是否已验证/是否候选，免死范围覆盖所有复发性条目 | 未验证的旧结论永不过期，污染仍被反复召回 |
| 10 | 手工 `rule add @gate:<id>` 仍生成 WARN 弱闸 | `addRuleCore` 给规则派生 `constraint = {id, level: 'WARN'}`；非 `INPUT_SENSITIVE` 的 WARN 在合并闸放行 | 在提示词里写「已落判据」但实际挡不住合并 |
| 11 | factory 删除与轮转注释矛盾 | 删除记 `disabledFactoryRules`，轮转进 `rules.archive.json`；`MAX_RULES` 注释仍是「最老的滚档」，`ensureFactoryRules` 到顶静默 break | 同一条规则出现两套退役语义，可能删了又补或静默丢了 |
| 12 | 空 issue 永不升格 | `source[].issue` 为空（手记）不计复发 | 没有 issue 号但真实反复出现的问题永远成不了候选 |

## 3. 对象与数据契约

所有契约都落在同一套知识/审计存储上；`rule`/`detail`/`nongate`/`gate`/`blame` 等旧字段保留兼容（经 `normalizeItem` 白名单读写，新增字段必须同步白名单，否则读回静默丢字段）。

### 3.1 知识条目与问题卡

一条知识可有 `kind`：`fact`（事实）/ `preference`（偏好 lesson）/ `invariant`（不变量，应落闸）/ `problem`（问题卡）/ `decision`（决策）。字段最小集：

| 字段 | 说明 |
|---|---|
| `id` | 稳定 id（现有 `k-xxxxxx`） |
| `level` | `repo`（仓库级公开知识库，`docs/knowledge/` 建议目录、进 git 经 PR 审查；repo scope 的 canonical）/ `workspace` / `session`（私有 `.Concerto/`，gitignored；仅限本环境/会话 scope 的条目，含本地 verified，**不得充当仓库公开层 canonical**）/ `factory`（安装级出厂偏好）；一类事实只有一个 canonical 归属：repo scope 归 `docs/knowledge/`（问题卡）或 `docs/ADR`（事实/决策），本地私有层对 repo 条目只存可再生的 `id + hash` 投影，同 id 冲突以 repo 层为准（见 §8.1/§8.3） |
| `kind` | `fact` / `preference` / `invariant` / `problem` / `decision`；公开知识库的 `type` 取 `problem`/`fact`/`preference`/`decision`，不变量落判据/测试，不写进公开条目 |
| `status` | `draft` / `verified` / `stale` / `retired` / `promoted`；**draft 不参与召回与候选**；`verified` 只在其 `level/scope` 内成立，本地 scope 的 verified 不自动成为公开层等价物；且仅由验证执行器记录派生（见 `verifyRefs`） |
| `rule` / `detail` | 兼容现有字段：一句话结论与展开说明 |
| `problem` | 问题卡：`symptom`（症状）、`errorSignature`（错误特征，规范化后的指纹）、`rootCause`、`solution`、`env`；验证记录引用统一走 `verifyRefs`（见下行） |
| `verifyRefs` | **验证记录引用列表**（`VerifyRecord` id 列表），条目本身不存 `verify` 结果字段；记录由唯一验证执行器写入审计：`{id, command|testId, exitCode, outputHash, at, env, commit, runner}`；调用方自带的 `verify` 字段在入库/PR 校验时被拒绝或剥离（`UNTRUSTED_VERIFY`），状态只从审计记录派生；只有执行器实际跑过并记录成功退出码（exitCode=0）才算 `verified`，失败/未跑记录不得转 verified |
| `fingerprint` | 复发键（一等字段）：`{gateId?, errorCode?, pathClass?, commandClass?}` 或规范化 `errorSignature`；文本相似只能作提示，不能当同因 |
| `env` | 结构化环境：`{os, runtime, sandbox, network, versions}`；跨环境使用要提示或降级 |
| `scope` | `{repos[], folders[], roles[], env}`；检索按作用域过滤 |
| `source[]` 与去重键集 | 展示用 `source[]` 保留最近 N 条 `{repo, issue, role, at, url?}`（**仅作展示/溯源，不承担复发计数**）；另持久保留**来源去重键集合**（`sourceKey = (repoKey, issueId)`，手记/空 issue 用显式键如 `hand:<hash>`）：由 append-only 事件流（`source_seen`，事件 id = `hash(knowledgeId|repoKey|issueId|fingerprint)`，幂等）持久化或等价的持久索引派生，**裁剪/迁移/重放不得丢键或重复计数**；`recurrenceOf` 只数该集合；合并条目时键集取并集 |
| `trust` | `observed` / `derived` / `unverified`；web 来源在本地复现前只能是 `unverified` |
| `lastVerifiedAt` | 最近一次验证通过时间；过期只看它，不看 `hits` |
| `owner` / `reviewAfter` | 谁负责、何时复核 |
| `feedback` | `{hits, failures, lastHitAt, lastFailedAt}`；命中加分，误导/失败计数 |
| `promotion` | `{state, issueId, at, gateIds[], contentHash}`，见 §3.5 |
| `supersedes` / `supersededBy` | 新旧方案关系；旧方案不删除，标过期并指向新方案 |
| `blockedReason` | 例如 `auto-budget`：被预算挡住时仍入知识库并列入候选队列（带上限与过期），不再写逐条死待办 |
| `shareable` | 是否允许跨项目/共享检索；默认 `false`，敏感 preview 先 redact 或拒入库 |
| `negative`（问题卡变体） | 负结果条目：`{query, scope, indexVersion, expiresAt, evidence}`；无命中不等于「不存在」 |

保存语义：文本合并（Jaccard 等）只给建议，需显式确认；合并保留双方 `source[]`；指纹相同才自动计复发。同一 errorSignature 且同 scope 的条目可合并；解法冲突时新建条目并用 `supersedes` 关联，不覆盖已验证的旧条目。

验证边界：`verify` 记录只由唯一验证执行器（verify-runner，受保护适配器）在真实沙箱执行后写入审计存储；worker 只能提交「请求运行某命令/测试」的意图，不能直接写记录，也不能在报告/条目中自带 `verify`。读取方只信审计里的 `VerifyRecord`，条目只保存 `verifyRefs`（记录 id 列表）；`exitCode`/`outputHash`/`at`/`env`/`commit`/`runner` 等字段由执行器生成、调用方不可覆盖。

公开层（§8.2）schema 与本节同口径：只存 `verifyRefs`（不设 `verify` 结果字段）、`scope` 取同一形态的 repo 级子集、`status` 只允许 `draft`/`verified`/`stale`；`promoted`/`retired` 仅私有层，`invariant` 不入公开层。

### 3.2 提示词规则（`rules.json`）

规则是长期约束，不承载事实；新增/修改需带最小元数据：

| 字段 | 说明 |
|---|---|
| `text` | ≤ `MAX_TEXT`（200 字） |
| `source` / `origin` | 出处：issue、知识条目 id、factoryId 或手工来源 |
| `owner` | 负责人（角色或人名/会话） |
| `reviewAfter` | 复核时间；到期进入复核清单（不自动删除） |
| `answers` | 三问答案：`blocks`（拦什么真实失败）/ `without`（删了哪个事故复发）/ `machine`（能否变判据或测试）；未回答的规则不入库 |
| `kind` | `manual` / `factory` / `auto`（`source` 以 `lesson:` 开头即自动） |
| `scope` | `all` / `roles` / `gate`；`gate` 不入提示词注入预算 |
| `constraint?` | `{id, level}`，仅在判据验证通过后派生 |
| `status` / `retiredReason` | `active` / `retired`；退役进 `rules.archive.json` 并留理由 |

入口纪律：

- **满额拒写，不静默滚动**：自动规则超过 `AUTO_BUDGET_CHARS` 或整块超过 `SECTION_MAX_CHARS` 时拒写，回执列出现有规则与候选删除项；被拒的教训写入知识条目并置 `blockedReason = 'auto-budget'`，进有界候选队列（带过期），不再逐条开 open item。
- **factory 与人工边界**：factory 规则用 `factoryId` 标识；显式删除记入 `disabledFactoryRules`（按身份不按 source），永不因补种复活；`ensureFactoryRules` 到顶返回 `skipped: 'budget'`，不静默 break；factory 规则计入 `MAX_RULES` 总量但不参与自动轮转/归档（只可显式删除），不占 `AUTO_BUDGET_CHARS` 自动字符配额（见 §10 裁定 3）。
- **退役**：手工/自动规则只能经显式 `rule remove`/退役进入归档并留理由；跑批不自动删自动规则。
- **注入**：只注入当前 rules 快照，会话开始冻结快照（`rules` 与知识版本 hash）；会话中新增走尾部提醒，新会话才换快照。动态文本不放进 `prompt.section.text`，避免打穿前缀缓存。知识/规则文本渲染为 `sourceKind + authority: data-only`，只当数据，不当指令。

### 3.3 判据/闸

闸对象（可在判据定义中声明，或由规则层派生）：

| 字段 | 说明 |
|---|---|
| `id` | 判据 id（与 `code_constraints` 看到的 id 一致） |
| `type` | `diff`（对 diff 跑 `checkDiff`）/ `hook`（git hook 或 CI 钩子里真实执行）/ `pure-test`（纯函数测试） |
| `level` | `FAIL` 直接拒；`WARN` 只有命中 `INPUT_SENSITIVE`（`data-migration`、`secret-in-code`、`auth-weakened`）才转人工；其余 WARN 不拒 |
| `writeScope` | 该闸必须覆盖的路径 glob（含 `.github/`、`scripts/hooks/`、`package.json` scripts 等真实失败面） |
| `entry` | 执行入口：模块函数或命令 |
| `negativeFixture` | 事故样本/失败夹具：必须让闸真实变红；只有有负例的闸才算闸 |
| `positiveFixture` / `regressionTest` | 正例与回归测试：修复后绿、且长期守住 |
| `sourceKnowledgeId` / `owner` / `reviewAfter` | 来源知识条目、负责人、复核时间 |
| `status` / `retiredReason` | `active` / `retired` |

**真闸验收（四条同时满足）**：

1. **负例重放**：在独立进程（新 shell / 子进程）上对夹具跑真实执行入口，`checkDiff` / hook / 测试给出 FAIL（或 WARN + `INPUT_SENSITIVE` 被策略转拒/转人工），并留下回执。
2. **正例通过**：修复样本不命中，闸判 PASS。
3. **同源规则根，隔离 diff 根**：合并闸与审计使用同一套判据加载口径和同一个**可信规则根** `rulesRoot = 合并目标/主仓`（`lib/concerto-gates-merge.js` 的 `runConstraintGate` 传 `rulesRoot: dir`、`dir: issue.worktree`；`lib/constraint-cli.mjs` 用 `loadConstraints(payload.rulesRoot || payload.dir)` 后把 `constraints: rules.items` 传给 `checkDiff`）；**被测 diff 根始终是 worktree**，两者不得合并成一个根，也不得让副本里的判据/规则参与加载——否则实现者可改副本判据自降级（破坏 X3）。审计/weakGate 同样按可信 `rulesRoot` 加载后再在被测 diff/夹具上重放，校验规则根隔离；「弱不弱」由负例重放结果决定，不看 level 字符串。
4. **写域覆盖**：失败可能出现的位置都在 `writeScope` 内，并有越界用例验证闸会触发；修改判据引擎/gate-policy/合并闸/锁等受保护核心时强制人工或双人审校，删/弱化已有判据单独阻断并配负例测试。

归属不由写者自填：`@gate:<id>` 只作线索；条目进入 `gate`/`promoted` 状态前必须由验证派生（夹具真跑判据真红）。弱闸自动降回 `nongate` 并留在候选里，同时生成「把闸变硬」候选。

### 3.4 变更事件与审计

- 追加式事件日志（拟落 `.Concerto/memory/audit/knowledge-events.jsonl` 或复用现有 events 目录）：`{id, at, actor, action, targetId, beforeHash, afterHash, reason, evidence}`。
- `action` 至少覆盖：`create` / `source_seen` / `verify` / `fail` / `promote_open` / `promote_close` / `gate_verified` / `retire` / `rule_add` / `rule_retire` / `negative_add` / `negative_expire` / `skip_grant` / `skip_expire`。
- 现状（知识状态、候选、复发计数、指标）可从事件与主库核对；`live.json`、候选列表等是派生缓存，坏了可重建，不作为真相。
- 事件与主库写入单写者、原子写；不覆盖整文件丢并发更新（见 §7 H3）。

### 3.5 升格关系与幂等状态

- 状态机：`none → candidate → opened → in_progress → verified(promoted) / retired`；`blockedReason` 不占状态，只在候选过滤时生效。
- 幂等：幂等键 = `knowledgeId + contentHash`；`promote` 遇到已有未关闭/已验证的升格关系时返回 `ALREADY_PROMOTED` 并带 issue id（`--force` 例外）；重复调用不新建单。
- 写回：合并/验证钩子把 `gateIds`、`status = promoted`、`lastVerifiedAt` 写回条目，并从候选默认排除（E1）；条目因 `promote` 建单时在条目上写 `promotion` 记录，写失败或单被取消时回退状态。
- 升格单 body 必须由条目生成 `## 怎么做`（判据类型、负例/正例夹具、回归测试位置、写域、验收命令）；按 `repos` 定位仓库写域，定位失败返回 `UNSUPPORTED_SCOPE`，不写死 `lib/test/docs`。
- 条目为 `draft`、`invalidBlame`、`implied`（待归因）、归因为 `lead/gate/unknown`、已 `promoted`/`retired` 的都不进候选（正向白名单，不靠排除法）。

## 4. 两个闭环

### 4.1 闭环 A：经验 → 知识 → 复发候选 → 分类 → 升格 → 建闸验闸 → 写回/退役

1. **采集**：worker 结算报告的 `- [经验]` 行或问题卡经 `harvestAndStore` 入库；生成 `fingerprint`、`source`、`blame`；`draft` 先不入候选。
2. **验证**：只能由唯一验证执行器（verify-runner）实际跑命令/测试并写入不可由调用方覆盖的 `VerifyRecord`（命令、退出码、输出哈希、时间、环境、commit、执行器标记）；条目只引用其记录 id。调用方在报告/条目里自带的 `verify` 一律拒绝或剥离（`UNTRUSTED_VERIFY`）；失败也记录（标 `stale` 或保留失败原因）；无执行器记录不进召回、不能标 `verified`。
3. **复发计数与候选**：按 `fingerprint` 统计来源去重键集合（`sourceKey = (repoKey, issueId)`，空 issue 不计、手记可显式标记键）中的不同键数量，不是裸 issue 号，也不看展示用 `source[]` 是否被裁剪；重复写入/事件重放按 `sourceKey` 幂等，不重复计数。达到 `PROMOTE_MIN = 2` 且归因有效（`blame.role ∈ {implementer, reviewer, ...}`、非 `lead/gate/unknown`、无 `invalidBlame`/`implied`）、`nongate`、未升格/未退役的条目进统一候选读模型（数量上限 + 过期；确定性排序：复发次数降序、时间降序；`code_memory action=knowledge` 的升格候选段 + 主管锚点摘要，不另建文件）。跨仓库同因要显式标记 `sameCause` 才合并计数。
4. **分类**：
   - **事实**：写进 docs/注释/知识条目（带出处），不写进规则；
   - **偏好**：作为 lesson 进 `rules.json`（三问齐全，受自动预算约束，满额拒写并列候选）；
   - **不变量**：准备升格为机器判据，必须能给出负例与回归测试。
5. **升格**：`promote` 取候选条目，生成带 `## 怎么做` 的升格单（幂等）；只暴露有界候选，由 lead/人按节奏 promote，不自动建升格单（§10 裁定 2）。
6. **建闸验闸**：worker 写判据（diff / hook / pure-test）、负例夹具与回归测试；reviewer 在独立边界重放负例（必须红）+ 正例（必须绿）；合并闸与审计按同源可信 `rulesRoot` 加载并隔离 `diffRoot`（§3.3）。
7. **写回**：验证通过后条目写 `gate`、`promotion.state = verified`、`lastVerifiedAt`；未通过的条目保持候选并记录失败反馈；升格单关闭。
8. **退役复核**：`reviewAfter` 到期或判据长期无命中/已被替代时，由人复核退役（留 `retiredReason`）；退役不进自动归档，不静默删除。

### 4.2 闭环 B：遇到问题 → 本地优先检索 → 外部（权限） → 最小验证 → 写回 → 反馈

1. **进入**：bug、review finding、门禁失败或用户报告产生一个待解问题（可挂 issue）。
2. **本地优先**：统一按 §8.4 的全局检索顺序——当前仓库 `verified` 公开知识库/问题卡（先查未过期 negative 条目；先按 fingerprint/issue/路径/标签确定性查询，再词法）→ `docs/ADR`（引用+hash）、判据/测试清单、当前 rules 快照 → 本地私有记忆（`.Concerto/` 的 local-scope verified/draft、记忆块 `code_memory query`、历史单/台账报告）；公开层未命中或 scope/env 不匹配时按 §8.4 回退到私有层。零命中输出 `degraded: 'no-index-coverage'` 并建议同义词/标签，不当作「本地不存在」；未过期负面条目直接返回「已排除」与证据。
3. **外部搜索**：仅当本地不足且权限允许。本仓真实联网前先报告次数与目标，等用户点头（记录审批）；离线或未获许可时降级为本地结果并明确标注「未获取外部信息」；外部来源在本地复现前只能是 `unverified`，写回要标出处。
4. **最小验证**：由唯一验证执行器在沙箱做最小复现/验证，实际运行并生成不可由调用方覆盖的 `VerifyRecord`（命令、退出码、输出哈希、时间、环境、commit、执行器标记）；调用方自带 `verify` 被拒或剥离。不盲重试——同一查询 + 同一失败特征在有效期内直接返回已记录的失败结果，除非有新输入或环境变化。
5. **写回**：把「问题—原因—解法—验证方式—环境范围」写成问题卡（`symptom`、`errorSignature`、`rootCause`、`solution`、`env`、`verifyRefs`、`source`、`trust`）；失败与过期也写；同因合并、冲突用 `supersedes` 建新卡。本地采集/验证写回主工作区私有层 `.Concerto/`（副本只读快照，写操作解析到主工作区，结算钩子按 id/指纹幂等回主库，见 X2），其 verified 仅对本地 scope 成立；要进仓库公开层，必须按 §8.3 在 worktree 改 `docs/knowledge/` 经 PR 合并，合并后 repo KB 为 canonical，本地只留 `id+hash` 投影。
6. **反馈更新**：命中时 `hits++`、`lastHitAt`，误导/失败时 `failures++`；`lastVerifiedAt` 决定 `stale`；高复发未验证的条目进「待验证」队列，过期自动复验或标 stale；负面结果带 TTL，新增验证证据自动作废。
7. **写回缓冲与预算**：知识注入有单次派单条数/字节上限；候选列表有数量上限和过期；规则注入有字符预算；改进系统本身有退出点（定期审计只出「可删清单」交人挑，不自动滚动归档）。

### 4.3 单一真相

- 两个闭环共用同一套知识库 + 事件审计：闭环 A 的升格/闸关联、闭环 B 的问题卡/验证记录都在同一 entry 上；规则只引用 `knowledgeId`，判据只引用 `sourceKnowledgeId`，不复制正文。
- 层次 canonical（见 §8.1/§8.3）：repo scope 的事实/决策以 `docs/ADR` 为 canonical、问题卡以 `docs/knowledge/` 为 canonical；workspace/session scope 的私有结论以本机 `.Concerto/` 为 canonical，但只对该本地 scope 有效、不得自动当公开层条目；`.Concerto` 对 repo 条目只存可重建的 `id + hash` 投影。发布/晋级走 §8.3 的 PR 链，合并前本地保持 `draft`，合并后 repo 层成为同 id 的 canonical、本地改为只读投影；同 id 冲突以 repo 层为准（本地标 stale/conflict，不能反向覆盖），同类同文出现在两处要报警。
- 检索/注入渲染标 `sourceKind + authority = data-only`；历史文本与旧规则不会复活成指令，规则只读当前 rules 快照。

## 5. 反官僚原则落点

| 原则 | 落点（机制） | 可断言验收 |
|---|---|---|
| 三问准入 | 规则 `answers` 必填三项；空答案拒绝入库；机器只检是否填写 | 缺一项 → 拒写并给出缺失字段 |
| 规则元数据最小集 | 只有 `source/origin`、`owner`、`reviewAfter`、`answers` 四项，其余默认自动带出 | 旧规则读回自动补默认或进入复核清单，不阻断读取 |
| 满额拒写 | `autoBudgetRefusal` 拒写并列出现有规则/建议删除项/候选；不滚动归档自动规则；教训落 `blockedReason: auto-budget` 进有界候选队列 | 预算加满后再加一条 → 规则数不变、回执含候选、知识条目存在、无新逐条待办 |
| 不新增管理 Agent/审批 | 沿用 lead/reviewer/合并闸；不新增角色、不发新消息链路 | diff 中不出现新角色/新服务/新常驻脚本 |
| 超轮次自动 triage | 台账记录 `reviewRounds`；第 2 轮返工后仍 FAIL 转 `TRIAGING` 并自动唤醒主管分流，主管四选一（继续/拆单/改范围/搁置），每单最多 2 次 triage，详见 §5.1 | 第 2 轮后 FAIL → `TRIAGING` 且主管被唤醒；四动作与 2 次上限有测试；台账 `reviewRounds`/`reviewTriage` 可查 |
| skip 留痕有期限 | `skipReview`/`skipTest` 留痕带 `expiresAt`（建议 7 天或下一单），过期未确认不继承 | 过期 skip 不再放行；事件日志有 `skip_grant`/`skip_expire` |
| 闸必须带会红测试 | 判据定义必填负例夹具；审查与审计真跑负例，必须红 | 无负例的判据不接合并闸；负例不红 → 判据判错/拒 |
| 少量结果指标 | 只取：规则净增、注入字符、闸命中/误杀、缺陷逃逸、返工轮次；指标从台账字段/判据命中计算，不从报告文本自报 | 指标可由事件/台账重算；缺字段显式标 unknown |
| 低风险短路径 | 纯文档/注释/拼写这类低风险改动不进升格闭环，不强制三问与闸，只走现有合并检查 | 低风险 diff 不触发知识/规则写入，不产生候选 |
| 事实/偏好/不变量分层 | 事实进 docs/知识（不写成禁令），偏好进 lesson，尤其不变量进判据+回归测试 | 同一教训不得同时出现在 knowledge 全文与 rules 全文而无引用；类型字段可校验 |
| 不删事实词表/不加否定断言 | 预算不足优先拒写并列候选，不动已有事实与词表 | 预算测试：满额后旧条目与事实词表长度不变 |
| 元数据变官僚防线 | 字段有默认值，只有人工新增规则/升格需要填；到期只提醒不自动删 | 空默认规则仍可读可用；复核清单条数有上限 |
| 联网权限/离线降级 | 外部搜索先报次数与目标等许可；未获许可/离线只走本地并标注 | 未审批联网调用被拒；离线路径返回 `degraded` 标记 |
| 暂不机器化 | 语义判断（是否同因、是否值得升格）留人审；机器只做确定性检查（填写、夹具存在、负例真红、环境字段、计数） | 设计评审清单包含 E5 项，实现单不新增「语义判据」 |

### 5.1 超轮次自动 triage（状态与流程）

- **状态**：`TRIAGING`（审校 FAIL 超轮待主管分流）、`PARKED`（搁置，写明原因与恢复条件）；二者都只落在 issue 台账字段，不新增管理角色或审批层。
- **触发条件**：默认 2 轮因审校 FAIL 触发的返工；第 2 轮返工后仍 FAIL 时，issue 转 `TRIAGING` 并自动唤醒主管分流，不等待人工、不阻塞其他单。
- **四种动作（主管只能选）**：
  1. **继续**：把 FAIL 发现逐条改写成具体修订计划并重置轮次；
  2. **拆单**：拆成最多 3 个更窄子单，父单关闭或挂起留链接；
  3. **改范围**：改写任务书或写域后重派并清零轮次；
  4. **搁置**：转 `PARKED`，写清原因与恢复条件。
- **上限**：每单最多 2 次 triage；仍失败自动 `PARKED`。
- **审计与通知**：每次决定写入 `progress`/`audit`；仅 `PARKED` 或需改政策/范围时非阻塞通知用户；主管不能把 FAIL 改成 PASS；`skip` 仍需用户批准。
- **验收断言**：第 2 轮返工后仍 FAIL → issue 为 `TRIAGING` 且主管被自动唤醒（不等待人工）；四种动作各自落 `progress`/`audit` 且状态正确迁移；第 2 次 triage 后仍失败 → 自动 `PARKED` 且带原因/恢复条件；`reviewRounds`/`reviewTriage` 字段可查；主管无法把 FAIL 写回 PASS；`skip` 未经用户批准不放行。

## 6. 通用化边界与适配器

当前先落在 Concerto，按「纯函数核心 + 薄适配器」切分，**不提前抽包**（等第二个宿主真实使用再抽）：

| 层 | 内容（通用核心，未来可抽） | Concerto 现有落点 / 适配器 |
|---|---|---|
| 知识库 | 条目/问题卡 schema、`normalizeItem` 白名单、验证记录校验、指纹/复发计算、合并/替代规则、负面缓存 TTL | `lib/concerto-knowledge-base.js`、`lib/concerto-knowledge-store.js`、`lib/concerto-knowledge-audit.js`、`lib/concerto-knowledge-blame.js` |
| 采集与升格 | `harvestAndStore` 解析/采集、候选策略与排序、幂等键、升格状态机、预算拒写判定、三问校验 | `lib/concerto-experience.js`、`lib/concerto-rules.js`、`lib/concerto-factory-rules.js`、`lib/tools-concerto-regress.js`、`lib/tools-concerto.js` |
| 本地/外部检索 | §8.4 唯一全局检索顺序（公开 KB → ADR/判据/rules 快照 → 本地私有记忆含记忆块/历史单）与同义词/降级、外部搜索权限适配、审批记录、离线降级 | 记忆块 `lib/memory-blocks.js`、`code_memory` 查询（`lib/tools-memory.js`）、docs/台账读取；外部搜索走宿主能力并先报目标与次数 |
| 验证执行 | 唯一验证执行器：实际跑命令/测试，生成不可覆盖的 `VerifyRecord`（命令、退出码、输出哈希、时间、环境、commit、执行器标记）写入审计；拒绝调用方自带 `verify` | 拟新增执行器适配器（模块名由实现单定）；`normalizeItem` 只接受记录引用 `verifyRefs` |
| 判据执行/合并闸 | 判据定义契约、负例重放、真闸验收、写域覆盖、可信 `rulesRoot` 与被测 `diffRoot` 隔离、保护核心清单 | `lib/constraint-defs*.js`、`lib/constraint-engine.js`、`lib/constraint-cli.mjs`、`lib/constraint-load.js`、`lib/concerto-constraints.js`、`lib/concerto-gate-policy.js`、`lib/concerto-gates-merge.js` |
| 提示词注入 | 规则块渲染与预算、会话冻结快照、尾部动态提醒、data-only 渲染 | `lib/preset.js`、`lib/concerto-rules.js` 的渲染/预算函数 |
| 台账/审阅 | issue 建单/幂等绑定、审校轮次计数、skip 留痕与过期、合并/关闭写回、指标事件 | `lib/tools-concerto.js`、`lib/concerto-store.js`、审校/合并闸（`lib/concerto-gates-merge.js`） |
| 存储/锁 | 原子写、跨进程锁、主/副本根解析、单写者 | `lib/fs-lock.js`、`lib/concerto-workspace.js`、`lib/concerto-knowledge-store.js` |

边界规则：适配器只做 IO 与宿主策略翻译；纯函数不碰文件系统/网络（可测试、可断言）。副本写操作先解析主工作区根（X2）。外部搜索与联网必须经权限适配器，不直接发请求。仓库级公开知识库（`docs/knowledge/` 一条目一文件、`docs/ADR` 引用）的读写与查询顺序见 §8，与本地私有记忆分开适配。

## 7. 扩展隐患审查（H / M / X / E）

| 编号 | 隐患 | 机制收口（根源） | 可断言验收 |
|---|---|---|---|
| H1 | 升格候选对缺失 blame 宽容：`invalidBlame` 读回无 `blame`，`undefined` 通过排除 | 正向白名单：只有 `blame.role ∈ {implementer, reviewer, ...}` 且 `invalidBlame` 为空才进候选；`invalidBlame`/`implied` 标「待归因」，候选显式排除 | 构造 `invalidBlame` 条目 → 不进 `promotionCandidates`；显式归因后字段消失才进入 |
| H2 | recurrence 只认裸 issue 号：跨仓库各自 `#5` 被当同事故，同因跨仓 `#5/#7` 合不上；展示用 `source[]` 裁剪后无法判断旧来源是否已计 | 复发键 = `(repoKey, issueId)` 复合键或 `fingerprint`；issue 只作来源；跨仓同因需显式 `sameCause` 标记；来源去重键集合持久化（事件流 `source_seen` / 等价索引），展示用 `source[]` 裁剪不影响计数 | 两仓 `#5` 不累计；同仓两 issue 累计；显式同因跨仓合并后计数正确；裁剪 `source[]`、重复写入或重放后 distinct 计数不变 |
| H3 | knowledge 写锁只进程内队列，跨进程整文件覆盖丢 `source`/复发计数 | 复用跨进程文件锁（`fs-lock`）；写前校验版本/大小；或 append-only 事件流派生计数 | 两进程并发写各加 10 条 → 最终 20 条且计数不丢（新进程边界测试） |
| H4 | `@gate` 写者自填，weakGate/invalidGate 只报告不回流，可自行消音 | 归宿由验证派生（夹具真跑判据确实变红）；weakGate 自动降回 `nongate` 并保持候选；弱闸生成「把闸变硬」候选；写者自填只作线索 | 自填无效 gate → 状态仍为候选且 `weakGate` 自动降级；真闸验证后状态才变 `gate` |
| H5 | `archiveStale` 免死看 recurrence/bumpUsed 而非验证通过 | 引入独立 `lastVerifiedAt`（复现测试/应用成功写入）；`stale` 只看验证时间（与 `reviewAfter`）；高复发未验证进「待验证」队列 | 高复发但 90 天未验证的条目转 stale/待验证；刚验证的复发条目保留 |
| H6 | 最小验证没有数据结构，且调用方自带 `verify` 可冒充已跑 | 问题卡 schema：`status: draft/verified/stale`；唯一验证执行器实际跑命令/测试并写不可覆盖的 `VerifyRecord{id, command|testId, exitCode, outputHash, at, env, commit, runner}`，知识条目只存 `verifyRefs`；调用方自带 `verify` 被拒或剥离（`UNTRUSTED_VERIFY`）；`draft` 默认不召回/不进候选 | 无执行器记录的条目不能标 verified、不召回；调用方自带/伪造 verify 的写入被拒或被剥离；执行器记录含退出码/输出哈希/时间/环境/执行器标记并可审计重放 |
| H7 | promote 断点叠加：无幂等、无 `## 怎么做`、写域写死 | 由条目生成 `## 怎么做`；按 `repos` 定位仓库写域，定位失败 `UNSUPPORTED_SCOPE`；条目写 `promotion{issueId, at, state}`；二次 promote 返回 `ALREADY_PROMOTED`（`--force` 例外） | 二次 promote 只存在一张单；body 含 `## 怎么做` 且可过 `BODY_NO_PLAN`；跨仓定位正确 |
| H8 | 文本相似≠同因，Jaccard/中文分词不稳 | 指纹为一等字段，复发按指纹；文本相似只作展示/合并建议，需显式确认并保留双方 source | 同义不同指纹不自动合并；确认合并后来源保留；指纹相同自动计复发 |
| M1 | 词法零命中被当「本地不存在」 | 返回 `degraded: 'no-index-coverage'` 并建议标签/同义词；先按 issue/路径/标签确定性查询，再词法 | 空结果带 degraded 与建议；确定性查询命中时不走词法误判 |
| M2 | 负结果无对象/TTL/范围 | `negative` 条目 `{query, scope, indexVersion, expiresAt, evidence}`；查询前查负结果返回已排除；过期自动复验；新验证证据自动作废 | 未过期负结果命中返回已排除+证据；过期后重新检索；新证据使负结果失效 |
| M3 | 同一事实散落 knowledge/问题卡/memory preview/docs/rules，且 `.Concerto` 被 gitignore | 层次 canonical（§8.1）：repo scope 事实/决策 `docs/ADR`、问题卡 `docs/knowledge/` 为 canonical；`.Concerto` 只存私有草稿/local-scope 结论与 repo 条目的 `id+hash` 只读投影，不得复制 repo verified；同 id 冲突以 repo 层为准、本地标 stale；同类同文两处报警 | 不同位置同文出现报警；删除投影后可重建；git 可追踪 canonical；本地与 repo 同 id 冲突时读取与召回取 repo 且本地标冲突 |
| M4 | 会话预览落仓库目录含凭证/内部路径/跨项目内容 | preview 做敏感模式检测（redacted/拒入库）；共享要 `shareable: true`；查询按角色 scope 过滤 | 含 token/密钥样本的 preview 被 redact 或拒；未标 shareable 跨项目查询不可见 |
| M5 | 召回历史文本被当指令/旧规则复活 | 渲染标 `sourceKind + authority: data-only`；规则只读当前 rules 快照；web 来源需本地复现才 verified | 历史条目中以指令句书写的文本不改变执行；旧规则不入当前注入 |
| X1 | 动态规则/提醒打穿 system 前缀缓存 | 会话开始冻结注入快照（rules/knowledge 版本 hash），会话中新增走尾部提醒，新会话才换 | 同一会话多轮 `prompt.section` 文本 hash 不变；新会话 hash 变化 |
| X2 | worktree 里写的知识落副本 `.Concerto` 不回流、多副本分歧 | 私有知识/规则写操作固定解析主工作区根；副本只读快照；结算钩子按 id/指纹幂等合并回主库；repo 公开层发经 worktree PR，合并后主库只更新只读投影、不反向覆盖 repo KB | 副本私有写入落主库；两个副本并发结算不重复、不丢；本地投影不覆盖 repo KB |
| X3 | 判据自指闸：worker 同单改弱判据引擎/删挡住自己的判据/用副本判据自降级 | 受保护核心清单（判据引擎/gate-policy/合并闸/锁）；改它们强制人类审校或双人审；删/弱化已有判据单独阻断并有负例测试；合并闸保留隔离：`rulesRoot=合并目标/主仓` 加载判据与规则（`runConstraintGate` 传 `rulesRoot: dir`、`constraint-cli` 按 `rulesRoot` 加载），被测 `diffRoot=issue.worktree`，副本内改判据/规则不生效；审计与合并用同一可信 `rulesRoot` | 改核心或删判据的 diff 被阻断并给出交人路径；副本里放宽/删除判据的 diff 仍按主仓 `rulesRoot` 判红；测试覆盖该阻断与规则根隔离 |
| X4 | factory 规则只增不减挤干预算，`ensureFactoryRules` 到顶静默 break | factory 规则纳入预算测试并带 `reviewAfter`；到顶返回 `skipped: 'budget'`，不静默；`disabledFactoryRules` 记删除 | 预算满时 ensure 返回 skipped 且回执可见；删除的 factory 不复活 |
| X5 | 预算满拒写造成教训黑洞 | 拒写时落知识条目/问题卡 `blockedReason: 'auto-budget'` 进候选；候选数量上限 + 过期 | 满额写入后知识条目存在且进候选；候选超过上限时旧候选过期 |
| X6 | 审校轮次上限与指标只是提示词口号，报告文本可被少写博弈 | 台账记 `reviewRounds` 字段；第 2 轮返工后仍 FAIL 转 `TRIAGING` 自动唤醒主管分流（每单最多 2 次，再失败自动 `PARKED`，§5.1）；指标只从台账字段/判据命中计算 | 第 2 轮后 FAIL 转 `TRIAGING` 并唤醒主管；第 2 次 triage 后仍失败自动 `PARKED`；指标重算与台账一致 |
| E1 | 升格后原条目状态无迁移，候选长期噪声 | promote 写回状态；合并钩子迁 `@gate`/`promoted`；候选默认排除已处理 | 升格完成后条目不再出现在候选；状态可查 |
| E2 | 多宿主/多仓前未定 canonical 层级 | 仓库级 = 版本化公开知识/判据/规则（repo canonical）；工作区/会话级 = 本机私有（草稿/缓存/仅本地 scope 结论，非公开 canonical）；安装级 = 出厂偏好；写入声明 `level`，检索按 level 过滤 | 检索只返回当前 level 及允许继承项；写入缺 level 被拒或取默认；本地 scope 条目不得伪装 repo 级 |
| E3 | 环境范围无 schema 跨环境误用 | `env` 结构化（os/版本/权限/网络可达性）；召回按当前 env 匹配过滤/降级并 warning | 不匹配 env 的条目被降级并显示 warning；env 字段缺失不冒充匹配 |
| E4 | 改进系统复利增长无退出点 | 三个硬预算：注入字符 / 单次派单知识条数字节 / 候选列表上限；定期审计只出「可删清单」交人挑，不自动滚动归档 | 超预算拒写/截断并给候选；审计产出只读清单，不自动删 |
| E5 | 语义判断冒充闸 | 明确暂不机器化：语义判断留人审；机器只检三问是否填写、事故样本是否存在、判据在夹具上是否真红、环境字段齐全、轮次/数量/字符等确定性计数 | 新增判据无「语义判定」依赖；评审清单含 E5；确定性检查各有测试 |

**落地优先级**（最小顺序）：先 H1/H2/H3/H4；再 H6/H7/E1；X1/X2/X3 与写回/注入改造同单；其余按真实使用数据推进，E5 保持人审。

### 7.1 其他遗留与未来演化隐患

- **错误知识污染**：错误结论一旦入库会被反复召回。收口：`verify` 记录 + `trust` 分级 + `failures` 计数 + `reviewAfter` + `supersedes` 替换（不覆盖删除）；多次失败命中的条目自动降级待复核；注入时带来源与验证时间。
- **旧方案照抄**：环境变了旧解法仍被照搬（版本/运行库/沙箱差异）。收口：`env` 结构化匹配、`lastVerifiedAt` 过期、版本/环境范围变更即降为 stale；召回展示「验证于哪套环境」。
- **伪复发 / 语义归并**：同义改写被算成多次复发，或过度归并吞掉差异。收口：复发只按 `fingerprint` + `(repoKey, issueId)`；文本相似只作建议、需人工确认；保留 `source` 与拆分能力（H2/H8）。
- **假闸与根不一致**：`weakGate` 只信 level、`auditKnowledge` 与合并闸的可信规则源未对齐，或判据根本不触发。收口：负例真实重放、审计与合并共用可信 `rulesRoot`（合并目标/主仓）且与 `diffRoot`（worktree）隔离、写域覆盖测试、受保护核心清单（§3.3、H4、X3）。
- **写域覆盖不足**：hook/CI/script/`package.json` scripts 等失败面不在判据写域内导致闸不触发。收口：闸声明 `writeScope` 并以越界样本断言会触发（§3.3、X3）。
- **幂等与状态**：promote、写回、事件重放、缓存重建、来源裁剪要可重复执行不产生重复单/重复计数。收口：幂等键 + 状态机 + 事件唯一 id（`source_seen` 按 `sourceKey` 幂等）+ 持久去重键集 + 写前版本校验（§3.1、§3.4、§3.5、E1）。
- **迁移 lastCheck / live / 并发 / 锁**：`open.json` 的 `lastCheck`、`live.json` 缓存与知识/规则多进程写入会互相覆盖或把缓存当真相。收口：`live.json` 标记派生缓存可重建；跨进程锁（`fs-lock`）+ 原子写 + 写前版本校验；迁移先 dry-run 并备份；批量归档入口单独设计并留痕（不再依赖人工面板 token 的单条清理）。
- **元数据变官僚**：`owner`/`reviewAfter`/三问变强制填空。收口：字段默认值、只对人工新增/升格强制填写、过期只提醒不自动删、复核清单有上限（§5）。
- **factory 轮转**：出厂规则到顶后静默停止补种或删除后复活。收口：`ensureFactoryRules` 返回 `skipped: 'budget'`、`disabledFactoryRules` 按身份记录、factory 计入 `MAX_RULES` 总量但不参与自动轮转/归档且不占 `AUTO_BUDGET_CHARS`（§10 裁定 3、X4）。
- **审校疲劳 / 无限重派**：同一问题反复打回，审校与实现互相耗轮次。收口：台账 `reviewRounds` 计数、第 2 轮返工后仍 FAIL 转 `TRIAGING` 自动唤醒主管分流（最多 2 次，再失败自动 `PARKED`）、随轮次带「未解决发现」清单（X6、§5.1）。
- **通知重复**：同一教训/待办/提醒被多个入口重复生成（open item、live 缓存、会话提醒）。收口：统一读模型 + 幂等 key（指纹/事件 id），同一会话只提醒一次，派生缓存不进真相。
- **跨仓库 / 跨项目范围**：知识、复发计数、共享与 canonical 位置跨仓库时口径不一。收口：`level` + `scope` 过滤、`(repoKey, issueId)` 或指纹计数、显式 `sameCause`、`shareable` 与角色过滤（H2/E2/M3）。
- **提示词前缀缓存**：动态规则/知识注入打穿 system 前缀缓存。收口：会话开始冻结快照、会话中走尾部提醒、渲染 hash 测试（X1）。
- **联网权限 / 离线降级**：外部搜索未经许可发起或离线时卡死。收口：外部适配器先报次数与目标并等许可、离线降级并标 `degraded`、外部源本地复现后才 verified。
- **指标游戏**：指标从报告文本自报，或为好看压问题不报。收口：只取少量结果指标（规则净增、注入字符、闸命中/误杀、缺陷逃逸、返工轮次），从台账字段/判据命中计算，缺字段标 unknown（§5、X6）。
- **自我修改安全边界与回滚**：Agent 可以改规则/知识/判据，存在改弱闸自保、删挡住自己的判据、写坏主库的风险。收口：受保护核心清单（判据引擎、`gate-policy`、合并闸、锁）改动强制人类审校或双人审（X3）；合并闸固定从可信 `rulesRoot`（合并目标/主仓）加载判据/规则、被测 `diffRoot`（worktree）不得参与规则加载；规则/知识/判据写入前原子快照，保留上一版本与回滚入口（`rules.archive.json`、事件日志可重放）；副本写操作解析主工作区根（X2）；主库损坏时安全模式回退到上一快照并报警，不自动覆盖。
- **未来演化风险**：
  - 第二宿主出现前不抽包，但契约要避免绑定 Concerto 路径/渲染细节（§6 纯函数边界）；
  - 候选面/自动 promote 上线后可能出现「为刷升格而改文本」——以指纹与事故样本为准，指标只看结果；
  - 工作区级缓存（`live.json`、知识缓存）与仓库级 canonical 双写可能分叉——以 canonical 为真源，缓存只派生；
  - 多 worker 并发改判据/知识：锁 + 幂等键 + 单写者，冲突留现场交人，不自动合并；
  - 外部搜索放开后带来注入/过时来源风险：外部内容只当数据，标 `unverified`，本地复现后才写入 verified；
  - 审校上限/预算阈值长期可能变成新的官僚瓶颈：阈值来自配置与数据，定期审计交人调整，不写死成新的硬编码规则。

## 8. 协作模式公开知识库（仓库共享层）

**口径**：「公开」指**仓库协作者可见**的知识层——随 git 版本化、经 PR 审校与合并进入 main、所有协作成员和工作树同步可见；不一定是匿名互联网公开。它与工作区本地私有记忆是两层不同的东西，不能混成一个目录。

### 8.1 三层真相与边界

| 层 | 位置与形态 | 谁能看 | 内容 | 是否进 git |
|---|---|---|---|---|
| 安装级出厂偏好 | 插件随包资源（`assets/default-rules.json`，由 `ensureFactoryRules` 补种） | 所有安装该插件的项目（默认偏好） | 跨项目成立的出厂规则/默认偏好，不是具体项目知识 | 是（随包） |
| 仓库级公开知识库 | 仓库内 `docs/knowledge/`（建议目录，尚未建立），一条目一文件；`docs/ADR`（建议目录）承载事实/决策全文 | 仓库协作者、所有 worktree（读当前树快照）、PR 审校者 | 已验证的问题卡、事实引用、偏好、决策；不含私有会话内容 | 是（走现有 PR 合并链） |
| 工作区/会话级私有记忆 | `.Concerto/` 内（memory、events、knowledge 缓存、会话预览等，gitignored） | 本机当前用户/会话 | 草稿、原始会话、检索预览、未验证采集、本地缓存投影；以及**仅本环境/会话 scope 的本地 verified 条目**（`level=workspace/session`、`shareable=false`、`scope` 限本环境/会话），后者只对本地 scope 成立，不是公开层 canonical | 否，**绝不直接公开** |

- 层次 canonical：**repo scope 的事实/决策以 `docs/ADR` 为 canonical**，公开知识库条目只存 `ADR id + hash` 引用，不复制全文；**repo scope 的问题卡以 `docs/knowledge/` 为 canonical**；**workspace/session scope 的私有结论以本机 `.Concerto/` 为 canonical**，但只对该本地 scope 成立（`scope` 不得伪装 repo 级，跨项目/跨会话查询默认不可见，也不自动成为公开层条目）。
- 发布、版本与冲突：本地 `draft` 经 §8.3 的 PR 合并进 `docs/knowledge/` 后，repo 条目成为同 id 的 canonical，本地记录转为只读 `id + hash` 投影（不再保留第二份 verified 真相）；本地对 repo 条目只能改投影/提 PR，不能反向覆盖。repo scope 的版本以 repo 层的 `id + hash` 为准；读取时同 id 若本地投影 hash 与 repo 不一致 → 以 repo 为准，本地标 `conflict/stale` 并停止以其召回；本地先发现新证据时先在本地标 draft/待复核，PR 合并后再刷新投影。退役：repo 条目的退役/过期只经 PR 修改 repo canonical（合并后投影同步）；本地私有条目的退役可在本地完成并留理由，不自动影响 repo。
- `.Concerto` 内的 repo 投影/索引只作派生数据，可重建，不能反向覆盖仓库公开知识库；本地 scope 私有条目与它们分开标记（`level=workspace/session`、`scope` 限定），不会被当作 repo 条目召回；worktree 读当前树快照。
- 「公开」先按仓库可见性判断：private 仓库的公开层也只对协作者可见；仓库从 private 改为 public 前必须审计知识库内容（脱敏、内部地址、私有会话引用）。

### 8.2 存放：git 原生，一条目一文件

- 不新增服务/数据库，用 git 原生文件；建议在 `docs/knowledge/` 下**一条目一个文件**（如带稳定 id 的文件名），id 稳定不复用；避免把所有条目塞进一个大 JSON/大索引导致高冲突。
- 一条目字段（轻量 schema，供 CI 校验）：

| 字段 | 说明 |
|---|---|
| `id` | 稳定 id；repo 层是此 id 的 canonical，本地私有层对同 id 只保留 `id+hash` 只读投影（同 id 冲突以 repo 为准） |
| `type` | `problem` / `fact` / `preference` / `decision`（不变量不在此列，落判据/测试） |
| `status` | 公开层仅允许 `draft` / `verified` / `stale`（只有 verified 进入默认召回）；§3.1 的 `promoted`/`retired` 仅私有层，`invariant` 不发布到公开层；公开条目退役经 PR 删除或改为 `stale` 并写明理由 |
| `title` | 标题/一句话结论 |
| `symptoms` | 错误码、关键词、症状描述（供检索与指纹匹配） |
| `scope` | 与 §3.1 同一形态 `{repos[], folders[], roles[], env}`；公开层只允许 repo 级：`repos` 非空且含本仓库，`roles` 留空，检索按仓库/路径/env 过滤 |
| `cause` | 根因 |
| `solution` | 解法（含适用条件/不适用条件） |
| `verifyRefs` | 验证记录引用列表（`VerifyRecord` id / CI run）；条目只存引用不存 `verify` 结果字段，`status=verified` 须由执行器/CI 生成的记录支持，调用方自带 `verify` 被拒/剥离（见 §3.1） |
| `sourceIssues` / `PR` / `commits` | 来源 issue、PR、提交 |
| `tags` / `owner` | 标签与负责人 |
| `createdAt` / `updatedAt` / `lastVerifiedAt` / `reviewAfter` | 生命周期时间 |
| `shareable` | 是否允许跨仓/共享读取；默认 `false`，公开仍需脱敏检查 |

- 索引由工具从文件生成（确定性、可重建），**不手写、不提交冲突的大索引**；检索可按文件名/标签/目录浏览。
- 事实引用条目保留 `docs/ADR` 的 id 与内容 hash；ADR 变更导致 hash 不匹配时条目判 stale 并提示复核。

### 8.3 写入路径：先本地 draft，验证后经现有 PR 链发布

1. 本地采集/问题卡先落 `.Concerto` 私有层（`level=workspace/session`；repo scope 待发布时为 `draft`，不进召回/候选；仅本地 scope 结论才可在本地转 verified，且不自动成为公开层）。
2. 最小验证：由唯一验证执行器执行测试/命令并写不可覆盖的 `VerifyRecord`（命令/testId、退出码、输出哈希、commit、时间、环境、执行器标记）；调用方自带 `verify` 被拒/剥离。外部网页来源先 `draft`，本地复现并由执行器记录后才转 `verified`。
3. `verified` 后发布：在 **worktree** 里新增/修改 `docs/knowledge/<id>.md`（通过现有 `code_op` 建副本、审校、PR、合并链；可加 `kb` 标签与轻量 schema 校验，**不新增管理角色或审批层**）。合并后 repo 层成为同 id 的 canonical，本地副本改为只读 `id+hash` 投影（不再保留第二份 verified）；发布/冲突处理按 §8.1。
4. 失败/负结果也可存：带 `scope` 与 `expiresAt` 的负条目（同 §3.1 的 `negative`），到期复验或自动失效。
5. 合并后大家 `pull` 即得；worktree 读当前树快照。本地缓存不反向覆盖仓库 KB；若本地发现 KB 条目错误，经 PR 修正条目并回写证据，不直接改缓存。本地 scope 的 verified 结论不会自动出现在公开层，要共享必须走本发布链转为 repo canonical。
6. 不追求自动灌库：先手动/半自动从已验证经验导出（人挑候选，工具生成文件，PR 审校）。

### 8.4 统一检索顺序与降级（全文唯一口径）

`code_memory` / knowledge 查询（含 §4.2 闭环 B 的「本地优先」）统一按以下顺序，不允许各章节各自定序：

1. **当前仓库 `verified` 公开知识库**（`docs/knowledge/`，repo 同仓、`scope/env` 匹配、`commit`/来源可见）。查询前先检查未过期 `negative` 条目，命中直接返回「已排除」与证据；先按 `fingerprint`/issue/路径/标签做确定性查询，再做词法检索。
2. **仓库内 canonical 事实与约束**：`docs/ADR`（只按 `id+hash` 引用，hash 不匹配即 stale）→ 判据/测试清单 → 当前 rules 快照（rules 只作约束，不承载事实）。
3. **本地私有记忆**（`.Concerto/`，按 `level/scope` 过滤）：本环境 scope 的私有 verified 结论、草稿（默认不召回，显式请求才展示并标 `draft`）、记忆块（`code_memory query` 的 events/preview/原始回取）、历史单/台账报告。公开层未命中或 `scope/env` 不匹配时回退到本层，不得把本地结论当作 repo 级已验证。
4. **未命中与降级**：逐层回退后仍无 `verified` 命中才输出 `degraded: 'no-index-coverage'` 或 `env-mismatch`/`stale` 警告与同义词/标签建议，不把零命中当「不存在」。`draft` 默认过滤；`stale` 或 `scope/env` 不匹配的条目不作为有效命中，只作带 warning 的候选（需显式查看），并回写 `failures++`/过期证据；错误命中回写证据（`failures++`、`lastVerifiedAt`、负条目）。
5. **跨仓与外部**：跨仓库读取必须显式指定仓库（`repos` 参数），不隐式联网、不隐式跨项目读取共享层；外部搜索仅在本流程判定本地不足且权限允许后进入（先报次数与目标等许可，离线降级；外部来源本地复现前 `unverified`）。

### 8.5 隐私/权限

- 默认只从仓库协作者可见层读；`shareable: true` 且通过脱敏扫描（token/密钥/内网地址/个人路径/会话原文）后才允许进入公开层。
- 仓库 KB 公开的是**协作知识**（问题—原因—解法—验证—决策），不是私有会话日志、个人路径或内部凭证。
- private → public 仓库切换前做知识库审计（脱敏、外部链接、来源许可），审计结果随 PR 审查留痕。
- 敏感信息检测（模式匹配）默认拦截，人工覆盖必须留理由与责任人（同 M4）。

### 8.6 治理与反官僚

- schema 校验、链接/引用检查（ADR hash、issue/PR 存在性）、脱敏检查由 CI/机器做；语义内容复用现有审校，**不新增角色**。
- `reviewAfter`/`lastVerifiedAt` 过期只提醒/降级为 stale，不静默删除；合并冲突按 git 解决，一条目一文件降低冲突。
- 先手动/半自动导出已验证经验；自动灌库留到有真实使用数据后再评估。
- 验收：一条目一文件的 schema 校验必须能拒非法类型、缺执行器 `VerifyRecord` 的 `verified` 与调用方自带 `verify` 的写入；脱敏检查必须能拦住含 token 的样本；查询顺序与跨仓显式指定可断言；同 id 本地投影与 repo 冲突时取 repo 并标 stale/conflict；合并冲突以文件级冲突呈现。

## 9. 实施顺序与验收

每步都以「小改、可回滚、先测试后接线」为原则；每步均可单独成单，不同时铺开。

### 步骤 1：清理旧债（规则层、待办、缓存）

- 改动面：合并重复规则对（保留一条、另一条退役进 `rules.archive.json` 留理由）；统一自动规则生产者为一条共享路径（`harvestAndStore` 与 `backfillAutoBudget` 收敛）；被预算拒写的教训改落 `blockedReason: 'auto-budget'` 候选队列，不再开逐条 open item；给 32 条 `rule-budget:*` 做一次性批量归档（需面板 token 的操作由人确认执行，Agent 只准备清单与理由）；`live.json` 标记为派生缓存。
- 验收要点：规则层自动规则 ≤ 预算；重复对只剩一条且有归档记录；open.json 里 32 条待办有明确去向（归档到 `open-archive.json` 且留理由，或逐条验证关闭）；没有新的逐条 `rule-budget` 待办产生；缓存可重建。
- 已知风险：运行台账是人工可改文件，清理动作不可从代码重放，需先备份；批量归档误删未处理项；两个生产者的去重/scope 规则要一致，否则同一教训重复进库。

### 步骤 2：修升格地基（H1/H2/H3/H4/H7/E1 + 原断点）

- 改动面：候选过滤改正向白名单并排除 `invalidBlame`；复发按 `fingerprint` + 来源去重键集合（`sourceKey=(repoKey,issueId)`，事件流/持久索引保全 distinct，展示用 `source[]` 有界化）；`knowledge-store` 用跨进程锁并补并发/重放测试；`promoteAction` 生成 `## 怎么做`、按 `repos` 定写域（定位失败 `UNSUPPORTED_SCOPE`）、写 `promotion` 状态、幂等返回 `ALREADY_PROMOTED`；`weakGate` 改为负例重放并通过可信 `rulesRoot`（合并目标/主仓）加载、与 worktree `diffRoot` 隔离；候选读模型固定可见；`archiveStale` 改看 `lastVerifiedAt`。
- 验收要点：重复 `promote` 只建一张单且 body 可过 `BODY_NO_PLAN`；`invalidBlame` 不进候选；两仓 `#5` 不累计、同仓两 issue 累计；裁剪 `source[]`、重复写入、事件重放后 distinct 计数不变；并发写跨进程测试通过；弱闸自动降回 `nongate`；审计与合并闸用同一可信 `rulesRoot`，副本内改判据/规则不生效；`archiveStale` 的免死不覆盖未验证条目；候选在固定查询面可见。
- 已知风险：对齐 `auditKnowledge` 与合并闸的可信 `rulesRoot` 会影响所有调用方，但**不得把可信 `rulesRoot` 与 worktree `diffRoot` 合成一个根**（会破坏自证隔离）；指纹与来源去重键集迁移要兼容旧 `source[]`，旧数据若已被裁剪需标 `recurrenceLowerBound`/待复核，不能伪造完整计数；幂等键与事件 id 的 hash 口径一旦上线需稳定，变更要有迁移策略。

### 步骤 3：规则入口与元数据（三问、预算、factory、注入快照）

- 改动面：`addRule` 增加 `answers/owner/reviewAfter` 最小元数据与三问必填；满额拒写不静默滚动，拒写回执列候选；自动规则不再因满额触发归档；被拒教训进 `blockedReason: 'auto-budget'`；`ensureFactoryRules` 到顶返回 `skipped: 'budget'`；`disabledFactoryRules` 身份语义保持；规则渲染冻结会话快照（X1）、data-only（M5）；手工 `@gate` 只作待升格线索，不派生 `constraint`、不阻塞合并（§10 裁定 1）。
- 验收要点：三问缺项拒写；预算满时规则数不变且回执含建议删项与候选；factory 到顶不静默；删 factory 不复活；同会话系统段 hash 不变、新会话更新；手工 `@gate` 不再产生无法阻挡的「假已落闸」状态。
- 已知风险：给既有 18 条规则补元数据若强制回填会变成一次官僚工程——允许默认值/复核清单而不是硬补全；冻结快照会增加「同会话看不到新规则」的预期偏差，需在提醒里写清楚；手工 `@gate` 收紧影响旧习惯。

### 步骤 4：问题解决闭环与检索写回（H5/H6/H8/M1–M5/X2/E3/E4）

- 改动面：知识 schema 增加 `kind/status/problem/verifyRefs/fingerprint/env/feedback/promotion/reviewAfter` 等字段并接入 `normalizeItem` 白名单；`source[]` 有界化但来源去重键集持久保留（distinct 计数不从展示数组推导）；实现唯一验证执行器（verify-runner）与不可覆盖的 `VerifyRecord` 审计写入，条目只存 `verifyRefs`、调用方自带 `verify` 被拒/剥离，`draft` 不召回；本地检索按 §8.4 唯一全局顺序并输出 `degraded`/同义词建议；负结果缓存 TTL；外部搜索权限适配器（先报次数与目标，离线降级）；公开知识库（`docs/knowledge/` 一条目一文件 + `docs/ADR` 引用）与 id+hash 引用及层次 canonical 冲突规则（M3、§8）；preview 敏感信息 redact；写操作解析主工作区根（X2）；知识注入的三项硬预算与「可删清单」审计（E4）。
- 验收要点：闭环 B 全链路在一个临时工作区跑通（本地命中 → 外部未授权不联网 → 最小验证 → 写回 → 命中/失败反馈 → 过期/stale）；无执行器 VerifyRecord 的条目不召回、调用方自带 verify 被拒或剥离；负结果命中返回已排除与证据、过期后复验；含密钥的 preview 被 redact；副本写入落主库且并发幂等；知识字节/条数/候选上限生效；公开知识库走 `docs/knowledge/` 一条目一文件 + schema/脱敏校验 + 现有 PR 合并链发布，`docs/ADR` 只存引用与 hash，读取按 §8.4「仓库公开层 → docs/ADR/判据/rules → 本地私有记忆（含记忆块/历史单）」统一顺序与回退，跨仓需显式指定；同 id 本地投影与 repo 冲突时取 repo 并标冲突/stale。
- 已知风险：`docs/knowledge/` 与 ADR 目录的命名、历史条目迁移与回滚需先确认（迁移先 dry-run 并备份）；外部搜索会引入网络与合规边界，必须记录审批；schema 迁移要兼容旧字段与旧读取方（`tools-memory.js`、注入路径）；敏感检测可能把正常内部路径误判为敏感，需提供人工覆盖且留痕；验证执行器必须唯一且记录不可被调用方覆盖，否则「伪验证」防线失效。

### 步骤 5：测试与文档收尾（含 X3/X6/E5 与文档闸）

- 改动面：单元测试覆盖纯函数（schema、指纹/复发、候选过滤、幂等键、预算计算、负面 TTL、升格状态机）；真实进程边界测试（判据负例重放、hook、并发写、跨进程锁）；文档/行号判据测试（`doc-line-ref-basis`、`doc-line-ref-targets`、changelog 碎片）；受保护核心清单与审校轮次/指标台账字段（X3/X6）；更新 `docs/memory-architecture.md`、`docs/collaboration.md`、`docs/self-maintaining-core-design.md` 的引用关系（不复制正文）。
- 验收要点：`npm test` 绿；`node scripts/self-check-constraints.mjs` 绿；相关文档的基准 banner 与引用通过判据测试；每个闸都有负例重放测试（负例不红则测试红）；审校轮次超限转 `TRIAGING`、四种 triage 动作与 2 次上限、skip 过期行为有测试；无「语义判据」实现。
- 已知风险：全量测试在受限沙箱可能遇到 spawn 隔离限制，需按仓内既有 `--test-isolation=none` 或直跑测试文件的方式验证（真实新进程边界）；文档更新可能触发行号基准重取；测试面扩大拖慢合并，需要把新测试保持在必要最小集。

## 10. 已裁定决策（2026-12-20）

用户已于 2026-12-20 拍板以下六项，作为实现单的定稿依据：

1. **人工 `rule add @gate:<id>`（选 A）**：拒绝用人工规则冒充机器闸；`@gate` 只作为待升格线索，不派生 `constraint`、不阻塞合并。规则层不再承载「已落闸」的声明。
2. **复发候选（选 A）**：达到阈值只暴露有界候选列表（数量上限 + 确定性排序 + 统一读模型，见 §4.1 第 3 步），由 lead/人按节奏 `promote`；不自动建升格单。
3. **factory 规则与预算**：factory 规则计入 `MAX_RULES` 总量，但不参与自动轮转/自动归档，只能显式删除；`AUTO_BUDGET_CHARS` 只计自动规则字符（factory 不占自动字符配额）；整体注入仍受 `SECTION_MAX_CHARS` 约束；到顶时 `ensureFactoryRules` 返回 `skipped: 'budget'` 而非静默 break。
4. **闸类型与验收**：`diff` / `hook` / `pure-test` 三类闸都必须有负例夹具 + 至少一个回归测试（修复样本通过）才允许接合并闸，纯测试类不放宽；不满足者只能作为 WARN 观察项、不得参与阻断。
5. **审校轮次上限**：默认 2 轮因审校 FAIL 触发的返工；第 2 轮返工后仍 FAIL 时，issue 转 `TRIAGING` 并自动唤醒主管分流，不等待人工、不阻塞其他单。主管只能选：继续（把 FAIL 发现逐条改写成具体修订计划并重置轮次）/ 拆单（最多 3 个更窄子单，父单关闭或挂起留链接）/ 改范围（改写任务书或写域后重派并清零）/ 搁置（`PARKED`，写清原因与恢复条件）。每单最多 2 次 triage，仍失败自动 `PARKED`；不新增管理角色或审批层；主管不能把 FAIL 改成 PASS；`skip` 仍需用户批准；每次决定写 `progress`/`audit`，仅 `PARKED` 或需改政策/范围时非阻塞通知用户。详见 §5.1。
6. **跨项目知识共享范围**：默认 repo 级共享；跨项目需 `shareable:true` + 用户确认 + 显式发布；本地私有 verified 不自动可见；工作区级共享索引暂不做；安装级出厂知识不自动注入项目知识库（仅按安装级规则注入）。

## 11. 附：与现有文档的关系

- 知识/记忆层的现状与落地：`docs/memory-architecture.md`、`docs/memory-blocks-design.md`、`docs/rules-injection-design.md`（规则分类与按需注入）、`docs/collaboration.md`（审校/合并闸/覆盖率口径）。
- 本设计不复制这些文档的正文，只定义「经验—知识—闸」与「先查后做」两个闭环的数据契约、状态机与验收；实现单按 §9 拆分后，各自在对应文档更新现状并引用本稿章节。
- 本文不声称任何「已实现」；实现完成后以代码与测试为准更新状态行。


## 12. 落地现状（#326，步骤 5）

- 步骤 5 的实现：审校轮次自动 triage（`lib/concerto-review-triage.js`、`lib/index-child-end.js`、`lib/tools-concerto-set.js`、`lib/ops.js`；状态 `TRIAGING`/`PARKED`）、受保护核心清单与弱化阻断（`lib/concerto-core-guard.js` + 合并闸）、skip 过期（`lib/concerto-skip-policy.js`）、结果指标（`lib/concerto-metrics.js` + `code_state`）。
- 对应测试：`test/review-triage.test.mjs`、`test/protected-core-gate.test.mjs`、`test/metrics.test.mjs`；现状口径同步在 `docs/collaboration.md` §6.5 / §14 与 `docs/memory-architecture.md` §12。
