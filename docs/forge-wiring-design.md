# Forge 接线设计（#316）

> 行号按 main `2f8160270eb1cfc7b9d63ebd2597759420d6440a` 取（本文件所有 `lib/...:行` 引用均为该树的坐标；本单只改文档，未改 lib）。

用 DSH Forge 的 PR 观测（`ctx.forge.watch`）替代 Concerto 自建 PR 状态轮询/提醒方案，只解决「PR 合并 / 关闭未合入 / 重开」三件事怎么进台账。依据：本机 `dsh-experimental-forge@0.3.0-rc.1` 源码（`src/index.ts` 的 `watch/refresh`、`src/types.ts` 的 `ChangeRequestSnapshot`）。

## 1. 职责边界（谁干什么，明确不干什么）

| 能力 | 归属 | 落点 / 说明 |
|---|---|---|
| PR 状态采集、轮询节奏、退避 | DSH Forge（github provider） | 经可选子上下文 `ctx.inject(['forge'], …)` 的 `forge.watch(ref, listener)`；open 活跃 15s / 空闲 60s、closed 空闲轮询以发现 reopen、merged 后停止自动轮询；结果只在进程内存，重启即丢 |
| 建 PR、push、幂等认领同 head PR | Concerto | 既有 `createPr` / `submitPrForIssue`（`lib/concerto-pr-create.js:93-201, 215-246`）；Forge 不提供建 PR API，这一段不动 |
| 台账状态翻译与证据 | Concerto | 既有 `reconcile`（`lib/remote-sync.js:158-240`）+ **本地单 action 白名单**（`lib/watcher-sync.js:224-225`）+ `applyRemoteActions`（`lib/watcher-remote.js:120-163`）；Forge 只当事件源，不进台账 |
| `mergeCommit` / `mergedAt` 证据 | Concerto | Forge 快照没有 `mergeCommit` 与 `mergedAt`；merged 时复用既有 `fetchPrByNumber`（`lib/concerto-github-read.js:217` 的 `gh pr view --json …,mergeCommit`）取真实 oid |
| 副本/分支清理 | Concerto | 既有 `cleanupMergedPrCopies`（`lib/watcher-sync.js:45-65`）：仅 `DONE + remoteMerged===true + 有 worktree` 时删副本与本分支；closed-unmerged 不清 |
| 审校回写 PR、状态标签回写 | Concerto | 既有 `syncPrReviewAfterPr`（`lib/concerto-pr-create.js:240-245`）不动；把 `syncWatcherStatusLabels`（`lib/watcher-sync.js:82-137`）提为导出，Forge 落账后同样调用（配置/token 见 §4），`runGithubSync` 继续调用作兜底 |
| PR 的 UI 展示 | Forge 客户端 UI | 不另做面板组件 |
| GitHub issue 同步、收件箱、派单 | Concerto（既有） | `runGithubSync`（`lib/watcher-sync.js:143-262`）保留；同时作为 Forge 不可用时的 PR 状态兜底 |
| PR 页面里的 CI 状态 | Forge（`snapshot.checksRollup/checks`） | Concerto 不接 CI 字段、不入台账 |

**明确删掉、不再接的旧方案**（来自 `docs/pr-monitor-architecture.md` 的 B1–B5 / #315 草案）：

- 自建 CI 面板与 `ci*` 台账字段；
- PR/CI 失败通知、提醒投递、指纹去重与退避；
- 「轮询未启用 / 心跳过期」提醒与 `bindings.json` 的 `sync.health`/`notices`；
- Concerto 自建 Forge 风格轮询器与 `autoMerge` 原因持久化。

以上能力归 Forge 的 UI 与轮询自身。

## 2. 数据流（创建/启动 → 监听 → 合并/关闭 → 收尾）

```mermaid
sequenceDiagram
    participant OP as 操作者/主管
    participant PR as Concerto PR 路径
    participant LED as .Concerto 台账
    participant GH as GitHub API
    participant FG as DSH Forge
    participant FW as Concerto Forge 桥
    participant REC as reconcile / 落账
    participant WT as 副本清理

    OP->>PR: code_merge(prMode) / /concerto-watch pr / code_op pr
    PR->>GH: gh pr create + push（已有）
    GH-->>PR: PR url/number/sha
    PR->>LED: persistPrIdentity：REVIEW + prUrl/prBranch/prNumber/headSha
    PR->>FW: ensureForgeWatchForIssue(dir, id)
    Note over FW,: 插件 apply 启动扫描 knownDirs(REVIEW+prUrl)；<br/>ctx.inject(['forge']) 每次出现/重建时重扫并重建 Entry
    FW->>FG: changeRequestFromUrl(prUrl) → watch(ref, onUpdate)
    FG-->>FW: latest(ref) 取已有快照 → 立即入队重放；非 merged 再 refresh(ref) 补 poll
    Note over FG: 无现存 watch：首次 poll 立即；已有 Watch 有 latest：新 listener 不 poll、不补发旧快照，merged 后已停轮询 → 必须靠 latest 重放；open 活跃/空闲节奏；失败退避
    FG-->>FW: update {snapshot|failure}
    FW->>FW: 串行队列 + 身份校验（prNumber/prAttempt/head）；失败留 Entry.failed 待重放
    alt state=merged
        FW->>GH: fetchPrByNumber(取 mergeCommit/mergedAt)
        GH-->>FW: 真实 mergeCommit.oid / mergedAt
        FW->>REC: prActionsForLocal(local, pr)（含本地单白名单）→ applyRemoteActions
        REC->>LED: DONE + mergeCommit + mergedAt + remoteMerged:true
        FW->>GH: syncWatcherStatusLabels（共享导出；token 缺失记 pending）
        FW->>WT: cleanupMergedPrCopies(dir)
        WT->>LED: worktree=''（删除失败留待重试）
    else state=closed 且 mergedAt 空（未合入）
        FW->>REC: prActionsForLocal → applyRemoteActions → READY（不动副本）
        FW->>GH: syncWatcherStatusLabels → status:ready
    else state=open（含 closed→open 重开）
        FW->>REC: 无状态动作（不回翻本地状态）
    end
```

