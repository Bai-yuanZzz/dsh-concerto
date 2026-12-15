#255 台账状态对账报告：status 与「其它事实推出的状态」差在哪 · docs

> 行号按 main e1561a90a87e354585f440703835814d27329d81 取（本单分支已 `merge main`，`git diff --stat main HEAD -- lib/` 为空 —— 全文的 `lib/*.js:行号` 在写这份报告时与实际落地树同源）。
> 全文只在报告里引用行号，不改任何被引用的文件。

## 问题

台账里的 `status` 没有唯一出处：`DONE` 既可能是「已合进主干」，也可能是「结论是不做」；`FAILED` 既可能是「子会话异常结束」，也可能是「人工放弃/被挡住」。这类「一个状态两个含义」的地方，人脑记不住，靠人复核才发现对不上。本单只回答一件事：**拿台账里其它事实反推 status，偏了多少、偏在哪几类、由哪段代码的隐含规则造成。**

## 前提修正（施工单写的现场与仓库现状不符，按实测口径改）

施工单写「读 `.coordinate/issues.json`（229 条左右）」，实测三处不符，已按现场改：

| 施工单的说法 | 现场 | 依据 |
|---|---|---|
| 台账是单文件 `.coordinate/issues.json` | 已拆成一实体一文件：`.coordinate/issues/<id>.json` + `_meta.json`，`issues.json.migrated-*` 是迁移前存档 | `#163`（台账一实体一文件）；`.coordinate/issues/` 实测 246 个文件 = 245 单 + `_meta.json` |
| 约 229 条 | 245 条（全部 JSON.parse 成功，0 条坏文件） | 见下方「验证」的第一个统计 |
| sha256(`issues.json`) 前后一致证明只读 | 该文件不存在，改用**目录聚合哈希**：对 `.coordinate/issues/*` 逐文件 sha256、按文件名排序后拼接再 sha256 | 见「验证」 |

除这三处口径外，做法与验收都按施工单执行。**偏离第 3 步（一处，审校后按返工要求声明）**：施工单要求总表带「差异原因（引用到 `lib/**.js:行号`）」列，本报告没给每行重复同一段字，而是把成因集中到「差异归类」一节、每类指到写 status 的代码行 —— 245 行里同一段文字会被复制 6 次、3 次、2 次，行内给指针不比对账有用。审校确认「补一列指针或在做法里声明即合规」。

## 做法

只读对账：本单**没有**向 `.coordinate` 或 `lib/` 写过一个字节（本单全程只写了两个地方 —— `docs/` 里这份报告、以及仓库外的临时分析脚本目录），未新增模块或判据。（台账聚合哈希在本次运行期间确实变了，但那不是本单写的：见「验证」里逐文件说明。）

1. 读 `.coordinate/issues/*.json` 全部 245 条（`JSON.parse` 后按字段判，不做字符串 grep）。
2. 按施工单的事实表算出「期望 status」，与 `status` 逐条比较（判定顺序即下表行序，先命中先返回）。
3. 产出本文件（`docs/issue-255-state-reconciliation.md`）。

事实表（照施工单，只补了「判定顺序」与「中止读 `error`」）：

| 事实 | 期望 status |
|---|---|
| 有 `mergeCommit`（或 `mergedAt` / `mergeCommitSha`） | `DONE` |
| `error` 或 `report` 里有「人工中止/用户中止/主管中止/手动中止/人工叫停」 | 台账是 `FAILED` → `FAILED`（人工关单，见 C3）；否则 `REVIEW` |
| `audit.verdict === 'FAIL'` | `REVIEW`（否决） |
| `review.verdict === 'PASS'` 且无 `mergeCommit` | `REVIEW`（等合并） |
| `review.verdict === 'FAIL'` | `REVIEW`（等返工） |
| 有 `report` 且非空、无 `review.verdict` | `REVIEW`（等合并） |
| `childId` 非空且无 `report` | `RUNNING` |
| `childId` 为空且无 `report`、台账不是 `FAILED` | `READY` |
| 台账 `status === 'FAILED'` 且无中止字样 | 无法判定（实测 0 条） |

两点口径（审校后改）：
- 中止要从 `error` 里读，不能只读 `report`：#13、#254 的 `report` 是空的，`error` 才有「人工中止」。`error` 由 cancel 路径写（`lib/runtime.js:102`、`lib/watcher-command.js:105` → `settleIssue(dir, id, { ok: false, error: '人工中止' })`），是设计口径而不是事故（`lib/ops.js:157` 文档原文「中止：…账本落 FAILED（人工中止）」）。
- 「有 `mergeCommit`」排在「中止」前面：`error` 是历史值，单子被复活、合并后仍留着它 —— `#128`、`#172` 就是 `DONE` + `error:"人工中止"` + `mergeCommit` 在册。按 `error` 单判会把这两条误判成 `FAILED`（返工时脚本第一版就撞上了）。

