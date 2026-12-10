# #237 结算报告：doc-line-ref-basis 误伤（banner 容忍度与比对基准）

分支 issue-237，commit `433c00d`。付审前状态：工作树 clean，全量测试 767/0。

## 症状（#229 现场）

#229 在副本里用 `code_op constraints check` 自查，8 篇文档被 doc-line-ref-basis 判 9 条 FAIL，
而它们都写了「行号按 main <sha> 取」。三条独立误伤：

1. **写对了却判红**：banner 写成 `` `行号基准：按 main `4aba7a9` 取` `` 时，`按` 与 sha 之间隔了反引号，
   旧正则 `按 (?:main )?([0-9a-f]{7,40}) 取` 不容忍，等于「照抄推荐文案反而失败」。
2. **修饰词判红**：`> 行号按 **main `4aba7a9`（merge #234）**`——sha 后紧跟中文，旧正则要求 ` 取` 紧跟。
3. **合并前后结论翻转**：闸用 merge-base 判，与 main 并轨的那一刻起 merge-base == main，
   于是副本里所有「按 main 取」的 banner 全部判红；合进 main 后又变绿。同一棵树，两个答案。

附带两处机制缺陷：banner 只在**文首 12 行**认（写在文档中段等于没写，而失败文案却教人「写 banner」）；
取不到 merge-base 时 `!base` 分支先于 `!hit` 判红，UNKNOWN 表达不可达（死代码）。

## 根因

判据把「坐标系声明」当成「就是 merge-base 这一个值」：既要求 banner 出现，又要求写入值与闸内当时的
merge-base 逐字相等。而文档是一次写下、长期复用的产物，交接坐标系本来就该固定成某个已知提交，
不是「闸跑那一刻的对比点」。

## 改动

- `lib/constraint-doc-line-ref.js`
  - `BANNER` 改为**声明行**定位：行上带「行号」二字，或整行属于引用块（行首 `>`）；`按` 与 sha 之间
    容忍 `*bold*`/`` `code` ``，`main` 可省，sha 后不再强制紧跟 ` 取`；全文任意位置都算，
    `[^\n]{0,64}` 只延伸到该行尾。
  - 证据新增 `bannerSha` / `bannerLine`，`ok` 文案改成「文档 X：banner 声明按 <sha> 取，该提交是当前 head 的祖先」。
  - 存档文档：有 banner，或正文写明「存档 / 当时那棵树 / 历史快照」，即整篇通过，不比对 sha
    （带 banner 的存档仍校验祖先）。`isArchivedDoc` 导出给用例。
  - changelog.d/* 的 `Files:` 行不再豁免（它一样是带行号的坐标系）。
- `lib/constraint-defs-docs.js`
  - 判定改为 `git merge-base --is-ancestor <sha> HEAD`：exit 0 通过；exit 1 / 128 判 FAIL 并写证据
    （banner sha、banner 行、当前基线、原因）；`ancestorOf` 只在 spawn 层面失败（`typeof error?.status !== 'number'`）时返回 null。
  - 取不到 merge-base（单分支/浅克隆/orphan 分支）→ 整轮 UNKNOWN（`ctx.unknown`），删掉不可达的 `!base` 判红分支。
- `test/doc-line-ref-basis.test.mjs`：11 条，覆盖反引号 banner、中段 banner、引用块外叙述不认、
  changelog 碎片、存档豁免、未并入提交的提交 sha、`0000000`、真实 8 篇原文三种写法、`12:30` 不误判、
  orphan → UNKNOWN，以及一条**反证**（把 BANNER 换回不容忍反引号的严格版，① 必须变红）。
- `scripts/self-check-constraints.mjs`：第 4 项从 3 条示例改成 4 条（含反引号 banner + 未并入提交），
  段标题改为「banner sha 必须是 head 的祖先」，失败提示改为「banner 声明/祖先判定被改坏了」。
- `docs/scheduling-architecture.md` 附录 A 的 `doc-line-ref-basis` 行：口径重写（声明行、祖先判、存档、
  UNKNOWN、已知上限），打回文案改为「在引用块行写『行号按 main <sha> 取』…一份文档只按一棵树取」。
- `changelog.d/237.md` 新增。

## 验证

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 单元 | `node --test test/doc-line-ref-basis.test.mjs` | 11 pass / 0 fail |
| 自检 | `node scripts/self-check-constraints.mjs` | PASS；BUILTIN 21 条一致；7 处 gate: safe；第 4 项 4 例符合期望 |
| 全量 | `npm test`（`DSH_COORDINATE_DIR` 指向临时目录） | 767 pass / 0 fail，124s |
| 本单自查 | `checkDiff(副本, scope=lib/test/docs/changelog.d/scripts/README.md)` | PASS |
| 真仓库 banner | `git merge-base --is-ancestor 9dd8cdc HEAD` | exit 0 |

#229 副本实测（判据本身的有效性）：

- 改前：该副本 8 篇文档 9 条 FAIL。
- 改后按**合并闸口径**（默认 base = merge-base）跑 `checkDiff('../issue-229')`：**PASS，docHits=0**。
- 改后按 `base:'main'` 跑：FAIL 1 条，命中 `docs/scheduling-architecture.md` 的 banner —— 该文件不在
  #229 的 8 个文件里，是「base=main 时 main 领先于分支」的逆向 diff 差异（main 侧新内容里带了本单未改的 banner），
  与判据无关。

## 偏离声明

- **偏离验收步骤 3**：施工单验收写「在 #229 副本跑 `base=main` 期望 0」，实测 1（见上，命中文件不在 #229 改动的 8 个里）。
  我采用的口径是合并闸真正执行的那个（默认 = merge-base），那个结果是 PASS/0；`base=main` 的失败行在此如实列出，
  不作为本单未达标的依据。
- 施工单写「删掉 `!base` 判红分支并补 UNKNOWN」，实现上 UNKNOWN 由 `checkDiff` 既有的 `unknown` 通道承载，
  判定引擎不再自己下红色结论；这是机制复用，不是新增开关。

## 已知上限（已写进 docs 与判据注释）

- banner 声明的提交只要是 head 的祖先就放行：文档写按 `v1.2` 取、而主干已前进十几次，仍会判过。
  这是「跨提交复用」的固有代价——要更紧就必须每次落盘即带 banner，而那样每次合并前又得全体改文档。

## 给审校的入口

```
node --test test/doc-line-ref-basis.test.mjs
node scripts/self-check-constraints.mjs
node --import ./test/helpers/coordinate-home.mjs --test test/*.test.mjs   # 全量，约 2 分钟
```

重点看：`BANNER` 正则能否被任意正文句子骗过（「行号」必须与该行同现）；`isArchivedDoc` 是否被滥用成逃逸口；
`ancestorOf` 的 spawn 失败与 exit 1 是否分得开。
