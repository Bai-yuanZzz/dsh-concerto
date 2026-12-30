# 原子写盘点：哪些写点走原语、哪些是搬家

一句话：**活文件被原地改写，一律走 `lib/fs-lock.js`；裸 `rename` 只保留在「搬家/留档」**——那里没有「把新内容换进活文件」这回事。**行号基准**：行号按 main `51b4636` 取（2026-12-30 #449 逐处重核：本篇全部 `path:line` 都在该树上重新取过一遍；行号跨 commit 会漂，核现状按符号名重 grep。#448 只把锚从 `86ac3b7` 挪到当时的主干、没重取数字，于是整篇数字仍是 #352 那一刻的，`writeFileAtomic` 那两条差出近百行 —— 锚诚实不等于数字对，重锚与重取是两件事）。**banner 只锚主干提交**：本仓 main 走 squash 合并，锚在分支提交上（此前的 `c0a8289`）一合并就是悬空 sha —— 那笔不在主干历史里，`doc-line-ref-basis` 拿它问 `merge-base --is-ancestor` 必然失败，本篇改一个字就判 FAIL；换基准要换主干上那棵与引用同源的提交。

## 原语

- `lib/fs-lock.js:582` `writeFileAtomic(file, content, { renameBudgetMs, retryMs, sleep })`（同步）
- `lib/fs-lock.js:531` `writeFileAtomicAsync(file, content, { budgetMs, retryMs, sleep })`（异步）

机制都是「同目录 tmp → `rename` → 读回比对」。两版都在预算内重试 rename 的共享冲突（`EPERM`/`EACCES`/`EBUSY`），但等法不同：异步版 2000ms（#352 起，原 500ms）且 `await` 让出事件循环（冲突可能是**同进程**里还没关掉的读句柄，#199）；同步版（#274 起）120ms 原地退避（至少 3 次），要解的是**别的进程**的读者，而这段时间调用方多半正持着锁 —— 等太久会把等锁的一侧推成 `MARKS_LOCK_TIMEOUT`。两版都按指数退避（5→10→20→… 封顶 200ms，±25% 抖动），只重试上面那三个码，其它 errno 立刻抛，不陪跑预算；tmp 由原语自己清。读回不一致带 `readbackMismatch`，调用方按并发冲突处理（#158）。

出口按**阶段 + 提交点**分流（#352 审校①）：每个 `FS_WRITE_FAILED` 带 `error.stage = 'mkdir' | 'write' | 'rename' | 'verify'`，**重试只包住 `rename` 一步**，`WRITE_BUSY` 只可能来自 `rename`（`retryable: true`、`stage: 'rename'`、`path`、`budgetMs`、`cause` = 原始 errno），调用方按「稍后重试」处理，**不落 recovery**；其余阶段失败 → `FS_WRITE_FAILED`，台账侧才落 `*.recovery-<ts>` 留档 + `LEDGER_WRITE_FAILED`。**提交点之后**（`rename` 已成功、读回抛 `EPERM`/`EBUSY`，带 `committed`/`verifyFailed`）一律 `FS_WRITE_FAILED` 并保住标记 —— 盘上已是本次字节，重试等于重放已完成的事，不许归进可重试出口（#179 契约）。同步版撞满预算仍抛 `FS_WRITE_FAILED`：那条路的调用方正持着锁，没有「稍后重试」的语义。`sleep` 可注入，用例按退避次数/间隔断言，不按墙钟。

**为什么绑阶段而不是加 errno 特例**：同一个 `EACCES` 在 `write` 阶段是「目录/文件权限持久拒绝」（目标文件根本没被碰），在 `rename` 阶段才可能是「目标被别的句柄占着」。原先按 errno 集合分类，写阶段被拒会被归成 `WRITE_BUSY` + `retryable`，于是既不落 recovery、也永不硬失败 —— 持久不写盘的路径反而拿不到留档。现在判定点是调用点本身（`stage` 变量随执行推进），结构上就表达「哪一步可重试」：

| 阶段 | 失败含义 | 重试 | 出口 |
|---|---|---|---|
| `mkdir` | 建目标目录撞 delete-pending/扫描器，或权限拒绝 | 小预算 400ms（`mkdirSharingRetry`） | 耗尽 → `FS_WRITE_FAILED`（`stage:'mkdir'`） |
| `write` | 写 `.tmp` 失败 = 权限/盘满，目标文件此时还没被碰 | **不重试** | 立刻 `FS_WRITE_FAILED`（`stage:'write'`） |
| `rename` | 目标被别的句柄占着（共享冲突）或其它 rename 失败 | 指数退避（异步 2000ms / 同步 120ms） | 耗尽仍共享冲突 → `WRITE_BUSY`；其它 → `FS_WRITE_FAILED` |
| `verify` | 读回字节不等 / 读不回来 | 不重试 | `FS_WRITE_FAILED`（带 `readbackMismatch` / `committed`+`verifyFailed`） |

