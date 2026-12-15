#158 【回归】读回校验失败被降级为静默：marks 侧并发写丢了没人知道

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。

## 回归事实（审校指出，lead 判本单必修）

`#157` 把两处手写锁迁到 `lib/fs-lock.js` 后，同一个物理条件（原子替换落地，但**盘上不是本次写的字节**）
换了错误通道：

| 版本 | 原语抛出 | marks 侧结果 |
| --- | --- | --- |
| #157 前 | 同一条件抛 `MARKS_WRITE_CONFLICT`，一路传到调用方 | 响 |
| #157 后 | `writeFileAtomic` 抛 `FS_WRITE_FAILED` → `updateMarksFile` 的 catch 只放行 `PRODUCTION_WRITE_REFUSED`，其余交给 `warnDropped`；`warnDropped` 默认告警（`CS_MARKS_QUIET=1` 才静音，#162 前是 `CS_MARKS_DEBUG=1` 才可见） | 静 |

`marks.json` 是本插件在跑的活数据 —— 静默吞掉「盘上不是本次写的字节」等于并发写丢了没人知道。
这正是本仓规则「改共享函数前逐字段对照旧实现（丢字段 = 静默降级）」踩的那条。

## 改法（让原语自己分类，调用方不猜字符串）

1. `lib/fs-lock.js`（`writeFileAtomic` 的 `if (back !== text)` 分支）：除 `code='FS_WRITE_FAILED'` 外补
   **结构化标记** `error.verifyFailed = true`；`reason` 文本语义不变。外层
   `catch { if (error?.code === 'FS_WRITE_FAILED') throw error; }` 原样透传，标记能活到调用方。
   ENOSPC/EPERM/mkdir 失败这类**真写故障不带**这个标记。
2. `lib/session-roles.js`（`updateMarksFile` 的写盘 catch）：`error?.verifyFailed` 为真 → 抛
   `MARKS_WRITE_CONFLICT`（`reason` 透传原语给的差异文案），保持旧语义「盘上不是我的字节 = 并发冲突，必须响」。
   其它 `FS_WRITE_FAILED` 不挡派单（进程内登记仍有效），但**默认告警**（`CS_MARKS_QUIET=1` 才静音，#162 把
   #151 的「静默」策略翻了过来；#162 前是 `CS_MARKS_DEBUG=1` 才可见）。
3. `lib/session-roles.js` 的 `persistMark` 放行名单：**已含** `MARKS_WRITE_CONFLICT`（无需改动，只验证）。
4. `lib/concerto-store.js` **不动**：台账侧 `writeAtomic` 吞掉任何异常统一折成 `LEDGER_WRITE_FAILED`
   （`lib/concerto-store.js:71-77` 的 `ledgerWriteError`），读回不符与改前同码 —— 台账侧的「响」没有丢。

## 用例（`test/marks-concurrency.test.mjs`）

- `#158 读回不符（盘上不是本次写的字节）→ 抛 MARKS_WRITE_CONFLICT，不许静默`：替身让 `renameSync` 落地后
  把读回内容换掉，断言调用方拿到 `MARKS_WRITE_CONFLICT` 且 `reason` 保留「读回校验失败」。
- `#158 真写故障（ENOSPC）不抛错 + 进程内登记生效`：让 tmp 写入报 ENOSPC，断言 `markChild` 不抛、
  `markOf` 仍拿得到 —— 不挡派单的策略只对「非读回不符」保留；自 #162 起这条路径默认向 stderr 告警。
- 顺带：`持锁进程卡住` 的用例名「约 1s」改成「约 2000ms」（预算已统一到 2000ms）。

## 反证

把 `updateMarksFile` 里的 `if (error?.verifyFailed)` 换成 `if (false)` → 第一条用例红（7/8），
ENOSPC 那条仍绿；恢复后 8/8。

## 验证

- `node --test test/marks-concurrency.test.mjs`：8/8 绿。
- `npm test`：**436 pass / 0 fail**。
- 副本工作区提交后干净（`git status --short` 空）。

- [经验] 迁移共享函数时，「错误码换了」比「行为换了」更难发现：新旧实现的调用方按错误码分支，码一变，
  原本「响」的路径会静默落进「宽容」分支。判据：迁移后逐条列出旧实现的**每个**错误码，在调用方 grep 它的
  新归宿；原型里认得出「同一种物理条件」就该给它一个**结构化标记**（如 `error.verifyFailed`），
  而不是让调用方去匹配 reason 文本。 @nongate:这需要把「旧实现的全部错误码 × 所有调用点」枚举出来对照，
  属迁移期人工核对范畴，机器判据只能查到「某错误码是否有生产者」，判不了「是否降级成了静默」，
  故落 @nongate 并在 docs 里留痕
