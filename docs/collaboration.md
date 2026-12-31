# 协作与合并规范（concerto）

> 本文是开发规则：多人协作、GitHub 同步、PR 合并、CI 红处理、预防措施的定稿。
> GitHub 侧状态标签、`/claim` 机器人、分支与 PR 约定见 [github-workflow.md](github-workflow.md)（#297；状态标签与认领规则以该文为准，§4 已按 #298 改写）。
> 2026-11-27 与用户讨论定稿。SKILL.md 的开工五阶段是「怎么开发」，本文是「怎么合流」。行号按合并后的 main 树 `4344a4521baf9543dc3aaaa270d8ca3c80b2cc76` 取（banner 只锚主干提交：本仓 main 走 squash 合并，锚在本条分支提交上的 sha 一合并就成悬空提交，`doc-line-ref-basis` 之后会持续 FAIL、这文件谁都改不动 —— #416 的 `ab18f4a…` 就是这么死的。跨 commit 会漂，引用前先重 grep）。

## 0. 总原则

- **上游预防 > 下游修复**：预防把红变少，CI 把漏网的拦住，两层各管一段。
- **分字段定权威**：永远没有「两边同时改同一字段」，因此不需要冲突解决器。
- **决策在人，记账和同步在插件**：人只做评审与高风险合并，其余全自动。
- **审校报告是输入不是许可**：审校/审计结论只说明「要改什么」，写权只有一样 —— 副本写者位
  （台账 `childId`）。插件自动起的会话（审校 FAIL 打回、回归重派）prompt 头部固定写明这一点；
  写者位不是你的，就只读核对、等待交接，不得改动副本。
- **开工先自检副本脏改动**：写会话动手前跑 `git --no-optional-locks -C <副本> status --porcelain`；
  有改动且归属判不出是你的（按会话标记 / 台账 `childId` 判）就停下上报「副本已被 `<sid>` 占用」，
  别覆盖别人的活 —— 工具闸同样按台账 `childId` 核对写者位（`WRITER_SLOT_TAKEN`），
  `bash` / `pwsh` 也算（否则一条 `git checkout -- .` 就绕过去了）。
- **换绑不是封锁**：`childId` 可能被人按会话名登记，而领位的会话报的是会话 id。两者是不同字符串时
  一律按「另一个人」处理（不猜、不做名字/id 换算），老会话判出还活着就拒 `CHILD_CONFLICT` 并点名 owner，
  台账一条不动。`settled` 墓碑只禁「复用那个已结算的会话」——不封锁这张单：判死照样换绑，且已有墓碑的键不再重复落。
- **两道闸对墓碑的态度不一样，这不是矛盾**：派单侧（`decideReuse`）墓碑**不封锁这张单**（判死照样换绑到新
  `childId`）；工具闸（`MARK_SETTLED`）墓碑**优先于登记**（退休的会话 id 永远不能再写，哪怕它的名字键上还留着
  登记）。原因是「换绑换的是身份，不是复活身份」：新 `childId` 不是墓碑键，照样能派能写；旧会话是墓碑键，永远不能写。
- **墓碑只增不减，被错落墓碑的唯一恢复路径是换绑新写者**：删墓碑没有入口，补登记也压不过它 —— 所以别试着去删或去
  补。给这张单换一个新写者（`code_op {op:"set", id:N, childId:"<新会话>", rebind:true}`），这张单就继续往下走；
  旧会话本来就该退休。会话 id 一旦被当成墓碑，它此后永远写不进这张单。撤销老登记失败（回执点名 `code_op unmark`）
  时同理：老写者已被墓碑挡住，残留登记只是台账上的脏，按回执清掉即可，不影响新写者。
- **过期只影响清理，不影响写盘（#196）**：`marks.json` 的 `at` 是「登记写了多久」，拿它决定「现在还算不算数」
  会删掉活的写者 —— 长跑会话没有续期路径，25h 前登记的会话照样在跑。所以写盘路径（`updateMarksFile`）
  **一个时间判定都不许有**，删任何键之前必须过 `sweepSettledMarks()`：**唯一允许判死的地方**，判死证据是
  **结算墓碑**（`runtime/settled-<executor>.jsonl`），条件是「过期 且 有墓碑」，两个都缺就留；
  判不出死活的一律留（宁留脏，不许凭空判死）。触发点只有两个：插件启动（`lib/index.js`，新进程必扫一遍）、
  结算收尾（`lib/index-child-end.js` 的 `sweepSettledMarksIfDue`，同进程 1 小时内不重复）；
  每次都往 `runtime/marks-sweep-<executor>.jsonl` 留一条 `{at, basis, removed, kept}`。
  `MARK_TTL_MS` 的数值只是**清理宽限期**，不是有效期。守这条形状的是判据 `marks-ttl-in-write-path`（FAIL）；
  它只认 `updateMarksFile` 函数体内新增的时间判定（不追被调函数），所以别以为「包一层 helper」就绕得过审校。
- **审校/审计结算不删登记，改写 `settledAt`（#402）**：审校会话（reviewer/auditor）结算时**不再**把登记抹掉，
  而是把 `settledAt` 写进那条登记（`markChild(childId, {…, settledAt})`，`lib/index-child-end.js` 的 `unmarkSettled`）。
  原代码用 `unmarkChild` 删键，结果是审校结过一次账后再结算（主管回头补 `TEST-COVERAGE`）就判不出归属，
  报告被整轮丢弃（只进对话）。留着 `settledAt` 让「这轮结算属于谁」一直可判；清理照旧只认「过期 且 有判死证据」，
  判死证据因此有两条：结算墓碑，或登记自己的 `settledAt`（`lib/session-roles.js` 的 `sweepSettledMarks`），
  `basis` 记的是这一轮的判据原文 `expired>24h && (settledAt || settled-tombstone)`（`MARK_TTL_MS` 变则跟着变）。**`settledAt` 只管清理，不管写闸**：工具闸仍只认墓碑 `MARK_SETTLED`，
  审校会话能再结算正是靠这一点。`index.js` 的审计在飞判定、`index-compaction.js` 的会话诊断都跳过带 `settledAt` 的登记。
- **判不出归属的登记用 `adopt=true` 接管（#218）**：`code_op {op:"unmark", id:N, sessionId:"<键>", adopt:true}`
  只放行「登记自身判不出 `(repo, issue)`」的键（没有 `issue` 字段、没有 `issue:<N>` label、也没有 `issue-<N>`
  副本路径）—— 正是过去三个入口一起抛 `MARK_OWNERSHIP_UNKNOWN` 的那批。有归属的键照旧逐条比对，所以 `adopt`
  删不掉别人的活登记，它不是抢键后门；`id` 仍然必填（接管的是登记，标签只给流水与台账用）。接管必留痕：
  回执写「已接管无主登记 `<键>`（原 issue 字段为空）」，审计流水 `runtime/adopted-<executor>.jsonl`
  （`{key, by, issue, at}`），台账 `unmarkAdopted: [{key, at, by}]`（追加，不覆盖历史）。
  **上限**：`adopt` 不加身份闸 —— 无主登记按定义没有属主，加闸等于把它重新锁死；任何能调 `code_op` 的会话都能接管删除，
  代价靠 `runtime/adopted-*.jsonl` + 台账 `unmarkAdopted` 事后对账，不靠事前校验。
- **`childId` 是身份键，会话名字只是别名（#191）**：台账与墓碑里只允许出现**能在 `marks.json` 里解析到登记**的键。
  唯一写入口 `applyIssuePatch`（`set` / `dispatch` / `rebind` / 回滚都从它落盘）当场拒收解析不到的键
  （`CHILD_ID_UNRESOLVED`）。**`set` 还要更早一层：没登记就拒 `CHILD_ID_UNREGISTERED`**，不再「先登记再落盘」——
  闸的问询对象（`marks.json`）与写端如果落在同一次调用里，这条闸就退化成「谁声明谁算」（#191 三审返工）。
  合法写入方各自在写之前建登记：派单走 `bindExisting` → `markChild`（host 登记）与 `ensureWriterMark`；
  外部（非插件起的）会话只能显式 `adopt:true` 记名 —— 登记带 `provenance:'typed'`、台账带
  `childIdProvenance: {kind:'typed', at, childId}`、回执只说「已记名（未验证）」。
  **typed 不是判活证据**：`classify` 面对 typed 只出 `UNKNOWN`（连 `DEAD` 都不给，死证同样是借父会话目录借来的），
  所以 typed 写者要走换绑必须人工 `rebind:true` + `operator`，不许由名字自己走成自动换绑。
  **没有公开开关**（`childIdUnverified:true` 已撤回）：例外钉在来源（`opts.origin`）上：
  `lib/remote-store.js` 的两条远端重放路径（`bindRemoteIssue` / `importRemoteIssues`）传 `{ origin:'remote' }`
  跳过解析，并在台账记 `childIdUnverified: {at, reason:'remote-replay', childId}` 事后对账。
  另有一条**回滚例外**：`lib/concerto-writer.js` 领取失败按快照整体退回（老写者的登记可能早被清理清掉 ——
  清理只认「过期 + 结算墓碑」，见上文 #196 那条、或 #191 之前就没登记过）时传 `{ origin:'rollback' }`；来源放行之外还要求**值**是那个前任 ——
  必须等于 `prev.rebind.from`（与 `prev.childId` 同值本来就按幂等放行），两个条件同时成立才放行，并记
  `childIdRestored: {at, reason:'rollback', childId}`。只钉来源 = 谁都能自称回滚；只钉值 = 读到台账就能退回任意前任。
  不放行的话整笔回滚不落盘，台账就停在「没建出来的新 childId + RUNNING」，比留着旧值更糟。
  另有一层形态预检：`set` 在**登记之前**就挡掉不可能是会话 id 的值（中文、空白、控制字符），免得入口先把它
  登记成身份。**这是对「守卫放一处」（施工单第 3 步）的显式偏离**：预检故意不进 `applyIssuePatch`，
  因为它必须发生在 `markChild` 之前 —— 一旦登记成身份，真假就判不出来了；且它与入口闸的判据不同
  （值像不像会话 id vs 解析不解析得出登记 / 是不是插件自己起的），不是同一道闸写两遍。
- **能解析到登记还不够，那条登记得是你这张单的（#197）**：同一条入口闸里还要比对归属 —— 解析出的
  `mark.issue` 非空且不等于本单号 → 抛 `CHILD_ID_FOREIGN`（回执点名它属于哪张单）。`mark.issue` 为空的历史
  登记照旧放行（不追溯老台账），来源豁免（`remote` / `rollback`）同样不受影响。`set` 侧把这两条横向拒绝
  （`CHILD_ID_UNRESOLVED` / `CHILD_ID_FOREIGN`）都收成结构化回执，不再以裸异常逃出。
- **工具闸是已知不完整的（#416 后的形态）**：受管表不再是白名单 —— `write`/`edit` 取 `file_path`，`apply_patch`
  取补丁文本里的 `*** Update File:` / `*** Add File:` / `*** Delete File:` / `*** Move to:` 行（`PATCH_TOOLS` /
  `patchTargetsOf`，`lib/concerto-tool-gate.js:46`、`:70`），`READ_ONLY_TOOLS`（`:56`）里列的工具本闸不判，
  **表外**工具一律只核对写者位 —— 目标路径判不了就按「可能写盘」处理。这是 fail-closed：漏登记的代价只是
  「非写者会话多拒一条命令」，而白名单 + 表外放行正是 #416 本体那个 bug（一个被判「没有写权」的会话换个工具
  就改了副本）。命令类工具的文本由 `commandTextOf`（`:107`）统一取，一份判定只用一次。
  - **写者位排在命令判据之前**（R1d）：`WRITER_SLOT_TAKEN` 先于 `HISTORY_REWRITE_IN_COPY` / `FULL_TEST_IN_COPY`
    求值 ——「这个工具不许你碰」先说，再谈命令里写了什么。审校/审计会话不是整类豁免，但这条只对**路径工具**成立：
     `write` / `edit` / `apply_patch` 按目标路径判，落在 `mark.worktree` 内照样拒，写自己的草稿（`mark.scratch`）
     才放行（`inCopy`，`:557`）；**shell 只判命令文本，判不到「这条命令打的是真副本」这一层** —— `bash` / `pwsh` /
     `code_check` 没有静态目标路径，`resolved` 退回会话自己的 `base`（草稿/副本），带草稿的审校会话
     `pwsh {command:"git -C <实现者真副本> checkout -- lib/a.js"}` 实测放行且真执行；R1c / R1b 这两条内容判据也只对
     副本 worker 求值（`metaRole` 豁免，`:608`），补不上这一层。没有草稿副本的审校会话做只读校验
    （`node --check <副本>/<文件>`）会被回「只读校验请由主 Agent 在副本外执行」—— 判据不放宽，拒因给能照做的下一步。
  - **归属按实际工作区判**（`readCopyState`，`:236`）：`rev-parse --abbrev-ref HEAD` 取实际分支名，`rev-parse
    --short` 与 `status --porcelain -uall` 并行探 HEAD 与未提交清单；期望分支名取 `mark.branch`，没有就按仓内
    约定 `issue-<id>`，不一致即拒 `COPY_OFF_BRANCH`（`:587`）—— `git checkout <sha>` / `--detach` / `git switch main`
    / `git switch -c 别人的分支` 之后写者本人也拒。拒因里给的那条解药自己也得能跑：`switchCommandOf`（`:201`）
    只放行**分支名与期望分支同名**的 `git switch <want>` / `git checkout <want>`（含 `git -C <副本>` 写法），
    切到别的分支、`-c` 新建、带别的参数照旧拒。
  - **判不了就说判不了**：状态探针失败时取证写「工作区状态判不了（status 探针失败），有没有未提交改动这一项没判」
    （`dirtyKnown`，`:246`、`copyEvidence` `:475`），不再落成「工作区干净」—— 把「没判」说成「判过且没事」比不判更糟。
- **闸只判得到这一层语义**：它判的是「这条工具调用的**目标路径**属不属于本会话的受管写域」+「这个工作区还挂不挂着
  这条分支」，判不到一次调用**真正写了什么**，也判不到命令内部落了什么盘。已知拦不到的还有：跨调用拼命令（两次
  `pwsh` 各写半条，单独看都不像写盘）、交互式 REPL 的 stdin（`terminal_send` 算会话状态、不算命令文本）、
  CLI 执行器的会话（不过工具钩子）、主 Agent / 未登记会话的 shell。漂移检测的范围也只是副本当前的分支头
  （`rev-parse`）与工作区状态（`status --porcelain`）—— 章头与它附近那份改动清单，不做全树逐文件比对：`git stash`、
  子模块内的改动、同一分支上被 amend 掉的历史都看不见。那两层归沙箱与合并闸；别把工具闸当唯一防线。
- **副本里不跑全量测试（#371）**：登记了 `worktree` 且角色不是 reviewer/auditor 的会话，`bash`/`pwsh`
  命令命中 `npm test` / `npm run test:single` / `node scripts/run-tests-sharded.mjs` / `node --test`
  带通配或目录（或什么都不带）时一律拒 `FULL_TEST_IN_COPY`（`lib/concerto-tool-gate.js` R1b，
  判据在 `lib/concerto-gates-npm.js` 的 `fullTestSegment`）。改动还在副本里、没进主干，跑全量换不来结论
  —— 合并闸会在合并树上按 diff 影响面选测（§7 的测试闸）。副本里该跑的是 `node --test test/<本单相关>.mjs`
  （`--test-name-pattern` 只对真执行者 `node --test` 豁免，`npm test -- …` 传不到分片脚本、仍算全量）、
  `npm run selfcheck`（秒级）、以及 `node scripts/run-tests-sharded.mjs --dry`（只打印装箱计划，不跑测试）。
  主 Agent 与审校/审计会话走不到这条分支；`sh -c "npm test"`、`bash scripts/x.sh` 这类外层包装看不见 ——
  与上面那条「工具闸已知不完整」同一口径。

## 1. 真源与同步机（双向对账）

| 数据 | 权威方 | 同步方向 |
|---|---|---|
| issue 标题/正文/标签 | GitHub | 远程改 → 刷新本地快照 |
| status `status:*` 标签 | GitHub | 远程标签 → 本地 `status`/`executionStatus`（仅本轮真实抓取的快照；缓存快照的 labels 不作状态真源）；本地状态变化（含 watcher 驱动的 PR 合并 → DONE、关闭未合并 PR → READY）→ 只写 `status:*`（单枚 add / 逐枚 remove，绝不整表替换、不 PATCH） |
| 负责人 assignees | GitHub | 远程改 → 本地 `assignee`/`assignees`/`assigneeWarning`：0 人 = 未认领、1 人 = 认领者、>1 人 = 告警（取列表第一个，告警落 `runtime/remote-writeback-warnings.jsonl`） |
| issue open/closed | GitHub | 远程关 → 只记 `closedByRemote`（`lib/watcher-remote.js:86` 早返回，`status`/`closedReason` 都不动）；远程重开 → 本地回 READY |
| 状态映射（#298） | GitHub 标签 | 单一来源 `lib/status-labels.js`：`status:ready/running/review/approving/triaging/parked/failed/done` ↔ `READY/RUNNING/REVIEW/APPROVING/TRIAGING/PARKED/FAILED/DONE`；`PLANNING`/`AUDITING` 写入时并入 `status:running`，读回为 `RUNNING`。open issue 没有 `status:*` 标签按 READY 口径：本地快照曾带过 `status:*` 又被移除 → 回落 READY；从未带过标签的老单保持本地状态（不误降级）。标签驱动的状态写不改用 `source:'remote'`/`reopen`：不重开本地终态（DONE/FAILED），`RUNNING → READY` 按本地守卫拒绝；被拒时把 `status:*` 标签收敛回本地状态。多枚 `status:*` 冲突（如 `status:ready` + `status:done`）取第一个已知标签、记 `status-label-conflict` 告警并把标签收敛为单枚。生命周期事件优先于标签真源：远端重开（`newAttempt`）当轮跳过一切标签覆盖，本地落 READY 后由 watcher 把远端旧 `status:*` 收敛成 `status:ready`。**写回失败留 `statusLabelPending` 标记**：本地状态已推进但 `status:*` 写回失败时记下该状态，下一轮 fresh 抓取的旧标签不当真源（否则会把 REVIEW/APPROVING 回退成旧 running），写回成功后清标记；远端标签与本地一致时也会清掉残留标记 |
| 本机字段（childId/worktree/会话/marks/报告） | 本地 | 远端对账不覆盖；远端写回失败（标签 add/remove 出错）不回滚本地状态，只留告警与回执 |
| 终态与关单理由 | status 走 `status:*` 标签；`closedReason` 本地 | 远程 PR 合并 → 本地 DONE + `closedReason=merged` + 关单 + 回写 `status:done`；结算/改状态（含 watcher 驱动的状态变化）→ 同步 `status:*` 标签。远端 close 仍只记 `closedByRemote`（不改本地 status，故不写 `status:done`） |
| 本地报告/PR 链接 | 本地 | 结算时摘要评论到远程（≤1500 字截断） |

