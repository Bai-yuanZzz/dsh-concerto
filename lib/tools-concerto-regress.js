// lib/tools-concerto-regress.js — concerto regress / promote action 的实现（自 tools.js 纯搬家拆出）。
import { mutateLedger, upsertIssue, getIssue, loadIssues } from './concerto-store.js';
import { normalizeIssueId } from './concerto-dispatch.js';
import { mintLocalId } from './remote-store.js';
import { readKnowledge, promotionExclusion, PROMOTION_ACTIVE_STATES } from './concerto-knowledge.js';
import { withWriteLock, writeStore, knowledgeContentHash } from './concerto-knowledge-store.js';
import { promotionScopeFor } from './concerto-gate-provenance.js';
import { discoverRepos } from './concerto-repo.js';
import { basename, resolve as resolvePath } from 'node:path';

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

function normalizeHint(r) {
  return String(r ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 按条目 repos 在工作区里定位仓库根；定位不到/有歧义 → UNSUPPORTED_SCOPE（#323，fail-closed）。 */
function locateRepoRoots(item, dir) {
  const rawHints = (Array.isArray(item.repos) ? item.repos : []).map((r) => String(r ?? '').trim()).filter(Boolean);
  if (!rawHints.length) return { ok: false, reason: '知识条目没有 repos，定位不到仓库' };
  const repos = discoverRepos(dir, { depth: 4 });
  const remotesOf = (r) => [...new Set([
    r.remotes?.origin, r.remotes?.upstream, ...(r.remotes?.all ?? []),
  ].filter(Boolean).map(normalizeHint))];
  const find = (rawHint) => {
    const h = normalizeHint(rawHint);
    // 1) 路径：原样或相对工作区解析后精确命中仓库根。
    const pathHits = repos.filter((r) => normalizeHint(r.dir) === h || normalizeHint(r.dir) === normalizeHint(resolvePath(dir, rawHint)));
    if (pathHits.length === 1) return { repo: pathHits[0] };
    if (pathHits.length > 1) return { reason: `仓库 ${rawHint} 命中多个路径` };
    const tail = h.includes('/') ? h.slice(h.lastIndexOf('/') + 1) : '';
    // 2) owner/repo：只认真实 remote slug。
    if (h.includes('/')) {
      const remoteHits = repos.filter((r) => remotesOf(r).includes(h));
      if (remoteHits.length === 1) return { repo: remoteHits[0] };
      if (remoteHits.length > 1) return { reason: `仓库 ${rawHint} 的 slug 命中多个仓库` };
      // #323 审校：remote 读取失败 ≠ 没有 remote。读失败时无法证明不存在匹配，fail-closed，绝不走目录名兜底。
      const unreadable = repos.filter((r) => r.remotesError);
      if (unreadable.length) {
        return { reason: `仓库 ${rawHint} 的 remote 无法核对（${unreadable.map((r) => `${r.name}:${r.remotesError}`).join('、')}）` };
      }
      // slug 形态只认真实 remote 精确匹配：没有 remote 或 remote 不等都不能按目录名兜底（fail-closed）。
      return { reason: `仓库 ${rawHint} 的 remote slug 在仓库里找不到（不按目录名兜底）` };
    }
    // 3) 非 slug 形态（无 /）才允许按目录名唯一兜底。
    const names = new Set([h, tail].filter(Boolean));
    const nameHits = repos.filter((r) => {
      const own = [r.name, basename(r.dir)].filter(Boolean).map(normalizeHint);
      return own.some((n) => names.has(n));
    });
    if (nameHits.length === 1) return { repo: nameHits[0] };
    if (nameHits.length > 1) return { reason: `仓库 ${rawHint} 按名称命中多个仓库（${nameHits.map((r) => r.name).join('、')}），无法唯一确定` };
    return { reason: null };
  };
  const found = new Map();
  const missing = [];
  const problems = [];
  for (const raw of rawHints) {
    const hit = find(raw);
    if (hit.repo) found.set(normalizeHint(raw), hit.repo.dir);
    else if (hit.reason) problems.push(hit.reason);
    else missing.push(raw);
  }
  if (problems.length) return { ok: false, reason: problems.join('；') };
  if (missing.length) return { ok: false, reason: `仓库 ${missing.join('、')} 在工作区定位不到` };
  return { ok: true, roots: [...new Set(found.values())] };
}

function promoteBody(item, scope = []) {
  const sources = (item.source ?? []).filter((s) => s.issue).map((s) => `#${s.issue}`).join('、') || '无（手记）';
  const scopeSet = new Set(Array.isArray(scope) ? scope : []);
  const hasTest = scopeSet.has('test/**');
  const hasChangelog = scopeSet.has('changelog.d/**');
  const hasSelfCheck = scopeSet.has('scripts/self-check-constraints.mjs');
  const defLine = scopeSet.has('lib/constraint-defs.js')
    ? '1. 判据类型：diff / hook / pure-test 三选一，在 `lib/constraint-defs.js` 汇总登记，本体按职责放 `lib/constraint-defs-*.js`（判据 id + negativeFixture/positiveFixture）。'
    : '1. 判据类型：diff / hook / pure-test 三选一，在 `lib/constraint-defs-*.js` 里定义（判据 id + negativeFixture/positiveFixture）。';
  const testLine = hasTest
    ? '2. 负例/正例夹具：negativeFixture / positiveFixture 放事故样本（负例必须让新判据真红，正例必须整次 PASS）；回归测试加在 `test/**`（如 `test/constraint-defs.test.mjs`）。'
    : '2. 负例/正例夹具：negativeFixture / positiveFixture 直接写进判据定义（负例必须让新判据真红，正例必须整次 PASS）；本单写域未含测试目录。';
  const changelogLine = hasChangelog
    ? '3. 写域：见本单 write_scope；changelog 只写 `changelog.d/` 碎片，不直改 CHANGELOG.md（不在写域）。'
    : '3. 写域：见本单 write_scope；changelog 按仓库现有约定，不直改 CHANGELOG.md。';
  const acceptParts = [
    hasTest ? 'node --import ./test/helpers/coordinate-home.mjs --test test/' : '',
    hasSelfCheck ? 'node scripts/self-check-constraints.mjs' : '',
  ].filter(Boolean);
  const acceptLine = `4. 验收命令：${acceptParts.length ? `${acceptParts.join(' 与 ')} ` : ''}全绿；若判据是 WARN 且需要硬拦，写明升级理由由审校确认。`;
  return [
    `原教训（${item.id}）：${item.rule}`,
    item.detail ? `详情：${item.detail}` : '',
    `@nongate:（为什么机器判不了）：${item.nongate || (item.gate ? `原判据 @gate:${item.gate}，重开升格请重新写明机器判不了的原因` : '待补')}`,
    `复发来源 issue：${sources}`,
    '',
    '## 怎么做',
    '',
    defLine,
    testLine,
    changelogLine,
    acceptLine,
    '5. 完成报告写明本单新增/修改并在判据定义里登记的判据 id（形如 `@gate:<id>`，多条并列）作为线索；合并钩子只认本单合并提交新增/修改过的判据，再用可信规则根重放负例+正例，只有验证通过的才回填 promotion.gateIds；未产出/未通过的记录原因并退回候选。',
  ].filter(Boolean).join('\n');
}

// promote：把复发 ≥2 的 nongate 经验铸成 READY 升格单。只成单不改 DEFS —— 改判据必须人过审校。
export async function promoteAction({ args, dir }) {
  const kid = String(args.knowledge ?? '').trim().replace(/^#/, '');
  if (!kid) return { report: 'promote 需要 knowledge（条目 id）。' };
  return withWriteLock(dir, async () => {
    const store = await readKnowledge(dir);
    const item = store.items.find((c) => c.id === kid);
    if (!item) {
      return { ok: false, code: 'NOT_CANDIDATE', report: `NOT_CANDIDATE：${kid} 不是升格候选（没有这条知识）。候选见 code_memory action=knowledge 的「升格候选」段。` };
    }
    // #323 审校：--force 是同一准入判定的例外——整条绕开幂等与候选白名单，只保留存在性/仓库定位校验。
    if (!args.force) {
      const state = String(item.promotion?.state ?? '').trim();
      if (PROMOTION_ACTIVE_STATES.includes(state)) {
        const issueId = String(item.promotion?.issueId ?? '');
        const storedHash = String(item.promotion?.contentHash ?? '').trim();
        const currentHash = knowledgeContentHash(item);
        // 幂等键 = knowledgeId + contentHash（设计 §3.5）：内容已变不是同一请求，不能静默当幂等；
        // 旧数据 contentHash 为空无从判断，按同请求幂等处理。
        const hashChanged = Boolean(storedHash) && storedHash !== currentHash;
        const hashNote = !storedHash
          ? '（旧数据未记 contentHash，按同请求幂等处理）'
          : (hashChanged
            ? `（条目内容已变：开单时 contentHash=${storedHash}，当前=${currentHash}，不是同一幂等请求；不新建第二张单）`
            : '');
        return {
          ok: false, code: 'ALREADY_PROMOTED',
          data: {
            code: 'ALREADY_PROMOTED', id: issueId, issueId, knowledge: item.id,
            contentHash: storedHash, currentContentHash: currentHash, hashChanged,
          },
          report: `ALREADY_PROMOTED：${item.id} 已关联升格单 #${issueId || '?'}（state=${state}）。${hashNote}改判据请接原单；确需重开加 force=true。`,
        };
      }
      const reason = promotionExclusion(item);
      if (reason) {
        return { ok: false, code: 'NOT_CANDIDATE', report: `NOT_CANDIDATE：${kid} 不是升格候选（${reason}）。候选见 code_memory action=knowledge 的「升格候选」段。` };
      }
    }
    const located = locateRepoRoots(item, dir);
    if (!located.ok) {
      return { ok: false, code: 'UNSUPPORTED_SCOPE', report: `UNSUPPORTED_SCOPE：${item.id} 的写域无法按 repos 定位（${located.reason}）。` };
    }
    if (located.roots.length !== 1) {
      return {
        ok: false, code: 'UNSUPPORTED_SCOPE',
        report: `UNSUPPORTED_SCOPE：${item.id} 的 repos 命中 ${located.roots.length} 个仓库（${located.roots.join('、')}），无法确定唯一目标仓库；请把 repos 写精确到具体仓库路径/slug 后重试（不落主工作区根台账）。`,
      };
    }
    // 幂等补偿（#323 审校）：上一次 upsertIssue 建单成功但 promotion 写回失败时，
    // 条目上还没有 promotion；重试先按任务书里的原教训标记复用已建的非终态单，不重复开单。
    if (!args.force) {
      const marker = `原教训（${item.id}）：`;
      const orphan = (await loadIssues(dir)).issues.find((row) => {
        const st = String(row?.status ?? '').trim().toUpperCase();
        return st !== 'DONE' && st !== 'FAILED'
          && String(row?.title ?? '').startsWith('【升格】')
          && String(row?.body ?? '').includes(marker);
      });
      if (orphan) {
        const promotion = {
          state: 'opened', issueId: String(orphan.id), at: new Date().toISOString(), gateIds: [], contentHash: knowledgeContentHash(item),
        };
        item.promotion = promotion;
        try {
          await writeStore(dir, store);
        } catch (error) {
          return {
            ok: false, code: 'PROMOTION_WRITE_FAILED', data: { id: String(orphan.id), knowledge: item.id },
            report: `升格单 #${orphan.id} 已存在，但知识条目 promotion 写回失败：${error?.message ?? error}。请人工修正条目状态。`,
          };
        }
        return {
          ok: true,
          data: { id: String(orphan.id), knowledge: item.id, promotion, reused: true },
          report: `升格单 #${orphan.id} 上次已开好但 promotion 未写回，已复用并补写（不重复开单）：${orphan.title}\n下一步：code_op {op:"submit", id:"${orphan.id}", work:"${dir}"}`,
        };
      }
    }
    // #327：升格写域按目标仓库实际布局派生（不写死 lib/test/docs）；布局不匹配 fail-closed。
    const scopeRes = promotionScopeFor(located.roots[0]);
    if (!scopeRes.ok) {
      return { ok: false, code: 'UNSUPPORTED_SCOPE', report: `UNSUPPORTED_SCOPE：${item.id} 的写域无法按目标仓库实际布局派生（${scopeRes.reason}）。` };
    }
    const scope = [...scopeRes.scope];
    // #327：force 重开已 promoted 条目时保持状态一致——条目退回 active、旧判据降回 @nongate、
    // 旧 gateIds 保留进新 promotion（合并时与验证通过的合并，不丢历史产出）。
    const wasPromoted = item.status === 'promoted' || item.promotion?.state === 'promoted';
    const reopenGateIds = [];
    if (args.force && wasPromoted) {
      for (const g of (Array.isArray(item.promotion?.gateIds) ? item.promotion.gateIds : [])) {
        const id = String(g ?? '').trim();
        if (id && !reopenGateIds.includes(id)) reopenGateIds.push(id);
      }
      if (item.gate && !reopenGateIds.includes(String(item.gate))) reopenGateIds.push(String(item.gate));
      if (!String(item.nongate ?? '').trim()) {
        item.nongate = item.gate
          ? `原判据 @gate:${item.gate}，force 重开待重新验证`
          : 'force 重开待重新写明机器判不了的原因';
      }
      item.status = 'active';
      delete item.gate;
      delete item.hardening;
      delete item.lastVerifiedAt;
    }
    const ruleHead = String(item.rule ?? '').trim().slice(0, 60) || item.id;
    const extra = String(args.title ?? '').trim();
    const title = `【升格】${ruleHead}${extra ? `：${extra}` : ''}`;
    const body = promoteBody(item, scope);
    const folders = [...new Set(scope.map((s) => s.replace(/\/\*\*$/, '').split('/')[0]).filter(Boolean))];
    // #160：seq 铸号必须在锁内做（先落盘新 seq，upsertIssue 才不会用旧 seq 覆盖）。
    let newId;
    await mutateLedger(dir, (data) => { newId = mintLocalId(data); return newId; });
    const patch = { id: newId, title, body, status: 'READY', folders, write_scope: scope };
    if (resolvePath(located.roots[0]) !== resolvePath(dir) && basename(located.roots[0])) {
      patch.repo = basename(located.roots[0]);
    }
    patch.tags = [...new Set(['升格', ...(Array.isArray(item.tags) ? item.tags : [])])].slice(0, 5);
    await upsertIssue(dir, patch);
    const promotion = {
      state: 'opened', issueId: String(newId), at: new Date().toISOString(), gateIds: reopenGateIds, contentHash: knowledgeContentHash(item),
    };
    item.promotion = promotion;
    try {
      await writeStore(dir, store);
    } catch (error) {
      return {
        ok: false, code: 'PROMOTION_WRITE_FAILED', data: { id: newId, knowledge: item.id },
        report: `升格单 #${newId} 已开，但知识条目 promotion 写回失败：${error?.message ?? error}。重跑 promote 会复用这张单并补写 promotion。`,
      };
    }
    return {
      ok: true,
      data: { id: newId, knowledge: item.id, promotion },
      report: `已开升格单 #${newId}：${title}\n下一步：code_op {op:"submit", id:"${newId}", work:"${dir}"}`,
    };
  });
}
