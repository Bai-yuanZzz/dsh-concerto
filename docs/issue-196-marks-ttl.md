# #196 现场实测：`marks.json` 的 24h TTL 曾经会删活写者

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。事故当时的主干 `ac591bae` 的行号一律改写成「第 N 行」，不再用 `path:line`。

本文件是 #196 的现场报告（issue 第 1 步要求先落盘再改）。所有行号当场用 `grep -n` / `Select-String`
取；取不到的写「未定位」。#250 把整篇重取到 main `98394ee`：下面是当前树的行号，`ac591bae` 只作为
「修复前」的事实来源、按「第 N 行」标注。

## 1. 事故因果链

| # | 环节 | 修复前（`ac591bae`） | 修复后（本副本） |
|---|------|----------------------|------------------|
| 1 | 写盘路径拿 `at` 判死 | base `ac591bae` 第 482 行 `if (isExpiredMark(value)) delete next[key];`（base 版行号，在 main 上解析不到） —— 任何一次 `updateMarksFile` 都会顺手删掉全表里所有过期键 | `updateMarksFile` 体（`lib/session-roles.js:543-572`）内 **零** `Date.now` / `isExpiredMark` / `MARK_TTL_MS`（扫 543-580 行，无命中）；体尾 `lib/session-roles.js:572` 只剩 `return writeMarksFileWithRetry(next);` |
| 2 | 「过期」被当成「没有归属」 | base 版 `:940` / `:946` / `:977` / `:981` 四处 `if (!isExpiredMark(raw)) assertMarkOwnership(...)` —— 过期就跳过归属校验，别单能抹掉别人的登记 | 四条旁路全删；`assertMarkOwnership`（`lib/session-roles.js:988`）无条件由 `unmarkChild`（`:1045`）/ `unmarkChildren`（`:1087`）调用 |
| 3 | 长跑会话没有续期路径 | 会话登记一次写盘后再不重写，25h 前登记、此刻仍在跑的写者被判过期（`MARK_TTL_MS = 24h`，base `lib/session-roles.js:343`） | 同上：过期不再影响写盘与可解析性 |
| 4 | #191 的闸读 `markOf` | `markOf` 仍在（base `lib/session-roles.js:1058`），但登记已被第 1 环节删掉 → 闸读不到 → 从「少一条记录」升级成**功能失败** | `markOf` 在过期登记上照常解析（实测见 §2 A 行） |
| 5 | 唯一保留的判死处 | 无 | `sweepSettledMarks()`（`lib/session-roles.js:1216`）：双条件「过期 且 有结算墓碑」，见 §3 |

判死证据只有一种：结算墓碑（`lib/session-roles.js:156` 写、`:195` 读）。判不出死活 = 留。

## 2. A/B/C 实测（临时 `DSH_COORDINATE_DIR`，不碰生产 `~/.dsh/coordinate/marks.json`）

做法：用 `git archive` 把 base 的 `lib/` 抽到临时目录，同一份探针分别 import「base 版」与「本副本版」
`session-roles.js`；探针进程内设 `DSH_COORDINATE_DIR=<mkdtemp>` + `DSH_TEST_GUARD=1`，各自独占一份
落盘目录。探针是一次性文件，未入库（`git status` 干净）。

场景：A = 25h 前的活写者登记 + 一次无关写盘（注册另一个会话）；B = 别单 `unmarkOne('999', …)` 抹一条
属于 #301 的过期登记；C = 清理通道（只有修复后存在）。

| 场景 | 修复前（base `ac591bae`） | 修复后（本副本） |
|------|---------------------------|------------------|
| A 活写者登记还在盘上？ | **false**（被无关写盘删掉） | **true** |
| A `markOf('live-writer')` 能解析？ | true（这一轮尚未被删） | **true** |
| B 别单抹过期登记 | `ACCEPTED（登记被别单抹掉）` | **`REFUSED MARK_OWNERSHIP_MISMATCH`** |
| B 拒删后登记还在？ | false | **true** |
| C `sweepSettledMarks()` | n/a（修复前没有这个函数） | `removed: ["settled-old"]`，`kept: ["live-writer","victim","unknown-old"]`，`basis: "expired>24h && settled-tombstone"` |

