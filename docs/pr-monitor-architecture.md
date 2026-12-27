# PR 模式运行状态监测：架构与接线设计（#313 前置设计，未实现）

> **已被取代（#317）**：本文的 PR 状态监控部分由 `docs/forge-wiring-design.md` 的 Forge 接线设计取代
>（PR 状态观测归 DSH Forge，自建 CI 面板/失败通知/轮询提醒/健康度字段已砍）；文中 issue 同步相关内容仍保留有效。

> 行号按本单提交 `7dd5dca` 取（`lib/auto-merge.js` 因 #364 增删而移位，改动前按 main `c273528`；本文件所有 `lib/...:行` 均为该提交的坐标）。
> 状态：**设计稿，供用户评审**；本单只落文档，不改任何代码。实现拆分与验收见 §7、§8。

一句话：**把「PR 在 GitHub 上发生了什么」变成「台账里有字段、失败只通知一次、过期会被看见」**——复用现有 `runGithubSync` / `reconcile` / `evaluateAutoMerge` / 心跳 / 面板，不新建存储，不把运行态写进手写字段。

---

## 1. 现状断点（对照 #313 五条验收）

| # | 断点 | 现场（main c273528） | 后果 |
|---|---|---|---|
| B1 | watcher 未启用时无轮询、无提醒 | `ensureWatcher` 只在本地 `watch.enabled` 或会话 GitHub `gh.enabled` 都为假时直接 `delete` 定时器（`lib/watcher-poll.js:54-60`）；触发点全是手动命令/面板动作（`lib/watcher-command.js:38-71` 的 watch 命令、`lib/web-server-actions.js:97-110` 的面板动作、`lib/tools-concerto-pr.js:109` 属于 `watchAction`，其定义在 `:79`）。PR 模式建 PR 的 `submitPrForIssue`（`lib/concerto-pr-create.js:215-246`）及其调用方 `lib/tools-merge.js:144-156`、`lib/index.js:89-98` 均不调 `ensureWatcher`。进程重启/会话恢复不会自动重装定时器 | 配置写着 enabled，进程里却没在转；PR 合并后本地停在 REVIEW、副本不清理，无人知道 |
| B2 | CI/PR 运行状态不落账 | `runGithubSync` 会经 `readPrFor`（`lib/watcher-sync.js:31-35`）调用 `gh pr view --json …statusCheckRollup`（`lib/concerto-github-read.js:211-226`），但 `pr` 只交给 `reconcile`（只认 merged/closed，`lib/remote-sync.js:212-237`）与 `prCandidates`（自动合并资格）；`pending/running/success/failure`、失败 check 名、`mergeable`、`reviewDecision`、观测时间都不进台账 | 面板/心跳看不到 CI 失败或冲突 |
| B3 | 无失败通知 | 轮询的唤醒只有两路：`wakeOnNewIssues`（仅新导入的 issue，`lib/watcher-poll.js:77`、`:129-132`）与 `wakeOnLetters`（`:142-150`）；`tick` 对同步结果只取 `retryAfterMs` 与 `created`，单发异常被 `catch {}` 吞掉（`:72-77`、`:95`） | CI 失败、冲突、review required、auto-merge 排队/失败无人被叫醒 |
| B4 | 资格判定口径与失败原因不落账 | `evaluateAutoMerge` 返回的 `reason`（`lib/auto-merge.js:42-81`）只在 `requestAutoMerge` 当轮返回值里（`lib/auto-merge.js:149-221`）；`gh.autoMerge` 默认 false（`README.md:77`；`README.md:87` 的 `autoMerge` action 也要求 `autoMerge=true` 才排队），本地审校 PASS ≠ GitHub `reviewDecision===APPROVED` | 不知道「为什么没自动合」；`autoMergeStatus/autoMergeEnabledAt/autoMergeHeadSha` 在排队成功时写（`lib/auto-merge.js:210`），而 update-branch 只有**读到新 head 之后**才落 `autoMergeHeadSha` 并计费（`lib/auto-merge.js:190-192`）；读不到就落 `autoMergeUnverifiedAt`（`lib/auto-merge.js:178`）等人看一眼 |
| B5 | 同步健康度不落盘 | `runGithubSync` 的多个失败早退分支（`lib/watcher-sync.js:149`、`:153`、`:162`）不写 `saveSyncState`（只在 `:256` 成功路径写 `{didFullList, since}`）；存储层 `loadSyncState`/`saveSyncState` 只认这两个字段，且 `saveSyncState` 是整条替换 `data.sync[id] = next`（`lib/remote-store.js:65-79`） | 重启后分不清「没开」「在转」「失败了在退避」「卡死了」 |

---

## 2. 系统数据流（现状 + 新增接线点用「★」标出）

```mermaid
flowchart TD
  subgraph CFG["配置（磁盘，既有）"]
    W["&lt;repo&gt;/.Concerto/watch.json<br/>本地收件开关"]
    G["&lt;repo&gt;/.Concerto/sessions/&lt;sid&gt;/github.json<br/>enabled / repo / labels / assignee / intervalMs / autoMerge"]
  end

  subgraph TRIG["启动触发（仅手动进入点，◆=断点 B1）"]
    T1["/concerto-watch on|off|github|token"]
    T2["面板 watchOn / github / githubOff"]
  end

  T1 --> EW
  T2 --> EW
  W --> EW
  G --> EW

  EW["ensureWatcher(dir, parent)<br/>lib/watcher-poll.js:54<br/>key = canonical(dir)::sid"] --> WATCH["WATCHERS Map（进程内）<br/>lib/watcher-poll.js:24"]
  WATCH -->|"间隔 = min(intervalMs)，最低 10s（:63）"| TICK["tick() lib/watcher-poll.js:65-97"]
  TICK -->|"watch.enabled"| SCAN["runScan 本地收件"]
  TICK -->|"gh.enabled 且到点且不在退避"| SYNC["runGithubSync lib/watcher-sync.js:143"]

  SYNC --> FETCH["fetchSince 拉 issue"]
  SYNC --> PR["fetchPrByNumber<br/>gh pr view --json 含 mergeable / reviewDecision / reviews / statusCheckRollup<br/>lib/concerto-github-read.js:211-226"]
  FETCH --> REC["reconcile(local, remote, pr)<br/>lib/remote-sync.js:158-240"]
  PR --> REC
  REC -->|"pending actions（updateSnapshot / setStatus / newAttempt / missing）"| APPLY["applyRemoteActions → upsertIssue<br/>lib/watcher-remote.js:120-164"]
  APPLY --> LEDGER[("&lt;repo&gt;/.Concerto/issues/&lt;id&gt;.json<br/>台账")]
  APPLY --> LABEL["syncWatcherStatusLabels<br/>status:* 回写 GitHub（lib/watcher-sync.js:82-137）"]
  APPLY --> CLEAN["cleanupMergedPrCopies<br/>DONE+remoteMerged → 清副本/删分支<br/>lib/watcher-sync.js:45-65、:239"]

  PR -->|"★ 纯函数摘要：ciState / 失败 check / mergeable / reviewDecision / observedAt"| MON["prMonitorPatch(local, pr, gh)<br/>★ 新增 lib/pr-monitor.js（纯，不写盘）"]
  MON -->|"★ 只写变化的运行态字段"| LEDGER
  PR -->|"evaluateAutoMerge（只读）"| EVAL["★ autoMergeEligible + autoMergeReason<br/>复用 lib/auto-merge.js:42-81"]
  EVAL --> LEDGER
  EVAL -->|"ok 且 gh.autoMerge=true（既有）"| AM["requestAutoMerge → gh pr merge --auto …<br/>lib/auto-merge.js:149-221"]
  AM -->|"写 autoMergeStatus=queued<br/>(既有唯一写入方)"| LEDGER
  AM --> GH["GitHub PR"]

  SYNC -->|"◆=B5 每次退出（成功/失败）都记"| HEALTH["★ sync[key].health<br/>&lt;repo&gt;/.Concerto/bindings.json 既有 sync 段<br/>lastAttemptAt / lastOkAt / lastCode / lastReason / consecutiveFailures / retryAfterMs"]
  SYNC -->|"★ 串行段内：产 notices（纯数据）→ deps.deliverNotice → env.promptText<br/>（tick 注入；未注入的调用方只产不投）"| WAKE["★ 同一 syncKey 串行段内完成<br/>查指纹 → 投递 → 记指纹；去重表 sync[key].notices"]
  WAKE -->|"投递成功才落指纹"| HEALTH
  WAKE -.->|"投递失败只落 warning + 退避"| WARN["runtime/remote-writeback-warnings.jsonl<br/>lib/watcher-remote.js:26-39"]
  TICK -->|"仅 created 非空（既有）"| WAKE1["wakeOnNewIssues"]
  TICK -->|"仅新来信（既有）"| WAKE2["wakeOnLetters"]

  LEDGER --> HB["collectRisks / buildHeartbeatText<br/>lib/concerto-heartbeat.js:107-194"]
  HEALTH --> HB2["★ 面板 API /state"]
  LEDGER --> PANEL["API /state 聚合<br/>lib/web-server-panel.js:97-136"]
  WATCH -->|"★ 只读查询 watcher 是否在转"| PANEL
  HEALTH --> PANEL
  PANEL --> UI["web/src/App.jsx<br/>issue 详情/监控条"]
  GH -.->|"PR 合并/关闭/CI 变化"| PR
```

