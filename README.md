# dsh-agent-team-autonomy · 多项目主管编排

给 DeepSeek Harness 用的**多 Agent / 多仓库**编排层：一个仓库配一个项目主管（一个 Agent 会话，或一个 Bot），主管自己派子会话干活；插件给它那副骨架——台账、副本、闸门、记忆、现场、传话。

## 现在的它是什么

- **一仓一主管**：一个主管只管一个仓库项目，Agent 或 Bot 都一样；要管第二个仓就再起一个主管，不需要跨项目协调协议。
- **一单一副本**：git worktree，主目录永远干净，改动在副本里，合并才回主干；冲突留现场派人解，不落地。
- **文档直改，代码走副本**：`docs/**`、`*.md`/`*.mdx`/`*.txt` 直接改，不开单、不审校；代码与配置必须由在飞单占着写域、在副本里改，审校再合并。改代码顺带改文档就开一张代码单，副本里一起改。
- **两道门**：机器门（`code_check` + 判据引擎 `code_constraints`）与独立审校（只读沙箱子会话，报告末行 `VERDICT: PASS|FAIL`）。合并闸不看报告看现场，判据跑不动就拒，不静默放行。
- **换会话不断线**：记忆按主管归（`directors/<directorKey>`），开工注入 `state.md` + `decisions.md` + 现场 `live.json`（在飞 / 等拍板 / 挂了 / 待开工）。
- **多仓一眼看全**：`code_op messenger` 汇总各项目现场，也能把话投给某个主管的会话，对方做完用同一条路把结论投回来。

> 早期它叫「代码总编工作室」：技术总监不写代码、按 6 类角色派单。现在派单收敛到「主管自己派子会话」，插件从派单器变成主管的工作台；文中残留的「6 类角色」「技术总监」是旧说法。

## 安装

本插件是 profile 内的 bundle 层，靠 `cordis.patch.yml` 插入（与 novel 同构）：

```yaml
- insert:
    - id: code-studio
      name: 'dsh-agent-team-autonomy'
```

派出去的子 Agent 直接继承主管（当前会话）的模型与 reasoning effort；插件本身不提供「角色 → 模型」指派页。

## 多仓怎么用

```bash
# 一个工作区覆盖多个仓库（授权根目录，插件按一级子目录找 git 仓）
code_op { op: "authorize", dir: "C:/Users/me/source/repos" }

# 汇总所有项目现场（在飞 / 等拍板 / 挂了 / 待开工）
code_op { op: "messenger" }

# 给某个项目的主管会话投一句话（没绑会话就按需起一个，标题「主管 · <项目>」）
code_op { op: "messenger", work: "my-repo", text: "先把 #7 修了" }

# 回信：直投发起方的会话（直投不再附回信指令，避免两个会话互投）
code_op { op: "messenger", sessionId: "session-xxxx", text: "结论与证据" }
```

主管会话可用 `code_op { op: "messenger", dir: "<仓库路径>", childId: "<会话 id>" }` 登记。

## 工具

