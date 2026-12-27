/**
 * 受保护核心清单（自维护设计 X3）：改这里面的文件必须交人确认（合并闸转 APPROVING）。
 *
 * 清单覆盖：判据引擎 + 判据定义 + gate-policy + 合并闸 + 审校闸 + 锁，
 * 以及合并闸/审校闸的直接依赖闭包（测试闸、审校记录/解析、台账等）——
 * 少列一个直接依赖，同一张单就能改弱它绕过闸（#326 审校）。
 * 「删/弱化已有判据」单独硬阻断（PROTECTED_CORE_WEAKENED）：判据定义文件里删掉
 * `id:` 行，或把 `level: 'FAIL'` 删除/改成非 FAIL —— 都算弱化，需人工介入。
 *
 * 纯函数：判定只看 diff（files / removedAt），IO 由调用方（合并闸）先 collectDiff。
 */

/** 受保护核心文件（精确路径；新增核心文件请加到这里并补测试）。 */
export const PROTECTED_CORE = [
  'lib/concerto-constraints.js',
  'lib/constraint-engine.js',
  'lib/constraint-diff.js',
  'lib/constraint-util.js',
  'lib/constraint-load.js',
  'lib/constraint-cli.mjs',
  'lib/constraint-audit-cli.mjs',
  'lib/constraint-shell-scan.js',
  'lib/constraint-doc-line-ref.js',
  'lib/constraint-replay.js',
  'lib/concerto-core-guard.js',
  'lib/constraint-defs.js',
  'lib/constraint-defs-core.js',
  'lib/constraint-defs-injection.js',
  'lib/constraint-defs-changelog.js',
  'lib/constraint-defs-blame.js',
  'lib/constraint-defs-docs.js',
  'lib/constraint-defs-rules.js',
  'lib/concerto-gate-policy.js',
  'lib/concerto-metrics.js',
  'lib/concerto-gates-merge.js',
  'lib/concerto-merge-lock.js',
  'lib/fs-lock.js',
  'lib/concerto-gates-npm.js',
  'lib/concerto-skip-policy.js',
  // #361：合并闸的测试闸按 diff 影响面选测 —— 它算出「跑哪些测试」，改它等于改测试闸的覆盖面。
  'lib/test-impact.js',
  'lib/concerto-review.js',
  'lib/concerto-review-parse.js',
  'lib/concerto-review-identity.js',
  'lib/concerto-review-record.js',
  'lib/concerto-review-bounce.js',
  'lib/concerto-review-triage.js',
  // #330：写守卫的传参/调用方 —— 身份与重开开关都从这些入口进 store，单改调用方即可绕闸。
  'lib/tools-concerto-set.js',
  'lib/concerto-dispatch-land.js',
  'lib/concerto-dispatch-bind.js',
  'lib/concerto-dispatch-send.js',
  'lib/concerto-writer.js',
  'lib/tools-merge.js',
  'lib/runtime.js',
  'lib/watcher-command.js',
  'lib/watcher-remote.js',
  'lib/remote-store.js',
  'lib/index-child-end.js',
  // #330 复审：身份转发入口 —— 把宿主传入的 agent/exec 送进写守卫、身份谓词或 op 桥的桥与入口。
  // 判定规则见 test/protected-core-gate.test.mjs：lib/ 里出现身份谓词、读取 exec/context/opts.agent
  // 或调用 opRegistry.run 的模块必须全部受保护（机器推导，新增转发入口会被测试抓出）。
  'lib/tools-op.js',
  'lib/tools-concerto.js',
  'lib/tools-concerto-dispatch.js',
  'lib/tools-concerto-messenger.js',
  // #350：hub 是信箱路由入口 —— `session.agent` 决定信落谁的信箱，改它等于改投递面。
  'lib/concerto-hub.js',
  'lib/tools-concerto-pr.js',
  'lib/tools-letter.js',
  'lib/tools-introspect.js',
  'lib/tools-memory.js',
  'lib/index-paths.js',
  'lib/web-server-actions.js',
  // #330 复审：身份源与装配层 —— 把宿主 agent（ctx.get('agents')）、注入式身份助手
  // （liveAgent/readAgentMemory）与治理句柄（opRegistry/cancelIssue）送进受保护模块的入口/装配层。
  // 判定规则见 test/protected-core-gate.test.mjs：受保护模块消费的身份助手，其声明方也算身份源。
  'lib/web-server-panel.js',
  'lib/web-server.js',
  'lib/index.js',
  'lib/tools.js',
  'lib/concerto-sessions.js',
  'lib/index-compaction.js',
  'lib/concerto-memory.js',
  'lib/mcp.js',
  'lib/concerto-dispatch.js',
  'lib/concerto-state.js',
  'lib/concerto-tool-gate.js',
  'lib/concerto-pr-review.js',
  'lib/concerto-store.js',
  'lib/concerto-worktree.js',
  'lib/concerto-workspace.js',
  'lib/concerto-memory-events.js',
  'lib/concerto-ids.js',
  'lib/concerto-intake.js',
  'lib/concerto-experience.js',
  'lib/concerto-letters.js',
  'lib/concerto-github-config.js',
  'lib/concerto-github-writeback.js',
  'lib/concerto-pr-gh.js',
  'lib/report-sha-check.js',
  'lib/session-roles.js',
  'lib/watcher-session.js',
  'lib/runner.js',
  'lib/toolkit.js',
];

