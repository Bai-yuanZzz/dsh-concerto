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
  `review.bounce = { at, reason: 'NO_COVERAGE_LINE' }`，并经宿主的 `subagents.sendMessage`
  （父→子，与压缩守望同一条通道）向**同一审校会话**发一条补行请求：只补这一行，结论与其余正文不要改。
- **只回冲一次**：台账上已有 `review.bounce` 就不再发第二遍。
- **第二次结算**：补上了就按普通 PASS 入账，并把 `bounce` 补回成
  `{ at, reason, resolvedAt, secondPass: true }`（`recordReview` 走的 `normalizeReview` 是白名单，
  会把 `bounce` 摊平，所以痕迹在写入后补回去）；仍缺行就按现行为落 verdict 并记 `unresolved: true`。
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
  如实写一条进度（`回冲未发出（无可用通道）`），下一次合并仍按 `REVIEW_NO_COVERAGE` 走人工。
- `bounce` 不是指纹：它记录「回冲过一次」，不绑定报告哈希；第二次结算的报告若是另一份仍然缺行的
  正文，会被当成同一轮的第二次。

## 验证

`node --test test/coverage-bounce-397.test.mjs`（4 条：回冲 / 补上入账 / 仍缺记 unresolved / 正常路径零变化）
与关联面回归 151 条全绿；`npm run selfcheck` PASS；`node -e "import('./lib/index.js')"` smoke ok。
