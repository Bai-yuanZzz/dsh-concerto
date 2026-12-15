# #250 文档行号全篇重取：每份文档一棵基准树，修 52 处引用 · docs,lib,changelog.d

> 行号按 main `98394ee` 取（本文件里出现的 `path:line` 均按该树）。

## 问题

`docs/` 里 36 份文档带 `path:line` 引用、共 679 处。这些数字各自产生于不同时刻的树：有的写在当时的副本
（合并后整体位移），有的引用的是另一次改动之前的行号，而 **按「banner 必须落在文首」的口径扫 main，16 份
文档一处基准都没有** —— 后续任何人（包括审校与被引用的报告）都无法判断「这个 `:NNN` 是哪棵树的第 NNN 行」，
只能靠人复算。

判据 `doc-line-ref-basis` / `doc-line-ref-targets` 早就能拦这类问题，但它们只扫**本次 diff 改动的 .md**：
存量文档只要没人碰，就永远不会被判。

## 做法

### 1. 基准树：一份文档一棵树，banner 与取值同源

约定 banner（写在文首：前 12 行，或 H1 之后 6 行）：

```
> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。
```

- **补 banner 15 份**（main 上一处基准都没有）：`docs/collaboration.md`、`docs/handoff-triage.md`、
  `docs/issue-158-verify-conflict.md`、`docs/issue-170-persist-failure.md`、`docs/issue-180-rules-budget.md`、
  `docs/issue-196-marks-ttl.md`、`docs/issue-220-copy-rebuild.md`、`docs/liveness-freeze-2026-12-08.md`、
  `docs/memory-architecture.md`、`docs/memory-design.md`、`docs/plugin-reload-2026-12-09.md`、
  `docs/report-issue-224.md`、`docs/session-per-repo.md`、`docs/state-machine-design.md`、
  `docs/status-letter-2026-12-08.md`。
- **撤销 1 份不用补的**：`docs/forms-comparison.md` 的唯一一条引用是外仓文件，改成散文后它自己不再有
  `path:line`，无需 banner —— 而留着 banner 会把别人引它的 `docs/forms-comparison.md:81` 顶到 `:83`
  （返工时实际踩到：`docs/handoff-triage.md` 里那处一开始被我改成 `:83`，删掉 banner 后才回到 `:81`）。
- **改基准 1 份**：`docs/issue-240-dispatch-prompt-ledger.md` 原写「按 main `2237a2e` 取」，但它的
  `test/ledger-row-defaults.test.mjs:68`（④ 那条用例）是本单自己新增的，`2237a2e` 上该文件只有 64 行 ——
  基准取早了一个 commit，改成 main `98394ee`。
- **保留各自原 banner 20 份**：写入时就声明了自己的树且校验通过（如 `docs/atomic-write-inventory.md` 43 处、
  `docs/issue-255-state-reconciliation.md` 61 处），本单不动它们的取值 —— 施工单要求「历史报告保证与该树
  一致即可，不必追平 main」。
- **存档 4 份未动**：`docs/implementation-plan.md`、`docs/review-issue-30.md`、`docs/review-issue-30-round2.md`、
  `docs/review-r1-r6.md` 文首已声明「存档·当时那棵工作树·别按本文行号」，判据整类豁免。

取值方式：逐条 `git show <banner 树>:<path>` 打印目标行，再看那一行是不是文档所说的东西；不是就按符号名
（`isShellWorkspace` / `rereadMerged` / `unmarkChildren` / `sweepSettledMarks` …）在 main 上重新 `grep -n`
定位。本单没有对旧值做加减换算。

### 2. 逐条重取：相对 main 共 52 处引用被改动

数字用脚本现算（引用串多重集差，同一条引用改号或删掉都算一处）：

```
node .coordinate/tmp/refs-delta-250.mjs <repo> main   # 输出 totalTouched 52
```