A 行就是事故本体：一次**与本键毫无关系**的写盘把 25h 前的活写者删了。C 行是双向证明：有墓碑的过期键被清，
过期但无墓碑的三个键（含活写者）全部留下。

## 3. sweep 双条件留痕样例

清理不是在进程里悄悄发生：每次清完往 `runtime/marks-sweep-<executor>.jsonl` 追一行（`marksSweepLogPath`，
`lib/session-roles.js:1256`；只在真的删了键时写，`lib/session-roles.js:1242-1251`）。§2 那次 C 在临时目录里
留下的原文：

```json
{"at":"2026-12-10T06:10:01.303Z","basis":"expired>24h && settled-tombstone","removed":["settled-old"],"kept":["live-writer","victim","unknown-old"]}
```

- `basis` 只在 `lib/session-roles.js:1119` 一处生成，形如 `expired>24h && settled-tombstone`；
- `kept` 是**给运维看的债**：「这些键过期了，但我判不出死活，故意留着」；
- 触发点两个：插件启动（`lib/index.js:285` 直接调 `sweepSettledMarks()`，新进程必扫一遍）、结算收尾
  （`lib/index-child-end.js:483` 调 `sweepSettledMarksIfDue()`，同进程 1 小时内不重复，节流常数
  `lib/session-roles.js:1261`），结算侧把 `removed`/`kept` 打进日志（`lib/index-child-end.js:484-488`）；
- 清理失败不占节流窗口：`sweepSettledMarksIfDue` 捕获后回滚 `lastAutoSweep` 再抛（`lib/session-roles.js:1275-1278`）。

## 4. 判据形状与它的已知上限

判据 `marks-ttl-in-write-path`（第 20 条内置判据，FAIL）：`lib/constraint-defs-core.js:300`（id），
规则形状 `lib/constraint-defs-core.js:305-307` —— 只扫 `git diff` 的 **+ 行**、只看 `lib/session-roles.js`，
按括号配平定位 `updateMarksFile` 函数体（`:314` 起 `function updateMarksFile(`），落在体内且命中
`isExpired` / `MARK_TTL_MS` / `Date.now(` / `Date.parse(` / `expired` 即红。

判不了时**不静默放行**：体找不到 / 配不平都写 warnings（`lib/constraint-defs-core.js:325`、`:330`、`:344`），
回归用例 `test/marks-ttl-judge.test.mjs:17` 钉住这一条。

**已知上限（判据挡不住什么）**：不追被调函数。在函数体里调一个 helper、由 helper 判 `Date.now() - at > TTL`
再删，判据看不出来。这是有意的（追调用图会误报、且要引入跨文件分析），所以 `docs/collaboration.md:35-36`
把它写成纪律而不是保证：「它只认 `updateMarksFile` 函数体内新增的时间判定（不追被调函数），所以别以为
『包一层 helper』就绕得过审校」。

## 5. 已知债：过期且无墓碑的登记永不回收

「宁留脏，不许删活人」的代价是**自动回收没有替代品**：

- 判死只有墓碑一条证据（`lib/session-roles.js:1097-1101` 注释里的硬闸两条）；长跑会话、以及 #191 之前就没登记
  墓碑的老键，永远「过期但判不出死活」→ 永久留在 `marks.json`；
- 因此 `marks.json` 从此**无界**（`ponytail:` 注释写在 `lib/session-roles.js:1107-1112`，原文标明「已知上限」）；
- 当前实测规模不胀：**本快照取自 2026-12-10T14:26+08:00，属活数据（随派单/结算变化）** —— 那一刻生产
  `marks.json` 10 键、超 24h 的 0 条、`runtime/settled-dsh.jsonl` 22 行（写本节时是 11 键，注释 `:1110`
  记的是当时的数）；
- **运维出口只有一条，且只对有归属的登记有效**：人工核对归属后 `code_op op=unmark id=<issue>`
  （`lib/session-roles.js:1087-1108` 的 `unmarkChildren` 先全量校验归属；#196 的纪律段在 `docs/collaboration.md:28-36`）。回执也照这句写：
  判不出归属时不再承诺「等 24h 自动过期」（见 §7 第 1/2 行）；
