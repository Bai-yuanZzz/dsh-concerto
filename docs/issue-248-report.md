# #248 报告：⑥⑦ 锁用例改按「退避注入计数」判，不再用挂钟耗时

> 行号按本单提交 `d2445ff` 取（#248 的代码提交只改 `test/ledger-mutate.test.mjs`；本报告与 `changelog.d/248.md` 不改被引用的文件）。

## 问题

`#245`（合并 `fdf629e2`）只修了 ⑦b。同一份文件里 ⑥/⑦ 还留着两条 `Date.now() - started < 1000`（旧树 `main` `2a04cea` 的 :241 / :274），审校在 `#245` 二审就点名过。`#181` 的交付在全量 `npm test` 里出现过 `517/518`（唯一红 `ledger-mutate:56`），`#243` 合并时同类断言也让测试闸整轮重跑：一旦偶发红，成本落在每次合并上。

## 根源 vs 表面

- **表面**：`< 1000` 这个墙钟阈值在全量并发下偶发红，看起来是阈值太紧。
- **根源**：用墙钟去测一个**已经被注入点抽象掉的等待**。⑥/⑦ 要钉的是「非 EEXIST 真写故障不进重试循环、一次退避都不该被请求」；`Date.now() - started` 测的却是整条写入链总耗时，里面混着 `mkdtemp`、布局迁移、锁内重读、原子写、目录枚举。全量跑时进程被调度饿住，这些步骤各自被拉长，断言就随负载红绿，而「退避有没有被请求」一次都没变。
- 注入链路现成：`lib/concerto-store.js:685` 的 `mutateLedger(repoRoot, fn, opts = {})` 在 `lib/concerto-store.js:751` 把 `opts.sleep` 透传给 `lib/concerto-store.js:656` 的 `withLedgerLock`，再到 `lib/fs-lock.js:225` 的 `withFileLock`；`lib/fs-lock.js:200` 选注入实现，`lib/fs-lock.js:208` 的 `if (taken === WAIT) await backoff(RETRY_MS);` 是异步抢锁路径唯一的退避请求点。`lib/fs-lock.js:123` 对非 EEXIST 直接 `throw markLockError(...)`，根本进不到循环，所以「计数为 0」与机器忙不忙彻底无关。

## 做法

1. `test/ledger-mutate.test.mjs:214` ⑥：`test/ledger-mutate.test.mjs:219` 与 `test/ledger-mutate.test.mjs:220` 建 `backoffs` 数组和计数退避，`test/ledger-mutate.test.mjs:234` 改调 `mutateLedger(repo, () => {}, { ids: [], sleep })`，`test/ledger-mutate.test.mjs:243` 断言 `backoffs.length === 0`（失败消息打印实际请求了哪些 ms）。删掉 `const started = Date.now()` 与 `assert.ok(Date.now() - started < 1000, ...)`。
2. ⑦ 同口径：`test/ledger-mutate.test.mjs:250`、`test/ledger-mutate.test.mjs:255` 与 `test/ledger-mutate.test.mjs:256`、`test/ledger-mutate.test.mjs:270`、`test/ledger-mutate.test.mjs:278`。
3. ⑦b 的既有注入口径不动（`test/ledger-mutate.test.mjs:291`、`test/ledger-mutate.test.mjs:321`）。现在 `test/ledger-mutate.test.mjs` 全文无 `Date.now()`、无 `< 1000`，`lib/` 一行未改：生产调用不传 `sleep`，默认仍是模块内 `sleep`，锁语义（预算双下限 / 超龄接管 / 释放只删自己的）没碰，阈值也没放宽。

### 偏离声明

- 无偏离：施工单第 1 步（两条挂钟断言改注入计数）、第 2 步（全量 3 轮 + 单文件 10 轮）、第 3 步（公开入口能否注入及 #245 天花板）全部照做；见下「公开入口与 #245 天花板」。

## 验证

### 1. 稳定性记账

- 全量 `npm test`（含 `node scripts/self-check-constraints.mjs`，不是裸 `node --test`）：**826/826 绿，3/3 轮**；`duration_ms` 分别 169696.0029 / 218785.0132 / 151662.992，`fail 0`，无失败用例名。
- 单文件 `node --import ./test/helpers/coordinate-home.mjs --test test/ledger-mutate.test.mjs`：**10/10 绿，10/10 轮**；`duration_ms` 13041.6592–14411.3682；⑥ 自身 53.9714–81.1225 ms、⑦ 54.9416–76.2498 ms。耗时仍随负载漂移，判据已与它脱钩。
- 日志在 `%TEMP%/issue-248-runs/` 的 `full-1..3.log`、`single-1..10.log`。
- 报告与碎片落地后**再跑一轮** `npm test`（`full-after-docs.log`）：826/826 绿、`duration_ms` 248598.5865、`fail 0` —— 避免「证据是在报告落地前跑的」（#242 审校教训）。