## 总表（245 条全覆盖）

统计口径（审校后口径，245 行快照）：**一致 236 条 / 不一致 9 条 / 按上表推不出（无法判定）0 条**；9 条每组见「差异归类」。
表是**写入时快照**（提交 `1a1395e` 时的台账状态）：此后 `#253` 已由 `merge issue-253` 转 `DONE`、`#255` 自身已转 `REVIEW`，`#256` 是写入之后新建的单（`READY`），与表内对应行不同；这三种都属「事实表算出来的值 = 台账值」，复算（当前 246 单）仍是不一致 9、无法判定 0。
类列：`merged` 有 mergeCommit、`await-merge` 审校 PASS 等合并、`rework` 审校 FAIL 待返工、`report` 有报告无审校结论、`inflight` 在飞、`ready` 待开工、`aborted` 中止（人工关单，见 C3，**不是差异**）、`C1a`/`C1b`/`C1c`/`C2` 见下一节。`—` = 按事实表推不出。

| # | 台账 | 期望 | 类 |
|---|---|---|---|
| 2 | DONE | DONE | merged |
| 3 | DONE | DONE | merged |
| 4 | DONE | DONE | merged |
| 5 | DONE | DONE | merged |
| 6 | DONE | DONE | merged |
| 7 | DONE | DONE | merged |
| 8 | DONE | DONE | merged |
| 9 | DONE | DONE | merged |
| 10 | DONE | DONE | merged |
| 11 | DONE | DONE | merged |
| 12 | DONE | DONE | merged |
| 13 | FAILED | FAILED | aborted |
| 14 | DONE | DONE | merged |
| 15 | DONE | REVIEW | C1a |
| 16 | DONE | REVIEW | C1a |
| 18 | DONE | DONE | merged |
| 19 | DONE | DONE | merged |
| 21 | DONE | DONE | merged |
| 22 | DONE | DONE | merged |
| 23 | DONE | DONE | merged |
| 24 | DONE | DONE | merged |
| 25 | DONE | DONE | merged |
| 26 | DONE | DONE | merged |
| 27 | DONE | DONE | merged |
| 28 | DONE | DONE | merged |
| 29 | DONE | DONE | merged |
| 30 | DONE | DONE | merged |
| 31 | DONE | DONE | merged |
| 32 | DONE | DONE | merged |
| 33 | DONE | REVIEW | C1a |
| 34 | DONE | DONE | merged |
| 35 | DONE | DONE | merged |
| 36 | DONE | DONE | merged |
| 37 | DONE | DONE | merged |
| 38 | DONE | DONE | merged |
| 39 | DONE | DONE | merged |
| 40 | DONE | DONE | merged |
| 41 | DONE | DONE | merged |
| 42 | DONE | DONE | merged |
| 43 | DONE | DONE | merged |
| 44 | DONE | DONE | merged |
| 45 | DONE | DONE | merged |
| 46 | DONE | DONE | merged |
| 47 | DONE | DONE | merged |
| 48 | DONE | DONE | merged |
| 49 | DONE | DONE | merged |
| 50 | FAILED | DONE | C2 |
| 51 | DONE | DONE | merged |
| 52 | FAILED | DONE | C2 |
| 53 | FAILED | DONE | C2 |
| 54 | DONE | DONE | merged |
| 55 | DONE | DONE | merged |
| 56 | DONE | DONE | merged |
| 57 | DONE | DONE | merged |
| 58 | DONE | DONE | merged |
| 59 | DONE | DONE | merged |
| 60 | DONE | DONE | merged |
| 61 | DONE | DONE | merged |
| 62 | DONE | DONE | merged |
| 63 | DONE | DONE | merged |
| 64 | DONE | DONE | merged |
| 65 | DONE | DONE | merged |
| 66 | DONE | DONE | merged |
| 67 | DONE | DONE | merged |
| 68 | DONE | DONE | merged |
| 69 | DONE | DONE | merged |
| 70 | DONE | DONE | merged |
| 71 | DONE | DONE | merged |
| 72 | DONE | DONE | merged |
| 73 | DONE | DONE | merged |
| 74 | DONE | DONE | merged |
| 75 | DONE | DONE | merged |
| 76 | DONE | DONE | merged |
| 77 | DONE | DONE | merged |
| 78 | DONE | DONE | merged |
| 79 | DONE | DONE | merged |
| 80 | DONE | DONE | merged |
| 81 | DONE | DONE | merged |
| 82 | DONE | DONE | merged |
| 83 | DONE | DONE | merged |
| 84 | DONE | DONE | merged |
| 85 | DONE | DONE | merged |
| 86 | DONE | DONE | merged |
| 87 | DONE | DONE | merged |
| 88 | DONE | DONE | merged |
| 89 | DONE | DONE | merged |
| 90 | DONE | DONE | merged |
| 91 | DONE | DONE | merged |
| 92 | DONE | DONE | merged |
| 93 | DONE | DONE | merged |
| 94 | DONE | DONE | merged |
| 95 | DONE | DONE | merged |
| 96 | DONE | DONE | merged |
| 97 | DONE | DONE | merged |
| 98 | DONE | DONE | merged |
| 99 | DONE | DONE | merged |
| 100 | DONE | DONE | merged |
| 101 | DONE | DONE | merged |
| 102 | DONE | DONE | merged |
| 103 | DONE | DONE | merged |
| 104 | DONE | DONE | merged |
| 105 | DONE | DONE | merged |
| 106 | DONE | DONE | merged |
| 107 | DONE | DONE | merged |
| 108 | DONE | DONE | merged |
| 109 | DONE | DONE | merged |
| 110 | DONE | DONE | merged |
| 111 | DONE | DONE | merged |
| 112 | DONE | DONE | merged |
| 113 | DONE | DONE | merged |
| 114 | DONE | REVIEW | C1c |
| 115 | DONE | DONE | merged |
| 116 | DONE | DONE | merged |
| 117 | DONE | DONE | merged |
| 118 | DONE | DONE | merged |
| 120 | DONE | DONE | merged |
| 121 | DONE | DONE | merged |
| 122 | DONE | DONE | merged |
| 123 | DONE | DONE | merged |
| 124 | DONE | DONE | merged |
| 125 | DONE | DONE | merged |
| 126 | DONE | DONE | merged |
| 127 | DONE | DONE | merged |
| 128 | DONE | DONE | merged |
| 129 | DONE | DONE | merged |
| 130 | DONE | DONE | merged |
| 131 | DONE | DONE | merged |
| 132 | DONE | DONE | merged |
| 133 | DONE | DONE | merged |
| 134 | DONE | DONE | merged |
| 135 | DONE | DONE | merged |
| 136 | DONE | DONE | merged |
| 137 | DONE | DONE | merged |
| 138 | DONE | DONE | merged |
| 139 | DONE | DONE | merged |
| 140 | DONE | DONE | merged |
| 141 | DONE | DONE | merged |
| 142 | DONE | DONE | merged |
| 143 | DONE | REVIEW | C1b |
| 144 | DONE | DONE | merged |
| 145 | DONE | DONE | merged |
| 146 | DONE | DONE | merged |
| 147 | DONE | DONE | merged |
| 148 | DONE | DONE | merged |
| 149 | DONE | DONE | merged |
| 150 | DONE | DONE | merged |
| 151 | DONE | DONE | merged |
| 152 | DONE | DONE | merged |
| 153 | DONE | DONE | merged |
| 154 | DONE | DONE | merged |
| 155 | DONE | DONE | merged |
| 156 | DONE | DONE | merged |
| 157 | DONE | DONE | merged |
| 158 | DONE | DONE | merged |
| 159 | DONE | DONE | merged |
| 160 | DONE | DONE | merged |
| 161 | DONE | DONE | merged |
| 162 | DONE | DONE | merged |
| 163 | DONE | DONE | merged |
| 164 | DONE | DONE | merged |
| 165 | READY | READY | ready |
| 166 | DONE | DONE | merged |
| 167 | DONE | DONE | merged |
| 168 | DONE | DONE | merged |
| 169 | DONE | DONE | merged |
| 170 | DONE | DONE | merged |
| 171 | READY | READY | ready |
| 172 | DONE | DONE | merged |
| 173 | DONE | DONE | merged |
| 174 | DONE | DONE | merged |
| 175 | DONE | DONE | merged |
| 176 | DONE | DONE | merged |
| 177 | DONE | DONE | merged |
| 178 | DONE | DONE | merged |
| 179 | DONE | DONE | merged |
| 180 | DONE | DONE | merged |
| 181 | DONE | DONE | merged |
| 182 | DONE | DONE | merged |
| 183 | DONE | DONE | merged |
| 184 | DONE | DONE | merged |
| 185 | DONE | DONE | merged |
| 186 | READY | READY | ready |
| 187 | DONE | DONE | merged |
| 188 | DONE | DONE | merged |
| 189 | DONE | DONE | merged |
| 190 | DONE | DONE | merged |
| 191 | DONE | DONE | merged |
| 192 | DONE | REVIEW | C1c |
| 193 | DONE | DONE | merged |
| 194 | DONE | DONE | merged |
| 195 | DONE | DONE | merged |
| 196 | DONE | DONE | merged |
| 197 | DONE | DONE | merged |
| 198 | DONE | DONE | merged |
| 199 | DONE | DONE | merged |
| 200 | DONE | DONE | merged |
| 201 | DONE | DONE | merged |
| 203 | DONE | DONE | merged |
| 204 | DONE | DONE | merged |
| 205 | DONE | DONE | merged |
| 206 | DONE | DONE | merged |
| 207 | DONE | DONE | merged |
| 208 | DONE | DONE | merged |
| 209 | DONE | DONE | merged |
| 210 | DONE | DONE | merged |
| 211 | DONE | DONE | merged |
| 212 | DONE | DONE | merged |
| 213 | DONE | DONE | merged |
| 214 | DONE | DONE | merged |
| 215 | DONE | DONE | merged |
| 217 | DONE | DONE | merged |
| 218 | DONE | DONE | merged |
| 219 | DONE | DONE | merged |
| 220 | DONE | DONE | merged |
| 221 | DONE | DONE | merged |
| 222 | DONE | DONE | merged |
| 223 | DONE | DONE | merged |
| 224 | DONE | DONE | merged |
| 225 | DONE | DONE | merged |
| 226 | DONE | DONE | merged |
| 227 | DONE | DONE | merged |
| 228 | DONE | DONE | merged |
| 229 | DONE | DONE | merged |
| 233 | DONE | DONE | merged |
| 234 | DONE | DONE | merged |
| 235 | DONE | DONE | merged |
| 236 | DONE | DONE | merged |
| 237 | DONE | DONE | merged |
| 238 | DONE | DONE | merged |
| 239 | DONE | DONE | merged |
| 240 | DONE | DONE | merged |
| 241 | DONE | DONE | merged |
| 242 | DONE | DONE | merged |
| 243 | DONE | DONE | merged |
| 244 | DONE | DONE | merged |
| 245 | DONE | DONE | merged |
| 246 | DONE | DONE | merged |
| 247 | DONE | DONE | merged |
| 248 | DONE | DONE | merged |
| 250 | READY | READY | ready |
| 251 | REVIEW | REVIEW | rework |
| 252 | DONE | DONE | merged |
| 253 | REVIEW | REVIEW | report |
| 254 | FAILED | FAILED | aborted |
| 255 | RUNNING | RUNNING | inflight |

