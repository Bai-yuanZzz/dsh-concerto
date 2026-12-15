# 状态表对账：`lib/concerto-state.js` 的两张镜像表（#268）

> 行号按 main `8d2203e` 取（#271 开工时的 `main` tip）。本单只动 `scripts/`、`test/`、`docs/`、
> `changelog.d/`，`lib/` 一个字节没改，所以上面这些 `path:line` 合并后仍然成立。
> 本单**只读体检**：不改 `lib/`、不改台账；发现的不一致只记录并让命令红（要改表另开单）。

## 1. 结论（四个现场，零 FAIL）

| 现场 | 规模 | 本轮结果 |
| --- | --- | --- |
| 写守卫差分 `transitionTo` × `applyIssuePatch` | 630 组（6 状态 × 3 行形态 × 5 开关 × 7 个 next） | 不一致 **0** |
| 合并闸差分 `deriveState` × `mergeWorkspace` | 7 条可达场景 | 不一致 **0** |
| 锚体检 `STATE_ROWS` 尾注 `path:line` | 41 行（带码 33 / 无码 8） | 命中 32，**锚失效/码不存在 0**，告警 4，无锚（不计）5 |
| 退出码 | — | `0`（任一现场 FAIL 则 `1`） |

锚体检的分母是**整张表 41 行**：33 行带码，照旧验「锚还指着这个码吗」；8 行 `code: null` 只验
「锚目标存在、行号合法」，没锚的记 `无锚（不计）`（无码行本来就没有可验的码，不判 FAIL）。

两张表都不是读源码「看着像」——**两侧真跑**：写守卫两侧吃同一组参数（`applyIssuePatch` 就地改快照，
每条用例一个新 `data`），闸侧真调 `mergeWorkspace`，git / 判据子进程用按命令作答的替身
（`test/git-double.mjs`，没备答案的命令抛错而不是静默成功），夹具落在 `mkdtemp` 出来的空目录里，跑完即删。

## 2. 怎么跑

```bash
node scripts/audit-state-table.mjs          # 四段人读报告；有 FAIL → exit 1
node scripts/audit-state-table.mjs --json   # 机器读（ok / 各段 total 与 mismatches）
node --import ./test/helpers/coordinate-home.mjs --test test/state-table-audit.test.mjs
```

`--json` 的骨架（本轮实跑，`ok:true`）：

```json
{ "ok": true,
  "write":   { "total": 630, "mismatches": [] },
  "gate":    { "total": 7,   "mismatches": [] },
  "anchors": { "total": 41, "withCode": 33, "withoutCode": 8,
               "failures": [], "warnings": [ … 4 条 … ], "noAnchorNotCounted": 5 } }
```

## 3. 写守卫差分（`transitionTo` vs 真 `applyIssuePatch`）

`transitionTo` 抄的是 `lib/concerto-store.js:583` / `:591` 两处 `return` 的 if 顺序（表里行序 = 闸序），
所以差分就用同一组参数喂两边：

- `record.status` × 6 个状态值；
- 台账行形态 3 种：普通行 / 带 `mergeCommit`（合并窗口）/ `closedReason:'abandoned'`；
- 开关 5 种：无 / `reopen:true` / `force:true` / `origin:'rollback'` / `source:'remote'`；
- `next` 7 个：不带 status + 6 个状态值。

比的是 `ok` 与 `code` 两个字段（被拒时 `code` 必须同一个字）。实跑：

```
枚举 630 组（6 状态 × 3 行形态 × 5 开关 × 7 个 next）：不一致 0。
```

**偏离第 1 步（显式声明）**：施工单把「带 `mergeCommit`」「`closedReason:'abandoned'`」与四个布尔开关
并列成「六开关」。实现里把它们拆成 **3 种行形态 × 5 个开关** 再相乘 —— 因为它们本来就写在**台账行**上、
不是 `opts`，混在一维枚举里会得到「带 mergeCommit 的同时 force:true」以外的组合缺失。拆开后是
6 × 3 × 5 × 7 = 630 组，**是施工单口径的超集**（一维六开关只有 6 × 6 × 7 = 252 组）。