- **判不出归属的登记只能人工接管**（#218 落地后的口径，本节旧文那句「没有任何 op 能删」已过期）：`unmark` 的
  `id` 必填，而这类登记自身没有 `issue` 字段，`unmarkOne` / `unmarkChildren`（带不带 repo）三个入口都被同一条闸拒
  （2026-12-10 实测 `MARK_OWNERSHIP_UNKNOWN`，盘上原样不动）。#218 加了极窄出口：人工核对确认它确实无主后
  `code_op op=unmark id=<任一单号> sessionId=<键> adopt=true` —— 只放行自身判不出归属的键（有归属的键仍拒
  `MARK_OWNERSHIP_MISMATCH`），回执写「已接管无主登记」，审计流水 `runtime/adopted-*.jsonl`、台账
  `unmarkAdopted` 留痕。**不要手改 marks.json**；
- 升级路径（真胀到碍事再做，别退回写盘路径删）：按仓库 / 按 executor 分文件，或「过期 + 台账墓碑」双证据扩判
  （`lib/session-roles.js:1111`）。

## 6. 判据闸复算：审校报的 6 条 `blame-code-mapped` 是宿主旧表的假红

复算命令（只用判据子进程，`node lib/constraint-cli.mjs`，stdin 喂 JSON）：

```
{"dir":"<副本>","rulesRoot":"<主仓根>","base":"ac591bae743b8a2e6be6c36c78921a549311d953",
 "scope":["lib/**","test/**","docs/**","changelog.d/**","README.md","ARCHITECTURE.md","skills/**"]}
```

原样输出：

```json
{"verdict":"PASS","report":"VERDICT: PASS","hits":[],"warnings":[],"ruleWarnings":[]}
```

（同一条命令在台账 `write_scope` 补上 `changelog.d/**` **之前**是 `verdict:"FAIL"`，唯一命中是
`changelog.d/196.md — 路径不在声明写域内`：`folders=lib,test,docs` 派生出的写域不含 `changelog.d/`，
而本单必然要写一条 changelog 碎片。已在台账补 `changelog.d/**`（`code_op set id=196`），没有改任何代码去迁就它。）

事实三条：

1. `git rev-parse ac591ba` 与 `git rev-parse ac591bae` 都解析到 `ac591bae743b8a2e6be6c36c78921a549311d953`
   —— 审校用的 base **就是**主干 tip，「base 不对」这个前提不成立；
2. `git diff --name-status ac591bae..HEAD` 里**没有** `lib/concerto-gates-merge.js`、也没有 `lib/concerto-knowledge-blame.js`
   （改动清单 18 个文件：ARCHITECTURE.md / README.md / changelog.d/196.md / docs×3 / lib×9 / test×3；本报告落盘后 19 个）；
3. `blame-code-mapped` 的归因表来源是「被扫的那棵树」的 `git show HEAD:lib/concerto-knowledge-blame.js`
   （`lib/constraint-defs-blame.js:97` `BLAME_SRC`、`:179` 判据定义；`ledgerCodeSites` 在 `:79`），**不是**
   进程内 import 的宿主模块 —— 宿主表停在 DSH 启动那一刻的主干（#209 实证；判据表里对这一条的描述见
   `docs/scheduling-architecture.md:418`，`lib/constraint-defs-blame.js` 文件头同口径）。

所以那 6 条（`REVIEW_UNVERIFIED` / `MERGE_IN_PROGRESS` / `ALREADY_MERGED` / `MERGE_BASE_UNKNOWN` /
`REVIEW_PARTIAL` / `MERGE_TREE_NOT_STAGED`）是**宿主进程已装载的旧归因表**对副本源码的误判：既不在本单 diff
里，也不是主干既存红。本单**未改** `lib/concerto-knowledge-blame.js`（不在写域内，也不该改）。

## 7. 修复后同单扫过的承诺面（「删机制要扫谁还在自称可跑」）