## 差异归类（按「造成它的隐含规则」聚）

9 条不一致，收成 2 类（C1、C2）；另有 C3 看起来像差异、其实不是（审校纠正的误判）。**共同点是：`status` 的取值集合是按「流程阶段」设计的，但实际被当成「关单/收摊」用** —— 于是 `DONE` 被借去表示「结论型关单」；`FAILED` 一侧的「人工关单」并没有借，它由 `error` 字段区分，见 C3。

### C1：台账写 `DONE`，但没有 `mergeCommit` 字段（6 条）

`DONE` 在这里有两种含义：**已落地** 与 **结论型关单**。三个子成因：

| 子类 | 单号 | 成因 | 写 status 的那几行 |
|---|---|---|---|
| C1a | #15 #16 #33 | `mergeCommit` 字段是后加的；这三条合并得早，git 里有 `merge issue-15/16/33` 提交且都是主干的祖先，只是台账没记这个字段 | 现在写 `mergeCommit` 的是 `lib/concerto-dispatch-land.js:54`（先写 sha）→ `:63`（settleIssue 写 `DONE`）；`#128` 之前这一步不存在 |
| C1b | #143 | git 侧确实落了（主干 `7196524`），但台账写回撞 Windows 瞬时 `EPERM`，之后由人工补 `status=DONE`、没补 `mergeCommit` | 人工补写走 `lib/tools-concerto-set.js` 的 status 通道（守卫见 `lib/concerto-store.js:544`）；台账写盘的瞬时失败由 `#203`/`#204` 修（`writeFileAtomicAsync` 全量替换裸 `rename`） |
| C1c | #114 #192 | **关单不等于合并**：#114 的结论是「这个文件不能拆」，#192 的结论是「本单已被 #182 吸收，未独立施工」——两条都没打算产生合并提交，台账却只能用 `DONE` 表示「收摊了」 | 没有代码路径写它们，是人工/结算把 status 置 `DONE`；`isLanded()` 只看「`DONE` 或 `mergeCommit`」（`lib/concerto-store.js:408-410`），于是这类关单在机器眼里等同「已落地」 |

