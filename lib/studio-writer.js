// lib/studio-writer.js — 副本写者位（一单一副本）的**唯一领取点**。
//
// 为什么要有它（#182）：`set childId` 那条人工入口有「一个副本只有一个写者」的判定
// （#164/#169），而插件自己起会话的路径（`dispatch`、审校 FAIL 自动打回）不经过它 ——
// 先起会话、起完才写台账 `childId`。于是「写者唯一」只对人工入口成立：2026-12-09 实测
// 同一个副本上同时有两个写者（`w176fix` + 插件自动起的 `agent:93`），各自改同一批文件，
// 靠其中一个自觉停手才没交叉覆盖。判定散在入口里就一定会漏，所以收拢成这一个函数：
//
//   人工 dispatch / 自动重派 / 手工 subagent + set childId —— 三条入口都调它，
//   领不到就拒并回执（点名当前 owner），**不许先起会话再登记**。
//
// 它不做新的一致性表：owner 就是台账的 `childId` + 会话标记（`marks`），判活只走
// `classify()`（唯一入口，见 session-classify.js）。真正的落盘点仍然只有一处：
// `bindExisting`（建/复用副本 → 写 childId + rebind 同一笔 → 登记会话标记）。

import { normalizeIssueId } from './studio-ids.js';
import { getIssue, upsertIssue } from './studio-store.js';
import { isTombstoned, appendSettledTombstone, markOf, unmarkChild } from './session-roles.js';
import { bindExisting } from './studio-dispatch-bind.js';
import { decideReuse, REUSE_STATES } from './studio-dispatch-decide.js';
import { classify, logClassify } from './session-classify.js';

/**
 * 领取某条 issue 的副本写者位。
 *
 * 原子流程：判并存（fresh 读台账，不复用调用方的旧快照 → 这正是竞态的入口）→
 * 写台账 `childId`（+ 换绑留痕 `rebind`，同一笔落盘）→ 登记会话标记 → 撤销老会话登记。
 *
 * @param {object} opts
 * @param {string} opts.repoDir       台账所在仓库目录
 * @param {string} [opts.repoIdentity] 会话登记用的仓库根（多仓工作区里是子仓目录，见 #150）
 * @param {string} opts.issueId
 * @param {string} opts.sessionId     要领位的会话（新会话 / 已起好的手工子会话）
 * @param {string} [opts.label]
 * @param {string} [opts.parentId]
 * @param {boolean} [opts.force]      true = 老会话还活着也强制换绑（台账记 rebind.forced）
 * @param {string} [opts.operator]    强制接管的人（#174 问责三要素之一）：进台账 rebind.operator
 * @param {Function} [opts.runCommand]
 * @param {object} [opts.executor]    判活用（`classify` 的第一个参数）；没有就判成 unknown
 * @param {string} [opts.root]        判活证据落点（一般就是 repoDir）
 * @param {string} [opts.sid]         调用方会话（证据日志用）
 * @returns {Promise<{ok:true, owner:string, previous:string, worktree?:string, reused?:boolean,
 *   issue?:object, status?:string, statusKept?:string,
 *   rebind?:object, unmarkNote?:string, tombstoneNote?:string, registration?:'incomplete'|'unverified', registrationError?:string}
 *   | {ok:false, code:string, owner?:string, reason?:string}>}
 *   失败码：CHILD_CONFLICT（老写者还活着）/ CHILD_RESUMABLE（#224：老会话没在跑但没结算，该续跑而不是换绑）/
 *   CHILD_LIVENESS_UNKNOWN（判不出死活，保守拒）/
 *   CHILD_TOMBSTONED（老会话有结算墓碑）/ NO_ISSUE / 以及 `bindExisting` 原样透传的码。
 *   判词由 `decideReuse`（#174 唯一判据）给，这里只负责照它做，不另写一套措辞。
 */
