# 交接勘查：台账旧值 / CHANGELOG 冲突证据

> 2026-12-07 承接旧会话交接书。本文只记**勘察结论与证据**，改动另见各 issue 报告。
> 基线 `db391c1`，`npm test` 318/318。

## 一、台账 `folders` 旧垃圾值（item 6）

`.coordinate/issues.json` 共 132 条，命中早期 `inferFolders` 垃圾的 **14 条，全部 DONE**：

| # | folders 现值（示例） |
|---|----------------------|
| 3 | `auto-merge/CI`、`Agent/UI`、`REVIEW/executionStatus` 一类「斜杠短语」 |
| 4 | `P3`、`github`、`auto-merge` |
| 5 | `aria-label/title`、`owner/repo`、`web/src`、`PR/autoMerge` |
| 9 | `web/src`、`act/run` |
| 10 | `web/src`、`act/GithubSettings`、`repo/repoMeta` |
| 43 | `seq/key/title/detail/probe/snapshot/verifiedAt/verifiedBy` |
| 44 | 同上形态 |
| 60 | `human-dm/group-mention` |
| 61 | 同上 |
| 106 | `HEAD/clean`、`214/220`、`lib/studio-` |
| 107 | `id/when/check/level/fixed/evidence`、`lib`、`.../lib` |
| 108 | `lib` 系碎片 |
| 109 | `lib` 系碎片 |
| 122 | `import/export`、`schema/i` |

**影响面**：

1. 已合并单不受影响——这 14 条 `write_scope` 均为空，合并判据不读 `folders`。
2. **真实风险在 `code_op regress`**：`lib/tools-studio-regress.js:40-41` 原样继承老单 folders
   （`if (Array.isArray(origin.folders) && origin.folders.length) patch.folders = origin.folders;`），
   `write_scope` 同样照搬 → 从 #122 开回归单会拿到 `["import/export/**","schema/i/**"]`，
   写域永不命中，判据闸对它是瞎的。

**修法取向**：直接清台账旧值（`[]`），不猜。不在 regress 里加「像不像路径」的启发式——那违反
「写域/判据只认显式声明值」。`.coordinate` 未被 git 跟踪（`git ls-files .coordinate` 为空），
清理是纯数据操作，不进版本库。

**已执行（2026-12-07，用户批准「清成 []」）**：16 条清空 —— #3 #4 #5 #9 #10 #43 #44 #60 #61 #106
#107 #108 #109 #122 #123 #130，状态与其它字段未动，备份在 `.coordinate/issues.json.bak-<ts>`。
清后仍保留 `folders` 的是**合法**文件夹名（`web/src`、`lib`、`web` 等），不是垃圾值。

**踩坑记录**：`code_op set id=N folders=[]` 并发（同一条消息里 14 个）会丢更新 —— 每次 set 都是
「load 全表 → 改一行 → 整表回写」，14 个并发读同一份旧快照，后写的覆盖前写的，只剩 4 条生效，
另有 2 条撞出 `EPERM rename issues.json.tmp`。**台账写入必须串行**；批量清数据用一次性脚本
（load 一次、改多行、写一次）比 N 次 set 稳。

## 二、CHANGELOG 同处追加的冲突代价（item 5）

`git log --merges` 共 25 条 `Merge branch 'main' into issue-N`，其中明确为解 CHANGELOG 的：

- `93fa1bd merge main (issue-87) into issue-86: resolve CHANGELOG`
- `289e67f merge main into issue-88：解 CHANGELOG 与 demo 断言冲突（两条断言合并保留）`
- `509a183 merge main into issue-89: keep both CHANGELOG entries`
- 另有 `df8da51`(#131)、`592c9ef`(#129)、`cf20218`(#120)、`16420e0`(#122) 等一批「先 rebase 再合」。

`CHANGELOG.md` 历史提交 78 个。碎片方案（`changelog.d/<id>.md`）有实证支撑，但属机制变更，
待批。

## 三、机制备注

- PowerShell 输出中文会按 GBK 解码 UTF-8，`CHANGELOG.md` 显示乱码属控制台现象，文件未损坏；
  读中文文件用 read 工具。
- `.coordinate/worktrees/` 当前非空（`issue-48` 等残留），与交接书 §五 待裁决项对应，未动。
