# #180 规则注入预算：从「先写再裁」改成「写入期拒绝 + 超额回填销账」

日期：2026-12-10 · 副本 `issue-180` · 改动文件：`lib/studio-rules.js`、`lib/studio-experience.js`、`lib/open-items-store.js`、`lib/tools-studio.js`、`test/lesson-gate.test.mjs`、新增 `test/rules-budget.test.mjs`

## 问题：教训写进了规则层，却永远进不了系统提示词

`lib/studio-rules.js` 的注入块（`SECTION_MAX_CHARS = 2000`）原来是**写入期什么都不管、读取期按最老自动规则裁**：
`rulesSectionText` 把放不下的自动规则从注入块里剔掉，只在末尾加一句「另有 N 条自动规则因每会话预算未注入」。

于是 `@nongate` 教训走的路是：harvest → `addRule` 成功（`ok:true`，回执说「已落成规则」）→ 三处调用点都不看返回值、只计数
（`lib/studio-dispatch.js` 的 settleIssue、`lib/studio-experience.js` 的 harvestAndStore、`lib/tools-studio.js` 的采集工具）→ 下个会话注入时被裁掉。
**没有任何人在任何时刻收到「这条没生效」**：账本说落了、系统提示词里没有。规则层越攒越多，注入效果反而越差。

根因不是「裁得不公平」，是**准入判据放在读取期**：写入期的成功与生效不是同一件事，而所有调用点只看写入期的成功。

## 做法

1. **判据前移到写入期**：`AUTO_BUDGET_CHARS = Math.floor(SECTION_MAX_CHARS / 3)`（`lib/studio-rules.js:47`，=666）。
   `autoBudgetRefusal(rules, candidate)`（`lib/studio-rules.js:101`）两条判据任一命中就拒：
   自动规则合计超 1/3（`reason:'auto-share'`）、或注入块整块溢出 `SECTION_MAX_CHARS`（`reason:'block-overflow'`）。
   `addRule` 在 `doc.rules.push(rule)` 之前调它（`lib/studio-rules.js:285-289`）——**不写进 rules.json**，不是写进去再指望读取期裁。
   手工规则（`source` 不是 `lesson:`）不受 1/3 限额约束：人写的规则不许被机器的配额挤掉，超了只如实告警。
2. **拒绝要说清四件事**：回执带 `error:'RULES_BUDGET_EXCEEDED'`、`message`（自动字符 X/666、注入块 X/2000、现有自动规则逐条 id+首 20 字+年龄+字数、建议删哪条 + `code_op rule remove <id>` 现成命令）、`budget`（结构化同一份数字，便于测试与面板）。
   `lib/tools-studio.js:103` 现在把 `message` 回给调用方，不再只丢一个错误码。
3. **读取期不再裁**：`rulesSectionText`（`lib/studio-rules.js:375`）保留 `maxRules` 的 `slice(-max)` 与两行既有说明文案，但删掉了「按最老自动规则裁」的逻辑——写入期放行 = 一定注入。
4. **静默丢失换成可见待办**：`harvestAndStore` 的 `@nongate` 分支（`lib/studio-experience.js:228`）判 `RULES_BUDGET_EXCEEDED` 时
   逐条 `appendOpenItem`（`lib/open-items-store.js:168`，按 key 幂等），回执 `rulesRejected` 点名（`lib/studio-experience.js:236`）。
   教训本体已在 `knowledge.json`，待办写清「要让它生效先删旧规则、再重跑采集」。
5. **超额回填**：`planAutoBudget`（`lib/studio-rules.js:399`）纯计算，`backfillAutoBudget`（`lib/studio-rules.js:422`）
   把超 1/3 的老自动规则移出 `rules.json` → `rules.archive.json`（留档不删），并按条开 `rule-budget:<id>` 待办。
   CLI：`node lib/studio-rules.js backfill [--dry-run] [<仓库根>]`。

## 验证

- 全量 `npm test`：**522 / 522 通过**（基线 517 + 本单新增）。
- 新增 `test/rules-budget.test.mjs` 7 条，全部性质断言（条数/字数现场算，不硬编码）：①写入期真拒（文件一条不多、留档里也没有）②同状态手工照写 ③拒时报得出数字与建议 ④手工占九成半 → 自动规则「要么被拒、要么必被注入」，不许静默丢 ⑤回填降级 + 逐条开待办 ⑥采集路径点名 ⑦整块超出如实告警且不裁手工。
- 改写 `test/lesson-gate.test.mjs` 原「先写再裁」用例为「写入期拒绝 + 读取期不再裁」。
- **反证**（改回去必须红，已实测并还原）：
  a) 写入期闸关掉 + 读取期恢复裁剪 → `① ② ③ ④ ⑥` 与 lesson-gate 用例全红，⑤⑦ 仍绿（它们测的是另一条路径）。
  b) 回填把逐条待办改成一句汇总 → 只有 `⑤` 红。
- 现场实测（主仓，只读 dry-run）：`node lib/studio-rules.js backfill --dry-run <主仓根>`
  → `{"limit":666,"autoChars":633,"kept":5,"dropped":0,"openItems":[]}`：当前 5 条自动规则已占 633/666，**不需要降级，但下一条 `@nongate` 教训会被直接拒并开待办**。

## 已知后果：自动轮转已静止

- `AUTO_RULES_MAX = 5`（`lib/studio-rules.js:53`）的轮转逻辑还在 `addRule` 里（`:295-297`），但它排在写入期闸**之后**：自动规则撞到 1/3 预算时先被拒（`RULES_BUDGET_EXCEEDED`），根本走不到轮转。旧行为「滚掉最老的、写进新的」事实上已经不会发生。
- 现场实测 5 条自动规则占 633/666（见上节 dry-run）：这意味着**下一条 `@nongate` 教训必被拒**，并作为 `rule-budget:<id>` 待办落进 `open.json`（面板可见）。
- 出口只有一个：先 `code_op rule remove <id>`（或面板删规则）腾出空间，再重跑采集。自动轮转要复活必须另开单重新排「拒写 vs 轮转」谁是主——本单只记录，不改行为。
- 本文件所有 `path:line` 均按本单副本 HEAD 现场 `grep -n` 取（合并后即主干 merge commit）；跨 commit 后整篇可能整体漂移，引用前请重取，别按偏移推算。

## 遗留与风险

- **现场已到 633/666**：按新闸，工作区下一条经验教训会被拒（进 open.json 等人工销账）。这是设计后果，不是缺陷——但要想继续自动沉淀，得先 `code_op rule remove` 掉不再适用的规则；面板 openItems 里能看到。
- 1/3 与 2000 都是拍的数（`SECTION_MAX_CHARS` 的派生），真按提示词实测再调需要真实注入长度，本单没做。
- `@gate` 教训走判据层，不受此闸影响；本单只动 `@nongate` 的自动准入规则。

## 经验条目

- [经验] 准入判据要放在写入期：放在读取期的话，写入方永远拿到 `ok:true`，而「记了但没生效」没有任何人收到。 @nongate:判据放在哪一期无法从 diff 机器判，本单的等价保障是 test/rules-budget.test.mjs ④（写入成功 ⇒ 必须注入可见）。
