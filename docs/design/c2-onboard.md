# C2 设计：首次使用引导 + 单会话前台页

> 行号按 main `710191a` 取（本单只改 `docs/` 与 `changelog.d/`，未改动任何被引用文件；被引用文件在该 sha 上与副本一致）。
> 关联：`docs/design-backlog.md` 的 C2 条；任务树 `tree-846eb4bf13269492` 的 `experience` / `onboard`。
> 本文只写设计：不改代码、不建前端文件。第 1 节的命令都是当前仓库里能直接粘的，错误码一律为代码里真实存在的字符串。

---

## 1. 真实前置链：从零到跑通一单

一个空目录跑到「一单被合回主干」，中间有 7 道前置（其中 3b 只在 PR 模式下才用得上）。其中 6 道是**硬**的：每道都**独立**，跳过它就会在它自己的那道闸上炸，而不是在最后一步。剩下 1 道（第 2 步 `authorize`）只决定「看不看得见」——它不给面板的仓库清单加仓，`code_op repos` 与派单按 `work=<dir>` 直接走、照样跑得通，所以它不属于「会炸」那一类（见该行失败列）。

| # | 步骤 | 验证命令（可直接粘） | 失败时看到什么 | 证据 |
|---|---|---|---|---|
| 0 | Concerto 已作为 bundle 插进 profile | `rg -n '"concerto"' ~/.dsh/profiles/<profile>/package.json` 应命中两条（`dependencies` 与 `dsh.profile.bundles`） | 工具表里没有 `code_op` / `code_merge`，全部命令「不存在」 —— 不是错误码，是能力缺席。只在 `cordis.patch.yml` 里有那条 insert **不算**已加载：它不是权威清单，能通过而插件并未加载 | `README.md:9-19`；权威口径 `README.md:284` |
| 1 | 目标目录必须是 git 仓库 | `git -C <dir> rev-parse --is-inside-work-tree` | `fatal: not a git repository (or any of the parent directories): .git`（exit 128）；经派单入口时是 `GIT_INIT_PROPOSE`（先问一次）或 `NOT_GIT_REPO` | `lib/concerto-worktree.js:1254-1275`（判定入口 `:352`） |
| 2 | 工作区要授权，面板/仓库清单才看得见它 | `code_op authorize dir=<abs>` 然后 `code_op repos` | 面板仓库列表里根本没有这个仓（不是报错，是空白），但**派单不受影响**（`work=<dir>` 直接走）；`~/.dsh/coordinate/workspaces.json` 里没有这条路径 | `lib/concerto-workspaces.js:19`；面板取清单 `lib/web-server-panel.js:110` |
| 3 | 只在要 PR 时才需要：PR 模式 + 两种 token | `code_op set prMode=true work=<repo>` 后看 `.Concerto/issues/_meta.json` 的 `"prMode"`；REST 的 PAT 用 `ls -1 .Concerto/sessions/*/github-token .Concerto/github-token 2>/dev/null`（任一条命中即「已存」，会话级优先、工作区级回退）；建 PR 用 `gh auth status` | REST 侧：面板显示「未存 token」；迁移 apply 是 `NO_TOKEN`。建 PR 侧根本不读这两个 token 文件 —— 它走本机 gh 自己的凭据 | `lib/concerto-store.js:1143`；会话级优先链 `lib/watcher-session.js:39-41` + 回退 `lib/concerto-github-config.js:76-80`；`lib/concerto-github-migrate.js:168`；`README.md:79,86` |
| 3b | 只在 prMode 下才需要：PR 的 `test` 必须是**必需检查**，否则测试闸静默消失 | `gh api repos/<owner>/<repo>/rulesets --jq '.[].id'` 取 id（本仓 `29699797`），再 `gh api repos/<owner>/<repo>/rulesets/<id> --jq '.rules[].parameters?.required_status_checks[]?.context'` 应打印 `test`；**无输出 = 没武装** | 不报错，是**闸消失**：合并回执照实写 `TEST_DELEGATED_TO_CI`（「假定 CI 会跑」，本地一行测试没跑），而 PR 上没有必需检查 → `gh pr merge --auto` 只等 required checks，可能直接合入（`docs/collaboration-review.md:35`）。ruleset 是**人工运维步骤**，插件不会替你改（`docs/github-workflow.md:58`） | `lib/concerto-gates-merge.js:1201-1220`（只认「主仓有 workflow 文件」，不假定哪条检查必需 `:1206-1207`）；ruleset 整份 PUT `docs/collaboration.md:625-640` |
| 4 | 备单/派单：body 要有 `## 怎么做`，写域要关住路径 | `code_op dispatch work=<repo> title=... body=...` 然后 `git -C <repo> worktree list` 应出现 `.Concerto/worktrees/issue-<id>` | `BODY_NO_PLAN`（缺施工单段）、`BODY_PLAN_OUT_OF_SCOPE`（点名了写域外路径）、`WORKTREE_RESIDUE`（副本路径被别的分支或空目录占着）、`TOO_MANY_GROUPS`（在飞实现者超 `MAX_GROUPS = 2`） | `lib/tools-concerto-dispatch.js:115`；`lib/tools-concerto-dispatch.js:136`；`lib/concerto-worktree.js:1155`；`lib/concerto-dispatch-send.js:218`；`lib/concerto-dispatch-decide.js:9` |
| 5 | 审校：账本里要有 `review.verdict === "PASS"` | `code_op dispatch id=<n> role=reviewer`，结算后 `code_op issues` 看该单 `review.verdict` | 直接合并会被拒 `REVIEW_REQUIRED`（不是「合并失败」，是闸没放行） | `lib/concerto-gate-policy.js:93`；`README.md:53` |
| 6 | 合并：放行判定 + 其后 **7 个判定点**按代码行序过（测试计划与覆盖率也是会拒的闸，不是旁路） | `code_merge id=<n>`（只读预演用 `action:"status"`） | 顺序里的第一个不满足者：①放行判定 审校 → 审计 → 判据 → 人工放行（`REVIEW_REQUIRED` / `AUDIT_FAILED` / `CONSTRAINT_FAILED`/`CONSTRAINT_UNVERIFIED` / `APPROVAL_REQUIRED`）→ ②`MERGE_IN_PROGRESS` → ③`COMMIT_FAILED` → ④`DIRTY_COPY` → ⑤祖先预判（`ALREADY_MERGED` / `MERGE_BASE_UNKNOWN`）→ ⑥测试闸的计划（`TEST_DELEGATED_TO_CI` / `TEST_SKIPPED` / `TEST_UNVERIFIED`）→ ⑦覆盖率 `REVIEW_PARTIAL` → ⑧`USER_DRIFT` → 合并：`merge --no-commit` 之后才在合并树上真跑测试，`TEST_FAILED` / `TEST_UNVERIFIED` 只出在这一步 | 顺序即代码行序：放行判定 `decideRelease` 在 `lib/concerto-gates-merge.js:984`、`APPROVAL_REQUIRED` 在 `:1038`；`MERGE_IN_PROGRESS` `:1074`、`COMMIT_FAILED` `:1091`、`DIRTY_COPY` `:1095`、祖先预判 `:1149`/`:1167`、测试计划 `:1201-1268`、覆盖率 `:1329-1331`、`USER_DRIFT` `:1397`；合并树里才真跑：`TEST_UNVERIFIED` `:1487`、`TEST_FAILED` `:1568-1578`、合并树无测试证据 `REVIEW_PARTIAL` `:1655-1659`、`git commit` 失败 `COMMIT_FAILED` `:1769-1774`。注释 `:1119-1121` 只覆盖「`MERGE_IN_PROGRESS` → 合并」这一段，不能当整条链的权威；判据码另见 `lib/concerto-gate-policy.js:105,116`，`TEST_SKIPPED_DOCS_ONLY` 见 `lib/concerto-gates-merge.js:1595` |

