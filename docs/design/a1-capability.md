# A1 设计：能力适配层（`needs(op) × provides(kind)` 求交 + probe 实测契约）

> 行号基准：按 main `710191a` 取（本单只写文档，没有改动任何被引用的文件，所有 `path:line` 在那棵树上量的）。
> 上位条目：`docs/design-backlog.md:12`（A1），关联树 `tree-846eb4bf13269492`。
> 本文只写设计与判据，不写实现；实现按第 7 节拆单。

今天的问题不是「某个 op 坏了」，而是「同一个 op 在不同宿主上，能不能跑」这件事**没有单一答案，也没有单一产生点**：

- 同一个能力缺失，在插件进程里表现为 `CAPS_MISSING`，在 hub 进程里表现为 `HOST_DEPS_MISSING`，在 codex 宿主上表现为 `NO_DRAINER`，在 `probeSession` 里表现为 `unknown` —— **四个码、三处产生、两套声明**。
- 四处判断都建立在**声明**上：`lib/adapters/dsh.js:14` 的 `caps` 是手写常量，`lib/concerto-hub.js:382` 的 `adapterMap` 是配置字典，`lib/executor.js:263` 的 `sandboxBlocksSpawn` 是查档位表，`lib/concerto-hub.js:967` 的 `NO_DRAINER` 是适配器自报。声明齐全但实测缺失时，四处**全部**报「能用」。
- 需求侧（「这个 op 需要什么」）根本没有表达：`lib/ops.js:149` 的 `OPS` 每条只有 `{name, summary, params, required}`，没有 needs。

所以设计只有三件事：**给需求侧一张表**（第 2.1 节）、**给供给侧一份实测**（第 3 节）、**在一个点上求交**（第 2.4 节）。其余都是这三件事的边界（第 4/5 节）与验收（第 6 节）。

---

## 一、现状盘点：谁的声明在骗人

### 1.1 五个名词，各自的产生点与消费点

| 名词 | 产生点 | 靠什么判断 | 消费点 | 今天的问题 |
|---|---|---|---|---|
| `CAPS_MISSING` | `lib/adapters/index.js:46` `checkCaps()` | 手写 `caps` 常量（`lib/adapters/dsh.js:14`、`lib/adapters/cli.js:16`） | `lib/concerto-dispatch-caps.js:34` `requiredCapsFor()` → 派单前拦 | 只在**派单**这一条路上接线，且只拦「起会话」；op 执行期完全不问 |
| `HOST_DEPS_MISSING` | `lib/mcp.js:187-188`（正则回填） | 错误文案里出现 `is not a function` | `docs/mcp-a2a-design.md:342` §九 表 + `test/concerto-hub.test.mjs:1316` `OPS_NO_HOST` | 事后认亲，不是事前判断；依赖名单没有维护点 |
| `NO_DRAINER` | `lib/concerto-hub.js:967` | 适配器 `send()` 自报 `delivered:'queued'` | `lib/concerto-hub.js:601` `awakened = res?.delivered === 'started'` | 由**被观测方**换口径得来；它自身没有实测能力（见 1.3） |
| `unknown`（probe） | `lib/concerto-hub.js:477` | `adapterMap[kind].probe` 存不存在 | 会话台账、`poke` 门铃 | 查不到就静默 unknown，不点名缺什么；且 `kind` 的语义是「怎么唤醒会话」，被当成了「宿主有什么」 |
| `unknown`（身份） | `lib/concerto-review-identity.js:50` | 会话头 `parentSession == null && origin !== 'subagent'` | 审校/审计/approve/skip 写入门 | 这是**该**判 unknown 的一处：没有身份就没有授权，fail closed 是正确方向 |

前四个是「能力声明」，第五个是「身份声明」。**能力声明与身份声明必须分开走**：身份判不出来时应拒绝（今天就是这么做的），能力判不出来时今天却放行（`lib/concerto-dispatch-caps.js:13` 的 `executorCaps()` 两条都答不出就返回 `null`；注释原文在 `:8`：「两条都答不出 → null（未知适配器）。未知 ≠ 缺能力：不替它编一张表，也就放行。」）。这个不对称是两个不同的正确性目标造成的，不是疏漏 —— 但它必须写在设计里，否则实现者会觉得「unknown 一律放行」是惯例。

### 1.2 `HOST_DEPS_MISSING` 的产生点：一张事后认亲的正则

`lib/mcp.js:174` 的 `createHeadlessRun(root)` 是「没有 DSH 宿主时」的 op 执行环境，它返回的闭包在 `:183` 调 `opRegistry.run(...)`，然后在 `:187-189` 做这件事（判据在 `:187`，赋码在 `:188`；`:184-186` 是注释）：

```js
if (out?.ok === false && !out.data?.code && /\bis not a function\b/.test(String(out.text ?? ''))) {
  out = { ...out, data: { ...(out.data ?? {}), code: 'HOST_DEPS_MISSING' } };
}
```

注释（原文）是「宿主注入的依赖（ensureConcerto / cancelIssue / loadSessionGithub…）在无宿主时不存在，工具里抛的 TypeError 被 op 层兜成 ok:false 且不带码。按错误文本补一个机器码，原文照旧透传」。

三件事必须说清：

1. **它是回填，不是判断。** 回填发生在 op 已经执行完之后 —— 也就是「能力不足」这件事**只有在真的踩到空指针时才知道**。这解释了为什么 §九 表里 `submit` 的结果是 `fail`：调用方确实拿到了码，但代价是每次都要把工具跑到一半。
2. **依赖名单没有维护点。** 「哪些 op 需要宿主注入」这件事，今天只存在于三处互不相认的地方：`lib/mcp.js:187` 的正则（间接表达）、`test/concerto-hub.test.mjs:1316` 的 `OPS_NO_HOST` 常量（显式表达，7 条 `HOST_DEPS_MISSING`）、`docs/mcp-a2a-design.md:355` 的表格（人读表达）。三者靠 `test/concerto-hub.test.mjs:1427` 那条「与 docs §九 的表一致」的断言**串起来**：改一处，另外两处一起红。这是本仓已有的好习惯，但它只能保证「三处文案一致」，保证不了「名单是对的」—— 新增一条线上依赖（比如 `loadSessionGithub`）而正则恰好也被触发，名单就该加一条，而没有任何机器会告诉你漏了。
3. **正则本身是脆的。** `is not a function` 是 V8 的 TypeError 文案；`p is not a function`、`(0 , x.y) is not a function`、`Cannot read properties of undefined` 都是同一类宿主缺失，最后一条完全匹配不上。`lib/mcp.js:184-186` 的注释里 `ponytail:` 标记认了这个上限，但上限只写在注释里，没有写在验收里。

**设计结论**：`HOST_DEPS_MISSING` 保留为码（不重命名），但产生点前移到 `lib/ops.js:432` 的 `run()` 里，由 `needs(op)` 表在**执行前**判；`lib/mcp.js:187` 的正则降级为「最后一道兜底」，只在前置判断给出的 code 为空时触发，并在 `data.source` 里标明是 `precheck` 还是 `posthoc`。

### 1.3 `NO_DRAINER`：一份「自述骗人」的完整现场

这是本仓最有教育意义的一次事故，必须逐层拆开，因为它同时是「声明不可信」与「实测可测」的正反两面教材。

**当初凭什么判断「有 drainer」。** 上一版 `codexAdapter.send` 的判据是「`codex queue` 入队成功」。入队动作是往 codex 的队列文件 append 一条 JSONL —— 它证明的事情只有一件：**那个文件此刻可写**。它不证明监听者是活的。当时的推理链是「配置里配了 codex + codex 命令能跑 + 入队返回 0 ⇒ 这条消息会被消费」，中间那一步（有进程在 drain 这个队列）是**假设**，而且没有任何一步代码验证过它。

**为什么在只看配置时是假的。** codex 的队列由 `codex daemon` 一侧消费；用户实际在用 `codex exec`/TUI，队列里堆着的消息没人取。于是：hub 记 `awakened:true` → 台账显示「已唤醒」→ 收件方什么都没收到 → 任务躺到超时。**配置全对，行为全错**，这就是分档里「自述」与「实测」的分界：配置回答的是「这台机器上装了什么」，实测回答的是「这一刻有没有东西在跑」。

**修法是什么，以及它为什么还不算实测。** `commit b044cee`（#389，2026-12-28）做了两件事：adapter 出口换成 `delivered:'queued'` + `code:'NO_DRAINER'`（`lib/concerto-hub.js:966-967`，理由注释在 `:963`：「只入队：本机没有 drainer 会把队列跑起来，别把「入队成功」报成「已唤醒」」）；hub 侧把判据改成只认 `delivered === 'started'`（`lib/concerto-hub.js:601`），其余一律 `wakeError.code = 'NO_DRAINER'`（`:602-608`）。

这个修法的价值在于**不再说谎**，上限在于**仍然没有测量**：它把「一定没有人消费」写死了 —— 也就是 `NO_DRAINER` 现在是一条**常量断言**，谁把 daemon 起来了，它照样报 `NO_DRAINER`。方向对（默认怀疑），但它是猜的另一端。第 3.5 节的 probe 就是把这个常量换成一次有界实测。

顺带：`sendReceipt` 里 `queuedOnly: !awakened`（函数在 `lib/concerto-hub.js:70`，`queuedOnly` 那一行在 `:75`）把「信已落信箱（恒真）」与「已唤醒（实测）」拆成两个字段，这是本仓已有的正确形状 —— 能力层应当复用这个「恒真的事实」与「被测出的事实」分开报的写法，而不是另造一套。

### 1.4 两套并行的能力声明

| | 派单侧 | op 侧 |
|---|---|---|
| 声明 | `lib/adapters/dsh.js:14`、`lib/adapters/cli.js:16`（手写 `caps` 常量） | 不存在 |
| 求交 | `lib/adapters/index.js:46` `checkCaps()` | 不存在 |
| 接线 | `lib/concerto-dispatch-caps.js:34`（派单前） | —— |
| 消费者 | 派单回执的 `CAPS_MISSING` | 各 op 自己的实现，各判各的 |

`lib/adapters/index.js:13-14` 的文件头写着「caps 手写常量：不探测、不推断。探到的能力会骗人，写死的能力至少可读、可测。派单前先 `checkCaps(adapter, required)`（S6 才接线，本单只做库层）」—— 这段话把「手写」的动机说得很清楚，而它今天要修订的地方只有半句：**手写是对的，因为手写的东西可读；但手写的东西必须有 probe 去核对它**。手写常量 + 定期核对 ≠ 探测；手写常量 + 从没核对 = 今天的 `NO_DRAINER`。

`checkCaps` 的返回形状已经是最终形状：

```js
{ ok: false, missing: ['sandbox'], code: 'CAPS_MISSING' }
```

（`lib/adapters/index.js:46-51`；`lib/executor.js:577` 的自检就在断这个形状）。所以第 2 节不新造求交函数的名字，而是**扩它的入参**：从「adapter 的 caps 对象」扩成「need 列表 × provides 对象 × probe 表」。

### 1.5 静默 unknown 的三处

三处「判不出来就当没事」：

| 位置 | 判不出来的表现 | 后果 |
|---|---|---|
| `lib/concerto-dispatch-caps.js:13` | 执行器没 `caps`，`adapter ?? kind` 也查不到 → 返回 `null` | 派单放行，`CAPS_MISSING` 不出现；注释原文（`:8`）「未知 ≠ 缺能力：不替它编一张表，也就放行」 |
| `lib/concerto-hub.js:477` | `adapterMap[kind]` 没有 `probe` → `{ state:'unknown' }` | 会话台账显示 `unknown`，`poke` 不动（`:576`），但没人知道缺的是 `probe` 还是 `threadId` |
| `lib/executor.js:263` | `SANDBOX_MODES` 不含传入档位（未钉）→ `false` | 合并闸按「不拦子进程」处理（`lib/concerto-gates-merge.js:1301` 的 `spawnBlocked` 只认 `=== true`），fail closed 成立，但「没钉住」与「钉住了且不拦」在台账上长得一样 |

第一处的放行有正当理由（软能力，缺了不拒，用户已拍板方案 B，见 `lib/concerto-dispatch-caps.js:23` 的注释）；第三处的 fail closed 也正确。**需要改的只有第二处**：`unknown` 必须带 `missing` 名单 —— 缺 `probe` 就写 `missing:['probe']`，缺 `threadId` 就写 `missing:['threadId']`，两者用同一个形状表达，和 `checkCaps` 的 `missing` 对齐。

### 1.6 `kind` 的语义被误用：会话适配器 ≠ 宿主

`lib/concerto-hub.js:382`：

```js
const adapterMap = Object.assign(Object.create(null), adapters ?? {});
```

`adapters` 的键是 `codex` 这样的**会话适配器名**，值是「怎么把一条消息塞给这个会话」。但 `probeSession`（`:475`）拿同一个键去查「怎么判活」，`:780` 一族的 op 又把它当作「这个宿主能做什么」的隐含前提。三件事被一个键承担：

- 怎么唤醒会话（`send`，`:946`）；
- 怎么判活（`probe`，`:974`）；
- 这个宿主能做什么（**没人声明**，全靠调用方自己试）。

**设计结论**：把 `kind` 拆成两个词。

- `sessionKind`（会话适配器：`dsh` / `cli` / `codex`）—— 决定 `send`/`probe`/`requiresThreadId`，今天的东西原样保留；
- `hostKind`（宿主：`dsh-inprocess` / `hub-standalone` / `codex-host`）—— 唯一的 `provides` 主体，由插件在进程内实测得出，或在 hub 侧从「哪些注入存在」+「probe 结果」拼出来。

一个 hub 进程里可以同时有多个 `sessionKind`，但只有一个 `hostKind`。这是第 5 节整节的地基。

### 1.7 今天什么情况下误判（矩阵）

