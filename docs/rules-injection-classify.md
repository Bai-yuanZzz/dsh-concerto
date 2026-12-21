# 规则层分类与注入字数复算口径（#284 收口后）

## banner（取值与坐标同源）

- 本文与 `docs/rules-injection-design.md` 一样**不写 `path:line` 坐标**，一律按函数/模块名指认，所以没有「按哪棵树重取行号」的歧义；成批坐标引用的纪律由 `lib/constraint-doc-line-ref.js` 管。
- 表中数字取**当前运行时台账** `C:\Users\White\source\repos\dsh-agent-team-autonomy\.Concerto\memory\rules.json`（不是版本库里的样例文件），经本单副本的 `rulesSectionText` 渲染；台账归主管用 `code_op rule add/remove` 维护，本单只读。
- 该台账现场：44 条 / `scope.kind='gate'` 28 条 / `constraint` 28 条 / 可注入 16 条 / `code_constraints action=list` 判据 40 条（40 已含 #280 的 17 条，不是 57；写入期校验另取 `loadConstraints` 三层合并集合）。

## 三档口径同步（#279 分类 → #280 落地 → 本单收口）

| 档 | 判据 | 台账形态 | 注入 |
|---|---|---|---|
| ① | 已有 builtin 判据能兜 | `@gate:<id>` → `scope.kind='gate'` + `constraint={id,level:'WARN'}` | 退出 |
| ② | #280 新写 17 条机器判据 | 主管合并后按 `@gate:<id>` 收口，形态同 ① | 退出 |
| ③ | 判不了（流程/身份/环境经验） | 留 phase tag 与 `scope.roles` | 按 `role` + `opts.tags` 交集收窄 |

①②合计 28 条已退出注入；③ 16 条仍在提示词里。自 #324 起规则层不再承载「已落闸」声明：任何含 `@gate:<id>` 的规则文本写入 `addRuleCore` 一律返回 `RULE_GATE_REFUSED`（只作待升格线索，不派生 `constraint`、不进判据引擎、不阻塞合并），`lib/constraint-load.js` 也不再从 `rules.json` 规则层派生判据；写入期不再校验 id 是否存在于 `loadConstraints` 三层合并集合。历史存量里 `scope.kind='gate'` 的规则仍按读侧口径排除在注入块外（`ruleAppliesTo`/`rulesSectionText`），并在 `rulesReceipt` 里单列 `gate`、不计入 `injectable` 与 `MAX_RULES` 上限统计。

## 六个场景的 tag 集合（复算输入，逐字）

| 场景 | role | tags |
|---|---|---|
| 主管 preset | `tech-lead` | `["director","dispatch","gate","证据","台账"]` |
| worker / 典型 lib 单 | `worker` | `["worker","lib","test","docs","gate","lesson","merge","evidence"]` |
| reviewer / 审校单 | `reviewer` | `["reviewer","review","merge","evidence","test"]` |
| worker / 文档单 | `worker` | `["worker","docs","evidence"]` |
| worker / 窄标签单 | `worker` | `["worker","lib","test","gate"]` |
| 不给 tags（向后兼容） | （不给） | （不给 `opts`） |

`issueTagsOf` 把 `issue.folders` 当 tag 前先归一：去 `./` 前缀、去 `/**` 或 `/*` 尾缀（含裸 `*`）、去尾斜杠、再小写，所以 `docs/`→`docs`、`lib/**`→`lib`；角色/标签同样 trim + 小写去重。folder 与 phase tag 用同一套词，不再各写一份。

## 复算取法

1. 用 `mkdtempSync` 建临时工作区，在那儿建 `.Concerto/memory/`，把上面的运行时 `rules.json` 原样 `copyFileSync` 进去（不改动主仓）。
2. 从本仓 `lib/concerto-rules.js` 导入 `rulesSectionText`、`loadRules`、`rulesReceipt`，对每个场景调 `rulesSectionText(root, opts)` 取 `.length`（与 `rulesReceipt().injectedChars`、`code_op rule list` 同一函数），行数是返回串里 `^- ` 的命中数。
3. 回执交叉校验：`rulesReceipt(root)` 应给 `total=44`、`injectable=16`、`gate=28`、`tagFilter='off'`；`tagFilter` 取 `intersection`（传了非空 tags）、`core-only`（显式 `[]`/`null`）或 `off`（没给 `opts.tags`）。

```js
import { mkdtempSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rulesSectionText, rulesReceipt } from './lib/concerto-rules.js';
const root = mkdtempSync(join(tmpdir(), 'cs-chars-'));
mkdirSync(join(root, '.Concerto/memory'), { recursive: true });
copyFileSync('C:/Users/White/source/repos/dsh-agent-team-autonomy/.Concerto/memory/rules.json',
  join(root, '.Concerto/memory/rules.json'));
console.log(rulesSectionText(root, { role: 'worker', tags: ['worker','lib','test','docs','gate','lesson','merge','evidence'] }).length);
console.log(rulesReceipt(root));
```

`SECTION_MAX_CHARS=2000`、`AUTO_BUDGET_CHARS=666` 未改；预算告警的「共 N 条」按可注入条数（排除 gate），gate 条数另在句尾单列，`ruleScopeLabel` 对 gate 显示「已落判据」，`code_op rule add/list` 回执里的「现共 N 条」同口径。`opts.tags` 传 `null`/`[]` 只留无 tags 的核心规则，**不给** `opts.tags` 才是向后兼容的不收窄，两者不可混用。

## 复算结果

见 `docs/rules-injection-design.md` 的「注入字符数」表：六场景 1007 / 599 / 747 / 451 / 451 / 2589（#279 分类前一律 5372）。运行时台账或渲染层一变就按上面三步重取，不对旧值做加减。
