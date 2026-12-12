/**
 * #264：状态机第一步 —— 状态表 + deriveState 纯函数。
 *
 * 目的只有一个：把「此刻这单算什么状态、为什么、合并闸会拿哪个码拒」收成**一张能查的表**，
 * 而不是散在 dispatch / gates-merge / gate-policy / store 里的十几条 if。
 *
 * 纪律（对应 docs/state-machine.md）：
 *   1. state 只允许台账那六个值（`lib/studio-store.js:58` 的 STATUSES 去掉两个零写点的
 *      PLANNING/AUDITING）。别的码一律降为 `code`，不许发明第七个状态。
 *      `CHILD_LIVENESS_UNKNOWN` 是 RUNNING 的 code，不是状态。
 *   2. 纯函数：不读盘、不读 env、不改入参。事实由调用方查好传进来（child 四态、hasMark、
 *      tombstoned、review/audit/constraints、worktree…）。
 *   3. 本单**不接线**：没有任何闸调用它，行为零变更。行序对齐真实闸序，所以将来接线时
 *      表的顺序就是闸的顺序。
 *
 * 行怎么读：`STATE_ROWS` 每行 = 一组事实谓词（`when`）→ (state, code, blocker)。
 *   - `when` 的键全部命中才算命中，数组表示「取值属于其中之一」，缺省键 = 不关心。
 *     只写肯定式（`hasMark:false` 这种否定要求一律改成枚举），因为「事实没传」和
 *     「事实为 false」必须能被区分开 —— 否则忘了传一个字段就会静默命中错的行。
 *   - `state: null` = 保留台账里的状态（deriveState 不发明状态）。
 *   - `blocker` 只回答「按当前事实合并会不会拒、以哪个码拒」；不涉及合并的行是 null。
 *
 * 自检：node lib/studio-state.js
 */

/** 台账状态全集（六个有写点的值）。PLANNING/AUDITING 零写点，这里不列 —— 见文档 §1。 */
export const STATES = ['READY', 'RUNNING', 'REVIEW', 'APPROVING', 'DONE', 'FAILED'];

/**
 * 状态迁移表：from → (event → to)。纯数据，查不到就是不许。
 * event 名取自真实写点动作，不是抽象事件总线。
 */
export const TRANSITIONS = {
  READY: { dispatch: 'RUNNING', cancel: 'DONE' },
  RUNNING: { settleReview: 'REVIEW', settleMerged: 'DONE', settleFail: 'FAILED', cancel: 'DONE', reopen: 'READY' },
  REVIEW: { merge: 'DONE', approve: 'DONE', reassign: 'RUNNING', cancel: 'DONE', reopen: 'READY' },
  APPROVING: { approve: 'DONE', merge: 'DONE', cancel: 'DONE', reopen: 'REVIEW' },
  // DONE / FAILED 是终态：只能 reopen:true 显式重开（lib/studio-store.js:437-439 isRedoable）。
  DONE: { reopen: 'READY' },
  FAILED: { reopen: 'READY' },
};

/** 写被拒的两个码（lib/studio-store.js:584 / :594）。终态写不进去、也不许回退。 */
export const WRITE_REFUSALS = {
  CLOSED: 'ISSUE_ALREADY_CLOSED',
  REGRESSION: 'ISSUE_STATUS_REGRESSION',
};

/** 合并闸只对这两个状态有意义：到了合并阶段才轮到 gates-merge 说话。 */
const AT_MERGE = ['REVIEW', 'APPROVING'];

/**
 * 事实 → (state, code, blocker) 的行表。行序 = 真实判定顺序（dispatch 判活在前，
 * 合并闸在后，闸内顺序对齐 lib/studio-gates-merge.js 的注释 :713-714）。
 */
