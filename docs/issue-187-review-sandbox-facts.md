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
| `reviewSkip` 留证据 | `lib/studio-gates-merge.js:832`（`:836` `cov`、`:837` `sandboxFact`） | 跳过审校时记 `{at, reason, overrode:'PASS', cov:{executed,total}\|null, sandboxFact}`。注意 `:395` 那个 `reviewSkip` 是既有的「审校 FAIL/缺席」跳过分支（`:393-400`），不带 `cov`/`sandboxFact`，别把两处认成同一段。 |
| 沙箱结论来源 | `lib/studio-gates-merge.js:826` | `sandboxFact = {mode, spawnBlocked, source:'tier-lookup'}` —— 明说这是**查档位表**的结论（该档必然拦 named pipes），不是运行时观测；判不出时 `source:'unknown'`。 |
| 覆盖率硬要求 | `lib/studio-gates-merge.js:39` `TEST_COVERAGE_SINCE`、`:885` `hasBody`、`:886` 判定、`:888` 记判据、`:890` 拒 | `review.at >= TEST_COVERAGE_SINCE` 且报告**有正文**，却没有 `TEST-COVERAGE:` 行 → `REVIEW_NO_COVERAGE` 拒，reason 里带 at、分界时刻、以及两条出口（派 reviewer / `skipReview=true`）。更早的报告与没有正文的结论仍走 legacy，但 note 里写明它的 at 和分界。 |
| 归因表 | `lib/studio-knowledge-blame.js:49`、`:86` | 新码归 `constraint` 类、`implementer/test` 桶（与 `REVIEW_PARTIAL` 同桶）。加码不算回归，#209 的反向闸不受影响。 |
| 结算失败可见 | `lib/index-child-end.js:182`（`settleError`）、`:198`（`writeFailed` 对象）、`:208` `:212`（写进 `reviewWriteFailed`）、`:278`（`return Promise.reject(settleError)`） | `!rec.ok` 时把 `trimReport(outcome.report ?? report)` 存进**新字段** `reviewWriteFailed{at,reason,text}`，并把这一轮判成 `REVIEW_WRITE_FAILED`。不塞进 `reviewUnverified`：那个字段是幽灵 sha 的字符串数组，面板按数组展开（`web/src/App.jsx:1002`），塞对象会让它 TypeError（`docs/collaboration.md:206`）。 |
| 派单回执不再吹 | `lib/tools-studio-dispatch.js:213` | 删掉「可写、能跑 demo」，改说 workspace-write 下走管道的子进程会被内核拦（`node --test` 之类 EPERM），没跑成的验证由合并闸测试闸在主工作树补。 |
| 文档 | `docs/collaboration.md:189`、`:190` | `REVIEW_PARTIAL` 行补上三态与 `TEST_COVERAGE_SINCE`；新增 `REVIEW_NO_COVERAGE` 一行。 |

### 与上一轮 `881073b`（被审校判 FAIL）的差异

审校的高危发现是**形状错误**：上一版把留档对象塞进 `reviewUnverified`，而它是幽灵 sha 的字符串数组，
面板 `const ghosts = [...(issue.reportUnverified || []), ...(issue.reviewUnverified || [])]`
（`web/src/App.jsx:1002`）按数组展开 —— 对象不可迭代，命中 `REVIEW_WRITE_FAILED` 的单在面板里报告视图直接 TypeError。
本单**不改面板**（`web/**` 不在写域），改的是不去动那个字段的形状：

- `lib/index-child-end.js:198` 新起 `reviewWriteFailed = { at, reason, text }`（`text` 与报告同 8000 字上限），
  `:208`、`:212` 两个分支都写它；`reviewUnverified` 一个字节都不碰。
- `lib/tools-basic.js:142` 把上一轮加的「两种形状」兼容读回退掉，仍按 `Array.isArray` 读数组
  （因此该文件对主干**零净改动**，`git diff --name-only main...HEAD` 里没有它 —— 这不是漏改）。
- 既有台账兼容性实测：扫 `.coordinate/issues/` 全部 **218 份**，`reviewUnverified` 非数组的有 **0** 份
  （上一版从未合进主干，没有要迁移的存量）。

上一会话被宿主重启杀掉时留在副本里的 6 个未提交改动（`lib/index-child-end.js`、`lib/tools-basic.js`、
`test/settle-review-write.test.mjs`、`docs/collaboration.md`、`docs/issue-187-review-sandbox-facts.md`、
`changelog.d/187.md`）**逐文件 `git diff` 读过、就地续写，没有 checkout 重来**：形状修复这四条它已经做对，
本轮补的是文档口径（偏离声明、行号重取）与全量复跑。

### 分界时刻为什么是「重启时刻」不是「commit 时刻」

`TEST_COVERAGE_SINCE = 2026-12-09T04:58:45.000Z`。让这条要求生效的那次提交 `7883a66` 是
2026-12-08T17:10:16+08:00 落的，但宿主直到 2026-12-09 12:58:45 +0800 才完全重启（新 PID 34992，
见 `docs/plugin-reload-2026-12-09.md`）—— 在那之前这段代码是死代码，任何审校都不可能被它拦。
按 commit 时刻画线会把这一小时里「怎么写都不可能合规」的报告判成漏写。#168 的 `review.at`
是 `2026-12-08T10:13:15.580Z`，落在 legacy 一侧，符合事实。

