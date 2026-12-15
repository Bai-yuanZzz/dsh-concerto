# 项目约束（auditor 的项目级判据）

> 把本文件复制到目标仓库的 `docs/constraints.md`。没有这个文件也能跑：审计用内置 40 条判据兜底（见 `scheduling-architecture.md` §6.7 附录 A）。
> 每条一句话说清「什么情况下算踩线」。不懂技术就按自然语言写，主管会把它转成条目。

## 硬约束（命中即打回）

| id | 判据 | 为什么 |
|---|---|---|
| _例：no-dispatch-rewrite_ | 修改 `lib/concerto-dispatch.js` 的合并/冲突语义 | 这条路径出过两次数据丢失，必须走 HIGH 终审 |

## 软约束（记录并继续，主管决定）

| id | 判据 | 说明 |
|---|---|---|
| _例：ascii-ps1_ | PowerShell 脚本必须是纯 ASCII | 之前写中文变 `?` 踩过 |

## 覆盖默认判据

| 默认 id | 改成 | 理由 |
|---|---|---|
| _例：irreversible_ | `FAIL`（原 WARN） | 本项目的数据目录无备份 |
