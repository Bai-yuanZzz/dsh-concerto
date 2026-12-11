# #250 文档行号全篇重取：给每份文档一棵基准树，修正 26 处漂移 · docs,lib,changelog.d

> 行号按 main `98394ee` 取（本文件里出现的 `path:line` 均按该树）。

## 问题

`docs/` 里有 34 份非存档文档带 `path:line` 引用、共 430 处（另有 4 份存档 211 处）。这些数字各自产生于不同时刻
的树：有的写于当时的副本（合并后整体位移），有的引用的是另一次改动之前的行号，还有 **12 份根本没有行号基准
banner**（#183 当时只看到「三份」，全量扫出来是 12 份）—— 后续任何人（包括审校与被引用的报告）都无法判断
「这个 :NNN 是哪棵树的第 NNN 行」，只能靠人复算。

判据侧 `doc-line-ref-basis` / `doc-line-ref-targets` 早就能拦这类问题，但它们只扫**本次 diff 改动的 .md**：
存量文档只要没人碰，就永远不会被判。

## 做法

### 1. 基准树：一份文档一棵树，banner 与取值同源

约定 banner（写在 H1 之后，判据两路都能认）：

```
> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。
```

- **补 banner 12 份**（原先一处基准都没有）：`docs/forms-comparison.md`、`docs/issue-158-verify-conflict.md`、
  `docs/issue-170-persist-failure.md`、`docs/issue-180-rules-budget.md`、`docs/issue-196-marks-ttl.md`、
  `docs/issue-220-copy-rebuild.md`、`docs/liveness-freeze-2026-12-08.md`、`docs/memory-architecture.md`、
  `docs/memory-design.md`、`docs/plugin-reload-2026-12-09.md`、`docs/report-issue-224.md`、`docs/session-per-repo.md`。
- **改基准 1 份**：`docs/issue-240-dispatch-prompt-ledger.md` 原写「按 main `2237a2e` 取」，但它的
  `test/ledger-row-defaults.test.mjs:68`（④ 那条用例）是本单自己新增的，`2237a2e` 上该文件只有 64 行 ——
  基准取早了一个 commit，改成 main `98394ee`。
- **保留各自原 banner 19 份**：写入时就声明了自己的树且校验通过（如 `docs/atomic-write-inventory.md` 43 处、
  `docs/issue-255-state-reconciliation.md` 61 处），本单不动它们的取值 —— 施工单要求「历史报告保证与该树一致即可，
  不必追平 main」。
- **存档 4 份未动**：`docs/implementation-plan.md`、`docs/review-issue-30.md`、`docs/review-issue-30-round2.md`、
  `docs/review-r1-r6.md` 文首已声明「存档·当时那棵工作树·别按本文行号」，判据整类豁免。

取值方式：逐条 `git show <banner 树>:<path>` 打印目标行，再看那一行是不是文档所说的东西；不是就按符号名
（`writeRulesDoc` / `isShellWorkspace` / `runningCount` / `unmarkChildren` …）在 main 上重新 `grep -n` 定位。
本单没有对旧值做加减换算。

### 2. 逐条重取：26 处修正

| 文档 | 修正 | 具体 |
|------|------|------|
| `docs/issue-196-marks-ttl.md` | 8 | `:543-572`（`updateMarksFile` 体，原 `:505-536`）、`:572`（体尾 `return writeMarksFileWithRetry(next)`，原 `:534`）、墓碑写 `:156`／读 `:195`（原 `:149`／`:223`）、清理留痕 `:1256`（原 `:1158`）与 `:1242-1251`（原 `:1144-1153`）、`unmark` 归属校验 `:1087-1108`（原 `:1109`）；base `ac591bae` 的第 482 行改用「第 N 行」散文 |
| `docs/handoff-triage.md` | 4 | 两处粘贴的 ENOENT 日志去掉 `path:line` 形态（改「第 632 / 37 行」）、`docs/forms-comparison.md:81` 补 `docs/` 前缀、`lib/studio-gates-merge.js:209-216`（原 `:142`） |
| `docs/issue-180-rules-budget.md` | 3 | 写入期闸 `lib/studio-rules.js:301-305`（原 `:285-289`，两处）、轮转 `:311-313`（原 `:295-297`） |
| `docs/issue-220-copy-rebuild.md` | 3 | 三条粘贴的测试报错把 Windows 反斜杠分隔符改成正斜杠（反斜杠路径按 `path:line` 解析不到文件；行号 88/149/175 在 main 上核对无误） |
| `docs/issue-188-tails-report.md` | 1 | `lib/studio-dispatch-send.js:294` 补 `lib/` 前缀 |
| `docs/plugin-reload-2026-12-09.md` | 1 | `lib/studio-dispatch-send.js:352`（`const reviewSandbox = wantRole === 'reviewer' && …`，原 `:339`） |
| `docs/report-issue-224.md` | 1 | `lib/session-classify.js:48` 补 `lib/` 前缀（`:48` 确是 `import { stopReasonText } from './dispatch.js'`） |
| `docs/issue-240-dispatch-prompt-ledger.md` | 1 | 基准由 `2237a2e` 改 main `98394ee`（`:68` 在新树上正是 ④ 用例） |
| `docs/forms-comparison.md` | 1 | 外部仓文件 `bot-runtime-architecture.md`（第 116-144 行）改成散文（本仓未收该文件） |
| `docs/memory-design.md` | 1 | DSH 主包 `bot-runtime.ts`（第 5257 行）改成散文（外部 checkout，给不出本仓行号） |
| `docs/session-per-repo.md` | 1 | 旧仓 `G:\bot-home\_dl_superagent` 下 `lib/index.js`（第 9309 行）改成散文（外部路径） |
| `lib/studio-dispatch-bind.js` | 2 | 注释里两处裸文件名补 `lib/` 并重取：`runningCount` 在 `lib/studio-dispatch-decide.js:292`（原写 `studio-dispatch-decide.js` 第 276 行，指向 `deriveWriteScope` 的 `norm`）、单调性守卫在 `lib/studio-store.js:545`（原写 `studio-store.js` 第 530 行 —— 那是 `applyIssuePatch` 里 `body` 对象的收尾括号） |