图例：
- **B1**：`ensureWatcher` 只在手动动作里被调（watch 命令、面板动作、`watchAction`）；建 PR（`submitPrForIssue`）不触发它。没有任何「启动/会话恢复重建定时器」的机制。面板 `/state` 当前只回 `{issues, repos, watch, githubByRepo, github, hasToken}`（`lib/web-server-panel.js:130`），没有「在不在转」。
- **B2/B4**：`pr` 数据已经拉到手（`lib/concerto-github-read.js:217` 的 `--json` 字段列表），缺的只是「摘要 → 台账字段」这一层纯投影，以及把 `evaluateAutoMerge` 的判定结果也存下来。
- **B3**：`tick` 没有第三路唤醒；`runGithubSync` 返回值里的失败/阻塞没有承载结构。
- **B5**：`loadSyncState/saveSyncState` 是 `bindings.json` 的既有 `sync` 段（`lib/remote-store.js:19`、`:65-79`）；只扩字段，不新建文件。注意现有 `saveSyncState` 是整条替换（`:76`），扩字段前必须先改成合并写，见 §4.2。

---

## 3. PR / CI 状态机

### 3.1 本地 issue 生命周期（含 PR 出口；触发者写在迁移上）

```mermaid
stateDiagram-v2
  [*] --> READY
  READY --> RUNNING: dispatch（人工 / 收件轮询 / 调度器）
  RUNNING --> REVIEW: 实现者结算（worker）
  RUNNING --> FAILED: 失败
  FAILED --> READY: 返工 / 重开（人工）
  REVIEW --> APPROVING: 合并闸要求人工放行（code_merge 闸）
  APPROVING --> REVIEW: 人工 approve
  REVIEW --> READY: 合并闸失败退返工（人工 / 自动）
  REVIEW --> DONE: 本地合并 landMerge（非 PR 模式，人工 / 自动）
  REVIEW --> REVIEW: PR 模式过闸 → submitPrForIssue 推送分支并建 PR<br/>（人工 code_merge 或插件自动路径），status 保持 REVIEW
  REVIEW --> DONE: PR 在 GitHub 合并（watcher reconcile, remoteMerged=true, mergeCommit）<br/>随后 cleanupMergedPrCopies 清副本、删本地分支
  REVIEW --> READY: PR 关闭未合并（watcher reconcile；标签真源优先时除外）
  DONE --> READY: 远端 issue 重开（watcher reconcile：newAttempt，attempt+1）
  DONE --> [*]
```

> 迁移出处：PR 模式过闸 `lib/concerto-gates-merge.js:1179-1194`、`lib/tools-merge.js:144-156`、`lib/index.js:89-98`；merged→DONE / closed→DONE / closed-unmerged-PR→READY / 重开 → `lib/remote-sync.js:202-237`；DONE 后清理只在轮询里（`lib/watcher-sync.js:45-65`、`:239`），**不**在 PR 创建时发生。

### 3.2 PR 监测子状态（只由 watcher 观测写入；不参与本地状态判定）

```mermaid
stateDiagram-v2
  direction LR
  state "PR 观测快照（每轮 gh pr view）" as SNAP {
    [*] --> CI_None
    CI_None --> CI_Pending: checks 出现 QUEUED / IN_PROGRESS / PENDING
    CI_Pending --> CI_Success: 全部 SUCCESS，或 SKIPPED/NEUTRAL
    CI_None --> CI_Success: 首轮即全通过
    CI_Pending --> CI_Failure: 任一 FAILURE / FAILED / ERROR / CANCELLED / TIMED_OUT / ACTION_REQUIRED / STARTUP_FAILURE
    CI_Success --> CI_Failure: 新提交 / 重跑失败
    CI_Failure --> CI_Pending: 重跑 / 新提交
    CI_Failure --> CI_Success: 修复后全通过
    CI_None --> CI_Failure: 首轮即有失败
  }
  note right of SNAP
    同一快照同时记录（每轮一起更新，字段只写变化）：
    mergeable = MERGEABLE | CONFLICTING | UNKNOWN
    reviewDecision = APPROVED | REVIEW_REQUIRED | CHANGES_REQUESTED | …
    observedHeadSha / observedAt
    autoMergeEligible / autoMergeReason（复用 evaluateAutoMerge 的 reason 码）
    autoMergeSource = plugin | manual | none（按台账 autoMergeStatus=queued 且 head 匹配判定）
  end note
```

```mermaid
stateDiagram-v2
  direction LR
  state "auto-merge 资格（纯评估，每轮；未排队不改本地 status）" as AM {
    [*] --> Blocked: 每轮 evaluateAutoMerge(issue, pr, {enabled:true, repo:gh.repo})<br/>autoMergeReason = ok ? 'eligible' : verdict.reason（与 gh.autoMerge 开关无关）
    Blocked --> Blocked: reason ∈ identity-mismatch / not-open / draft /<br/>mergeable-unknown / conflicts / missing-label / review-required / changes-requested /<br/>independent-approval-required / ci-empty / ci-failed / ci-pending
    Blocked --> Eligible: 条件全部满足（evaluateAutoMerge ok）
    Eligible --> Blocked: 条件失效（新提交 / 取消批准 / CI 转红）
    Eligible --> Queued: gh.autoMerge===true 时 requestAutoMerge：gh pr merge --auto --squash --match-head-commit 成功<br/>写 autoMergeStatus=queued / autoMergeEnabledAt / autoMergeHeadSha
    Eligible --> Queued: mergeStateStatus=BEHIND 时先 gh pr update-branch 一次 → 重读 headRefOid → 用新 sha 排队<br/>（新 head 落 autoMergeHeadSha；换 head 后重取整份 PR 再评一遍才排队）
    Eligible --> Rejected: update-branch 失败（update-branch-failed）/ 改了 head 但没读回新值（head-change-unverified）/<br/>换 head 后重取整份 PR 失败（reread-failed）/ update 后成真冲突（MERGE_CONFLICT）/<br/>本轮 update 超预算（update-limit）/ gh merge 失败（merge-command-failed）<br/>六者都只存在于返回值，不落 `autoMergeReason`（台账进度位只有 autoMergeUpdates / autoMergeUnverifiedAt）
    Rejected --> Eligible: 下一轮仍满足条件时重新评估并重试（现状：失败不落账、不跨轮抑制；仅通知按指纹去重）
    Queued --> Merged: GitHub 执行合并 → PR MERGED<br/>watcher reconcile → DONE + 清副本
    Queued --> Eligible: PR 新 head / autoMergeRequest 被撤销
    Merged --> [*]
  }
```

