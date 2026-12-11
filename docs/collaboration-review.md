# 协作规范 · 独立审查报告（gh-rules-review-2）

> 审查者：独立子 Agent（GitHub 架构审查）。对象：collaboration.md 12 节 + 规则表 ①–⑨。
> 总结论：**不能按现状动工**；先修 PR 身份与 merged 检测、事件式状态机、发布幂等、唯一键、auto-merge/审批前置、ff-only 漂移预检及轮询语义，否则会产生重复单、误关单、重复执行和错误 DONE。

## 阻断级

### 1. `gh pr list --head issue/<n>` 不能承担 merged 检测
- `gh pr list` 默认只列 open，PR merged 后必然查不到。分支名只是恢复线索：分支可复用、可有多条历史 PR、fork 可同名。
- **修法**：创建 PR 成功时立即持久化 `prNumber`，以后只按 number 查：`gh pr view 123 -R OWNER/REPO --json number,state,mergedAt,mergeCommit,baseRefName,headRefOid,url`，以 `state == MERGED && mergedAt != null` 判定。`gh pr list --state all --head ...` 只用于丢失 number 后的人工恢复（核对 headRefOid/baseRefName，多条匹配不得自动选）。

### 2. “远程重开回 READY”会把正常 open 稳态误判为重开
- issue 在 READY/RUNNING/REVIEW 期间本来就一直 open；PR merged 又会通过 Closes 自动关 issue。只看当前 open 会把执行中单重置、甚至 merged 后重复实现。
- **修法**：拆 `remoteState` 与本地 `executionStatus`，按**状态变化事件**迁移：
  - open 且本地 RUNNING/REVIEW/FAILED/DONE：不动。
  - PR MERGED：当前 attempt DONE，存 mergedAt/mergeCommit。
  - 远程 closed：`state_reason=completed`→DONE；`not_planned`→DONE + `closedReason=abandoned`（#256 起不再用 `CANCELLED`）；旧数据 null 固定按 DONE。
  - 已观察到的 closed→open：同一本地单 attempt+1、READY，保留旧 PR/报告/副本历史。
  - PR CLOSED 且 mergedAt=null 且 issue 仍 open：才回 READY。
  - merged 与自动关单同轮到达必须幂等，不能发两次完成评论。

### 3. 发布没有“结果未知”状态，重试会制造重复 issue
- 网络超时≠创建失败；issue create 无通用幂等键。
- **修法**：`gh api --method POST repos/OWNER/REPO/issues --input payload.json`；发布前写 `publishAttempt={token,state:pending}`，正文附隐藏标记 `<!-- code-studio:publish:<uuid> -->`；拿到响应立即原子保存 number/id/node_id/url。超时/非零/崩溃统一进 `publish-unknown`，**禁止直接重建**：先按标记+创建者延迟对账，仍不明确就让人选远程单绑定。拿到 number 后已链接字段只读，轮询只覆盖远程字段。

### 4. 本地 id、远程映射及删除重建的唯一性规则不够
- githubNumber 只在仓库内唯一；max+1 在删除最大 id 后复用；并发导入/发布同时发号；远程删除后重建同标题会误绑。
- **修法**：本地 id 持久化单调计数器+锁事务，不复用；唯一约束 `(repoId, githubNumber)` + 另存 `remoteIssueId=node_id`；导入时唯一键已存在只更新；远程重建=新本地单，旧单保留 remote-missing，禁止标题自动匹配；本地删除/归档保留 tombstone 防复活。

### 5. `Closes #n` 存在误关与不生效两种反例
- 模板填本地 id 会关错远程单；PR base 非默认分支时 GitHub 忽略关闭关键词。
- **修法**：创建 PR 前断言映射存在，正文只生成 `Closes #<githubNumber>`；纯本地单不得生成关闭关键词；非默认 base 不依赖自动关单；完成判定始终看 PR mergedAt，不从 issue closed 反推。