| 场景 | 今天的判断 | 真实情况 | 落在哪个码上 |
|---|---|---|---|
| hub 独立进程调 `submit` | 跑到一半撞 `ensureConcerto` 空 → 回填 `HOST_DEPS_MISSING` | 事前就能知道（op 需要宿主注入） | `lib/mcp.js:187` |
| 插件进程 + CLI 执行器 + reviewer | `sandbox` 是软能力，缺了不拒 | 钉不住沙箱是事实，审校能不能跑测试是另一件事 | `lib/concerto-dispatch-caps.js:42` |
| codex 宿主 + 队列可写 + 没 daemon | `delivered:'queued'`（诚实） | 没有人会消费 | `lib/concerto-hub.js:967` |
| codex 宿主 + 队列可写 + daemon 在跑 | 仍然 `NO_DRAINER` | **能唤醒** | 同上（过度怀疑） |
| 审校子会话被钉 read-only | `spawnBlocked:true`（查档位表） | 该档 Windows 上确实拦 named pipes；但「这一台机器这一档真的拦住了吗」没人测过 | `lib/executor.js:263` |
| 会话台账 `probe` 缺失 | `{}` → `unknown` | 缺的是 `probe` | `lib/concerto-hub.js:477` |

六行里有五行是「声明与实测之间的缝」。这张矩阵就是第 3 节 probe 清单的来源：**每一行对应一条可实测的能力**。

### 1.8 27 条 op 逐条的「今天谁在判、真实依赖是什么」

这一张表把 §1.1 的五个名词落到每一条 op 上。`今天` 列取自 `test/concerto-hub.test.mjs:1316` 的实测结果（空工作区 + 最小合规参数），`真实依赖` 列是读实现得出的，`误判方式` 列是这一条今天会因为声明而说错话的地方。

| op | 今天 | 真实依赖 | 今天谁在判 / 误判方式 |
|---|---|---|---|
| `submit` | `HOST_DEPS_MISSING` | `host.concerto`（建副本）+ `git.write` | `lib/mcp.js:187` 事后回填：它在无宿主时跑到 `ensureConcerto` 那一步才失败。**失败点在建副本之前还是之后（会不会留下半截副本）未验证** —— 需读 `ensureConcerto` 全链，A1a 实现时确认 |
| `dispatch` | `HOST_DEPS_MISSING` | `host.concerto` + `host.subagents` + `git.write` | 同上 + 起会话失败在派单侧各有各的码 |
| `pending` | `ok:true` | 台账只读 | 无判据，也不需要（零需求） |
| `merge` | `NO_ISSUE`（空工作区） | `git.write` + 审校票 + 合并闸三道 | 真仓里缺 `git.write` 时报的是 git 的原始错误文案，不是一个码 |
| `mergeStatus` | `NO_ISSUE` | 台账 + git 只读判漂移 | 同上 |
| `cancel` | `HOST_DEPS_MISSING` | `host.cancel` | `lib/mcp.js:187` 回填；hub 上永远不可能 |
| `issues` | `ok:true` | 台账只读 | 零需求 |
| `jobs` | `ok:true` | `runtime/jobs/` 只读（#429） | 零需求 |
| `plan` | `ok:true` | 台账 + 计划文档只读 | 零需求 |
| `set` | `ok:true` | 台账写 | 零需求（但写失败时也没有码，见 6.4 H6） |
| `unmark` | `ok:false, code:null` | `marks.json` 写 + 会话登记 | **今天连码都没有** —— 能力层管不了它，单列（6.4 H6） |
| `regress` | `ok:true` | 台账 + 源单 merge commit 只读 | 零需求 |
| `promote` | `NOT_CANDIDATE` | 知识条目 file | 码是业务码，不是能力码，正确 |
| `repos` | `ok:true` | 文件系统扫描 | 零需求 |
| `messenger` | `ok:true` | 台账/信箱 file + 宿主 `sessions.prompt` | **半条需求**：投递写盘能跑，唤醒那半在 hub 上恒失败且没有码（与 `session_send` 同一个洞） |
| `pr` | `NOT_A_REPO` | `gh.cli` + `host.github` + `git.write` | 真仓里撞 `gh` 缺 token 时是 `gh` 的原话 |
| `autoMerge` | `HOST_DEPS_MISSING` | `gh.cli` + `host.github` | 回填 |
| `publish` | `HOST_DEPS_MISSING` | `gh.cli` + `host.github` | 回填 |
| `linkRemote` | `HOST_DEPS_MISSING` | `host.github` | 回填 |
| `rule` | `ok:true` | 规则文件写 | 半条需求：`add` 分支在 `lib/tools-concerto.js:109` 调 `deps.ensureConcerto`，无宿主时同样撞空指针并被回填成 `HOST_DEPS_MISSING`；今天表里是 `ok:true` 只因 `opsArgs` 给的是 `{}`（走默认 `list`）。与 `messenger` 同一个形状，A1c 见 2.7 纪律 6 |
| `watch` | `HOST_DEPS_MISSING` | `host.watcher` + `host.github` | 回填；`watch` 还分「本地收件监听」（纯 file）与「GitHub 轮询」（`host.github`）两半 |
| `authorize` | `ok:true` | `~/.dsh/coordinate/workspaces.json` 写 | 零需求（写系统目录，不写工作区） |
| `unauthorize` | `ok:true` | 同上 | 零需求 |
| `openItems` | `ok:true` | `open.json` 只读 | 零需求 |
| `bindAssignments` | `UNAVAILABLE` | botharness 服务 + `host.subagents` | 外部服务可用性，**不是**宿主能力 —— 这一条不该进 `NEEDS` |
| `openItemVerify` | `USER_ONLY` | 面板令牌（人） | **必须**恒 USER_ONLY（4.1） |
| `openItemClear` | `USER_ONLY` | 同上 | 同上 |

这张表的「今天」列不是人读出来的，是跑出来的 —— 三样输入都不在 `lib/` 里，先说清它们是什么（§1.9⑦ 只能查其中一半，另一半必须读测试）：

- **`OPS_NO_HOST`**（`test/concerto-hub.test.mjs:1316`）：被测的**期望**表 —— 每条 op 在「空工作区 + 最小合规参数」下的 `{ ok, code }`。下文所有「7 条 `HOST_DEPS_MISSING`」「12 条 `ok:true`」都是这张表里的数（`rg -c` 各打出 7 与 12）。
- **`opsArgs(ws)`**（`test/concerto-hub.test.mjs:1347`）：被测的**输入**表 —— 一个测试内的函数，为 27 条 op 各造一份最小合规参数（`submit`/`dispatch` 要 `title` + 带非空 `## 怎么做` 段的 `body` + `write_scope`，`merge`/`cancel` 只要 `id`，`pr` 只写 `{ id: '9' }`（`:1364`）—— 它的 `prRepo`/`prHeadOwner` 是**可选**项，由 PR 创建时从 remote 推导，见 `lib/tools-concerto-pr.js:19-25`），由 `test/concerto-hub.test.mjs:1427` 的 27 条全表用例消费，与 `OPS_NO_HOST` 逐条比对。**这张表之所以可信，全靠它**：没有输入表，「今天」列就是人猜的。
- **`createHeadlessRun`**（`lib/mcp.js:174`）：被测的**环境** —— 模拟「没有 DSH 宿主」的 op 执行环境。

`opsArgs` 与 `OPS_NO_HOST` 都**不导出**。这就是从前那条命令（`node -e "import('./lib/ops.js').then(m=>console.log(m.OPS?.length, m.OPS_NO_HOST?.length, Object.keys(m.opsArgs??{}).length))"`）跑出 `27 undefined 0` 的原因：27 是 `OPS` 的长度，两个 `undefined` 是两张未导出的表，末位 `0` 是 `m.opsArgs??{}` 兜底成空对象后的键数。所以 §2.6 把 `OPS_NO_HOST` 提成 `test/fixtures/ops-no-host.mjs` 时，必须**把 `opsArgs` 一起搬** —— 否则夹具里有期望没输入。

两条从这张表里直接读出来的结论：

1. **7 条 `HOST_DEPS_MISSING` 里，只有 3 条是真的宿主会话能力**（`dispatch`、`cancel`、`watch` 的轮询那半）。`messenger` 的唤醒半**不在这 7 条里** —— 它在 `OPS_NO_HOST` 里是 `ok:true`（写盘那半跑得动），唤醒那半是同一个洞但今天没有码（见上表）。剩下的 4 条（`submit`/`autoMerge`/`publish`/`linkRemote`）缺的其实是 `file` 面 + `gh`，**hub 进程自己就能干**（见 5.1）；`pr` 同理（它今天在空工作区先撞 `NOT_A_REPO`，真仓里撞的也是 `gh`）。今天它们一起被标成 `HOST_DEPS_MISSING`，是因为「能力」这个词从来没有被拆开过。
2. **零需求的 op 有 16 条**（2.7 表外全部：27 − 11 条带键），占 27 条的 59%。其中今天 `ok:true` 的 10 条是上表 `ok:true` 那批（`rule` 已按 #470 补进 `NEEDS`）；另外 6 条今天各自报业务码 —— `mergeStatus`=`NO_ISSUE`、`unmark`=`ok:false` 无码、`promote`=`NOT_CANDIDATE`、`bindAssignments`=`UNAVAILABLE`、`openItemVerify`/`openItemClear`=`USER_ONLY`。这 16 条在 A1a 落地后必须一声不响地照旧跑（今天成功的照旧成功，报业务码的照旧报同一个码）—— 这是 4.2 节的机制保证，也是「先立骨架」的可行性依据。原本的「半条需求」`messenger`（唤醒那半）已按 A4-1（#486）补进 `NEEDS`（`host.sessions`），不再算零需求。

### 1.9 本章每条事实怎么复核（抽查用，只读）

本章除了**明确标了 `未验证`** 的那一处（§1.8 `submit` 行的失败点），其余每条都能用下面这七条只读命令在这台机器上重跑一遍。抽查时逐条跑，输出对不上就是本文写错了。

```bash
# ① NO_DRAINER 的「自述骗人」现场：看那次改动前后 codexAdapter.send 的判据
git show b044cee -- lib/concerto-hub.js | rg -n "delivered|NO_DRAINER|enqueueMessage"
# ② HOST_DEPS_MISSING 的唯一产生点
rg -n "HOST_DEPS_MISSING" lib/ scripts/ | rg -v '^docs/'
# ③ 那 7 条 op 各自缺什么（依赖名从「谁取用它」读，没有一张表）
rg -n "is not a function" lib/mcp.js                  # → :187，唯一把「依赖缺失」兜成 HOST_DEPS_MISSING 的判据
rg -n "deps\.(ensureConcerto|loadSessionGithub|runCommand)" lib/tools-concerto.js   # → 6 处 = autoMerge 3 处（:66/:70/:72）+ publish/linkRemote 2 处（:82/:86，:82 的 loadSessionGithub 同时覆盖 linkRemote）+ rule add 的 ensureConcerto（:109）；pr 的依赖在 lib/tools-concerto-pr.js:12 解构（不带 deps. 前缀，这条命令查不到它）
rg -n "^\s+await ensureConcerto" lib/tools-concerto-dispatch.js                    # → :151，submit/dispatch 共用的那处（:44 解构后直呼，不带 deps. 前缀，上面那条命令查不到它）
rg -n "cancelIssue|ensureWatcher" lib/tools-op.js lib/tools-concerto-pr.js          # → cancel 的宿主句柄（tools-op:183/:226）、watch 的 watcher（pr:81/:110）
# ④ op 的全部入口是否都过 run()：4 个文件 7 处 opRegistry.run + lib/ops.js 自检里 5 处 reg.run
rg -n "opRegistry\.run\(" lib/
rg -c "reg\.run\(" lib/ops.js
# ⑤ 沙箱档位到底是谁给的（插件 append，宿主折叠）
rg -n "sandbox/mode|SANDBOX_MODES|sandboxBlocksSpawn" lib/executor.js lib/concerto-dispatch*.js
# ⑥ 授权类拒绝的写入方身份判据
rg -n "APPROVAL_IDENTITY_UNKNOWN|WRITE_SCOPE_IDENTITY_UNKNOWN|USER_ONLY" lib/ | head -20
# ⑦ op 总数 27；那两张并行表在测试里、不在库里（所以只能查测试文件）
node -e "import('./lib/ops.js').then(m=>console.log('OPS', m.OPS.length))"   # → OPS 27
rg -c "code: 'HOST_DEPS_MISSING'" test/concerto-hub.test.mjs                 # → 7
rg -c "ok: true, code: null" test/concerto-hub.test.mjs                      # → 12
```

一句提醒：`⑤` 是本设计里最容易被写错的一处 —— `sandbox/mode` 那个事件**是插件追加的**（`lib/executor.js:286` 的 `session.append('sandbox/mode', {mode})`），宿主只是逐次折叠它并据此收权。所以「审校能写盘吗」不是宿主配置问题，而是**派单那一步钉成了什么**；也正因如此，它能被 P4 用「同一会话内写、会话外读回」测出来（3.4），而不是被一句「宿主是 read-only」糊过去。

---

## 二、契约：`needs(op)` × `provides(kind)` 求交

### 2.1 `needs(op)`：需求侧的单一表

新文件 `lib/capabilities.js`，一张冻结的表，op 名 → 能力键数组。**只列有需求的 op**；不在表里的 op 视为 `[]`（零需求），行为与今天完全一致 —— 这是本设计能「先落地、后见效」的关键：A1a 落地时表全空，跑全量测试应当一行不变。

```js
/**
 * op → 它执行时真正依赖的能力键。空需求 = 不在表里。
 * 键的取值域见 CAP_KEYS，不许在实现里现造字符串。
 */
export const NEEDS = Object.freeze({
  // A1c 才填，A1a/A1b 保持空对象 —— 空表 = 今天的全量行为。
});
```

能力键的取值域（`CAP_KEYS`，十二键，够覆盖今天的全部依赖，且每个都有 probe 或明确的「只能声明」理由；A4-1（#486）追加 `host.identity`、`host.sessions` 两把声明类键，只声明、无探针）：