实现：复用现有轮询器（ETag/304，分钟级），扩 `syncGithub` 为一轮对账；幂等，只在真变化时写盘/回写。

**终态与关单理由（#256）**：状态只答「到哪一步」，`closedReason` 答「为什么结束」。
- 状态集合：`READY / RUNNING / PLANNING / AUDITING / APPROVING / REVIEW / TRIAGING / PARKED / DONE / FAILED`（`lib/concerto-store.js` 的 `STATUSES`）。
  `PLANNING`/`AUDITING` 保留但零写点（#261）—— 现状没有任何写入方，词表是给外部写入立据的；零写点 ≠ 该删词表，要收敛就删写点。
- 关单理由五值：`merged`（合进主干）`/ abandoned`（判了不做、人工叫停）`/ superseded`（被别的单取代）`/
  blocked`（外部阻塞）`/ failed`（跑挂）。写入方只有结算（`lib/concerto-dispatch-land.js` 的 `settleIssue`）；
  非 `merged` 的理由同时记 `closedReasonBy` / `closedReasonAt` / `reason`（谁、何时、为什么）。
- 人工中止不再借 `FAILED`：`code_op cancel` 与收件箱的 `cancel|stop` 都落 `DONE + closedReason=abandoned`。
- 远端 `state_reason=not_planned`：action 层（`lib/remote-sync.js:225`）算 `DONE + abandoned`，但走到落盘时被 `lib/watcher-remote.js:86` 的 `REMOTE_CLOSE_STATUSES` 早返回拦住 —— 实际只写 `closedByRemote:true`，`status` 不动、`closedReason` 被丢。所以「远端关单 → 本地状态跟着变」目前**没有生效**；要不要让它真正落 `DONE` 属行为变更，**未开单**，等用户拍板。本地不再自造 `CANCELLED` 这个第九状态（两端都不再产出它）。
- 读模型在 `lib/concerto-outcome.js`（纯函数，不读盘不跑 git）：`code_state` 每行显示 `｜关单 <理由>`，
  说不通的组合挂 `｜⚠ GAP`，五条：`DONE_UNEXPLAINED` / `FAILED_BORROWED` / `FAILED_UNWRITTEN` / `ORPHAN_MERGE` / `MERGED_NO_EVIDENCE`。
  其中 `FAILED_BORROWED`（FAILED 但 error 写的是「人工中止」）与 `FAILED_UNWRITTEN`（FAILED 但 error 是空的 = 现役代码写不出来）
  是**两条独立分支、互斥**：前者问「借了 FAILED 的义」，后者问「谁写的都不知道」，严重度后者更高，不许合并成一条。
  判据只喂报告，**不进任何闸**；存量 8 单由 `scripts/backfill-closed-reason.mjs` 回填（默认 dry-run，`--apply` 才写），
  查不动的 `#50 #52 #53`（`FAILED_UNWRITTEN` + `ORPHAN_MERGE`）留在表外常驻告警，由人逐个看 hunk —— 机器不替它们编理由。

**不做**：评论→指令同步；本地改动反推远程标题/正文/人类标签（插件只写 `status:*` 机器标签）；webhook（本地工具轮询即可）。

## 2. 中途合流（先有本地，后绑 GitHub）

- **双命名空间**：本地 id 永远内部自增；GitHub 号记 `githubNumber`，对账/回写/PR 关联只认它。
- **合流默认单向只拉不推**：绑定瞬间不对远程做任何写操作；本地已有单原样保留。
- **发布是显式动作**：本地单想上 GitHub → 建远程 issue → 拿回号写 `githubNumber` → 进入对账。
- **真源按单区分**：纯本地单（无 githubNumber）本地永远真源，不参与对账。

## 3. 提单流程：双轨 + 默认路径

- 绑定 GitHub 后，提单表单默认**发布模式**：先建 GitHub issue → 拉回本地进入对账。
- 保留「仅本地」开关：随手任务/实验不发布。规范靠默认路径引导，不堵死本地。

## 4. 标签与内容模板

**标签分两类（#298）**：`status:*` 是机器标签，承载状态、属对账（见 §1）；其余是人类标签，只管分类和过滤，插件只读不写。
- 类型 `bug/feat/chore/docs`：人类标签，由人维护；插件只读，不改写（旧口径「双向同步」已被 #298 取代）
- 范围：tags **只收显式值**；folders 是路径，不再自动转 tags（路径碎片曾以 `owner/repo` 这类名称露在面板上）
- 来源：`github` 自动打、仅本地不推远程
- **状态走 `status:*` 机器标签**：一行一枚，云端真源；本地状态变化只 add 目标标签、逐枚 remove 其它 `status:*`，失败告警不回滚本地
- **负责人走 GitHub assignee**：0/1/>1 规则见 §1；本地 assignee 只是远端快照

**内容模板**（本地表单与 `.github/ISSUE_TEMPLATE` 同一份）：
```
背景：为什么要做
期望：做成什么样
验收标准：怎么算完成（进 acceptance，审查闸门用）
涉及目录：（只进 folders，不再转 tags）
```
**模板是预填不是校验**：只有标题必填。

**任务书边界清单与投稿前自查（#295）**：派单/备单写 `## 怎么做` 时附一份边界清单（组合过滤、回落/降级、并发与锁、坏输入/坏索引/半写尾帧、宿主真实行为先读后写、跨 scope/块隔离、预算分账、口径冲突预拍），并让实现者交稿前逐条填自查；模板与正反例见 [docs/rework-prevention.md](<./rework-prevention.md>)。口径冲突由 lead 预拍后落字，实现者不自行选边。这是流程约定，不新增判据、不改闸链。

**PR 模板**：`Closes #编号` + 验收清单。

## 5. 显示约定（三种信息三个通道）

- **颜色 = 状态**（五色不变）
- **环/图标 = 来源**：GitHub 单像素球加虚线环、编号 `gh#12`，列表行首 🐙（点击跳远程）；本地单 💻 裸球 `#12`
- **标签 = 分类**
- 撞号合流时列表显示 `gh#12 → 本地#23`；来源过滤器 全部/仅本地/仅 GitHub 与状态筛选叠加

## 6. 报告与数据存储

- GitHub 原文 → 本地存快照（离线可用/零延迟/零额度），同步机按 `updated_at` 刷新
- 本地执行产物（报告/日志/childId/worktree）→ 只存本地，远程只收摘要评论
- 规则层（`.Concerto/memory/rules.json`）是 **per-workspace** 的：`code_op` / `concerto` 的 `rule` 回执会给出 `root=…（…/rules.json）`、`现共 N 条`、`注入 X/2000`（带 role 时标「role=… 视角」，注入量按该视角算）；跨工作区比较规则前先对 `root`，两个 root 不同就不是同一份规则层（#181）。
- GitHub 评论 → 不落地，面板给「GitHub 原单」链接
- **信件（`code_letter`）不进台账**：一信一文件，落 `<工作区根>/.Concerto/letters/inbox/<safe-from>__<at-UTC紧凑>.json`（`lib/letter-mailbox.js` 的 `letterFileName`，如 `u1__20261213T073709Z.json`，撞名加 `-1`）；信封规范 `dsh-letter/v1`（同文件 `LETTER_SCHEMA`）= `{schema,id,at,from,to,body,state,re?,project?}`，`from` 由插件按会话身份判、`to` 可填会话 id（缺省 `director`）。同目录 tmp 写全 + `linkSync` **排他落地**（`writeLetter`：目标已存在即 `EEXIST` 才试 `-1`；不能换回 `renameSync` —— 它会静默覆盖同名目标，两个进程同秒同 `from` 写会丢一封）；缺字段/坏 JSON 跳过并计 `bad`，绝不删文件。老 `letters.jsonl` / `.moved.jsonl` 只读兼容（`scanMailbox`），不重写不删除、不做存量迁移。`lib/concerto-letters.js` 是兼容门面，导出名/入参/返回形状不变。
- 「信箱：N 封未读 + 最新一封」动态块（`lib/preset.js:23` 的 `dynamicText`，走 `agent/pre-step` 的 user 头注入，不再进 system prompt）读 `lib/concerto-letters.js:41` 的 `pendingLetters`：未读 = `inbox/` 里的信文件 + 老 jsonl 未归档行，按 `to` 精确过滤，**不按 limit 截断、不按 `state` 判未读**（`replied` 只是展示用的派生值，回过信不等于读过信）。注入只显示计数与最新一封，**没注入到不等于没人写过信**。
- **读侧缺省 = 你自己的信箱**：`code_letter action=inbox`（`lib/tools-letter.js:65`）不带 `to` 时按调用者身份取键（`lib/tools-letter.js:46` 的 `selfKeys`）—— 普通会话只有自己的会话 id，主 Agent（根会话，`lib/concerto-review-identity.js` 的 `auditIdentityOf` 判 `main`）再并上缺省收件键 `director`。这条是闭环的前提：`to=<会话 id>` 投来的信若读侧只认 `director`，收件人读不到、信永不归档，轮询只按「未读周期开始」唤醒这一组一次，之后不再叫。`to` 显式给了就只认它。
- **读即归档**：`code_letter action=inbox` 把本批信文件 `renameSync` 进 `.Concerto/letters/archive/`，并在 `.Concerto/letters/archive.md` 按 `## <id>` 幂等追加完整正文，两步在同一把 `withFileLock` 目录锁里（`lib/letter-mailbox.js` 的 `archiveLetters`）；**文件位置就是已读状态**，不再写 `.moved.jsonl`。回看历史用 `all=true` 或带 `since`，这两条只读不归档，且**不按收件人收窄**（承诺是「回看全部历史」，收窄会静默改口径）。
- **读即归档的失效场景（必须记住）**：主管取完信还没处理就断（宿主重启 / 429 / 会话被中止），信已经搬出 `inbox/` —— 注入段计数直接归零、下个会话看不到这封信，但事并没办。此时 `archive/` 里那份信封与 `archive.md` 那条的 `- archivedAt` / `- archivedBy` 是唯一痕迹，按 `## <id>` 或 grep 找回；**信箱空了 ≠ 事办了**。归档失败（`LETTER_ARCHIVE_FAILED`）时回执带「归档失败：…」，信文件留在 `inbox/`，下次读会重试（只补没写过的 `## <id>` 摘录），不会静默丢信。

### 信件方案 C：轮询唤醒（#277）

- `lib/watcher-poll.js:81` 的 tick 每 `intervalMs` 读 `lib/letter-mailbox.js` 的 `scanMailbox(dir)` 取全部未读，按 `groupByTo` 分组，只投**未读周期开始**的组（`lib/watcher-poll.js:87`）：watcher entry（`lib/watcher-poll.js:64`）上的 `letterWakeSent` 按 `to` 记「已提醒」集合，只有投递成功的组才进集合（`lib/watcher-poll.js:91`），某组 pending 清空（读侧归档）时从集合删掉复位（`lib/watcher-poll.js:82`）。#285 之后**去重是机制、不是文案**：不靠 `letterBackoffUntil` 拉长冷却，也不设 `noWake` 标记；同一未读周期 N 轮 tick 只叫一次，短期来两封也只占一次唤醒。轮询节拍仍由 `lib/concerto-watch.js:41` 的 `normalizeWatch` 与会话 GitHub 配置取较快的一档夹到 `MIN_INTERVAL_MS`，轮询器 key 仍是 `lib/watcher-poll.js:55` 的 `canonicalWorkspace(dir) + '::' + sid`。
- 与注入段**同源的 pending 集合**：`lib/preset.js:23` 的 `dynamicText` 也走 `pendingLetters`（同一份 `scanMailbox`），只是注入按 `to:'director'` 过滤、唤醒按 `to` 分组；C 只读，不动信文件、不改归档语义。
- 消息**只报「有来信」且带来源前缀**：`lib/watcher-poll.js:139` 的 `letterWakeText` 固定输出一句「[Concerto] 你有来信。」（#286：方括号前缀取面板名「Concerto」，用来与用户手发的一句话区分，不用旧插件 id），不带封数、不带逐封 `id` / `from` / 摘要，不含「请回信 / 请处理 / 请查看 / 回复 / code_letter / VERDICT」等要求回应或指令的字样，也没有任何自动回信动作；仍按 `to` 分组投递，每组只投本组，别组正文不外泄。被唤醒方读得回自己的信靠读侧缺省（上面「读侧缺省 = 你自己的信箱」），不靠这段文案。**唤醒不等于必须回信**，回不回由收信方按场景判断。
- 「读没读」与「回没回」分开：前者是 `inbox/` → `archive/` 的文件搬运，后者只是读取时派生的 `state:'replied'`，**不参与唤醒**；已归档的信即便派生了 replied 也不再投。
- 投递复用 GitHub 唤醒那条 `env.promptText(sid,text)` 路径（`lib/watcher-poll.js:119` 的 `deliver(parent,text,to,requestId)`）：sid 由 `to` 经 `lib/watcher-poll.js:22` 的可替换钩子 `env.resolveRecipient` 解析，默认恒等（`to` 原样当 session id），`to:'director'` 或解析不出时退回 `sessionIdOf(parent)`；拿不到 sid 或 `promptText` 抛错静默跳过，单次失败不打断 `entry.busy` 保护的轮询，下一轮照判。#282 换钩子去查 `.Concerto/projects.json` 的 `directorSessionId` 即可，不动 `deliver`；投递失败的组不进 `letterWakeSent`，照 #282 的 `letterBackoffUntil`（`lib/watcher-poll.js:93`）冷却后补投，信仍留在 `inbox/`。
- **messenger 投递同样先落信再唤醒（#345）**：`code_op messenger`（`lib/tools-concerto-messenger.js`）的直投（`sessionId` / `issue:<id>`）与按项目（`work=`）两条路径都先 `sendLetter` 把正文落进收件方工作区的 `.Concerto/letters/inbox`（直投优先取目标会话 header.cwd，其次 projects.json 里绑定该会话的项目路径，都拿不到才退发送方根并在回执里明说落点），再只给目标会话发同一句固定唤醒文本 `LETTER_WAKE_TEXT`（`lib/letter-mailbox.js`，watcher 与 messenger 共用，避免两处文案漂移）；正文不再拼进 user 消息，也不再有「回信：做完后用 `code_op messenger …`」尾注。收件方离线也读得到信，唤醒失败时回执明说「信已落信箱 [id]」。**子 Agent 不能跨会话发信/投递**：`lib/concerto-tool-gate.js` 在 `tools/pre-execute` 拦 `code_op messenger` / `concerto messenger` / `code_letter send|reply`，身份只认 `auditIdentityOf(exec.agent)`（登记角色 + 宿主会话头），非 `main` 一律拒 `SUBAGENT_CROSS_SESSION_DENIED`；子会话只通过宿主结算回执汇报（`lib/index-child-end.js` 结算回写台账），`code_letter inbox` 读信不受限。

**报告格式**（worker 与 reviewer 任务书共用同一份要求，第一行是标题）：

```
#<id> <标题>[ · tag]
问题：为什么要做（一到两句）
做法：改了哪些文件、各自改了什么（带行号）
验证：跑过什么命令、结果如何（没跑写「未执行」）
遗留：没做完或已知的风险（没有就写「无」）
```

- tag 段只在 issue 有显式 tags 时出现；folders 不进标题。
- **报告里的提交号必须可解析**（#227）：`settleIssue`（`lib/concerto-dispatch-land.js:237`，判定在 `lib/report-sha-check.js:109` 的 `unresolvedReportShas`）把报告里每个像提交号的 token 逐个在「副本 → 主仓」两级里 `git cat-file` 验（大小写不敏感，比对前归一为小写）。副本已合完被拆掉时先试主仓 —— 引用主干 merge commit 照常放行；两级都解析不出来 ⇒ 结算拒绝（`REPORT_SHA_UNVERIFIED`，status 不前移），报告正文与幽灵 sha 照录进 `reportUnverified` 留证，且这一轮**不回写 GitHub 评论**（幽灵 sha 不对外发）。出口只有一条：把报告里的号换成 `git -C <副本> log --oneline -1` 的真值，再 `code_op set id=N status=REVIEW report='<修正后的报告>'` 重落（`reportUnverified` 由这次重算清掉）。豁免有**两种**，回执与日志按来源分别点名（`已豁免 N 个提交号（X 个外部仓库写法 owner/repo@sha：…；Y 个句子自报临时/复现/示例：…）`，结算、`set report=` 与子会话结束日志共用 `lib/report-sha-check.js` 里同一份文案，别各写一套）：① **外部仓库写法** `owner/repo@<sha>` —— `@` 后的 sha 不纳入本仓校验，引用外部提交最稳的写法就是它；② **句子自报**（#426）—— token 所在的**那一句**（按句号、分号、换行、竖线硬切句；逗号、冒号**不**切——真实报告里标记词与提交号常被它们隔开，切了就会误拒）里出现「临时仓 / 复现仓 / 探针 / 沙箱仓 / 示例 / 占位 / example」这类标记词时才豁免，且**只豁免那一句**：同一行别处裸写的号照旧要能解析，所以「一句标记词 + 整篇编造」不成立。两种豁免回执都会点名具体 token —— 豁免是「说清楚为什么不是本仓号」，不是「说一声就放过」。纯十进制 7–39 位（日期 `20261211`、单号 `#1234567`、计数）不算提交号形态；`executed=21/24`、`VERDICT:` 协议行同理不误判。行号按 main `388cb9f34c2d91c405fbb8f5a6c69c433504db3d` 取（`settleIssue` 与 `unresolvedReportShas` 两处已按该树核对）。
- reviewer 报告的发现表放在「做法」，「需人工确认」写进「遗留」，`- [经验]` 行在 `VERDICT:` 之前，`VERDICT:` 仍是最后一行。
- 面板渲染只把 `问题/做法/验证/遗留` 四个标签行加粗换色，正文与段落顺序不动（不引 markdown 渲染库）。