### 6. `gh pr merge --auto --squash` 不是零配置命令，也不是 CI 闸门
- 仓库必须先允许 auto-merge + 当前身份 write 权限；只等待 **required** checks/reviews；没有 required checks 可能直接合并。
- **修法**：启用前检查 `gh api repos/OWNER/REPO --jq '.allow_auto_merge,.default_branch'` + branches/BRANCH/protection + rules/branches/BRANCH（protection 404 不能排除 ruleset）；`--match-head-commit <headRefOid>` 锁头；不满足前置只给人工操作，**不得降级成立即合并、不得 --admin 绕过**；merge queue 分支走队列流程。

### 7. “审查与实现不同一家”不等于 GitHub 独立审批
- GitHub 看认证 actor：PR 作者不能批准自己的 PR；共用同一个 gh 用户时另一 Agent 的 approve 不解除 required review。
- **修法**：区分插件内部审查与 GitHub required approval；后者必须不同且有权限的 GitHub 用户/App 或人；启用 auto-merge 前比较 PR author.login 与审批 actor；未配置 required review 时 Request changes 也不形成闸门。

### 8. `ff-only` 不能保证“本地 main 只读”，也不能证明已落地
- 工作区脏但不重叠时 pull 仍可能成功；本地 ahead 时可能 “Already up to date”。退出码 0≠无漂移。
- **修法**：pull 前强制 `git fetch origin --prune` + `git status --porcelain` + `git rev-list --count origin/<default>..<default>`；要求干净且 ahead=0；分支名取远程 defaultBranch 不硬编码 main；dirty/ahead/diverged 停止交人，不自动 commit/stash/reset/force；`remoteMerged` 与 `localLanded` 分开存。

### 9. 只轮询 open issues 会漏掉完成事件，304/列表缺失也不能当删除
- open→closed 后从默认列表消失；ETag 304 无 body，当空列表会批量误标 remote-missing。
- **修法**：已映射单消失时按 number 直接 GET 读 state/state_reason；403/429/5xx/网络错误一律不标删除；发现新单用 open 分页，追踪变化用 `state=all&since=<远程水位>`，排除 pull_request 键；304 必须对应完整 URL/参数/页的缓存；remote-missing 只能多次明确查询失败后设置，权限不明标 remote-unavailable。

## 应改级

1. **labels↔tags 双向与 GitHub 权威矛盾** → 已链接单改 **GitHub labels → 本地 tags 单向**；本地执行标签独立命名空间不同步；改远程标签走显式编辑动作；创建后比较实际 labels（无 write 权限会被静默丢弃）。
2. **出站评论也要幂等** → outbox 记 pending/unknown/done + attempt token + comment id；unknown 先对账不直接重发；正文带隐藏 token；快照比较排除自己的评论回声。
3. **ETag 额度不能按每仓固定三次估** → 分页/每 PR 单查/checks/评论都计费；5000/h 是全身份跨仓共享；每仓每分钟 3 次=180/h/仓，27 仓即满；304 不计 primary 但 200 计；gh pr list/view 可能走 GraphQL 不共享 REST ETag；按 x-ratelimit-*/Retry-After 动态降频。
4. **“两轮 CI 红”必须绑 head SHA** → 换 SHA 重置计数并重取 required checks；每次 push 重新确认 auto-merge 仍开启。
5. **squash 后清理顺序** → 原分支提交不是 main 祖先，`git branch -d` 拒绝；先 `git worktree remove` 再删远程分支，本地分支必要时 `-D`（以 merged 证据为前提）；重开新 attempt 用新分支名。
6. **删除/转移/改名/Issues 禁用分开处理** → 绑定存数值 repository.id + issue node_id；301 跟随核对 repo id 后更新 fullName；转移标 remote-transferred 不自动搬；404≠删除，410 不能统一解释成删除。
7. **自动导入≠授权执行** → 导入只建台账，默认不 dispatch/不自动评论/不自动合并，需本地用户接收；首次绑定先预览数量+assignee/label 过滤；远程 automerge 标签只是显示数据。

## 建议级

1. `gh pr create` 固定 `--repo/--base/--head/--title/--body-file` + `GH_PROMPT_DISABLED=1`，创建前确认分支已推到预期 remote，防交互与意外 fork。
2. 同仓库多工作区要有归属规则：防重复导入/重复评论；分片外 issue 不得标 missing；出站动作带归属检查。
3. 增量水位用远程 `updated_at` 而非本机时间，留重叠窗口，按 remoteIssueId 去重。