> `autoMergeEligible = gh.autoMerge===true && verdict.ok`（开关没开时恒 false，插件不会排队）；`autoMergeReason` 恒为本轮 PR 条件的判定码，与开关无关，供面板/通知回答「为什么没自动合」。`disabled` 不进入 `autoMergeReason`（评估恒传 `enabled:true`）；`update-branch-failed` / `head-change-unverified` / `reread-failed` / `MERGE_CONFLICT` / `update-limit` / `merge-command-failed` 也不进入，它们只来自 `requestAutoMerge` 的返回值。
>
> **BEHIND 与身份认两种**（本单落地）：`mergeStateStatus=BEHIND` 时先 `gh pr update-branch <n> --repo <slug>` 一次、`gh pr view --json headRefOid,mergeStateStatus,mergeable` 重读（最多 3 次）、再用**新 sha** 排队（旧 sha 的 `--match-head-commit` 会挡住）。身份只认两种：`pr.headRefOid === issue.headSha` 或 `=== issue.autoMergeHeadSha`（`lib/auto-merge.js:21-23`）；都不认 → `identity-mismatch`（零命令、不 update，避免合并没人审过的新提交）。**没有第三种身份，也没有跨轮认领**：本轮的 update 只有在我们亲手读到新 head 之后才写进台账（`lib/auto-merge.js:178`），所以「我们改过、却没读回值」的 head 永远不会被后者冒充成「审过的 head」。update 产生的新 head 落进 `autoMergeHeadSha`，第二轮（head 已等于它）既不 update 也能继续排队；若那时又 BEHIND，就以上一轮 head 为起点再 update 一次，链条不断。
>
> **读到的 head 必须真的变了。** `gh pr view` 紧跟在 `update-branch` 之后会回放缓存里的旧 head，所以判据不是「读到非空」而是「读到的 sha ≠ update 之前的 sha」（`lib/auto-merge.js:95-121`）：相等就等 `REREAD_DELAY_MS`（默认 1000ms，测试传 0）再读，3 次都没换成走半步分支。用旧 sha 当新 head 会把「分支还 BEHIND」记成「已换 head」并锁着旧 sha 排队——假成功比失败更难查。
>
> **半步失败（update 成功、新 head 没读回来）只上报一次，不自愈。** 写 `{autoMergeUnverifiedAt: <iso>}` 后返回 `head-change-unverified`（这次 update 没读回 head，不计费）（零 merge 命令、带 `stderrTail`），详情文案指向人工出口：`git log` 确认分支 head，或 `code_op set` 重开单（`lib/auto-merge.js:175-184`）。此后只要 `autoMergeUnverifiedAt` 还在，同一个 `identity-mismatch` 会被改写成 `head-change-unverified`（`lib/auto-merge.js:155-163`）——它读起来是「需要人看一眼」，不是「没人审过」。**为什么不做恢复路径**：把「重读到什么就认什么」放进自动合并，等于让一条没人审过的提交自己取得排队资格；要保住审计又不断链条，就得引入跨轮认领状态机与超时，代价远大于它省下的那一次人工确认。
>
> **换 head 必须重新取数再评。** update 成功后先 `fetchPrByNumber` 重取整份 PR（`reviewDecision`/`statusCheckRollup`/`mergeable`/`mergeStateStatus` 都是新 head 的），再跑一次 `evaluateAutoMerge`，通过才排队（`lib/auto-merge.js:194-201`）。所以新 head 上失效的批准或转红的检查在本端就会被发现，不指望分支保护兜住。重取失败回 `reread-failed`（head 已知、无需人工确认，下一轮继续评估），失败原因放 `detail`、不塞进 `stderrTail`（那是 gh 自己的输出）。
>
> **预算计费点必须与它要防的危害同一动作**：`autoMergeUpdates` 记的是「上次不需要 update 之后，已经**真的发出**过几次 update」（`lib/auto-merge.js:39`）——它防的是我们反复触发 CI 重跑，所以**只在 update 成功时计费**（`lib/auto-merge.js:190-192`），失败一律不扣：两次网络失败的 update 不重跑 CI，不该把预算吃光，否则 GitHub 恢复健康后第三次 update 也永久 `update-limit`，无自愈、无人工出口。归零有两个自然边界——**本次不需要 update**（读到 `CLEAN`/`MERGEABLE`，`lib/auto-merge.js:202-205`）与成功排队（`lib/auto-merge.js:210`）。`update-limit` 只在真要发 update 的那一刻判（`lib/auto-merge.js:170-172`）：已 `CLEAN` 的 PR 哪怕预算耗尽也照常排队。不用「最近 30 分钟滚动窗口」是因为那要落时间戳数组并把时钟引进判定；而 `issue.headSha` 只在建 PR 时写一次、真实流程里回不到它，所以「head 回到 headSha 才归零」等价于终生 2 次。上限 2 次（`lib/auto-merge.js:11`）。
>
> **为什么不是「同 head 不再 update」**（偏离任务书第 4 步）：字面写法把「update 完主干又前进、head 又被 GitHub 换掉」永久卡在 `update-limit`，因为下次我们读到的 head 已经不是上一轮那个。现在改成「连续成功 update 计数、上限 2，观察到不需要 update 或成功排队归零」，既挡住反复重跑 CI，又不会把正常前进的 PR 判成死单。
>
> **失败码**：update 本身失败 `update-branch-failed`、改了 head 却没读回新值 `head-change-unverified`、换 head 后重取整份 PR 失败 `reread-failed`、update 后现场变真冲突 `MERGE_CONFLICT`、gh merge 失败 `merge-command-failed`——带 gh 输出的那几个带 500 字 `stderrTail`，工具边界 `code_op action=autoMerge` 原样透出；`update-limit` 与 `MERGE_CONFLICT` 是本端判定，`stderrTail` 为空串。**`conflicts`（评估期看 `mergeable`/`mergeStateStatus`）与 `MERGE_CONFLICT`（update 后复核现场）是同义码的两个面，消费方两个都要认。**`mergeable-unknown` 是评估期的独立码：GitHub 还在算（`update-branch` 之后会短暂这样）时说「冲突」是假话，它是零命令等待，下一轮自然收敛。

**触发者口径**（写清楚，防止实现时混写）：
- 所有 `prMonitor*` 字段的唯一写入方 = `runGithubSync`（经 `upsertIssue`），来源只有 `gh pr view` 的真实返回；失败的 `readPrFor` 不写任何快照（保留旧值，靠 `observedAt` 过期暴露）。
- 本地 `status` 的唯一写入方仍是既有的 `reconcile` 动作 / 合并落地序列，监测层**永远不写** `status`。
- `autoMergeStatus/autoMergeEnabledAt/autoMergeHeadSha/autoMergeUpdates/autoMergeUnverifiedAt` 的唯一写入方仍是 `requestAutoMerge`（`lib/auto-merge.js:149-221`）；监测层只写 `autoMergeEligible/autoMergeReason/autoMergeSource`（观测值）。
- 人工动作（`gh pr merge`、GitHub 页面操作）通过下一轮 `gh pr view` 被观测到，不在插件里造第二套状态。

