# 插件版本与重启复测（2026-12-09）

**一句话**：今天合并进主干的修复，在当前运行的 DSH 进程里是**死代码**。要生效必须完全退出 DSH 再打开，重启后按下面的清单复测。

## 证据

| 事实 | 值 | 来源 |
| --- | --- | --- |
| 宿主主进程启动 | `DeepSeek Harness.exe` PID 40864 `2026-12-08 11:08:53` | `Get-Process` |
| `REVIEW_PARTIAL` 引进 | `7883a66` `2026-12-08T17:10:16+08:00` merge issue-173 | `git log -S` |
| `REVIEW_PARTIAL` **实际拦过一次** | `2026-12-09 12:28` `code_merge id=178` 被拒，措辞逐字来自 7883a66 | 实测回执 |
| `reviewBindSha` / `reviewSandbox` 同对象写入 | `lib/studio-dispatch-send.js` 同一对象字面量 | #176 |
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

`link:` 指向仓库工作树本体（`~/.dsh/profiles/desktop/.code-studio` 是个空目录，不是加载路径）。所以：

- **重启加载的是工作树现状，不是 HEAD** —— 有未提交改动，进内存的就是「HEAD + 半成品」；
- 没有「重新安装 / 快照」这层，重启即生效，但也意味着没有中间缓冲。

**重启前必须** `git -C <repo> status --porcelain` 为空（今天实测 `837988c` 干净）。不空就先停下问人，别带着半成品重启。

## 重启后复测清单（按顺序，全部只读优先）

1. **`reviewSandbox` 是否落账**（决定性）：派一单审校 → 结算后读 `issue.reviewSandbox`。
   - 出现 `null` **或** `{mode, spawnBlocked, at}` 都算「写侧跑到了」；出现不了才是真缺陷。
   - 顺带核 `review.sandbox` 是否被 `lib/studio-review-parse.js:102` 的 `typeof` 守卫吞掉。
2. **`#178` 行为**：`code_op set id=<READY 单> childId=<会话>` → 台账状态应转 RUNNING（旧代码保持 READY）。
3. **`#174` REUSE 双出口**：派一单到已有副本的 issue → 回执应报复用三态之一，而不是「新建」。
4. **`#177` 文案**：`CHILD_LIVENESS_UNKNOWN` 的回执应列出 `classify()` 的真实分支。
5. **测试基线**：`npm test` 应 ≥ 493（主目录），并核对 `C:\Users\White\.dsh\coordinate\marks.json` 未被测试改写（#147 未修）。
6. 复测通过后再决定 `#187`：只留两小块（`:102` 静默丢键、legacy 代际按 `review.at` 不按 `createdAt`），其余「事实改从宿主读」在复测证伪前不立项。

## 教训

**「跑过测试」≠「跑过新代码」。** 合并闸/审校都在跑 `node`/`npm test` 读盘上的新代码，而运行时用的是内存里的旧模块 —— 两者可以同时为真。任何「修复已验证」的结论都必须回答一个问题：**这份代码现在在哪个进程里执行？**