C1c 是本报告里唯一**今天仍然成立**的语义缺口：任何「调研后结论是不做」「被别的单吸收」的单子，都只能借用 `DONE`，而 `DONE` 会被 `isLanded()` 当成「有合并提交可追溯」，`ALREADY_MERGED` 的文案也照这个前提去问 `mergeCommit`（`lib/concerto-gates-merge.js:196`：`DONE，mergeCommit 缺失——旧台账遗留`）。

### C2：台账写 `FAILED`，但 `mergeCommit` 在册、且那个提交不在主干历史里（3 条：#50 #52 #53）

实测：三条的 `mergeCommit`（`c5f0761` / `5df34f0` / `e48dcb0`）都存在于对象库、`git log -1` 能读到 `merge issue-50/52/53`，但**任何 ref 都到达不了它们**（`git branch -a --contains` 为空），且 #52/#53 合并提交的第一父提交也不在主干历史里。也就是说：合并当时记的「主干 HEAD」后来被主干历史重写甩掉了，而那些提交成了孤儿。

为什么台账会记下它：`mergeCommit` 取自合并完成后的 `git rev-parse HEAD`（`lib/concerto-gates-merge.js:1180-1188`）并立即落账（`:1195`）——它记的是「当时主干 HEAD 的快照」，不校验这个提交以后还在不在主干。

