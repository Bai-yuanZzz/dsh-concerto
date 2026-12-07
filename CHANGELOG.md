# Changelog

## [Unreleased]

### Fixed
- #136：`normalizeWorkspace`（`lib/studio-workspaces.js`）不再在 win32/darwin 把路径小写化 —— 它同时被当成比较键和存储值，小写落进 `workspaces.json`、面板与回执，于是 `node lib/web-server.js` 自检在 Win32 恒红（`live ordinary cwd must be persisted by sid`，actual 全小写）并靠豁免表长期免检。现在拆成两个函数：`normalizeWorkspace` 只做绝对化/去尾分隔符/resolve、**保留大小写**（存储与展示值）；新增 `workspaceKey` 在其上按平台小写，**只用于比较**（`isAuthorizedWorkspace`、`authorizeWorkspace` 去重、`unauthorizeWorkspace` 匹配、`loadWorkspaces` 保序去重）。`lib/web-server-targeting.js` 的 live/saved cwd 是写盘与回取值、不是比较，保持 `normalizeWorkspace`，这正是此前被小写降级的地方。老 `workspaces.json` 里的小写路径不迁移，比较走 key 即可命中。`test/self-check-allow-fail.json` 删除 `lib/web-server.js` 的 win32 豁免（`entries` 现为空）；`test/self-check-demos.test.mjs` 把平台跳过移到 `spawnSync` 之前，不再在无关平台白跑子进程。`lib/studio-workspaces.js` demo 补两条断言（win/mac 下 `workspaceKey` 大小写不敏感、`normalizeWorkspace` 保留大小写）。
- #135：合并成功回执缺 `mergedTree` —— `mergeWorkspace`（`lib/studio-gates-merge.js`）取合并提交时只 `rev-parse HEAD`，回执从来没有 tree，而 `landMerge` 的可追溯 fallback（`lib/studio-dispatch-land.js`）与 `code_merge` 成功文案（`lib/tools-merge.js`）早就在读这个字段：前者恒只剩分支名；后者的 tree 分支被 `mergeCommit` 优先遮住（`mergeCommit ? 主干提交 : mergedTree ? tree : 分支`），只要 mergeCommit 有值就打印主干提交，tree 那半是死码（「（分支 issue-N）」只在 mergeCommit 也为空时出现）。改为同一次 `git rev-parse HEAD HEAD^{tree}`（argv 数组、不过 shell，`^{tree}` 的 `^` 无需转义）取两个值，tree 只在取到时随回执返回（成功/失败回执形状不变，不进台账——台账只认 mergeCommit）。文案按「tree + 主干提交」并列给出，长期引用仍是主干提交。`test/merged-tree-receipt.test.mjs` 两条真 git 用例（回执 mergedTree == `rev-parse <mergeCommit>^{tree}` 全长 sha 且 mergeCommit 是主干 HEAD；code_merge 文案含 `（tree ` 且不落「（分支」）。
- #134：空壳判定只问盘、不问 git —— `isShellWorkspace`（`lib/studio-gates-merge.js`）原判据依赖 `git ls-files` 输出为空 + `rev-parse --show-toplevel` 向上走到主仓；但副本路径本身就在主仓目录内部（`.coordinate/worktrees/issue-<id>`），残留目录里跑 git 回答的永远是主仓 —— 于是「目录里明明还有一个散落文件」也会被主仓的输出判成空壳，回 `ALREADY_MERGED`，把「还没合」谎报成「已合过」（实证：真仓内部建残留目录放一个文件，旧实现判 true）。改为纯文件系统递归判定：整棵树没有任何文件（含符号链接）才是空壳；目录读不了按「不是空壳」处理，不为探不到的答案新增误拒。`test/shell-workspace-under-parent-repo.test.mjs` 两条真 git 仓用例（真仓内部空目录→true、放一个文件→false、空子目录骨架→true）。

### Changed
- #133：`removeWorktree`（`lib/studio-worktree.js`）补上「`git worktree remove --force` 退出 0 但顶目录还在」这条路径 —— 有进程 cwd 钉在副本内时 git 会删光内容、留下空壳顶目录且退出码为 0，此前判成功直接返回，空壳就留在 `.coordinate/worktrees/issue-<id>`（实证 7 个）。现在 exit=0 后再查现场：目录消失原样 ok；空目录 `rmSync` 补删（reason「顶目录已补删」）；非空回 `ok:false` 带 path，不静默当成功。#130 的非零退出分支保持不动。`test/worktree-cleanup.test.mjs` 加 ④⑤ 两条（stub 让 remove 假成功、磁盘不动）。
- #131：拆分 `lib/index.js`（原 658 行）为三个职责模块 + 装配壳，纯搬家、逻辑零改动；对外 6 个导出名（`apply`/`autoMergeAfterPass`/`withMergeLock`/`name`/`description`/`inject`）逐名不变。
  - 新增 `lib/index-paths.js`：`createPaths(config)` 工厂（`sessionCwd`/`projectsRootDir`/`isWorkDir`/`workDir` 的路径解析原样迁出，唯一闭包变量 `config.projectsRoot` 改工厂参数）。
  - 新增 `lib/index-compaction.js`：`installCompactionWatch({ ctx })` 返回 disposer（原 COMPACTION_NUDGE 压缩提醒 watch 原样迁出）。
  - 新增 `lib/index-child-end.js`：`createChildEnd({ ctx, config, STUDIO_CHILDREN, trackStudioChild, executorFor, makeMemoryFor, autoMergeAfterPass })` 返回 `handleChildEnd`（子会话结算/审校回写/autoMerge 路径原样迁出）。
  - `lib/index.js` 只剩入口常量、`mergeLocks`/`withMergeLock`、`autoMergeAfterPass`(+Locked) 与 `apply` 装配（`const stop = installCompactionWatch({ ctx }); if (typeof ctx.effect === 'function') ctx.effect(() => stop)`、`ctx.on('subagent/end')` 转发）。
  - 边界取舍：原任务书建议 getWatcher getter 破时序环，实测 `loadSessionGithub`/`loadSessionToken` 是 `lib/watcher-session.js` 模块级导出（watcher.js 仅转发），可直接静态 import，无环、无需 getter；`autoMergeAfterPass` 留在 index.js 经 deps 注入避免模块环。
  - 验证：导出面 `apply,autoMergeAfterPass,description,inject,name,withMergeLock` 前后逐名相等；行多重集比对（旧=`git show <merge-base>:lib/index.js`，新=装配壳+三模块，去 import/export/注释后排序比较，一次性脚本已删）剩余 16 处差异全部是装配壳转行（`handleChildEnd→childEnd.handleChildEnd`、effect 包装、工厂签名），无逻辑行丢失；`npm test` 307 通过与基线一致；负向验证：改 `export function createPaths` 名后 npm test 变红（export named 'createPaths' 缺失），已还原。`node lib/index.js` 无自检入口（原文件也没有）。`scripts/constraint-self-allow.json` 无 `lib/index.js` 条目，未动。