两道次数兜底（`MKDIR_MAX_RETRIES`/`SYNC_MAX_RETRIES`/`ASYNC_MAX_RETRIES`）：判据是墙钟，而 `sleep`/`sleepFn` 可注入，假睡时墙钟永不前进 —— 单靠时间会死循环。用例：`test/fs-lock.test.mjs` ⑮（写阶段 `EACCES` → `FS_WRITE_FAILED`/`stage:'write'`/不带 `retryable`/0 次退避）⑯（同步退避加总不超预算）；`test/ledger-write-recovery.test.mjs` ⑤b（同一 errno 换阶段 → 硬失败 + 有 recovery 文件，对照 ② 的 `rename` → `WRITE_BUSY` + 无 recovery）。

**锁目录 `mkdir` 与 `rename` 同族**（#352 CI 实证：windows-latest 上 `mkdir` 锁目录第一次就 `EPERM`，`ledger-mutate` ① 两个真进程各写 50 次因此红）。`lib/fs-lock.js:437` `mkdirSharingRetry(dir, { budgetMs, retryMs, maxMs, recursive, sleepFn })` 只管这一件事，`tryTake`（`:250`）、`prepare`（`:305`，锁的父目录）与 `writeFileAtomic` 自己的建目录都走它：

| 失败点 | 判据 | 出口 |
|---|---|---|
| 锁目录 `mkdir`（首次也撞） | 共享冲突（`EPERM`/`EACCES`/`EBUSY`）= delete-pending/扫描器瞬时占用 | 小预算 400ms、至少 4 次指数退避后重试；耗尽才判真故障 |
| 锁目录 `mkdir` 耗尽 | 仍是共享冲突 | 原样抛原始 errno（`EPERM`/`EACCES`/`EBUSY`）+ `fsLock`，**不翻译成 `LOCK_TIMEOUT`** |
| 锁目录 `mkdir` → `EEXIST` | 竞争判据 | **从不重试**，立刻交给 `tryTake`（超龄接管 / 等一轮） |
| 父目录 `mkdir` | 同上 | 同上 |

预算**不与当次 `withFileLock` 的等锁预算共用**：建目录跑在等锁之前，共用会把「一次瞬时占用」推成等锁侧的 `LOCK_TIMEOUT`（`#296` 刻意避开的坑）。用例：`test/fs-lock.test.mjs` ⑫（前两次 `EPERM` 能救回来）⑬（永远 `EPERM` → `code==='EPERM'`、`fsLock`、墙钟 < 1s）⑭（`EEXIST` 不耗该预算，每次抢锁只 `mkdir` 一次）。

## 走原语的写点（23 个调用点）

`test/atomic-write-points.test.mjs` 的 ①–⑯、⑱、⑲、⑳ 逐条守「真句柄持有下仍写入」，⑰ 是 `budgetMs: 0` 的负向对照（Windows 才有牙）；㉑–㉔ 是 #352 的预算与出口分流（1200ms 仍成功 / 超预算给 `WRITE_BUSY` 且不落 recovery / 同步退避至少 3 次且封顶 200ms / 异步已提交未确认仍 `FS_WRITE_FAILED` 带 `committed`）。

| 落点 | 调用 |
|---|---|
| 台账实体 `<root>/.Concerto/issues/<id>.json` | `lib/concerto-store.js:1128` |
| workspace `index.json` | `lib/concerto-workspace.js:209` |
| 知识库 `kb/index.json` | `lib/kb.js:51` |
| `bindings.json` | `lib/remote-store.js:27` |
| `github.json`（`.Concerto/` 与绑定目录两条入口） | `lib/concerto-github-config.js:71`、`lib/concerto-github-config.js:154` |
| `watch.json` | `lib/concerto-watch.js:65` |
| `live.json` | `lib/concerto-live.js:142` |
| `theme.json` | `lib/concerto-theme.js:93` |
| `projects.json` | `lib/concerto-projects.js:54` |
| `memory.md` | `lib/concerto-memory.js:66` |
| 事件热层 | `lib/concerto-memory-events.js:95` |
| 副本知识包 `memory.md`、`rules.md` | `lib/concerto-knowledge-base.js:58`、`lib/concerto-knowledge-base.js:62` |
| `heartbeat.json` | `lib/concerto-heartbeat.js:71` |
| 角色 `state.md` | `lib/concerto-roles.js:85` |
| `open.json` | `lib/open-items-store.js:125` |
| `rules.json`（含 factory rules、归档） | `lib/concerto-rules.js:238` |
| `session-cwds.json` | `lib/web-server-targeting.js:115` |
| `~/.dsh/coordinate/workspaces.json` | `lib/concerto-workspaces.js:128` |
| 信使 outbox | `lib/remote-outbox.js:102` |
| `marks.json`（同步版 + 自带一次退避重试，#170） | `lib/session-roles.js:357` |
| CLI 现场心跳（同步版，写不进不影响执行） | `lib/executor.js:343` |