---

## 4. 落账字段与唯一写入方

### 4.1 issue 台账新增运行态字段（全部平铺在 issue 上，不嵌套、不动手写字段）

| 字段 | 取值 | 唯一写入方 | 说明 |
|---|---|---|---|
| `prObservedAt` | ISO 时间或空串 | `runGithubSync`（`applyPrMonitor`） | 最近一次成功读到该 PR 的时间；**心跳/面板判过期就看它** |
| `prObservedHeadSha` | commit sha 或空串 | 同上 | 观测时 `pr.headRefOid`；与 `issue.headSha` 不一致时面板提示「PR 有新提交，本地审校绑定旧提交」 |
| `ciState` | `none` \| `pending` \| `success` \| `failure` | 同上 | 归类规则与 `evaluateAutoMerge` 同源（见 §8.2 S0 的单一分类函数 `classifyPrChecks`）；`statusCheckRollup` 缺失/非数组/空数组 → `none` |
| `ciFailedChecks` | string[]（去重、排序、上限 20） | 同上 | 失败项名称取 `name ?? context ?? workflowName ?? '(unnamed)'`；状态只有非失败/非成功时为空数组 |
| `prMergeable` | `MERGEABLE` \| `CONFLICTING` \| `UNKNOWN` | 同上 | `null`/缺字段/其他 → `UNKNOWN` |
| `prReviewDecision` | string（GitHub 原值，如 `APPROVED`/`REVIEW_REQUIRED`/`CHANGES_REQUESTED`），缺失为 `''` | 同上 | 不翻译，展示层映射中文 |
| `autoMergeEligible` | boolean | 同上 | `gh.autoMerge===true && verdict.ok`——插件本轮是否会去排队；开关没开时恒 false |
| `autoMergeReason` | string：`'eligible'` 或 `evaluateAutoMerge` 的失败码（不含 `'disabled'` 与队列侧码 `'update-branch-failed'`/`'head-change-unverified'`/`'reread-failed'`/`'MERGE_CONFLICT'`/`'update-limit'`/`'merge-command-failed'`） | 同上 | 每轮恒以 `evaluateAutoMerge(issue, pr, {enabled:true, repo:gh.repo})` 计算（与 `gh.autoMerge` 开关无关，供面板/通知读「为什么没自动合」）；`ok` 写 `'eligible'`；失败码直接复用 `lib/auto-merge.js:42-81`，不另造一套。队列侧六码都不是本字段取值（见 §5.1） |
| `autoMergeSource` | `plugin` \| `manual` \| `none` | 同上 | 判定：PR 有 `autoMergeRequest` 且台账 `autoMergeStatus==='queued'` 且 `autoMergeHeadSha===pr.headRefOid` → `plugin`；有 `autoMergeRequest` 但不匹配 → `manual`；无 → `none` |
| `autoMergeUpdates` | number（默认 0） | `requestAutoMerge` | 上次不需要 update 之后已**成功发出**几次 update（失败的 update 不计费），上限 2（`lib/auto-merge.js:11`）；**本次不需要 update**（`CLEAN`/`MERGEABLE`）或成功排队时归零。`autoMergeSource` 判 `plugin` 时它应为 0 |
| `autoMergeUnverifiedAt` | ISO 时间或空串 | `requestAutoMerge` | 非空 = update-branch 已改掉分支 head、新值没读回来（`lib/auto-merge.js:178`）。此时一律回 `head-change-unverified` 等人处理；读到新 head 或排队成功即清空 |

**「只写变化字段」的机制**（防噪声写、防覆盖）：纯函数 `prMonitorPatch(local, pr, gh)` 返回**只含将要变化字段**的 patch；无变化返回 `null`，调用方不调 `upsertIssue`。patch 永远不含 `status`/`executionStatus`/`report`/`reviewNote` 等手写或状态字段，与同轮 `applyRemoteActions` 的写入互不覆盖（`upsertIssue` 按 id 合并字段）。

**不改手写字段**：`report`、`reviewNote`、`title`、`body`、`tags`、`progress` 一律不写；监测信息只进上表专用字段与面板/心跳派生视图。

### 4.2 同步健康度（复用 `bindings.json` 的 `sync` 段，不新建存储）

`sync[key]` 已有 `didFullList` / `since`（`lib/remote-store.js:65-79`，`key` 由 `lib/watcher-sync.js:147` 生成：`canonical(dir)::sid::repo::labels::assignee`）。扩一个 `health` 子对象：

```json
{
  "didFullList": true,
  "since": "2026-12-18T10:00:00.000Z",
  "health": {
    "lastAttemptAt": "2026-12-18T10:02:00.000Z",
    "lastOkAt": "2026-12-18T10:02:00.500Z",
    "lastResult": "ok",
    "lastCode": "",
    "lastReason": "",
    "consecutiveFailures": 0,
    "retryAfterMs": 0,
    "updatedAt": "2026-12-18T10:02:00.500Z"
  },
  "notices": {
    "12:ci-failed": { "fingerprint": "abc1234|build (ci),lint", "at": "2026-12-18T10:02:00.600Z" }
  }
}
```

| 项 | 含义 | 唯一写入方 |
|---|---|---|
| `health.lastAttemptAt` | 每次进入 `runGithubSync` 的尝试时间（含早退） | `runGithubSync` 统一出口（成功/失败都写；`lib/watcher-sync.js:149/153/162` 早退路径也要写） |
| `health.lastOkAt` | 最近一次成功轮次（`ok:true`） | 同上 |
| `health.lastResult` / `lastCode` / `lastReason` | `ok` / `failed` / `skipped` + 错误码（`NO_REPO`、`PR_UNAVAILABLE`、`NETWORK` 等）+ 截断 200 字原因 | 同上 |
| `health.consecutiveFailures` | 连续失败次数；成功清零 | 同上 |
| `health.retryAfterMs` | 本轮 GitHub 给的退避（`runGithubSync` 返回的 `retryAfterMs`，见 `lib/watcher-sync.js:260`） | 同上 |
| `notices[<issueId>:<kind>]` | 已成功投递的通知指纹（见 §5） | `runGithubSync` 串行段内（tick 注入的 `deliverNotice` 投递成功后经 `recordNotice` 写入）——与 health 同处一个 `sync` 段但不同键 |

实现要求：
- **存储层必须改合并写，不能沿用整条替换**：现状 `saveSyncState`（`lib/remote-store.js:70-79`）执行 `data.sync[id] = next`（`next` 只有 `didFullList/since`），而成功路径 `lib/watcher-sync.js:256` 每轮都调用它。按现状扩字段，已写入的 `health`/`notices` 会被每轮成功同步清空——健康度丢失、通知指纹丢失、同一失败每轮重发。实现要求：
  - `saveSyncState` 改为**只更新 `didFullList`/`since`、展开保留同 entry 的其它子键**：`data.sync[id] = { ...(data.sync[id] ?? {}), didFullList: next.didFullList, since: next.since }`；返回值保持 `{didFullList, since}`（现有唯一调用 `lib/watcher-sync.js:256` 兼容；`:158` 的 `loadSyncState` 语义不变）。
  - `loadSyncState` 保持只回 `{didFullList, since}` 不改；新增 `loadSyncEntry(repoRoot, key)` 返回整条 entry（含 `health`/`notices` 及其它子键），供健康度/通知层/面板读。
  - `recordSyncHealth(repoRoot, key, patch)`、`recordNotice(repoRoot, key, noticeKey, fingerprint)`、清理通知的 `clearNotice(repoRoot, key, noticeKey)` 统一经 `updateSyncEntry(repoRoot, key, fn)` 做「读整条 → 只改对应子键 → 写回」，不碰 `didFullList/since`。
  - 断言：`saveSyncState` 写入后，`recordSyncHealth` 与 `recordNotice` 各写一次，再用 `saveSyncState` 推进 `since`——`health` 与 `notices` 必须原样保留。