- #128：`landMerge`（`lib/studio-dispatch-land.js`）真正按注释承诺的顺序先落 `mergeCommit` 再转 DONE —— 此前它只调 `settleIssue`，从不写 `mergeCommit`，自动合并后台账丢合并提交号（#127 实证：主干有 `merge issue-127` 但台账 `mergeCommit:""`），之后 `code_merge` 对已合并单回 `NO_WORKSPACE` 却不说「已合并」。现在 `landMerge` 接收调用方回执的 `mergeCommit`（选「调用方传」方案：`mergeWorkspace` 在 `lib/studio-gates-merge.js` 刚 `rev-parse` 过，重算等于第二个真相源），`lib/index.js` 与 `lib/tools-merge.js` 两个调用方补传 `res.mergeCommit`（缺时退化 `mergedTree`/`branch` 走 `appendProgress` 留痕，不写空串）；`mergeWorkspace` 对 DONE/mergeCommit 在册且无副本的单，`NO_WORKSPACE` 的 `reason` 明说「该单其实已合并（主干提交 xxxxxxx）」而不是空白。新增 `test/land-merge-commit.test.mjs`（真 git 时序四断言：DONE、sha 可 `git cat-file`、副本已拆、重复合并回执指向已合并）。
- #127：`foldersFromMarker` 剥包裹符的字符类补上 `(` 与全角 `（）`（注释声明含圆括号但此前只剥了 `)`），`folders: \`lib\` [test] (docs)` 现产出 `["lib","test","docs"]` 而非 `["lib","test","(docs"]`；`test/infer-folders.test.mjs` 新增逐种包裹符循环断言。
- #121：`lib/studio-dispatch-run.js` 的 `dispatchIssue`（336 非空行）按阶段拆成私有子函数，`dispatchIssue` 对外签名与导出位置不变、返回值与台账写入顺序一字不改。
  - 新增 `lib/studio-dispatch-prepare.js`（166 行：`forgeOutgoing`/`resolveIssueFields`/`checkTriage`/`resolveExecutor`/`checkCaps`）、`lib/studio-dispatch-send.js`（178 行：`sendExisting`/`withMemory`/`startNew`/`recordLedger`）；`lib/studio-dispatch-run.js` 降到 189 行（`dispatchIssue:41-160` 恰好 120 行只留编排，`decidePlan` 承接追回判定）。
  - 无 `ctx` 对象穿参，每个子函数只收它需要的值；`lib/studio-dispatch.js` barrel 结构注释对齐七文件，六个文件补末行换行。所有消费方（`lib/index.js`、`lib/tools-studio-dispatch.js`、`lib/watcher-poll.js`）仍走 barrel，无一处改指内部模块。
  - 验证：导出面 54 名前后逐名相等；行多重集 old 289 / new 348，only-old 仅 10 行且全是闭包搬移与变量形态（无分支条件/错误码/文案）；`npm test` 244 通过。
- #122：`lib/web-server.js`（583 行）按职责拆成 barrel + 四个职责模块，纯搬家、零逻辑改动；对外 8 个导出名逐名不变。
  - 新增 `lib/web-server-targeting.js`（150 行：`repoWorkspaceDir` / `resolveAuthorizedRepoDir` / `githubConfigPatch` / `collectRepos` / `sessionCwdsFile` / `resolveGithubAuthRoot` / `clearSessionAndLegacyToken` 与内部 `repoPathKey`/`authorizedRepos`/`repoDesc`/`appendPanelLog`）；`lib/web-server-intake.js`（69 行：`installIntakeRoute`）；`lib/web-server-panel.js`（167 行：`installPanelRoutes`，页面与 state 两条 GET）；`lib/web-server-actions.js`（178 行：`createActionHandler`，POST 动作分发）。每个新文件 ≤300 行。
  - `lib/web-server.js` 只剩 `export … from './web-server-targeting.js'` 簿记、`installWebServer`（按序调两个 install 函数）与尾部 `demo()`（触发条件 `node lib/web-server.js` 不变）。
  - 验证：同一份假 Host 起真 http，分别装载拆分前（`git archive HEAD lib`）与拆分后的 lib，比对路由表、导出名、GET 页面 / GET state / POST 动作 / 未知 op 的响应 —— 归一化临时目录名与每次启动随机生成的 panelToken 后逐字相同；`npm test` 244 通过。
- #118：`lib/studio-pr.js`（527 行）按职责拆成 barrel + 两个职责模块 + 自检文件，纯搬家、零逻辑改动；对外 9 个导出名逐名不变。
  - 新增 `lib/studio-pr-create.js`（174 行）：`DEFAULT_BASE`/`PR_BRANCH_PREFIX`、`resolvePrDir`/`parsePorcelain`/`persistPrIdentity`/`clearCleanedWorkspace`、PR 正文规范化（`withGithubCloses`）与 `createPr`；`lib/studio-pr-gh.js`（82 行）：`tail`/`ghAuthStatus`/`prIdentity`/`matchingPr`/`listHeadPrs`/`isOldAttempt`/`parsePrUrl`/`readCreatedPr`，只被 create 单向依赖。
  - `lib/studio-pr-demo.js`（281 行）：尾端自检整段原样搬出，由 barrel 在 `node lib/studio-pr.js` 时动态引入，触发条件与拆分前一致。`lib/studio-pr.js` 只剩 29 行 import/export 簿记。
  - `gh`/`git` 调用保持原样的 argv 数组与引号形态（`shell-template-injection`、sink 实参两条判据盯着这些行）；`scripts/constraint-self-allow.json` 无指向 `studio-pr.js` 的行号条目，未动。
  - 偏离任务书建议切法：`linkRemote`/`autoMerge` 不在本文件内（在 `lib/tools-studio-pr.js`），未造空模块，按真实职责切 create/gh。
- #117：`lib/studio-review.js`（566 行）按职责拆成 barrel + 四个职责模块，纯搬家、零逻辑改动；对外 24 个导出名逐名不变（`Object.keys(await import(...))` 新旧完全相等）。
  - 新增 `lib/studio-review-identity.js`：`REVIEW_VERDICTS`/`REVIEWER_ROLES`/`META_ROLES`/`isMetaRole`/`reviewIdentityOf`/`AUDIT_VERDICTS`/`AUDITOR_ROLES`/`auditIdentityOf`/`approvalIdentityOf`；`lib/studio-review-parse.js`：`parseVerdict`/`normalizeReview`/`normalizeAudit`/`REPORT_MAX`（`trimReport` 改为模块内导出供 bounce 复用，不进公共面）；`lib/studio-review-bounce.js`：`resolveReviewerOutcome`/`MAX_REVIEW_BOUNCES`/`shouldBounceReview`/`buildReviewPrompt`/`buildAuditPrompt`/`buildBouncePrompt`/`auditCriteria`；`lib/studio-review-record.js`：`recordReview`/`recordAudit`/`reportShas`/`unverifiedShas`。每个新文件 ≤300 行（bounce 249 行为最大）。
  - 依赖单向：record/bounce → parse → identity，barrel 只做重导出，无环。
  - 偏离建议切法的一处：`resolveReviewerOutcome` 依赖 parse 的 `trimReport`，故 `trimReport` 在 parse 侧由私有改为导出（内部符号，不新增公共导出）；其余按建议切分。
  - `scripts/constraint-self-allow.json`：两条 `lib/studio-review.js:205/290` 白名单条目（`buildAuditPrompt`/`buildReviewPrompt` 的 `git -C "${dir}"`）重指到 `lib/studio-review-bounce.js:72/157`。
- #116：`lib/studio-knowledge.js`（707 行）按职责拆成 barrel + 四个职责模块，纯搬家、零逻辑改动；对外 26 个导出名逐名不变。
  - 新增 `lib/studio-knowledge-base.js`：落盘位置/阈值常量 + `materializeKnowledge`；`lib/studio-knowledge-blame.js`：归因闭集与信号查表；`lib/studio-knowledge-store.js`：读写基元（坏 JSON 降级、tmp+rename、进程内串行队列）、条目归一与 `addKnowledge`/`bumpUsed`；`lib/studio-knowledge-audit.js`：`listKnowledge`/`archiveStale`/`auditKnowledge`/`promotionCandidates` 与 `recurrenceOf`/`PROMOTE_MIN`。每个新文件 ≤300 行。
  - `lib/studio-knowledge.js` 只剩 `export` 簿记与尾部自跑 demo（触发条件 `node lib/studio-knowledge.js` 不变）。
  - 边界取舍：`listKnowledge`、`recurrenceOf`、`PROMOTE_MIN` 同放 audit 侧，避免 store ↔ audit 循环导入；store 向 audit 单向导出 5 个内部 helper（`normalizeTags`/`normalizeRepo`/`intersects`/`writeStore`/`withWriteLock`），不进 barrel 公共面。

