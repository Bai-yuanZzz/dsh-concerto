# B1. rotate-watermark —— 会话水位：失忆风险的代理指标

> 来源：`D:\DSH\concerto-design\B1-rotate-watermark.md` 原样落库（#474 实现准绳）；文中行号为主干基线实读值。
> 行号按 main `ffaa9ef` 取（与本文基线一致，文中 `path:line` 坐标均以该树为准）。

> 依赖：无（可与 A 线并行，写域不撞）。基线：主干 20017b7 之后，本文所列行号均本会话实读。
> 与 A1/A4 的关系：水位**不是 need**（见 §2.4），只借 A4 的 `unproven` 口径表达「读不到」，不新增错误码。

---

## 1. 问题复述（用实例）

### 实例 1：会话涨到失忆，没有任何信号
backlog B1 记录的实测：一个主管会话累计 **16.0 亿 tokens**、磁盘 **144.6MB**、约 **11.1M tokens/MB**。涨到某个点后它开始丢精确论据（行号、变量名、判据原文），只得反复重读文件——这就是「失忆」。
今天**没有任何一处**读这个数：`lib/tools-introspect.js:184-224` 的 `code_role_heartbeat` 只算台账 delta/state/risk/next；`lib/concerto-roles.js:257-283` 的 `heartbeat()` 只写 6 行锚点。于是换代的时点纯靠人肉感觉，而人的感觉比文件大小迟钝得多。

### 实例 2：锚点写了，但没写「为什么该换」
`state.md` 现有 6 行（`lib/concerto-roles.js:266-273`：标题/更新/delta/state/risk/next），**没有一行记当时的水位**。于是新会话被注入这段锚点时，读到的是「上一位说了什么」，读不到「上一位为什么走」——B2 要做的换代因此在信息上无据可依：新会话无法判断自己是不是刚接手一个已经 140MB 的活。

### 实例 3：读数其实早就有，只是没人取
宿主把会话日志老老实实落盘：`<home>/.dsh/sessions/<workspace>/<sid>/session.v4.jsonl.zstd`（`lib/session-classify.js:236-247` 的 `dshSessionsRoot()` / `DSH_SESSION_FILE`，多帧 zstd 追加）。仓里已有解析这类日志的完整件（`findDshSessionLog` `:303-325`、`decodeSessionLog` `:273+`、`isSafeSessionId` `:253`），今天只服务于「判会话死活」。水位是同一个文件的另一个读数：**一个 `statSync` 的事**。

### 一句话根因
> 「会话该换代了」这件事今天没有可观测的代理量，是因为**没人把已有的日志文件尺寸接进任何一次回执**。不是缺少度量能力，是缺少读数与呈现的那一步。

---

## 2. 方案（机制层：根源在哪、修在哪层）

### 2.1 根源与修法

- **根源层**：观测层缺失（没有读数），不是判定层缺失。
- **修在哪层**：新增一个**纯读**模块 `lib/concerto-watermark.js`（一次 `statSync`，不 decode、不写盘、不加锁），把它接进 `heartbeat()` 的返回值与 `state.md` 锚点行。
- **刻意不做**：不判「会话该结束」、不阻断任何 op、不做自动压缩、不自己换代（那是 B2 + 人的动作）。水位是**提示位**，永远不返回 `ok:false`。

### 2.2 读数：一次 stat，不 decode

```js
// lib/concerto-watermark.js（新增）
export function readSessionWatermark({ sid, sessionRoot, warnBytes, tokensPerMB } = {}) {
  if (!sid) return { state: 'unproven', reason: 'NO_SID', searchedRoot: dshSessionsRoot({ sessionRoot }) };
  const candidates = findDshSessionLogs(sid, { sessionRoot });   // 复数版本，见 §2.6
  if (!candidates.length) return { state: 'unproven', reason: 'LOG_NOT_FOUND',
                                   searchedRoot: dshSessionsRoot({ sessionRoot }) };
  if (candidates.length > 1) return { state: 'ambiguous', candidates };          // 不猜、不报数
  const logPath = candidates[0];
  const bytes = statSync(logPath).size;                                          // ← 唯一 IO
  return { state: 'measured', logPath, bytes,
           estTokens: Math.round((bytes / 1048576) * tokensPerMB),
           level: bytes >= warnBytes ? 'warn' : 'ok', warnBytes, tokensPerMB };
}
```