### 哪一步不能省，省了在哪一步炸

- **省第 1 步（`git init`）**：不是在合并时炸，而是在**建副本那一刻**炸（`NOT_GIT_REPO`，`lib/concerto-worktree.js:1273`）。没有副本就没有「隔离改动」这件事，后面所有闸都失去对象。
- **省第 5 步（审校）**：合并不报错也不合并，直接 `REVIEW_REQUIRED`。这不是可以「稍后补」的路径：`skipReview` 只认根会话，实现者/子会话传了会被拒。
- **省第 6 步里的 `DIRTY_COPY`**：等于把副本里**没提交**的改动当成已审内容合进去（注释明写「合并过去等于把没审过的东西合进主干」，`lib/concerto-gates-merge.js:767-769`），闸只取副本里已提交的 commit。
- **判据闸判 UNKNOWN 不等于通过**：git 跑不动就是「判不了」，一律按 `CONSTRAINT_UNVERIFIED` 拒（`lib/concerto-gates-merge.js:84`）。
- **省 CI 工作流（prMode 下）**：测试闸不会跳过，只会在**本地合并树**上跑全量 `npm test`；有 CI 工作流时才是 `TEST_DELEGATED_TO_CI`（把闸交给 PR 检查与分支保护，`lib/concerto-gates-merge.js:1201-1220`）。只改文档的单是 `TEST_SKIPPED_DOCS_ONLY`（`:1595`）。
- **有工作流但没武装必需检查（第 3b 步）**：比上一条更隐蔽 —— 闸照样写 `TEST_DELEGATED_TO_CI`，本地没跑、PR 上也没人拦，合进主干的就只有「假定 CI 会跑」。代码只认「主仓有 workflow 文件」这一个事实，不假定哪条检查必需（`lib/concerto-gates-merge.js:1206-1207`），所以这一步只能由人核对 ruleset。
- **省第 3 步的 token 不会炸在建 PR 上**：这两个 token 文件只服务 REST 侧（面板的 `hasToken`、迁移 apply 的 `NO_TOKEN`），建 PR 侧根本不读它们（见本节表的第 3 步）。真缺建 PR 的凭据是 `GH_NOT_AUTHED`（`lib/concerto-pr-create.js:625`，「gh 未登录」）。PR 侧那几个码与 token 无关，是 head / 基线 / PR 身份对不上：`REVIEW_STALE`（审校指纹不在这个 head 上）、`BASE_MISMATCH`（基线名不一致）、`NO_PR_NUMBER`、`PR_NOT_OPEN`（`lib/concerto-pr-create.js:65,85,190,204`）。

