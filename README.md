# Concerto

一个给 DeepSeek Harness 用的多仓库任务编排插件。

每条 issue 落在一份独立的 git worktree 副本里，子会话或本机 CLI 进程在副本里改；写完进待合并区，过了审校、判据闸与合并闸才合回主干。台账、进度、报告、审校记录与记忆都在仓库的 `.Concerto/` 目录下，换会话也能接着做。

一个授权工作区可以覆盖多个仓库（`concerto repos` 列出），`projects.json` 记每个项目的 path 与 `directorSessionId`，主管之间用 `code_op messenger` 传话。连文档改动也按「issue 副本 → 审校 → 合并」走，主工作树不直接改。

## 安装

本插件是 profile 内的 bundle 层，靠 `cordis.patch.yml` 插入：

```yaml
- insert:
    - id: concerto
      name: 'concerto'
```

- 包名 `concerto`；peerDependencies：`@deepseek-ai/dsh >=0.2.0-rc.1`、`@deepseek-ai/cordis >=4.0.4 <5.0.0`、`@deepseek-ai/schemastery >=3.18.4 <4.0.0`。
- 插件不注册主 Agent 预设，也不提供「角色 → 模型」指派页；派出去的子 Agent 请求不传 `agentOptions`（`lib/dispatch.js` 的 `buildDispatchRequest`，route 为空），由宿主继承父 Agent（主管）的模型与 reasoning effort。
- 面板前端源码在 `web/`，`npm run build:web` 构建到 `lib/web-dist/`（`concerto.js` / `concerto.css`，由 `lib/concerto-web.js` 内联进页面）。改 `web/` 后要重建，刷新页面才会看到新界面。

## 多仓怎么用

- 先授权工作区：`code_op { op: "authorize", dir: "D:\\projects" }`；`concerto repos` 列出其中的 git 仓库。`projects.json`（`~/.dsh/coordinate/projects.json`）记每个项目的 `name`、`path`、`blurb`、`directorSessionId`、`addedAt`。
- 投给项目主管：`code_op { op: "messenger", work: "my-repo", text: "…" }` 按项目投递；项目还没绑主管会话（或传 `new=true`）时就地起一个「主管 · <项目>」会话。
- `code_op { op: "messenger" }` 不带 `text` 时汇总各项目现场（`live.json`）；`code_op { op: "messenger", sessionId: "session-xxxx", text: "…" }` 点对点投给某个会话；`dir` + `childId` 可以把一个已有会话登记成项目主管。
- `code_op { op: "repos" }` 结果里每个仓库记一个项目，一个仓库一个主管（Agent 模式按根会话 id、Bot 模式按 `bot:<slug>` 认）。

## 工具（13 个）

| 工具 | 用途 |
|---|---|
| `concerto` | Concerto 操作入口，21 个 action：`submit` `dispatch` `issues` `plan` `repos` `messenger` `set` `regress` `promote` `watch` `pr` `autoMerge` `publish` `linkRemote` `rule` `authorize` `unauthorize` `openItems` `openItemVerify` `openItemClear` `bindAssignments`；参数表与 `code_op` 共用 `lib/ops.js`。 |
| `code_op` | 通用调用器：`{ op: <op 名>, ...参数 }`，覆盖 `lib/ops.js` 的 26 个 op：上面 21 个 + `pending` `merge` `mergeStatus` `cancel` `unmark`。`op` 唯一别名是 `status → mergeStatus`；`submit` 与 `dispatch` 是两个独立 op。 |
| `code_merge` | 待合并区入口：`action` 取 `pending`（默认，列待合并区）/ `status`（只读检查）/ `merge`（真合）；不给 id 就是看待合并区。 |
| `code_state` | 账本视图：按状态分组列 issue。 |
| `code_brief` | 组装实现任务上下文包：目标、相关文件摘录、契约、约束、验收标准。 |
| `code_check` | 自动机器门：按给定命令逐条跑（默认每条超时 600000ms），全过才 PASS；门自身异常报 ERROR。 |
| `code_review` | 静态审校扫描：待办标记、调试输出残留（console.log/debug 等）、debugger、显式 `any`、空 catch、疑似密钥（AWS key / 私钥块 / 硬编码密码 / API key / GitHub token）、超长文件、超长函数。 |
| `code_constraints` | 判据引擎：`action=list` 列三层合并后的判据（内置 <!-- constraints:count -->43<!-- /constraints:count --> 条 + `docs/constraints.md` + `rules.json` 派生）；`action=check` 按 diff 跑出 `VERDICT: PASS|FAIL|WARN|UNKNOWN`。UNKNOWN 是「判不了」，合并闸按 `CONSTRAINT_UNVERIFIED` 拒。合并闸每次起 `lib/constraint-cli.mjs` 子进程现读盘上代码；判据规则只从合并目标读，副本内改规则只算 `constraint-rules-modified` 告警。 |
| `code_map` | 依赖图：扫各包清单（package.json / go.mod / Cargo.toml / pyproject.toml / requirements.txt / pom.xml）建内部依赖图、列外部依赖、找循环依赖。 |
| `code_kb` | 代码范例库：`status` / `add` / `fill` / `search`，存 `<repo>/.Concerto/kb/index.json`。`search` 优先用本机 ollama 的 `bge-m3` 向量检索（`http://127.0.0.1:11434/api/embeddings`，1024 维），失败退词法。 |
| `code_memory` | 记忆索引：`recent` 读事件热层尾部；`query` 有块索引走 recall（默认 L1，`layer:2` / `expand` 显式 L2，`hops` 最多 1），无索引或给了 `repos` 回落线性扫热冷两层；`knowledge` 列知识条目；省略 action 则列各层记忆文件。层：workspace / session / agent / region（已休眠）/ legacy。 |
| `code_letter` | 信件层：`send` 投一封 / `inbox` 收件箱 / `reply` 回信；一信一 JSON，落 `<repo>/.Concerto/letters/inbox/`，读后移到 `letters/archive/`（另幂等追加 `letters/archive.md`）。`from` / `by` 由插件按会话身份判，`to` 缺省 `director`，回信把原信置 `replied`。 |
| `code_role_heartbeat` | 主管锚点：写 `<ws>/.Concerto/memory/roles/<role>/state.md`（delta / state / risk / next，超 200 行留最后 200）；可选 `decision` 追加到 `decisions.md`（超 500 行轮转到 `.1`）；`role` 默认 `director`。 |

