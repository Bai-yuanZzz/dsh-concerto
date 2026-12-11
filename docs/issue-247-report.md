# #247 报告：#179/#245 审校遗留收口（committed 断言 + 三处文档与代码对齐）

> 行号按本单改动后的树 `834049f` 取（`git rev-parse --short HEAD`）。`changelog.d/179.md` 与 `docs/state-machine-design.md` 是本单改过的，坐标只在那棵树上成立；`lib/` 自 `11bd2324` 起未再变，所以 lib 坐标在主干上同样成立。本单只动 `test/`、`docs/`、`changelog.d/`。

## 问题

`#179`（合并 `11bd2324`）三审 PASS 后，审校实测出两处「已修只活在文档里」和一处行号漂移：本单唯一新增的 `error.committed` 无消费者、无断言（只删赋值行，4 条用例全绿）；#179 报告只声明了偏离第 4 步，漏了实际同时偏离的第 2 步；`changelog.d/179.md` 与 `docs/state-machine-design.md` 对「哪些错误落 `incomplete`」的说法与代码不符；`docs/issue-245-report.md:25` 原报告引的 `withFileLock` opts 文档行号已漂，本单已在同一行改正为 `:223`。

## 根源 vs 表面

- **表面**：三处文档错 + 一处行号错。
- **根源**：新增字段（`error.committed`）没有断言/消费者就进了对外语义。文档写「判据是物理标记」时，代码里真正被消费的只有 `readbackMismatch`（`lib/session-roles.js:359`）与 `verifyFailed`（`lib/session-roles.js:370`），`committed` 只是被赋值。没有断言的字段等于没有契约，删掉它也没人发现——「已修」只活在 changelog 里。本单用一条直调断言把 `committed` 钉成 `writeFileAtomic` 的对外契约，同时把文档改成「marks 分诊读 verifyFailed，committed 是 fs-lock 契约、当前 marks 不读」，两边都不再说谎。

## 做法

1. `test/marks-readback-unverified.test.mjs:68-78` —— 新增直调 `writeFileAtomic` 的用例（不经过 marks 层）：用 fs 替身让 `renameSync` 成功、`readFileSync` 抛 EPERM，断言 `error.verifyFailed === true`、`error.committed === true`、`error.readbackMismatch === undefined`。`fakeReadback(mode, target = MARKS_FILE)` 加 `target` 参数以支持任意目标文件（`test/marks-readback-unverified.test.mjs:30-46`，`:29` 是它的注释）。
2. #179 报告（台账 `issue.report`）—— 在第 4 步偏离声明后补「偏离第 2 步：原文 → 实际 → 为什么」：施工单要求新增 `MARKS_CONFIRM_UNKNOWN`，实际未实现、改走 main 的软成功 `{persisted:true, verified:false}`；理由是新码会让同一件事在两套语义下并存，而 #170/#193 已把 5 处上游统一到 `verified:false`。
3. `changelog.d/179.md:8-9`、`:13-15` —— `incomplete` 的触发面按代码实况重写：catch 里除 `PRODUCTION_WRITE_REFUSED` 全落，已确认的码是 `MARKS_PERSIST_FAILED` / `MARKS_WRITE_CONFLICT` / `MARKS_READ_FAILED`（`lib/session-roles.js:464` 抛、`:527` 调用）/ `MARKS_LOCK_TIMEOUT`（`:554`），外加未分类异常；测试说明同步为五条并注明「删 `failed.committed = true` 只红直调那条」。
4. `docs/state-machine-design.md:89`、`:96` —— `:89` 把 `committed` 从「现役判据」改成「`writeFileAtomic` 对外分类契约、有断言、marks 侧不读」；`:96` 删掉「只由两类触发」与「catch 里一切失败」的前后矛盾，改为「除 `PRODUCTION_WRITE_REFUSED` 全落」并列出全部已确认错误码。
5. `docs/issue-245-report.md:25` —— 该行的 `withFileLock` opts 文档引用由 `:221` 改为 `:223`（该报告 banner 按 `a8eb55b` 取，`a8eb55b` 与主干该句都已在 `:223`）。

**偏离施工单里的报告位置**：施工单写「`docs/issue-179*`（报告）」，但 git 历史里从无该文件；#179 的报告只存在台账 `issue.report`（`git log --all -- docs/issue-179*` 为 0）。已按台账更新该报告，并在本报告留痕。施工单第 1 步「给 `committed` 补断言」是二选一且原文写明「倾向补断言」，选补断言不算偏离，故不单列。

## 验证

- `node --import ./test/helpers/coordinate-home.mjs --test test/marks-readback-unverified.test.mjs` → **5/5 绿**。
- 反证（按「删哪几行」实测）：只删 `lib/fs-lock.js:326` 的 `failed.committed = true;` → 新用例在 `test/marks-readback-unverified.test.mjs:74` 红（`actual: undefined, expected: true`），其余 4 条仍绿；已还原（`git status` 只显示本单 4 个文件）。
- `npm test` → **817/817 绿**（exit 0，新增 1 条即本单用例）。
- 生产 `~/.dsh/coordinate/marks.json` 未被测试改动：跑前/跑后 sha256 同为 `B3B37951286DFA64BB25E57296876125BD9A05AFA33A75F3765CFCF8581E8CE5`（1977 字节）。
- `node scripts/self-check-constraints.mjs` → **PASS**（合并闸另跑一次）。

## 遗留

- `committed` 仍然没有生产消费者（只有这条测试）。保留它是为了「已提交未复核」将来不必退回去匹配文案；若哪天真要删，先删测试再删字段，别留死字段。
- `op=unmark` 侧「已提交未复核」静默属 #179 已声明的另开单范围，本单不碰。
- 口诀：文档行号引用一律按「会落地的那棵树」重取；本报告引用的 `lib/session-roles.js:359`、`:370`、`:464`、`:527`、`:554` 与 `lib/fs-lock.js:326` 均在 `834049f` 上用 `git show 834049f:<path>` 重取过（`lib/` 在该提交上相对 `11bd2324` 无改动）。

- [经验] 新增的对外标记必须同单落一条直接断言（或真实消费者），否则变异删掉它用例仍全绿，「已修」只活在 changelog 里。@nongate:判据引擎不校验「新增导出字段是否有测试/调用方」，只能靠审校做变异实测
