// #268 状态表对账的机器闸：三块现场都要有「不是自证」的那一条。
//
// 九条用例，三块各自成对（锚体检多出两条 #271 的分母/定位口径）：
//   1/2 写守卫差分：`transitionTo`（表侧）与 `applyIssuePatch`（真守卫）全枚举零不一致；
//       注掉表里 `opts?.source === 'remote'` 那半句 → 必须当场报差异。
//   3/4 合并闸差分：`deriveState` 给的 blocker 与 `mergeWorkspace` 回的 code 相同；
//       把 #265 修掉的那处改回去（中止单只认 `status === 'DONE'`）→ 必须报不一致。
//   5/6 锚体检：整张表（含 8 行 `code: null`）每行 `path:line` 零失效；锚到 `:9999` → 必须报锚失效。
//   7/8 #271 分母与定位：无码行进分母且只验锚；裸锚的段落归属猜错时按同一行号跨文件命中。
//   9   体检结果的分母口径字段（total / withCode / withoutCode / noAnchorNotCounted）必须都在。
//
// 为什么注入而不是真去改 `lib/`：本单写域不含 `lib/`，测试进程也不该改被审代码。
// 注入 = 在**临时目录**里改一份副本（#326 起 concerto-state.js import 了 review-identity，
// 副本里的相对 import 改写成绝对 URL，真文件一个字节都没动）。

import './helpers/coordinate-home.mjs'; // #405：必须第一个 import，把用户级台账落点挪出生产目录
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { deriveState, STATE_ROWS } from '../lib/concerto-state.js';
import { buildCases, runAudit, diffWriteGuard, checkAnchors, parseAnchors, audit } from '../scripts/audit-state-table.mjs';

const STATE_FILE = fileURLToPath(new URL('../lib/concerto-state.js', import.meta.url));
const readRepo = (rel) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'cs-state-table-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, cases: buildCases(root) };
}

// ---------------------------------------------------------------------------
// 1/2. 写守卫差分
// ---------------------------------------------------------------------------

test('写守卫差分：transitionTo 与 applyIssuePatch 全枚举零不一致', () => {
  const rows = diffWriteGuard();
  // 8 状态 × 3 行形态 × 5 开关 × 9 个 next —— 少一条就是枚举被悄悄削了。
  assert.equal(rows.length, 8 * 3 * 5 * 9, '枚举规模变了：看 STATUSES / RECORD_VARIANTS / SWITCHES');

  const bad = rows.filter((r) => !r.agree);
  assert.deepEqual(bad.map((r) => `${r.label}（表 ${r.tableCode ?? '放行'} / 真 ${r.realCode ?? '放行'}）`), [],
    `写守卫分叉 ${bad.length} 组`);
});

