# 台账写链（`.Concerto/issues/`，一实体一文件）

> 行号按 main `25f6cfe51c83a0ee8edb2fa7541d7953ff65c7a9` 取（本文引用的 `lib/fs-lock.js` 行号以该提交的树为准，含 #446 重算后的值；`lib/fs-lock.js` 从 #446 的 `28493fa` 到该主干提交未再改动，sha 锚主干是因为本仓 main 走 squash 合并 —— 锚分支提交合并后就是悬空 sha，`doc-line-ref-basis` 会持续 FAIL）。

实现见 `lib/concerto-store.js`；合并闸的闸码写入见 `lib/concerto-gates-merge.js` 的 `recordGate`。

## 文件形态（#163 起一实体一文件）

```
.Concerto/issues/
  _meta.json          { version, queue, seq, revision, tombstones }
  <实体文件名>.json   一条 issue 对象本身（就是旧的 issues[] 里的一行）
```

- 写口粒度 = 一条 issue。#163 之前 `.Concerto/issues.json` 是**单文件整表**（生产 1.5MB / 160 条，每条带
  审校报告正文），改一个字段要「整表读 → 整表序列化 → 整表原子替换」：写放大、所有写者抢同一个字节、
  整表覆盖类事故（#140/#152/#155/#157/#160 修的都是它的变体）的温床。现在改哪条落哪条，不同单的写不碰
  同一个文件，整表覆盖在物理上不可能。
- 实体文件名是 `id` 的确定性函数（`entityFile`）：`[^A-Za-z0-9._-]` → `_`；Windows 保留名（`CON/PRN/AUX/NUL/
  COM1-9/LPT1-9`，大小写不敏感、带扩展名也认）或空 → 前缀 `_`；若该名字已被**另一个 id** 占用（读 body.id 判），
  追加 `~` + `sha256(id)` 前 8 位。读回一律以 body.id 为准，文件名不是身份。
- `revision`（#152 新增）在 `_meta.json` 里：每次真正落盘 +1。**拒绝的写不 bump** —— 回执和 revision 至少有一个
  说真话。它不是锁，只是「盘上的版本号」。
- 只有 `issues.json`（老布局）时**只读回退**（沿用旧解析，含裸数组），不迁移、不建目录；第一次**写**才在锁内迁移
  （`ensureLayout`）：写 `.Concerto/issues.migrating-<ts>/` → `rename` 成 `issues/` → 老文件改名
  `issues.json.migrated-<ts>` 保留（**永不删除**）。下次遇到残留 `.migrating-*` 直接删掉重建；
  `issues/` 与 `issues.json` 并存 → 以 `issues/` 为准 + `console.warn` 一次。
- 坏实体文件 → 改名 `<name>.bad-<ts>` 留档 + `console.warn`（**不许静默跳过**），其它条目照常。
- 顺序：读回按 `createdAt` 升序、相同按 id 自然序（数字段按数值比）。这是 #163 唯一的可见行为变更
  （旧布局是插入顺序）。
- `.Concerto/issues.json.lock/`（#152 新增，**#157 起是目录**）：目录本身在盘上 = 有人持锁；目录里 `owner.json`
  记 `{pid, host, at, token}`（`host` 由 #444 补，`lib/fs-lock.js:265`；用于超时回执、「这把锁还是不是我的」与判活）。
  **锁名不变**（迁移不改锁路径）。进版本库前请当它不存在。
- `<实体文件>.recovery-<ts>`（或 `issues/_meta.json.recovery-<ts>`）：原子写复核失败时的待写内容（#149），补写后删——
  内容是**那一个文件**的原文（#163 之前是整表 wrapper）。


## 唯一写出口：`mutateLedger(repoRoot, fn, { ids })`

```
台账根闸（#166，`assertLedgerAtRoot`，抢在拿锁之前）→ 拿锁（mkdirSync 建锁目录）→ ensureLayout（锁内迁移，仅首次写）→ loadIssues 得到锁内最新快照 → fn(data) 就地改 →
与快照比对算出新增/改动/删除的 id 集（没有变化就返回，不落盘、不 bump）→ **只重读被改动的 id + _meta.json** 复核 →
revision+1 → 每条改动条目原子写一个实体文件 → 删除只删本次差集 → 写 _meta.json → 刷新 live.json → 释放锁
```