| 键 | 含义 | 需求方（今天/将来） | 供给方如何回答 |
|---|---|---|---|
| `host.concerto` | 宿主注入的 `ensureConcerto`（git 闸 + 建副本） | `submit`、`dispatch`、`rule` | 只能结构声明（probe 会真的建副本 = 有副作用，不做） |
| `host.cancel` | 宿主 runtime 的 `cancelIssue` | `cancel` | 结构声明 |
| `host.subagents` | 子会话执行器（起会话） | `dispatch` | 结构声明 + 一次真起会话（P1） |
| `host.watcher` | `ensureWatcher` / `runScan` | `watch` | 结构声明 |
| `host.github` | `loadSessionGithub`（会话 GitHub 绑定） | `pr`、`autoMerge`、`publish`、`linkRemote`、`watch` | 结构声明 + `gh auth status`（P6，见 3.6） |
| `host.identity` | 调用方会话身份（`sessionIdOf(ctx.exec.agent)` 非空，A4-1 新增） | `pr`、`autoMerge`、`publish`、`linkRemote`、`watch` | 只能声明（DECLARE_ONLY，无探针）：`capabilitiesOf` 每次调用派生 |
| `host.sessions` | 宿主注入的会话服务 `sessionController`（投递唤醒，A4-1 新增） | `messenger` | 只能声明（DECLARE_ONLY，无探针）：in-process 由面表自动 ok，headless 判 false |
| `git.write` | 能在工作区里真写一个提交 | `submit`、`dispatch`、`merge`、`cancel(removeCopy)` | **实测**（P2） |
| `gh.cli` | 本机 `gh` 可用且已登录 | `pr`、`autoMerge`、`publish`、`linkRemote` | **实测**（P6） |
| `drainer` | 有人正在消费队列 | 任何 `hostKind=codex-host` 上的唤醒 | **实测**（P5） |

另有两个键不属于「op 需求」，但属于同一张表（因为合并闸要用）：

| 键 | 用在哪 | 说明 |
|---|---|---|
| `sandbox.write` | 审校子会话能不能写盘 | 决定 `review.sandbox` 是实测还是查表（`lib/concerto-gates-merge.js:1306` 的 `source:'tier-lookup'`） |
| `test.run` | 合并闸跑 `npm test` | 与 op 无关；写在表里是为了让 `capabilities` op 一次报全 |

**不做的**：不给 `needs` 写「可选」标记，不给它写优先级 —— 需求就是硬需求，可选的东西不叫需求。也不在 `lib/ops.js:149` 的 `OPS` 数组里加字段：那张表是**对外契约**（`lib/mcp.js:41` 直接把它变成 MCP `tools/list`，多一个字段就多一份对外承诺，而且 `lib/mcp.js:41` 的 `opsToolSpecs()` 要额外处理它）。需求表是**内部实现细节**，放在新文件里，`OPS` 一个字不动。

### 2.2 `provides(kind)`：供给侧的对象形状

```js
/**
 * @typedef {object} Provides
 * @property {string} hostKind      'dsh-inprocess' | 'hub-standalone' | 'codex-host'
 * @property {Record<string, boolean|undefined>} declared  手写声明（可缺项）
 * @property {Record<string, () => ProbeResult>} probes     实测器（可缺项，缺 = 该键判不了）
 * @property {number} [budgetMs]   本次求交允许花在 probe 上的总预算
 */
```

`declared` 与 `probes` 分开的原因只有一条：**声明可读、实测可核**。求交时**只有一个口径**，本节与 6.6 说的是同一件事：

- **有 probe** → 以 probe 为准：`ok:true` → `have`（`source:'probe'`）；`ok:false` → `missing{source:'probe'}`。此时 `declared[key] === true` 一个 `have` 都换不来（6.6 的第一条夹具钉的就是这个）。
- **没有 probe** → 这个键的 `declared` **只能**作为 `DECLARE_ONLY` 的声明被采信：在 `DECLARE_ONLY` 里 → `declared === true` 记 `have` 且 `source:'declare'`（调用方据此区分「我声明有」与「我测出有」），`declared === false` → `missing{source:'declare-false'}`；不在 `DECLARE_ONLY` 里又没有 probe → `unprobed`（判不了，按 2.5 拒），既不算 `absent` 也不算 `missing`。

今天有的两个现成来源直接搬进来：

- in-process：`lib/adapters/dsh.js:14` 的 `caps` 映射成 `declared`（`tools→host.subagents`、`sandbox→sandbox.write`、`interrupt→host.cancel`、`memory/persist` 今天无人消费，暂不映射，映射表写在 `lib/capabilities.js` 里并配一条自检断言「每个 caps 键都有去处或明确标 unused」）。
- hub：`lib/concerto-hub.js:382` 的 `adapterMap` 提供 `probe`；`lib/mcp.js:183` 拿到的 `ctx` 里有没有 `ensureConcerto`/`cancelIssue` 决定 `declared`。

### 2.3 求交函数：签名、入参、返回

```js
/**
 * 求交。纯函数：不碰 fs/git/网络，所有副作用都在传进来的 probes 里。
 *
 * @param {object} spec
 * @param {string[]} spec.need        需求键（来自 NEEDS[op]）
 * @param {Provides} spec.provides    供给（声明 + 实测器）
 * @param {string} [spec.op]          当前 op 名，仅用于回执文案
 * @returns {{
 *   ok: boolean,
 *   code: 'CAPS_MISSING' | 'CAPS_UNPROBED' | 'HOST_DEPS_MISSING' | null,
 *   need: string[],
 *   have: string[],
 *   missing: Array<{ key: string, source: 'absent'|'probe'|'declare-false' }>,
 *   unprobed: string[],
 *   ran: Array<{ key: string, ok: boolean, ms: number, reason?: string }>
 * }}
 */
export function resolveCapabilities({ op, need, provides }) { ... }
```

返回结构就是 backlog 里那条验收要的 `{ ok, code, need, have }` 再加三个诊断字段。`missing` 是数组而不是 `true`，因为 backlog 明文要求「缺项要能点名缺的是哪个方法，不是一句 MISSING」。

**求交规则（顺序即优先级，逐条写死）：**

1. `need` 为空 → `{ ok:true, code:null }`，**不调用任何 probe**（省掉绝大多数 op 的开销；这也是「未声明需求的 op 行为零变化」的机制保证）。
2. 对每个 `key`：有 `probes[key]` → 调它，结果进 `ran`；`ok:true` → `have`，`ok:false` → `missing{source:'probe'}`。
3. 没有 probe 但 `declared[key] === true` 且该键在 `DECLARE_ONLY` 里 → `have`，`source:'declare'`（记在 `ran` 里，`reason:'declared'`）；不在 `DECLARE_ONLY` 里的键落到规则 5。
4. 没有 probe 且 `declared[key] === false` **且该键在 `DECLARE_ONLY` 里** → `missing{source:'declare-false'}`；不在 `DECLARE_ONLY` 里的键落到规则 5（与规则 3 同一道守卫 —— 否则 `declared:false` + 不在 `DECLARE_ONLY` 会在这里被判成「没有」，与 2.2、6.6 的「只看 `DECLARE_ONLY`」相反）。
5. 都没有 → `unprobed`（**不是** missing：判不了和没有是两件事，第 1.5 节第三处的教训）。
6. 汇总：`missing.length` → `code` 按 2.5 的映射取；否则 `unprobed.length` → `code:'CAPS_UNPROBED'`；否则 `ok:true`。

**总预算**：`budgetMs`（默认 1500ms，可用 `CONCERTO_CAP_BUDGET_MS` 覆盖）。超预算的 probe 结果记 `{ ok:false, reason:'timeout' }` 并落进 `missing{source:'probe'}` —— 超时按失败处理，**不按「未知」放行**。理由：probe 都是本机操作（真写一个文件、真跑一个空进程），1500ms 内做不完说明这台机器此刻不正常，这本身就是个应当上报的事实。

### 2.4 插在哪一层、谁调用

**插在 registry 里面，`run()` 的第三个位置**——`lib/ops.js:432`：

```js
async run(name, args, ctx = {}) {
  const key = canonicalOp(name);
  const impl = impls.get(key);
  if (!impl) return { ok: false, text: ... };                    // :433-436 原样
  for (const field of meta?.required ?? []) { ... }              // :437-442 原样
  // ↓ 新增：能力闸（唯一插入点）
  const caps = capsGate(key, ctx);                               //   need=NEEDS[key] ?? []
  if (!caps.ok) return degradeReceipt(key, caps);                //   不执行 impl
  try { const out = await runFn(args ?? {}, ctx); ... }           // :443-449 原样
}
```

**为什么必须在这里，而不是每个 op 里各判一遍：** op 的入口一共 **4 个文件 7 处 `opRegistry.run(` 调用点**（`rg -n 'opRegistry\.run\(' lib/`），加上 `lib/ops.js` 自检里 5 处 `reg.run(`（同一个 `createOpRegistry()` 实例，走同一个 `run()`）—— 全部经过 `opRegistry.run`：

| 入口 | 文件:行 | 面 |
|---|---|---|
| 进程内工具（DSH 插件里的 `code_op`） | `lib/tools-op.js:254` | Agent |
| 面板 HTTP 动作 | `lib/web-server-actions.js:176`（另有 `:133`/`:143`/`:160` 三条快捷路径） | Web GUI |
| hub / MCP（无宿主） | `lib/mcp.js:183` | 外部 Agent |
| 工具层自检 | `lib/tools-demo.js:22` | 自检 |
| registry 自检 | `lib/ops.js:501`（首处，共 5 处 `reg.run(`） | 自检 |

一处插入，五个入口同时受保护；任何新增入口只要走 `run()` 就自动受保护。这就是「新增 op 不绕过」的机制：**新 op 想跑，必须经过 `run()`；`run()` 读 `NEEDS[key]`，表里没有就是零需求（放行），表里有就必须有对应的 `have`。**

**谁来提供 `ctx.capabilities`（供给）**：

- 插件进程（`lib/tools-op.js:254` 那条）不传 —— 由 `lib/capabilities.js` 的 `capabilitiesOf(ctx)` 从 `ctx`（`{ dir, exec, agent }`）就地推出 `declared`（`typeof ctx.exec?.ensureConcerto === 'function'` 之类），并挂上 in-process 的 probe 表；结果按 `ctx.exec` 对象做 `WeakMap` memo，一次请求只探一次。
- hub 进程（`lib/mcp.js` 的 `createHeadlessRun` 那条）**不再一律 false**（A4-3 #488 改）：声明类键（`host.*`）仍按 `headlessProvides()` 显式 false；有探针的键（`git.write` / `gh.cli` / `drainer`）由 `probeAll({ cwd: workDir })` 实测、经 `providesFromProbes()` 覆盖，按 workDir 缓存 `HEADLESS_CAPS_TTL_MS`（60s），探针抛错回落全 false（fail-closed）。不传 `sent` ⇒ `drainer` 恒 `NO_DRAINER`（未注入消费证据 = 未实测，fail-closed），本面实测为 true 的只有 `git.write` / `gh.cli`。详见 `docs/mcp-a2a-design.md` §九「hub 面 provides」。
- 面板那条（`lib/web-server-actions.js:176`）与插件同源，走同一个 `capabilitiesOf`。

**不做的**：不让 `createOpRegistry()` 的构造函数收 `capabilities` —— 那样每个调用点都要记着传，漏传就静默退化（今天 `lib/concerto-dispatch-caps.js:13` 的「未知放行」就是这么来的）。改成「从 `ctx` 现推 + memo」，调用方零改动。

### 2.5 降级码：只新增一个，绝不重命名

backlog 的验收要求是 `OP_DEGRADED { missing: ['drainer'] }`。**不采用 `OP_DEGRADED` 这个新码**，理由是仓库已有一条硬规则：现有降级码不许重命名（本单任务书原文「不重命名现有降级码」），而「新增一个总括码、把原有码全塞进 data」等价于重命名所有码 —— 所有按 `code` 分支的既有调用方（`test/concerto-hub.test.mjs:1316` 那张表、`lib/mcp.js:204` 的审计留痕）都会踩空。

改成：**`code` 沿用既有词表，`missing` 带在 `data.capabilities` 里。**

| 缺的键 | `code` | 为什么是这个码 |
|---|---|---|
| `host.*`（七个，含 A4-1 的 `host.identity`/`host.sessions`） | `HOST_DEPS_MISSING` | 语义完全一致：宿主注入的东西这里没有。只把「事后回填」换成「事前点名」 |
| `git.write`、`gh.cli`、`sandbox.write` | `CAPS_MISSING` | 与 `lib/adapters/index.js:46` 同码同义（能力缺项），`missing[]` 同形状。`host.subagents` 不在此列 —— 它是上一行五个 `host.*` 之一，只能有一个码 |
| `drainer` | `NO_DRAINER` | 与 `lib/concerto-hub.js:967` 同码；今天它是 adapter 出口的常量断言，前移后变成 precheck 结论 |
| 有 `unprobed`（判不了） | `CAPS_UNPROBED` | **唯一新增码**。语义是「不知道该不该跑」——与 `missing`（知道跑不了）分开，否则又回到 1.5 的静默放行 |

`capabilities` op（第 6.3 节）的返回里把 `missing` 与 `unprobed` 一起报，backlog 要的那条验收读的是它，而不是要 `run()` 换码。

**多条缺项同时出现时怎么取 `code`（`pr` 的 `['gh.cli','host.github','git.write']` 三项全缺就是这种情形）**：按 `HOST_DEPS_MISSING` > `CAPS_MISSING` > `NO_DRAINER` 取第一个命中的。理由只有一条 —— **先用既有码**：按 `code` 分支的既有调用方（`test/concerto-hub.test.mjs:1316` 那张表、`lib/mcp.js:204` 的审计留痕）全按老词表写，这样 `autoMerge`/`publish` 的对外码与今天一致。**唯一的例外是 `pr`**：它今天在空工作区回 `NOT_A_REPO`（`test/concerto-hub.test.mjs:1333`），而它的三个 need 全缺、按本段优先级会落 `HOST_DEPS_MISSING` —— 这是**本节优先级规则下唯一一处有意换码**，别当成「零变化」读（另一处换码 `merge` 不来自本规则，来自「今天它在 `NO_ISSUE` 就返回、A1c 后是前置拒」，见 A1c 验收）。不许改成「取 `missing[0]`」：那等于让 `NEEDS` 的书写顺序决定对外契约，实现者调一次数组顺序就静默改一次码。