### 偏离第 2 步：覆盖率闸只对「有正文」的报告判拒

- **第 2 步原文**：「legacy 放行改成按代际：`:363` 的 `else if (!cov)` 不再无条件放行，改为按 `review.at` 卡 ——
  `review.at` 早于该闸上线时刻才 legacy 放行；**之后的报告无 `TEST-COVERAGE` 行一律拒**」
  （`:363` 是**施工单写下时主干**的行号，本单改完后这段已不在该行，引用前重新 grep）。
- **实际做法**：判据拆出两个放行口 —— `review.at` 缺失/解析不出 → legacy；`review.at >= TEST_COVERAGE_SINCE`
  但报告没有正文 → 也 legacy。只有「有正文 + 新代际 + 缺行」才 `REVIEW_NO_COVERAGE`
  （`lib/studio-gates-merge.js:885` `hasBody`、`:886` 判定、`:888` 记判据、`:890` 拒）。
- **为什么**：正文缺席正是**失败路径**（`reviewGaps[]` 那套：会话崩了 / 没写 VERDICT / 解析不出），
  不是「新报告」的特征 —— 拿 `review.at` 一刀切会把它们一起判成漏写。对一条没有正文的结论硬要覆盖率行，
  实际是逼每个手工盖章补一行没人跑过的假覆盖率，比放行更糟。全仓 53 处只记 `{verdict:'PASS'}` 的
  夹具/手工结论就是这个形态（首轮全量 35 条红里的一批）。代价：伪造一条只含
  `TEST-COVERAGE: executed=9/9\nVERDICT: PASS` 的报告仍算「写了正文」，但那需要 reviewer 会话真的产出这段文字，
  且它自报的覆盖率本来就无法机器核实（见下节上限）。

`review.at` 缺失时走 legacy 放行，**不拒**。理由：`normalizeReview` 给每条结论都盖 `at`，
缺失只可能是手改台账；而这套闸对「判不出」的历史口径（`review.sha`、`patchId`）都是放行并留痕 ——
口径不一致比放水更难查。

## 三、证据（都跑过）

- `node --import ./test/helpers/coordinate-home.mjs --test test/review-coverage.test.mjs`：**22/22**
  - `#187a` 全新的 `review.at` + 报告有正文但没 `TEST-COVERAGE` 行 → `REVIEW_NO_COVERAGE`，reason 含 `TEST_COVERAGE_SINCE` 与 `skipReview=true`；
  - `#187f` 同一时刻、**没有正文**的 PASS → 放行，note 里仍提示缺这行（上面「偏离第 2 步」那段的机器判据）；
  - `#187c` / `#187e` → `sandboxFact` 分别是 `{mode:'workspace-write',spawnBlocked:true,source:'tier-lookup'}` 与 `{mode,spawnBlocked:null,source:'unknown'}`；
  - `176f` → 沙箱判不出时不再等于 `undefined`，而是带 `why` 的三态对象；
  - 173c 改成历史用例（旧 `at` → 放行，note 里写清 at 与分界）。
- `node --import ./test/helpers/coordinate-home.mjs --test test/settle-review-write.test.mjs`：**3/3**
  - 正向（`REVIEW_UNBOUND`）→ 结算 reject `REVIEW_WRITE_FAILED`，`reviewWriteFailed.text` 恰为 `审校完毕，全文见下。\n\nVERDICT: PASS`，`review` 仍为空，`reviewNote`/`progress` 都留痕，既有 `reviewUnverified` 数组原样不动，会话登记已抹除且不留墓碑；
  - 反向（正常落账）→ 不 reject、`review.verdict==='PASS'`、自动合并钩子照常触发、不写失败留档；
  - 回执文案 → 不再出现「能跑 demo」。
- **反证（真跑过，跑完 `git checkout -- lib/index-child-end.js` 还原）**：
  - 把两处写点从 `reviewWriteFailed` 改回 `reviewUnverified` → 3/3 变 **1 fail**，红在「报告正文原样落账」（留档根本读不到）；
  - 追加 `reviewUnverified: writeFailed`（两个字段都写，只为单独验数组断言）→ 红在 **`既有 sha 数组字段形状不许动`**。
- `npm test`（本副本 `HEAD` 之上、合并前最后一次全量，行号与断言按这棵树取）：**719/719 pass，0 fail**，`self-check-constraints` 也过；
  跑前备份 `~/.dsh/coordinate/marks.json`（`.bak-187-r2`），跑后 SHA256 与备份一致（`E0929C00…68C7E7A`）。
  - 全量第一轮暴露的口径冲突已收口：新闸要求覆盖率行后，一批只记 `{verdict:'PASS'}` 的夹具、以及一批没记
    `review.startedAtSha` 的 bounce 夹具（`#201`/`#174`/`#154`）全红 —— 前者按「偏离第 2 步」改成「只对有正文的报告生效」，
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
  只在测试里区分「空数组 = 核对过没发现」与「`reviewWriteFailed` 存在 = 真没落账」。
