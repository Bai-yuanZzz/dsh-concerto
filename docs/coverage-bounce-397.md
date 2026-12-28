# #397 审校 PASS 缺 `TEST-COVERAGE` 行：先回冲一次，别丢结论

## 为什么要做

`TEST-COVERAGE: executed=<n>/<m>` 自 2026-12-09 起是审校报告的硬要求（合并闸 `REVIEW_NO_COVERAGE`）。
缺这一行的 PASS 在合并时被整条拒绝、`review.verdict` 不入账 —— 评审做完了、结论也给了，
却因为少一行机器可解析的声明整轮作废。2026-12-28 实测连续两次（#394 连派两轮独立审校，
两次都 PASS、两次都缺这行），最后靠主管 `skipReview` 放行。惩罚落错了地方：丢的是一份有效结论，
不是那行字。

## 做了什么

- **结算侧识别**（`lib/index-child-end.js` 的 reviewer 分支）：解析出 verdict 之后，用
  `lib/concerto-review-parse.js` 的 `parseTestCoverage` 取覆盖率行。命中「PASS + 有报告正文 +
  没有这行 + 台账上没有 `review.bounce`」时，这一轮**不落 verdict**，改落
  `review.bounce = { at, reason, issue, dir, reviewerChildId, parentId, verdict, report }`，并经宿主的
  `subagents.sendMessage`（父→子，与压缩守望同一条通道）向**同一审校会话**发一条补行请求：
  把整份报告连同这一行重发，结论与其余正文不要改；对方只回那一行也接得住（见下一条）。
- **归属落在台账里，不靠会话登记**：第一轮结算末尾 `unmarkSettled` 会抹掉 reviewer 登记（那是清工位），
  此后 `entryFromMark` 判不出「这是谁、哪张单、哪个主管」。所以 `review.bounce` 自己记下
  `reviewerChildId` / `issue` / `dir` / `parentId`，结算找不到归属时按 childId 回查台账
  （`findBouncingReviewer`：遍历授权工作区清单逐个读台账，只认还没收敛的回冲记录）。
  第一轮的结论与正文也一并存进 `bounce.report`：第二轮哪怕连 `VERDICT:` 都没带回，也按它入账 ——
  并且第二轮正文是**拼在后面**解析的（`${bounce.report}\n${report}`），所以「只回了那一行、没重发正文」
  也生效：`parseVerdict`/`parseTestCoverage` 都取最后一次出现，补的行跟着一起算。
- **只回冲一次**：台账上已有 `review.bounce` 就不再发第二遍。
- **第二次结算**（登记已被抹掉也能接住）：补上了就按普通 PASS 入账，并把 `bounce` 补回成
  `{ at, reason, resolvedAt, secondPass: true }`（`recordReview` 走的 `normalizeReview` 是白名单，
  会把 `bounce` 摊平，所以痕迹在写入后补回去）；仍缺行就按现行为落 verdict 并记 `unresolved: true`。
- **回冲发不出去时行为等同改动前**：没有 `parentId`、没有 `subagents.sendMessage`、或回冲痕迹没落账时，
  请求根本没发出去 —— 这一轮照常按普通 PASS 入账，缺行留给合并闸按 `REVIEW_NO_COVERAGE` 拒（可
  `skipReview` 放行）。把一份 PASS 变成「没审过」（`REVIEW_REQUIRED`）是最坏的结果，那条路上不许出现。
- **回冲后没拿到结论**（会话被中断、报告没写 `VERDICT:`）在无结论那条路上把 `bounce` 标成
  `unresolved`，否则那条痕迹永远挂在「等第二次结算」上。
- **合并闸只加一句文案**（`lib/concerto-gates-merge.js` 的 `REVIEW_NO_COVERAGE` 分支）：
  `bounce.unresolved` 时点出「结算侧已尝试回冲一次，向同一审校会话要过这一行，仍未补上」。

## 没变的东西

- `REVIEW_NO_COVERAGE` 仍是硬闸，`TEST_COVERAGE_SINCE` 的历史口径没动，`skipReview` 的人工出口没动 ——
  这是「多给一次机会」，不是「放宽闸」。
- 回冲不是「另派一个新审校会话」：那是另一份报告、再一轮成本，新会话可能同样漏写。
- 回冲不在合并闸里做：闸是判定方，回冲是投递方的事。

## 已知上限

- 回冲要真发出去，得宿主给了 `subagents.sendMessage` 且 mark 上有 `parentId`；拿不到通道时只发不出去、
  如实写一条进度（`回冲未发出（无可用通道）`），这一轮按普通 PASS 入账，下一次合并仍按
  `REVIEW_NO_COVERAGE` 走人工。
- 第二轮的归属靠「台账 + 授权工作区清单」找回：仓库不在 `workspaces.json` 里（没授过权）就找不到那张单，
  第二轮会退化成「登记判不出归属，本轮结算跳过」，于是第一轮那份 PASS 停在没有 verdict 的状态里，
  要人工重派审校才能补上。这条路径是 O(授权工作区数) 次台账读取。
- `bounce.report` 走 `trimReport`（截断到 8000 字符）：`VERDICT:` 行落在截断之外时救不回来，
  第二轮会落到「审校未完成」那条路并标 `unresolved`。
- `bounce` 不是指纹：它记录「回冲过一次」，不绑定报告哈希；第二次结算的报告若是另一份仍然缺行的
  正文，会被当成同一轮的第二次。
- **回冲后对方根本不回来**：只发了一条消息、没有任何超时兜底。那条 `bounce` 会永远停在未收敛，
  单子停在待合并区且没有 `review.verdict` —— 合并闸这次报的是 `REVIEW_REQUIRED`（「审校未完成，重派审校」），
  不是 `REVIEW_NO_COVERAGE`（「已试过回冲仍缺行」，那条只在第二轮真的回来时才出现）。这比改动前更严：
  改动前那份 PASS 至少落了账、缺行可以 `skipReview` 放行；现在缺的是一整条结论。要收口只能人工重派审校，
  或把回冲改成「等 N 秒不见回音就按第一轮入账」——那需要一个定时器，本轮没做。

## 验证

`node --test --test-isolation=none --test test/coverage-bounce-397.test.mjs`（7 条：回冲 /
**第二轮接住并 resolvedAt** / 仍缺记 unresolved / **第二轮无 VERDICT 时按第一轮入账** /
**只回那一行也生效** / **无通道时照常入账** / 正常路径零变化）。
（别写成裸 `node --test test/…`：那会抹掉生产 marks，判据引擎按 `npm-test-no-prod-marks` 报 WARN。）
用例按生产形状跑：`CONCERTO_CHILDREN` 恒空、登记只在派单时写一次 —— 把实现换回改动前，其中 5 条立即变红
（「无通道」与「正常路径」要的正是改动前的行为，照旧绿）；本轮新增的「只回那一行」单点验证过：把
`lib/index-child-end.js` 里救回第二轮的那句改回 `resolveReviewerOutcome({ report: pendingBounce.report })` 即变红
（6 pass / 1 fail）。
