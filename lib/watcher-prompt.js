// lib/watcher-prompt.js — 派单 prompt 组装与扫描/同步结果的文本汇总（纯逻辑，不碰 ctx）。
import { existsSync } from 'node:fs';
import { EXPERIENCE_ASK, REPORT_FORMAT_ASK } from './concerto-experience.js';
import { discoverRepos, resolveIssueRepo, repoIdentity } from './concerto-repo.js';
import { rulesSectionText } from './concerto-rules.js';
import { readRecentEvents } from './concerto-memory-events.js';
import { buildImportGraph, importersOf } from './module-graph.js';

/**
 * 任务书。
 * @param {object} issue 台账行
 * @param {string} [dir] 仓库根（#459 影响面节要读 `lib/`；不给就整节省略）
 * @param {{graph?: Function, logger?: object}} [opts] 只为用例能注入坏图/看 warn，正常路径不传
 */
export function buildIssuePrompt(issue, dir, opts = {}) {
  const parts = [`处理 issue #${issue.id}${issue.title ? `：${issue.title}` : ''}。`];
  if (Array.isArray(issue.folders) && issue.folders.length) parts.push(`涉及文件夹：${issue.folders.join('、')}。`);
  const impact = impactSection(issue, dir, opts);
  if (impact) parts.push(impact);
  // 报告格式里的经验行是知识库的唯一生产者（#22）：没有它，注入永远是空的。
  parts.push(REPORT_FORMAT_ASK);
  // 引用口径：副本分支合并后会被拆，只有主干提交永远可达（台账里是 issue.mergeCommit）。
  parts.push('报告里写提交号时：副本里的 sha 只当过程记录，长期引用一律引主干 merge commit（分支合并后会被拆、对象会被 gc）。');
  // #371：三条纪律来自实测代价（单条 worker 41 分钟 / 13M 输入 token / 6 个文件改完一个都没提交）。
  // 只加句子不加段落：任务书每多一段就稀释一次注意力，而这三句正是省时间的那三句。
  parts.push('批量机械改动（改锚点、重命名、补字段，超过约 10 处）一律脚本化批量改动：写一次性脚本 + 一张映射表，人只看表、不逐条手工编辑；脚本用后删掉。');
  parts.push('改到能跑就先 commit（一块改动一个 checkpoint），再继续下一块；不许攒到最后一次性提交 —— 半成品不落 checkpoint 等于没产出。');
  parts.push('同一个报错连续两次失败停手：停手汇报卡在哪里，不许换着法子空转。');
  parts.push(`收尾报告${EXPERIENCE_ASK}。`);
  if (issue.body) parts.push(`\n原文：\n${issue.body}`);
  return parts.join('\n');
}

/** 影响面一节的预算。三个数都是模型阅读预算（这一节是提示，不许挤掉正文），不做配置项。 */
const IMPACT_MAX_LINES = 15;
const IMPACT_MAX_PER_FILE = 5;
const IMPACT_MAX_CHARS = 600;

/** 写域里能静态定位的 `lib/**\/*.js`（含子目录）；含 `*` 的 glob 一律不算。 */
function staticLibFiles(scope) {
  if (!Array.isArray(scope)) return [];
  const files = new Set();
  for (const raw of scope) {
    const p = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (/^lib\/(?!.*\*).*\.m?js$/.test(p)) files.add(p);
  }
  return [...files];
}

/**
 * 「你改的模块被哪些 `lib/` 模块直接 import」—— 提示，不是闸：漏改不会被这里拦住，真闸在合并测试闸。
 * 只求**直接** importer（传递闭包会大到没有阅读价值，口径同 #455）。
 * 任何「不知道」都返回空串而不是「无影响面」：图建不出来、抛异常、文件不在图里（`known:false`）
 * 都算不知道 —— 把未知写成「没人依赖」正是 G3 那类假绿。降级只 warn 一行，绝不让派单失败。
 */
export function impactSection(issue, dir, opts = {}) {
  try {
    const files = staticLibFiles(issue?.write_scope);
    if (!dir || !files.length) return '';
    const graph = (opts.graph ?? buildImportGraph)(dir);
    const rows = [];
    for (const file of files) {
      const inv = importersOf(graph, file);
      if (!inv.known) return '';
      if (!inv.direct.length) continue; // 图上确实没人引用：不点名
      const shown = inv.direct.slice(0, IMPACT_MAX_PER_FILE);
      const more = inv.direct.length - shown.length;
      rows.push(`- \`${file}\` ← ${shown.map((p) => `\`${p}\``).join('、')}${more > 0 ? `，另有 ${more} 个` : ''}`);
    }
    if (!rows.length) return '';
    const head = ['### 影响面（提示，不是闸）', '这是提示，不是闸：漏改不会被这里拦住，真闸在合并测试闸。'];
    // 截断时最后还要占一行「另有 N 个」，所以留一行给它 —— 否则 15 行的预算实际写出 16 行。
    const room = IMPACT_MAX_LINES - head.length;
    const kept = rows.slice(0, rows.length > room ? Math.max(0, room - 1) : room);
    let dropped = rows.length - kept.length;
    const render = () => [...head, ...kept, ...(dropped ? [`- 另有 ${dropped} 个写域文件未列`] : [])].join('\n');
    let block = render();
    while (block.length > IMPACT_MAX_CHARS && kept.length) {
      kept.pop();
      dropped += 1;
      block = render();
    }
    return block;
  } catch (error) {
    const logger = opts.logger;
    (logger?.warn ?? logger?.info)?.call(logger,
      `concerto: #${issue?.id ?? '?'} 影响面算不出，任务书省略该节（不挡派单）：${error instanceof Error ? error.message : String(error)}`);
    return '';
  }
}