- 台账只落**主工作树**（#166）：`repoRoot` 落在某个仓库的非主工作树（副本 `.Concerto/worktrees/issue-N`）上时，
  写之前就抛 `LEDGER_NOT_AT_ROOT`，回执写明主工作树路径与 `work=<主工作树>` 的改法。断言排在**拿锁之前**——
  拿锁会 `mkdir .Concerto`，排后面就等于在被拒的副本里凭空留下一个空台账目录。`code_op` / `concerto` /
  `code_merge` 把这条拒绝转成 `{ok:false, code, report}` 回执（别的错误照旧上抛）。
  为什么不悄悄改写成主工作树根：调用方以为自己在写副本，实际动了主台账、静默改掉别人看的账，比报错危险。
  已知上限：只认「`repoRoot` 自己就是副本工作树的根」，`work=<副本>/lib` 这类子目录与非 git 目录都放行（子仓根是合法布局）。

- `ids` = 本次声明要改的条目；声明之外的条目被别路改过 → 抛 `LEDGER_WRITE_CONFLICT`（`error.ids` 列出被动的条目、
  `error.declaredIds` 列出其中与声明相交的部分），**本次不落盘，也不重放 `fn`**（fn 有副作用，重放会重复追加）。
  复核不再整表重读：先 `stat` 一遍 `issues/` 找「新增/消失/mtime+size 变化」的候选，再对候选 id 重读正文比
  `JSON.stringify`（mtime+size 都没变却换了字节的同行重写属良性漏报，`ponytail:` 注释标了）。
- 落盘顺序：先实体、后 `_meta.json`。崩在中间 = 实体已写、revision 未涨 —— 幂等可重放（重放会重写同一份实体字节），
  这个取舍是可接受的，反过来（先 meta 后实体）会让「revision 涨了但内容没到」成为持久谎报。
- 删除**只删本次差集**，不扫目录删「不在表里的文件」（那样会把别人刚写、本进程没见过的行一并删掉）。
- 锁与原子写都走 `lib/fs-lock.js`（`withFileLock` / `writeFileAtomic`）——**全仓只有这一份实现**，
  下面的判据就是它的判据，不再有第二套 errno 分类或二次确认层（#157 删掉的就是那层）。
- 竞争判据只有一条：`mkdirSync` 报 **`EEXIST`** = 被占。建目录是原子的，且「已存在」在 win32/linux 上都确定报
  `EEXIST`；过去用 `openSync(file,'wx')` 时 Win32 的报码不唯一，只能先失败、再 stat 猜、再给猜错补文案 ——
  「有没有人持锁」根本判不出来，那才是 #149/#151/#152/#155/#156 五轮补丁的根因，不是文案没写对。
- 除 `EEXIST` 之外的一切建锁失败（`EROFS`/`ENOSPC`/`EACCES`/父目录不可读）都是真写故障：**不进重试循环**，
  毫秒级抛 `LEDGER_WRITE_FAILED`（`reason` 带原始 errno 与锁路径）。
- 拿到锁后写不进 `owner.json` → 立刻自己删掉这把空锁再报错（否则后续写入要空等 60s 超龄，见 #151）。这次自删收的是
  自己刚建的空锁，**不是接管路径**，因此不吃 `.takeover` 闸（`lib/fs-lock.js:266-270` 的 catch 里直接 `rmSync`）。
- 等锁预算 **2000ms** 单值（原 50×20ms 与 200ms 两套已合并），`DSH_LOCK_BUDGET_MS` 可覆盖；用尽抛
  `LEDGER_LOCK_TIMEOUT`（带 `lockPath` 与持有者 pid）。2000ms 而不是更短，是因为 `writeAtomic` 复核失败会退避
  100ms 再重试一次，持锁方一次写入就能占住 200ms 量级。
- 超龄接管**不再只看锁自身的 mtime**（`STALE_MS`=60s 仍是兜底判据），现行为四步：前两条判「这把锁是不是死了」
  （`pid` 判活 → `host` 比对），第三条是**接管动作**（`.takeover` 闸内复核后删锁），第四条兜空锁（年龄≈0 不算 stale）：
  - `#443` 起先判持有人是否还活着：`pid` 能证明已不存在（只认 `ESRCH`）就立刻接管，不必等满 60s；`EPERM`
    与 pid 复用一律当活着（`lib/fs-lock.js:132-145`）——抢活人的锁等于互斥当场破。
  - `#444` 起先比 `host`（`lib/fs-lock.js:136`）：`owner.json.host` 与 `os.hostname()` 对不上就退回 mtime。别机活人的
    pid 在本机查必然 `ESRCH`，只看 pid 会把别机的活锁判死；老锁没有 `host` 字段按本机处理（与升级前一致）。
  - 接管动作受 `.takeover` 闸独占（`<lockPath>.takeover` 目录，`lib/fs-lock.js:167-181`）：闸内按判死那次的 `stat`
    复核对象身份（inode + 出生时间，`:217`），同一个对象才 `rmSync` 删锁（`:218`）。`rename` 只用于**清闸残留**（`:177`），
    不是接管手段。闸残留按 `GATE_STALE_MS`=2000（`:93`）自愈，**清完当轮不接管**。
  - 空锁（目录刚建、`owner.json` 还没写进）的 mtime 就是创建时刻 → 年龄≈0 → 不会被当成 stale；按「缺 `at` 即 stale」
    判会让两个同时起跑的进程互抢锁、各写一版（`.Concerto/memory/rules.json` 有这条）。
