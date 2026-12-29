# #414 已推送的单被清掉分支后再派单：现场、机制与判据

> 行号按本单提交 `6de9a4f` 取（三审整改那次提交：lib/concerto-worktree.js、lib/concerto-store.js、lib/concerto-dispatch-bind.js 都在这里改完）。main 上这些行号对不上 —— 本单改过被引用的文件。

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

分支重建的三个证据（`lib/concerto-worktree.js:439` 的 `branchTraceOf`：reflog 文件、副本目录残留）
被清理一次性抹干净，于是 `ensureWorktree` 走 `branchNew` 分支，从当前 HEAD 开空分支。
成果此后只活在「远端同名分支」与台账 `headSha` 两个地方 —— 远端一 `--prune`，就只剩 merge commit 能追。

## 两条缺陷的定论

1. **重建分支**（数据面）：`lib/watcher-sync.js:55 cleanupMergedPrCopies` 对
   `status===DONE && remoteMerged===true` 的单调 `cleanupWorkspace({deleteBranch:true, allowUnmerged:true})`，
   既删副本目录也执行 `git branch -D`（`lib/concerto-worktree.js:1099`）。之后重派单无迹可循 → 空分支。
   已核对：`lib/watcher-sync.js:61` 是那条 `DONE && remoteMerged !== true` 的 `continue`，两个开关在
   `lib/watcher-sync.js:66-67`；`lib/concerto-worktree.js:1099` 是 `runCommand(\`git branch -D "${branch}"\`)`。
   **这条清理链只在 DONE 上跑**，所以判据必须覆盖 DONE —— 见下（二审前这里对 DONE 早退，判据在最该生效的
   状态上被整段关掉）。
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
   二审的反证里 ③ 注掉判据后回的正是这条 `REVIEW_EMPTY_DIFF` —— 它挡的是「再审一次空树」，挡不住
   **空分支被建出来**（① 注掉后 `ok:true`、分支已建），两者是两道不同的闸。

## 修法（两道判据，各自都能拒、互不指望）

关单态（`status===DONE`）以前被当成「交给既有守卫就行」：`upsertIssue` 的写守卫确实回
`ISSUE_ALREADY_CLOSED`，但那是**写台账**入口；`dispatch` 派单入口没有这道闸，等它开口时
`ensureWorktree` 已经把空分支建出来了。现在两处各判一次：

### 1. 副本层：`lib/concerto-worktree.js:494 publishedTraceOf`

新建分支前（`branchNew && 无 trace 证据`）多一问 —— 台账是否说这份成果**已经出过本机**
（只认**未合并**的外证：`headSha`，或 `prNumber` 且 `remoteMerged !== true`）。是则拒建，回 `BRANCH_PUSHED_ALREADY`
（`lib/concerto-worktree.js:523`），回执点名成果在哪个 sha / 哪个 PR，并给两条出口：

- `git branch "issue-N" <headSha>` —— 接着这批成果做（分支一存在，派单就复用，不再重建）；
- `git branch "issue-N" HEAD` —— 确认要从当前 HEAD 另起。

**DONE 不再豁免**（二审整改）：`status` 不参与这条判据的放行，只认台账里的机器字段（限未合并外证）。关单态正是清理链
删过分支的状态，豁免它等于把判据从最需要的现场上摘掉。

**`mergeCommit` / `remoteMerged===true` 不算 trace**（四审整改）：它们恰好是「已经进主干」的证据，
从当前 HEAD 另起分支不丢任何东西（旧成果已在 main 里）；拿它拦只会把「本地重开的 DONE 单」误判成
成果被顶掉（`test/plan-scope-fixtures.test.mjs` ④ 段的 CI 现场）。DONE 单重派那一半由入口层 DONE 闸
（下面第 2、3 段）挡住，不需要副本层再拦一遍。

### 2. 入口层：`lib/tools-concerto-dispatch.js:52-66`

备单/派单入口在 `normalizeIssue`、`gitGate`、`ensureWorktree` **之前**读台账行，`status===DONE`
直接回 `ISSUE_ALREADY_CLOSED`，并按中止单 / 已合并单给不同出口（中止单：`code_op set id=N status=READY`
重开；已合并单：另开单，回归用 `code_op regress from=N`）。看**台账行**而不看本次 args：重开必须先走
`set status=READY`，派单本身不是重开通道。这条也顺带管住 `submit`（同一个入口，同样不该给终态单建副本）。

### 3. 备单入口同码（三审整改）：`lib/concerto-dispatch-bind.js:321-337`

`prepareIssue` 在 `gitGate`（`:363`）/ `ensureWorktree`（`:373`）**之前**读到台账行，`status==='DONE'` 直接回
`ISSUE_ALREADY_CLOSED`（`:332`）。以前只有工具入口有这道闸，直调 `prepareIssue` 的路径会先把空分支建出来、
再由副本层回 `BRANCH_PUSHED_ALREADY` —— 同一个台账状态、两条路径两个码，既有契约用例
`test/closed-write-guard.test.mjs:212` 要的就是 `ISSUE_ALREADY_CLOSED`（三审实测拿到
`actual 'BRANCH_PUSHED_ALREADY'`，main 因此变红）。现在 `BRANCH_PUSHED_ALREADY` 只剩
「非 DONE 且成果已出过本机」（REVIEW 等）那一条，两条路径不再各说各话。

### 4. 判不了不放行（三审整改）：`LEDGER_UNREADABLE`

`publishedTraceOf` 以前 `catch { return null }` —— 台账读不到就等于「没有痕迹」，照样按全新单建空分支。
现在分两种：