不在上面那份测试里的三处各有验证形式：outbox 在自身 demo 里持真句柄压过（`lib/remote-outbox.js:454`），`marks.json` 由 #170 的重试用例守，CLI 心跳是尽力而为。

## 保留裸 rename 的 7 处：搬家/留档，不替换活文件

- `lib/kb.js:34` —— 坏索引改名 `.bad-<ts>` 隔离，之后由原语重写。
- `lib/concerto-store.js:250`、`lib/concerto-store.js:439` —— 坏实体/坏台账改名留档，读侧降级，不挡调用方。
- `lib/concerto-store.js:519`、`lib/concerto-store.js:520` —— 一次性迁移：`issues.json` → `issues/` 目录，老文件改名 `.migrated-<ts>` 永不删。
- `lib/concerto-roles.js:117` —— `decisions.md` 轮转到 `.1`。
- `lib/web-server-targeting.js:150` —— 日志轮转 `.old`。
- `lib/concerto-watch.js:98` —— inbox 文件移进 `done/`；失败不删源文件，留在 inbox 等下轮。

`marks.json` 的坏文件留档（原 `lib/session-roles.js` 那条）已不在裸 rename 之列：#171 起改成 **复制** `marks.json.bad-<ts>`、原文件留原位，随后写路径直接抛 `MARKS_READ_FAILED`（改名会把活表变成「不存在」，下一条写读到 `ENOENT` 就当合法空表 —— 别人登记只活在 `.bad` 里）。

**为什么不动**：这些 rename 的语义是「把已有文件换个名字/位置」，不是「把新内容换进活文件」。rename 的原子性已经够用；失败时源文件还在，不会出现半截文件，代价只是下一轮再挪一次。

## 已知残余（本单不动）

~~`lib/concerto-knowledge-store.js` 自带 tmp+rename~~ **已收口**：`writeStore` 现在直接走 `writeFileAtomicAsync`（`lib/concerto-knowledge-store.js:436`），撞共享冲突时按原语的预算退避，不再「rename 失败就 unlink tmp 直接抛」。剩下的是进程内串行队列 `withWriteLock`（`lib/concerto-knowledge-store.js:445`）—— 那是队列语义，不是原子性缺口，要动另立单。（#449 重核：原写的 `:157-168` 早就指到无关代码上去了，那个位置现在是 blame 派生逻辑。）

已收口（#207）：`lib/concerto-knowledge-base.js` 写副本知识包的两处覆盖写（原 `:49`/`:53`）已换成 `writeFileAtomicAsync`（现 `:58`/`:62`），写失败不再被吞成空包 —— 返回 `ok:false` + `error`（带落点），已写成的那半份照旧给指针。

「`rules.json` 只有一个写入口 `writeRulesDoc`」这条规矩的字面范围**没有收口到全部 `.Concerto/**` JSON**（#188），仍各自直写、互不串行：

- `lib/concerto-projects.js:54`（`projects.json`，整表覆盖）
- `lib/concerto-memory-events.js:115`（事件热层 `.jsonl`，追加写；同文件 `:260`、`:272` 也是追加，`:95` 的压缩重写走上表的原子原语）
- `lib/open-items-store.js:125`（`open.json`，按 key 归并）
- `lib/concerto-store.js:1128` / `lib/concerto-store.js:1140`（台账实体 / `issues` meta，经同文件的 `writeAtomic` `lib/concerto-store.js:218`）
- `lib/concerto-live.js:142`（`live.json`）

它们都已走原子原语（见上表），缺的是「同一份文件只有一个写入口 + 跨写点串行」，不是原子性。**本次不动**：每处都有自己的属主与事务边界（追加日志、按 key 归并、发现结果快照），硬并进一个写入口会把语义一起改掉；要做得单独立单，按文件逐个收口并各补并发用例。

## 验证

- `npm test`：`test/atomic-write-points.test.mjs` 全绿。
- 负向对照：`budgetMs: 0` 时同一冲突必须照旧抛（⑰，非 Windows 跳过）。