创建入口（均走 `persistPrIdentity`，`lib/concerto-pr-create.js:41-55`）：`submitPrForIssue`（`:215-246`）、`/concerto-watch pr`（`lib/watcher-command.js:129-168`）、`code_op pr`（`lib/tools-concerto-pr.js:10-75`）。PR 身份落账成功后由 `persistPrIdentity` 尾部调一次 `ensureForgeWatchForIssue(dir, id)`（失败只留 warning，不挡 PR 回执）。

## 3. Forge 接口事实（接线必须按这个来）

- **可选依赖用动态 inject，不写进静态 `inject`**：`lib/index.js:51` 维持 `['tools','commands','webServer']`。`initForgeWatch(ctx)` 内部调用 `ctx.inject(['forge'], (forgeCtx) => { … })` 建子上下文：Forge 缺失时回调不执行、插件照常加载；Forge 出现/热启用/换实例时 Cordis 重新执行回调；Forge 被禁用或卸载时子 fiber 被 dispose，回调里的 effect（watcher）随之清理。`ctx.get('forge')` 只用于无副作用的可用性探测，不作为长期绑定。
- `const ref = forge.changeRequestFromUrl(issue.prUrl)`；本机 `dsh-experimental-forge@0.3.0-rc.1` 的 `src/index.ts` 第 261–267 行在没有 provider 时返回 `undefined`、不抛异常；仍包 try/catch 并把 `ref == null` 一律视为「Forge 不可用」跳过。
- `const dispose = forge.watch(ref, listener, options?)`：返回 disposer，effect 挂在**调用时的 ctx fiber**（即 `forgeCtx`）上。`listener(update)` 同步调用，抛错会被 Forge 记日志后吞掉，所以回调内只入队、不抛。
- **已有 Watch 的复用语义（接线必须补读取）**：`open(ref)` 按 `changeRequestKey(ref)` 复用同一个 Watch（`src/index.ts` 第 829–840 行）；首个 listener 使 `outdated=true` 并立即 poll（`dueAt=now`，`src/index.ts` 第 733–740 行）。已有 `latest` 且调用方未传 `options.maxAgeMs` 时 `outdated=false`：**既不立即 poll，也不把旧快照补发给新 listener**（`src/index.ts` 第 735–741 行）；`merged` 的 `nextPollDelay` 为 `undefined`（`src/schedule.ts` 第 32 行），此后无任何轮询 → 后加入的 listener 永远收不到 merged 快照。因此注册 `watch` 后必须同步读 `forge.latest(ref)`（`src/index.ts` 第 824–826 行，无 watch/首 poll 未落则为 `undefined`），有值就立即入队重放；非 merged 再调 `forge.refresh(ref)` 补一次 poll。注意 `refresh(ref, {maxAgeMs:0})` 对已无 `dueAt`/`reading` 的 merged 直接跳过（`src/index.ts` 第 794–797 行），只有不传 options 的 `refresh(ref)` 才「including after a terminal state」（`src/index.ts` 第 781–801 行）。
- `update = { key, fetchedAt, snapshot } | { key, fetchedAt, failure }`；`failure.code` 取 `not-found|unauthenticated|too-large|stale|rate-limited|unsupported|tool-missing|unavailable`。failure 不是状态变化，台账不动。
- `snapshot.state` 为小写 `open|closed|merged`；有 `headSha/baseBranch/closedAt/checksRollup/autoMerge/...`，**没有 `mergeCommit`、没有 `mergedAt`**。
- `merged` 后自动轮询停止（终态）；`refresh(ref)` 可强制再 poll 一次（含终态）；`closed` 仍按空闲节奏轮询以发现 reopen。
- **多次 `watch` 只加 listener，不加订阅**：同 ref 的 `watch` 复用同一 Watch，每次只往 `watch.listeners` Set 加一个回调，轮询共享（`src/index.ts` 第 730–747、829–840 行）。按 key 去重要防的是**同一快照被多个 listener 重复处理**，不是重复轮询订阅；Entry 仍须记所属 `forge` 实例与 generation。

## 4. 接线方案（最小改动清单）

新增 `lib/concerto-forge-watch.js`（唯一新模块，无新存储）：

- `initForgeWatch(ctx, { listDirs })`：
  - 保存 `listDirs()`（复用 `lib/index.js:261-267` 的启动目录算法：`loadWorkspaces()` + `process.cwd()` + `listRepos(root)` 的一级仓目录），调用 `ctx.inject(['forge'], (forgeCtx) => { … })`。
  - 回调每次执行即一个新 generation：`active = { forge: forgeCtx.forge, gen: Symbol(), entries: Map<dirKey, Entry> }`（`dirKey = canonicalWorkspace(dir)+'::'+issueId`，防两仓库同单号串台），**先清空旧 generation 的 Entry（dispose 旧 watch、clearTimeout）再新建并重扫 `listDirs()`**；注册 `forgeCtx.effect(() => () => cleanupGeneration(gen))`（子 fiber dispose 时清 watcher/timer 并把 active 置空）。外层 `ctx.effect` 再挂一次 `disposeActive()` 作插件卸载兜底。Forge 缺失时无定时器、无 watcher。
  - 回调内立即 `ensureForgeWatchesForDirs(listDirs())`（异步、逐个 catch）：扫台账 **`status==='REVIEW' && prUrl`** 的单注册 watch（不要求 `prNumber`，`changeRequestFromUrl(prUrl)` 即可得 ref；`prNumber` 缺省不再作为门槛）。不扩 `READY`：closed-unmerged 转 READY 后仍在进程内保留其 Entry/watch 继续观察 reopen；进程重载后 `READY` 单不再自动补 watch，由既有 `runGithubSync` 按 `prNumber` 轮询兜底。**这是热启用/重载后真正的自动恢复入口，不依赖用户先跑命令**。
