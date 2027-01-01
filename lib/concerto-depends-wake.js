/**
 * #431：单与单的依赖边 + 依赖唤醒闸。
 *
 * 要消的病：`#427` 合进主干后 `#430` 没人叫醒，只能人工 `dispatch`。根因不是 watch 没开，而是**台账里没有
 * 「我在等 #427」这条机器可读的边** —— 状态语义还被人用混了（`REVIEW` 本该是「写完了等合并」，却被拿来装
 * 「还没做完、等前置」）。这里补两样东西，别的都不动：
 *
 *   1. `dependsOn: string[]` —— 一条普通字段，节点在现成的 `PARKED` 里等（**不新增 BLOCKED 状态**：
 *      `blocked` 在本仓是 closedReason / triage 档位的词，造状态会打坏 GitHub 标签同步）。
 *   2. 唤醒闸 —— 每个 tick 判一次，条件全中才把 `PARKED` 放回 `READY`。用户的要求是「加命中条件，防误判唤醒」，
 *      所以六条判据全在这里写死，任一条不满足就**不唤醒**（宁可不叫，不可乱叫）：
 *
 *      ① 自身 `PARKED`、`dependsOn` 非空、且不是审校分诊搁置（`reviewTriage.parkedReason` 非空，#326 那种）；
 *      ② 每个前置 `status==='DONE'`、`closedReason` 不是 abandoned/superseded、`mergeCommit` 非空；
 *      ③ 每个前置的 `mergeCommit` 是**目标分支的祖先**（`facts.isAncestor`，判不了按未满足 fail-closed）；
 *      ④ 同一个依赖集只唤醒一次（`wokeFor` 指纹 + 状态迁移本身幂等）。唤醒那一笔**顺带把 `dependsOn` 清空**
 *        （store 的 `applyDependsWake`）：边留着，`dispatch` 会按「有边」再压回 `PARKED`，唤醒标记被状态迁移
 *        清掉，下一 tick 又唤醒 —— 每 tick 空转。事实留在 `wokeAt`/`wokeFor`，边在唤醒那一刻消失。
 *      ⑤ 任前置 FAILED / DONE+abandoned / 不存在 / 没 `mergeCommit` → **不唤醒**，写 `waitingOn.state='blocked'`；
 *      ⑥ 每 tick 最多唤醒 `maxPerTick` 单（缺省 2），避免一次 tick 把整套新代码全放出来。
 *
 * 分层：`computeWake` / `selectWakeBatch` 是**零 I/O 纯函数**（`facts.isAncestor` 由调用方注入，好测）；
 * `runDependsWake` 是薄 I/O 层：解析目标 ref（prMode 下必须对 `origin/<default>` 判，见 #424）、
 * 跑 `git merge-base --is-ancestor`、再进 store 的锁内 CAS 落盘。
 *
 * `mergeCommit` 这个字段名是**唯一**的（`lib/concerto-dispatch-land.js`、`lib/remote-sync.js`、
 * `lib/concerto-outcome.js` 都写它）。写成 `mergeSha` 的那一版等于生产台账 100% 找不到提交号、
 * 依赖单永远不唤醒 —— 正是本模块要消的病，`test/depends-wake.test.mjs` 留了一条反证。
 *
 * 自检：node lib/concerto-depends-wake.js
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { loadIssues, loadPrMode, applyDependsWake } from './concerto-store.js';
import { defaultBaseNamesOf, reviewBaseRef, dropGitCache, writeWorktreeBase } from './concerto-worktree.js';

/** 每 tick 最多唤醒几单（防一次性放出整套代码）。 */
export const DEPENDS_MAX_PER_TICK = 2;

/** 「已结束但不是好的结束」的 closedReason：前置以这些理由关掉，等它就永远等不到。 */
const BAD_CLOSED = ['abandoned', 'superseded'];