| 工具 | 用途 |
|---|---|
| `code_brief` | 组装实现任务上下文包（目标 + 相关文件摘录 + 契约 + 约束 + 验收） |
| `code_check` | 自动机器门：按给定命令逐条跑，全过才 PASS（主管跑命令的唯一窄通道） |
| `code_state` | 账本视图：任务按状态分组，看下一步该派谁 |
| `code_review` | 静态审校扫描：待办标记 / console.log / debugger / any / 空 catch / 超长函数 / 硬编码密钥 |
| `code_constraints` | 审计判据引擎：三层判据（内置 23 条 + `docs/constraints.md` + `rules.json`）合并；`action=check` 跑 diff 出 `VERDICT: PASS\|FAIL\|WARN\|UNKNOWN`（跑不动/基分支解析不出就是 UNKNOWN，不静默放行）。合并闸**不静态 import 引擎**，每次起 `lib/constraint-cli.mjs` 子进程现读盘上代码（否则引擎改动合进 main 后，运行中的闸仍跑旧模块）。判据规则在合并闸里只从**合并目标**读，副本内改规则只产生 `constraint-rules-modified` 告警 |
| `code_map` | 依赖图：扫各包清单建内部依赖有向图、列外部依赖、找循环依赖 |
| `code_kb` | 代码范例库：按语义（bge-m3 向量，退词法）沉淀/检索「写对了的代码」范例 |
| `code_studio` | 工作室规格化操作入口：18 个 op（submit/dispatch/pending/merge/mergeStatus/cancel/issues/set/repos/messenger/pr/autoMerge/publish/linkRemote/rule/watch/authorize/unauthorize），备单、合并、台账、监听、授权、传话都在这 |
| `code_op` | 与 `code_studio` 同一契约的通用调用器：`{ op: 'run', name, args }`，外部 CLI Agent / HTTP 也走这套。合并三道关：`dispatch id=N role=reviewer`（语义审校，不过就拒 `REVIEW_REQUIRED`）、判据闸（合并闸自己在副本上跑 `checkDiff`，规则取自主仓：FAIL 拒 `CONSTRAINT_FAILED`，跑不动/无基线拒 `CONSTRAINT_UNVERIFIED`）、`dispatch id=N role=auditor`（可选的人工复核票，写了 FAIL 就是否决 `AUDIT_FAILED`）。`merge id=N skipReview=true skipAudit=true` 是显式留痕的旁路：`skipAudit` 只开判据闸的门，绕不过 `AUDIT_FAILED`。判定收敛在纯函数 `lib/studio-gate-policy.js` 的 `decideRelease`（读台账里审校/审计结算时落下的报告全文）：报告里有人工级高危（表格行首列为 `高`/`严重`/`high`）或判据 `WARN` 命中敏感类别（`data-migration`/`secret-in-code`/`auth-weakened`）时 issue 转 `APPROVING` 并拒 `APPROVAL_REQUIRED`，由主 Agent 确认后 `merge id=N approve=true` 重试（账本记 `approved:{by,role,at}`；放行身份由插件判，实现者/子会话调用被拒 `APPROVAL_IDENTITY_UNKNOWN`） |
| `code_memory` | 工作室记忆索引：按 workspace/session/agent 层列记忆文件，只读 |
| `code_role_heartbeat` | 主管锚点心跳：写 `roles/<role>/state.md`（delta/state/risk/next），可选追加 `decisions.md`；换会话后自动注入 |
| `code_letter` | 信件层（S6）：`send` 投一封 / `inbox` 收件箱 / `reply` 回信，落 `<工作区>/.coordinate/letters/`（一信一文件；已读即归档到 `letters/archive/`）。`from`/`by` 由插件按会话身份判，不收调用方填写；`to` 缺省 `director`，回信自动把原信置 `replied` |

## 工作室：监听 → 派单 → 报告（多仓库）

按工作区（会话绑的那个文件夹）独立监听，配置落在 `<repo>/.coordinate/watch.json`，不用填路径。

1. 会话绑到某个仓库文件夹后，`code_studio`（或 `/code-studio-watch on`）开启监听。
2. 往 `<repo>/.coordinate/inbox/` 丢一个 `*.json`：`{ "id"?: "12", "title": "修登录", "body": "原文", "folders": ["src/auth"] }`
   —— 轮询器下一轮（默认 60s）把它变成 issue 并派单。写域只认 `folders` 字段（或正文里的 `folders: …` 标记），正文里随手写的路径不算。
3. **持久子会话按 region 复用**：同一片文件夹的后续 issue 追回同一个子会话串行追加，换片才新建；
   在飞的 region 分组 ≤ 2，子会话不得再派 `tech-lead`。
4. 子会话结算时，报告回写台账（一实体一文件：`<ws>/.coordinate/issues/<id>.json`，索引与 revision 在 `<ws>/.coordinate/issues/_meta.json`；#163 之前是单文件 `issues.json`）。**右侧栏「工作室」页**是三栏：左栏区域目录（点区域即筛下面的 issue 列表）/ 中栏该区域的 issue 列表 / 右栏工作状态图 + 报告，再右边照常是会话区。

**打开方式**：点会话右侧栏底部的 `</>` 启动器，打开「工作室」右侧栏页（`sidebar.footer.action` → `sidebarRight.openTab('code-studio')`）。
中间那块是**工作状态图（节点连线图）**：`工作区 → region → issue` 三层节点用连线连起来，直接看哪个 region / 子 Agent 在跑（RUNNING 的 region 和 issue 会黄色高亮脉冲），点 issue 节点切换右侧报告。点「建 PR」对 `DONE` 的 issue 走 gh 建 PR（见下）。