### 清单：文档 → 引用数 → 改了几处 → 未定位几处

扫过 `docs/*.md` 全部 45 份（含 4 份存档）。无 `path:line` 的 12 份略（`agent-bus.md`、`collaboration-review.md`、`constraints.template.md`、`forms-comparison.md`、`issue-157-fs-lock.md`、`issue-237-report.md`、`issue-244-child-liveness-exit.md`、`ledger-write-chain.md`、`memory-design.md`、`open-items.md`、`scheduler.md`、`session-per-repo.md`）。

| 文档 | 引用数 | 改了几处 | 未定位 |
|------|--------|----------|--------|
| `docs/atomic-write-inventory.md` | 43 | 0 | 0 |
| `docs/collaboration.md` | 3 | 0 | 0 |
| `docs/handoff-triage.md` | 28 | 4 | 0 |
| `docs/implementation-plan.md` | 4 | 0｜存档 | 0 |
| `docs/issue-158-verify-conflict.md` | 1 | 0｜仅补 banner | 0 |
| `docs/issue-170-persist-failure.md` | 3 | 0｜仅补 banner | 0 |
| `docs/issue-180-rules-budget.md` | 13 | 3 | 0 |
| `docs/issue-187-review-sandbox-facts.md` | 15 | 0 | 0 |
| `docs/issue-188-tails-report.md` | 26 | 1 | 0 |
| `docs/issue-195-bot-bind-claim.md` | 5 | 0 | 0 |
| `docs/issue-196-marks-ttl.md` | 32 | 8 | 1 |
| `docs/issue-220-copy-rebuild.md` | 14 | 3 | 0 |
| `docs/issue-239-report.md` | 5 | 0 | 0 |
| `docs/issue-240-dispatch-prompt-ledger.md` | 10 | 1 | 0 |
| `docs/issue-241-cancel-unmerged-gate.md` | 19 | 0 | 0 |
| `docs/issue-242-report.md` | 11 | 0 | 0 |
| `docs/issue-243-report.md` | 30 | 0 | 0 |
| `docs/issue-245-report.md` | 10 | 0 | 0 |
| `docs/issue-246-report.md` | 9 | 0 | 0 |
| `docs/issue-247-report.md` | 13 | 0 | 0 |
| `docs/issue-248-report.md` | 27 | 0 | 0 |
| `docs/issue-250-doc-coordinates.md` | 10 | 新写 | 0 |
| `docs/issue-252-report.md` | 7 | 0 | 0 |
| `docs/issue-255-state-reconciliation.md` | 61 | 0 | 0 |
| `docs/liveness-freeze-2026-12-08.md` | 13 | 0｜仅补 banner | 0 |
| `docs/memory-architecture.md` | 1 | 0｜仅补 banner | 0 |
| `docs/plugin-reload-2026-12-09.md` | 5 | 1 | 0 |
| `docs/report-issue-224.md` | 15 | 1 | 0 |
| `docs/review-issue-30.md` | 21 | 0｜存档 | 0 |
| `docs/review-issue-30-round2.md` | 11 | 0｜存档 | 0 |
| `docs/review-r1-r6.md` | 175 | 0｜存档 | 0 |
| `docs/scheduling-architecture.md` | 1 | 0 | 0 |
| `docs/state-machine-design.md` | 4 | 0 | 0 |
| `docs/status-letter-2026-12-08.md` | 1 | 0 | 0 |
| `docs/forms-comparison.md` | 0 | 1（外仓引用退散文） | 1 |
| `docs/memory-design.md` | 0 | 1（外仓引用退散文） | 1 |
| `docs/session-per-repo.md` | 0 | 1（外仓引用退散文） | 1 |

### 3. 判据解不出来的引用：改成散文，不编行号