### 2. 反证（改一行，不整块删）

- 变异：把 `lib/fs-lock.js:203` 的 `for (;;) {` 一行改成 `for (;;) { await backoff(RETRY_MS);`（退避条件恒真，每轮先请求一次退避），单文件 exit=1，**3 红，全部由计数断言判红**：

```
AssertionError [ERR_ASSERTION]: 真写故障毫秒级定性，退避一次都不该被请求，实际请求了 [20]ms
AssertionError [ERR_ASSERTION]: 真写故障毫秒级定性，退避一次都不该被请求，实际请求了 [20]ms
AssertionError [ERR_ASSERTION]: 刚被释放时立刻重抢，退避一次都不该被请求，实际请求了 [20、20]ms
```

  依次为 ⑥ / ⑦ / ⑦b；前两条正是本单新增的 `test/ledger-mutate.test.mjs:243` 与 `test/ledger-mutate.test.mjs:278`。此时 `LEDGER_WRITE_FAILED`、`mkdirCalls === 1` 都还成立 —— **只有计数断言能挡住这次回归**。
- 反向再验：保持变异，把 `test/ledger-mutate.test.mjs:243` 的 `backoffs.length, 0` 改成 `backoffs.length, backoffs.length`（断言条件恒真）→ ⑥ 由红转绿，⑦ 与 ⑦b 仍红（8 pass / 2 fail）：证明计数条件就是那一行在起作用。
- 两次变异均已还原（`git checkout -- lib/fs-lock.js` + 单行 edit），收尾 `git status --short` 只有预期的测试改动；日志 `mutation-lib.log`、`mutation-tautology.log` 同目录。

### 3. 闸与生产状态

- `code_constraints action=check dir=<副本>` → `VERDICT: PASS`（表源 `tree:d2445ff811454d80bc77538486291da9a18aa6c6`；`changelog.d/248.md` 有 bullet、文档 banner 指向本单提交）。反证该闸确实扫了本次新增的报告：把 banner 的 sha 临时改成 `0000000` 后同命令 `VERDICT: FAIL`（`doc-line-ref-basis` 报「不是本仓的提交（git 退出 128）」+ 27 条 `doc-line-ref-targets` 无树可读），改回即 PASS。
- `git diff --check`、`node scripts/self-check-constraints.mjs` → PASS。
- 生产 `~/.dsh/coordinate/marks.json` 跑前备份到 `%TEMP%/marks-248-backup.json`，sha256 前后同为 `55E6683982970377DFB200F46BF5B7D023B55152DC2FD1F508DF6DE5DAB3CF7C`（1977 字节），测试未改动它。

## 公开入口与 #245 天花板

- **公开入口可注入，无需绕过**：`mutateLedger` → `withLedgerLock` → `withFileLock` → `acquireAsync`，`opts.sleep` 一路透传；`lib/fs-lock.js:223` 的 JSDoc 写明 `sleep` 只作用于异步路径。本单因此只改测试，没在报告里假装修了 lib。
- **天花板（#245 一并说明）**：注入只覆盖异步抢锁退避。`lib/fs-lock.js:190` 的 `if (taken === WAIT) sleepSync(RETRY_MS);`（同步路径）与 `lib/fs-lock.js:266` 的 `await sleep(retryMs);`（原子写遇到 Win32 共享冲突的重试）都绕过注入点直调模块内等待，计数看不见。⑥/⑦ 在 `lib/fs-lock.js:123` 直接上抛，本来就不经过这两处，所以「计数 0」的含义是**这条路径没请求退避**，不是「整条链没有任何等待」；要钉 190/266 得另开注入面，同步路径目前没有需要这种判据的调用方（YAGNI）。

## 遗留

- `--test-isolation=none` 全量全红属既有状态（`docs/issue-245-report.md` 验证 4 记过：主干同样红，首条 `MARKS_READ_FAILED ... EISDIR`），不在 `npm test`/合并闸路径，另开单。
- 注入面只有异步抢锁退避，同步路径与原子写重试仍绕过注入点，见上。
- 无其它遗留。

- [经验] 判「有没有等一轮」只看注入退避被请求几次，别用 `Date.now() - started < 阈值`：全量并发时那测的是机器忙不忙，代价是合并闸整轮重跑；反证要改成「退避条件恒真」一行并对应用例必红。@nongate:判据引擎不解析测试断言语义（只核文件存在与行号范围），这条靠用例自身的变异反证挡