test('写守卫不是自证：注掉 transitionTo 里 source!==\'remote\' 那半句必须报差异', async (t) => {
  const src = readFileSync(STATE_FILE, 'utf8');
  // 注的是单调性那半句（RUNNING → READY 只有 `source:'remote'` 等显式开关才放行），不是 mayReopen 里
  // 那半句 —— 后者被 `opts.reopen === true` 前缀锁着，单个开关枚举根本走不到，注掉也不会有差异（实测）。
  const half = "String(opts?.source ?? '') !== 'remote'";
  assert.equal(src.split(half).length - 1, 1, `:${half} 在表里应恰好出现一次，否则注入会悄悄变成空操作`);

  const dir = mkdtempSync(join(tmpdir(), 'cs-state-inject-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'concerto-state.mutated.mjs');
  const identityUrl = pathToFileURL(fileURLToPath(new URL('../lib/concerto-review-identity.js', import.meta.url))).href;
  const mutatedSrc = src
    .replace(half, 'true /* #268 注入：注掉这半句 */')
    .replace("from './concerto-review-identity.js'", `from '${identityUrl}'`);
  writeFileSync(file, mutatedSrc);
  const mutated = await import(pathToFileURL(file).href);

  const bad = diffWriteGuard({ transitionOf: mutated.transitionTo }).filter((r) => !r.agree);
  assert.ok(bad.length > 0, '注掉遥控权那半句之后仍报零差异 —— 差分没有真的在比两侧');
  assert.ok(bad.every((r) => r.label.includes("source:'remote'")), `分叉应只出现在 source:'remote' 开关下：${bad.map((r) => r.label).join('、')}`);
  assert.ok(bad.every((r) => r.realOk === true && r.tableOk === false), '真守卫放行的组，注掉之后表侧拒了');
  assert.ok(bad.some((r) => r.prev === 'RUNNING' && r.next === 'READY'), `RUNNING → READY 必须被抓到：${bad.map((r) => r.label).join('、')}`);
});

// ---------------------------------------------------------------------------
// 3/4. 合并闸差分（原有那组，保留）
// ---------------------------------------------------------------------------

test('状态表对账：表与真闸零不一致', async (t) => {
  const { root, cases } = fixture(t);
  const rows = await runAudit({ root, cases });

  assert.ok(rows.length >= 7, `对账用例至少 7 条（覆盖五组：abandoned / 审校 / reviewPartial×spawnBlocked / ALREADY_MERGED / APPROVAL_REQUIRED），实得 ${rows.length}`);
  for (const r of rows) {
    assert.equal(r.agree, true, `${r.name}：表答 ${r.tableCode ?? '不拒'}，闸答 ${r.gateCode ?? '不拒'}`);
  }
  // 五组必须真被覆盖到，别让删用例把闸悄悄放空。
  const answered = new Set(rows.map((r) => r.gateCode));
  for (const code of ['ISSUE_ABANDONED', 'ALREADY_MERGED', 'REVIEW_REQUIRED', 'REVIEW_PARTIAL', 'APPROVAL_REQUIRED']) {
    assert.ok(answered.has(code), `对账必须覆盖 ${code}`);
  }
  assert.ok(rows.some((r) => r.merged === true), '对账必须有一条「不拒、合并成立」，否则只验了拒的那半');
});

test('对账不是自证：把中止单那行改回 status==="DONE" 必须报不一致', async (t) => {
  const { root, cases } = fixture(t);

  // 倒退版表：`abandoned` 那行重新要求 `status === 'DONE'`（#265 之前的样子）。
  // 非 DONE 的中止单于是落空、往下走成普通流程 —— 与真闸（`lib/concerto-gates-merge.js:195` 只看 closedReason）分叉。
  const regressed = (record, facts = {}) => {
    const abandoned = String(record?.closedReason ?? '').trim() === 'abandoned';
    if (abandoned && String(record?.status ?? '').toUpperCase() !== 'DONE') {
      return deriveState({ ...record, closedReason: '' }, facts);
    }
    return deriveState(record, facts);
  };

  const rows = await runAudit({ root, cases, tableOf: regressed });
  const bad = rows.filter((r) => !r.agree);

  assert.equal(bad.length, 1, `只有中止单那条该分叉，实得 ${bad.map((r) => r.name).join('、') || '（零条）'}`);
  assert.match(bad[0].name, /abandoned/);
  assert.equal(bad[0].gateCode, 'ISSUE_ABANDONED', '真闸只认 closedReason');
  assert.notEqual(bad[0].tableCode, 'ISSUE_ABANDONED', '倒退版表漏掉了这条拒');
});

// ---------------------------------------------------------------------------
// 5/6. 锚体检
// ---------------------------------------------------------------------------

test('锚体检：整张表 41 行都进分母（无码行只验锚，没有锚记「无锚（不计）」）', () => {
  const rows = checkAnchors();
  // #271：分母是**整张表**，不是「带码的那 33 行」。
  assert.equal(rows.length, STATE_ROWS.length, `体检必须覆盖整张表 ${STATE_ROWS.length} 行（#271 之前只查带码行）`);
  const noCodeRows = STATE_ROWS.filter((r) => r.code === null);
  assert.ok(noCodeRows.length >= 8, `表里应有 8 行 code:null，实得 ${noCodeRows.length}`);
  assert.equal(rows.filter((r) => r.code === null).length, noCodeRows.length, '无码行必须进分母');

  const failed = rows.filter((r) => r.verdict === '锚失效' || r.verdict === '码不存在');
  assert.deepEqual(failed.map((r) => `${r.code}@:${r.rowLine} ${r.detail}`), [], `锚失效 ${failed.length} 条`);
  // 无码行有锚就必须真验锚（判 ok 并点名现场）；没锚才允许「不计」。
  const noCodeWithAnchors = rows.filter((r) => r.code === null && r.anchors.length);
  assert.ok(noCodeWithAnchors.length >= 1, '无码行里应当有带锚的（否则「无码行只验锚」根本没被覆盖）');
  assert.ok(noCodeWithAnchors.every((r) => r.verdict === 'ok'), `无码行的锚也必须过：${JSON.stringify(noCodeWithAnchors.map((r) => [r.rowLine, r.verdict, r.detail]))}`);
  const skipped = rows.filter((r) => r.verdict === '无锚（不计）');
  assert.ok(skipped.length >= 1, '无码且无锚的行应单列「无锚（不计）」');
  assert.ok(skipped.every((r) => r.code === null), '只有无码行才允许不计');
  // 至少绝大多数锚要真命中，否则「零失效」可能只是解析没抽出锚来。
  assert.ok(rows.filter((r) => r.verdict === 'ok').length >= rows.length - 9,
    `命中数偏少，解析可能已经抽不出锚了：${rows.map((r) => r.verdict).join(',')}`);
});

test('锚体检不是自证：裸锚的段落归属猜错时按同一行号跨文件定位（#271）', () => {
  // 现场取真实行号：`lib/concerto-store.js` 里 'ISSUE_ALREADY_CLOSED' 那一行，不复制会漂的常量。
  const storeLines = readRepo('lib/concerto-store.js').split('\n');
  const line = storeLines.findIndex((l) => l.includes("'ISSUE_ALREADY_CLOSED'")) + 1;
  assert.ok(line > 0, 'lib/concerto-store.js 里找不到 ISSUE_ALREADY_CLOSED，现场变了先修用例');
  // 前置条件：默认归属文件（gates-merge）里没有这个码，否则用例根本没走到跨文件那条路。
  assert.ok(!readRepo('lib/concerto-gates-merge.js').includes("'ISSUE_ALREADY_CLOSED'"),
    'gates-merge 里已有该码，这条用例不再能证明跨文件定位');

  const text = [
    'export const STATE_ROWS = [',
    '  // ---- 入场（段头不点名文件 → 裸锚默认归属 lib/concerto-gates-merge.js） ----',
    `  { when: { status: 'FAILED' }, state: null, code: 'ISSUE_ALREADY_CLOSED', blocker: null }, // :${line}`,
    '];',
  ].join('\n');

  const rows = checkAnchors({ sourceText: text });
  // 旧写法：只拿段落归属文件（gates-merge）当搜索空间 → 判「码不存在」假 FAIL。
  // #370：行号锚仍是行号锚 —— 跨文件定位照样要找得到（detail 点名现场），但结论降级成逐行 WARN。
  assert.equal(rows[0].verdict, '行号锚', `裸锚应跨文件命中但记 WARN，实得 ${rows[0].verdict}（${rows[0].detail}）`);
  assert.ok(rows[0].detail?.includes(`lib/concerto-store.js:${line}`),
    `detail 应点名跨文件现场 lib/concerto-store.js:${line}，实得 ${rows[0].detail}`);
  assert.ok(rows[0].detail?.includes('换成 path#符号'),
    `行号锚的 detail 应提示换成符号锚，实得 ${rows[0].detail}`);
});

test('体检结果带分母口径：total / withCode / withoutCode / noAnchorNotCounted', async (t) => {
  const { root, cases } = fixture(t);
  const result = await audit({ root, cases });
  assert.equal(result.ok, true, '整张表（含无码行）零 FAIL');
  assert.equal(result.anchors.total, STATE_ROWS.length);
  assert.equal(result.anchors.withCode + result.anchors.withoutCode, result.anchors.total);
  assert.equal(result.anchors.withoutCode, STATE_ROWS.filter((r) => r.code === null).length);
  assert.equal(result.anchors.noAnchorNotCounted.length,
    result.anchors.rows.filter((r) => r.verdict === '无锚（不计）').length);
});

test('锚体检不是自证：锚到 lib/concerto-state.js:9999 必须报锚失效', () => {
  const rows = checkAnchors({
    rows: [{
      code: 'REVIEW_REQUIRED',
      rowLine: 1,
      anchors: [{ file: 'lib/concerto-state.js', line: 9999, end: 9999, raw: ':9999' }],
    }],
  });
  assert.equal(rows[0].verdict, '锚失效', `越界锚应报锚失效，实得 ${rows[0].verdict}（${rows[0].detail}）`);
  assert.match(rows[0].detail, /9999.*越界/);
});

// 人看的兜底：脚本本身能跑完（解析顺序、段头归属这类脆弱点，靠它护着）。
test('锚解析能认出裸锚的归属文件', () => {
  const text = readFileSync(STATE_FILE, 'utf8');
  const rows = parseAnchors(text);
  assert.ok(rows.every((r) => r.anchors.every((a) => a.file.startsWith('lib/') && a.file.endsWith('.js'))),
    `锚的文件归属必须是 lib/*.js：${JSON.stringify(rows.flatMap((r) => r.anchors.map((a) => a.file)))}`);
  assert.ok(rows.some((r) => r.anchors.some((a) => a.file === 'lib/concerto-gate-policy.js')),
    '`gate-policy:105` 这类短前缀必须还原到 lib/concerto-gate-policy.js');
  assert.ok(rows.some((r) => r.anchors.some((a) => a.end > a.line)), '`:219-235` 这类范围锚要认出终点');
});