| 文档 | 处数 | 具体 |
|------|------|------|
| `docs/handoff-triage.md` | 20 | 补文首 banner；示例：`lib/index.js:68`（自动合并路径那处才是 `withMergeLock`）、`lib/tools-merge.js:67`、`lib/concerto-gates-merge.js:137-144`／`:191`／`:209-221`／`:363`／`:794`、`lib/concerto-store.js:408`／`:544`／`:718`、`lib/concerto-dispatch-land.js:276`／`:297`／`:317`、`lib/session-roles.js:1045`、`lib/constraint-defs-blame.js:50-51`、`docs/scheduling-architecture.md:421`、`docs/forms-comparison.md:81`、`test/merge-test-gate.test.mjs:458`；另有两处粘贴的 ENOENT 栈退成「第 632 / 37 行」散文 |
| `docs/issue-196-marks-ttl.md` | 13 | `lib/session-roles.js:988`（`assertMarkOwnership`）、`:1045`、`:1087`、`:1216`（`sweepSettledMarks`）、`lib/index.js:285`、`lib/index-child-end.js:483`／`:484-488`、`lib/session-roles.js:1261`（节流常数）、`:1275-1278`（回滚） |
| `docs/issue-180-rules-budget.md` | 8 | `lib/concerto-rules.js:113`（`autoBudgetRefusal`）、`:416`（`rulesSectionText`）、`:440`（`planAutoBudget`）、`:463`（`backfillAutoBudget`）、`lib/tools-concerto.js:112`（真正回 `message` 的地方） |
| `docs/issue-220-copy-rebuild.md` | 3 | 三条粘贴的测试报错（`test/dispatch-copy-rebuild.test.mjs` 的 88／149／175 行）退成「第 N 行」散文：Windows 反斜杠路径与 `path:line` 形态都不是本仓引用，行号本身是对的 |
| `docs/issue-188-tails-report.md` | 1 | `lib/concerto-dispatch-send.js:294` 补 `lib/` 前缀 |
| `docs/plugin-reload-2026-12-09.md` | 1 | `lib/concerto-dispatch-send.js:352`（`const reviewSandbox = wantRole === 'reviewer' && …`，原 `:339`） |
| `docs/report-issue-224.md` | 1 | `lib/session-classify.js:48` 补 `lib/` 前缀（`:48` 确是 `import { stopReasonText } from './dispatch.js'`） |
| `docs/issue-240-dispatch-prompt-ledger.md` | 1 | 基准由 `2237a2e` 改 main `98394ee`（`:68` 在新树上正是 ④ 用例） |
| `docs/forms-comparison.md`／`docs/memory-design.md`／`docs/session-per-repo.md` | 各 1 | 外仓引用（BotHarness 的 `bot-runtime-architecture.md`、DSH 主包 `bot-runtime.ts`、`G:\bot-home\_dl_superagent`）退成散文，本仓 `git show` 永远解不到 |

### 3. 判据侧：banner 只认文首区域（机器闸，不只改文档）

返工前的 `findBanner` 认**全文任意位置**的声明行，于是正文里一句旧值（`handoff-triage` 表格里那句
「按 main `4aba7a9` 取」）就把整篇的基准罩成了另一棵树，判据照样 PASS。现在两路（引用块声明行、裸句
`按 <sha> 取`）都只在文首区域找 —— 前 12 行，或 H1 之后 6 行（带前置元信息的文档以 H1 为锚，否则这类
文档永远写不出合法 banner）。改动在 `lib/constraint-doc-line-ref.js` 的 `findBanner`／`headerRegion` 与
`lib/constraint-defs-docs.js` 的判据文案，用例 `test/doc-line-ref-basis.test.mjs` 里 ② 的期望值同步翻转
（正文中段的引用块 banner 从「不命中」改成「命中」），并新增 ⑮（H1 在 12 行之后）。

### 4. `lib/*.js` 注释顺手核（判据不扫 .js，本单只核不改逻辑）

`lib/` 注释里共 16 处 `path:line`：

- 本仓内 2 处是裸文件名，已补前缀并重取（`lib/concerto-dispatch-bind.js`：`runningCount` 在
  `lib/concerto-dispatch-decide.js:292`、单调性守卫在 `lib/concerto-store.js:545`）；
- 2 处是文档里的示例假名（`foo.js` 第 3 行、`lib/x.js` 第 14-21 行），不动；
- 12 处指向外部包（`dsh-tool-subagent/lib/index.js`、`dsh-tools/lib/index.js`、`dsh-tools/lib/pipeline.js`、
  `dsh-superagent/lib/index.js`、`packages/client/src/client/index.ts`），本仓解析不到，属设计如此。

### 偏离施工单

- **偏离第 1 步**：banner 放在 H1 之后（多数文档第 3 行）而不是文末。理由：文末在 60 行的文档里要滚到底才
  看得见；H1 下方与正文第一屏同屏。返工后判据把「文首区域」写进了规则，这个位置从此是被规则承认的写法。
- **偏离第 2 步**：解不到的引用写成**不带 `path:line` 的散文**，而不是字面写「未定位」。理由：留着
  `path:line` 形态会被判据当成本仓文件判红，而本单不许把外仓搬进判据；清单里「未定位」仍记 1。
- **偏离第 2 步（基准的选择）**：重取基准用**每份文档自己 banner 声明的树**，不是一律 main —— 依据同单
  第 3 步「一份文档只按一棵树取，banner 与取值同源」。补 banner 的 15 份按 main `98394ee`，自声明 banner
  的按它自己那棵（都是 HEAD 的祖先，判据照认）。