## 合并闸

`code_merge` 真合（`action: "merge"`）前依次过：

- **漂移检查**：主工作树有未提交改动 → 拒 `USER_DRIFT`（`allowDrift=true` 显式覆盖，先备份）；副本工作树有未提交改动 → 拒 `DIRTY_COPY`。冲突不落地，副本留现场，解完 `rebased=true` 重试。
- **审校闸**：账本没有 `issue.review.verdict === "PASS"` → 拒 `REVIEW_REQUIRED`。审校由主 Agent `code_op { op: "dispatch", id: N, role: "reviewer" }` 派（插件自己写任务书，报告里写 `VERDICT: PASS|FAIL`：独占一行、或收在一句句末都认，结论后面别再接说明——`VERDICT: PASS（无阻断）` 这种接话会被当成没结论，按欠审校拒合并；结算自动回写）。审校/审计会话拿一份可写草稿副本（`workspace-write`，从被审 commit 检出当 cwd），真 worktree 由任务书约束只读、草稿里的改动不会被合并；草稿建不成才退化为只读真副本（`read-only`）。`skipReview=true` 留痕跳过。
- **审计票（可选）**：`dispatch id=N role="auditor"` 起审计会话（草稿副本规则同上）；`audit.verdict === "FAIL"` 拒 `AUDIT_FAILED`。审计票默认没有不影响合并，但 `skipAudit=true` 只跳判据闸，不绕过审计 FAIL。
- **判据闸**：按 `issue.write_scope` 现跑 diff；FAIL 拒 `CONSTRAINT_FAILED`，UNKNOWN 拒 `CONSTRAINT_UNVERIFIED`；`skipAudit=true` 可留痕跳过。
- **测试闸**：在合并树上跑 `npm test`（`merge --no-commit` 之后、commit 之前）；FAIL 拒 `TEST_FAILED`，跑不动/超时拒 `TEST_UNVERIFIED`，合并目标和副本都没有 test 脚本才跳过；`skipTest=true` 留痕跳过；`prMode` 且主仓有 CI 工作流时本地全量让位给 CI（`TEST_DELEGATED_TO_CI`，闸交给 PR 检查与分支保护，不是取消闸）。
- **敏感/高危放行**：`lib/concerto-gate-policy.js` 的纯函数 `decideRelease` 只喂一份报告：`issue.review.report` 优先，没有审校报告才退回 `issue.audit.report`，两者都没有才用实现者 `issue.report`（两份都有时审计报告文本不参与高危抽取）；报告里有人工级（高/严重/high）表格行，或判据 WARN 命中 `data-migration` / `secret-in-code` / `auth-weakened` 敏感类别 → issue 转 `APPROVING`，拒合并 `APPROVAL_REQUIRED`，主 Agent 确认后 `approve=true` 重试（实现者/子会话调用被拒 `APPROVAL_IDENTITY_UNKNOWN`）。
- 合并成功才转 `DONE` 并自动清理副本；失败时副本留作现场。

测试闸这条路径的超时与 `npm test` 分片脚本的「每片上限」是**两个独立的数**，别互相推断：合并闸超时是 `lib/concerto-gates-merge.js` 的 `MERGE_TEST_TIMEOUT_DEFAULT_MS = 900000`（15 分钟，`CONCERTO_MERGE_TEST_TIMEOUT_MS` 可调；#361 起闸按 diff 影响面选测而不走分片，选测路径超时默认 5 分钟、`CONCERTO_GATE_TEST_TIMEOUT_MS`），分片脚本的每片上限是 `scripts/run-tests-sharded.mjs` 的 `DEFAULT_TIMEOUT_MS`（见下节「测试」）。所以分片自证行里的余量（`余量仅 N%`）只对**分片脚本**成立，不能拿来推断合并闸那条路径够不够用。

