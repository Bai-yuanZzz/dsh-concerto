# GitHub 协作流程（#297）

> 2026-12-15 拍板：云端 GitHub 是协作状态的唯一真源。
> 状态用 GitHub label（1A）、认领自动挂（2，`/claim` 机器人）、插件只碰机器标签（5）、本地号与 GitHub 号双编号（6）。
> 本文描述仓库侧约定；插件同步实现见 #298/#299。

## 状态标签

| label | 含义 | 本地 `status` 对应 |
|---|---|---|
| `status:ready` | 待认领 | READY |
| `status:running` | 进行中 | RUNNING |
| `status:review` | 等审校 | REVIEW |
| `status:approving` | 待放行 | APPROVING |
| `status:triaging` | 审校超轮待分诊 | TRIAGING |
| `status:parked` | 已搁置 | PARKED |
| `status:failed` | 失败 | FAILED |
| `status:done` | 完成 | DONE |

实现口径（#298）：单一来源 `lib/status-labels.js`。`PLANNING`/`AUDITING` 写入时并入 `status:running`，读回为 `RUNNING`；无 `status:*` 标签的 open issue 按 READY 口径（本地快照曾带过 `status:*` 又被移除 → 回落 READY；从未带过标签的老单保持本地状态）。插件由远端标签写本地 `status`/`executionStatus`，且只认本轮真实抓取的快照（本地缓存快照的 labels 不作状态真源）；本地状态变化（含 watcher 驱动的 PR 合并 → DONE、关闭未合并 PR → READY）只 add 目标标签、逐枚 remove 其它 `status:*`，不发 PATCH、不碰人类标签；写回失败只记告警，不回滚本地状态。标签驱动的状态不能重开本地终态（DONE/FAILED），`RUNNING → READY` 由本地回归守卫拒绝并把标签纠回本地状态；多枚 `status:*` 冲突取第一个已知标签、记 `status-label-conflict` 告警并收敛为单枚。负责人以 assignee 为真源：0 人 = 未认领、1 人 = 认领者、>1 人 = 告警取第一个。

## 机器标签 vs 人类标签

- **机器标签**：只限 `status:*`，由插件与 `/claim` 机器人读写；状态变迁只走这一组。
- **人类标签**：类型/范围/优先级等（`bug` / `feature` / `docs` / `chore` 等），由人维护。
- **边界**：插件只动 `status:*`，不碰任何人类标签；人也不手改 `status:*`，改状态用 `/claim`、`/unclaim` 或等插件同步。

## `/claim` 与 `/unclaim`

在 issue 下评论，首行以命令开头：

- `/claim`：issue 必须 open，且当前无人认领 → 把评论者设为 assignee，加 `status:running`，移除 `status:ready`；若已被别人认领 → 机器人回复「已被 @xxx 认领」，不动 assignee；自己已认领时幂等（只校标签）。
- `/unclaim`：仅当前 assignee 本人可用 → 移除 assignee，移除 `status:running`，加回 `status:ready`；否则机器人回复拒绝原因。
- bot 自己的评论被忽略（防循环）；未知 `/` 命令回复用法；已关闭的 issue 不处理；PR 评论不触发。

## 分支命名

- `issue/<本地号>`，例如 `issue/297`。一本单一条分支，分支与本地 issue 号一一对应；GitHub 号只记在 `githubNumber`，不进分支名。

## PR 约定

- 一个 PR 解一个 issue；正文用 `Closes #<GitHub号>`（模板占位 `Closes #N`），合并自动关 issue。
- 填模板三块：验收清单、测试说明、影响范围；未执行的验证写「未执行」。
- 合并前 CI 绿 + 审校 PASS；默认 Squash 合并。
- 合并后插件把本地单转 DONE + `closedReason=merged`。

## 仓库侧基础设施（本单落地）

