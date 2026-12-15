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
| `status:failed` | 失败 | FAILED |
| `status:done` | 完成 | DONE |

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

- `.github/workflows/ci.yml`：`pull_request` 与 `workflow_dispatch`，`windows-latest`，Node 24（本地实测 v24.22.1，vite 8 需 >=20.19/>=22.12），`npm ci` + `npm run test`。
- `.github/workflows/claim.yml`：`issue_comment` created，`actions/github-script`，权限 `issues: write`，评论内容/用户名一律从 `context.payload` 取，不经 `${{ }}` 拼入脚本；认领判定用 `issues.get` 读实时 issue（state 与 assignees），不用事件 payload 里的快照。
- `.github/ISSUE_TEMPLATE/`：bug.yml、feature.yml、docs.yml、config.yml（`blank_issues_enabled: false`），表单含要解决什么、验收标准、写域、可选的怎么做，默认标签 `status:ready`。
- `.github/pull_request_template.md`、`.github/CODEOWNERS`（`lib/**`、`scripts/**`、`.github/**` → `@white-gamerzzz`）。
- 分支保护 API 设置不在版本库内，由主 Agent 走审批单独配置。

> 口径变更：`docs/collaboration.md` §4 旧口径「状态不进标签」已被本方案取代——状态以 `status:*` label 为云端真源，本地台账按 #298 对账。

## 已知边界

- `/claim` 的判定基于脚本内 `issues.get` 读到的实时 issue；workflow `concurrency` 只负责串行执行同一 issue 的 job，不承担状态互斥。同一 issue 同时涌入多条评论时 GitHub 只保留 1 个 running + 1 个 pending，更早的 pending 会被取消（被取消的评论不执行，可重发）。
- 未配置 `status:*` 标签的仓库先由人建齐六枚标签；`removeLabel` 对缺失标签按 404 忽略。
