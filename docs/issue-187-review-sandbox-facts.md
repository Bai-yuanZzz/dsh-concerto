# #187 审校沙箱事实没落账 + 覆盖率判据补齐

> 行号按 **副本 `issue-187` 工作区**（基线 `b6e3779` = 主干 `merge issue-222`，再叠加本单改动）取，2026-12-10。
> 跨 commit 后会漂，引用前先重 grep。

## 一、问题（现场是什么样）

三件事本来都写在文档里，但机器判不了，也没人记得住：

1. **沙箱事实被判不出就等于不存在。** 审校报告里 `sandbox/mode=` 这一行是给合并闸用的，可
   `normalizeReview` 只要 `spawnBlocked` 不是布尔就把整个 `sandbox` 键丢掉 —— 「没钉住」和「不知道钉没钉住」长成同一个样子。
2. **覆盖率缺失被当成历史包袱放行。** `parseTestCoverage` 返回 null 时走 legacy 分支直接过闸，
   于是只要把 `TEST-COVERAGE:` 那一行删掉，`REVIEW_PARTIAL` 就再也拦不住这条报告。
3. **`VERDICT: PASS` 解析出来但没落账时，结算是"成功"的。** 报告原文当场丢，只留一句 reviewNote ——
   事后连「它当时写了什么」都找不回来。

## 二、改了什么

| 块 | 位置 | 改动 |
| --- | --- | --- |
| 沙箱事实三态 | `lib/studio-review-parse.js:90`、`:111`、`normalizeSandboxFact` @ `lib/studio-review-parse.js:126` | 有 `sandbox` 字段就必落一条事实：`{mode, spawnBlocked}` 已知；判不出写 `{mode, spawnBlocked:null, source:'unknown', why}`。完全没有该字段（老台账 / CLI 执行器）才不写 —— 不伪造事实。合并闸仍然只认 `spawnBlocked === true`。 |
| `reviewSkip` 留证据 | `lib/studio-gates-merge.js:395` | 跳过审校时记 `{at, reason, overrode:'PASS', cov:{executed,total}\|null, sandboxFact}`。 |
| 沙箱结论来源 | `lib/studio-gates-merge.js:826` | `sandboxFact = {mode, spawnBlocked, source:'tier-lookup'}` —— 明说这是**查档位表**的结论（该档必然拦 named pipes），不是运行时观测；判不出时 `source:'unknown'`。 |
| 覆盖率硬要求 | `lib/studio-gates-merge.js:39` `TEST_COVERAGE_SINCE`、`:885` `hasBody`、`:886` 判定、`:888` 记判据、`:890` 拒 | `review.at >= TEST_COVERAGE_SINCE` 且报告**有正文**，却没有 `TEST-COVERAGE:` 行 → `REVIEW_NO_COVERAGE` 拒，reason 里带 at、分界时刻、以及两条出口（派 reviewer / `skipReview=true`）。更早的报告与没有正文的结论仍走 legacy，但 note 里写明它的 at 和分界。 |
| 归因表 | `lib/studio-knowledge-blame.js:49`、`:86` | 新码归 `constraint` 类、`implementer/test` 桶（与 `REVIEW_PARTIAL` 同桶）。加码不算回归，#209 的反向闸不受影响。 |
| 结算失败可见 | `lib/index-child-end.js:182`（`settleError`）、`:196` `:202` `:209` `:213`（原文进 `reviewUnverified`）、`:276` 抛出 | `!rec.ok` 时把 `trimReport(outcome.report ?? report)` 存进 `reviewUnverified.text`（旧数组形态的幽灵 sha 收进 `.shas`，`lib/tools-basic.js:144` 同时认两种形态），并把这一轮判成 `REVIEW_WRITE_FAILED`。 |
| 派单回执不再吹 | `lib/tools-studio-dispatch.js:213` | 删掉「可写、能跑 demo」，改说 workspace-write 下走管道的子进程会被内核拦（`node --test` 之类 EPERM），没跑成的验证由合并闸测试闸在主工作树补。 |
| 文档 | `docs/collaboration.md:189`、`:190` | `REVIEW_PARTIAL` 行补上三态与 `TEST_COVERAGE_SINCE`；新增 `REVIEW_NO_COVERAGE` 一行。 |

### 分界时刻为什么是「重启时刻」不是「commit 时刻」

`TEST_COVERAGE_SINCE = 2026-12-09T04:58:45.000Z`。让这条要求生效的那次提交 `7883a66` 是
2026-12-08T17:10:16+08:00 落的，但宿主直到 2026-12-09 12:58:45 +0800 才完全重启（新 PID 34992，
见 `docs/plugin-reload-2026-12-09.md`）—— 在那之前这段代码是死代码，任何审校都不可能被它拦。
按 commit 时刻画线会把这一小时里「怎么写都不可能合规」的报告判成漏写。#168 的 `review.at`
是 `2026-12-08T10:13:15.580Z`，落在 legacy 一侧，符合事实。

