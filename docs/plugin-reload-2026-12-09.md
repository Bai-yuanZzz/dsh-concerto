# 插件版本与重启复测（2026-12-09）

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。

**一句话**：今天合并进主干的修复，在当前运行的 DSH 进程里是**死代码**。要生效必须完全退出 DSH 再打开，重启后按下面的清单复测。

## 证据

| 事实 | 值 | 来源 |
| --- | --- | --- |
| 宿主主进程启动 | `DeepSeek Harness.exe` PID 40864 `2026-12-08 11:08:53` | `Get-Process` |
| `REVIEW_PARTIAL` 引进 | `7883a66` `2026-12-08T17:10:16+08:00` merge issue-173 | `git log -S` |
| `REVIEW_PARTIAL` **实际拦过一次** | `2026-12-09 12:28` `code_merge id=178` 被拒，措辞逐字来自 7883a66 | 实测回执 |
| `reviewBindSha` / `reviewSandbox` 同对象写入 | `lib/concerto-dispatch-send.js` 同一对象字面量 | #176 |
| 台账计数（184 单） | `reviewBindSha=87`、`reviewSandbox=0`、有 reviewer 派单记录 142、有 review 157 | `JSON.parse` 逐单统计 |

## 结论

- 「宿主 11:08 启动 ⇒ 今天合并的代码都没跑过」**不成立**：`REVIEW_PARTIAL` 是 17:10 之后才有的，而它今天真拦了单子。插件不是随宿主启动一次性 require 的。
- 活代码版本被夹在 **`7883a66`（12-08 17:10，#173）与 `adff537`（12-09 10:52，#176）之间**：`REVIEW_PARTIAL` 存在、`reviewSandbox` 为 0。若活代码含 #176，同对象里的 `reviewBindSha` 与 `reviewSandbox` 不可能 87 : 0。
- 因此 **#176 之后合并的每一单（含 #174 / #177 / #178）目前都是盘上的死代码**；今天为它们做的验证只证明「代码自洽」，不证明「运行行为改了」。
- 边界无法再精确：真正的边界是「本会话插件实例建立时刻」，从外部只能夹到那 3.5 小时区间。

## 重启前

- **重启会杀掉在飞子会话**：台账停在 RUNNING、副本改动留在原地、结算报告丢失。所以必须等 `#182` 结算后再重启（用户已确认此顺序）。
- 重启后按 `#182` 的 rebind 流程收拾任何停在 RUNNING 的单。

## 重启前置条件：工作树必须是干净的

插件不是安装副本，profile 的 `C:\Users\White\.dsh\profiles\desktop\package.json` 里是：

```json
"dsh-agent-team-autonomy": "link:C:/Users/White/source/repos/dsh-agent-team-autonomy"
```

`link:` 指向仓库工作树本体（`~/.dsh/profiles/desktop/.concerto` 是个空目录，不是加载路径）。所以：

- **重启加载的是工作树现状，不是 HEAD** —— 有未提交改动，进内存的就是「HEAD + 半成品」；
- 没有「重新安装 / 快照」这层，重启即生效，但也意味着没有中间缓冲。

**重启前必须** `git -C <repo> status --porcelain` 为空（今天实测 `837988c` 干净）。不空就先停下问人，别带着半成品重启。

## 上界的逐事件证据（不要只看单号）

`reviewSandbox` 只在 `wantRole === 'reviewer'` 分支写（`lib/concerto-dispatch-send.js:352`，按 #250 重取的 main `98394ee`；#221 时引作 `:246`、#228 之后引作 `:332`、再后来引作 `:339`，三次都已漂），worker 派单在新代码上也永远没有这个键 —— 所以只有 **`#176` 落盘（`2026-12-09T02:52Z`）之后发生的 reviewer 派单**才有信息量：

| 单 | reviewer 派单（UTC） | 相对 02:52Z | `reviewSandbox` |
| --- | --- | --- | --- |
| #175 | 01:30 / 01:50 | 之前 | 不在（无信息量） |
| #177 | 02:49:58 | 早 3 分钟 | 不在（无信息量，边缘） |
| **#176** | **02:55:01 / 03:14:22** | **之后** | **不在** |
| **#174** | **03:02:20 / 03:17:56 / 03:52:52** | **之后** | **不在** |
| **#178** | **04:22:22** | **之后** | **不在** |

**6 次派单、3 张单，全部没有这个键。**（`hasOwnProperty` 判定，不按值判。）

### 错位最干净的一个样本

`#174` 的 reviewer 派单在 `2026-12-09T03:52:52Z`（本地 11:52），而它自己的修复 commit `57f4778`（`2026-12-09T11:51:16+08:00`）早 1 分钟落地。