### 前台提交 issue（规范化接口）

前台 Agent 不手搓 prompt/folders，统一用 `code_studio` 的 `submit` action：

```
code_studio { action: "submit", id: "12", title: "修登录", body: "改 src/auth/token.ts", folders?: ["src/auth"] }
```

插件会归一化 folders/status、按 issue 自动组任务正文、按文件夹归 region 并派单记账。三个来源（本地收件 / GitHub issue / 前台 submit）都过同一个规范化入口 `lib/studio-intake.js`，形状统一后再进台账。

### 工作区维护组

插件不带预设、不注册主 Agent——装上就能用，谁当主 Agent（或 Bot）都一样。打开工作室右侧栏页时，面板会让宿主幂等地建一次 `<ws>/.coordinate/` 骨架（`autoCreate` 关了也无副作用）。操作手册以技能形式随包分发：`skills/agent-team-autonomy/SKILL.md`（任何会话按任务自动命中，或 `/code-studio` 手动加载）。

监听配置：`/code-studio-watch on|off|scan|interval <ms>`，或 `code_studio` 的 `watch` action。台账 `issues/`/`regions.json`、监听配置 `watch.json`、收件目录 `inbox/`、GitHub 绑定 `github.json`/`github-token`、范例库 `kb/` **全部在 `<repo>/.coordinate/`**（旧 `.coordinate/` 里还在用的这几样会一次性搬过来，台账/记忆留作历史）。均为运行产物，建议进 `.gitignore`。

### 建 PR（走本机 gh CLI，插件不留 key）

对某个 `DONE` 的 issue，`/code-studio-watch pr <issueId>`（或 `code_studio` 的 `pr` action / 工作室页「建 PR」按钮）会：

1. 校验目标目录是 git 仓库；
2. `gh auth status` 校验已登录（未登录会提示 `gh auth login`）；
3. 切到 `issue/<id>` 分支 → 有改动则 `add + commit` → `git push -u origin issue/<id>`；
4. `gh pr create --base main --head issue/<id> --title … --body …`，返回 PR 链接。

**前提**：装 `gh`（`winget install --id GitHub.cli -e`）并 `gh auth login -h github.com` 一次。凭据存在 gh 自己的 `hosts.yml`，插件**不保存任何 GitHub 凭据**。只建 PR，**不自动合并、不自动推 main**；冲突留给人处理。

### GitHub 源（从 GitHub Issues 拉单）

除了本地收件目录，也能直接绑一个 GitHub 仓库，把它的 open issues 当来源；配置落 `<repo>/.coordinate/github.json`。

- 会话里 `/code-studio-watch github owner/repo`（也接受完整 GitHub URL）→ 开；`github off` → 关。
- 私有仓库或想提额度：**手动存 PAT**。会话里 `/code-studio-watch token <pat>`，或在「工作室」页顶部的 **PAT** 一栏粘贴（password 输入框）点保存；`/code-studio-watch token off`（或点清除）删掉。
- PAT 单独存 `<repo>/.coordinate/github-token`（纯文本，仅本机），**不进 `github.json`、不进版本库**；`github.json` 里只记 `enabled/repo/labels/assignee/intervalMs`，面板只显示「已存/未存」，永远读不到明文。
- 也可在「工作室」页顶部的 **GitHub 源** 一栏填 `owner/repo` 点绑定。
- 拉取规则：只要 `state=open`、排除 PR；region/写域只取正文里的显式 `folders: src/a, src/b` 标记（或 `<!-- folders: … -->`），散文里的路径不抽。
- 轮询带 ETag（304 不重拉），默认 120s；`/code-studio-watch scan` 立即拉一次。
- 已派过的 issue 编号记在台账（`issues/<id>.json`），重复拉取不会重派。

**双向同步**：`source==='github'` 的 issue 结算后会把处理结果作为评论回写原 issue；建 PR 成功后把 PR 链接评论回去。**不自动关单**（要等 PR 合并，由人在 GitHub 上关，避免误关）。

### 外置 Agent 写入接口（HTTP）

除了让外部程序往 `<repo>/.coordinate/inbox/*.json` 丢文件，插件还在本机起了一个 HTTP 入口，程序化提交 issue：