| # | 位置 | 原句 | 新句 |
|---|------|------|------|
| 1 | `lib/session-roles.js:919-924`（`MARK_OWNERSHIP_UNKNOWN` 回执） | `老登记等 24h TTL 自动过期，或人工核对后再删（不要手改 marks.json）。` | 过期不等于可回收：sweepSettledMarks 只清「既过期、又有结算墓碑」的键，判不出死活的一律留，没有「等 24h 自动消失」这回事。这类登记没有归属，`unmarkOne` / `unmarkChildren`（带不带 repo）三个入口都被同一条闸拒、盘上原样不动 —— 唯一出口是人工核对后 `code_op op=unmark id=<任一单号> sessionId=<键> adopt=true`（#218）：只放行自身判不出归属的键，回执写「已接管无主登记」、`runtime/adopted-*.jsonl` + 台账 `unmarkAdopted` 留痕。**不要手改 marks.json。** |
| 2 | `lib/session-roles.js:930-933`（`MARK_OWNERSHIP_MISMATCH` 回执） | `换 issue 号重试，或确认该登记确实是过期残留（24h TTL 也会清）。` | `换 issue 号重试。过期不会自动消失：只有 sweepSettledMarks 在「过期 且 有结算墓碑」双条件下才清，否则人工 code_op op=unmark。` |
| 3 | `lib/session-roles.js:557`（`persistMark` 函数头注释） | `把一条登记写进落盘副本（只动这一个键，顺带清掉过期残留）。` | `把一条登记写进落盘副本（只动这一个键；判死/清理不在这条路径上，见 sweepSettledMarks）。` |
| 4 | `changelog.d/196.md:6` | `test/marks-ttl-boundary.test.mjs 五条用例` | `六条用例`（`Select-String '^test\('` 实测 6 条：A/B/C/D/E/F，行号 34/49/60/70/86/96；原文 D/E 也只写了 5 条里的 3 条，已补 F） |

## 8. 为什么不把「承诺面」做成机器闸（`@nongate`）

本单**不实现**新判据（评审也不要求），只回答形状：

**机器判不了的原因**：承诺面是自然语言散文，判据要看的是「语义是否仍然成立」——
「24h TTL 会自动清」这句话在 TTL 真的会清的时代是正确断言，拆掉机制后同一条字符串变成谎话。
判据引擎没有「这个机制还在不在」的语义模型，只能做词面匹配，而词面匹配两头都会错：
正文里**引用历史结论**（changelog、报告、issue 描述）会命中假红；改写成同义词（「到期自清」「过期即回收」）
又会漏判。本仓已有的词面判据（`marks-ttl-in-write-path`）之所以能成立，是因为它盯的是**代码形状**
（函数体内的 `Date.now`/`isExpiredMark`），不是句子。

**如果要做成闸，判据应该看的形状**（按可机判程度排序）：

1. **同一个 diff 里出现「删除判死机制」的代码行**（例如删掉 `delete next[key]` + `isExpiredMark` 调用），
   且 diff 里**没有任何**回执 `message` / 函数头注释的改动 → 提示「你可能漏扫承诺面」。
   可机判，但只能做 WARN/提示，因为它不区分「机制删了但文案本来就没承诺」。
2. **词汇闭集 + 上下文窗口**：在 `error.message` / `ctx.warnings` / `throw new Error(` 后的字符串里，
   「自动过期」「自动清」「TTL 会清」这类短语若与**已不存在的机制**同现即红。需要一张「机制 → 已废弃短语」
   的登记表（和 `lib/concerto-knowledge-blame.js` 的闭集同形状），判据只读这张表 —— 这是唯一能把「自由文本」
   变成「查表」的路，且新短语要人补登记（漏登记就漏判，这是它的上限）。
3. **反例已知，不要做**：对全仓 `24h` / `TTL` 做正则扫描 —— `docs/collaboration.md:28-36`、`changelog.d/196.md`、
   本文件都要写这些词，全量扫必红，人会直接 skipAudit，闸作废（#189 的教训同宗）。

因此这一条落成**人工审校清单**：改/删一条判死策略语义时，同单必须 grep 它的四个承诺面 —— 操作者看得见的
回执（`error.message`）、函数头注释、changelog 的计数与路径、docs 里的行为描述。
