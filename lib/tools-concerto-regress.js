// lib/tools-concerto-regress.js — concerto regress / promote action 的实现（自 tools.js 纯搬家拆出）。
import { mutateLedger, upsertIssue, getIssue } from './concerto-store.js';
import { normalizeIssueId } from './concerto-dispatch.js';
import { mintLocalId } from './remote-store.js';
import { promotionCandidates, readKnowledge, recurrenceOf, PROMOTE_MIN } from './concerto-knowledge.js';

// regress：从老单一键开回归单（合进主干之后才发现的问题）。
export async function regressAction({ deps, args, dir }) {
  const { runCommand } = deps;
  // from 会拼进 git 命令串（runCommand 字符串形式走 shell），必须先过白名单。
  const from = normalizeIssueId(args.from);
  if (!from) {
    return { ok: false, code: 'BAD_ID', report: `regress 的 from 不合法：${String(args.from ?? '')}（只接受字母数字、下划线、连字符）。` };
  }
  const origin = await getIssue(dir, from);
  if (!origin) return { ok: false, code: 'NO_ISSUE', report: `NO_ISSUE：台账里没有 #${from}。` };
  // 新单号：走既有分配器（跳过 tombstone、推进 seq），别 max+1 —— 最高号被删后会复活已删号。
  // #160：seq 铸号必须在锁内做（mutateLedger 落盘新 seq，随后的 upsertIssue 才不会用旧 seq 覆盖）。
  let newId;
  await mutateLedger(dir, (data) => { newId = mintLocalId(data); return newId; });
  // merge commit：拿不到（还没合 / 提交信息不含 merge issue-<id>）就给空，别抛。
  // --grep 是正则子串匹配，必须锚定，否则 #6 会撞 #60-#69。
  // runCommand 不 reject（失败也 resolve 成 {code:null}），所以看 code 而不是 try/catch。
  let mergeCommit = '';
  const log = await runCommand(`git log --oneline --grep="^merge issue-${from}$" -1`, { cwd: dir, timeoutMs: 30000 });
  if (log?.code === 0) mergeCommit = String(log.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean)[0] ?? '';
  const base = String(origin.title ?? '').trim() || `#${from}`;
  const extra = String(args.title ?? '').trim();
  const title = `【回归】#${from} ${base}${extra ? `：${extra}` : ''}`;
  const reportText = String(origin.report ?? '').trim().slice(0, 400) || '无';
  const note = String(args.note ?? '').trim() || '待补';
  const body = [
    `来源：#${from} ${origin.title ?? ''}`.trimEnd(),
    `merge commit：${mergeCommit || `未找到（可能还没合，或提交信息不含 merge issue-${from}）`}`,
    `原单报告：${reportText}`,
    `复现：${note}`,
  ].join('\n');
  const patch = { id: newId, title, body, status: 'READY' };
  // 写域/删除声明/文件夹照抄老单：回归单改的是同一片代码，重抽一遍只会漂。
  if (Array.isArray(origin.folders) && origin.folders.length) patch.folders = origin.folders;
  if (Array.isArray(origin.write_scope) && origin.write_scope.length) patch.write_scope = origin.write_scope;
  if (Array.isArray(origin.declaredDeletes) && origin.declaredDeletes.length) patch.declaredDeletes = origin.declaredDeletes;
  // 上限 5 与 ops.js / concerto-intake.js 同口径；「回归」优先占位，否则老单满 5 时它会被截掉。
  patch.tags = [...new Set(['回归', ...(Array.isArray(origin.tags) ? origin.tags : [])])].slice(0, 5);
  await upsertIssue(dir, patch);
  return {
    ok: true,
    data: { from, id: newId, mergeCommit },
    report: `已开回归单 #${newId}：${patch.title}\n下一步：code_op {op:"submit", id:"${newId}", work:"${dir}"}`,
  };
}

// promote：把复发 ≥2 的 nongate 经验铸成 READY 升格单。只成单不改 DEFS —— 改判据必须人过审校。
export async function promoteAction({ args, dir }) {
  const kid = String(args.knowledge ?? '').trim().replace(/^#/, '');
  if (!kid) return { report: 'promote 需要 knowledge（条目 id）。' };
  const cands = await promotionCandidates(dir);
  const item = cands.find((c) => c.id === kid);
  if (!item) {
    const store = await readKnowledge(dir);
    const it = store.items.find((c) => c.id === kid);
    const reason = !it ? '没有这条知识'
      : !it.nongate ? '没有 @nongate: 归宿（已有机器闸或无归宿，不该重复升格）'
      : ['lead', 'gate', 'unknown'].includes(it.blame?.role) ? `归因是 ${it.blame.role}/${it.blame.stage}（流程/环境或没归出来）——铸成代码判据只会造出永不命中的闸，走流程闸或 rules.json`
      : `复发 ${recurrenceOf(it)} < ${PROMOTE_MIN}`;
    return { ok: false, code: 'NOT_CANDIDATE', report: `NOT_CANDIDATE：${kid} 不是升格候选（${reason}）。候选见 code_memory action=knowledge 的「升格候选」段。` };
  }
  const ruleHead = String(item.rule ?? '').trim().slice(0, 60) || item.id;
  // #160：seq 铸号必须在锁内做（与 regress 同坑：先落盘新 seq，upsertIssue 才不会用旧 seq 覆盖）。
  let newId;
  await mutateLedger(dir, (data) => { newId = mintLocalId(data); return newId; });
  const extra = String(args.title ?? '').trim();
  const title = `【升格】${ruleHead}${extra ? `：${extra}` : ''}`;
  const sources = (item.source ?? []).filter((s) => s.issue).map((s) => `#${s.issue}`).join('、') || '无（手记）';
  const body = [
    `原教训（${item.id}）：${item.rule}`,
    item.detail ? `详情：${item.detail}` : '',
    `@nongate:（为什么机器判不了）：${item.nongate}`,
    `复发来源 issue：${sources}`,
    '要求：写成一条机器判得出的判据，加进 `lib/constraint-defs.js`（本体在 `lib/constraint-defs-*.js`，按职责分文件），并补正反用例。',
  ].filter(Boolean).join('\n');
  const patch = { id: newId, title, body, status: 'READY' };
  // 写域：升格单的活是「把经验写成判据」——判据本体 + 用例 + 文档。
  // 注意 item.repos 存的是**仓库名**（如 dsh-agent-team-autonomy），不是文件夹名，
  // 拿它拼 folders/write_scope 会生成 <仓库名>/** 这种永远匹配不到文件的无效写域。
  patch.folders = ['lib', 'test', 'docs'];
  // #142：升格单要记 changelog 时只给碎片目录 —— `CHANGELOG.md` 自身会被
  // changelog-fragment-only 判 FAIL（单点追加必冲突），授权它等于印一条走不通的路标。
  // 判据本体按职责分文件（#107/#139/#142 都在新增 `constraint-defs-<topic>.js`），
  // 所以给 `constraint-defs-*.js` 而不是逐个列 —— 逐个列会让新 topic 文件落在写域外。
  patch.write_scope = ['lib/constraint-defs.js', 'lib/constraint-defs-*.js', 'lib/concerto-constraints.js', 'test/**', 'docs/**', 'changelog.d/**'];
  patch.tags = [...new Set(['升格', ...(Array.isArray(item.tags) ? item.tags : [])])].slice(0, 5);
  await upsertIssue(dir, patch);
  return {
    ok: true,
    data: { id: newId, knowledge: item.id },
    report: `已开升格单 #${newId}：${patch.title}\n下一步：code_op {op:"submit", id:"${newId}", work:"${dir}"}`,
  };
}
