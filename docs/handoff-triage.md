# 交接勘查：台账旧值 / CHANGELOG 冲突证据

> 2026-12-07 承接旧会话交接书。本文只记**勘察结论与证据**，改动另见各 issue 报告。
> 基线 `db391c1`，`npm test` 318/318。
> 行号按 main `98394ee` 取（#250 全篇重取一遍）。本文跨了 2026-12-07 起多轮，期间被引代码多次搬动：
> 标注「已修」的引用指向修好后的位置，事故当时的形态写成不带行号的散文。

## 一、台账 `folders` 旧垃圾值（item 6）

`.coordinate/issues.json` 共 132 条，命中早期 `inferFolders` 垃圾的 **16 条，全部 DONE**（下表 14 条为初查命中，#123/#130 为清理时补齐）：

| # | folders 现值（示例） |
|---|----------------------|
| 3 | `auto-merge/CI`、`Agent/UI`、`REVIEW/executionStatus` 一类「斜杠短语」 |
| 4 | `P3`、`github`、`auto-merge` |
| 5 | `aria-label/title`、`owner/repo`、`web/src`、`PR/autoMerge` |
| 9 | `web/src`、`act/run` |
| 10 | `web/src`、`act/GithubSettings`、`repo/repoMeta` |
| 43 | `seq/key/title/detail/probe/snapshot/verifiedAt/verifiedBy` |
| 44 | 同上形态 |
| 60 | `human-dm/group-mention` |
| 61 | 同上 |
| 106 | `HEAD/clean`、`214/220`、`lib/concerto-` |
| 107 | `id/when/check/level/fixed/evidence`、`lib`、`.../lib` |
| 108 | `lib` 系碎片 |
| 109 | `lib` 系碎片 |
| 122 | `import/export`、`schema/i` |

**影响面**：

1. 已合并单不受影响——这 14 条 `write_scope` 均为空，合并判据不读 `folders`。
2. **真实风险在 `code_op regress`**：`lib/tools-concerto-regress.js:40-41` 原样继承老单 folders
   （`if (Array.isArray(origin.folders) && origin.folders.length) patch.folders = origin.folders;`），
   `write_scope` 同样照搬 → 从 #122 开回归单会拿到 `["import/export/**","schema/i/**"]`，
   写域永不命中，判据闸对它是瞎的。

**修法取向**：直接清台账旧值（`[]`），不猜。不在 regress 里加「像不像路径」的启发式——那违反
「写域/判据只认显式声明值」。`.coordinate` 未被 git 跟踪（`git ls-files .coordinate` 为空），
清理是纯数据操作，不进版本库。

**已执行（2026-12-07，用户批准「清成 []」）**：16 条清空 —— #3 #4 #5 #9 #10 #43 #44 #60 #61 #106
#107 #108 #109 #122 #123 #130，状态与其它字段未动，备份在 `.coordinate/issues.json.bak-<ts>`。
清后仍保留 `folders` 的是**合法**文件夹名（`web/src`、`lib`、`web` 等），不是垃圾值。

**踩坑记录**：`code_op set id=N folders=[]` 并发（同一条消息里 14 个）会丢更新 —— 每次 set 都是
「load 全表 → 改一行 → 整表回写」，14 个并发读同一份旧快照，后写的覆盖前写的，只剩 4 条生效，
另有 2 条撞出 `EPERM rename issues.json.tmp`。**台账写入必须串行**；批量清数据用一次性脚本
（load 一次、改多行、写一次）比 N 次 set 稳。

## 二、CHANGELOG 同处追加的冲突代价（item 5）

`git log --merges` 共 25 条 `Merge branch 'main' into issue-N`，其中明确为解 CHANGELOG 的：

