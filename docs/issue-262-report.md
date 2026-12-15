# #262 写点普查报告（8 个状态各自的写点清单）

> 只读普查：本单不动 `lib/`、不动任何闸，产出是 `docs/state-machine-redesign.md` §3.1 那张表 + 本报告。
> **行号口径**：行号按本单提交 `86fcb3e` 取（与 `docs/state-machine-redesign.md` 文首 banner 同源；`lib/` 在该树与之后各树上内容相同，本轮只改文档）。本报告**不写**自指行号与插入/删除行数 —— 需要 `docs/state-machine-redesign.md` 自身的位置时按落地提交现取：`git show <commit>:docs/state-machine-redesign.md | grep -n '^### 3\.3'`。
> 逐值计数在 §1，分类汇总在 §2，与 `lib/concerto-store.js` 注释、§0/§2/§3 文档、#255 对账报告的矛盾在 §3、§4。

## 1. 普查命令与原始输出

`status: '<X>'` 字面量普查（8 个值逐一贴，含 0）：

```powershell
cd <repo>
foreach ($s in 'READY','RUNNING','PLANNING','AUDITING','APPROVING','REVIEW','DONE','FAILED') {
  $n = @(git grep -n --no-color "status: '$s'" -- lib scripts |
        Where-Object { $_ -notmatch '(^|[/\\])(test|demo)' -and $_ -notmatch 'tools-demo|watcher-demo|open-items-demo' }).Count
  "$s`t$n"
}
```

原始输出（已排除 `test/`、`*demo*` 路径）：

```
READY	16
RUNNING	23
PLANNING	0
AUDITING	0
APPROVING	5
REVIEW	19
DONE	26
FAILED	10
```

宽松口径（`status: *'<X>'`，把注释里的 `status:'X'` 也算进来）只多出注释命中，结论不变：

```
READY	17   RUNNING	25   PLANNING	0   AUDITING	0
APPROVING	5   REVIEW	20   DONE	27   FAILED	10
```

字面量命中里还有 `demo()` 自检与自检夹具，按各文件的 `demo` 起始行切掉（`lib/remote-store.js:327`、`lib/remote-sync.js:187`、`lib/auto-merge.js:63`、`lib/remote-outbox.js:303`、`lib/concerto-github.js:78`、`lib/concerto-heartbeat.js:283`、`lib/concerto-roles.js:283`、`lib/concerto-store.js:871`、`lib/concerto-outcome.js:82`、`lib/concerto-live.js:194`、`lib/concerto-receipt-notes.js:68`、`lib/concerto-reconcile.js:94`、`lib/concerto-tool-gate.js:379`）。切完的**生产命中**逐条：

| 值 | 原始 | 生产命中 | demo/夹具 |
|---|---|---|---|
| `READY` | 16 | `lib/remote-store.js:170`、`lib/remote-sync.js:155`、`lib/concerto-dispatch-send.js:216`、`lib/concerto-store.js:545`、`lib/tools-concerto-regress.js:38`、`:82`、`lib/watcher-remote.js:72` | 9 |
| `RUNNING` | 23 | `lib/concerto-dispatch-bind.js:121`（注释）、`:126`、`:130`（返回值）、`lib/concerto-dispatch-send.js:401`、`:452`、`lib/tools-concerto-set.js:435` | 17 |
| `PLANNING` | 0 | —（无） | 0 |
| `AUDITING` | 0 | —（无） | 0 |
| `APPROVING` | 5 | `lib/concerto-gate-policy.js:126`、`:139`（均为 `decideRelease` 返回值）、`lib/concerto-gates-merge.js:635` | 2 |
| `REVIEW` | 19 | `lib/index-child-end.js:276`、`:334`、`lib/concerto-gate-policy.js:202`（自检输入 `const input`）、`lib/concerto-gates-merge.js:605`、`lib/concerto-pr-create.js:41` | 14 |
| `DONE` | 26 | `lib/concerto-gate-policy.js:9`（JSDoc）、`:149`（返回值） | 24 |
| `FAILED` | 10 | —（无） | 10 |

**字面量 → 写点的换算**（这是本单最容易漏的一步：`grep "status: 'X'"` 抓不到计算式写入）：

| 值 | 字面量真写点 | 扣掉的非写点 | grep 抓不到、需另找的写点 | 表内合计 |
|---|---|---|---|---|
| `READY` | 6（`remote-store:170`、`send:216`、`store:545`、`regress:38`、`regress:82`、`watcher-remote:72`） | `remote-sync:155`（action 里 `status: 'READY'` 字面量，落盘经 `lib/watcher-remote.js:72` 的 patch，即 §3.1 的 ④；**不是独立写点**） | `lib/concerto-dispatch-bind.js:302`/`:315-316`（`nextStatus` 计算式）、`lib/concerto-reconcile.js:35`（`issue.status = 'READY'` 赋值，无冒号）、`lib/remote-sync.js:181`（`setStatus(local, 'READY')` 的**实参**，`status: 'READY'` grep 抓不到；action 由 `lib/watcher-remote.js:67` 的 pass-through patch 在 `:106` 落盘，与 `DONE` 的 `:67` 同一行不同分支） | **9** |
| `RUNNING` | 4（`bind:126`、`send:401`、`send:452`、`set:435`） | `bind:121`（注释）、`bind:130`（返回值） | — | **4** |
| `PLANNING` / `AUDITING` | 0 | — | 无（追了 `lib/` 全量 `status` 写入与 `upsertIssue` 调用面） | **0** |
| `APPROVING` | 1（`gates-merge:635`） | `gate-policy:126`/`:139`（返回值） | — | **1** |
| `REVIEW` | 4（`ice:276`、`ice:334`、`gates:605`、`pr:41`） | `gate-policy:202`（自检夹具） | `lib/concerto-dispatch-land.js:284`（结算表达式） | **5** |
| `DONE` | 0 | `gate-policy:9`、`:149` | `lib/concerto-dispatch-land.js:284`（合并支）、`lib/runtime.js:88` `cancelIssue()` → `:118-120` `settleIssue(..., { closedReason: 'abandoned' })`（落盘仍是 `:284` 的 `closedByReason` 支）、`lib/watcher-remote.js:67`→`:106`（远端回放） | **3** |
| `FAILED` | 0 | — | `lib/concerto-dispatch-land.js:284`、`lib/index-child-end.js:354` | **2** |

`PLANNING`/`AUDITING` 的「零」不只看字面量：凡 `status` 的写入都必经 `upsertIssue()` → `applyIssuePatch()` 或 §0 记的三处例外（`lib/remote-store.js` 新行直推、`lib/concerto-reconcile.js:35`、`lib/watcher-remote.js:106`），这三处写的都是 `READY`/远端结论，不产生这两个值。

## 2. 三值分类汇总

按 `docs/state-machine-redesign.md` §3.1 的口径（`settle:dispatch-land` / `settle:cancel` / `unlocated`，其中 `unlocated` = 不经 `settleIssue()` 落盘，**不表示查不到**）：

| 状态 | 写点数 | 分类 |
|---|---|---|
| `READY` | 9 | `unlocated`（9/9） |
| `RUNNING` | 4 | `unlocated`（4/4） |
| `PLANNING` | 0 | `unlocated`（零写点） |
| `AUDITING` | 0 | `unlocated`（零写点） |
| `APPROVING` | 1 | `unlocated`（1/1） |
| `REVIEW` | 5 | `settle:dispatch-land`（1/5）+ `unlocated`（4/5） |
| `DONE`（合并落地） | 1 | `settle:dispatch-land`（1/1） |
| `DONE`（取消/关单） | 1 | `settle:cancel`（1/1） |
| `DONE`（远端回放） | 1 | `unlocated`（1/1） |
| `FAILED` | 2 | `settle:dispatch-land`（2/2） |
| **合计** | **24** | 经 `settleIssue()` 落盘的只有 5 条（`REVIEW` ①、`DONE` 合并支、`DONE` 取消支、`FAILED` ①②；`lib/concerto-dispatch-land.js:284` 一个表达式覆盖 `REVIEW`/`DONE`/`FAILED`，`lib/index-child-end.js:354` 一次调用；调用方另有 `landMerge` `:64`、`lib/runtime.js:118`、`lib/watcher-command.js:117`），其余 19 条各自直接 `upsertIssue()` |

计数**不含** `code_op set status=<X>` 这条通用人工通道（`lib/tools-concerto-set.js:31-32` 收字段、`:98` 落盘，无白名单）—— 它让 8 个值**全部**可写，但也正因为它是「谁都能写」的兜底通道，混进逐值计数就再也看不出流水线在哪写。这条单列在报告里，设计会话若要给 `set` 加白名单，那是另一单（本单不改行为）。

## 3. 与 `lib/concerto-store.js:46-57` 注释逐值对账

注释现文（HEAD `86fcb3e`，`:47` 起）：

| # | 注释的断言 | 普查事实 | 结论 |
|---|---|---|---|
| 1 | `:47`「issue 状态集合（**工具层校验用**，不是写入侧硬闸）」 | `lib/` 里 `STATUSES` 的全部引用：定义 `:58`、demo 断言 `:899`/`:900`、`lib/tools-basic.js:7`（import）/`:128`（注释）/`:130`（显示排序）。**没有任何一处做成员校验** | **假陈述**：应改成「显示/公告用，无成员校验」（见 §5 建议 1） |
| 2 | `:50-51`「插件自己只写 `READY` / `RUNNING` / `REVIEW` / `DONE` / `FAILED`」 | 这五个值的写点全部在插件代码里，共 9+4+5+3+2 = 23 条 | 成立 |
| 3 | `:51`「`PLANNING` / `AUDITING` 无人写入（#256 核对时为零）」 | 两值字面量 0、计算式 0、三处例外也不产生 | 成立，且是**真零**而非「没查到」 |
| 4 | `:51-52`「`APPROVING` 则由合并闸判人工级高危时写入（`lib/concerto-gates-merge.js:635`）」 | 唯一写点就是 `:635`（`:633-637` 同笔写 `approving:{at,reason,risks}`）；`:605` 是退回 `REVIEW` 的写点，不是写 `APPROVING` | 成立。**#261 之前这条注释写的是「APPROVING 零写点」，与 #255 报告的表矛盾**；`fafd5b5` 已修，现值与普查一致 |
| 5 | `:53`「`code_state` 只渲染有单的状态（`lib/tools-basic.js:133`）」 | 未在本单范围内判（与写点数无关） | 未判 |
| 6 | `:56`「写入侧仍不拦未知状态」 | 成立：`case 'set'` 只把 `args.status` 抄进 patch（`lib/tools-concerto-set.js:31-32`），`applyIssuePatch` 只比 `isClosed`/`isLanded`/单调性，不比集合成员 | 成立，也正是「零写点 ≠ 写不进去」的原因 |

## 4. 与文档 / 历史报告的矛盾

### 4.1 与 `docs/state-machine-redesign.md`

> 本节引用的设计文档行号按**落地树** `d25930f`（本单的 merge commit）取：`80b2a97` 把文首 banner 由一行改成两行，下面的 §0 / §2 各行随之下移一行（改前树 `86fcb3e` 上是 `:42` / `:117`）。本报告其余 `path:line` 仍按文首 banner 的 `86fcb3e` 取 —— 本单没动 `lib/`，同一组行号在 `86fcb3e` 与 `d25930f` 上相同。

| 位置 | 文档说法 | 普查事实 | 处置 |
|---|---|---|---|
| §0 `:43` | 「实际写点覆盖 **6 个**（`PLANNING`、`AUDITING` 零写点）」 | 有写点的正是 `READY`/`RUNNING`/`APPROVING`/`REVIEW`/`DONE`/`FAILED` 六个；两个空状态零写点 | **成立**，无需改 |
| §0 `:43` 证据列 | 「写点清单见 **§2**」 | §2 是「状态 × 操作合法性表」，全表没有写点清单 —— 指针悬空 | **本轮已改**（审校 ②）：改成「见 §2（合法性）与 §3.1（写点）」；§2 表下补「写点分类见 §3.1」，§3 表下那句保留 |
| §2 `:118` 备单行 | 判定所在行 = `lib/concerto-store.js:545`（`rowDefaults`）/`:567` | 备单真正写 `READY` 的是 `lib/concerto-dispatch-bind.js:302`（`nextStatus`）/`:315-316`；`rowDefaults` 只在 patch **不带** `status` 时生效，备单是带的 | 施工单要求 §2 表格行不动，差异记在 §3.1 注 4 |
| §2 `:119` 派单行（判定所在行） | 判定所在行 = `lib/concerto-dispatch-bind.js:126`、`lib/concerto-dispatch-send.js:434`/`:462` | 现树上 `lib/concerto-dispatch-send.js:434` 是 `ensureWriterMark(childId, …)`、`:462` 是 `failed.factUnavailable = {…}` —— 都不是状态判定行；派单真正写 `RUNNING` 的是 `:401` / `:452`（§3.1 的 `RUNNING` 行 ②③），守卫是 `:384` 的 `const keepReview = isQueuedReview(current)`（`:381` 是 #190 的注释行） | 施工单要求 §2 表格行不动；本行把这条矛盾记下来，**判定/写点行号以 §3.1 为准**（§3.1 记写点，本节记判定行） |
| §3.3 第 5 条 | 「`lib/` 下没有第二个裸写 `FAILED` 的点，`FAILED` 只由 `lib/concerto-dispatch-land.js:284` 表达式产生」 | 字面量 `status: 'FAILED'` 生产写点 **0**；两个写点（`:284`、`lib/index-child-end.js:354`）都出自那个表达式，且 `error` 与它同笔（`:320`） | **成立**（这是本单给出机器可查证据的一条） |
| 引用位移 | `docs/issue-261-report.md:16`/`:60` 引用了**本文件**的 `:7`/`:19`/`:41`/`:98`/`:211`/`:226`/`:248`/`:249`→`:250` | 本单在 §3.3 之前插入了 §3.1 与锚句，其后行号整体后移 | 那些引用按其写作时的树取值，对那棵树仍然成立；**可导航的跨文档引用由 #263 按落地树重取**（本文件 §4.1 五处、`docs/issue-261-report.md:72`、`docs/issue-256-report.md:58`），其余（含 #261 §1 的改动清单）不追改。本单**不写**自指数，位置按落地提交现取（`git show <commit>:docs/state-machine-redesign.md \| grep -n '^### 3\.3'`） |

### 4.2 与 #255 对账报告（`docs/issue-255-state-reconciliation.md`）

| # | #255 的说法（`## 写 status 的位置清单`，表 `:345-359`） | 普查事实 | 结论 |
|---|---|---|---|
| 1 | `lib/concerto-dispatch-bind.js:126` → `:304`（`nextStatus` 在 `:293`）写 **`RUNNING`**（已有 `RUNNING`/`REVIEW` 则保持原状） | `const nextStatus = currentStatus === 'RUNNING' \|\| currentStatus === 'REVIEW' ? currentStatus : 'READY';` → **备单新行落 `READY`** | **值错**（用 `git show 4ff8a87:lib/concerto-dispatch-bind.js` 复核，那棵树上也是 `READY`）。这一行把 `READY` 的**主写点**记成了 `RUNNING`，因此 #255 的清单实际漏了备单写 `READY` 这件事 |
| 2 | `lib/concerto-dispatch-send.js:215` = 「`reopen` 重开成新尝试」 | 真实代码是「台账里还没这一行时先立 `{id,status:'READY'}` 幻影行」（HEAD `:216`，注释 #188/#228，失败由 `dropPhantomRow` 删）；`reopen` 语义在同文件 `:384`/`:387`/`:436` | **描述错**（行号也对不上 HEAD） |
| 3 | `lib/concerto-gates-merge.js:619-621` 写 `APPROVING`、`:591` 退回 `REVIEW` | 现值 `:635`、`:605`（`#260` 在 `:189` 插入 14 行导致后移） | 内容对、行号旧。与 `lib/concerto-store.js:51-52` 的注释一致 |
| 4 | 其余行号（`bind:126`→`:304`/`:293`、`send:387`/`:438`、`set:415`、`land:269`/`:54`→`:63`、`store:516`/`:524`/`:536`/`:544`/`:552`、`remote-store:209`/`:279`、`watcher-remote:102`/`:41`/`:68`） | **行号以 §3.1 清单为准**（本行不再按位移推算：`#256`–`#261` 的插入让这批旧行号整体过期，逐条现值见 §3.1 与本次普查的 `grep -n` 现场） | 旧行号过期属插入位移，不构成语义矛盾；本单的表按现值取 |
| 5 | 漏项：`code_op set status=<X>` 这条通用通道 | 它写得了全部 8 个值（无白名单） | 单列在 §2，不混进逐值计数 |
| 6 | 例外段 `:363-366`：`lib/remote-store.js:300`（`importedRow` 直推）、`lib/concerto-reconcile.js:35`（`revive()`） | 两条都复核为真；本单把 `reconcile:35` 计入 `READY` 写点、`remote-store:170` 一并列出 | 成立 |
| 7 | `:370`：`decideRelease()` 只返回、不写盘 | `lib/concerto-gate-policy.js:126`/`:139`/`:149` 都是 `return` 里的字面量 | 成立（对着两点核过：`lib/concerto-gates-merge.js:633-637` 才是落盘处） |