四条命中外仓的文件，本仓 `git show` 永远解不到，写成「外部路径 + 第 N 行」的散文，不再保留 `path:line` 形态：
`docs/forms-comparison.md`（BotHarness 仓的 `bot-runtime-architecture.md`）、`docs/memory-design.md`（DSH 主包
`bot-runtime.ts`）、`docs/session-per-repo.md`（`G:\bot-home\_dl_superagent`）、`docs/issue-196-marks-ttl.md`
（base 版 `ac591bae` 的第 482 行 —— 那行代码在 main 上已被改写，无对应行可指）。

### 4. `lib/*.js` 注释顺手核（判据不扫 .js，本单只核不改逻辑）

`lib/` 注释里共 16 处 `path:line`：

- 本仓内 2 处是裸文件名，已补前缀并重取（见上表 `lib/studio-dispatch-bind.js`）；
- 2 处是文档里的示例假名（`foo.js` 第 3 行、`lib/x.js` 第 14-21 行），不动；
- 12 处指向外部包（`dsh-tool-subagent/lib/index.js`、`dsh-tools/lib/index.js`、`dsh-tools/lib/pipeline.js`、
  `dsh-superagent/lib/index.js`、`packages/client/src/client/index.ts`），本仓解析不到，属设计如此。

### 偏离施工单

- **偏离第 1 步**：banner 放在 H1 之后（第 3 行）而不是文末。理由：判据读全文、不分位置，而文末在 60 行的文档里要滚到底才看得见；H1 下方与正文第一屏同屏。已实测该位置判据照认（`doc-line-ref-basis` 用例与全量复刻都过）。
- **偏离第 2 步**：解不到的 4 条写成**不带 `path:line` 的散文**，而不是字面写「未定位」。理由：留着 `path:line` 形态会被判据当成本仓文件判红，而本单不许改判据（第 5 步），只能换形态；清单表里「未定位」列仍记 1。
- **偏离第 2 步（基准的选择）**：重取基准用**每份文档自己 banner 声明的树**，不是一律 main —— 依据同单第 3 步「一份文档只按一棵树取，banner 与取值同源」。具体：12 份原先无 banner 的按 main `98394ee`，19 份自声明 banner 的按它自己那棵（都是 HEAD 的祖先，判据照认）。

## 验证

- **判据复刻**（严格按 `lib/constraint-doc-line-ref.js` 的口径重跑全量，banner 树 + 祖先检查 + 逐条目标解析）：
  34 份文档在列（含本报告），**红项 0**；非存档文档的可疑落点（空行/纯括号/越界）**0**（4 份存档的越界引用按判据豁免，未改）。
- **真判据引擎**：`code_constraints action=check` 在 HEAD 上跑出 `VERDICT: PASS`（表源 `tree:a44e850`）。
- `node scripts/self-check-constraints.mjs` → **PASS**（判据一行未改，本单只动文档与注释）。
- `npm test` → **844 pass / 0 fail / 0 skipped**（179.99s；含 `doc-line-ref` 两组用例）。
- 生产 `~/.dsh/coordinate/marks.json` 跑测试前后哈希一致（`664BFD0F…52184`，`DSH_COORDINATE_DIR` 已由测试夹具隔离）。

## 遗留与上限

1. **判据只判「文件在、行号在范围内」**，不判语义。本单把可疑落点（空行、纯括号、越界）全清到 0，但「行号落在
   一个真实存在的代码行上、却不是文档说的那个函数」这类漂移，机器判不出来 —— 26 处里有 14 处属于这一类（落点在
   范围内但不是那句话），是人工逐条 `git show` 找出来的。想让机器兜住，得让文档引用「符号名」而不只是行号。
2. **保留各自 banner 的 19 份文档**本单只校验了「在该树上可解析、落点非空」，没有重新核语义；
   它们各自的作者已按那棵树取过值。
3. 行号只在**被改动的文档**上才被判据约束 —— 存量文档的漂移仍靠人碰。这是判据的既有设计（只扫 diff），
   本单没有改它。

- [经验] 文档行号问题分两层：**没有 banner** 会让「哪棵树」这件事彻底不可恢复，**数字错**只是它的后果；先补基准再改数字，且 banner 与取值必须同源（本单 1 份文档的基准比它引用的代码早了 1 个 commit，`test/ledger-row-defaults.test.mjs:68` 在那棵树上根本不存在）。 @gate:doc-line-ref-basis
- [经验] 粘贴的日志（测试报错、ENOENT 栈）会把 `path:line` 带进文档：Windows 反斜杠分隔符让 `git show` 直接解析不到文件，行号却是对的 —— 这类引用要么把分隔符改成正斜杠、要么退成「第 N 行」散文，别当成「行号漂了」去改数字。 @gate:doc-line-ref-targets
- [经验] 引用外部仓（DSH 主包、BotHarness、dsh-superagent）的文件时不要写 `path:line`：本仓永远解析不到，等于给判据埋一颗恒红。 @nongate:判据只能解析本仓树，外部路径无机器出口，只能靠人写散文