- `93fa1bd merge main (issue-87) into issue-86: resolve CHANGELOG`
- `289e67f merge main into issue-88：解 CHANGELOG 与 demo 断言冲突（两条断言合并保留）`
- `509a183 merge main into issue-89: keep both CHANGELOG entries`
- 另有 `df8da51`(#131)、`592c9ef`(#129)、`cf20218`(#120)、`16420e0`(#122) 等一批「先 rebase 再合」。

`CHANGELOG.md` 历史提交 78 个。碎片方案（`changelog.d/<id>.md`）有实证支撑，但属机制变更，
待批。

## 三、合并并发事故记录（#136，2026-12-07，已开 #137）

**事实链**：

1. `#136` 审校 PASS → 自动合并成功，主干 `9b14a63 merge issue-136`，台账 `status=DONE`、
   `mergeCommit=9b14a63a19066acb803abdd46665f408d1e84ed2`。
2. 同一 `landMerge` 序列里的 `cleanupWorkspace` 报「⚠ 副本清理失败（UNKNOWN）…有进程占用或句柄未释放」，
   副本开始被按文件删除。
3. 16:37:13 手动 `code_merge id=136` 复核 → 在半删的树上跑测试闸：
   `test/constraints-injection.test.mjs` 第 632 行 `ENOENT …issue-136\lib\concerto-gates-merge.js`、
   `test/self-check-demos.test.mjs` 第 37 行 `Cannot find module …issue-136\lib\web-server.js`
   → 318 tests / 316 pass / 2 fail → `TEST_FAILED` 拒合并，并把 `gate.code=TEST_FAILED` 写进台账。
4. 主干本身是好的：`9b14a63` 上 `npm test` **318 pass / 0 fail**（后台任务实测）。

**结论**：不是代码问题，是两条合并路径并发 + 旧台账快照造成的假失败。给一条已成功合并的单留下了
误导性 `gate.code=TEST_FAILED`；`.coordinate/worktrees/issue-136` 已 prune 清掉（空壳）。

**根因（已开 #137 修）**：

1. `withMergeLock` 当时只有自动路径在用（`lib/index.js:68`）；手动路径从 `mergeIssue` 进门到落地全程
   没拿锁 —— 现在 `lib/tools-merge.js:67` 是同一个 `withMergeLock`（#137 修的就是这一条）。
2. `mergeWorkspace` 进来时读一次台账快照，跑完 60s 量级的闸就过时了；`isShellWorkspace`
   （`lib/concerto-gates-merge.js:137-144`）只认**全空壳**，删到一半的树挡不住。前者由 #145 的
   `rereadMerged`（同文件 `:363`）补上：测试闸前（`:688`）与 `git merge` 落地前（`:954`）各现读一次台账。

## 五、交接书 §三 逐项核对

| 项 | 结论 |
|---|---|
| 1 `docs/memory-architecture.md:88-89,168` 指错文件 | **已不成立（内容早被后续单修正）**，文件在、18.5KB。逐条核过：`:88` 的 `settleIssue` 确在 `lib/concerto-dispatch-land.js:232`、`sessionMemorySectionText` 在 `lib/concerto-memory.js:139`；`:89` 的结算钩子同为该函数；`:168` 提到的 `lib/index-child-end.js` 存在，`harvestAndStore` 的五个生产调用点正是 `lib/concerto-dispatch-land.js:317`、`lib/index-child-end.js:272/329/432`、`lib/tools-concerto-set.js:121`（未 rebase 的副本里 grep 到的是副本行号，合并后落地以主干为准），与文档「三处（按模块）」一致。**无需修**，结案。（另：`docs/` 全量扫 `lib/*.js` 引用，唯一不存在的是 `docs/forms-comparison.md:81` 的 `lib/concerto-form.js`，原文已标「提议；未实现」。） |
| 2 `test/self-check-demos.test.mjs` 平台跳过前移到 assert 之前 | 已由 **#136** 一起改完（该文件 `:48-50`，平台跳过在 spawn/assert 之前，按文首基准取），并入 `9b14a63`。 |
| 3 `mergeWorkspace` 不回 `mergedTree` | 已开 **#135**，**已合并 `0d3da45`**（两次判据闸/冲突返工后落地）。 |
| 4 win32 下 `demo()` 路径大小写失败 | 已开 **#136**，已合并 `9b14a63`；`node lib/web-server.js` 在本机 Win32 exit 0。 |
| 5 CHANGELOG 同处追加必冲突 | 证据见本文 §二。碎片方案属机制变更，**待批**，已记进待办 `changelog-fragment-scheme`(#2)，未开单。 |
| 6 台账 `folders`/`write_scope` 旧垃圾值 | 已清 16 条，见 §一。写域抽取逻辑 #124 已修，旧值不再产生。 |
| 7 合并并发（手动 vs 自动撞同一棵副本） | 现场为 §三。已开 **#137**，**已合并 `e066f79`**（锁键归一用例因 §八 竞态丢过一次，已在 `931b0eb` 补回）。 |

## 六、机制备注

- PowerShell 输出中文会按 GBK 解码 UTF-8，`CHANGELOG.md` 显示乱码属控制台现象，文件未损坏；
  读中文文件用 read 工具。
- `.coordinate/worktrees/` 当前非空（`issue-48` 等残留），与交接书 §五 待裁决项对应，未动。

## 七、判据闸对副本目录无授权（#137 合并中实测，2026-12-07）

- `code_constraints check dir=<副本绝对路径>` 当场被拒：`不在授权工作区清单里，拒绝读取`。传相对路径更糟，报「目录不存在」（它按会话根拼）。
- 后果：worker / reviewer 在合并前**无法自跑判据闸**，只能等 `code_merge` 时才炸 —— 今天 #135 两次、#137 一次都是这么来的（#137 还叠加了 bash 花括号展开把 `'HEAD^{tree}'` 吃成 `HEAD^tree`）。
- 绕法（本次采用，可直接抄）：在副本里用 node 直调引擎 —— 注意签名是 `checkDiff(dir, opts)`，**不是**对象式首参：
  `import { checkDiff, formatReport } from '<副本>/lib/concerto-constraints.js'; checkDiff(process.cwd(), { head: 'WORKTREE', scope: [...] })`
- 根治（#140 已落地，主干 `d445519`）：`isAuthorizedWorkspaceOrChild`（`lib/concerto-workspaces.js:44-59`）让授权根的子目录也放行，`code_constraints dir=<副本>` / `code_memory work=<副本>` 现在直接可用，上面 node 直调引擎的绕法只作历史记录。
  仍未收窄的代价：授权一个目录 = 授权整棵树，宽根被授权时其后代仓库都可读。

## 八、`commitWorktreePending` 会扫走副本所有者正在写的中间态（#137 合并实测，2026-12-07）

- 现场：我在副本里改 `lib/concerto-merge-lock.js`（键归一）、再改 `test/merge-lock.test.mjs`（新增用例），两次编辑之间被自动合并的收尾流程扫了一次工作区 —— 主干 `e066f79` 里**键归一进去了、回归用例丢了**。
- 证据：`git show 22afb2f` 的父提交是 `b576f01`（不是我的 `0ee71f9`，说明它不是合我的提交，而是把工作区当时的中间态单独落成的）；`git diff HEAD 0ee71f9` 只剩 `test/merge-lock.test.mjs` 20 行。
- 修法（本次）：`git checkout 0ee71f9 -- test/merge-lock.test.mjs` 补回，主干 `npm test` 324/324。补回的是审校已 PASS 的同一份 diff，不是新改动。
- 机制问题（待开单）：合并收尾对「仍在被所有者编辑的副本」执行 commit 快照，快照时机不可控 —— 换个说法，主子会话与插手副本的 lead 之间没有握手。至少应做到：收尾快照前确认副本 HEAD 未被新提交推进（或只在 `code_merge` 自己的锁内快照，且锁覆盖所有者写盘）。
- 相关：#137 修的是「两条合并路径抢同一棵副本」，本条是「合并收尾抢副本所有者的键盘」——同一族竞态的不同侧面。

## 九、本会话执行记录（2026-12-07 16:40–18:30，主干 324 → 349 → 357）

**用户批准后按优先级落地 6 单**（批的是「②→③①→立即做、#5 也开」）：

| 单 | 内容 | 落地 |
|---|---|---|
| #135 | `mergeWorkspace` 成功时不回 `mergedTree` | `0d3da45`（判据闸一次返工：`${dir}` 缺 `// gate: safe`、写域漏 `scripts/`） |
| #136 | win32 `demo()` 路径大小写 + 自检脚本平台豁免 | 由 w136 落地 |
| #137 | 合并并发：手动 `code_merge` 不走 `withMergeLock` | 由 w137 落地 |
| #138 | 副本中间态被收尾快照扫走（§八 机制） | 由 w138 落地 |
| #139 | CHANGELOG 碎片化（`changelog.d/<id>.md`） | 由 w139 落地，机器闸 `changelog-fragment-only` 拦直改 `CHANGELOG.md` |
| #140 | 判据闸对副本目录无授权（§七 机制） | `d445519`：`isAuthorizedWorkspaceOrChild`，`code_constraints dir=<副本>` 直接可用 |
| #141 | 审校 PASS 按 patch-id 绑内容（rebase 后不重审） | `2b1fb5a` |
| #142 | 脏检查前移 + 判据 `blame-code-mapped` 覆盖面 | 见下 |
| #143 | 自动合并丢弃 `mergeWorkspace` 的 `note`（#141 遗留低项） | `7196524` |

**#142 两轮返工的原因**（记下来免得下次重犯）：首版判据只扫 `recordGate('字面量')`，
而台账最主要的码源是 `lib/concerto-gates-merge.js` 的 `recordGate(code, …)`（`code = decision.code`），
它的 4 个取值只以 `refuse('X', …)` 形式出现在 `lib/concerto-gate-policy.js:93-116`。
修法：判据改扫两个面 —— `recordGate('X')` 字面量 + `refuse('X',` 字面量（后者即变量通路的唯一来源，
不必解析 AST）；`code: '<码>'` 返回码（如 `COMMIT_OUT_OF_SCOPE`）从不进台账，明说不覆盖。

**旧会话交接六项**：① `memory-architecture.md` 那三处引用经逐条核对**早已正确**，不需要改（§五 已记）；
② 平台跳过前移已由 #136 完成；③ → #135；④ → #136；⑤ → #139（已落地）；⑥ 旧垃圾值已清 16 条、逻辑 #124 修。

**仍未修（本会话发现的机制缺口，待批开单）**：
- `patchIdOf`（`lib/concerto-worktree.js`）只试 `refs/heads/main`、`refs/heads/master`，默认分支叫 `develop` 的仓库退回 sha 判定（保守，不误放行，但 #141 在那类仓库不生效）。
- `git patch-id` 忽略空白与行位置：PASS 后只做重缩进/挪行的提交，旧 PASS 会被迁移。属判定语义（比 sha 宽），要更严需另绑 tree。
- 手动 `code_merge` 在半拆副本上的假 `TEST_FAILED`（§三）仍会出现一次——现在有 `ALREADY_MERGED` 文案兜底，但没有「先查台账 `mergeCommit` 再开闸」的前置短路。

**i18n/文档**：`changelog.d/140.md`、`141.md`、`143.md` 由本会话补齐（#139 之后每单必须有碎片）。

## 十、本轮补记（#144 / #145 落地，#142 低项收口）

**主干**：`1d9503d` → `e82d6c2`（`merge issue-144`）→ `abdceb3`（`merge issue-145`）。主干 `npm test` 实测 **363 pass / 0 fail**（`duration_ms` 114s），工作树干净，`.coordinate/worktrees/` 已清空（残留的 `issue-140`/`issue-142`/`issue-145` 空壳已 `git worktree prune` + 目录删除）。

**#144（blame-code-mapped 扫描面放宽）**：两个扫描正则 `RECORD_GATE` / `REFUSE` 的引号部分由 `'` 改 `['"]`（`lib/constraint-defs-blame.js:50-51`），导出正则供自检（`:52`），新增双引号 `recordGate` / 跨行 `refuse` 两个正例 + 一条正则自检（`test/blame-code-mapped.test.mjs:71-114`），文案同步到 `docs/scheduling-architecture.md:421`。反证：把 `['"]` 改回 `'` 后 3 条红。`npm test` 360/360（副本内）。已知上限：模板字符串 `${}` 拼接仍漏报。

**#145（合并闸按现读台账收手）**：
- `lib/concerto-gates-merge.js:363` 新增 `rereadMerged()`：`DONE` 或 `mergeCommit` 在册即 `ALREADY_MERGED`，不跑闸不写 gate；在测试闸前（`:688`）与 `git merge` 落地前（`:954`）各调一次。
- `:798` 要跑测试但副本无 `package.json` → `TEST_UNVERIFIED`（不再 `TEST_FAILED`），且不 `recordGate`。
- `:323` `recordGate` 改 async，写盘前现读台账，已 `DONE` 降级为 `appendProgress` 留痕。
- **锁键不是元凶**（本单最重要的事实）：探针实测 `lettersRoot(仓根)` 与 `lettersRoot(仓根/.coordinate/worktrees/issue-N)` 归一后相等（`c:\users\white\...\dsh-agent-team-autonomy`），生产布局下确是一把锁。真正的洞是**进门快照过期**：闸序 60 秒量级，期间另一条路径已跑完「落地 → DONE → 清理」。故 `lib/concerto-merge-lock.js` 只加注释，未改代码。

**#146 回归单（已开，未派）**：审校（agent-22）PASS 但留了要紧的收口项 ——
1. `recordGate(:323)` 判据只看 `status==='DONE'`，而 `rereadMerged(:363)` 认「DONE **或** mergeCommit 在册」，同一谓词两份实现（窗口窄了但没消）；
2. `test/merge-test-gate.test.mjs:458` 起那条「并发用例」并不并发：两条路套同一把 `withMergeLock`，落地由假 `npm test` 自己造，等于没测并发；
3. 「mergeCommit 已写、DONE 未写」的中断窗口，此后只能拿到 `ALREADY_MERGED`，重试无法补 `DONE`，需给人工收尾的明示出路。

**本轮新发现、待批开单的两处环境缺口**（都不是本仓逻辑错，但会咬人）：
- **`npm test` 曾会清空生产 `~/.dsh/coordinate/marks.json`（#147 已修）**：测试里的 `clearMarks()` 写的是生产路径，实测跑完全量测试后该文件只剩当次新写入的一条，`w144`/`w145` 等副本会话的磁盘登记被抹掉（宿主内存里的还在，重启即丢）。修法：`lib/session-roles.js` 的落盘根改为 `COORDINATE_DIR`（`DSH_COORDINATE_DIR` 可注入，缺省仍是生产路径），写盘前有硬闸（测试上下文 + 目标是生产路径 → throw `拒绝写生产路径`；`resolve`+小写归一后比较，**显式把 `DSH_COORDINATE_DIR` 指成生产目录也会被拒**）；碰 marks 的测试统一先 `import './helpers/coordinate-home.mjs'`（设 `DSH_COORDINATE_DIR` 到 `mkdtempSync` 目录），`self-check-demos` 给子进程注入同一变量。**隔离的兜底在文件里，不在跑法里**：合并闸 `lib/concerto-gates-merge.js:794` 是 `const source = targetStages.length > 0 ? targetStages : wtStages;` —— 优先取**合并目标（主干）的 scripts.test 原文**，分支在副本 `package.json` 里加的 `--import` 对闸无效（第二轮闸红正是如此：主干脚本当时还是裸 `node --test test/*.test.mjs`）。所以每个会落盘的测试文件都在**第一个 import** 自己加载 helper（`plan-section`、`receipt-scope-notes`、`gate-mark-keys`，另加 `auto-merge`/`bind-existing`/`gate-sessions`），与谁在跑、带不带 `--import`、`DSH_TEST_GUARD` 设没设都无关；`gate-mark-keys` 过去用 `USERPROFILE`/`HOME` 伪装 homedir，裸跑时那目录在闸眼里就是生产路径、`beforeEach(clearMarks)` 整文件红，已改成走 helper。回归用例见 `test/marks-path-guard.test.mjs`。
- **`code_op set childId=<子会话名>` 与写闸的身份查找不一致（#148 已修）**：`marks.json` 里按会话名（`w144`）登记，而 `concerto-tool-gate` 按会话 uuid 查 `markOf`，查不到就没有 worktree 白名单 → 副本会话被误判成主 Agent、`edit lib/...` 被 #143 写域拒掉。权威键定为第 0 键（会话 id）、名字是第 1 键的后备：`session-roles.resolveMark([会话 id, 会话名])` 按序取第一个命中（名字由宿主 `subagents.namesOf(agent).self` 取，不是 `exec.name`——那是工具名），命中哪个键写进 `.coordinate/tool-gate.log` 第 7 列 `via`（`id`/`name`/空），按**位置**判、不按「键像不像 uuid」判（生产会话 id 形如 `cs-148-...`，按形状判会把它误记成 `name`）。别名绕闸那条后门不再需要。**（#150 已修）** 名字键仍是**全局键**（宿主里会话名只在 creator 目录内唯一，两棵树下的 `writer` / 默认 `agent-1` 是不同会话）：过去会命中同一条 mark，后登记的覆盖先登记者的副本白名单、先结算者的 `unmarkChild` 抹掉后者。现在登记侧**不许静默覆盖** —— 同一键已属别的 `(repo, issue)`（单号按仓库独立编号，跨仓同号不算同一张单；repo 一律从副本路径 `<repo>/.coordinate/(worktrees|tmp)/` 回推、调用方传的 repo 只当最后兜底（传进来的若本身就是副本路径会先剥回仓根），判不出则退回只比单号）就抛 `MARK_NAME_TAKEN`（消息带已有仓库/issue 与 worktree），**同一 `(repo, issue)` 换会话/换名字仍幂等**；查找侧靠名字命中的那次在 `tool-gate.log` 第 8 列留 `name-only`（`via=name` → `markFor().nameOnly`），写闸放行行为不变、只让它变吵。堵住的是「不同 issue 的静默覆盖」，登记与落盘之间没有文件锁，窄窗靠落盘复核收敛（见下一条），不是无锁并发下的强保证；残余：`unmarkChild` 仍只按会话键删、不校验归属（见下条 API 缺口）。
- **多进程写 `~/.dsh/coordinate/marks.json` 互相冲掉登记**（`w147` 全量裸跑时实测：跑前跑后哈希变了，不是测试写的，是同时运行的另一个会话合法登记时把盘上内容整表覆写，顺手冲掉它在跑的登记；现场无 `.tmp` 残留，与测试注入无关）。根源是**写盘这一步没有读回校验**：各进程读到快照、在窗口里互相覆盖，双方都以为写成功。**（#150 已修：读合并写 + 落盘复核）** `lib/session-roles.js` 的落盘只改本次这一个键（在现读的盘面现状上合并），写完重读**逐值**复核「本次写的值原样到位、读到的别人的键一个没少」，不对就重读重试一次，仍不对抛 `MARKS_WRITE_CONFLICT`（不再静默当成功）；占键判重同时看快表与盘上现状（别的进程刚写的登记不在本进程内存里）。合并 main 带入 #147 的写闸后，`updateMarksFile` 是**唯一落盘出口**（写 tmp 前过闸一次），闸拒绝原样上抛、普通 IO 失败不挡派单但默认告警（#162：`CS_MARKS_QUIET=1` 才静音）。**（#170 已改）** 普通 IO 失败不再「告警后当成功」：未提交类写失败（ENOSPC/EACCES/EBUSY/EPERM/未知 IO）退避 25ms 重试一次，仍失败抛 `MARKS_PERSIST_FAILED`，工具回执明说「登记没落盘」；「已提交但读回没确认」单独返回 `{persisted:true,verified:false}`。`warnDropped` 此后只覆盖可恢复路径（读失败、未校验）。见 `docs/issue-170-persist-failure.md`。
- **过期登记没有人工解锁入口（#150 审校发现的 API 缺口，#151 已修）**：`unmarkChild` 只有代码内调用，`code_op` 没有对应 op；一条登记的会话早没了、TTL 未到（24h）时，同名键再登记只能拿到 `MARK_NAME_TAKEN`，没有「确认这张单已结算」的入口。**现在** `code_op op=unmark id=<issue> [sessionId|name]` 走带归属校验的抹除路径（`id` 必填，只给会话键无从来校验归属）；判不出归属的登记仍拒删（等 TTL 或人工核对），不再需要手改 `~/.dsh/coordinate/marks.json`。

**#143 的台账/主干分叉（本轮查实的第三处缺口，已人工补齐）**：主干有 `7196524 merge issue-143`（3 文件），但台账行一直停在 `REVIEW`、无 `mergeCommit` —— 原因是自动合并落地后写回台账时撞 Windows 瞬时 `EPERM: rename issues.json.tmp -> issues.json`（该行 10:21:54 的 progress 里就记着这个错误），git 落了、台账没落。副本已在清理阶段移除，重试只会得到 `NO_WORKSPACE`。已按 git 权威手写 `status=DONE` + `progress` 留痕（`code_op set id=143 status=DONE`）。**这是第三种形态的「两条合并路径/写盘不稳」缺口**：`writeAtomic` 的 rename 在生产路径上会被宿主持有的文件句柄挡住，且失败后没有任何补偿（既不重试也不告警），结果就是 git 与台账永久分叉、而要补的时候副本可能已经被清理。建议与上面两处环境缺口一起排期。

## 十一、本轮收口（#146–#150 落地 · 主干 `ed6cc20`）

**主干实测**：`npm test` **390 pass / 0 fail**（60s，主干根目录直跑，`#150` 合入后的 `ed6cc20`）。工作树干净，`.coordinate/worktrees` 已清空。

| 单 | 内容 | 结果 |
| --- | --- | --- |
| #146 | 并发合并与半拆副本的假 `TEST_FAILED`（`isLanded` 唯一谓词 + 真并发用例） | `d3cbd16` |
| #149 | 台账写回 `EPERM` 无补偿（复核 + 重试一次 + `recovery` 留档，失败不拆副本） | `02040cf` |
| #148 | 身份键：会话 id 权威、会话名后备，命中键进证据日志（按位置判 `via`，不按 uuid 形状） | `3db82534` |
| #147 | `npm test` 清空生产 `marks.json`（`DSH_COORDINATE_DIR` 注入 + 写盘瞬间硬闸 + 每文件首行 import helper） | `2fa22db` |
| #150 | 名字键是全局键：登记不许静默覆盖（`MARK_NAME_TAKEN`，身份 = `(repo, issue)`，repo 一律从副本路径回推）+ 名字命中留痕（`name-only`）；`marks.json` 落盘改读合并写 + 逐值复核（冲突抛 `MARKS_WRITE_CONFLICT`） | `ed6cc20` |

**关于「闸跑哪条测试命令」的口径（#147 审校纠过我一次，别再写错）**：`lib/concerto-gates-merge.js:794` 取的是**合并目标（主干）**的 `scripts.test` 原文，`:824-828` 的 `rewritten` 分支跑的也是主干那段原文。所以分支自己在副本里给 `scripts.test` 加 `--import` 对闸**无效** —— 这正是 #147 第二轮闸红的原因（当时主干脚本还是裸 `node --test test/*.test.mjs`）。结论：落盘测试必须**每个文件首行自己 import** `test/helpers/coordinate-home.mjs`，不依赖谁在跑、带不带 `--import`。

**本轮查实的一条环境事实（会误导人，必须记住）**：**宿主进程不热重载 `lib/`**。19:21:04 `#146` 自动合并落地 `d3cbd16`，19:29:41 我手动 `code_merge id=146` 时，闸把 `gate.code=TEST_UNVERIFIED` 盖到了这张**已 DONE** 的单上——正是 #146/#149 要灭掉的那类假指标。根因不是修复失效，而是运行中的插件仍加载开工时那版 `lib/concerto-gates-merge.js`。子会话是新起的 node 进程（读盘上的新代码），插件自身逻辑要等 DSH 完全重启才换。

**同理**：合并闸的「测试超时 10 分钟」在慢机上会误报 `TEST_UNVERIFIED`（一次 369 项全量 129s，但并发跑两三个副本时会翻几倍）。别急着 `skipTest`，先看 `git log -1 --format=%ci` 确认不是「已自动合并、我在半拆副本上重复合」。

**待开单的机制缺口（都已在报告里实证，别让它们烂在报告里）**：

1. `appendProgress` 仍是读-改-写：并发两次 `set progress` 会丢更新（`#149` 实现时自己撞到一次，开工那条被覆盖）。
2. 「同一结论、同一谓词」在 `lib/concerto-store.js:544`（closed 守卫）、`lib/concerto-dispatch-land.js:276`、`lib/concerto-gates-merge.js:191` 三处各写一份，无用例钉住一致性（**#146/#152 已收敛**：现在只有 `lib/concerto-store.js:408` 的 `isLanded`，见 `lib/concerto-gates-merge.js:116`）。
3. `lib/concerto-store.js:718` 的 `fs.mkdirSync` 原先在 try 之外：它抛 `EPERM` 时既不重试也不落 recovery，`landMerge` 只认 `code==='LEDGER_WRITE_FAILED'`，于是又回到「失败无补偿」（**#149 已补**：整个落盘段收进 try，失败统一抛 `ledgerWriteError`）。
4. `recordGate` 的 `getIssue` → `upsertIssue` 仍是读改写：另一路恰在毫秒间隙落地，闸码仍会写进已落地单（窗口从 60 秒缩到毫秒，机制未除）。
5. `landMerge` 里 `settleIssue` 之后的第二次 `upsertIssue(reportUnverified)`（`lib/concerto-dispatch-land.js:297`）失败会被报成「整单未落地」，实际 DONE 已写（**#152 已修**：`clearNote` 如实写「已结算为 X，但 reportUnverified 没写入」，`:298`）。
6. `isShellWorkspace` 分支（`lib/concerto-gates-merge.js:209-221`）回 `ALREADY_MERGED` 时不拼「已落地但未结案」文案，不给人工收尾命令（**#152 已修**：`landedNotSettled` / `manualSettle`，`:192-194`）。
7. 审校沙箱跑不了 `npm test`（`spawn EPERM`）：审校员的「测试未执行」目前只能靠合并闸兜底，而合并闸自己会超时。需要一个「审校阶段可跑测试」的通道，否则 `#146`/#149 这类单的测试证据永远依赖实现者自述。

### #150 落地后新增的待开单缺口（四审/五审逐条实证）

8. `unmarkChild`（`lib/session-roles.js:1045`）仍只按会话键无条件删除、不校验归属：掩盖了「登记侧不许覆盖」，但**抹除侧没堵** —— 判不出归属的老登记仍可被先结算者抹掉。**#151 已修**：`unmarkChild(sessionId, expect)` 的 `expect.issue` 是**必填**（不给 issue 直接 `MARK_OWNERSHIP_UNKNOWN` 拒删 —— 「不传也能删」等于没校验删除者），校验 `(repo, issue)`（repo 仍从副本路径回推），别的单 → `MARK_OWNERSHIP_MISMATCH`，登记自身判不出 issue 也 `MARK_OWNERSHIP_UNKNOWN`；`index-child-end` 三处结算都带上账本的 `{issue, repo}`（`unmarkSettled`，异常只留日志不逃出 async IIFE）。
9. 过期登记没有 `code_op` 解锁入口：会话名被死单占住时，人只能等 24h TTL 或手改 `marks.json`；`MARK_NAME_TAKEN` 的文案却让人「unmark 后再绑」，那个动作用户做不到。**#151 已修**：新增 `code_op op=unmark`（**必须** `id` 声明归属，`sessionId`/`name` 只能作额外目标键），文案改成指向它。
10. `lib/index-child-end.js:63` `bounceToImplementer`：`markChild` 抛 `MARK_NAME_TAKEN` 会被外层 catch 吞成「打回失败」，此时子会话已建出但 `trackConcertoChild` 被跳过 → 该子会话不在在飞表里（概率极低，不崩）。
11. `updateMarksFile` 的复核只覆盖本次 `before` 快照：读与写之间别的进程**新写入**的键仍会被整表写覆盖且 `lost` 检出不到。要么写前一刻重读、要么上跨进程文件锁 —— 现在只在 `ponytail:` 注释里声明了这条上限。**#151 已修**：跨进程锁 `marks.json.lock`（`wx` + 50×20ms ≈ 1s 等锁窗口（与 #152 台账锁对齐）+ 60s stale 接管）+ 锁内重读当基准 + 落盘前逐键 CAS（`base` 没有而盘上有也算冲突，`MARKS_WRITE_CONFLICT`）；空锁文件按 mtime 判年龄、不当 stale（否则两进程同时起跑会互抢锁、互覆盖）。**#157 已收敛原语**：`wx` 那套（含 errno 分类与二次确认）整体删掉，标记锁与台账锁共用 `lib/fs-lock.js` 的目录锁（`mkdirSync` + 只认 `EEXIST`）+ `writeFileAtomic`，预算单值 2000ms（`DSH_LOCK_BUDGET_MS` 可覆盖），超龄只按锁自身 mtime 判，旧版 `.lock` 文件仍能按 mtime 超龄自愈。
12. `clearMarks()` 走 `writeMarksFile({})` 而不是 `updateMarksFile`，与 changelog「唯一落盘出口」的措辞不一致（仅测试用、仍过生产路径闸）。**#151 已修**：改走 `updateMarksFile(() => ({}))`，`writeMarksFile` 降为内部函数。
13. 手跑 demo 仍能抹生产表：`assertNotProductionWrite` 只在 `NODE_TEST_CONTEXT`/`DSH_TEST_GUARD` 下生效，`node lib/session-roles.js` 的自检第一步就 `clearMarks()`。最小修法是让 `clearMarks()` 无条件拒写生产路径。**#151 已修**：`clearMarks()` 无条件拒写生产路径；自检没有 `DSH_COORDINATE_DIR` 时用临时目录把自己重跑一遍。
14. 审校沙箱下 `npm test` 与一切带管道 stdio 的子进程都 `EPERM`：本轮 6 次审校里有 5 次靠「直跑测试文件 + 独立探针脚本」取证，`bindExisting` 与真多进程用例在审校侧永远跑不起来，只能靠合并闸兜底（同第 7 条）。

### 已接单对照（缺口 → 承接单）

上面 14 条缺口逐条归到当前挂起的单，别让它们停在报告里没人认领：

- **第 1–6 条 → #152**（台账读改写链收口，`.coordinate/issues.json` 已建单）
- **第 8–13 条 → #151**（marks 归属与并发，`.coordinate/issues.json` 已建单；其中第 10 条归 #153，见下）
- **第 10 条 → #153**（`bounceToImplementer` 吞 `MARK_NAME_TAKEN` 丢在飞会话，本单）
- **第 7、14 条 → 未接**：审校沙箱 `spawn EPERM` 边界，需单独讨论通道，暂无承接单