**#255 报告的 APPROVING 条**：内容（写点是合并闸、`decideRelease` 只是返回）与普查一致，错的只有行号（`:619-621` → `:635`）。真正与此条打架的是 #261 之前的 `lib/concerto-store.js` 注释（称 `APPROVING` 零写点），已由 `fafd5b5` 修掉 —— 这也是本单被要求复查 APPROVING 的原因。

## 5. 建议（都不在本单做）

1. **`lib/concerto-store.js:47` 的「工具层校验用」应改成「显示/公告用，无成员校验」**，并把 `:899`/`:900` 两条只断言「含 `PLANNING`/`AUDITING`」的重叠断言一并处理 —— 留给下一张碰该文件的单（纯注释单不值一张），不单开。
2. **`lib/concerto-pr-create.js:41`**：建 PR 成功就写 `REVIEW`（= 待合并区），而这个状态按流程只该由 settle/落地写。§8 已记，另开单。
3. **`code_op set status=<X>` 是否该有白名单**：现在 8 个值全部可写，`PLANNING`/`AUDITING` 也写进去；要么明确它是「人工兜底通道」（现状），要么给集合校验。属设计决定，不是 bug。
4. **`docs/issue-255-state-reconciliation.md` 的写点表**：值错 2 处（§4.2 #1、#2）+ 行号整体过期，建议加一行 banner 而不是逐行改（历史报告按当时的树生效）。