const idOf = (value) => String(value ?? '').trim().replace(/^#/, '');

/** 依赖边归一（与 `lib/concerto-store.js` 的 `normalizeDependsOn` 同口径；此处独立一份免得纯函数被 I/O 拖下水）。 */
export function dependsOnOf(issue) {
  const list = Array.isArray(issue?.dependsOn) ? issue.dependsOn : [];
  return [...new Set(list.map(idOf).filter(Boolean))];
}

/**
 * 依赖集指纹：`sha256(sorted 'id@mergeCommit')`。
 * 记进 `issue.wokeFor`，用于「同一批前置只唤醒一次」以及事后核对「它凭哪几个提交被唤醒」。
 */
export function wokeForOf(issue, ledger) {
  const byId = new Map((ledger?.issues ?? []).map((row) => [String(row?.id ?? '').trim(), row]));
  const parts = dependsOnOf(issue).sort()
    .map((dep) => `${dep}@${String(byId.get(dep)?.mergeCommit ?? '').trim()}`);
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

/**
 * 判一单要不要唤醒（纯函数，零 I/O）。
 *
 * @param {object} issue 台账里这一行
 * @param {{issues?:Array}} ledger 整份台账
 * @param {{isAncestor?: (sha:string) => boolean|null}} facts 祖先关系（注入；null = 判不了，按未满足算）
 * @returns {{action:'wake'|'block'|'wait'|'none', why:string, blockedKind?:'failed'|'incomplete', wokeFor?:string, depsFingerprint?:string}}
 *   blockedKind 只给 live 用：`failed` = 前置真死路（等人处理），`incomplete` = 台账数据不全（不在册 / 没 mergeCommit）。
 */
export function computeWake(issue, ledger, facts = {}) {
  const deps = dependsOnOf(issue);
  const status = String(issue?.status ?? '').trim().toUpperCase();
  if (!deps.length) return { action: 'none', why: '没有依赖边' };
  if (status !== 'PARKED') return { action: 'none', why: `状态 ${status || '空'} 不是 PARKED` };
  // ① 分诊搁置（#326）借用同一个 PARKED，但它的出边只认人工恢复条件，不许被依赖闸顺手放开。
  if (String(issue?.reviewTriage?.parkedReason ?? '').trim()) {
    return { action: 'none', why: '审校分诊搁置，不归依赖唤醒管' };
  }
  const byId = new Map((ledger?.issues ?? []).map((row) => [String(row?.id ?? '').trim(), row]));
  for (const dep of deps) {
    const row = byId.get(dep);
    if (!row) return { action: 'block', blockedKind: 'incomplete', why: `前置 #${dep} 不在台账里` };
    const s = String(row.status ?? '').trim().toUpperCase();
    const closedReason = String(row.closedReason ?? '').trim();
    // ⑤ 前置死路：等下去没有意义，把「为什么」写进 waitingOn 让人看得见。
    if (s === 'FAILED') return { action: 'block', blockedKind: 'failed', why: `前置 #${dep} 已 FAILED` };
    if (s === 'DONE' && BAD_CLOSED.includes(closedReason)) {
      return { action: 'block', blockedKind: 'failed', why: `前置 #${dep} 已关闭（${closedReason}）` };
    }
    if (s !== 'DONE') return { action: 'wait', why: `前置 #${dep} 还在 ${s || '未知'}` };
    const sha = String(row.mergeCommit ?? '').trim();
    // ② DONE 但没有合并提交 = 台账脏（或写错字段名）。这种前置永远不会满足，按死路报。
    if (!sha) return { action: 'block', blockedKind: 'incomplete', why: `前置 #${dep} 是 DONE 但没有 mergeCommit` };
    // ③ 只认「真的在目标分支上」。false = 合了但主干没有（抓取过时 / 回滚），null = 判不了 —— 两种都不唤醒。
    const anc = typeof facts.isAncestor === 'function' ? facts.isAncestor(sha) : null;
    if (anc !== true) {
      return {
        action: 'wait',
        why: anc === false
          ? `前置 #${dep} 的 ${sha.slice(0, 8)} 不在目标分支上`
          : `前置 #${dep} 的祖先关系判不了`,
      };
    }
  }
  return { action: 'wake', why: '', wokeFor: wokeForOf(issue, ledger), depsFingerprint: deps.join(',') };
}

/**
 * 这一轮该动哪几单（纯函数）。wake 与 block 各自封顶 `maxPerTick`：
 * block 是「把为什么写进 waitingOn」，只在原因变了才写（否则每 tick 刷一遍盘）。
 *
 * @param {Array} issues 候选（已经筛过 PARKED+有依赖边）
 * @param {{issues?:Array}} ledger
 * @param {{isAncestor?:Function}} facts
 * @param {{maxPerTick?:number}} [opts]
 */
export function selectWakeBatch(issues, ledger, facts = {}, opts = {}) {
  const maxPerTick = Math.max(1, Number(opts.maxPerTick) || DEPENDS_MAX_PER_TICK);
  const wakes = [];
  const blocks = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    const verdict = computeWake(issue, ledger, facts);
    const row = { id: String(issue?.id ?? '').trim(), ...verdict };
    if (verdict.action === 'wake') wakes.push(row);
    else if (verdict.action === 'block' && String(issue?.waitingOn?.why ?? '').trim() !== verdict.why) blocks.push(row);
  }
  return [...wakes.slice(0, maxPerTick), ...blocks.slice(0, maxPerTick)];
}

/** 缺省 git 执行器：argv 数组直传，不过 shell（单号/分支名不该拼进命令字符串）。 */
function gitIn(dir) {
  return (args) => {
    try {
      const stdout = execFileSync('git', ['--no-optional-locks', '-C', dir, ...args], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 20000,
      });
      return { code: 0, stdout: String(stdout ?? '') };
    } catch (error) {
      const code = Number.isInteger(error?.status) ? error.status : -1;
      return { code, stdout: String(error?.stdout ?? ''), stderr: String(error?.stderr ?? error?.message ?? error) };
    }
  };
}