为什么 status 是 `FAILED`：**写点未定位（疑似人工置 `FAILED`，未验证）**。可以排除 `settleIssue` 收尾：`settleIssue` 写 `FAILED` 一定同时写 `error`（`lib/concerto-dispatch-land.js:282`），而且这条规矩在 `#94` 之前就有了 —— 旧实现 `git show 5d6dd7f:lib/concerto-dispatch.js` 里第 2068 行的注释是「失败 → FAILED + error」，第 2081 行的断言是 `i13.status === 'FAILED' && i13.error === '测试没通过'`。这三条的台账里**没有 `error`**，所以不是它写的。两条报告里写着「已回退：主干 reset 到 …，用户判定这段是多余入口 / 方向错误」，人工干预确实发生过，但账本只留下 `report`，没留写者痕迹。

不会再新增（判据挂在守卫上，不是挂在「`#94` 修了 settleIssue」上）：今天能改 status 的入口都要过 `lib/concerto-store.js:544` 的 `ISSUE_ALREADY_CLOSED`，而 `isLanded()`（`:408-410`）把「`mergeCommit` 在册」也算已落地 —— 对这三条单再 `set status=FAILED` 会被拒（`lib/tools-concerto-set.js:93-99` 是那条回执文案）；`settleIssue` 一侧由 `lib/concerto-dispatch-land.js:276` 的 `keep`（`isLanded(before) && status !== 'DONE'` 时不写 status）兜住。要注意这对「孤儿提交」本身没有帮助：主干历史被重写后 `mergeCommit` 在册而提交不可达，今天仍会发生 —— 变的只是不会再配上一个 `FAILED`。

### C3：中止（`aborted`，2 条：#13 #254）—— 不构成差异（审校纠正）

前一份报告把这里写成「`FAILED` 被借去表示『放弃』，台账没有字段区分」并据此把 #13 记作不一致、#254 记作无法判定。**两处都错了**，数据本身给的是反例：

- 两条的台账是 `status:"FAILED"` + `error:"人工中止"` —— 区分字段就在同一条记录里。
- 出口是设计好的，不是事故：`code_op cancel` 的实现是 `lib/runtime.js:102`（插件侧）/ `lib/watcher-command.js:105`（收件侧）调 `settleIssue(dir, id, { ok: false, error: '人工中止' })`，`lib/concerto-dispatch-land.js:269` 翻成 `FAILED`、`:282` 同时写 `error`；`lib/ops.js:157` 的操作表原文就是「中止：打断该 issue 的子会话，账本落 FAILED（人工中止）」。
- 所以按事实表：#13、#254 都判 `FAILED`，与台账一致 —— 表里类列记 `aborted`，不计入差异（`#254` 的 `triage.decision==='blocked'` 只说明它被挡住误派，跟状态含义无关）。
- 前一份报告把 #13 判成「期望 `REVIEW`（等返工）」也错在判定顺序：`review.verdict==='FAIL'` 是历史，单子随后被主动关掉；事实表里「中止」必须排在「审校 FAIL」之前。

唯一残留的坑是 `error` 是历史值、复活后不会清掉（`#128`、`#172`：`DONE` + `mergeCommit` 在册 + `error:"人工中止"`）—— 所以事实表把「有 `mergeCommit`」排在「中止」之前。这是判定顺序问题，不是语义缺口：要机器读「这条是不是被放弃的」，读 `error` 就够，不必新造字段。

## 写 status 的位置清单

全仓 `grep -n "status: '" lib/*.js` 结果里，真正会落台账的就是下面这些（其余全是 demo/自检夹具，以及 `lib/remote-sync.js:155` 这类 action 字面量 —— 后者最终也从 `lib/watcher-remote.js:102` 落盘）。**除「远端导入直推新行」（`lib/remote-store.js:300`，见本节末）之外，落盘漏斗是 `lib/concerto-store.js:524` 的 `applyIssuePatch`**（它前面挂着 `assertChildIdResolvable` 身份闸 `:536`、`ISSUE_ALREADY_CLOSED` 终态闸 `:544`、`ISSUE_STATUS_REGRESSION` 单调性闸 `:552`）。

经 `applyIssuePatch` → `mutateLedger` 的写点：

