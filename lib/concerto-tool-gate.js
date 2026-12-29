// lib/concerto-tool-gate.js — 工具层硬闸：`tools/pre-execute` 上真正拒绝，而不是在提示词里劝。
//
// 为什么需要它：`write_scope`、`一单一副本`、`主目录只读` 这些纪律此前全靠任务书文字。
// 主 Agent 一句「这个改动小」就能直接 edit 主目录，整条流程一次都没跑 —— 2026-12-02 实测发生过。
// 提示词挡不住，机器闸能挡：`buildReviewPrompt` 之外，宿主还给了 `tools/pre-execute`：
//
//   dsh-tools/lib/pipeline.js:386
//   const gate = await this.ctx.waterfall(carrier, "tools/pre-execute", exec, () => ({ kind: "allow" }));
//
// 监听器**不调用 next() 即否决**（cordis `waterfall` 的语义），返回 `{kind:'deny', reason}`
// 会把 reason 交回模型，工具根本没被执行。实测：`pwsh echo gate-probe-deny` → `Error: ...`。
//
// 两条规则，路径判定只认静态可取的目标路径（`write` / `edit` 的 `file_path`、
// `apply_patch` 补丁文本里的 `*** Update File:` 一类行）：
//   R1 副本会话：目标必须落在自己的 worktree 里，写主目录一律拒。
//   R2 主 Agent：文档（`docs/**`、`*.md` 等）直接放行；代码/配置落在
//      「在飞单的 write_scope」里就拒 —— 该走副本，走完合并。
// 会写盘的命令类工具（`bash` / `pwsh`）取不到静态目标，但**写者位**与路径无关：副本的实现者
// 会话不是台账 childId 就连命令一起拒（否则 `git checkout -- .` 一条命令就绕过 write/edit 的
// 写者位核对 —— #182 审校实测）。命令内部落了什么盘本模块看不见，那层归沙箱与合并闸。
// 受管表的形态是「只读放行、其余全查写权」（#416）：表外的工具一律按「可能写盘」核对写者位。
// 反过来（写工具白名单 + 表外放行）就是 #416 本身 —— `apply_patch` 没登记在表里，于是一个被判
// 「没有写权」的会话换个工具就能改副本。
// 顺序也是判据（#416 二审）：写者位与「这份副本还是不是它自己的树」排在**一切内容判据之前** ——
// 「工具不在受管表里」比「命令内容命中某条判据」更硬，不能被 R1b/R1c 抢答；所有权比较一律问
// **实际工作区**（真实分支、真实 HEAD、未提交改动），`base` 只给路径解析与「只追加」判据用。
// 已知未拦：主 Agent / 未登记会话的 shell（没有副本归属可比）、CLI 执行器的会话（不过工具钩子）。

import { appendFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveMark, normalizePath, sessionCwdOf, sessionIdOf, isTombstoned } from './session-roles.js';
import { deriveWriteScope } from './concerto-dispatch-decide.js';
import { normalizeIssueId } from './concerto-ids.js';
import { auditIdentityOf } from './concerto-review-identity.js';
import { isRootedPath, relativeUnder, underCanonical } from './path-canonical.js';
import { fullTestSegment, shellSegments } from './concerto-gates-npm.js';
import { runCommand } from './runner.js';

/** 会写文件、且目标路径能静态取到的工具 → 参数键。 */
const WRITE_TOOLS = Object.freeze({ write: 'file_path', edit: 'file_path' });

/**
 * 补丁类工具（#416）：一次改多个文件，目标路径写在补丁文本里、不在参数键上。
 * `apply_patch` 从前不在这张表里，于是写者位/墓碑核对在这条路径上整条不存在（2026-12-29 #414 现场实测）。
 */
const PATCH_TOOLS = Object.freeze(new Set(['apply_patch']));

/**
 * 明确只读的工具：判不出目标路径、也不写盘，直接放行。
 *
 * 受管表按「只读放行、其余全查写权」组织（#416），**表外**的工具一律按「可能写盘」核对写者位。
 * 选这个方向是为了 fail-closed：新加一个能写盘的工具忘了登记，代价是「非写者会话多拒一条命令」，
 * 而不是「非写者会话换个工具就能改副本」。漏登记一个只读工具的代价同样只是多拒一条只读命令
 * —— 副本写者本人不受影响（写者位放行一切）。
 */
const READ_ONLY_TOOLS = Object.freeze(new Set([
  'read', 'glob', 'grep', 'read_image', 'read_animation',
  'web_fetch', 'web_search',
  'list_agents', 'wait_agent', 'job_list', 'job_output',
  'acp_status', 'acp_cache', 'search_context',
  'session_search', 'session_event_search', 'session_event_read', 'session_event_trace', 'session_trace',
  'skill', 'code_state', 'code_review', 'get_goal',
]));

/**
 * 从补丁文本里取出所有会落盘的路径（#416）。`*** Update File:` / `*** Add File:` /
 * `*** Delete File:` / `*** Move to:` 四种都是写。
 * 解析不出任何路径时返回空数组 —— 调用方按「判不了」处理（fail-closed），不当成放行理由。
 */
