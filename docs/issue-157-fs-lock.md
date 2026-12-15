# #157 单一 fs 原语：目录锁 + 原子替换

提交前基线 `f35de96`（424/424 绿），本单完成后 432/432 绿。

## 问题

「谁在持锁」在本仓被判过五轮（#149 / #151 / #152 / #155 / #156），每轮都在补文案与二次确认，而**根因在原语**：
互斥点用的是 `openSync(lockPath, 'wx')`。Win32 上「文件已存在」的报码不唯一（`EPERM` / `EACCES` 也出现过），
于是「有没有人持锁」没法从错误码看出来，只能先失败、再 `statSync` 猜、再给每次猜错补一段判据：

- `lib/concerto-store.js` 的 `confirmPending`（EEXIST 后再抢一把）+ `lockIsStale`（按 `stat` 结果三分支）；
- `lib/session-roles.js` 的 `takeOverStaleLock` + 第二套重试预算 + 把 `EPERM/EACCES/EBUSY` 当竞争的 errno 集合。

两处手写锁、两套预算、两套超龄判据 —— 症状各不相同，机制是同一个：**原语把「已存在」编码成了不可判的东西**。

## 做法

### 新原语 `lib/fs-lock.js`（全仓唯一一份）

- `withFileLock(lockPath, fn, opts)`：`fs.mkdirSync(lockPath)` 当互斥点。建目录是原子的，且「已存在」在
  win32/linux 上都确定报 **`EEXIST`**，所以竞争判据只有一条 —— 没有 errno 集合、没有二次确认。
  非 `EEXIST` 的建锁失败（`EROFS`/`ENOSPC`/`EACCES`/父目录不可读）一律真写故障，原样上抛并打 `fsLock` 标记。
  持锁方在锁目录里写 `owner.json`（`{pid, at, token}`）；写不进去就立刻自己删掉这把空锁再报错（否则后续写入要
  空等 60s 超龄，#151 教训）。
- 超龄接管**只看锁自身的 mtime**（60s）。空锁（目录刚建、`owner.json` 还没写进）mtime = 创建时刻 → 年龄≈0 →
  不会被当成 stale（`.coordinate/memory/rules.json` 那条：按「缺 `at` 即 stale」判会让两个同时起跑的进程互抢锁、
  各写一版整表）。接管留一行 `console.warn`。
- 释放只删自己那把：`owner.json` 里的 `token` 不符就不删（被接管后替别人删锁等于把互斥破掉）。
- 升级兼容：路径上是**普通文件**（升级前残留的 `*.lock`）→ mtime 超龄就清掉再抢，没超龄就照旧等，
  不会因为路径上是文件而永久卡死，也不会立刻抢掉别人还没写完的旧锁。
- `writeFileAtomic(file, content)`：同目录 tmp → `renameSync` → **读回比对**。读回校验全仓只此一处
  （`rename` 返回 ≠ 文件已就位：句柄短暂持有、盘满、杀软扫描都会给半截）。

### 迁两个调用方（删掉猜测层）

- `lib/concerto-store.js`：`mutateLedger` 整体包进 `withLedgerLock(repoRoot, async () => …)`；
  `writeAtomic` 改成调 `writeFileAtomic`（保留一次的 100ms 退避 + `recovery-<ts>` 兜底）。
  删掉 `LOCK_RETRIES`/`LOCK_RETRY_MS`/`LOCK_STALE_MS`、`verifyLedger`、`lockIsStale`、`acquireLedgerLock`、
  `confirmPending`。
  锁阶段故障映射：`fsLock` 标记 + 非 `LEDGER_LOCK_TIMEOUT` → `LEDGER_WRITE_FAILED`（`reason` 带原始 errno 与锁路径）；
  `fn` 自己抛的错（`LEDGER_WRITE_CONFLICT` 等）原样上抛，不被降级。
- `lib/session-roles.js`：`updateMarksFile` 改成 `withFileLock(MARKS_LOCK, () => …, { sync: true, code: 'MARKS_LOCK_TIMEOUT' })`；
  `writeMarksFile` 用 `writeFileAtomic`。删掉 `sleepSync`/`lockHolder`/`lockAge`/`takeOverStaleLock`/
  `acquireMarksLock`/`releaseMarksLock`/两套预算常量，以及**落盘后的逐键再读复核**（原语已保证字节，读了也不多一分保证）。
