# 台账写链（`.coordinate/issues.json`）

实现见 `lib/studio-store.js`；合并闸的闸码写入见 `lib/studio-gates-merge.js` 的 `recordGate`。

## 文件形态

```json
{ "version": 1, "queue": false, "seq": 0, "revision": 0, "tombstones": [], "issues": [] }
```

- 键序固定（`version → queue → seq → revision → tombstones → issues`，issue 内部按写入顺序），便于人读 diff。
- `revision`（#152 新增）：每次真正落盘 +1。**拒绝的写不 bump** —— 回执和 revision 至少有一个说真话。
  它不是锁，只是「盘上的版本号」，用来回答「这次改动之后有没有人再写过」。
- `.coordinate/issues.json.lock`（#152 新增）：写锁文件，内容 `{pid, at, token}`；不进版本库。
- `issues.json.recovery-<ts>`：原子写复核失败时的待写内容（#149），补写后删。

## 唯一写出口：`mutateLedger(repoRoot, fn, { ids })`

```
拿锁（openSync 'wx'）→ loadIssues 得到锁内最新快照 → fn(data) 就地改 → 
重新 loadIssues → 比对「fn 未声明的条目」有没有被别路改过 → revision+1 → 原子写 → 释放锁
```

- `ids` = 本次声明要改的条目；声明之外的条目被别路改过 → 抛 `LEDGER_WRITE_CONFLICT`（`error.ids` 列出被动的条目、
  `error.declaredIds` 列出其中与声明相交的部分），**本次不落盘，也不重放 `fn`**（fn 有副作用，重放会重复追加）。
- 拿不到锁：**50 × 20ms（≈1s）** 重试后抛 `LEDGER_LOCK_TIMEOUT`（带 `lockPath`）。施工单写的是 10 × 20ms（≈200ms），
  实测不够：`writeAtomic` 在成对写（`issues.json` + `issues.json.bak`）复核失败时会退避 **100ms** 再重试，持锁方一次
  写入就可能占住 200ms 量级，200ms 窗口的等锁方会被自己的写者踹成超时。1s = 最长一次退避的 10 倍，代价只是真卡住时晚报 0.8s。
- 「锁被占」按**锁文件是否在盘上**认，不按 errno（#155/#156 审校）：`openSync(...,'wx')` 失败后：
  - `statSync` 到锁文件 → 被别人拿着（Win32 上撞已存在的文件常报 `EPERM`/`EACCES` 而非 `EEXIST`，
    按错误码分类会把这两类误当致命错）→ 继续重试，超 60s 接管；
  - `statSync` 报 `ENOENT`（盘上没有这把锁，`'wx'` 却建不出来）→ **不能立即定性**：对方可能刚在
    `openSync` 与 `statSync` 之间释放了锁（撞到已存在文件报 `EEXIST` 时尤其常见）。做一次**不等待**的
    确认（不占普通重试次数）：真写故障（EROFS / ENOSPC / ACL 只读盘）是持久的，第二把必同样失败 →
    `LEDGER_WRITE_FAILED`（`reason` 带原始 errno 与锁路径，毫秒级定性）；「别人刚释放」是一次性窗口，
    第二把必成功 → 回到正常抢锁。旧实现不确认、直接判写故障，真并发下会把释放窗口误报成盘坏
    （#156 首版实测偶发）。
  - `statSync` 报其它错（目录本身不可读/不可写）→ 同样 `LEDGER_WRITE_FAILED`，原始错误外抛。
  - 该判据的覆盖依据是上面这条代码路径 + `test/ledger-mutate.test.mjs` 用例 ⑦（注入 `openSync` 抛
    `ENOSPC`、锁文件不存在）、⑧（`EEXIST` 后 stat 空窗，第二次 `wx` 成功 → 正常写入）、⑨（锁文件在盘上
    → 照旧重试到超时）；**未在真实只读挂载上实测**。
- 锁超龄 60s（持锁进程崩了）自动接管并留 `console.error` 一行。
- `fn` 什么都没改 → 不落盘、不 bump revision。
- 闸码（`recordGate`）写不进台账时**不再一刀吞**：`LEDGER_LOCK_TIMEOUT` / `LEDGER_WRITE_CONFLICT` 记 `console.error`
  并把 `gateWriteFailed` + 「⚠ 闸码未写入台账（…）」写进本次合并回执的 `reason`/`note`（归因采集会缺这一条，得知道）；
  其它错误（如 `LEDGER_WRITE_FAILED`：盘坏了）照旧外抛。

写点：`appendProgress`、`upsertIssue`、`saveQueue`（studio-store）、`settleIssue`（studio-dispatch-land）、
`recordGate`（studio-gates-merge）都走它。**别在别处再写 load → 改 → saveIssues**，那就是同一类丢更新的入口。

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