- **已声明的测试盲区**：跨机共享盘上的判活/接管**未实测**（覆盖只有单机近似；`host` 比对证明了「不误删别机活锁」这条时序，
  但没在真两机共享目录上跑过）。别把这节读成「已支持跨机强互斥」——真要跨机，得上 OS 级文件锁或带心跳的租约。
- 升级兼容：升级前留下的普通文件 `issues.json.lock` 仍能认 —— 文件 mtime 超龄就清掉再抢，没超龄就照旧等；
  不会因为路径上是文件而永久卡死，也不会立刻抢掉别人还没写完的旧锁。
- 覆盖依据（都在 `test/` 里跑）：`ledger-mutate` ⑥（mkdir 报 EACCES → 毫秒级 `LEDGER_WRITE_FAILED`）、⑦（ENOSPC
  同）、⑦b（`EEXIST` 后对方立刻释放 → 立刻重抢、不误报）、⑧（锁目录在盘上 → 重试到 `LEDGER_LOCK_TIMEOUT`，
  别的人锁不删）、⑨（旧版锁文件未超龄 → 同样只等不抢）；原语自己的用例在 `test/fs-lock.test.mjs`（真双进程
  30+30 次读-改-写最终值 60、崩溃恢复接管、空锁不接管、升级兼容、读回校验、同进程串行不死锁）。
- `fn` 什么都没改 → 不落盘、不 bump revision。
- 闸码（`recordGate`）写不进台账时**不再一刀吞**：`LEDGER_LOCK_TIMEOUT` / `LEDGER_WRITE_CONFLICT` 记 `console.error`
  并把 `gateWriteFailed` + 「⚠ 闸码未写入台账（…）」写进本次合并回执的 `reason`/`note`（归因采集会缺这一条，得知道）；
  其它错误（如 `LEDGER_WRITE_FAILED`：盘坏了）照旧外抛。

写点：`appendProgress`、`upsertIssue`、`saveQueue`（concerto-store）、`settleIssue`（concerto-dispatch-land）、
`recordGate`（concerto-gates-merge）、`bindRemoteIssue` / `importRemoteIssues` / `tombstoneIssue`（remote-store，#160）
都走它。**别在别处再写 load → 改 → 落盘**，那就是同一类丢更新的入口；
#163 之后连「整表写口」这个动作都不存在了（`saveIssues` 已删除，`test/save-issues-guard.test.mjs` 的白名单为空）：
谁要把整表落盘加回来，先红的是守卫和 `test/ledger-entity-files.test.mjs` ②（只改一条 → 其它文件字节与 mtime 都不变）。

## 就地编辑的两个工具（只给 `fn` 用）

- `applyIssuePatch(data, patch, opts)`：插入/浅合并一条 issue，含 #94 单调守卫（已落地不许被打回非终态），
  以及 `opts.reopen + opts.source:'remote'` 时清 `mergeCommit`、写 `remoteReopenAt`。
- `appendProgressOn(data, id, text)`：追加进度，保留最近 20 条。

它们不读盘也不落盘 —— 在外面单独调用等于又造一个「读-改-写」。

## 「已落地」只有一份谓词

```js
isLanded(issue)  // status DONE 或 mergeCommit 在册
```

`mergeCommit 在册但 status 还是 REVIEW` 是 `landMerge` 写 `mergeCommit` 与 `settleIssue` 写 `DONE` 之间的正常窗口，
两条路径必须认同一件事，否则一条认已落地、另一条还在写闸码，`issue.gate.code` 就成了凭空造出来的指标。
`landedNotSettled(issue, id)`（gates-merge）负责给出这个窗口的人工收尾命令，只此一份措辞。

## 结算的两段写

`settleIssue` 先写状态/报告，再单独写 `reportUnverified`。第二段失败时第一次已经落盘，
所以回执带 `note`：「已结算为 X，但未验证 sha 标记没写入（原因）；人工补写：…」。
`landMerge` 会把这条 `note` 拼进自己的回执 —— 不许在中间吞掉。