### hub（daemon）不是首次使用的前置

今天不需要为了跑第一单去起 hub：宿主依赖的 op 经 MCP/hub 面一律降级成 `HOST_DEPS_MISSING`（`lib/mcp.js:188`），而「宿主 op 转正」在 `docs/design-backlog.md` 的 A3/A4 里仍是未落地设计。首次使用的路径全部走 in-process（插件在同一进程里直接执行 op）。

---

## 2. 引导最小步骤集：向导问 ≤5 个问题

向导只问「推断不出来的那 5 个」，其余靠现场推断。每个问题都写清：推断依据 → 推断错时怎么纠正。

| # | 问用户 | 系统能先推断的依据（可机器求） | 推断 → 提问的分界 | 猜错时怎么纠正 |
|---|---|---|---|---|
| 1 | **仓库目录是哪个** | 会话 cwd（`sessionCwd()`，`lib/web-server-panel.js:64`）+ `code_op repos` 的授权清单 | 能推断出**唯一**一个已授权 git 仓 → 不问；0 个或多个 → 必须问 | `code_op authorize dir=<abs>` 补授权；`code_op unauthorize dir=<abs>` 撤 |
| 2 | **要不要连 GitHub** | `git remote -v` 里有没有 `origin`；**当前会话**的 GitHub 源是否已开 —— `loadSessionGithub`（`lib/watcher-session.js:19`）先读 `.Concerto/sessions/<rootSid>/github.json`，没有才回退工作区级 `.Concerto/github.json`；两边都要求 `enabled` 与 `repo` 同时为真（规范化时 `enabled: input.enabled === true && !!parsed`，`lib/concerto-github-config.js:103`），面板读的是同一条链（对外输出 `githubPublic`，`:184-187`） | 有 origin **且** 被显式要求提 PR → 才建议开 prMode；只有 remote 不等于要 PR | `code_op set prMode=false`（不带 id）回本地合并；`/concerto-watch github off` 断开源 |
| 3 | **token 存不存** | **当前会话**是否已存 PAT —— `loadSessionToken` 先读 `.Concerto/sessions/<rootSid>/github-token`，没有才回退工作区级 `.Concerto/github-token`，任一存在即面板上的 `hasToken`（`lib/watcher-session.js:39-41`；回退链 `lib/concerto-github-config.js:76-80`；面板 `lib/web-server-panel.js:122-124`，两个 loader 在 `:122-123`、`hasToken` 在 `:124`；`README.md:79`） | 已存在 → 不问，只显示「已存」；不存在且第 2 问答「要连」 → 问一次 | `/concerto-watch token off` 清除；建 PR 的凭据在 gh 自己那里，不在这些 token 文件里（`README.md:86`） |
| 4 | **串行还是并行** | 台账 `_meta.json` 的 `queue` 字段（`lib/concerto-store.js:1142`，与 `prMode` 同笔写 `_meta.json` `:1140-1147`），默认 `false` | 默认并行分叉，不问；用户说「一次只做一件」时置 `queue=true` | `code_op set queue=false`（不带 id） |
| 5 | **测试命令是什么** | `package.json` 的 `scripts.test` 是否存在（本仓是 `node scripts/self-check-constraints.mjs && …`） | 存在 → 不问，测试闸就用它；合并目标与副本都没有 test 脚本 → `TEST_SKIPPED`（`lib/concerto-gates-merge.js:1248`） | 改 `package.json` 的 `scripts.test`；或显式 `skipTest=true`（留痕） |