## 监听 → 派单 → 报告

- **配置**：`<repo>/.Concerto/watch.json`（`enabled`、`repo`（可选，仓库内的子目录）、`inbox` 默认 `.Concerto/inbox`（叠在 `repo` 之上）、`intervalMs` 默认 60000、最小 10000）。
- **收件**：`<dir>/.Concerto/inbox/*.json`，形状 `{ id?, title, body, folders?, ... }`；轮询扫到后规范化派单，已派成功/重复的归档移出收件箱，被拒的留到下一轮重试。
- **规范化**：`lib/concerto-intake.js` 的 `normalizeIssue` 是统一入口（本地收件 / GitHub issue / `submit` / HTTP intake 都走它）。`folders` 只认显式字段或正文里的 `folders: …` 标记；`write_scope` 显式传了就以它为准，未传时由 `folders` 派生 `<folder>/**`（`folders` 含 `lib` 时并入 `README.md` / `ARCHITECTURE.md` / `skills/**`，**不含** `CHANGELOG.md`，只许写 `changelog.d/<id>.md` 碎片）；另有 `declaredDeletes` 声明有意删除的文件。
- **派单**：一条 issue 一份独立副本（git worktree `.Concerto/worktrees/issue-<id>`），不同 issue 默认并行分叉、不预判冲突，撞车在 `code_merge` 时暴露。非 git 目录命中硬闸 `NOT_GIT_REPO`。`set queue=true` 可开仓库级串行（有在飞单就不接新单），默认关。每条 issue 挂一个持久子会话，结算把报告回写台账（`issues/<id>.json`，一实体一文件，序/版本/队列开关在 `issues/_meta.json`）。
- **`submit` 与 `dispatch`**：都要 body 含非空 `## 怎么做` 段，点名的仓库路径须落在 `write_scope` 内（reviewer / auditor 豁免），否则拒 `BODY_NO_PLAN` / `BODY_PLAN_OUT_OF_SCOPE`（`不在写域：`路径`（理由）` 可放行）。`submit` 只备单：建副本 + READY 台账，不起会话，之后主 Agent 自己起子会话用 `set childId=` 登记；`dispatch` 建副本并直接起子会话。
- **region 已退役**：不再按 region 复用子会话或分组，`regions/` 记忆目录已无生产者（读写函数仍在，仅自测调用），`regions.json` 代码已无引用。在飞新建实现者派单仍受活写者上限约束（`LIVE` / `RESUMABLE` / `UNKNOWN` 占名额，`DEAD` 释放，超限拒 `TOO_MANY_GROUPS`），上限默认 `MAX_GROUPS = 2`，可用插件配置 `maxGroups` 覆盖（只接受正整数，非法值回退 2）；审校 / 审计不吃这道闸；这与 region 分组无关。
- **`/concerto-watch` 子命令**：`on` / `off` / `init` / `scan` / `interval <ms>` / `github <owner/repo>` / `github off` / `token <pat>` / `token off` / `pr <issueId>` / `cancel <issueId>`（`stop` 同义）/ `inherit <newSid>`（从当前会话继承）或 `inherit <fromSid> <newSid>`（显式指定旧会话）/ `unlink`；无参看状态。
- **`/concerto-mode` 子命令**：`on [工作区]` / `off [工作区]` / `status [工作区]`（无参按 `status`），按工作区开关协作模式（PR 模式，落该工作区 `.Concerto/issues/_meta.json` 的 `prMode`）。工作区省略 = 当前会话工作区；可给相对会话 cwd 的相对路径或绝对路径，目标必须存在、是目录且在授权工作区清单内。`on` 后 `code_merge` 过闸后 push 分支并建 PR，`off` 走本地合并；`status` 只读回执。与 `code_op set prMode` / 面板操作等效。
- **面板**：DSH 右栏 iframe `/concerto/?sid=…&dir=…`，入口在侧栏底部启动器（`sidebar.footer.action` → `sidebarRight.openTab('concerto')`，旧宿主回退为左侧面板图标）。页面在 `web/`：React + heroUI，Vite 构建到 `lib/web-dist/` 内联进 HTML；含监控计数卡、仓库列表、issue 列表与详情、设置（界面偏好）弹窗与待办悬浮窗（原生 DOM）。BotHarness 宿主经 `dockPanels` 多注册两个面板：「仓库列表」（左栏，`/concerto/?view=repos`）与「监控」（右栏，`/concerto/?view=monitor`），设置通过 `botharness.settings.section` 插入。面板内保存的「界面偏好」存在浏览器 `localStorage`，不落 `.Concerto`。
- 操作手册随包分发：`skills/agent-team-autonomy/SKILL.md`。

## 建 PR 与 GitHub 同步

### GitHub 源