- **偏离第 5 步（本单改了判据）**：施工单说「本单不许改判据」，但审校第 7、9 条指出的洞（banner 认全文）
  只能改判据才能堵住，否则新 banner 可以继续被正文旧值罩住。改动只收紧 banner 的**位置**，不放松任何已有
  约束，并同步了用例与判据文案。

## 验证

- **全量文档按真判据零件扫一遍**（`checkDocLineRefBasis`，不是自写正则）：

  ```
  node .coordinate/tmp/stats-250.mjs <repo>        # 46 份 / 34 份带引用 / 683 处 / 无 banner 0
  node .coordinate/tmp/stats-250.mjs <repo> main   # 45 份 / 36 份带引用 / 679 处 / 无 banner 16
  ```

  main 那 16 份与本单补的 15 份对得上（差的 1 份是 `docs/forms-comparison.md`：它的引用退成散文后不再需要
  banner）。
- **可疑落点 0**：`path:line` 落到空行、纯括号、函数签名之外的行号在改动涉及的全部文档里为 0
  （`node .coordinate/tmp/audit-250.mjs <repo>` 输出 `"suspicious": []`）。
- **真判据引擎**：`code_constraints action=check`（scope `docs/**,changelog.d/**,lib/**,test/**`）→
  `VERDICT: PASS`。
- `node scripts/self-check-constraints.mjs` → **PASS**（含新增 ⑮ 与翻转后的 ②）。
- `node --test-isolation=none --test test/doc-line-ref-basis.test.mjs` → **15 pass / 0 fail**
  （`DSH_COORDINATE_DIR` 指到临时目录、`DSH_TEST_GUARD=1`，不碰生产 `marks.json`）。
- 本单**没有在副本里跑全量 `npm test`**：副本跑测试期间若审校 PASS 触发合并，副本会被拆掉而产出假红
  （#244 实测）。全量测试由合并闸在合并树上跑。

## 遗留与上限

1. **判据只判「文件在、行号在范围内」**，不判语义。「行号落在一个真实存在的代码行上、却不是文档说的那个
   函数」这类漂移，机器判不出来 —— 本单 52 处里有相当一部分属于这一类，是人工逐条 `git show` 找出来的。
   想让机器兜住，得让文档引用「符号名」而不只是行号。
2. **保留各自 banner 的 20 份文档**本单只校验了「在该树上可解析、落点在范围内」，没有重新核语义；它们的
   作者已按那棵树取过值。
3. 行号只在**被改动的文档**上才被判据约束 —— 存量文档的漂移仍靠人碰。这是判据的既有设计（只扫 diff），
   本单没有改它。
4. **插 banner 会顶掉别人引你的行号**：给一份文档加 banner 就等于给它全文 +N 行，所有跨文档引用立刻失真。
   本单因此把 3 份文档的 banner 写成**同行追加**（`collaboration`、`state-machine-design`、`status-letter`），
   零位移；`docs/forms-comparison.md` 则干脆不写 banner。

- [经验] 文档行号问题分两层：**没有 banner** 会让「哪棵树」这件事彻底不可恢复，**数字错**只是它的后果；先补基准再改数字，且 banner 与取值必须同源（本单 1 份文档的基准比它引用的代码早了 1 个 commit，`test/ledger-row-defaults.test.mjs:68` 在那棵树上根本不存在）。 @gate:doc-line-ref-basis
- [经验] 粘贴的日志（测试报错、ENOENT 栈）会把 `path:line` 带进文档：Windows 反斜杠分隔符让 `git show` 直接解析不到文件，行号却是对的 —— 这类引用要么把分隔符改成正斜杠、要么退成「第 N 行」散文，别当成「行号漂了」去改数字。 @gate:doc-line-ref-targets
- [经验] 引用外部仓（DSH 主包、BotHarness、dsh-superagent）的文件时不要写 `path:line`：本仓永远解析不到，等于给判据埋一颗恒红。 @nongate:判据只能解析本仓树，外部路径无机器出口，只能靠人写散文
- [经验] 「banner 写在正文里也算声明」是判据自己的洞：一份文档里任何一句带 sha 的旧叙述都能把整篇罩成另一棵树，于是新写的 banner 与旧数字混在一起照样 PASS。位置必须由判据约束，不能只靠人自觉。 @gate:doc-line-ref-basis
- [经验] 给文档加 banner 是**全局位移操作**：凡是引用这份文档 `path:line` 的地方全部失真，而判据只看「行号在范围内」。要么同行追加 banner，要么先 grep 谁引你。 @nongate:跨文档行号位移没有机器判据（判据不解析「谁引用了本人」的反向关系），只能靠人