**fail-closed 方向**：`unprobed` 非空即拒（`ok:false`）。今天 `lib/concerto-dispatch-caps.js:13` 的「未知放行」是**派单侧**的语义（软能力，用户拍板），**执行侧**不能沿用 —— 执行侧放行意味着「不知道能不能跑也去跑」，跑一半写坏磁盘的空间比派单大。两者的差别写进代码注释，免得后人以为两处不一致是 bug。

### 2.6 「统一在一处产生」的不变量，以及怎么被机器盯住

三条不变量，每条配一条自检（跑在 `lib/capabilities.js` 的 `demo()` 里，`node lib/capabilities.js` 一条命令即验）：

1. **键的封闭性**：`NEEDS` 里出现的每个键都在 `CAP_KEYS` 里；`CAP_KEYS` 里每个键要么有 probe，要么在 `DECLARE_ONLY` 集合里并写明理由。→ 防「实现里现造字符串」与「声明了需求但没人能回答」。
2. **op 的存在性**：`Object.keys(NEEDS)` 的每一项都在 `OPS` 的 27 个名字里（`lib/ops.js:149`）。→ 防拼错 op 名，导致闸静默失效（`canonicalOp` 只认别名，拼错的名字在 `impls.get` 那一步就已经返回 unknown op，闸根本没机会跑）。
3. **覆盖性**：`OPS_NO_HOST` 里 code 为 `HOST_DEPS_MISSING` 的每一条 op，`NEEDS` 都必须有它且键集合非空。→ 这条把「无宿主表」与「需求表」焊在一起：以后谁发现新的宿主依赖，改 `OPS_NO_HOST` 会立刻红，逼他改 `NEEDS`，而不是像今天这样只改测试常量。

第 3 条的不变量需要 `lib/capabilities.js` 能读到那张表 —— 它是 `test/concerto-hub.test.mjs:1316` 的测试常量。**做成一条测试，而不是让库去 import 测试**：`test/capabilities.test.mjs` 里读 `OPS_NO_HOST` 的等价断言（或者把常量提到 `test/fixtures/ops-no-host.mjs` 两边共用，这比分叉两份表更好）。选后者。

### 2.7 27 条 op 的需求表草案（A1c 要照抄的表）

这张表就是 A1c 落地时 `NEEDS` 的内容（A4-1（#486）按 A4 设计 §2.5 补齐 `messenger` 与五条 op 的 `host.identity`）。**A1a/A1b 期间它是空的**。按 `OPS` 现数（§1.9⑦）的 27 条这样分配：显式列出 **12 行**（11 条带键 + `mergeStatus` 的 `[]`），其余 **15 行**归并成最后一行，12 + 15 = 27。写 `[]` 的 16 条（`mergeStatus` + 其余 15 条）永远不填（零需求），写键的 **11 条**是 A1c/A4-1 的正文 —— 两处表外例外按纪律 5/6 已决（`regress`、`rule`），别当成「零需求就是永远不用管」。

| op | `needs`（A1c 填） | 依据（读实现得出） |
|---|---|---|
| `submit` | `['host.concerto','git.write']` | `host.concerto` 是建副本那步（`lib/mcp.js:184-186` 的注释点名 `ensureConcerto`）；副本建完还要在副本里落第一个提交 |
| `dispatch` | `['host.concerto','host.subagents','git.write']` | 同上 + 起子会话；少了 `host.subagents` 时应当明确说「能建副本但起不了会话」，而不是整条 `HOST_DEPS_MISSING` |
| `cancel` | `['host.cancel']` | `cancelIssue` 由宿主 runtime 注入（`lib/concerto-core-guard.js:15` 同族） |
| `merge` | `['git.write']` | 合并闸三道 + `git merge --no-ff`；空工作区时它在 `NO_ISSUE` 就返回了，所以今天看不出这条需求 |
| `mergeStatus` | `[]` | 只读判漂移 |
| `messenger` | `['host.sessions']` | 投递唤醒走宿主会话服务 `sessionController`（A4-1 补表） |
| `pr` | `['gh.cli','host.github','git.write','host.identity']` | `gh` 提 PR + 会话 GitHub 绑定（`loadSessionGithub`）+ push + 调用方会话身份（A4-1 追加） |
| `autoMerge` | `['gh.cli','host.github','host.identity']` | 排队合并，不需要本地写 git；仍要调用方会话身份（A4-1 追加） |
| `publish` | `['gh.cli','host.github','host.identity']` | 同上（A4-1 追加） |
| `linkRemote` | `['host.github','host.identity']` | 只绑号，不动远端；仍要调用方会话身份（A4-1 追加） |
| `watch` | `['host.watcher','host.github','host.identity']` | 本地监听跑得动（零需求那半）+ GitHub 轮询那半要绑定与 watcher；仍要调用方会话身份（A4-1 追加） |
| `rule` | `['host.concerto']` | `lib/tools-concerto.js:109` 的 `add` 分支调 `deps.ensureConcerto`（#470 已决补表，见纪律 6） |
| 其余 15 条 | `[]` | 台账 / 知识 / 文件系统 / 外部服务，均由实现自己报业务码 |

六条填表纪律：

1. **只填「缺了会静默写坏东西」的键。** 纯读 op 一律空：多一个 need 就多一次 probe，多一次误拒机会。
2. **一条 op 的 needs 里不许出现 `host.*` 与 `git.write` 之外的组合歧义** —— 即「要么缺会话、要么缺盘」，不许出现「缺盘但也可能只是缺会话」这种含糊项。`dispatch` 那三键是唯一的三项组合，因为它真的同时需要三件东西，而且回执要能点名是哪一件。
3. **`bindAssignments` 不进表**（见 1.8）：`UNAVAILABLE` 是外部服务状态，把它塞进 `NEEDS` 会让「没装 botharness」看起来像「宿主能力不足」。
4. **`openItemVerify` / `openItemClear` 不进表**（见 4.1）：它们的拒绝理由是授权，不是能力。
5. **`regress` 是表外的已知不一致 —— 已决（#470）：不补表。** `regress` 在 `NEEDS` 里保持零需求，`OPS_NO_HOST` 里 `ok:true` 保留；2.1 的 `git.write` 需求方清单已删去 `regress`（它只是台账复制，不是 git 写）。别再回头给它加键。
6. **`rule` 是第二处「半条需求」—— 已决（#470）：补 `['host.concerto']`。** `lib/tools-concerto.js:109` 的 `add` 分支调 `deps.ensureConcerto`，所以 `rule` 进 `NEEDS`（缺口在表里被覆盖，不只靠文档记着）；无宿主侧 `rule` 因此从 `ok:true` 变 `HOST_DEPS_MISSING`（`source:'precheck'`），`list`/`remove` 也随 op 一并被前置拦下，`opsArgs.rule` 仍是 `{}`。

### 2.8 求交的调用代价，以及 memo 的边界在哪

求交插在 `run()` 的入口，而 `run()` 是**每次工具调用**都走的路径（5 个入口，见 2.4）。所以它的代价必须算清楚，否则「加了一层闸」会变成「每次调用多 2 秒」。

| 情形 | 额外开销 | 说明 |
|---|---|---|
| `NEEDS[op]` 为空（27 − 11 = 16 条 op） | 一次对象属性读 + 一次 `Array.isArray` | 微秒级。`NEEDS` 是冻结对象，V8 走内联缓存 |
| 有 need，`provides` 已 memo（同一请求内第二次调用） | 一次 `WeakMap.get` + 12 次集合查 | 微秒级 |
| 有 need，`provides` 未 memo（本请求第一次） | 全部 probe 的耗时之和，上限 `budgetMs`（默认 1500ms） | 只有第一次贵。P2/P3/P6 都是执子进程，各 100–800ms |

memo 的键选 `ctx.exec`（插件/面板路径）或 `createHeadlessRun` 闭包里的固定对象（hub 路径），**不用 `ctx` 本身**：`ctx` 每次都新建（`lib/tools-op.js:254` 的调用点每次拼一个新对象），按 `ctx` 存等于永不命中。用 `WeakMap` 是为了让执行器对象被回收时 memo 自然消失，不需要任何清理代码。

memo 的**明确不覆盖**的三件事：

1. **不跨请求**（3.7）：下一个 `run()` 会重新探。慢，但不会拿一小时前的磁盘状态做判断。
2. **不跨进程**：hub 与插件各探各的。它们的 `hostKind` 本来就不同。
3. **不跨 `hostKind` 切换**：同一个 `ctx.exec` 对象理论上不会换 `hostKind`，但如果发生了（测试里会），memo 里存了 `hostKind` 并在命中时比对，不一致就重探。

一个**已知的性能上限**：`dispatch` 的 needs 是三项，其中 `git.write` 与 `host.subagents` 都要探，意味着每次派单请求多 100–600ms。这个代价接受（派单本来就是秒级操作），但写进 `ponytail:` 注释：如果哪天派单变成高频操作，把 `git.write` 的结果按「工作区路径 + 分钟级 TTL」缓存到 `.Concerto/` 下即可 —— 现在就做属于过度设计。

---

## 三、probe 契约：每条能力怎么实测

五条硬要求（任务书点名）+ 一条 `gh.cli`。每条统一给：**键 / 怎么测 / 通过判据 / 预算 / 撒谎反例（如果执行器撒谎，probe 凭什么红）/ 误报风险**。

### 3.1 P1 `host.subagents`：in-process 会话创建

- **怎么测**：`sessionController` 四方法求交 —— `typeof c.get === 'function' && typeof c.listDescendants === 'function' && typeof c.start === 'function' && typeof c.send === 'function'`（`lib/executor.js` 的 dsh 执行器就是吃这四个方法干活；`lib/concerto-core-guard.js:15` 记录了 `opRegistry.run` / `ctx.get('agents')` / `cancelIssue` 是同族依赖）。**四缺一即 `ok:false`，`missing` 里点名缺的那个方法名**。
- **通过判据**：四方法齐 → `ok:true`。不做「真起一个会话」的冒烟：起会话有副作用（会话会把句柄、审批、后续轮次都带出来），一个只读探针不该起会话。这一条属于「只能结构声明」的能力，`source:'declare'`。
- **撒谎反例**：执行器自报 `caps: { sandbox:true }` 但对象上只有 `get`/`listDescendants` —— 求交在 `start` 上红，`missing:['start']`。**probe 不看它自报的 `caps`**（那是声明位），只看对象上真有哪几个方法。
- **误报风险**：方法存在但内部抛错（比如 `start` 依赖一个没配的服务）。这一层 probe 判不出来，由派单那一步的真实失败兜（`lib/concerto-dispatch-send.js` 起会话失败本来就有回执）。设计上认：**探测只回答「接口形状对不对」，不回答「跑起来顺不顺」**。

### 3.2 P2 `git.write`：真 git 写

- **怎么测**：在 `os.tmpdir()` 下 `mkdir` 一个临时目录 → `git init -q` → 写一个 `probe.txt` → `git add` → `git -c user.email=probe@local -c user.name=probe commit -qm probe` → `git rev-parse HEAD` 取到 40 位 sha → 整目录删掉。全程一行 `execFileSync`；任何一步非 0 退出或无 sha → `ok:false`，`reason` 带原始 stderr 尾部。
- **通过判据**：拿到 40 位 sha。
- **预算**：500ms（冷盘上 `git init` + 一次 commit 通常 <100ms，500ms 足够；写 `ponytail:` 注释认这个上限）。
- **撒谎反例**：宿主宣称「我在 git 仓里、能写」但 `git` 不在 PATH（`lib/mcp.js` 侧 `HOST_DEPS_MISSING` 覆盖不到的另一种缺法）→ commit 直接 ENOENT，probe 红。另一个反例：仓库在但文件系统只读（网络盘、只读挂载）→ `init` 成功、`add` 成功、commit 失败，probe 红在最后一步 —— 这正是「提交不了的地方不能派单」。
- **误报风险**：临时目录不可写（沙箱把 `/tmp` 收了）。此时 probe 报的是真结论（这台环境写不了），但会让 `submit` 在这个环境里全部被拒。缓解：`CONCERTO_CAP_DIR` 可覆盖探针目录；回执的 `reason` 里带上探针用的目录路径，人一眼能看出是环境问题还是盘坏了。

### 3.3 P3 `test.run`：新进程 `node --test` 真 exit code

- **怎么测**：`execFileSync(process.execPath, ['-e', 'process.exit(0)'])` —— 起一个真进程，成功后**再**起一个真失败的：`execFileSync(process.execPath, ['-e','process.exit(1)'])` 并断言它非 0 退出。两次都要能分辨「进程起来了且退出码对」与「进程根本没起来」（`ENOENT`/`EPERM`）。
- **通过判据**：成功样本 exit 0，失败样本 exit ≠ 0（且不是 spawn 错误）。只测成功样本的探针会被「`process.execPath` 是个壳，什么都不执行也返回 0」骗过；两个样本一起测才排除「退出码恒 0」的执行环境。
- **预算**：800ms（两次起进程）。
- **撒谎反例**（本仓最狠的一条）：Windows 受限沙箱拦 named pipes，Node 的 `child_process` 默认 `stdio:'pipe'` → `node --test` 一律 `EPERM`（`lib/executor.js:251-259` 的注释写的就是这件事）。**执行器自报「我能跑测试」，probe 在这里红**，而且还量出了第二件事：**这个沙箱档位是不是真的拦子进程**。
- **与 `sandbox.write` 的关系**：这两条是同一台机器上两个不同的问题 —— `test.run` 问「能不能起进程」，`sandbox.write` 问「能不能写盘」。审校子会话被钉 read-only 时，前者通常 false、后者 false；钉 workspace-write 时前者 false（仍拦 pipe）、后者 true。分开测，才能解释 `lib/concerto-gates-merge.js:1306` 那句「该档必然拦 named pipes」到底是不是真的。
- **误报风险**：机器负载高导致 800ms 超时。按 2.3 的规则超时判 missing，会误拒。这条**接受**（拒一次比放一次过便宜），但 `reason:'timeout'` 要原样回给调用方，人能一眼分辨。