export const STATE_ROWS = [
  // ---- 入场 ----
  { when: { hasId: false }, state: null, code: 'NO_ISSUE_ID', blocker: 'NO_ISSUE_ID' }, // gates-merge:172
  { when: { landed: true }, state: 'DONE', code: 'ALREADY_MERGED', blocker: 'ALREADY_MERGED' }, // :184
  { when: { abandoned: true }, state: 'DONE', code: 'ISSUE_ABANDONED', blocker: 'ISSUE_ABANDONED' }, // :197
  { when: { status: 'FAILED' }, state: null, code: null, blocker: null }, // 终态，等 reopen

  // ---- 判活（dispatch 层，lib/studio-dispatch-decide.js:186-233） ----
  // 判活只在这单「还在跑」时才问：REVIEW/APPROVING 的权威是合并闸，不是会话死活。
  // 墓碑优先于登记：有墓碑且不是 DEAD → 拒绝（:190-195）。DEAD 放行去换绑。
  {
    when: { status: 'RUNNING', tombstoned: true, child: ['', 'LIVE', 'RESUMABLE', 'UNKNOWN'] },
    state: 'RUNNING', code: 'CHILD_TOMBSTONED', blocker: null,
  },
  { when: { status: 'RUNNING', child: 'LIVE' }, state: 'RUNNING', code: null, blocker: null }, // :196 复用
  // RESUMABLE 不拦派单（decide 返回 action:'reuse'，`:201`）；有码是因为 `set` 换绑要拒 CHILD_RESUMABLE（studio-writer.js:130）。
  { when: { status: 'RUNNING', child: 'RESUMABLE' }, state: 'RUNNING', code: 'CHILD_RESUMABLE', blocker: null },
  // #244：无登记 + 无墓碑 + 判不出死活 → 孤儿换绑（rebind.orphan，无拒码）。
  {
    when: { status: 'RUNNING', child: 'UNKNOWN', hasMark: false, tombstoned: false },
    state: 'RUNNING', code: null, blocker: null,
  }, // :217-224
  { when: { status: 'RUNNING', child: 'UNKNOWN' }, state: 'RUNNING', code: 'CHILD_LIVENESS_UNKNOWN', blocker: null }, // :225-232
  { when: { status: 'RUNNING', child: 'DEAD' }, state: 'RUNNING', code: null, blocker: null }, // :209 换绑
  { when: { status: 'RUNNING' }, state: 'RUNNING', code: null, blocker: null }, // 没探过活：不猜

  // ---- 还没开工 ----
  { when: { status: 'READY' }, state: null, code: null, blocker: null },

  // ---- 合并闸：审校 → 审计 → 判据 → 放行判定 ----
  { when: { status: AT_MERGE, worktree: 'missing' }, state: null, code: 'NO_WORKSPACE', blocker: 'NO_WORKSPACE' }, // :214
  { when: { status: AT_MERGE, review: ['', 'FAIL', 'WARN', 'UNKNOWN'] }, state: null, code: 'REVIEW_REQUIRED', blocker: 'REVIEW_REQUIRED' }, // :431
  { when: { status: AT_MERGE, reviewDirty: true }, state: null, code: 'REVIEW_STALE', blocker: 'REVIEW_STALE' }, // :466
  { when: { status: AT_MERGE, headUnreadable: true }, state: null, code: 'REVIEW_UNVERIFIED', blocker: 'REVIEW_UNVERIFIED' }, // :489
  { when: { status: AT_MERGE, reviewShaStale: true }, state: null, code: 'REVIEW_STALE', blocker: 'REVIEW_STALE' }, // :515
  { when: { status: AT_MERGE, audit: 'FAIL' }, state: null, code: 'AUDIT_FAILED', blocker: 'AUDIT_FAILED' }, // :537
  { when: { status: AT_MERGE, constraints: ['', 'UNKNOWN'] }, state: null, code: 'CONSTRAINT_UNVERIFIED', blocker: 'CONSTRAINT_UNVERIFIED' }, // gate-policy:105
  { when: { status: AT_MERGE, constraints: 'FAIL' }, state: null, code: 'CONSTRAINT_FAILED', blocker: 'CONSTRAINT_FAILED' }, // gate-policy:116
  { when: { status: AT_MERGE, high: true }, state: 'APPROVING', code: 'APPROVAL_REQUIRED', blocker: 'APPROVAL_REQUIRED' }, // :639
  { when: { status: AT_MERGE, sensitive: true }, state: 'APPROVING', code: 'APPROVAL_REQUIRED', blocker: 'APPROVAL_REQUIRED' }, // gate-policy:136
  { when: { status: AT_MERGE, approve: true }, state: 'DONE', code: null, blocker: null }, // 人已放行

  // ---- 合并闸：现场（提交 → 祖先 → 测试计划 → 覆盖率 → 漂移 → 冲突） ----
  { when: { status: AT_MERGE, mergeInProgress: true }, state: null, code: 'MERGE_IN_PROGRESS', blocker: 'MERGE_IN_PROGRESS' }, // :669
  { when: { status: AT_MERGE, copyUnreadable: true }, state: null, code: 'COMMIT_FAILED', blocker: 'COMMIT_FAILED' }, // :685
  { when: { status: AT_MERGE, copyDirty: true }, state: null, code: 'DIRTY_COPY', blocker: 'DIRTY_COPY' }, // :690
  { when: { status: AT_MERGE, mergeBaseUnknown: true }, state: null, code: 'MERGE_BASE_UNKNOWN', blocker: 'MERGE_BASE_UNKNOWN' }, // :762
  { when: { status: AT_MERGE, testsUnverified: true }, state: null, code: 'TEST_UNVERIFIED', blocker: 'TEST_UNVERIFIED' }, // :817
  { when: { status: AT_MERGE, reviewPartial: true }, state: null, code: 'REVIEW_PARTIAL', blocker: 'REVIEW_PARTIAL' }, // :891
  { when: { status: AT_MERGE, reviewNoCoverage: true }, state: null, code: 'REVIEW_NO_COVERAGE', blocker: 'REVIEW_NO_COVERAGE' }, // :931
  { when: { status: AT_MERGE, drift: true }, state: null, code: 'USER_DRIFT', blocker: 'USER_DRIFT' }, // :951
  { when: { status: AT_MERGE, stashFailed: true }, state: null, code: 'STASH_FAILED', blocker: 'STASH_FAILED' }, // :962
  { when: { status: AT_MERGE, conflict: true }, state: null, code: 'MERGE_CONFLICT', blocker: 'MERGE_CONFLICT' }, // :983
  { when: { status: AT_MERGE, testsFailed: true }, state: null, code: 'TEST_FAILED', blocker: 'TEST_FAILED' }, // :1075
  { when: { status: AT_MERGE, mergeTreeNotStaged: true }, state: null, code: 'MERGE_TREE_NOT_STAGED', blocker: 'MERGE_TREE_NOT_STAGED' }, // :1150
  { when: { status: AT_MERGE, commitFailed: true }, state: null, code: 'COMMIT_FAILED', blocker: 'COMMIT_FAILED' }, // :1166
  // 上面全部落空 = 合并闸不会拒 → 落地。
  { when: { status: AT_MERGE }, state: 'DONE', code: null, blocker: null },

  // ---- 兜底：状态不认识（或已知但没给事实）→ 照实保留，不猜 ----
  { when: {}, state: null, code: null, blocker: null },
];