- `ensureForgeWatches(dir)` / `ensureForgeWatchesForDirs(dirs)`：读 `loadIssues(dir)`，对每条 `status==='REVIEW' && prUrl` 且未终结（无 `mergeCommit`）的记录调 `ensureForgeWatchForIssue(dir, id)`；`READY` 单不扫（进程内已存在的 Entry 由后续事件/`ensureForgeWatchForIssue` 维持）。读不到台账的目录跳过。每次调用尾部也调一次 `cleanupMergedPrCopies(dir, …)`（清理失败重试，不依赖新事件）。
- `ensureForgeWatchForIssue(dir, id)`：**跨 `await` 去重**。启动扫描（§4 `ctx.inject` 回调）与 `lib/index.js` 启动收敛块两处都会异步调 `ensureForgeWatchesForDirs`，两次调用可能在 Entry 落 Map 前同时通过「已有 Entry」检查并重复 `watch`。机制：
  - `active.pending = Map<dirKey, Promise>` 作为在途占位。入口先同步查 `active.pending.get(key)`，命中直接返回（await）同一 promise；未命中则同步 `active.pending.set(key, task)`，`task.finally(() => active.pending.delete(key))` 清占位。
  - task 内先靠 `active.pending` 占位覆盖读 issue 的 `await`；读出 issue、解析出 ref 后**不再 `await`**：建 Entry 字段、`active.entries.set(key, entry)` 与同步的 `forge.watch(ref, listener)` 在同一同步段内完成（watch 本身同步返回 disposer，listener 捕获的就是这个 `entry` 实例）。紧接着在同一同步段补读 seed：`const seed = forge.latest(ref)`；`seed` 存在就按普通 update 入队重放（覆盖「已有共享 watch 且 `latest=merged`，Forge 已停轮询」）；`seed` 的 snapshot 非 merged 时再调 `forge.refresh(ref)`（不传 options）补一次 poll。`seed` 为空（无现存 watch）则 Forge 首次 poll 立即触发。这样并发第二方要么看到 pending（复用同一 promise）、要么看到已落 Map 的 Entry，两种路径都不会再加 watch。
  - 已有 Entry 且 `entry.gen === active.gen`、`refKey` 相同、仍属当前 attempt：
  - `entry.failed === true` 或 `entry.dirty === true`：调用 `retryEntry(entry)`——用 Entry 保存的 `latestSnapshot` 立即重放；若没有可重放快照或需要新 poll（尤其 merged 后 Forge 已停自动轮询）则调 `forge.refresh(ref)`（不传 options，含终态可强制 poll），不新建 watch、不再加 listener；
  - 否则直接返回（去重）。
  `refKey`/forge/attempt 变了（新 PR、换 Forge 实例、issue 重开）：先 `dispose()` 旧 watcher 再按新 ref `watch`。issue 终结 / 无 prUrl / PR 不再属于当前 attempt → dispose 并删 Entry。
- `onUpdate(dir, id, update, entry)`：只接受 `snapshot`；先校验对象身份 `active.entries.get(key) === entry`，再校验 `entry.gen === active.gen && entry.forge === currentForge`（已替换的旧 Entry / 旧 generation 的迟到回调直接丢，不能只比 key 字符串）；按 issue 串行、合并最新（处理中再来更新只保留最后一份，标记 `dirty=true`）。检查当前 issue 的 `prNumber/prAttempt/attempt` 与 ref 对应，不匹配直接丢弃。`failure` 仅记 `logRemoteWarning({type:'forge-watch', dir, id, code})`（同 code 连续只记一次），不进 reconcile。
- 快照 → reconcile（**统一走同一个本地单白名单**）：
  - `lib/watcher-sync.js` 导出 `cachedRemote` 并抽/导出 `prActionsForLocal(local, pr)`：`reconcile(local, cachedRemote(local), pr).filter((action) => local.githubNumber || action.type === 'setStatus')`（与 `lib/watcher-sync.js:224-225` 同一条过滤；`runGithubSync` 原路径也改调这个函数，单一来源）。无 `githubNumber` 的本地单因此不会产生 `updateSnapshot`，`tags`（如 `['keep']`）保持原样；`setStatus`（merged→DONE / closed-unmerged→READY）不受影响。
  - **`applyRemoteActions` 的失败判定（不只看抛错）**：该函数不抛 `upsertIssue` 的 `{ok:false}`，只把守卫拒绝收进返回值的 `rejected` 数组（`lib/watcher-remote.js:149-163`，条目形如 `{type,id,code,at}`）；调用方必须显式检查 `applied.rejected`。收敛成功的判据 = 调用未抛错 **且** `applied.rejected` 中没有本单条目（`String(row.id) === String(issue.id)` 且 `row.type` 为本次发出的动作类型）**且** 回读 `getIssue(dir, id)` 确认目标状态已生效。任一不满足都不算成功：不清理副本、不回写标签、不释放 watcher。
  - `merged`：若台账已是 `DONE`、已有 `mergeCommit` **且 `remoteMerged === true`**，跳过详情读，直接清理并释放 watcher（`cleanupMergedPrCopies` 的清理前置条件就是 `status==='DONE' && remoteMerged===true && worktree`，`lib/watcher-sync.js:51`）。仅 `DONE+mergeCommit` 而 `remoteMerged !== true`（本地合入会产生这种行）不得短路：照常走详情读 + `prActionsForLocal` + `applyRemoteActions`——`setStatus(DONE,{mergeCommit,mergedAt,remoteMerged:true})` 因 extra 字段缺失仍会产出动作（`lib/remote-sync.js:130-133,216`），`upsertIssue` 对 DONE→DONE 放行（`lib/concerto-store.js:586-599`），补齐 `remoteMerged:true` 后 `cleanupMergedPrCopies` 才命中。否则先 `fetchPrByNumber(仓库, prNumber, runCommand, {cwd: dir})`（`lib/concerto-github-read.js:217`）取 `mergeCommit.oid` 与 `mergedAt`；两者都非空 → 以既有 pr 形状 `{number, state:'MERGED', mergedAt, mergeCommit:{oid}}` 调 `prActionsForLocal` + `applyRemoteActions`。详情读失败、没有 `mergeCommit`、`applyRemoteActions` 抛错、`applied.rejected` 含本单 `setStatus/updateSnapshot`（如已落地（DONE+mergeCommit）单被 `ISSUE_ALREADY_CLOSED` 拒，`lib/concerto-store.js:594-599`）、或回读仍非 `DONE`/无 `mergeCommit`：**都不算落地**，置 `entry.failed = true`，保持 `REVIEW`（`REVIEW+prUrl` 是持久待重试记录），记 warning（带上 `rejected` 的 `code`），安排退避重试（`retryEntry` 重放 + `forge.refresh(ref)`（不传 options）重新 poll；重试成功后清 `failed`）。守卫拒绝若持续到退避上限（60s），停定时器但保留 `failed=true` 与 Entry，下一次 `ensure` 仍会重放，不释放 watcher 以免丢掉后续事件。
  - `closed`：以 `{number, state:'CLOSED', mergedAt:null}` 走 `prActionsForLocal` + `applyRemoteActions`；成功判据同上（`rejected` 无本单 + 回读为 `READY` 或本地已是目标态），`remoteState.state==='open'` 时得到 `READY`（`lib/remote-sync.js:231-237`），不动 worktree。非标签驱动的 `setStatus` 在 `remoteWriteback` 走 `opts.source='remote'`（`lib/watcher-remote.js:77-96`），`upsertIssue` 对 `source==='remote'` 的 RUNNING→READY 显式豁免（`lib/concerto-store.js:605-608`），所以 RUNNING 单不会被回归守卫拒；真正会被 `rejected` 的是已落地（DONE + `mergeCommit`）单——`isClosed` 且 `!isLanded` 不成立 → 不获 reopen，被 `ISSUE_ALREADY_CLOSED` 拒（`lib/concerto-store.js:594-599,610-615`）。若被 `rejected` 拒绝（例如上述已落地单的迟到 closed），记 warning 并保留 Entry（`failed=true`），不将其视作成功、不释放 watcher——后续 `open`/`merged` 事件仍要收到。
  - `open`（含 closed→open 重开）：不产生状态动作。PR 重开不回翻 `READY→REVIEW`——本地状态归工作流/标签真源，避免覆盖正在进行的返工。
  - **状态标签回写接线**：`applyRemoteActions` 之后，与 `runGithubSync` 同路径调用从 `lib/watcher-sync.js:82-137` 提为导出的 `syncWatcherStatusLabels({dir, actions: pendingActions, rejected: applied.rejected, gh, token, issueStore, binding})`。Forge 分支没有会话 parent，`gh` 取 `{repo: issue.repo || parsePrUrl(issue.prUrl)?.repo}`，`token` 取 `loadSessionToken(dir)`（空 sid 时 `sessionConcertoDir` 回落到工作区 `.Concerto/github-token`，`lib/watcher-session.js:8-23,39-42`），`binding` 取 `{repoId: issue.repoId, fullName: gh.repo}`；`syncOne` 对无 `githubNumber` 单自动跳过。无 token 时 `syncIssueStatusLabel` 返回失败并落 `statusLabelPending` + warning（`lib/concerto-github-writeback.js:164-187`），**可接受的收敛路径**是既有 `runGithubSync`（带会话 PAT）下一轮按 `statusLabelPending`/快照把远端标签纠正；有 workspace token 时 Forge 事件当轮即纠正。
  - 清理：处理完（及每次 `ensureForgeWatches` / 既有 GitHub 同步轮）调 `cleanupMergedPrCopies(dir, issueStore, runCommand)`；其失败行下轮再试。`DONE` / `FAILED` / 已有 `mergeCommit` / 无 `prUrl` 时 dispose 该 watcher。
