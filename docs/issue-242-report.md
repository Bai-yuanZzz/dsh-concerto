# #242 行号类教训落成机器闸：`doc-line-ref-targets`

> 行号按 564995e51cf4d70eff0e094f948f3a9330ebe416 取（本单提交，正文的 lib 坐标按这棵树取）
>
> 后续位移（本报告坐标仍按上面这棵树，按它读是对的）：`#250` 在 `lib/constraint-doc-line-ref.js` 里加了 banner 文首区域判定（+14 行），HEAD 上同一批符号是 `countLines` 94→108、`lineRefs` 160→174、`checkDocLineRefTargets` 194→208、区间判定 255→269；`#250` 还让 `lib/constraint-defs-docs.js` 多一行，判据 id `doc-line-ref-targets` 195→196。`docBlobReader:73` 未动。

## 一、问题

近 5 次合并 FAIL 全是同一类：文档里写着 `lib/xxx.js` 第 242-246 行这种坐标（`path:line` 形态），但坐标指向的函数不在那儿 —— 有的指到别的函数，有的越过文件末尾（#239 的现场：`:164-172` 指向一个只有 171 行的文件）。

#235 的 `doc-line-ref-basis` 只解决了「有没有写基准树」，没解决「写了基准树，但行号在那棵树里根本不成立」。本单补第二句：**坐标必须能在 banner 声明的树里解析，且不越界。**

## 二、改了什么

### 1. 新判据 `doc-line-ref-targets`（FAIL 级）

- `lib/constraint-defs-docs.js:195` 定义判据，`lib/constraint-defs-docs.js:73` 的 `docBlobReader` 负责按 `<sha>:<path>` 现读（`git show`），并缓存每棵树每个路径的 blob。
- 解析器在 `lib/constraint-doc-line-ref.js:160` 的 `lineRefs`：认 `path:NNN`、`path#LNNN`、`path:NNN-NNN`，跳过前面紧挨 `/` 的 URL / 绝对路径引用。
- 判定在 `lib/constraint-doc-line-ref.js:194` 的 `checkDocLineRefTargets`，行数按文本行算（`lib/constraint-doc-line-ref.js:94` 的 `countLines`，末尾换行不多算一行，与 #239 现场口径一致）；区间判定在 `lib/constraint-doc-line-ref.js:255`（`to` 越界或 `from > to` 都算越界）。
- 裁决：文件在、行号在范围内 → PASS；文件读不到 → `doc-line-ref-unresolvable`；行号越界 → `doc-line-ref-out-of-range`；git 跑不动 → 整轮 UNKNOWN（判不了 ≠ 通过）。

### 2. 放宽 `doc-line-ref-basis` 的 banner 措辞

#239/#241 实测：副本改了被引用的文件时，**诚实的 banner 只能写本单自己那条分支的提交**（行号在 main 上根本不成立），而旧正则只认「按 main <sha> 取」—— 那等于逼人写假 banner。

现在「按」与 sha 之间允许限定词 `main` / `本单提交` / `本单改动后的树`（也可没有）。放宽的只是措辞：sha 仍要过祖先检查，且 `doc-line-ref-targets` 会拿它当真树核对每个引用，写错树立刻现形。

### 3. 其它同步

- `lib/constraint-defs.js:20`、`lib/concerto-constraints.js:5`、`lib/tools-introspect.js:121` 的「内置 N 条」文案从 21 改成 22（条数以 `BUILTIN.length` 为准）。
- `scripts/self-check-constraints.mjs:41` 加 `DOC_LINE_REF_TARGETS_ID`，自检里新增 9 条目标用例（含「banner 树指向祖先但没有该文件」「行号越界」「#LNNN 形态」「存档文档跳过」等）。
- `test/doc-line-ref-targets.test.mjs` 新增 10 条真 git 用例（`makeRepo` 在 base 里提交一个 50 行的 `lib/session-roles.js`；用例⑤把它在 head 长到 200 行，证明「按本单提交 / 按本单改动后的树」按 head 侧解析、而「按 main」在那条引用上判越界）。
- 文档：`docs/scheduling-architecture.md` 判据表补一行并改 basis 的行动说明；`docs/constraints.template.md`、`README.md`、`ARCHITECTURE.md` 的条数/清单同步；`changelog.d/242.md` 碎片一张（不追加 CHANGELOG.md）。

## 三、证据