- **配置跟着会话走**：`<repo>/.Concerto/sessions/<sid>/github.json`（`enabled`、`autoMerge` 默认 false、`repo`、`labels`（可选，只用带这些标签的 issue）、`assignee`（可选）、`intervalMs` 默认 120000、最小 30000）与同目录 `github-token`（0600，不进版本库）。会话目录没有配置时回退读工作区旧配置 `<workspace>/.Concerto/github.json` / `github-token`；首次写会话配置时把旧配置迁入会话目录。
- **绑定**：`/concerto-watch github owner/repo` 或完整 URL；`github off` 关掉。PAT：`/concerto-watch token <pat>`（或面板顶部 PAT 输入框），`token off` 清除；面板只显示已存/未存。`github.json` 的 `enabled` 要显式为 `true` 且给了 `repo` 才开启；只读 / 同步 op 会校验 `repoDir` 必须落在已授权仓库内。
- **拉取**：`state=open` 且排除 PR；带 ETag（304 不重拉），内存 FIFO 缓存 500 条；`/concerto-watch scan` 立即拉一次；已派过的记在台账，不重派。`folders` 只取正文显式 `folders: …` 标记（或 `<!-- folders: … -->`）。
- **回写**：`source === 'github'` 的 issue 结算后把处理结果评论回写原 issue；建 PR 成功后评论 PR 链接。状态标签写 `status:ready / running / review / approving / failed / done`；认领按 assignee——0 个未认领、1 个为认领人、>1 取第一个并告警。

### 建 PR

- 对已完成的 issue 用 `/concerto-watch pr <issueId>`、`concerto` 的 `pr` action 或面板的建 PR 按钮；走本机 `gh` CLI（`gh auth status` 检查登录，分支 `issue/<id>`，`git push` 后 `gh pr create --base main --head issue/<id>`，PR 链接评论回原 issue）。gh 凭据在 gh 自己的 hosts.yml；`watch` / 面板里的 GitHub PAT 只用于 REST 拉取与回写，不用于建 PR。
- **PR 模式**（`code_op set prMode=true` 或 `/concerto-mode on [工作区]`，不带 id）：`code_merge` 过闸后不本地合 main，改为 push 副本分支并建 PR（需绑定 GitHub 源）；PR 审校结论回写 PR（review + 报告评论，带幂等标记）。`prRepo` / `prHeadOwner` 可显式覆盖。
- **fork 自动识别**：`git remote -v` 同时有 `origin`（fork）和 `upstream`（原仓库）时，自动提上游、`--head` 用 `origin` 的 owner。
- `autoMerge` action 可对某条 issue 请求条件式 PR 自动合并（仅在 GitHub 配置 `autoMerge=true` 且全部资格通过时排队）。

## HTTP 写入

其他进程 / 外部语言写任务，可以 POST 一条 issue 给工作区：

```
POST http://127.0.0.1:<DSH 端口>/concerto/intake
Content-Type: application/json

{ "title": "修复登录页重定向丢参数", "body": "……" }
```

该端点 `lib/web-server-intake.js` 只做「收下并落成收件箱文件，由该工作区 watcher 扫走派单」：

- 先过宿主的 `connection.requestRejection`（有则按其 status，默认 403）；只接受 POST（405）；body 上限 64KB（超限 413）；JSON 非法 400。
- 必经 `normalizeIssue`（与桌面端同一套规范化），缺必填字段 400 返回 `{ok:false,error:"缺少必填字段",missing:[...]}`；`id` 缺省补 `http-<base36 时间戳>`。
- 目标目录：给了 `repo` 就按已授权工作区解析（白名单内才收），不给或不合法落 `sessionCwd() ?? process.cwd()`，不按请求方给的路径写。
- 落 `<dir>/.Concerto/inbox/http-<时间戳>-<随机>.json`，由该工作区 watcher 扫走；返回 `200 { ok: true, id, status, unrouted, dir, inbox, file }`。

另有 `GET /concerto/api/state`、`POST /concerto/api/action`（`{ op: "run", name, args }` 调同一张 op 注册表，`work` 必须是已授权仓库，否则 403）与面板页面 `GET/POST /concerto/`。

## `.Concerto` 目录

运行时都在仓库（工作区）根下的 `.Concerto/`：

```
.Concerto/
  index.json                    总账：会话清单
  issues/_meta.json             台账索引：version / queue / prMode / seq / revision / tombstones
  issues/<id>.json              一条 issue 一个文件（一实体一文件）
  sessions/<sid>/session.json   单会话状态（绑定、readonly、inheritFrom）
  sessions/<sid>/github.json    本会话 GitHub 源
  sessions/<sid>/github-token   本会话 PAT（0600）
  directors/<key>/memory.md     主管记忆（换会话接着读）
  directors/<key>/agents/<childId>.md   子 Agent 记忆
  directors/<key>/regions/<slug>.md     region 记忆（已休眠）
  memory/workspace.md           工作区级记忆（所有会话共享）
  memory/live.json              现场：在飞 / 待办等摘要
  memory/rules.json             工作区规则
  memory/roles/<role>/state.md  主管锚点；decisions.md 拆单判据（500 行轮转到 .1）
  memory/events/…               事件热层：workspace.jsonl、sessions/<sid>.jsonl
  memory/archive/…              记忆块与索引：blocks/、index.jsonl、terms/index.json、.archive.lock
  letters/{inbox,archive}/      信件（一信一 JSON）
  kb/index.json                 代码范例库
  theme.json                    配色（后端保存）
  watch.json                    监听配置
  inbox/                        本地收件箱（*.json）
  worktrees/issue-<id>/         每条 issue 的 git worktree 副本
  tool-gate.log                 工具门日志
```