```
POST http://127.0.0.1:<DSH 端口>/code-studio/intake
content-type: application/json
{
  "repo": "C:/path/to/your-repo",   // 或项目名；省略用当前会话 cwd
  "id": "77",                        // 可省，省略自动生成
  "title": "登录 token 过期不刷新",   // 必填（或 body 非空）
  "body": "在 src/auth/login.ts 加判空",
  "folders": ["src/auth"]            // 可省：只认显式 folders/正文标记，抽不到→ unrouted 兜底
}
→ 200 { ok:true, id:"77", status:"READY", unrouted:false, dir, inbox, file }
```

- 落盘走和 inbox 同一条路：规范化后写进该工作区的 `.coordinate/inbox/`，由该工作区 watcher 扫走派单（前提是 `/code-studio-watch on` 且工作区会话活着）。
- 校验：非 POST→405；body 非 JSON→400；缺 id 且无 fallback 时会补一个。
- 鉴权：若 host 的 `connection` 服务提供了 `requestRejection`，会先过它（浏览器来源的 CSRF 保护）；没有就靠本机回环地址。

### 工作区状态目录 `.coordinate`（索引 + 记忆 + 规则）

工作区根下的 `.coordinate/` 放**索引 + 记忆 + 规则 + 工作台账**（台账 `issues/`、区域表 `regions.json` 也在这里，一个工作区的状态集中一处，不东一堆西一堆），不放代码。

```
<工作区根>/.coordinate/
  index.json                     总账：仓库清单 + 各会话绑定
  issues/_meta.json              台账索引：version / queue / seq / revision / tombstones
  issues/<id>.json               每条 issue 一个文件（一实体一文件，改一条只落一条；选择区域后按 region 过滤展示）
                                 #163 之前是单文件 issues.json —— 老布局第一次写入时自动迁移，原文件改名
                                 issues.json.migrated-<ts> 留档
  regions.json                   区域台账：每个区域的文件夹 / 子会话 / 工作树 / issue 列表
  sessions/<sid>/session.json    单会话：绑了哪个仓库 / PR 目的地 / 状态目录
  sessions/<sid>/github.json     本会话绑的 GitHub 源（含 prRepo/prHeadOwner）
  sessions/<sid>/github-token    本会话 PAT（0600，不进版本库）
  directors/<directorKey>/memory.md    主管记忆（换会话接着读）
  directors/<directorKey>/state.md     主管自述：项目状态 / 下一步（开工注入）
  directors/<directorKey>/decisions.md 拍过的板 + 为什么（防反复）
  directors/<directorKey>/agents/<childId>.md  子 Agent 记忆（冷恢复用）
  directors/<directorKey>/regions/<slug>.md    某 region 再派单时的记忆
  memory/workspace.md            工作区级记忆（所有会话共享）
  memory/live.json               现场：在飞 / 等拍板 / 挂了 / 待开工（台账一写就刷新）
  memory/rules.json              工作区规则（可按角色过滤）
  repos/<owner>__<repo>/         需要插件代为 clone 时才用
```

> 旧的 `.codewrite/`、`.code-studio/` 已不再兼容：插件只认 `.coordinate/`，历史目录留原地不管。

### 用户级台账 `~/.dsh/coordinate`（`DSH_HOME` 重定位后去哪找）

会话登记 `marks.json`、面板仓库授权 `workspaces.json`、项目表 `projects.json`、Bot 绑定 `bindings.json` 是**用户级**的，不在工作区里。落点只有一处解析（`lib/coordinate-home.js`），优先级 `DSH_COORDINATE_DIR` > `$DSH_HOME/coordinate` > `~/.dsh/coordinate`，每次调用求值。

设了 `DSH_HOME`（且不是默认的 `~/.dsh`）后这四张表**整体搬到** `$DSH_HOME/coordinate`，旧 `~/.dsh/coordinate` 里的数据就成了孤儿。程序**不自动搬迁**（迁移是用户决定）：

- `workspaces.json`：唯一带**只读回退**的表。新位置没有文件、旧位置有时，`loadWorkspaces()` 读旧位置（`loadWorkspacesWithSource()` 报 `source:'legacy'`），面板照旧列出仓库；第一次写授权清单时新旧条目合并落进新位置，旧文件原样留着。`DSH_COORDINATE_DIR`（测试/调试用）设了就不回退，免得测试读到用户真实台账。
- `marks.json` / `projects.json` / `bindings.json`：不自动回退。要沿用旧数据就把文件手工移到 `$DSH_HOME/coordinate/`。
- **写永远只写新位置**：回退只发生在读上，不会出现旧位置被继续写、两张表各自为真。