- `runGithubSync` 拆成「外层薄壳记 health + 内层原逻辑」，所有返回路径都经外层落一次 health，不在每个 `return` 处手写。
- `syncKey` 的生成抽成共享纯函数（如 `githubSyncKey(dir, sid, gh)`），`watcher-sync.js` 与面板 `/state` 共用同一公式，避免两处各拼一份键导致面板读不到健康度。

### 4.3 不变量（实现时逐条对照）

1. `status` / `executionStatus` 只有 `reconcile` 动作、`landMerge`、`upsertIssue` 守卫能写；`applyPrMonitor` 的 patch 白名单不含它们。
2. 终态守卫（DONE/FAILED）优先级不变；`reconcile` 的 merged→DONE 与 `cleanupMergedPrCopies` 的相对顺序不变（先回写、后清理，`lib/watcher-sync.js:230-241`）。
3. 失败读 PR（`readPrFor` 返回 null）**不**写 `ciState='none'`、不写任何快照字段——旧 `prObservedAt` 自然过期，避免「假绿」。
4. 运行态字段不参与 `reconcile` 的状态迁移判定（`reconcile` 目前只看 remote issue 与 `pr` 原始对象；不读 issue 上的 `ciState` 等）。
5. `evaluateAutoMerge` 的通过条件不因监测层而改动，唯一放宽是**身份认两种 head**（`headRefOid` 允许等于 `issue.autoMergeHeadSha`，即我们此前 update-branch 亲手排过的那个 head，见 §3.4）；本地 `review` PASS 仍然不等于 GitHub `reviewDecision===APPROVED`（用户已知的口径差异）。
6. `autoMergeReason` 只来自 `evaluateAutoMerge` 的返回码与常量 `'eligible'`；`'update-branch-failed'` / `'head-change-unverified'` / `'reread-failed'` / `'MERGE_CONFLICT'` / `'update-limit'` / `'merge-command-failed'` 只存在于 `requestAutoMerge` 的当轮返回值和据此产生的通知/warning，不落台账字段。

---

## 5. 失败 / 阻塞通知：产生、去重、投递

### 5.1 通知种类与触发（只在 `runGithubSync` 有真实 PR 观测的那一轮产生）

| kind | 触发条件（由快照迁移/资格结果判定） | 指纹 fingerprint | 备注 |
|---|---|---|---|
| `ci-failed` | `ciState` 进入 `failure`，且 `prObservedHeadSha` 或 `ciFailedChecks` 与上次通知不同 | `headSha\|失败check名排序拼接` | pending→failure 一次；同 head 同失败集再轮不重复 |
| `ci-recovered`（可选） | 已通知过 failure，之后 `success`（默认不投递，只在面板展示；是否投递列为开放决策） | — | 避免刷屏 |
| `conflict` | `prMergeable` 进入 `CONFLICTING`（同 head 只通知一次） | `headSha\|conflict` | — |
| `review-blocked` | 存在 auto-merge 诉求（`gh.autoMerge===true` 或 PR 有 `automerge` 标签或台账 `autoMergeStatus==='queued'`），且 `autoMergeReason ∈ {review-required, changes-requested, independent-approval-required}` | `headSha\|reason` | 本地审校 PASS 但 GitHub 未批准时提醒人工/独立 reviewer 操作 |
| `auto-merge-eligible` / `auto-merge-queued` | `autoMergeSource` 从非 plugin 变为 `plugin`，或 `requestAutoMerge` 返回 `ok && queued && !alreadyQueued` | `headSha\|queued` | 一次即可 |
| `auto-merge-failed` | `runGithubSync` 的自动合并循环里 `requestAutoMerge` 返回 `ok:false && reason ∈ {update-branch-failed, head-change-unverified, reread-failed, MERGE_CONFLICT, update-limit, merge-command-failed}`（仅 `gh.autoMerge===true` 时可达；这些码只存在于返回值，不写 `autoMergeReason`） | `headSha\|<reason>` | 同轮另写 `logRemoteWarning` 留痕（带 `stderrTail`）；每 head 每原因只通知一次。`head-change-unverified` 是最需要人看的一条：通知里带人工出口（`git log` 确认 head 或重开单） |
| `cleanup-failed` | `cleanupMergedPrCopies` 返回的 `failed` 行 | `reason`（同单同因去重） | 只对仍存在 DONE 副本的轮次产生 |

不通知的情况（刻意的）：`missing-label`、`draft`、`not-open`、`ci-pending`（尚未到失败，等它收敛）；`ciState` 的 `pending` 阶段不提醒。`identity-mismatch` 不提醒（不是同一次尝试，不产生噪声）；`gh.autoMerge===false` 且无 `automerge` 标签且非 `queued` 时没有 auto-merge 诉求，不产生 `review-blocked`（配置没开/没有诉求，不产生噪声）。

### 5.2 产生与投递分工（复用现有 `promptText` 路径）

- **产生**：`runGithubSync` 在按 `syncKey` 的串行段内，基于本轮真实 PR 观测与 `requestAutoMerge` 返回值产出 `notices: [{ issueId, kind, fingerprint, text }]`（纯数据；不直接调 `env.promptText`——投递通过注入的 `deps.deliverNotice` 完成，测试仍可用假 `issueStore`/假 `runCommand`/假 `deliverNotice` 直接断言）。
- **判断「新」与去重**：串行段内读 `sync[key].notices`（经 `loadSyncEntry`），只有 `notices[`${issueId}:${kind}`]?.fingerprint !== fingerprint`（或不存在）才进本轮投递列表；与 `prMonitorPatch` 同一轮内完成，避免同轮重复。
- **投递与记指纹（同一串行段内）**：`runGithubSync` 的 `deps` 增加可选 `deliverNotice(notice) → {ok?, error?}`；`lib/watcher-poll.js` 的 `tick` 调用 `runGithubSync` 时注入它（内部复用既有 `deliver(parent, notice.text)`，`lib/watcher-poll.js:118-126`，走 `env.promptText`，`to` 缺省 `director`、解析不到退回 `sessionIdOf(parent)`）。`deliver` 在 `env.promptText` 缺失、解析不到会话 id 或 `promptText` 抛错时返回 `null`（`lib/watcher-poll.js:118-126`），`null` 不是成功：tick 注入的 `deliverNotice` 包装把 `null` 归一为 `{ok:false, error:'deliver-null'}`；`runGithubSync` 逐条 `await deps.deliverNotice(notice)`，只在显式成功对象 `res && res.ok !== false && !res.error` 时才经 `recordNotice` 落指纹 `{fingerprint, at}`（缺省/`null`/无字段一律按失败处理；`ok !== false && !error` 这种写法会把 `null` 误判成功并锁死指纹，禁止）。投递与指纹记录都发生在 `runGithubSync` 的串行段内，所以「查指纹→投递→落指纹」不可被面板「立即同步」或另一轮 tick 插队。
- **未注入 `deliverNotice` 的调用方**（如面板「立即同步」`lib/web-server-actions.js:115-117`）：只产生、不投递、不记指纹；下一轮带 `deliverNotice` 的 tick 仍判定该指纹为「新」并补投。
- **失败处理**：投递失败/抛错/返回 `null` 一律不记指纹（下一轮重试），用 `logRemoteWarning({type:'pr-notify', id, kind, warning, at})` 落 `runtime/remote-writeback-warnings.jsonl`（复用 `lib/watcher-remote.js:31-39`），并在 `tick` 注入的 `deliverNotice` 闭包里置 `entry.noticeBackoffUntil = Date.now() + max(tickMs, 30000)`（与 `letterBackoffUntil` 同形，`lib/watcher-poll.js:85-93`），退避期内 `deliverNotice` 直接返回失败（不投递、不记指纹）；不阻断轮询。
- **watcher 未启用**：`tick` 根本不会跑，`runGithubSync` 不被调，`notices` 不产生、`promptText` 不被调 —— 满足 #313 测试 ①「未启用时无轮询且无提醒」。（心跳的过期 risk 是被动报告、不是唤醒，见 §6；心跳本身由 `config.heartbeatMs` 控制。）
- **多会话语义**：去重键在 `sync[key]` 内，`key` 含 `sid`；两个会话盯同一仓库互不压制通知，台账上的 PR 快照是同一份观测（同一真相，后写覆盖相同值）。
- **通知文案模板**（一行一条事实，供投递拼装）：