### Fixed
- #130：空壳副本的根源实锤并堵住 —— 子进程 cwd 钉在副本里（或句柄占用）时，`git worktree remove --force` 会把内容删光、根目录留在原地退 255（stderr: `failed to delete ... Permission denied`），`removeWorktree` 非零退出只回 `{ok:false}` 不清残留，目录就地成空壳（#123/#126/#128 的 MODULE_NOT_FOUND 现场均来自这条路径；#129 的 `isShellWorkspace` 是下游兜底，不是根源）。
  - `lib/studio-worktree.js` `removeWorktree`：remove 非零退出后先 `rmSync(worktree,{recursive:true,force:true})` 清残留；清掉则 `git worktree prune` 掉死记录（与 already-gone 路径一致）并回 `ok:true`、reason 注明「手动清掉」；清不掉（占用仍在）回 `ok:false` 且带 `path` 字段与含路径的 reason，不谎报成功。
  - `lib/studio-dispatch-land.js` `landMerge`：`cleanupWorkspace` 返回 `ok:false`（含 `WORKTREE_DIRTY`/`WORKTREE_UNMERGED`/残留清不掉）时 `appendProgress` 落「副本清理失败，路径仍存在，留作人工现场」，不再静默吞掉 resolved 值；状态照常 DONE（合并已发生，不因清理失败回退）。
  - `test/worktree-cleanup.test.mjs` 三条真 git + 真子进程占用：①占用退出后残留被清、分支删掉、worktree 记录 prune；②占用仍在时 `ok:false` 带 path；③`landMerge` 对 ok:false 落进度留痕。负向验证：注释掉 `rmSync` 行，①确实变红。`npm test` 307 全绿（基线 304）。
- #129：已合并单的残留空壳副本再走 `code_merge` 会报假的 `TEST_FAILED` —— `cleanupWorkspace` 把 worktree 从 git 摘掉后目录可能留在原地，合并闸看到路径存在就在空壳里跑 `npm test`，满屏 `MODULE_NOT_FOUND`，把「其实早就合完了」误报成测试失败（#123、#126 各踩一次）。
  - `lib/studio-gates-merge.js`：`mergeWorkspace` 在漂移/审校/判据/测试任何闸之前先判「已经合过了」——台账 `mergeCommit` 非空且 `status=DONE` → `ALREADY_MERGED`（带 mergeCommit 与合并时间，且排在两处 `NO_WORKSPACE` 之前，副本目录被删也先说已合并）；否则副本目录是空壳（`readdir` 无条目，或 `git ls-files` 无输出且 `rev-parse --show-toplevel` 不是它自己 —— 后者避免把「真实副本但零受控文件」误判成空壳）→ 同样 `ALREADY_MERGED`，reason 带副本路径并提示重建副本/开回归单。没有合并证据的单目录不存在仍是 `NO_WORKSPACE`，语义未改。
  - `lib/tools-merge.js`：`mergeStatus` 对已合并单第一行直接写「已合并（主干 `<sha8>`），无需再合」，不再提示「直接 action=merge」；`code_merge` 收到 `ALREADY_MERGED` 时回 `ok:true` 并原样转述原因，不再落进「合并未完成（UNKNOWN）」的兜底文案。
  - `test/merge-already-merged.test.mjs`：临时真 git 仓里跑完 `mergeWorkspace` + `landMerge` 使其实打实 DONE，复现 #126 的「指针还在 + 目录空壳」现场后再次合并 —— 断言 `ALREADY_MERGED`、mergeCommit 不变、`git rev-list --count HEAD` 不变；另一例造无合并记录的空壳副本断言同样回 `ALREADY_MERGED`，删掉目录仍回 `NO_WORKSPACE`。
- #126：自检闸收尾 —— `lib/studio-memory-index.js` demo 断言用字面量 `sessions/s2/` 匹配 `e.path`，但记忆正文实际在 `memoryDirOf` 产出的 `.coordinate/directors/<sid>/` 下，三条断言恒真/恒假等于没测。改用 `memoryDirOf(ws,'s2')` 求相对路径前缀；负向验证：注释掉 `canSee` 的 `kind==='all'` 分支后 `kind=all` 断言确实变红，恢复后复绿。
  - `test/self-check-allow-fail.json`：删掉 `lib/studio-memory-index.js` 误判豁免；结构改为 `{_note, entries}`，`lib/web-server.js` 条目加 `"platform":"win32"`。
  - `test/self-check-demos.test.mjs`：按 `process.platform` 过滤平台条件豁免（不匹配 = 跳过，匹配却变绿 = 仍 fail）；注释不再声称「用文件收输出」，改为实话说明走默认管道。
- #120：`data-migration` 判据改看内容不看文件名 —— 纯 JS 模块名里带 `schema`（`lib/*-schema.js`）不再被当成改数据结构。
  - `lib/constraint-defs-core.js`：删掉 `/schema/i` 路径匹配，改扫 `ctx.diff.addedAt` 的新增行，只认 DDL 语句（`CREATE` / `ALTER` / `DROP` / `TRUNCATE` 加 `TABLE`、`CREATE [UNIQUE] INDEX`、`ADD` / `DROP` / `ALTER` 加 `COLUMN`，大小写不敏感）；左边界要求语句从行首、引号、反引号、分号或括号起，散文里提到这些词不命中。路径只剩排除项（`*.md`、`test/**`）。写域内降 WARN 与 `INPUT_SENSITIVE` → `APPROVING` 的语义不变。
  - 覆盖论证：旧 `/schema/i` 实际能命中的三类输入逐个对账 —— 纯 JS（改名即可绕过，改后不命中，正是本单要灭的误报）、`db/schema.sql` 与 `migrations/*.sql`（内容必含 DDL，仍命中）、其余带 schema 字样的文件名（本来就不是迁移）。没有「旧判据能挡、新判据挡不住」的输入。
  - `test/constraint-data-migration.test.mjs`：四例真 git 仓跑 `checkDiff` —— ① `lib/foo-schema.js` 不命中；② `db/schema.sql` + `migrations/001_init.sql` 命中且行号指向 DDL 行；③ `ALTER` / `TRUNCATE` 变体与 `` db.exec(`DROP TABLE …`) `` 命中，`UPDATE` 语句、散文提及、注释、`.md`、`test/**` 不命中；④ 改名回 `-schema.js` 仍不命中。
  - 文档：`docs/scheduling-architecture.md` 附录 A 该条改为「新增行出现 DDL 语句」，与实现一致。
- #123：`code_op submit` 备单后 `code_op dispatch id=N` 不带 body 被误判 `BODY_NO_PLAN` —— dispatch 把「本次参数包」当成了完整记录。
  - `lib/tools-studio-dispatch.js`：`normalizeIssue` 之前先按 `args.id` 从台账取既有行当底（`loadIssues`，仓库目录按 `resolveIssueDir` 优先、工作区根兜底），`args` 只覆盖显式传入（非 `undefined`/非 `null`）的字段；范围覆盖 `normalizeIssue` 认识的全部字段（`title/body/repo/folders/write_scope/declaredDeletes/caps/tags/progress/status`），以后新增字段自动受益。读台账失败不当硬错误；兜不到时底为空、`body` 仍空，`BODY_NO_PLAN` 照拦（不 fail-open）。
  - `status`：`dispatchIssue` 不按 `issue.status` 决定能不能派，只写 `RUNNING`，所以兜底 `status` 不影响派单分支（无「必须 READY 才允许派」的判定）。
  - `test/plan-section.test.mjs`：新增三条用例 —— ①只传 `id` → 不拒且任务书用台账正文/title；②显式传新 `body` → 用新的，台账不回盖；③台账无该 id + 只传 `id` → 仍 `BODY_NO_PLAN`。
- #110：搬家豁免按空白归一化比对 —— 函数搬去别的缩进层级不再被 `shell-template-injection` 误报 FAIL。
  - `lib/constraint-shell-scan.js`：`baseLinesOf` 收 `-` 行与 `constraint-defs-injection.js` 比对新增行都改用 `normLine`（`line.replace(/\s+/g, ' ').trim()`），缩进/排版空白变化不影响豁免；行文本内容改一个字符仍不算搬家，豁免范围没有扩大。判据语义（sink/消毒器/gate: safe）与导出名不变（`normLine` 为新增导出）。
  - `test/constraints-injection.test.mjs`：新增两条 #110 用例 —— 同一行文本不同缩进（旧文件删+新文件加）→ 不命中；缩进不同但换变量名 → 仍 FAIL。