- **为什么不 decode**：zstd 解码 144MB 是几百毫秒级且要整份读进内存，而**压缩后字节数与 token 数的相关性已经实测过**（11.1M/MB）。不 decode 就把 B1 的成本压到一次 `stat`。
- **为什么不数 token**：插件拿不到宿主的分词器；估个 token 数只为**给人看的量级**，阈值判定就用字节。回执里 `estTokens` 一律带 `≈`，且带 `tokensPerMB` 与它的来源（§2.5），杜绝假精度。
- **多候选**（同一 sid 在多个 `<workspace>` 空间下同时存在，通常只出现在复制夹具/日志搬迁）：不 decode 首帧去比对 cwd，直接 `{state:'ambiguous', candidates:[...]}`、**不给 token、不给提示**。`ponytail:` 天花板写在这里——真要精确，再按首帧 `header.cwd` 比对；现在不解码更省、且不会报错数。

### 2.6 复数版本落在 `lib/session-classify.js`（不另抄一份布局知识）

现有 `findDshSessionLog`（`lib/session-classify.js:303-325`）**只返回第一个命中**，所以拿不到候选列表。修法不是在新模块里重写一遍 `<space>/<sid|session-sid>/<file>` 目录遍历（那会把落点知识抄成两份，宿主换布局时必然漂），而是在原处补一个复数导出、让原函数退化成它的薄包装：

```js
// lib/session-classify.js：新增复数版本，原函数零行为变化
export function findDshSessionLogs(childId, opts = {}) {
  const sid = String(childId ?? '').trim();
  if (!isSafeSessionId(sid)) return [];
  const root = resolve(dshSessionsRoot(opts));
  let spaces = [];
  try { spaces = readdirSync(root, { withFileTypes: true }).filter((i) => i.isDirectory()); } catch { return []; }
  const out = [];
  for (const name of [DSH_SESSION_FILE, DSH_SESSION_PLAIN]) {
    for (const space of spaces) {
      const spaceRoot = resolve(root, space.name);
      const spaceRel = relative(root, spaceRoot);
      if (!spaceRel || spaceRel.startsWith('..') || isAbsolute(spaceRel)) continue;
      for (const dir of [sid, `session-${sid}`]) {
        const file = resolve(spaceRoot, dir, name);
        const rel = relative(spaceRoot, file);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
        if (existsSync(file) && !out.includes(file)) out.push(file);
      }
    }
  }
  return out;
}
export function findDshSessionLog(childId, opts = {}) { return findDshSessionLogs(childId, opts)[0] ?? ''; }
```

顺序与旧实现完全一致（先按文件名优先级、再按 space、再按目录名），所以 `findDshSessionLog` 的既有调用方（`lib/session-classify.js` 的死活判定）行为不变 —— 这条要在验收里断言（C13）。

### 2.3 报警给谁：持租者自己，且落进锚点

| 呈现位 | 内容 | 为什么 |
|---|---|---|
| `code_role_heartbeat` 回执 | 多一行：`水位：142.3MB ≈ 15.8 亿 tokens（14:32 读数，按 11.1M tokens/MB 估；未标定）· 建议先写锚点，再考虑换代`。<br>标定过（`tokensSource:'config'`）时去掉「；未标定」，其余逐字不变 | 验收判据就落在这里；且 heartbeat 是主管每轮都会调的唯一定时动作 |
| `state.md` 锚点 | 新增 `- 水位：142.3MB ≈ 15.8 亿 tokens（11.1M tokens/MB；未标定）· @2026-12-30T14:32` | 新会话被注入这段锚点时，**能读到上一位为什么走**（B2 的前提） |
| 不呈现 | `live.json` / `code_op issues` / 面板 | 那是 C2 的单会话页要回答的问题（字段含水位），B1 不抢 |