- `node scripts/self-check-constraints.mjs` → PASS：`BUILTIN.length = 22`，条数漂移 0，15 条文档判据用例（6 basis + 9 target）逐条符合预期。
- `node --test test/doc-line-ref-targets.test.mjs test/doc-line-ref-basis.test.mjs` → 24/24 通过。
- `npm test`（`DSH_COORDINATE_DIR` 指向临时目录）→ **804 pass / 0 fail**。
- `code_constraints check dir=<副本>` → `VERDICT: PASS`。这条跑的是**主干已装的旧口径**：旧 `doc-line-ref-basis` 只认 `按 [main] <sha> 取`，所以 banner 写成 `按 564995e 取`（新旧正则都认）；新判据另用纯函数实测，改动的 6 份 .md 全部 `ok`。
- 报告落地后按「报告落地后的树」重跑一遍：`node scripts/self-check-constraints.mjs` → PASS；`node --test test/doc-line-ref-targets.test.mjs test/doc-line-ref-basis.test.mjs` → 24/24；`npm test` → **804 pass / 0 fail**（含本轮返工）。首版交付时这些证据是在报告落地**之前**跑的，漏掉了「报告自己被新闸判 unresolvable / 撞条数漂移」—— 审校指出，本轮已按落地后的树重跑。

## 四、偏离施工单（显式声明）

1. **偏离第 2 步的路径名**：施工单写「同步 `lib/tools.js`」，但该文件已在 #112 拆成 barrel + 职责模块，文案实际在 `lib/tools-introspect.js:121`，改的是它。
2. **超出施工单范围（声明理由）**：额外放宽了 `doc-line-ref-basis` 的 banner 措辞。这是新判据能落地的前提 —— 不放宽的话，凡是「本单改了被引用文件」的诚实文档都会被 basis 判 FAIL（#239/#241 已实测）。
3. **偏离第 4 步的取值方式**：施工单写「取基准用 `git show main:<path>`」；实现时 WORKTREE 侧改走 fs 读（`git show WORKTREE` 不可用），且 banner 树优先于 main —— 有 banner 就按 banner 树读，没有才按 head 侧。

## 五、哪一类错现在能被机器挡、哪一类仍然挡不住

**能挡：**

- 引用指向的文件在那棵树里根本不存在（改名、删文件后忘改引用）。
- 行号超出该文件行数（#239 的形状），含区间端越界与 `from > to` 反序。
- banner 树不是本仓提交 / 不是任何相关祖先（#235 那条继续管，且这里会同时报 unresolvable）。
- 「按本单提交 <sha> 取」写了 sha 但 sha 里的文件行数不够 —— 即：拿本单提交当挡箭牌、但行号仍是从旧树抄的。

**挡不住（需要人工/审校）：**

- 行号在范围内但**指向了错的那一行**（语义）：判据只数行数，不认「这一行是不是那段代码」。这是根本上限，靠审校抽样。
- banner 合法但过期：祖先检查通过、文件也没短到越界，但内容改了 —— 行号落在范围内却指错。
- 只扫**本次 diff 改动的 .md**：存量漂移（全仓 500+ 处）不点灯，否则闸变噪音。
- `.js` 注释里的 `path:line` 引用不归本判据管（只做 markdown）。
- 目标路径是目录或二进制时行数无意义（会按文本行数判，可能假红/漏判）。
- **示例占位路径**（不存在的文件名 + `:行号`，本单首版报告正是这样被自己挡住的）会被当成真引用判 unresolvable —— 口径选择是「不为示例开口子」（示例豁免等于给假引用发通行证）：写示例用 `path:NNN` 这种不带扩展名的占位即可，它不命中引用正则。这条口径记在 `docs/scheduling-architecture.md` 附录 A 该行的「已知上限」里。

## 六、审校返工（第一轮 FAIL 后）

按审校四条逐条修，改动只在文档，`lib/` 未动（所以 banner 树 `564995e` 仍成立）：

1. `docs/issue-242-report.md` 首行 banner：`按本单提交 <sha> 取` → `按 <sha> 取` —— 主干已装的旧正则只认 `按 [main] <sha> 取`，旧口径读不懂新措辞会判「没有 banner」。
2. 同报告第 7 行的示例占位 `lib/xxx.js` 第 242-246 行改成不带坐标的写法 —— 占位路径在 banner 树里不存在，会被新判据判 unresolvable。
3. 同报告里引用旧条数的句子（`内置` + 21 + `条` 那种写法）改成「从 21 改成 22」—— 自检第 2 项扫全仓 .md 的同形状文案，报告自己撞漂移。
4. `docs/scheduling-architecture.md` 附录 A 的 `doc-line-ref-targets` 行从 6 个单元格改回 4 列（已知上限/来历并进判据格，动作格补回真实动作），并写明示例占位口径。