### 3.4 P4 `sandbox.write`：能不能真写盘

- **怎么测**（这是本节最需要谨慎的一条）：**必须在被观测的沙箱档位内部执行，不能在被观测进程里执行。** 手段是把探针当成一次子会话调用跑：

  ```js
  // 由派单侧在钉住沙箱之后调用，探针本身是一次最小 write
  const probe = await agents.get(childId)?.tools?.bash?.({ command: 'node -e "require(\'fs\').writeFileSync(probePath, \'x\')" ' });
  ```

  更稳的形态：不起 bash，直接调该会话的文件写工具（沙箱投影按会话收权，工具级也会拦）。判据 = 「写入成功，且随后能从**沙箱外**读到那个文件」—— 只断言「调用没报错」不够，沙箱可能静默丢弃。

- **为什么今天测不了，以及为什么它仍然可测**：档位的来源是 `lib/concerto-dispatch-send.js:432`（`sandboxMode || (isMetaRole(wantRole) ? 'read-only' : '')`）+ `lib/executor.js:286` 的 `session.append('sandbox/mode', { mode })` —— **档位是插件算的、经宿主事件落下去的**；宿主认的杠杆就是这个事件（`lib/executor.js:229` 注释：`dsh-sandbox-policy` 的 `setSandboxMode` 就是 append）。所以「能不能写盘」不是宿主的静态属性，而是**这个会话被钉成什么档**的运行时结果 —— 但它**可以被测**：钉完之后在那个会话里试写一次，结果写进 `review.sandbox`。

  这也直接回答了 `lib/executor.js:263` 那个 `sandboxBlocksSpawn(mode)` 的问题：它今天是**查表**（`SANDBOX_MODES.includes(mode)`，`source:'tier-lookup'`），查的是「这一档按设计应当拦什么」。probe 要做的是把「按设计」换成「实测」：钉完 → 试 spawn 一次 `node -e 0` → 记 `spawnBlocked` 的真值。

- **通过判据**：`write-ok`（真写上且读回）→ `have`；`EPERM`/`EACCES` → `missing{source:'probe'}`；探针没能跑（会话拿不到工具）→ `unprobed`。
- **撒谎反例**：插件自报 `sandboxPinned:true`、台账写着 `TRUSTED:read-only`，但 `session.append` 实际抛了（`lib/executor.js:288` 的 `catch` 返回 `false`，只回一句「钉不上」）→ 宿主此刻是 `danger-full-access`，探针**写盘成功** → probe 报 `have`，与台账的「只读」矛盾。**这个矛盾必须报出来**：`review.sandbox` 里同时记 `declaredMode` 与 `probedWrite`，不一致时合并闸按「钉不住」处理（今天的 `lib/concerto-gates-merge.js:1342` 已经对 `spawnBlocked !== true` 报 `REVIEW_PARTIAL`，口径一致）。
- **误报风险**：探针文件写到了 workspace 外（被判为越权）而沙箱本身是好的。探针路径必须落在该会话的 workspace root 内，且用一次性名字（`.Concerto/probe-<rand>.tmp`），跑完删掉。

### 3.5 P5 `drainer`：证明有进程在消费队列，而不是「配置了」

这是本节唯一有**因果**要求的一条：必须观测到「我放进去的东西被**别人**取走了」。

- **怎么测**（三步，都是本机、无网络）：

  1. **入队一个带 nonce 的探针**：`enqueueMessage({ threadId, message: '<wakeTextFor 形状> nonce=<24 位随机>' })` —— 复用 `lib/concerto-hub.js:951` 那条真实路径，**不用另一套写队列的代码**（否则测的不是它）。
  2. **有界等待 ack**：轮询同一个 thread 的 rollout / 会话状态，看 nonce 是否出现在**对方产出**里；同时看队列文件里那条探针是否被移走/标记已消费。两条任一成立即 `ok:true`。
  3. **超时判定**：`min(2000ms, budgetMs)` 内两条都不成立 → `ok:false, reason:'no-consumer'`。

- **通过判据**：nonce 出现在对方产出里（最强证据），或队列条目被消费（次强）。**不接受**「队列文件里我写的那行还在但格式对」「daemon 进程存在」这类间接证据 —— 那正是 #389 之前骗人的那套。
- **撒谎反例**：`codexAdapter.send` 回 `delivered:'started'`（旧行为）而队列没人消费 → 探针的 nonce 永远不会出现在对方产出里，超时红。这条 probe 就是 #389 那个 bug 的**回归测试**：把 `lib/concerto-hub.js:967` 改回旧口径，P5 立刻红。
- **误报风险**：收件方在线但忙（在跑一轮很长的任务），2000ms 内没轮到读信箱 → 误判无 drainer。缓解：探针**只对 `hostKind=codex-host` 且该 thread 当前 `probe` 为 `idle`** 时执行（`lib/concerto-hub.js:484` 已经能给出 `idle`）；`busy` 时返回 `unprobed{reason:'busy'}` 而不是 `missing`。这条比「一律再等 2 秒」便宜，也不误伤。
- **上限**：探针会真的往队列里塞一条消息（收件方会读到一条无意义的口令）。用固定的探针标记（`[probe]` 前缀）让对方侧容易忽略；`ponytail:` 认这个副作用，不另造「干跑入队」通道（那通道本身就不被测）。

### 3.6 P6 `gh.cli`（补一条，因为它就是「声明与实测」的同一类）

- **怎么测**：`execFileSync('gh', ['auth', 'status', '--json', 'hosts'])` 或 `gh auth token` 取到非空 token。前者不落凭据、只问答状态，优先。
- **通过判据**：退出 0 且至少一个 host 已登录。`gh` 不存在（ENOENT）→ `missing{source:'probe'}`；存在但未登录 → 同样 `missing`（今天 `lib/ops.js` 的 `pr` 会走到 `gh` 报错，那是**执行期**才发现）。
- **撒谎反例**：配置里写了 `prRepo`、`github` 绑定齐全，但 `gh` 没有 token —— 今天 `pr` 会跑到一半失败，现在前置直接点名 `missing:['gh.cli']`。
- **误报风险**：`gh` 已登录但那个 token 对目标仓库没权限。这一层 probe 不做（要真调一次 GitHub API，有网络与速率代价），属于**已知上限**，由 `pr` 的失败兜底，并在 `capabilities` 回执里标明 `source:'declare'` 而非 `probe`。

### 3.7 probe 的通用约定

- **纯读优先**：能用「查结构 / 跑空进程 / 读状态」回答的，不写盘、不建副本、不起会话。P2/P4/P5 必须产生副作用，各自的清理步骤写在实现里（P2 删临时目录、P4 删探针文件、P5 只塞一条带标记的消息）。
- **结果 memo**：一次请求内同一 `provides` 对象只探一次（`WeakMap`）。**跨请求不缓存** —— backlog 边界明写「不做动态重探活」，反过来也不做「缓存到进程退出」，否则一次冷启动的失败会粘住整个进程的生命周期。
  （A4-3 #488 的例外：hub 无宿主面按 workDir 缓存实测 provides，TTL 60s 到期重探，不是进程级粘住；见 `docs/mcp-a2a-design.md` §九。）
- **失败不抛**：probe 抛异常一律折成 `{ ok:false, reason }`（与 `lib/executor.js:288` 「钉不上就 false」同风格）。
- **可关**：`CONCERTO_CAP_PROBES=off` 关掉全部 probe，此时所有非 `DECLARE_ONLY` 的键判 `unprobed`（即执行侧 fail closed）。这个开关是给「probe 本身出问题」准备的逃生口，不是给「我想绕过闸」准备的 —— 关掉它的后果是大部分 op 拒绝执行，没人会想常驻这个状态。

### 3.8 六段伪码（A1b 照此实现）

每段都按「返回 `{ ok, reason?, ms }`」的统一形状写，外层由 `resolveCapabilities` 打时间戳与预算。共同约定：`execFileSync` 带 `timeout`，`cwd` 一律显式给，**不许继承 `process.cwd()`**（否则 probe 会被工作区的 hooks 影响）。

**P1 `host.subagents`（结构求交，无副作用）**

```js
export function probeHostSubagents(ctx) {
  const c = ctx?.agents;                       // 与 lib/executor.js 的 dsh 执行器同一入口
  if (!c) return { ok: false, reason: 'agents 未注入' };
  const need = ['get', 'listDescendants', 'start', 'send'];
  const miss = need.filter((m) => typeof c[m] !== 'function');
  return miss.length ? { ok: false, reason: `缺方法：${miss.join(',')}`, missing: miss } : { ok: true };
}
```

**P2 `git.write`（真写一个提交，自己清理）**

```js
export function probeGitWrite({ dir = capDir(), budgetMs = 500 } = {}) {
  const tmp = mkdtempSync(join(dir, 'cap-git-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'probe', GIT_AUTHOR_EMAIL: 'probe@local',
                GIT_COMMITTER_NAME: 'probe', GIT_COMMITTER_EMAIL: 'probe@local' };
  const run = (args) => execFileSync('git', args, { cwd: tmp, env, timeout: budgetMs, stdio: 'pipe' });
  try {
    run(['init', '-q']);
    writeFileSync(join(tmp, 'probe.txt'), 'probe\n');
    run(['add', 'probe.txt']);
    run(['commit', '-qm', 'probe']);
    const sha = String(run(['rev-parse', 'HEAD'])).trim();
    return /^[0-9a-f]{40}$/.test(sha) ? { ok: true } : { ok: false, reason: `sha 形状不对：${sha}` };
  } catch (e) {
    return { ok: false, reason: tailOf(e.stderr, 200) || e.message };   // 原始 stderr 尾部，不改写
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
```

**P3 `test.run`（两个样本，缺一不可）**

```js
export function probeTestRun({ budgetMs = 800 } = {}) {
  const spawnOk = () => execFileSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: budgetMs, stdio: 'ignore' });
  const spawnFail = () => { try {
      execFileSync(process.execPath, ['-e', 'process.exit(1)'], { timeout: budgetMs, stdio: 'ignore' });
      return false;                            // 没抛 = 退出码恒 0 的执行环境
    } catch (e) { return typeof e.status === 'number' && e.status !== 0; } };
  try { spawnOk(); } catch (e) { return { ok: false, reason: `起进程失败：${e.code ?? e.message}` }; }
  return spawnFail() ? { ok: true } : { ok: false, reason: '退出码恒 0（执行环境不可信）' };
}
```

**P4 `sandbox.write`（必须在被观测会话内部执行）**

```js
export async function probeSandboxWrite({ agents, childId, root }) {
  const s = agents?.get?.(childId);
  if (!s?.tools?.write) return { ok: false, unprobed: true, reason: '会话拿不到写工具' };
  const p = join(root, `.Concerto/probe-${randomUUID()}.tmp`);   // 必须落在该会话的 workspace root 内
  try {
    await s.tools.write({ path: p, content: 'x' });
    if (!existsSync(p)) return { ok: false, reason: '写入未落盘（沙箱静默丢弃）' };  // 只断言没报错不够
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `${e.code ?? ''} ${e.message}`.trim() };
  } finally {
    try { rmSync(p, { force: true }); } catch { /* 只读档下删不掉是正常的 */ }
  }
}
```

**P5 `drainer`（唯一有因果要求的一条）**

```js
export async function probeDrainer({ hub, session, budgetMs = 2000 }) {
  const st = await hub.probeSession(session);
  if (st?.state === 'busy') return { ok: false, unprobed: true, reason: 'busy' };   // 忙不是缺 drainer
  if (st?.state === 'dead') return { ok: false, unprobed: true, reason: 'dead' };
  const nonce = randomUUID().slice(0, 8);
  const sent = await hub.poke({ session, recipient: session.recipient,
                                message: { id: `probe-${nonce}`, body: `[probe] nonce=${nonce}` } });
  if (sent?.awakened !== true) return { ok: false, reason: sent?.wakeError?.code ?? 'NO_DRAINER' };
  const hit = await waitFor(async () => outputContains(session, nonce), budgetMs);   // 有界等待对方产出
  return hit ? { ok: true } : { ok: false, reason: 'no-consumer' };
}
```

注意 P5 的两处细节：探针走的是**真实的** `hub.poke` 路径（不是另写一条入队），这样它测的一定是生产路径；`awakened !== true` 时直接把 `wakeError.code` 带出去 —— 也就是说 #389 之前的旧 adapter 会在这一步就红，不必等到超时（超时那一支是给「自报 started 但其实没人消费」的第二种谎言准备的）。

**P6 `gh.cli`（只问答状态，不落凭据）**

```js
export function probeGhCli({ budgetMs = 800 } = {}) {
  try {
    const out = String(execFileSync('gh', ['auth', 'status', '--json', 'hosts'], { timeout: budgetMs, stdio: 'pipe' }));
    const hosts = JSON.parse(out)?.hosts ?? [];
    return hosts.length ? { ok: true } : { ok: false, reason: 'gh 未登录任何 host' };
  } catch (e) {
    return { ok: false, reason: e.code === 'ENOENT' ? 'gh 不在 PATH' : tailOf(e.stderr, 200) };
  }
}
```

六段加起来不到 80 行有效代码（不含注释）。**这不是巧合**：能力实测一旦需要写超过百行，通常说明它在测「一个太大的东西」—— 要么拆细，要么承认它只能声明（进 `DECLARE_ONLY` 并写清理由）。

### 3.9 六条 probe 的账本（副作用 / 耗时 / 误报 / 缓解）

