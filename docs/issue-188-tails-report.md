# #188 收尾报告：`#182` 审校遗留四条尾巴

> 行号按 **main `aa3f28b`**（2026-12-11 由 `git rev-parse --short main` 当场取，逐处 `git grep -n` / `git show main:<file>` 核过函数名与句子）重取。本文件原先按副本 `issue-188` 工作区 `0706f22` 取，整篇换树后**不再混用两棵树的行号**；跨 commit 仍会漂，核现状一律按符号名重 grep。
> 基线 `486992c merge issue-224`（#188 当时的合并目标，保留作历史）。

## 结论

四条尾巴全部收口。代码只动了一处（尾巴 3，`lib/studio-dispatch-send.js:208-214`、`:234`）；尾巴 2 在基线里本来就是对的
（`lib/studio-writer.js:208` 写回 `childId: before.previous`），缺的是**钉住它的用例**，本次补上并用反证证明它真的在钉；
尾巴 1 的差异口径与尾巴 4 的未收口清单落进文档。`npm test 727/727` 绿，判据引擎 `VERDICT: PASS`。

## 改了什么

| # | 位置 | 改法 |
| --- | --- | --- |
| 尾巴 3 | `lib/studio-dispatch-send.js:208`、`:234` | 领取条件去掉 `&& ledgerRow`：`:234` 的 `claimWriter` 对 worker 无条件走；没台账行的新单先 `upsertIssue(dir, { id, status: 'READY' })` 立行（`:208-214`），再走同一个 `claimWriter`。「领位在起会话之前」从此无条件。`:166` 的 `ledgerRow` 只服务元角色分支（`:159` 早 return），不受影响。 |
| 尾巴 2 | `test/writer-slot.test.mjs:448`（`#188-1`） | 起会话真失败（`ex.start` 抛异常、`ex.liveness` 恒 `dead`）后，断言老写者原样退回：`row.childId===老会话`、`status==='RUNNING'`、`rebind` 为 null、老会话登记还在、新会话无登记无墓碑、`settledRows` 不变，并且工具闸实测老写者写副本不被拒。 |
| 尾巴 3 | `test/writer-slot.test.mjs:495`（`#188-2`） | 自建 mkdtemp 仓库、**不调 `prepareIssue`**（台账里根本没这一行），断言 `ex.start` 被调用那一刻 `markOf(childId).label==='issue:1882'`（领位确实在起会话之前），且结算后台账与登记指向同一个人。 |
| 尾巴 1 | `docs/collaboration.md:158` | 写清「自动派单判不出死活敢强换绑、`set` 却拒」的理由：`set` 拒是因为单会永久派不出去；自动入口留 `rebind.forced`+`operator`+探活原话，且老写者被 `MARK_SETTLED`/`WRITER_SLOT_TAKEN` 挡住，仍然恰好一个写者。 |
| 尾巴 2 | `docs/collaboration.md:164` | `START_FAILED` 回滚后的不变量：台账与登记必须指向同一个人。 |
| 尾巴 3 | `docs/collaboration.md:169` | 「首次派单没有台账行也照样领位」。 |
| 尾巴 4 | `docs/atomic-write-inventory.md:54`（`## 已知残余`，清单在 `:62-66`） | `rules.json` 单写入口的字面范围没覆盖全部 `.coordinate/**` JSON：逐条列 `lib/studio-projects.js:53`、`lib/studio-memory-events.js:97`（追加写；同文件 `:213`、`:225` 也是追加，`:77` 的压缩重写走原子原语）、`lib/open-items-store.js:125`、`lib/studio-store.js:704`/`:714`（经 `:107` 的 `writeAtomic`）、`lib/studio-live.js:114`，并写明本次不动的理由（各自有属主与事务边界，收口要单独立单）。 |
| 碎片 | `changelog.d/188.md` | 一行根因 + 5 条明细。 |
| 行号 | `docs/issue-220-copy-rebuild.md:21`、`:24`；`docs/plugin-reload-2026-12-09.md:44`；`docs/issue-187-review-sandbox-facts.md:26`、`:28`、`:116` | 本单的插入使被引文件位移，同单重取（现按 main `aa3f28b`）：`lib/studio-dispatch-send.js:294`（`cleanupWorkspace(..., keepBranch: true)`）、`:323`（`SPAWN_FAILED`）、`:339`（`reviewSandbox` 只在 `wantRole === 'reviewer'` 分支写）；`docs/collaboration.md:222`（`reviewUnverified` 是 sha 字符串数组，塞对象会让面板按数组展开时 `TypeError`）、`:205`、`:206`（`REVIEW_PARTIAL` / `REVIEW_NO_COVERAGE` 两行）。`plugin-reload` 那句还把 `roleName === 'reviewer'` 更正成 `wantRole === 'reviewer'`（原文抄错变量名）。`issue-187` 的 `:116` 指「`n=0` 一律被 `REVIEW_PARTIAL` 拒」那句；它的原值 106 是 `0706f22` 树上的位置，本次按 main 重取，该句内联引的 `docs/collaboration.md` 旧值 `204` 也已同步改成 `:205`。 |

