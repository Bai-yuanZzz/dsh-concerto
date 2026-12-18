# Forge 接线设计（#316）

用 DSH Forge 的 PR 观测（`ctx.forge.watch`）替代 Concerto 自建 PR 状态轮询/提醒方案，只解决「PR 合并 / 关闭未合入 / 重开」三件事怎么进台账。依据：本机 `dsh-experimental-forge@0.3.0-rc.1` 源码（`src/index.ts` 的 `watch/refresh`、`src/types.ts` 的 `ChangeRequestSnapshot`）。

## 1. 职责边界（谁干什么，明确不干什么）

| 能力 | 归属 | 落点 / 说明 |
|---|---|---|
| PR 状态采集、轮询节奏、退避 | DSH Forge（github provider） | `ctx.forge.watch(ref, listener)`；open 活跃 15s / 空闲 60s、closed 空闲轮询以发现 reopen、merged 后停止自动轮询；结果只在进程内存，重启即丢 |
| 建 PR、push、幂等认领同 head PR | Concerto | 既有 `createPr` / `submitPrForIssue`（`lib/concerto-pr-create.js:93-201, 215-246`）；Forge 不提供建 PR API，这一段不动 |
| 台账状态翻译与证据 | Concerto | 既有 `reconcile`（`lib/remote-sync.js:158-240`）+ `applyRemoteActions`（`lib/watcher-remote.js:120-163`）；Forge 只当事件源，不进台账 |
| `mergeCommit` / `mergedAt` 证据 | Concerto | Forge 快照没有 `mergeCommit` 与 `mergedAt`；merged 时复用既有 `fetchPrByNumber`（`lib/concerto-github-read.js:217` 的 `gh pr view --json …,mergeCommit`）取真实 oid |
| 副本/分支清理 | Concerto | 既有 `cleanupMergedPrCopies`（`lib/watcher-sync.js:45-65`）：仅 `DONE + remoteMerged===true + 有 worktree` 时删副本与本分支；closed-unmerged 不清 |
| 审校回写 PR、状态标签回写 | Concerto | 既有 `syncPrReviewAfterPr`（`lib/concerto-pr-create.js:240-245`）与 `syncWatcherStatusLabels`（`lib/watcher-sync.js:82-137`）不动 |
| PR 的 UI 展示 | Forge 客户端 UI | 不另做面板组件 |
| GitHub issue 同步、收件箱、派单 | Concerto（既有） | `runGithubSync`（`lib/watcher-sync.js:143-262`）保留；同时作为 Forge 不可用时的 PR 状态兜底 |
| PR 页面里的 CI 状态 | Forge（`snapshot.checksRollup/checks`） | Concerto 不接 CI 字段、不入台账 |

**明确删掉、不再接的旧方案**（来自 `docs/pr-monitor-architecture.md` 的 B1–B5 / #315 草案）：

- 自建 CI 面板与 `ci*` 台账字段；
- PR/CI 失败通知、提醒投递、指纹去重与退避；
- 「轮询未启用 / 心跳过期」提醒与 `bindings.json` 的 `sync.health`/`notices`；
- Concerto 自建 Forge 风格轮询器与 `autoMerge` 原因持久化。

以上能力归 Forge 的 UI 与轮询自身。

## 2. 数据流（创建 → 监听 → 合并/关闭 → 收尾）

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
    PR->>LED: persistPrIdentity：REVIEW + prUrl/prBranch/prNumber/headSha（keep）
    PR->>FW: ensureForgeWatchForIssue(dir, id)
    FW->>FG: changeRequestFromUrl(prUrl) → watch(ref, onUpdate)
    Note over FG: 首次 poll 立即；open 活跃/空闲节奏；失败退避；
    FG-->>FW: update {snapshot|failure}
    FW->>FW: 串行队列 + 身份校验（prNumber/prAttempt/head）
    alt state=merged
        FW->>GH: fetchPrByNumber(取 mergeCommit/mergedAt)
        GH-->>FW: 真实 mergeCommit.oid / mergedAt
        FW->>REC: reconcile(local, cachedRemote, pr) → setStatus DONE
        REC->>LED: DONE + mergeCommit + mergedAt + remoteMerged:true
        FW->>WT: cleanupMergedPrCopies(dir)
        WT->>LED: worktree=''（删除失败留待重试）
    else state=closed 且 mergedAt 空（未合入）
        FW->>REC: reconcile → setStatus READY（不动副本）
        REC->>LED: READY（保留 pr 身份，watch 继续）
    else state=open（含 closed→open 重开）
        FW->>REC: 无状态动作（不回翻本地状态）
    end