实现前先把这本账摊开，因为「probe 有副作用」是这套设计唯一真正需要授权的部分。

| probe | 副作用 | 典型耗时 | 会产生什么误报 | 缓解 |
|---|---|---|---|---|
| P1 `host.subagents` | 无 | <1ms | 方法在但内部抛（3.1 节的反例） | 不缓解，交派单真实失败兜 |
| P2 `git.write` | 临时目录 + 一个 commit（自己删） | 40–200ms | 临时目录不可写 → 全站 `submit` 被拒 | `CONCERTO_CAP_DIR` 可覆盖；`reason` 带探针目录路径 |
| P3 `test.run` | 两个子进程（无盘） | 60–300ms | 受限沙箱里必然红（**这是正确结论**，不是误报） | 不需要缓解；这正是它存在的理由 |
| P4 `sandbox.write` | 一个临时文件（自己删） | 20–100ms | 探针路径越出 workspace root → 判越权而非沙箱 | 路径固定为 `<root>/.Concerto/probe-<uuid>.tmp` |
| P5 `drainer` | 往别人队列塞一条带 `[probe]` 的消息 | 200ms–2000ms | 收件方忙 → 误判无 drainer | 只在 `probeSession === 'idle'` 时跑，`busy` 给 `unprobed`（3.5） |
| P6 `gh.cli` | 无（只读状态） | 100–800ms | `gh` 已登录但目标仓库无权限 → 假绿 | 已知上限，`source:'declare'` 标注（3.6） |

三条读法：

1. **只有 P5 有社交成本**，也只有它需要人点头（6.4 H4）。
2. **P2/P4 有存储副作用但都自己清理**；清理失败（只读档下删不掉）不算 probe 失败 —— 3.8 的 P4 里 `finally` 明确吞掉删除异常，理由写在那里。
3. **P3 的「沙箱里必然红」不是设计缺陷**。它是本设计里唯一一条能证明「审校沙箱真的拦子进程」的证据，而今天这件事只存在于 `lib/executor.js:251` 的注释里。把它从注释变成实测，是本设计最实在的收益之一。

---

## 四、三条红线

### 4.1 红线一：`approve` 与 `skip*` 永不对任何 adapter 开放

这两组参数是**人的否决权**，它们不是能力、不能求交、不能因为「宿主声明齐全」而放行。

- 身份闸已存在：`lib/concerto-review-identity.js:85`（`approvalIdentityOf`）、`:103`（`skipIdentityOf`）、`:131`（`writeScopeIdentityOf`），判据是「有插件标记」，或「会话头 `parentSession == null && origin !== 'subagent'`」（`:49`），其余一律 `unknown`。
- 留痕闸已存在：`lib/concerto-skip-policy.js:16`（`SKIP_KINDS = ['review','audit','test']`）、`:15`（`SKIP_TTL_MS` 7 天）、`:89`（`resolveSkip`：显式 / 绑定一致才继承 / 过期即失效）、`:47`（`skipBindingOf` 绑 `verdict`+`headSha`+`patchId`）。
- 两者的共同点：**写入方必须是根会话或插件铸的会话**。

capability 层要做的事只有一件：**保证自己的能力机制不会被用来绕过这两道闸**。具体三条：

1. `NEEDS` 里**不允许**出现 `approve`/`skip.*` 相关的键。前两节的键表里没有，以后也不加 —— 加进去的那一天，能力层就变成了授权层，而授权不能被「实测」决定。
2. 能力闸的插入点在 `run()` 的必填参数校验**之后**（2.4）—— 意味着 `skip*`/`approve` 的**形状**校验仍然先跑；但真正的**身份**校验在 `lib/concerto-gates-merge.js` 里（`lib/concerto-review-identity.js` 由它调用），在 op 层之上。能力闸不参与，也不短路。
3. hub 侧 `headlessRunContext`（`lib/mcp.js:163`）故意不给 `exec.agent.id` → 身份恒 `unknown` → 这两个参数在 hub 上永远无效。这条**不修**，也不要为了「让 MCP 也能 approve」去补 id：MCP 面没有人的在场证明。

### 4.2 红线二：保留 in-process fallback

「能力适配层」的失败模式不能是「谁也跑不了」。三条实现约束：

1. **零需求的 op 完全不受影响**：`NEEDS` 为空 → 不调 probe、不做任何检查（2.3 规则 1）。今天 **17 条** op 属于这一类（2.7 表外的全部，占 27 条的 63%；41% 是其中「今天 `ok:true` 的 11 条」子集的比例，不是零需求集合的比例）：`OPS_NO_HOST` 里 `ok:true` 的 11 条，加上今天各报业务码的 6 条（`mergeStatus`/`unmark`/`promote`/`bindAssignments`/`openItemVerify`/`openItemClear`）。它们的代码路径一行不改 —— 后 6 条尤其要盯：它们今天回 `NO_ISSUE`/`NOT_CANDIDATE`/`UNAVAILABLE`/`USER_ONLY`，正是最容易被前置闸误判成「能力不足」而改掉码的一批。这 17 条里还有一条不算真的零需求（`messenger` 的唤醒半，今天 `ok:true` 只因 `opsArgs` 没走到那半），见 1.8 表注与 2.7 纪律 6。
2. **`capabilitiesOf(ctx)` 必须能从今天已有的 `ctx` 推出 `declared`**，不能要求插件先改造再上报 —— 否则第一次上线时所有 op 都会因为「不知道」而 fail closed，等于用一次全站故障换一个设计。
3. **`unknown` 与 `absent` 在**声明**侧等价，在实测侧不等价**：`declared[key] === undefined`（没声明）+ 没有 probe → `unprobed`（拒）；有 probe → 以 probe 为准。**未接 probe 的第三方适配器在带 `needs` 的 op 上会被拒**（`CAPS_UNPROBED`，取码见 2.5 的优先级表）——这是**有意的全站一次性收紧，不设 `DECLARE_ONLY` 兼容期**：老插件要么显式提供 probe，要么在 `DECLARE_ONLY` 里声明该键（2.2），接上 probe 后立刻以实测为准、声明不再作数。

### 4.3 红线三：重入环用 origin 标记 + 在飞登记

能力层自身会诱发一类新环：probe 里发起一个动作 → 那个动作又走 `opRegistry.run` → 又求交 → 又 probe。

今天的现场：`lib/concerto-hub.js:833` 的审计包装 `tools[op.name] = async (args, principal) => { const out = await opImpl(...); recordOpsCall(...); return out; }` 里 `recordOpsCall`（`lib/mcp.js:204`）只写盘，不重入。但 `poke`（`:574`）会调 `adapter.send`，而 `send` 的实现里可能间接用到 op（`messenger` 那条路径就会）。所以约束写死：

1. **probe 不许调 op**：probe 只能用 `execFileSync` / 结构检查 / 已有 hub 内部函数（`enqueueMessage`、`readThread`）。这一条要落成断言：`test/capabilities.test.mjs` 里给 probe 注入一个「一被调用就抛」的 `opRegistry` 替身。
2. **在飞登记**：`capabilitiesOf(ctx)` 求交期间在 `ctx` 上挂 `Symbol.for('concerto.caps.inflight')`；重入时直接拿上一次的结果（`ok:false, code:'CAPS_UNPROBED', reason:'reentrant'`），不再探。
3. **origin 标记**：probe 产生的任何副作用（P5 的队列探针）带固定 origin 标记 `[probe]`，让审计留痕（`lib/mcp.js:204` 的 `runtime/ops-<日期>.jsonl`）能一眼分开「用户的调用」与「系统的自检」。这同时也是 `lib/concerto-review-identity.js:49` 那个 `origin` 词表的同族用法 —— 用同一个词表达同一件事。

### 4.4 隐患反思：按会咬人程度排序，每条给机制层收口

这一节是本文最该被抽查的部分。每条按「根源在哪 / 表面补丁长什么样 / 机制层怎么收口 / 可断言验收」四段写。**「表面补丁」那一段写出来是为了让人认出来它，不是为了做它。**

**H1（最会咬人）：probe 与闸之间是两条独立的时间线，能力可以在求交通过之后消失。**

- 根源：能力是**运行时事实**，闸是**一次判定**。`git.write` 在 `run()` 入口测出 `ok:true`，op 执行到第 3 秒时磁盘满了 —— 这个洞任何前置检查都堵不上。
- 表面补丁：给每条 op 加「执行后再验一次」。→ 这是把一次判定变成 N 次，仍然堵不上最后一毫秒，还多 N 倍 probe 开销。
- 机制层收口：**前置检查只负责给出正确的降级码，不负责保证成功**。op 自身的失败路径必须继续报自己的业务码（`NO_ISSUE`、`MERGE_CONFLICT`、`TEST_FAILED`…），能力层**不吞**这些失败、也不把它们改写成 `CAPS_MISSING`。判据是「一次 op 调用最多出现一个能力码，且它一定来自执行前」。
- 可断言验收：在一个 probe 通过但真实操作会失败的环境（例如 `git.write` 通、但 `git worktree add` 因路径占用失败）里跑 `dispatch`，期望 `code` 是副本层自己的码（`WORKTREE_RESIDUE` 一族），**不是** `CAPS_MISSING`。这条写成用例，钉住「能力层不许抢别人的失败」。

**H2：`NEEDS` 表是新建的，它的正确性没有上游核对。**

- 根源：今天「哪条 op 依赖宿主」这件事的真源是**实现代码**；`NEEDS` 是把实现代码重写一遍成声明。两份拷贝必然漂移，而且漂移方向永远对闸有利（漏填 = 放行）。
- 表面补丁：靠人在 review 里看一眼。→ 已经证明不够（`lib/mcp.js:187` 的正则就是「靠人记着」的产物）。
- 机制层收口：2.6 的第 3 条不变量（覆盖性）+ A1c 的 `data.source` 标注。前者把「无宿主表」与 `NEEDS` 焊死，后者让「前置拒绝」与「事后回填」在留痕里长得不一样 —— 一旦某条 op 长期只出现 `source:'posthoc'`，说明它的 `NEEDS` 漏了，这是可以**查询**的（`runtime/ops-*.jsonl` 里 `grep posthoc`）。
- 可断言验收：A1c 合入后，在 hub 上跑一遍全表，**9 条 `HOST_DEPS_MISSING`（`submit`/`dispatch`/`cancel`/`pr`/`autoMerge`/`publish`/`linkRemote`/`watch`/`rule`）全部是 `source:'precheck'`**，`posthoc` 计数为 0。这条比「表填对了」强：它测的是机制有没有生效。

**H3：`DECLARE_ONLY` 会缓慢膨胀成垃圾桶。**

- 根源：probe 有副作用，声明没有。任何「这条不好测」的能力最省事的去处就是 `DECLARE_ONLY`，于是能力层退化成今天的样子（全是声明）。
- 表面补丁：规定「`DECLARE_ONLY` 不许超过 N 条」。→ 数字是任意的，而且会被慢慢突破。
- 机制层收口：`DECLARE_ONLY` 的**每条**必须在 `lib/capabilities.js` 里有 `why` 字段（字符串，非空），且 demo 自检断言「`why` 长度 ≥ 20 字」。不是字数崇拜 —— 是逼人写出「为什么探不了」的具体理由（副作用？不可观测？代价？），写不出具体理由的那条通常其实能探。
- 可断言验收：`node lib/capabilities.js` 对每条 `DECLARE_ONLY` 打印 `key/count/why`，`why` 缺失或过短即退出非 0。人工只需读这几行（6.4 H1）。

**H4：执行侧 fail closed 与派单侧「未知放行」并存，后人会当成 bug 修掉。**

- 根源：两处的**消费者**不同（派单侧拒了等于逼人 skipReview；执行侧拒了只是少一个 op 可用），所以正确方向相反。
- 表面补丁：统一成一种。→ 无论统一到哪边都会坏一半：统一成放行，能力层失去意义；统一成拒绝，`lib/concerto-dispatch-caps.js:42` 的软能力设计被推翻（用户已拍板）。
- 机制层收口：两侧各自的注释 + **同名的两个函数**（`resolveCapabilities` 用于执行、`checkCaps` 保留给派单），并在 `lib/capabilities.js` 顶部写一段「这两个函数为什么方向相反」的说明。名字分开是为了让 grep 的人先看到说明。
- 可断言验收：`test/capabilities.test.mjs` 里一条对照用例：同一个 `unprobed` 输入，`resolveCapabilities` 给 `ok:false`，`checkCaps(['sandbox'])` 给 `ok:true`（因为软能力），并断言两者的 `code` 不同。这条用例的作用不是测行为，是**把差异钉成契约**。

**H5：probe 自身成为新的故障源。**

- 根源：probe 要起进程、要写盘、要入队。这三件事今天都不在 op 的失败路径上，现在被塞进了每条 op 的入口。
- 表面补丁：probe 出错就放行（回到未知放行）。→ 于是 probe 坏了 = 闸没了。
- 机制层收口：probe **抛异常一律折成 `ok:false`**（3.7），即 probe 坏 = 拒。同时给 `CONCERTO_CAP_PROBES=off` 做逃生口（关掉后是 `unprobed` → 也拒）。两个方向都指向「拒」，所以「probe 坏了」永远不会静默变成「放行」；代价是探测层故障会表现为大面积拒绝 —— 这个代价是**故意选**的，写在这里，免得以后有人以为是设计失误。
- 可断言验收：注入一个必抛的 probe，跑一条 need 它的 op，期望 `ok:false` + `code:'CAPS_UNPROBED'` 或 `'CAPS_MISSING'`（**不许**是 `ok:true`）。再加一条：`CONCERTO_CAP_PROBES=off` 时同一 op 也不许 `ok:true`，但 `reason` 必须不同（能分辨「关了」和「坏了」）。

**H6：`capabilities` op 会变成「永远全绿」的展示面。**