const up = (v) => String(v ?? '').trim().toUpperCase();

/** 事实归一化：只认肯定式布尔，字符串一律大写，其余原样当字符串比。 */
function factsOf(record = {}, facts = {}) {
  const status = up(record?.status);
  const landed = status === 'DONE' && up(record?.closedReason) !== 'ABANDONED' ? true : Boolean(record?.mergeCommit);
  return {
    hasId: record?.id !== undefined && record?.id !== null && String(record.id) !== '',
    landed,
    abandoned: status === 'DONE' && up(record?.closedReason) === 'ABANDONED',
    status,
    child: up(facts?.child),
    hasMark: facts?.hasMark === true,
    tombstoned: facts?.tombstoned === true,
    review: up(facts?.review?.verdict ?? facts?.review),
    reviewDirty: facts?.review?.dirty === true,
    reviewShaStale: facts?.reviewShaStale === true,
    headUnreadable: facts?.headUnreadable === true,
    audit: up(facts?.audit?.verdict ?? facts?.audit),
    constraints: up(facts?.constraints?.verdict ?? facts?.constraints),
    high: facts?.high === true,
    sensitive: facts?.sensitive === true,
    approve: facts?.approve === true,
    worktree: facts?.worktree === 'missing' ? 'missing' : facts?.worktree === 'present' ? 'present' : '',
    mergeInProgress: facts?.mergeInProgress === true,
    copyUnreadable: facts?.copyUnreadable === true,
    copyDirty: facts?.copyDirty === true,
    mergeBaseUnknown: facts?.mergeBaseUnknown === true,
    testsUnverified: facts?.testsUnverified === true,
    testsFailed: facts?.testsFailed === true,
    reviewPartial: facts?.reviewPartial === true,
    reviewNoCoverage: facts?.reviewNoCoverage === true,
    drift: facts?.drift === true,
    stashFailed: facts?.stashFailed === true,
    conflict: facts?.conflict === true,
    mergeTreeNotStaged: facts?.mergeTreeNotStaged === true,
    commitFailed: facts?.commitFailed === true,
  };
}