export function patchTargetsOf(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const hit = /^\*\*\*\s*(?:Update File|Add File|Delete File|Move to):\s*(.+?)\s*$/.exec(line);
    if (hit) out.push(hit[1].replace(/^["']|["']$/g, ''));
  }
  return out;
}

/**
 * 会写盘、但目标路径取不到的命令类工具（宿主注册名；本仓自己不起 shell 工具）。
 * 路径判不了，写者位照判：副本的实现者会话不是台账 childId 就整条命令拒。
 *
 * #416 ④：这张表同时是「命令文本判据」（R1a 写者位 / R1b 全量测试 / R1c 历史改写）的唯一入口 ——
 * 表里漏一个命令口，副本写者换个口子就能跑全量测试或 `git reset --hard`（`mcp__fastsh__run`、
 * `terminal_send` 从前就是这样的旁路：整个 R1a/R1b/R1c 一次都不过）。新增命令口就加到这里，
 * 命令文本从 `commandTextOf` 取，不要为某个工具另写一套正则。
 */
const SHELL_TOOLS = Object.freeze(new Set([
  'bash', 'pwsh',
  'mcp__fastsh__run', 'mcp__fastsh__run_batch', 'mcp__fastsh__session',
  'terminal_send',
]));

/**
 * 一条调用里的命令文本（#416 ④）。各命令口的参数形状不同，取文本这一步收在这里，
 * 判据（`shellSegments` / `fullTestSegment` / `rewriteCommandOf`）只写一份。
 *
 * 取不到时返回 `''`（判不了）：命令类工具的写者位核对照旧先跑，文本判据跳过 ——
 * 已知判不出文本的形态见 `docs/collaboration.md` 与 #416 报告（跨多次调用拼出来的半条命令、
 * 已跑起来的交互式 REPL 里的输入）。
 *
 * 明确**不算漏**的两种：`mcp__fastsh__session` 的 `action=read|kill|list` 本来就没有命令文本；
 * `run_batch` 的 `after/after_any`、`terminal_open`、`wait_for` 只带调度/就绪参数，不带命令。
 * 真正判不出的是 `terminal_send.text` 这种 stdin 行 —— 先发 `npm` 再发 ` test`，两次调用各看一半，
 * 拼出来的 `npm test` 谁也判不到；那一条只剩写者位那一层（与 R1d 同口径），别为它编正则。
 */
export function commandTextOf(exec) {
  const args = exec?.arguments ?? {};
  const name = String(exec?.name ?? '');
  const lines = (list) => (Array.isArray(list) ? list : [list])
    .map((item) => String(item ?? ''))
    .filter(Boolean)
    .join('\n');
  if (name === 'code_check') return lines(args.commands);
  if (name === 'mcp__fastsh__run') return String(args.cmd ?? '');
  if (name === 'mcp__fastsh__run_batch') {
    // `cmds` 是简写数组，`jobs[].cmd` 是 DAG 形态；两种都给同一个消费者。
    return [lines(args.cmds), lines((Array.isArray(args.jobs) ? args.jobs : []).map((job) => job?.cmd))]
      .filter(Boolean).join('\n');
  }
  if (name === 'mcp__fastsh__session') {
    // `start` 的命令在 `cmd`；`write` 把 `input` 送进已在跑的 shell 的 stdin —— 那也是要执行的一行命令。
    return [String(args.cmd ?? ''), String(args.input ?? '')].filter(Boolean).join('\n');
  }
  if (name === 'terminal_send') return String(args.text ?? '');
  return String(args.command ?? '');
}

/**
 * 跨会话发信/投递类调用 → 动作名；否则 ''。子 Agent 不能走这些口子：
 * 它的汇报只走宿主结算回执（idle 结算由 index-child-end 回写台账），跨会话直发会绕过回执、也绕过信箱。
 */
function crossSessionAction(exec) {
  const name = String(exec?.name ?? '');
  const args = exec?.arguments ?? {};
  if (name === 'code_op' && String(args.op ?? '').trim() === 'messenger') return 'messenger';
  if (name === 'concerto' && String(args.action ?? '').trim() === 'messenger') return 'messenger';
  if (name === 'code_letter') {
    const action = String(args.action ?? '').trim();
    if (action === 'send' || action === 'reply') return `code_letter:${action}`;
  }
  return '';
}

/**
 * issue 分支只许追加（#401）：把一条命令里「改写已推送历史」的 git 调用挑出来。
 *
 * 为什么写侧也得拦：git 自己只挡普通的非快进推，`push -f` / `reset --hard` / `rebase` /
 * 已推送后的 `commit --amend` 在它眼皮下全是合法操作。#396 就是这么让副本走到
 * `reset: moving to origin/issue-396`、远端 forced update，合并闸与审校基线一起指向不存在的 sha。
 *
 * 文本判定只是**写侧**辅助；真闸是推之前的祖先判定（`assertAppendOnlyPush`，见 lib/concerto-pr-create.js），
 * 那条不看命令文本，脚本、子进程、插件内部调用一样挡得住。
 * ponytail: 按 shellSegments 切段再按空白切词，`bash -c '...'` 把命令塞进引号的写法判不出来 ——
 * 历史真被改的兜底是推侧祖先判定，不是这里。命中 `amend` 还要再过一道「已推送没」的核对。
 */
export function rewriteCommandOf(cmd) {
  for (const segment of shellSegments(String(cmd ?? ''))) {
    const argv = segment.trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/^['"]+|['"]+$/g, ''));
    const at = argv.findIndex((w) => /(^|[\\/])git(\.exe)?$/i.test(w));
    if (at < 0) continue;
    let i = at + 1;
    // git 全局选项里带取值的（`-C <dir>`、`-c k=v`、`--git-dir` …）连值一起跳过，
    // 否则 `git -C <dir> push -f` 会被当成子命令叫 `<dir>`。
    while (i < argv.length && argv[i].startsWith('-')) {
      i += /^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(argv[i]) ? 2 : 1;
    }
    const sub = String(argv[i] ?? '');
    const rest = argv.slice(i + 1);
    if (sub === 'push' && rest.some((a) => /^--force(-with-lease)?(=|$)/.test(a) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) || a.startsWith('+'))) {
      return { kind: 'push-force', label: 'git push --force' };
    }
    if (sub === 'reset' && rest.includes('--hard')) return { kind: 'reset-hard', label: 'git reset --hard' };
    if (sub === 'rebase' && !rest.some((a) => /^--(abort|continue|skip|quit)$/.test(a))) return { kind: 'rebase', label: 'git rebase' };
    if (sub === 'commit' && rest.some((a) => /^--amend(=|$)/.test(a))) return { kind: 'amend', label: 'git commit --amend' };
  }
  return null;
}

/** 副本里 HEAD 是否已经在远端历史里：`commit --amend` 只有已推送才会改到别人正看着的基线。 */
async function headIsPushed(dir) {
  const git = (args) => runCommand(['git', '-C', dir, ...args], { timeoutMs: 15000 });
  const upstream = await git(['rev-parse', '--verify', '--quiet', '@{u}']);
  const sha = String(upstream.stdout ?? '').trim();
  if (upstream.code !== 0 || !sha) return false;
  const ancestor = await git(['merge-base', '--is-ancestor', 'HEAD', sha]);
  return ancestor.code === 0;
}

/**
 * 副本被切走之后唯一放行的命令（#416 五审 ①）：`git switch <want>` / `git checkout <want>`。
 *
 * 为什么单为它开口：`COPY_OFF_BRANCH` 的拒因写着「先 `git -C <副本> switch <want>` 回自己的分支」，
 * 而那条命令本身又命中同一个判据 —— 解药被自己拦在门外，写者除了找主管换绑没有出路（实测复现）。
 * 只认「分支名与期望分支**同名**」这一种形态：切到别的分支 / `-c` 新建 / `--detach` / 带别的参数照旧拒，
 * 否则「拒因里给的那一条命令」会被扩成「任何 git 命令」。
 *
 * ponytail: 不核 `-C <dir>` 是不是这份副本 —— 切错地方的代价只是这条命令白跑，
 * 下一次写盘照样 `COPY_OFF_BRANCH`（fail-closed，不靠这里兜）。
 */
export function switchCommandOf(cmd, want) {
  const target = String(want ?? '').trim();
  if (!target) return '';
  for (const segment of shellSegments(String(cmd ?? ''))) {
    const argv = segment.trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/^['"]+|['"]+$/g, ''));
    const at = argv.findIndex((w) => /(^|[\\/])git(\.exe)?$/i.test(w));
    if (at < 0) continue;
    let i = at + 1;
    // 与 `rewriteCommandOf` 同一套跳过：git 全局选项里带取值的（`-C <dir>`、`-c k=v` …）连值一起跳。
    while (i < argv.length && argv[i].startsWith('-')) {
      i += /^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(argv[i]) ? 2 : 1;
    }
    const sub = String(argv[i] ?? '');
    const rest = argv.slice(i + 1);
    if ((sub === 'switch' || sub === 'checkout') && rest.length === 1 && rest[0] === target) {
      return `git ${sub} ${target}`;
    }
  }
  return '';
}

/**
 * 副本的**实际**状态（#416 二审 ②③）：真实分支名、真实 HEAD、未提交改动。
 *
 * 为什么不拿 `base` 当基线：`base` 是路径解析（`resolveTarget`）与「只追加」判据（R1c）的字符串基准，
 * 不是所有权基线 —— 副本被 `git checkout <sha>` / `checkout --detach` 之后，路径还叫 `issue-N`、
 * `base` 也一字未变，但树已经不是那条分支了：提交不挂在任何分支上，合并闸按分支取改动、
 * 审校基线按分支核 sha，两边都核不到它。所以所有权判定一律问**真实工作区**；
 * `status --porcelain -uall` 是同一层的另一半 —— 只判 HEAD 看不见未提交的改动
 * （② 是选错基线，③ 是只肯看已提交的那一半，两条都在这里收口）。
 *
 * 不复用 `concerto-worktree` 的 `worktreeState`：那个模块反过来 import 本模块（`scopeCovers`），
 * 循环依赖比这十几行贵。取不到（不是 git 树 / 没有提交 / git 跑不动）返回 null ——
 * 判不了就不假装判得出，与 `headIsPushed` 同一条纪律。
 */
async function readCopyState(dir) {
  const git = (args) => runCommand(['git', '--no-optional-locks', '-C', dir, ...args], { timeoutMs: 15000 }).catch(() => null);
  const ref = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = String(ref?.stdout ?? '').trim();
  if (ref?.code !== 0 || !branch) return null;
  // 两个探针并行（#416 三审 ③）：这条路每次写盘调用都要付，串行只是白等。
  const [sha, status] = await Promise.all([git(['rev-parse', '--short=7', 'HEAD']), git(['status', '--porcelain', '-uall'])]);
  const head = String(sha?.stdout ?? '').trim();
  // 状态探针失败 ≠ 干净（#416 五审 ②）：`status` 跑不动时 stdout 是空串，照旧拼出来的 `dirty` 是空数组，
  // 取证就写成「工作区干净」—— 把「没判」说成「判过且没事」，正是这条闸最不该撒的谎（坏索引实测可复现）。
  const dirtyKnown = status?.code === 0;
  // 状态前缀（` M`/`??`/`R `）剥掉只留路径：回执里要答的是「哪个文件还没提交」。
  const dirty = String(status?.stdout ?? '')
    .split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .map((line) => line.replace(/^\S{1,2}\s+/, ''));
  return { branch, head, dirty, dirtyKnown, detached: branch === 'HEAD' };
}

/** 还在占用写域的状态。DONE/FAILED 不算——那时改动已经（或再也）不会落到主干。 */
const IN_FLIGHT = new Set(['RUNNING', 'READY', 'REVIEW', 'APPROVING']);

/** 台账目录：闸自己写 live/state/事件，永远放行。 */
const LEDGER = '.Concerto';

function lower(value) {
  return normalizePath(value).toLowerCase();
}

/** 登记里这张单的号：`mark.issue` 优先，否则从 `issue:<id>` 标签里取。 */
function issueIdOf(mark) {
  return String(mark?.issue ?? String(mark?.label ?? '').replace(/^issue:/, '')).trim();
}

/** target 是否在 root 之内（#360：真实路径比较 —— 台账里 C: 形态的副本与会话 cwd 的 D: 形态是同一份）。 */
export function underPath(target, root) {
  return underCanonical(target, root);
}

/**
 * 把工具参数里的路径解析成绝对路径并归一（折叠 `..`）。
 * 相对路径按 `base` 解析：工具本身就按会话 cwd 解析相对路径，副本会话的 cwd 就是副本/草稿（#41），
 * 主 Agent / 未登记会话的 cwd 由调用方从 `sessionCwdOf` 取。
 *
 * 绝对路径**也要**过 `resolve()`：`<副本>/../../../lib/evil.js` 不归一就会被前缀比较判成
 * 「在副本内」而放行，实际落盘在主树 —— 越界。#60 复审实测过。
 * `base` 为空时保持原样（判不出基准，就不假装判得出）。
 */
function resolveTarget(target, base) {
  const absolute = /^[a-z]:\//i.test(target) || target.startsWith('/');
  if (absolute) return normalizePath(resolve(target));
  return base ? normalizePath(resolve(base, target)) : target;
}

/** 一条 scope 编译成正则：`*` 不跨 `/`。 */
function globOf(scope) {
  const body = scope
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${body}$`);
}

/** 文档路径：`docs/**` 与任意位置的 `.md`/`.mdx`/`.txt`。改文档不用开单。 */
export function isDocPath(path) {
  const posix = normalizePath(path).toLowerCase();
  if (!posix) return false;
  if (posix === 'docs' || posix.startsWith('docs/')) return true;
  return /\.(md|mdx|txt)$/.test(posix.replace(/\*\*?$/, ''));
}

/**
 * 目标是否被写域覆盖。比 `session-roles.allowedByScope` 多认 `**`：
 * 宿主派生的 scope 是 `<folder>/**`，而 `allowedByScope` 的 `*` 不跨目录层级，
 * 于是 `src/**` 匹配不到 `src/a/b.js` —— 写域会静默变成「只允许 src 下一层」。
 *
 * @param target 目标路径（绝对或相对）
 * @param scopes `write_scope` / 由 folders 派生的 glob 列表
 * @param root 仓库根（相对 scope 的基准）
 */
export function scopeCovers(target, scopes, root) {
  // 不用 session-roles 的 relativeTo：它区分大小写，而台账里的仓库根是小写、
  // 工具参数里的路径来自调用方（大小写随意），一不匹配就把绝对路径当相对路径用，
  // 判定会静默变成「都不在写域内」。这里走 path-canonical：真实路径 + 大小写归一（#360）。
  // 相对 target 仍按原样与 scope 直接比（调用方给相对路径时没有根可剥）。
  let rel;
  if (!isRootedPath(target)) rel = normalizePath(target);
  else if (!root) rel = normalizePath(target); // 没给根：照旧把绝对路径整条拿去比，老调用方行为不变
  else {
    const under = relativeUnder(target, root);
    if (under === null) return false; // 绝对路径 + 不在这个根下 = 越界
    rel = under;
  }
  rel = rel.toLowerCase();
  if (!rel || rel.startsWith('/')) return false;
  for (const raw of Array.isArray(scopes) ? scopes : []) {
    const scope = lower(raw);
    if (!scope) continue;
    if (scope.endsWith('/**')) {
      const base = scope.slice(0, -3);
      if (rel === base || rel.startsWith(`${base}/`)) return true;
      continue;
    }
    if (scope.includes('*')) {
      if (globOf(scope).test(rel)) return true;
      continue;
    }
    if (rel === scope || rel.startsWith(`${scope}/`)) return true;
  }
  return false;
}

/** 一条 issue 声明的写域：显式 write_scope 优先，否则走同一把 deriveWriteScope（#168 复审：
 *  三条派生路径口径必须一致，否则老单/空 scope 的路径仍按 folders/ 判、根级同步文件判越界）。
 *  #396 三审：显式 `[]` 不再回落 folders —— 它与合并闸看到的是同一个「没有写域」（见
 *  `deriveWriteScope`）。以前这里派生出非空写域、合并闸那边是空（整条判据跳过），同一个 `[]` 两个结论。 */
export function scopesOfIssue(issue) {
  return deriveWriteScope(issue, issue?.folders);
}

/**
 * 装上闸。返回 `ctx.on` 的 disposer（插件卸载时自动摘除）。
 *
 * @param env.ctx cordis 上下文
 * @param env.listRepos (root) => [{ dir }]  已授权/已登记仓库
 * @param env.loadIssues (repoDir) => Promise<{ issues }>
 * @param env.repoRoots () => string[]  要扫的根目录
 */
export function createToolGate(env) {
  const { ctx, listRepos, loadIssues, repoRoots } = env;
  if (typeof ctx?.on !== 'function') return undefined;

  // 2 秒缓存：一次写会话里连续 edit 十几个文件，别每次都读一遍台账。
  const cache = new Map();
  async function issuesOf(repoDir) {
    const hit = cache.get(repoDir);
    if (hit && Date.now() - hit.at < 2000) return hit.issues;
    const issues = (await loadIssues(repoDir))?.issues ?? [];
    cache.set(repoDir, { at: Date.now(), issues });
    return issues;
  }

  function repos() {
    const out = [];
    const seen = new Set();
    for (const root of repoRoots?.() ?? []) {
      let found = [];
      try { found = listRepos(root) ?? []; } catch { found = []; }
      for (const repo of found) {
        const dir = repo?.dir;
        if (!dir) continue;
        const key = lower(dir);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(dir);
      }
    }
    return out;
  }

  /**
   * 按「会话 uuid → 会话名」两个键找登记（#148）。
   *
   * 权威键是 uuid：主 Agent 用 `subagent` 起的子会话只拿得到名字（`w144`），
   * `code_op set childId=w144` 登记的就是名字键 —— 只按 uuid 查会把这类子会话
   * 误判成主 Agent，整个副本会话的写闸失效。名字只是后备键（`agent-1` 会重名），
   * 命中哪个键由 `via` 带进证据日志。
   *
   * 名字从宿主的 `subagents.namesOf(agent).self` 取 —— 不是 `exec.name`（那是工具名）。
   * 取不到（服务缺席 / 不是受管会话 / 宿主抛错）就当没有名字，退回只有 uuid 一条键。
   */
  function markFor(exec) {
    const agent = exec?.agent;
    let name = '';
    try { name = String(ctx.get?.('subagents')?.namesOf?.(agent)?.self ?? ''); } catch { name = ''; }
    const sid = sessionIdOf(agent);
    const hit = resolveMark([sid, name]);
    const via = hit?.via ?? '';
    // 名字键是全局键（#150）：命中它只说明「有个同名会话登记过」。放行照旧，
    // 但把 nameOnly 带回日志，让「这次是拿名字蒙的」在审计里显形。
    // 墓碑同理只认 uuid 键（#175 审校整改）：同名是常态，别的会话结算过不代表这个也是它。
    // 墓碑是身份退休的唯一权威（#182 审校）：登记残留压不过它。两者同时存在只可能是
    // 「撤销登记失败但墓碑已落」的不一致态 —— 那时该听墓碑的，否则老写者还能写、
    // 新写者也有位，副本上就是两个写者（#182 第三轮补洞）。所以这里不再用 `!hit?.mark` 短路。
    return {
      mark: hit?.mark,
      via,
      nameOnly: via === 'name',
      settled: Boolean(sid) && isTombstoned(sid),
      sid,
      name,
    };
  }

  /**
   * 写者位核对（#182 第三条）：副本的写者位只有一个，就是台账上的 `childId`。
   *
   * 这里**不去猜**「副本里这些脏改动是谁的」（git 给不出归属，猜出来的结论比没有更危险）：
   * 归属由台账判 —— 台账 childId 不是本会话（uuid 或名字键都算）就拒，判不出（childId 空）
   * 才放行。这正是事故的形态：插件又起了一个会话，它的登记指到同一份副本，而台账里的
   * 写者是别人，两个会话各自把对方的改动当成自己没做的改。
   */
  async function writerSlot(mark, ids) {
    const id = issueIdOf(mark);
    if (!id || !mark.worktree) return {};
    const dir = repos().find((item) => underPath(mark.worktree, item));
    if (!dir) return {};
    let issues = [];
    try { issues = await issuesOf(dir); } catch { return {}; }
    const issue = issues.find((item) => String(item?.id ?? '') === id);
    const slot = String(issue?.childId ?? '').trim();
    if (!slot) return {};
    if (slot === ids.sid || (ids.name && slot === ids.name)) return {};
    // #416 五审 ③：审校/审计会话**没有草稿副本**时，它唯一会发的那类命令是只读校验
    // （`node --check <副本里的文件>`），降级成「等写者结算」是把只读校验也说成了越权。
    // 判据不放宽（没有草稿就等于没有该它写的目录，fail-closed），只把回执改成能照做的下一步。
    const role = String(mark?.role ?? '').trim().toLowerCase();
    if ((role === 'reviewer' || role === 'auditor') && !mark?.scratch) {
      return {
        code: 'WRITER_SLOT_TAKEN',
        reason: `本会话没有草稿副本，只读校验请由主 Agent 在副本外执行（WRITER_SLOT_TAKEN）：`
          + `issue #${id} 的副本 ${mark.worktree} 的写者是 ${slot}。审校/审计会话只写自己的草稿副本`
          + `（\`code_op dispatch id=${id} role=reviewer\` 会连草稿一起给），没有草稿时对副本发的每一条命令都被挡住 —— `
          + '这是「不许碰副本」的 fail-closed，不是要你等写者结算。'
          + `要只读校验就换个口子：主 Agent 在副本外跑 \`git -C "${mark.worktree}" diff\` / `
          + '`node --check <副本>/<文件>`，或让主 Agent 派一个带草稿副本的审校会话。',
      };
    }
    return {
      code: 'WRITER_SLOT_TAKEN',
      reason: `写者位不属于你：issue #${id} 的副本 ${mark.worktree} 的写者是 ${slot}（一个副本只有一个写者）。`
        + '不要动这份副本 —— 把发现写进报告，让写者改；真要接手先让主管换绑'
        + `（\`code_op set id=${id} childId=<新会话> rebind=true operator=<谁>\`；\`code_op cancel\` 是关单，不是换绑）。`
        + '台账 childId 是唯一判据；childId 为空（备单/派单进行中的窗口）时不核对写者位。',
    };
  }

  // 副本状态不缓存（#416）：缓存过的「刚 detach / 刚落盘未提交」会被下一次调用用旧值盖掉 ——
  // 判据要看见的正是这两秒里发生的事。三个 git 子进程换「判的是此刻」，值。
  /** 副本现状（判据用的是实际工作区，不是 `base` 那个字符串）：拒因里的现场。判不出就如实说没判。 */
  function copyEvidence(state) {
    if (!state) return '（副本 git 状态取不到：不是 git 树 / 还没有提交 / git 跑不动，这一项没判）';
    const dirty = state.dirtyKnown === false
      // ②：`status` 探针失败时不许说「干净」—— 这次没判出来，就写没判出来。
      ? '工作区状态判不了（status 探针失败），有没有未提交改动这一项没判'
      : state.dirty.length
        ? `未提交改动 ${state.dirty.length} 个（${state.dirty.slice(0, 3).join('、')}${state.dirty.length > 3 ? ' …' : ''}）`
        : '工作区干净';
    return `副本现状（实际工作区，不是 base）：分支 ${state.branch} = HEAD ${state.head}，${dirty}。`;
  }

  /**
   * 判定一次写入：返回 `{ target, reason }`（`reason` 为 undefined 表示放行）；
   * 不是本闸管的写工具、或取不到目标路径时返回 undefined（也就不记日志）。
   * `target` 一律是先 resolve 再判的绝对路径：副本会话的相对路径解析成副本/草稿内的绝对路径，
   * 主 Agent / 未登记会话按会话 cwd 解析，绝对路径折叠掉 `..`。
   * 日志必须记这个值 —— 否则副本会话的常态写法（`write file_path="report.md"`）
   * 永远匹配不到任何仓库，日志一行都不会有（审校 #60 实测）。
   */
  async function reasonFor(exec) {
    // R0'：子 Agent（非主 Agent）不许跨会话发信/投递，只走宿主结算回执。
    // 身份只认插件登记与宿主会话头（auditIdentityOf），不看 args 自称；主 Agent 照常放行。
    const cross = crossSessionAction(exec);
    if (cross) {
      const role = auditIdentityOf(exec?.agent).role;
      if (role !== 'main') {
        return {
          target: sessionCwdOf(exec?.agent) || '',
          code: 'SUBAGENT_CROSS_SESSION_DENIED',
          reason: `子 Agent 不能跨会话发信/投递（${cross}，SUBAGENT_CROSS_SESSION_DENIED）：`
            + '子会话只通过宿主结算回执汇报（结算时由宿主回写台账），不跨会话发信/投递；'
            + '把结论写进最终回复即可。主 Agent（根会话）才能调 code_op messenger / code_letter send|reply。',
        };
      }
    }
    const tool = String(exec?.name ?? '');
    const key = WRITE_TOOLS[tool];
    const shell = SHELL_TOOLS.has(tool);
    // code_check 也能跑命令（#371 审校）：只认 write/edit/bash/pwsh 会把它从旁边放走 ——
    // 副本 worker 用 `code_check commands:["npm test"]` 就绕开了 R1b。
    const checking = tool === 'code_check';
    const patching = PATCH_TOOLS.has(tool);
    // 只读表里的工具本闸不判（判不出目标路径，也不写盘）；表外的一律往下走写者位核对（#416）。
    if (!key && !shell && !checking && !patching && READ_ONLY_TOOLS.has(tool)) return undefined;
    // 目标路径：write/edit 取参数键；apply_patch 从补丁文本里取（一次可能改多个文件）。
    const rawTargets = key
      ? [normalizePath(exec?.arguments?.[key])].filter(Boolean)
      : patching ? patchTargetsOf(exec?.arguments?.input) : [];
    if (key && !rawTargets.length) return undefined;

    const { mark, settled, sid, name } = markFor(exec);
    // 只解析一次，之后所有前缀比较都用这个绝对值。相对路径按会话 cwd 解析（工具也是这么解析的）：
    // 副本会话的 cwd 就是副本/草稿，主 Agent / 未登记会话的 cwd 从会话头取（#60 复审：
    // 不给主分支 resolve，`write file_path="lib/a.js"` 会被当成「不在任何仓库里」而放行）。
    const base = mark?.scratch || mark?.worktree || sessionCwdOf(exec?.agent);
    const resolved = rawTargets.length
      ? rawTargets.map((item) => resolveTarget(item, base))
      : [base || ''];

    // R0：已结算的会话键（settled 墓碑）不再写任何东西（#175 审校整改）。
    // 墓碑让它退化成「未登记会话」，于是落进下面主 Agent 分支：文档能直写主树、
    // 代码按在飞单写域判 —— 它原本的副本/草稿白名单整条消失。结算后的会话不该还在写，
    // 一律拒（真按主 Agent 干活的会话没有墓碑，不受影响）。
    if (settled) {
      return { target: resolved[0], code: 'MARK_SETTLED', reason: `会话已结算（settled 墓碑，MARK_SETTLED）：结算后的会话不再接受写入 —— 写请求来自一个已经结束的会话，`
        + '它的副本/草稿白名单也随之作废。要继续改这条路径，请由主 Agent 走 `code_op {op:"dispatch"}` 开新会话。'
        + '（墓碑只增不减、且优先于登记，删不掉也盖不过去：这张单要往下走的唯一办法是换绑一个新写者 —— '
        + '`code_op {op:"set", id:N, childId:"<新会话>", rebind:true}`。）' };
    }

    // R1d（#416 二审 ①②）：写者位 + 副本自证**先判**，排在一切内容判据之前。
    // 「这个工具不在受管表里 / 补丁里判不出目标路径」是比「命令内容命中某条判据」更硬的拒绝理由：
    // 从前 R1d 排在 R1a 之后，表外工具的拒因会被 R1c（历史改写）抢答，最硬的那条永远不出现（二审实测）。
    // 走到这里的工具都「可能写盘」（只读表已在上面放行），所以写者位对它们一视同仁；
    // 表内且写者本人通过的，才继续往下进内容判据。
    const role = String(mark?.role ?? '').trim().toLowerCase();
    const metaRole = role === 'reviewer' || role === 'auditor';
    // #416 三审 ①：审校/审计的登记**带真副本 worktree**（`lib/tools-concerto-dispatch.js:238` 记的
    // `worktree: result.worktree`），所以「审校/审计」不等于「不用核写者位」—— 整类排除是相对主干
    // 的行为回归（main 上 reviewer 写实现者的真副本回 `WRITER_SLOT_TAKEN`）。它只对「目标是实现者的
    // 副本」这一种调用进 R1d；写自己的草稿、写副本外都留给 R1 判（与 main 同结论）。钉只读是宿主
    // 那一层的第二道锁，不是本闸的替代品（`docs/collaboration.md` 已写明 CLI 执行器那条路径钉不住）。
    const inCopy = Boolean(mark?.worktree)
      && (!metaRole || resolved.some((at) => underPath(at, mark.worktree)));
    // 判不到目标路径、也判不到命令文本的调用（`code_op` / `send_message` 这类表外工具）：剩下的
    // 只有写者位这一层，不值得为它起 git 探针（#416 三审 ③：实测一次 `code_op {op:'issues'}` 366ms）。
    const blind = !key && !shell && !checking && !patching;
    // 命令文本提前取一次（#416 五审 ①）：`COPY_OFF_BRANCH` 自己给的那条解药（`git switch <want>`）
    // 得靠它认出来；R1a 后面复用同一份，不再第二次解析参数。
    const cmdText = shell || checking ? commandTextOf(exec) : '';
    if (inCopy) {
      const slot = await writerSlot(mark, { sid, name });
      if (slot.reason) {
        // ③：拒因带上**实际工作区**的现场 —— 未提交的改动也在这里现形，只判 HEAD 是看不见它的。
        return { target: mark.worktree, code: slot.code, reason: slot.reason + copyEvidence(await readCopyState(mark.worktree)) };
      }
      if (blind) return { target: mark.worktree };
      // ②：副本必须还挂在自己的分支上。判的是实际工作区的 HEAD，不是 `base` 那个字符串 ——
      // `git checkout <sha>` 改的正是 HEAD，拿 `base` 比等于没比。
      // #416 三审 ②：只判 detached 不够 —— `git switch main` / `git switch -c 别人的分支` 之后
      // 副本还在某个分支上，但它已经不是 `issue-N` 了，合并闸与审校基线同样核不到这些提交。
      // 期望分支名：登记里带了 `branch` 就认它（历史/外部派单），否则按仓内约定 `issue-<id>`。
      const state = await readCopyState(mark.worktree);
      const id = issueIdOf(mark);
      const want = String(mark?.branch ?? '').trim() || (id ? `issue-${normalizeIssueId(id)}` : '');
      // ①：「回自己分支」这条命令本身要放行 —— 拒因里指的就是它，拦掉它等于把解药一起收走。
      // 而且是它唯一的出路：`code_op` 换绑要主管，`cancel` 是关单，写者手上没有别的动作。
      const remedy = switchCommandOf(cmdText, want);
      if (state && (state.detached || (want && state.branch !== want)) && !remedy) {
        const actual = state.detached ? 'detached' : `分支 \`${state.branch}\``;
        return {
          target: mark.worktree,
          code: 'COPY_OFF_BRANCH',
          reason: `副本不在自己的分支上（COPY_OFF_BRANCH）：${mark.worktree} 的 HEAD 是 ${actual}`
            + `${want ? `，不是 \`${want}\`` : ''}。`
            + '副本上的提交要挂在 `issue-N` 上 —— '
            + '合并闸按分支取改动、审校基线按分支核 sha，两边都核不到它，这份副本上的活等于白干。'
            + `先回到自己的分支再动手（\`git -C "${mark.worktree}" switch ${want || '<自己的分支>'}\`）。`
            + copyEvidence(state),
        };
      }
    }

    // R1a：命令类工具（`bash` / `pwsh`，以及能跑命令的 `code_check`）没有静态目标可判。
    // 但**写者位与路径无关**：副本的实现者会话只要不是台账 childId，连命令都不许跑 ——
    // 一条 `git checkout -- .` 就能把整份副本改成别人的版本（#182 审校实测），
    // 所以那层已经在 R1d 判完；这里只剩「命令里写的是什么」。
    if (shell || checking) {
      // #371 的合同：审校/审计在副本里跑全量测试、读副本，就是它们验证副本的方式
      // （`test/dispatch-cost-371.test.mjs` 把这钉成了用例）。写者位与分支自证已在 R1d 判过；
      // R1a 的两条**内容**判据（禁改已推送历史 / 禁全量测试）只针对副本 worker ——
      // 与 main 的 `mark?.worktree && role !== 'reviewer' && role !== 'auditor'` 同口径。
      // 写者位前移只该前移归属判定，别把同一 if 里的角色豁免一起带走。
      if (inCopy && !metaRole) {
        // R1c（#401）：副本里不许改已推送的历史 —— issue 分支只许追加。
        // 判据是「这条命令会不会改写历史」+ amend 时「HEAD 是否已在远端」，不看是谁在敲。
        // 命令文本只从 `commandTextOf` 取（各口参数名不同：`command` / `cmd` / `cmds` / `text`）：
        // 在这里按 `command` 内联取一次，`mcp__fastsh__run`（参数叫 `cmd`）就整条绕过 R1b/R1c（#416 ④）。
        // 取不到的形态只剩写者位那一层，与上面 R1d 同口径（已知边界见 `commandTextOf` 的注释）。
        const rewrite = rewriteCommandOf(cmdText);
        if (rewrite && (rewrite.kind !== 'amend' || await headIsPushed(mark.worktree))) {
          return {
            target: mark.worktree,
            code: 'HISTORY_REWRITE_IN_COPY',
            reason: `副本里不许改已推送的历史（HISTORY_REWRITE_IN_COPY）：命中 \`${rewrite.label}\`。`
              + 'issue 分支只许追加 —— reset/rebase/amend/强推换掉的是远端已有的 sha，'
              + '合并闸、审校报告与判据基线都会指向一个事后核不到的对象（#396 的 forced update 就是这么来的）。'
              + '要改内容就新开一条提交（`git add -A && git commit -m …`）；要同步基线用 `git merge origin/main`；'
              + '真需要重来，让主管开新单/换新分支，别在已推送的分支上改历史。',
          };
        }
        // R1b（#371）：副本里不许跑全量测试。实测一条 worker 会话 41 分钟 / 13M 输入 token，
        // 6 个文件改完一个都没提交 —— 慢的不是步数，是「机械改动逐条手工编辑 + 成果不落 checkpoint」。
        // 只拦副本 worker：主 Agent 与合并闸在主工作树跑全量，根本走不到这个分支。
        // code_check 的 commands 是数组：用 `\n` 拼（shellSegments 按换行切段）——
        // 用 `&&` 拼会被切段逻辑当成两条命令，反而给重定向/链式命令留缝。
        const full = fullTestSegment(cmdText);
        if (full) {
          return {
            target: mark.worktree,
            code: 'FULL_TEST_IN_COPY',
            reason: `副本里不跑全量测试（FULL_TEST_IN_COPY）：命中的是 \`${full}\`。`
              + '副本的改动此刻还没进主干，跑全量换不来任何结论（合并闸会在主干上跑一遍）。'
              + '先落 checkpoint（`git add -A && git commit`），再跑本单相关的：'
              + '`node --test test/<本单相关测试>.mjs`（只要一条用例就加 `--test-name-pattern=…`，'
              + '这个开关只对 `node --test` 生效，`npm test -- …` 传不到分片脚本，仍算全量）；'
              + '静态自检用 `npm run selfcheck`（秒级）。真要全量：交给合并闸，别在副本里烧。',
          };
        }
        return { target: mark.worktree };
      }
      // 主 Agent / 未登记会话 / 审校会话：没有可比的副本归属，也不判命令内容 —— 返回 undefined
      // 表示「本闸没判」（不记日志、不假装拦住了）。副本里禁跑全量测试（FULL_TEST_IN_COPY）的口径
      // 与已知边界见 docs/collaboration.md「工具闸是已知不完整的」那一节。
      return undefined;
    }

    // 表外工具、或补丁里解析不出任何目标路径（受管表的形态是「只读放行、其余全查写权」）：
    // 路径判不了，但写者位与副本自证在上面的 R1d 已经判完 —— 本闸对它就判到这里。
    if ((!key && !patching) || !rawTargets.length) return inCopy ? { target: mark.worktree } : undefined;

    // R1：副本会话只能改自己的副本。主目录的落地统一由合并闸做。
    // 审校/审计会话的 cwd 是一次性草稿副本（#36），它是那个会话唯一该写的目录，
    // 所以一并认；主目录仍然拒（别把「多认一个目录」扩大成「主目录也放行」）。
    // scratch 自己就能放行：只有草稿、没有 worktree 的登记不必再借 worktree 才认得草稿。
    // 副本内的写者位不再在这里核（R1d 已判，同一份判定不做两次）。
    if (mark?.worktree || mark?.scratch) {
      for (const at of resolved) {
        if (mark.worktree && underPath(at, mark.worktree)) continue;
        if (mark.scratch && underPath(at, mark.scratch)) continue;
        return { target: at, reason: `写入越界：这是副本会话（issue ${mark.label || mark.taskId || '?'}），只能改自己的副本 `
          + `${mark.worktree || mark.scratch}${mark.worktree && mark.scratch ? `（草稿 ${mark.scratch} 也是你的）` : ''}；`
          + '相对路径按你自己的副本/草稿解析。'
          + '主目录的落地由 `code_op {op:"merge"}` 统一做，别在副本外顺手修。' };
      }
      return { target: resolved[0] };
    }

    // 主 Agent（或未登记会话）。台账目录永远放行，否则自己都写不了 live。
    // 相对路径按会话 cwd 解析；cwd 取不到时退回该仓库根（工具也是按 cwd 解析的）。
    // 多目标（`apply_patch`）逐个判：一条补丁里有文档 + 代码时，文档那条放行不代表整条放行 ——
    // 单目标的行为与从前一致（第一条判完就出结论）。
    for (const raw of rawTargets) {
      let cleared = false; // 这一条目标已判为放行（台账目录 / 文档 / 仓库外 / 没被任何在飞单认领）
      for (const dir of repos()) {
        const at = resolveTarget(raw, base || dir);
        if (!underPath(at, dir)) continue;
        // 相对路径必须按真实路径算：台账里的仓库根与目标可能一个 C: 形态、一个 D: 形态（#360），
        // 拿 `at.slice(dir.length + 1)` 去截会截错位置。
        const rel = relativeUnder(at, dir) ?? '';
        if (underPath(at, `${dir}/${LEDGER}`)) { cleared = true; break; }
        // 文档直改：改文档不开单，也不会让一个错别字被某张单的写域锁在门外。
        if (isDocPath(rel)) { cleared = true; break; }
        let issues = [];
        try { issues = await issuesOf(dir); } catch { continue; }
        for (const issue of issues) {
          const status = String(issue?.status ?? '').toUpperCase();
          if (!IN_FLIGHT.has(status)) continue;
          const scopes = scopesOfIssue(issue);
          if (!scopes.length) continue;
          if (!scopeCovers(at, scopes, dir)) continue;
          const who = issue.childId ? `副本会话 ${issue.childId}` : '还没有人认领';
          return { target: at, reason: `这条路径在飞单 #${issue.id}（${issue.title ?? '（无标题）'}，${status}）的写域内：`
            + `${scopes.map((item) => `\`${item}\``).join(' / ')}。${who}。`
            + '主目录不直接改 —— 要么把改动交给那张单的副本，要么等合并后再动。'
            + `确实要直改主干就先确认单已了结，或另开一张小单。` };
        }
        // 没被任何在飞单认领 —— 代码/配置必须走副本（用户 2026-12：不支持在主干上直接写未验证的内容）。
        if (existsSync(`${dir}/${LEDGER}`)) {
          return { target: at, reason: `主干不直接改：\`${rel || at}\` 没有在飞单认领。`
            + '代码与配置一律走副本：`code_op {op:"dispatch", id:"<单号>"}`，改完审校再合并。'
            + '文档（`docs/**`、`*.md`/`*.mdx`/`*.txt`）可以直接改，不用开单。' };
        }
        cleared = true;
        break;
      }
      if (!cleared) continue; // 不在任何纳管仓库里：本闸没判这一条，不算越界
    }
    return { target: resolved[0] };
  }

  /**
   * 一行一条判定日志。写不进去就算了：日志是观测，不能反过来改变判定。
   * `target` 用 `reasonFor` 带出来的已解析绝对路径 —— 这里不再二次猜相对路径。
   *
   * ponytail: 仓库级 append-only，无轮转、`appendFileSync` 非原子追加；多会话并发可能行内交错，
   * 长跑的仓库会一直长。要治理再上按日轮转 + 单写者（合并进一个日志队列）。
   */
  function log(exec, target, verdict, reason) {
    try {
      const { mark, via, nameOnly } = markFor(exec);
      const base = mark?.worktree || mark?.scratch || sessionCwdOf(exec?.agent);
      // 目标可能落在仓库外（越界写入正是要记的那种），此时记到该会话副本所属的仓库里。
      const dir = repos().find((item) => underPath(target, item))
        ?? (base ? repos().find((item) => underPath(base, item)) : undefined);
      if (!dir || !existsSync(join(dir, LEDGER))) return; // 不在任何仓库里 / 仓库还没纳管：不写
      // target 也必须压平：`file_path` 里一个换行就能凭空造出一条 allow 行，一个 `\t` 就让整行错位。
      // 第 7 列 `via`：这次登记命中的是第几个键（`id` = 第 0 键，`name` = 第 1 键）；空 = 没有登记。
      // 第 8 列 `name-only`（#150）：靠全局的名字键命中 —— 同名不等于同一会话，这行要查得出来。
      const flat = (value) => String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
      appendFileSync(join(dir, LEDGER, 'tool-gate.log'),
        `${new Date().toISOString()}\t${flat(verdict)}\t${flat(sessionIdOf(exec?.agent))}\t${flat(exec?.name)}\t${flat(target)}\t${flat(reason)}\t${flat(via)}\t${flat(nameOnly ? 'name-only' : '')}\n`);
    } catch { /* 观测失败不影响闸 */ }
  }

  return ctx.on('tools/pre-execute', async (exec, next) => {
    let decision;
    try {
      decision = await reasonFor(exec);
    } catch {
      // 闸判不了就放行：坏掉的闸不该把所有工具挡死。
      // 也不写日志 —— 没判定过的调用记成 allow 就是假绿灯（审校 #60 低危）。
      return next();
    }
    if (!decision) return next(); // 非写工具 / 取不到目标：本闸没判，不记
    if (decision.reason) {
      log(exec, decision.target, 'deny', decision.reason);
      // 结构化码（#175 B）：调用方/日志能按码认，不用去猜中文文案。
      return {
        kind: 'deny',
        reason: decision.reason,
        info: { gate: 'concerto-tool-gate', ...(decision.code ? { code: decision.code } : {}) },
      };
    }
    log(exec, decision.target, 'allow', '');
    return next();
  });
}

// ---- 自检：`node lib/concerto-tool-gate.js ----
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('concerto-tool-gate.js')) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`FAIL: ${msg}`); };
  const repo = 'C:/tmp/gate-demo-repo';
  const issues = [
    { id: '7', status: 'RUNNING', title: '改网关', write_scope: ['src/gate/**'] },
    { id: '8', status: 'DONE', title: '旧的', folders: ['docs'] },
    { id: '9', status: 'READY', title: '小改走副本', write_scope: ['src/tiny/**'] },
    { id: '10', status: 'READY', title: '在飞的文档单', write_scope: ['docs/**'] },
  ];
  let handler;
  const gate = createToolGate({
    ctx: { on: (name, fn) => { assert(name === 'tools/pre-execute', '挂在 pre-execute 上'); handler = fn; return () => {}; } },
    listRepos: () => [{ dir: repo }],
    loadIssues: async () => ({ issues }),
    repoRoots: () => ['C:/tmp'],
  });
  assert(typeof gate === 'function', 'createToolGate 返回 disposer');

  // 用未登记的会话调一次（主 Agent），拿返回值当判定
  const run = async (name, args) => {
    let forwarded = false;
    const out = await handler({ name, arguments: args, agent: { session: { header: { id: 'root-1' } } } },
      () => { forwarded = true; return { kind: 'allow' }; });
    return { out, forwarded };
  };

  (async () => {
    let r = await run('edit', { file_path: `${repo}/src/gate/a.js` });
    assert(r.out.kind === 'deny' && /#7/.test(r.out.reason), '在飞单写域内 → 拒');
    r = await run('edit', { file_path: `${repo}/src/other/a.js` });
    assert(r.forwarded, '写域外 → 放行');
    r = await run('edit', { file_path: `${repo}/src/tiny/a.js` });
    assert(r.out.kind === 'deny' && /#9/.test(r.out.reason), '代码单写域内 → 拒');
    r = await run('edit', { file_path: `${repo}/docs/x.md` });
    assert(r.forwarded, '文档直接放行（哪怕在飞文档单的写域覆盖它）');
    r = await run('edit', { file_path: `${repo}/.Concerto/memory/state.md` });
    assert(r.forwarded, '台账目录 → 放行');
    r = await run('pwsh', { command: 'echo hi' });
    assert(r.forwarded, 'pwsh 不在本闸范围 → 放行');
    // #416：补丁类工具必须在受管表里 —— 否则「没有写权」的会话换个工具就能改副本。
    r = await run('apply_patch', { input: `*** Begin Patch\n*** Update File: ${repo}/src/gate/a.js\n*** End Patch` });
    assert(r.out.kind === 'deny' && /#7/.test(r.out.reason), '补丁落在在飞单写域内 → 拒');
    r = await run('apply_patch', { input: `*** Begin Patch\n*** Add File: ${repo}/src/free/b.js\n*** End Patch` });
    assert(r.forwarded, '补丁目标在写域外 → 放行');
    assert(patchTargetsOf('*** Begin Patch\n*** Update File: a.js\n*** Move to: b.js\n*** Delete File: c.js\n*** End Patch')
      .join(',') === 'a.js,b.js,c.js', 'Update/Move/Delete 三种补丁行都取到');
    // 只读工具不判；表外工具按「可能写盘」核对写者位（这里没有副本归属 → 不判）。
    r = await run('read', { file_path: `${repo}/src/gate/a.js` });
    assert(r.forwarded, '只读工具放行');
    r = await run('mcp__fastsh__run', { cmd: 'echo hi' });
    assert(r.forwarded, '表外工具：主 Agent 没有副本归属 → 本闸不判');
    r = await run('edit', { file_path: 'C:/elsewhere/x.txt' });
    assert(r.forwarded, '仓库外 → 放行');

  // 判据本身
  assert(isDocPath('docs/a.md') && isDocPath('README.md') && isDocPath('a\\b.txt'), '文档路径判据');
  assert(!isDocPath('lib/a.js') && !isDocPath('web/src/a.jsx'), '代码不是文档');
  // 「回自己分支」的解药（五审 ①）：只有同名分支的 switch/checkout 算，其余照旧当普通命令。
  assert(switchCommandOf('git -C C:/tmp/wt switch issue-7', 'issue-7') === 'git switch issue-7', '解药认得出来（含 -C 写法）');
  assert(switchCommandOf('git checkout issue-7', 'issue-7') === 'git checkout issue-7', 'checkout 同一种解药');
  assert(!switchCommandOf('git switch main', 'issue-7'), '切到别人的分支不算解药');
  assert(!switchCommandOf('git switch -c issue-7', 'issue-7'), '新建分支不算解药');
  assert(!switchCommandOf('git reset --hard', 'issue-7'), '别的一律不算解药');
    // 写域判据本体（scopeCovers 是生产唯一路径；root 传空即按仓库相对路径判）
    assert(scopeCovers('lib/a/b.js', ['lib/**'], ''), '** 跨层级');
    assert(!scopeCovers('src/a.js', ['lib/**'], ''), '不在写域内');
    assert(scopeCovers('lib/a.js', ['lib/*.js'], ''), '段内 * 匹配一层');
    assert(!scopeCovers('lib/x/a.js', ['lib/*.js'], ''), '段内 * 不跨层级');

    // `**` 必须跨层级：src/gate/deep/nested.js 也在 src/gate/** 里
    r = await run('edit', { file_path: `${repo}/src/gate/deep/nested.js` });
    assert(r.out.kind === 'deny', '** 跨目录层级');

    // 大小写：台账里的仓库根可能是小写，工具参数是原样路径 —— 不能因大小写不同就判"不在写域内"
    assert(scopeCovers(`${repo.toUpperCase()}/src/gate/a.js`, ['src/gate/**'], repo.toLowerCase()),
      '大小写不同的仓库根仍判同一条写域');

    // R1：副本会话写主目录 → 拒；写副本 → 放行
    const { markChild, unmarkChild } = await import('./session-roles.js');
    markChild('child-1', { role: 'worker', label: 'issue:7', worktree: `${repo}/.Concerto/worktrees/issue-7` });
    const asChild = async (p) => handler({ name: 'write', arguments: { file_path: p }, agent: { session: { header: { id: 'child-1' } } } },
      () => ({ kind: 'allow' }));
    let c = await asChild(`${repo}/src/gate/a.js`);
    assert(c.kind === 'deny' && /副本/.test(c.reason), '副本会话写主目录 → 拒');
    c = await asChild(`${repo}/.Concerto/worktrees/issue-7/src/gate/a.js`);
    assert(c.kind !== 'deny', '副本会话写自己副本 → 放行');

    // R1 + 草稿（#39）：审校会话的 cwd 是一次性草稿副本，写它必须放行；主目录照样拒。
    const scratch = `${repo}/.Concerto/tmp/review-7-abc`;
    markChild('child-1', { role: 'reviewer', label: 'issue:7', worktree: `${repo}/.Concerto/worktrees/issue-7`, scratch });
    c = await asChild(`${scratch}/report.md`);
    assert(c.kind !== 'deny', '带 scratch 的副本会话写草稿 → 放行');
    c = await asChild(`${repo}/README.md`);
    assert(c.kind === 'deny' && /草稿 .* 也是你的/.test(c.reason), '带 scratch 仍不写主目录 → 拒（文案点名草稿）');
    // 只有草稿、没有 worktree 的登记：草稿照旧能写（不再借 worktree 才认得草稿），主目录照旧拒。
    markChild('child-1', { role: 'reviewer', label: 'issue:7', scratch });
    c = await asChild(`${scratch}/note.md`);
    assert(c.kind !== 'deny', '只有 scratch 时写草稿 → 放行');
    c = await asChild(`${repo}/README.md`);
    assert(c.kind === 'deny' && /副本/.test(c.reason), '只有 scratch 时写主目录 → 拒');
    // 没 scratch 时行为不变：草稿目录外的临时路径照旧拒。
    markChild('child-1', { role: 'worker', label: 'issue:7', worktree: `${repo}/.Concerto/worktrees/issue-7` });
    c = await asChild(`${scratch}/report.md`);
    assert(c.kind === 'deny', '没有 scratch 时同一条路径仍拒');
    // 相对路径按会话自己的目录解析（#41）：工具按 cwd 解析，副本会话的 cwd 就是副本/草稿。
    markChild('child-1', { role: 'worker', label: 'issue:7', worktree: `${repo}/.Concerto/worktrees/issue-7` });
    c = await asChild('report.md');
    assert(c.kind !== 'deny', '副本会话用相对路径写自己副本 → 放行');
    c = await asChild('../../evil.js');
    assert(c.kind === 'deny', '相对路径解析后落到副本外 → 仍拒');
    markChild('child-1', { role: 'reviewer', label: 'issue:7', scratch });
    c = await asChild('notes/x.md');
    assert(c.kind !== 'deny', '草稿会话用相对路径写草稿 → 放行');
    unmarkChild('child-1', { issue: '7' });

    // 纳管仓库的默认态：没单认领就不给写代码（不是"拦不到就放行"）；文档不在此列
    {
      const { mkdtempSync, mkdirSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const dir3 = mkdtempSync(join(tmpdir(), 'gate-managed-'));
      mkdirSync(join(dir3, '.Concerto'));

      let h3;
      createToolGate({
        ctx: { on: (name, fn) => { h3 = fn; return () => {}; } },
        listRepos: () => [{ dir: dir3 }],
        loadIssues: async () => ({ issues: [] }),
        repoRoots: () => [tmpdir()],
      });
      const denied = await h3({
        name: 'edit',
        arguments: { file_path: join(dir3, 'src/a.js'), old_string: 'x', new_string: 'y' },
        agent: { session: { header: { id: 'root-3' } } },
      }, () => ({ kind: 'allow' }));
      assert(denied.kind === 'deny' && /没有在飞单认领/.test(denied.reason), '纳管仓库 + 没单 → 代码拒');

      const doc = await h3({
        name: 'edit',
        arguments: { file_path: join(dir3, 'docs/a.md'), old_string: 'x', new_string: 'y' },
        agent: { session: { header: { id: 'root-3' } } },
      }, () => ({ kind: 'allow' }));
      assert(doc.kind !== 'deny', '纳管仓库 + 没单 → 文档直接放行');

      const ledger = await h3({
        name: 'write',
        arguments: { file_path: join(dir3, '.Concerto/issues.json'), content: '{}' },
        agent: { session: { header: { id: 'root-3' } } },
      }, () => ({ kind: 'allow' }));
      assert(ledger.kind !== 'deny', '台账目录永远放行（否则连单都开不了）');
    }

    console.log('concerto-tool-gate: demo OK');
  })().catch((error) => { console.error(error.message); process.exit(1); });
}
