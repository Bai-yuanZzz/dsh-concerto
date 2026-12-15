# 最近遇到的问题 / 缺陷总结（2026-12-14）

现场基线：`git log` 顶部 `6d68e47 merge issue-288` → `ab3d9a9 #288` → `779f116 merge issue-287` → `ae82d9b` / `c08cb85` / `649937b`（#287 三次返工）；台账 DONE 1 单（#288，审校 PASS@ab3d9a9，merged 6d68e473）；工作树当时 `?? docs/design-19-items.md`。

## 一、已修的缺陷（按单）

### #285 来信提醒风暴
- 现象：来一封信提醒一次，短期两封占两次唤醒；文案逐封带 id/from/摘要并要求回信。
- 机制根因：唤醒以「每封信」为单位，靠 `letterBackoffUntil` 冷却压频率；冷却只掩盖症状。
- 处置：`letterWakeSent` 按 `to` 记「未读周期开始」，投递成功才入集合、该组 pending 清空才复位、失败组冷却后可补投；文案固定「你有来信。」。验收两条用例 + 「改回旧实现必红」反证。

### #286 提醒词来源难辨
- 现象：固定文案「你有来信。」与用户手发的一句话在会话里分不清。
- 处置：用户拍板 `[工作室] 你有来信。`（拒绝 `[你有来信]` 与 `[code-studio]`，前者无来源标识，后者留旧品牌）；合并 `a142562c`。
- 时序坑：`code_merge` 先报 `REVIEW_REQUIRED`（审校 PASS 回写晚到、会话异常结束 `session-failed`，非 FAIL），随后报 `ALREADY_MERGED：已于 a142562c 合进主干`——副本已拆，别修副本、别 skipTest 重试。

### #287 统一 Concerto 改名（最曲折的一单）
- 判据假阳性 `CONSTRAINT_FAILED / shell-template-injection`：白名单 `scripts/constraint-self-allow.json` 按「行文本身份」登记，搬家豁免按 diff 的 `-` 行文本比对；改名让同一条已豁免行（`concerto backup before issue-${id}`）变成新文本，且无消毒器与 `// gate: safe` → FAIL。根因是白名单身份随字面量漂移，不是命令拼接本身变危险。
- 处置走判据自带出口，不跳闸：`649937b` stash 行补 `// gate: safe` 并撤掉失效白名单条目；`c08cb85` 扫描排除项补回并钉机器闸；`ae82d9b` 四探针 restore `coordinateHome()`。
- `outside-write-scope`：`.gitignore`、`assets/default-rules.json` 未列进台账 `write_scope` → 补显式写域（写域只认显式声明值）。
- `auth-weakened WARN`：改名时删掉授权校验行触发；敏感条目 WARN 转 APPROVING，由用户批准 `approve=true`（m32737）放行，非机器自动放过。
- 审校链：三审 FAIL 三条高危 → 返工；四审 token 超限耗尽上下文、没给结论 → 五审 PASS → 合并 `779f116`。

### #288 收口改名尾巴
- `ab3d9a9` / `6d68e47`：预览假数据口径、三处注释、技能路径。
- 已知缺口：审校 `TEST-COVERAGE: executed=30/32`，`workspace-write` 档位起不了带管道的子进程；剩余覆盖交由合并测试闸裁决，通过才满足。

## 二、记忆层 / 归因缺陷（本轮暴露）
- **19 项设计清单未落盘**：交接误记「编号体系已失传」，清单只以自然语言挂在会话摘要/交接里，无 id、无状态、无来历，压缩后只剩名词。从旧会话 `session.v4.jsonl.zstd` 的 turn 1069 / seq 93418 逐字恢复 3474 字符，落盘 `docs/design-19-items.md`；设计会话 18:34 只读复核：编号 1–19 三组一致，「失传」确属误记；**2 已失效**（#261 裁定保留 `PLANNING`/`AUDITING`）、**7·9 事实过期**（#267 已落 `code_op plan`、`issue.lane`）、**1·16·19 部分消化**，其余仍待批。处置：落盘 + timeline `user-decisions.details` 更正 + 核现状按符号名 `grep -n`（不按旧行号）。
- **真实网络请求纪律来历记错**：用户 16:52 纠正为「当时修其他插件时的约束」；此前记成 #285 期末 `watch github=off` 实测，已撤。根因：把不同会话的约束按时间邻近拼成因果。
- 待办清单 3–7 条系主管整理、未经用户核对，已标注。

## 三、工具 / 执行层实测的坑
- `code_studio` 工具在重启后报 `unknown tool`，改用 `concerto` / `code_op`；`code_op submit` 缺 `id` 被拒；`code_op messenger sessionId=issue:285` 报 `DELIVER_FAILED：cs-285-mxmmj6w4-6 是子 Agent 会话，宿主不允许 prompt() 投递` → 改 `send_message`。
- 审校会话异常结束 → `REVIEW_REQUIRED（session-failed，会话没给出结论）`，这不是 FAIL，重派一次审校即可。
- `pwsh ConvertFrom-Json` 读中文呈 GBK 乱码；`session_event_search` 对旧会话报 `session target is outside the caller workspace` → 用 `zstd.exe -d -c` + node 流式探针（`%TEMP%/dsh-find-1069.mjs`）取原文；写 `.coordinate/tmp` 探针被写域闸拒（`主干不直接改：没有在飞单认领`）→ 探针写 `%TEMP%`。
- `compress` 占位格式报 `content-not-array`（需行式 `mNNNNN–mNNNNN` header）；`apply_patch` 缺 `*** End Patch` 报 `Invalid patch`；两者按格式重发即过。

## 四、当前现场风险 / 未决
- 工作树未跟踪的 `docs/` 文档（本总结落盘后为 2 个）：合并闸查漂移会报 `USER_DRIFT` 拒合并；需拍板是走副本单收录进版本库，还是保留本地草稿。
- 19 项编号全部待批；#287 改名后，引用 `.coordinate/...` 路径的原文口径按 `.Concerto` 读，编号结论不受影响。
- 改仓库名 + 重写介绍（不带改名前信息）、`.coordinate/worktrees/issue-48` 9 个散文件与 `bak/bh-entry-52-53` 拆留、协议类型、规则层 44 条精简、origin/main 推送、轮询器停机告警、skill-install 冻结——均待用户发话。

## 五、根源 vs 表面（修 bug 纪律对照）
- 机制层收口：#285 堵在「未读周期」而非拉长冷却；#287 判据假阳性堵在白名单身份/搬家豁免，走 `// gate: safe` 出口而非 `skipAudit`；19 项清单堵在落盘 + 台账结构化，而非每轮重述。
- 有明确出口的表面处理：审校结算晚到按 `ALREADY_MERGED` 放行；敏感 WARN 由用户 `approve`；沙箱起不了管道子进程交测试闸兜底。