- **记忆按主管归**：除 `memory/workspace.md` 外，记忆都在 `memory/directors/<directorKey>/` 下——键是「这个仓库的主管」（Agent 模式取会话链的根会话 id），不是当前会话 id。所以主管换会话，记忆不断；不同仓库的主管也不会串。子 Agent 的记忆挂在主管名下，随它一起走。
- **工作区规则**：用户口头提醒主管「以后别这样」时，主管用 `code_studio` 的 `rule` action 记下来，全 Agent / 指定角色 / 本会话 三种适用范围：

```
code_studio { action:"rule", op:"add", text:"跑测试前先 pnpm install", scope:"all" }
code_studio { action:"rule", op:"add", text:"审校只看契约不看风格", scope:"reviewer,security" }
code_studio { action:"rule", op:"list" }        // 看当前规则
```
  规则存 `memory/rules.json`（≤200 字/条、同文去重、超 50 条滚动归档），派单时按子 Agent 角色自动拼进 prompt，主管会话按 `director` 注入。只跟某个会话有关、换项目就不成立的，走会话记忆（`scope:"session"`）；跟角色绑死的固有纪律写进 `presets/code-editor/roles/<role>.md`。

- **自动创建**：不必手动建 `.coordinate`。以下任一操作会自动在**工作区根（会话 cwd）**建好骨架：
  打开工作室面板（`/code-studio-watch init`）· `code_studio submit|dispatch` 派单 · `code_studio action:"rule" op:"add"` 写规则 · `/code-studio-watch on` 开监听 · 绑 GitHub 源。
  纯读账（`issues` / `repos` / `code_check` / `code_state`）**不会**创建。要关掉自动创建：在 `cordis.patch.yml` 的 `code-studio` 条目里写 `config: { autoCreate: false }`；也可随时 `/code-studio-watch init` 手动建。

- **出厂规则**：`assets/default-rules.json` 随包带一批插件自身用法约束（堵机制不堵症状、路径先 resolve+normalize、证据日志入参压平…）。首次进入某个工作区时补进它的 `.coordinate/memory/rules.json`，每条 `source:"factory"`：
  - **身份认 `id`，不认正文**：每条出厂规则带不可变 `id`，迁移时按 `id` 判断装过没有，写进去的条目记 `factoryId`。
  - **只补缺**：同一 `id` 已存在就不动（保留你改过的正文、tags/scope/顺序），升级只补新增的那几条 —— 也意味着出厂措辞升级不会覆盖你手里那条。
  - **删过的不会回来**：用 `code_studio action:"rule" ruleOp:"remove"` 删掉的出厂规则按 `factoryId` 记进 `disabledFactoryRules`，之后不再补。补缺时读侧仍认旧的归一化文本键（老数据兼容，只为不复活已删条目）；无 `factoryId` 的 `source:"factory"` 老条目删除不记账，下次启动会被正文补回（已知上限）。
  - **不进预算裁剪**：出厂规则不是自动规则，`rulesSectionText` 的 2000 字预算只裁 `lesson:` 来源的自动规则。
  - 完全不想被迁移：`config: { disableFactoryRules: true }`。

### 多仓库工作区（一个工作区里有多个 git 仓库）

一个工作区（如 `D:\projects`）下可能有多个仓库（`D:\projects\my-repo`、`D:\projects\other`）。插件不再假设「工作区 = 一个仓库」：

- `code_studio { action:"repos" }` 列出工作区里发现的 git 仓库（有 `.git` 的子目录）。
- 派单时按 `issue.repo`（`owner/repo` 或目录名）或 `folders` 首段自动归属到某个子仓库；归属不到的留在工作区根。
- **PR fork 自动识别**：`git remote -v` 里同时有 `origin`（你的 fork）和 `upstream`（原仓库）时，PR 自动提上游、`--head` 用 origin 的 owner；也可用 `prRepo` / `prHeadOwner` 显式覆盖。
- 非 git 目录也能派单（跳过 worktree、就地改）；只有「建 PR」要求目录是 git 仓库。

### 会话级 GitHub 源 + 快速换会话继承