## 6.5 状态是阶段，关单理由是为什么结束

`status` 只答「到哪一步」，`closedReason` 只答「为什么结束」——两件事两个字段，谁也不能顶替谁（#256 / #257 / #260）。

- **`status`**：10 值，来自 `lib/concerto-store.js` 的 `STATUSES` —— `READY / RUNNING / PLANNING / AUDITING / APPROVING / TRIAGING / PARKED / REVIEW / DONE / FAILED`（`TRIAGING`/`PARKED` 为 #326 新增：审校 FAIL 超轮待主管分流 / 已搁置）。
  它只说「还没结束 / 已结束」（`DONE`、`FAILED`），说不出「怎么结束的」；`PLANNING` / `AUDITING` 保留但零写点（#261）。
- **`closedReason`**：5 值，来自 `lib/concerto-outcome.js` 的 `CLOSED_REASONS` —— `merged / abandoned / superseded / blocked / failed`。
  三种典型组合：`DONE + merged` 正常合入、`DONE + abandoned` 人工中止（判了不做）、`FAILED + failed` 异常结局（跑挂）。
- **闸只认 `closedReason`**：合并闸见 `lib/concerto-gates-merge.js:210`，`closedReason === 'abandoned'` 直接拒合（`ISSUE_ABANDONED`）——
  你的 `status` 写成什么都不影响这条判定。反向也一样：读模型（`lib/concerto-outcome.js`）只看这两个字段的组合，说不出理由的组合挂 `⚠ GAP`。
- **规矩：别用 `status` 表达结局**，结局写 `closedReason`，再附 `closedReasonBy` / `closedReasonAt` / `reason`（谁、何时、为什么）。
  现存两种错法都违反这条：把人工中止记成 `FAILED`（借义，读模型报 `FAILED_BORROWED`）、自造 `CANCELLED` 第九状态（#256 已撤，两端都不再产出）。
- 写点、判据与存量回填的细节见 §1 的「终态与关单理由（#256）」；本节只立一条规矩：**两种东西别混**。

### 依赖边（#431）：谁在等谁，写给机器看

台账里没有「我在等 #427」这条边，`#427` 合进主干后等它的单就只能靠人想起 —— 这就是本小节的由来。
依赖边是一个普通字段，不是第九个状态：

- **`dependsOn: string[]`**（去 `#`、去空、去重）：这单在等哪几单。它在现成的 `PARKED` 里等 ——
  **不新增 `BLOCKED` 状态**：`blocked` 在本仓是 `closedReason` 与 triage 档位的词，造状态会打坏 GitHub 标签同步（§4）。
  备单（`submit`，以及带 `dependsOn` 的 `dispatch`）给了它就落 `PARKED` 而不是 `READY`；带依赖边的 `dispatch`
  不起会话，只把工位备好（起了就等于这单跑在没合的前置之上，依赖边形同虚设）。
- **`waitingOn: { state, why, at }`**：闸写的**派生**字段，`state` 三种 —— `waiting`（备单落 `PARKED` 时写上，
  等前置中）、`blocked`（前置死路，`why` 非空）、`woken`（已放开）。只用于显示与复盘，**不参与判定**。
  **它不是调用方入参**：`dependsOn` 进 `OPS` 参数表，`waitingOn` 故意不进 —— 开放给它等于允许调用方伪造
  「前置失败」的 `why`，而那句话只有唤醒闸能据实写。
- **`wokeAt` / `wokeFor`**：被唤醒的时刻与「凭哪一批提交」的指纹（`sha256(sorted 'id@mergeCommit')`）。
  前置被重开又合一次时指纹会变，看得出是第几次唤醒；它也是「同一批前置只唤醒一次」的幂等凭据。

两种 `PARKED` 的边必须分开看（共用一个状态，出边完全不同）：

| 谁放它出来 | 子语义 | 机器判据 |
| --- | --- | --- |
| 依赖唤醒闸 | 等前置 | `dependsOn` 非空，且 `reviewTriage.parkedReason` 为空 |
| 主 Agent 人工 | 审校分诊搁置（#326） | `reviewTriage.parkedReason` 非空 —— 依赖闸永远不碰它 |

唤醒闸（`lib/concerto-depends-wake.js` 的 `computeWake`）每个 tick 判一次，**六条全中才唤醒**，
任一条不满足就不叫（宁可不叫，不可乱叫）：

| # | 条件 | 不满足时 |
| --- | --- | --- |
| ① | 自身 `PARKED`、`dependsOn` 非空、不是分诊搁置 | 不动（`none`） |
| ② | 每个前置 `status==='DONE'`、`closedReason` 不是 `abandoned`/`superseded`、`mergeCommit` 非空 | 等（`wait`）或死路（`block`） |
| ③ | 每个前置的 `mergeCommit` 是**目标分支的祖先**（`git merge-base --is-ancestor`） | 不唤醒（`wait`）；命令失败按**判不了** fail-closed |
| ④ | 同一依赖集只唤醒一次（`wokeFor` 指纹 + 迁移本身幂等） | 不再唤醒 |
| ⑤ | 前置 `FAILED` / `DONE+abandoned` / 不存在 / 没有 `mergeCommit` | 不唤醒，写 `waitingOn.state='blocked'` + `why`（`blockedKind` 区分「前置失败」与「前置数据不全」，live 用两种措辞） |
| ⑥ | 每 tick 最多唤醒 2 单（`DEPENDS_MAX_PER_TICK`）；block 只在原因变了才落盘 | 留到下一 tick |

- **`mergeCommit` 是唯一字段名**（`lib/concerto-dispatch-land.js`、`lib/remote-sync.js`、`lib/concerto-outcome.js` 都写它）。
  写成 `mergeSha` 的那版等于台账里 100% 找不到提交号、依赖单永远不唤醒 —— `test/depends-wake.test.mjs` 留了一条反证。
- **对哪条 ref 判祖先，分模式**（基线口径同 §7 的 PR 模式）：非 prMode 合并落在本地，判本地 `HEAD`；
  prMode 合并发生在 GitHub 侧、本地 HEAD 常年落后，必须轻量 `git fetch origin <default>` 后对 `origin/<default>` 判，
  否则**系统性漏唤**（同 #424）。抓不到远端就回落 `HEAD` 并在回执里说明（宁可漏一次，不打断轮询）。
- **写入边界**：成环在 `applyIssuePatch` 的锁内判（`DEPENDS_CYCLE`，含自引用），`upsertIssue` / 远端回写都绕不过；
  自动回 `READY` 只走 store 内部的 `applyDependsWake`（`lib/concerto-store.js` 的锁内 CAS：还是 `PARKED`、
  依赖集非空且与锁外算的 `depsFingerprint` 一致、不是分诊搁置），**不清 `reviewRounds`**（那是人工重开口径，
  不是机器放行），也不经过 `submit`/`dispatch` 的写守卫 —— 备单遇到 `PARKED`/`TRIAGING` 直接
  `REOPEN_APPROVAL_REQUIRED`，也不在过时基座上先建副本。
- **唤醒即清边**：唤醒那一笔把 `dependsOn` 写成 `[]`，「凭哪批提交唤醒」留在 `wokeAt` / `wokeFor`。
  这不是整洁癖，是必须的：`dependsOn` 非空时 `dispatch` 按备单处理、`prepareIssue` 又按「有边」写回 `PARKED`，
  而 `PARKED→READY` 的状态迁移会把 `wokeAt`/`wokeFor`/`waitingOn` 当过期标记清掉 ——
  下一 tick 重新判「边满足」再唤醒，**每 tick 空转**（`test/depends-wake.test.mjs` 有一条契约用例钉住
  「唤醒后 dispatch 不得回到 PARKED」）。清边之后判据仍只需看「有没有边」，派单路径不必再跑 git 判祖先。
  副作用是 `dependsOn` 读不出「它曾经等谁」，所以唤醒那一笔同时落下 **`wokeDeps: [{ id, mergeCommit }]`**
  （#433：指纹只够判幂等，派单时要按 id + 提交号判基座，「凭哪批提交」读不出提交号的指纹帮不上忙）。
- **谁调唤醒闸**：`settleIssue`（本地合并结算）、`applyRemoteActions`（远端把单写成 `DONE`）、
  `set status=DONE/FAILED`、watch 的 `tick`。四处各包一层 `try/catch`：唤醒异常绝不打断合并结算与轮询。
  **时延口径**：`code_merge` 走 `settleIssue` 的那次唤醒是**同步**的（合完当场放开 waiter）；
  其余情形靠 watch（或 GitHub）轮询的 tick 推进，而 `lib/watcher-poll.js` 只在 `watch||gh` 启用时才建 tick ——
  两个监听都关着就没有后台 tick，唤醒要等下一次合并结算 / `set` / 手动跑一轮。

用起来只有两步：

1. 备单时给 `dependsOn: ['#427']`（`submit` / `set` 都收这个字段；带依赖边的 `dispatch` 同样收，但不起会话，
   只把工位备好 —— 一边备单一边起会话等于依赖边不存在）。
2. 什么都不用做 —— 台账里它停在 `PARKED` 等前置（`live` 显示「等前置 #427」）；前置合进主干后**最迟一个 tick**
   自动唤醒：台账变 `READY` 并**把 `dependsOn` 清空**（`live` 的「等你」里出现「前置已合，等你派单」），
   这时 `dispatch` 正常起会话。备单路径不同步跑 git 判祖先，祖先判定统一推给 tick。

**注意 `set dependsOn=[]` 不等于放行**：在 `PARKED` 上直接改这个字段**不会**自动变 `READY`，要人工
`code_op set id=N status=READY`。这是刻意的 —— 放行只由唤醒闸（机器，判过前置已落地）或人决定，
不由「改一个字段」决定，否则 `set` 就成了绕开冻结态闸的侧门（`REOPEN_APPROVAL_REQUIRED`）。

### 唤醒后副本基座（#433）：状态说可以开工，代码也得对得上

依赖单在**备单**那一刻就把副本建出来了（备单要占工位），而唤醒只改状态、不动副本 ——
`dependsOn` 一清，派单就复用那份旧基座的副本，子会话站在前置合并**之前**的树上开工，
把前置已经实现过的东西再实现一遍（重实现比重合冲突难查得多：合并不冲突，只是白干）。

判据本身在 `lib/concerto-worktree.js` 的 `reuseBaseCheck`，**过闸的点在把副本 cwd 交给子会话的那一层**，
不是落在唤醒处：新建副本走 `ensureWorktree`（`makeWorkspace`），会话续跑（`plan.mode==='reuse'`，副本完好
就不建 workspace）走 `lib/concerto-dispatch-send.js` 的 `sendExisting` —— 两处都调同一份 `reuseBaseCheck`
（#435 之前只在 `ensureWorktree` 里过，续跑一次都不判，新指令照样投在缺前置的旧树上）。
它覆盖所有路径（唤醒后派单、人工 `set READY` 后派单、前置被人工补合后派单、续跑追加指令），
store 只写台账、不做 IO。复用前对每个前置 `mergeCommit` 跑 `git merge-base --is-ancestor <sha> HEAD`。

**判据的事实存在副本自己身上，不靠台账的存活状态**：唤醒那一笔就把 `dependsOn` 清成 `[]`，
而 `wokeDeps` 随下一次状态迁移作废 —— 也就是说「改一次状态」过去能把判据的输入整个抹掉，
闸于是整块跳过、缺前置的旧副本被静默复用（审校实测：唤醒 → 前置 `mergeCommit` 被远端重开抹成
`undefined` → `set status=…` → 派单 `ok` 且副本里没有前置那个文件）。所以唤醒与建副本时把
`{ baseSha, deps: [{ id, mergeCommit }] }` 写进副本 gitdir 的 `concerto-base.json`
（`readWorktreeBase` / `writeWorktreeBase`；不进版本库、不脏工作区、`git reset --hard` 也擦不掉），
判据读「基座记录 ∪ 台账索引」，判过一遍还会把结果写回记录。这条记录**有删除出口**：判据已用
`merge-base --is-ancestor` 证明某条边的提交就在副本历史上，就把它从 `deps` 里落掉（`writeWorktreeBase`
的 `resolved`）—— 只累积不删的话，前置被远端重开、旧 `mergeCommit` 永不回主干时，这单每次派单都永久
`BASE_STALE_DEP`，出口只剩 `cancel removeCopy=true`（丢副本）。删的判据只认 git 实体，不认台账状态
（台账说「前置已合」不等于提交真在这棵树上）。台账怎么写都动不了它，闸不会因为
有人改了状态就失明。提交号优先取台账里最具体的那份（`wokeDeps.mergeCommit` 是唤醒那一刻的落地形态，
回读前置行拿到的是当前值，远端重开时会没掉）。

七种终态：

| 现场 | 动作 | 派单回执 |
| --- | --- | --- |
| 基座含全部前置提交 | 照旧复用（绝大多数情况；无依赖边的单一次 git 都不多跑） | `（副本基座 <sha>）` |
| 缺前置，且副本里没有本单自己的提交 | `git reset --hard <最新主干>` —— 等价于「按最新主干重建」，但保留分支与 reflog | `（基座落后前置 #N，已把副本从 <旧基座> 重置到 <新基座>）` |
| 缺前置，但副本里有本单自己的提交 | **不删**（会丢工作），拒派 `BASE_STALE_DEP` | 点名缺哪个前置的哪个 `mergeCommit`，给两条人工出口 |
| 缺前置，且最新基座里也没有那几笔（前置被远端重开 / 主干改写历史） | 拒派 `BASE_STALE_DEP`（重置也补不齐，不白把副本挪到另一棵缺前置的树） | 说清「重置也补不齐」+ 三条人工出口 |
| `mergeCommit` 缺失 / 台账读不出 / git 判不了 | 拒派 `BASE_STALE_UNVERIFIED`（判不了不放行） | 点名缺的字段 |
| 缺前置，副本里还有**未提交**改动（重置会丢那些改动） | 拒派 `WORKTREE_DIRTY`（`reuseBaseCheck` 里重置前的那一步） | 给 `git status` / `stash -u` / `checkout --` 三条命令 |
| 副本重置到最新基座时 git 自己失败（锁文件、磁盘、对象缺失） | 拒派 `WORKTREE_FAILED`（同函数里 `git reset --hard` 那一步） | 带 git 的 stderr 尾部 |

- 副本里有本单提交时的人工出口：先 `git -C <副本> merge <主干 sha>` 解掉冲突，再 `code_op set id=N status=READY` 重派；
  或者确认不要那些活，`code_op cancel id=N removeCopy=true` 后重派。
- `WORKTREE_DIRTY`（副本缺前置且脏，最常见的人工现场）的出口：先 `git -C <副本> status` 看清楚改了哪些文件；
  要留着就 `git -C <副本> stash -u` → 重派（那一刻闸发现工作区干净，自动把副本重置到含前置的基座）→
  `git -C <副本> stash pop`；确认不要了就 `git -C <副本> checkout -- .` 再重派。
  **为什么必须带 `-u`**：默认 `git stash` 不收**未跟踪**文件，而副本里最常见的脏法正是新建未跟踪文件（写了一半的新文件）
  —— 不带 `-u` 收完工作区照样脏，重派仍判 `WORKTREE_DIRTY`，白跑一轮（#445 实测）。闸侧自己补的那次 stash 同口径
  （`git stash -u`），所以手动 stash/pop 也按 `-u` 做，两边才对齐。
- **重置前先问「最新基座自己含不含那几笔」**：不含就拒派而不是重置（那只会把副本挪到另一棵同样缺前置的树，
  回执照旧说「已对齐」）。这种情形通常意味着前置被远端重开、主干改写过历史 —— 台账里的 `mergeCommit`
  已经不能代表主干现状，得人看一眼。
- **不给副本自动 `merge origin/main`**：那等于给子会话埋一次隐形 rebase，冲突会出现在它没预期的时刻。
  重置只在「副本里一行自己的活都没有」时发生（`git rev-list --count <worktreeBaseSha>..HEAD` 为 0），所以重置不丢东西。
- **重置而不是 `git worktree remove --force` 重建**：重建要重跑一遍分支/路径校验，`branch -D` 那类清理会抹掉现场（#241）；
  重置只在原地改 HEAD，分支名、worktree 登记、reflog 全留着。
- **`PARKED` 的单不判**：备单只备工位，真正开工是唤醒后的派单；这时判了也只会把每次备单变成一次多余的重置。
- 顺带把 `worktreeBaseSha` 接上读取方（#424 起它只被写、没人读）：派单/备单回执每次报基座 sha，
  「这个副本是哪一刻的树」在回执里看得见，不必再去 `git log` 推断。