- **失败重试与 Entry 生命周期**：Entry 字段 `{key, gen, forge, refKey, dispose, chain, latestSnapshot, dirty, failed, retryTimer, retries}`；`entries.set(key, entry)` 与同步 `watch` 在解析出 ref 后、无 `await` 的同一同步段完成，listener 捕获 `entry` 实例。监听器只入队。处理失败置 `failed=true` 保留 `latestSnapshot`（不清 dirty），退避（2s→…→60s 上限，`timer.unref()`）调 `retryEntry`：优先重放 `latestSnapshot`（含重新读详情/重新落账），并对 merged 调 `forge.refresh(ref)`（不传 options）补 poll；下一次 `ensure` 见到 `failed` 也走同一 `retryEntry`，之后清 `failed` 才恢复「同 ref 直接返回」。进程重启则由启动扫描新建 watcher（Forge 侧 watch 表也已随进程清空，首次 poll 立即）；同进程内插件重载/热启用而 Forge 仍保有共享 watch 时，注册后靠 `forge.latest(ref)` 重放最新快照（含已停轮询的 merged），不假设新 listener 会等来一次 poll。
- 本地 issue 重开（远端 issue closed→open，`lib/remote-sync.js:202-209` 产 `newAttempt`）：attempt+1 → 旧 PR 的 `prForAttempt` 守卫（`lib/remote-sync.js:109-116`）让其事件不再命中；Entry 的 attempt 检查同步 dispose 旧 watcher。store 已有 reopen 清 mergeCommit 的语义（`lib/concerto-store.js:610-613`），不新增字段。

既有文件改动（各一两处）：

| 文件 | 改动 |
|---|---|
| `lib/index.js` | `apply(ctx)` 中 `initForgeWatch(ctx, { listDirs })`（内部 `ctx.inject(['forge'], …)`）；并在既有启动收敛块（`:260-292`）的 `dirs` 上异步调 `ensureForgeWatchesForDirs(dirs)`（`Promise.resolve().then(...).catch(...)`，不阻塞加载）——插件启动即自动补齐 `REVIEW+prUrl` 的 watch，无需任何命令/工具/Web 动作先发生；该块同时保留孤儿 RUNNING 收敛 |
| `lib/concerto-pr-create.js:49-54` | `persistPrIdentity` 写账成功后调 `ensureForgeWatchForIssue(dir, String(issue.id))`（try/catch，仅 warning）；覆盖所有建 PR 入口 |
| `lib/watcher.js:25-27,33` | `createWatcher` 里包装 `ghSync`（`:25-27`）与从 `poll` 解构出的 `ensureWatcher`（`:33`；实现见 `lib/watcher-poll.js:54`）——两者尾部调 `ensureForgeWatches(dir)`（try/catch），覆盖启动后新增/切换的工作区；不再承担唯一的重载恢复职责 |
| `lib/watcher-sync.js` | 不改状态语义；导出 `cachedRemote`，把 `:224-225` 的本地单 action 白名单提成 `prActionsForLocal(local, pr)` 供两条路径共用；把 `syncWatcherStatusLabels`（`:82-137`）改为导出供 Forge 分支调用；其余 `runGithubSync`/`cleanupMergedPrCopies` 不动 |
| `lib/remote-sync.js` / `lib/watcher-remote.js` | 不改。`reconcile` 的 merged→DONE、closed-unmerged→READY、reopen→newAttempt 与 store 终态守卫全部沿用 |
| `test/forge-watch.test.mjs`（新增） | 假 Forge 服务 + 假 `ctx.inject`/`fetchPrByNumber`/`cleanupWorkspace`/`loadSessionToken`，覆盖 §7 用例 |
| `docs/pr-monitor-architecture.md` | 顶部标注 PR 状态监控部分被本设计取代（Forge 承担）；保留 issue 同步相关内容 |