## 6. 本单改动与验证

改动（3 个文件，均为文档）：

- `docs/state-machine-redesign.md`：新增 `### 3.1 写点普查（#262）`（四列表 + 三张对账结论 + 注 4/注 5）；§2 表下加**唯一一处**锚句 `> 写点分类见 §3.1。`；§0 `:43` 的证据列改成「见 §2（合法性）与 §3.1（写点）」；文首 banner 改成两行并列 —— `溯源基准 4ff8a87`（普查数字于此测量）/ `行号基准：本文自指用锚点、外部代码 path:line 按 86fcb3e 取`；`DONE` 行按「合并落地 / 取消关单 / 远端回放」拆成三行，各带单一分类。
- `docs/issue-262-report.md`：本报告。
- `changelog.d/262.md`：碎片（仓库惯例，写域内）。

**偏离声明**（施工单要求逐条对照）：

1. **偏离第 1 步（标题层级）**：施工单写 `## 3.1 写点普查（#262）`，实际用 `### 3.1`。理由：§3 是 `## 3.`，同节已有 `### 3.3`，用 `##` 会让这一节脱离 §3、成为与「3. 字段语义」并列的一章。标题文字与编号严格照施工单。
2. **偏离第 1 步（普查命令实现）**：施工单给的是 `Select-String -Path lib\*.js,lib\**\*.js -Pattern "status:\s*'<X>'"`，实际用 `git grep -n --no-extended-regexp -E "status: *'<X>'" -- lib`。理由两条：①`lib\**\*.js` 在 PowerShell 里不递归，会漏 `lib` 子目录；②`Select-String` 的默认输出不含 `文件:行`，而施工单第 1 条要求「每个非零计数都要列出 `文件:行`」。口径等价（同一条 `status:` + 单引号值），且多给了行号；§1 贴的是实际执行的命令与原始输出。
3. **demo 切分口径自主确定**：施工单只说「排除 demo/test」，实现为「排除 `test/` 与 `*demo*` 路径 + 按各文件 `demo()` 起始行切行」，起始行清单见 §1（可复算）。若审校要求别的口径，按 §1 的命令重跑即可复现。
4. **偏离（锚句只留一处）**：上一轮在 §2 表下与 §3 表下各留了一句，二轮审校要求只留 §2；本轮删掉 §3 表下那句，全文只剩 `> 写点分类见 §3.1。` 一处。§0 `:43` 的「见 §2」同笔改成「见 §2（合法性）与 §3.1（写点）」。
5. **偏离第 5 步（删「约为」表，审校 ⑤）**：二选一里选了「整行删掉并写『行号以 §3.1 清单为准』」—— 逐条重取要再造一批行号，而那一行的作用只是说明「旧行号过期属插入位移」，结论不依赖具体数字。
6. **偏离（`DONE` 拆三行而非两行）**：施工单说「拆两行」，但 `DONE` 有三个互不相同的写入来源（`lib/concerto-dispatch-land.js:284` 合并支、`lib/runtime.js:88` 取消支、`lib/watcher-remote.js:67` 远端回放），只拆两行会让第三处与其中一行再次「一行双分类」。故拆三行、每行单一分类，`DONE` 写点数 2 → 3。由此总数 23 → 24，其余「各自直接 `upsertIssue()`」17 → 19。
7. **修正旧口径的 off-by-one（同笔，非新增错误）**：旧句自称「经 `settleIssue()` 的只有 2 处调用面（四支 + 一次调用）」却写「其余 17 条」——四支 + 一次调用 = 5 条，按当时总数 23 应是 18。本轮把这条算式改成显式枚举（5 条经 `settleIssue()`、19 条直接 `upsertIssue()`，总数 24），可逐条对上 §2 表。
8. **banner 与自指数（二轮审校第 1、2 条）**：banner 不再写中间提交 `9e2ca2f`，改两行并列（溯源 `4ff8a87` / 行号基准 `86fcb3e`）；本文与设计文档**一律不写自指行号与插入/删除行数**，需要位置时按落地提交现取（`git show <commit>:docs/state-machine-redesign.md | grep -n '^### 3\.3'`）。注意机器闸 `lib/constraint-doc-line-ref.js` 认的 banner 形态是「按 …sha… 取」同句，故行号基准那行末尾保留了「取」字（只加这一个字，语义未变）。