**已初始化判定**：`.Concerto/issues/` 目录存在且可读即视为已初始化（目录路径 `lib/concerto-store.js:186`，读取入口 `:421`）；老仓库只有 `.Concerto/issues.json` 时走只读回退（`lib/concerto-store.js:9-11`），首次写入才迁移。向导不该再问「是否 init」，而该问「要不要沿用老台账」。

**向导不该问的**：模型/驶入方式（宿主继承）、审校要不要做（硬闸，不做不能合）、都放在「一次性说明」里而不是问题里。

---

## 3. 单会话前台页字段

一张会话卡片要回答「这单是谁、跑到哪、凭什么这么说」。每个字段都必须有**产生者 + 落点**，且缺席时显示「没记」而不是填零。

| 字段 | 谁产生 | 落在哪（文件:行） | 缺席时页面显示什么 |
|---|---|---|---|
| 单号 `id` | 备单/派单的规范化入口 | 台账一实体一文件 `.Concerto/issues/<id>.json`（`lib/concerto-store.js:186,421`） | 不会缺席（行的主键） |
| 角色 `role`（worker / reviewer / auditor） | 派单记账（`recordLedger`，入参 `role` 缺省归一成 `worker`：`lib/concerto-dispatch-send.js:559`） | 取值链按序三段：① 台账 `role` —— **只在非元角色写**（`:581`；reviewer/auditor 明写「不改 childId/role/status」，`:556-558`）；② `reviewerChildId` / `auditorChildId` —— 元角色的工位指针（选择在 `:233` 的 `metaField`，`auditorChildId` 另在 `:582` 写；锁内 CAS 唯一写口 `setReviewerSlot`，`lib/review-preconditions.js:162`）；③ `sessionLog[].role` 兜底（`lib/concerto-dispatch-send.js:574`，三拨会话流水；最近 10 条由 `:575` 的 `.slice(-10)` 截取）。派生视图只读 ①（`lib/concerto-live.js:81` `String(i.role ?? 'worker')`），对审校/审计会话会误显示 `worker`，不能当角色真源 | 显示 `worker` 并标「三个来源都没写 role」。反向不成立：**没有** `reviewerChildId` 不能反推 worker（老台账本来就没这字段），**有**它才是 reviewer 的证据 |
| 状态 `status` | `set` / 派单 / 结算 / 合并转 DONE | 台账 `status`；页面口径回退：`web/src/App.jsx:42-46`（空/PENDING 且有 `childId` 算进行中，否则待派） | `PENDING` 且无 `childId` → 「待派」；两者都空 → 「待派」，不显示空格子 |
| 基线 sha | 建副本时记 `worktreeBaseSha`；审校区间起点记 `review.startedAtSha` | `lib/concerto-dispatch-send.js:608`；`lib/concerto-dispatch-run.js:115` | 「未记录基线」；**且不得声称已审校**——隔阂判区间要 `startedAtSha`，没有它就等于没有可核的审校范围 |
| 已跑时长 | 结算端写 `startedAt` / `endedAt` | `runtime/jobs/<jobId>.json`（`lib/concerto-jobs.js:30-42`（`FIELDS` / 结算端 `SETTLE_OWNED` 含 `exitCode`），路径 `:47-53`） | 没有 job 文件 → 退回台账 `updatedAt` 并明确标「台账时间，不是执行时长」 |
| 最后一个进度行 | 子会话自己 `set progress=` | `issue.progress`，只追加、保留最近 20 条（`lib/ops.js:70`） | 空数组 → 「子会话没报进度」，不补默认文案 |
| 退出码 `exitCode` | 结算端（CLI 执行器有值；in-process 恒 `null`） | `lib/concerto-jobs.js:195`；字段语义见 `docs/collaboration.md:815` | `null` → 显示「in-process 无退出码」，**绝不显示 0** |
| 失败原因 | 结算写 `issue.error` / 关单理由 `closedReason` | `lib/concerto-outcome.js:28`（closedReason）；`:55` 把「FAILED 但 error 全空白」判为缺口 `FAILED_UNWRITTEN`（`:100-101` 是 `demo()` 里的 assert，不是判定点） | FAILED 且 `error` 为空 → 直接显示那个缺口名，这是台账自述的「没写原因」，不是页面的错 |
| 报告正文 | 子会话结算回写 | 台账 `report`；页面解析见 `web/src/App.jsx:1023-1038` | 无报告 → FAILED 时显示「失败：<error>」，其余显示「还没有报告」 |
| 仓库 / 写域 / 标签 | 备单规范化 | 台账行 + 请求期注入的 `__dir` / `repoName`（`lib/web-server-panel.js:127`） | 仓库名缺 → 用目录 basename（`lib/web-server-panel.js:120`） |

