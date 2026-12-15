# #243 报告：`--test-isolation=none` 下整表写回抹掉真实 `~/.dsh/coordinate/marks.json`

> 行号按 `266aa4f` 取（#243 的代码提交）；本次返工只改本文档，`lib/`、`test/` 与 `changelog.d/243.md` 均未动。

## 症状

`npm test`（无任何 `DSH_COORDINATE_DIR`）之后，生产 `~/.dsh/coordinate/marks.json` 的会话登记整表消失。生产表里残留的 `prod-1` 键就是 `test/marks-path-guard.test.mjs` 用例形状的探针键 —— 说明历史上确有测试进程写过真实生产表，不是「理论上可能」。

## 根源：同一个判据被写了两份

测试进程的判据本来只有一份，在 `lib/coordinate-home.js:65` `isTestProcess({argv, execArgv, env})`，三条信号：

1. `env.NODE_TEST_CONTEXT`（Node 默认隔离会设）
2. `env.DSH_TEST_GUARD === '1'`
3. `env.TEST_RUNNER_FLAG` 匹配 `/^--test($|-)/`，命中 `argv` **或** `execArgv` 任一

但写路径上的守卫自己另写了一份，只有前两条（改前 `lib/session-roles.js:280`）：

```js
const testing = Boolean(process.env.NODE_TEST_CONTEXT) || process.env.DSH_TEST_GUARD === '1';
```

`node --test-isolation=none --test x.mjs` 下这两条都不设，`--test` 只出现在 `execArgv` —— 第三条信号被漏掉，于是 `testing=false`，守卫放行。`DSH_TEST_GUARD` 只在 `test/helpers/coordinate-home.mjs` 之类的入口注入，裸跑一个测试文件时没有。

写出口本身没有问题，所以洞不在出口：`lib/session-roles.js:518` `updateMarksFile` 是唯一整表落盘出口（目录锁 + `readMarksFileStrict()` 严格重读 + 逐键 CAS + `writeMarksFileWithRetry`），`writeMarksFile`（`:318`）只给它用，没有第二个写盘点。

## 复现（真实生产，已备份并原样恢复）

探针 `probe-243.mjs`：import lib 后打印五个信号，再 `updateMarksFile(() => ({}))`（整表抹成空）。命令 `node --test-isolation=none --test probe-243.mjs`，HOME 为真实家目录：

```
NODE_TEST_CONTEXT=undefined
DSH_TEST_GUARD=undefined
DSH_COORDINATE_DIR=undefined
execArgv=["--test-isolation=none","--test"]
isTestProcess=true                 ← 共享判据认得出
isBlockedProductionWrite=true      ← 共享判据认得出
coordinateHome=C:\Users\White\.dsh\coordinate
WROTE {"persisted":true,"verified":true}
```

生产 `marks.json` 被抹成 `{}`：

- before `sha256 7BA597D15D81DE151B3D51C80B49F1B5789A1FCF29F7CF9AC4C02E1A772C484A`，5 个键（`prod-1`、`cs-241-mxiaw91r-28`、`cs-239-mxiawhs1-29`、`cs-243-mxicff3k-2i`、`cs-242-mxicma7d-2j`）
- after `sha256 44136FA355B3678A1146AD16F7E8649E94FB4FC21FE77E8310C060F61CAAFF8A`（内容 `{}`），0 个键
- 已从备份 `Copy-Item` 恢复，恢复后哈希回到 `7BA5…C484A`；后续所有实验的假 HOME 都落在 tempdir，生产文件前后哈希一致。

## 改动

1. `lib/session-roles.js:39` import 补 `isTestProcess`。
2. `lib/session-roles.js:286` `assertNotProductionWrite()` 里 `:287` 改成 `const testing = isTestProcess();` —— 不再有第二份判据，注释写明 #243 的实测。`isProductionCoordinateDir()` 那半边不动（`test/marks-path-guard.test.mjs` 用假 HOME 模拟生产，需要它可测）；`assertNotProductionPath()`（`:307`，`clearMarks` 用的无条件闸）不动。