- #104：派审校/审计不再把调用方的提示 body 写进台账 —— 台账里的计划原文（#100 的兜底来源）不再被一句「重点看 X」整条覆盖。
  - `lib/studio-dispatch.js`：落账时 `title`/`body` 只由 worker 写（沿用「非空才写」）；reviewer/auditor 是元角色，它们的「任务」是审这堆 commit，调用方传的正文只用于本次提示，不落账（没有「审校改写单子」的正当场景，也不开 `forceBody` 之类开关）。
  - `test/dispatch-ledger-body.test.mjs`：已有计划原文的台账 → 派 `role=reviewer` 且带 `body:"重点看 X"` → 台账 `body`/`title` 不变、任务书里的计划段仍是原文；`role=auditor` 同样不写；worker 带正文照旧更新台账（非回归）。
- #100：审校任务书的计划段改从台账取 —— `code_op dispatch id=N role=reviewer` 不带 body 时「偏离判定」不再空转。
  - `lib/studio-review.js`：`buildReviewPrompt` 的计划段优先取调用方传入的 body，取不到时经新增的 `ledgerBodyOf(dir, id)`（复用 `loadIssues`，不新造读盘函数；异常返回空串）从台账 `issue.body` 再取一次；两处都读不到则退回现状（任务书无计划原文，不炸、不冒充「无偏离」）。最常用派单方式（不带 body）此前 `args.body` 恒为空，审校任务书永远没有计划可对照。
  - `lib/studio-intake.js`：`planSectionOf` 扫描时跳过代码围栏（``` 与 ~~~，配对闭合才出围栏；反引号 info string 含反引号不算开栏；闭合需同字符、长度 ≥ 开栏）——围栏内的 `## 怎么做` 是示例不是施工单标题，围栏内的 `##` 标题也不再截断计划段。其余边界不动（`##验收` 在 CommonMark 本就不是标题，不为其加规则）。
  - `test/plan-section.test.mjs`：reviewer 分支断言从「靠 harness 未注入 `resolveIssueDir` 抛错」改为注入桩真跑通（断言越过 `BODY_NO_PLAN` 闸、走到后段的「没有可用执行器」）；新增回归用例「dispatch id=N role=reviewer 不带 body：审校任务书仍含台账里的计划原文」（临时 git 仓 + fake executor 捕获任务书正文）。

### Added
- #102：判据 `gate-engine-no-static-import` 补反引号（模板字面量）形态，`import` 与 `require` 同口径。
  - `lib/studio-constraints.js`：`STATIC_IMPORT` 动态分支的引号字符类并入反引号（`['"\`]`），`import(…)` / `require(…)` 共用一套前缀；反引号带插值时模块名运行时才拼得出、字面量里没有引擎名，故以反引号开头的调用一律命中、不解析插值目标（fail-closed）。`from` 之后按语法只能是字符串字面量（`from \`…\`` 不合法），该分支保持只认引号。`when`/`check` 文案同步。
  - `test/constraints-injection.test.mjs`：`ENGINE_IMPORTS` 增四例（`import` 反引号、`require` 反引号、两者各带插值），两个引擎文件各 FAIL；另加一例反引号形态 + `gate: safe` 仍放行。
  - 动机：#98 的四种前缀都要求引擎名字面量带引号，反引号一换就能整行绕过去 —— 而这正是该判据最该拦的形态。
- #101：出厂规则身份快照 + 删除侧按身份记账。
  - `test/factory-rules-snapshot.test.mjs`：10 条出厂规则的 `id → 规范化正文` 硬编码快照，逐字段 `assert.equal` 比较；改 id、改正文、增删条目都必须显式更新快照（文件头写了更新流程与「已装用户旧措辞」的判断）。
  - `lib/studio-rules.js`：`removeRule` 记 `disabledFactoryRules` 的条件从 `source==='factory'` 改为「有 `factoryId` 就记 id」——迁移层给同文 `source:'chat'` 规则补盖过身份，按 source 判会漏记、删了又复活。已知上限：`source:'factory'` 但无 `factoryId` 的老数据（#95 时代正文被改写过）无法归因，删除后不记账、下次启动出厂正文会被补回；`factoryId` 非字符串的坏数据（外部工具手改 `rules.json`，如 `123`）走 `String(...).trim()` 类型收敛记成键，不会抛 `TypeError` —— 原先的文本回退只对字符串 `factoryId` 不可达，坏数据正是它会走到的路径；这不是回归，旧代码记的改写文本同样不等于出厂原文；不做数据迁移。
- #95：出厂内置规则 —— `assets/default-rules.json` 随包带插件自身用法约束，首启只补缺、删过的不复活。
  - `assets/default-rules.json`：10 条跨仓库成立的用法纪律（堵机制不堵症状 / 路径先 resolve+normalize / 证据日志入参压平 / 改共享函数逐字段对照 / shell 插值先锚定 / 闸改动走真实进程验证 / 删文件扫死命令 / 报告落盘 / 经验声明归宿 / 查表先 grep 写入方），每条 `{text,tags,scope}`、≤200 字。
  - `lib/studio-factory-rules.js`：`loadFactoryRules()`（坏文件返回空数组，不炸启动）+ `ensureFactoryRules(wsRoot,{disabled,file})`（按归一化文本键只补缺，已有条目不动 tags/scope/顺序；`disabledFactoryRules` 里的键跳过；新增条目 `source:"factory"`、`createdBy:"factory"`；满 `MAX_RULES` 停止）。
  - `lib/watcher.js`：`ensureStudio`（打开面板/派单/写规则/开监听/绑仓库的幂等入口）在 `ensureWorkspaceDir` 后调 `ensureFactoryRules`，补入时 `logger.info` + `console.log`「补入 N 条出厂规则（M 条已存在、K 条已被禁用）」。
  - `lib/studio-rules.js`：`loadRules` 改为保留文档其它字段（否则任何一次 `addRule` 回写都会抹掉 `disabledFactoryRules`，删过的规则复活）；`removeRule` 把删掉的 `source:"factory"` 条目按归一化文本记进 `disabledFactoryRules`（上限 500）；导出 `writeJsonAtomic` / `dedupeKey` 供迁移层复用。
  - `lib/index.js`：`config.disableFactoryRules`（默认 false）= 完全不迁移的总开关。
  - `package.json`：`files` 加 `assets`（`npm pack --dry-run` 实测含 `assets/default-rules.json`）。
  - 出厂规则**不是**自动规则（`source:"factory"` ≠ `lesson:` 前缀）：`rulesSectionText` 的 2000 字预算只裁自动规则，出厂条目永不被裁。
  - `test/factory-rules.test.mjs` 七例：文件合规且含三条必收 / 打包清单含 assets / 空工作区补全 / 只补缺且用户字段不动 / 删过不复活 / 开关全关 / 升级只补新增。
- #91：删掉 demo 自检文件，自检迁进 `npm test`。
  - 删除 `scripts/demo-dispatch.mjs`（1219 行，#89 外迁出来的那块）与 `lib/studio-dispatch.js` 尾部 `process.argv[1]` 自跑提示块 —— 一个引擎把功能模块和 demo 全塞一起（用户 m45853 称「屎山代码」）这件事，从「有 demo 文件」阶段彻底清掉。
  - 新增 `test/e2e-lifecycle.test.mjs`：真建仓 → 真提交 → 真合并的全生命周期，跑真 git、3 秒级、无 skip。它是 demo 的唯一替代品：demo 被删后测试就是唯一的行为回归网。
  - `README.md` 的「每个 `studio-*.js` 自带 demo」改成「回归网是 `npm test`」。
  - 未覆盖清单（demo 有、测试暂无）已随报告交回：`decideDispatch` 决策矩阵、`TOO_MANY_GROUPS`/`REPO_QUEUED`、triage 拒派、`GIT_INIT_PROPOSE`、semanticRoute、durable catalog、结算钩子写知识库。它们不属本单（本单只做搬迁），另开单补。