**已就绪 vs 待补**：状态、单号、标题、标签、报告、失败原因今天已经在页面上（`web/src/App.jsx:544-549`、`:1005-1008`、`:1023-1038`）；**角色、基线 sha、已跑时长、退出码**今天都不显示，而它们的数据**已经存在**（上面四行的落点），属于纯展示缺口，不需要新的写盘点。

---

## 4. 谁是真源

**真源 = 台账**：`.Concerto/issues/<id>.json`（一实体一文件）+ `.Concerto/issues/_meta.json`（序/版本/`queue`/`prMode`），写口是 `mutateLedger`（`lib/concerto-store.js:1090`：实体差集落盘 `:1126-1133`、`_meta.json` `:1140-1147`，都在它内部；`issuesDirPath` / `metaPath`（`:186-187`）只是两个路径助手，不是写口）。整表写口 `saveIssues` 在 #160 改为模块私有（唯一调用者是 `mutateLedger`，`changelog.d/160.md:3`）——可观测结论：全仓 `rg -n saveIssues lib/` 只剩 4 处注释（`lib/concerto-live.js:10,13,71`、`lib/watcher-remote.js:179`），没有调用点。跨进程锁是 `.Concerto/issues.json.lock`（`lib/concerto-store.js:11`）。

**派生 = `live.json`**：它是台账的一份物化视图，自己就带 `cacheKind: 'derived-cache'` 标记（`lib/concerto-live.js:21-23`；落盘 `<repo>/.Concerto/memory/live.json`，`:29-31`），只回答三个问题——谁在飞 / 等我拍什么 / 谁挂了（同文件头注释）。它**只有一处刷新点**：台账唯一写口 `mutateLedger` 末尾调 `writeLive`（`lib/concerto-store.js:1149-1158`），所以派单/结算/失败三处不必各挂一次。它还是**可丢的**：文件不存在时 `readLive` 从台账现算一份（`lib/concerto-live.js:178`）——缓存丢了不影响正确性，这本身就是「它是缓存」的证明。

**页面读的是台账，不是 `live.json`**：`/concerto/api/state` 对每个仓库现调 `loadIssues` 并把行摊平下发（`lib/web-server-panel.js:121,127,130`）。也就是说今天不存在「面板拿派生视图当数据源」这条错路。

### 页面只读派生，且**不许**直接写 `live.json`

允许页面写**操作**（合并/中止/建 PR/改设置），但这些写一律经 op 落到台账：面板动作处理器 `lib/web-server-actions.js` 里没有任何 `live.json` 写路径（该文件提到 `live` 的 3 处都是 `liveAgent`，不是文件：`lib/web-server-actions.js:3,34,55`）。理由三条，都是机制层：

1. `live.json` 是 `mutateLedger` 的**产物**。旁路写它 = 制造第二真源，派生值与台账立刻分叉；
2. 旁路写绕过 `issues.json.lock`（`lib/concerto-store.js:11`），与「台账单写口」直接冲突；
3. 它是**可丢缓存**，写它没有任何收益——下次 `mutateLedger` 会被完整覆盖。