- **文案是三段固定拼接**，实现与单测照这三段抄，不要各写一版：`水位：<MB> ≈ <亿 tokens>` + `（<读数时刻>，按 <tokensPerMB> tokens/MB 估[；未标定]）` + `· 建议先写锚点，再考虑换代`。`level:'ok'`（未超阈值）时只保留前两段，第三段不给。
- **行数预算**：锚点现 6 行、`lib/concerto-roles.js:312` 的断言是 `≤10` 行、`lib/concerto-heartbeat.js:160,315,322,363` 另有多处 `≤10`。新增 1 行 → 7 行，**全部断言不用改**（唯一前提：水位行必须在未读数时**不占行**，见 H3）。

### 2.4 它为什么不是 A1 的 need

`code_role_heartbeat` 的核心交付是「写锚点」，**没有会话 id 也照样写得成**：`heartbeat(root, {sid: ''})` 会写 `会话 -`（`lib/concerto-roles.js:270`）。所以：

- `needs` 仍是 `[]`（A1 静态空表），hub 面照样能叫心跳；
- 读不到水位时回执写 `水位：读不到（未标定：NO_SID / LOG_NOT_FOUND）`，**不拒 op**——这正是 A1 `unproven`（有声称、无可观察证据）在回执层的用法；
- 唯一例外要写清楚：**如果将来把水位变成「换代前必须满足的前置」，那它才升级成 need**，那是 B2 的事，B1 不做。

### 2.5 标定旋钮（物理量必须留手调）

```js
// 与 lib/concerto-heartbeat.js:260 的 resolveHeartbeatMs 同款：缺省 + 非法值回落 + 不抛
export function resolveWatermarkConfig(value) {
  const v = value && typeof value === 'object' ? value : {};
  // 判定只看「校验后是否可用」，不看原值 truthy：'abc' / -1 / 0 都是回落，不能算 config
  const ok = (x) => Number.isFinite(Number(x)) && Number(x) > 0;
  return {
    warnBytes: ok(v.warnBytes) ? Number(v.warnBytes) : 48 * 1024 * 1024,   // 失忆实测点 144.6MB 的 1/3
    tokensPerMB: ok(v.tokensPerMB) ? Number(v.tokensPerMB) : 11.1e6,       // 2026-12 主管会话实测
    // 两个来源分开：只有「未标定」这一句的口径跟 tokensPerMB 走，别拿 warnBytes 顶替
    bytesSource: ok(v.warnBytes) ? 'config' : 'default',
    tokensSource: ok(v.tokensPerMB) ? 'config' : 'default',
  };
}
```

配置入口走**已有插件配置**（`lib/index.js:195 apply(ctx, rawConfig)`，同 `rawConfig.heartbeatMs` 的读法），不新增配置文件：

```yaml
watermark: { warnBytes: 50331648, tokensPerMB: 11100000 }
```

`tokensSource:'default'` 时回执文案写成「（未标定，按缺省 11.1M tokens/MB 估）」；`tokensSource:'config'` 时省略这段。**只配了 `warnBytes` 不算标定了 token 比**——用户调阈值和用户重标 token/字节比是两件事，混成一个 `source` 会让「未标定」警告被阈值配置顺手吞掉。**换模型、换宿主、换压缩比都要重标**——这条写进工具描述，否则下一个人会把它当常数。

---

## 3. 隐患反思（按咬人程度排序）

### H1 假精度：`11.1M tokens/MB` 被当成真理
token/字节比随语言（中文≈3 字节/token vs 英文≈4.5）、日志结构、zstd 压缩比波动，甚至随框架版本变化。若回执只写「15.8 亿 tokens」而不说怎么来的，下一个人会拿它做预算。
- **机制收口**：`estTokens` 永远是估值；回执必须同时出现 `tokensPerMB` 与 `tokensSource`，`tokensSource:'default'` 时强制带「未标定」字样；阈值判定**只用字节**，token 数只做展示。`bytesSource` 与 `tokensSource` 分开判（§2.5），只配阈值不算标定 token 比。
- **可断言验收**：不传 config → 回执含 `tokensSource:'default'` 与「未标定」；只传 `{warnBytes:1}` → 仍报「未标定」（不能因为配了阈值就吞掉警告）；传 `{tokensPerMB: 5000000}` → `estTokens` 随比例变化、`level` 不变。