`.Concerto/` 是运行数据，本仓库的 `.gitignore` 已忽略它（含 `**/.Concerto/`）。

## 用户级台账

面板的仓库列表、项目表、会话登记、Bot 绑定放在 `~/.dsh/coordinate/`（`lib/coordinate-home.js`）：

- `workspaces.json`（面板仓库授权）、`projects.json`（项目表）、`marks.json`（会话登记）、`bindings.json`（Bot 绑定）。
- 位置优先级：`DSH_COORDINATE_DIR` > `$DSH_HOME/coordinate` > `~/.dsh/coordinate`，每次调用时求值。
- `DSH_HOME` 重定位后：**只有 `workspaces.json`** 有只读回退（新位置无文件、旧位置有时读旧；首次写入合并到新位置，旧文件保留；`DSH_COORDINATE_DIR` 显式设置时不回退）。其余三张表不自动回退，需要手工搬。写永远只写新位置。

## 工作区规则

- **操作**：`concerto { action: "rule", ruleOp: "add", text: "走副本，不直改主工作树", scope: "all" }`；`ruleOp: "list"` 看规则，`remove` 删（可带 text）。`scope` 取 `all`（默认）、逗号分隔的角色（如 `tech-lead,reviewer`）或 `session`（写会话记忆，不进 `rules.json`）。规则按本主管注入，子会话只收到匹配自己角色的。
- **容量**：单条 200 字、单工作区 50 条、tag ≤12 字。自动规则（`source` 以 `lesson:` 开头）只占自动预算：字符 ≤`AUTO_BUDGET_CHARS`（666，`SECTION_MAX_CHARS / 3`），可注入的自动规则 ≤5 条，超出最老的滚进 `rules.archive.json`；超字符预算（自动 666 / 整块 2000）在 `addRule` 写入期拒 `RULES_BUDGET_EXCEEDED`；自动规则不能改人工规则的 scope / tags。
- **归 gate 判**：带 `@gate:<id>` 的经验写入时校验 id 必须存在于 `loadConstraints` 三层合并结果；合法即归 gate 类（不再按普通规则注入）；`@nongate:` 说明机器判不了。
- **注入**：主管侧（`tech-lead`）按标签取 `director` / `dispatch` / `gate` / `证据` / `台账`，无 tags 的核心规则照常进。读取期不再裁剪任何一条：注入块超 2000 字时原文照常返回并追加一条超预算提示（请人 `rule remove` 精简）；自动规则超预算在写入期就拒。

### 出厂规则

`assets/default-rules.json` 里的规则也是普通规则，但：

- `source: "factory"`、带不可变 `id`（写入条目时记 `factoryId`）；按 id 只补缺，升级时不覆盖已存在条目。
- 删除记入 `disabledFactoryRules`，升级不再复活；无 `factoryId` 的老条目删除不进记账（下次按正文补回）。
- 出厂规则不占自动预算，不裁剪；`config.disableFactoryRules=true` 完全不碰。

## 自动创建目录

`lib/watcher-concerto.js` 的 `ensureConcerto` 是进入「Concerto 语境」的幂等入口：自动建 `.Concerto/` 骨架（`index.json` + `memory/` + `sessions/<sid>/` + 自用 `.gitignore`），把发现的 git 仓库登记进索引，并 upsert 当前会话绑定。触发点：打开面板 / 派单（`submit`、`dispatch`）/ 写规则 / 开监听 / 绑 GitHub；纯读账不调它。`config.autoCreate: false` 让它整个不做事；`config.disableFactoryRules: true` 则不补出厂规则。

## 会话级 GitHub 与继承

- **会话级 GitHub**：`/concerto-watch github owner/repo` 绑的是本会话的源（`sessions/<sid>/github.json` + `sessions/<sid>/github-token`）；未继承的新建会话各自独立；继承会话与根会话共用 `sessions/<rootSid>/` 那份 GitHub 源与 PAT（`sessionConcertoDir` 沿 `inheritFrom` 解析 `rootSessionId`）。
- **继承**：`/concerto-watch inherit <newSid>`（从当前会话继承）或 `inherit <fromSid> <newSid>`。`linkInherit` 把旧会话标 `readonly`（之后写操作被拒），新会话 `inheritFrom` 指向旧会话的根（沿链解析出 `rootSessionId`，防环），不复制文件，两者读同一份记忆与规则；台账（`issues/`）本就按仓库共享。`unlink` 删掉指针并把旧会话恢复可写。
- 继承时会把 `CONCERTO_CHILDREN` 里归属旧会话的在跑子会话重挂到新会话；旧会话被判只读。

## 预设注入与记忆块

