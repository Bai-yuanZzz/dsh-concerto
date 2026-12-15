#252 自检 demo 不再往真仓 runtime 写心跳，陈旧心跳有启动清理

> 行号按本单提交 `5fd1523` 取（本单改过 `lib/executor.js` / `lib/index.js`，按 main 取会漂）。

## 问题

`.coordinate/runtime/` 里堆了 **77 个 `live-cli-<pid>-<bootId>.json`**（最早 2026-12-09，内容全是 `{"live":[],"gone":[{"sid":"same","parentId":"","at":…}]}`）。
写者只有 `lib/executor.js:326` 的 `flushBeat()` —— 它落 `beatRoot`，而 `beatRoot` 缺省取 `livenessRoot(cwd)`；`demo()` 里那两处自检执行器 `start({childId:'same'})` 不带 `cwd`，`livenessRoot(undefined)` 一路 resolve 成 **process.cwd()**，于是在仓库根跑一次 `node lib/executor.js` 就往本仓 runtime 落一个文件。这些文件没人回收（唯一的清理器 `scripts/settled-compact.mjs` 管的是墓碑 `settled-*.jsonl`），只增不减。对判活无害（`classify` 只认本进程 bootId 的文件），但污染被检仓库 —— 与 #147/#233/#236「测试/自检写真实落点」同族。

## 做法

- **`lib/executor.js:482`** —— `demo()` 开一个 `mkdtemp(join(tmpdir(), 'cs-exec-beat-'))` 当 `heartRoot`，三处自检执行器都显式吃它：`:520`（真 node 子进程那处）、`:637`、`:638`（`exA`/`exB`，即 `sid:'same'` 的来源）；`finally` 里 `:652` 删临时根。**真 CLI 执行器的默认行为一行没动**（`startBeat` 仍 `beatRoot ?? livenessRoot(cwd)`，施工单第 4 步：改成「总是临时目录」会让长跑会话 30s 后恒 UNKNOWN）。
- **`lib/executor.js:419` + `:432`** —— 新增 `LIVE_STALE_MS`（7 天常数）与 `sweepStaleLiveness({ dirs, maxAgeMs, now })`：按 `livenessRoot(root)` 归一出真正的 runtime 目录（副本/子仓会指向同一个主仓，去重后再扫）、跳过空路径（否则相对路径会去删 cwd）、只认文件名 `live-*.json`、只按 `statSync().mtimeMs` 判年龄、**不解析内容**；unlink 失败的计入 `kept` 不抛。返回 `{removed, kept}`。放在 `lib/executor.js` 而不是 `lib/concerto-reconcile.js`：写者拥有自己产物的生命周期，也避开 `reconcile → session-classify → executor` 的新循环边。
- **`lib/index.js:34` + `:269-276`** —— 启动收敛那段（`:254` 的 reconcile 之后、`:280` 的 #196 marks 清理之前）接上清理：删了几个记一行日志，整体 try/catch 只记不抛，不挡插件加载。宿主无热重载 ⇒ 这条要重启才在真会话里生效。
- **`docs/state-machine-design.md:102`** —— 补「心跳文件的自动清理（与上面那条墓碑压缩无关）」一条：写清只删 >7 天、只看 mtime 不解析内容、删错的代价是退回 UNKNOWN（保守拒绝，不会假判活），并明确墓碑 `settled-*.jsonl` 仍只手动压缩（不改 `:100` 的口径）。
- **`test/executor-liveness.test.mjs`** —— 三条新用例：`:88` 新进程 + 临时 cwd 跑 `node lib/executor.js`（预建 `.coordinate/runtime`，注入 `DSH_COORDINATE_DIR` 防它写生产 marks），断言 demo OK 且 cwd 的 runtime **为空**；`:118` 带 `heartbeatRoot` 的执行器心跳落在注入根、cwd 那份不写；`:145` 清理器只删 8 天前的 `live-cli-1-111.json`、留下新心跳与 `settled-notes.jsonl`、重复 root 去重。
- 未动：`lib/session-classify.js` 的判活口径、墓碑文件、现存 77 个历史文件（施工单第 6 步：现场清理由主管另定）。

## 验证

- 单文件：`node --test test/executor-liveness.test.mjs` → **11/11 绿**。修复前该新增的 demo 用例是红的，actual 就是真检出的 `live-cli-94612-1796994424641.json`（先红后绿，不是写了个恒真断言）。
- 端到端两条路：临时 cwd 直接 `node lib/executor.js`，修复前 runtime 从 0 → 1 个文件，修复后 0 → 0；仓库根跑完 `git status --porcelain` 为空。
- 清理器另起**新进程**验（不是同进程序内自测）：`.coordinate/tmp/probe-sweep-252.mjs` → `{"removed":["live-cli-1-111.json"],"kept":1,"left":["live-cli-2-222.json"]}`，exit 0。
- 全量：`npm test` → **836/836 pass, 0 fail**（首轮曾红在 `fatal: not enough memory for initialization` / `Cannot read properties of undefined (reading 'worktree')`，都是机器内存压力下 git 起不来，原样重跑即绿；与本单改动无关）。
- `node scripts/self-check-constraints.mjs` → **PASS**。
- 判据闸 `code_constraints check` → **VERDICT: PASS**（报告见合并回执）。

## 遗留

- 现存 77 个历史心跳文件没删（施工单第 6 步明确留给主管）；重启插件后新清理器只清 >7 天的，所以 2026-12-09 那批要到 12-16 之后才自然消失，急的话可手工删 `.coordinate/runtime/live-*.json`。
- 清理只在**插件加载时**跑一次：常驻宿主不重启就不会触发。
- 更正（#253）：曾记「`flushBeat()` 写盘要求 `<root>/.coordinate/runtime` 已存在」，**不成立** —— `writeFileAtomic` 第一步就 `mkdirSync(dirname(file), { recursive: true })`（`lib/fs-lock.js:292`），新克隆的仓里心跳照样落盘；自检里显式 `mkdir` 只是给断言留一个可读目录。真正的落点问题是不传 `cwd`（`livenessRoot(undefined)` → 仓根），已在本单修掉，不存在「存量天花板」。
- `sweepStaleLiveness` 只按 mtime 判：一台机器长时间挂起（时钟跳变）时可能误删仍然属于活进程的心跳，后果是那头判活退回 UNKNOWN（保守方向），不会假活。

- [经验] 自检/测试里的执行器必须显式给 `heartbeatRoot`（或注入 `spawnFn` 不起心跳），别让它借 `livenessRoot(cwd)` 落盘：`cwd` 为 `undefined` 时 `resolve('')` = `process.cwd()`，自检就写进被检仓库 —— 与 #147/#233/#236 同一机制。 @nongate: 判据引擎只看 diff 文本，判不了「demo 跑起来会不会往真实落点写」这类运行时副作用；要机器挡得住得自建「跑 demo 后快照 cwd 产物」的判据（本单的 `test/executor-liveness.test.mjs:88` 就是它的人工雏形）。