```
[Concerto] PR 状态需要处理：
- #12 PR #7 CI 失败：build (ci), lint（head abc1234）
- #12 PR #7 冲突：CONFLICTING（head abc1234）
- #12 PR #7 等待独立审校批准：independent-approval-required（head abc1234）
- #12 PR #7 auto-merge 排队失败：merge-command-failed（head abc1234）
- #12 PR 合并后副本清理失败：dirty worktree
```

---

## 6. 轮询未启用 / 过期时的提示（心跳 + 面板）

### 6.1 主管心跳（`collectRisks`）

`lib/concerto-heartbeat.js:107-153` 的 `collectRisks(issues, now, {checkSha})` 只用 issue 上的字段，无需新参数即可加下面几条（纯函数、可注入 `now` 测试）：

| 新 risk | 判据 | 文案 |
|---|---|---|
| PR 状态过期 / 从未同步 | issue 处于在飞态（`RUNNING`/`REVIEW`/`APPROVING` 且非 DONE/FAILED），且 `prNumber`/`prUrl` 存在；`since = Date.parse(prObservedAt) || issueTime(issue)`；`now - since > PR_STALE_MS` | `#N PR 状态过期（X 前）`；无快照时 `#N PR 状态未同步（轮询未启用？）` |
| PR CI 失败 | 在飞态且 `ciState==='failure'` | `#N PR CI 失败（check1, check2）` |
| PR 冲突 | 在飞态且 `prMergeable==='CONFLICTING'` | `#N PR 冲突` |

- `PR_STALE_MS = 15 * 60_000`（默认 GitHub `intervalMs` 120000 的约 7 个周期；导出常量便于测试注入）。`runHeartbeat` 只需照旧调 `buildHeartbeatText`，新 risk 自动进 `risk N：…` 行；`buildHeartbeatText` 的行数硬闸（`lib/concerto-heartbeat.js:193` 的 10 行上限）不变。
- 为什么心跳不需要知道会话：过期判据完全由 issue 上的 `prObservedAt` 与 `now` 决定——轮询没开/没转/读失败，`prObservedAt` 就不会前进，自然被报出来。`runHeartbeat(dir)`（`:203-231`）的入参不变。
- 边界：`config.heartbeatMs=0` 关掉定时心跳时，只剩面板提示；`forceHeartbeat` 路径的 `checkSha=false` 不影响这三条（它们不摸 git）。

### 6.2 面板（`/state` + issue 详情）

`lib/web-server-panel.js:97-136` 的 `API_STATE` 现在只回 `{issues, repos, watch, githubByRepo, github, hasToken}`（`:130`）。扩展：

- 每个 repo 的 `githubByRepo[d]` 增加 `watcher: { configured, running, intervalMs }` 与 `health`（`sync[key].health`）。
  - `configured = gh.enabled === true`（会话级 `github.json`；本地 `watch.enabled` 单独回显）。
  - `running` 来自 `createPoller` 暴露的只读查询（查 `WATCHERS` 里该 `dir::sid` 是否有 `timer`；不新建持久态——它本来就是进程内事实）。
  - `health` 用共享的 `githubSyncKey(dir, sid, gh)` 读 `bindings.json` 的 `sync[key].health`。
- issue 上的 `ciState/ciFailedChecks/prMergeable/prReviewDecision/prObservedAt/prObservedHeadSha/autoMergeEligible/autoMergeReason/autoMergeSource` 随 `issues` 聚合自动透传（`lib/web-server-panel.js:121-127` 的 spread），前端在 issue 详情渲染：
  - CI 徽标：`CI: pending / success / failure / none`，failure 列出失败 check 名（最多 20）。
  - 冲突 / 审校状态：`CONFLICTING`、`reviewDecision` 中文映射。
  - auto-merge：`可合并 / 未满足：<reason>`、来源 `plugin`（插件排队）/ `manual`（人工在 GitHub 排队）/ `none`。
  - 过期提示：`prObservedAt` 超过 `PR_STALE_MS` 或为空 → 「PR 状态过期/未同步」；`prObservedHeadSha !== headSha` → 「PR 有新提交」。
- 仓库级同步状态标签（派生，不落盘）：
  - `同步未开启`（`gh.enabled !== true`）
  - `已配置未运行`（`gh.enabled` 但 `running===false` —— 就是 §1 的 B1）
  - `同步中`（`running` 且 `health.lastOkAt` 新鲜）
  - `同步失败 / 退避到 HH:mm`（`lastResult==='failed'` 或 `retryAfterMs` 未过）
  - `状态过期（最后成功 X 前）`（`now - lastOkAt > PR_STALE_MS` 且在转）
  - `从未同步`（在转但无 `lastOkAt`）
- 前端只读展示，`web/src/App.jsx` 的 issue 详情（`issue.prUrl` 渲染附近，`:1013`）加一行监测块；不改写任何手写字段，不提供「在此合并」等越权动作。

---

## 7. 与 #313 六步 / 五条验收的对应

| #313 步骤 | 本文对应 | 落点（实现时） |
|---|---|---|
| 1 watcher 心跳落盘 + 心跳告警 | §4.2、§6.1 | `lib/watcher-sync.js` 外层记 health；`lib/remote-store.js` 扩 `sync` 段；`lib/concerto-heartbeat.js` 的 `collectRisks` |
| 2 CI 状态落账 + reason + auto-merge 来源 | §3.2、§4.1 | 新增 `lib/pr-monitor.js`（纯）→ `runGithubSync` 调 `upsertIssue` 只写变化字段 |
| 3 主动通知（按会话去重，复用 `promptText`） | §5 | `runGithubSync` 串行段内产出 `notices` 并经注入的 `deps.deliverNotice` 投递、记指纹；tick 注入 `deliverNotice`（走 `deliver`→`promptText`）+ `sync.notices` 去重 + warning 退避 |
| 4 面板展示 | §6.2 | `lib/web-server-panel.js` API_STATE 扩展；`web/src/App.jsx` |
| 5 测试 | 下表 | `test/` 新增/扩用例 |
| 6 文档 | 本文件 + `README.md` 更新（实现单） | 不改 `.Concerto` 运行数据 |