- #90：`shell-template-injection` 加搬家豁免 —— 本 diff 里删掉的行搬到别处不算本单新引入。
  - `lib/studio-constraints.js`：新增 `baseLinesOf(ctx)`（每个 ctx 只构建一次，把 `ctx.diff.removed` 的 `-` 行 trim 后收成 `Set`）；判据对每个新增行先 `baseLines.has(a.text.trim())` → 命中即跳过。豁免只认「本 diff 的 `-` 行」而非「基线任一文件的全部行」：后者会让源文件任意一次无关改动成为「所有裸插值行可被复制到新上下文」的通行证（#90 审校实测）。语义是「只拦新引入的模板注入」，不是白名单；改了任何一个字符（变量名/参数）就不再豁免。
  - 重命名天然覆盖：整文件 100% 重命名不产生 `+` 行，无需豁免；重命名 + 拆出片段时被拆走的行在 hunk 里有对应 `-` 行。审校称「rename 后复制进新文件仍 FAIL」是 bug——那是真新增的复制，按设计就该拦，遂以正例入库。
  - 背景：#89 把 `lib/studio-dispatch.js` 拆成 6 个文件，既有 `runCommand(...)` 搬家后成了新增行，18 条被判 FAIL，逼着逐行补 `// gate: safe`——那是给误报打补丁，拆分/重命名/调文件边界会被永久锁死。
  - 测试 `test/constraints-injection.test.mjs` 新增九条（A→B 搬家 PASS / 同形状新行仍 FAIL / 全新注入 FAIL / 改一个变量名不豁免 / 复制到新上下文仍 FAIL / 重命名+拆片段 PASS / 纯 rename 0 命中 / rename+复制仍 FAIL / 空基线口径不变）。
  - 文档：`docs/scheduling-architecture.md` 附录 A 该条补「搬家豁免」。
- #89：拆分 `lib/studio-dispatch.js`（3378 行 → barrel 833 行 + 五个职责模块），**纯搬家、逻辑零改动**。
  - `scripts/demo-dispatch.mjs`：整块 demo 自检（1190 行）从 lib 外迁；import 改从 `../lib/*` 取，`node scripts/demo-dispatch.mjs` 仍是 `demo OK`。lib 里只留一行指向它的注释。
  - 新模块：`lib/studio-review.js`（审校/审计：身份、结论归一、任务书、回写、报告 sha 核验）、`lib/studio-worktree.js`（副本生命周期与「干净 ≠ 可拆」闸）、`lib/studio-gates-npm.js`（npm 系测试闸）、`lib/studio-gates-merge.js`（合并六道闸与落地）、`lib/studio-ids.js`（`normalizeIssueId` / `mintChildId` 公共叶子）。
  - `lib/studio-dispatch.js` 保留派单核心（decideDispatch / dispatchIssue / bindExisting / prepareIssue / landMerge / settleIssue / buildOnMain / pendingMerges…）并作为 **barrel 重导出**全部原有名字 —— index.js / tools.js / runtime.js / watcher.js / heartbeat / 测试的 import 一行都不用改，对外导出面逐名核对后与拆分前完全一致（`trimReport` / `branchTraceOf` / `NPM_FAMILY` / `shellSegments` / `runLifecycle` / `mintChildId` / `seq` 仍不导出）。
  - `lib/runner.js`：曾新增 `gitIn(dir, ...args)`（`git --no-optional-locks -C "<dir>" <args>`，统一 30s 超时），后在 `61fcc26` 整体 revert。理由：全仓真调用仅 1 处（`mergeWorkspace` 那处内联写法），去重净收益一行，却换来新 sink、白名单条目与多余导出，纯负收益。
  - `scripts/constraint-self-allow.json`：白名单条目按搬家后的新路径/行号逐条重指（`lib/studio-review.js:205/276`、`lib/studio-worktree.js:133/134/143/166/228/233/255/261/281/387/392/394`、`lib/studio-gates-merge.js:329/341`），去掉随 `gitIn` revert 而消失的那条 `lib/runner.js` 条目（该函数已于 `61fcc26` 回退，现场白名单里对应的是 `lib/studio-gates-merge.js` 的取 HEAD 读查询）。自检规则本身没动。
  - 验证：`npm test` 149/149 通过（self-check + node --test 全绿）、`npm run smoke` exit 0、`node lib/studio-dispatch.js` 与 `node scripts/demo-dispatch.mjs` 均可跑（后者打印 `studio-dispatch: demo OK`）。

- #88：不允许拆掉「干净但仍有未合并提交」的副本；分支已消失时不静默开空副本。
  - `lib/studio-dispatch.js`：新增导出 `unmergedCount(dir, issueId, runCommand)` —— `git rev-list --count "main..issue-<id>"`（没有 main 试 master，探不到/非数字返 `null` 表示判不了）。
  - `cleanupWorkspace`：dirty 闸之后、`removeWorktree` 之前加未合并闸，`unmerged > 0 && !force` → `{ok:false, code:'WORKTREE_UNMERGED'}`，目录与分支都不动；`null` 保持原行为。
  - `removeWorktree({ force })`：删分支前自己再数一遍，`unmerged > 0 && !force` 时只拆目录、保留分支并返回 `branchKept:'issue-<id>'`。`cleanupWorkspace` 把自己的 force 传下去，显式丢弃（`cancel removeCopy=true`）不再被这层挡住。
  - `ensureWorktree`：`hasBranch === false` 时先探台账 `progress`/`report`/`review`/`audit`（再退 `git reflog show`），有痕迹返 `WORKTREE_BRANCH_GONE` 并给找回命令，不再 `add -b` 开一个空副本让审校审空 diff。
  - `lib/index.js`：派单失败的清理把 `WORKTREE_UNMERGED` 的说明并进 `issue.error`，点明「成果还在 `issue-<id>` 分支上」。
  - 测试 `test/worktree-preserve.test.mjs` 五条（拒拆保留分支与目录 / `force` 才丢 / `removeWorktree` 留分支回报 / 分支不见了拒重建 / 全新单照旧 `add -b`），另加一条「`unmergedCount` 判不了时保持旧行为」。
  - 文档：`docs/scheduling-architecture.md` §L4 补「干净 ≠ 可拆」与找回路径。
- #86：审校 PASS 后自动合并（人只在闸失败时介入）。
  - `lib/studio-dispatch.js`：新增 `landMerge`（合并善后五步：settleIssue → cleanupWorkspace → cleanupReviewScratch → buildOnMain → forceHeartbeat）与 `cleanupAfterPr`，`buildOnMain` 一并从 `tools.js` 搬来；`cleanupWorkspace`/PR 路径的删除腿收成同一份，谁都不用再抄一遍。
  - `lib/index.js`：`autoMergeAfterPass` 在 reviewer PASS 结算后自动调 `mergeWorkspace`（`agent: null`，自动路径拿不到放行身份）→ 成功走 `landMerge` 并记一条进度；`APPROVAL_REQUIRED` 不重试 approve，`reviewNote` 指向 `approve=true` 人工放行；其余失败把 `code` 与首行原因写进 `reviewNote`。`config.autoMerge`（默认开）可整段关掉。
  - `test/auto-merge.test.mjs` 五例：真合并转 DONE 并拆副本 / APPROVAL_REQUIRED 不自动放行 / USER_DRIFT 写 reviewNote 不静默 / `autoMerge:false` 不合并 / `tools.js` 不再自己拆副本。
  - 返工（审校 FAIL 六条）：① `autoMergeAfterPass` 整段进按 `.coordinate` 根的**进程内串行队列**（`withMergeLock`，多进程不管）——两单同时收尾不再并发跑 `git merge` 撞 `index.lock` 被误判 `MERGE_CONFLICT`；② **审计让位**：单子标 `auditRequired` 或 auditor 会话在飞时不自动合并，停在 REVIEW 等 `AUDIT_FAILED` 否决权保留（`docs/collaboration.md` 明写：审计必须与审校并行派）；③ `landMerge` 的成功 note / 失败信息进 `progress`，且 build 后 `lib/web-dist` 有产出时自动 `git add` + commit（`chore(web-dist): rebuild after issue-<id>`），主干不再留脏、下一次合并不再莫名 `USER_DRIFT`；④ 自动合并失败改为**拼接** reviewNote（保留 recordReview 的绑定说明），不再整字段覆盖；⑤ 用例⑤ 换成行为断言（spy runCommand：善后各步一次、web-dist 自动入库一次），并新增 ⑥ `auditRequired` 让位、⑦ `withMergeLock` 串行化两例。