这条枚举里有一处**够不到的半句**：`mayReopen` 内的 `opts?.source === 'remote'` 被前缀
`opts.reopen === true &&` 锁着，单个开关枚举走不到（实测：注掉它，630 组差异仍为 0）。
所以第 5 节的注入用例注的是**另一处** `source !== 'remote'`（`RUNNING → READY` 单调性那半句），
它在单开关下可达。这一条算「覆盖不到」而不算「没测」：那个分支结构在两侧逐字相同，
真要覆盖得再加 `reopen + source` 的组合开关，本单不做。

## 4. 合并闸差分（`deriveState` vs 真 `mergeWorkspace`）

7 条可达场景逐条对账，**表与闸零不一致**：`deriveState` 给出的 `blocker` 与 `mergeWorkspace`
撞同一事实时回的 `code` 是同一个字。

```
| 场景 | 表 state | 表答 | 闸答 | 一致 |
| --- | --- | --- | --- | --- |
| abandoned（中止单：只认 closedReason） | REVIEW | ISSUE_ABANDONED | ISSUE_ABANDONED | 一致 |
| ALREADY_MERGED（DONE + mergeCommit） | DONE | ALREADY_MERGED | ALREADY_MERGED | 一致 |
| REVIEW_REQUIRED（没有审校结论） | REVIEW | REVIEW_REQUIRED | REVIEW_REQUIRED | 一致 |
| REVIEW_REQUIRED（verdict=PENDING 这类非法值） | REVIEW | REVIEW_REQUIRED | REVIEW_REQUIRED | 一致 |
| REVIEW_PARTIAL（部分覆盖，spawnBlocked=false） | REVIEW | REVIEW_PARTIAL | REVIEW_PARTIAL | 一致 |
| 合并成立（部分覆盖 + spawnBlocked=true，交测试闸） | DONE | （不拒） | （不拒，合并成立） | 一致 |
| APPROVAL_REQUIRED（审校报告含高危行） | APPROVING | APPROVAL_REQUIRED | APPROVAL_REQUIRED | 一致 |

对账 7 条：一致 7，不一致 0。
```

五组判据各自的真闸锚点：

| 组 | 表里那一行 | 真闸 |
| --- | --- | --- |
| 中止单 | `lib/concerto-state.js:59` —— `when: { abandoned: true }`，**不看 status** | `lib/concerto-gates-merge.js:195` —— `closedReason.trim() === 'abandoned'` |
| ALREADY_MERGED | `lib/concerto-state.js:55` —— `status: 'DONE'` **且** `mergeCommit` | `lib/concerto-gates-merge.js:182` —— `landedCommit && status === 'DONE'` |
| 审校 PASS / 非 PASS | `lib/concerto-state.js:97` —— `review: (v) => v !== 'PASS'` | `lib/concerto-gates-merge.js:397` —— `review?.verdict !== 'PASS'`（落账 `:430`、`return` 在 `:431`） |
| `reviewPartial` × `spawnBlocked` | `lib/concerto-state.js:132` —— `reviewPartial: true, spawnBlocked: false` | `lib/concerto-gates-merge.js:891`（部分覆盖拒）/ `:900`（`spawnBlocked` 为真就交测试闸）/ `:864`（事实来源 `review.sandbox.spawnBlocked`） |
| `APPROVAL_REQUIRED` | `lib/concerto-state.js:115-117` —— `high` / `sensitive` / 已停 APPROVING，都要 `approve: false` | `lib/concerto-gates-merge.js:626`（`needsApproval`）→ `:631`（`approve !== true` 才拒），`code` 在 `:632` |

`spawnBlocked` 只从 `facts.review.sandbox.spawnBlocked` 读（`lib/concerto-state.js:173`），平级的
`facts.spawnBlocked` 不被认 —— 夹具多塞一层会得到「表说 REVIEW_PARTIAL、闸说合并成立」的假不一致，
这正是本单第一版调试时踩到的（不是表的错，是事实没喂全）。

## 5. 锚体检（`STATE_ROWS` 尾注 `path:line`）

表里每行注释标回被镜像函数的 `path:line`。这些锚是**手写的**，改一次被镜像的文件就会漂 ——
本仓栽过多次（#182、#190、#228）。体检把这层做成可跑的：纯文本解析表的每一行，抽出锚，
到现场 ±3 行 grep 该行的 `code` 字面量。

