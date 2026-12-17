# 每个仓库一个常驻主会话（能力备忘 · 搁置）

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。

> **文档状态（三态格式：已落地 / 已废弃 / 搁置）**
> - **已落地**：无（A/B 档均未实现：`ensureRepoSession` / `repoSessions` 在 `lib/` 下零命中）。
> - **已废弃**：无。
> - **搁置**：A/B 档未实现（2026-12-02 记方案，2026-12-12 按 main 复核）；常驻 root 会话由人在 GUI 里创建、插件可绑定并按项目投递（`directorSessionId`：`lib/concerto-projects.js`、`lib/tools-concerto-messenger.js`）。现行 `code_op messenger` 是**按需起主管会话、起后在项目登记里绑定复用**（见 `lib/tools-concerto-messenger.js` 的 `ensureSession` + `upsertProject`），本方案「每仓一个常驻会话 + 派单投进常驻会话」未落地。

## 结论

插件**可以**为指定工作区创建一个正常主会话（root session，不是 `subagent`）。
证据：`dsh-superagent` 已在用同一套 API（旧仓 `G:\bot-home\_dl_superagent\lib\index.js` 第 9309 行；外部路径，本仓不解析）：

```js
async ensure(id, cwd, title, role) {
  let result = await ctx.sessionController.resolveAgent(id);
  if ("error" in result && result.error.code === "session/not-found") {
    const workspace = await ctx.workspaceRegistry.create(cwd);
    await ctx.sessionController.create({
      sessionId: id,
      workspaceId: workspace.id,
      agentPreset: role === "worker" ? WORKER_PRESET : ROUTER_PRESET,
    });
    result = await ctx.sessionController.resolveAgent(id);
  }
  // 之后它还会：按角色套 model、给 danger-full-access、装饰 prompts/skills/tools、按 title 改名
}
```

依赖的服务（`inject` 表）：`agents`、`sessionController`、`sessionPersistence`、`workspaceRegistry`、`permissionPresets`、`tools`、`systemPrompt`、`skills`、`webServer`、`llm`、`subprocess`。
宿主侧确实存在：`F:\DSH\resources\app.asar` 里 `sessionController` 128 处、`workspaceRegistry` 168 处。

配套两件：

- 投递：`sessions.prompt(sessionId, messageId, text, "steer", live)`（superagent `:5476`/`:5608`）
- 回收：`agent.whenIdle()`（`:5146`/`:5560`/`:5808`/`:10625`）

## 与现状的差别

现在 `code_op dispatch` 起的是**子会话**（`origin=subagent`，挂在当前会话下）。
每个仓一个 root 会话是另一条路：会话按仓库常驻，history 连续，`work` 可直接从会话 cwd 继承。

## 三档范围（待选）

| 档 | 内容 | 改动量 | 验收 |
|---|---|---|---|
| A | `lib/concerto-sessions.js` 加 `ensureRepoSession(dir, title)`，`repoSessions[dir]` 落 `.Concerto/sessions.json`；面板可「在哪个仓开/切会话」。派单仍走子会话 | ~120 行 | 两个仓各开一个会话，断言 sessionId 不同、cwd 各自正确、重启插件后复用同一 sessionId |
| B | A + 派单投进常驻会话（`sessions.prompt` + `whenIdle` 回收 + `work` 继承自 cwd） | ~350 行 | 两个仓并发各派一单，两边 `issues.json` 只有自己那单；会话空闲后结算回写成功 |
| C | 只留本备忘 | 0 | — |

**实测证据（按 main `41e2c04`）**：`git grep -n -E 'ensureRepoSession|repoSessions'` 全仓只命中本文件上表的方案描述
（A 档要新加的函数名/字段名本身），`lib/` 下零命中 —— A/B 两档确实没有实现，别按本文件当现状用。

## 风险

- 常驻会话并发投递：同一会话被两条指令同时 prompt 会串（superagent 用票 + 槽位锁解决，那部分它写了 46 万字节）。
- 会话生命周期不归插件管（用户可能在 GUI 里删掉/改 preset），`resolveAgent` 返回 `session/not-found` 时须重建。
- 角色 model / 权限在 `create` 之后才生效，中途改配置对已存在的会话无效（superagent 的做法是每次 `ensure` 都自愈重套）。

## 建议

先做 A。它是 B 的前半部分，验收简单，且立刻解决「多个仓库要看多个会话」这个问题。