export async function claimWriter({
  repoDir, repoIdentity = '', issueId, sessionId, label, parentId = '',
  force = false, operator = '', reason = '', runCommand = null, executor = null, root = '', sid = '',
  deferFinalize = false, provenance = '',
} = {}) {
  const id = normalizeIssueId(issueId);
  if (!id) return { ok: false, code: 'NO_ISSUE_ID', reason: 'issue.id 不能为空。' };
  const given = String(sessionId ?? '').trim();
  if (!given) return { ok: false, code: 'NO_SESSION_ID', reason: 'sessionId 不能为空。' };
  // #182 C：**只比较，不归一**。登记表（marks）的键与台账 childId 本来就是同一个键空间里的字符串，
  // 直接比就够；两边写法不同又证明不了是同一个会话时，如实当「另一个人」—— 猜一次就可能把别人的
  // 登记当成自己的抹掉（现场事故：活着的写者被强制换绑、进了不可逆的 settled 日志）。
  const childId = given;
  const dir = String(repoDir ?? '').trim();
  if (!dir) return { ok: false, code: 'NO_REPO_DIR', reason: 'repoDir 不能为空。' };

  // fresh 读：调用方手里的 issue 行可能是几毫秒前的快照，而写者位是「此刻」的事实。
  // #182 的自动重派就是拿旧快照判成 create，然后起会话、再覆盖 childId。
  const issue = await getIssue(dir, id).catch(() => null);
  if (!issue) return { ok: false, code: 'NO_ISSUE', reason: `台账里没有 issue #${id}。` };

  const previous = String(issue.childId ?? '').trim();
  const previousMark = previous ? (markOf(previous) ?? null) : null;
  // 判「换绑还是同一会话」只比字符串（C 的顺序：比较 → 才落盘）。写法不同 = 换了人，不猜。
  const sameIdentity = Boolean(previous) && previous === given;
  // 领取不是一次写：台账 childId/status、新会话的登记、以及换绑时老会话的登记与墓碑，都会被它动。
  // 起会话可能失败 —— 所以先留快照，回头按它整体还原。
  // 墓碑只增不减（session-roles.js 没有删除接口），所以「还原」不能靠事后删墓碑：
  // 老会话的登记与墓碑一律推迟到会话真建出来之后再动（finalize），失败时它们从没被碰过。
  const before = {
    previous,
    hasStatus: issue.status !== undefined && issue.status !== null,
    status: issue.status,
  };
  let rebind = null;
  let forceBind = force === true;
  if (previous && sameIdentity) {
    // 同一会话，未变更：不换绑、不落墓碑、也不判活（判活是给「换人」用的）。
    forceBind = true;
  } else if (previous && previous !== childId && !forceBind) {
    // 老会话的父会话从它自己的登记里取（#169）：拿调用方的父会话去翻目录，老会话在别处起时永远找不到。
    // #191（lead 拍板 ③，三审陷阱 2）：typed 登记的 parentId 是调用方敲进来的，**不是**E2 证据 ——
    // 一个名字只要写上一个真父会话 id，就能借它的目录扫出 E2、骗出「已判死 → 自动换绑」。
    // 所以 typed 一律不借 parentId（E2 缺口 → UNKNOWN → 必须人工 rebind=true）。
    const typedMark = previousMark?.provenance === 'typed';
    const liveParent = typedMark ? undefined : String(previousMark?.parentId ?? '').trim() || undefined;
    const classified = await classify(executor, previous, {
      parentId: liveParent,
      root: String(root ?? '').trim() || dir,
      sid,
      layer: executor?.kind === 'cli' ? 'cli-live' : 'dsh-runset',
      typed: typedMark,
    });
    logClassify(String(root ?? '').trim() || dir, classified.evidence);
    // #174：判活判词只由 decideReuse 给（LIVE 复用 / RESUMABLE 续跑 / DEAD 换绑 / UNKNOWN 与墓碑拒），
    // 拒绝理由里带「缺 E1 / 缺 E2」这类可操作的证据缺口，入口不另写措辞（#186 的洞口就在这）。
    let inputs = null;
    try { inputs = JSON.parse(classified.evidence?.inputs ?? '{}'); } catch { inputs = null; }
    let reuse = decideReuse({
      verdict: classified.verdict, tombstoned: isTombstoned(previous), oldChildId: previous, inputs,
    });
    // #244：老会话**没有登记**时，UNKNOWN 是永久结论而不是「等证据」—— E2（parentId）只从登记里取，
    // 登记不在，`classify` 连父会话目录都翻不了，没有任何后续动作能把「缺 E2」补成「已判死」。
    // 一个永远补不上的拒绝不是保守，是死锁：今天的出口只剩 `set childId=''` 清台账（把 marks 那条
    // 登记留成半残）或人工 `rebind=true`（还得先知道有这个开关）。
    // 判据：写者 = 台账指针 ∧ 该键有登记。登记不在 ⇒ 这份指针不指向任何写者，按无写者重新领取。
    // 旧会话仍可能在跑，所以照常走换绑下线（finalize 撤登记 + 落墓碑；闸对墓碑一律拒写），
    // 台账记 `rebind.orphan` 说明这次换绑没有死亡证据。不放松的两条：E1（`agents.get` 命中还活着）
    // 不依赖登记，仍由上面 `reuse.action === 'reuse'` 的 CHILD_CONFLICT 拦住；墓碑命中的键照旧
    // CHILD_TOMBSTONED（墓碑是身份退休的唯一权威，#182 审校）。
    if (reuse.action !== 'rebind' && reuse.code === 'CHILD_LIVENESS_UNKNOWN'
      && !previousMark && !isTombstoned(previous)) {
      reuse = {
        action: 'rebind',
        state: REUSE_STATES.DEAD,
        orphan: true,
        reason: `老会话 ${previous} 没有会话登记（结算/换绑时已撤销，或从未登记）：判活缺的是 E2`
          + '（parentId 只从登记里取），这条证据不会再有；台账 childId 只是「上次派给谁」的历史指针，'
          + '登记不在就不指向任何写者，按无写者重新领取（旧会话若真在跑，下面的墓碑会挡住它继续写）。',
      };
    }
    if (reuse.action === 'reuse') {
      // #224：RESUMABLE 也是 reuse（没在跑但没结算）—— 两种都不许换绑，但话不一样：
      // LIVE 是「老写者还活着」（并发写者），RESUMABLE 是「老会话可续跑，别换人扔掉它」。
      const resumable = reuse.state === REUSE_STATES.RESUMABLE;
      return {
        ok: false,
        code: resumable ? 'CHILD_RESUMABLE' : 'CHILD_CONFLICT',
        owner: previous,
        reason: reuse.reason,
      };
    }
    if (reuse.action !== 'rebind') {
      return { ok: false, code: reuse.code ?? 'CHILD_LIVENESS_UNKNOWN', owner: previous, reason: reuse.reason };
    }
    rebind = {
      from: previous, to: childId, at: new Date().toISOString(),
      operator: reuse.orphan ? 'auto:orphan' : 'auto:dead',
      reason: reuse.reason,
      ...(reuse.orphan ? { orphan: true } : {}),
    };
    forceBind = true;
  } else if (previous && previous !== childId && forceBind) {
    // #182 D：强制换绑也必须留下问责链。标签（operator）回答「谁」，理由（reason）回答「凭什么」——
    // 自动路径（`CHILD_LIVENESS_UNKNOWN → force:true`）没有人在场，理由就是唯一证据，缺了它
    // 台账上只剩一句「有人强换过」，事后既判不出该不该换，也找不到谁下的手。
    rebind = {
      from: previous, to: childId, at: new Date().toISOString(), forced: true,
      operator: String(operator ?? '').trim() || 'unknown',
      reason: String(reason ?? '').trim() || '未给出换绑理由',
    };
  }

  let bound;
  try {
    bound = await bindExisting({
      repoDir: dir, repoIdentity: String(repoIdentity ?? '').trim() || dir, issueId: id, sessionId: childId,
      label: String(label ?? '').trim() || `issue:${id}`, parentId,
      force: forceBind, rebind: rebind ?? undefined, runCommand, provenance,
    });
  } catch (error) {
    // 台账写不动（锁超时 / 盘坏）= 领不到位，不是「领到了但没记上」：调用方据此**不起会话**，
    // 于是也就不存在「会话建出来了、台账里没有它」的孤儿（#154 的那条路在领取之前就断了）。
    return {
      ok: false, code: error?.code === 'LEDGER_LOCK_TIMEOUT' ? 'LEDGER_FAILED' : (error?.code || 'BIND_FAILED'),
      owner: previous,
      reason: `写者位没领到（${error?.code || error?.message || error}）：${error?.message ?? ''}`,
    };
  }
  if (!bound.ok) return { ok: false, code: bound.code ?? 'BIND_FAILED', owner: previous, reason: bound.reason };

  // 领取里唯一不可逆的一段：撤销老会话登记 + 落墓碑。会话真建出来之前不许动它 —— 否则起会话失败时
  // 已经落了的墓碑会把这张单永久钉死（下次领取判活命中墓碑 → 拒），而墓碑没有删除接口。
  let unmarkNote = '';
  let tombstoneNote = '';
  let finalized = false;
  const finalize = async () => {
    if (finalized) return { unmarkNote, tombstoneNote };
    finalized = true;
    if (!rebind) return { unmarkNote, tombstoneNote };
    // 撤销老会话的登记：会话标记就是副本白名单，不撤 = 老会话被唤醒后还能写同一份副本。
    // 归属判不出（unmarkChild 抛）就如实带回，不静默吞 —— 由调用方写进回执。
    const removed = [];
    const unmarkProblems = [];
    try {
      if (unmarkChild(previous, { issue: id, repo: repoIdentity || dir, worktree: issue.worktree })) removed.push(previous);
    } catch (error) {
      unmarkProblems.push(`${previous}（${error?.code ?? error?.message ?? error}）`);
    }
    unmarkNote = unmarkProblems.length
      ? `老会话 ${previous} 的登记没撤销（${unmarkProblems.join('；')}；需人工 \`code_op unmark id=${id}\`；`
        + '老写者已被 settled 墓碑挡住（墓碑优先于登记），残留登记只是台账脏数据，清掉即可，不影响新写者）'
      : (removed.length ? `已撤销老会话 ${previous} 的登记` : `老会话 ${previous} 没有可撤销的登记`);
    // 问责三要素之一（#169）：换过人的老 childId 必须留墓碑 —— 注销失败、或它后来又冒出来，
    // 都靠这条墓碑挡住复用（墓碑命中一律拒，不看三态）。写不进去不许静默：带回给回执点名。
    // 已经墓碑过的键不再写第二条：墓碑只增不减，一次换绑只该多一条 settled 记录（#182 第 11 条）。
    try {
      if (isTombstoned(rebind.from)) {
        tombstoneNote = `；旧会话 ${rebind.from} 此前已有墓碑，不重复落`;
      } else {
        appendSettledTombstone(rebind.from, { issue: id, forced: !!rebind.forced });
        tombstoneNote = `；旧会话 ${rebind.from} 已落墓碑${rebind.forced ? '（forced）' : ''}`;
      }
    } catch (error) {
      tombstoneNote = `；**旧会话 ${rebind.from} 的墓碑没写成**（${error?.code ?? error}）：它若再冒出来仍可能被复用，`
        + '请人工补一条 settled 记录';
    }
    return { unmarkNote, tombstoneNote };
  };
  // 起会话失败（没带回 id）时把这次领取整体退回：撤新会话登记 + 把台账 childId / status / 换绑留痕
  // 写回快照。只在 deferFinalize 下调用 —— 此时老会话的登记与墓碑还没被动过，无需也无法「还原」。
  const rollback = async () => {
    if (finalized) return ['领取已经收尾（老会话登记与墓碑已落），不能装作整体退回'];
    const problems = [];
    if (previous !== childId) {
      try {
        unmarkChild(childId, { issue: id, repo: repoIdentity || dir });
      } catch (error) {
        problems.push(`新会话 ${childId} 的登记没撤销（${error?.code ?? error?.message ?? error}）`);
      }
    }
    try {
      const patch = { id, childId: before.previous };
      if (before.hasStatus && !bound.statusKept) patch.status = before.status;
      if (rebind) patch.rebind = null;
      // #191：退回的是「方才台账里那个值」，不是新身份 —— 老写者的登记可能早被 TTL 清掉或 #191 之前
      // 就没登记过。走入口闸的 rollback 来源放行（来源之外还要求值等于 `prev.rebind.from`，
      // 台账留痕 childIdRestored）；否则整笔回滚不落盘，台账停在没建出来的新 childId + RUNNING。
      const saved = await upsertIssue(dir, patch, { origin: 'rollback' });
      if (saved && saved.ok === false) problems.push(`台账没还原（${saved.code ?? '写入失败'}）`);
    } catch (error) {
      problems.push(`台账没还原（${error?.message ?? error}）`);
    }
    return problems;
  };
  if (!deferFinalize) await finalize();
  return {
    ok: true, owner: childId, previous, worktree: bound.worktree, reused: bound.reused,
    ...(bound.issue ? { issue: bound.issue } : {}),
    // #178：登记即置 RUNNING（bindExisting 里落的），状态如实透传，回执才能报「RUNNING / 被守卫保住」。
    ...(bound.status ? { status: bound.status } : {}),
    ...(bound.statusKept ? { statusKept: bound.statusKept } : {}),
    ...(rebind ? { rebind } : {}),
    ...(unmarkNote ? { unmarkNote } : {}),
    ...(tombstoneNote ? { tombstoneNote } : {}),
    ...(bound.registration ? {
      registration: bound.registration,
      ...(bound.registrationError ? { registrationError: bound.registrationError } : {}),
    } : {}),
    ...(deferFinalize ? { finalize, rollback } : {}),
  };
}
