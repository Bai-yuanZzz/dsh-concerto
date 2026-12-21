# 公开知识库（仓库共享层）

这里是**仓库协作者可见**的知识层：随 git 版本化、经 PR 审校合并进 main 后，所有合作者和 worktree 都读当前树快照。它和本机 `.Concerto/` 里的私有记忆是两层，不要混写。

- 私有草稿/未验证采集/本地 verified/会话原文 → 留在 `.Concerto/`，不进本目录。
- 事实与决策全文 → `docs/ADR/`；本目录只存 `adrRefs: [{ id, hash }]` 引用，ADR 改动导致 hash 不匹配时条目判 `stale`。
- 本目录 canonical 的条目是 `docs/knowledge/<id>.md`；本地对同 id 只保留 `id+hash` 投影。同 id 内容冲突时以仓库文件为准，本地条目标 `stale` / `conflict: "repo-canonical"`。

## 一个条目一个文件

`README.md` 被读取器跳过；其余 `*.md` 都是条目，frontmatter 必须是合法 JSON（`---` 包住），正文是给人读的说明。文件名就是稳定 id，小写字母数字与 `. _ -`，不随修改变化、不复用。

```md
---
{
  "id": "example-entry-id",
  "type": "problem",
  "status": "draft",
  "title": "一句话结论",
  "symptoms": ["报错码或关键词"],
  "fingerprint": { "errorCode": "E42" },
  "scope": { "repos": ["owner/repo"], "folders": [], "roles": [], "env": null },
  "cause": "根因",
  "solution": "解法与适用条件",
  "verifyRefs": [],
  "sourceIssues": ["123"],
  "PR": [],
  "commits": [],
  "tags": ["example"],
  "owner": "",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "lastVerifiedAt": "",
  "reviewAfter": "",
  "shareable": false,
  "adrRefs": []
}
---

# 一句话结论

正文说明。
```

## schema 规则

| 字段 | 约束 |
|---|---|
| `id` | 必填，稳定、可作文件名（`^[a-z0-9][a-z0-9._-]{1,63}$`，忽略大小写） |
| `type` | `problem` / `fact` / `preference` / `decision`；不变量落判据，`invariant` 不发布 |
| `status` | `draft` / `verified` / `stale`；公开层不出现 `promoted` / `retired` |
| `title` | 必填 |
| `fingerprint` | 可选，错误特征（字符串或 `{errorCode, errorSignature, pathClass, commandClass, gateId}`），供确定性检索 |
| `scope` | `repos` 必须非空且包含本仓库；`roles` 必须为空；`folders` / `env` 可选 |
| `verifyRefs` | `status: "verified"` 时必填；写入（发布）时每个 id 必须对应本机 `.Concerto/memory/audit/verify-records.jsonl` 中**执行器**生成的 `VerifyRecord`；仓库文件读回按 canonical 口径只要求非空（换 clone 仍有效）。只追加成功记录 |
| `adrRefs` | `[{ "id": "ADR-001", "hash": "<16 位内容 hash>" }]`，只存引用 |
| `shareable` | 默认 `false`；跨项目发布须 `true` 且用户显式确认（`writePublicEntry(..., { confirm: true })`） |

闭集校验：出现 `verify` 字段直接拒（`UNTRUSTED_VERIFY`）；含 token、私钥、内网地址、个人主目录路径等敏感样本直接拒（`SENSITIVE_CONTENT`）。`verified` 但没有执行器记录会被拒（`VERIFY_RECORD_MISSING`）。只有 repo 级（或未声明 `level` 的存量条目）可发布；`workspace`/`session` 私有记忆与 `factory` 出厂知识拒 `LEVEL_NOT_PUBLIC`。

## 发布路径

1. 本地条目先落 `.Concerto/` 私有库，状态为 `draft`（默认不进召回）。
2. 用唯一验证执行器跑真实命令/测试，写入不可覆盖的 `VerifyRecord`：
   - 编程入口：`lib/concerto-verify-runner.js` 的 `runVerify(root, { testId })` 或 `verifyKnowledge(root, { id, testId | command })`。
   - 成功回写条目 `status=verified` 与 `verifyRefs`；失败标 `stale` 并累计 `feedback.failures`。
3. 在 worktree 里发布：`buildPublicEntry(item, { repo, confirm, crossProject, root })` → `writePublicEntry(root, entry, { repo, confirm })`，写 `docs/knowledge/<id>.md`；跨项目条目缺 `confirm:true` 或 `shareable:true` 直接拒；非 repo 级拒 `LEVEL_NOT_PUBLIC`；发布路径会用本地条目当前内容（`verifyTargetHash`）复核 `verifyRefs`，内容或环境（`env`/`problem.env`/`scope.env`）改过即拒 `TARGET_CHANGED`。
4. 走现有 `code_op` 审校、PR、合并链进入 main。合并后**校验通过**的仓库文件成为 canonical，本地同 id 投影在 `reconcilePublicKB(root)` 时刷新；校验失败的公开文件不参与投影/去重/降级；冲突时以仓库为准并标 stale。
5. 退役/修改公开条目只经 PR 改仓库文件（删除或改 `stale` 并写理由），不直接改本机缓存。

## 检索规则

统一检索入口是 `lib/concerto-knowledge-loop.js` 的 `retrieveKnowledge(root, { query, tags, repos, limit, includeDraft })`，顺序固定：未过期负结果 → 仓库公开 verified 条 → 仓库 canonical（ADR/判据/rules） → 本地私有 verified 与记忆。`draft` 默认过滤，只由 `includeDraft: true` 显式查看；`stale` 与 ADR 失效条目只带 warning 展示。