- **GitHub 源跟会话走，台账跟仓库走**：`/code-studio-watch github owner/repo`、`token <pat>` 现在写进 `sessions/<sid>/github.json` 与 `sessions/<sid>/github-token`（不再写工作区共享的 `.coordinate/github.json`）。同一工作区不同会话可各绑各的仓库/PAT，互不干扰。会话目录没有配置时回退读旧 `<workspace>/.coordinate/github.json`，老工作区免迁移。
- **快速换会话、继承记忆与绑定**：面板顶部「新建会话并继承」按钮（或命令 `/code-studio-watch inherit <newSid> [fromSid]`）会新建一个**干净会话**（带 `code-editor` 预设直接进入工作室模式），然后用 `inheritFrom` 指针把它的记忆/规则/GitHub 源/PAT **指向**旧会话目录 —— **不复制任何文件**，只新建一条会话记录。
- **在跑的任务一并接管**：继承时会把正在跑的子 Agent（`STUDIO_CHILDREN` 里归属旧会话的那些）重挂到新会话，它们结算后的记忆照常写进新会话（否则旧会话已只读、这些记忆会丢）。
- **一份记忆只给一个可写会话**：一旦继承，旧会话自动标 `readonly`（只读不写），新会话可读可写。这样同一份会话记忆不会被两个会话同时写乱。取消继承：`/code-studio-watch unlink`（或直接删 `index.json` 里那条 `inheritFrom`）。
- **面板「区域目录」**：左侧 issue 列表下方列出所有区域（名称 / 状态点 / issue 数 / 文件夹），点一下选中该区域第一条 issue —— 面板上一眼看清这个工作区拆成了哪几个区、各自在干什么。

### 面板外观（悬浮卡片 / 自定义背景 / 玻璃 / 折叠侧栏 / 监控条）

工作室内置网页是 **React + heroUI** 写的（源码在 `web/`，`npm run build:web` 用 Vite 打包到 `lib/web-dist/`，产物无 hash：`studio.js` / `studio.css`）。配色与卡片材质直接抄 NapCat WebUI 的 heroUI 深色 token（`--bg:#181819`、`--card:#26262b`、`--accent:#3b82f6`、圆角 16px、`backdrop-blur` 24px），改样式只改 `web/studio.css` 再 build。

右上角 **「⚙ 外观」** 打开一张可拖拽的悬浮卡片（拖标题栏移动，`✕` 关闭），改动即时生效并写进 `<工作区>/.coordinate/theme.json`：

- **强调色**：7 个预设色板（默认蓝 / NapCat 青 / 霓虹紫 / 森绿 / 琥珀 / 海洋 / 玫瑰）或取色器任选；自动派生 `-weak`（15% 透明底）与 `-line`（45% 描边），换任何颜色都不会把字配色到看不见。
- **背景**：三选 —— 跟随主题 / 纯色（任意 HEX）/ 图片。图片只接受 `http(s)://` 或 `data:image/`（其它协议直接丢弃，防 `javascript:` 注入），铺在整页并自动叠一层暗色蒙版保证可读。
- **整页渐变**：两枚色点 + 强度滑杆（0–100）。渐变铺满整页（不再只有左栏一条），强度调到 0 就是纯底色。
- **右栏悬浮玻璃**：右内容面板单独一块，可选底色 + 不透明度（0–100），底色留空即跟随主题卡片色；配合下面的玻璃开关，就是浮在背景上的一块磨砂板。
- **玻璃**：开关 + 模糊半径（0–30px）+ 饱和度（0–200%）。开启后数据源条 / 报告 / 图 / 监控卡 / 外观卡都走 `backdrop-filter` 磨砂。
- **圆角 / 密度（舒适·紧凑）/ 模式（跟随·亮·暗）**，一键恢复默认。
- **侧栏可收起**：标题左侧 `‹/›` 按钮把左侧「区域树」折叠，右侧工作区自动占满。
- **监控条**：六张卡片显示**工作室流程状态**（进行中 / 待派 / 已完成 / 异常 / 区域数 / 当前数据源），不是系统 CPU/内存这类资源占用。

## 目录