- **换树要告诉写者，不能只告诉派单方**（#438）：重置是静默的，而写者上一轮读的是换树**之前**那棵树 ——
  它按记忆里的行号去改，改的却是一个已经变了的文件（比冲突难查：不冲突，只是改错地方）。所以基座真移动过时，
  派单把同一条要点拼进**投给会话的正文**（`startNew` 里 `baseShiftNotice(made.baseNote)`，位置在 outgoing 之后、
  promptAnchor 之前），措辞点明「这不是新任务」「以当前工作区为准，不要按记忆里的行号改」；没移动过就一个字都不拼。
  回给派单方的 `baseNote` 字段含义不变（还是给回执读的那份）。同理，回执里的清理命令一律插值真实副本路径，
  不留 `<副本>` 这类字面占位符 —— 手抄占位符出去的人下一步就得回来问「副本是哪一份」。
- 两条终态（`WORKTREE_DIRTY` / `WORKTREE_FAILED`）的语义由夹具钉住（`test/dispatch-base-freshness.test.mjs` ⑦⑧⑨）：
  脏副本拒派时那个未提交文件**内容仍在、HEAD 未动**；重置失败拒派时副本一动不动，也不起会话。
- **同一件事的两个入口都要修**（#440）：上面几条各只落在了其中一条路上 —— `bindExisting`（手动登记写者、
  bot 绑定）同样走 `ensureWorktree`、同样会静默换树，但它不投任何正文，所以至少要让**回执带 `baseNote`**；
  通告的拼法只留一份（`baseShiftNoticeForNewSession`，`startNew` 与 `sendExisting` 共用），
  续跑（`sendExisting`）**也**拼 —— 那才是现实中最常见的「上一轮读过的文件」场景；reviewer/auditor 是新开的
  只读会话、没有上一轮，对它们不拼（省下的是噪音，不是信息）。
- **`submit` / `set childId` 也过这道闸**（#449）：备单（`prepareIssue` → `ensureWorktree(reuseIfExists: true)`，`lib/concerto-dispatch-bind.js:406`）
  与手动登记写者（`bindExisting`，`lib/concerto-dispatch-bind.js:248`）复用副本时调的是同一个 `reuseBaseCheck`，
  所以「副本缺前置、主干又往前走了一笔」的现场会**当场**以 `WORKTREE_DIRTY` / `BASE_STALE_*` 拒，不等到派单那一刻 ——
  别把它当派单故障去查会话。出口一样：先把副本存干净（`git -C <副本> stash -u`，或把活提交掉）再备单/登记。
- **通告里的「从哪」是重置前实测的 HEAD**，不是基座记录里那棵树：记录只说「上次记的是哪笔」，
  副本可能被别的东西挪过（`reset` 过、切过分支）。回执写「从 X 重置到 Y」时 X 必须是这次实际离开的那棵，
  否则写者照着一个它从没站过的位置去理解「变了多少」。

## 7. 合并：单人 vs 协作是两种模式，不是并存

**一个副本只有一个写者（#164 / #182）**：**派单与换绑**的唯一领取点是 `claimWriter`，`code_op set childId=<新会话>`
与自动派单走同一份判定（fresh 读台账 → `classify()` 判老写者死活 → 写台账 + 登记 → 会话建出来后
才撤老登记 + 落墓碑）。活着拒 `CHILD_CONFLICT`（要换人传 `rebind=true` + `operator`，或等它结算；`code_op cancel id=N` 只打断会话、不清写者位，照它做一轮回来还是同一个拒绝）；
墓碑键拒 `CHILD_TOMBSTONED`（那个会话永久不复用，但这张单没被封锁：`code_op set id=N childId=''` 清掉台账指针后再派，或 `rebind=true` 换新写者）；
死了才放行，台账记 `rebind: { from, to, at, operator, reason }`。
判不出死活：登记在 ⇒ `set` 与派单都拒 `CHILD_LIVENESS_UNKNOWN`（判不了不放行）；登记不在 ⇒ `code_op set childId=<新会话>`
与派单都按孤儿换绑（`rebind.orphan` + `operator:'auto:orphan'`，旧键照常落墓碑）；`startNew` 仍保留 `auto:unknown` 强制换绑兜底（角色对不上/派元角色那条路不先判活），留 `rebind.forced` + 探活失败原话。
确实要强换传 `rebind=true`：台账记 `rebind.forced`，且 `code_merge` 合这单时回执会提醒「老会话的改动可能丢在原处」。
起会话失败且执行器没带回 id → 这次领取按领取前快照整体退回（`childId` / `status` / `rebind` / 新会话登记），
回执说「可直接重派」；墓碑只在会话真建出来之后才落，一次换绑只落一条（已有墓碑的键不再重复落）。**bot 绑定（`bindAssignments` → `concerto-scheduler.js` 的 `bind` → `bindExisting`）不走 `claimWriter`（#195）**：assignment 的 `sessionId` 是 BotHarness 起的**根**会话（会话日志头 `delegationDepth:0`，没有父会话），而 `classify()` 的 DSH 死证要求「在它自己的父会话目录里列得到」—— 没有父会话就永远只有 `UNKNOWN`，判不出三态，接进来只会把每次重绑都变成 `CHILD_LIVENESS_UNKNOWN`。所以这条路径**不判活、不留 `rebind`**，由 `bindExisting` 的 `CHILD_CONFLICT` 兜底（撞上活写者一样拒）；实测见 `docs/issue-195-bot-bind-claim.md`。

**为什么自动派单判不出死活时敢强换绑、`set` 却拒**（#188 把这条口径写进文档）：自动派单的产物是「起一个会话」，
判不出就拒等于这张单永久派不出去，而且拒绝并不能救回那个可能已经断掉的会话；强换绑至少留下问责三要素
（`rebind.forced` + `operator:'auto:unknown'` + 探活失败原话）。换绑成功时老写者的登记被撤、后续写入被工具闸按
墓碑拒（`MARK_SETTLED`，另一个登记在册的会话则被 `WRITER_SLOT_TAKEN` 拒），所以仍然「恰好一个写者」——
`test/writer-slot.test.mjs` 的 #182-5 连同工具闸实测钉住这条。

**回滚后台账与登记必须指向同一个人**（#188-1 钉住）：`START_FAILED` 且执行器没带回 id 时，整次领取按快照退回
（`childId` / `status` / `rebind` / 新会话登记）。`deferFinalize` 让老会话的登记与墓碑这一轮从没被动过，所以退回后
「台账说是谁写着」与「登记说谁在册」一致 —— 不会出现台账已退回老 id、登记却已被撤（或反向）的半截状态；
没建出来的新会话一行登记都不留，也不落墓碑。

**首次派单没有台账行也照样领位**（#188-2 钉住）：`submit` 之前就 `dispatch` 的新单本来没有写者可争，但领取点不
因此跳过 —— 没台账行时先立一行（`READY`）再走同一个 `claimWriter`，登记在起会话之前落盘。「唯一领取点」不能
变成有条件的，否则「起会话后才登记」那条老事故又会从这条路漏回来。

**写域判据解决「越权」，不解决「撞车」**（`lib/constraint-util.js:33` `inScope`）：它只拿 diff 命中的**路径**与声明的写域比对
（前缀按目录边界算，`**` 段匹配零层或多层目录），所以两单都声明 `lib/**` 完全合法 —— 合法地改同一个文件、同一批行。判据不会拦，
碰撞只能靠合并时 `git` 报冲突、派回副本解。推论：
- 想降低碰撞概率，写域要窄到**具体文件**（`lib/tools-merge.js`），写域写成目录或 `**` 等于宣告「这片我都能碰」；
- 判据看不见「同一文件不同 hunk」这类措辞级撞车，也看不见路径是在代码里怎么拼出来的（`join(...)`、变量、模板串）—— 它只认
  patch 里的文件名，所以「写域不重叠 ⇒ 不会冲突」这句话不成立。

**写域只能由主管改，且每次改动留痕**（#396）：`write_scope` / `folders` 是越界判据的**判据范围** —— 改它等于改「什么算越权」。
闸不在某一个 op 上 —— 写域有四个写入口（`set`、`submit` 的备单落账、`dispatch` 的落账、远端重放），
闸加在其中任何一扇门上都留下「换一条路径再来一次」的口子（实测：只堵 `set` 时，子会话改用 `submit` 备单照样能扩域）。
所以闸在**台账的唯一落盘入口**（`lib/concerto-store.js` 的 `applyIssuePatch` → `writeScopeGate`），四条路径都从这儿过，
将来再加写入路径也自动过闸。改这两项只认主 Agent（根会话），身份从会话标记 + 宿主会话头判（与 approve / skip* 同一套，不看调用方参数），
实现者/子会话一律拒 `WRITE_SCOPE_IDENTITY_UNKNOWN` 且**整笔不落盘**（同批其它字段也不写）。每次改动追加一条
`issue.writeScopeAudit: {by, role, at, from, to, reason?}`（`from`/`to` 是**合并闸判越界读的那份 `write_scope`**，不是派生值；`reason` 来自 `writeScopeReason=`），
历史只追加、不覆盖，最多留最近 20 条；同值改写不记（`set` 常态整批重传字段，那是纯噪声），
存量单要补记「谁什么时候改过」＝不改值、只给 `writeScopeReason=` 追加一条（补记也是主 Agent 才能写：留痕同样是判据输入）。
显式 `write_scope: []` 就是**空写域**（不回落 `folders` 派生）—— 工具闸与合并闸看到的是同一个值，
主管可以清空，但清空也留痕（三审实测：`set write_scope=[]` 曾因派生值相等被判「没改」，一次调用就能关掉整条判据）。
`code_op issues` 每行带「写域改过几次、最近一次谁从哪儿到哪儿」；`code_merge` 成功回执同样一并打出来 ——
这次合并的越界判据是按**改后**那份写域判的，事后看 diff 的人必须知道这件事存在。

- 实现者要扩域（判据因 write scope 挡了合并）→ 在报告里写明理由并**停等主管**，不许自己 `set write_scope`；
  事故现场（#393）：被 `outside-write-scope` 拦住后把那个文件写进写域再合，台账里连一行写入方痕迹都没有。
- 回执诚实性：set 写完逐字段核对**盘上那行**，写域没落盘就回 `WRITE_SCOPE_NOT_LANDED` 而不是「已更新」——
  空写域会让 `outside-write-scope` 整条跳过，闸形同不存在，回执说已更新等于让调用方以为扩域成功。

**认知纠正**：PR 管的是「别踩别人」，不是「你没有权限」。
- 判据 = 权限 + 历史关系：fast-forward 且有权限才能直推；分叉时强推 = 抹掉别人提交（事故）。
- 「都是主干就能覆盖」不成立：只有单人唯一写作点时直推才永远安全。

**单人模式（默认）**：本地 `code_merge` 直接合，可直推远程。

**协作模式（历史设计描述；`collabMode` 开关全仓 0 处、未实现）**：
> **现状（2026-12-17）**：现役协作是 GitHub 协作——仓库级 PR 模式开关 `code_op set prMode=true`（或输入框命令 `/concerto-mode on`，见下文 §PR 模式），`code_merge` 过闸后 push 分支并建 PR、不本地合 main；GitHub 侧 ruleset 只许 squash 合并、要求 linear history、required check 为 `test`、开启 strict（分支必须最新）。`git pull --ff-only` 只是人工可用的拉取方式，不是自动合入机制；PR 合并后由 watcher 轮询把本地台账转 DONE 并拆副本，不自动 pull。

1. 本地 code_merge 不再合进主干；一切改动走 PR（包括自己 Agent 的）
2. REVIEW = 等 PR 评审；本地 main 只读，落后远程时人工 `git pull --ff-only`
3. 冲突派回副本解（rebased 流程复用），解完 push 更新 PR

### PR 模式（#296，协作仓库用）

单人仓库走上面的本地合并：`code_merge` 过闸后在主目录提交 merge commit 并拆副本。协作仓库打开仓库级开关
`code_op set prMode=true`（不带 id，落 `.Concerto/issues/_meta.json`，默认 `false`）或输入框命令
`/concerto-mode on [工作区]`（`off` 关闭、`status` 只读回执；省略工作区 = 当前会话工作区，可给相对会话 cwd
的相对路径或绝对路径，目标须存在、是目录且在授权工作区清单内）后，同一个 `code_merge`
走 PR 路径，与 GitHub 的「PR + CI + required review」对齐：

1. **闸照旧全跑**（审校、判据、漂移、副本脏、测试闸、放行策略都在 `mergeWorkspace` 里原样执行），一步不少；**唯一让位的是本地全量测试**：`prMode` 且主仓 `.github/workflows/` 下有 `*.yml|*.yaml` 时，测试闸不跑本地全量，改记 `TEST_DELEGATED_TO_CI`（#369）—— 这是把闸交给 PR 的 CI 检查与分支保护，**不是取消闸**：没有工作流的仓库照旧真跑，`skipTest=true` 仍是显式跳过、码仍是 `TEST_SKIPPED`。
2. 闸全过后**不本地合进 main**：撤掉 `--no-commit` 暂存的合并树并复核现场干净（`PR_ABORT_FAILED` 时不 push）。
3. 在副本里 push 分支 `issue-<id>` 到 `origin`，再调 `concerto-pr-create.js` 建 PR（`gh`）；PR 正文带本地单号与验收摘要，
   `issue.githubNumber` 在册时追加 `Closes #<number>`。同分支已有 OPEN PR 且本地 HEAD 与 PR headSha 一致时幂等复用，
   不重复 push/建；本地有新提交则 push 并用 `gh pr view` 回读新身份（核对 headSha/base/branch/owner，失败回
   `PR_PUSH_VERIFY_FAILED`），不重复建 PR。
4. 成功把 `prUrl` / `prBranch` 等 PR 身份写回台账（已绑定仓库时一并落 `repoId`），**状态保持 REVIEW**（不转 DONE）；
   闸证据（`gate`、部分覆盖补验 `reviewPartial`、人工放行 `approved`）与本地合并路径同样落账；push 或 `gh` 失败回明确
   错误码，台账状态不改、副本保留、可重试。回执给 PR 链接；PR 身份落账后会拿台账里已有审校结论补触发一次审校回写
   （失败只记 warning），首次 PR 模式的 PASS 结论因此也能出现在 PR 上。
5. **PR 合并后**由既有 watcher 轮询（`remote-sync.js` reconcile：PR 已合并 → `setStatus DONE`）把本地台账转 DONE，
   并拆掉副本、清 `worktree` 指针；**不自动 pull**，本地 main 的更新仍由人工拉取。本地自建单没有 `repoId` 时按
   `prUrl` 的仓库归属轮询，且只接受状态动作（不拿远端快照覆盖本地 tags）；副本清理每轮扫台账里
   DONE + `remoteMerged` 的单重试，走 `cleanupWorkspace` 的脏副本保护（脏副本不拆、回执 `cleanup-failed`、下轮再试），
   拆副本时保留分支。
6. **审校回写**（#299）：审校结论经 `recordReview` 落账后（审校会话结算或 `code_op set review`），若该单绑定了 PR
   （`prUrl` / `prNumber`，或只有 `prBranch` 时用 `gh pr list --head` 解析），自动用 `gh` 把结论发到 PR：
   PASS → Approve review，FAIL → Request changes（gh 拒绝给自己的 PR 提交 approve / request-changes 时退回
   `--comment` 类型的 review，台账记 `fallback:'own-pr'`）；审校报告作为 PR 评论贴出，超过 8000 字按 `trimReport`
   头尾各半截断并注明「已截断」（台账里只存截断版，不指向不存在的完整版；是否截断由 `reportTruncated` 显式标记判断，
   不靠正文里是否出现截断串猜）。两条正文都带幂等标记 `<!--concerto:review:<issueId>:<headSha>:<verdict>-->`，
   重复同步分别跳过已发的 review / 评论；查已有标记用 `gh api --paginate --slurp` 分页拉全量 comments 与 reviews，
   超页也不重发。只回写 OPEN 且 head 仍等于审校绑定提交的 PR（否则 `PR_NOT_OPEN` / `STALE_HEAD` 跳过，本地结论不动）；
   回写成功/失败记台账 `prReview`（失败只作 warning 进进度/回执，不回滚本地 `review.verdict`）。PR 模式里审校 PASS
   落账时 PR 还不存在，PR 身份落账后（`submitPrForIssue` / `code_op pr` / watcher 建 PR）补触发一次回写，幂等仍由
   marker 保证。未绑定 PR 的 issue 零 gh 调用、原行为不变。

`prMode` 下副本基座取**远端默认分支**（`origin/HEAD` 指的那条，经 `git fetch` 刷新），不取本地 `main`：
合并发生在 GitHub 侧，本地 `main` 只在有人手动 ff 时前进，从它开副本会系统性落后 `origin/main`，副本缺的
正好是它要复用的那部分代码，到合并时才以冲突形式暴露（#424）。抓不到远端（本地仓 / 没有 origin / 离线）
就回落本地 HEAD —— 但派单回执要写明基座来历与落后几个提交（「基座 f5dcd17；本地 HEAD 落后 origin/main 3 个提交」），
比不了（没有远端跟踪分支）就写「无远端跟踪分支可比」，不编数字。抓取在派单主链上，带超时且失败不抛。
抓到的分支名必须**就是**解析出来的那条基线（`origin/HEAD` 悬空时不算数）：否则一条没刷新的远端跟踪分支会冒充
「已刷新的远端默认分支」，回执把假话说实。实际基座 sha 记台账 `worktreeBaseSha`（`baseSha` 是 PR 的 `baseRefOid`，
两个语义不许挤一个键），由备单/派单那一笔台账写带上 —— 建副本时新单的行还没立起来。

这是把基座钉死在远端换来的代价：`prMode` 下副本基座**只来自** origin，主工作树本地未推送的提交不继承
（要带上就先 push；本地合并模式 `prMode=false` 不受影响，基座仍是本地 HEAD）。回执的回落文案同理只报**取数的那条**：
基座 sha 来自 `git rev-parse HEAD`，就只说「基座回落本地 HEAD」，即使 `reviewBaseRef` 解析到某条本地分支也不替它说话
（主工作树在 feature 上时，照抄 baseNote 会写成「回落到本地 main」而基座是 feature 的尖）。

