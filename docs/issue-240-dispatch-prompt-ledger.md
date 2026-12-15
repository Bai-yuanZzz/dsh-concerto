# #240 派单任务书教 worker 跑必被拒的台账命令（附两处同类小洞）

> 行号按 main `98394ee` 取（#250 全篇重取；本文件里的 `path:line` 均按该树）。写作时的基准 `2237a2e` 早于本单新增的用例，`test/ledger-row-defaults.test.mjs:68` 这类引用在那棵树上解析不到。

## 问题：表面是文案，根源是写盘点漏改

- **表面**：派单任务书里三行进度上报 `code_op set id=N progress=…` 不带 `work=`。worker 的 cwd 是副本，
  而台账只能落主工作树（`lib/concerto-ledger-root.js:71` 的 `assertLedgerAtRoot`，`#166` 合入的闸）——
  三个里程碑的进度上报会被 `LEDGER_NOT_AT_ROOT` 全部拒掉，`progress` 永远进不了主台账。
- **根源**：`workDir()` 在调用方没给 `work` 时解析回**会话 cwd**。`#166` 把「台账写在哪」变成了有闸的机制，
  但任务书模板是同一机制的另一处写盘点，仍在靠缺省值 —— 派出去的单让你执行一条必定被拒的命令，不是文案瑕疵。
  修在模板（插值派单方手里的 `dir`），不在 worker 侧补猜。
- **同类的第二处**：结算回执（报告里的提交号解析不出来时）教 worker 用 `code_op set id=N status=REVIEW report=…`
  重落，同样缺 `work=`（`lib/concerto-dispatch-land.js:254`）。
- **低 2**：`ROW_DEFAULTS` 是模块级对象，`Object.freeze` 只冻外层；内层 `tags/folders/progress` 三个数组是
  **所有缺省行共用的同一个实例**。当时 `lib/` 内无 in-place 写（已全量 grep），但谁写一次
  `row.progress.push(...)` 就串到所有缺省行。
- **低 3**：`concerto-reconcile` 的 `catch` 把 `mutateLedger` 的所有异常一起吞（含 `LEDGER_NOT_AT_ROOT`）。
  从副本跑一次收敛，结果和「没有孤儿」长得一模一样，谁也不知道它白跑了。

## 做法

- `lib/concerto-dispatch-prepare.js:37-50`：三个里程碑命令行统一插值 `work="${dir}"`（`dir` 是派单方手里的主仓根），
  并在块尾加一句「`work=` 不能省」的理由 —— 让下一次改模板的人看得见闸。
- `lib/concerto-dispatch-land.js:253-254`：结算回执里的重落命令补 `work="${dir}"`。
- `lib/concerto-store.js:506-516`：`ROW_DEFAULTS` 常量改成工厂 `rowDefaults()`，每次取新的内层数组；
  两处使用点 `:538`（新增行）与 `:564`（改老行）改调工厂。**没有**给数组套 freeze：冻结只让越界写抛错，
  工厂让 bug 写不出来。
- `lib/concerto-reconcile.js:47-52`：`stats` 增加 `refused: []`；`:78-84` 的 catch 单放 `LEDGER_NOT_AT_ROOT`
  进回执（`{dir, code, reason}`），其它错误照旧「下次启动再收」。
- `lib/index.js:255-260`：启动收敛读到 `stats.refused` 非空时打一行 info，点名被拒目录并给出 `work=<主工作树>` 的改法。

用例（新增/扩展）：

- `test/dispatch-prompt-work-scope.test.mjs`：直接对 `forgeOutgoing` 生成的字符串断言 —— 任务书里每一行含
  `code_op set` 的都必须带 `work="<主仓>"`，且里程碑恰好三行。不起子进程。
- `test/ledger-row-defaults.test.mjs:68`（④）：两条缺省行的 `tags/folders/progress` 不是同一实例，
  就地 `push` 一行不污染另一行。
- `test/reconcile-ledger-root.test.mjs`：真 `git worktree` 副本里放一份 RUNNING 台账 → 收敛被根闸拒，
  `stats.refused` 带 `dir/code/reason`；主工作树那条照旧收敛且 `refused` 为空。

## 验证

- `npm test`：792 pass / 0 fail（含本单 8 条新断言）。
- 三条新用例都是**对旧实现必红**的：④ 在旧代码上 `notEqual` 直接失败；任务书用例在旧代码上找不到 `work=`；
  收敛用例在旧代码上 `stats.refused` 是 `undefined`（读 `.length` 就抛）。

## 遗留

- 没有放宽 `assertLedgerAtRoot`：#166 声明的取舍（`work=<副本>/lib` 子目录、非 git 目录 fail-open）原样保留，
  等真出现子目录假台账另开单。
- `lib/concerto-dispatch-prepare.js:98-99` 的 triage 放行命令（`code_op set id=N triage=branch`）仍不带 `work=`：
  那条回执给的是调用方（主 Agent，cwd 在主仓），不是 worker 任务书，而且 `checkTriage` 手上没有 `dir`。
  若以后允许 worker 自己解 triage，同一处要补。
- 启动收敛的留痕走 `ctx.logger?.info`：宿主没装 logger 时这行看不到，孤儿 RUNNING 仍会挂着（不会静默改账，
  只是没人被告知）。

- [经验] 闸加了新判据（如台账只能落主工作树）时，要逐个写盘点扫「还在教用户跑旧命令的模板」，模板文本也是写盘点；只加运行时闸不扫模板，就会成批产出必被拒的指令。 @gate:无对应判据 id（判据引擎不解析任务书模板文本里命令行是否带 work=），故 @nongate:模板字符串是否带必需参数属语义完整性，机器只能断「出现了 code_op set」，断不出「缺哪个参数」；本单用单测直接断言生成字符串，但那只覆盖本模板