- 根源：一个只读的、给人看的 op，天然倾向于少报问题。
- 表面补丁：无（这类东西通常没人给它写反例）。
- 机制层收口：`capabilities` 的 `have` 必须带 `source`（`probe` / `declare` / `absent`），没有 `source` 的条目直接算 bug；`unprobed` 与 `missing` 与 `have` 三个数组的和必须等于 `need` 的数量（一个键只能落一个格子）。
- 可断言验收：对任意 `NEEDS` 集合，断言 `have.length + missing.length + unprobed.length === need.length` 且三数组两两不相交。这条是纯粹的记账恒等式，最容易写成用例，也最容易在实现里被破坏。

---

## 五、与 MCP 面的关系

### 5.1 hub 侧哪些 kind 是「能真跑真测」，哪些只能声明

按 1.6 的拆分，今天 hub 进程里只有一个 `sessionKind`（`codex`，`scripts/concerto-hub.mjs` 里 `adapters: { codex: codexAdapter(...) }`），而 `hostKind` 是 `hub-standalone`。两者的能力供给完全不同：

| `hostKind` | 代表的现场 | `declared` 从哪来 | 哪些键能实测 |
|---|---|---|---|
| `dsh-inprocess` | 插件进程（有 `ctx.exec`、有 `agents`） | `lib/adapters/dsh.js:14` 的 `caps` + `typeof ctx.exec?.x === 'function'` | 全部：`host.subagents`（P1 结构）、`git.write`（P2）、`test.run`（P3）、`sandbox.write`（P4）、`drainer`（P5，仅 codex 会话）、`gh.cli`（P6） |
| `hub-standalone` | `scripts/concerto-hub.mjs` 起的独立进程 | 五个 `host.*` 全 false（`headlessRunContext` 不给 `exec`） | `git.write`、`test.run`、`gh.cli`、`drainer` —— **file 类能力可以真跑真测，一个都不靠声明** |
| `codex-host` | 有 codex daemon 在跑的机器 | 同上 + `drainer` | 与 `hub-standalone` 相同，`drainer` 走 P5 真测 |

`file` 与 `session` 的分野是本节的结论，写死：

- **file 侧（文件系统、git、子进程、cli）**：只要进程在，就能真跑真测。这是 `hub-standalone` 唯一可靠的部分，也是 `submit`/`merge` 这些 op 的实质依赖 —— 它们要的是「能不能写盘写 git」，**不是**「有没有 DSH 宿主」。
- **session 侧（起会话、打断会话、门铃）**：hub 独立进程里永远没有，只能靠反向通道（A3，本文不设计）或声明。

由此得到一条今天被混为一谈的结论：`OPS_NO_HOST` 把 `submit`/`dispatch` 一起标成 `HOST_DEPS_MISSING` 是**口径偏粗**的 —— `submit` 真正缺的是 `host.concerto`（建副本那一步），而「建副本」= `git worktree add` + 台账写入，**这两件事在 hub 进程里全都能做**。所以 `submit` 在 hub 上的能力缺口是「一条 op 的依赖里，有一半其实 hub 自己就有」。这是 A1c 填表时会暴露出来的第一批真话，也解释了为什么 backlog 里 A3（反向通道）被标成 A4 的硬前置：不是因为 file 面不行，而是因为「起会话」这一件事只能由宿主做。

### 5.2 逐 op：今天 → 反向通道后 → 最终

`cap` 列写「缺什么」，取自 `test/concerto-hub.test.mjs:1316` 的实测表 + 2.1 的键表。

| op | 今天（`hostKind=hub-standalone`） | 反向通道后 | 最终档 |
|---|---|---|---|
| `submit` | `HOST_DEPS_MISSING`（跑一半才发现） | `host.concerto` 经通道 → 真跑 | 全可用 |
| `dispatch` | `HOST_DEPS_MISSING` | `host.concerto` + `host.subagents` → 真跑 | 全可用 |
| `pending` `issues` `jobs` `plan` `set` `regress` `repos` `messenger` `rule` `authorize` `unauthorize` `openItems` | `ok:true` | 不变 | 全可用（零需求；`messenger` 的唤醒半与 `rule` 的 `add` 分支是半条需求例外，见 1.8 表注与 2.7 纪律 6） |
| `merge` `mergeStatus` | `NO_ISSUE`（空工作区；A1c 后 `merge` 前置拒为 `CAPS_MISSING`，换码见 2.5 与 A1c 验收）—— 真仓里要 `git.write` + 审校票 | 同左 | 全可用（`file` + 台账，本来就不需要宿主） |
| `cancel` | `HOST_DEPS_MISSING`（`host.cancel`） | 经通道 → 真跑 | 全可用 |
| `unmark` | `ok:false, code:null` | 不变（它没有 code 是既有缺陷，与能力层无关，见 6.5） | 需单独修码 |
| `promote` | `NOT_CANDIDATE` | 不变 | 全可用 |
| `pr` | `NOT_A_REPO`（空工作区；A1c 后前置拒为 `HOST_DEPS_MISSING`，换码见 2.5 与 A1c 验收）→ 真仓里撞 `host.github` | `host.github` 经通道 → 真跑 | 全可用 |
| `autoMerge` `publish` `linkRemote` | `HOST_DEPS_MISSING` | 同上 | 全可用 |
| `watch` | `HOST_DEPS_MISSING`（`host.watcher`） | 经通道 → 真跑 | 全可用 |
| `bindAssignments` | `UNAVAILABLE`（没有 botharness 服务） | 不变（这是外部服务的可用性，不是宿主能力） | 按服务 |
| `openItemVerify` `openItemClear` | `USER_ONLY` | 不变（**必须**不变，见 4.1） | 永远 USER_ONLY |
| 任何唤醒（`session_send`） | `queued` + `NO_DRAINER` | `drainer` 实测 | `awakened:true` 只在 P5 通过时出现 |

### 5.3 hub 侧 `probeSession` 的修正

`lib/concerto-hub.js:477` 现在是「查不到 `probe` 就 `{ state:'unknown', reason:null }`」。改成：

```js
if (!adapter || typeof adapter.probe !== 'function') {
  return { state: 'unknown', reason: 'no-probe', missing: ['probe'], kind: session.kind };
}
```

`missing` 数组与 2.3 的 `missing` 同形状（虽然这里是会话判活、那里是能力求交，但「点名缺什么」是同一件事）。这条改动不影响 `PROBE_STATES` 的取值域（`lib/concerto-hub.js:34`），`poke` 的 `dead/unknown` 分支（`:576`）也不变 —— 只是从「unknown 但不知道为什么」变成「unknown 且知道缺 probe」。

### 5.4 卡点归因：把「缺能力」拆成四种不同的东西

5.2 的表只说「降到哪一级」，这一节说「**为什么降**」。四种卡点，混淆它们正是今天 `HOST_DEPS_MISSING` 一词盖住四件事的根源：

| 卡点 | 是什么 | 谁会遇到 | 能不能靠能力层解决 | 今天的表现 |
|---|---|---|---|---|
| **进程边界** | 依赖对象在另一个进程的内存里 | `dispatch`、`cancel`、`watch` 的轮询半、`messenger` 的唤醒半 | 不能。只能靠反向通道（A3）或让 op 主进程另有实例 | `HOST_DEPS_MISSING` |
| **授权** | 有那个对象，但写字的人不是根会话 | `approve`、`skip*`、`openItemVerify`/`openItemClear`、写域闸 | **绝不能**。能力层不碰授权（4.1） | `USER_ONLY` / 身份 `unknown` |
| **本地工具** | 进程里什么都没有，但盘上装没装是另一回事 | `pr`/`autoMerge`/`publish`/`linkRemote`（`gh`）、`submit`/`merge`（`git`） | 能，而且**只有** probe 能回答 | 撞上才知道（`gh` 的原话 / git 的原始报错） |
| **外部服务** | 本机齐全，但对端不在 | `bindAssignments`（botharness）、`autoMerge`（GitHub 侧排队） | 不能。这是服务可用性，不是能力 | `UNAVAILABLE` |

这张表的价值在于给四条 op 定了**明确的「不可救」标记**：`USER_ONLY` 那两条与 `bindAssignments` 那一类，无论 A3 落地与否都不该变化。反过来说，凡是落在「本地工具」那一行的，今天被标成 `HOST_DEPS_MISSING` 的都应该在 A1c 之后改标成 `CAPS_MISSING` + 点名的键（`['gh.cli']` 之类）—— 因为它们**不是**宿主问题。

由此得到一条对 §5.1 的修正写法：`hostKind` 只回答「进程边界」那一行；另外三行由 `CAP_KEYS` 里各自的键回答。一个 `hostKind` 不可能表达四件事，这也是为什么需要 `needs` 表而不是一张 `kind → bool` 表。

---

## 六、验收断言清单

分两类：**机器判得了的**（能写成 `assert` / 一条命令的退出码）与**必须人工确认的**（判据引擎看不见、只能人读）。每条都写「怎么测、期望值」。

### 6.1 机器判：能力层本体

| # | 断言 | 怎么测 | 期望 |
|---|---|---|---|
| M1 | 求交规则六条逐条成立 | `node --test test/capabilities.test.mjs`，用例给 `{need, provides}` 的六种组合 | 六条 `assert.deepEqual` 全过；`missing[].source` 三取值各至少一例 |
| M2 | 空 `need` 不调 probe | 同上，probe 替身用计数器 | 计数 0，`ok:true` |
| M3 | 键封闭性 | `node lib/capabilities.js`（demo 自检） | 退出 0；`NEEDS` 键 ⊆ `CAP_KEYS`；每个 `CAP_KEYS` 键有 probe 或在 `DECLARE_ONLY` 里 |
| M4 | op 存在性 | 同上 | `Object.keys(NEEDS)` 每一项都在 `OPS`（27 个名字，见 `lib/ops.js:149`）里 |
| M5 | 覆盖性（无宿主表 ↔ 需求表焊死） | `test/capabilities.test.mjs` 读 `test/fixtures/ops-no-host.mjs` | `OPS_NO_HOST` 里 code 为 `HOST_DEPS_MISSING` 的每条 op（A1c 后：`submit`/`dispatch`/`cancel`/`pr`/`autoMerge`/`publish`/`linkRemote`/`watch`/`rule`，共 9 条），`NEEDS` 都有且非空 |
| M6 | 闸真的插在 `run()` 里，且不执行 impl | 注册一个计数器 impl，need 一条必缺的键 | impl 计数 0；返回 `ok:false` + `code` + `data.capabilities.missing` |
| M7 | 全部入口都受保护 | `test/capabilities-entry.test.mjs`：`lib/tools-op.js:254`、`lib/mcp.js:183`、`lib/web-server-actions.js:176` 三条路径各跑一次必缺的 op | 三条都返回同一个 `code`，且 impl 一次都没执行 |
| M8 | 降级码没有重命名（两句分开断言，别合成一句） | 读 `test/fixtures/ops-no-host.mjs` 与 `docs/mcp-a2a-design.md:342` §九 表 | ①**除 `merge`/`pr` 两条外**，其余 25 条 op 的 `code` 与今天完全一致（`HOST_DEPS_MISSING`/`NO_ISSUE`/`NOT_CANDIDATE`/`UNAVAILABLE`/`USER_ONLY`/`null`），只多一个 `CAPS_UNPROBED` 且它不出现在这张表里；②`merge` 由 `NO_ISSUE` 变 `CAPS_MISSING`、`pr` 由 `NOT_A_REPO` 变 `HOST_DEPS_MISSING` —— 这两条是 A1c 的**有意换码**，在 A1c 验收（§7）里有专项断言，不在本条①的范围内 |

### 6.2 机器判：probe 五条 + 一条

| # | 断言 | 怎么测 | 期望 |
|---|---|---|---|
| P1a | `host.subagents` 四方法缺一即红 | 给假 `sessionController` 缺 `start` | `ok:false`，`missing[0].key==='host.subagents'`，`reason` 含 `start` |
| P2a | `git.write` 真写 | 正常环境跑 P2 | `ok:true`，且临时目录已删 |
| P2b | `git.write` 在只读目录上红 | `CONCERTO_CAP_DIR=<只读目录>`（或 chmod 后在容器里跑） | `ok:false`，`reason` 含 `EACCES`/`read-only` |
| P3a | `test.run` 两个样本一起测 | 正常环境 | 成功样本 0、失败样本非 0 |
| P3b | 受限沙箱里 `test.run` 红 | 在一个 `read-only` 会话里跑 P3 | `ok:false`，`reason` 含 `EPERM`（这是「限制档位真的拦子进程」的正面证据） |
| P4a | `sandbox.write` 在 `read-only` 会话里红 | 钉 read-only → 在会话里试写探针 | 写入被拒；`review.sandbox.probedWrite === false` |
| P4b | `sandbox.write` 在 `workspace-write` 会话里绿，但 `test.run` 仍红 | 钉 workspace-write → 两个探针都跑 | 写成功；spawn 仍 `EPERM` |
| P4c | 钉不住时报告矛盾 | 假 `agents`（`session.append` 抛） | `pinned:false`；`probedWrite:true` 与 `declaredMode:'read-only'` 同时落账，合并闸按 `REVIEW_PARTIAL` 拒 |
| P5a | 无 consumer 时 `drainer` 红 | 真 codex 队列但不起 daemon（本机默认就是这状态） | 2s 内 `ok:false`，`reason:'no-consumer'` |
| P5b | #389 回归：把 `delivered` 改回旧口径就红 | 把 `lib/concerto-hub.js:967` 临时改回 `delivered:'started'` 跑 P5 | 红；恢复后绿 |
| P5c | `busy` 时不误判 | 构造 `probe → 'busy'` 的假 adapter | 返回 `unprobed{reason:'busy'}`，不是 `missing` |
| P6a | `gh.cli` 三态 | `gh` 不存在 / 存在未登录 / 已登录 | 三种分别是 `missing`、`missing`、`have` |
| P7 | probe 不许调 op | 注入「一调用就抛」的 `opRegistry` 替身 | 无异常抛出（说明没被调到） |
| P8 | 重入不递归 | 在 probe 内部触发一次 `resolveCapabilities` | 内层返回 `CAPS_UNPROBED` + `reason:'reentrant'`，不无限递归 |

