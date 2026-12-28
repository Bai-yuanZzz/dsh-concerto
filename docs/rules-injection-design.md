# 规则层按需注入设计（#279 逐条分类清单）

## 现场与口径

- 主仓 `.Concerto/memory/rules.json`（运行时台账）现场 **44 条**：43 条 `scope.kind='all'`、1 条 `roles`、**0 条 `constraint`**；`code_op rule list` 注入 **5372/2000 字**，角色过滤形同虚设。
- 内置判据 **42 条**（`code_constraints action=list` / `lib/constraint-defs.js`）：`outside-write-scope`、`delete-not-declared`、`dependency-added`、`data-migration`、`secret-in-code`、`auth-weakened`、`outbound-network`、`ci-or-hook-changed`、`irreversible`、`test-removed-idle`、`contract-key-added`、`marks-ttl-in-write-path`、`constraint-rules-modified`、`shell-template-injection`、`state-probe-failopen`、`gate-engine-no-static-import`、`test-double-always-success`、`changelog-fragment-only`、`changelog-fragment-bullet`、`changelog-fragment-name`、`changelog-fragment-missing`、`blame-code-mapped`、`doc-line-ref-basis`、`doc-line-ref-targets`、`path-cmp-unnormalized`（#403），加档② 落地 17 条 `report-on-disk`、`lesson-declare-home`、`fix-root-mechanism`、`flatten-evidence-args`、`diff-shared-fields`、`sweep-dead-selfrefs`、`state-root-parity`、`lesson-gate-exists`、`plugin-name-threeway`、`plan-deviation-declared`、`report-line-ref-live`、`stamp-receiver-side`、`docs-exit-run-verified`、`review-coverage-denominator`、`test-process-dual-signal`、`npm-test-no-prod-marks`、`main-merge-only`（#280，`lib/constraint-defs-rules.js`，全部 WARN）。
- 本单只落**代码层四处小改 + 这份清单 + 测试 + 碎片**；分类数据属运行时状态，由主管在合并后用 `code_op rule add/remove` 执行，本单不碰 `.Concerto/memory/rules.json`（施工单显式列为不在写域）。
- 三档口径：**①** 已有 builtin 判据能兜住 → 标 `@gate:<id>`，`addRuleCore` 派生 `constraint={id,level:'WARN'}` 且 `scope.kind='gate'`，退出提示词注入，判据走 `def.run`；**②** 可新写机器判据 → #280 已落 `lib/constraint-defs-rules.js` 17 条（全部 WARN），规则台账退出注入待主管合并后按 `@gate:<id>` 收口，收口前暂留注入块但按 phase tag 收窄；**③** 判不了（流程/身份/归因/环境经验）→ 给 phase tag 与 `scope.roles`，仍靠提示词但按 issue/role 收窄。
- 本文**不写 `path:line` 引用**，一律按函数/模块名指认：文档成批坐标引用的 banner 与取值同源纪律见 `lib/constraint-doc-line-ref.js`，避免本文自己成为需要按某棵树重取行号的对象。
- #284 收口后的现场（本节第 1 行是 #279 分档**之前**的旧值，保留作基线）：同一份 `rules.json` 为 **44 条 / `scope.kind='gate'` 28 条 / `constraint` 28 条 / 可注入 16 条**；`code_op rule list` 的 `injectedChars` 为 2589/2000 字（不给 tags 的向后兼容口径）。`code_constraints action=list` 判据共 **41 条**（已含 #280 的 17 条，不是 41+17）；写入期校验另取 `loadConstraints` 三层合并后的 id 集合，项目层 `docs/constraints.md` 与 `rules.json` 规则层派生的自定义 id 同样算真判据。

## 逐条分类（44 条，按台账顺序）