未采用 `isBlockedProductionWrite()`：它按 `os.userInfo()` 认真实家目录，假 HOME 不算生产，会把现有 #147 用例打红，而且只在真家目录上可测。

3. 新增用例（`test/marks-path-guard.test.mjs` 末尾）：把探针写进 tempdir，用假 HOME + 删掉 `DSH_COORDINATE_DIR/DSH_TEST_GUARD/NODE_TEST_CONTEXT/DSH_HOME` 起子进程，走 `--test-isolation=none --test`，断言被拒且假生产文件逐字节不变。用例名 `#243 只剩 --test 信号（--test-isolation=none）也认成测试进程：整表写回生产被拒`。

## 验证

- 修复后同一命令、真实 HOME：`REFUSED PRODUCTION_WRITE_REFUSED 拒绝写生产路径：C:\Users\White\.dsh\coordinate\marks.json…`，生产哈希前后同为 `7BA5…C484A`。
- `test/marks-path-guard.test.mjs` 4/4 pass。
- **反证**：把守卫临时改回两条环境变量口径（行尾留 `// TEMP-反证`），新用例如期变红 —— `AssertionError: 整表写回没被硬闸挡住（守卫又只看环境变量了？），输出：WROTE {"persisted":true,"verified":true}`；改回后恢复绿。
- 全量 `npm test`（修复后，本次复跑；副本 `issue-243`，代码提交 `266aa4f`）：exit 0，`795 pass / 0 fail`，`duration_ms 350883`。跑前/跑后生产 `~/.dsh/coordinate/marks.json` 的 sha256 同为 `0B62A5F2ACF49F55CFE55D710B89B169D1227E1E839656AD1A1B7D62C0A6DEBD`（跑前已备份、比对一致、未做恢复）。输出尾部：

```
ℹ tests 795
ℹ suites 0
ℹ pass 795
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 350883.2786
```

- 判据自查 `node scripts/self-check-constraints.mjs`：exit 0，末行 `PASS`（含「文档行号基准」四项夹具全中）。输出尾部：

```
== 4. 文档行号基准（改动的 .md：banner sha 必须是 head 的祖先）==
  没有 banner：命中 1 条（应为 1）
  banner 是 head 的祖先（引用块 + 反引号 + 加粗，123002b）：命中 0 条（应为 0）
  文首裸句「按 main <sha> 取」算声明：命中 0 条（应为 0）
  第 15 行的裸句不算声明（正文叙述）：命中 1 条（应为 1）
  banner 指向未并入的提交（0000000）：命中 1 条（应为 1）
  changelog.d 碎片整类豁免：命中 0 条（应为 0）

PASS
```

## 同族写点（已核，防「只修一处」）

用户级 `~/.dsh/coordinate` 的写入：

| 文件 | 写点 | 闸 |
| --- | --- | --- |
| `marks.json` | `lib/session-roles.js:518` `updateMarksFile` | 本单修复的 `assertNotProductionWrite` |
| `runtime/settled-*.jsonl`、`incomplete-*.jsonl`、`adopted-*.jsonl` | `lib/session-roles.js:144` `appendRuntimeLine` | `assertNotTestProductionWrite`（#236） |
| `workspaces.json` | `lib/concerto-workspaces.js:129` | 同上 |
| `projects.json` | `lib/concerto-projects.js:53` | 同上 |
| `bindings.json` | `lib/concerto-director.js:28` 仅 `loadBindings` | lib 内无写盘路径，无需闸 |
| 面板状态 / watcher | `lib/web-server-targeting.js:114`、`:142`、`lib/watcher-remote.js:17` | 共享判据（#236） |

仓库级 `<repo>/.coordinate` 不属于用户家目录风险类，且各有自己的根闸：`live.json` 心跳 `lib/executor.js:336`（`lib/session-classify.js:66` `LIVE_DIR = '.coordinate/runtime'`）、issues 台账 `lib/concerto-store.js:29` `assertLedgerAtRoot`、`tool-gate.log` `lib/concerto-tool-gate.js:348`、`bindings.json` `lib/remote-store.js:52`（`repoRoot`）。

结论：`marks.json` 是唯一自带第二份测试进程判据的写点，其余要么已走共享判据，要么不落用户家目录。