- **动态上下文**：插件在 `agent/pre-step` 的第一个 step，把一条独立 user 消息 prepend 到 `decision.messages` 头部（每 turn 只一次，读不到/读坏当空，不打断主流程）；`source` 是 producer-owned 的 `{ kind: "concerto-context", form: "snapshot", sections: [...] }`。内容顺序：本主管记忆 + 工作区记忆 + 规则 → 主管锚点（`state.md` + `live.json` 摘要）→ 未读信摘要 → 记忆块提醒 R0 / R1（首次召回时展开）。
- **静态副本纪律**：留在 system prompt 的 `prompt.section` 里（`concerto: copy discipline`）。
- **子会话不注入**：上面那条动态上下文**只在非子会话**注入——`session.header.origin === "subagent"` 的会话跳过它（规则走任务单/静态段），`side` / `rewind` / 无 `origin` 照旧。
- **记忆层投影**：`lib/memory-blocks*.js` 把事件流投影成块：`<repo>/.Concerto/memory/archive/blocks/<scope>/<period>[-n].jsonl` + `.meta.json`，索引 `index.jsonl`、`terms/index.json`，跨进程锁 `.archive.lock`；可 `--rebuild` 只凭块文件重建，坏索引行拒绝覆盖。

## 面板外观

- 配色跟宿主走：面板 iframe 从父文档复制 `--dsw-*` / `--bh-*` 令牌，`syncTheme` 跟随 DSH / BotHarness 的深浅色模式，不再自绘背景、玻璃、渐变。
- `lib/concerto-theme.js` 仍保存 `<ws>/.Concerto/theme.json`（7 个预设：默认蓝 `#6b93ff`、NapCat 青 `#3ec9d6`、霓虹紫 `#a78bfa`、森绿 `#4ade80`、琥珀 `#fbbf24`、海洋 `#38bdf8`、玫瑰 `#fb7185`，以及 accent 派生色）；面板内“配色已保存”走 `POST /concerto/api/action` 的 `theme` op，但页面本身不再消费 boot.theme。

## 目录

```
lib/            服务端：lib/index.js 入口与装配；ops.js 操作契约；concerto-*.js 各子系统；tools-*.js 工具；
                web-server*.js HTTP / 面板；executor.js 执行器；mcp.js MCP；memory-blocks*.js 记忆块
web/            面板前端（React 19 + heroUI + Vite；src/App.jsx、main.jsx 等）
lib/web-dist/   构建产物（concerto.js / concerto.css / index.html）
skills/agent-team-autonomy/SKILL.md   随包操作手册
assets/default-rules.json             出厂规则
docs/           设计与说明文档（constraints.template.md、github-workflow.md、mcp-core-service-design.md 等）
scripts/        自检与构建脚本（self-check-constraints.mjs、derive-constraints.mjs、mkappcss.cjs 等）
test/           node --test 测试（*.test.mjs 与 helpers/）
changelog.d/    按 issue 的 changelog 碎片（<id>.md）
```

## 测试

- `npm test` = `node scripts/self-check-constraints.mjs && node scripts/run-tests-sharded.mjs`：默认 **3 组并行**（按实测耗时装箱，`test/shard-durations.json` 种子 + `.Concerto/cache/shard-durations.json` 本地实测），每组独立超时 **2000s**（`CONCERTO_TEST_SHARDS` / `CONCERTO_TEST_SHARD_TIMEOUT_MS` 可改，两者是一对）。每片跑完打一行自证 `shard N/M: <耗时>s (limit <上限>s, headroom <余量>s = <余量>%)` —— 怀疑被超时砍就看这行；余量低于 **20%** 时脚本自己 `console.warn` —— 跑完按**实测**判，开跑前按**预估**判；预估只在耗时表可信时（有本地实测缓存且**实测缓存**覆盖过半）才 warn，否则按因由打一行（措辞与脚本字面一致，三档都以「跑完会用实测复核」结尾）：无本地缓存 → `[shard] 首次运行：按种子估值最慢片 Xs（Y%），跑完会用实测复核`（新 clone 第一次裸跑就是这种情形，别让估值把默认值喊成不够用）；有缓存但覆盖不足 → `[shard] 实测缓存只覆盖 N/M 个文件：按耗时表估值最慢片 Xs（Y%），跑完会用实测复核`；`--shard N/M` 模式 → `[shard] 分片模式不判预估余量（覆盖率阈值按整仓定）：按耗时表估值最慢片 Xs（Y%），跑完会用实测复核`（**覆盖过半**这个阈值是按整仓定的，单片里 `files` 早被过滤成本片、覆盖率天然虚高，所以分片模式一律不做预估判据，结论只由跑完的实测给；依据见 `changelog.d/385.md`）。**两档余量口径不同**：本地是 3 组 × **2000s**，最慢片实测 1327.9s（种子冷启动）→ 余量 33.6%，预热耗时表后 3 片约 892s → 余量 55%；CI 是 6 片 matrix × **1500s**（`.github/workflows/ci.yml` 的 `matrix.shard: [1..6]` 与 `CONCERTO_TEST_SHARD_TIMEOUT_MS: '1500000'`，每台 runner 只跑 `--shard N/M`），本机 6 片最慢片 1092.7s → 余量 27.2%（CI runner 2 核更慢，真实余量以 CI 日志里那行自证为准）。同一台机器冷热两态差 32%，所以本地档取「实测 × 1.5」。依据见 `changelog.d/378.md`。还有 `npm run selfcheck` / `npm run sync:constraints` / `npm run derive:constraints` / `npm run smoke` / `npm run build:web`。
- **判据条数别手抄**：内置条数只写在标记区间 `<!-- constraints:count -->N<!-- /constraints:count -->` 里（模块分类用 `<!-- constraints:count:core -->` 这种带键的形式），值由 `npm run sync:constraints` 从 `lib/constraint-defs.js` 的 `COUNT_SOURCES` 现算改写，`--check` 对不上就非零退出；`npm test` 与 `npm run selfcheck` 都会替你跑一遍。加/删判据后跑它，别改数字——并行单各加一条时手改数字必错（#403/#404 撞在同一个数上，见 #407）。
- **进程隔离**：每个测试文件各跑一个进程，由 helper `coordinate-home.mjs` 预加载，把 `DSH_COORDINATE_DIR` 指到 `mkdtemp` 临时根并占位空 `marks.json`；根被污染时报「测试污染」。要同进程语义用 `node --test-isolation=none --test "test/*.test.mjs"`，此时测试自己 `mkdtemp` + 设临时 `DSH_COORDINATE_DIR`，别占共享根。
- 回归测试在 `test/*.test.mjs`，含真 git 全生命周期 `test/e2e-lifecycle.test.mjs`；直接 `node lib/concerto-*.js` 跑 demo 只对仍带 `demo()` 的模块成立，没 demo 的看对应 `test/`。