`prMode=false`（默认）路径与旧行为完全一致。

## 8. 管理者合并 PR 五步

1. 看 Files changed / Checks / Review；有冲突让作者解；要补东西留 Request changes
2. 选合并方式：**默认 Squash**（提交碎时主干最干净）；保留过程用 merge commit；要线性用 rebase
3. 点合并（`Closes #n` 自动关 issue）
4. 删 PR 分支；各方 `git pull`
5. 插件侧自动：watcher 轮询见 merged → 本地台账 DONE + 回写 + 拆副本（`remote-sync.js` reconcile；**不自动 pull**，本地 main 更新由人工拉取——`git pull --ff-only` 只是人工可用的拉取方式）

**审校结论回写 PR（#299）**：本地审校结论落账（`review.verdict` PASS/FAIL，绑定了本轮 `headSha`）后，若 issue 有 PR，
自动回写 GitHub：PASS → 提交 Approve review，FAIL → 提交 Request changes（gh 对自家 PR 有
「Can not approve / request changes your own pull request」限制，此时退回 `--comment` 类型的 review）；
审校报告作为 PR 评论贴出（按 8000 字上限头尾各半截断并注明已截断，不指向不存在的完整版）。幂等标记为
`<!--concerto:review:<issueId>:<headSha>:<verdict>-->`，重复同步不重发（comments/reviews 分页拉全量查标记）。
PR 模式里首次 PASS 落账时 PR 尚未创建，建 PR 落账后会补触发一次回写。回写失败只在台账 `prReview` 和回执/进度里
记一条 warning，本地 `review.verdict` 与合并闸流程不受影响；非 PR 单不产生任何 GitHub 调用。

**四道闸的 GitHub 化身：`gate/concerto` 状态检查（#375）**：本地闸只长在 `code_merge` 里，谁改用手工
`gh pr create` 就能绕开（#373 的 PR #62 就是这样进的 `f051967`）。补法不是「要求 1 个 approve」——GitHub
不允许批准自己开的 PR，本机只有单一身份（`gh auth status` 一个账号），`gh pr review <n> --approve`
必然被拒，那样只会把**所有** PR 一起锁死。改成必需状态检查：

- `submitPrForIssue`（`code_merge` 与审校 PASS 的自动合并共用这一个入口，只在这四道闸全过之后才被调）
  给 PR 的**头提交**发一条 commit status：`gh api -X POST repos/<owner>/<repo>/statuses/<sha> -f state=success
  -f context=gate/concerto -f description=review+audit+constraints passed`。台账/回执记 `prGate`。
- 只发 success，**不发 failure**：必需检查缺席本身就是「没通过」（GitHub 显示 `Expected — Waiting for status
  to be reported`），而 failure 会在修好、新提交已发 success 之后仍留在旧 sha 上误导人。
- sha 取自 `gh pr view --json headRefOid`，**不取本地 HEAD**：rebase 后两者不同，拿本地 HEAD 盖章等于给别人的
  提交背书。非 OPEN 的 PR 不发。
- **head 一变就要补盖**（否则「可绕过」变成「卡死」）：`gh pr update-branch`、外部往 PR 追提交、rebase 都会换掉
  `headRefOid`，而盖章只有建 PR 那一处。`restampIfHeadMoved` 读当前 head 与台账 `prGateSha` 比对：**相同就一次
  gh 写都不发**（幂等，别把状态史刷成噪音）；不同则先绑**内容指纹** —— PR 现头就是 `review.headSha` 就直接盖，
  否则用合并闸同一套 `patchIdOf`（`git patch-id --stable`）算 PR 现头的指纹，与审校当时记的 patch-id 比对：
  相等（`update-branch` 的 rebase、amend 这类内容等价的换头）才重盖并写回 `prGateSha` + `prGatePatchId`；
  **指纹基线只有一个来源**（#379）：统一的不是「解析函数」而是**基线名这一份事实** —— 审校结算时把这次算 patch-id 用的
  ref 一起记进 `review.patchBase`（`reviewBaseRef` 的解析结果，如 `origin/main`），闸侧（`prHeadPatchId`、合并闸、
  heartbeat 的漂移判断）只读这个字段决定拿哪个 ref 算，**不再自己看 PR 的 `baseRefName`**；账里没有该字段（老记录）才回落
  `baseRefName`，并在回执 `baseNote` 里说明为什么回落。写侧永远不知道将来的 PR base，所以只能让闸跟随写侧 —— 反过来让写侧
  猜 PR base 是不可能的，而两侧各挑一次就是「同一份内容两个指纹」。`reviewBaseRef`：origin 优先，读不到才回落本地同名分支
  （回落带 `baseNote`）；没有远端记 `NO_ORIGIN`、origin 上没这条分支记 `BASE_NOT_FOUND`、副本目录不在记 `NO_WORKTREE`，
  不许塌成一个码。账里的基线与 PR 的 base 不是同一条、且指纹也对不上时判 `BASE_MISMATCH`（原因里写明两条基线）——
  要么把 PR base 改回去，要么按这个 base 重审一次，不许混进笼统的 `REVIEW_STALE` 让人猜。
  **回落形态 `refs/heads/*` 不向 origin 抓取**（#382）：那个 ref 就是写侧算指纹时用的本地分支，origin 上有没有同名分支
  与它无关；旧口径先 `git fetch origin refs/heads/<name>`，抓不到就 `BASE_FETCH_FAILED`，而「origin 没有同名分支」恰恰是
  回落成 `refs/heads/*` 的原因 —— 于是这类台账一次都盖不了（`REVIEW_STALE` + `cause: BASE_FETCH_FAILED`，永挂）。
  现在本地引用原地算，回执 `baseNote` 写明「本地基线」；真·远端引用（`origin/…`）抓不到仍判 `BASE_FETCH_FAILED`，
  不许把「远端没这条分支」也放行。**缺省候选清单与解析同源**（#382：`defaultBaseNamesOf`，先认
  `refs/remotes/origin/HEAD` 指的那条）：抓取清单若另抄一份 `['main','master']` 就是「改缺省只改一半」—— develop 系仓库
  解析落到 `origin/develop`、抓取却只刷新 `origin/main`，闸侧拿一条没刷新的远端跟踪分支算指纹 → 误判 `REVIEW_STALE`。
  别再两边各自挑 `main`/`master`：
  prMode 下 main 只在 GitHub 侧前进，拿本地 `refs/heads/main` 当基线会把上游改动算进 PR —— 而闸自己要求「先 merge
  `origin/main` 再落 REVIEW」，分支并过上游之后两侧指纹必然不等，`REVIEW_STALE` 卡死是必经路径，不是边界情况；
  `review.patchId` 缺失就一律 `REVIEW_STALE`，**不回落本地副本的指纹**（与合并闸同口径）；
  **不等就是 `REVIEW_STALE`，一个字的状态都不发** —— 否则「审校之后又往分支追提交」会被盖成绿的，而
  `code_merge` 随后拒绝，人却能在网页上直接合，绕过依旧留着。同一道绑定长在 `postGateStatus` 里，所以
  `submitPrForIssue` 那条入口也自动受约束，没有只信 `review.verdict` 的旁路。
  两个调用点都在闸判定**之后**：`auto-merge.js` 在 `update-branch` 成功后立刻补，`code_merge` 要等
  `mergeWorkspace` 返回 ok 且 prMode 才补（闸没过绝不对外背书）。
- 另外两个建 PR 入口（`concerto pr`、`/concerto-watch pr`）**不走四道闸，所以不许盖章**；回执会明说「本 PR 不会有
  `gate/concerto`，必需检查生效后将无法合并，要能合并请走 `code_merge`」。
- 状态描述要说实话：没 skip 写 `review+audit+constraints passed`；这次 `code_merge` 用了 `skipReview` /
  `skipAudit` / `skipTest` 就写 `passed with skips: skipReview, skipTest` —— GitHub 上那句话不能比实际更硬。
- 发状态失败（`PR_READ_FAILED` / `STATUS_POST_FAILED`）自动重试一次，再失败才留 warning 与手工补发命令，不阻断开 PR。
- 手工 `gh pr create` 的 PR 走不到这个入口 → 永远拿不到 `gate/concerto` → 分支保护直接挡住。
- **机制天花板（说清楚，别当它更硬）**：这条状态由本机 `gh` 身份发出，所以**能 `gh pr create` 的同一个身份
  也能 `gh api -X POST …/statuses/<sha>` 自己伪造**。它挡的是「忘了走 `code_merge`」（手工建 PR、脚本漏了闸），
  挡不住蓄意伪造凭据的同一身份。要更强只有两条路：换成只有 CI 能写的 GitHub App / OIDC 签发身份，或把人工
  身份与自动化身份拆开、只给后者 `statuses:write`。在那之前 `gate/concerto` 是**流程闸**，不是**信任锚**。

**#393：闸搬进 workflow —— `gate/concerto` 每次 PR 头重算**。commit status 挂在某一个 sha 上，PR 头
一变（`gh pr update-branch`、追主干、rebase）旧状态就跟着旧 sha 作废，必需检查永远停在 `Expected`，
`gh pr merge` 回一句 "base branch policy prohibits the merge" —— 人只能每让 main 走一步就重盖一次章，而「重盖」
本身又要先 update-branch，于是同一个回执里能同时读出「失败」和「已补盖」。改法：闸由 CI 按 PR 头重算。

- `.github/workflows/gate.yml`：`on: pull_request`，job id `gate` / **`name: gate/concerto`**（ruleset 的
  context 必须逐字一致），checkout **PR 头**（`ref: …pull_request.head.sha`，不是那个合成合并提交）、
  `fetch-depth: 0`，`concurrency` 按 PR 号 cancel-in-progress（新头取消旧判定）。不跑 `npm ci`：闸只读 git。
- `scripts/ci-gate.mjs`：**判据表只有一份** —— 直接 import `lib/concerto-constraints.js` 的
  `checkDiff` / `formatReport`，与 `code_constraints check` 跑的是同一个函数、同一份 `lib/constraint-defs*.js`。
  base=`origin/<github.base_ref>`（闸内换成 `git merge-base` —— `git diff A B` 是两棵树的差，直接拿 `origin/main` 当 base 会把
  main 自己的新提交算成本 PR 反向改了什么，落后于 main 的分支于是必红）、head=HEAD；`PASS|WARN`→退出码 0，`FAIL|UNKNOWN`→1（UNKNOWN 是「判不了」，
  与合并闸 `CONSTRAINT_UNVERIFIED` 同口径，必须红）。
- **判定入口也取目标分支那一份**：base 检出的 sparse-checkout 含 `lib` / `docs` / `scripts`，步骤跑
  `node .gate-base/scripts/ci-gate.mjs`（脚本里的 `import '../lib/…'` 因此落到 `.gate-base/lib`）—— 判据表、
  判据引擎、判定入口三者同源。入口留在 PR 头那份时，任何 PR 把 `scripts/ci-gate.mjs` 改成 `process.exit(0)`
  就能让自己的 `gate/concerto` 永远绿，必需检查等于被 PR 自己控制。唯一的回退是引导期（这个 job 第一次被引入
  的那个 PR，base 上还没有这个文件）：那时才用 PR 头那份跑一次，并在 stderr 与 step summary 里写明「本次结论
  不能当作不可自降级的保证」；条件判的是 base 树里有没有这个文件，PR 操纵不到（把文件从 base 上删掉要先过这道闸）。
- 写域怎么到 CI：台账不进版本库，所以 `prBodyForIssue` 把 `issue.write_scope` 写进 PR 正文的机器可读标记
  `<!-- concerto-write-scope: lib/**, docs/** -->`，CI 从 `github.event.pull_request.body` 取（`GATE_SCOPE` 可覆盖）。
  没有标记就跳过 `outside-write-scope` 并在 stderr 说明「跳过，不是通过」。
- 反过来：**让位判据看的是目标分支那一版 workflow** —— `gateWorkflowOnRef({ dir, ref: 'origin/<base>' })`
  去读 base 上的 `.github/workflows/*.ya?ml`（`on: pull_request` 生效的是 base 那一版），有同名 `name: gate/concerto` 才让位。
  `dir` 必填、git 命令一律 `-C <dir>`：判据必须钉在**这单的仓库**上。继承命令通道 cwd 会把「进程在哪儿跑」的
  `gate.yml` 当成本单目标分支的，于是该补盖的 PR 被静默让位（#85 之后 pr-mode 五条 restamp 用例就是这么红的）。
  `gateWorkflowOf(<本地目录>)` 只扫工作区、**只用来解释为什么回退**（典型：workflow 还只在本分支、base 上还没有
  → 本地照旧盖章），不参与「让不让位」的判定。两个来源盖同一个 context 只会互相覆盖 —— 这正是「已补盖」
  与 `PUSH_FAILED` 同框的来源。`restampIfHeadMoved` 直接返回 `{covered:'workflow'}`，回执不再出现「已补盖」。
- push 前先判清远端，再决定推不推：`syncBranchForPr` 分别 `fetch` `origin/<branch>` 与 `origin/<base>`，
  **不并远端 issue 分支** —— 这条分支上有本地没有的提交，是「多写者同抢一条分支」的信号（#401：`issue-396`
  被 reset 后远端 `(forced update)`，中间那版提交丢了、审校报告指向的 sha 在远端已不存在），自动并进来再快进推
  等于把这个坑合法化。这种情形 `assertAppendOnlyPush` 回 `BRANCH_NOT_FAST_FORWARD` 并列出远端独有提交，
  替代做法是人工 `git fetch && git merge origin/<branch>` 看一眼再推。
  落后 `origin/<base>` 才并（已经是祖先就跳过，最常见的路径零成本）：落后主干是常态，并进来才有普通合并提交；
  真冲突老实报 `MERGE_CONFLICT` 并回滚这次合并（副本保持干净、不留冲突标记，人工在副本里重解后再跑）。
  抓取失败怎么分：远端有没有这条引用问 `ls-remote --exit-code --heads`，**没有**记 `absent`（首次 push 的
  正常形态，静默跳过）；远端**有**却抓不下来（权限、refspec 拼错）报 `FETCH_FAILED` 冒出来；连 `ls-remote`
  都跑不动（离线 / 远端不可用）只记 `unreachable`，交给紧接着的 `push` 报真错（`PUSH_FAILED` 回执里会同时
  写明「判不出远端有没有这些引用」，别把报错读成「远端没有这条分支」）—— 把「有没有这条引用」和
  「抓不动」混成「抓不到就算了」，判态机制就会静默失效（四审高危）。
- **偏离声明（有意，不是漏改）**：`code_merge` 的 `BEHIND` 走上面那条本地合并，但 `lib/auto-merge.js` 里
  `requestAutoMerge` 处理 `BEHIND` 仍是 `gh pr update-branch`。原因是那条路径**纯远端**：它只碰 GitHub 上的 PR
  （`mergeStateStatus` / `--match-head-commit` / auto-merge 队列），没有「本地副本」这个对象可以合并进 ——
  副本属于 worker，`code_merge` 才有它的句柄。修 head 变就丢章的那条根因已被 workflow 闸消掉
  （新 head 自动重算，`restampIfHeadMoved` 返回 `{covered:'workflow'}` 不重复盖章），所以远端换头在这里不再是洞；
  真要本地合并，等于让 auto-merge 去改写别人手里的副本，那是新的一类问题。
- 审校 PASS 的「假过期」：patch-id 的口径是 `git diff ${merge-base base HEAD} HEAD`，**base 自己不进哈希** ——
  干净并一次主干，patch-id 不变。真正让指纹变味的是副本里 `origin/<base>` 这条引用比 PR 实际并进来的主干**旧**
  （别人的提交被算成「本分支带了什么」）。所以比对前 `refreshReviewBase` 抓新一次并留「已刷新基线」痕迹；
  `baseAdvanceOnly` 兜另一类（主干已落了同一处改动：合并干净、树等价，但 `base...HEAD` 什么都不剩）。

**分支保护**（现状 vs 目标态，别把目标态写成现状）：

- **现状**（写完这份文档、还没合 #375 时）：ruleset 的 `required_status_checks` 只有 `test`（`strict=true`，
  分支必须最新），`required_approving_review_count=0`（不用人工批准的理由见上一段）。
- **#393 之后**：`gate/concerto` 由仓库自带的 workflow 出（check run，不是 commit status），**每个 PR 头都重算**，
  所以「update-branch 之后检查消失」这类卡死不必再靠人工补盖。ruleset 里的 context 名一个字都不用改。
- **目标态**（#375 合进 main、插件能在 PR 上发状态之后）：`test` + `gate/concerto` 两条必需检查都必须绿、
  分支必须最新（strict）、squash-only、linear history、无冲突。这条改动不在代码里 —— 合并后由人工对 ruleset
  做一次整份 PUT（下一次接手的人先 `gh api …/rulesets/29699797` 确认当前值，别以为跑一遍插件就自动开好了）。

本仓的规则挂在 **ruleset**（`main`，id `29699797`）而不是 legacy
`branches/main/protection` 上：legacy 那个接口对 PATCH 直接 404（读得到、写不了），改规则要打 ruleset ——
`gh api repos/<owner>/<repo>/rulesets/29699797` 取回全文，改 `required_status_checks`
（`strict` + `required_status_checks[].context` 整个对象要带全，漏字段会被清空）后
`gh api -X PUT …/rulesets/29699797 --input <file>` **整份回写**（整份替换，别只发改动的那一段，否则其余规则会被清掉）。
ruleset 的 `bypass_actors` 为空、`current_user_can_bypass="never"`：谁都不能绕过，包括管理员 —— 所以这条必需检查
必须由插件真的发出来，否则谁都合不进去。

