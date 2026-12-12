// #268 状态表对账的机器闸：表（`lib/studio-state.js`）和真闸（`lib/studio-gates-merge.js`）必须说同一句话。
//
// 两条用例：
//   1. 现在零不一致 —— 对账表里每一条，`deriveState` 给的 blocker 与 `mergeWorkspace` 回的 code 相同。
//   2. 对账**不是自证** —— 把 #265 修掉的那处改回去（中止单只认 `status === 'DONE'`），
//      同一套对账必须当场报不一致。没有这条，用例 1 全绿只能证明「脚本还在跑」。
//
// 为什么第 2 条用注入而不是真去改 `lib/`：本单写域不含 `lib/`，测试进程也不该改被审代码。
// 注入一版「倒退的表」等价：对账两侧的比较逻辑一模一样，换的只是表侧答案。

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deriveState } from '../lib/studio-state.js';
import { buildCases, runAudit } from '../scripts/audit-state-table.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'cs-state-table-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, cases: buildCases(root) };
}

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
  // 非 DONE 的中止单于是落空、往下走成普通流程 —— 与真闸（:195 只看 closedReason）分叉。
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