- #87：约束反推 —— 读台账里所有 `review.report` / `audit.report`，把每条发现归一成一句可核对的话，去重计数后输出候选约束清单。
  - `scripts/derive-constraints.mjs`：`extractFindings`（认列表项 / 表格行 / 加粗三种形态，抽不到整行跳过）、`normalizeConstraint`（抹路径行号、sha、单号、长反引号，压到 ≤60 字符，`key` 小写去重）、`deriveConstraints`（按单去重计入 `evidence`，count 降序再 high 降序）。CLI 默认写 `.coordinate/constraints-candidates.json`，打印 `候选 N 条（来自 M 单 / K 条发现）` + count≥2 前 10 条。
  - `package.json`：新增 `derive:constraints` 脚本。
  - 不做：不写 `rules.json`、不生成判据、不吃 `progress[]`、不跨仓聚合——同义合并与轻重判断留给人（`code_op rule add`）。
  - `test/derive-constraints.test.mjs` 七例：三形态抽取 / 不同行号同 key / count 排序 / 抽不到不报错 / 无 report 不崩 / 归一化 / 截断。
- #76：被审对象绑定 + 契约键差告警。
  - `lib/studio-dispatch.js`：派审校/审计时把 `pendingCommit.sha` 记进台账 `reviewBindSha`（机制级：闸已经在派单前把副本提交干净，这个 sha 就是审校者看到的那一版）。`recordReview` 读台账时若 `reviewBindSha` 与副本现 HEAD 相等 → 绑它；不等（实现者审校期间又提交）→ 照旧绑现 HEAD，并在返回里带 `note` 写明「本次 PASS 绑的是新 HEAD」。合并闸的 `REVIEW_STALE` 逻辑不变。
  - `buildReviewPrompt`：去掉「`git diff HEAD`（还没提交的改动）」一行（派审前副本已提交干净，恒为空），换成 `git show --stat HEAD` —— 审校者要看的就是这份提交。
  - `lib/studio-constraints.js`：新增内置判据 `contract-key-added`（WARN，第 13 条）。合并 diff 里 `.json/.yml/.yaml` 出现**基线没有的键**时告警「是新增功能还是改了契约」；基线已有的键（改值、挪位置）不问，新建/删除整个文件不问。`WARN` 不拒合并，随回执附上。实现放在判据框架而非 `mergeWorkspace` 内联：`checkDiff` 已经收集了 added/removed 行与基线文件内容，内联要重做一遍 diff 解析。已知边界：正则启发式（`^\s*["']?key["']?\s*:`），不做 AST/YAML 解析，键在嵌套层级间移动可能漏判。
  - `test/key-diff.test.mjs` 三例（新增键 WARN / 旧键不 WARN / 声明删除不 WARN）；`test/review-object.test.mjs` 新增 ④a④b 两例钉住绑定路径，并修掉第 101 行硬编码 `\r\n` 的断言（改成与同文件其它断言一致的归一）。
- 审校结论绑定 commit（`review.sha`）+ 只读能力从硬闸降为软着陆（用户「方案 B + sha 绑定」）。
  - `lib/studio-dispatch.js`：新增 `worktreeState(worktree)` → `{sha, clean, dirty[]}`（`git --no-optional-locks rev-parse HEAD` + `git status --porcelain -uall`，非 git/不存在返 `null`）。`recordReview` **自己**去副本现读 HEAD 落 `review.sha`，不采信调用方传的值；审校时副本有未提交改动再记 `review.clean:false`。
  - 合并闸新增 `REVIEW_STALE`（排在 `REVIEW_REQUIRED` 之后、`AUDIT_FAILED` 之前）：副本 HEAD 与 `review.sha` 不符（审后又提交），或「审校时干净、现在有未提交改动」（合并前会 `git add -A && commit`，脏内容会绕过审校进主干）即拒，文案给重审与 `skipReview` 两条路。没有 `review.sha` 的旧台账按 legacy 放行并提示，不拒。
  - 能力校验分两档：**硬**=`issue.caps` 显式声明项（缺即 `CAPS_MISSING`，不建副本不起会话）；**软**=`softCapsFor(role)` 的只读隐含 `sandbox`（缺了照派，回执与任务书顶部注明「本会话没被只读钉住、结论绑 sha」）。原因：CLI 执行器永远钉不住只读，硬拦等于宣告那条路上永远没有审校，只能 `skipReview`——比软着陆更糟。真正的保证改由 sha 绑定承担（沙箱管「不许改」，sha 管「改了也没用」，后者覆盖所有执行器）。
- S6：信件层 + 信使角色卡 + 派单前能力校验。
  - `lib/studio-letters.js`：工作区级信箱 `<root>/.coordinate/letters/letters.jsonl`，一行一封，**只追加**。`sendLetter` / `readLetters`（倒序，可按 `to`/`since` 滤，坏行跳过计 `bad`）/ `replyLetter`（追加 `re:原id` 的回信；原信 `state=replied` 由读路径派生，不再读-改-写整文件，因此不吞并发来信、不删坏行；找不到原信回 `LETTER_NOT_FOUND`）。`lettersRoot()` 把信箱钉在主工作区：子会话在 `.coordinate/worktrees/issue-N` 里投信也落到主仓信箱，副本清掉信还在。正文去首尾空行、超 4000 字符按码点截断；IO 失败返回 `{ok:false,code,reason}` 不抛。
  - `lib/studio-roles.js`：新增 `ROLE_CARDS.messenger`（职责四条、禁则五条、上下文/工具最小集，明确没有 shell / 写文件 / 派单权）。`heartbeat` 的角色本就是参数，信使也写得进自己的 `state.md`。
  - `lib/studio-dispatch.js`：`dispatchIssue` 在 `executorProblem` 之后、建副本之前做能力校验 —— `required = issue.caps` + 只读角色隐含的 `sandbox`；执行器能力表来自自带 `caps` 声明或 `capsFor(adapter|kind)`；缺项回 `{ok:false, code:'CAPS_MISSING', missing}`，**不建副本、不起会话**。未知适配器不拦（未知 ≠ 缺能力）。`caps` 从真实入口进来：`normalizeIssue` 白名单收、`code_op` 的 submit/dispatch 参数表有、备单/派单落台账。登记了角色卡的角色（如 `messenger`）派单时卡片前置到任务书顶部，reviewer/auditor 不前置（其任务书由插件铸）。导出 `executorCaps` / `requiredCapsFor`。
  - `code_letter` 工具（`send` / `inbox` / `reply`）：`from`/`by` 由插件按会话身份判，不收调用方填写；工具级能力，不占 `code_op` 的 op 表。
  - 文档：§6.5 改写为「派单层已接线」，§6 补信件落盘字段表，§8 现状表与 §9 实施顺序同步。
