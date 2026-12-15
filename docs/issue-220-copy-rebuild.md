# #220 副本被拆后 dispatch 起死会话、失败清理连分支一起删

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。测试文件路径原样保留当时的
> Windows 写法，但分隔符改成 `/`，否则按 `path:line` 解析不到文件。

## 现象

派单时台账 `worktree` 字段有值就当副本存在（走「复用」），于是副本目录被拆掉之后仍起一个 `cwd` 指向不存在目录的子会话：开工第一秒死，`report`/`progress` 双空，台账落 `FAILED`。紧接着失败清理把 `issue-<id>` 的 worktree **连分支一起删掉**，下一次 dispatch 拿着台账里那个死路径再死一次 —— 该单进入不可自愈状态（#219 实测四连死）。

## 根因

1. **只看台账、不看盘**：复用分支没有前置盘上校验，`ensureWorktree` 只在新建路径上跑 `git worktree add`。
2. **清理删得比记录快**：启动失败时把目录与分支一起移除，但台账 `worktree` 字段不清，留下「指向不存在副本」的状态，被下一次 dispatch 当成有效副本。
3. **失败现场只有一句「子会话失败」**：人无法区分是模型挂、额度挂还是副本缺。

## 改法

| 点 | 位置 |
| --- | --- |
| 复用前先问盘：`.git` 存在 + `git -C … rev-parse --is-inside-work-tree` 成功 + 分支名必须等于 `issue-<id>` | `lib/concerto-worktree.js:257`（`probeCopy`） |
| 校验不过 → 走 `makeWorkspace()` 重建（分支在就 `worktree add <path> <branch>`，分支没了就从 base 建）→ 重写台账 → 回执 `COPY_REBUILT` | `lib/concerto-dispatch-run.js:179`–`190`，`lib/concerto-dispatch-run.js:199`、`:259` |
| 启动失败清理只拆目录：`cleanupWorkspace(..., keepBranch: true)` | `lib/concerto-dispatch-send.js:294` |
| `keepBranch` 语义：`keep = keepBranch === true \|\| (!force && unmerged > 0)` | `lib/concerto-worktree.js:541`–`549`（`removeWorktree`）、`lib/concerto-worktree.js:482`（`cleanupWorkspace`） |
| 子会话自然结束（异常/失败结算）也按同一口径保留分支 | `lib/index-child-end.js:407` |
| 回执与工具文案带原因码 | `lib/concerto-dispatch-send.js:323`（`SPAWN_FAILED`）、`lib/tools-concerto-dispatch.js:146`–`148`、`lib/tools-concerto-dispatch.js:194` |

原因码口径：`COPY_MISSING`（副本不可用）、`COPY_REBUILT`（本轮重建了副本）、`SPAWN_FAILED`（会话没建出来）。

**偏离施工单说明**：施工单第 3 点要求失败回执带 `SPAWN_FAILED` 作为原因码，但 `code` 字段是 #154 的对外契约（`START_FAILED` 已被多个调用方与用例断言）。这里的做法是 **`code` 保持 `START_FAILED`，原因码另开 `copyCode: 'SPAWN_FAILED'`**，用户可见文案里也写上「（副本原因码 SPAWN_FAILED）」。理由：改 `code` 会让已有断言与外部判据静默变红，而信息量并不因此增加。

## 用例（`test/dispatch-copy-rebuild.test.mjs`，4 条）

| 用例 | 断言要点 |
| --- | --- |
| ① 目录被拆、分支还在 | `mode=reuse`、`copyCode=COPY_REBUILT`、盘上 `.git` 回来、台账指针指向它、分支仍只一条 |
| ② 目录与分支都被删、台账无「干过活」痕迹 | `COPY_REBUILT`；重建后副本 `rev-parse HEAD` === 仓库 `rev-parse main`（从 base 起，没接旧历史） |
| ③ spawn 必失败 | `code=START_FAILED` + `copyCode=SPAWN_FAILED` + `rolledBack`；目录没了、`issue-<id>` 分支在、台账 `worktree === ''` |
| ④ 副本目录在、但挂在别的分支上 | 仍判不可用 → `COPY_REBUILT`，重建回本单自己的路径，别人的副本一动不动 |

全量：`npm test` → **696 / 696 pass**（基线 692 + 本单 4 条）。

## 反证（逐条贴输出）

**A. 注掉盘上校验（`probeCopy` 直接返回 ok）→ ①、④ 必须红。**

```
✖ #220 ① 目录被拆、分支还在 → 重建副本，回执 COPY_REBUILT
  AssertionError [ERR_ASSERTION]: 回执必须带原因码：{...}
    actual: undefined, expected: 'COPY_REBUILT'
（测试位于 test/dispatch-copy-rebuild.test.mjs 第 88 行）

✖ #220 ④ 副本目录在、但挂在别的分支上 → 仍判不可用并重建
  AssertionError [ERR_ASSERTION]: 挂在别的分支上的副本不算可用：
    {"ok":true,"mode":"reuse","childId":"cs-220-a4","worktree":"...\\issue-22005",...}
    actual: undefined, expected: 'COPY_REBUILT'
（测试位于 test/dispatch-copy-rebuild.test.mjs 第 175 行）
```

④ 的红不只是「少了原因码」：回执里 `worktree` 真的是 `issue-22005`（别的单的活副本），也就是老代码会把本单派进别人的副本里 —— 这正是死会话与串单的来源。