```
lib/                    index.js(注册·装配) index-paths.js index-compaction.js index-child-end.js dispatch.js executor.js ops.js runner.js packet.js session-roles.js
                        studio-store.js studio-memory.js studio-dispatch.js studio-watch.js
                        studio-dispatch-decide.js studio-dispatch-caps.js studio-dispatch-prepare.js
                        studio-dispatch-send.js studio-dispatch-bind.js studio-dispatch-land.js studio-dispatch-run.js
                        studio-github.js studio-pr.js studio-pr-create.js studio-pr-gh.js studio-pr-demo.js
                        studio-intake.js studio-route.js
                        studio-workspace.js studio-rules.js studio-repo.js studio-web.js studio-theme.js mcp.js
                        studio-review.js studio-review-identity.js studio-review-parse.js
                        studio-review-bounce.js studio-review-record.js
                        studio-worktree.js studio-gates-merge.js studio-gates-npm.js studio-ids.js
                        web-server.js web-server-targeting.js web-server-intake.js web-server-panel.js web-server-actions.js
skills/agent-team-autonomy/ SKILL.md（操作手册，bundled 扫描自动进技能目录）
```

回归网是 `npm test`（`test/*.test.mjs`，含真 git 全生命周期 `test/e2e-lifecycle.test.mjs`）。直接 `node lib/studio-*.js` 跑 demo 只对**仍带 `demo()` 的模块**成立（如 `lib/studio-factory-rules.js`）；`studio-dispatch` 的 demo 自检已由 `test/e2e-lifecycle.test.mjs` 承接（#91；#89 曾外迁的 `scripts/demo-dispatch.mjs` 已删）。

跑测试的落盘隔离：`npm test` 按文件隔离进程，每个文件经 `test/helpers/coordinate-home.mjs` 拿到自己的 `mkdtempSync` 落盘根。**只有需要同进程语义时**才用 `node --test-isolation=none --test "test/*.test.mjs"`：该模式全仓共用一个进程、一份落盘根，夹具要造「`marks.json` 是目录」这类坏落点，必须自带 `mkdtempSync` 目录并把 `DSH_COORDINATE_DIR` 临时指过去（范例 `test/marks-warn-dropped.test.mjs`），不许占共享根上的 `marks.json` —— 否则之后每个读它的用例都是 `EISDIR`。helper 启动时会把共享根的这个位置占成空表文件，并对继承来的、已被污染的根直接报 `测试污染`（#246）。模块级状态也会跨文件保留（`warnDropped` 去重表、清理节流窗口），夹具别假设自己是进程里第一个。

### 操作表（`lib/ops.js`）

派单、合并、中止这些能力只在一处定义，工具层与 HTTP 层都是它的薄适配器：

```js
OPS = [{ name, summary, params: [...], required: [...] }, ...]   // 17 个 op，唯一真相源
canonicalOp(name)      // 别名归一：submit -> dispatch, status -> mergeStatus
opSchema(name)         // 单个 op 的 JSON Schema
unionSchema(names)     // 一个工具承载多个 op 时用（code_studio / code_merge 的 parameters 由它生成）
genericSchema()        // code_op 与 HTTP 外部调用共用
createOpRegistry()     // register / run：查实现、校验必填、兜异常，返回 { ok, text, data? }
```

三个入口调的是同一份实现：

| 入口 | 形态 |
|------|------|
| `code_op` 工具 | `{ op: 'merge', id: '12' }` —— 17 个 op 都能走这一条 |
| 具名工具 | `code_studio`（13 个 action）、`code_merge`（3 个 action），参数表由 `unionSchema` 生成 |
| HTTP `POST <动作路由>` | `{ "op": "run", "name": "merge", "args": { "id": "12" } }` —— 外部 CLI Agent 用这个 |

`rule` 的子操作字段叫 `ruleOp`（`op` 已被操作名占用），旧的 `op` 仍兼容。

### 执行器接口（`lib/executor.js`）

派单与结算不绑宿主。`dispatchIssue` 只认执行器的四个方法，`handleChildEnd` 只吃中立的结束信息：

```js
start({ childId, label, prompt, cwd, route, signal }) -> { childId }
send({ childId, text, signal })
list({ signal }) -> [{ id }]
isLive(childId) -> boolean
onEnd(handler) -> unsubscribe          // 要结算就必须有
```

- `makeDshExecutor({ subagents, agents, parent })`：DSH 子 Agent。结束事件由 `ctx.on('subagent/end')` 喂给 `handleChildEnd`。
- `makeCliExecutor({ command, args })`：本机任意 CLI（claude / codex / 自写脚本），prompt 走 stdin、stdout 当报告、退出码当成败。

