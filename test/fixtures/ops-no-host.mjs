// 无宿主降级面（hub / stdio 的 MCP 侧）：每条 op 在「空工作区 + 最小合规参数」下的
// ok / code / source。与 docs/mcp-a2a-design.md §九 的表逐行对应（改一边就得改另一边，
// 测试会一起红）。
//
// source：'precheck' = 在 op 执行前被能力闸拦下（lib/ops.js capabilityGate，#470）；
// null = 没被闸拦（自己跑完，或原路业务失败）。
export const OP_BODY = '## 目标\nx\n\n## 怎么做\n1. 只动 a.js\n';

export const OPS_NO_HOST = {
  submit: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  dispatch: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  pending: { ok: true, code: null, source: null },
  // A4-3（#488）：`git.write` 走 probeAll 实测（本机有 git → ok）→ merge 过闸，落到业务失败 NO_ISSUE。
  // 没装 git 的机器上这条仍是 { ok:false, code:'CAPS_MISSING', source:'precheck' }（测试按 probeGit 选期望）。
  merge: { ok: false, code: 'NO_ISSUE', source: null },
  mergeStatus: { ok: false, code: 'NO_ISSUE', source: null },
  cancel: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  issues: { ok: true, code: null, source: null },
  // #429：派发记录只读查盘（`runtime/jobs/`），不依赖宿主。
  jobs: { ok: true, code: null, source: null },
  // #467：能力实测只读，本身不含宿主需求（无宿主时 probes.sandbox 如实记 false，但它不是 op 的失败）。
  capabilities: { ok: true, code: null, source: null },
  // #482：席位管理只读本地席位文件（<work>/.Concerto/hub/seats），无宿主也能 list。
  seat: { ok: true, code: null, source: null },
  // #490：rotate 标 hostOnly 且 NEEDS 带 host.sessions → 无宿主面由前置闸拦下
  rotate: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  plan: { ok: true, code: null, source: null },
  set: { ok: true, code: null, source: null },
  unmark: { ok: false, code: null, source: null },
  regress: { ok: true, code: null, source: null },
  promote: { ok: false, code: 'NOT_CANDIDATE', source: null },
  repos: { ok: true, code: null, source: null },
  // #486：messenger 补 host.sessions 进 NEEDS，无宿主面改由前置闸拦下
  messenger: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  pr: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  autoMerge: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  publish: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  linkRemote: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  rule: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  watch: { ok: false, code: 'HOST_DEPS_MISSING', source: 'precheck' },
  authorize: { ok: true, code: null, source: null },
  unauthorize: { ok: true, code: null, source: null },
  openItems: { ok: true, code: null, source: null },
  bindAssignments: { ok: false, code: 'UNAVAILABLE', source: null },
  openItemVerify: { ok: false, code: 'USER_ONLY', source: null },
  openItemClear: { ok: false, code: 'USER_ONLY', source: null },
};

// 被测的输入表（设计 §2.6：与期望表一起搬，否则夹具里有期望没输入）。
export function opsArgs(ws) {
  return {
    submit: { id: '1', title: 't1', body: OP_BODY, write_scope: ['a.js'] },
    dispatch: { id: '2', title: 't2', body: OP_BODY, write_scope: ['a.js'] },
    pending: {},
    merge: { id: '1' },
    mergeStatus: { id: '1' },
    cancel: { id: '1' },
    issues: {},
    jobs: {},
    capabilities: {},
    seat: { seatOp: 'list' },
    rotate: {},
    plan: {},
    set: { id: '9', status: 'READY' },
    unmark: { id: '9' },
    regress: { from: '9' },
    promote: { knowledge: 'k-nope' },
    repos: {},
    messenger: {},
    pr: { id: '9' },
    autoMerge: { id: '9' },
    publish: { id: '9' },
    linkRemote: { id: '9', githubNumber: '1' },
    rule: {},
    watch: {},
    authorize: { dir: ws },
    unauthorize: { dir: ws },
    openItems: {},
    bindAssignments: {},
    openItemVerify: { key: 'k1' },
    openItemClear: { key: 'k1' },
  };
}