### H2 报错会话（最咬人的第二种）
原 `findDshSessionLog` 按 `<sessions>/<space>/<sid|session-sid>/<file>` 遍历所有 space **取第一个命中**（`:303-325`）——只问它一个问题，就永远发现不了「还有第二个」。复制夹具、日志搬迁、多 home 并存时，同一 sid 可能多处存在 → 读到**别人**的尺寸，或读到已废弃的旧文件。
- **机制收口**：新增复数版本 `findDshSessionLogs`（§2.6，落在 `lib/session-classify.js`，原函数退化成取 `[0]` 的薄包装，顺序与旧实现一致）；水位侧命中 >1 时报 `{state:'ambiguous', candidates}`，不给 `estTokens`、不给提示；命中 0 时报 `searchedRoot` 供人核对。
- **可断言验收**：夹具造两个 space 同 sid → 回执 `ambiguous` 且无水位行（C5）；删掉唯一命中 → `LOG_NOT_FOUND` 且回执含 `searchedRoot`；`findDshSessionLog` 单命中时的返回路径与改动前逐字符相等（C13）。

### H3 水位行抢占行数预算 → 把锚点挤坏
若未读数时也写 `- 水位：-`，6 行变 7 行还好，但 `risk` 行在 APPROVING + 判据 FAIL 时会再加行（`lib/concerto-heartbeat.js:315-363` 已有「塞 30 条 RUNNING 也不超 10 行」的守护）。
- **机制收口**：`watermarkLine()` 在 `state !== 'measured'` 时返回**空串**（不占行）；读数时的锚点行带 ISO 时间戳。
- **可断言验收**：未读数（无 sid）时 `state.md` 仍 6 行、回执仍 `≤10` 行；有读数时 7 行且 `<= 10` 断言全绿（`lib/concerto-roles.js:312`、`lib/concerto-heartbeat.js:315,322,363` 一处不改）。

### H4 锚点里的水位过期
`state.md` 会被注入到**后续所有**会话的 system prompt（`lib/preset.js:58` 附近的主管锚点段）。写「142MB」不带时间，新会话会以为那是**现在**。
- **机制收口**：锚点行固定带 `@<ISO 时间>`，且回执文案说「（14:32 读数）」。
- **可断言验收**：夹具把文件 mtime 与 now 分开 → 锚点行含 ISO；把锚点交给新会话渲染 → 段内时间戳原样保留。

### H5 有人拿水位当闸门
最省事的误用：`if (watermark > warn) return {ok:false}` —— 一次膨胀就把派单/合并全堵死。
- **机制收口**：水位只出现在 `heartbeat` 回执的**文本**与锚点里，不进 `data`、不进任何 `needs`、不进合并闸；`readSessionWatermark` 纯读、无副作用、不可抛（内部 try 一律降成 `unproven`）。
- **可断言验收**：`warning` 状态下 `code_role_heartbeat` 回执仍 `ok:true`（工具返回值不变），`code_op merge` 不受影响（同一夹具下合并照常成功）。

### H6 stat 的成本被低估
一次 `stat` 是常数，但若有人把水位塞进**每轮**都跑的地方（preset 渲染、工具闸每次调用）就会变成高频 IO。
- **机制收口**：唯一调用点是 `code_role_heartbeat` 的 execute（人/主管主动调）；`lib/preset.js` 只渲染 `state.md` 里**已写入**的那行，不实时读水位。
- **可断言验收**：grep `readSessionWatermark(` 在 `lib/` 只有一个调用点（`lib/tools-introspect.js`）。

### H7 `DSH_HOME` 重定位（本仓的老坑）
`dshSessionsRoot()` 每次调用读 `process.env.DSH_HOME`（`:238-243`，与 `lib/concerto-director.js` 同口径），但宿主若把会话放在别处（多 home / 便携版），读数为 0。
- **机制收口**：`LOG_NOT_FOUND` 一起回 `searchedRoot`；不猜第二个根（`#233/#234` 的教训：读侧回退只读，且必须显式）。
- **可断言验收**：`DSH_HOME` 指临时目录夹具 → 读到；指向空目录 → `searchedRoot` 等于该目录。