function hit(when, f) {
  for (const [key, want] of Object.entries(when)) {
    const got = f[key];
    if (Array.isArray(want)) {
      if (!want.map((w) => up(w)).includes(up(got))) return false;
    } else if (typeof want === 'boolean') {
      if (got !== want) return false;
    } else if (up(got) !== up(want)) {
      return false;
    }
  }
  return true;
}

/**
 * 事实 → {state, code, blocker}。纯函数：同样入参连调两次深相等，入参不被修改。
 * @param {object} record 台账行（只用 status / id / closedReason / mergeCommit）
 * @param {object} facts  调用方查好的事实（见 factsOf）
 */
export function deriveState(record = {}, facts = {}) {
  const f = factsOf(record, facts);
  const row = STATE_ROWS.find((r) => hit(r.when, f)) ?? { state: null, code: null, blocker: null };
  return { state: row.state ?? (f.status || null), code: row.code, blocker: row.blocker };
}

/**
 * 台账写守卫的镜像：把「能不能写成 next」也收成表查，不 replicate 守卫代码。
 * @returns {{ok:boolean, code:string|null, state:string}}
 */
export function transitionTo(record = {}, next, { reopen = false } = {}) {
  const from = up(record?.status);
  const to = up(next);
  const closed = from === 'DONE' || from === 'FAILED' || Boolean(record?.mergeCommit);
  if (closed && !reopen) return { ok: false, code: WRITE_REFUSALS.CLOSED, state: from };
  if (to && transitionFor(from, to, reopen) === null) return { ok: false, code: WRITE_REFUSALS.REGRESSION, state: from };
  return { ok: true, code: null, state: to || from };
}

/**
 * 表查一次：从 from 走哪个 event 能到 to。同态也算合法（幂等写）。
 * `reopen` 是特权事件：只有显式 `{reopen:true}` 才许走，否则 RUNNING→READY 就是回退。
 */
function transitionFor(from, to, reopen = false) {
  if (!from || !to) return null;
  if (from === to) return { event: 'noop', to };
  const row = TRANSITIONS[from] ?? {};
  const found = Object.entries(row).find(([event, dest]) => dest === to && (reopen || event !== 'reopen'));
  return found ? { event: found[0], to } : null;
}

// ---------------------------------------------------------------------------
// 自检：node lib/studio-state.js
// ---------------------------------------------------------------------------
function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