const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

/** diff.files 命中的受保护核心文件（去重、按字母序；rename 的新旧路径都算）。 */
export function protectedCoreHits(diff) {
  const files = Array.isArray(diff?.files) ? diff.files : [];
  const hit = new Set();
  for (const f of files) {
    for (const raw of [f?.path, f?.oldPath]) {
      const p = norm(raw);
      if (PROTECTED_CORE.includes(p)) hit.add(p);
    }
  }
  return [...hit].sort();
}

const DEF_FILE = /^lib\/constraint-defs(?:-[a-z]+)?\.js$/;
const DEF_ID = /^\s*id:\s*['"]/;
const DEF_FAIL = /^\s*level:\s*['"]FAIL['"]/;

/**
 * 判据定义被删/弱化的行：只审 `lib/constraint-defs*.js` 里被删除的行。
 * 返回 `[{path,text,why}]`，空数组 = 没发现。
 * 已知上限：靠行文本判断，压缩成一行的定义（id 与 level 同行的重排）可能判不到；
 * 这种改写会同时命中 PROTECTED_CORE（人工确认），不会静默放行。
 */
export function weakenedConstraintHits(diff) {
  const removed = Array.isArray(diff?.removedAt) ? diff.removedAt : [];
  const out = [];
  for (const r of removed) {
    const p = norm(r?.path);
    if (!DEF_FILE.test(p)) continue;
    const text = String(r?.text ?? '');
    if (DEF_ID.test(text)) out.push({ path: p, text: text.trim(), why: '删除了判据定义（id 行）' });
    else if (DEF_FAIL.test(text)) out.push({ path: p, text: text.trim(), why: '删除了 FAIL 级别（弱化判据）' });
  }
  return out;
}

export function demo() {
  const d = { files: [{ path: 'lib/concerto-gates-merge.js' }, { path: 'src/a.js' }], removedAt: [] };
  if (protectedCoreHits(d).join(',') !== 'lib/concerto-gates-merge.js') throw new Error('core hit mismatch');
  if (protectedCoreHits({ files: [{ path: 'lib/moved.js', oldPath: 'lib/concerto-gates-merge.js' }] }).join(',') !== 'lib/concerto-gates-merge.js') throw new Error('renamed core should still hit');
  if (weakenedConstraintHits({ removedAt: [{ path: 'lib/constraint-defs-core.js', text: "    id: 'x'," }] }).length !== 1) throw new Error('weakened id miss');
  if (weakenedConstraintHits({ removedAt: [{ path: 'lib/constraint-defs-core.js', text: "    level: 'FAIL'," }] }).length !== 1) throw new Error('weakened level miss');
  if (weakenedConstraintHits({ removedAt: [{ path: 'lib/other.js', text: "    id: 'x'," }] }).length !== 0) throw new Error('non-def file should pass');
  console.log('concerto-core-guard: demo OK');
}

if (process.argv[1] && process.argv[1].endsWith('concerto-core-guard.js')) demo();