不新增：台账字段、独立存储、通知机制、UI 组件、Forge 的额外轮询器。

可选依赖与兜底：不装/禁用 `dsh-experimental-forge` 时，`ctx.inject(['forge'], …)` 的回调不执行，`ensure*` 直接返回；插件加载与所有 `code_*` / `/concerto-watch` 命令照常。PR 状态兜底仍是既有 `runGithubSync` 按 `prNumber` 轮询 PR（`lib/watcher-sync.js:217-228`）与 `cleanupMergedPrCopies`；Forge 不可用只失去更快的事件节奏，不丢状态收敛能力（前提是该工作区开了 GitHub 轮询兜底）。**Forge 热启用/禁用**：动态 inject 由 Cordis 管生命周期——禁用时子 fiber dispose，本设计 `cleanupGeneration` 清掉所有 watcher/重试定时器并置空 active；重新启用或换实例时回调重入，先清旧 Entry 再按 `listDirs()` 重扫并以新 `forge` 调 `watch`（不会拿旧 Entry 复用），同时靠 `gen` 拦住旧实例迟到回调；测试见 §7 第 10 条。

## 5. 重放与幂等（必须成立的规则）

- **重启/重载自动恢复**：Forge watcher 表在进程内存，插件重载即清空。`apply(ctx)` 内既有的启动收敛块（`lib/index.js:260-292`）算出授权工作区 + 宿主 cwd + `listRepos` 一级仓目录后，异步调 `ensureForgeWatchesForDirs(dirs)`：对每目录扫 `REVIEW+prUrl`（不要求 `prNumber`、不扩 `READY`）补登记 `watch`；`READY` 单仅进程内继续观察，进程重载后由既有 `runGithubSync` 按 `prNumber` 轮询兜底（`lib/watcher-sync.js:218-228`）；这一步在插件加载生命周期内自动发生，不依赖 `ensureWatcher`/`runGithubSync` 的命令/工具/Web 触发。若插件启动时 Forge 还没就绪，`ctx.inject(['forge'])` 回调在服务出现/重新启用时再次执行 `ensureForgeWatchesForDirs(listDirs())`。新建 watcher（Forge 中该 ref 无现存 watch）首次 poll 立即，重启期间发生的合并会立刻补上；但若 Forge 已为该 ref 保有共享 watch（同进程内插件重载/热启用，或别的 listener 还在），`watch()` 复用同一 Watch：已有 `latest` 且未传 `maxAgeMs` 时既不立即 poll 也不补发旧快照，而 merged 已无后续轮询（`src/schedule.ts` 第 32 行），新 listener 永收不到 merged，单子卡 `REVIEW`（本地单连 `runGithubSync` 兜底都没有）。机制层收口：注册 watch 后同步读 `forge.latest(ref)`，有快照立即重放（覆盖 `latest=merged`）；非 merged 再调 `forge.refresh(ref)`（不传 `maxAgeMs`）补一次 poll。`ensureWatcher`/`runGithubSync` 尾部仍调 `ensureForgeWatches(dir)`，用于之后新授权的工作区。
- **重放安全**：状态写全部走 `upsertIssue`（终态守卫 + 单调性）；`reconcile` 对已是 `DONE + 同 mergeCommit` 的单 `setStatus` 返回 null（`lib/remote-sync.js:130-133`，demo `:272` 已断言重复 merged 不再落 DONE）。重复 merged 更新不会重复写账。
- **清理幂等**：`cleanupMergedPrCopies` 仅处理 `worktree` 非空的行，成功后清空 `worktree`；失败行保持原样，下一次 `ensureForgeWatches`/同步轮再试。副本/分支清理并非只有这一个入口（`lib/tools-concerto-pr.js:71-73`、`lib/watcher-command.js:160-166`、`lib/concerto-dispatch-land.js:222-223`、`lib/runtime.js:166`、`lib/concerto-dispatch-send.js:309`、`lib/index-child-end.js:495` 都调用 `cleanupWorkspace`/`cleanupAfterPr`）；Forge 接线只复用 `cleanupMergedPrCopies` 承担 PR 合并态的幂等重试，不改其它入口，删除操作本身均由 `cleanupWorkspace` 的脏副本/未合并提交闸兜底。
- **去重注册 ≠ 吞掉重试**：`active.pending` 占位 + 同步落 Map/watch 保证并发两次 `ensure` 只注册一次 `watch`；Entry 存在且同 gen/同 refKey/同 attempt 时不再调 `forge.watch`；但 `entry.failed || entry.dirty` 时必须 `retryEntry`（重放已保存的 `latestSnapshot` + 对 merged 调 `forge.refresh(ref)`），所以「守卫拒绝/`upsertIssue` 抛错后下一次 `ensure` 收敛」不依赖 Forge 再发事件。refKey/forge/attempt 变化先 dispose 旧 handle 再 watch；回调先比 `entries.get(key) === entry` 再比 `gen/forge`，旧实例的迟到事件丢弃。
- **失败可重试且不丢最后快照**：监听回调只把 `update` 存进 Entry 并排队，处理失败置 `failed=true` 保留 `latestSnapshot`，退避定时器与下一次 `ensure` 都走 `retryEntry`；`merged` 详情读失败/缺 oid 不写不完整 DONE，保持 `REVIEW+prUrl` 并用 `forge.refresh(ref)` 补 poll（Forge 在 merged 后已停自动轮询）。所有回调 catch 后入 warning，不向外抛。

## 6. 状态语义（台账 / 副本 / watch / 标签）

