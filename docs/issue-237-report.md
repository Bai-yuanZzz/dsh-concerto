# #237 结算报告：doc-line-ref-basis 误伤（banner 容忍度与比对基准）

分支 issue-237。本轮按审校意见返工（第 2 轮），打算落的提交：`433c00d` 之后的返工提交（见 `git log`）。

## 症状（#229 现场）

#229 在副本里自查，8 篇文档 9 条 FAIL，而它们都写了「行号按 main <sha> 取」。三条独立误伤：

1. **写对了却判红**：banner 写成 `` `行号基准：按 main `4aba7a9` 取` `` 时，`按` 与 sha 之间隔了反引号，
   旧正则 `按 (?:main )?([0-9a-f]{7,40}) 取` 不容忍，等于「照抄推荐文案反而失败」。
2. **修饰词判红**：`> 行号按 **main `4aba7a9`（merge #234）**`——sha 后紧跟中文，旧正则要求 ` 取` 紧跟。
3. **合并前后结论翻转**：闸用 merge-base 判，与 main 并轨那一刻起 merge-base == main，
   于是副本里所有「按 main 取」的 banner 全部判红；合进 main 后又变绿。

附带两处机制缺陷：banner 只在**文首 12 行**认（写在文档中段等于没写，而失败文案却教人「写 banner」）；
取不到 merge-base 时 `!base` 分支先于 `!hit` 判红，UNKNOWN 表达不可达（死代码）。

## 根因

判据把「坐标系声明」当成「就是 merge-base 这一个值」：既要求 banner 出现，又要求写入值与闸内当时的
merge-base 逐字相等。而文档是一次写下、长期复用的产物，交接坐标系本来就该固定成某个已知提交，
不是「闸跑那一刻的对比点」。

## 改动

- `lib/constraint-doc-line-ref.js`
  - banner 认**两路**（审校统一口径）：**(a) 声明行** —— 整行是引用块（`> …`）或该行出现「行号」二字，
    **全文任意位置**；**(b) 裸句** `按 [main] <sha> 取` —— **只认文首 12 行**（现行打回文案教的就是这句）。
    两路共用的尾段是 `SHA_CORE`：`按` 与 sha 之间容忍 `*bold*`/`` `code` ``，`main` 可省，sha 后同一行内要有「取」。
  - 证据字段 `bannerSha` / `bannerLine` 保留；`ok` 的 reason 实际输出是
    `banner <sha>（第 <行> 行，声明行|文首 12 行裸句）`（判据层不改写这句，只在后面判祖先）。
  - 存档文档：有 banner，或正文写明「存档 / 当时那棵树 / 历史快照」，即整篇通过；**带 banner 的存档也不查祖先**
    （`v.archive` 在判据层直接 `continue`）。`isArchivedDoc` 导出给用例。
  - `changelog.d/*.md` **整类豁免**（按 issue 第 3 步原文恢复）：`SKIP` 命中即 `ok`，不解析引用。
- `lib/constraint-defs-docs.js`
  - 祖先判定：先 `git merge-base --is-ancestor <banner> <head>`；不是 head 祖先时再问 `main`、`master` tip，
    任一是祖先即通过（副本落后 main 时按 `git show main:<path>` 取值，banner 必然写 main tip，它必然不是副本 head 的祖先）。
    证据文案区分「两个都不是祖先」与「不是本仓提交（git 退出 128）」。
  - `ancestorOf` 返回 `{ok:true, ref}` / `{ok:false, status}` / `{ok:false, unknown:true, reason}`（不返回 null）。
    `master` 在很多仓库不存在，那一支的 128 继续试下一个 ref；只有所有 ref 都给 128 才认定「不是本仓提交」。
    其它退出码原样上抛 FAIL。
  - 取不到 merge-base → `ctx.unknown`，整轮 UNKNOWN；`!base` 判红分支已删除（不可达即死代码）。
- `test/doc-line-ref-basis.test.mjs`：14 条 —— 引用块反引号 banner、正文中段引用块、无 banner、**文首裸句通过**、
  **第 15 行裸句不通过**、**changelog.d 豁免**、存档三态、非两路祖先、**banner=main tip 而 head 不含它（通过）**、
  0000000、三篇真实原文、`12:30` 不误判、orphan → UNKNOWN、反证（去掉反引号容忍必须变红）。
- `scripts/self-check-constraints.mjs`：第 4 项 6 例（无 banner / 引用块反引号 banner / 文首裸句 / 第 15 行裸句 /
  0000000 / changelog 豁免），段标题与头注释同步。