**三轮审校四条修复（逐条对照）**：

1. **报告 banner 行号基准与设计文档不同源**：文首「行号按本单提交 `0542964` 取」→「按本单提交 `86fcb3e` 取（与 `docs/state-machine-redesign.md` 文首 banner 同源）」。验证：`git grep -nE '^> \*\*行号口径\*\*' -- docs/issue-262-report.md` 读出的一行里是 `86fcb3e`；`git merge-base --is-ancestor 86fcb3e HEAD` 退出 0。`0542964` 自本轮起只作为「改前是什么」的叙述值出现在本段与「验证」小节，不再是任何 `path:line` 的取值基准。
2. **自检命令命中自己**：上一版把 `numstat`、`35 插入` 等被检串原样写进命令，实跑 `exit 0`、命中的正是该命令行。改为只查「文件:行号」形态的带转义模式，实跑 `exit 1`（无命中）—— 命令与结果见下方「验证」第 2 条。
3. **`doc-line-ref-targets` FAIL（硬拦）**：复述修复时又写出裸 `runtime.js` 的 `:88`、`watcher-remote.js` 的 `:67`，判据把它解析成 `path:line`，在 banner 树里读不到 → 两条 `doc-line-ref-unresolvable`（修复前回执：`表源 tree:80b2a978…`、`VERDICT: FAIL`）。改成「文件与行号分开」的写法后，在提交 `0dd2e5a` 的树上重跑 PASS（回执见「验证」里的 `code_constraints` 条）。
4. **注 4 与 §3.1 口径不一**：`docs/state-machine-redesign.md` 注 4 原写 `lib/concerto-dispatch-bind.js:302`/`:316`，§3.1 `READY` 行 ① 写 `:302` + `:315-316`。注 4 改为 `:302` 的 `nextStatus` 计算与 `:315-316` 的同笔写入，并写明「不是两个写点」，与 §3.1 统一。