**分母是整张表 41 行**（33 行带码 + 8 行 `code: null`）。`code: null` 的行不验码，只验锚目标
（文件存在、行号不越界）；没锚的记 `无锚（不计）`，不判 FAIL。此前只抽 `code: '<大写码>'` 的行，
那 8 行整行跳过，`33 行零失效` 读起来像「整张表零失效」（#271）。

判定五档，只有前两档是 FAIL（`exit 1`）：

| 判定 | 含义 | 严重度 |
| --- | --- | --- |
| `锚失效` | 锚指向的文件不存在，或行号越界（`行号 > 文件行数`） | **FAIL** |
| `码不存在` | 该码在**整份 `lib/*.js`** 里都 grep 不到（改名/删了） | **FAIL** |
| `锚处无码` | 锚的 ±3 行内没有该码，但码还在附近（多半锚在谓词行，不是 `return` 那行） | 告警 |
| `无锚` | 带码行一个 `path:line` 都没有 —— 有码却指不回现场 | 告警 |
| `无锚（不计）` | `code: null` 的行也没锚 —— 没有可验的码，也没有可验的锚 | 不计 |

多锚行（如 `:891 / :900`）只要求**有一个**锚命中：同一行的不同锚常为不同事实取的，要求每个锚都含该码
会把 `:900`（判 `spawnBlocked`，本就不含码）误报。

裸 `:NNN` 的归属按**段落**取：表按真闸顺序分段（`// ---- 段落 ----`），段头里提到哪个 `lib/*.js`，
该段内的裸锚就是那个文件的；段头没提就回到默认的合并闸。为什么不按「最近一次提到 `lib/*.js`」：
行内的解释性注释常提到**别的**文件（如 `（lib/concerto-gate-policy.js:92）` 用来类比判据口径），
按「最近提到」会把整段锚算到错文件上，报出一串假模糊。

段落归属是**启发式**，猜错不该判成「码不存在」：归属文件里根本没有该码时，拿**同一个行号**去其余
`lib/*.js` 找，±3 行内有唯一现场就算命中（`detail` 会写明「裸锚按同一行号跨文件定位」）。行号只在
**同一个文件内**比较 —— 拿 A 文件的行号去 B 文件量距离是无意义的（#271：`lib/concerto-state.js:63`
的裸锚 `:580` 本意是 `lib/concerto-store.js:580` 的 `isRedoable`，却被归到 `lib/concerto-gates-merge.js:580`）。

本轮实测：

```
锚体检 41 行（带码 33，无码 8）：命中 32，锚失效/码不存在 0，告警（锚处无码/无锚）4，无锚（不计） 5。

| 行 | 码 | 判定 | 现场 |
| --- | --- | --- | --- |
| lib/concerto-state.js:70  | CHILD_TOMBSTONED  | 无锚     | 行上（含紧邻注释）没有 path:line 锚 |
| lib/concerto-state.js:97  | REVIEW_REQUIRED   | 锚处无码 | 最近 lib/concerto-gates-merge.js:430（距锚 33 行），本行锚都没指着 return 那行 |
| lib/concerto-state.js:115 | APPROVAL_REQUIRED | 锚处无码 | 最近 lib/concerto-gates-merge.js:632（距锚 6 行），本行锚都没指着 return 那行 |
| lib/concerto-state.js:117 | APPROVAL_REQUIRED | 锚处无码 | 锚文件里没有该码；码在 lib/concerto-gates-merge.js:596（该文件没有本行的锚） |

无锚（不计）：lib/concerto-state.js:78 / :82 / :85 / :141 / :144（都是 code: null 且没写锚）。
```

四条告警**都不是漂移**：`:97` 的锚 `:397` 指着判据（`review?.verdict !== 'PASS'`）而 `code` 在 `:430`；
`:115` 的锚 `:625-626` 指着 `needsApproval` 而 `code` 在 `:632`；`:117` 的锚落在 gate-policy
（那是判据口径的类比注释），`APPROVAL_REQUIRED` 字面量在 gates-merge `:596`（trace）、`:632`（落账）、
`:639`（`return` 分支）各一处，后两处是 approve 分支的现场；
`:70` 那行本来就没写锚。要改注释是另一张单的事 —— 本单只把它们摆出来，不擅自改 `lib/`。

## 6. 活证：这三块都会红