**本地 `code_merge` 的合并前置条件**（顺序即闸门顺序，任一不过不落地、改动留在副本）：

`skipReview` / `skipAudit` / `skipTest` 只认主 Agent（根会话）；实现者/子会话传入会被拒 `SKIP_APPROVAL_REQUIRED` 且不写台账。

**审校可以再结算一次（#402）**：审校会话结过一次账后再结算（典型是主管回头补报告末尾的
`TEST-COVERAGE: executed=<n>/<m>`，把 `REVIEW_NO_COVERAGE` 那条闸补上），现在会**覆盖**台账里那一份结论而不是被丢掉：
`recordReview` 把旧结论压进 `review.history`（只留最近 `MAX_REVIEW_HISTORY = 5` 条）、`review.settles` 累加
（结算次数；台账里的 `issue.reviewRounds` 是另一回事 —— 那是返工轮次），
`verdict`/`report`/`sha`/`by` 取最新一版。两条护栏防「拿别人的结论顶账」：上一份结论出自**已结算会话**（登记带
`settledAt`）而上报的 `by` 是别的会话 → `REVIEW_OWNED_BY_OTHER`（例外：会话就是台账 `reviewerChildId` 登记的那个 ——
dispatch 每轮审校都新建会话，所以「FAIL → 返工 → 重派审校」的第二轮必须认它）；同一会话在**换了一批提交之后**再盖结论 →
`REVIEW_STALE`（因为没派新一轮，不像 `REVIEW_STALE_SHA` 有 `review.startedAtSha` 作起点）。人工替审（写结论的会话
查不到登记）与老台账（`by` 不是会话 id）都不受这两条约束 —— 它们本来就没有「哪一轮」可言。

**重派审校会清掉本轮 verdict，但上一轮结论进 `review.history`（#412）**：派审校时的写入是
「新派一轮 = 新对象」，`review.verdict` 因此消失（合并闸随即按 `REVIEW_REQUIRED` 拒，这是要的语义），
但那一笔会先把上一轮的 `{verdict, by, at, sha, report}` 并进 `review.history` 再写新起点 ——
所以「FAIL → 返工 → 重派 → PASS」的返工轮次在台账里查得到，上限与 `recordReview` 共用同一个
`MAX_REVIEW_HISTORY = 5`。少了这一步，#402 的累加只在「同一会话二次结算」时生效，
生产序列上（每轮都是新会话）`history` 恒为空。

| 闸 | 拒绝码 | 怎么过 |
|---|---|---|
| 审校结论 PASS | `REVIEW_REQUIRED` | `code_op dispatch id=N role=reviewer`（或 `skipReview=true` 留痕）。结论只能由审校会话在副本上写出：没有起点（没派过审校 / 老账手写）→ `REVIEW_UNBOUND`；副本读不出 HEAD → `REVIEW_UNVERIFIED`；副本有未提交改动 → `REVIEW_DIRTY_COPY`，回执点名待提交文件 |
| 审的是现在这一版 | `REVIEW_STALE` | 审校是一个区间：派单会先把副本未提交改动提交掉，再把**提交后的 HEAD** 记成起点（`review.startedAtSha` / `startedAt`），结论只在**起点与现在 HEAD 是同一个 commit** 时写出，并记 `review.headSha` + `review.dirty`。区间内又有人提交 → `REVIEW_STALE_SHA`（回执给两端 sha）。老台账 `dirty:true` 的 PASS 也按 `REVIEW_STALE` 拒；既无 `headSha` 也无 `sha` 的老台账 PASS 仍按 legacy 放行，但回执明写它没绑任何 commit（写入口已被 `recordReview` 堵死，这类记录只可能是本单之前的历史）。合并那一刻副本仍脏是另一条：`DIRTY_COPY`（合并不再替写者提交） |
| **同一单同时只许一个审校在飞** | `REVIEWER_IN_FLIGHT` | 派审校/审计前先按台账自己那个指针（`reviewerChildId` / `auditorChildId`）判活：`LIVE`（还在跑）与 `RESUMABLE`（打断没结算，那一轮的结论没进台账）都拒，`DEAD`（已结算）与没有指针放行。`UNKNOWN`（运行集里没有、也找不到结束记录）同样拒 —— 判不了不等于不在。判活吃**现读**的台账（不是 prepare 快照），放行后立刻在台账写锁内 CAS 占住工位（值还是判活看到的那份才轮到我写，锁复用 `mutateLedger` 那条），所以两个近同时的派单只有一个起得来 —— 判活与写指针之间不留缝。被拒的派单不起会话、不建副本。出口：等它结算，或 `code_op cancel id=N`（会**打断**这两个指针指向的会话并清指针，拒态才真的能解）后 `code_op set id=N status=READY` 重开再派 |

| 审计没写 FAIL | `AUDIT_FAILED` | 审计票可选；但 auditor 写了 FAIL 就是人工否决，按意见改或让 auditor 重审（`skipAudit` 绕不过） |
| 判据引擎不判 FAIL | `CONSTRAINT_FAILED` | 修掉越界/删未声明/密钥等命中项。判据规则只从**合并目标**读，副本里改 `docs/constraints.md` 不会给自己降级（只会多一条 `constraint-rules-modified` 告警） |
| 判据引擎判得动 | `CONSTRAINT_UNVERIFIED` | 副本里 `git diff` 跑不动、或基分支（main/master）解析不出（判不了≠通过）：人工确认后 `skipAudit=true` 留痕 |
| 人工级高危 / 敏感 WARN 已由人确认 | `APPROVAL_REQUIRED` | 审校/审计报告（台账 `review.report` / `audit.report`）表格里有 `高`/`严重`/`high` 行，或判据 `WARN` 命中 `data-migration`/`secret-in-code`/`auth-weakened`：issue 转 `APPROVING`，看过风险表后由**主 Agent** 调 `code_merge id=N approve=true` 重试（放行身份由插件判，实现者/子会话调用被拒 `APPROVAL_IDENTITY_UNKNOWN`）；一旦停在 `APPROVING`，没有 `approve=true` 就不会自动放行 |
| 审校 PASS 的验证覆盖率够 | `REVIEW_PARTIAL` | 审校报告要有 `TEST-COVERAGE: executed=<n>/<m>`：`m=0` 或 `n=0`（一条验证都没跑成）一律拒，与沙箱无关。`n<m` 只有在**插件证明**了审校沙箱跑不动子进程时才不拒 —— 派单时插件把钉住的档位落进台账 `issue.reviewSandbox`（事实带本轮 `sessionId`，结算时按它精确绑本轮，不再按时间戳挑「最近一条」：钉不住的那一轮写 `null`，落账失败的那一轮写 `NO_LEDGER:<会话id>` 占位 → 结算判「本轮事实不可判」，不继承上一轮；结算后是 `review.sandbox.spawnBlocked=true`），此时剩余覆盖交给测试闸：测试闸在**合并树**上跑绿才合并，并记台账 `reviewPartial{executed,total,satisfiedBy:'merge-tree-test-gate',tests}`（#189 前是副本上的 `'test-gate'`）；测试闸没跑（`skipTest` / 副本无 test 脚本）仍拒。报告里自称「我也 spawn EPERM 了」不算证明。`spawnBlocked` 是**查档位表**得出的结论（`sandboxBlocksSpawn`：两档受限沙箱都拦 named pipes，Node `child_process` 默认 `stdio:'pipe'` 故必然 EPERM），**不是**「这一轮运行时观测到了一次 EPERM」—— 台账里 `reviewSkip.sandboxFact.source='tier-lookup'` 就是这个意思；缺事实时 `review.sandbox` 不会消失，而是 `{mode, spawnBlocked:null, source:'unknown', why}`（#187）。没有 `TEST-COVERAGE` 行只在「写报告时还没有这条要求」的旧台账上算 legacy（`review.at` 早于 `TEST_COVERAGE_SINCE = 2026-12-09T04:28:00Z` —— 取的是**最早一次真被这道闸拦下**的现场记录：`code_merge id=178` 于 2026-12-09 12:28 +0800 被 `REVIEW_PARTIAL` 拒，见 `docs/plugin-reload-2026-12-09.md:13`；不是宿主重启时刻，重启只是让新代码进内存）；之后再交没有这行、但有正文的 PASS 判 `REVIEW_NO_COVERAGE` 拒。想直接接受部分覆盖：`skipReview=true` 留痕（`reviewSkip.reason=partial-coverage`，并记 `cov` 与 `sandboxFact`）。**两条 `reviewSkip` 留痕（审校 FAIL/缺席、PASS 被跳过）同形状**：都由 `reviewSkipTrace` 产出 `{at, cov, sandboxFact}`（#225；此前 FAIL/缺席那条跑在覆盖率解析之前，只写 `at/reason/overrode`，读台账的人无从判断「这条 skip 有没有记沙箱结论」），回执也会说清这次跳过记了什么 |
| 审校报告带覆盖率声明 | `REVIEW_NO_COVERAGE` | 结论盖于 `TEST_COVERAGE_SINCE` 之后、报告**有正文**却没有 `TEST-COVERAGE` 声明：判不出「全跑过」还是「只跑了几条」，按漏写拒（#187）。这里查的是「报告里有没有这串」，不查它是否独占一行 —— 接在正文后面（`…副本干净。TEST-COVERAGE: executed=16/18`）或写全角冒号都算，取全篇**最后一次**出现（#409；此前行首锚定把合规 PASS 判成漏写，唯一的机器出口只剩 `skipReview=true`）。`VERDICT:` 的口径独立：前面要么是行首（可带 `> * _ -` 前缀）、要么是一句的结尾，且**后面一路延续到行尾**（只容忍尾部标记与句号）才算数 —— 独占一行、`…已发给 lead。**VERDICT: PASS**` 这类句末结论都算，续写的字样（引用旧结论 `VERDICT: PASS 那行是旧的`、`PASS|FAIL` 模板）不采信（#447）。没有正文的结论（只盖了 `verdict`）不在此列：它不是报告，没有声明可漏，按 legacy 放行并在 note 里提示。重新审并在报告末尾补这行，或 `skipReview=true` 留痕 |
| 合并树上受影响测试绿 | `TEST_FAILED` | 合并闸把测试跑在**合并树**上（`merge --no-commit` 之后、`commit` 之前，即主工作树；#189 前是副本里跑）：非 0 退出拒合并，闸码 + `exitCode` + 失败的用例名 + 输出尾部（截 1500 字符）落台账 `issue.gate`。**#361 起按 diff 影响面选测**：仓库里有 `test/*.test.mjs` 时，闸取本单 diff（`git diff --name-only --no-renames HEAD`，此刻工作区就是合并结果），映射出受影响测试文件，只跑 `node [--import ./test/helpers/coordinate-home.mjs] --test <files…>`（不走 `npm test`，不再套分片），**全量交 CI**；这是**有意**降级 —— 本地只证明「被本单碰到的测试」，不证明全量。回执与 `issue.gate.test` 写 `{mode:'impact', reason, changed, files, unmatched, impactBlind, impactDegraded}` 并明写「本地受影响测试 N 文件 / 全量未跑，交 CI」。**#455 起按反向闭包选测**：闸在合并树上建反向导入图（`lib/module-graph.js`，`dir` 取**合并目标主树**，不吃副本自证），把「谁 import 了改动文件」的**直接 importer** 用于选测 —— 只改 `lib/a.js`、真正覆盖它上游 `lib/b.js` 的 `test/b.test.mjs` 也能选中；上游成员**只按测试文件的 import 说明符**比对（`import` / `export … from` / `require('<spec>')` 里的模块名），正文里提到模块名不算依赖证据（一句注释就让海量测试入选，比不选测更弱）。传递闭包只用于盲点标注、不参与选测：本仓耦合很密（`concerto-store` 被 84/189 个测试 import、`runner` 65/189），按闭包选测实测把 `too-broad` 从基线 5 推到 113/191，六成模块常态 `TEST_UNVERIFIED`（一条测试都不跑）—— 直接 importer 实测 18；图不可用（合并树没有 `lib/` 或建图失败）→ 退回模块名口径并标 `impactDegraded:'no-graph'`（不许静默退回）。闭包自己也会漏算，故盲点分两级：改动文件**自己**解析不了依赖（`unresolved` / `opaque`）→ `blind-changed` 走 `TEST_UNVERIFIED` 拒并点名盲点文件；只有闭包成员带盲点时照跑，但回执与 `issue.gate.test` 必带 `impactBlind:[…]`（可能少选）。只改文档 → `TEST_SKIPPED_DOCS_ONLY`（不跑也不假装跑过）；碰到根级配置 / `lib/concerto-gates-merge.js` / `lib/concerto-worktree.js` / `test/helpers/**`（全局面）、一个测试都没映射上（`no-match`）、选出来超过 30%（且至少 9 个）测试文件（`too-broad`，改核心模块时经 **import 边**带出的候选就超阈 —— 实测 `fs-lock.js` 候选 10→131、`concerto-state.js` 4→86，候选全是测试文件 import 说明符算出来的，不是正文引用带出来的，选测没意义）、或 diff 取不到 → `TEST_UNVERIFIED` 拒（判不了≠通过，别指望它给绿）。没有 `test/*.test.mjs` 的仓库退回原口径：副本改写 `scripts.test` 时由闸接管（目标三段原文 + npm 系拒），超时默认 15 分钟（`CONCERTO_MERGE_TEST_TIMEOUT_MS`）；选测路径超时默认 5 分钟（`CONCERTO_GATE_TEST_TIMEOUT_MS`），超时同样 `TEST_UNVERIFIED` 并写明已跑文件数；测试子进程注入临时 `HOME`/`USERPROFILE`（它跑在开发者的真实树上，#208）。拒后回滚现场：只有 tracked 脏文件**全属本次合并**才 `reset --hard`，否则保留手改并在回执写明「未硬回退」+ 人工处置命令。没有 `test` 脚本 → 跳过不拒（`TEST_SKIPPED`）；超时取值须为正的有限整数毫秒且 ≤ 2147483647。真要跳过：`code_merge id=N skipTest=true` 留痕（账本记 `testSkip`） |
| 主工作树干净 | `USER_DRIFT` | 先提交或确认主目录改动 |
| 无冲突 | `MERGE_CONFLICT` | 去副本解冲突，`rebased=true` 重试 |
| 分支确实还没进主干 | `ALREADY_MERGED` | 这不是拒：合并前先 `git merge-base --is-ancestor issue-N HEAD`，祖先命中就直说「`issue-N` 的内容已在主干的 `<sha>` 里，不需要合并」，**不执行测试命令、不跑 commit、不动工作区**（这三条只对**闸层**成立：工具层收尾照常拆副本、删 `issue-N` 分支 —— 见下文「按同一段落地序列把台账收尾」；它不落地新提交、不跑 `build:web`）（另外发几条只读 git 命令复核祖先关系，不读 `package.json`、不跑被测命令）。回执（**工具层** `code_merge`）`ok:true` —— 合并闸这一层回的是 `ok:false`（它只带拒因码，`ok` 的收尾结论在工具层；按 `if (res.ok)` 写的调用方会进失败分支），工具层**按同一段落地序列把台账收尾为 `DONE`**（`mergeCommit` 记那个已在主干上的 sha —— 口径是「承接 sha（当时主干 HEAD）」，已合过时主干里没有对应的合并提交，`regress` / 合并前检查只把它当引用与存在性用；没有落地任何新提交；台账没写进去时回执点名 `code_op set id=N status=DONE` 手工收尾；**已合过的单收尾一律 `skipBuild`** —— 没合进任何新代码，不在主干跑 `build:web`，也就不会因为 dist 变了多出一个 `chore(web-dist)` 提交（口径由构造保证，不靠回执文案承诺）；**台账已是 `DONE` 时直接回执**，连落地序列都不走）。台账先记 `gate.code=ALREADY_MERGED`、`ranOn:'ancestry'`、`sha`，**清掉 `gate.code`**（只留 `ranOn`/`sha`/`scene` 等现场证据）—— 归因只读 `gate.code`，留着它等于把「这条通知已经合过了」记成一次闸拒绝。清码发生在走落地序列**之前**：`settleIssue` 里的经验采集也读 `gate.code`，清晚了会把一次成功采成一次闸拒绝，所以落地失败（`LEDGER_WRITE_FAILED`）时闸码**也已经清了** —— 这是口径不是漏清，别把顺序改回去。**没有合并证据就不结案**：`ALREADY_MERGED` 还有一个生产者是「空壳副本」（台账无 `mergeCommit`、目录早被拆空），那种回执一个 sha 都没有 —— 工具层与审校 PASS 的自动合并（两条共用 `settleAlreadyMerged`）都只回 `ok:false` + `ALREADY_MERGED_NO_EVIDENCE`（终态码，**不与可重试的 `ALREADY_MERGED` 混**：拿不出证据再试还是同一个答案）并明说「没有合并证据」，**不会**把台账写成 `DONE`（否则没合过的单变成已合，`pending` 里再也看不见它）。自动合并路径同样收尾：审校 PASS 时分支若已是祖先，直接转 `DONE` 而不是停在 `REVIEW`。这条预判排在测试闸/覆盖率闸**之前**：已合过的单不该先吃 `TEST_UNVERIFIED` / `REVIEW_PARTIAL`。以前这种单会 exit 0 空合并 + `commit` 无东西可提交 exit 1，被报成 `COMMIT_FAILED`「合并树已就绪但提交失败」，把人指去查提交（#210）。判不出祖先关系（分支没了 / git 跑不动）→ `MERGE_BASE_UNKNOWN`，同样不伪装成提交失败 |
| 收尾前读得到台账 | `LEDGER_UNREADABLE` | 第三种终点，**不是**「早已收尾」也**不是**「没证据」：`git merge-base --is-ancestor` 说分支已在主干里，但收尾时**现读**台账读不出这一行（读抛错 / 行不在）→ 判不了这单收过尾没有，所以不跑落地序列、不写 `DONE`、不写 `mergeCommit`、不拆副本，回执 `ok:false` + 这条码并明说「判不了」。`code_merge` 与审校 PASS 的自动合并两条共用 `settleAlreadyMerged`，判据同一份（#212 只接了工具层，自动路径漏接，会把「判不了」报成「台账按同一落地序列收尾为 DONE」并带一个 `undefined` 的 `mergeCommit`，#213）；但**「回执」的形态不同**：工具层 `code_merge` 把 `ok:false` + 这条码交给调用方；自动合并的唯一调用方（`lib/index-child-end.js` 的结算流程）只 `await`、不接返回值，所以它把「判不了」写成一行 `console.error`（单号 + 码 + 未跑落地序列/未宣布 DONE + 人工核对后重试）进 stderr，**台账一个字节都不写**（往读不出的台账写东西自相矛盾，也不写 `progress`）—— 返回值形状照旧，只是没有人接（#215）。怎么过：先确认台账能读（`.Concerto/issues/<id>.json` 是否被迁移/损坏/被别的进程占着锁），再重试；收尾确实没做就 `code_op set id=N status=DONE`（`mergeCommit` 手填当时主干 HEAD 的 sha） |
| commit 真失败 | `COMMIT_FAILED` / `MERGE_TREE_NOT_STAGED` | 只在**有 `MERGE_HEAD`** 时才是 `COMMIT_FAILED`（合并态在、提交失败）。`commit --no-edit` 失败但 `git rev-parse -q --verify MERGE_HEAD` 读不出 → `MERGE_TREE_NOT_STAGED`：合并为啥没摆好现场说了才算，回执附 `git status --porcelain` 原文与 commit stderr，且**不 reset --hard**（没有可信的「合入前」参照，硬回退会顺手抹掉别人的手改） |

