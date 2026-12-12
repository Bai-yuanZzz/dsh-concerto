// #268 状态表对账（只读体检）：`lib/studio-state.js` 的表怎么说 → 真闸 `mergeWorkspace` 怎么答 → 一致吗。
//
// 为什么要跑真闸而不是读源码：这张表是**镜像**，它的价值全在「和真闸说同一句话」。
// 读源码只能证明「我抄得像」，跑闸才能证明「撞同一个事实时给出同一个码」。
//
// 只读纪律：
//   - 不碰仓库台账：每个用例在 mkdtemp 出来的空目录里建夹具，闸的写回全落在那里，跑完即删。
//   - 不改 issue、不改 `lib/`：发现不一致只记录（改表另开单，#265 刚改过三处）。
//
// 差分两侧：
//   表侧 `deriveState(record, facts)` —— 台账行 + 调用方查好的事实。
//   闸侧 `mergeWorkspace({issue, dir, runCommand, ...opts})` —— 真实现，git/判据子进程用按命令作答的
//   替身（`test/git-double.mjs`：未知命令抛错，不会静默成功）。
//
// 用法：node scripts/audit-state-table.mjs   （有不一致则 exit 1）

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deriveState } from '../lib/studio-state.js';
import { mergeWorkspace } from '../lib/studio-gates-merge.js';
import { gitDouble } from '../test/git-double.mjs';

const PASS = { verdict: 'PASS' };

/** 部分覆盖的审校报告（`parseTestCoverage` 只认 `TEST-COVERAGE: executed=x/y` 这一行）。 */
const PARTIAL_REPORT = '审校通过。\nTEST-COVERAGE: executed=2/9';

/**
 * 夹具：空目录 + 主树（`dir`）+ 副本目录（`dir/wt`）。
 * 两侧脚本与测试都从它出发，保证「脚本报的」和「测试钉的」是同一批用例。
 * @param {string} root mkdtemp 出来的临时根
 */
export function buildCases(root) {
  const wt = join(root, 'wt');
  mkdirSync(wt, { recursive: true });
  // 测试闸要看 scripts.test：主树有、副本没改过（否则判「副本改写 test 脚本」而拒）。
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }));
  writeFileSync(join(wt, 'package.json'), JSON.stringify({ scripts: {} }));

  const issue = (extra) => ({ id: '268', worktree: wt, write_scope: ['**'], status: 'REVIEW', ...extra });

  return [
    {
      // :195 —— 中止单只看 closedReason，不看 status：台账脏（非 DONE + abandoned）也照拒。
      name: 'abandoned（中止单：只认 closedReason）',
      record: { id: '268', status: 'REVIEW', closedReason: 'abandoned' },
      facts: { worktree: 'present' },
      issue: issue({ closedReason: 'abandoned' }),
      opts: {},
    },
    {
      // :182 —— 落地判定要「sha 在册 **且** status 就是 DONE」，光有 sha 不算。
      name: 'ALREADY_MERGED（DONE + mergeCommit）',
      record: { id: '268', status: 'DONE', mergeCommit: 'abc1234' },
      facts: { worktree: 'present' },
      issue: issue({ status: 'DONE', mergeCommit: 'abc1234' }),
      opts: {},
    },
    {
      // :397 —— 审校只认 `verdict === 'PASS'`，没派过审校（无 review）一律拒。
      name: 'REVIEW_REQUIRED（没有审校结论）',
      record: { id: '268', status: 'REVIEW' },
      facts: { worktree: 'present' },
      issue: issue({}),
      opts: { skipAudit: true },
    },
    {
      // :397 —— 非法/非 PASS 的 verdict 不许从枚举缝里漏到下一道闸。
      name: 'REVIEW_REQUIRED（verdict=PENDING 这类非法值）',
      record: { id: '268', status: 'REVIEW' },
      facts: { worktree: 'present', review: { verdict: 'PENDING' } },
      issue: issue({ review: { verdict: 'PENDING', by: 'r1' } }),
      opts: { skipAudit: true },
    },
    {
      // :891/:900 —— 部分覆盖 + 沙箱**没**被钉住 → 拒。
      name: 'REVIEW_PARTIAL（部分覆盖，spawnBlocked=false）',
      record: { id: '268', status: 'REVIEW' },
      facts: {
        worktree: 'present', audit: PASS, constraints: PASS, reviewPartial: true,
        review: { ...PASS, report: PARTIAL_REPORT, sandbox: { spawnBlocked: false } },
      },
      issue: issue({ review: { ...PASS, by: 'r1', report: PARTIAL_REPORT, sandbox: { mode: 'workspace-write', spawnBlocked: false } } }),
      opts: { skipAudit: true },
    },
    {
      // :864/:914 —— 同一个部分覆盖，沙箱钉住了就不在覆盖率闸拒，交测试闸补验 → 合并成立。
      name: '合并成立（部分覆盖 + spawnBlocked=true，交测试闸）',
      record: { id: '268', status: 'REVIEW' },
      // spawnBlocked 是审校事实的一部分（`factsOf` 只从 `facts.review.sandbox.spawnBlocked` 读，不认平级键），
      // 少塞这一层就会把「沙箱钉住了」当成「没钉」，表和闸当场分叉。
      facts: {
        worktree: 'present', audit: PASS, constraints: PASS, reviewPartial: true,
        review: { ...PASS, report: PARTIAL_REPORT, sandbox: { spawnBlocked: true } },
      },
      issue: issue({ review: { ...PASS, by: 'r1', report: PARTIAL_REPORT, sandbox: { mode: 'workspace-write', spawnBlocked: true } } }),
      opts: { skipAudit: true },
    },
    {
      // :624-:639 —— 审校报告里的人工级高危 → 转 APPROVING，没有 approve=true 就拒。
      name: 'APPROVAL_REQUIRED（审校报告含高危行）',
      record: { id: '268', status: 'REVIEW' },
      facts: { worktree: 'present', review: PASS, audit: PASS, constraints: PASS, high: true },
      issue: issue({ review: { ...PASS, by: 'r1', report: '| 级别 | 发现 |\n| --- | --- |\n| 高 | 端点缺校验 |' } }),
      opts: { skipAudit: true },
    },
  ];
}

