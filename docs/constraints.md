# 项目约束（本仓）

> 这份文件是**项目层判据**的入口：在这里写表格条目，「判据引擎」`loadConstraints` 会把它们与内置判据合并
> （列名与写法见 `docs/constraints.template.md`）。本仓目前**没有**项目层条目 —— 内置判据怎么用见
> `docs/scheduling-architecture.md` 的附录 A，逐条清单以那里为准。
>
> 下面这一节是给一条内置判据补的「人话说明」：它不在这里生效，写在这里只是为了让人先看懂再动手。

## `copy-merged-nonbase-branch`：副本里别并兄弟 issue 分支

**挡什么。** 副本历史里出现一个 merge，而它的第二父（被并进来的那一侧）是**兄弟单分支的头** —— 即
`refs/heads/issue-*` / `refs/remotes/origin/issue-*` 里的某一条（典型形状：「#421 的副本里 `git merge issue-420`」）。
合并闸与 CI 对兄弟单走的是 **squash**：同一份内容在主干上只有一个
新 sha，副本里却带着兄弟单的**原始 commit**。两条历史不同源，合并时同一片代码被当成两笔独立改动，
`git merge origin/main` 必撞冲突（#421 实测冲突了三个文件）；解完冲突 sha 又变，审校结论被 `REVIEW_STALE`
判失效，还得重审一遍。一张单平白多出「解冲突 + 重审」两步 —— 而在「副本只从主干长出去」的前提下这两步根本不该存在。

**放行什么。**

- `git merge origin/main` / `git merge main`（第二父就是主干 tip 本身，天然通过；同一分支有两个 ref 时取较新的那个）；
- 返工单 `git merge --ff-only origin/main`（没有 merge commit，不触发）；
- 一个 merge 里有多个非第一父（octopus）时，**每个**都要在主干上 —— 第一父是主干不能洗白其它父；
- 只是 rebase / cherry-pick 过（历史上没有 merge commit）不触发本判据。

**判哪段历史、跟谁比。** 判的就是 `HEAD` 自己（`base..HEAD`）：合并闸在副本里直接跑，`gate.yml` 钉的是 PR 的
**分支头**（`head.sha`）—— 两处拿到的都是分支头，所以判据不猜 HEAD 是谁（#427 删掉了 `branchHeadOf` 那层猜测：
它把「副本零自有提交、HEAD 本身就是那笔兄弟 merge」整条漏判了）。**唯一例外是被检出的那截合成外壳**：
`ci.yml` 的 `pull_request` job 没给 `actions/checkout` 传 ref，检出的是 GitHub 造的 `refs/pull/N/merge`
（第一父 = 主干 tip、第二父 = PR 头；`actions/checkout` 把该 sha 留在 `refs/remotes/pull/N/merge`）—— 判这笔
等于把 PR 自己的头当兄弟单（#427 第二次 CI 红就是这个形状：`并入的 383053c8c111 是 refs/remotes/origin/issue-427 的头`）。
识别靠两条可验的等式：merge sha === `HEAD` 且第一父是主干 tip（造外壳时的那个；主干在 run 之前又前进过就是旧 tip，
按祖先判），**并且**该 sha 被某条 `refs/pull/*/merge` 指着；
成立就整笔跳过（它第二父以内的历史仍在区间里逐笔判，不给第二父开白名单）。外壳与「副本零自有提交、直接并兄弟单」
形状完全一样，所以只凭「第一父是主干 tip」跳过会漏判 —— 那条真形状由夹具 ⑤ 钉住。比较的另一侧「主干 tip」：同一分支的
`origin/<名>` 与 `<名>` 都在时取**较新**的那个（用 `is-ancestor` 判谁旧），两边已分叉判不出就整轮 UNKNOWN ——
本地合并模式下 `main` 领先 `origin/main` 是常态，拿旧的那份判会把「副本追本地主干」误报成并兄弟单。证据里点名比对的是哪个 ref 与它的 sha。

**兄弟单按 `issue-*` 登记集合认，祖先关系只作快路径（#427 口径改锚点）。** 每个非第一父先跑
`git merge-base --is-ancestor <第二父> <主干 tip>`：成立就直接通过（主干上已有的提交，正常追主干）。
**不成立时不再直接判命中** —— squash 仓里「第二父是主干祖先」不是不变量：`git merge origin/main` 那一刻它成立，
主干随后被 squash 重写/推进，那笔快照就成了**没谁指着的游离提交**，按祖先关系判会把每次正常追主干都误杀
（#427 CI 红就是这个形状）。改成看**谁指着那个 sha**（`git for-each-ref`）：

- 指着它的是别的 `issue-*` 单分支头 → FAIL，证据点名叫出那条 ref（`refs/heads/issue-98` / `refs/remotes/origin/issue-99`）；
- 指着它的是**别的活 ref**（`refs/heads`、`refs/remotes` 下非 `issue-*`）→ 认不出这是什么分支，整轮 UNKNOWN，不猜；
- 没有任何 ref 指着它 → 历史快照（老主干 / 自己早先的合并头），不是兄弟单，放行。

本单自己的分支（副本目录名 `issue-<号>`、当前检出分支）不算兄弟单，别拿自己判自己。

