# 待办落盘与机器比对（open.json）

长对话被压缩后，「还剩什么」只活在摘要里，做完的事不会自己失效。这里把它变成可核验条目：
机器只回答「和上次比变了没有」，**人**回答「这算不算完成」。机器永不下完成结论，也永不清除。

落位（永远在主仓根，与信件/心跳同口径，不落副本）：

| 文件 | 作用 |
| --- | --- |
| `.Concerto/open.json` | 待办条目 + 上次机器比对结果 |
| `.Concerto/open-archive.json` | 清掉的条目（留痕，不真删） |
| `.Concerto/open-config.json` | 可选：`{ "intervalHours": 6, "enabled": true }`（面板改这个文件） |

## 条目

```json
{ "seq": 3, "key": "pozhang-mac", "title": "破障 Mac 版", "detail": "只给 Agent 读，面板不展开",
  "probe": { "kind": "git-contains", "repo": "dsh-agent-team-autonomy", "sha": "abc123" },
  "snapshot": { "value": "no", "at": "2026-12-03T...Z" },
  "verifiedAt": "", "verifiedBy": "" }
```

- `seq` 待办序号（面板/心跳文案用的就是 `待办 #3`），`key` 是稳定主键。
- `detail` 只给 Agent 读；面板只显示 `title`。
- `verifiedAt` 是「人看过、确认这条还算数」的时间。三档别混：
  - 从没核过 → `neverVerified`（**不算** stale，不进心跳的 `openDue` —— 新加的待办不该把心跳拉起来）；
  - 核过但超过 7 天 → `stale`（心跳要报）；
  - 其余正常。
- `key` 必须唯一：重复时保留第一条、后面的丢弃并打一行 warn。
- **未约定字段原样保留**：`doneAt`/`doneBy` 或任何手写的扩展字段读进来照原样写回去（按 key merge，
  归一化只用于校验与显示，不裁剪字段）。白名单裁剪过一次，结果手写字段在下一次心跳后就静默消失了（#43）。

## probe（三种，全部本地毫秒级）

| kind | 参数 | 取值 |
| --- | --- | --- |
| `path` | `path`（相对主仓根或绝对） | `present` / `absent` |
| `hash` | `path` | sha256 前 16 位 / `absent` |
| `git-contains` | `repo`、`sha` | `yes` / `no` / `absent`（`git merge-base --is-ancestor`） |

没有 probe（纯签字）→ 永远 `unverifiable`，但 `verifiedAt` 到期仍要报。

机器只判三种：`unchanged` / `changed` / `unverifiable`（跑不动就说不确定，不划掉）。

## 变了之后：必须看单台账

待办和单是挂在一起的。**单上带着待办信息**：

```json
{ "id": "42", "status": "DONE", "openRef": { "seq": 3, "key": "pozhang-mac", "part": "后端" } }
```

`openRef.part` 说明这一单做完待办里的哪一部分。用 `code_op set id=42 openRef={seq,key,part}` 登记。

机器报 `changed` 之后按 `openRef.key` 找出所有关联单：

| 关联单情况 | 标记 | 意思 |
| --- | --- | --- |
| 一条单都没有 | `noIssue` | 该开单了（提醒） |
| 还有单不是 DONE | `inProgress` | 在飞，等 |
| 全部 DONE | `readyToClear` | 单都合了，**提醒用户去面板点清理** |

`readyToClear` **不会自动清** —— 清不清由用户验完自己决定。

## 节奏与开关

- 间隔读 `open-config.json` 的 `intervalHours`（缺省 6）；读不到/坏值回落常量，不抛。
- `enabled:false` → 整趟跳过，一个 probe 都不跑。
- 不看仓忙不忙：间隔到了就跑，有 RUNNING 单也照跑。
- **只搭车**：只在已经发生的 `code_op heartbeat` / `messenger` 调用里跑，不主动调度、不自己起定时器、不为「该核了」唤醒任何会话。
- 手动重跑 = 删掉 `open.json` 里的 `checkedAt`（或调用方传 `force:true`），不额外开工具口子。

## 清理（只有用户验过才能清）

两种路径，面板优先：

1. **面板点一下**（首选：一次点击 = 我验过了 + 清掉）→ `verifyAndClearOpenItem`。
2. 用户口头说清，Agent 跑命令 → 先 `verifyOpenItem`（用户已确认）再 `clearOpenItem`。

没有 `verifiedAt` 就清 → 拒（`NOT_VERIFIED`）。机器/Agent 自己无权清。
清除 = 从 `open.json` 移出，条目追加进 `open-archive.json`。

## 接线

- **心跳**：`runHeartbeat` 里搭车跑 `checkOpenItems`（固定间隔，不看仓忙），多报两行：
  - `待办 N：变了 x · 单在飞 y · 该开单 z · 挂太久 s · 核不了 u`
  - `待办 #3 \`pozhang-mac\` 的单已经合了，去面板点一下清理（比你让我跑命令快）`
- **live.json**：`openItems: { total, changed, readyToClear, unverified, stale, checkedAt, items }`；
  `items` 按 changed(readyToClear 优先) > stale > 其余按 seq 排序，取前 8。面板靠 `checkedAt` 显示「上次机器比对：X 小时前」。
- **信使 digest**：有变化时带一行 `openItemsText`。

## Agent 侧流程

1. 开始长任务时把「还剩什么」写进 `open.json`（`seq` + `key` + `title` + `detail` + `probe` + `snapshot`）。
2. 拆单时用 `openRef` 把单挂到对应待办上。
3. 心跳报「变了」→ 看 `detail`、看关联单状态；单都合了就让用户去面板清理，不要自己清。
4. 用户认可某条仍有效 → `verifyOpenItem` 记下 `verifiedAt`（把 stale 计时归零）。

## 已知上限

`open.json` 是读-改-写整份文件，无文件锁/CAS（`lib/concerto-open-items.js` 上有 `ponytail:` 注释）。
写回只改机器那个字段、条目更新按 key merge，窗口很小；真要挡并发就上文件锁或单写者队列。
