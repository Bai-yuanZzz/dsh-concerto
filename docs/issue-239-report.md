# #239 报告：#236 守卫按实际落点判生产 + 夹具搬进 tmpdir

> 行号基准：按 main `683fdf0` 取（本副本 base，也是本单改动后的工作区）。

## 问题

`#236` 的守卫有两处边角（三审实测，都是判错对象）：

1. **判生产不看目标文件**。`lib/coordinate-home.js:133` `assertNotTestProductionWrite(file)` 收了 `file`，
   却只用 `coordinateHome()` 判生产（旧 `isBlockedProductionWrite` 末行），完全不看 `file`。
   于是测试进程 + 真实 HOME 下 `upsertProject(patch, <临时文件>)` 被 `PRODUCTION_WRITE_REFUSED` 拒，
   错误文案还点名那个临时文件（审校 probe4 实跑复现）。四个调用点
   （`lib/session-roles.js:146`、`lib/studio-projects.js:53`、`lib/studio-workspaces.js:129`、
   `lib/web-server-targeting.js:114`）都传 `file`，全都在「判错了对象」的射程里，只是仓库内没有
   走「测试进程 + 真实 HOME + 自定义 file」这条路的用例，所以是潜在假阳性。
2. **夹具在受限沙箱起不来**。旧 `makeFakeHome()` 只在 `dirname(tmpdir())` / `dirname(dirname(tmpdir()))`
   下建目录，workspace-write 沙箱里 `mkdtempSync` 直接 EPERM —— 两条用例以「环境 Error」（不是断言失败）
   收场。它「不在 tmp 下」的理由是怕被 tmp 特判蒙对，而那个 tmp 特判在 #236 里已删（生产口径改按
   `os.userInfo()` 判），理由已失效。

## 根源 vs 表面

**根源**是判生产时的**判据入参选错**：拿「解析出的落盘根」当被写对象，而落盘根只是 `file` 的**缺省值**。
调用方显式给了目标文件时，被写对象就是那个文件。修在机制上是把「落点」做成判据的第一个入参，
而不是在 `assertNotTestProductionWrite` 里补一条 `if (file !== coordinateHome()) …` 的特判。

**表面**层是夹具的目录选型；那一处只是构造位置，改回 tmpdir 后判别力不变（判别力来自
`os.userInfo()` 不跟 `HOME` 走，不来自「目录不在 tmp 下」）。

## 做法

- `lib/coordinate-home.js`
  - `:90` `realUserCoordinateDir(realHome = realUserHome())` 加可选入参（原先写死，改名后的调用方要能注入
    `realHome`，与 `isBlockedProductionWrite` 的注入面保持一致；老调用点不传参行为不变）。
  - `:114-118` `isBlockedProductionWrite({ … , file })`：前两条口径不动（`DSH_COORDINATE_DIR` 显式指定放行、
    非测试进程放行），末行由「`coordinateHome()` 与生产根**相等**」改为「目标落点**落在**生产根之内」：
    `isInsideDir(file ?? coordinateHome(env), realUserCoordinateDir(realHome))`。`file` 缺席时入参就是
    `coordinateHome()`，与旧口径等价（相等是包含的特例）。
  - `:133` `assertNotTestProductionWrite(file = coordinateHome(), opts)`：把 `file` 透传给判据
    （`isBlockedProductionWrite({ ...opts, file })`，`file` 优先于 `opts` 里的同名键）。缺省语义写在
    JSDoc 里：不传 `file` = 按落盘根判（#236 旧口径）；传了就按实际落点判。
  - `:137-146` 错误文案点名**真被拒的那个文件**，并把「真实台账根」显式打出来（旧文案打的是
    「解析出的落盘根」，恰恰是判错的那个对象）。
  - `:164-172` 新增内部 `isInsideDir(file, dir)`：`resolve` 归一（吃掉 `a/../b`、尾分隔符）后按
    `dir + sep` 前缀比，win/mac 大小写不敏感；与既有 `samePath` 同址。
- `test/coordinate-home-guard.test.mjs`
  - `:63` `makeFakeHome()` 改 `mkdtempSync(join(tmpdir(), 'cs-236-fakehome-'))`，删掉两级 fallback 与
    「不在 tmp 下」注释（注释改为说明判别力来自 `os.userInfo()`）。
  - `:158` 新用例：测试进程 + 真实 HOME 下 `upsertProject(patch, <临时文件>)` **放行并真写**；同一 env 下
    `isBlockedProductionWrite()` 仍为 `true`（证明落盘根口径没被放宽）。
  - `:173` 新用例：同一函数传**生产根下**的路径仍拒，且断言文案含那个文件。
  - `:189` 新用例：`makeFakeHome()` 的产物必须在 `tmpdir()` 之内（`relative` 不含 `..`、非绝对路径）。
    这条是构造断言，用行为断言而非源码 grep。
  - 文首「反证」段补 #239 两条。

## 验证

- `node --test test/coordinate-home-guard.test.mjs`（裸跑、`DSH_COORDINATE_DIR` 清空，即 #236 最坏跑法）：
  11 条全绿（#236 原有 8 条 + #239 新增 3 条）。
- **反证 A**（去 `file` 判断：末行改回 `isInsideDir(coordinateHome(env), …)`）→
  `#239 显式目标文件按实际落点判` 变红（10 pass / 1 fail），其余不变。已还原。
- **反证 B**（`makeFakeHome` 改回 `dirname(tmpdir())`）→ `#239 makeFakeHome 建在 tmpdir 之下` 变红
  （10 pass / 1 fail）。已还原。
- 全量 `npm test`：`tests 781 / pass 781 / fail 0`（含 `scripts/self-check-constraints.mjs` 的 PASS）。
  跑前备份、跑后比对 `~/.dsh/coordinate/marks.json`：sha256 `b2e17e7f…07d10` 前后一致，末次写入时间仍是
  本单开工前的 09:22:11 —— 本单没碰生产台账。
- 判据引擎（`code_constraints action=check`，表源 `tree:683fdf0`）：`VERDICT: PASS`。

## 遗留

- `DSH_COORDINATE_DIR` 显式指定时一律放行，**即使显式 `file` 指向真实台账根**：这是 #236 已声明的
  取舍（调用方自己的隔离开关），本单不改；要收紧的话得先给出「谁的显式指定算数」的判据，否则沙箱
  用例全被误伤。
- `isBlockedProductionWrite` 取自「包含」后，`DSH_HOME` 指到真实 `~/.dsh/coordinate`（多套一层）时也会拦
  —— 旧口径（相等）不拦。这一支在真实宿主上没人这么配，属收紧方向，未加用例。