**`prMode` + CI 工作流 ⇒ 本地全量让位给 CI（#369）**：`prMode=true` 且**主仓**目录下 `.github/workflows/` 有 `*.yml`/`*.yaml` 时，测试闸不跑本地全量套件（本仓全量单机 40 分钟跑不完），改记 `TEST_DELEGATED_TO_CI` 并放行测试闸。这是**把闸交给 PR 的 `test` 检查与分支保护（必需检查 `test`、strict），不是取消闸**：回执照实写「假定 CI 会跑」，不写「已通过」——本地没有「合并树能跑」的证据；没有工作流的仓库照旧真跑，显式 `skipTest=true` 仍优先、码仍是 `TEST_SKIPPED`；`TEST_DELEGATED_TO_CI` 单独记账、不复用 `TEST_SKIPPED` 的措辞。同一份让位码也是**审校覆盖不足**的替代证据：「谁提供那份没跑到的验证」统一认这一个出口 —— 审校 PASS 的部分覆盖（`0 < n < m`）在让位时不再判 `REVIEW_PARTIAL`，注记写清「未跑的那部分由 CI 的 `test` 检查承担（假定 CI 会跑）」，台账记 `reviewPartial{satisfiedBy:'ci-test-check',code:'TEST_DELEGATED_TO_CI',workflows}`。没有让位码（非 `prMode` / 仓库无工作流）时仍拒，所以部分覆盖不再需要人工 `skipReview` 蒙过去；但 `n=0`（审校一条验证都没跑成）、审校 verdict 本身、判据闸、审计 `FAIL` 都不受这条影响，照旧各拒各的。

**已知上限（#455）**：`lib/module-graph.js` 只覆盖 `lib/`，所以改 `scripts/**` 的单既不算盲点、也不触发 `impactDegraded`，会静默按旧口径（模块名子串）少选 —— `outside-lib` 只记 lib 侧源文件。少选不等于判不了，这类单的选测结果得自己多看一眼。

审计是**可选的人工复核票**，判据闸是**合并闸自己跑的硬闸**（在可写会话里跑，git 一定跑得动）。两者不同源、不能互相顶替：审计票免了，判据照样跑。

**`review.verdict` 的语义（#200）**：这个字段**只**表示「审校者真的给了结论」，取值只来自审校报告最后一行 `VERDICT: PASS|FAIL`。

- 报告里**写了** `VERDICT:` 就是审校者给出的真结论：会话最后是正常收尾还是异常结束都不改这件事（`resolveReviewerOutcome` 先 `parseVerdict(report)`，再看 `stopReason`）。只有「没有结论可读」时 `stopReason` 才参与定因：`session-failed`（会话没跑完，且报告里没有 VERDICT）/ `verdict-missing`（正常收尾但没写那行）/ `verdict-unparsed`（写了行但解析不出 PASS|FAIL）。这三种都是**没审**，一律**不写** `review.verdict`（`audit.verdict` 同理）。#198 的反面教材：审校会话起不来也写了 `verdict:"FAIL"`，于是合并闸和回执都在说「审校未通过」，而其实没人审过。
- 正常收尾的判定：`stopReasonText` 把 `completed`、`end_turn` 与「宿主没给 stopReason」都当正常（#200 收口：以前 `end_turn` 掉进 default 被当成异常，于是「没写 VERDICT」被误标成「会话崩了」）。
- 没拿到结论时落的是另一套字段：`reviewGaps[]`（审计是 `auditGaps[]`）追加一条 `{kind, reason, at, stopReason?, sessionId?, sha?, textPath?, tail?}`，`reason` 取 `session-failed` / `verdict-missing` / `verdict-unparsed`；同时写 `reviewNote`（人话，进面板）与一条 `progress`。台账状态不动 —— 它没被审过，就别装成审完了。
- **没拿到结论时最终文本不许蒸发（#437）**：结算先把它整份写进 `runtime/reviews/<单号>-<审校会话>.md`（`saveSettlementText`，落盘失败只记日志、不挡结算），再把 `sha`（`review.startedAtSha`，审的是哪棵树）、`textPath`（留档路径）、`tail`（末尾 8 行）塞进那条 gap —— 那 8 行通常就写着「完整报告与 VERDICT 在我的最终答复里」，正是要人一眼看到的东西。合并闸的 `REVIEW_REQUIRED` 回执据此区分三种情形（没派过审校 / 派过但没结论 / 结论非法）并附上路径与尾部；结论只认审校会话写出的 `VERDICT:` 行，**不**从对话历史里翻别人的字来猜。
- 合并闸看到「没有 verdict 但有 gap」时说**「审校未完成，重派审校」**，不能说「审校未通过 / FAIL」；`code_merge action=status` 的回执同口径。有 gap 不等于被判负，不需要先改代码。
- 为什么不复用 `reviewUnverified`：那个字段已经是「报告里引用了仓库中不存在的 commit」的 sha 字符串数组（面板与台账视图直接 `join`/展开渲染），混进对象会让它们显示 `[object Object]`，严重时面板按数组展开该字段直接 TypeError（`web/src/App.jsx:1002`）。两件事两个字段：结算时结论没落账另记 `reviewWriteFailed{at,reason,text}`（#187；`text` 与报告同为 8000 字截断上限）。

**审校 PASS 后的自动合并（#86）与审计的时序**：审校一 PASS 就会自动走合并闸并落地（转 DONE + 拆副本），所以**审计必须与审校并行派**（审校还没结算就 `code_op dispatch role=auditor`），审校 PASS 之后不再接受审计票 —— 合并完的单是 DONE，`bindExisting`/dispatch 一律 `ISSUE_CLOSED`，事后补的审计票没有落点，`AUDIT_FAILED` 否决权也就无从触发。例外：单子标了 `auditRequired`（或审计票已在飞）时自动合并会让位，停在 REVIEW 等审计票落地后人工 `code_merge`。

## 9. Agent 代劳合并：两层

- **硬规则合并 = GitHub auto-merge**（原生，零代码）：`gh pr merge --auto --squash` 点上即可
- **语义评审 = 审查 Agent**：读 diff 按 acceptance 逐条核；**审查与实现不同一家**

合并按钮分档：
| 档 | 条件 | 谁点 |
|---|---|---|
| 自动 | 文档/测试/小依赖 + CI 绿 + 审查通过 + automerge 标签 | Agent |
| 半自动 | 普通功能 + CI 绿 + 审查通过 | Agent 出意见，人一键确认 |
| 必须人 | 核心逻辑/安全/凭据/大重构 | 人 |

**禁区：不允许 Agent 无条件自动合所有 PR。**

## 10. CI 红了怎么办

1. 读日志分类：测试/lint/构建/flaky
2. flaky 重跑；真失败派回该 issue 副本带日志修
3. push 更新 → CI 重跑 → 绿则回流程
4. **同一 PR 修两轮仍红 → 升级给人**（附两轮摘要，不无限循环）

## 11. 极端情况裁决表

| 情况 | 裁决 |
|---|---|
| 远程 issue 被删（410） | 本地保留 + 标 `remote-missing`，不级联删 |
| 仓库改名/转移、token 失效 | 暂停同步 + 面板提示，本地不动 |
| 换绑另一个 GitHub 仓 | 旧映射作废存档，不自动迁移 |
| 同一 GitHub 仓绑多个工作区 | 一仓只绑一个工作区，或按 label/assignee 分片 |
| 本地 DONE 后远程重开 | 远程权威，本地回 READY |
| PR 被关未合并 | 不算完成，回 READY（改动仍在副本） |
| 离线累积的本地结果 | 恢复后补评论；远程字段永远远程优先 |

## 12. 合并全流程图

```mermaid
flowchart TD
    A[子Agent在副本完成开发] --> B[提 PR<br/>gh pr create + Closes #n]
    B --> C{CI 检查}
    C -->|红| D[读日志分类<br/>flaky→重跑<br/>真失败→派回副本修]
    D -->|push 更新| C
    D -->|修两轮仍红| H[升级给人<br/>附失败摘要]
    C -->|绿| E{有冲突?}
    E -->|有| F[派回副本 rebase 解冲突<br/>push 更新]
    F --> C
    E -->|无| G{审查}
    G -->|Request changes| D
    G -->|通过| I{风险分档}
    I -->|低风险+automerge| J[auto-merge 自动合]
    I -->|普通功能| K[人一键确认]
    I -->|核心/安全| L[人仔细审]
    K --> M[合并进主干<br/>默认 squash]
    L --> M
    J --> M
    M --> N[远程 main 更新<br/>自动关闭关联 issue]
    N --> O[watcher 轮询: PR merged<br/>本地 DONE + 回写<br/>拆副本（不自动 pull）]
```

人只出现在三点：修两轮还红、普通功能确认、核心/安全审查。

行号按 main `388cb9f34c2d91c405fbb8f5a6c69c433504db3d` 取（本文件中的 path:line 引用；#310 按收尾时的 main 树重核，banner 与取值同源）。

## 13. 批量迁移未完成本地单到 GitHub（#300）

工具：`scripts/migrate-issues-to-github.mjs`（逻辑在 `lib/concerto-github-migrate.js`）。**默认 dry-run，不调网络**。

```bash
node scripts/migrate-issues-to-github.mjs --work <仓库根>                         # 预演：打印将创建/跳过清单
node scripts/migrate-issues-to-github.mjs --work <仓库根> --repo OWNER/REPO --apply  # 真实创建（token 取 .Concerto/github-token 或 --token）
node scripts/migrate-issues-to-github.mjs --work <仓库根> --json                 # 机器可读结果
```

纳入/排除规则：

- 纳入：本地台账里 status **非 DONE** 的单（READY / RUNNING / REVIEW / APPROVING / FAILED；PLANNING / AUDITING 与未知/空状态也算未完成）。
- 排除：status=DONE（历史已完单不导）；已有 `githubNumber`（已链接）跳过；标题为空跳过。

字段映射：

- title / body：原样带过去；正文尾部追加 `<!-- concerto:local-issue:<本地id> -->` 标记与「写域（write_scope）」段（`write_scope` 优先，否则由 `folders` 派生 `<folder>/**`）。
- labels：只写一枚机器标签 `status:*`（READY→status:ready、RUNNING/PLANNING/AUDITING→status:running、REVIEW→status:review、APPROVING→status:approving、TRIAGING→status:triaging、PARKED→status:parked、FAILED→status:failed；未知/空状态按 READY 兜底）。由 #298 的 `lib/status-labels.js` 单一来源映射承接。
- assignees：只认本地单上显式写的 `assignee` / `assignees`；`childId` 是本地会话 id，**不映射**为 GitHub 用户。

执行语义：

- `--apply` 先解析仓库绑定（拿不到 repoId 时一条都不建）→ 按台账顺序逐条 POST，单条失败不中断其余；每条记录成功/失败与错误码（CREATE_FAILED / NETWORK / BAD_REMOTE_RESPONSE / 回写失败等）。
- 成功后回写走 linkRemote 的同一核心 `bindRemoteIssue`（写 githubNumber / remoteIssueId / source=github，不改本地 status）；下次运行凭 githubNumber 跳过 → 重复运行幂等。
- 已知边界：POST 已被 GitHub 接受但响应丢失、或创建后回写失败的条目，重跑可能再次创建 —— 回执在回写失败时会带 GitHub 号，先用 `code_op linkRemote` 人工绑定再重跑。

本次迁移的预演清单（2026-12-15 台账快照；`--work` 指向主工作树）：

- 将创建 6 条：`#295`（review）、`#296`（review）、`#297`（review）、`#298`（ready）、`#299`（ready）、`#300`（running）。
- 跳过 7 条：`#288`–`#294` 全部为 `DONE`。


## 14. 自维护核心步骤 5（#326）现状

- **审校轮次自动 triage**：台账字段 `reviewRounds`（返工轮次）与 `reviewTriage`（`{attempts, history, children, lastAction, resumeWhen}`，与派单分流档位 `triage` 分字段，`set triage=branch` 不会覆盖它）。
  - 纯状态机在 `lib/concerto-review-triage.js`：默认 2 轮返工后仍 FAIL → `TRIAGING`，由 `lib/index-child-end.js` 经现有 `messenger`（`lib/tools-concerto-messenger.js`）自动唤醒主管；每单最多 2 次 triage，仍失败自动 `PARKED`（写原因与恢复条件）。`triageAction` 只接受当前状态为 `TRIAGING` 的单。
  - 主管四动作走 `code_op set`：`triageAction=continue|split|scope|park`（配套 `triageNote` / `triageResumeWhen` / `triageChildren`）；`continue`/`scope` 回 `READY` 并清零轮次，`split`（`triageChildren` 传 1–3 个子单号）/`park` 落 `PARKED`；每次决定进 `reviewTriage.history`、`progress` 与 workspace 事件 `triage_decision`（audit）。分诊四动作只认主 Agent（根会话），实现者/子会话/未知身份拒 `TRIAGE_APPROVAL_REQUIRED`。`PARKED`/`TRIAGING` 是冻结态，所有状态出边（不只 →`READY`，也包括 →`REVIEW`/`RUNNING`/`DONE` 等）只认主 Agent，非根拒 `REOPEN_APPROVAL_REQUIRED` 且轮次/计数不变；插件内部自动搁置走 store 私有入口 `autoParkTriageIssue`（锁内只允许 `REVIEW`→`PARKED`，triage 用尽时），普通 `opts`（含 `system`）无法绕过。主管不能把 FAIL 改成 PASS；`skip` 仍需用户批准。
- **受保护核心清单**：`lib/concerto-core-guard.js` 的 `PROTECTED_CORE` 是**推导出来的**（#363）：`CORE_FLOOR`（历史上逐单审过签字的 81 条地板，只许变多）∪ 脊柱种子（`CORE_SEEDS`：判据引擎/判据定义/判据零件（含 `constraint-shell-scan.js`、`constraint-doc-line-ref.js`、`constraint-replay.js`）/gate-policy/合并闸/合并锁（`concerto-merge-lock.js`）/fs-lock/审校六件）沿相对 import 递归的闭包 ∪ 身份转发启发式（身份转发入口/身份源/装配层：op 桥 `tools-op.js`、工具路由 `tools-concerto.js`/`tools-concerto-dispatch.js`、面板 `web-server-actions.js` 及其身份源与装配层 `web-server-panel.js`/`web-server.js`/`index.js`/`tools.js`、会话层 `concerto-sessions.js`、MCP `mcp.js` 等：扫 `lib/` 中出现身份谓词、读取 `exec/context/opts.agent`、调用 `opRegistry.run`、读宿主 `ctx.get('agents')`、调用 `liveAgent`/`resolveAgent`、持有 `opRegistry`/`buildOpRegistry`/`cancelIssue` 治理句柄或构造 `agent:` 字面量的模块必须全部受保护；并按受保护模块消费的 agent 助手名反推导其声明方作为身份源，例如 `web-server-panel.js` 的 `liveAgent`、`concerto-memory.js` 的 `readAgentMemory`。有机器推导测试 + 改 `tools-op.js`/`web-server-panel.js` 转 APPROVING 的反证）；地板**不**递归它的依赖 —— 执行器/派单后端（`lib/dispatch.js`、`lib/executor.js`、`lib/adapters/**`）改不动闸的判决，全递归会把范围推到近全仓（实测 168/176 个 lib 文件），等于「任何改动都要签字」；缩小保护范围要人工签字：测试里有冻结快照，推导结果必须覆盖它，少一条就红（报「保护范围缩小了，需人工确认后同步快照」），另有推导自证（种子实地存在、没有解析不到的相对 import、动态 import 盲点冻结在 `lib/constraint-cli.mjs`）与「沿真实 import 图走」的反证夹具（种子新增依赖自动纳入、断开来源就不再纳入）。判定随判据子进程跑 —— guard 从合并目标（可信 rulesRoot）加载、diff 读副本，副本改 guard 不能给自己降级；合并闸（`lib/concerto-gates-merge.js`）命中即转 `APPROVING` 交人确认；删/弱化判据定义（`id:` / `level: 'FAIL'` 行）硬拒 `PROTECTED_CORE_WEAKENED`，`skipAudit` 也绕不过（单跑 core 模式）；diff 不可判拒绝 `PROTECTED_CORE_UNVERIFIED`。
- **skip 过期**：`lib/concerto-skip-policy.js`；`reviewSkip/auditSkip/testSkip` 留痕带 `expiresAt`（默认 7 天）与 `binding`（审校 verdict + 副本 HEAD + diff patch-id + 审校结论身份：review 时间/报告摘要/覆盖率），绑定一致且未过期才沿用（原样保留 `expiresAt`、不重写留痕、不重发 `skip_grant`）；patchId 参与比较，同 HEAD 下 diff 变化也不继承；旧留痕缺审校结论身份时按 fail-closed 处理（不再按 verdict+HEAD 继承）。过期或新提交/新审校结论导致 binding 不一致都不再放行，写回 `expiredAt` + 事件 `skip_expire`；新跳过写 `skip_grant` 事件。
- **结果指标**：`lib/concerto-metrics.js` 只从台账字段/事件算六项（规则净增、注入字符、闸命中/误杀、缺陷逃逸、返工轮次），缺字段显式 `unknown`；`code_state` 末尾渲染「结果指标」一行（`readAllEvents` 读 workspace 热层+归档冷层，`rollEvents` 下沉后指标不缩水）。测试见 `test/review-triage.test.mjs`、`test/protected-core-gate.test.mjs`、`test/metrics.test.mjs`。