| 事件 | 台账 | 副本与分支 | watch | status:* 标签 |
|---|---|---|---|---|
| PR merged | `DONE`，`mergeCommit`（真实 oid）、`mergedAt`、`remoteMerged:true` | `cleanupMergedPrCopies` 删 worktree 与 `issue-<id>` 分支（仅确认 DONE+remoteMerged）；本地 main 不动 | 处理后 dispose | 共享 `syncWatcherStatusLabels` 写 `status:done`；无 workspace token 时记 `statusLabelPending`，下一轮 `runGithubSync` 收敛 |
| PR closed 未合入 | 若 issue 仍 open → `READY`（`lib/remote-sync.js:231-237`）；不动 merge 证据 | 不清理（PR-ready 入口已自行拆副本的保持已拆，不重建） | 保留（closed 仍按 Forge 空闲节奏轮询 reopen，且保留同 attempt 身份） | 写 `status:ready`（同上 token 兜底） |
| PR closed→open（未合入后重开） | 不自动改状态（`READY` 保持；避免覆盖返工/标签结论） | 不动 | 保留，后续 merged 仍会命中 | 无动作 |
| 远端 issue 重开（closed→open） | `newAttempt`：attempt+1、`READY`（`lib/remote-sync.js:202-209`）；store 清旧 `mergeCommit` | 既有派单流程重建/复用副本 | 旧 attempt PR 的 Entry dispose；后续新 PR 再注册 | 既有 `runGithubSync` 的 `newAttempt` 路径写 `status:ready` |
| merged 后 issue 重开 | 新 attempt `READY`；旧 PR 因 attempt 不匹配不再把新 attempt 写 DONE | 同上 | 旧 Entry dispose | 同上 |
| Forge failure（未登录/限流/缺 provider） | 不改 | 不改 | 保留，Forge 自己退避；恢复后继续 | 不改 |

## 7. 验证（实施单必跑）

新增 `test/forge-watch.test.mjs`（node:test + 假 `forge.watch/refresh/changeRequestFromUrl` + 假 `ctx.inject`，不联网）用例：

1. 建 PR 落账 → 以 `prUrl` 解析出 ref、`watch` 调用一次；重复 `ensure` 不再加 watch。
2. **启动自动恢复**：用假 ctx 走 `apply`/`initForgeWatch` + 假 `listDirs`，台账预置 `REVIEW+prUrl` 单；不调用 `ensureWatcher`/`runGithubSync`/任何命令，启动收敛即注册 watch；首次 poll `merged` → 详情读 → 落 `DONE + 真 mergeCommit + remoteMerged` → 清理一次。另测：启动时无 Forge 不抛；随后注入 Forge 回调执行并自动注册。**已有 watch 且 `latest=merged`**（F1）：假 Forge 按真语义预置该 ref 已有 Watch 及 `latest=merged`（新 `watch()` 只往 listeners 加回调，不立即 poll、不补发旧快照，merged 无后续 poll）→ `ensure` 注册后仍经 `forge.latest(ref)` 重放落 `DONE` + 清理，不依赖新 poll；已有 `latest=open/closed` 时另断言调了 `forge.refresh(ref)` 补 poll（不传 `maxAgeMs`）。
3. **本地单标签保持**：`githubNumber` 缺失、`tags:['keep']` 的本地单，分别注入 merged 与 closed 快照——merged 后 `status==='DONE'` 且 `tags===['keep']`，closed 后 `status==='READY'` 且 `tags===['keep']`（走 `prActionsForLocal`，不产生 `updateSnapshot` 清空）。
4. 重复 merged 快照/重放：第二次无 `upsertIssue` 状态写，清理不重复动作。
5. 合并详情读失败（或 `mergeCommit` 为空）：不写 `DONE`，`status` 仍 `REVIEW`，有 warning；随后 `refresh` 成功一次 → `DONE`。
6. **失败重试闭环**：首次 `upsertIssue` 抛错（Forge 已因 merged 停自动轮询）→ `entry.failed===true` 且 `latestSnapshot` 保留；再调一次 `ensureForgeWatchForIssue`（或触发退避定时器）→ 调 `refresh` 并重放快照/详情 → 落 `DONE`，全程 `watch` 调用次数不增加。
7. closed 未合并快照（`mergedAt:null`）→ `READY`，worktree 保持；closed→open 快照 → 状态不变。
8. issue 重开后旧 PR 的 merged 快照 → 不写 `DONE`；旧 watcher 已 dispose。
9. 清理失败（`cleanupWorkspace` 返回 `ok:false`）→ 本行 `worktree` 保留；下一次 `ensureForgeWatches` 重试并清空。
10. **Forge 热启用/禁用**：假 `ctx.inject` 先提供 forgeA → watch 1 个；模拟子 fiber dispose（禁用）→ 旧 watcher dispose、残留 0；提供 forgeB 重新执行回调 → 重扫并注册新 watch（不沿用旧 Entry），forgeA 的迟到回调被 `gen` 丢弃，forgeB 快照正常落账。
11. `ctx.inject` 回调未执行（无 Forge）→ `init/ensure/建 PR 钩子` 均不抛、不覆盖原 `persistPrIdentity` 结果；既有 `runGithubSync` 兜底测试照旧通过。
12. `failure` 更新（`rate-limited` / `unavailable`）→ 台账无写入。
13. **状态标签接线**：注入 workspace `.Concerto/github-token` 时，Forge merged → 共享 `syncWatcherStatusLabels` 被调用且远端标签接口收到 `status:done`；无 token 时 `statusLabelPending` 记下当前状态、返回 warning；随后模拟一次带会话 token 的 `runGithubSync` → 标签收敛为 `status:done`。无 `githubNumber` 的本地单跳过标签同步且无报错。
14. 两工作区同 issue 号各自 watch 互不覆盖；插件 dispose 后残留 watch 数为 0、重试定时器清空。
15. **并发 ensure 去重**：假 `loadIssues`/`changeRequestFromUrl` 故意延迟（让 `ensureForgeWatchForIssue` 停在 `await`），同时并发调两次（或两次 `ensureForgeWatchesForDirs`）→ `watch` 只调用 1 次、只留 1 个 disposer；再注入旧 generation/被替换 Entry 的迟到回调 → 被身份校验丢弃，不入队。
16. **守卫拒绝不吞**：merged 快照下让 `upsertIssue` 返回 `{ok:false, code:'ISSUE_ALREADY_CLOSED'}`（`applyRemoteActions` 不抛错、只进 `rejected`）→ 不清理副本、不回写标签、不释放 watcher、不回读为 DONE；`entry.failed===true` 且 warning 带该 code；退避重试/下一次 `ensure` 重放后成功才落 DONE。closed 被拒用真实的已落地单（DONE + `mergeCommit`，`isClosed` 且 `!isLanded` 不成立 → 被 `ISSUE_ALREADY_CLOSED` 拒）断言不释放 watcher；RUNNING 单的 closed 快照走 `source:'remote'` 豁免，预期是正常落 `READY`，不作为拒绝用例。
17. **启动扫描口径**：台账预置两条 —— `REVIEW + prUrl`（无 `prNumber`）与 `READY + prUrl + prNumber`：启动扫描只给前者注册 watch；后者不补 watch（进程内保留的 Entry 不受影响），由 `runGithubSync` 兜底。