### H8 双 `sessionIdOf` 实现（顺手记债，不在本单改）
`lib/concerto-workspace.js:141` 与 `lib/session-roles.js:1455` 各有一份 `sessionIdOf(agent)`。若两处取值不同（`header.id` vs `agent.id` 优先级不同），查到的日志可能与登记的 sid 不一致。
- **机制收口**：B1 不改这两处（越界），但回执把 `sid` 打出来，便于一眼看出查的是谁。
- **可断言验收**：回执含 `sid`；两处实现对 `{session:{header:{id:'S1'}}, id:'A1'}` 与 `{id:'A1'}` 两种形状各断言一次一致（新增 2 条断言，不改实现；不一致就红，交给后续单收口）。

### H9 半帧日志
宿主的最后一次 append 可能只写一半（`decodeSessionLog` `:273-285` 就是为此写的）。B1 不 decode，所以**尺寸天然是合法读数**（压缩文件是完整帧的长度），半帧不影响水位——这条要写明白，免得后人「顺手补个 decode」。
- **可断言验收**：夹具写字节截断的日志 → `state:'measured'` 且 `bytes` 等于实际文件大小，不抛错。

### H10 提示文案暗含强制
「建议先写锚点再换代」若写成「请立即换代」，会让执行者中断正在进行的合并。
- **机制收口**：文案固定为「建议先写锚点，再考虑换代」；不含疑问/命令式；不带 deadline。
- **可断言验收**：`watermarkLine()` 的输出匹配 `/建议先写锚点.*再考虑换代/`，且不含 `必须|立即|马上`。

---

## 4. 要改 / 新增的文件

| 路径 | 改动 |
|---|---|
| `lib/concerto-watermark.js` | **新增**。`resolveWatermarkConfig(value)`（`bytesSource`/`tokensSource` 分列）、`readSessionWatermark({sid, sessionRoot, warnBytes, tokensPerMB})`、`watermarkLine(wm, now)`（未读数返回 `''`）；`demo()` 自检（造四份夹具：单命中 zstd、多 space 同 sid、截断文件、空根） |
| `lib/session-classify.js` | **唯一改动的既有模块**：新增 `findDshSessionLogs(childId, opts)`（复数，顺序同旧实现），`findDshSessionLog` 改为 `return findDshSessionLogs(...)[0] ?? ''`（零行为变化，见 §2.6） |
| `lib/concerto-roles.js` | `heartbeat()` 接 `watermark` 入参，读数为 `measured` 时在 `next` 之后追加 1 行（带 ISO）；返回体加 `watermark`；不含 IO 调用（由工具层读好传进） |
| `lib/tools-introspect.js` | `code_role_heartbeat` 的 execute 里 `readSessionWatermark`（唯一调用点），回执追加水位行与建议；工具描述加一句「回执会报当前会话水位」 |
| `lib/index.js` | `rawConfig.watermark` → `resolveWatermarkConfig` → 由 `buildRoleHeartbeatTool({ workDir, watermark })` 传入（同 `heartbeatMs` 的接线位置 `:385`） |
| `test/watermark.test.mjs` | **新增**。夹具 + 下列断言（C1–C9） |

**不动**：`lib/preset.js`、`lib/ops.js`（不加 op）、`lib/concerto-heartbeat.js`（那是定时心跳报告，与角色锚点是两套）、`lib/fs-lock.js`、`lib/memory-blocks-store.js`（它自己也用 `findDshSessionLog`，薄包装保证它不受影响 —— C13 覆盖）。

`lib/session-classify.js` 的改动**只允许是**「加一个复数导出 + 原函数改成一行委托」，不许顺手改路径安全判据、不许改文件名优先级常量（`DSH_SESSION_FILE`/`DSH_SESSION_PLAIN`）。

---

## 5. 验收判据

**机器判**