/**
 * 判祖先要对哪条 ref。
 *
 * 非 prMode：本地 `HEAD` 就是主干（合并落在本地）。
 * prMode：合并发生在 GitHub 侧（squash），本地 HEAD 常年落后 —— 对 HEAD 判会**系统性漏唤**（同 #424）。
 * 所以轻量 fetch 一次远端默认分支，再用 `reviewBaseRef`（全仓唯一基线来源）解析出来的 `origin/<name>`。
 * 抓不到就回落 HEAD 并在 note 里说明（宁可漏唤一次，也不能因为离线把轮询打断）。
 */
async function resolveTargetRef(dir, git, opts) {
  const explicit = String(opts?.targetRef ?? '').trim();
  if (explicit) return { ref: explicit, note: '调用方指定' };
  let prMode = false;
  try { prMode = await loadPrMode(dir) === true; } catch { prMode = false; }
  if (!prMode) return { ref: 'HEAD', note: '' };
  // 分支名可含 `$()`、反引号：进 git 参数前先过白名单（reviewBaseRef 的候选名同样受这条约束）。
  const names = defaultBaseNamesOf(dir).names.filter((n) => /^[A-Za-z0-9._/-]+$/.test(n));
  for (const name of names) {
    const got = git(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${name}:refs/remotes/origin/${name}`]);
    if (got.code !== 0) continue;
    // 抓完把 ref 解析缓存清掉：否则拿上一轮「origin/xxx 不存在」的缓存去判祖先。
    try { dropGitCache(dir); } catch { /* 缓存清理失败不挡唤醒 */ }
    const resolved = reviewBaseRef(dir);
    const ref = resolved?.ok && String(resolved.ref).startsWith('origin/') ? String(resolved.ref) : '';
    if (ref === `origin/${name}`) return { ref, note: `prMode：对 ${ref} 判祖先（本地 HEAD 可能落后）` };
  }
  return { ref: 'HEAD', note: 'prMode 但抓不到远端默认分支，回落本地 HEAD（可能漏唤）' };
}

/**
 * #433：唤醒那一刻，把「这份副本必须含哪几个前置提交」写进副本自己的基座记录。
 *
 * 台账里这两样都不稳：`dependsOn` 唤醒即清空，`wokeDeps` 随下一次状态迁移作废（store 的 applyIssuePatch）——
 * 而「副本是在前置合并之前建的」这个事实不会因此消失。记录落在副本 gitdir 里
 * （`lib/concerto-worktree.js` 的 `writeWorktreeBase`），之后台账怎么写都不影响派单那道闸。
 */
function seedBaseRecord(dir, ledger, id) {
  try {
    const rows = Array.isArray(ledger?.issues) ? ledger.issues : [];
    const row = rows.find((item) => idOf(item?.id) === id);
    const wt = String(row?.worktree ?? '').trim();
    if (!wt) return;
    const byId = new Map(rows.map((item) => [idOf(item?.id), item]));
    writeWorktreeBase(wt, {
      deps: dependsOnOf(row).map((dep) => ({ id: dep, mergeCommit: String(byId.get(dep)?.mergeCommit ?? '').trim() })),
    });
  } catch { /* 记录写不进去不挡唤醒：下次派单仍按台账判一遍，判过之后再补写 */ }
}

/**
 * 一轮依赖唤醒（薄 I/O）。
 *
 * 调用方：`landMerge/settleIssue`、`applyRemoteActions`、`set status=DONE/FAILED`、watch 的 `tick`。
 * 每处都要自己 try/catch —— 唤醒异常绝不能打断合并结算与轮询。
 *
 * @param {string} dir 台账根（主工作树）
 * @param {{git?:Function, targetRef?:string, maxPerTick?:number}} [opts]
 *   git：测试注入 `(args:string[]) => {code:string, stdout}`；缺省 execFileSync。
 * @returns {Promise<{ok:boolean, code?:string, target?:string, targetNote?:string, woken:string[], blocked:string[]}>}
 */
export async function runDependsWake(dir, opts = {}) {
  const empty = { ok: true, woken: [], blocked: [] };
  const git = typeof opts.git === 'function' ? opts.git : gitIn(dir);
  let ledger;
  try { ledger = await loadIssues(dir); } catch { return { ...empty, ok: false, code: 'LEDGER_UNREADABLE' }; }
  const candidates = (Array.isArray(ledger?.issues) ? ledger.issues : [])
    .filter((row) => String(row?.status ?? '').trim().toUpperCase() === 'PARKED' && dependsOnOf(row).length > 0);
  if (!candidates.length) return empty;
  const target = await resolveTargetRef(dir, git, opts);
  const memo = new Map();
  const isAncestor = (sha) => {
    if (memo.has(sha)) return memo.get(sha);
    const res = git(['merge-base', '--is-ancestor', sha, target.ref]);
    const verdict = res?.code === 0 ? true : res?.code === 1 ? false : null;
    memo.set(sha, verdict);
    return verdict;
  };
  const woken = [];
  const blocked = [];
  for (const action of selectWakeBatch(candidates, ledger, { isAncestor }, { maxPerTick: opts.maxPerTick })) {
    try {
      const res = await applyDependsWake(dir, action.id, { ...action, agent: opts.agent });
      if (res?.ok === false) continue;
      if (action.action === 'wake') {
        woken.push(action.id);
        // #433：唤醒即把前置落地形态写进副本的基座记录（台账字段随后会被状态迁移清掉）。
        seedBaseRecord(dir, ledger, action.id);
      } else {
        blocked.push(action.id);
      }
    } catch { /* 单条落盘失败不挡其它单（下 tick 重算） */ }
  }
  return { ok: true, target: target.ref, ...(target.note ? { targetNote: target.note } : {}), woken, blocked };
}

// ---- 自检（纯函数部分；真 git 夹具见 test/depends-wake.test.mjs） ----
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('concerto-depends-wake.js')) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`concerto-depends-wake demo FAIL: ${msg}`); };
  const parked = (extra = {}) => ({ id: '2', status: 'PARKED', dependsOn: ['#1'], ...extra });
  const done = (extra = {}) => ({ id: '1', status: 'DONE', mergeCommit: 'abc123', ...extra });
  const ledgerOf = (...rows) => ({ issues: rows });

  // ②③ 全中 → wake
  {
    const v = computeWake(parked(), ledgerOf(done()), { isAncestor: () => true });
    assert(v.action === 'wake' && /^[0-9a-f]{64}$/.test(v.wokeFor), `landed dep wakes, got ${JSON.stringify(v)}`);
    assert(v.depsFingerprint === '1', 'deps fingerprint');
  }
  // ③ 不在目标分支上 → 不唤醒
  {
    const v = computeWake(parked(), ledgerOf(done()), { isAncestor: () => false });
    assert(v.action === 'wait', `non-ancestor must not wake, got ${JSON.stringify(v)}`);
  }
  // ③ 判不了（null）→ fail-closed
  {
    assert(computeWake(parked(), ledgerOf(done()), { isAncestor: () => null }).action === 'wait', 'unknown ancestor = wait');
    assert(computeWake(parked(), ledgerOf(done()), {}).action === 'wait', 'missing facts = wait');
  }
  // ⑤ 死路
  {
    assert(computeWake(parked(), ledgerOf({ id: '1', status: 'FAILED' }), { isAncestor: () => true }).action === 'block', 'FAILED dep blocks');
    assert(computeWake(parked(), ledgerOf(done({ closedReason: 'abandoned' })), { isAncestor: () => true }).action === 'block', 'abandoned dep blocks');
    assert(computeWake(parked(), ledgerOf({ id: '1', status: 'DONE' }), { isAncestor: () => true }).action === 'block', 'no mergeCommit blocks');
    assert(computeWake(parked(), ledgerOf(), { isAncestor: () => true }).action === 'block', 'missing dep blocks');
    // live 要把两类 blocked 说成两句话：前置真死路 vs 台账数据不全。
    assert(computeWake(parked(), ledgerOf({ id: '1', status: 'FAILED' }), {}).blockedKind === 'failed', 'FAILED = failed');
    assert(computeWake(parked(), ledgerOf(), {}).blockedKind === 'incomplete', 'missing dep = incomplete');
  }
  // ① 分诊搁置 / 非 PARKED / 无依赖边
  {
    assert(computeWake(parked({ reviewTriage: { parkedReason: '重试耗尽' } }), ledgerOf(done()), { isAncestor: () => true }).action === 'none', 'triage park untouched');
    assert(computeWake({ id: '2', status: 'REVIEW', dependsOn: ['1'] }, ledgerOf(done()), { isAncestor: () => true }).action === 'none', 'only PARKED wakes');
    assert(computeWake({ id: '2', status: 'PARKED' }, ledgerOf(done()), { isAncestor: () => true }).action === 'none', 'no deps = none');
  }
  // ⑥ 每 tick 上限
  {
    const rows = ['2', '3', '4'].map((id) => ({ id, status: 'PARKED', dependsOn: ['1'] }));
    const batch = selectWakeBatch(rows, ledgerOf(done(), ...rows), { isAncestor: () => true });
    assert(batch.length === DEPENDS_MAX_PER_TICK && batch.every((x) => x.action === 'wake'), `maxPerTick caps wakes, got ${batch.length}`);
    const one = selectWakeBatch(rows, ledgerOf(done(), ...rows), { isAncestor: () => true }, { maxPerTick: 1 });
    assert(one.length === 1, 'maxPerTick option honoured');
  }
  // block 只在原因变了才写
  {
    const same = selectWakeBatch([parked({ waitingOn: { state: 'blocked', why: '前置 #1 已 FAILED' } })], ledgerOf({ id: '1', status: 'FAILED' }), {});
    assert(same.length === 0, 'unchanged reason not rewritten');
  }
  console.log('concerto-depends-wake: demo OK');
}