/**
 * 子 Agent 开工前读的东西，拼到 prompt 前面：工作区规则（按角色过滤）+ 最近活动（事实）。
 * 两段标头不同，子会话分得清哪个是约束、哪个是事实（docs/memory-architecture.md §7）。
 * 读不到就跳过那一段，派单不因记忆层出问题而失败。
 */
export function rulesForRole(dir, role, issue) {
  const parts = [];
  // #279：规则按需注入 —— 角色 + 本单标签 + 写域文件夹，去重/trim/小写后交给渲染层。
  const tags = issueTagsOf(role, issue);
  try { const rules = rulesSectionText(dir, { role, tags }); if (rules) parts.push(rules); } catch { /* 规则读不到不影响派单 */ }
  try {
    const recent = readRecentEvents(dir, 3, { scope: 'workspace', repos: repoIdentity(issue, dir) });
    if (recent.length) {
      const lines = recent.map((e) => {
        const when = String(e.ts ?? '').slice(0, 10);
        return `- ${when}${e.issue ? ` #${e.issue}` : ''}${e.role ? ` [${e.role}]` : ''}｜${e.summary ?? e.text ?? ''}`;
      });
      parts.push(['## 最近活动（事实）', ...lines].join('\n'));
    }
  } catch { /* 事件读不到不影响派单 */ }
  return parts.join('\n\n');
}

/**
 * 本单该看哪些标签：角色 + issue.tags + issue.folders（去重、trim、小写）。
 * folders 是写域 glob（`docs/`、`lib/**`），规则层的 tag 是裸文件夹名（`docs`、`lib`）；
 * 不剥后缀这些条目永远命中不了 `[docs,lib]` 标签规则（#284）。
 */
export function issueTagsOf(role, issue) {
  const raw = [
    role,
    ...(Array.isArray(issue?.tags) ? issue.tags : []),
    ...(Array.isArray(issue?.folders) ? issue.folders : []),
  ];
  return Array.from(new Set(raw.map((t) => folderTag(t)).filter(Boolean)));
}

/** tag 归一：去 ./ 前缀、去 /** 或 /* 尾缀（含裸 *）、去尾斜杠，再小写。 */
function folderTag(t) {
  return String(t ?? '').trim().toLowerCase()
    .replace(/^\.\//, '')
    .replace(/\/?\*+.*$/, '')
    .replace(/\/+$/, '');
}

/**
 * 多仓库工作区：给一个 issue 算出它该落到哪个仓库目录。
 * 单仓库/非 git 时原样返回工作区根；只有 issue.repo 或 folders 首段命中某个子仓库、且该子仓库确实存在时才切走。
 * ponytail: 目录名匹配（sync、不依赖 git remote），够用；要按 remote slug 精确归属需异步 discoverRepos。
 */
export function resolveIssueDir(wsRoot, issue) {
  try {
    const repos = discoverRepos(wsRoot, { depth: 2 });
    if (!repos.length) return wsRoot;
    const r = resolveIssueRepo({ workspaceRoot: wsRoot, issue, repos });
    if (r.dir && r.dir !== wsRoot && existsSync(r.dir)) return r.dir;
  } catch { /* 发现失败按单仓库处理 */ }
  return wsRoot;
}

/** 列出工作区里发现的 git 仓库（给 concerto action=repos）。 */
export function listRepos(wsRoot) {
  try { return discoverRepos(wsRoot, { depth: 2 }); } catch { return []; }
}

export function summarizeScan(results) {
  if (!Array.isArray(results) || results.length === 0) return '收件目录为空。';
  const tally = {};
  for (const r of results) tally[r.status] = (tally[r.status] ?? 0) + 1;
  const parts = Object.entries(tally).map(([k, n]) => `${k}=${n}`);
  const rejected = results.filter((r) => r.status === 'pending' && r.reason).map((r) => `#${r.id}: ${r.reason}`);
  return `扫描完成：${parts.join('，')}。${rejected.length ? `\n未派成：${rejected.join('；')}` : ''}`;
}

export function formatGithubResults(res) {
  if (!res) return '无结果。';
  if (res.status === 'not-modified') return '无变化（304）。';
  const rows = Array.isArray(res.results) ? res.results : [];
  if (rows.length === 0) return '没有远程变化。';
  const tally = {};
  for (const r of rows) tally[r.status] = (tally[r.status] ?? 0) + 1;
  const parts = Object.entries(tally).map(([k, n]) => `${k}=${n}`);
  const pend = rows.filter((r) => r.status === 'pending' && r.reason).map((r) => `#${r.id}: ${r.reason}`);
  return `${parts.join('，')}${pend.length ? `；未派成：${pend.join('；')}` : ''}`;
}
