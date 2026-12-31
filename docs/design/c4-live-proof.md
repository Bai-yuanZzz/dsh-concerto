> 行号基准：按 main `20017b7` 取（本文为设计原文抄录）。

# C4. live-proof 复验：真机链路的最小可重复证据

基线：主干 `20017b7`（2026-12-30）。上游：A1（能力契约）、A4（hostOnly 面）、B2（rotate 可选链）、C1（charter）。
本文只做设计，不含实现。

## 0. 一句话

做**一个只读探针 + 一个核对器**，不做「脚本驱动派单」。原因是硬的：插件的写链在宿主进程内，外部进程拿不到凭据；
所以真机证据的正确切法是「主 Agent 在真会话里跑写链，脚本判据事实并落当期证据文件」——脚本只相信自己直读的文件与 git。

## 1. 问题复述（用实例）

- `#389` 的教训已经在仓里写过：回执把「只入队」报成「已唤醒」，本质是**拿调用返回值当事实**（`docs/mcp-a2a-design.md:72`）。
- 今天「真机还能不能跑」没有任何当期证据：CI 与单测全是模拟宿主（`test/helpers/coordinate-home.mjs` 把 `~/.dsh` 指向临时目录），
  而真机上的链条是「宿主 → 插件 op → git worktree → 真子会话结算 → 审校 → 合并闸」，每一环都可能因为宿主版本、端口、权限而断，断了没人知道。
- 上一次真机证据是 `#389` 那轮人工验证，只存在于对话里，没有文件、没有指纹、没法判过期。

## 2. 代码事实（决定「脚本能做什么」）

**插件有两张面，权限完全不同**
- 页面/只读面：`lib/concerto-web.js:14-16` 定义 `PAGE_PATH='/concerto/'`、`API_STATE='/concerto/api/state'`、`API_ACTION='/concerto/api/action'`；
  `lib/web-server-panel.js:99-110` 的 state handler **只过宿主自己的 `ctx.get('connection').requestRejection?.(req)`**（本机 loopback 放行），**没有面板令牌**。
  → 本机脚本可以直读 `/concerto/api/state`，拿到多仓聚合台账（`:107-110`：零 issue 的仓库也进 repos）。
- 写面：`lib/web-server-actions.js:51-53` 收 `POST {op, sid, dir}`；而「这次调用来自面板」的唯一凭据是
  `lib/concerto-panel-token.js` 的**进程内 `randomBytes(16)`**，注释明写「不落盘、不进日志、不进工具 schema 的默认值」。
  → **外部脚本无法有任何合法方式驱动写链**（自造一个令牌校验旁路等于给本机任意进程发派单权，安全性倒退）。

**无宿主面**
- `lib/mcp.js:252` 起 stdio MCP，`createHeadlessRun(root)` 的环境只有 `{workDir, listRepos, resolveIssueDir}`（A1 已建档）。
  → headless 面能跑的是**只读 op**（`issues`/`pending`/`mergeStatus`）；`merge`/`set` 会写台账（`lib/concerto-store.js:1090 mutateLedger` 是唯一写口），探针不碰。

**真机链条的每一环落在哪份文件上（这就是探针要读的「事实源」）**
| 环节 | 事实源 | 判据 |
|---|---|---|
| 宿主+插件活着 | `GET /concerto/api/state` 200 且 `repos.length>0` | 状态码 + 仓库数 |
| 台账可读 | `issues/_meta.json` + `issues/*.json`（目录布局）；无 `issues/` 时回退 `issues.json`（`lib/concerto-store.js:7` 写的三态布局） | 每份 JSON 可解析 + `_meta.revision` 是整数 |
| 现场在转 | `<repo>/.Concerto/live.json` | `updatedAt` 新鲜度 + 在飞单列表 |
| 派单落地 | 台账里该单 `childId` 非空 + `status='RUNNING'` | 轮询而不是信回执 |
| 结算落地 | 该单 `status='REVIEW'` + `report` 非空 + 副本 `git -C <copy> log -1` | 三样齐 |
| 审校票 | `issue.review.verdict === 'PASS'` | 账本字段 |
| 合并落地 | `git -C <repo> log -1 --format=%H` 变化 + 单 `status='DONE'` + `mergeCommit` 是该分支祖先 | `git merge-base --is-ancestor` |
| 换代落地（可选） | `state.md` 第二行 sid + `runtime/settled-*.jsonl` 有 `kind:'rotated'` | 两处同时 |
| 漂移 | `git -C <repo> status --porcelain` | 空（合并闸会拒 USER_DRIFT） |