运行：`node --import test/helpers/coordinate-home.mjs --test test/forge-watch.test.mjs test/remote-state-writeback.test.mjs test/pr-mode.test.mjs test/status-label-sync.test.mjs test/worktree-cleanup.test.mjs`，再跑全量 `npm test`。

验收清单：

- [ ] 插件启动后未执行任何命令/工具/Web 动作，`REVIEW+prUrl` 的单已注册 watch；无 Forge 时启动不抛，Forge 出现后自动补注册；若 Forge 已有该 ref 的共享 watch 且 `latest=merged`（已停轮询），注册后仍通过 `forge.latest(ref)` 重放落 `DONE`（不依赖新 poll）。
- [ ] Forge 禁用再热启用后旧 watcher 全部释放，新实例重扫并重建 watch，不沿用旧 Entry。
- [ ] 无 `githubNumber` 本地单在 merged/closed 事件后 `tags` 保持；不产生 `updateSnapshot`。
- [ ] `upsertIssue` 抛错后，`ensure` 或退避重试能重放快照/`refresh` 收敛，且不重复注册 watch。
- [ ] 并发两次 `ensure` 只注册一次 `watch`（跨 `await` 用 `active.pending` 占位 + 同步落 Entry/watch）；旧 Entry / 旧 generation 的迟到回调按 `entries.get(key) === entry` 丢弃。
- [ ] `applyRemoteActions` 返回的 `rejected` 含本单条目（`upsertIssue` 返回 `ok:false`）时不算收敛：不清理、不改标签、不释放 watcher、不写 DONE，置 `failed` 待重试。
- [ ] 启动/重载扫描只认 `REVIEW + prUrl`（不要求 `prNumber`、不扩 `READY`）；`READY` 单进程内继续观察、重载后由 `runGithubSync` 兜底。
- [ ] 合并只在拿到真实 `mergeCommit` 后落 `DONE`；重复 merged 不重复写账；清理只在 DONE+remoteMerged+worktree 条件成立时发生，失败可重试。
- [ ] DONE/READY 后远端 `status:*` 标签被共享 `syncWatcherStatusLabels` 调用；无 token 时记 pending 并由下一轮 `runGithubSync` 收敛。
- [ ] closed-unmerged → READY 且不删副本；reopen 语义按 §6 表。
- [ ] 没有提交旧方案中的自建 CI 面板、失败通知、轮询提醒、`sync.health/notices` 字段。

## 8. 隐患反思（按咬人程度排序，机制层收口）

- **H1（最高）合并事件一次性 + Forge 合并后停 poll + 内存态丢失**：回调处理失败或进程重启后事件不再来，单子卡 `REVIEW`。
  - 根源处理：启动生命周期同步兜底——`apply(ctx)` 的既有启动收敛块用已知目录扫台账注册 watch，`ctx.inject(['forge'])` 每次服务出现/重建再扫；台账 `REVIEW+prUrl` 是持久待收敛记录（`READY` 单由 `runGithubSync` 兜底）；注册 watch 后同步 `forge.latest(ref)` 重放已有快照（覆盖共享 watch 已有 `latest=merged` 且 Forge 已停轮询——此时新 listener 不会收到任何 poll），非 merged 再 `forge.refresh(ref)` 补 poll；Entry 保留 `latestSnapshot`，失败走 `retryEntry` 重放并 `forge.refresh(ref)`，不信内存队列保证送达。
  - 表面做法（不要单独采用）：只挂在 `ensureWatcher/runGithubSync`（启动不自动调用）或只在内存里 `setTimeout`，进程一挂就丢。
  - 可断言验收：假 ctx 只跑 `apply` 启动、不调任何命令，`REVIEW+prUrl` 仍注册 watch；Forge 已有该 ref 的 watch 且 `latest=merged` 时仍能重放落 `DONE`；首次回调前抛错后 `ensure`/重试能落 `DONE`。
- **H2 快照无 `mergeCommit` 却直接落 DONE**：台账出现无证据 `DONE`（`outcome` 的 `DONE_UNEXPLAINED`）。
  - 根源处理：merged 分支唯一入口先读详情，要求非空 `mergeCommit` 与 `mergedAt`；不满足不写 DONE，不放宽 `reconcile/landMerge` 的证据约束。
  - 表面做法：写空 `mergeCommit` 或拿 `closedAt` 当合并证据。
  - 可断言验收：详情读失败/缺 oid 时 `getIssue().status !== 'DONE'` 且 `mergeCommit` 保持空。
- **H3 本地单被额外 action 清空字段**：直接 `reconcile(issue, cachedRemote(issue), pr)` 会为无 `githubNumber` 本地单产生 `updateSnapshot`，经 `lib/watcher-remote.js:59-76` 把 `tags:['keep']` 写成 `[]`。
  - 根源处理：两条路径共用 `prActionsForLocal` 的同一白名单 `local.githubNumber || action.type === 'setStatus'`（源自 `lib/watcher-sync.js:224-225`）；不改 `cachedRemote` 也不在 Forge 分支另写一条过滤。
  - 表面做法：只在 Forge 分支拷一份 `if` 或事后回填 `tags`。
  - 可断言验收：本地单 merged/closed 后 `tags` 仍为 `['keep']`，且 `applyRemoteActions` 未收到 `updateSnapshot`。