- 预算收成单值 **2000ms**（`DSH_LOCK_BUDGET_MS` 可覆盖）。取 2000 而非 200：`writeAtomic` 复核失败会退避 100ms
  再写一次，持锁方一次写入就能占住 200ms 量级。错误码与 `lockPath` 字段不变（`LEDGER_LOCK_TIMEOUT` / `MARKS_LOCK_TIMEOUT`）。

### 一处偏离施工单的写法（写明理由）

施工单写 `withFileLock` 是 async。实际不是 async 函数，而是「同步抢锁 + 按 `opts.sync` 分派」：

- 标记链（`markChild`/`unmarkChild`/`unmarkChildren`/`clearMarks`）整条是同步 API，27 处调用点（含工具与测试），
  只给 async 原语就得把这些调用点全改成异步 —— 代价远超锁层；
- 台账的 `fn` 是 async 且持锁跨 `await`，用 `Atomics.wait` 阻塞抢锁会让同进程里排队的第二个写者永远等不到锁。

所以默认走 `acquireAsync`（`await` 让出事件循环）+ `await fn`，`opts.sync: true` 走 `acquireSync`（`Atomics.wait`）
+ 同步 `fn`。两条路径共用同一套 `tryTake` 判据。

## 验证

### 反证（施工单要求）

第一轮：把 `tryTake` 的互斥点换回 `openSync(lockPath, 'wx')`，其余不动，跑 `test/fs-lock.test.mjs`：**7 条里 4 条红**
（① 双进程计数、② 崩溃恢复接管、③ 旧版锁文件自愈、⑥ 同进程串行）—— 因为文件锁容不下 `owner.json`，
`ENOTDIR` 直接炸。恢复 `mkdirSync` 后 7/7 绿。`test/ledger-mutate.test.mjs` ⑧ 在 `wx` 下仍绿（本机
`openSync(dir,'wx')` 报的是 `EEXIST`），所以反证以原语用例为准，台账用例不承担这条证据。

第二轮（针对审校指出的两处缺陷）：把「清不掉不接管」与「认不出就不删」各自改回旧判据，跑
`node --test --test-timeout=4000 test/fs-lock.test.mjs` → **②c 与 ⑦ 两条红（7/9）**；恢复后 9/9 绿。
即这两条用例确实咬住缺陷，不是给已完成的行为补文档。

### 审校整改（两处真缺陷，均已堵在机制上）

1. **接管清不掉 → 死循环忙等刷屏**：`takeOverIfStale` 原先把 `rmSync` 的异常吞掉仍 `return true`，
   于是主循环拿到 `RETRY`；而截止检查当时只写 `while (taken === WAIT)`，`RETRY` 既不 sleep 也不看表
   → 锁一直被别的进程删不掉时**永久空转**且每轮打一行「已接管」。修法：删失败 `return false`（没有
   「已接管」这回事），warn 只在真删掉之后打；截止检查移到 `WAIT`/`RETRY` 判定之后，两种结果都受限。
2. **释放会删掉别人的新锁**：`releaseLock` 原判据是 `owner.token !== token`，`owner` 为 `undefined`
   （别人刚 `mkdir` 成功、还没写 `owner.json` 的窗口）时 `undefined !== token` 为真 → 走删除分支，
   把新持有者的锁删掉，互斥当场破，两个台账写者各写一版。修法：`if (!owner || owner.token !== token)`，
   认不出就是「不是我的」。两处都在文件头注释里标了「两条不许回退的边」。

### 新增/重写的用例（都在 `npm test` 里）

