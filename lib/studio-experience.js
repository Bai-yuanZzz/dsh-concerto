/**
 * dsh-agent-team-autonomy / studio-experience —— 从报告正文抽取 `- [经验]` 行。
 *
 * 采集三时机（实现者交付 / reviewer 审查 / 主管复盘）的报告格式相同：
 *   `- [经验] 一句话规则（怎么发现的） #tag #tag @gate:<判据id>`
 * 规则不是叙述；行尾 `#tag` 手写覆盖派生，`folders` 末段路径名派生兜底。
 *
 * 归宿后缀（#72）：`@gate:<判据id>` = 这条教训已经有机器闸能挡住；`@nongate:<理由>` = 机器判不了，
 * 只进文字规则。两者互斥，都不写 = 无归宿（存量 98 条都是这一类，只计数不报错）。
 *
 * 接线三处（同一份 harvestAndStore）：lib/studio-dispatch.js 的 settleIssue（实现者交付）、
 * lib/index.js 的 reviewer 结算分支（审校）、lib/tools.js 的 `set report=`（主管复盘）。
 */
import { createHash } from 'node:crypto';
import { addKnowledge, blameFromSignal, BLAME_IMPLIED_BY_ROLE } from './studio-knowledge.js';
import { addRule } from './studio-rules.js';
import { appendOpenItem } from './open-items-store.js';
import { resolveMemoryRootDir } from './studio-memory-events.js';

/**
 * 任务书里的硬要求行。知识库的唯一生产者 —— 不写这句，注入永远是空的（闭环的缺口）。
 * 派单（studio-dispatch）与备单任务书（watcher.buildIssuePrompt）共用同一句，避免两处漂移。
 */
export const EXPERIENCE_ASK = '单独一行 `- [经验] …`（一句可复用的经验，供知识库采集；没有就写「无」），'
  + '并在行尾声明归宿：`@gate:<判据id>`（已有机器闸能挡住）或 `@nongate:<为什么机器判不了>`；'
  + '知道是谁在哪个阶段犯的错时再写 `@blame:<角色>/<阶段> <证据一句话>`（角色：planner/implementer/reviewer/auditor/lead/gate，阶段：plan/implement/review/merge/dispatch/test）';

/**
 * 报告骨架（第一行是标题）。worker 与 reviewer 任务书共用，避免两处漂移 ——
 * 观感问题（先讲问题再讲怎么解决）靠这句约束，不靠模型自觉。
 */
export const REPORT_FORMAT_ASK = [
  '收尾报告按下面的结构写，第一行是标题：',
  '#<id> <标题>[ · tag]',
  '问题：为什么要做（一到两句）',
  '做法：改了哪些文件、各自改了什么（带行号）',
  '验证：跑过什么命令、结果如何（没跑写「未执行」）',
  '遗留：没做完或已知的风险（没有就写「无」）',
].join('\n');

