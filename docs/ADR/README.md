# 架构决策记录（ADR）

这里存放**仓库共享**的架构决策全文，一条决策一个文件：`docs/ADR/ADR-<编号>.md`（例：`ADR-001.md`）。公开知识库条目通过 `adrRefs: ["ADR-001@<16位内容hash>"]` 引用这里，不复制正文。

- 哈希：`adrHash(root, id)` 取工作树 `docs/ADR/<id>.md` UTF-8 内容的 `sha256` 前 16 位十六进制（即 `hashText(fileText)`），用于 issue worktree 内发布前校验与作者计算 `adrRefs`。
- 引用失效：canonical 读取（`readPublicKB` 的 `adrStale` 与检索的 ADR 原文）取 git HEAD 快照，不读调用方工作树脏文件；ADR 提交并合并后被修改导致旧 hash 不匹配时，引用它的公开条目判 `stale` 并给出告警；升级 ADR 时同步更新相关条目的 `adrRefs`。
- 发布流程：新增/修改 ADR 走 issue worktree 提交 + PR 审校合并；主工作树的未提交修改不是 canonical。
- 命名：编号递增（`ADR-001`、`ADR-002`…），同一编号永不复用；`README.md` 与 `TEMPLATE.md` 只是说明与模板，不是 ADR 条目，不要用它们作为引用目标。

## 新建一条 ADR

1. 复制 `TEMPLATE.md` 为 `ADR-<三位编号>.md`（不创建空文件假条目，编号按现有最大号 +1）。
2. 写全背景、决策、备选方案与后果；标题与文件名使用同一编号。
3. 如需被公开知识条目引用，在条目 `adrRefs` 写入 `"ADR-<编号>@<16位hash>"`（`adrHash(root, "ADR-<编号>")` 可计算）。
