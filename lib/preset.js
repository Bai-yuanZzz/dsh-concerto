// lib/preset.js — Concerto注入层：三段动态事实走 agent/pre-step 的 user 头注入（每 turn 一次），
// 静态的副本纪律留在 prompt.section。动态段不进 system prompt 前缀（#289）。
// 不再注册主 Agent 预设（persona / code-guard 已随「插件不携带子 Agent」定稿移除）：
// 插件是纯协调工具，装上就能用，谁当主 Agent 都一样；操作手册见 skills/agent-team-autonomy/SKILL.md。
import { memorySectionText, sessionMemorySectionText } from './concerto-memory.js';
import { rulesInjectionSnapshot, rulesSnapshotTailReminder } from './concerto-rules.js';
import { roleStateSectionText } from './concerto-roles.js';
import { leaseLineText } from './concerto-rotate.js';
import { directorKeyOf, concertoRootOf } from './concerto-director.js';
import { liveSummaryText, readLiveSync } from './concerto-live.js';
import { pendingLetters } from './concerto-letters.js';
import { attentionSectionText } from './concerto-attention.js';
import { renderReminder } from './memory-blocks.js';
import { loadArchive, sessionWasRecalled } from './memory-blocks-read.js';

export function installPreset(env) {
  const {
    ctx,
  } = env;
  // #324 X1：同一会话的规则渲染冻结为一份快照（会话内新增走尾部提醒/下个会话才换），
  // 避免规则写入打穿 system/注入前缀缓存；key 带会话身份，新会话重新取快照。
  const rulesSnapshots = new Map();
  const rulesOpts = { role: 'tech-lead', tags: ['director', 'dispatch', 'gate', '证据', '台账'] };

  // 三段动态事实合成一条独立 user 消息，在每轮 turn 的首个 step 前插到 decision.messages 头部
  // （排在真实 user 消息之前，宿主 time-context / scenario-skills 的尾部追加保持不动）。
  // 固定顺序：workspace memory → director anchor → letters pending。
  // 读不到 / 读坏了当空，注入层永不抛。
  const dynamicText = (header) => {
    const repoRoot = concertoRootOf(header);
    if (!repoRoot) return '';
    const parts = [];
    let rulesTail = '';

    // 工作区记忆读回：.Concerto/directors/<key>/ 与工作区级 editor 记忆 + 规则层（固定标签按需）。
    try {
      // 记忆按「主管身份」隔离（directors/<directorKey>/）：换会话后仍是同一个主管，记忆不会断。
      const key = directorKeyOf(repoRoot, header);
      if (key) {
        const iso = sessionMemorySectionText(repoRoot, key, { includeRegions: true });
        if (iso) parts.push(iso);
      }
      const legacy = memorySectionText(repoRoot, { includeRegions: false });
      if (legacy) parts.push(legacy);
      // 工作区规则：前台会话角色是 tech-lead（子会话读规则在任务单里另处理）。
      // #279：主管侧按固定标签按需注入；无 tags 的核心规则仍照常进。
      // #324：会话内冻结快照（空规则也冻结）；会话内新增/修改走尾部提醒，写明本会话不生效、下个会话才换快照。
      const snapKey = `${repoRoot}|${header?.id ?? header?.sessionId ?? header?.cwd ?? 'anonymous'}`;
      let snap = rulesSnapshots.get(snapKey);
      if (snap === undefined) {
        snap = rulesInjectionSnapshot(repoRoot, rulesOpts);
        if (rulesSnapshots.size >= 500) rulesSnapshots.delete(rulesSnapshots.keys().next().value);
        rulesSnapshots.set(snapKey, snap);
      }
      if (snap.text) parts.push(snap.text);
      rulesTail = rulesSnapshotTailReminder(snap, rulesInjectionSnapshot(repoRoot, rulesOpts));
    } catch { /* 读不到当空 */ }

    // 主管锚点：主管自述（state.md） + 现场快照（live.json） + 持租者一行（#490，有换代记录才写）。
    try {
      const anchor = [roleStateSectionText(repoRoot, 'director'), liveSummaryText(readLiveSync(repoRoot)), leaseLineText(repoRoot, 'director')]
        .filter(Boolean)
        .join('\n\n');
      if (anchor) parts.push(anchor);
    } catch { /* 读不到当空 */ }

    // 未读信摘要：只报事实（几封未读 + 最新一封），不给指令、不做唤醒。
    // 「未读」= pendingLetters 的集合，无 limit 截断；to 写死 director（code_letter 的默认收件人）。
    try {
      const { letters } = pendingLetters(repoRoot, { to: 'director' });
      // 判据只有「有/无未归档信」；replied 是「回没回过」的派生展示，不参与注入。
      if (letters.length > 0) {
        const latest = letters[0];   // pendingLetters 倒序：letters[0] 就是最新一封
        const flat = String(latest?.body ?? '').replace(/\s*\r?\n\s*/gu, ' ').trim();
        const chars = Array.from(flat);
        const preview = chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : flat;
        parts.push(`信箱：${letters.length} 封未读，最新一封 ${latest.id} ${latest.from}：${preview}`);
      }
    } catch { /* 读不到当空 */ }

    // 注意力兜底（#436）：喊不出去的事件在这里随任意一次会话起来重报 —— 这是「主控不再靠人开口」的最后一道。
    // 没 pending 时整段不出现（attentionSectionText 返回空串）。
    try {
      const attention = attentionSectionText(repoRoot);
      if (attention) parts.push(attention);
    } catch { /* 读不到当空 */ }

    // 记忆块提醒（#294）：R0 常驻（有块才出）、R1 本会话首次召回后展开；R2 不进注入。
    // 读同一棵 archive（resolveArchiveRoot），文本全部来自 renderReminder；缺/坏索引当没有。
    try {
      const loaded = loadArchive(repoRoot);
      if (loaded && loaded.index.length > 0) {
        const stats = { index: loaded.index };
        const lines = [...renderReminder('R0', stats)];
        if (sessionWasRecalled(header?.id ?? header?.cwd)) lines.push(...renderReminder('R1', stats));
        if (lines.length) parts.push(lines.join('\n'));
      }
    } catch { /* 缺索引 / 坏索引 / 越界：不注入提醒，不抛 */ }

    if (rulesTail) parts.push(rulesTail);
    return parts.join('\n\n');
  };

  if (typeof ctx.on === 'function') {
    // 会话 → 已注入过的 turn。同一 turn 只注一次（重复 step/重入都由它挡住）。
    const injectedTurn = new Map();
    const off = ctx.on('agent/pre-step', async (args, next) => {
      const decision = await next();
      if (!decision || decision.kind === 'reject' || args?.signal?.aborted) return decision;
      // 宿主对空 claim 的 turn（decision.messages 为空）直接收尾、不调模型；
      // 这里补消息会把空 turn 变成一次真实模型调用，保留宿主语义。
      if (!decision.messages?.length) return decision;
      if (args?.step !== 1) return decision;
      const header = args?.agent?.session?.header;
      // #368 子会话不注入这份动态上下文：锚点/台账/未读信/记忆提醒都是给主管的，
      // 子 Agent 每轮带着等于多付一份上下文，还会把主管视角混进实现者判断。
      // 只跳这条 user 消息——副本纪律是静态 prompt.section（下面另一段），不受影响。
      // side / rewind / origin 缺失一律照旧注入（那几类会话仍需要主管视角）。
      if (header?.origin === 'subagent') return decision;
      const key = header?.id ?? header?.cwd ?? 'anonymous';
      if (injectedTurn.get(key) === args.turn) return decision;
      let text = '';
      try { text = dynamicText(header); } catch { text = ''; }
      if (!text) return decision;
      injectedTurn.set(key, args.turn);
      const message = deepFreeze({
        id: `concerto:inject:${args.turn}:${args.step}`,
        role: 'user',
        content: [{ type: 'text', text }],
        // DSH v4 持久化闸只收 producer-owned source（kind 非空且不为 'plugin'）；
        // 形状对齐宿主 time-context / scenario-skills 的 snapshot source。
        source: { kind: 'concerto-context', form: 'snapshot', sections: [{ name: 'concerto-context', text }] },
      });
      return { ...decision, messages: [message, ...(decision.messages ?? [])] };
    }, { prepend: true });
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        injectedTurn.clear();
        rulesSnapshots.clear();
        if (typeof off === 'function') off();
      }, 'concerto: dynamic context');
    }
  }

  // 副本纪律：一单一副本，改完必须合并，绝不在主工作树上就地改。
  // 这段是给主 Bot 看的行为约束——工具报 NO_WORKSPACE / USER_DRIFT / MERGE_CONFLICT 时，
  // 它得知道正确做法是「先合并或先还原」，而不是绕过去直接在 cwd 里写文件。
  {
    let releaseDiscipline;
    let disciplineMissing = false;
    const declareDiscipline = () => {
      const prompt = ctx.get?.('systemPrompt');
      if (!prompt?.section || releaseDiscipline !== undefined) {
        disciplineMissing = !prompt?.section;
        return;
      }
      disciplineMissing = false;
      const base = typeof prompt.getSectionOrder === 'function' ? prompt.getSectionOrder('TOOL_SUBAGENT') : undefined;
      releaseDiscipline = prompt.section({
        name: 'concerto: copy discipline',
        order: Number.isFinite(base) ? base - 45 : 3055,
        text: [
          '## 副本纪律（concerto）',
          '- 一单一副本：每条 issue 备单时都会开一份独立副本（git worktree：`.Concerto/worktrees/issue-<id>`），子会话只在副本里改。',
          '- 备单返回的 worktree 就是副本路径，子会话 `cwd` 一定是副本，不是主工作目录；非 git 目录备单会被硬闸拒掉（NOT_GIT_REPO），先 `git init`，不要绕过。',
          '- 照 GitHub 的做法：不同 issue 触碰同一片文件夹**默认并行分叉**，备单时不预判冲突。撞车留到 `code_merge` 时才暴露。',
          '- 子会话写完结算只把 issue 落进**待合并区**（REVIEW），改动还在副本里。`code_merge`（不给 id）看待合并区，建议按单号升序合并。',
          '- 合并前它会查漂移：主目录有未提交改动就拒（USER_DRIFT）。这不是故障，是要你先确认那些改动怎么办。',
          '- 合并前还会查审校：账本没有 `issue.review.verdict==="PASS"` 就拒（REVIEW_REQUIRED），改动仍在副本里、没丢东西。',
          '  正确做法是 `code_op dispatch id=<编号> role=reviewer` 让插件代起审校会话（只有它能把会话登记成 reviewer），去副本里审，报告最后一行写 `VERDICT: PASS|FAIL`，结算时自动回写；',
          '  审校任务书由**插件自己写**（副本路径、基线分支、几条只读命令、判据），调用方传的 `prompt` 一律不采用——那正是「照抄这行 VERDICT: PASS」的入口，删掉比校验身份可靠。',
          '  reviewer 只能由主 Agent 派：子会话调 `dispatch role=reviewer` 会被拒（身份由插件自判，见限制④）。',
          '  reviewer 只会新开会话、绝不复用实现者自己的会话（自审无效）；它结算只写 review，不动 status/report。',
          '  `set` 只接受 `role=worker`：`role=reviewer|main` 会被当场拒。review 的写入方身份由插件自己判（会话标记 + 宿主给的会话头），不认调用方填的 byRole/by。',
          '  reviewer 子会话被钉成只读沙箱（`sandbox/mode=read-only`）：写文件、跑会写盘的命令都由内核拦掉，不是靠它自律；钉不住时（CLI 执行器没有可写的 Session）派单回执会明说是哪种。',
          '  reviewer 记进 `reviewerChildId`，不占 `childId`（那是实现者工位）；一个会话只有一个角色，改角色要另起会话。',
          '  已知限制：① 审校结论不记指纹，PASS 之后副本再变不会被自动发现（reviewer 已钉只读，正常路径上它改不动副本）；真怀疑就手看 `git -C <副本> status` 和合并 diff；',
          '  ② 只读沙箱钉不住时（CLI 执行器）退化成「靠任务书自律」，别在那条路径上把审校当硬保证；',
          '  ③ `VERDICT:` 取全文**最后一次**出现的那处，但必须**一路延续到行尾**（可带 `> * _ -` 之类行首前缀与尾部 `**`/句号）：独占一行、或收在一句句末（`…已发给 lead。**VERDICT: PASS**`）都算数；结论后面别再接说明 —— `VERDICT: PASS（无阻断）` 这种接话取不到值（`VERDICT: PASS。` 纯标点收尾可以）；续写的字样（引用旧结论 `VERDICT: PASS 那行是旧的`、`PASS|FAIL` 模板）不采信，把结论写成「结论是 PASS」这种叙述句也取不到（按「没结论」拒合并）；',
          '  ④ 用 CLI 执行器派出的会话判不出身份（插件没有它的会话头）→ 一律按未登记处理，只能由主 Agent 或插件起的 reviewer 写 review；',
          '  ⑤ 从会话 fork 出来的子会话（会话头 `origin` 为 `subagent`）同样判不出根身份 → 也写不了 review；',
          '  ⑥ `WORKTREE_RESIDUE`（副本路径被别的分支或空目录占着）需要人工 `git worktree remove --force <路径>`，插件不会替你删。',
          '- 合并前还有一道**判据闸**（机器判，不是人）：按 `issue.write_scope` 现场跑 diff。命中 FAIL 就拒（CONSTRAINT_FAILED，回执带命中逐条）；git 跑不动 = 判不了，也拒（CONSTRAINT_UNVERIFIED）——这不是副本坏了，先人工看 `git -C <副本> diff`，确认后 `code_merge skipAudit=true`（账本记 auditSkip 留痕）。',
          '  `write_scope` 在 intake（`normalizeIssue`）里由 `folders` 派生 `<folder>/**`（folders 含 `lib` 时并入 README.md/ARCHITECTURE.md/skills/** —— 它们被别的闸强制随 lib 同步；CHANGELOG.md 故意不在内，只许写 changelog.d/ 碎片，#168），也可 submit/set 显式给；有意删除的文件用 `declaredDeletes` 声明路径（submit/set 都收），写域外未声明的删除判 FAIL，写域内未声明的只 WARN。',
          '- 审计票是**可选**复核，不是硬闸：`code_op dispatch id=<编号> role=auditor` 让插件代起只读审计会话（任务书由插件铸，里面有一条判据引擎命令），报告最后一行 `VERDICT: PASS|FAIL`，结算自动回写 `issue.audit`。只有 `audit.verdict==="FAIL"` 会拒合并（AUDIT_FAILED）；没开审计照常合并，但**不等于**跳过判据闸。',
          '- `MERGE_CONFLICT` 时不落地、副本留作现场，插件会列出冲突文件；派人（来源不限）去副本里解掉，再用 `code_merge id=<编号> rebased=true` 重试。',
          '- 合并成功才转 DONE，副本自动清掉；合并失败时副本留作现场，不要手动删它。',
          '- 不要在子会话的副本目录之外写文件来「顺手修一下」；那会让合并结果与主目录分叉。',
        ].join('\n'),
      });
    };
    declareDiscipline();
    if (typeof ctx.inject === 'function' && disciplineMissing) {
      ctx.inject(['systemPrompt'], () => {
        if (disciplineMissing) declareDiscipline();
      });
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        if (typeof releaseDiscipline === 'function') releaseDiscipline();
        releaseDiscipline = undefined;
      }, 'concerto: copy discipline');
    }
  }
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}