| #313 验收测试 | 设计如何满足 | 断言要点 |
|---|---|---|
| ① watcher 未启用时无轮询且无提醒 | `ensureWatcher` 在 `gh.enabled!==true && watch.enabled!==true` 时直接删定时器（现状 `lib/watcher-poll.js:60`）；notices 只在 `tick` 调 `runGithubSync` 后投递；`/state` 显式标「同步未开启」 | 假 parent/假 `promptText`：未启用 → 无计时器、`promptText` 调用 0 次；配置开启但从未启动 → 面板 `running:false`；`collectRisks` 在 `now < issueTime+PR_STALE_MS` 不报 |
| ② CI pending→failure→success 的字段迁移与一次通知 | `prMonitorPatch` 按轮输出变化字段；notices 的 `ci-failed` 指纹 = `headSha\|失败 check 集`，只在进入 failure（或指纹变化）产生 | 三轮 fake `gh pr view`：`ciState` 依次 `pending/failure/success`；`ciFailedChecks` failure 轮有值、success 轮清空；通知只 1 条；同 failure 再来一轮不重复 |
| ③ PR 合并后一轮内转 DONE 并清副本 | 现有 `reconcile` merged→DONE（`lib/remote-sync.js:212-219`）+ `cleanupMergedPrCopies`（`lib/watcher-sync.js:239`）；`prMonitorPatch` 不写 `status` | 一轮 `runGithubSync` 后 issue `status==='DONE' && remoteMerged===true && mergeCommit`，worktree 清理调用 1 次；再写监测字段不回退 DONE |
| ④ `evaluateAutoMerge` reason 展示 | 每轮以 `enabled:true` 调 `evaluateAutoMerge`（`lib/auto-merge.js:42-81`）得 `autoMergeReason`（开关未开也照算，`review-blocked` 才有依据）；`autoMergeEligible = gh.autoMerge===true && ok`；面板/通知/心跳读同一字段 | 用 `lib/auto-merge.js` 的 rejected 夹具（如 `missing-label`、`review-required`、`ci-failed`）断言字段值；`gh.autoMerge=false` 且 PR 带 `automerge` 标签、`reviewDecision=REVIEW_REQUIRED` 时 `autoMergeReason==='review-required'` 且 `autoMergeEligible===false`；面板 API 响应里可读到 reason 与 source |
| ⑤ 新旧 PR 数据缺字段不崩 | `prMonitorPatch` 对缺字段容错：`statusCheckRollup` 非数组/空 → `ciState:'none'`、`ciFailedChecks:[]`；`mergeable` 缺 → `UNKNOWN`；`reviewDecision` 缺 → `''`；`autoMergeRequest` 缺 → `autoMergeSource:'none'`；`fetchPrByNumber` 失败 → 不写快照 | 用缺字段/旧形状 PR 夹具跑 `prMonitorPatch` 与同步不抛错，旧值不被污染 |

---

## 8. 实现边界与分步计划

### 8.1 边界（不做什么）

- **不**改合并闸、审校口径与 `evaluateAutoMerge` 的通过条件；不把「本地审校 PASS」自动当成 GitHub 批准。
- **不**新建数据库/文件存储：运行态只进 issue 台账与 `bindings.json` 既有 `sync` 段；通知去重只占 `sync[key].notices`。
- **不**把运行态写进手写字段（`report`/`reviewNote`/`title`/`body`/`tags`/`progress`）；监测层永不写 `status`/`executionStatus`。
- **不**改 watcher 开关语义：「未启用不启动、不发通知」是特性不是缺陷（验收 ①）；H1 的自动重装若要做，作为独立小单（见 §9）。
- **不**在 PR 创建时做任何观测快照（`submitPrForIssue` 只写 PR 身份，现状保持）；第一次快照来自第一次成功轮询。
- 不改 `.Concerto` 运行数据；实现单测试一律用临时目录/假 `runCommand`。

### 8.2 分步（每步可独立提交、独立验收）

| 步 | 内容 | 主要文件 | 独立验收 |
|---|---|---|---|
| S0 | 纯函数层：`prMonitorPatch`、`summarizePrNotices`、共享的 checks 分类（`classifyPrChecks` 供 `evaluateAutoMerge` 与监测共用，避免两处分叉）、`PR_STALE_MS` | 新增 `lib/pr-monitor.js`（纯）；`lib/auto-merge.js` 若抽分类则仅内部重构、行为不变 | 单测：缺字段夹具、check 状态迁移、通知指纹去重；`auto-merge` 原有 demo/测试全绿 |
| S1 | 快照落账：`runGithubSync` 在 `applyRemoteActions`/自动合并循环之后调 `applyPrMonitor`（只写变化字段） | `lib/watcher-sync.js`、`lib/pr-monitor.js` | 假 `gh pr view` 三轮 pending→failure→success：台账字段迁移 + merged→DONE 不回退（验收 ②③⑤） |
| S2 | 同步健康：`githubSyncKey` 共享、`recordSyncHealth`、`loadSyncEntry`/`updateSyncEntry`；`saveSyncState` 改合并写（只更新 `didFullList/since`，保留 `health`/`notices`）；`runGithubSync` 外层薄壳在所有退出路径记 health | `lib/remote-store.js`、`lib/watcher-sync.js` | 失败早退（`NO_REPO`/`NETWORK`）也写入 `lastAttemptAt/lastCode/lastReason/consecutiveFailures`；成功写 `lastOkAt` 并清零；`saveSyncState` 后 `health`/`notices` 原样保留 |
| S3 | 通知：`notices` 产出 + `deps.deliverNotice` 注入（tick 走 `deliver`/`promptText`）+ `sync.notices` 指纹去重 + 失败 warning/退避；投递、记指纹均在 `runGithubSync` 串行段内 | `lib/watcher-poll.js`、`lib/watcher-sync.js`、`lib/remote-store.js` | ① 未启用 0 次 `promptText`；② 同 failure 只 1 条、success 不再发；③ 投递抛错或 `deliverNotice` 返回 `null`（含 `deliver` 在 `env.promptText` 缺失/解析不到会话 id/`promptText` 抛错时的 `null` 归一）不记指纹且下轮/退避后重试；④ 面板立即同步（未注入 `deliverNotice`）不投递不记指纹，下一轮 tick 补投；⑤ `gh.autoMerge=false` + `automerge` 标签 + `REVIEW_REQUIRED` 产生且只产生 1 条 `review-blocked`；⑥ `merge-command-failed` 同 head 只通知一次、不写 `autoMergeReason` |
| S4 | 心跳 + 面板：`collectRisks` 三条新 risk；`/state` 加 `watcher`/`health`；`App.jsx` 展示 CI/冲突/auto-merge reason/来源/过期 | `lib/concerto-heartbeat.js`、`lib/watcher-poll.js`（暴露只读查询）、`lib/web-server-panel.js`、`lib/web-server.js`、`web/src/App.jsx` | `collectRisks` 纯函数用例（未同步/过期/CI 失败/冲突）；API 返回含 `watcher.running` 与 `health`；旧字段缺省渲染不崩 |
| S5 | 文档与 README：PR 模式状态说明 + 开启 watcher 的配置指引（会话级 `github.json` + PAT） | `README.md`（以及实现单的 CHANGELOG 碎片） | README 行文与实际字段一致 |

顺序理由：S0/S1 先让数据进台账（后面一切读它）；S2 让「失败」可查；S3 依赖 S0/S1/S2 的 notices/指纹；S4 只读前几步的字段。

---

## 9. 隐患清单（按会咬人程度）与机制层收口