- **H4 乱序/迟到快照与旧 attempt 事件**：merged 之后的 open/closed 旧快照把状态打回；旧 PR 的 merged 事件把已重开的新 attempt 写成 DONE；换 Forge 实例后旧 watcher 的事件污染新代。
  - 根源处理：按 issue 串行 + 只取最新；继续用 `prForAttempt`（`lib/remote-sync.js:109-116`）与 store 终态/单调守卫；attempt、pr 身份或 `gen`/`forge` 变化即 dispose 旧 watcher 并丢弃旧代回调。
  - 表面做法：只比时间戳。
  - 可断言验收：DONE 后注入 stale CLOSED/OPEN 快照状态不变；`attempt+1` 后旧 PR merged 不写 DONE；forgeA 迟到回调在 forgeB generation 下被丢弃。
- **H5 生命周期与可选依赖（含热启用）**：把 `forge` 写进静态 `inject` 会在 Forge 缺失时整插件不加载；用命令的临时 ctx 调 `watch` 会在命令结束后被回收；每入口无脑 `watch` 会在同一 Watch 上累加 listener 回调（同一快照重复处理）；Forge 被禁用后热启用时旧 Entry 的 `dispose/forge` 引用指向已失效实例。
  - 根源处理：静态 `inject` 不加 `forge`；用 `ctx.inject(['forge'], forgeCtx => …)` 作为可选子上下文，watcher 绑定在 `forgeCtx`；回调每次执行新建 generation，先清旧 Entry 再重扫 `listDirs()`；`forgeCtx.effect` + 外层 `ctx.effect` 双保险清理；所有 Forge 调用 try/catch，缺失时退回 `runGithubSync`。
  - 表面做法：只在 `ensure` 里 `ctx.get('forge')` 现读，旧 Entry 不随实例变化重建。
  - 可断言验收：无 Forge 时 `apply/init/ensure` 不抛；重复 `ensure` watch 调用次数为 1；禁用→启用后旧 watch 计数清零、新实例各单重新 watch 1 次；插件 dispose 后残留 watch=0。
- **H6 监听器异常被吞、半写状态、重试被去重挡住**：`watch` 回调抛错由 Forge 记日志后跳过；`upsertIssue` 半途失败后，若 `ensure` 因「同 ref 已有 Entry」直接返回，而 Forge 在 merged 后已停自动轮询，单子会永远停在 `REVIEW`。
  - 根源处理：回调只入队并 catch；Entry 保存 `latestSnapshot`，失败置 `failed=true` 并安排退避 `retryEntry`（重放 + `forge.refresh(ref)`）；`ensure` 对 `failed/dirty` 的 Entry 必须走 `retryEntry` 而不是去重返回；所有写走 `upsertIssue` 原子写，进程重启由启动扫描重建。
  - 表面做法：只去重不重试，或只依赖 Forge 再发事件。
  - 可断言验收：注入一次 `upsertIssue` 抛错（merged 已停 poll）后，再次 `ensure` 或触发重试定时器 → `DONE`，`watch` 次数不增加。
- **H7 把 failure 当状态、把 closed 当未合入的误判**：`unavailable/rate-limited` 触发误改；`merged` 快照无 `mergedAt` 被 `reconcile` 的 `mergedPr`（要求 `mergedAt` 真值）判成非 merged。
  - 根源处理：failure 分支不调 `reconcile`；merged 先补详情得到 `mergedAt/mergeCommit` 再走 `mergedPr`，closed 只在详情确认非 merged（或 `mergedAt:null`）时走 closed-unmerged 分支。
  - 可断言验收：`failure` 更新无台账写；merged 详情缺失时不会误走 READY 分支。
- **H8 标签回写缺会话 PAT**：Forge 分支没有 parent 会话，直接拿不到会话级 token；若因此不调 `syncIssueStatusLabels`，远端 `status:*` 会停在旧值。
  - 根源处理：把 `syncWatcherStatusLabels` 提为导出并在 Forge `applyRemoteActions` 后同路径调用；`gh.repo` 由 `issue.repo || parsePrUrl(prUrl).repo` 取得，token 用 `loadSessionToken(dir)`（工作区级回落）；无 token/失败由 `syncIssueStatusLabel` 落 `statusLabelPending` + warning，既有 `runGithubSync`（会话 PAT）下一轮收敛。不能把标签同步挪到「以后再说」而不接线。
  - 表面做法：只在 `runGithubSync` 里写标签，或在 Forge 分支静默跳过。
  - 可断言验收：有 workspace token 时 merged 立刻写 `status:done`；无 token 时 pending 被记下，下一轮 `runGithubSync` 收敛；无 `githubNumber` 的本地单跳过且无报错。
- **H9 watch key 跨仓库串台**：只按 `issue.id` 做 key 会让两个仓库的 #12 互相覆盖 disposer，出现看错 PR / 不再更新。
  - 根源处理：key 必须含 `canonicalWorkspace(dir)`；Entry 存 gen/refKey/attempt，更新前再对一次。
  - 可断言验收：两临时仓同号单各注册一次、互相 dispose 不影响对方。
- **H10 异步 ensure 并发重复注册 / 守卫拒绝被当成功**：启动扫描与 `ctx.inject` 回调都可能并发调 `ensureForgeWatchesForDirs`，只在读 issue 后查「Entry 是否已有」会双双通过检查；`applyRemoteActions` 把 `upsertIssue` 的 `{ok:false}` 收进 `rejected` 不抛错，只看抛错会把未落地当成功并释放 watcher，单子卡 REVIEW。
  - 根源处理：`active.pending` 在途占位（入口同步 set、finally 才删，覆盖读 issue 的 `await`）+ Entry/watch 在解析出 ref 后、无 `await` 的同步段完成；`onUpdate` 先校验 `entries.get(key) === entry` 再校验 gen/forge；收敛判据显式检查 `applied.rejected` 无本单条目并回读台账确认目标状态，不满足时对 merged 置 `failed` + 退避重试、不清理不释放 watcher。
  - 表面做法：只写「已有 Entry 就返回」；或只 `try/catch` 包住 `applyRemoteActions` 而不看 `rejected`。
  - 可断言验收：并发两次 ensure → watch 计数 1；`upsertIssue` 返回 `ok:false` → 无 DONE、无清理、无 watcher 释放、`failed===true`，重放成功后收敛。
