// lib/preset.js — 工作室注入层：工作区记忆读回 + 副本纪律两段系统提示。
// 不再注册主 Agent 预设（persona / code-guard 已随「插件不携带子 Agent」定稿移除）：
// 插件是纯协调工具，装上就能用，谁当主 Agent 都一样；操作手册见 skills/agent-team-autonomy/SKILL.md。
import { memorySectionText, sessionMemorySectionText } from './studio-memory.js';
import { rulesSectionText } from './studio-rules.js';
import { roleStateSectionText } from './studio-roles.js';
import { directorKeyOf, studioRootOf } from './studio-director.js';
import { liveSummaryText, readLiveSync } from './studio-live.js';
import { pendingLetters } from './studio-letters.js';

export function installPreset(env) {
  const {
    ctx,
  } = env;

  // 工作区记忆读回：把 .coordinate/directors/<key>/ 与工作区级 .coordinate/editor 的尾部注入系统提示词。
  // repoRoot 取自当前 scope（主 Agent 会话）的 cwd；改工作区后由 section 的惰性 text 下次构建时重读。
  {
    let releaseMemory;
    let memoryMissing = false;
    const declareMemoryHint = () => {
      const prompt = ctx.get?.('systemPrompt');
      if (!prompt?.section || releaseMemory !== undefined) {
        memoryMissing = !prompt?.section;
        return;
      }
      memoryMissing = false;
      const base = typeof prompt.getSectionOrder === 'function' ? prompt.getSectionOrder('TOOL_SUBAGENT') : undefined;
      releaseMemory = prompt.section({
        name: 'code-studio: workspace memory',
        order: Number.isFinite(base) ? base - 40 : 3060,
        text: (context) => {
          const header = context?.scope?.session?.header;
          // 项目根：Agent 模式=会话 cwd；Bot 模式=绑定表（见 studio-director）。
          const repoRoot = studioRootOf(header);
          if (!repoRoot) return '';
          try {
            // 记忆按「主管身份」隔离（directors/<directorKey>/）：换会话后仍是同一个主管，
            // 记忆不会断。工作区级 editor 记忆一并注入。
            const parts = [];
            const key = directorKeyOf(repoRoot, header);
            if (key) {
              const iso = sessionMemorySectionText(repoRoot, key, { includeRegions: true });
              if (iso) parts.push(iso);
            }
            const legacy = memorySectionText(repoRoot, { includeRegions: false });
            if (legacy) parts.push(legacy);
            // 工作区规则：前台会话角色是 tech-lead（子会话读规则在任务单里另处理）。
            // #279：主管侧按固定标签按需注入；无 tags 的核心规则仍照常进。
            const rules = rulesSectionText(repoRoot, {
              role: 'tech-lead',
              tags: ['director', 'dispatch', 'gate', '证据', '台账'],
            });
            if (rules) parts.push(rules);
            return parts.join('\n\n');
          } catch {
            return '';
          }
        },
      });
    };
    declareMemoryHint();
    if (typeof ctx.inject === 'function' && memoryMissing) {
      ctx.inject(['systemPrompt'], () => {
        if (memoryMissing) declareMemoryHint();
      });
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        if (typeof releaseMemory === 'function') releaseMemory();
        releaseMemory = undefined;
      }, 'code-studio: workspace memory');
    }
  }

  // 未读信摘要：系统提示里只报事实（几封未读 + 最新一封），不给指令、不做唤醒。
  // 「未读」= pendingLetters 的集合（`letters/inbox/*.json` + 老 `letters.jsonl` 未归档行；
  // 已读即归档进 `letters/archive/`），无 limit 截断。
  // 读不到 / 读坏了当空，与 releaseMemory 同口径：注入层永不抛。
  {
    let releaseLetters;
    let lettersMissing = false;
    const declareLetters = () => {
      const prompt = ctx.get?.('systemPrompt');
      if (!prompt?.section || releaseLetters !== undefined) {
        lettersMissing = !prompt?.section;
        return;
      }
      lettersMissing = false;
      const base = typeof prompt.getSectionOrder === 'function' ? prompt.getSectionOrder('TOOL_SUBAGENT') : undefined;
      releaseLetters = prompt.section({
        name: 'code-studio: letters pending',
        order: Number.isFinite(base) ? base - 30 : 3070,
        text: (context) => {
          const root = studioRootOf(context?.scope?.session?.header);
          if (!root) return '';
          try {
            // to 写死 director：当前唯一的注入对象就是主管会话（code_letter 的默认收件人）。
            // 将来非 director 会话要注入，得按 directorKeyOf 取角色，不能再写死。
            const { letters } = pendingLetters(root, { to: 'director' });
            // 判据只有「有/无未归档信」；replied 是「回没回过」的派生展示，不参与注入，
            // 别把「读没读」和「回没回」混成一个字段。
            if (letters.length === 0) return '';
            const latest = letters[0];   // pendingLetters 倒序：letters[0] 就是最新一封
            const flat = String(latest?.body ?? '').replace(/\s*\r?\n\s*/gu, ' ').trim();
            const chars = Array.from(flat);
            const preview = chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : flat;
            return `信箱：${letters.length} 封未读，最新一封 ${latest.id} ${latest.from}：${preview}`;
          } catch {
            return '';
          }
        },
      });
    };
    declareLetters();
    if (typeof ctx.inject === 'function' && lettersMissing) {
      ctx.inject(['systemPrompt'], () => {
        if (lettersMissing) declareLetters();
      });
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        if (typeof releaseLetters === 'function') releaseLetters();
        releaseLetters = undefined;
      }, 'code-studio: letters pending');
    }
  }

  // 主管锚点：换会话后靠 roles/director/state.md + 台账摘要接续，不靠对话流水。
  // ponytail: 这段在 system prompt 前缀里，state.md 一变就掉 cache；只在心跳时变，可接受。
  // 要更省 cache 就改成工具按需读，但那样换会话第一眼又接不上。
  {
    let releaseAnchor;
    let anchorMissing = false;
    const declareAnchor = () => {
      const prompt = ctx.get?.('systemPrompt');
      if (!prompt?.section || releaseAnchor !== undefined) {
        anchorMissing = !prompt?.section;
        return;
      }
      anchorMissing = false;
      const base = typeof prompt.getSectionOrder === 'function' ? prompt.getSectionOrder('TOOL_SUBAGENT') : undefined;
      releaseAnchor = prompt.section({
        name: 'code-studio: director anchor',
        order: Number.isFinite(base) ? base - 35 : 3065,
        text: (context) => {
          const header = context?.scope?.session?.header;
          const repoRoot = studioRootOf(header);
          if (!repoRoot) return '';
          try {
            // 锚点 = 主管自述（state.md） + 现场快照（live.json）。换会话第一眼就接得上。
            return [roleStateSectionText(repoRoot, 'director'), liveSummaryText(readLiveSync(repoRoot))]
              .filter(Boolean)
              .join('\n\n');
          } catch {
            return '';
          }
        },
      });
    };
    declareAnchor();
    if (typeof ctx.inject === 'function' && anchorMissing) {
      ctx.inject(['systemPrompt'], () => {
        if (anchorMissing) declareAnchor();
      });
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        if (typeof releaseAnchor === 'function') releaseAnchor();
        releaseAnchor = undefined;
      }, 'code-studio: director anchor');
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
        name: 'code-studio: copy discipline',
        order: Number.isFinite(base) ? base - 45 : 3055,
        text: [
          '## 副本纪律（code-studio）',
          '- 一单一副本：每条 issue 备单时都会开一份独立副本（git worktree：`.coordinate/worktrees/issue-<id>`），子会话只在副本里改。',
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
          '  ③ `VERDICT:` 行要在行首（可带 `> * _ -` 之类前缀），取全文**最后一次**出现的那行：正文里引用旧结论不会被误判，但把结论写成「结论是 PASS」这种叙述句取不到（按「没结论」拒合并）；',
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
      }, 'code-studio: copy discipline');
    }
  }
}