### 6.3 `capabilities` op（可选的对外面）

设计里有一个便利件：新增一条只读 op `capabilities`，返回当前 `hostKind` 的全部键与来源。它**不是**本单要求的产出，但如果做，必须满足：

- 只读、零副作用（除 P5 的队列探针，可用 `dryRun:true` 关掉）；
- 返回 `{ ok, hostKind, caps: { [key]: { have, source, reason? } }, needByOp: { [op]: [...] } }`；
- 加进 `OPS` 之后，`OPS_NO_HOST` 与 `docs/mcp-a2a-design.md:342` §九 表必须同步加一行（`test/concerto-hub.test.mjs:1427` 会红，这是好事）。

**建议放 A1b，不放 A1a**：A1a 落地时它没有任何东西可报（`NEEDS` 全空），先做出来会变成「永远报全绿」的空壳，正好是本设计要消灭的那种东西。

### 6.4 必须人工确认的（判据引擎看不见）

| # | 事项 | 为什么机器判不了 | 人工怎么确认 |
|---|---|---|---|
| H1 | `DECLARE_ONLY` 集合的**理由**是否成立 | 「这条能力只能声明、probe 有不可接受的副作用」是判断题；机器只能查「它在集合里」，查不了「理由对不对」 | 逐条读 `lib/capabilities.js` 的注释，问一句「真的没有副作用更小的测法吗」 |
| H2 | `resolveCapabilities` 的 fail-closed 方向是否符合使用者预期 | 「未知时拒绝」在派单侧是错的（软能力，已拍板）、在执行侧是对的；同一形状两种语义，机器判不出语境 | 读 2.5 的两段注释 + 问一次「这条 op 拒绝执行时，人会不会以为系统坏了」 |
| H3 | probe 的预算（500/800/1500/2000ms）在这台机器上是否合理 | 阈值与硬件相关，本仓硬规则要求「留标定旋钮」 | 在目标机上跑一次 `capabilities` 看每条 `ran[].ms`，取 P95 的 2 倍做预算 |
| H4 | P5 的副作用是否可接受 | 往别人的队列塞一条消息是社交成本，不是技术指标 | 与收件方确认 `[probe]` 前缀可忽略 |
| H5 | 反向通道前后，`submit` 的「一半依赖其实 hub 自己有」这个判断是否成立（5.1） | 需要读 `ensureConcerto` 的真实实现才能确定它到底做了哪几步 | 打开 `ensureConcerto` 的实现逐行核，把「哪几步是 file、哪几步是 session」列成两张单 |
| H6 | `unmark` 的 `code:null`（5.2）要不要顺手修 | 它是既有缺陷，修它会改对外形状（`OPS_NO_HOST` 表要改），超出 A1 范围 | 决策：留着并单开一张单，或并入 A1c |

### 6.5 本单的验收命令

```bash
node lib/capabilities.js                      # demo 自检（M3/M4）
node --test test/capabilities.test.mjs        # M1/M2/M5/M6/M7
node --test test/concerto-hub.test.mjs        # 既有 27 op 表不许变（M8 的一半）
node scripts/self-check-constraints.mjs       # 判据自检
npm test                                      # 全量（scripts/run-tests-sharded.mjs）
```

前四条是 A1a/A1b 每张单必跑；`npm test` 是合闸前必跑。

### 6.6 backlog 那条验收的具体夹法：造一个「自述齐全、实测缺 drainer」的宿主

`docs/design-backlog.md:17` 写的验收原文是：「造一个「自述齐全、实测缺 drainer」的宿主，`capabilities` 必须给出 `OP_DEGRADED { missing: ['drainer'] }` 而不是 `ok`」。按 2.5 的决定，码不动，那条验收落成下面的夹具（`test/capabilities-probe.test.mjs` 里一份，可以反复跑）：

```js
// 自述齐全 = declared 全 true；实测缺 = probes.drainer 恒 false
const lyingHost = {
  hostKind: 'codex-host',
  declared: Object.fromEntries(CAP_KEYS.map((k) => [k, true])),
  probes: { ...REAL_PROBES, drainer: () => ({ ok: false, reason: 'no-consumer' }) },
};

const caps = resolveCapabilities({ op: 'session_send', need: ['drainer'], provides: lyingHost });
assert.equal(caps.ok, false);
assert.equal(caps.code, 'NO_DRAINER');                       // 沿用既有码（2.5）
assert.deepEqual(caps.missing, [{ key: 'drainer', source: 'probe' }]);
assert.deepEqual(caps.have, []);                             // 声明 true 也不算 have
```

三件事在这条用例里被钉住：

1. **有 probe 时以 probe 为准，声明 true 不产生 `have`**：`declared` 全 true 也救不了 `probes.drainer` 的 false。没有 probe 的键不适用这条 —— 它的 `declared` 只在 `DECLARE_ONLY` 里作数（2.2 的唯一口径）。这是全设计最关键的一条，第 1.3 节的整个事故都源于这一点没被钉住。
2. **`source:'probe'`**：调用方能区分「测出来没有」与「没有声明」。
3. **码不变**：`NO_DRAINER` 原样，所以既有按码分支的调用方（`runtime/ops-*.jsonl` 的消费方）不需要改。

再补一条反向夹具（防「一律拒绝」也能通过上面那条）：

```js
const honestHost = { ...lyingHost, probes: { ...REAL_PROBES, drainer: () => ({ ok: true }) } };
assert.equal(resolveCapabilities({ op: 'session_send', need: ['drainer'], provides: honestHost }).ok, true);
```

两条一起跑，才证明求交是**真的在求交**，而不是在两种输入下各写一个常量。

### 6.7 验收的读者是谁

写清这件事，免得验收长成「作者自证」：

| 断言 | 谁跑 | 什么时候 |
|---|---|---|
| M1–M8、P1a–P8 | 实现者（A1a/A1b 的子单） | 每单结算前，命令见 6.5 |
| 6.6 的两条夹具 | 实现者 + 审校者（reviewer 只读沙箱下可跑 `node --test test/capabilities.test.mjs`） | A1b 结算前 |
| H1–H6 | 主 Agent（on-call） | A1b 合入后一次，之后每次改 `CAP_KEYS` 时重读 |
| 二、三节的「为什么这样设计」 | 任何人 | 想改规则时先读 |

### 6.8 每条断言红了意味着什么（排错方向）

断言失败时最怕「知道红了、不知道往哪看」。这张表把每条映射到一个最先该看的文件：

| 断言 | 红了通常说明 | 先看 |
|---|---|---|
| M3 / M4 | `NEEDS` 表漏了一条，或某个 op 借了别的 op 的键 | `lib/capabilities.js` 的 `NEEDS`，对照 1.8 的表 |
| M1 | 有人把 `missing` 改成了字符串数组（`source` 丢了） | `lib/capabilities.js` 的 `resolveCapabilities` 出口 |
| M8 | 有两处同时回填 `HOST_DEPS_MISSING`（正则那处没撤） | `lib/mcp.js:187-188`、`lib/ops.js` 的新映射 |
| P2a / P2b | 探针在只读档下还在用临时目录（`.Concerto/` 被沙箱挡了） | `lib/capabilities-probes.js` 的 `probeGitWrite` |
| P4b | 探针写成功但读不回 —— 通常是读回路径写错，不是沙箱问题 | 同上 `probeSandboxWrite` 的读回路径 |
| P5a / P5b | 探针自己触发了 poke（`[probe]` 标记没被识别） | `lib/concerto-hub.js` 的 `wakeTextFor` 与 poke 分支 |
| P8 | `CONCERTO_CAP_PROBES=off` 的判断位置不对（应该在 `run()` 之前短路） | `lib/capabilities.js` 顶部 |

这张表之后若再出现「红了但没人知道为什么」的断言，就该把那条断言删掉 —— 说不清失败含义的验收等于没有验收。

---

## 七、拆单建议（三条，写域各自装得下改动）

拆法原则：**先立骨架零行为变化 → 再上 probe → 最后填表并把口径焊死**。每一步都能单独合、单独回滚。

### A1a：能力层骨架（`needs`/`provides`/求交 + 在 `run()` 里插闸）

- **写域**：`lib/capabilities.js`（新增）、`lib/ops.js`、`test/fixtures/ops-no-host.mjs`（新增，把 `test/concerto-hub.test.mjs:1316` 的常量搬出来）、`test/capabilities.test.mjs`（新增）、`changelog.d/**`
  - 注：`test/concerto-hub.test.mjs` 也要改一行（改成 import 常量）—— 它必须在写域里，否则这张单装不下自己的改动。
- **做什么**：`CAP_KEYS` + `DECLARE_ONLY` + `NEEDS = {}` + `resolveCapabilities()` + `capabilitiesOf(ctx)`（`WeakMap` memo）；`lib/ops.js:432` 的 `run()` 加三行闸；`lib/ops.js` 末尾的 `demo()` 加一条「空 need 不拦任何 op」的断言。
- **不做**：不写任何 probe，不填 `NEEDS`，不动 `lib/mcp.js`。
- **验收**：`node lib/capabilities.js` 退出 0；`node --test test/capabilities.test.mjs`（M1/M2/M3/M4/M6/M7 里的 fake-probe 部分）；**`npm test` 全绿且既有断言一条不改** —— 这是「零行为变化」的硬证据。
- **不做会坏什么**：没有这一单，后面两单都得在 `lib/ops.js` 里重做一遍插入逻辑，且「一处产生」的不变量没人守。

### A1b：五条 probe + `capabilities` op

- **写域**：`lib/capabilities.js`、`lib/capabilities-probes.js`（新增）、`lib/mcp.js`、`lib/concerto-hub.js`、`lib/executor.js`、`test/capabilities-probe.test.mjs`（新增）、`test/concerto-hub.test.mjs`、`changelog.d/**`
- **做什么**：P1–P6 六个 probe；`lib/mcp.js:187` 的正则加 `data.source` 标注并只在 code 为空时触发；`lib/concerto-hub.js:477` 补 `missing:['probe']`；`lib/executor.js` 的 `sandboxBlocksSpawn` 注释改成「查表结论，真值由 P4/P3 实测」并让 `review.sandbox` 同时记 `probedWrite`/`probedSpawn`；`capabilities` op 上表（同步改 `OPS_NO_HOST` 与 §九 表）。
- **不做**：不填 `NEEDS`（probe 已可单独调用并可单独验）。
- **验收**：`node --test test/capabilities-probe.test.mjs`（P1a–P8 里除 P5b 外的全部）；P5b 手跑一次「改回旧口径 → 红 → 恢复 → 绿」并把命令写进报告；`node --test test/concerto-hub.test.mjs`。
- **不做会坏什么**：能力层只有声明没有实测，第 1.3 节那类事故一点没防住 —— 等于把「自述」换了张表继续信。

### A1c：填 `NEEDS` + 把无宿主口径焊死 + 文档同步

- **写域**：`lib/capabilities.js`、`test/fixtures/ops-no-host.mjs`、`test/concerto-hub.test.mjs`、`test/capabilities.test.mjs`、`docs/mcp-a2a-design.md`、`docs/design-backlog.md`、`changelog.d/**`
- **做什么**：给 `submit`/`dispatch`/`cancel`/`merge`/`pr`/`autoMerge`/`publish`/`linkRemote`/`watch`/`rule` **十条**填 `NEEDS`（照抄 2.7 的表；表里 `[]` 的 17 条一律空）；M5 覆盖性断言落地；§九 表加一列 `needs`；backlog 的 A1 条目改成「已出设计（docs/design/a1-capability.md），实现见 A1a/A1b/A1c」。
- **不做**：不动任何 probe，不动求交规则。
- **验收**：`node --test test/concerto-hub.test.mjs`（27 条 op 的 code 断言要**分两类写，别合成一句「与今天一致」**：被 `NEEDS` 前置拒的 10 条里**有 7 条原码不变**，`submit`/`dispatch`/`cancel`/`autoMerge`/`publish`/`linkRemote`/`watch` 今天就是 `HOST_DEPS_MISSING`，前置拒后仍是它，只是从 `posthoc` 变 `precheck`；另 3 条今天拿的不是这个码，前置拒后按 2.5 的映射与优先级**换码** —— `merge`（空工作区 `NO_ISSUE` → 缺 `git.write` → `CAPS_MISSING`）、`pr`（空工作区 `NOT_A_REPO` → 三个 need 全缺，`host.*` 优先 → `HOST_DEPS_MISSING`）、`rule`（`ok:true` → 缺 `host.concerto` → `HOST_DEPS_MISSING`）。测试断言要加 `data.source` 一项）；真跑一律 `npm test`（`test/helpers/coordinate-home.mjs` 里设 `DSH_TEST_GUARD` / `DSH_COORDINATE_DIR` 做隔离），裸跑 `node --test` 会抹生产 marks。
- **不做会坏什么**：机制齐全但一条 op 都没声明需求，闸永远放行 —— 这是这类「元数据驱动」设计的典型死法（架子搭好，表永远空）。

三单顺序不可调换：A1b 需要在 A1a 的 `provides` 形状上挂 probe；A1c 的覆盖性断言需要 A1b 的 `capabilities` op 才能观测。

---

### 7.4 与其他条目的边界

- **A3（反向通道）**：本文只写「反向通道前后各降到哪一级」（5.2），不设计通道本身（传输、鉴权、超时）。5.1 已经说明为什么 A3 是 A4 的硬前置：`file` 面 hub 自己就能干，卡住的只有 `session` 面。
- **B3（`rotate-probe`）**：建议并入 A1b —— 它就是 P5 的另一种写法（「有没有人在转」）。不单独成单。
- **A2（台账单写者）**：与本文正交。能力层不写台账，只读 `ctx` 与 probe 结果。
- **不在本文范围内的**：动态重探活、宿主注册表 UI、跨机能力协商（backlog 的 A1 边界三条，原样保留）。