| 写点 | 何时写 | 写什么 |
|---|---|---|
| `lib/concerto-store.js:516`（`rowDefaults`，被 `:538` 用） | 新建行 | `READY` |
| `lib/concerto-dispatch-bind.js:126` → `:304`（`nextStatus` 在 `:293`） | 备单/绑定副本 | `RUNNING`（已有 `RUNNING`/`REVIEW` 则保持原状） |
| `lib/concerto-dispatch-send.js:387` / `:438` | 派单成功 | `RUNNING`（`keepReview` 时不改） |
| `lib/concerto-dispatch-send.js:215` | `reopen` 重开成新尝试 | `READY` |
| `lib/tools-concerto-set.js:415` | `set childId=` 且非 `keepReview` | `RUNNING` |
| `lib/concerto-dispatch-land.js:269` | 子会话结算 | `REVIEW`（成功未合）/ `DONE`（`merged:true`）/ `FAILED`（结局异常） |
| `lib/concerto-dispatch-land.js:54` → `:63` | 合并落地 | 先写 `mergeCommit`，再经 `settleIssue` 写 `DONE` |
| `lib/concerto-gates-merge.js:619-621` | 判定需人确认 | `APPROVING` |
| `lib/concerto-gates-merge.js:591` | 在 `APPROVING` 上被拒 | 退回 `REVIEW` |
| `lib/index-child-end.js:276` / `:334` | 子会话非正常结束/审校写回失败兜底 | `REVIEW` |
| `lib/tools-concerto-regress.js:38` / `:82` | 开回归单 | `READY` |
| `lib/concerto-pr-create.js:41`（`persistPrIdentity`，`:39-44`） | 提 PR 成功 | `REVIEW`（`executionStatus` 同写）；生产调用点 `lib/tools-concerto-pr.js:45`、`lib/watcher-command.js:120`。经 `upsertIssue` → `applyIssuePatch`，不是直推 |
| `lib/remote-store.js:209` / `:279`、`lib/watcher-remote.js:102`（`applyRemoteActions`，patch 由 `lib/watcher-remote.js:41` 的 `remoteWriteback` 给出） | 远端权威回放 | 远端结论；`reopen` 且 `source:'remote'` 时顺带作废旧 `mergeCommit`（`lib/concerto-store.js:559`）。`lib/watcher-remote.js:68` 只是 `newAttempt` 的 `status:'READY'` patch 字面量，不写盘 |

补上 `persistPrIdentity` 这行时顺带记一个**写点语义**问题（不归本报告修）：它把单推进 `REVIEW`（= 待合并区），而这个状态按流程本该只由 settle/落地写；「PR 建成功」并不等于「写完待合并」。本报告只补清单，不改行为。

不经 `applyIssuePatch` 的写点（属已知例外）：

- `lib/remote-store.js:300`（`importRemoteIssues` 内）：`importedRow`（`:151-178`，`:170` 写 `READY`）造出的新行直接 `data.issues.push(row)` 进 `mutateLedger` 的快照 —— 推的是**台账行本体**，与同函数里 `results.push({ …, status: 'tombstoned' | 'updated' | 'imported' })`（`:272` / `:297` / `:301`）那种**结果标签**不是一回事（后者只是回执，不落盘）。新行因此不经过身份/终态/单调性三道闸（新行没有前态，三道闸本来也无从施加），形态上确实是绕开漏斗的直写；已有行的远端更新（`:279`）仍走 `applyIssuePatch`。
- `lib/concerto-reconcile.js:35`：进程重启收敛，直接 `issue.status = 'READY'` 改内存对象（`revive()` 内，`RUNNING` 且会话不活的才动），随后由 `mutateLedger` 统一落盘。它不走 `applyIssuePatch`，所以 `ISSUE_STATUS_REGRESSION` 那道「`RUNNING` 不许回 `READY`」的闸在它这里是绕开的 —— 这是有意的（收敛本来就是把 `RUNNING` 收回 `READY`），但形态上就是补丁。

经漏斗但显式登记放行闸的写（不是补丁）：`opts.reopen === true`（`lib/concerto-store.js:544`）与 `opts.force === true` / `opts.origin === 'rollback'` / `opts.source === 'remote'`（`lib/concerto-store.js:552`），这是绕闸的**唯一**合法形态 —— 闸自己认得这些 opts。人工 `code_op set status=...` **不带**它们（`lib/tools-concerto-set.js:87` → `upsertIssue(dir, patch)`，无 opts），所以它同样受三道闸约束：把已落地的单打回非 `DONE` 会被 `ISSUE_ALREADY_CLOSED` 拒、把在跑的单打回 `READY` 会被 `ISSUE_STATUS_REGRESSION` 拒，`lib/tools-concerto-set.js:93-99` 正是那两条拒写的回执文案，不是旁路。换句话说，人工 set 能修的是「往前推」的错位，反向要靠运维入口的 `reopen`/`force`。

`decideRelease()`（`lib/concerto-gate-policy.js:126`/`:139`/`:149`）**只返回** status、不自己写盘；真正的写是调用方 `lib/concerto-gates-merge.js:576` 拿到 `decision` 之后落账。这一点容易看错：把 `concerto-gate-policy.js` 当成第三个权威写点会数错。