/**
 * 逐条比对：表侧 blocker vs 闸侧 code。
 * @param {object} opts
 * @param {string} opts.root 夹具根目录（mkdtemp）
 * @param {Array} opts.cases buildCases(root) 的产物
 * @param {Function} [opts.tableOf] 表侧实现，默认 `deriveState`。注入只为让测试能拿「倒退版表」证明对账不是自证。
 * @returns {Promise<Array<{name:string, tableState:string|null, tableCode:string|null, gateCode:string|null, merged:boolean, agree:boolean}>>}
 */
export async function runAudit({ root, cases, tableOf = deriveState }) {
  const rows = [];
  for (const c of cases) {
    const table = tableOf(c.record, c.facts);
    const res = await mergeWorkspace({
      issue: c.issue,
      dir: root,
      runCommand: gitDouble({ issueId: c.issue.id, dir: root }),
      ...c.opts,
    });
    const gateCode = res.ok === true ? null : (res.code ?? 'UNKNOWN');
    const tableCode = table.blocker ?? null;
    rows.push({
      name: c.name,
      tableState: table.state,
      tableCode,
      gateCode,
      merged: res.ok === true,
      // 一致 = 同一个是否能合 + 同一个码。表里 `blocker` 就是「合并闸会不会拒、以哪个码拒」。
      agree: tableCode === gateCode,
    });
  }
  return rows;
}

function render(rows) {
  const lines = [
    '| 场景 | 表 state | 表答 | 闸答 | 一致 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    const gate = r.merged ? '（不拒，合并成立）' : r.gateCode;
    lines.push(`| ${r.name} | ${r.tableState ?? '—'} | ${r.tableCode ?? '（不拒）'} | ${gate} | ${r.agree ? '一致' : '**不一致**'} |`);
  }
  return lines.join('\n');
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'cs-state-audit-'));
  try {
    const rows = await runAudit({ root, cases: buildCases(root) });
    console.log(render(rows));
    const bad = rows.filter((r) => !r.agree);
    console.log(`\n对账 ${rows.length} 条：一致 ${rows.length - bad.length}，不一致 ${bad.length}。`);
    if (bad.length) {
      console.log(`不一致：${bad.map((r) => `${r.name}（表 ${r.tableCode ?? '不拒'} / 闸 ${r.gateCode ?? '不拒'}）`).join('；')}`);
      process.exitCode = 1;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('audit-state-table.mjs')) {
  await main();
}