## 3. 方案

### 3.1 两个产物，边界写死在名字上

1. `scripts/live-proof.mjs`：**只读探针 + 核对器**。子命令：
   - `probe`（默认）：读状态面 + 文件 + git → 打印每步 PASS/FAIL/SKIP + `verdict`，退出码 0/1。
   - `write [--out docs/live-proof/<date>.md]`：把 probe 结果按模板落成当期证据草稿（含人填段占位）。
   - `verify <file>`：读回一份证据文件里的机器事实，与现场核对；不符 → `EVIDENCE_STALE` 并列出不符字段。
2. `docs/live-proof/CHECKLIST.md`：**写链执行清单**（人/主 Agent 跑，每一步给命令、期望事实、用哪条 `probe` 复核）。

写链为什么不由脚本跑：见 §2 —— 没有合法凭据。这不是偷懒，是不把面板令牌复制到磁盘上（那比不做更糟）。

台账读取走**两条路交叉核对**：主路 `GET /concerto/api/state`（宿主当前真相），辅路磁盘（`issues/_meta.json` + `issues/*.json`，无 `issues/` 目录才回退 `issues.json`）。
两路结论不一致 → `FAIL step=ledger code=LEDGER_DIVERGENCE`（例如磁盘是旧布局的残留快照，或 state 聚合的是另一批仓库），不做「取其一」的猜。

### 3.2 断言纪律：只信事实，不信回执

- 每一步的 `ok` 只由**直读源**决定：HTTP 状态码、文件解析结果、`git` 输出、账本 `revision` 变化。
- 收到的 `{ok:true, text:'已派单'}` 一律不算证据，只作为 `detail` 附在 FAIL 诊断里（照 #389 的口径：`queued` 与 `awakened` 必须分开）。
- 轮询：`--wait 10m` 时按 5s 间隔重读事实源直到期望达成或超时，超时回 `TIMEOUT {step, lastFact}`，把最后一次读到的事实打出来。

### 3.3 输出与证据

- 证据文件头四行（缺一行脚本自己判 FAIL）：
  ```
  - 主干：<git rev-parse --short HEAD>
  - 插件版本：<package.json version>
  - DSH 版本：<DSH_VERSION 环境变量，缺省 '未知'>
  - 生成：<ISO>
  ```
- 机器段（脚本写）+ 人填段（写链结果，脚本 `verify` 核对）。人填段每行格式固定，便于机器复核：
  `| 链路2 结算 | 单 #N | childId=<sid 前 8 位> | 时间 <ISO> |`
- 脱敏：令牌类字符串（≥32 位 hex）只留前 6 位指纹；绝对路径按仓库根相对化。

### 3.4 覆盖边界（backlog 问「覆盖哪几条链路」的答案）

| 链路 | 谁能跑 | 脚本角色 |
|---|---|---|
| L0 宿主+插件+台账+现场 | 脚本 | **直接判** |
| L1 只读 op（`issues`/`pending`/`mergeStatus`） | 脚本经 headless MCP 或直接读文件 | **直接判** |
| L2 派单 → 结算（真子会话） | 主 Agent 在真会话里 | 判据（轮询事实） |
| L3 审校票 → 合并 | 主 Agent | 判据（账本 + git 祖先） |
| L4 换代 `rotate`（可选） | 主 Agent | 判据（state.md + 墓碑） |
| — 面板 UI 交互 / PR 模式 GitHub 往返 | 不做 | 不做（需浏览器与真凭据） |

## 4. 隐患反思（按咬人程度排序）

**H1 交付一个「只验证了自己」的脚本，却被当成「链路通了」的证据（最咬人）**
根源：backlog 字面要求「脚本覆盖派单→结算→合并」，而这条链在权限上根本脚本不可达（§2）。照字面做，产物会是一份把 `ok:true` 抄进文档的假证据。
收口：产物名与文档标题都写明「只读探针 + 核对器」；写链结果只能由主 Agent 跑、脚本核；`docs/live-proof/CHECKLIST.md` 里每条写链都给「期望事实」而不是「期望回执」。证据文件的写链段若空 → `verify` 判 `INCOMPLETE`，绝不判 PASS。
可断言验收：C1、C8。

**H2 拿回调 ok 当落地（#389 复刻）**
根源：一次调用成功 ≠ 状态机前进。
收口：§3.2「只信直读源」+ 轮询；FAIL 诊断里同时打回执与事实，方便看出「回了成功但账本没动」。
可断言验收：C5（喂一份「回执 ok 但台账 revision 未变」的夹具，必须 FAIL 而不是 PASS）。