- 读到行、但没有未合并的外证 → `null`（真无痕迹，按新单建）；
- 读不到 / 解析失败 / 这一行已被改名留档 → `{ unreadable }`，`ensureWorktree` 回 `LEDGER_UNREADABLE`
  （`lib/concerto-worktree.js:646`）并**不建分支**、不起会话。

「读不到」的证据来自 `lib/concerto-store.js` 的 `loadIssues`：`:417` 起收集非枚举 `readErrors`
（坏实体文件 `:426`、缺 id `:432`、`.json.bad-<ts>` 留档 `:439-444`）。判据只认**这一单**的坏档
（文件名前缀 `<id>.json` / `<id>~`），别的单坏掉不拦本单 —— 一行坏档案卡死整仓派单不是 fail-closed。

`.bad` 那一条为什么必须有：坏行被改名留档后就不在扫描口径里了（只认 `.json`），下一次读盘会把
「这行读不出来」读成「这单不存在」。只认本次读盘的 `readErrors`，fail-closed 只在同一进程内成立，
跨次（重派、换进程）就退回 fail-open —— ⑤ 的第二段就是照这个现场写的。

### 偏离 `怎么做`

施工单第 2 步要求：新建分支前「先断言该单在远端没有同名分支（`git ls-remote --heads origin issue-<id>`）、
台账里也没有已推送记录」。前半句没有做进代码，只做后半句 —— 判据读台账的机器字段
（`headSha` / `mergeCommit` / `prNumber` / `remoteMerged`），不发网络请求。

- 理由：这四个字段本身就是「推送」「建 PR」「远端已合并」三条路径各写一次的机器证据，已经回答了「成果出过本机吗」；
  `ls-remote` 多一次出网，离线或凭据失效时它返回的是「判不了」，而判不了既不能当拒也不能当放行 ——
  派单路径上多一个只能降级成「跳过」的判据，等于把硬闸变成软提醒。
- 代价（已知缺口）：远端有同名分支、台账却没记过的单看不见 —— 本判据放行，`git worktree add -b` 照旧从当前 HEAD
  建分支。这个方向只会多出一条与远端分叉的本地分支，不丢提交；要收这个口子得单独一次出网探测，属另一档取舍。

## 反证（`node --import ./test/helpers/coordinate-home.mjs --test --test-isolation=none test/worktree-published-rebuild.test.mjs`）

现场一律取清理链真正会跑的状态（`status=DONE` + `remoteMerged=true` + `headSha`/`prNumber` 在册，
分支与副本都被扫掉）—— 一审用的 `status:'REVIEW'` 与真实清理现场不一致，所以照不到 DONE 那条缺口。

- ① 副本层：DONE 已推送单 + 分支与副本都没了 → `BRANCH_PUSHED_ALREADY`，一条分支都不建、不起会话；
- ② 反证 ①：分支上还有未合并提交、只拆了副本目录 → 重派复用分支，`main..issue-N` 计数不减；
- ③ 反证 ①：同一现场派审校 → 派单前就拒，不产生 reviewer 会话、不落 `review` / `reviewerChildId`；
- ④ 入口层：DONE 单走 `dispatchSubmitAction` → `ISSUE_ALREADY_CLOSED`，台账不动、一条分支都不建；
  中止单（`closedReason=abandoned`，无 `headSha`/`prNumber`）同样被拦，回执给的是 `set status=READY` 重开出口。
- ⑤ 台账损坏/不可读：实体面读不出来（`.json` 是目录，改名留档也留不成）→ `LEDGER_UNREADABLE`，
  不建分支、不起会话；同一现场换成「坏行已被上一次读盘改名成 `.json.bad-<ts>`」也照样拒 —— 这条是
  跨次可判的证据，不只认本次读盘的 `readErrors`。

注掉判据的对照（两条判据一起注掉 = 二审复现的原现场）：

| 注掉的判据 | ① 副本层 | ② 复用 | ③ 审校 | ④ 入口层 | ⑤ 台账坏 |
| --- | --- | --- | --- | --- | --- |
| 都不注（本单交付） | 绿 | 绿 | 绿 | 绿 | 绿 |
| 副本层注掉（恢复 `catch { return null }` / 已推送判据注掉）+ 入口层注掉 | **红**（`ok:true`、空分支已建出来） | 绿 | **红**（`actual REVIEW_EMPTY_DIFF`） | **红**（`actual BODY_NO_PLAN`：一路走到施工单校验都没人拦） | 绿（不涉及） |
| 只注掉 `prepareIssue` 的 DONE 闸 | 绿 | 绿 | 绿 | 绿（工具入口自己还有一道） | 绿 |
| 只注掉 `LEDGER_UNREADABLE` 那条（退回 fail-open） | 绿 | 绿 | 绿 | 绿 | **红**（两段都是 `ok:true`、分支照建） |

只注掉入口层时 ④ 会退到副本层的 `BRANCH_PUSHED_ALREADY`（仍拒，但拿不到 `ISSUE_ALREADY_CLOSED` 那条更根本的答案），
只注掉副本层时 ①③ 红、④ 绿 —— 两道各有一条用例指着，删任何一条都不会静默放过。三审补的第三条：
注掉 `prepareIssue` 的 DONE 闸 → `test/closed-write-guard.test.mjs:212` 立刻拿回
`BRANCH_PUSHED_ALREADY`（就是它把 main 打红的那次），所以这条闸的对照用例在既有契约里，不必新增。
