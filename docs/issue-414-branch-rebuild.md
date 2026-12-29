# #414 已推送的单被清掉分支后再派单：现场、机制与判据

> 行号按本单提交 `c18f9d3` 取（本单最后一次改动 `lib/concerto-worktree.js` 的提交）。main 上这些行号对不上 —— 本单改过被引用的文件。

## 现场（#403，真实仓库）

两条命令都在本仓真跑，时间写在注释里：

```
# 08:29（副本还在的时候）
$ git branch -av | grep 403
+ issue-403              6233400 fix(gate): TEST-COVERAGE 不再锚行首…(#409) (#96)
$ git log --oneline -1 origin/issue-403
fatal: ambiguous argument 'origin/issue-403': unknown revision

# 08:32 再测（隔三分钟，issue-403 的分支与 worktree 已被清理扫掉 —— 又是一次同一机制）
$ git worktree list | grep 403      # 无输出
$ git branch -av | grep 403         # 无输出
```

`6233400` 是 main 历史里的 #96 合并提交（= base），不是成果：本地也没有任何 ref 指向 `headSha`
`ceb9f672436f…`，真实实现只活在对象库里。远端同名分支不存在（`git rev-parse origin/issue-403` 两次都回
unknown revision）—— 审校报告里那句「`origin/issue-403` 现指 `6233400`」是把 `git branch -av` 里带 `+`
的**本地**那行读成了远端，此处按实测更正。

```
$ cat .git/logs/refs/heads/issue-403   # mtime 07:39
0000000000000000000000000000000000000000 6233400e97bd3c649d0374642b273e51723109ea t <t@t> 1798501181 +0800	branch: Created from 6233400e97bd3c649d0374642b273e51723109ea
```

`.Concerto/issues/403.json` 里同时有 `mergeCommit: eac57ab0ff93…`、`headSha: ceb9f672436f…`、
`prNumber: 98`、`remoteMerged: true`、`reviewerChildId: cs-403-my7x61on-4f`、
`review: {startedAtSha: "6233400e97bd…", startedAt: "2026-12-28T23:39:46.176Z"}`。
即：审校确实被派出去了，而它当刻面对的副本 HEAD 就是 base（`main..HEAD = 0`）。

## 最小复现（临时仓，真 git）

流程：`init main` → 提交 base → `worktree add -b issue-9403` → 提交一笔实现 →
`worktree remove --force` + `branch -D issue-9403`（= `cleanupMergedPrCopies` 的 `deleteBranch:true`）→ 再 `worktree add -b issue-9403 <copy> <base>`。

```
删分支后 refs 里还有 issue-9403 吗 = no
reflog 文件还在吗                 = false
重建后 rev-list --count main..HEAD = 0
原来的实现 commit 还可以 rev-parse 吗 = yes      ← 提交没丢，只是没有任何 ref 指着它
```

分支重建的三个证据（`lib/concerto-worktree.js` 的 `branchTraceOf`：reflog 文件、副本目录残留）
被清理一次性抹干净，于是 `ensureWorktree` 走 `branchNew` 分支，从当前 HEAD 开空分支。
成果此后只活在「远端同名分支」与台账 `headSha` 两个地方 —— 远端一 `--prune`，就只剩 merge commit 能追。

## 两条缺陷的定论

1. **重建分支**（数据面）：`lib/watcher-sync.js:55 cleanupMergedPrCopies` 对
   `status===DONE && remoteMerged===true` 的单调 `cleanupWorkspace({deleteBranch:true, allowUnmerged:true})`，
   既删副本目录也执行 `git branch -D`（`lib/concerto-worktree.js:1063`）。之后重派单无迹可循 → 空分支。
   已核对：`lib/watcher-sync.js:61` 是那条 `DONE && remoteMerged !== true` 的 `continue`，两个开关在
   `lib/watcher-sync.js:66-67`；`lib/concerto-worktree.js:1063` 是 `runCommand(\`git branch -D "${branch}"\`)`。
   本条已修：见下。
2. **空副本闸**（判据面）：#399 的 `assertReviewable` **确实接在** `dispatch role=reviewer` 的派单链上
   （`lib/concerto-dispatch-send.js:185`，在起会话、建草稿之前）；在空副本上实测会拒：

   ```
   {"ok":false,"code":"REVIEW_EMPTY_DIFF","reason":"副本 HEAD（7cb23c6a…）与基线 7cb23c6a… 之间没有提交",
    "next":"先派实现者把改动提交进副本…"}
   ```

   所以不是「条件漏了这一形态」，也不是「没接线」：**跑这条派单的宿主进程早于 #399 合入**。
   #399（`7930ef0`）12-28 23:14 +0800 进主干；本机 node 进程启动时间 12-28 12:33 / 14:52 / 14:52，
   到 12-29 08:04 仍是这三个（没有更晚启动的进程）—— 插件在本进程内 `import` 的旧模块里没有这条判据。
   这是「升级未重启」的已知形态，机器层无法自证，只能靠重启宿主。

## 修法（一条判据）

`lib/concerto-worktree.js`：新建分支前（`branchNew && 无 trace 证据`）多一问 ——
台账是否说这份成果**已经出过本机**（`headSha` / `mergeCommit` / `prNumber` / `remoteMerged`）。
是则拒建，回 `BRANCH_PUSHED_ALREADY`，回执点名成果在哪个 sha / 哪个 PR，并给两条出口：

- `git branch "issue-N" <headSha>` —— 接着这批成果做（分支一存在，派单就复用，不再重建）；
- `git branch "issue-N" HEAD` —— 确认要从当前 HEAD 另起。

关单态（`status===DONE`）不进这条判据：「这单已经结束」由既有守卫回 `ISSUE_ALREADY_CLOSED`，
同一个现场两个码时先答更根本的那个（#258 的对外契约）。

## 偏离 `怎么做`

施工单第 2 步要求：新建分支前「先断言该单在远端没有同名分支（`git ls-remote --heads origin issue-<id>`）、
台账里也没有已推送记录」。前半句没有做进代码，只做后半句 —— 判据读台账的机器字段
（`headSha` / `mergeCommit` / `prNumber` / `remoteMerged`），不发网络请求。

- 理由：这四个字段本身就是「推送」「建 PR」「远端已合并」三条路径各写一次的机器证据，已经回答了「成果出过本机吗」；
  `ls-remote` 多一次出网，离线或凭据失效时它返回的是「判不了」，而判不了既不能当拒也不能当放行 ——
  派单路径上多一个只能降级成「跳过」的判据，等于把硬闸变成软提醒。
- 代价（已知缺口）：远端有同名分支、台账却没记过的单看不见 —— 本判据放行，`git worktree add -b` 照旧从当前 HEAD
  建分支。这个方向只会多出一条与远端分叉的本地分支，不丢提交；要收这个口子得单独一次出网探测，属另一档取舍。

## 反证（选项：`node --import ./test/helpers/coordinate-home.mjs --test --test-isolation=none test/worktree-published-rebuild.test.mjs`）

- ① 已推送单（`headSha`/`prNumber` 在册）+ 分支与副本都没了 → `BRANCH_PUSHED_ALREADY`，一条分支都不建、不起会话；
- ② 分支上还有未合并提交、只拆了副本目录 → 重派复用分支，`main..issue-N` 计数不减；
- ③ 同一现场派审校 → 派单前就拒，不产生 reviewer 会话、不落 `review` / `reviewerChildId`。

把 `ensureWorktree` 里那两行判据注掉 → ①③ 红、② 仍绿（② 走的是「分支还在」那条复用路径，判据不碰它）。