- `.github/workflows/ci.yml`：`pull_request` 与 `workflow_dispatch`，三个 job —— `detect`（docs-only 判定）、`shard`（matrix 分片，每片一台独立 runner）、`test`（汇总，**job id 与 name 都叫 `test`**，分支保护的必需检查指向它）。分片 job 在 `windows-latest`（`timeout-minutes: 40`，单次 `node --test` 上限 25min），Node 24（本地实测 v24.22.1，vite 8 需 >=20.19/>=22.12），`setup-node` 带 `cache: npm`，`npm ci` 后跑 `node scripts/self-check-constraints.mjs` + `node scripts/run-tests-sharded.mjs --shard N/M`。
- **分片（#373）**：`shard` job 用 `strategy.matrix.shard: [1,2,3,4,5,6]` + `fail-fast: false`，每台 runner 只跑一片，片数经 `${{ strategy.job-total }}` 传给脚本，所以加片只改这一行。选文件用**稳定哈希**（`sha1(相对路径) 前 4 字节 % M`），不用耗时表 —— 每台 runner 必须选出**完全相同**的一组文件，靠一张本地实测表来分区就会在 cache 冷热不一致时把文件漏跑或跑两遍；稳定哈希只看路径，天然一致。代价是按**文件数**均分而不是按耗时：160 个文件耗时差 2–5 倍，3 片实测为 255.7s/410.5s/180.9s（最慢片把墙钟顶到 8m20s），因此片数取 6（单件最多 33 个文件，见 `changelog.d/373.md` 的实测）。每片日志开头打本次选中文件数 + 清单首尾，结尾打 `[shard] Σ各片文件数 X / 全量 Y（各片 a/b/c）`（同一行，grep 核对没漏片）。
- **必需检查名 `test` 靠汇总 job 保住**：matrix 会把检查名变成 `shard (1)`/`shard (2)`/`shard (3)`，若没有汇总 job，分支保护里那个名为 `test` 的必需检查会永远 pending（等于把合并全堵死）。汇总 job 因此 `needs: [detect, shard]`、`if: always()`、任一分片非 success 就 `exit 1`；docs-only 跳过分片时它照样产出成功的 `test` 检查。**改这个 job 的 id/name 前先看分支保护的必需检查名。**
- **docs-only 快速通道（#373）**：`detect` job 用 `git diff --name-only "origin/$base...HEAD"` 判定。**口径**（一个 `grep -vE '^(docs/|changelog\.d/)|\.md$'` 就是全部规则）：改动**全部**落在 `docs/**`、`changelog.d/**` 或**任意目录下的 `*.md`** → `docs_only=true`，分片 job `if:` 整体跳过，汇总 job 立刻产出成功的 `test`；**混改**（哪怕只有一个 `.js`/`.yml`/`.json` 或 `test/*.mjs`）→ `docs_only=false`，照常跑全部分片（宁可多跑一次也不许把代码改动当文档放过去）；无 `base_ref`（`workflow_dispatch` / push 到分支）或 diff 为空 → 按非 docs-only 处理。判定收在一个 step 里（yaml 不堆 shell 条件），base 分支经 `env` 传入而不是拼进脚本正文（注入面）。
- 分片 job 在 checkout 后先跑一步 `Exclude TEMP and workspace from Defender real-time scan`：把 `RUNNER_TEMP`/`TEMP`/`GITHUB_WORKSPACE` 加进 Defender 排除列表，压掉实时扫描导致的成片 EPERM 假红。该步 `continue-on-error: true` 且脚本末尾恒 `exit 0`——**排除失败不会把 CI 弄红**（旧 runner 上 Defender 可能被关），它只负责产出证据。
- 排除是否真生效，唯一证据是日志里的 `DEFENDER EXCLUSION:` 行：`VERIFIED` 要求每个目标本身 `Test-Path` 是真目录、且归一化后出现在 `(Get-MpPreference).ExclusionPath` 里（两串文本相等不算数）；`NOT VERIFIED` 会带上 `not-a-dir:` 或 `missing:` 的具体路径。看 `gh run view <run-id> --log` 里那几行，别拿步骤变绿当已排除。
- `.github/workflows/claim.yml`：`issue_comment` created，`actions/github-script`，权限 `issues: write`，评论内容/用户名一律从 `context.payload` 取，不经 `${{ }}` 拼入脚本；认领判定用 `issues.get` 读实时 issue（state 与 assignees），不用事件 payload 里的快照。
- `.github/ISSUE_TEMPLATE/`：bug.yml、feature.yml、docs.yml、config.yml（`blank_issues_enabled: false`），表单含要解决什么、验收标准、写域、可选的怎么做，默认标签 `status:ready`。
- `.github/pull_request_template.md`、`.github/CODEOWNERS`（`lib/**`、`scripts/**`、`.github/**` → `@white-gamerzzz`）。
- 分支保护 API 设置不在版本库内，由主 Agent 走审批单独配置。

> 口径变更：`docs/collaboration.md` §4 旧口径「状态不进标签」已被本方案取代——状态以 `status:*` label 为云端真源，本地台账按 #298 对账（§1 真源表、§4 标签分工已按 #298 改写）。

## 已知边界

- `/claim` 的判定基于脚本内 `issues.get` 读到的实时 issue；workflow `concurrency` 只负责串行执行同一 issue 的 job，不承担状态互斥。同一 issue 同时涌入多条评论时 GitHub 只保留 1 个 running + 1 个 pending，更早的 pending 会被取消（被取消的评论不执行，可重发）。
- 未配置 `status:*` 标签的仓库先由人建齐八枚标签（含 #326 新增的 `status:triaging`/`status:parked`）；`removeLabel` 对缺失标签按 404 忽略。