## 15. 派发与结果的机读契约（#429）

一次派发「到底发生了什么」只认一份文件：`runtime/jobs/<jobId>.json`（`runtimeDir()` 取自 `lib/session-roles.js:103`，不要自己拼 `runtime/`）。人读回执是它的渲染结果 —— 回执里那行 `jobId=<id>` 就是指到这份文件的指针。写读实现在 `lib/concerto-jobs.js`，查询走 `code_op op=jobs`。

| 字段 | 谁写 | 含义 |
| --- | --- | --- |
| `jobId` | 派发端 | `<issueId>-<role>-<startedAt 的 epoch ms>`，够唯一且能从文件名看出是哪单 |
| `issueId` / `role` | 派发端 | `role` = `worker`/`reviewer`/`auditor` |
| `executor` | 派发端 | 本次派单**真用的**执行器：`dsh`（in-process 子 Agent）/ `cli`（`config.executor.command` 的本机 CLI 执行器）；**字符串，不建枚举表** |
| `startedAt` / `endedAt` | 派发端 / 结算端 | ISO；未结束时 `endedAt:null` |
| `status` | 结算端 | **执行事实**：`running`/`done`/`failed`/`unknown` |
| `exitCode` | 结算端 | `number|null`：取结束事件的 `info.exitCode`（CLI 执行器的 `end` 带它，见 `lib/adapters/cli.js`）；in-process 会话没有退出码，就是 null |
| `verdict` | 结算端 | **审校结论**：`PASS`/`FAIL`/`null`，只对 reviewer/auditor 有意义（实现者的报告不解析，里面出现 `VERDICT:` 也不记，`status` 照样是 `done`）；解析走现成的 `parseVerdict`（`lib/concerto-review-parse.js:34`） |
| `promptSha256` / `reportSha256` | 派发端 / 结算端 | 各 8 位十六进制前缀，用途是「同一份任务书/同一份报告」比对，**不承担防篡改** |
| `artifacts` | 结算端 | 字符串数组。今天只有实现者结算写 `git status --porcelain` 抽出的**仓库相对路径** |
| `stderrTail` | 结算端 | 截断到 4KB 的尾巴：失败原因 + 调用方的说明（截的是尾巴，所以失败原因在前、细节在后）；`status:'unknown'` 时结算端自己补一句「报告里没有可解析的 `VERDICT:` 行」—— 这份记录是读侧唯一能看到的证据，不许空着 |

- **两个写者，字段所有权写死**：派发端在拿到 `childId` 之后建文件（`status:'running'`、`endedAt:null`），结算端补后半段。写盘是「读-改-写 + 同目录 tmp→rename」（复用 `lib/fs-lock.js` 的 `writeFileAtomicAsync`）：**补写永远保留对方那半**，谁覆盖谁写在 `START_OWNED` / `SETTLE_OWNED` 里，调用方不能自由拼。派发被闸拒 / `CAPS_MISSING` / `TOO_MANY_GROUPS` 时**不建**文件 —— 没发生的事不留痕。
- **`status` 与 `verdict` 是两件事**：前者是执行事实（跑完没跑完、崩没崩），后者是审校结论。报告里没有 `VERDICT:` 行 ⇒ `verdict:null` 且 `status:'unknown'`（「没结论」），与 `status:'failed'`（「崩了」）**不许合并**。结算时读不到台账、结论没落账这类**台账侧**事实进 `stderrTail`，不改 `status`。
- **`unknown` 只在 reviewer/auditor 上可达**：实现者没有 `VERDICT:` 行可解，结算走到补记录这一步就记 `done`（`verdict:null`）；实现者那一侧的拒收/异常只进 `stderrTail`，不改 `status`（要判「实现者到底跑完没有」看 `stopReason` 给的 `failure`）。
- **`promptSha256` 记的是真发出去的那份**：`dispatchIssue` 会用角色卡/规则前缀/能力提醒改写任务书，审校与审计的任务书更是插件自己铸的 —— 所以指纹取 `result.promptText`，不是调用方传进来的 `prompt`。
- **不记 argv**：参数里可能带 token/URL，脱敏是另一个活。要定位一次派发，`executor` + `promptSha256` 已经够。
- **将来接第二个执行器（agy）**：只增 `executor` 取值，字段一个不加、不改。今天 in-process 子会话与将来的 CLI 写同一份契约，所以读侧（闸、面板、人）不必知道是谁跑的。
- **查询**：`code_op op=jobs`（只读，参数 `issueId?`/`role?`/`status?`/`limit?` 默认 20），一行一个 job：`<jobId> <issue> <role> <executor> <status> <verdict> <耗时> <artifacts 数>`；没有记录返回「无」。
- **已知上限**（`ponytail:` 注释在 `lib/concerto-jobs.js` 的 `findJobId`）：结算端按 `(issueId, role)` 找回自己的 job，取该单该角色最新一份还在 `running` 的。同单同角色真并发两个 job 时会归到最新那份；要精确就在 `markChild` 里存一个 `jobId` 字段、改查登记。
- 本轮**不做**：argv 脱敏、job 的清理/轮转（`runtime/` 已有既有清理路径，将来一起做）、以及派单判定逻辑的任何改动（只在通过之后多写一个文件）。

## 16. 注意力通道（#436）

框架的默认姿态是「等人开口才动」：单子跑挂、审校判负、待合并区积起来了，只要没人先说话，这些事就一直躺在台账里。注意力通道是那一声 —— 事件由**发生方**在落账那一刻自己记下来，由**轮询**喊出去，喊不出去就靠**注入**兜底。

落盘（一处在主工作区，副本里的事件也归到主仓，与信箱同一口径）：

- `.Concerto/attention/events.jsonl`：一行一条 `{id, at, kind, subject, severity, reason}`，只追加。
- `.Concerto/attention/acks.jsonl`：一行一条 `{id, state:'delivered'|'silent', at}`，标记「已喊过 / 已静默」。
- `.Concerto/attention/seen.jsonl`（#469）：PR 状态事实的基线，一行一条 `{key, at}`；key 是 `pr-state:<repo>#<号>:<merged|closed>` 或 `pr-ci:<repo>#<号>:<sha>` —— 同一 PR 同一状态（或同一 sha 的 CI 红）只喊一次，重启后读回磁盘不重喊。
- 读侧只认 24 小时内的事件（文件不轮转，见 `lib/concerto-attention.js` 的 `ponytail:` 说明）。

id 就是去重规则：`<kind>:<subject>:<10 分钟窗口>:<reason 摘要>`。

- 同一 subject 同一状态在窗口内反复 raise → id 相同 → 只留一行，也只喊一次（喊过就进 acks，同一 id 不再进 pending）。
- 状态变了（reason 变了）→ id 变了 → 这是新事实，允许再喊一声。所以「喊过且状态没变不喊第二次」与「状态变了要报」是同一个机制的两半。

六类固定枚举，不做通用事件总线：

| kind | 默认 severity | 抛点 | 状态 |
| --- | --- | --- | --- |
| `issue-failed` | high | `lib/concerto-dispatch-land.js` 的 `settleIssue`（`finalStatus === 'FAILED'`） | 已接 |
| `review-failed` | high | `lib/concerto-review-record.js` 的 `recordReview`（`verdict === 'FAIL'`）—— 单个抛点覆盖 settle 与 set 两条路 | 已接 |
| `merge-queue-nonempty` | low | `lib/tools-merge.js` 的 `action=pending` 非空分支 | 已接 |
| `ci-failed` | high | `lib/concerto-forge-watch.js` 的 `processSnapshot`（`checksRollup === 'failure'`）—— 只认本单绑定的 PR（repo slug + 号对得上），按 commit sha 去重 | 已接（#469） |
| `gate-unverified` | low | 判据闸判不了时 | 枚举留位，暂不接 |
| `pr-merged` | low | `lib/concerto-forge-watch.js` 的 `processSnapshot`（PR 收敛到 merged/closed）—— 只认本单绑定的 PR，状态翻转一次一喊 | 已接（#469） |

三个动作（都不新开进程、不新写投递通道）：

- **喊**：`lib/watcher-poll.js` 的 tick 尾部（与 #431 的依赖唤醒同一位置）。**一个 tick 最多喊一次**：有 high 就只喊 high（立刻），没 high 才轮到低频摘要（10 分钟一次，与静默窗口同一个常量）。投递复用轮询器现成的 `deliver`（失败按 tickMs 退避，不做重试风暴，失败的**不 markDelivered**）。
- **PR 喊的边界（#469）**：`lib/concerto-forge-watch.js` 的 raise 只在本工作区台账能对上这条 PR（`prUrl` 的 repo slug + 号）时发生，别的仓或他人 PR 的快照只忽略、不写事件；`watch` 关闭且 GitHub 未绑定时不写假事件；没有 director 会话（`parent.id` 为空）时轮询器不启动，事件留在 pending 走注入兜底。
- **兜底**：`lib/preset.js` 的动态注入段。`attentionSectionText` 非空才出现，所以「没 pending 时整段不存在」；任意一次会话起来都会重报一次，直到投递成功或该事件被静默。
- **静默**：没有对应的 op（`markSilent` 只是库函数，操作者调不到）。可执行的两条出路：在 `.Concerto/attention/acks.jsonl` 追加一行 `{"id":"<events.jsonl 里那条 id>","state":"silent"}`，或什么都不做 —— 读侧只认 24 小时内的事件，过期后自然不再进 pending。

失败语义（这一层自己不能成为新的失败点）：`raiseAttention` 永不抛，抛点在结算/审校/合并的收尾里，挡住正事比漏报更糟；读坏了当空（坏行跳过、不删文件）。测试见 `test/attention.test.mjs` 与 `test/attention-delivery.test.mjs`（投递 / 去重 / 反证 / 无会话兜底）。

## 17. 合并留痕：issue.touches（#456）

一次合并「碰了哪些模块、谁会被牵连」记在该单的 `touches` 上，**与 `mergeCommit` 同一笔**写。分两笔会留下「已 DONE、无 touches」的单，而这种分叉没有任何闸能发现。

- 两条写路径，都要同笔落账（#458）：本地合并走 `lib/concerto-dispatch-land.js` 的 `landMerge`，`by.via` 记 `code_merge`；PR 模式走 `lib/watcher-remote.js` 的 `applyRemoteActions`（远端 merged 事件 → 转 DONE），`by.via` 记 `remote`。后者是主用路径（本仓走 PR 模式），它不经过 `landMerge`，所以 #457 之前落地的单一个 `touches` 都没有 —— 不是漏写，见下面的迁移兼容。

- 形状 `touches@1`：`{schema, at, commit, modules, core, importers, importersKnown, tests, testsKnown, testsTruncated, graph:{files,edges,edgeHash}, by:{host,sessionId,via}, batch, prev?}`（`lib/trace-touches.js` 是唯一实现）。`commit` 就是 mergeCommit；`modules` 是这次 diff 里 `lib/` 下的路径；`core` 是其中命中受保护核心的；`importers` 是**主树**反向图上的引用闭包；`tests` 取 G3 选测闸算好的证据 `gate.test.files`（`reason` 为 `docs-only`/`no-changes` 时为空），不重算 —— 注意闸只把**前 50 条**写进去，真实条数在同笔写的 `gate.test.filesTotal`。`importersKnown` 把「不知道」与「确实没人引用」分开：图建不出来、或模块不在图里时为 `false`（此时 `importers:[]` 的意思是不知道），图可用且无人引用才是 `true`；没有 `modules`（docs-only）时也是 `false` —— 没问就没有答案。`testsKnown` 同一条口径：闸证据里没有 `files`（如 `skipTest=true`）时为 `false`，此时 `tests:[]` 是「不知道」；`docs-only`/`no-changes` 的空数组是「已知没有」，为 `true`。`testsTruncated`（#457）是第三条同族口径：`filesTotal > tests.length` 才为 `true`，缺总数（老证据没有这个字段）一律 `false` —— 判不出来的截断不许当成截断，也不许当成完整。
- 机器边与人边**分字段**：`modules`/`importers` 只进 `touches`，**不进 `dependsOn`**。`dependsOn` 是人声明的顺序依赖，机器算出来的命中不是同一回事 —— 混进去会让依赖唤醒按 import 关系乱唤醒。
- 算不出留痕就不写 `touches`，改记 `touchesWriteFailedAt` + `touchesWriteFailedReason`：一棵声称「没碰过任何文件」的 `touches` 会让之后所有反向查询拿到假绿，比没有更坏。「算不出」有三种，缺一都会假绿：拿不到 diff（`diff-unavailable`；PR 模式下也包括「本地仓库还没 fetch 到那个 sha」，此时 `git diff ${sha}^1 ${sha}` 直接失败）；**拿到了但指的是别的提交**（`not-own-merge-commit`）—— `ALREADY_MERGED` 的 ancestry 分支把 `git rev-parse HEAD`（主干 HEAD，是**别人**的合并提交）当证据回填，拿它算 `${sha}^1..${sha}` 会把别人的模块记到本单头上；以及算的过程中抛异常（`trace-error`）。判据只认**来源**（`settleAlreadyMerged` 显式传 `fromAncestry`）：ancestry 来源一律不算留痕，**不看**台账 `mergeCommit` —— ancestry 路径自己就把主干 HEAD 写进那个字段，拿它当证据等于让重试链（第一次收尾 upsert 成功、结算写失败后再合一次）自己放行别人的 diff。PR 模式那条路算不出来时**照写 DONE**（不挡回写），同时回执 `warnings` 里加一条 `{type:'touches-missing'}` 并落一行 `runtime/remote-writeback-warnings.jsonl` —— 自动轮询不读回执，只 push 不落盘等于无声。
- 幂等：同一 commit 重放逐字段相等（`at` 不刷新）；换了 commit 才覆盖，旧的一笔压进 `prev`。不建 history 数组 —— 没有消费方。
- 台账写失败走既有的 `LEDGER_WRITE_FAILED`：合并已落地，回执给 `merged:true, ledgerWritten:false`，副本保留不拆，进度那笔是 best-effort（写失败不盖掉失败码）。
- 迁移兼容 `TOUCHES_MISSING`（**只提醒，不拒合并**）：老单没有这个字段，只有「已 DONE + 有 mergeCommit + `touches` 缺 + 没记 `touchesWriteFailedAt`」才算漏写。判据闸不回 FAIL —— 老单一律按「无留痕」读，不许因为历史数据把合并判违规。#457 起这条提醒接进 `code_merge action=status` 的回执（结构化 `warnings:[{code,id,hint}]` + 报告里一行 ⚠），`ok`/`code` 与合并判定一个都不动。告警文案用 `lib/trace-touches.js` 的 `TOUCHES_MISSING_HINT`：PR 模式在 #457 之前落地的单没有留痕属预期，不是故障（否则把历史数据说成故障，真漏写就被淹掉）。

## 18. 任务书里的影响面提示（#459）

派单/备单任务书（`lib/watcher-prompt.js` 的 `buildIssuePrompt`）在「涉及文件夹」之后可能多出一节：

```markdown
### 影响面（提示，不是闸）
这是提示，不是闸：漏改不会被这里拦住，真闸在合并测试闸。
- `lib/x.js` ← `lib/a.js`、`lib/b.js`
```

口径与边界：

- **算什么**：只对 `issue.write_scope` 里**静态直写**的 `lib/**/*.js` 求**直接** importer（`lib/module-graph.js` 的 `importersOf`，现算读盘、不落盘、不改图的构建）。含 `*` 的 glob（`lib/**`、`lib/*.js` 这类派生写域）**跳过**：展开成全仓既算不准也写不下。
- **可缺省**：写域里没有 `lib/*.js`、或那一节拼出来是空 → 整节不出现。它**不是**「无影响面」的宣告，只是没有可说的。
- **可截断**：整节最多 15 行、每文件最多列 5 个 importer、总字数 ≤ 600，超出写 `另有 N 个`。三个数是模型阅读预算（这一节是提示，不许挤掉正文），写死在模块里，不做配置项。
- **降级静默**：图建不出来、`importersOf` 抛异常、文件不在图里（`known:false`）→ **不写这一节**，只 `logger.warn` 一行，派单照旧成功。提示不能成为派单的新失败点；把「不知道」写成「没人依赖」正是 G3 那类假绿。
- **不是闸**：不进任何判据、不进 `ok`/`code`、不拦合并。真闸是合并侧的选测/测试闸（§7、#455）。

测试见 `test/dispatch-prompt-impact.test.mjs`（真 git 仓夹具，含「图抛异常仍派单」与截断的反证）。
