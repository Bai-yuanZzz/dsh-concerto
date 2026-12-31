# live-proof 写链清单（人工 / 主 Agent 跑，脚本判据）

探针脚本 `scripts/live-proof.mjs` 是**只读探针 + 核对器**：它能直读宿主状态面、台账文件、git，
能判 L0/L1 与写链落地后的账本事实；**写链本身（派单 / 审校 / 合并 / 换代）只能由真会话的主 Agent 跑**
（面板令牌是进程内随机数，脚本拿不到，也不该拿）。

每条写链的判据是「**期望事实**」，不是回执文本。`{ok:true, text:'已派单'}` 不算证据。

## 0. 跑之前

```bash
node scripts/live-proof.mjs                 # 只读探针：L0/L1 现状（--json 看结构化事实）
node scripts/live-proof.mjs --issue <单号> --expect dispatch   # 带写链判据（按阶段收窄）
node scripts/live-proof.mjs --require-host   # 发版门禁：找不到宿主时 SKIP 变 FAIL
```

`probe` 的 verdict：`PASS` / `FAIL` / `SKIP_NO_HOST`（退出码 0/1/0；`--require-host` 时 SKIP 也退出 1）。
无宿主时 `detail` 里列出试过的每个候选 base 和失败 code；`verify` 永远不接受 `SKIP` 当通过。

## 1. L2 派单 → 结算（真子会话）

| 步骤 | 命令（主 Agent 在真会话里执行） | 期望事实 | 复核 |
|---|---|---|---|
| L2-1 派单 | `code_op` 走 `dispatch`（或 `submit` + 起子会话 + `set childId`） | 台账该单 `childId` 非空且 `status=RUNNING`；`_meta.json` 的 `revision` 变大 | `node scripts/live-proof.mjs --issue <单号> --expect dispatch` |
| L2-2 结算 | 子会话写完代码提交，结算进 `REVIEW` | 该单 `status=REVIEW`、`report` 非空、副本 `git -C <副本> log -1` 有提交 | `node scripts/live-proof.mjs --issue <单号> --expect settle` |

FAIL 诊断里会同时打回执与事实（`revision X→Y；status=... childId=...`），先看 `revision` 有没有动。

## 2. L3 审校票 → 合并

| 步骤 | 命令 | 期望事实 | 复核 |
|---|---|---|---|
| L3-1 审校 | `code_op` 走 `dispatch role=reviewer`，审校会话报告最后一行 `VERDICT: PASS` | 该单 `review.verdict === 'PASS'` | `node scripts/live-proof.mjs --issue <单号> --expect review` |
| L3-2 合并 | `code_merge` 过闸合回主干 | 主干 `git rev-parse HEAD` 变化；该单 `status=DONE` 且 `mergeCommit` 是主干 HEAD 的祖先 | `node scripts/live-proof.mjs --issue <单号> --expect merge` |

## 3. L4 换代 `rotate`（可选）

| 步骤 | 命令 | 期望事实 | 复核 |
|---|---|---|---|
| L4-1 换代 | 主控换代（`code_op` 的 rotate 可选链；`OPS` 里没有就报 `OP_UNKNOWN`） | `.Concerto/memory/roles/director/state.md` 第二行有 sid，且墓碑里有 `kind:'rotated'` | `node scripts/live-proof.mjs --issue <单号> --expect rotate --rotate` |

## 4. 落当期证据

```bash
node scripts/live-proof.mjs write          # → docs/live-proof/<YYYY-MM-DD>.md（机器段自动生成）
```

在证据文件 `## 写链记录` 段按固定格式补行（每行一条，只写事实三元组）：

```
| 链路2 结算 | 单 #N | childId=<sid 前 8 位> | 时间 <ISO> |
```

核对：

```bash
node scripts/live-proof.mjs verify docs/live-proof/<YYYY-MM-DD>.md [--max-age 7d]
```

- 缺头部任一行 → `HEADER_INCOMPLETE`
- 机器段缺 `- verdict：` 或缺步骤行 → `MACHINE_INCOMPLETE`
- 机器段 verdict 不是 `PASS`（`SKIP_NO_HOST` / `FAIL`）或有 FAIL 步骤 → `MACHINE_NOT_PASS`（`SKIP` 永不算通过）
- `verify` 会重跑探针，证据机器段与现场步骤/仓库/verdict 不符 → `MACHINE_MISMATCH`（带 `--issue <单号>` 才能重算写链步骤）
- 写链段空 → `INCOMPLETE`（不是 PASS）
- 人填 `childId` 前缀不足 8 位、与现场不符、或时间不落在证据生成与核对之间 → `CLAIM_MISMATCH`
- 主干已前进 **且** `--max-age` 超期 → `EVIDENCE_STALE`（附「已前进 N 提交」）
- `git status` 读不出（非 git 目录 / 超时 / 缺 git）→ `probe` 判 `GIT_UNVERIFIED`，不当漂移干净

## 5. 不做 / 判不了的

- 面板 UI 交互、PR 模式的 GitHub 往返：需要浏览器与真凭据，本轮不做。
- 「子会话是否真的按任务书改对了代码」：语义问题，归审校。
- 「宿主是否真跑完那一轮 prompt」：`prompt` 成功只证明消息进了队列。
- 本脚本不接 CI（真机不可得，接了只会假绿）。
- 本机宿主 `/concerto/api/state` 需要鉴权时脚本不带令牌 → `HTTP_401`，L0 只会 `SKIP_NO_HOST`（属宿主层，本单不做）。
- `rotate` 可选链依赖的 B2 未落地：`OPS` 没有 `rotate`、也没有代码写 `kind:'rotated'`，`--expect rotate` 实际报 `OP_UNKNOWN`。