```

创建入口（均走 `persistPrIdentity`，`lib/concerto-pr-create.js:41-55`）：`submitPrForIssue`（`:215-246`）、`/concerto-watch pr`（`lib/watcher-command.js:129-168`）、`code_op pr`（`lib/tools-concerto-pr.js:10-75`）。PR 身份落账成功后由 `persistPrIdentity` 尾部调一次 `ensureForgeWatchForIssue(dir, id)`；失败只留 warning，不挡 PR 回执。

## 3. Forge 接口事实（接线必须按这个来）

- `ctx.get('forge')` 取服务；不要写进插件 `inject`（`lib/index.js:51` 维持 `['tools','commands','webServer']`）。Cordis `ctx.get(name)` 是无 inject 要求的读取入口；Forge 未装/被禁用时返回空值。
- `const ref = forge.changeRequestFromUrl(issue.prUrl)`；没有 provider 时该方法会抛，必须包在 try/catch，拿不到 ref 视为「Forge 不可用」跳过。
- `const dispose = forge.watch(ref, listener)`：返回 disposer，effect 挂在**调用时的 ctx fiber**（当前 user fiber）上——必须用插件 `apply(ctx)` 里那个长生命周期 ctx 调，不能拿命令处理器的临时 ctx。`listener(update)` 同步调用，抛错会被 Forge 记日志后吞掉，所以回调内只入队、不抛。
- `update = { key, fetchedAt, snapshot } | { key, fetchedAt, failure }`；`failure.code` 取 `not-found|unauthenticated|too-large|stale|rate-limited|unsupported|tool-missing|unavailable`。failure 不是状态变化，台账不动。
- `snapshot.state` 为小写 `open|closed|merged`；有 `headSha/baseBranch/closedAt/checksRollup/autoMerge/...`，**没有 `mergeCommit`、没有 `mergedAt`**。
- `merged` 后自动轮询停止（终态）；`refresh(ref)` 可强制再 poll 一次；`closed` 仍按空闲节奏轮询以发现 reopen。
- 同 ref 多次 `watch` 会累加 watcher（各占一个订阅），必须自己按 key 去重。

## 4. 接线方案（最小改动清单）

新增 `lib/concerto-forge-watch.js`（唯一新模块，无新存储）：

- `initForgeWatch(ctx)`：保存插件 ctx、建 `watchers = Map<dirKey, Entry>`（`dirKey = canonicalWorkspace(dir)+'::'+issueId`，防两仓库同单号串台）与按 issue 的串行队列；注册一次 `ctx.effect(() => disposeAll)`。Forge 缺失时不建任何定时器。
- `ensureForgeWatches(dir)`：读 `loadIssues(dir)`，对每条 `prUrl && prNumber` 且未终结（`status` 非 `DONE/FAILED`、且无 `mergeCommit`）的记录调 `ensureForgeWatchForIssue(dir, id)`。含 `REVIEW`（主场景）与「PR 已关未合入被打回 `READY`、仍保留同 attempt PR」的单。
- `ensureForgeWatchForIssue(dir, id)`：读 issue → `prUrl` → `changeRequestFromUrl` 得 ref。已有 Entry 且 refKey 相同 → 直接返回（不重复 watch）；refKey 变了（新 PR）→ 先 `dispose()` 旧 watcher 再 watch 新的。issue 终结 / 无 prUrl / attempt 变更导致 PR 不再属于当前 attempt → dispose 并删 Entry。
- `onUpdate(dir, id, update)`：只接受 `snapshot`；按 issue 串行、合并最新（处理中再来更新只留最后一份）。检查当前 issue 的 `prNumber/prAttempt/attempt` 与 ref 对应，不匹配直接丢弃（旧 attempt PR 不作用于新 attempt）。`failure` 仅记 `logRemoteWarning({type:'forge-watch', dir, id, code})`（同 code 连续只记一次），不进 reconcile。
- 快照 → reconcile：
  - `merged`：若台账已是 `DONE` 且已有 `mergeCommit`，跳过详情读，直接清理并释放 watcher。否则先 `fetchPrByNumber(仓库, prNumber, runCommand, {cwd: dir})`（`lib/concerto-github-read.js:217`）取 `mergeCommit.oid` 与 `mergedAt`；两者都非空 → 以既有 pr 形状调 `reconcile(issue, cachedRemote(issue), pr)` 并 `applyRemoteActions`。详情读失败或没有 `mergeCommit`：**不写 DONE**，保持 `REVIEW`（`REVIEW + prUrl` 本身就是持久待重试记录），记 warning，并在退避后调用 `forge.refresh(ref)` 重试；下次插件重启/`ensure` 也会重新注册并立即 poll。
  - `closed`：以 `{number, state:'CLOSED', mergedAt:null}` 走 `reconcile`；`remoteState.state==='open'` 时得到 `READY`（`lib/remote-sync.js:231-237`），不动 worktree。
  - `open`（含 closed→open 重开）：不产生状态动作。PR 重开不回翻 `READY→REVIEW`——本地状态归工作流/标签真源，避免覆盖正在进行的返工。
  - 处理完（及每次 `ensureForgeWatches` / 既有 GitHub 同步轮）调 `cleanupMergedPrCopies(dir, issueStore, runCommand)`；其失败行下轮再试。`DONE` / `FAILED` / 已有 `mergeCommit` / 无 `prUrl` 时 dispose 该 watcher。
- 本地 issue 重开（远端 issue closed→open，`lib/remote-sync.js:202-209` 产 `newAttempt`）：attempt+1 → 旧 PR 的 `prForAttempt` 守卫（`lib/remote-sync.js:109-116`）让其事件不再命中；Entry 的 attempt 检查同步 dispose 旧 watcher。store 已有 reopen 清 mergeCommit 的语义（`lib/concerto-store.js:610-613`），不新增字段。

既有文件改动（各一两处）：

| 文件 | 改动 |
|---|---|
| `lib/index.js` | `apply(ctx)` 中 `initForgeWatch(ctx)`，经 `ctx.effect` 随插件卸载 dispose 全部 watcher（放在 `createWatcher` 之前，上下文可用） |
| `lib/concerto-pr-create.js:49-54` | `persistPrIdentity` 写账成功后调 `ensureForgeWatchForIssue(dir, String(issue.id))`（try/catch，仅 warning）；覆盖所有建 PR 入口 |
| `lib/watcher.js:24-27` | `ghSync` / `ensureWatcher` 包装尾部调 `ensureForgeWatches(dir)`（try/catch），提供 reload 后的按工作区恢复入口 |
| `lib/watcher-sync.js` | 不改状态语义；把 `cachedRemote` 导出或由 `concerto-forge-watch.js` 自建同形状对象（`fromCache:true`，防 PR 事件触发标签回写）。`cleanupMergedPrCopies` 复用，不改其条件 |
| `lib/remote-sync.js` / `lib/watcher-remote.js` | 不改。`reconcile` 的 merged→DONE、closed-unmerged→READY、reopen→newAttempt 与 store 终态守卫全部沿用 |
| `test/forge-watch.test.mjs`（新增） | 假 Forge 服务 + 假 `fetchPrByNumber`/`cleanupWorkspace`，覆盖 §6 用例 |
| `docs/pr-monitor-architecture.md` | 顶部标注 PR 状态监控部分被本设计取代（Forge 承担）；保留 issue 同步相关内容 |

不新增：台账字段、独立存储、通知机制、UI 组件、Forge 的额外轮询器。

可选依赖与兜底：不装/禁用 `dsh-experimental-forge` 时，`ctx.get('forge')` 为空，`initForgeWatch` 空转、`ensure*` 直接返回；插件加载与所有 `code_*` / `/concerto-watch` 命令照常。PR 状态兜底仍是既有 `runGithubSync` 按 `prNumber` 轮询 PR（`lib/watcher-sync.js:217-228`）与 `cleanupMergedPrCopies`；即 Forge 不可用只失去更快的通知节奏，不丢状态收敛能力。Forge 晚加载时：下一次 `ensure`（`ensureWatcher` / `runGithubSync` / 建 PR）即时拾取，不在启动时阻塞。

## 5. 重放与幂等（必须成立的规则）

- **重启恢复**：Forge watcher 表在进程内存，插件重载即清空。恢复入口是既有 `ensureWatcher` / `runGithubSync` 的每工作区调用（`lib/watcher.js` 包装）→ `ensureForgeWatches(dir)` 扫台账重注册；`watch` 对新 watcher 首次 poll 立即，重启期间发生的合并会立刻补上。未开启该工作区监听的工作区不注册（监视本来就是 opt-in，无全局仓库清单可扫）。
- **重放安全**：状态写全部走 `upsertIssue`（终态守卫 + 单调性，`lib/concerto-store.js`）；`reconcile` 对已是 `DONE + 同 mergeCommit` 的单 `setStatus` 返回 null（`lib/remote-sync.js:130-133`，demo `:272` 已断言重复 merged 不再落 DONE）。重复 merged 更新不会重复写账。
- **清理幂等**：`cleanupMergedPrCopies` 仅处理 `worktree` 非空的行，成功后清空 `worktree`；失败行保持原样，下一轮再试。删除副本/分支只发生在这一个入口。
- **去重注册**：Entry 存在且 refKey 相同则不再调 `forge.watch`；refKey 变化先 dispose 旧 handle。重复 `ensure` 不累加 watcher。
- **失败可重试**：合并详情读失败不写不完整 DONE，保持 `REVIEW + prUrl`；退避 `forge.refresh` + 重启/`ensure` 重扫兜底。所有回调 catch 后入 warning，不向外抛。

## 6. 状态语义（台账 / 副本 / watch）

| 事件 | 台账 | 副本与分支 | watch |
|---|---|---|---|
| PR merged | `DONE`，`mergeCommit`（真实 oid）、`mergedAt`、`remoteMerged:true` | `cleanupMergedPrCopies` 删 worktree 与 `issue-<id>` 分支（仅确认 DONE+remoteMerged）；本地 main 不动 | 处理后 dispose |
| PR closed 未合入 | 若 issue 仍 open → `READY`（`lib/remote-sync.js:231-237`）；不动 merge 证据 | 不清理（PR-ready 入口已自行拆副本的保持已拆，不重建） | 保留（closed 仍按 Forge 空闲节奏轮询 reopen，且保留同 attempt 身份） |
| PR closed→open（未合入后重开） | 不自动改状态（`READY` 保持；避免覆盖返工/标签结论） | 不动 | 保留，后续 merged 仍会命中 |
| 远端 issue 重开（closed→open） | `newAttempt`：attempt+1、`READY`（`lib/remote-sync.js:202-209`）；store 清旧 `mergeCommit` | 既有派单流程重建/复用副本 | 旧 attempt PR 的 Entry dispose；后续新 PR 再注册 |
| merged 后 issue 重开 | 新 attempt `READY`；旧 PR 因 attempt 不匹配不再把新 attempt 写 DONE | 同上 | 旧 Entry dispose |
| Forge failure（未登录/限流/缺 provider） | 不改 | 不改 | 保留，Forge 自己退避；恢复后继续 |

## 7. 验证（实施单必跑）

新增 `test/forge-watch.test.mjs`（node:test + 假 `forge.watch/refresh/changeRequestFromUrl`，不联网）用例：

1. 建 PR 落账 → 以 `prUrl` 解析出 ref、`watch` 调用一次；重复 `ensure` 不再加 watch。
2. 插件重载恢复：清空内存表后 `ensureForgeWatches` 扫 `REVIEW+prUrl` 重注册；首次 poll 快照 `merged` → 调详情读 → 落 `DONE + 真 mergeCommit + remoteMerged` → 清理一次。
3. 重复 merged 快照/重放：第二次无 `upsertIssue` 状态写，清理不重复动作。
4. 合并详情读失败（或 `mergeCommit` 为空）：不写 `DONE`，`status` 仍 `REVIEW`，有 warning，随后 `refresh` 成功一次 → `DONE`。
5. closed 未合并快照（`mergedAt:null`）→ `READY`，worktree 保持；closed→open 快照 → 状态不变。
6. issue 重开后旧 PR 的 merged 快照 → 不写 `DONE`；旧 watcher 已 dispose。
7. 清理失败（`cleanupWorkspace` 返回 `ok:false`）→ 本行 `worktree` 保留；下一次 `ensure` 重试并清空。
8. `ctx.get('forge')` 返回空 → `init/ensure/建 PR 钩子` 均不抛、不覆盖原 `persistPrIdentity` 结果；既有 `runGithubSync` 兜底测试照旧通过。
9. `failure` 更新（`rate-limited` / `unavailable`）→ 台账无写入。
10. 两工作区同 issue 号各自 watch 互不覆盖；plugin dispose 后所有 disposer 被调（残留 watch 数 0）。

运行：`node --import test/helpers/coordinate-home.mjs --test test/forge-watch.test.mjs test/watcher-remote.test.mjs test/concerto-pr.test.mjs`（若文件名不同按实际测试名），再跑全量 `npm test`。

验收清单：

- [ ] Forge 未装/禁用时插件加载、建 PR、`code_merge`、`/concerto-watch` 全链路无异常，PR 状态仍由 `runGithubSync` 收敛。
- [ ] 建 PR 成功后台账出现 watch；插件重载后 `ensure` 能恢复 `REVIEW+prUrl` 的 watch。
- [ ] 合并只在拿到真实 `mergeCommit` 后落 `DONE`；没有 oid 时保持 `REVIEW` 并可见重试路径。
- [ ] 重复 merged 不重复写账；清理只在 DONE+remoteMerged+worktree 条件成立时发生，失败可重试。
- [ ] closed-unmerged → READY 且不删副本；reopen 语义按 §6 表。
- [ ] 没有提交旧方案中的自建 CI 面板、失败通知、轮询提醒、`sync.health/notices` 字段。

## 8. 隐患反思（按咬人程度排序，机制层收口）

- **H1（最高）合并事件一次性 + Forge 合并后停 poll + 内存态丢失**：回调处理失败或进程重启后事件不再来，单子卡 `REVIEW`。
  - 根源处理：把台账 `REVIEW + prUrl/prNumber` 本身当持久「待收敛」记录；`ensureWatcher/runGithubSync` 每轮 `ensureForgeWatches` 重注册（首 poll 立即）；merged 详情读失败用 `forge.refresh` 退避重试。不靠内存队列保证送达。
  - 表面做法（不要单独采用）：只在内存里加 `setTimeout` 重试，进程一挂就丢。
  - 可断言验收：假 Forge 上下文清空 + 首次回调前抛错 → 重新 `ensure` 后仍落 `DONE`。
- **H2 快照无 `mergeCommit` 却直接落 DONE**：台账出现无证据 `DONE`（`outcome` 的 `DONE_UNEXPLAINED`）。
  - 根源处理：merged 分支唯一入口先读详情，要求非空 `mergeCommit`；不满足不写 DONE，不放宽 `reconcile/landMerge` 的证据约束。
  - 表面做法：写空 `mergeCommit` 或拿 `closedAt` 当合并证据。
  - 可断言验收：详情读失败/缺 oid 时 `getIssue().status !== 'DONE'` 且 `mergeCommit` 保持空。
- **H3 乱序/迟到快照与旧 attempt 事件**：merged 之后的 open/closed 旧快照把状态打回；旧 PR 的 merged 事件把已重开的新 attempt 写成 DONE。
  - 根源处理：按 issue 串行 + 只取最新；继续用 `prForAttempt`（`lib/remote-sync.js:109-116`）与 store 终态/单调守卫；attempt 或 pr 身份变化即 dispose 旧 watcher。单靠「处理前比时间戳」不够，不能替代守卫。
  - 可断言验收：DONE 后注入 stale CLOSED/OPEN 快照状态不变；`attempt+1` 后旧 PR merged 不写 DONE。
- **H4 生命周期与可选依赖**：把 `forge` 写进 `inject` 会在 Forge 缺失时整插件不加载；重复 watch 会在 Forge 侧累加订阅；用临时 ctx 调 watch 会在命令结束后被 effect 回收。
  - 根源处理：静态 `inject` 不加 `forge`，`ctx.get('forge')` 按需取；用 `apply(ctx)` 保存的插件级 ctx 调 `watch`；Entry 去重/dispose；`ctx.effect` 统一清理；所有 Forge 调用 try/catch，缺失时退回既有 `runGithubSync`。
  - 表面做法：每个入口无脑 `ctx.forge.watch`、靠 catch 静默。
  - 可断言验收：无 Forge 时 `init/ensure` 不抛；重复 `ensure` watch 调用次数为 1；插件 dispose 后残留 watch=0。
- **H5 与既有周期轮询并发写同一条单 / 清理单次触发**：Forge 事件与 `runGithubSync` 同时收敛；清理失败后没有新事件可触发重试。
  - 根源处理：两条路径共用 `reconcile → applyRemoteActions → upsertIssue` 与 `cleanupMergedPrCopies` 幂等入口；终态守卫保证 DONE 不被并发 READY 覆盖；`ensure`/每轮同步都重试清理。
  - 可断言验收：并发注入 DONE 与 READY 写，最终为 DONE；清理首次失败后下一次 `ensure` 重试成功。
- **H6 监听器异常被吞、半写状态**：`watch` 回调抛错由 Forge 记日志后跳过，该次事件丢失；半写则台账停在中间态。
  - 根源处理：回调只入队并包 try/catch；去抖/串行消费；所有写走 `upsertIssue` 单条目原子写；失败可在下一轮 `ensure` 重做，不依赖事件重发。
  - 可断言验收：注入一次 `upsertIssue` 抛错后再次 `ensure`，状态收敛到目标值。
- **H7 把 failure 当状态、把 closed 当未合入的误判**：`unavailable/rate-limited` 触发误改；`merged` 快照无 `mergedAt` 被 `reconcile` 的 `mergedPr`（要求 `mergedAt` 真值）判成非 merged。
  - 根源处理：failure 分支不调 `reconcile`；merged 先补详情得到 `mergedAt/mergeCommit` 再走 `mergedPr`，closed 只在详情确认非 merged（或 `mergedAt:null`）时走 closed-unmerged 分支。
  - 可断言验收：`failure` 更新无台账写；merged 详情缺失时不会误走 READY 分支（`closed` 与 `merged` 的快照状态各自只进对应分支）。
- **H8 watch key 跨仓库串台**：只按 `issue.id` 做 key 会让两个仓库的 #12 互相覆盖 disposer，出现看错 PR / 不再更新。
  - 根源处理：key 必须含 `canonicalWorkspace(dir)`；Entry 存 refKey 与 attempt，更新前再对一次。
  - 可断言验收：两临时仓同号单各注册一次、互相 dispose 不影响对方。
