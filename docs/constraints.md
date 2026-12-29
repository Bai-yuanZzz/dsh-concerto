# 项目约束（本仓）

> 这份文件是**项目层判据**的入口：在这里写表格条目，「判据引擎」`loadConstraints` 会把它们与内置判据合并
> （列名与写法见 `docs/constraints.template.md`）。本仓目前**没有**项目层条目 —— 内置判据怎么用见
> `docs/scheduling-architecture.md` 的附录 A，逐条清单以那里为准。
>
> 下面这一节是给一条内置判据补的「人话说明」：它不在这里生效，写在这里只是为了让人先看懂再动手。

## `copy-merged-nonbase-branch`：副本里别并兄弟 issue 分支

**挡什么。** 副本历史里出现一个 merge，而它的第二父（被并进来的那一侧）不在主干上 —— 典型形状是
「#421 的副本里 `git merge issue-420`」。合并闸与 CI 对兄弟单走的是 **squash**：同一份内容在主干上只有一个
新 sha，副本里却带着兄弟单的**原始 commit**。两条历史不同源，合并时同一片代码被当成两笔独立改动，
`git merge origin/main` 必撞冲突（#421 实测冲突了三个文件）；解完冲突 sha 又变，审校结论被 `REVIEW_STALE`
判失效，还得重审一遍。一张单平白多出「解冲突 + 重审」两步 —— 而在「副本只从主干长出去」的前提下这两步根本不该存在。

**放行什么。**

- `git merge origin/main`（第二父就是主干 tip 本身，天然通过）；
- 返工单 `git merge --ff-only origin/main`（没有 merge commit，不触发）；
- 一个 merge 里有多个非第一父（octopus）时，**每个**都要在主干上 —— 第一父是主干不能洗白其它父；
- 只是 rebase / cherry-pick 过（历史上没有 merge commit）不触发本判据。

**CI 上判哪段历史。** GitHub 的 PR 检出点不是副本分支头，而是在分支**外面**又套了一层合成 merge
（第一父 = 主干 tip、第二父 = 分支头），分支头按定义永远不是主干祖先 —— 判 `HEAD` 自己等于每次 PR CI
都自己判红。所以判据先定「要判哪段历史」：`HEAD` 是 merge、且有第二父、第一父在主干上（是主干 tip 的祖先，
PR 开出后主干再前进也是同一形状）时判 `base..HEAD^2`，其余判 `base..HEAD`。放宽的只有这一层外壳：
副本里自己的 `git merge origin/main` 与 `git merge issue-<兄弟单号>` 第一父都是自己的提交（不在主干上），
照旧判整段历史 —— 合成外壳里面混了兄弟 merge 一样 FAIL。

**判 FAIL 怎么解。** 缺前置就**等它先合主干**，别把兄弟单分支并进副本：要它的代码就等它进 `origin/main`
之后 `git merge origin/main`，或者在本单里自己把那部分重写一遍。已经并进去了：

- 副本还没推远端时最干净：`git reset --hard <merge 之前的自己提交>`，然后只从 `origin/main` 追主干；
- 想从主干 tip 重做：`git reset --hard <主干 tip>` 再 `git cherry-pick <自己那笔提交>`；
- 已经推过、要保住后续提交时：`git revert -m 1 <merge sha>` 把抄进来的兄弟 commit 反掉，然后按正常路径走；
- 别用 `git merge -s ours` 之类的办法绕开判据，也别 `skipAudit` 跳过这一条 —— 判的是历史的形状，
  绕过去只会把冲突推到合并那一刻（#421 就是这么撞的）。

**也回溯（不是「只管新副本」）。** 判的是副本历史 `base..HEAD` 的**当下形状**，没有「判据启用时间」口径：
判据上线前就建好、里面早就混进兄弟 merge、冲突也解过的老副本，一样会被拦成 `CONSTRAINT_FAILED`。
撞上了就按上面「判 FAIL 怎么解」办 —— 副本里 `git reset --hard <主干 tip>`（自己那笔提交 `git cherry-pick` 回来）、
或 `git revert -m 1 <merge sha>` 把抄进来的兄弟 commit 反掉，然后只从 `origin/main` 追主干。
**不要**用 `skipAudit` 跳过这一条：它守的是「副本只从主干长出去」这个前提，跳过去，合并那一刻的冲突与重审一分都不少。

**为什么不会误伤正常副本。** 它只拦「非主干 tip 祖先的 merge 父」。正常副本里 merge 的第二父只有两类：
主干 tip 本身（`git merge origin/main`）与主干上已有的提交，两类都是祖先；追主干的 `--ff-only`、rebase、
cherry-pick 根本不产生 merge commit。