## 操作表（lib/ops.js）

```js
OPS = [{ name, summary, params: [...], required: [...] }, ...]   // 26 个 op，唯一真相源
canonicalOp(name)      // 别名归一：status -> mergeStatus（唯一别名，其余原样返回）
opSchema(name)         // 单个 op 的 JSON Schema
unionSchema(names)     // 一个工具承载多个 op 时用（concerto / code_merge 的 parameters 由它生成）
genericSchema()        // code_op 与 HTTP 外部调用共用
createOpRegistry()     // register / run：查实现、校验必填、兜异常，返回 { ok, text, data? }
```

op 表只是参数与说明，**实现不在里面**；每个入口在 `lib/index.js` 里把「op 名 → 处理函数」注册进来（照 `concerto-dispatch.js` 示范）。四张入口表共用同一份 op 名字：

| 入口 | 调用 |
|---|---|
| `code_op` 工具 | `{ op: "merge", id: "12" }` —— 26 个 op 全走这一条 |
| 具名工具 | `concerto`（21 个 action）、`code_merge`（3 个 action：`pending` / `status` / `merge`） |
| HTTP `POST /concerto/api/action` | `{ "op": "run", "name": "merge", "args": { "id": "12" } }` |
| MCP stdio（`lib/mcp.js`） | `tools/list` / `tools/call`，工具名就是 op 名 |

26 个 op：`submit` `dispatch` `pending` `merge` `mergeStatus` `cancel` `issues` `plan` `set` `unmark` `regress` `promote` `repos` `messenger` `pr` `autoMerge` `publish` `linkRemote` `rule` `watch` `authorize` `unauthorize` `openItems` `openItemVerify` `openItemClear` `bindAssignments`。

`rule` 的子操作字段叫 `ruleOp`（`op` 已被操作名占用）。

## 执行器接口（lib/executor.js）

`config.executor` 不给就用 DSH 子 Agent；给 `{ command, args?, cwdOf? }` 就用本机 CLI（claude / codex / 自写脚本）。执行器要实现的形状：

```js
start({ childId, label, prompt, cwd, route, signal }) → { childId }
send({ childId, text, signal })                       → void
list({ signal })                                      → [{ id, mode?, depth? }]
isLive(childId)                                       → boolean
onEnd(handler)                                        → unsubscribe   // 可选；要结算必须有
```

- `makeDshExecutor({ subagents, agents, parent, route, signal })`（`lib/executor.js`）走进程内 DSH 子 Agent：`lib/adapters/dsh.js` 的 `start` 走 `subagents.startActivation`；结算事件来自宿主 `subagent/end`（由 `lib/index.js` 监听后喂给 `handleChildEnd`）。
- `makeCliExecutor({ command, args, cwdOf, timeoutMs, spawnFn, ... })` 走本机 CLI：`prompt` 走 stdin（不经命令行，免引号与长度上限），stdout/stderr 当报告、退出码看成败，默认超时 30 分钟；`send` 往 stdin 写一行。
- 结算：`onEnd({ childId, lastAssistantMessage, stopReason })` 规整后进 `handleChildEnd` 回写台账；`send` 会把 `signal` 往下传。
- `list` / `isLive` 判活：DSH 侧以运行集为主证（`agents.get` 在=活；dispose 之后可能判死或 unknown）；CLI 侧不做进程表探测，`list` 返回本实例内存 live 集，`liveness` 判活 = live 集→alive、gone 集→dead、其余 unknown；心跳文件写 `.Concerto/runtime/live-cli-<bootId>.json` 供跨进程 classify；判活失败按 unknown 保守拒换绑（`CHILD_LIVENESS_UNKNOWN`）。