**H3 探针把真机弄脏**
根源：只要 import 了 `lib/concerto-store.js` 的写函数，任何一次「顺手补一条」都会改台账；`live.json` 的读取也可能触发迁移。
收口：脚本只允许 `readFileSync/statSync/execFileSync` + 一个 `fetch`；不 import 任何会写 `.Concerto/` 的模块（含 `mutateLedger`、`heartbeat`、`markChild`）。`mergeStatus` 这类「只读但要 git」的能力用 CLI 调、不在进程内 import。
可断言验收：C10、C11（静态扫描 import 表）。

**H4 找不到宿主 → SKIP → CI 绿 → 假绿**
根源：「环境没宿主」与「链路坏了」在退出码上没区分。
收口：`SKIP_NO_HOST` 必须带探测记录（试过哪些 base、每个的失败 code），默认退出码 0 但结论行显式写 SKIP；人工复核或发版前门禁传 `--require-host` 时 SKIP 变 FAIL（本脚本不进 CI，见 §5/§7）。`verify` 永远不接受 SKIP 当通过。
可断言验收：C2。

**H5 证据文件会过期却看不出来**
根源：一份 `2026-12-30.md` 在三个月后还会被当「当期」。
收口：头部四行指纹（§3.3）+ `verify --max-age 7d`：超期即 `EVIDENCE_STALE`（附「主干已前进 N 个提交」）。
可断言验收：C6、C7。

**H6 人填段变成许愿单**
根源：人填什么就是什么。
收口：人填段只允许写「事实三元组」（单号、childId 前缀、时间），`verify` 用现场核对：单存在、`childId` 前缀匹配、时间落在两次 probe 之间。任一不符 → FAIL。
可断言验收：C9。