- S5：执行器桥适配器化。新增 `lib/adapters/`（`index.js` 注册表 + `dsh.js` + `cli.js`），每个适配器导出 `{ name, caps, start, wait, interrupt, resume? }`；`lib/executor.js` 对外签名不变，内部委派到适配器。新增 `resolveAdapter` / `capsFor` / `checkCaps`（缺能力返回 `CAPS_MISSING`）与 `normalizeOutcome`（`{status, report, verdict?, exitCode?, artifacts?, usage?}`，只有零碎证据时给 `unknown`）。派单层接线留到 S6。
- S4c：放行判定抽成纯函数 + `APPROVING` 落地。新增 `lib/studio-gate-policy.js`：`decideRelease({review, audit, constraints, report, status})` 按「判据 UNKNOWN → 判据 FAIL → 审计 FAIL → 审校非 PASS → 人工级高危 → 敏感性 WARN → 放行」七条规则返回 `{action, status, reason, code?, risks, autoApprove}`，不碰 IO、不改入参（同样入参深相等），`node lib/studio-gate-policy.js` 自带七条规则 + 边界（review/constraints 缺失、空 report）断言。`highSeverityFindings(report)` 只认行首表格行第一列为 `高`/`严重`/`high` 的行（正文散文不误触，`VERDICT:` 行除外）。判据 `WARN` 命中 `INPUT_SENSITIVE`（`data-migration` / `secret-in-code` / `auth-weakened`）或报告含高危时，`mergeWorkspace` 转 `APPROVING` 并返回 `APPROVAL_REQUIRED`（带风险表），不落地；由主 Agent `code_merge id=N approve=true` 重试才合，账本记 `approved:{by,role,at}`。**判的是台账里的报告**：review/audit 结算时插件把报告全文写进 `issue.review.report` / `issue.audit.report`（去首尾空行，超 8000 字截断标注），`normalizeReview`/`normalizeAudit` 保留该字段，合并闸读它而非调用方临时传入的文本 —— 否则高危行永远到不了闸，`APPROVING` 是条死路。**审校/审计不过时直接返回，不跑判据**（否则 `CONSTRAINT_FAILED` 会遮住 `REVIEW_REQUIRED`）；纯函数内部顺序同为 审校非 PASS → 审计 FAIL → 判据。**`approve` 的身份由插件判**（`approvalIdentityOf`，与 review/audit 同一套会话标记 + 宿主会话头），只认根会话/主 Agent，实现者或子会话调用被拒 `APPROVAL_IDENTITY_UNKNOWN`（放行是否决权的反面，能自己盖章等于没闸）；`code_merge` / `code_op merge` 不再收 `by`。`APPROVING` 单出现在 `pendingMerges`（回执标「APPROVING（待人工放行）」）；判据拒绝时若单停在 `APPROVING` 则退回 `REVIEW` 并在回执说明。`APPROVING` 粘滞：状态停在那里的单没有 `approve=true` 一律不放行。判据被拒时账本记 `gate:{code,verdict,at}`，`heartbeat` 的 `risk` 行新增 `APPROVING #id` / `判据FAIL #id` 两类（仍一行、整块 ≤10 行）。
- `code_constraints` 工具与 `lib/studio-constraints.js`：审计判据引擎。三层判据（内置 13 条 `BUILTIN` + `<repo>/docs/constraints.md` 表格 + `rules.json` 里 `constraint:{id,level}` 派生）合并成一份数组，后者可覆盖前者的 level/action（标 `fixed` 的判据不吃覆盖）；`collectDiff/checkDiff/formatReport` 为不依赖模型的纯函数，git 与文件失败不抛，返回 `verdict:'UNKNOWN'` 并在 `reason` 里写原因（判不了 ≠ 通过）；基分支（main/master）解析不出时同样给 `UNKNOWN`，不退 `HEAD`（空 diff 会静默 PASS）。`action=check` 输出 `VERDICT: PASS|FAIL|WARN|UNKNOWN`。
- `code_role_heartbeat` 工具与 `lib/studio-roles.js`：主管换会话后可接上 `memory/roles/director/state.md` + 台账摘要；心跳写 delta/state/risk/next，`decision` 追加 `decisions.md`（超 500 行轮转）。system prompt 新增 `code-studio: director anchor` 段。
- S4b：`auditor` 角色接线 + 合并闸接判据。`code_op dispatch id=N role=auditor` 起只读审计会话，任务书由插件铸（调用方 `prompt` 不采用），报告末行 `VERDICT: PASS|FAIL` 结算自动写 `issue.audit`（`AUDIT_BY_IMPLEMENTER` / `AUDIT_IDENTITY_UNKNOWN` 拦自评与未登记身份），`FAIL` 自动打回实现者（`audit.bounces`，上限 2），台账记 `auditorChildId`。审计票是**可选**的人工复核：机器判据由 `mergeWorkspace` 自己在副本上跑 `checkDiff`（它在可写会话里，git 跑得动；审计会话被钉只读，跑 git 会 `EPERM`）。闸门顺序 `REVIEW_REQUIRED` → `AUDIT_FAILED`（审计结论 FAIL = 人工否决，`skipAudit` 绕不过）→ `CONSTRAINT_FAILED`（判据 FAIL，`formatReport` 全文进回执）/ `CONSTRAINT_UNVERIFIED`（判据 `UNKNOWN`，判不了不静默放行，人工确认后 `skipAudit=true` 留痕）/ `WARN` 放行并附报告 → `USER_DRIFT` → 合并。台账状态集新增 `PLANNING`/`AUDITING`/`APPROVING`（`STATUSES`），`submit` 从 `folders` 派生 `write_scope` 供越界判据用。判据引擎同步修两处误报：`delete-not-declared` 对已声明删除不再提示、写域内降 WARN；`data-migration` 写域内降 WARN。判据规则改由合并闸从**合并目标**读取（`loadConstraints(主仓)` 后传入 `checkDiff`），副本内写 `docs/constraints.md` 给自己降级不再生效，只多触发 `constraint-rules-modified`（WARN，`fixed` 不吃项目层覆盖）。
- #68：判据 `shell-template-injection`（第 12 条内置判据）。模板插值拼进 shell 命令或 `new RegExp` 必须过白名单（`WHITELISTED` / `safePath()` 之类）或在**上一行**显式声明 `// gate: safe <理由>`，否则 FAIL —— 理由为空不算声明。`assignedVia` 只认调用行之前、同函数作用域内的赋值（原实现全文件扫，等于给「函数末尾再赋一次干净值」开后门）。`MODULE_RECEIVER` 覆盖 `child_process` / `shell` / `shelljs` 等别名。文档 §附录 A 与 `BUILTIN` 条数由测试钉死（解析表格第一列 id 比对 `BUILTIN.map(d=>d.id)`，报缺谁多谁），不再靠人同步。
  已知边界（有意不覆盖）：跨行模板字面量、`+` 字符串拼接、经别名包装后的间接调用。
- #69：合并闸自动跑 `npm test`（`skipTest` 显式出口）。`mergeWorkspace` 在判据闸之后、`USER_DRIFT` 之前插测试闸：读**副本** `package.json` 的 `scripts.test`，在副本里跑 `npm test`（`runCommand` 注入，超时上限 10 分钟）——副本才是待合并的代码，不退回主目录。非 0 退出拒 `TEST_FAILED`（回执带 `runner.tail` 输出尾）；副本没有 `test` 脚本跳过不拒（回执记 `TEST_SKIPPED`）；超时 / spawn 失败按 `TEST_UNVERIFIED` 拒（判不了 ≠ 通过）。显式出口 `skipTest=true` 账本记 `testSkip.reason='requested'`。`code_merge` 与 `code_op {op:"merge"}` 两入口同走 `mergeWorkspace`，`ops.js` merge 参数表 + `web-server.js` 均放行 `skipTest`。测试 `test/merge-test-gate.test.mjs` 五条（通过续合 / 失败拒+输出尾 / 无脚本跳过 / skipTest 留痕 / 超时+spawn 失败 TEST_UNVERIFIED）。

- #70：测试闸钉死测试命令来源 —— 副本改写 `scripts.test` 不能自选命令。`mergeWorkspace` 的测试闸改为同时读**合并目标**与**副本**的 `package.json`：目标有 test 脚本且副本非空改写时，直接改跑目标脚本**原文**（`cwd` 仍是副本——测的仍是待合并代码，但命令定义来自主干，副本 `node -e "process.exit(0)"` 假绿失效），并在副本 `env.PATH` 前置 `<副本>/node_modules/.bin`（保留 npm 脚本对本地 bin 的解析）；目标与副本脚本相同或副本删除脚本时照旧跑 `npm test`（保留 npm 生命周期环境，不回归）；目标没有脚本时只能信副本（已知上限，注释写明：新加测试的仓库不能永远跳闸）。回执 `note` 注记「test 脚本与合并目标不一致，改跑目标原文」。测试 `test/merge-test-gate.test.mjs` 补 ⑧⑨（改写 → 改跑目标原文且 TEST_FAILED、相同 → 仍 `npm test`）。