| # | 判据 | 判法 |
|---|---|---|
| C1 | 回执带水位与建议 | 夹具会话文件 60MB、`warnBytes` 缺省 → `code_role_heartbeat` 回执含 `水位：` 与 `建议先写锚点`，`≈` 与 `tokensPerMB` 同现 |
| C2 | 未超阈值也报数 | 文件 1MB → 回执有读数、**无**建议句 |
| C3 | 未读数不占行 | 无 sid → `state.md` 仍 6 行；回执含 `NO_SID`；`code_role_heartbeat` 各处 `≤10` 行断言全绿 |
| C4 | 锚点行带时间戳 | `state.md` 的水位行匹配 `@\d{4}-\d{2}-\d{2}T` |
| C5 | 多空间同名 sid | 两 space 同 sid → `findDshSessionLogs` 返回 2 条 → `state:'ambiguous'`，无 `estTokens`、无水位行 |
| C6 | 找不到日志 | 返回 `LOG_NOT_FOUND` + `searchedRoot`，不抛 |
| C7 | 截断日志 | 写半个 zstd 帧 → `measured`，`bytes` == 文件大小 |
| C8 | 永远是提示不是闸 | `warn` 状态下 `code_role_heartbeat` 仍返回正常报告；同夹具下 `code_op merge` 照常成功 |
| C9 | 配置生效且留来源 | `{tokensPerMB:5e6}` → `estTokens` 减半、`tokensSource:'config'`、无「未标定」字样；不传 → `tokensSource:'default'` 且含「未标定」；**只传 `{warnBytes:1}` → 仍含「未标定」**（阈值不等于标定）；`{tokensPerMB:-1}` → 回落缺省且 `tokensSource:'default'` |
| C10 | 单一调用点 | `rg -n "readSessionWatermark\\(" lib/` 命中 1 处（`lib/tools-introspect.js`） |
| C11 | 无新 op / 无新错误码 | `lib/ops.js` 无 `watermark`；`OP_*` 码集合不变；回执里没有新 `code` |
| C12 | 既有闸不退化 | `npm test` 全绿，尤其 `lib/concerto-roles.js` 的 demo 与心跳行数断言 |
| C13 | `findDshSessionLog` 行为不变 | 单命中夹具下，改动前后返回同一路径（逐字符相等）；`lib/memory-blocks-store.js` 与死活判定相关测试全绿；`DSH_SESSION_FILE`/`DSH_SESSION_PLAIN`/`isSafeSessionId` 三处一字未改（`git diff` 只含新增导出与一行委托） |

**判不了**
- **阈值取多少才对**：「失忆」是语义事件，只有一次实测点（144.6MB）。`warnBytes` 缺省 48MB 是「实测点的 1/3」这一条**人为比例**，不是测量结论 —— `@nongate:失忆阈值属经验参数，判据引擎无法从代码判定`。只能靠后续实测回归（C4 live-proof）校正。
- **token 数与字节数的稳定映射**：随语言/模型/日志结构漂移，只能靠重标；B1 不承诺精确值。
- **「水位高但会话其实还很清醒」**：`stat` 不知道上下文是否已被压缩过（压缩后有效上下文可能很小，而文件只增不减）。这是代理指标的内在偏差，写进工具描述，不在代码里硬修。若要修，得读宿主的事件流算「压缩后有效量」——属 C4/后续单，不在 B1。
- **提示是否真的让人写锚点**：行为层，不可断言。

---

## 6. 边界（不做什么）

1. **不自动压缩、不自动换会话**（换代是人的动作，B2 + E1 的地盘）。
2. **不 decode、不数 token、不读事件流**：水位只是一次 `stat`；要「有效上下文」另开单。
3. **不新增 op**（不加 `code_op watermark`）、**不新增错误码**、**不改 `needs`**（水位不是能力依赖，§2.4）。
4. **不进任何闸**：不参与合并/派单判定，`warning` 只是文本。
5. `lib/session-classify.js` 只加**一个**复数导出 + 原函数一行委托，不改路径判据、不改文件名常量、不改顺序语义（§2.6、C13）；`lib/preset.js`、`lib/concerto-heartbeat.js`（定时心跳报告那套与角色锚点是两回事）一字不改。
6. 不看**别的会话**的水位（派单者的水位、子会话的水位都归 B2/E1；B1 只报「我自己这条」）。
7. 不改锚点 6 行的既有语义与顺序，只在 `next` 之后追加，且未读数时不追加。
8. 不猜第二个会话根（`DSH_HOME` 之外不试），找不到就 `LOG_NOT_FOUND` + `searchedRoot`。