/** 经验行：`- [经验] 正文`。 */
const EXPERIENCE_LINE = /^\s*- \[经验\]\s*(.+)$/gm;
/** 行尾连续的 `#tag`（可多个）。 */
const TRAILING_TAGS = /(?:\s+#[^\s#]+)+\s*$/;
/** 归宿后缀：`@gate:<判据id>`（id 不含空白）/ `@nongate:<理由>`（理由可含空格，须在行尾）。 */
const GATE_SUFFIX = /(?:^|\s)@gate:(\S+)\s*$/;
const NONGATE_SUFFIX = /(?:^|\s)@nongate:(\S.*)$/;
/** 归因后缀（#92）：`@blame:<角色>/<阶段> <证据一句话>`。证据必填（防甩锅），在角色/阶段之后、
 * 行内其余后缀/`#tag` 之前——剥尾部 suffix/tag 时自动收紧，剥完后证据=剩余正文。 */
const BLAME_SUFFIX = /(?:^|\s)@blame:(\S+?)\/(\S+?)(?=\s|$)/;
/** folders 的末段路径名：`web/src/pixel` → `pixel`。 */
function lastSegment(folder) {
  return String(folder ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).pop() ?? '';
}

function dedupe(tags) {
  const seen = new Set();
  const out = [];
  for (const t of tags) {
    const v = String(t ?? '').trim().replace(/^#/, '');
    if (!v) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

/**
 * 归因解析（#92 变更，严格优先级，命中即止）：
 *   1. asserted：行内写了 `@blame:role/stage <证据>`（证据必填，缺 → invalidBlame）。
 *   2. signal：结算信号查 BLAME_TABLE（blameFromSignal）。
 *   3. implied：按写入会话角色缺省（BLAME_IMPLIED_BY_ROLE）。
 *   4. unknown：上面都不中，不许猜。
 * @param {{role?:string, stage?:string, evidence?:string, source?:string}|undefined} declared
 * @param {{kind?:string, code?:string}|undefined} signal
 * @param {string} writerRole
 */
function resolveBlame(declared, signal, writerRole) {
  if (declared) {
    if (declared.role && declared.stage && declared.evidence) {
      return { blame: { role: declared.role, stage: declared.stage, evidence: declared.evidence, source: 'asserted' }, invalidBlame: '' };
    }
    const why = [declared.role && declared.stage ? '' : `角色/阶段 ${declared.role}/${declared.stage} 不完整`, declared.evidence ? '' : '缺证据'].filter(Boolean).join('；');
    return { blame: undefined, invalidBlame: `@blame:${declared.role}/${declared.stage}（${why}）` };
  }
  const fromSignal = blameFromSignal(signal);
  if (fromSignal) return { blame: fromSignal, invalidBlame: '' };
  const implied = BLAME_IMPLIED_BY_ROLE[writerRole];
  if (implied) return { blame: { role: implied[0], stage: implied[1], evidence: '', source: 'implied' }, invalidBlame: '' };
  return { blame: { role: 'unknown', stage: 'unknown', evidence: '', source: 'unknown' }, invalidBlame: '' };
}

/**
 * @param {string} text 报告正文
 * @param {{issue?:string, role?:string, repos?:string[], folders?:string[], signal?:{kind?:string, code?:string}}} [opts]
 * @returns {{items: Array<{rule:string, tags:string[], repos:string[], issue:string, role:string, blame?:object, signal?:object, invalidBlame?:string}>}}
 */
export function harvest(text, { issue, role, repos, folders, signal } = {}) {
  const derived = (Array.isArray(folders) ? folders : []).map(lastSegment).filter(Boolean);
  const repoList = dedupe(Array.isArray(repos) ? repos : []);
  const issueId = String(issue ?? '').trim();
  const roleName = String(role ?? '').trim();
  const items = [];
  for (const m of String(text ?? '').matchAll(EXPERIENCE_LINE)) {
    let body = m[1].trim();
    const written = [];
    let gate = '';
    let nongate = '';
    let declaredBlame;
    // 归宿后缀与 #tag 都在行尾，先后不定（`@gate:x #t` / `#t @gate:x`）：剥到不动为止。
    // `@blame:role/stage` 在行中，证据在其后；等尾部后缀/tag 剥完，证据=剩余正文。
    for (let i = 0; i < 4; i += 1) {
      let changed = false;
      // 行尾的裸 @tag（不在任何后缀捕获里）：拆回 tags，别让它混进证据/理由。
      const at = body.match(/(?:^|\s)@([^\s@:#]+)$/);
      if (at) { written.push(at[1]); body = body.slice(0, at.index).trim(); changed = true; }
      const g = body.match(GATE_SUFFIX);
      if (g) { gate = g[1]; body = body.slice(0, g.index).trim(); changed = true; }
      const n = body.match(NONGATE_SUFFIX);
      if (n) {
        // 后缀写在 #tag 之后时，tag 会落在 @nongate: 捕获里——别丢，拆回 tags。
        const tailTags = n[1].match(TRAILING_TAGS);
        let reason = n[1];
        if (tailTags) {
          reason = n[1].slice(0, tailTags.index).trim();
          for (const t of tailTags[0].matchAll(/#([^\s#]+)/g)) written.push(t[1]);
        }
        nongate = reason.trim();
        body = body.slice(0, n.index).trim();
        changed = true;
      }
      const bl = body.match(BLAME_SUFFIX);
      if (bl) {
        let evidence = body.slice(bl.index + bl[0].length).trim();
        // 证据后跟 #tag 时 tag 不算证据的一部分（`@blame:lead/dispatch 同时改同目录 #x`）。
        const evTail = evidence.match(TRAILING_TAGS);
        if (evTail) {
          evidence = evidence.slice(0, evTail.index).trim();
          for (const t of evTail[0].matchAll(/#([^\s#]+)/g)) written.push(t[1]);
        }
        declaredBlame = { role: bl[1], stage: bl[2], evidence };
        body = body.slice(0, bl.index).trim();
        changed = true;
      }
      const tail = body.match(TRAILING_TAGS);
      if (tail) {
        body = body.slice(0, tail.index).trim();
        for (const t of tail[0].matchAll(/#([^\s#]+)/g)) written.push(t[1]);
        changed = true;
      }
      if (!changed) break;
    }
    if (!body) continue;
    // 「没有就写「无」」的占位不算经验：存进来会变成一条永远注入的废话。
    if (/^(无|none|n\/a)[。.!]?$/i.test(body)) continue;
    // 归因（#92）：声明 > 信号查表 > 写入者角色缺省 > unknown。闭集校验在 normalizeItem。
    const { blame, invalidBlame } = resolveBlame(declaredBlame, signal, roleName);
    // 入库保留全量（证据不丢）；撑 prompt 的那 200 字上限在 renderInjection 里做。
    items.push({
      rule: body,
      tags: dedupe([...written, ...derived]).slice(0, 5),
      repos: repoList,
      issue: issueId,
      role: roleName,
      // 互斥：一行同时写了两个后缀时以 @gate 为准（声称有闸更值得被校验）。
      ...(gate ? { gate } : (nongate ? { nongate } : {})),
      ...(blame ? { blame } : {}),
      ...(invalidBlame ? { invalidBlame } : {}),
      ...(signal ? { signal } : {}),
    });
  }
  return { items };
}

/**
 * 采集 + 入库（三处接线都只调这一个）。
 *
 * harvest 只认报告里的 `- [经验]` 行，没写就不动库（宁缺毋滥）；repos/issue/role 一起带进
 * addKnowledge —— 少了它们去重判据会失真（repos 空 vs 空要按「跳过该判据」处理）。
 *
 * @param {string} root 仓库根（knowledge.json 所在处）
 * @param {{text?:string, issue?:string, role?:string, repos?:string[], folders?:string[]}} opts
 * @returns {Promise<{added:number, merged:number, rulesAdded:number, rulesRejected:object[], items:object[]}>}
 */
export async function harvestAndStore(root, { text, issue, role, repos, folders, signal } = {}) {
  // 记忆根在采集入口统一归一（#72 审校）：addKnowledge 内部会 resolveMemoryRootDir，
  // addRule 不会——同一张单的两份产物会落到不同目录。仓库是工作区子目录且自己没有
  // `.coordinate` 时，自动规则写进 <repo>/.coordinate，工作区根的注入路径永远读不到，
  // @nongate 整个功能静默空转。归一放这里而不是 addRule 内部：addRule 是通用写入口，
  // 调用方语义不同（code_op rule add 传的就是工作区根）。
  const wsRoot = resolveMemoryRootDir(root);
  const { items } = harvest(text, { issue, role, repos, folders, signal });
  const stored = [];
  let added = 0;
  let merged = 0;
  let rulesAdded = 0;
  const rulesRejected = [];
  for (const it of items) {
    const res = await addKnowledge(wsRoot, {
      rule: it.rule,
      tags: it.tags,
      repos: it.repos,
      source: { issue: it.issue, role: it.role, at: new Date().toISOString() },
      ...(it.gate ? { gate: it.gate } : (it.nongate ? { nongate: it.nongate } : {})),
      ...(it.blame ? { blame: it.blame } : {}),
      ...(it.invalidBlame ? { invalidBlame: it.invalidBlame } : {}),
      ...(it.signal ? { signal: it.signal } : {}),
    });
    if (res.merged) merged += 1; else added += 1;
    stored.push(res.item);
    // @nongate: 的教训自动落成一条文本规则（source=lesson:<issue>），额度由
    // studio-rules 的 AUTO_RULES_MAX 封顶——不然每次结算都可能白烧 token。
    // 合并命中也落规则：addRule 自己按归一化文本去重（返回 duplicate），旧存量条目
    // 第一次收到归宿时才会漏——条目被回填了 nongate，规则却不存在，注入里看不到，且无提示。
    if (it.nongate) {
      const rr = (await addRule(wsRoot, {
        text: it.rule,
        scope: 'all',
        tags: it.tags,
        createdBy: 'lesson',
        source: `lesson:${it.issue ?? ''}`,
      }));
      if (rr.ok && !rr.duplicate) rulesAdded += 1;
      // 预算满被拒（#180）：规则层说「没记住」，那就得有人看得见——三处调用点都不看返回值，
      // 只计数等于把「静默丢失」挪了个位置。知识条目已经进 knowledge.json，这里逐条开待办。
      if (rr.error === 'RULES_BUDGET_EXCEEDED') {
        const key = `rule-budget:${createHash('sha1').update(`${it.issue ?? ''}|${it.rule}`).digest('hex').slice(0, 10)}`;
        await appendOpenItem(wsRoot, {
          key,
          title: `教训没能落成规则（注入预算满）：「${String(it.rule).slice(0, 20)}」`,
          detail: `${rr.message}\n\n本条教训已进 knowledge.json（#${it.issue ?? '?'}），只是进不了系统提示词。`
            + '要让它生效：先 code_op rule remove 掉不再适用的规则（手工或自动都行），再重新跑采集。',
        });
        rulesRejected.push({ issue: it.issue ?? '', head: String(it.rule).slice(0, 20), reason: rr.budget?.reason ?? 'unknown', key });
      }
    }
  }
  return { added, merged, rulesAdded, rulesRejected, items: stored };
}

if (process.argv[1]?.endsWith('studio-experience.js')) {
  const assert = (await import('node:assert')).default;

  const report = [
    '# 报告',
    '做了什么：无关行不该被抽。',
    '- [经验] 解冲突先 --abort 再 rebased=true 重试 #git #merge',
    '  - [经验] 副本 reset 会抹未提交改动，先 commit',
    '- [经验] 正文里 # 号不是 tag 的行#tag 也要能抽',
  ].join('\n');

  const got = harvest(report, { issue: '22', role: 'worker', repos: ['lib'], folders: ['lib', 'web/src/pixel'] });

  assert.equal(got.items.length, 3);
  assert.deepEqual(got.items[0], {
    rule: '解冲突先 --abort 再 rebased=true 重试',
    tags: ['git', 'merge', 'lib', 'pixel'],
    repos: ['lib'],
    issue: '22',
    role: 'worker',
    // 归因（#92）：worker 写的缺省 implied。
    blame: { role: 'implementer', stage: 'implement', evidence: '', source: 'implied' },
  });
  assert.deepEqual(got.items[1].tags, ['lib', 'pixel']);
  assert.deepEqual(got.items[2], {
    rule: '正文里 # 号不是 tag 的行#tag 也要能抽',
    tags: ['lib', 'pixel'],
    repos: ['lib'],
    issue: '22',
    role: 'worker',
    blame: { role: 'implementer', stage: 'implement', evidence: '', source: 'implied' },
  });

  // 上限 5、去重、手写优先。
  const capped = harvest('- [经验] 规则 #a #b #c #d #e #f', { folders: ['lib'] });
  assert.deepEqual(capped.items[0].tags, ['a', 'b', 'c', 'd', 'e']);

  // 超长正文：入库保留全量（证据），撑 prompt 的上限在 renderInjection 里做。
  const long = harvest(`- [经验] ${'长'.repeat(500)} #tail`, { folders: ['lib'] });
  assert.equal(long.items[0].rule.length, 500);
  assert.ok(long.items[0].tags.includes('tail'));

  // 「无」占位不算经验。
  assert.deepEqual(harvest('- [经验] 无', { folders: ['lib'] }), { items: [] });

  // 没有经验行 → 空。
  assert.deepEqual(harvest('只有叙述，没有经验', { folders: ['lib'] }), { items: [] });

  // 采集入库：两条同义经验 → 只 1 条、第二次 merged；无 repos 的两条同义也要合并。
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'cs-exp-'));
  const line = '- [经验] 合并冲突先 abort 再 rebased=true 重试 #merge';
  const first = await harvestAndStore(root, { text: line, issue: '22', role: 'worker', repos: ['lib'], folders: ['lib'] });
  const again = await harvestAndStore(root, { text: line, issue: '23', role: 'reviewer', repos: ['lib'], folders: ['lib'] });
  assert.deepEqual([first.added, first.merged], [1, 0]);
  assert.deepEqual([again.added, again.merged], [0, 1]);
  assert.equal(again.items[0].hits, 1);

  const bare = mkdtempSync(join(tmpdir(), 'cs-exp2-'));
  await harvestAndStore(bare, { text: line, issue: '1', role: 'worker' });
  const bare2 = await harvestAndStore(bare, { text: line, issue: '2', role: 'worker' });
  assert.equal(bare2.merged, 1, 'repos 都为空时也要按 tags+词集合并');

  // 没有 [经验] 行 → 不动库。
  const quiet = await harvestAndStore(root, { text: '只是一段叙述', issue: '24', role: 'worker' });
  assert.deepEqual(quiet, { added: 0, merged: 0, rulesAdded: 0, rulesRejected: [], items: [] });

  console.log('studio-experience: demo OK');
}