## 反证（各红一次，已用 `git checkout --` 还原）

| 反证 | 动作 | 结果 |
| --- | --- | --- |
| 尾巴 1 | 删掉 `lib/studio-dispatch-send.js:238-240` 的降级分支（`CHILD_LIVENESS_UNKNOWN` 时 `claimWriter({ force: true, operator: 'auto:unknown', reason })` 再领一次） | `#182-5` 与 `#188-1` 同时红（10 pass / 2 fail） |
| 尾巴 2 | `lib/studio-writer.js:208` 的 `const patch = { id, childId: before.previous };` 改成 `const patch = { id };` | `#188-1` 红（11 pass / 1 fail）—— 用例真的在看回滚后的归属 |
| 尾巴 3 | `lib/studio-dispatch-send.js:208` 恢复 `&& ledgerRow` | `#188-2` 红（11 pass / 1 fail） |

## 验证

- `node --test test/writer-slot.test.mjs`：12/12 pass（含 `#188-1`、`#188-2`）。
- `npm test`：`tests 727 / pass 727 / fail 0`，exit 0（145s；首段含 `scripts/self-check-constraints.mjs`）。
  跑测试前备份了生产 `~/.dsh/coordinate/marks.json`，跑完 SHA256 与备份一致（`test/helpers/coordinate-home.mjs` 已把 `DSH_COORDINATE_DIR` 指到临时目录）。
- 判据引擎：`code_constraints check` 对副本跑，`scope=lib/**,test/**,docs/**,changelog.d/**` → `VERDICT: PASS`。
- 两条新用例都在**合并闸测试闸**里真跑（`node --test` 全量里就有，不是只在受限会话里验证过）。

## 偏离施工单

- **偏离第 1 步（尾巴 1）**：施工单说「补用例 + 文档」，本次只补文档。理由：`#182-5` 已经在钉这条行为（反证表第一行就是把它打红），再写一条同义用例是重复；口径差异本身是文档缺失，不是行为缺失。
- **偏离第 3 步（文档位置）**：尾巴 4 的未收口清单写进 `docs/atomic-write-inventory.md:54` 的「已知残余」，没有写进 `docs/collaboration.md`。理由：那份文件本身就是写点台账，清单放这里才和 23 个调用点、8 处裸 rename 在同一张表上。
- **新增（施工单外）**：`test/writer-slot.test.mjs:499-503` 的 git 命令改成 `cwd` 传目录、命令串里不拼路径。原因：判据闸 `shell-template-injection` 命中我新写的 `git -C "${dir}" ${cmd}`（基线里同款写法不受影响，因为判据只看本次 diff 的新增行）。修完 `VERDICT: PASS`。
- **新增（施工单外）**：三个 docs 的 `:行号` 同单重取，见上表最后一行 —— 工作区规则要求「引用被改文件的 `:行号` 必须同单重取」。

## 未收口 / 观察

- 判据引擎报两条 `#217 归因表对账` 提示：宿主进程的 `CODE_KIND`/`BLAME_TABLE` 缺 `REVIEW_NO_COVERAGE`（被扫树里有）。
  这是**运行中的插件进程是旧代码**（宿主无热重载），不是本单改坏，也不是判据 FAIL（`VERDICT: PASS` 不变）。重启宿主后应消失。
- `rules.json` 单写入口仍不覆盖上表尾巴 4 列的六个写点，按「不做什么」留单独立（条目已落 `docs/atomic-write-inventory.md:54` 起的「已知残余」）。
- `lib/studio-tool-gate.js:211`（`writerSlot`）/`:278-291`（副本与草稿的写域判定）未动（按施工单）。