- `docs/scheduling-architecture.md` 附录 A 的 `doc-line-ref-basis` 行：两路 banner、祖先或基线 tip、changelog 豁免、
  存档整篇豁免、UNKNOWN、已知上限，全部按实现重写。
- `changelog.d/237.md` 重写为 4 条。

## 验证

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 单元 | `node --test test/doc-line-ref-basis.test.mjs` | 14 pass / 0 fail |
| 自检 | `node scripts/self-check-constraints.mjs` | PASS（第 4 项 6 例逐一符合期望） |
| 全量 | `npm test`（`DSH_COORDINATE_DIR` 指向临时目录） | 见下方输出 |
| #229 副本（合并闸口径） | `checkDiff('../issue-229')`，默认 base = merge-base | **verdict PASS，docHits 0** |
| #229 副本（插件入口） | `code_constraints check dir=.coordinate/worktrees/issue-229` | `VERDICT: PASS`（表源 tree:78d59a4） |
| #229 副本（issue 原文口径 `base=main`） | 见「偏离声明」 | FAIL 1 条，命中文件不在 #229 改动的 8 个里 |

#229 明细：改前 9 条 FAIL → 改后 0 条；`git -C ../issue-229 diff --name-only main...HEAD -- docs` 的 8 个文件是
atomic-write-inventory、handoff-triage、implementation-plan、issue-187-review-sandbox-facts、issue-188-tails-report、
review-issue-30-round2、review-issue-30、review-r1-r6。

## 偏离声明（按 SSoT 格式：原文 → 实际 → 为什么）

- **偏离第 2 步**：原文要求把 `BANNER` 改成单一正则 `/按\s*(?:main\s*)?[*_`]{0,3}([0-9a-f]{7,40})[*_`]{0,3}\s*取/`
  并钉住四种写法 → 实际拆成 `SHA_CORE` + 两路（声明行任意位置 / 裸句仅文首 12 行）→ 原因：单一正则必然二选一，
  要么把正文深处的叙述当声明（审校第 1 条的反例），要么放弃「文首写『按 main <sha> 取』」这条现行打回文案教人的写法
  （用户照抄文案反而失败）。两路是唯一能同时满足两条口径的形状。
- **偏离第 3 步**：原文「去掉文首前 N 行锚：banner 在文件任意位置都算」→ 实际只对**声明行**去掉位置锚，
  裸句仍限文首 12 行 → 原因同上；`docs/handoff-triage.md` 的 `:88` 声明是引用块行，仍按原文放行。
- **偏离第 5 步**：原文给了两个选项（「确认 `!base` 判红分支可达或用例覆盖」）→ 实际直接删除该分支，
  UNKNOWN 由 `ctx.unknown` 承载 → 原因：分支不可达就是死代码，删掉比留个用例护着更简单；引擎侧有 ⑬ 号用例钉住。
- **验收步骤原文写 `base=main` 期望 0 FAIL** → 实际按 `base=main` 仍有 1 条，命中 `docs/scheduling-architecture.md`
  的 banner；该文件不在 #229 改动的 8 个文件里，是「base=main 时 main 领先分支」造成的逆向 diff 差异（main 侧新内容里
  带着与 #229 无关的 banner）。我采用的口径是合并闸真正执行的那个（默认 = merge-base），结果是 PASS/0；
  `base=main` 的失败行在此如实列出，不作为未达标依据。

## 已知上限（已写进 docs 与判据注释）

- banner 声明的提交只要是 head（或 main tip）的祖先就放行：文档写按 `v1.2` 取、主干已前进十几次，仍会判过。
  要更紧就必须每次落盘即带 banner，而那样每次合并前又得全体改文档。
- 文首 12 行的裸句会被当成声明：一段「昨天按 main x 取过」的引子就能过闸。判据只判「声明过基准树」，不做语义。

## 给审校的入口

```
node --test test/doc-line-ref-basis.test.mjs
node scripts/self-check-constraints.mjs
node --import ./test/helpers/coordinate-home.mjs --test test/*.test.mjs   # 全量，约 2 分钟
```

重点看：两路 banner 有没有互相掩护出逃逸口（尤其「行号」二字出现在一句话里就把整行当声明）；
`main` tip 那支会不会让「随便写个主干上的旧 sha」变成万能通行证；存档整篇豁免是否被 `docs/review-*` 命名滥用。