- #71：测试闸根源修复 —— 闸接管 npm（脚本解析 / 执行 / 生命周期），npm 系再派发一律拒。#70 只把命令换成目标脚本原文，但改写路径仍然「委托 npm」的语义：目标脚本若是 `npm run test:unit` 甚至字面 `npm test`，副本 cwd 下 npm 又读副本 `scripts`，兜一圈回到副本自选命令；且直接跑原文绕过 npm 生命周期，`pretest`（如 build）不跑 → 好改动假红。
  - `lib/studio-dispatch.js`：新增 `NPM_FAMILY`（`/^\s*(?:npm|pnpm|yarn|bun)(?:\s|$)/i`）、`shellSegments(cmd)`（按 `&`/`|`/`;` 切段，引号内不切）与导出的 `delegatesToNpm(cmd)`（任一段命中即算再派发——只锚命令开头等于漏 `node prep.js && npm run test:unit`）、`runLifecycle(stages, opts, runCommand)`（按序跑、第一段跑不动/非 0 即返回，其余不跑）。改写路径（`targetScript` 与 `wtScript` 都非空且不等）下：从**合并目标** `package.json` 取 `pretest`/`test`/`posttest` 三段，存在才跑、依次跑原文，`cwd` 仍是副本、`env.PATH` 前置副本 `node_modules/.bin`；任一段 `delegatesToNpm` → `TEST_UNVERIFIED` 拒（reason 说明再派发型、给摊平或 `skipTest=true` 两条路）；`posttest` 失败按 npm 语义判 `TEST_FAILED` 并在回执点名 posttest。未改写路径零变化（照旧 `npm test`、不注 env）。已知上限：`sh -c "npm run x"` 等外层包装器里的再派发检测不到（宁可漏报，不为它加 shell 解析器，与 `shell-template-injection` 同一取舍）。
  - 文案对齐（`lib/ops.js` 的 `skipTest` 参数说明、`lib/studio-dispatch.js` 的 `mergeWorkspace` 注释与 skip 注记、`docs/collaboration.md` §测试闸、`docs/scheduling-architecture.md` §6.7.1）：统一为「npm test（副本改写 scripts.test 时由闸接管：目标三段原文 + npm 系拒）」。
  - 测试 `test/merge-test-gate.test.mjs` 补 ⑩⑪⑫⑬⑭（再派发 `npm run test:unit` → `TEST_UNVERIFIED` 且零执行 / `pretest` → 按序收到 pretest、test 原文 / `posttest` 失败 → `TEST_FAILED` 且点名 / npm 系 `pretest` → `TEST_UNVERIFIED` / 中段再派发 `node prep.js && npm run test:unit` → 拒且零执行，另附 `delegatesToNpm` 五拒四放的段切分断言）；`makeRepo` 加可选 `targetScripts`，在主目录先提交 `package.json` 再开副本，避免 `package.json` add/add 冲突。

- #73：教训升格流水线 —— 复发计数（派生）+ 假闸重放验证 + 升格候选成单。
  - `lib/studio-knowledge.js`：新增 `PROMOTE_MIN = 2`、`recurrenceOf(item)`（数 `source[]` 里不同 issue，**不新增字段**——`hits` 是「被注入过几次」，当复发用就是字段语义漂移，这正是要治的病）、`promotionCandidates(root,{min})`（`@nongate` 且复发 ≥ min）。`listKnowledge` 排序在 hits 打平后按复发降序；`archiveStale` 对复发 ≥ min 的条目免疫降级（反复翻车的东西不该因为 90 天没动被归档）。
  - `auditKnowledge` 新增 `weakGate`：`@gate` 指向存在但**挡不住合并**的判据。挡不挡得住看合并闸的实际判定（`lib/studio-gate-policy.js` 的 `INPUT_SENSITIVE`），不是看 `level`——`auth-weakened` 虽是 WARN 但命中 `INPUT_SENSITIVE` 会转 `APPROVING` 拒合并，按 level 判会把它误报成假闸。与 `invalidGate` 互斥（不存在的仍归 invalidGate）。
  - `lib/tools.js`：新增 `code_op {op:"promote", knowledge:"<条目id>", title?}` —— 把候选铸成 READY 升格单（只成单，**不自动改 `DEFS`**：改判据等于改闸，必须人过审校闸）；写域固定 `lib/studio-constraints.js` + `test/**` + `docs/**` + `CHANGELOG.md`（**不能用条目的 `repos` 拼**——那里存的是仓库名，会生成 `<仓库名>/**` 这种永远匹配不到文件的无效写域）。`code_memory action=knowledge` 加「## 升格候选」段与 `weakGate` 渲染。
  - 测试 `test/promotion.test.mjs` 8 例（weakGate 与 invalidGate 互斥 / WARN+INPUT_SENSITIVE 不算弱闸 / 过滤撞空也要出 / 复发计数按不同 issue / 升格候选筛选 / promote 铸单与写域 / 非候选 NOT_CANDIDATE）。

### Changed
- #115：拆分 `lib/studio-dispatch.js`（869 行 → barrel 35 行 + 五个职责模块），**纯搬家、逻辑零改动**。
  - 新模块：`lib/studio-dispatch-decide.js`（140 行：`MAX_GROUPS` / 注入渲染 / `decideDispatch` / `deriveWriteScope` / `runningCount` + 私有 `folderTags`/`readRecentSafe`）、`lib/studio-dispatch-caps.js`（43 行：`executorCaps`/`requiredCapsFor`/`softCapsFor`）、`lib/studio-dispatch-run.js`（386 行：`dispatchIssue`）、`lib/studio-dispatch-bind.js`（144 行：`bindExisting`/`prepareIssue`）、`lib/studio-dispatch-land.js`（137 行：`buildOnMain`/`landMerge`/`cleanupAfterPr`/`settleIssue`/`pendingMerges`）。
  - `lib/studio-dispatch.js` 只剩模块头注释 + barrel 重导出（含原有 `studio-review`/`studio-worktree`/`studio-gates-npm`/`studio-gates-merge`/`studio-ids` 那批转发），对外导出面 54 个名字逐名核对后与拆分前完全一致，`index.js`/`tools.js`/`runtime.js`/`watcher.js`/heartbeat/测试的 import 一行未改。
  - 边界按「派单前决策 / 能力查表 / 派单执行 / 绑定备单 / 合并落地」划；`dispatchIssue` 单函数 356 行，为守住「纯搬家」没有拆函数体，故 `studio-dispatch-run.js` 为 386 行、超 300 行上限（拆它需要改内部结构，不属本单）。
  - 唯一删掉的三行注释是原 32–34 行那条「#89 之后本文件里只剩 import、没有使用」的历史说明 —— 它指向的死 import 已不在，随拆分退场。
  - 验证：`npm test` 244/244 通过；导出名集合前后比对一致；去掉 import/export 行后的行多重集比对，拆分前后仅差上述 3 行注释。
- 移除提示词注入（pozhang）：shim、降级 stub 与 /hz 命令一并删除，`lib/index.js` 不再引用 `@whitegamerzzz/dsh-plugin-pozhang`（中途曾有过「可选加载 + 降级 stub」的过渡实现，已随本次清理移除）。
  - 迁出：原仓 `pozhang/` 整目录（含 `assets/破障v4.md`、`assets/codex-skills-v4/` 63 个 skill）与 `lib/pozhang-settings.js` 全部移入新包 `@whitegamerzzz/dsh-plugin-pozhang`。
  - `cordis.patch.yml`：工作室只剩 `code-studio` + `code-studio-agent-models` 两块；破障设置页 patch（`id: code-studio-pozhang`，服务名 `pozhangSettings`）由新包自带。