也就是说：**审校在副本里读到了新代码，宿主内存里还是旧的**，而同一份新代码在 20 分钟后的 reviewer 派单里没有写出 `reviewSandbox`。这一枪把「磁盘新 ≠ 进程新」钉死在一个 60 秒的窗口里。

## 重启后复测清单（按顺序，全部只读优先）

1. **`reviewSandbox` 是否落账**（决定性）：派一单审校 → 结算后读 `issue.reviewSandbox`。
   - 出现 `null` **或** `{mode, spawnBlocked, at}` 都算「写侧跑到了」；出现不了才是真缺陷。
   - 顺带核 `review.sandbox` 是否被 `lib/concerto-review-parse.js:102` 的 `typeof` 守卫吞掉。
2. **`#178` 行为**：`code_op set id=<READY 单> childId=<会话>` → 台账状态应转 RUNNING（旧代码保持 READY）。
3. **`#174` REUSE 双出口**：派一单到已有副本的 issue → 回执应报复用三态之一，而不是「新建」。
   - **#224 起是四态**：多一个 `RESUMABLE`（会话没在跑、但没结算 = 被宿主重启/429 打断），回执措辞是「续跑原会话（上次被中断，未结算，串行追加）」+ `resume:{state,from,reason}`，不是「复用已有子会话」。用 `kill` 一单的会话再 `code_op dispatch id=` 复现。
4. **`#177` 文案**：`CHILD_LIVENESS_UNKNOWN` 的回执应列出 `classify()` 的真实分支。
5. **测试基线**：`npm test` 应 ≥ 493（主目录），并核对 `C:\Users\White\.dsh\coordinate\marks.json` 未被测试改写（#147 未修）。
6. 复测通过后再决定 `#187`：只留两小块（`:102` 静默丢键、legacy 代际按 `review.at` 不按 `createdAt`），其余「事实改从宿主读」在复测证伪前不立项。

## 复测结果（2026-12-09 13:47，重启后）

宿主重启（新主进程 PID 34992，创建 `12:58:45`；GUI 端口 62677 → 58498）。重启前磁盘 `ba17157`、`porcelain` CLEAN、`lib/concerto-writer.js` 不存在。

探针：`code_op dispatch id=182 role=reviewer` → `cs-182-mxfph4x7-1`。回执到手即读 `182.json`：

```json
"reviewBindSha": "dcab79e024f752fbe45628e5b29a90b0f6b4457a",
"reviewSandbox": { "mode": "workspace-write", "spawnBlocked": true, "at": "2026-12-09T05:47:37.233Z" },
"reviewerChildId": "cs-182-mxfph4x7-1"
```

`reviewSandbox.at` 与 `sessionLog` 最后一条 `reviewer @ 05:47:37.233Z` **同一毫秒**。

**结论：「活代码旧」成立并被证实。** 今天 6 次 reviewer 派单缺键，是因为跑的是 `adff537` 之前的代码 —— 不是丢字段、不是 `lib/concerto-review-parse.js:102` 吞键。`#187` 原第 1 段（「事实改从宿主读」）作废。

### 附带查清的两件事

1. **「可写且能起子进程」的档位不存在**（`lib/executor.js:256-258`）：

   ```js
   export function sandboxBlocksSpawn(mode) {
     return SANDBOX_MODES.includes(String(mode ?? '').trim());
   }
   ```

   `SANDBOX_MODES` = `read-only` | `workspace-write`，两档都返回 true —— 两档受限沙箱都拦 named pipes，Node `child_process` 默认 `stdio:'pipe'` 故 `node --test` 一律 EPERM。唯一能 spawn 的是 `danger-full-access`（等于取消沙箱）。所以 `mode=workspace-write` + `spawnBlocked=true` **不矛盾**，是查表的一致结果；错的是回执文案（`lib/tools-concerto-dispatch.js:199`「可写、能跑 demo」）。

2. **队列自愈**：`:348` 的 `if (!spawnBlocked) → REVIEW_PARTIAL` 不再命中；部分覆盖的 PASS 会走到 `:360-362` 设 `partialCoverage`，由测试闸（主 Agent 可写会话）补跑 `npm test`。「每单都得人工 `skipReview`」的常态随重启结束，无需改代码。

## 教训

**「跑过测试」≠「跑过新代码」。** 合并闸/审校都在跑 `node`/`npm test` 读盘上的新代码，而运行时用的是内存里的旧模块 —— 两者可以同时为真。任何「修复已验证」的结论都必须回答一个问题：**这份代码现在在哪个进程里执行？**