## 返工记录

合并闸（判据 `doc-line-ref-targets`）判 FAIL 一处：文档第 77 行引用 `lib/session-classify.js` 时漏了前面那截目录（只剩文件名 + 行号 66），闸按仓库根解析不到该文件（`doc-line-ref-unresolvable`）。逐条修复：

| 位置 | 旧值 | 新值 | 原因 |
| --- | --- | --- | --- |
| 第 77 行 | 同行引用写作 `session-classify.js` 后接 `:66`（缺 `lib/` 前缀） | `lib/session-classify.js:66` | 缺 `lib/` 前缀，闸解析不到；同句其它引用都带目录前缀 |
| 文首 banner（第 3 行） | `行号按本副本工作树取（HEAD f20ec7e …）` | `行号按 266aa4f 取` | 原 banner 没写成 `按 <sha> 取` 的机器可读口径，且 `f20ec7e` 的树里没有 #243 的 `lib/` 改动；改指 `266aa4f`（#243 代码提交）后，正文全部行号都在该树上重取 |

全篇 `path:line` 复核结果（按 `266aa4f` 逐条 `git show` 取值，命中行内容与文中描述一致、行号未越界）：`lib/coordinate-home.js:65`（`isTestProcess`）、`lib/session-roles.js:39/280/286/287/307/318/518/144`、`lib/concerto-workspaces.js:129`、`lib/concerto-projects.js:53`、`lib/concerto-director.js:28`、`lib/web-server-targeting.js:114/142`、`lib/watcher-remote.js:17`、`lib/executor.js:336`、`lib/concerto-store.js:29`、`lib/concerto-tool-gate.js:348`、`lib/remote-store.js:52`、`lib/session-classify.js:66`。除上表两处外无需改动。

本单是文档返工：代码（`lib/`、`test/`）与 `changelog.d/243.md` 未动。

## 偏离施工单（#182 口径：显式声明，不只写在叙述里）

1. **偏离第 1 步**：施工单原文是「备份 `marks.json` 并记 sha256 → 跑一次全量 `npm test` → 把跑前/跑后 diff 写进报告」；实际是在修复前只跑单条裸探针 `node --test-isolation=none --test probe-243.mjs`（内含一次真实 HOME 的 `updateMarksFile(() => ({}))`），未在修复前跑全量 `npm test`。为什么：修复前跑一次全量就是再把生产表抹一次（本单的洞本身），而裸探针走的是同一条信号路径（`--test` 只出现在 `execArgv`），构造出的洞完全等价、只抹一次并立即从备份恢复；全量 `npm test` 改在修复后跑，用来证明「跑完不再抹」与整体仍绿（见「验证」最后两条）。
2. **偏离第 2 步（行号基准）**：行号基准按施工单写法是 `git show main:<path>`；实际用 `git show 266aa4f:<path>`。为什么：`main` 树里没有 #243 的 `lib/` 改动（`266aa4f` 尚未合入），按 `main` 取会把 `session-roles.js` 取到改动前的版本，`assertNotProductionWrite` 那几行会指向旧内容；`266aa4f` 是本单代码提交、也是 HEAD 的祖先，与「合并后会落地的那棵树」一致。文首 banner 已同步写 `266aa4f`。

## 遗留

- 同族闸是「按文件路径」写的，不是按「所有用户级写点」统一收口：将来新增 `~/.dsh/coordinate` 下的文件时，仍要记得调 `assertNotTestProductionWrite`。彻底的做法是把写盘入口统一到一个带闸的 writer 里 —— 那是结构改动，本单不做（`AssertNotProductionWrite` 的调用点只有 4 处，成本还低于抽象成本）。
- `npm test` 会写生产 marks 的旧路径（#147 的默认隔离已修）与本单修的「裸 `--test-isolation=none`」是两条独立路径，都靠判据覆盖；判据本身仍依赖「测试进程一定带 `--test` 或 `NODE_TEST_CONTEXT`」这个前提，用别的跑法（如 `node --import` 直接 import 测试文件）依旧不认。这是判据上限，已在注释声明。