## 结论

**这 9 条差异里，7 条是一次性历史残留，2 条（C1c）是现在仍在发生的规则冲突。**

- **历史残留（7 条，不会再新增）**：C1a 3 条（`#128` 前后口径差，git 里都有合并提交，只是台账没记字段）、C1b 1 条（台账写盘瞬时失败 + 人工补写）、C2 3 条（`mergeCommit` 在册但孤儿，`FAILED` 的写点未定位；主干历史在 12-04 之后被重写过）。C2 的「不会再新增」挂在守卫上：今天人工置 `FAILED` 会撞 `ISSUE_ALREADY_CLOSED`（`lib/concerto-store.js:544`）。
- **仍在发生的规则冲突（语义缺口，可复发）**：
  - **C1c（`DONE` 承担「结论型关单」）**：#114、#192 都是这种。任何「调研后不做」「被别的单吸收」的单子今天还会走同一条路；而 `isLanded()`（`lib/concerto-store.js:408`）会把它们当成「已落地」，`ALREADY_MERGED` 文案会去找一个不存在的 `mergeCommit`（`lib/concerto-gates-merge.js:196`）。
- **看起来像差异、其实不是（C3）**：`FAILED` 被 `code_op cancel` 借去表示「人工关单」是设计口径，区分字段是 `error`（由 `lib/runtime.js:102` / `lib/watcher-command.js:105` 经 `settleIssue` 写入，`lib/concerto-dispatch-land.js:282`）。#13、#254 因此都判「一致」。

**「建 / 不建状态机」的一句话判据**：这 9 条差异里没有一条是「同一批复写逻辑来回打架」造成的持续漂移（那才需要状态机把「谁压谁」收成一张表）；它们缺的是**一个字段级语义**（`DONE` 是否真落地），不是**一根状态轴** —— `FAILED` 一侧已经有区分字段（`error`），不需要第二套。所以：**只要出现「`DONE` 无 `mergeCommit` 且无落地说明」的单子继续新增，就说明这种借用还在发生 —— 此时值得做的也是加一个 `closedReason` 枚举字段 + 一条机器判据（`DONE` 必须带 `mergeCommit` 或 `closedReason`），仍不需要状态机。若这类不再新增，则连字段都不必加。** 本单只量差异，不补这根轴（用户已否）。

## 验证

- 对账脚本（只读，`JSON.parse` 后按字段判）：快照 `245` 条全部解析成功、`bad=0`；`match=236`、`mismatch=9`、`undecidable=0`；聚类 `DONE→REVIEW 6`、`FAILED→DONE 3`。当前台账（`246` 单，#256 是快照之后新建的）复算 `match=237`、`mismatch=9`、`undecidable=0`，差异集合仍是 `{15 16 33 50 52 53 114 143 192}`。
- 每条差异都做了 git 侧核实：`git cat-file -t` + `git merge-base --is-ancestor <sha> main` + `git for-each-ref --contains <sha>`，外加按**前缀锚定**的 `git log --all --grep="^merge issue-<id>"`（不锚定会撞 `#6`/`#60-69` 一族）。注意 #15/#16 的合并提交主题带后缀 —— `346bafa merge issue-15: honor rebased, abort on conflict, guard ledger write, whitelist issueId`、`7121b71 merge issue-16: path traversal guards, memory visibility, argv-form gh calls` —— 所以 `^merge issue-15$` 这种**行尾也锚死**的写法查不到它们（前一份报告写的就是这个错口径）；`#33` 是 `86b82b3 merge issue-33`。三条都 `merge-base --is-ancestor … main` 成立。
- 台账只读证明（施工单要求「前后 sha256 一致」）：这条要求在多会话共用 `.coordinate` 时不成立 —— 写入时实测前 `a64547f2…fe97e`（246 文件）→ 后 `4779ec19…e0dea`（246 文件），逐文件 mtime 定位到的被改文件全是其它单/主管落账（`195.json`、`253.json`、`254.json`、`255.json` + `_meta.json`），不是本单写的；返工时目录已到 247 文件（`#256` 新建）。所以**只读不靠聚合哈希证明**，靠写域：`git -C <副本> status --porcelain` 里唯一新增文件就是 `docs/` 下这份报告。
- 全部 `lib/*.js:行号` 当场 `grep -n`/窗口读取核对过，未按 diff 偏移推算；本轮返工先把 `main` 合进副本（`git merge main`，main 已到 `e1561a9`），再按**合并后这棵树**重取一遍（`git diff --stat main HEAD -- lib/` 为空，被引文件与主干同源）。
- 本轮返工（审校四条）：① C2 的写点改成「未定位（疑似人工置 `FAILED`，未验证）」，并用旧实现 `git show 5d6dd7f:lib/concerto-dispatch.js`（第 2068 行注释 / 第 2081 行断言）证明 `settleIssue` 从 `#94` 之前就同时写 `error`，把「不会再新增」改挂到 `lib/concerto-store.js:544` 的守卫上；② 承认 `error` 就是区分字段、`cancel` 是设计的关单出口（`lib/runtime.js:102` / `lib/watcher-command.js:105` / `lib/ops.js:157`），C3 重写为「不构成差异」、C4 删除、事实表加「中止读 `error`」一行，并把 #13/#254 在总表改判一致；③ 锚定 grep 的口径改对（#15/#16 的主题带后缀，写实三个 sha）；④ 在「前提修正」末声明偏离第 3 步（差异原因集中到「差异归类」一节而不是每行一列）。
- 返工（上一次审校）：写点清单按同一份 `grep -n "status: '" lib/*.js` 重判，补了 `lib/concerto-pr-create.js:41`（`persistPrIdentity`，生产调用点 `lib/tools-concerto-pr.js:45`、`lib/watcher-command.js:120`）与 `lib/remote-store.js:300`（`importedRow` `:151-178`、`:170`），把 `lib/watcher-remote.js` 的写点从 `:68`（patch 字面量）更正为 `:102`（`applyRemoteActions` 里的 `upsertIssue`），并更正了「人工 `code_op set status=` 绕过守卫」的旧说法。`lib/remote-store.js` 那条同时点明「推台账行本体（`:170`）」与「`results.push` 结果标签（`:272`/`:297`/`:301`）」的区别，防止下次把结果标签当成行字段。
- `npm test`：未执行（本单只加一份 docs 文件，不触代码路径；合并闸会在合并树自跑）。
- `code_constraints check`：见下方「收尾核对」。