**B. 把「失败清理只拆目录」改回「连分支删」（`keepBranch: false`）→ ③ 必须红。**

```
✖ #220 ③ spawn 必失败（会话没建出来）→ 目录拆掉、分支保留、台账指针置空
  AssertionError [ERR_ASSERTION]: 分支必须保留（下次重建的依据）
    actual: '', expected: /issue-22003/
（测试位于 test/dispatch-copy-rebuild.test.mjs 第 149 行）
```

反证已还原（现在源码里分别是正常 `probeCopy` 与 `keepBranch: true`），还原后全量重跑 696/696 绿。

**C. 自指判据闸**：新增的两处 `git -C "${worktree}"` 被 `shell-template-injection` 判为自指命中，走了 `// gate: safe` 出口（`lib/concerto-worktree.js:262`、`:269`，理由：`worktree` 是台账记录的副本绝对路径或本模块 `join(dir,'.coordinate/worktrees',…)` 拼出，双引号包裹、不接工具入参）。`node scripts/self-check-constraints.mjs` → PASS。

## 四段实测

> 跑法：临时脚本（取完即删）走真实 `dispatchIssue`，仓库是 `mkdtempSync` 现建的临时 git 仓库（`git init -b main` + 一个 base commit），台账与身份标记用生产代码 `prepareIssue` / `markChild` / `upsertIssue` 摆好。

### ① 重建前后 `git worktree list`

```
--- 重建前 ---
$ git -C <repo> worktree list
C:/Users/White/AppData/Local/Temp/cs-220-ev-rebuild-sPRc2x                                   3906101 [main]
C:/Users/White/AppData/Local/Temp/cs-220-ev-rebuild-sPRc2x/.coordinate/worktrees/issue-22901 3906101 [issue-22901]
$ git -C <repo> branch --list "issue-22901"
+ issue-22901

--- 拆掉目录后（台账仍指着它 —— 老代码就这么起死会话） ---
$ git -C <repo> worktree list
C:/Users/White/AppData/Local/Temp/cs-220-ev-rebuild-sPRc2x 3906101 [main]
$ git -C <repo> branch --list "issue-22901"
issue-22901

--- 重建后 ---
$ git -C <repo> worktree list
C:/Users/White/AppData/Local/Temp/cs-220-ev-rebuild-sPRc2x                                   3906101 [main]
C:/Users/White/AppData/Local/Temp/cs-220-ev-rebuild-sPRc2x/.coordinate/worktrees/issue-22901 3906101 [issue-22901]
$ git -C <repo> branch --list "issue-22901"
+ issue-22901
```

回执：

```json
{"ok":true,"mode":"reuse","copyCode":"COPY_REBUILT","worktree":"C:\\Users\\White\\AppData\\Local\\Temp\\cs-220-ev-rebuild-sPRc2x\\.coordinate\\worktrees\\issue-22901"}
```

### ② 台账 `worktree` 字段前后值

```
--- 重建前 ---            台账 issue #22901.worktree = "...\\.coordinate\\worktrees\\issue-22901"
--- 拆掉目录后 ---        台账 issue #22901.worktree = "...\\.coordinate\\worktrees\\issue-22901"   ← 老状态：指向不存在的路径
--- 重建后 ---            台账 issue #22901.worktree = "...\\.coordinate\\worktrees\\issue-22901"   ← 盘上确实又有了（existsSync(.git) = true）
```

（路径字符串没变 —— 变的正是「它现在指向一份真实存在的副本」。施工单要的对比就是这一点。）

### ③ 启动失败清理后

```
回执 = {"ok":false,"code":"START_FAILED","copyCode":"SPAWN_FAILED","rolledBack":true}
回执 reason 尾段 = 起子会话 cs-22903-mxhe99bb-1 失败：spawn boom。写者位已按领取前快照整体还原（台账 childId/status、新会话登记都没留痕），可直接重派；副本目录已移除、分支 issue-22903 保留、台账副本指针已置空（分支在，可直接重派）。

--- 启动失败清理后 ---
$ git -C <repo> worktree list
C:/Users/White/AppData/Local/Temp/cs-220-ev-spawn-K8Dh5F a2c80cb [main]
$ git -C <repo> branch --list "issue-22903"
issue-22903
台账 issue #22903.worktree = ""
```

### ④ 该单分支的去向

① 场景：分支 `issue-22901` 全程只有一条，拆目录不掉分支、重建复用同一条（重建后 `worktree list` 里 `[issue-22901]` 回到原位）。
③ 场景：分支 `issue-22903` 留着，台账指针置空 —— 下次派单会命中 `probeCopy` 的 `COPY_MISSING`（台账无路径）并**从已有分支重建**，不再起死会话。

## 遗留（本单没做，已写进 #220 的 progress 作为后续口径）

- **`RATE_LIMIT` 单独归类**：上游 429（`serves 2 conversations already`）导致的秒死不等于副本损坏，本单的 `SPAWN_FAILED` 仍是通用类别；分类别分叉清理需要读会话失败原因（`assistant/attempt` 的 `failure.message`），不在本单纯逻辑范围内。
- **重试窗口太短**：插件内置 `llm/retry` 是 500ms→10s 共 5 次（≈15s），短于上游 30 分钟空等期，等于不重试。这是宿主/插件配置层，需另单。