**H7 专家环境差异（Windows 路径 / 盘符 / 短路径）**
根源：仓里已吃过一次（`#308` 短路径夹具）。
收口：所有路径经 `path.resolve` + 相对化后比较，不写死分隔符；`git` 调用统一 `-C <dir>` 并带 `-c core.quotepath=false`。
可断言验收：C12（同一份现场用 `\` 与 `/` 两种写法探，结论一致）。

**H8 长跑无上限/超时把真机卡住**
收口：每步硬超时（默认 60s）、总预算 10 分钟、`--wait` 上限 15 分钟；超时只报事实不重试写操作。
可断言验收：C13。

**H9 op 名漂移导致漏检还静默**
根源：脚本里抄一份 op 名，开关一改就对不上。
收口：op 名从 `lib/ops.js` 契约表 import（`OPS`），不认识的 → `OP_UNKNOWN` 直接 FAIL。
可断言验收：C14。

**H10 探针跑在错误的仓库上（多仓工作区，读了一个零 issue 的仓就报「台账空」）**
根源：台账每个仓库一份，工作区可能挂多个。
收口：默认「遍历工作区所有已授权仓库」并在结论里逐个报；只有 `--repo` 指定时才只看一个；零 issue 的仓结论写 `EMPTY_REPO`（信息，不是 FAIL）。
可断言验收：C15。

## 5. 要改 / 新增的文件

| 文件 | 动作 | 内容 |
|---|---|---|
| `lib/live-proof-facts.js` | 新增 | 纯函数 `probeFacts({state, issues:[{repo, ledger}], live, git, tombstones, now, opts})` → `{verdict, steps:[{id, ok, code, detail, fact}]}`；`renderEvidence(facts, meta)` 生成证据 md；文件尾 `demo()` 自检（跑 4 个夹具：全绿、台账损坏、漂移、回执OK但台账未动） |
| `scripts/live-proof.mjs` | 新增 | IO 层：`probe`/`write`/`verify`；只 `readFileSync/statSync/execFileSync/fetch` |
| `docs/live-proof/CHECKLIST.md` | 新增 | 写链清单（L2/L3/L4 每步：命令 / 期望事实 / 复核命令） |
| `docs/live-proof/<YYYY-MM-DD>.md` | 新增 | 当期证据（脚本生成，人填写链段） |
| `package.json` | 改 | `"live-proof": "node scripts/live-proof.mjs"`（**不接 CI**，见 H4） |

不改：插件 HTTP 面（**不新增写接口**）、hub、`.github/workflows/`、`lib/ops.js` 契约表。

## 6. 验收判据

`lib/live-proof-facts.js` 的 `demo()`（纯夹具）：

- C1 `--dry` 零写入：probe 前后对 `.Concerto/` 做 stat 快照，除 `runtime/live-proof/` 自身日志外无差异。
- C2 无宿主：`verdict='SKIP_NO_HOST'` 且 `probe` 记录试过的 3 个候选 base 及各自失败 code；`--require-host` 时 `verdict='FAIL'`。
- C3 有无宿主但 `live.json` 缺失 → `FAIL step=liveness code=NO_LIVE_JSON`。
- C4 台账解析失败（`issues/` 目录布局与 `issues.json` 回退两条路都读不出）→ `FAIL step=ledger code=LEDGER_UNREADABLE`（不当空表）。
- C5 夹具「回执 ok、台账 revision 未变、单仍在 READY」→ `FAIL step=dispatch code=NOT_LANDED`。
- C6 证据文件缺头部任一行 → `FAIL code=HEADER_INCOMPLETE`。
- C7 `verify` 时主干已前进且 `--max-age` 超期 → `EVIDENCE_STALE`（附「已前进 N 提交」）。
- C8 写链段未填 → `verdict='INCOMPLETE'`，不是 PASS。
- C9 人填段的 `childId` 前缀与现场不符 → `FAIL code=CLAIM_MISMATCH`。
- C10 证据文本不含**独立成段**的 32 位 hex 令牌（正则 `(^|[^0-9a-fA-F])[0-9a-f]{32}([^0-9a-fA-F]|$)`——带边界，否则 40 位 git SHA 会被误杀）、不含盘符绝对路径；证据里的 `mergeCommit` 一律写短 SHA（7–12 位）。
- C11 `scripts/live-proof.mjs` 的 import 里不出现 `concerto-store.js`/`session-roles.js`/`concerto-roles.js`（静态扫描断言）。
- C12 同一现场用 `\` 与 `/` 两种路径写法，`probeFacts` 结论一致。
- C13 每步超时：喂一个永不返回的 fetch 桩 → `TIMEOUT step=state`，且不重试写操作。
- C14 `OPS` 里没有 `rotate`（或改名）时引用即 `OP_UNKNOWN`。
- C15 工作区两个仓（一个有 3 单、一个零单）→ 结论里两条 `repo` 记录，零单那条是 `EMPTY_REPO` 而非 FAIL。
- C16 `probeFacts` 确定性：同一输入两次调用 deepEqual，且输入对象 `Object.freeze` 后不抛（不 mutate）。
- C17 两路台账（`/concerto/api/state` 与磁盘）单号集合不一致 → `FAIL step=ledger code=LEDGER_DIVERGENCE`，并在 detail 里列出仅存在于一路的单号。

判不了的（写清为什么）：

- **「子会话是否真的按任务书改对了代码」**：语义问题，归审校，`@nongate`。
- **「宿主是否真跑完那一轮 prompt」**：`sessionController.prompt` 成功只证明消息进了队列（与 `#313` 同一缺口），`@nongate`。
- **PR 模式的 GitHub 往返**：需真 token 与网络，本轮不做，也不是本轮目标。
- **「当期证据代表某版本的整体质量」**：证据只证明「那一刻这条链走通了」，不证明回归测试齐备，`@nongate`。

## 7. 边界（不做什么）

- 不给插件加任何写接口、不复制面板令牌到磁盘、不让脚本调 `dispatch`/`merge`/`set`/`rotate`。
- 不接 CI（真机不可得，接了只会假绿）；产物是「人跑一次、脚本判据、证据入库」。
- 不覆盖面板 UI、不做浏览器自动化、不做 PR/GitHub 往返。
- 不改既有 op 行为与台账格式；`probeFacts` 只读不入写。
- 不承诺「一条命令验完所有链路」——写链需要真 Agent，这是设计前提，不是缺口。

## 8. 已知限制（实现后回填）

- **宿主状态面鉴权**：本机真宿主 `GET /concerto/api/state` 实测返回 `401`，脚本不发认证头
  （设计 §2 假设 loopback 放行；实际环境未放行）。于是 L0 在真机上只能落 `SKIP_NO_HOST`，
  随 PR 入库的当期证据证不出链路；`--require-host` 时转 `FAIL`。属宿主层，本轮不做鉴权。
- **rotate 死路径**：`lib/ops.js` 的 `OPS` 里没有 `rotate`，全仓也没有代码写 `kind:'rotated'`
  （上游 B2 未落）。`--expect rotate --rotate` 实际命中 `OP_UNKNOWN`，该步骤只在夹具里能过。
- **合并即过期**：证据记的是生成时的主干短 sha，合并后主干前进，`verify` 判 `EVIDENCE_STALE`
  （按 C7 需同时 `--max-age` 超期）；合并后应在主树重跑 `write`。