## 遗留

- 本报告只量差异，**没有修任何错状态**（施工单明确要求另开单、单条批）。若要收，C1c 是按「加字段 + 机器判据」收，不是按「改台账值」收。
- C2 那 3 条孤儿提交的**内容是否以别的形式落进主干**，本次没有逐 hunk 比对（规则要求按 hunk 对主干，成本高且不影响本单结论：无论落没落，台账的 `mergeCommit` 都已不可追溯）。
- `triage` 不参与状态推导：它只是防误派的标记（`#254` 的 `blocked` 曾被前一份报告当成状态含义读，是误判）。要不要把它纳入事实表，属于「状态机口径」决策，本单不碰。
- 已知上限：事实表是施工单给的，不是从代码里推出来的；`REVIEW` 的两种含义（等合并 / 等返工）在表里被压成同一个值，因此「审校 FAIL 却标 READY」这类差异本表查不出来（实测没有这类）。

<!--FOOTER-->

- [经验] 对账/体检类只读单的正确产出是「分类 + 每类的写点代码 + 是否仍在发生」，不是「列一张差异清单」——差异条数会变，分类与写点才会长期指导决策。另一个教训：下「某状态承担两种语义、台账没有字段区分」这种结论前，先把**同一批记录的全部字段**扫一遍 —— `FAILED` 的中止有 `error` 区分，前一份报告只看 `report` 就把它写成语义缺口，整类差异因此站不住。@nongate:判据引擎只看 diff 的写域/行号/迁移模式，无法判断「一份对账报告的分类是否抓住了真正的成因」；本单用「每类都指到写 status 的代码行 + 用 CREATE_TIME 区分历史/活跃」当机器可核的东西，但没有判据 id 能挂。@blame:planner/plan 「台账 status 无唯一出处」是设计期就留下的洞（状态集合按流程阶段设计，却被当关单用），单条修复补不上。

收尾核对：台账目录聚合 sha256 在本轮返工期间又漂了两次 —— 返工时 `c2adbabb9fe73032a52058b0e328b9756f49d88b452f761d507da03f4468abeb`（247 文件），提交后复算 `dc53ca68586a22db0c8213812e9a03577cc5719dc2842934150fa5b636ac654d`（247 文件）；首轮写入时是 `a64547f2…` / 246 文件。漂移来自其它单/主管落账（`#253`/`#255`/`#256` 等），本单没写过台账 —— 这正是「聚合哈希不能当单会话只读的证明」的现场，见「验证」；`code_constraints check`（dir=副本，scope=docs/**）= `VERDICT: PASS`，跑过两次：合并 main 后的工作区（表源 `tree:f97a0ac…`）与返工提交后（表源 = 本轮返工提交的 tree，现取 `git rev-parse HEAD^{tree}`，本行不钉 sha 以免 amend 后即错；main 为 `e1561a9`）；`git status --porcelain`（副本，提交后）= 干净；本单只新增 `docs/issue-255-state-reconciliation.md` 一个文件（首提交 `1a1395e`，此后两轮审校返工见 `git log --oneline -- docs/issue-255-state-reconciliation.md`）。长期引用请引合并后的主干 merge commit（本行提交号仅供定位副本现场）。