- `test/fs-lock.test.mjs`（新，9 条）：① 两个**真子进程**各 30 次读-改-写 → 最终值正好 60，锁不残留；
  ② 残留目录锁 mtime 超龄 → 接管 + warn；②b 未超龄 → 等到预算用尽报 `LOCK_TIMEOUT`，别人的锁不删；
  ②c 超龄但 `rmSync` 抛 EPERM（句柄占用 / ACL 只读）→ 预算内 `LOCK_TIMEOUT`、0 条「已接管」日志、目录仍在；
  ③ 旧版普通文件锁超龄 → 自愈；④ 空锁（无 `owner.json`）按 mtime 判 ≠ stale，等到超时也不接管；
  ⑤ `writeFileAtomic` 成功不留 tmp，`rename` 回来但盘上是空的 → `FS_WRITE_FAILED`（reason 点明「为空」）；
  ⑥ 同进程两个 async 持锁者串行、不死锁；⑦ 持锁期 token 被换 / `owner.json` 被删 → 释放都不删，正常 → 删。
- `test/ledger-mutate.test.mjs`：⑥ mkdir 报 `EACCES` → 毫秒级 `LEDGER_WRITE_FAILED` 且 `mkdirSync` 只调 1 次；
  ⑦ `ENOSPC` 同（不进重试循环）；⑦b `EEXIST` 后对方立刻释放（stat 空窗）→ 立刻重抢、不误报写故障；
  ⑧ 锁目录在盘上 → 重试到 `LEDGER_LOCK_TIMEOUT` 且不删别人的锁；⑨ 旧版锁文件未超龄 → 同样只等不抢。
- `test/marks-concurrency.test.mjs`：stale 用例改成「旧版 `.lock` 文件 + `utimesSync` 拨老 mtime → 超龄清掉」；
  空锁不接管、并发两进程不丢键、写前重读仍绿。
- `test/ledger-write-recovery.test.mjs` ④：读回校验的失败原因文案对齐（`读回校验失败` / `为空`）。

### 跑过的东西

- `npm test`：**434 pass / 0 fail**（基线 424 + 新增 10）。
- 生产标记表未被本单改动：`~/.dsh/coordinate/marks.json` 与开工前备份 `%TEMP%\marks-backup-157.json` SHA256 相同
  （`767E1540…F20516A2`）。
- `lib/` 行数（对基线 `f35de96`，`git show` 实测）：`concerto-store.js` 565 → 459，`session-roles.js` 873 → 757，
  新增 `fs-lock.js` 251 —— **净 +28 行**。行数没降是因为新原语带了成段注释（`ponytail:` 天花板、「不许回退的边」、
  预算与升级兼容说明）；本单收益是删掉 208 行 errno 猜测层、把两处各自手写的锁换成一份，不是缩行数。

## 遗留

- `test/dirty-copy-gate.test.mjs` ⑤ 仍用旧版**普通文件**形态造「锁被占」：行为正确（未超龄 → 等到超时会话
  `LEDGER_LOCK_TIMEOUT`），顺带成了升级兼容的活证据，所以没改写法，只把注释改准。真要更贴新形态，可以改成建锁目录。
- `docs/open-items.md`、`lib/concerto-workspace.js`（`saveIndex` 读-改-写无锁）、`lib/remote-outbox.js` 的事务锁仍是各自
  手写的锁/无锁写入，不在本单写域内 —— #163（一实体一文件）只换了台账的落盘粒度，没碰这两处；再动写链时顺路收口。
- 审校子会话的只读沙箱在本机跑不了 `npm test`（spawn EPERM），本单证据靠直跑单文件 + 全量直跑，审校只能静态判读。
- 施工中踩到一次：用 PowerShell `Get-Content -Raw` + `Set-Content` 回写 `lib/fs-lock.js`，该 shell 是 PS 5.1、
  按 ANSI 读 UTF-8，中文注释全变成 GBK 乱码（`git diff` 一眼就能看出来）。已按字节级备份恢复，后续改文件一律走
  edit/write 工具 —— 含中文的文件不许经 PowerShell 读-改-写往返（工作区规则里那条「含中文脚本用 write 工具写」就是这个坑）。

- [经验] 把「有没有人持锁」写成「先失败再看错误码猜」时，判据再细也只是给不可判的东西补文案 —— 先换能让答案唯一的原语（`mkdirSync` 的 `EEXIST`），再谈重试与文案；症状已补五轮的，去改机制而不是加第六个特判。 @nongate:这条是「先找让洞存在的机制」的范式判断，机器判据只能查到「是否还存在 errno 分类」，判不了「是否该换原语」，故落 @nongate 并在 docs 里留痕