**判 FAIL 怎么解。** 缺前置就**等它先合主干**，别把兄弟单分支并进副本：要它的代码就等它进 `origin/main`
之后 `git merge origin/main`，或者在本单里自己把那部分重写一遍。已经并进去了：

- 副本还没推远端时最干净：`git reset --hard <merge 之前的自己提交>`，然后只从主干追（`git merge origin/main`，
  本地合并模式下本地 `main` 领先时 `git merge main` 同样合法 —— 判据取的是较新的那份主干 ref）；
- 想从主干 tip 重做：`git reset --hard <主干 tip>` 再 `git cherry-pick <自己那笔提交>`；
- 已经推过、要保住后续提交时：`git revert -m 1 <merge sha>` 把抄进来的兄弟 commit 反掉，然后按正常路径走；
- 别用 `git merge -s ours` 之类的办法绕开判据，也别 `skipAudit` 跳过这一条 —— 判的是历史的形状，
  绕过去只会把冲突推到合并那一刻（#421 就是这么撞的）。

**也回溯（不是「只管新副本」）。** 判的是副本历史 `base..HEAD` 的**当下形状**，没有「判据启用时间」口径：
判据上线前就建好、里面早就混进兄弟 merge、冲突也解过的老副本，只要那条兄弟分支**此刻还有 ref 指着那笔第二父**
（`refs/heads/issue-*` / `refs/remotes/origin/issue-*`），一样会被拦成 `CONSTRAINT_FAILED`。
撞上了就按上面「判 FAIL 怎么解」办 —— 副本里 `git reset --hard <主干 tip>`（自己那笔提交 `git cherry-pick` 回来）、
或 `git revert -m 1 <merge sha>` 把抄进来的兄弟 commit 反掉，然后只从主干追（`git merge origin/main`，
本地合并模式下本地 `main` 领先时 `git merge main` 同样合法）。
反过来，那条分支早被删掉、或被 force-push 重建到别处，当时并的是哪张单从当前 ref 集合里已经认不出来，判据只能**放行**
（见下面「已知上限」）。它认的是「此刻谁指着那笔第二父」，不是「当时并了谁」—— 祖先关系只是快路径，不是判据本身。
**不要**用 `skipAudit` 跳过这一条：它守的是「副本只从主干长出去」这个前提，跳过去，合并那一刻的冲突与重审一分都不少。

**为什么不会误伤正常副本。** 它只拦「指向兄弟单分支头的 merge 父」。正常副本里 merge 的第二父只有两类：
主干 tip 本身（`git merge origin/main`）与主干上已有的提交，两类都走快路径；追主干的 `--ff-only`、rebase、
cherry-pick 根本不产生 merge commit。

**已知上限（写清，免得下一个人对着一片红猜）。**

- 合并过一笔**已过时**的主干快照（远端被重写、那笔快照被 squash 掉、也没有 ref 指着它）时**放行**：按形状它确实不是
  兄弟单，代价是「并了过时主干」这类冲突要留到下一次真并主干时由 git 自己撞出来。这条是 #427 有意选的取舍 ——
  换成判 FAIL，squash 仓里每次 `merge origin/main` 之后主干一动就把全仓冻结成 FAIL/UNKNOWN（#426 那类冻结）。
- 兄弟单被 **force-push 重建**过就更不出名字：旧头已经没有任何 ref 指着（`refs/remotes/origin/issue-*` 早指向新头），
  而那笔 merge 又不在当前主干祖先里 —— 它跟「老主干快照」是**同一个形状**（没人指着的历史快照），于是**放行**。
  方向仍是放过而不是误杀：抄进来的内容照样会在下一次并主干时由 git 自己撞出来。
- 兄弟分支在**合并后被删**（仓库开着「合并后删除分支」时，squash 进主干后远端那条 `issue-*` 就没了）同样认不出来：
  那笔 merge 的第二父既不在当前主干祖先里，也没有任何 ref 再指着它 —— 跟上面两条**同一个形状**，于是**放行**。
  这是「检测窗口 = 分支还活着」的代价，方向仍是放过而不是误杀（夹具 ⑯ 把这条 `PASS` 钉住，别当成漏判修回去）；
  抄进来的内容照样会在下一次并主干时由 git 自己撞出来。
- 认不出的活分支（`feature-x` 之类）判 **UNKNOWN 而非 FAIL**：判据只说「判不出它是什么」，要人工看一眼。
  `git log -1 --graph <sha>` 认清来源：是兄弟单就照样 rebase 掉那笔 merge；不是就人工确认后
  `code_merge skipAudit=true`（账本留痕）。上面「别 `skipAudit`」那句针对的是「抄了兄弟单、形状还能改」，两回事。
- 第二父的 sha 不在本仓（浅克隆）同样判 UNKNOWN，先 `git fetch --unshallow` 或 `git fetch origin` 补齐历史 ——
  看不到的提交不能当「没人指着它」放行。
- 只判「第二父指向谁」，不判内容是否重复：squash 之后再用 cherry-pick / rebase 把兄弟单抄进来的形态看不出
  （那是另一类事故，靠 patch-id 与审校发现）。
- 不判上游 fork 分支：第二父在任意一支主干上即通过（走了快路径）。