验证：

- 8 个值逐值贴计数，`PLANNING`/`AUDITING` 各贴 **0**（§1）。
- 审校 ① 的补点：`git grep -n "const ready = setStatus" -- lib/remote-sync.js` → `:181`（PR 已关未合、issue 仍 open）；落盘 `lib/watcher-remote.js:67`（patch）→ `:106`（`upsert`）。`lib/remote-sync.js:155` 与 `:181` 的区别已写进 §1 表的「扣掉的非写点」列：前者落盘经 `lib/watcher-remote.js:72`（与 §3.1 的 ④ 同一条），后者才是独立写点。
- 取消支的现场值：`lib/runtime.js:88` `async function cancelIssue(...)`、`:118-120` `await settleIssue(..., { closedReason: 'abandoned' })`（`git grep -n` 现取，`:116` 注释写明「中止 = 关单」）。
- 审校 ③ 的回滚路径：`lib/concerto-writer.js:227` 现场核对为 `patch.status = before.status`，经 `upsertIssue(..., { origin: 'rollback' })` 写回；属快照还原，不进逐值计数（§3.1 注 5）。
- 基准统一：`git grep -n 4ff8a87 -- docs changelog.d` 只剩报告 §4.2 #1 一处 `git show 4ff8a87:lib/concerto-dispatch-bind.js` 的历史复核（溯源口径，不是行号基准）；banner 已改用 `86fcb3e`（与设计文档同源），`0542964` 只剩「改前是什么」的叙述（见上方四条修复第 1 条与本行），不作取值基准。
- 全文自指数（自指 `path:line`）：`git grep -nE 'docs/state-machine-redesign\.md:[0-9]+|docs/issue-262-report\.md:[0-9]+' -- docs/state-machine-redesign.md docs/issue-262-report.md` → 无命中（`exit 1`）。上一版这条自检把 `numstat`、`35 插入` 等被检串原样写在命令里，实跑必然命中自己；现在模式写成带转义的形式，且只查「文件:行号」形态（§3.3 的位置用锚点 `grep -n '^### 3\.3'` 现取）。
- 每个引用的 `file:line` 都在本单工作树里 `grep -n`/`read` 现取，未按 diff 偏移推算。
- 判据闸抓到并已修的一处：`doc-line-ref-targets` 本轮 FAIL 过 —— `DONE` 拆行时写的 `runtime.js` 的 `:88`、`watcher-remote.js` 的 `:67` 漏了 `lib/` 前缀，被判 `doc-line-ref-unresolvable`（裸路径在 banner 声明的树里读不到；判据按 `path:line` 逐处解析，本行引号里的历史写法同样会被解析，故写成「文件与行号分开」的形式）。现已写成带 `lib/` 的完整引用 `lib/runtime.js:88` / `lib/watcher-remote.js:67`，并在副本上重跑判据闸 PASS（回执见下一条）。这条说明第二句闸（目标存在性）是真在跑。
- `code_constraints action=check`（`dir=副本`、`base=main`、`scope=docs/**,changelog.d/**`）在提交 `0dd2e5a`（本轮四条修复后的树）上重跑，回执原文：`表源: tree:0dd2e5a39c0f51401080519a36978f1e74b17bfe` / `VERDICT: PASS`（唯一提示是「跳过了 1 行压缩产物（`secret-in-code`）」，与文档无关）。该回执取自 `0dd2e5a`；它之后只追加了本行与上一条修复叙述里的「回执见…」两处文字（无新增 `path:line`），最终合并树上的判据闸由合并闸自己重跑。
- `npm test`（最终树）：**890 通过 / 0 失败**（`exit 0`）。本报告 banner 与设计文档 banner 均在提交前写好，不含上周那次 `test/doc-line-ref-basis.test.mjs` 的时序竞态。
- 收尾纪律：`git add -A && git commit` 后 `git status --porcelain` 为空，才 `code_op set status=REVIEW`（二轮审校实测上一轮工作区是脏的 —— 那次 `M docs/state-machine-redesign.md` 是本会话正在编辑中的中间态，合并只取 commit，本轮已保证提交前清空）。
- 本单只改 `.md`：不动 `lib/`、不动任何闸、不动台账（除本单自己的 status/report/progress）。