九条用例，三块各成对（`test/state-table-audit.test.mjs`，本轮 `pass 9 / fail 0`；后三条是分母/定位口径与锚解析的兜底）：

| 用例 | 注入什么 | 必须红在哪里 |
| --- | --- | --- |
| 写守卫零不一致 | — | 630 组零差异（副证：删枚举会先红在「规模变了」） |
| 写守卫不是自证 | 临时目录里把 `lib/concerto-state.js` 的 `String(opts?.source ?? '') !== 'remote'` 注成 `true` | `diffWriteGuard` 报差异，且分叉只出现在 `source:'remote'` 开关、必含 `RUNNING → READY` |
| 闸差分零不一致 | — | 7 条一致（副证：五组 `code` 缺一个就红） |
| 闸差分不是自证 | 注入「倒退的表」：中止单改回要求 `status === 'DONE'` | 恰好 1 条不一致，点名 `ISSUE_ABANDONED` |
| 锚体检零 FAIL（整张表） | — | 41 行全进分母、8 行无码行零 FAIL、`无锚（不计）` 只来自无码行 |
| 锚体检不是自证 | 一行锚改成 `lib/concerto-state.js` 的第 `9999` 行 | 报 `锚失效`，`detail` 含「9999 越界」 |
| 裸锚定位不是自证 | 一行带码 + 裸锚指向 `lib/concerto-store.js` 的现场行，段头故意不点名文件 | 判 `命中`，`detail` 点名 `lib/concerto-store.js:<行>`（旧写法会因拿 A 文件行号去 B 文件比距离而报 `码不存在`） |
| 分母口径 | — | `ok`、`total === STATE_ROWS.length`、`withCode + withoutCode === total`、`withoutCode === 8`、`noAnchorNotCounted` 与行计数一致 |
| 锚解析认裸锚 | — | `parseAnchors` 对同一行给出「带义锚 + 裸锚」两条，并标出哪条是裸的 |

注入全部发生在 `mkdtemp` 的临时副本里（`lib/concerto-state.js` 零 `import`，单文件搬过去就能跑），
真文件一个字节都没动：跑完 `git status` 只剩本单四个文件（三个改动 + 一枚 `changelog.d/271.md`）。

反向证据（写守卫那条为什么换个靶子）：第一版注入的是 `mayReopen` 里的 `opts?.source === 'remote'`，
跑出来 **零差异** ——

```
✖ 写守卫不是自证：注掉 transitionTo 里 source==='remote' 那半句必须报差异
  AssertionError [ERR_ASSERTION]: 注掉遥控权那半句之后仍报零差异 —— 差分没有真的在比两侧
```

因为那半句被 `opts.reopen === true &&` 锁着，单开关枚举够不到（见第 3 节）。换到单调性那半句立刻红。

## 7. 上限（本单没做的事）

- **闸差分只覆盖 7 条可达场景**。判据/审计/漂移/冲突这一段（`MERGE_BASE_UNKNOWN`、`USER_DRIFT`、
  `MERGE_CONFLICT`、`TEST_FAILED`…）要构造更重的现场，没做；表里那些行仍只有「抄源码」这一层证据。
- **锚体检只验「码在不在」，不验「锚指的是不是那件事」**。锚到相邻行、指向别的 `if` 都会算命中 ——
  机器能判的是「文件没挪没了」，判不了「注释读起来对不对」，那一步仍要人抽样。
- **裸锚的跨文件定位是启发式**：只在段落归属文件里没有该码时才启用，且要求同一个行号在别的 `lib/*.js`
  里 ±3 行内有**唯一**一处该码。归属其实错了、但行号恰好落在别的文件另一个同名码上时，仍会判命中 ——
  那已经超出「行号入参在同一文件内比较」能覆盖的范围，得靠段落归属本身修（改注释，另一张单）。
- **无码行只验锚目标，不验语义**：`code: null` 的 8 行体检能保证「锚指向的文件在、行号不越界」，保证不了
  「这段注释描述的机制还在」。它们是纯注释行，本来也没有码可比。
- **不改表、不改闸**：表里若有抄歪的行，这里只负责让它红，修哪边是另一张单的事。
- 三段都跑**当前工作树**的 `lib/`。主干再动被镜像的文件时，重跑一条命令即可复核，不需要改文档
  （真漂了就会红，红在哪一行由体检自己点名）。