### 一条可机器判的溯源判据

**判据 `page-field-traceable`**：页面下发的每个 issue 字段 `k` 必须满足
`k ∈ keys(台账行) ∪ {"__dir", "repoName"} ∪ jobFact`，其中 `jobFact` 是按 `jobId` 取到的 `runtime/jobs/<jobId>.json` 字段。

- 台账行 = `loadIssues(dir)` 返回的那条记录（`lib/concerto-store.js:421`）；
- 注入白名单只有两个键，且只在唯一一处行构造点 `aggregated.push(...own.map((i) => ({ ...i, __dir: d, repoName: name })))`（`lib/web-server-panel.js:127`）产生；
- `jobFact` = `runtime/jobs/<jobId>.json` 的那 13 个字段（`FIELDS`，`lib/concerto-jobs.js:30-36`），页面实际用到的是 `jobId`、`status`、`verdict`、`exitCode`、`startedAt`、`endedAt`。它们**不在台账里**——第 3 节的「已跑时长」「退出码」两行就落在这里——所以必须进白名单，否则判据会否掉同一份文档的字段表。条件是**带 `jobId` 溯源**：卡片上的每个 job 事实要能指回具体那份 job 文件；取不到 `jobId` 或文件不存在，就按第 3 节显示「未记录 / in-process 无退出码」，不许就地补值。
- 判法（静态、不跑页面）：这个文件里对 `aggregated` 的行构造只允许 `{...台账行, __dir, repoName}` 这一种形态，job 事实必须由 `jobId` 单独取到、不混进行构造；新增字段要么先进台账，要么进这两类白名单之一——三处都改得可审。
- 角色字段加一条：`role` 必须能在页面上点出取值链的**哪一段**给了值 —— 台账 `role` → `reviewerChildId` / `auditorChildId`（有它就是元角色）→ `sessionLog[].role` 兜底（第 3 节）。只读台账 `role` 的实现在这里算 FAIL：台账对审校/审计会话根本不写该字段，读出来只会是 `worker`，与「区分 worker/reviewer/auditor」的目的相反。job 文件里也有 `role`，它只证明「哪个工位跑的」，**不作角色真源**（否则同一张单会有两个答案）。
- 更强的运行时版：拿 `/concerto/api/state` 的响应键集合与同目录 `loadIssues` 的键集合求差，差集必须等于**本次卡片实际用到的注入白名单 ∪ job 事实键**，即 `{__dir, repoName, jobId, status, verdict, exitCode, startedAt, endedAt}` 里被用到的那些，一个不多一个不少。

**推论**：状态、角色、基线 sha、进度、退出码都不是页面自造的值。卡片上任何无法溯源到「台账字段」「注入的 `__dir` / `repoName`」「带 `jobId` 的 job 事实」这三类之一的字段，先视为设计缺陷而不是展示细节。

---

## 5. 边界与不做的

- **不做账号体系、不做多租户、不做权限分级**：单人本机优先。已有的人工放行权（`approve` 与 `skip*`）**只认根会话**，不得因为「引导方便」下放给任何 adapter（这是既有硬约束，不是本文新加）。
- **不做远程台账**：台账是本机文件，跨机同步不在本设计里。
- **不改 op 对外语义**：引导只是把既有 op 按正确顺序串起来，不新增语义；新增只读检查可以，新增写路径不行。
- **页面不写派生文件**：见第 4 节；页面写 = op → 台账 → `mutateLedger` → `writeLive`。
- **不做前端框架选型、不做 IDE 插件**：面板仍是 `web/` + `npm run build:web`（`README.md:21`）。
- **不把 `live.json` 升级成真源**，也不给它加锁：它是缓存，锁的是台账。
- **不在本单实现任何一条**：本文只写设计，实现按第 6 节的子单派。

---

## 6. 验收断言

### 6.1 机器判得了的