| 序 | 隐患 | 根源（机制层） | 收口 | 可断言验收 |
|---|---|---|---|---|
| H1 | **配置开了但不转**：重启后 `ensureWatcher` 不被调，`WATCHERS` 空、`gh.enabled` 仍为 true，用户以为在监控；PR 合并后本地永远 REVIEW | 定时器生命周期挂在「手动动作」上，进程启动/会话恢复没有所有权；且没有「在不在转」的可观测面 | 本期：面板 `watcher.running=false` + 心跳 `prObservedAt` 过期（这是被动的「被看见」，不是自动恢复）。自动重装单开一单：在插件启动/会话恢复/授权工作区扫描任一入口统一调 `ensureWatcher`，并给出一条幂等依据（配置读盘 + 已有 timer 跳过） | 新进程、配置 enabled、不调任何动作：`/state` 报 `configured:true, running:false`；超过 `PR_STALE_MS` 后心跳 risk 出现；独立单补：恢复后 `running:true` |
| H2 | **两路并发写同一台账/去重表**：面板「立即同步」`githubSync`（`lib/web-server-actions.js:115-117`）与轮询 `tick` 都调 `runGithubSync`；poller 的 `busy` 只挡 tick 自身；`health`/`notices`/快照是 read-modify-write，可能互相覆盖或同条件发两次通知 | 没有按 `syncKey` 的互斥；`saveBindings` 也不持锁（`lib/remote-store.js:52-63`） | 在 `runGithubSync` 入口按 `syncKey` 串行化（进程内 promise 链，仿 `lib/remote-store.js:11` 的 `BIND_LOCKS`；跨进程场景靠 `bindings.json` 的原子替换兜底，不追求分布式锁）。**串行段边界 = 整个 `runGithubSync` 调用**，覆盖「快照/health 读改写 + 通知产生 + 通知投递（经注入的 `deps.deliverNotice`，内部走 `env.promptText`）+ 记指纹」；投递在 `runGithubSync` 内部完成而非返回后由 tick 另做，所以「查指纹→投递→落指纹」同处一个串行段。面板立即同步未注入 `deliverNotice` 时只产不投不记指纹，下一轮 tick 在串行段内补投 | 并发两次调用（一次模拟 tick、一次面板）：同条件只产生 1 条通知、只投递 1 次；最终 `health` 是两次调用里更晚一次的成功/失败事实（不丢 `lastOkAt`） |
| H3 | **监测 patch 覆盖终态/手写字段**：若 `applyPrMonitor` 顺手带 `status` 或整对象覆盖，会把 DONE 改回 REVIEW 或抹掉 report | 写入面没有白名单 | patch 白名单只含 §4.1 字段；`upsertIssue` 既有守卫不动；`applyPrMonitor` 对 DONE/FAILED 的 issue 也**可以**更新观测字段（DONE 后 PR 仍可被观察），但绝不带状态字段 | merged→DONE 一轮后再跑 S1 快照：`status` 仍 DONE，`report/reviewNote` 原样；`upsertIssue` 单测断言 patch keys ⊆ 白名单 |
| H4 | **读失败被写成 `ciState='none'`（假绿）**：`readPrFor` 返回 null 或 `fetchPrByNumber` 报 `PR_UNAVAILABLE`，若照样算摘要会误导面板/心跳 | 把「没读到」和「读到了但没有 checks」混为一谈 | `readPrFor` 失败 → 跳过该单的全部 PR 快照写入（保留旧值），`prObservedAt` 不前进 → 过期告警；仅当成功拿到 PR 对象且 `statusCheckRollup` 为空/非数组时才写 `none` | 先写成功快照（failure），再让下一轮 `gh pr view` 返回失败：字段保持原值、`prObservedAt` 不变，下一轮成功后恢复更新 |
| H5 | **通知风暴 / 重复**：每轮 tick 都会看到同样的 `ciState=failure`；投递失败若循环重试会刷屏 | 没有「已通知指纹」与退避 | 指纹 = `headSha + kind + 失败集/原因`，只在新指纹时通知；投递成功才写 `notices`；失败只落 warning 并置 `noticeBackoffUntil`（同 `letterBackoffUntil` 形状）；`notices` 在 issue DONE 或条目过期（如 30 天）时清理，防无限增长 | 同 failure 连跑 3 轮：通知 1 条、`notices` 1 项；投递失败 N 轮内 `promptText` 只在退避窗边缘重试；DONE 后清掉该单 `notices` |
| H6 | **多会话/多仓库串扰**：同一 repo 两个会话、或同会话两个仓库，通知与健康度互相覆盖 | 键不含全维度就会串 | 所有读写统一走共享 `githubSyncKey(dir, sid, gh)`（含 `sid::repo::labels::assignee`）；面板用同一函数读；issue 快照是共享真相同值覆盖无害；通知按 `sync[key]` 隔离 | 两会话同仓库同失败：各自 `notices` 各自投递；A 会话已通知不压 B 会话 |
| H7 | **过期误报**：刚建 PR 尚无快照、或 GitHub 限流退避中（`retryAfterMs`）被当「过期/挂了」 | 没有宽限与退避态识别 | 无 `prObservedAt` 时以 issue 时间兜底 + `PR_STALE_MS` 宽限；面板在 `retryAfterMs` 未过时显示「退避到 HH:mm」而不是「失败/过期」；`runGithubSync` 限流返回的 `retryAfterMs` 进 health | 注入 `now`：刚建 PR（<15m）无 risk；退避窗内 `lastReason` 仍在但标签为退避态；窗口内不发通知 |
| H8 | **口径误解**：本地审校 PASS 了但自动合并没有排队，用户以为坏了 | 两套「通过」概念不同（本地 review vs GitHub APPROVED + 独立批准 + `automerge` 标签 + CI 绿） | 不改口径，把 `autoMergeReason` 原样展示/通知（`review-required`、`independent-approval-required`、`changes-requested`），配中文解释（README 同步说明）；`autoMerge` 仍默认 false | 夹具：本地 review PASS 且 GitHub `reviewDecision='REVIEW_REQUIRED'` → `autoMergeReason='review-required'`、`autoMergeSource='none'`、`autoMergeStatus` 不变、通知 1 条 `review-blocked` |
| H9 | **心跳关闭时空窗**：`heartbeatMs=0` 或用户不看心跳，`collectRisks` 不产出 | 心跳是可选定时器 | 面板状态标签始终可见（不依赖心跳）；README 说明心跳 0 时只剩面板 | `/state` 在 `heartbeatMs=0` 下仍返 `health` 与 `watcher.running`；面板渲染无需心跳 |
| H10 | **PR head 变了但本地审校绑定旧 sha**：`prObservedHeadSha !== headSha` 时 CI 绿了不代表当前被审校的提交变了 | 现有 `evaluateAutoMerge` 的 `identity-mismatch` 已挡住排队，但面板/心跳没展示 | 快照记 `prObservedHeadSha`；面板提示「PR 有新提交，本地审校绑定旧提交」；`autoMergeReason` 会是 `identity-mismatch`（既有逻辑） | 夹具：issue `headSha=abc`，PR `headRefOid=def` → `autoMergeEligible=false, autoMergeReason='identity-mismatch'`，面板提示可见 |

---

## 10. 开放决策（请用户在开 #313 前拍板）

1. **H1 自动重装 watcher 是否纳入 #313**：本文建议先让「已配置未运行」被面板/心跳看见，自动恢复（启动/会话恢复时 `ensureWatcher`）另开小单——因为它触及宿主会话生命周期，和监测字段是两类变更。若希望一次解决，可在 #313 加一步 S0'（插件启动/会话恢复遍历配置并 `ensureWatcher`）。
2. **`review-blocked` 通知范围**：本文默认仅在「有 auto-merge 诉求」（`gh.autoMerge=true` 或 PR 带 `automerge` 标签或已 queued）时通知，避免每个 PR 都吵；若希望所有未获 GitHub 批准的 PR 都提醒，去掉该前置条件即可。
3. **CI 恢复（`ci-recovered`）是否投递**：本文默认不投递、仅面板显示；需要可加为通知 kind，指纹同 `ci-failed`。
4. **`PR_STALE_MS` 取值**：默认 15 分钟；如希望与 `intervalMs` 联动，可在心跳调用处传入（但心跳不知道会话配置，需在 issue 快照里存 `intervalMs`，会多一个字段——本文倾向固定 15 分钟，实现时留常量）。
