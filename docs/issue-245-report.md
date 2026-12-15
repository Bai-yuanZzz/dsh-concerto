# #245 报告：⑦b 锁用例改按「退避注入计数」判，不再用挂钟耗时

> 行号按本单提交 `a8eb55b` 取（#245 的代码提交：`lib/fs-lock.js`、`lib/concerto-store.js`、`test/ledger-mutate.test.mjs`）。

## 问题

`#243` 合并时测试闸在合并树上判 `TEST_FAILED`，唯一失败的是 ⑦b「撞 EEXIST 后对方立刻释放（stat 空窗）→ 立刻重抢成功」：

```
AssertionError [ERR_ASSERTION]: 刚被释放时立刻重抢，不该先睡一轮
```

同一条用例单跑、单文件跑都绿，只有全量并发跑（812 条）时红；代价是合并被拒、测试闸整轮重跑（约 7 分钟）。属 #198 同族（用挂钟当并发判据）。

## 根源 vs 表面

- **表面**：`assert.ok(Date.now() - started < 500, ...)` 阈值太紧。
- **根源**：这条用例要钉的是「重抢路径上没有请求退避」，却被写成「整条写入链的总耗时 < 500ms」。总耗时里混进了 `mkdtemp`、布局迁移、锁内重读、实体/元数据原子写、`readdirSync` —— 全量并发时进程被调度饿住，这些步骤各自被拉长几倍，断言就随负载红绿，而「退避有没有被请求」一次都没变。
- 判据该盯**调用次数**，不该盯**墙钟**：`sleep` 是这条路径唯一与时间有关的外部动作，把它换成可注入的计数器，「没睡一轮」就变成「计数器为 0」，与机器忙不忙彻底无关。

## 做法

1. `lib/fs-lock.js:200` —— 异步抢锁路径的退避改成可注入：
   `const backoff = typeof opts.sleep === 'function' ? opts.sleep : sleep;`，
   `lib/fs-lock.js:208` 用 `await backoff(RETRY_MS)`。RETRY 分支（EEXIST 后 stat 空窗、对方已释放）本来就不睡，这正是要钉住的行为。`withFileLock` 的 opts 文档在 `lib/fs-lock.js:223` 写明 `sleep` 只作用于异步路径。
2. `lib/concerto-store.js:656` —— `withLedgerLock(repoRoot, fn, lockOpts = {})` 把 `lockOpts` 展开进 `withFileLock` 的 opts；`lib/concerto-store.js:751` 由 `mutateLedger` 把 `opts.sleep` 透传下去。生产调用不传 `sleep` → 默认仍是模块内的 `sleep`，行为不变。
3. `test/ledger-mutate.test.mjs:282` —— ⑦b 改调 `mutateLedger` 并在 `test/ledger-mutate.test.mjs:316` 注入计数退避；断言改成 `test/ledger-mutate.test.mjs:317` 的 `backoffs.length === 0`，删掉原来的 `Date.now() - started < 500`。其余断言全部保留（`mkdir` 只再抢一把 `test/ledger-mutate.test.mjs:319`、`status`、`revision`、锁已删），替身仍只拦锁路径（`endsWith(LEDGER_LOCK_FILE)`），其他 fs 调用走真实现。

### 偏离声明

- **偏离第 3 步**：要求是「`--test-isolation=none` 全量并发跑 3 次」。该模式在本仓**主干未改动的代码**上就是全红（详见验证 4 的对照），与 #245 无关；改为按合并闸实际跑法（`node --test test/*.test.mjs`，即 `npm test` 的后半段）全量跑 3 次，另加单文件两种跑法各 3 次。
- **偏离第 1 步（括注部分）**：「可注入的 `sleep`/`now`」只注入了 `sleep`。判据不读时钟，而注入 `now` 会把「等锁永远不到期」这类真故障从「2s 超时」变成「挂死」；⑧/⑨ 仍用真钟钉超时行为，不该在这里把时钟焊死。

## 验证

### 1. 复现：旧断言在并发负载下真红（主干预备代码 `c444553`，`git checkout-index` 到临时目录原样跑）

与全量套件并发跑 6 次 ⑦b（括号内为该用例自身耗时）：

| # | 结果 | 耗时 |
|---|---|---|
| 1 | ✔ | 424.5 ms |
| 2 | ✖ | 687.4 ms |
| 3 | ✔ | 353.4 ms |
| 4 | ✖ | 728.4 ms |
| 5 | ✖ | 691.3 ms |
| 6 | ✖ | 638.0 ms |

4 红 2 绿，**没有任何一次真的睡了退避**——旧断言判的是机器忙不忙。
另外新版全量跑的第 1 次里，同一条用例实测 **505.9 ms**（> 旧阈值 500 ms）：同一个负载现场，旧断言会红、新判据绿。

### 2. 改造后同负载：耗时越过旧阈值仍全绿

同一并发负载下新用例跑 6 次：519 / 629 / 788 / 789 / 596 / 805 ms，**6/6 绿**。这些耗时全部大于旧阈值，仍然绿 —— 判据已与耗时脱钩（不再存在「这次绿不绿取决于有没有被饿住」）。

### 3. 反证：改回「先睡一轮」必红

把 `lib/fs-lock.js:208` 的 `if (taken === WAIT)` 临时改成 `if (taken === WAIT || taken === RETRY)`（即 EEXIST→已释放 也睡一轮），⑦b 立红：

```
AssertionError [ERR_ASSERTION]: 刚被释放时立刻重抢，退避一次都不该被请求，实际请求了 [20]ms
```

已还原（改动只在本次会话内临时存在，未提交）。

### 4. 稳定性

- 全量（合并闸跑法）`node --import ./test/helpers/coordinate-home.mjs --test test/*.test.mjs`：**812/812 绿，3/3 次**（⑦b 分别 505.9 / 335.0 / 241.1 ms）。
- 单文件 `node --import ./test/helpers/coordinate-home.mjs --test test/ledger-mutate.test.mjs`：10/10 绿，3/3 次（⑦b 565.1 / 405.9 / 245.6 ms —— 其中 565 ms 那一次在旧断言下就是红）。
- 单文件 `--test-isolation=none`：10/10 绿，3/3 次（⑦b 195.3 / 156.8 / 133.4 ms）。
- 对照（既有状态，不是本单引入）：`--test-isolation=none` **全量**在主干预备代码上 764/764 全红（首条 `MARKS_READ_FAILED ... EISDIR: illegal operation on a directory, read`），本单代码上同样全红。该模式不在 `npm test`/合并闸路径上，另开单。
- `node scripts/self-check-constraints.mjs` → `PASS`。
- 生产 `~/.dsh/coordinate/marks.json` 全程未被测试改动：sha256 前后同为 `ED1A5FB58894D1F0A5CB8BFAA88898C21C867278DFAA5F81A21D4591462585EE`（1977 字节）。

## 遗留

- `--test-isolation=none` 全量全红属既有状态（主干同样红），本单不碰；要修另开单（先说清是 env/夹具串进程的问题，还是确有一个文件在该模式下必炸）。
- 注入面只开了异步路径的 `sleep`。若将来有同步调用方也需要这种判据，再补 `sleepSync`（现在没有调用方，YAGNI）。
- ⑦b 的外层 `mkdirCalls === 2` 仍是「抢了几次」的判据，与耗时无关，保留；它挡的是「一次 EEXIST 就放弃/直接报写故障」。