| 断言 | 怎么判 | 今天就能跑的命令 |
|---|---|---|
| 引导每步都有「命令 + 错误码」 | 扫本文第 1 节的步骤：每个步骤块必须有命令（**行内或代码块围栏皆可**——本文命令全在表格行内，只认围栏会判自己 FAIL），且至少提一个全大写错误码 | `node scripts/self-check-constraints.mjs`（新判据落地前先人工对照，见子单 S2） |
| 卡片字段全部可溯源 | 判据 `page-field-traceable`：页面字段 ⊆ 台账字段 ∪ 注入白名单 ∪ 带 `jobId` 的 job 事实（第 4 节） | 静态版：`rg -n "aggregated.push" lib/web-server-panel.js` 只看这一处行构造点 |
| 文档坐标不悬空 | 已有的 `@gate:doc-line-ref-basis` / `doc-line-ref-targets`：本篇写的每个 `path:line` 必须能在声明的那棵树里读到、且不越界 | `node scripts/self-check-constraints.mjs`；`printf '{"dir":"<副本>","base":"main","head":"HEAD"}' \| node lib/constraint-cli.mjs` |
| 派生视图可丢 | 删掉 `live.json`，`readLive` 仍从台账给出同样三类（在飞/等你/挂了） | `node lib/concerto-live.js`（文件自带 demo，含 deriveLive 断言） |

### 6.2 机器判不了的（写清理由，不假装能判）

- **文案好不好**：措辞、语气、是否说得懂——只能人读。
- **卡片信息密度**：多一个字段会不会把主信息挤掉——需要真人看图。
- **向导顺序顺不顺**：第 2 节是「能不问就不问」的集合，不是最优提问顺序；顺序好坏属体验判断。
- **真实用户能否一次跑通**：所有断言都在模拟宿主上，真机链路缺当期证据——这正是 backlog 的 C4（live-proof 复验），本文不顶替它。

### 6.3 子单建议（可直接 `code_op submit`）

**S1 · 面板卡片补四个字段（角色 / 基线 sha / 已跑时长 / 退出码）**

- 写域：`web/src/**`、`lib/web-server-panel.js`、`changelog.d/**`
- 做什么：按第 3 节的表渲染四行；缺失值显示「未记录」而不是 0；退出码只在 job 文件存在时显示，in-process 显示「无退出码」
- 验收命令：`npm run build:web`（改了 `web/` 必须重建，`README.md:21`）+ `node scripts/self-check-constraints.mjs`
- 不做什么：不新增台账字段、不改 `/concerto/api/state` 的响应形状

**S2 · 新判据 `@gate:onboarding-step-runnable`**

- 写域：`lib/constraint-defs-docs.js`、`docs/constraints.md`、`changelog.d/**`
- 做什么：对 `docs/design/*.md` 里标题匹配「前置链 / 步骤」的小节，断言每节至少一个命令（**行内反引号命令或 ``` 围栏代码块皆可**，本文就是行内形态）与一个 `[A-Z_]{4,}` 错误码；文档缺任一项即 FAIL
- 验收命令：`node scripts/self-check-constraints.mjs`（判据自带的 `demo()` 必须含「缺命令 → FAIL」「缺错误码 → FAIL」「齐全 → PASS」三例）
- 不做什么：不扫全文（只扫声明式小节），不对 `changelog.d/**` 生效

**S3（可选，S1 落地后再考虑）· 单会话卡的溯源自检**

- 写域：`test/`、`changelog.d/**`
- 做什么：用夹具台账 + 桩 `loadIssues` + 夹具 `runtime/jobs/<jobId>.json` 跑一次状态聚合，断言下发字段差集 == 注入白名单（`{__dir, repoName}` ∪ 卡片用到的 job 事实键 `{jobId, status, verdict, exitCode, startedAt, endedAt}`），且每个 job 事实都能指回夹具里的 `jobId`（把第 4 节的判据变成可跑用例）
- 验收命令：`node --import ./test/helpers/coordinate-home.mjs --test test/panel-field-trace.test.mjs`（`node --test` 裸跑会抹生产 marks，`npm-test-no-prod-marks` 判据会命中，故必须带这条隔离；S1/S2 两条命令不跑 `node --test`，无此问题）
- 不做什么：不起 HTTP 服务器、不依赖真实 `.Concerto/`

---

### 待决策项

1. **卡片是否要显示审校人/审计人的会话 id**：台账里有 `reviewerChildId` / `auditorChildId`，但把会话 id 摆到界面上对单人本机场景的价值未验证。默认不显示，等 S1 之后看真实使用。
2. **向导是面板里的一段还是独立命令**：本文只规定「问 ≤5 个问题 + 推断规则」，落点（面板首次进入 / 一个只读检查 op）留给 S1 的实现单决定；倾向面板，因为第 2 步的授权清单本来就在面板里。