## MCP

`lib/mcp.js` 把同一批 op 暴露成 MCP stdio server（JSON-RPC over stdio，一行一条 NDJSON；不监听端口不联网）：

- 启动：`node <插件目录>/lib/mcp.js --root <仓库目录>`（省略 `--root` 用 `cwd`）。宿主没加载插件也能跑。`--principal <身份>`（或环境变量 `CONCERTO_PRINCIPAL`）声明这条 stdio 连接的调用方身份——hostOnly op（`dispatch` / `merge` 等）按席位转投递时信封 `from` 靠它盖章，缺了只能回 `SEAT_DELIVERY_UNAVAILABLE`。
- 协议：`initialize` 回 `serverInfo = { name: "concerto", version }`，协议版本取客户端传入的 `params.protocolVersion`（原样回显），缺省回 `2024-11-05`；支持 `notifications/initialized`、`ping`、`tools/list`、`tools/call`、`resources/list`、`resources/read`。
- 工具名就是 op 名（26 个，`tools/list` 由 `OPS` 自动生成，说明与参数来自 `ops.js`）：`dispatch`、`merge`、`watch`、`pr`、`issues` 等。缺参数由 `opSchema` 报错；宿主相关 op 在无宿主时返回 `ok:false`（`isError: true`），不崩 stdio。
- 资源：`concerto://skill`（`skills/agent-team-autonomy/SKILL.md`）与 `concerto://role/<role>`（`ROLE_CARDS` 角色卡全文）。

Codex 侧一条命令写配置（幂等，同值零写入；`--dry` 先看差异，`--force` 才覆盖不同值）：
`node scripts/concerto-codex-config.mjs --url http://127.0.0.1:18777/mcp --token-env CONCERTO_HUB_TOKEN`
——token 只落环境变量名（Codex 原生 `bearer_token_env_var`），脱敏与免审批口径见 `docs/mcp-a2a-design.md` §8.2。

Claude Desktop 等客户端配置示例：

```json
{
  "mcpServers": {
    "concerto": { "command": "node", "args": ["<插件目录>/lib/mcp.js", "--root", "<仓库目录>"] }
  }
}
```

本机 hub（MCP over HTTP，codex 会话登记）：`CONCERTO_HUB_TOKEN=<token> node scripts/concerto-hub-codex-register.mjs --workspace <工作区> --hub-url http://127.0.0.1:<port>` —— 从 `~/.codex/sessions/**/rollout-*.jsonl` 的首行 `session_meta` 按 `cwd` 发现 threadId 并 `session_spawn`（加 `--dry` 只打印将登记谁、不发请求；见 `docs/mcp-a2a-design.md` 8.6）。

## 复用与边界

- 派单 / 台账 / 记忆 / 规则 / PR / 面板都在 `lib/` 内（`concerto-*` 模块）；宿主接缝集中在 `lib/index.js` 的装配、`lib/adapters/*`（执行器）与 `lib/client.js`（前端槽位注入）。
- 本插件不发任何定时消息/打招呼；只做登记与增删改查。`openItemVerify` / `openItemClear` 等面板专用 op 只认面板令牌（Agent 调用被拒 `USER_ONLY`）。
- 写盘走 `writeFileAtomic`（tmp + rename），需要互斥的地方用 `withFileLock`。

## 已知坑（踩过的）

- **宿主加载**：权威清单是 profile 的 `package.json`（`dependencies` + `dsh.profile.bundles`），**不是** `cordis.patch.yml`。改包名时需同时同步 junction / node_modules 目录名、profile `package.json`、profile `cordis.patch.yml` 里的 insert `name` 三处。当前包名就是 `concerto`。
- **仓库侧 GitHub 配置**：`saveGithubTo(dir, …)` 的 `dir` 是配置目录不是仓库根；对仓库绑定用 `saveGithub(repoRoot, …)`，落 `<repoRoot>/.Concerto/github.json`。会话级配置用 `saveSessionGithub`（写 `sessions/<sid>/github.json`），PAT 用 `saveGithubTo(sdir, …)`（0600，不进版本库）。
- **热重载**：宿主没有插件热重载，改 `lib/`（尤其工具注册、cordis patch）必须完全退出 DSH 宿主进程再启动；刷新页面不算。改 `web/` 要 `npm run build:web`（或 `dev:web` 监听重建）。

## 许可

本仓库以 Business Source License 1.1（`BUSL-1.1`）发布：非生产用途可复制、修改、再分发；生产或商业使用需向 Licensor 获取授权。自 Change Date（2030-12-16）起转为 Apache License 2.0，详见 [`LICENSE`](LICENSE)。