### 一处刻意的选择

`review.at` 缺失或解析不出来时走 legacy 放行，**不拒**。理由：`normalizeReview` 给每条结论都盖 `at`，
缺失只可能是手改台账；而这套闸对「判不出」的历史口径（`review.sha`、`patchId`）都是放行并留痕 ——
口径不一致比放水更难查。代价写在下面。

`review.report` 没有正文（只有 `verdict`/`by` 的手工盖章，或只用 `recordReview` 记一条结论）时，
缺行也只走 legacy 放行、不判 `REVIEW_NO_COVERAGE`。理由：从来没有正文的结论不存在「声明可漏」——
它压根不是报告。要拦的是「写了报告却把这一行删了」（删一行从 `REVIEW_PARTIAL` 滑进放行的那个口子），
对无正文的结论硬要一行，只会让所有人补一行没人跑过的假覆盖率，那比放行更糟。
代价：伪造一条只含 `TEST-COVERAGE: executed=9/9\nVERDICT: PASS` 的报告仍算「写了正文」，
不过那需要 reviewer 会话真的产出这段文字，且它自报的覆盖率本来就无法机器核实（见下节上限）。

## 三、证据（都跑过）

- `node --import ./test/helpers/coordinate-home.mjs --test test/review-coverage.test.mjs`：**22/22**
  - `#187a` 全新的 `review.at` + 报告有正文但没 `TEST-COVERAGE` 行 → `REVIEW_NO_COVERAGE`，reason 含 `TEST_COVERAGE_SINCE` 与 `skipReview=true`；
  - `#187f` 同一时刻、**没有正文**的 PASS → 放行，note 里仍提示缺这行（上面那处刻意的选择的机器判据）；
  - `#187c` / `#187e` → `sandboxFact` 分别是 `{mode:'workspace-write',spawnBlocked:true,source:'tier-lookup'}` 与 `{mode,spawnBlocked:null,source:'unknown'}`；
  - `176f` → 沙箱判不出时不再等于 `undefined`，而是带 `why` 的三态对象；
  - 173c 改成历史用例（旧 `at` → 放行，note 里写清 at 与分界）。
- `node --import ./test/helpers/coordinate-home.mjs --test test/settle-review-write.test.mjs`：**3/3**
  - 正向（`REVIEW_UNBOUND`）→ 结算 reject `REVIEW_WRITE_FAILED`，`reviewUnverified.text` 恰为 `审校完毕，全文见下。\n\nVERDICT: PASS`，`review` 仍为空，`reviewNote`/`progress` 都留痕，会话登记已抹除且不留墓碑；
  - 反向（正常落账）→ 不 reject、`review.verdict==='PASS'`、自动合并钩子照常触发、不写失败留档；
  - 回执文案 → 不再出现「能跑 demo」。
- `npm test`（本副本 `75619be` 之上、合并前最后一次全量）：**719/719 pass，0 fail**，`self-check-constraints` 也过。
  - 全量第一轮暴露的口径冲突已收口：新闸要求覆盖率行后，一批只记 `{verdict:'PASS'}` 的夹具、以及一批没记
    `review.startedAtSha` 的 bounce 夹具（`#201`/`#174`/`#154`）全红 —— 前者按上面那处抉择改成「只对有正文的报告生效」，
    后者替生产派单补上起点 sha（`test/child-end-bounce.test.mjs` 的 `seedReviewStart`）。

## 四、没做 / 已知上限

- **`spawnBlocked` 仍是查表结论，不是运行时观测。** 这条单只把它标成 `source:'tier-lookup'`，
  没去验证「workspace-write 真的拦得住 EPERM」—— 那要真起子进程，属另一条单的事（观测手段现成的就在 `lib/executor.js`）。
- **`review.at` 缺失仍放行。** 见上；真要堵，得先决定「手改台账」怎么处理。
- **未钉沙箱的 reviewer/auditor 仍可对真副本跑会写盘的 shell（`lib/studio-tool-gate.js` 对这两个角色直接不判）。**
  单里追记过这条，`lead` 当时的决定是「只写进文档，不追机器判据」（CLI 执行器那侧观察不到，写了也是假闸）。
  所以这条仍只在文档里可见，别当成已经有闸。
- **「审校自己跑 `npm test`」已从设计上划掉。** 证据只来自合并闸在主工作树那次真跑；报告里写 `TEST-COVERAGE` 时
  `n=0` 一律被 `REVIEW_PARTIAL` 拒，所以「沙箱起不了子进程却说跑过测试」在闸上过不去（`docs/collaboration.md:189`）。
- **`recordReview` 成功时也会写 `reviewUnverified: []`**（`unverifiedShas` 为空也写）。这是既有行为，本单没动，
  只在测试里区分「空数组 = 核对过没发现」与「`.text` 存在 = 真没落账」。