export function demo() {
  // 1 #182：墓碑优先于登记 —— 有墓碑、孩子判不活 → 拒，不许拿墓碑当活人用
  const tomb = deriveState({ id: '182', status: 'RUNNING' }, { child: 'LIVE', tombstoned: true });
  assert(tomb.code === 'CHILD_TOMBSTONED' && tomb.state === 'RUNNING', '#182 墓碑 → CHILD_TOMBSTONED');

  // 2 #224：登记还在、会话没在跑但没结算 → 能续跑，不换绑
  assert(deriveState({ id: '224', status: 'RUNNING' }, { child: 'RESUMABLE' }).code === 'CHILD_RESUMABLE', '#224 RESUMABLE');

  // 3 #244：有登记但判不出死活 → CHILD_LIVENESS_UNKNOWN；无登记无墓碑才是孤儿换绑（无拒码）
  const unknownMarked = deriveState({ id: '244', status: 'RUNNING' }, { child: 'UNKNOWN', hasMark: true });
  assert(unknownMarked.code === 'CHILD_LIVENESS_UNKNOWN', '#244 有登记 UNKNOWN 三拒');
  const orphan = deriveState({ id: '244', status: 'RUNNING' }, { child: 'UNKNOWN', hasMark: false, tombstoned: false });
  assert(orphan.code === null && orphan.state === 'RUNNING', '#244 孤儿换绑没有拒码');

  // 4 ALREADY_MERGED：有 mergeCommit 就是已落地，哪怕状态还停在 REVIEW
  const landed = deriveState({ id: '86', status: 'REVIEW', mergeCommit: 'abc1234' }, {});
  assert(landed.state === 'DONE' && landed.blocker === 'ALREADY_MERGED', 'mergeCommit 在册 → DONE/ALREADY_MERGED');

  // 5 APPROVING：人工级高危不许合并，转 APPROVING，不是新状态
  const pass = { verdict: 'PASS' };
  const gate = { review: pass, audit: pass, constraints: { verdict: 'PASS' }, worktree: 'present', high: true };
  const approving = deriveState({ id: '261', status: 'REVIEW' }, gate);
  assert(approving.state === 'APPROVING' && approving.code === 'APPROVAL_REQUIRED', '高危 → APPROVING/APPROVAL_REQUIRED');
  assert(STATES.includes(approving.state), 'APPROVING 是六个台账状态之一');

  // 6 闸序：缺审校 + 判据 FAIL → REVIEW_REQUIRED（不是 CONSTRAINT_FAILED）
  const noReview = deriveState({ id: '11', status: 'REVIEW' }, { constraints: { verdict: 'FAIL' }, worktree: 'present' });
  assert(noReview.blocker === 'REVIEW_REQUIRED', '闸序：审校非 PASS 排最前');

  // 7 全通 → DONE
  const clean = deriveState({ id: '1', status: 'REVIEW' }, { ...gate, high: false });
  assert(clean.state === 'DONE' && clean.code === null && clean.blocker === null, '全通 → DONE');

  // 8 FAILED 是终态：不发明码、不自己爬回 RUNNING
  assert(deriveState({ id: '19', status: 'FAILED' }, {}).state === 'FAILED', 'FAILED 保持 FAILED');

  // 9 纯函数：同参两次深相等、不改入参
  const rec = { id: '7', status: 'REVIEW' };
  const f = { review: pass, audit: pass, constraints: { verdict: 'PASS' }, worktree: 'present' };
  assert(JSON.stringify(deriveState(rec, f)) === JSON.stringify(deriveState(rec, f)), '纯函数：两次深相等');
  assert(rec.status === 'REVIEW' && f.review === pass, '不修改入参');

  // 10 表完整性：每行 state 要么保留台账、要么是六个值之一
  for (const row of STATE_ROWS) assert(row.state === null || STATES.includes(row.state), `行 state 非法：${row.code}`);
  for (const [from, row] of Object.entries(TRANSITIONS)) {
    assert(STATES.includes(from), `迁移表源状态非法：${from}`);
    for (const [event, to] of Object.entries(row)) assert(STATES.includes(to), `迁移 ${from}.${event} 目标非法：${to}`);
  }

  // 11 写守卫镜像：终态不许普通写，RUNNING 不许回 READY（但 reopen 可以）
  assert(transitionTo({ status: 'DONE' }, 'REVIEW').code === 'ISSUE_ALREADY_CLOSED', 'DONE 不许被打回 REVIEW');
  assert(transitionTo({ status: 'RUNNING' }, 'READY').code === 'ISSUE_STATUS_REGRESSION', 'RUNNING 不许回 READY');
  assert(transitionTo({ status: 'RUNNING' }, 'REVIEW').ok === true, 'RUNNING → REVIEW 合法');
  assert(transitionTo({ status: 'DONE' }, 'READY', { reopen: true }).ok === true, '终态 reopen:true 可重开');

  console.log('studio-state: demo OK');
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('studio-state.js')) {
  demo();
}