插件配置里给 `executor: { command: 'claude', args: ['-p'] }` 就整条切到 CLI 执行器（结束事件改由子进程退出喂），不给仍是 DSH 子 Agent。

换执行器不影响 region / issue / 副本 / 待合并区那一整套流程。

### MCP：给外部 CLI 用（`lib/mcp.js`）

不开 DSH 宿主，也能让 Claude Desktop / codex 之类支持 MCP 的客户端直接操作工作室。零依赖，一个本地进程：

```bash
node lib/mcp.js --root /abs/path/to/repo     # 省略 --root 用 cwd；自测：node lib/mcp.js
```

- 形态：stdin/stdout NDJSON JSON-RPC（MCP stdio 传输），**不监听端口、不联网**，调试输出只走 stderr。
- `tools/list` 由 `lib/ops.js` 的 `OPS` 表自动生成（一个 op 一个工具，17 个），`tools/call` 只是转给同一份操作表 —— 不存在第二份工具定义。
- `work` 取 `args.work`，没给就用 `--root`；工具异常一律回 `isError:true`，不会把 stdio 流搞挂。
- 资源：`code-studio://skill`（本包的 SKILL.md）与 `code-studio://role/<role>`（角色卡）。SKILL.md 与角色卡按插件自身位置解析，与 `--root` 无关。

```bash
# Claude Code
claude mcp add code-studio -- node /abs/path/dsh-agent-team-autonomy/lib/mcp.js --root /abs/path/to/repo
```

```toml
# codex: ~/.codex/config.toml
[mcp_servers.coordinate]
command = "node"
args = ["C:/abs/path/dsh-agent-team-autonomy/lib/mcp.js", "--root", "C:/abs/path/to/repo"]
```

`dispatch` / `pr` / `watch` 这类要宿主的 op 在无宿主进程里会拿到失败回包（`isError:true`，说明缺哪个能力），不会静默成功。


## 复用说明（ponytail）

`dispatch.js` / `session-roles.js` 两份从 novel 插件逐字搬来，只改了状态目录前缀（`.coordinate/`）与工具名。不为一个常量复制整份模块，也不重造已有的编排逻辑。

## 与独立插件的边界

提示词注入（原「破障」）已拆到独立包 @whitegamerzzz/dsh-plugin-pozhang，本仓库不携带、不引用、不降级加载任何相关代码。

## 已知坑（踩过的）

- **宿主加载插件的权威清单是 profile 的 `package.json`，不是 cordis.patch.yml**。改名（`dsh-plugin-code-studio` → `dsh-agent-team-autonomy`）时只改了 junction 与 patch.yml，profile `package.json` 的 `dependencies` 与 `dsh.bundles` 还写着旧名（指向已不存在的旧路径）→ 宿主按清单解析不到，整个插件被静默跳过：工具/命令/侧栏/webServer 全部消失，且 patch.yml 里补回 insert 块也没用。改插件包名必须同步三处：①junction/node_modules 目录名 ②profile `package.json` 的 `dependencies` + `dsh.bundles` ③profile `cordis.patch.yml` 的 insert `name`。
- `saveGithubTo(dir, …)` 的 `dir` 是「放配置的目录」不是仓库根——对仓库绑定要用 `saveGithub(repoRoot, …)`，落盘 `<repoRoot>/.coordinate/github.json`；误把工作区根传进去会在工作区根散落一个 github.json，带偏面板的仓库列表。
- 宿主无插件热重载：改 `lib/`（尤其工具注册、cordis patch）必须完全退出 DSH 宿主进程再启动，刷新页面/关窗口不算。

## 仓库侧状态

跑起来后仓库根会出现 `.coordinate/`：`issues/`（台账，一实体一文件 + `_meta.json`）/`regions.json`、`github.json`/`github-token`（GitHub 绑定）、`watch.json`/`inbox/`（监听来源）、`kb/`（范例库）、`memory/`（主管锚点 + `live.json` 现场）、`directors/<directorKey>/`（记忆）、`sessions/<sid>/`（会话绑定）、`letters/`（信箱）。升级前的老目录（`.coordinate/`、`.code-studio/`）不会再被读或写。都是运行产物，建议进 `.gitignore`（本仓库已默认忽略）。

## 许可

MIT。见 [LICENSE](./LICENSE)。