| # | 规则 id | 摘要 | 档 | 归宿 / 建议判据 id | phase tag | scope.roles |
|---|---|---|---|---|---|---|
| 1 | r-mx2kvwkq-2go | 审查/排查报告必须当场落盘 | ② | report-on-disk | evidence,report,review | all |
| 2 | r-mx2kxmjx-1hq | PS 陷阱 / BOM / 代理环境变量 | ③ | @nongate:环境经验，判不了 | env,tooling | worker,tech-lead |
| 3 | r-mx8zy673-2b9 | 拼进命令/正则的参数先锚定或转义 | ① | @gate:shell-template-injection | — | gate |
| 4 | r-mx97uohm-6lq | 经验条目必须声明归宿 | ② | lesson-declare-home | lesson,gate | all |
| 5 | r-fmxcjukhr-q7 | 修 bug 必须堵在机制上 | ② | fix-root-mechanism | lib,lesson | all |
| 6 | r-fmxcjukhs-447 | 路径判定先 resolve + normalize | ① | @gate:outside-write-scope | — | gate |
| 7 | r-fmxcjukht-68s | 证据日志入参压平 | ② | flatten-evidence-args | evidence,lib | all |
| 8 | r-fmxcjukhu-3un | 改共享函数逐字段对照旧实现与调用点 | ② | diff-shared-fields | lib,test | all |
| 9 | r-fmxcjukhw-6jg | 闸/校验改动走真实执行边界 | ① | @gate:gate-engine-no-static-import（辅 test-double-always-success） | — | gate |
| 10 | r-fmxcjukhx-610 | 删文件的单要扫「谁还在自称可跑」 | ② | sweep-dead-selfrefs | test,docs | all |
| 11 | r-fmxcjuki0-7pg | 读台账字段做查表前 grep 全部写入方 | ① | @gate:blame-code-mapped | — | gate |
| 12 | r-mxfgs7am-1tj | 读写同状态机制的测试要让两侧各自找根 | ② | state-root-parity | test,lib | all |
| 13 | r-mxfjb49v-23b | 教训必须落成机器闸 | ② | lesson-gate-exists | lesson,gate | all |
| 14 | r-mxfjb4am-67f | 改插件包名三同步 | ② | plugin-name-threeway | tooling,infra | all |
| 15 | r-mxfjb4bj-ol | 备单 write_scope 显式列根目录文件 | ① | @gate:outside-write-scope | dispatch,gate | gate |
| 16 | r-mxfjb4cj-j4 | 下「已吸收/可关」结论前按 hunk 对主干 | ③ | @nongate:合并流程判断，判不了 | merge,evidence | tech-lead |
| 17 | r-mxfjvipz-w | code_op 写操作显式带 work=<仓库根> | ③ | @nongate:工具调用现场，判不了 | tooling,dispatch | tech-lead |
| 18 | r-mxfmbueu-kb | 判读台账/JSON 证据必须 JSON.parse 后读字段 | ③ | @nongate:归因判读，判不了 | evidence,review | reviewer,auditor,tech-lead |
| 19 | r-mxfq13r8-50a | 施工单偏离必须在报告里显式写「偏离第 N 步」 | ② | plan-deviation-declared | （核心，always-on） | all |
| 20 | r-mxfr5rmg-x | 判死/写权结论同时读 marks.json 与 settled 墓碑 | ① | @gate:marks-ttl-in-write-path | — | gate |
| 21 | r-mxg4nj0s-208 | 报告/任务书里每个 file:line 当场 grep -n 取现场值 | ② | report-line-ref-live | report,review | all |
| 22 | r-mxh3npd8-3xk | 来信应带来源标识 | ③ | @nongate:跨会话身份，判不了 | identity,letter,dispatch | tech-lead,worker |
| 23 | r-mxh45fvj-2cj | 来源标识由收到投递那侧插件盖章 | ② | stamp-receiver-side | lib,test,identity | all |
| 24 | r-mxh5x3q6-6ue | 备单 write_scope 必须显式含 changelog.d/** | ① | @gate:outside-write-scope | dispatch,gate | gate |
| 25 | r-mxh66qwr-54m | 承诺面文案里的「出口」要真跑一遍 | ② | docs-exit-run-verified | docs,lib,test | all |
| 26 | r-mxh7xvl2-3e8 | 回执自报用了哪份表/哪个进程 | ③ | @nongate:原文自述约束引擎没有对应判据 id，空归宿，判不了 | evidence,lib,test | reviewer,tech-lead |
| 27 | r-mxh9jych-74l | 插入代码后引用该文件的文档需同单重取 | ① | @gate:doc-line-ref-targets（辅 doc-line-ref-basis） | — | gate |
| 28 | r-mxh9vbob-6u | 文档成批 path:line 必须标明按哪棵树取 | ① | @gate:doc-line-ref-basis | — | gate |
| 29 | r-mxha034k-2ja | magpie 每账号同时 2 会话，派前 list_agents | ③ | @nongate:上游基础设施状态，判不了 | dispatch,infra | tech-lead |
| 30 | r-mxhlfduy-2ym | 子会话被打断先 send_message 续跑 | ③ | @nongate:会话死活流程，判不了 | dispatch,infra | tech-lead |
| 31 | r-mxhv3u51-t6 | 审校 TEST-COVERAGE 分母只数需执行命令的验证项 | ② | review-coverage-denominator | review,test | all（原 roles: reviewer，保留） |
| 32 | r-mxhvfjrg-2kz | worker 会话永远不写 VERDICT 行 | ③ | @nongate:写者身份，判不了 | （核心，always-on） | worker |
| 33 | r-mxhvn8ip-6i2 | 改动后凡引用该文件 :行号 的文档与注释要重取 | ① | @gate:doc-line-ref-targets | — | gate |
| 34 | r-mxhwis0k-4h7 | 文档/注释 path:line 按合并后会落地的树取 | ① | @gate:doc-line-ref-basis | — | gate |
| 35 | r-mxhymm63-1ns | 同一副本同时只挂一个写者 | ③ | @nongate:会话编排流程，判不了 | dispatch,worktree | tech-lead,worker |
| 36 | r-mxhyubue-1uh | 审校 PASS 触发自动合并，想再改要赶在结束前 | ③ | @nongate:合并闸时序，判不了 | review,merge | tech-lead,worker |
| 37 | r-mxi7n2f5-20y | 改判据本身的单会被旧判据挡住 | ③ | @nongate:新旧口径兼容判断，判不了 | verify,merge | tech-lead,reviewer |
| 38 | r-mxi8pxtu-41p | 判测试进程要看 argv 与 execArgv 两个数组 | ② | test-process-dual-signal | test,env | all |
| 39 | r-mxidok4y-1mh | npm test 不落生产，裸跑测试文件才会抹 marks | ② | npm-test-no-prod-marks | test,env | all |
| 40 | r-mxil0l5w-23i | 副本开工第一步先 git merge main | ③ | @nongate:工作流顺序，判不了 | （核心，always-on） | worker |
| 41 | r-mxism08r-2xq | 审校空报告/未结算先 list_agents 看死活 | ③ | @nongate:会话死活流程，判不了 | review,dispatch | tech-lead |
| 42 | r-mxiwtthp-5mn | 别在副本里跑全量 npm test | ③ | @nongate:环境时序，判不了 | （核心，always-on） | worker |
| 43 | r-mxjjvp0z-6xy | 写「零写点」必须逐值贴现场输出 | ③ | @nongate:归因证据判读，判不了 | evidence,review | reviewer,auditor |
| 44 | r-mxk29rmm-9l | 主干只接合并闸产生的 merge commit | ② | main-merge-only | merge,dispatch | all |

**每档条数：① 11 条 / ② 17 条 / ③ 16 条 = 44 条。**

## 档①（11 条）：标 `@gate:<id>` 退出提示词注入

`@gate:` 是工作区既有约定（见 #4）。`addRuleCore` 从文本里派生 `constraint={id,level:'WARN'}`、把 `scope.kind` 记为 `gate`；`ruleAppliesTo` 与 `rulesSectionText` 都不让 gate 规则进注入块，`loadConstraints` 把同名 builtin 判据的 `source` 记成 `rule`，判定走 `def.run`（`lib/constraint-engine.js`）。

| 判据 id | 规则序号 | 覆盖说明 |
|---|---|---|
| shell-template-injection | 3 | 模板插值拼进 shell/正则 sink 即 FAIL，涵盖锚定/转义的机器可判部分 |
| outside-write-scope | 6、15、24 | 写域判定（resolve + normalize 已在判据侧），含根目录文件与 changelog.d/** 两条备单纪律 |
| gate-engine-no-static-import | 9 | 合并闸/放行判定不得进程内静态导入判据引擎；`test-double-always-success` 辅判替身断言 |
| blame-code-mapped | 11 | 归因读台账字段必须是码而不是自由文本 |
| marks-ttl-in-write-path | 20 | 判死/写权读 marks.json 与 settled 墓碑两个来源 |
| doc-line-ref-basis | 28、34 | 成批 path:line 的 banner 与「按哪棵树取」同源 |
| doc-line-ref-targets | 27、33 | 引用范围是否越界（函数语义对应仍靠审校人工抽样） |

- 同一个判据 id 允许多条规则命中（`loadConstraints` 用 Map 按 id 合并），不新增判据 id，不动 `lib/constraint-defs.js` 清单。
- `changelog-fragment-only` / `changelog-fragment-bullet` / `changelog-fragment-name` 三条内置判据已经覆盖碎片纪律，台账里没有对应规则文本，无需派生；`constraint-rules-modified` 同理是规则台账自身的变更提醒。

## 档②（17 条）：判据 id + 触发条件 + 反向用例设计

- **17 条实际来源（#280 已落地）**：本表 17 行对应台账规则序号 1、4、5、7、8、10、12、13、14、19、21、23、25、31、38、39、44；判据代码落在 `lib/constraint-defs-rules.js` 的 `RULES_DEFS`，经 `lib/constraint-defs.js` 的 `DEFS` 数组 + `DEF_BY_ID` + `BUILTIN` 接线；第 4 列每条反向用例在 `test/constraint-defs-rules.test.mjs` 各有一个对应用例（21 用例全绿：17 条反向用例 + 清单/出口/作用域/空 diff 四条断言，反向用例含「摘掉该 def 必红」）。
- #280 已把这 17 条落进 `lib/constraint-defs-rules.js`，全部 WARN、不设 `unknown`。每条第 4 列的「反向用例」即改回现状就红的证明，与 `test/constraint-rule-derived.test.mjs` 同一夹具形状（临时 git 仓 + 未跟踪文件算全新增行 + `checkDiff`），已在 `test/constraint-defs-rules.test.mjs` 逐条实现。

| 判据 id | 规则 | 触发条件 | 反向用例设计 |
|---|---|---|---|
| report-on-disk | 1 | REVIEW 报告含「实测/已跑」段，但 diff 无 docs/ 或台账新增 | 只发会话、不落盘的报告应命中；改回不加判据时该夹具全绿即算红 |
| lesson-declare-home | 4 | 新增 `- [经验]` 行缺 `@gate:` 与 `@nongate:` | 补一行无归宿经验应 FAIL；把判据的正则去掉则夹具全绿 |
| fix-root-mechanism | 5 | diff 只在症状路径叠 guard 而共享函数未改 | 构造「三处调用点各加判空」应 FAIL；只看关键词命中数则漏判 |
| flatten-evidence-args | 7 | 证据日志写入函数签名出现可被覆盖的字段对象 | 夹具保留单 JSON 字符串参数应不命中，改回多参数对象应 FAIL |
| diff-shared-fields | 8 | 改了共享函数导出但调用点未同步新字段 | 构造丢字段的 diff 应 FAIL；只按文件名比对则夹具全绿 |
| sweep-dead-selfrefs | 10 | 删文件后 CHANGELOG/README 仍引用该路径的「可跑」命令 | 删文件并在 README 留死命令应 FAIL；只扫 docs/ 则漏判 |
| state-root-parity | 12 | 状态机制测试夹具把 cwd 与 root 设成同一目录 | 该夹具应 FAIL；改回不查 cwd 的判据则根不一致缺陷全绿 |
| lesson-gate-exists | 13 | 报告写「教训已修」但 diff 无 `lib/constraint-defs-*.js` 变化 | 只写文档的单应 FAIL；把 id 清单硬编码进判据则新增模块被漏判 |
| plugin-name-threeway | 14 | 新增行命中三处真实形态（`insert name:` / `dependencies`·`dsh.bundles` 键 / `junction` 路径片段），叙述性文字不算 | 三处形态缺一应 FAIL；只查 patch.yml 时另两处缺失全绿 |
| plan-deviation-declared | 19 | 施工单有 N 步，报告未出现「偏离第 N 步」字样却存在偏离 | 构造已知偏离单应 FAIL；`code_op dispatch` 返工豁免分支需单独钉住不误伤 |
| report-line-ref-live | 21 | 报告/任务书里的坐标不是当场 grep -n 出的现场值 | 放一条按 diff 偏移推算的坐标应 FAIL；只查格式不查目标文件则全绿 |
| stamp-receiver-side | 23 | 跨会话模板里拼调用方传入的身份字段 | 构造模板拼 `${from}` 形态应 FAIL；只查 `byRole` 一处则换个入口全绿 |
| docs-exit-run-verified | 25 | docs 写「走 code_op op=unmark」类出口但无对应错误场景用例 | 造出 UNKNOWN 归属错误并断言 unmark 真能删；去掉这条判据则该出口说明再次失真 |
| review-coverage-denominator | 31 | 审校报告 TEST-COVERAGE 分母把读文件/grep 计成未执行 | 构造 executed=0 的假报告应 FAIL；只看 `VERDICT:` 行则分母缺陷全绿 |
| test-process-dual-signal | 38 | 判「是否测试进程」只读 argv 或只看 NODE_TEST_CONTEXT | `--test-isolation=none` 夹具应 FAIL；只看单一信号时该夹具全绿 |
| npm-test-no-prod-marks | 39 | 测试命令形态是裸 `node --test x.mjs` 且未设 isolate 环境变量 | 该形态应 FAIL；只查 `npm test` 字符串则裸跑被漏判 |
| main-merge-only | 44 | 正在审主干（HEAD 属 main/master）时，主干新增 commit 的 subject 不是合并闸产生的 merge commit；副本分支不判 | 在 main 上构造一条直改 docs 的 commit 应 FAIL，副本分支提交 feat subject 不命中；只查文件存在性则漏判 |

## 档③（16 条）：phase tag 与 `scope.roles`

判不了的四类：流程（16/30/35/36/37/40/41）、身份（22/26/32）、归因/证据（18/26/43）、环境/基础设施（2/29/42）。这些保留 `@nongate:<理由>` 归宿，靠 `issueTagsOf(role, issue)` 与 phase tag 的交集收窄注入，或按 `scope.roles` 只给对应角色。

| phase tag | 规则序号 | 主要 scope.roles |
|---|---|---|
| dispatch / worktree | 17、29、30、35、41 | tech-lead, worker |
| merge / verify | 16、37、44 | tech-lead, reviewer |
| review / evidence | 18、26、36、43 | reviewer, auditor, tech-lead |
| identity / letter | 22 | tech-lead, worker |
| env / tooling / test | 2、38、39、42 | worker, tech-lead |
| 核心 always-on（无 tags） | 19、32、40、42 | worker / all |

`scope.roles` 用 `ruleAppliesTo` 的既有数组口径（`roles` kind）；`rulesSectionText` 的 `opts.tags` 过滤只留交集命中的规则 + 无 tags 的 always-on 核心规则，缺省 opts.tags 行为不变（`test/concerto-rules.test.mjs` 钉住）。

## 注入字符数（#284 收口后实测，非估算）

取法：把收口后的运行时 `rules.json`（44 条 / gate 28）复制进临时工作区的 `.Concerto/memory/`，对每个场景调 `rulesSectionText(root, opts)` 取返回串的 `.length`（与 `rulesReceipt().injectedChars`、`code_op rule list` 同一函数），六个场景的 `role`/`tags` 与复算脚本逐字列在 `docs/rules-injection-classify.md`。表中字符数含标头、行尾 tags/scope 注记与预算告警行。

| 场景 | #279 分类前（全量 44 条） | #284 收口后实测 | 规则条数（`- ` 行） |
|---|---|---|---|
| 主管 preset（role=tech-lead + 固定 tags） | 5372 | **1007** | 6 |
| worker / 典型 lib 单（8 个 tags） | 5372 | **599** | 4 |
| reviewer / 审校单 | 5372 | **747** | 4 |
| worker / 文档单 | 5372 | **451** | 3 |
| worker / 窄标签单（4 个 tags） | 5372 | **451** | 3 |
| 不给 tags（向后兼容口径） | 5372 | **2589** | 17 |

- 2000 字预算：五个真实派单场景全部达标（451–1007），最大降幅 5372→451（91.6%）。28 条 `@gate:` 规则退出注入、只剩 16 条可注入，同时 `SECTION_MAX_CHARS=2000` 与 `AUTO_BUDGET_CHARS=666` 未动；现在超限的只有「不给 tags」这一向后兼容口径（2589）。
- 「不给 tags」不是派单路径（派单走 `lib/watcher-prompt.js` 的 `rulesForRole` 与 `lib/preset.js`，两者都传 tags）；`opts.tags=[]`/`null` 是显式交集口径，只留无 tags 的核心规则，不要和「不给 tags」混用，语义已写进 `rulesSectionText`/`rulesReceipt` 的注释与回执 `tagFilter`。
- 参考值：只给 role 不给 tags 时 `worker` 1027 字、`tech-lead` 1948 字；`rulesReceipt` 回执为 `{total:44, injectable:16, gate:28, injectedChars:2589, tagFilter:'off'}`。
- 表随运行时 `rules.json` 变化：改台账或改渲染后按 `docs/rules-injection-classify.md` 的复算口径重取，不对旧值做加减。
