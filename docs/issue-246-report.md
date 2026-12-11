#246 `--test-isolation=none` 全量全红：夹具占共享 marks.json

> **存档：以下 `path:line` 按本单 `a13fc1f` 的成品树取（当时那棵树，`git show a13fc1f:<path>`）；行号基准与取值同源。**

## 问题

干线 `node --test-isolation=none --test "test/*.test.mjs"` 全红（812/812），首错 `EISDIR ... <DSH_COORDINATE_DIR>/marks.json`。`npm test` 默认按文件隔离进程、每文件一份落盘根，所以这条口径一直被掩盖。

机制（不是症状）：`test/helpers/coordinate-home.mjs` 在 `isolation=none` 下每进程只求值一次 —— 全仓一套用例共用同一个 `DSH_COORDINATE_DIR`，而**没有任何东西保证那个根上的 `marks.json` 是文件**。两个夹具在该位置 `mkdirSync` 建目录，此后所有严格读（`readMarksFileStrict()` → `MARKS_READ_FAILED`）与逐条宽松读（`warnDropped`）全部 `EISDIR`；一个夹具的 `beforeEach` 清表又在别人的用例里抛，红被记到不相干的名字上。

另有两处同类病、只是表现不同：夹具假设「进程里我是第一个」的**模块级状态** —— 清理节流窗口 `lastAutoSweep`（60 分钟，模块级）、`warnDropped` 去重表（键 = `what|错误码`，模块级）。同进程跑时它们被前面的用例推着走，断言就红。

## 做法

1. **helper 两道闸**（`test/helpers/coordinate-home.mjs:48`、`:54`、`:56`、`:76`）：`assertMarksSlotNotDirectory()` 在导入前发现继承的 `DSH_COORDINATE_DIR/marks.json` 已是目录就直接抛 `TEST_COORDINATE_POLLUTED`（每进程一次，文案里写「测试污染」+ 删目录提示），不再让整轮用例各报一次 EISDIR；`reserveMarksSlot()` 把自己那份根上的 `marks.json` **预先占成空表文件**（`wx`），谁再 `mkdirSync` 同一路径当场 `EEXIST` —— 红的是夹具自己，不是之后 800 条用例。
2. **三个真凶夹具改私用落盘根**（各自 `mkdtempSync` + 临时改 `DSH_COORDINATE_DIR` + `finally` 还原）：`test/marks-warn-dropped.test.mjs:22`、`:30`（`withPollutedDir`，污染目录只在本文件内生效）、`test/marks-read-failure.test.mjs:84`、`test/marks-ttl-boundary.test.mjs:103`。
3. **两处模块级状态假设**：`test/marks-ttl-boundary.test.mjs:110` 把 `now` 推到 `Date.now() + 2h`（> 1h 窗口）保证「这条自己到期」，不再依赖节流窗口是空的；`test/marks-persist-failure.test.mjs:72` 在 #170 ③ 里补 9 次同类失败 —— 去重规则是「第 1 条 + 之后每 10 条」，无论起点是几，这 10 次里必有一条落到 `(n-1)%10===0`，断言仍是「已提交未校验必须留一条告警」。
4. **提示没改行为**（`lib/session-roles.js:464`、`:467`、`:480`）：`MARKS_READ_FAILED` 在目标路径其实是目录（EISDIR）时多一句「多半是测试污染，删掉该目录后重试」。「读不到就不写」的闸一点没松。
5. **回归网**（`test/marks-isolation-none.test.mjs:37`、`:51`、`:68`）：把两个真凶文件 + 一条读 marks 的用例放进同一个进程跑（串味回归）；共享根占位被抢时 `EEXIST`；继承的污染根报「测试污染」且只报一次。
6. **文档**（`README.md:249`、`changelog.d/246.md`）：写清 `--test-isolation=none` 的前提、夹具自带落盘根、模块级状态跨文件保留。

## 验证

- `node --import ./test/helpers/coordinate-home.mjs --test-isolation=none --test "test/*.test.mjs"` → `tests 836 / pass 836 / fail 0`，exit 0（修复前同一命令全红）。
- 中间轮如实记账：本单第 2 次全量是 835/836，唯一红的是 `#170 ③`（告警被去重窗口吞掉）；按第 3 条修完后第 3 次全量 836/836。
- `npm test`（默认按文件隔离）→ `tests 836 / pass 836 / fail 0`，exit 0。
- `node --test-isolation=none --test test/marks-isolation-none.test.mjs` → 3/3 pass。
- 机制反证（临时根上把 `marks.json` 建成目录后调库）：`updateMarksFile` 抛 `MARKS_READ_FAILED`（probe 输出 `{"readErr":null,"writeErr":"MARKS_READ_FAILED"}`）—— 旧夹具造成的就是这个洞，不是读侧容错不够。
- 生产台账未被碰：`C:\Users\White\.dsh\coordinate\marks.json` sha256 `1FD45CADF84A5223CC1C14167AA82B3F79982DF5924A535ED1A95F57C7A95A35`、1977 字节，与开工前一致。

## 遗留

- 「只许每进程一份落盘根 + 夹具不许占共享根」目前靠 helper 运行时闸 + 回归用例兜底，没有进 `lib/constraint-defs.js` 的机器判据（静态 diff 判不出「这个 `mkdirSync` 之后会被谁读到」）。若复发（≥2），再铸判据单。
- 模块级状态清单仍无：`lastAutoSweep`、`droppedCounts`、内存 `MARKS` 表都还在。本单只保证**现有**用例不再假设自己是第一个，新用例仍可能踩。
- `--test-isolation=none` 仍不在 `npm test` 里（没进 CI 位），所以这条口径继续靠手动跑；真要常态守，得单立 CI/脚本单。

- [经验] `--test-isolation=none` 的假红几乎总是「夹具假设自己是进程里第一个」：既包括共享落盘根上的坏落点（目录占 `marks.json`），也包括模块级计数器/节流窗口；修法是让夹具自带落盘根、让断言与计数器起点无关，而不是在读侧加容错。 @nongate:判据引擎只看 diff 里的字面量，判不出「某处 `mkdirSync(共享根)` 之后会被同进程的哪条用例读到」，只有实跑 `--test-isolation=none` 能证明，故本单靠回归用例 `test/marks-isolation-none.test.mjs` 兜底，未铸新判据。
